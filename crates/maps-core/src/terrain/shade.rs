//! Hillshade on the CPU, for renderers without a GPU: the prepare and shading passes of
//! `hillshade_prepare.wgsl` and `hillshade.wgsl`, pixel for pixel, including the 8 bits a slope
//! is stored in between them.

use std::f32::consts::{FRAC_PI_2, PI};

use super::dem::DemData;
use super::style::{HillshadeLayer, HillshadeMethod};
use super::{CoveredTile, latitude_of_mercator_y};

/// MapLibre's `getLog2WorldWidth` for the wrapping Mercator world.
pub const LOG2_WORLD_WIDTH: f32 = 25.2562;
/// The lights a hillshade layer may have.
pub const MAX_LIGHTS: usize = 8;

/// The latitudes of a tile's north and south edges (`getTileLatRange`).
#[must_use]
pub fn tile_latitudes(tile: CoveredTile) -> [f64; 2] {
    let tiles = f64::from(1_u32 << tile.z);
    [tile.y, tile.y + 1].map(|y| latitude_of_mercator_y(f64::from(y) / tiles))
}

/// How far the lights turn with the map (radians): they follow the viewport by default.
#[must_use]
pub fn light_rotation(layer: &HillshadeLayer, bearing: f64) -> f64 {
    if layer.viewport_anchor {
        bearing.to_radians()
    } else {
        0.0
    }
}

/// The slopes of a `(dim + 2)²` texture whose texel `(1, 1)` is DEM pixel `(0, 0)`, stored as
/// 8 bits per axis: `hillshade_prepare.wgsl`.
fn slopes(dem: &DemData, zoom: u8) -> Vec<[u8; 2]> {
    let zoom = f32::from(zoom);
    let factor = if zoom < 2.0 {
        0.4
    } else if zoom < 4.5 {
        0.35
    } else {
        0.3
    };
    let exaggeration = if zoom < 15.0 {
        (zoom - 15.0) * factor
    } else {
        0.0
    };
    let scale = dem.dim() as f32 / 2_f32.powf(exaggeration + (3.0 + LOG2_WORLD_WIDTH - zoom));
    // Flat ground is stored as 128/255, which 8 bits hold exactly.
    let store =
        |slope: f32| ((slope * scale / 8.0 + 128.0 / 255.0).clamp(0.0, 1.0) * 255.0).round() as u8;
    let size = dem.dim() as isize + 2;
    let mut texels = Vec::with_capacity((size * size) as usize);
    for y in -1..size - 1 {
        for x in -1..size - 1 {
            let at = |dx: isize, dy: isize| dem.get(x + dx, y + dy) as f32;
            let (a, b, c) = (at(-1, -1), at(0, -1), at(1, -1));
            let (d, f) = (at(-1, 0), at(1, 0));
            let (g, h, i) = (at(-1, 1), at(0, 1), at(1, 1));
            texels.push([
                store((c + f + f + i) - (a + d + d + g)),
                store((g + h + h + i) - (a + b + b + c)),
            ]);
        }
    }
    texels
}

/// Shades a DEM tile into `size × size` pixels of straight RGBA, row 0 at its north edge.
/// `rotation` is [`light_rotation`].
#[must_use]
pub fn shade_hillshade_tile(
    dem: &DemData,
    layer: &HillshadeLayer,
    tile: CoveredTile,
    rotation: f64,
    size: usize,
) -> Vec<u8> {
    let slopes = slopes(dem, tile.z);
    let stride = dem.dim() + 2;
    let slope = |x: usize, y: usize| slopes[y.min(stride - 1) * stride + x.min(stride - 1)];
    let [north, south] = tile_latitudes(tile).map(|latitude| latitude as f32);
    let shader = Shader::new(layer, rotation);
    // Where a pixel's center falls between slope texels, along one axis.
    let texel = |pixel: usize| {
        let position = (pixel as f32 + 0.5) / size as f32 * dem.dim() as f32 + 1.0;
        if layer.nearest {
            (position as usize, 0.0)
        } else {
            ((position - 0.5) as usize, (position - 0.5).fract())
        }
    };
    let mut pixels = Vec::with_capacity(size * size * 4);
    for py in 0..size {
        let (y, ty) = texel(py);
        // Slopes are divided by cos(latitude) of the pixel against Mercator distortion.
        let v = (py as f32 + 0.5) / size as f32;
        let latitude = (north - south) * (1.0 - v) + south;
        let scale = 8.0 / latitude.to_radians().cos();
        for px in 0..size {
            let (x, tx) = texel(px);
            let corners = [
                slope(x, y),
                slope(x + 1, y),
                slope(x, y + 1),
                slope(x + 1, y + 1),
            ];
            let deriv = [0, 1].map(|axis| {
                let [a, b, c, d] = corners.map(|corner| f32::from(corner[axis]));
                let top = a + (b - a) * tx;
                let bottom = c + (d - c) * tx;
                (top + (bottom - top) * ty - 128.0) / 255.0 * scale
            });
            let [r, g, b, a] = shader.color(deriv);
            let straight = |channel: f32| {
                if a > 0.0 {
                    (channel / a * 255.0).round() as u8
                } else {
                    0
                }
            };
            pixels.extend([
                straight(r),
                straight(g),
                straight(b),
                (a * 255.0).round() as u8,
            ]);
        }
    }
    pixels
}

