#define NOMINMAX
#include "D3D11Relighter.h"
#include "EmbeddedShader.h"

#include <windows.h>
#include <d3d11.h>
#include <d3dcompiler.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <sstream>
#include <string>
#include <vector>

namespace {

template <typename T>
class ComPtr {
public:
    ComPtr() = default;
    ~ComPtr() { Reset(); }
    ComPtr(const ComPtr& o) : p_(o.p_) { if (p_) p_->AddRef(); }
    ComPtr& operator=(const ComPtr& o) {
        if (this != &o) {
            Reset();
            p_ = o.p_;
            if (p_) p_->AddRef();
        }
        return *this;
    }
    void Reset() {
        if (p_) { p_->Release(); p_ = nullptr; }
    }
    T* Get() const { return p_; }
    T* operator->() const { return p_; }
    T** operator&() { Reset(); return &p_; }
    explicit operator bool() const { return p_ != nullptr; }
private:
    T* p_ = nullptr;
};

struct alignas(16) RelightCB {
    float   uResolution[2];
    float   uTexelSize[2];

    float   uPassDir[2];
    float   uAspect;
    float   uReliefScale;

    int32_t uViewMode;
    int32_t uLightType;
    int32_t uHasDepth;
    int32_t uHasProjection;

    float   uLightPos[3];
    float   uLightIntensity;

    float   uLightColor[3];
    float   uLightFalloff;

    float   uSpotAngle;
    float   uSpotSoftness;
    float   uStripeFreq;
    float   uStripeAngle;

    float   uStripeWidth;
    float   uGoboScale;
    float   uGoboAngle;
    int32_t uShowSourceOrb;

    float   uDepthSmooth;
    float   uLightBlur;
    float   uShadowStrength;
    float   uShadowSoftness;

    float   uShadowThickness;
    float   uLightContrast;
    float   uTintStrength;
    float   uAmbientBase;

    float   uRimStrength;
    float   uGlowIntensity;
    float   uGlowSpread;
    float   uGlowThreshold;

    float   uGlowWeight;
    int32_t uIsFirstDepthPass;
    float   uHalfPixel[2];

    float   uMVP[16];

    float   uInScale;
    float   uOutScale;
    float   uDepthScale;
    float   uProjScale;

    float   uDepthSize[2];
    int32_t uDepthMode;
    int32_t uSwizzleOutput;

    int32_t uLightPassMode;      // 0=First light + ambient, 1=Additive light only, 2=Ambient only (0 lights)
    int32_t uActiveLightCount;
    float   uRimSharpness;       // 0.0 (soft dreamy rim) .. 1.0 (razor-sharp cel rim)
    int32_t uTransparentBG;      // 0=Opaque (normal), 1=Transparent Background (Unmult light/rim/glow over alpha!)

    float   uAllLightPos[3][4];   // xyz = pos, w = enabled (1.0 / 0.0)
    float   uAllLightColor[3][4]; // rgb = color, a = intensity
};
static_assert(sizeof(RelightCB) == 384, "RelightCB must match HLSL cbuffer size (384 bytes)");

static DXGI_FORMAT FormatForBpc(int bpc) {
    if (bpc == 116) return DXGI_FORMAT_R16_UNORM;
    if (bpc == 32)  return DXGI_FORMAT_R32G32B32A32_FLOAT;
    if (bpc == 16)  return DXGI_FORMAT_R16G16B16A16_UNORM;
    return DXGI_FORMAT_R8G8B8A8_UNORM;
}

static size_t BytesPerPixelForBpc(int bpc) {
    if (bpc == 116) return 2;
    if (bpc == 32)  return 16;
    if (bpc == 16)  return 8;
    return 4;
}

static float InputScaleForBpc(int bpc) {
    return (bpc == 16) ? (65535.0f / 32768.0f) : 1.0f;
}

static float OutputScaleForBpc(int bpc) {
    return (bpc == 16) ? (32768.0f / 65535.0f) : 1.0f;
}

// Blazing-fast 64-bit FNV-1a fingerprint over strided samples (< 0.005 ms)
static uint64_t FingerprintBuffer(const AEBufferView* buf) {
    if (!buf || !buf->data || buf->width <= 0 || buf->height <= 0) return 0;
    uint64_t h = 14695981039346656037ULL;
    auto mix = [&](uint64_t v) {
        h ^= v;
        h *= 1099511628211ULL;
    };
    mix(static_cast<uint64_t>(buf->width));
    mix(static_cast<uint64_t>(buf->height));
    mix(static_cast<uint64_t>(buf->bpc));

    const uint8_t* base = static_cast<const uint8_t*>(buf->data);
    const size_t bpp = BytesPerPixelForBpc(buf->bpc);
    const int syStep = std::max(1, buf->height / 12);
    const int sxStep = std::max(1, buf->width / 12);
    for (int y = 0; y < buf->height; y += syStep) {
        const uint8_t* row = base + static_cast<ptrdiff_t>(y) * buf->rowBytes;
        for (int x = 0; x < buf->width; x += sxStep) {
            const uint8_t* p = row + static_cast<size_t>(x) * bpp;
            if (bpp == 2) {
                uint16_t w0 = 0;
                std::memcpy(&w0, p, 2);
                mix(w0);
            } else {
                uint32_t w0 = 0;
                std::memcpy(&w0, p, 4);
                mix(w0);
                if (bpp >= 8) {
                    uint32_t w1 = 0;
                    std::memcpy(&w1, p + 4, 4);
                    mix(w1);
                }
            }
        }
    }
    return h;
}

static uint64_t HashStringFNV1a(const char* data, size_t len) {
    uint64_t h = 14695981039346656037ULL;
    for (size_t i = 0; i < len; ++i) {
        h ^= static_cast<uint8_t>(data[i]);
        h *= 1099511628211ULL;
    }
    return h;
}

struct RenderTarget {
    int         width  = 0;
    int         height = 0;
    DXGI_FORMAT fmt    = DXGI_FORMAT_UNKNOWN;
    ComPtr<ID3D11Texture2D>          tex;
    ComPtr<ID3D11RenderTargetView>   rtv;
    ComPtr<ID3D11ShaderResourceView> srv;

    void Reset() {
        srv.Reset(); rtv.Reset(); tex.Reset();
        width = height = 0; fmt = DXGI_FORMAT_UNKNOWN;
    }

    bool Create(ID3D11Device* dev, int w, int h, DXGI_FORMAT format) {
        if (w < 1) w = 1;
        if (h < 1) h = 1;
        if (tex && width == w && height == h && fmt == format) return true;
        Reset();
        D3D11_TEXTURE2D_DESC td = {};
        td.Width = static_cast<UINT>(w);
        td.Height = static_cast<UINT>(h);
        td.MipLevels = 1;
        td.ArraySize = 1;
        td.Format = format;
        td.SampleDesc.Count = 1;
        td.Usage = D3D11_USAGE_DEFAULT;
        td.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
        if (FAILED(dev->CreateTexture2D(&td, nullptr, &tex))) return false;
        if (FAILED(dev->CreateRenderTargetView(tex.Get(), nullptr, &rtv))) return false;
        if (FAILED(dev->CreateShaderResourceView(tex.Get(), nullptr, &srv))) return false;
        width = w; height = h; fmt = format;
        return true;
    }
};

struct UploadTexture {
    int         width  = 0;
    int         height = 0;
    DXGI_FORMAT fmt    = DXGI_FORMAT_UNKNOWN;
    ComPtr<ID3D11Texture2D>          tex;
    ComPtr<ID3D11ShaderResourceView> srv;

