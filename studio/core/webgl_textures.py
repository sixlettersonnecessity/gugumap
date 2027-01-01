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
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from . import climate as C
from .constants import WEB_DIR
from .io_utils import atomic_write_json, ensure_dir, read_json

SCHEMA = "geoeditor-webgl-textures-v1.0"
TEX_BUILD_VERSION = 3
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
    key = cache_key(project)
    meta = read_json(meta_path, None)
    if (not force and meta and meta.get("key") == key and
            h_path.exists() and w_path.exists()):
        meta["height_path"] = str(h_path)
        meta["weights_path"] = str(w_path)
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
    }
    atomic_write_json(meta_path, meta)
    meta["height_path"] = str(h_path)
    meta["weights_path"] = str(w_path)
    return meta


def materials_dir():
    return Path(WEB_DIR) / "assets" / "materials"


def load_materials_manifest():
    p = materials_dir() / "manifest.json"
    obj = read_json(p, None)
    if not obj or not obj.get("materials"):
        return None
    return obj
