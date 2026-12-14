// Minimalist 1-Click CEP Helper for Anime 3D Relight (.aex + Local DirectML GPU AI Depth)
(function () {
  const CANDIDATE_BASES = ["http://127.0.0.1:3737", "http://127.0.0.1:3738", "http://127.0.0.1:18737"];
  let API_BASE = CANDIDATE_BASES[0];

  // Zero-dependency native CEP bridge (works across CEP 9..13 / AE 2021-2026+)
  const cep = window.__adobe_cep__ || null;

  const dotAi = document.getElementById("dotAi");
  const badgeAex = document.getElementById("badgeAex");
  const btnApply = document.getElementById("btnApply");
  const btnLinkLight = document.getElementById("btnLinkLight");
  const btnOpenWeb = document.getElementById("btnOpenWeb");
  const btnLang = document.getElementById("btnLang");
  const lblPreset = document.getElementById("lblPreset");
  const btnPresetLight = document.getElementById("btnPresetLight");
  const btnPresetText = document.getElementById("btnPresetText");
  const btnPresetStripe = document.getElementById("btnPresetStripe");
  const progressWrap = document.getElementById("progressWrap");
  const progressText = document.getElementById("progressText");
  const progressPct = document.getElementById("progressPct");
  const progressFill = document.getElementById("progressFill");
  const statusBar = document.getElementById("statusBar");

  window.addEventListener("error", (ev) => {
    if (statusBar) {
      statusBar.textContent = "面板脚本错误: " + (ev.message || String(ev.error || ev));
      statusBar.className = "status-bar err";
    }
  });

  let selectedPreset = "lighting";
  let busy = false;
  let uiLang = "zh";

  const I18N = {
    zh: {
      langBtn: "EN",
      lblPreset: "快速预设（挂载后可在「效果控件」实时调节与 K 帧）",
      pLight: "1. 灯光打光",
      pText: "2. 文字投影",
      pStripe: "3. 条纹光影",
      applyBtn: "✨ 一键烘焙 3D 图层并导入 AE",
      linkLight: "💡 联动 AE 3D 灯光",
      aexReady: "原生 .aex 就绪",
      aexMissing: "未检测到 .aex",
      idleHint: "选中任意视频 / 图片 / 预合成图层，点击上方按钮即可自动生成 16-bit 3D 深度并在效果控件中实时打光。",
      langSwitched: "已切换为中文界面；重启 AE 后原生「效果控件」参数也将同步为中文！",
    },
    en: {
      langBtn: "中文",
      lblPreset: "Quick Preset (Tweak & Keyframe live in AE Effect Controls)",
      pLight: "1. 3D Light",
      pText: "2. Text Proj",
      pStripe: "3. Stripes",
      applyBtn: "✨ Bake 3D Layer & Apply to AE",
      linkLight: "💡 Link AE 3D Light",
      aexReady: ".aex Ready",
      aexMissing: ".aex Missing",
      idleHint: "Select any Video, Image, or Precomp layer and click above to generate 16-bit 3D depth and relight live in Effect Controls.",
      langSwitched: "Switched to English UI; restart AE to also switch native Effect Controls to English!",
    },
  };

  function getLangFilePath() {
    const localApp = (typeof process !== "undefined" && process.env && process.env.LOCALAPPDATA) || "";
    if (!localApp || !nodePath) return "";
    return nodePath.join(localApp, "Anime3DRelight", "language.txt");
  }

  function loadSavedLang() {
    try {
      const lp = getLangFilePath();
      if (lp && nodeFs && nodeFs.existsSync(lp)) {
        const txt = nodeFs.readFileSync(lp, "utf8").trim().toLowerCase();
        if (txt.startsWith("en")) return "en";
        if (txt.startsWith("zh") || txt.startsWith("cn")) return "zh";
      }
    } catch (e) {}
    return "zh";
  }

  function applyLangUI(showNotice) {
    const t = I18N[uiLang] || I18N.zh;
    if (btnLang) btnLang.textContent = t.langBtn;
    if (lblPreset) lblPreset.textContent = t.lblPreset;
    if (btnPresetLight) btnPresetLight.textContent = t.pLight;
    if (btnPresetText) btnPresetText.textContent = t.pText;
    if (btnPresetStripe) btnPresetStripe.textContent = t.pStripe;
    if (btnApply) btnApply.textContent = t.applyBtn;
    if (btnLinkLight) btnLinkLight.textContent = t.linkLight;
    if (badgeAex.classList.contains("ok")) badgeAex.textContent = t.aexReady;
    else if (badgeAex.classList.contains("warn")) badgeAex.textContent = t.aexMissing;
    if (showNotice) {
      setStatus(t.langSwitched, "ok");
    } else if (!busy) {
      setStatus(t.idleHint);
    }
  }

  const nodeFs = typeof require === "function" ? require("fs") : null;
  const nodePath = typeof require === "function" ? require("path") : null;
  const nodeOs = typeof require === "function" ? require("os") : null;
  const nodeCp = typeof require === "function" ? require("child_process") : null;

  function setStatus(msg, cls = "") {
    statusBar.textContent = msg;
    statusBar.className = "status-bar" + (cls ? " " + cls : "");
  }

  function setProgress(visible, text, pct) {
    progressWrap.classList.toggle("hidden", !visible);
    if (visible) {
      progressText.textContent = text;
      const p = Math.max(0, Math.min(100, Math.round(pct)));
      progressPct.textContent = p + "%";
      progressFill.style.width = p + "%";
    }
  }

  function evalJSX(script) {
    return new Promise((resolve) => {
      if (!cep || typeof cep.evalScript !== "function") {
        resolve({ ok: false, error: "未检测到 AE CEP 运行环境" });
        return;
      }
      cep.evalScript(script, (res) => {
        try {
          resolve(JSON.parse(res));
        } catch (e) {
          resolve({ ok: false, error: res || "ExtendScript 执行失败" });
        }
      });
    });
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function waitForFileFlush(filePath, timeoutMs = 15000) {
    if (!nodeFs) {
      await sleep(250);
      return true;
    }
    const start = Date.now();
    let lastSize = -1;
    let stableTicks = 0;
    while (Date.now() - start < timeoutMs) {
      try {
        const st = nodeFs.statSync(filePath);
        if (st.size > 128) {
          if (st.size === lastSize) {
            stableTicks++;
            if (stableTicks >= 2) return true;
          } else {
            lastSize = st.size;
            stableTicks = 0;
          }
        }
      } catch (e) {}
      await sleep(45);
    }
    return false;
  }

  async function checkHealth() {
    for (const base of [API_BASE, ...CANDIDATE_BASES.filter((b) => b !== API_BASE)]) {
      try {
        const r = await fetch(base + "/api/health");
        const data = await r.json();
        if (data && data.ok) {
          API_BASE = base;
          dotAi.className = "dot ok";
          dotAi.title = "本地 GPU 深度引擎已连接 (" + base + ", " + (data.backend || "DirectML") + ")";
          return true;
        }
      } catch (e) {}
    }
    dotAi.className = "dot err";
    dotAi.title = "本地 GPU 深度服务未启动";
    return false;
  }

  function resolvePortableRuntime() {
    if (!nodeFs || !nodePath) return null;
    const candidates = [];

    // 1. Check runtime-config.json inside the CEP extension folder (written by 一键安装.bat)
    try {
      const extDir = typeof __dirname === "string"
        ? nodePath.resolve(__dirname, "..")
        : nodePath.dirname(decodeURIComponent(window.location.pathname.replace(/^\/([A-Za-z]:)/, "$1")));
      const cfgPath = nodePath.join(extDir, "runtime-config.json");
      if (nodeFs.existsSync(cfgPath)) {
        const cfg = JSON.parse(nodeFs.readFileSync(cfgPath, "utf8"));
        if (cfg && cfg.runtimeDir) {
          candidates.push({
            runtimeDir: cfg.runtimeDir,
            nodeExe: cfg.nodeExe || nodePath.join(cfg.runtimeDir, "bin", "node.exe"),
            ffmpegDir: cfg.ffmpegDir || nodePath.join(cfg.runtimeDir, "bin"),
          });
        }
      }
    } catch (e) {}

    // 2. Standard per-user installed runtime (%LOCALAPPDATA%\Anime3DRelight\runtime)
    const localApp = (typeof process !== "undefined" && process.env && process.env.LOCALAPPDATA) || "";
    if (localApp) {
      const stdDir = nodePath.join(localApp, "Anime3DRelight", "runtime");
      candidates.push({
        runtimeDir: stdDir,
        nodeExe: nodePath.join(stdDir, "bin", "node.exe"),
        ffmpegDir: nodePath.join(stdDir, "bin"),
      });
    }

    // 3. Dev workspace fallback
    candidates.push({
      runtimeDir: "d:\\Gemini workplace\\anime-relight-demo",
      nodeExe: "node",
      ffmpegDir: "",
    });

    for (const c of candidates) {
      const srv = nodePath.join(c.runtimeDir, "server.mjs");
      if (nodeFs.existsSync(srv)) {
        const nodeCmd = (c.nodeExe && c.nodeExe !== "node" && nodeFs.existsSync(c.nodeExe)) ? c.nodeExe : "node";
        return { runtimeDir: c.runtimeDir, serverScript: srv, nodeCmd, ffmpegDir: c.ffmpegDir || "" };
      }
    }
    return null;
  }

  async function ensureBackendRunning() {
    if (await checkHealth()) return true;
    // Auto-spawn bundled portable GPU server inside CEP
    if (nodeCp && nodeFs) {
      const rt = resolvePortableRuntime();
      if (rt) {
        setStatus("正在自动启动本地 GPU 深度引擎...");
        try {
          const env = Object.assign({}, process.env);
          if (rt.ffmpegDir && nodeFs.existsSync(rt.ffmpegDir)) {
            env.PATH = rt.ffmpegDir + ";" + (env.PATH || "");
          }
          const child = nodeCp.spawn(rt.nodeCmd, [rt.serverScript], {
            cwd: rt.runtimeDir,
            env,
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          child.unref();
          for (let i = 0; i < 30; i++) {
            await sleep(500);
            if (await checkHealth()) return true;
          }
        } catch (e) {}
      }
    }
    return false;
  }

  async function checkAex() {
    const res = await evalJSX("A3DR_checkAexInstalled()");
    const t = I18N[uiLang] || I18N.zh;
    if (res && res.installed) {
      badgeAex.textContent = t.aexReady;
      badgeAex.className = "badge ok";
    } else {
      badgeAex.textContent = t.aexMissing;
      badgeAex.className = "badge warn";
    }
  }

  async function pollVideoJob(jobId) {
    while (true) {
      await sleep(320);
      const r = await fetch(API_BASE + "/api/video/" + jobId + "/status");
      const job = await r.json();
      if (job.status === "error") {
        throw new Error(job.error || "深度计算失败");
      }
      const pct = job.total > 0 ? Math.round((job.done / job.total) * 100) : 15;
      setProgress(true, job.stage || "GPU 计算时序深度中...", 15 + pct * 0.78);
      if (job.status === "ready") {
        return job;
      }
    }
  }

  async function runOneClickRelight() {
    if (busy) return;
    busy = true;
    btnApply.disabled = true;
    try {
      setProgress(true, "检查本地 GPU 深度引擎...", 4);
      const alive = await ensureBackendRunning();
      if (!alive) {
        throw new Error("未连接到本地 GPU 引擎 (127.0.0.1:3737)，请先运行 npm start");
      }

      setProgress(true, "读取 AE 当前选中图层...", 8);
      const info = await evalJSX("A3DR_getSelectedLayerInfo()");
      if (!info || !info.ok) {
        throw new Error((info && info.error) || "请先选中视频、图片或预合成图层");
      }

      let bakePayload = {
        outputDir: info.projectDir || "",
        baseName: info.layerName || "clip",
        sourceFilePath: info.sourcePath || "",
        isPrecomp: Boolean(info.isPrecomp),
        fullResFramesDir: "",
        sourceStartTime: info.sourceStartTime || 0,
      };

      if (info.isStill) {
        setProgress(true, "DirectML GPU 计算 16-bit 深度图...", 40);
        const r = await fetch(API_BASE + "/api/depth-path", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filePath: info.sourcePath }),
        });
        const data = await r.json();
        if (!r.ok || !data.depthFilePath) {
          throw new Error(data.error || "单图深度计算失败");
        }
        bakePayload.depthFilePath = data.depthFilePath;
      } else if (info.isPrecomp) {
        // Export Precomp frames 1-by-1 synchronously with disk flush check
        const plan = await evalJSX("A3DR_getPrecompExportPlan(" + info.layerIndex + ", 144)");
        if (!plan || !plan.ok) {
          throw new Error((plan && plan.error) || "无法导出预合成帧");
        }
        const tmpRoot = nodeOs ? nodeOs.tmpdir() : "C:\\Temp";
        const framesDir = nodePath
          ? nodePath.join(tmpRoot, "a3dr_precomp_" + Date.now())
          : tmpRoot + "\\a3dr_precomp_" + Date.now();
        if (nodeFs) nodeFs.mkdirSync(framesDir, { recursive: true });

        try {
          for (let i = 0; i < plan.total; i++) {
            const t = Math.min(plan.precompDuration - 0.001, plan.srcStart + i * plan.frameStep);
            const fName = "frame_" + String(i + 1).padStart(4, "0") + ".png";
            const outFile = (nodePath ? nodePath.join(framesDir, fName) : framesDir + "\\" + fName);
            const escaped = outFile.replace(/\\/g, "\\\\");
            setProgress(true, "完整分辨率采样预合成帧 (" + (i + 1) + "/" + plan.total + ")...", 8 + (i / plan.total) * 14);
            const saved = await evalJSX("A3DR_savePrecompSingleFrame(" + info.layerIndex + "," + t + ',"' + escaped + '")');
            if (!saved || !saved.ok) {
              throw new Error((saved && saved.error) || "保存预合成帧失败");
            }
            await waitForFileFlush(outFile);
          }
        } finally {
          if (plan.origResX > 1 || plan.origResY > 1) {
            await evalJSX("A3DR_restorePrecompResolution(" + info.layerIndex + "," + plan.origResX + "," + plan.origResY + ")");
          }
        }

        const r = await fetch(API_BASE + "/api/frames-dir", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            framesDir,
            fps: plan.fps,
            maxFrames: 144,
            enableFlow: true,
            cleanupSourceDir: false, // Keep full-resolution PNGs for crisp 4K source baking!
          }),
        });
        const jobInit = await r.json();
        if (!r.ok || !jobInit.jobId) {
          throw new Error(jobInit.error || "预合成深度任务启动失败");
        }
        await pollVideoJob(jobInit.jobId);
        bakePayload.jobId = jobInit.jobId;
        bakePayload.fullResFramesDir = framesDir;
      } else {
        // Video footage
        setProgress(true, "启动时序视频深度 + 光流防闪烁...", 12);
        const r = await fetch(API_BASE + "/api/video-path", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            filePath: info.sourcePath,
            startTime: info.sourceStartTime || 0,
            duration: info.duration || 0,
            maxFrames: 144,
            enableFlow: true,
          }),
        });
        const jobInit = await r.json();
        if (!r.ok || !jobInit.jobId) {
          throw new Error(jobInit.error || "视频深度任务启动失败");
        }
        await pollVideoJob(jobInit.jobId);
        bakePayload.jobId = jobInit.jobId;
      }

      setProgress(true, "写入内置 16-bit 深度缓存...", 90);
      const pr = await fetch(API_BASE + "/api/bake-ae-assets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bakePayload),
      });
      const baked = await pr.json();
      if (!pr.ok || !baked.ok || !baked.depthCacheId) {
        throw new Error(baked.error || "写入内置深度缓存失败");
      }

      setProgress(true, "导入 AE 合成并挂载原生 GPU 效果控件...", 96);
      const escSrc = (baked.sourceFilePath || "").replace(/\\/g, "\\\\");
      const applyRes = await evalJSX(
        "A3DR_importBakedAndApplyAex(" +
          info.layerIndex +
          ',"' +
          escSrc +
          '",' +
          Number(baked.depthCacheId) +
          ',"' +
          selectedPreset +
          '")'
      );
      if (!applyRes || !applyRes.ok) {
        throw new Error((applyRes && applyRes.error) || "导入并挂载原生效果失败");
      }

      setProgress(true, "完成！请在「效果控件」中 60fps 实时调灯", 100);
      setStatus(
        "已完成！已创建干净的单图层「" + applyRes.layerName + "」（无额外深度图层，内置 16-bit 深度直读），现在可直接在效果控件丝滑调灯与 K 帧！",
        "ok"
      );
      setTimeout(() => setProgress(false, "", 0), 1800);
    } catch (err) {
      setProgress(false, "", 0);
      setStatus("错误: " + (err.message || String(err)), "err");
    } finally {
      busy = false;
      btnApply.disabled = false;
    }
  }

  // Preset buttons
  document.getElementById("presetGrid").addEventListener("click", (e) => {
    const btn = e.target.closest(".preset-btn");
    if (!btn) return;
    document.querySelectorAll(".preset-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    selectedPreset = btn.dataset.preset;
  });

  btnApply.addEventListener("click", runOneClickRelight);

  btnLinkLight.addEventListener("click", async () => {
    const res = await evalJSX("A3DR_linkAE3DLight()");
    if (res && res.ok) {
      setStatus("已创建/选中 AE 3D 灯光「" + res.lightName + "」并开启 Use AE 3D Lights，直接在合成窗口拖动即可 K 帧！", "ok");
    } else {
      setStatus("联动灯光失败: " + ((res && res.error) || "未知错误"), "err");
    }
  });

  btnOpenWeb.addEventListener("click", () => {
    if (cep && typeof cep.openURLInDefaultBrowser === "function") {
      cep.openURLInDefaultBrowser(API_BASE);
    } else if (nodeCp) {
      nodeCp.exec('start "" "' + API_BASE + '"');
    } else {
      window.open(API_BASE, "_blank");
    }
  });

  if (btnLang) {
    btnLang.addEventListener("click", () => {
      uiLang = uiLang === "zh" ? "en" : "zh";
      try {
        const lp = getLangFilePath();
        if (lp && nodeFs && nodePath) {
          nodeFs.mkdirSync(nodePath.dirname(lp), { recursive: true });
          nodeFs.writeFileSync(lp, uiLang, "utf8");
        }
      } catch (e) {}
      applyLangUI(true);
    });
  }

  uiLang = loadSavedLang();
  applyLangUI(false);
  checkHealth();
  checkAex();
  setInterval(checkHealth, 6000);
})();
