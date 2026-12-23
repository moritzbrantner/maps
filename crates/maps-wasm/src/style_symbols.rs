//! Per-frame geometry of tileset style layers (#321, #322, #323): `maps_core::symbol` lays out
//! fills and lines and places labels; this module keeps each tile's buckets, projects anchors
//! through the frame camera and writes circle instances and SDF glyph vertices for the wgpu
//! backend. Fill triangles, fill outlines and line strips stay in tile space, drawn per tile
//! in its tile frame; their bytes are rebuilt only when the tile zoom changes their pattern
//! or dash scale, or the image atlas was repacked.

use std::collections::{BTreeSet, HashMap};

use maps_core::symbol::layout::EXTENT;
use maps_core::symbol::variable_anchors::render_shift;
use maps_core::symbol::{
    AtlasRect, GlyphStore, IconQuad, ImageAtlas, ImageStore, LabelAxes, LayerBucket, LineGlyphs,
    LineLabelContext, LinePattern, PatternVertex, PlacedSymbol, PlacementTile, Projected,
    RenderedFeatureIndex, StyleLayer, StyleLayerKind, SymbolAlignment, SymbolBucket,
    SymbolDrawState, SymbolGlyph, SymbolPaint, SymbolText, TileProjection, TileStyleBuckets,
    VariableAnchorMemory, draw_groups, layout_overscaled_tile, line_label_glyphs, parse_glyph_pbf,
    place_symbols_with_collisions, query_layer_indices, rendered_feature, slice_tile_layers,
    split_max_zoom, symbol_tile_order,
};
use maps_core::{LINE_ATLAS_HEIGHT, LineAtlas, MvtLayer, TileId, decode_mvt_layers};

use crate::retained_frame::LocalFrame;
use crate::retained_polygons::{
    FILL_FLAG_CLIP_TO_TILE, FILL_FLAG_PATTERN, FILL_FLAG_SDF, FILL_OUTLINE_VERTEX_SIZE,
    FILL_VERTEX_SIZE, FillPaint, NO_DASH, RETAINED_POLYGON_STROKE_VERTEX_SIZE, pattern_attributes,
    push_line_pattern_vertex, push_line_strip_vertex, push_pattern_fill_vertex,
    push_pattern_outline_segment,
};

/// Glyph vertex: (clip x w, clip y w, gamma scale, w), atlas uv, (size, opacity, halo width,
/// halo blur), (fill?, halo?, device pixel ratio, kind), premultiplied fill and halo colors.
pub(crate) const GLYPH_VERTEX_FLOATS: usize = 22;
pub(crate) const GLYPH_VERTEX_SIZE: u64 = GLYPH_VERTEX_FLOATS as u64 * 4;
/// Same layout as the application circle instances (`application_circle.wgsl`).
pub(crate) const CIRCLE_INSTANCE_FLOATS: usize = 14;

type TileKey = (u8, u32, u32);
/// Tile-normalized point to viewport CSS px and clip w.
type Projector<'a> = Box<dyn Fn([f64; 2]) -> Projected + 'a>;
type LevelProjector<'a> = Box<dyn Fn([f64; 2], [f64; 2]) -> Projected + 'a>;

/// How high 3D terrain lies above the ground at the camera center, in CSS px at the camera zoom,
/// at a tile-normalized point.
pub(crate) type Ground<'a> = &'a dyn Fn(TileId, [f64; 2]) -> f64;

struct StyleTile {
    z: u8,
    /// Sliced from a source tile past the source's maximum zoom (#346), not uploaded.
    sliced: bool,
    source: Vec<MvtLayer>,
    buckets: TileStyleBuckets,
    /// Line strip bytes for one tile zoom, with each line layer's vertex range.
    lines: Option<StyleTileLines>,
    /// Fill and outline bytes for one tile zoom and image atlas.
    fills: Option<StyleTileFills>,
}

struct StyleTileFills {
    tile_zoom: u8,
    atlas_revision: u64,
    generation: u64,
    fill_bytes: Vec<u8>,
    outline_bytes: Vec<u8>,
    /// (layer index, first fill vertex, fill vertex count, first outline vertex, count).
    ranges: Vec<(usize, u32, u32, u32, u32)>,
}

struct StyleTileLines {
    tile_zoom: u8,
    /// The image atlas the `line-pattern` strips were built over; `None` without them.
    atlas_revision: Option<u64>,
    generation: u64,
    bytes: Vec<u8>,
    /// (layer index, first vertex, vertex count, `line_pattern.wgsl` vertices?).
    ranges: Vec<(usize, u32, u32, bool)>,
}

/// Draw runs in painter order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StyleDraw {
    Circles {
        first: u32,
        count: u32,
    },
    Glyphs {
        first: u32,
        count: u32,
    },
    /// Icon quads of one tile (in the glyph vertex buffer) over the image atlas, sampled
    /// `LINEAR` or `NEAREST` as MapLibre chooses per bucket.
    Icons {
        first: u32,
        count: u32,
        linear: bool,
    },
    /// Line strip vertices of one tile, drawn in the frame of `tile_frames[frame]`; with
    /// `pattern`, MapLibre's `line_pattern` program over the image atlas (#349).
    Lines {
        frame: u32,
        first: u32,
        count: u32,
        pattern: bool,
    },
    /// Fill triangle vertices of one tile, in the frame of `tile_frames[frame]`.
    Fills {
        frame: u32,
        first: u32,
        count: u32,
    },
    /// `fill-antialias` outline quad vertices of one tile.
    FillOutlines {
        frame: u32,
        first: u32,
        count: u32,
    },
}

impl StyleDraw {
    /// Whether MapLibre drapes the layer on the ground, under the fog.
    pub(crate) fn is_draped(&self) -> bool {
        matches!(
            self,
            Self::Lines { .. } | Self::Fills { .. } | Self::FillOutlines { .. }
        )
    }
}

/// Where the frame draws: the render surface (viewport plus `margin` on every side).
#[derive(Clone, Copy, Debug)]
pub(crate) struct StyleSurface {
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) margin: f64,
    pub(crate) pixel_ratio: f64,
}

#[derive(Default)]
pub(crate) struct StyleFrame {
    pub(crate) circles: Vec<f32>,
    pub(crate) glyphs: Vec<f32>,
    /// Tile frames of the fill, outline and line draws.
    pub(crate) tile_frames: Vec<LocalFrame>,
    /// All line strip bytes of this frame; `None` when unchanged since the last frame.
    pub(crate) line_bytes: Option<Vec<u8>>,
    /// All fill and outline bytes of this frame; `None` when unchanged since the last frame.
    pub(crate) fill_bytes: Option<(Vec<u8>, Vec<u8>)>,
    /// Dynamic uniform offset of each tile frame, written by the renderer.
    #[cfg_attr(
        not(all(
            target_arch = "wasm32",
            target_os = "unknown",
            feature = "wgpu-base-map"
        )),
        allow(dead_code)
    )]
    pub(crate) tile_offsets: Vec<Option<u32>>,
    pub(crate) draws: Vec<StyleDraw>,
    pub(crate) placed_labels: u32,
    /// `Some` when this frame sliced tiles or laid tiles out again past the source's maximum
    /// zoom (#346), with the errors of those that failed (they draw no style layers there).
    pub(crate) relayout: Option<Vec<String>>,
}

#[derive(Default)]
pub(crate) struct StyleSymbols {
    layers: Vec<StyleLayer>,
    glyphs: GlyphStore,
    tiles: HashMap<(String, TileKey), StyleTile>,
    /// Tiles and builds of the line bytes uploaded last.
    line_signature: Vec<(TileKey, u64)>,
    line_generation: u64,
    /// Tiles and builds of the fill bytes uploaded last.
    fill_signature: Vec<(TileKey, u64)>,
    /// The anchors variable labels took in the last placement.
    variable_anchors: VariableAnchorMemory,
    /// What the last frame drew, by source, for `queryRenderedFeatures` (#346).
    rendered: Option<(String, RenderedFeatureIndex)>,
}

impl StyleSymbols {
    pub(crate) fn is_active(&self) -> bool {
        !self.layers.is_empty()
    }

    /// Replaces the style layers (a JSON array of MapLibre circle/symbol layers) and lays
    /// every retained tile out again.
    pub(crate) fn set_layers(&mut self, json: &str, images: &mut ImageStore) -> Result<(), String> {
        self.layers = StyleLayer::parse_all(json)?;
        // The last frame indexed the previous layers; sliced tiles kept only their layers.
        self.rendered = None;
        self.tiles.retain(|_, tile| !tile.sliced);
        self.relayout(images)
    }

    pub(crate) fn add_glyphs(
        &mut self,
        stack: &str,
        start: u32,
        bytes: &[u8],
        images: &mut ImageStore,
    ) -> Result<(), String> {
        let glyphs = parse_glyph_pbf(bytes).map_err(|error| error.to_string())?;
        self.glyphs.add_range(stack, start, glyphs);
        self.relayout(images)
    }

    /// Whether any symbol layer draws icons: their tiles lay out again once a sprite arrives.
    pub(crate) fn uses_icons(&self) -> bool {
        self.layers
            .iter()
            .any(|layer| layer.raw_layout("icon-image").is_some())
    }

    /// Glyph ranges retained tiles need and nobody added yet, as `"<start>:<font stack>"`.
    pub(crate) fn missing_glyph_ranges(&self) -> Vec<String> {
        let missing: BTreeSet<&(String, u32)> = self
            .tiles
            .values()
            .flat_map(|tile| &tile.buckets.missing_glyph_ranges)
            .filter(|(stack, start)| !self.glyphs.has_range(stack, *start))
            .collect();
        missing
            .into_iter()
            .map(|(stack, start)| format!("{start}:{stack}"))
            .collect()
    }

    pub(crate) fn upload(
        &mut self,
        source: &str,
        key: TileKey,
        bytes: &[u8],
        images: &mut ImageStore,
    ) -> Result<(), String> {
        if !self.is_active() {
            return Ok(());
        }
        let wanted: BTreeSet<&str> = self
            .layers
            .iter()
            .map(|layer| layer.source_layer.as_str())
            .collect();
        let decoded = decode_mvt_layers(bytes, |name| wanted.contains(name))
            .map_err(|error| error.to_string())?;
        let buckets =
            layout_overscaled_tile(&self.layers, &decoded, key.0, key.0, &self.glyphs, images)?;
        request_icons(&buckets, images);
        self.tiles.insert(
            (source.to_owned(), key),
            StyleTile {
                z: key.0,
                sliced: false,
                source: decoded,
                buckets,
                lines: None,
                fills: None,
            },
        );
        Ok(())
    }

    /// MapLibre's `queryRenderedFeatures` at a viewport point (CSS px) over the `layers` ids,
    /// against what the last frame drew: a JSON array of features, topmost first. Only circle
    /// and symbol layers are queryable; other ids are errors.
    pub(crate) fn query_rendered_features<S: AsRef<str>>(
        &self,
        point: [f64; 2],
        layers: &[S],
    ) -> Result<String, String> {
        let indices = query_layer_indices(&self.layers, layers)?;
        let features: Vec<serde_json::Value> = self
            .rendered
            .iter()
            .flat_map(|(source, index)| {
                index
                    .query_point(point, &indices)
                    .into_iter()
                    .map(move |hit| (source, hit))
            })
            .filter_map(|(source, hit)| {
                let layer = self.layers.get(hit.layer)?;
                let tile = self
                    .tiles
                    .get(&(source.clone(), (hit.tile.z, hit.tile.x, hit.tile.y)))?;
                let features = &tile
                    .source
                    .iter()
                    .find(|decoded| decoded.name == layer.source_layer)?
                    .features;
                Some(rendered_feature(layer, features.get(hit.feature_index)?))
            })
            .collect();
        serde_json::to_string(&features).map_err(|error| error.to_string())
    }

