#pragma once

#define PF_DEEP_COLOR_AWARE 1

#include "AEConfig.h"
#include "entry.h"
#include "AE_Effect.h"
#include "AE_EffectCB.h"
#include "AE_Macros.h"
#include "Param_Utils.h"
#include "AE_EffectCBSuites.h"
#include "AE_GeneralPlug.h"
#include "Smart_Utils.h"

#ifdef AE_OS_WIN
    #ifndef NOMINMAX
        #define NOMINMAX
    #endif
    #include <windows.h>
#endif

#define A3DR_NAME           "Anime 3D Relight"
#define A3DR_MATCH_NAME     "A3DR_Anime3DRelight"
#define A3DR_CATEGORY       "Anime 3D Relight"
#define A3DR_DESCRIPTION    "GPU-accelerated 3D Anime Relighting (DX11 HLSL, AE 2021-2026+)"

#define MAJOR_VERSION       1
#define MINOR_VERSION       0
#define BUG_VERSION         0
#define STAGE_VERSION       PF_Stage_DEVELOP
#define BUILD_VERSION       1

// Exact OutFlags shared between GlobalSetup and Anime3DRelightPiPL.r:
//   OUT_FLAGS  = PF_OutFlag_DEEP_COLOR_AWARE (0x02000000)
//              | PF_OutFlag_SEND_UPDATE_PARAMS_UI (0x04000000)
//              = 0x06000000
//   OUT_FLAGS2 = PF_OutFlag2_I_USE_3D_LIGHTS (0x4)
//              | PF_OutFlag2_PARAM_GROUP_START_COLLAPSED_FLAG (0x8)
//              | PF_OutFlag2_SUPPORTS_SMART_RENDER (0x400)
//              | PF_OutFlag2_FLOAT_COLOR_AWARE (0x1000)
//              | PF_OutFlag2_SUPPORTS_THREADED_RENDERING (0x08000000)
//              = 0x0800140C
#define A3DR_OUT_FLAGS      0x06000000
#define A3DR_OUT_FLAGS2     0x0800140C

enum {
    A3DR_INPUT = 0,
    A3DR_VIEW,
    A3DR_MODE,
    A3DR_DEPTH_LAYER,
    A3DR_PROJ_LAYER,
    A3DR_USE_AE_LIGHTS,

    A3DR_LIGHT_GROUP_START,
    A3DR_LIGHT1_ENABLE,
    A3DR_LIGHT_POS_3D,
    A3DR_LIGHT_COLOR,
    A3DR_LIGHT_INTENSITY,
    A3DR_LIGHT_FALLOFF,
    A3DR_ANGLE_SCALE,
    A3DR_LIGHT_GROUP_END,

    A3DR_LIGHT2_GROUP_START,
    A3DR_LIGHT2_ENABLE,
    A3DR_LIGHT2_TYPE,
    A3DR_LIGHT2_POS_3D,
    A3DR_LIGHT2_COLOR,
    A3DR_LIGHT2_INTENSITY,
    A3DR_LIGHT2_FALLOFF,
    A3DR_LIGHT2_CONE,
    A3DR_LIGHT2_REMOVE_BTN,
    A3DR_LIGHT2_GROUP_END,

    A3DR_LIGHT3_GROUP_START,
    A3DR_LIGHT3_ENABLE,
    A3DR_LIGHT3_TYPE,
    A3DR_LIGHT3_POS_3D,
    A3DR_LIGHT3_COLOR,
    A3DR_LIGHT3_INTENSITY,
    A3DR_LIGHT3_FALLOFF,
    A3DR_LIGHT3_CONE,
    A3DR_LIGHT3_REMOVE_BTN,
    A3DR_LIGHT3_GROUP_END,

    A3DR_ADD_LIGHT_BTN,

    A3DR_LOOK_GROUP_START,
    A3DR_RELIEF_DEPTH,
    A3DR_SHADOW_STRENGTH,
    A3DR_AMBIENT,
    A3DR_GLOW,
    A3DR_TRANSPARENT_BG,
    A3DR_LOOK_GROUP_END,

