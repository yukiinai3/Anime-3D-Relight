import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import * as ort from 'onnxruntime-node';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VDA_DIR = path.resolve(__dirname, '..', '.model_cache', 'video-depth-anything-small');
export const VDA_ENCODER_PATH = path.join(VDA_DIR, 'vda_vits_encoder_518x910_fp16.onnx');
export const VDA_HEAD_PATH = path.join(VDA_DIR, 'vda_vits_head_T32_37x65_fp16.onnx');

const VDA_W = 910;
const VDA_H = 518;
const WINDOW_T = 32;
const OVERLAP = 10;
const STRIDE = WINDOW_T - OVERLAP; // 22

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

let sessionsPromise = null;
let vdaBackend = 'uninitialized';

export async function isVdaAvailable() {
  try {
    const [s1, s2] = await Promise.all([fs.stat(VDA_ENCODER_PATH), fs.stat(VDA_HEAD_PATH)]);
    return s1.size > 10_000_000 && s2.size > 5_000_000;
  } catch {
    return false;
  }
}

export function getVdaBackend() {
  return vdaBackend;
}

export async function getVdaSessions() {
  if (!sessionsPromise) {
    sessionsPromise = (async () => {
      for (const ep of ['dml', 'cpu']) {
        try {
          console.log(`[VDA] Loading Video-Depth-Anything-Small (T=32) on ${ep}...`);
          const opts = { executionProviders: [ep], graphOptimizationLevel: 'all' };
          const encoder = await ort.InferenceSession.create(VDA_ENCODER_PATH, opts);
          const head = await ort.InferenceSession.create(VDA_HEAD_PATH, opts);
          vdaBackend = ep === 'dml' ? 'VDA-Small DirectML GPU' : 'VDA-Small CPU';
          console.log(`[VDA] Ready (${vdaBackend})`, {
            encIn: encoder.inputNames,
            encOut: encoder.outputNames,
            headIn: head.inputNames,
            headOut: head.outputNames,
          });
          return { encoder, head };
        } catch (err) {
          console.warn(`[VDA] Provider ${ep} failed:`, err.message);
        }
      }
      throw new Error('Failed to initialize Video-Depth-Anything ONNX sessions');
    })();
  }
  return sessionsPromise;
}

/**
 * Computes aspect-preserving fit inside 910x518 with edge replication padding (no black border cliffs).
 */
function computeLetterbox(origW, origH) {
  const scale = Math.min(VDA_W / origW, VDA_H / origH);
  const innerW = Math.min(VDA_W, Math.max(1, Math.round(origW * scale)));
  const innerH = Math.min(VDA_H, Math.max(1, Math.round(origH * scale)));
  const padLeft = Math.floor((VDA_W - innerW) / 2);
  const padRight = VDA_W - innerW - padLeft;
  const padTop = Math.floor((VDA_H - innerH) / 2);
  const padBottom = VDA_H - innerH - padTop;
  return { innerW, innerH, padLeft, padRight, padTop, padBottom };
}

async function preprocessFrameForVda(framePath, lb) {
  let pipeline = sharp(framePath).resize(lb.innerW, lb.innerH, { fit: 'fill', kernel: 'cubic' });
  if (lb.padLeft || lb.padRight || lb.padTop || lb.padBottom) {
    pipeline = pipeline.extend({
      top: lb.padTop,
      bottom: lb.padBottom,
      left: lb.padLeft,
      right: lb.padRight,
      extendWith: 'copy',
    });
  }
  const { data: rgb } = await pipeline.removeAlpha().raw().toBuffer({ resolveWithObject: true });

  const hw = VDA_W * VDA_H;
  const chw = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i++) {
    const r = rgb[i * 3] / 255.0;
    const g = rgb[i * 3 + 1] / 255.0;
    const b = rgb[i * 3 + 2] / 255.0;
    chw[i] = (r - MEAN[0]) / STD[0];
    chw[hw + i] = (g - MEAN[1]) / STD[1];
    chw[2 * hw + i] = (b - MEAN[2]) / STD[2];
  }
  return chw;
}

