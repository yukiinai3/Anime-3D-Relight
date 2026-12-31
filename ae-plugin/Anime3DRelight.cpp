#include "Anime3DRelight.h"
#include "D3D11Relighter.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

constexpr float kPi = 3.14159265358979323846f;
constexpr float kDeg2Rad = kPi / 180.0f;

// ============================================================================
// Built-in 16-bit Depth Cache Reader (.a3d) — ZERO AE Depth Layer needed!
// Format: 32-byte header + frameCount * width * height * uint16_t [0..65535]
// Stored at: %LOCALAPPDATA%\Anime3DRelight\caches\cache_<id>.a3d
// ============================================================================
#pragma pack(push, 1)
struct A3DHeader {
    uint32_t magic;      // 0x44334144 ('DA3D')
    uint32_t version;    // 1
    uint32_t width;
    uint32_t height;
    uint32_t frameCount;
    float    fps;
    float    startSec;
    uint32_t reserved;
};
#pragma pack(pop)
static_assert(sizeof(A3DHeader) == 32, "A3DHeader must be 32 bytes");

struct DepthCacheEntry {
    int32_t  id         = 0;
    uint32_t width      = 0;
    uint32_t height     = 0;
    uint32_t frameCount = 0;
    float    fps        = 24.0f;
    float    startSec   = 0.0f;
    uint64_t fileMtime  = 0;
    std::vector<uint16_t> pixels; // contiguous [frameCount * width * height]
};

class DepthCacheStore {
public:
    static DepthCacheStore& Instance() {
        static DepthCacheStore s;
        return s;
    }

    std::shared_ptr<DepthCacheEntry> Get(int32_t cacheId) {
        if (cacheId <= 0) return nullptr;
        wchar_t envBuf[MAX_PATH] = {};
        DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", envBuf, MAX_PATH);
        if (n == 0 || n >= MAX_PATH) return nullptr;

        const std::wstring baseAppDir = std::wstring(envBuf, n) + L"\\Anime3DRelight";
        const std::wstring fileName   = L"cache_" + std::to_wstring(cacheId) + L".a3d";

        // Build search order: 1) user-configured custom save folder (cache_dir.txt), 2) default %LOCALAPPDATA%\Anime3DRelight\caches
        std::vector<std::wstring> candidates;
        std::wstring customDir = ReadCustomCacheDirW(baseAppDir);
        if (!customDir.empty()) {
            candidates.push_back(customDir + L"\\" + fileName);
        }
        candidates.push_back(baseAppDir + L"\\caches\\" + fileName);

        std::wstring path;
        WIN32_FILE_ATTRIBUTE_DATA fad = {};
        for (const auto& cand : candidates) {
            if (GetFileAttributesExW(cand.c_str(), GetFileExInfoStandard, &fad)) {
                path = cand;
                break;
            }
        }
        if (path.empty()) return nullptr;

        ULARGE_INTEGER uli;
        uli.LowPart  = fad.ftLastWriteTime.dwLowDateTime;
        uli.HighPart = fad.ftLastWriteTime.dwHighDateTime;
        const uint64_t mtime = uli.QuadPart;

        {
            std::lock_guard<std::mutex> lk(mtx_);
            auto it = map_.find(cacheId);
            if (it != map_.end() && it->second && it->second->fileMtime == mtime) {
                return it->second;
            }
        }

        // Load from disk outside lock
        HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h == INVALID_HANDLE_VALUE) return nullptr;

        A3DHeader hdr = {};
        DWORD br = 0;
        if (!ReadFile(h, &hdr, sizeof(hdr), &br, nullptr) || br != sizeof(hdr) || hdr.magic != 0x44334144u || hdr.version != 1) {
            CloseHandle(h);
            return nullptr;
        }
        if (hdr.width == 0 || hdr.height == 0 || hdr.frameCount == 0 || hdr.width > 4096 || hdr.height > 4096 || hdr.frameCount > 10000) {
            CloseHandle(h);
            return nullptr;
        }

        const size_t totalPixels = static_cast<size_t>(hdr.frameCount) * hdr.width * hdr.height;
        const size_t totalBytes  = totalPixels * sizeof(uint16_t);
        auto entry = std::make_shared<DepthCacheEntry>();
        entry->id         = cacheId;
        entry->width      = hdr.width;
        entry->height     = hdr.height;
        entry->frameCount = hdr.frameCount;
        entry->fps        = (hdr.fps > 1.0f && hdr.fps <= 120.0f) ? hdr.fps : 24.0f;
        entry->startSec   = hdr.startSec;
        entry->fileMtime  = mtime;
        entry->pixels.resize(totalPixels);

        size_t offset = 0;
        uint8_t* dst = reinterpret_cast<uint8_t*>(entry->pixels.data());
        bool readOk = true;
        while (offset < totalBytes) {
            DWORD chunk = static_cast<DWORD>(std::min<size_t>(totalBytes - offset, 64 * 1024 * 1024));
            DWORD got = 0;
            if (!ReadFile(h, dst + offset, chunk, &got, nullptr) || got == 0) {
                readOk = false;
                break;
            }
            offset += got;
        }
        CloseHandle(h);
        if (!readOk) return nullptr;

        std::lock_guard<std::mutex> lk(mtx_);
        if (map_.size() >= 4 && map_.find(cacheId) == map_.end()) {
            map_.clear(); // Keep memory bounded (< ~120 MB)
        }
        map_[cacheId] = entry;
        return entry;
    }

    void RememberLayerCache(uint32_t layerId, int32_t cacheId) {
        if (layerId == 0 || cacheId <= 0) return;
        std::lock_guard<std::mutex> lk(mtx_);
        layerToCache_[layerId] = cacheId;
    }

    int32_t RecallLayerCache(uint32_t layerId) {
        if (layerId == 0) return 0;
        std::lock_guard<std::mutex> lk(mtx_);
        auto it = layerToCache_.find(layerId);
        return (it != layerToCache_.end()) ? it->second : 0;
    }

    void Clear() {
        std::lock_guard<std::mutex> lk(mtx_);
        map_.clear();
        layerToCache_.clear();
    }

private:
    static std::wstring ReadCustomCacheDirW(const std::wstring& baseAppDir) {
        const std::wstring cfgPath = baseAppDir + L"\\cache_dir.txt";
        HANDLE h = CreateFileW(cfgPath.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h == INVALID_HANDLE_VALUE) return {};
        char buf[2048] = {};
        DWORD br = 0;
        BOOL ok = ReadFile(h, buf, sizeof(buf) - 1, &br, nullptr);
        CloseHandle(h);
        if (!ok || br == 0) return {};

        std::string utf8(buf, br);
        // Strip optional UTF-8 BOM
        if (utf8.size() >= 3 && (unsigned char)utf8[0] == 0xEF && (unsigned char)utf8[1] == 0xBB && (unsigned char)utf8[2] == 0xBF) {
            utf8.erase(0, 3);
        }
        // Take first line & trim whitespace / trailing slashes
        size_t nl = utf8.find_first_of("\r\n");
        if (nl != std::string::npos) utf8.resize(nl);
        while (!utf8.empty() && (utf8.back() == ' ' || utf8.back() == '\t' || utf8.back() == '\\' || utf8.back() == '/')) {
            utf8.pop_back();
        }
        size_t lead = utf8.find_first_not_of(" \t");
        if (lead == std::string::npos) return {};
        utf8.erase(0, lead);
        if (utf8.empty()) return {};

        int wlen = MultiByteToWideChar(CP_UTF8, 0, utf8.c_str(), (int)utf8.size(), nullptr, 0);
        if (wlen <= 0) return {};
        std::wstring out(wlen, L'\0');
        MultiByteToWideChar(CP_UTF8, 0, utf8.c_str(), (int)utf8.size(), &out[0], wlen);
        return out;
    }

    std::mutex mtx_;
    std::unordered_map<int32_t, std::shared_ptr<DepthCacheEntry>> map_;
    std::unordered_map<uint32_t, int32_t> layerToCache_;
};

template <typename SuiteT>
class SuiteGuard {
public:
    SuiteGuard(const SPBasicSuite* basic, const char* name, int32_t ver)
        : basic_(basic), name_(name), ver_(ver) {
        if (basic_) {
            const void* p = nullptr;
            if (basic_->AcquireSuite(name_, ver_, &p) == kSPNoError && p) {
                suite_ = static_cast<const SuiteT*>(p);
            }
        }
    }
    ~SuiteGuard() {
        if (basic_ && suite_) {
            basic_->ReleaseSuite(name_, ver_);
        }
    }
    const SuiteT* get() const { return suite_; }
    explicit operator bool() const { return suite_ != nullptr; }
    const SuiteT* operator->() const { return suite_; }
private:
    const SPBasicSuite* basic_ = nullptr;
    const char* name_ = nullptr;
    int32_t ver_ = 0;
    const SuiteT* suite_ = nullptr;
};

