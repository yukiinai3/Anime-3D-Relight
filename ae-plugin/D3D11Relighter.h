#pragma once

#include <cstddef>
#include <cstdint>
#include <string>

struct AEBufferView {
    const void* data     = nullptr;
    int         width    = 0;
    int         height   = 0;
    ptrdiff_t   rowBytes = 0;
    int         bpc      = 8; // 8 (ARGB32), 16 (ARGB64, max=32768), 32 (ARGB128 float), or 116 (native R16_UNORM depth!)
};

struct AEOutBufferView {
    void*     data     = nullptr;
    int       width    = 0;
    int       height   = 0;
    ptrdiff_t rowBytes = 0;
    int       bpc      = 8;
    int       offsetX  = 0; // source pixel X corresponding to dst X=0
    int       offsetY  = 0; // source pixel Y corresponding to dst Y=0
};

static constexpr int kMaxRelightLights = 3;

struct RelightLightParams {
    bool    enabled      = false;
    int32_t lightType    = 0;     // 0=Point, 1=Spot, 2=Stripe, 3=LayerProjection
    float   pos[3]       = { -0.18f, -0.25f, 0.36f };
    float   intensity    = 2.55f;
    float   color[3]     = { 0.533f, 0.80f, 1.0f };
    float   falloff      = 3.60f;
    float   spotAngleRad = 0.45f;
    float   spotSoftness = 0.45f;
    float   stripeWidth  = 0.40f;
    float   goboScale    = 1.15f;
};

struct RelightParams {
    int32_t viewMode        = 0;     // 0=Final, 1=LightPass, 2=Depth, 3=Normal, 4=Mesh3D
    bool    hasDepth        = false;
    bool    hasProjection   = false;
    int32_t depthMode       = 0;     // 0=AE grayscale, 1=AE RG-packed PNG, 2=native R16_UNORM (.a3d cache)

    RelightLightParams lights[kMaxRelightLights];

    float   stripeFreq      = 5.5f;
    float   stripeAngleRad  = -0.42f;
    float   goboAngleRad    = 0.0f;
    bool    showSourceOrb   = true;

    float   reliefScale     = 1.25f;
    float   depthSmooth     = 0.78f;
    float   lightBlur       = 0.52f;
    float   shadowStrength  = 0.92f;
    float   shadowSoftness  = 0.38f;
    float   shadowThickness = 0.20f;

    float   lightContrast   = 1.32f;
    float   tintStrength    = 0.68f;
    float   ambientBase     = 0.08f;
    float   rimStrength     = 0.35f;
    float   rimSharpness    = 0.75f;

    float   glowIntensity   = 1.05f;
    float   glowSpread      = 1.25f;
    float   glowThreshold   = 0.42f;
    bool    transparentBg   = false;

    float   meshYawDeg      = 22.0f;
    float   meshPitchDeg    = -12.0f;
};

class D3D11Relighter {
public:
    static D3D11Relighter& Instance();

    void SetPluginDirectory(const std::wstring& dirPath);

    // Zero-CPU-conversion native AE ARGB -> DX11 GPU -> native AE ARGB render!
    // Internally caches DepthFilter + Normal in VRAM when frame pixels don't change (instant light scrubbing!).
    bool RenderNative(
        const AEBufferView& input,
        const AEBufferView* depth,
        const AEBufferView* proj,
        const RelightParams& params,
        const AEOutBufferView& output,
        std::string* outError = nullptr
    );

    void Shutdown();

private:
    D3D11Relighter();
    ~D3D11Relighter();
    D3D11Relighter(const D3D11Relighter&) = delete;
    D3D11Relighter& operator=(const D3D11Relighter&) = delete;

    struct Impl;
    Impl* impl_;
};
