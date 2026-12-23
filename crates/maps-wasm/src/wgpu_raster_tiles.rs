//! Raster tiles of the flat ground: their textures, the camera they are projected with and the
//! two programs that sample them.

use std::collections::HashMap;

use web_sys::ImageBitmap;

use crate::wgpu_geometry::{
    RasterAlignment, RasterTileKey, WgpuRasterTilePlacement, append_tile_vertices,
    camera_uniform_bytes,
};
use crate::wgpu_layer_pass::{FrameVertexBuffer, LayerPipeline};
use crate::wgpu_mipmaps::{MipmapGenerator, mip_level_count};

const SHADER: &str = include_str!("shaders/base_map.wgsl");
const CAMERA_UNIFORM_SIZE: u64 = 64;
const VERTEX_SIZE: u64 = 20;
const VERTICES_PER_TILE: u32 = 4;

/// MapLibre's `anisotropicFilterPitch` default: raster tiles of a camera pitched further are
/// sampled with the context's maximum anisotropy (`draw_raster.ts`). WebGPU allows sampler
/// anisotropy only with linear mip filtering, so `fs_anisotropic` in `base_map.wgsl` filters
/// over the nearest mip level itself, as `LINEAR_MIPMAP_NEAREST` with anisotropy does.
const ANISOTROPIC_FILTER_PITCH_DEGREES: f64 = 20.0;

pub(crate) struct RasterTilesGpu {
    camera_buffer: wgpu::Buffer,
    camera_bind_group: wgpu::BindGroup,
    texture_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    pipeline: wgpu::RenderPipeline,
    /// Under a camera pitched past [`ANISOTROPIC_FILTER_PITCH_DEGREES`].
    anisotropic_pipeline: wgpu::RenderPipeline,
    vertices: FrameVertexBuffer,
    /// Reused per-frame scratch space; avoids allocating on the render path.
    scratch: Vec<u8>,
    /// The bind group of each tile keeps its texture alive.
    tiles: HashMap<RasterTileKey, wgpu::BindGroup>,
}

impl RasterTilesGpu {
    pub(crate) fn new(device: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        let camera_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("Maps base camera layout"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let texture_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("Maps raster tile layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let camera_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Maps base camera uniform"),
            size: CAMERA_UNIFORM_SIZE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let camera_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Maps base camera bind group"),
            layout: &camera_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: camera_buffer.as_entire_binding(),
            }],
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("Maps raster sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            // MapLibre raster tiles: `LINEAR` / `LINEAR_MIPMAP_NEAREST` over a full mip chain.
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps raster tile shader"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("Maps base-map pipeline layout"),
            bind_group_layouts: &[Some(&camera_layout), Some(&texture_layout)],
            immediate_size: 0,
        });
        let buffers = [Some(wgpu::VertexBufferLayout {
            array_stride: VERTEX_SIZE,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &wgpu::vertex_attr_array![0 => Float32x2, 1 => Float32x2, 2 => Float32],
        })];
        let pipeline = |fragment: &str| {
            LayerPipeline::new(
                "Maps raster tile pipeline",
                &layout,
                &shader,
                ("vs_main", fragment),
                &buffers,
            )
            .topology(wgpu::PrimitiveTopology::TriangleStrip)
            .create(device, format)
        };
        Self {
            pipeline: pipeline("fs_main"),
            anisotropic_pipeline: pipeline("fs_anisotropic"),
            camera_buffer,
            camera_bind_group,
            texture_layout,
            sampler,
            vertices: FrameVertexBuffer::new(device, "Maps raster placement vertices"),
            scratch: Vec::new(),
            tiles: HashMap::new(),
        }
    }

    pub(crate) fn upload(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mipmaps: &MipmapGenerator,
        key: RasterTileKey,
        image: ImageBitmap,
    ) -> Result<(), &'static str> {
        let width = image.width();
        let height = image.height();
        if width == 0 || height == 0 {
            return Err("raster tile ImageBitmap has zero extent");
        }

        let size = wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        };
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("Maps raster tile texture"),
            size,
            // Minified tiles sample a mip chain, as MapLibre's (#314).
            mip_level_count: mip_level_count(width, height),
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            // Sampled values stay encoded sRGB for the encoded-sRGB surface view.
            format: wgpu::TextureFormat::Rgba8Unorm,
            // Browser external-image copies require a renderable destination; the mip
            // chain is rendered level by level.
            usage: wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        queue.copy_external_image_to_texture(
            &wgpu::CopyExternalImageSourceInfo {
                source: wgpu::ExternalImageSource::ImageBitmap(image),
                origin: wgpu::Origin2d::ZERO,
                flip_y: false,
            },
            wgpu::CopyExternalImageDestInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
                color_space: wgpu::PredefinedColorSpace::Srgb,
                premultiplied_alpha: false,
            },
            size,
        );
        mipmaps.generate(device, queue, &texture);
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Maps raster tile bind group"),
            layout: &self.texture_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                },
            ],
        });
        self.tiles.insert(key, bind_group);
        Ok(())
    }

    pub(crate) fn evict(&mut self, key: RasterTileKey) {
        self.tiles.remove(&key);
    }

    /// Writes the frame's camera and one quad per placement.
    pub(crate) fn prepare(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        placements: &[WgpuRasterTilePlacement],
        alignment: RasterAlignment,
        view_projection: [f32; 16],
    ) -> Result<(), &'static str> {
        self.scratch.clear();
        self.scratch
            .reserve(placements.len() * VERTICES_PER_TILE as usize * VERTEX_SIZE as usize);
        for placement in placements {
            append_tile_vertices(&mut self.scratch, placement, alignment)?;
        }
        self.vertices.write(device, queue, &self.scratch);
        queue.write_buffer(
            &self.camera_buffer,
            0,
            &camera_uniform_bytes(view_projection),
        );
        Ok(())
    }

    /// Draws the prepared placements whose tile is uploaded. Returns how many.
    pub(crate) fn draw(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        placements: &[WgpuRasterTilePlacement],
        view_projection: [f32; 16],
    ) -> u32 {
        let anisotropic =
            view_projection_pitch_degrees(view_projection) > ANISOTROPIC_FILTER_PITCH_DEGREES;
        pass.set_pipeline(if anisotropic {
            &self.anisotropic_pipeline
        } else {
            &self.pipeline
        });
        pass.set_bind_group(0, &self.camera_bind_group, &[]);
        pass.set_vertex_buffer(0, self.vertices.slice());
        let mut drawn = 0;
        for (index, placement) in placements.iter().enumerate() {
            let Some(tile) = placement.key.and_then(|key| self.tiles.get(&key)) else {
                continue;
            };
            pass.set_bind_group(1, tile, &[]);
            let first = index as u32 * VERTICES_PER_TILE;
            pass.draw(first..first + VERTICES_PER_TILE, 0..1);
            drawn += 1;
        }
        drawn
    }
}

/// Camera pitch read from a view-projection: its clip `w` row is the view direction, whose
/// map-plane component grows with the pitch. Margin scaling leaves that row alone.
fn view_projection_pitch_degrees(view_projection: [f32; 16]) -> f64 {
    let [x, y, z] = [3, 7, 11].map(|index| f64::from(view_projection[index]));
    x.hypot(y).atan2(z.abs()).to_degrees()
}
