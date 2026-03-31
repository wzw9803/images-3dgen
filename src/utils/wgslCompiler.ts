import type { SDFNode } from "../store/useSDFStore";

// Always emit a WGSL f32 literal with decimal point
function f(n: number): string {
  if (!isFinite(n)) return "0.0";
  const s = n.toFixed(6);
  return s;
}

function hexToVec3(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return `vec3f(${r.toFixed(4)}, ${g.toFixed(4)}, ${b.toFixed(4)})`;
}

/**
 * Builds the WGSL SDF library + map() + mapColor() functions
 * that are injected into the fragment shader template.
 *
 * The shader template (raymarch.wgsl) already contains sdSphere, sdBox,
 * sdTorus, opUnion, etc. — so here we only emit the dynamic map functions.
 *
 * sculptActive=true: map() returns only the sculpt volume (parametric nodes
 * have been baked into it). This lets Sub mode carve into the surface without
 * the parametric sphere filling the gap back in.
 *
 * sculptActive=false: map() returns only the parametric nodes.
 */
export function buildWGSLMapFunctions(nodes: SDFNode[], sculptActive = false): string {
  if (sculptActive) {
    return `
fn map(p: vec3f) -> f32 { return sdSculptVolume(p, 2.000000); }
fn mapColor(p: vec3f) -> vec3f { return vec3f(0.5); }
`;
  }

  if (nodes.length === 0) {
    return `
fn map(p: vec3f) -> f32 { return 9999.0; }
fn mapColor(p: vec3f) -> vec3f { return vec3f(0.5); }
`;
  }

  let mapBody   = `  var d    = 9999.0;\n`;
  let colorBody = `  var col  = vec3f(0.5);\n  var dCol = 9999.0;\n`;

  nodes.forEach((node, i) => {
    const pos = node.transform.position;
    const rot = node.transform.rotation;
    const sc  = node.transform.scale;

    // ── Local position for map() ──────────────────────────────────────────
    mapBody += `  var lp${i} = p - vec3f(${f(pos[0])},${f(pos[1])},${f(pos[2])});\n`;
    if (rot[0] !== 0) mapBody += `  lp${i} = rotateX(lp${i}, ${f(rot[0])});\n`;
    if (rot[1] !== 0) mapBody += `  lp${i} = rotateY(lp${i}, ${f(rot[1])});\n`;
    if (rot[2] !== 0) mapBody += `  lp${i} = rotateZ(lp${i}, ${f(rot[2])});\n`;
    if (sc !== 1)     mapBody += `  lp${i} = lp${i} / ${f(sc)};\n`;

    // ── Local position for mapColor() ─────────────────────────────────────
    colorBody += `  var lpc${i} = p - vec3f(${f(pos[0])},${f(pos[1])},${f(pos[2])});\n`;
    if (sc !== 1) colorBody += `  lpc${i} = lpc${i} / ${f(sc)};\n`;

    // ── Distance expressions ──────────────────────────────────────────────
    let shapeDist: string;
    let shapeDistC: string;

    if (node.type === "sphere") {
      const r = f(node.params.radius ?? 1.0);
      shapeDist  = `sdSphere(lp${i},  ${r})`;
      shapeDistC = `sdSphere(lpc${i}, ${r})`;
    } else if (node.type === "box") {
      const sx = f(node.params.sizeX ?? 0.5);
      const sy = f(node.params.sizeY ?? 0.5);
      const sz = f(node.params.sizeZ ?? 0.5);
      shapeDist  = `sdBox(lp${i},  vec3f(${sx},${sy},${sz}))`;
      shapeDistC = `sdBox(lpc${i}, vec3f(${sx},${sy},${sz}))`;
    } else if (node.type === "torus") {
      const or = f(node.params.outerR ?? 1.0);
      const ir = f(node.params.innerR ?? 0.3);
      shapeDist  = `sdTorus(lp${i},  vec2f(${or},${ir}))`;
      shapeDistC = `sdTorus(lpc${i}, vec2f(${or},${ir}))`;
    } else if (node.type === "sculpt_volume") {
      const bounds = f(node.params.volumeBounds ?? 2.0);
      shapeDist  = `sdSculptVolume(lp${i},  ${bounds})`;
      shapeDistC = `sdSculptVolume(lpc${i}, ${bounds})`;
    } else {
      shapeDist  = `sdSphere(lp${i},  1.0)`;
      shapeDistC = `sdSphere(lpc${i}, 1.0)`;
    }

    const sd  = sc !== 1 ? `(${shapeDist})  * ${f(sc)}` : shapeDist;
    const sdc = sc !== 1 ? `(${shapeDistC}) * ${f(sc)}` : shapeDistC;
    const color = hexToVec3(node.material.color || "#ffffff");
    const k = f(node.smoothness ?? 0.5);

    if (i === 0) {
      mapBody   += `  d    = ${sd};\n`;
      colorBody += `  dCol = ${sdc};\n  col  = ${color};\n`;
    } else {
      if (node.operation === "union") {
        mapBody   += `  d = opUnion(d, ${sd});\n`;
        colorBody += `  { let nd = ${sdc}; if (nd < dCol) { dCol = nd; col = ${color}; } }\n`;
      } else if (node.operation === "subtract") {
        mapBody   += `  d = opSubtract(${sd}, d);\n`;
        colorBody += `  { dCol = opSubtract(${sdc}, dCol); }\n`;
      } else if (node.operation === "intersect") {
        mapBody   += `  d = opIntersect(d, ${sd});\n`;
        colorBody += `  { dCol = opIntersect(dCol, ${sdc}); }\n`;
      } else if (node.operation === "smooth_union") {
        mapBody   += `  d = opSmoothUnion(d, ${sd}, ${k});\n`;
        colorBody += `  { let nd = ${sdc}; let h = clamp(0.5 + 0.5*(dCol - nd)/${k}, 0.0, 1.0); col = mix(${color}, col, h); dCol = opSmoothUnion(dCol, nd, ${k}); }\n`;
      }
    }
  });

  mapBody   += `  return d;\n`;
  colorBody += `  return col;\n`;

  return `
fn map(p: vec3f) -> f32 {
${mapBody}}

fn mapColor(p: vec3f) -> vec3f {
${colorBody}}
`;
}

// Legacy export kept for any stale imports
export { buildWGSLMapFunctions as compileSDFGraph };