    void Reset() {
        srv.Reset(); tex.Reset();
        width = height = 0; fmt = DXGI_FORMAT_UNKNOWN;
    }

    bool EnsureAndUpload(ID3D11Device* dev, ID3D11DeviceContext* ctx, const AEBufferView& buf) {
        const int w = std::max(1, buf.width);
        const int h = std::max(1, buf.height);
        const DXGI_FORMAT format = FormatForBpc(buf.bpc);
        if (!tex || width != w || height != h || fmt != format) {
            Reset();
            D3D11_TEXTURE2D_DESC td = {};
            td.Width = static_cast<UINT>(w);
            td.Height = static_cast<UINT>(h);
            td.MipLevels = 1;
            td.ArraySize = 1;
            td.Format = format;
            td.SampleDesc.Count = 1;
            td.Usage = D3D11_USAGE_DYNAMIC;
            td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
            td.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
            if (FAILED(dev->CreateTexture2D(&td, nullptr, &tex))) return false;
            if (FAILED(dev->CreateShaderResourceView(tex.Get(), nullptr, &srv))) return false;
            width = w; height = h; fmt = format;
        }
        if (buf.data) {
            D3D11_MAPPED_SUBRESOURCE mapped = {};
            if (FAILED(ctx->Map(tex.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) return false;
            const size_t rowBytes = static_cast<size_t>(w) * BytesPerPixelForBpc(buf.bpc);
            const uint8_t* srcBase = static_cast<const uint8_t*>(buf.data);
            uint8_t* dstBase = static_cast<uint8_t*>(mapped.pData);
            if (buf.rowBytes == static_cast<ptrdiff_t>(mapped.RowPitch) && buf.rowBytes == static_cast<ptrdiff_t>(rowBytes)) {
                std::memcpy(dstBase, srcBase, rowBytes * static_cast<size_t>(h));
            } else {
                for (int y = 0; y < h; ++y) {
                    std::memcpy(
                        dstBase + static_cast<size_t>(y) * mapped.RowPitch,
                        srcBase + static_cast<ptrdiff_t>(y) * buf.rowBytes,
                        rowBytes
                    );
                }
            }
            ctx->Unmap(tex.Get(), 0);
        }
        return true;
    }
};

void MatMulColMajor(float out[16], const float a[16], const float b[16]) {
    float r[16];
    for (int col = 0; col < 4; ++col) {
        for (int row = 0; row < 4; ++row) {
            r[col * 4 + row] =
                a[0 * 4 + row] * b[col * 4 + 0] +
                a[1 * 4 + row] * b[col * 4 + 1] +
                a[2 * 4 + row] * b[col * 4 + 2] +
                a[3 * 4 + row] * b[col * 4 + 3];
        }
    }
    std::memcpy(out, r, sizeof(r));
}

void BuildMeshMVP(float outMVP[16], float aspect, float yawDeg, float pitchDeg) {
    const float fovY = 38.0f * 3.1415926535f / 180.0f;
    const float f = 1.0f / std::tan(fovY * 0.5f);
    const float zn = 0.05f;
    const float zf = 20.0f;
    float P[16] = {
        f / aspect, 0, 0, 0,
        0,          f, 0, 0,
        0,          0, zf / (zn - zf), -1.0f,
        0,          0, (zn * zf) / (zn - zf), 0
    };
    float T[16] = {
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, -3.15f, 1
    };
    const float rx = pitchDeg * 3.1415926535f / 180.0f;
    const float ry = yawDeg   * 3.1415926535f / 180.0f;
    const float cx = std::cos(rx), sx = std::sin(rx);
    const float cy = std::cos(ry), sy = std::sin(ry);
    float Rx[16] = { 1, 0, 0, 0,  0, cx, sx, 0,  0, -sx, cx, 0,  0, 0, 0, 1 };
    float Ry[16] = { cy, 0, -sy, 0,  0, 1, 0, 0,  sy, 0, cy, 0,  0, 0, 0, 1 };
    float TRx[16], M[16];
    MatMulColMajor(TRx, T, Rx);
    MatMulColMajor(M, TRx, Ry);
    MatMulColMajor(outMVP, P, M);
}

bool GetFileLastWriteTime(const std::wstring& path, uint64_t& outTime) {
    WIN32_FILE_ATTRIBUTE_DATA data = {};
    if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &data)) return false;
    ULARGE_INTEGER uli;
    uli.LowPart  = data.ftLastWriteTime.dwLowDateTime;
    uli.HighPart = data.ftLastWriteTime.dwHighDateTime;
    outTime = uli.QuadPart;
    return true;
}

bool ReadFileBytesW(const std::wstring& path, std::vector<uint8_t>& outBytes) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER sz = {};
    if (!GetFileSizeEx(h, &sz) || sz.QuadPart <= 0 || sz.QuadPart > 16 * 1024 * 1024) {
        CloseHandle(h);
        return false;
    }
    outBytes.resize(static_cast<size_t>(sz.QuadPart));
    DWORD bytesRead = 0;
    BOOL ok = ReadFile(h, outBytes.data(), static_cast<DWORD>(sz.QuadPart), &bytesRead, nullptr);
    CloseHandle(h);
    if (!ok) return false;
    outBytes.resize(bytesRead);
    return true;
}

void WriteFileBytesW(const std::wstring& path, const void* data, size_t len) {
    size_t slash = path.find_last_of(L"\\/");
    if (slash != std::wstring::npos) {
        CreateDirectoryW(path.substr(0, slash).c_str(), nullptr);
    }
    HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return;
    DWORD written = 0;
    WriteFile(h, data, static_cast<DWORD>(len), &written, nullptr);
    CloseHandle(h);
}

std::wstring GetShaderCachePathW() {
    wchar_t buf[MAX_PATH] = {};
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", buf, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return L"";
    return std::wstring(buf, n) + L"\\Anime3DRelight\\dxbc_cache_v2.bin";
}

constexpr uint32_t kCacheMagic = 0x52443341; // 'A3DR'
constexpr uint32_t kShaderCount = 12;

} // namespace

struct D3D11Relighter::Impl {
    std::mutex   mtx;
    std::wstring pluginDir;
    uint64_t     lastShaderMtime     = 0;
    bool         usingExternalShader = false;
    bool         initialized         = false;

    // VRAM Geometry Cache state (skips DepthFilter + Normal when dragging lights on same frame!)
    uint64_t cachedInputHash   = 0;
    uint64_t cachedDepthHash   = 0;
    int      cachedW           = 0;
    int      cachedH           = 0;
    bool     cachedHasDepth    = false;
    int32_t  cachedDepthMode   = -1;
    float    cachedDepthSmooth = -1.0f;
    float    cachedReliefScale = -1.0f;
    bool     depthFilteredValid = false;
    bool     normalValid        = false;

    ComPtr<ID3D11Device>            device;
    ComPtr<ID3D11DeviceContext>     ctx;
    ComPtr<ID3D11Buffer>            cbuffer;
    ComPtr<ID3D11SamplerState>      sLinear;
    ComPtr<ID3D11SamplerState>      sPoint;
    ComPtr<ID3D11RasterizerState>   rsNoCull;
    ComPtr<ID3D11DepthStencilState> dsDisabled;
    ComPtr<ID3D11DepthStencilState> dsEnabled;
    ComPtr<ID3D11BlendState>        bsOpaque;
    ComPtr<ID3D11BlendState>        bsAdditive;