    pub(crate) fn evict(&mut self, source: &str, key: TileKey) {
        self.tiles.remove(&(source.to_owned(), key));
    }

    /// Lays every retained tile out again at its current layout zoom, e.g. after glyphs or a
    /// sprite arrived.
    pub(crate) fn relayout(&mut self, images: &mut ImageStore) -> Result<(), String> {
        for tile in self.tiles.values_mut() {
            tile.buckets = layout_overscaled_tile(
                &self.layers,
                &tile.source,
                tile.z,
                tile.buckets.zoom,
                &self.glyphs,
                images,
            )?;
            request_icons(&tile.buckets, images);
            tile.lines = None;
            tile.fills = None;
        }
        Ok(())
    }

    /// The tiles this frame draws style layers from (#346), as MapLibre 6.17 covers a vector
    /// source past its maximum zoom: a source tile of `zooms.max_zoom` under a deeper camera
    /// is sliced into its `visible` descendants at the camera's `tile_zoom`, down to
    /// `zooms.split_max_zoom`; deeper still, the sliced tiles are laid out again at the
    /// camera's tile zoom (MapLibre's `overscaledZ`). Other tiles draw as they are, as parent
    /// tiles do while their children load. Sliced tiles the frame no longer draws are
    /// dropped. A tile that fails to lay out keeps no buckets; `Some` with the layout errors
    /// when any tile was laid out again.
    fn prepare_tiles(
        &mut self,
        source: &str,
        placements: &[(TileId, LocalFrame)],
        zooms: SourceZooms,
        tile_zoom: u8,
        images: &mut ImageStore,
        visible: &dyn Fn(&LocalFrame) -> bool,
    ) -> (Vec<(TileId, LocalFrame)>, Option<Vec<String>>) {
        let mut tiles = Vec::with_capacity(placements.len());
        let mut layout_zooms = Vec::with_capacity(placements.len());
        for (tile, local) in placements {
            if tile.z != zooms.max_zoom || tile_zoom <= tile.z {
                tiles.push((*tile, *local));
                layout_zooms.push(tile.z);
                continue;
            }
            let split_zoom = tile_zoom.min(zooms.split_max_zoom.max(tile.z));
            let first = tiles.len();
            visible_descendants(*tile, *local, split_zoom, visible, &mut tiles);
            layout_zooms.resize(tiles.len(), tile_zoom);
            if split_zoom == tile.z {
                continue;
            }
            let Some(parent) = self
                .tiles
                .get(&(source.to_owned(), (tile.z, tile.x, tile.y)))
            else {
                continue;
            };
            let missing: Vec<TileId> = tiles[first..]
                .iter()
                .map(|(child, _)| *child)
                .filter(|child| {
                    !self
                        .tiles
                        .contains_key(&(source.to_owned(), (child.z, child.x, child.y)))
                })
                .collect();
            let sliced: Vec<(TileId, Vec<MvtLayer>)> = missing
                .into_iter()
                .filter_map(|child| Some((child, slice_tile_layers(&parent.source, *tile, child)?)))
                .collect();
            for (child, layers) in sliced {
                self.tiles.insert(
                    (source.to_owned(), (child.z, child.x, child.y)),
                    StyleTile {
                        z: child.z,
                        sliced: true,
                        source: layers,
                        // Laid out below (a sliced tile's zoom is never 0).
                        buckets: TileStyleBuckets::default(),
                        lines: None,
                        fills: None,
                    },
                );
            }
        }
        let used: BTreeSet<TileKey> = tiles
            .iter()
            .map(|(tile, _)| (tile.z, tile.x, tile.y))
            .collect();
        self.tiles.retain(|(tile_source, key), tile| {
            !tile.sliced || (tile_source == source && used.contains(key))
        });
        let mut relayout: Option<Vec<String>> = None;
        for ((tile, _), zoom) in tiles.iter().zip(layout_zooms) {
            let Some(style_tile) = self
                .tiles
                .get_mut(&(source.to_owned(), (tile.z, tile.x, tile.y)))
            else {
                continue;
            };
            if style_tile.buckets.zoom == zoom {
                continue;
            }
            style_tile.buckets = layout_overscaled_tile(
                &self.layers,
                &style_tile.source,
                tile.z,
                zoom,
                &self.glyphs,
                images,
            )
            .unwrap_or_else(|error| {
                relayout.get_or_insert_default().push(error);
                TileStyleBuckets {
                    zoom,
                    ..TileStyleBuckets::default()
                }
            });
            relayout.get_or_insert_default();
            request_icons(&style_tile.buckets, images);
            style_tile.lines = None;
            style_tile.fills = None;
        }
        (tiles, relayout)
    }

    pub(crate) fn atlas(&mut self) -> &maps_core::symbol::GlyphAtlas {
        self.glyphs.atlas()
    }

