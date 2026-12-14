import { AnimeRelightEngine } from './glEngine.js';

const PRESETS = {
  lollipop: {
    image: '/presets/preset_lollipop.jpg',
    depth: '/presets/preset_lollipop_depth16.png',
    lightType: 0,
    lightX: 0.448,
    lightY: 0.635,
    lightZ: 0.36,
    lightIntensity: 2.55,
    lightFalloff: 3.6,
    spotAngle: 26,
    spotSoftness: 0.4,
    stripeFreq: 5.5,
    stripeAngle: -24,
    stripeWidth: 0.4,
    goboText: 'LOVE ME SAY YOU LOVE ME',
    goboScale: 1.15,
    goboAngle: -18,
    lightColor: '#88ccff',
    showSourceOrb: true,
    reliefScale: 0.58,
    depthSmooth: 0.78,
    shadowStrength: 0.92,
    shadowSoftness: 0.38,
    shadowThickness: 0.2,
    toonHardness: 0.12,
    rimStrength: 0.35,
    specularStrength: 0.0,
    lightBlur: 0.52,
    ambientBase: 0.08,
    lightContrast: 1.32,
    tintStrength: 0.68,
    glowIntensity: 1.05,
    glowRadius: 1.25,
    glowThreshold: 0.42,
  },
  loveme: {
    image: '/presets/preset_hand_face.jpg',
    depth: '/presets/preset_hand_face_depth16.png',
    lightType: 3,
    lightX: 0.47,
    lightY: 0.48,
    lightZ: 0.68,
    lightIntensity: 2.65,
    lightFalloff: 1.4,
    spotAngle: 32,
    spotSoftness: 0.45,
    stripeFreq: 5.5,
    stripeAngle: -24,
    stripeWidth: 0.4,
    goboText: 'LOVE ME SAY YOU LOVE ME',
    goboScale: 1.15,
    goboAngle: -16,
    lightColor: '#76c4ff',
    showSourceOrb: false,
    reliefScale: 0.65,
    depthSmooth: 0.75,
    shadowStrength: 0.88,
    shadowSoftness: 0.32,
    shadowThickness: 0.22,
    toonHardness: 0.08,
    rimStrength: 0.3,
    specularStrength: 0.0,
    lightBlur: 0.35,
    ambientBase: 0.09,
    lightContrast: 1.18,
    tintStrength: 0.74,
    glowIntensity: 1.1,
    glowRadius: 1.3,
    glowThreshold: 0.36,
  },
  stripes: {
    image: '/presets/preset_profile.jpg',
    depth: '/presets/preset_profile_depth16.png',
    lightType: 2,
    lightX: 0.47,
    lightY: 0.45,
    lightZ: 0.85,
    lightIntensity: 2.3,
    lightFalloff: 1.6,
    spotAngle: 28,
    spotSoftness: 0.45,
    stripeFreq: 5.2,
    stripeAngle: -28,
    stripeWidth: 0.38,
    goboText: 'LOVE ME SAY YOU LOVE ME',
    goboScale: 1.1,
    goboAngle: -15,
    lightColor: '#d9ecff',
    showSourceOrb: false,
    reliefScale: 0.68,
    depthSmooth: 0.80,
    shadowStrength: 0.9,
    shadowSoftness: 0.38,
    shadowThickness: 0.2,
    toonHardness: 0.16,
    rimStrength: 0.45,
    specularStrength: 0.0,
    lightBlur: 0.48,
    ambientBase: 0.12,
    lightContrast: 1.28,
    tintStrength: 0.42,
    glowIntensity: 0.75,
    glowRadius: 1.15,
    glowThreshold: 0.48,
  },
};

function hexToRgb01(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return [0.6, 0.82, 1.0];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function rgb01ToHex(r, g, b) {
  const toByte = (x) => Math.max(0, Math.min(255, Math.round(x * 255))).toString(16).padStart(2, '0');
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

function rgb01ToHsv(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-5) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  const s = max > 1e-5 ? d / max : 0;
  return [h, s, max];
}

function hsvToRgb01(h, s, v) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [r + m, g + m, b + m];
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(new Error(`Failed to load image: ${src}`));
    img.src = src;
  });
}

