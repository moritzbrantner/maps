//! Maps-owned deterministic geographic computation primitives.
//!
//! This crate owns map-domain contracts while reusing lower-level geospatial
//! primitives where they fit. It deliberately contains no browser, rendering,
//! React, MapLibre, or JavaScript runtime concerns.

mod aggregation;
mod background;
mod bounded_runtime;
mod camera_flight;
mod engine;
mod flat_runtime;
mod geojson_vt;
mod line_atlas;
mod line_mesh;
mod matrix_camera;
mod mvt_features;
#[cfg(test)]
mod mvt_test_writer;
mod scenario;
mod sky;
pub mod symbol;
mod temporal;
pub mod terrain;
mod tileset;
mod tileset_diff;
mod tileset_qa;
mod tileset_seam;
mod vector_bucket;
mod vector_tile;
pub use temporal::{
    TEMPORAL_POINT_KEYFRAME_STRIDE, TEMPORAL_POINT_SAMPLE_STRIDE, TemporalPointKeyframe,
    TemporalPointSample, TemporalPointTrackIndex,
};
pub use tileset::{
    MapsTileset, TilesetObservation, TilesetSchema, TilesetTransport, tile_lng_lat_bounds,
};
pub use tileset_diff::{
    MvtDiffCounts, MvtFeatureChange, MvtFeatureChangeKind, MvtLayerDiff, MvtLayerPresence,
    MvtTileDiff, MvtTileDiffError, MvtTileSide, TILESET_DIFF_MAX_CHANGE_PROPERTIES, diff_mvt_tiles,
};
pub use tileset_qa::{
    MvtLayerInspection, MvtTileInspection, TILESET_QA_MAX_PROPERTY_KEYS, TilesetCoverageAudit,
    TilesetCoverageError, TilesetZoomCoverage, audit_tileset_coverage, inspect_mvt_tile,
};
pub use tileset_seam::{
    MvtSeam, MvtSeamCounts, MvtSeamEdge, MvtSeamError, MvtSeamFinding, MvtSeamFindingKind,
    MvtSeamLayer, MvtSeamSide, MvtSeamTolerance, TILESET_SEAM_MAX_FINDING_PROPERTIES,
    check_mvt_seam,
};

use std::collections::BTreeMap;

pub use aggregation::{
    AggregatedMapCluster, AggregatedMapFeature, AggregatedMapPoint, PointAggregationError,
    PointAggregationIndex, PointAggregationOptions, ViewportAggregation, ViewportAggregationQuery,
    VisibleAggregationSummary,
};
pub use background::parse_background_color;
pub use bounded_runtime::BoundedFlatRasterRuntime;
pub use camera_flight::{
    CAMERA_EASE_DEFAULT_DURATION_MS, CAMERA_FLIGHT_CURVE, CAMERA_FLIGHT_SPEED, CameraFlight,
    CameraFlightError, CameraPose, maplibre_default_easing,
};
pub use engine::{
    GeographicCoordinate, MapCamera, MapViewportBounds, ScreenCoordinate, TileId, ViewportSize,
    WorldCoordinate, clamp_mercator_latitude, project_web_mercator, unproject_web_mercator,
    world_size, wrap_longitude,
};
pub use flat_runtime::{
    FlatRasterRuntime, FlatRasterRuntimeError, FlatRasterRuntimeLimits, GroundRelief,
    RasterFramePlan, RasterRenderCamera, RasterSourceSpec, RasterTilePlacement,
};
use geo_core::{BBox, Coordinate};
pub use geojson_vt::{
    GEOJSON_VT_EXTENT, GEOJSON_VT_MAX_ZOOM, GEOJSON_VT_TOLERANCE, GeographicLinePiece,
    SimplifiedLine, TileLinePiece, geographic_line_pieces,
};
pub use line_atlas::{DashEntry, LINE_ATLAS_HEIGHT, LINE_ATLAS_WIDTH, LineAtlas};
pub use line_mesh::{LineCap, LineJoin, LineLayout, LineMesh, LineMeshVertex};
pub use matrix_camera::{MapLocalRenderFrame, MapLocalViewportBounds};
pub use mvt_features::{MvtFeature, MvtGeometryType, MvtLayer, decode_mvt_layers};
pub use scenario::{
    CameraObservation, CameraStateObservation, EngineImplementationIdentity, EngineScenarioError,
    EngineScenarioObservation, ProjectionObservation, ViewportObservation,
    VisibleBoundsObservation, execute_engine_scenario, execute_engine_scenario_json,
};
pub use sky::{FogPass, SkyPaint, SkyPass, SkyStyle, fog_pass, sky_pass};
pub use vector_bucket::{
    VECTOR_FILL_PAINT_ORDER, VECTOR_LINE_GROUP_COUNT, VectorBasemapStyleClass, VectorFillVertex,
    VectorLineVertex, VectorTileBuckets, VectorTilePlacement, build_shortbread_buckets,
    vector_tile_placements,
};
pub use vector_tile::{
    VectorBasemapLine, VectorBasemapLineKind, VectorBasemapPolygon, VectorBasemapPolygonKind,
    VectorBasemapTile, VectorTileError, VectorTilePixel, decode_shortbread_basemap,
    decode_shortbread_basemap_lines, decode_shortbread_tile_pixels,
};

