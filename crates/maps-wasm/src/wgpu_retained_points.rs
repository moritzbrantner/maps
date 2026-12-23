//! GPU side of retained application point groups (#155): `f64` world truth and anchor in
//! [`RetainedPointState`], `f32` anchor offsets on the GPU. Camera frames only move the
//! anchor's frame uniform.

use crate::retained_points::{
    InstanceUpload, RETAINED_POINT_INSTANCE_SIZE, RetainedPointCounters, RetainedPointState,
    elevated_view,
};
use crate::style_layer_frames::placement_zoom;
use crate::wgpu_geometry::{CIRCLE_VERTEX_COUNT, WgpuRasterTilePlacement};
use crate::wgpu_layer_pass::{LayerPipeline, LayerView};
use crate::wgpu_relief::ReliefGpu;
use crate::wgpu_retained::{
    FrameUniforms, RetainedResource, RetainedSet, retained_bytes, upload_retained_buffer,
};

const SHADER: &str = include_str!("shaders/retained_points.wgsl");

struct RetainedPointGroup {
    state: RetainedPointState,
    instances: Option<wgpu::Buffer>,
    /// Meters above sea level per point (#352).
    elevations: Option<wgpu::Buffer>,
}

impl RetainedPointGroup {
    /// Executes the instance-buffer work decided by [`RetainedPointState`]: a full
    /// replacement or in-place writes of changed points.
    fn apply(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, upload: InstanceUpload) {
        match upload {
            InstanceUpload::Replace(bytes) => {
                self.instances = upload_retained_buffer(
                    device,
                    queue,
                    "Maps retained point instances",
                    wgpu::BufferUsages::VERTEX,
                    &bytes,
                );
            }
            InstanceUpload::Patch(runs) => {
                if let Some(buffer) = &self.instances {
                    for (offset, bytes) in runs {
                        queue.write_buffer(buffer, offset, &bytes);
                    }
                }
            }
        }
    }
}

impl RetainedResource for RetainedPointGroup {
    fn byte_size(&self) -> u64 {
        retained_bytes([&self.instances, &self.elevations])
    }
}

pub(crate) struct RetainedPointsGpu {
    groups: RetainedSet<u32, RetainedPointGroup>,
    pipeline: wgpu::RenderPipeline,
    uniforms: FrameUniforms,
    pub(crate) counters: RetainedPointCounters,
}