static uint32_t GetCurrentEffectLayerID(PF_InData* in_data) {
    if (!in_data || !in_data->pica_basicP || !in_data->effect_ref) return 0;
    SuiteGuard<AEGP_PFInterfaceSuite1> pfIf(in_data->pica_basicP, kAEGPPFInterfaceSuite, kAEGPPFInterfaceSuiteVersion1);
    SuiteGuard<AEGP_LayerSuite8>       layerS(in_data->pica_basicP, kAEGPLayerSuite, kAEGPLayerSuiteVersion8);
    if (!pfIf || !layerS) return 0;
    AEGP_LayerH lh = nullptr;
    if (pfIf->AEGP_GetEffectLayer(in_data->effect_ref, &lh) != A_Err_NONE || !lh) return 0;
    AEGP_LayerIDVal lid = 0;
    if (layerS->AEGP_GetLayerID(lh, &lid) != A_Err_NONE) return 0;
    return static_cast<uint32_t>(lid);
}

static std::wstring GetPluginDirectoryW() {
    HMODULE hMod = nullptr;
    if (!GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            reinterpret_cast<LPCWSTR>(&EffectMain),
            &hMod)) {
        return L"";
    }
    wchar_t buf[MAX_PATH] = {};
    DWORD n = GetModuleFileNameW(hMod, buf, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return L"";
    std::wstring path(buf, n);
    size_t pos = path.find_last_of(L"\\/");
    return (pos == std::wstring::npos) ? L"" : path.substr(0, pos);
}

static bool ReadLangPrefFromFile(const std::wstring& path, bool& outZh) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    char buf[32] = {};
    DWORD br = 0;
    BOOL ok = ReadFile(h, buf, sizeof(buf) - 1, &br, nullptr);
    CloseHandle(h);
    if (!ok || br == 0) return false;
    std::string s(buf, br);
    for (char& c : s) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    if (s.find("en") != std::string::npos) { outZh = false; return true; }
    if (s.find("zh") != std::string::npos || s.find("cn") != std::string::npos) { outZh = true; return true; }
    return false;
}

static AEGP_PluginID gAegpPluginId = 0;

static void GetHostAEVersion(uint32_t& outMajor, uint32_t& outMinor) {
    static std::once_flag sOnce;
    static uint32_t sMajor = 0;
    static uint32_t sMinor = 0;
    std::call_once(sOnce, []() {
        wchar_t exePath[MAX_PATH] = {};
        DWORD n = GetModuleFileNameW(nullptr, exePath, MAX_PATH);
        if (n == 0 || n >= MAX_PATH) return;
        DWORD dummy = 0;
        DWORD sz = GetFileVersionInfoSizeW(exePath, &dummy);
        if (sz == 0) return;
        std::vector<uint8_t> buf(sz);
        if (!GetFileVersionInfoW(exePath, 0, sz, buf.data())) return;
        VS_FIXEDFILEINFO* ffi = nullptr;
        UINT ffiLen = 0;
        if (VerQueryValueW(buf.data(), L"\\", reinterpret_cast<LPVOID*>(&ffi), &ffiLen) && ffi && ffiLen >= sizeof(VS_FIXEDFILEINFO)) {
            sMajor = HIWORD(ffi->dwProductVersionMS);
            sMinor = LOWORD(ffi->dwProductVersionMS);
        }
    });
    outMajor = sMajor;
    outMinor = sMinor;
}

static bool HostExpectsUtf8Strings() {
    if (GetACP() == CP_UTF8) return true;
    uint32_t maj = 0, min = 0;
    GetHostAEVersion(maj, min);
    // Adobe After Effects 26.2+ switched legacy PF_ParamDef string decoding to UTF-8 on Windows
    return (maj == 26 && min >= 2);
}

static bool ShouldUseChineseUI() {
    const UINT acp = GetACP();
    const bool utf8Host = HostExpectsUtf8Strings();
    // On legacy AE (< 26.2) with non-Chinese/non-UTF8 system codepage, GBK cannot be represented cleanly
    const bool canRenderChinese = utf8Host || (acp == 936);

    bool zh = false;
    // 1. Check user override in %LOCALAPPDATA%\Anime3DRelight\language.txt (set by CEP toggle or installer)
    wchar_t envBuf[MAX_PATH] = {};
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", envBuf, MAX_PATH);
    if (n > 0 && n < MAX_PATH) {
        if (ReadLangPrefFromFile(std::wstring(envBuf, n) + L"\\Anime3DRelight\\language.txt", zh)) {
            return zh && canRenderChinese;
        }
    }
    // 2. Check language.txt next to Anime3DRelight.aex
    std::wstring pdir = GetPluginDirectoryW();
    if (!pdir.empty()) {
        if (ReadLangPrefFromFile(pdir + L"\\language.txt", zh)) {
            return zh && canRenderChinese;
        }
    }
    // 3. Auto-detect Chinese Windows (CP936 or Simplified Chinese UI when host supports it)
    const LANGID lang = GetUserDefaultUILanguage();
    return canRenderChinese && (acp == 936 || (lang & 0xFF) == LANG_CHINESE);
}

// Convert UTF-16 Chinese literal to the exact encoding expected by the running AE host:
// - UTF-8 on AE 26.2+ or Windows UTF-8 Beta (fixes blank labels & "ͶӰͼ" mojibake in AE 26.x Timeline!)
// - System ANSI (GBK / CP936) on AE 2021 - 26.1
static std::string ToAEHostStr(const wchar_t* wstr, bool useUtf8, bool& ok) {
    ok = false;
    if (!wstr) return "";
    const UINT cp = useUtf8 ? CP_UTF8 : CP_ACP;
    const DWORD flags = useUtf8 ? 0 : WC_NO_BEST_FIT_CHARS;
    BOOL usedDefault = FALSE;
    int needed = WideCharToMultiByte(cp, flags, wstr, -1, nullptr, 0, nullptr, useUtf8 ? nullptr : &usedDefault);
    if (needed <= 1 || (!useUtf8 && usedDefault)) return "";
    std::string out(static_cast<size_t>(needed - 1), '\0');
    WideCharToMultiByte(cp, flags, wstr, -1, &out[0], needed - 1, nullptr, nullptr);
    ok = true;
    return out;
}

static const char* LocStr(bool zh, const wchar_t* zhW, const char* enA) {
    if (!zh) return enA;
    bool ok = false;
    std::string encoded = ToAEHostStr(zhW, HostExpectsUtf8Strings(), ok);
    if (!ok || encoded.empty()) return enA;
    // Use std::deque (NEVER reallocates/moves existing elements!) so AE popup/button namesptr pointers stay valid forever!
    static std::mutex sMtx;
    static std::deque<std::string> sPool;
    std::lock_guard<std::mutex> lk(sMtx);
    sPool.push_back(std::move(encoded));
    return sPool.back().c_str();
}

static inline float Clamp01(float v) {
    return (v < 0.0f) ? 0.0f : ((v > 1.0f) ? 1.0f : v);
}

static int BpcFromPixelFormat(PF_PixelFormat fmt) {
    if (fmt == PF_PixelFormat_ARGB128) return 32;
    if (fmt == PF_PixelFormat_ARGB64)  return 16;
    return 8;
}

// Instant 16-sample check (< 0.002 ms) to detect RG-packed 16-bit PNG vs normal grayscale depth video
static bool DetectDepthRGPacked(const PF_EffectWorld* world, PF_PixelFormat fmt) {
    if (!world || !world->data || world->width <= 0 || world->height <= 0) return false;
    const uint8_t* base = reinterpret_cast<const uint8_t*>(world->data);
    const ptrdiff_t rb = world->rowbytes;
    const int stepY = std::max(1, world->height / 8);
    const int stepX = std::max(1, world->width / 8);
    int rgVotes = 0;

    for (int y = stepY / 2; y < world->height; y += stepY) {
        const uint8_t* row = base + static_cast<ptrdiff_t>(y) * rb;
        for (int x = stepX / 2; x < world->width; x += stepX) {
            float r = 0, g = 0, b = 0;
            if (fmt == PF_PixelFormat_ARGB128) {
                const PF_PixelFloat* p = reinterpret_cast<const PF_PixelFloat*>(row) + x;
                r = p->red; g = p->green; b = p->blue;
            } else if (fmt == PF_PixelFormat_ARGB64) {
                const PF_Pixel16* p = reinterpret_cast<const PF_Pixel16*>(row) + x;
                r = p->red / 32768.0f; g = p->green / 32768.0f; b = p->blue / 32768.0f;
            } else {
                const PF_Pixel8* p = reinterpret_cast<const PF_Pixel8*>(row) + x;
                r = p->red / 255.0f; g = p->green / 255.0f; b = p->blue / 255.0f;
            }
            if (std::fabs(r - b) < 0.008f && std::fabs(r - g) > 0.015f) {
                if (++rgVotes >= 4) return true;
            }
        }
    }
    return false;
}

