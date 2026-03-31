import { useState, useRef, useEffect, useCallback } from "react";
import {
  ChevronDown, ChevronRight, X,
  Download, GripVertical, Sparkles,
} from "lucide-react";
import RaymarchCanvas, { CanvasApi } from "./components/RaymarchCanvas";
import NodePanel from "./components/NodePanel";
import ChatPromptBar, { HistoryItem } from "./components/ChatPromptBar";
import { useSDFStore } from "./store/useSDFStore";
import { generateAIRender, captureCanvasBase64 } from "./services/aiRenderer";

export default function App() {
  const [canvasApi, setCanvasApi] = useState<CanvasApi | null>(null);
  const [aiResult,  setAiResult]  = useState<HistoryItem | null>(null);
  const [panelPos,  setPanelPos]  = useState({ x: 20, y: 20 });
  const [collapsed, setCollapsed] = useState(false);
  const panelPosRef  = useRef({ x: 20, y: 20 });
  const dragRef      = useRef({ on: false, ox: 0, oy: 0 });
  const aiDebounceRef    = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canvasApiRef     = useRef<CanvasApi | null>(null);
  const brushThrottleRef = useRef<number>(0);

  const sculpt = useSDFStore(s => s.sculpt);

  // Keep ref in sync so callbacks don't capture stale closure
  useEffect(() => { canvasApiRef.current = canvasApi; }, [canvasApi]);

  // ── Panel drag ───────────────────────────────────────────────────────────
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current.on) return;
      const panelW = Math.max(240, window.innerWidth * 0.25);
      const x = Math.max(0, Math.min(window.innerWidth  - panelW, e.clientX - dragRef.current.ox));
      const y = Math.max(0, Math.min(window.innerHeight - 44,     e.clientY - dragRef.current.oy));
      panelPosRef.current = { x, y };
      setPanelPos({ x, y });
    };
    const onUp = () => { dragRef.current.on = false; };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup",   onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup",   onUp);
    };
  }, []);

  const startDrag = (e: React.MouseEvent) => {
    dragRef.current = { on: true, ox: e.clientX - panelPosRef.current.x, oy: e.clientY - panelPosRef.current.y };
    e.preventDefault();
  };

  // ── Trigger auto-AI (debounced) ──────────────────────────────────────────
  const triggerAutoAI = useCallback(async () => {
    const api = canvasApiRef.current;
    if (!api) return;
    const state = useSDFStore.getState();
    if (!state.sculpt.autoGenerate.enabled) return;

    api.setRenderMode(1);
    await new Promise(r => requestAnimationFrame(r));
    await new Promise(r => requestAnimationFrame(r));
    const depthBase64 = captureCanvasBase64(api.getCanvas());

    api.setRenderMode(2);
    await new Promise(r => requestAnimationFrame(r));
    await new Promise(r => requestAnimationFrame(r));
    const normalBase64 = captureCanvasBase64(api.getCanvas());

    api.setRenderMode(0);

    generateAIRender(
      { prompt: "a metallic sci-fi sculpture, studio lighting, photorealistic, 8k", depthBase64, normalBase64 },
      () => {},
    ).then(result => {
      if (result.images?.length) {
        setAiResult({ id: `auto-${Date.now()}`, prompt: "auto-generate", resultUrl: result.images[0], controls: {}, ts: Date.now() });
      }
    }).catch(() => {});
  }, []);

  // ── Mirror a hit point across symmetry axis ──────────────────────────────
  function mirrorPoint(
    p: [number,number,number],
    axis: "x" | "y" | "z",
  ): [number,number,number] {
    return [
      axis === "x" ? -p[0] : p[0],
      axis === "y" ? -p[1] : p[1],
      axis === "z" ? -p[2] : p[2],
    ];
  }
  function mirrorNormal(
    n: [number,number,number],
    axis: "x" | "y" | "z",
  ): [number,number,number] {
    return [
      axis === "x" ? -n[0] : n[0],
      axis === "y" ? -n[1] : n[1],
      axis === "z" ? -n[2] : n[2],
    ];
  }

  // ── Sculpt pointer events ────────────────────────────────────────────────
  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!sculpt.isSculptMode) return;
    if (e.altKey) return; // alt = orbit

    const api = canvasApiRef.current;
    if (!api) return;

    const canvas = api.getCanvas();
    const rect   = canvas.getBoundingClientRect();
    const ndcX   = ((e.clientX - rect.left) / rect.width)  * 2 - 1;
    const ndcY   = -(((e.clientY - rect.top)  / rect.height) * 2 - 1);

    const hit = api.unprojectHit(ndcX, ndcY);

    const { brush, symmetry } = useSDFStore.getState().sculpt;

    // Always update brush cursor (hover, no click needed)
    api.setBrushCursor(
      hit ? hit.hitPoint : null,
      brush.radius,
      brush.mode === "sub",
    );

    // Only deform on LMB press
    if (!(e.buttons & 1)) return;
    if (!hit) return;

    // Throttle deformation to ~20fps to avoid flooding the GPU
    const now = performance.now();
    if (now - brushThrottleRef.current < 50) return;
    brushThrottleRef.current = now;

    // Dispatch to SDF volume
    api.dispatchBrush(hit.hitPoint, hit.normal);

    // Symmetry: dispatch mirrored brush
    if (symmetry !== "off") {
      const mirroredPoint  = mirrorPoint(hit.hitPoint, symmetry);
      const mirroredNormal = mirrorNormal(hit.normal, symmetry);
      api.dispatchBrush(mirroredPoint, mirroredNormal);
    }

    // Debounce auto-AI
    if (sculpt.autoGenerate.enabled) {
      if (aiDebounceRef.current) clearTimeout(aiDebounceRef.current);
      aiDebounceRef.current = setTimeout(triggerAutoAI, sculpt.autoGenerate.delayMs);
    }
  }, [sculpt, triggerAutoAI]);

  const handlePointerLeave = useCallback(() => {
    canvasApiRef.current?.setBrushCursor(null, 0, false);
  }, []);


  return (
    <div className="w-screen h-screen bg-zinc-900 overflow-hidden relative">

      {/* ── Left 50%: 3D viewport ── */}
      <div
        className="absolute inset-y-0 left-0 w-1/2 border-r border-zinc-700"
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
      >
        <RaymarchCanvas onReady={setCanvasApi} />
        <span className="absolute top-2 left-3 text-[10px] text-zinc-700 pointer-events-none select-none font-light">
          {sculpt.isSculptMode ? "左键雕刻 · Alt+左键旋转 · 滚轮缩放" : "拖拽旋转 · 滚轮缩放"}
        </span>
        <span className="absolute bottom-2 left-3 text-[10px] text-zinc-700 pointer-events-none select-none font-light">
          SDF Sculpt · WebGPU
        </span>

        {/* Sculpt mode indicator */}
        {sculpt.isSculptMode && (
          <div className="absolute top-2 right-3 flex items-center gap-1.5 pointer-events-none">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
            <span className="text-[10px] text-emerald-400 font-medium">雕刻模式</span>
          </div>
        )}

      </div>

      {/* ── Right 50%: AI preview ── */}
      <div className="absolute inset-y-0 right-0 w-1/2 flex items-center justify-center">
        {aiResult ? (
          <div className="relative w-full h-full flex items-center justify-center bg-zinc-950">
            <img
              src={aiResult.resultUrl}
              alt="AI render"
              className="max-w-full max-h-full object-contain"
            />
            <div className="absolute bottom-0 left-0 right-0 px-3 py-2 bg-gradient-to-t from-black/70 to-transparent">
              <p className="text-[11px] text-zinc-300 font-light truncate">{aiResult.prompt}</p>
            </div>
            <div className="absolute top-3 right-3 flex gap-1.5">
              <a href={aiResult.resultUrl} download="ai-render.png" target="_blank" rel="noreferrer">
                <button className="w-6 h-6 flex items-center justify-center rounded-md bg-zinc-800/80 border border-zinc-700 text-zinc-400 hover:text-zinc-200 transition-colors">
                  <Download size={11} />
                </button>
              </a>
              <button
                onClick={() => setAiResult(null)}
                className="w-6 h-6 flex items-center justify-center rounded-md bg-zinc-800/80 border border-zinc-700 text-zinc-400 hover:text-zinc-200 transition-colors"
              >
                <X size={11} />
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 select-none pointer-events-none">
            <div className="w-14 h-14 rounded-xl border-2 border-dashed border-zinc-800 flex items-center justify-center">
              <Sparkles size={20} className="text-zinc-800" />
            </div>
            <p className="text-sm text-zinc-700 font-light">AI 渲染结果</p>
            <p className="text-xs text-zinc-800 font-light">在底部输入提示词并生成</p>
          </div>
        )}
      </div>

      {/* ── Floating control panel ── */}
      <div
        className="absolute bg-zinc-800 border border-zinc-700 rounded-md shadow-2xl overflow-hidden"
        style={{ top: panelPos.y, left: panelPos.x, width: "clamp(240px, 25vw, 360px)", zIndex: 50 }}
      >
        <div
          className="flex items-center gap-2 px-2.5 py-2 cursor-grab active:cursor-grabbing border-b border-zinc-700 select-none"
          onMouseDown={startDrag}
        >
          <GripVertical size={11} className="text-zinc-600 shrink-0" />
          <div className="flex items-center gap-1.5 flex-1 min-w-0">
            <div className="w-3 h-3 rounded-sm bg-gradient-to-br from-blue-500 to-violet-600 shrink-0" />
            <span className="text-xs font-medium text-zinc-300 truncate">SDF Modeler</span>
          </div>
          <button
            onMouseDown={e => e.stopPropagation()}
            onClick={() => setCollapsed(v => !v)}
            className="text-zinc-600 hover:text-zinc-300 transition-colors p-0.5"
          >
            {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          </button>
        </div>

        {!collapsed && (
          <div className="overflow-y-auto" style={{ maxHeight: "calc(100vh - 120px)" }}>
            <NodePanel canvasApi={canvasApi} />
          </div>
        )}
      </div>

      {/* ── Bottom chat prompt bar ── */}
      <ChatPromptBar
        canvasApi={canvasApi}
        onResult={item => setAiResult(item)}
      />
    </div>
  );
}
