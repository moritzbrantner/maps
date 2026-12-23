//! GPU side of retained application shapes: polygons (#196), lines and direction markers
//! (#195). `f64` world rings stay in Rust, anchor-offset fan/cover and stroke geometry on the
//! GPU. Camera frames only move the frame uniform.

use maps_core::symbol::ImageAtlas;

use crate::retained_frame::LocalFrame;
use crate::retained_polygons::{
    RETAINED_POLYGON_COVER_VERTEX_COUNT, RETAINED_POLYGON_FILL_VERTEX_SIZE,
    RETAINED_POLYGON_STROKE_VERTEX_SIZE, RetainedPolygonGeometry, RetainedPolygonState,
    RetainedPolygonUpload, RetainedPolygons,
};
use crate::wgpu_dash_atlas::DashAtlasGpu;
use crate::wgpu_geometry::WgpuRasterTilePlacement;
use crate::wgpu_layer_pass::{
    LayerPipeline, LayerView, POLYGON_STROKE_STENCIL_BIT, PolygonPart, PolygonPipelines,
};
use crate::wgpu_patterns::PatternGpu;
use crate::wgpu_retained::{
    FrameUniforms, RetainedResource, RetainedSet, retained_bytes,
    upload_retained_buffer_with_capacity,
};

const SHADER: &str = include_str!("shaders/retained_polygons.wgsl");

/// A retained group and its frame of one world copy.
pub(crate) type RetainedFrame = (u32, LocalFrame);

struct RetainedPolygonGroup {
    state: RetainedPolygonState,
    fill: Option<wgpu::Buffer>,
    stroke: Option<wgpu::Buffer>,
    pattern_covers: Option<wgpu::Buffer>,
    pattern_outlines: Option<wgpu::Buffer>,
}

impl RetainedPolygonGroup {
    /// Executes the geometry-buffer work decided by [`RetainedPolygonState`]: new buffers
    /// with free space for moved shapes, or in-place writes. Returns the bytes written.
    fn apply(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        upload: RetainedPolygonUpload,
    ) -> u64 {
        match upload {
            RetainedPolygonUpload::Replace(geometry) => self.replace(device, queue, &geometry),
            RetainedPolygonUpload::Patch(writes) => {
                let mut written = 0;
                for write in writes {
                    if let Some(buffer) = self.buffers()[write.buffer] {
                        queue.write_buffer(buffer, write.offset, &write.bytes);
                        written += write.bytes.len() as u64;
                    }
                }
                written
            }
        }
    }

    fn replace(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        geometry: &RetainedPolygonGeometry,
    ) -> u64 {
        const LABELS: [&str; 4] = [
            "Maps retained polygon fills",
            "Maps retained polygon strokes",
            "Maps retained polygon pattern covers",
            "Maps retained polygon pattern outlines",
        ];
        let [fill, stroke, pattern_covers, pattern_outlines] = std::array::from_fn(|buffer| {
            upload_retained_buffer_with_capacity(
                device,
                queue,
                LABELS[buffer],
                wgpu::BufferUsages::VERTEX,
                geometry.buffers()[buffer],
                geometry.capacity[buffer],
            )
        });
        (self.fill, self.stroke) = (fill, stroke);
        (self.pattern_covers, self.pattern_outlines) = (pattern_covers, pattern_outlines);
        geometry.lengths().iter().sum()
    }

    fn buffers(&self) -> [Option<&wgpu::Buffer>; 4] {
        [
            self.fill.as_ref(),
            self.stroke.as_ref(),
            self.pattern_covers.as_ref(),
            self.pattern_outlines.as_ref(),
        ]
    }
}

impl RetainedResource for RetainedPolygonGroup {
    fn byte_size(&self) -> u64 {
        retained_bytes([
            &self.fill,
            &self.stroke,
            &self.pattern_covers,
            &self.pattern_outlines,
        ])
    }
}

/// Cumulative retained-polygon work, for O(1)-camera evidence.
#[derive(Clone, Copy, Default)]
pub(crate) struct RetainedPolygonCounters {
    /// Polygons lowered from longitude/latitude (data changes only).
    pub(crate) prepared: u64,
    /// Anchor rebuilds of geometry (first draw and deterministic rebases).
    pub(crate) rebases: u64,
    /// Rebuilds of line geometry for a new GeoJSON tile zoom (floored zoom changes, #334).
    pub(crate) tile_zooms: u64,
    /// Geometry bytes written to GPU buffers.
    pub(crate) upload_bytes: u64,
}

pub(crate) struct RetainedPolygonsGpu {
    groups: RetainedSet<u32, RetainedPolygonGroup>,
    pipelines: PolygonPipelines,
    /// Line strips, of tileset line layers too: MapLibre line layers blend without a coverage
    /// stencil.
    pub(crate) line_pipeline: wgpu::RenderPipeline,
    uniforms: FrameUniforms,
    pub(crate) counters: RetainedPolygonCounters,
}

