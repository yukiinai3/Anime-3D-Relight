import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  inferRawDepth,
  packDepthTo16BitPng,
  getActiveBackend,
  isDmlDeviceError,
} from './depthEngine.mjs';
import {
  isVdaAvailable,
  inferVideoDepthVDA,
} from './vdaEngine.mjs';
import {
  isFlowAvailable,
  stabilizeDepthWithOpticalFlow,
} from './flowEngine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const VIDEO_CACHE_ROOT = path.resolve(__dirname, '..', '.video_cache');
export const EXPORT_TEMP_ROOT = path.resolve(__dirname, '..', '.export_tmp');

const jobs = new Map();

export function hasActiveVideoJobs() {
  for (const job of jobs.values()) {
    if (job && job.status !== 'ready' && job.status !== 'error') {
      return true;
    }
  }
  return false;
}

function formatFriendlyError(err) {
  const msg = String((err && err.message) || err || '未知错误');
  if (isDmlDeviceError(err)) {
    return '显卡 DirectML 推理超时或显存不足 (887A0005)，请更新显卡驱动或稍后重试（已启用自动 CPU 兼容降级）';
  }
  return msg;
}

export function runProc(cmd, args) {
  let resolvedCmd = cmd;
  if (cmd === 'ffmpeg' || cmd === 'ffprobe') {
    const bundled = path.resolve(__dirname, '..', 'bin', `${cmd}.exe`);
    if (existsSync(bundled)) {
      resolvedCmd = bundled;
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(resolvedCmd, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited with code ${code}: ${stderr.slice(-400)}`));
    });
  });
}

async function probeVideo(filePath) {
  const { stdout } = await runProc('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,r_frame_rate,duration',
    '-show_entries', 'format=duration',
    '-of', 'json',
    filePath,
  ]);
  const info = JSON.parse(stdout);
  const stream = info.streams?.[0] || {};
  let fps = 24;
  if (stream.r_frame_rate && stream.r_frame_rate.includes('/')) {
    const [num, den] = stream.r_frame_rate.split('/').map(Number);
    if (num > 0 && den > 0) fps = num / den;
  }
  const duration = Number(stream.duration || info.format?.duration || 4);
  return {
    width: Number(stream.width || 1280),
    height: Number(stream.height || 720),
    fps: Math.max(8, Math.min(60, fps)),
    duration,
  };
}

export function getVideoJob(jobId) {
  return jobs.get(jobId) || null;
}

/**
 * Starts an async video decoding + Video-Depth-Anything-Small (T=32 Temporal Attention) DirectML GPU job.
 * Falls back cleanly to single-frame Depth Anything V2 if VDA weights are absent.
 */
export async function startVideoDepthJobFromFile(
  inputPath,
  { startTime = 0, duration = 0, maxFrames = 144, enableFlow = true } = {}
) {
  const jobId = crypto.randomBytes(6).toString('hex');
  const jobDir = path.join(VIDEO_CACHE_ROOT, jobId);
  const framesDir = path.join(jobDir, 'frames');
  const depthsDir = path.join(jobDir, 'depths');
  await fs.mkdir(framesDir, { recursive: true });
  await fs.mkdir(depthsDir, { recursive: true });

  const audioPath = path.join(jobDir, 'audio.m4a');

  const job = {
    jobId,
    status: 'processing',
    stage: '正在用 FFmpeg 解码视频帧...',
    done: 0,
    total: 0,
    fps: 24,
    width: 0,
    height: 0,
    hasAudio: false,
    backend: getActiveBackend(),
    frames: [],
    depths: [],
    elapsedMs: 0,
    error: null,
  };
  jobs.set(jobId, job);

  (async () => {
    const tStart = performance.now();
    try {
      const meta = await probeVideo(inputPath);
      const targetFps = meta.fps > 30 ? 24 : Math.round(meta.fps);
      const availDur = Math.max(0.2, (meta.duration || 6) - Math.max(0, startTime));
      const reqDur = duration > 0 ? Math.min(duration, availDur) : availDur;
      const clipDuration = Math.min(reqDur, maxFrames / targetFps);
      job.fps = targetFps;

      const seekArgs = startTime > 0.01 ? ['-ss', startTime.toFixed(3)] : [];

      try {
        await runProc('ffmpeg', [
          '-y',
          ...seekArgs,
          '-i', inputPath,
          '-t', clipDuration.toFixed(3),
          '-vn', '-c:a', 'aac', '-b:a', '192k',
          audioPath,
        ]);
        job.hasAudio = true;
      } catch {
        job.hasAudio = false;
      }

      const vfFilter =
        meta.fps > 30
          ? `fps=${targetFps},scale='min(960,iw)':-2`
          : `scale='min(960,iw)':-2`;

      await runProc('ffmpeg', [
        '-y',
        ...seekArgs,
        '-i', inputPath,
        '-t', clipDuration.toFixed(3),
        '-vf', vfFilter,
        '-vsync', '0',
        '-frames:v', String(maxFrames),
        '-q:v', '2',
        path.join(framesDir, 'frame_%04d.jpg'),
      ]);

      const frameFiles = (await fs.readdir(framesDir))
        .filter((f) => f.endsWith('.jpg'))
        .sort();

      if (frameFiles.length === 0) {
        throw new Error('未能从视频中解码出画面帧，请检查视频格式。');
      }

      const framePaths = frameFiles.map((f) => path.join(framesDir, f));
      const firstMeta = await sharp(framePaths[0]).metadata();
      job.width = firstMeta.width || 960;
      job.height = firstMeta.height || 540;
      job.total = frameFiles.length;

      let depths;
      let modelOutW;
      let modelOutH;

      let vdaOk = false;
      const useVda = await isVdaAvailable();
      if (useVda) {
        try {
          job.stage = `加载 Video-Depth-Anything (32帧原生时序模型)...`;
          const vdaRes = await inferVideoDepthVDA(framePaths, job.width, job.height, (prog) => {
            job.done = prog.done;
            if (prog.phase === 'encode') {
              job.stage = `[VDA 32帧时序] 提取特征：${prog.done} / ${prog.total} 帧 (窗口 ${prog.windowIdx}/${prog.windowTotal})`;
            } else if (prog.phase === 'temporal_cpu_fallback') {
              job.stage = `[VDA 兼容模式] GPU 触发超时保护，自动切换 CPU 完成时序融合 (${prog.windowIdx}/${prog.windowTotal})...`;
            } else {
              job.stage = `[VDA 32帧时序] 跨帧时序注意力融合中 (窗口 ${prog.windowIdx}/${prog.windowTotal})...`;
            }
          });
          depths = vdaRes.depths;
          modelOutW = vdaRes.depthW;
          modelOutH = vdaRes.depthH;
          job.backend = vdaRes.backend;
          vdaOk = true;
        } catch (vdaErr) {
          console.warn('[VideoEngine] VDA failed, falling back to per-frame Depth Anything V2 + FastFlow:', vdaErr.message);
        }
      }
      if (!vdaOk) {
        depths = new Array(framePaths.length);
        for (let i = 0; i < framePaths.length; i++) {
          const { depthData, outW, outH } = await inferRawDepth(framePaths[i]);
          modelOutW = outW;
          modelOutH = outH;
          depths[i] = new Float32Array(depthData);
          job.done = i + 1;
          job.stage = `[兼容模式] 单帧深度推理：${job.done} / ${job.total} 帧`;
        }
        job.backend = getActiveBackend();
      }

      const calcClipRange = (depthArr) => {
        const samples = [];
        for (let k = 0; k < depthArr.length; k++) {
          const arr = depthArr[k];
          const stride = Math.max(1, Math.floor(arr.length / 3000));
          for (let p = 0; p < arr.length; p += stride) {
            const v = arr[p];
            if (Number.isFinite(v)) samples.push(v);
          }
        }
        samples.sort((a, b) => a - b);
        const mn = samples[Math.floor(samples.length * 0.005)] ?? 0;
        const mx = samples[Math.floor(samples.length * 0.998)] ?? 1;
        return { mn, mx, range: Math.max(1e-5, mx - mn) };
      };

      const initialRange = calcClipRange(depths);

      if (enableFlow && depths.length > 1 && (await isFlowAvailable())) {
        job.stage = `[2/3] 双向光流运动稳像 (0%)...`;
        depths = await stabilizeDepthWithOpticalFlow(
          framePaths,
          depths,
          modelOutW,
          modelOutH,
          initialRange.range,
          ({ done, total, label }) => {
            const pct = Math.round((done / Math.max(1, total)) * 100);
            job.done = Math.round(job.total * (done / Math.max(1, total)));
            job.stage = `[2/3] ${label || '光流'}双向稳像：${pct}% (${done}/${total})`;
          },
          'fast'
        );
        job.backend = `${job.backend} + FastFlow`;
      }

      job.stage = `[3/3] 并行打包 16-bit 深度序列 (${job.total} 帧)...`;
      const { mn: clipMin, mx: clipMax } = calcClipRange(depths);

      const depthOutW = Math.min(job.width, 640);
      const depthOutH = Math.round((depthOutW * job.height) / job.width);

      // Parallel PNG packing (8x faster than sequential)
      const packedNames = new Array(depths.length);
      for (let i = 0; i < depths.length; i += 8) {
        const batch = [];
        for (let j = i; j < Math.min(i + 8, depths.length); j++) {
          const dName = `depth_${String(j + 1).padStart(4, '0')}.png`;
          packedNames[j] = dName;
          batch.push(
            packDepthTo16BitPng(depths[j], modelOutW, modelOutH, depthOutW, depthOutH, clipMin, clipMax)
              .then((buf) => fs.writeFile(path.join(depthsDir, dName), buf))
          );
        }
        await Promise.all(batch);
      }
      for (let i = 0; i < depths.length; i++) {
        job.frames.push(`/video-cache/${jobId}/frames/${frameFiles[i]}`);
        job.depths.push(`/video-cache/${jobId}/depths/${packedNames[i]}`);
      }

      job.elapsedMs = Math.round(performance.now() - tStart);
      job.status = 'ready';
      job.stage = '完成';
    } catch (err) {
      console.error('[VideoEngine] Job failed:', err);
      job.status = 'error';
      job.error = formatFriendlyError(err);
    }
  })();

  return job;
}

export async function startVideoDepthJobFromFramesDir(
  framesSourceDir,
  { fps = 24, maxFrames = 144, enableFlow = true, cleanupSourceDir = false } = {}
) {
  const jobId = crypto.randomBytes(6).toString('hex');
  const jobDir = path.join(VIDEO_CACHE_ROOT, jobId);
  const framesDir = path.join(jobDir, 'frames');
  const depthsDir = path.join(jobDir, 'depths');
  await fs.mkdir(framesDir, { recursive: true });
  await fs.mkdir(depthsDir, { recursive: true });

  const job = {
    jobId,
    status: 'processing',
    stage: '正在准备预合成帧序列...',
    done: 0,
    total: 0,
    fps: Math.max(8, Math.min(60, Math.round(fps || 24))),
    width: 0,
    height: 0,
    hasAudio: false,
    backend: getActiveBackend(),
    frames: [],
    depths: [],
    elapsedMs: 0,
    error: null,
  };
  jobs.set(jobId, job);

  (async () => {
    const tStart = performance.now();
    try {
      const entries = (await fs.readdir(framesSourceDir))
        .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .sort()
        .slice(0, maxFrames);

      if (entries.length === 0) {
        throw new Error('预合成渲染目录中未找到图像帧');
      }

      const frameFiles = [];
      for (let i = 0; i < entries.length; i++) {
        const src = path.join(framesSourceDir, entries[i]);
        const outName = `frame_${String(i + 1).padStart(4, '0')}.jpg`;
        const dst = path.join(framesDir, outName);
        const meta = await sharp(src).metadata();
        const w = meta.width || 1280;
        const h = meta.height || 720;
        if (w > 960) {
          const nw = 960;
          const nh = Math.round((h * nw) / w / 2) * 2;
          await sharp(src).resize(nw, nh).jpeg({ quality: 92 }).toFile(dst);
        } else {
          await sharp(src).jpeg({ quality: 94 }).toFile(dst);
        }
        frameFiles.push(outName);
      }

      if (cleanupSourceDir) {
        fs.rm(framesSourceDir, { recursive: true, force: true }).catch(() => {});
      }

      const framePaths = frameFiles.map((f) => path.join(framesDir, f));
      const firstMeta = await sharp(framePaths[0]).metadata();
      job.width = firstMeta.width || 960;
      job.height = firstMeta.height || 540;
      job.total = frameFiles.length;

      let depths;
      let modelOutW;
      let modelOutH;

      let vdaOk = false;
      const useVda = await isVdaAvailable();
      if (useVda && framePaths.length > 1) {
        try {
          job.stage = `加载 Video-Depth-Anything (32帧原生时序模型)...`;
          const vdaRes = await inferVideoDepthVDA(framePaths, job.width, job.height, (prog) => {
            job.done = prog.done;
            if (prog.phase === 'encode') {
              job.stage = `[VDA 32帧时序] 提取特征：${prog.done} / ${prog.total} 帧 (窗口 ${prog.windowIdx}/${prog.windowTotal})`;
            } else if (prog.phase === 'temporal_cpu_fallback') {
              job.stage = `[VDA 兼容模式] GPU 触发超时保护，自动切换 CPU 完成时序融合 (${prog.windowIdx}/${prog.windowTotal})...`;
            } else {
              job.stage = `[VDA 32帧时序] 跨帧时序注意力融合中 (窗口 ${prog.windowIdx}/${prog.windowTotal})...`;
            }
          });
          depths = vdaRes.depths;
          modelOutW = vdaRes.depthW;
          modelOutH = vdaRes.depthH;
          job.backend = vdaRes.backend;
          vdaOk = true;
        } catch (vdaErr) {
          console.warn('[VideoEngine] Precomp VDA failed, falling back to per-frame Depth Anything V2:', vdaErr.message);
        }
      }
      if (!vdaOk) {
        depths = new Array(framePaths.length);
        for (let i = 0; i < framePaths.length; i++) {
          const { depthData, outW, outH } = await inferRawDepth(framePaths[i]);
          modelOutW = outW;
          modelOutH = outH;
          depths[i] = new Float32Array(depthData);
          job.done = i + 1;
          job.stage = `[兼容模式] 深度推理：${job.done} / ${job.total} 帧`;
        }
        job.backend = getActiveBackend();
      }

      const calcClipRange = (depthArr) => {
        const samples = [];
        for (let k = 0; k < depthArr.length; k++) {
          const arr = depthArr[k];
          const stride = Math.max(1, Math.floor(arr.length / 3000));
          for (let p = 0; p < arr.length; p += stride) {
            const v = arr[p];
            if (Number.isFinite(v)) samples.push(v);
          }
        }
        samples.sort((a, b) => a - b);
        const mn = samples[Math.floor(samples.length * 0.005)] ?? 0;
        const mx = samples[Math.floor(samples.length * 0.998)] ?? 1;
        return { mn, mx, range: Math.max(1e-5, mx - mn) };
      };

      const initialRange = calcClipRange(depths);

      if (enableFlow && depths.length > 1 && (await isFlowAvailable())) {
        job.stage = `[2/3] 双向光流运动稳像 (0%)...`;
        depths = await stabilizeDepthWithOpticalFlow(
          framePaths,
          depths,
          modelOutW,
          modelOutH,
          initialRange.range,
          ({ done, total, label }) => {
            const pct = Math.round((done / Math.max(1, total)) * 100);
            job.done = Math.round(job.total * (done / Math.max(1, total)));
            job.stage = `[2/3] ${label || '光流'}双向稳像：${pct}% (${done}/${total})`;
          },
          'fast'
        );
        job.backend = `${job.backend} + FastFlow`;
      }

      job.stage = `[3/3] 并行打包 16-bit 深度序列 (${job.total} 帧)...`;
      const { mn: clipMin, mx: clipMax } = calcClipRange(depths);

      const depthOutW = Math.min(job.width, 640);
      const depthOutH = Math.round((depthOutW * job.height) / job.width);

      // Parallel PNG packing (8x faster than sequential)
      const packedNames = new Array(depths.length);
      for (let i = 0; i < depths.length; i += 8) {
        const batch = [];
        for (let j = i; j < Math.min(i + 8, depths.length); j++) {
          const dName = `depth_${String(j + 1).padStart(4, '0')}.png`;
          packedNames[j] = dName;
          batch.push(
            packDepthTo16BitPng(depths[j], modelOutW, modelOutH, depthOutW, depthOutH, clipMin, clipMax)
              .then((buf) => fs.writeFile(path.join(depthsDir, dName), buf))
          );
        }
        await Promise.all(batch);
      }
      for (let i = 0; i < depths.length; i++) {
        job.frames.push(`/video-cache/${jobId}/frames/${frameFiles[i]}`);
        job.depths.push(`/video-cache/${jobId}/depths/${packedNames[i]}`);
      }

      job.elapsedMs = Math.round(performance.now() - tStart);
      job.status = 'ready';
      job.stage = '完成';
    } catch (err) {
      console.error('[VideoEngine] FramesDir job failed:', err);
      job.status = 'error';
      job.error = formatFriendlyError(err);
    }
  })();

  return job;
}

export async function startVideoDepthJob(videoBuffer, origFilename = 'clip.mp4', maxFrames = 144, enableFlow = true) {
  const tempId = crypto.randomBytes(6).toString('hex');
  const tempDir = path.join(VIDEO_CACHE_ROOT, `_upload_${tempId}`);
  await fs.mkdir(tempDir, { recursive: true });
  const ext = path.extname(origFilename || '.mp4') || '.mp4';
  const inputPath = path.join(tempDir, `input${ext}`);
  await fs.writeFile(inputPath, videoBuffer);

  const job = await startVideoDepthJobFromFile(inputPath, { maxFrames, enableFlow });
  // Clean up temporary uploaded copy after job finishes
  const pollCleanup = setInterval(() => {
    if (job.status === 'ready' || job.status === 'error') {
      clearInterval(pollCleanup);
      fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 1500);
  return job;
}