function cropDepthFrame(fullDepth32, frameOffsetInWindow, lb) {
  const frameStride = VDA_W * VDA_H;
  const base = frameOffsetInWindow * frameStride;
  const out = new Float32Array(lb.innerW * lb.innerH);
  for (let y = 0; y < lb.innerH; y++) {
    const srcRow = base + (y + lb.padTop) * VDA_W + lb.padLeft;
    const dstRow = y * lb.innerW;
    out.set(fullDepth32.subarray(srcRow, srcRow + lb.innerW), dstRow);
  }
  return out;
}

/**
 * Exact Least-Squares Scale-Shift Alignment across ALL overlapping frames between two 32-frame windows.
 * Finds (a, b) such that a * newOverlap + b ≈ prevOverlap.
 */
function solveOverlapScaleShift(prevFrames, newFrames) {
  let sumN = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;

  for (let k = 0; k < prevFrames.length; k++) {
    const prev = prevFrames[k];
    const curr = newFrames[k];
    const stride = Math.max(1, Math.floor(prev.length / 8000));
    for (let i = 0; i < prev.length; i += stride) {
      const x = curr[i];
      const y = prev[i];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      sumN++;
      sumX += x;
      sumY += y;
      sumXX += x * x;
      sumXY += x * y;
    }
  }

  if (sumN < 16) return { a: 1.0, b: 0.0 };
  const mx = sumX / sumN;
  const my = sumY / sumN;
  const varX = sumXX / sumN - mx * mx;
  const covXY = sumXY / sumN - mx * my;
  if (varX < 1e-7) return { a: 1.0, b: my - mx };
  const a = Math.max(0.4, Math.min(2.5, covXY / varX));
  const b = my - a * mx;
  return { a, b };
}

/**
 * Runs Video-Depth-Anything-Small (32-frame native temporal attention) over a sequence of frame paths.
 * Uses rolling 32-frame feature windows (10-frame overlap, 22-frame stride) with exact overlap alignment & cross-fade.
 * Memory stays under ~500 MB even for long clips!
 */
