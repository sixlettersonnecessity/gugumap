# -*- coding: utf-8 -*-
"""Terrain-hydrology derivatives for the soil & geology reasoning engine.

Clean-room NumPy implementation (no third-party or GPL source copied):

* slope (deg) and profile / plan curvature with true-latitude cos(lat) metric
  distances;
* D8 flow direction + flow accumulation, with rivers.geojson folded into the
  drainage network so hand drawn channels really collect their catchment;
* TWI  = ln(a / max(tan(slope), 1e-3))            (Beven & Kirkby 1979)
* HAND = elevation above the nearest drainage cell (river / sea) in metres
  (Nobre et al. 2011) - this reproduces real floodplains, deltas and low lying
  inundation belts instead of a fake fixed width buffer.

Everything runs on an efficient "soil working grid" (block mean of the project
DEM, default <= 560 columns) so a full world stays well below 5 seconds.
"""
import math

import numpy as np

EARTH_R = 6371008.8          # mean Earth radius (m)
DEG2RAD = math.pi / 180.0
# source label for every value derived here (data discipline, see task book)
SOURCE = "PHYS_INFERRED"


def downsample_dem(dem, max_width=560):
    """Block-mean the project DEM onto the efficient soil working grid.

    Returns (z, factor) with factor = full-res columns per working column.
    """
    dem = np.asarray(dem, dtype=np.float32)
    h, w = dem.shape
    if w <= max_width:
        return dem, 1.0
    k = int(math.ceil(w / float(max_width)))
    hh = int(math.ceil(h / float(k)))
    ph = hh * k - h
    pw = w - (w // k) * k
    if ph > 0 or pw > 0:
        dem = np.pad(dem, ((0, ph), (0, pw)), mode="edge")
    h2, w2 = dem.shape
    dem = dem[: h2 // k * k, : w2 // k * k]
    z = dem.reshape(h2 // k, k, w2 // k, k).mean(axis=(1, 3)).astype(np.float32)
    return z, float(k)


def lat_axis(h):
    """Latitude (deg, north -> south) of every working-grid row."""
    return 90.0 - (np.arange(h, dtype=np.float64) + 0.5) / h * 180.0


def metric_scales(h, w):
    """Per-row x cell size (m, cos(lat) corrected) and the y cell size (m)."""
    lat = lat_axis(h)
    dx_m = (360.0 / w) * (2 * math.pi * EARTH_R / 360.0) * np.cos(np.radians(lat))
    dy_m = (180.0 / h) * (2 * math.pi * EARTH_R / 360.0)
    return dx_m.astype(np.float64), float(dy_m), lat


def dem_metrics(z):
    """slope_deg, profile curvature, plan curvature on the working grid."""
    h, w = z.shape
    dx_m, dy_m, lat = metric_scales(h, w)
    zp = np.pad(z.astype(np.float64), 1, mode="edge")
    zx = (zp[1:-1, 2:] - zp[1:-1, :-2]) / (2.0 * dx_m[:, None])
    zy = (zp[2:, 1:-1] - zp[:-2, 1:-1]) / (2.0 * dy_m)
    zxx = (zp[1:-1, 2:] - 2.0 * z + zp[1:-1, :-2]) / (dx_m[:, None] ** 2)
    zyy = (zp[2:, 1:-1] - 2.0 * z + zp[:-2, 1:-1]) / (dy_m ** 2)
    zxy = ((zp[1:-1, 2:] - zp[1:-1, :-2] - zp[:-2, 2:] + zp[:-2, :-2])
           / (4.0 * dx_m[:, None] * dy_m))
    g2 = zx * zx + zy * zy
    slope_rad = np.arctan(np.sqrt(g2))
    safe = np.maximum(g2, 1e-12) ** 1.5
    prof = (zxx * zx * zx + 2.0 * zxy * zx * zy + zyy * zy * zy) / safe
    plan = (zxx * zy * zy - 2.0 * zxy * zx * zy + zyy * zx * zx) / safe
    land_scale = float(np.mean(dx_m * dy_m))
    # curvature per 100 m (readable magnitude, still physical)
    prof = prof * 100.0
    plan = plan * 100.0
    return {
        "slope_rad": slope_rad.astype(np.float32),
        "slope_deg": np.degrees(slope_rad).astype(np.float32),
        "curv_profile": prof.astype(np.float32),
        "curv_plan": plan.astype(np.float32),
        "dx_m": dx_m,
        "dy_m": dy_m,
        "lat": lat,
        "cell_area": np.broadcast_to((dx_m * dy_m)[:, None], (h, w)).astype(np.float64).copy(),
        "mean_cell_area": land_scale,
    }


def _river_links(project, w, h):
    """Rasterise rivers.geojson onto the working grid.

    Returns (mask, next_index) where next_index links every river cell to the
    next downstream river cell (so the channel network really collects flow).
    """
    mask = np.zeros((h, w), dtype=bool)
    nxt = np.full((h, w), -1, dtype=np.int32)
    try:
        rivers = project.load_rivers()
    except Exception:
        return mask, nxt
    feats = (rivers or {}).get("features") or []
    for f in feats:
        geom = f.get("geometry") or {}
        coords = geom.get("coordinates") or []
        pts = []
        for c in coords:
            try:
                lon = float(c[0]); lat = float(c[1])
            except Exception:
                continue
            x = int((lon + 180.0) / 360.0 * w) % w
            y = int((90.0 - lat) / 180.0 * h)
            y = max(0, min(h - 1, y))
            pts.append((y, x))
        for i, (y, x) in enumerate(pts):
            mask[y, x] = True
            if i + 1 < len(pts):
                ny, nx = pts[i + 1]
                nxt[y, x] = ny * w + nx
    return mask, nxt


def d8_receiver(z, river_mask=None, river_next=None):
    """D8 receiver (flat index) with steepest metric descent."""
    h, w = z.shape
    dx_m, dy_m, _ = metric_scales(h, w)
    zf = z.astype(np.float64).ravel()
    recv = np.full(h * w, -1, dtype=np.int32)
    best = np.full((h, w), -1e30, dtype=np.float64)
    offsets = [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]
    ys0 = np.arange(h)[:, None]
    xs0 = np.arange(w)[None, :]
    for dy, dx in offsets:
        ys = np.clip(ys0 + dy, 0, h - 1)
        xs = (xs0 + dx) % w
        zn = z[ys, xs]
        dist = np.sqrt((dx * dx_m[:, None]) ** 2 + (dy * dy_m) ** 2)
        drop = (z - zn) / np.maximum(dist, 1e-6)
        better = (drop > best) & (zn < z)
        best = np.where(better, drop, best)
        recv2 = np.where(better, ys * w + xs, recv.reshape(h, w))
        recv = recv2.ravel().astype(np.int32)
    if river_mask is not None and river_next is not None:
        # force the channel network to flow along the drawn river
        rm = river_mask.ravel()
        rn = river_next.ravel()
        idx = np.nonzero(rm)[0]
        for i in idx:
            nxt = int(rn[i])
            if nxt >= 0 and nxt != i:
                recv[i] = nxt
    return recv


def flow_accumulation(z, recv):
    """D8 contributing cell count per cell."""
    n = z.size
    acc = np.ones(n, dtype=np.float64)
    order = np.argsort(z.ravel(), kind="stable")[::-1]
    zf = z.ravel()
    for i in order:
        r = int(recv[i])
        if r >= 0:
            acc[r] += acc[i]
    return acc


def hand_field(z, recv, drain_mask):
    """Height above nearest drainage (river / sea) in metres, per cell."""
    n = z.size
    zf = z.ravel().astype(np.float64)
    drain = drain_mask.ravel()
    hand = np.zeros(n, dtype=np.float64)
    done = np.zeros(n, dtype=bool)
    order = np.argsort(zf, kind="stable")
    for i in order:
        if done[i]:
            continue
        path = []
        j = int(i)
        base = 0.0
        while True:
            if done[j]:
                base = hand[j]
                break
            if drain[j]:
                hand[j] = 0.0
                done[j] = True
                base = 0.0
                break
            r = int(recv[j])
            if r < 0:
                hand[j] = 0.0
                done[j] = True
                base = 0.0
                break
            path.append(j)
            j = r
            if len(path) > n:
                break
        run = base
        for j2 in reversed(path):
            r = int(recv[j2])
            drop = max(0.0, zf[j2] - zf[r]) if r >= 0 else 0.0
            run += drop
            hand[j2] = run
            done[j2] = True
    return hand


def hydrology(z, project=None, sea_level=0.0):
    """Full terrain-hydrology bundle on the working grid."""
    h, w = z.shape
    m = dem_metrics(z)
    river_mask, river_next = (False, None)
    if project is not None:
        river_mask, river_next = _river_links(project, w, h)
    recv = d8_receiver(z, river_mask, river_next)
    acc = flow_accumulation(z, recv)
    area = acc * m["cell_area"].ravel()
    slope_tan = np.tan(m["slope_rad"].astype(np.float64)).ravel()
    twi = np.log(area / np.maximum(slope_tan, 1e-3))
    twi = np.clip(twi, -5.0, 60.0).reshape(h, w)
    ocean = z <= sea_level
    recv2d = recv.reshape(h, w)
    drain = (river_mask | ocean | (recv2d < 0))
    hand = hand_field(z, recv, drain).reshape(h, w)
    twi = np.where(ocean, 0.0, twi).astype(np.float32)
    hand = np.where(ocean, 0.0, hand).astype(np.float32)
    m["twi"] = twi
    m["hand"] = hand
    m["flow_accum_m2"] = area.reshape(h, w).astype(np.float32)
    m["river_mask"] = river_mask
    m["ocean_mask"] = ocean
    m["receiver"] = recv
    return m


def sample_grid(arr, lon, lat, w, h):
    """Bilinear sample of a working-grid field at (lon, lat); None if unknown."""
    if arr is None:
        return None
    a = np.asarray(arr, dtype=np.float64)
    lon = ((float(lon) + 180.0) % 360.0) - 180.0
    lat = max(-90.0, min(90.0, float(lat)))
    u = (lon + 180.0) / 360.0 * w - 0.5
    v = (90.0 - lat) / 180.0 * h - 0.5
    x0 = int(math.floor(u)); y0 = int(math.floor(v))
    tx = u - x0; ty = v - y0
    x1 = (x0 + 1) % w
    y1 = max(0, min(h - 1, y0 + 1))
    x0m = x0 % w
    y0m = max(0, min(h - 1, y0))
    c00 = float(a[y0m, x0m]); c10 = float(a[y0m, x1])
    c01 = float(a[y1, x0m]); c11 = float(a[y1, x1])
    if not all(math.isfinite(c) for c in (c00, c10, c01, c11)):
        for yy, xx in ((y0m, x0m), (y0m, x1), (y1, x0m), (y1, x1)):
            v2 = float(a[yy, xx])
            if math.isfinite(v2):
                return v2
        return None
    top = c00 * (1.0 - tx) + c10 * tx
    bot = c01 * (1.0 - tx) + c11 * tx
    return float(top * (1.0 - ty) + bot * ty)


def block_mean_to(arr, out_h, out_w):
    """Block-mean a 2D/3D full-res array onto a coarser grid."""
    a = np.asarray(arr, dtype=np.float32)
    squeeze = a.ndim == 2
    if squeeze:
        a = a[None, ...]
    h, w = a.shape[-2], a.shape[-1]
    k = int(max(1, round(w / float(out_w))))
    hh = int(math.ceil(h / float(k)))
    ww = int(math.ceil(w / float(k)))
    ph = hh * k - h
    pw = ww * k - w
    if ph > 0 or pw > 0:
        a = np.pad(a, ((0, 0), (0, ph), (0, pw)), mode="edge")
    H, W = a.shape[-2], a.shape[-1]
    a = a[:, : H // k * k, : W // k * k]
    b = a.reshape(a.shape[0], H // k, k, W // k, k).mean(axis=(2, 4))
    if squeeze:
        return b[0]
    return b
