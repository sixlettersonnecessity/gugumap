/* WebGL2 realtime satellite terrain renderer (Hex-Tiling + Height-Blend).
 * Renders onto #glTerrain underneath the transparent #overlay2d vector canvas.
 * Exposes window.WebGLTerrain { isSupported, create, version }.
 */
(function () {
  'use strict';

  var MATERIAL_IDS = ['plains_fertile', 'forest_canopy', 'steppe_arid', 'rock_alpine', 'snow_ice', 'ocean_bed', 'farmland_patchwork'];
  var texCacheSupport = null;

  function isSupported() {
    if (texCacheSupport !== null) return texCacheSupport;
    try {
      var c = document.createElement('canvas');
      var gl = c.getContext('webgl2');
      texCacheSupport = !!gl;
    } catch (e) {
      texCacheSupport = false;
    }
    return texCacheSupport;
  }

  var VERT_SRC = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

  var FRAG_SRC = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;

uniform sampler2D uHeight;
uniform sampler2D uWeights;
uniform sampler2D uHuman;
uniform sampler2DArray uAlbedo;
uniform sampler2DArray uMicro;
uniform vec3 uAlbMean0;
uniform vec3 uAlbMean1;
uniform vec3 uAlbMean2;
uniform vec3 uAlbMean3;
uniform vec3 uAlbMean4;
uniform vec3 uAlbMean5;
uniform vec3 uAlbMean6;

uniform vec2 uTexSize;
uniform vec2 uWeightSize;
uniform float uNativeW;
uniform float uPalette;
uniform vec2 uCanvasPx;
uniform float uDpr;
uniform float uScale;
uniform float uOffX;
uniform float uOffY;
uniform float uAspect;
uniform float uElevMin;
uniform float uElevMax;
uniform float uSea;
uniform float uSunAz;
uniform float uSunEl;
uniform float uRelief;
uniform float uTileDensity;
uniform float uMatSize;
uniform float uShadowStrength;
uniform float uMacroContrast;
uniform float uHumanOverlay;
uniform float uStyleMode; /* 0 = satellite, 1 = hypsometric, 2 = clay */

out vec4 outColor;

const float PI = 3.141592653589793;
const float SQRT3 = 1.7320508075688772;
const float BASE_HEX_DENSITY = 48.0;
const float HEX_TEX_SCALE = 1.55;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}
vec3 linearToSrgb(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
}

/* ---------- exact RG8 16-bit height decode ---------- */
ivec2 wrapTexelSize(ivec2 p, ivec2 s) {
  p.x = ((p.x % s.x) + s.x) % s.x;
  p.y = clamp(p.y, 0, s.y - 1);
  return p;
}
ivec2 wrapTexel(ivec2 p) {
  return wrapTexelSize(p, ivec2(uTexSize));
}
float decodeElev(vec4 d) {
  float q = round(d.r * 255.0) * 256.0 + round(d.g * 255.0);
  return uElevMin + (q / 65535.0) * (uElevMax - uElevMin);
}
vec3 decodeHTap(vec4 d) {
  float m = round(d.b * 255.0);
  float mask = m < 64.0 ? 0.0 : (m > 191.0 ? 1.0 : 0.5);
  float hint = clamp((round(d.a * 255.0) - 1.0) / 254.0, 0.0, 1.0);
  return vec3(decodeElev(d), mask, hint);
}
vec3 sampleHeightBilinear(vec2 uv) {
  vec2 tc = uv * uTexSize - 0.5;
  ivec2 i0 = ivec2(floor(tc));
  vec2 f = fract(tc);
  vec3 a = decodeHTap(texelFetch(uHeight, wrapTexel(i0), 0));
  vec3 b = decodeHTap(texelFetch(uHeight, wrapTexel(i0 + ivec2(1, 0)), 0));
  vec3 c = decodeHTap(texelFetch(uHeight, wrapTexel(i0 + ivec2(0, 1)), 0));
  vec3 d = decodeHTap(texelFetch(uHeight, wrapTexel(i0 + ivec2(1, 1)), 0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
/* C1 quadratic B-spline elevation for derivative evaluation.
   The bilinear field above is only C0: its slope jumps at every texel boundary,
   which after 12x hypsometric vertical exaggeration reads as straight grid creases.
   Weights are a partition of unity (sum exactly 1) with continuous first derivatives;
   all 3x3 taps use the same exact RG8 decode. */
float sampleElevSmooth(vec2 uv) {
  vec2 tc = uv * uTexSize - 0.5;
  ivec2 i0 = ivec2(floor(tc));
  vec2 f = fract(tc);
  float wx0 = 0.5 * (1.0 - f.x) * (1.0 - f.x);
  float wx1 = 0.5 + f.x - f.x * f.x;
  float wx2 = 0.5 * f.x * f.x;
  float wy0 = 0.5 * (1.0 - f.y) * (1.0 - f.y);
  float wy1 = 0.5 + f.y - f.y * f.y;
  float wy2 = 0.5 * f.y * f.y;
  float s = 0.0;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2(-1, -1)), 0)) * wx0 * wy0;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2( 0, -1)), 0)) * wx1 * wy0;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2( 1, -1)), 0)) * wx2 * wy0;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2(-1,  0)), 0)) * wx0 * wy1;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2( 0,  0)), 0)) * wx1 * wy1;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2( 1,  0)), 0)) * wx2 * wy1;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2(-1,  1)), 0)) * wx0 * wy2;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2( 0,  1)), 0)) * wx1 * wy2;
  s += decodeElev(texelFetch(uHeight, wrapTexel(i0 + ivec2( 1,  1)), 0)) * wx2 * wy2;
  return s;
}
vec4 decodeWTap(vec4 d) {
  return vec4(d.r, d.g, d.b, clamp((round(d.a * 255.0) - 1.0) / 254.0, 0.0, 1.0));
}
vec4 sampleWeightsBilinear(vec2 uv) {
  vec2 tc = uv * uWeightSize - 0.5;
  ivec2 i0 = ivec2(floor(tc));
  vec2 f = fract(tc);
  ivec2 ws = ivec2(uWeightSize);
  vec4 a = decodeWTap(texelFetch(uWeights, wrapTexelSize(i0, ws), 0));
  vec4 b = decodeWTap(texelFetch(uWeights, wrapTexelSize(i0 + ivec2(1, 0), ws), 0));
  vec4 c = decodeWTap(texelFetch(uWeights, wrapTexelSize(i0 + ivec2(0, 1), ws), 0));
  vec4 d = decodeWTap(texelFetch(uWeights, wrapTexelSize(i0 + ivec2(1, 1), ws), 0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
/* human land-use mask: R = farmland, G = town (manual bilinear, byte-exact) */
vec2 sampleHumanBilinear(vec2 uv) {
  vec2 tc = uv * uWeightSize - 0.5;
  ivec2 i0 = ivec2(floor(tc));
  vec2 f = fract(tc);
  ivec2 ws = ivec2(uWeightSize);
  vec2 a = texelFetch(uHuman, wrapTexelSize(i0, ws), 0).rg;
  vec2 b = texelFetch(uHuman, wrapTexelSize(i0 + ivec2(1, 0), ws), 0).rg;
  vec2 c = texelFetch(uHuman, wrapTexelSize(i0 + ivec2(0, 1), ws), 0).rg;
  vec2 d = texelFetch(uHuman, wrapTexelSize(i0 + ivec2(1, 1), ws), 0).rg;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float sampleHeightNearest(vec2 uv) {
  ivec2 p = wrapTexel(ivec2(floor(uv * uTexSize)));
  return decodeElev(texelFetch(uHeight, p, 0));
}
float ringAvgHeight(vec2 uv, float radiusTexels) {
  /* C1 smooth elevation samples: bilinear ring taps introduced a fine texel-grid
     derivative jump that became a cross-hatch shadow pattern on land. */
  float dx = radiusTexels / uTexSize.x;
  float dy = radiusTexels / uTexSize.y;
  float s = 0.0;
  s += sampleElevSmooth(uv + vec2(dx, 0.0));
  s += sampleElevSmooth(uv - vec2(dx, 0.0));
  s += sampleElevSmooth(uv + vec2(0.0, dy));
  s += sampleElevSmooth(uv - vec2(0.0, dy));
  return s * 0.25;
}
/* soft clip: linear inside [lo, hi] with an exponential knee outside.
   A hard clamp() leaves a C0 kink exactly where the threshold is crossed and
   paints a straight shading fold across smooth slopes; values inside the range
   stay bit-identical, only the tails bend. */
float sclip(float x, float lo, float hi, float k) {
  float y = min(x, hi) + k * log(1.0 + max(0.0, x - hi) / k);
  return max(y, lo) - k * log(1.0 + max(0.0, lo - y) / k);
}
/* smooth maximum (C1): the horizon shadow accumulator used to step at the
   occlusion switch and left a hard terminator line on gentle slopes. */
float smax(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (a - b) / k, 0.0, 1.0);
  return mix(b, a, h) + k * h * (1.0 - h);
}
/* GPU ray-marched horizon self-shadow: 16 steps of the RG8 macro height field
   toward the sun. Soft penumbra keeps shadowed valleys legible (never black). */
float terrainShadow(vec2 uv, float elevM, float cosLat, float sunAzDeg, float sunElDeg) {
  if (uShadowStrength <= 0.001) return 1.0;
  float az = radians(sunAzDeg);
  float el = radians(sunElDeg);
  vec2 dir = vec2(sin(az) * cos(el), -cos(az) * cos(el));
  float dlen = length(dir);
  if (dlen < 1e-4) return 1.0;
  dir /= dlen;
  /* dxM / dyM are metres across the FULL map width / height (uv = 0..1),
     so duv stays a uv-space offset. (Previously per-texel metres were used by
     mistake, which wrapped rays around the whole globe and produced stripes.) */
  float dxM = 360.0 * 111320.0 * max(0.12, cosLat);
  float dyM = 180.0 * 111320.0;
  float tanEl = sin(el) / max(cos(el), 0.10);
  float exag = 180.0 * (0.72 + 0.28 * uRelief);
  float maxDist = 200000.0 * (0.72 + 0.28 * uRelief);
  float softSlope = 0.07;
  float occl = 0.0;
  for (int i = 1; i <= 16; i++) {
    float t = float(i) / 16.0;
    float dist = 1800.0 + maxDist * pow(t, 1.32);
    vec2 duv = vec2(dir.x * dist / dxM, dir.y * dist / dyM);
    float hS = sampleElevSmooth(uv + duv);
    float slopeExc = ((hS - elevM) * exag / dist) - tanEl;
    float occ = clamp(slopeExc / softSlope, 0.0, 1.0);
    occl = smax(occl, occ, 0.08);
  }
  return clamp(1.0 - occl * uShadowStrength, 0.0, 1.0);
}

/* ---------- Hex-Tiling: triangular lattice + barycentric 3-sample blend ---------- */
void hexCellData(vec2 p, out vec2 c0, out vec2 c1, out vec2 c2,
                 out vec2 id0, out vec2 id1, out vec2 id2, out vec3 w) {
  float rowH = SQRT3 * 0.5;
  float fy = p.y / rowH;
  float fx = p.x - 0.5 * fy;
  ivec2 base = ivec2(floor(vec2(fx, fy)));
  float d0 = 1e9, d1 = 1e9, d2 = 1e9;
  vec2 p0 = vec2(0.0), p1 = vec2(0.0), p2 = vec2(0.0);
  vec2 i0 = vec2(0.0), i1 = vec2(0.0), i2 = vec2(0.0);
  for (int j = -1; j <= 2; ++j) {
    for (int i = -1; i <= 2; ++i) {
      vec2 ijk = vec2(float(base.x + i), float(base.y + j));
      vec2 c = vec2(ijk.x + 0.5 * ijk.y, rowH * ijk.y);
      float d = dot(p - c, p - c);
      if (d < d0) { d2=d1; p2=p1; i2=i1; d1=d0; p1=p0; i1=i0; d0=d; p0=c; i0=ijk; }
      else if (d < d1) { d2=d1; p2=p1; i2=i1; d1=d; p1=c; i1=ijk; }
      else if (d < d2) { d2=d; p2=c; i2=ijk; }
    }
  }
  vec2 v0 = p1 - p0;
  vec2 v1 = p2 - p0;
  vec2 v2 = p - p0;
  float den = v0.x * v1.y - v1.x * v0.y;
  float bw1 = 0.0;
  float bw2 = 0.0;
  if (abs(den) > 1e-8) {
    bw1 = (v2.x * v1.y - v1.x * v2.y) / den;
    bw2 = (v0.x * v2.y - v2.x * v0.y) / den;
  }
  float bw0 = 1.0 - bw1 - bw2;
  w = max(vec3(bw0, bw1, bw2), vec3(0.0));
  float sw = w.x + w.y + w.z;
  w = sw > 1e-5 ? w / sw : vec3(1.0 / 3.0);
  /* smoothstep weights -> C1-continuous hex blend, no shading crease on cell borders */
  w = w * w * (3.0 - 2.0 * w);
  float sw2 = w.x + w.y + w.z;
  w = sw2 > 1e-5 ? w / sw2 : vec3(1.0 / 3.0);
  c0 = p0; c1 = p1; c2 = p2;
  id0 = i0; id1 = i1; id2 = i2;
}
vec2 cellRot(vec2 id, float seed) {
  vec2 h = hash22(id + vec2(seed * 17.31 + 0.37, seed * 31.17 + 0.91));
  float ang = h.x * 6.2831853;
  return vec2(cos(ang), sin(ang));
}
vec2 cellUV(vec2 p, vec2 c, vec2 id, float seed) {
  vec2 h = hash22(id + vec2(seed * 17.31 + 0.37, seed * 31.17 + 0.91));
  float ang = h.x * 6.2831853;
  float cs = cos(ang);
  float sn = sin(ang);
  vec2 q = p - c;
  vec2 r = vec2(cs * q.x - sn * q.y, sn * q.x + cs * q.y);
  return r * HEX_TEX_SCALE + h.yx * 5.0 + seed * 0.617;
}
float varianceMixWeight(vec3 w) {
  return max(sqrt(dot(w, w)), 0.68);
}
float sampleMicroAgg(vec3 s, vec3 w) {
  float m = dot(s, w);
  float ws = varianceMixWeight(w);
  return clamp(0.5 + (m - 0.5) / ws, 0.0, 1.0);
}
vec3 sampleAlbedoAgg(vec3 a, vec3 b, vec3 c, vec3 w, vec3 mean) {
  vec3 m = a * w.x + b * w.y + c * w.z;
  float ws = varianceMixWeight(w);
  return clamp(mean + (m - mean) / ws, 0.0, 1.0);
}

/* ---------- classic European atlas hypsometric palette (uStyleMode = 1) ---------- */
/* Exact anchor stops from the 16K phys atlas renderer:
   fresh grass -> apple -> pistachio -> wheat -> warm sand -> terracotta ->
   rock frost -> ice white. Piecewise-linear in sRGB (never smoky). */
vec3 hypsoRamp(float h) {
  h = max(h, 0.0);
  if (h < 120.0) return mix(vec3(0.4118, 0.6588, 0.3922), vec3(0.5529, 0.7686, 0.4235), h / 120.0);
  if (h < 280.0) return mix(vec3(0.5529, 0.7686, 0.4235), vec3(0.7176, 0.8118, 0.4824), (h - 120.0) / 160.0);
  if (h < 550.0) return mix(vec3(0.7176, 0.8118, 0.4824), vec3(0.8549, 0.8392, 0.5569), (h - 280.0) / 270.0);
  if (h < 1000.0) return mix(vec3(0.8549, 0.8392, 0.5569), vec3(0.8275, 0.7216, 0.4627), (h - 550.0) / 450.0);
  if (h < 1650.0) return mix(vec3(0.8275, 0.7216, 0.4627), vec3(0.7529, 0.5961, 0.3922), (h - 1000.0) / 650.0);
  if (h < 2400.0) return mix(vec3(0.7529, 0.5961, 0.3922), vec3(0.6510, 0.4941, 0.3608), (h - 1650.0) / 750.0);
  if (h < 3200.0) return mix(vec3(0.6510, 0.4941, 0.3608), vec3(0.7686, 0.7961, 0.8392), (h - 2400.0) / 800.0);
  if (h < 4200.0) return mix(vec3(0.7686, 0.7961, 0.8392), vec3(0.9098, 0.9412, 0.9686), (h - 3200.0) / 1000.0);
  if (h < 6500.0) return mix(vec3(0.9098, 0.9412, 0.9686), vec3(0.9647, 0.9804, 0.9922), (h - 4200.0) / 2300.0);
  return vec3(0.9647, 0.9804, 0.9922);
}
/* cornflower-blue continental shelf: 0 -> 80 -> 200 m */
vec3 shelfRamp(float d) {
  if (d < 80.0) return mix(vec3(0.4157, 0.5098, 0.7686), vec3(0.3608, 0.4471, 0.7137), d / 80.0);
  if (d < 200.0) return mix(vec3(0.3608, 0.4471, 0.7137), vec3(0.3059, 0.3843, 0.6431), (d - 80.0) / 120.0);
  return vec3(0.3059, 0.3843, 0.6431);
}
/* deep indigo navy: 200 -> 1200 -> 3500 -> 6500 m */
vec3 deepRamp(float d) {
  if (d < 1200.0) return mix(vec3(0.1922, 0.2784, 0.5255), vec3(0.1529, 0.2275, 0.4471), (d - 200.0) / 1000.0);
  if (d < 3500.0) return mix(vec3(0.1529, 0.2275, 0.4471), vec3(0.1176, 0.1725, 0.3647), (d - 1200.0) / 2300.0);
  if (d < 6500.0) return mix(vec3(0.1176, 0.1725, 0.3647), vec3(0.0863, 0.1216, 0.2824), (d - 3500.0) / 3000.0);
  return vec3(0.0863, 0.1216, 0.2824);
}
/* cool slate-blue shadow tint (never dead black): SLATE #465976 */
const vec3 HYPSO_SLATE = vec3(0.2745, 0.3490, 0.4627);
vec3 applyLandShade(vec3 albedo, float litF, float shadowStrength) {
  vec3 base = albedo * litF;
  float dark = 1.0 - smoothstep(0.64, 0.84, litF);
  float k = shadowStrength * dark;
  float lum = clamp((albedo.r + albedo.g + albedo.b) * 0.333333, 0.0, 1.0);
  vec3 slateTint = HYPSO_SLATE * (0.76 + 0.34 * lum);
  return clamp(base * (1.0 - k) + slateTint * k, 0.0, 1.0);
}

/* ---------- 史图清新 (soft historical atlas) hypsometric palette ---------- */
/* bright pale teal-green plain #b5d08e -> cream yellow-green hills #d6d294 ->
   warm apricot terracotta plateau #dc9f68 -> pale sand / cream highlands. */
vec3 freshHypsoRamp(float h) {
  h = max(h, 0.0);
  const vec3 PLAIN = vec3(0.7098, 0.8157, 0.5569);
  const vec3 HILLS = vec3(0.8392, 0.8235, 0.5804);
  const vec3 PLATEAU = vec3(0.8627, 0.6235, 0.4078);
  const vec3 SAND = vec3(0.9020, 0.7412, 0.5765);
  const vec3 CREAM = vec3(0.9255, 0.8627, 0.7529);
  const vec3 SNOWCREAM = vec3(0.9608, 0.9451, 0.9020);
  if (h < 140.0) return PLAIN;
  if (h < 650.0) return mix(PLAIN, HILLS, (h - 140.0) / 510.0);
  if (h < 1500.0) return mix(HILLS, PLATEAU, (h - 650.0) / 850.0);
  if (h < 2600.0) return mix(PLATEAU, SAND, (h - 1500.0) / 1100.0);
  if (h < 3600.0) return mix(SAND, CREAM, (h - 2600.0) / 1000.0);
  if (h < 4600.0) return mix(CREAM, SNOWCREAM, (h - 3600.0) / 1000.0);
  return SNOWCREAM;
}
vec3 freshShelfRamp(float d) {
  const vec3 SHALLOW = vec3(0.8431, 0.9216, 0.8941);
  const vec3 LAGOON = vec3(0.6627, 0.8235, 0.8392);
  const vec3 SHELF = vec3(0.4549, 0.6941, 0.7647);
  if (d < 80.0) return mix(SHALLOW, LAGOON, d / 80.0);
  if (d < 200.0) return mix(LAGOON, SHELF, (d - 80.0) / 120.0);
  return SHELF;
}
vec3 freshDeepRamp(float d) {
  const vec3 SHELF = vec3(0.4549, 0.6941, 0.7647);
  const vec3 MID = vec3(0.2941, 0.5451, 0.6784);
  const vec3 DEEP = vec3(0.2000, 0.4078, 0.5608);
  const vec3 ABYSS = vec3(0.1216, 0.2980, 0.4392);
  if (d < 1200.0) return mix(SHELF, MID, (d - 200.0) / 1000.0);
  if (d < 3500.0) return mix(MID, DEEP, (d - 1200.0) / 2300.0);
  if (d < 6500.0) return mix(DEEP, ABYSS, (d - 3500.0) / 3000.0);
  return ABYSS;
}
/* 史图清新 shading: extremely soft low-contrast relief with a pale grey-green
   shadow that lifts instead of crushing the map to black. */
vec3 applyFreshShade(vec3 albedo, float litF) {
  float soft = mix(0.880, 1.060, smoothstep(0.58, 1.42, litF));
  vec3 base = albedo * soft;
  float shadeAmt = (1.0 - smoothstep(0.66, 1.00, litF)) * 0.35;
  vec3 greyGreen = vec3(0.6235, 0.6980, 0.6392);
  vec3 shaded = base * 0.955 + greyGreen * 0.075;
  return clamp(mix(base, shaded, shadeAmt), 0.0, 1.0);
}

/* Sample a material (albedo + micro_height) with 3 rotated/offset hex samples.
   Contrast & brightness are preserved by variance-normalised blending around
   the material's mean colour. */
#define SAMPLE_MATERIAL(IDX, ALB, MIC, MEAN, WW, OUTA, OUTM, OUTG)   {     float fIDX = float(IDX);     vec2 hu0 = cellUV(hexP, c0, id0, fIDX);     vec2 hu1 = cellUV(hexP, c1, id1, fIDX);     vec2 hu2 = cellUV(hexP, c2, id2, fIDX);     vec3 a0 = textureLod(ALB, vec3(hu0, fIDX), matLod).rgb;     vec3 a1 = textureLod(ALB, vec3(hu1, fIDX), matLod).rgb;     vec3 a2 = textureLod(ALB, vec3(hu2, fIDX), matLod).rgb;     vec3 m0 = textureLod(MIC, vec3(hu0, fIDX), matLod).rgb;     vec3 m1 = textureLod(MIC, vec3(hu1, fIDX), matLod).rgb;     vec3 m2 = textureLod(MIC, vec3(hu2, fIDX), matLod).rgb;     OUTA = mix(MEAN, sampleAlbedoAgg(a0, a1, a2, hw, MEAN), texDetail);     OUTM = sampleMicroAgg(vec3(m0.r, m1.r, m2.r), hw);     vec2 g0 = m0.gb * 2.0 - 1.0;     vec2 g1 = m1.gb * 2.0 - 1.0;     vec2 g2 = m2.gb * 2.0 - 1.0;     vec2 r0 = cellRot(id0, fIDX);     vec2 r1 = cellRot(id1, fIDX);     vec2 r2 = cellRot(id2, fIDX);     g0 = vec2(r0.x * g0.x + r0.y * g0.y, -r0.y * g0.x + r0.x * g0.y);     g1 = vec2(r1.x * g1.x + r1.y * g1.y, -r1.y * g1.x + r1.x * g1.y);     g2 = vec2(r2.x * g2.x + r2.y * g2.y, -r2.y * g2.x + r2.x * g2.y);     OUTG = (g0 * hw.x + g1 * hw.y + g2 * hw.z) / max(varianceMixWeight(hw), 0.4);   }

void main() {
  vec2 screenCss = vec2(gl_FragCoord.x / uDpr, (uCanvasPx.y - gl_FragCoord.y) / uDpr);
  vec2 uv = vec2((screenCss.x - uOffX) / uScale,
                 (screenCss.y - uOffY) / (uScale * uAspect));
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    outColor = vec4(0.0784, 0.1020, 0.1412, 1.0); /* #141a24 solid backdrop (alpha:false) */
    return;
  }

  /* ---------- 16-bit macro terrain fields ---------- */
  vec3 hd = sampleHeightBilinear(uv);
  float elevM = hd.x;
  float maskB = hd.y;
  float hintA = hd.z;
  vec4 wc = sampleWeightsBilinear(uv);
  float moist = wc.r;
  float tempN = wc.g;
  float tempC = wc.g * 75.0 - 40.0;
  float slopeW = wc.b;
  float forestW = wc.a;
  /* clay sculpt style is 100% natural: zero human mask contribution */
  float styleHumanF = uStyleMode > 1.5 ? 0.0 : 1.0;
  vec2 humanMask = sampleHumanBilinear(uv) * uHumanOverlay * styleHumanF;
  float farmMask = humanMask.x;
  float townMask = humanMask.y;

  float landF = smoothstep(uSea - 22.0, uSea + 22.0, elevM);
  float water = 1.0 - landF;
  bool isLake = (maskB > 0.25 && maskB < 0.75);
  float lat = 90.0 - uv.y * 180.0;
  float cosLat = max(0.15, cos(radians(clamp(lat, -89.0, 89.0))));

  /* Macro normal from the C1 B-spline height field (central differences).
     A continuous footprint avoids the old floor() pop when crossing zoom thresholds;
     hypsometric uses a cartographic footprint tied to screen texel density, clay keeps
     its broad 8-texel sculpt footprint, satellite stays crisp at 1 texel. */
  float texelsPerPx = uTexSize.x / max(1.0, uScale * uDpr);
  float normStep;
  if (uStyleMode > 0.5 && uStyleMode < 1.5) {
    /* ~8 px screen-space footprint so C0 value-noise cell creases in the source DEM
       become smooth bends instead of hard straight facet lines; capped at 0.9 deg
       world footprint so full-world overview stays crisp. */
    /* cap in native DEM pixels so high-res imported worlds (16K HD) stay crisp */
    float nativeTexel = max(1.0, uTexSize.x / max(1.0, uNativeW));
    normStep = clamp(texelsPerPx * 8.0, 0.75, nativeTexel * 1.5);
  } else if (uStyleMode > 1.5) {
    normStep = 8.0;
  } else {
    normStep = 1.0;
  }
  float dUx = normStep / uTexSize.x;
  float dUy = normStep / uTexSize.y;
  float hL = sampleElevSmooth(vec2(uv.x - dUx, uv.y));
  float hR = sampleElevSmooth(vec2(uv.x + dUx, uv.y));
  float hT = sampleElevSmooth(vec2(uv.x, uv.y - dUy));
  float hB = sampleElevSmooth(vec2(uv.x, uv.y + dUy));
  float dxM = (360.0 / uTexSize.x) * 111320.0 * cosLat;
  float dyM = (180.0 / uTexSize.y) * 111320.0;
  float gx = (hR - hL) / (2.0 * dxM * normStep);
  float gy = (hB - hT) / (2.0 * dyM * normStep);
  float macroExag;
  if (uStyleMode > 0.5 && uStyleMode < 1.5) {
    /* classic atlas relief_exag ~= 12 at the default 1.4x relief slider */
    macroExag = 12.2 * uRelief * uMacroContrast;
  } else {
    macroExag = 132.0 * uRelief * uMacroContrast;
  }
  vec3 macroN = normalize(vec3(-gx * macroExag, -gy * macroExag, 1.0));
  /* multi-radius valley AO: concave valleys darker, ridge crests lifted */
  float aoResK = max(0.25, uTexSize.x / 4096.0);
  float hRingA = ringAvgHeight(uv, 3.0 * aoResK);
  float hRingB = ringAvgHeight(uv, 9.0 * aoResK);
  float valleyDepth = max(0.0, hRingA - elevM) * 0.58 + max(0.0, hRingB - elevM) * 0.42;
  float ridgeLift = max(0.0, elevM - hRingA) * 0.62 + max(0.0, elevM - hRingB) * 0.38;
  float macroAO = 1.0 - (valleyDepth / (valleyDepth + 900.0)) * 0.46 * (0.70 + 0.30 * uMacroContrast)
                  + (ridgeLift / (ridgeLift + 1400.0)) * 0.18 * (0.65 + 0.35 * uMacroContrast);
  macroAO = clamp(macroAO, 0.50, 1.20);

  /* Hex-Tiling lattice coordinates (isotropic in world/map units) */
  vec2 hexP = vec2(uv.x, uv.y * uAspect) * (BASE_HEX_DENSITY * uTileDensity);
  vec2 c0, c1, c2, id0, id1, id2;
  vec3 hw;
  hexCellData(hexP, c0, c1, c2, id0, id1, id2, hw);

  /* micro detail fades out at low zoom so the overview stays clean and calm */
  float tileScreenPx = uScale / max(1.0, BASE_HEX_DENSITY * uTileDensity * HEX_TEX_SCALE);
  float microFade = smoothstep(26.0, 105.0, tileScreenPx);
  float texDetail = smoothstep(16.0, 62.0, tileScreenPx);
  /* explicit mip LOD shared by all hex samples: no derivative spike / dotted seam on cell borders */
  float matLod = max(0.0, log2(uMatSize / max(1e-4, tileScreenPx * uDpr)));

  /* ---------- material weights ---------- */
  float snowBase = smoothstep(0.52, 0.29, tempN);
  float highAlt = smoothstep(2500.0, 4200.0, elevM);
  float snow = clamp(snowBase * (0.72 + 0.50 * highAlt) +
                     highAlt * smoothstep(0.52, 0.38, tempN) * 0.35, 0.0, 1.0);
  snow = smoothstep(0.14, 0.74, snow);
  float rock = slopeW * 1.80 + smoothstep(2100.0, 4300.0, elevM) * 0.68 + (1.0 - tempN) * 0.16;
  rock *= (0.52 + 0.48 * smoothstep(600.0, 2400.0, elevM));
  rock = clamp(rock, 0.0, 1.0);
  rock = max(rock, snow * 0.72);
  float forest = forestW * (1.0 - 0.86 * snow) * (1.0 - 0.55 * smoothstep(0.35, 0.9, slopeW));
  float steppe = (1.0 - smoothstep(0.16, 0.50, moist)) * (1.0 - 0.9 * snow) * (1.0 - 0.55 * forest);
  float plains = clamp((1.0 - 0.92 * forest) * (1.0 - 0.85 * steppe) * (1.0 - snow) *
                       (1.0 - 0.75 * smoothstep(0.35, 0.95, slopeW)), 0.05, 1.0);
  float farmGuard = (1.0 - smoothstep(0.35, 0.75, snow)) *
                    (1.0 - smoothstep(0.42, 0.85, slopeW)) *
                    (1.0 - smoothstep(uSea + 1450.0, uSea + 2000.0, elevM));
  float wFarm = farmMask * farmGuard * 1.18;
  float wTown = townMask * farmGuard;
  float wSnow = snow * 1.05;
  float wRock = rock * 0.95;
  float wForest = forest;
  float wSteppe = steppe;
  float wPlains = plains;

  /* ---------- land: Height-Based Texture Splatting ---------- */
  vec3 landSrgb = vec3(0.0);
  float landMicro = 0.5;
  vec2 landGrad = vec2(0.0);
  if (landF > 0.002) {
    vec3 albP = vec3(0.0); float micP = 0.5; vec2 grdP = vec2(0.0);
    vec3 albF = vec3(0.0); float micF = 0.5; vec2 grdF = vec2(0.0);
    vec3 albS = vec3(0.0); float micS = 0.5; vec2 grdS = vec2(0.0);
    vec3 albR = vec3(0.0); float micR = 0.5; vec2 grdR = vec2(0.0);
    vec3 albW = vec3(0.0); float micW = 0.5; vec2 grdW = vec2(0.0);
    vec3 albFm = vec3(0.0); float micFm = 0.5; vec2 grdFm = vec2(0.0);
    if (wPlains > 0.012) { SAMPLE_MATERIAL(0, uAlbedo, uMicro, uAlbMean0, wPlains, albP, micP, grdP); }
    if (wForest > 0.012) { SAMPLE_MATERIAL(1, uAlbedo, uMicro, uAlbMean1, wForest, albF, micF, grdF); }
    if (wSteppe > 0.012) { SAMPLE_MATERIAL(2, uAlbedo, uMicro, uAlbMean2, wSteppe, albS, micS, grdS); }
    if (wRock > 0.012) { SAMPLE_MATERIAL(3, uAlbedo, uMicro, uAlbMean3, wRock, albR, micR, grdR); }
    if (wSnow > 0.012) { SAMPLE_MATERIAL(4, uAlbedo, uMicro, uAlbMean4, wSnow, albW, micW, grdW); }
    if (wFarm > 0.012) { SAMPLE_MATERIAL(6, uAlbedo, uMicro, uAlbMean6, wFarm, albFm, micFm, grdFm); }

    float wsum = wPlains + wForest + wSteppe + wRock + wSnow + wFarm + 1e-4;
    float weights[6];
    float micros[6];
    vec2 grads[6];
    vec3 cols[6];
    weights[0] = wPlains / wsum; micros[0] = micP; cols[0] = albP; grads[0] = grdP;
    weights[1] = wForest / wsum; micros[1] = micF; cols[1] = albF; grads[1] = grdF;
    weights[2] = wSteppe / wsum; micros[2] = micS; cols[2] = albS; grads[2] = grdS;
    weights[3] = wRock / wsum;   micros[3] = micR; cols[3] = albR; grads[3] = grdR;
    weights[4] = wSnow / wsum;   micros[4] = micW; cols[4] = albW; grads[4] = grdW;
    weights[5] = wFarm / wsum;   micros[5] = micFm; cols[5] = albFm; grads[5] = grdFm;

    float depth = 0.56 * mix(0.0, 1.0, microFade);
    float scores[6];
    float mx = -1e9;
    for (int i = 0; i < 6; i++) {
      float act = smoothstep(0.015, 0.14, weights[i]);
      float sc = weights[i] + (micros[i] - 0.5) * depth * act;
      scores[i] = sc;
      if (sc > mx) mx = sc;
    }
    float contrast = 0.042;
    float ks[6];
    float ksum = 0.0;
    for (int i = 0; i < 6; i++) {
      float k = smoothstep(0.0, contrast, scores[i] - (mx - contrast));
      ks[i] = k;
      ksum += k;
    }
    for (int i = 0; i < 6; i++) {
      float kk = ks[i] / max(ksum, 1e-5);
      landSrgb += cols[i] * kk;
      landMicro += micros[i] * kk;
      landGrad += grads[i] * kk;
    }
    /* built-up town ground tint (vector city blocks/roads are drawn by Canvas2D) */
    if (wTown > 0.002) {
      vec3 townCol = mix(vec3(0.56, 0.49, 0.43), vec3(0.69, 0.61, 0.53), landMicro)
                     + 0.06 * (albFm - vec3(0.5));
      landSrgb = mix(landSrgb, townCol, clamp(wTown * 0.78, 0.0, 0.82));
    }
  }

  /* ---------- ocean / lake ---------- */
  vec3 oceanSrgb = vec3(0.0);
  float oceanMicro = 0.5;
  vec2 oceanGrad = vec2(0.0);
  if (water > 0.002) {
    vec3 albO = vec3(0.0); float micO = 0.5; vec2 grdO = vec2(0.0);
    SAMPLE_MATERIAL(5, uAlbedo, uMicro, uAlbMean5, 1.0, albO, micO, grdO);
    float depthM = max(0.0, uSea - elevM);
    float shelf = 1.0 - smoothstep(0.0, 680.0, depthM);
    float shelf2 = 1.0 - smoothstep(680.0, 3000.0, depthM);
    float shelfMix = pow(shelf, 1.45);
    vec3 deepNavy = vec3(0.070, 0.170, 0.315);
    vec3 shelfTeal = vec3(0.145, 0.430, 0.520);
    vec3 oceanBase = mix(deepNavy, shelfTeal, shelfMix);
    vec3 bedRatio = albO / max(uAlbMean5, vec3(0.02));
    oceanSrgb = clamp(oceanBase * mix(vec3(1.0), bedRatio, 0.72), 0.0, 1.0);
    oceanSrgb *= (0.78 + 0.34 * shelf2);
    if (isLake) {
      oceanSrgb = mix(oceanSrgb, vec3(0.075, 0.225, 0.255) * (0.8 + 0.4 * bedRatio.g), 0.75);
    }
    oceanMicro = micO;
    oceanGrad = grdO;
  }

  /* ---------- blend water/land + micro normal ---------- */
  vec3 baseSrgb = mix(oceanSrgb, landSrgb, landF);
  float microBlend = mix(oceanMicro, landMicro, landF);

  vec2 microGrad = mix(oceanGrad, landGrad, landF) * microFade;
  /* ---------- realtime style selection: satellite / hypsometric / clay ---------- */
  vec3 styleSrgb = baseSrgb;
  float microStrength = 0.44 * uRelief;
  float styleMacroVar = 0.065;
  float styleWarmAmt = 0.30;
  float styleHaze = 0.12;
  float styleSpec = 0.06;
  if (uStyleMode > 0.5 && uStyleMode < 1.5) {
    /* ================= 实时分层设色 (classic atlas hypsometric) =================
       Works in sRGB straight from the 16K-derived height field: crisp 1px coastline
       and -200 m shelf contour, hard cornflower shelf step, cool slate-blue hillshade. */
    /* exact 1-pixel neighbour probes: coastline / -200 m contour are only drawn
       where elevation actually straddles the threshold (no false blue speckles on
       5 m inland plateaus next to steep slopes). */
    vec2 pxUv = vec2(1.0 / max(1.0, uScale * uDpr),
                     1.0 / max(1.0, uScale * uAspect * uDpr));
    float hL = sampleHeightBilinear(uv - vec2(pxUv.x, 0.0)).x;
    float hR = sampleHeightBilinear(uv + vec2(pxUv.x, 0.0)).x;
    float hU = sampleHeightBilinear(uv + vec2(0.0, pxUv.y)).x;
    float hD = sampleHeightBilinear(uv - vec2(0.0, pxUv.y)).x;
    float minN = min(min(hL, hR), min(hU, hD));
    float maxN = max(max(hL, hR), max(hU, hD));
    float gradPx = max(0.02, 0.5 * length(vec2(hR - hL, hU - hD)));
    float cross0 = (minN <= uSea && maxN >= uSea) ? 1.0 : 0.0;
    float dPx0 = abs(elevM - uSea) / gradPx;
    float hypLandF = elevM > uSea ? 1.0 : 0.0;
    if (cross0 > 0.5) {
      hypLandF = clamp((elevM - uSea) / gradPx + 0.5, 0.0, 1.0);
    }
    float line0 = (1.0 - smoothstep(0.0, 0.60, dPx0)) * cross0;
    float depth = clamp(uSea - elevM, 0.0, 6500.0);
    float dL = clamp(uSea - hL, 0.0, 6500.0);
    float dR = clamp(uSea - hR, 0.0, 6500.0);
    float dU = clamp(uSea - hU, 0.0, 6500.0);
    float dD = clamp(uSea - hD, 0.0, 6500.0);
    float minD = min(min(dL, dR), min(dU, dD));
    float maxD = max(max(dL, dR), max(dU, dD));
    float gradDpx = max(0.02, 0.5 * length(vec2(dR - dL, dU - dD)));
    float cross200 = (minD <= 200.0 && maxD >= 200.0) ? 1.0 : 0.0;
    float line200 = (1.0 - smoothstep(0.0, 0.60, abs(depth - 200.0) / gradDpx)) *
                    cross200 * step(0.0, depth);
    float isLakeF = step(0.25, maskB) * step(maskB, 0.75);

    /* sun + two cool fills + sky dome, normalised so flat ground = 1.0 */
    float azR = radians(uSunAz);
    float elR = radians(clamp(uSunEl, 5.0, 80.0));
    vec3 Lm = vec3(sin(azR) * cos(elR), -cos(azR) * cos(elR), sin(elR));
    float elFill = radians(clamp(uSunEl - 6.0, 8.0, 76.0));
    float azF1 = radians(uSunAz - 30.0);
    float azF2 = radians(uSunAz + 30.0);
    vec3 Lf1 = vec3(sin(azF1) * cos(elFill), -cos(azF1) * cos(elFill), sin(elFill));
    vec3 Lf2 = vec3(sin(azF2) * cos(elFill), -cos(azF2) * cos(elFill), sin(elFill));
    float sunMain = clamp(dot(macroN, Lm), 0.0, 1.0) / max(sin(elR), 0.18);
    float sunFill = 0.5 * (clamp(dot(macroN, Lf1), 0.0, 1.0) + clamp(dot(macroN, Lf2), 0.0, 1.0)) / max(sin(elFill), 0.18);
    float skyD = 0.5 + 0.5 * macroN.z;
    float illum = sclip(0.78 * sunMain + 0.10 * sunFill + 0.12 * skyD, 0.0, 2.4, 0.25);
    float curv = sampleElevSmooth(uv) - ringAvgHeight(uv, 1.0 * aoResK);
    illum *= 1.0 + clamp(curv / 2600.0, -0.10, 0.10);

    float aoF = sclip(0.78 + 0.22 * clamp((macroAO - 0.5) * 2.0, 0.0, 1.0), 0.78, 1.0, 0.04);
    float lit = sclip(0.62 + 0.38 * sclip(illum, 0.0, 1.75, 0.20), 0.55, 1.24, 0.08) * aoF;
    float litH = sclip(0.80 + 0.22 * sclip(illum, 0.0, 1.55, 0.18), 0.74, 1.16, 0.06) *
                 (0.88 + 0.12 * lit / 0.85);
    litH = sclip(litH, 0.70, 1.18, 0.05);

    bool freshPal = uPalette > 0.5;
    vec3 hypLandBase = freshPal ? freshHypsoRamp(elevM - uSea) : hypsoRamp(elevM - uSea);
    if (uHumanOverlay > 0.001) {
      float humanMix = clamp((wFarm + wTown) * 0.55, 0.0, 0.55);
      hypLandBase = mix(hypLandBase, landSrgb, humanMix);
    }
    vec3 landCol = freshPal ? applyFreshShade(hypLandBase, litH)
                            : applyLandShade(hypLandBase, litH, 0.24);

    /* layered ocean + hard -200 m shelf step + subtle seafloor shade */
    vec3 shelf = freshPal ? freshShelfRamp(depth) : shelfRamp(depth);
    vec3 deep = freshPal ? freshDeepRamp(depth) : deepRamp(depth);
    float tDeep = smoothstep(186.0, 216.0, depth);
    vec3 oceanCol = mix(shelf, deep, tDeep);
    vec3 oceanN = normalize(vec3(-gx * 1.4, -gy * 1.4, 1.0));
    float oL1 = clamp(dot(oceanN, normalize(vec3(-0.5, -0.5, 0.7071))), 0.0, 1.0);
    float oL2 = clamp(dot(oceanN, normalize(vec3(-0.7880, 0.0, 0.6157))), 0.0, 1.0);
    float oL3 = clamp(dot(oceanN, normalize(vec3(0.0, -0.7880, 0.6157))), 0.0, 1.0);
    float shadeO = (1.0 * oL1 + 0.35 * oL2 + 0.35 * oL3) / 1.70;
    oceanCol *= freshPal ? (0.940 + 0.110 * clamp(shadeO, 0.0, 1.0))
                         : (0.885 + 0.19 * clamp(shadeO, 0.0, 1.0));
    vec3 shelfLine = freshPal ? vec3(0.2902, 0.4471, 0.5255) : vec3(0.1020, 0.1686, 0.3137);
    vec3 coastLine = freshPal ? vec3(0.2902, 0.4471, 0.5255) : vec3(0.1333, 0.1961, 0.3137);
    oceanCol = mix(oceanCol, shelfLine, 0.55 * line200);

    vec3 hypCol = mix(oceanCol, landCol, hypLandF);
    /* crisp 1px 0 m coastline */
    hypCol = mix(hypCol, coastLine, 0.58 * line0);
    /* inland lakes: deep teal with cool shading (applied after coast like the atlas) */
    vec3 lakeCol = freshPal ? mix(vec3(0.5255, 0.7804, 0.8078), vec3(0.3608, 0.6118, 0.6784), 0.55)
                            : mix(vec3(0.1333, 0.3961, 0.4353), vec3(0.0549, 0.2157, 0.2667), 0.55);
    lakeCol *= sclip(0.93 + 0.10 * sclip(illum, 0.0, 1.4, 0.12), 0.88, 1.08, 0.04);
    hypCol = mix(hypCol, lakeCol, isLakeF);

    outColor = vec4(clamp(hypCol, 0.0, 1.0), 1.0);
    return;
  }
  if (uStyleMode > 1.5) {
    /* 白模雕山: warm plaster land + deep slate sea, sculpted by the 16-bit relief */
    float peakLift = smoothstep(uSea, uSea + 3800.0, elevM);
    vec3 clayLand = vec3(0.80, 0.77, 0.705) * (0.94 + 0.10 * peakLift) * (0.96 + 0.08 * landMicro);
    float depthC = max(0.0, uSea - elevM);
    vec3 clayWater = mix(vec3(0.30, 0.37, 0.44), vec3(0.12, 0.18, 0.26), smoothstep(0.0, 2600.0, depthC));
    if (isLake) clayWater = mix(clayWater, vec3(0.33, 0.41, 0.47), 0.5);
    styleSrgb = mix(clayWater, clayLand, landF);
    microStrength = 0.22 * uRelief;
    styleMacroVar = 0.015;
    styleWarmAmt = 0.0;
    styleHaze = 0.08;
    styleSpec = 0.015;
  }
  /* macro/micro normal decoupling: restrain micro-normal at close zoom so macro slope shade leads */
  vec3 N = normalize(vec3(macroN.x - microGrad.x * microStrength * landF,
                          macroN.y + microGrad.y * microStrength * landF,
                          macroN.z));
  vec3 waterN = normalize(vec3(macroN.x * 0.22 - microGrad.x * microStrength * 0.10,
                               macroN.y * 0.22 + microGrad.y * microStrength * 0.10,
                               0.92));
  N = normalize(mix(waterN, N, landF));

  /* ---------- dynamic sun + cool hemisphere ambient ---------- */
  float az = radians(uSunAz);
  float el = radians(uSunEl);
  vec3 L = vec3(sin(az) * cos(el), -cos(az) * cos(el), sin(el));
  float elN = clamp((uSunEl - 8.0) / (75.0 - 8.0), 0.0, 1.0);
  vec3 sunWarm = vec3(1.0, 0.58, 0.30);
  vec3 sunCool = vec3(1.0, 0.96, 0.90);
  vec3 sunColor = mix(sunWarm, sunCool, smoothstep(0.0, 0.55, elN)) *
                  (0.80 + 0.55 * sin(el));
  float shadow = 1.0;
  if (landF > 0.01) {
    shadow = terrainShadow(uv, elevM, cosLat, uSunAz, uSunEl);
  }
  float ndl = max((dot(N, L) + 0.08) / 1.08, 0.0);
  ndl *= shadow;
  vec3 skyAmb = vec3(0.34, 0.44, 0.58);
  vec3 groundAmb = vec3(0.11, 0.12, 0.15);
  float hemi = 0.5 + 0.5 * N.z;
  vec3 ambient = mix(groundAmb, skyAmb, hemi) * 1.02;
  /* shadowed valleys keep cool blue-grey sky fill (never crushed to black) */
  ambient *= 1.0 + 0.14 * (1.0 - shadow) * landF;
  float ao = mix(0.84, 1.0, smoothstep(0.12, 0.80, microBlend));
  ao = mix(1.0, ao, landF);
  ao *= mix(1.0, macroAO, landF);

  /* ---------- macro colour variation ---------- */
  float warmP = 0.5 + 0.5 * sin(2.0 * PI * (uv.x * 2.0 + uv.y * 1.0) + 1.7);
  float macroVar = 0.55 * sin(2.0 * PI * (uv.x * 3.0 + 0.35) +
                              0.9 * sin(2.0 * PI * uv.y * 2.0)) +
                   0.45 * sin(2.0 * PI * (uv.x * 7.0 - 0.6) +
                              1.4 * cos(2.0 * PI * uv.y * 3.0 + 0.5));
  vec3 albedoLin = srgbToLinear(styleSrgb);
  albedoLin *= (1.0 + styleMacroVar * macroVar);
  albedoLin *= mix(vec3(1.0), vec3(1.055, 1.005, 0.94), warmP * styleWarmAmt);

  vec3 lit = albedoLin * (sunColor * ndl + ambient * ao);
  /* subtle aerial perspective: whisper of cool blue-grey haze near sea-level valleys,
     high peaks stay clear and contrasty; also a faint macro-slope direct-light emphasis */
  float lowHaze = (1.0 - smoothstep(uSea + 40.0, uSea + 1500.0, elevM)) * landF;
  float highClarity = smoothstep(1700.0, 3700.0, elevM) * landF;
  vec3 hazeLin = srgbToLinear(vec3(0.60, 0.70, 0.82));
  lit = mix(lit, hazeLin * (0.58 + 0.24 * max(N.z, 0.0)), clamp(lowHaze * styleHaze, 0.0, 0.14));
  lit *= 1.0 + 0.06 * highClarity;
  /* subtle ocean sun glint */
  vec3 Hv = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(normalize(mix(N, vec3(0.0, 0.0, 1.0), 0.55)), Hv), 0.0), 48.0);
  lit += sunColor * spec * water * styleSpec;
  lit = lit / (1.0 + 0.08 * lit);
  vec3 outRgb = linearToSrgb(clamp(lit, 0.0, 1.0));
  outColor = vec4(outRgb, 1.0);
}
`;

  function compile(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      var info = gl.getShaderInfoLog(sh) || 'shader compile failed';
      gl.deleteShader(sh);
      throw new Error(info);
    }
    return sh;
  }

  function createProgram(gl) {
    var vs = compile(gl, gl.VERTEX_SHADER, VERT_SRC);
    var fs = compile(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    var prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      var info = gl.getProgramInfoLog(prog) || 'program link failed';
      gl.deleteProgram(prog);
      throw new Error(info);
    }
    return prog;
  }

  async function fetchBitmap(url) {
    var res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' — ' + url);
    var blob = await res.blob();
    if (window.createImageBitmap) {
      try {
        return await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      } catch (e1) {
        try { return await createImageBitmap(blob); } catch (e2) { /* fall through */ }
      }
    }
    return await new Promise(function (resolve, reject) {
      var u = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(u); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(u); reject(new Error('image decode failed: ' + url)); };
      img.src = u;
    });
  }

  function uploadTexture(gl, unit, image, o) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
    if (image && image.close) { try { image.close(); } catch (e) {} }
    if (o && o.mipmap) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, o && o.clampT ? gl.CLAMP_TO_EDGE : gl.REPEAT);
    return tex;
  }

  function uploadArrayTexture(gl, unit, images, size) {
    if (!images || !images.length) throw new Error('material array is empty');
    var n = images.length;
    var w = (images[0] && images[0].width) || size || 512;
    var h = (images[0] && images[0].height) || size || 512;
    gl.activeTexture(gl.TEXTURE0 + unit);
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, w, h, n, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    for (var i = 0; i < n; i++) {
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, images[i]);
      if (images[i] && images[i].close) { try { images[i].close(); } catch (e) {} }
    }
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    return tex;
  }

  function create(canvas) {
    if (!isSupported()) return null;
    var gl = null;
    try {
      gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance'
      });
    } catch (e) { gl = null; }
    if (!gl) return null;

    var dbgExt = gl.getExtension('WEBGL_debug_renderer_info');
    var rendererName = dbgExt ? String(gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));

    var prog = null;
    var u = {};
    var vao = null;
    var textures = { height: null, weights: null, human: null, albedoArr: null, microArr: null };
    var uniformNames = [
      'uHeight', 'uWeights', 'uHuman', 'uAlbedo', 'uMicro',
      'uAlbMean0', 'uAlbMean1', 'uAlbMean2', 'uAlbMean3', 'uAlbMean4', 'uAlbMean5', 'uAlbMean6',
      'uTexSize', 'uWeightSize', 'uCanvasPx', 'uDpr', 'uScale', 'uOffX', 'uOffY', 'uAspect',
      'uNativeW', 'uElevMin', 'uElevMax', 'uSea', 'uSunAz', 'uSunEl', 'uRelief', 'uTileDensity', 'uMatSize',
      'uShadowStrength', 'uMacroContrast', 'uHumanOverlay', 'uStyleMode', 'uPalette'
    ];
    try {
      prog = createProgram(gl);
      for (var i = 0; i < uniformNames.length; i++) {
        u[uniformNames[i]] = gl.getUniformLocation(prog, uniformNames[i]);
      }
      vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.useProgram(prog);
      gl.uniform1i(u.uHeight, 0);
      gl.uniform1i(u.uWeights, 1);
      gl.uniform1i(u.uHuman, 2);
      gl.uniform1i(u.uAlbedo, 3);
      gl.uniform1i(u.uMicro, 4);
    } catch (e) {
      return { error: String(e && e.message || e) };
    }

    var ctrl = {
      canvas: canvas,
      gl: gl,
      renderer: rendererName,
      ready: false,
      loading: false,
      error: null,
      manifest: null,
      key: null,
      pendingKey: null,
      width: 0,
      height: 0,
      cssW: 0,
      cssH: 0,
      dpr: 1,
      frameTimes: [],
      fps: 0,
      frames: 0,
      lastError: null,
      matSize: 512,
      styleMode: 0,
      weightW: 512,
      weightH: 512,
      heightMinM: 0,
      heightMaxM: 1,
      usedHD: false,
      hdId: '',
      failedHD: null,
      state: null,
      onUpdate: null,
      onError: null,
      _token: 0,
      albMeans: (function () { var a = []; for (var i = 0; i < 7; i++) a.push([0.5, 0.5, 0.5]); return a; })()
    };

    ctrl.setSize = function (cssW, cssH, dpr) {
      ctrl.cssW = Math.max(1, cssW);
      ctrl.cssH = Math.max(1, cssH);
      ctrl.dpr = dpr || 1;
      var pw = Math.max(1, Math.round(ctrl.cssW * ctrl.dpr));
      var ph = Math.max(1, Math.round(ctrl.cssH * ctrl.dpr));
      if (canvas.width !== pw) canvas.width = pw;
      if (canvas.height !== ph) canvas.height = ph;
    };

    ctrl._disposeTextures = function () {
      var g = ctrl.gl;
      if (textures.height) g.deleteTexture(textures.height);
      if (textures.weights) g.deleteTexture(textures.weights);
      if (textures.human) g.deleteTexture(textures.human);
      if (textures.albedoArr) g.deleteTexture(textures.albedoArr);
      if (textures.microArr) g.deleteTexture(textures.microArr);
      textures = { height: null, weights: null, human: null, albedoArr: null, microArr: null };
      ctrl.ready = false;
    };

    ctrl.loadState = function (state) {
      if (!state) return;
      ctrl.state = state;
      var key = [state.name, state.width, state.height, state.terrain_version,
        state.climate_version, state.river_version, state.climate_stale ? 1 : 0].join('|');
      if (key === ctrl.key || key === ctrl.pendingKey) return;
      ctrl.pendingKey = key;
      var token = ++ctrl._token;
      ctrl.loading = true;
      ctrl.error = null;
      var base = '/api/webgl/manifest?project=' + encodeURIComponent(state.name) + '&_=' + Date.now();
      fetch(base, { cache: 'no-store' }).then(function (r) {
        if (!r.ok) return r.text().then(function (t) { throw new Error('manifest HTTP ' + r.status + ': ' + t.slice(0, 200)); });
        return r.json();
      }).then(function (man) {
        if (token !== ctrl._token) return null;
        if (!man || !man.materials_ok) {
          throw new Error('材质库缺失：请先运行 python scripts/prepare_materials.py');
        }
        var byId = {};
        for (var k = 0; k < man.materials.length; k++) byId[man.materials[k].id] = man.materials[k];
        var matList = [];
        for (var m = 0; m < MATERIAL_IDS.length; m++) {
          var mm = byId[MATERIAL_IDS[m]];
          if (!mm) throw new Error('缺少微材质：' + MATERIAL_IDS[m]);
          matList.push(mm);
        }
        var maxTex = 0;
        try { maxTex = ctrl.gl.getParameter(ctrl.gl.MAX_TEXTURE_SIZE) || 0; } catch (e0) { maxTex = 0; }
        var hd = man.height_hd || null;
        var hdLevels = [];
        if (hd && hd.levels && hd.levels.length) hdLevels = hd.levels;
        else if (hd && hd.url) hdLevels = [hd];
        var hdPick = null;
        var hdPickKey = '';
        for (var hl = 0; hl < hdLevels.length; hl++) {
          var lv = hdLevels[hl];
          if (!lv || !lv.url) continue;
          var lvKey = String(lv.id || (lv.tex_width + 'x' + lv.tex_height));
          if (ctrl.failedHD && ctrl.failedHD[lvKey]) continue;
          if (lv.tex_width <= maxTex && lv.tex_height <= maxTex) {
            hdPick = lv; hdPickKey = lvKey; break;
          }
        }
        var useHD = !!hdPick;
        var heightUrl = useHD ? hdPick.url : man.height_url;
        var jobs = [
          fetchBitmap(heightUrl),
          fetchBitmap(man.weights_url),
          fetchBitmap(man.human_url)
        ];
        for (var n = 0; n < matList.length; n++) {
          jobs.push(fetchBitmap(matList[n].albedo));
          jobs.push(fetchBitmap(matList[n].micro_height));
        }
        return Promise.all(jobs).then(function (imgs) {
          if (token !== ctrl._token) {
            for (var q = 0; q < imgs.length; q++) {
              if (imgs[q] && imgs[q].close) { try { imgs[q].close(); } catch (e) {} }
            }
            return;
          }
          var g = ctrl.gl;
          var oldProg = prog;
          try {
            ctrl._disposeTextures();
            var texH = uploadTexture(g, 0, imgs[0], { mipmap: false, clampT: true });
            var texW = uploadTexture(g, 1, imgs[1], { mipmap: false, clampT: true });
            var texHuman = uploadTexture(g, 2, imgs[2], { mipmap: false, clampT: true });
            textures.height = texH;
            textures.weights = texW;
            textures.human = texHuman;
            var albImgs = [], micImgs = [];
            for (var t = 0; t < matList.length; t++) {
              albImgs.push(imgs[3 + t * 2]);
              micImgs.push(imgs[3 + t * 2 + 1]);
              var mrgb = matList[t].mean_rgb;
              if (mrgb && mrgb.length === 3) {
                ctrl.albMeans[t] = [mrgb[0] / 255.0, mrgb[1] / 255.0, mrgb[2] / 255.0];
              }
            }
            var matSz = (matList[0] && matList[0].size) || 512;
            textures.albedoArr = uploadArrayTexture(g, 3, albImgs, matSz);
            textures.microArr = uploadArrayTexture(g, 4, micImgs, matSz);
            gl.useProgram(prog);
            for (var s = 0; s < 7; s++) {
              gl.uniform3f(u['uAlbMean' + s], ctrl.albMeans[s][0], ctrl.albMeans[s][1], ctrl.albMeans[s][2]);
            }
            ctrl.manifest = man;
            ctrl.matSize = matSz;
            ctrl.width = imgs[0].width || (useHD ? hdPick.tex_width : man.tex_width);
            ctrl.height = imgs[0].height || (useHD ? hdPick.tex_height : man.tex_height);
            ctrl.weightW = man.tex_width || ctrl.width;
            ctrl.weightH = man.tex_height || ctrl.height;
            ctrl.heightMinM = useHD ? hdPick.height_min_m : man.height_min_m;
            ctrl.heightMaxM = useHD ? hdPick.height_max_m : man.height_max_m;
            ctrl.usedHD = !!useHD;
            ctrl.hdId = useHD ? hdPickKey : '';
            ctrl.key = key;
            ctrl.pendingKey = key;
            ctrl.ready = true;
            ctrl.loading = false;
            ctrl.error = null;
            if (ctrl.onUpdate) ctrl.onUpdate(ctrl);
          } catch (err) {
            if (useHD) {
              if (!ctrl.failedHD) ctrl.failedHD = {};
              ctrl.failedHD[hdPickKey] = true;
              ctrl.pendingKey = null;
              ctrl.key = null;
              ctrl.loadState(state);
              return;
            }
            ctrl.loading = false;
            ctrl.ready = false;
            ctrl.error = String(err && err.message || err);
            ctrl.lastError = ctrl.error;
            if (ctrl.onError) ctrl.onError(new Error(ctrl.error));
          }
        });
      }).catch(function (err) {
        if (token !== ctrl._token) return;
        ctrl.loading = false;
        ctrl.ready = false;
        ctrl.error = String(err && err.message || err);
        ctrl.lastError = ctrl.error;
        if (ctrl.onError) ctrl.onError(new Error(ctrl.error));
      });
    };

    ctrl.draw = function (view, params) {
      var g = ctrl.gl;
      var now = performance.now();
      ctrl.frames++;
      ctrl.frameTimes.push(now);
      while (ctrl.frameTimes.length > 2 && now - ctrl.frameTimes[0] > 700) ctrl.frameTimes.shift();
      if (ctrl.frameTimes.length > 1) {
        var span = now - ctrl.frameTimes[0];
        ctrl.fps = span > 0 ? (ctrl.frameTimes.length - 1) * 1000.0 / span : 0;
      }
      if (!ctrl.ready || !view) return false;
      g.viewport(0, 0, g.drawingBufferWidth, g.drawingBufferHeight);
      g.disable(g.DEPTH_TEST);
      g.disable(g.BLEND);
      g.clearColor(0.0784, 0.1020, 0.1412, 1.0);
      g.clear(g.COLOR_BUFFER_BIT);
      g.useProgram(prog);
      g.bindVertexArray(vao);
      g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, textures.height);
      g.activeTexture(g.TEXTURE1); g.bindTexture(g.TEXTURE_2D, textures.weights);
      g.activeTexture(g.TEXTURE2); g.bindTexture(g.TEXTURE_2D, textures.human);
      g.activeTexture(g.TEXTURE3); g.bindTexture(g.TEXTURE_2D_ARRAY, textures.albedoArr);
      g.activeTexture(g.TEXTURE4); g.bindTexture(g.TEXTURE_2D_ARRAY, textures.microArr);
      g.uniform2f(u.uTexSize, ctrl.width, ctrl.height);
      g.uniform2f(u.uWeightSize, ctrl.weightW, ctrl.weightH);
      g.uniform1f(u.uNativeW, (ctrl.state && ctrl.state.width) ? Number(ctrl.state.width) : Number(ctrl.weightW || ctrl.width));
      g.uniform2f(u.uCanvasPx, g.drawingBufferWidth, g.drawingBufferHeight);
      g.uniform1f(u.uDpr, g.drawingBufferWidth / Math.max(1, ctrl.cssW));
      g.uniform1f(u.uScale, view.scale);
      g.uniform1f(u.uOffX, view.offX);
      g.uniform1f(u.uOffY, view.offY);
      g.uniform1f(u.uAspect, view.worldAspect);
      g.uniform1f(u.uElevMin, ctrl.heightMinM !== undefined ? ctrl.heightMinM : ctrl.manifest.height_min_m);
      g.uniform1f(u.uElevMax, ctrl.heightMaxM !== undefined ? ctrl.heightMaxM : ctrl.manifest.height_max_m);
      g.uniform1f(u.uSea, ctrl.manifest.sea_level_m);
      g.uniform1f(u.uSunAz, params.sunAzimuth);
      g.uniform1f(u.uSunEl, params.sunElev);
      g.uniform1f(u.uRelief, params.relief);
      g.uniform1f(u.uTileDensity, params.tileDensity);
      g.uniform1f(u.uMatSize, ctrl.matSize || 512.0);
      g.uniform1f(u.uShadowStrength, params.shadowStrength !== undefined ? Number(params.shadowStrength) : 1.0);
      g.uniform1f(u.uMacroContrast, params.macroContrast !== undefined ? Number(params.macroContrast) : 1.0);
      g.uniform1f(u.uHumanOverlay, params.humanOverlay ? 1.0 : 0.0);
      var styleMode = params.styleMode !== undefined
        ? Math.max(0, Math.min(2, Math.round(Number(params.styleMode) || 0))) : 0;
      ctrl.styleMode = styleMode;
      g.uniform1f(u.uStyleMode, styleMode);
      g.uniform1f(u.uPalette, (params.palette === 'fresh') ? 1.0 : 0.0);
      g.drawArrays(g.TRIANGLES, 0, 3);
      g.bindVertexArray(null);
      return true;
    };

    ctrl.clear = function () {
      var g = ctrl.gl;
      g.viewport(0, 0, g.drawingBufferWidth, g.drawingBufferHeight);
      g.clearColor(0.0784, 0.1020, 0.1412, 1.0);
      g.clear(g.COLOR_BUFFER_BIT);
    };

    ctrl.getInfo = function () {
      var man = ctrl.manifest || {};
      return {
        supported: true,
        ready: ctrl.ready,
        loading: ctrl.loading,
        error: ctrl.error,
        renderer: ctrl.renderer,
        key: ctrl.key,
        fps: Math.round(ctrl.fps * 10) / 10,
        frames: ctrl.frames,
        texture_width: ctrl.width,
        texture_height: ctrl.height,
        weight_tex_width: ctrl.weightW,
        weight_tex_height: ctrl.weightH,
        height_min_m: ctrl.heightMinM !== undefined ? ctrl.heightMinM : man.height_min_m,
        height_max_m: ctrl.heightMaxM !== undefined ? ctrl.heightMaxM : man.height_max_m,
        height_hd_available: !!(man.height_hd && man.height_hd.url),
        height_hd_in_use: !!ctrl.usedHD,
        height_hd_level: ctrl.hdId || '',
        height_step_m: man.height_step_m,
        max_roundtrip_error_m: man.max_roundtrip_error_m,
        has_climate: man.has_climate,
        climate_fallback: man.climate_fallback,
        materials: man.materials ? man.materials.length : 0,
        materials_ok: !!man.materials_ok,
        materials_attribution: man.materials_attribution || '',
        human_stats: man.human_stats || null,
        human_farm_fraction_of_land: (man.human_stats || {}).farm_fraction_of_land,
        human_town_fraction_of_land: (man.human_stats || {}).town_fraction_of_land,
        human_towns: (man.human_stats || {}).towns,
        human_roads: (man.human_stats || {}).roads,
        human_high_altitude_farm_pixels: (man.human_stats || {}).high_altitude_farm_pixels,
        human_high_altitude_human_pixels: (man.human_stats || {}).high_altitude_human_pixels,
        human_steep_human_pixels: (man.human_stats || {}).steep_human_pixels,
        style_mode: ctrl.styleMode || 0
      };
    };

    ctrl.reload = function () {
      if (!ctrl.state) return;
      ctrl.key = null;
      ctrl.pendingKey = null;
      ctrl.loadState(ctrl.state);
    };

    return ctrl;
  }

  window.WebGLTerrain = {
    version: '2.0',
    MATERIAL_IDS: MATERIAL_IDS,
    isSupported: isSupported,
    create: create,
    // same camera formula as the fragment shader; used by alignment self-checks
    screenToUv: function (view, x, y) {
      return {
        u: (x - view.offX) / view.scale,
        v: (y - view.offY) / (view.scale * view.worldAspect)
      };
    }
  };
})();
