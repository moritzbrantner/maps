//! Stateful first-party flat raster runtime.
//!
//! The runtime owns map-domain camera, tile-cover, request scheduling, and
//! bounded cache policy. Browser hosts remain responsible for network/image
//! objects and pixels, but consume these deterministic decisions rather than
//! reimplementing map semantics.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

use crate::matrix_camera::screen_horizon_y;

use crate::{
    FogPass, GeographicCoordinate, MapCamera, MapViewportBounds, MapsTileset, ScreenCoordinate,
    SkyPaint, SkyPass, SkyStyle, TileId, ViewportSize, WorldCoordinate, fog_pass,
    parse_background_color, project_web_mercator, sky_pass,
    terrain::{
        CoveringBudget, CoveringOptions, TerrainCamera, TerrainTransform,
        circumference_at_latitude, covering_tiles_within,
    },
    unproject_web_mercator,
};

const CAMERA_TILE_SIZE: f64 = 512.0;
const DEFAULT_MAX_VISIBLE_TILES: usize = 256;
const DEFAULT_CACHE_CAPACITY: usize = 512;
const DEFAULT_LOAD_CONCURRENCY: usize = 8;
const REQUEST_PREFETCH_RADIUS_TILES: i64 = 1;
const PREFETCH_LOOKAHEAD_TILES: f64 = 2.0;
const WORLD_EPSILON: f64 = 1.0e-12;
/// Upper bound for the render-surface margin, in CSS pixels.
pub const MAX_RENDER_MARGIN: f64 = 1024.0;

/// Raster pyramid metadata that affects deterministic tile selection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RasterSourceSpec {
    pub min_zoom: u8,
    pub max_zoom: u8,
    pub tile_size: u16,
    /// A vector (MVT) pyramid: MapLibre covers it at the floored zoom, never magnifying a
    /// tile's simplified geometry from the next zoom down (#325). Raster pyramids round.
    pub vector: bool,
}

impl RasterSourceSpec {
    #[must_use]
    pub fn new(min_zoom: u8, max_zoom: u8, tile_size: u16) -> Option<Self> {
        if min_zoom > max_zoom || tile_size == 0 || max_zoom > 31 {
            return None;
        }

        Some(Self {
            min_zoom,
            max_zoom,
            tile_size,
            vector: false,
        })
    }
}

/// Runtime capacity policy. All limits are explicit and deterministic.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FlatRasterRuntimeLimits {
    pub max_visible_tiles: usize,
    pub cache_capacity: usize,
    pub load_concurrency: usize,
}

impl Default for FlatRasterRuntimeLimits {
    fn default() -> Self {
        Self {
            max_visible_tiles: DEFAULT_MAX_VISIBLE_TILES,
            cache_capacity: DEFAULT_CACHE_CAPACITY,
            load_concurrency: DEFAULT_LOAD_CONCURRENCY,
        }
    }
}

impl FlatRasterRuntimeLimits {
    #[must_use]
    pub fn new(
        max_visible_tiles: usize,
        cache_capacity: usize,
        load_concurrency: usize,
    ) -> Option<Self> {
        if max_visible_tiles == 0
            || cache_capacity == 0
            || load_concurrency == 0
            || cache_capacity < max_visible_tiles
        {
            return None;
        }

        Some(Self {
            max_visible_tiles,
            cache_capacity,
            load_concurrency,
        })
    }
}

/// Renderer-neutral camera data derived from the authoritative `MapCamera`.
///
/// Local raster geometry uses CSS-pixel units around the viewport center and is transformed by
/// this column-major matrix. Renderers consume this derived state; they never own geographic
/// longitude/latitude/zoom/bearing/pitch truth.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RasterRenderCamera {
    pub view_projection: [f32; 16],
    /// Local-plane offset (CSS px, +x east, +y north) that puts raster tiles on the pixel grid
    /// at rest, as MapLibre's aligned projection does. Renderers add it to raster tile geometry
    /// only, and skip it while the camera moves.
    pub raster_alignment: [f64; 2],
}

/// One placement of a canonical XYZ tile.
///
/// A canonical tile may appear more than once when the viewport spans world copies. `world_copy`
/// distinguishes placement while `tile` remains the single request/cache identity. The local
/// map-plane fields are the durable renderer-neutral geometry: origin at the map center, +x east,
/// +y north, with `local_west`/`local_north` naming the north-west corner. The screen rectangle is
/// retained during renderer migration and remains exactly equivalent at bearing=0/pitch=0.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RasterTilePlacement {
    pub tile: TileId,
    pub world_copy: i32,
    pub local_west: f64,
    pub local_north: f64,
    pub local_size: f64,
    pub screen_x: f64,
    pub screen_y: f64,
    pub screen_width: f64,
    pub screen_height: f64,
    /// The tile intersects the viewport, not only the render-surface margin.
    pub visible: bool,
}

/// Deterministic browser work produced by one runtime frame.
///
/// The render surface is the viewport grown by `surface_margin` CSS pixels on every
/// side. `render_camera` maps local geometry into that surface: it is the viewport
/// view-projection scaled in clip space, so the viewport occupies the surface center
/// exactly for every bearing/pitch. When `overscan` is true the margin also holds map
/// content (`placements` cover the whole surface), which lets hosts present a pure
/// screen translation of this frame without re-rendering; otherwise only the viewport
/// region is meaningful.
/// How far 3D terrain rises above and falls below the ground at the camera center, in meters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GroundRelief {
    pub min: f64,
    pub max: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RasterFramePlan {
    pub render_camera: RasterRenderCamera,
    pub visible_bounds: MapViewportBounds,
    pub surface_margin: f64,
    pub overscan: bool,
    /// The band above the horizon line, when the camera has one in view.
    pub sky: Option<SkyPass>,
    /// The style's fog over the flat ground, when the camera is pitched enough for it.
    pub fog: Option<FogPass>,
    /// Premultiplied RGBA of a background-only style; `None` is the surface default.
    pub background: Option<[f32; 4]>,
    /// Loaded fallback tiles precede the requested cover so replacements draw on top.
    pub placements: Vec<RasterTilePlacement>,
    pub requests: Vec<TileId>,
    pub cancellations: Vec<TileId>,
    pub evictions: Vec<TileId>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum FlatRasterRuntimeError {
    InvalidCamera,
    InvalidLimits,
    InvalidSource,
    InvalidTileset(&'static str),
    InvalidBounds,
    UnsupportedCamera,
    TileCoverOverflow { required: usize, limit: usize },
}

impl fmt::Display for FlatRasterRuntimeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidCamera => write!(formatter, "invalid flat raster camera"),
            Self::InvalidLimits => write!(formatter, "invalid flat raster runtime limits"),
            Self::InvalidSource => write!(formatter, "invalid flat raster source"),
            Self::InvalidTileset(message) => write!(formatter, "Maps Tileset: {message}"),
            Self::InvalidBounds => write!(formatter, "invalid flat raster fit bounds"),
            Self::UnsupportedCamera => write!(
                formatter,
                "flat raster camera configuration is unsupported for this operation",
            ),
            Self::TileCoverOverflow { required, limit } => write!(
                formatter,
                "visible tile cover requires {required} placements but limit is {limit}",
            ),
        }
    }
}

impl std::error::Error for FlatRasterRuntimeError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FailedTileState {
    AwaitingExit,
    AwaitingVisibility,
}

/// Stateful first-party raster runtime.
#[derive(Debug)]
pub struct FlatRasterRuntime {
    camera: MapCamera,
    source: RasterSourceSpec,
    limits: FlatRasterRuntimeLimits,
    pending: BTreeSet<TileId>,
    failed: BTreeMap<TileId, FailedTileState>,
    visible: BTreeSet<TileId>,
    ready: BTreeSet<TileId>,
    ready_lru: VecDeque<TileId>,
    render_margin: f64,
    sky: SkyStyle,
    background: Option<[f32; 4]>,
    ground: Option<GroundRelief>,
    anchor_height: f64,
    last_request_camera: MapCamera,
    prefetch_offset: Option<(i64, i64)>,
    tileset: Option<MapsTileset>,
    inactive_tiles: VecDeque<(String, TileId)>,
    scoped_evictions: Vec<(String, TileId)>,
}

impl FlatRasterRuntime {
    pub fn new(
        camera: MapCamera,
        source: RasterSourceSpec,
        limits: FlatRasterRuntimeLimits,
    ) -> Result<Self, FlatRasterRuntimeError> {
        validate_camera(camera)?;
        RasterSourceSpec::new(source.min_zoom, source.max_zoom, source.tile_size)
            .ok_or(FlatRasterRuntimeError::InvalidSource)?;
        FlatRasterRuntimeLimits::new(
            limits.max_visible_tiles,
            limits.cache_capacity,
            limits.load_concurrency,
        )
        .ok_or(FlatRasterRuntimeError::InvalidLimits)?;

        Ok(Self {
            camera,
            source,
            limits,
            pending: BTreeSet::new(),
            failed: BTreeMap::new(),
            visible: BTreeSet::new(),
            ready: BTreeSet::new(),
            ready_lru: VecDeque::new(),
            render_margin: 0.0,
            sky: SkyStyle::default(),
            background: None,
            ground: None,
            anchor_height: 0.0,
            last_request_camera: camera,
            prefetch_offset: None,
            tileset: None,
            inactive_tiles: VecDeque::new(),
            scoped_evictions: Vec::new(),
        })
    }

    /// Replaces only source-dependent state; the geographic camera is retained.
    /// Inactive decoded resources share the same hard cache budget as active tiles.
    pub fn activate_tileset(&mut self, tileset: MapsTileset) -> Result<(), FlatRasterRuntimeError> {
        tileset
            .validate()
            .map_err(FlatRasterRuntimeError::InvalidTileset)?;
        let next = tileset.identity();
        if let Some(previous) = &self.tileset {
            if previous.identity() == next {
                if previous.source_spec() != tileset.source_spec()
                    || previous.bounds != tileset.bounds
                    || previous.schema != tileset.schema
                {
                    return Err(FlatRasterRuntimeError::InvalidSource);
                }
                // A transport refresh changes request lifetime, not data identity.
                // Already decoded tiles remain ready under the same cache namespace.
                if previous.transport != tileset.transport {
                    self.pending.clear();
                    self.failed.clear();
                }
                self.tileset = Some(tileset);
                return Ok(());
            }
            let previous_key = previous.identity();
            self.inactive_tiles.extend(
                self.ready_lru
                    .drain(..)
                    .map(|tile| (previous_key.clone(), tile)),
            );
        } else {
            self.ready_lru.clear();
        }
        self.ready.clear();
        self.inactive_tiles.retain(|(identity, tile)| {
            if identity == &next {
                self.ready.insert(*tile);
                self.ready_lru.push_back(*tile);
                false
            } else {
                true
            }
        });
        self.source = tileset.source_spec();
        self.tileset = Some(tileset);
        self.pending.clear();
        self.failed.clear();
        self.visible.clear();
        self.prefetch_offset = None;
        self.last_request_camera = self.camera;
        Ok(())
    }

    #[must_use]
    pub fn source_identity(&self) -> Option<String> {
        self.tileset.as_ref().map(MapsTileset::identity)
    }

    pub fn take_source_evictions(&mut self) -> Vec<(String, TileId)> {
        std::mem::take(&mut self.scoped_evictions)
    }

    #[must_use]
    pub const fn render_margin(&self) -> f64 {
        self.render_margin
    }

    /// Sets the render-surface margin (CSS pixels per side). Presentation only: camera,
    /// projection, visible bounds and request scheduling keep using the viewport.
    pub fn set_render_margin(&mut self, margin: f64) -> Result<(), FlatRasterRuntimeError> {
        if !margin.is_finite() || !(0.0..=MAX_RENDER_MARGIN).contains(&margin) {
            return Err(FlatRasterRuntimeError::InvalidCamera);
        }
        self.render_margin = margin;
        Ok(())
    }

    /// Replaces the style's sky; an empty string or a style without `sky` is no sky.
    pub fn set_sky_style(&mut self, json: &str) -> Result<(), String> {
        self.sky = SkyStyle::parse(json)?;
        Ok(())
    }

    /// The relief of the ground when it is lifted by 3D terrain, else `None`. Terrain covers the
    /// view with tiles of several zooms at every pitch, as MapLibre does, and lets tiles into
    /// view that flat ground would leave outside (#352).
    pub fn set_ground_relief(&mut self, ground: Option<GroundRelief>) {
        self.ground = ground
            .filter(|ground| ground.min.is_finite() && ground.max.is_finite())
            .map(|ground| GroundRelief {
                min: ground.min.min(0.0),
                max: ground.max.max(0.0),
            });
    }

    /// How far (m) the point a gesture grabbed on 3D terrain lies above the ground at the camera
    /// center: pans, zooms and rotations then hold the plane at that height instead of the map
    /// plane, as MapLibre's `aroundElevation` (#352). 0 is the map plane.
    pub fn set_anchor_height(&mut self, meters: f64) {
        self.anchor_height = if meters.is_finite() { meters } else { 0.0 };
    }

    /// The location under a screen point on the plane gestures hold; see
    /// [`Self::set_anchor_height`].
    fn unproject_anchor(
        &self,
        camera: MapCamera,
        screen: ScreenCoordinate,
    ) -> Option<GeographicCoordinate> {
        if self.anchor_height == 0.0 {
            return if is_flat_camera(camera) {
                camera.unproject_screen(screen)
            } else {
                camera.unproject_screen_matrix(screen)
            };
        }
        let pixels_per_meter = camera.world_size()? / circumference_at_latitude(camera.latitude);
        camera
            .local_render_frame()?
            .unproject_at_height(screen, self.anchor_height * pixels_per_meter)
    }

    /// Replaces the constant background; see [`parse_background_color`].
    pub fn set_background_style(&mut self, json: &str) -> Result<(), String> {
        self.background = parse_background_color(json)?;
        Ok(())
    }

    /// The style's sky and fog at the current zoom. A sky that stops evaluating at some zoom
    /// draws as no sky.
    fn sky_paint(&self) -> SkyPaint {
        self.sky
            .paint(self.camera.zoom)
            .unwrap_or(SkyPaint::TRANSPARENT)
    }

