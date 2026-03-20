import { useRef, useEffect, useCallback } from "react";
import { useSDFStore } from "../store/useSDFStore";
import { compileGLSLGraph } from "../utils/glslCompiler";
import { VERTEX_SHADER, buildFragmentShader } from "../utils/shaderStrings";

export interface CanvasApi {
  setRenderMode: (mode: number) => void;
  getCanvas: () => HTMLCanvasElement;
}

interface Props {
  onReady?: (api: CanvasApi) => void;
}

// ─── Math helpers ─────────────────────────────────────────────────────────────
function norm3(v: [number, number, number]): [number, number, number] {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (len < 1e-10) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}
function cross(
  a: [number, number, number],
  b: [number, number, number]
): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

// Column-major mat3: [right | up | backward]  (matches u_camRot in shader)
function buildCamRot(pos: [number, number, number]): Float32Array {
  const fwd = norm3([-pos[0], -pos[1], -pos[2]]); // toward origin
  let right = cross(fwd, [0, 1, 0]);
  if (Math.abs(right[0]) < 1e-8 && Math.abs(right[1]) < 1e-8 && Math.abs(right[2]) < 1e-8) {
    right = [1, 0, 0];
  } else {
    right = norm3(right);
  }
  const up  = norm3(cross(right, fwd));
  const bwd = norm3([-fwd[0], -fwd[1], -fwd[2]]); // backward = -fwd
  // Column-major: col0=right, col1=up, col2=bwd
  return new Float32Array([
    right[0], right[1], right[2],
    up[0],    up[1],    up[2],
    bwd[0],   bwd[1],   bwd[2],
  ]);
}

// ─── WebGL2 helpers ───────────────────────────────────────────────────────────
function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string
): WebGLShader | null {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const label = type === gl.VERTEX_SHADER ? "VERTEX" : "FRAGMENT";
    console.error(`[RaymarchCanvas] ${label} shader compile error:\n`,
      gl.getShaderInfoLog(sh),
      "\n─── source ───\n",
      src.split("\n").map((l, i) => `${String(i + 1).padStart(4)}: ${l}`).join("\n")
    );
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function createProgram(
  gl: WebGL2RenderingContext,
  sdfCode: string
): WebGLProgram | null {
  const fragSrc = buildFragmentShader(sdfCode);
  const vs = compileShader(gl, gl.VERTEX_SHADER,   VERTEX_SHADER);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!vs || !fs) return null;

  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.error("[RaymarchCanvas] Program link error:", gl.getProgramInfoLog(prog));
    gl.deleteProgram(prog);
    return null;
  }
  console.log("[RaymarchCanvas] Program compiled OK");
  return prog;
}

// Cache of uniform locations for the current program
interface UniformLocs {
  camPos:    WebGLUniformLocation | null;
  camRot:    WebGLUniformLocation | null;
  fov:       WebGLUniformLocation | null;
  aspect:    WebGLUniformLocation | null;
  mode:      WebGLUniformLocation | null;
  time:      WebGLUniformLocation | null;
  aPos:      number;  // attribute location
}

