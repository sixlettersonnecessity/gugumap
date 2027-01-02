# -*- coding: utf-8 -*-
"""Prepare the 7 seamless micro-material sets for the WebGL2 realtime terrain.

Source: EOX Sentinel-2 cloudless 2016 (WMTS layer s2cloudless_3857), released
under CC BY 4.0, no API key required:
  https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg

For every material the script downloads a 3x3 block of real satellite tiles,
makes a seamless 512x512 texture using a half-offset roll + asymmetric cosine
feather blend (with contrast restoration), grades it to the terrain material
palette, derives a coherent multi-scale micro_height map from the real image
luminance plus isotropic periodic detail, and writes:
  web/assets/materials/<id>_albedo.png
  web/assets/materials/<id>_micro_height.png
  web/assets/materials/manifest.json
  web/assets/materials/SOURCES.md

If the network fails after 2 retries, the script reports clearly how to drop a
clean local photo sample into scripts/materials_raw/<id>.png and rerun.
"""
import argparse
import io
import json
import math
import os
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "web" / "assets" / "materials"
DEFAULT_CACHE = ROOT / "scripts" / "_materials_cache"
RAW_DIR = ROOT / "scripts" / "materials_raw"

TILE_URL = "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg"
ATTRIBUTION = ("Sentinel-2 cloudless – https://s2maps.eu by EOX IT Services GmbH "
               "(Contains modified Copernicus Sentinel data 2016)")
SOURCE_LICENSE = "CC BY 4.0"
SOURCE_LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/"
SIZE = 512

MATERIALS = [
    {
        "id": "plains_fertile",
        "name": "温带冲积平原 / 草地 / 农田斑驳肌理",
        "desc": "温带冲积平原、牧场与农田斑驳肌理",
        "lon": 33.0, "lat": 49.0, "zoom": 11,
        "kind": "color", "gain": 1.72, "gamma": 0.92, "sat": 1.28,
        "tint": (1.02, 1.05, 0.88), "lift": 0.015, "contrast": 1.12,
        "micro": "detail", "micro_gain": 1.15,
    },
    {
        "id": "forest_canopy",
        "name": "温润针阔叶森林深层微冠层肌理",
        "desc": "湿润森林深层微冠层（树冠颗粒与林隙）",
        "lon": -62.0, "lat": -3.5, "zoom": 12,
        "kind": "color", "gain": 2.15, "gamma": 0.97, "sat": 1.08,
        "tint": (1.02, 1.08, 0.86), "lift": 0.02, "contrast": 1.16,
        "micro": "detail", "micro_gain": 1.35,
    },
    {
        "id": "steppe_arid",
        "name": "干旱草原 / 暖赭黄土与冲积砂砾",
        "desc": "干旱草原、暖赭黄土与冲积砂砾",
        "lon": 100.0, "lat": 43.0, "zoom": 11,
        "kind": "color", "gain": 1.06, "gamma": 1.0, "sat": 1.10,
        "tint": (1.06, 0.98, 0.86), "lift": 0.01, "contrast": 1.10,
        "micro": "detail", "micro_gain": 1.05,
    },
    {
        "id": "rock_alpine",
        "name": "高山花岗岩峭壁 / 深凉灰褐碎石",
        "desc": "高山花岗岩峭壁、岩脊与深凉灰褐碎石",
        "lon": 7.66, "lat": 45.98, "zoom": 12,
        "kind": "color", "gain": 0.80, "gamma": 1.08, "sat": 0.42,
        "tint": (0.94, 0.99, 1.07), "lift": 0.015, "contrast": 1.12,
        "micro": "rock", "micro_gain": 1.0,
    },
    {
        "id": "snow_ice",
        "name": "洁白积雪 / 微风雪纹",
        "desc": "高明度低饱和积雪与微风雪纹",
        "lon": -73.5, "lat": -49.5, "zoom": 11,
        "kind": "snow", "gain": 1.0, "gamma": 1.0, "sat": 0.04,
        "tint": (0.985, 0.995, 1.0), "lift": 0.0, "contrast": 1.0,
        "micro": "snow", "micro_gain": 1.0,
    },
    {
        "id": "ocean_bed",
        "name": "深海沉积 / 玄武岩洋底微纹",
        "desc": "深海沉积与玄武岩洋底微纹（叠加深海藏青与大陆架）",
        "lon": -78.5, "lat": 25.0, "zoom": 11,
        "kind": "ocean", "gain": 1.0, "gamma": 1.0, "sat": 1.0,
        "tint": (1.0, 1.0, 1.0), "lift": 0.0, "contrast": 1.0,
        "micro": "detail", "micro_gain": 1.0,
    },
    {
        "id": "farmland_patchwork",
        "name": "前现代欧亚古镇不规则农田拼布",
        "desc": "欧亚古镇小块不规则田垄：绿 / 黄 / 褐斑驳拼布（避免现代北美机械正方格）",
        "lon": 12.3, "lat": 43.0, "zoom": 12,
        "kind": "farm", "gain": 1.18, "gamma": 0.96, "sat": 1.16,
        "tint": (1.035, 1.01, 0.915), "lift": 0.012, "contrast": 1.14,
        "micro": "farm", "micro_gain": 1.0,
    },
]


