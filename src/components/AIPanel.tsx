import { useState, useRef } from "react";
import { Sparkles, X, Download, Loader2, AlertCircle } from "lucide-react";
import { generateAIRender, captureCanvasBase64 } from "../services/aiRenderer";

interface AIPanelProps {
  canvasApi: {
    setRenderMode: (mode: number) => void;
    getCanvas: () => HTMLCanvasElement;
  } | null;
}

export default function AIPanel({ canvasApi }: AIPanelProps) {
  const [prompt, setPrompt] = useState(
    "a metallic sci-fi sculpture, studio lighting, photorealistic, 8k"
  );
  const [status, setStatus] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<string[]>([]);
  const [error, setError] = useState<string>("");
  const [previewImages, setPreviewImages] = useState<{ depth: string; normal: string } | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const abortRef = useRef(false);

  const handleGenerate = async () => {
    if (!canvasApi) {
      setError("3D 视图未就绪，请稍候重试");
      return;
    }

    setLoading(true);
    setError("");
    setResults([]);
    abortRef.current = false;

    try {
      // 1. Capture depth map
      setStatus("捕获深度图…");
      canvasApi.setRenderMode(1);
      await new Promise((r) => requestAnimationFrame(r));
      await new Promise((r) => requestAnimationFrame(r));
      const depthBase64 = captureCanvasBase64(canvasApi.getCanvas());

      // 2. Capture normal map
      setStatus("捕获法线图…");
      canvasApi.setRenderMode(2);
      await new Promise((r) => requestAnimationFrame(r));
      await new Promise((r) => requestAnimationFrame(r));
      const normalBase64 = captureCanvasBase64(canvasApi.getCanvas());

      // 3. Restore beauty pass
      canvasApi.setRenderMode(0);

      setPreviewImages({ depth: depthBase64, normal: normalBase64 });

      // 4. Send to AI
      const result = await generateAIRender(
        { prompt, depthBase64, normalBase64 },
        (msg) => setStatus(msg)
      );

      if (result.error) {
        setError(result.error);
      } else if (result.images?.length) {
        setResults(result.images);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      canvasApi.setRenderMode(0);
    } finally {
      setLoading(false);
      setStatus("");
    }
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-gray-700/50">
        <h2 className="text-sm font-semibold text-gray-200 flex items-center gap-1.5">
          <Sparkles size={14} className="text-purple-400" />
          AI 渲染
        </h2>
        <p className="text-xs text-gray-500 mt-0.5">基于 LiblibAI SDXL ControlNet</p>
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3">
        {/* Prompt input */}
        <div>
          <label className="text-xs text-gray-400 mb-1 block">正向提示词</label>
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={3}
            className="w-full bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-xs text-gray-200 resize-none focus:outline-none focus:border-purple-500"
          />
        </div>

        {/* Preview toggles */}
        {previewImages && (
          <div>
            <button
              onClick={() => setShowPreview((v) => !v)}
              className="text-xs text-gray-500 hover:text-gray-300 underline"
            >
              {showPreview ? "隐藏" : "查看"}控制图
            </button>
            {showPreview && (
              <div className="flex gap-2 mt-2">
                <div className="flex-1">
                  <p className="text-xs text-gray-500 mb-1">深度图</p>
                  <img src={previewImages.depth} className="rounded w-full" />
                </div>
                <div className="flex-1">
                  <p className="text-xs text-gray-500 mb-1">法线图</p>
                  <img src={previewImages.normal} className="rounded w-full" />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Error */}
        {error && (
          <div className="flex items-start gap-2 p-2 bg-red-900/30 border border-red-700/40 rounded text-xs text-red-300">
            <AlertCircle size={13} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Results */}
        {results.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs text-gray-400">生成结果</p>
            {results.map((url, i) => (
              <div key={i} className="relative group rounded overflow-hidden">
                <img src={url} alt={`AI render ${i + 1}`} className="w-full rounded" />
                <a
                  href={url}
                  download={`ai-render-${i + 1}.png`}
                  target="_blank"
                  rel="noreferrer"
                  className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity bg-black/60 p-1.5 rounded"
                >
                  <Download size={13} className="text-white" />
                </a>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Generate button */}
      <div className="px-3 pb-4 pt-2 border-t border-gray-700/50">
        {loading && status && (
          <p className="text-xs text-gray-500 mb-2 flex items-center gap-1.5">
            <Loader2 size={11} className="animate-spin" />
            {status}
          </p>
        )}
        <button
          onClick={handleGenerate}
          disabled={loading || !canvasApi}
          className="w-full py-2 rounded-lg bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-500 hover:to-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-sm font-semibold text-white flex items-center justify-center gap-2 transition-all"
        >
          {loading ? (
            <>
              <Loader2 size={14} className="animate-spin" />
              生成中…
            </>
          ) : (
            <>
              <Sparkles size={14} />
              生成 AI 渲染
            </>
          )}
        </button>
      </div>
    </div>
  );
}