const canvas = document.getElementById('glCanvas');
const viewportWrap = document.getElementById('viewportWrap');
const lightGizmo = document.getElementById('lightGizmo');
const gizmoLabel = document.getElementById('gizmoLabel');
const splitDivider = document.getElementById('splitDivider');
const dropOverlay = document.getElementById('dropOverlay');
const loadingOverlay = document.getElementById('loadingOverlay');
const loadingText = document.getElementById('loadingText');
const progressWrap = document.getElementById('progressWrap');
const progressBar = document.getElementById('progressBar');
const videoBar = document.getElementById('videoBar');
const btnVideoPlay = document.getElementById('btnVideoPlay');
const videoScrub = document.getElementById('videoScrub');
const videoInfo = document.getElementById('videoInfo');
const viewportHud = document.getElementById('viewportHud');

const btnExportMp4 = document.getElementById('btnExportMp4');
const btnBarExportMp4 = document.getElementById('btnBarExportMp4');

const videoState = {
  active: false,
  playing: false,
  exporting: false,
  jobId: '',
  fps: 24,
  frameIdx: 0,
  accumSec: 0,
  frames: [], // HTMLImageElement[]
  depths: [], // HTMLImageElement[]
};

const engine = new AnimeRelightEngine(canvas);
document.getElementById('statRenderer').textContent = engine.useFloatRT ? 'WebGL2 RGBA16F' : 'WebGL2 RGBA8';

const state = {
  ...PRESETS.lollipop,
  lightColorRgb: hexToRgb01(PRESETS.lollipop.lightColor),
  viewMode: 'final',
  splitX: 0.5,
  animating: false,
  time: 0,
  baseLightX: PRESETS.lollipop.lightX,
  baseLightY: PRESETS.lollipop.lightY,
  baseLightZ: PRESETS.lollipop.lightZ,
};

// Slider bindings
const SLIDER_IDS = [
  ['lightZ', 'valLightZ', (v) => v.toFixed(2)],
  ['lightIntensity', 'valIntensity', (v) => v.toFixed(2)],
  ['lightFalloff', 'valFalloff', (v) => v.toFixed(2)],
  ['spotAngle', 'valSpotAngle', (v) => `${Math.round(v)}°`],
  ['spotSoftness', 'valSpotSoft', (v) => v.toFixed(2)],
  ['stripeFreq', 'valStripeFreq', (v) => v.toFixed(1)],
  ['stripeAngle', 'valStripeAngle', (v) => `${Math.round(v)}°`],
  ['stripeWidth', 'valStripeWidth', (v) => v.toFixed(2)],
  ['goboScale', 'valGoboScale', (v) => v.toFixed(2)],
  ['goboAngle', 'valGoboAngle', (v) => `${Math.round(v)}°`],
  ['reliefScale', 'valRelief', (v) => v.toFixed(2)],
  ['depthSmooth', 'valSmooth', (v) => v.toFixed(2)],
  ['shadowStrength', 'valShadowStr', (v) => v.toFixed(2)],
  ['shadowSoftness', 'valShadowSoft', (v) => v.toFixed(2)],
  ['shadowThickness', 'valThickness', (v) => v.toFixed(2)],
  ['toonHardness', 'valToon', (v) => v.toFixed(2)],
  ['rimStrength', 'valRim', (v) => v.toFixed(2)],
  ['specularStrength', 'valSpec', (v) => v.toFixed(2)],
  ['lightBlur', 'valLightBlur', (v) => v.toFixed(2)],
  ['ambientBase', 'valAmbient', (v) => v.toFixed(2)],
  ['lightContrast', 'valContrast', (v) => v.toFixed(2)],
  ['tintStrength', 'valTint', (v) => v.toFixed(2)],
  ['glowIntensity', 'valGlowInt', (v) => v.toFixed(2)],
  ['glowRadius', 'valGlowRad', (v) => v.toFixed(2)],
  ['glowThreshold', 'valGlowThr', (v) => v.toFixed(2)],
];

