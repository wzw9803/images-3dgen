import { create } from "zustand";
import { persist } from "zustand/middleware";

export type Operation = "union" | "subtract" | "intersect" | "smooth_union";
export type ShapeType = "sphere" | "box" | "torus";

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

interface SDFStore {
  nodes: SDFNode[];
  addNode: (node: Omit<SDFNode, "id">) => void;
  updateNode: (id: string, updates: Partial<SDFNode>) => void;
  removeNode: (id: string) => void;
  reorderNodes: (startIndex: number, endIndex: number) => void;
}

const defaultNodes: SDFNode[] = [
  {
    id: "node-sphere-default",
    type: "sphere",
    operation: "union",
    transform: {
      position: [-0.5, 0, 0],
      rotation: [0, 0, 0],
      scale: 1,
    },
    params: { radius: 1.0 },
    material: {
      color: "#4f9eff",
      roughness: 0.4,
    },
  },
  {
    id: "node-box-default",
    type: "box",
    operation: "smooth_union",
    transform: {
      position: [0.5, 0, 0],
      rotation: [0, 0, 0],
      scale: 1,
    },
    params: { sizeX: 0.8, sizeY: 0.8, sizeZ: 0.8 },
    material: {
      color: "#ff6b4f",
      roughness: 0.6,
    },
    smoothness: 0.5,
  },
];

export const useSDFStore = create<SDFStore>()(
  persist(
    (set) => ({
      nodes: defaultNodes,

      addNode: (node) =>
        set((state) => ({
          nodes: [
            ...state.nodes,
            { ...node, id: `node-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` },
          ],
        })),

      updateNode: (id, updates) =>
        set((state) => ({
          nodes: state.nodes.map((n) =>
            n.id === id ? { ...n, ...updates } : n
          ),
        })),

      removeNode: (id) =>
        set((state) => ({
          nodes: state.nodes.filter((n) => n.id !== id),
        })),

      reorderNodes: (startIndex, endIndex) =>
        set((state) => {
          const nodes = [...state.nodes];
          const [removed] = nodes.splice(startIndex, 1);
          nodes.splice(endIndex, 0, removed);
          return { nodes };
        }),
    }),
    { name: "sdf-store" }
  )
);
