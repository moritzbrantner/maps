//! Where a pointer meets 3D terrain (#352): MapLibre 6.23's `raycastTerrain` over the terrain
//! tiles of the last planned frame.

use std::collections::HashSet;

use super::transform::project;
use super::{ReliefPlanner, TILE_EXTENT, TerrainTransform};
use crate::terrain::CoveredTile;

const TARGET_WORLD_STEP_PX: f64 = 4.0;
const MAX_SAMPLES: f64 = 512.0;
const BISECT_EPSILON_WORLD_PX: f64 = 1e-3;
const MAX_BISECTIONS: usize = 40;
/// Keeps the searched heights apart when the terrain is entirely flat, as while DEM tiles load.
const BRACKET_PADDING_M: f64 = 10.0;

/// A point on drawn terrain.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TerrainHit {
    /// Mercator coordinates (0..1 across the world); `x` leaves that range in world copies.
    pub mercator: [f64; 2],
    /// Meters above sea level, exaggerated.
    pub elevation: f64,
}

/// The drawn terrain as the ray samples it.
struct Coverage<'a> {
    planner: &'a ReliefPlanner,
    /// Tile zooms, deepest first: a deeper tile is drawn over a shallower one.
    zooms: Vec<u8>,
    tiles: HashSet<(u8, u32, u32, i32)>,
    exaggeration: f64,
}

impl Coverage<'_> {
    /// The elevation at a Mercator point; `None` outside the drawn tiles. A drawn tile without
    /// DEM data lies at zero, as its mesh does.
    fn sample(&self, x: f64, y: f64) -> Option<f64> {
        if !(0.0..1.0).contains(&y) {
            return None;
        }
        let wrap = x.floor();
        let wrapped = x - wrap;
        self.zooms.iter().find_map(|&z| {
            let scale = f64::from(1_u32 << z);
            let (sx, sy) = (wrapped * scale, y * scale);
            let tile = CoveredTile {
                z,
                x: sx.floor() as u32,
                y: sy.floor() as u32,
                wrap: wrap as i32,
            };
            if !self.tiles.contains(&(z, tile.x, tile.y, tile.wrap)) {
                return None;
            }
            let max = TILE_EXTENT * (1.0 - 1e-12);
            let local = |value: f64| (value.fract() * TILE_EXTENT).min(max);
            Some(
                self.planner
                    .tile_elevation(tile, local(sx), local(sy))
                    .unwrap_or_default()
                    * self.exaggeration,
            )
        })
    }
}

impl ReliefPlanner {
    /// The viewport point (CSS px) of a Mercator point on the ground of the last planned frame,
    /// in the world copy nearest to the camera, with its elevation sampled by a tile of zoom
    /// `z`. `None` without terrain or behind the camera.
    #[must_use]
    pub fn project_on_ground(&self, [x, y]: [f64; 2], z: u8) -> Option<[f64; 2]> {
        let elevation = self.elevation_at([x, y], z)?;
        let (transform, _) = self.drawn.as_ref()?;
        let [center, ..] = transform.center_mercator();
        let x = x + (center - x).round();
        let [clip_x, clip_y, _, w] = project(
            transform.view_projection,
            [
                x * transform.world_size,
                y * transform.world_size,
                elevation,
            ],
        );
        let camera = transform.camera;
        (w > 0.0).then(|| {
            [
                (clip_x / w + 1.0) / 2.0 * camera.width,
                (1.0 - clip_y / w) / 2.0 * camera.height,
            ]
        })
    }

    /// The first point where the ray through a viewport point (CSS px) enters the terrain of
    /// the last planned frame from above; `None` without terrain or when it meets none.
    #[must_use]
    pub fn raycast(&self, point: [f64; 2]) -> Option<TerrainHit> {
        self.raycast_through(&self.drawn.as_ref()?.0, point)
    }