function syncColorControls() {
  const hex = state.lightColor.toLowerCase();
  const [r, g, b] = state.lightColorRgb;
  const [h, s] = rgb01ToHsv(r, g, b);

  document.getElementById('lightColor').value = hex;
  document.getElementById('lightColorHex').value = hex;
  document.getElementById('colorPreview').style.background = hex;
  document.getElementById('lightHue').value = Math.round(h);
  document.getElementById('valLightHue').textContent = `${Math.round(h)}°`;
  document.getElementById('lightSat').value = Math.round(s * 100);
  document.getElementById('valLightSat').textContent = `${Math.round(s * 100)}%`;

  document.querySelectorAll('#colorSwatches .swatch-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color.toLowerCase() === hex);
  });
}

function setLightColorHex(hex) {
  const clean = hex.startsWith('#') ? hex : `#${hex}`;
  if (!/^#[0-9a-f]{6}$/i.test(clean)) return;
  state.lightColor = clean.toLowerCase();
  state.lightColorRgb = hexToRgb01(state.lightColor);
  syncColorControls();
}

function syncUI() {
  for (const [id, valId, fmt] of SLIDER_IDS) {
    const el = document.getElementById(id);
    el.value = state[id];
    document.getElementById(valId).textContent = fmt(Number(state[id]));
  }
  syncColorControls();
  document.getElementById('showSourceOrb').checked = state.showSourceOrb;
  document.getElementById('goboText').value = state.goboText;

  document.querySelectorAll('#lightTypeSeg .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.val) === state.lightType);
  });
  document.getElementById('spotControls').classList.toggle('hidden', state.lightType !== 1);
  document.getElementById('stripeControls').classList.toggle('hidden', state.lightType !== 2);
  document.getElementById('goboControls').classList.toggle('hidden', state.lightType !== 3);

  updateGizmo();
  updateSplitUI();
}

for (const [id, valId, fmt] of SLIDER_IDS) {
  const el = document.getElementById(id);
  el.addEventListener('input', () => {
    const v = parseFloat(el.value);
    state[id] = v;
    if (id === 'lightZ') state.baseLightZ = v;
    document.getElementById(valId).textContent = fmt(v);
    updateGizmo();
  });
}

const nativeColorEl = document.getElementById('lightColor');
nativeColorEl.addEventListener('input', (e) => setLightColorHex(e.target.value));
nativeColorEl.addEventListener('change', (e) => setLightColorHex(e.target.value));

document.getElementById('lightColorHex').addEventListener('input', (e) => {
  const v = e.target.value.trim();
  if (/^#?[0-9a-f]{6}$/i.test(v)) setLightColorHex(v);
});

document.querySelectorAll('#colorSwatches .swatch-btn').forEach((btn) => {
  btn.addEventListener('click', () => setLightColorHex(btn.dataset.color));
});

function updateColorFromHsvSliders() {
  const h = Number(document.getElementById('lightHue').value);
  const s = Number(document.getElementById('lightSat').value) / 100;
  // Keep brightness vibrant (1.0) so lights always stay luminous and crisp
  const [r, g, b] = hsvToRgb01(h, s, 1.0);
  state.lightColorRgb = [r, g, b];
  state.lightColor = rgb01ToHex(r, g, b);
  document.getElementById('lightColor').value = state.lightColor;
  document.getElementById('lightColorHex').value = state.lightColor;
  document.getElementById('colorPreview').style.background = state.lightColor;
  document.getElementById('valLightHue').textContent = `${Math.round(h)}°`;
  document.getElementById('valLightSat').textContent = `${Math.round(s * 100)}%`;
  document.querySelectorAll('#colorSwatches .swatch-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color.toLowerCase() === state.lightColor);
  });
}

document.getElementById('lightHue').addEventListener('input', updateColorFromHsvSliders);
document.getElementById('lightSat').addEventListener('input', updateColorFromHsvSliders);

document.getElementById('showSourceOrb').addEventListener('change', (e) => {
  state.showSourceOrb = e.target.checked;
});

document.getElementById('goboText').addEventListener('input', (e) => {
  state.goboText = e.target.value;
  engine.updateGoboText(state.goboText);
});