type Color = [f32; 4];

fn weighted(colors: [(Color, f32); 2]) -> Color {
    let [(a, wa), (b, wb)] = colors;
    std::array::from_fn(|channel| a[channel] * wa + b[channel] * wb)
}

struct Light {
    altitude: f32,
    azimuth: f32,
    shadow: Color,
    highlight: Color,
}

impl Light {
    /// The cosine between the light and the ground's normal, before clamping.
    fn incidence(&self, [x, y]: [f32; 2]) -> f32 {
        let (sin_azimuth, cos_azimuth) = (self.azimuth + PI).sin_cos();
        let (sin_altitude, cos_altitude) = self.altitude.sin_cos();
        (sin_altitude - (y * cos_azimuth * cos_altitude - x * sin_azimuth * cos_altitude))
            / (1.0 + x * x + y * y).sqrt()
    }

    /// `basic_hillshade` of this light.
    fn basic(&self, deriv: [f32; 2]) -> Color {
        let shade = self.incidence(deriv).clamp(0.0, 1.0);
        if shade > 0.5 {
            self.highlight.map(|channel| channel * (2.0 * shade - 1.0))
        } else {
            self.shadow.map(|channel| channel * (1.0 - 2.0 * shade))
        }
    }
}

/// `hillshade.wgsl` for one layer.
struct Shader {
    method: HillshadeMethod,
    exaggeration: f32,
    accent: Color,
    lights: Vec<Light>,
}

impl Shader {
    fn new(layer: &HillshadeLayer, rotation: f64) -> Self {
        Self {
            method: layer.method,
            exaggeration: layer.exaggeration as f32,
            accent: layer.accent,
            lights: layer
                .lights
                .iter()
                .take(MAX_LIGHTS)
                .map(|light| Light {
                    altitude: light.altitude as f32,
                    azimuth: (light.direction + rotation) as f32,
                    shadow: light.shadow,
                    highlight: light.highlight,
                })
                .collect(),
        }
    }

    /// The premultiplied color of a slope.
    fn color(&self, deriv: [f32; 2]) -> Color {
        let Some(light) = self.lights.first() else {
            return [0.0; 4];
        };
        let color = if self.method == HillshadeMethod::Standard {
            self.standard(light, deriv)
        } else {
            let [x, y] = deriv.map(|slope| slope * self.exaggeration * 2.0);
            let slope = x.hypot(y).atan();
            match self.method {
                HillshadeMethod::Standard | HillshadeMethod::Basic => light.basic([x, y]),
                HillshadeMethod::Combined => {
                    let angle = light.incidence([x, y]).acos().clamp(0.0, FRAC_PI_2);
                    let strength = slope * 4.0 / PI / PI;
                    weighted([
                        (light.shadow, angle * strength),
                        (light.highlight, (FRAC_PI_2 - angle) * strength),
                    ])
                }
                HillshadeMethod::Igor => {
                    let strength = slope * 2.0 / PI;
                    let aspect = 1.0 - facing(light, [x, y]);
                    weighted([
                        (light.shadow, strength * aspect),
                        (light.highlight, strength * (1.0 - aspect)),
                    ])
                }
                HillshadeMethod::Multidirectional => {
                    let share = 1.0 / self.lights.len() as f32;
                    self.lights.iter().fold([0.0; 4], |sum, light| {
                        weighted([(sum, 1.0), (light.basic([x, y]), share)])
                    })
                }
            }
        };
        color.map(|channel| channel.clamp(0.0, 1.0))
    }

    /// `standard_hillshade`: MapLibre's legacy algorithm.
    fn standard(&self, light: &Light, deriv: [f32; 2]) -> Color {
        let intensity = self.exaggeration;
        let slope = (0.625 * deriv[0].hypot(deriv[1])).atan();
        let scaled = if intensity == 0.5 {
            slope
        } else {
            let base = 1.875 - intensity * 1.75;
            (base.powf(slope) - 1.0) / (base.powf(FRAC_PI_2) - 1.0) * FRAC_PI_2
        };
        let strength = (intensity * 2.0).clamp(0.0, 1.0);
        let shade = facing(light, deriv);
        let shaded = weighted([(light.shadow, 1.0 - shade), (light.highlight, shade)])
            .map(|channel| channel * scaled.sin() * strength);
        let accent = (1.0 - scaled.cos()) * strength;
        weighted([(self.accent, accent * (1.0 - shaded[3])), (shaded, 1.0)])
    }
}

