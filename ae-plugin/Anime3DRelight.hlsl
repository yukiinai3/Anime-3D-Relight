// ============================================================================
// Anime 3D Relight — DirectX 11 HLSL Shader Model 5.0 (Ultra-Fast GPU Pipeline)
// Hot-reloadable: edit this file next to Anime3DRelight.aex and scrub AE to update live!
// Optimizations:
//   - Native GPU ARGB <-> RGBA swizzle & 8/16/32bpc scaling (ZERO CPU pixel loops!)
//   - GPU-native RG-packed 16-bit depth bilinear unpack OR hardware grayscale depth video
//   - VRAM-cached Dual-Scale Depth Filter & C1-Smooth Normal (skipped while dragging lights!)
//   - Clean Matte Anime v2: 44-step Shadow Raymarch + Light Denoise + Ink Preserve + 5-Level Kawase Glow
// ============================================================================

cbuffer RelightCB : register(b0) {
    float2 uResolution;
    float2 uTexelSize;

    float2 uPassDir;
    float  uAspect;
    float  uReliefScale;

    int    uViewMode;        // 0=Final, 1=LightPass, 2=Depth, 3=Normal, 4=Mesh3D
    int    uLightType;       // 0=Point, 1=Spot, 2=Stripe, 3=LayerProjection
    int    uHasDepth;
    int    uHasProjection;

    float3 uLightPos;        // View space: x in [-aspect, aspect], y in [-1, 1], z in [-0.5, 2.0]
    float  uLightIntensity;

    float3 uLightColor;
    float  uLightFalloff;

    float  uSpotAngle;       // radians
    float  uSpotSoftness;
    float  uStripeFreq;
    float  uStripeAngle;     // radians

    float  uStripeWidth;
    float  uGoboScale;
    float  uGoboAngle;       // radians
    int    uShowSourceOrb;

    float  uDepthSmooth;
    float  uLightBlur;
    float  uShadowStrength;
    float  uShadowSoftness;

    float  uShadowThickness;
    float  uLightContrast;
    float  uTintStrength;
    float  uAmbientBase;

    float  uRimStrength;
    float  uGlowIntensity;
    float  uGlowSpread;
    float  uGlowThreshold;

    float  uGlowWeight;
    int    uIsFirstDepthPass;
    float2 uHalfPixel;

    float4x4 uMVP;

    // GPU native AE pixel format & depth unpack controls
    float  uInScale;         // 1.0 for 8bpc/32bpc, 65535.0/32768.0 for AE 16bpc
    float  uOutScale;        // 1.0 for 8bpc/32bpc, 32768.0/65535.0 for AE 16bpc
    float  uDepthScale;      // 1.0 for 8bpc/32bpc, 65535.0/32768.0 for AE 16bpc
    float  uProjScale;       // 1.0 for 8bpc/32bpc, 65535.0/32768.0 for AE 16bpc

    float2 uDepthSize;       // Depth texture dimensions for GPU RG-packed bilinear unpack
    int    uDepthMode;       // 0 = AE grayscale, 1 = AE RG-packed PNG, 2 = native R16_UNORM (.a3d cache!)
    int    uSwizzleOutput;   // 1 = write AE ARGB order directly (a, r, g, b)

    int    uLightPassMode;      // 0=First light + ambient, 1=Additive light only, 2=Ambient only (0 lights)
    int    uActiveLightCount;
    float  uRimSharpness;       // 0.0 (soft dreamy rim) .. 1.0 (razor-sharp cel rim)
    int    uTransparentBG;      // 0=Opaque (normal), 1=Transparent Background (Unmult light/rim/glow over alpha!)

    float4 uAllLightPos[3];     // xyz = pos, w = enabled (1.0 / 0.0)
    float4 uAllLightColor[3];   // rgb = color, a = intensity
};

Texture2D tTex0 : register(t0);
Texture2D tTex1 : register(t1);
Texture2D tTex2 : register(t2);
Texture2D tTex3 : register(t3);
Texture2D tTex4 : register(t4);
Texture2D tTex5 : register(t5);

SamplerState sLinear : register(s0);
SamplerState sPoint  : register(s1);

struct VSOut {
    float4 pos : SV_POSITION;
    float2 uv  : TEXCOORD0;
};

VSOut VS_Quad(uint vid : SV_VertexID) {
    VSOut o;
    float2 p = float2((vid == 1) ? 3.0 : -1.0, (vid == 2) ? 3.0 : -1.0);
    o.pos = float4(p, 0.0, 1.0);
    o.uv = float2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
    return o;
}

// Helper: sample AE native ARGB upload texture -> RGBA linear float
float4 sampleAEInput(float2 uv) {
    float4 raw = tTex0.Sample(sLinear, uv) * uInScale;
    // AE pixel layout in memory is (alpha, red, green, blue) -> texture (r=A, g=R, b=G, a=B)
    return float4(raw.g, raw.b, raw.a, raw.r);
}

float4 sampleAEProj(float2 uv) {
    float4 raw = tTex2.Sample(sLinear, uv) * uProjScale;
    return float4(raw.g, raw.b, raw.a, raw.r);
}

float4 packAEOutput(float4 rgba) {
    float4 s = rgba * uOutScale;
    if (uSwizzleOutput == 1) {
        return float4(s.a, s.r, s.g, s.b);
    }
    return s;
}

