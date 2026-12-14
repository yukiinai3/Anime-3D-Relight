// ============================================================================
// Anime 3D Relight Engine (WebGL2) — Clean Matte Anime Pipeline v2
// Fixes plastic/embossed look by matching & surpassing the Blender+AE workflow:
//   1. Dual-Scale Depth Filtering:
//      - R: Edge-preserving 16-bit depth (sharp silhouettes & finger shadows)
//      - G: Pure spatial macro-smoothed depth (Blender 25x Blur Attribute -> silky clay normals, ZERO ink-line emboss!)
//   2. Macro Volume Normal Reconstruction (wide tangent basis, zero micro-bump)
//   3. 3D Heightfield Shadow Raymarching + Point/Spot/Stripe/Gobo Projection -> Raw Light Pass
//   4. Depth-Aware Light Pass Denoise & Softening (eliminates IGN grain; GPU upgrade of AE Fast Box Blur)
//   5. Pure Multiplicative Anime Luma-Matte Compositing with Ink-Line Preservation
//   6. 5-Level Dual Kawase HDR Optical Glow + ACES Filmic Composite + 3D Mesh View
// ============================================================================

const VS_QUAD = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

// Pass 1: Dual-Scale Depth Filter
// R = Edge-locked depth (for sharp shadows & silhouette matte)
// G = Macro smooth depth (pure depth-range blur, ignores RGB ink lines -> ZERO plastic emboss on glasses/outlines!)
const FS_GUIDED_DEPTH = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uColorTex;
uniform sampler2D uDepthTex;
uniform vec2 uTexelSize;
uniform vec2 uDir;        // (1,0) H-pass, (0,1) V-pass
uniform int uIsFirstPass; // 1 = unpack 16-bit RG
uniform float uSmooth;    // 0.0 .. 1.0

vec2 readDepthPair(vec2 uv) {
  vec4 d = texture(uDepthTex, uv);
  if (uIsFirstPass == 1) {
    float v = (d.r * 255.0 + d.g) / 256.0;
    return vec2(v, v);
  }
  return d.rg;
}

void main() {
  vec2 center = readDepthPair(vUv);
  vec3 centerC = texture(uColorTex, vUv).rgb;

  // 1) Edge-preserving depth (tighter radius, locks silhouette)
  float edgeRadius = mix(1.0, 5.0, uSmooth);
  float sigmaSE = max(edgeRadius * 0.5, 0.5);
  float inv2SE = 1.0 / (2.0 * sigmaSE * sigmaSE);
  float inv2CE = 1.0 / (2.0 * 0.14 * 0.14);
  float inv2DE = 1.0 / (2.0 * 0.07 * 0.07);

  // 2) Macro clay depth (wide radius, purely depth-aware -> ignores 2D black ink lines completely!)
  float macroRadius = mix(2.0, 16.0, uSmooth);
  float sigmaSM = max(macroRadius * 0.52, 1.0);
  float inv2SM = 1.0 / (2.0 * sigmaSM * sigmaSM);
  float inv2DM = 1.0 / (2.0 * 0.10 * 0.10);

  float sumEdge = center.x;
  float wEdgeSum = 1.0;

  float sumMacro = center.y;
  float wMacroSum = 1.0;

  for (int i = -16; i <= 16; i++) {
    if (i == 0) continue;
    float fi = float(i);
    if (abs(fi) > macroRadius + 0.5) continue;

    // Stride 1.5px on macro samples so 16 taps cover ~24px radius (like Blender 25x Blur Attribute!)
    vec2 suvMacro = clamp(vUv + uDir * uTexelSize * (fi * 1.5), 0.001, 0.999);
    float sdMacro = readDepthPair(suvMacro).y;
    float ddM = sdMacro - center.y;
    float wM = exp(-(fi * fi) * inv2SM - (ddM * ddM) * inv2DM);
    sumMacro += sdMacro * wM;
    wMacroSum += wM;

    if (abs(fi) <= edgeRadius + 0.5) {
      vec2 suvEdge = clamp(vUv + uDir * uTexelSize * fi, 0.001, 0.999);
      float sdEdge = readDepthPair(suvEdge).x;
      vec3 sc = texture(uColorTex, suvEdge).rgb;
      vec3 dc = sc - centerC;
      float ddE = sdEdge - center.x;
      float wE = exp(-(fi * fi) * inv2SE - dot(dc, dc) * inv2CE - (ddE * ddE) * inv2DE);
      sumEdge += sdEdge * wE;
      wEdgeSum += wE;
    }
  }

  fragColor = vec4(sumEdge / wEdgeSum, sumMacro / wMacroSum, 0.0, 1.0);
}
`;

// Pass 2: Smooth Macro Volume Normal Reconstruction (from G = macro smooth depth)
// Produces clean Blender-clay facial curvature without embossing glasses, hair strands, or ink lines!
const FS_NORMAL = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uDepthTex;
uniform vec2 uTexelSize;
uniform float uAspect;
uniform float uReliefScale;

vec3 getMacroPos(vec2 uv) {
  float d = texture(uDepthTex, clamp(uv, 0.001, 0.999)).g;
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3(ndc.x * uAspect, ndc.y, (d - 0.5) * uReliefScale);
}

void main() {
  // Wide multi-tap normal basis (4px & 9px) eliminates all micro-bump / rubbery skin grain
  vec2 s1 = uTexelSize * 4.0;
  vec2 s2 = uTexelSize * 9.0;

  vec3 pC = getMacroPos(vUv);

  vec3 pL1 = getMacroPos(vUv - vec2(s1.x, 0.0));
  vec3 pR1 = getMacroPos(vUv + vec2(s1.x, 0.0));
  vec3 pD1 = getMacroPos(vUv - vec2(0.0, s1.y));
  vec3 pU1 = getMacroPos(vUv + vec2(0.0, s1.y));

  vec3 pL2 = getMacroPos(vUv - vec2(s2.x, 0.0));
  vec3 pR2 = getMacroPos(vUv + vec2(s2.x, 0.0));
  vec3 pD2 = getMacroPos(vUv - vec2(0.0, s2.y));
  vec3 pU2 = getMacroPos(vUv + vec2(0.0, s2.y));

  // C1-smooth inverse-gradient weighted derivative (ZERO hard ternary branch flipping -> kills normal shimmer!)
  float dzR = abs(pR1.z - pC.z);
  float dzL = abs(pC.z - pL1.z);
  float wR = 1.0 / (0.0004 + dzR * dzR);
  float wL = 1.0 / (0.0004 + dzL * dzL);
  vec3 dX1 = ((pR1 - pC) * wR + (pC - pL1) * wL) / (wR + wL);

  float dzU = abs(pU1.z - pC.z);
  float dzD = abs(pC.z - pD1.z);
  float wU = 1.0 / (0.0004 + dzU * dzU);
  float wD = 1.0 / (0.0004 + dzD * dzD);
  vec3 dY1 = ((pU1 - pC) * wU + (pC - pD1) * wD) / (wU + wD);

  vec3 dX2 = (pR2 - pL2) * 0.5;
  vec3 dY2 = (pU2 - pD2) * 0.5;

  vec3 n1 = normalize(cross(dX1, dY1));
  vec3 n2 = normalize(cross(dX2, dY2));

  float cliff = max(abs(pR1.z - pL1.z), abs(pU1.z - pD1.z));
  float cliffMask = smoothstep(0.035, 0.11, cliff);
  vec3 N = normalize(mix(mix(n1, n2, 0.78), n1, cliffMask));
  if (N.z < 0.0) N = -N;

  // Soft wide-radius Crevice AO (only large cavities, zero small-line darkening)
  float occ = 0.0;
  const vec2 OFF[8] = vec2[8](
    vec2(1.0, 0.0), vec2(-1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, -1.0),
    vec2(0.707, 0.707), vec2(-0.707, 0.707), vec2(0.707, -0.707), vec2(-0.707, -0.707)
  );
  for (int i = 0; i < 8; i++) {
    vec3 pS = getMacroPos(vUv + OFF[i] * uTexelSize * 14.0);
    vec3 v = pS - pC;
    float dist = length(v) + 1e-4;
    float bias = max(dot(N, v / dist) - 0.18, 0.0);
    float rangeCheck = smoothstep(0.28, 0.02, dist);
    occ += bias * rangeCheck;
  }
  float ao = clamp(1.0 - occ * 0.16, 0.45, 1.0);

  fragColor = vec4(N * 0.5 + 0.5, ao);
}
`;

