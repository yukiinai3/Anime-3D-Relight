import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const STUDIO_ROOT = path.resolve(__dirname, '..');
const PRESETS_PATH = path.join(STUDIO_ROOT, 'config', 'presets.json');
const DEFAULT_PORT = Number(process.env.ANIME_RELIGHT_PORT || 3737);
const BASE_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

const BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

async function findBrowserExe() {
  for (const p of BROWSER_CANDIDATES) {
    try {
      await fs.access(p);
      return p;
    } catch {}
  }
  throw new Error('未找到 Microsoft Edge 或 Chrome，无法启动无头 WebGL2 GPU 渲染器');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

export async function loadPresets() {
  const txt = await fs.readFile(PRESETS_PATH, 'utf8');
  return JSON.parse(txt);
}

export async function resolvePresetParams(presetName = 'lighting', overrides = {}) {
  const presets = await loadPresets();
  const key =
    presets[presetName]
      ? presetName
      : Object.keys(presets).find((k) => presets[k].alias === presetName) || 'lighting';
  const base = { ...presets[key] };

  // Cleanly merge user/agent overrides (ignore undefined)
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v !== undefined && v !== null) base[k] = v;
  }
  return { presetKey: key, params: base };
}

export async function ensureStudioServer() {
  const ping = async () => {
    try {
      const r = await fetch(`${BASE_URL}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return await r.json();
    } catch {}
    return null;
  };

  let health = await ping();
  if (health) return health;

  // Auto-spawn local GPU server silently in background
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: STUDIO_ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PORT: String(DEFAULT_PORT) },
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    health = await ping();
    if (health) return health;
  }
  throw new Error(`无法启动本地 Anime 3D Relight 后端 (${BASE_URL})`);
}

/**
 * Launches a short-lived Headless Edge/Chrome WebGL2 GPU page over CDP (using Node 24 native WebSocket).
 */
async function withHeadlessPage(fn) {
  const exe = await findBrowserExe();
  const cdpPort = await getFreePort();
  const userDataDir = path.join(os.tmpdir(), `a3dr_cdp_${crypto.randomBytes(4).toString('hex')}`);
  await fs.mkdir(userDataDir, { recursive: true });

  const args = [
    '--headless=new',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=d3d11',
    '--window-size=1280,720',
    `${BASE_URL}/headless.html`,
  ];

  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true });

  let ws = null;
  try {
    // Wait for CDP page target to appear
    let wsUrl = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {}
    }
    if (!wsUrl) throw new Error('Headless GPU 浏览器未能在超时内启动 CDP 调试端口');

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', (e) => reject(new Error(`CDP WebSocket error: ${e.message || e}`)), { once: true });
    });

    let msgId = 1;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });

    const cdpCall = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = msgId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await cdpCall('Runtime.enable');

    const evalAsync = async (expression) => {
      const r = await cdpCall('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.exceptionDetails) {
        const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'JS evaluation failed';
        throw new Error(desc);
      }
      return r.result?.value;
    };

    // Wait for headless.html WebGL2 engine to initialize
    for (let i = 0; i < 40; i++) {
      const ready = await evalAsync('Boolean(window.__headlessReady)');
      if (ready) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    return await fn({ evalAsync });
  } finally {
    try { ws?.close(); } catch {}
    try { proc.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 200));
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Headless GPU 3D Relighting for a single anime image -> saves crisp PNG.
 */
export async function relightImageHeadless({
  inputPath = null,
  outputPath,
  preset = 'lighting',
  viewMode = 'final',
  ...overrides
}) {
  const t0 = performance.now();
  await ensureStudioServer();
  const { presetKey, params } = await resolvePresetParams(preset, { ...overrides, viewMode });

  let imageUrl = params.image;
  let depthUrl = params.depth;
  let depthFilePath = null;
  let backend = 'Preset 16-bit Cache';

  if (inputPath) {
    const resp = await fetch(`${BASE_URL}/api/depth-path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: path.resolve(inputPath) }),
    });
    const d = await resp.json();
    if (!resp.ok) throw new Error(d.error || 'AI 深度估计失败');
    imageUrl = d.imageUrl;
    depthUrl = d.depthUrl;
    depthFilePath = d.depthFilePath;
    backend = d.backend;
  }

  const absOut = path.resolve(
    outputPath || path.join(STUDIO_ROOT, 'outputs', `relight_${presetKey}_${Date.now()}.png`)
  );
  await fs.mkdir(path.dirname(absOut), { recursive: true });

  const renderRes = await withHeadlessPage(async ({ evalAsync }) => {
    return evalAsync(
      `window.__headlessRelight.renderSingleToPngDataUrl(${JSON.stringify(imageUrl)}, ${JSON.stringify(depthUrl)}, ${JSON.stringify(params)})`
    );
  });

  const m = /^data:image\/\w+;base64,(.+)$/.exec(renderRes.dataUrl);
  if (!m) throw new Error('WebGL2 导出 PNG 失败');
  const buf = Buffer.from(m[1], 'base64');
  await fs.writeFile(absOut, buf);

  return {
    ok: true,
    outputPath: absOut,
    depthFilePath,
    preset: presetKey,
    viewMode,
    width: renderRes.width,
    height: renderRes.height,
    bytes: buf.length,
    backend,
    elapsedMs: Math.round(performance.now() - t0),
  };
}