float unpackRGCorner(int2 coord, int2 maxCoord) {
    int2 c = clamp(coord, int2(0, 0), maxCoord);
    float4 raw = tTex1.Load(int3(c, 0)) * uDepthScale;
    // AE ARGB -> R=raw.g, G=raw.b
    float rByte = floor(saturate(raw.g) * 255.0 + 0.5);
    float gByte = floor(saturate(raw.b) * 255.0 + 0.5);
    return saturate((rByte * 256.0 + gByte) / 65535.0);
}

// GPU-native depth sampler: supports native 16-bit R16_UNORM (.a3d), 16-bit RG-packed PNG, and grayscale layers!
float sampleRawDepth(float2 uv) {
    if (uHasDepth == 0) {
        float2 c = uv * 2.0 - 1.0;
        float rad = saturate(1.0 - dot(c, c) * 0.45);
        float3 col = sampleAEInput(uv).rgb;
        float lum = dot(col, float3(0.299, 0.587, 0.114));
        return saturate(rad * 0.72 + lum * 0.22);
    }
    if (uDepthMode == 2) {
        // Native 16-bit R16_UNORM hardware bilinear sample (65,536 levels, ZERO banding, ZERO AE Depth Layer!)
        return saturate(tTex1.Sample(sLinear, uv).r);
    }
    if (uDepthMode == 1) {
        // Unpack RG-packed 16-bit texels BEFORE bilinear blending (zero wrap-around ringing!)
        float2 fc = uv * uDepthSize - 0.5;
        int2 i0 = (int2)floor(fc);
        float2 f = frac(fc);
        int2 maxC = max((int2)uDepthSize - int2(1, 1), int2(0, 0));
        float d00 = unpackRGCorner(i0, maxC);
        float d10 = unpackRGCorner(i0 + int2(1, 0), maxC);
        float d01 = unpackRGCorner(i0 + int2(0, 1), maxC);
        float d11 = unpackRGCorner(i0 + int2(1, 1), maxC);
        return lerp(lerp(d00, d10, f.x), lerp(d01, d11, f.x), f.y);
    }
    // Standard grayscale AE layer
    float4 raw = tTex1.Sample(sLinear, uv) * uDepthScale;
    return saturate(dot(float3(raw.g, raw.b, raw.a), float3(0.299, 0.587, 0.114)));
}

// ============================================================================
// Pass 1A & 1B: Dual-Scale Depth Filter (VRAM-cached per frame!)
//   R = Edge-preserving depth (sharp finger/silhouette shadows)
//   G = Macro smooth depth (ignores 2D black ink lines -> ZERO plastic emboss!)
// ============================================================================
float2 readDepthPair(float2 uv) {
    if (uIsFirstDepthPass == 1) {
        float v = sampleRawDepth(uv);
        return float2(v, v);
    }
    return tTex1.Sample(sLinear, uv).rg;
}

float4 PS_DepthFilter(VSOut inp) : SV_TARGET {
    float2 uv = inp.uv;
    float2 center = readDepthPair(uv);
    float3 centerC = sampleAEInput(uv).rgb;

    // Resolution-independent physical step for wide Macro Normals (G channel)
    float resScale = max(1.0, uResolution.x / 1280.0);
    float2 stepUnit = uTexelSize * resScale;

    // Native 1-pixel exact RGB-Guided Joint Bilateral Upsampling for Edge Depth (R channel)!
    // Snaps low-res AI depth silhouette smoothly onto full-res anti-aliased anime outlines -> ZERO stair-step jaggies!
    float edgeRadius = lerp(3.0, 8.0, uDepthSmooth);
    float sigmaSE = max(edgeRadius * 0.52, 1.0);
    float inv2SE = 1.0 / (2.0 * sigmaSE * sigmaSE);
    float inv2CE = 1.0 / (2.0 * 0.085 * 0.085); // Tighter RGB color guide hugs anti-aliased anime silhouette edges!
    float inv2DE = 1.0 / (2.0 * 0.16 * 0.16);   // Allow depth to slide smoothly onto the true RGB edge!

    float macroRadius = lerp(2.0, 14.0, uDepthSmooth);
    float sigmaSM = max(macroRadius * 0.55, 1.0);
    float inv2SM = 1.0 / (2.0 * sigmaSM * sigmaSM);
    float inv2DM = 1.0 / (2.0 * 0.12 * 0.12);

    float sumEdge = center.x;
    float wEdgeSum = 1.0;
    float sumMacro = center.y;
    float wMacroSum = 1.0;

    [unroll(29)]
    for (int i = -14; i <= 14; i++) {
        if (i == 0) continue;
        float fi = (float)i;
        if (abs(fi) > macroRadius + 0.5) continue;

        float2 suvMacro = clamp(uv + uPassDir * stepUnit * (fi * 1.95), 0.001, 0.999);
        float sdMacro = readDepthPair(suvMacro).y;
        float ddM = sdMacro - center.y;
        float wM = exp(-(fi * fi) * inv2SM - (ddM * ddM) * inv2DM);
        sumMacro += sdMacro * wM;
        wMacroSum += wM;

        if (abs(fi) <= edgeRadius + 0.5) {
            // Use native 1px uTexelSize (NOT scaled stepUnit!) so 1080p/4K edges stay sub-pixel smooth!
            float2 suvEdge = clamp(uv + uPassDir * uTexelSize * fi, 0.001, 0.999);
            float sdEdge = readDepthPair(suvEdge).x;
            float3 sc = sampleAEInput(suvEdge).rgb;
            float3 dc = sc - centerC;
            float ddE = sdEdge - center.x;
            float wE = exp(-(fi * fi) * inv2SE - dot(dc, dc) * inv2CE - (ddE * ddE) * inv2DE);
            sumEdge += sdEdge * wE;
            wEdgeSum += wE;
        }
    }

    return float4(sumEdge / wEdgeSum, sumMacro / wMacroSum, 0.0, 1.0);
}

