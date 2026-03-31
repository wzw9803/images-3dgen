// Ping-Pong brush compute shader
// Reads SDF from volumeRead, writes to volumeWrite.
// Also writes color to colorVolWrite when paintColor == 1.

@group(0) @binding(0) var volumeRead:    texture_3d<f32>;
@group(0) @binding(1) var volumeWrite:   texture_storage_3d<r32float,   write>;
@group(0) @binding(2) var colorVolWrite: texture_storage_3d<rgba8unorm, write>;

struct BrushParams {
  hitPoint:    vec3f,
  radius:      f32,
  strength:    f32,     // positive=add (inflate), negative=sub (dig)
  brushType:   u32,     // 0=add/sub, 1=smooth
  paintColor:  u32,     // 1 = write brushColor into colorVol
  brushColor:  vec3f,   // RGB color to paint
  _pad0:       f32,
};
@group(0) @binding(3) var<uniform> params: BrushParams;

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let texSize  = vec3u(textureDimensions(volumeRead));
  if (gid.x >= texSize.x || gid.y >= texSize.y || gid.z >= texSize.z) { return; }

  let voxelF   = vec3f(gid);
  let sizeF    = vec3f(texSize);
  // Map voxel to local space [-1, 1]
  let localPos = (voxelF / (sizeF - 1.0)) * 2.0 - 1.0;

  let dist     = length(localPos - params.hitPoint);
  let current  = textureLoad(volumeRead, gid, 0).r;
  var newVal   = current;

  if (dist < params.radius) {
    let falloff = smoothstep(params.radius, 0.0, dist);

    if (params.brushType == 0u) {
      // Add/Sub: decrease SDF to inflate, increase to dig
      // params.strength > 0 = add material, < 0 = remove material
      newVal = current - params.strength * falloff;
      // Clamp to avoid runaway values
      newVal = clamp(newVal, -2.0, 2.0);

    } else if (params.brushType == 1u) {
      // Smooth: 3×3×3 box blur
      var sum   = 0.0;
      var count = 0.0;
      for (var dz = -1; dz <= 1; dz++) {
        for (var dy = -1; dy <= 1; dy++) {
          for (var dx = -1; dx <= 1; dx++) {
            let nb = vec3i(gid) + vec3i(dx, dy, dz);
            if (all(nb >= vec3i(0)) && all(nb < vec3i(texSize))) {
              sum += textureLoad(volumeRead, vec3u(nb), 0).r;
              count += 1.0;
            }
          }
        }
      }
      let avg = sum / count;
      newVal = mix(current, avg, abs(params.strength) * falloff);
    }

    // Write color if painting
    if (params.paintColor == 1u) {
      textureStore(colorVolWrite, gid, vec4f(params.brushColor, 1.0));
    }
  }

  textureStore(volumeWrite, gid, vec4f(newVal, 0.0, 0.0, 1.0));
}