document.querySelectorAll('#lightTypeSeg .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.lightType = Number(btn.dataset.val);
    syncUI();
  });
});

// View tabs
document.querySelectorAll('#viewTabs .tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#viewTabs .tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.viewMode = btn.dataset.view;
    if (state.viewMode === 'mesh3d') {
      viewportHud.textContent = '3D 曲面网格模式：左键拖拽旋转视角 · 滚轮缩放距离（替代 Blender 几何置换）';
    } else if (state.viewMode === 'split') {
      viewportHud.textContent = '对比模式：拖拽中央分割线对比原图 vs 3D 实时打光 · 右键拖拽移动光源';
    } else {
      viewportHud.textContent = '拖拽画布移动 3D 光源 X/Y · 滚轮调节光源 Z 深度';
    }
    updateGizmo();
    updateSplitUI();
  });
});

// Animation toggle
const btnAnimate = document.getElementById('btnAnimate');
btnAnimate.addEventListener('click', () => {
  state.animating = !state.animating;
  btnAnimate.classList.toggle('active', state.animating);
  btnAnimate.innerHTML = state.animating
    ? '<span class="icon">⏸</span> 停止运镜动画'
    : '<span class="icon">▶</span> 自动运镜动画';
});

// Export PNG
document.getElementById('btnExport').addEventListener('click', () => {
  engine.render(buildRenderParams());
  const a = document.createElement('a');
  a.download = `anime-3d-relight-${Date.now()}.png`;
  a.href = canvas.toDataURL('image/png');
  a.click();
});

// Load preset
async function applyPreset(key) {
  const p = PRESETS[key];
  if (!p) return;

  stopVideoMode();
  document.querySelectorAll('#presetGrid .preset-card').forEach((c) => {
    c.classList.toggle('active', c.dataset.preset === key);
  });

  showLoading(`正在加载预设与 16-bit AI 深度图...`);
  try {
    const [colorImg, depthImg] = await Promise.all([loadImage(p.image), loadImage(p.depth)]);
    engine.setSceneImages(colorImg, depthImg);
    Object.assign(state, p);
    state.lightColorRgb = hexToRgb01(p.lightColor);
    state.baseLightX = p.lightX;
    state.baseLightY = p.lightY;
    state.baseLightZ = p.lightZ;
    engine.updateGoboText(state.goboText);
    syncUI();
  } catch (err) {
    console.error(err);
    alert(`加载预设失败: ${err.message}`);
  } finally {
    hideLoading();
  }
}

function stopVideoMode() {
  videoState.active = false;
  videoState.playing = false;
  videoState.jobId = '';
  videoState.frames = [];
  videoState.depths = [];
  videoState.frameIdx = 0;
  videoBar.classList.add('hidden');
  btnExportMp4.classList.add('hidden');
}

function canvasToJpegBlob(cvs, quality = 0.95) {
  return new Promise((resolve, reject) => {
    cvs.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Canvas encode failed'))),
      'image/jpeg',
      quality
    );
  });
}

