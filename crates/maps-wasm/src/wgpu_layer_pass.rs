//! What the layers of the map's surface pass share: the frame's view, the pipeline state every
//! layer must match (premultiplied color, the polygon stencil) and the even-odd fill and
//! single-coverage stroke passes that use that stencil (#161).

use crate::retained_frame::LocalFrame;
use crate::retained_points::RetainedView;
use crate::wgpu_geometry::{SurfaceClip, WgpuRasterTilePlacement};

const INITIAL_VERTEX_BUFFER_SIZE: u64 = 4 * 1024;

pub(crate) const STENCIL_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Stencil8;

/// Stencil bits: polygon fill parity and polygon stroke coverage. Each pass leaves its
/// bit cleared, so every polygon starts from a zero stencil.
const POLYGON_FILL_STENCIL_BIT: u32 = 1;
pub(crate) const POLYGON_STROKE_STENCIL_BIT: u32 = 2;

/// The camera of one frame and the surface it is drawn on, in physical pixels.
#[derive(Clone, Copy)]
pub(crate) struct LayerView {
    pub(crate) view_projection: [f32; 16],
    pub(crate) clip: SurfaceClip,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

impl LayerView {
    /// The `surface` uniform of a retained frame: size, pixel ratio and a layer's own `w`.
    pub(crate) fn surface(&self, w: f32) -> [f32; 4] {
        [
            self.width as f32,
            self.height as f32,
            self.clip.pixel_ratio as f32,
            w,
        ]
    }

    /// [`Self::surface`] of lines that extrude on the map plane: `w` is the CSS px per local
    /// unit of `frame`.
    pub(crate) fn line_surface(&self, frame: LocalFrame) -> [f32; 4] {
        self.surface(frame.size as f32)
    }

    /// The camera as seen through this frame's raster placements, for retained groups.
    pub(crate) fn retained(&self, placements: &[WgpuRasterTilePlacement]) -> Option<RetainedView> {
        let pixel_ratio = self.clip.pixel_ratio.max(f64::MIN_POSITIVE);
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
            self.view_projection,
            f64::from(self.width) / pixel_ratio,
            f64::from(self.height) / pixel_ratio,
        )
    }
}

/// A pipeline of the surface pass: triangles in premultiplied color, by default without the
/// stencil.
pub(crate) struct LayerPipeline<'a> {
    label: &'a str,
    layout: &'a wgpu::PipelineLayout,
    shader: &'a wgpu::ShaderModule,
    entry_points: (&'a str, &'a str),
    buffers: &'a [Option<wgpu::VertexBufferLayout<'a>>],
    topology: wgpu::PrimitiveTopology,
    stencil: Option<wgpu::DepthStencilState>,
    write_mask: wgpu::ColorWrites,
}

impl<'a> LayerPipeline<'a> {
    pub(crate) fn new(
        label: &'a str,
        layout: &'a wgpu::PipelineLayout,
        shader: &'a wgpu::ShaderModule,
        (vertex, fragment): (&'a str, &'a str),
        buffers: &'a [Option<wgpu::VertexBufferLayout<'a>>],
    ) -> Self {
        Self {
            label,
            layout,
            shader,
            entry_points: (vertex, fragment),
            buffers,
            topology: wgpu::PrimitiveTopology::TriangleList,
            stencil: ignored_stencil(),
            write_mask: wgpu::ColorWrites::ALL,
        }
    }

    pub(crate) fn topology(mut self, topology: wgpu::PrimitiveTopology) -> Self {
        self.topology = topology;
        self
    }

    fn stencil(
        mut self,
        stencil: Option<wgpu::DepthStencilState>,
        write_mask: wgpu::ColorWrites,
    ) -> Self {
        (self.stencil, self.write_mask) = (stencil, write_mask);
        self
    }

    pub(crate) fn create(
        self,
        device: &wgpu::Device,
        format: wgpu::TextureFormat,
    ) -> wgpu::RenderPipeline {
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(self.label),
            layout: Some(self.layout),
            vertex: wgpu::VertexState {
                module: self.shader,
                entry_point: Some(self.entry_points.0),
                compilation_options: Default::default(),
                buffers: self.buffers,
            },
            primitive: wgpu::PrimitiveState {
                topology: self.topology,
                ..Default::default()
            },
            depth_stencil: self.stencil,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: self.shader,
                entry_point: Some(self.entry_points.1),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: self.write_mask,
                })],
            }),
            multiview_mask: None,
            cache: None,
        })
    }
}