// Reads up to 3 active AE 3D Light layers in the parent composition (compatible AE 2021-2026+)
static bool SampleAE3DLights(
    PF_InData* in_data,
    int layerWidth,
    int layerHeight,
    RelightParams& rp
) {
    if (!in_data->pica_basicP || !in_data->effect_ref) return false;

    SuiteGuard<AEGP_PFInterfaceSuite1> pfIf(in_data->pica_basicP, kAEGPPFInterfaceSuite, kAEGPPFInterfaceSuiteVersion1);
    SuiteGuard<AEGP_LayerSuite8>       layerS(in_data->pica_basicP, kAEGPLayerSuite, kAEGPLayerSuiteVersion8);
    SuiteGuard<AEGP_StreamSuite5>      streamS(in_data->pica_basicP, kAEGPStreamSuite, kAEGPStreamSuiteVersion5);
    SuiteGuard<AEGP_LightSuite2>       lightS(in_data->pica_basicP, kAEGPLightSuite, kAEGPLightSuiteVersion2);
    if (!pfIf || !layerS || !streamS) return false;

    AEGP_LayerH effectLayer = nullptr;
    AEGP_CompH compH = nullptr;
    if (pfIf->AEGP_GetEffectLayer(in_data->effect_ref, &effectLayer) != A_Err_NONE || !effectLayer) return false;
    if (layerS->AEGP_GetLayerParentComp(effectLayer, &compH) != A_Err_NONE || !compH) return false;

    A_Time compTime = { 0, 1 };
    if (pfIf->AEGP_ConvertEffectToCompTime(in_data->effect_ref, in_data->current_time, in_data->time_scale, &compTime) != A_Err_NONE) {
        compTime.value = in_data->current_time;
        compTime.scale = (in_data->time_scale > 0) ? in_data->time_scale : 1;
    }

    A_long numLayers = 0;
    if (layerS->AEGP_GetCompNumLayers(compH, &numLayers) != A_Err_NONE) return false;

    const float aspect = static_cast<float>(layerWidth) / static_cast<float>(std::max(1, layerHeight));
    const float wF = static_cast<float>(std::max(1, layerWidth));
    const float hF = static_cast<float>(std::max(1, layerHeight));

    int found = 0;
    for (A_long i = 0; i < numLayers && found < kMaxRelightLights; ++i) {
        AEGP_LayerH lh = nullptr;
        if (layerS->AEGP_GetCompLayerByIndex(compH, i, &lh) != A_Err_NONE || !lh) continue;
        AEGP_ObjectType objType = AEGP_ObjectType_NONE;
        if (layerS->AEGP_GetLayerObjectType(lh, &objType) != A_Err_NONE || objType != AEGP_ObjectType_LIGHT) continue;

        A_Boolean active = FALSE;
        if (layerS->AEGP_IsVideoActive(lh, AEGP_LTimeMode_CompTime, &compTime, &active) != A_Err_NONE || !active) continue;

        AEGP_LightType ltype = AEGP_LightType_POINT;
        if (lightS && lightS->AEGP_GetLightType(lh, &ltype) == A_Err_NONE) {
            if (ltype == AEGP_LightType_AMBIENT) continue; // Skip ambient light so it doesn't consume a 3D light slot
        }

        RelightLightParams& slot = rp.lights[found];
        slot.enabled = true;

        AEGP_StreamVal2 posVal = {};
        if (streamS->AEGP_GetLayerStreamValue(lh, AEGP_LayerStream_POSITION, AEGP_LTimeMode_CompTime, &compTime, FALSE, &posVal, nullptr) == A_Err_NONE) {
            float nx = (static_cast<float>(posVal.three_d.x) / wF) * 2.0f - 1.0f;
            float ny = 1.0f - (static_cast<float>(posVal.three_d.y) / hF) * 2.0f;
            float nz = -static_cast<float>(posVal.three_d.z) / (hF * 0.65f);
            slot.pos[0] = nx * aspect;
            slot.pos[1] = ny;
            slot.pos[2] = std::max(-0.6f, std::min(2.5f, nz));
        }

        AEGP_StreamVal2 colVal = {};
        if (streamS->AEGP_GetLayerStreamValue(lh, AEGP_LayerStream_COLOR, AEGP_LTimeMode_CompTime, &compTime, FALSE, &colVal, nullptr) == A_Err_NONE) {
            slot.color[0] = static_cast<float>(colVal.color.redF);
            slot.color[1] = static_cast<float>(colVal.color.greenF);
            slot.color[2] = static_cast<float>(colVal.color.blueF);
        }

        AEGP_StreamVal2 intVal = {};
        if (streamS->AEGP_GetLayerStreamValue(lh, AEGP_LayerStream_INTENSITY, AEGP_LTimeMode_CompTime, &compTime, FALSE, &intVal, nullptr) == A_Err_NONE) {
            slot.intensity = std::max(0.0f, static_cast<float>(intVal.one_d) * 0.024f);
        }

        if (ltype == AEGP_LightType_SPOT) {
            if (found > 0 || slot.lightType == 0) slot.lightType = 1;
            AEGP_StreamVal2 coneVal = {};
            if (streamS->AEGP_GetLayerStreamValue(lh, AEGP_LayerStream_CONE_ANGLE, AEGP_LTimeMode_CompTime, &compTime, FALSE, &coneVal, nullptr) == A_Err_NONE) {
                slot.spotAngleRad = std::max(5.0f, std::min(160.0f, static_cast<float>(coneVal.one_d) * 0.5f)) * kDeg2Rad;
            }
            AEGP_StreamVal2 feathVal = {};
            if (streamS->AEGP_GetLayerStreamValue(lh, AEGP_LayerStream_CONE_FEATHER, AEGP_LTimeMode_CompTime, &compTime, FALSE, &feathVal, nullptr) == A_Err_NONE) {
                slot.spotSoftness = Clamp01(static_cast<float>(feathVal.one_d) * 0.01f);
            }
        } else if (found > 0) {
            slot.lightType = 0; // Point light for slots 2 & 3 unless AE light is Spot
        }

        ++found;
    }

    if (found == 0) return false;
    for (int k = found; k < kMaxRelightLights; ++k) {
        rp.lights[k].enabled = false;
    }
    return true;
}

static PF_Err About(PF_InData* in_data, PF_OutData* out_data) {
    PF_SPRINTF(out_data->return_msg, "%s v%d.%d\r\r%s", A3DR_NAME, MAJOR_VERSION, MINOR_VERSION, A3DR_DESCRIPTION);
    return PF_Err_NONE;
}

static PF_Err GlobalSetup(PF_InData* in_data, PF_OutData* out_data) {
    out_data->my_version = PF_VERSION(MAJOR_VERSION, MINOR_VERSION, BUG_VERSION, STAGE_VERSION, BUILD_VERSION);
    out_data->out_flags  = A3DR_OUT_FLAGS;
    out_data->out_flags2 = A3DR_OUT_FLAGS2;

    if (in_data && in_data->pica_basicP && in_data->appl_id != 'PrMr' && gAegpPluginId == 0) {
        SuiteGuard<AEGP_UtilitySuite6> utilS(in_data->pica_basicP, kAEGPUtilitySuite, kAEGPUtilitySuiteVersion6);
        if (utilS) {
            utilS->AEGP_RegisterWithAEGP(nullptr, A3DR_NAME, &gAegpPluginId);
        }
    }

    D3D11Relighter::Instance().SetPluginDirectory(GetPluginDirectoryW());
    return PF_Err_NONE;
}

static PF_Err GlobalSetdown() {
    DepthCacheStore::Instance().Clear();
    D3D11Relighter::Instance().Shutdown();
    return PF_Err_NONE;
}