async function exportCurrentVideoMp4() {
  if (!videoState.active || !videoState.frames.length || videoState.exporting) return;
  videoState.exporting = true;
  const wasPlaying = videoState.playing;
  const prevIdx = videoState.frameIdx;
  const prevX = state.lightX;
  const prevY = state.lightY;
  const prevZ = state.lightZ;
  videoState.playing = false;

  try {
    const total = videoState.frames.length;
    showLoading(`准备导出 ${total} 帧 H.264 MP4...`, 0.02);

    const startRes = await fetch('/api/export/start', { method: 'POST' });
    if (!startRes.ok) throw new Error('无法初始化导出任务');
    const { exportId } = await startRes.json();

    for (let i = 0; i < total; i++) {
      engine.updateFrameTextures(videoState.frames[i], videoState.depths[i]);

      if (state.animating) {
        const t = i / Math.max(1, videoState.fps);
        applyLightMotionAtTime(t);
      }

      engine.render(buildRenderParams());
      const blob = await canvasToJpegBlob(canvas, 0.95);
      const fRes = await fetch(`/api/export/${exportId}/frame?index=${i}`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: blob,
      });
      if (!fRes.ok) throw new Error(`第 ${i + 1} 帧上传失败`);

      showLoading(`正在渲染导出视频帧：${i + 1} / ${total}`, (i + 1) / (total + 4));
    }

    showLoading('正在用 FFmpeg 封装 H.264 MP4（含原音频）...', 0.96);
    const finRes = await fetch(
      `/api/export/${exportId}/finish?fps=${videoState.fps}&jobId=${encodeURIComponent(videoState.jobId)}`,
      { method: 'POST' }
    );
    if (!finRes.ok) {
      const errTxt = await finRes.text();
      throw new Error(errTxt || 'MP4 封装失败');
    }

    const mp4Blob = await finRes.blob();
    const dlUrl = URL.createObjectURL(mp4Blob);
    const a = document.createElement('a');
    a.href = dlUrl;
    a.download = `anime-3d-relight-${Date.now()}.mp4`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(dlUrl), 8000);
  } catch (err) {
    console.error(err);
    alert(`导出 MP4 失败: ${err.message}`);
  } finally {
    state.lightX = prevX;
    state.lightY = prevY;
    state.lightZ = prevZ;
    showVideoFrame(prevIdx);
    videoState.playing = wasPlaying;
    videoState.exporting = false;
    hideLoading();
  }
}

btnExportMp4.addEventListener('click', exportCurrentVideoMp4);
btnBarExportMp4.addEventListener('click', exportCurrentVideoMp4);

function showVideoFrame(idx) {
  if (!videoState.active || !videoState.frames.length) return;
  const n = videoState.frames.length;
  const clamped = ((idx % n) + n) % n;
  videoState.frameIdx = clamped;
  engine.updateFrameTextures(videoState.frames[clamped], videoState.depths[clamped]);
  videoScrub.value = clamped;
  videoInfo.textContent = `${clamped + 1} / ${n} · ${videoState.fps} FPS`;
}

btnVideoPlay.addEventListener('click', () => {
  if (!videoState.active) return;
  videoState.playing = !videoState.playing;
  btnVideoPlay.textContent = videoState.playing ? '⏸' : '▶';
});

videoScrub.addEventListener('input', () => {
  if (!videoState.active) return;
  videoState.playing = false;
  btnVideoPlay.textContent = '▶';
  showVideoFrame(Number(videoScrub.value));
});

document.querySelectorAll('#presetGrid .preset-card').forEach((card) => {
  card.addEventListener('click', () => applyPreset(card.dataset.preset));
});