impl RetainedPointsGpu {
    pub(crate) fn new(device: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        let uniforms = FrameUniforms::new(device, "Maps retained point frame layout");
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps retained point shader"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("Maps retained point pipeline layout"),
            bind_group_layouts: &[Some(uniforms.layout())],
            immediate_size: 0,
        });
        let buffers = [
            Some(wgpu::VertexBufferLayout {
                array_stride: RETAINED_POINT_INSTANCE_SIZE,
                step_mode: wgpu::VertexStepMode::Instance,
                attributes: &wgpu::vertex_attr_array![
                    0 => Float32x2, 1 => Float32, 2 => Float32, 3 => Float32x4, 4 => Float32x4
                ],
            }),
            Some(wgpu::VertexBufferLayout {
                array_stride: 4,
                step_mode: wgpu::VertexStepMode::Instance,
                attributes: &wgpu::vertex_attr_array![5 => Float32],
            }),
        ];
        let pipeline = LayerPipeline::new(
            "Maps retained point pipeline",
            &layout,
            &shader,
            ("vs_main", "fs_main"),
            &buffers,
        )
        .create(device, format);
        Self {
            groups: RetainedSet::new(),
            pipeline,
            uniforms,
            counters: RetainedPointCounters::default(),
        }
    }

    /// Replaces a group's content: `[longitude, latitude]` pairs, lowered once by `maps-core`,
    /// and one paint record per point.
    pub(crate) fn set(
        &mut self,
        group: u32,
        lon_lat: &[f64],
        paint: &[f32],
    ) -> Result<(), &'static str> {
        let state = RetainedPointState::prepare(lon_lat, paint, &mut self.counters)?;
        self.groups.insert(
            group,
            RetainedPointGroup {
                state,
                instances: None,
                elevations: None,
            },
        );
        Ok(())
    }

    /// Replaces the points at `indices` in place; only they are lowered and re-uploaded.
    pub(crate) fn update(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        group: u32,
        indices: &[u32],
        lon_lat: &[f64],
        paint: &[f32],
    ) -> Result<(), &'static str> {
        let entry = self
            .groups
            .get_mut(&group)
            .ok_or("unknown retained point group")?;
        if let Some(upload) = entry
            .state
            .update(indices, lon_lat, paint, &mut self.counters)?
        {
            entry.apply(device, queue, upload);
        }
        Ok(())
    }

    pub(crate) fn evict(&mut self, group: u32) {
        self.groups.evict(&group);
    }

    /// Points retained by all groups.
    pub(crate) fn len(&self) -> usize {
        self.groups.values().map(|group| group.state.len()).sum()
    }

    /// Places the `groups` drawn this frame: rebuilds a group's anchor offsets only on its
    /// first draw or after a deterministic rebase, then writes one frame uniform per world
    /// copy. Returns (group, uniform offset) pairs.
    pub(crate) fn prepare(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        view: &LayerView,
        placements: &[WgpuRasterTilePlacement],
        groups: &[u32],
        relief: &ReliefGpu,
    ) -> Vec<(u32, u32)> {
        if groups.is_empty() {
            return Vec::new();
        }
        let Some(retained_view) = view.retained(placements) else {
            return Vec::new();
        };
        // Points stand on 3D terrain, sampled as MapLibre's GeoJSON tiles do: at the floored zoom.
        let ground = relief.elevation_scale();
        let tile_zoom = placement_zoom(placements)
            .map_or(0.0, |zoom| (zoom + 1.0e-9).floor().clamp(0.0, 22.0))
            as u8;
        let ground_key = ground.map(|(content, ..)| (content, tile_zoom));
        let view_projection =
            ground.map_or(view.view_projection, |(_, pixels_per_meter, center)| {
                elevated_view(view.view_projection, pixels_per_meter, center)
            });
        let mut frames = Vec::new();
        for &key in groups {
            let Some(group) = self.groups.get_mut(&key) else {
                continue;
            };
            if let Some(upload) = group.state.place(&retained_view, &mut self.counters) {
                group.apply(device, queue, upload);
            }
            if let Some(bytes) = group
                .state
                .elevations(ground_key, |world| relief.elevation_at(world, tile_zoom))
            {
                group.elevations = upload_retained_buffer(
                    device,
                    queue,
                    "Maps retained point elevations",
                    wgpu::BufferUsages::VERTEX,
                    &bytes,
                );
            }
            frames.extend(group.state.frames(&retained_view).map(|frame| (key, frame)));
        }
        // A pitched camera's clip w varies over the map plane; circles scale with it (#328).
        let pitched = view_projection[3] != 0.0 || view_projection[7] != 0.0;
        let surface = view.surface(if pitched {
            view.view_projection[15]
        } else {
            0.0
        });
        self.uniforms
            .write(device, queue, frames, view_projection, |_| surface)
    }

    /// Draws one group once per visible world copy. Returns the draw calls.
    pub(crate) fn draw(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        group_key: u32,
        draws: &[(u32, u32)],
    ) -> u32 {
        let Some(group) = self.groups.get(&group_key) else {
            return 0;
        };
        let (Some(instances), Some(elevations)) = (&group.instances, &group.elevations) else {
            return 0;
        };
        let count = group.state.len() as u32;
        let mut calls = 0;
        pass.set_pipeline(&self.pipeline);
        pass.set_vertex_buffer(0, instances.slice(..));
        pass.set_vertex_buffer(1, elevations.slice(..));
        for (_, offset) in draws.iter().filter(|(key, _)| *key == group_key) {
            pass.set_bind_group(0, self.uniforms.bind_group(), &[*offset]);
            pass.draw(0..CIRCLE_VERTEX_COUNT, 0..count);
            calls += 1;
        }
        calls
    }
}
