//! The Shortbread vector basemap: one retained set of tile buckets per Tileset source, their
//! style table and the fill and line programs. Rust decodes and tessellates a tile once; camera
//! frames only write per-tile uniforms.

use std::collections::BTreeMap;
use std::ops::Range;

use maps_core::{
    TileId, VECTOR_FILL_PAINT_ORDER, VECTOR_LINE_GROUP_COUNT, VectorTileBuckets,
    vector_tile_placements,
};

use crate::retained_frame::LocalFrame;
use crate::vector_basemap_layout::{
    FILL_VERTEX_SIZE, LINE_VERTEX_SIZE, STYLE_TABLE_SIZE, fill_index_bytes, fill_vertex_bytes,
    line_index_bytes, line_vertex_bytes, style_table_bytes,
};
use crate::wgpu_geometry::{RasterTileKey, WgpuRasterTilePlacement};
use crate::wgpu_layer_pass::{LayerPipeline, LayerView};
use crate::wgpu_retained::{
    FrameUniforms, RetainedResource, RetainedSet, retained_bytes, upload_retained_buffer,
};

const SHADER: &str = include_str!("shaders/vector_basemap.wgsl");
/// Shortbread publishes tiles up to z14; deeper cameras overzoom those tiles.
const DEFAULT_MAX_ZOOM: u8 = 14;

/// One vector tile's retained GPU buckets (see `maps_core::build_shortbread_buckets`).
struct VectorTileBuffers {
    fill_vertices: Option<wgpu::Buffer>,
    fill_indices: Option<wgpu::Buffer>,
    line_vertices: Option<wgpu::Buffer>,
    line_indices: Option<wgpu::Buffer>,
    fill_groups: [Range<u32>; VECTOR_FILL_PAINT_ORDER.len()],
    line_groups: [Range<u32>; VECTOR_LINE_GROUP_COUNT],
    feature_count: u32,
}

impl RetainedResource for VectorTileBuffers {
    fn byte_size(&self) -> u64 {
        retained_bytes([
            &self.fill_vertices,
            &self.fill_indices,
            &self.line_vertices,
            &self.line_indices,
        ])
    }
}

type VectorTiles = RetainedSet<RasterTileKey, VectorTileBuffers>;

/// What is retained for all sources, for hosts' observability.
#[derive(Default)]
pub(crate) struct VectorBasemapStats {
    pub(crate) tiles: usize,
    pub(crate) features: u64,
    pub(crate) fill_triangles: u64,
    pub(crate) line_triangles: u64,
    pub(crate) bytes: u64,
}

pub(crate) struct VectorBasemapGpu {
    fill_pipeline: wgpu::RenderPipeline,
    line_pipeline: wgpu::RenderPipeline,
    uniforms: FrameUniforms,
    style_buffer: wgpu::Buffer,
    style_bind_group: wgpu::BindGroup,
    source: String,
    tiles: VectorTiles,
    inactive: BTreeMap<String, VectorTiles>,
    /// Deepest vector tile zoom; deeper raster placements draw their ancestor.
    pub(crate) max_zoom: u8,
}

