//! Camera gestures over 3D terrain (#352), as MapLibre 6.23 solves them
//! (`handler_manager.ts`, `camera_terrain_utils.ts`, `mercator_camera_solver.ts`).
//!
//! The camera center stands on the ground, so a camera that follows it bobs over every hill it
//! pans across. A gesture therefore holds the center's elevation; the center may then hang above
//! or below the ground until the gesture ends, which puts it back with the camera in place.

use super::transform::{circumference_at_latitude, latitude_of_mercator_y};
use super::{ReliefPlanner, TerrainCamera, TerrainTransform};

/// The plane of a grabbed point must stay below this fraction of the camera's height above the
/// center, or a small pointer move would turn into a huge pan.
const ANCHOR_MAX_CAMERA_HEIGHT_FRACTION: f64 = 0.9;
const RECENTER_PASSES: usize = 3;
const RECENTER_TOLERANCE_M: f64 = 1e-4;
/// How far from the ground a zoom may leave the center and still count as standing on it.
const MAX_CENTER_OFF_TERRAIN_M: f64 = 1.0;

/// A camera center on the ground: the same view as before, seen from the same place.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GroundedCenter {
    pub longitude: f64,
    pub latitude: f64,
    pub zoom: f64,
}

impl ReliefPlanner {
    /// Holds the elevation of the camera center where it is, or lets it follow the ground again.
    pub fn hold_elevation(&mut self, held: bool) {
        self.held = held;
    }

    /// How far (m) the ground under a viewport point (CSS px) lies above the camera center: the
    /// plane a gesture that grabs it is solved on. 0, the center's own plane, where no ground is
    /// drawn, at the viewport center, or for ground too close to the camera to hold. After
    /// [`Self::recenter`] the same ground is measured from the new center.
    #[must_use]
    pub fn anchor_height(&self, point: [f64; 2]) -> f64 {
        let Some((transform, _)) = &self.drawn else {
            return 0.0;
        };
        let camera = transform.camera;
        let from_center = [
            point[0] - camera.width / 2.0,
            point[1] - camera.height / 2.0,
        ];
        if from_center[0].hypot(from_center[1]) < 0.1 {
            return 0.0;
        }
        let camera_height = transform.camera_to_center_distance * camera.pitch.to_radians().cos()
            / transform.pixel_per_meter;
        self.raycast(point)
            .map(|hit| hit.elevation - self.elevation)
            .filter(|height| *height < ANCHOR_MAX_CAMERA_HEIGHT_FRACTION * camera_height)
            .unwrap_or(0.0)
    }

    /// Puts the camera center of the last planned frame onto the ground the camera looks at,
    /// with the camera where it is (`recenterOnTerrain`). `None` when it stands there already,
    /// without terrain, or when the ground is not below the camera.
    pub fn recenter(&mut self) -> Option<GroundedCenter> {
        let (center, elevation) = self.grounded_center()?;
        self.elevation = elevation;
        Some(center)
    }

    /// [`Self::recenter`] before a gesture zooms in by `delta` (`moveCenterOntoTerrain`): a zoom
    /// towards rising ground slows down before it. Ground so far behind the center that the zoom
    /// would jump back is left to the end of the gesture.
    pub fn recenter_for_zoom(&mut self, delta: f64, max_zoom: f64) -> Option<GroundedCenter> {
        let zoom = self.drawn.as_ref()?.0.camera.zoom;
        let (center, elevation) = self.grounded_center()?;
        let ground = self.ground_at(center.longitude, center.latitude, center.zoom)?;
        let keeps_zooming_in = center.zoom > zoom - delta && center.zoom < max_zoom;
        if !keeps_zooming_in || (ground - elevation).abs() >= MAX_CENTER_OFF_TERRAIN_M {
            return None;
        }
        self.elevation = elevation;
        Some(center)
    }

    fn ground_at(&self, longitude: f64, latitude: f64, zoom: f64) -> Option<f64> {
        let (x, y) = super::transform::world_pixels(longitude, latitude, 1.0);
        self.elevation_at([x, y], (zoom + 1e-9).floor().clamp(0.0, 22.0) as u8)
    }

