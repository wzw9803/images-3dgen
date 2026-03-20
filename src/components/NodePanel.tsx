import { useState } from "react";
import { Plus, Trash2, ChevronUp, ChevronDown, Circle, Box, Donut } from "lucide-react";
import { useSDFStore, SDFNode, ShapeType, Operation } from "../store/useSDFStore";

// ─── Static config ────────────────────────────────────────────────────────────
const SHAPE_ICONS: Record<ShapeType, React.ReactNode> = {
  sphere: <Circle size={11} />,
  box:    <Box    size={11} />,
  torus:  <Donut  size={11} />,
};
const SHAPE_LABELS:  Record<ShapeType, string>  = { sphere: "球体", box: "立方体", torus: "圆环" };
const OP_LABELS:     Record<Operation, string>  = { union: "并集", subtract: "差集", intersect: "交集", smooth_union: "平滑并" };
const OP_CHIP:       Record<Operation, string>  = {
  union:       "bg-blue-500/20 text-blue-400",
  subtract:    "bg-red-500/20  text-red-400",
  intersect:   "bg-amber-500/20 text-amber-400",
  smooth_union:"bg-violet-500/20 text-violet-400",
};

const DEFAULT_NODE: Record<ShapeType, Omit<SDFNode, "id">> = {
  sphere: { type: "sphere", operation: "union", transform: { position: [0,0,0], rotation: [0,0,0], scale: 1 }, params: { radius: 1.0  }, material: { color: "#4f9eff", roughness: 0.4 } },
  box:    { type: "box",    operation: "union", transform: { position: [0,0,0], rotation: [0,0,0], scale: 1 }, params: { sizeX: 0.8, sizeY: 0.8, sizeZ: 0.8 }, material: { color: "#ff6b4f", roughness: 0.5 } },
  torus:  { type: "torus",  operation: "union", transform: { position: [0,0,0], rotation: [0,0,0], scale: 1 }, params: { outerR: 1.0, innerR: 0.3 }, material: { color: "#4fffa0", roughness: 0.3 } },
};

// ─── Slider row ───────────────────────────────────────────────────────────────
function Slider({ label, value, min, max, step = 0.01, onChange }: {
  label: string; value: number; min: number; max: number; step?: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-12 text-[11px] text-zinc-500 font-light shrink-0">{label}</span>
      <input
        type="range" min={min} max={max} step={step} value={value}
        onChange={e => onChange(parseFloat(e.target.value))}
        className="flex-1 h-0.5 accent-blue-500 cursor-pointer"
      />
      <span className="w-9 text-[11px] text-zinc-400 text-right font-light tabular-nums">
        {value.toFixed(2)}
      </span>
    </div>
  );
}

