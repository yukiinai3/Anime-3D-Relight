param(
    [string]$OutRoot = "",
    [string]$ReleaseName = "Anime3DRelight_Win64_AE2021-2026"
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$projRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutRoot)) { $OutRoot = Join-Path $projRoot "dist" }
$stageDir = Join-Path $OutRoot $ReleaseName
$zipPath  = Join-Path $OutRoot "$ReleaseName.zip"

$aexBuilt = Join-Path $projRoot "ae-plugin\build\Anime3DRelight.aex"
$hlslSrc  = Join-Path $projRoot "ae-plugin\Anime3DRelight.hlsl"
if (-not (Test-Path $aexBuilt)) {
    throw "Anime3DRelight.aex not found at $aexBuilt. Run npm run build-aex first."
}

$nodeExe    = (Get-Command node).Source
$ffmpegExe  = (Get-Command ffmpeg).Source
$ffprobeExe = (Get-Command ffprobe).Source

Write-Host "[1/6] Preparing clean staging directory: $stageDir"
if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
if (Test-Path $zipPath)  { Remove-Item -Force $zipPath }

$dirPlugin    = Join-Path $stageDir "plugin"
$dirCep       = Join-Path $stageDir "cep\com.animerelight.studio"
$dirRuntime   = Join-Path $stageDir "runtime"
$dirBin       = Join-Path $dirRuntime "bin"
$dirInstaller = Join-Path $stageDir "installer"

New-Item -ItemType Directory -Force -Path $dirPlugin, $dirCep, $dirRuntime, $dirBin, $dirInstaller | Out-Null

Write-Host "[2/6] Copying native AE 2021-2026+ plugin (.aex + hot-reloadable .hlsl) & CEP panel..."
Copy-Item $aexBuilt (Join-Path $dirPlugin "Anime3DRelight.aex") -Force
Copy-Item $hlslSrc  (Join-Path $dirPlugin "Anime3DRelight_v2.hlsl") -Force

$cepSrc = Join-Path $projRoot "ae-cep\com.animerelight.studio"
Copy-Item (Join-Path $cepSrc "*") $dirCep -Recurse -Force
Remove-Item (Join-Path $dirCep ".debug") -Force -ErrorAction SilentlyContinue

Write-Host "[3/6] Copying portable GPU server, Web Studio & offline AI models..."
Copy-Item (Join-Path $projRoot "server.mjs")   $dirRuntime -Force
Copy-Item (Join-Path $projRoot "package.json") $dirRuntime -Force
Copy-Item (Join-Path $projRoot "config")       (Join-Path $dirRuntime "config") -Recurse -Force
Copy-Item (Join-Path $projRoot "lib")          (Join-Path $dirRuntime "lib")    -Recurse -Force
Copy-Item (Join-Path $projRoot "public")       (Join-Path $dirRuntime "public") -Recurse -Force

# Copy only active AI models (Depth Anything V2 Small + Video-Depth-Anything-Small T=32, skip unused 40MB neuflow)
$mcSrc = Join-Path $projRoot ".model_cache"
$mcDst = Join-Path $dirRuntime ".model_cache"
New-Item -ItemType Directory -Force -Path $mcDst | Out-Null
Copy-Item (Join-Path $mcSrc "onnx-community")             (Join-Path $mcDst "onnx-community") -Recurse -Force
Copy-Item (Join-Path $mcSrc "video-depth-anything-small") (Join-Path $mcDst "video-depth-anything-small") -Recurse -Force

# Bundle portable node.exe, ffmpeg.exe, ffprobe.exe
Copy-Item $nodeExe    (Join-Path $dirBin "node.exe")    -Force
Copy-Item $ffmpegExe  (Join-Path $dirBin "ffmpeg.exe")  -Force
Copy-Item $ffprobeExe (Join-Path $dirBin "ffprobe.exe") -Force

Write-Host "[4/6] Copying slimmed Windows x64 node_modules (DirectML GPU + Sharp)..."
$nmSrc = Join-Path $projRoot "node_modules"
$nmDst = Join-Path $dirRuntime "node_modules"
New-Item -ItemType Directory -Force -Path $nmDst | Out-Null

# Exclude unused browser/HF/type packages to save ~330 MB!
$excludeTop = @("@huggingface", "onnxruntime-web", "@types", ".bin")
Get-ChildItem -Path $nmSrc -Directory | ForEach-Object {
    if ($excludeTop -contains $_.Name) { return }
    Copy-Item $_.FullName (Join-Path $nmDst $_.Name) -Recurse -Force
}

