//! Projected application geometry: circles, triangles, polygons and patterns that
//! `wgpu_geometry` places in clip space every frame. Geometry retained on the GPU across
//! camera frames has its own owners (`wgpu_retained_points`, `wgpu_retained_polygons`).

use maps_core::symbol::ImageStore;

use crate::retained_frame::LocalFrame;
use crate::wgpu_geometry::{
    APPLICATION_CIRCLE_INSTANCE_SIZE, APPLICATION_VERTEX_SIZE, ApplicationDraw,
    ApplicationGeometry, ApplicationPatterns, CIRCLE_VERTEX_COUNT, GeoJsonTileGrid,
    GroundPerspective, LinePatternMeshCache, POLYGON_COVER_VERTEX_COUNT, PolygonDraw,
    WgpuApplicationFrame, WgpuRasterTilePlacement, prepare_application_geometry,
};
use crate::wgpu_layer_pass::{
    FrameVertexBuffer, LayerPipeline, LayerView, POLYGON_STROKE_STENCIL_BIT, PolygonPipelines,
};
use crate::wgpu_patterns::PatternGpu;
use crate::wgpu_retained::FrameUniforms;

const SHADER: &str = include_str!("shaders/application.wgsl");
const CIRCLE_SHADER: &str = include_str!("shaders/application_circle.wgsl");
const VERTEX_LABEL: &str = "Maps application screen-space vertices";

pub(crate) struct ApplicationGpu {
    pipeline: wgpu::RenderPipeline,
    polygon_pipelines: PolygonPipelines,
    /// MapLibre's fill outline blends over the fill without a coverage stencil (#331).
    outline_pipeline: wgpu::RenderPipeline,
    vertices: FrameVertexBuffer,
    /// Patterned fills (#350), `application.wgsl`'s pattern programs.
    pattern_vertices: FrameVertexBuffer,
    /// `line-pattern` strips (#350), on the flat plane.
    line_pattern_vertices: FrameVertexBuffer,
    line_pattern_meshes: LinePatternMeshCache,
    /// The flat plane -> clip matrix those strips and covers read (#350).
    pattern_uniforms: FrameUniforms,
    /// Instanced circles, of tileset circle layers too.
    pub(crate) circle_pipeline: wgpu::RenderPipeline,
    circle_instances: FrameVertexBuffer,
}

/// One frame's geometry on the GPU.
#[derive(Default)]
pub(crate) struct ApplicationDraws {
    /// Every layer of the frame in painter order, the retained groups and rasters included.
    pub(crate) draws: Vec<ApplicationDraw>,
    /// Circle instances and triangle vertices written to GPU buffers.
    pub(crate) upload_bytes: u64,
    pattern_offset: Option<u32>,
}

impl ApplicationDraws {
    /// The retained point groups the frame draws, in painter order.
    pub(crate) fn retained_points(&self) -> Vec<u32> {
        self.draws
            .iter()
            .filter_map(|draw| match *draw {
                ApplicationDraw::RetainedPoints { group } => Some(group),
                _ => None,
            })
            .collect()
    }

    /// The retained shape groups the frame draws, in painter order.
    pub(crate) fn retained_polygons(&self) -> Vec<u32> {
        self.draws
            .iter()
            .filter_map(|draw| match *draw {
                ApplicationDraw::RetainedPolygons { group } => Some(group),
                _ => None,
            })
            .collect()
    }
}

