# -*- coding: utf-8 -*-
"""Climate output reader, coastal-isolated downscaling, height override merge,
Peel 30-class Chinese classification, RK2 streamlines, explain helper."""
import math
import re
import warnings
from pathlib import Path

import numpy as np

from .constants import (OCEAN_CLASS_INDEX, PEEL_BY_CODE,
                        PEEL_CODE_TO_INDEX, PEEL_CLASSES, SCHEMA_CLIMATE,
                        SCHEMA_OVERRIDES)
from .io_utils import atomic_write_json, read_float32_bin, read_json
from .project import REQUIRED_ENGINE_OUTPUT_FILES, default_overrides


def _read_bin(path):
    return np.fromfile(path, dtype="<f4")


def read_engine_output(project_or_dir):
    """Read & validate Contract v1.0 engine climate_output directory."""
    if hasattr(project_or_dir, "path"):
        project_or_dir = project_or_dir.path
    p = Path(project_or_dir)
    out = p if p.name == "climate_output" else (p / "climate_output")
    meta = read_json(out / "climate_meta.json", None)
    if not meta:
        raise FileNotFoundError("climate_meta.json missing")
    if meta.get("schema_version") != SCHEMA_CLIMATE:
        raise ValueError("bad climate_meta schema_version: " + str(meta.get("schema_version")))
    eg = meta.get("engine_grid") or {}
    W, H = int(eg["width"]), int(eg["height"])
    N = W * H

    def load12(name, allow_1=False):
        arr = _read_bin(out / name)
        if arr.size == 12 * N:
            return arr.reshape(12, H, W).astype(np.float32)
        if allow_1 and arr.size == N:
            return arr.reshape(1, H, W).astype(np.float32)
        raise ValueError(f"{name}: bad length {arr.size}, expected 12*{H}*{W}")

    def load1(name, allow_12=False):
        arr = _read_bin(out / name)
        if arr.size == N:
            return arr.reshape(H, W).astype(np.float32)
        if allow_12 and arr.size == 12 * N:
            return arr.reshape(12, H, W).astype(np.float32)
        raise ValueError(f"{name}: bad length {arr.size}, expected {H}*{W}")

    fields = {
        "meta": meta,
        "W": W, "H": H,
        "temp": load12("temp_monthly_c.bin"),
        "precip": load12("precip_monthly_mm.bin"),
        "sst": load12("sst_monthly_c.bin"),
        "wind_u": load12("wind_u_monthly.bin"),
        "wind_v": load12("wind_v_monthly.bin"),
        "ocean_u": load1("ocean_u.bin", allow_12=True),
        "ocean_v": load1("ocean_v.bin", allow_12=True),
        "upwelling": load1("upwelling.bin"),
        "salinity": load1("salinity_psu.bin"),
        "soil_moisture": load12("soil_moisture.bin", allow_1=True),
        "cloud_cover": load12("cloud_cover.bin", allow_1=True),
    }
    # Optional Contract extension (uuz): snow water equivalent.
    # The file may be absent (fully compatible) or present with 1 layer or 12 months.
    swe_path = out / "snow_water_equivalent_mm.bin"
    if swe_path.exists():
        arr = _read_bin(swe_path)
        if arr.size == N:
            fields["snow_water_equivalent_mm"] = arr.reshape(H, W).astype(np.float32)
        elif arr.size == 12 * N:
            fields["snow_water_equivalent_mm"] = arr.reshape(12, H, W).astype(np.float32)
        else:
            raise ValueError(f"snow_water_equivalent_mm.bin: bad length {arr.size}, "
                             f"expected {H}*{W} or 12*{H}*{W}")
    else:
        fields["snow_water_equivalent_mm"] = None
    # normalise 1-layer fields to 12 layers for consumers that expect monthly
    for k in ("soil_moisture", "cloud_cover"):
        if fields[k].shape[0] == 1:
            fields[k] = np.repeat(fields[k], 12, axis=0)
    for k in ("ocean_u", "ocean_v"):
        if fields[k].ndim == 3:
            fields[k + "_monthly"] = fields[k]
            fields[k] = fields[k].mean(axis=0)
        else:
            fields[k + "_monthly"] = np.repeat(fields[k][None, :, :], 12, axis=0)
    return fields


def validate_engine_output(out_dir, land_fraction=None):
    """Check numeric boundary invariants required by Contract v1.0."""
    fields = read_engine_output(out_dir)
    W, H = fields["W"], fields["H"]
    N = W * H
    if fields["meta"].get("months") != 12:
        raise ValueError("months must be 12")
    if fields["meta"].get("schema_version") != SCHEMA_CLIMATE:
        raise ValueError("invalid climate_meta schema")
    if land_fraction is None:
        lf_path = Path(out_dir).parent / "land_fraction_engine.bin"
        if lf_path.exists():
            land_fraction = _read_bin(lf_path).reshape(H, W)
    pure_land = None
    if land_fraction is not None:
        land_fraction = np.asarray(land_fraction, dtype=np.float32).reshape(H, W)
        pure_land = land_fraction >= (1.0 - 1e-6)
    if (fields["precip"] < -1e-6).any():
        raise ValueError("precip contains negative values")
    if not np.isfinite(fields["upwelling"]).all() or fields["upwelling"].min() < -1e-6 or fields["upwelling"].max() > 1.0 + 1e-6:
        raise ValueError("upwelling out of [0,1]")
    for k in ("soil_moisture", "cloud_cover"):
        a = fields[k]
        if not np.isfinite(a).all() or a.min() < -1e-5 or a.max() > 1.0 + 1e-5:
            raise ValueError(k + " out of [0,1]")
    swe = fields.get("snow_water_equivalent_mm")
    if swe is not None:
        # optional field: unknown (NaN) stays unknown, but a real value is never negative
        finite = swe[np.isfinite(swe)]
        if finite.size and float(finite.min()) < -1e-6:
            raise ValueError("snow_water_equivalent_mm contains negative values")
    if pure_land is not None:
        sst = fields["sst"]
        if not np.isnan(sst[:, pure_land]).all():
            raise ValueError("pure land sst must be NaN")
        if not np.isnan(fields["salinity"][pure_land]).all():
            raise ValueError("pure land salinity must be NaN")
        if not np.allclose(fields["ocean_u"][pure_land], 0.0, atol=1e-7):
            raise ValueError("pure land ocean_u must be 0.0")
        if not np.allclose(fields["ocean_v"][pure_land], 0.0, atol=1e-7):
            raise ValueError("pure land ocean_v must be 0.0")
    return True