// ============================================================================
// Pass 2: C1-Smooth Macro Volume Normal & Soft Crevice AO (1:1 Web Studio Look!)
// ============================================================================
float3 uvToMacroPos(float2 uv) {
    float d = tTex0.Sample(sLinear, clamp(uv, 0.001, 0.999)).g;
    float2 ndc = float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    return float3(ndc.x * uAspect, ndc.y, (d - 0.5) * uReliefScale);
}

float4 PS_Normal(VSOut inp) : SV_TARGET {
    float2 uv = inp.uv;
    float resScale = max(1.0, uResolution.x / 1280.0);
    float2 stepUnit = uTexelSize * resScale;
    float2 s1 = stepUnit * 5.0;
    float2 s2 = stepUnit * 11.0;

    float3 pC  = uvToMacroPos(uv);
    float3 pL1 = uvToMacroPos(uv - float2(s1.x, 0.0));
    float3 pR1 = uvToMacroPos(uv + float2(s1.x, 0.0));
    float3 pU1 = uvToMacroPos(uv - float2(0.0, s1.y));
    float3 pD1 = uvToMacroPos(uv + float2(0.0, s1.y));

    float3 pL2 = uvToMacroPos(uv - float2(s2.x, 0.0));
    float3 pR2 = uvToMacroPos(uv + float2(s2.x, 0.0));
    float3 pU2 = uvToMacroPos(uv - float2(0.0, s2.y));
    float3 pD2 = uvToMacroPos(uv + float2(0.0, s2.y));

    float dzR = abs(pR1.z - pC.z);
    float dzL = abs(pC.z - pL1.z);
    float wR = 1.0 / (0.0006 + dzR * dzR);
    float wL = 1.0 / (0.0006 + dzL * dzL);
    float3 dX1 = ((pR1 - pC) * wR + (pC - pL1) * wL) / (wR + wL);

    float dzU = abs(pU1.z - pC.z);
    float dzD = abs(pC.z - pD1.z);
    float wU = 1.0 / (0.0006 + dzU * dzU);
    float wD = 1.0 / (0.0006 + dzD * dzD);
    float3 dY1 = ((pU1 - pC) * wU + (pC - pD1) * wD) / (wU + wD);

    float3 dX2 = (pR2 - pL2) * 0.5;
    float3 dY2 = (pU2 - pD2) * 0.5;

    float3 n1 = normalize(cross(dX1, dY1));
    float3 n2 = normalize(cross(dX2, dY2));

    float cliff = max(abs(pR1.z - pL1.z), abs(pU1.z - pD1.z));
    float cliffMask = smoothstep(0.055, 0.16, cliff);
    float3 N = normalize(lerp(lerp(n1, n2, 0.85), n1, cliffMask));
    if (N.z < 0.0) N = -N;

    static const float2 OFF[8] = {
        float2(1.0, 0.0), float2(-1.0, 0.0), float2(0.0, 1.0), float2(0.0, -1.0),
        float2(0.707, 0.707), float2(-0.707, 0.707), float2(0.707, -0.707), float2(-0.707, -0.707)
    };
    float occ = 0.0;
    [unroll]
    for (int i = 0; i < 8; i++) {
        float3 pS = uvToMacroPos(uv + OFF[i] * stepUnit * 14.0);
        float3 v = pS - pC;
        float dist = length(v) + 1e-4;
        float bias = max(dot(N, v / dist) - 0.18, 0.0);
        float rangeCheck = smoothstep(0.28, 0.02, dist);
        occ += bias * rangeCheck;
    }
    float ao = clamp(1.0 - occ * 0.16, 0.45, 1.0);

    return float4(N * 0.5 + 0.5, ao);
}

// ============================================================================
// Pass 3: 44-Step Camera-Space Heightfield Shadow Raymarching + Multi-Mode Light
// ============================================================================
float ign(float2 p) {
    float3 magic = float3(0.06711056, 0.00583715, 52.9829189);
    return frac(magic.z * frac(dot(p, magic.xy)));
}

// Helper: map normalized depth [0..1] to 3D Z with realistic far-background recession!
// Foreground character (d > 0.32) is untouched; far background (d < 0.32) recedes naturally along -Z
// so a close-up light in front of the character does NOT light up a distant wall behind their head!
float depthToZ(float d) {
    float bgPush = pow(saturate((0.32 - d) / 0.32), 1.8) * uReliefScale * 1.45;
    return (d - 0.5) * uReliefScale - bgPush;
}