/// How far a slope faces the light: 0 away from it, 1 towards it.
fn facing(light: &Light, [x, y]: [f32; 2]) -> f32 {
    let aspect = if x != 0.0 {
        y.atan2(-x)
    } else if y > 0.0 {
        FRAC_PI_2
    } else {
        -FRAC_PI_2
    };
    (((aspect + light.azimuth + PI) / PI + 0.5).rem_euclid(2.0) - 1.0).abs()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terrain::{DemEncoding, ReliefStyle};

    const TILE: CoveredTile = CoveredTile {
        z: 8,
        x: 134,
        y: 90,
        wrap: 0,
    };

    fn layer(paint: &str) -> HillshadeLayer {
        let style = ReliefStyle::parse(&format!(
            r#"{{"version":8,"sources":{{"dem":{{"type":"raster-dem","tiles":["d"],"tileSize":256}}}},
            "layers":[{{"id":"relief","type":"hillshade","source":"dem","paint":{paint}}}]}}"#
        ))
        .unwrap();
        style.hillshade[0].clone()
    }

    /// A Mapbox-encoded tile of elevations (m).
    fn dem(size: usize, elevation: impl Fn(usize, usize) -> f64) -> DemData {
        let mut rgba = Vec::new();
        for y in 0..size {
            for x in 0..size {
                let value = ((elevation(x, y) + 10_000.0) * 10.0) as u32;
                rgba.extend([(value >> 16) as u8, (value >> 8) as u8, value as u8, 255]);
            }
        }
        DemData::new(size, &rgba, DemEncoding::Mapbox).unwrap()
    }

    fn center(pixels: &[u8], size: usize) -> [u8; 4] {
        let at = (size / 2 * size + size / 2) * 4;
        pixels[at..at + 4].try_into().unwrap()
    }

    #[test]
    fn flat_ground_is_transparent() {
        let flat = dem(16, |_, _| 500.0);
        for method in ["standard", "igor", "combined"] {
            let layer = layer(&format!(r#"{{"hillshade-method":"{method}"}}"#));
            let pixels = shade_hillshade_tile(&flat, &layer, TILE, 0.0, 16);
            assert_eq!(pixels.len(), 16 * 16 * 4);
            assert_eq!(center(&pixels, 16)[3], 0, "{method}");
        }
    }

    #[test]
    fn a_slope_is_lit_from_the_light_and_dark_away_from_it() {
        // The default light shines from the northwest (335°).
        let paint = r##"{"hillshade-shadow-color":"#000000","hillshade-highlight-color":"#ffffff",
            "hillshade-accent-color":"#000000"}"##;
        let north_facing = dem(16, |_, y| 400.0 * y as f64);
        let south_facing = dem(16, |_, y| 400.0 * (16 - y) as f64);
        let layer = layer(paint);
        let lit = center(
            &shade_hillshade_tile(&north_facing, &layer, TILE, 0.0, 16),
            16,
        );
        let dark = center(
            &shade_hillshade_tile(&south_facing, &layer, TILE, 0.0, 16),
            16,
        );
        assert!(lit[0] > 150 && lit[3] > 0, "{lit:?}");
        assert!(dark[0] < 60 && dark[3] > 0, "{dark:?}");
        // Turning the light half around swaps them.
        let turned = shade_hillshade_tile(&south_facing, &layer, TILE, f64::from(PI), 16);
        assert!(center(&turned, 16)[0] > 150);
    }

    #[test]
    fn a_larger_target_interpolates_the_same_slopes() {
        let hill = dem(16, |x, y| {
            3000.0 * ((x as f64 / 3.0).sin() + (y as f64 / 4.0).cos())
        });
        let layer = layer("{}");
        let small = shade_hillshade_tile(&hill, &layer, TILE, 0.0, 16);
        let large = shade_hillshade_tile(&hill, &layer, TILE, 0.0, 48);
        // Every third pixel of the large target sits on a pixel center of the small one.
        for (x, y) in [(4, 4), (8, 11), (12, 6)] {
            let a = small[(y * 16 + x) * 4 + 3];
            let b = large[((y * 3 + 1) * 48 + x * 3 + 1) * 4 + 3];
            assert!(a.abs_diff(b) <= 1, "({x},{y}): {a} != {b}");
        }
    }

    #[test]
    fn lights_follow_the_viewport_only_when_anchored_to_it() {
        assert_eq!(light_rotation(&layer("{}"), 90.0), 90_f64.to_radians());
        let map = layer(r#"{"hillshade-illumination-anchor":"map"}"#);
        assert_eq!(light_rotation(&map, 90.0), 0.0);
    }
}
