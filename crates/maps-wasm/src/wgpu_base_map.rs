//! The WebGPU base-map renderer: the surface and device, the JavaScript boundary, and the order
//! in which a frame draws its layers. Each kind of layer owns its GPU resources in a module of
//! its own.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use maps_core::symbol::{FADE_DURATION_MS, ImageStore, ZoomHistory};
use maps_core::{FogPass, LineAtlas, SkyPass, TileId, build_shortbread_buckets};
use wasm_bindgen::prelude::*;
use web_sys::{HtmlCanvasElement, ImageBitmap};

use crate::retained_frame::LocalFrame;
use crate::retained_polygons::RetainedPolygons;
use crate::style_layer_frames::{
    DEFAULT_MAP_MAX_ZOOM, placement_zoom, style_frame_tiles, style_surface,
};
use crate::style_symbols::{Ground, SourceZooms, StyleDraw, StyleFrame, StyleSymbols};
use crate::terrain_drape::{drape_view, overlaps};
use crate::wgpu_application::{ApplicationDraws, ApplicationGpu};
use crate::wgpu_dash_atlas::DashAtlasGpu;
use crate::wgpu_geometry::{
    ApplicationDraw, CIRCLE_VERTEX_COUNT, RasterAlignment, RasterTileKey, WgpuApplicationFrame,
    WgpuRasterTilePlacement, parse_frame_background, parse_frame_fog, parse_frame_sky,
    unpack_tile_draws,
};
use crate::wgpu_heat_raster::HeatRasterGpu;
use crate::wgpu_layer_pass::{LayerView, cover_stencil, create_stencil_view, ignored_stencil};
use crate::wgpu_mipmaps::MipmapGenerator;
use crate::wgpu_patterns::{PatternGpu, PatternPipelineTargets};
use crate::wgpu_raster_tiles::RasterTilesGpu;
use crate::wgpu_relief::{Drape, RTT_SIZE, ReliefCamera, ReliefDraws, ReliefGpu};
use crate::wgpu_retained::FrameUniforms;
use crate::wgpu_retained_points::RetainedPointsGpu;
use crate::wgpu_retained_polygons::{RetainedFrame, RetainedPolygonsGpu};
use crate::wgpu_sky::SkyGpu;
use crate::wgpu_symbols::{StyleLines, SymbolGpu};
use crate::wgpu_vector_basemap::VectorBasemapGpu;

const MAP_BACKGROUND_RED: f64 = 249.0 / 255.0;
const MAP_BACKGROUND_GREEN: f64 = 244.0 / 255.0;
const MAP_BACKGROUND_BLUE: f64 = 238.0 / 255.0;

/// Counters of the last rendered frame, for hosts' observability.
#[derive(Clone, Copy, Default)]
struct FrameStats {
    raster_tiles: u32,
    vector_tiles: u32,
    draw_calls: u32,
    /// Application circle instances and triangle vertices written to GPU buffers.
    application_upload_bytes: u64,
    retained_point_frames: u32,
    retained_polygon_frames: u32,
}

#[wasm_bindgen]
pub struct MapsWgpuBaseMapRenderer {
    surface: wgpu::Surface<'static>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    config: wgpu::SurfaceConfiguration,
    surface_view_format: wgpu::TextureFormat,
    surface_clear_alpha: f64,
    device_lost: Arc<AtomicBool>,
    stencil_view: wgpu::TextureView,
    mipmaps: MipmapGenerator,
    raster_tiles: RasterTilesGpu,
    vector_basemap: VectorBasemapGpu,
    application: ApplicationGpu,
    application_rasters: HeatRasterGpu,
    retained_points: RetainedPointsGpu,
    retained_polygons: RetainedPolygonsGpu,
    sky: SkyGpu,
    /// The band above the horizon of the next frame; see `setFrameSky`.
    frame_sky: Option<SkyPass>,
    /// The next frame's fog over the ground; see `setFrameFog`.
    frame_fog: Option<FogPass>,
    /// The next frame's constant background; see `setFrameBackground`.
    frame_background: Option<[f32; 4]>,
    /// Counts the changes of what draped layers draw (#352); terrain targets follow it.
    drape_content: u64,
    drape_zoom: Option<f64>,
    drape_uniforms: FrameUniforms,
    /// The Map View's maximum zoom: style layers split source tiles up to four zooms below it
    /// (#346).
    map_max_zoom: f64,
    frame_stats: FrameStats,
    /// Reused per-frame scratch space; avoids allocating on the render path.
    frame_placements: Vec<WgpuRasterTilePlacement>,
    /// Tileset `circle`/`symbol` style layers (#321).
    style_symbols: StyleSymbols,
    symbol_gpu: SymbolGpu,
    placed_labels: u32,
    /// Errors of the tiles the last frames laid out again past the source's maximum zoom
    /// (#346), `Some` until the host takes them.
    style_relayout: Option<Vec<String>>,
    /// MapLibre's dash atlas for dashed lines (#322) and its texture.
    line_atlas: LineAtlas,
    dash_atlas: DashAtlasGpu,
    /// Per-tile frames of tileset line (#322) and fill (#323) layers.
    style_line_uniforms: FrameUniforms,
    /// Style images (sprites, #323), their atlas and MapLibre's pattern cross-fade.
    images: ImageStore,
    patterns: PatternGpu,
    zoom_history: ZoomHistory,
    /// The host's frame clock (ms), set before each frame.
    frame_time: f64,
    /// Whether the last frame was mid cross-fade, so the host keeps rendering.
    cross_fading: bool,
    /// Raster-dem hillshade and terrain (#324).
    relief: ReliefGpu,
}

#[wasm_bindgen(js_name = createWgpuBaseMapRenderer)]
pub async fn create_wgpu_base_map_renderer(
    canvas: HtmlCanvasElement,
) -> Result<MapsWgpuBaseMapRenderer, JsValue> {
    MapsWgpuBaseMapRenderer::new(canvas).await
}