// Custom image upload -> local ONNX Depth Anything V2 Small (DirectML GPU)
async function handleCustomImageFile(file) {
  stopVideoMode();
  showLoading(`正在用 DirectML GPU 分析「${file.name}」的 3D 深度...`);
  try {
    const imgUrl = URL.createObjectURL(file);
    const resp = await fetch('/api/depth', {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(errText || `HTTP ${resp.status}`);
    }
    const elapsed = resp.headers.get('X-Depth-Elapsed-Ms') || '?';
    const backend = resp.headers.get('X-Depth-Backend') || 'GPU';
    const depthBlob = await resp.blob();
    const depthUrl = URL.createObjectURL(depthBlob);

    const [colorImg, depthImg] = await Promise.all([loadImage(imgUrl), loadImage(depthUrl)]);
    engine.setSceneImages(colorImg, depthImg);

    document.querySelectorAll('#presetGrid .preset-card').forEach((c) => c.classList.remove('active'));
    document.getElementById('statModel').textContent = `${backend} (${elapsed}ms)`;

    state.lightX = 0.5;
    state.lightY = 0.48;
    state.baseLightX = 0.5;
    state.baseLightY = 0.48;
    syncUI();

    URL.revokeObjectURL(imgUrl);
    URL.revokeObjectURL(depthUrl);
  } catch (err) {
    console.error(err);
    alert(`AI 深度估计失败: ${err.message}`);
  } finally {
    hideLoading();
  }
}

// Video upload -> FFmpeg decode + DirectML GPU depth sequence + motion-adaptive anti-flicker
async function handleCustomVideoFile(file) {
  stopVideoMode();
  showLoading(`正在上传视频「${file.name}」...`, 0.02);
  try {
    const resp = await fetch('/api/video?maxFrames=144', {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name),
      },
      body: file,
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(errText || `HTTP ${resp.status}`);
    }
    const { jobId } = await resp.json();

    // Poll progress until DirectML finishes all frames
    let job = null;
    while (true) {
      await new Promise((r) => setTimeout(r, 250));
      const sResp = await fetch(`/api/video/${jobId}/status`);
      job = await sResp.json();
      if (job.status === 'error') throw new Error(job.error || '视频处理失败');
      const pct = job.total > 0 ? job.done / job.total : 0.05;
      showLoading(job.stage || '处理中...', pct);
      if (job.status === 'ready') break;
    }

    showLoading(`正在载入 ${job.frames.length} 帧图像与 16-bit 深度到显存...`, 0.96);

    // Load all frames & depths cleanly in batches of 8
    const loadedFrames = new Array(job.frames.length);
    const loadedDepths = new Array(job.depths.length);
    const BATCH = 8;
    for (let i = 0; i < job.frames.length; i += BATCH) {
      const batchPromises = [];
      for (let j = i; j < Math.min(i + BATCH, job.frames.length); j++) {
        batchPromises.push(
          Promise.all([loadImage(job.frames[j]), loadImage(job.depths[j])]).then(([cImg, dImg]) => {
            loadedFrames[j] = cImg;
            loadedDepths[j] = dImg;
          })
        );
      }
      await Promise.all(batchPromises);
    }

    engine.setSceneImages(loadedFrames[0], loadedDepths[0]);
    videoState.active = true;
    videoState.playing = true;
    videoState.jobId = jobId;
    videoState.fps = job.fps || 24;
    videoState.frames = loadedFrames;
    videoState.depths = loadedDepths;
    videoState.frameIdx = 0;
    videoState.accumSec = 0;

    videoScrub.max = Math.max(0, loadedFrames.length - 1);
    videoScrub.value = 0;
    btnVideoPlay.textContent = '⏸';
    videoInfo.textContent = `1 / ${loadedFrames.length} · ${videoState.fps} FPS`;
    videoBar.classList.remove('hidden');
    btnExportMp4.classList.remove('hidden');

    document.querySelectorAll('#presetGrid .preset-card').forEach((c) => c.classList.remove('active'));
    const perFrame = Math.round(job.elapsedMs / Math.max(1, loadedFrames.length));
    document.getElementById('statModel').textContent = `${job.backend} (${perFrame}ms/帧)`;

    state.lightX = 0.5;
    state.lightY = 0.48;
    state.baseLightX = 0.5;
    state.baseLightY = 0.48;
    syncUI();
  } catch (err) {
    console.error(err);
    alert(`视频导入失败: ${err.message}`);
  } finally {
    hideLoading();
  }
}

function handleUploadedFile(file) {
  if (!file) return;
  const isVideo =
    file.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi)$/i.test(file.name);
  if (isVideo) {
    handleCustomVideoFile(file);
  } else if (file.type.startsWith('image/')) {
    handleCustomImageFile(file);
  } else {
    alert('请上传图片 (JPG/PNG/WEBP) 或视频 (MP4/MOV/WEBM) 文件');
  }
}

document.getElementById('fileUpload').addEventListener('change', (e) => {
  if (e.target.files?.[0]) handleUploadedFile(e.target.files[0]);
  e.target.value = '';
});

// Drag & Drop image or video onto viewport
viewportWrap.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropOverlay.classList.remove('hidden');
});
viewportWrap.addEventListener('dragleave', (e) => {
  if (e.target === viewportWrap || e.target === dropOverlay) {
    dropOverlay.classList.add('hidden');
  }
});
viewportWrap.addEventListener('drop', (e) => {
  e.preventDefault();
  dropOverlay.classList.add('hidden');
  const file = e.dataTransfer?.files?.[0];
  if (file) handleUploadedFile(file);
});

// Pointer interaction on canvas
let dragMode = null; // 'light' | 'split' | 'orbit'
let lastPtrX = 0;
let lastPtrY = 0;