# ---------------------------------------------------------------------------
# Networking (EOX WMTS)
# ---------------------------------------------------------------------------
def _build_opener(proxy):
    handlers = []
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener(*handlers)


def lonlat_to_tile(lon, lat, zoom):
    n = 2 ** int(zoom)
    x = (float(lon) + 180.0) / 360.0 * n
    lat_r = math.radians(max(-85.0, min(85.0, float(lat))))
    y = (1.0 - math.log(math.tan(lat_r) + 1.0 / math.cos(lat_r)) / math.pi) / 2.0 * n
    return int(math.floor(x)), int(math.floor(y))


def fetch_tile(opener, x, y, zoom, retries=2, timeout=30):
    url = TILE_URL.format(z=zoom, x=x, y=y)
    last = None
    for attempt in range(retries + 1):
        try:
            with opener.open(url, timeout=timeout) as r:
                data = r.read()
            if not data:
                raise IOError("empty response")
            img = Image.open(io.BytesIO(data)).convert("RGB")
            return img
        except Exception as exc:
            last = exc
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
    raise IOError("下载失败 %s（已重试 %d 次）: %r" % (url, retries, last))


def load_raw(mat, opener, cache_dir, from_raw=False):
    """Return a 768x768 RGB PIL image (manual raw > cache > EOX download)."""
    mid = mat["id"]
    for ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp"):
        p = RAW_DIR / (mid + ext)
        if p.exists():
            print("  [raw] 使用手动样本 %s" % p.relative_to(ROOT))
            return _normalize_raw(Image.open(p).convert("RGB"))
    cache_dir.mkdir(parents=True, exist_ok=True)
    cp = cache_dir / ("%s_z%d_%.2f_%.2f_raw.png" % (
        mid, int(mat["zoom"]), float(mat["lon"]), float(mat["lat"])))
    legacy = cache_dir / (mid + "_raw.png")
    if not cp.exists() and legacy.exists():
        try:
            cp.write_bytes(legacy.read_bytes())
        except Exception:
            pass
    if cp.exists():
        try:
            return _normalize_raw(Image.open(cp).convert("RGB"))
        except Exception:
            pass
    if from_raw:
        raise IOError("缺少手动样本 scripts/materials_raw/%s.png（--from-raw 模式不联网）" % mid)
    x0, y0 = lonlat_to_tile(mat["lon"], mat["lat"], mat["zoom"])
    print("  [net] 下载 %s: z=%d 3x3 tiles around (%d,%d) ..." % (mid, mat["zoom"], x0, y0), flush=True)
    mosaic = Image.new("RGB", (768, 768))
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            t = fetch_tile(opener, x0 + dx, y0 + dy, mat["zoom"])
            mosaic.paste(t.resize((256, 256), Image.Resampling.BICUBIC), ((dx + 1) * 256, (dy + 1) * 256))
    mosaic.save(cp)
    return mosaic


