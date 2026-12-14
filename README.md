# Anime 3D Relight Studio

> **GPU 加速动漫 3D 打光插件（Adobe After Effects 2021–2026+ 原生 DX11 `.aex` + 极简一键 CEP 面板 + 通用 Agent MCP / CLI）**
>
> **GPU-Accelerated 3D Anime Relighting for Adobe After Effects 2021–2026+ (Native DirectX 11 SmartFX `.aex` + 1-Click CEP Helper + Universal Agent MCP / CLI)**

---

## 核心特性 / Key Features

- **原生 DirectX 11 GPU SmartFX 插件 (`Anime3DRelight.aex`)**：
  - 兼容 **After Effects 2021 – 2026+**（Win64），原生支持 8 / 16 / 32-bit 浮点色深与 MFR 多帧渲染。
  - **零杂乱深度图层**：内置 16-bit 二进制 `.a3d` 深度缓存直读（65,536 级精度），**不会**往 AE 项目窗口或时间轴导入任何深度素材层；且内置图层缓存记忆，点击 AE `重置 (Reset)` 也不会丢失 AI 深度。
  - **3 层轮廓抗锯齿管线**：原生 1px RGB 引导深度上采样 + 4-tap 抗锯齿边缘逆光 + 1px 轮廓羽化，彻底消除动漫受光轮廓阶梯锯齿。
  - **5 种实时诊断视图**：`最终画面 / 光照通道 / 深度图 / 法线图 / 3D 曲面网格`（`Final / Light Pass / Depth / Normal / 3D Mesh`）。
  - **4 种打光与投影模式**：`点光源 / 聚光灯 / 条纹光影 / 图层 3D 投影`（直接投射任意 AE 文字层或图片层到人物 3D 曲面上），支持联动 **AE 原生 3D 灯光** 与任意参数 K 关键帧。
  - **1080p 实测约 166 FPS（RTX 4060 Laptop）**，带 DXBC 磁盘着色器缓存与 `.hlsl` 热重载。
- **中英双语界面（默认简体中文 + 保留纯英文版）**：
  - `.aex` 效果控件与 CEP 面板均完整支持 **简体中文 / English**；中文 Windows 自动显示简体中文，可在 CEP 面板右上角 **`EN / 中文`** 一键切换，且中英文工程 `.aep` 100% 互通。
- **极简一键 CEP 扩展 + 防闪烁 AI 视频深度**：
  - 选中任意 **视频 / 图片 / 预合成** 图层，一键完成本地 DirectML GPU AI 深度推理（`Depth Anything V2 Small` + `Video-Depth-Anything-Small T=32` + 双向光流防闪烁）并自动挂载原生 `.aex`。
- **通用 Agent 封装**：内置标准 stdio JSON-RPC 2.0 **MCP Server**、**Agent Skill** 与 **Headless CLI**。

---

## 快速安装（推荐：直接下载 GitHub Releases 离线包）

前往本仓库右侧 **[Releases](../../releases)** 下载 `Anime3DRelight_Win64_AE2021-2026.zip`（全离线整合包，内置 Node.js、FFmpeg、DirectML 运行时与 AI 模型，**无需安装任何环境、无需联网下载模型**）：

1. 将 `Anime3DRelight_Win64_AE2021-2026.zip` 完整解压到任意目录；
2. 双击运行 **`一键安装.bat`**（管理员授权点“是”），按提示选择语言（`[1] 简体中文版` / `[2] English Version`）；
3. 安装完成后重启 After Effects（解压目录之后可删除）；
4. 在 AE 中选中任意 **视频 / 图片 / 预合成** 图层 → 打开 **`窗口 (Window) → 扩展 (Extensions) → Anime 3D Relight`** → 选择预设并点击 **「一键生成 3D 图层并应用」** → 直接在 **效果控件 (Effect Controls)** 中实时拖动光源与 K 帧！

> **Quick Install (English)**: Download `Anime3DRelight_Win64_AE2021-2026.zip` from **[Releases](../../releases)**, extract it, double-click `一键安装.bat`, choose `[2] English Version`, and restart After Effects. You can also toggle **`EN / 中文`** anytime at the top-right of the CEP panel.

---

## 效果控件速览 / Effect Controls Overview