function updateLightFromPointer(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const nx = Math.max(-0.15, Math.min(1.15, (clientX - rect.left) / rect.width));
  const ny = Math.max(-0.15, Math.min(1.15, (clientY - rect.top) / rect.height));
  state.lightX = nx;
  state.lightY = ny;
  state.baseLightX = nx;
  state.baseLightY = ny;
  updateGizmo();
}

viewportWrap.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.drop-overlay') || e.target.closest('.loading-overlay') || e.target.closest('.video-bar')) return;
  viewportWrap.setPointerCapture(e.pointerId);
  lastPtrX = e.clientX;
  lastPtrY = e.clientY;

  if (state.viewMode === 'mesh3d') {
    dragMode = 'orbit';
  } else if (state.viewMode === 'split' && e.button === 0) {
    const rect = canvas.getBoundingClientRect();
    const splitPx = rect.left + state.splitX * rect.width;
    if (Math.abs(e.clientX - splitPx) < 42) {
      dragMode = 'split';
    } else {
      dragMode = 'light';
      updateLightFromPointer(e.clientX, e.clientY);
    }
  } else {
    dragMode = 'light';
    updateLightFromPointer(e.clientX, e.clientY);
  }
});

viewportWrap.addEventListener('pointermove', (e) => {
  if (!dragMode) return;
  if (dragMode === 'orbit') {
    const dx = e.clientX - lastPtrX;
    const dy = e.clientY - lastPtrY;
    lastPtrX = e.clientX;
    lastPtrY = e.clientY;
    engine.orbitYaw += dx * 0.008;
    engine.orbitPitch = Math.max(-1.1, Math.min(1.1, engine.orbitPitch + dy * 0.008));
  } else if (dragMode === 'split') {
    const rect = canvas.getBoundingClientRect();
    state.splitX = Math.max(0.02, Math.min(0.98, (e.clientX - rect.left) / rect.width));
    updateSplitUI();
  } else if (dragMode === 'light') {
    updateLightFromPointer(e.clientX, e.clientY);
  }
});

viewportWrap.addEventListener('pointerup', () => {
  dragMode = null;
});

viewportWrap.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (state.viewMode === 'mesh3d') {
    engine.orbitDist = Math.max(1.2, Math.min(6.5, engine.orbitDist + e.deltaY * 0.002));
  } else {
    state.lightZ = Math.max(-0.3, Math.min(1.6, state.lightZ - e.deltaY * 0.0005));
    state.baseLightZ = state.lightZ;
    document.getElementById('lightZ').value = state.lightZ;
    document.getElementById('valLightZ').textContent = state.lightZ.toFixed(2);
    updateGizmo();
  }
}, { passive: false });

function updateGizmo() {
  const show = state.viewMode === 'final' || state.viewMode === 'split' || state.viewMode === 'lightpass';
  lightGizmo.classList.toggle('hidden', !show);
  if (!show) return;

  const wrapRect = viewportWrap.getBoundingClientRect();
  const rect = canvas.getBoundingClientRect();
  const px = rect.left - wrapRect.left + state.lightX * rect.width;
  const py = rect.top - wrapRect.top + state.lightY * rect.height;
  lightGizmo.style.left = `${px}px`;
  lightGizmo.style.top = `${py}px`;
  gizmoLabel.textContent = `Z: ${state.lightZ.toFixed(2)}`;
}

function updateSplitUI() {
  const show = state.viewMode === 'split';
  splitDivider.classList.toggle('hidden', !show);
  if (!show) return;
  const wrapRect = viewportWrap.getBoundingClientRect();
  const rect = canvas.getBoundingClientRect();
  splitDivider.style.left = `${rect.left - wrapRect.left + state.splitX * rect.width}px`;
  splitDivider.style.top = `${rect.top - wrapRect.top}px`;
  splitDivider.style.height = `${rect.height}px`;
}

window.addEventListener('resize', () => {
  updateGizmo();
  updateSplitUI();
});