/// Numeric metrics attached to native map points.
pub type MapMetricRecord = BTreeMap<String, f64>;

/// A finite map coordinate in `[longitude, latitude]` order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MapCoordinate {
    pub longitude: f64,
    pub latitude: f64,
}

impl MapCoordinate {
    /// Creates a coordinate when both values are finite.
    #[must_use]
    pub fn new(longitude: f64, latitude: f64) -> Option<Self> {
        Coordinate::new(longitude, latitude).ok()?;
        Some(Self {
            longitude,
            latitude,
        })
    }

    /// Returns this coordinate in `[longitude, latitude]` order.
    #[must_use]
    pub const fn as_array(self) -> [f64; 2] {
        [self.longitude, self.latitude]
    }
}

/// Map viewport bounds in `[west, south, east, north]` order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MapBounds {
    pub west: f64,
    pub south: f64,
    pub east: f64,
    pub north: f64,
}

impl MapBounds {
    /// Creates bounds when every value is finite and the extents are ordered.
    #[must_use]
    pub fn new(values: [f64; 4]) -> Option<Self> {
        let bbox = BBox::new(values).ok()?;
        Some(Self {
            west: bbox.min_lon,
            south: bbox.min_lat,
            east: bbox.max_lon,
            north: bbox.max_lat,
        })
    }

    /// Returns this value in `[west, south, east, north]` order.
    #[must_use]
    pub const fn as_array(self) -> [f64; 4] {
        [self.west, self.south, self.east, self.north]
    }
}

/// Native map data used as input to deterministic map computation.
#[derive(Clone, Debug, PartialEq)]
pub struct MapPoint {
    pub id: Option<String>,
    pub label: Option<String>,
    pub latitude: f64,
    pub longitude: f64,
    pub metrics: MapMetricRecord,
}

impl MapPoint {
    /// Creates a point with no id, label, or metrics.
    #[must_use]
    pub fn new(latitude: f64, longitude: f64) -> Self {
        Self {
            id: None,
            label: None,
            latitude,
            longitude,
            metrics: MapMetricRecord::new(),
        }
    }

    /// Sets an explicit stable point id.
    #[must_use]
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    /// Sets an optional display label.
    #[must_use]
    pub fn with_label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// Adds a numeric metric. Non-finite metrics are removed during normalization.
    #[must_use]
    pub fn with_metric(mut self, key: impl Into<String>, value: f64) -> Self {
        self.metrics.insert(key.into(), value);
        self
    }
}

/// Normalized native map data with a stable string id and finite metrics.
#[derive(Clone, Debug, PartialEq)]
pub struct IndexedMapPoint {
    pub id: String,
    pub label: String,
    pub latitude: f64,
    pub longitude: f64,
    pub metrics: MapMetricRecord,
}

/// Normalizes one point without deciding whether its coordinates are usable.
///
/// The generated id uses the original input index. This preserves stable ids
/// even when an earlier point is later rejected for non-finite coordinates.
#[must_use]
pub fn normalize_map_point(mut point: MapPoint, input_index: usize) -> IndexedMapPoint {
    point.metrics.retain(|_, value| value.is_finite());

    IndexedMapPoint {
        id: point.id.unwrap_or_else(|| input_index.to_string()),
        label: point.label.unwrap_or_default(),
        latitude: point.latitude,
        longitude: point.longitude,
        metrics: point.metrics,
    }
}

/// Normalizes native map points and rejects non-finite coordinates.
#[must_use]
pub fn normalize_map_points(points: impl IntoIterator<Item = MapPoint>) -> Vec<IndexedMapPoint> {
    points
        .into_iter()
        .enumerate()
        .map(|(input_index, point)| normalize_map_point(point, input_index))
        .filter(is_finite_indexed_map_point)
        .collect()
}

/// Computes bounds from finite input points and ignores non-finite points.
#[must_use]
pub fn get_bounds_from_points(points: &[MapPoint]) -> Option<MapBounds> {
    get_bounds_from_coordinates(
        points
            .iter()
            .filter_map(|point| MapCoordinate::new(point.longitude, point.latitude)),
    )
}

/// Computes bounds from finite normalized points.
#[must_use]
pub fn get_bounds_from_indexed_points(points: &[IndexedMapPoint]) -> Option<MapBounds> {
    get_bounds_from_coordinates(
        points
            .iter()
            .filter_map(|point| MapCoordinate::new(point.longitude, point.latitude)),
    )
}

fn is_finite_indexed_map_point(point: &IndexedMapPoint) -> bool {
    MapCoordinate::new(point.longitude, point.latitude).is_some()
}

fn get_bounds_from_coordinates(
    coordinates: impl IntoIterator<Item = MapCoordinate>,
) -> Option<MapBounds> {
    let mut coordinates = coordinates.into_iter();
    let first = coordinates.next()?;
    let mut west = first.longitude;
    let mut south = first.latitude;
    let mut east = first.longitude;
    let mut north = first.latitude;

    for coordinate in coordinates {
        west = west.min(coordinate.longitude);
        south = south.min(coordinate.latitude);
        east = east.max(coordinate.longitude);
        north = north.max(coordinate.latitude);
    }

    MapBounds::new([west, south, east, north])
}