/**
 * Headless GPU 3D Relighting for a full anime video clip (VDA-Small T=32 + NeuFlow v2 + WebGL2 + H.264 MP4).
 */
export async function relightVideoHeadless({
  inputPath,
  outputPath,
  preset = 'lighting',
  viewMode = 'final',
  startTime = 0,
  duration = 0,
  maxFrames = 144,
  enableFlow = true,
  animateLight = false,
  ...overrides
}) {
  if (!inputPath) throw new Error('inputPath is required for relight_video');
  const t0 = performance.now();
  await ensureStudioServer();
  const { presetKey, params } = await resolvePresetParams(preset, {
    ...overrides,
    viewMode,
    animateLight,
  });

  // 1. Trigger local GPU VDA-Small + NeuFlow v2 depth sequence job
  const startResp = await fetch(`${BASE_URL}/api/video-path`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filePath: path.resolve(inputPath),
      startTime,
      duration,
      maxFrames,
      enableFlow,
    }),
  });
  const startData = await startResp.json();
  if (!startResp.ok) throw new Error(startData.error || '启动视频深度任务失败');

  // 2. Poll until depth + optical flow stabilization completes
  let job = null;
  while (true) {
    await new Promise((r) => setTimeout(r, 350));
    const r = await fetch(`${BASE_URL}/api/video/${startData.jobId}/status`);
    job = await r.json();
    if (job.status === 'error') throw new Error(job.error || '视频深度推理失败');
    if (job.status === 'ready') break;
  }

  // 3. Create MP4 export session & render every frame through Headless GPU WebGL2
  const { exportId } = await (await fetch(`${BASE_URL}/api/export/start`, { method: 'POST' })).json();
  const renderInfo = await withHeadlessPage(async ({ evalAsync }) => {
    return evalAsync(
      `window.__headlessRelight.renderSequenceToExport(${JSON.stringify(job.frames)}, ${JSON.stringify(job.depths)}, ${JSON.stringify(params)}, ${JSON.stringify(exportId)}, ${Number(job.fps || 24)})`
    );
  });

  // 4. Finalize H.264 MP4 (with original audio preserved!)
  const absOut = path.resolve(
    outputPath || path.join(STUDIO_ROOT, 'outputs', `relight_${presetKey}_${Date.now()}.mp4`)
  );
  const finResp = await fetch(
    `${BASE_URL}/api/export/${exportId}/finish?fps=${job.fps || 24}&jobId=${job.jobId}&outputPath=${encodeURIComponent(absOut)}`,
    { method: 'POST' }
  );
  const finData = await finResp.json();
  if (!finResp.ok || !finData.ok) throw new Error(finData.error || 'MP4 封装失败');

  return {
    ok: true,
    outputPath: finData.outputPath,
    preset: presetKey,
    viewMode,
    frames: renderInfo.rendered,
    fps: job.fps,
    width: renderInfo.width,
    height: renderInfo.height,
    bytes: finData.bytes,
    hasAudio: finData.hasAudio,
    backend: job.backend,
    elapsedMs: Math.round(performance.now() - t0),
  };
}
