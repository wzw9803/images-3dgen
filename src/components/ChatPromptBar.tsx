import { useState, useRef } from "react";
import {
  Sparkles,
  Loader2,
  AlertCircle,
  Clock,
  Eye,
  X,
  ChevronUp,
  ChevronDown,
} from "lucide-react";
import type { CanvasApi } from "./RaymarchCanvas";
import { generateAIRender, captureCanvasBase64 } from "../services/aiRenderer";

// ─── Types ────────────────────────────────────────────────────────────────────
export interface HistoryItem {
  id: string;
  prompt: string;
  resultUrl: string;
  controls: { depth?: string; normal?: string };
  ts: number;
}

interface Props {
  canvasApi: CanvasApi | null;
  onResult: (item: HistoryItem) => void;
}

// ─── ControlNet chip ──────────────────────────────────────────────────────────
function CtrlChip({
  label,
  active,
  color,
  onToggle,
}: {
  label: string;
  active: boolean;
  color: string; // tailwind class for active ring/bg
  onToggle: () => void;
}) {
  return (
    <button
      onClick={onToggle}
      className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border transition-all select-none ${
        active
          ? `${color} border-opacity-50`
          : "bg-zinc-700/40 border-zinc-700 text-zinc-600 hover:text-zinc-400"
      }`}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full transition-colors ${
          active ? "opacity-100" : "bg-zinc-600 opacity-50"
        }`}
      />
      {label}
    </button>
  );
}