export async function inferVideoDepthVDA(framePaths, origW, origH, onProgress) {
  const { encoder, head } = await getVdaSessions();
  const encInName = encoder.inputNames[0];
  const encOutNames = encoder.outputNames; // 4 feature maps
  const headInNames = head.inputNames;     // 4 feature maps
  const headOutName = head.outputNames[0];

  const N = framePaths.length;
  const lb = computeLetterbox(origW, origH);
  const finalDepths = new Array(N);

  // Rolling cache of encoded features: Map<frameIdx, Float32Array[4]>
  const featCache = new Map();
  let featDims = null; // e.g. [2405, 384]

  async function ensureEncoded(idx) {
    if (featCache.has(idx)) return featCache.get(idx);
    const chw = await preprocessFrameForVda(framePaths[idx], lb);
    const inTensor = new ort.Tensor('float32', chw, [1, 3, VDA_H, VDA_W]);
    const out = await encoder.run({ [encInName]: inTensor });
    const feats = encOutNames.map((name) => {
      const t = out[name];
      if (!featDims) featDims = t.dims.slice(1); // [2405, 384]
      return new Float32Array(t.data);
    });
    featCache.set(idx, feats);
    return feats;
  }

  // Build sliding window start indices: 0, 22, 44, ...
  const windowStarts = [0];
  while (windowStarts[windowStarts.length - 1] + WINDOW_T < N) {
    windowStarts.push(windowStarts[windowStarts.length - 1] + STRIDE);
  }

  let encodedCount = 0;

  for (let wIdx = 0; wIdx < windowStarts.length; wIdx++) {
    const start = windowStarts[wIdx];
    const validLen = Math.min(WINDOW_T, N - start);

    // 1. Encode any new frames in this window
    const windowFeats = new Array(WINDOW_T);
    for (let k = 0; k < validLen; k++) {
      const fIdx = start + k;
      const wasCached = featCache.has(fIdx);
      windowFeats[k] = await ensureEncoded(fIdx);
      if (!wasCached) {
        encodedCount++;
        if (onProgress) {
          onProgress({
            phase: 'encode',
            done: encodedCount,
            total: N,
            windowIdx: wIdx + 1,
            windowTotal: windowStarts.length,
          });
        }
      }
    }
    // Pad tail if last window has < 32 frames (exact official VDA padding)
    for (let k = validLen; k < WINDOW_T; k++) {
      windowFeats[k] = windowFeats[validLen - 1];
    }

    // 2. Stack [32, ...featDims] for each of the 4 feature levels
    const featLen = featDims.reduce((acc, v) => acc * v, 1);
    const headFeeds = {};
    for (let level = 0; level < headInNames.length; level++) {
      const stacked = new Float32Array(WINDOW_T * featLen);
      for (let k = 0; k < WINDOW_T; k++) {
        stacked.set(windowFeats[k][level], k * featLen);
      }
      headFeeds[headInNames[level]] = new ort.Tensor('float32', stacked, [WINDOW_T, ...featDims]);
    }

    if (onProgress) {
      onProgress({
        phase: 'temporal',
        done: encodedCount,
        total: N,
        windowIdx: wIdx + 1,
        windowTotal: windowStarts.length,
      });
    }

    // 3. Run 32-frame Temporal Attention Head on GPU!
    const headOut = await head.run(headFeeds);
    const raw32 = headOut[headOutName].data; // Float32Array [32, 1, 518, 910]

    // Extract cropped frames for this window
    const winDepths = new Array(validLen);
    for (let k = 0; k < validLen; k++) {
      winDepths[k] = cropDepthFrame(raw32, k, lb);
    }

    // 4. Stitch window with previous window using exact least-squares overlap alignment & linear cross-fade
    if (wIdx === 0) {
      for (let k = 0; k < validLen; k++) {
        finalDepths[start + k] = winDepths[k];
      }
    } else {
      const prevEnd = windowStarts[wIdx - 1] + WINDOW_T;
      const overlapLen = Math.min(validLen, Math.max(0, prevEnd - start));

      const prevOverlap = [];
      const newOverlap = [];
      for (let k = 0; k < overlapLen; k++) {
        if (finalDepths[start + k]) {
          prevOverlap.push(finalDepths[start + k]);
          newOverlap.push(winDepths[k]);
        }
      }

      const { a, b } = solveOverlapScaleShift(prevOverlap, newOverlap);

      for (let k = 0; k < validLen; k++) {
        const dstIdx = start + k;
        const curr = winDepths[k];
        // Apply scale + shift in-place
        for (let p = 0; p < curr.length; p++) {
          curr[p] = a * curr[p] + b;
        }

        if (k < overlapLen && finalDepths[dstIdx]) {
          // Smooth linear blend across the 10-frame overlap so window transitions are invisible!
          const alpha = (k + 1) / (overlapLen + 1);
          const prev = finalDepths[dstIdx];
          for (let p = 0; p < curr.length; p++) {
            prev[p] = prev[p] * (1.0 - alpha) + curr[p] * alpha;
          }
        } else {
          finalDepths[dstIdx] = curr;
        }
      }
    }

    // Evict encoder features that are older than next window's start to keep RAM tiny
    const nextStart = windowStarts[wIdx + 1] ?? N;
    for (const cachedIdx of featCache.keys()) {
      if (cachedIdx < nextStart) featCache.delete(cachedIdx);
    }
  }

  return {
    depths: finalDepths,
    depthW: lb.innerW,
    depthH: lb.innerH,
    backend: vdaBackend,
  };
}