float3 uvDepthToPos(float2 uv, float d) {
    float2 ndc = float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    return float3(ndc.x * uAspect, ndc.y, depthToZ(d));
}

float2 posToUv(float3 p) {
    return float2((p.x / uAspect) * 0.5 + 0.5, 0.5 - p.y * 0.5);
}

float traceHeightfieldShadow(float3 P, float3 N, float3 targetPos, float2 fragPos) {
    if (uShadowStrength < 0.005) return 1.0;

    float3 toTarget = targetPos - P;
    float totalDist = length(toTarget);
    if (totalDist < 0.015) return 1.0;

    float3 Ldir = toTarget / totalDist;
    float jitter = ign(fragPos);
    float startBias = 0.012 + 0.014 * (1.0 - max(dot(N, Ldir), 0.0));
    float3 rayStart = P + N * 0.01;

    static const int STEPS = 44;
    float minVis = 1.0;
    float softK = max(0.035, uShadowSoftness * 0.26);
    // Scale occluder thickness with reliefScale so the character's head/body NEVER leaks light onto the background!
    float effThickness = max(uShadowThickness, uReliefScale * 1.45);

    [loop]
    for (int i = 1; i <= STEPS; i++) {
        float u = ((float)i - 0.5 + (jitter - 0.5) * 0.85) / (float)STEPS;
        float t = u * u;
        if (t > 0.96) break;

        float3 R = lerp(rayStart, targetPos, t);
        float2 suv = posToUv(R);
        if (suv.x <= 0.002 || suv.x >= 0.998 || suv.y <= 0.002 || suv.y >= 0.998) break;

        float sceneD = tTex0.SampleLevel(sLinear, suv, 0).r;
        float sceneZ = depthToZ(sceneD);

        float diff = sceneZ - R.z;
        if (diff > startBias * 0.65 && diff < effThickness) {
            float travel = t * totalDist;
            float entryGate = smoothstep(startBias * 0.65, startBias * 1.45, diff);
            float penumbra = saturate(1.0 - (diff - startBias * 0.65) / (softK * (0.45 + travel * 2.5)));
            float thickFade = smoothstep(effThickness, effThickness * 0.72, diff);
            float occ = lerp(1.0, penumbra, entryGate * thickFade);
            minVis = min(minVis, occ);
            if (minVis < 0.02) break;
        }
    }

    return lerp(1.0, minVis, uShadowStrength);
}

