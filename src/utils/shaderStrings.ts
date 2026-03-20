// ─── Vertex shader ─────────────────────────────────────────────────────────────
// Standard VBO-based full-screen quad.
// Draw with: gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
// Vertices: (-1,-1)  (1,-1)  (-1,1)  (1,1)
export const VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv        = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// ─── Fragment shader factory ────────────────────────────────────────────────────
// sdfCode must define:  float map(vec3 p)  and  vec3 mapColor(vec3 p)
export function buildFragmentShader(sdfCode: string): string {
  return `#version 300 es
precision highp float;

in  vec2 v_uv;
out vec4 fragColor;

uniform vec3  u_camPos;       // world-space camera position
uniform mat3  u_camRot;       // column-major: [right | up | backward]
uniform float u_fov;          // vertical FOV in degrees
uniform float u_aspect;       // width / height
uniform int   u_renderMode;   // 0=beauty  1=depth  2=normal
uniform float u_time;

#define MAX_DIST  60.0
#define HIT_EPS   0.0008
#define MAX_STEPS 120
#define PI        3.14159265359

// ── Injected SDF code (defines map & mapColor) ──
${sdfCode}
// ───────────────────────────────────────────────

vec3 calcNormal(vec3 p) {
  const float e = 0.001;
  return normalize(vec3(
    map(p + vec3(e, 0.0, 0.0)) - map(p - vec3(e, 0.0, 0.0)),
    map(p + vec3(0.0, e, 0.0)) - map(p - vec3(0.0, e, 0.0)),
    map(p + vec3(0.0, 0.0, e)) - map(p - vec3(0.0, 0.0, e))
  ));
}

float calcAO(vec3 p, vec3 n) {
  float ao = 0.0;
  for (int i = 1; i <= 5; i++) {
    float d = 0.12 * float(i);
    ao += (d - map(p + n * d)) / pow(2.0, float(i));
  }
  return clamp(1.0 - ao, 0.0, 1.0);
}

void main() {
  // ── Build ray ──────────────────────────────────────────────────────────────
  vec2  ndc     = v_uv * 2.0 - 1.0;
  float tanH    = tan(u_fov * 0.5 * PI / 180.0);
  vec3  rdLocal = normalize(vec3(ndc.x * u_aspect * tanH, ndc.y * tanH, -1.0));
  // u_camRot cols: right, up, backward  →  M * rdLocal maps to world space
  vec3 rd = normalize(u_camRot * rdLocal);
  vec3 ro = u_camPos;

  // ── Raymarching ────────────────────────────────────────────────────────────
  float dO  = 0.0;
  bool  hit = false;
  for (int i = 0; i < MAX_STEPS; i++) {
    float dS = map(ro + rd * dO);
    if (abs(dS) < HIT_EPS) { hit = true; break; }
    dO += dS;
    if (dO > MAX_DIST) break;
  }

  // ── Background ─────────────────────────────────────────────────────────────
  if (!hit) {
    float t  = 0.5 * (rd.y + 1.0);
    vec3  bg = mix(vec3(0.07, 0.08, 0.11), vec3(0.13, 0.15, 0.21), t);
    fragColor = vec4(bg, 1.0);
    return;
  }

  vec3 p = ro + rd * dO;
  vec3 n = calcNormal(p);

  // ── Depth pass ─────────────────────────────────────────────────────────────
  if (u_renderMode == 1) {
    float d = clamp(1.0 - dO / MAX_DIST, 0.0, 1.0);
    fragColor = vec4(vec3(d), 1.0);
    return;
  }
  // ── Normal pass ────────────────────────────────────────────────────────────
  if (u_renderMode == 2) {
    fragColor = vec4(n * 0.5 + 0.5, 1.0);
    return;
  }

  // ── Beauty pass ────────────────────────────────────────────────────────────
  vec3  base  = mapColor(p);
  vec3  L1    = normalize(vec3( 2.0,  4.0,  3.0));
  vec3  L2    = normalize(vec3(-3.0,  1.5, -2.0));
  float diff1 = max(dot(n, L1), 0.0);
  float diff2 = max(dot(n, L2), 0.0) * 0.35;
  vec3  V     = normalize(ro - p);
  vec3  H     = normalize(L1 + V);
  float spec  = pow(max(dot(n, H), 0.0), 48.0) * 0.55;
  float ao    = calcAO(p, n);
  float rim   = pow(1.0 - max(dot(n, V), 0.0), 3.0) * 0.25;

  vec3 col = base * (diff1 + diff2 + 0.18) * ao
           + vec3(spec)
           + vec3(rim * 0.4, rim * 0.5, rim * 0.9);

  col       = col / (col + 0.8);                  // Reinhard tone-map
  col       = pow(max(col, 0.0), vec3(1.0 / 2.2)); // gamma
  fragColor = vec4(col, 1.0);
}`;
}