#[wasm_bindgen]
impl MapsWgpuBaseMapRenderer {
    async fn new(canvas: HtmlCanvasElement) -> Result<Self, JsValue> {
        let instance = wgpu::Instance::default();
        let surface: wgpu::Surface<'static> = instance
            .create_surface(wgpu::SurfaceTarget::Canvas(canvas.clone()))
            .map_err(|error| js_error("could not create wgpu canvas surface", error))?;
        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions {
                compatible_surface: Some(&surface),
                ..Default::default()
            })
            .await
            .map_err(|error| js_error("could not acquire wgpu adapter", error))?;
        let (device, queue) = adapter
            .request_device(&wgpu::DeviceDescriptor::default())
            .await
            .map_err(|error| js_error("could not acquire wgpu device", error))?;
        let device_lost = Arc::new(AtomicBool::new(false));
        let lost_signal = Arc::clone(&device_lost);
        device.set_device_lost_callback(move |_reason, _message| {
            lost_signal.store(true, Ordering::Release);
        });
        let width = canvas.width().max(1);
        let height = canvas.height().max(1);
        let mut config = surface
            .get_default_config(&adapter, width, height)
            .ok_or_else(|| JsValue::from_str("wgpu surface has no compatible configuration"))?;
        // Premultiplied so a band above the horizon can stay transparent and show the page
        // behind the map, as MapLibre's canvas does (#379). WebGPU canvases always support it;
        // wgpu's web backend only reports `Opaque` in its capabilities.
        config.alpha_mode = wgpu::CompositeAlphaMode::PreMultiplied;
        // The base-map surface owns its cartographic background everywhere the ground is
        // drawn: clear it opaque so vector-only frames do not expose an implementation-defined
        // black canvas behind application geometry.
        let surface_clear_alpha = 1.0;
        config.present_mode = wgpu::PresentMode::AutoVsync;
        // Blend in encoded sRGB like Canvas and the browser compositor, so translucent
        // paint and the background match the Canvas path; CSS colors stay unconverted.
        let surface_view_format = config.format.remove_srgb_suffix();
        if surface_view_format != config.format {
            config.view_formats = vec![surface_view_format];
        }
        surface.configure(&device, &config);