float4 PS_RelightRaw(VSOut inp) : SV_TARGET {
    float2 uv = inp.uv;
    float2 dPair = tTex0.Sample(sLinear, uv).rg;
    float depthEdge = dPair.r;
    float depthMacro = dPair.g;

    float4 normAo = tTex1.Sample(sLinear, uv);
    float3 N = normalize(normAo.rgb * 2.0 - 1.0);
    float ao = normAo.a;

    float3 P = uvDepthToPos(uv, depthMacro);
    float3 Pshadow = uvDepthToPos(uv, depthEdge);

    float3 Lpos = uLightPos;
    float3 toLight = Lpos - P;
    float dist = length(toLight) + 1e-4;
    float3 L = toLight / dist;

    float beamMask = 1.0;

    if (uLightType == 0) {
        beamMask = 1.0 / (1.0 + dist * dist * uLightFalloff * 2.2);
    } else if (uLightType == 1) {
        float3 spotDir = float3(0.0, 0.0, -1.0);
        float cosTheta = dot(-L, spotDir);
        float outerCos = cos(uSpotAngle);
        float innerCos = cos(uSpotAngle * (1.0 - clamp(uSpotSoftness, 0.05, 0.95)));
        float cone = smoothstep(outerCos, innerCos, cosTheta);
        float atten = 1.0 / (1.0 + dist * dist * uLightFalloff * 0.55);
        beamMask = cone * atten;
    } else if (uLightType == 2) {
        float projZ = max(0.25, Lpos.z - P.z + 0.55);
        float2 rel = (P.xy - Lpos.xy) / projZ;
        float ca = cos(uStripeAngle), sa = sin(uStripeAngle);
        float2 rot = float2(rel.x * ca - rel.y * sa, rel.x * sa + rel.y * ca);
        float wave = frac(rot.x * uStripeFreq * 0.65);
        float halfW = clamp(uStripeWidth, 0.04, 0.92);
        float edge = 0.06 + uShadowSoftness * 0.14;
        float stripe = smoothstep(0.0, edge, wave) * (1.0 - smoothstep(halfW - edge, halfW, wave));
        float radial = exp(-dot(P.xy - Lpos.xy, P.xy - Lpos.xy) * (0.25 + uLightFalloff * 0.22));
        beamMask = stripe * radial;
    } else if (uLightType == 3) {
        float projZ = max(0.22, Lpos.z - P.z + 0.65);
        float2 rel = (P.xy - Lpos.xy) / (projZ * max(0.2, uGoboScale));
        float ca = cos(uGoboAngle), sa = sin(uGoboAngle);
        float2 rot = float2(rel.x * ca - rel.y * sa, rel.x * sa + rel.y * ca);
        float2 gUv = float2(rot.x * (0.5 / uAspect) + 0.5, 0.5 - rot.y * 0.5);
        float inBounds = step(0.0, gUv.x) * step(gUv.x, 1.0) * step(0.0, gUv.y) * step(gUv.y, 1.0);
        float gVal = 0.0;
        if (uHasProjection == 1) {
            float4 gs = sampleAEProj(clamp(gUv, 0.0, 1.0));
            float luma = dot(gs.rgb, float3(0.299, 0.587, 0.114));
            gVal = max(luma * gs.a, gs.a * step(0.05, luma));
        } else {
            gVal = smoothstep(0.5, 0.1, length(gUv - 0.5));
        }
        float atten = 1.0 / (1.0 + dist * dist * uLightFalloff * 0.35);
        beamMask = gVal * inBounds * atten;
    }

    float3 shadowTarget = Lpos;
    if (uLightType == 2) {
        shadowTarget = Pshadow + normalize(float3(Lpos.x * 0.65, Lpos.y * 0.65 + 0.25, 1.15)) * 1.4;
    }
    float shadow = traceHeightfieldShadow(Pshadow, N, shadowTarget, inp.pos.xy);

    float rawNdotL = dot(N, L);
    // Exact Web Studio Clean Matte Anime diffuse curve (punchy 3D shading!)
    float wrapLambert = saturate((rawNdotL + 0.15) / 1.15);
    float diffuse = pow(wrapLambert, 1.05);
    if (uLightType == 3) {
        diffuse = lerp(diffuse, max(wrapLambert, 0.45), 0.55);
    }

    // 1. Directional Front/Side Silhouette Rim Light (responds smoothly to Rim Sharpness!)
    float sRim = saturate(uRimSharpness);
    float2 rimDir = normalize(float2(L.x, -L.y) + float2(1e-4, 0.0));
    float2 rimPerp = float2(-rimDir.y, rimDir.x);
    float sidePx = lerp(8.0, 3.2, sRim);
    float2 rimBase = rimDir * (sidePx / min(uResolution.x, 1280.0)) * float2(1.0, uAspect);
    float2 perpStep = rimPerp * (lerp(2.8, 1.4, sRim) / min(uResolution.x, 1280.0)) * float2(1.0, uAspect);

    float dN0 = tTex0.Sample(sLinear, clamp(uv + rimBase, 0.001, 0.999)).r;
    float dN1 = tTex0.Sample(sLinear, clamp(uv + rimBase * 0.55, 0.001, 0.999)).r;
    float dN2 = tTex0.Sample(sLinear, clamp(uv + rimBase + perpStep, 0.001, 0.999)).r;
    float dN3 = tTex0.Sample(sLinear, clamp(uv + rimBase - perpStep, 0.001, 0.999)).r;
    float dNeighbor = (dN0 * 0.35 + dN1 * 0.25 + dN2 * 0.20 + dN3 * 0.20);

    float trueSilhouetteEdge = smoothstep(lerp(0.045, 0.068, sRim), lerp(0.22, 0.145, sRim), depthEdge - dNeighbor);
    float rim = trueSilhouetteEdge * uRimStrength * beamMask * (0.4 + 0.6 * shadow);

    // 2. Adjustable 360-degree Backlight Silhouette Rim (0% = soft cinematic glow .. 75% = crisp cel .. 100% = razor hairline!)
    float zBehind = P.z - Lpos.z;
    float backFactor = smoothstep(-0.04, 0.14, zBehind);
    float backRim = 0.0;
    if (backFactor > 0.001 && uRimStrength > 0.001 && (uLightType == 0 || uLightType == 1)) {
        static const float2 BDIRS[8] = {
            float2(1.0, 0.0), float2(-1.0, 0.0), float2(0.0, 1.0), float2(0.0, -1.0),
            float2(0.7071, 0.7071), float2(-0.7071, 0.7071), float2(0.7071, -0.7071), float2(-0.7071, -0.7071)
        };
        float normPx = 1.0 / min(uResolution.x, 1280.0);
        float sCurve = pow(sRim, 0.75);
        float r1Px = lerp(3.6, 1.15, sCurve);
        float r2Px = lerp(8.5, 2.00, sCurve);
        float2 rTight = float2(r1Px * normPx, r1Px * normPx * uAspect);
        float2 rCrisp = float2(r2Px * normPx, r2Px * normPx * uAspect);

        float maxDrop1 = 0.0, sumDrop1 = 0.0;
        float maxDrop2 = 0.0, sumDrop2 = 0.0;
        [unroll]
        for (int bi = 0; bi < 8; bi++) {
            float d1 = tTex0.Sample(sLinear, clamp(uv + BDIRS[bi] * rTight, 0.001, 0.999)).r;
            float d2 = tTex0.Sample(sLinear, clamp(uv + BDIRS[bi] * rCrisp, 0.001, 0.999)).r;
            float drop1 = max(depthEdge - d1, 0.0);
            float drop2 = max(depthEdge - d2, 0.0);
            maxDrop1 = max(maxDrop1, drop1);
            sumDrop1 += drop1;
            maxDrop2 = max(maxDrop2, drop2);
            sumDrop2 += drop2;
        }
        float edge1 = smoothstep(lerp(0.040, 0.068, sRim), lerp(0.210, 0.138, sRim), lerp(maxDrop1, sumDrop1 * 0.34, 0.30));
        float edge2 = smoothstep(lerp(0.050, 0.088, sRim), lerp(0.240, 0.165, sRim), lerp(maxDrop2, sumDrop2 * 0.34, 0.30));
        float outerW = lerp(0.55, 0.16, sCurve);
        float edgePow = lerp(0.95, 1.60, sRim);
        float silRim = pow(saturate(edge1 * 0.95 + edge2 * outerW), edgePow);

        // Soft grazing Fresnel wrap only appears at lower Rim Sharpness (< 65%) for dreamy atmospheric look
        float softWrapAmt = saturate((0.65 - sRim) / 0.65);
        float fgMask = smoothstep(0.24, 0.45, depthEdge);
        float fresnelWrap = pow(saturate(1.0 - max(N.z, 0.0)), 2.2) * fgMask * (0.28 * softWrapAmt);

        // Backlight reach attenuation (respects Spot cone when Spot mode is selected)
        float backAtten = 1.0 / (1.0 + dist * dist * uLightFalloff * 0.72);
        if (uLightType == 1) {
            float3 spotDir = float3(0.0, 0.0, -1.0);
            float cosTheta = dot(-L, spotDir);
            float outerCos = cos(uSpotAngle);
            float innerCos = cos(uSpotAngle * (1.0 - clamp(uSpotSoftness, 0.05, 0.95)));
            backAtten *= smoothstep(outerCos, innerCos, cosTheta);
        }

        float rimGain = lerp(2.35, 1.95, sRim);
        backRim = (silRim + fresnelWrap * (0.35 + 0.65 * edge2)) * backFactor * backAtten * (uRimStrength * rimGain);
    }

    float matteLight = diffuse * shadow * beamMask * ao * uLightIntensity;
    return float4(matteLight, rim * uLightIntensity, backRim * uLightIntensity, shadow);
}