# --------------------------------------------------------------------------
# Coastal-isolated downscaling
# --------------------------------------------------------------------------
def _bilinear_setup(Hh, Wh, He, We):
    """Precompute bilinear neighbour indices & weights for highres centers."""
    u = (np.arange(Wh, dtype=np.float64) + 0.5) / Wh
    v = (np.arange(Hh, dtype=np.float64) + 0.5) / Hh
    fx = u * We - 0.5
    fy = v * He - 0.5
    ix0 = np.floor(fx).astype(np.int32)
    tx = (fx - ix0).astype(np.float32)
    ix0 = ix0 % We
    ix1 = (ix0 + 1) % We
    iy0 = np.floor(fy).astype(np.int32)
    ty = (fy - iy0).astype(np.float32)
    iy0 = np.clip(iy0, 0, He - 1)
    iy1 = np.clip(iy0 + 1, 0, He - 1)
    # 2D grids flattened row-major
    yy0 = np.broadcast_to(iy0[:, None], (Hh, Wh)).ravel().astype(np.int32)
    yy1 = np.broadcast_to(iy1[:, None], (Hh, Wh)).ravel().astype(np.int32)
    xx0 = np.broadcast_to(ix0[None, :], (Hh, Wh)).ravel().astype(np.int32)
    xx1 = np.broadcast_to(ix1[None, :], (Hh, Wh)).ravel().astype(np.int32)
    tx2 = np.broadcast_to(tx[None, :], (Hh, Wh)).ravel().astype(np.float32)
    ty2 = np.broadcast_to(ty[:, None], (Hh, Wh)).ravel().astype(np.float32)
    w = [
        (1 - tx2) * (1 - ty2),
        tx2 * (1 - ty2),
        (1 - tx2) * ty2,
        tx2 * ty2,
    ]
    jy = [yy0, yy0, yy1, yy1]
    jx = [xx0, xx1, xx0, xx1]
    near_x = np.clip(np.floor((np.arange(Wh) + 0.5) / Wh * We).astype(np.int32), 0, We - 1)
    near_y = np.clip(np.floor((np.arange(Hh) + 0.5) / Hh * He).astype(np.int32), 0, He - 1)
    ny = np.broadcast_to(near_y[:, None], (Hh, Wh)).ravel()
    nx = np.broadcast_to(near_x[None, :], (Hh, Wh)).ravel()
    return w, jy, jx, ny, nx


def _fallback_cells(bad_flat, near_y, near_x, valid_engine, He, We):
    """Find nearest valid engine cell around nearest cell for bad pixels."""
    fy = near_y.copy()
    fx = near_x.copy()
    bad_idx = np.nonzero(bad_flat)[0]
    for i in bad_idx:
        cy, cx = int(near_y[i]), int(near_x[i])
        found = None
        for rad in range(1, 7):
            for dy in range(-rad, rad + 1):
                for dx in range(-rad, rad + 1):
                    if max(abs(dx), abs(dy)) != rad:
                        continue
                    y = cy + dy
                    x = (cx + dx) % We
                    if 0 <= y < He and valid_engine[y, x]:
                        found = (y, x)
                        break
                if found:
                    break
            if found:
                break
        if found is None:
            found = (cy, cx)
        fy[i], fx[i] = found
    return fy, fx


def _expand12(a, H, W):
    if a.ndim == 2:
        return np.repeat(a[None, :, :], 12, axis=0)
    if a.shape[0] == 1:
        return np.repeat(a, 12, axis=0)
    return a


def _sample_dem_shift(dem, xs, ys):
    """Bilinear sample of high-res DEM at continuous pixel coords, periodic x."""
    H, W = dem.shape
    x = np.mod(xs, W)
    y = np.clip(ys, 0, H - 1)
    x0 = np.floor(x).astype(np.int32) % W
    y0 = np.clip(np.floor(y).astype(np.int32), 0, H - 1)
    x1 = (x0 + 1) % W
    y1 = np.clip(y0 + 1, 0, H - 1)
    tx = (x - np.floor(x)).astype(np.float32)
    ty = (y - np.floor(y)).astype(np.float32)
    c00 = dem[y0, x0]; c10 = dem[y0, x1]
    c01 = dem[y1, x0]; c11 = dem[y1, x1]
    top = c00 * (1 - tx) + c10 * tx
    bot = c01 * (1 - tx) + c11 * tx
    return top * (1 - ty) + bot * ty


def _override_weight(lon_grid, lat_grid, ov):
    lon0 = float(ov.get("lon", 0.0)); lat0 = float(ov.get("lat", 0.0))
    radius = max(0.5, float(ov.get("radius_deg", 6.0)))
    dlon = (lon_grid - lon0 + 180.0) % 360.0 - 180.0
    dlon = dlon * np.cos(np.radians(np.clip(lat_grid, -89.0, 89.0)))
    dlat = lat_grid - lat0
    dist = np.sqrt(dlon * dlon + dlat * dlat)
    t = np.clip(1.0 - dist / radius, 0.0, 1.0)
    return (t * t * (3.0 - 2.0 * t)).astype(np.float32)


def apply_overrides_highres(temp_land, sst, precip_land, precip_ocean,
                            soil, sea_level_mask, overrides):
    """Apply climate_overrides.json above the downscaled fields (in-place copy)."""
    Hh, Wh = sea_level_mask.shape
    lon_1d = -180.0 + (np.arange(Wh, dtype=np.float32) + 0.5) / Wh * 360.0
    lat_1d = 90.0 - (np.arange(Hh, dtype=np.float32) + 0.5) / Hh * 180.0
    lon_grid = np.broadcast_to(lon_1d[None, :], (Hh, Wh))
    lat_grid = np.broadcast_to(lat_1d[:, None], (Hh, Wh))
    manual_cls = np.full((Hh, Wh), OCEAN_CLASS_INDEX, dtype=np.uint8)
    applied = 0
    for ov in (overrides or []):
        if not isinstance(ov, dict):
            continue
        w = _override_weight(lon_grid, lat_grid, ov)
        if float(w.max()) <= 0.0:
            continue
        applied += 1
        dT = float(ov.get("temp_delta_c", 0.0) or 0.0)
        if dT:
            temp_land = temp_land + dT * w[None, :, :]
            sst = np.where(np.isfinite(sst), sst + dT * w[None, :, :], np.nan)
        pscale = float(ov.get("precip_scale", 1.0) if ov.get("precip_scale") is not None else 1.0)
        padd = float(ov.get("precip_add_mm", 0.0) or 0.0)
        if pscale != 1.0 or padd != 0.0:
            precip_land = np.maximum(0.0, precip_land * (1.0 + (pscale - 1.0) * w[None, :, :]) + padd * w[None, :, :])
            precip_ocean = np.maximum(0.0, precip_ocean * (1.0 + (pscale - 1.0) * w[None, :, :]) + padd * w[None, :, :])
        dS = float(ov.get("soil_delta", 0.0) or 0.0)
        if dS:
            soil = np.clip(soil + dS * w[None, :, :], 0.0, 1.0)
        code = ov.get("climate_code")
        if code and code in PEEL_CODE_TO_INDEX:
            # forced class only applies to land; never paint a climate class onto ocean
            manual_cls = np.where((w > 0.25) & sea_level_mask,
                                  PEEL_CODE_TO_INDEX[code], manual_cls).astype(np.uint8)
    precip_surface = np.where(sea_level_mask, precip_land, precip_ocean)
    return {
        "temp_land": temp_land.astype(np.float32),
        "sst": sst.astype(np.float32),
        "precip_land": precip_land.astype(np.float32),
        "precip_ocean": precip_ocean.astype(np.float32),
        "precip": precip_surface.astype(np.float32),
        "soil": soil.astype(np.float32),
        "manual_cls": manual_cls,
        "applied": applied,
    }