    /// Places labels and writes this frame's circle instances and glyph vertices. Past the
    /// source's maximum zoom (`zooms`), tiles split and overscale as in MapLibre (#346).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn frame(
        &mut self,
        source: &str,
        placements: &[(TileId, LocalFrame)],
        zooms: SourceZooms,
        view_projection: [f32; 16],
        surface: StyleSurface,
        line_atlas: &mut LineAtlas,
        images: &mut ImageStore,
        ground: Option<Ground<'_>>,
    ) -> StyleFrame {
        let mut frame = StyleFrame::default();
        self.rendered = None;
        if !self.is_active() || placements.is_empty() {
            return frame;
        }
        let vp: [f64; 16] = std::array::from_fn(|index| f64::from(view_projection[index]));
        // A point `z` CSS px above the map plane.
        let clip = |x: f64, y: f64, z: f64| {
            [
                vp[0] * x + vp[4] * y + vp[8] * z + vp[12],
                vp[1] * x + vp[5] * y + vp[9] * z + vp[13],
                vp[3] * x + vp[7] * y + vp[11] * z + vp[15],
            ]
        };
        let center_depth = clip(0.0, 0.0, 0.0)[2];
        let viewport = (
            surface.width - 2.0 * surface.margin,
            surface.height - 2.0 * surface.margin,
        );
        // Viewport CSS px and depth of a local map-plane point.
        let to_viewport = |x: f64, y: f64| -> Option<([f64; 2], f64)> {
            let [cx, cy, w] = clip(x, y, 0.0);
            if w.is_nan() || w <= 0.0 {
                return None;
            }
            Some((
                [
                    (cx / w + 1.0) / 2.0 * surface.width - surface.margin,
                    (1.0 - cy / w) / 2.0 * surface.height - surface.margin,
                ],
                w,
            ))
        };
        // Camera zoom and bearing, read off the frame of the first tile.
        let (first_tile, first_frame) = placements[0];
        let zoom = f64::from(first_tile.z) + (first_frame.size / 512.0).log2();
        // MapLibre's `transform.tileZoom`: dashes keep their px length at the floored zoom.
        let tile_zoom = (zoom + 1.0e-9).floor().clamp(0.0, f64::from(u8::MAX)) as u8;
        // Raised ground brings tiles into view that the map plane leaves outside.
        let tile_visible = |local: &LocalFrame| {
            ground.is_some() || tile_meets_viewport(local, &to_viewport, viewport)
        };
        let (placements, relayout) =
            self.prepare_tiles(source, placements, zooms, tile_zoom, images, &tile_visible);
        let placements = placements.as_slice();
        frame.relayout = relayout;
        let has_lines = self
            .layers
            .iter()
            .any(|layer| layer.kind == StyleLayerKind::Line);
        let has_fills = self
            .layers
            .iter()
            .any(|layer| layer.kind == StyleLayerKind::Fill);
        if has_lines || has_fills {
            // MapLibre packs the patterns a tile's features reference; Maps packs them all.
            for (tile, _) in placements {
                let Some(style_tile) = self
                    .tiles
                    .get(&(source.to_owned(), (tile.z, tile.x, tile.y)))
                else {
                    continue;
                };
                for bucket in &style_tile.buckets.layers {
                    let ids: Vec<&str> = match bucket {
                        LayerBucket::Fills { fills, .. } => fills
                            .iter()
                            .filter_map(|fill| fill.pattern.as_deref())
                            .collect(),
                        LayerBucket::Lines(lines) => lines
                            .iter()
                            .filter_map(|line| line.pattern.as_deref())
                            .collect(),
                        _ => Vec::new(),
                    };
                    for id in ids {
                        images.request_pattern(id);
                    }
                }
            }
        }
        if has_lines {
            let atlas = images.atlas();
            for (tile, _) in placements {
                if let Some(style_tile) = self
                    .tiles
                    .get_mut(&(source.to_owned(), (tile.z, tile.x, tile.y)))
                    && style_tile.lines.as_ref().is_none_or(|lines| {
                        lines.tile_zoom != tile_zoom
                            || lines
                                .atlas_revision
                                .is_some_and(|revision| revision != atlas.revision)
                    })
                {
                    self.line_generation += 1;
                    style_tile.lines = Some(build_tile_lines(
                        &style_tile.buckets,
                        tile.z,
                        tile_zoom,
                        self.line_generation,
                        line_atlas,
                        atlas,
                    ));
                }
            }
        }
        if has_fills {
            let atlas = images.atlas();
            for (tile, _) in placements {
                if let Some(style_tile) = self
                    .tiles
                    .get_mut(&(source.to_owned(), (tile.z, tile.x, tile.y)))
                    && style_tile
                        .fills
                        .as_ref()
                        .map(|fills| (fills.tile_zoom, fills.atlas_revision))
                        != Some((tile_zoom, atlas.revision))
                {
                    self.line_generation += 1;
                    style_tile.fills = Some(build_tile_fills(
                        &style_tile.buckets,
                        *tile,
                        tile_zoom,
                        atlas,
                        self.line_generation,
                    ));
                }
            }
        }
        // MapLibre's `bearingInRadians`, clockwise from north: under pitch the clip w row
        // points where the camera faces; flat, east turns up on screen as the bearing grows.
        let bearing = if vp[3].abs() + vp[7].abs() > 1.0e-9 * vp[15].abs() {
            vp[3].atan2(vp[7])
        } else {
            match (to_viewport(0.0, 0.0), to_viewport(1.0, 0.0)) {
                (Some((a, _)), Some((b, _))) => -(b[1] - a[1]).atan2(b[0] - a[0]),
                _ => 0.0,
            }
        };

        // Tiles intersecting the viewport, as MapLibre's covering tiles.
        let mut visible: Vec<(TileId, LocalFrame, &StyleTile)> = Vec::new();
        for (tile, local) in placements {
            let Some(style_tile) = self
                .tiles
                .get(&(source.to_owned(), (tile.z, tile.x, tile.y)))
            else {
                continue;
            };
            if !tile_visible(local) {
                continue;
            }
            visible.push((*tile, *local, style_tile));
        }
        // Line, fill and outline bytes of the visible tiles, uploaded again only when they
        // changed; each tile drawing any of them gets a tile frame.
        let mut tile_bases: Vec<Option<TileBase>> = vec![None; visible.len()];
        let mut line_bytes = Vec::new();
        let mut fill_bytes = Vec::new();
        let mut outline_bytes = Vec::new();
        let mut signature = Vec::new();
        let mut fill_signature = Vec::new();
        for (index, (tile, local, style_tile)) in visible.iter().enumerate() {
            let lines = style_tile
                .lines
                .as_ref()
                .filter(|lines| !lines.bytes.is_empty());
            let fills = style_tile
                .fills
                .as_ref()
                .filter(|fills| !fills.fill_bytes.is_empty() || !fills.outline_bytes.is_empty());
            if lines.is_none() && fills.is_none() {
                continue;
            }
            tile_bases[index] = Some(TileBase {
                frame: frame.tile_frames.len() as u32,
                line: (line_bytes.len() as u64 / RETAINED_POLYGON_STROKE_VERTEX_SIZE) as u32,
                fill: (fill_bytes.len() as u64 / FILL_VERTEX_SIZE) as u32,
                outline: (outline_bytes.len() as u64 / FILL_OUTLINE_VERTEX_SIZE) as u32,
            });
            frame.tile_frames.push(*local);
            if let Some(lines) = lines {
                line_bytes.extend_from_slice(&lines.bytes);
                signature.push(((tile.z, tile.x, tile.y), lines.generation));
            }
            if let Some(fills) = fills {
                fill_bytes.extend_from_slice(&fills.fill_bytes);
                outline_bytes.extend_from_slice(&fills.outline_bytes);
                fill_signature.push(((tile.z, tile.x, tile.y), fills.generation));
            }
        }
        if signature != self.line_signature {
            frame.line_bytes = Some(line_bytes);
            self.line_signature = signature;
        }
        if fill_signature != self.fill_signature {
            frame.fill_bytes = Some((fill_bytes, outline_bytes));
            self.fill_signature = fill_signature;
        }
        let tile_ids: Vec<TileId> = visible.iter().map(|(tile, _, _)| *tile).collect();
        let order = symbol_tile_order(&tile_ids, bearing);
        // Viewport CSS px and clip w of a local point, also behind the camera.
        let project = |x: f64, y: f64, z: f64| -> Projected {
            let [cx, cy, w] = clip(x, y, z);
            (
                [
                    (cx / w + 1.0) / 2.0 * surface.width - surface.margin,
                    (1.0 - cy / w) / 2.0 * surface.height - surface.margin,
                ],
                w,
            )
        };
        let projectors: Vec<(LevelProjector<'_>, Projector<'_>)> = order
            .iter()
            .map(|index| {
                let (tile, local, _) = visible[*index];
                let level = move |uv: [f64; 2], anchor: [f64; 2]| {
                    project(
                        local.west + uv[0] * local.size,
                        local.north - uv[1] * local.size,
                        ground.map_or(0.0, |height| height(tile, anchor)),
                    )
                };
                (
                    Box::new(level) as LevelProjector<'_>,
                    Box::new(move |uv: [f64; 2]| level(uv, uv)) as Projector<'_>,
                )
            })
            .collect();
        let placement_tiles: Vec<PlacementTile<'_>> = order
            .iter()
            .zip(&projectors)
            .map(|(index, (level, project))| PlacementTile {
                tile: visible[*index].0,
                buckets: &visible[*index].2.buckets,
                projection: TileProjection::new(
                    project.as_ref(),
                    center_depth,
                    visible[*index].1.size,
                )
                .on_terrain(ground.is_some().then_some(level.as_ref())),
            })
            .collect();
        let (placed, collisions) = place_symbols_with_collisions(
            &placement_tiles,
            self.layers.len(),
            viewport.0,
            viewport.1,
            zoom,
            bearing,
            &mut self.variable_anchors,
        );
        self.rendered = Some((
            source.to_owned(),
            RenderedFeatureIndex::new(
                &placement_tiles,
                &placed,
                &collisions,
                &self.layers,
                zoom,
                bearing,
            ),
        ));

        let to_clip = |viewport_point: [f64; 2]| -> [f32; 2] {
            [
                ((viewport_point[0] + surface.margin) / surface.width * 2.0 - 1.0) as f32,
                (1.0 - (viewport_point[1] + surface.margin) / surface.height * 2.0) as f32,
            ]
        };
        let atlas = self.glyphs.atlas();
        let (atlas_width, atlas_height) = (f64::from(atlas.width), f64::from(atlas.height));
        let icon_atlas = images.atlas();
        let icon_atlas_size = (
            f64::from(icon_atlas.width.max(1)),
            f64::from(icon_atlas.height.max(1)),
        );
        // `transform.pitch !== 0`: the map plane's depth varies across the screen.
        let pitched = vp[3].abs() + vp[7].abs() > 1.0e-9 * vp[15].abs();
        // The clip w row is the view direction: its map-plane part grows with the pitch.
        let cos_pitch = vp[11].abs() / vp[3].hypot(vp[7]).hypot(vp[11]);
        let quad_context = QuadContext {
            surface,
            center_w: center_depth,
            cos_pitch,
        };
        for (layer_index, layer) in self.layers.iter().enumerate() {
            if !layer.visible || zoom < layer.min_zoom || zoom >= layer.max_zoom {
                continue;
            }
            match layer.kind {
                StyleLayerKind::Fill => {
                    let opaque = visible.iter().any(|(_, _, style_tile)| {
                        matches!(
                            style_tile.buckets.layers.get(layer_index),
                            Some(LayerBucket::Fills { opaque: true, .. })
                        )
                    });
                    // An opaque fill hides its outline inside it (MapLibre's depth test), so
                    // the outline goes first; otherwise it blends over the fill.
                    let passes: [bool; 2] = if opaque { [true, false] } else { [false, true] };
                    for outline in passes {
                        for (index, (_, _, style_tile)) in visible.iter().enumerate() {
                            let (Some(base), Some(fills)) = (tile_bases[index], &style_tile.fills)
                            else {
                                continue;
                            };
                            for &(layer, fill_first, fill_count, outline_first, outline_count) in
                                &fills.ranges
                            {
                                if layer != layer_index {
                                    continue;
                                }
                                if outline && outline_count > 0 {
                                    frame.draws.push(StyleDraw::FillOutlines {
                                        frame: base.frame,
                                        first: base.outline + outline_first,
                                        count: outline_count,
                                    });
                                } else if !outline && fill_count > 0 {
                                    frame.draws.push(StyleDraw::Fills {
                                        frame: base.frame,
                                        first: base.fill + fill_first,
                                        count: fill_count,
                                    });
                                }
                            }
                        }
                    }
                }
                StyleLayerKind::Line => {
                    for (index, (_, _, style_tile)) in visible.iter().enumerate() {
                        let (Some(base), Some(lines)) = (tile_bases[index], &style_tile.lines)
                        else {
                            continue;
                        };
                        for &(layer, first, count, pattern) in &lines.ranges {
                            if layer == layer_index && count > 0 {
                                frame.draws.push(StyleDraw::Lines {
                                    frame: base.frame,
                                    first: base.line + first,
                                    count,
                                    pattern,
                                });
                            }
                        }
                    }
                }
                StyleLayerKind::Circle => {
                    let first = (frame.circles.len() / CIRCLE_INSTANCE_FLOATS) as u32;
                    // MapLibre draws circle layers over tiles in descending tile order.
                    for tile in placement_tiles.iter().rev() {
                        let Some(LayerBucket::Circles(circles)) =
                            tile.buckets.layers.get(layer_index)
                        else {
                            continue;
                        };
                        for circle in circles {
                            let Some((point, ratio)) = tile.projection.anchor(circle.anchor) else {
                                continue;
                            };
                            let depth_scale = 2.0 * ratio - 1.0;
                            let outer = f64::from(circle.radius + circle.stroke_width);
                            if outer <= 0.0 {
                                continue;
                            }
                            let center = to_clip(point);
                            let fill_ratio = if circle.stroke_width >= 0.01 {
                                circle.radius / (circle.radius + circle.stroke_width)
                            } else {
                                2.0
                            };
                            let blur = (1.0 / (surface.pixel_ratio * outer))
                                .max(f64::from(circle.blur))
                                as f32;
                            frame.circles.extend_from_slice(&[
                                center[0],
                                center[1],
                                (outer * depth_scale / surface.width * 2.0) as f32,
                                (outer * depth_scale / surface.height * 2.0) as f32,
                                fill_ratio,
                                blur,
                            ]);
                            frame.circles.extend_from_slice(&circle.fill);
                            frame.circles.extend_from_slice(&circle.stroke);
                        }
                    }
                    let count = (frame.circles.len() / CIRCLE_INSTANCE_FLOATS) as u32 - first;
                    if count > 0 {
                        frame.draws.push(StyleDraw::Circles { first, count });
                    }
                }
                StyleLayerKind::Symbol => {
                    // Symbols draw per tile in MapLibre's descending symbol tile order.
                    let draw_tiles: Vec<(usize, &SymbolBucket, SymbolDrawState)> = (0
                        ..placement_tiles.len())
                        .rev()
                        .filter_map(|tile_index| {
                            let tile = &placement_tiles[tile_index];
                            let Some(LayerBucket::Symbols(bucket)) =
                                tile.buckets.layers.get(layer_index)
                            else {
                                return None;
                            };
                            let state =
                                SymbolDrawState::new(layer, zoom, f64::from(tile.buckets.zoom))
                                    .ok()?;
                            Some((tile_index, &**bucket, state))
                        })
                        .collect();
                    // Maps-core orders each tile's symbols (`symbol-z-order`) and splits them
                    // into sort-key segments drawn by key across tiles (`symbol-sort-key`).
                    let groups = draw_groups(
                        &draw_tiles
                            .iter()
                            .map(|(tile_index, bucket, _)| (*tile_index, *bucket))
                            .collect::<Vec<_>>(),
                        &placed[layer_index],
                        bearing,
                    );
                    let tiles: Vec<(usize, &SymbolBucket, SymbolDrawState, Vec<PlacedSymbol>)> =
                        groups
                            .into_iter()
                            .filter_map(|group| {
                                let (_, bucket, state) = draw_tiles
                                    .iter()
                                    .find(|(tile_index, _, _)| *tile_index == group.tile)?;
                                Some((group.tile, *bucket, *state, group.symbols))
                            })
                            .collect();
                    frame.placed_labels += tiles
                        .iter()
                        .map(|(_, _, _, tile_symbols)| tile_symbols.len() as u32)
                        .sum::<u32>();
                    let Some(layer_state) = tiles.first().map(|(_, _, state, _)| *state) else {
                        continue;
                    };
                    // `drawSymbols`: a layer's icons over every tile, then its text.
                    if !layer_state.icon_hidden {
                        for (tile_index, bucket, state, tile_symbols) in &tiles {
                            let first = (frame.glyphs.len() / GLYPH_VERTEX_FLOATS) as u32;
                            let kind = if bucket.sdf_icons { 1.0 } else { 2.0 };
                            let icon_size = bucket.icon_size.at_zoom(zoom);
                            let icon_text_size = bucket.text_size.at_zoom(zoom);
                            let tile_projection = &placement_tiles[*tile_index].projection;
                            let shift =
                                bucket
                                    .icon_translate
                                    .uv(zoom, bearing, tile_projection.tile_px);
                            let projection = tile_projection.shifted(shift);
                            let mut quads = Vec::new();
                            for symbol in tile_symbols.iter().filter(|symbol| symbol.icon) {
                                let instance = &bucket.instances[symbol.instance];
                                let Some(icon) = &instance.icon else {
                                    continue;
                                };
                                let Some(position) = icon_atlas.icon(&icon.image) else {
                                    continue;
                                };
                                let paint = state.icon.resolve(&icon.paint);
                                if paint.opacity < 0.1 {
                                    continue;
                                }
                                let feature_size =
                                    bucket.icon_size.for_feature(icon_size, icon.sizes);
                                let rect = position.padded;
                                let uv = |tex: [f64; 4]| {
                                    let (x, y) =
                                        (f64::from(rect.x) + tex[0], f64::from(rect.y) + tex[1]);
                                    [
                                        (x / icon_atlas_size.0) as f32,
                                        (y / icon_atlas_size.1) as f32,
                                        ((x + tex[2]) / icon_atlas_size.0) as f32,
                                        ((y + tex[3]) / icon_atlas_size.1) as f32,
                                    ]
                                };
                                // The shader's corner: `offset * max(minFontScale, size)` plus
                                // the fixed pixel offset, turned by the line's angle.
                                let offsets = |quad: &IconQuad, size: f64| {
                                    let [tl, br] = quad.pixel_offsets;
                                    let scale = [
                                        f64::from(quad.min_font_scale[0]).max(size),
                                        f64::from(quad.min_font_scale[1]).max(size),
                                    ];
                                    let pixel = [
                                        [tl[0], tl[1]],
                                        [br[0], tl[1]],
                                        [tl[0], br[1]],
                                        [br[0], br[1]],
                                    ];
                                    std::array::from_fn::<[f64; 2], 4, _>(|index| {
                                        let corner = quad.corners[index];
                                        [
                                            f64::from(corner[0]) * scale[0]
                                                + f64::from(pixel[index][0]),
                                            f64::from(corner[1]) * scale[1]
                                                + f64::from(pixel[index][1]),
                                        ]
                                    })
                                };
                                if let (true, Some(line)) = (bucket.icon_along_line, &instance.line)
                                {
                                    let context = LineLabelContext {
                                        projection: &projection,
                                        pitch_with_map: bucket.icon_pitch_with_map,
                                        line: &line.points,
                                        anchor: [
                                            instance.anchor[0] * EXTENT,
                                            instance.anchor[1] * EXTENT,
                                        ],
                                        segment: line.segment,
                                        rotate_to_line: bucket.rotate_with_map,
                                    };
                                    // Every patch of an icon sits at the anchor's point on
                                    // the line (glyph offset 0).
                                    let zeros = vec![0.0; icon.quads.len()];
                                    let glyphs = LineGlyphs {
                                        offsets: &zeros,
                                        line_offset: icon.line_offset,
                                    };
                                    let Some(placed_quads) = line_label_glyphs(
                                        feature_size,
                                        &glyphs,
                                        bucket.icon_keep_upright,
                                        &context,
                                        [viewport.0, viewport.1],
                                        256.0 / surface.pixel_ratio,
                                    ) else {
                                        continue;
                                    };
                                    let anchor_w = projection.at(instance.anchor).1;
                                    let ratio =
                                        projection.size_ratio(anchor_w, bucket.icon_pitch_with_map);
                                    let mut size = feature_size;
                                    if !bucket.icon_offset {
                                        size *= ratio;
                                    }
                                    for (quad, (point, angle)) in
                                        icon.quads.iter().zip(&placed_quads)
                                    {
                                        let (sin, cos) = angle.sin_cos();
                                        let corners = offsets(quad, size).map(|[x, y]| {
                                            let label = [
                                                point[0] + cos * x - sin * y,
                                                point[1] + sin * x + cos * y,
                                            ];
                                            if bucket.icon_pitch_with_map {
                                                let (viewport_point, w) = projection.at_level(
                                                    [
                                                        label[0] / projection.tile_px,
                                                        label[1] / projection.tile_px,
                                                    ],
                                                    instance.anchor,
                                                );
                                                quad_context.map_vertex(viewport_point, w)
                                            } else {
                                                quad_context.viewport_vertex(label)
                                            }
                                        });
                                        quads.push(SymbolQuad {
                                            corners,
                                            uv: uv(quad.tex),
                                            size: size as f32,
                                            paint: paint.clone(),
                                        });
                                    }
                                    continue;
                                }
                                let Some(plane) = SymbolPlane::new(
                                    quad_context,
                                    tile_projection,
                                    [instance.anchor[0] + shift[0], instance.anchor[1] + shift[1]],
                                    bucket.icon_alignment(),
                                    bearing,
                                ) else {
                                    continue;
                                };
                                let mut size = feature_size;
                                if !bucket.icon_offset {
                                    size *= plane.ratio;
                                }
                                let mut origin = plane.origin;
                                // `updateVariableAnchors`: an icon fitted to variable text sits
                                // at the text's shifted anchor, and is hidden without one.
                                if bucket.variable_anchors && bucket.icon_text_fit {
                                    let text_shift = bucket.text_translate.uv(
                                        zoom,
                                        bearing,
                                        tile_projection.tile_px,
                                    );
                                    let text_plane = SymbolPlane::new(
                                        quad_context,
                                        tile_projection,
                                        [
                                            instance.anchor[0] + text_shift[0],
                                            instance.anchor[1] + text_shift[1],
                                        ],
                                        bucket.text_alignment(),
                                        bearing,
                                    );
                                    let label = instance.text.as_ref().and_then(|text| {
                                        variable_label(
                                            text,
                                            symbol,
                                            bucket
                                                .text_size
                                                .for_feature(icon_text_size, text.sizes),
                                        )
                                    });
                                    let (Some((_, shift)), Some(text_plane)) = (label, text_plane)
                                    else {
                                        continue;
                                    };
                                    origin = text_plane.point(shift);
                                }
                                for quad in &icon.quads {
                                    quads.push(SymbolQuad {
                                        corners: offsets(quad, size)
                                            .map(|offset| plane.vertex(origin, offset)),
                                        uv: uv(quad.tex),
                                        size: size as f32,
                                        paint: paint.clone(),
                                    });
                                }
                            }
                            let halo = bucket.sdf_icons && state.icon_halo;
                            for mode in halo_passes(halo, false) {
                                for quad in &quads {
                                    quad.push(
                                        &mut frame.glyphs,
                                        [mode[0], mode[1], surface.pixel_ratio as f32, kind],
                                    );
                                }
                            }
                            let count = (frame.glyphs.len() / GLYPH_VERTEX_FLOATS) as u32 - first;
                            if count == 0 {
                                continue;
                            }
                            // MapLibre samples plain icons `NEAREST` unless they scale.
                            let needs_linear = bucket.icons_rotated
                                || bucket.instances.iter().any(|instance| {
                                    instance
                                        .icon
                                        .as_ref()
                                        .is_some_and(|icon| icon.pixel_ratio != surface.pixel_ratio)
                                });
                            let transformed = pitched || bucket.icon_pitch_with_map;
                            let linear = bucket.sdf_icons
                                || transformed
                                || !state.icon_size_one
                                || needs_linear;
                            frame.draws.push(StyleDraw::Icons {
                                first,
                                count,
                                linear,
                            });
                        }
                    }
                    if !layer_state.text_hidden {
                        let first = (frame.glyphs.len() / GLYPH_VERTEX_FLOATS) as u32;
                        for (tile_index, bucket, state, tile_symbols) in &tiles {
                            let tile_projection = &placement_tiles[*tile_index].projection;
                            let shift =
                                bucket
                                    .text_translate
                                    .uv(zoom, bearing, tile_projection.tile_px);
                            let projection = &tile_projection.shifted(shift);
                            let text_size = bucket.text_size.at_zoom(zoom);
                            let mut quads = Vec::new();
                            for symbol in tile_symbols.iter().filter(|symbol| symbol.text) {
                                let instance = &bucket.instances[symbol.instance];
                                let Some(text) = &instance.text else {
                                    continue;
                                };
                                let paint = state.text.resolve(&text.paint);
                                if paint.opacity < 0.1 {
                                    continue;
                                }
                                let font_size = bucket.text_size.for_feature(text_size, text.sizes);
                                let uv = |rect: AtlasRect| {
                                    [
                                        (f64::from(rect.x) / atlas_width) as f32,
                                        (f64::from(rect.y) / atlas_height) as f32,
                                        (f64::from(rect.x + rect.w) / atlas_width) as f32,
                                        (f64::from(rect.y + rect.h) / atlas_height) as f32,
                                    ]
                                };
                                let (Some(line), Some(symbol_line)) = (&text.line, &instance.line)
                                else {
                                    let Some(plane) = SymbolPlane::new(
                                        quad_context,
                                        tile_projection,
                                        [
                                            instance.anchor[0] + shift[0],
                                            instance.anchor[1] + shift[1],
                                        ],
                                        bucket.text_alignment(),
                                        bearing,
                                    ) else {
                                        continue;
                                    };
                                    let mut size = font_size;
                                    if !bucket.icon_offset {
                                        size *= plane.ratio;
                                    }
                                    let font_scale = size / 24.0;
                                    let (glyphs, variable_shift) =
                                        variable_label(text, symbol, font_size)
                                            .unwrap_or((text.glyphs.as_slice(), [0.0, 0.0]));
                                    let origin = plane.point(variable_shift);
                                    for glyph in glyphs {
                                        let Some(rect) = atlas.rect(&text.stack, glyph.codepoint)
                                        else {
                                            continue;
                                        };
                                        quads.push(SymbolQuad {
                                            corners: glyph.corners.map(|[x, y]| {
                                                plane.vertex(
                                                    origin,
                                                    [
                                                        f64::from(x) * font_scale,
                                                        f64::from(y) * font_scale,
                                                    ],
                                                )
                                            }),
                                            uv: uv(rect),
                                            size: size as f32,
                                            paint: paint.clone(),
                                        });
                                    }
                                    continue;
                                };
                                let context = LineLabelContext {
                                    projection,
                                    pitch_with_map: bucket.pitch_with_map,
                                    line: &symbol_line.points,
                                    anchor: [
                                        instance.anchor[0] * EXTENT,
                                        instance.anchor[1] * EXTENT,
                                    ],
                                    segment: symbol_line.segment,
                                    rotate_to_line: bucket.rotate_with_map,
                                };
                                let glyphs = LineGlyphs {
                                    offsets: &line.offsets,
                                    line_offset: line.line_offset,
                                };
                                let Some(placed_glyphs) = line_label_glyphs(
                                    font_size,
                                    &glyphs,
                                    bucket.keep_upright,
                                    &context,
                                    [viewport.0, viewport.1],
                                    256.0 / surface.pixel_ratio,
                                ) else {
                                    continue;
                                };
                                // The shader's perspective ratio: on the map plane it grows
                                // with the distance, as the plane shrinks.
                                let anchor_w = projection.at(instance.anchor).1;
                                let ratio = projection.size_ratio(anchor_w, bucket.pitch_with_map);
                                let mut size = font_size;
                                if !bucket.icon_offset {
                                    size *= ratio;
                                }
                                let font_scale = size / 24.0;
                                for (glyph, (point, angle)) in
                                    text.glyphs.iter().zip(&placed_glyphs)
                                {
                                    let Some(rect) = atlas.rect(&text.stack, glyph.codepoint)
                                    else {
                                        continue;
                                    };
                                    let (sin, cos) = angle.sin_cos();
                                    let corner = |[x, y]: [f32; 2]| {
                                        let (x, y) =
                                            (f64::from(x) * font_scale, f64::from(y) * font_scale);
                                        let label = [
                                            point[0] + cos * x - sin * y,
                                            point[1] + sin * x + cos * y,
                                        ];
                                        if bucket.pitch_with_map {
                                            let (viewport_point, w) = projection.at_level(
                                                [
                                                    label[0] / projection.tile_px,
                                                    label[1] / projection.tile_px,
                                                ],
                                                instance.anchor,
                                            );
                                            quad_context.map_vertex(viewport_point, w)
                                        } else {
                                            quad_context.viewport_vertex(label)
                                        }
                                    };
                                    quads.push(SymbolQuad {
                                        corners: glyph.corners.map(corner),
                                        uv: uv(rect),
                                        size: size as f32,
                                        paint: paint.clone(),
                                    });
                                }
                            }
                            for mode in halo_passes(state.text_halo, state.text_halo_pass) {
                                for quad in &quads {
                                    quad.push(
                                        &mut frame.glyphs,
                                        [mode[0], mode[1], surface.pixel_ratio as f32, 0.0],
                                    );
                                }
                            }
                        }
                        let count = (frame.glyphs.len() / GLYPH_VERTEX_FLOATS) as u32 - first;
                        if count > 0 {
                            frame.draws.push(StyleDraw::Glyphs { first, count });
                        }
                    }
                }
            }
        }
        frame
    }
}