// ============================================================================
// Pass 4A & 4B: Depth-Aware Light Matte Denoise (Silky Cinema Light Pass)
// ============================================================================
float4 PS_LightDenoise(VSOut inp) : SV_TARGET {
    float2 uv = inp.uv;
    float4 centerL = tTex0.Sample(sLinear, uv);
    float centerD = tTex1.Sample(sLinear, uv).r;

    float resScale = max(1.0, uResolution.x / 1280.0);
    float2 stepUnit = uTexelSize * resScale;

    int isGobo = (uLightType == 3) ? 1 : 0;
    float radius = (isGobo == 1) ? 2.5 : lerp(2.0, 12.0, uLightBlur);
    float sigmaS = max(radius * 0.5, 0.8);
    float inv2S = 1.0 / (2.0 * sigmaS * sigmaS);
    float inv2D = 1.0 / (2.0 * 0.055 * 0.055);
    float stride = (isGobo == 1) ? 1.0 : 1.65;

    float4 sum = centerL;
    float wSum = 1.0;

    // Keep backRim (channel B) RAZOR-SHARP! Only apply 1-pixel native anti-aliasing (bypass wide 12px shadow blur!)
    float rimSum = centerL.b;
    float rimWSum = 1.0;

    // 1-pixel native silhouette Anti-Aliasing taps (smooths jagged 1-bit depth boundaries into cinema-grade AA!)
    [unroll]
    for (int aa = -1; aa <= 1; aa += 2) {
        float2 aaUv = clamp(uv + uPassDir * uTexelSize * (float)aa, 0.001, 0.999);
        float4 aaL = tTex0.Sample(sLinear, aaUv);
        float aaD = tTex1.Sample(sLinear, aaUv).r;
        // Soft edge AA weight: stays strong on smooth surfaces, gently feathers sharp depth cliffs (0.18 floor)
        float aaW = lerp(0.18, 0.65, exp(-((aaD - centerD) * (aaD - centerD)) * inv2D));
        sum += aaL * aaW;
        wSum += aaW;

        // Tight 1px sub-pixel AA for backlight cel rim (eliminates stair-stepping while keeping edge razor-crisp!)
        float rimAAW = lerp(0.16, 0.32, exp(-((aaD - centerD) * (aaD - centerD)) * inv2D));
        rimSum += aaL.b * rimAAW;
        rimWSum += rimAAW;
    }

    [unroll(25)]
    for (int i = -12; i <= 12; i++) {
        if (i == 0) continue;
        float fi = (float)i;
        if (abs(fi) > radius + 0.5) continue;

        float2 suv = clamp(uv + uPassDir * stepUnit * (fi * stride), 0.001, 0.999);
        float4 sL = tTex0.Sample(sLinear, suv);
        float sD = tTex1.Sample(sLinear, suv).r;
        float dd = sD - centerD;
        float w = exp(-(fi * fi) * inv2S - (dd * dd) * inv2D);
        sum += sL * w;
        wSum += w;
    }

    float4 result = sum / max(wSum, 1e-5);
    float sharpRim = rimSum / max(rimWSum, 1e-5);
    // Above 65% sharpness: pure 1px AA crisp cel rim; below 65%: smoothly blends in cinematic softness!
    float softMix = saturate((0.65 - uRimSharpness) / 0.65);
    result.b = lerp(sharpRim, result.b, softMix * softMix);
    return result;
}