def downscale_climate(dem_hr, fields, sea_level=0.0, overrides=None,
                      lapse=-6.5, orographic=True):
    """Strict mixed-coast land/ocean isolated downscaling.

    Land pixels interpolate only engine land cells (weight * land_fraction),
    add DEM high-res lapse (-6.5 C/km relative to engine land elevation) and
    local windward/leeward orographic precipitation modifier.
    Ocean pixels interpolate only SST (never land near-surface temperature)
    and never receive land temperature.
    """
    dem_hr = np.asarray(dem_hr, dtype=np.float32)
    Hh, Wh = dem_hr.shape
    lf = np.asarray(fields["lf"], dtype=np.float32)
    He, We = lf.shape
    temp = _expand12(np.asarray(fields["temp"], dtype=np.float32), He, We)
    precip = _expand12(np.asarray(fields["precip"], dtype=np.float32), He, We)
    sst = _expand12(np.asarray(fields["sst"], dtype=np.float32), He, We)
    soil_raw = fields.get("soil", fields.get("soil_moisture"))
    if soil_raw is None:
        soil_raw = np.zeros((He, We), dtype=np.float32)
    soil_in = _expand12(np.asarray(soil_raw, dtype=np.float32), He, We)
    wind_u = fields.get("wind_u")
    wind_v = fields.get("wind_v")
    if wind_u is not None:
        wind_u = _expand12(np.asarray(wind_u, dtype=np.float32), He, We)
        wind_v = _expand12(np.asarray(wind_v, dtype=np.float32), He, We)
    dem_eng = fields.get("dem_eng")
    if dem_eng is None:
        dem_eng = np.zeros((He, We), dtype=np.float32)
    dem_eng = np.asarray(dem_eng, dtype=np.float32)

    lf_clip = np.clip(lf, 0.0, 1.0)
    w0, jy, jx, near_y, near_x = _bilinear_setup(Hh, Wh, He, We)
    N = Hh * Wh
    land_hr = (dem_hr > float(sea_level))
    land_flat = land_hr.ravel()
    ocean_flat = ~land_flat
    lf_vals = [lf_clip[jy[k], jx[k]] for k in range(4)]
    w_land = [w0[k] * lf_vals[k] for k in range(4)]
    w_ocean = [w0[k] * (1.0 - lf_vals[k]) for k in range(4)]
    sum_l = np.sum(w_land, axis=0)
    sum_o = np.sum(w_ocean, axis=0)
    # fallback indices for edge cases where highres land has no engine land cell
    bad_l = (sum_l <= 1e-8) & land_flat
    bad_o = (sum_o <= 1e-8) & ocean_flat
    fy_l, fx_l = _fallback_cells(bad_l, near_y, near_x, lf_clip > 0.0, He, We)
    fy_o, fx_o = _fallback_cells(bad_o, near_y, near_x, lf_clip < 1.0, He, We)
    sum_l_safe = np.where(sum_l > 1e-8, sum_l, 1.0).astype(np.float32)
    sum_o_safe = np.where(sum_o > 1e-8, sum_o, 1.0).astype(np.float32)
    wl = [w.astype(np.float32) for w in w_land]
    wo = [w.astype(np.float32) for w in w_ocean]

    def land_interp(arr2d, valid=None):
        vals = []
        for k in range(4):
            v = arr2d[jy[k], jx[k]]
            if valid is not None:
                v = np.where(valid[jy[k], jx[k]], v, 0.0)
            vals.append(v)
        out = sum(wl[k] * vals[k] for k in range(4)) / sum_l_safe
        if bad_l.any():
            fv = arr2d[fy_l[bad_l], fx_l[bad_l]]
            out = out.copy()
            out[bad_l] = fv
        return out.astype(np.float32)

    def ocean_interp(arr2d, valid=None):
        vals = []
        if valid is not None:
            sum_v = np.zeros(N, dtype=np.float32)
            num = np.zeros(N, dtype=np.float32)
            for k in range(4):
                vm = valid[jy[k], jx[k]]
                wk = wo[k] * vm
                sum_v += wk
                num += wk * np.where(vm, arr2d[jy[k], jx[k]], 0.0)
            out = num / np.where(sum_v > 1e-8, sum_v, 1.0)
        else:
            for k in range(4):
                vals.append(arr2d[jy[k], jx[k]])
            out = sum(wo[k] * vals[k] for k in range(4)) / sum_o_safe
        if bad_o.any():
            fv = arr2d[fy_o[bad_o], fx_o[bad_o]]
            out = out.copy()
            out[bad_o] = fv
        return out.astype(np.float32)

    dem_ref_l = land_interp(dem_eng).reshape(Hh, Wh)
    dem_ref_l = np.where(np.isfinite(dem_ref_l), dem_ref_l, 0.0)
    # high-res target coordinates for windward shift
    yy, xx = np.mgrid[0:Hh, 0:Wh].astype(np.float32)
    px_per_ms = max(1.0, min(Hh, Wh) * 0.0035)

    temp_land = np.empty((12, Hh, Wh), dtype=np.float32)
    sst_hr = np.empty((12, Hh, Wh), dtype=np.float32)
    precip_land = np.empty((12, Hh, Wh), dtype=np.float32)
    precip_ocean = np.empty((12, Hh, Wh), dtype=np.float32)
    soil_hr = np.empty((12, Hh, Wh), dtype=np.float32)

    for m in range(12):
        t_l = land_interp(temp[m]).reshape(Hh, Wh)
        t_l = t_l + float(lapse) * (dem_hr - dem_ref_l) / 1000.0
        temp_land[m] = np.where(land_hr, t_l, np.nan)
        # ocean SST only from valid ocean (non-NaN) cells
        sst_m = sst[m]
        valid_sst = np.isfinite(sst_m)
        sst_o = ocean_interp(np.where(valid_sst, sst_m, 0.0), valid=valid_sst).reshape(Hh, Wh)
        # fallback ocean cell must have finite SST
        if bad_o.any():
            flat = sst_o.ravel().copy()
            idx = np.nonzero(bad_o)[0]
            for i in idx:
                cy, cx = int(fy_o[i]), int(fx_o[i])
                if np.isfinite(sst_m[cy, cx]):
                    flat[i] = sst_m[cy, cx]
                else:
                    found = np.nan
                    for rad in range(1, 8):
                        for dy in range(-rad, rad + 1):
                            for dx in range(-rad, rad + 1):
                                if max(abs(dx), abs(dy)) != rad:
                                    continue
                                yy2 = cy + dy; xx2 = (cx + dx) % We
                                if 0 <= yy2 < He and valid_sst[yy2, xx2]:
                                    found = float(sst_m[yy2, xx2]); break
                            if np.isfinite(found): break
                        if np.isfinite(found): break
                    flat[i] = found
            sst_o = flat.reshape(Hh, Wh)
        sst_hr[m] = np.where(land_hr, np.nan, sst_o)
        p_l = land_interp(precip[m]).reshape(Hh, Wh)
        if orographic and wind_u is not None and wind_v is not None:
            wu = land_interp(wind_u[m]).reshape(Hh, Wh)
            wv = land_interp(wind_v[m]).reshape(Hh, Wh)
            dem_up = _sample_dem_shift(dem_hr, xx + wu * px_per_ms, yy - wv * px_per_ms)
            diff = dem_hr - dem_up
            wet = np.clip(diff / 600.0, -0.85, 1.6)
            factor = np.clip(1.0 + 0.38 * wet, 0.25, 1.85)
            p_l = p_l * factor
        p_l = np.maximum(0.0, p_l)
        precip_land[m] = np.where(land_hr, p_l, np.nan)
        p_o = ocean_interp(precip[m]).reshape(Hh, Wh)
        precip_ocean[m] = np.where(land_hr, np.nan, np.maximum(0.0, p_o))
        s_l = land_interp(soil_in[m]).reshape(Hh, Wh)
        soil_hr[m] = np.where(land_hr, np.clip(s_l, 0.0, 1.0), np.nan)

    precip_land = np.where(np.isfinite(precip_land), precip_land, 0.0).astype(np.float32)
    precip_ocean = np.where(np.isfinite(precip_ocean), precip_ocean, 0.0).astype(np.float32)
    precip_surface = np.where(land_hr, precip_land, precip_ocean).astype(np.float32)
    # Keep NaN separation for land-only fields, but surface fields finite
    temp_surface = np.where(land_hr[None, :, :], temp_land, sst_hr).astype(np.float32)
    soil_surface = np.where(land_hr[None, :, :], soil_hr, np.nan).astype(np.float32)

    res = {
        "land_mask": land_hr,
        "temp_land": temp_land,
        "sst": sst_hr,
        "temp_surface": temp_surface,
        "precip_land": precip_land,
        "precip_ocean": precip_ocean,
        "precip": precip_surface,
        "soil": soil_surface,
        "manual_cls": np.full((Hh, Wh), OCEAN_CLASS_INDEX, dtype=np.uint8),
        "override_applied": 0,
    }
    if overrides:
        # fill ocean soil with 0 for override safety then restore NaN
        soil_num = np.where(np.isfinite(soil_surface), soil_surface, 0.0).astype(np.float32)
        ov_res = apply_overrides_highres(temp_land, sst_hr, precip_land,
                                         precip_ocean, soil_num, land_hr, overrides)
        res["temp_land"] = ov_res["temp_land"]
        res["sst"] = ov_res["sst"]
        res["precip_land"] = ov_res["precip_land"]
        res["precip_ocean"] = ov_res["precip_ocean"]
        res["precip"] = ov_res["precip"]
        res["soil"] = np.where(land_hr[None, :, :], ov_res["soil"], np.nan).astype(np.float32)
        res["manual_cls"] = ov_res["manual_cls"]
        res["override_applied"] = ov_res["applied"]
        res["temp_surface"] = np.where(land_hr[None, :, :], ov_res["temp_land"], ov_res["sst"]).astype(np.float32)
        res["precip_land"] = np.where(land_hr[None, :, :], res["precip_land"], np.nan).astype(np.float32)
        res["precip_ocean"] = np.where(land_hr[None, :, :], np.nan, res["precip_ocean"]).astype(np.float32)
    else:
        res["precip_land"] = np.where(land_hr[None, :, :], res["precip_land"], np.nan).astype(np.float32)
        res["precip_ocean"] = np.where(land_hr[None, :, :], np.nan, res["precip_ocean"]).astype(np.float32)
    return res


