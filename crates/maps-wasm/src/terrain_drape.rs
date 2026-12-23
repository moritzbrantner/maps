//! Draping (#352): map-plane layers drawn into terrain tile targets.
//!
//! Every retained layer draws through a frame matrix composed from the camera's local map plane
//! (see `retained_frame`). A terrain tile target is one more camera over that plane: an
//! orthographic one whose view is the tile's square. The same buffers and pipelines draw there.
#![cfg_attr(
    not(all(
        target_arch = "wasm32",
        target_os = "unknown",
        feature = "wgpu-base-map"
    )),
    allow(dead_code)
)]

use maps_core::terrain::CoveredTile;

use crate::retained_frame::LocalFrame;

/// Steps per terrain tile edge that tell source tiles apart in a target's fingerprint.
const FINGERPRINT_STEPS: f64 = 4096.0;

/// The square of a terrain tile in the local map plane, whose origin is the camera center:
/// `center` in Mercator units (0..1), `world` the world's width in CSS px.
pub(crate) fn terrain_tile_frame(tile: CoveredTile, center: [f64; 2], world: f64) -> LocalFrame {
    let tiles = f64::from(tile.z).exp2();
    LocalFrame {
        west: (f64::from(tile.x) / tiles + f64::from(tile.wrap) - center[0]) * world,
        north: (center[1] - f64::from(tile.y) / tiles) * world,
        size: world / tiles,
    }
}

/// The local map plane as a terrain tile's target sees it, north up.
pub(crate) fn drape_view(target: LocalFrame) -> [f32; 16] {
    let scale = 2.0 / target.size;
    let mut matrix = [0.0_f32; 16];
    matrix[0] = scale as f32;
    matrix[5] = scale as f32;
    matrix[10] = 1.0;
    matrix[12] = (-target.west * scale - 1.0) as f32;
    matrix[13] = (1.0 - target.north * scale) as f32;
    matrix[15] = 1.0;
    matrix
}

/// Whether a source tile covers some of a target; touching edges do not count.
pub(crate) fn overlaps(target: LocalFrame, source: LocalFrame) -> bool {
    let margin = target.size / FINGERPRINT_STEPS;
    source.west + source.size > target.west + margin
        && source.west < target.west + target.size - margin
        && source.north - source.size < target.north - margin
        && source.north > target.north - target.size + margin
}

/// Where a source tile lies in a target, independent of the camera.
pub(crate) fn relative_square(target: LocalFrame, source: LocalFrame) -> [i64; 3] {
    [
        source.west - target.west,
        target.north - source.north,
        source.size,
    ]
    .map(|distance| (distance / target.size * FINGERPRINT_STEPS).round() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::retained_frame::local_frame_matrix;

    const TILE: CoveredTile = CoveredTile {
        z: 2,
        x: 1,
        y: 2,
        wrap: 0,
    };

    fn clip(matrix: [f32; 16], [u, v]: [f32; 2]) -> [f32; 2] {
        [0, 1].map(|row| matrix[row] * u + matrix[4 + row] * v + matrix[12 + row])
    }

    #[test]
    fn a_tile_fills_its_own_target_wherever_the_camera_is() {
        for (center, world) in [([0.5, 0.5], 2048.0), ([0.31, 0.62], 3000.0)] {
            let target = terrain_tile_frame(TILE, center, world);
            let matrix = local_frame_matrix(drape_view(target), target).unwrap();
            for (corner, expected) in [([0.0, 0.0], [-1.0, 1.0]), ([1.0, 1.0], [1.0, -1.0])] {
                for (actual, expected) in clip(matrix, corner).into_iter().zip(expected) {
                    assert!((actual - expected).abs() < 1e-5, "{actual} != {expected}");
                }
            }
        }
    }

    #[test]
    fn a_child_tile_covers_its_quarter_of_the_target() {
        let target = terrain_tile_frame(TILE, [0.4, 0.6], 2048.0);
        let child = |x, y| {
            let tile = CoveredTile { z: 3, x, y, ..TILE };
            terrain_tile_frame(tile, [0.4, 0.6], 2048.0)
        };
        let matrix = local_frame_matrix(drape_view(target), child(3, 4)).unwrap();
        let [west, north] = clip(matrix, [0.0, 0.0]);
        assert!(west.abs() < 1e-5 && (north - 1.0).abs() < 1e-5);
        assert!(overlaps(target, child(3, 4)));
        assert_eq!(relative_square(target, child(3, 4)), [2048, 0, 2048]);
        // Neighbours only touch it.
        assert!(!overlaps(target, child(4, 4)));
        assert!(!overlaps(target, child(3, 3)));
    }

    #[test]
    fn a_wrapped_tile_lies_one_world_away() {
        let wrapped = CoveredTile { wrap: 1, ..TILE };
        let near = terrain_tile_frame(TILE, [0.5, 0.5], 1024.0);
        let far = terrain_tile_frame(wrapped, [0.5, 0.5], 1024.0);
        assert_eq!(far.west - near.west, 1024.0);
        assert_eq!(far.north, near.north);
    }
}
