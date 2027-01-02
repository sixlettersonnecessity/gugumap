# -*- coding: utf-8 -*-
"""WebGL2 terrain data textures.

* RG8 16-bit elevation packing (R = high byte, G = low byte), B = land/lake/ocean
  mask, A = smooth coastal / river-valley greening hint (1..255 so that the PNG
  alpha channel never reaches 0 and cannot be destroyed by premultiplied decoders).
* Compact RGBA climate / slope weights: R = moisture, G = normalised temperature,
  B = macro slope / steep-rock tendency, A = forest / grass weight (also 1..255).
* All arrays are generated from the project's high-res DEM and (when available)
  the downscaled climate output; a deterministic latitude / lapse-rate fallback is
  used when the project has no climate output yet.
"""
import io
import json
import math
import time
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from . import climate as C
from .constants import WEB_DIR
from .io_utils import atomic_write_json, ensure_dir, read_json

SCHEMA = "geoeditor-webgl-textures-v1.0"
TEX_BUILD_VERSION = 4
UPSCALE_FACTOR = 4
MAX_TEX_DIM = 4096
SLOPE_GAIN = 65.0
MASK_OCEAN = 0
MASK_LAKE = 128
MASK_LAND = 255


# ---------------------------------------------------------------------------
# 16-bit RG8 height packing (pure functions, shared by API and unit tests)
# ---------------------------------------------------------------------------
def height_range(dem):
    """Return (vmin, vmax) integer-metre bounds spanning the DEM."""
    arr = np.asarray(dem, dtype=np.float64)
    finite = arr[np.isfinite(arr)]
    if finite.size == 0:
        return 0.0, 1.0
    lo = float(math.floor(float(finite.min())))
    hi = float(math.ceil(float(finite.max())))
    if hi - lo < 1.0:
        hi = lo + 1.0
    return lo, hi


def pack_height_rg8(elev, vmin, vmax, mask=None, moisture=None):
    """Pack float elevations (metres) into uint8 RGBA with 16-bit precision.

    R = high byte, G = low byte of round((elev - vmin) / (vmax - vmin) * 65535).
    B = land/lake/ocean mask (0 ocean / 128 lake / 255 land).
    A = 1 + round(moisture * 254) so alpha stays in [1, 255].
    """
    elev = np.asarray(elev, dtype=np.float64)
    if elev.ndim != 2:
        raise ValueError("elev must be a 2D array")
    span = float(vmax) - float(vmin)
    if span <= 0.0:
        span = 1.0
    q = np.rint((elev - float(vmin)) / span * 65535.0)
    q = np.clip(q, 0.0, 65535.0).astype(np.uint32)
    H, W = elev.shape
    out = np.zeros((H, W, 4), dtype=np.uint8)
    out[..., 0] = ((q >> 8) & 0xFF).astype(np.uint8)
    out[..., 1] = (q & 0xFF).astype(np.uint8)
    if mask is None:
        mask = np.where(elev > 0.0, MASK_LAND, MASK_OCEAN)
    out[..., 2] = np.clip(np.asarray(mask, dtype=np.float64), 0, 255).astype(np.uint8)
    if moisture is None:
        moisture = np.zeros_like(elev)
    m = np.nan_to_num(np.asarray(moisture, dtype=np.float64), nan=0.0)
    out[..., 3] = np.clip(1.0 + np.rint(m * 254.0), 1, 255).astype(np.uint8)
    return out


def unpack_height_rg8(rgba, vmin, vmax):
    """Return (elev_m float32, mask float [0..1], moisture_hint float [0..1])."""
    arr = np.asarray(rgba)
    if arr.ndim != 3 or arr.shape[2] < 4:
        raise ValueError("rgba must be (H, W, 4)")
    q = arr[..., 0].astype(np.uint32) * 256 + arr[..., 1].astype(np.uint32)
    span = float(vmax) - float(vmin)
    if span <= 0.0:
        span = 1.0
    elev = float(vmin) + q.astype(np.float64) / 65535.0 * span
    mask = arr[..., 2].astype(np.float64) / 255.0
    moisture = (arr[..., 3].astype(np.float64) - 1.0) / 254.0
    moisture = np.clip(moisture, 0.0, 1.0)
    return elev.astype(np.float32), mask, moisture


def encode_rgba_png(arr, compress_level=6):
    img = Image.fromarray(np.ascontiguousarray(arr, dtype=np.uint8), "RGBA")
    buf = io.BytesIO()
    img.save(buf, format="PNG", compress_level=int(compress_level))
    return buf.getvalue()


def decode_rgba_png(data):
    img = Image.open(io.BytesIO(data)).convert("RGBA")
    return np.asarray(img, dtype=np.uint8)


def roundtrip_error_rg8(elev, vmin=None, vmax=None):
    """Pack -> RGBA PNG bytes -> unpack; return (max_abs_err_m, mean_abs_err_m, rgba)."""
    elev = np.asarray(elev, dtype=np.float64)
    if vmin is None or vmax is None:
        vmin, vmax = height_range(elev)
    rgba = pack_height_rg8(elev, vmin, vmax)
    back, _, _ = unpack_height_rg8(decode_rgba_png(encode_rgba_png(rgba, 1)), vmin, vmax)
    err = np.abs(back.astype(np.float64) - elev)
    return float(err.max()), float(err.mean()), rgba


