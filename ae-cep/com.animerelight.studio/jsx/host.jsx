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

    // Language-independent 1-based property indices (works identically in Chinese & English UI!)
    // 1=View, 2=Mode, 3=DepthLayer, 4=ProjLayer, 5=UseAELights, 7=Pos3D, 8=Color, 9=Intensity, 10=Falloff, 11=AngleScale
    // 14=3DDepth, 15=Shadow, 16=Ambient, 17=Glow, 20=DepthSmooth, 21=LightBlur, 22=ShadowSoft, 23=Contrast, 24=ColorTint
    // 25=RimLight, 26=StripeDensity, 27=PatternAngle, 28=SourceOrb, 31=DepthCacheID
    fx.property(31).setValue(depthCacheId);

    if (presetMode === "text_projection") {
      fx.property(2).setValue(4);
      fx.property(8).setValue([0.463, 0.769, 1.0, 1.0]);
      fx.property(9).setValue(265);
      fx.property(10).setValue(140);
      fx.property(11).setValue(54);
      fx.property(27).setValue(0);
      fx.property(14).setValue(65);
      fx.property(15).setValue(88);
      fx.property(16).setValue(9);
      fx.property(17).setValue(110);
      fx.property(20).setValue(75);
      fx.property(21).setValue(35);
      fx.property(22).setValue(32);
      fx.property(23).setValue(118);
      fx.property(24).setValue(74);
      fx.property(28).setValue(0);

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
      fx.property(4).setValue(projLayer.index);
    } else if (presetMode === "stripe_sweep") {
      fx.property(2).setValue(3);
      fx.property(8).setValue([0.85, 0.925, 1.0, 1.0]);
      fx.property(9).setValue(230);
      fx.property(10).setValue(160);
      fx.property(11).setValue(48);
      fx.property(27).setValue(-28);
      fx.property(14).setValue(68);
      fx.property(15).setValue(90);
      fx.property(16).setValue(12);
      fx.property(17).setValue(75);
      fx.property(20).setValue(80);
      fx.property(21).setValue(48);
      fx.property(22).setValue(38);
      fx.property(23).setValue(128);
      fx.property(24).setValue(42);
      fx.property(28).setValue(0);
    } else {
      // Exact 1:1 Web Studio "1. 灯光打光" preset!
      fx.property(2).setValue(1);
      fx.property(8).setValue([0.533, 0.80, 1.0, 1.0]);
      fx.property(9).setValue(255);
      fx.property(10).setValue(360);
      fx.property(11).setValue(52);
      fx.property(14).setValue(58);
      fx.property(15).setValue(92);
      fx.property(16).setValue(8);
      fx.property(17).setValue(105);
      fx.property(20).setValue(78);
      fx.property(21).setValue(52);
      fx.property(22).setValue(38);
      fx.property(23).setValue(132);
      fx.property(24).setValue(68);
      fx.property(25).setValue(35);
      fx.property(28).setValue(1);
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

// 4. Create & link a native AE 3D Point Light ("Anime3D_Light") to Anime 3D Relight
function A3DR_linkAE3DLight() {
  app.beginUndoGroup("Link AE 3D Light");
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

    // Find or create Anime3D_Light
    var light = null;
    for (var m = 1; m <= comp.numLayers; m++) {
      if (comp.layer(m) instanceof LightLayer && comp.layer(m).name === "Anime3D_Light") {
        light = comp.layer(m);
        break;
      }
    }
    if (!light) {
      light = comp.layers.addLight("Anime3D_Light", [comp.width * 0.36, comp.height * 0.38]);
      light.lightType = LightType.POINT;
      light.transform.position.setValue([comp.width * 0.36, comp.height * 0.38, -comp.height * 0.36]);
      var opts = light.property("ADBE Light Options Group");
      opts.property("ADBE Light Color").setValue([0.533, 0.80, 1.0]);
      opts.property("ADBE Light Intensity").setValue(100);
    }

    if (targetFx) {
      targetFx.property(5).setValue(1); // 5 = Use AE 3D Lights (language-independent!)
    }

    for (var s = 1; s <= comp.numLayers; s++) comp.layer(s).selected = false;
    light.selected = true;

    app.endUndoGroup();
    return A3DR_toJSON({ ok: true, lightName: light.name, linked: Boolean(targetFx) });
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