# --------------------------------------------------------------------------
# Peel 30-class classification
# --------------------------------------------------------------------------
def classify_peel(temp_land, precip_land, land_mask):
    """Vectorised Koppen-Geiger 30-class classification -> uint8 index grid."""
    t = np.asarray(temp_land, dtype=np.float32)
    p = np.asarray(precip_land, dtype=np.float32)
    land = np.asarray(land_mask, dtype=bool)
    H, W = land.shape
    # replace NaN outside land with neutral values
    t = np.where(np.isfinite(t), t, 0.0)
    p = np.where(np.isfinite(p), p, 0.0)
    Tmean = t.mean(axis=0)
    Tmax = t.max(axis=0)
    Tmin = t.min(axis=0)
    Pann = p.sum(axis=0)
    Pmin = p.min(axis=0)
    # hemisphere season split: Apr-Sep vs Oct-Mar
    n_sum = p[3:9].sum(axis=0)
    s_sum = p[[9, 10, 11, 0, 1, 2]].sum(axis=0)
    lat_rows = 90.0 - (np.arange(H, dtype=np.float32) + 0.5) / H * 180.0
    north = (lat_rows >= 0)[:, None]
    Ps = np.where(north, n_sum, s_sum)
    Pw = np.where(north, s_sum, n_sum)
    frac = Ps / np.maximum(Pann, 1e-3)
    winter_dry = frac >= 0.70
    summer_dry = frac <= 0.30
    Pth = 20.0 * np.maximum(Tmean, 0.0) + np.where(winter_dry, 140.0, np.where(summer_dry, 0.0, 70.0))
    Pth = np.maximum(Pth, 10.0)
    # flattened land pixels
    flat_land = land.ravel()
    tm = Tmean.ravel()[flat_land]
    tx = Tmax.ravel()[flat_land]
    tn = Tmin.ravel()[flat_land]
    pa = Pann.ravel()[flat_land]
    pmin = Pmin.ravel()[flat_land]
    pth = Pth.ravel()[flat_land]
    wd = winter_dry.ravel()[flat_land]
    sd = summer_dry.ravel()[flat_land]
    n_months_ge10 = (t.reshape(12, -1)[:, flat_land] >= 10.0).sum(axis=0)
    n = tm.size
    codes = np.empty(n, dtype="<U4")
    # defaults
    group = np.zeros(n, dtype=np.int8)
    sec = np.zeros(n, dtype=np.int8)
    third = np.zeros(n, dtype=np.int8)
    # B arid
    arid = pa < pth
    group[arid] = 1
    sec[arid] = np.where(pa[arid] < 0.5 * pth[arid], 0, 1)  # 0=W, 1=S
    third[arid] = np.where(tm[arid] >= 18.0, 0, 1)  # 0=h, 1=k
    # E polar
    non_arid = ~arid
    polar = non_arid & (tx < 10.0)
    group[polar] = 4
    sec[polar] = np.where(tx[polar] < 0.0, 1, 0)  # 0=ET, 1=EF
    # A tropical
    rem = non_arid & (~polar)
    tropical = rem & (tn >= 18.0)
    group[tropical] = 0
    # Af if Pmin >= 60; Am if Pmin >= 100 - Pann/25 and Pmin <60; else Aw
    af = tropical & (pmin >= 60.0)
    am = tropical & (~af) & (pmin >= (100.0 - pa / 25.0))
    aw = tropical & (~af) & (~am)
    sec[af] = 0; sec[am] = 1; sec[aw] = 2
    # C / D
    c_or_d = rem & (~tropical)
    group[c_or_d] = np.where(tn[c_or_d] >= -3.0, 2, 3)
    sub = np.where(sd[c_or_d], 0, np.where(wd[c_or_d], 1, 2))  # 0=s,1=w,2=f
    sec[c_or_d] = sub
    # third letter
    txr = tx[c_or_d]
    tnr = tn[c_or_d]
    n10 = n_months_ge10[c_or_d]
    grp = group[c_or_d]
    th = np.where(txr >= 22.0, 0, np.where(txr >= 10.0, 1, 2))
    # C: a if warmest >=22, else b if >=4 months >=10, else c
    th_c = np.where(txr >= 22.0, 0, np.where(n10 >= 4, 1, 2))
    # D: d if coldest < -38, else a/b/c
    th_d = np.where(tnr < -38.0, 3, th)
    third[c_or_d] = np.where(grp == 2, th_c, th_d)
    # map keys -> code strings
    def lookup_key(g, s, th_):
        if g == 0:
            return ("Af", "Am", "Aw")[int(s)]
        if g == 1:
            return ("BW", "BS")[int(s)] + ("h", "k")[int(th_)]
        if g == 2:
            return "C" + ("s", "w", "f")[int(s)] + ("a", "b", "c")[int(th_)]
        if g == 3:
            return "D" + ("s", "w", "f")[int(s)] + ("a", "b", "c", "d")[int(th_)]
        return ("ET", "EF")[int(s)]

    key = group.astype(np.int32) * 10000 + sec.astype(np.int32) * 1000 + third.astype(np.int32) * 100 + np.where(group == 1, 0, 0)
    # encode B third too (already in third), for E sec distinguishes ET/EF
    uniq, inv = np.unique(key, return_inverse=True)
    uniq_codes = []
    for k in uniq:
        k = int(k)
        g = k // 10000
        s = (k % 10000) // 1000
        th_ = (k % 1000) // 100
        uniq_codes.append(lookup_key(g, s, th_))
    code_idx = np.array([PEEL_CODE_TO_INDEX.get(c, OCEAN_CLASS_INDEX) for c in uniq_codes], dtype=np.uint8)
    out_flat = code_idx[inv]
    # ensure any unmapped falls to nearest allowed
    out = np.full(H * W, OCEAN_CLASS_INDEX, dtype=np.uint8)
    out[flat_land] = out_flat
    return out.reshape(H, W)