// Pass 3: Pure 3D Lighting + Heightfield Shadow Raymarching + Gobo Projection (Raw Matte Pass)
// Outputs:
//   R = Diffuse + Shadow + Beam matte intensity (pure clay render like Blender!)
//   G = Rim highlight mask (only true macro silhouette edges!)
//   B = Specular mask
//   A = Gobo RGB tint luma / mask
const FS_RELIGHT_RAW = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uDepthTex;
uniform sampler2D uNormalTex;
uniform sampler2D uGoboTex;

uniform vec2 uResolution;
uniform float uAspect;
uniform float uReliefScale;

uniform int uLightType;
uniform vec3 uLightPos;
uniform float uLightIntensity;
uniform float uLightFalloff;

uniform float uSpotAngle;
uniform float uSpotSoftness;
uniform float uStripeFreq;
uniform float uStripeAngle;
uniform float uStripeWidth;
uniform float uGoboScale;
uniform float uGoboAngle;

uniform float uShadowStrength;
uniform float uShadowSoftness;
uniform float uShadowThickness;
uniform float uToonHardness;
uniform float uRimStrength;
uniform float uSpecularStrength;

float ign(vec2 p) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(p, magic.xy)));
}

vec3 uvDepthToPos(vec2 uv, float d) {
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3(ndc.x * uAspect, ndc.y, (d - 0.5) * uReliefScale);
}

vec2 posToUv(vec3 p) {
  return vec2(p.x / uAspect, p.y) * 0.5 + 0.5;
}

float traceHeightfieldShadow(vec3 P, vec3 N, vec3 targetPos) {
  if (uShadowStrength < 0.005) return 1.0;

  vec3 toTarget = targetPos - P;
  float totalDist = length(toTarget);
  if (totalDist < 0.015) return 1.0;

  vec3 Ldir = toTarget / totalDist;
  float jitter = ign(gl_FragCoord.xy);

  float startBias = 0.012 + 0.014 * (1.0 - max(dot(N, Ldir), 0.0));
  vec3 rayStart = P + N * 0.01;

  const int STEPS = 44;
  float minVis = 1.0;
  float softK = max(0.035, uShadowSoftness * 0.26);

  for (int i = 1; i <= STEPS; i++) {
    float u = (float(i) - 0.5 + (jitter - 0.5) * 0.85) / float(STEPS);
    float t = u * u;
    if (t > 0.96) break;

    vec3 R = mix(rayStart, targetPos, t);
    vec2 suv = posToUv(R);
    if (suv.x <= 0.002 || suv.x >= 0.998 || suv.y <= 0.002 || suv.y >= 0.998) break;

    // Sample edge-preserving depth (R) for crisp occluder silhouettes (fingers, hair, nose)
    float sceneD = texture(uDepthTex, suv).r;
    float sceneZ = (sceneD - 0.5) * uReliefScale;

    float diff = sceneZ - R.z;
    if (diff > startBias * 0.65 && diff < uShadowThickness) {
      float travel = t * totalDist;
      // Smooth entry ramp eliminates shadow-edge popping on sub-percent depth shifts!
      float entryGate = smoothstep(startBias * 0.65, startBias * 1.45, diff);
      float penumbra = clamp(1.0 - (diff - startBias * 0.65) / (softK * (0.45 + travel * 2.5)), 0.0, 1.0);
      float thickFade = smoothstep(uShadowThickness, uShadowThickness * 0.60, diff);
      float occ = mix(1.0, penumbra, entryGate * thickFade);
      minVis = min(minVis, occ);
      if (minVis < 0.02) break;
    }
  }

  return mix(1.0, minVis, uShadowStrength);
}