impl RetainedPolygonsGpu {
    pub(crate) fn new(
        device: &wgpu::Device,
        format: wgpu::TextureFormat,
        dash_atlas: &DashAtlasGpu,
    ) -> Self {
        let uniforms = FrameUniforms::new(device, "Maps retained polygon frame layout");
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps retained polygon shader"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("Maps retained polygon pipeline layout"),
            bind_group_layouts: &[Some(uniforms.layout()), Some(&dash_atlas.layout)],
            immediate_size: 0,
        });
        let fill_buffers = [Some(wgpu::VertexBufferLayout {
            array_stride: RETAINED_POLYGON_FILL_VERTEX_SIZE,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &wgpu::vertex_attr_array![0 => Float32x2, 1 => Float32x4],
        })];
        let stroke_buffers = [Some(wgpu::VertexBufferLayout {
            array_stride: RETAINED_POLYGON_STROKE_VERTEX_SIZE,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &wgpu::vertex_attr_array![
                0 => Float32x2, 1 => Float32x2, 2 => Float32x2, 3 => Float32, 4 => Float32,
                5 => Float32x4, 6 => Float32x4, 7 => Float32x4
            ],
        })];
        let pipeline = |label, part| {
            let (vertex, buffers) = match part {
                PolygonPart::Fill => ("vs_fill", &fill_buffers),
                PolygonPart::Stroke => ("vs_stroke", &stroke_buffers),
            };
            LayerPipeline::new(label, &layout, &shader, (vertex, "fs_main"), buffers)
        };
        let line_pipeline = pipeline("Maps retained line strip pipeline", PolygonPart::Stroke)
            .create(device, format);
        // The same stencil passes as screen polygons (#161), on the retained frame layout.
        let pipelines = PolygonPipelines::new(
            device,
            format,
            [
                "Maps retained polygon even-odd stencil pipeline",
                "Maps retained polygon fill cover pipeline",
                "Maps retained polygon single-coverage stroke pipeline",
                "Maps retained polygon stroke stencil clear pipeline",
            ],
            pipeline,
        );
        Self {
            groups: RetainedSet::new(),
            pipelines,
            line_pipeline,
            uniforms,
            counters: RetainedPolygonCounters::default(),
        }
    }

    pub(crate) fn contains(&self, group: u32) -> bool {
        self.groups.contains(&group)
    }

    /// Replaces a group's content.
    pub(crate) fn set(&mut self, group: u32, polygons: RetainedPolygons) {
        self.counters.prepared += polygons.len() as u64;
        self.groups.insert(
            group,
            RetainedPolygonGroup {
                state: RetainedPolygonState::new(polygons),
                fill: None,
                stroke: None,
                pattern_covers: None,
                pattern_outlines: None,
            },
        );
    }

    /// Replaces the shapes at `indices` in place (#189); only their geometry is rebuilt and
    /// written.
    pub(crate) fn update(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        group: u32,
        indices: &[u32],
        shapes: RetainedPolygons,
        atlas: &ImageAtlas,
    ) -> Result<(), &'static str> {
        self.counters.prepared += shapes.len() as u64;
        let entry = self
            .groups
            .get_mut(&group)
            .ok_or("unknown retained polygon group")?;
        if let Some(upload) = entry.state.update(indices, shapes, atlas)? {
            self.counters.upload_bytes += entry.apply(device, queue, upload);
        }
        Ok(())
    }

    pub(crate) fn evict(&mut self, group: u32) {
        self.groups.evict(&group);
    }

    /// Shapes retained by all groups.
    pub(crate) fn len(&self) -> usize {
        self.groups.values().map(|group| group.state.len()).sum()
    }

    /// Places the `groups` drawn this frame, like retained points: the geometry is rebuilt
    /// only on its first draw or after a deterministic rebase. Returns each group's frames and
    /// their (group, uniform offset) pairs.
    pub(crate) fn prepare(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        view: &LayerView,
        placements: &[WgpuRasterTilePlacement],
        groups: &[u32],
        atlas: &ImageAtlas,
    ) -> (Vec<RetainedFrame>, Vec<(u32, u32)>) {
        if groups.is_empty() {
            return Default::default();
        }
        let Some(retained_view) = view.retained(placements) else {
            return Default::default();
        };
        let mut frames = Vec::new();
        for &key in groups {
            let Some(group) = self.groups.get_mut(&key) else {
                continue;
            };
            // Lines use the floored GeoJSON tile zoom (#334); patterns use the image atlas
            // (#323). The same refresh decision drives deterministic work-contract tests.
            if let Some((geometry, rebase)) = group.state.prepare(&retained_view, atlas) {
                if rebase {
                    self.counters.rebases += 1;
                } else {
                    self.counters.tile_zooms += 1;
                }
                self.counters.upload_bytes += group.replace(device, queue, &geometry);
            }
            if let Some(anchor) = group.state.anchor() {
                frames.extend(
                    retained_view
                        .anchor_frames(anchor)
                        .map(|frame| (key, frame)),
                );
            }
        }
        // Line strips extrude on the map plane: CSS px per anchor-offset (world) unit.
        let draws = self.uniforms.write(
            device,
            queue,
            frames.iter().copied(),
            view.view_projection,
            |frame| view.line_surface(frame),
        );
        (frames, draws)
    }

    /// The uniforms [`Self::prepare`] wrote.
    pub(crate) fn frames_bind_group(&self) -> &wgpu::BindGroup {
        self.uniforms.bind_group()
    }

    pub(crate) fn frames_layout(&self) -> &wgpu::BindGroupLayout {
        self.uniforms.layout()
    }

    /// Draws one group once per visible world copy, polygon by polygon in source order, with
    /// the even-odd fill and single-coverage stroke passes.
    pub(crate) fn draw(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        group_key: u32,
        draws: &[(u32, u32)],
        frames: &wgpu::BindGroup,
        dash_atlas: &DashAtlasGpu,
        patterns: &PatternGpu,
    ) -> u32 {
        let Some(group) = self.groups.get(&group_key) else {
            return 0;
        };
        let pipelines = &self.pipelines;
        let mut calls = 0;
        for (_, offset) in draws.iter().filter(|(key, _)| *key == group_key) {
            pass.set_bind_group(0, frames, &[*offset]);
            pass.set_bind_group(1, &dash_atlas.bind_group, &[]);
            for draw in group.state.draws() {
                if let (true, Some(fill)) = (draw.fan_count > 0, &group.fill) {
                    pass.set_vertex_buffer(0, fill.slice(..));
                    pass.set_stencil_reference(0);
                    pass.set_pipeline(&pipelines.fill_stencil);
                    pass.draw(draw.fan_first..draw.fan_first + draw.fan_count, 0..1);
                    match (draw.pattern, &group.pattern_covers) {
                        (Some(pattern), Some(covers)) => {
                            // MapLibre's `fill_pattern` cover, then its pattern outline (#323).
                            pass.set_bind_group(1, &patterns.bind_group, &[]);
                            pass.set_vertex_buffer(0, covers.slice(..));
                            pass.set_pipeline(&patterns.retained_cover);
                            pass.draw(
                                pattern.cover_first
                                    ..pattern.cover_first + RETAINED_POLYGON_COVER_VERTEX_COUNT,
                                0..1,
                            );
                            calls += 1;
                            if let (true, Some(outlines)) =
                                (pattern.outline_count > 0, &group.pattern_outlines)
                            {
                                pass.set_vertex_buffer(0, outlines.slice(..));
                                pass.set_pipeline(&patterns.retained_outline);
                                pass.draw(
                                    pattern.outline_first
                                        ..pattern.outline_first + pattern.outline_count,
                                    0..1,
                                );
                                calls += 1;
                            }
                            pass.set_bind_group(1, &dash_atlas.bind_group, &[]);
                        }
                        _ => {
                            pass.set_pipeline(&pipelines.fill_cover);
                            pass.draw(
                                draw.cover_first
                                    ..draw.cover_first + RETAINED_POLYGON_COVER_VERTEX_COUNT,
                                0..1,
                            );
                        }
                    }
                    calls += 2;
                }
                if let (true, Some(stroke)) = (draw.stroke_count > 0, &group.stroke) {
                    let range = draw.stroke_first..draw.stroke_first + draw.stroke_count;
                    pass.set_vertex_buffer(0, stroke.slice(..));
                    if draw.line_pattern {
                        // MapLibre's `line_pattern` program over the image atlas (#349).
                        pass.set_bind_group(1, &patterns.bind_group, &[]);
                        pass.set_pipeline(&patterns.line);
                        pass.draw(range, 0..1);
                        pass.set_bind_group(1, &dash_atlas.bind_group, &[]);
                        calls += 1;
                        continue;
                    }
                    if draw.line {
                        pass.set_pipeline(&self.line_pipeline);
                        pass.draw(range, 0..1);
                        calls += 1;
                        continue;
                    }
                    pass.set_stencil_reference(POLYGON_STROKE_STENCIL_BIT);
                    pass.set_pipeline(&pipelines.stroke);
                    pass.draw(range.clone(), 0..1);
                    pass.set_pipeline(&pipelines.stroke_clear);
                    pass.draw(range, 0..1);
                    calls += 2;
                }
            }
        }
        calls
    }
}
