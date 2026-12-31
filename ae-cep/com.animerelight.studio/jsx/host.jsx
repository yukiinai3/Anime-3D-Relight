// ExtendScript Host Bridge for Anime 3D Relight (Adobe After Effects 2021 - 2026+)
// Architecture:
//   - Native GPU .aex effect ("A3DR_Anime3DRelight") owns ALL live lighting, views, & keyframing in Effect Controls.
//   - This host bridge feeds selected Video / Image / Precomp layers to the local GPU AI Depth engine,
//     imports the 16-bit depth sequence cleanly hidden below the source layer, and mounts the .aex effect.

function A3DR_escapeStr(s) {
  return String(s)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function A3DR_toJSON(obj) {
  if (obj === null || obj === undefined) return "null";
  var t = typeof obj;
  if (t === "number") return isFinite(obj) ? String(obj) : "0";
  if (t === "boolean") return obj ? "true" : "false";
  if (t === "string") return '"' + A3DR_escapeStr(obj) + '"';
  if (obj instanceof Array) {
    var arr = [];
    for (var i = 0; i < obj.length; i++) arr.push(A3DR_toJSON(obj[i]));
    return "[" + arr.join(",") + "]";
  }
  var parts = [];
  for (var k in obj) {
    if (obj.hasOwnProperty(k)) {
      parts.push('"' + A3DR_escapeStr(k) + '":' + A3DR_toJSON(obj[k]));
    }
  }
  return "{" + parts.join(",") + "}";
}

function A3DR_getProjectDir() {
  try {
    if (app.project && app.project.file && app.project.file.parent) {
      return app.project.file.parent.fsName;
    }
  } catch (e) {}
  return "";
}

function A3DR_findOrCreateBin(binName) {
  for (var i = 1; i <= app.project.numItems; i++) {
    var it = app.project.item(i);
    if (it instanceof FolderItem && it.name === binName) return it;
  }
  return app.project.items.addFolder(binName);
}

// 0. Check if native Anime3DRelight.aex plugin is loaded by After Effects
function A3DR_checkAexInstalled() {
  try {
    var effects = app.effects;
    for (var i = 0; i < effects.length; i++) {
      if (effects[i].matchName === "A3DR_Anime3DRelight") {
        return A3DR_toJSON({ ok: true, installed: true, name: effects[i].displayName });
      }
    }
    return A3DR_toJSON({ ok: true, installed: false });
  } catch (err) {
    return A3DR_toJSON({ ok: false, installed: false, error: String(err) });
  }
}

// 1. Read Selected Layer (Supports Video, Image, AND Precomp / CompItem!)
function A3DR_getSelectedLayerInfo() {
  try {
    var comp = app.project ? app.project.activeItem : null;
    if (!comp || !(comp instanceof CompItem)) {
      return A3DR_toJSON({ ok: false, error: "请先打开一个合成 (Comp) 并选中图层" });
    }
    var sel = comp.selectedLayers;
    if (!sel || sel.length === 0) {
      return A3DR_toJSON({ ok: false, error: "请先在时间轴中选中一个视频、图片或预合成图层" });
    }
    var layer = sel[0];
    if (!(layer instanceof AVLayer) || !layer.source) {
      return A3DR_toJSON({ ok: false, error: "当前图层不支持（请选视频、图片或预合成图层）" });
    }

    var inPt = layer.inPoint;
    var outPt = layer.outPoint;
    var dur = Math.max(0.04, outPt - inPt);
    var srcStart = Math.max(0, inPt - layer.startTime);

    if (layer.source instanceof CompItem) {
      return A3DR_toJSON({
        ok: true,
        isPrecomp: true,
        isStill: false,
        compName: comp.name,
        compWidth: comp.width,
        compHeight: comp.height,
        compFps: comp.frameRate,
        layerIndex: layer.index,
        layerName: layer.name,
        precompName: layer.source.name,
        sourcePath: "",
        inPoint: inPt,
        outPoint: outPt,
        duration: dur,
        sourceStartTime: srcStart,
        projectDir: A3DR_getProjectDir()
      });
    }

    if (layer.source instanceof FootageItem) {
      var srcFile = layer.source.file;
      if (!srcFile || !srcFile.exists) {
        return A3DR_toJSON({ ok: false, error: "找不到该图层的源文件，请确认素材未脱机" });
      }
      var isStill = Boolean(layer.source.mainSource && layer.source.mainSource.isStill);
      return A3DR_toJSON({
        ok: true,
        isPrecomp: false,
        isStill: isStill,
        compName: comp.name,
        compWidth: comp.width,
        compHeight: comp.height,
        compFps: comp.frameRate,
        layerIndex: layer.index,
        layerName: layer.name,
        sourcePath: srcFile.fsName,
        inPoint: inPt,
        outPoint: outPt,
        duration: dur,
        sourceStartTime: srcStart,
        projectDir: A3DR_getProjectDir()
      });
    }

    return A3DR_toJSON({ ok: false, error: "请选择视频、图片或预合成图层" });
  } catch (err) {
    return A3DR_toJSON({ ok: false, error: String(err) });
  }
}

// 2A. Plan Precomp frame export (driven 1 frame at a time from CEP -> zero async race!)
function A3DR_getPrecompExportPlan(layerIndex, maxFrames) {
  try {
    var comp = app.project ? app.project.activeItem : null;
    if (!comp || !(comp instanceof CompItem)) {
      return A3DR_toJSON({ ok: false, error: "未打开活动合成" });
    }
    if (layerIndex < 1 || layerIndex > comp.numLayers) {
      return A3DR_toJSON({ ok: false, error: "图层索引无效，请重新选中预合成" });
    }
    var layer = comp.layer(layerIndex);
    if (!layer || !(layer.source instanceof CompItem)) {
      return A3DR_toJSON({ ok: false, error: "目标图层不是预合成" });
    }

    var precomp = layer.source;
    var origRes = [1, 1];
    try {
      origRes = [precomp.resolutionFactor[0], precomp.resolutionFactor[1]];
      if (origRes[0] !== 1 || origRes[1] !== 1) {
        precomp.resolutionFactor = [1, 1]; // Force Full resolution for crisp export regardless of 1/4 preview!
      }
    } catch (eRes) {}

    var fps = precomp.frameRate > 30 ? 24 : precomp.frameRate;
    var frameStep = 1.0 / Math.max(8, fps);
    var srcStart = Math.max(0, layer.inPoint - layer.startTime);
    var dur = Math.max(frameStep, layer.outPoint - layer.inPoint);
    var total = Math.min(maxFrames || 144, Math.max(1, Math.round(dur * fps)));

    return A3DR_toJSON({
      ok: true,
      fps: fps,
      frameStep: frameStep,
      srcStart: srcStart,
      precompDuration: precomp.duration,
      total: total,
      origResX: origRes[0],
      origResY: origRes[1]
    });
  } catch (err) {
    return A3DR_toJSON({ ok: false, error: "读取预合成信息失败: " + String(err) });
  }
}

// 2C. Restore Precomp preview resolution factor after Full-res export finishes
function A3DR_restorePrecompResolution(layerIndex, rx, ry) {
  try {
    var comp = app.project ? app.project.activeItem : null;
    if (!comp || !(comp instanceof CompItem)) return A3DR_toJSON({ ok: false });
    if (layerIndex < 1 || layerIndex > comp.numLayers) return A3DR_toJSON({ ok: false });
    var layer = comp.layer(layerIndex);
    if (layer && layer.source instanceof CompItem && rx >= 1 && ry >= 1) {
      layer.source.resolutionFactor = [rx, ry];
    }
    return A3DR_toJSON({ ok: true });
  } catch (err) {
    return A3DR_toJSON({ ok: false, error: String(err) });
  }
}

// 2B. Save ONE frame of a Precomp
function A3DR_savePrecompSingleFrame(layerIndex, frameTime, outFilePath) {
  try {
    var comp = app.project ? app.project.activeItem : null;
    if (!comp || !(comp instanceof CompItem)) {
      return A3DR_toJSON({ ok: false, error: "未打开活动合成" });
    }
    var layer = comp.layer(layerIndex);
    if (!layer || !(layer.source instanceof CompItem)) {
      return A3DR_toJSON({ ok: false, error: "目标图层不是预合成" });
    }
    var precomp = layer.source;
    var f = new File(outFilePath);
    if (f.parent && !f.parent.exists) f.parent.create();
    precomp.saveFrameToPng(frameTime, f);
    return A3DR_toJSON({ ok: true, filePath: f.fsName });
  } catch (err) {
    return A3DR_toJSON({ ok: false, error: String(err) });
  }
}

// 3. Apply native GPU Anime 3D Relight (.aex) bound directly to built-in 16-bit .a3d depth cache!
//    ZERO ugly depth images imported into AE Project Bin or Timeline!
function A3DR_importBakedAndApplyAex(origLayerIndex, bakedSourcePath, depthCacheId, presetMode) {
  app.beginUndoGroup("Bake & Apply Anime 3D Relight");
  try {
    var comp = app.project ? app.project.activeItem : null;
    if (!comp || !(comp instanceof CompItem)) {
      app.endUndoGroup();
      return A3DR_toJSON({ ok: false, error: "请保持目标合成处于打开状态" });
    }
    if (origLayerIndex < 1 || origLayerIndex > comp.numLayers) {
      app.endUndoGroup();
      return A3DR_toJSON({ ok: false, error: "目标图层已变更，请重新选中图层" });
    }

    var origLayer = comp.layer(origLayerIndex);
    var origIn = origLayer.inPoint;
    var origOut = origLayer.outPoint;
    var origName = origLayer.name;

    var relightLayer = null;
    var srcFile = bakedSourcePath ? new File(bakedSourcePath) : null;
    if (srcFile && srcFile.exists) {
      var bin = A3DR_findOrCreateBin("Anime 3D Relight");
      var srcFootage = app.project.importFile(new ImportOptions(srcFile));
      srcFootage.parentFolder = bin;
      relightLayer = comp.layers.add(srcFootage);
      relightLayer.moveBefore(origLayer);
      relightLayer.name = "[3D Relight] " + origName;
      relightLayer.startTime = origIn;
      if (srcFootage.mainSource && srcFootage.mainSource.isStill) {
        relightLayer.inPoint = origIn;
        relightLayer.outPoint = origOut;
      }
      var sx = (comp.width / Math.max(1, srcFootage.width)) * 100.0;
      var sy = (comp.height / Math.max(1, srcFootage.height)) * 100.0;
      relightLayer.transform.scale.setValue([sx, sy]);
    } else {
      // Footage layer: duplicate original lossless layer cleanly above original!
      relightLayer = origLayer.duplicate();
      relightLayer.moveBefore(origLayer);
      relightLayer.name = "[3D Relight] " + origName;
    }

    // Attach native DX11 GPU Anime 3D Relight (.aex) and bind built-in 16-bit depth cache ID!
    var fxParade = relightLayer.property("ADBE Effect Parade");
    var fx = fxParade.addProperty("A3DR_Anime3DRelight");
    if (!fx) {
      app.endUndoGroup();
      return A3DR_toJSON({ ok: false, error: "未检测到 Anime3DRelight.aex，请重启 AE 后重试" });
    }

    // Language-independent 1-based property indices (supports v1.1.2 59-prop, v1.1.1 54-prop, v1.1.0 53/50-prop, and legacy v1.0 33-prop .aex)
    var P;
    if (fx.numProperties >= 59) {
      P = {
        mode: 2, projLayer: 4, useAeLights: 5,
        l1Enable: 7, color: 9, intensity: 10, falloff: 11, angleScale: 12,
        relief: 36, shadow: 37, ambient: 38, glow: 39, transparentBg: 40,
        depthSmooth: 43, lightBlur: 44, shadowSoft: 45, contrast: 46, colorTint: 47,
        rimLight: 48, rimSharp: 49, stripeDensity: 50, patternAngle: 51, sourceOrb: 52, depthCacheId: 55
      };
    } else if (fx.numProperties >= 54) {
      P = {
        mode: 2, projLayer: 4, useAeLights: 5,
        l1Enable: 7, color: 9, intensity: 10, falloff: 11, angleScale: 12,
        relief: 33, shadow: 34, ambient: 35, glow: 36, transparentBg: 37,
        depthSmooth: 40, lightBlur: 41, shadowSoft: 42, contrast: 43, colorTint: 44,
        rimLight: 45, rimSharp: 46, stripeDensity: 47, patternAngle: 48, sourceOrb: 49, depthCacheId: 52
      };
    } else if (fx.numProperties >= 53) {
      P = {
        mode: 2, projLayer: 4, useAeLights: 5,
        l1Enable: 7, color: 9, intensity: 10, falloff: 11, angleScale: 12,
        relief: 33, shadow: 34, ambient: 35, glow: 36, transparentBg: 0,
        depthSmooth: 39, lightBlur: 40, shadowSoft: 41, contrast: 42, colorTint: 43,
        rimLight: 44, rimSharp: 45, stripeDensity: 46, patternAngle: 47, sourceOrb: 48, depthCacheId: 51
      };
    } else if (fx.numProperties >= 50) {
      P = {
        mode: 2, projLayer: 4, useAeLights: 5,
        l1Enable: 7, color: 9, intensity: 10, falloff: 11, angleScale: 12,
        relief: 33, shadow: 34, ambient: 35, glow: 36, transparentBg: 0,
        depthSmooth: 39, lightBlur: 40, shadowSoft: 41, contrast: 42, colorTint: 43,
        rimLight: 44, rimSharp: 0, stripeDensity: 45, patternAngle: 46, sourceOrb: 47, depthCacheId: 50
      };
    } else {
      P = {
        mode: 2, projLayer: 4, useAeLights: 5,
        l1Enable: 0, color: 8, intensity: 9, falloff: 10, angleScale: 11,
        relief: 14, shadow: 15, ambient: 16, glow: 17, transparentBg: 0,
        depthSmooth: 20, lightBlur: 21, shadowSoft: 22, contrast: 23, colorTint: 24,
        rimLight: 25, rimSharp: 0, stripeDensity: 26, patternAngle: 27, sourceOrb: 28, depthCacheId: 31
      };
    }

    fx.property(P.depthCacheId).setValue(depthCacheId);
    if (P.l1Enable > 0) fx.property(P.l1Enable).setValue(1);

    if (presetMode === "text_projection") {
      fx.property(P.mode).setValue(4);
      fx.property(P.color).setValue([0.463, 0.769, 1.0, 1.0]);
      fx.property(P.intensity).setValue(265);
      fx.property(P.falloff).setValue(140);
      fx.property(P.angleScale).setValue(54);
      fx.property(P.patternAngle).setValue(0);
      fx.property(P.relief).setValue(125);
      fx.property(P.shadow).setValue(88);
      fx.property(P.ambient).setValue(9);
      fx.property(P.glow).setValue(110);
      fx.property(P.depthSmooth).setValue(75);
      fx.property(P.lightBlur).setValue(35);
      fx.property(P.shadowSoft).setValue(32);
      fx.property(P.contrast).setValue(118);
      fx.property(P.colorTint).setValue(74);
      fx.property(P.sourceOrb).setValue(0);

      var projLayer = comp.layers.addText("AURA");
      projLayer.moveAfter(relightLayer);
      projLayer.name = "[3D Projection Text]";
      projLayer.inPoint = origIn;
      projLayer.outPoint = origOut;
      projLayer.enabled = false;
      try {
        var txtProp = projLayer.property("ADBE Text Properties").property("ADBE Text Document");
        var td = txtProp.value;
        td.fontSize = Math.round(comp.height * 0.22);
        td.fillColor = [1, 1, 1];
        td.justification = ParagraphJustification.CENTER_JUSTIFY;
        txtProp.setValue(td);
        projLayer.transform.position.setValue([comp.width * 0.5, comp.height * 0.56]);
      } catch (eTxt) {}
      fx.property(P.projLayer).setValue(projLayer.index);
    } else if (presetMode === "stripe_sweep") {
      fx.property(P.mode).setValue(3);
      fx.property(P.color).setValue([0.85, 0.925, 1.0, 1.0]);
      fx.property(P.intensity).setValue(230);
      fx.property(P.falloff).setValue(160);
      fx.property(P.angleScale).setValue(48);
      fx.property(P.patternAngle).setValue(-28);
      fx.property(P.relief).setValue(125);
      fx.property(P.shadow).setValue(90);
      fx.property(P.ambient).setValue(12);
      fx.property(P.glow).setValue(75);
      fx.property(P.depthSmooth).setValue(80);
      fx.property(P.lightBlur).setValue(48);
      fx.property(P.shadowSoft).setValue(38);
      fx.property(P.contrast).setValue(128);
      fx.property(P.colorTint).setValue(42);
      fx.property(P.sourceOrb).setValue(0);
    } else {
      // Exact 1:1 Web Studio "1. 灯光打光" preset!
      fx.property(P.mode).setValue(1);
      fx.property(P.color).setValue([0.533, 0.80, 1.0, 1.0]);
      fx.property(P.intensity).setValue(255);
      fx.property(P.falloff).setValue(360);
      fx.property(P.angleScale).setValue(52);
      fx.property(P.relief).setValue(125);
      fx.property(P.shadow).setValue(92);
      fx.property(P.ambient).setValue(8);
      fx.property(P.glow).setValue(105);
      fx.property(P.depthSmooth).setValue(78);
      fx.property(P.lightBlur).setValue(52);
      fx.property(P.shadowSoft).setValue(38);
      fx.property(P.contrast).setValue(132);
      fx.property(P.colorTint).setValue(68);
      fx.property(P.rimLight).setValue(35);
      fx.property(P.sourceOrb).setValue(1);
    }

    for (var k = 1; k <= comp.numLayers; k++) comp.layer(k).selected = false;
    relightLayer.selected = true;
    fx.selected = true;

    app.endUndoGroup();
    return A3DR_toJSON({
      ok: true,
      layerName: relightLayer.name
    });
  } catch (err) {
    app.endUndoGroup();
    return A3DR_toJSON({ ok: false, error: String(err) });
  }
}

// 4. Create & link up to 3 native AE 3D Point Lights ("Anime3D_Light 1..3") to Anime 3D Relight
function A3DR_linkAE3DLight() {
  app.beginUndoGroup("Link AE 3D Lights (Up to 3)");
  try {
    var comp = app.project ? app.project.activeItem : null;
    if (!comp || !(comp instanceof CompItem)) {
      app.endUndoGroup();
      return A3DR_toJSON({ ok: false, error: "请先打开一个合成 (Comp)" });
    }

    // Find target layer with Anime 3D Relight
    var targetFx = null;
    var sel = comp.selectedLayers;
    if (sel && sel.length > 0) {
      var p = sel[0].property("ADBE Effect Parade");
      if (p) {
        for (var i = 1; i <= p.numProperties; i++) {
          if (p.property(i).matchName === "A3DR_Anime3DRelight") { targetFx = p.property(i); break; }
        }
      }
    }
    if (!targetFx) {
      for (var l = 1; l <= comp.numLayers && !targetFx; l++) {
        var ep = comp.layer(l).property("ADBE Effect Parade");
        if (!ep) continue;
        for (var j = 1; j <= ep.numProperties; j++) {
          if (ep.property(j).matchName === "A3DR_Anime3DRelight") { targetFx = ep.property(j); break; }
        }
      }
    }

    // Collect existing non-ambient AE 3D lights in the comp
    var existingLights = [];
    var usedNames = {};
    for (var m = 1; m <= comp.numLayers; m++) {
      var ly = comp.layer(m);
      if (ly instanceof LightLayer && ly.lightType !== LightType.AMBIENT) {
        existingLights.push(ly);
        usedNames[ly.name] = true;
      }
    }

    if (targetFx) {
      targetFx.property(5).setValue(1); // 5 = Use AE 3D Lights (language-independent!)
    }

    if (existingLights.length >= 3) {
      for (var s0 = 1; s0 <= comp.numLayers; s0++) comp.layer(s0).selected = false;
      for (var k0 = 0; k0 < 3; k0++) existingLights[k0].selected = true;
      app.endUndoGroup();
      return A3DR_toJSON({
        ok: true,
        lightName: existingLights[0].name,
        totalLights: existingLights.length,
        maxReached: true,
        linked: Boolean(targetFx)
      });
    }

    var presets = [
      { name: "Anime3D_Light 1", legacy: "Anime3D_Light", pos: [comp.width * 0.36, comp.height * 0.38, -comp.height * 0.36], col: [0.533, 0.80, 1.0], intensity: 105 },
      { name: "Anime3D_Light 2", legacy: "",              pos: [comp.width * 0.78, comp.height * 0.38, -comp.height * 0.40], col: [1.0, 0.494, 0.714], intensity: 85 },
      { name: "Anime3D_Light 3", legacy: "",              pos: [comp.width * 0.22, comp.height * 0.24, -comp.height * 0.28], col: [1.0, 0.722, 0.361], intensity: 80 }
    ];

    var chosen = presets[existingLights.length];
    for (var pi = 0; pi < presets.length; pi++) {
      var pr = presets[pi];
      if (!usedNames[pr.name] && (!pr.legacy || !usedNames[pr.legacy])) {
        chosen = pr;
        break;
      }
    }

    var light = comp.layers.addLight(chosen.name, [chosen.pos[0], chosen.pos[1]]);
    light.lightType = LightType.POINT;
    light.transform.position.setValue(chosen.pos);
    var opts = light.property("ADBE Light Options Group");
    opts.property("ADBE Light Color").setValue(chosen.col);
    opts.property("ADBE Light Intensity").setValue(chosen.intensity);

    for (var s = 1; s <= comp.numLayers; s++) comp.layer(s).selected = false;
    light.selected = true;

    app.endUndoGroup();
    return A3DR_toJSON({
      ok: true,
      lightName: light.name,
      totalLights: existingLights.length + 1,
      maxReached: false,
      linked: Boolean(targetFx)
    });
  } catch (err) {
    app.endUndoGroup();
    return A3DR_toJSON({ ok: false, error: String(err) });
  }
}

// 5. Fallback native folder picker dialog via ExtendScript (when cep.fs.showOpenDialogEx is unavailable)
function A3DR_selectFolderDialog(promptText, initialPath) {
  try {
    var picked = null;
    if (initialPath) {
      var startFolder = new Folder(initialPath);
      if (startFolder.exists) {
        picked = startFolder.selectDlg(promptText || "Select Save Folder");
      }
    }
    if (!picked) {
      picked = Folder.selectDialog(promptText || "Select Save Folder");
    }
    if (!picked) {
      return A3DR_toJSON({ ok: false, cancelled: true });
    }
    return A3DR_toJSON({ ok: true, path: picked.fsName });
  } catch (err) {
    return A3DR_toJSON({ ok: false, error: String(err) });
  }
}
