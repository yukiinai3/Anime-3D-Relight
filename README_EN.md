<div align="center">

# Anime 3D Relight Studio

[简体中文](README.md) | **English** | [Changelog](CHANGELOG.md)

GPU-Accelerated 3D Anime Relighting for Adobe After Effects 2021–2026+ — Native DirectX 11 SmartFX `.aex` + 1-Click CEP Helper + Universal Agent MCP / CLI

[![Release](https://img.shields.io/github/v/release/yukiinai3/Anime-3D-Relight?label=Download%20Release&color=blue)](https://github.com/yukiinai3/Anime-3D-Relight/releases)
[![License: PolyForm Noncommercial](https://img.shields.io/badge/License-Non--Commercial%20Only-orange.svg)](LICENSE)

<br /><br />

<img src="docs/preview_ae_relight.jpg" alt="Anime 3D Relight After Effects Live Preview" width="100%" />

</div>

---

## Key Features

- **Native DirectX 11 GPU SmartFX Plugin (`Anime3DRelight.aex`)**:
  - Compatible with **Adobe After Effects 2021 – 2026+** (Windows x64), supporting 8 / 16 / 32-bit float color depth and Multi-Frame Rendering (MFR).
  - **Zero Extra Depth Layers**: Reads 16-bit binary `.a3d` depth caches directly into GPU `R16_UNORM` textures (65,536 depth levels) without cluttering your Project Bin or Timeline. Includes per-layer cache memory so clicking AE's **Reset** button never loses AI depth.
  - **3-Stage Silhouette Anti-Aliasing**: Native 1px RGB-guided depth upsampling + 4-tap anti-aliased silhouette rim + 1px edge feathering to eliminate jagged stair-stepping on lit anime outlines.
  - **5 Live Diagnostic Views**: `Final` / `Light Pass` / `Depth` / `Normal` / `3D Mesh`.
  - **Up to 3 Independent 3D Lights (Dynamic `+ Add Light`, Zero Extra VRAM)**: Shows only **Light 1 (Key)** plus a clean **`+ Add Light`** button by default; click `+` to dynamically reveal **Light 2 (Fill)** and **Light 3 (Rim)** (each with **`- Remove Light`**) via a linear HDR additive GPU pass (zero overhead when off, 100% compatible with v1.0 `.aep` projects). Also reads up to **3 active native AE 3D Lights** (click **`💡 Link AE 3D Light`** repeatedly in CEP to add Lights 1–3 automatically).
  - **360° Anime Backlight Silhouette Rim & Adjustable Sharpness**: Moving any light behind the character (`-Z`) triggers an anti-aliased 360° silhouette rim across hair strands, shoulders, and dark clothes, tunable via **`Advanced → Rim Sharpness`** from `0%` (soft cinematic glow) to `100%` (razor-crisp 1.2px cel-anime hairline).
  - **Transparent Background Output (Halo-Free Straight Unmult)**: Enabling **`Look → Transparent BG`** removes the dark ambient fill and outputs lit areas, rim light, 3D text projection, source orbs, and Optical Glow using AE-native Straight Unmult Alpha (zero black/grey fringe even in Normal blend mode over bright backgrounds; supports Final, Light Pass, and 3D Mesh views).
  - **4 Lighting & Projection Modes**: Light 1 supports `Point` / `Spot` / `Stripe Sweep` / `Layer Projection` (projects any AE Text or Image layer onto the 3D character surface); Light 2 & 3 provide streamlined `Point` / `Spot` controls with full keyframing.
  - **Real-Time Speed**: ~**166 FPS at 1080p** (RTX 4060 Laptop) with DXBC disk shader caching and live `.hlsl` hot-reloading.
- **Bilingual UI (Simplified Chinese & English)**:
  - Both `.aex` Effect Controls and the CEP panel support **English & Simplified Chinese**. Auto-detects system locale, switchable anytime via the **`EN / 中文`** toggle in the CEP panel, and `.aep` projects stay 100% cross-compatible between languages.
- **Minimalist 1-Click CEP Helper & Custom Cache Folder**:
  - Select any **Video, Image, or Precomp** layer and click once to run local DirectML GPU AI depth (`Depth Anything V2 Small` + `Video-Depth-Anything-Small T=32` + bidirectional optical-flow anti-flicker) and auto-mount `.aex`.
  - **First-run folder picker modal** lets you choose where `.a3d` depth caches and baked precomp assets are saved (full Unicode path support), with quick **Change** and **Open** buttons right inside the panel.
- **Universal Agent Integration**: Built-in stdio JSON-RPC 2.0 **MCP Server**, **Agent Skill**, and **Headless CLI**.

---

## Quick Install (Recommended: Offline All-in-One ZIP)

Download the latest `Anime3DRelight_Win64_AE2021-2026.zip` from **[Releases](https://github.com/yukiinai3/Anime-3D-Relight/releases)** (fully self-contained offline package with Node.js, FFmpeg, DirectML runtime, and AI models — **no Python, Node.js, or internet downloads required**):

1. Extract the ZIP archive to any folder;
2. Double-click **`一键安装.bat`** (accept the UAC admin prompt) and select **`[2] English Version`** (or `[1]` for Simplified Chinese);
3. Restart After Effects once installation completes (you can delete the extracted folder afterwards);
4. In After Effects, select any **Video, Image, or Precomp** layer → open **`Window → Extensions → Anime 3D Relight`** → pick a preset and click **`✨ Bake 3D Layer & Apply to AE`** → confirm your cache save folder on first run, then relight and keyframe live in **Effect Controls**!

---

## Effect Controls Reference

| Group / Parameter | Description |
| :--- | :--- |
| **View** | Switch between `Final`, `Light Pass`, `Depth`, `Normal`, and `3D Mesh` |
| **Mode** | Switch between `Point`, `Spot`, `Stripe Sweep`, and `Layer Projection` |
| **Depth Layer / Projection Layer** | Optional external depth layer; pick any AE text/image layer for 3D projection |
| **Use AE 3D Lights** | Reads up to **3 active** native After Effects 3D Light layers in the active comp (Point / Spot, skips Ambient) |
| **Light 1 (Key)** | Independent `Enable`, `Position (3D)`, `Color`, `Intensity`, `Falloff`, `Angle / Scale` (`+Z` front, `-Z` behind character for 360° rim light) |
| **Light 2 (Fill) / Light 3 (Rim)** *(via **`+ Add Light`**)* | Dynamically added multi-light controls: `Enable`, `Point / Spot`, `Position (3D)`, `Color`, `Intensity`, `Falloff`, `Cone Angle`, and **`- Remove Light`** (Light 3 defaults to `-Z` behind character) |
| **Look**: `3D Depth`, `Shadow`, `Ambient`, `Glow`, **`Transparent BG`** | Core 3D relief extrusion (`3D Depth` defaults to `125%`), raymarched self-shadowing, ambient fill, Optical Glow, and halo-free Straight Unmult transparent output |
| **Advanced** *(collapsed by default)* | `Depth Smooth`, `Light Blur`, `Shadow Softness`, `Contrast`, `Color Tint`, `Rim Light`, **`Rim Sharpness (0–100%)`**, `Stripe Density`, `Pattern Angle`, `Source Orb`, `Mesh Yaw`, `Mesh Pitch`, `Depth Cache ID` |

---

## Building from Source (Developers)

### Prerequisites
- Windows 10 / 11 (x64)
- [Node.js 20+](https://nodejs.org/) + `npm install`
- [FFmpeg](https://ffmpeg.org/) in `PATH`
- To compile the native `.aex` plugin:
  - [Adobe After Effects SDK](https://developer.adobe.com/after-effects/) (AE 2021 SDK recommended for AE 2021–2026+ compatibility; **not bundled in this repository**)
  - [LLVM-MinGW (UCRT x86_64)](https://github.com/mstorsjo/llvm-mingw)

### Development Commands

```powershell
# Compile the native DX11 .aex plugin
powershell -ExecutionPolicy Bypass -File ae-plugin/build_aex.ps1

# Sync CEP extension to your local Adobe CEP folder
npm run sync-ae

# Start the local DirectML GPU AI depth & Web Studio server (http://127.0.0.1:3737)
npm start

# Build the portable Win64 offline distribution ZIP
npm run package
```

### Universal Agent / MCP / CLI
- **MCP Server**: See [mcp/mcp-config.example.json](mcp/mcp-config.example.json) (`list_presets`, `get_studio_status`, `relight_image`, `relight_video`, `extract_depth`).
- **Agent Skill**: [mcp/skill/anime-3d-relight/SKILL.md](mcp/skill/anime-3d-relight/SKILL.md).
- **Headless CLI**:
  ```bash
  node bin/relight-cli.mjs image --in input.png --out out.png --preset lighting --color "#88ccff" --view final
  node bin/relight-cli.mjs video --in clip.mp4 --out out.mp4 --preset text_projection --text "AURA" --animate
  ```

---

## Project Layout

| Path | Purpose |
| :--- | :--- |
| `ae-plugin/Anime3DRelight.hlsl` | DirectX 11 HLSL 3D shadow raymarching, silhouette AA & Optical Glow shader (hot-reloadable) |
| `ae-plugin/Anime3DRelight.cpp` | AE SmartFX entry, bilingual Effect Controls, `.a3d` 16-bit cache reader, AE 3D light reader |
| `ae-plugin/D3D11Relighter.cpp` | Multi-pass DX11 GPU renderer with DXBC disk cache |
| `ae-cep/com.animerelight.studio/` | Minimalist bilingual CEP panel, first-run folder modal & ExtendScript (`jsx/host.jsx`) bridge |
| `lib/depthEngine.mjs` & `lib/vdaEngine.mjs` | DirectML GPU single-image & temporal video AI depth engines |
| `lib/flowEngine.mjs` & `lib/videoEngine.mjs` | Bidirectional optical-flow anti-flicker stabilization & FFmpeg I/O |
| `scripts/build_release.ps1` | Win64 portable offline release packager |

---

## License & Third-Party Acknowledgements

- Original source code and plugin builds in this repository are licensed under the **[PolyForm Noncommercial License 1.0.0](LICENSE)** (**Non-Commercial Use Only**):
  - ✅ **Permitted**: Personal study, research, non-profit AMV / fan edits, and non-commercial modification/redistribution with attribution and license notice preserved.
  - ❌ **Prohibited**: Any commercial use without prior written permission from the author (`yukiinai3`), including reselling the plugin or offline bundle, bundling into paid packs/courses, or commercial/client production.
- This project relies on and gratefully acknowledges **Depth Anything V2**, **Video-Depth-Anything**, **ONNX Runtime (DirectML)**, **Sharp**, **Node.js**, and **FFmpeg**. Full author credits, upstream repository links, and license details (Apache-2.0 / MIT / LGPL-3.0 / GPL-3.0) are documented in **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**.