impl ApplicationGpu {
    pub(crate) fn new(device: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("Maps application pipeline layout"),
            bind_group_layouts: &[],
            immediate_size: 0,
        });
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps application screen-space shader"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let buffers = [Some(wgpu::VertexBufferLayout {
            array_stride: APPLICATION_VERTEX_SIZE,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x4, 2 => Float32x3],
        })];
        let pipeline = |label, fragment| {
            LayerPipeline::new(label, &layout, &shader, ("vs_main", fragment), &buffers)
        };
        let circle_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("Maps application instanced circle shader"),
            source: wgpu::ShaderSource::Wgsl(CIRCLE_SHADER.into()),
        });
        let circle_buffers = [Some(wgpu::VertexBufferLayout {
            array_stride: APPLICATION_CIRCLE_INSTANCE_SIZE,
            step_mode: wgpu::VertexStepMode::Instance,
            attributes: &wgpu::vertex_attr_array![
                0 => Float32x2, 1 => Float32x2, 2 => Float32, 3 => Float32, 4 => Float32x4,
                5 => Float32x4
            ],
        })];
        Self {
            pipeline: pipeline("Maps application geometry pipeline", "fs_main")
                .create(device, format),
            outline_pipeline: pipeline(
                "Maps polygon fill-antialias outline pipeline",
                "fs_outline",
            )
            .create(device, format),
            polygon_pipelines: PolygonPipelines::new(
                device,
                format,
                [
                    "Maps polygon even-odd stencil pipeline",
                    "Maps polygon fill cover pipeline",
                    "Maps polygon single-coverage stroke pipeline",
                    "Maps polygon stroke stencil clear pipeline",
                ],
                |label, _| pipeline(label, "fs_main"),
            ),
            vertices: FrameVertexBuffer::new(device, VERTEX_LABEL),
            pattern_vertices: FrameVertexBuffer::new(device, VERTEX_LABEL),
            line_pattern_vertices: FrameVertexBuffer::new(device, VERTEX_LABEL),
            line_pattern_meshes: LinePatternMeshCache::default(),
            pattern_uniforms: FrameUniforms::new(device, "Maps application pattern frame layout"),
            circle_pipeline: LayerPipeline::new(
                "Maps application instanced circle pipeline",
                &layout,
                &circle_shader,
                ("vs_main", "fs_main"),
                &circle_buffers,
            )
            .create(device, format),
            circle_instances: FrameVertexBuffer::new(device, "Maps application circle instances"),
        }
    }

    /// Places `frame` for the camera and uploads it.
    pub(crate) fn prepare(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        view: &LayerView,
        placements: &[WgpuRasterTilePlacement],
        frame: WgpuApplicationFrame,
        images: &mut ImageStore,
    ) -> Result<ApplicationDraws, &'static str> {
        let geometry = self.place(view, placements, frame, images)?;
        // The flat plane (CSS px, +y south) is `LocalFrame` of unit size at the local origin.
        let pattern_offset = (!geometry.pattern_vertices.is_empty()
            || !geometry.line_pattern_vertices.is_empty())
        .then(|| {
            let plane = LocalFrame {
                west: 0.0,
                north: 0.0,
                size: 1.0,
            };
            self.pattern_uniforms
                .write(
                    device,
                    queue,
                    [((), plane)],
                    view.view_projection,
                    |frame| view.line_surface(frame),
                )
                .first()
                .map(|&(_, offset)| offset)
        })
        .flatten();
        let mut upload_bytes = 0;
        for (buffer, bytes) in [
            (&mut self.pattern_vertices, &geometry.pattern_vertices),
            (
                &mut self.line_pattern_vertices,
                &geometry.line_pattern_vertices,
            ),
            (&mut self.vertices, &geometry.triangle_vertices),
            (&mut self.circle_instances, &geometry.circle_instances),
        ] {
            buffer.write(device, queue, bytes);
            upload_bytes += bytes.len() as u64;
        }
        Ok(ApplicationDraws {
            draws: geometry.draws,
            upload_bytes,
            pattern_offset,
        })
    }

    fn place(
        &mut self,
        view: &LayerView,
        placements: &[WgpuRasterTilePlacement],
        mut frame: WgpuApplicationFrame,
        images: &mut ImageStore,
    ) -> Result<ApplicationGeometry, &'static str> {
        let geojson_tiles = placements.iter().find_map(GeoJsonTileGrid::from_placement);
        let ground = GroundPerspective::new(view.view_projection, frame.width, frame.height)
            .map(|ground| ground.with_geojson_tiles(geojson_tiles));
        if let Some(ground) = &ground {
            frame.place_on_ground(ground)?;
        }
        // Patterns of the projected path (#350) request their images like the retained
        // path's, and draw once the sprite has them.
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
            images.request_pattern(image);
            patterned = true;
        }
        let plane = GroundPerspective::plane(view.view_projection, frame.width, frame.height);
        let patterns = match (patterned, plane, geojson_tiles) {
            (true, Some(plane), Some(grid)) => Some(ApplicationPatterns {
                atlas: images.atlas(),
                meshes: &self.line_pattern_meshes,
                plane,
                grid,
            }),
            _ => None,
        };
        let geometry =
            prepare_application_geometry(&frame, view.clip.pixel_ratio, ground, patterns.as_ref());
        self.line_pattern_meshes.end_frame();
        geometry
    }

    /// Draws one projected layer of `prepared`; other layers draw nothing here. Returns the
    /// draw calls.
    pub(crate) fn draw(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        draw: ApplicationDraw,
        prepared: &ApplicationDraws,
        patterns: &PatternGpu,
    ) -> u32 {
        match draw {
            ApplicationDraw::Circles {
                first_instance,
                instance_count,
            } => {
                pass.set_pipeline(&self.circle_pipeline);
                pass.set_vertex_buffer(0, self.circle_instances.slice());
                pass.draw(
                    0..CIRCLE_VERTEX_COUNT,
                    first_instance..first_instance + instance_count,
                );
                1
            }
            ApplicationDraw::Triangles {
                first_vertex,
                vertex_count,
            } => {
                pass.set_pipeline(&self.pipeline);
                pass.set_vertex_buffer(0, self.vertices.slice());
                pass.draw(first_vertex..first_vertex + vertex_count, 0..1);
                1
            }
            ApplicationDraw::LinePattern {
                first_vertex,
                vertex_count,
            } => {
                // MapLibre's `line_pattern` program over the image atlas (#350).
                let Some(offset) = prepared.pattern_offset else {
                    return 0;
                };
                pass.set_bind_group(0, self.pattern_uniforms.bind_group(), &[offset]);
                pass.set_bind_group(1, &patterns.bind_group, &[]);
                pass.set_vertex_buffer(0, self.line_pattern_vertices.slice());
                pass.set_pipeline(&patterns.line);
                pass.draw(first_vertex..first_vertex + vertex_count, 0..1);
                1
            }
            ApplicationDraw::Polygon(polygon) => {
                self.draw_polygon(pass, polygon, prepared.pattern_offset, patterns)
            }
            ApplicationDraw::Raster { .. }
            | ApplicationDraw::RetainedPoints { .. }
            | ApplicationDraw::RetainedPolygons { .. } => 0,
        }
    }

    /// Even-odd fill (stencil fan, then cover), then a single-coverage stroke whose
    /// stencil is cleared by redrawing its triangles without color.
    fn draw_polygon(
        &self,
        pass: &mut wgpu::RenderPass<'_>,
        polygon: PolygonDraw,
        pattern_offset: Option<u32>,
        patterns: &PatternGpu,
    ) -> u32 {
        let pipelines = &self.polygon_pipelines;
        let mut draw_calls = 0;
        pass.set_vertex_buffer(0, self.vertices.slice());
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
                    pass.set_bind_group(0, self.pattern_uniforms.bind_group(), &[offset]);
                    pass.set_bind_group(1, &patterns.bind_group, &[]);
                    pass.set_vertex_buffer(0, self.pattern_vertices.slice());
                    pass.set_pipeline(&patterns.application_cover);
                    pass.draw(
                        pattern.cover_first..pattern.cover_first + POLYGON_COVER_VERTEX_COUNT,
                        0..1,
                    );
                    draw_calls += 1;
                    if pattern.outline_count > 0 {
                        pass.set_pipeline(&patterns.application_outline);
                        pass.draw(
                            pattern.outline_first..pattern.outline_first + pattern.outline_count,
                            0..1,
                        );
                        draw_calls += 1;
                    }
                    pass.set_vertex_buffer(0, self.vertices.slice());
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
            pass.set_pipeline(&self.outline_pipeline);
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
}