| 中文界面 (CN) | English UI (EN) | 说明 / Description |
| :--- | :--- | :--- |
| 输出视图 | View | 最终画面 / 光照通道 / 深度图 / 法线图 / 3D 曲面网格 |
| 打光模式 | Mode | 点光源 / 聚光灯 / 条纹光影 / 图层 3D 投影 |
| 深度图层 / 投影图层 | Depth Layer / Projection Layer | 可选外部深度层；文字/图案 3D 投影直接选任意 AE 图层 |
| 联动 AE 3D 灯光 | Use AE 3D Lights | 直接绑定合成内的 AE 原生 3D 灯光层 |
| 光源：3D 位置 / 颜色 / 亮度 / 衰减范围 | Light: Position (3D) / Color / Intensity / Falloff | 实时拖动光源与 K 关键帧，`+Z` 朝向镜头、`-Z` 移至人物后方 |
| 画面与辉光：3D 立体厚度 / 阴影强度 / 暗部留白 / 光学辉光 | Look: 3D Depth / Shadow / Ambient / Glow | 核心电影级打光与光学辉光控制 |
| 高级（默认折叠） | Advanced (collapsed by default) | 深度平滑、光影柔化、阴影柔化、明暗对比、色调染色、边缘逆光、条纹密度、图案角度、发光核心、3D 网格视角、深度缓存 ID |

---

## 从源码编译 / Building from Source

### 1. 环境准备 / Prerequisites
- Windows 10 / 11 (x64)
- [Node.js 20+](https://nodejs.org/) & `npm install`
- [FFmpeg](https://ffmpeg.org/) in `PATH`
- 编译原生 `.aex` 需要：
  - [Adobe After Effects SDK](https://developer.adobe.com/after-effects/)（推荐 AE 2021 SDK 以实现 AE 2021–2026+ 全版本兼容；**本仓库不包含 Adobe SDK 文件**）
  - [LLVM-MinGW (UCRT x86_64)](https://github.com/mstorsjo/llvm-mingw)

### 2. 常用开发命令 / Development Commands

```powershell
# 编译原生 DX11 .aex 插件（可传 -AeSdkDir 与 -AePluginsDir 指定路径）
powershell -ExecutionPolicy Bypass -File ae-plugin/build_aex.ps1

# 同步 CEP 扩展到当前用户目录
npm run sync-ae

# 启动本地 DirectML GPU AI 深度与 Web Studio 服务 (http://127.0.0.1:3737)
npm start

# 打包 Win64 全离线分发包 -> dist/Anime3DRelight_Win64_AE2021-2026.zip
npm run package
```

### 3. 通用 Agent / MCP / CLI 调用

- **MCP Server**：参见 [mcp/mcp-config.example.json](mcp/mcp-config.example.json)，暴露 `list_presets`、`get_studio_status`、`relight_image`、`relight_video`、`extract_depth`。
- **Agent Skill**：[mcp/skill/anime-3d-relight/SKILL.md](mcp/skill/anime-3d-relight/SKILL.md)。
- **Headless CLI**：
  ```bash
  node bin/relight-cli.mjs image --in input.png --out out.png --preset lighting --color "#88ccff" --view final
  node bin/relight-cli.mjs video --in clip.mp4 --out out.mp4 --preset text_projection --text "AURA" --animate
  ```

---

## 目录结构 / Project Layout

| 路径 / Path | 作用 / Purpose |
| :--- | :--- |
| `ae-plugin/Anime3DRelight.hlsl` | DirectX 11 HLSL 3D 阴影步进、抗锯齿与光学辉光着色器（支持热重载） |
| `ae-plugin/Anime3DRelight.cpp` | AE SmartFX 入口、中英双语效果控件、`.a3d` 16-bit 缓存直读、AE 3D 灯光读取 |
| `ae-plugin/D3D11Relighter.cpp` | DX11 多通道 GPU 渲染器与 DXBC 磁盘缓存 |
| `ae-cep/com.animerelight.studio/` | 极简双语 CEP 扩展面板与 ExtendScript (`jsx/host.jsx`) 桥接 |
| `lib/depthEngine.mjs` & `lib/vdaEngine.mjs` | DirectML GPU 单图与时序视频 AI 深度引擎 |
| `lib/flowEngine.mjs` & `lib/videoEngine.mjs` | 双向光流防闪烁稳像与 FFmpeg 视频编解码 |
| `scripts/build_release.ps1` | Win64 便携离线安装包构建脚本 |

---

## 开源协议与第三方致谢 / License & Third-Party Notices

- 本项目原创源代码基于 **[MIT License](LICENSE)** 开源。
- 本项目使用了 **Depth Anything V2**、**Video-Depth-Anything**、**ONNX Runtime (DirectML)**、**Sharp**、**Node.js**、**FFmpeg** 等优秀开源项目与模型，完整的原作者署名、上游链接与对应开源协议（Apache-2.0 / MIT / LGPL-3.0 / GPL-3.0）请见 **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**。
