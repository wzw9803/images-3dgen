#!/usr/bin/env node
/**
 * verify.js — Brush interaction smoke-test for the SDF Raymarching app.
 */

import { chromium } from "playwright";
import { spawn }    from "child_process";

const PORT        = 5179;
const URL         = `http://localhost:${PORT}`;
const SRV_TIMEOUT = 30000;

console.log("▶  Starting Vite dev server…");
const vite = spawn("npx", ["vite", "--port", String(PORT), "--strictPort"], {
  stdio: ["ignore", "pipe", "pipe"], shell: false,
});

let resolve, reject;
const ready = new Promise((res, rej) => {
  resolve = res; reject = rej;
  setTimeout(() => rej(new Error("Vite did not start in time")), SRV_TIMEOUT);
});
vite.stdout.on("data", chunk => {
  const s = chunk.toString();
  process.stdout.write("  [vite] " + s);
  if (s.includes(String(PORT)) || s.includes("ready in")) resolve();
});
vite.stderr.on("data", chunk => process.stderr.write("  [vite:err] " + chunk));
vite.on("exit", code => { if (code) reject(new Error(`Vite exited ${code}`)); });

async function run() {
  try { await ready; await new Promise(r => setTimeout(r, 800)); }
  catch (e) { console.error("✖ ", e.message); vite.kill(); process.exit(1); }
  console.log("✔  Vite ready. Launching Chromium…");

  const browser = await chromium.launch({
    headless: false,
    args: ["--window-position=-3000,-3000", "--window-size=1280,720",
           "--no-sandbox", "--enable-unsafe-webgpu", "--enable-features=Vulkan"],
  });
  const ctx  = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await ctx.newPage();

  const msgs = [];
  page.on("console",   m => { msgs.push({ type: m.type(), text: m.text() }); console.log(`  [${m.type()}] ${m.text()}`); });
  page.on("pageerror", e => { msgs.push({ type: "pageerror", text: e.message }); console.error(`  [pageerror] ${e.message}`); });

  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
  console.log("⏳  Waiting for pipeline…");
  await page.waitForTimeout(3000);

  // ── Read canvas bounding rect before any interaction ───────────────────────
  const canvasRect = await page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
  console.log("  Canvas rect:", canvasRect);

  // ── Enable sculpt mode ─────────────────────────────────────────────────────
  console.log("▶  Enabling sculpt mode…");
  try {
    await page.getByText("雕刻").first().click();
    await page.waitForTimeout(300);
    await page.getByText("已关闭").first().click();
    await page.waitForTimeout(300);
    console.log("✔  Sculpt mode enabled");
  } catch (e) { console.error("✖  Sculpt mode:", e.message); }

  // ── Read initial node radius ───────────────────────────────────────────────
  const getRadius = async () => {
    const s = await page.evaluate(() => localStorage.getItem("sdf-store-v4"));
    if (!s) return null;
    return JSON.parse(s)?.state?.nodes?.[0]?.params?.radius ?? null;
  };
  const r0 = await getRadius();
  console.log(`  Initial radius: ${r0}`);

  // ── Simulate brush stroke at CANVAS center ─────────────────────────────────
  if (canvasRect) {
    const cx = canvasRect.left + canvasRect.width  * 0.5;
    const cy = canvasRect.top  + canvasRect.height * 0.5;
    console.log(`▶  Brushing at canvas center (${cx.toFixed(0)}, ${cy.toFixed(0)})…`);

    await page.mouse.move(cx, cy);
    await page.waitForTimeout(200);
    await page.mouse.down();
    for (let i = 0; i < 15; i++) {
      await page.mouse.move(cx + i * 3, cy, { steps: 1 });
      await page.waitForTimeout(60);
    }
    await page.mouse.up();
    await page.waitForTimeout(1000);
  }

  const r1 = await getRadius();
  console.log(`  Radius after brush: ${r1}`);

  await browser.close();
  vite.kill();

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log("\n══════════════════ Summary ══════════════════");
  const errors   = msgs.filter(m => m.type === "error" || m.type === "pageerror");
  const noHit    = msgs.filter(m => m.text.includes("No hit"));
  const pipeline = msgs.filter(m => m.text.includes("Pipeline compiled"));
  const brushLog = msgs.filter(m => m.text.includes("[Brush]"));

  console.log(`  Canvas rect:       ${JSON.stringify(canvasRect)}`);
  console.log(`  Radius change:     ${r0} → ${r1}  (delta=${r1 != null && r0 != null ? (r1-r0).toFixed(4) : "?"})`);
  console.log(`  Pipeline compiles: ${pipeline.length}`);
  console.log(`  No-hit logs:       ${noHit.length}`);
  console.log(`  Brush logs:        ${brushLog.length}`);
  console.log(`  Errors:            ${errors.length}`);
  if (errors.length) errors.forEach(m => console.log(`  ✖  ${m.text}`));
  if (brushLog.length) brushLog.forEach(m => console.log(`  ℹ  ${m.text}`));

  const radiusGrew = r1 != null && r0 != null && r1 > r0;
  console.log(radiusGrew ? "\n✔  PASSED — brush modified the sphere" : "\n✖  FAILED — radius unchanged");
  console.log("═══════════════════════════════════════════\n");
  process.exit(radiusGrew ? 0 : 1);
}

run().catch(e => { console.error("Fatal:", e); vite.kill(); process.exit(1); });
