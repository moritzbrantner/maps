//! The style's `sky` on the surface: the band above the horizon line, which is the frame's first
//! drawing (#379), and the fog over the ground, which follows the last draped layer (#533).

use maps_core::{FogPass, SkyPass};

use crate::wgpu_geometry::{
    FOG_UNIFORM_BYTES, SKY_UNIFORM_BYTES, fog_uniform_bytes, sky_uniform_bytes,
};

/// A full-surface triangle whose fragment shader reads one uniform.
struct SurfaceEffect {
    pipeline: wgpu::RenderPipeline,
    uniform: wgpu::Buffer,
    bind_group: wgpu::BindGroup,
}

struct SurfaceEffectDescriptor<'a> {
    label: &'a str,
    shader: &'a str,
    vertex: &'a str,
    fragment: &'a str,
    uniform_bytes: usize,
    blend: Option<wgpu::BlendState>,
    depth_stencil: Option<wgpu::DepthStencilState>,
}

impl SurfaceEffect {
    fn new(
        device: &wgpu::Device,
        surface_format: wgpu::TextureFormat,
        descriptor: SurfaceEffectDescriptor<'_>,
    ) -> Self {
        let label = Some(descriptor.label);
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label,
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let uniform = device.create_buffer(&wgpu::BufferDescriptor {
            label,
            size: descriptor.uniform_bytes as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label,
            layout: &layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniform.as_entire_binding(),
            }],
        });
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label,
            source: wgpu::ShaderSource::Wgsl(descriptor.shader.into()),
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label,
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label,
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some(descriptor.vertex),
                compilation_options: Default::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some(descriptor.fragment),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: surface_format,
                    blend: descriptor.blend,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: descriptor.depth_stencil,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        Self {
            pipeline,
            uniform,
            bind_group,
        }
    }

    fn draw(&self, pass: &mut wgpu::RenderPass<'_>) {
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &self.bind_group, &[]);
        pass.draw(0..3, 0..1);
    }
}

pub(crate) struct SkyGpu {
    sky: SurfaceEffect,
    fog: SurfaceEffect,
}

impl SkyGpu {
    /// The fog draws inside the frame's layer pass, so it takes that pass's blend and stencil.
    pub(crate) fn new(
        device: &wgpu::Device,
        surface_format: wgpu::TextureFormat,
        layer_blend: wgpu::BlendState,
        layer_stencil: Option<wgpu::DepthStencilState>,
    ) -> Self {
        Self {
            sky: SurfaceEffect::new(
                device,
                surface_format,
                SurfaceEffectDescriptor {
                    label: "Maps sky",
                    shader: include_str!("shaders/sky.wgsl"),
                    vertex: "vs_sky",
                    fragment: "fs_sky",
                    uniform_bytes: SKY_UNIFORM_BYTES,
                    blend: None,
                    depth_stencil: None,
                },
            ),
            fog: SurfaceEffect::new(
                device,
                surface_format,
                SurfaceEffectDescriptor {
                    label: "Maps fog",
                    shader: concat!(
                        include_str!("shaders/fog_color.wgsl"),
                        include_str!("shaders/fog.wgsl")
                    ),
                    vertex: "vs_fog",
                    fragment: "fs_fog",
                    uniform_bytes: FOG_UNIFORM_BYTES,
                    blend: Some(layer_blend),
                    depth_stencil: layer_stencil,
                },
            ),
        }
    }

    /// Clears the surface to `background` and draws the band above the horizon on it.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn draw(
        &self,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        view: &wgpu::TextureView,
        background: wgpu::Color,
        sky: &SkyPass,
        margin: f64,
        pixel_ratio: f64,
        scissor: Option<(u32, u32, u32, u32)>,
    ) {
        queue.write_buffer(
            &self.sky.uniform,
            0,
            &sky_uniform_bytes(sky, margin, pixel_ratio),
        );
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("Maps sky pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(background),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        if let Some((x, y, width, height)) = scissor {
            pass.set_scissor_rect(x, y, width, height);
        }
        self.sky.draw(&mut pass);
    }

    /// Uploads the frame's fog for [`Self::draw_fog`].
    pub(crate) fn prepare_fog(
        &self,
        queue: &wgpu::Queue,
        fog: &FogPass,
        margin: f64,
        pixel_ratio: f64,
    ) {
        queue.write_buffer(
            &self.fog.uniform,
            0,
            &fog_uniform_bytes(fog, margin, pixel_ratio),
        );
    }

    pub(crate) fn draw_fog(&self, pass: &mut wgpu::RenderPass<'_>) {
        self.fog.draw(pass);
    }
}