    fn grounded_center(&self) -> Option<(GroundedCenter, f64)> {
        self.style.terrain?;
        let mut transform = self.drawn.as_ref()?.0.clone();
        let mut moved = None;
        for _ in 0..RECENTER_PASSES {
            let camera = transform.camera;
            // The ground the center ray meets; the plane of the center where it meets none.
            let [x, y] = self
                .raycast_through(&transform, [camera.width / 2.0, camera.height / 2.0])
                .map_or_else(
                    || {
                        let [x, y, _] = transform.center_mercator();
                        [x, y]
                    },
                    |hit| hit.mercator,
                );
            let elevation =
                self.ground_at(x * 360.0 - 180.0, latitude_of_mercator_y(y), camera.zoom)?;
            let cos_pitch = camera.pitch.to_radians().cos();
            let altitude = camera.elevation
                + transform.camera_to_center_distance * cos_pitch / transform.pixel_per_meter;
            if elevation >= altitude {
                return moved;
            }
            if (elevation - camera.elevation).abs() <= RECENTER_TOLERANCE_M {
                return moved;
            }
            // Along the view from the camera down to that elevation, in Mercator units at the
            // scale of the old center; the next pass corrects for the new one's.
            let circumference = circumference_at_latitude(camera.latitude);
            let distance = (altitude - elevation) / cos_pitch / circumference;
            let (sin_pitch, bearing) =
                (camera.pitch.to_radians().sin(), camera.bearing.to_radians());
            let [eye_x, eye_y, _] = transform.camera_mercator();
            let center_x = eye_x + distance * sin_pitch * bearing.sin();
            let center_y = eye_y - distance * sin_pitch * bearing.cos();
            let grounded = GroundedCenter {
                longitude: center_x.rem_euclid(1.0) * 360.0 - 180.0,
                latitude: latitude_of_mercator_y(center_y),
                zoom: (transform.camera_to_center_distance / distance / 512.0).log2(),
            };
            transform = TerrainTransform::new(TerrainCamera {
                longitude: grounded.longitude,
                latitude: grounded.latitude,
                zoom: grounded.zoom,
                elevation,
                ..camera
            })?;
            moved = Some((grounded, elevation));
        }
        moved
    }
}

#[cfg(test)]
mod tests {
    use super::super::raycast::tests::{camera, planner};
    use super::*;

    /// Meters per world width of the test slope, which `planner` doubles by its exaggeration.
    const SLOPE: f64 = 4_000_000.0;

    /// The camera's place: Mercator x, y and altitude in meters.
    fn eye(transform: &TerrainTransform) -> [f64; 3] {
        let [x, y, _] = transform.camera_mercator();
        let camera = transform.camera;
        let height = transform.camera_to_center_distance * camera.pitch.to_radians().cos()
            / transform.pixel_per_meter;
        [x, y, camera.elevation + height]
    }

    #[test]
    fn a_held_center_keeps_its_elevation_and_ends_on_the_ground_with_the_camera_in_place() {
        let mut planner = planner(SLOPE);
        assert!(
            planner.recenter().is_none(),
            "the center stands on the ground"
        );

        planner.hold_elevation(true);
        let east = TerrainCamera {
            longitude: 9.05,
            ..camera()
        };
        let held = planner.plan(east).unwrap().transform;
        assert!((held.camera.elevation - 2000.0).abs() < 1.0);

        let center = planner.recenter().unwrap();
        planner.hold_elevation(false);
        let grounded = planner
            .plan(TerrainCamera {
                longitude: center.longitude,
                latitude: center.latitude,
                zoom: center.zoom,
                ..east
            })
            .unwrap()
            .transform;
        // The ground rises to the east, so the center is higher and the zoom larger.
        assert!(grounded.camera.elevation > held.camera.elevation + 500.0);
        assert!(center.zoom > east.zoom);
        let ([x0, y0, z0], [x1, y1, z1]) = (eye(&held), eye(&grounded));
        let meters = circumference_at_latitude(47.2);
        assert!((x1 - x0).abs() * meters < 5.0, "{x0} {x1}");
        assert!((y1 - y0).abs() * meters < 5.0, "{y0} {y1}");
        assert!((z1 - z0).abs() < 5.0, "{z0} {z1}");
    }

    #[test]
    fn a_zoom_moves_the_center_to_nearby_ground_only() {
        let mut planner = planner(SLOPE);
        planner.hold_elevation(true);
        planner
            .plan(TerrainCamera {
                longitude: 9.05,
                ..camera()
            })
            .unwrap();
        assert!(
            planner.recenter_for_zoom(0.2, 11.0).is_none(),
            "past the maximum zoom"
        );
        let point = [600.0, 300.0];
        let hit = planner.raycast(point).unwrap();
        assert!(planner.recenter_for_zoom(0.2, 22.0).is_some());
        // The same ground, from the center's new elevation.
        let height = planner.anchor_height(point);
        assert!((height - (hit.elevation - planner.center_elevation())).abs() < 1e-6);
        // Falling ground: the center would have to zoom out by more than the zoom goes in.
        planner
            .plan(TerrainCamera {
                longitude: 8.95,
                ..camera()
            })
            .unwrap();
        assert!(planner.recenter_for_zoom(0.01, 22.0).is_none());
    }

    #[test]
    fn a_grabbed_point_is_as_high_as_its_ground() {
        let planner = planner(SLOPE);
        let point = [600.0, 300.0];
        let hit = planner.raycast(point).unwrap();
        let height = planner.anchor_height(point);
        assert!((height - (hit.elevation - 2000.0)).abs() < 1.0, "{height}");
        assert!(height.abs() > 100.0);
        assert_eq!(planner.anchor_height([360.0, 240.0]), 0.0);
        assert_eq!(planner.anchor_height([360.0, -2000.0]), 0.0);
        assert_eq!(ReliefPlanner::default().anchor_height(point), 0.0);
    }
}
