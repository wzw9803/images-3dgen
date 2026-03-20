import type { SDFNode } from "../store/useSDFStore";

const WGSL_SDF_LIB = /* wgsl */ `
fn sdSphere(p: vec3f, s: f32) -> f32 {
  return length(p) - s;
}

fn sdBox(p: vec3f, b: vec3f) -> f32 {
  let q = abs(p) - b;
  return length(max(q, vec3f(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
}

fn sdTorus(p: vec3f, t: vec2f) -> f32 {
  let q = vec2f(length(p.xz) - t.x, p.y);
  return length(q) - t.y;
}

fn opUnion(d1: f32, d2: f32) -> f32 { return min(d1, d2); }
fn opSubtract(d1: f32, d2: f32) -> f32 { return max(-d1, d2); }
fn opIntersect(d1: f32, d2: f32) -> f32 { return max(d1, d2); }
fn opSmoothUnion(d1: f32, d2: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (d2 - d1) / k, 0.0, 1.0);
  return mix(d2, d1, h) - k * h * (1.0 - h);
}

fn rotateX(p: vec3f, a: f32) -> vec3f {
  let s = sin(a); let c = cos(a);
  return vec3f(p.x, c * p.y - s * p.z, s * p.y + c * p.z);
}
fn rotateY(p: vec3f, a: f32) -> vec3f {
  let s = sin(a); let c = cos(a);
  return vec3f(c * p.x + s * p.z, p.y, -s * p.x + c * p.z);
}
fn rotateZ(p: vec3f, a: f32) -> vec3f {
  let s = sin(a); let c = cos(a);
  return vec3f(c * p.x - s * p.y, s * p.x + c * p.y, p.z);
}
`;

function hexToVec3(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return `vec3f(${r.toFixed(4)}, ${g.toFixed(4)}, ${b.toFixed(4)})`;
}

export function compileSDFGraph(nodes: SDFNode[]): string {
  if (nodes.length === 0) {
    return `
${WGSL_SDF_LIB}
fn map(p: vec3f) -> f32 { return 9999.0; }
fn mapColor(p: vec3f) -> vec3f { return vec3f(0.5); }
`;
  }

  let mapBody = `  var d = 9999.0;\n`;
  let colorBody = `  var col = vec3f(0.5);\n  var d_col = 9999.0;\n`;

  nodes.forEach((node, index) => {
    const pos = node.transform.position;
    const rot = node.transform.rotation;
    const sc = node.transform.scale;

    // Transform
    mapBody += `  var lp${index} = p - vec3f(${pos[0]}f, ${pos[1]}f, ${pos[2]}f);\n`;
    if (rot[0] !== 0)
      mapBody += `  lp${index} = rotateX(lp${index}, ${rot[0]}f);\n`;
    if (rot[1] !== 0)
      mapBody += `  lp${index} = rotateY(lp${index}, ${rot[1]}f);\n`;
    if (rot[2] !== 0)
      mapBody += `  lp${index} = rotateZ(lp${index}, ${rot[2]}f);\n`;
    if (sc !== 1)
      mapBody += `  lp${index} = lp${index} / ${sc}f;\n`;

    colorBody += `  var lpc${index} = p - vec3f(${pos[0]}f, ${pos[1]}f, ${pos[2]}f);\n`;
    if (sc !== 1)
      colorBody += `  lpc${index} = lpc${index} / ${sc}f;\n`;

    // Shape distance
    let shapeDist = "";
    if (node.type === "sphere") {
      shapeDist = `sdSphere(lp${index}, ${node.params.radius ?? 1.0}f)`;
    } else if (node.type === "box") {
      shapeDist = `sdBox(lp${index}, vec3f(${node.params.sizeX ?? 0.5}f, ${node.params.sizeY ?? 0.5}f, ${node.params.sizeZ ?? 0.5}f))`;
    } else if (node.type === "torus") {
      shapeDist = `sdTorus(lp${index}, vec2f(${node.params.outerR ?? 1.0}f, ${node.params.innerR ?? 0.3}f))`;
    } else {
      shapeDist = `sdSphere(lp${index}, 1.0f)`;
    }

    const scaledDist = sc !== 1 ? `(${shapeDist}) * ${sc}f` : shapeDist;
    const color = hexToVec3(node.material.color || "#ffffff");

    if (index === 0) {
      mapBody += `  d = ${scaledDist};\n`;
      colorBody += `  d_col = ${scaledDist};\n  col = ${color};\n`;
    } else {
      const k = node.smoothness ?? 0.5;
      if (node.operation === "union") {
        mapBody += `  d = opUnion(d, ${scaledDist});\n`;
        colorBody += `  { let nd = ${scaledDist}; if (nd < d_col) { d_col = nd; col = ${color}; } }\n`;
      } else if (node.operation === "subtract") {
        mapBody += `  d = opSubtract(${scaledDist}, d);\n`;
        colorBody += `  { let nd = opSubtract(${scaledDist}, d_col); d_col = nd; }\n`;
      } else if (node.operation === "intersect") {
        mapBody += `  d = opIntersect(d, ${scaledDist});\n`;
        colorBody += `  { let nd = opIntersect(d_col, ${scaledDist}); d_col = nd; }\n`;
      } else if (node.operation === "smooth_union") {
        mapBody += `  d = opSmoothUnion(d, ${scaledDist}, ${k}f);\n`;
        colorBody += `  { let nd = ${scaledDist}; let h = clamp(0.5 + 0.5 * (d_col - nd) / ${k}f, 0.0, 1.0); col = mix(${color}, col, h); d_col = opSmoothUnion(d_col, nd, ${k}f); }\n`;
      }
    }
  });

  mapBody += `  return d;\n`;
  colorBody += `  return col;\n`;

  return `
${WGSL_SDF_LIB}

fn map(p: vec3f) -> f32 {
${mapBody}}

fn mapColor(p: vec3f) -> vec3f {
${colorBody}}
`;
}