// ─── Node card ────────────────────────────────────────────────────────────────
function NodeCard({ node, index, total }: { node: SDFNode; index: number; total: number }) {
  const [open, setOpen] = useState(index === 0);
  const { updateNode, removeNode, reorderNodes } = useSDFStore();

  const patch = (u: Partial<SDFNode>) => updateNode(node.id, u);
  const patchParam = (k: string, v: number) => patch({ params: { ...node.params, [k]: v } });
  const patchPos = (axis: 0 | 1 | 2, v: number) => {
    const p = [...node.transform.position] as [number, number, number];
    p[axis] = v;
    patch({ transform: { ...node.transform, position: p } });
  };

  return (
    <div className="border border-zinc-700 rounded-md overflow-hidden">
      {/* Header */}
      <div
        className="flex items-center gap-1.5 px-2.5 py-1.5 cursor-pointer hover:bg-zinc-700/40 select-none bg-zinc-800/60"
        onClick={() => setOpen(v => !v)}
      >
        <span className="text-zinc-500">{SHAPE_ICONS[node.type]}</span>
        <span className="text-xs text-zinc-300 font-light flex-1">{SHAPE_LABELS[node.type]}</span>
        {index > 0 && (
          <span className={`text-[10px] px-1 py-0.5 rounded ${OP_CHIP[node.operation]}`}>
            {OP_LABELS[node.operation]}
          </span>
        )}
        <div className="flex items-center gap-0.5 ml-1">
          <button onClick={e => { e.stopPropagation(); reorderNodes(index, index - 1); }}
            disabled={index === 0} className="p-0.5 text-zinc-600 hover:text-zinc-300 disabled:opacity-20">
            <ChevronUp size={11} />
          </button>
          <button onClick={e => { e.stopPropagation(); reorderNodes(index, index + 1); }}
            disabled={index === total - 1} className="p-0.5 text-zinc-600 hover:text-zinc-300 disabled:opacity-20">
            <ChevronDown size={11} />
          </button>
          <button onClick={e => { e.stopPropagation(); removeNode(node.id); }}
            className="p-0.5 text-zinc-600 hover:text-red-400">
            <Trash2 size={11} />
          </button>
        </div>
      </div>

      {/* Body */}
      {open && (
        <div className="px-2.5 pb-2.5 pt-2 space-y-2.5 border-t border-zinc-700/60 bg-zinc-800/30">

          {/* Shape type switcher */}
          <div className="flex gap-1">
            {(["sphere", "box", "torus"] as ShapeType[]).map(t => (
              <button key={t} onClick={() => patch({ type: t, params: DEFAULT_NODE[t].params })}
                className={`flex-1 py-1 text-[11px] rounded-md transition-colors ${
                  node.type === t
                    ? "bg-blue-600 text-white"
                    : "bg-zinc-700 text-zinc-400 hover:bg-zinc-600"
                }`}>
                {SHAPE_LABELS[t]}
              </button>
            ))}
          </div>

          {/* Operation switcher (not for first node) */}
          {index > 0 && (
            <div className="flex gap-1 flex-wrap">
              {(["union","subtract","intersect","smooth_union"] as Operation[]).map(op => (
                <button key={op} onClick={() => patch({ operation: op })}
                  className={`px-2 py-0.5 text-[10px] rounded-md transition-colors ${
                    node.operation === op
                      ? "bg-violet-600 text-white"
                      : "bg-zinc-700 text-zinc-500 hover:bg-zinc-600"
                  }`}>
                  {OP_LABELS[op]}
                </button>
              ))}
            </div>
          )}

          {/* Shape params */}
          {node.type === "sphere" && (
            <Slider label="半径" value={node.params.radius ?? 1} min={0.1} max={3} onChange={v => patchParam("radius", v)} />
          )}
          {node.type === "box" && <>
            <Slider label="宽 X"  value={node.params.sizeX ?? 0.8} min={0.1} max={3} onChange={v => patchParam("sizeX", v)} />
            <Slider label="高 Y"  value={node.params.sizeY ?? 0.8} min={0.1} max={3} onChange={v => patchParam("sizeY", v)} />
            <Slider label="深 Z"  value={node.params.sizeZ ?? 0.8} min={0.1} max={3} onChange={v => patchParam("sizeZ", v)} />
          </>}
          {node.type === "torus" && <>
            <Slider label="外径" value={node.params.outerR ?? 1}   min={0.3} max={3}    onChange={v => patchParam("outerR", v)} />
            <Slider label="管径" value={node.params.innerR ?? 0.3} min={0.05} max={1}   onChange={v => patchParam("innerR", v)} />
          </>}

          {/* Position */}
          <div className="space-y-1.5">
            <span className="block text-[10px] text-zinc-600 uppercase tracking-wider">位置</span>
            <Slider label="X" value={node.transform.position[0]} min={-4} max={4} onChange={v => patchPos(0, v)} />
            <Slider label="Y" value={node.transform.position[1]} min={-4} max={4} onChange={v => patchPos(1, v)} />
            <Slider label="Z" value={node.transform.position[2]} min={-4} max={4} onChange={v => patchPos(2, v)} />
          </div>

          {/* Scale */}
          <Slider label="缩放" value={node.transform.scale} min={0.1} max={3}
            onChange={v => patch({ transform: { ...node.transform, scale: v } })} />

          {/* Smooth k */}
          {index > 0 && node.operation === "smooth_union" && (
            <Slider label="平滑 k" value={node.smoothness ?? 0.5} min={0.01} max={2}
              onChange={v => patch({ smoothness: v })} />
          )}

          {/* Color */}
          <div className="flex items-center gap-2">
            <span className="w-12 text-[11px] text-zinc-500 font-light shrink-0">颜色</span>
            <input type="color" value={node.material.color}
              onChange={e => patch({ material: { ...node.material, color: e.target.value } })}
              className="w-6 h-5 rounded-sm cursor-pointer border-0 p-0 bg-transparent" />
            <span className="text-[11px] text-zinc-600 font-light">{node.material.color}</span>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── NodePanel ────────────────────────────────────────────────────────────────
export default function NodePanel() {
  const nodes   = useSDFStore(s => s.nodes);
  const addNode = useSDFStore(s => s.addNode);

  return (
    <div className="flex flex-col">
      {/* Header */}
      <div className="px-2.5 py-2 border-b border-zinc-700/60">
        <p className="text-[11px] text-zinc-500 font-light">修改器堆栈 · 从上到下布尔运算</p>
      </div>

      {/* Node list */}
      <div className="px-2.5 py-2 space-y-1.5">
        {nodes.length === 0 && (
          <p className="text-[11px] text-zinc-600 text-center py-6 font-light">暂无形体</p>
        )}
        {nodes.map((node, i) => (
          <NodeCard key={node.id} node={node} index={i} total={nodes.length} />
        ))}
      </div>

      {/* Add buttons */}
      <div className="px-2.5 pb-3 pt-1 border-t border-zinc-700/60">
        <p className="text-[10px] text-zinc-600 mb-1.5 uppercase tracking-wider font-light">添加形体</p>
        <div className="flex gap-1.5">
          {(["sphere", "box", "torus"] as ShapeType[]).map(t => (
            <button key={t} onClick={() => addNode(DEFAULT_NODE[t])}
              className="flex items-center gap-1 flex-1 justify-center py-1 rounded-md bg-zinc-700 hover:bg-zinc-600 text-[11px] text-zinc-300 font-light transition-colors">
              <Plus size={10} />
              {SHAPE_LABELS[t]}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