# Strip non-win32-x64 native binaries from onnxruntime-node (saves ~175 MB!)
$ortBin = Join-Path $nmDst "onnxruntime-node\bin\napi-v3"
if (Test-Path $ortBin) {
    foreach ($drop in @("darwin", "linux", "win32\arm64")) {
        $p = Join-Path $ortBin $drop
        if (Test-Path $p) { Remove-Item -Recurse -Force $p }
    }
}
# Strip unused source maps / docs inside node_modules
Get-ChildItem -Path $nmDst -Recurse -Include "*.map","*.ts","*.md" -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

Write-Host "[5/6] Generating 1-click Installer, Uninstaller & User Guide..."

$installPs1 = @'
param(
    [string]$TargetAppData = $env:APPDATA,
    [string]$TargetLocalAppData = $env:LOCALAPPDATA
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Auto-elevate cleanly inside PowerShell (100% Unicode-safe for Chinese folder paths!)
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "正在请求管理员权限以安装到 Adobe AE 通用插件目录..." -ForegroundColor Yellow
    $argList = @(
        "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", "`"$PSCommandPath`"",
        "-TargetAppData", "`"$TargetAppData`"",
        "-TargetLocalAppData", "`"$TargetLocalAppData`""
    )
    Start-Process powershell.exe -Verb RunAs -ArgumentList $argList -Wait
    exit 0
}

$pkgRoot = Split-Path -Parent $PSScriptRoot
$pluginSrc = Join-Path $pkgRoot "plugin"
$cepSrc    = Join-Path $pkgRoot "cep\com.animerelight.studio"
$rtSrc     = Join-Path $pkgRoot "runtime"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   Anime 3D Relight 一键安装程序 (AE 2021 - AE 2026+)" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "请选择插件与扩展界面语言 (Choose UI Language):" -ForegroundColor Yellow
Write-Host "  [1] 简体中文版 (默认，直接按回车)"
Write-Host "  [2] English Version (英文版)"
$langChoice = Read-Host "请输入 1 或 2"
$langCode = if ($langChoice -eq "2") { "en" } else { "zh" }
Write-Host ("  -> 已选择: {0}" -f ($(if ($langCode -eq "en") { "English" } else { "简体中文" }))) -ForegroundColor Green
Write-Host ""

# Write user language preference for BOTH .aex Effect Controls & CEP panel!
$userDataDir = Join-Path $TargetLocalAppData "Anime3DRelight"
New-Item -ItemType Directory -Force -Path $userDataDir | Out-Null
[System.IO.File]::WriteAllText((Join-Path $userDataDir "language.txt"), $langCode, [System.Text.UTF8Encoding]::new($false))

# 1. Install Native .aex plugin to Adobe Common MediaCore (shared by ALL AE 2021-2026+ versions!)
$mediaCoreDir = "C:\Program Files\Adobe\Common\Plug-ins\7.0\MediaCore\Anime3DRelight"
Write-Host "[1/4] 安装原生 GPU 插件 Anime3DRelight.aex ..."
New-Item -ItemType Directory -Force -Path $mediaCoreDir | Out-Null
$dstAex = Join-Path $mediaCoreDir "Anime3DRelight.aex"
try {
    Copy-Item (Join-Path $pluginSrc "Anime3DRelight.aex") $dstAex -Force -ErrorAction Stop
} catch {
    Move-Item $dstAex "$dstAex.old_$(Get-Date -Format 'HHmmss')" -Force
    Copy-Item (Join-Path $pluginSrc "Anime3DRelight.aex") $dstAex -Force
}
Copy-Item (Join-Path $pluginSrc "Anime3DRelight_v2.hlsl") (Join-Path $mediaCoreDir "Anime3DRelight_v2.hlsl") -Force
Write-Host "      -> 已安装到通用插件目录: $mediaCoreDir" -ForegroundColor Green

# 2. Install Portable GPU Runtime + Offline AI Models to %LOCALAPPDATA%\Anime3DRelight\runtime
$rtDst = Join-Path $TargetLocalAppData "Anime3DRelight\runtime"
Write-Host "[2/4] 复制便携 GPU 推理引擎与离线 AI 模型（约需 5~10 秒）..."
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*Anime3DRelight*server.mjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 300

if (Test-Path $rtDst) { Remove-Item -Recurse -Force $rtDst }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $rtDst) | Out-Null
Copy-Item $rtSrc $rtDst -Recurse -Force
Write-Host "      -> 已部署到: $rtDst" -ForegroundColor Green

# 3. Install CEP Extension & write portable runtime-config.json
$cepRoot = Join-Path $TargetAppData "Adobe\CEP\extensions"
$cepDst  = Join-Path $cepRoot "com.animerelight.studio"
Write-Host "[3/4] 安装 AE 扩展面板并绑定便携引擎..."
New-Item -ItemType Directory -Force -Path $cepRoot | Out-Null
if (Test-Path $cepDst) { Remove-Item -Recurse -Force $cepDst }
Copy-Item $cepSrc $cepDst -Recurse -Force

$rtConfig = @{
    runtimeDir = $rtDst
    nodeExe    = (Join-Path $rtDst "bin\node.exe")
    ffmpegDir  = (Join-Path $rtDst "bin")
} | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText((Join-Path $cepDst "runtime-config.json"), $rtConfig, [System.Text.UTF8Encoding]::new($false))
Write-Host "      -> 已安装到: $cepDst" -ForegroundColor Green

# 4. Enable Adobe CEP PlayerDebugMode for CSXS.9 .. CSXS.14 (AE 2020 - AE 2027+)
Write-Host "[4/4] 开启 Adobe CEP 扩展加载权限 (AE 2021 - AE 2026+)..."
foreach ($ver in @("CSXS.9", "CSXS.10", "CSXS.11", "CSXS.12", "CSXS.13", "CSXS.14")) {
    $regPath = "HKCU:\Software\Adobe\$ver"
    if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null }
    New-ItemProperty -Path $regPath -Name "PlayerDebugMode" -Value "1" -PropertyType String -Force | Out-Null
}
Write-Host "      -> 权限已开启！" -ForegroundColor Green

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Green
Write-Host "   安装全部完成！（安装后可放心删除本解压文件夹）" -ForegroundColor Green
Write-Host "==========================================================" -ForegroundColor Green
Write-Host "使用方法："
Write-Host "  1. 重启 After Effects (支持 AE 2021 - AE 2026+)"
Write-Host "  2. 选中视频 / 图片 / 预合成图层"
Write-Host "  3. 顶部菜单：窗口 -> 扩展 -> Anime 3D Relight"
Write-Host "  4. 点「一键烘焙 3D 图层并导入 AE」，在效果控件实时调灯与 K 帧！"
Write-Host ""
Read-Host "按回车键退出"
'@

$uninstallPs1 = @'
param(
    [string]$TargetAppData = $env:APPDATA,
    [string]$TargetLocalAppData = $env:LOCALAPPDATA
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    $argList = @(
        "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", "`"$PSCommandPath`"",
        "-TargetAppData", "`"$TargetAppData`"",
        "-TargetLocalAppData", "`"$TargetLocalAppData`""
    )
    Start-Process powershell.exe -Verb RunAs -ArgumentList $argList -Wait
    exit 0
}