    /// [`Self::raycast`] for another camera over the same drawn terrain.
    pub(super) fn raycast_through(
        &self,
        transform: &TerrainTransform,
        [x, y]: [f64; 2],
    ) -> Option<TerrainHit> {
        let terrain = self.style.terrain?;
        let (_, tiles) = self.drawn.as_ref()?;
        let coverage = Coverage {
            planner: self,
            zooms: {
                let mut zooms: Vec<u8> = tiles.iter().map(|plan| plan.tile.z).collect();
                zooms.sort_unstable_by(|a, b| b.cmp(a));
                zooms.dedup();
                zooms
            },
            tiles: tiles
                .iter()
                .map(|plan| (plan.tile.z, plan.tile.x, plan.tile.y, plan.tile.wrap))
                .collect(),
            exaggeration: terrain.exaggeration,
        };
        let (lowest, highest) = tiles
            .iter()
            .filter_map(|plan| plan.min_max)
            .fold((0.0_f64, 0.0_f64), |(low, high), (min, max)| {
                (low.min(min), high.max(max))
            });
        let (lowest, highest) = (lowest - BRACKET_PADDING_M, highest + BRACKET_PADDING_M);

        // World px and meters along the view ray, from the near to the far plane.
        let camera = transform.camera;
        let clip = [2.0 * x / camera.width - 1.0, 1.0 - 2.0 * y / camera.height];
        let on_ray = |depth: f64| {
            let [x, y, z, w] =
                project(transform.inverse_view_projection, [clip[0], clip[1], depth]);
            [x / w, y / w, z / w]
        };
        let near = on_ray(-1.0);
        let far = on_ray(1.0);
        let delta: [f64; 3] = std::array::from_fn(|axis| far[axis] - near[axis]);
        if !near.iter().chain(&delta).all(|value| value.is_finite()) {
            return None;
        }
        let at = |t: f64| {
            let mercator = [0, 1].map(|axis| (near[axis] + t * delta[axis]) / transform.world_size);
            (mercator, near[2] + t * delta[2])
        };
        let ground = |t: f64| {
            let ([x, y], _) = at(t);
            coverage.sample(x, y)
        };
        let below = |t: f64| ground(t).is_some_and(|elevation| at(t).1 <= elevation);

        // Only the part of the ray between the lowest and the highest ground can meet it.
        let (mut start, mut end) = (0.0_f64, 1.0_f64);
        if delta[2] == 0.0 {
            if !(lowest..=highest).contains(&near[2]) {
                return None;
            }
        } else {
            let high = (highest - near[2]) / delta[2];
            let low = (lowest - near[2]) / delta[2];
            start = start.max(high.min(low));
            end = end.min(high.max(low));
            if start > end {
                return None;
            }
        }
        let length = delta[0].hypot(delta[1]);
        let samples = (length * (end - start) / TARGET_WORLD_STEP_PX)
            .ceil()
            .clamp(1.0, MAX_SAMPLES);
        let mut previous = 0.0;
        // A ray that starts inside a mountain first has to leave it.
        let mut above = !below(0.0);
        for step in 0..=samples as u32 {
            let t = start + (end - start) * f64::from(step) / samples;
            if !above {
                above = !below(t);
            } else if below(t) {
                let (mut low, mut high) = (previous, t);
                for _ in 0..MAX_BISECTIONS {
                    if high - low <= BISECT_EPSILON_WORLD_PX / length {
                        break;
                    }
                    let middle = (low + high) / 2.0;
                    if below(middle) {
                        high = middle;
                    } else {
                        low = middle;
                    }
                }
                let over = |t: f64| ground(t).map(|elevation| at(t).1 - elevation);
                let hit = match (over(low), over(high)) {
                    (Some(above), Some(under)) if above > under => {
                        (low + above * (high - low) / (above - under)).clamp(low, high)
                    }
                    _ => high,
                };
                return Some(TerrainHit {
                    mercator: at(hit).0,
                    elevation: ground(hit).unwrap_or_default(),
                });
            }
            previous = t;
        }
        None
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::terrain::{ReliefStyle, TerrainCamera};

    const STYLE: &str = r#"{"version":8,"terrain":{"source":"dem","exaggeration":2},
        "sources":{"dem":{"type":"raster-dem","tiles":["d"],"tileSize":256,"maxzoom":12}},"layers":[]}"#;