    /// `isPointOnMapSurface` of MapLibre's Mercator transform: below the horizon line.
    fn is_on_ground(&self, screen: ScreenCoordinate) -> bool {
        screen.y > screen_horizon_y(self.camera.viewport.height, self.camera.pitch)
    }

    /// Pans by a pixel delta at the viewport center: a gesture with a point over the sky,
    /// as MapLibre's `_handleMapControls`. It has no ground point to hold, and the ray through
    /// a point over the sky does not meet the map plane where the eye sees it.
    fn pan_center_by_pixels(
        &mut self,
        delta_x: f64,
        delta_y: f64,
    ) -> Result<(), FlatRasterRuntimeError> {
        let viewport = self.camera.viewport;
        let Some(target) = self.camera.unproject_screen_matrix(ScreenCoordinate {
            x: viewport.width / 2.0 - delta_x,
            y: viewport.height / 2.0 - delta_y,
        }) else {
            return Ok(());
        };
        self.set_camera_state(
            target.longitude,
            target.latitude,
            self.camera.zoom,
            self.camera.bearing,
            self.camera.pitch,
        )
    }

    #[must_use]
    pub const fn camera(&self) -> MapCamera {
        self.camera
    }

    #[must_use]
    pub const fn source(&self) -> RasterSourceSpec {
        self.source
    }

    pub fn set_view_state(
        &mut self,
        longitude: f64,
        latitude: f64,
        zoom: f64,
    ) -> Result<(), FlatRasterRuntimeError> {
        self.set_camera_state(
            longitude,
            latitude,
            zoom,
            self.camera.bearing,
            self.camera.pitch,
        )
    }

    pub fn set_camera_state(
        &mut self,
        longitude: f64,
        latitude: f64,
        zoom: f64,
        bearing: f64,
        pitch: f64,
    ) -> Result<(), FlatRasterRuntimeError> {
        let next = MapCamera::new(
            longitude,
            latitude,
            zoom,
            bearing,
            pitch,
            self.camera.viewport,
        )
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        validate_camera(next)?;
        self.camera = next;
        Ok(())
    }

    pub fn resize(&mut self, width: f64, height: f64) -> Result<(), FlatRasterRuntimeError> {
        let viewport =
            ViewportSize::new(width, height).ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let next = self
            .camera
            .with_viewport(viewport)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        validate_camera(next)?;
        self.camera = next;
        Ok(())
    }