/// Even-odd fill (stencil fan, then cover) and a single-coverage stroke whose stencil is
/// cleared by redrawing its triangles without color.
pub(crate) struct PolygonPipelines {
    pub(crate) fill_stencil: wgpu::RenderPipeline,
    pub(crate) fill_cover: wgpu::RenderPipeline,
    pub(crate) stroke: wgpu::RenderPipeline,
    pub(crate) stroke_clear: wgpu::RenderPipeline,
}

/// Which vertices a polygon pass reads.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PolygonPart {
    Fill,
    Stroke,
}

impl PolygonPipelines {
    /// Builds the passes in field order from `labels` and the program `pipeline` gives a part.
    pub(crate) fn new<'a>(
        device: &wgpu::Device,
        format: wgpu::TextureFormat,
        [fill_stencil, fill_cover, stroke, stroke_clear]: [&'a str; 4],
        pipeline: impl Fn(&'a str, PolygonPart) -> LayerPipeline<'a>,
    ) -> Self {
        use wgpu::{CompareFunction::Always, StencilOperation};
        let without_color = wgpu::ColorWrites::empty();
        Self {
            fill_stencil: pipeline(fill_stencil, PolygonPart::Fill)
                .stencil(
                    stencil_state(
                        stencil_face(Always, StencilOperation::Invert),
                        0,
                        POLYGON_FILL_STENCIL_BIT,
                    ),
                    without_color,
                )
                .create(device, format),
            fill_cover: pipeline(fill_cover, PolygonPart::Fill)
                .stencil(cover_stencil(), wgpu::ColorWrites::ALL)
                .create(device, format),
            stroke: pipeline(stroke, PolygonPart::Stroke)
                .stencil(
                    stencil_state(
                        stencil_face(wgpu::CompareFunction::NotEqual, StencilOperation::Replace),
                        POLYGON_STROKE_STENCIL_BIT,
                        POLYGON_STROKE_STENCIL_BIT,
                    ),
                    wgpu::ColorWrites::ALL,
                )
                .create(device, format),
            stroke_clear: pipeline(stroke_clear, PolygonPart::Stroke)
                .stencil(
                    stencil_state(
                        stencil_face(Always, StencilOperation::Zero),
                        0,
                        POLYGON_STROKE_STENCIL_BIT,
                    ),
                    without_color,
                )
                .create(device, format),
        }
    }
}

/// The render pass carries the polygon stencil, so every pipeline declares it.
pub(crate) fn ignored_stencil() -> Option<wgpu::DepthStencilState> {
    stencil_state(wgpu::StencilFaceState::IGNORE, 0, 0)
}

/// Paints where the even-odd fan left the fill bit set, and clears it.
pub(crate) fn cover_stencil() -> Option<wgpu::DepthStencilState> {
    stencil_state(
        stencil_face(
            wgpu::CompareFunction::NotEqual,
            wgpu::StencilOperation::Zero,
        ),
        POLYGON_FILL_STENCIL_BIT,
        POLYGON_FILL_STENCIL_BIT,
    )
}

fn stencil_face(
    compare: wgpu::CompareFunction,
    pass_op: wgpu::StencilOperation,
) -> wgpu::StencilFaceState {
    wgpu::StencilFaceState {
        compare,
        fail_op: wgpu::StencilOperation::Keep,
        depth_fail_op: wgpu::StencilOperation::Keep,
        pass_op,
    }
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

pub(crate) fn create_stencil_view(
    device: &wgpu::Device,
    width: u32,
    height: u32,
) -> wgpu::TextureView {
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

/// Vertices rewritten every frame, in a buffer that grows to hold them.
pub(crate) struct FrameVertexBuffer {
    label: &'static str,
    buffer: wgpu::Buffer,
}

impl FrameVertexBuffer {
    pub(crate) fn new(device: &wgpu::Device, label: &'static str) -> Self {
        Self {
            label,
            buffer: Self::create(device, label, INITIAL_VERTEX_BUFFER_SIZE),
        }
    }

    pub(crate) fn write(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let required = bytes.len() as u64;
        if required > self.buffer.size() {
            self.buffer = Self::create(device, self.label, required.next_power_of_two());
        }
        queue.write_buffer(&self.buffer, 0, bytes);
    }

    pub(crate) fn slice(&self) -> wgpu::BufferSlice<'_> {
        self.buffer.slice(..)
    }

    fn create(device: &wgpu::Device, label: &str, size: u64) -> wgpu::Buffer {
        device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        })
    }
}