        let format = surface_view_format;
        let blend = wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING;
        let dash_atlas = DashAtlasGpu::new(&device);
        let retained_polygons = RetainedPolygonsGpu::new(&device, format, &dash_atlas);
        let style_line_uniforms = FrameUniforms::new(&device, "Maps style line frame layout");
        let patterns = PatternGpu::new(
            &device,
            &PatternPipelineTargets {
                format,
                blend,
                tile_frames: style_line_uniforms.layout(),
                retained_frames: retained_polygons.frames_layout(),
                ignored_stencil: ignored_stencil(),
                cover_stencil: cover_stencil(),
            },
        );
        Ok(Self {
            stencil_view: create_stencil_view(&device, config.width, config.height),
            mipmaps: MipmapGenerator::new(&device, wgpu::TextureFormat::Rgba8Unorm),
            raster_tiles: RasterTilesGpu::new(&device, format),
            vector_basemap: VectorBasemapGpu::new(&device, format),
            application: ApplicationGpu::new(&device, format),
            application_rasters: HeatRasterGpu::new(&device, format),
            retained_points: RetainedPointsGpu::new(&device, format),
            retained_polygons,
            sky: SkyGpu::new(&device, format, blend, ignored_stencil()),
            frame_sky: None,
            frame_fog: None,
            frame_background: None,
            drape_content: 0,
            drape_zoom: None,
            drape_uniforms: FrameUniforms::new(&device, "Maps terrain drape uniforms"),
            map_max_zoom: DEFAULT_MAP_MAX_ZOOM,
            frame_stats: FrameStats::default(),
            frame_placements: Vec::new(),
            style_symbols: StyleSymbols::default(),
            symbol_gpu: SymbolGpu::new(&device, format, blend, ignored_stencil()),
            placed_labels: 0,
            style_relayout: None,
            line_atlas: LineAtlas::new(),
            dash_atlas,
            style_line_uniforms,
            images: ImageStore::default(),
            patterns,
            zoom_history: ZoomHistory::default(),
            frame_time: 0.0,
            cross_fading: false,
            relief: ReliefGpu::new(&device, &queue, format, blend, ignored_stencil()),
            surface,
            device,
            queue,
            config,
            surface_view_format,
            surface_clear_alpha,
            device_lost,
        })
    }

    /// Adds a sprite (#323): its JSON index and its sheet as straight-alpha RGBA pixels.
    /// Returns the number of images.
    #[wasm_bindgen(js_name = addSprite)]
    pub fn add_sprite(
        &mut self,
        json: &str,
        rgba: &[u8],
        width: u32,
        height: u32,
    ) -> Result<u32, JsValue> {
        self.drape_content += 1;
        let count = self
            .images
            .add_sprite(json, rgba, width, height)
            .map_err(|error| JsValue::from_str(&error))?;
        // Symbol icons (#346) lay out once their images arrived.
        if self.style_symbols.uses_icons() {
            self.style_symbols
                .relayout(&mut self.images)
                .map_err(|error| js_error("could not lay out tileset style layers", error))?;
        }
        Ok(count as u32)
    }

    /// The host's frame clock (ms, `performance.now()`), for MapLibre's pattern cross-fade.
    #[wasm_bindgen(js_name = setFrameTime)]
    pub fn set_frame_time(&mut self, now: f64) {
        self.frame_time = now;
    }

    /// The next frame's band above the horizon line, from the frame plan: horizon y and blend
    /// height in CSS px, then premultiplied sky and horizon colors; empty for no band.
    #[wasm_bindgen(js_name = setFrameSky)]
    pub fn set_frame_sky(&mut self, values: &[f32]) -> Result<(), JsValue> {
        self.frame_sky = parse_frame_sky(values).map_err(JsValue::from_str)?;
        Ok(())
    }

    /// The next frame's fog over the ground, from the frame plan: center y and far y in CSS px,
    /// ground blend, horizon blend, opacity, then premultiplied fog and horizon colors; empty
    /// for no fog.
    #[wasm_bindgen(js_name = setFrameFog)]
    pub fn set_frame_fog(&mut self, values: &[f32]) -> Result<(), JsValue> {
        self.frame_fog = parse_frame_fog(values).map_err(JsValue::from_str)?;
        Ok(())
    }

    /// The next frame's premultiplied background RGBA, from the frame plan; empty for the
    /// surface default.
    #[wasm_bindgen(js_name = setFrameBackground)]
    pub fn set_frame_background(&mut self, values: &[f32]) -> Result<(), JsValue> {
        self.frame_background = parse_frame_background(values).map_err(JsValue::from_str)?;
        Ok(())
    }

    /// Whether the last frame drew patterns mid cross-fade, or left terrain tile targets stale
    /// (#324): the host renders again.
    #[wasm_bindgen(js_name = isCrossFading)]
    pub fn is_cross_fading(&self) -> bool {
        self.cross_fading || self.relief.needs_follow_up()
    }

    /// The map style's relief (#324): its `raster-dem` sources, `hillshade` layers and
    /// `terrain`, read from the MapLibre style JSON (empty clears it).
    #[wasm_bindgen(js_name = setReliefStyle)]
    pub fn set_relief_style(&mut self, style: &str) -> Result<(), JsValue> {
        self.relief
            .set_style(style)
            .map_err(|error| JsValue::from_str(&error))
    }

    /// The camera relief plans its tiles for (CSS pixels, degrees).
    #[wasm_bindgen(js_name = setReliefCamera)]
    #[allow(clippy::too_many_arguments)]
    pub fn set_relief_camera(
        &mut self,
        longitude: f64,
        latitude: f64,
        zoom: f64,
        bearing: f64,
        pitch: f64,
        width: f64,
        height: f64,
    ) {
        self.relief.set_camera(ReliefCamera {
            longitude,
            latitude,
            zoom,
            bearing,
            pitch,
            width,
            height,
        });
    }

    /// Relief tiles the last frame needed and lacked, as `"source|z|x|y"`.
    #[wasm_bindgen(js_name = reliefRequests)]
    pub fn relief_requests(&self) -> Vec<String> {
        self.relief.requests()
    }

    /// Whether the style has hillshade layers or terrain.
    #[wasm_bindgen(js_name = reliefActive)]
    pub fn relief_active(&self) -> bool {
        self.relief.is_active()
    }

    /// The viewport points (CSS px, `x, y` pairs) of `longitude, latitude` pairs on the 3D
    /// terrain of the last frame; NaN behind the camera and without terrain.
    #[wasm_bindgen(js_name = projectOnTerrain)]
    pub fn project_on_terrain(&self, coordinates: &[f64]) -> Vec<f64> {
        coordinates
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|&[longitude, latitude]| {
                self.relief
                    .project(longitude, latitude)
                    .unwrap_or([f64::NAN; 2])
            })
            .collect()
    }

    /// Holds the elevation of the camera center during a gesture over 3D terrain, or lets the
    /// center follow the ground again.
    #[wasm_bindgen(js_name = holdTerrainElevation)]
    pub fn hold_terrain_elevation(&mut self, held: bool) {
        self.relief.hold_elevation(held);
    }

    /// How far (m) the ground under a viewport point (CSS px) of the last frame lies above the
    /// camera center; 0 where a gesture cannot hold it. For `setAnchorHeight`.
    #[wasm_bindgen(js_name = terrainAnchorHeight)]
    pub fn terrain_anchor_height(&self, x: f64, y: f64) -> f64 {
        self.relief.anchor_height([x, y])
    }

    /// The camera `[longitude, latitude, zoom]` that looks from the same place as the last
    /// frame's with its center on the ground; empty when it is there. A positive `zoom_delta`
    /// is that of a gesture about to zoom in, which only follows nearby ground.
    #[wasm_bindgen(js_name = recenterOnTerrain)]
    pub fn recenter_on_terrain(&mut self, zoom_delta: f64, max_zoom: f64) -> Vec<f64> {
        self.relief
            .recenter((zoom_delta > 0.0).then_some((zoom_delta, max_zoom)))
            .map_or_else(Vec::new, |center| center.to_vec())
    }

    /// The `[longitude, latitude]` where a viewport point (CSS px) meets the 3D terrain of the
    /// last frame; empty without terrain, or when the point shows none.
    #[wasm_bindgen(js_name = unprojectOnTerrain)]
    pub fn unproject_on_terrain(&self, x: f64, y: f64) -> Vec<f64> {
        self.relief
            .unproject([x, y])
            .map_or_else(Vec::new, |location| location.to_vec())
    }

    /// `[min, max]` meters by which the last frame's terrain falls and rises around the camera
    /// center, for the tile cover (`setGroundRelief`); empty without terrain.
    #[wasm_bindgen(js_name = groundRelief)]
    pub fn ground_relief(&self) -> Vec<f64> {
        self.relief
            .ground_relief()
            .map_or_else(Vec::new, |range| range.to_vec())
    }

    /// Adds a decoded `raster-dem` tile: `size × size` straight RGBA bytes.
    #[wasm_bindgen(js_name = uploadDemTile)]
    pub fn upload_dem_tile(
        &mut self,
        source: &str,
        z: u8,
        x: u32,
        y: u32,
        size: u32,
        rgba: &[u8],
    ) -> Result<(), JsValue> {
        let tile = TileId::new(z, x, y).ok_or_else(|| JsValue::from_str("invalid DEM tile"))?;
        self.relief
            .add_dem_tile(source, tile, size as usize, rgba)
            .map_err(|error| JsValue::from_str(&error))
    }

    /// Adds a tile of the style raster drawn into terrain tiles.
    #[wasm_bindgen(js_name = uploadReliefRaster)]
    pub fn upload_relief_raster(
        &mut self,
        z: u8,
        x: u32,
        y: u32,
        image: ImageBitmap,
    ) -> Result<(), JsValue> {
        let tile = TileId::new(z, x, y).ok_or_else(|| JsValue::from_str("invalid raster tile"))?;
        self.relief
            .add_raster_tile(&self.device, &self.queue, &self.mipmaps, tile, image);
        Ok(())
    }

    #[wasm_bindgen(js_name = isDeviceLost)]
    pub fn is_device_lost(&self) -> bool {
        self.device_lost.load(Ordering::Acquire)
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        let width = width.max(1);
        let height = height.max(1);
        if self.config.width == width && self.config.height == height {
            return;
        }
        self.config.width = width;
        self.config.height = height;
        self.surface.configure(&self.device, &self.config);
        self.stencil_view = create_stencil_view(&self.device, width, height);
    }

    #[wasm_bindgen(js_name = uploadApplicationRaster)]
    pub fn upload_application_raster(
        &mut self,
        id: u32,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> Result<(), JsValue> {
        self.application_rasters
            .upload(&self.device, &self.queue, id, width, height, rgba)
            .map_err(JsValue::from_str)
    }

    #[wasm_bindgen(js_name = evictApplicationRaster)]
    pub fn evict_application_raster(&mut self, id: u32) {
        self.application_rasters.evict(id);
    }

    #[wasm_bindgen(js_name = uploadTile)]
    pub fn upload_tile(
        &mut self,
        z: u8,
        x: u32,
        y: u32,
        image: ImageBitmap,
    ) -> Result<(), JsValue> {
        self.raster_tiles
            .upload(&self.device, &self.queue, &self.mipmaps, (z, x, y), image)
            .map_err(JsValue::from_str)
    }

    #[wasm_bindgen(js_name = evictTile)]
    pub fn evict_tile(&mut self, z: u8, x: u32, y: u32) {
        self.raster_tiles.evict((z, x, y));
    }

    /// Decodes a Shortbread tile and retains its tile-local buckets on the GPU.
    /// Returns the number of decoded features. Camera frames only update uniforms.
    #[wasm_bindgen(js_name = uploadVectorTile)]
    pub fn upload_vector_tile(
        &mut self,
        z: u8,
        x: u32,
        y: u32,
        bytes: &[u8],
    ) -> Result<u32, JsValue> {
        self.drape_content += 1;
        if TileId::new(z, x, y).is_none() {
            return Err(JsValue::from_str("invalid vector tile identity"));
        }
        let buckets = build_shortbread_buckets(bytes)
            .map_err(|error| js_error("could not build Shortbread buckets", error))?;
        self.style_symbols
            .upload(
                self.vector_basemap.source(),
                (z, x, y),
                bytes,
                &mut self.images,
            )
            .map_err(|error| js_error("could not lay out tileset style layers", error))?;
        let feature_count = buckets.feature_count;
        self.vector_basemap
            .upload(&self.device, &self.queue, (z, x, y), buckets);
        Ok(feature_count)
    }

    /// Retains an application point group: `[longitude, latitude]` pairs, lowered once by
    /// `maps-core`, and one paint record per point (radius and stroke width in CSS px,
    /// fill RGBA, stroke RGBA). Replaces the group's previous content. Returns the count.
    #[wasm_bindgen(js_name = setRetainedPoints)]
    pub fn set_retained_points(
        &mut self,
        group: u32,
        lon_lat: &[f64],
        paint: &[f32],
    ) -> Result<u32, JsValue> {
        let count = u32::try_from(lon_lat.len() / 2)
            .map_err(|_| JsValue::from_str("too many retained points"))?;
        self.retained_points
            .set(group, lon_lat, paint)
            .map_err(JsValue::from_str)?;
        Ok(count)
    }

    /// Replaces points of a retained group in place: the strictly increasing point
    /// `indices`, their `[longitude, latitude]` pairs and paint records (as for
    /// `setRetainedPoints`). Only those points are lowered and re-uploaded; the rest of the
    /// group stays on the GPU untouched. Returns the number of updated points.
    #[wasm_bindgen(js_name = updateRetainedPoints)]
    pub fn update_retained_points(
        &mut self,
        group: u32,
        indices: &[u32],
        lon_lat: &[f64],
        paint: &[f32],
    ) -> Result<u32, JsValue> {
        let count = u32::try_from(indices.len())
            .map_err(|_| JsValue::from_str("too many retained point updates"))?;
        self.retained_points
            .update(&self.device, &self.queue, group, indices, lon_lat, paint)
            .map_err(JsValue::from_str)?;
        Ok(count)
    }

    #[wasm_bindgen(js_name = evictRetainedPoints)]
    pub fn evict_retained_points(&mut self, group: u32) {
        self.retained_points.evict(group);
    }

    /// Retains an application shape group (polygons, lines and direction markers), lowered
    /// once by `maps-core`: each shape's ring count, each ring's point count, the
    /// concatenated `[longitude, latitude]` pairs and one paint record per shape (fill
    /// RGBA, stroke RGBA, stroke width or marker size in CSS px, shape kind, circle radius,
    /// line cap, join and limits), then each shape's `line-dasharray` length and the
    /// concatenated dash arrays (both empty when nothing is dashed), then each shape's
    /// `fill-pattern` or `line-pattern` image id (`""` for none; empty when nothing is
    /// patterned; a patterned fill's alpha is its `fill-opacity`, a patterned line's stroke
    /// alpha its `line-opacity`). Replaces the group's previous content.
    /// Returns the shape count.
    #[wasm_bindgen(js_name = setRetainedPolygons)]
    #[allow(clippy::too_many_arguments)]
    pub fn set_retained_polygons(
        &mut self,
        group: u32,
        ring_counts: &[u32],
        point_counts: &[u32],
        lon_lat: &[f64],
        paint: &[f32],
        dash_counts: &[u32],
        dashes: &[f32],
        patterns: Vec<String>,
    ) -> Result<u32, JsValue> {
        self.drape_content += 1;
        let (polygons, count) = self.lower_retained_polygons(
            ring_counts,
            point_counts,
            lon_lat,
            paint,
            dash_counts,
            dashes,
            &patterns,
        )?;
        self.retained_polygons.set(group, polygons);
        Ok(count)
    }

    /// Replaces shapes of a retained shape group in place (#189): the strictly increasing
    /// shape `indices`, then those shapes as for `setRetainedPolygons`. Only they are lowered
    /// and their geometry rebuilt and written; the rest of the group stays on the GPU
    /// untouched. Returns the number of updated shapes.
    #[wasm_bindgen(js_name = updateRetainedPolygons)]
    #[allow(clippy::too_many_arguments)]
    pub fn update_retained_polygons(
        &mut self,
        group: u32,
        indices: &[u32],
        ring_counts: &[u32],
        point_counts: &[u32],
        lon_lat: &[f64],
        paint: &[f32],
        dash_counts: &[u32],
        dashes: &[f32],
        patterns: Vec<String>,
    ) -> Result<u32, JsValue> {
        self.drape_content += 1;
        if !self.retained_polygons.contains(group) {
            return Err(JsValue::from_str("unknown retained polygon group"));
        }
        let (shapes, count) = self.lower_retained_polygons(
            ring_counts,
            point_counts,
            lon_lat,
            paint,
            dash_counts,
            dashes,
            &patterns,
        )?;
        self.retained_polygons
            .update(
                &self.device,
                &self.queue,
                group,
                indices,
                shapes,
                self.images.atlas(),
            )
            .map_err(JsValue::from_str)?;
        Ok(count)
    }

    /// Lowers shapes for `setRetainedPolygons` or `updateRetainedPolygons`, entering their
    /// dashes and patterns into the atlases.
    #[allow(clippy::too_many_arguments)]
    fn lower_retained_polygons(
        &mut self,
        ring_counts: &[u32],
        point_counts: &[u32],
        lon_lat: &[f64],
        paint: &[f32],
        dash_counts: &[u32],
        dashes: &[f32],
        patterns: &[String],
    ) -> Result<(RetainedPolygons, u32), JsValue> {
        let mut polygons = RetainedPolygons::lower(ring_counts, point_counts, lon_lat, paint)
            .map_err(JsValue::from_str)?;
        polygons
            .set_dashes(dash_counts, dashes, &mut self.line_atlas)
            .map_err(JsValue::from_str)?;
        polygons.set_patterns(patterns).map_err(JsValue::from_str)?;
        for id in polygons.patterns() {
            self.images.request_pattern(id);
        }
        self.dash_atlas.upload(&self.queue, &self.line_atlas);
        let count = u32::try_from(polygons.len())
            .map_err(|_| JsValue::from_str("too many retained polygons"))?;
        Ok((polygons, count))
    }

    #[wasm_bindgen(js_name = evictRetainedPolygons)]
    pub fn evict_retained_polygons(&mut self, group: u32) {
        self.drape_content += 1;
        self.retained_polygons.evict(group);
    }

    /// Resource namespace supplied by the Maps core authority. This backend never
    /// derives source identity or decides cache retention.
    #[wasm_bindgen(js_name = setVectorSource)]
    pub fn set_vector_source(&mut self, source: String) {
        if self.vector_basemap.set_source(source) {
            self.drape_content += 1;
        }
    }

    #[wasm_bindgen(js_name = evictVectorSourceTile)]
    pub fn evict_vector_source_tile(&mut self, source: &str, z: u8, x: u32, y: u32) {
        self.style_symbols.evict(source, (z, x, y));
        self.vector_basemap.evict_from(source, (z, x, y));
    }

    #[wasm_bindgen(js_name = evictVectorTile)]
    pub fn evict_vector_tile(&mut self, z: u8, x: u32, y: u32) {
        self.vector_basemap.evict((z, x, y));
        self.style_symbols
            .evict(self.vector_basemap.source(), (z, x, y));
    }

    /// Replaces the tileset style layers: a JSON array of MapLibre style-spec `circle` and
    /// point-placement `symbol` layers, drawn over the vector basemap in order (#321).
    /// Retained tiles are laid out again; unsupported properties are rejected.
    #[wasm_bindgen(js_name = setVectorLayers)]
    pub fn set_vector_layers(&mut self, layers: &str) -> Result<(), JsValue> {
        self.drape_content += 1;
        self.style_symbols
            .set_layers(layers, &mut self.images)
            .map_err(|error| js_error("invalid tileset style layers", error))
    }

    /// Adds one SDF glyph range PBF for a font stack (the comma-joined `text-font`).
    #[wasm_bindgen(js_name = addGlyphs)]
    pub fn add_glyphs(&mut self, stack: &str, start: u32, bytes: &[u8]) -> Result<(), JsValue> {
        self.style_symbols
            .add_glyphs(stack, start, bytes, &mut self.images)
            .map_err(|error| js_error("invalid glyph range", error))
    }

    /// Glyph ranges retained tiles still need, as `"<first codepoint>:<font stack>"`.
    #[wasm_bindgen(js_name = missingGlyphRanges)]
    pub fn missing_glyph_ranges(&self) -> Vec<String> {
        self.style_symbols.missing_glyph_ranges()
    }

    /// MapLibre's `queryRenderedFeatures` at a viewport point (CSS px) over the named circle
    /// and symbol style layers, against what the last frame drew (#346): a JSON array of
    /// features, topmost first. Other layer kinds and unknown ids throw.
    #[wasm_bindgen(js_name = queryRenderedFeatures)]
    pub fn query_rendered_features(
        &self,
        x: f64,
        y: f64,
        layers: Vec<String>,
    ) -> Result<String, JsValue> {
        self.style_symbols
            .query_rendered_features([x, y], &layers)
            .map_err(|error| js_error("invalid rendered feature query", error))
    }

    /// Replaces the vector style table: one entry of 8 floats (RGBA in [0, 1], line
    /// width in CSS px, 3 reserved) per `maps_core::VectorBasemapStyleClass`.
    #[wasm_bindgen(js_name = setVectorStyle)]
    pub fn set_vector_style(&mut self, table: &[f32]) -> Result<(), JsValue> {
        self.drape_content += 1;
        self.vector_basemap
            .set_style(&self.queue, table)
            .map_err(JsValue::from_str)
    }

    /// Deepest vector tile zoom; deeper raster placements draw their ancestor.
    #[wasm_bindgen(js_name = setVectorMaxZoom)]
    pub fn set_vector_max_zoom(&mut self, max_zoom: u8) {
        self.drape_content += 1;
        self.vector_basemap.max_zoom = max_zoom;
    }

    /// The Map View's maximum zoom, which bounds how deep tileset style layers split source
    /// tiles past their maximum zoom before stretching them (#346).
    #[wasm_bindgen(js_name = setMapMaxZoom)]
    pub fn set_map_max_zoom(&mut self, max_zoom: f64) {
        self.drape_content += 1;
        self.map_max_zoom = if max_zoom.is_finite() {
            max_zoom
        } else {
            DEFAULT_MAP_MAX_ZOOM
        };
    }

    /// Last frame and retained-resource counters: raster tiles drawn, vector tiles
    /// drawn, draw calls, then retained vector tiles, features, fill triangles, line
    /// triangles and GPU bytes, then application GPU upload bytes of the last frame, then
    /// retained points, cumulative retained point preparations, rebases and instance
    /// upload bytes, and the retained point frames (world copies) drawn last frame, then the
    /// same five for retained polygons: polygons, preparations, rebases, geometry upload
    /// bytes and frames, then the cumulative retained line rebuilds for a new tile zoom.
    #[wasm_bindgen(js_name = frameStats)]
    pub fn frame_stats(&self) -> Vec<f64> {
        let vector = self.vector_basemap.stats();
        let points = &self.retained_points.counters;
        let polygons = &self.retained_polygons.counters;
        vec![
            f64::from(self.frame_stats.raster_tiles),
            f64::from(self.frame_stats.vector_tiles),
            f64::from(self.frame_stats.draw_calls),
            vector.tiles as f64,
            vector.features as f64,
            vector.fill_triangles as f64,
            vector.line_triangles as f64,
            vector.bytes as f64,
            self.frame_stats.application_upload_bytes as f64,
            self.retained_points.len() as f64,
            points.prepared as f64,
            points.rebases as f64,
            points.upload_bytes as f64,
            f64::from(self.frame_stats.retained_point_frames),
            self.retained_polygons.len() as f64,
            polygons.prepared as f64,
            polygons.rebases as f64,
            polygons.upload_bytes as f64,
            f64::from(self.frame_stats.retained_polygon_frames),
            polygons.tile_zooms as f64,
        ]
    }

    /// Renders one map frame from packed tile draws (see [`unpack_tile_draws`]).
    #[wasm_bindgen(js_name = renderPacked)]
    pub fn render_packed(
        &mut self,
        tile_draws: &[f64],
        application_frame: JsValue,
        circle_data: &[f32],
        order: &[u32],
    ) -> Result<usize, JsValue> {
        let (view_projection, clip, alignment, placements) =
            unpack_tile_draws(tile_draws).map_err(JsValue::from_str)?;
        let application_frame = if application_frame.is_null() || application_frame.is_undefined() {
            None
        } else {
            let mut frame =
                serde_wasm_bindgen::from_value::<WgpuApplicationFrame>(application_frame)
                    .map_err(|error| js_error("invalid wgpu application frame", error))?;
            frame
                .attach_packed(circle_data, order)
                .map_err(JsValue::from_str)?;
            frame.offset_into_surface(clip.margin);
            Some(frame)
        };
        if view_projection.into_iter().any(|value| !value.is_finite()) {
            return Err(JsValue::from_str(
                "wgpu raster render camera contains non-finite matrix values",
            ));
        }

        let view = LayerView {
            view_projection,
            clip,
            width: self.config.width,
            height: self.config.height,
        };
        let mut placements_buffer = std::mem::take(&mut self.frame_placements);
        placements_buffer.clear();
        placements_buffer.extend(placements);
        let result = self.render_frame(&placements_buffer, application_frame, &view, alignment);
        self.frame_placements = placements_buffer;
        result
    }

    fn render_frame(
        &mut self,
        placements: &[WgpuRasterTilePlacement],
        application_frame: Option<WgpuApplicationFrame>,
        view: &LayerView,
        alignment: RasterAlignment,
    ) -> Result<usize, JsValue> {
        let LayerView {
            view_projection,
            clip,
            ..
        } = *view;
        let (device, queue) = (&self.device, &self.queue);
        self.raster_tiles
            .prepare(device, queue, placements, alignment, view_projection)
            .map_err(JsValue::from_str)?;
        let raster_upload_bytes = self
            .application_rasters
            .prepare(device, queue, application_frame.as_ref())
            .map_err(JsValue::from_str)?;
        let application = match application_frame {
            Some(frame) => self
                .application
                .prepare(device, queue, view, placements, frame, &mut self.images)
                .map_err(JsValue::from_str)?,
            None => ApplicationDraws::default(),
        };
        let vector_frames = self.vector_basemap.frames(placements);
        let vector_draws = self
            .vector_basemap
            .prepare(device, queue, view, &vector_frames);
        self.relief.plan();
        let style_frame = self.prepare_style_layers(placements, view);
        let retained_point_draws = self.retained_points.prepare(
            &self.device,
            &self.queue,
            view,
            placements,
            &application.retained_points(),
            &self.relief,
        );
        let retained_polygon_groups = application.retained_polygons();
        let (retained_polygon_frames, retained_polygon_draws) = self.retained_polygons.prepare(
            &self.device,
            &self.queue,
            view,
            placements,
            &retained_polygon_groups,
            self.images.atlas(),
        );
        self.prepare_patterns(placements);
        let relief = self.prepare_relief(
            placements,
            view,
            &vector_frames,
            &style_frame,
            &retained_polygon_frames,
            &retained_polygon_groups,
        );
        let terrain = relief.has_terrain();
        // Draped layers are in the terrain targets already.
        let raised_style_draws: Vec<StyleDraw>;
        let style_draws: &[StyleDraw] = if terrain {
            raised_style_draws = style_frame
                .draws
                .iter()
                .copied()
                .filter(|draw| !draw.is_draped())
                .collect();
            &raised_style_draws
        } else {
            &style_frame.draws
        };

        let Some(surface_frame) = self.acquire_surface_frame()? else {
            return Ok(0);
        };
        let view = surface_frame
            .texture
            .create_view(&wgpu::TextureViewDescriptor {
                // Per-frame objects stay unlabeled: labels cost JS crossings every frame.
                label: None,
                format: Some(self.surface_view_format),
                ..Default::default()
            });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
        let background = self.frame_background.map_or(
            wgpu::Color {
                r: MAP_BACKGROUND_RED,
                g: MAP_BACKGROUND_GREEN,
                b: MAP_BACKGROUND_BLUE,
                a: self.surface_clear_alpha,
            },
            |[r, g, b, a]| wgpu::Color {
                r: f64::from(r),
                g: f64::from(g),
                b: f64::from(b),
                a: f64::from(a),
            },
        );
        let scissor = clip.scissor(self.config.width, self.config.height);
        let mut drawn_tiles = 0;
        let mut draw_calls = 0;
        // The sky band goes first, under terrain and every layer, as MapLibre's `drawSky`.
        let surface_load = if let Some(sky) = self.frame_sky {
            self.sky.draw(
                &self.queue,
                &mut encoder,
                &view,
                background,
                &sky,
                clip.margin,
                clip.pixel_ratio,
                scissor,
            );
            draw_calls += 1;
            wgpu::LoadOp::Load
        } else {
            wgpu::LoadOp::Clear(background)
        };
        // Terrain replaces the flat ground: its tiles carry the draped layers.
        if terrain {
            let drawn =
                self.relief
                    .draw_terrain(&mut encoder, &view, surface_load, &relief, scissor);
            drawn_tiles += drawn as usize;
            draw_calls += drawn;
        }
        // MapLibre draws the fog once, after the last draped layer. This one is for flat ground;
        // terrain is drawn with its own.
        let fog = self.frame_fog.filter(|_| !terrain);
        if let Some(fog) = &fog {
            self.sky
                .prepare_fog(&self.queue, fog, clip.margin, clip.pixel_ratio);
        }
        let last_draped_application = application
            .draws
            .iter()
            .rposition(ApplicationDraw::is_draped);
        let draped_style_draws = style_draws
            .iter()
            .rposition(StyleDraw::is_draped)
            .map_or(0, |index| index + 1);
        let color_attachments = [Some(wgpu::RenderPassColorAttachment {
            view: &view,
            depth_slice: None,
            resolve_target: None,
            ops: wgpu::Operations {
                load: if terrain {
                    wgpu::LoadOp::Load
                } else {
                    surface_load
                },
                store: wgpu::StoreOp::Store,
            },
        })];
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: None,
                color_attachments: &color_attachments,
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &self.stencil_view,
                    depth_ops: None,
                    stencil_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0),
                        store: wgpu::StoreOp::Discard,
                    }),
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if let Some((x, y, width, height)) = scissor {
                // Continuous motion: the margin would be replaced before it is shown.
                pass.set_scissor_rect(x, y, width, height);
            }
            if !terrain {
                let drawn = self
                    .raster_tiles
                    .draw(&mut pass, placements, view_projection);
                drawn_tiles += drawn as usize;
                draw_calls += drawn;
            }
            draw_calls += self.relief.draw_hillshade(&mut pass, &relief);

            if !terrain {
                draw_calls += self.vector_basemap.draw(
                    &mut pass,
                    &vector_draws,
                    self.vector_basemap.frames_bind_group(),
                );
            }
            let style_lines = self.style_lines(
                self.style_line_uniforms.bind_group(),
                &style_frame.tile_offsets,
                &style_frame.tile_offsets,
            );
            let (draped, raised) = style_draws.split_at(draped_style_draws);
            for (draws, fog_follows) in
                [(draped, last_draped_application.is_none()), (raised, false)]
            {
                draw_calls += self.symbol_gpu.draw(
                    &mut pass,
                    draws,
                    &self.application.circle_pipeline,
                    CIRCLE_VERTEX_COUNT,
                    &style_lines,
                );
                if fog_follows && fog.is_some() {
                    self.sky.draw_fog(&mut pass);
                    draw_calls += 1;
                }
            }

            for (index, &draw) in application.draws.iter().enumerate() {
                draw_calls += match draw {
                    ApplicationDraw::Raster { index } => {
                        self.application_rasters.draw(&mut pass, index)
                    }
                    ApplicationDraw::RetainedPoints { group } => {
                        self.retained_points
                            .draw(&mut pass, group, &retained_point_draws)
                    }
                    // In the terrain targets already.
                    ApplicationDraw::RetainedPolygons { .. } if terrain => 0,
                    ApplicationDraw::RetainedPolygons { group } => self.retained_polygons.draw(
                        &mut pass,
                        group,
                        &retained_polygon_draws,
                        self.retained_polygons.frames_bind_group(),
                        &self.dash_atlas,
                        &self.patterns,
                    ),
                    projected => {
                        self.application
                            .draw(&mut pass, projected, &application, &self.patterns)
                    }
                };
                if last_draped_application == Some(index) && fog.is_some() {
                    self.sky.draw_fog(&mut pass);
                    draw_calls += 1;
                }
            }
        }

        self.queue.submit([encoder.finish()]);
        self.queue.present(surface_frame);
        self.frame_stats = FrameStats {
            raster_tiles: drawn_tiles as u32,
            vector_tiles: vector_draws.len() as u32,
            draw_calls,
            application_upload_bytes: raster_upload_bytes + application.upload_bytes,
            retained_point_frames: retained_point_draws.len() as u32,
            retained_polygon_frames: retained_polygon_draws.len() as u32,
        };
        Ok(drawn_tiles)
    }

    fn style_lines<'a>(
        &'a self,
        frames: &'a wgpu::BindGroup,
        offsets: &'a [Option<u32>],
        fill_offsets: &'a [Option<u32>],
    ) -> StyleLines<'a> {
        StyleLines {
            pipeline: &self.retained_polygons.line_pipeline,
            pattern_pipeline: &self.patterns.line,
            frames,
            offsets,
            fill_offsets,
            dash_atlas: &self.dash_atlas.bind_group,
            fill_pipeline: &self.patterns.style_fill,
            outline_pipeline: &self.patterns.style_outline,
            image_atlas: &self.patterns.bind_group,
        }
    }

    /// Plans the frame's relief and draws the terrain tile targets that changed: raster and
    /// hillshade, then the layers MapLibre drapes, in the order of the flat map (#352).
    fn prepare_relief(
        &mut self,
        placements: &[WgpuRasterTilePlacement],
        view: &LayerView,
        vector_frames: &[(RasterTileKey, LocalFrame)],
        style_frame: &StyleFrame,
        retained_frames: &[RetainedFrame],
        retained_groups: &[u32],
    ) -> ReliefDraws {
        let clip = view.clip;
        let mut content = DefaultHasher::new();
        self.drape_content.hash(&mut content);
        // Geometry is uploaded again for another tile zoom or image atlas.
        self.retained_polygons
            .counters
            .upload_bytes
            .hash(&mut content);
        retained_groups.hash(&mut content);
        retained_frames.len().hash(&mut content);
        // Cross-fading patterns change every frame.
        self.cross_fading
            .then(|| self.frame_time.to_bits())
            .hash(&mut content);
        let tiles: Vec<LocalFrame> = vector_frames
            .iter()
            .map(|(_, frame)| *frame)
            .chain(style_frame.tile_frames.iter().copied())
            .collect();
        let zoom = placement_zoom(placements);
        let moving = clip.viewport.is_some() || zoom != self.drape_zoom;
        self.drape_zoom = zoom;
        let relief = self.relief.prepare(
            &self.device,
            &self.queue,
            (view.width, view.height),
            clip.margin,
            &Drape {
                revision: content.finish(),
                tiles: &tiles,
                shapes: !retained_frames.is_empty(),
                moving,
            },
            self.frame_fog.as_ref(),
        );
        if relief.targets.is_empty() {
            return relief;
        }

        /// A uniform of one target: the layer kind and the index of its tile frame.
        #[derive(Clone, Copy)]
        enum Slot {
            Vector(usize),
            Line(usize),
            Fill(usize),
            Retained(usize),
        }
        let ratio = clip.pixel_ratio as f32;
        let slots = relief
            .targets
            .iter()
            .enumerate()
            .flat_map(|(target_index, target)| {
                let square = target.frame;
                let view = drape_view(square);
                // MapLibre fades line edges over a CSS px of the map plane on terrain, which is
                // what a surface as large as the tile gives the line shaders.
                let plane = (square.size * clip.pixel_ratio) as f32;
                let target_size = RTT_SIZE as f32;
                let slot = move |slot: Slot, frame: LocalFrame| {
                    let edge = if matches!(slot, Slot::Fill(_)) {
                        target_size
                    } else {
                        plane
                    };
                    let surface = [edge, edge, ratio, frame.size as f32];
                    ((target_index, slot), frame, view, surface)
                };
                let vector = vector_frames
                    .iter()
                    .enumerate()
                    .map(|(index, (_, frame))| (Slot::Vector(index), *frame));
                let style =
                    style_frame
                        .tile_frames
                        .iter()
                        .enumerate()
                        .flat_map(|(index, frame)| {
                            [(Slot::Line(index), *frame), (Slot::Fill(index), *frame)]
                        });
                let retained = retained_frames
                    .iter()
                    .enumerate()
                    .map(|(index, (_, frame))| (Slot::Retained(index), *frame));
                vector
                    .chain(style)
                    .filter(move |(_, frame)| overlaps(square, *frame))
                    // A retained group is not tiled: its shapes may lie anywhere.
                    .chain(retained)
                    .map(move |(kind, frame)| slot(kind, frame))
            });
        let written = self
            .drape_uniforms
            .write_viewed(&self.device, &self.queue, slots);
        #[derive(Clone, Default)]
        struct TargetOffsets {
            vector: Vec<(RasterTileKey, u32)>,
            lines: Vec<Option<u32>>,
            fills: Vec<Option<u32>>,
            retained: Vec<(u32, u32)>,
        }
        let mut offsets = vec![
            TargetOffsets {
                lines: vec![None; style_frame.tile_frames.len()],
                fills: vec![None; style_frame.tile_frames.len()],
                ..Default::default()
            };
            relief.targets.len()
        ];
        for ((target, slot), offset) in written {
            let target = &mut offsets[target];
            match slot {
                Slot::Vector(index) => target.vector.push((vector_frames[index].0, offset)),
                Slot::Line(index) => target.lines[index] = Some(offset),
                Slot::Fill(index) => target.fills[index] = Some(offset),
                Slot::Retained(index) => target.retained.push((retained_frames[index].0, offset)),
            }
        }
        let draped: Vec<StyleDraw> = style_frame
            .draws
            .iter()
            .copied()
            .filter(StyleDraw::is_draped)
            .collect();
        let frames = self.drape_uniforms.bind_group();
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
        for (target, offsets) in relief.targets.iter().zip(&offsets) {
            let Some(mut pass) = self.relief.begin_target(&mut encoder, target) else {
                continue;
            };
            self.vector_basemap.draw(&mut pass, &offsets.vector, frames);
            self.symbol_gpu.draw(
                &mut pass,
                &draped,
                &self.application.circle_pipeline,
                CIRCLE_VERTEX_COUNT,
                &self.style_lines(frames, &offsets.lines, &offsets.fills),
            );
            for &group in retained_groups {
                self.retained_polygons.draw(
                    &mut pass,
                    group,
                    &offsets.retained,
                    frames,
                    &self.dash_atlas,
                    &self.patterns,
                );
            }
        }
        self.queue.submit([encoder.finish()]);
        self.relief
            .finish_targets(&self.device, &self.queue, &relief.targets);
        relief
    }

    /// MapLibre's per-frame zoom history and pattern cross-fade, and the atlas upload.
    fn prepare_patterns(&mut self, placements: &[WgpuRasterTilePlacement]) {
        let Some(zoom) = placement_zoom(placements) else {
            return;
        };
        let now = self.frame_time;
        self.zoom_history.update(zoom, now);
        let crossfade = self.zoom_history.crossfade(zoom, now, FADE_DURATION_MS);
        self.cross_fading = !self.images.is_empty()
            && self.zoom_history.crossfading_factor(now, FADE_DURATION_MS) < 1.0;
        let atlas = self.images.atlas();
        self.patterns
            .prepare(&self.device, &self.queue, atlas, crossfade);
    }

    /// Places tileset style labels for this frame and uploads their circles and glyphs.
    fn prepare_style_layers(
        &mut self,
        placements: &[WgpuRasterTilePlacement],
        view: &LayerView,
    ) -> StyleFrame {
        if !self.style_symbols.is_active() {
            return StyleFrame::default();
        }
        // The Canvas2D fallback prepares its frames the same way (`style_layer_frames`).
        let tiles = style_frame_tiles(placements, self.vector_basemap.max_zoom);
        let surface = style_surface(view.width, view.height, view.clip);
        let ground = self.relief.ground();
        let mut frame = self.style_symbols.frame(
            self.vector_basemap.source(),
            &tiles,
            SourceZooms::new(self.vector_basemap.max_zoom, self.map_max_zoom),
            view.view_projection,
            surface,
            &mut self.line_atlas,
            &mut self.images,
            ground.as_ref().map(|height| height as Ground<'_>),
        );
        self.dash_atlas.upload(&self.queue, &self.line_atlas);
        if !frame.tile_frames.is_empty() {
            let written = self.style_line_uniforms.write(
                &self.device,
                &self.queue,
                frame.tile_frames.iter().copied().enumerate(),
                view.view_projection,
                |frame| view.line_surface(frame),
            );
            frame.tile_offsets = vec![None; frame.tile_frames.len()];
            for (index, offset) in written {
                frame.tile_offsets[index] = Some(offset);
            }
        }
        self.placed_labels = frame.placed_labels;
        if let Some(errors) = frame.relayout.take() {
            self.drape_content += 1;
            self.style_relayout.get_or_insert_default().extend(errors);
        }
        let atlas = self.style_symbols.atlas();
        let images = self.images.atlas();
        self.symbol_gpu
            .prepare(&self.device, &self.queue, &frame, atlas, images);
        frame
    }

    /// `undefined` unless frames since the last call laid tiles out again past the source's
    /// maximum zoom (#346); then the errors of the tiles that failed, so the host reports them
    /// and loads the glyph ranges the new layout needs.
    #[wasm_bindgen(js_name = takeStyleRelayout)]
    pub fn take_style_relayout(&mut self) -> Option<Vec<String>> {
        self.style_relayout.take()
    }

    /// Labels placed by the last frame (tileset symbol layers).
    #[wasm_bindgen(js_name = placedLabels)]
    pub fn placed_labels(&self) -> u32 {
        self.placed_labels
    }

    fn acquire_surface_frame(&self) -> Result<Option<wgpu::SurfaceTexture>, JsValue> {
        use wgpu::CurrentSurfaceTexture;

        match self.surface.get_current_texture() {
            CurrentSurfaceTexture::Success(frame) | CurrentSurfaceTexture::Suboptimal(frame) => {
                Ok(Some(frame))
            }
            CurrentSurfaceTexture::Timeout | CurrentSurfaceTexture::Occluded => Ok(None),
            CurrentSurfaceTexture::Outdated | CurrentSurfaceTexture::Lost => {
                self.surface.configure(&self.device, &self.config);
                match self.surface.get_current_texture() {
                    CurrentSurfaceTexture::Success(frame)
                    | CurrentSurfaceTexture::Suboptimal(frame) => Ok(Some(frame)),
                    CurrentSurfaceTexture::Timeout | CurrentSurfaceTexture::Occluded => Ok(None),
                    CurrentSurfaceTexture::Outdated => Err(JsValue::from_str(
                        "wgpu surface remained outdated after reconfigure",
                    )),
                    CurrentSurfaceTexture::Lost => Err(JsValue::from_str(
                        "wgpu surface remained lost after reconfigure",
                    )),
                    CurrentSurfaceTexture::Validation => {
                        Err(JsValue::from_str("wgpu surface validation failure"))
                    }
                }
            }
            CurrentSurfaceTexture::Validation => {
                Err(JsValue::from_str("wgpu surface validation failure"))
            }
        }
    }
}

fn js_error(context: &str, error: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&format!("{context}: {error}"))
}
