// @requires fog_color.wgsl
// MapLibre's fog over flat ground, after `fog_color.wgsl`. Without roll the fog depth is linear
// in the screen height: 0 at the viewport center, 1 at the far plane, where the ground ends.
// Fragment coordinates run down from the surface top.
struct Fog {
  paint: FogPaint,
  // Both in physical pixels of the surface.
  center_y: f32,
  far_y: f32,
}

@group(0) @binding(0) var<uniform> fog: Fog;

@vertex
fn vs_fog(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  var corners = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  return vec4<f32>(corners[index], 0.0, 1.0);
}

@fragment
fn fs_fog(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let depth = (fog.center_y - position.y) / (fog.center_y - fog.far_y);
  if (depth <= fog.paint.blends.x || depth > 1.0) {
    discard;
  }
  return fog_at(depth, fog.paint);
}
