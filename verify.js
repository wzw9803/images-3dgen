#!/usr/bin/env node
/**
 * verify.js — Console-log capture smoke-test for the SDF Raymarching app.
 *
 * Strategy: launch a real (non-headless) Chromium window so WebGL2 works,
 * but keep it offscreen / minimised via --window-position=-2000,-2000.
 * No human interaction needed.
 *
 * Usage:
 *   node verify.js
 *   npm run verify
 */

import { chromium } from "playwright";
import { spawn }    from "child_process";

const PORT       = 5179;
const URL        = `http://localhost:${PORT}`;
const CAPTURE_MS = 10000;   // wait after page load
const SRV_TIMEOUT = 30000;  // dev server start timeout

// ─── 1. Start Vite ───────────────────────────────────────────────────────────
console.log("▶  Starting Vite dev server…");

const vite = spawn("npx", ["vite", "--port", String(PORT), "--strictPort"], {
  stdio: ["ignore", "pipe", "pipe"],
  shell: false,
});

let resolve, reject;
const ready = new Promise((res, rej) => {
  resolve = res;
  reject  = rej;
  setTimeout(() => rej(new Error("Vite did not start in time")), SRV_TIMEOUT);
});

vite.stdout.on("data", chunk => {
  const s = chunk.toString();
  process.stdout.write("  [vite] " + s);
  if (s.includes(String(PORT)) || s.includes("ready in")) resolve();
});
vite.stderr.on("data", chunk => process.stderr.write("  [vite:err] " + chunk));
vite.on("exit", code => { if (code) reject(new Error(`Vite exited ${code}`)); });

// ─── 2. Headful Chromium (WebGL2 works) positioned off-screen ────────────────
async function run() {
  try {
    await ready;
    await new Promise(r => setTimeout(r, 800));  // let vite finish writing
    console.log("✔  Vite ready. Launching Chromium (headful, off-screen)…");
  } catch (e) {
    console.error("✖ ", e.message);
    vite.kill(); process.exit(1);
  }

  const browser = await chromium.launch({
    headless: false,
    args: [
      `--window-position=-3000,-3000`,  // push window far off-screen
      "--window-size=1280,720",
      "--no-sandbox",
      "--disable-setuid-sandbox",
    ],
  });

  const ctx  = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await ctx.newPage();

  const msgs = [];
  page.on("console",      m  => msgs.push({ type: m.type(),                text: m.text()   }));
  page.on("pageerror",    e  => msgs.push({ type: "pageerror",             text: e.message  }));
  page.on("requestfailed",r  => msgs.push({ type: "requestfailed",
                                             text: `${r.failure()?.errorText} — ${r.url()}` }));

  console.log(`▶  Opening ${URL}…`);
  try {
    await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
  } catch (e) {
    console.error("✖  Page load failed:", e.message);
    await browser.close(); vite.kill(); process.exit(1);
  }

  console.log(`⏳  Capturing for ${CAPTURE_MS / 1000}s…`);
  await page.waitForTimeout(CAPTURE_MS);

  await browser.close();
  vite.kill();

  // ─── 3. Report ─────────────────────────────────────────────────────────────
  console.log("\n══════════════════ Browser Console ══════════════════");

  const GL_RE    = /\[RaymarchCanvas\]|WebGL|webgl|GLSL|shader|Shader|WebGPU|compile|link error|uniform|program/i;
  const diag     = msgs.filter(m => GL_RE.test(m.text));
  const errors   = msgs.filter(m => m.type === "error" || m.type === "pageerror");
  const warnings = msgs.filter(m => m.type === "warning");
  const failed   = msgs.filter(m => m.type === "requestfailed");

  const print = (label, list, icon) => {
    if (!list.length) return;
    console.log(`\n── ${label} ──`);
    list.forEach(m => console.log(`  ${icon}  [${m.type}] ${m.text}`));
  };

  print("Renderer diagnostics", diag,     "ℹ");
  print("Errors",               errors,   "✖");
  print("Warnings",             warnings, "⚠");
  print("Failed requests",      failed,   "✖");

  if (!diag.length && !errors.length && !warnings.length && !failed.length)
    console.log("  (no relevant messages)");

  console.log("═════════════════════════════════════════════════════\n");

  const bad = errors.length > 0 || failed.length > 0;
  console.log(bad ? "✖  FAILED" : "✔  PASSED");
  process.exit(bad ? 1 : 0);
}

run().catch(e => { console.error("Fatal:", e); vite.kill(); process.exit(1); });