# ---------------------------------------------------------------------------
# Raster helpers (texture resolution, coast/river hints, lakes, slope)
# ---------------------------------------------------------------------------
def _smoothstep(edge0, edge1, x):
    t = np.clip((np.asarray(x, dtype=np.float64) - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _blur_wrap(arr, radius):
    """Gaussian blur with longitude wrap padding, returns float [0,1]."""
    a = np.clip(np.asarray(arr, dtype=np.float32), 0.0, 1.0)
    r = max(1, int(round(float(radius) * 2.5)))
    pad_x = min(r, max(0, a.shape[1] - 1))
    ap = np.pad(a, ((0, 0), (pad_x, pad_x)), mode="wrap")
    img = Image.fromarray(np.clip(ap * 255.0, 0, 255).astype(np.uint8), "L")
    img = img.filter(ImageFilter.GaussianBlur(radius=float(radius)))
    out = np.asarray(img, dtype=np.float32)[:, pad_x:pad_x + a.shape[1]] / 255.0
    return out


def _rasterize_lakes(project, W, H):
    mask = Image.new("L", (W, H), 0)
    draw = ImageDraw.Draw(mask)
    try:
        lakes = project.load_lakes()
    except Exception:
        lakes = {}
    for feat in lakes.get("features", []):
        geom = feat.get("geometry") or {}
        gtype = geom.get("type")
        coords = geom.get("coordinates")
        if not coords:
            continue
        rings = []
        if gtype == "Polygon":
            rings = [coords[0]]
        elif gtype == "MultiPolygon":
            rings = [poly[0] for poly in coords if poly and poly[0]]
        for ring in rings:
            pts = []
            for pt in ring:
                if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                    continue
                x = (float(pt[0]) + 180.0) / 360.0 * W
                y = (90.0 - float(pt[1])) / 180.0 * H
                pts.append((x, y))
            if len(pts) >= 3:
                draw.polygon(pts, fill=255)
    return np.asarray(mask, dtype=np.uint8) > 0


def _rasterize_rivers(project, W, H, line_px=2):
    mask = Image.new("L", (W, H), 0)
    draw = ImageDraw.Draw(mask)
    try:
        rivers = project.load_rivers()
    except Exception:
        rivers = {}
    for feat in rivers.get("features", []):
        coords = ((feat.get("geometry") or {}).get("coordinates") or [])
        if len(coords) < 2:
            continue
        prev = None
        for pt in coords:
            lon = float(pt[0]); lat = float(pt[1])
            x = (lon + 180.0) / 360.0 * W
            y = (90.0 - lat) / 180.0 * H
            if prev is not None and abs(lon - prev[0]) <= 180.0:
                draw.line([(prev[2], prev[3]), (x, y)], fill=255, width=int(line_px))
            prev = (lon, lat, x, y)
    return np.asarray(mask, dtype=np.float32) / 255.0


def _coast_river_hint(project, elev, land, W, H):
    """Smooth mock valley / coastal greening hint in [0,1] (land only)."""
    blur_r = max(2.0, min(W, H) * 0.022)
    blurred_land = _blur_wrap(land.astype(np.float32), blur_r)
    # near coast: blurred land ~0.5 -> 1; deep interior -> 0
    coast = np.clip((1.0 - blurred_land) * 2.0, 0.0, 1.0)
    rmask = _rasterize_rivers(project, W, H, line_px=max(1, int(round(min(W, H) / 512.0)) + 1))
    river = _blur_wrap(rmask, max(1.2, min(W, H) * 0.006))
    if river.max() > 1e-4:
        river = np.clip(river / max(0.18, float(np.percentile(river[river > 0], 90.0))), 0.0, 1.0)
    hint = np.clip(0.60 * coast + 0.95 * river, 0.0, 1.0) * land.astype(np.float32)
    return np.clip(hint, 0.0, 1.0).astype(np.float32)


def slope_weight(elev, gain=SLOPE_GAIN):
    """Macro slope / steep-rock tendency in [0,1] from DEM gradients."""
    e = np.asarray(elev, dtype=np.float64)
    H, W = e.shape
    gy, gx = np.gradient(e)
    lat = 90.0 - (np.arange(H, dtype=np.float64) + 0.5) / float(H) * 180.0
    dx_m = (360.0 / float(W)) * 111320.0 * np.maximum(0.15, np.cos(np.radians(lat)))[:, None]
    dy_m = (180.0 / float(H)) * 111320.0
    # wrap-aware longitude gradient at the seam
    if W > 2:
        gx[:, 0] = (e[:, 1] - e[:, -1]) * 0.5
        gx[:, -1] = (e[:, 0] - e[:, -2]) * 0.5
    slope = np.sqrt((gx / dx_m) ** 2 + (gy / dy_m) ** 2)
    return np.clip(slope * float(gain), 0.0, 1.0).astype(np.float32)


def _catmull_rom_weights(t):
    t = np.asarray(t, dtype=np.float64)
    t2 = t * t
    t3 = t2 * t
    return (
        -0.5 * t3 + t2 - 0.5 * t,
        1.5 * t3 - 2.5 * t2 + 1.0,
        -1.5 * t3 + 2.0 * t2 + 0.5 * t,
        0.5 * t3 - 0.5 * t2,
    )


def _resize_axis_bicubic(arr, new_len, axis, wrap):
    in_len = arr.shape[axis]
    if in_len == new_len:
        return arr
    coord = (np.arange(new_len, dtype=np.float64) + 0.5) * (float(in_len) / float(new_len)) - 0.5
    i0 = np.floor(coord).astype(np.int64)
    t = coord - i0
    w = _catmull_rom_weights(t)
    acc = np.zeros(arr.shape[:axis] + (new_len,) + arr.shape[axis + 1:], dtype=np.float64)
    for k in range(4):
        idx = i0 + (k - 1)
        if wrap:
            idx = np.mod(idx, in_len)
        else:
            idx = np.clip(idx, 0, in_len - 1)
        sl = np.take(arr, idx, axis=axis)
        shape = [1] * acc.ndim
        shape[axis] = new_len
        acc += sl * w[k].reshape(shape)
    return acc


def _bicubic_upsample(arr, out_w, out_h):
    """Periodic-in-x / clamped-in-y Catmull-Rom upsample of a float 2D field."""
    a = np.asarray(arr, dtype=np.float64)
    if a.ndim != 2:
        raise ValueError("bicubic upsample expects a 2D array")
    x = _resize_axis_bicubic(a, int(out_w), axis=1, wrap=True)
    y = _resize_axis_bicubic(x, int(out_h), axis=0, wrap=False)
    return y


def _downsample(arr, out_w, out_h, is_mask=False):
    from .project import area_downsample_2d
    if arr.shape[1] == out_w and arr.shape[0] == out_h:
        return np.asarray(arr, dtype=np.float32)
    out = area_downsample_2d(np.asarray(arr, dtype=np.float64), out_w, out_h)
    if is_mask:
        return np.clip(out, 0.0, 1.0).astype(np.float32)
    return out.astype(np.float32)


def _resample(arr, out_w, out_h, is_mask=False):
    """Smooth bicubic when enlarging, area downsample when shrinking."""
    a = np.asarray(arr, dtype=np.float64)
    in_h, in_w = a.shape[:2]
    if in_h == out_h and in_w == out_w:
        return a.astype(np.float32)
    if out_w >= in_w and out_h >= in_h:
        out = _bicubic_upsample(a, out_w, out_h)
    else:
        from .project import area_downsample_2d
        out = area_downsample_2d(a, out_w, out_h)
    if is_mask:
        return np.clip(out, 0.0, 1.0).astype(np.float32)
    return out.astype(np.float32)


# ---------------------------------------------------------------------------
# Climate / slope weights
# ---------------------------------------------------------------------------
def _latitudinal_precip(lat_deg):
    a = np.abs(np.asarray(lat_deg, dtype=np.float64))
    base = 0.38
    base += 0.32 * np.exp(-(a / 11.0) ** 2)                    # ITCZ
    base -= 0.22 * np.exp(-((a - 26.0) / 9.0) ** 2)            # subtropics dry
    base += 0.20 * np.exp(-((a - 50.0) / 12.0) ** 2)           # storm tracks
    base -= 0.08 * np.exp(-((a - 76.0) / 10.0) ** 2)           # polar dry
    return np.clip(base, 0.04, 0.95)


def _climate_fields(project, elev, land, hint, W, H, tex_native):
    """Return (moisture, temp_c, slope, forest, used_real_climate)."""
    slope = slope_weight(elev)
    lat = 90.0 - (np.arange(H, dtype=np.float64) + 0.5) / float(H) * 180.0
    lat2d = lat[:, None] * np.ones((1, W), dtype=np.float64)
    temp_fallback = 28.0 - 0.52 * np.abs(lat2d) - 0.0065 * np.maximum(elev, 0.0)
    # small deterministic low-frequency variation for rain-shadow-like patches
    yy = (np.arange(H, dtype=np.float64) + 0.5) / float(H) * 180.0 - 90.0
    xx = (np.arange(W, dtype=np.float64) + 0.5) / float(W) * 360.0 - 180.0
    lon2d = xx[None, :]
    var = (0.10 * np.sin(np.radians(lon2d * 2.0) + lat2d * 0.045) +
           0.07 * np.cos(np.radians(lon2d * 3.0 + 55.0)) * np.cos(np.radians(lat2d * 2.2)))
    precip_fallback = np.clip(_latitudinal_precip(lat2d) + 0.18 * hint + var, 0.03, 0.97)
    used_real = False
    if project.has_climate_output():
        try:
            d = C.derive_climate(project)
            mat = np.asarray(d["mat"], dtype=np.float64)              # annual mean surface T (C)
            prcp = np.asarray(d["map"], dtype=np.float64)             # annual precip (mm)
            sst = np.asarray(d.get("sst_mean"), dtype=np.float64) if d.get("sst_mean") is not None else None
            if mat.shape != (H, W) or prcp.shape != (H, W):
                mat = _resample(mat.astype(np.float32), W, H)
                prcp = _resample(prcp.astype(np.float32), W, H)
            if sst is not None and sst.shape != (H, W):
                sst = _resample(sst.astype(np.float32), W, H)
            temp_c = np.where(np.isfinite(mat), mat, temp_fallback)
            precip_mm = np.where(np.isfinite(prcp), np.maximum(prcp, 0.0), 0.0)
            if sst is not None and sst.shape == temp_c.shape:
                ocean_mask = ~land
                sst_f = np.where(np.isfinite(sst), sst, temp_c)
                temp_c = np.where(ocean_mask, sst_f, temp_c)
            # moisture = precip / (precip + potential ET)
            tpos = np.maximum(temp_c, 0.0)
            pet = 260.0 + 38.0 * tpos + 0.08 * tpos * tpos
            moisture = precip_mm / np.maximum(1.0, precip_mm + pet)
            # wet places still follow climate bands when precip is missing
            moisture = np.where(precip_mm > 0.5, moisture, precip_fallback)
            used_real = True
        except Exception:
            used_real = False
            temp_c = temp_fallback
            precip_mm = None
            tpos = np.maximum(temp_fallback, 0.0)
            pet = 260.0 + 38.0 * tpos + 0.08 * tpos * tpos
            moisture = precip_fallback
    else:
        temp_c = temp_fallback
        tpos = np.maximum(temp_fallback, 0.0)
        pet = 260.0 + 38.0 * tpos + 0.08 * tpos * tpos
        moisture = precip_fallback
    moisture = np.clip(np.nan_to_num(moisture, nan=0.3), 0.0, 1.0)
    temp_c = np.nan_to_num(temp_c, nan=0.0)
    temp_n = np.clip((temp_c + 40.0) / 75.0, 0.0, 1.0)
    forest = (_smoothstep(0.28, 0.62, moisture) * _smoothstep(-10.0, 6.0, temp_c) *
              (1.0 - 0.75 * _smoothstep(0.25, 0.85, slope)))
    forest = np.clip(np.nan_to_num(forest, nan=0.0), 0.0, 1.0)
    # ocean keeps temperature/moisture for shelf shading; forest weight = 0
    forest = np.where(land, forest, 0.0)
    return (moisture.astype(np.float32), temp_c.astype(np.float32),
            slope.astype(np.float32), forest.astype(np.float32), used_real)


def pack_weights_rgba(moisture, temp_c, slope, forest):
    H, W = np.asarray(moisture).shape
    out = np.zeros((H, W, 4), dtype=np.uint8)
    out[..., 0] = np.clip(np.rint(np.nan_to_num(moisture) * 255.0), 0, 255).astype(np.uint8)
    temp_n = np.clip((np.nan_to_num(temp_c) + 40.0) / 75.0, 0.0, 1.0)
    out[..., 1] = np.clip(np.rint(temp_n * 255.0), 0, 255).astype(np.uint8)
    out[..., 2] = np.clip(np.rint(np.nan_to_num(slope) * 255.0), 0, 255).astype(np.uint8)
    out[..., 3] = np.clip(1.0 + np.rint(np.nan_to_num(forest) * 254.0), 1, 255).astype(np.uint8)
    return out


# ---------------------------------------------------------------------------
# Optional human land-use layer: farmland patchwork + towns (independent mask)
# ---------------------------------------------------------------------------
TOWN_NAME_POOL = [
    "石桥堡", "麦陇集", "岚溪镇", "青瓦村", "柳渡口", "陶窑镇", "桑梓里", "杏坛集",
    "白麓镇", "枫桥驿", "禾丰集", "松门堡", "稻香镇", "云溪村", "砖井铺", "竹坪集",
    "石门驿", "桃坞镇", "芦荡村", "磨坊集", "谷口铺", "栗园镇", "荷塘村", "驿道镇",
]


def pack_human_mask_rgba(farm, town):
    """Pack human mask: R = farmland 0..1, G = town/built-up 0..1, B = 0, A = 255."""
    farm = np.clip(np.nan_to_num(np.asarray(farm, dtype=np.float64), nan=0.0), 0.0, 1.0)
    town = np.clip(np.nan_to_num(np.asarray(town, dtype=np.float64), nan=0.0), 0.0, 1.0)
    H, W = farm.shape
    out = np.zeros((H, W, 4), dtype=np.uint8)
    out[..., 0] = np.clip(np.rint(farm * 255.0), 0, 255).astype(np.uint8)
    out[..., 1] = np.clip(np.rint(town * 255.0), 0, 255).astype(np.uint8)
    out[..., 3] = 255
    return out


def _box_blur3(arr, passes=1):
    a = np.asarray(arr, dtype=np.float32)
    for _ in range(passes):
        a = (a + np.roll(a, 1, 0) + np.roll(a, -1, 0) + np.roll(a, 1, 1) + np.roll(a, -1, 1)) / 5.0
    return a


def _river_proximity_field(project, W, H):
    rmask = _rasterize_rivers(project, W, H, line_px=max(1, int(round(min(W, H) / 512.0))))
    rfield = _blur_wrap(rmask, max(2.0, min(W, H) * 0.011))
    if rfield.max() > 1e-4:
        pos = rfield[rfield > 0]
        p = float(np.percentile(pos, 92.0))
        rfield = np.clip(rfield / max(0.08, p), 0.0, 1.0)
    return np.clip(rfield, 0.0, 1.0).astype(np.float32)


def _ang_dist_deg(lon1, lat1, lon2, lat2):
    """Approximate great-circle-ish separation in degrees (cos-lat scaled lon)."""
    dlon = abs(lon2 - lon1)
    if dlon > 180.0:
        dlon = 360.0 - dlon
    dx = dlon * max(0.15, math.cos(math.radians((lat1 + lat2) * 0.5)))
    dy = lat2 - lat1
    return math.sqrt(dx * dx + dy * dy)


def _extract_town_peaks(town_suit, landm, W, H, max_towns=22, min_sep_deg=2.2):
    """Pick well-separated settlement nodes from the town suitability field."""
    src = np.clip(np.nan_to_num(town_suit * landm, nan=0.0), 0.0, 1.0)
    cw = 256
    ch = max(2, int(round(cw * float(H) / float(W))))
    small = Image.fromarray((src * 255.0).astype(np.uint8), "L").resize(
        (cw, ch), Image.Resampling.BOX)
    g = np.asarray(small, dtype=np.float32) / 255.0
    g = (g + np.roll(g, 1, 0) + np.roll(g, -1, 0) + np.roll(g, 1, 1) + np.roll(g, -1, 1)) / 5.0
    vals = g[g > 0.02]
    if vals.size < 8:
        return []
    thr = float(np.quantile(vals, 0.95))
    vmax = float(g.max())
    order = np.argsort(g.ravel())[::-1]
    deg_lon = 360.0 / float(cw)
    deg_lat = 180.0 / float(ch)
    peaks = []
    for idx in order:
        y, x = divmod(int(idx), cw)
        v = float(g[y, x])
        if v < thr:
            break
        lon = (x + 0.5) * deg_lon - 180.0
        lat = 90.0 - (y + 0.5) * deg_lat
        if any(_ang_dist_deg(lon, lat, p["lon"], p["lat"]) < min_sep_deg for p in peaks):
            continue
        strength = float(np.clip((v - thr) / max(1e-6, vmax - thr), 0.0, 1.0))
        peaks.append({
            "lon": float(lon),
            "lat": float(lat),
            "suit": round(v, 4),
            "strength": round(0.55 + 0.45 * strength, 3),
            "radius_cells": round(1.05 + 4.9 * (strength ** 0.75), 3),
        })
        if len(peaks) >= max_towns:
            break
    return peaks


def human_landuse_fields(project, elev, land, moisture, temp_c, slope, forest, hint, W, H, sea, seed=0):
    """Return (farm [0..1], town [0..1], peaks) suitability masks at texture resolution.

    Farms and towns only appear on flat, warm, moderately humid lowland floodplains
    near rivers; high mountains / snow / steep slopes are hard-guarded to zero.
    """
    lat = 90.0 - (np.arange(H, dtype=np.float64) + 0.5) / float(H) * 180.0
    lon = (np.arange(W, dtype=np.float64) + 0.5) / float(W) * 360.0 - 180.0
    lon2d = np.broadcast_to(lon[None, :], (H, W))
    lat2d = np.broadcast_to(lat[:, None], (H, W))
    e = np.asarray(elev, dtype=np.float64)
    landb = np.asarray(land, dtype=bool)
    flat = 1.0 - _smoothstep(0.35, 0.78, slope)
    lowland = _smoothstep(sea + 2.0, sea + 28.0, e) * (1.0 - _smoothstep(sea + 1450.0, sea + 1950.0, e))
    warm = _smoothstep(-2.0, 7.0, temp_c)
    moist = _smoothstep(0.10, 0.34, moisture) * (1.0 - 0.55 * _smoothstep(0.80, 0.96, moisture))
    river = _river_proximity_field(project, W, H)
    u = np.radians(lon2d)
    v = np.radians(lat2d)
    ph = float(seed) * 0.713
    patch = 0.5 + 0.5 * (0.42 * np.sin(u * 13.0 + ph) * np.cos(v * 17.0 - ph * 0.6) +
                         0.34 * np.sin(u * 29.0 + v * 23.0 + ph * 1.7) +
                         0.24 * np.cos(u * 41.0 - v * 31.0 + ph * 2.3))
    patch = np.clip(patch, 0.0, 1.0)
    cluster = _smoothstep(0.36, 0.68, patch)
    suit = flat * lowland * warm * moist * (0.28 + 0.72 * river) * (0.52 + 0.48 * cluster) * landb
    suit = np.nan_to_num(suit, nan=0.0)
    landm = landb & (lowland > 0.05) & (warm > 0.02) & (e > sea + 4.0)
    farm = np.zeros((H, W), dtype=np.float32)
    town = np.zeros((H, W), dtype=np.float32)
    peaks = []
    if np.any(landm):
        vals = suit[landm]
        qf = float(np.quantile(vals, 0.865))
        farm = _smoothstep(qf * 0.93, qf * 1.10 + 1e-6, suit) * landm
        river_focus = _smoothstep(0.38, 0.88, river)
        town_suit = suit * (0.30 + 0.70 * river_focus) * (0.65 + 0.35 * cluster)
        # hard guard: never on high mountains or steep cliffs (and thus never on snow peaks)
        guard = ((1.0 - _smoothstep(sea + 1500.0, sea + 2000.0, e)) *
                 (1.0 - _smoothstep(0.55, 0.85, slope)) * landb)
        farm = _box_blur3(farm, 1)
        farm = np.clip(farm * guard, 0.0, 1.0).astype(np.float32)
        # settlement nodes: separated peaks, with a soft local built-up footprint per node
        raw_peaks = _extract_town_peaks(town_suit, landm, W, H)
        sx = float(W) / max(1.0, float(project.width))
        sy = float(H) / max(1.0, float(project.height))
        for pk in raw_peaks:
            cx = (pk["lon"] + 180.0) / 360.0 * float(W)
            cy = (90.0 - pk["lat"]) / 180.0 * float(H)
            ix = int(min(W - 1, max(0, cx)))
            iy = int(min(H - 1, max(0, cy)))
            if guard[iy, ix] <= 0.35:
                continue
            peaks.append(pk)
            rx = max(1.5, pk["radius_cells"] * sx * 1.08)
            ry = max(1.5, pk["radius_cells"] * sy * 1.08)
            x0 = int(math.floor(cx - rx))
            x1 = int(math.ceil(cx + rx)) + 1
            y0 = max(0, int(math.floor(cy - ry)))
            y1 = min(H, int(math.ceil(cy + ry)) + 1)
            if y1 <= y0:
                continue
            xs = np.arange(x0, x1)
            ys = np.arange(y0, y1)
            rho = np.sqrt(((ys[:, None] + 0.5 - cy) / ry) ** 2 + ((xs[None, :] + 0.5 - cx) / rx) ** 2)
            blob = pk["strength"] * (1.0 - _smoothstep(0.30, 1.0, rho))
            xi = np.mod(xs, W)
            sub = town[np.ix_(ys, xi)]
            town[np.ix_(ys, xi)] = np.maximum(sub, blob.astype(np.float32))
        town = np.clip(town * guard, 0.0, 1.0).astype(np.float32)
    return farm, town, peaks


def _haversine_km(lon1, lat1, lon2, lat2):
    r1 = math.radians(lat1); r2 = math.radians(lat2)
    dlat = r2 - r1
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat * 0.5) ** 2 + math.cos(r1) * math.cos(r2) * math.sin(dlon * 0.5) ** 2
    return 6371.0 * 2.0 * math.asin(min(1.0, math.sqrt(max(0.0, a))))


def _line_land_ok(dem, sea, lon1, lat1, lon2, lat2, min_frac=0.72, n=21):
    H, W = dem.shape
    ok = 0
    for i in range(n):
        t = float(i) / float(n - 1)
        lon = lon1 + (lon2 - lon1) * t
        lat = lat1 + (lat2 - lat1) * t
        x = int((lon + 180.0) / 360.0 * W)
        y = int((90.0 - lat) / 180.0 * H)
        if 0 <= x < W and 0 <= y < H and float(dem[y, x]) > sea:
            ok += 1
    return ok >= min_frac * n


def _town_vectors(project, town, W, H, sea, seed, peaks=None, max_towns=22):
    """Extract settlement vectors + land-constrained dirt roads from selected peaks."""
    towns = []
    if peaks:
        for idx, pk in enumerate(peaks[:max_towns]):
            name = TOWN_NAME_POOL[(idx + int(seed) * 5) % len(TOWN_NAME_POOL)]
            if any(t["name"] == name for t in towns):
                name = name + "·" + str(idx + 1)
            r = float(pk["radius_cells"])
            towns.append({
                "id": "town_%02d" % (idx + 1), "name": name,
                "lon": round(float(pk["lon"]), 3), "lat": round(float(pk["lat"]), 3),
                "radius_cells": round(r, 3),
                "area_cells": round(math.pi * r * r * 0.8, 3),
            })
    else:
        # fallback: blob components of the town mask
        cw = 384
        ch = max(2, int(round(cw * float(H) / float(W))))
        small = Image.fromarray(np.clip(town * 255.0, 0, 255).astype(np.uint8), "L").resize(
            (cw, ch), Image.Resampling.BOX)
        grid = np.asarray(small, dtype=np.float32) / 255.0
        binary = grid > 0.14
        visited = np.zeros(binary.shape, dtype=bool)
        comps = []
        for y in range(ch):
            for x in range(cw):
                if not binary[y, x] or visited[y, x]:
                    continue
                q = deque([(y, x)])
                visited[y, x] = True
                pts = []
                while q:
                    cy, cx = q.popleft()
                    pts.append((cy, cx))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny = cy + dy; nx = cx + dx
                        if 0 <= ny < ch and 0 <= nx < cw and binary[ny, nx] and not visited[ny, nx]:
                            visited[ny, nx] = True
                            q.append((ny, nx))
                if len(pts) >= 3:
                    ys = [p[0] for p in pts]; xs = [p[1] for p in pts]
                    comps.append({"area": len(pts), "x0": min(xs), "x1": max(xs), "y0": min(ys), "y1": max(ys)})
        comps.sort(key=lambda c: -c["area"])
        W0 = int(project.width); H0 = int(project.height)
        sx = float(W) / float(W0); sy = float(H) / float(H0)
        for comp in comps:
            if len(towns) >= max_towns:
                break
            x0 = max(0, int(math.floor(comp["x0"] * W / cw)) - 2)
            x1 = min(W, int(math.ceil((comp["x1"] + 1) * W / cw)) + 2)
            y0 = max(0, int(math.floor(comp["y0"] * H / ch)) - 2)
            y1 = min(H, int(math.ceil((comp["y1"] + 1) * H / ch)) + 2)
            sub = town[y0:y1, x0:x1].astype(np.float64)
            total = float(sub.sum())
            if total < 1.0:
                continue
            gy, gx = np.mgrid[y0:y1, x0:x1]
            cx = float((gx * sub).sum() / total)
            cy = float((gy * sub).sum() / total)
            lon = (cx + 0.5) / float(W) * 360.0 - 180.0
            lat = 90.0 - (cy + 0.5) / float(H) * 180.0
            area_cells = total / max(1e-6, sx * sy)
            radius_cells = math.sqrt(max(area_cells, 0.25) / math.pi)
            idx = len(towns)
            name = TOWN_NAME_POOL[(idx + int(seed) * 5) % len(TOWN_NAME_POOL)]
            if any(t["name"] == name for t in towns):
                name = name + "·" + str(idx + 1)
            towns.append({
                "id": "town_%02d" % (idx + 1), "name": name,
                "lon": round(lon, 3), "lat": round(lat, 3),
                "radius_cells": round(max(0.42, radius_cells), 3),
                "area_cells": round(area_cells, 3),
            })
    # roads: land-connected MST + extra local links for a pre-modern road web
    roads = []
    if len(towns) >= 2:
        dem = np.asarray(project.dem, dtype=np.float32)
        n = len(towns)
        dist = [[_haversine_km(towns[i]["lon"], towns[i]["lat"], towns[j]["lon"], towns[j]["lat"])
                 for j in range(n)] for i in range(n)]
        land_cache = {}

        def link_ok(i, j):
            key = (i, j) if i < j else (j, i)
            v = land_cache.get(key)
            if v is None:
                a = towns[key[0]]; b = towns[key[1]]
                v = bool(_line_land_ok(dem, sea, a["lon"], a["lat"], b["lon"], b["lat"]))
                land_cache[key] = v
            return v

        cand = []
        for i in range(n):
            for j in range(i + 1, n):
                if dist[i][j] <= 650.0 and link_ok(i, j):
                    cand.append((dist[i][j], i, j))
        cand.sort()
        parent = list(range(n))

        def find(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        edges = []
        for _, i, j in cand:
            ri, rj = find(i), find(j)
            if ri != rj:
                parent[ri] = rj
                edges.append((i, j))
        seen = set((min(a, b), max(a, b)) for a, b in edges)
        for i in range(n):
            order = sorted([j for j in range(n) if j != i], key=lambda j: dist[i][j])
            for j in order[:2]:
                key = (min(i, j), max(i, j))
                if key in seen or dist[i][j] > 420.0 or not link_ok(key[0], key[1]):
                    continue
                seen.add(key)
                edges.append((i, j))
                if len(edges) >= n + 12:
                    break
            if len(edges) >= n + 12:
                break
        for k, (i, j) in enumerate(edges):
            a = towns[i]; b = towns[j]
            span = dist[i][j]
            # gently curved dirt road polyline in lon/lat
            span_deg = max(0.2, math.hypot(b["lon"] - a["lon"], b["lat"] - a["lat"]))
            nx = -(b["lat"] - a["lat"]) / span_deg
            ny = (b["lon"] - a["lon"]) / span_deg
            bend = math.sin((k + 1) * 1.7 + float(seed) * 0.9) * min(0.45, span * 0.0016)
            wig = 0.07
            coords = []
            for s in range(7):
                t = s / 6.0
                off = bend * math.sin(math.pi * t) + wig * math.sin(math.pi * 2.0 * t + k * 1.3) * min(1.0, span * 0.01)
                lon = a["lon"] + (b["lon"] - a["lon"]) * t + nx * off
                lat = a["lat"] + (b["lat"] - a["lat"]) * t + ny * off
                lat = max(-89.5, min(89.5, lat))
                lon = ((lon + 180.0) % 360.0) - 180.0
                coords.append([round(lon, 3), round(lat, 3)])
            roads.append({"a": a["id"], "b": b["id"], "coords": coords})
    return {"towns": towns, "roads": roads}


def _write_human_assets(cdir, project, elev, land, moisture, temp_c, slope, forest, hint, W, H, sea, seed=0):
    farm, town, peaks = human_landuse_fields(
        project, elev, land, moisture, temp_c, slope, forest, hint, W, H, sea, seed=seed)
    rgba = pack_human_mask_rgba(farm, town)
    png = encode_rgba_png(rgba, compress_level=9)
    (cdir / "human_landuse.png").write_bytes(png)
    vectors = _town_vectors(project, town, W, H, sea, seed, peaks=peaks)
    W0 = int(project.width); H0 = int(project.height)
    elev_n = _resample(elev, W0, H0) if (W0 != W or H0 != H) else np.asarray(elev, dtype=np.float32)
    farm_n = _resample(farm, W0, H0) if (W0 != W or H0 != H) else farm
    town_n = _resample(town, W0, H0) if (W0 != W or H0 != H) else town
    slope_n = _resample(slope, W0, H0) if (W0 != W or H0 != H) else np.asarray(slope, dtype=np.float32)
    land_n = elev_n > sea
    # re-apply the hard suitability guard at native resolution so bicubic downsampling
    # ringing can never leak a farm/town pixel onto high snow peaks or steep cliffs
    guard_n = ((1.0 - _smoothstep(sea + 1500.0, sea + 2000.0, elev_n)) *
               (1.0 - _smoothstep(0.55, 0.85, slope_n)) * land_n)
    farm_n = np.clip(np.asarray(farm_n, dtype=np.float32) * guard_n, 0.0, 1.0)
    town_n = np.clip(np.asarray(town_n, dtype=np.float32) * guard_n, 0.0, 1.0)
    human_n = (farm_n > 0.02) | (town_n > 0.02)
    high_n = elev_n > sea + 2000.0
    steep_n = slope_n > 0.85
    stats = {
        "seed": int(seed),
        "farm_fraction": round(float(farm.mean()), 5),
        "town_fraction": round(float(town.mean()), 5),
        "farm_fraction_of_land": round(float(farm_n[land_n].mean()), 5) if np.any(land_n) else 0.0,
        "town_fraction_of_land": round(float(town_n[land_n].mean()), 5) if np.any(land_n) else 0.0,
        "high_altitude_farm_pixels": int((farm_n[high_n] > 0.02).sum()),
        "high_altitude_town_pixels": int((town_n[high_n] > 0.02).sum()),
        "high_altitude_human_pixels": int(human_n[high_n].sum()),
        "steep_human_pixels": int(human_n[steep_n].sum()),
        "towns": len(vectors["towns"]),
        "roads": len(vectors["roads"]),
    }
    return png, vectors, stats


# ---------------------------------------------------------------------------
# Cache / build
# ---------------------------------------------------------------------------
def cache_dir(project):
    return ensure_dir(project.path / "cache" / "webgl")


def cache_key(project):
    st = project.state or {}
    def mtime(name):
        try:
            return int((project.path / name).stat().st_mtime_ns)
        except OSError:
            return 0
    return [
        int(TEX_BUILD_VERSION),
        int(project.width), int(project.height),
        int(st.get("terrain_version", 0)),
        int(st.get("climate_version", 0)),
        int(st.get("river_version", 0)),
        bool(st.get("climate_stale", False)),
        bool(project.has_climate_output()),
        mtime("rivers.geojson"),
        mtime("climate_overrides.json"),
    ]


def build_project_textures(project, force=False):
    """Build (or reuse cached) RG8 height + RGBA weight textures for a project."""
    cdir = cache_dir(project)
    meta_path = cdir / "meta.json"
    h_path = cdir / "height_rg8.png"
    w_path = cdir / "climate_weights.png"
    human_path = cdir / "human_landuse.png"
    key = cache_key(project)
    meta = read_json(meta_path, None)
    if (not force and meta and meta.get("key") == key and meta.get("human_stats") is not None and
            h_path.exists() and w_path.exists() and human_path.exists()):
        meta["height_path"] = str(h_path)
        meta["weights_path"] = str(w_path)
        meta["human_path"] = str(human_path)
        return meta

    W0, H0 = int(project.width), int(project.height)
    max_dim = max(W0, H0)
    if max_dim > MAX_TEX_DIM:
        scale = float(MAX_TEX_DIM) / float(max_dim)
    else:
        scale = min(float(UPSCALE_FACTOR), float(MAX_TEX_DIM) / float(max_dim))
    W = max(2, int(round(W0 * scale)))
    H = max(2, int(round(H0 * scale)))
    tex_native = (W == W0 and H == H0)
    dem0 = np.asarray(project.dem, dtype=np.float32)
    vmin, vmax = height_range(dem0)
    if tex_native:
        elev = dem0.astype(np.float64)
    else:
        elev = _resample(dem0, W, H).astype(np.float64)
        # clamp bicubic overshoot to the native DEM bounds so the RG8 range stays exact
        elev = np.clip(elev, vmin, vmax)
    sea = float(project.sea_level_m)
    land = elev > sea
    lakes = _rasterize_lakes(project, W, H) & land
    mask = np.where(land, MASK_LAND, MASK_OCEAN).astype(np.uint8)
    mask[lakes] = MASK_LAKE
    hint = _coast_river_hint(project, elev, land, W, H)
    height_rgba = pack_height_rg8(elev, vmin, vmax, mask=mask, moisture=hint)
    height_png = encode_rgba_png(height_rgba, compress_level=6)
    moisture, temp_c, slope, forest, used_real = _climate_fields(
        project, elev, land, hint, W, H, tex_native)
    weights_rgba = pack_weights_rgba(moisture, temp_c, slope, forest)
    weights_png = encode_rgba_png(weights_rgba, compress_level=6)
    human_png, human_vectors, human_stats = _write_human_assets(
        cdir, project, elev, land, moisture, temp_c, slope, forest, hint, W, H, sea, seed=0)

    # verify roundtrip precision on the exact encoded texture
    back, back_mask, back_hint = unpack_height_rg8(
        decode_rgba_png(height_png), vmin, vmax)
    err = np.abs(back.astype(np.float64) - elev)
    max_err = float(err.max()) if err.size else 0.0
    mean_err = float(err.mean()) if err.size else 0.0
    step = (float(vmax) - float(vmin)) / 65535.0

    h_path.write_bytes(height_png)
    w_path.write_bytes(weights_png)
    meta = {
        "schema": SCHEMA,
        "build_version": TEX_BUILD_VERSION,
        "key": key,
        "width": W0, "height": H0,
        "tex_width": W, "tex_height": H,
        "height_min_m": float(vmin),
        "height_max_m": float(vmax),
        "height_step_m": float(step),
        "max_roundtrip_error_m": max_err,
        "mean_roundtrip_error_m": mean_err,
        "sea_level_m": sea,
        "has_climate": bool(project.has_climate_output()),
        "climate_fallback": not bool(used_real),
        "land_fraction": float(land.mean()),
        "height_bytes": len(height_png),
        "weights_bytes": len(weights_png),
        "human_seed": 0,
        "human_stamp": int(time.time() * 1000),
        "human_bytes": len(human_png),
        "human_stats": human_stats,
        "human_vectors": human_vectors,
    }
    atomic_write_json(meta_path, meta)
    meta["height_path"] = str(h_path)
    meta["weights_path"] = str(w_path)
    meta["human_path"] = str(human_path)
    return meta


def rebuild_human(project, seed=0):
    """Recompute only the human land-use mask + town/road vectors from cached fields."""
    meta = build_project_textures(project)
    cdir = cache_dir(project)
    meta_path = cdir / "meta.json"
    W, H = int(meta["tex_width"]), int(meta["tex_height"])
    hrgba = decode_rgba_png(Path(meta["height_path"]).read_bytes())
    elev, mask, hint = unpack_height_rg8(hrgba, meta["height_min_m"], meta["height_max_m"])
    wrgba = decode_rgba_png(Path(meta["weights_path"]).read_bytes())
    moisture = wrgba[..., 0].astype(np.float32) / 255.0
    temp_c = wrgba[..., 1].astype(np.float32) / 255.0 * 75.0 - 40.0
    slope = wrgba[..., 2].astype(np.float32) / 255.0
    forest = np.clip((wrgba[..., 3].astype(np.float32) - 1.0) / 254.0, 0.0, 1.0)
    sea = float(meta["sea_level_m"])
    land = elev > sea
    png, vectors, stats = _write_human_assets(
        cdir, project, elev, land, moisture, temp_c, slope, forest, hint, W, H, sea, seed=int(seed))
    saved = read_json(meta_path, {}) or dict(meta)
    saved.pop("height_path", None)
    saved.pop("weights_path", None)
    saved.pop("human_path", None)
    saved.update({
        "human_seed": int(seed),
        "human_stamp": int(time.time() * 1000),
        "human_bytes": len(png),
        "human_stats": stats,
        "human_vectors": vectors,
    })
    atomic_write_json(meta_path, saved)
    saved["height_path"] = str(cdir / "height_rg8.png")
    saved["weights_path"] = str(cdir / "climate_weights.png")
    saved["human_path"] = str(cdir / "human_landuse.png")
    return saved


HD_HEIGHT_PNG = "height_hd.png"
HD_HEIGHT_META = "height_hd.meta.json"


def _hd_level_entry(cdir, raw):
    if not isinstance(raw, dict):
        return None
    fn = str(raw.get("file") or HD_HEIGHT_PNG)
    if "/" in fn or "\\" in fn or not fn.endswith(".png"):
        return None
    png = cdir / fn
    if not png.exists():
        return None
    try:
        tw = int(raw.get("tex_width") or 0)
        th = int(raw.get("tex_height") or 0)
        if tw < 2 or th < 2:
            return None
        lo = float(raw.get("height_min_m"))
        hi = float(raw.get("height_max_m"))
        if not (hi > lo):
            return None
        stat = png.stat()
    except (OSError, TypeError, ValueError):
        return None
    item = dict(raw)
    item["id"] = str(raw.get("id") or ("%dx%d" % (tw, th)))
    item["file"] = fn
    item["tex_width"] = tw
    item["tex_height"] = th
    item["height_min_m"] = lo
    item["height_max_m"] = hi
    item["height_step_m"] = float(raw.get("height_step_m") or ((hi - lo) / 65535.0))
    item["path"] = str(png)
    item["mtime_ns"] = int(stat.st_mtime_ns)
    item["bytes"] = int(stat.st_size)
    return item


def height_hd_info(project):
    """Return metadata for the optional high-resolution (4K/8K/16K) height skin, or None.

    The HD height PNGs (RG8 packed, same format as height_rg8.png) are produced by
    scripts/import_gross_world.py from the full 16K DEM under cache/webgl/.  The
    largest level that fits gl.MAX_TEXTURE_SIZE is chosen by the browser; smaller
    levels act as automatic fallbacks.
    """
    cdir = project.path / "cache" / "webgl"
    meta_path = cdir / HD_HEIGHT_META
    if not meta_path.exists():
        return None
    meta = read_json(meta_path, None)
    if not isinstance(meta, dict):
        return None
    raw_levels = meta.get("levels")
    if not raw_levels:
        raw_levels = [meta]
    levels = []
    seen = set()
    for raw in raw_levels:
        item = _hd_level_entry(cdir, raw)
        if not item or item["id"] in seen:
            continue
        seen.add(item["id"])
        levels.append(item)
    if not levels:
        return None
    levels.sort(key=lambda it: (-int(it["tex_width"]), -int(it["tex_height"])))
    out = dict(levels[0])
    out["levels"] = levels
    return out


def materials_dir():
    return Path(WEB_DIR) / "assets" / "materials"


def load_materials_manifest():
    p = materials_dir() / "manifest.json"
    obj = read_json(p, None)
    if not obj or not obj.get("materials"):
        return None
    return obj
