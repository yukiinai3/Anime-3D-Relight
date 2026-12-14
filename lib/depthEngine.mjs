import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import * as ort from 'onnxruntime-node';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODEL_PATH = path.resolve(
  __dirname,
  '..',
  '.model_cache',
  'onnx-community',
  'depth-anything-v2-small',
  'onnx',
  'model_fp16.onnx'
);

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

let sessionPromise = null;
let activeBackend = 'initializing';

export function getActiveBackend() {
  return activeBackend;
}

export async function getDepthSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      try {
        console.log('[DepthEngine] Creating ONNX Runtime DirectML (GPU) session...');
        const s = await ort.InferenceSession.create(MODEL_PATH, {
          executionProviders: ['dml'],
          graphOptimizationLevel: 'all',
        });
        activeBackend = 'DirectML GPU';
        console.log('[DepthEngine] DirectML GPU session ready!');
        return s;
      } catch (err) {
        console.warn('[DepthEngine] DirectML unavailable, falling back to CPU:', err.message);
        const s = await ort.InferenceSession.create(MODEL_PATH, {
          executionProviders: ['cpu'],
          graphOptimizationLevel: 'all',
        });
        activeBackend = 'CPU';
        return s;
      }
    })();
  }
  return sessionPromise;
}

export async function warmupDepthEngine() {
  const session = await getDepthSession();
  const dummy = new ort.Tensor('float32', new Float32Array(1 * 3 * 518 * 518), [1, 3, 518, 518]);
  await session.run({ pixel_values: dummy });
  console.log(`[DepthEngine] Warmup complete (${activeBackend}).`);
}

function computeModelSize(origW, origH, baseSize = 518) {
  // Match DPTImageProcessor: keep aspect ratio, shorter side = 518, round to multiple of 14
  const scale = baseSize / Math.min(origW, origH);
  let w = Math.max(14, Math.round((origW * scale) / 14) * 14);
  let h = Math.max(14, Math.round((origH * scale) / 14) * 14);
  // Cap longest side at 728 for consistent fast GPU frame time on extreme ultrawide clips
  const maxSide = 728;
  if (Math.max(w, h) > maxSide) {
    const s2 = maxSide / Math.max(w, h);
    w = Math.max(14, Math.round((w * s2) / 14) * 14);
    h = Math.max(14, Math.round((h * s2) / 14) * 14);
  }
  return { modelW: w, modelH: h };
}

/**
 * Runs DirectML GPU Depth Anything V2 inference on a single image buffer/path.
 * Returns raw Float32 depth array + rgb at model resolution (useful for motion-adaptive temporal filtering!).
 */
export async function inferRawDepth(inputBufferOrPath, fixedModelSize = null) {
  const session = await getDepthSession();
  const meta = await sharp(inputBufferOrPath).metadata();
  const origW = meta.width || 1280;
  const origH = meta.height || 720;

  const { modelW, modelH } = fixedModelSize || computeModelSize(origW, origH, 518);

  const { data: rgbBuf } = await sharp(inputBufferOrPath)
    .resize(modelW, modelH, { fit: 'fill', kernel: 'cubic' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const hw = modelW * modelH;
  const chw = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i++) {
    const r = rgbBuf[i * 3] / 255.0;
    const g = rgbBuf[i * 3 + 1] / 255.0;
    const b = rgbBuf[i * 3 + 2] / 255.0;
    chw[i] = (r - MEAN[0]) / STD[0];
    chw[hw + i] = (g - MEAN[1]) / STD[1];
    chw[2 * hw + i] = (b - MEAN[2]) / STD[2];
  }

  const inputTensor = new ort.Tensor('float32', chw, [1, 3, modelH, modelW]);
  const outputs = await session.run({ pixel_values: inputTensor });
  const outTensor = outputs.predicted_depth;
  const dims = outTensor.dims;
  const outH = dims[dims.length - 2];
  const outW = dims[dims.length - 1];

  return {
    depthData: outTensor.data, // Float32Array
    rgbBuf, // Uint8Array at modelW x modelH
    outW,
    outH,
    origW,
    origH,
  };
}

export function computeRobustMinMax(depthData) {
  const n = depthData.length;
  const step = Math.max(1, Math.floor(n / 12000));
  const samples = [];
  for (let i = 0; i < n; i += step) {
    const v = depthData[i];
    if (Number.isFinite(v)) samples.push(v);
  }
  samples.sort((a, b) => a - b);
  const dMin = samples[Math.floor(samples.length * 0.005)] ?? 0;
  const dMax = samples[Math.floor(samples.length * 0.998)] ?? 1;
  return { dMin, dMax };
}

/**
 * Pure-JS bilinear Float32 -> 16-bit RG-packed RGBA8 PNG encoder.
 * R = high 8 bits, G = low 8 bits, B = high 8 bits, A = 255.
 */
export async function packDepthTo16BitPng(depthData, srcW, srcH, dstW, dstH, dMin, dMax) {
  const invRange = dMax > dMin + 1e-6 ? 1.0 / (dMax - dMin) : 1.0;
  const rgba = Buffer.allocUnsafe(dstW * dstH * 4);

  for (let y = 0; y < dstH; y++) {
    const sy = ((y + 0.5) * srcH) / dstH - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));

    const row0 = y0 * srcW;
    const row1 = y1 * srcW;

    for (let x = 0; x < dstW; x++) {
      const sx = ((x + 0.5) * srcW) / dstW - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));

      const v00 = depthData[row0 + x0];
      const v10 = depthData[row0 + x1];
      const v01 = depthData[row1 + x0];
      const v11 = depthData[row1 + x1];

      const v0 = v00 + (v10 - v00) * fx;
      const v1 = v01 + (v11 - v01) * fx;
      const val = v0 + (v1 - v0) * fy;

      const norm = Math.max(0, Math.min(1, (val - dMin) * invRange));
      const v16 = Math.round(norm * 65535);
      const hi = (v16 >> 8) & 0xff;
      const lo = v16 & 0xff;

      const idx = (y * dstW + x) * 4;
      rgba[idx] = hi;
      rgba[idx + 1] = lo;
      rgba[idx + 2] = hi;
      rgba[idx + 3] = 255;
    }
  }

  return sharp(rgba, {
    raw: { width: dstW, height: dstH, channels: 4 },
  })
    .png({ compressionLevel: 4, adaptiveFiltering: false })
    .toBuffer();
}

export async function estimateDepth16Png(inputBufferOrPath, targetMaxDim = 960) {
  const t0 = performance.now();
  const { depthData, outW, outH, origW, origH } = await inferRawDepth(inputBufferOrPath);
  const { dMin, dMax } = computeRobustMinMax(depthData);

  let dstW = origW;
  let dstH = origH;
  if (Math.max(dstW, dstH) > targetMaxDim) {
    const s = targetMaxDim / Math.max(dstW, dstH);
    dstW = Math.round(dstW * s);
    dstH = Math.round(dstH * s);
  }

  const pngBuffer = await packDepthTo16BitPng(depthData, outW, outH, dstW, dstH, dMin, dMax);
  const elapsedMs = Math.round(performance.now() - t0);
  return {
    pngBuffer,
    width: dstW,
    height: dstH,
    elapsedMs,
    backend: activeBackend,
    dMin,
    dMax,
  };
}