void main() {
  vec2 dPair = texture(uDepthTex, vUv).rg;
  float depthEdge = dPair.r;
  float depthMacro = dPair.g;

  vec4 normAo = texture(uNormalTex, vUv);
  vec3 N = normalize(normAo.rgb * 2.0 - 1.0);
  float ao = normAo.a;

  // Use macro depth for smooth surface shading position, edge depth for shadows
  vec3 P = uvDepthToPos(vUv, depthMacro);
  vec3 Pshadow = uvDepthToPos(vUv, depthEdge);
  vec3 V = normalize(vec3(0.0, 0.0, 2.2) - P);

  vec3 Lpos = uLightPos;
  vec3 toLight = Lpos - P;
  float dist = length(toLight) + 1e-4;
  vec3 L = toLight / dist;

  float beamMask = 1.0;

  if (uLightType == 0) {
    float atten = 1.0 / (1.0 + dist * dist * uLightFalloff * 2.2);
    beamMask = atten;
  } else if (uLightType == 1) {
    vec3 spotDir = normalize(vec3(0.0, 0.0, -1.0));
    float cosTheta = dot(-L, spotDir);
    float outerCos = cos(uSpotAngle);
    float innerCos = cos(uSpotAngle * (1.0 - clamp(uSpotSoftness, 0.05, 0.95)));
    float cone = smoothstep(outerCos, innerCos, cosTheta);
    float atten = 1.0 / (1.0 + dist * dist * uLightFalloff * 0.55);
    beamMask = cone * atten;
  } else if (uLightType == 2) {
    float projZ = max(0.25, Lpos.z - P.z + 0.55);
    vec2 rel = (P.xy - Lpos.xy) / projZ;
    float ca = cos(uStripeAngle), sa = sin(uStripeAngle);
    vec2 rot = vec2(rel.x * ca - rel.y * sa, rel.x * sa + rel.y * ca);
    float wave = fract(rot.x * uStripeFreq * 0.65);
    float halfW = clamp(uStripeWidth, 0.04, 0.92);
    float edge = 0.06 + uShadowSoftness * 0.14;
    float stripe = smoothstep(0.0, edge, wave) * (1.0 - smoothstep(halfW - edge, halfW, wave));
    float radial = exp(-dot(P.xy - Lpos.xy, P.xy - Lpos.xy) * (0.25 + uLightFalloff * 0.22));
    beamMask = stripe * radial;
  } else if (uLightType == 3) {
    float projZ = max(0.22, Lpos.z - P.z + 0.65);
    vec2 rel = (P.xy - Lpos.xy) / (projZ * uGoboScale);
    float ca = cos(uGoboAngle), sa = sin(uGoboAngle);
    vec2 rot = vec2(rel.x * ca - rel.y * sa, rel.x * sa + rel.y * ca);
    vec2 gUv = rot * vec2(0.45, -0.75) + 0.5;
    float inBounds = step(0.0, gUv.x) * step(gUv.x, 1.0) * step(0.0, gUv.y) * step(gUv.y, 1.0);
    float gVal = texture(uGoboTex, clamp(gUv, 0.0, 1.0)).r;
    float atten = 1.0 / (1.0 + dist * dist * uLightFalloff * 0.35);
    beamMask = gVal * inBounds * atten;
  }

  vec3 shadowTarget = Lpos;
  if (uLightType == 2) {
    shadowTarget = Pshadow + normalize(vec3(Lpos.x * 0.65, Lpos.y * 0.65 + 0.25, 1.15)) * 1.4;
  }
  float shadow = traceHeightfieldShadow(Pshadow, N, shadowTarget);

  // Clean Matte Anime Diffuse (Wrap Lambertian -> silky clay face, optional Cel Ramp)
  float rawNdotL = dot(N, L);
  // Slight wrap (0.15) keeps anime cheeks clean & cinematic without harsh dark creases
  float wrapLambert = clamp((rawNdotL + 0.15) / 1.15, 0.0, 1.0);
  float toon = smoothstep(0.22 - (1.0 - uToonHardness) * 0.2, 0.26 + (1.0 - uToonHardness) * 0.45, max(rawNdotL, 0.0));
  float diffuse = mix(pow(wrapLambert, 1.05), toon, uToonHardness);

  if (uLightType == 3) {
    // Keep Gobo text legible on glancing surfaces while still obeying shadows
    diffuse = mix(diffuse, max(wrapLambert, 0.45), 0.55);
  }

  // Optional Specular (clean broad sheen on macro volume only — NO ink-line specular!)
  vec3 H = normalize(L + V);
  float spec = pow(max(dot(N, H), 0.0), 28.0) * uSpecularStrength * shadow * beamMask;

  // True Macro Silhouette Rim Light: ONLY triggers on large depth jumps (>0.06), NEVER on glasses/ink lines!
  vec2 rimOffset = normalize(L.xy + vec2(1e-4)) * (7.0 / uResolution.x) * vec2(1.0, uAspect);
  float dNeighbor = texture(uDepthTex, clamp(vUv + rimOffset, 0.001, 0.999)).r;
  float depthJump = depthEdge - dNeighbor;
  float trueSilhouetteEdge = smoothstep(0.055, 0.16, depthJump);
  float rim = trueSilhouetteEdge * uRimStrength * beamMask * (0.4 + 0.6 * shadow);

  float matteLight = diffuse * shadow * beamMask * ao * uLightIntensity;
  fragColor = vec4(matteLight, rim * uLightIntensity, spec * uLightIntensity, shadow);
}
`;

// Pass 4A & 4B: Depth-Aware Light Matte Denoise & Softening
// Eradicates IGN raymarching grain AND replicates AE Fast Box Blur on the Blender Light Pass!
const FS_LIGHT_DENOISE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uLightRawTex;
uniform sampler2D uDepthTex;
uniform vec2 uTexelSize;
uniform vec2 uDir;
uniform float uLightBlur; // 0.0 .. 1.0 (default ~0.45 for buttery smooth cinema light matte)
uniform int uIsGobo;      // Keep Gobo text crisp while still denoising shadows!

void main() {
  vec4 centerL = texture(uLightRawTex, vUv);
  float centerD = texture(uDepthTex, vUv).r;

  // For Gobo text, use tight denoise radius (2px) so letters stay razor-sharp while shadow grain vanishes
  float radius = (uIsGobo == 1) ? 2.5 : mix(2.0, 14.0, uLightBlur);
  float sigmaS = max(radius * 0.5, 0.8);
  float inv2S = 1.0 / (2.0 * sigmaS * sigmaS);
  // Depth-aware stop: prevents light/shadow from bleeding across foreground fingers onto background face
  float inv2D = 1.0 / (2.0 * 0.055 * 0.055);

  vec4 sum = centerL;
  float wSum = 1.0;

  int maxTap = int(ceil(radius));
  for (int i = -14; i <= 14; i++) {
    if (i == 0 || abs(i) > maxTap) continue;
    float fi = float(i);
    // Stride 1.5px when blurring broadly for soft AE Fast Box Blur feel
    float stride = (uIsGobo == 1) ? 1.0 : 1.5;
    vec2 suv = clamp(vUv + uDir * uTexelSize * (fi * stride), 0.001, 0.999);
    vec4 sL = texture(uLightRawTex, suv);
    float sD = texture(uDepthTex, suv).r;
    float dd = sD - centerD;
    float w = exp(-(fi * fi) * inv2S - (dd * dd) * inv2D);
    sum += sL * w;
    wSum += w;
  }

  fragColor = sum / max(wSum, 1e-5);
}
`;