    A3DR_ADV_GROUP_START,
    A3DR_DEPTH_SMOOTH,
    A3DR_LIGHT_BLUR,
    A3DR_SHADOW_SOFTNESS,
    A3DR_LIGHT_CONTRAST,
    A3DR_COLOR_TINT,
    A3DR_RIM_LIGHT,
    A3DR_RIM_SHARPNESS,
    A3DR_STRIPE_DENSITY,
    A3DR_PATTERN_ANGLE,
    A3DR_SOURCE_ORB,
    A3DR_MESH_YAW,
    A3DR_MESH_PITCH,
    A3DR_DEPTH_CACHE_ID,
    A3DR_LIGHT2_SHOWN,
    A3DR_LIGHT3_SHOWN,
    A3DR_ADV_GROUP_END,

    A3DR_NUM_PARAMS
};

// Persistent parameter IDs (NEVER renumber 1..32 to keep 100% compatibility with v1.0.x .aep projects!)
enum {
    ID_VIEW = 1,
    ID_MODE,
    ID_DEPTH_LAYER,
    ID_PROJ_LAYER,
    ID_USE_AE_LIGHTS,

    ID_LIGHT_GROUP_START,
    ID_LIGHT_POS_3D,
    ID_LIGHT_COLOR,
    ID_LIGHT_INTENSITY,
    ID_LIGHT_FALLOFF,
    ID_ANGLE_SCALE,
    ID_LIGHT_GROUP_END,

    ID_LOOK_GROUP_START,
    ID_RELIEF_DEPTH,
    ID_SHADOW_STRENGTH,
    ID_AMBIENT,
    ID_GLOW,
    ID_LOOK_GROUP_END,

    ID_ADV_GROUP_START,
    ID_DEPTH_SMOOTH,
    ID_LIGHT_BLUR,
    ID_SHADOW_SOFTNESS,
    ID_LIGHT_CONTRAST,
    ID_COLOR_TINT,
    ID_RIM_LIGHT,
    ID_STRIPE_DENSITY,
    ID_PATTERN_ANGLE,
    ID_SOURCE_ORB,
    ID_MESH_YAW,
    ID_MESH_PITCH,
    ID_DEPTH_CACHE_ID,
    ID_ADV_GROUP_END,

    // v1.1.0 Multi-Light persistent IDs (33..51)
    ID_LIGHT1_ENABLE = 33,

    ID_LIGHT2_GROUP_START = 34,
    ID_LIGHT2_ENABLE,
    ID_LIGHT2_TYPE,
    ID_LIGHT2_POS_3D,
    ID_LIGHT2_COLOR,
    ID_LIGHT2_INTENSITY,
    ID_LIGHT2_FALLOFF,
    ID_LIGHT2_CONE,
    ID_LIGHT2_GROUP_END,

    ID_LIGHT3_GROUP_START = 43,
    ID_LIGHT3_ENABLE,
    ID_LIGHT3_TYPE,
    ID_LIGHT3_POS_3D,
    ID_LIGHT3_COLOR,
    ID_LIGHT3_INTENSITY,
    ID_LIGHT3_FALLOFF,
    ID_LIGHT3_CONE,
    ID_LIGHT3_GROUP_END,

    ID_RIM_SHARPNESS = 52,
    ID_TRANSPARENT_BG = 53,

    // v1.1.2 Dynamic + Add / - Remove Light persistent IDs (54..58)
    ID_LIGHT2_REMOVE_BTN = 54,
    ID_LIGHT3_REMOVE_BTN = 55,
    ID_ADD_LIGHT_BTN = 56,
    ID_LIGHT2_SHOWN = 57,
    ID_LIGHT3_SHOWN = 58
};

extern "C" {
    DllExport PF_Err PluginDataEntryFunction(
        PF_PluginDataPtr inPtr,
        PF_PluginDataCB inPluginDataCallBackPtr,
        SPBasicSuite* inSPBasicSuitePtr,
        const char* inHostName,
        const char* inHostVersion
    );

    DllExport PF_Err EffectMain(
        PF_Cmd cmd,
        PF_InData* in_data,
        PF_OutData* out_data,
        PF_ParamDef* params[],
        PF_LayerDef* output,
        void* extra
    );
}
