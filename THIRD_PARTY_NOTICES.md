# Third-Party Notices & Acknowledgements / 第三方开源组件与模型声明

本项目（**Anime 3D Relight Studio**）的开发与离线发行包使用了以下优秀的开源项目、AI 模型与工具链。在此向所有原作者及社区致谢，并按各自开源协议列明版权与许可信息。

This project (**Anime 3D Relight Studio**) and its portable release builds incorporate or depend on the following open-source models, libraries, and tools. All rights remain with their respective authors under their original licenses.

---

## 1. AI Models / 深度学习模型

### Depth Anything V2 (Small)
- **Authors**: Lihe Yang, Bingyi Kang, Zilong Huang, Zhen Zhao, Xiaogang Xu, Jiashi Feng, Hengshuang Zhao (HKU / TikTok)
- **Upstream Repository**: https://github.com/DepthAnything/Depth-Anything-V2
- **ONNX FP16 Community Export**: https://huggingface.co/onnx-community/depth-anything-v2-small
- **License**: Apache License 2.0 (`Depth-Anything-V2-Small`)
- **Usage**: Single-image 16-bit monocular depth estimation for anime frames.

### Video-Depth-Anything (Small, T=32)
- **Authors**: Sili Chen, Hengkai Guo, Shengnan Zhu, Feihu Zhang, Zilong Huang, Jiashi Feng, Bingyi Kang (ByteDance / HKU)
- **Upstream Repository**: https://github.com/DepthAnything/Video-Depth-Anything
- **License**: Apache License 2.0 (`Video-Depth-Anything-Small`)
- **Usage**: Temporally consistent 32-frame sliding-window video depth estimation to eliminate inter-frame flicker.

### NeuFlow v2 *(Optional Backend / 可选光流后端)*
- **Authors**: Zhiyong Zhang, Huaizu Jiang, Hanumant Singh (Northeastern University)
- **Upstream Repository**: https://github.com/neufieldrobotics/NeuFlow_v2
- **License**: Apache License 2.0
- **Usage**: Optional high-precision optical flow stabilization backend referenced in `lib/flowEngine.mjs` (not bundled in the slim portable ZIP, which defaults to our native JS Fast Pyramid DIS optical flow).

---

## 2. Runtime & Libraries / 运行时与核心依赖

### ONNX Runtime (`onnxruntime-node` + DirectML Execution Provider)
- **Author**: Microsoft Corporation
- **Repository**: https://github.com/microsoft/onnxruntime
- **License**: MIT License
- **Usage**: Local GPU-accelerated ONNX model inference via Windows DirectML (supporting NVIDIA, AMD, and Intel GPUs).

### Node.js
- **Author**: OpenJS Foundation and Node.js contributors
- **Website**: https://nodejs.org/
- **License**: MIT License
- **Usage**: Portable JavaScript runtime bundled in the offline release package for the local AI depth server.

### Sharp & libvips
- **Authors**: Lovell Fuller (`sharp`) & John Cupitt (`libvips`)
- **Repository**: https://github.com/lovell/sharp
- **License**: Apache License 2.0 (`sharp`) / LGPL-3.0 (`libvips`)
- **Usage**: High-speed image resizing and raw pixel buffer decoding/encoding.

### `@huggingface/transformers`
- **Author**: Hugging Face Inc.
- **Repository**: https://github.com/huggingface/transformers.js
- **License**: Apache License 2.0
- **Usage**: Optional model tooling dependency in development environments.

---

## 3. Bundled Video Binary / 音视频处理工具

### FFmpeg & FFprobe
- **Author**: FFmpeg Developers
- **Official Website & Source Code**: https://ffmpeg.org/
- **Windows Prebuilt Binary Source**: https://www.gyan.dev/ffmpeg/builds/ (`essentials_build`)
- **License**: **GNU General Public License v3.0 (GPL-3.0)**
- **Notice**: The standalone `ffmpeg.exe` and `ffprobe.exe` binaries bundled in the offline GitHub Release ZIP are unmodified `gyan.dev` `essentials_build` executables distributed under GPL-3.0. They are invoked solely as external command-line subprocesses for video frame extraction and lossless/high-bitrate MP4 encoding. Complete corresponding FFmpeg source code and build configuration are available at https://ffmpeg.org/download.html and https://www.gyan.dev/ffmpeg/builds/.

---

## 4. Build-Time SDK & Toolchain (Not Bundled) / 编译期 SDK 与工具链（未随仓库分发）

### Adobe After Effects SDK
- **Author**: Adobe Inc.
- **Website**: https://developer.adobe.com/after-effects/
- **Notice**: Adobe After Effects SDK headers and `PiPLtool.exe` are **NOT** included in this repository. They are used strictly at compile time on the developer's machine to build the native SmartFX plugin (`Anime3DRelight.aex`). Anyone compiling `.aex` from source must download the official SDK directly from Adobe and comply with the Adobe SDK License Agreement.

### LLVM-MinGW
- **Authors**: Martin Storsjö & The LLVM Project
- **Repository**: https://github.com/mstorsjo/llvm-mingw
- **License**: ISC License / Apache License 2.0 with LLVM Exception
- **Usage**: Used at compile time to statically compile the Win64 native `.aex` plugin with zero external C++ runtime dependencies.
