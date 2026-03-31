# 🚀 WebGPU SDF AI Modeler - Phase 2: Mini-ZBrush 雕刻引擎蓝图

> **致 AI 编程助手**：你现在的角色是顶级 Web3D 图形引擎架构师。本项目已完成基础的解析式 SDF 布尔运算与 AI 渲染联调。现在，我们需要进行一次底层架构跃迁，引入基于 3D 纹理（Volume Texture）和 Compute Shader 的离散 SDF 雕刻系统。请严格遵循以下架构设计与时序逻辑进行开发。

## 一、 核心架构设计 (Architecture Design)

### 1. 双模工作流 (Dual-Mode Workflow)

- **Mode A (节点化雕刻体)**：在修改器堆栈中新增一种特殊节点 `SculptVolume`。它拥有自己的局部坐标系和 $256^3$ 的 3D 纹理，可以像球体一样被移动、缩放，并与其他解析式节点进行 `smooth_union`。
- **Mode B (全局烘焙 Bake)**：提供一个 "Bake to Sculpt" 按钮。点击后，触发一个一次性的 Compute Shader，遍历 $256^3$ 的空间，将当前所有解析式节点的 SDF 值采样并写入到一个全局的 3D 纹理中，随后清空修改器堆栈，仅保留这一个全局雕刻体。

### 2. Ping-Pong 3D 纹理 (Compute Pipeline)

- 由于 WebGPU 对 `read_write` 3D 存储纹理的支持限制，以及为了实现 Smooth（平滑）笔刷，必须创建**两个** `r32float` 格式的 3D 纹理（Texture A 和 Texture B）。
- 每次笔刷 Compute Shader 执行时，从 A 读取，向 B 写入；下一帧交换 A 和 B 的角色。

### 3. 深度反投影 (Hit Point Raycasting)

- **痛点**：纯 Shader 渲染的 SDF，Three.js 的 CPU Raycaster 无法检测交点。
- **解法**：利用已有的深度图通道。当鼠标在画布上移动时，读取鼠标所在像素的 Depth 值，结合相机的 Inverse Projection Matrix 和 Inverse View Matrix，在 JS 层反算出精确的 3D 世界坐标（Hit Point），然后将该坐标传给 Compute Shader。

## 二、 状态管理扩展 (Zustand Store Updates)

在 `useSDFStore.ts` 中扩展状态：

```typescript
// 新增笔刷状态
export type BrushType = "draw" | "smooth" | "flatten";

interface SculptState {
  isSculptMode: boolean; // 是否进入雕刻模式
  brush: {
    type: BrushType;
    radius: number;
    strength: number; // 基础强度
    invert: boolean; // 按住 Alt 键反向 (Draw 变凹陷)
  };
  matcapEnabled: boolean; // 是否开启 MatCap 材质
  autoGenerate: {
    enabled: boolean;
    delayMs: number; // 默认 2000ms
  };
}

// 扩展节点类型
export type ShapeType = "sphere" | "box" | "torus" | "sculpt_volume";
// 当 type 为 sculpt_volume 时，params 包含 volumeBounds (包围盒大小)
```

## 三、 核心模块伪代码与实现指南

### 模块 1：WebGPU Compute Shader (笔刷引擎)

**架构意图**：将繁重的体素更新逻辑完全交给 GPU。
创建 `src/shaders/brush_compute.wgsl`：

```wgsl
@group(0) @binding(0) var volumeRead: texture_3d<f32>;
@group(0) @binding(1) var volumeWrite: texture_storage_3d<r32float, write>;

struct BrushParams {
  hitPoint: vec3f,      // 鼠标击中点的局部坐标
  radius: f32,          // 笔刷半径
  strength: f32,        // 结合了压感的最终强度
  brushType: u32,       // 0: Draw, 1: Smooth, 2: Flatten
  brushNormal: vec3f,   // 击中点表面的法线 (用于 Flatten)
};
@group(0) @binding(2) var<uniform> params: BrushParams;

@compute @workgroup_size(8, 8, 8)
fn main(@builtin(global_invocation_id) global_id: vec3u) {
  let texSize = vec3f(textureDimensions(volumeRead));
  let voxelPos = vec3f(global_id);

  // 将体素坐标映射到局部空间[-1, 1] (假设包围盒为 2.0)
  let localPos = (voxelPos / texSize) * 2.0 - 1.0;

  let distToBrush = length(localPos - params.hitPoint);
  let currentSDF = textureLoad(volumeRead, global_id, 0).r;
  var newSDF = currentSDF;

  if (distToBrush < params.radius) {
    let falloff = smoothstep(params.radius, 0.0, distToBrush); // 边缘平滑衰减

    if (params.brushType == 0u) {
      // Draw 笔刷 (SDF 减小意味着体积膨胀)
      newSDF -= params.strength * falloff;
    }
    else if (params.brushType == 1u) {
      // Smooth 笔刷 (简单的 Box Blur)
      var sum = 0.0;
      // 提示 AI: 这里需要写一个 3x3x3 的循环读取 volumeRead 并求平均
      // newSDF = mix(currentSDF, averageSDF, params.strength * falloff);
    }
    else if (params.brushType == 2u) {
      // Flatten 笔刷 (将 SDF 投影到切平面)
      let planeDist = dot(localPos - params.hitPoint, params.brushNormal);
      newSDF = mix(currentSDF, planeDist, params.strength * falloff);
    }
  }

  textureStore(volumeWrite, global_id, vec4f(newSDF, 0.0, 0.0, 0.0));
}
```