function showLoading(msg, progress = null) {
  loadingText.textContent = msg;
  if (progress === null) {
    progressWrap.classList.add('hidden');
  } else {
    progressWrap.classList.remove('hidden');
    progressBar.style.width = `${Math.max(2, Math.min(100, Math.round(progress * 100)))}%`;
  }
  loadingOverlay.classList.remove('hidden');
}

function hideLoading() {
  loadingOverlay.classList.add('hidden');
  progressWrap.classList.add('hidden');
}

function buildRenderParams() {
  return {
    viewMode: state.viewMode,
    splitX: state.splitX,
    lightType: state.lightType,
    lightX: state.lightX,
    lightY: state.lightY,
    lightZ: state.lightZ,
    lightColor: state.lightColorRgb,
    lightIntensity: state.lightIntensity,
    lightFalloff: state.lightFalloff,
    spotAngle: state.spotAngle,
    spotSoftness: state.spotSoftness,
    stripeFreq: state.stripeFreq,
    stripeAngle: state.stripeAngle,
    stripeWidth: state.stripeWidth,
    goboScale: state.goboScale,
    goboAngle: state.goboAngle,
    showSourceOrb: state.showSourceOrb,
    reliefScale: state.reliefScale,
    depthSmooth: state.depthSmooth,
    shadowStrength: state.shadowStrength,
    shadowSoftness: state.shadowSoftness,
    shadowThickness: state.shadowThickness,
    toonHardness: state.toonHardness,
    rimStrength: state.rimStrength,
    specularStrength: state.specularStrength,
    lightBlur: state.lightBlur,
    ambientBase: state.ambientBase,
    lightContrast: state.lightContrast,
    tintStrength: state.tintStrength,
    glowIntensity: state.glowIntensity,
    glowRadius: state.glowRadius,
    glowThreshold: state.glowThreshold,
    time: state.time,
  };
}

// Render loop
let frameCount = 0;
let fpsLast = performance.now();
let lastFrameT = performance.now();

function applyLightMotionAtTime(t) {
  if (state.lightType === 0) {
    state.lightX = state.baseLightX + Math.sin(t * 1.4) * 0.09;
    state.lightY = state.baseLightY + Math.cos(t * 1.1) * 0.05;
    state.lightZ = state.baseLightZ + Math.sin(t * 1.8) * 0.08;
  } else if (state.lightType === 2) {
    state.lightX = state.baseLightX + Math.sin(t * 0.9) * 0.25;
    state.lightY = state.baseLightY + Math.cos(t * 0.7) * 0.08;
  } else {
    state.lightX = state.baseLightX + Math.sin(t * 1.1) * 0.16;
    state.lightY = state.baseLightY + Math.cos(t * 0.85) * 0.1;
  }
}

function tick(now) {
  const dt = Math.min(0.05, (now - lastFrameT) / 1000);
  lastFrameT = now;

  if (videoState.exporting) {
    requestAnimationFrame(tick);
    return;
  }

  state.time += dt;

  // Advance video frame smoothly at target FPS
  if (videoState.active && videoState.playing && videoState.frames.length > 1) {
    videoState.accumSec += dt;
    const frameDur = 1.0 / Math.max(1, videoState.fps);
    if (videoState.accumSec >= frameDur) {
      const steps = Math.floor(videoState.accumSec / frameDur);
      videoState.accumSec -= steps * frameDur;
      showVideoFrame(videoState.frameIdx + steps);
    }
  }

  if (state.animating) {
    applyLightMotionAtTime(state.time);
    updateGizmo();
  }

  engine.render(buildRenderParams());

  frameCount++;
  if (now - fpsLast >= 500) {
    const fps = Math.round((frameCount * 1000) / (now - fpsLast));
    document.getElementById('statFps').textContent = `${fps} FPS`;
    frameCount = 0;
    fpsLast = now;
  }

  requestAnimationFrame(tick);
}

// Expose debug hook for automated visual QA
window.__relightApp = {
  state,
  engine,
  applyPreset,
  setView(mode) {
    document.querySelector(`#viewTabs .tab-btn[data-view="${mode}"]`)?.click();
  },
};

applyPreset('lollipop').then(() => {
  requestAnimationFrame(tick);
});
