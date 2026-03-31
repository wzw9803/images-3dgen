/**
 * RaymarchCanvas — Native WebGPU raymarching renderer
 *
 * Architecture:
 *  - Render pipeline:  full-screen quad, dynamic WGSL SDF injected each recompile
 *  - Compute pipeline: Ping-Pong 3D texture brush engine (128³ r32float)
 *  - MRT output:       @location(0) beauty/depth/normal  @location(1) depth buffer
 *  - CanvasApi:        setRenderMode, getCanvas, dispatchBrush, bakeToSculpt
 */

import { useRef, useEffect, useCallback } from "react";
import { useSDFStore, SDFNode } from "../store/useSDFStore";
import { buildWGSLMapFunctions } from "../utils/wgslCompiler";
import RAYMARCH_TEMPLATE from "../shaders/raymarch.wgsl?raw";
import BRUSH_COMPUTE_SRC  from "../shaders/brush_compute.wgsl?raw";

export interface CanvasApi {
  setRenderMode:       (mode: number) => void;
  getCanvas:           () => HTMLCanvasElement;
  /** Dispatch sculpt brush to the SDF volume. Mode and color are read from the store. */
  dispatchBrush:       (hitPoint: [number,number,number], normal: [number,number,number]) => void;
  bakeToSculpt:        (nodes: SDFNode[]) => void;
  /** Show/update the brush cursor ring in world space. Pass null to hide. */
  setBrushCursor:      (worldPos: [number,number,number] | null, radius: number, invert: boolean) => void;
  /** Unproject NDC coordinates to a 3D hit point using depth buffer. Returns null if no hit. */
  unprojectHit:        (ndcX: number, ndcY: number) => { hitPoint: [number,number,number]; normal: [number,number,number] } | null;
  /** Upload a color image (data URL) to the triplanar color texture. */
  uploadColorTexture:  (dataUrl: string) => Promise<void>;
  /** Upload a normal map image (data URL) to the triplanar normal texture. */
  uploadNormalMap:     (dataUrl: string) => Promise<void>;
}

interface Props {
  onReady?: (api: CanvasApi) => void;
}

// ─── Uniform buffer layout (must match shader struct) ───────────────────────
// 16 vec4-aligned slots = 16 * 16 = 256 bytes
const UNIFORM_SIZE = 256; // bytes (padded to 256 for WebGPU alignment)

interface BrushCursorState {
  pos: [number,number,number];
  radius: number;
  active: boolean;
  invert: boolean;
}

interface ExtraUniforms {
  colorBlend:   number;
  nmEnabled:    boolean;
  nmUVScale:    number;
  nmStrength:   number;
}

function buildUniformData(
  camPos: [number,number,number],
  right:  [number,number,number],
  up:     [number,number,number],
  fwd:    [number,number,number],
  aspect: number, fov: number, mode: number, time: number, matcap: number,
  brush: BrushCursorState,
  extra: ExtraUniforms,
): Float32Array {
  const d   = new Float32Array(UNIFORM_SIZE / 4);
  const u32 = new Uint32Array(d.buffer);
  // slot 0: camPos
  d[0]=camPos[0]; d[1]=camPos[1]; d[2]=camPos[2]; d[3]=0;
  // slot 1: camRight
  d[4]=right[0];  d[5]=right[1];  d[6]=right[2];  d[7]=0;
  // slot 2: camUp
  d[8]=up[0];     d[9]=up[1];     d[10]=up[2];    d[11]=0;
  // slot 3: camFwd
  d[12]=fwd[0];   d[13]=fwd[1];   d[14]=fwd[2];   d[15]=0;
  // slot 4: aspect, fov, renderMode(u32), time
  d[16]=aspect; d[17]=fov;
  u32[18]=mode;
  d[19]=time;
  // slot 5: matcap(u32), colorBlend, nmEnabled(u32), nmUVScale
  u32[20]=matcap;
  d[21]=extra.colorBlend;
  u32[22]=extra.nmEnabled ? 1 : 0;
  d[23]=extra.nmUVScale;
  // slot 6: brushPos(vec3f), brushRadius(f32)
  d[24]=brush.pos[0]; d[25]=brush.pos[1]; d[26]=brush.pos[2];
  d[27]=brush.radius;
  // slot 7: brushActive(u32), brushInvert(u32), nmStrength, _pad
  u32[28]=brush.active ? 1 : 0;
  u32[29]=brush.invert ? 1 : 0;
  d[30]=extra.nmStrength;
  d[31]=0;
  return d;
}

// ─── Camera helpers ──────────────────────────────────────────────────────────
function norm3(v: [number,number,number]): [number,number,number] {
  const l = Math.sqrt(v[0]*v[0]+v[1]*v[1]+v[2]*v[2]);
  if (l < 1e-10) return [0,0,1];
  return [v[0]/l, v[1]/l, v[2]/l];
}
function cross(
  a: [number,number,number], b: [number,number,number],
): [number,number,number] {
  return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
}
function buildCamera(pos: [number,number,number]) {
  const fwd  = norm3([-pos[0],-pos[1],-pos[2]]);
  let right  = cross(fwd,[0,1,0]);
  if (Math.hypot(...right) < 1e-8) right = [1,0,0];
  else right = norm3(right);
  const up   = norm3(cross(right, fwd));
  return { right, up, fwd };
}

