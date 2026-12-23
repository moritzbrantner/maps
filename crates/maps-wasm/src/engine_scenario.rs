use maps_core::{
    BoundedFlatRasterRuntime as CoreBoundedFlatRasterRuntime, EngineImplementationIdentity,
    FlatRasterRuntime as CoreFlatRasterRuntime, FlatRasterRuntimeLimits, GroundRelief,
    MapBounds as CoreMapBounds, MapCamera, RasterFramePlan, RasterSourceSpec, ScreenCoordinate,
    TileId, ViewportSize, execute_engine_scenario, geographic_line_pieces,
};
use serde::Deserialize;
use wasm_bindgen::prelude::*;

use crate::{encode_json_compatible, to_js_error};

/// Executes a canonical Maps engine scenario through the same Rust semantics
/// used by native consumers and returns the normalized observation envelope.
#[wasm_bindgen(js_name = executeEngineScenario)]
pub fn execute_engine_scenario_for_js(scenario_json: &str) -> Result<JsValue, JsValue> {
    let observation =
        execute_engine_scenario(scenario_json, EngineImplementationIdentity::maps_rust())
            .map_err(to_js_error)?;

    encode_json_compatible(&observation)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WasmFlatRasterRuntimeConfig {
    center: [f64; 2],
    zoom: f64,
    #[serde(default)]
    bearing: f64,
    #[serde(default)]
    pitch: f64,
    width: f64,
    height: f64,
    source: WasmRasterSourceSpec,
    #[serde(default)]
    limits: Option<WasmFlatRasterRuntimeLimits>,
    #[serde(default)]
    max_bounds: Option<[f64; 4]>,
    /// Presentation-only render-surface margin (CSS px per side).
    #[serde(default)]
    render_margin: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WasmRasterSourceSpec {
    min_zoom: u8,
    max_zoom: u8,
    tile_size: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WasmFlatRasterRuntimeLimits {
    max_visible_tiles: usize,
    cache_capacity: usize,
    load_concurrency: usize,
}

/// Packed flat-raster frame transport shared with `src/flat-runtime-wasm.ts`.
///
/// One `Float64Array` per frame replaces per-field object serialization across
/// the WASM boundary. Layout (all values `f64`):
///
/// - header, [`PACKED_FRAME_HEADER_LENGTH`] values: camera longitude, latitude,
///   zoom, bearing, pitch, width, height; 16 view-projection elements; visible
///   bounds west, south, east, north, crosses-antimeridian (0/1), spans-full-world
///   (0/1); placement, request, cancellation and eviction counts; surface margin;
///   overscan (0/1); raster alignment x, y (local CSS px); sky band present (0/1),
///   horizon y and blend height (CSS px), premultiplied sky and horizon RGBA;
///   constant background present (0/1), premultiplied background RGBA; fog present (0/1),
///   its center y and far y (CSS px), ground blend, horizon blend, opacity, premultiplied fog
///   and horizon RGBA;
/// - placements, [`PACKED_PLACEMENT_STRIDE`] values each: z, x, y, world copy,
///   local west, local north, local size, screen x, screen y, screen width,
///   screen height, visible (0/1);
/// - requests, cancellations and evictions, [`PACKED_TILE_STRIDE`] values each: z, x, y.
pub const PACKED_FRAME_HEADER_LENGTH: usize = 67;
pub const PACKED_PLACEMENT_STRIDE: usize = 12;
pub const PACKED_TILE_STRIDE: usize = 3;

fn pack_frame_plan(camera: MapCamera, plan: &RasterFramePlan) -> Vec<f64> {
    let tile_count = plan.requests.len() + plan.cancellations.len() + plan.evictions.len();
    let mut packed = Vec::with_capacity(
        PACKED_FRAME_HEADER_LENGTH
            + plan.placements.len() * PACKED_PLACEMENT_STRIDE
            + tile_count * PACKED_TILE_STRIDE,
    );
    packed.extend_from_slice(&[
        camera.longitude,
        camera.latitude,
        camera.zoom,
        camera.bearing,
        camera.pitch,
        camera.viewport.width,
        camera.viewport.height,
    ]);
    packed.extend(
        plan.render_camera
            .view_projection
            .iter()
            .map(|&value| f64::from(value)),
    );
    let bounds = plan.visible_bounds;
    packed.extend_from_slice(&[
        bounds.west,
        bounds.south,
        bounds.east,
        bounds.north,
        f64::from(u8::from(bounds.crosses_antimeridian)),
        f64::from(u8::from(bounds.spans_full_world)),
        plan.placements.len() as f64,
        plan.requests.len() as f64,
        plan.cancellations.len() as f64,
        plan.evictions.len() as f64,
        plan.surface_margin,
        f64::from(u8::from(plan.overscan)),
        plan.render_camera.raster_alignment[0],
        plan.render_camera.raster_alignment[1],
    ]);
    let band = plan.sky;
    packed.push(f64::from(u8::from(band.is_some())));
    packed.push(band.map_or(0.0, |sky| sky.horizon_y));
    packed.push(band.map_or(0.0, |sky| sky.horizon_blend));
    for channel in 0..4 {
        packed.push(band.map_or(0.0, |sky| f64::from(sky.sky_color[channel])));
    }
    for channel in 0..4 {
        packed.push(band.map_or(0.0, |sky| f64::from(sky.horizon_color[channel])));
    }
    packed.push(f64::from(u8::from(plan.background.is_some())));
    for channel in 0..4 {
        packed.push(
            plan.background
                .map_or(0.0, |color| f64::from(color[channel])),
        );
    }
    packed.push(f64::from(u8::from(plan.fog.is_some())));
    packed.extend(plan.fog.map_or([0.0; 13], |fog| {
        let [r, g, b, a] = fog.fog_color.map(f64::from);
        let [horizon_r, horizon_g, horizon_b, horizon_a] = fog.horizon_color.map(f64::from);
        [
            fog.center_y,
            fog.far_y,
            fog.ground_blend,
            fog.horizon_blend,
            fog.opacity,
            r,
            g,
            b,
            a,
            horizon_r,
            horizon_g,
            horizon_b,
            horizon_a,
        ]
    }));
    for placement in &plan.placements {
        packed.extend_from_slice(&[
            f64::from(placement.tile.z),
            f64::from(placement.tile.x),
            f64::from(placement.tile.y),
            f64::from(placement.world_copy),
            placement.local_west,
            placement.local_north,
            placement.local_size,
            placement.screen_x,
            placement.screen_y,
            placement.screen_width,
            placement.screen_height,
            f64::from(u8::from(placement.visible)),
        ]);
    }
    for tile in plan
        .requests
        .iter()
        .chain(&plan.cancellations)
        .chain(&plan.evictions)
    {
        packed.extend_from_slice(&[f64::from(tile.z), f64::from(tile.x), f64::from(tile.y)]);
    }
    packed
}

/// Stateful WASM transport over the Maps-owned flat raster runtime.
///
/// The browser host supplies input/network/pixel services. Camera, geographic
/// constraints, tile cover, request scheduling, cancellation and cache policy
/// remain Rust-owned.
#[wasm_bindgen]
pub struct MapsFlatRasterRuntime {
    inner: CoreBoundedFlatRasterRuntime,
}

#[wasm_bindgen]
impl MapsFlatRasterRuntime {
    #[wasm_bindgen(constructor)]
    pub fn new(config: JsValue) -> Result<MapsFlatRasterRuntime, JsValue> {
        let config = serde_wasm_bindgen::from_value::<WasmFlatRasterRuntimeConfig>(config)
            .map_err(to_js_error)?;
        let viewport = ViewportSize::new(config.width, config.height)
            .ok_or_else(|| JsValue::from_str("invalid flat raster viewport"))?;
        let camera = MapCamera::new(
            config.center[0],
            config.center[1],
            config.zoom,
            config.bearing,
            config.pitch,
            viewport,
        )
        .ok_or_else(|| JsValue::from_str("invalid flat raster camera"))?;
        let source = RasterSourceSpec::new(
            config.source.min_zoom,
            config.source.max_zoom,
            config.source.tile_size,
        )
        .ok_or_else(|| JsValue::from_str("invalid flat raster source"))?;
        let limits = match config.limits {
            Some(limits) => FlatRasterRuntimeLimits::new(
                limits.max_visible_tiles,
                limits.cache_capacity,
                limits.load_concurrency,
            )
            .ok_or_else(|| JsValue::from_str("invalid flat raster runtime limits"))?,
            None => FlatRasterRuntimeLimits::default(),
        };
        let runtime = CoreFlatRasterRuntime::new(camera, source, limits).map_err(to_js_error)?;
        let max_bounds = config.max_bounds.map(normalize_max_bounds).transpose()?;
        let mut inner =
            CoreBoundedFlatRasterRuntime::new(runtime, max_bounds).map_err(to_js_error)?;
        inner
            .set_render_margin(config.render_margin)
            .map_err(to_js_error)?;

        Ok(Self { inner })
    }

    #[wasm_bindgen(js_name = activateTileset)]
    pub fn activate_tileset(&mut self, descriptor: JsValue) -> Result<String, JsValue> {
        let source: maps_core::MapsTileset =
            serde_wasm_bindgen::from_value(descriptor).map_err(to_js_error)?;
        let identity = source.identity();
        self.inner.activate_tileset(source).map_err(to_js_error)?;
        Ok(identity)
    }

    #[wasm_bindgen(js_name = takeSourceEvictions)]
    pub fn take_source_evictions(&mut self) -> Result<JsValue, JsValue> {
        let evictions = self
            .inner
            .take_source_evictions()
            .into_iter()
            .map(|(source, tile)| (source, tile.z, tile.x, tile.y))
            .collect::<Vec<_>>();
        encode_json_compatible(&evictions)
    }

    #[wasm_bindgen(js_name = markSourceLoaded)]
    pub fn mark_source_loaded(
        &mut self,
        source: &str,
        z: u8,
        x: u32,
        y: u32,
    ) -> Result<(), JsValue> {
        if self.inner.source_identity().as_deref() == Some(source) {
            self.mark_loaded(z, x, y)?;
        }
        Ok(())
    }

    #[wasm_bindgen(js_name = setViewState)]
    pub fn set_view_state(
        &mut self,
        longitude: f64,
        latitude: f64,
        zoom: f64,
        bearing: f64,
        pitch: f64,
    ) -> Result<(), JsValue> {
        self.inner
            .set_camera_state(longitude, latitude, zoom, bearing, pitch)
            .map_err(to_js_error)
    }

    /// Starts an animated `flyTo` (#433) from the presented camera on MapLibre's trajectory.
    /// `duration_ms` overrides the speed-derived duration. Returns the duration; `0` jumped.
    /// Any other camera command supersedes the flight.
    #[wasm_bindgen(js_name = flyTo)]
    #[allow(clippy::too_many_arguments)]
    pub fn fly_to(
        &mut self,
        longitude: f64,
        latitude: f64,
        zoom: f64,
        bearing: f64,
        pitch: f64,
        duration_ms: Option<f64>,
        min_zoom: f64,
        max_zoom: f64,
    ) -> Result<f64, JsValue> {
        self.inner
            .fly_to(
                maps_core::CameraPose {
                    longitude,
                    latitude,
                    zoom,
                    bearing,
                    pitch,
                },
                duration_ms,
                min_zoom,
                max_zoom,
            )
            .map_err(to_js_error)
    }

    /// Presents the in-flight `flyTo` at `elapsed_ms` since it started; whether it continues.
    #[wasm_bindgen(js_name = advanceFlight)]
    pub fn advance_flight(&mut self, elapsed_ms: f64) -> Result<bool, JsValue> {
        self.inner.advance_flight(elapsed_ms).map_err(to_js_error)
    }

    #[wasm_bindgen(js_name = cancelFlight)]
    pub fn cancel_flight(&mut self) {
        self.inner.cancel_flight();
    }

    #[wasm_bindgen(js_name = isFlying)]
    pub fn is_flying(&self) -> bool {
        self.inner.is_flying()
    }

    pub fn resize(&mut self, width: f64, height: f64) -> Result<(), JsValue> {
        self.inner.resize(width, height).map_err(to_js_error)
    }

    #[wasm_bindgen(js_name = panBy)]
    pub fn pan_by(&mut self, delta_x: f64, delta_y: f64) -> Result<(), JsValue> {
        self.inner
            .pan_by_pixels(delta_x, delta_y)
            .map_err(to_js_error)
    }

    #[wasm_bindgen(js_name = panBetween)]
    pub fn pan_between(
        &mut self,
        previous_x: f64,
        previous_y: f64,
        current_x: f64,
        current_y: f64,
    ) -> Result<(), JsValue> {
        self.inner
            .pan_between_screen_points(
                ScreenCoordinate {
                    x: previous_x,
                    y: previous_y,
                },
                ScreenCoordinate {
                    x: current_x,
                    y: current_y,
                },
            )
            .map_err(to_js_error)
    }

    /// Current (constrained) camera zoom, without planning a frame.
    pub fn zoom(&self) -> f64 {
        self.inner.camera().zoom
    }

    #[wasm_bindgen(js_name = zoomAbout)]
    pub fn zoom_about(
        &mut self,
        delta_zoom: f64,
        screen_x: f64,
        screen_y: f64,
        min_zoom: f64,
        max_zoom: f64,
    ) -> Result<(), JsValue> {
        self.inner
            .zoom_about(
                delta_zoom,
                ScreenCoordinate {
                    x: screen_x,
                    y: screen_y,
                },
                min_zoom,
                max_zoom,
            )
            .map_err(to_js_error)
    }

    #[wasm_bindgen(js_name = rotateAbout)]
    pub fn rotate_about(
        &mut self,
        delta_bearing: f64,
        screen_x: f64,
        screen_y: f64,
    ) -> Result<(), JsValue> {
        self.inner
            .rotate_about(
                delta_bearing,
                ScreenCoordinate {
                    x: screen_x,
                    y: screen_y,
                },
            )
            .map_err(to_js_error)
    }

    #[wasm_bindgen(js_name = fitBounds)]
    pub fn fit_bounds(
        &mut self,
        west: f64,
        south: f64,
        east: f64,
        north: f64,
        padding: f64,
        max_zoom: f64,
    ) -> Result<(), JsValue> {
        self.inner
            .fit_bounds(west, south, east, north, padding, max_zoom)
            .map_err(to_js_error)
    }

    #[wasm_bindgen(js_name = markLoaded)]
    pub fn mark_loaded(&mut self, z: u8, x: u32, y: u32) -> Result<(), JsValue> {
        let tile = TileId::new(z, x, y)
            .ok_or_else(|| JsValue::from_str("invalid loaded raster tile id"))?;
        self.inner.mark_loaded(tile);
        Ok(())
    }

    #[wasm_bindgen(js_name = markFailed)]
    pub fn mark_failed(&mut self, z: u8, x: u32, y: u32) -> Result<(), JsValue> {
        let tile = TileId::new(z, x, y)
            .ok_or_else(|| JsValue::from_str("invalid failed raster tile id"))?;
        self.inner.mark_failed(tile);
        Ok(())
    }

    pub fn project(&self, longitude: f64, latitude: f64) -> Result<JsValue, JsValue> {
        let screen = self
            .inner
            .project_screen(longitude, latitude)
            .map_err(to_js_error)?;
        encode_json_compatible(&[screen.x, screen.y])
    }

    #[wasm_bindgen(js_name = projectPacked)]
    pub fn project_packed(&self, coordinates: &[f64]) -> Result<Vec<f64>, JsValue> {
        let (coordinate_pairs, remainder) = coordinates.as_chunks::<2>();
        if !remainder.is_empty() {
            return Err(JsValue::from_str(
                "packed projection coordinates must contain longitude/latitude pairs",
            ));
        }

        let mut projected = Vec::with_capacity(coordinates.len());
        for screen in self.inner.project_screen_batch(coordinate_pairs) {
            match screen {
                Some(screen) => {
                    projected.push(screen.x);
                    projected.push(screen.y);
                }
                None => {
                    // Preserve scalar-project fail-closed behavior per coordinate
                    // without turning one invalid point into a failed whole batch.
                    projected.push(f64::NAN);
                    projected.push(f64::NAN);
                }
            }
        }
        Ok(projected)
    }

    pub fn unproject(&self, screen_x: f64, screen_y: f64) -> Result<JsValue, JsValue> {
        let coordinate = self
            .inner
            .unproject_screen(ScreenCoordinate {
                x: screen_x,
                y: screen_y,
            })
            .map_err(to_js_error)?;
        encode_json_compatible(&[coordinate.longitude, coordinate.latitude])
    }

    /// The pieces MapLibre draws a patterned GeoJSON line in (`maps_core::geographic_line_pieces`)
    /// for the Canvas fallback (#470), packed per piece: tile west, south, east, north, the
    /// point count, then longitude, latitude and distance of every point.
    #[wasm_bindgen(js_name = linePieces)]
    pub fn line_pieces(&self, coordinates: &[f64], tile_zoom: u8) -> Result<Vec<f64>, JsValue> {
        let (pairs, remainder) = coordinates.as_chunks::<2>();
        if !remainder.is_empty() {
            return Err(JsValue::from_str(
                "packed line coordinates must contain longitude/latitude pairs",
            ));
        }
        let pieces = geographic_line_pieces(pairs, tile_zoom)
            .ok_or_else(|| JsValue::from_str("line coordinates must be finite"))?;
        let mut packed = Vec::new();
        for piece in pieces {
            packed.extend(piece.bounds);
            packed.push(piece.points.len() as f64);
            packed.extend(piece.points.into_iter().flatten());
        }
        Ok(packed)
    }

    /// The local screen-to-map-plane scale `[a, b, c, d]` at a screen point under pitch, for
    /// picking line widths on the map plane (#386); `undefined` without pitch or past the horizon.
    #[wasm_bindgen(js_name = mapPlaneScale)]
    pub fn map_plane_scale(
        &self,
        screen_x: f64,
        screen_y: f64,
    ) -> Result<Option<Vec<f64>>, JsValue> {
        let scale = self
            .inner
            .map_plane_scale(ScreenCoordinate {
                x: screen_x,
                y: screen_y,
            })
            .map_err(to_js_error)?;
        Ok(scale.map(Vec::from))
    }

    /// The style's `sky`; an empty string or a style without one is no sky.
    #[wasm_bindgen(js_name = setSkyStyle)]
    pub fn set_sky_style(&mut self, style: &str) -> Result<(), JsValue> {
        self.inner
            .set_sky_style(style)
            .map_err(|error| JsValue::from_str(&error))
    }

    /// How far (m) the point a gesture grabbed on 3D terrain lies above the camera center: pans,
    /// zooms and rotations hold the plane at that height. 0 is the map plane.
    #[wasm_bindgen(js_name = setAnchorHeight)]
    pub fn set_anchor_height(&mut self, meters: f64) {
        self.inner.set_anchor_height(meters);
    }

    /// How far 3D terrain falls and rises around the camera center, as `[min, max]` in meters;
    /// empty for flat ground.
    #[wasm_bindgen(js_name = setGroundRelief)]
    pub fn set_ground_relief(&mut self, range: &[f64]) {
        self.inner.set_ground_relief(match *range {
            [min, max] => Some(GroundRelief { min, max }),
            _ => None,
        });
    }

    /// The constant `background-color` as JSON; an empty string is the surface default.
    #[wasm_bindgen(js_name = setBackgroundStyle)]
    pub fn set_background_style(&mut self, style: &str) -> Result<(), JsValue> {
        self.inner
            .set_background_style(style)
            .map_err(|error| JsValue::from_str(&error))
    }

    /// Advances scheduling and returns the packed frame (see [`pack_frame_plan`]).
    #[wasm_bindgen(js_name = framePacked)]
    pub fn frame_packed(&mut self) -> Result<Vec<f64>, JsValue> {
        let plan = self.inner.frame_plan().map_err(to_js_error)?;
        Ok(pack_frame_plan(self.inner.camera(), &plan))
    }
}

fn normalize_max_bounds(values: [f64; 4]) -> Result<CoreMapBounds, JsValue> {
    if values.iter().any(|value| !value.is_finite()) {
        return Err(JsValue::from_str("invalid flat raster max bounds"));
    }

    let west = values[0].min(values[2]);
    let east = values[0].max(values[2]);
    let south = values[1].min(values[3]).clamp(-90.0, 90.0);
    let north = values[1].max(values[3]).clamp(-90.0, 90.0);

    CoreMapBounds::new([west, south, east, north])
        .ok_or_else(|| JsValue::from_str("invalid flat raster max bounds"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_frame_carries_the_authoritative_plan_without_loss() {
        let viewport = ViewportSize::new(800.0, 600.0).unwrap();
        let camera = MapCamera::new(179.9, 52.5, 3.25, 30.0, 0.0, viewport).unwrap();
        let mut runtime = CoreFlatRasterRuntime::new(
            camera,
            RasterSourceSpec::new(0, 19, 256).unwrap(),
            FlatRasterRuntimeLimits::default(),
        )
        .unwrap();
        runtime.set_render_margin(96.0).unwrap();
        let plan = runtime.frame_plan().unwrap();
        assert!(plan.overscan);
        assert!(plan.placements.iter().any(|placement| !placement.visible));
        assert!(!plan.placements.is_empty());
        assert!(!plan.requests.is_empty());
        let packed = pack_frame_plan(runtime.camera(), &plan);

        assert_eq!(&packed[..7], &[179.9, 52.5, 3.25, 30.0, 0.0, 800.0, 600.0]);
        for (index, value) in plan.render_camera.view_projection.iter().enumerate() {
            assert_eq!(packed[7 + index] as f32, *value);
        }
        let bounds = plan.visible_bounds;
        assert_eq!(
            &packed[23..29],
            &[
                bounds.west,
                bounds.south,
                bounds.east,
                bounds.north,
                f64::from(u8::from(bounds.crosses_antimeridian)),
                f64::from(u8::from(bounds.spans_full_world)),
            ]
        );
        let counts = [
            plan.placements.len(),
            plan.requests.len(),
            plan.cancellations.len(),
            plan.evictions.len(),
        ];
        assert_eq!(&packed[29..33], &counts.map(|count| count as f64));
        assert_eq!(&packed[33..35], &[96.0, 1.0]);
        assert_eq!(&packed[35..37], &plan.render_camera.raster_alignment);
        // No constant background was set.
        assert_eq!(&packed[48..53], &[0.0; 5]);
        // A camera below the horizon pitch packs no sky band.
        assert_eq!(packed[37], 0.0);
        // Nor fog.
        assert_eq!(&packed[53..67], &[0.0; 14]);
        let tiles_start = PACKED_FRAME_HEADER_LENGTH + counts[0] * PACKED_PLACEMENT_STRIDE;
        assert_eq!(
            packed.len(),
            tiles_start + (counts[1] + counts[2] + counts[3]) * PACKED_TILE_STRIDE
        );
        for (index, placement) in plan.placements.iter().enumerate() {
            let offset = PACKED_FRAME_HEADER_LENGTH + index * PACKED_PLACEMENT_STRIDE;
            assert_eq!(
                &packed[offset..offset + PACKED_PLACEMENT_STRIDE],
                &[
                    f64::from(placement.tile.z),
                    f64::from(placement.tile.x),
                    f64::from(placement.tile.y),
                    f64::from(placement.world_copy),
                    placement.local_west,
                    placement.local_north,
                    placement.local_size,
                    placement.screen_x,
                    placement.screen_y,
                    placement.screen_width,
                    placement.screen_height,
                    f64::from(u8::from(placement.visible)),
                ]
            );
        }
        for (index, tile) in plan.requests.iter().enumerate() {
            let offset = tiles_start + index * PACKED_TILE_STRIDE;
            assert_eq!(
                &packed[offset..offset + PACKED_TILE_STRIDE],
                &[f64::from(tile.z), f64::from(tile.x), f64::from(tile.y)]
            );
        }
    }
}
