# 🚀 WebGPU SDF AI Modeler (MVP) - AI 开发执行蓝图

> **致 AI 编程助手**：你现在的角色是一名顶级的 Web3D 图形引擎专家和全栈工程师。你需要严格按照本蓝图的架构设计、技术选型和时序逻辑，一步步实现这个基于 WebGPU 的无损 3D 建模与 AI 渲染应用。优先保障核心链路（3D Raymarching + AI 出图）的跑通。

## 一、 技术栈选型 (严格遵守)

- **核心框架**：React 18 + TypeScript + Vite
- **3D 渲染引擎**：Three.js (必须 >= r160，启用 WebGPU 后端) + `@react-three/fiber`
- **状态管理**：Zustand (用于管理修改器堆栈和 UI 状态，开启 LocalStorage 持久化)
- **UI 样式**：TailwindCSS + `lucide-react` (图标)
- **AI 云端服务**：LiblibAI API (使用 SDXL ControlNet 接口) 【接口文档】：https://liblibai.feishu.cn/wiki/UAMVw67NcifQHukf8fpccgS5n6d

## 二、 核心数据结构设计 (Zustand Store)

在 `src/store/useSDFStore.ts` 中实现以下状态模型：

```typescript
export type Operation = "union" | "subtract" | "intersect" | "smooth_union";
export type ShapeType = "sphere" | "box" | "torus";

export interface SDFNode {
  id: string; // 唯一标识
  type: ShapeType; // 几何体类型
  operation: Operation; // 与上一节点的布尔运算方式
  transform: {
    position: [number, number, number];
    rotation: [number, number, number]; // Euler angles
    scale: number; // 为简化 SDF 距离计算，MVP 阶段使用统一缩放
  };
  params: Record<string, number>; // 形体参数，如 sphere 的 radius，box 的 size
  material: {
    color: string; // HEX 颜色
    roughness: number;
  };
  smoothness?: number; // 仅在 smooth_union 时使用的平滑系数 (k)
}

interface SDFStore {
  nodes: SDFNode[];
  addNode: (node: Omit<SDFNode, "id">) => void;
  updateNode: (id: string, updates: Partial<SDFNode>) => void;
  removeNode: (id: string) => void;
  reorderNodes: (startIndex: number, endIndex: number) => void; // 修改器堆栈排序
}
```

## 三、 核心模块架构与伪代码实现

### 模块 1：动态 WGSL 编译器 (SDF Graph Compiler)

**架构意图**：WebGPU 无法在 Shader 中动态遍历不确定长度的数组。因此，每当 `Zustand` 中的 `nodes` 发生变化，我们需要在 JS 层拼接出一份完整的 WGSL 字符串，并更新给材质。

**实现指南**：
创建一个 `src/utils/wgslCompiler.ts`，包含基础的 SDF 库和动态生成逻辑。