static PF_Err ParamsSetup(PF_InData* in_data, PF_OutData* out_data) {
    PF_Err err = PF_Err_NONE;
    PF_ParamDef def;
    const bool zh = ShouldUseChineseUI();
    auto L = [&](const wchar_t* zhW, const char* enA) -> const char* {
        return LocStr(zh, zhW, enA);
    };

    AEFX_CLR_STRUCT(def);
    PF_ADD_POPUP(L(L"输出视图", "View"), 5, 1,
                 L(L"最终画面|光照通道|深度图|法线图|3D 网格", "Final|Light Pass|Depth|Normal|3D Mesh"),
                 ID_VIEW);

    AEFX_CLR_STRUCT(def);
    PF_ADD_POPUP(L(L"打光模式", "Mode"), 4, 1,
                 L(L"点光源|聚光灯|条纹光影|图层投影", "Point|Spot|Stripe|Layer Projection"),
                 ID_MODE);

    AEFX_CLR_STRUCT(def);
    PF_ADD_LAYER(L(L"深度图层", "Depth Layer"), PF_LayerDefault_NONE, ID_DEPTH_LAYER);

    AEFX_CLR_STRUCT(def);
    PF_ADD_LAYER(L(L"投影图层", "Projection Layer"), PF_LayerDefault_NONE, ID_PROJ_LAYER);

    AEFX_CLR_STRUCT(def);
    PF_ADD_CHECKBOXX(L(L"联动 AE 3D 灯光", "Use AE 3D Lights"), FALSE, PF_ParamFlag_NONE, ID_USE_AE_LIGHTS);

    // ---- Light 1 Group (Key Light, expanded by default) ----
    AEFX_CLR_STRUCT(def);
    PF_ADD_TOPICX(L(L"光源 1 (主光)", "Light 1 (Key)"), PF_ParamFlag_NONE, ID_LIGHT_GROUP_START);

    AEFX_CLR_STRUCT(def);
    PF_ADD_CHECKBOXX(L(L"开启", "Enable"), TRUE, PF_ParamFlag_NONE, ID_LIGHT1_ENABLE);

    AEFX_CLR_STRUCT(def);
    def.param_type = PF_Param_POINT_3D;
    PF_STRCPY(def.name, L(L"3D 位置", "Position (3D)"));
    def.u.point3d_d.x_value = def.u.point3d_d.x_dephault = 45.0;
    def.u.point3d_d.y_value = def.u.point3d_d.y_dephault = 55.0;
    def.u.point3d_d.z_value = def.u.point3d_d.z_dephault = 23.4;
    def.uu.id = ID_LIGHT_POS_3D;
    if ((err = PF_ADD_PARAM(in_data, -1, &def)) != PF_Err_NONE) return err;

    AEFX_CLR_STRUCT(def);
    PF_ADD_COLOR(L(L"灯光颜色", "Color"), 136, 204, 255, ID_LIGHT_COLOR);

    PF_ADD_FLOAT_SLIDERX(L(L"亮度", "Intensity"), 0.0f, 800.0f, 0.0f, 500.0f, 255.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_LIGHT_INTENSITY);

    PF_ADD_FLOAT_SLIDERX(L(L"衰减范围", "Falloff"), 0.0f, 1000.0f, 0.0f, 600.0f, 360.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_LIGHT_FALLOFF);

    PF_ADD_FLOAT_SLIDERX(L(L"角度 / 缩放", "Angle / Scale"), 5.0f, 300.0f, 10.0f, 180.0f, 52.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_NONE, PF_ParamFlag_NONE, ID_ANGLE_SCALE);

    AEFX_CLR_STRUCT(def);
    PF_END_TOPIC(ID_LIGHT_GROUP_END);

    // ---- Light 2 Group (Fill Light, revealed on "+ Add Light", expanded when added) ----
    AEFX_CLR_STRUCT(def);
    PF_ADD_TOPICX(L(L"光源 2 (补光)", "Light 2 (Fill)"), PF_ParamFlag_NONE, ID_LIGHT2_GROUP_START);

    AEFX_CLR_STRUCT(def);
    PF_ADD_CHECKBOXX(L(L"开启", "Enable"), FALSE, PF_ParamFlag_NONE, ID_LIGHT2_ENABLE);

    AEFX_CLR_STRUCT(def);
    PF_ADD_POPUP(L(L"光源类型", "Light Type"), 2, 1,
                 L(L"点光源|聚光灯", "Point|Spot"),
                 ID_LIGHT2_TYPE);

    AEFX_CLR_STRUCT(def);
    def.param_type = PF_Param_POINT_3D;
    PF_STRCPY(def.name, L(L"3D 位置", "Position (3D)"));
    def.u.point3d_d.x_value = def.u.point3d_d.x_dephault = 78.0;
    def.u.point3d_d.y_value = def.u.point3d_d.y_dephault = 38.0;
    def.u.point3d_d.z_value = def.u.point3d_d.z_dephault = 26.0;
    def.uu.id = ID_LIGHT2_POS_3D;
    if ((err = PF_ADD_PARAM(in_data, -1, &def)) != PF_Err_NONE) return err;

    AEFX_CLR_STRUCT(def);
    PF_ADD_COLOR(L(L"灯光颜色", "Color"), 255, 126, 182, ID_LIGHT2_COLOR);

    PF_ADD_FLOAT_SLIDERX(L(L"亮度", "Intensity"), 0.0f, 800.0f, 0.0f, 500.0f, 190.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_LIGHT2_INTENSITY);

    PF_ADD_FLOAT_SLIDERX(L(L"衰减范围", "Falloff"), 0.0f, 1000.0f, 0.0f, 600.0f, 320.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_LIGHT2_FALLOFF);

    PF_ADD_FLOAT_SLIDERX(L(L"聚光角度", "Cone Angle"), 6.0f, 150.0f, 10.0f, 140.0f, 52.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_NONE, PF_ParamFlag_NONE, ID_LIGHT2_CONE);

    PF_ADD_BUTTON(L(L"移除灯光", "Remove"), L(L"- 移除此灯", "- Remove Light"),
                  PF_PUI_NONE, PF_ParamFlag_SUPERVISE | PF_ParamFlag_CANNOT_TIME_VARY, ID_LIGHT2_REMOVE_BTN);

    AEFX_CLR_STRUCT(def);
    PF_END_TOPIC(ID_LIGHT2_GROUP_END);

    // ---- Light 3 Group (Rim Light, revealed on "+ Add Light", expanded when added) ----
    AEFX_CLR_STRUCT(def);
    PF_ADD_TOPICX(L(L"光源 3 (轮廓光)", "Light 3 (Rim)"), PF_ParamFlag_NONE, ID_LIGHT3_GROUP_START);

    AEFX_CLR_STRUCT(def);
    PF_ADD_CHECKBOXX(L(L"开启", "Enable"), FALSE, PF_ParamFlag_NONE, ID_LIGHT3_ENABLE);

    AEFX_CLR_STRUCT(def);
    PF_ADD_POPUP(L(L"光源类型", "Light Type"), 2, 1,
                 L(L"点光源|聚光灯", "Point|Spot"),
                 ID_LIGHT3_TYPE);

    AEFX_CLR_STRUCT(def);
    def.param_type = PF_Param_POINT_3D;
    PF_STRCPY(def.name, L(L"3D 位置", "Position (3D)"));
    def.u.point3d_d.x_value = def.u.point3d_d.x_dephault = 50.0;
    def.u.point3d_d.y_value = def.u.point3d_d.y_dephault = 36.0;
    def.u.point3d_d.z_value = def.u.point3d_d.z_dephault = -10.0;
    def.uu.id = ID_LIGHT3_POS_3D;
    if ((err = PF_ADD_PARAM(in_data, -1, &def)) != PF_Err_NONE) return err;

    AEFX_CLR_STRUCT(def);
    PF_ADD_COLOR(L(L"灯光颜色", "Color"), 255, 184, 92, ID_LIGHT3_COLOR);

    PF_ADD_FLOAT_SLIDERX(L(L"亮度", "Intensity"), 0.0f, 800.0f, 0.0f, 500.0f, 220.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_LIGHT3_INTENSITY);

    PF_ADD_FLOAT_SLIDERX(L(L"衰减范围", "Falloff"), 0.0f, 1000.0f, 0.0f, 600.0f, 220.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_LIGHT3_FALLOFF);

    PF_ADD_FLOAT_SLIDERX(L(L"聚光角度", "Cone Angle"), 6.0f, 150.0f, 10.0f, 140.0f, 52.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_NONE, PF_ParamFlag_NONE, ID_LIGHT3_CONE);

    PF_ADD_BUTTON(L(L"移除灯光", "Remove"), L(L"- 移除此灯", "- Remove Light"),
                  PF_PUI_NONE, PF_ParamFlag_SUPERVISE | PF_ParamFlag_CANNOT_TIME_VARY, ID_LIGHT3_REMOVE_BTN);

    AEFX_CLR_STRUCT(def);
    PF_END_TOPIC(ID_LIGHT3_GROUP_END);

    // ---- Dynamic "+" Add Light Button ----
    PF_ADD_BUTTON(L(L"添加灯光", "Add Light"), L(L"+ 添加灯光", "+ Add Light"),
                  PF_PUI_NONE, PF_ParamFlag_SUPERVISE | PF_ParamFlag_CANNOT_TIME_VARY, ID_ADD_LIGHT_BTN);

    // ---- Look Group (expanded by default) ----
    AEFX_CLR_STRUCT(def);
    PF_ADD_TOPICX(L(L"画面与辉光", "Look"), PF_ParamFlag_NONE, ID_LOOK_GROUP_START);

    PF_ADD_FLOAT_SLIDERX(L(L"3D 立体厚度", "3D Depth"), 0.0f, 250.0f, 0.0f, 200.0f, 125.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_RELIEF_DEPTH);

    PF_ADD_FLOAT_SLIDERX(L(L"阴影强度", "Shadow"), 0.0f, 100.0f, 0.0f, 100.0f, 92.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_SHADOW_STRENGTH);

    PF_ADD_FLOAT_SLIDERX(L(L"暗部留白", "Ambient"), 0.0f, 100.0f, 0.0f, 60.0f, 8.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_AMBIENT);

    PF_ADD_FLOAT_SLIDERX(L(L"光学辉光", "Glow"), 0.0f, 300.0f, 0.0f, 200.0f, 105.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_GLOW);

    AEFX_CLR_STRUCT(def);
    PF_ADD_CHECKBOXX(L(L"透明背景", "Transparent BG"), FALSE, PF_ParamFlag_NONE, ID_TRANSPARENT_BG);

    AEFX_CLR_STRUCT(def);
    PF_END_TOPIC(ID_LOOK_GROUP_END);

    // ---- Advanced Group (collapsed by default) ----
    AEFX_CLR_STRUCT(def);
    PF_ADD_TOPICX(L(L"高级", "Advanced"), PF_ParamFlag_START_COLLAPSED, ID_ADV_GROUP_START);

    PF_ADD_FLOAT_SLIDERX(L(L"深度平滑", "Depth Smooth"), 0.0f, 100.0f, 0.0f, 100.0f, 78.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_DEPTH_SMOOTH);

    PF_ADD_FLOAT_SLIDERX(L(L"光影柔化", "Light Blur"), 0.0f, 100.0f, 0.0f, 100.0f, 52.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_LIGHT_BLUR);

    PF_ADD_FLOAT_SLIDERX(L(L"阴影柔化", "Shadow Softness"), 0.0f, 100.0f, 0.0f, 100.0f, 38.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_SHADOW_SOFTNESS);

    PF_ADD_FLOAT_SLIDERX(L(L"明暗对比", "Contrast"), 50.0f, 300.0f, 60.0f, 220.0f, 132.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_LIGHT_CONTRAST);

    PF_ADD_FLOAT_SLIDERX(L(L"色调染色", "Color Tint"), 0.0f, 100.0f, 0.0f, 100.0f, 68.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_COLOR_TINT);

    PF_ADD_FLOAT_SLIDERX(L(L"边缘逆光", "Rim Light"), 0.0f, 150.0f, 0.0f, 100.0f, 35.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_RIM_LIGHT);

    PF_ADD_FLOAT_SLIDERX(L(L"轮廓锐利度", "Rim Sharpness"), 0.0f, 100.0f, 0.0f, 100.0f, 75.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_PERCENT, PF_ParamFlag_NONE, ID_RIM_SHARPNESS);

    PF_ADD_FLOAT_SLIDERX(L(L"条纹密度", "Stripe Density"), 1.0f, 24.0f, 1.0f, 18.0f, 5.5f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_NONE, PF_ParamFlag_NONE, ID_STRIPE_DENSITY);

    AEFX_CLR_STRUCT(def);
    PF_ADD_ANGLE(L(L"图案角度", "Pattern Angle"), -24.0, ID_PATTERN_ANGLE);

    AEFX_CLR_STRUCT(def);
    PF_ADD_CHECKBOXX(L(L"发光核心", "Source Orb"), TRUE, PF_ParamFlag_NONE, ID_SOURCE_ORB);

    PF_ADD_FLOAT_SLIDERX(L(L"3D 网格偏航", "Mesh Yaw"), -180.0f, 180.0f, -75.0f, 75.0f, 22.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_NONE, PF_ParamFlag_NONE, ID_MESH_YAW);

    PF_ADD_FLOAT_SLIDERX(L(L"3D 网格俯仰", "Mesh Pitch"), -80.0f, 80.0f, -55.0f, 55.0f, -12.0f,
                         PF_Precision_TENTHS, PF_ValueDisplayFlag_NONE, PF_ParamFlag_NONE, ID_MESH_PITCH);

    PF_ADD_FLOAT_SLIDERX(L(L"深度缓存 ID", "Depth Cache ID"), 0.0f, 2000000000.0f, 0.0f, 1000000.0f, 0.0f,
                         PF_Precision_INTEGER, PF_ValueDisplayFlag_NONE, PF_ParamFlag_CANNOT_TIME_VARY, ID_DEPTH_CACHE_ID);

    // Hidden persistent visibility flags for dynamic "+ Add Light" / "- Remove Light" (Undo + .aep + MFR safe)
    AEFX_CLR_STRUCT(def);
    def.ui_flags = PF_PUI_INVISIBLE;
    PF_ADD_CHECKBOX(L(L"光源2状态", "L2 Visible"), "", FALSE, PF_ParamFlag_CANNOT_TIME_VARY, ID_LIGHT2_SHOWN);

    AEFX_CLR_STRUCT(def);
    def.ui_flags = PF_PUI_INVISIBLE;
    PF_ADD_CHECKBOX(L(L"光源3状态", "L3 Visible"), "", FALSE, PF_ParamFlag_CANNOT_TIME_VARY, ID_LIGHT3_SHOWN);

    AEFX_CLR_STRUCT(def);
    PF_END_TOPIC(ID_ADV_GROUP_END);

    out_data->num_params = A3DR_NUM_PARAMS;
    return err;
}