    ComPtr<ID3D11VertexShader>      vsQuad;
    ComPtr<ID3D11VertexShader>      vsMesh;
    ComPtr<ID3D11InputLayout>       meshLayout;
    ComPtr<ID3D11PixelShader>       psDepthFilter;
    ComPtr<ID3D11PixelShader>       psNormal;
    ComPtr<ID3D11PixelShader>       psRelightRaw;
    ComPtr<ID3D11PixelShader>       psLightDenoise;
    ComPtr<ID3D11PixelShader>       psShadeCompose;
    ComPtr<ID3D11PixelShader>       psGlowExtract;
    ComPtr<ID3D11PixelShader>       psKawaseDown;
    ComPtr<ID3D11PixelShader>       psKawaseUp;
    ComPtr<ID3D11PixelShader>       psComposite;
    ComPtr<ID3D11PixelShader>       psMesh3D;

    ComPtr<ID3D11Buffer>            meshVB;
    ComPtr<ID3D11Buffer>            meshIB;
    UINT                            meshIndexCount = 0;

    UploadTexture                   inputTex;
    UploadTexture                   depthTex;
    UploadTexture                   projTex;

    int                             rtWidth  = 0;
    int                             rtHeight = 0;
    DXGI_FORMAT                     outFmt   = DXGI_FORMAT_UNKNOWN;

    RenderTarget                    depthH;
    RenderTarget                    depthV;
    RenderTarget                    normalRT;
    RenderTarget                    lightRaw;
    RenderTarget                    lightDenoiseH;
    RenderTarget                    lightDenoiseV;
    RenderTarget                    hdrRT;
    RenderTarget                    lightPassRT;
    RenderTarget                    glowDown[5];
    RenderTarget                    glowUp[4];
    RenderTarget                    finalOut;
    ComPtr<ID3D11Texture2D>         stagingTex;
    ComPtr<ID3D11Texture2D>         meshDepthTex;
    ComPtr<ID3D11DepthStencilView>  meshDSV;

    void InvalidateGeoCache() {
        depthFilteredValid = false;
        normalValid = false;
        cachedInputHash = 0;
        cachedDepthHash = 0;
    }

    bool CreateShadersFromBlobs(const std::vector<std::vector<uint8_t>>& blobs) {
        if (blobs.size() != kShaderCount) return false;
        ComPtr<ID3D11VertexShader> nVSQ, nVSM;
        ComPtr<ID3D11InputLayout>  nLayout;
        ComPtr<ID3D11PixelShader>  nDF, nN, nRR, nLD, nSC, nGE, nKD, nKU, nCP, nM3;

        if (FAILED(device->CreateVertexShader(blobs[0].data(), blobs[0].size(), nullptr, &nVSQ))) return false;
        if (FAILED(device->CreateVertexShader(blobs[1].data(), blobs[1].size(), nullptr, &nVSM))) return false;
        D3D11_INPUT_ELEMENT_DESC ied = { "POSITION", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_VERTEX_DATA, 0 };
        if (FAILED(device->CreateInputLayout(&ied, 1, blobs[1].data(), blobs[1].size(), &nLayout))) return false;

        if (FAILED(device->CreatePixelShader(blobs[2].data(),  blobs[2].size(),  nullptr, &nDF))) return false;
        if (FAILED(device->CreatePixelShader(blobs[3].data(),  blobs[3].size(),  nullptr, &nN)))  return false;
        if (FAILED(device->CreatePixelShader(blobs[4].data(),  blobs[4].size(),  nullptr, &nRR))) return false;
        if (FAILED(device->CreatePixelShader(blobs[5].data(),  blobs[5].size(),  nullptr, &nLD))) return false;
        if (FAILED(device->CreatePixelShader(blobs[6].data(),  blobs[6].size(),  nullptr, &nSC))) return false;
        if (FAILED(device->CreatePixelShader(blobs[7].data(),  blobs[7].size(),  nullptr, &nGE))) return false;
        if (FAILED(device->CreatePixelShader(blobs[8].data(),  blobs[8].size(),  nullptr, &nKD))) return false;
        if (FAILED(device->CreatePixelShader(blobs[9].data(),  blobs[9].size(),  nullptr, &nKU))) return false;
        if (FAILED(device->CreatePixelShader(blobs[10].data(), blobs[10].size(), nullptr, &nCP))) return false;
        if (FAILED(device->CreatePixelShader(blobs[11].data(), blobs[11].size(), nullptr, &nM3))) return false;

        vsQuad = nVSQ; vsMesh = nVSM; meshLayout = nLayout;
        psDepthFilter = nDF; psNormal = nN; psRelightRaw = nRR; psLightDenoise = nLD;
        psShadeCompose = nSC; psGlowExtract = nGE; psKawaseDown = nKD; psKawaseUp = nKU;
        psComposite = nCP; psMesh3D = nM3;
        InvalidateGeoCache();
        return true;
    }

    bool TryLoadCachedShaders(uint64_t srcHash) {
        std::wstring cachePath = GetShaderCachePathW();
        if (cachePath.empty()) return false;
        std::vector<uint8_t> raw;
        if (!ReadFileBytesW(cachePath, raw) || raw.size() < 16) return false;
        size_t pos = 0;
        auto readU32 = [&](uint32_t& v) -> bool {
            if (pos + 4 > raw.size()) return false;
            std::memcpy(&v, raw.data() + pos, 4);
            pos += 4;
            return true;
        };
        auto readU64 = [&](uint64_t& v) -> bool {
            if (pos + 8 > raw.size()) return false;
            std::memcpy(&v, raw.data() + pos, 8);
            pos += 8;
            return true;
        };
        uint32_t magic = 0, count = 0;
        uint64_t fileHash = 0;
        if (!readU32(magic) || magic != kCacheMagic) return false;
        if (!readU64(fileHash) || fileHash != srcHash) return false;
        if (!readU32(count) || count != kShaderCount) return false;

        std::vector<std::vector<uint8_t>> blobs(kShaderCount);
        for (uint32_t i = 0; i < kShaderCount; ++i) {
            uint32_t sz = 0;
            if (!readU32(sz) || sz == 0 || pos + sz > raw.size()) return false;
            blobs[i].assign(raw.begin() + pos, raw.begin() + pos + sz);
            pos += sz;
        }
        return CreateShadersFromBlobs(blobs);
    }

    void SaveCachedShaders(uint64_t srcHash, const std::vector<std::vector<uint8_t>>& blobs) {
        std::wstring cachePath = GetShaderCachePathW();
        if (cachePath.empty() || blobs.size() != kShaderCount) return;
        std::vector<uint8_t> out;
        auto writeU32 = [&](uint32_t v) {
            const uint8_t* p = reinterpret_cast<const uint8_t*>(&v);
            out.insert(out.end(), p, p + 4);
        };
        auto writeU64 = [&](uint64_t v) {
            const uint8_t* p = reinterpret_cast<const uint8_t*>(&v);
            out.insert(out.end(), p, p + 8);
        };
        writeU32(kCacheMagic);
        writeU64(srcHash);
        writeU32(kShaderCount);
        for (const auto& b : blobs) {
            writeU32(static_cast<uint32_t>(b.size()));
            out.insert(out.end(), b.begin(), b.end());
        }
        WriteFileBytesW(cachePath, out.data(), out.size());
    }

