// ── Vertex shader: full-screen quad ─────────────────────────────────────────
struct VSOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VSOut {
  var pos = array<vec2f, 4>(
    vec2f(-1.0, -1.0),
    vec2f( 1.0, -1.0),
    vec2f(-1.0,  1.0),
    vec2f( 1.0,  1.0),
  );
  var out: VSOut;
  out.pos = vec4f(pos[vi], 0.0, 1.0);
  out.uv  = pos[vi] * 0.5 + 0.5;
  return out;
}

// ── Uniforms ─────────────────────────────────────────────────────────────────
struct Uniforms {
  camPos:       vec3f,
  _pad0:        f32,
  camRight:     vec3f,
  _pad1:        f32,
  camUp:        vec3f,
  _pad2:        f32,
  camFwd:       vec3f,
  _pad3:        f32,
  aspect:       f32,
  fov:          f32,
  renderMode:   u32,   // 0=beauty 1=depth 2=normal
  time:         f32,
  matcap:       u32,   // 0 or 1
  colorBlend:   f32,   // 0=use mapColor, 1=use colorVol fully
  nmEnabled:    u32,   // 0=off 1=on (normal map)
  nmUVScale:    f32,   // triplanar UV scale for normal map
  // ── Brush cursor (world space) ──────────────────────────────────────────
  brushPos:     vec3f,
  brushRadius:  f32,
  brushActive:  u32,   // 0=hidden 1=show ring
  brushInvert:  u32,   // 0=add(orange) 1=sub(blue)
  nmStrength:   f32,   // normal map perturbation strength
  _pad4:        f32,
};
@group(0) @binding(0) var<uniform> u: Uniforms;

// ── 3D sculpt volume ──────────────────────────────────────────────────────────
@group(1) @binding(0) var volumeTex: texture_3d<f32>;
// r32float is unfilterable — we implement trilinear interpolation manually.

// ── MatCap texture ────────────────────────────────────────────────────────────
@group(2) @binding(0) var matcapTex: texture_2d<f32>;
@group(2) @binding(1) var matcapSmp: sampler;

// ── Color volume + uploaded textures + normal map ────────────────────────────
@group(3) @binding(0) var colorVolTex:      texture_3d<f32>;   // brush-painted color (rgba8)
@group(3) @binding(1) var colorVolSmp:      sampler;
@group(3) @binding(2) var uploadedColorTex: texture_2d<f32>;   // user-uploaded color image
@group(3) @binding(3) var uploadedColorSmp: sampler;
@group(3) @binding(4) var normalMapTex:     texture_2d<f32>;   // user-uploaded normal map
@group(3) @binding(5) var normalMapSmp:     sampler;

// Dummy reads to prevent dead-code elimination of bind groups
fn _dummyKeepBindings() {
  _ = textureLoad(volumeTex, vec3u(64u), 0).r;
  _ = textureSampleLevel(colorVolTex, colorVolSmp, vec3f(0.5), 0.0);
  _ = textureSampleLevel(uploadedColorTex, uploadedColorSmp, vec2f(0.5), 0.0);
  _ = textureSampleLevel(normalMapTex, normalMapSmp, vec2f(0.5), 0.0);
}

// ── SDF primitives ───────────────────────────────────────────────────────────
fn sdSphere(p: vec3f, r: f32) -> f32 { return length(p) - r; }