// Pass 5: Clean Multiplicative Anime Luma-Matte Compositor (Zero Plasticity / Ink-Line Preservation)
// Exact equivalent of the tutorial's AE stack:
//   Layer 1 (Bottom): Dark depth-matted silhouette base (Ambient Base)
//   Layer 2 (Top): Crisp 100% untouched 2D anime footage masked by smoothed 3D Light Matte + Levels + Tritone
const FS_SHADE_COMPOSE = `#version 300 es
precision highp float;
in vec2 vUv;

layout(location = 0) out vec4 outHdr;
layout(location = 1) out vec4 outLightPass;

uniform sampler2D uColorTex;
uniform sampler2D uDepthTex;
uniform sampler2D uLightSmoothTex;

uniform float uAspect;
uniform float uReliefScale;
uniform int uLightType;
uniform vec3 uLightPos;
uniform vec3 uLightColor;
uniform float uLightIntensity;
uniform int uShowSourceOrb;

uniform float uAmbientBase;
uniform float uLightContrast;
uniform float uTintStrength;

void main() {
  vec3 albedo = texture(uColorTex, vUv).rgb;
  float depth = texture(uDepthTex, vUv).r;
  vec4 L = texture(uLightSmoothTex, vUv);

  float matteLight = L.r;
  float rim = L.g;
  float spec = L.b;

  // Apply Levels / Contrast curve to the smoothed 3D light matte (AE Levels equivalent)
  float shapedLight = pow(max(matteLight, 0.0), uLightContrast);

  // Ink-Line Preservation Mask: dark anime ink outlines (luma < 0.16) stay crisp & dark, never milky/embossed!
  float luma = dot(albedo, vec3(0.299, 0.587, 0.114));
  float inkPreserve = smoothstep(0.06, 0.26, luma);

  // 1) Dark Silhouette Ambient Base (tutorial's 7%-13% opacity depth-matted bottom layer)
  float depthMatte = smoothstep(0.06, 0.62, depth);
  vec3 baseDark = albedo * uAmbientBase * mix(0.25, 1.0, depthMatte);

  // 2) Clean Tritone / Color Grade applied to original crisp 2D anime pixels (strictly multiplicative!)
  // Midtones take light color, shadows stay deep cool ink, highlights stay clean white
  vec3 monoTinted = mix(
    uLightColor * 0.18,
    mix(uLightColor * 1.08, vec3(1.0), smoothstep(0.72, 1.0, luma)),
    smoothstep(0.06, 0.76, luma)
  );
  // Preserve ink lines even under heavy tritone
  monoTinted *= mix(0.15, 1.0, inkPreserve);
  vec3 gradedAlbedo = mix(albedo, monoTinted, uTintStrength);

  // Pure multiplicative illumination (Luma Matte style — ZERO sticky emboss!)
  vec3 litColor = gradedAlbedo * mix(vec3(1.0), uLightColor * 1.15, 0.55) * shapedLight;

  // Rim & optional Specular strictly masked by inkPreserve so outlines never turn gray/gluey
  litColor += uLightColor * (rim * 0.75 + spec * 0.55) * inkPreserve;

  vec3 hdr = baseDark + litColor;

  // Optional compact 3D glowing emitter orb (e.g., glowing lollipop core, occluded by foreground fingers)
  if (uShowSourceOrb == 1 && uLightType == 0) {
    vec2 ndc = vUv * 2.0 - 1.0;
    vec3 P = vec3(ndc.x * uAspect, ndc.y, (depth - 0.5) * uReliefScale);
    float d2d = length(P.xy - uLightPos.xy);
    float orbCore = exp(-d2d * d2d * 1450.0);
    float orbHalo = exp(-d2d * d2d * 190.0) * 0.35;
    float orbVis = smoothstep(0.035, -0.015, P.z - uLightPos.z);
    hdr += (vec3(1.0) * orbCore * 2.2 + uLightColor * orbHalo * 1.1) * orbVis * clamp(uLightIntensity * 0.45, 0.35, 1.6);
  }

  outHdr = vec4(hdr, 1.0);
  outLightPass = vec4(vec3(clamp(shapedLight + rim * 0.35, 0.0, 1.0)), 1.0);
}
`;

// Pass 6: Optical Glow Bright Threshold Extraction
const FS_GLOW_EXTRACT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uHdrTex;
uniform float uThreshold;

void main() {
  vec3 c = texture(uHdrTex, vUv).rgb;
  float br = max(max(c.r, c.g), c.b);
  float soft = max(br - uThreshold, 0.0);
  float weight = soft / max(br, 1e-4);
  fragColor = vec4(c * weight, 1.0);
}
`;

// Pass 7: Dual Kawase Downsample
const FS_KAWASE_DOWN = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uHalfPixel;
uniform float uSpread;

void main() {
  vec2 hp = uHalfPixel * uSpread;
  vec3 sum = texture(uTex, vUv).rgb * 4.0;
  sum += texture(uTex, vUv - hp).rgb;
  sum += texture(uTex, vUv + hp).rgb;
  sum += texture(uTex, vUv + vec2(hp.x, -hp.y)).rgb;
  sum += texture(uTex, vUv - vec2(hp.x, -hp.y)).rgb;
  fragColor = vec4(sum / 8.0, 1.0);
}
`;

// Pass 8: Dual Kawase Upsample (Optical Glow Scattering)
const FS_KAWASE_UP = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform sampler2D uBaseTex;
uniform vec2 uHalfPixel;
uniform float uSpread;
uniform float uWeight;

void main() {
  vec2 hp = uHalfPixel * uSpread;
  vec3 sum = texture(uTex, vUv + vec2(-hp.x * 2.0, 0.0)).rgb;
  sum += texture(uTex, vUv + vec2(-hp.x, hp.y)).rgb * 2.0;
  sum += texture(uTex, vUv + vec2(0.0, hp.y * 2.0)).rgb;
  sum += texture(uTex, vUv + vec2(hp.x, hp.y)).rgb * 2.0;
  sum += texture(uTex, vUv + vec2(hp.x * 2.0, 0.0)).rgb;
  sum += texture(uTex, vUv + vec2(hp.x, -hp.y)).rgb * 2.0;
  sum += texture(uTex, vUv + vec2(0.0, -hp.y * 2.0)).rgb;
  sum += texture(uTex, vUv + vec2(-hp.x, -hp.y)).rgb * 2.0;
  vec3 blurred = sum / 12.0;
  vec3 base = texture(uBaseTex, vUv).rgb;
  fragColor = vec4(base + blurred * uWeight, 1.0);
}
`;

// Pass 9: Final ACES Filmic Tone Mapping + Optical Glow Composite + Debug Views
const FS_COMPOSITE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uColorTex;
uniform sampler2D uHdrTex;
uniform sampler2D uGlowTex;
uniform sampler2D uLightPassTex;
uniform sampler2D uDepthTex;
uniform sampler2D uNormalTex;

uniform int uViewMode;
uniform float uSplitX;
uniform float uGlowIntensity;

vec3 acesFilm(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void main() {
  if (uViewMode == 2) {
    float lp = texture(uLightPassTex, vUv).r;
    fragColor = vec4(vec3(pow(lp, 0.92)), 1.0);
    return;
  }
  if (uViewMode == 3) {
    float d = texture(uDepthTex, vUv).r;
    fragColor = vec4(vec3(d), 1.0);
    return;
  }
  if (uViewMode == 4) {
    vec3 n = texture(uNormalTex, vUv).rgb;
    fragColor = vec4(n, 1.0);
    return;
  }

  vec3 hdr = texture(uHdrTex, vUv).rgb;
  vec3 glow = texture(uGlowTex, vUv).rgb * uGlowIntensity * 0.42;
  vec3 combined = acesFilm(hdr + glow);

  vec2 vc = vUv * 2.0 - 1.0;
  combined *= 1.0 - dot(vc, vc) * 0.10;

  if (uViewMode == 1 && vUv.x < uSplitX) {
    fragColor = vec4(texture(uColorTex, vUv).rgb, 1.0);
    return;
  }

  fragColor = vec4(combined, 1.0);
}
`;