// ─── 1×1 white fallback texture (2D) ────────────────────────────────────────
function makeWhiteMatcap(device: GPUDevice): GPUTexture {
  const tex = device.createTexture({
    size: [1,1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: tex }, new Uint8Array([255,255,255,255]), { bytesPerRow: 4 }, [1,1]);
  return tex;
}

// ─── 1×1 neutral normal-map fallback (pointing straight up: 128,128,255) ────
function makeNeutralNormalMap(device: GPUDevice): GPUTexture {
  const tex = device.createTexture({
    size: [1,1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: tex }, new Uint8Array([128,128,255,255]), { bytesPerRow: 4 }, [1,1]);
  return tex;
}

// ─── Load a data URL into a 2D GPUTexture ────────────────────────────────────
async function loadDataUrlToTexture(device: GPUDevice, dataUrl: string): Promise<GPUTexture> {
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const bitmap = await createImageBitmap(img);
  const tex = device.createTexture({
    size: [bitmap.width, bitmap.height],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex }, [bitmap.width, bitmap.height]);
  bitmap.close();
  return tex;
}

// ─── Assemble full WGSL shader string ────────────────────────────────────────
function buildFragmentShader(nodes: SDFNode[], sculptActive = false): string {
  const mapFns = buildWGSLMapFunctions(nodes, sculptActive);
  return RAYMARCH_TEMPLATE.replace(
    "// NOTE: map() is injected by the JS compiler below this point.",
    mapFns,
  );
}

// ─── Component ───────────────────────────────────────────────────────────────
export default function RaymarchCanvas({ onReady }: Props) {
  const canvasRef  = useRef<HTMLCanvasElement>(null);

  // WebGPU core refs
  const deviceRef  = useRef<GPUDevice | null>(null);
  const ctxRef     = useRef<GPUCanvasContext | null>(null);
  const fmtRef     = useRef<GPUTextureFormat>("bgra8unorm");

  // Render pipeline
  const rpipeRef   = useRef<GPURenderPipeline | null>(null);
  const uBufRef    = useRef<GPUBuffer | null>(null);
  const bg0Ref     = useRef<GPUBindGroup | null>(null); // uniforms
  const bg1Ref     = useRef<GPUBindGroup | null>(null); // volume texture
  const bg2Ref     = useRef<GPUBindGroup | null>(null); // matcap
  const bg3Ref     = useRef<GPUBindGroup | null>(null); // colorVol + uploadedColorTex + normalMapTex

  // Color/normal texture resources
  const colorVolRef        = useRef<GPUTexture | null>(null);  // 128³ rgba8unorm painted color
  const uploadedColorRef   = useRef<GPUTexture | null>(null);  // user-uploaded 2D color image
  const normalMapTexRef    = useRef<GPUTexture | null>(null);  // user-uploaded 2D normal map
  const texSamplerRef      = useRef<GPUSampler | null>(null);  // shared linear sampler

  // Compute pipeline (brush)
  const cpipeRef   = useRef<GPUComputePipeline | null>(null);
  const vol        = useRef<{ a: GPUTexture; b: GPUTexture; ping: boolean }>({ a: null!, b: null!, ping: true });

  // Depth readback buffer (for unprojection)
  const depthTexRef  = useRef<GPUTexture | null>(null);
  const depthBufRef  = useRef<GPUBuffer | null>(null);
  const depthDataRef = useRef<Float32Array>(new Float32Array(1280 * 720));
  const depthReadPending = useRef<boolean>(false);
  const depthSizeRef = useRef<{ w: number; h: number }>({ w: 1280, h: 720 });

  // Animation + state
  const rafRef   = useRef<number>(0);
  const modeRef  = useRef<number>(0);
  const t0Ref    = useRef<number>(performance.now());
  const camRef   = useRef({ theta: 0.4, phi: 1.0, radius: 5 });
  const matcapRef = useRef<number>(0);
  const brushReadyRef = useRef(false);
  const brushCursorRef = useRef<BrushCursorState>({
    pos: [0, 0, 0], radius: 0.3, active: false, invert: false,
  });

  const nodes   = useSDFStore(s => s.nodes);
  const sculpt  = useSDFStore(s => s.sculpt);

  // ── Create 128³ r32float texture pre-baked with the default sphere ───────────
  // Pre-bake a sphere (world-space radius 1.0 at origin) so sculpt mode has
  // geometry immediately, even before the JS-side bake is triggered.
  function createVolumeTexture(device: GPUDevice): GPUTexture {
    const SIZE   = 128;
    const BOUNDS = 2.0;
    const data   = new Float32Array(SIZE * SIZE * SIZE);
    for (let z = 0; z < SIZE; z++)
    for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const wx = ((x / (SIZE - 1)) * 2 - 1) * BOUNDS;
      const wy = ((y / (SIZE - 1)) * 2 - 1) * BOUNDS;
      const wz = ((z / (SIZE - 1)) * 2 - 1) * BOUNDS;
      data[z * SIZE * SIZE + y * SIZE + x] = Math.sqrt(wx*wx + wy*wy + wz*wz) - 1.0;
    }
    const tex = device.createTexture({
      size: [SIZE, SIZE, SIZE],
      format: "r32float",
      dimension: "3d",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: tex },
      data,
      { bytesPerRow: SIZE * 4, rowsPerImage: SIZE },
      [SIZE, SIZE, SIZE],
    );
    return tex;
  }

  // ── Create 128³ rgba8unorm color volume (initialized to gray) ──────────────
  function createColorVolume(device: GPUDevice): GPUTexture {
    const SIZE = 128;
    const data = new Uint8Array(SIZE * SIZE * SIZE * 4);
    // Initialize all voxels to transparent (alpha=0) so unpainted areas
    // don't contribute to color blending
    data.fill(0);
    const tex = device.createTexture({
      size: [SIZE, SIZE, SIZE],
      format: "rgba8unorm",
      dimension: "3d",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: tex },
      data,
      { bytesPerRow: SIZE * 4, rowsPerImage: SIZE },
      [SIZE, SIZE, SIZE],
    );
    return tex;
  }

  // ── Build bind group for volume ─────────────────────────────────────────────
  function makeVolumeBindGroup(
    device: GPUDevice, layout: GPUBindGroupLayout,
    tex: GPUTexture,
  ): GPUBindGroup {
    return device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: tex.createView() },
      ],
    });
  }

  // ── Build bind group 3 (colorVol + uploadedColorTex + normalMapTex) ────────
  function makeGroup3(
    device: GPUDevice,
    layout: GPUBindGroupLayout,
    colorVol: GPUTexture,
    uploadedColor: GPUTexture,
    normalMap: GPUTexture,
    sampler: GPUSampler,
  ): GPUBindGroup {
    return device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: colorVol.createView()      },
        { binding: 1, resource: sampler                    },
        { binding: 2, resource: uploadedColor.createView() },
        { binding: 3, resource: sampler                    },
        { binding: 4, resource: normalMap.createView()     },
        { binding: 5, resource: sampler                    },
      ],
    });
  }

  // ── Build/rebuild render pipeline ──────────────────────────────────────────
  const buildRenderPipeline = useCallback(async (
    device: GPUDevice, fmt: GPUTextureFormat, nodes: SDFNode[], sculptActive = false,
  ) => {
    const wgsl = buildFragmentShader(nodes, sculptActive);

    let mod: GPUShaderModule;
    try {
      mod = device.createShaderModule({ code: wgsl });
      // Trigger compilation error check
      const info = await mod.getCompilationInfo();
      const errs = info.messages.filter(m => m.type === "error");
      if (errs.length) {
        console.error("[RaymarchCanvas] WGSL compile errors:");
        errs.forEach(e => console.error(`  line ${e.lineNum}: ${e.message}`));
        return null;
      }
    } catch (e) {
      console.error("[RaymarchCanvas] Shader module creation failed:", e);
      return null;
    }

    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module: mod, entryPoint: "vs_main" },
      fragment: {
        module: mod,
        entryPoint: "fs_main",
        targets: [
          { format: fmt },           // @location(0) color
          { format: "r32float" },    // @location(1) depth readback
        ],
      },
      primitive: { topology: "triangle-strip", stripIndexFormat: "uint32" },
    });

    console.log("[RaymarchCanvas] Pipeline compiled OK");
    return pipeline;
  }, []);

  // ── One-time WebGPU initialisation ─────────────────────────────────────────
  useEffect(() => {
    const canvas = canvasRef.current!;
    let destroyed = false;

    (async () => {
      if (!navigator.gpu) {
        console.error("[RaymarchCanvas] WebGPU not available in this browser");
        return;
      }
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) {
        console.error("[RaymarchCanvas] No WebGPU adapter found");
        return;
      }
      const device = await adapter.requestDevice();
      if (destroyed) return;
      deviceRef.current = device;

      device.lost.then(info => {
        console.error("[RaymarchCanvas] Device lost:", info.message);
      });

      // ── Canvas context ───────────────────────────────────────────────────
      const ctx = canvas.getContext("webgpu") as GPUCanvasContext;
      ctxRef.current = ctx;
      const fmt = navigator.gpu.getPreferredCanvasFormat();
      fmtRef.current = fmt;
      ctx.configure({ device, format: fmt, alphaMode: "premultiplied" });

      // ── Uniform buffer ───────────────────────────────────────────────────
      const uBuf = device.createBuffer({
        size: UNIFORM_SIZE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      uBufRef.current = uBuf;

      // ── Volume textures (Ping-Pong) ──────────────────────────────────────
      const volA = createVolumeTexture(device);
      const volB = createVolumeTexture(device);
      vol.current = { a: volA, b: volB, ping: true };

      // ── Color volume + fallback textures ─────────────────────────────────
      const colorVol    = createColorVolume(device);
      colorVolRef.current = colorVol;
      const whiteTex    = makeWhiteMatcap(device);
      const neutralNorm = makeNeutralNormalMap(device);
      uploadedColorRef.current  = whiteTex;
      normalMapTexRef.current   = neutralNorm;
      const texSampler  = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
      texSamplerRef.current = texSampler;

      // ── Matcap texture (white fallback) ──────────────────────────────────
      const matcapTex = makeWhiteMatcap(device);
      const matcapSmp = device.createSampler({ magFilter: "linear", minFilter: "linear" });

      // ── Build initial render pipeline ────────────────────────────────────
      const initState  = useSDFStore.getState();
      const initNodes  = initState.nodes;
      const initSculpt = initState.sculpt.isSculptMode || volumeIsBakedRef.current;
      const pipeline   = await buildRenderPipeline(device, fmt, initNodes, initSculpt);
      if (!pipeline || destroyed) return;
      rpipeRef.current = pipeline;

      // ── Bind groups ──────────────────────────────────────────────────────
      const bg0Layout = pipeline.getBindGroupLayout(0);
      const bg1Layout = pipeline.getBindGroupLayout(1);
      const bg2Layout = pipeline.getBindGroupLayout(2);
      const bg3Layout = pipeline.getBindGroupLayout(3);

      bg0Ref.current = device.createBindGroup({
        layout: bg0Layout,
        entries: [{ binding: 0, resource: { buffer: uBuf } }],
      });

      bg1Ref.current = makeVolumeBindGroup(device, bg1Layout, volA);

      bg2Ref.current = device.createBindGroup({
        layout: bg2Layout,
        entries: [
          { binding: 0, resource: matcapTex.createView() },
          { binding: 1, resource: matcapSmp },
        ],
      });

      bg3Ref.current = makeGroup3(device, bg3Layout, colorVol, whiteTex, neutralNorm, texSampler);

      // ── Compute pipeline (brush) ─────────────────────────────────────────
      const compMod = device.createShaderModule({ code: BRUSH_COMPUTE_SRC });
      const cpipe   = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: compMod, entryPoint: "main" },
      });
      cpipeRef.current = cpipe;
      brushReadyRef.current = true;

      // ── Depth readback texture + buffer ──────────────────────────────────
      const W = canvas.width  || 1280;
      const H = canvas.height || 720;
      depthTexRef.current = device.createTexture({
        size: [W, H],
        format: "r32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      depthBufRef.current = device.createBuffer({
        size: W * H * 4,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });

      // ── Canvas resize ─────────────────────────────────────────────────────
      const syncSize = () => {
        const dpr = devicePixelRatio;
        canvas.width  = canvas.clientWidth  * dpr;
        canvas.height = canvas.clientHeight * dpr;
        // Recreate depth tex when size changes
        if (deviceRef.current) {
          depthTexRef.current?.destroy();
          const nW = canvas.width || 1;
          const nH = canvas.height || 1;
          depthSizeRef.current = { w: nW, h: nH };
          depthTexRef.current = deviceRef.current.createTexture({
            size: [nW, nH],
            format: "r32float",
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
          });
          const byteSize = Math.ceil(nW * 4 / 256) * 256 * nH; // aligned
          depthBufRef.current?.destroy();
          depthBufRef.current = deviceRef.current.createBuffer({
            size: byteSize,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          });
          depthDataRef.current = new Float32Array(nW * nH);
        }
      };
      syncSize();
      const ro = new ResizeObserver(syncSize);
      ro.observe(canvas);

      // ── Expose CanvasApi ──────────────────────────────────────────────────
      onReady?.({
        setRenderMode:  (m) => { modeRef.current = m; },
        getCanvas:      () => canvas,
        dispatchBrush:  (hp, normal) => dispatchBrushCompute(hp, normal),
        bakeToSculpt:   (nodesToBake) => bakeAnalyticToVolume(nodesToBake),
        setBrushCursor: (worldPos, radius, invert) => {
          brushCursorRef.current = {
            pos:    worldPos ?? [0, 0, 0],
            radius,
            active: worldPos !== null,
            invert,
          };
        },
        unprojectHit,
        uploadColorTexture: async (dataUrl) => {
          const dev = deviceRef.current;
          if (!dev) return;
          uploadedColorRef.current?.destroy();
          uploadedColorRef.current = await loadDataUrlToTexture(dev, dataUrl);
          rebuildBg3(dev);
        },
        uploadNormalMap: async (dataUrl) => {
          const dev = deviceRef.current;
          if (!dev) return;
          normalMapTexRef.current?.destroy();
          normalMapTexRef.current = await loadDataUrlToTexture(dev, dataUrl);
          rebuildBg3(dev);
        },
      });

      // ── Render loop ───────────────────────────────────────────────────────
      const frame = () => {
        if (destroyed) return;
        renderFrame();
        rafRef.current = requestAnimationFrame(frame);
      };
      rafRef.current = requestAnimationFrame(frame);

      // ── Orbit controls ────────────────────────────────────────────────────
      let dragging = false, lastX = 0, lastY = 0;
      const sculptActive = () => useSDFStore.getState().sculpt.isSculptMode;

      const onDown = (e: MouseEvent) => {
        if (sculptActive() && !e.altKey) return; // sculpt mode: brush, not orbit
        dragging = true; lastX = e.clientX; lastY = e.clientY;
      };
      const onMove = (e: MouseEvent) => {
        if (!dragging) return;
        camRef.current.theta -= (e.clientX - lastX) * 0.005;
        camRef.current.phi    = Math.max(0.05, Math.min(Math.PI-0.05,
          camRef.current.phi + (e.clientY - lastY) * 0.005));
        lastX = e.clientX; lastY = e.clientY;
      };
      const onUp   = () => { dragging = false; };
      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        camRef.current.radius = Math.max(0.5, Math.min(50,
          camRef.current.radius * (1 + e.deltaY * 0.001)));
      };
      canvas.addEventListener("mousedown", onDown);
      window.addEventListener("mousemove",  onMove);
      window.addEventListener("mouseup",    onUp);
      canvas.addEventListener("wheel",      onWheel, { passive: false });

      return () => {
        destroyed = true;
        cancelAnimationFrame(rafRef.current);
        ro.disconnect();
        canvas.removeEventListener("mousedown", onDown);
        window.removeEventListener("mousemove",  onMove);
        window.removeEventListener("mouseup",    onUp);
        canvas.removeEventListener("wheel",      onWheel);
        device.destroy();
      };
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Recompile when nodes change ──────────────────────────────────────────────
  // Leading+trailing throttle: fire immediately on first change, then at most
  // once per 400ms while changes keep arriving. This makes brush feedback visible
  // during the stroke instead of only after the mouse is released.
  const recompileTimerRef   = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recompileActiveRef  = useRef<boolean>(false); // compile in-flight?
  const recompilePendingRef = useRef<boolean>(false); // change arrived while compiling?
  // Once the volume has been baked (sculpt mode activated at least once),
  // always use the sculpt volume as the geometry even after exiting sculpt mode.
  const volumeIsBakedRef    = useRef<boolean>(false);

  const doRecompile = useCallback(async () => {
    if (recompileActiveRef.current) {
      // Another compile is running; mark as pending and let it re-trigger.
      recompilePendingRef.current = true;
      return;
    }
    recompileActiveRef.current = true;
    recompilePendingRef.current = false;
    const device = deviceRef.current;
    if (device) {
      const state = useSDFStore.getState();
      const latestNodes  = state.nodes;
      // Use sculpt-volume map() if currently sculpting OR if volume has ever been
      // baked (so sculpt edits remain visible after exiting sculpt mode).
      const sculptActive = state.sculpt.isSculptMode || volumeIsBakedRef.current;
      const pipeline = await buildRenderPipeline(device, fmtRef.current, latestNodes, sculptActive);
      if (!pipeline) return;

      // Build all bind groups BEFORE swapping the pipeline ref.
      const bg0Layout = pipeline.getBindGroupLayout(0);
      const bg1Layout = pipeline.getBindGroupLayout(1);
      const bg2Layout = pipeline.getBindGroupLayout(2);
      const bg3Layout = pipeline.getBindGroupLayout(3);

      const newBg0 = uBufRef.current
        ? device.createBindGroup({ layout: bg0Layout, entries: [{ binding: 0, resource: { buffer: uBufRef.current } }] })
        : bg0Ref.current;
      // Always use the ACTIVE (most-recently-written) volume texture
      const activeVol = vol.current.ping ? vol.current.b : vol.current.a;
      const newBg1 = makeVolumeBindGroup(device, bg1Layout, activeVol);
      const matcapTex = makeWhiteMatcap(device);
      const matcapSmp = device.createSampler({ magFilter: "linear", minFilter: "linear" });
      const newBg2 = device.createBindGroup({
        layout: bg2Layout,
        entries: [
          { binding: 0, resource: matcapTex.createView() },
          { binding: 1, resource: matcapSmp },
        ],
      });
      const colorVol  = colorVolRef.current;
      const uploaded  = uploadedColorRef.current;
      const normalMap = normalMapTexRef.current;
      const texSmp    = texSamplerRef.current;
      const newBg3 = (colorVol && uploaded && normalMap && texSmp)
        ? makeGroup3(device, bg3Layout, colorVol, uploaded, normalMap, texSmp)
        : bg3Ref.current;

      // Atomic swap: renderFrame sees either all-old or all-new, never mixed.
      bg0Ref.current = newBg0!;
      bg1Ref.current = newBg1;
      bg2Ref.current = newBg2;
      bg3Ref.current = newBg3!;
      rpipeRef.current = pipeline;
    }
    recompileActiveRef.current = false;
    // If a change arrived while we were compiling, recompile once more.
    if (recompilePendingRef.current) {
      recompilePendingRef.current = false;
      doRecompile();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildRenderPipeline]);

  useEffect(() => {
    if (recompileTimerRef.current) clearTimeout(recompileTimerRef.current);
    recompileTimerRef.current = setTimeout(() => doRecompile(), 0);
  }, [nodes, doRecompile]);

  // ── Recompile + auto-bake when sculpt mode is toggled ──────────────────────
  const prevSculptModeRef = useRef(false);
  // Use a ref so the effect below can call bakeAnalyticToVolume without a
  // forward-reference issue (bakeAnalyticToVolume is defined later as useCallback).
  const bakeRef = useRef<(nodes: SDFNode[]) => void>(() => {});
  useEffect(() => {
    const nowActive = sculpt.isSculptMode;
    if (nowActive && !prevSculptModeRef.current) {
      // Just entered sculpt mode: bake current parametric nodes into the volume
      // so the sculpt volume matches the visible surface.
      bakeRef.current(useSDFStore.getState().nodes);
    }
    prevSculptModeRef.current = nowActive;
    // Recompile so shader switches between sculpt-only / parametric-only map()
    if (recompileTimerRef.current) clearTimeout(recompileTimerRef.current);
    recompileTimerRef.current = setTimeout(() => doRecompile(), 0);
  }, [sculpt.isSculptMode, doRecompile]);

  // ── Update matcap uniform when sculpt state changes ────────────────────────
  useEffect(() => {
    matcapRef.current = sculpt.matcapEnabled ? 1 : 0;
  }, [sculpt.matcapEnabled]);

  // ── Render one frame ───────────────────────────────────────────────────────
  const renderFrame = useCallback(() => {
    const device   = deviceRef.current;
    const ctx      = ctxRef.current;
    const pipeline = rpipeRef.current;
    const uBuf     = uBufRef.current;
    const bg0      = bg0Ref.current;
    const bg1      = bg1Ref.current;
    const bg2      = bg2Ref.current;
    const bg3      = bg3Ref.current;
    const depthTex = depthTexRef.current;
    if (!device || !ctx || !pipeline || !uBuf || !bg0 || !bg1 || !bg2 || !bg3 || !depthTex) return;

    // Camera
    const { theta, phi, radius } = camRef.current;
    const cx = radius * Math.sin(phi) * Math.sin(theta);
    const cy = radius * Math.cos(phi);
    const cz = radius * Math.sin(phi) * Math.cos(theta);
    const camPos: [number,number,number] = [cx, cy, cz];
    const { right, up, fwd } = buildCamera(camPos);

    const canvas  = canvasRef.current!;
    const aspect  = canvas.width / Math.max(canvas.height, 1);
    const time    = (performance.now() - t0Ref.current) / 1000;

    // Read current sculpt state for uniforms
    const sculptState = useSDFStore.getState().sculpt;
    const extra: ExtraUniforms = {
      colorBlend:  sculptState.colorTex.enabled ? sculptState.colorTex.blend : 0,
      nmEnabled:   sculptState.normalMap.enabled,
      nmUVScale:   sculptState.normalMap.uvScale,
      nmStrength:  sculptState.normalMap.normalStrength,
    };

    const uniforms = buildUniformData(camPos, right, up, fwd, aspect, 60, modeRef.current, time, matcapRef.current, brushCursorRef.current, extra);
    device.queue.writeBuffer(uBuf, 0, uniforms.buffer as ArrayBuffer);

    const colorView = ctx.getCurrentTexture().createView();
    const depthView = depthTex.createView();

    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [
        { view: colorView, loadOp: "clear", storeOp: "store", clearValue: [0.07,0.08,0.11,1] },
        { view: depthView, loadOp: "clear", storeOp: "store", clearValue: [1,0,0,1] },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg0);
    pass.setBindGroup(1, bg1);
    pass.setBindGroup(2, bg2);
    pass.setBindGroup(3, bg3);
    pass.draw(4);
    pass.end();

    // Copy depth texture to readback buffer (only if not currently mapped)
    const depthBuf = depthBufRef.current;
    const canReadback = depthBuf && !depthReadPending.current;
    if (canReadback) {
      const W = canvas.width;
      const H = canvas.height;
      const bytesPerRow = Math.ceil(W * 4 / 256) * 256;
      enc.copyTextureToBuffer(
        { texture: depthTex },
        { buffer: depthBuf, bytesPerRow, rowsPerImage: H },
        [W, H, 1]
      );
    }

    device.queue.submit([enc.finish()]);

    // Async readback (non-blocking, data will be 1-2 frames behind)
    if (canReadback) {
      readbackDepthAsync();
    }
  }, []);

  // ── Async depth buffer readback ────────────────────────────────────────────
  const readbackDepthAsync = useCallback(async () => {
    const device = deviceRef.current;
    const buf    = depthBufRef.current;
    if (!device || !buf || depthReadPending.current) return;

    depthReadPending.current = true;
    let mapped = false;
    try {
      await buf.mapAsync(GPUMapMode.READ);
      mapped = true;
      const { w, h } = depthSizeRef.current;
      const bytesPerRow = Math.ceil(w * 4 / 256) * 256;
      const data = new Float32Array(w * h);

      // Copy from mapped buffer, handling row alignment
      const mappedData = new Float32Array(buf.getMappedRange());
      for (let y = 0; y < h; y++) {
        const srcOffset = y * (bytesPerRow / 4);
        const dstOffset = y * w;
        for (let x = 0; x < w; x++) {
          data[dstOffset + x] = mappedData[srcOffset + x];
        }
      }
      depthDataRef.current = data;
    } catch {
      // Buffer might have been destroyed during resize
    }
    // Always unmap if we mapped, even on error
    try {
      if (mapped) buf.unmap();
    } catch { /* ignore */ }
    depthReadPending.current = false;
  }, []);

  // ── Unproject NDC + depth to world-space hit point ─────────────────────────
  const unprojectHit = useCallback((ndcX: number, ndcY: number): { hitPoint: [number,number,number]; normal: [number,number,number] } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;

    const { w, h } = depthSizeRef.current;
    const depthData = depthDataRef.current;

    // Convert NDC to pixel coordinates
    const px = Math.floor((ndcX + 1) * 0.5 * w);
    const py = Math.floor((1 - ndcY) * 0.5 * h); // flip Y

    if (px < 0 || px >= w || py < 0 || py >= h) return null;

    const depthIdx = py * w + px;
    const depth = depthData[depthIdx];

    // depth == 1 means far plane (no hit)
    if (depth >= 0.9999) {
      console.log("[Unproject] No hit at NDC:", ndcX.toFixed(2), ndcY.toFixed(2), "depth:", depth.toFixed(4));
      return null;
    }

    // Reconstruct world position
    // depth is stored as: d = 1.0 - dO / 60.0, where dO is ray distance
    // So dO = (1 - d) * 60.0
    const dO = (1 - depth) * 60.0;

    const { theta, phi, radius } = camRef.current;
    const cx = radius * Math.sin(phi) * Math.sin(theta);
    const cy = radius * Math.cos(phi);
    const cz = radius * Math.sin(phi) * Math.cos(theta);
    const camPos: [number,number,number] = [cx, cy, cz];
    const { right, up, fwd } = buildCamera(camPos);

    // Reconstruct ray direction from NDC
    const aspect = w / h;
    const fov = 60;
    const tanH = Math.tan(fov * 0.5 * Math.PI / 180);
    const rdLocal = [
      ndcX * aspect * tanH,
      ndcY * tanH,
      1
    ];
    // Transform to world space
    const rd = norm3([
      right[0] * rdLocal[0] + up[0] * rdLocal[1] + fwd[0] * rdLocal[2],
      right[1] * rdLocal[0] + up[1] * rdLocal[1] + fwd[1] * rdLocal[2],
      right[2] * rdLocal[0] + up[2] * rdLocal[1] + fwd[2] * rdLocal[2],
    ]);

    // Hit point
    const hitPoint: [number,number,number] = [
      camPos[0] + rd[0] * dO,
      camPos[1] + rd[1] * dO,
      camPos[2] + rd[2] * dO,
    ];

    // Approximate normal from depth neighbors (finite differences)
    const eps = 1;
    const getDepth = (dx: number, dy: number): number => {
      const nx = Math.max(0, Math.min(w - 1, px + dx));
      const ny = Math.max(0, Math.min(h - 1, py + dy));
      return depthData[ny * w + nx];
    };
    const dL = getDepth(-eps, 0);
    const dR = getDepth(eps, 0);
    const dU = getDepth(0, -eps);
    const dD = getDepth(0, eps);

    // Skip if neighbors are far plane
    if (dL >= 0.9999 || dR >= 0.9999 || dU >= 0.9999 || dD >= 0.9999) {
      return { hitPoint, normal: [rd[0], rd[1], rd[2]] }; // fallback to view direction
    }

    // Reconstruct world-space positions for neighboring pixels to get an accurate normal.
    // depth stored as d = 1 - dO/60, so dO = (1-d)*60
    const reconstructWorld = (depthVal: number, ndcXv: number, ndcYv: number): [number,number,number] => {
      const dOv = (1 - depthVal) * 60.0;
      const rdv = norm3([
        right[0] * (ndcXv * aspect * tanH) + up[0] * (ndcYv * tanH) + fwd[0],
        right[1] * (ndcXv * aspect * tanH) + up[1] * (ndcYv * tanH) + fwd[1],
        right[2] * (ndcXv * aspect * tanH) + up[2] * (ndcYv * tanH) + fwd[2],
      ]);
      return [camPos[0] + rdv[0]*dOv, camPos[1] + rdv[1]*dOv, camPos[2] + rdv[2]*dOv];
    };

    const ndcXR = ((px + eps) / w) * 2 - 1;
    const ndcXL = ((px - eps) / w) * 2 - 1;
    const ndcYU = (1 - (py - eps) / h) * 2 - 1;
    const ndcYD = (1 - (py + eps) / h) * 2 - 1;

    const pR = reconstructWorld(dR, ndcXR, ndcY);
    const pL = reconstructWorld(dL, ndcXL, ndcY);
    const pU = reconstructWorld(dU, ndcX, ndcYU);
    const pD = reconstructWorld(dD, ndcX, ndcYD);

    const tx: [number,number,number] = [pR[0]-pL[0], pR[1]-pL[1], pR[2]-pL[2]];
    const ty: [number,number,number] = [pU[0]-pD[0], pU[1]-pD[1], pU[2]-pD[2]];
    const normal: [number,number,number] = norm3(cross(tx, ty));

    return { hitPoint, normal };
  }, []);

  // ── Rebuild bg3 when textures change ──────────────────────────────────────
  const rebuildBg3 = useCallback((device: GPUDevice) => {
    const pipeline = rpipeRef.current;
    const colorVol  = colorVolRef.current;
    const uploaded  = uploadedColorRef.current;
    const normalMap = normalMapTexRef.current;
    const sampler   = texSamplerRef.current;
    if (!pipeline || !colorVol || !uploaded || !normalMap || !sampler) return;
    const layout = pipeline.getBindGroupLayout(3);
    bg3Ref.current = makeGroup3(device, layout, colorVol, uploaded, normalMap, sampler);
  }, []);

  // ── Dispatch brush compute ─────────────────────────────────────────────────
  const dispatchBrushCompute = useCallback((
    hitPoint: [number,number,number],
    hitNormal: [number,number,number],
  ) => {
    const device = deviceRef.current;
    const cpipe  = cpipeRef.current;
    if (!device || !cpipe || !brushReadyRef.current) return;

    const state = useSDFStore.getState();
    const { brush } = state.sculpt;

    // Map brush mode to compute brushType + strength sign
    const brushTypeIdx = brush.mode === "smooth" ? 1 : 0;
    // add = positive strength (inflate), sub = negative (dig)
    const strengthSigned = brush.strength * (brush.mode === "sub" ? -1 : 1);

    // Volume bounds = 2.0 world units (matches sdSculptVolume(p, 2.0) in shader)
    const BOUNDS = 2.0;
    const radiusLocal = brush.radius / BOUNDS;

    // Parse hex color
    const hex = brush.color.replace("#", "");
    const r = parseInt(hex.slice(0,2),16)/255;
    const g = parseInt(hex.slice(2,4),16)/255;
    const b2 = parseInt(hex.slice(4,6),16)/255;

    // BrushParams: hitPoint(vec3f), radius(f32), strength(f32), brushType(u32),
    //              paintColor(u32), _pad(f32), brushColor(vec3f), _pad(f32)
    // = 4 + 4 = 16 float32 slots = 64 bytes
    const params = new Float32Array(16);
    const u32p   = new Uint32Array(params.buffer);
    // Convert world-space hit point to local [-1,1] space that the compute shader uses
    params[0]=hitPoint[0]/BOUNDS; params[1]=hitPoint[1]/BOUNDS; params[2]=hitPoint[2]/BOUNDS;
    params[3]=radiusLocal;
    params[4]=strengthSigned;
    u32p[5]=brushTypeIdx;
    u32p[6]=1;  // paintColor = always paint color while sculpting
    params[7]=0;
    params[8]=r; params[9]=g; params[10]=b2;
    params[11]=0;

    const paramBuf = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(paramBuf, 0, params);

    // Ping-Pong SDF volume
    const { a, b, ping } = vol.current;
    const readTex  = ping ? a : b;
    const writeTex = ping ? b : a;
    vol.current.ping = !ping;

    const colorVol = colorVolRef.current!;
    const layout = cpipe.getBindGroupLayout(0);
    const bg = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: readTex.createView()  },
        { binding: 1, resource: writeTex.createView() },
        { binding: 2, resource: colorVol.createView() },
        { binding: 3, resource: { buffer: paramBuf }  },
      ],
    });

    const SIZE = 128;
    const WG   = 4;
    const dispatch = Math.ceil(SIZE / WG);

    const enc  = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(cpipe);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(dispatch, dispatch, dispatch);
    pass.end();
    device.queue.submit([enc.finish()]);

    // Update render bind group 1 to point at new active SDF texture
    if (rpipeRef.current) {
      const bg1Layout = rpipeRef.current.getBindGroupLayout(1);
      bg1Ref.current = makeVolumeBindGroup(device, bg1Layout, writeTex);
    }

    paramBuf.destroy();
  }, []);

  // ── Bake analytic nodes → volume texture ──────────────────────────────────
  // (CPU-side for now — a proper impl would use a compute shader)
  const bakeAnalyticToVolume = useCallback((nodesToBake: SDFNode[]) => {
    const device = deviceRef.current;
    if (!device) return;
    volumeIsBakedRef.current = true; // sculpt volume now has meaningful data
    const SIZE = 128;
    const data = new Float32Array(SIZE * SIZE * SIZE);

    // Simple CPU SDF evaluation for bake
    function evalSDF(px: number, py: number, pz: number): number {
      let d = 9999;
      nodesToBake.forEach((node, i) => {
        const [ox, oy, oz] = node.transform.position;
        let lx = px - ox, ly = py - oy, lz = pz - oz;
        const sc = node.transform.scale;
        if (sc !== 1) { lx /= sc; ly /= sc; lz /= sc; }

        let sd: number;
        if (node.type === "sphere") {
          sd = Math.sqrt(lx*lx+ly*ly+lz*lz) - (node.params.radius ?? 1);
        } else if (node.type === "box") {
          const [bx,by,bz] = [node.params.sizeX??0.5, node.params.sizeY??0.5, node.params.sizeZ??0.5];
          const qx=Math.abs(lx)-bx, qy=Math.abs(ly)-by, qz=Math.abs(lz)-bz;
          sd = Math.sqrt(Math.max(qx,0)**2+Math.max(qy,0)**2+Math.max(qz,0)**2) + Math.min(Math.max(qx,Math.max(qy,qz)),0);
        } else { sd = Math.sqrt(lx*lx+ly*ly+lz*lz) - 1; }
        if (sc !== 1) sd *= sc;

        if (i === 0) { d = sd; }
        else if (node.operation === "union")   { d = Math.min(d, sd); }
        else if (node.operation === "subtract"){ d = Math.max(-sd, d); }
        else if (node.operation === "intersect"){ d = Math.max(d, sd); }
        else if (node.operation === "smooth_union") {
          const k = node.smoothness ?? 0.5;
          const h = Math.max(0, Math.min(1, 0.5 + 0.5*(d-sd)/k));
          d = d*(1-h) + sd*h - k*h*(1-h);
        }
      });
      return d;
    }

    // Volume local coords [-1,1] correspond to world coords [-2,2] (BOUNDS=2.0).
    // evalSDF uses world-space node params (position, radius, etc.), so we must
    // evaluate at world-space positions.
    const BOUNDS = 2.0;
    for (let z = 0; z < SIZE; z++)
    for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const lx = (x/(SIZE-1))*2-1;
      const ly = (y/(SIZE-1))*2-1;
      const lz = (z/(SIZE-1))*2-1;
      data[z*SIZE*SIZE+y*SIZE+x] = evalSDF(lx*BOUNDS, ly*BOUNDS, lz*BOUNDS);
    }

    // Write into BOTH ping-pong textures so the active one is always up to date
    device.queue.writeTexture({ texture: vol.current.a }, data, { bytesPerRow: SIZE*4, rowsPerImage: SIZE }, [SIZE, SIZE, SIZE]);
    device.queue.writeTexture({ texture: vol.current.b }, data, { bytesPerRow: SIZE*4, rowsPerImage: SIZE }, [SIZE, SIZE, SIZE]);

    // Update render bg1 to show the freshly-baked volume immediately
    if (rpipeRef.current) {
      const activeVol = vol.current.ping ? vol.current.b : vol.current.a;
      bg1Ref.current = makeVolumeBindGroup(deviceRef.current!, rpipeRef.current.getBindGroupLayout(1), activeVol);
    }
  }, []);

  // Keep bakeRef in sync so the sculpt-mode useEffect can call it without forward-ref issues
  useEffect(() => { bakeRef.current = bakeAnalyticToVolume; }, [bakeAnalyticToVolume]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: "100%", height: "100%", display: "block", touchAction: "none" }}
    />
  );
}