    bool CompileShadersFromSource(const char* src, size_t len, std::string* err) {
        const uint64_t srcHash = HashStringFNV1a(src, len);
        if (TryLoadCachedShaders(srcHash)) {
            return true;
        }

        struct EntryDef { const char* entry; const char* target; };
        static const EntryDef kEntries[kShaderCount] = {
            { "VS_Quad",         "vs_5_0" },
            { "VS_Mesh3D",       "vs_5_0" },
            { "PS_DepthFilter",  "ps_5_0" },
            { "PS_Normal",       "ps_5_0" },
            { "PS_RelightRaw",   "ps_5_0" },
            { "PS_LightDenoise", "ps_5_0" },
            { "PS_ShadeCompose", "ps_5_0" },
            { "PS_GlowExtract",  "ps_5_0" },
            { "PS_KawaseDown",   "ps_5_0" },
            { "PS_KawaseUp",     "ps_5_0" },
            { "PS_Composite",    "ps_5_0" },
            { "PS_Mesh3D",       "ps_5_0" },
        };

        std::vector<std::vector<uint8_t>> blobs(kShaderCount);
        for (uint32_t i = 0; i < kShaderCount; ++i) {
            ComPtr<ID3DBlob> blob, errBlob;
            UINT flags = D3DCOMPILE_OPTIMIZATION_LEVEL3 | D3DCOMPILE_ENABLE_STRICTNESS;
            HRESULT hr = D3DCompile(src, len, "Anime3DRelight.hlsl", nullptr, nullptr,
                                    kEntries[i].entry, kEntries[i].target, flags, 0, &blob, &errBlob);
            if (FAILED(hr)) {
                if (err) {
                    std::ostringstream oss;
                    oss << "HLSL compile failed (" << kEntries[i].entry << "): ";
                    if (errBlob) {
                        oss << std::string(static_cast<const char*>(errBlob->GetBufferPointer()), errBlob->GetBufferSize());
                    } else {
                        oss << "hr=0x" << std::hex << hr;
                    }
                    *err = oss.str();
                }
                return false;
            }
            const uint8_t* ptr = static_cast<const uint8_t*>(blob->GetBufferPointer());
            blobs[i].assign(ptr, ptr + blob->GetBufferSize());
        }

        if (!CreateShadersFromBlobs(blobs)) return false;
        SaveCachedShaders(srcHash, blobs);
        return true;
    }