// ============================================================================
// Pass 5: Multiplicative Anime Luma-Matte Compositor (Ink-Line Preservation)
// ============================================================================
struct ShadeOut {
    float4 hdr       : SV_TARGET0;
    float4 lightPass : SV_TARGET1;
};

ShadeOut PS_ShadeCompose(VSOut inp) {
    float2 uv = inp.uv;
    float4 src = sampleAEInput(uv);
    float3 albedo = src.rgb;
    float depth = tTex1.Sample(sLinear, uv).r;

    float depthMatte = smoothstep(0.08, 0.55, depth);
    // When Transparent BG is enabled, omit flat ambient dark veil so unlit regions drop cleanly to 0% alpha!
    float3 baseDark = (uTransparentBG == 1) ? float3(0.0, 0.0, 0.0) : (albedo * uAmbientBase * lerp(0.04, 1.0, depthMatte));

    ShadeOut o;
    if (uLightPassMode == 2) {
        o.hdr = float4(baseDark, src.a);
        o.lightPass = float4(0.0, 0.0, 0.0, src.a);
        return o;
    }

    float4 L = tTex2.Sample(sLinear, uv);
    float shapedLight = pow(max(L.r, 0.0), uLightContrast);
    float rim = L.g;
    float backRim = max(L.b, 0.0);

    float luma = dot(albedo, float3(0.299, 0.587, 0.114));
    float inkPreserve = smoothstep(0.06, 0.26, luma);

    float3 monoTinted = lerp(
        uLightColor * 0.18,
        lerp(uLightColor * 1.08, float3(1.0, 1.0, 1.0), smoothstep(0.72, 1.0, luma)),
        smoothstep(0.06, 0.76, luma)
    );
    monoTinted *= lerp(0.15, 1.0, inkPreserve);
    float3 gradedAlbedo = lerp(albedo, monoTinted, uTintStrength);

    float3 litColor = gradedAlbedo * lerp(float3(1.0, 1.0, 1.0), uLightColor * 1.15, 0.55) * shapedLight;
    litColor += uLightColor * (rim * 0.75) * inkPreserve;

    // Crisp cel-anime backlight silhouette rim (sharp core, clean color, zero foggy smear!)
    if (backRim > 0.0005) {
        float3 rimTint = lerp(uLightColor * 1.12, float3(1.0, 1.0, 1.0), saturate(backRim * 0.25));
        float backInk = lerp(0.82, 1.0, inkPreserve);
        litColor += rimTint * (backRim * 0.95) * backInk;
    }

    float3 hdr = (uLightPassMode == 0) ? (baseDark + litColor) : litColor;

    if (uShowSourceOrb == 1 && uLightType == 0) {
        float3 P = uvDepthToPos(uv, depth);
        float d2d = length(P.xy - uLightPos.xy);
        float orbCore = exp(-d2d * d2d * 1450.0);
        float orbHalo = exp(-d2d * d2d * 190.0) * 0.35;
        float orbVis = smoothstep(0.035, -0.015, P.z - uLightPos.z);
        hdr += (float3(1.0, 1.0, 1.0) * orbCore * 2.2 + uLightColor * orbHalo * 1.1) * orbVis * clamp(uLightIntensity * 0.45, 0.35, 1.6);
    }

    float outA = (uLightPassMode == 0) ? src.a : 0.0;
    float lp = max(shapedLight + rim * 0.35 + backRim * 0.75, 0.0);
    o.hdr = float4(hdr, outA);
    o.lightPass = float4(lp, lp, lp, outA);
    return o;
}

// ============================================================================
// Pass 6..11: 5-Level Dual Kawase HDR Optical Glow
// ============================================================================
float4 PS_GlowExtract(VSOut inp) : SV_TARGET {
    float3 c = tTex0.Sample(sLinear, inp.uv).rgb;
    float br = max(max(c.r, c.g), c.b);
    float soft = max(br - uGlowThreshold, 0.0);
    return float4(c * (soft / max(br, 1e-4)), 1.0);
}

float4 PS_KawaseDown(VSOut inp) : SV_TARGET {
    float2 uv = inp.uv;
    float2 hp = uHalfPixel * uGlowSpread;
    float3 sum = tTex0.Sample(sLinear, uv).rgb * 4.0;
    sum += tTex0.Sample(sLinear, uv - hp).rgb;
    sum += tTex0.Sample(sLinear, uv + hp).rgb;
    sum += tTex0.Sample(sLinear, uv + float2(hp.x, -hp.y)).rgb;
    sum += tTex0.Sample(sLinear, uv - float2(hp.x, -hp.y)).rgb;
    return float4(sum / 8.0, 1.0);
}