def _normalize_raw(img):
    w, h = img.size
    side = min(w, h)
    if (w, h) != (768, 768):
        left = (w - side) // 2
        top = (h - side) // 2
        img = img.crop((left, top, left + side, top + side)).resize((768, 768), Image.Resampling.LANCZOS)
    return img


# ---------------------------------------------------------------------------
# Image processing helpers
# ---------------------------------------------------------------------------
def _rgb_float(img):
    return np.asarray(img.convert("RGB"), dtype=np.float32) / 255.0


def _gauss(arr, radius):
    """Float-precision periodic Gaussian blur (FFT, no 8-bit quantisation).

    8-bit PIL blurring would quantise near-uniform fields (e.g. snow) before
    smoothing and later percentile stretching would amplify those steps into
    visible contour terraces.
    """
    a = np.asarray(arr, dtype=np.float32)
    if a.ndim == 3:
        return np.stack([_gauss(a[..., c], radius) for c in range(a.shape[2])], axis=-1)
    r = float(radius)
    if r <= 0.05:
        return a.copy()
    H, W = a.shape
    fy = np.fft.fftfreq(H)[:, None]
    fx = np.fft.rfftfreq(W)[None, :]
    filt = np.exp(-2.0 * (math.pi ** 2) * (r * r) * (fx * fx + fy * fy)).astype(np.float32)
    out = np.fft.irfft2(np.fft.rfft2(a) * filt, s=a.shape)
    return out.astype(np.float32)


def _flatten_lowfreq(rgb, radius=72.0, amount=0.65):
    """Reduce broad illumination/terrain gradients so seam cross-fades stay invisible."""
    low = _gauss(rgb, radius)
    mean = rgb.reshape(-1, rgb.shape[-1]).mean(axis=0)
    return np.clip(rgb - (low - mean[None, None, :]) * float(amount), 0.0, 1.0)


def _luma(rgb):
    return 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]