static void SyncLightVisibilityUI(PF_InData* in_data, PF_ParamDef* params[]) {
    if (!in_data || !in_data->pica_basicP || !in_data->effect_ref || !params) return;

    const bool showL2 = (params[A3DR_LIGHT2_SHOWN] && params[A3DR_LIGHT2_SHOWN]->u.bd.value != 0)
                     || (params[A3DR_LIGHT2_ENABLE] && params[A3DR_LIGHT2_ENABLE]->u.bd.value != 0);
    const bool showL3 = (params[A3DR_LIGHT3_SHOWN] && params[A3DR_LIGHT3_SHOWN]->u.bd.value != 0)
                     || (params[A3DR_LIGHT3_ENABLE] && params[A3DR_LIGHT3_ENABLE]->u.bd.value != 0);

    // 1. Dynamically show/hide Light 2 & Light 3 streams (and always hide internal visibility flags) via AEGP DynamicStreamSuite
    if (in_data->appl_id != 'PrMr' && gAegpPluginId != 0) {
        SuiteGuard<AEGP_PFInterfaceSuite1>   pfIf(in_data->pica_basicP, kAEGPPFInterfaceSuite, kAEGPPFInterfaceSuiteVersion1);
        SuiteGuard<AEGP_StreamSuite5>        streamS(in_data->pica_basicP, kAEGPStreamSuite, kAEGPStreamSuiteVersion5);
        SuiteGuard<AEGP_DynamicStreamSuite4> dynS(in_data->pica_basicP, kAEGPDynamicStreamSuite, kAEGPDynamicStreamSuiteVersion4);
        SuiteGuard<AEGP_EffectSuite4>        fxS(in_data->pica_basicP, kAEGPEffectSuite, kAEGPEffectSuiteVersion4);

        if (pfIf && streamS && dynS && fxS) {
            AEGP_EffectRefH meH = nullptr;
            if (pfIf->AEGP_GetNewEffectForEffect(gAegpPluginId, in_data->effect_ref, &meH) == A_Err_NONE && meH) {
                auto setHidden = [&](PF_ParamIndex idx, bool hideB) {
                    AEGP_StreamRefH sh = nullptr;
                    if (streamS->AEGP_GetNewEffectStreamByIndex(gAegpPluginId, meH, idx, &sh) == A_Err_NONE && sh) {
                        AEGP_DynStreamFlags curFlags = 0;
                        if (dynS->AEGP_GetDynamicStreamFlags(sh, &curFlags) == A_Err_NONE) {
                            const bool isHidden = (curFlags & AEGP_DynStreamFlag_HIDDEN) != 0;
                            if (isHidden != hideB) {
                                dynS->AEGP_SetDynamicStreamFlag(sh, AEGP_DynStreamFlag_HIDDEN, FALSE, hideB ? TRUE : FALSE);
                            }
                        }
                        streamS->AEGP_DisposeStream(sh);
                    }
                };

                for (int idx = A3DR_LIGHT2_GROUP_START; idx <= A3DR_LIGHT2_GROUP_END; ++idx) {
                    setHidden(static_cast<PF_ParamIndex>(idx), !showL2);
                }
                for (int idx = A3DR_LIGHT3_GROUP_START; idx <= A3DR_LIGHT3_GROUP_END; ++idx) {
                    setHidden(static_cast<PF_ParamIndex>(idx), !showL3);
                }
                setHidden(A3DR_LIGHT2_SHOWN, true);
                setHidden(A3DR_LIGHT3_SHOWN, true);

                fxS->AEGP_DisposeEffect(meH);
            }
        }
    }

    // 2. Disable "+ Add Light" button once all 3 lights are visible; re-enable whenever a slot is free
    if (params[A3DR_ADD_LIGHT_BTN]) {
        const bool allFull = (showL2 && showL3);
        const bool isDisabled = (params[A3DR_ADD_LIGHT_BTN]->ui_flags & PF_PUI_DISABLED) != 0;
        if (allFull != isDisabled) {
            SuiteGuard<PF_ParamUtilsSuite3> puS(in_data->pica_basicP, kPFParamUtilsSuite, kPFParamUtilsSuiteVersion3);
            if (puS) {
                PF_ParamDef copy = *params[A3DR_ADD_LIGHT_BTN];
                if (allFull) copy.ui_flags |= PF_PUI_DISABLED;
                else         copy.ui_flags &= ~PF_PUI_DISABLED;
                puS->PF_UpdateParamUI(in_data->effect_ref, A3DR_ADD_LIGHT_BTN, &copy);
            }
        }
    }
}