### 模块 2：Raymarching Shader 升级 (混合渲染 & MatCap)

**架构意图**：在原有的解析式 WGSL 中，加入对 3D 纹理的采样，并引入 MatCap 提升雕刻时的视觉反馈。

```wgsl
// 在动态生成的 WGSL 中注入：
@group(1) @binding(0) var volumeSampler: sampler;
@group(1) @binding(1) var sculptVolumeTex: texture_3d<f32>;
@group(1) @binding(2) var matcapTex: texture_2d<f32>;

fn sdSculptVolume(p: vec3f, bounds: vec3f) -> f32 {
  // 1. 检查是否在包围盒外
  let dBox = sdBox(p, bounds);
  if (dBox > 0.1) { return dBox; } // 优化：距离包围盒太远直接返回，不采样纹理

  // 2. 将 p 映射到 [0, 1] 的 UVW 空间
  let uvw = (p / bounds) * 0.5 + 0.5;

  // 3. 三线性插值采样 3D 纹理
  let texDist = textureSampleLevel(sculptVolumeTex, volumeSampler, uvw, 0.0).r;
  return texDist;
}

// Fragment Shader 中的 MatCap 渲染逻辑：
if (u_matcapEnabled == 1) {
  // 将世界空间法线转换到相机空间
  let viewNormal = normalize((u_viewMatrix * vec4f(n, 0.0)).xyz);
  // 映射到 0~1 的 UV 坐标
  let matcapUV = viewNormal.xy * 0.5 + 0.5;
  let matcapColor = textureSampleLevel(matcapTex, volumeSampler, matcapUV, 0.0).rgb;
  return vec4f(matcapColor, 1.0);
}
```

### 模块 3：前端交互与压感接入 (Pointer Events)

**架构意图**：接管鼠标/数位板事件，处理自动 AI 渲染防抖。

```typescript
// 在 R3F 的 Canvas 容器上绑定事件
const handlePointerMove = (e: React.PointerEvent) => {
  if (!isSculptMode || e.buttons !== 1) return; // 仅在雕刻模式且左键按下时触发

  // 1. 获取数位板压感 (如果没有压感设备，默认为 0.5)
  const pressure = e.pressure !== 0 ? e.pressure : 0.5;
  const finalStrength = brush.strength * pressure * (e.altKey ? -1 : 1);

  // 2. 深度反投影获取 Hit Point
  // 提示 AI: 读取 renderTarget 的 depth 像素，反算世界坐标
  const hitPoint = unprojectDepth(e.clientX, e.clientY, depthBuffer, camera);

  // 3. 触发 Compute Shader (Ping-Pong 交换)
  dispatchBrushCompute(hitPoint, brush.radius, finalStrength, brush.type);

  // 4. 重置防抖定时器 (Auto AI Generation)
  if (autoGenerate.enabled) {
    clearTimeout(aiDebounceTimer.current);
    aiDebounceTimer.current = setTimeout(() => {
      triggerAIRender(); // 调用已有的 LiblibAI 接口
    }, autoGenerate.delayMs);
  }
};
```

## 四、 AI 工具执行步骤 (Step-by-Step)

请 AI 助手严格按照以下阶段开发，每完成一步必须自行使用 Playwright 脚本（带 `--enable-unsafe-webgpu`）截图验证画面：

- **Phase 1: 状态与 UI 升级**
  - 更新 Zustand Store，添加 `SculptMode` 开关、笔刷设置面板、MatCap 开关、Auto-AI 延迟设置。
  - 在 UI 上实现这些控制项。当开启 `SculptMode` 时，禁用原有的 `OrbitControls` 左键旋转（改为 Alt+左键 旋转）。
- **Phase 2: 3D 纹理与 Compute Pipeline 搭建**
  - 使用 Three.js 的 `Data3DTexture` 初始化两个 $256^3$ 的纹理（初始值全部填充为 `sdSphere` 的距离值，作为测试）。
  - 编写并挂载 `brush_compute.wgsl`，实现 Ping-Pong 缓冲逻辑。
- **Phase 3: Raymarching 融合与 MatCap**
  - 修改动态 WGSL 生成器，注入 `sdSculptVolume` 逻辑。
  - 引入一张默认的 MatCap 贴图（如红蜡材质 Red Wax），在 Fragment Shader 中实现 MatCap 光照。
- **Phase 4: 射线反投影与笔刷交互**
  - 实现 `pointerdown` / `pointermove` 事件监听。
  - 实现读取深度图并反算 3D 坐标的数学逻辑。
  - 打通数据流：鼠标拖拽 -> 计算坐标 -> 传入 Compute Shader -> 更新 3D 纹理 -> 画面实时凹凸。
- **Phase 5: 烘焙 (Bake) 与自动 AI 联调**
  - 实现 "Bake" 逻辑：用 Compute Shader 将当前所有解析式节点的值写入 3D 纹理。
  - 接入防抖逻辑（Debounce），实现停笔后 X 秒自动触发 LiblibAI 出图。
