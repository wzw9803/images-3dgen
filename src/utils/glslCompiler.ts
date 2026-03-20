import type { SDFNode } from "../store/useSDFStore";

// GLSL SDF library (standard WebGL2 GLSL)
const GLSL_SDF_LIB = `
float sdSphere(vec3 p, float s) {
  return length(p) - s;
}

float sdBox(vec3 p, vec3 b) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}

float sdTorus(vec3 p, vec2 t) {
  vec2 q = vec2(length(p.xz) - t.x, p.y);
  return length(q) - t.y;
}

float opUnion(float d1, float d2) { return min(d1, d2); }
float opSubtract(float d1, float d2) { return max(-d1, d2); }
float opIntersect(float d1, float d2) { return max(d1, d2); }
float opSmoothUnion(float d1, float d2, float k) {
  float h = clamp(0.5 + 0.5 * (d2 - d1) / k, 0.0, 1.0);
  return mix(d2, d1, h) - k * h * (1.0 - h);
}

vec3 rotateX(vec3 p, float a) {
  float s = sin(a), c = cos(a);
  return vec3(p.x, c*p.y - s*p.z, s*p.y + c*p.z);
}
vec3 rotateY(vec3 p, float a) {
  float s = sin(a), c = cos(a);
  return vec3(c*p.x + s*p.z, p.y, -s*p.x + c*p.z);
}
vec3 rotateZ(vec3 p, float a) {
  float s = sin(a), c = cos(a);
  return vec3(c*p.x - s*p.y, s*p.x + c*p.y, p.z);
}
`;

// Always produce a GLSL float literal (no bare integers allowed in GLSL ES)
function f(n: number): string {
  if (!isFinite(n)) return "0.0";
  const s = n.toFixed(6);
  return s; // toFixed always includes a decimal point
}

function hexToVec3(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return `vec3(${r.toFixed(4)}, ${g.toFixed(4)}, ${b.toFixed(4)})`;
}

export function compileGLSLGraph(nodes: SDFNode[]): string {
  if (nodes.length === 0) {
    return `
${GLSL_SDF_LIB}
float map(vec3 p) { return 9999.0; }
vec3 mapColor(vec3 p) { return vec3(0.5); }
`;
  }

  let mapBody = `  float d = 9999.0;\n`;
  let colorBody = `  vec3 col = vec3(0.5);\n  float d_col = 9999.0;\n`;

  nodes.forEach((node, index) => {
    const pos = node.transform.position;
    const rot = node.transform.rotation;
    const sc = node.transform.scale;

    mapBody += `  vec3 lp${index} = p - vec3(${f(pos[0])},${f(pos[1])},${f(pos[2])});\n`;
    if (rot[0] !== 0) mapBody += `  lp${index} = rotateX(lp${index}, ${f(rot[0])});\n`;
    if (rot[1] !== 0) mapBody += `  lp${index} = rotateY(lp${index}, ${f(rot[1])});\n`;
    if (rot[2] !== 0) mapBody += `  lp${index} = rotateZ(lp${index}, ${f(rot[2])});\n`;
    if (sc !== 1) mapBody += `  lp${index} /= ${f(sc)};\n`;

    colorBody += `  vec3 lpc${index} = p - vec3(${f(pos[0])},${f(pos[1])},${f(pos[2])});\n`;
    if (sc !== 1) colorBody += `  lpc${index} /= ${f(sc)};\n`;

    // shapeDist uses lp${index} (map function local var)
    let shapeDist = "";
    if (node.type === "sphere") {
      shapeDist = `sdSphere(lp${index}, ${f(node.params.radius ?? 1.0)})`;
    } else if (node.type === "box") {
      shapeDist = `sdBox(lp${index}, vec3(${f(node.params.sizeX ?? 0.5)},${f(node.params.sizeY ?? 0.5)},${f(node.params.sizeZ ?? 0.5)}))`;
    } else if (node.type === "torus") {
      shapeDist = `sdTorus(lp${index}, vec2(${f(node.params.outerR ?? 1.0)},${f(node.params.innerR ?? 0.3)}))`;
    } else {
      shapeDist = `sdSphere(lp${index}, 1.0)`;
    }

    // shapeDistC uses lpc${index} (mapColor function local var)
    let shapeDistC = "";
    if (node.type === "sphere") {
      shapeDistC = `sdSphere(lpc${index}, ${f(node.params.radius ?? 1.0)})`;
    } else if (node.type === "box") {
      shapeDistC = `sdBox(lpc${index}, vec3(${f(node.params.sizeX ?? 0.5)},${f(node.params.sizeY ?? 0.5)},${f(node.params.sizeZ ?? 0.5)}))`;
    } else if (node.type === "torus") {
      shapeDistC = `sdTorus(lpc${index}, vec2(${f(node.params.outerR ?? 1.0)},${f(node.params.innerR ?? 0.3)}))`;
    } else {
      shapeDistC = `sdSphere(lpc${index}, 1.0)`;
    }

    const scaledDist  = sc !== 1 ? `(${shapeDist})  * ${f(sc)}` : shapeDist;
    const scaledDistC = sc !== 1 ? `(${shapeDistC}) * ${f(sc)}` : shapeDistC;
    const color = hexToVec3(node.material.color || "#ffffff");
    const k = f(node.smoothness ?? 0.5);

    if (index === 0) {
      mapBody   += `  d = ${scaledDist};\n`;
      colorBody += `  d_col = ${scaledDistC};\n  col = ${color};\n`;
    } else {
      if (node.operation === "union") {
        mapBody   += `  d = opUnion(d, ${scaledDist});\n`;
        colorBody += `  { float nd = ${scaledDistC}; if (nd < d_col) { d_col = nd; col = ${color}; } }\n`;
      } else if (node.operation === "subtract") {
        mapBody   += `  d = opSubtract(${scaledDist}, d);\n`;
        colorBody += `  { d_col = opSubtract(${scaledDistC}, d_col); }\n`;
      } else if (node.operation === "intersect") {
        mapBody   += `  d = opIntersect(d, ${scaledDist});\n`;
        colorBody += `  { d_col = opIntersect(d_col, ${scaledDistC}); }\n`;
      } else if (node.operation === "smooth_union") {
        mapBody   += `  d = opSmoothUnion(d, ${scaledDist}, ${k});\n`;
        colorBody += `  { float nd = ${scaledDistC}; float h = clamp(0.5 + 0.5*(d_col - nd)/${k}, 0.0, 1.0); col = mix(${color}, col, h); d_col = opSmoothUnion(d_col, nd, ${k}); }\n`;
      }
    }
  });

  mapBody += `  return d;\n`;
  colorBody += `  return col;\n`;

  return `
${GLSL_SDF_LIB}

float map(vec3 p) {
${mapBody}}

vec3 mapColor(vec3 p) {
${colorBody}}
`;
}
