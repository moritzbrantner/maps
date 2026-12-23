use super::wgpu_geometry::{
    APPLICATION_CIRCLE_INSTANCE_SIZE, APPLICATION_VERTEX_SIZE, ApplicationDraw,
    ApplicationPatterns, GeoJsonTileGrid, GroundPerspective, LinePatternMeshCache,
    POLYGON_COVER_VERTEX_COUNT, PolygonDraw, RasterAlignment, RasterTileKey, SurfaceClip,
    WgpuApplicationFrame, WgpuRasterTilePlacement, append_tile_vertices, camera_uniform_bytes,
    parse_frame_background, parse_frame_fog, parse_frame_sky, prepare_application_geometry,
    unpack_tile_draws,
};
use super::wgpu_mipmaps::{MipmapGenerator, mip_level_count};

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use maps_core::{
    FogPass, SkyPass, TileId, VECTOR_FILL_PAINT_ORDER, VECTOR_LINE_GROUP_COUNT,
    build_shortbread_buckets, vector_tile_placements,
};
use wasm_bindgen::prelude::*;
use web_sys::{HtmlCanvasElement, ImageBitmap};

use crate::retained_frame::LocalFrame;
use crate::retained_points::{
    InstanceUpload, RETAINED_POINT_INSTANCE_SIZE, RetainedPointCounters, RetainedPointState,
    RetainedView, elevated_view,
};
use crate::retained_polygons::{
    RETAINED_POLYGON_COVER_VERTEX_COUNT, RETAINED_POLYGON_FILL_VERTEX_SIZE,
    RETAINED_POLYGON_STROKE_VERTEX_SIZE, RetainedPolygonGeometry, RetainedPolygonState,
    RetainedPolygonUpload, RetainedPolygons,
};
use crate::style_layer_frames::{
    DEFAULT_MAP_MAX_ZOOM, placement_zoom, style_frame_tiles, style_surface,
};
use crate::style_symbols::{Ground, SourceZooms, StyleDraw, StyleFrame, StyleSymbols};
use crate::terrain_drape::{drape_view, overlaps};
use crate::vector_basemap_layout::{
    FILL_VERTEX_SIZE, LINE_VERTEX_SIZE, STYLE_TABLE_SIZE, fill_index_bytes, fill_vertex_bytes,
    line_index_bytes, line_vertex_bytes, style_table_bytes,
};
use crate::wgpu_dash_atlas::DashAtlasGpu;
use crate::wgpu_patterns::{PatternGpu, PatternPipelineTargets};
use crate::wgpu_relief::{Drape, RTT_SIZE, ReliefCamera, ReliefDraws, ReliefGpu};
use crate::wgpu_retained::{
    FrameUniforms, RetainedResource, RetainedSet, retained_bytes, upload_retained_buffer,
    upload_retained_buffer_with_capacity,
};
use crate::wgpu_sky::SkyGpu;
use crate::wgpu_symbols::{StyleLines, SymbolGpu};
use maps_core::LineAtlas;
use maps_core::symbol::{FADE_DURATION_MS, ImageStore, ZoomHistory};

const INITIAL_VERTEX_BUFFER_SIZE: u64 = 4 * 1024;
const CAMERA_UNIFORM_SIZE: u64 = 64;
const VERTEX_SIZE: u64 = 20;
const APPLICATION_CIRCLE_VERTEX_COUNT: u32 = 6;
const VERTICES_PER_TILE: u32 = 4;
const MAP_BACKGROUND_RED: f64 = 249.0 / 255.0;
const MAP_BACKGROUND_GREEN: f64 = 244.0 / 255.0;
const MAP_BACKGROUND_BLUE: f64 = 238.0 / 255.0;
/// Shortbread publishes tiles up to z14; deeper cameras overzoom those tiles.
const DEFAULT_VECTOR_MAX_ZOOM: u8 = 14;

const BASE_MAP_SHADER: &str = include_str!("shaders/base_map.wgsl");

const APPLICATION_SHADER: &str = include_str!("shaders/application.wgsl");

const APPLICATION_CIRCLE_SHADER: &str = include_str!("shaders/application_circle.wgsl");

const VECTOR_SHADER: &str = include_str!("shaders/vector_basemap.wgsl");

const RETAINED_POINTS_SHADER: &str = include_str!("shaders/retained_points.wgsl");
const RETAINED_POLYGONS_SHADER: &str = include_str!("shaders/retained_polygons.wgsl");

/// One retained application point group (#155): `f64` world truth and anchor in
/// [`RetainedPointState`], `f32` anchor offsets on the GPU. Camera frames only move the
/// anchor's frame uniform.
struct RetainedPointGroup {
    state: RetainedPointState,
    instances: Option<wgpu::Buffer>,
    /// Meters above sea level per point (#352).
    elevations: Option<wgpu::Buffer>,
}

impl RetainedResource for RetainedPointGroup {
    fn byte_size(&self) -> u64 {
        retained_bytes([&self.instances, &self.elevations])
    }
}

/// One retained application polygon group (#196): `f64` world rings in Rust, anchor-offset
/// fan/cover and stroke geometry on the GPU. Camera frames only move the frame uniform.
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
struct RetainedPolygonCounters {
    /// Polygons lowered from longitude/latitude (data changes only).
    prepared: u64,
    /// Anchor rebuilds of geometry (first draw and deterministic rebases).
    rebases: u64,
    /// Rebuilds of line geometry for a new GeoJSON tile zoom (floored zoom changes, #334).
    tile_zooms: u64,
    /// Geometry bytes written to GPU buffers.
    upload_bytes: u64,
}

/// One vector tile's retained GPU buckets (see `maps_core::build_shortbread_buckets`).
struct VectorTileBuffers {
    fill_vertices: Option<wgpu::Buffer>,
    fill_indices: Option<wgpu::Buffer>,
    line_vertices: Option<wgpu::Buffer>,
    line_indices: Option<wgpu::Buffer>,
    fill_groups: [std::ops::Range<u32>; VECTOR_FILL_PAINT_ORDER.len()],
    line_groups: [std::ops::Range<u32>; VECTOR_LINE_GROUP_COUNT],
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

struct TileTexture {
    _texture: wgpu::Texture,
    _view: wgpu::TextureView,
    bind_group: wgpu::BindGroup,
}

/// MapLibre's `anisotropicFilterPitch` default: raster tiles of a camera pitched further are
/// sampled with the context's maximum anisotropy (`draw_raster.ts`). WebGPU allows sampler
/// anisotropy only with linear mip filtering, so `fs_anisotropic` in `base_map.wgsl` filters
/// over the nearest mip level itself, as `LINEAR_MIPMAP_NEAREST` with anisotropy does.
const ANISOTROPIC_FILTER_PITCH_DEGREES: f64 = 20.0;

/// Camera pitch read from a view-projection: its clip `w` row is the view direction, whose
/// map-plane component grows with the pitch. Margin scaling leaves that row alone.
fn view_projection_pitch_degrees(view_projection: [f32; 16]) -> f64 {
    let [x, y, z] = [3, 7, 11].map(|index| f64::from(view_projection[index]));
    x.hypot(y).atan2(z.abs()).to_degrees()
}

#[wasm_bindgen]
pub struct MapsWgpuBaseMapRenderer {
    surface: wgpu::Surface<'static>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    config: wgpu::SurfaceConfiguration,
    surface_view_format: wgpu::TextureFormat,
    surface_clear_alpha: f64,
    sky: SkyGpu,
    /// The band above the horizon of the next frame; see `setFrameSky`.
    frame_sky: Option<SkyPass>,
    /// The next frame's fog over the ground; see `setFrameFog`.
    frame_fog: Option<FogPass>,
    /// Counts the changes of what draped layers draw (#352); terrain targets follow it.
    drape_content: u64,
    drape_zoom: Option<f64>,
    drape_uniforms: FrameUniforms,
    /// The next frame's constant background; see `setFrameBackground`.
    frame_background: Option<[f32; 4]>,
    device_lost: Arc<AtomicBool>,
    camera_buffer: wgpu::Buffer,
    camera_bind_group: wgpu::BindGroup,
    texture_bind_group_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    mipmaps: MipmapGenerator,
    pipeline: wgpu::RenderPipeline,
    /// Raster tiles under a camera pitched past [`ANISOTROPIC_FILTER_PITCH_DEGREES`].
    anisotropic_pipeline: wgpu::RenderPipeline,
    vertex_buffer: wgpu::Buffer,
    vertex_capacity: u64,
    application_rasters: super::wgpu_heat_raster::HeatRasterGpu,
    application_pipeline: wgpu::RenderPipeline,
    polygon_pipelines: PolygonPipelines,
    polygon_outline_pipeline: wgpu::RenderPipeline,
    stencil_view: wgpu::TextureView,
    application_vertex_buffer: wgpu::Buffer,
    application_vertex_capacity: u64,
    /// Patterned fills of the projected path (#350), `application.wgsl`'s pattern programs.
    application_pattern_buffer: wgpu::Buffer,
    application_pattern_capacity: u64,
    /// `line-pattern` strips of the projected path (#350), on the flat plane.
    application_line_pattern_buffer: wgpu::Buffer,
    application_line_pattern_capacity: u64,
    application_line_pattern_meshes: LinePatternMeshCache,
    /// The flat plane -> clip matrix those strips and covers read (#350).
    application_pattern_uniforms: FrameUniforms,
    application_circle_pipeline: wgpu::RenderPipeline,
    application_circle_instance_buffer: wgpu::Buffer,
    application_circle_instance_capacity: u64,
    tiles: HashMap<RasterTileKey, TileTexture>,
    vector_fill_pipeline: wgpu::RenderPipeline,
    vector_line_pipeline: wgpu::RenderPipeline,
    /// Per-tile frame uniforms of the retained vector buckets (shared retained module).
    vector_frame_uniforms: FrameUniforms,
    vector_style_buffer: wgpu::Buffer,
    vector_style_bind_group: wgpu::BindGroup,
    vector_tiles: RetainedSet<RasterTileKey, VectorTileBuffers>,
    vector_source: String,
    inactive_vector_tiles:
        std::collections::BTreeMap<String, RetainedSet<RasterTileKey, VectorTileBuffers>>,
    retained_points: RetainedSet<u32, RetainedPointGroup>,
    retained_point_pipeline: wgpu::RenderPipeline,
    retained_point_uniforms: FrameUniforms,
    retained_point_counters: RetainedPointCounters,
    retained_polygons: RetainedSet<u32, RetainedPolygonGroup>,
    retained_polygon_pipelines: PolygonPipelines,
    /// Retained line strips: MapLibre line layers blend without a coverage stencil.
    retained_line_pipeline: wgpu::RenderPipeline,
    retained_polygon_uniforms: FrameUniforms,
    retained_polygon_counters: RetainedPolygonCounters,
    vector_max_zoom: u8,
    /// The Map View's maximum zoom: style layers split source tiles up to four zooms below it
    /// (#346).
    map_max_zoom: f64,
    frame_stats: FrameStats,
    /// Reused per-frame scratch space; avoids allocating on the render path.
    frame_vertices: Vec<u8>,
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
        let stencil_view = create_stencil_view(&device, config.width, config.height);

