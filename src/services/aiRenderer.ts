// LiblibAI SDXL ControlNet API integration
// Docs: https://liblibai.feishu.cn/wiki/UAMVw67NcifQHukf8fpccgS5n6d

const API_BASE = "https://liblib.art/api";

interface GenerateOptions {
  prompt: string;
  negativePrompt?: string;
  depthBase64: string;
  normalBase64: string;
}

interface GenerateResult {
  imageUrl?: string;
  images?: string[];
  error?: string;
}

// Helper: wait for async task result with polling
async function pollTask(
  generateUuid: string,
  apiKey: string,
  apiSecret: string,
  maxAttempts = 30,
  intervalMs = 3000
): Promise<string[]> {
  const url = `${API_BASE}/v2/generate/query?generateUuid=${generateUuid}`;
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-API-Secret": apiSecret,
      },
    });
    if (!res.ok) throw new Error(`Poll failed: ${res.status}`);
    const data = await res.json();
    // LiblibAI: status 5 = completed
    if (data.data?.status === 5 && data.data?.images?.length > 0) {
      return data.data.images.map((img: { imageUrl: string }) => img.imageUrl);
    }
    if (data.data?.status === 6) throw new Error("Generation failed on server");
  }
  throw new Error("Generation timed out");
}

export async function generateAIRender(
  options: GenerateOptions,
  onProgress?: (msg: string) => void
): Promise<GenerateResult> {
  const apiKey = import.meta.env.VITE_LIBLIBAI_KEY as string;
  const apiSecret = import.meta.env.VITE_LIBLIBAI_SECRET as string;

  if (!apiKey || !apiSecret) {
    return {
      error: "请在 .env 文件中设置 VITE_LIBLIBAI_KEY 和 VITE_LIBLIBAI_SECRET",
    };
  }

  onProgress?.("提交生成任务…");

  // LiblibAI: SDXL ControlNet endpoint
  const body = {
    templateUuid: "5c9a005e9e594bf4b97b48b0dbdde5de", // SDXL ControlNet template
    generateParams: {
      prompt: options.prompt,
      negativePrompt:
        options.negativePrompt ??
        "lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality",
      width: 1024,
      height: 1024,
      steps: 30,
      cfgScale: 7,
      controlnetArgs: [
        {
          conditionImage: options.depthBase64,
          controlType: 0, // depth
          weight: 0.8,
          preprocessorType: 0,
        },
        {
          conditionImage: options.normalBase64,
          controlType: 2, // normal
          weight: 0.6,
          preprocessorType: 0,
        },
      ],
    },
  };

  const res = await fetch(`${API_BASE}/v2/generate/webui/img2img/controlnet`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "X-API-Secret": apiSecret,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    return { error: `API 请求失败 (${res.status}): ${text}` };
  }

  const data = await res.json();
  if (!data.data?.generateUuid) {
    return { error: `无效响应: ${JSON.stringify(data)}` };
  }

  onProgress?.("生成中，请稍候…");
  const images = await pollTask(data.data.generateUuid, apiKey, apiSecret);
  onProgress?.("完成！");

  return { images };
}

// Extract canvas to base64 PNG (for ControlNet input)
export function captureCanvasBase64(canvas: HTMLCanvasElement): string {
  return canvas.toDataURL("image/png");
}