```typescript
// 基础 SDF 库 (WGSL 字符串)
const WGSL_BASE = `
  // SDF Primitives
  fn sdSphere(p: vec3f, s: f32) -> f32 { return length(p) - s; }
  fn sdBox(p: vec3f, b: vec3f) -> f32 {
    let q = abs(p) - b;
    return length(max(q, vec3f(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
  }
  
  // Boolean Operations
  fn opUnion(d1: f32, d2: f32) -> f32 { return min(d1, d2); }
  fn opSubtract(d1: f32, d2: f32) -> f32 { return max(-d1, d2); }
  fn opSmoothUnion(d1: f32, d2: f32, k: f32) -> f32 {
    let h = clamp(0.5 + 0.5 * (d2 - d1) / k, 0.0, 1.0);
    return mix(d2, d1, h) - k * h * (1.0 - h);
  }
`;

// 动态编译核心逻辑
export function compileSDFGraph(nodes: SDFNode[]): string {
  let mapBody = `var d = 9999.0; var color = vec3f(1.0);\n`;

  nodes.forEach((node, index) => {
    // 1. 生成局部坐标变换 (平移、旋转、缩放)
    const pos = node.transform.position;
    mapBody += `  let p${index} = (p - vec3f(${pos[0]}, ${pos[1]}, ${pos[2]})) / ${node.transform.scale};\n`;

    // 2. 计算当前形体的距离
    let shapeDist = "";
    if (node.type === "sphere")
      shapeDist = `sdSphere(p${index}, ${node.params.radius})`;
    else if (node.type === "box")
      shapeDist = `sdBox(p${index}, vec3f(${node.params.sizeX}, ${node.params.sizeY}, ${node.params.sizeZ}))`;

    // 3. 应用布尔运算
    if (index === 0) {
      mapBody += `  d = ${shapeDist} * ${node.transform.scale};\n`;
      // MVP 简化：直接使用第一个物体的颜色，或者根据距离混合颜色
    } else {
      if (node.operation === "union")
        mapBody += `  d = opUnion(d, ${shapeDist} * ${node.transform.scale});\n`;
      else if (node.operation === "subtract")
        mapBody += `  d = opSubtract(${shapeDist} * ${node.transform.scale}, d);\n`;
      else if (node.operation === "smooth_union")
        mapBody += `  d = opSmoothUnion(d, ${shapeDist} * ${node.transform.scale}, ${node.smoothness});\n`;
    }
  });

  return `
    ${WGSL_BASE}
    fn map(p: vec3f) -> f32 {
      ${mapBody}
      return d;
    }
  `;
}
```

### 模块 2：WebGPU Raymarching 渲染管线

**架构意图**：在 R3F 中使用一个全屏 Quad，将编译好的 WGSL 作为 Fragment Shader 注入。为了配合 AI 出图，我们需要一个 `uniform int renderMode;` 来切换输出模式（0: 正常光照, 1: 深度图, 2: 法线图）。

**实现指南**：

- **注意**：法线图必须映射到 `[0, 1]` 范围（即 `normal * 0.5 + 0.5`），深度图需要根据相机的近/远裁剪面归一化为灰度值，这是 ControlNet 识别的标准格式！

```wgsl
// Fragment Shader 伪代码核心部分
@fragment
fn main(fsInput: FSInput) -> @location(0) vec4f {
    let ro = cameraPosition; // 射线起点
    let rd = normalize(fsInput.worldPosition - cameraPosition); // 射线方向

    var dO = 0.0; // 走过的总距离
    var dS = 0.0; // 当前步进距离
    for(var i=0; i<100; i++) {
        let p = ro + rd * dO;
        dS = map(p);
        dO += dS;
        if(dO > 100.0 || abs(dS) < 0.001) { break; }
    }

    if (dO > 100.0) { discard; } // 没击中物体

    let p = ro + rd * dO;
    let n = calcNormal(p); // 通过 map(p+eps) - map(p-eps) 计算梯度法线

    // 根据 renderMode 输出不同通道
    if (u_renderMode == 1) {
        // 深度图 (Depth)
        let depthVal = 1.0 - (dO / 20.0); // 假设 20.0 为最大可视距离
        return vec4f(vec3f(depthVal), 1.0);
    } else if (u_renderMode == 2) {
        // 法线图 (Normal) - 映射到 0~1
        return vec4f(n * 0.5 + 0.5, 1.0);
    }

    // 正常光照 (Beauty)
    let lightDir = normalize(vec3f(1.0, 2.0, -1.0));
    let diff = max(dot(n, lightDir), 0.0);
    return vec4f(vec3f(diff), 1.0); // 结合材质颜色
}
```

### 模块 3：AI 渲染通信层 (Image Extraction & API)

**架构意图**：用户点击“生成”时，前端瞬间切换 `renderMode`，渲染两次（Depth 和 Normal），提取 Canvas 数据，发送给 Fal.ai。

**实现指南**：
在 `src/services/aiRenderer.ts` 中实现：

```typescript
export async function generateAIRender(
  gl: WebGPURenderer,
  scene: Scene,
  camera: Camera,
  prompt: string,
  materialUniforms: any,
) {
  // 1. 截取深度图
  materialUniforms.u_renderMode.value = 1;
  gl.render(scene, camera);
  const depthBase64 = gl.domElement.toDataURL("image/png");

  // 2. 截取法线图
  materialUniforms.u_renderMode.value = 2;
  gl.render(scene, camera);
  const normalBase64 = gl.domElement.toDataURL("image/png");

  // 3. 恢复正常渲染
  materialUniforms.u_renderMode.value = 0;
  gl.render(scene, camera);

  // 4. 调用 Fal.ai API (SDXL ControlNet)
  // 提示 AI 助手：使用 fetch 调用 fal.ai 的 endpoint
  // 将 depthBase64 和 normalBase64 作为 ControlNet 的 condition image 传入
  const response = await fetch("https://fal.run/fal-ai/fast-sdxl/controlnet", {
    method: "POST",
    headers: {
      Authorization: `Key ${import.meta.env.VITE_FAL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt: prompt,
      controlnets: [
        { model: "depth", image_url: depthBase64, conditioning_scale: 0.8 },
        { model: "normal", image_url: normalBase64, conditioning_scale: 0.6 },
      ],
    }),
  });

  return await response.json(); // 返回生成的图像 URL
}
```

## 四、 AI 工具执行步骤 (Step-by-Step)

请 AI 编程助手严格按照以下阶段进行开发，每个阶段完成后自行测试验证：

- **Phase 1: 基础设施搭建**
  - 初始化 Vite + React + TS 项目。
  - 安装 Three.js, R3F, Zustand, TailwindCSS。
  - 配置 Zustand Store（包含默认的一个球体和一个立方体，默认运算为 `smooth_union`）。
- **Phase 2: UI 与修改器堆栈**
  - 实现左侧 3D 占位区域，右侧控制面板。
  - 右侧面板可以读取 Store，渲染出节点列表（Modifier Stack）。
  - 实现添加节点、删除节点、修改形体参数（如半径、位置）的 UI 表单。
- **Phase 3: WebGPU Raymarching 核心 (最难点)**
  - 在 R3F 中设置 `WebGPURenderer`（注意：Three.js r160+ 需要特殊引入 `three/webgpu`）。
  - 编写 JS 层的 `wgslCompiler`，能够根据 Store 动态输出 WGSL 字符串。
  - 实现一个全屏 Quad，使用自定义 WebGPU 材质，将动态 WGSL 注入，跑通实时的无损布尔渲染。
- **Phase 4: 多通道提取与 AI 联调**
  - 在 WGSL 中加入 `u_renderMode` 逻辑。
  - 实现“Generate”按钮逻辑：切换状态 -> 截图 -> 恢复状态。
  - 对接 Fal.ai API，展示 Loading 进度条，最终在弹窗中展示 AI 渲染出的惊艳结果。