static PF_Err UserChangedParam(
    PF_InData* in_data,
    PF_OutData* out_data,
    PF_ParamDef* params[],
    const PF_UserChangedParamExtra* which_hit
) {
    if (!in_data || !params || !which_hit) return PF_Err_NONE;

    const PF_ParamIndex hit = which_hit->param_index;
    if (hit == A3DR_ADD_LIGHT_BTN) {
        const bool showL2 = (params[A3DR_LIGHT2_SHOWN]->u.bd.value != 0) || (params[A3DR_LIGHT2_ENABLE]->u.bd.value != 0);
        const bool showL3 = (params[A3DR_LIGHT3_SHOWN]->u.bd.value != 0) || (params[A3DR_LIGHT3_ENABLE]->u.bd.value != 0);
        if (!showL2) {
            params[A3DR_LIGHT2_SHOWN]->u.bd.value = TRUE;
            params[A3DR_LIGHT2_SHOWN]->uu.change_flags = PF_ChangeFlag_CHANGED_VALUE;
            params[A3DR_LIGHT2_ENABLE]->u.bd.value = TRUE;
            params[A3DR_LIGHT2_ENABLE]->uu.change_flags = PF_ChangeFlag_CHANGED_VALUE;
        } else if (!showL3) {
            params[A3DR_LIGHT3_SHOWN]->u.bd.value = TRUE;
            params[A3DR_LIGHT3_SHOWN]->uu.change_flags = PF_ChangeFlag_CHANGED_VALUE;
            params[A3DR_LIGHT3_ENABLE]->u.bd.value = TRUE;
            params[A3DR_LIGHT3_ENABLE]->uu.change_flags = PF_ChangeFlag_CHANGED_VALUE;
        }
        SyncLightVisibilityUI(in_data, params);
    } else if (hit == A3DR_LIGHT2_REMOVE_BTN) {
        params[A3DR_LIGHT2_SHOWN]->u.bd.value = FALSE;
        params[A3DR_LIGHT2_SHOWN]->uu.change_flags = PF_ChangeFlag_CHANGED_VALUE;
        params[A3DR_LIGHT2_ENABLE]->u.bd.value = FALSE;
        params[A3DR_LIGHT2_ENABLE]->uu.change_flags = PF_ChangeFlag_CHANGED_VALUE;
        SyncLightVisibilityUI(in_data, params);
    } else if (hit == A3DR_LIGHT3_REMOVE_BTN) {
        params[A3DR_LIGHT3_SHOWN]->u.bd.value = FALSE;
        params[A3DR_LIGHT3_SHOWN]->uu.change_flags = PF_ChangeFlag_CHANGED_VALUE;
        params[A3DR_LIGHT3_ENABLE]->u.bd.value = FALSE;
        params[A3DR_LIGHT3_ENABLE]->uu.change_flags = PF_ChangeFlag_CHANGED_VALUE;
        SyncLightVisibilityUI(in_data, params);
    }

    return PF_Err_NONE;
}

static PF_Err UpdateParameterUI(PF_InData* in_data, PF_OutData* out_data, PF_ParamDef* params[]) {
    SyncLightVisibilityUI(in_data, params);
    return PF_Err_NONE;
}

static PF_Err PreRender(PF_InData* in_data, PF_OutData* out_data, PF_PreRenderExtra* extra) {
    PF_Err err = PF_Err_NONE;

    PF_RenderRequest req = extra->input->output_request;
    req.channel_mask = PF_ChannelMask_ARGB;
    req.preserve_rgb_of_zero_alpha = TRUE;

    PF_CheckoutResult in_res;
    AEFX_CLR_STRUCT(in_res);
    ERR(extra->cb->checkout_layer(
        in_data->effect_ref, A3DR_INPUT, A3DR_INPUT, &req,
        in_data->current_time, in_data->time_step, in_data->time_scale, &in_res
    ));
    if (!err) {
        UnionLRect(&in_res.result_rect, &extra->output->result_rect);
        UnionLRect(&in_res.max_result_rect, &extra->output->max_result_rect);
    }

    if (!err) {
        PF_RenderRequest depth_req = req;
        PF_CheckoutResult depth_res;
        AEFX_CLR_STRUCT(depth_res);
        extra->cb->checkout_layer(
            in_data->effect_ref, A3DR_DEPTH_LAYER, A3DR_DEPTH_LAYER, &depth_req,
            in_data->current_time, in_data->time_step, in_data->time_scale, &depth_res
        );
    }

    if (!err) {
        PF_ParamDef mode_p;
        AEFX_CLR_STRUCT(mode_p);
        if (PF_CHECKOUT_PARAM(in_data, A3DR_MODE, in_data->current_time, in_data->time_step, in_data->time_scale, &mode_p) == PF_Err_NONE) {
            if (mode_p.u.pd.value == 4) {
                PF_RenderRequest proj_req = req;
                PF_CheckoutResult proj_res;
                AEFX_CLR_STRUCT(proj_res);
                extra->cb->checkout_layer(
                    in_data->effect_ref, A3DR_PROJ_LAYER, A3DR_PROJ_LAYER, &proj_req,
                    in_data->current_time, in_data->time_step, in_data->time_scale, &proj_res
                );
            }
        }
    }

    return err;
}