// Pass 10: Orbitable 3D Displaced Relief Mesh (Blender Geometry Nodes Viewport Equivalent)
const VS_MESH3D = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aUv;

uniform sampler2D uDepthTex;
uniform float uAspect;
uniform float uReliefScale;
uniform mat4 uMVP;

out vec2 vUv;
out vec3 vWorldPos;

void main() {
  vUv = aUv;
  float d = texture(uDepthTex, aUv).g;
  vec2 ndc = aUv * 2.0 - 1.0;
  vec3 pos = vec3(ndc.x * uAspect, ndc.y, (d - 0.5) * uReliefScale * 1.15);
  vWorldPos = pos;
  gl_Position = uMVP * vec4(pos, 1.0);
}
`;

const FS_MESH3D = `#version 300 es
precision highp float;
in vec2 vUv;
in vec3 vWorldPos;
out vec4 fragColor;

uniform sampler2D uHdrTex;
uniform sampler2D uGlowTex;
uniform sampler2D uNormalTex;
uniform float uGlowIntensity;
uniform vec3 uLightPos;
uniform vec3 uLightColor;

vec3 acesFilm(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec3 hdr = texture(uHdrTex, vUv).rgb + texture(uGlowTex, vUv).rgb * uGlowIntensity * 0.4;
  vec3 relit = acesFilm(hdr);

  vec2 grid = abs(fract(vUv * vec2(48.0, 27.0) - 0.5) - 0.5) / fwidth(vUv * vec2(48.0, 27.0));
  float line = 1.0 - min(min(grid.x, grid.y), 1.0);
  vec3 N = texture(uNormalTex, vUv).rgb * 2.0 - 1.0;
  float clay = 0.25 + 0.75 * max(dot(N, normalize(vec3(0.3, 0.5, 0.8))), 0.0);

  vec3 col = mix(relit, vec3(0.45, 0.75, 1.0) * clay, line * 0.16);
  float dL = length(vWorldPos - uLightPos);
  col += uLightColor * exp(-dL * dL * 18.0) * 0.25;
  fragColor = vec4(col, 1.0);
}
`;

const VS_POINT3D = `#version 300 es
precision highp float;
uniform mat4 uMVP;
uniform vec3 uPos;
void main() {
  gl_Position = uMVP * vec4(uPos, 1.0);
  gl_PointSize = 26.0;
}
`;

const FS_POINT3D = `#version 300 es
precision highp float;
uniform vec3 uColor;
out vec4 fragColor;
void main() {
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float r = length(c);
  if (r > 1.0) discard;
  float core = exp(-r * r * 7.0);
  float ring = smoothstep(0.75, 0.85, r) * (1.0 - smoothstep(0.88, 0.98, r));
  vec3 col = mix(uColor, vec3(1.0), core) + uColor * ring;
  fragColor = vec4(col, max(core, ring));
}
`;

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader compile error:\n${log}`);
  }
  return sh;
}

function createProgram(gl, vsSrc, fsSrc) {
  const prog = gl.createProgram();
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error(`Program link error:\n${gl.getProgramInfoLog(prog)}`);
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  return prog;
}

function mat4Perspective(fovRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      out[j * 4 + i] =
        a[0 * 4 + i] * b[j * 4 + 0] +
        a[1 * 4 + i] * b[j * 4 + 1] +
        a[2 * 4 + i] * b[j * 4 + 2] +
        a[3 * 4 + i] * b[j * 4 + 3];
    }
  }
  return out;
}

function mat4LookAt(eye, target, up) {
  const zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  let zl = Math.hypot(zx, zy, zz) || 1;
  const z0 = zx / zl, z1 = zy / zl, z2 = zz / zl;

  const xx = up[1] * z2 - up[2] * z1;
  const xy = up[2] * z0 - up[0] * z2;
  const xz = up[0] * z1 - up[1] * z0;
  let xl = Math.hypot(xx, xy, xz) || 1;
  const x0 = xx / xl, x1 = xy / xl, x2 = xz / xl;

  const y0 = z1 * x2 - z2 * x1;
  const y1 = z2 * x0 - z0 * x2;
  const y2 = z0 * x1 - z1 * x0;

  return new Float32Array([
    x0, y0, z0, 0,
    x1, y1, z1, 0,
    x2, y2, z2, 0,
    -(x0 * eye[0] + x1 * eye[1] + x2 * eye[2]),
    -(y0 * eye[0] + y1 * eye[1] + y2 * eye[2]),
    -(z0 * eye[0] + z1 * eye[1] + z2 * eye[2]),
    1,
  ]);
}

export class AnimeRelightEngine {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is required for this demo.');
    this.gl = gl;

    const extFloat = gl.getExtension('EXT_color_buffer_float');
    const extHalf = gl.getExtension('EXT_color_buffer_half_float');
    gl.getExtension('OES_texture_float_linear');
    gl.getExtension('OES_texture_half_float_linear');
    this.useFloatRT = Boolean(extFloat || extHalf);
    this.rtInternalFormat = this.useFloatRT ? gl.RGBA16F : gl.RGBA8;
    this.rtType = this.useFloatRT ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;

    this.width = 1280;
    this.height = 720;
    this.aspect = 16 / 9;

    this.progDepth = createProgram(gl, VS_QUAD, FS_GUIDED_DEPTH);
    this.progNormal = createProgram(gl, VS_QUAD, FS_NORMAL);
    this.progRelightRaw = createProgram(gl, VS_QUAD, FS_RELIGHT_RAW);
    this.progLightDenoise = createProgram(gl, VS_QUAD, FS_LIGHT_DENOISE);
    this.progShadeCompose = createProgram(gl, VS_QUAD, FS_SHADE_COMPOSE);
    this.progGlowExtract = createProgram(gl, VS_QUAD, FS_GLOW_EXTRACT);
    this.progKawaseDown = createProgram(gl, VS_QUAD, FS_KAWASE_DOWN);
    this.progKawaseUp = createProgram(gl, VS_QUAD, FS_KAWASE_UP);
    this.progComposite = createProgram(gl, VS_QUAD, FS_COMPOSITE);
    this.progMesh3D = createProgram(gl, VS_MESH3D, FS_MESH3D);
    this.progPoint3D = createProgram(gl, VS_POINT3D, FS_POINT3D);

    this.quadVao = gl.createVertexArray();
    this.colorTex = this._createEmptyTex();
    this.depthRawTex = this._createEmptyTex(true);
    this.goboTex = this._createEmptyTex();