/// Whether a convex quad (corners in order) overlaps the rectangle `0..size`: separating
/// axes of the quad's edges (the rectangle's own axes are its bounding box test).
/// The zooms of a vector source the frame covers past its maximum zoom (#346).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SourceZooms {
    /// The source's maximum zoom: its deepest tiles.
    pub(crate) max_zoom: u8,
    /// The deepest zoom those tiles are sliced to ([`split_max_zoom`]).
    pub(crate) split_max_zoom: u8,
}

impl SourceZooms {
    /// A source of `max_zoom` on a map of `map_max_zoom`.
    pub(crate) fn new(max_zoom: u8, map_max_zoom: f64) -> Self {
        Self {
            max_zoom,
            split_max_zoom: split_max_zoom(max_zoom, map_max_zoom),
        }
    }
}

/// Whether a tile's local frame meets the viewport, as MapLibre's covering tiles: its
/// projected quad's bounds overlap the viewport and, under pitch and bearing, the quad
/// itself does (MapLibre's frustum culling leaves such tiles out, labels and all).
fn tile_meets_viewport(
    local: &LocalFrame,
    to_viewport: &dyn Fn(f64, f64) -> Option<([f64; 2], f64)>,
    viewport: (f64, f64),
) -> bool {
    let corners = [
        (local.west, local.north),
        (local.west + local.size, local.north),
        (local.west, local.north - local.size),
        (local.west + local.size, local.north - local.size),
    ];
    let projected: Vec<[f64; 2]> = corners
        .iter()
        .filter_map(|(x, y)| to_viewport(*x, *y).map(|(point, _)| point))
        .collect();
    if projected.is_empty() {
        return false;
    }
    let min_x = projected.iter().map(|p| p[0]).fold(f64::INFINITY, f64::min);
    let max_x = projected
        .iter()
        .map(|p| p[0])
        .fold(f64::NEG_INFINITY, f64::max);
    let min_y = projected.iter().map(|p| p[1]).fold(f64::INFINITY, f64::min);
    let max_y = projected
        .iter()
        .map(|p| p[1])
        .fold(f64::NEG_INFINITY, f64::max);
    if max_x <= 0.0 || min_x >= viewport.0 || max_y <= 0.0 || min_y >= viewport.1 {
        return false;
    }
    if let [nw, ne, sw, se] = projected[..] {
        return quad_meets_rect([nw, ne, se, sw], [viewport.0, viewport.1]);
    }
    true
}

