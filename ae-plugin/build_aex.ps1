param(
    [string]$SdkRoot = "E:\Program Files (x86)\AfterEffectsSDK",
    [string]$AePluginsDir = "D:\Adobe Software Blender\Adobe After Effects 2026\Support Files\Plug-ins\Anime3DRelight",
    [switch]$NoInstall
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$buildDir = Join-Path $scriptDir "build"
New-Item -ItemType Directory -Force -Path $buildDir | Out-Null

# Locate LLVM-MinGW UCRT bin directory
$mingwBin = $null
$wingetPkgs = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
if (Test-Path $wingetPkgs) {
    $clang = Get-ChildItem -Path $wingetPkgs -Recurse -Filter "x86_64-w64-mingw32-clang++.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($clang) { $mingwBin = $clang.DirectoryName }
}
if (-not $mingwBin) {
    $cmd = Get-Command "x86_64-w64-mingw32-clang++.exe" -ErrorAction SilentlyContinue
    if ($cmd) { $mingwBin = Split-Path -Parent $cmd.Source }
}
if (-not $mingwBin) {
    throw "Could not find LLVM-MinGW x86_64-w64-mingw32-clang++.exe. Install MartinStorsjo.LLVM-MinGW.UCRT via winget."
}

$clangxx = Join-Path $mingwBin "x86_64-w64-mingw32-clang++.exe"
$windres = Join-Path $mingwBin "x86_64-w64-mingw32-windres.exe"
$piplTool = Join-Path $SdkRoot "Examples\Resources\PiPLtool.exe"

if (-not (Test-Path $piplTool)) {
    throw "AE SDK PiPLtool.exe not found at: $piplTool"
}

$incHeaders   = Join-Path $SdkRoot "Examples\Headers"
$incHeadersSP = Join-Path $SdkRoot "Examples\Headers\SP"
$incUtil      = Join-Path $SdkRoot "Examples\Util"

Write-Host "[1/5] Generating EmbeddedShader.h from Anime3DRelight.hlsl..."
$hlslPath = Join-Path $scriptDir "Anime3DRelight.hlsl"
$hlslContent = Get-Content -Path $hlslPath -Raw -Encoding UTF8
$embeddedHeader = Join-Path $buildDir "EmbeddedShader.h"
$headerText = @"
#pragma once
static const char* kEmbeddedAnime3DRelightHLSL = R"A3DR_HLSL(
$hlslContent
)A3DR_HLSL";
"@
[System.IO.File]::WriteAllText($embeddedHeader, $headerText, [System.Text.UTF8Encoding]::new($false))

Write-Host "[2/5] Preprocessing PiPL resource..."
$piplR  = Join-Path $scriptDir "Anime3DRelightPiPL.r"
$piplRR = Join-Path $buildDir "Anime3DRelightPiPL.rr"
$piplRC = Join-Path $buildDir "Anime3DRelightPiPL.rc"
$piplObj = Join-Path $buildDir "Anime3DRelightPiPL.o"

& $clangxx -E -P -x c -D_WINDOWS -DWIN32 -D_WIN64 -I"$incHeaders" -I"$incHeadersSP" -I"$incUtil" "$piplR" -o "$piplRR"
if ($LASTEXITCODE -ne 0) { throw "PiPL preprocessing failed" }

Write-Host "[3/5] Running Adobe PiPLtool.exe & windres..."
Push-Location $buildDir
try {
    & $piplTool "Anime3DRelightPiPL.rr" "Anime3DRelightPiPL.rc"
    if ($LASTEXITCODE -ne 0) { throw "PiPLtool.exe failed" }
} finally {
    Pop-Location
}

& $windres -I"$buildDir" -i "$piplRC" -o "$piplObj"
if ($LASTEXITCODE -ne 0) { throw "windres failed" }

Write-Host "[4/5] Compiling Anime3DRelight.aex (DX11 HLSL + AE 2021-2026+ SmartFX)..."
$outAex = Join-Path $buildDir "Anime3DRelight.aex"
$srcPlugin   = Join-Path $scriptDir "Anime3DRelight.cpp"
$srcRenderer = Join-Path $scriptDir "D3D11Relighter.cpp"
$srcSmart    = Join-Path $incUtil "Smart_Utils.cpp"

$compileArgs = @(
    "-shared",
    "-O2",
    "-std=c++17",
    "-D_WINDOWS",
    "-DWIN32",
    "-D_WIN64",
    "-DMSWindows",
    "-DUNICODE",
    "-D_UNICODE",
    "-I$scriptDir",
    "-I$buildDir",
    "-I$incHeaders",
    "-I$incHeadersSP",
    "-I$incUtil",
    "-Wno-multichar",
    "-Wno-deprecated-declarations",
    "-Wno-writable-strings",
    "-Wno-unknown-pragmas",
    "-Wno-pragma-pack",
    "$srcPlugin",
    "$srcRenderer",
    "$srcSmart",
    "$piplObj",
    "-static-libgcc",
    "-static-libstdc++",
    "-Wl,--enable-stdcall-fixup",
    "-ld3d11",
    "-ld3dcompiler",
    "-ldxgi",
    "-luser32",
    "-lkernel32",
    "-lversion",
    "-o", "$outAex"
)

& $clangxx @compileArgs
if ($LASTEXITCODE -ne 0) { throw "Compilation of Anime3DRelight.aex failed" }

$aexInfo = Get-Item $outAex
Write-Host ("  Built: {0} ({1:N0} bytes)" -f $outAex, $aexInfo.Length)

if (-not $NoInstall) {
    Write-Host "[5/5] Installing Anime3DRelight.aex + hot-reloadable Anime3DRelight_v2.hlsl -> $AePluginsDir"
    New-Item -ItemType Directory -Force -Path $AePluginsDir | Out-Null
    $dstAex = Join-Path $AePluginsDir "Anime3DRelight.aex"
    $dstHlsl = Join-Path $AePluginsDir "Anime3DRelight_v2.hlsl"
    # Clean any stale .old files if unlocked
    Get-ChildItem -Path $AePluginsDir -Filter "*.old*" -ErrorAction SilentlyContinue | ForEach-Object {
        Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue
    }
    try {
        Copy-Item -Path $outAex -Destination $dstAex -Force -ErrorAction Stop
    } catch {
        # Safe Windows rename-while-loaded so AE picks up the new .aex automatically on next restart
        $oldAex = "$dstAex.old_$(Get-Date -Format 'HHmmss')"
        Move-Item -Path $dstAex -Destination $oldAex -Force
        Copy-Item -Path $outAex -Destination $dstAex -Force
        Write-Host "  (AE is currently running; staged new Anime3DRelight.aex cleanly — restart AE to activate!)"
    }
    Copy-Item -Path $hlslPath -Destination $dstHlsl -Force
    Write-Host "  Installed successfully! (Edit Anime3DRelight_v2.hlsl in place for live hot-reload.)"
} else {
    Write-Host "[5/5] Skipped install (-NoInstall)."
}
