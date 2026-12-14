---
name: anime-3d-relight
description: "GPU-accelerated 3D anime relighting studio (Depth Anything V2 + Video-Depth-Anything T=32 + NeuFlow v2 optical-flow anti-jitter + WebGL2 3D shadow raymarching, Gobo text projection, and Optical Glow). Use when the user asks to relight an anime image or video in 3D, extract anime depth/normal/light passes, project 3D glowing text onto an anime face, or apply dramatic AMV lighting."
---

# Anime 3D Relight Studio

Programmatically relight 2D anime images and video clips in 3D with real raymarched self-shadows, 3D curved text projection, venetian stripe sweeps, and HDR Dual Kawase Optical Glow — powered by local DirectML GPU inference.

## Project Root

`d:/Gemini workplace/anime-relight-demo`

## Invocation Modes

### Mode 1: MCP Server (Preferred when `anime-3d-relight` MCP is connected)

Register `d:/Gemini workplace/anime-relight-demo/mcp/server.mjs` as a stdio MCP server (see `mcp/mcp-config.example.json`).

Available MCP tools:
- `list_presets` — Return curated presets (`lighting`, `text_projection`, `stripe_sweep`) and GPU health.
- `get_studio_status` — Auto-start/verify the local GPU server (`http://127.0.0.1:3737`).
- `relight_image` — Relight an anime image (or built-in preset) and write a PNG (`viewMode`: `final` | `lightpass` | `depth` | `normal` | `mesh3d`).
- `relight_video` — Relight an anime video with `Video-Depth-Anything-Small (T=32)` + `NeuFlow v2` bidirectional optical-flow stabilization and export H.264 MP4 (preserving original audio).
- `extract_depth` — Export `depth`, `normal`, or `lightpass` for an image (`.png`) or video (`.mp4`).

### Mode 2: Headless CLI (Works from ANY agent with shell access, zero MCP config needed)

```bash
# 1. Check GPU backend status & presets
node "d:/Gemini workplace/anime-relight-demo/bin/relight-cli.mjs" status
node "d:/Gemini workplace/anime-relight-demo/bin/relight-cli.mjs" presets

# 2. Relight an anime image
node "d:/Gemini workplace/anime-relight-demo/bin/relight-cli.mjs" image \
  --in "D:/shots/frame.png" \
  --out "D:/shots/frame_relit.png" \
  --preset lighting \
  --view final \
  --color "#88ccff" \
  --x 0.45 --y 0.62 --z 0.36

# 3. Relight an anime video with 3D Gobo Text Projection + auto sweep + anti-jitter
node "d:/Gemini workplace/anime-relight-demo/bin/relight-cli.mjs" video \
  --in "D:/shots/clip.mp4" \
  --out "D:/shots/clip_relit.mp4" \
  --preset text_projection \
  --text "LOVE ME" \
  --animate

# 4. Export ONLY the 3D Light Pass / Depth Map / Normal Map
node "d:/Gemini workplace/anime-relight-demo/bin/relight-cli.mjs" image \
  --in "D:/shots/frame.png" \
  --out "D:/shots/frame_lightpass.png" \
  --view lightpass
```

## Presets (`config/presets.json`)

1. `lighting` — Dramatic 3D point light + raymarched finger/nose self-shadows + Optical Glow.
2. `text_projection` — 3D Gobo text projection (`goboText`) curving across the character's facial relief.
3. `stripe_sweep` — 3D Venetian blind stripe shafts bending across jawline/cheeks.

## Easy Modification Guide

All three surfaces (Web Studio, After Effects 2026 CEP Extension, and MCP/CLI Agent API) share a single source of truth:
- **Presets & defaults**: edit `config/presets.json`
- **3D lighting / shadow / glow shader**: edit `public/glEngine.js`
- **AI depth / VDA / optical flow**: edit `lib/depthEngine.mjs`, `lib/vdaEngine.mjs`, `lib/flowEngine.mjs`
- **AE CEP Panel**: edit `ae-cep/com.animerelight.studio/` and click `↺` inside AE to hot-reload without restarting AE.