/// The descendants of `tile` at zoom `z` whose frames are `visible`, in quadtree order;
/// `tile` itself at its own zoom.
fn visible_descendants(
    tile: TileId,
    local: LocalFrame,
    z: u8,
    visible: &dyn Fn(&LocalFrame) -> bool,
    out: &mut Vec<(TileId, LocalFrame)>,
) {
    if !visible(&local) {
        return;
    }
    if tile.z >= z {
        out.push((tile, local));
        return;
    }
    let half = local.size / 2.0;
    for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
        let Some(child) = TileId::new(tile.z + 1, tile.x * 2 + dx, tile.y * 2 + dy) else {
            continue;
        };
        let child_local = LocalFrame {
            west: local.west + f64::from(dx) * half,
            north: local.north - f64::from(dy) * half,
            size: half,
        };
        visible_descendants(child, child_local, z, visible, out);
    }
}

fn quad_meets_rect(quad: [[f64; 2]; 4], size: [f64; 2]) -> bool {
    let rect = [
        [0.0, 0.0],
        [size[0], 0.0],
        [size[0], size[1]],
        [0.0, size[1]],
    ];
    (0..4).all(|index| {
        let (a, b) = (quad[index], quad[(index + 1) % 4]);
        let axis = [b[1] - a[1], a[0] - b[0]];
        let project = |p: &[f64; 2]| p[0] * axis[0] + p[1] * axis[1];
        let (quad_min, quad_max) = quad
            .iter()
            .map(project)
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), value| {
                (lo.min(value), hi.max(value))
            });
        let (rect_min, rect_max) = rect
            .iter()
            .map(project)
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), value| {
                (lo.min(value), hi.max(value))
            });
        quad_max > rect_min && rect_max > quad_min
    })
}

/// Asks the image atlas for every icon a tile's symbols use (MapLibre's `getImages`), before
/// any frame packs it.
/// A placed variable label's quads and its `calculateVariableRenderShift` in CSS px at the
/// drawn `font_size`, or `None` without a chosen anchor.
fn variable_label<'a>(
    text: &'a SymbolText,
    symbol: &PlacedSymbol,
    font_size: f64,
) -> Option<(&'a [SymbolGlyph], [f64; 2])> {
    let variable = text.variable.as_ref()?;
    let &(anchor, offset) = variable.anchors.get(symbol.variable_anchor?)?;
    let [x1, y1, x2, y2] = text.collision_box;
    Some((
        variable.glyphs(anchor, &text.glyphs),
        render_shift(
            anchor,
            x2 - x1,
            y2 - y1,
            offset,
            variable.box_scale,
            font_size * symbol.perspective_ratio / 24.0,
        ),
    ))
}

fn request_icons(buckets: &TileStyleBuckets, images: &mut ImageStore) {
    for bucket in &buckets.layers {
        if let LayerBucket::Symbols(bucket) = bucket {
            for icon in bucket
                .instances
                .iter()
                .filter_map(|instance| instance.icon.as_ref())
            {
                images.request_icon(&icon.image);
            }
        }
    }
}

/// `drawLayerSymbols`' passes as (fill, halo) flags: halos in their own pass first when they
/// overlap neighbouring glyphs, one combined pass otherwise, fills only without a halo.
fn halo_passes(halo: bool, separate: bool) -> &'static [[f32; 2]] {
    match (halo, separate) {
        (false, _) => &[[1.0, 0.0]],
        (true, true) => &[[0.0, 1.0], [1.0, 0.0]],
        (true, false) => &[[1.0, 1.0]],
    }
}

/// What glyph and icon vertices need of the frame to reach clip space.
#[derive(Clone, Copy)]
struct QuadContext {
    surface: StyleSurface,
    /// The clip w at the viewport centre: MapLibre's `cameraToCenterDistance`.
    center_w: f64,
    cos_pitch: f64,
}

impl QuadContext {
    fn clip(&self, viewport_point: [f64; 2]) -> [f64; 2] {
        let surface = self.surface;
        [
            (viewport_point[0] + surface.margin) / surface.width * 2.0 - 1.0,
            1.0 - (viewport_point[1] + surface.margin) / surface.height * 2.0,
        ]
    }

    /// A vertex in viewport px: clip w 1 and the shader's gamma scale 1.
    fn viewport_vertex(&self, viewport_point: [f64; 2]) -> [f32; 4] {
        let [x, y] = self.clip(viewport_point);
        [x as f32, y as f32, 1.0, 1.0]
    }

    /// A vertex on the map plane, projected to viewport px with clip w: MapLibre's
    /// `gamma_scale / u_gamma_scale`, `w / (cos(pitch) cameraToCenterDistance)`, sharpens
    /// the edges of glyphs that lie on the pitched plane.
    fn map_vertex(&self, viewport_point: [f64; 2], w: f64) -> [f32; 4] {
        let [x, y] = self.clip(viewport_point);
        [
            (x * w) as f32,
            (y * w) as f32,
            (w / (self.cos_pitch * self.center_w)) as f32,
            w as f32,
        ]
    }
}

/// A point symbol's label plane this frame, as MapLibre's symbol shaders build it
/// (`u_label_plane_matrix`, `u_coord_matrix`, `u_rotate_symbol`): quads and variable shifts
/// take its [`LabelAxes`] from an origin that is in viewport CSS px, or on the pitched map
/// plane in CSS px at the drawn zoom.
struct SymbolPlane<'a> {
    context: QuadContext,
    projection: &'a TileProjection<'a>,
    pitch_with_map: bool,
    anchor: [f64; 2],
    origin: [f64; 2],
    axes: LabelAxes,
    /// The shader's perspective ratio at the anchor.
    ratio: f64,
}

impl<'a> SymbolPlane<'a> {
    /// `anchor` is tile-normalized and already translated; `None` behind the camera.
    fn new(
        context: QuadContext,
        projection: &'a TileProjection<'a>,
        anchor: [f64; 2],
        alignment: SymbolAlignment,
        bearing: f64,
    ) -> Option<Self> {
        let (point, w) = projection.at(anchor);
        (w > 0.0).then(|| Self {
            context,
            projection,
            pitch_with_map: alignment.pitch_with_map,
            anchor,
            origin: if alignment.pitch_with_map {
                [
                    anchor[0] * projection.tile_px,
                    anchor[1] * projection.tile_px,
                ]
            } else {
                point
            },
            axes: projection.label_axes(anchor, alignment, bearing),
            ratio: projection.size_ratio(w, alignment.pitch_with_map),
        })
    }

    /// The origin moved by an offset along the plane's axes.
    fn point(&self, offset: [f64; 2]) -> [f64; 2] {
        let [x, y] = self.axes.apply(offset);
        [self.origin[0] + x, self.origin[1] + y]
    }

    /// The vertex at `offset` from a point of this plane.
    fn vertex(&self, origin: [f64; 2], offset: [f64; 2]) -> [f32; 4] {
        let [x, y] = self.axes.apply(offset);
        let point = [origin[0] + x, origin[1] + y];
        if self.pitch_with_map {
            let (viewport_point, w) = self.projection.at_level(
                [
                    point[0] / self.projection.tile_px,
                    point[1] / self.projection.tile_px,
                ],
                self.anchor,
            );
            self.context.map_vertex(viewport_point, w)
        } else {
            self.context.viewport_vertex(point)
        }
    }
}