    /// Pans a north-up zero-pitch camera by a pointer delta in CSS pixels.
    /// Oriented cameras require explicit screen anchors via `pan_between_screen_points`.
    pub fn pan_by_pixels(
        &mut self,
        delta_x: f64,
        delta_y: f64,
    ) -> Result<(), FlatRasterRuntimeError> {
        if !delta_x.is_finite() || !delta_y.is_finite() {
            return Err(FlatRasterRuntimeError::InvalidCamera);
        }

        validate_camera(self.camera)?;
        if !is_flat_camera(self.camera) {
            return Err(FlatRasterRuntimeError::UnsupportedCamera);
        }

        let center = project_web_mercator(self.camera.longitude, self.camera.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let size = self
            .camera
            .world_size()
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let next = unproject_web_mercator(WorldCoordinate {
            x: center.x - delta_x / size,
            y: center.y - delta_y / size,
        })
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;

        self.set_view_state(next.longitude, next.latitude, self.camera.zoom)
    }

    /// Pans by moving the geographic ground point under `previous` to `current`.
    /// This explicit anchor contract is required for perspective cameras because
    /// screen-space translation is not geographically translation-invariant.
    pub fn pan_between_screen_points(
        &mut self,
        previous: ScreenCoordinate,
        current: ScreenCoordinate,
    ) -> Result<(), FlatRasterRuntimeError> {
        if !previous.x.is_finite()
            || !previous.y.is_finite()
            || !current.x.is_finite()
            || !current.y.is_finite()
        {
            return Err(FlatRasterRuntimeError::InvalidCamera);
        }

        validate_camera(self.camera)?;
        if is_flat_camera(self.camera) && self.anchor_height == 0.0 {
            return self.pan_by_pixels(current.x - previous.x, current.y - previous.y);
        }
        if !self.is_on_ground(previous) || !self.is_on_ground(current) {
            return self.pan_center_by_pixels(current.x - previous.x, current.y - previous.y);
        }

        let previous_ground = self
            .unproject_anchor(self.camera, previous)
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?;
        let current_ground = self
            .unproject_anchor(self.camera, current)
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?;
        let previous_world =
            project_web_mercator(previous_ground.longitude, previous_ground.latitude)
                .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let current_world = project_web_mercator(current_ground.longitude, current_ground.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let center_world = project_web_mercator(self.camera.longitude, self.camera.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let next_center = unproject_web_mercator(WorldCoordinate {
            x: center_world.x + shortest_world_delta(previous_world.x - current_world.x),
            y: center_world.y + previous_world.y - current_world.y,
        })
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;

        self.set_camera_state(
            next_center.longitude,
            next_center.latitude,
            self.camera.zoom,
            self.camera.bearing,
            self.camera.pitch,
        )
    }

    /// Applies a zoom delta while keeping the geographic coordinate under the
    /// supplied screen point stable.
    pub fn zoom_about(
        &mut self,
        delta_zoom: f64,
        screen: ScreenCoordinate,
        min_zoom: f64,
        max_zoom: f64,
    ) -> Result<(), FlatRasterRuntimeError> {
        if !delta_zoom.is_finite()
            || !screen.x.is_finite()
            || !screen.y.is_finite()
            || !min_zoom.is_finite()
            || !max_zoom.is_finite()
            || min_zoom > max_zoom
        {
            return Err(FlatRasterRuntimeError::InvalidCamera);
        }

        validate_camera(self.camera)?;
        if is_flat_camera(self.camera) && self.anchor_height == 0.0 {
            let anchor = self
                .camera
                .unproject_screen(screen)
                .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?;
            let anchor_world = project_web_mercator(anchor.longitude, anchor.latitude)
                .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
            let zoom = (self.camera.zoom + delta_zoom).clamp(min_zoom, max_zoom);
            let next_size = CAMERA_TILE_SIZE * 2.0_f64.powf(zoom);
            if !next_size.is_finite() || next_size <= 0.0 {
                return Err(FlatRasterRuntimeError::InvalidCamera);
            }
            let center_world = WorldCoordinate {
                x: anchor_world.x - (screen.x - self.camera.viewport.width / 2.0) / next_size,
                y: anchor_world.y - (screen.y - self.camera.viewport.height / 2.0) / next_size,
            };
            let center = unproject_web_mercator(center_world)
                .ok_or(FlatRasterRuntimeError::InvalidCamera)?;

            return self.set_view_state(center.longitude, center.latitude, zoom);
        }

        let zoom = (self.camera.zoom + delta_zoom).clamp(min_zoom, max_zoom);
        if !self.is_on_ground(screen) {
            // Over the sky there is no ground point to hold: MapLibre zooms about the center.
            return self.set_camera_state(
                self.camera.longitude,
                self.camera.latitude,
                zoom,
                self.camera.bearing,
                self.camera.pitch,
            );
        }
        let anchor = self
            .unproject_anchor(self.camera, screen)
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?;
        let provisional = MapCamera::new(
            self.camera.longitude,
            self.camera.latitude,
            zoom,
            self.camera.bearing,
            self.camera.pitch,
            self.camera.viewport,
        )
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        validate_camera(provisional)?;
        let provisional_anchor = self
            .unproject_anchor(provisional, screen)
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?;
        let anchor_world = project_web_mercator(anchor.longitude, anchor.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let provisional_anchor_world =
            project_web_mercator(provisional_anchor.longitude, provisional_anchor.latitude)
                .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let center_world = project_web_mercator(self.camera.longitude, self.camera.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let next_center = unproject_web_mercator(WorldCoordinate {
            x: center_world.x + shortest_world_delta(anchor_world.x - provisional_anchor_world.x),
            y: center_world.y + anchor_world.y - provisional_anchor_world.y,
        })
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;

        self.set_camera_state(
            next_center.longitude,
            next_center.latitude,
            zoom,
            self.camera.bearing,
            self.camera.pitch,
        )
    }

    /// Rotates the bearing by `delta_bearing` degrees while keeping the
    /// geographic ground point under `screen` stable. A positive delta turns the
    /// map content counter-clockwise on screen, matching the bearing convention.
    pub fn rotate_about(
        &mut self,
        delta_bearing: f64,
        screen: ScreenCoordinate,
    ) -> Result<(), FlatRasterRuntimeError> {
        if !delta_bearing.is_finite() || !screen.x.is_finite() || !screen.y.is_finite() {
            return Err(FlatRasterRuntimeError::InvalidCamera);
        }

        validate_camera(self.camera)?;
        if delta_bearing == 0.0 {
            return Ok(());
        }
        if !self.is_on_ground(screen) {
            return self.set_camera_state(
                self.camera.longitude,
                self.camera.latitude,
                self.camera.zoom,
                self.camera.bearing + delta_bearing,
                self.camera.pitch,
            );
        }

        let anchor = self
            .unproject_anchor(self.camera, screen)
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?;
        let provisional = MapCamera::new(
            self.camera.longitude,
            self.camera.latitude,
            self.camera.zoom,
            self.camera.bearing + delta_bearing,
            self.camera.pitch,
            self.camera.viewport,
        )
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        validate_camera(provisional)?;
        let provisional_anchor = self
            .unproject_anchor(provisional, screen)
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?;
        let anchor_world = project_web_mercator(anchor.longitude, anchor.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let provisional_anchor_world =
            project_web_mercator(provisional_anchor.longitude, provisional_anchor.latitude)
                .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let center_world = project_web_mercator(self.camera.longitude, self.camera.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let next_center = unproject_web_mercator(WorldCoordinate {
            x: center_world.x + shortest_world_delta(anchor_world.x - provisional_anchor_world.x),
            y: center_world.y + anchor_world.y - provisional_anchor_world.y,
        })
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;

        self.set_camera_state(
            next_center.longitude,
            next_center.latitude,
            self.camera.zoom,
            provisional.bearing,
            self.camera.pitch,
        )
    }

    pub fn fit_bounds(
        &mut self,
        west: f64,
        south: f64,
        east: f64,
        north: f64,
        padding: f64,
        max_zoom: f64,
    ) -> Result<(), FlatRasterRuntimeError> {
        if !west.is_finite()
            || !south.is_finite()
            || !east.is_finite()
            || !north.is_finite()
            || !padding.is_finite()
            || padding < 0.0
            || !max_zoom.is_finite()
            || south > north
        {
            return Err(FlatRasterRuntimeError::InvalidBounds);
        }

        validate_camera(self.camera)?;
        if !is_flat_camera(self.camera) {
            return Err(FlatRasterRuntimeError::UnsupportedCamera);
        }

        let north_west =
            project_web_mercator(west, north).ok_or(FlatRasterRuntimeError::InvalidBounds)?;
        let south_east =
            project_web_mercator(east, south).ok_or(FlatRasterRuntimeError::InvalidBounds)?;
        let mut east_x = south_east.x;
        if west > east || east_x < north_west.x {
            east_x += 1.0;
        }
        let span_x = (east_x - north_west.x).max(0.0);
        let span_y = (south_east.y - north_west.y).abs();
        let available_width = self.camera.viewport.width - padding * 2.0;
        let available_height = self.camera.viewport.height - padding * 2.0;

        if available_width <= 0.0 || available_height <= 0.0 {
            return Err(FlatRasterRuntimeError::InvalidBounds);
        }

        let zoom_x = fit_zoom_for_span(available_width, span_x);
        let zoom_y = fit_zoom_for_span(available_height, span_y);
        let zoom = zoom_x.min(zoom_y).min(max_zoom).max(0.0);
        let center_world = WorldCoordinate {
            x: north_west.x + span_x / 2.0,
            y: (north_west.y + south_east.y) / 2.0,
        };
        let center =
            unproject_web_mercator(center_world).ok_or(FlatRasterRuntimeError::InvalidBounds)?;

        self.set_view_state(center.longitude, center.latitude, zoom)
    }

    pub fn project_screen(
        &self,
        longitude: f64,
        latitude: f64,
    ) -> Result<ScreenCoordinate, FlatRasterRuntimeError> {
        validate_camera(self.camera)?;
        if is_flat_camera(self.camera) {
            return self
                .camera
                .project_screen(longitude, latitude)
                .ok_or(FlatRasterRuntimeError::UnsupportedCamera);
        }
        self.camera
            .project_screen_matrix(longitude, latitude)
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera)
    }

    /// Projects a batch using one validated camera and one prepared local matrix.
    /// Invalid coordinates remain individual missing results, as in scalar projection.
    pub fn project_screen_batch<'a>(
        &'a self,
        coordinates: &'a [[f64; 2]],
    ) -> impl Iterator<Item = Option<ScreenCoordinate>> + 'a {
        let valid = validate_camera(self.camera).is_ok();
        let flat = is_flat_camera(self.camera);
        let frame = if valid && !flat {
            self.camera.local_render_frame()
        } else {
            None
        };
        coordinates.iter().map(move |&[longitude, latitude]| {
            if !valid {
                None
            } else if flat {
                self.camera.project_screen(longitude, latitude)
            } else {
                frame.and_then(|frame| frame.project(longitude, latitude))
            }
        })
    }

    pub fn unproject_screen(
        &self,
        screen: ScreenCoordinate,
    ) -> Result<GeographicCoordinate, FlatRasterRuntimeError> {
        validate_camera(self.camera)?;
        if is_flat_camera(self.camera) {
            return self
                .camera
                .unproject_screen(screen)
                .ok_or(FlatRasterRuntimeError::UnsupportedCamera);
        }
        self.camera
            .unproject_screen_matrix(screen)
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera)
    }

    /// The local screen-to-map-plane scale at a screen point under a pitched camera (#386),
    /// row-major; see [`crate::MapLocalRenderFrame::map_plane_scale`]. `None` without pitch,
    /// where the screen is the map plane up to the bearing's rotation, and beyond the horizon.
    pub fn map_plane_scale(
        &self,
        screen: ScreenCoordinate,
    ) -> Result<Option<[f64; 4]>, FlatRasterRuntimeError> {
        validate_camera(self.camera)?;
        if self.camera.pitch == 0.0 {
            return Ok(None);
        }
        Ok(self.camera.map_plane_scale_matrix(screen))
    }

    /// Marks a browser-fetched tile ready and updates deterministic recency.
    /// Completions for cancelled or already completed requests are ignored.
    pub fn mark_loaded(&mut self, tile: TileId) {
        if self.pending.remove(&tile) && self.ready.insert(tile) {
            self.ready_lru.push_back(tile);
        }
    }

    /// Marks an active browser fetch failed. A visible failure is suppressed
    /// until the tile leaves and becomes visible again. A speculative failure
    /// remains suppressed only until that tile first becomes visible.
    pub fn mark_failed(&mut self, tile: TileId) {
        if self.pending.remove(&tile) {
            let state = if self.visible.contains(&tile) {
                FailedTileState::AwaitingExit
            } else {
                FailedTileState::AwaitingVisibility
            };
            self.failed.insert(tile, state);
        }
    }

    /// Advances scheduling and returns work the host must dispatch exactly once.
    /// Retain the returned plan for redraws and queries; this is not a read-only snapshot.
    pub fn frame_plan(&mut self) -> Result<RasterFramePlan, FlatRasterRuntimeError> {
        validate_camera(self.camera)?;
        let local_render_frame = self
            .camera
            .local_render_frame()
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let margin = self.render_margin;
        let viewport = self.camera.viewport;
        let mut view_projection = local_render_frame.view_projection_elements();
        if margin > 0.0 {
            // Clip-space scale: the viewport image lands exactly in the surface center.
            let scale_x = (viewport.width / (viewport.width + 2.0 * margin)) as f32;
            let scale_y = (viewport.height / (viewport.height + 2.0 * margin)) as f32;
            for column in 0..4 {
                view_projection[column * 4] *= scale_x;
                view_projection[column * 4 + 1] *= scale_y;
            }
        }
        let render_camera = RasterRenderCamera {
            view_projection,
            raster_alignment: raster_alignment(self.camera)?,
        };
        let viewport_placements = visible_tile_placements(
            self.camera,
            self.source,
            self.limits.max_visible_tiles,
            self.tileset.as_ref(),
            self.ground,
        )?;
        let visible_bounds = visible_bounds_for_camera(self.camera)?;
        let visible_tiles = viewport_placements
            .iter()
            .map(|placement| placement.tile)
            .collect::<BTreeSet<_>>();
        let (mut placements, overscan) =
            self.surface_placements(viewport_placements, &visible_tiles)?;
        let covers = |tile: &TileId| {
            self.tileset
                .as_ref()
                .is_none_or(|source| source.covers(*tile))
        };
        placements.retain(|placement| covers(&placement.tile));
        let visible_tiles = visible_tiles
            .into_iter()
            .filter(covers)
            .collect::<BTreeSet<_>>();
        let center = project_web_mercator(self.camera.longitude, self.camera.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        self.update_prefetch_offset(center);
        let tile_offset = self.prefetch_offset;
        let prefetch_center = match (tile_offset, visible_tiles.first()) {
            (Some((x, y)), Some(tile)) => {
                let dimension = 2.0_f64.powi(i32::from(tile.z));
                WorldCoordinate {
                    x: (center.x + x as f64 / dimension).rem_euclid(1.0),
                    y: (center.y + y as f64 / dimension).clamp(0.0, 1.0),
                }
            }
            _ => center,
        };
        let mut request_tiles = buffered_request_cover(
            &visible_tiles,
            prefetch_center,
            self.limits.cache_capacity,
            REQUEST_PREFETCH_RADIUS_TILES,
            tile_offset,
        );

        request_tiles.retain(|tile| {
            self.tileset
                .as_ref()
                .is_none_or(|source| source.covers(*tile))
        });

        let mut cancellations = self
            .pending
            .iter()
            .copied()
            .filter(|tile| !request_tiles.contains(tile))
            .collect::<Vec<_>>();
        for tile in &cancellations {
            self.pending.remove(tile);
        }
        self.failed.retain(|tile, state| {
            if !request_tiles.contains(tile) {
                return false;
            }

            let visible = visible_tiles.contains(tile);
            match (*state, visible) {
                (FailedTileState::AwaitingExit, false) => {
                    *state = FailedTileState::AwaitingVisibility;
                    true
                }
                (FailedTileState::AwaitingVisibility, true) => false,
                _ => true,
            }
        });
        self.visible.clone_from(&visible_tiles);

        let mut fallback = self.fallback_placements(&placements)?;
        let mut protected = request_tiles.clone();
        protected.extend(fallback.iter().map(|placement| placement.tile));
        let evictions = self.prune_cache(&protected);
        fallback.retain(|placement| self.ready.contains(&placement.tile));
        let missing_visible = visible_tiles
            .iter()
            .filter(|tile| {
                !self.pending.contains(tile)
                    && !self.failed.contains_key(tile)
                    && !self.ready.contains(tile)
            })
            .count();
        let available_slots = self
            .limits
            .load_concurrency
            .saturating_sub(self.pending.len());
        let preemptions_needed = missing_visible.saturating_sub(available_slots);
        if preemptions_needed > 0 {
            let mut pending_prefetch = self
                .pending
                .iter()
                .copied()
                .filter(|tile| !visible_tiles.contains(tile))
                .collect::<Vec<_>>();
            pending_prefetch.sort_by(|left, right| {
                tile_center_distance_squared(*right, prefetch_center)
                    .total_cmp(&tile_center_distance_squared(*left, prefetch_center))
                    .then_with(|| right.cmp(left))
            });
            for tile in pending_prefetch.into_iter().take(preemptions_needed) {
                if self.pending.remove(&tile) {
                    cancellations.push(tile);
                }
            }
            cancellations.sort_unstable();
        }
        let available_slots = self
            .limits
            .load_concurrency
            .saturating_sub(self.pending.len());
        let mut request_candidates = request_tiles
            .iter()
            .copied()
            .filter(|tile| {
                !self.pending.contains(tile)
                    && !self.failed.contains_key(tile)
                    && !self.ready.contains(tile)
            })
            .collect::<Vec<_>>();
        request_candidates.sort_by(|left, right| {
            (!visible_tiles.contains(left))
                .cmp(&(!visible_tiles.contains(right)))
                .then_with(|| {
                    let priority_center = if visible_tiles.contains(left) {
                        center
                    } else {
                        prefetch_center
                    };
                    tile_center_distance_squared(*left, priority_center)
                        .total_cmp(&tile_center_distance_squared(*right, priority_center))
                })
                .then_with(|| left.cmp(right))
        });
        request_candidates.truncate(available_slots);

        for tile in &request_candidates {
            self.pending.insert(*tile);
        }
        let drawn_tiles = fallback
            .iter()
            .map(|placement| placement.tile)
            .chain(visible_tiles.iter().copied())
            .collect();
        touch_ready_tiles(&mut self.ready_lru, &self.ready, &drawn_tiles);
        fallback.extend(placements);

        let sky_paint = self.sky_paint();
        Ok(RasterFramePlan {
            render_camera,
            visible_bounds,
            surface_margin: margin,
            overscan,
            sky: sky_pass(&sky_paint, self.camera.viewport.height, self.camera.pitch),
            fog: fog_pass(&sky_paint, self.camera.viewport.height, self.camera.pitch),
            background: self.background,
            placements: fallback,
            requests: request_candidates,
            cancellations,
            evictions,
        })
    }

    /// Predict only a direction, not an unbounded velocity extrapolation. Keep the
    /// finite hint through tile-completion frames; non-pan changes and jumps reset it.
    fn update_prefetch_offset(&mut self, center: WorldCoordinate) {
        let previous = self.last_request_camera;
        if previous == self.camera {
            return;
        }
        self.last_request_camera = self.camera;
        if previous.zoom != self.camera.zoom
            || previous.bearing != self.camera.bearing
            || previous.pitch != self.camera.pitch
            || previous.viewport != self.camera.viewport
        {
            self.prefetch_offset = None;
            return;
        }
        let Some(previous_center) = project_web_mercator(previous.longitude, previous.latitude)
        else {
            self.prefetch_offset = None;
            return;
        };
        let x = shortest_world_delta(center.x - previous_center.x);
        let y = center.y - previous_center.y;
        let distance = x.hypot(y);
        let pixels = distance * CAMERA_TILE_SIZE * 2.0_f64.powf(self.camera.zoom);
        if pixels > self.camera.viewport.width.max(self.camera.viewport.height) {
            self.prefetch_offset = None;
        } else if pixels >= 1.0 {
            self.prefetch_offset = Some((
                (x / distance * PREFETCH_LOOKAHEAD_TILES).round() as i64,
                (y / distance * PREFETCH_LOOKAHEAD_TILES).round() as i64,
            ));
        }
    }

    /// Extends placements over the render margin for flat-plane (pitch 0) cameras.
    /// Margin tiles are drawn when resident; request priority and budget remain
    /// driven by the viewport and its bounded directional prefetch cover.
    fn surface_placements(
        &self,
        viewport_placements: Vec<RasterTilePlacement>,
        visible_tiles: &BTreeSet<TileId>,
    ) -> Result<(Vec<RasterTilePlacement>, bool), FlatRasterRuntimeError> {
        let margin = self.render_margin;
        if margin <= 0.0 || self.camera.pitch != 0.0 {
            return Ok((viewport_placements, false));
        }
        let viewport = self.camera.viewport;
        let surface = ViewportSize::new(
            viewport.width + 2.0 * margin,
            viewport.height + 2.0 * margin,
        )
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let surface_camera = self
            .camera
            .with_viewport(surface)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        match visible_tile_placements(
            surface_camera,
            self.source,
            self.limits.max_visible_tiles,
            self.tileset.as_ref(),
            self.ground,
        ) {
            Ok(mut placements) => {
                for placement in &mut placements {
                    // Screen rectangles stay in viewport coordinates.
                    placement.screen_x -= margin;
                    placement.screen_y -= margin;
                    placement.visible = visible_tiles.contains(&placement.tile);
                }
                Ok((placements, true))
            }
            // Degrade to viewport-only rendering rather than failing the frame.
            Err(FlatRasterRuntimeError::TileCoverOverflow { .. }) => {
                Ok((viewport_placements, false))
            }
            Err(error) => Err(error),
        }
    }

    /// Reuse only resident pyramid relatives. Full parent quads form a backdrop;
    /// resident descendants preserve detail when zooming out. The requested cover
    /// draws last, so a fallback can never obscure an available replacement.
    fn fallback_placements(
        &self,
        placements: &[RasterTilePlacement],
    ) -> Result<Vec<RasterTilePlacement>, FlatRasterRuntimeError> {
        let mut tiles = BTreeMap::new();
        for placement in placements {
            let tile = placement.tile;
            // Even a ready replacement needs its loaded ancestor underneath it
            // while the browser renderer crossfades the new pixels into place.
            // Descendants, by contrast, only fill genuinely missing cover.
            let replacement_ready = self.ready.contains(&tile);
            // Vector tiles do not crossfade: an ancestor under them would draw every line and
            // translucent fill twice.
            if replacement_ready && self.source.vector {
                continue;
            }
            for z in (self.source.min_zoom..tile.z).rev() {
                let shift = tile.z - z;
                let parent = TileId {
                    z,
                    x: tile.x >> shift,
                    y: tile.y >> shift,
                };
                if self.ready.contains(&parent) {
                    tiles
                        .entry((parent, placement.world_copy))
                        .and_modify(|visible| *visible |= placement.visible)
                        .or_insert(placement.visible);
                    break;
                }
            }
            if replacement_ready {
                continue;
            }
            for descendant in &self.ready {
                if descendant.z > tile.z
                    && descendant.x >> (descendant.z - tile.z) == tile.x
                    && descendant.y >> (descendant.z - tile.z) == tile.y
                {
                    tiles
                        .entry((*descendant, placement.world_copy))
                        .and_modify(|visible| *visible |= placement.visible)
                        .or_insert(placement.visible);
                }
            }
        }
        let center = project_web_mercator(self.camera.longitude, self.camera.latitude)
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        let size = self
            .camera
            .world_size()
            .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
        Ok(tiles
            .into_iter()
            .map(|((tile, world_copy), visible)| {
                raster_tile_placement(self.camera, center, size, tile, world_copy, visible)
            })
            .collect())
    }

    fn prune_cache(&mut self, protected: &BTreeSet<TileId>) -> Vec<TileId> {
        let mut evictions = Vec::new();

        while self.ready_lru.len() + self.inactive_tiles.len() > self.limits.cache_capacity {
            if let Some(entry) = self.inactive_tiles.pop_front() {
                self.scoped_evictions.push(entry);
                continue;
            }
            let candidate_index = self
                .ready_lru
                .iter()
                .position(|tile| !protected.contains(tile))
                // When fallback plus new tiles exceed capacity, retire fallback
                // before an exact visible replacement. The hard bound still wins.
                .or_else(|| {
                    self.ready_lru
                        .iter()
                        .position(|tile| !self.visible.contains(tile))
                })
                .unwrap_or(0);
            if let Some(tile) = self.ready_lru.remove(candidate_index) {
                self.ready.remove(&tile);
                evictions.push(tile);
            }
        }

        evictions
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct CameraGroundWorldBounds {
    west: f64,
    south: f64,
    east: f64,
    north: f64,
}

fn is_flat_camera(camera: MapCamera) -> bool {
    camera.bearing == 0.0 && camera.pitch == 0.0
}

pub(crate) fn validate_camera(camera: MapCamera) -> Result<(), FlatRasterRuntimeError> {
    camera
        .world_size()
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    if !is_flat_camera(camera) && camera.local_viewport_bounds_matrix().is_none() {
        return Err(FlatRasterRuntimeError::UnsupportedCamera);
    }
    Ok(())
}

fn camera_ground_world_bounds(
    camera: MapCamera,
) -> Result<CameraGroundWorldBounds, FlatRasterRuntimeError> {
    let center = project_web_mercator(camera.longitude, camera.latitude)
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    let size = camera
        .world_size()
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;

    if is_flat_camera(camera) {
        let half_width_world = camera.viewport.width / size / 2.0;
        let half_height_world = camera.viewport.height / size / 2.0;
        return Ok(CameraGroundWorldBounds {
            west: center.x - half_width_world,
            east: center.x + half_width_world,
            north: (center.y - half_height_world).clamp(0.0, 1.0),
            south: (center.y + half_height_world).clamp(0.0, 1.0),
        });
    }

    let local = camera
        .local_viewport_bounds_matrix()
        .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?;
    let west = center.x + local.west / size;
    let east = center.x + local.east / size;
    let north = (center.y - local.north / size).clamp(0.0, 1.0);
    let south = (center.y - local.south / size).clamp(0.0, 1.0);
    if ![west, south, east, north].into_iter().all(f64::is_finite) || west > east || north > south {
        return Err(FlatRasterRuntimeError::UnsupportedCamera);
    }

    Ok(CameraGroundWorldBounds {
        west,
        south,
        east,
        north,
    })
}

fn visible_bounds_for_camera(
    camera: MapCamera,
) -> Result<MapViewportBounds, FlatRasterRuntimeError> {
    if is_flat_camera(camera) {
        return camera
            .visible_bounds()
            .ok_or(FlatRasterRuntimeError::UnsupportedCamera);
    }

    let bounds = camera_ground_world_bounds(camera)?;
    let north = unproject_web_mercator(WorldCoordinate {
        x: 0.5,
        y: bounds.north,
    })
    .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?
    .latitude;
    let south = unproject_web_mercator(WorldCoordinate {
        x: 0.5,
        y: bounds.south,
    })
    .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?
    .latitude;
    let longitude_span = bounds.east - bounds.west;

    if longitude_span >= 1.0 - WORLD_EPSILON {
        return Ok(MapViewportBounds {
            west: -180.0,
            south: south.min(north),
            east: 180.0,
            north: south.max(north),
            crosses_antimeridian: false,
            spans_full_world: true,
        });
    }

    let west = unproject_web_mercator(WorldCoordinate {
        x: bounds.west,
        y: 0.5,
    })
    .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?
    .longitude;
    let east = unproject_web_mercator(WorldCoordinate {
        x: bounds.east,
        y: 0.5,
    })
    .ok_or(FlatRasterRuntimeError::UnsupportedCamera)?
    .longitude;

    Ok(MapViewportBounds {
        west,
        south: south.min(north),
        east,
        north: south.max(north),
        crosses_antimeridian: west > east,
        spans_full_world: false,
    })
}

fn shortest_world_delta(delta: f64) -> f64 {
    if delta >= 0.5 {
        delta - 1.0
    } else if delta < -0.5 {
        delta + 1.0
    } else {
        delta
    }
}

fn fit_zoom_for_span(available_pixels: f64, normalized_span: f64) -> f64 {
    if normalized_span <= f64::EPSILON {
        return f64::INFINITY;
    }

    (available_pixels / (CAMERA_TILE_SIZE * normalized_span)).log2()
}

/// MapLibre's raster pixel-grid alignment (`MercatorTransform._alignedProjMatrix`): shift the
/// map so the camera center lands on a whole world pixel (half a pixel for an odd viewport
/// dimension, rotated with the bearing), by at most half a pixel per axis.
fn raster_alignment(camera: MapCamera) -> Result<[f64; 2], FlatRasterRuntimeError> {
    let center = project_web_mercator(camera.longitude, camera.latitude)
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    let size = camera
        .world_size()
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    let (x, y) = (center.x * size, center.y * size);
    let x_shift = (camera.viewport.width % 2.0) / 2.0;
    let y_shift = (camera.viewport.height % 2.0) / 2.0;
    let bearing = camera.bearing.to_radians();
    let (angle_cos, angle_sin) = (bearing.cos(), (-bearing).sin());
    // JS `Math.round` rounds halves up.
    let js_round = |value: f64| (value + 0.5).floor();
    let within_half = |delta: f64| if delta > 0.5 { delta - 1.0 } else { delta };
    let dx = within_half(x - js_round(x) + angle_cos * x_shift + angle_sin * y_shift);
    let dy = within_half(y - js_round(y) + angle_cos * y_shift + angle_sin * x_shift);
    // World y grows south; the local plane's +y is north.
    Ok([dx, -dy])
}

fn source_covering_zoom(
    camera_zoom: f64,
    source: RasterSourceSpec,
) -> Result<u8, FlatRasterRuntimeError> {
    let source_zoom_offset = (CAMERA_TILE_SIZE / f64::from(source.tile_size)).log2();
    if !source_zoom_offset.is_finite() {
        return Err(FlatRasterRuntimeError::InvalidSource);
    }

    // Raster sources round the covering zoom as MapLibre does (`roundZoom`, JS `Math.round`,
    // which rounds halves up), so a tile shows at 0.71x to 1.41x of its native size. Vector
    // sources floor it like MapLibre's vector tile sources (1x to 2x).
    let rounding = if source.vector { 0.0 } else { 0.5 };
    let covering_zoom = (camera_zoom + source_zoom_offset + rounding).floor();
    if !covering_zoom.is_finite() {
        return Err(FlatRasterRuntimeError::InvalidCamera);
    }

    Ok(covering_zoom.clamp(f64::from(source.min_zoom), f64::from(source.max_zoom)) as u8)
}

fn visible_tile_placements(
    camera: MapCamera,
    source: RasterSourceSpec,
    limit: usize,
    tileset: Option<&MapsTileset>,
    ground: Option<GroundRelief>,
) -> Result<Vec<RasterTilePlacement>, FlatRasterRuntimeError> {
    if ground.is_some() || !is_flat_camera(camera) {
        return oriented_tile_placements(camera, source, limit, tileset, ground);
    }
    // North-up, unpitched: the frustum cover is exactly the viewport rectangle at one zoom.
    let center = project_web_mercator(camera.longitude, camera.latitude)
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    let size = camera
        .world_size()
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    let tile_zoom = source_covering_zoom(camera.zoom, source)?;
    let dimension = 1_i64
        .checked_shl(u32::from(tile_zoom))
        .ok_or(FlatRasterRuntimeError::InvalidSource)?;
    let ground_bounds = camera_ground_world_bounds(camera)?;
    let min_x = (ground_bounds.west * dimension as f64).floor() as i64;
    let max_x = ((ground_bounds.east * dimension as f64).ceil() as i64 - 1).max(min_x);
    let mut min_y =
        ((ground_bounds.north * dimension as f64).floor() as i64).clamp(0, dimension - 1);
    let mut max_y =
        ((ground_bounds.south * dimension as f64).ceil() as i64 - 1).clamp(min_y, dimension - 1);
    // Geographic sources can cover only a tiny part of the viewport at low camera zoom.
    // Clip the Cartesian cover before applying the resource budget or allocating placements.
    let mut x_ranges = vec![(min_x, max_x)];
    if let Some(tileset) = tileset {
        let [west, south, east, north] = tileset.bounds;
        let north_y = project_web_mercator(0.0, north)
            .ok_or(FlatRasterRuntimeError::InvalidBounds)?
            .y;
        let south_y = project_web_mercator(0.0, south)
            .ok_or(FlatRasterRuntimeError::InvalidBounds)?
            .y;
        min_y = min_y.max((north_y * dimension as f64).floor() as i64);
        max_y = max_y.min((south_y * dimension as f64).ceil() as i64 - 1);
        x_ranges.clear();
        let longitude_ranges = if west < east {
            vec![(west, east)]
        } else {
            vec![(west, 180.0), (-180.0, east)]
        };
        for world_copy in min_x.div_euclid(dimension)..=max_x.div_euclid(dimension) {
            for &(west, east) in &longitude_ranges {
                let first = ((west + 180.0) / 360.0 * dimension as f64).floor() as i64
                    + world_copy * dimension;
                let last = ((east + 180.0) / 360.0 * dimension as f64).ceil() as i64 - 1
                    + world_copy * dimension;
                let start = first.max(min_x);
                let end = last.min(max_x);
                if start <= end {
                    x_ranges.push((start, end));
                }
            }
        }
    }
    if min_y > max_y {
        return Ok(Vec::new());
    }
    let mut placements = Vec::new();
    for y in min_y..=max_y {
        for &(first_x, last_x) in &x_ranges {
            for unwrapped_x in first_x..=last_x {
                let canonical_x = unwrapped_x.rem_euclid(dimension);
                let world_copy = i32::try_from(unwrapped_x.div_euclid(dimension))
                    .map_err(|_| FlatRasterRuntimeError::InvalidCamera)?;
                let tile = TileId::new(
                    tile_zoom,
                    u32::try_from(canonical_x)
                        .map_err(|_| FlatRasterRuntimeError::InvalidSource)?,
                    u32::try_from(y).map_err(|_| FlatRasterRuntimeError::InvalidSource)?,
                )
                .ok_or(FlatRasterRuntimeError::InvalidSource)?;
                if tileset.is_some_and(|source| !source.covers(tile)) {
                    continue;
                }
                if placements.len() >= limit {
                    return Err(FlatRasterRuntimeError::TileCoverOverflow {
                        required: placements.len() + 1,
                        limit,
                    });
                }
                placements.push(raster_tile_placement(
                    camera, center, size, tile, world_copy, true,
                ));
            }
        }
    }

    Ok(placements)
}

/// MapLibre's `coveringTiles` for an oriented (rotated or pitched) camera (#332): the tiles that
/// intersect the camera frustum, each at the zoom MapLibre gives it. Above
/// `maxConstantZoomPitch` (60° at the default field of view) far tiles come from lower zooms,
/// so the cover holds mixed zooms. The ground footprint may reach the horizon.
fn oriented_tile_placements(
    camera: MapCamera,
    source: RasterSourceSpec,
    limit: usize,
    tileset: Option<&MapsTileset>,
    ground: Option<GroundRelief>,
) -> Result<Vec<RasterTilePlacement>, FlatRasterRuntimeError> {
    let center = project_web_mercator(camera.longitude, camera.latitude)
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    let size = camera
        .world_size()
        .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    let transform = TerrainTransform::new(TerrainCamera {
        longitude: camera.longitude,
        latitude: camera.latitude,
        zoom: camera.zoom,
        bearing: camera.bearing,
        pitch: camera.pitch,
        width: camera.viewport.width,
        height: camera.viewport.height,
        elevation: 0.0,
        min_elevation_for_current_tile: 0.0,
    })
    .ok_or(FlatRasterRuntimeError::InvalidCamera)?;
    let options = CoveringOptions {
        tile_size: f64::from(source.tile_size),
        min_zoom: source.min_zoom,
        max_zoom: source.max_zoom,
        // Raster sources round the covering zoom, vector sources floor it (`source_covering_zoom`).
        round_zoom: !source.vector,
    };
    let covers = |z: u8, x: u32, y: u32| {
        TileId::new(z, x, y).is_some_and(|tile| tileset.is_none_or(|source| source.covers(tile)))
    };
    let budget = CoveringBudget {
        fill_below_min_zoom: true,
        covers: tileset
            .is_some()
            .then_some(&covers as &dyn Fn(u8, u32, u32) -> bool),
        max_tiles: Some(limit),
    };
    // One range for every tile: a little more than each needs, never less.
    let elevation = |_: u8, _: u32, _: u32| ground.map(|ground| (ground.min, ground.max));
    let terrain = ground
        .is_some()
        .then_some(&elevation as &dyn Fn(u8, u32, u32) -> Option<(f64, f64)>);
    let tiles = covering_tiles_within(&transform, options, terrain, &budget);
    if tiles.len() > limit {
        return Err(FlatRasterRuntimeError::TileCoverOverflow {
            required: tiles.len(),
            limit,
        });
    }
    tiles
        .into_iter()
        .map(|covered| {
            let tile = TileId::new(covered.z, covered.x, covered.y)
                .ok_or(FlatRasterRuntimeError::InvalidSource)?;
            Ok(raster_tile_placement(
                camera,
                center,
                size,
                tile,
                covered.wrap,
                true,
            ))
        })
        .collect()
}

fn raster_tile_placement(
    camera: MapCamera,
    center: WorldCoordinate,
    size: f64,
    tile: TileId,
    world_copy: i32,
    visible: bool,
) -> RasterTilePlacement {
    let dimension = 2.0_f64.powi(i32::from(tile.z));
    let tile_screen_size = size / dimension;
    let local_west = (f64::from(tile.x) / dimension + f64::from(world_copy) - center.x) * size;
    let local_north = (center.y - f64::from(tile.y) / dimension) * size;
    RasterTilePlacement {
        tile,
        world_copy,
        local_west,
        local_north,
        local_size: tile_screen_size,
        screen_x: camera.viewport.width / 2.0 + local_west,
        screen_y: camera.viewport.height / 2.0 - local_north,
        screen_width: tile_screen_size,
        screen_height: tile_screen_size,
        visible,
    }
}

fn buffered_request_cover(
    visible: &BTreeSet<TileId>,
    camera_center: WorldCoordinate,
    cache_capacity: usize,
    radius: i64,
    lookahead: Option<(i64, i64)>,
) -> BTreeSet<TileId> {
    if radius <= 0 || visible.len() >= cache_capacity {
        return visible.clone();
    }

    let mut buffered = visible.clone();
    for tile in visible {
        let dimension = 1_i64 << u32::from(tile.z);
        let tile_x = i64::from(tile.x);
        let tile_y = i64::from(tile.y);

        for delta_y in -radius..=radius {
            let y = tile_y + delta_y;
            if y < 0 || y >= dimension {
                continue;
            }
            let Ok(y) = u32::try_from(y) else {
                continue;
            };

            for delta_x in -radius..=radius {
                let x = (tile_x + delta_x).rem_euclid(dimension);
                let Ok(x) = u32::try_from(x) else {
                    continue;
                };
                if let Some(neighbor) = TileId::new(tile.z, x, y) {
                    buffered.insert(neighbor);
                }
            }
        }
    }

    // Prediction redistributes the original ring's budget, never grows it.
    let capacity = buffered.len().min(cache_capacity);
    if let Some((delta_x, delta_y)) = lookahead {
        for tile in visible {
            let dimension = 1_i64 << u32::from(tile.z);
            let x = (i64::from(tile.x) + delta_x).rem_euclid(dimension);
            let y = i64::from(tile.y) + delta_y;
            if (0..dimension).contains(&y)
                && let Some(ahead) = TileId::new(tile.z, x as u32, y as u32)
            {
                buffered.insert(ahead);
            }
        }
    }
    if buffered.len() <= capacity {
        return buffered;
    }

    let mut prefetch = buffered.difference(visible).copied().collect::<Vec<_>>();
    prefetch.sort_by(|left, right| {
        tile_center_distance_squared(*left, camera_center)
            .total_cmp(&tile_center_distance_squared(*right, camera_center))
            .then_with(|| left.cmp(right))
    });

    let mut bounded = visible.clone();
    bounded.extend(
        prefetch
            .into_iter()
            .take(capacity.saturating_sub(visible.len())),
    );
    bounded
}

fn tile_center_distance_squared(tile: TileId, camera_center: WorldCoordinate) -> f64 {
    let dimension = 2.0_f64.powi(i32::from(tile.z));
    let tile_x = (f64::from(tile.x) + 0.5) / dimension;
    let tile_y = (f64::from(tile.y) + 0.5) / dimension;
    let raw_x_delta = (tile_x - camera_center.x).abs();
    let x_delta = raw_x_delta.min(1.0 - raw_x_delta);
    let y_delta = tile_y - camera_center.y;

    x_delta * x_delta + y_delta * y_delta
}

fn touch_ready_tiles(
    ready_lru: &mut VecDeque<TileId>,
    ready: &BTreeSet<TileId>,
    visible: &BTreeSet<TileId>,
) {
    ready_lru.retain(|tile| !visible.contains(tile));
    ready_lru.extend(visible.intersection(ready).copied());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_keeps_loaded_parent_tiles_until_replacements_are_ready() {
        let mut runtime = runtime([10.0, 10.0], 3.0, 640.0, 480.0);
        let warm = runtime.frame_plan().unwrap();
        let loaded = warm.requests.iter().copied().collect::<BTreeSet<_>>();
        for tile in &loaded {
            runtime.mark_loaded(*tile);
        }
        runtime.set_view_state(10.0, 10.0, 4.0).unwrap();
        let waiting = runtime.frame_plan().unwrap();
        assert!(waiting.requests.iter().any(|tile| tile.z == 4));
        let fallback = waiting
            .placements
            .iter()
            .find(|placement| placement.tile.z == 3 && loaded.contains(&placement.tile))
            .expect("loaded parent must remain drawable during zoom");
        assert_eq!(fallback.local_size, 1024.0);
        assert!(fallback.visible);
        let replacement = waiting
            .requests
            .iter()
            .find(|tile| {
                waiting
                    .placements
                    .iter()
                    .any(|placement| placement.tile == **tile && placement.visible)
            })
            .copied()
            .unwrap();
        runtime.mark_loaded(replacement);
        let partial = runtime.frame_plan().unwrap();
        let child_index = partial
            .placements
            .iter()
            .position(|placement| placement.tile == replacement)
            .unwrap();
        assert!(
            partial.placements[..child_index]
                .iter()
                .any(|placement| placement.tile.z == 3)
        );
        for tile in waiting.requests {
            runtime.mark_loaded(tile);
        }
        let ready = runtime.frame_plan().unwrap();
        // Loaded parent coverage stays beneath exact children so the browser
        // can crossfade them without a white flash.
        let first_child = ready
            .placements
            .iter()
            .position(|placement| placement.tile.z == 4)
            .unwrap();
        assert!(
            ready.placements[..first_child]
                .iter()
                .any(|p| p.tile.z == 3)
        );
    }

    #[test]
    fn zoom_out_reuses_loaded_children_and_failed_replacements_keep_coverage() {
        let mut runtime = runtime([10.0, 10.0], 4.0, 640.0, 480.0);
        let warm = runtime.frame_plan().unwrap();
        let loaded = warm.requests.iter().copied().collect::<BTreeSet<_>>();
        for tile in &loaded {
            runtime.mark_loaded(*tile);
        }
        runtime.set_view_state(10.0, 10.0, 3.0).unwrap();
        let waiting = runtime.frame_plan().unwrap();
        assert!(
            waiting
                .placements
                .iter()
                .any(|placement| placement.tile.z == 4)
        );
        for tile in &waiting.requests {
            runtime.mark_failed(*tile);
        }
        let failed = runtime.frame_plan().unwrap();
        assert!(
            failed
                .requests
                .iter()
                .all(|tile| !waiting.requests.contains(tile))
        );
        assert!(
            failed
                .placements
                .iter()
                .any(|placement| loaded.contains(&placement.tile))
        );
        for placement in failed
            .placements
            .iter()
            .filter(|placement| placement.tile.z == 4)
        {
            assert_eq!(placement.local_size, 256.0);
        }
        runtime.set_view_state(10.0, 10.0, 4.0).unwrap();
        let returned = runtime.frame_plan().unwrap();
        assert!(
            returned
                .placements
                .iter()
                .all(|placement| placement.tile.z == 4)
        );
        assert!(returned.requests.iter().all(|tile| !loaded.contains(tile)));
    }

    #[test]
    fn fallback_is_deduplicated_and_reprojected_for_world_copies_and_oriented_cameras() {
        for (bearing, pitch) in [(0.0, 0.0), (30.0, 35.0)] {
            let mut runtime = runtime_with_camera([179.9, 0.0], 1.0, bearing, pitch, 1200.0, 400.0);
            for tile in runtime.frame_plan().unwrap().requests {
                runtime.mark_loaded(tile);
            }
            runtime.set_view_state(179.9, 0.0, 2.0).unwrap();
            let plan = runtime.frame_plan().unwrap();
            let fallbacks = plan
                .placements
                .iter()
                .filter(|placement| placement.tile.z == 1)
                .collect::<Vec<_>>();
            assert!(!fallbacks.is_empty());
            let unique = fallbacks
                .iter()
                .map(|placement| (placement.tile, placement.world_copy))
                .collect::<BTreeSet<_>>();
            assert_eq!(unique.len(), fallbacks.len());
            assert!(fallbacks.iter().any(|placement| placement.world_copy == 1));
            for placement in fallbacks {
                // Independent XYZ bounds, transformed into the current local frame.
                let center = project_web_mercator(179.9, 0.0).unwrap();
                let world_x = f64::from(placement.tile.x) / 2.0 + f64::from(placement.world_copy);
                assert!((placement.local_west - (world_x - center.x) * 2048.0).abs() < 1e-9);
                assert_eq!(placement.local_size, 1024.0);
            }
        }
    }

    #[test]
    fn fallback_cache_pressure_preserves_exact_tiles_and_the_hard_capacity() {
        let camera = MapCamera::new(
            10.0,
            10.0,
            3.0,
            0.0,
            0.0,
            ViewportSize::new(640.0, 480.0).unwrap(),
        )
        .unwrap();
        let mut runtime = FlatRasterRuntime::new(
            camera,
            RasterSourceSpec::new(0, 19, 512).unwrap(),
            FlatRasterRuntimeLimits::new(8, 8, 8).unwrap(),
        )
        .unwrap();
        for tile in runtime.frame_plan().unwrap().requests {
            runtime.mark_loaded(tile);
        }
        runtime.set_view_state(10.0, 10.0, 4.0).unwrap();
        let waiting = runtime.frame_plan().unwrap();
        assert!(
            waiting
                .placements
                .iter()
                .any(|placement| placement.tile.z == 3)
        );
        let exact = waiting
            .placements
            .iter()
            .filter(|placement| placement.tile.z == 4 && placement.visible)
            .map(|placement| placement.tile)
            .collect::<BTreeSet<_>>();
        for tile in waiting.requests {
            runtime.mark_loaded(tile);
        }
        let ready = runtime.frame_plan().unwrap();
        assert!(!ready.evictions.is_empty());
        assert!(runtime.ready.len() <= 8);
        assert!(exact.is_subset(&runtime.ready));
        assert!(
            ready
                .placements
                .iter()
                .all(|placement| placement.tile.z == 4)
        );
    }

    #[test]
    fn map_plane_scale_is_only_reported_under_pitch() {
        let screen = ScreenCoordinate { x: 200.0, y: 40.0 };
        let rotated = runtime_with_camera([9.0, 47.4], 8.0, -25.0, 0.0, 400.0, 300.0);
        assert_eq!(rotated.map_plane_scale(screen), Ok(None));

        let pitched = runtime_with_camera([9.0, 47.4], 8.0, -25.0, 50.0, 400.0, 300.0);
        let [a, b, c, d] = pitched.map_plane_scale(screen).unwrap().unwrap();
        // Far up the pitched map a screen pixel covers more than one map-plane pixel.
        assert!((a * d - b * c).abs() > 1.0);
    }

    fn runtime(center: [f64; 2], zoom: f64, width: f64, height: f64) -> FlatRasterRuntime {
        runtime_with_camera(center, zoom, 0.0, 0.0, width, height)
    }

    fn runtime_with_camera(
        center: [f64; 2],
        zoom: f64,
        bearing: f64,
        pitch: f64,
        width: f64,
        height: f64,
    ) -> FlatRasterRuntime {
        let camera = MapCamera::new(
            center[0],
            center[1],
            zoom,
            bearing,
            pitch,
            ViewportSize::new(width, height).unwrap(),
        )
        .unwrap();
        FlatRasterRuntime::new(
            camera,
            RasterSourceSpec::new(0, 19, 512).unwrap(),
            FlatRasterRuntimeLimits::default(),
        )
        .unwrap()
    }

    fn screen_angle_degrees(anchor: ScreenCoordinate, point: ScreenCoordinate) -> f64 {
        (point.y - anchor.y).atan2(point.x - anchor.x).to_degrees()
    }

    #[test]
    fn rotation_keeps_the_anchor_ground_point_fixed_and_turns_content() {
        let anchor = ScreenCoordinate { x: 610.0, y: 170.0 };
        for (bearing, pitch) in [(0.0, 0.0), (35.0, 0.0), (-120.0, 40.0)] {
            let mut runtime =
                runtime_with_camera([13.405, 52.52], 11.0, bearing, pitch, 800.0, 600.0);
            let anchored = runtime.unproject_screen(anchor).unwrap();
            let probe = runtime.project_screen(13.5, 52.55).unwrap();

            runtime.rotate_about(30.0, anchor).unwrap();

            let camera = runtime.camera();
            assert!((camera.bearing - normalize_test_bearing(bearing + 30.0)).abs() < 1e-9);
            assert_eq!(camera.pitch, pitch);
            let anchor_after = runtime
                .project_screen(anchored.longitude, anchored.latitude)
                .unwrap();
            assert!((anchor_after.x - anchor.x).abs() < 1e-6, "{anchor_after:?}");
            assert!((anchor_after.y - anchor.y).abs() < 1e-6, "{anchor_after:?}");
            if pitch == 0.0 {
                // Positive bearing turns content counter-clockwise on screen (y down).
                let probe_after = runtime.project_screen(13.5, 52.55).unwrap();
                let turned =
                    screen_angle_degrees(anchor, probe_after) - screen_angle_degrees(anchor, probe);
                assert!(
                    ((turned + 30.0 + 540.0) % 360.0 - 180.0).abs() < 1e-4,
                    "{turned}"
                );
            }
        }
    }

    fn normalize_test_bearing(bearing: f64) -> f64 {
        let wrapped = bearing.rem_euclid(360.0);
        if wrapped >= 180.0 {
            wrapped - 360.0
        } else {
            wrapped
        }
    }

    #[test]
    fn rotation_about_the_center_keeps_the_center_and_wraps_bearing() {
        let mut runtime = runtime_with_camera([179.9, -33.0], 6.0, 170.0, 0.0, 640.0, 480.0);
        let center = ScreenCoordinate { x: 320.0, y: 240.0 };

        runtime.rotate_about(25.0, center).unwrap();

        let camera = runtime.camera();
        assert!((camera.longitude - 179.9).abs() < 1e-9);
        assert!((camera.latitude + 33.0).abs() < 1e-9);
        assert!((camera.bearing + 165.0).abs() < 1e-9);
        runtime.rotate_about(165.0, center).unwrap();
        assert!(runtime.camera().bearing.abs() < 1e-9);
        assert!(runtime.frame_plan().is_ok());
    }

    #[test]
    fn rotation_rejects_non_finite_input_without_mutating() {
        let mut runtime = runtime([0.0, 0.0], 3.0, 400.0, 300.0);
        let before = runtime.camera();
        assert_eq!(
            runtime.rotate_about(f64::NAN, ScreenCoordinate { x: 1.0, y: 1.0 }),
            Err(FlatRasterRuntimeError::InvalidCamera)
        );
        assert_eq!(
            runtime.rotate_about(
                10.0,
                ScreenCoordinate {
                    x: f64::INFINITY,
                    y: 1.0
                }
            ),
            Err(FlatRasterRuntimeError::InvalidCamera)
        );
        assert_eq!(runtime.camera(), before);
    }

    fn project_local(
        view_projection: [f32; 16],
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    ) -> (f64, f64) {
        let m = view_projection.map(f64::from);
        let clip_x = m[0] * x + m[4] * y + m[12];
        let clip_y = m[1] * x + m[5] * y + m[13];
        let clip_w = m[3] * x + m[7] * y + m[15];
        (
            (clip_x / clip_w + 1.0) * width / 2.0,
            (1.0 - clip_y / clip_w) * height / 2.0,
        )
    }

    #[test]
    fn render_margin_places_the_viewport_exactly_in_the_surface_center() {
        let (width, height, margin) = (800.0, 600.0, 128.0);
        for (bearing, pitch) in [(0.0, 0.0), (30.0, 0.0), (-75.0, 45.0)] {
            let mut plain =
                runtime_with_camera([13.405, 52.52], 11.3, bearing, pitch, width, height);
            let mut surface =
                runtime_with_camera([13.405, 52.52], 11.3, bearing, pitch, width, height);
            surface.set_render_margin(margin).unwrap();
            let plain_plan = plain.frame_plan().unwrap();
            let surface_plan = surface.frame_plan().unwrap();
            assert_eq!(surface_plan.surface_margin, margin);
            assert_eq!(surface_plan.visible_bounds, plain_plan.visible_bounds);
            for (x, y) in [(0.0, 0.0), (-310.0, 145.5), (220.0, -90.0)] {
                let viewport = project_local(
                    plain_plan.render_camera.view_projection,
                    x,
                    y,
                    width,
                    height,
                );
                let in_surface = project_local(
                    surface_plan.render_camera.view_projection,
                    x,
                    y,
                    width + 2.0 * margin,
                    height + 2.0 * margin,
                );
                assert!(
                    (in_surface.0 - (viewport.0 + margin)).abs() < 1e-3,
                    "{bearing} {pitch}"
                );
                assert!(
                    (in_surface.1 - (viewport.1 + margin)).abs() < 1e-3,
                    "{bearing} {pitch}"
                );
            }
        }
    }

    #[test]
    fn overscan_covers_the_margin_only_for_flat_plane_cameras_without_changing_scheduling() {
        let mut plain = runtime_with_camera([13.405, 52.52], 11.3, 20.0, 0.0, 800.0, 600.0);
        let mut surface = runtime_with_camera([13.405, 52.52], 11.3, 20.0, 0.0, 800.0, 600.0);
        surface.set_render_margin(128.0).unwrap();
        let plain_plan = plain.frame_plan().unwrap();
        let surface_plan = surface.frame_plan().unwrap();

        assert!(surface_plan.overscan);
        assert!(!plain_plan.overscan);
        assert_eq!(surface_plan.requests, plain_plan.requests);
        assert_eq!(surface_plan.cancellations, plain_plan.cancellations);
        let visible = surface_plan
            .placements
            .iter()
            .filter(|placement| placement.visible)
            .map(|placement| (placement.tile, placement.world_copy))
            .collect::<Vec<_>>();
        let expected = plain_plan
            .placements
            .iter()
            .map(|placement| (placement.tile, placement.world_copy))
            .collect::<Vec<_>>();
        assert!(expected.iter().all(|tile| visible.contains(tile)));
        assert!(surface_plan.placements.len() >= plain_plan.placements.len());

        // The world center is a z2 tile corner: a 128px margin adds tile columns.
        let mut corner = runtime([0.0, 0.0], 2.0, 800.0, 600.0);
        corner.set_render_margin(128.0).unwrap();
        let corner_plan = corner.frame_plan().unwrap();
        assert!(corner_plan.overscan);
        // x spans world px 496..1552 (4 columns); y spans 596..1452 (rows 1-2).
        assert_eq!(corner_plan.placements.len(), 8);
        assert_eq!(
            corner_plan
                .placements
                .iter()
                .filter(|placement| placement.visible)
                .count(),
            4
        );
        let covers = |x: f64, y: f64| {
            corner_plan.placements.iter().any(|placement| {
                x >= placement.screen_x
                    && x <= placement.screen_x + placement.screen_width
                    && y >= placement.screen_y
                    && y <= placement.screen_y + placement.screen_height
            })
        };
        assert!(covers(-128.0, -128.0) && covers(928.0, 728.0));

        let mut pitched = runtime_with_camera([13.405, 52.52], 11.3, 20.0, 40.0, 800.0, 600.0);
        pitched.set_render_margin(128.0).unwrap();
        let pitched_plan = pitched.frame_plan().unwrap();
        assert!(!pitched_plan.overscan);
        assert!(
            pitched_plan
                .placements
                .iter()
                .all(|placement| placement.visible)
        );
    }

    #[test]
    fn render_margin_rejects_invalid_values_without_mutating() {
        let mut runtime = runtime([0.0, 0.0], 3.0, 400.0, 300.0);
        runtime.set_render_margin(64.0).unwrap();
        for invalid in [-1.0, f64::NAN, f64::INFINITY, MAX_RENDER_MARGIN + 1.0] {
            assert_eq!(
                runtime.set_render_margin(invalid),
                Err(FlatRasterRuntimeError::InvalidCamera)
            );
        }
        assert_eq!(runtime.render_margin(), 64.0);
    }

    #[test]
    fn raster_covering_zoom_rounds_like_maplibre() {
        for (zoom, expected) in [(4.4, 4), (4.5, 5), (4.6, 5), (5.0, 5)] {
            let mut runtime = runtime([10.3, 50.4], zoom, 720.0, 480.0);
            let plan = runtime.frame_plan().unwrap();
            assert!(
                plan.placements
                    .iter()
                    .all(|placement| placement.tile.z == expected),
                "zoom {zoom}"
            );
        }
    }

    #[test]
    fn raster_alignment_snaps_the_center_to_the_pixel_grid_like_maplibre() {
        // MapLibre: dx = x - round(x) (+ half a pixel for odd sizes), wrapped into (-0.5, 0.5].
        let alignment = |width: f64, height: f64| {
            let mut runtime = runtime([10.3, 50.4], 4.6, width, height);
            runtime.frame_plan().unwrap().render_camera.raster_alignment
        };
        let [x, y] = alignment(720.0, 480.0);
        assert!((x - -0.367_926).abs() < 1e-5, "{x}");
        assert!((y - 0.477_415).abs() < 1e-5, "{y}");
        let [x, y] = alignment(721.0, 481.0);
        assert!((x - 0.132_074).abs() < 1e-5, "{x}");
        assert!((y - -0.022_585).abs() < 1e-5, "{y}");
    }

    #[test]
    fn vector_sources_floor_the_covering_zoom_like_maplibre() {
        let camera = MapCamera::new(
            0.0,
            0.0,
            7.6,
            0.0,
            0.0,
            ViewportSize::new(256.0, 256.0).unwrap(),
        )
        .unwrap();
        let zoom = |vector: bool| {
            let source = RasterSourceSpec {
                vector,
                ..RasterSourceSpec::new(0, 14, 512).unwrap()
            };
            let mut runtime =
                FlatRasterRuntime::new(camera, source, FlatRasterRuntimeLimits::default()).unwrap();
            runtime.frame_plan().unwrap().placements[0].tile.z
        };
        assert_eq!((zoom(false), zoom(true)), (8, 7));
    }

    #[test]
    fn source_tile_size_offsets_covering_zoom() {
        let camera = MapCamera::new(
            0.0,
            0.0,
            5.0,
            0.0,
            0.0,
            ViewportSize::new(256.0, 256.0).unwrap(),
        )
        .unwrap();
        let mut runtime = FlatRasterRuntime::new(
            camera,
            RasterSourceSpec::new(0, 19, 256).unwrap(),
            FlatRasterRuntimeLimits::default(),
        )
        .unwrap();
        let plan = runtime.frame_plan().unwrap();

        assert!(
            plan.placements
                .iter()
                .all(|placement| placement.tile.z == 6)
        );
        assert!(
            plan.placements
                .iter()
                .all(|placement| (placement.screen_width - 256.0).abs() < 1e-9)
        );
        assert!(
            plan.placements
                .iter()
                .all(|placement| (placement.screen_height - 256.0).abs() < 1e-9)
        );
    }

    #[test]
    fn raster_frame_exposes_local_plane_without_changing_flat_alignment() {
        let width = 800.0;
        let height = 600.0;
        let mut runtime = runtime([13.405, 52.52], 5.0, width, height);
        let plan = runtime.frame_plan().unwrap();

        assert!(
            plan.render_camera
                .view_projection
                .into_iter()
                .all(f32::is_finite)
        );
        assert!(!plan.placements.is_empty());
        for placement in plan.placements {
            assert!((placement.screen_x - (width * 0.5 + placement.local_west)).abs() < 1e-9);
            assert!((placement.screen_y - (height * 0.5 - placement.local_north)).abs() < 1e-9);
            assert!((placement.screen_width - placement.local_size).abs() < 1e-9);
            assert!((placement.screen_height - placement.local_size).abs() < 1e-9);
        }
    }

    #[test]
    fn oriented_camera_produces_a_finite_conservative_frame() {
        let mut runtime = runtime_with_camera([13.405, 52.52], 8.0, 30.0, 60.0, 800.0, 600.0);
        let plan = runtime.frame_plan().unwrap();

        assert!(!plan.placements.is_empty());
        assert!(
            plan.render_camera
                .view_projection
                .into_iter()
                .all(f32::is_finite)
        );
        assert!(plan.visible_bounds.west.is_finite());
        assert!(plan.visible_bounds.east.is_finite());
        assert!(plan.visible_bounds.south.is_finite());
        assert!(plan.visible_bounds.north.is_finite());
    }

    /// The placements of a camera's frame, as MapLibre names covering tiles (`z/x/y@wrap`).
    fn covered_tiles(
        center: [f64; 2],
        zoom: f64,
        bearing: f64,
        pitch: f64,
        size: [f64; 2],
        source: RasterSourceSpec,
    ) -> (BTreeSet<String>, MapViewportBounds) {
        let camera = MapCamera::new(
            center[0],
            center[1],
            zoom,
            bearing,
            pitch,
            ViewportSize::new(size[0], size[1]).unwrap(),
        )
        .unwrap();
        let mut runtime =
            FlatRasterRuntime::new(camera, source, FlatRasterRuntimeLimits::default()).unwrap();
        let plan = runtime.frame_plan().unwrap();
        let tiles = plan
            .placements
            .iter()
            .map(|placement| {
                let tile = placement.tile;
                format!("{}/{}/{}@{}", tile.z, tile.x, tile.y, placement.world_copy)
            })
            .collect::<BTreeSet<_>>();
        assert_eq!(tiles.len(), plan.placements.len(), "duplicate placements");
        (tiles, plan.visible_bounds)
    }

    fn tile_names(names: &str) -> BTreeSet<String> {
        names.split_whitespace().map(str::to_owned).collect()
    }

    fn assert_bounds(bounds: MapViewportBounds, expected: [f64; 4]) {
        let actual = [bounds.west, bounds.south, bounds.east, bounds.north];
        for (actual, expected) in actual.into_iter().zip(expected) {
            // The shared local camera is `f32`: far horizon corners agree to well under a pixel.
            assert!(
                (actual - expected).abs() < 1.0e-4,
                "{bounds:?} != {expected:?}"
            );
        }
    }

    /// MapLibre 6.16 `coveringTiles` and `getBounds` for the same cameras (#332), from its
    /// `MercatorTransform` with `maxPitch` 85.
    #[test]
    fn oriented_covers_match_maplibre_covering_tiles() {
        let raster = RasterSourceSpec::new(0, 19, 256).unwrap();
        let size = [720.0, 480.0];

        // North-up: the rectangle cover equals MapLibre's frustum cover.
        let (tiles, bounds) = covered_tiles([10.4, 51.2], 5.55, 0.0, 0.0, size, raster);
        assert_eq!(
            tiles,
            tile_names(
                "7/67/42@0 7/67/43@0 7/68/42@0 7/68/43@0 7/66/42@0 7/67/41@0 7/66/43@0 7/68/41@0 \
                 7/66/41@0 7/67/44@0 7/69/42@0 7/68/44@0 7/69/43@0 7/66/44@0 7/69/41@0 7/65/42@0 \
                 7/65/43@0 7/69/44@0 7/65/41@0 7/65/44@0"
            )
        );
        assert_bounds(
            bounds,
            [
                4.997204062640833,
                48.88747799973066,
                15.802795937358155,
                53.401997944899904,
            ],
        );

        // Rotated: frustum culling drops the bounding box's corner tiles.
        let (tiles, _) = covered_tiles([10.4, 51.2], 5.55, 35.0, 0.0, size, raster);
        assert_eq!(
            tiles,
            tile_names(
                "7/67/42@0 7/67/43@0 7/68/42@0 7/68/43@0 7/66/42@0 7/67/41@0 7/66/43@0 7/68/41@0 \
                 7/66/41@0 7/67/44@0 7/69/42@0 7/68/44@0 7/69/43@0 7/65/42@0 7/67/40@0 7/65/43@0 \
                 7/69/44@0 7/65/41@0 7/66/40@0 7/70/42@0"
            )
        );

        // The `pitch` oracle camera, below `maxConstantZoomPitch`: one zoom.
        let (tiles, _) = covered_tiles([10.4, 51.2], 5.55, -20.0, 50.0, size, raster);
        assert_eq!(
            tiles,
            tile_names(
                "7/67/42@0 7/67/43@0 7/68/42@0 7/68/43@0 7/66/42@0 7/67/41@0 7/66/43@0 7/68/41@0 \
                 7/66/41@0 7/67/44@0 7/69/42@0 7/68/44@0 7/69/43@0 7/66/44@0 7/69/41@0 7/65/42@0 \
                 7/67/40@0 7/65/43@0 7/68/40@0 7/65/41@0 7/66/40@0 7/69/40@0 7/65/40@0 7/64/42@0 \
                 7/67/39@0 7/68/39@0 7/64/41@0 7/66/39@0 7/69/39@0 7/64/40@0 7/65/39@0 7/68/38@0 \
                 7/63/41@0 7/69/38@0 7/63/40@0"
            )
        );

        // Above 60°: far tiles come from lower zooms, and the viewport reaches the horizon.
        let (tiles, bounds) = covered_tiles([10.4, 51.2], 5.55, -20.0, 75.0, size, raster);
        assert_eq!(
            tiles,
            tile_names(
                "7/68/42@0 7/68/43@0 7/67/44@0 7/69/42@0 7/69/43@0 7/66/44@0 6/34/20@0 6/33/21@0 \
                 6/33/20@0 6/32/21@0 6/32/20@0 5/17/9@0 5/17/8@0 5/16/9@0 5/15/10@0 5/16/8@0 \
                 4/7/4@0 4/6/4@0 3/4/1@0 3/3/1@0 3/2/1@0 8/136/88@0 8/135/90@0 8/136/89@0 \
                 8/137/88@0 8/137/89@0 8/138/88@0 8/138/89@0"
            )
        );
        assert_bounds(
            bounds,
            [
                -45.127690655607836,
                46.842190402938456,
                22.56520899702403,
                78.5307928737848,
            ],
        );

        // Vector pyramid (floored zoom) at the steepest pitch.
        let vector = RasterSourceSpec {
            vector: true,
            ..RasterSourceSpec::new(0, 14, 512).unwrap()
        };
        let (tiles, bounds) = covered_tiles([9.0, 47.2], 8.0, 30.0, 85.0, [800.0, 600.0], vector);
        assert_eq!(
            tiles,
            tile_names(
                "8/134/90@0 8/135/90@0 7/67/44@0 7/66/44@0 5/17/11@0 5/17/10@0 5/16/10@0 4/9/5@0 \
                 4/8/4@0 9/267/180@0 9/267/181@0 9/268/182@0 10/535/364@0 11/1068/728@0 \
                 11/1069/728@0"
            )
        );
        assert_bounds(
            bounds,
            [
                7.819449576324303,
                45.95151773522383,
                22.31523554751621,
                56.85248107922715,
            ],
        );

        // Across the antimeridian: the eastern world copy keeps its own wrap.
        let (tiles, _) = covered_tiles([179.5, 10.0], 6.2, 90.0, 70.0, size, raster);
        assert_eq!(
            tiles,
            tile_names(
                "7/127/60@0 7/127/59@0 7/127/61@0 6/1/31@1 6/1/30@1 6/1/29@1 6/1/28@1 6/0/31@1 \
                 6/0/30@1 6/0/29@1 5/1/16@1 5/1/15@1 5/1/14@1 5/1/13@1 4/1/8@1 4/1/7@1 4/1/6@1 \
                 8/253/119@0 8/253/120@0 8/253/121@0 8/253/122@0"
            )
        );
    }

    #[test]
    fn a_loaded_vector_tile_replaces_its_ancestor_instead_of_covering_it() {
        let ancestors_drawn = |vector: bool| {
            let mut runtime = runtime_with_camera([8.4, 46.75], 7.6, 0.0, 0.0, 720.0, 480.0);
            runtime.source.vector = vector;
            let load = |runtime: &mut FlatRasterRuntime| {
                for _ in 0..20 {
                    for tile in runtime.frame_plan().unwrap().requests {
                        runtime.mark_loaded(tile);
                    }
                }
                runtime.frame_plan().unwrap().placements
            };
            load(&mut runtime);
            runtime.set_view_state(8.4, 46.75, 9.6).unwrap();
            let placements = load(&mut runtime);
            let deepest = placements.iter().map(|placed| placed.tile.z).max().unwrap();
            placements.iter().any(|placed| placed.tile.z < deepest)
        };
        // Raster tiles fade in over their ancestor.
        assert!(ancestors_drawn(false));
        assert!(!ancestors_drawn(true));
    }

    #[test]
    fn gestures_hold_a_point_above_the_map_plane() {
        // Where a location 1200 m above the center is on screen.
        let height = 1_200.0;
        let on_screen = |runtime: &FlatRasterRuntime, at: GeographicCoordinate| {
            let camera = runtime.camera();
            let frame = camera.local_render_frame().unwrap();
            let pixels =
                height * camera.world_size().unwrap() / circumference_at_latitude(camera.latitude);
            let flat = MapCamera::new(
                camera.longitude,
                camera.latitude,
                camera.zoom,
                0.0,
                0.0,
                camera.viewport,
            )
            .unwrap()
            .project_screen(at.longitude, at.latitude)
            .unwrap();
            let [x, y] = [flat.x - 360.0, 240.0 - flat.y];
            let m = frame.view_projection_elements().map(f64::from);
            let row = |r: usize| m[r] * x + m[4 + r] * y + m[8 + r] * pixels + m[12 + r];
            [
                (row(0) / row(3) + 1.0) * 360.0,
                (1.0 - row(1) / row(3)) * 240.0,
            ]
        };
        for pitch in [0.0, 55.0] {
            let grab = ScreenCoordinate { x: 200.0, y: 330.0 };
            let start = |anchored: bool| {
                let mut runtime = runtime_with_camera([9.0, 47.2], 11.0, 20.0, pitch, 720.0, 480.0);
                runtime.set_anchor_height(if anchored { height } else { 0.0 });
                runtime
            };
            let grabbed = start(true)
                .unproject_anchor(start(true).camera(), grab)
                .unwrap();
            let near = |actual: [f64; 2], expected: [f64; 2]| {
                (actual[0] - expected[0]).hypot(actual[1] - expected[1]) < 0.05
            };
            assert!(near(on_screen(&start(true), grabbed), [200.0, 330.0]));

            let target = ScreenCoordinate { x: 420.0, y: 260.0 };
            let mut panned = start(true);
            panned.pan_between_screen_points(grab, target).unwrap();
            assert!(
                near(on_screen(&panned, grabbed), [420.0, 260.0]),
                "pitch {pitch}"
            );
            let mut flat = start(false);
            flat.pan_between_screen_points(grab, target).unwrap();
            assert!(!near(on_screen(&flat, grabbed), [420.0, 260.0]));

            let mut zoomed = start(true);
            zoomed.zoom_about(0.7, grab, 0.0, 22.0).unwrap();
            assert!(near(on_screen(&zoomed, grabbed), [200.0, 330.0]));
            let mut turned = start(true);
            turned.rotate_about(35.0, grab).unwrap();
            assert!(near(on_screen(&turned, grabbed), [200.0, 330.0]));
        }
    }

    #[test]
    fn terrain_varies_the_covering_zoom_and_lets_raised_ground_into_view() {
        let cover = |pitch: f64, ground: Option<GroundRelief>| {
            let mut runtime = runtime_with_camera([8.4, 46.75], 8.4, 20.0, pitch, 720.0, 480.0);
            runtime.set_ground_relief(ground);
            let tiles: BTreeSet<TileId> = runtime
                .frame_plan()
                .unwrap()
                .placements
                .iter()
                .map(|placement| placement.tile)
                .collect();
            let zooms: BTreeSet<u8> = tiles.iter().map(|tile| tile.z).collect();
            (tiles, zooms)
        };
        let level = GroundRelief { min: 0.0, max: 0.0 };
        // MapLibre mixes zooms on flat ground only above 60° of pitch, on terrain always.
        assert_eq!(cover(55.0, None).1.len(), 1);
        assert!(cover(55.0, Some(level)).1.len() > 1);

        let mountains = GroundRelief {
            min: -2_000.0,
            max: 200_000.0,
        };
        let (flat, _) = cover(55.0, Some(level));
        let (raised, _) = cover(55.0, Some(mountains));
        assert!(raised.len() > flat.len());
        assert!(flat.iter().all(|tile| raised.contains(tile)));
    }

    #[test]
    fn steep_oriented_cover_fills_the_source_minimum_zoom() {
        let source = RasterSourceSpec::new(5, 19, 256).unwrap();
        let (tiles, _) = covered_tiles([10.4, 51.2], 5.55, -20.0, 75.0, [720.0, 480.0], source);
        let zooms = tiles
            .iter()
            .map(|name| name.split('/').next().unwrap().parse::<u8>().unwrap())
            .collect::<BTreeSet<_>>();
        // Far tiles below the source minimum zoom are filled at it, as north-up covers clamp.
        assert_eq!(zooms.first(), Some(&5));
        assert!(zooms.len() > 1, "{zooms:?}");
    }

    #[test]
    fn steep_oriented_regional_cover_stays_inside_the_tileset() {
        let camera = MapCamera::new(
            9.53,
            47.15,
            11.0,
            30.0,
            80.0,
            ViewportSize::new(1360.0, 900.0).unwrap(),
        )
        .unwrap();
        let mut runtime = FlatRasterRuntime::new(
            camera,
            RasterSourceSpec::new(10, 14, 512).unwrap(),
            FlatRasterRuntimeLimits::default(),
        )
        .unwrap();
        let tileset: MapsTileset = serde_json::from_value(serde_json::json!({
            "version": 1, "sourceId": "liechtenstein", "dataRevision": "sha256:fixture",
            "format": "mvt", "schema": {"id": "shortbread", "version": "1.0", "sourceLayers": ["streets"]},
            "transport": {"kind": "pmtiles", "url": "/liechtenstein.pmtiles"},
            "projection": "web-mercator", "scheme": "xyz",
            "bounds": [9.47, 47.04, 9.64, 47.28],
            "minZoom": 10, "maxZoom": 14, "tileSize": 512,
            "attribution": "OSM", "license": "ODbL-1.0", "provenance": "fixture"
        }))
        .unwrap();
        let bounds = tileset.clone();
        runtime.activate_tileset(tileset).unwrap();
        for zoom in [11.0, 4.0, 0.0] {
            runtime
                .set_camera_state(9.53, 47.15, zoom, 30.0, 80.0)
                .unwrap();
            let plan = runtime
                .frame_plan()
                .expect("regional cover must stay bounded");
            assert!(!plan.placements.is_empty());
            assert!(plan.placements.len() <= DEFAULT_MAX_VISIBLE_TILES);
            assert!(
                plan.placements
                    .iter()
                    .all(|p| p.tile.z >= 10 && bounds.covers(p.tile))
            );
        }
    }

    #[test]
    fn steep_oriented_cover_overflow_fails_closed() {
        let camera = MapCamera::new(
            9.0,
            47.2,
            2.0,
            30.0,
            80.0,
            ViewportSize::new(1360.0, 900.0).unwrap(),
        )
        .unwrap();
        let mut runtime = FlatRasterRuntime::new(
            camera,
            RasterSourceSpec::new(10, 14, 512).unwrap(),
            FlatRasterRuntimeLimits::default(),
        )
        .unwrap();
        assert!(matches!(
            runtime.frame_plan(),
            Err(FlatRasterRuntimeError::TileCoverOverflow { limit, .. })
                if limit == DEFAULT_MAX_VISIBLE_TILES
        ));
    }

    #[test]
    fn oriented_pan_preserves_off_center_ground_anchor() {
        let mut runtime = runtime_with_camera([13.405, 52.52], 8.0, 45.0, 35.0, 800.0, 600.0);
        let previous = ScreenCoordinate { x: 640.0, y: 170.0 };
        let current = ScreenCoordinate { x: 710.0, y: 225.0 };
        let before = runtime.unproject_screen(previous).unwrap();

        runtime
            .pan_between_screen_points(previous, current)
            .unwrap();
        let after = runtime.unproject_screen(current).unwrap();

        assert!((before.longitude - after.longitude).abs() < 1.0e-5);
        assert!((before.latitude - after.latitude).abs() < 1.0e-5);
        assert_eq!(runtime.camera().bearing, 45.0);
        assert_eq!(runtime.camera().pitch, 35.0);
    }

    /// A 75° camera: the horizon line is at about y = 76 of a 480 px viewport.
    fn steep_runtime() -> FlatRasterRuntime {
        runtime_with_camera([10.4, 51.2], 5.55, -20.0, 75.0, 720.0, 480.0)
    }

    #[test]
    fn panning_over_the_sky_moves_the_center_by_the_pixel_delta() {
        let mut runtime = steep_runtime();
        let previous = ScreenCoordinate { x: 360.0, y: 10.0 };
        let current = ScreenCoordinate { x: 260.0, y: 50.0 };
        // MapLibre: `setCenter(screenPointToLocation(centerPoint - panDelta))`.
        let expected = runtime
            .unproject_screen(ScreenCoordinate {
                x: 360.0 + 100.0,
                y: 240.0 - 40.0,
            })
            .unwrap();

        runtime
            .pan_between_screen_points(previous, current)
            .unwrap();

        assert!((runtime.camera().longitude - expected.longitude).abs() < 1.0e-9);
        assert!((runtime.camera().latitude - expected.latitude).abs() < 1.0e-9);
    }

    #[test]
    fn a_gesture_crossing_the_horizon_keeps_panning_by_the_pixel_delta() {
        let mut runtime = steep_runtime();
        // The ground point under a pointer in the sky is not one the eye sees.
        let previous = ScreenCoordinate { x: 360.0, y: 40.0 };
        let current = ScreenCoordinate { x: 360.0, y: 140.0 };
        let expected = runtime
            .unproject_screen(ScreenCoordinate { x: 360.0, y: 140.0 })
            .unwrap();

        runtime
            .pan_between_screen_points(previous, current)
            .unwrap();

        assert!((runtime.camera().longitude - expected.longitude).abs() < 1.0e-9);
        assert!((runtime.camera().latitude - expected.latitude).abs() < 1.0e-9);
    }

    #[test]
    fn zooming_over_the_sky_keeps_the_center() {
        let mut runtime = steep_runtime();
        let before = runtime.camera();

        runtime
            .zoom_about(0.5, ScreenCoordinate { x: 360.0, y: 20.0 }, 0.0, 22.0)
            .unwrap();

        assert_eq!(runtime.camera().zoom, 6.05);
        assert_eq!(runtime.camera().longitude, before.longitude);
        assert_eq!(runtime.camera().latitude, before.latitude);
    }

    #[test]
    fn rotating_over_the_sky_keeps_the_center() {
        let mut runtime = steep_runtime();
        let before = runtime.camera();

        runtime
            .rotate_about(10.0, ScreenCoordinate { x: 360.0, y: 20.0 })
            .unwrap();

        assert_eq!(runtime.camera().bearing, -10.0);
        assert_eq!(runtime.camera().longitude, before.longitude);
        assert_eq!(runtime.camera().latitude, before.latitude);
    }

    #[test]
    fn the_ground_below_the_horizon_keeps_its_anchors() {
        let mut runtime = steep_runtime();
        let previous = ScreenCoordinate { x: 300.0, y: 300.0 };
        let current = ScreenCoordinate { x: 340.0, y: 360.0 };
        let before = runtime.unproject_screen(previous).unwrap();

        runtime
            .pan_between_screen_points(previous, current)
            .unwrap();
        let after = runtime.unproject_screen(current).unwrap();

        assert!((before.longitude - after.longitude).abs() < 1.0e-5);
        assert!((before.latitude - after.latitude).abs() < 1.0e-5);
    }

    #[test]
    fn a_frame_carries_the_sky_band_only_with_the_horizon_in_view() {
        let mut flat = runtime_with_camera([10.4, 51.2], 5.55, -20.0, 50.0, 720.0, 480.0);
        assert_eq!(flat.frame_plan().unwrap().sky, None);

        let mut steep = steep_runtime();
        steep
            .set_sky_style(r##"{"sky":{"sky-color":"#102030"}}"##)
            .unwrap();
        let band = steep.frame_plan().unwrap().sky.unwrap();
        assert!((band.horizon_y - 76.0).abs() < 1.0);
        assert!(band.is_visible());
        let fog = steep.frame_plan().unwrap().fog.unwrap();
        assert!(fog.far_y < band.horizon_y);

        // Removing the style's sky leaves a transparent band, the page behind the map.
        steep.set_sky_style("").unwrap();
        assert!(!steep.frame_plan().unwrap().sky.unwrap().is_visible());
        assert_eq!(steep.frame_plan().unwrap().fog, None);
    }

    #[test]
    fn a_frame_carries_a_constant_background_until_it_is_removed() {
        let mut runtime = steep_runtime();
        assert_eq!(runtime.frame_plan().unwrap().background, None);

        runtime
            .set_background_style(r##"{"background-color":"#ff0000"}"##)
            .unwrap();
        assert_eq!(
            runtime.frame_plan().unwrap().background,
            Some([1.0, 0.0, 0.0, 1.0])
        );

        // A rejected color leaves the last accepted one in place.
        assert!(
            runtime
                .set_background_style(r#"{"background-color":[]}"#)
                .is_err()
        );
        assert_eq!(
            runtime.frame_plan().unwrap().background,
            Some([1.0, 0.0, 0.0, 1.0])
        );

        runtime.set_background_style("").unwrap();
        assert_eq!(runtime.frame_plan().unwrap().background, None);
    }

    #[test]
    fn oriented_delta_only_pan_fails_closed() {
        let mut runtime = runtime_with_camera([13.405, 52.52], 8.0, 45.0, 35.0, 800.0, 600.0);

        assert!(matches!(
            runtime.pan_by_pixels(70.0, 55.0),
            Err(FlatRasterRuntimeError::UnsupportedCamera)
        ));
    }

    #[test]
    fn oriented_zoom_preserves_screen_anchor() {
        let mut runtime = runtime_with_camera([13.405, 52.52], 8.0, 25.0, 45.0, 800.0, 600.0);
        let screen = ScreenCoordinate { x: 620.0, y: 240.0 };
        let before = runtime.unproject_screen(screen).unwrap();

        runtime.zoom_about(1.25, screen, 0.0, 20.0).unwrap();
        let after = runtime.unproject_screen(screen).unwrap();

        assert!((before.longitude - after.longitude).abs() < 1.0e-5);
        assert!((before.latitude - after.latitude).abs() < 1.0e-5);
        assert_eq!(runtime.camera().bearing, 25.0);
        assert_eq!(runtime.camera().pitch, 45.0);
    }

    #[test]
    fn fit_bounds_fails_closed_for_oriented_camera() {
        let mut runtime = runtime_with_camera([0.0, 0.0], 5.0, 30.0, 30.0, 800.0, 600.0);

        assert!(matches!(
            runtime.fit_bounds(-10.0, 40.0, 10.0, 50.0, 32.0, 12.0),
            Err(FlatRasterRuntimeError::UnsupportedCamera)
        ));
    }

    #[test]
    fn antimeridian_world_copies_share_one_canonical_request() {
        let mut runtime = runtime([179.9, 0.0], 0.0, 800.0, 400.0);
        let plan = runtime.frame_plan().unwrap();

        assert!(plan.placements.iter().any(|tile| tile.world_copy == 0));
        assert!(plan.placements.iter().any(|tile| tile.world_copy == 1));
        assert_eq!(plan.requests.len(), 1);
        assert_eq!(plan.requests[0], TileId::new(0, 0, 0).unwrap());
    }

    #[test]
    fn moving_view_cancels_pending_tiles_that_are_no_longer_visible() {
        let mut runtime = runtime([-120.0, 20.0], 4.0, 320.0, 240.0);
        let first = runtime.frame_plan().unwrap();
        assert!(!first.requests.is_empty());

        runtime.set_view_state(80.0, -20.0, 4.0).unwrap();
        let second = runtime.frame_plan().unwrap();

        assert!(!second.cancellations.is_empty());
        assert!(
            second
                .cancellations
                .iter()
                .all(|tile| first.requests.contains(tile))
        );
    }

    #[test]
    fn loaded_tiles_are_not_requested_again() {
        let mut runtime = runtime([13.405, 52.52], 5.0, 640.0, 480.0);
        let first = runtime.frame_plan().unwrap();
        let tile = first.requests[0];
        runtime.mark_loaded(tile);

        let second = runtime.frame_plan().unwrap();

        assert!(!second.requests.contains(&tile));
    }

    #[test]
    fn visible_tiles_are_scheduled_before_buffered_prefetch() {
        let mut runtime = runtime([13.405, 52.52], 5.0, 640.0, 480.0);
        let plan = runtime.frame_plan().unwrap();
        let visible = plan
            .placements
            .iter()
            .map(|placement| placement.tile)
            .collect::<BTreeSet<_>>();

        assert!(visible.len() < plan.requests.len());
        assert!(
            plan.requests
                .iter()
                .take(visible.len())
                .all(|tile| visible.contains(tile))
        );
        assert!(
            plan.requests
                .iter()
                .skip(visible.len())
                .any(|tile| !visible.contains(tile))
        );
    }

    #[test]
    fn visible_tiles_preempt_pending_prefetch() {
        let camera = MapCamera::new(
            0.0,
            0.0,
            5.0,
            0.0,
            0.0,
            ViewportSize::new(640.0, 480.0).unwrap(),
        )
        .unwrap();
        let limits = FlatRasterRuntimeLimits::new(64, 64, 4).unwrap();
        let mut runtime =
            FlatRasterRuntime::new(camera, RasterSourceSpec::new(0, 19, 512).unwrap(), limits)
                .unwrap();

        let first = runtime.frame_plan().unwrap();
        let initial_visible = first
            .placements
            .iter()
            .map(|placement| placement.tile)
            .collect::<BTreeSet<_>>();
        assert_eq!(first.requests.len(), 4);
        assert!(
            first
                .requests
                .iter()
                .all(|tile| initial_visible.contains(tile))
        );
        for tile in first.requests {
            runtime.mark_loaded(tile);
        }

        let prefetch = runtime.frame_plan().unwrap();
        assert_eq!(prefetch.requests.len(), 4);
        assert!(
            prefetch
                .requests
                .iter()
                .all(|tile| !initial_visible.contains(tile))
        );

        runtime.set_view_state(6.0, 0.0, 5.0).unwrap();
        let shifted = runtime.frame_plan().unwrap();
        let newly_visible = shifted
            .placements
            .iter()
            .map(|placement| placement.tile)
            .filter(|tile| !initial_visible.contains(tile))
            .collect::<BTreeSet<_>>();

        assert!(!newly_visible.is_empty());
        assert!(
            shifted
                .cancellations
                .iter()
                .any(|tile| prefetch.requests.contains(tile))
        );
        assert!(
            shifted
                .requests
                .iter()
                .all(|tile| newly_visible.contains(tile))
        );
    }

    #[test]
    fn failed_prefetch_retries_when_it_becomes_visible() {
        let mut runtime = runtime([13.405, 52.52], 5.0, 640.0, 480.0);
        let first = runtime.frame_plan().unwrap();
        let visible = first
            .placements
            .iter()
            .map(|placement| placement.tile)
            .collect::<BTreeSet<_>>();
        let prefetched = *first
            .requests
            .iter()
            .find(|tile| !visible.contains(tile))
            .expect("buffered prefetch request");
        runtime.mark_failed(prefetched);

        let dimension = 2.0_f64.powi(i32::from(prefetched.z));
        let center = unproject_web_mercator(WorldCoordinate {
            x: (f64::from(prefetched.x) + 0.5) / dimension,
            y: (f64::from(prefetched.y) + 0.5) / dimension,
        })
        .expect("prefetched tile center");
        runtime
            .set_view_state(center.longitude, center.latitude, f64::from(prefetched.z))
            .unwrap();

        let next = runtime.frame_plan().unwrap();

        assert!(
            next.placements
                .iter()
                .any(|placement| placement.tile == prefetched)
        );
        assert!(next.requests.contains(&prefetched));
    }

    #[test]
    fn prefetched_tile_is_reused_when_it_becomes_visible() {
        let mut runtime = runtime([13.405, 52.52], 5.0, 640.0, 480.0);
        let first = runtime.frame_plan().unwrap();
        let visible = first
            .placements
            .iter()
            .map(|placement| placement.tile)
            .collect::<BTreeSet<_>>();
        let prefetched = *first
            .requests
            .iter()
            .find(|tile| !visible.contains(tile))
            .expect("buffered prefetch request");
        runtime.mark_loaded(prefetched);

        let dimension = 2.0_f64.powi(i32::from(prefetched.z));
        let center = unproject_web_mercator(WorldCoordinate {
            x: (f64::from(prefetched.x) + 0.5) / dimension,
            y: (f64::from(prefetched.y) + 0.5) / dimension,
        })
        .expect("prefetched tile center");
        runtime
            .set_view_state(center.longitude, center.latitude, f64::from(prefetched.z))
            .unwrap();

        let next = runtime.frame_plan().unwrap();

        assert!(
            next.placements
                .iter()
                .any(|placement| placement.tile == prefetched)
        );
        assert!(!next.requests.contains(&prefetched));
    }

    #[test]
    fn cache_eviction_never_requeues_a_buffered_tile_in_the_same_frame() {
        let camera = MapCamera::new(
            0.0,
            0.0,
            5.0,
            0.0,
            0.0,
            ViewportSize::new(640.0, 480.0).unwrap(),
        )
        .unwrap();
        let limits = FlatRasterRuntimeLimits::new(8, 8, 8).unwrap();
        let mut runtime =
            FlatRasterRuntime::new(camera, RasterSourceSpec::new(0, 19, 512).unwrap(), limits)
                .unwrap();

        let first = runtime.frame_plan().unwrap();
        assert_eq!(first.requests.len(), 8);
        for tile in first.requests {
            runtime.mark_loaded(tile);
        }

        runtime.set_view_state(6.0, 0.0, 5.0).unwrap();
        let shifted = runtime.frame_plan().unwrap();
        let new_tile = shifted.requests.first().copied().expect("shifted request");
        runtime.mark_loaded(new_tile);

        let after_load = runtime.frame_plan().unwrap();

        assert!(!after_load.evictions.is_empty());
        assert!(
            after_load
                .evictions
                .iter()
                .all(|tile| !after_load.requests.contains(tile))
        );
    }

    #[test]
    fn prefetch_is_bounded_by_cache_capacity() {
        let camera = MapCamera::new(
            13.405,
            52.52,
            5.0,
            0.0,
            0.0,
            ViewportSize::new(640.0, 480.0).unwrap(),
        )
        .unwrap();
        let visible_count = visible_tile_placements(
            camera,
            RasterSourceSpec::new(0, 19, 512).unwrap(),
            DEFAULT_MAX_VISIBLE_TILES,
            None,
            None,
        )
        .unwrap()
        .into_iter()
        .map(|placement| placement.tile)
        .collect::<BTreeSet<_>>()
        .len();
        let limits =
            FlatRasterRuntimeLimits::new(visible_count, visible_count, DEFAULT_LOAD_CONCURRENCY)
                .unwrap();
        let mut runtime =
            FlatRasterRuntime::new(camera, RasterSourceSpec::new(0, 19, 512).unwrap(), limits)
                .unwrap();

        let plan = runtime.frame_plan().unwrap();

        assert_eq!(
            plan.requests.len(),
            visible_count.min(DEFAULT_LOAD_CONCURRENCY)
        );
        assert!(plan.requests.iter().all(|tile| {
            plan.placements
                .iter()
                .any(|placement| placement.tile == *tile)
        }));
    }

    #[test]
    fn tile_cover_overflow_fails_closed() {
        let camera = MapCamera::new(
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            ViewportSize::new(2000.0, 1000.0).unwrap(),
        )
        .unwrap();
        let limits = FlatRasterRuntimeLimits::new(1, 1, 1).unwrap();
        let mut runtime =
            FlatRasterRuntime::new(camera, RasterSourceSpec::new(0, 19, 256).unwrap(), limits)
                .unwrap();

        assert!(matches!(
            runtime.frame_plan(),
            Err(FlatRasterRuntimeError::TileCoverOverflow { .. })
        ));
    }

    #[test]
    fn regional_tileset_zoom_out_does_not_overflow_uncovered_world() {
        let camera = MapCamera::new(
            9.53,
            47.15,
            4.0,
            0.0,
            0.0,
            ViewportSize::new(1360.0, 900.0).unwrap(),
        )
        .unwrap();
        let mut runtime = FlatRasterRuntime::new(
            camera,
            RasterSourceSpec::new(10, 14, 512).unwrap(),
            FlatRasterRuntimeLimits::default(),
        )
        .unwrap();
        let tileset: MapsTileset = serde_json::from_value(serde_json::json!({
            "version": 1, "sourceId": "liechtenstein", "dataRevision": "sha256:fixture",
            "format": "mvt", "schema": {"id": "shortbread", "version": "1.0", "sourceLayers": ["streets"]},
            "transport": {"kind": "pmtiles", "url": "/liechtenstein.pmtiles"},
            "projection": "web-mercator", "scheme": "xyz",
            "bounds": [9.47, 47.04, 9.64, 47.28],
            "minZoom": 10, "maxZoom": 14, "tileSize": 512,
            "attribution": "OSM", "license": "ODbL-1.0", "provenance": "fixture"
        })).unwrap();
        runtime.activate_tileset(tileset).unwrap();
        for zoom in [4.0, 2.0, 0.0] {
            runtime.set_view_state(9.53, 47.15, zoom).unwrap();
            let plan = runtime
                .frame_plan()
                .expect("regional cover must stay bounded");
            assert!(plan.placements.len() <= DEFAULT_MAX_VISIBLE_TILES);
            assert!(plan.placements.iter().all(|p| p.tile.z == 10));
        }
    }

    #[test]
    fn fit_bounds_centers_and_scales_camera() {
        let mut runtime = runtime([0.0, 0.0], 1.0, 1024.0, 768.0);

        runtime
            .fit_bounds(-10.0, 40.0, 10.0, 50.0, 32.0, 12.0)
            .unwrap();
        let camera = runtime.camera();

        assert!(camera.longitude.abs() < 1e-9);
        assert!((40.0..50.0).contains(&camera.latitude));
        assert!(camera.zoom > 4.0);
        assert!(camera.zoom <= 12.0);
    }

    #[test]
    fn zoom_about_preserves_screen_anchor() {
        let mut runtime = runtime([13.405, 52.52], 5.0, 800.0, 600.0);
        let screen = ScreenCoordinate { x: 620.0, y: 240.0 };
        let before = runtime.unproject_screen(screen).unwrap();

        runtime.zoom_about(1.25, screen, 0.0, 20.0).unwrap();
        let after = runtime.unproject_screen(screen).unwrap();

        assert!((before.longitude - after.longitude).abs() < 1e-9);
        assert!((before.latitude - after.latitude).abs() < 1e-9);
    }
}