function getLocations(gl: WebGL2RenderingContext, prog: WebGLProgram): UniformLocs {
  return {
    camPos: gl.getUniformLocation(prog, "u_camPos"),
    camRot: gl.getUniformLocation(prog, "u_camRot"),
    fov:    gl.getUniformLocation(prog, "u_fov"),
    aspect: gl.getUniformLocation(prog, "u_aspect"),
    mode:   gl.getUniformLocation(prog, "u_renderMode"),
    time:   gl.getUniformLocation(prog, "u_time"),
    aPos:   gl.getAttribLocation(prog, "a_pos"),
  };
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function RaymarchCanvas({ onReady }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // WebGL state kept in refs so render callback stays stable
  const glRef    = useRef<WebGL2RenderingContext | null>(null);
  const progRef  = useRef<WebGLProgram | null>(null);
  const locsRef  = useRef<UniformLocs | null>(null);
  const vaoRef   = useRef<WebGLVertexArrayObject | null>(null);
  const rafRef   = useRef<number>(0);
  const modeRef  = useRef<number>(0);
  const t0Ref    = useRef<number>(performance.now());

  // Spherical camera: theta=azimuth, phi=polar, radius
  const camRef = useRef({ theta: 0.4, phi: 1.0, radius: 5 });

  const nodes = useSDFStore(s => s.nodes);

  // ── Build / rebuild GL program ──────────────────────────────────────────────
  const buildAndSwapProgram = useCallback(
    (gl: WebGL2RenderingContext, sdfCode: string) => {
      const prog = createProgram(gl, sdfCode);
      if (!prog) return;
      if (progRef.current) gl.deleteProgram(progRef.current);
      progRef.current = prog;
      locsRef.current = getLocations(gl, prog);
    },
    []
  );

  // ── Render one frame ────────────────────────────────────────────────────────
  const render = useCallback(() => {
    const gl   = glRef.current;
    const prog = progRef.current;
    const locs = locsRef.current;
    const vao  = vaoRef.current;
    if (!gl || !prog || !locs || !vao) return;

    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(0.07, 0.08, 0.11, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(prog);
    gl.bindVertexArray(vao);

    // Camera position from spherical coords
    const { theta, phi, radius } = camRef.current;
    const cx = radius * Math.sin(phi) * Math.sin(theta);
    const cy = radius * Math.cos(phi);
    const cz = radius * Math.sin(phi) * Math.cos(theta);
    const pos: [number, number, number] = [cx, cy, cz];

    gl.uniform3f(locs.camPos, cx, cy, cz);
    gl.uniformMatrix3fv(locs.camRot, false, buildCamRot(pos));
    gl.uniform1f(locs.fov,    60.0);
    gl.uniform1f(locs.aspect, gl.drawingBufferWidth / Math.max(gl.drawingBufferHeight, 1));
    gl.uniform1i(locs.mode,   modeRef.current);
    gl.uniform1f(locs.time,   (performance.now() - t0Ref.current) / 1000);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }, []);

  // ── Animation loop ──────────────────────────────────────────────────────────
  const loop = useCallback(() => {
    render();
    rafRef.current = requestAnimationFrame(loop);
  }, [render]);

  // ── One-time WebGL2 init ────────────────────────────────────────────────────
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext("webgl2");
    if (!gl) {
      console.error("[RaymarchCanvas] WebGL2 context not available");
      return;
    }
    glRef.current = gl;
    console.log("[RaymarchCanvas] WebGL2 context obtained");

    // ── Full-screen quad VBO ──────────────────────────────────────────────────
    // TRIANGLE_STRIP:  (-1,-1)  (1,-1)  (-1,1)  (1,1)
    const verts = new Float32Array([-1, -1,  1, -1,  -1, 1,  1, 1]);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

    const vao = gl.createVertexArray()!;
    vaoRef.current = vao;
    gl.bindVertexArray(vao);
    // Attribute setup is done after program compile (we need attrib location)
    // We'll use location 0 (standard) — set it in the VAO after first compile

    // ── Initial program compile ───────────────────────────────────────────────
    const sdfCode = compileGLSLGraph(useSDFStore.getState().nodes);
    const prog    = createProgram(gl, sdfCode);
    if (prog) {
      progRef.current = prog;
      const locs = getLocations(gl, prog);
      locsRef.current = locs;

      // Bind the a_pos attribute for the VAO
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      if (locs.aPos >= 0) {
        gl.enableVertexAttribArray(locs.aPos);
        gl.vertexAttribPointer(locs.aPos, 2, gl.FLOAT, false, 0, 0);
      } else {
        console.warn("[RaymarchCanvas] a_pos attribute not found in program");
      }
    }

    // ── Canvas resize ─────────────────────────────────────────────────────────
    const syncSize = () => {
      canvas.width  = canvas.clientWidth  * devicePixelRatio;
      canvas.height = canvas.clientHeight * devicePixelRatio;
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(canvas);

    // ── Render loop ───────────────────────────────────────────────────────────
    rafRef.current = requestAnimationFrame(loop);

    // ── Orbit controls ────────────────────────────────────────────────────────
    let dragging = false, lastX = 0, lastY = 0;
    const onDown = (e: MouseEvent) => {
      dragging = true; lastX = e.clientX; lastY = e.clientY;
    };
    const onMove = (e: MouseEvent) => {
      if (!dragging) return;
      camRef.current.theta -= (e.clientX - lastX) * 0.005;
      camRef.current.phi    = Math.max(0.05, Math.min(Math.PI - 0.05,
        camRef.current.phi + (e.clientY - lastY) * 0.005));
      lastX = e.clientX; lastY = e.clientY;
    };
    const onUp = () => { dragging = false; };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      camRef.current.radius = Math.max(0.5, Math.min(50,
        camRef.current.radius * (1 + e.deltaY * 0.001)));
    };
    canvas.addEventListener("mousedown", onDown);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup",   onUp);
    canvas.addEventListener("wheel",     onWheel, { passive: false });

    // ── Expose API ────────────────────────────────────────────────────────────
    onReady?.({
      setRenderMode: (m) => { modeRef.current = m; },
      getCanvas:     () => canvas,
    });

    return () => {
      cancelAnimationFrame(rafRef.current);
      ro.disconnect();
      canvas.removeEventListener("mousedown", onDown);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup",   onUp);
      canvas.removeEventListener("wheel",     onWheel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Recompile when nodes change ─────────────────────────────────────────────
  useEffect(() => {
    const gl = glRef.current;
    if (!gl) return;

    const sdfCode = compileGLSLGraph(nodes);
    const prog    = createProgram(gl, sdfCode);
    if (!prog) return;

    if (progRef.current) gl.deleteProgram(progRef.current);
    progRef.current = prog;
    const locs = getLocations(gl, prog);
    locsRef.current = locs;

    // Re-bind a_pos for the existing VAO
    const vao = vaoRef.current;
    if (vao && locs.aPos >= 0) {
      gl.bindVertexArray(vao);
      gl.enableVertexAttribArray(locs.aPos);
      gl.vertexAttribPointer(locs.aPos, 2, gl.FLOAT, false, 0, 0);
    }
  }, [nodes]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: "100%", height: "100%", display: "block" }}
    />
  );
}