Write-Host "正在卸载 Anime 3D Relight ..." -ForegroundColor Yellow

Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*Anime3DRelight*server.mjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 300

$paths = @(
    "C:\Program Files\Adobe\Common\Plug-ins\7.0\MediaCore\Anime3DRelight",
    (Join-Path $TargetAppData "Adobe\CEP\extensions\com.animerelight.studio"),
    (Join-Path $TargetLocalAppData "Anime3DRelight\runtime")
)
foreach ($p in $paths) {
    if (Test-Path $p) {
        Remove-Item -Recurse -Force $p -ErrorAction SilentlyContinue
        Write-Host "  已移除: $p"
    }
}
Write-Host "卸载完成！（工程深度缓存保留在 %LOCALAPPDATA%\Anime3DRelight\caches，如需彻底清空可手动删除）" -ForegroundColor Green
Read-Host "按回车键退出"
'@

$installBat = @"
@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\install.ps1"
"@

$uninstallBat = @"
@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\uninstall.ps1"
"@

$readmeTxt = @"
============================================================
   Anime 3D Relight — 动漫 3D 打光插件 (AE 2021 - AE 2026+)
============================================================

【系统要求】
- Windows 10 / Windows 11 (64位)
- Adobe After Effects 2021 / 2022 / 2023 / 2024 / 2025 / 2026+
- 支持 DirectX 11 的显卡（NVIDIA / AMD / Intel 核显均可，独显速度最快）
- 无需安装 Node.js / Python / FFmpeg，无需联网下载模型（全部已内置离线打包！）