static PF_Err SmartRender(PF_InData* in_data, PF_OutData* out_data, PF_SmartRenderExtra* extra) {
    PF_Err err = PF_Err_NONE;

    PF_EffectWorld* input_world  = nullptr;
    PF_EffectWorld* output_world = nullptr;
    PF_EffectWorld* depth_world  = nullptr;
    PF_EffectWorld* proj_world   = nullptr;

    bool checkedInInput = false;
    bool checkedInDepth = false;
    bool checkedInProj  = false;

    ERR(extra->cb->checkout_layer_pixels(in_data->effect_ref, A3DR_INPUT, &input_world));
    if (!err && input_world) checkedInInput = true;
    ERR(extra->cb->checkout_output(in_data->effect_ref, &output_world));

    struct ParamHolder {
        PF_InData* in_data = nullptr;
        PF_ParamDef def = {};
        bool active = false;
        PF_Err Checkout(PF_InData* id, PF_ParamIndex idx) {
            in_data = id;
            AEFX_CLR_STRUCT(def);
            PF_Err e = PF_CHECKOUT_PARAM(id, idx, id->current_time, id->time_step, id->time_scale, &def);
            active = (e == PF_Err_NONE);
            return e;
        }
        ~ParamHolder() {
            if (active && in_data) PF_CHECKIN_PARAM(in_data, &def);
        }
    };

    ParamHolder pView, pMode, pUseAELights;
    ParamHolder pL1Enable, pPos3D, pColor, pIntensity, pFalloff, pAngleScale;
    ParamHolder pL2Enable, pL2Type, pL2Pos3D, pL2Color, pL2Intensity, pL2Falloff, pL2Cone;
    ParamHolder pL3Enable, pL3Type, pL3Pos3D, pL3Color, pL3Intensity, pL3Falloff, pL3Cone;
    ParamHolder pRelief, pShadow, pAmbient, pGlow, pTransBg;
    ParamHolder pDepthSmooth, pLightBlur, pShadowSoft, pContrast, pTint, pRim, pRimSharp;
    ParamHolder pStripeDensity, pPatternAngle, pSourceOrb, pMeshYaw, pMeshPitch, pDepthCacheId;

    if (!err) {
        ERR(pView.Checkout(in_data, A3DR_VIEW));
        ERR(pMode.Checkout(in_data, A3DR_MODE));
        ERR(pUseAELights.Checkout(in_data, A3DR_USE_AE_LIGHTS));
        ERR(pL1Enable.Checkout(in_data, A3DR_LIGHT1_ENABLE));
        ERR(pPos3D.Checkout(in_data, A3DR_LIGHT_POS_3D));
        ERR(pColor.Checkout(in_data, A3DR_LIGHT_COLOR));
        ERR(pIntensity.Checkout(in_data, A3DR_LIGHT_INTENSITY));
        ERR(pFalloff.Checkout(in_data, A3DR_LIGHT_FALLOFF));
        ERR(pAngleScale.Checkout(in_data, A3DR_ANGLE_SCALE));

        ERR(pL2Enable.Checkout(in_data, A3DR_LIGHT2_ENABLE));
        ERR(pL2Type.Checkout(in_data, A3DR_LIGHT2_TYPE));
        ERR(pL2Pos3D.Checkout(in_data, A3DR_LIGHT2_POS_3D));
        ERR(pL2Color.Checkout(in_data, A3DR_LIGHT2_COLOR));
        ERR(pL2Intensity.Checkout(in_data, A3DR_LIGHT2_INTENSITY));
        ERR(pL2Falloff.Checkout(in_data, A3DR_LIGHT2_FALLOFF));
        ERR(pL2Cone.Checkout(in_data, A3DR_LIGHT2_CONE));

        ERR(pL3Enable.Checkout(in_data, A3DR_LIGHT3_ENABLE));
        ERR(pL3Type.Checkout(in_data, A3DR_LIGHT3_TYPE));
        ERR(pL3Pos3D.Checkout(in_data, A3DR_LIGHT3_POS_3D));
        ERR(pL3Color.Checkout(in_data, A3DR_LIGHT3_COLOR));
        ERR(pL3Intensity.Checkout(in_data, A3DR_LIGHT3_INTENSITY));
        ERR(pL3Falloff.Checkout(in_data, A3DR_LIGHT3_FALLOFF));
        ERR(pL3Cone.Checkout(in_data, A3DR_LIGHT3_CONE));

        ERR(pRelief.Checkout(in_data, A3DR_RELIEF_DEPTH));
        ERR(pShadow.Checkout(in_data, A3DR_SHADOW_STRENGTH));
        ERR(pAmbient.Checkout(in_data, A3DR_AMBIENT));
        ERR(pGlow.Checkout(in_data, A3DR_GLOW));
        ERR(pTransBg.Checkout(in_data, A3DR_TRANSPARENT_BG));
        ERR(pDepthSmooth.Checkout(in_data, A3DR_DEPTH_SMOOTH));
        ERR(pLightBlur.Checkout(in_data, A3DR_LIGHT_BLUR));
        ERR(pShadowSoft.Checkout(in_data, A3DR_SHADOW_SOFTNESS));
        ERR(pContrast.Checkout(in_data, A3DR_LIGHT_CONTRAST));
        ERR(pTint.Checkout(in_data, A3DR_COLOR_TINT));
        ERR(pRim.Checkout(in_data, A3DR_RIM_LIGHT));
        ERR(pRimSharp.Checkout(in_data, A3DR_RIM_SHARPNESS));
        ERR(pStripeDensity.Checkout(in_data, A3DR_STRIPE_DENSITY));
        ERR(pPatternAngle.Checkout(in_data, A3DR_PATTERN_ANGLE));
        ERR(pSourceOrb.Checkout(in_data, A3DR_SOURCE_ORB));
        ERR(pMeshYaw.Checkout(in_data, A3DR_MESH_YAW));
        ERR(pMeshPitch.Checkout(in_data, A3DR_MESH_PITCH));
        ERR(pDepthCacheId.Checkout(in_data, A3DR_DEPTH_CACHE_ID));
    }

    if (!err) {
        if (extra->cb->checkout_layer_pixels(in_data->effect_ref, A3DR_DEPTH_LAYER, &depth_world) == PF_Err_NONE && depth_world) {
            checkedInDepth = true;
        }
    }

    if (!err && pMode.def.u.pd.value == 4) {
        if (extra->cb->checkout_layer_pixels(in_data->effect_ref, A3DR_PROJ_LAYER, &proj_world) == PF_Err_NONE && proj_world) {
            checkedInProj = true;
        }
    }

    if (!err && input_world && output_world && input_world->width > 0 && input_world->height > 0 && output_world->width > 0 && output_world->height > 0) {
        SuiteGuard<PF_WorldSuite2> ws(in_data->pica_basicP, kPFWorldSuite, kPFWorldSuiteVersion2);
        PF_PixelFormat inFmt  = PF_PixelFormat_ARGB32;
        PF_PixelFormat outFmt = PF_PixelFormat_ARGB32;
        PF_PixelFormat depFmt = PF_PixelFormat_ARGB32;
        PF_PixelFormat prjFmt = PF_PixelFormat_ARGB32;
        if (ws) {
            ws->PF_GetPixelFormat(input_world, &inFmt);
            ws->PF_GetPixelFormat(output_world, &outFmt);
            if (depth_world) ws->PF_GetPixelFormat(depth_world, &depFmt);
            if (proj_world)  ws->PF_GetPixelFormat(proj_world, &prjFmt);
        }

        const int w = input_world->width;
        const int h = input_world->height;
        const float aspect = static_cast<float>(w) / static_cast<float>(h);

        RelightParams rp;
        rp.viewMode = std::max(0, std::min(4, static_cast<int32_t>(pView.def.u.pd.value - 1)));

        // AE PF_Param_POINT_3D values are ALREADY downsampled to match (w, h) in SmartRender!
        // Positive +Z = in front of character toward camera (matches Web Studio Z: +0.36 -> +1.5); negative -Z = behind character!
        const float wF = static_cast<float>(std::max(1, w));
        const float hF = static_cast<float>(std::max(1, h));
        auto fillLightPos = [&](const PF_Point3DDef& pt, float outPos[3]) {
            float nx = (static_cast<float>(pt.x_value) / wF) * 2.0f - 1.0f;
            float ny = 1.0f - (static_cast<float>(pt.y_value) / hF) * 2.0f;
            float nz = static_cast<float>(pt.z_value) / (hF * 0.65f);
            outPos[0] = nx * aspect;
            outPos[1] = ny;
            outPos[2] = std::max(-0.6f, std::min(2.5f, nz));
        };

        // Light 1 (Key — supports Point / Spot / Stripe / Layer Projection)
        {
            auto& L1 = rp.lights[0];
            L1.enabled   = (pL1Enable.def.u.bd.value != 0);
            L1.lightType = std::max(0, std::min(3, static_cast<int32_t>(pMode.def.u.pd.value - 1)));
            fillLightPos(pPos3D.def.u.point3d_d, L1.pos);
            L1.color[0]  = static_cast<float>(pColor.def.u.cd.value.red)   / 255.0f;
            L1.color[1]  = static_cast<float>(pColor.def.u.cd.value.green) / 255.0f;
            L1.color[2]  = static_cast<float>(pColor.def.u.cd.value.blue)  / 255.0f;
            L1.intensity = static_cast<float>(pIntensity.def.u.fs_d.value) * 0.01f;
            L1.falloff   = static_cast<float>(pFalloff.def.u.fs_d.value)   * 0.01f;
            const float angleScaleVal = static_cast<float>(pAngleScale.def.u.fs_d.value);
            L1.spotAngleRad = std::max(6.0f, std::min(150.0f, angleScaleVal)) * 0.5f * kDeg2Rad;
            L1.spotSoftness = 0.45f;
            L1.stripeWidth  = Clamp01(angleScaleVal * 0.008f);
            L1.goboScale    = std::max(0.15f, angleScaleVal * 0.012f);
        }

        // Light 2 (Fill — streamlined Point / Spot)
        {
            auto& L2 = rp.lights[1];
            L2.enabled      = (pL2Enable.def.u.bd.value != 0);
            L2.lightType    = std::max(0, std::min(1, static_cast<int32_t>(pL2Type.def.u.pd.value - 1)));
            fillLightPos(pL2Pos3D.def.u.point3d_d, L2.pos);
            L2.color[0]     = static_cast<float>(pL2Color.def.u.cd.value.red)   / 255.0f;
            L2.color[1]     = static_cast<float>(pL2Color.def.u.cd.value.green) / 255.0f;
            L2.color[2]     = static_cast<float>(pL2Color.def.u.cd.value.blue)  / 255.0f;
            L2.intensity    = static_cast<float>(pL2Intensity.def.u.fs_d.value) * 0.01f;
            L2.falloff      = static_cast<float>(pL2Falloff.def.u.fs_d.value)   * 0.01f;
            const float cone2 = static_cast<float>(pL2Cone.def.u.fs_d.value);
            L2.spotAngleRad = std::max(6.0f, std::min(150.0f, cone2)) * 0.5f * kDeg2Rad;
            L2.spotSoftness = 0.45f;
        }

        // Light 3 (Rim — streamlined Point / Spot)
        {
            auto& L3 = rp.lights[2];
            L3.enabled      = (pL3Enable.def.u.bd.value != 0);
            L3.lightType    = std::max(0, std::min(1, static_cast<int32_t>(pL3Type.def.u.pd.value - 1)));
            fillLightPos(pL3Pos3D.def.u.point3d_d, L3.pos);
            L3.color[0]     = static_cast<float>(pL3Color.def.u.cd.value.red)   / 255.0f;
            L3.color[1]     = static_cast<float>(pL3Color.def.u.cd.value.green) / 255.0f;
            L3.color[2]     = static_cast<float>(pL3Color.def.u.cd.value.blue)  / 255.0f;
            L3.intensity    = static_cast<float>(pL3Intensity.def.u.fs_d.value) * 0.01f;
            L3.falloff      = static_cast<float>(pL3Falloff.def.u.fs_d.value)   * 0.01f;
            const float cone3 = static_cast<float>(pL3Cone.def.u.fs_d.value);
            L3.spotAngleRad = std::max(6.0f, std::min(150.0f, cone3)) * 0.5f * kDeg2Rad;
            L3.spotSoftness = 0.45f;
        }

        // Full-res dimensions still needed for AEGP 3D Light world coordinates (which are always comp full-res!)
        const float dsX = (in_data->downsample_x.den > 0) ? (static_cast<float>(in_data->downsample_x.num) / static_cast<float>(in_data->downsample_x.den)) : 1.0f;
        const float dsY = (in_data->downsample_y.den > 0) ? (static_cast<float>(in_data->downsample_y.num) / static_cast<float>(in_data->downsample_y.den)) : 1.0f;
        const float fullW = wF / std::max(0.01f, dsX);
        const float fullH = hF / std::max(0.01f, dsY);

        rp.reliefScale    = static_cast<float>(pRelief.def.u.fs_d.value) * 0.01f;
        rp.shadowStrength = static_cast<float>(pShadow.def.u.fs_d.value) * 0.01f;
        rp.ambientBase    = static_cast<float>(pAmbient.def.u.fs_d.value) * 0.01f;
        rp.glowIntensity  = static_cast<float>(pGlow.def.u.fs_d.value) * 0.01f;
        rp.transparentBg  = (pTransBg.def.u.bd.value != 0);

        rp.depthSmooth    = static_cast<float>(pDepthSmooth.def.u.fs_d.value) * 0.01f;
        rp.lightBlur      = static_cast<float>(pLightBlur.def.u.fs_d.value) * 0.01f;
        rp.shadowSoftness = static_cast<float>(pShadowSoft.def.u.fs_d.value) * 0.01f;
        rp.lightContrast  = static_cast<float>(pContrast.def.u.fs_d.value) * 0.01f;
        rp.tintStrength   = static_cast<float>(pTint.def.u.fs_d.value) * 0.01f;
        rp.rimStrength    = static_cast<float>(pRim.def.u.fs_d.value) * 0.01f;
        rp.rimSharpness   = Clamp01(static_cast<float>(pRimSharp.def.u.fs_d.value) * 0.01f);

        rp.stripeFreq     = static_cast<float>(pStripeDensity.def.u.fs_d.value);
        const float patDeg = static_cast<float>(pPatternAngle.def.u.ad.value) / 65536.0f;
        rp.stripeAngleRad = patDeg * kDeg2Rad;
        rp.goboAngleRad   = patDeg * kDeg2Rad;
        rp.showSourceOrb  = (pSourceOrb.def.u.bd.value != 0);
        rp.meshYawDeg     = static_cast<float>(pMeshYaw.def.u.fs_d.value);
        rp.meshPitchDeg   = static_cast<float>(pMeshPitch.def.u.fs_d.value);

        if (pUseAELights.def.u.bd.value != 0) {
            SampleAE3DLights(in_data, static_cast<int>(fullW), static_cast<int>(fullH), rp);
        }

        AEBufferView inView = { input_world->data, w, h, input_world->rowbytes, BpcFromPixelFormat(inFmt) };
        AEBufferView depView = {};
        AEBufferView prjView = {};

        // Priority 1: Manual AE Depth Layer (if user picked one explicitly)
        // Priority 2: Built-in 16-bit .a3d Depth Cache (ZERO AE Depth Layer needed!)
        std::shared_ptr<DepthCacheEntry> cachedDepth;
        bool hasDepth = (depth_world != nullptr && depth_world->width > 0 && depth_world->height > 0 && depth_world->data != nullptr);
        if (hasDepth) {
            depView = { depth_world->data, depth_world->width, depth_world->height, depth_world->rowbytes, BpcFromPixelFormat(depFmt) };
            rp.depthMode = DetectDepthRGPacked(depth_world, depFmt) ? 1 : 0;
        } else {
            const uint32_t layerId = GetCurrentEffectLayerID(in_data);
            int32_t cacheId = static_cast<int32_t>(std::llround(pDepthCacheId.def.u.fs_d.value));
            if (cacheId > 0) {
                DepthCacheStore::Instance().RememberLayerCache(layerId, cacheId);
            } else {
                // Survive AE "Reset" button! Recover the AI depth cache bound to this layer automatically.
                cacheId = DepthCacheStore::Instance().RecallLayerCache(layerId);
            }
            if (cacheId > 0) {
                cachedDepth = DepthCacheStore::Instance().Get(cacheId);
                if (cachedDepth && cachedDepth->frameCount > 0) {
                    const double layerTimeSec = (in_data->time_scale > 0)
                        ? (static_cast<double>(in_data->current_time) / static_cast<double>(in_data->time_scale))
                        : 0.0;
                    int64_t fIdx = static_cast<int64_t>(std::llround((layerTimeSec - static_cast<double>(cachedDepth->startSec)) * static_cast<double>(cachedDepth->fps)));
                    fIdx = std::max<int64_t>(0, std::min<int64_t>(static_cast<int64_t>(cachedDepth->frameCount) - 1, fIdx));
                    const uint16_t* framePtr = cachedDepth->pixels.data() + static_cast<size_t>(fIdx) * cachedDepth->width * cachedDepth->height;
                    depView = {
                        framePtr,
                        static_cast<int>(cachedDepth->width),
                        static_cast<int>(cachedDepth->height),
                        static_cast<ptrdiff_t>(cachedDepth->width) * 2,
                        116 // Native DXGI_FORMAT_R16_UNORM!
                    };
                    hasDepth = true;
                    rp.depthMode = 2;
                }
            }
        }
        rp.hasDepth = hasDepth;

        const bool hasProj = (proj_world != nullptr && proj_world->width > 0 && proj_world->height > 0 && proj_world->data != nullptr);
        rp.hasProjection = hasProj;
        if (hasProj) {
            prjView = { proj_world->data, proj_world->width, proj_world->height, proj_world->rowbytes, BpcFromPixelFormat(prjFmt) };
        }

        AEOutBufferView outView = {
            output_world->data,
            output_world->width,
            output_world->height,
            output_world->rowbytes,
            BpcFromPixelFormat(outFmt),
            -in_data->output_origin_x,
            -in_data->output_origin_y
        };

        std::string gpuErr;
        bool ok = D3D11Relighter::Instance().RenderNative(
            inView,
            hasDepth ? &depView : nullptr,
            hasProj  ? &prjView : nullptr,
            rp,
            outView,
            &gpuErr
        );

        if (!ok) {
            PF_COPY(input_world, output_world, nullptr, nullptr);
        }
    }

    if (checkedInProj)  extra->cb->checkin_layer_pixels(in_data->effect_ref, A3DR_PROJ_LAYER);
    if (checkedInDepth) extra->cb->checkin_layer_pixels(in_data->effect_ref, A3DR_DEPTH_LAYER);
    if (checkedInInput) extra->cb->checkin_layer_pixels(in_data->effect_ref, A3DR_INPUT);

    return err;
}

} // namespace