def _make_seamless(arr, size=SIZE):
    """Offset + cosine feather seam healing -> exact periodic texture.

    Step 1: roll by half width and cross-fade with a cosine weight so the
    vertical seam falls where the rolled copy is continuous (and vice versa).
    Step 2: repeat along the other axis. No mirror symmetry is introduced, and
    both wrap edges join adjacent source pixels so tiling has zero visible seam.
    """
    a = np.asarray(arr, dtype=np.float32)
    if a.ndim == 2:
        a = a[..., None]
    H, W, C = a.shape
    cy, cx = H // 2, W // 2
    y0 = max(0, cy - size // 2)
    x0 = max(0, cx - size // 2)
    if y0 + size > H:
        y0 = H - size
    if x0 + size > W:
        x0 = W - size
    A = a[y0:y0 + size, x0:x0 + size, :].copy()
    x = np.arange(size, dtype=np.float32) / float(size)
    y = np.arange(size, dtype=np.float32) / float(size)

    def _weight(t, a0, a1, b0, b1):
        w = np.zeros_like(t)
        up = np.clip((t - a0) / max(1e-6, a1 - a0), 0.0, 1.0)
        dn = np.clip((b1 - t) / max(1e-6, b1 - b0), 0.0, 1.0)
        return (up * up * (3.0 - 2.0 * up)) * (dn * dn * (3.0 - 2.0 * dn))

    # asymmetric feather intervals: w=0 near x=0 (source seam hidden by rolled copy),
    # w=1 near x=0.5 (rolled copy seam hidden by source); different widths avoid a
    # half-period repeat and mirror symmetry while keeping every wrap edge adjacent.
    wx = _weight(x, 0.03, 0.10, 0.90, 0.97).astype(np.float32)[None, :, None]
    Ax = np.roll(A, size // 2, axis=1)
    Fx = wx * A + (1.0 - wx) * Ax
    wy = _weight(y, 0.04, 0.11, 0.89, 0.96).astype(np.float32)[:, None, None]
    Fy = np.roll(Fx, size // 2, axis=0)
    F = wy * Fx + (1.0 - wy) * Fy
    # tiny periodic low-frequency modulation breaks any residual repetition cue
    phase = (size % 17) * 0.11
    mod = (0.55 * np.sin(2.0 * np.pi * (2.0 * x[None, :] + 1.0 * y[:, None]) + phase) +
           0.45 * np.sin(2.0 * np.pi * (1.0 * x[None, :] - 2.0 * y[:, None]) + phase * 1.7))
    F = F * (1.0 + 0.025 * mod[..., None])
    return np.clip(F, 0.0, 1.0)


def _robust_norm(a, lo_pct=2.0, hi_pct=98.0):
    lo = float(np.percentile(a, lo_pct))
    hi = float(np.percentile(a, hi_pct))
    if hi - lo < 1e-6:
        return np.full_like(a, 0.5, dtype=np.float32)
    return np.clip((a - lo) / (hi - lo), 0.0, 1.0).astype(np.float32)


def _periodic_mod(size=SIZE, phase=0.0):
    x = np.arange(size, dtype=np.float32) / float(size)
    yy, xx = np.meshgrid(x, x)
    return (0.5 * np.sin(2.0 * np.pi * (2.0 * xx + yy) + phase) +
            0.5 * np.sin(2.0 * np.pi * (xx - 2.0 * yy) + phase * 1.3)).astype(np.float32)


def _grade_color(rgb, mat):
    img = np.clip(rgb, 0.0, 1.0)
    c = float(mat.get("contrast", 1.0))
    if abs(c - 1.0) > 1e-3:
        img = np.clip(0.42 + (img - 0.42) * c, 0.0, 1.0)
    img = np.power(np.clip(img * float(mat.get("gain", 1.0)), 0.0, 1.0), float(mat.get("gamma", 1.0)))
    lum = _luma(img)[..., None]
    sat = float(mat.get("sat", 1.0))
    img = lum + (img - lum) * sat
    tint = np.asarray(mat.get("tint", (1.0, 1.0, 1.0)), dtype=np.float32)[None, None, :]
    img = img * tint
    lift = float(mat.get("lift", 0.0))
    if lift:
        img = img * (1.0 - lift) + lift
    return np.clip(img, 0.0, 1.0)


def _periodic_noise(size=SIZE, seed=7, alpha=1.4, f0=0.02, fmax=0.5):
    """Isotropic periodic Gaussian random field (mean 0, std 1) via FFT.

    Random spectral phases with a radial 1/(f^2+f0^2)^(alpha/2) spectrum give
    organic, exactly tileable cloud / grain patterns with no directional stripe
    or mirror symmetry cue.
    """
    rng = np.random.default_rng(seed)
    white = rng.standard_normal((size, size)).astype(np.float32)
    F = np.fft.rfft2(white)
    fy = np.fft.fftfreq(size)[:, None].astype(np.float32)
    fx = np.fft.rfftfreq(size)[None, :].astype(np.float32)
    f = np.sqrt(fx * fx + fy * fy)
    spec = 1.0 / np.power(f * f + float(f0) * float(f0), 0.5 * float(alpha))
    spec = spec * (f <= float(fmax))
    spec[0, 0] = 0.0
    out = np.fft.irfft2(F * spec.astype(np.float32), s=(size, size)).astype(np.float32)
    out -= float(out.mean())
    out /= float(out.std()) + 1e-6
    return out


def _blur3(a):
    return (a + np.roll(a, 1, 0) + np.roll(a, -1, 0) + np.roll(a, 1, 1) + np.roll(a, -1, 1)) / 5.0


def _micro_texture(h_norm, amp=0.105, lo=58, hi=198):
    """Build the RGB micro_height texture.

    R = 8-bit micro height (Height-Blend scoring).
    G/B = micro normal X/Y encoded in 0..1 (decoded as g*2-1 in the shader).
    Gradients are derived from the smooth float field *before* 8-bit
    quantisation, so micro-normal shading never shows 8-bit contour terraces.
    """
    hf = 0.5 + float(amp) * np.clip(np.asarray(h_norm, dtype=np.float32), -2.6, 2.6)
    height8 = np.clip(np.rint(hf * 255.0), lo, hi).astype(np.uint8)
    gx = (np.roll(hf, -1, axis=1) - np.roll(hf, 1, axis=1)) * 0.5
    gy = (np.roll(hf, -1, axis=0) - np.roll(hf, 1, axis=0)) * 0.5
    for _ in range(2):
        gx = _blur3(gx)
        gy = _blur3(gy)
    rms = float(np.sqrt(np.mean(gx * gx + gy * gy)))
    scale = 1.0 / (max(rms, 1e-6) * 2.4)
    ex = np.clip(np.rint((0.5 + 0.5 * np.clip(gx * scale, -1.0, 1.0)) * 255.0), 0, 255).astype(np.uint8)
    ey = np.clip(np.rint((0.5 + 0.5 * np.clip(gy * scale, -1.0, 1.0)) * 255.0), 0, 255).astype(np.uint8)
    return np.stack([height8, ex, ey], axis=-1)


def build_material(mat, raw_img):
    raw = _rgb_float(raw_img)
    kind = mat["kind"]
    if kind == "snow":
        raw_flat = raw
    elif kind == "ocean":
        raw_flat = _flatten_lowfreq(raw, radius=80.0, amount=0.82)
    else:
        raw_flat = _flatten_lowfreq(raw, radius=60.0, amount=0.72)
    base = _make_seamless(raw_flat, SIZE)
    lum_src = _luma(base)
    norm = _robust_norm(lum_src, 2.0, 98.0)
    # smoothed mid-scale band-pass from real satellite luminance (no pixel grain)
    n_s = _robust_norm(_gauss(norm, 1.8), 2.0, 98.0)
    band = n_s - _gauss(n_s, 9.0)
    band = band / (float(band.std()) + 1e-6)

    if kind == "snow":
        # High-key clean snow: heavily smoothed real snowfield swell (removes any
        # glacial blue-ice stripe from the satellite crop) plus gentle isotropic
        # periodic sastrugi waves -> bright, low-saturation, no zebra / seams.
        swell = _gauss(lum_src, 22.0)
        n_swell = _robust_norm(swell, 5.0, 95.0) - 0.5
        drift = _periodic_noise(SIZE, seed=41, alpha=1.7, f0=0.008)
        midf = _periodic_noise(SIZE, seed=42, alpha=1.3, f0=0.030)
        fine = _periodic_noise(SIZE, seed=43, alpha=0.9, f0=0.090)
        h_norm = 0.68 * drift + 0.44 * midf + 0.22 * fine + 0.30 * n_swell
        micro_rgb = _micro_texture(h_norm, amp=0.085, lo=64, hi=190)
        val = 0.951 + 0.012 * n_swell + 0.0075 * drift + 0.0060 * midf + 0.0070 * fine
        rgb = np.clip(val, 0.0, 1.0)[..., None] * np.asarray(mat["tint"], dtype=np.float32)[None, None, :]
        tint_drift = 0.8 * drift + 0.2 * midf
        rgb = rgb + np.stack([0.0015 * tint_drift, 0.0008 * tint_drift, -0.0020 * tint_drift], axis=-1)
        rgb_u8 = np.clip(np.rint(rgb * 255.0), 0, 255).astype(np.uint8)
    elif kind == "farm":
        # Irregular pre-modern farmland patchwork from a real EOX satellite crop
        # (Umbria, Italy): enhance the green/yellow/brown field mosaic, then add
        # a gentle low-frequency warm/cool patch tint and coherent field-scale
        # micro relief so Height-Blend interlocks fields with surrounding plains.
        rgb = _grade_color(base, mat)
        patch = _periodic_noise(SIZE, seed=112, alpha=1.65, f0=0.012)
        tint_field = np.stack([0.060 * patch, 0.018 * patch, -0.036 * patch], axis=-1)
        rgb = np.clip(rgb + tint_field, 0.0, 1.0)
        w_f1 = _periodic_noise(SIZE, seed=113, alpha=1.45, f0=0.018)
        w_f2 = _periodic_noise(SIZE, seed=114, alpha=1.05, f0=0.070)
        h_norm = 0.58 * band + 0.40 * w_f1 + 0.18 * w_f2
        micro_rgb = _micro_texture(h_norm, amp=0.090, lo=60, hi=198)
        rgb_u8 = np.clip(np.rint(rgb * 255.0), 0, 255).astype(np.uint8)
    elif kind == "ocean":
        # band-pass only: removes big deep-water / channel patches, keeps real
        # sediment / basalt micro texture from the shallow-bank satellite crop
        hp_o = lum_src - _gauss(lum_src, 20.0)
        det = _robust_norm(hp_o, 2.0, 98.0)
        deep = np.asarray([0.085, 0.175, 0.285], dtype=np.float32)[None, None, :]
        shallow = np.asarray([0.145, 0.290, 0.390], dtype=np.float32)[None, None, :]
        rgb = deep + (shallow - deep) * (0.25 + 0.55 * det)[..., None]
        rgb = rgb + 0.004 * band[..., None]
        rgb = np.clip(rgb, 0.0, 1.0)
        w_o = _periodic_noise(SIZE, seed=61, alpha=1.2, f0=0.030)
        h_norm = 0.85 * band + 0.30 * w_o
        micro_rgb = _micro_texture(h_norm, amp=0.070, lo=84, hi=186)
        rgb_u8 = np.clip(np.rint(rgb * 255.0), 0, 255).astype(np.uint8)
    else:
        rgb = _grade_color(base, mat)
        rgb_u8 = np.clip(np.rint(rgb * 255.0), 0, 255).astype(np.uint8)
        gain = float(mat.get("micro_gain", 1.0))
        if mat["micro"] == "rock":
            # coherent granite fracture / crest field from smoothed real rock luminance
            n2 = _robust_norm(_gauss(_luma(_rgb_float(Image.fromarray(rgb_u8, "RGB"))), 3.0), 1.0, 99.0)
            b2 = n2 - _gauss(n2, 14.0)
            b2 = b2 / (float(b2.std()) + 1e-6)
            w_r = _periodic_noise(SIZE, seed=73, alpha=1.25, f0=0.020)
            h_norm = (0.70 * b2 + 0.45 * w_r) * gain
            micro_rgb = _micro_texture(h_norm, amp=0.115, lo=48, hi=208)
        else:
            w_m = _periodic_noise(SIZE, seed=91 + sum(ord(c) for c in mat["id"]), alpha=1.2, f0=0.030)
            h_norm = (0.78 * band + 0.26 * w_m + 0.32 * (norm - 0.5)) * gain
            micro_rgb = _micro_texture(h_norm, amp=0.100, lo=62, hi=194)

    albedo_img = Image.fromarray(rgb_u8, "RGB")
    micro_img = Image.fromarray(micro_rgb, "RGB")
    return albedo_img, micro_img


def write_sources_md(out_dir, results, manifest):
    # If the library also holds sets written by another material script, let
    # that script generate one unified SOURCES.md for the whole library.
    mine = set(m["id"] for m in MATERIALS)
    foreign = [m for m in (manifest.get("materials") or []) if m.get("id") not in mine]
    if foreign:
        try:
            import prepare_polish_materials as ppm
            ppm.write_sources_md(out_dir, manifest)
            return
        except Exception:
            pass
    lines = []
    lines.append("# 微材质来源与署名（SOURCES）")
    lines.append("")
    lines.append("本目录的 7 组无缝微材质（每组 albedo + micro_height，512×512）来源于：")
    lines.append("")
    lines.append("**%s**" % ATTRIBUTION)
    lines.append("")
    lines.append("- 数据源：EOX Sentinel-2 Cloudless 2016 WMTS 图层 s2cloudless_3857（免 API Key）")
    lines.append("- 服务地址：" + TILE_URL)
    lines.append("- 许可协议：[Creative Commons Attribution 4.0 International (CC BY 4.0)](%s)" % SOURCE_LICENSE_URL)
    lines.append("- 项目主页：https://s2maps.eu / https://cloudless.eox.at")
    lines.append("- 说明：Sentinel-2 cloudless 2016 图层在 EOX 当前 WMTS 能力文档中的标识为 s2cloudless_3857。")
    lines.append("")
    lines.append("## 修改说明（CC BY 4.0 要求注明）")
    lines.append("")
    lines.append("- 从上述 WMTS 下载 3×3 瓦片拼接后，裁切 512×512 区域；")
    lines.append("- 经半幅 offset 平移 + 非对称余弦羽化混合与对比度恢复，生成首尾零接缝、无镜像对称的可平铺纹理；")
    lines.append("- 按材质用途做亮度/饱和度/色温分级（雪与洋底为专项着色；积雪对卫星源做重度平滑并叠加各向同性周期风雪纹，避免冰川蓝冰条纹）；农田拼布取自意大利翁布里亚真实卫星小块不规则田垄，叠加轻度冷暖色斑与田块尺度微高度；")
    lines.append("- micro_height 由真实卫星影像亮度的中尺度细节派生，并叠加整数波数的各向同性周期纹理（首尾严格无缝），供 WebGL2 Height-Blend 与微法线使用。")
    lines.append("")
    lines.append("## 材质清单")
    lines.append("")
    lines.append("| 材质 ID | 说明 | 采样区域 (lon, lat) | WMTS zoom | albedo | micro_height |")
    lines.append("|---|---|---|---|---|---|")
    for m, r in zip(MATERIALS, results):
        lines.append("| %s | %s | (%.1f°, %.1f°) | %d | %s | %s |" % (
            m["id"], m["name"], m["lon"], m["lat"], m["zoom"],
            r["albedo"], r["micro_height"]))
    lines.append("")
    lines.append("## 手动素材兜底")
    lines.append("")
    lines.append("若外网下载失败，可将任意干净的真实摄影样本保存为 scripts/materials_raw/<材质ID>.png（或 .jpg/.webp），然后运行 python scripts/prepare_materials.py --from-raw 重新生成。")
    lines.append("")
    lines.append("生成脚本：scripts/prepare_materials.py；重跑命令：python scripts/prepare_materials.py（可加 --proxy http://127.0.0.1:7890）。")
    (out_dir / "SOURCES.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    ap = argparse.ArgumentParser(description="Prepare 7 seamless micro materials from EOX Sentinel-2 cloudless 2016")
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--cache", default=str(DEFAULT_CACHE))
    ap.add_argument("--proxy", default=os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "")
    ap.add_argument("--from-raw", action="store_true", help="do not download; use scripts/materials_raw or cache")
    ap.add_argument("--only", default="", help="comma separated material ids")
    args = ap.parse_args()

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_dir = Path(args.cache)
    opener = _build_opener(args.proxy.strip() or None)
    only = set(x.strip() for x in args.only.split(",") if x.strip())
    results = []
    failed = []
    for mat in MATERIALS:
        if only and mat["id"] not in only:
            results.append({"id": mat["id"], "name": mat["name"], "desc": mat["desc"],
                            "albedo": mat["id"] + "_albedo.png",
                            "micro_height": mat["id"] + "_micro_height.png",
                            "size": SIZE, "ok": False})
            continue
        print("==> %s" % mat["id"], flush=True)
        try:
            raw = load_raw(mat, opener, cache_dir, from_raw=args.from_raw)
            albedo, micro = build_material(mat, raw)
            alb_name = mat["id"] + "_albedo.png"
            mic_name = mat["id"] + "_micro_height.png"
            albedo.save(out_dir / alb_name, format="PNG", compress_level=9, optimize=True)
            micro.save(out_dir / mic_name, format="PNG", compress_level=9, optimize=True)
            arr = np.asarray(albedo, dtype=np.float32)
            results.append({
                "id": mat["id"], "name": mat["name"], "desc": mat["desc"],
                "albedo": alb_name, "micro_height": mic_name,
                "size": SIZE,
                "source": {"layer": "s2cloudless_3857", "zoom": mat["zoom"],
                           "lon": mat["lon"], "lat": mat["lat"]},
                "mean_rgb": [round(float(v), 1) for v in arr.reshape(-1, 3).mean(axis=0)],
                "ok": True,
            })
            print("    wrote %s / %s" % (alb_name, mic_name), flush=True)
        except Exception as exc:
            failed.append((mat["id"], str(exc)))
            results.append({"id": mat["id"], "name": mat["name"], "desc": mat["desc"],
                            "albedo": mat["id"] + "_albedo.png",
                            "micro_height": mat["id"] + "_micro_height.png",
                            "size": SIZE, "ok": False})
            print("    [ERROR] %s: %s" % (mat["id"], exc), flush=True)
            print("    提示：可将任意干净真实摄影样本放入 %s 后重跑 %s --from-raw" % (
                (RAW_DIR / (mat["id"] + ".png")), Path(__file__).name), flush=True)

    if failed:
        print("", flush=True)
        print("失败 %d 项：" % len(failed), flush=True)
        for mid, err in failed:
            print("  - %s: %s" % (mid, err), flush=True)
        print("请将手动样本命名为 scripts/materials_raw/<id>.png 后重新运行：python scripts/prepare_materials.py --from-raw", flush=True)
        return 1

    mats = []
    for m, r in zip(MATERIALS, results):
        if not r.get("ok"):
            continue
        item = dict(r)
        item.pop("ok", None)
        item["attribution"] = ATTRIBUTION
        item["license"] = SOURCE_LICENSE
        mats.append(item)

    # Keep material sets that this script does not own (e.g. the
    # XUZHI-ART-POLISH-001 sets written by prepare_polish_materials.py), so a
    # re-run of this script never drops them from the library.
    man_path = out_dir / "manifest.json"
    prev = {}
    if man_path.exists():
        try:
            prev = json.loads(man_path.read_text(encoding="utf-8"))
        except Exception:
            prev = {}
    mine = set(m["id"] for m in MATERIALS)
    foreign = [m for m in prev.get("materials", []) if m.get("id") not in mine]
    built = set(item["id"] for item in mats)
    stale = []
    for old in prev.get("materials", []):
        oid = old.get("id")
        if oid in mine and oid not in built:
            try:
                if ((out_dir / old["albedo"]).exists() and
                        (out_dir / old["micro_height"]).exists()):
                    stale.append(old)
            except Exception:
                pass
    mats.extend(stale)
    mats.extend(foreign)

    total = 0
    for item in mats:
        for key in ("albedo", "micro_height"):
            total += (out_dir / item[key]).stat().st_size
    manifest = {
        "schema": "geoeditor-webgl-materials-v1.0",
        "license": SOURCE_LICENSE,
        "license_url": SOURCE_LICENSE_URL,
        "attribution": ATTRIBUTION,
        "source_url": TILE_URL,
        "materials": mats,
        "total_bytes": int(total),
    }
    # carry over extra top-level keys written by other material scripts
    for k, v in prev.items():
        if k not in manifest and k != "materials":
            manifest[k] = v
    man_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    write_sources_md(out_dir, [r for r in results if r.get("ok")], manifest)
    print("完成：%d 组材质，总大小 %.2f MB -> %s" % (len(mats), total / 1048576.0, out_dir), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