fn sdBox(p: vec3f, b: vec3f) -> f32 {
  let q = abs(p) - b;
  return length(max(q, vec3f(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
}

fn sdTorus(p: vec3f, t: vec2f) -> f32 {
  let q = vec2f(length(p.xz) - t.x, p.y);
  return length(q) - t.y;
}

fn opUnion     (d1: f32, d2: f32) -> f32 { return min(d1, d2); }
fn opSubtract  (d1: f32, d2: f32) -> f32 { return max(-d1, d2); }
fn opIntersect (d1: f32, d2: f32) -> f32 { return max(d1, d2); }
fn opSmoothUnion(d1: f32, d2: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (d2 - d1) / k, 0.0, 1.0);
  return mix(d2, d1, h) - k * h * (1.0 - h);
}

fn rotateX(p: vec3f, a: f32) -> vec3f {
  let s = sin(a); let c = cos(a);
  return vec3f(p.x, c*p.y - s*p.z, s*p.y + c*p.z);
}
fn rotateY(p: vec3f, a: f32) -> vec3f {
  let s = sin(a); let c = cos(a);
  return vec3f(c*p.x + s*p.z, p.y, -s*p.x + c*p.z);
}
fn rotateZ(p: vec3f, a: f32) -> vec3f {
  let s = sin(a); let c = cos(a);
  return vec3f(c*p.x - s*p.y, s*p.x + c*p.y, p.z);
}

// ── Trilinear volume sampler ──────────────────────────────────────────────────
fn sampleVolTri(uvw: vec3f) -> f32 {
  let SZ  = 128u;
  let tc  = uvw * f32(SZ - 1u);
  let SZi = i32(SZ - 1u);
  let ix0 = clamp(i32(tc.x),      0i, SZi);
  let iy0 = clamp(i32(tc.y),      0i, SZi);
  let iz0 = clamp(i32(tc.z),      0i, SZi);
  let ix1 = clamp(i32(tc.x) + 1i, 0i, SZi);
  let iy1 = clamp(i32(tc.y) + 1i, 0i, SZi);
  let iz1 = clamp(i32(tc.z) + 1i, 0i, SZi);
  let tc0 = vec3u(u32(ix0), u32(iy0), u32(iz0));
  let tc1 = vec3u(u32(ix1), u32(iy1), u32(iz1));
  let f   = fract(tc);

  let v000 = textureLoad(volumeTex, vec3u(tc0.x, tc0.y, tc0.z), 0).r;
  let v100 = textureLoad(volumeTex, vec3u(tc1.x, tc0.y, tc0.z), 0).r;
  let v010 = textureLoad(volumeTex, vec3u(tc0.x, tc1.y, tc0.z), 0).r;
  let v110 = textureLoad(volumeTex, vec3u(tc1.x, tc1.y, tc0.z), 0).r;
  let v001 = textureLoad(volumeTex, vec3u(tc0.x, tc0.y, tc1.z), 0).r;
  let v101 = textureLoad(volumeTex, vec3u(tc1.x, tc0.y, tc1.z), 0).r;
  let v011 = textureLoad(volumeTex, vec3u(tc0.x, tc1.y, tc1.z), 0).r;
  let v111 = textureLoad(volumeTex, vec3u(tc1.x, tc1.y, tc1.z), 0).r;

  let v00 = mix(v000, v100, f.x);
  let v10 = mix(v010, v110, f.x);
  let v01 = mix(v001, v101, f.x);
  let v11 = mix(v011, v111, f.x);
  return mix(mix(v00, v10, f.y), mix(v01, v11, f.y), f.z);
}

// ── Sculpt volume SDF ────────────────────────────────────────────────────────
fn sdSculptVolume(p: vec3f, bounds: f32) -> f32 {
  let dBox = sdBox(p, vec3f(bounds));
  if (dBox > 0.05) { return dBox; }
  let local = clamp(p / bounds, vec3f(-1.0), vec3f(1.0));
  let uvw   = local * 0.5 + 0.5;
  return sampleVolTri(uvw);
}

// ── Triplanar color sampler (2D texture) ─────────────────────────────────────
fn triplanarColor(p: vec3f, n: vec3f, uvScale: f32, tex: texture_2d<f32>, smp: sampler) -> vec3f {
  let blendWeights = pow(abs(n), vec3f(4.0));
  let bw = blendWeights / (blendWeights.x + blendWeights.y + blendWeights.z + 0.001);
  let cX = textureSampleLevel(tex, smp, p.yz * uvScale, 0.0).rgb;
  let cY = textureSampleLevel(tex, smp, p.xz * uvScale, 0.0).rgb;
  let cZ = textureSampleLevel(tex, smp, p.xy * uvScale, 0.0).rgb;
  return cX * bw.x + cY * bw.y + cZ * bw.z;
}

// ── Triplanar normal map sampler ─────────────────────────────────────────────
fn triplanarNormal(p: vec3f, n: vec3f, uvScale: f32) -> vec3f {
  let blendWeights = pow(abs(n), vec3f(4.0));
  let bw = blendWeights / (blendWeights.x + blendWeights.y + blendWeights.z + 0.001);
  let nX = textureSampleLevel(normalMapTex, normalMapSmp, p.yz * uvScale, 0.0).rgb * 2.0 - 1.0;
  let nY = textureSampleLevel(normalMapTex, normalMapSmp, p.xz * uvScale, 0.0).rgb * 2.0 - 1.0;
  let nZ = textureSampleLevel(normalMapTex, normalMapSmp, p.xy * uvScale, 0.0).rgb * 2.0 - 1.0;
  return normalize(nX * bw.x + nY * bw.y + nZ * bw.z);
}

// ── map() placeholder — injected by wgslCompiler.ts ──────────────────────────
// NOTE: map() is injected by the JS compiler below this point.

fn calcNormal(p: vec3f) -> vec3f {
  let e = 0.0005;
  return normalize(vec3f(
    map(p + vec3f(e,0,0)) - map(p - vec3f(e,0,0)),
    map(p + vec3f(0,e,0)) - map(p - vec3f(0,e,0)),
    map(p + vec3f(0,0,e)) - map(p - vec3f(0,0,e)),
  ));
}

fn calcAO(p: vec3f, n: vec3f) -> f32 {
  var ao = 0.0;
  for (var i = 1; i <= 5; i++) {
    let d = 0.12 * f32(i);
    ao += (d - map(p + n * d)) / pow(2.0, f32(i));
  }
  return clamp(1.0 - ao, 0.0, 1.0);
}

// ── Brush cursor ring ─────────────────────────────────────────────────────────
fn brushRing(p: vec3f, n: vec3f) -> f32 {
  if (u.brushActive == 0u) { return 0.0; }
  let toCenter   = p - u.brushPos;
  let projNormal = dot(toCenter, n);
  if (abs(projNormal) > u.brushRadius * 0.4) { return 0.0; }
  let tangDist = length(toCenter - n * projNormal);
  return smoothstep(0.03, 0.0, abs(tangDist - u.brushRadius));
}

struct FragOut {
  @location(0) color: vec4f,
  @location(1) depth: vec4f,
};

@fragment
fn fs_main(in: VSOut) -> FragOut {
  if (u.renderMode > 1000u) { _dummyKeepBindings(); }

  // ── Ray ──────────────────────────────────────────────────────────────────
  let ndc     = in.uv * 2.0 - 1.0;
  let tanH    = tan(u.fov * 0.5 * 3.14159265 / 180.0);
  let rdLocal = normalize(vec3f(ndc.x * u.aspect * tanH, ndc.y * tanH, 1.0));
  let rd = normalize(u.camRight * rdLocal.x + u.camUp * rdLocal.y + u.camFwd * rdLocal.z);
  let ro = u.camPos;

  // ── March ─────────────────────────────────────────────────────────────────
  // Near/inside the sculpt volume the stored SDF values are not exact distances
  // (brush strokes modify individual voxels, breaking the Eikonal property).
  // Cap the step size inside the volume so the ray cannot overshoot thin features.
  var dO  = 0.0;
  var hit = false;
  for (var i = 0; i < 320; i++) {
    let p  = ro + rd * dO;
    var dS = map(p);
    if (abs(dS) < 0.001) { hit = true; break; }
    // Inside / near the sculpt volume box: use small, safe steps
    let volDist = sdBox(p, vec3f(2.1));
    if (volDist < 0.15) { dS = min(dS, 0.04); }
    dO += dS;
    if (dO > 60.0) { break; }
  }

  var out: FragOut;

  if (!hit) {
    let t  = 0.5 * (rd.y + 1.0);
    let bg = mix(vec3f(0.07, 0.08, 0.11), vec3f(0.13, 0.15, 0.21), t);
    out.color = vec4f(bg, 1.0);
    out.depth = vec4f(1.0, 0.0, 0.0, 1.0);
    return out;
  }

  let p = ro + rd * dO;
  var n = calcNormal(p);

  // ── Apply normal map (triplanar) ──────────────────────────────────────────
  if (u.nmEnabled == 1u) {
    let nmSample = triplanarNormal(p, n, u.nmUVScale);
    n = normalize(mix(n, nmSample, u.nmStrength));
  }

  // ── Depth pass ────────────────────────────────────────────────────────────
  if (u.renderMode == 1u) {
    let d = clamp(1.0 - dO / 60.0, 0.0, 1.0);
    out.color = vec4f(vec3f(d), 1.0);
    out.depth = vec4f(d, 0.0, 0.0, 1.0);
    return out;
  }

  // ── Normal pass ───────────────────────────────────────────────────────────
  if (u.renderMode == 2u) {
    out.color = vec4f(n * 0.5 + 0.5, 1.0);
    out.depth = vec4f(n * 0.5 + 0.5, 1.0);
    return out;
  }

  // ── MatCap pass ───────────────────────────────────────────────────────────
  if (u.matcap == 1u) {
    let viewN = normalize(vec3f(dot(n, u.camRight), dot(n, u.camUp), dot(n, u.camFwd)));
    let mcUV  = viewN.xy * 0.5 + 0.5;
    var mcCol = textureSampleLevel(matcapTex, matcapSmp, mcUV, 0.0).rgb;

    let ring = brushRing(p, n);
    if (ring > 0.0) {
      let ringCol = select(vec3f(1.0, 0.45, 0.1), vec3f(0.2, 0.6, 1.0), u.brushInvert == 1u);
      mcCol = mix(mcCol, ringCol, ring * 0.9);
    }

    out.color = vec4f(mcCol, 1.0);
    out.depth = vec4f(clamp(1.0 - dO / 60.0, 0.0, 1.0), 0.0, 0.0, 1.0);
    return out;
  }

  // ── Beauty pass ───────────────────────────────────────────────────────────
  // Base color: blend parametric mapColor, color volume, and uploaded texture
  let paramCol = mapColor(p);

  // Sample brush-painted color volume
  let volUVW  = clamp(p / 2.0, vec3f(-1.0), vec3f(1.0)) * 0.5 + 0.5;
  let volCol  = textureSampleLevel(colorVolTex, colorVolSmp, volUVW, 0.0).rgb;

  // Blend: start from parametric color, mix in painted color (non-zero alpha areas)
  var base = mix(paramCol, volCol, u.colorBlend);

  // Uploaded color texture (triplanar)
  if (u.matcap == 2u) {  // reuse matcap==2 as "colorTex enabled" flag
    let texCol = triplanarColor(p, n, u.nmUVScale, uploadedColorTex, uploadedColorSmp);
    base = mix(base, texCol, u.colorBlend);
  }

  let L1    = normalize(vec3f(2.0,  4.0,  3.0));
  let L2    = normalize(vec3f(-3.0, 1.5, -2.0));
  let diff1 = max(dot(n, L1), 0.0);
  let diff2 = max(dot(n, L2), 0.0) * 0.35;
  let V     = normalize(ro - p);
  let H     = normalize(L1 + V);
  let spec  = pow(max(dot(n, H), 0.0), 48.0) * 0.55;
  let ao    = calcAO(p, n);
  let rim   = pow(1.0 - max(dot(n, V), 0.0), 3.0) * 0.25;

  var col = base * (diff1 + diff2 + 0.18) * ao
          + vec3f(spec)
          + vec3f(rim * 0.4, rim * 0.5, rim * 0.9);
  col = col / (col + 0.8);
  col = pow(max(col, vec3f(0.0)), vec3f(1.0 / 2.2));

  let ring = brushRing(p, n);
  if (ring > 0.0) {
    let ringCol = select(vec3f(1.0, 0.45, 0.1), vec3f(0.2, 0.6, 1.0), u.brushInvert == 1u);
    col = mix(col, ringCol, ring * 0.9);
  }

  out.color = vec4f(col, 1.0);
  out.depth = vec4f(clamp(1.0 - dO / 60.0, 0.0, 1.0), 0.0, 0.0, 1.0);
  return out;
}