extern "C" DllExport PF_Err PluginDataEntryFunction(
    PF_PluginDataPtr inPtr,
    PF_PluginDataCB inPluginDataCallBackPtr,
    SPBasicSuite* inSPBasicSuitePtr,
    const char* inHostName,
    const char* inHostVersion
) {
    PF_Err result = PF_Err_INVALID_CALLBACK;
    result = PF_REGISTER_EFFECT(
        inPtr,
        inPluginDataCallBackPtr,
        A3DR_NAME,
        A3DR_MATCH_NAME,
        A3DR_CATEGORY,
        AE_RESERVED_INFO
    );
    return result;
}

extern "C" DllExport PF_Err EffectMain(
    PF_Cmd cmd,
    PF_InData* in_data,
    PF_OutData* out_data,
    PF_ParamDef* params[],
    PF_LayerDef* output,
    void* extra
) {
    PF_Err err = PF_Err_NONE;
    try {
        switch (cmd) {
            case PF_Cmd_ABOUT:
                err = About(in_data, out_data);
                break;
            case PF_Cmd_GLOBAL_SETUP:
                err = GlobalSetup(in_data, out_data);
                break;
            case PF_Cmd_GLOBAL_SETDOWN:
                err = GlobalSetdown();
                break;
            case PF_Cmd_PARAMS_SETUP:
                err = ParamsSetup(in_data, out_data);
                break;
            case PF_Cmd_USER_CHANGED_PARAM:
                err = UserChangedParam(in_data, out_data, params, reinterpret_cast<const PF_UserChangedParamExtra*>(extra));
                break;
            case PF_Cmd_UPDATE_PARAMS_UI:
                err = UpdateParameterUI(in_data, out_data, params);
                break;
            case PF_Cmd_SMART_PRE_RENDER:
                err = PreRender(in_data, out_data, reinterpret_cast<PF_PreRenderExtra*>(extra));
                break;
            case PF_Cmd_SMART_RENDER:
                err = SmartRender(in_data, out_data, reinterpret_cast<PF_SmartRenderExtra*>(extra));
                break;
            default:
                break;
        }
    } catch (PF_Err& thrown_err) {
        err = thrown_err;
    } catch (...) {
        err = PF_Err_INTERNAL_STRUCT_DAMAGED;
    }
    return err;
}