        let camera_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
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
        let texture_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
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
            layout: &camera_bind_group_layout,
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
            source: wgpu::ShaderSource::Wgsl(BASE_MAP_SHADER.into()),
        });
        let bind_group_layouts = [
            Some(&camera_bind_group_layout),
            Some(&texture_bind_group_layout),
        ];
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("Maps base-map pipeline layout"),
            bind_group_layouts: &bind_group_layouts,
            immediate_size: 0,
        });
        let attributes = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 8,
                shader_location: 1,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32,
                offset: 16,
                shader_location: 2,
            },
        ];
        let vertex_buffers = [Some(wgpu::VertexBufferLayout {
            array_stride: VERTEX_SIZE,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &attributes,
        })];
        let raster_pipeline = |fragment_entry_point: &str| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("Maps raster tile pipeline"),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs_main"),
                    compilation_options: Default::default(),
                    buffers: &vertex_buffers,
                },
                primitive: wgpu::PrimitiveState {
                    topology: wgpu::PrimitiveTopology::TriangleStrip,
                    ..Default::default()
                },
                depth_stencil: ignored_stencil(),
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some(fragment_entry_point),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: surface_view_format,
                        blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        let pipeline = raster_pipeline("fs_main");
        let anisotropic_pipeline = raster_pipeline("fs_anisotropic");
        let vertex_buffer = create_vertex_buffer(&device, INITIAL_VERTEX_BUFFER_SIZE);

        let application_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps application screen-space shader"),
            source: wgpu::ShaderSource::Wgsl(APPLICATION_SHADER.into()),
        });
        let application_pipeline_layout =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("Maps application pipeline layout"),
                bind_group_layouts: &[],
                immediate_size: 0,
            });
        let application_attributes = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x3,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 12,
                shader_location: 1,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x3,
                offset: 28,
                shader_location: 2,
            },
        ];
        let application_vertex_buffers = [Some(wgpu::VertexBufferLayout {
            array_stride: APPLICATION_VERTEX_SIZE,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &application_attributes,
        })];
        let application_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("Maps application geometry pipeline"),
            layout: Some(&application_pipeline_layout),
            vertex: wgpu::VertexState {
                module: &application_shader,
                entry_point: Some("vs_main"),
                compilation_options: Default::default(),
                buffers: &application_vertex_buffers,
            },
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                ..Default::default()
            },
            depth_stencil: ignored_stencil(),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &application_shader,
                entry_point: Some("fs_main"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: surface_view_format,
                    blend: Some(premultiplied_blend_state()),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
        let polygon_pipeline_with =
            |label: &str,
             fragment: &str,
             stencil: Option<wgpu::DepthStencilState>,
             write_mask: wgpu::ColorWrites| {
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some(label),
                    layout: Some(&application_pipeline_layout),
                    vertex: wgpu::VertexState {
                        module: &application_shader,
                        entry_point: Some("vs_main"),
                        compilation_options: Default::default(),
                        buffers: &application_vertex_buffers,
                    },
                    primitive: wgpu::PrimitiveState {
                        topology: wgpu::PrimitiveTopology::TriangleList,
                        ..Default::default()
                    },
                    depth_stencil: stencil,
                    multisample: wgpu::MultisampleState::default(),
                    fragment: Some(wgpu::FragmentState {
                        module: &application_shader,
                        entry_point: Some(fragment),
                        compilation_options: Default::default(),
                        targets: &[Some(wgpu::ColorTargetState {
                            format: surface_view_format,
                            blend: Some(premultiplied_blend_state()),
                            write_mask,
                        })],
                    }),
                    multiview_mask: None,
                    cache: None,
                })
            };
        let polygon_pipeline = |label: &str,
                                stencil: Option<wgpu::DepthStencilState>,
                                write_mask: wgpu::ColorWrites| {
            polygon_pipeline_with(label, "fs_main", stencil, write_mask)
        };
        // MapLibre's fill outline blends over the fill without a coverage stencil (#331).
        let polygon_outline_pipeline = polygon_pipeline_with(
            "Maps polygon fill-antialias outline pipeline",
            "fs_outline",
            ignored_stencil(),
            wgpu::ColorWrites::ALL,
        );
        let stencil_face = |compare, pass_op| wgpu::StencilFaceState {
            compare,
            fail_op: wgpu::StencilOperation::Keep,
            depth_fail_op: wgpu::StencilOperation::Keep,
            pass_op,
        };
        let mipmaps = MipmapGenerator::new(&device, wgpu::TextureFormat::Rgba8Unorm);
        let polygon_pipelines = PolygonPipelines {
            fill_stencil: polygon_pipeline(
                "Maps polygon even-odd stencil pipeline",
                stencil_state(
                    stencil_face(
                        wgpu::CompareFunction::Always,
                        wgpu::StencilOperation::Invert,
                    ),
                    0,
                    POLYGON_FILL_STENCIL_BIT,
                ),
                wgpu::ColorWrites::empty(),
            ),
            fill_cover: polygon_pipeline(
                "Maps polygon fill cover pipeline",
                stencil_state(
                    stencil_face(
                        wgpu::CompareFunction::NotEqual,
                        wgpu::StencilOperation::Zero,
                    ),
                    POLYGON_FILL_STENCIL_BIT,
                    POLYGON_FILL_STENCIL_BIT,
                ),
                wgpu::ColorWrites::ALL,
            ),
            stroke: polygon_pipeline(
                "Maps polygon single-coverage stroke pipeline",
                stencil_state(
                    stencil_face(
                        wgpu::CompareFunction::NotEqual,
                        wgpu::StencilOperation::Replace,
                    ),
                    POLYGON_STROKE_STENCIL_BIT,
                    POLYGON_STROKE_STENCIL_BIT,
                ),
                wgpu::ColorWrites::ALL,
            ),
            stroke_clear: polygon_pipeline(
                "Maps polygon stroke stencil clear pipeline",
                stencil_state(
                    stencil_face(wgpu::CompareFunction::Always, wgpu::StencilOperation::Zero),
                    0,
                    POLYGON_STROKE_STENCIL_BIT,
                ),
                wgpu::ColorWrites::empty(),
            ),
        };
        let application_pattern_buffer =
            create_application_vertex_buffer(&device, INITIAL_VERTEX_BUFFER_SIZE);
        let application_line_pattern_buffer =
            create_application_vertex_buffer(&device, INITIAL_VERTEX_BUFFER_SIZE);
        let application_vertex_buffer =
            create_application_vertex_buffer(&device, INITIAL_VERTEX_BUFFER_SIZE);

        let application_circle_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps application instanced circle shader"),
            source: wgpu::ShaderSource::Wgsl(APPLICATION_CIRCLE_SHADER.into()),
        });
        let application_circle_attributes = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 8,
                shader_location: 1,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32,
                offset: 16,
                shader_location: 2,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32,
                offset: 20,
                shader_location: 3,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 24,
                shader_location: 4,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 40,
                shader_location: 5,
            },
        ];
        let application_circle_vertex_buffers = [Some(wgpu::VertexBufferLayout {
            array_stride: APPLICATION_CIRCLE_INSTANCE_SIZE,
            step_mode: wgpu::VertexStepMode::Instance,
            attributes: &application_circle_attributes,
        })];
        let application_circle_pipeline =
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("Maps application instanced circle pipeline"),
                layout: Some(&application_pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &application_circle_shader,
                    entry_point: Some("vs_main"),
                    compilation_options: Default::default(),
                    buffers: &application_circle_vertex_buffers,
                },
                primitive: wgpu::PrimitiveState {
                    topology: wgpu::PrimitiveTopology::TriangleList,
                    ..Default::default()
                },
                depth_stencil: ignored_stencil(),
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &application_circle_shader,
                    entry_point: Some("fs_main"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: surface_view_format,
                        blend: Some(premultiplied_blend_state()),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            });
        let application_circle_instance_buffer =
            create_application_circle_instance_buffer(&device, INITIAL_VERTEX_BUFFER_SIZE);

        let vector_frame_uniforms = FrameUniforms::new(&device, "Maps vector tile frame layout");
        let vector_style_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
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
        let vector_style_buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Maps vector style table"),
            size: STYLE_TABLE_SIZE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            // Zeroed: nothing is visible until the host provides a style table.
            mapped_at_creation: false,
        });
        let vector_style_bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Maps vector style bind group"),
            layout: &vector_style_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: vector_style_buffer.as_entire_binding(),
            }],
        });
        let vector_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps vector basemap shader"),
            source: wgpu::ShaderSource::Wgsl(VECTOR_SHADER.into()),
        });
        let vector_pipeline_layout =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("Maps vector basemap pipeline layout"),
                bind_group_layouts: &[
                    Some(vector_frame_uniforms.layout()),
                    Some(&vector_style_layout),
                ],
                immediate_size: 0,
            });
        let vector_fill_attributes = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Uint32,
                offset: 8,
                shader_location: 1,
            },
        ];
        let vector_line_attributes = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 8,
                shader_location: 2,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Uint32,
                offset: 16,
                shader_location: 1,
            },
        ];
        let vector_pipeline =
            |label: &str, entry: (&str, &str), layout: wgpu::VertexBufferLayout<'_>| {
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some(label),
                    layout: Some(&vector_pipeline_layout),
                    vertex: wgpu::VertexState {
                        module: &vector_shader,
                        entry_point: Some(entry.0),
                        compilation_options: Default::default(),
                        buffers: &[Some(layout)],
                    },
                    primitive: wgpu::PrimitiveState {
                        topology: wgpu::PrimitiveTopology::TriangleList,
                        ..Default::default()
                    },
                    depth_stencil: ignored_stencil(),
                    multisample: wgpu::MultisampleState::default(),
                    fragment: Some(wgpu::FragmentState {
                        module: &vector_shader,
                        entry_point: Some(entry.1),
                        compilation_options: Default::default(),
                        targets: &[Some(wgpu::ColorTargetState {
                            format: surface_view_format,
                            blend: Some(premultiplied_blend_state()),
                            write_mask: wgpu::ColorWrites::ALL,
                        })],
                    }),
                    multiview_mask: None,
                    cache: None,
                })
            };
        let vector_fill_pipeline = vector_pipeline(
            "Maps vector fill pipeline",
            ("vs_fill", "fs_fill"),
            wgpu::VertexBufferLayout {
                array_stride: FILL_VERTEX_SIZE,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: &vector_fill_attributes,
            },
        );
        let vector_line_pipeline = vector_pipeline(
            "Maps vector line pipeline",
            ("vs_line", "fs_line"),
            wgpu::VertexBufferLayout {
                array_stride: LINE_VERTEX_SIZE,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: &vector_line_attributes,
            },
        );

        let retained_point_uniforms =
            FrameUniforms::new(&device, "Maps retained point frame layout");
        let retained_point_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps retained point shader"),
            source: wgpu::ShaderSource::Wgsl(RETAINED_POINTS_SHADER.into()),
        });
        let retained_point_layout =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("Maps retained point pipeline layout"),
                bind_group_layouts: &[Some(retained_point_uniforms.layout())],
                immediate_size: 0,
            });
        let retained_point_attributes = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32,
                offset: 8,
                shader_location: 1,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32,
                offset: 12,
                shader_location: 2,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 16,
                shader_location: 3,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x4,
                offset: 32,
                shader_location: 4,
            },
        ];
        let retained_point_pipeline =
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("Maps retained point pipeline"),
                layout: Some(&retained_point_layout),
                vertex: wgpu::VertexState {
                    module: &retained_point_shader,
                    entry_point: Some("vs_main"),
                    compilation_options: Default::default(),
                    buffers: &[
                        Some(wgpu::VertexBufferLayout {
                            array_stride: RETAINED_POINT_INSTANCE_SIZE,
                            step_mode: wgpu::VertexStepMode::Instance,
                            attributes: &retained_point_attributes,
                        }),
                        Some(wgpu::VertexBufferLayout {
                            array_stride: 4,
                            step_mode: wgpu::VertexStepMode::Instance,
                            attributes: &[wgpu::VertexAttribute {
                                format: wgpu::VertexFormat::Float32,
                                offset: 0,
                                shader_location: 5,
                            }],
                        }),
                    ],
                },
                primitive: wgpu::PrimitiveState {
                    topology: wgpu::PrimitiveTopology::TriangleList,
                    ..Default::default()
                },
                depth_stencil: ignored_stencil(),
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &retained_point_shader,
                    entry_point: Some("fs_main"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: surface_view_format,
                        blend: Some(premultiplied_blend_state()),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            });

        let retained_polygon_uniforms =
            FrameUniforms::new(&device, "Maps retained polygon frame layout");
        let dash_atlas = DashAtlasGpu::new(&device);
        let style_line_uniforms = FrameUniforms::new(&device, "Maps style line frame layout");
        let application_pattern_uniforms =
            FrameUniforms::new(&device, "Maps application pattern frame layout");
        let retained_polygon_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps retained polygon shader"),
            source: wgpu::ShaderSource::Wgsl(RETAINED_POLYGONS_SHADER.into()),
        });
        let retained_polygon_layout =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("Maps retained polygon pipeline layout"),
                bind_group_layouts: &[
                    Some(retained_polygon_uniforms.layout()),
                    Some(&dash_atlas.layout),
                ],
                immediate_size: 0,
            });
        let attribute = |format, offset, shader_location| wgpu::VertexAttribute {
            format,
            offset,
            shader_location,
        };
        let retained_fill_attributes = [
            attribute(wgpu::VertexFormat::Float32x2, 0, 0),
            attribute(wgpu::VertexFormat::Float32x4, 8, 1),
        ];
        let retained_stroke_attributes = [
            attribute(wgpu::VertexFormat::Float32x2, 0, 0),
            attribute(wgpu::VertexFormat::Float32x2, 8, 1),
            attribute(wgpu::VertexFormat::Float32x2, 16, 2),
            attribute(wgpu::VertexFormat::Float32, 24, 3),
            attribute(wgpu::VertexFormat::Float32, 28, 4),
            attribute(wgpu::VertexFormat::Float32x4, 32, 5),
            attribute(wgpu::VertexFormat::Float32x4, 48, 6),
            attribute(wgpu::VertexFormat::Float32x4, 64, 7),
        ];
        let retained_polygon_pipeline =
            |label: &str,
             stroke: bool,
             stencil: Option<wgpu::DepthStencilState>,
             write_mask: wgpu::ColorWrites| {
                let (entry_point, array_stride, attributes): (_, _, &[wgpu::VertexAttribute]) =
                    if stroke {
                        (
                            "vs_stroke",
                            RETAINED_POLYGON_STROKE_VERTEX_SIZE,
                            &retained_stroke_attributes,
                        )
                    } else {
                        (
                            "vs_fill",
                            RETAINED_POLYGON_FILL_VERTEX_SIZE,
                            &retained_fill_attributes,
                        )
                    };
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some(label),
                    layout: Some(&retained_polygon_layout),
                    vertex: wgpu::VertexState {
                        module: &retained_polygon_shader,
                        entry_point: Some(entry_point),
                        compilation_options: Default::default(),
                        buffers: &[Some(wgpu::VertexBufferLayout {
                            array_stride,
                            step_mode: wgpu::VertexStepMode::Vertex,
                            attributes,
                        })],
                    },
                    primitive: wgpu::PrimitiveState {
                        topology: wgpu::PrimitiveTopology::TriangleList,
                        ..Default::default()
                    },
                    depth_stencil: stencil,
                    multisample: wgpu::MultisampleState::default(),
                    fragment: Some(wgpu::FragmentState {
                        module: &retained_polygon_shader,
                        entry_point: Some("fs_main"),
                        compilation_options: Default::default(),
                        targets: &[Some(wgpu::ColorTargetState {
                            format: surface_view_format,
                            blend: Some(premultiplied_blend_state()),
                            write_mask,
                        })],
                    }),
                    multiview_mask: None,
                    cache: None,
                })
            };
        let retained_line_pipeline = retained_polygon_pipeline(
            "Maps retained line strip pipeline",
            true,
            ignored_stencil(),
            wgpu::ColorWrites::ALL,
        );
        // The same stencil passes as screen polygons (#161), on the retained frame layout.
        let retained_polygon_pipelines = PolygonPipelines {
            fill_stencil: retained_polygon_pipeline(
                "Maps retained polygon even-odd stencil pipeline",
                false,
                stencil_state(
                    stencil_face(
                        wgpu::CompareFunction::Always,
                        wgpu::StencilOperation::Invert,
                    ),
                    0,
                    POLYGON_FILL_STENCIL_BIT,
                ),
                wgpu::ColorWrites::empty(),
            ),
            fill_cover: retained_polygon_pipeline(
                "Maps retained polygon fill cover pipeline",
                false,
                stencil_state(
                    stencil_face(
                        wgpu::CompareFunction::NotEqual,
                        wgpu::StencilOperation::Zero,
                    ),
                    POLYGON_FILL_STENCIL_BIT,
                    POLYGON_FILL_STENCIL_BIT,
                ),
                wgpu::ColorWrites::ALL,
            ),
            stroke: retained_polygon_pipeline(
                "Maps retained polygon single-coverage stroke pipeline",
                true,
                stencil_state(
                    stencil_face(
                        wgpu::CompareFunction::NotEqual,
                        wgpu::StencilOperation::Replace,
                    ),
                    POLYGON_STROKE_STENCIL_BIT,
                    POLYGON_STROKE_STENCIL_BIT,
                ),
                wgpu::ColorWrites::ALL,
            ),
            stroke_clear: retained_polygon_pipeline(
                "Maps retained polygon stroke stencil clear pipeline",
                true,
                stencil_state(
                    stencil_face(wgpu::CompareFunction::Always, wgpu::StencilOperation::Zero),
                    0,
                    POLYGON_STROKE_STENCIL_BIT,
                ),
                wgpu::ColorWrites::empty(),
            ),
        };

        let symbol_gpu = SymbolGpu::new(
            &device,
            surface_view_format,
            premultiplied_blend_state(),
            ignored_stencil(),
        );
        let patterns = PatternGpu::new(
            &device,
            &PatternPipelineTargets {
                format: surface_view_format,
                blend: premultiplied_blend_state(),
                tile_frames: style_line_uniforms.layout(),
                retained_frames: retained_polygon_uniforms.layout(),
                ignored_stencil: ignored_stencil(),
                cover_stencil: stencil_state(
                    stencil_face(
                        wgpu::CompareFunction::NotEqual,
                        wgpu::StencilOperation::Zero,
                    ),
                    POLYGON_FILL_STENCIL_BIT,
                    POLYGON_FILL_STENCIL_BIT,
                ),
            },
        );

        let relief = ReliefGpu::new(
            &device,
            &queue,
            surface_view_format,
            premultiplied_blend_state(),
            ignored_stencil(),
        );
        let drape_uniforms = FrameUniforms::new(&device, "Maps terrain drape uniforms");
        let sky = SkyGpu::new(
            &device,
            surface_view_format,
            premultiplied_blend_state(),
            ignored_stencil(),
        );

        let application_rasters =
            super::wgpu_heat_raster::HeatRasterGpu::new(&device, surface_view_format);
        Ok(Self {
            application_rasters,
            surface,
            device,
            queue,
            config,
            surface_view_format,
            surface_clear_alpha,
            sky,
            frame_sky: None,
            frame_fog: None,
            drape_content: 0,
            drape_zoom: None,
            drape_uniforms,
            frame_background: None,
            device_lost,
            camera_buffer,
            camera_bind_group,
            texture_bind_group_layout,
            sampler,
            mipmaps,
            pipeline,
            anisotropic_pipeline,
            vertex_buffer,
            vertex_capacity: INITIAL_VERTEX_BUFFER_SIZE,
            application_pipeline,
            polygon_pipelines,
            polygon_outline_pipeline,
            stencil_view,
            application_vertex_buffer,
            application_vertex_capacity: INITIAL_VERTEX_BUFFER_SIZE,
            application_pattern_buffer,
            application_pattern_capacity: INITIAL_VERTEX_BUFFER_SIZE,
            application_line_pattern_buffer,
            application_line_pattern_capacity: INITIAL_VERTEX_BUFFER_SIZE,
            application_line_pattern_meshes: LinePatternMeshCache::default(),
            application_pattern_uniforms,
            application_circle_pipeline,
            application_circle_instance_buffer,
            application_circle_instance_capacity: INITIAL_VERTEX_BUFFER_SIZE,
            tiles: HashMap::new(),
            vector_fill_pipeline,
            vector_line_pipeline,
            vector_frame_uniforms,
            vector_style_buffer,
            vector_style_bind_group,
            vector_tiles: RetainedSet::new(),
            vector_source: String::new(),
            inactive_vector_tiles: std::collections::BTreeMap::new(),
            retained_points: RetainedSet::new(),
            retained_point_pipeline,
            retained_point_uniforms,
            retained_point_counters: RetainedPointCounters::default(),
            retained_polygons: RetainedSet::new(),
            retained_polygon_pipelines,
            retained_line_pipeline,
            retained_polygon_uniforms,
            retained_polygon_counters: RetainedPolygonCounters::default(),
            vector_max_zoom: DEFAULT_VECTOR_MAX_ZOOM,
            map_max_zoom: DEFAULT_MAP_MAX_ZOOM,
            frame_stats: FrameStats::default(),
            frame_vertices: Vec::new(),
            frame_placements: Vec::new(),
            style_symbols: StyleSymbols::default(),
            symbol_gpu,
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
            relief,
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
        let width = image.width();
        let height = image.height();
        if width == 0 || height == 0 {
            return Err(JsValue::from_str("raster tile ImageBitmap has zero extent"));
        }

        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("Maps raster tile texture"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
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
        self.queue.copy_external_image_to_texture(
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
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        self.mipmaps.generate(&self.device, &self.queue, &texture);
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("Maps raster tile bind group"),
            layout: &self.texture_bind_group_layout,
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
        self.tiles.insert(
            (z, x, y),
            TileTexture {
                _texture: texture,
                _view: view,
                bind_group,
            },
        );
        Ok(())
    }

    #[wasm_bindgen(js_name = evictTile)]
    pub fn evict_tile(&mut self, z: u8, x: u32, y: u32) {
        self.tiles.remove(&(z, x, y));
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
            .upload(&self.vector_source, (z, x, y), bytes, &mut self.images)
            .map_err(|error| js_error("could not lay out tileset style layers", error))?;
        let upload = |label: &str, usage: wgpu::BufferUsages, contents: Vec<u8>| {
            upload_retained_buffer(&self.device, &self.queue, label, usage, &contents)
        };
        let fill_vertices = upload(
            "Maps vector fill vertices",
            wgpu::BufferUsages::VERTEX,
            fill_vertex_bytes(&buckets),
        );
        let fill_indices = upload(
            "Maps vector fill indices",
            wgpu::BufferUsages::INDEX,
            fill_index_bytes(&buckets),
        );
        let line_vertices = upload(
            "Maps vector line vertices",
            wgpu::BufferUsages::VERTEX,
            line_vertex_bytes(&buckets),
        );
        let line_indices = upload(
            "Maps vector line indices",
            wgpu::BufferUsages::INDEX,
            line_index_bytes(&buckets),
        );
        self.vector_tiles.insert(
            (z, x, y),
            VectorTileBuffers {
                fill_vertices,
                fill_indices,
                line_vertices,
                line_indices,
                fill_groups: buckets.fill_groups,
                line_groups: buckets.line_groups,
                feature_count: buckets.feature_count,
            },
        );
        Ok(buckets.feature_count)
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
        let state = RetainedPointState::prepare(lon_lat, paint, &mut self.retained_point_counters)
            .map_err(JsValue::from_str)?;
        self.retained_points.insert(
            group,
            RetainedPointGroup {
                state,
                instances: None,
                elevations: None,
            },
        );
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
        let entry = self
            .retained_points
            .get_mut(&group)
            .ok_or_else(|| JsValue::from_str("unknown retained point group"))?;
        let upload = entry
            .state
            .update(indices, lon_lat, paint, &mut self.retained_point_counters)
            .map_err(JsValue::from_str)?;
        if let Some(upload) = upload {
            apply_instance_upload(&self.device, &self.queue, &mut entry.instances, upload);
        }
        Ok(count)
    }

    #[wasm_bindgen(js_name = evictRetainedPoints)]
    pub fn evict_retained_points(&mut self, group: u32) {
        self.retained_points.evict(&group);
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
        self.retained_polygons.insert(
            group,
            RetainedPolygonGroup {
                state: RetainedPolygonState::new(polygons),
                fill: None,
                stroke: None,
                pattern_covers: None,
                pattern_outlines: None,
            },
        );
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
        if !self.retained_polygons.contains(&group) {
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
        let atlas = self.images.atlas();
        let entry = self
            .retained_polygons
            .get_mut(&group)
            .ok_or_else(|| JsValue::from_str("unknown retained polygon group"))?;
        if let Some(upload) = entry
            .state
            .update(indices, shapes, atlas)
            .map_err(JsValue::from_str)?
        {
            self.retained_polygon_counters.upload_bytes +=
                entry.apply(&self.device, &self.queue, upload);
        }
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
        self.retained_polygon_counters.prepared += u64::from(count);
        Ok((polygons, count))
    }

    #[wasm_bindgen(js_name = evictRetainedPolygons)]
    pub fn evict_retained_polygons(&mut self, group: u32) {
        self.drape_content += 1;
        self.retained_polygons.evict(&group);
    }

    /// Resource namespace supplied by the Maps core authority. This backend never
    /// derives source identity or decides cache retention.
    #[wasm_bindgen(js_name = setVectorSource)]
    pub fn set_vector_source(&mut self, source: String) {
        if self.vector_source == source {
            return;
        }
        self.drape_content += 1;
        let previous = std::mem::replace(
            &mut self.vector_tiles,
            self.inactive_vector_tiles
                .remove(&source)
                .unwrap_or_else(RetainedSet::new),
        );
        if !previous.is_empty() {
            self.inactive_vector_tiles.insert(
                std::mem::replace(&mut self.vector_source, source.clone()),
                previous,
            );
        }
        self.vector_source = source;
    }

    #[wasm_bindgen(js_name = evictVectorSourceTile)]
    pub fn evict_vector_source_tile(&mut self, source: &str, z: u8, x: u32, y: u32) {
        self.style_symbols.evict(source, (z, x, y));
        if source == self.vector_source {
            self.vector_tiles.evict(&(z, x, y));
        } else if let Some(tiles) = self.inactive_vector_tiles.get_mut(source) {
            tiles.evict(&(z, x, y));
            if tiles.is_empty() {
                self.inactive_vector_tiles.remove(source);
            }
        }
    }

    #[wasm_bindgen(js_name = evictVectorTile)]
    pub fn evict_vector_tile(&mut self, z: u8, x: u32, y: u32) {
        self.vector_tiles.evict(&(z, x, y));
        self.style_symbols.evict(&self.vector_source, (z, x, y));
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
        let bytes = style_table_bytes(table).map_err(JsValue::from_str)?;
        self.queue
            .write_buffer(&self.vector_style_buffer, 0, &bytes);
        Ok(())
    }

    /// Deepest vector tile zoom; deeper raster placements draw their ancestor.
    #[wasm_bindgen(js_name = setVectorMaxZoom)]
    pub fn set_vector_max_zoom(&mut self, max_zoom: u8) {
        self.drape_content += 1;
        self.vector_max_zoom = max_zoom;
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
        let (mut features, mut triangles, mut line_triangles) = (0_u64, 0_u64, 0_u64);
        for tile in std::iter::once(&self.vector_tiles)
            .chain(self.inactive_vector_tiles.values())
            .flat_map(|tiles| tiles.values())
        {
            features += u64::from(tile.feature_count);
            triangles += tile
                .fill_groups
                .iter()
                .map(|range| u64::from(range.len() as u32 / 3))
                .sum::<u64>();
            line_triangles += tile
                .line_groups
                .iter()
                .map(|range| range.len() as u64 / 3)
                .sum::<u64>();
        }
        vec![
            f64::from(self.frame_stats.raster_tiles),
            f64::from(self.frame_stats.vector_tiles),
            f64::from(self.frame_stats.draw_calls),
            std::iter::once(&self.vector_tiles)
                .chain(self.inactive_vector_tiles.values())
                .map(|tiles| tiles.len())
                .sum::<usize>() as f64,
            features as f64,
            triangles as f64,
            line_triangles as f64,
            std::iter::once(&self.vector_tiles)
                .chain(self.inactive_vector_tiles.values())
                .map(|tiles| tiles.byte_size())
                .sum::<u64>() as f64,
            self.frame_stats.application_upload_bytes as f64,
            self.retained_points
                .values()
                .map(|group| group.state.len())
                .sum::<usize>() as f64,
            self.retained_point_counters.prepared as f64,
            self.retained_point_counters.rebases as f64,
            self.retained_point_counters.upload_bytes as f64,
            f64::from(self.frame_stats.retained_point_frames),
            self.retained_polygons
                .values()
                .map(|group| group.state.len())
                .sum::<usize>() as f64,
            self.retained_polygon_counters.prepared as f64,
            self.retained_polygon_counters.rebases as f64,
            self.retained_polygon_counters.upload_bytes as f64,
            f64::from(self.frame_stats.retained_polygon_frames),
            self.retained_polygon_counters.tile_zooms as f64,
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

        let mut placements_buffer = std::mem::take(&mut self.frame_placements);
        placements_buffer.clear();
        placements_buffer.extend(placements);
        let mut vertices = std::mem::take(&mut self.frame_vertices);
        vertices.clear();
        let result = self.render_frame(
            &placements_buffer,
            &mut vertices,
            application_frame,
            view_projection,
            clip,
            alignment,
        );
        self.frame_placements = placements_buffer;
        self.frame_vertices = vertices;
        result
    }

    fn render_frame(
        &mut self,
        placements: &[WgpuRasterTilePlacement],
        vertices: &mut Vec<u8>,
        application_frame: Option<WgpuApplicationFrame>,
        view_projection: [f32; 16],
        clip: SurfaceClip,
        alignment: RasterAlignment,
    ) -> Result<usize, JsValue> {
        vertices.reserve(placements.len() * 4 * VERTEX_SIZE as usize);
        for placement in placements {
            append_tile_vertices(vertices, placement, alignment).map_err(JsValue::from_str)?;
        }

        let required = vertices.len() as u64;
        if required > self.vertex_capacity {
            let capacity = required.next_power_of_two().max(INITIAL_VERTEX_BUFFER_SIZE);
            self.vertex_buffer = create_vertex_buffer(&self.device, capacity);
            self.vertex_capacity = capacity;
        }
        if !vertices.is_empty() {
            self.queue.write_buffer(&self.vertex_buffer, 0, vertices);
        }
        self.queue.write_buffer(
            &self.camera_buffer,
            0,
            &camera_uniform_bytes(view_projection),
        );

        let geojson_tiles = placements.iter().find_map(GeoJsonTileGrid::from_placement);
        let raster_upload_bytes = self
            .application_rasters
            .prepare(&self.device, &self.queue, application_frame.as_ref())
            .map_err(JsValue::from_str)?;
        let application_geometry = application_frame
            .map(|mut frame| {
                let ground = GroundPerspective::new(view_projection, frame.width, frame.height)
                    .map(|ground| ground.with_geojson_tiles(geojson_tiles));
                if let Some(ground) = &ground {
                    frame.place_on_ground(ground)?;
                }
                // Patterns of the projected path (#350) request their images like the
                // retained path's, and draw once the sprite has them.
                let pattern_images = frame
                    .polygons
                    .iter()
                    .filter_map(|polygon| polygon.fill_pattern.as_deref())
                    .chain(
                        frame
                            .lines
                            .iter()
                            .filter_map(|line| line.line_pattern.as_deref()),
                    );
                let mut patterned = false;
                for image in pattern_images {
                    self.images.request_pattern(image);
                    patterned = true;
                }
                let plane = GroundPerspective::plane(view_projection, frame.width, frame.height);
                let patterns = match (patterned, plane, geojson_tiles) {
                    (true, Some(plane), Some(grid)) => Some(ApplicationPatterns {
                        atlas: self.images.atlas(),
                        meshes: &self.application_line_pattern_meshes,
                        plane,
                        grid,
                    }),
                    _ => None,
                };
                let geometry = prepare_application_geometry(
                    &frame,
                    clip.pixel_ratio,
                    ground,
                    patterns.as_ref(),
                );
                self.application_line_pattern_meshes.end_frame();
                geometry
            })
            .transpose()
            .map_err(JsValue::from_str)?
            .unwrap_or_default();
        // The flat plane (CSS px, +y south) is `LocalFrame` of unit size at the local origin.
        let application_pattern_offset = (!application_geometry.pattern_vertices.is_empty()
            || !application_geometry.line_pattern_vertices.is_empty())
        .then(|| {
            let pixel_ratio = clip.pixel_ratio as f32;
            let (width, height) = (self.config.width as f32, self.config.height as f32);
            self.application_pattern_uniforms
                .write(
                    &self.device,
                    &self.queue,
                    [(
                        (),
                        LocalFrame {
                            west: 0.0,
                            north: 0.0,
                            size: 1.0,
                        },
                    )],
                    view_projection,
                    |_| [width, height, pixel_ratio, 1.0],
                )
                .first()
                .map(|&(_, offset)| offset)
        })
        .flatten();
        write_growing_vertex_buffer(
            &self.device,
            &self.queue,
            &mut self.application_pattern_buffer,
            &mut self.application_pattern_capacity,
            &application_geometry.pattern_vertices,
        );
        write_growing_vertex_buffer(
            &self.device,
            &self.queue,
            &mut self.application_line_pattern_buffer,
            &mut self.application_line_pattern_capacity,
            &application_geometry.line_pattern_vertices,
        );
        let application_required = application_geometry.triangle_vertices.len() as u64;
        if application_required > self.application_vertex_capacity {
            let capacity = application_required
                .next_power_of_two()
                .max(INITIAL_VERTEX_BUFFER_SIZE);
            self.application_vertex_buffer =
                create_application_vertex_buffer(&self.device, capacity);
            self.application_vertex_capacity = capacity;
        }
        if !application_geometry.triangle_vertices.is_empty() {
            self.queue.write_buffer(
                &self.application_vertex_buffer,
                0,
                &application_geometry.triangle_vertices,
            );
        }
        let circle_required = application_geometry.circle_instances.len() as u64;
        if circle_required > self.application_circle_instance_capacity {
            let capacity = circle_required
                .next_power_of_two()
                .max(INITIAL_VERTEX_BUFFER_SIZE);
            self.application_circle_instance_buffer =
                create_application_circle_instance_buffer(&self.device, capacity);
            self.application_circle_instance_capacity = capacity;
        }
        if !application_geometry.circle_instances.is_empty() {
            self.queue.write_buffer(
                &self.application_circle_instance_buffer,
                0,
                &application_geometry.circle_instances,
            );
        }

        let vector_frames = self.vector_frames(placements);
        let vector_draws = self.prepare_vector_draws(&vector_frames, view_projection, clip);
        self.relief.plan();
        let style_frame = self.prepare_style_layers(placements, view_projection, clip);
        let retained_point_draws = self.prepare_retained_point_draws(
            &application_geometry.draws,
            placements,
            view_projection,
            clip,
        );
        let (retained_polygon_frames, retained_polygon_draws) = self
            .prepare_retained_polygon_draws(
                &application_geometry.draws,
                placements,
                view_projection,
                clip,
            );
        self.prepare_patterns(placements);
        let relief = self.prepare_relief(
            placements,
            clip,
            &vector_frames,
            &style_frame,
            &retained_polygon_frames,
            &application_geometry.draws,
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
        let last_draped_application = application_geometry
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
            let anisotropic =
                view_projection_pitch_degrees(view_projection) > ANISOTROPIC_FILTER_PITCH_DEGREES;
            pass.set_pipeline(if anisotropic {
                &self.anisotropic_pipeline
            } else {
                &self.pipeline
            });
            pass.set_bind_group(0, &self.camera_bind_group, &[]);
            pass.set_vertex_buffer(0, self.vertex_buffer.slice(..));

            for (index, placement) in placements.iter().enumerate() {
                if terrain {
                    break;
                }
                let Some(tile) = placement.key.and_then(|key| self.tiles.get(&key)) else {
                    continue;
                };
                pass.set_bind_group(1, &tile.bind_group, &[]);
                let first = index as u32 * VERTICES_PER_TILE;
                pass.draw(first..first + VERTICES_PER_TILE, 0..1);
                drawn_tiles += 1;
                draw_calls += 1;
            }
            draw_calls += self.relief.draw_hillshade(&mut pass, &relief);

            if !terrain {
                draw_calls += self.draw_vector_tiles(
                    &mut pass,
                    &vector_draws,
                    self.vector_frame_uniforms.bind_group(),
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
                    &self.application_circle_pipeline,
                    APPLICATION_CIRCLE_VERTEX_COUNT,
                    &style_lines,
                );
                if fog_follows && fog.is_some() {
                    self.sky.draw_fog(&mut pass);
                    draw_calls += 1;
                }
            }

            for (index, draw) in application_geometry.draws.iter().enumerate() {
                match *draw {
                    ApplicationDraw::Raster { index } => {
                        draw_calls += self.application_rasters.draw(&mut pass, index);
                    }
                    ApplicationDraw::Circles {
                        first_instance,
                        instance_count,
                    } => {
                        pass.set_pipeline(&self.application_circle_pipeline);
                        pass.set_vertex_buffer(
                            0,
                            self.application_circle_instance_buffer.slice(..),
                        );
                        pass.draw(
                            0..APPLICATION_CIRCLE_VERTEX_COUNT,
                            first_instance..first_instance + instance_count,
                        );
                        draw_calls += 1;
                    }
                    ApplicationDraw::Triangles {
                        first_vertex,
                        vertex_count,
                    } => {
                        pass.set_pipeline(&self.application_pipeline);
                        pass.set_vertex_buffer(0, self.application_vertex_buffer.slice(..));
                        pass.draw(first_vertex..first_vertex + vertex_count, 0..1);
                        draw_calls += 1;
                    }
                    ApplicationDraw::RetainedPoints { group } => {
                        draw_calls +=
                            self.draw_retained_points(&mut pass, group, &retained_point_draws);
                    }
                    // In the terrain targets already.
                    ApplicationDraw::RetainedPolygons { .. } if terrain => {}
                    ApplicationDraw::RetainedPolygons { group } => {
                        draw_calls += self.draw_retained_polygons(
                            &mut pass,
                            group,
                            &retained_polygon_draws,
                            self.retained_polygon_uniforms.bind_group(),
                        );
                    }
                    ApplicationDraw::LinePattern {
                        first_vertex,
                        vertex_count,
                    } => {
                        // MapLibre's `line_pattern` program over the image atlas (#350).
                        if let Some(offset) = application_pattern_offset {
                            pass.set_bind_group(
                                0,
                                self.application_pattern_uniforms.bind_group(),
                                &[offset],
                            );
                            pass.set_bind_group(1, &self.patterns.bind_group, &[]);
                            pass.set_vertex_buffer(
                                0,
                                self.application_line_pattern_buffer.slice(..),
                            );
                            pass.set_pipeline(&self.patterns.line);
                            pass.draw(first_vertex..first_vertex + vertex_count, 0..1);
                            draw_calls += 1;
                        }
                    }
                    ApplicationDraw::Polygon(polygon) => {
                        draw_calls +=
                            self.draw_polygon(&mut pass, polygon, application_pattern_offset);
                    }
                }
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
            application_upload_bytes: raster_upload_bytes
                + (application_geometry.circle_instances.len()
                    + application_geometry.pattern_vertices.len()
                    + application_geometry.line_pattern_vertices.len()
                    + application_geometry.triangle_vertices.len()) as u64,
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
            pipeline: &self.retained_line_pipeline,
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
        clip: SurfaceClip,
        vector_frames: &[(RasterTileKey, LocalFrame)],
        style_frame: &StyleFrame,
        retained_frames: &[RetainedFrame],
        application_draws: &[ApplicationDraw],
    ) -> ReliefDraws {
        let groups: Vec<u32> = application_draws
            .iter()
            .filter_map(|draw| match *draw {
                ApplicationDraw::RetainedPolygons { group } => Some(group),
                _ => None,
            })
            .collect();
        let mut content = DefaultHasher::new();
        self.drape_content.hash(&mut content);
        // Geometry is uploaded again for another tile zoom or image atlas.
        self.retained_polygon_counters
            .upload_bytes
            .hash(&mut content);
        groups.hash(&mut content);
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
            (self.config.width, self.config.height),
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
            self.draw_vector_tiles(&mut pass, &offsets.vector, frames);
            self.symbol_gpu.draw(
                &mut pass,
                &draped,
                &self.application_circle_pipeline,
                APPLICATION_CIRCLE_VERTEX_COUNT,
                &self.style_lines(frames, &offsets.lines, &offsets.fills),
            );
            for group in &groups {
                self.draw_retained_polygons(&mut pass, *group, &offsets.retained, frames);
            }
        }
        self.queue.submit([encoder.finish()]);
        self.relief
            .finish_targets(&self.device, &self.queue, &relief.targets);
        relief
    }

    /// The retained vector tiles that cover this frame's raster placements.
    fn vector_frames(
        &self,
        placements: &[WgpuRasterTilePlacement],
    ) -> Vec<(RasterTileKey, LocalFrame)> {
        if self.vector_tiles.is_empty() {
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
        vector_tile_placements(raster, self.vector_max_zoom)
            .into_iter()
            .filter_map(|placement| {
                let key = (placement.tile.z, placement.tile.x, placement.tile.y);
                self.vector_tiles
                    .contains(&key)
                    .then(|| (key, LocalFrame::from(&placement)))
            })
            .collect()
    }

    /// Writes one camera uniform per tile of [`Self::vector_frames`]. Returns (tile key,
    /// uniform offset) pairs.
    fn prepare_vector_draws(
        &mut self,
        frames: &[(RasterTileKey, LocalFrame)],
        view_projection: [f32; 16],
        clip: SurfaceClip,
    ) -> Vec<(RasterTileKey, u32)> {
        // Lines extrude on the map plane by CSS px: each tile carries its size in CSS px.
        let surface = |frame: LocalFrame| {
            [
                self.config.width as f32,
                self.config.height as f32,
                clip.pixel_ratio as f32,
                frame.size as f32,
            ]
        };
        self.vector_frame_uniforms.write(
            &self.device,
            &self.queue,
            frames.iter().copied(),
            view_projection,
            surface,
        )
    }

    /// Places tileset style labels for this frame and uploads their circles and glyphs.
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

    fn prepare_style_layers(
        &mut self,
        placements: &[WgpuRasterTilePlacement],
        view_projection: [f32; 16],
        clip: SurfaceClip,
    ) -> StyleFrame {
        if !self.style_symbols.is_active() {
            return StyleFrame::default();
        }
        // The Canvas2D fallback prepares its frames the same way (`style_layer_frames`).
        let tiles = style_frame_tiles(placements, self.vector_max_zoom);
        let surface = style_surface(self.config.width, self.config.height, clip);
        let ground = self.relief.ground();
        let mut frame = self.style_symbols.frame(
            &self.vector_source,
            &tiles,
            SourceZooms::new(self.vector_max_zoom, self.map_max_zoom),
            view_projection,
            surface,
            &mut self.line_atlas,
            &mut self.images,
            ground.as_ref().map(|height| height as Ground<'_>),
        );
        self.dash_atlas.upload(&self.queue, &self.line_atlas);
        if !frame.tile_frames.is_empty() {
            // Line strips extrude on the map plane: each tile carries its size in CSS px.
            let line_surface = |local: LocalFrame| {
                [
                    self.config.width as f32,
                    self.config.height as f32,
                    clip.pixel_ratio as f32,
                    local.size as f32,
                ]
            };
            let written = self.style_line_uniforms.write(
                &self.device,
                &self.queue,
                frame.tile_frames.iter().copied().enumerate(),
                view_projection,
                line_surface,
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

    /// The camera as seen through this frame's raster placements, for retained groups.
    fn retained_view(
        &self,
        placements: &[WgpuRasterTilePlacement],
        view_projection: [f32; 16],
        clip: SurfaceClip,
    ) -> Option<RetainedView> {
        let pixel_ratio = clip.pixel_ratio.max(f64::MIN_POSITIVE);
        let surface_width = f64::from(self.config.width) / pixel_ratio;
        let surface_height = f64::from(self.config.height) / pixel_ratio;
        RetainedView::from_placements(
            placements.iter().filter_map(|placement| {
                let (z, x, y) = placement.key?;
                Some((
                    z,
                    x,
                    y,
                    placement.local_west,
                    placement.local_north,
                    placement.local_size,
                ))
            }),
            view_projection,
            surface_width,
            surface_height,
        )
    }

    /// Places every retained polygon group drawn this frame, like retained points: the
    /// geometry is rebuilt only on its first draw or after a deterministic rebase.
    fn prepare_retained_polygon_draws(
        &mut self,
        draws: &[ApplicationDraw],
        placements: &[WgpuRasterTilePlacement],
        view_projection: [f32; 16],
        clip: SurfaceClip,
    ) -> (Vec<RetainedFrame>, Vec<(u32, u32)>) {
        let groups: Vec<u32> = draws
            .iter()
            .filter_map(|draw| match *draw {
                ApplicationDraw::RetainedPolygons { group } => Some(group),
                _ => None,
            })
            .collect();
        if groups.is_empty() {
            return Default::default();
        }
        let Some(view) = self.retained_view(placements, view_projection, clip) else {
            return Default::default();
        };
        let atlas = self.images.atlas();
        let mut frames = Vec::new();
        for group_key in groups {
            let Some(group) = self.retained_polygons.get_mut(&group_key) else {
                continue;
            };
            // Lines use the floored GeoJSON tile zoom (#334); patterns use the image atlas
            // (#323). The same refresh decision drives deterministic work-contract tests.
            if let Some((geometry, rebase)) = group.state.prepare(&view, atlas) {
                if rebase {
                    self.retained_polygon_counters.rebases += 1;
                } else {
                    self.retained_polygon_counters.tile_zooms += 1;
                }
                self.retained_polygon_counters.upload_bytes +=
                    group.replace(&self.device, &self.queue, &geometry);
            }
            if let Some(anchor) = group.state.anchor() {
                frames.extend(view.anchor_frames(anchor).map(|frame| (group_key, frame)));
            }
        }
        // Line strips extrude on the map plane: CSS px per anchor-offset (world) unit.
        let surface = |frame: LocalFrame| {
            [
                self.config.width as f32,
                self.config.height as f32,
                clip.pixel_ratio as f32,
                frame.size as f32,
            ]
        };
        let draws = self.retained_polygon_uniforms.write(
            &self.device,
            &self.queue,
            frames.iter().copied(),
            view_projection,
            surface,
        );
        (frames, draws)
    }

    /// Draws one retained polygon group once per visible world copy, polygon by polygon in
    /// source order, with the even-odd fill and single-coverage stroke passes.
    fn draw_retained_polygons(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        group_key: u32,
        draws: &[(u32, u32)],
        frames: &wgpu::BindGroup,
    ) -> u32 {
        let Some(group) = self.retained_polygons.get(&group_key) else {
            return 0;
        };
        let pipelines = &self.retained_polygon_pipelines;
        let mut calls = 0;
        for (_, offset) in draws.iter().filter(|(key, _)| *key == group_key) {
            pass.set_bind_group(0, frames, &[*offset]);
            pass.set_bind_group(1, &self.dash_atlas.bind_group, &[]);
            for draw in group.state.draws() {
                if let (true, Some(fill)) = (draw.fan_count > 0, &group.fill) {
                    pass.set_vertex_buffer(0, fill.slice(..));
                    pass.set_stencil_reference(0);
                    pass.set_pipeline(&pipelines.fill_stencil);
                    pass.draw(draw.fan_first..draw.fan_first + draw.fan_count, 0..1);
                    match (draw.pattern, &group.pattern_covers) {
                        (Some(pattern), Some(covers)) => {
                            // MapLibre's `fill_pattern` cover, then its pattern outline (#323).
                            pass.set_bind_group(1, &self.patterns.bind_group, &[]);
                            pass.set_vertex_buffer(0, covers.slice(..));
                            pass.set_pipeline(&self.patterns.retained_cover);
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
                                pass.set_pipeline(&self.patterns.retained_outline);
                                pass.draw(
                                    pattern.outline_first
                                        ..pattern.outline_first + pattern.outline_count,
                                    0..1,
                                );
                                calls += 1;
                            }
                            pass.set_bind_group(1, &self.dash_atlas.bind_group, &[]);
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
                        pass.set_bind_group(1, &self.patterns.bind_group, &[]);
                        pass.set_pipeline(&self.patterns.line);
                        pass.draw(range, 0..1);
                        pass.set_bind_group(1, &self.dash_atlas.bind_group, &[]);
                        calls += 1;
                        continue;
                    }
                    if draw.line {
                        pass.set_pipeline(&self.retained_line_pipeline);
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

    /// Places every retained point group drawn this frame: rebuilds a group's anchor
    /// offsets only on its first draw or after a deterministic rebase, then writes one
    /// frame uniform per world copy. Returns (group, uniform offset) pairs.
    fn prepare_retained_point_draws(
        &mut self,
        draws: &[ApplicationDraw],
        placements: &[WgpuRasterTilePlacement],
        view_projection: [f32; 16],
        clip: SurfaceClip,
    ) -> Vec<(u32, u32)> {
        let camera_center_w = view_projection[15];
        let groups: Vec<u32> = draws
            .iter()
            .filter_map(|draw| match *draw {
                ApplicationDraw::RetainedPoints { group } => Some(group),
                _ => None,
            })
            .collect();
        if groups.is_empty() {
            return Vec::new();
        }
        let Some(view) = self.retained_view(placements, view_projection, clip) else {
            return Vec::new();
        };
        // Points stand on 3D terrain, sampled as MapLibre's GeoJSON tiles do: at the floored zoom.
        let ground = self.relief.elevation_scale();
        let tile_zoom = placement_zoom(placements)
            .map_or(0.0, |zoom| (zoom + 1.0e-9).floor().clamp(0.0, 22.0))
            as u8;
        let ground_key = ground.map(|(content, ..)| (content, tile_zoom));
        let view_projection = ground.map_or(view_projection, |(_, pixels_per_meter, center)| {
            elevated_view(view_projection, pixels_per_meter, center)
        });
        let mut frames = Vec::new();
        for group_key in groups {
            let Some(group) = self.retained_points.get_mut(&group_key) else {
                continue;
            };
            if let Some(upload) = group.state.place(&view, &mut self.retained_point_counters) {
                apply_instance_upload(&self.device, &self.queue, &mut group.instances, upload);
            }
            let relief = &self.relief;
            if let Some(bytes) = group
                .state
                .elevations(ground_key, |world| relief.elevation_at(world, tile_zoom))
            {
                group.elevations = upload_retained_buffer(
                    &self.device,
                    &self.queue,
                    "Maps retained point elevations",
                    wgpu::BufferUsages::VERTEX,
                    &bytes,
                );
            }
            frames.extend(group.state.frames(&view).map(|frame| (group_key, frame)));
        }
        // A pitched camera's clip w varies over the map plane; circles scale with it (#328).
        let pitched = view_projection[3] != 0.0 || view_projection[7] != 0.0;
        let surface = [
            self.config.width as f32,
            self.config.height as f32,
            clip.pixel_ratio as f32,
            if pitched { camera_center_w } else { 0.0 },
        ];
        self.retained_point_uniforms.write(
            &self.device,
            &self.queue,
            frames,
            view_projection,
            |_| surface,
        )
    }

    /// Even-odd fill (stencil fan, then cover), then a single-coverage stroke whose
    /// stencil is cleared by redrawing its triangles without color.
    fn draw_polygon(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        polygon: PolygonDraw,
        pattern_offset: Option<u32>,
    ) -> u32 {
        let pipelines = &self.polygon_pipelines;
        let mut draw_calls = 0;
        pass.set_vertex_buffer(0, self.application_vertex_buffer.slice(..));
        if polygon.fan_count > 0 {
            pass.set_stencil_reference(0);
            pass.set_pipeline(&pipelines.fill_stencil);
            pass.draw(
                polygon.fan_first..polygon.fan_first + polygon.fan_count,
                0..1,
            );
            if let Some(pattern) = polygon.pattern {
                // MapLibre's `fill_pattern` cover, then its pattern outline (#350).
                if let Some(offset) = pattern_offset {
                    pass.set_bind_group(
                        0,
                        self.application_pattern_uniforms.bind_group(),
                        &[offset],
                    );
                    pass.set_bind_group(1, &self.patterns.bind_group, &[]);
                    pass.set_vertex_buffer(0, self.application_pattern_buffer.slice(..));
                    pass.set_pipeline(&self.patterns.application_cover);
                    pass.draw(
                        pattern.cover_first..pattern.cover_first + POLYGON_COVER_VERTEX_COUNT,
                        0..1,
                    );
                    draw_calls += 1;
                    if pattern.outline_count > 0 {
                        pass.set_pipeline(&self.patterns.application_outline);
                        pass.draw(
                            pattern.outline_first..pattern.outline_first + pattern.outline_count,
                            0..1,
                        );
                        draw_calls += 1;
                    }
                    pass.set_vertex_buffer(0, self.application_vertex_buffer.slice(..));
                }
            } else {
                pass.set_pipeline(&pipelines.fill_cover);
                pass.draw(
                    polygon.cover_first..polygon.cover_first + POLYGON_COVER_VERTEX_COUNT,
                    0..1,
                );
                draw_calls += 1;
            }
            draw_calls += 1;
        }
        if polygon.outline_count > 0 {
            pass.set_pipeline(&self.polygon_outline_pipeline);
            pass.draw(
                polygon.outline_first..polygon.outline_first + polygon.outline_count,
                0..1,
            );
            draw_calls += 1;
        }
        if polygon.stroke_count > 0 {
            let stroke = polygon.stroke_first..polygon.stroke_first + polygon.stroke_count;
            pass.set_stencil_reference(POLYGON_STROKE_STENCIL_BIT);
            pass.set_pipeline(&pipelines.stroke);
            pass.draw(stroke.clone(), 0..1);
            pass.set_pipeline(&pipelines.stroke_clear);
            pass.draw(stroke, 0..1);
            draw_calls += 2;
        }
        draw_calls
    }

    /// Draws one retained point group once per visible world copy. Returns the draw calls.
    fn draw_retained_points(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        group_key: u32,
        draws: &[(u32, u32)],
    ) -> u32 {
        let Some(group) = self.retained_points.get(&group_key) else {
            return 0;
        };
        let (Some(instances), Some(elevations)) = (&group.instances, &group.elevations) else {
            return 0;
        };
        let count = group.state.len() as u32;
        let mut calls = 0;
        pass.set_pipeline(&self.retained_point_pipeline);
        pass.set_vertex_buffer(0, instances.slice(..));
        pass.set_vertex_buffer(1, elevations.slice(..));
        for (_, offset) in draws.iter().filter(|(key, _)| *key == group_key) {
            pass.set_bind_group(0, self.retained_point_uniforms.bind_group(), &[*offset]);
            pass.draw(0..APPLICATION_CIRCLE_VERTEX_COUNT, 0..count);
            calls += 1;
        }
        calls
    }

    /// Paints fills group-major across tiles (style order spans tiles), then building
    /// outlines and linework. Returns the number of draw calls.
    fn draw_vector_tiles(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        draws: &[(RasterTileKey, u32)],
        frames: &wgpu::BindGroup,
    ) -> u32 {
        if draws.is_empty() {
            return 0;
        }
        let mut calls = 0;
        pass.set_bind_group(1, &self.vector_style_bind_group, &[]);
        pass.set_pipeline(&self.vector_fill_pipeline);
        for group in 0..VECTOR_FILL_PAINT_ORDER.len() {
            for (key, offset) in draws {
                let Some(tile) = self.vector_tiles.get(key) else {
                    continue;
                };
                let range = tile.fill_groups[group].clone();
                let (Some(vertices), Some(indices)) = (&tile.fill_vertices, &tile.fill_indices)
                else {
                    continue;
                };
                if range.is_empty() {
                    continue;
                }
                pass.set_bind_group(0, frames, &[*offset]);
                pass.set_vertex_buffer(0, vertices.slice(..));
                pass.set_index_buffer(indices.slice(..), wgpu::IndexFormat::Uint32);
                pass.draw_indexed(range, 0, 0..1);
                calls += 1;
            }
        }
        pass.set_pipeline(&self.vector_line_pipeline);
        for group in 0..VECTOR_LINE_GROUP_COUNT {
            for (key, offset) in draws {
                let Some(tile) = self.vector_tiles.get(key) else {
                    continue;
                };
                let range = tile.line_groups[group].clone();
                let (Some(vertices), Some(indices)) = (&tile.line_vertices, &tile.line_indices)
                else {
                    continue;
                };
                if range.is_empty() {
                    continue;
                }
                pass.set_bind_group(0, frames, &[*offset]);
                pass.set_vertex_buffer(0, vertices.slice(..));
                pass.set_index_buffer(indices.slice(..), wgpu::IndexFormat::Uint32);
                pass.draw_indexed(range, 0, 0..1);
                calls += 1;
            }
        }
        calls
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

fn create_vertex_buffer(device: &wgpu::Device, size: u64) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("Maps raster placement vertices"),
        size,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

/// Writes `bytes` to an application vertex buffer that grows to hold them.
fn write_growing_vertex_buffer(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    buffer: &mut wgpu::Buffer,
    capacity: &mut u64,
    bytes: &[u8],
) {
    let required = bytes.len() as u64;
    if required > *capacity {
        *capacity = required.next_power_of_two().max(INITIAL_VERTEX_BUFFER_SIZE);
        *buffer = create_application_vertex_buffer(device, *capacity);
    }
    if !bytes.is_empty() {
        queue.write_buffer(buffer, 0, bytes);
    }
}

fn create_application_vertex_buffer(device: &wgpu::Device, size: u64) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("Maps application screen-space vertices"),
        size,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

fn create_application_circle_instance_buffer(device: &wgpu::Device, size: u64) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("Maps application circle instances"),
        size,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

/// Stencil bits: polygon fill parity and polygon stroke coverage. Each pass leaves its
/// bit cleared, so every polygon starts from a zero stencil.
const POLYGON_FILL_STENCIL_BIT: u32 = 1;
const POLYGON_STROKE_STENCIL_BIT: u32 = 2;
/// A retained group and its frame of one world copy.
type RetainedFrame = (u32, LocalFrame);

pub(super) const STENCIL_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Stencil8;

struct PolygonPipelines {
    fill_stencil: wgpu::RenderPipeline,
    fill_cover: wgpu::RenderPipeline,
    stroke: wgpu::RenderPipeline,
    stroke_clear: wgpu::RenderPipeline,
}

fn stencil_state(
    face: wgpu::StencilFaceState,
    read_mask: u32,
    write_mask: u32,
) -> Option<wgpu::DepthStencilState> {
    Some(wgpu::DepthStencilState {
        format: STENCIL_FORMAT,
        depth_write_enabled: None,
        depth_compare: None,
        stencil: wgpu::StencilState {
            front: face,
            back: face,
            read_mask,
            write_mask,
        },
        bias: wgpu::DepthBiasState::default(),
    })
}

/// The render pass carries the polygon stencil, so every pipeline declares it.
pub(super) fn ignored_stencil() -> Option<wgpu::DepthStencilState> {
    stencil_state(wgpu::StencilFaceState::IGNORE, 0, 0)
}

fn create_stencil_view(device: &wgpu::Device, width: u32, height: u32) -> wgpu::TextureView {
    device
        .create_texture(&wgpu::TextureDescriptor {
            label: Some("Maps polygon stencil"),
            size: wgpu::Extent3d {
                width: width.max(1),
                height: height.max(1),
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: STENCIL_FORMAT,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        })
        .create_view(&wgpu::TextureViewDescriptor::default())
}

fn premultiplied_blend_state() -> wgpu::BlendState {
    wgpu::BlendState {
        color: wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::One,
            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
            operation: wgpu::BlendOperation::Add,
        },
        alpha: wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::One,
            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
            operation: wgpu::BlendOperation::Add,
        },
    }
}

fn js_error(context: &str, error: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&format!("{context}: {error}"))
}

/// Executes one retained point group's instance-buffer work decided by
/// [`RetainedPointState`]: a full replacement or in-place writes of changed points.
fn apply_instance_upload(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    instances: &mut Option<wgpu::Buffer>,
    upload: InstanceUpload,
) {
    match upload {
        InstanceUpload::Replace(bytes) => {
            *instances = upload_retained_buffer(
                device,
                queue,
                "Maps retained point instances",
                wgpu::BufferUsages::VERTEX,
                &bytes,
            );
        }
        InstanceUpload::Patch(runs) => {
            if let Some(buffer) = instances {
                for (offset, bytes) in runs {
                    queue.write_buffer(buffer, offset, &bytes);
                }
            }
        }
    }
}