def class_counts(classes):
    c = np.bincount(np.asarray(classes, dtype=np.uint8).ravel(), minlength=256)
    return [int(c[i]) for i in range(len(PEEL_CLASSES))]


def peel_legend(counts=None):
    out = []
    for i, (code, name, color) in enumerate(PEEL_CLASSES):
        out.append({"code": code, "name": name, "color": color,
                    "count": int(counts[i]) if counts else 0})
    return out


# --------------------------------------------------------------------------
# RK2 streamlines (strictly zero on land)
# --------------------------------------------------------------------------
def compute_streamlines(fields, max_lines=170, step_deg=1.15):
    W, H = int(fields["W"]), int(fields["H"])
    lf = fields.get("lf")
    if lf is None:
        lf = fields.get("land_fraction")
    if lf is None:
        raise ValueError("compute_streamlines requires land_fraction")
    lf = np.asarray(lf, dtype=np.float32).reshape(H, W)
    sst_all = np.asarray(fields["sst"], dtype=np.float32)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        sst_mean = np.nanmean(sst_all, axis=0)
    ocean = (lf < 1.0 - 1e-5) & np.isfinite(sst_mean)
    u = np.asarray(fields["ocean_u"], dtype=np.float32)
    v = np.asarray(fields["ocean_v"], dtype=np.float32)
    if u.ndim == 3:
        u = u.mean(axis=0)
    if v.ndim == 3:
        v = v.mean(axis=0)
    u = np.where(ocean, u, 0.0).astype(np.float32)
    v = np.where(ocean, v, 0.0).astype(np.float32)
    speed = np.sqrt(u * u + v * v)
    # zonal mean SST for warm/cold classification
    lat_rows = 90.0 - (np.arange(H, dtype=np.float32) + 0.5) / H * 180.0
    zonal = np.array([np.nanmean(sst_mean[y][ocean[y]]) if ocean[y].any() else np.nan
                      for y in range(H)], dtype=np.float32)

    def sample(lon, lat):
        if lat <= -89.9 or lat >= 89.9:
            return None
        fx = (lon + 180.0) / 360.0 * W - 0.5
        fy = (90.0 - lat) / 180.0 * H - 0.5
        ix = int(round(fx)) % W
        iy = int(round(fy))
        if iy < 0 or iy >= H or not ocean[iy, ix]:
            return None
        x0 = int(np.floor(fx)); y0 = int(np.floor(fy))
        tx = fx - x0; ty = fy - y0
        x0m = x0 % W; x1m = (x0 + 1) % W
        y0c = max(0, min(H - 1, y0)); y1c = max(0, min(H - 1, y0 + 1))
        if not ocean[y0c, x0m] and not ocean[y0c, x1m] and not ocean[y1c, x0m] and not ocean[y1c, x1m]:
            return None
        def bil(arr):
            # nan-aware bilinear: skip non-finite corners (SST is NaN on pure-land cells)
            w = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty]
            vals = [arr[y0c, x0m], arr[y0c, x1m], arr[y1c, x0m], arr[y1c, x1m]]
            num = 0.0
            den = 0.0
            for wi, vi in zip(w, vals):
                if np.isfinite(vi):
                    num += float(vi) * wi
                    den += wi
            return num / den if den > 1e-9 else float("nan")
        uu = bil(u); vv = bil(v); ss = bil(sst_mean)
        if not (math.isfinite(uu) and math.isfinite(vv) and math.isfinite(ss)):
            return None
        sp = float(speed[iy, ix])
        if not math.isfinite(sp):
            sp = math.hypot(uu, vv)
        return uu, vv, ss, sp

    def step(p, direction):
        s = sample(p[0], p[1])
        if s is None:
            return None
        uu, vv, _, sp = s
        sp = math.hypot(uu, vv)
        if sp < 1e-5:
            return None
        # convert to local equirectangular displacement (lon scaled by cos lat)
        cl = max(0.15, math.cos(math.radians(p[1])))
        dlon1 = direction * step_deg * (uu / sp) / cl
        dlat1 = direction * step_deg * (vv / sp)
        mid = (p[0] + 0.5 * dlon1, max(-89.9, min(89.9, p[1] + 0.5 * dlat1)))
        sm = sample(mid[0], mid[1])
        if sm is None:
            return None
        um, vm, _, _ = sm
        spm = math.hypot(um, vm)
        if spm < 1e-5:
            return None
        clm = max(0.15, math.cos(math.radians(mid[1])))
        dlon2 = direction * step_deg * (um / spm) / clm
        dlat2 = direction * step_deg * (vm / spm)
        nxt = (((p[0] + dlon2 + 180.0) % 360.0) - 180.0,
               max(-89.9, min(89.9, p[1] + dlat2)))
        if sample(nxt[0], nxt[1]) is None:
            return None
        return nxt

    stride_x = max(5, W // 26)
    stride_y = max(4, H // 12)
    seeds = []
    for iy in range(stride_y // 2, H, stride_y):
        for ix in range(stride_x // 2, W, stride_x):
            if ocean[iy, ix] and speed[iy, ix] > 0.015:
                lon = -180.0 + (ix + 0.5) / W * 360.0
                lat = 90.0 - (iy + 0.5) / H * 180.0
                seeds.append((lon, lat))
    features = []
    for seed in seeds:
        if len(features) >= max_lines:
            break
        if sample(seed[0], seed[1]) is None:
            continue
        fwd = []
        p = seed
        for _ in range(34):
            nx = step(p, 1.0)
            if nx is None:
                break
            fwd.append(nx); p = nx
        bwd = []
        p = seed
        for _ in range(34):
            nx = step(p, -1.0)
            if nx is None:
                break
            bwd.append(nx); p = nx
        pts = list(reversed(bwd)) + [seed] + fwd
        if len(pts) < 4:
            continue
        # strict final ocean check on every rounded point
        clean = []
        for lon, lat in pts:
            lon_r = round(lon, 3); lat_r = round(lat, 3)
            s = sample(lon_r, lat_r)
            if s is None:
                continue
            clean.append([lon_r, lat_r])
        if len(clean) < 4:
            continue
        sst_vals = []
        sp_vals = []
        for lon, lat in clean[::max(1, len(clean) // 8)]:
            s = sample(lon, lat)
            if s is not None:
                sst_vals.append(s[2]); sp_vals.append(s[3])
        sst_vals = [v for v in sst_vals if math.isfinite(v)]
        sp_vals = [v for v in sp_vals if math.isfinite(v)]
        sst_m = float(np.mean(sst_vals)) if sst_vals else 15.0
        if not math.isfinite(sst_m):
            sst_m = 15.0
        lat_m = float(np.mean([p[1] for p in clean]))
        if not math.isfinite(lat_m):
            lat_m = 0.0
        iy_c = int(np.clip((90.0 - lat_m) / 180.0 * H, 0, H - 1))
        zv = float(zonal[iy_c]) if np.isfinite(zonal[iy_c]) else sst_m
        warm = sst_m > zv + 0.25
        speed_m = float(np.mean(sp_vals)) if sp_vals else 0.0
        if not math.isfinite(speed_m):
            speed_m = 0.0
        features.append({
            "type": "Feature",
            "properties": {
                "sst_mean": round(sst_m, 2),
                "speed_mean": round(speed_m, 3),
                "thermal": "warm" if warm else "cold",
                "color": "#ef6a4a" if warm else "#58b9ff",
            },
            "geometry": {"type": "LineString", "coordinates": clean},
        })
    return {"type": "FeatureCollection", "features": features}


# --------------------------------------------------------------------------
# Derived climate cache / summary
# --------------------------------------------------------------------------
def _engine_fields_for_project(project):
    fields = read_engine_output(project)
    eg = project.manifest["grids"]["engine"]
    if fields["W"] != project.ew or fields["H"] != project.eh:
        raise ValueError("engine output grid mismatch with project.json")
    lf_path = project.path / "land_fraction_engine.bin"
    dem_path = project.path / "dem_engine.bin"
    lf = _read_bin(lf_path).reshape(project.eh, project.ew) if lf_path.exists() else None
    if lf is None:
        raise FileNotFoundError("land_fraction_engine.bin missing; run pack_contract")
    fields["lf"] = lf.astype(np.float32)
    if dem_path.exists():
        fields["dem_eng"] = _read_bin(dem_path).reshape(project.eh, project.ew).astype(np.float32)
    return fields


def derive_climate(project, force=False):
    """Read uuz output + downscale + overrides + classify + streamlines."""
    if not project.has_climate_output():
        return None
    if project._derived is not None and not force:
        return project._derived
    fields = _engine_fields_for_project(project)
    overrides_doc = project.load_overrides()
    overrides = overrides_doc.get("overrides", [])
    ds = downscale_climate(project.dem, fields, sea_level=project.sea_level_m,
                           overrides=overrides, lapse=-6.5, orographic=True)
    land = ds["land_mask"]
    cls = classify_peel(ds["temp_land"], ds["precip_land"], land)
    manual = ds["manual_cls"]
    # forced override classes apply to land only
    cls = np.where(land & (manual != OCEAN_CLASS_INDEX), manual, cls).astype(np.uint8)
    counts = class_counts(cls)
    temp_s = ds["temp_surface"]
    precip_s = ds["precip"]
    mat = np.nanmean(temp_s, axis=0).astype(np.float32)
    map_ = np.nansum(precip_s, axis=0).astype(np.float32)
    mat_land = np.where(land, mat, np.nan).astype(np.float32)
    map_land = np.where(land, map_, np.nan).astype(np.float32)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        soil_mean = np.nanmean(ds["soil"], axis=0).astype(np.float32)
        sst_mean = np.nanmean(ds["sst"], axis=0).astype(np.float32)
    # land stats (pure highres land)
    MAT_land = float(np.nanmean(mat_land)) if np.isfinite(mat_land).any() else 0.0
    MAP_land = float(np.nanmean(map_land)) if np.isfinite(map_land).any() else 0.0
    streamlines = compute_streamlines(fields)
    derived = {
        "fields": fields,
        "ds": ds,
        "temp_land": ds["temp_land"],
        "temp_surface": temp_s,
        "sst": ds["sst"],
        "precip": precip_s,
        "precip_land": ds["precip_land"],
        "soil": ds["soil"],
        "classes": cls,
        "class_counts": counts,
        "legend": peel_legend(counts),
        "mat": mat, "map": map_, "mat_land": mat_land, "map_land": map_land,
        "soil_mean": soil_mean, "sst_mean": sst_mean,
        "MAT_land_mean_c": MAT_land, "MAP_land_mean_mm": MAP_land,
        "streamlines": streamlines,
        "meta": fields["meta"],
        "overrides": overrides,
        "override_applied": ds.get("override_applied", 0),
        "land_count": int(land.sum()),
        "ocean_count": int((~land).sum()),
    }
    project._derived = derived
    # save compact cache
    cache = project.path / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    try:
        np.save(cache / "class_grid.npy", cls)
        np.save(cache / "mat.npy", mat)
        np.save(cache / "map.npy", map_)
        np.save(cache / "soil.npy", soil_mean)
        np.save(cache / "sst.npy", sst_mean)
        atomic_write_json(cache / "streamlines.json", streamlines)
        meta = fields["meta"]
        summary = {
            "MAT_land_mean_c": MAT_land,
            "MAP_land_mean_mm": MAP_land,
            "override_applied": derived["override_applied"],
            "class_counts": counts,
            "diagnostics": meta.get("diagnostics", {}),
            "elapsed_ms": meta.get("elapsed_ms"),
            "warnings": meta.get("warnings", []),
            "engine_grid": meta.get("engine_grid", {}),
            "climate_version": project.state.get("climate_version", 0),
            "streamline_count": len(streamlines.get("features", [])),
        }
        atomic_write_json(cache / "climate_summary.json", summary)
    except Exception:
        pass
    return derived


def get_class_grid(project):
    cache = project.path / "cache" / "class_grid.npy"
    if cache.exists():
        try:
            arr = np.load(cache)
            if arr.shape == (project.height, project.width):
                return arr.astype(np.uint8)
        except Exception:
            pass
    d = derive_climate(project)
    if d is None:
        return None
    return d["classes"]


def get_streamlines(project):
    cache = project.path / "cache" / "streamlines.json"
    if cache.exists():
        obj = read_json(cache)
        if obj:
            return obj
    d = derive_climate(project)
    if d is None:
        return {"type": "FeatureCollection", "features": []}
    return d["streamlines"]


def get_summary(project):
    cache = project.path / "cache" / "climate_summary.json"
    obj = read_json(cache)
    if obj:
        obj["climate_version"] = int(project.state.get("climate_version", 0))
        return obj
    if not project.has_climate_output():
        return None
    d = derive_climate(project)
    if d is None:
        return None
    return read_json(cache, {
        "MAT_land_mean_c": d["MAT_land_mean_c"],
        "MAP_land_mean_mm": d["MAP_land_mean_mm"],
        "diagnostics": d["meta"].get("diagnostics", {}),
        "elapsed_ms": d["meta"].get("elapsed_ms"),
        "warnings": d["meta"].get("warnings", []),
        "engine_grid": d["meta"].get("engine_grid", {}),
        "override_applied": d["override_applied"],
        "class_counts": d["class_counts"],
    })


# --------------------------------------------------------------------------
# Explain fallback / merge
# --------------------------------------------------------------------------
def _wind_name(u, v):
    if u is None or v is None or not (math.isfinite(u) and math.isfinite(v)):
        return "静风"
    # meteorological convention: direction wind comes FROM
    sp = math.hypot(u, v)
    if sp < 0.15:
        return "静风"
    # vector points toward (u east, v north); source is opposite
    ang = (math.degrees(math.atan2(-u, -v)) + 360.0) % 360.0
    dirs = ["北风", "东北风", "东风", "东南风", "南风", "西南风", "西风", "西北风"]
    return f"{dirs[int((ang + 22.5) // 45) % 8]} {sp:.1f} m/s"


def _monthly_series(arr):
    """12 monthly values as plain floats.

    Unknown stays unknown: non-finite / unreadable entries become None (never 0).
    """
    out = []
    for v in np.asarray(arr).reshape(-1)[:12]:
        try:
            f = float(v)
        except (TypeError, ValueError):
            out.append(None)
            continue
        out.append(round(f, 2) if math.isfinite(f) else None)
    return out


def _uuz_annual(payload, key):
    """Annual mean from an uuz payload, or None when unknown."""
    if not payload:
        return None
    v = payload.get(key)
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return round(f, 2) if math.isfinite(f) else None


def _sample_engine_grid(field, lon, lat, We, He):
    """Bilinear sample of an engine-grid field at (lon, lat).

    Unknown (NaN) never becomes 0: when the 4 neighbours are not finite the
    nearest finite one is used, otherwise None is returned.
    """
    if field is None:
        return None
    arr = np.asarray(field, dtype=np.float32)
    if arr.ndim == 3:
        vals = [_sample_engine_grid(arr[m], lon, lat, We, He)
                for m in range(arr.shape[0])]
        finite = [v for v in vals if v is not None]
        if not finite:
            return None
        return float(np.mean(finite))
    if arr.ndim != 2 or arr.shape != (He, We):
        return None
    lon = ((float(lon) + 180.0) % 360.0) - 180.0
    lat = max(-90.0, min(90.0, float(lat)))
    u = (lon + 180.0) / 360.0 * We - 0.5
    v = (90.0 - lat) / 180.0 * He - 0.5
    x0 = int(math.floor(u))
    y0 = int(math.floor(v))
    tx = u - x0
    ty = v - y0
    x0m = x0 % We
    x1 = (x0 + 1) % We
    y0m = max(0, min(He - 1, y0))
    y1 = max(0, min(He - 1, y0 + 1))
    c00 = float(arr[y0m, x0m]); c10 = float(arr[y0m, x1])
    c01 = float(arr[y1, x0m]);  c11 = float(arr[y1, x1])
    if not all(math.isfinite(c) for c in (c00, c10, c01, c11)):
        for (yy, xx) in ((y0m, x0m), (y0m, x1), (y1, x0m), (y1, x1)):
            v2 = float(arr[yy, xx])
            if math.isfinite(v2):
                return v2
        return None
    top = c00 * (1.0 - tx) + c10 * tx
    bot = c01 * (1.0 - tx) + c11 * tx
    return float(top * (1.0 - ty) + bot * ty)


def _river_mask_cached(project, dilate=2):
    """River raster mask cached per (dilate, river_version) so probes stay ms-fast."""
    cache = getattr(project, "_river_mask_cache", None)
    if cache is None:
        cache = {}
        try:
            project._river_mask_cache = cache
        except Exception:
            pass
    key = (int(dilate), int(project.state.get("river_version", 0)))
    if key not in cache:
        from .terrain import river_raster_mask
        cache[key] = river_raster_mask(project, dilate=dilate)
        if len(cache) > 4:
            cache.clear()
    return cache[key]


def explain_point(project, lon, lat, uuz_payload=None):
    """Combine local high-res downscaled fields with an optional engine payload.

    Caliber rule (one source per number): the headline numbers (annual temp /
    precip, coldest / hottest month) and the composed explanation text always
    come from the studio-side local high-resolution downscale - the very same
    numbers the map tiles use. Engine values are only exposed as an explicitly
    labelled reference (uuz_annual_* + caliber_note), never silently mixed in.
    """
    lon = ((float(lon) + 180.0) % 360.0) - 180.0
    lat = max(-89.9, min(89.9, float(lat)))
    H, W = project.height, project.width
    x = int(min(W - 1, max(0, math.floor((lon + 180.0) / 360.0 * W))))
    y = int(min(H - 1, max(0, math.floor((90.0 - lat) / 180.0 * H))))
    d = derive_climate(project)
    elevation = float(project.dem[y, x])
    is_land = elevation > project.sea_level_m
    payload = uuz_payload or {}
    result = {
        "lon": round(lon, 4), "lat": round(lat, 4),
        "pixel": [x, y],
        "elevation_m": round(elevation, 1),
        "is_land": bool(is_land),
        "surface": "陆地" if is_land else "海洋",
        "explain_source": "uuz-explain" if uuz_payload else "local-fallback",
        "uuz_explanation": payload.get("explanation"),
        "uuz_explanation_note": None,
        # ---- caliber bookkeeping ----------------------------------------
        # headline numbers = local downscale; engine numbers = labelled reference
        "annual_source": "local-downscale",
        "annual_source_note": "本地降尺度口径（与地图瓦片一致）",
        "uuz_annual_temp_c": _uuz_annual(payload, "annual_temp_c"),
        "uuz_annual_precip_mm": _uuz_annual(payload, "annual_precip_mm"),
        "caliber_note": None,
        "snow_water_equivalent_mm": None,
        "snow_water_equivalent_note": None,
        "local_winter_wind": None,
        "local_summer_wind": None,
        "soil_moisture": None,
        "soil_note": None,
        "climate_code": None,
        "climate_name": None,
        "climate_color": None,
        "annual_temp_c": None,
        "annual_precip_mm": None,
        "coldest_month_c": None,
        "hottest_month_c": None,
        "winter_wind": payload.get("winter_wind"),
        "summer_wind": payload.get("summer_wind"),
        "ocean_distance_note": payload.get("ocean_distance_note"),
        "rain_shadow": payload.get("rain_shadow"),
        "override_note": None,
        "uuz_temps": payload.get("annual_temp_c"),
        "uuz_precip": payload.get("annual_precip_mm"),
        # ---- 12-month series (studio-side backward-compatible fill for the SVG climograph) ----
        "monthly_temp_c": None,
        "monthly_precip_mm": None,
        "has_monthly": False,
        "climate_available": False,
    }
    if d is None:
        # no climate field: fall back to annual-only means when the backend still reports them
        _ut = result["uuz_annual_temp_c"]
        _up = result["uuz_annual_precip_mm"]
        if _ut is not None:
            result["annual_temp_c"] = _ut
            result["climate_available"] = True
        if _up is not None:
            result["annual_precip_mm"] = _up
            result["climate_available"] = True
        if _ut is not None or _up is not None:
            result["annual_source"] = "uuz-explain"
            result["annual_source_note"] = "引擎粗网格口径（本地尚无降尺度气候场）"
    if d is not None:
        idx = int(d["classes"][y, x])
        if idx < len(PEEL_CLASSES):
            code, name, color = PEEL_CLASSES[idx]
            result["climate_code"] = code
            result["climate_name"] = name
            result["climate_color"] = color
        t = d["temp_surface"][:, y, x]
        p = d["precip"][:, y, x]
        result["annual_temp_c"] = round(float(np.nanmean(t)), 2)
        result["annual_precip_mm"] = round(float(np.nansum(p)), 1)
        result["annual_source"] = "local-downscale"
        result["annual_source_note"] = "本地降尺度口径（与地图瓦片一致）"
        result["monthly_temp_c"] = _monthly_series(t)
        result["monthly_precip_mm"] = _monthly_series(p)
        result["has_monthly"] = True
        result["climate_available"] = True
        result["coldest_month_c"] = round(float(np.nanmin(t)), 2)
        result["hottest_month_c"] = round(float(np.nanmax(t)), 2)
        if is_land:
            soil = d["soil_mean"][y, x]
            if np.isfinite(soil):
                result["soil_moisture"] = round(float(soil), 3)
            # river irrigation effect estimate: compare soil with nearby non-river baseline
            mask = _river_mask_cached(project, dilate=2)
            yy0, yy1 = max(0, y - 12), min(H, y + 13)
            xx0, xx1 = max(0, x - 12), min(W, x + 13)
            local_river = bool(mask[yy0:yy1, xx0:xx1].any())
            result["river_influence"] = local_river
            if local_river:
                result["soil_note"] = "邻近手绘河道，灌溉增湿效应显著"
            else:
                result["soil_note"] = "远离河网，土壤湿度主要受降水控制"
        # override note
        notes = []
        for ov in d.get("overrides", []):
            try:
                olon = float(ov.get("lon", 0)); olat = float(ov.get("lat", 0))
                rad = max(0.5, float(ov.get("radius_deg", 6)))
                dx = ((lon - olon + 180) % 360 - 180) * math.cos(math.radians(lat))
                dy = lat - olat
                if math.hypot(dx, dy) <= rad:
                    notes.append(ov.get("label") or ov.get("note") or "手动气候覆写")
            except Exception:
                pass
        if notes:
            result["override_note"] = "；".join(notes)
    # ---- engine-grid sampling: optional SWE + local wind directions ----
    fields = (d or {}).get("fields") or {}
    We = int(fields.get("W") or 0)
    He = int(fields.get("H") or 0)
    if We and He:
        swe = fields.get("snow_water_equivalent_mm")
        if swe is not None:
            sw = _sample_engine_grid(swe, lon, lat, We, He)
            if sw is not None:
                monthly = np.asarray(swe).ndim == 3
                result["snow_water_equivalent_mm"] = round(float(sw), 2)
                result["snow_water_equivalent_note"] = "引擎网格 %d×%d%s" % (
                    We, He, " · 12 月平均" if monthly else "")
        wu = fields.get("wind_u")
        wv = fields.get("wind_v")
        if wu is not None and wv is not None:
            wu = np.asarray(wu, dtype=np.float32)
            wv = np.asarray(wv, dtype=np.float32)
            if wu.ndim == 3 and wu.shape[0] >= 7:
                ju = _sample_engine_grid(wu[0], lon, lat, We, He)
                jv = _sample_engine_grid(wv[0], lon, lat, We, He)
                lu = _sample_engine_grid(wu[6], lon, lat, We, He)
                lv = _sample_engine_grid(wv[6], lon, lat, We, He)
                if ju is not None and jv is not None:
                    result["local_winter_wind"] = _wind_name(ju, jv)
                if lu is not None and lv is not None:
                    result["local_summer_wind"] = _wind_name(lu, lv)
    # ---- caliber reconciliation (same coordinate, two sampling grids) ----
    if result["uuz_annual_temp_c"] is not None or result["uuz_annual_precip_mm"] is not None:
        parts = []
        if result["uuz_annual_temp_c"] is not None:
            parts.append("年均温 %s°C" % result["uuz_annual_temp_c"])
        if result["uuz_annual_precip_mm"] is not None:
            parts.append("年降水 %s mm" % result["uuz_annual_precip_mm"])
        note = "引擎粗网格口径：" + "、".join(parts)
        lp = result["annual_precip_mm"]
        up = result["uuz_annual_precip_mm"]
        if lp is not None and up:
            note += "（本地降尺度 %s mm，差 %+.1f%%：本地含高程订正与地形雨影修正）" % (
                lp, (float(lp) - float(up)) / float(up) * 100.0)
        result["caliber_note"] = note
        if payload.get("explanation"):
            result["uuz_explanation_note"] = "引擎粗网格口径原文"
    # ---- composed explanation: always the local caliber, so the card headline
    #      and this text can never disagree on the same coordinate ----
    if is_land:
        base_text = (f"海拔 {elevation:.0f} m 的陆地格；年均温 {result['annual_temp_c']}°C、"
                     f"年降水 {result['annual_precip_mm']} mm"
                     f"（{result['annual_source_note']}），"
                     f"按 Peel 30 类判定为 {result['climate_code'] or '—'} {result['climate_name'] or ''}。")
    else:
        base_text = (f"海洋格，海表温度取自 uuz SST（年均 {result['annual_temp_c']}°C），"
                     "陆地气温不向海面插值。")
    if result["soil_moisture"] is not None:
        base_text += f" 土壤湿度 {result['soil_moisture']:.2f}（{result['soil_note']}）。"
    if result["override_note"]:
        base_text += f" 已叠加手动覆写：{result['override_note']}。"
    if result["local_winter_wind"]:
        base_text += (f" 1月风向 {result['local_winter_wind']}，"
                      f"7月风向 {result['local_summer_wind']}（引擎网格）。")
    if result["snow_water_equivalent_mm"] is not None:
        base_text += f" 积雪水当量 {result['snow_water_equivalent_mm']} mm。"
    result["explanation"] = base_text
    return result
