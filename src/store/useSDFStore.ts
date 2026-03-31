import { create } from "zustand";
import { persist } from "zustand/middleware";

export type Operation    = "union" | "subtract" | "intersect" | "smooth_union";
export type ShapeType    = "sphere" | "box" | "torus";
export type BrushMode    = "add" | "sub" | "smooth";
export type SymmetryAxis = "off" | "x" | "y" | "z";

export interface SDFNode {
  id: string;
  type: ShapeType;
  operation: Operation;
  transform: {
    position: [number, number, number];
    rotation: [number, number, number];
    scale: number;
  };
  params: Record<string, number>;
  material: {
    color: string;
    roughness: number;
  };
  smoothness?: number;
}

export interface SculptState {
  isSculptMode: boolean;
  brush: {
    mode: BrushMode;
    radius: number;    // world-space radius
    strength: number;  // [0..1]
    color: string;     // hex color for brush painting
  };
  symmetry: SymmetryAxis;
  colorTex: {
    enabled: boolean;
    dataUrl: string | null;  // uploaded 2D image
    uvScale: number;
    blend: number;
  };
  normalMap: {
    enabled: boolean;
    dataUrl: string | null;
    uvScale: number;
    blend: number;
    normalStrength: number;
  };
  matcapEnabled: boolean;
  autoGenerate: {
    enabled: boolean;
    delayMs: number;
  };
}

interface SDFStore {
  nodes: SDFNode[];
  sculpt: SculptState;

  addNode:      (node: Omit<SDFNode, "id">) => void;
  updateNode:   (id: string, updates: Partial<SDFNode>) => void;
  removeNode:   (id: string) => void;
  reorderNodes: (startIndex: number, endIndex: number) => void;

  setSculptMode:   (on: boolean) => void;
  setBrushMode:    (mode: BrushMode) => void;
  setBrushRadius:  (r: number) => void;
  setBrushStrength:(s: number) => void;
  setBrushColor:   (c: string) => void;
  setSymmetry:     (axis: SymmetryAxis) => void;
  setColorTex:     (patch: Partial<SculptState["colorTex"]>) => void;
  setNormalMap:    (patch: Partial<SculptState["normalMap"]>) => void;
  setMatcap:       (on: boolean) => void;
  setAutoGenerate: (patch: Partial<SculptState["autoGenerate"]>) => void;
}

const defaultNodes: SDFNode[] = [
  {
    id: "node-sphere-default",
    type: "sphere",
    operation: "union",
    transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: 1 },
    params: { radius: 1.0 },
    material: { color: "#4f9eff", roughness: 0.4 },
  },
];

const defaultSculpt: SculptState = {
  isSculptMode: false,
  brush: { mode: "add", radius: 0.4, strength: 0.5, color: "#ffffff" },
  symmetry: "off",
  colorTex: { enabled: false, dataUrl: null, uvScale: 0.4, blend: 1.0 },
  normalMap: { enabled: false, dataUrl: null, uvScale: 0.4, blend: 5.0, normalStrength: 0.5 },
  matcapEnabled: false,
  autoGenerate:  { enabled: false, delayMs: 2000 },
};

export const useSDFStore = create<SDFStore>()(
  persist(
    (set) => ({
      nodes:  defaultNodes,
      sculpt: defaultSculpt,

      addNode: (node) =>
        set((state) => ({
          nodes: [
            ...state.nodes,
            { ...node, id: `node-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` },
          ],
        })),

      updateNode: (id, updates) =>
        set((state) => ({
          nodes: state.nodes.map((n) => (n.id === id ? { ...n, ...updates } : n)),
        })),

      removeNode: (id) =>
        set((state) => ({ nodes: state.nodes.filter((n) => n.id !== id) })),

      reorderNodes: (startIndex, endIndex) =>
        set((state) => {
          const nodes = [...state.nodes];
          const [removed] = nodes.splice(startIndex, 1);
          nodes.splice(endIndex, 0, removed);
          return { nodes };
        }),

      setSculptMode:    (on)  => set((s) => ({ sculpt: { ...s.sculpt, isSculptMode: on } })),
      setBrushMode:     (mode) => set((s) => ({ sculpt: { ...s.sculpt, brush: { ...s.sculpt.brush, mode } } })),
      setBrushRadius:   (r)   => set((s) => ({ sculpt: { ...s.sculpt, brush: { ...s.sculpt.brush, radius: r } } })),
      setBrushStrength: (str) => set((s) => ({ sculpt: { ...s.sculpt, brush: { ...s.sculpt.brush, strength: str } } })),
      setBrushColor:    (c)   => set((s) => ({ sculpt: { ...s.sculpt, brush: { ...s.sculpt.brush, color: c } } })),
      setSymmetry:      (axis) => set((s) => ({ sculpt: { ...s.sculpt, symmetry: axis } })),
      setColorTex:      (p)   => set((s) => ({ sculpt: { ...s.sculpt, colorTex: { ...s.sculpt.colorTex, ...p } } })),
      setNormalMap:     (p)   => set((s) => ({ sculpt: { ...s.sculpt, normalMap: { ...s.sculpt.normalMap, ...p } } })),
      setMatcap:        (on)  => set((s) => ({ sculpt: { ...s.sculpt, matcapEnabled: on } })),
      setAutoGenerate:  (p)   => set((s) => ({ sculpt: { ...s.sculpt, autoGenerate: { ...s.sculpt.autoGenerate, ...p } } })),
    }),
    {
      name: "sdf-store-v5",
      // Don't persist sculpt mode — always start in node-editing mode
      partialize: (state) => ({
        nodes:  state.nodes,
        sculpt: { ...state.sculpt, isSculptMode: false },
      }),
    }
  )
);