    /// A plane that rises to the east, from 1000 m at the camera center (longitude 9).
    fn slope(planner: &mut ReliefPlanner, meters_per_world: f64) {
        for _ in 0..4 {
            let frame = planner.plan(camera()).unwrap();
            for (source, tile) in frame.wanted {
                let tiles = f64::from(1_u32 << tile.z);
                let mut rgba = Vec::new();
                for _ in 0..32 {
                    for column in 0..32 {
                        let x = (f64::from(tile.x) + (f64::from(column) + 0.5) / 32.0) / tiles;
                        let elevation = 1000.0 + (x - 189.0 / 360.0) * meters_per_world;
                        let value = ((elevation + 10_000.0) * 10.0).round() as u32;
                        rgba.extend([(value >> 16) as u8, (value >> 8) as u8, value as u8, 255]);
                    }
                }
                planner.add_dem_tile(source, tile, 32, &rgba).unwrap();
            }
        }
        planner.plan(camera()).unwrap();
    }

    pub(in crate::terrain) fn camera() -> TerrainCamera {
        TerrainCamera {
            longitude: 9.0,
            latitude: 47.2,
            zoom: 11.0,
            bearing: 20.0,
            pitch: 55.0,
            width: 720.0,
            height: 480.0,
            elevation: 0.0,
            min_elevation_for_current_tile: 0.0,
        }
    }

    pub(in crate::terrain) fn planner(meters_per_world: f64) -> ReliefPlanner {
        let mut planner = ReliefPlanner::default();
        planner.set_style(ReliefStyle::parse(STYLE).unwrap());
        slope(&mut planner, meters_per_world);
        planner
    }

    #[test]
    fn the_center_ray_meets_the_ground_at_the_center() {
        let planner = planner(4_000_000.0);
        let hit = planner.raycast([360.0, 240.0]).unwrap();
        let [x, _] = hit.mercator;
        assert!((x * 360.0 - 180.0 - 9.0).abs() < 1e-5, "{hit:?}");
        assert!((hit.elevation - 2000.0).abs() < 1.0, "{hit:?}");
    }

    #[test]
    fn a_hit_projects_back_to_the_pointer() {
        let planner = planner(4_000_000.0);
        let (transform, _) = planner.drawn.as_ref().unwrap();
        for pointer in [[100.0, 400.0], [650.0, 300.0], [360.0, 150.0]] {
            let hit = planner.raycast(pointer).unwrap();
            // Another world copy of the point is drawn at the nearest one.
            let [x, y] = hit.mercator;
            let ground = planner.project_on_ground([x + 1.0, y], 11).unwrap();
            for (actual, expected) in ground.iter().zip(pointer) {
                assert!((actual - expected).abs() < 0.5, "{ground:?} != {pointer:?}");
            }
            let [x, y] = hit.mercator.map(|value| value * transform.world_size);
            let [cx, cy, _, w] = project(transform.view_projection, [x, y, hit.elevation]);
            let screen = [(cx / w + 1.0) / 2.0 * 720.0, (1.0 - cy / w) / 2.0 * 480.0];
            for (actual, expected) in screen.iter().zip(pointer) {
                assert!(
                    (actual - expected).abs() < 0.01,
                    "{screen:?} != {pointer:?}"
                );
            }
            // And lies on the slope.
            let expected = 2.0 * (1000.0 + (hit.mercator[0] - 189.0 / 360.0) * 4_000_000.0);
            assert!((hit.elevation - expected).abs() < 2.0, "{hit:?} {expected}");
        }
    }

    #[test]
    fn nothing_is_hit_above_the_ground_or_without_terrain() {
        let planner = planner(0.0);
        assert!(planner.raycast([360.0, -2000.0]).is_none());
        let mut flat = ReliefPlanner::default();
        assert!(flat.raycast([360.0, 240.0]).is_none());
        flat.set_style(ReliefStyle::parse(&STYLE.replace(r#""terrain""#, r#""unused""#)).unwrap());
        assert!(flat.raycast([360.0, 240.0]).is_none());
    }
}