/// One glyph or icon quad: corners (tl, tr, bl, br) as (clip x w, clip y w, gamma scale,
/// w), atlas uv rect (u0, v0, u1, v1), size (`text-size` or `icon-size` with the
/// perspective ratio) and resolved paint.
struct SymbolQuad {
    corners: [[f32; 4]; 4],
    uv: [f32; 4],
    size: f32,
    paint: SymbolPaint,
}

impl SymbolQuad {
    /// Six vertices, with `mode` (fill?, halo?, device pixel ratio, kind: 0 glyph, 1 SDF
    /// icon, 2 plain icon).
    fn push(&self, out: &mut Vec<f32>, mode: [f32; 4]) {
        let [u0, v0, u1, v1] = self.uv;
        let [tl, tr, bl, br] = self.corners;
        let paint = &self.paint;
        for (position, uv) in [
            (tl, [u0, v0]),
            (tr, [u1, v0]),
            (bl, [u0, v1]),
            (bl, [u0, v1]),
            (tr, [u1, v0]),
            (br, [u1, v1]),
        ] {
            out.extend_from_slice(&position);
            out.extend_from_slice(&uv);
            out.extend_from_slice(&[self.size, paint.opacity, paint.halo_width, paint.halo_blur]);
            out.extend_from_slice(&mode);
            out.extend_from_slice(&paint.color);
            out.extend_from_slice(&paint.halo_color);
        }
    }
}

/// A visible tile's tile frame and first vertices in this frame's line, fill and outline bytes.
#[derive(Clone, Copy)]
struct TileBase {
    frame: u32,
    line: u32,
    fill: u32,
    outline: u32,
}

/// One tile's fill triangles and `fill-antialias` outline quads in tile-normalized coordinates,
/// clipped to the tile. A patterned vertex carries its position in pattern pixels at the
/// camera's tile zoom: MapLibre's `u_pixel_coord_upper/lower` (the tile's pixel origin at that
/// zoom) plus `u_scale.x * a_pos`, with whole pattern periods of the origin removed. Features
/// whose image is not in the atlas (missing from the sprite, or the sprite still loading) are
/// skipped, as MapLibre skips pattern tiles until their images arrive.
fn build_tile_fills(
    buckets: &TileStyleBuckets,
    tile: TileId,
    tile_zoom: u8,
    atlas: &ImageAtlas,
    generation: u64,
) -> StyleTileFills {
    // The tile's size and origin in px at the tile zoom (512 px tiles).
    let size = 512.0 * (f64::from(tile_zoom) - f64::from(tile.z)).exp2();
    let origin = [f64::from(tile.x) * size, f64::from(tile.y) * size];
    let mut fill_bytes = Vec::new();
    let mut outline_bytes = Vec::new();
    let mut ranges = Vec::new();
    let fill_count = |bytes: &Vec<u8>| (bytes.len() as u64 / FILL_VERTEX_SIZE) as u32;
    let outline_count = |bytes: &Vec<u8>| (bytes.len() as u64 / FILL_OUTLINE_VERTEX_SIZE) as u32;
    for (layer_index, bucket) in buckets.layers.iter().enumerate() {
        let LayerBucket::Fills {
            fills,
            antialias,
            outline_color,
            ..
        } = bucket
        else {
            continue;
        };
        let (fill_first, outline_first) = (fill_count(&fill_bytes), outline_count(&outline_bytes));
        for fill in fills {
            let position = match &fill.pattern {
                Some(id) => match atlas.pattern(id) {
                    Some(position) => Some(position),
                    None => continue,
                },
                None => None,
            };
            let normalized = |vertex: [f64; 2]| [vertex[0] / 8192.0, vertex[1] / 8192.0];
            let pattern_at = |vertex: [f64; 2]| {
                position.map(|position| {
                    let [u, v] = normalized(vertex);
                    PatternVertex::new(
                        &position,
                        atlas,
                        [origin[0] + u * size, origin[1] + v * size],
                        origin,
                    )
                })
            };
            let pattern_flags = position.map_or(0, |position| {
                FILL_FLAG_PATTERN | if position.sdf { FILL_FLAG_SDF } else { 0 }
            });
            let paint = FillPaint {
                color: fill.color,
                opacity: fill.opacity,
                flags: pattern_flags | FILL_FLAG_CLIP_TO_TILE,
            };
            let to_f32 = |point: [f64; 2]| point.map(|value| value as f32);
            for &index in &fill.triangles {
                let vertex = fill.vertices[index as usize];
                push_pattern_fill_vertex(
                    &mut fill_bytes,
                    to_f32(normalized(vertex)),
                    pattern_attributes(pattern_at(vertex).as_ref()),
                    paint,
                );
            }
            if !antialias {
                continue;
            }
            // `fillOutlinePattern` without `fill-outline-color`, `fillOutline` otherwise.
            let outline_paint = FillPaint {
                color: fill.outline_color,
                opacity: fill.opacity,
                flags: if *outline_color { 0 } else { pattern_flags } | FILL_FLAG_CLIP_TO_TILE,
            };
            for &[a, b] in &fill.outline {
                let (a, b) = (fill.vertices[a as usize], fill.vertices[b as usize]);
                let patterns = if *outline_color {
                    [pattern_attributes(None); 2]
                } else {
                    [a, b].map(|vertex| pattern_attributes(pattern_at(vertex).as_ref()))
                };
                push_pattern_outline_segment(
                    &mut outline_bytes,
                    to_f32(normalized(a)),
                    to_f32(normalized(b)),
                    patterns,
                    outline_paint,
                );
            }
        }
        ranges.push((
            layer_index,
            fill_first,
            fill_count(&fill_bytes) - fill_first,
            outline_first,
            outline_count(&outline_bytes) - outline_first,
        ));
    }
    StyleTileFills {
        tile_zoom,
        atlas_revision: atlas.revision,
        generation,
        fill_bytes,
        outline_bytes,
        ranges,
    }
}

