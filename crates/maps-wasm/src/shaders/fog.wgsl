// MapLibre's `fog.fragment.glsl` over flat ground. Without roll the fog depth is linear in the
// screen height: 0 at the viewport center, 1 at the far plane, where the ground ends. Colors are
// premultiplied and blend over the ground. Fragment coordinates run down from the surface top.
struct Fog {
  fog_color: vec4<f32>,
  horizon_color: vec4<f32>,
  // Both in physical pixels of the surface.
  center_y: f32,
  far_y: f32,
  ground_blend: f32,
  horizon_blend: f32,
  opacity: f32,
}

@group(0) @binding(0) var<uniform> fog: Fog;

const GAMMA: vec4<f32> = vec4<f32>(2.2);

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
  if (depth <= fog.ground_blend || depth > 1.0) {
    discard;
  }
  var horizon = 0.0;
  if (fog.horizon_blend < 1.0) {
    horizon = smoothstep(fog.horizon_blend, 1.0, depth);
  }
  let color = pow(
    mix(pow(fog.fog_color, GAMMA), pow(fog.horizon_color, GAMMA), horizon),
    1.0 / GAMMA,
  );
  let density = (depth - fog.ground_blend) / (1.0 - fog.ground_blend);
  return color * density * density * fog.opacity;
}