    this.orbitYaw = 0.38;
    this.orbitPitch = -0.14;
    this.orbitDist = 3.05;

    this._initReliefMesh(220, 124);
    this._allocFramebuffers(this.width, this.height);
    this.updateGoboText('LOVE ME SAY YOU LOVE ME');
  }

  _createEmptyTex(nearest = false) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const filter = nearest ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    return tex;
  }

  _createRT(w, h) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, this.rtInternalFormat, w, h, 0, gl.RGBA, this.rtType, null);

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, tex, w, h };
  }

  _deleteRT(rt) {
    if (!rt) return;
    const gl = this.gl;
    gl.deleteFramebuffer(rt.fbo);
    gl.deleteTexture(rt.tex);
  }

  _allocFramebuffers(w, h) {
    const gl = this.gl;
    if (this.rts) {
      this._deleteRT(this.rts.depthH);
      this._deleteRT(this.rts.depthV);
      this._deleteRT(this.rts.normal);
      this._deleteRT(this.rts.lightRaw);
      this._deleteRT(this.rts.lightDenoiseH);
      this._deleteRT(this.rts.lightDenoiseV);
      this._deleteRT(this.rts.hdr);
      this._deleteRT(this.rts.lightPass);
      gl.deleteFramebuffer(this.rts.composeFbo);
      this.rts.glowDown.forEach((r) => this._deleteRT(r));
      this.rts.glowUp.forEach((r) => this._deleteRT(r));
    }

    const depthH = this._createRT(w, h);
    const depthV = this._createRT(w, h);
    const normal = this._createRT(w, h);
    const lightRaw = this._createRT(w, h);
    const lightDenoiseH = this._createRT(w, h);
    const lightDenoiseV = this._createRT(w, h);
    const hdr = this._createRT(w, h);
    const lightPass = this._createRT(w, h);

    const composeFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, composeFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, hdr.tex, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, lightPass.tex, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const glowDown = [];
    const glowUp = [];
    let gw = Math.max(16, Math.floor(w / 2));
    let gh = Math.max(16, Math.floor(h / 2));
    for (let i = 0; i < 5; i++) {
      glowDown.push(this._createRT(gw, gh));
      glowUp.push(this._createRT(gw, gh));
      gw = Math.max(8, Math.floor(gw / 2));
      gh = Math.max(8, Math.floor(gh / 2));
    }

    this.rts = {
      depthH, depthV, normal,
      lightRaw, lightDenoiseH, lightDenoiseV,
      hdr, lightPass, composeFbo,
      glowDown, glowUp,
    };
  }

  _initReliefMesh(cols, rows) {
    const gl = this.gl;
    const verts = new Float32Array(cols * rows * 2);
    let ptr = 0;
    for (let y = 0; y < rows; y++) {
      const v = y / (rows - 1);
      for (let x = 0; x < cols; x++) {
        verts[ptr++] = x / (cols - 1);
        verts[ptr++] = v;
      }
    }
    const indices = new Uint32Array((cols - 1) * (rows - 1) * 6);
    let idx = 0;
    for (let y = 0; y < rows - 1; y++) {
      for (let x = 0; x < cols - 1; x++) {
        const i0 = y * cols + x;
        const i1 = i0 + 1;
        const i2 = i0 + cols;
        const i3 = i2 + 1;
        indices[idx++] = i0; indices[idx++] = i1; indices[idx++] = i2;
        indices[idx++] = i1; indices[idx++] = i3; indices[idx++] = i2;
      }
    }
    this.meshVao = gl.createVertexArray();
    gl.bindVertexArray(this.meshVao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.meshIndexCount = indices.length;
  }

  setSceneImages(colorImg, depthImg) {
    const gl = this.gl;
    const maxDim = 1280;
    let w = colorImg.naturalWidth || colorImg.width;
    let h = colorImg.naturalHeight || colorImg.height;
    if (Math.max(w, h) > maxDim) {
      const s = maxDim / Math.max(w, h);
      w = Math.round(w * s);
      h = Math.round(h * s);
    }
    if (this.width !== w || this.height !== h || !this.rts) {
      this.width = w;
      this.height = h;
      this.aspect = w / h;
      this.canvas.width = w;
      this.canvas.height = h;
      this._allocFramebuffers(w, h);
    }
    this.updateFrameTextures(colorImg, depthImg);
  }

  updateFrameTextures(colorImg, depthImg) {
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, colorImg);
    gl.bindTexture(gl.TEXTURE_2D, this.depthRawTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, depthImg);
  }

  updateGoboText(text) {
    const gl = this.gl;
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 512;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, c.width, c.height);

    const clean = (text || 'LOVE ME').toUpperCase().trim();
    const lines = [clean, clean, clean];

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = '#b8e2ff';
    ctx.shadowBlur = 14;

    ctx.font = '900 84px "Impact", "Arial Black", sans-serif';
    ctx.fillText(lines[0], 512, 132);
    ctx.font = '900 96px "Impact", "Arial Black", sans-serif';
    ctx.fillText(lines[1], 512, 256);
    ctx.font = '900 84px "Impact", "Arial Black", sans-serif';
    ctx.fillText(lines[2], 512, 380);

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.bindTexture(gl.TEXTURE_2D, this.goboTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
  }

  _drawQuad() {
    const gl = this.gl;
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  render(params) {
    const gl = this.gl;
    const { rts, width: w, height: h, aspect } = this;

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    // ------------------------------------------------------------------
    // Pass 1A & 1B: Dual-Scale Depth Filter (Edge R + Macro Smooth G)
    // ------------------------------------------------------------------
    gl.useProgram(this.progDepth);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.uniform1i(gl.getUniformLocation(this.progDepth, 'uColorTex'), 0);
    gl.uniform2f(gl.getUniformLocation(this.progDepth, 'uTexelSize'), 1 / w, 1 / h);
    gl.uniform1f(gl.getUniformLocation(this.progDepth, 'uSmooth'), params.depthSmooth);

    gl.bindFramebuffer(gl.FRAMEBUFFER, rts.depthH.fbo);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.depthRawTex);
    gl.uniform1i(gl.getUniformLocation(this.progDepth, 'uDepthTex'), 1);
    gl.uniform2f(gl.getUniformLocation(this.progDepth, 'uDir'), 1.0, 0.0);
    gl.uniform1i(gl.getUniformLocation(this.progDepth, 'uIsFirstPass'), 1);
    this._drawQuad();

    gl.bindFramebuffer(gl.FRAMEBUFFER, rts.depthV.fbo);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rts.depthH.tex);
    gl.uniform2f(gl.getUniformLocation(this.progDepth, 'uDir'), 0.0, 1.0);
    gl.uniform1i(gl.getUniformLocation(this.progDepth, 'uIsFirstPass'), 0);
    this._drawQuad();

    // ------------------------------------------------------------------
    // Pass 2: Macro Volume Surface Normal & Crevice AO
    // ------------------------------------------------------------------
    gl.bindFramebuffer(gl.FRAMEBUFFER, rts.normal.fbo);
    gl.useProgram(this.progNormal);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rts.depthV.tex);
    gl.uniform1i(gl.getUniformLocation(this.progNormal, 'uDepthTex'), 0);
    gl.uniform2f(gl.getUniformLocation(this.progNormal, 'uTexelSize'), 1 / w, 1 / h);
    gl.uniform1f(gl.getUniformLocation(this.progNormal, 'uAspect'), aspect);
    gl.uniform1f(gl.getUniformLocation(this.progNormal, 'uReliefScale'), params.reliefScale);
    this._drawQuad();

    // ------------------------------------------------------------------
    // Pass 3: Raw 3D Matte Lighting + Heightfield Shadow Raymarching
    // ------------------------------------------------------------------
    const lx = (params.lightX * 2.0 - 1.0) * aspect;
    const ly = (1.0 - params.lightY) * 2.0 - 1.0;
    const lz = params.lightZ;

    gl.bindFramebuffer(gl.FRAMEBUFFER, rts.lightRaw.fbo);
    gl.useProgram(this.progRelightRaw);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rts.depthV.tex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rts.normal.tex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.goboTex);

    const pR = this.progRelightRaw;
    gl.uniform1i(gl.getUniformLocation(pR, 'uDepthTex'), 0);
    gl.uniform1i(gl.getUniformLocation(pR, 'uNormalTex'), 1);
    gl.uniform1i(gl.getUniformLocation(pR, 'uGoboTex'), 2);
    gl.uniform2f(gl.getUniformLocation(pR, 'uResolution'), w, h);
    gl.uniform1f(gl.getUniformLocation(pR, 'uAspect'), aspect);
    gl.uniform1f(gl.getUniformLocation(pR, 'uReliefScale'), params.reliefScale);

    gl.uniform1i(gl.getUniformLocation(pR, 'uLightType'), params.lightType);
    gl.uniform3f(gl.getUniformLocation(pR, 'uLightPos'), lx, ly, lz);
    gl.uniform1f(gl.getUniformLocation(pR, 'uLightIntensity'), params.lightIntensity);
    gl.uniform1f(gl.getUniformLocation(pR, 'uLightFalloff'), params.lightFalloff);

    gl.uniform1f(gl.getUniformLocation(pR, 'uSpotAngle'), (params.spotAngle * Math.PI) / 180);
    gl.uniform1f(gl.getUniformLocation(pR, 'uSpotSoftness'), params.spotSoftness);
    gl.uniform1f(gl.getUniformLocation(pR, 'uStripeFreq'), params.stripeFreq);
    gl.uniform1f(gl.getUniformLocation(pR, 'uStripeAngle'), (params.stripeAngle * Math.PI) / 180);
    gl.uniform1f(gl.getUniformLocation(pR, 'uStripeWidth'), params.stripeWidth);
    gl.uniform1f(gl.getUniformLocation(pR, 'uGoboScale'), params.goboScale);
    gl.uniform1f(gl.getUniformLocation(pR, 'uGoboAngle'), (params.goboAngle * Math.PI) / 180);

    gl.uniform1f(gl.getUniformLocation(pR, 'uShadowStrength'), params.shadowStrength);
    gl.uniform1f(gl.getUniformLocation(pR, 'uShadowSoftness'), params.shadowSoftness);
    gl.uniform1f(gl.getUniformLocation(pR, 'uShadowThickness'), params.shadowThickness);
    gl.uniform1f(gl.getUniformLocation(pR, 'uToonHardness'), params.toonHardness);
    gl.uniform1f(gl.getUniformLocation(pR, 'uRimStrength'), params.rimStrength);
    gl.uniform1f(gl.getUniformLocation(pR, 'uSpecularStrength'), params.specularStrength);
    this._drawQuad();

    // ------------------------------------------------------------------
    // Pass 4A & 4B: Depth-Aware Light Matte Denoise & Smooth (AE Fast Box Blur)
    // ------------------------------------------------------------------
    gl.useProgram(this.progLightDenoise);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rts.depthV.tex);
    gl.uniform1i(gl.getUniformLocation(this.progLightDenoise, 'uLightRawTex'), 0);
    gl.uniform1i(gl.getUniformLocation(this.progLightDenoise, 'uDepthTex'), 1);
    gl.uniform2f(gl.getUniformLocation(this.progLightDenoise, 'uTexelSize'), 1 / w, 1 / h);
    gl.uniform1f(gl.getUniformLocation(this.progLightDenoise, 'uLightBlur'), params.lightBlur ?? 0.48);
    gl.uniform1i(gl.getUniformLocation(this.progLightDenoise, 'uIsGobo'), params.lightType === 3 ? 1 : 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, rts.lightDenoiseH.fbo);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rts.lightRaw.tex);
    gl.uniform2f(gl.getUniformLocation(this.progLightDenoise, 'uDir'), 1.0, 0.0);
    this._drawQuad();

    gl.bindFramebuffer(gl.FRAMEBUFFER, rts.lightDenoiseV.fbo);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rts.lightDenoiseH.tex);
    gl.uniform2f(gl.getUniformLocation(this.progLightDenoise, 'uDir'), 0.0, 1.0);
    this._drawQuad();

    // ------------------------------------------------------------------
    // Pass 5: Clean Multiplicative Anime Luma-Matte Compositor
    // ------------------------------------------------------------------
    gl.bindFramebuffer(gl.FRAMEBUFFER, rts.composeFbo);
    gl.useProgram(this.progShadeCompose);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rts.depthV.tex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rts.lightDenoiseV.tex);

    const pS = this.progShadeCompose;
    gl.uniform1i(gl.getUniformLocation(pS, 'uColorTex'), 0);
    gl.uniform1i(gl.getUniformLocation(pS, 'uDepthTex'), 1);
    gl.uniform1i(gl.getUniformLocation(pS, 'uLightSmoothTex'), 2);
    gl.uniform1f(gl.getUniformLocation(pS, 'uAspect'), aspect);
    gl.uniform1f(gl.getUniformLocation(pS, 'uReliefScale'), params.reliefScale);
    gl.uniform1i(gl.getUniformLocation(pS, 'uLightType'), params.lightType);
    gl.uniform3f(gl.getUniformLocation(pS, 'uLightPos'), lx, ly, lz);
    gl.uniform3f(gl.getUniformLocation(pS, 'uLightColor'), params.lightColor[0], params.lightColor[1], params.lightColor[2]);
    gl.uniform1f(gl.getUniformLocation(pS, 'uLightIntensity'), params.lightIntensity);
    gl.uniform1i(gl.getUniformLocation(pS, 'uShowSourceOrb'), params.showSourceOrb ? 1 : 0);
    gl.uniform1f(gl.getUniformLocation(pS, 'uAmbientBase'), params.ambientBase);
    gl.uniform1f(gl.getUniformLocation(pS, 'uLightContrast'), params.lightContrast);
    gl.uniform1f(gl.getUniformLocation(pS, 'uTintStrength'), params.tintStrength);
    this._drawQuad();

    // ------------------------------------------------------------------
    // Pass 6..11: 5-Level Dual Kawase HDR Optical Glow Pyramid
    // ------------------------------------------------------------------
    gl.bindFramebuffer(gl.FRAMEBUFFER, rts.glowDown[0].fbo);
    gl.viewport(0, 0, rts.glowDown[0].w, rts.glowDown[0].h);
    gl.useProgram(this.progGlowExtract);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rts.hdr.tex);
    gl.uniform1i(gl.getUniformLocation(this.progGlowExtract, 'uHdrTex'), 0);
    gl.uniform1f(gl.getUniformLocation(this.progGlowExtract, 'uThreshold'), params.glowThreshold);
    this._drawQuad();

    gl.useProgram(this.progKawaseDown);
    gl.uniform1i(gl.getUniformLocation(this.progKawaseDown, 'uTex'), 0);
    gl.uniform1f(gl.getUniformLocation(this.progKawaseDown, 'uSpread'), params.glowRadius);
    for (let i = 1; i < 5; i++) {
      const src = rts.glowDown[i - 1];
      const dst = rts.glowDown[i];
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.viewport(0, 0, dst.w, dst.h);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src.tex);
      gl.uniform2f(gl.getUniformLocation(this.progKawaseDown, 'uHalfPixel'), 0.5 / src.w, 0.5 / src.h);
      this._drawQuad();
    }

    gl.useProgram(this.progKawaseUp);
    gl.uniform1i(gl.getUniformLocation(this.progKawaseUp, 'uTex'), 0);
    gl.uniform1i(gl.getUniformLocation(this.progKawaseUp, 'uBaseTex'), 1);
    gl.uniform1f(gl.getUniformLocation(this.progKawaseUp, 'uSpread'), params.glowRadius);

    let prevTex = rts.glowDown[4].tex;
    let prevW = rts.glowDown[4].w;
    let prevH = rts.glowDown[4].h;
    const weights = [0.80, 0.70, 0.60, 0.52];

    for (let i = 3; i >= 0; i--) {
      const dst = rts.glowUp[i];
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.viewport(0, 0, dst.w, dst.h);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, prevTex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rts.glowDown[i].tex);
      gl.uniform2f(gl.getUniformLocation(this.progKawaseUp, 'uHalfPixel'), 0.5 / prevW, 0.5 / prevH);
      gl.uniform1f(gl.getUniformLocation(this.progKawaseUp, 'uWeight'), weights[3 - i]);
      this._drawQuad();
      prevTex = dst.tex;
      prevW = dst.w;
      prevH = dst.h;
    }

    // ------------------------------------------------------------------
    // Final Presentation
    // ------------------------------------------------------------------
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);

    if (params.viewMode === 'mesh3d') {
      gl.clearColor(0.03, 0.04, 0.06, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);

      const eye = [
        Math.sin(this.orbitYaw) * Math.cos(this.orbitPitch) * this.orbitDist,
        Math.sin(this.orbitPitch) * this.orbitDist,
        Math.cos(this.orbitYaw) * Math.cos(this.orbitPitch) * this.orbitDist,
      ];
      const proj = mat4Perspective((42 * Math.PI) / 180, aspect, 0.1, 30.0);
      const view = mat4LookAt(eye, [0, 0, 0], [0, 1, 0]);
      const mvp = mat4Multiply(proj, view);

      gl.useProgram(this.progMesh3D);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rts.depthV.tex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rts.hdr.tex);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rts.glowUp[0].tex);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, rts.normal.tex);

      gl.uniform1i(gl.getUniformLocation(this.progMesh3D, 'uDepthTex'), 0);
      gl.uniform1i(gl.getUniformLocation(this.progMesh3D, 'uHdrTex'), 1);
      gl.uniform1i(gl.getUniformLocation(this.progMesh3D, 'uGlowTex'), 2);
      gl.uniform1i(gl.getUniformLocation(this.progMesh3D, 'uNormalTex'), 3);
      gl.uniform1f(gl.getUniformLocation(this.progMesh3D, 'uAspect'), aspect);
      gl.uniform1f(gl.getUniformLocation(this.progMesh3D, 'uReliefScale'), params.reliefScale);
      gl.uniform1f(gl.getUniformLocation(this.progMesh3D, 'uGlowIntensity'), params.glowIntensity);
      gl.uniform3f(gl.getUniformLocation(this.progMesh3D, 'uLightPos'), lx, ly, lz);
      gl.uniform3f(gl.getUniformLocation(this.progMesh3D, 'uLightColor'), params.lightColor[0], params.lightColor[1], params.lightColor[2]);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.progMesh3D, 'uMVP'), false, mvp);

      gl.bindVertexArray(this.meshVao);
      gl.drawElements(gl.TRIANGLES, this.meshIndexCount, gl.UNSIGNED_INT, 0);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.useProgram(this.progPoint3D);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.progPoint3D, 'uMVP'), false, mvp);
      gl.uniform3f(gl.getUniformLocation(this.progPoint3D, 'uPos'), lx, ly, lz);
      gl.uniform3f(gl.getUniformLocation(this.progPoint3D, 'uColor'), params.lightColor[0], params.lightColor[1], params.lightColor[2]);
      gl.bindVertexArray(this.quadVao);
      gl.drawArrays(gl.POINTS, 0, 1);
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      return;
    }

    gl.useProgram(this.progComposite);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rts.hdr.tex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rts.glowUp[0].tex);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, rts.lightPass.tex);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, rts.depthV.tex);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, rts.normal.tex);

    const pC = this.progComposite;
    gl.uniform1i(gl.getUniformLocation(pC, 'uColorTex'), 0);
    gl.uniform1i(gl.getUniformLocation(pC, 'uHdrTex'), 1);
    gl.uniform1i(gl.getUniformLocation(pC, 'uGlowTex'), 2);
    gl.uniform1i(gl.getUniformLocation(pC, 'uLightPassTex'), 3);
    gl.uniform1i(gl.getUniformLocation(pC, 'uDepthTex'), 4);
    gl.uniform1i(gl.getUniformLocation(pC, 'uNormalTex'), 5);

    const modeMap = { final: 0, split: 1, lightpass: 2, depth: 3, normal: 4 };
    gl.uniform1i(gl.getUniformLocation(pC, 'uViewMode'), modeMap[params.viewMode] ?? 0);
    gl.uniform1f(gl.getUniformLocation(pC, 'uSplitX'), params.splitX);
    gl.uniform1f(gl.getUniformLocation(pC, 'uGlowIntensity'), params.glowIntensity);

    this._drawQuad();
  }
}