    bool EnsureDevice(std::string* err) {
        if (initialized && device && ctx) {
            if (SUCCEEDED(device->GetDeviceRemovedReason())) return true;
            ResetAll();
        }

        const D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        D3D_FEATURE_LEVEL chosen = D3D_FEATURE_LEVEL_11_0;
        UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;

        HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags,
                                       levels, 2, D3D11_SDK_VERSION, &device, &chosen, &ctx);
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, flags,
                                   levels, 2, D3D11_SDK_VERSION, &device, &chosen, &ctx);
        }
        if (FAILED(hr)) {
            if (err) *err = "D3D11CreateDevice failed";
            return false;
        }

        D3D11_BUFFER_DESC cbd = {};
        cbd.ByteWidth = sizeof(RelightCB);
        cbd.Usage = D3D11_USAGE_DYNAMIC;
        cbd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        cbd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        if (FAILED(device->CreateBuffer(&cbd, nullptr, &cbuffer))) return false;

        D3D11_SAMPLER_DESC sd = {};
        sd.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
        sd.AddressU = sd.AddressV = sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        sd.MaxLOD = D3D11_FLOAT32_MAX;
        if (FAILED(device->CreateSamplerState(&sd, &sLinear))) return false;
        sd.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
        if (FAILED(device->CreateSamplerState(&sd, &sPoint))) return false;

        D3D11_RASTERIZER_DESC rd = {};
        rd.FillMode = D3D11_FILL_SOLID;
        rd.CullMode = D3D11_CULL_NONE;
        rd.DepthClipEnable = TRUE;
        if (FAILED(device->CreateRasterizerState(&rd, &rsNoCull))) return false;

        D3D11_DEPTH_STENCIL_DESC dsd = {};
        dsd.DepthEnable = FALSE;
        dsd.DepthWriteMask = D3D11_DEPTH_WRITE_MASK_ZERO;
        dsd.DepthFunc = D3D11_COMPARISON_ALWAYS;
        if (FAILED(device->CreateDepthStencilState(&dsd, &dsDisabled))) return false;
        dsd.DepthEnable = TRUE;
        dsd.DepthWriteMask = D3D11_DEPTH_WRITE_MASK_ALL;
        dsd.DepthFunc = D3D11_COMPARISON_LESS_EQUAL;
        if (FAILED(device->CreateDepthStencilState(&dsd, &dsEnabled))) return false;

        D3D11_BLEND_DESC bd = {};
        bd.RenderTarget[0].BlendEnable = FALSE;
        bd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        bd.RenderTarget[1].BlendEnable = FALSE;
        bd.RenderTarget[1].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        if (FAILED(device->CreateBlendState(&bd, &bsOpaque))) return false;

        D3D11_BLEND_DESC addBd = {};
        addBd.IndependentBlendEnable = FALSE;
        addBd.RenderTarget[0].BlendEnable = TRUE;
        addBd.RenderTarget[0].SrcBlend = D3D11_BLEND_ONE;
        addBd.RenderTarget[0].DestBlend = D3D11_BLEND_ONE;
        addBd.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
        addBd.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ZERO;
        addBd.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_ONE;
        addBd.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
        addBd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        if (FAILED(device->CreateBlendState(&addBd, &bsAdditive))) return false;

        const int gx = 220, gy = 124;
        std::vector<float> verts;
        verts.reserve(static_cast<size_t>(gx + 1) * (gy + 1) * 2);
        for (int y = 0; y <= gy; ++y) {
            for (int x = 0; x <= gx; ++x) {
                verts.push_back(static_cast<float>(x) / static_cast<float>(gx));
                verts.push_back(static_cast<float>(y) / static_cast<float>(gy));
            }
        }
        std::vector<uint32_t> indices;
        indices.reserve(static_cast<size_t>(gx) * gy * 6);
        for (int y = 0; y < gy; ++y) {
            for (int x = 0; x < gx; ++x) {
                uint32_t i0 = static_cast<uint32_t>(y * (gx + 1) + x);
                uint32_t i1 = i0 + 1;
                uint32_t i2 = i0 + static_cast<uint32_t>(gx + 1);
                uint32_t i3 = i2 + 1;
                indices.push_back(i0); indices.push_back(i2); indices.push_back(i1);
                indices.push_back(i1); indices.push_back(i2); indices.push_back(i3);
            }
        }
        meshIndexCount = static_cast<UINT>(indices.size());

        D3D11_BUFFER_DESC vbd = {};
        vbd.ByteWidth = static_cast<UINT>(verts.size() * sizeof(float));
        vbd.Usage = D3D11_USAGE_IMMUTABLE;
        vbd.BindFlags = D3D11_BIND_VERTEX_BUFFER;
        D3D11_SUBRESOURCE_DATA vsd = { verts.data(), 0, 0 };
        if (FAILED(device->CreateBuffer(&vbd, &vsd, &meshVB))) return false;

        D3D11_BUFFER_DESC ibd = {};
        ibd.ByteWidth = static_cast<UINT>(indices.size() * sizeof(uint32_t));
        ibd.Usage = D3D11_USAGE_IMMUTABLE;
        ibd.BindFlags = D3D11_BIND_INDEX_BUFFER;
        D3D11_SUBRESOURCE_DATA isd = { indices.data(), 0, 0 };
        if (FAILED(device->CreateBuffer(&ibd, &isd, &meshIB))) return false;

        // Prefer external hot-reloadable HLSL on startup if present (avoid double-compile!)
        bool loadedExternal = false;
        if (!pluginDir.empty()) {
            std::wstring hlslPath = pluginDir + L"\\Anime3DRelight_v2.hlsl";
            uint64_t mtime = 0;
            std::vector<uint8_t> bytes;
            if (GetFileLastWriteTime(hlslPath, mtime) && ReadFileBytesW(hlslPath, bytes)) {
                if (CompileShadersFromSource(reinterpret_cast<const char*>(bytes.data()), bytes.size(), err)) {
                    lastShaderMtime = mtime;
                    usingExternalShader = true;
                    loadedExternal = true;
                }
            }
        }
        if (!loadedExternal) {
            if (!CompileShadersFromSource(kEmbeddedAnime3DRelightHLSL, std::strlen(kEmbeddedAnime3DRelightHLSL), err)) {
                return false;
            }
            usingExternalShader = false;
            lastShaderMtime = 0;
        }

        initialized = true;
        return true;
    }

    void MaybeHotReloadShader() {
        if (pluginDir.empty()) return;
        std::wstring hlslPath = pluginDir + L"\\Anime3DRelight_v2.hlsl";
        uint64_t mtime = 0;
        if (!GetFileLastWriteTime(hlslPath, mtime)) return;
        if (usingExternalShader && mtime == lastShaderMtime) return;
        std::vector<uint8_t> bytes;
        if (!ReadFileBytesW(hlslPath, bytes)) return;
        std::string errIgnored;
        if (CompileShadersFromSource(reinterpret_cast<const char*>(bytes.data()), bytes.size(), &errIgnored)) {
            lastShaderMtime = mtime;
            usingExternalShader = true;
        } else {
            lastShaderMtime = mtime;
        }
    }

    bool EnsureRenderTargets(int w, int h, DXGI_FORMAT desiredOutFmt) {
        const bool sizeChanged = (rtWidth != w || rtHeight != h || !depthV.tex);
        const bool outChanged  = (sizeChanged || outFmt != desiredOutFmt || !finalOut.tex || !stagingTex);

        if (sizeChanged) {
            InvalidateGeoCache();
            const DXGI_FORMAT fmt16 = DXGI_FORMAT_R16G16B16A16_FLOAT;
            if (!depthH.Create(device.Get(), w, h, fmt16)) return false;
            if (!depthV.Create(device.Get(), w, h, fmt16)) return false;
            if (!normalRT.Create(device.Get(), w, h, fmt16)) return false;
            if (!lightRaw.Create(device.Get(), w, h, fmt16)) return false;
            if (!lightDenoiseH.Create(device.Get(), w, h, fmt16)) return false;
            if (!lightDenoiseV.Create(device.Get(), w, h, fmt16)) return false;
            if (!hdrRT.Create(device.Get(), w, h, fmt16)) return false;
            if (!lightPassRT.Create(device.Get(), w, h, fmt16)) return false;

            int gw = std::max(1, w / 2);
            int gh = std::max(1, h / 2);
            for (int i = 0; i < 5; ++i) {
                if (!glowDown[i].Create(device.Get(), gw, gh, fmt16)) return false;
                if (i < 4 && !glowUp[i].Create(device.Get(), gw, gh, fmt16)) return false;
                gw = std::max(1, gw / 2);
                gh = std::max(1, gh / 2);
            }

            meshDSV.Reset();
            meshDepthTex.Reset();
            D3D11_TEXTURE2D_DESC dtd = {};
            dtd.Width = static_cast<UINT>(w);
            dtd.Height = static_cast<UINT>(h);
            dtd.MipLevels = 1;
            dtd.ArraySize = 1;
            dtd.Format = DXGI_FORMAT_D24_UNORM_S8_UINT;
            dtd.SampleDesc.Count = 1;
            dtd.Usage = D3D11_USAGE_DEFAULT;
            dtd.BindFlags = D3D11_BIND_DEPTH_STENCIL;
            if (FAILED(device->CreateTexture2D(&dtd, nullptr, &meshDepthTex))) return false;
            if (FAILED(device->CreateDepthStencilView(meshDepthTex.Get(), nullptr, &meshDSV))) return false;

            rtWidth = w;
            rtHeight = h;
        }

        if (outChanged) {
            if (!finalOut.Create(device.Get(), w, h, desiredOutFmt)) return false;
            stagingTex.Reset();
            D3D11_TEXTURE2D_DESC stdDesc = {};
            stdDesc.Width = static_cast<UINT>(w);
            stdDesc.Height = static_cast<UINT>(h);
            stdDesc.MipLevels = 1;
            stdDesc.ArraySize = 1;
            stdDesc.Format = desiredOutFmt;
            stdDesc.SampleDesc.Count = 1;
            stdDesc.Usage = D3D11_USAGE_STAGING;
            stdDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            if (FAILED(device->CreateTexture2D(&stdDesc, nullptr, &stagingTex))) return false;
            outFmt = desiredOutFmt;
        }
        return true;
    }

    void UpdateCB(const RelightCB& cb) {
        D3D11_MAPPED_SUBRESOURCE mapped = {};
        if (SUCCEEDED(ctx->Map(cbuffer.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
            std::memcpy(mapped.pData, &cb, sizeof(RelightCB));
            ctx->Unmap(cbuffer.Get(), 0);
        }
    }

    void ClearSRVs() {
        ID3D11ShaderResourceView* nulls[6] = {};
        ctx->PSSetShaderResources(0, 6, nulls);
        ctx->VSSetShaderResources(0, 2, nulls);
    }

    void SetViewport(int w, int h) {
        D3D11_VIEWPORT vp = {};
        vp.Width = static_cast<float>(w);
        vp.Height = static_cast<float>(h);
        vp.MaxDepth = 1.0f;
        ctx->RSSetViewports(1, &vp);
    }

    void DrawQuad(ID3D11PixelShader* ps, int w, int h,
                  ID3D11RenderTargetView* rtv0, ID3D11RenderTargetView* rtv1,
                  ID3D11ShaderResourceView* s0, ID3D11ShaderResourceView* s1 = nullptr,
                  ID3D11ShaderResourceView* s2 = nullptr, ID3D11ShaderResourceView* s3 = nullptr,
                  ID3D11ShaderResourceView* s4 = nullptr, ID3D11ShaderResourceView* s5 = nullptr) {
        ClearSRVs();
        ID3D11RenderTargetView* rtvs[2] = { rtv0, rtv1 };
        ctx->OMSetRenderTargets(rtv1 ? 2 : 1, rtvs, nullptr);
        ctx->OMSetDepthStencilState(dsDisabled.Get(), 0);
        SetViewport(w, h);

        ID3D11ShaderResourceView* srvs[6] = { s0, s1, s2, s3, s4, s5 };
        ctx->PSSetShaderResources(0, 6, srvs);
        ctx->IASetInputLayout(nullptr);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->VSSetShader(vsQuad.Get(), nullptr, 0);
        ctx->PSSetShader(ps, nullptr, 0);
        ctx->Draw(3, 0);
    }

    void ResetAll() {
        initialized = false;
        rtWidth = rtHeight = 0;
        outFmt = DXGI_FORMAT_UNKNOWN;
        InvalidateGeoCache();
        inputTex.Reset(); depthTex.Reset(); projTex.Reset();
        stagingTex.Reset(); meshDSV.Reset(); meshDepthTex.Reset();
        depthH.Reset(); depthV.Reset(); normalRT.Reset();
        lightRaw.Reset(); lightDenoiseH.Reset(); lightDenoiseV.Reset();
        hdrRT.Reset(); lightPassRT.Reset(); finalOut.Reset();
        for (int i = 0; i < 5; ++i) glowDown[i].Reset();
        for (int i = 0; i < 4; ++i) glowUp[i].Reset();
        meshVB.Reset(); meshIB.Reset();
        vsQuad.Reset(); vsMesh.Reset(); meshLayout.Reset();
        psDepthFilter.Reset(); psNormal.Reset(); psRelightRaw.Reset(); psLightDenoise.Reset();
        psShadeCompose.Reset(); psGlowExtract.Reset(); psKawaseDown.Reset(); psKawaseUp.Reset();
        psComposite.Reset(); psMesh3D.Reset();
        bsOpaque.Reset(); bsAdditive.Reset(); dsDisabled.Reset(); dsEnabled.Reset(); rsNoCull.Reset();
        sLinear.Reset(); sPoint.Reset(); cbuffer.Reset();
        ctx.Reset(); device.Reset();
    }
};

D3D11Relighter::D3D11Relighter() : impl_(new Impl()) {}
D3D11Relighter::~D3D11Relighter() {
    Shutdown();
    delete impl_;
}

D3D11Relighter& D3D11Relighter::Instance() {
    static D3D11Relighter instance;
    return instance;
}

void D3D11Relighter::SetPluginDirectory(const std::wstring& dirPath) {
    std::lock_guard<std::mutex> lock(impl_->mtx);
    impl_->pluginDir = dirPath;
}

void D3D11Relighter::Shutdown() {
    std::lock_guard<std::mutex> lock(impl_->mtx);
    impl_->ResetAll();
}

bool D3D11Relighter::RenderNative(
    const AEBufferView& input,
    const AEBufferView* depth,
    const AEBufferView* proj,
    const RelightParams& params,
    const AEOutBufferView& output,
    std::string* outError
) {
    if (input.width <= 0 || input.height <= 0 || !input.data || !output.data || output.width <= 0 || output.height <= 0) {
        if (outError) *outError = "Invalid render dimensions or buffers";
        return false;
    }

    std::lock_guard<std::mutex> lock(impl_->mtx);

    if (!impl_->EnsureDevice(outError)) return false;
    impl_->MaybeHotReloadShader();

    const int w = input.width;
    const int h = input.height;
    const DXGI_FORMAT desiredOutFmt = FormatForBpc(output.bpc);
    if (!impl_->EnsureRenderTargets(w, h, desiredOutFmt)) {
        if (outError) *outError = "EnsureRenderTargets failed";
        return false;
    }

    const bool useDepth = params.hasDepth && depth && depth->data && depth->width > 0 && depth->height > 0;
    const bool useProj  = params.hasProjection && proj && proj->data && proj->width > 0 && proj->height > 0;

    // Fast VRAM geometry cache check!
    const uint64_t inHash  = FingerprintBuffer(&input);
    const uint64_t depHash = useDepth ? FingerprintBuffer(depth) : 0;

    const bool inputChanged = (!impl_->inputTex.tex || impl_->cachedInputHash != inHash || impl_->cachedW != w || impl_->cachedH != h);
    const bool depthChanged = (useDepth != impl_->cachedHasDepth) ||
                              (useDepth && (!impl_->depthTex.tex || impl_->cachedDepthHash != depHash || params.depthMode != impl_->cachedDepthMode));

    if (inputChanged) {
        if (!impl_->inputTex.EnsureAndUpload(impl_->device.Get(), impl_->ctx.Get(), input)) {
            if (outError) *outError = "Input texture upload failed";
            return false;
        }
    }
    if (useDepth && depthChanged) {
        if (!impl_->depthTex.EnsureAndUpload(impl_->device.Get(), impl_->ctx.Get(), *depth)) {
            if (outError) *outError = "Depth texture upload failed";
            return false;
        }
    }
    if (useProj) {
        if (!impl_->projTex.EnsureAndUpload(impl_->device.Get(), impl_->ctx.Get(), *proj)) {
            if (outError) *outError = "Projection texture upload failed";
            return false;
        }
    }

    const bool needDepthFilter = !impl_->depthFilteredValid || inputChanged || depthChanged ||
                                 (std::fabs(impl_->cachedDepthSmooth - params.depthSmooth) > 1e-4f);
    const bool needNormalCalc  = needDepthFilter || !impl_->normalValid ||
                                 (std::fabs(impl_->cachedReliefScale - params.reliefScale) > 1e-4f);

    auto* ctx = impl_->ctx.Get();
    ID3D11Buffer* cbs[1] = { impl_->cbuffer.Get() };
    ID3D11SamplerState* samplers[2] = { impl_->sLinear.Get(), impl_->sPoint.Get() };
    ctx->VSSetConstantBuffers(0, 1, cbs);
    ctx->PSSetConstantBuffers(0, 1, cbs);
    ctx->VSSetSamplers(0, 2, samplers);
    ctx->PSSetSamplers(0, 2, samplers);
    ctx->RSSetState(impl_->rsNoCull.Get());
    float blendFactor[4] = { 0, 0, 0, 0 };
    ctx->OMSetBlendState(impl_->bsOpaque.Get(), blendFactor, 0xFFFFFFFF);

    const float aspect = static_cast<float>(w) / static_cast<float>(h);

    RelightCB cb = {};
    cb.uResolution[0]   = static_cast<float>(w);
    cb.uResolution[1]   = static_cast<float>(h);
    cb.uTexelSize[0]    = 1.0f / static_cast<float>(w);
    cb.uTexelSize[1]    = 1.0f / static_cast<float>(h);
    cb.uAspect          = aspect;
    cb.uReliefScale     = params.reliefScale;
    cb.uViewMode        = params.viewMode;
    cb.uLightType       = params.lights[0].lightType;
    cb.uHasDepth        = useDepth ? 1 : 0;
    cb.uHasProjection   = useProj ? 1 : 0;

    cb.uLightPos[0]     = params.lights[0].pos[0];
    cb.uLightPos[1]     = params.lights[0].pos[1];
    cb.uLightPos[2]     = params.lights[0].pos[2];
    cb.uLightIntensity  = params.lights[0].intensity;

    cb.uLightColor[0]   = params.lights[0].color[0];
    cb.uLightColor[1]   = params.lights[0].color[1];
    cb.uLightColor[2]   = params.lights[0].color[2];
    cb.uLightFalloff    = params.lights[0].falloff;

    cb.uSpotAngle       = params.lights[0].spotAngleRad;
    cb.uSpotSoftness    = params.lights[0].spotSoftness;
    cb.uStripeFreq      = params.stripeFreq;
    cb.uStripeAngle     = params.stripeAngleRad;
    cb.uStripeWidth     = params.lights[0].stripeWidth;

    cb.uGoboScale       = params.lights[0].goboScale;
    cb.uGoboAngle       = params.goboAngleRad;
    cb.uShowSourceOrb   = params.showSourceOrb ? 1 : 0;

    // Pack active lights for 3D Mesh view indicators
    int activeLightIndices[kMaxRelightLights] = {};
    int activeLightCount = 0;
    for (int k = 0; k < kMaxRelightLights; ++k) {
        const auto& L = params.lights[k];
        const bool isActive = L.enabled && (L.intensity > 1e-4f);
        cb.uAllLightPos[k][0]   = L.pos[0];
        cb.uAllLightPos[k][1]   = L.pos[1];
        cb.uAllLightPos[k][2]   = L.pos[2];
        cb.uAllLightPos[k][3]   = isActive ? 1.0f : 0.0f;
        cb.uAllLightColor[k][0] = L.color[0];
        cb.uAllLightColor[k][1] = L.color[1];
        cb.uAllLightColor[k][2] = L.color[2];
        cb.uAllLightColor[k][3] = L.intensity;
        if (isActive) {
            activeLightIndices[activeLightCount++] = k;
        }
    }
    cb.uActiveLightCount = activeLightCount;
    cb.uLightPassMode    = 0;
    cb.uRimSharpness     = params.rimSharpness;
    cb.uTransparentBG    = params.transparentBg ? 1 : 0;

    cb.uDepthSmooth     = params.depthSmooth;
    cb.uLightBlur       = params.lightBlur;
    cb.uShadowStrength  = params.shadowStrength;
    cb.uShadowSoftness  = params.shadowSoftness;
    cb.uShadowThickness = params.shadowThickness;

    cb.uLightContrast   = params.lightContrast;
    cb.uTintStrength    = params.tintStrength;
    cb.uAmbientBase     = params.ambientBase;
    cb.uRimStrength     = params.rimStrength;

    cb.uGlowIntensity   = params.glowIntensity;
    cb.uGlowSpread      = params.glowSpread;
    cb.uGlowThreshold   = params.glowThreshold;
    cb.uGlowWeight      = 0.85f;
    BuildMeshMVP(cb.uMVP, aspect, params.meshYawDeg, params.meshPitchDeg);

    cb.uInScale         = InputScaleForBpc(input.bpc);
    cb.uOutScale        = OutputScaleForBpc(output.bpc);
    cb.uDepthScale      = useDepth ? InputScaleForBpc(depth->bpc) : 1.0f;
    cb.uProjScale       = useProj  ? InputScaleForBpc(proj->bpc)  : 1.0f;
    cb.uDepthSize[0]    = useDepth ? static_cast<float>(depth->width)  : static_cast<float>(w);
    cb.uDepthSize[1]    = useDepth ? static_cast<float>(depth->height) : static_cast<float>(h);
    cb.uDepthMode       = useDepth ? params.depthMode : 0;
    cb.uSwizzleOutput   = 1;

    // ---- Pass 1A & 1B: Dual-Scale Depth Filter (VRAM-cached!) ----
    if (needDepthFilter) {
        cb.uIsFirstDepthPass = 1;
        cb.uPassDir[0] = 1.0f; cb.uPassDir[1] = 0.0f;
        impl_->UpdateCB(cb);
        impl_->DrawQuad(
            impl_->psDepthFilter.Get(), w, h,
            impl_->depthH.rtv.Get(), nullptr,
            impl_->inputTex.srv.Get(), useDepth ? impl_->depthTex.srv.Get() : nullptr
        );

        cb.uIsFirstDepthPass = 0;
        cb.uPassDir[0] = 0.0f; cb.uPassDir[1] = 1.0f;
        impl_->UpdateCB(cb);
        impl_->DrawQuad(
            impl_->psDepthFilter.Get(), w, h,
            impl_->depthV.rtv.Get(), nullptr,
            impl_->inputTex.srv.Get(), impl_->depthH.srv.Get()
        );

        impl_->cachedInputHash   = inHash;
        impl_->cachedDepthHash   = depHash;
        impl_->cachedW           = w;
        impl_->cachedH           = h;
        impl_->cachedHasDepth    = useDepth;
        impl_->cachedDepthMode   = params.depthMode;
        impl_->cachedDepthSmooth = params.depthSmooth;
        impl_->depthFilteredValid = true;
    } else {
        impl_->UpdateCB(cb);
    }

    // ---- Pass 2: C1-Smooth Macro Normal + Crevice AO (VRAM-cached!) ----
    const bool viewNeedsNormal = (params.viewMode != 2);
    if (viewNeedsNormal && needNormalCalc) {
        impl_->DrawQuad(
            impl_->psNormal.Get(), w, h,
            impl_->normalRT.rtv.Get(), nullptr,
            impl_->depthV.srv.Get()
        );
        impl_->cachedReliefScale = params.reliefScale;
        impl_->normalValid = true;
    }

    const bool needLighting = (params.viewMode == 0 || params.viewMode == 1 || params.viewMode == 4);
    if (needLighting) {
        if (activeLightCount == 0) {
            // All lights disabled: write clean ambient dark base so no stale frame lingers in hdrRT/lightPassRT
            cb.uLightPassMode = 2;
            impl_->UpdateCB(cb);
            ctx->OMSetBlendState(impl_->bsOpaque.Get(), blendFactor, 0xFFFFFFFF);
            impl_->DrawQuad(
                impl_->psShadeCompose.Get(), w, h,
                impl_->hdrRT.rtv.Get(), impl_->lightPassRT.rtv.Get(),
                impl_->inputTex.srv.Get(), impl_->depthV.srv.Get(), impl_->lightDenoiseV.srv.Get()
            );
        } else {
            for (int idx = 0; idx < activeLightCount; ++idx) {
                const auto& L = params.lights[activeLightIndices[idx]];
                cb.uLightType      = L.lightType;
                cb.uLightPos[0]    = L.pos[0];
                cb.uLightPos[1]    = L.pos[1];
                cb.uLightPos[2]    = L.pos[2];
                cb.uLightIntensity = L.intensity;
                cb.uLightColor[0]  = L.color[0];
                cb.uLightColor[1]  = L.color[1];
                cb.uLightColor[2]  = L.color[2];
                cb.uLightFalloff   = L.falloff;
                cb.uSpotAngle      = L.spotAngleRad;
                cb.uSpotSoftness   = L.spotSoftness;
                cb.uStripeWidth    = L.stripeWidth;
                cb.uGoboScale      = L.goboScale;
                cb.uLightPassMode  = (idx == 0) ? 0 : 1;

                // ---- Pass 3: 44-Step Shadow Raymarch + Per-Light Shading ----
                ctx->OMSetBlendState(impl_->bsOpaque.Get(), blendFactor, 0xFFFFFFFF);
                impl_->UpdateCB(cb);
                impl_->DrawQuad(
                    impl_->psRelightRaw.Get(), w, h,
                    impl_->lightRaw.rtv.Get(), nullptr,
                    impl_->depthV.srv.Get(), impl_->normalRT.srv.Get(),
                    (useProj && L.lightType == 3) ? impl_->projTex.srv.Get() : nullptr
                );

                // ---- Pass 4A & 4B: Per-Light Depth-Aware Denoise + 1px AA ----
                cb.uPassDir[0] = 1.0f; cb.uPassDir[1] = 0.0f;
                impl_->UpdateCB(cb);
                impl_->DrawQuad(
                    impl_->psLightDenoise.Get(), w, h,
                    impl_->lightDenoiseH.rtv.Get(), nullptr,
                    impl_->lightRaw.srv.Get(), impl_->depthV.srv.Get()
                );

                cb.uPassDir[0] = 0.0f; cb.uPassDir[1] = 1.0f;
                impl_->UpdateCB(cb);
                impl_->DrawQuad(
                    impl_->psLightDenoise.Get(), w, h,
                    impl_->lightDenoiseV.rtv.Get(), nullptr,
                    impl_->lightDenoiseH.srv.Get(), impl_->depthV.srv.Get()
                );

                // ---- Pass 5: Anime Luma-Matte Shade Compose (Opaque on 1st light, Additive HDR on 2nd/3rd!) ----
                ctx->OMSetBlendState((idx == 0) ? impl_->bsOpaque.Get() : impl_->bsAdditive.Get(), blendFactor, 0xFFFFFFFF);
                impl_->DrawQuad(
                    impl_->psShadeCompose.Get(), w, h,
                    impl_->hdrRT.rtv.Get(), impl_->lightPassRT.rtv.Get(),
                    impl_->inputTex.srv.Get(), impl_->depthV.srv.Get(), impl_->lightDenoiseV.srv.Get()
                );
            }
            ctx->OMSetBlendState(impl_->bsOpaque.Get(), blendFactor, 0xFFFFFFFF);
        }
    }

    const bool needGlow = (params.viewMode == 0 || params.viewMode == 4);
    if (needGlow) {
        impl_->DrawQuad(
            impl_->psGlowExtract.Get(), impl_->glowDown[0].width, impl_->glowDown[0].height,
            impl_->glowDown[0].rtv.Get(), nullptr,
            impl_->hdrRT.srv.Get()
        );
        for (int i = 1; i < 5; ++i) {
            cb.uHalfPixel[0] = 0.5f / static_cast<float>(impl_->glowDown[i - 1].width);
            cb.uHalfPixel[1] = 0.5f / static_cast<float>(impl_->glowDown[i - 1].height);
            impl_->UpdateCB(cb);
            impl_->DrawQuad(
                impl_->psKawaseDown.Get(), impl_->glowDown[i].width, impl_->glowDown[i].height,
                impl_->glowDown[i].rtv.Get(), nullptr,
                impl_->glowDown[i - 1].srv.Get()
            );
        }
        for (int i = 3; i >= 0; --i) {
            auto& src = (i == 3) ? impl_->glowDown[4] : impl_->glowUp[i + 1];
            cb.uHalfPixel[0] = 0.5f / static_cast<float>(src.width);
            cb.uHalfPixel[1] = 0.5f / static_cast<float>(src.height);
            cb.uGlowWeight = 0.85f;
            impl_->UpdateCB(cb);
            impl_->DrawQuad(
                impl_->psKawaseUp.Get(), impl_->glowUp[i].width, impl_->glowUp[i].height,
                impl_->glowUp[i].rtv.Get(), nullptr,
                src.srv.Get(), impl_->glowDown[i].srv.Get()
            );
        }
    }

    if (params.viewMode == 4) {
        impl_->ClearSRVs();
        ID3D11RenderTargetView* rtvs[1] = { impl_->finalOut.rtv.Get() };
        ctx->OMSetRenderTargets(1, rtvs, impl_->meshDSV.Get());
        ctx->OMSetDepthStencilState(impl_->dsEnabled.Get(), 0);
        impl_->SetViewport(w, h);

        const float clearCol[4] = {
            params.transparentBg ? 0.0f : (1.0f * cb.uOutScale),
            params.transparentBg ? 0.0f : (0.03f * cb.uOutScale),
            params.transparentBg ? 0.0f : (0.04f * cb.uOutScale),
            params.transparentBg ? 0.0f : (0.06f * cb.uOutScale)
        };
        ctx->ClearRenderTargetView(impl_->finalOut.rtv.Get(), clearCol);
        ctx->ClearDepthStencilView(impl_->meshDSV.Get(), D3D11_CLEAR_DEPTH, 1.0f, 0);

        ID3D11ShaderResourceView* vsSrvs[1] = { impl_->depthV.srv.Get() };
        ctx->VSSetShaderResources(0, 1, vsSrvs);
        ID3D11ShaderResourceView* psSrvs[4] = {
            nullptr, impl_->hdrRT.srv.Get(), impl_->glowUp[0].srv.Get(), impl_->normalRT.srv.Get()
        };
        ctx->PSSetShaderResources(0, 4, psSrvs);

        UINT stride = sizeof(float) * 2;
        UINT offset = 0;
        ID3D11Buffer* vbs[1] = { impl_->meshVB.Get() };
        ctx->IASetInputLayout(impl_->meshLayout.Get());
        ctx->IASetVertexBuffers(0, 1, vbs, &stride, &offset);
        ctx->IASetIndexBuffer(impl_->meshIB.Get(), DXGI_FORMAT_R32_UINT, 0);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->VSSetShader(impl_->vsMesh.Get(), nullptr, 0);
        ctx->PSSetShader(impl_->psMesh3D.Get(), nullptr, 0);
        ctx->DrawIndexed(impl_->meshIndexCount, 0, 0);
    } else {
        impl_->DrawQuad(
            impl_->psComposite.Get(), w, h,
            impl_->finalOut.rtv.Get(), nullptr,
            impl_->inputTex.srv.Get(),
            impl_->hdrRT.srv.Get(),
            impl_->glowUp[0].srv.Get(),
            impl_->lightPassRT.srv.Get(),
            impl_->depthV.srv.Get(),
            impl_->normalRT.srv.Get()
        );
    }

    ID3D11RenderTargetView* nullRTVs[2] = {};
    ctx->OMSetRenderTargets(2, nullRTVs, nullptr);
    impl_->ClearSRVs();

    // Direct GPU -> CPU readback in native AE ARGB pixel format (ZERO CPU pixel loops!)
    ctx->CopyResource(impl_->stagingTex.Get(), impl_->finalOut.tex.Get());
    D3D11_MAPPED_SUBRESOURCE mapped = {};
    HRESULT hr = ctx->Map(impl_->stagingTex.Get(), 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr)) {
        if (outError) *outError = "Map(stagingTex) failed";
        return false;
    }

    const size_t bpp = BytesPerPixelForBpc(output.bpc);
    const uint8_t* srcBase = static_cast<const uint8_t*>(mapped.pData);
    uint8_t* dstBase = static_cast<uint8_t*>(output.data);

    if (output.offsetX == 0 && output.offsetY == 0 && output.width == w && output.height == h) {
        const size_t copyBytes = static_cast<size_t>(w) * bpp;
        if (output.rowBytes == static_cast<ptrdiff_t>(mapped.RowPitch) && output.rowBytes == static_cast<ptrdiff_t>(copyBytes)) {
            std::memcpy(dstBase, srcBase, copyBytes * static_cast<size_t>(h));
        } else {
            for (int y = 0; y < h; ++y) {
                std::memcpy(
                    dstBase + static_cast<ptrdiff_t>(y) * output.rowBytes,
                    srcBase + static_cast<size_t>(y) * mapped.RowPitch,
                    copyBytes
                );
            }
        }
    } else {
        for (int dy = 0; dy < output.height; ++dy) {
            const int sy = std::max(0, std::min(h - 1, dy + output.offsetY));
            const uint8_t* srow = srcBase + static_cast<size_t>(sy) * mapped.RowPitch;
            uint8_t* drow = dstBase + static_cast<ptrdiff_t>(dy) * output.rowBytes;
            if (output.offsetX >= 0 && output.offsetX + output.width <= w) {
                std::memcpy(drow, srow + static_cast<size_t>(output.offsetX) * bpp, static_cast<size_t>(output.width) * bpp);
            } else {
                for (int dx = 0; dx < output.width; ++dx) {
                    const int sx = std::max(0, std::min(w - 1, dx + output.offsetX));
                    std::memcpy(drow + static_cast<size_t>(dx) * bpp, srow + static_cast<size_t>(sx) * bpp, bpp);
                }
            }
        }
    }

    ctx->Unmap(impl_->stagingTex.Get(), 0);
    return true;
}
