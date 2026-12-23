//! Hillshade for the Canvas2D fallback (#470): the plan the wgpu relief draws, with every DEM
//! tile shaded on the CPU into pixels the host draws like a raster tile.
//!
//! The Canvas fallback has no depth buffer and keeps the ground flat, so a style's `terrain` is
//! left out of the plan and its hillshade lies on the flat map.

use std::collections::HashMap;

use maps_core::TileId;
use maps_core::terrain::{
    CoveredTile, ReliefPlanner, ReliefStyle, TerrainCamera, TerrainTransform, light_rotation,
    scale, shade_hillshade_tile,
};
use wasm_bindgen::prelude::*;

/// Values per tile of [`MapsReliefFrames::plan`]: layer, z, x, y, revision, light rotation
/// (radians), then the 16 elements of its tile-to-clip matrix. The matrix maps `0..8192` across
/// and `-8192..0` up the tile from its north west corner, the axes of a raster placement.
pub const RELIEF_DRAW_STRIDE: usize = 22;

#[wasm_bindgen]
#[derive(Default)]
pub struct MapsReliefFrames {
    planner: ReliefPlanner,
    wanted: Vec<(usize, TileId)>,
    /// Counts the changes of each DEM tile; a neighbour's arrival changes its border.
    revisions: HashMap<(usize, TileId), u32>,
}

#[wasm_bindgen]
impl MapsReliefFrames {
    #[wasm_bindgen(constructor)]
    pub fn new() -> MapsReliefFrames {
        Self::default()
    }

    /// The MapLibre style JSON whose `raster-dem` sources and `hillshade` layers are drawn.
    #[wasm_bindgen(js_name = setReliefStyle)]
    pub fn set_relief_style(&mut self, json: &str) -> Result<(), JsValue> {
        let mut style = if json.is_empty() {
            ReliefStyle::default()
        } else {
            ReliefStyle::parse(json).map_err(|error| JsValue::from_str(&error))?
        };
        style.terrain = None;
        style.raster = None;
        self.planner.set_style(style);
        self.wanted.clear();
        Ok(())
    }

    /// A decoded `raster-dem` tile: `size × size` straight RGBA.
    #[wasm_bindgen(js_name = uploadDemTile)]
    pub fn upload_dem_tile(
        &mut self,
        source: &str,
        z: u8,
        x: u32,
        y: u32,
        size: usize,
        rgba: &[u8],
    ) -> Result<(), JsValue> {
        let error = |message: &str| JsValue::from_str(message);
        let tile = TileId::new(z, x, y).ok_or_else(|| error("invalid DEM tile"))?;
        let index = self
            .planner
            .style()
            .sources
            .iter()
            .position(|candidate| candidate.id == source)
            .ok_or_else(|| error("unknown relief source"))?;
        self.planner
            .add_dem_tile(index, tile, size, rgba)
            .map_err(|message| error(&message))
    }

    /// Plans the hillshade tiles of a camera (CSS px) on a surface that extends `margin` px
    /// beyond the viewport on every side; see [`RELIEF_DRAW_STRIDE`].
    #[allow(clippy::too_many_arguments)]
    pub fn plan(
        &mut self,
        longitude: f64,
        latitude: f64,
        zoom: f64,
        bearing: f64,
        pitch: f64,
        width: f64,
        height: f64,
        margin: f64,
    ) -> Vec<f64> {
        for key in self.planner.take_dirty() {
            *self.revisions.entry(key).or_default() += 1;
        }
        let frame = self.planner.is_active().then(|| {
            self.planner.plan(TerrainCamera {
                longitude,
                latitude,
                zoom,
                bearing,
                pitch,
                width,
                height,
                elevation: 0.0,
                min_elevation_for_current_tile: 0.0,
            })
        });
        let Some(frame) = frame.flatten() else {
            self.wanted.clear();
            return Vec::new();
        };
        self.wanted = frame.wanted;
        let tiles: usize = frame.hillshade.iter().map(Vec::len).sum();
        let mut packed = Vec::with_capacity(tiles * RELIEF_DRAW_STRIDE);
        let layers = self.planner.style().hillshade.iter().zip(&frame.hillshade);
        for (index, (layer, tiles)) in layers.enumerate() {
            for tile in tiles {
                let revision = TileId::new(tile.z, tile.x, tile.y)
                    .and_then(|id| self.revisions.get(&(layer.source, id)))
                    .copied()
                    .unwrap_or_default();
                packed.extend([
                    index as f64,
                    f64::from(tile.z),
                    f64::from(tile.x),
                    f64::from(tile.y),
                    f64::from(revision),
                    light_rotation(layer, bearing),
                ]);
                let matrix = frame
                    .transform
                    .tile_pos_matrix(tile.z, tile.x, tile.y, tile.wrap, true);
                let matrix = TerrainTransform::surface_clip(matrix, [width, height], margin);
                packed.extend(scale(matrix, [1.0, -1.0, 1.0]));
            }
        }
        packed
    }