impl VectorBasemapGpu {
    pub(crate) fn new(device: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        let uniforms = FrameUniforms::new(device, "Maps vector tile frame layout");
        let style_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("Maps vector style layout"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: wgpu::BufferSize::new(STYLE_TABLE_SIZE),
                },
                count: None,
            }],
        });
        let style_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Maps vector style table"),
            size: STYLE_TABLE_SIZE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            // Zeroed: nothing is visible until the host provides a style table.
            mapped_at_creation: false,
        });
        let style_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Maps vector style bind group"),
            layout: &style_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: style_buffer.as_entire_binding(),
            }],
        });
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps vector basemap shader"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("Maps vector basemap pipeline layout"),
            bind_group_layouts: &[Some(uniforms.layout()), Some(&style_layout)],
            immediate_size: 0,
        });
        let pipeline = |label: &str, entry_points: (&str, &str), array_stride, attributes: &[_]| {
            let buffers = [Some(wgpu::VertexBufferLayout {
                array_stride,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes,
            })];
            LayerPipeline::new(label, &layout, &shader, entry_points, &buffers)
                .create(device, format)
        };
        Self {
            fill_pipeline: pipeline(
                "Maps vector fill pipeline",
                ("vs_fill", "fs_fill"),
                FILL_VERTEX_SIZE,
                &wgpu::vertex_attr_array![0 => Float32x2, 1 => Uint32],
            ),
            line_pipeline: pipeline(
                "Maps vector line pipeline",
                ("vs_line", "fs_line"),
                LINE_VERTEX_SIZE,
                &wgpu::vertex_attr_array![0 => Float32x2, 2 => Float32x2, 1 => Uint32],
            ),
            uniforms,
            style_buffer,
            style_bind_group,
            source: String::new(),
            tiles: RetainedSet::new(),
            inactive: BTreeMap::new(),
            max_zoom: DEFAULT_MAX_ZOOM,
        }
    }

    pub(crate) fn source(&self) -> &str {
        &self.source
    }

    /// Makes `source` the drawn one; the other sources stay retained. Returns whether it changed.
    pub(crate) fn set_source(&mut self, source: String) -> bool {
        if self.source == source {
            return false;
        }
        let next = self
            .inactive
            .remove(&source)
            .unwrap_or_else(RetainedSet::new);
        let previous = std::mem::replace(&mut self.tiles, next);
        let previous_source = std::mem::replace(&mut self.source, source);
        if !previous.is_empty() {
            self.inactive.insert(previous_source, previous);
        }
        true
    }

    /// One entry of 8 floats per `maps_core::VectorBasemapStyleClass`.
    pub(crate) fn set_style(
        &mut self,
        queue: &wgpu::Queue,
        table: &[f32],
    ) -> Result<(), &'static str> {
        queue.write_buffer(&self.style_buffer, 0, &style_table_bytes(table)?);
        Ok(())
    }

    /// Retains a tile of the active source.
    pub(crate) fn upload(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        key: RasterTileKey,
        buckets: VectorTileBuckets,
    ) {
        let upload = |label: &str, usage: wgpu::BufferUsages, contents: Vec<u8>| {
            upload_retained_buffer(device, queue, label, usage, &contents)
        };
        self.tiles.insert(
            key,
            VectorTileBuffers {
                fill_vertices: upload(
                    "Maps vector fill vertices",
                    wgpu::BufferUsages::VERTEX,
                    fill_vertex_bytes(&buckets),
                ),
                fill_indices: upload(
                    "Maps vector fill indices",
                    wgpu::BufferUsages::INDEX,
                    fill_index_bytes(&buckets),
                ),
                line_vertices: upload(
                    "Maps vector line vertices",
                    wgpu::BufferUsages::VERTEX,
                    line_vertex_bytes(&buckets),
                ),
                line_indices: upload(
                    "Maps vector line indices",
                    wgpu::BufferUsages::INDEX,
                    line_index_bytes(&buckets),
                ),
                fill_groups: buckets.fill_groups,
                line_groups: buckets.line_groups,
                feature_count: buckets.feature_count,
            },
        );
    }

    pub(crate) fn evict(&mut self, key: RasterTileKey) {
        self.tiles.evict(&key);
    }

    pub(crate) fn evict_from(&mut self, source: &str, key: RasterTileKey) {
        if source == self.source {
            self.tiles.evict(&key);
        } else if let Some(tiles) = self.inactive.get_mut(source) {
            tiles.evict(&key);
            if tiles.is_empty() {
                self.inactive.remove(source);
            }
        }
    }

    pub(crate) fn stats(&self) -> VectorBasemapStats {
        let triangles = |groups: &[Range<u32>]| {
            groups
                .iter()
                .map(|range| range.len() as u64 / 3)
                .sum::<u64>()
        };
        let mut stats = VectorBasemapStats::default();
        for tiles in std::iter::once(&self.tiles).chain(self.inactive.values()) {
            stats.tiles += tiles.len();
            stats.bytes += tiles.byte_size();
            for tile in tiles.values() {
                stats.features += u64::from(tile.feature_count);
                stats.fill_triangles += triangles(&tile.fill_groups);
                stats.line_triangles += triangles(&tile.line_groups);
            }
        }
        stats
    }

    /// The retained vector tiles that cover this frame's raster placements.
    pub(crate) fn frames(
        &self,
        placements: &[WgpuRasterTilePlacement],
    ) -> Vec<(RasterTileKey, LocalFrame)> {
        if self.tiles.is_empty() {
            return Vec::new();
        }
        let raster = placements.iter().filter_map(|placement| {
            let (z, x, y) = placement.key?;
            Some((
                TileId::new(z, x, y)?,
                placement.local_west,
                placement.local_north,
                placement.local_size,
            ))
        });
        vector_tile_placements(raster, self.max_zoom)
            .into_iter()
            .filter_map(|placement| {
                let key = (placement.tile.z, placement.tile.x, placement.tile.y);
                self.tiles
                    .contains(&key)
                    .then(|| (key, LocalFrame::from(&placement)))
            })
            .collect()
    }

    /// Writes one camera uniform per tile of [`Self::frames`], for [`Self::frames_bind_group`].
    /// Returns (tile key, uniform offset) pairs.
    pub(crate) fn prepare(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        view: &LayerView,
        frames: &[(RasterTileKey, LocalFrame)],
    ) -> Vec<(RasterTileKey, u32)> {
        self.uniforms.write(
            device,
            queue,
            frames.iter().copied(),
            view.view_projection,
            |frame| view.line_surface(frame),
        )
    }

    pub(crate) fn frames_bind_group(&self) -> &wgpu::BindGroup {
        self.uniforms.bind_group()
    }

    /// Paints fills group-major across tiles (style order spans tiles), then building
    /// outlines and linework, with the offsets of `draws` into `frames`. Returns the number
    /// of draw calls.
    pub(crate) fn draw(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        draws: &[(RasterTileKey, u32)],
        frames: &wgpu::BindGroup,
    ) -> u32 {
        if draws.is_empty() {
            return 0;
        }
        let mut calls = 0;
        pass.set_bind_group(1, &self.style_bind_group, &[]);
        pass.set_pipeline(&self.fill_pipeline);
        for group in 0..VECTOR_FILL_PAINT_ORDER.len() {
            calls += self.draw_group(pass, draws, frames, |tile| {
                (
                    &tile.fill_vertices,
                    &tile.fill_indices,
                    &tile.fill_groups[group],
                )
            });
        }
        pass.set_pipeline(&self.line_pipeline);
        for group in 0..VECTOR_LINE_GROUP_COUNT {
            calls += self.draw_group(pass, draws, frames, |tile| {
                (
                    &tile.line_vertices,
                    &tile.line_indices,
                    &tile.line_groups[group],
                )
            });
        }
        calls
    }

    fn draw_group(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        draws: &[(RasterTileKey, u32)],
        frames: &wgpu::BindGroup,
        bucket: impl Fn(
            &VectorTileBuffers,
        ) -> (&Option<wgpu::Buffer>, &Option<wgpu::Buffer>, &Range<u32>),
    ) -> u32 {
        let mut calls = 0;
        for (key, offset) in draws {
            let Some(tile) = self.tiles.get(key) else {
                continue;
            };
            let (Some(vertices), Some(indices), range) = bucket(tile) else {
                continue;
            };
            if range.is_empty() {
                continue;
            }
            pass.set_bind_group(0, frames, &[*offset]);
            pass.set_vertex_buffer(0, vertices.slice(..));
            pass.set_index_buffer(indices.slice(..), wgpu::IndexFormat::Uint32);
            pass.draw_indexed(range.clone(), 0, 0..1);
            calls += 1;
        }
        calls
    }
}
