# 更新日志 / Changelog

---

## v1.1.2 (2026-12-31)

### 简体中文

#### 🐛 重要修复
- **彻底修复 AE 26.2+ 时间轴与下拉菜单文字空白 / 乱码问题（如 `投影图层` 显示为 `ͶӰͼ`）**：
  - 运行时自动检测当前 `AfterFX.exe` 宿主版本：**AE 26.2+**（及 Windows UTF-8 Beta 环境）原生输出 **UTF-8** 参数字符串，**AE 2021–26.1** 自动输出系统 **GBK（CP936）**，非中文系统代码页自动优雅回退英文，**无需安装任何第三方乱码修复插件**，同时与外部 UTF-8 修复插件共存无二次乱码。
  - 将内部字符串池由 `std::vector<std::string>` 升级为地址永不失效的 `std::deque<std::string>`，根治下拉菜单（`输出视图` / `打光模式`）及按钮字符串指针悬空导致的选项空白问题。

#### ✨ 交互优化
- **新增动态「`+ 添加灯光` / `- 移除此灯`」多灯管理按钮**：
  - 默认挂载效果时仅展示 **「光源 1 (主光)」** 与下方 **`+ 添加灯光`** 按钮，效果控件与时间轴界面彻底清爽不冗长；
  - 点一次 **`+ 添加灯光`** 动态展开并开启 **「光源 2 (补光)」**，再点一次展开并开启 **「光源 3 (轮廓光)」**；每盏新增灯光内自带 **`- 移除此灯`** 按钮随时一键移除并隐藏；
  - 完整保留旧版全部持久化参数 ID，**100% 兼容旧 `.aep` 工程**、支持 `Ctrl+Z` 撤销、单灯开关 K 关键帧及 MFR 多帧渲染。

#### ⬆️ 升级说明
- 已安装旧版的用户**无需卸载**，直接解压新版双击运行 **`一键安装.bat`** 覆盖升级，重启 After Effects 即可生效。

---

### English

#### 🐛 Critical Fixes
- **Fixed Blank / Garbled Chinese Labels & Popups on AE 26.2+ (e.g. `投影图层` rendering as `ͶӰͼ`)**:
  - Automatically detects the running `AfterFX.exe` version at runtime: emits **UTF-8** on **AE 26.2+** (and Windows UTF-8 Beta) and **CP936 (GBK)** on **AE 2021–26.1** (gracefully falling back to English on non-Chinese legacy codepages), working natively with **zero external UTF-8 fixer plugins required**.
  - Replaced `std::vector<std::string>` with pointer-stable `std::deque<std::string>` in the localization pool, eliminating dangling `namesptr` pointers on popup menus and buttons.

#### ✨ UX Improvements
- **Dynamic `+ Add Light` / `- Remove Light` Controls**:
  - Freshly applied effects now display only **Light 1 (Key)** plus a clean **`+ Add Light`** button right underneath;
  - Clicking **`+ Add Light`** dynamically reveals and enables **Light 2 (Fill)** and **Light 3 (Rim)** on demand, each with its own **`- Remove Light`** button to disable and hide it again;
  - Preserves all legacy persistent parameter IDs for 100% `.aep` backwards compatibility, native Undo/Redo, keyframeable Enable toggles, and MFR thread safety.

---

## v1.1.1 (2026-12-30)

### 简体中文

#### ✨ 新增与优化
- **新增「透明背景 / Transparent BG」直出选项**：
  - 位于效果控件 **「画面与辉光 / Look」→「透明背景」**（紧挨「光学辉光」，可 K 关键帧），支持 `最终画面`、`光照通道` 与 `3D 网格` 视图。
  - 采用适配 After Effects 直通 Alpha 的标准 **Knoll Unmult** 算法（自动关闭暗部黑底、`straightRGB = combined / maxChannel`），以普通混合模式直接叠加在亮色背景或原动漫图层上**彻底无黑边、无灰晕**，也支持直接导出带透明通道的 PNG 序列 / ProRes 4444 光效层。
- **「3D 立体厚度 / 3D Depth」默认值提升至 `125%`**：
  - 同步更新原生 `.aex` 插件默认值（滑块范围放宽至 `200%`，可输入最高 `250%`）以及 CEP 扩展全部 3 套快速预设，开箱即得更强的立体光影层次。

#### ⬆️ 升级说明
- 已安装旧版的用户**无需卸载**，直接解压新版双击运行 **`一键安装.bat`** 覆盖升级（保留原有深度缓存与保存目录设置），完成后重启 After Effects 即可生效。

---

### English

#### ✨ New & Improved
- **Added `Transparent BG` Output (Halo-Free Straight Unmult)**:
  - Located under **`Look → Transparent BG`** (keyframeable; supports `Final`, `Light Pass`, and `3D Mesh` views).
  - Omits flat dark ambient fill and outputs AE-native Straight Unmult Alpha (`straightRGB = combined / maxChannel`, `A = maxChannel`), allowing clean Normal-mode compositing over bright backgrounds or original footage with **zero dark/grey fringing**, as well as transparent PNG / ProRes 4444 exports.
- **Default `3D Depth` Raised to `125%`**:
  - Updated default `3D Depth` to `125%` (slider max `200%`, valid max `250%`) across both the native `.aex` plugin and all 3 CEP quick presets for punchier out-of-the-box 3D relief.

---

## v1.1.0 (2026-12-19)