float4 PS_KawaseUp(VSOut inp) : SV_TARGET {
    float2 uv = inp.uv;
    float2 hp = uHalfPixel * uGlowSpread;
    float3 sum = tTex0.Sample(sLinear, uv + float2(-hp.x * 2.0, 0.0)).rgb;
    sum += tTex0.Sample(sLinear, uv + float2(-hp.x, hp.y)).rgb * 2.0;
    sum += tTex0.Sample(sLinear, uv + float2(0.0, hp.y * 2.0)).rgb;
    sum += tTex0.Sample(sLinear, uv + float2(hp.x, hp.y)).rgb * 2.0;
    sum += tTex0.Sample(sLinear, uv + float2(hp.x * 2.0, 0.0)).rgb;
    sum += tTex0.Sample(sLinear, uv + float2(hp.x, -hp.y)).rgb * 2.0;
    sum += tTex0.Sample(sLinear, uv + float2(0.0, -hp.y * 2.0)).rgb;
    sum += tTex0.Sample(sLinear, uv + float2(-hp.x, -hp.y)).rgb * 2.0;
    float3 base = tTex1.Sample(sLinear, uv).rgb;
    return float4(base + (sum / 12.0) * uGlowWeight, 1.0);
}

// ============================================================================
// Pass 12: Final ACES Filmic Composite + View Modes -> Native AE ARGB Output!
// ============================================================================
float3 acesFilm(float3 x) {
    return saturate((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
}

float4 PS_Composite(VSOut inp) : SV_TARGET {
    float2 uv = inp.uv;
    float alpha = sampleAEInput(uv).a;

    if (uViewMode == 1) {
        float lp = saturate(tTex3.Sample(sLinear, uv).r);
        float v = pow(max(lp, 0.0), 0.92);
        if (uTransparentBG == 1) {
            // AE PF_EffectWorld uses STRAIGHT alpha: white RGB with alpha = v -> zero dark halo over bright backgrounds!
            float outA = saturate(v);
            float outV = (outA > 1e-4) ? 1.0 : 0.0;
            return packAEOutput(float4(outV, outV, outV, outA));
        }
        return packAEOutput(float4(v, v, v, alpha));
    }
    if (uViewMode == 2) {
        float d = tTex4.Sample(sLinear, uv).r;
        return packAEOutput(float4(d, d, d, alpha));
    }
    if (uViewMode == 3) {
        float3 n = tTex5.Sample(sLinear, uv).rgb;
        return packAEOutput(float4(n, alpha));
    }

    float3 hdr = tTex1.Sample(sLinear, uv).rgb;
    float3 glow = tTex2.Sample(sLinear, uv).rgb * uGlowIntensity * 0.42;
    float3 combined = acesFilm(hdr + glow);
    if (uTransparentBG == 1) {
        // Exact Knoll Unmult Straight Alpha for AE: straightRGB = combined / maxChannel, alpha = maxChannel -> ZERO dark fringe!
        float unmultA = saturate(max(combined.r, max(combined.g, combined.b)));
        float3 straightCol = (unmultA > 1e-4) ? saturate(combined / unmultA) : float3(0.0, 0.0, 0.0);
        return packAEOutput(float4(straightCol, unmultA));
    }
    return packAEOutput(float4(combined, alpha));
}

// ============================================================================
// Pass 13: 3D Displaced Relief Mesh View (ViewMode == 4)
// ============================================================================
struct MeshIn {
    float2 uv : POSITION;
};

struct MeshOut {
    float4 pos      : SV_POSITION;
    float2 uv       : TEXCOORD0;
    float3 worldPos : TEXCOORD1;
};

MeshOut VS_Mesh3D(MeshIn inp) {
    MeshOut o;
    o.uv = inp.uv;
    float d = tTex0.SampleLevel(sLinear, inp.uv, 0).g;
    float2 ndc = float2(inp.uv.x * 2.0 - 1.0, 1.0 - inp.uv.y * 2.0);
    float3 pos = float3(ndc.x * uAspect, ndc.y, (d - 0.5) * uReliefScale * 1.15);
    o.worldPos = pos;
    o.pos = mul(uMVP, float4(pos, 1.0));
    return o;
}

float4 PS_Mesh3D(MeshOut inp) : SV_TARGET {
    float2 uv = inp.uv;
    float3 hdr = tTex1.Sample(sLinear, uv).rgb + tTex2.Sample(sLinear, uv).rgb * uGlowIntensity * 0.4;
    float3 relit = acesFilm(hdr);

    float2 gCoord = uv * float2(48.0, 27.0);
    float2 fw = max(fwidth(gCoord), float2(1e-4, 1e-4));
    float2 grid = abs(frac(gCoord - 0.5) - 0.5) / fw;
    float lineMask = 1.0 - min(min(grid.x, grid.y), 1.0);

    float3 N = tTex3.Sample(sLinear, uv).rgb * 2.0 - 1.0;
    float clay = 0.25 + 0.75 * max(dot(N, normalize(float3(0.3, 0.5, 0.8))), 0.0);

    float3 col = lerp(relit, float3(0.45, 0.75, 1.0) * clay, lineMask * 0.18);
    [unroll]
    for (int li = 0; li < 3; li++) {
        if (uAllLightPos[li].w > 0.5) {
            float dL = length(inp.worldPos - uAllLightPos[li].xyz);
            col += uAllLightColor[li].rgb * exp(-dL * dL * 18.0) * 0.28;
        }
    }
    if (uTransparentBG == 1) {
        float meshA = saturate(max(col.r, max(col.g, col.b)));
        float3 straightMesh = (meshA > 1e-4) ? saturate(col / meshA) : float3(0.0, 0.0, 0.0);
        return packAEOutput(float4(straightMesh, meshA));
    }
    return packAEOutput(float4(col, 1.0));
}