/// One tile's line strips in tile-normalized coordinates, clipped to the tile, with MapLibre's
/// dash coordinates for the camera's tile zoom (`u_tileratio`). `line-pattern` strips (#349)
/// carry their image from `images` and their distance along the line in px at that zoom
/// (`u_scale.x`); features whose image is not in the atlas are skipped, as MapLibre skips
/// pattern tiles until their images arrive.
fn build_tile_lines(
    buckets: &TileStyleBuckets,
    z: u8,
    tile_zoom: u8,
    generation: u64,
    atlas: &mut LineAtlas,
    images: &ImageAtlas,
) -> StyleTileLines {
    let atlas_height = LINE_ATLAS_HEIGHT as f32;
    let tile_ratio = (f64::from(tile_zoom) - f64::from(z)).exp2() / 16.0;
    let mut bytes = Vec::new();
    let mut ranges = Vec::new();
    let mut patterned = false;
    let vertex_count =
        |bytes: &Vec<u8>| (bytes.len() as u64 / RETAINED_POLYGON_STROKE_VERTEX_SIZE) as u32;
    for (layer_index, bucket) in buckets.layers.iter().enumerate() {
        let LayerBucket::Lines(lines) = bucket else {
            continue;
        };
        let first = vertex_count(&bytes);
        let layer_pattern = lines.iter().any(|line| line.pattern.is_some());
        patterned |= layer_pattern;
        for line in lines {
            if let Some(id) = &line.pattern {
                let Some(position) = images.pattern(id) else {
                    continue;
                };
                let pattern = LinePattern::new(&position, images);
                for &index in &line.mesh.indices {
                    let vertex = line.mesh.vertices[index as usize];
                    push_line_pattern_vertex(
                        &mut bytes,
                        vertex.point.map(|value| (value / 8192.0) as f32),
                        vertex.extrude.map(|value| value as f32),
                        vertex.normal,
                        line.width,
                        &pattern,
                        (f64::from(vertex.linesofar) * tile_ratio) as f32,
                        line.opacity,
                        [0.0, 0.0, 1.0, 1.0],
                    );
                }
                continue;
            }
            let dash = line.dash.as_ref().and_then(|dash| {
                let entry = atlas.dash(&dash.dasharray, dash.round)?;
                let period = if dash.integer_period {
                    entry.width.trunc()
                } else {
                    entry.width
                };
                (period > 0.0).then_some((entry, period))
            });
            for &index in &line.mesh.indices {
                let vertex = line.mesh.vertices[index as usize];
                let dash = dash.map_or(NO_DASH, |(entry, period)| {
                    [
                        (f64::from(vertex.linesofar) * tile_ratio
                            / f64::from(period)
                            / f64::from(line.width)) as f32,
                        (entry.y + 0.5) / atlas_height,
                        entry.height / 2.0 / atlas_height,
                        period,
                    ]
                });
                push_line_strip_vertex(
                    &mut bytes,
                    vertex.point.map(|value| (value / 8192.0) as f32),
                    vertex.extrude.map(|value| value as f32),
                    vertex.normal,
                    line.width,
                    line.color,
                    dash,
                    [0.0, 0.0, 1.0, 1.0],
                );
            }
        }
        ranges.push((
            layer_index,
            first,
            vertex_count(&bytes) - first,
            layer_pattern,
        ));
    }
    StyleTileLines {
        tile_zoom,
        atlas_revision: patterned.then_some(images.revision),
        generation,
        bytes,
        ranges,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn varint(mut value: u64, out: &mut Vec<u8>) {
        loop {
            let byte = (value & 0x7f) as u8;
            value >>= 7;
            if value == 0 {
                out.push(byte);
                return;
            }
            out.push(byte | 0x80);
        }
    }

    fn field(number: u32, bytes: &[u8], out: &mut Vec<u8>) {
        varint(u64::from(number << 3 | 2), out);
        varint(bytes.len() as u64, out);
        out.extend_from_slice(bytes);
    }

    /// One `places` layer with a point at tile (2048, 2048) named "Zürich", rank 2.
    fn places_tile() -> Vec<u8> {
        let mut feature = Vec::new();
        let mut tags = Vec::new();
        for tag in [0, 0, 1, 1] {
            varint(tag, &mut tags);
        }
        field(2, &tags, &mut feature);
        varint(3 << 3, &mut feature);
        varint(1, &mut feature);
        let mut geometry = Vec::new();
        for value in [9_u64, 4096, 4096] {
            varint(value, &mut geometry);
        }
        field(4, &geometry, &mut feature);
        let mut layer = Vec::new();
        field(1, b"places", &mut layer);
        field(2, &feature, &mut layer);
        field(3, b"name", &mut layer);
        field(3, b"rank", &mut layer);
        let mut name = Vec::new();
        field(1, "Zürich".as_bytes(), &mut name);
        field(4, &name, &mut layer);
        let mut rank = Vec::new();
        varint(5 << 3, &mut rank);
        varint(2, &mut rank);
        field(4, &rank, &mut layer);
        let mut tile = Vec::new();
        field(3, &layer, &mut tile);
        tile
    }

    /// One `streets` layer with a line across the tile, (1024, 2048) to (3072, 2048).
    fn streets_tile() -> Vec<u8> {
        let mut feature = Vec::new();
        varint(3 << 3, &mut feature);
        varint(2, &mut feature);
        let mut geometry = Vec::new();
        // MoveTo once (zigzag 1024, 2048), LineTo once (zigzag +2048, 0).
        for value in [9_u64, 2048, 4096, 10, 4096, 0] {
            varint(value, &mut geometry);
        }
        field(4, &geometry, &mut feature);
        let mut layer = Vec::new();
        field(1, b"streets", &mut layer);
        field(2, &feature, &mut layer);
        let mut tile = Vec::new();
        field(3, &layer, &mut tile);
        tile
    }

    #[test]
    fn line_pattern_strips_draw_with_their_program_once_their_sprite_arrives() {
        let mut images = ImageStore::default();
        let mut symbols = StyleSymbols::default();
        symbols
            .set_layers(
                r#"[{"id":"rail","type":"line","source":"v","source-layer":"streets",
                     "paint":{"line-pattern":"track","line-width":6,"line-opacity":0.5}}]"#,
                &mut images,
            )
            .unwrap();
        symbols
            .upload("s", (7, 66, 45), &streets_tile(), &mut images)
            .unwrap();
        // Without its image the strip is left out, as MapLibre skips the tile.
        let frame = centred_frame(&mut symbols, &mut images);
        assert!(frame.draws.is_empty(), "{:?}", frame.draws);

        let sheet = vec![255_u8; 16 * 8 * 4];
        images
            .add_sprite(
                r#"{"track":{"x":0,"y":0,"width":16,"height":8,"pixelRatio":1}}"#,
                &sheet,
                16,
                8,
            )
            .unwrap();
        // The atlas revision rebuilds the strip without a relayout.
        let frame = centred_frame(&mut symbols, &mut images);
        let [
            StyleDraw::Lines {
                first: 0,
                count,
                pattern: true,
                ..
            },
        ] = frame.draws[..]
        else {
            panic!("{:?}", frame.draws)
        };
        let bytes = frame.line_bytes.expect("new line bytes");
        let vertices = bytes
            .as_chunks::<{ RETAINED_POLYGON_STROKE_VERTEX_SIZE as usize }>()
            .0;
        assert_eq!(vertices.len(), count as usize);
        let float = |vertex: &[u8], at: usize| {
            f32::from_le_bytes(vertex[at * 4..at * 4 + 4].try_into().unwrap())
        };
        // (px along at tile zoom 7, display width, display height, opacity): the line spans
        // half the 512 px tile.
        let along = vertices
            .iter()
            .map(|vertex| float(vertex, 12))
            .fold(0.0_f32, f32::max);
        assert!((along - 256.0).abs() < 1.0, "{along}");
        for vertex in vertices {
            assert_eq!(
                [float(vertex, 13), float(vertex, 14), float(vertex, 15)],
                [16.0, 8.0, 0.5]
            );
        }
    }

    #[test]
    fn lays_out_places_and_places_one_label_per_point() {
        let mut images = ImageStore::default();
        let mut symbols = StyleSymbols::default();
        symbols
            .set_layers(
                r##"[
                {"id":"dots","type":"circle","source":"v","source-layer":"places",
                 "paint":{"circle-radius":["interpolate",["linear"],["get","rank"],2,5,8,3],"circle-color":"#1f2937"}},
                {"id":"labels","type":"symbol","source":"v","source-layer":"places",
                 "layout":{"text-field":["get","name"],"text-font":["NotoSans-Regular"],"text-anchor":"left",
                           "text-offset":[0.6,0],"text-size":["interpolate",["linear"],["get","rank"],2,20,8,13]},
                 "paint":{"text-color":"#111827","text-halo-color":"#ffffff","text-halo-width":1.5}}
            ]"##,
                &mut images,
            )
            .unwrap();
        symbols
            .upload("s", (7, 66, 45), &places_tile(), &mut images)
            .unwrap();
        assert_eq!(
            symbols.missing_glyph_ranges(),
            vec!["0:NotoSans-Regular".to_owned()]
        );
        add_glyphs(&mut symbols, &mut images);
        assert!(symbols.missing_glyph_ranges().is_empty());

        let frame = centred_frame(&mut symbols, &mut images);
        assert_eq!(frame.placed_labels, 1);
        assert_eq!(frame.draws.len(), 2);
        assert_eq!(frame.circles.len(), CIRCLE_INSTANCE_FLOATS);
        // "Zürich": six inked glyphs, halo then fill pass, six vertices each.
        assert_eq!(frame.glyphs.len(), 6 * 2 * 6 * GLYPH_VERTEX_FLOATS);
        // The circle sits on the anchor: tile centre at the screen centre.
        assert!(frame.circles[0].abs() < 1e-6 && frame.circles[1].abs() < 1e-6);
        assert_eq!(GLYPH_VERTEX_SIZE, 88);
        assert!(symbols.atlas().width > 0);
        symbols.evict("s", (7, 66, 45));
        assert!(symbols.missing_glyph_ranges().is_empty());
    }

    #[test]
    fn source_tiles_split_into_the_camera_tile_zoom_then_stretch_past_the_split_zoom() {
        let mut images = ImageStore::default();
        let mut symbols = StyleSymbols::default();
        symbols
            .set_layers(
                r##"[{"id":"labels","type":"symbol","source":"v","source-layer":"places",
                 "layout":{"text-field":["step",["zoom"],["get","name"],8,["upcase",["get","name"]]],
                           "text-font":["NotoSans-Regular"]}}]"##,
                &mut images,
            )
            .unwrap();
        symbols
            .upload("s", (7, 66, 45), &places_tile(), &mut images)
            .unwrap();
        add_glyphs(&mut symbols, &mut images);
        // The camera at `zoom` over the z7 tile, centred: whether tiles were laid out again,
        // the placed labels, and each retained tile with its layout zoom and label text.
        type Retained = Vec<(TileKey, u8, String)>;
        let mut frame_at =
            |zoom: f64, zooms: SourceZooms| -> (Option<Vec<String>>, u32, Retained) {
                let mut view_projection = [0.0_f32; 16];
                view_projection[0] = 2.0 / 720.0;
                view_projection[5] = 2.0 / 480.0;
                view_projection[10] = 1.0;
                view_projection[15] = 1.0;
                let size = 512.0 * (zoom - 7.0).exp2();
                let local = LocalFrame {
                    west: -size / 2.0,
                    north: size / 2.0,
                    size,
                };
                let frame = symbols.frame(
                    "s",
                    &[(TileId::new(7, 66, 45).unwrap(), local)],
                    zooms,
                    view_projection,
                    StyleSurface {
                        width: 720.0,
                        height: 480.0,
                        margin: 0.0,
                        pixel_ratio: 1.0,
                    },
                    &mut LineAtlas::new(),
                    &mut images,
                    None,
                );
                let mut retained: Retained = symbols
                    .tiles
                    .iter()
                    .map(|((_, key), tile)| {
                        let text = match tile.buckets.layers.first() {
                            Some(LayerBucket::Symbols(bucket)) => bucket
                                .instances
                                .first()
                                .and_then(|instance| instance.text.as_ref())
                                .map(|text| {
                                    text.glyphs
                                        .iter()
                                        .filter_map(|glyph| char::from_u32(glyph.codepoint))
                                        .collect()
                                })
                                .unwrap_or_default(),
                            _ => String::new(),
                        };
                        (*key, tile.buckets.zoom, text)
                    })
                    .collect();
                retained.sort();
                (frame.relayout, frame.placed_labels, retained)
            };
        let source = |zoom: u8, text: &str| ((7, 66, 45), zoom, text.to_owned());
        // A parent tile under a deeper camera draws as it is, as while its children load.
        let parent = SourceZooms::new(14, 22.0);
        assert_eq!(frame_at(8.5, parent), (None, 1, vec![source(7, "Zürich")]));
        // Past the source's max zoom, MapLibre slices it into the visible z8 tiles. The
        // label sits on the corner of all four; only the south-east one owns its anchor.
        let split = SourceZooms::new(7, 22.0);
        assert_eq!(split.split_max_zoom, 18);
        let (relayout, placed, retained) = frame_at(8.5, split);
        assert_eq!((relayout, placed), (Some(Vec::new()), 1));
        assert_eq!(
            retained,
            vec![
                source(7, "Zürich"),
                ((8, 132, 90), 8, String::new()),
                ((8, 132, 91), 8, String::new()),
                ((8, 133, 90), 8, String::new()),
                ((8, 133, 91), 8, "ZÜRICH".to_owned()),
            ]
        );
        // Within the same tile zoom nothing is sliced or laid out again.
        assert_eq!(frame_at(8.9, split).0, None);
        // Back at the source zoom the sliced tiles go.
        assert_eq!(frame_at(7.5, split), (None, 1, vec![source(7, "Zürich")]));
        // Past the split zoom the deepest split tile stretches (here the source tile).
        let stretched = SourceZooms {
            max_zoom: 7,
            split_max_zoom: 7,
        };
        assert_eq!(
            frame_at(8.5, stretched),
            (Some(Vec::new()), 1, vec![source(8, "ZÜRICH")])
        );
        assert_eq!(
            frame_at(7.5, stretched),
            (Some(Vec::new()), 1, vec![source(7, "Zürich")])
        );
    }

    #[test]
    fn queries_hit_drawn_circles_and_placed_labels_top_layer_first() {
        let mut images = ImageStore::default();
        let mut symbols = StyleSymbols::default();
        symbols
            .set_layers(
                r##"[
                {"id":"roads","type":"line","source":"v","source-layer":"streets"},
                {"id":"dots","type":"circle","source":"v","source-layer":"places",
                 "paint":{"circle-radius":14,"circle-stroke-width":1}},
                {"id":"labels","type":"symbol","source":"v","source-layer":"places",
                 "layout":{"text-field":["get","name"],"text-font":["NotoSans-Regular"],"text-anchor":"left",
                           "text-offset":[0.6,0],"text-size":20}}
            ]"##,
                &mut images,
            )
            .unwrap();
        symbols
            .upload("s", (7, 66, 45), &places_tile(), &mut images)
            .unwrap();
        add_glyphs(&mut symbols, &mut images);
        // Nothing is drawn before the first frame.
        assert_eq!(
            symbols.query_rendered_features([360.0, 240.0], &["dots", "labels"]),
            Ok("[]".to_owned())
        );
        centred_frame(&mut symbols, &mut images);

        let names =
            |symbols: &StyleSymbols, point: [f64; 2], layers: &[&str]| -> Vec<(String, String)> {
                let json = symbols.query_rendered_features(point, layers).unwrap();
                let features: serde_json::Value = serde_json::from_str(&json).unwrap();
                features
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|feature| {
                        assert_eq!(feature["sourceLayer"], "places");
                        assert_eq!(feature["properties"]["rank"], 2);
                        (
                            feature["layer"]["id"].as_str().unwrap().to_owned(),
                            feature["properties"]["name"].as_str().unwrap().to_owned(),
                        )
                    })
                    .collect()
            };
        let zurich = |layer: &str| (layer.to_owned(), "Zürich".to_owned());
        // The circle (radius plus stroke 15 px) sits on the anchor at the screen centre.
        assert_eq!(
            names(&symbols, [360.0, 240.0], &["dots", "labels"]),
            vec![zurich("dots")]
        );
        assert_eq!(
            names(&symbols, [374.9, 240.0], &["dots"]),
            vec![zurich("dots")]
        );
        assert!(names(&symbols, [375.0, 240.0], &["dots"]).is_empty());
        // The label's box starts 12 px (0.6 em) right of the anchor.
        assert_eq!(
            names(&symbols, [400.0, 240.0], &["dots", "labels"]),
            vec![zurich("labels")]
        );
        assert!(names(&symbols, [400.0, 240.0], &["dots"]).is_empty());
        assert!(names(&symbols, [360.0, 300.0], &["dots", "labels"]).is_empty());
        // Where both draw, the upper layer comes first.
        assert_eq!(
            names(&symbols, [372.0, 240.0], &["dots", "labels"]),
            vec![zurich("labels"), zurich("dots")]
        );
        // Line and unknown layers are refused, not silently empty.
        assert!(
            symbols
                .query_rendered_features([0.0, 0.0], &["roads"])
                .is_err()
        );
        assert!(
            symbols
                .query_rendered_features([0.0, 0.0], &["lakes"])
                .is_err()
        );
        // An evicted tile takes its features out of later frames' queries.
        symbols.evict("s", (7, 66, 45));
        centred_frame(&mut symbols, &mut images);
        assert!(names(&symbols, [360.0, 240.0], &["dots", "labels"]).is_empty());
    }

    fn add_glyphs(symbols: &mut StyleSymbols, images: &mut ImageStore) {
        let glyphs = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../oracle/glyphs/NotoSans-Regular/0-255.pbf"
        ))
        .unwrap();
        symbols
            .add_glyphs("NotoSans-Regular", 0, &glyphs, images)
            .unwrap();
    }

    /// A 512 px tile centred in a 720 x 480 surface without margin: local = screen.
    fn centred_frame(symbols: &mut StyleSymbols, images: &mut ImageStore) -> StyleFrame {
        let (width, height) = (720.0_f32, 480.0_f32);
        let mut view_projection = [0.0_f32; 16];
        view_projection[0] = 2.0 / width;
        view_projection[5] = 2.0 / height;
        view_projection[10] = 1.0;
        view_projection[15] = 1.0;
        let tile = TileId::new(7, 66, 45).unwrap();
        let local = LocalFrame {
            west: -256.0,
            north: 256.0,
            size: 512.0,
        };
        symbols.frame(
            "s",
            &[(tile, local)],
            SourceZooms::new(14, 22.0),
            view_projection,
            StyleSurface {
                width: f64::from(width),
                height: f64::from(height),
                margin: 0.0,
                pixel_ratio: 1.0,
            },
            &mut LineAtlas::new(),
            images,
            None,
        )
    }

    #[test]
    fn circles_and_labels_stand_on_raised_ground() {
        let mut images = ImageStore::default();
        let mut symbols = StyleSymbols::default();
        symbols
            .set_layers(
                r##"[
                {"id":"dots","type":"circle","source":"v","source-layer":"places",
                 "paint":{"circle-radius":5,"circle-color":"#1f2937"}},
                {"id":"labels","type":"symbol","source":"v","source-layer":"places",
                 "layout":{"text-field":["get","name"],"text-font":["NotoSans-Regular"]}}
            ]"##,
                &mut images,
            )
            .unwrap();
        symbols
            .upload("s", (7, 66, 45), &places_tile(), &mut images)
            .unwrap();
        add_glyphs(&mut symbols, &mut images);
        let tile = TileId::new(7, 66, 45).unwrap();
        let local = LocalFrame {
            west: -256.0,
            north: 256.0,
            size: 512.0,
        };
        // A view in which a point moves up the screen by half its height.
        let mut view_projection = [0.0_f32; 16];
        view_projection[0] = 2.0 / 720.0;
        view_projection[5] = 2.0 / 480.0;
        view_projection[9] = 1.0 / 480.0;
        view_projection[10] = 1.0;
        view_projection[15] = 1.0;
        let mut tops = |ground: Option<Ground<'_>>| {
            let frame = symbols.frame(
                "s",
                &[(tile, local)],
                SourceZooms::new(14, 22.0),
                view_projection,
                StyleSurface {
                    width: 720.0,
                    height: 480.0,
                    margin: 0.0,
                    pixel_ratio: 1.0,
                },
                &mut LineAtlas::new(),
                &mut images,
                ground,
            );
            assert_eq!(frame.placed_labels, 1);
            [frame.circles[1], frame.glyphs[1]]
        };
        let height = |id: TileId, uv: [f64; 2]| {
            assert_eq!(id, tile);
            // The place is in the middle of the tile.
            assert!((uv[0] - 0.5).abs() < 0.01 && (uv[1] - 0.5).abs() < 0.01);
            96.0
        };
        let flat = tops(None);
        let raised = tops(Some(&height));
        for (flat, raised) in flat.iter().zip(raised) {
            // 48 px of 480, over a clip range of 2.
            assert!((raised - flat - 0.2).abs() < 1e-4, "{flat} -> {raised}");
        }
    }

    /// The first glyph of one Zürich label under a local-to-clip matrix, as
    /// `(tl, tr, w of its vertices)` in clip space.
    fn label_quad(layout: &str, view_projection: [f32; 16]) -> ([f32; 2], [f32; 2], Vec<f32>) {
        let mut images = ImageStore::default();
        let mut symbols = StyleSymbols::default();
        symbols
            .set_layers(
                &format!(
                    r##"[{{"id":"p","type":"symbol","source":"v","source-layer":"places",
                     "layout":{{"text-field":["get","name"],"text-font":["NotoSans-Regular"],
                               "text-allow-overlap":true,{layout}}}}}]"##
                ),
                &mut images,
            )
            .unwrap();
        symbols
            .upload("s", (7, 66, 45), &places_tile(), &mut images)
            .unwrap();
        add_glyphs(&mut symbols, &mut images);
        let tile = TileId::new(7, 66, 45).unwrap();
        let local = LocalFrame {
            west: -256.0,
            north: 256.0,
            size: 512.0,
        };
        let frame = symbols.frame(
            "s",
            &[(tile, local)],
            SourceZooms::new(14, 22.0),
            view_projection,
            StyleSurface {
                width: 720.0,
                height: 480.0,
                margin: 0.0,
                pixel_ratio: 1.0,
            },
            &mut LineAtlas::new(),
            &mut images,
            None,
        );
        assert_eq!(frame.placed_labels, 1);
        let vertex = |index: usize| {
            let v = &frame.glyphs[index * GLYPH_VERTEX_FLOATS..];
            ([v[0] / v[3], v[1] / v[3]], v[3])
        };
        (
            vertex(0).0,
            vertex(1).0,
            (0..6).map(|index| vertex(index).1).collect(),
        )
    }

    /// Screen-up map east (the camera turned 90 degrees clockwise) in a 720 x 480 surface.
    fn east_up_view() -> [f32; 16] {
        let mut view_projection = [0.0_f32; 16];
        view_projection[1] = 2.0 / 480.0;
        view_projection[4] = -2.0 / 720.0;
        view_projection[10] = 1.0;
        view_projection[15] = 1.0;
        view_projection
    }

    #[test]
    fn point_labels_turn_with_the_map_only_when_aligned_to_it() {
        // Viewport-aligned text stays level on the turned map.
        let (tl, tr, _) = label_quad(r#""text-rotation-alignment":"viewport""#, east_up_view());
        assert!(
            tr[0] > tl[0] && (tr[1] - tl[1]).abs() < 1e-5,
            "{tl:?} {tr:?}"
        );
        // Map-aligned text reads along the map's east, up the screen, at either pitch plane.
        for pitch in ["viewport", "map"] {
            let layout =
                format!(r#""text-rotation-alignment":"map","text-pitch-alignment":"{pitch}""#);
            let (tl, tr, _) = label_quad(&layout, east_up_view());
            assert!(
                tr[1] > tl[1] && (tr[0] - tl[0]).abs() < 1e-5,
                "{tl:?} {tr:?}"
            );
        }
    }

    #[test]
    fn point_labels_lie_on_the_map_plane_when_pitched_with_it() {
        // Depth grows up the screen; the anchor is at the centre (w 1).
        let mut pitched = [0.0_f32; 16];
        pitched[0] = 2.0 / 720.0;
        pitched[5] = 2.0 / 480.0;
        pitched[10] = 1.0;
        pitched[7] = 0.001;
        pitched[15] = 1.0;
        let (_, _, level) = label_quad(r#""text-pitch-alignment":"viewport""#, pitched);
        assert!(level.iter().all(|w| (w - 1.0).abs() < 1e-6), "{level:?}");
        let (_, _, on_map) = label_quad(r#""text-pitch-alignment":"map""#, pitched);
        assert!(on_map.iter().any(|w| (w - 1.0).abs() > 1e-4), "{on_map:?}");
    }

    #[test]
    fn icons_lay_out_once_their_sprite_arrives_and_draw_before_their_text() {
        let mut images = ImageStore::default();
        let mut symbols = StyleSymbols::default();
        symbols
            .set_layers(
                r##"[{"id":"pois","type":"symbol","source":"v","source-layer":"places",
                 "layout":{"icon-image":"dot","icon-anchor":"bottom","text-field":["get","name"],
                           "text-font":["NotoSans-Regular"],"text-anchor":"top"}}]"##,
                &mut images,
            )
            .unwrap();
        assert!(symbols.uses_icons());
        symbols
            .upload("s", (7, 66, 45), &places_tile(), &mut images)
            .unwrap();
        add_glyphs(&mut symbols, &mut images);
        // Without its image the symbol is text only.
        let frame = centred_frame(&mut symbols, &mut images);
        assert!(matches!(frame.draws[..], [StyleDraw::Glyphs { .. }]));

        // An 8 x 6 sprite image at pixel ratio 2: 4 x 3 CSS px.
        let sheet = vec![255_u8; 8 * 6 * 4];
        images
            .add_sprite(
                r#"{"dot":{"x":0,"y":0,"width":8,"height":6,"pixelRatio":2}}"#,
                &sheet,
                8,
                6,
            )
            .unwrap();
        symbols.relayout(&mut images).unwrap();
        let frame = centred_frame(&mut symbols, &mut images);
        let [
            StyleDraw::Icons {
                first: 0,
                count: 6,
                linear,
            },
            StyleDraw::Glyphs { first: 6, .. },
        ] = frame.draws[..]
        else {
            panic!("{:?}", frame.draws)
        };
        // The image's pixel ratio differs from the device's: MapLibre samples it linearly.
        assert!(linear);
        // `icon-anchor: bottom` over the anchor at the screen centre, one image pixel (half a
        // CSS px) of padding around the quad: x -2.5..2.5 and y -3.5..0.5 CSS px.
        let corner = |vertex: usize| {
            let at = vertex * GLYPH_VERTEX_FLOATS;
            (
                f64::from(frame.glyphs[at]) * 360.0,
                f64::from(frame.glyphs[at + 1]) * -240.0,
            )
        };
        let (left, top) = corner(0);
        let (right, bottom) = corner(5);
        for (actual, expected) in [(left, -2.5), (top, -3.5), (right, 2.5), (bottom, 0.5)] {
            assert!((actual - expected).abs() < 1e-3, "{actual} vs {expected}");
        }
        // Plain icon kind.
        assert_eq!(frame.glyphs[13], 2.0);
    }
}