### 简体中文

#### ✨ 新增功能
- **支持至多 3 盏独立 3D 灯光**：
  - 效果控件新增默认折叠的 **「光源 2 (补光)」** 与 **「光源 3 (轮廓光)」**（精简支持点光源 / 聚光灯，各自独立控制开关、3D 位置、灯光颜色、亮度、衰减范围与聚光角度），并为 **「光源 1 (主光)」** 新增独立开关便于独奏调灯。
  - 采用 **零额外显存的 DX11 线性 HDR 硬件加性混合管线**：深度滤波、法线/AO、5 级 Dual Kawase 光学辉光与 ACES 色调映射每帧共享一次；关闭光源 2/3 时单灯性能零损耗，100% 兼容旧版 `.aep` 工程。
  - **「光照通道 (Light Pass)」** 视图自动汇总 1~3 盏灯的总灰度亮度，方便作为 AE 轨道遮罩（Track Matte）使用；**「3D 网格」** 视图同步显示所有开启光源的 3D 光点位置。
- **联动最多 3 盏 AE 原生 3D 灯光**：
  - 勾选「联动 AE 3D 灯光」后自动读取当前合成内前 3 盏激活的 AE 3D 灯光（点光 / 聚光灯，自动跳过环境光）。
  - CEP 面板的 **「💡 联动 AE 3D 灯光」** 按钮支持连续点击依次创建 `Anime3D_Light 1 / 2 / 3`（预设互补的电影感三点布光位置与色彩），满 3 盏后自动全部选中并提示。
- **360° 动漫逆光轮廓光 & 新增「轮廓锐利度」滑块**：
  - 任意光源移至人物背后（`-Z`）时自动激活 360° 抗锯齿深度轮廓描边，绕着人物发丝、镜框、下颌、手指与肩颈自然勾出动漫光边，不再被深色头发/深色衣物压暗；「光源 3 (轮廓光)」默认 Z 位置直接位于人物后方。
  - 在「高级 / Advanced」下新增可 K 关键帧的 **`轮廓锐利度 / Rim Sharpness`（0% ~ 100%，默认 75%）**：支持从 `0%` 宽柔和电影感柔光晕平滑调节至 `100%` 刀锋级 1.2px 日漫赛璐璐描边。

#### ⬆️ 升级说明
- 已安装旧版的用户**无需卸载**，直接解压新版并双击运行 **`一键安装.bat`** 覆盖升级即可（原有深度缓存与自定义保存目录会被完整保留），完成后重启 After Effects 即可生效。

---

### English

#### ✨ New Features
- **Up to 3 Independent 3D Lights**:
  - Added collapsible **Light 2 (Fill)** and **Light 3 (Rim)** groups (streamlined Point / Spot controls with independent Enable, 3D Position, Color, Intensity, Falloff, and Cone Angle) plus an independent **Enable** toggle on **Light 1 (Key)**.
  - Powered by a **zero-extra-VRAM DX11 linear HDR additive pipeline**: Depth filter, Normal/AO, 5-level Dual Kawase Optical Glow, and ACES tonemapping are computed once per frame; zero overhead when Light 2/3 are off, and 100% backwards-compatible with v1.0 `.aep` projects.
  - **Light Pass** view accumulates total grayscale luminance across all active lights (Track Matte ready); **3D Mesh** view displays live indicators for all active lights.
- **Link Up to 3 Native AE 3D Lights**:
  - `Use AE 3D Lights` now reads up to **3 active** native AE 3D Light layers (Point / Spot, skipping Ambient).
  - Clicking **`💡 Link AE 3D Light`** in the CEP panel sequentially creates `Anime3D_Light 1 / 2 / 3` with complementary cinematic positions and colors.
- **360° Anime Backlight Silhouette Rim & `Rim Sharpness` Slider**:
  - Moving any light behind the character (`-Z`) triggers an anti-aliased 360° silhouette rim across hair strands, shoulders, and dark outfits; Light 3 defaults to `-Z` behind the character.
  - Added keyframeable **`Rim Sharpness` (0%–100%, default 75%)** under `Advanced`, ranging smoothly from `0%` soft cinematic glow to `100%` razor-crisp 1.2px cel-anime hairline.

---

## v1.0.1 (2026-12-18)

- **修复 DirectML GPU `887A0005`（`DXGI_ERROR_DEVICE_REMOVED`）报错**：补齐 DirectML 必需会话参数、视频推理前释放单图显存，并在触发显卡 TDR 超时或显存不足时无感回退 CPU 自动完成任务，不中断工作流。
- **后台智能自动释放显存**：CEP 自动唤醒的深度推理服务在空闲 5 分钟后或关闭 After Effects 后自动退出，100% 释放显存与内存。
- **自定义缓存保存路径**：首次生成弹窗引导选择保存位置（支持中文路径），面板内支持随时更改与一键打开缓存文件夹。
- **开源协议更新**：原创代码与插件分发采用 PolyForm Noncommercial License 1.0.0（仅限非商业用途）。

---

## v1.0.0 (2026-12-14)

- 首个公开发布版本：原生 DX11 `.aex` 插件（AE 2021–2026+）、极简一键 CEP 面板、中英双语界面、16-bit `.a3d` 零杂乱深度直读、3 层受光轮廓抗锯齿、DirectML GPU AI 深度引擎与便携 Win64 全离线安装包。
