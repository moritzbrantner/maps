// The color of MapLibre's `fog.fragment.glsl` at a fog depth, 0 at the camera center and 1 at the
// far plane: premultiplied, and transparent up to `ground_blend`. Shared by the fog over flat
// ground (`fog.wgsl`) and on terrain (`terrain.wgsl`).
struct FogPaint {
  fog_color: vec4<f32>,
  horizon_color: vec4<f32>,
  // ground blend, horizon blend, opacity.
  blends: vec4<f32>,
};

const FOG_GAMMA: vec4<f32> = vec4<f32>(2.2);

fn fog_at(depth: f32, paint: FogPaint) -> vec4<f32> {
  let ground_blend = paint.blends.x;
  let horizon_blend = paint.blends.y;
  if (depth <= ground_blend || paint.blends.z <= 0.0) {
    return vec4<f32>(0.0);
  }
  var horizon = 0.0;
  if (horizon_blend < 1.0) {
    horizon = smoothstep(horizon_blend, 1.0, depth);
  }
  let color = pow(
    mix(pow(paint.fog_color, FOG_GAMMA), pow(paint.horizon_color, FOG_GAMMA), horizon),
    1.0 / FOG_GAMMA,
  );
  let density = clamp((depth - ground_blend) / (1.0 - ground_blend), 0.0, 1.0);
  return color * density * density * paint.blends.z;
}
