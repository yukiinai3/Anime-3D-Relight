# One-click installer / sync script for Adobe After Effects 2022-2026 CEP Extension
# Copies cleanly into AE's CEP directory (100% compatible with AE CSXS loader & ae_discover).
# Note: Shaders (public/glEngine.js), presets (config/presets.json), and AI models are loaded LIVE
# from http://127.0.0.1:3737 so edits to core logic hot-reload immediately inside AE without re-running this script!

$ErrorActionPreference = "Stop"

$srcDir = Join-Path $PSScriptRoot "com.animerelight.studio"
$cepRoot = Join-Path $env:APPDATA "Adobe\CEP\extensions"
$dstDir = Join-Path $cepRoot "com.animerelight.studio"

if (-not (Test-Path $cepRoot)) {
    New-Item -ItemType Directory -Force -Path $cepRoot | Out-Null
}

# Enable Adobe CEP PlayerDebugMode for CSXS 9..13 (AE 2020 through AE 2026+)
foreach ($ver in @("CSXS.9", "CSXS.10", "CSXS.11", "CSXS.12", "CSXS.13")) {
    $regPath = "HKCU:\Software\Adobe\$ver"
    if (-not (Test-Path $regPath)) {
        New-Item -Path $regPath -Force | Out-Null
    }
    New-ItemProperty -Path $regPath -Name "PlayerDebugMode" -Value "1" -PropertyType String -Force | Out-Null
}

if (Test-Path $dstDir) {
    $item = Get-Item $dstDir -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        cmd /c rmdir "$dstDir" | Out-Null
    } else {
        Remove-Item -Recurse -Force $dstDir
    }
}

Copy-Item -Recurse -Force $srcDir $dstDir

Write-Host "[OK] Installed Anime 3D Relight CEP Extension:" -ForegroundColor Green
Write-Host "     $dstDir"
Write-Host "     Open After Effects 2026 -> Window -> Extensions -> Anime 3D Relight"
