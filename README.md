<div align="center">

# Anime 3D Relight Studio

**简体中文** | [English](README_EN.md) | [更新日志 (Changelog)](CHANGELOG.md)

GPU 加速的动漫 3D 打光插件 — Adobe After Effects 2021–2026+ 原生 DirectX 11 `.aex` + 极简一键 CEP 面板 + 通用 Agent MCP / CLI

[![Release](https://img.shields.io/github/v/release/yukiinai3/Anime-3D-Relight?label=Download%20Release&color=blue)](https://github.com/yukiinai3/Anime-3D-Relight/releases)
[![License: PolyForm Noncommercial](https://img.shields.io/badge/License-Non--Commercial%20Only-orange.svg)](LICENSE)

<br /><br />

<img src="docs/preview_ae_relight.jpg" alt="Anime 3D Relight After Effects 实机效果预览" width="100%" />

</div>

---

## 核心特性

- **原生 DirectX 11 GPU SmartFX 插件 (`Anime3DRelight.aex`)**：
  - 兼容 **After Effects 2021 – 2026+**（Windows 64 位），原生支持 8 / 16 / 32-bit 浮点色深与 MFR 多帧渲染。
  - **零杂乱深度图层**：内置 16-bit 二进制 `.a3d` 深度缓存直读（65,536 级精度），**不会**往 AE 项目窗口或时间轴导入任何额外深度素材层；且内置图层缓存记忆，点击 AE **重置 (Reset)** 也不会丢失 AI 深度。
  - **3 层受光轮廓抗锯齿**：原生 1px RGB 引导深度上采样 + 4-tap 抗锯齿边缘逆光 + 1px 轮廓羽化，彻底消除动漫受光边缘阶梯锯齿。
  - **5 种实时诊断视图**：`最终画面` / `光照通道` / `深度图` / `法线图` / `3D 曲面网格`。
  - **原生三点多灯布光（至多 3 盏独立 3D 灯光 + 动态加号添加）**：默认只展示 **光源 1 (主光)** 与 **`+ 添加灯光`** 按钮保持面板清爽，按需点 `+` 动态展开 **光源 2 (补光)** 与 **光源 3 (轮廓光)**（支持 `- 移除此灯`），采用零额外显存的线性 HDR 加性混合管线，各自独立控制开关、位置、颜色、亮度、衰减与阴影，单灯零性能开销；同时支持联动最多 **3 盏 AE 原生 3D 灯光**（在 CEP 面板连点「💡 联动 AE 3D 灯光」依次创建）。
  - **360° 动漫逆光轮廓光 & 可调锐利度**：将任意灯光拉至人物背后（`-Z`）自动触发 360° 抗锯齿发丝/肩颈外轮廓描边（不压暗深色头发），并通过「高级 → **轮廓锐利度**」自由调节 0% 电影柔光晕到 100% 刀锋级 1.2px 日漫赛璐璐描边。
  - **透明背景直出（Straight Unmult 无黑边）**：勾选「画面与辉光 → **透明背景**」自动移除暗部黑底，采用适配 AE 直通 Alpha 的标准 Knoll Unmult 算法输出受光区、轮廓光、投影文字、发光球与光学辉光，正常混合模式直接叠在亮底或原图层上零灰边/黑边，支持导出透明通道（同时适配最终画面 / 光照通道 / 3D 网格视图）。
  - **4 种打光与投影模式**：主光支持 `点光源` / `聚光灯` / `条纹光影` / `图层 3D 投影`（可将任意 AE 文字层或图片层实时 3D 投射到人物曲面上），补光/轮廓光精简支持 `点光源` / `聚光灯`，全部参数均可 K 关键帧。
  - **高性能渲染**：1080p 实测约 **166 FPS**（RTX 4060 Laptop），内置 DXBC 磁盘着色器缓存与 `.hlsl` 热重载。
- **中英双语界面（默认简体中文，保留纯英文版）**：
  - `.aex` 效果控件与 CEP 面板均完整支持 **简体中文 / English**；中文 Windows 自动显示简体中文，也可在 CEP 面板右上角 **`EN / 中文`** 一键切换；中英文工程 `.aep` 100% 互通。
- **极简一键 CEP 助手 + 自定义缓存目录**：
  - 选中任意 **视频 / 图片 / 预合成** 图层，一键完成本地 DirectML GPU AI 深度推理（`Depth Anything V2 Small` + `Video-Depth-Anything-Small T=32` + 双向光流防闪烁）并自动挂载 `.aex`。
  - **首次生成弹窗引导选择保存位置**，支持中文路径，且可在扩展面板中随时 **更改** 或 **一键打开** 缓存目录。
- **通用 Agent 封装**：内置标准 stdio JSON-RPC 2.0 **MCP Server**、**Agent Skill** 与 **Headless CLI**。

---

## 快速安装（推荐：直接下载离线整合包）

前往 **[Releases 页面](https://github.com/yukiinai3/Anime-3D-Relight/releases)** 下载最新版的 `Anime3DRelight_Win64_AE2021-2026.zip`（全离线整合包，内置 Node.js、FFmpeg、DirectML 运行时与 AI 模型，**无需安装任何环境、无需联网下载模型**）：

1. 将压缩包完整解压到任意文件夹；
2. 双击运行 **`一键安装.bat`**（弹出管理员授权点“是”），按提示选择界面语言（`[1] 简体中文版` / `[2] English Version`）；
3. 安装完成后重启 After Effects（解压文件夹之后可直接删除）；
4. 在 AE 中选中任意 **视频 / 图片 / 预合成** 图层 → 打开 **`窗口 → 扩展 → Anime 3D Relight`** → 选择预设并点击 **「✨ 一键烘焙 3D 图层并导入 AE」** → 首次生成选择好缓存保存目录后，即可直接在 **效果控件** 中实时调光、取色与 K 帧！

---

## 效果控件说明

| 参数分组 / 控件名 | 功能说明 |
| :--- | :--- |
| **输出视图** | 切换 `最终画面` / `光照通道` / `深度图` / `法线图` / `3D 曲面网格` |
| **打光模式** | 切换 `点光源` / `聚光灯` / `条纹光影` / `图层 3D 投影` |
| **深度图层 / 投影图层** | 可选外部自定义深度层；3D 文字/图案投影可直接选择任意 AE 图层 |
| **联动 AE 3D 灯光** | 开启后自动读取合成内最多 **3 盏** 激活的 AE 原生 3D 灯光（点光 / 聚光灯，自动忽略环境光） |
| **光源 1 (主光)** | 独立开关、3D 位置、颜色、亮度、衰减范围、角度/缩放（支持 4 种模式；`+Z` 朝向镜头，`-Z` 移至人物后方产生 360° 逆光轮廓） |
| **光源 2 (补光) / 光源 3 (轮廓光)**（点击 **`+ 添加灯光`** 展开） | 按需动态添加的精简多灯扩展：独立开关、点光源/聚光灯切换、3D 位置、颜色、亮度、衰减范围、聚光角度与 **`- 移除此灯`**（光源 3 默认位于人物后方 `-Z`） |
| **画面与辉光**：3D 立体厚度 / 阴影强度 / 暗部留白 / 光学辉光 / **透明背景** | 核心立体感（3D 立体厚度默认 `125%`）、自阴影遮挡、电影级 Optical Glow 与 Straight Unmult 透明背景直出 |
| **高级**（默认折叠） | 深度平滑、光影柔化、阴影柔化、明暗对比、色调染色、边缘逆光、**轮廓锐利度 (0~100%)**、条纹密度、图案角度、发光核心、3D 网格视角、深度缓存 ID |

---

## 从源码编译（开发者）

### 环境要求
- Windows 10 / 11 (x64)
- [Node.js 20+](https://nodejs.org/) 并执行 `npm install`
- 已配置到 `PATH` 的 [FFmpeg](https://ffmpeg.org/)
- 编译原生 `.aex` 需自行准备：
  - [Adobe After Effects SDK](https://developer.adobe.com/after-effects/)（推荐 AE 2021 SDK 以兼容 AE 2021–2026+；**本仓库不包含 Adobe SDK**）
  - [LLVM-MinGW (UCRT x86_64)](https://github.com/mstorsjo/llvm-mingw)

### 常用命令

```powershell
# 编译原生 DX11 .aex 插件
powershell -ExecutionPolicy Bypass -File ae-plugin/build_aex.ps1

# 同步 CEP 扩展到当前用户目录
npm run sync-ae

# 启动本地 DirectML GPU AI 深度与 Web Studio 服务 (http://127.0.0.1:3737)
npm start

# 重新打包 Win64 全离线分发压缩包
npm run package
```

### Agent / MCP / CLI 调用
- **MCP Server**：参见 [mcp/mcp-config.example.json](mcp/mcp-config.example.json)，提供 `list_presets`、`get_studio_status`、`relight_image`、`relight_video`、`extract_depth`。
- **Agent Skill**：[mcp/skill/anime-3d-relight/SKILL.md](mcp/skill/anime-3d-relight/SKILL.md)。
- **命令行 CLI**：
  ```bash
  node bin/relight-cli.mjs image --in input.png --out out.png --preset lighting --color "#88ccff" --view final
  node bin/relight-cli.mjs video --in clip.mp4 --out out.mp4 --preset text_projection --text "AURA" --animate
  ```

---

## 目录结构

| 路径 | 作用 |
| :--- | :--- |
| `ae-plugin/Anime3DRelight.hlsl` | DirectX 11 HLSL 3D 阴影步进、轮廓抗锯齿与光学辉光着色器（支持热重载） |
| `ae-plugin/Anime3DRelight.cpp` | AE SmartFX 入口、中英双语控件、`.a3d` 16-bit 缓存直读、AE 3D 灯光联动 |
| `ae-plugin/D3D11Relighter.cpp` | DX11 多通道 GPU 渲染器与 DXBC 磁盘缓存 |
| `ae-cep/com.animerelight.studio/` | 极简双语 CEP 扩展面板、首次保存路径弹窗与 ExtendScript (`jsx/host.jsx`) 桥接 |
| `lib/depthEngine.mjs` & `lib/vdaEngine.mjs` | DirectML GPU 单图与时序视频 AI 深度推理引擎 |
| `lib/flowEngine.mjs` & `lib/videoEngine.mjs` | 双向光流防闪烁稳像与 FFmpeg 视频处理 |
| `scripts/build_release.ps1` | Win64 便携离线安装包构建脚本 |

---

## 开源协议与第三方致谢

- 本项目原创源代码与插件采用 **[PolyForm Noncommercial License 1.0.0](LICENSE)**（**仅限非商业用途**）：
  - ✅ **允许**：个人学习、研究、非盈利 AMV / MAD / 二创制作，以及保留原作者署名与本协议的非商用修改与分享。
  - ❌ **禁止**：未经作者（`yukiinai3`）书面授权，**严禁用于任何商业用途**（包括但不限于倒卖插件/整合包、打包进付费课程或付费资源合集、商业接单与企业盈利项目等）。
- 本项目使用并致谢 **Depth Anything V2**、**Video-Depth-Anything**、**ONNX Runtime (DirectML)**、**Sharp**、**Node.js**、**FFmpeg** 等优秀开源项目与深度学习模型。完整的原作者署名、上游仓库链接与对应开源协议（Apache-2.0 / MIT / LGPL-3.0 / GPL-3.0）请参见 **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**。