// ─── History strip ────────────────────────────────────────────────────────────
function HistoryStrip({
  items,
  onPick,
  onClose,
}: {
  items: HistoryItem[];
  onPick: (item: HistoryItem) => void;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<HistoryItem | null>(null);

  return (
    <div className="mb-1.5 bg-zinc-800/95 border border-zinc-700 rounded-xl backdrop-blur-sm overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-zinc-700/60">
        <span className="text-[11px] text-zinc-500 font-light flex items-center gap-1.5">
          <Clock size={10} />
          历史记录 · {items.length} 条
        </span>
        <button onClick={onClose} className="text-zinc-600 hover:text-zinc-300 transition-colors">
          <X size={11} />
        </button>
      </div>

      {/* Two-column layout when detail is open */}
      <div className="flex">
        {/* Thumbnail strip (always visible) */}
        <div className="flex gap-2 p-2 overflow-x-auto flex-1">
          {items.map((item) => (
            <button
              key={item.id}
              onClick={() => { onPick(item); setDetail(item); }}
              className="shrink-0 group text-left"
              title={item.prompt}
            >
              {/* Result thumb */}
              <div
                className={`w-[72px] h-[72px] rounded-md overflow-hidden border transition-colors ${
                  detail?.id === item.id
                    ? "border-blue-500"
                    : "border-zinc-700 group-hover:border-zinc-500"
                }`}
              >
                <img
                  src={item.resultUrl}
                  alt=""
                  className="w-full h-full object-cover"
                />
              </div>
              <p className="text-[10px] text-zinc-500 mt-1 w-[72px] truncate font-light">
                {item.prompt}
              </p>
              <p className="text-[10px] text-zinc-700 font-light">
                {new Date(item.ts).toLocaleTimeString("zh-CN", {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </p>
            </button>
          ))}
        </div>

        {/* Detail panel (slides in when an item is selected) */}
        {detail && (
          <div className="w-56 shrink-0 border-l border-zinc-700/60 p-2.5 space-y-2">
            <div className="flex items-start justify-between gap-1">
              <p className="text-[11px] text-zinc-300 font-light leading-snug flex-1">
                {detail.prompt}
              </p>
              <button
                onClick={() => setDetail(null)}
                className="text-zinc-600 hover:text-zinc-400 shrink-0 mt-0.5"
              >
                <X size={10} />
              </button>
            </div>
            {/* Control images */}
            {(detail.controls.depth || detail.controls.normal) && (
              <div className="space-y-1">
                <p className="text-[10px] text-zinc-600 uppercase tracking-wide font-light">
                  控制图
                </p>
                <div className="flex gap-1.5">
                  {detail.controls.depth && (
                    <div className="flex-1 space-y-0.5">
                      <p className="text-[10px] text-zinc-600">深度</p>
                      <img
                        src={detail.controls.depth}
                        className="w-full rounded-sm border border-zinc-700"
                        alt="depth"
                      />
                    </div>
                  )}
                  {detail.controls.normal && (
                    <div className="flex-1 space-y-0.5">
                      <p className="text-[10px] text-zinc-600">法线</p>
                      <img
                        src={detail.controls.normal}
                        className="w-full rounded-sm border border-zinc-700"
                        alt="normal"
                      />
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────
export default function ChatPromptBar({ canvasApi, onResult }: Props) {
  const [prompt, setPrompt]         = useState("metallic sci-fi sculpture, studio lighting, photorealistic 8k");
  const [history, setHistory]       = useState<HistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);

  // ControlNet toggles
  const [useDepth,  setUseDepth]  = useState(true);
  const [useNormal, setUseNormal] = useState(true);

  // Inline preview of the control images
  const [ctrlPreviews, setCtrlPreviews] = useState<{ depth?: string; normal?: string } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Generation state
  const [loading, setLoading] = useState(false);
  const [status,  setStatus]  = useState("");
  const [error,   setError]   = useState("");

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // ── helpers ────────────────────────────────────────────────────────────────
  const captureMode = async (mode: 1 | 2): Promise<string> => {
    if (!canvasApi) return "";
    canvasApi.setRenderMode(mode);
    await new Promise(r => requestAnimationFrame(r));
    await new Promise(r => requestAnimationFrame(r));
    const url = captureCanvasBase64(canvasApi.getCanvas());
    canvasApi.setRenderMode(0);
    return url;
  };

  // ── preview control images ─────────────────────────────────────────────────
  const handlePreview = async () => {
    if (!canvasApi || previewLoading) return;
    if (ctrlPreviews) { setCtrlPreviews(null); return; }
    setPreviewLoading(true);
    const result: { depth?: string; normal?: string } = {};
    if (useDepth)  result.depth  = await captureMode(1);
    if (useNormal) result.normal = await captureMode(2);
    setCtrlPreviews(Object.keys(result).length ? result : null);
    setPreviewLoading(false);
  };

  // ── generate ───────────────────────────────────────────────────────────────
  const handleGenerate = async () => {
    if (!canvasApi || loading || !prompt.trim()) return;
    setLoading(true);
    setError("");
    setCtrlPreviews(null);

    let depthBase64  = "";
    let normalBase64 = "";

    try {
      if (useDepth)  { setStatus("捕获深度图…");  depthBase64  = await captureMode(1); }
      if (useNormal) { setStatus("捕获法线图…");  normalBase64 = await captureMode(2); }

      const result = await generateAIRender(
        { prompt, depthBase64, normalBase64 },
        msg => setStatus(msg)
      );

      if (result.error) {
        setError(result.error);
      } else if (result.images?.length) {
        const item: HistoryItem = {
          id:         `hist-${Date.now()}`,
          prompt,
          resultUrl:  result.images[0],
          controls:   { depth: depthBase64 || undefined, normal: normalBase64 || undefined },
          ts:         Date.now(),
        };
        setHistory(prev => [item, ...prev]);
        onResult(item);
        setShowHistory(true);
      }
    } catch (e) {
      canvasApi.setRenderMode(0);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
      setStatus("");
    }
  };

  const autoResize = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  };

  // ── render ─────────────────────────────────────────────────────────────────
  return (
    <div
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 flex flex-col"
      style={{ width: "min(720px, 88vw)" }}
    >
      {/* History strip */}
      {showHistory && history.length > 0 && (
        <HistoryStrip
          items={history}
          onPick={onResult}
          onClose={() => setShowHistory(false)}
        />
      )}

      {/* Main bar */}
      <div className="bg-zinc-800/95 border border-zinc-700 rounded-xl backdrop-blur-sm shadow-2xl overflow-hidden">

        {/* Top: toolbar row */}
        <div className="flex items-center gap-2 px-3 pt-2 pb-1.5 border-b border-zinc-700/40">
          {/* History toggle */}
          <button
            onClick={() => setShowHistory(v => !v)}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border transition-all select-none ${
              showHistory && history.length > 0
                ? "bg-zinc-600/60 border-zinc-500 text-zinc-200"
                : "bg-zinc-700/40 border-zinc-700 text-zinc-500 hover:text-zinc-300"
            }`}
          >
            <Clock size={10} />
            {history.length > 0 ? `历史 (${history.length})` : "历史"}
            {history.length > 0
              ? showHistory ? <ChevronDown size={10} /> : <ChevronUp size={10} />
              : null
            }
          </button>

          <span className="w-px h-3.5 bg-zinc-700 shrink-0" />

          {/* ControlNet section label */}
          <span className="text-[10px] text-zinc-600 font-light select-none shrink-0">控制图</span>

          {/* Depth chip */}
          <CtrlChip
            label="深度图"
            active={useDepth}
            color="bg-sky-500/15 border-sky-500/40 text-sky-300"
            onToggle={() => setUseDepth(v => !v)}
          />

          {/* Normal chip */}
          <CtrlChip
            label="法线图"
            active={useNormal}
            color="bg-violet-500/15 border-violet-500/40 text-violet-300"
            onToggle={() => setUseNormal(v => !v)}
          />

          {/* Preview button */}
          <button
            onClick={handlePreview}
            disabled={(!useDepth && !useNormal) || !canvasApi || previewLoading}
            className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] border transition-all select-none ${
              ctrlPreviews
                ? "bg-zinc-600/60 border-zinc-500 text-zinc-200"
                : "bg-zinc-700/40 border-zinc-700 text-zinc-500 hover:text-zinc-300"
            } disabled:opacity-30 disabled:cursor-not-allowed`}
          >
            {previewLoading ? <Loader2 size={9} className="animate-spin" /> : <Eye size={10} />}
            预览
          </button>
        </div>

        {/* ControlNet image preview strip */}
        {ctrlPreviews && (
          <div className="mx-3 mt-2 p-2 bg-zinc-900/60 rounded-md border border-zinc-700/50 flex items-start gap-3">
            {ctrlPreviews.depth && (
              <div className="space-y-1">
                <p className="text-[10px] text-zinc-600 font-light">深度图</p>
                <img
                  src={ctrlPreviews.depth}
                  alt="depth"
                  className="h-16 w-auto rounded-sm border border-zinc-700"
                />
              </div>
            )}
            {ctrlPreviews.normal && (
              <div className="space-y-1">
                <p className="text-[10px] text-zinc-600 font-light">法线图</p>
                <img
                  src={ctrlPreviews.normal}
                  alt="normal"
                  className="h-16 w-auto rounded-sm border border-zinc-700"
                />
              </div>
            )}
            <button
              onClick={() => setCtrlPreviews(null)}
              className="ml-auto text-zinc-600 hover:text-zinc-400 self-start"
            >
              <X size={11} />
            </button>
          </div>
        )}

        {/* Status / Error */}
        {(error || (loading && status)) && (
          <div className="px-3 pt-1.5">
            {error && (
              <p className="flex items-center gap-1.5 text-[11px] text-red-400 font-light">
                <AlertCircle size={10} className="shrink-0" />
                {error}
              </p>
            )}
            {loading && status && (
              <p className="flex items-center gap-1.5 text-[11px] text-zinc-400 font-light">
                <Loader2 size={10} className="animate-spin shrink-0" />
                {status}
              </p>
            )}
          </div>
        )}

        {/* Bottom: text input + send */}
        <div className="flex items-end gap-2 px-3 py-2.5">
          <textarea
            ref={textareaRef}
            value={prompt}
            rows={1}
            placeholder="描述材质与风格，Enter 发送 · Shift+Enter 换行…"
            className="flex-1 bg-transparent text-sm text-zinc-200 font-light placeholder-zinc-600 resize-none outline-none leading-relaxed"
            style={{ minHeight: "22px", maxHeight: "120px" }}
            onChange={e => {
              setPrompt(e.target.value);
              autoResize(e.target);
            }}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleGenerate();
              }
            }}
          />
          <button
            onClick={handleGenerate}
            disabled={loading || !canvasApi || !prompt.trim()}
            className="shrink-0 w-8 h-8 flex items-center justify-center rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {loading
              ? <Loader2 size={14} className="text-white animate-spin" />
              : <Sparkles size={14} className="text-white" />
            }
          </button>
        </div>
      </div>
    </div>
  );
}