【安装步骤】
1. 将本压缩包完整解压到任意目录；
2. 双击运行「一键安装.bat」（弹出管理员授权点“是”即可）；
3. 看到“安装全部完成”后，关闭或重启 After Effects（解压文件夹之后可以删掉）。

【使用步骤】
1. 在 AE 时间轴选中任意 视频 / 图片 / 预合成 图层；
2. 顶部菜单打开：窗口 (Window) -> 扩展 (Extensions) -> Anime 3D Relight；
3. 选择预设（1. 灯光打光 / 2. 文字投影 / 3. 条纹光影），点击「✨ 一键烘焙 3D 图层并导入 AE」；
4. 几秒后会自动在原图层上方生成一个干净的 [3D Relight] 图层（不改动原图层，也不导入任何杂乱的深度图层），并自动挂好原生「Anime 3D Relight」效果控件；
5. 直接在 AE「效果控件」中实时拖动 Position (3D) 光源位置、取色、切换 5 种视图（Final / Light Pass / Depth / Normal / 3D Mesh）、点击「+ 添加灯光」最多动态叠加 3 盏独立 3D 灯光，或联动最多 3 盏 AE 原生 3D 灯光自由 K 关键帧！

【常用技巧】
- 三点多灯布光：在效果控件点击「+ 添加灯光」即可依次展开并开启「光源 2 (补光)」「光源 3 (轮廓光)」（不需要时点「- 移除此灯」即可隐藏），最多叠加 3 盏不同颜色/位置的 3D 灯光；将任意灯光 Z 拉至负值（人物后方）自动触发 360° 逆光轮廓描边，可在「高级 → 轮廓锐利度」自由调节锐利度（0% 柔和晕染 ~ 100% 刀锋赛璐璐描边）；也可在扩展面板连点「💡 联动 AE 3D 灯光」创建最多 3 盏 AE 原生 3D 灯光。
- 透明背景光效叠加：在「画面与辉光」中勾选「透明背景」，自动去除暗部黑底并输出无黑边 Straight Unmult 透明通道，可直接叠在原图层上或导出带 Alpha 通道的光效素材。
- 文字 3D 投影：选「2. 文字投影」会自动生成一个隐藏的 [3D Projection Text] 文字层，直接修改文字内容、字体或加文字动画即可实时 3D 投射到人物脸上；
- 进一步压制视频闪烁：展开效果控件底部的「高级 / Advanced」，调高深度平滑 (75~100%) 和光影柔化 (70~90%)；
- 中英文切换 / 自定义缓存路径：在扩展面板右上角点击 EN/中文 切换界面语言，面板内可随时更改深度缓存保存位置；
- 覆盖升级 / 卸载：升级新版直接双击「一键安装.bat」覆盖安装即可（不会删除已有深度缓存）；卸载双击「一键卸载.bat」。
"@

[System.IO.File]::WriteAllText((Join-Path $dirInstaller "install.ps1"),   $installPs1,   [System.Text.UTF8Encoding]::new($true))
[System.IO.File]::WriteAllText((Join-Path $dirInstaller "uninstall.ps1"), $uninstallPs1, [System.Text.UTF8Encoding]::new($true))
[System.IO.File]::WriteAllText((Join-Path $stageDir "一键安装.bat"),      $installBat,   [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText((Join-Path $stageDir "一键卸载.bat"),      $uninstallBat, [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText((Join-Path $stageDir "使用说明.txt"),      $readmeTxt,    [System.Text.UTF8Encoding]::new($true))

$uncompressedMB = [math]::Round(((Get-ChildItem $stageDir -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host ("      Staged folder size: {0:N1} MB" -f $uncompressedMB)

Write-Host "[6/6] Compressing distributable ZIP -> $zipPath ..."
Compress-Archive -Path $stageDir -DestinationPath $zipPath -CompressionLevel Optimal -Force
$zipMB = [math]::Round(((Get-Item $zipPath).Length / 1MB), 1)
Write-Host ("  [OK] Built release package: {0} ({1:N1} MB)" -f $zipPath, $zipMB) -ForegroundColor Green
