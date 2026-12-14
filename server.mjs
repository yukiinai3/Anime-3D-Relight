import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { estimateDepth16Png, warmupDepthEngine, getActiveBackend } from './lib/depthEngine.mjs';
import { isVdaAvailable, getVdaBackend } from './lib/vdaEngine.mjs';
import { isFlowAvailable } from './lib/flowEngine.mjs';
import {
  startVideoDepthJob,
  startVideoDepthJobFromFile,
  startVideoDepthJobFromFramesDir,
  getVideoJob,
  hasActiveVideoJobs,
  runProc,
  VIDEO_CACHE_ROOT,
  EXPORT_TEMP_ROOT,
} from './lib/videoEngine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const PRESETS_PATH = path.resolve(__dirname, 'config', 'presets.json');
const PORT = Number(process.env.PORT || 3737);

// Smart idle & AE-exit auto-shutdown to release 100% GPU VRAM & RAM when unused.
// Set A3DR_AUTO_SHUTDOWN_SEC=0 to disable auto-shutdown.
const AUTO_SHUTDOWN_SEC =
  process.env.A3DR_AUTO_SHUTDOWN_SEC !== undefined
    ? Math.max(0, Number(process.env.A3DR_AUTO_SHUTDOWN_SEC) || 0)
    : 300; // Default: 5 minutes idle -> exit cleanly and free VRAM!
const WATCH_AE = process.env.A3DR_WATCH_AE === '1';
let lastActivityMs = Date.now();
let activeRequests = 0;
let shuttingDown = false;

function triggerCleanShutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] ${reason} — releasing GPU VRAM & exiting cleanly.`);
  try {
    server.close(() => process.exit(0));
  } catch {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 2000).unref();
}

function isAfterEffectsRunning() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(true);
    execFile('tasklist', ['/FI', 'IMAGENAME eq AfterFX.exe', '/NH'], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(true); // Fail-safe: don't kill if tasklist unavailable
      resolve(String(stdout || '').toLowerCase().includes('afterfx.exe'));
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
};

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Filename');
}

function sendJson(res, status, obj) {
  setCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, maxBytes = 150 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('文件超过大小限制 (150MB)'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req, 50 * 1024 * 1024);
  return JSON.parse(buf.toString('utf8') || '{}');
}

const server = http.createServer(async (req, res) => {
  let trackedWork = false;
  try {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

    // Health & capability discovery (does NOT reset idle timer so CEP polling won't block VRAM release!)
    if (url.pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        port: activePort,
        model: 'depth-anything-v2-small + video-depth-anything-small (T=32) + neuflow-v2',
        backend: getActiveBackend(),
        vdaBackend: getVdaBackend(),
        vdaReady: await isVdaAvailable(),
        flowReady: await isFlowAvailable(),
        idleSec: Math.floor((Date.now() - lastActivityMs) / 1000),
        autoShutdownSec: AUTO_SHUTDOWN_SEC,
      });
      return;
    }

    // Any real request resets idle countdown and prevents shutdown while in-flight
    trackedWork = true;
    activeRequests++;
    lastActivityMs = Date.now();

    // Single-source-of-truth presets (hot-reloaded from config/presets.json)
    if (url.pathname === '/api/presets' && req.method === 'GET') {
      const txt = await fs.readFile(PRESETS_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(txt);
      return;
    }

    // Single image AI depth estimation (uploaded binary)
    if (url.pathname === '/api/depth' && req.method === 'POST') {
      const body = await readBody(req, 30 * 1024 * 1024);
      if (!body.length) {
        sendJson(res, 400, { error: 'Empty image payload' });
        return;
      }
      const result = await estimateDepth16Png(body, 960);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'X-Depth-Elapsed-Ms': String(result.elapsedMs),
        'X-Depth-Backend': result.backend,
        'X-Depth-Width': String(result.width),
        'X-Depth-Height': String(result.height),
        'Cache-Control': 'no-store',
      });
      res.end(result.pngBuffer);
      return;
    }

    // Local-path image AI depth estimation (used by AE CEP panel & MCP Agent!)
    if (url.pathname === '/api/depth-path' && req.method === 'POST') {
      const { filePath } = await readJsonBody(req);
      if (!filePath) {
        sendJson(res, 400, { error: 'Missing filePath' });
        return;
      }
      const resolved = path.resolve(filePath);
      await fs.access(resolved);
      const id = crypto.randomBytes(6).toString('hex');
      const cacheDir = path.join(VIDEO_CACHE_ROOT, `img_${id}`);
      await fs.mkdir(cacheDir, { recursive: true });

      const result = await estimateDepth16Png(resolved, 1280);
      const imgOut = path.join(cacheDir, 'source.png');
      const depthOut = path.join(cacheDir, 'depth16.png');
      await sharp(resolved)
        .resize(result.width, result.height, { fit: 'fill' })
        .png()
        .toFile(imgOut);
      await fs.writeFile(depthOut, result.pngBuffer);

      sendJson(res, 200, {
        id: `img_${id}`,
        imageUrl: `/video-cache/img_${id}/source.png`,
        depthUrl: `/video-cache/img_${id}/depth16.png`,
        depthFilePath: depthOut,
        width: result.width,
        height: result.height,
        elapsedMs: result.elapsedMs,
        backend: result.backend,
      });
      return;
    }

    // Local-path video depth + VDA + NeuFlow v2 (used by AE CEP panel & MCP Agent!)
    if (url.pathname === '/api/video-path' && req.method === 'POST') {
      const { filePath, startTime = 0, duration = 0, maxFrames = 144, enableFlow = true } = await readJsonBody(req);
      if (!filePath) {
        sendJson(res, 400, { error: 'Missing filePath' });
        return;
      }
      const resolved = path.resolve(filePath);
      await fs.access(resolved);
      const job = await startVideoDepthJobFromFile(resolved, {
        startTime: Number(startTime) || 0,
        duration: Number(duration) || 0,
        maxFrames: Math.max(8, Math.min(240, Number(maxFrames) || 144)),
        enableFlow: enableFlow !== false,
      });
      sendJson(res, 200, { jobId: job.jobId });
      return;
    }

    // Local-path PNG sequence directory (used when AE exports a Precomp / CompItem!)
    if (url.pathname === '/api/frames-dir' && req.method === 'POST') {
      const { framesDir, fps = 24, maxFrames = 144, enableFlow = true, cleanupSourceDir = true } = await readJsonBody(req);
      if (!framesDir) {
        sendJson(res, 400, { error: 'Missing framesDir' });
        return;
      }
      const resolved = path.resolve(framesDir);
      await fs.access(resolved);
      const job = await startVideoDepthJobFromFramesDir(resolved, {
        fps: Number(fps) || 24,
        maxFrames: Math.max(1, Math.min(240, Number(maxFrames) || 144)),
        enableFlow: enableFlow !== false,
        cleanupSourceDir: Boolean(cleanupSourceDir),
      });
      sendJson(res, 200, { jobId: job.jobId });
      return;
    }

    // Browser upload video -> VDA + NeuFlow v2
    if (url.pathname === '/api/video' && req.method === 'POST') {
      const body = await readBody(req, 150 * 1024 * 1024);
      if (!body.length) {
        sendJson(res, 400, { error: 'Empty video payload' });
        return;
      }
      const origName = decodeURIComponent(req.headers['x-filename'] || 'clip.mp4');
      const maxFrames = Math.max(12, Math.min(240, Number(url.searchParams.get('maxFrames') || 144)));
      const enableFlow = url.searchParams.get('enableFlow') !== '0';
      const job = await startVideoDepthJob(body, origName, maxFrames, enableFlow);
      sendJson(res, 200, { jobId: job.jobId });
      return;
    }

    // Video job progress polling
    const statusMatch = /^\/api\/video\/([a-f0-9]+)\/status$/.exec(url.pathname);
    if (statusMatch && req.method === 'GET') {
      const job = getVideoJob(statusMatch[1]);
      if (!job) {
        sendJson(res, 404, { error: 'Job not found' });
        return;
      }
      sendJson(res, 200, job);
      return;
    }

    // Save a rendered PNG directly to local disk (used by AE CEP panel & MCP!)
    if (url.pathname === '/api/save-png' && req.method === 'POST') {
      const { dataUrl, outputPath } = await readJsonBody(req);
      if (!dataUrl || !outputPath) {
        sendJson(res, 400, { error: 'Missing dataUrl or outputPath' });
        return;
      }
      const m = /^data:image\/\w+;base64,(.+)$/.exec(dataUrl);
      if (!m) {
        sendJson(res, 400, { error: 'Invalid base64 dataUrl' });
        return;
      }
      const resolvedOut = path.resolve(outputPath);
      await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
      const buf = Buffer.from(m[1], 'base64');
      await fs.writeFile(resolvedOut, buf);
      sendJson(res, 200, { ok: true, outputPath: resolvedOut, bytes: buf.length });
      return;
    }

    // Persist 16-bit depth PNG or PNG sequence into a project-safe directory for native AE .aex Depth Layer
    if (url.pathname === '/api/persist-depth' && req.method === 'POST') {
      const { jobId, depthFilePath, outputDir, baseName = 'layer' } = await readJsonBody(req);
      const safeName = String(baseName || 'layer').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_').slice(0, 40) || 'layer';
      const stamp = Date.now().toString(36);
      const baseOutDir = outputDir
        ? path.join(path.resolve(outputDir), 'Anime3DRelight_Depths')
        : path.resolve(__dirname, 'outputs', 'ae_depths');
      await fs.mkdir(baseOutDir, { recursive: true });

      if (jobId) {
        const job = getVideoJob(jobId);
        if (!job || job.status !== 'ready') {
          sendJson(res, 404, { error: 'Video depth job not ready' });
          return;
        }
        const srcDepthDir = path.join(VIDEO_CACHE_ROOT, jobId, 'depths');
        const dstSeqDir = path.join(baseOutDir, `${safeName}_${stamp}`);
        await fs.mkdir(dstSeqDir, { recursive: true });
        const files = (await fs.readdir(srcDepthDir)).filter((f) => f.endsWith('.png')).sort();
        if (!files.length) {
          sendJson(res, 500, { error: 'Depth sequence is empty' });
          return;
        }
        for (let i = 0; i < files.length; i += 12) {
          await Promise.all(
            files.slice(i, i + 12).map((f) =>
              fs.copyFile(path.join(srcDepthDir, f), path.join(dstSeqDir, f))
            )
          );
        }
        sendJson(res, 200, {
          ok: true,
          isSequence: files.length > 1,
          firstFilePath: path.join(dstSeqDir, files[0]),
          dirPath: dstSeqDir,
          frameCount: files.length,
          fps: job.fps || 24,
          width: job.width || 0,
          height: job.height || 0,
        });
        return;
      }

      if (depthFilePath) {
        const resolvedSrc = path.resolve(depthFilePath);
        await fs.access(resolvedSrc);
        const dstFile = path.join(baseOutDir, `${safeName}_${stamp}_depth16.png`);
        await fs.copyFile(resolvedSrc, dstFile);
        sendJson(res, 200, {
          ok: true,
          isSequence: false,
          firstFilePath: dstFile,
          dirPath: baseOutDir,
          frameCount: 1,
          fps: 24,
        });
        return;
      }

      sendJson(res, 400, { error: 'Missing jobId or depthFilePath' });
      return;
    }

    // Helper: read/write user custom save directory (%LOCALAPPDATA%\Anime3DRelight\cache_dir.txt)
    const localAppDataRoot = process.env.LOCALAPPDATA || path.resolve(__dirname, 'outputs');
    const appConfigDir = path.join(localAppDataRoot, 'Anime3DRelight');
    const defaultCacheDir = path.join(appConfigDir, 'caches');
    const cacheDirConfigFile = path.join(appConfigDir, 'cache_dir.txt');

    async function readCacheDirSetting() {
      try {
        const raw = (await fs.readFile(cacheDirConfigFile, 'utf8')).replace(/^\uFEFF/, '').trim();
        if (raw) {
          return { configured: true, dir: path.resolve(raw), defaultDir: defaultCacheDir };
        }
      } catch {}
      return { configured: false, dir: defaultCacheDir, defaultDir: defaultCacheDir };
    }

    if (url.pathname === '/api/settings/cache-dir' && req.method === 'GET') {
      const cfg = await readCacheDirSetting();
      sendJson(res, 200, { ok: true, ...cfg });
      return;
    }

    if (url.pathname === '/api/settings/cache-dir' && req.method === 'POST') {
      const { dir } = await readJsonBody(req);
      const targetDir = dir && String(dir).trim() ? path.resolve(String(dir).trim()) : defaultCacheDir;
      await fs.mkdir(targetDir, { recursive: true });
      await fs.mkdir(appConfigDir, { recursive: true });
      await fs.writeFile(cacheDirConfigFile, targetDir, 'utf8');
      sendJson(res, 200, { ok: true, configured: true, dir: targetDir, defaultDir: defaultCacheDir });
      return;
    }

    // Helper: write native 16-bit .a3d binary depth cache to configured save directory (or default %LOCALAPPDATA%\Anime3DRelight\caches)
    // Directly read by Anime3DRelight.aex into GPU R16_UNORM -> ZERO depth layer imported into AE!
    if (url.pathname === '/api/bake-ae-assets' && req.method === 'POST') {
      const {
        jobId,
        depthFilePath,
        outputDir,
        cacheDir: requestedCacheDir = '',
        baseName = 'clip',
        isPrecomp = false,
        fullResFramesDir = '',
        sourceStartTime = 0,
      } = await readJsonBody(req);

      const safeName = String(baseName || 'clip').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_').slice(0, 36) || 'clip';
      const stamp = Date.now().toString(36);
      const cfg = await readCacheDirSetting();
      const cacheDir = requestedCacheDir && String(requestedCacheDir).trim()
        ? path.resolve(String(requestedCacheDir).trim())
        : cfg.dir;
      await fs.mkdir(cacheDir, { recursive: true });

      // Strictly 6-digit integer [100000..999999]: 100% exact in IEEE-754 32-bit float (AE PF_Param_FLOAT_SLIDER)!
      const depthCacheId = crypto.randomInt(100000, 999999);
      const a3dPath = path.join(cacheDir, `cache_${depthCacheId}.a3d`);

      async function writeA3DCacheFromRG16Pngs(pngPaths, fpsVal, startSecVal) {
        const firstRaw = await sharp(pngPaths[0]).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const dw = firstRaw.info.width;
        const dh = firstRaw.info.height;
        const count = pngPaths.length;
        const header = Buffer.alloc(32);
        header.writeUInt32LE(0x44334144, 0); // 'DA3D'
        header.writeUInt32LE(1, 4);          // version
        header.writeUInt32LE(dw, 8);
        header.writeUInt32LE(dh, 12);
        header.writeUInt32LE(count, 16);
        header.writeFloatLE(Number(fpsVal) || 24, 20);
        header.writeFloatLE(Number(startSecVal) || 0, 24);
        header.writeUInt32LE(0, 28);

        const body = Buffer.allocUnsafe(count * dw * dh * 2);
        const packFrame = (rawBuf, frameIdx) => {
          let dstOff = frameIdx * dw * dh * 2;
          const totalPx = dw * dh;
          for (let i = 0; i < totalPx; i++) {
            const p = i * 4;
            const r = rawBuf[p];
            const g = rawBuf[p + 1];
            const v16 = (r << 8) | g;
            body.writeUInt16LE(v16, dstOff);
            dstOff += 2;
          }
        };
        packFrame(firstRaw.data, 0);

        for (let i = 1; i < count; i += 8) {
          const batch = [];
          for (let j = i; j < Math.min(i + 8, count); j++) {
            batch.push(
              sharp(pngPaths[j])
                .resize(dw, dh, { fit: 'fill' })
                .ensureAlpha()
                .raw()
                .toBuffer()
                .then((buf) => packFrame(buf, j))
            );
          }
          await Promise.all(batch);
        }

        await fs.writeFile(a3dPath, Buffer.concat([header, body]));
        return { width: dw, height: dh, frameCount: count };
      }

      if (jobId) {
        const job = getVideoJob(jobId);
        if (!job || job.status !== 'ready') {
          sendJson(res, 404, { error: 'Video depth job not ready' });
          return;
        }
        const jobDir = path.join(VIDEO_CACHE_ROOT, jobId);
        const srcDepthDir = path.join(jobDir, 'depths');
        const depthFiles = (await fs.readdir(srcDepthDir)).filter((f) => f.endsWith('.png')).sort();
        if (!depthFiles.length) {
          sendJson(res, 500, { error: 'Depth sequence is empty' });
          return;
        }
        const depthPngPaths = depthFiles.map((f) => path.join(srcDepthDir, f));
        const fps = Math.max(8, Math.min(60, job.fps || 24));
        // For Precomp we bake a new clip starting at 0; for duplicated Footage we align to sourceStartTime!
        const startSec = isPrecomp ? 0 : (Number(sourceStartTime) || 0);

        const tasks = [writeA3DCacheFromRG16Pngs(depthPngPaths, fps, startSec)];
        let outSourceMp4 = '';

        // Only bake source MP4 for Precomps (at 100% native resolution -> decouples from heavy upstream effects!)
        if (isPrecomp && fullResFramesDir) {
          const baseOutDir = (requestedCacheDir || cfg.configured)
            ? path.join(cacheDir, 'renders')
            : (outputDir
              ? path.join(path.resolve(outputDir), 'Anime3DRelight_Assets')
              : path.join(cacheDir, 'renders'));
          await fs.mkdir(baseOutDir, { recursive: true });
          const fullDir = path.resolve(fullResFramesDir);
          outSourceMp4 = path.join(baseOutDir, `${safeName}_${stamp}_source.mp4`);
          const fullPattern = path.join(fullDir, 'frame_%04d.png');
          const srcArgs = [
            '-y', '-framerate', String(fps), '-i', fullPattern,
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-g', '8', '-bf', '0',
            '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            outSourceMp4
          ];
          tasks.push(runProc('ffmpeg', srcArgs));
        }

        const [a3dMeta] = await Promise.all(tasks);

        if (fullResFramesDir) {
          fs.rm(path.resolve(fullResFramesDir), { recursive: true, force: true }).catch(() => {});
        }

        sendJson(res, 200, {
          ok: true,
          isVideo: true,
          depthCacheId,
          cacheDir,
          a3dPath,
          sourceFilePath: outSourceMp4, // Empty for Footage -> AE duplicates original lossless layer!
          fps,
          frameCount: a3dMeta.frameCount,
          width: a3dMeta.width,
          height: a3dMeta.height,
        });
        return;
      }

      if (depthFilePath) {
        const resolvedDep = path.resolve(depthFilePath);
        await fs.access(resolvedDep);
        const a3dMeta = await writeA3DCacheFromRG16Pngs([resolvedDep], 24, 0);

        sendJson(res, 200, {
          ok: true,
          isVideo: false,
          depthCacheId,
          cacheDir,
          a3dPath,
          sourceFilePath: '',
          fps: 24,
          frameCount: 1,
          width: a3dMeta.width,
          height: a3dMeta.height,
        });
        return;
      }

      sendJson(res, 400, { error: 'Missing jobId or depthFilePath' });
      return;
    }

    // ------------------------------------------------------------------
    // MP4 Video Export Endpoints
    // ------------------------------------------------------------------
    if (url.pathname === '/api/export/start' && req.method === 'POST') {
      const exportId = crypto.randomBytes(6).toString('hex');
      const expDir = path.join(EXPORT_TEMP_ROOT, exportId);
      await fs.mkdir(expDir, { recursive: true });
      sendJson(res, 200, { exportId });
      return;
    }

    const frameMatch = /^\/api\/export\/([a-f0-9]+)\/frame$/.exec(url.pathname);
    if (frameMatch && req.method === 'POST') {
      const exportId = frameMatch[1];
      const index = Math.max(0, Number(url.searchParams.get('index') || 0));
      const body = await readBody(req, 15 * 1024 * 1024);
      const expDir = path.join(EXPORT_TEMP_ROOT, exportId);
      const fname = `frame_${String(index + 1).padStart(4, '0')}.jpg`;
      await fs.writeFile(path.join(expDir, fname), body);
      sendJson(res, 200, { ok: true });
      return;
    }

    const finishMatch = /^\/api\/export\/([a-f0-9]+)\/finish$/.exec(url.pathname);
    if (finishMatch && req.method === 'POST') {
      const exportId = finishMatch[1];
      const fps = Math.max(8, Math.min(60, Number(url.searchParams.get('fps') || 24)));
      const sourceJobId = url.searchParams.get('jobId') || '';
      const outputPathParam = url.searchParams.get('outputPath') || '';
      const expDir = path.join(EXPORT_TEMP_ROOT, exportId);
      const outMp4 = outputPathParam ? path.resolve(outputPathParam) : path.join(expDir, 'output.mp4');

      if (outputPathParam) {
        await fs.mkdir(path.dirname(outMp4), { recursive: true });
      }

      const ffArgs = [
        '-y',
        '-framerate', String(fps),
        '-i', path.join(expDir, 'frame_%04d.jpg'),
      ];

      let hasAudio = false;
      if (/^[a-f0-9]+$/.test(sourceJobId)) {
        const audioPath = path.join(VIDEO_CACHE_ROOT, sourceJobId, 'audio.m4a');
        try {
          await fs.access(audioPath);
          ffArgs.push('-i', audioPath);
          hasAudio = true;
        } catch {
          hasAudio = false;
        }
      }

      ffArgs.push(
        '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-c:v', 'libx264',
        '-preset', 'fast',
        '-crf', '15',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart'
      );
      if (hasAudio) {
        ffArgs.push('-c:a', 'copy', '-shortest');
      }
      ffArgs.push(outMp4);

      await runProc('ffmpeg', ffArgs);

      if (outputPathParam) {
        const st = await fs.stat(outMp4);
        sendJson(res, 200, { ok: true, outputPath: outMp4, bytes: st.size, hasAudio });
      } else {
        const mp4Buf = await fs.readFile(outMp4);
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Disposition': `attachment; filename="anime-3d-relight-${exportId}.mp4"`,
          'Content-Length': String(mp4Buf.length),
        });
        res.end(mp4Buf);
      }

      fs.rm(expDir, { recursive: true, force: true }).catch(() => {});
      return;
    }

    // Serve cached video frames & 16-bit depth maps
    if (url.pathname.startsWith('/video-cache/')) {
      const rel = decodeURIComponent(url.pathname.slice('/video-cache/'.length));
      const safePath = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(VIDEO_CACHE_ROOT, safePath);
      if (!fullPath.startsWith(VIDEO_CACHE_ROOT)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const data = await fs.readFile(fullPath);
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(data);
      return;
    }

    // Static files from public/
    let reqPath = decodeURIComponent(url.pathname);
    if (reqPath === '/') reqPath = '/index.html';
    const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(PUBLIC_DIR, safePath);
    if (!fullPath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const data = await fs.readFile(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.writeHead(404);
      res.end('Not found');
    } else {
      console.error('[Server Error]', err);
      sendJson(res, 500, { error: err.message });
    }
  } finally {
    if (trackedWork) {
      activeRequests = Math.max(0, activeRequests - 1);
      lastActivityMs = Date.now();
    }
  }
});

// Background idle & AE-exit watchdog (zero overhead)
if (AUTO_SHUTDOWN_SEC > 0 || WATCH_AE) {
  const tickMs = AUTO_SHUTDOWN_SEC > 0 ? Math.min(15000, Math.max(1000, Math.floor(AUTO_SHUTDOWN_SEC * 500))) : 15000;
  const watchdog = setInterval(async () => {
    if (shuttingDown) return;
    if (activeRequests > 0 || hasActiveVideoJobs()) {
      lastActivityMs = Date.now();
      return;
    }
    if (WATCH_AE) {
      const aeAlive = await isAfterEffectsRunning();
      if (!aeAlive) {
        triggerCleanShutdown('After Effects closed');
        return;
      }
    }
    if (AUTO_SHUTDOWN_SEC > 0 && Date.now() - lastActivityMs >= AUTO_SHUTDOWN_SEC * 1000) {
      triggerCleanShutdown(`Idle for ${AUTO_SHUTDOWN_SEC}s`);
    }
  }, tickMs);
  watchdog.unref();
}

const CANDIDATE_PORTS = process.env.PORT ? [Number(process.env.PORT)] : [3737, 3738, 18737];
let activePort = CANDIDATE_PORTS[0];

function listenWithFallback(idx = 0) {
  const port = CANDIDATE_PORTS[idx];
  activePort = port;
  server.removeAllListeners('error');
  server.removeAllListeners('listening');
  server.once('error', (err) => {
    if ((err.code === 'EACCES' || err.code === 'EADDRINUSE') && idx + 1 < CANDIDATE_PORTS.length) {
      console.warn(`[Server] Port ${port} unavailable (${err.code}), trying ${CANDIDATE_PORTS[idx + 1]}...`);
      listenWithFallback(idx + 1);
      return;
    }
    throw err;
  });
  server.once('listening', () => {
    fs.writeFile(path.join(__dirname, '.server-port'), String(port), 'utf8').catch(() => {});
    console.log(`\n=======================================================`);
    console.log(`  Anime 3D Relight Studio (AE .aex + CEP + MCP + GPU)`);
    console.log(`  Open: http://127.0.0.1:${port}`);
    console.log(`=======================================================\n`);
    warmupDepthEngine().catch((e) => console.warn('[DepthEngine] Warmup failed:', e.message));
  });
  server.listen(port, '127.0.0.1');
}

listenWithFallback(0);