    /// Tiles the last plan wanted and did not have, as `"source|z|x|y"`.
    #[wasm_bindgen(js_name = reliefRequests)]
    pub fn relief_requests(&self) -> Vec<String> {
        let sources = &self.planner.style().sources;
        self.wanted
            .iter()
            .filter_map(|(source, tile)| {
                let id = &sources.get(*source)?.id;
                Some(format!("{id}|{}|{}|{}", tile.z, tile.x, tile.y))
            })
            .collect()
    }

    /// Shades a planned tile into `size × size` straight RGBA; empty when it is not loaded.
    pub fn shade(
        &self,
        layer: usize,
        z: u8,
        x: u32,
        y: u32,
        rotation: f64,
        size: usize,
    ) -> Vec<u8> {
        let tile = CoveredTile { z, x, y, wrap: 0 };
        self.planner
            .style()
            .hillshade
            .get(layer)
            .and_then(|layer| {
                let dem = self.planner.dem(layer.source, TileId::new(z, x, y)?)?;
                Some(shade_hillshade_tile(dem, layer, tile, rotation, size))
            })
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STYLE: &str = r#"{"version":8,"terrain":{"source":"dem"},
        "sources":{"dem":{"type":"raster-dem","tiles":["d"],"tileSize":256}},
        "layers":[{"id":"relief","type":"hillshade","source":"dem"}]}"#;

    fn plan(frames: &mut MapsReliefFrames) -> Vec<f64> {
        frames.plan(9.0, 47.2, 8.0, 20.0, 0.0, 720.0, 480.0, 0.0)
    }

    #[test]
    fn asks_for_dem_tiles_then_plans_and_shades_the_loaded_ones() {
        let mut frames = MapsReliefFrames::new();
        assert!(plan(&mut frames).is_empty());
        frames.set_relief_style(STYLE).unwrap();
        assert!(plan(&mut frames).is_empty());
        let request = frames.relief_requests()[0].clone();
        let parts: Vec<u32> = request
            .split('|')
            .skip(1)
            .map(|part| part.parse().unwrap())
            .collect();
        let (z, x, y) = (parts[0] as u8, parts[1], parts[2]);
        assert!(frames.shade(0, z, x, y, 0.0, 8).is_empty());

        // Mapbox encoding: a ramp of 25.6 m per pixel.
        let rgba: Vec<u8> = (0..64).flat_map(|i| [1, 134 + i % 8, 160, 255]).collect();
        frames.upload_dem_tile("dem", z, x, y, 8, &rgba).unwrap();
        let packed = plan(&mut frames);
        assert_eq!(packed.len(), RELIEF_DRAW_STRIDE);
        assert_eq!(
            &packed[..5],
            &[0.0, f64::from(z), f64::from(x), f64::from(y), 1.0]
        );
        assert_eq!(packed[5], 20_f64.to_radians());
        assert!(!frames.relief_requests().contains(&request));
        assert_eq!(frames.shade(0, z, x, y, packed[5], 16).len(), 16 * 16 * 4);

        // A new upload is a new revision.
        frames.upload_dem_tile("dem", z, x, y, 8, &rgba).unwrap();
        assert_eq!(plan(&mut frames)[4], 2.0);
    }
}
