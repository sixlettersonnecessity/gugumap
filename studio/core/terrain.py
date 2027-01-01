# -*- coding: utf-8 -*-
"""Terrain generation, sculpting brushes, rivers, shared width law, orogeny."""
import hashlib
import math
from pathlib import Path

import numpy as np

from .constants import (ELEVATION_RGB, RIVER_TIER_WIDTH, river_width_px)
from .project import validate_river_collection


# --------------------------------------------------------------------------
# Procedural terrain (periodic in longitude, arbitrary width/height)
# --------------------------------------------------------------------------
def _value_noise_periodic_x(width, height, freq_x, freq_y, rng):
    fx = max(2, int(freq_x))
    fy = max(1, int(freq_y))
    g = rng.random((fy + 1, fx), dtype=np.float32)
    u = (np.arange(width, dtype=np.float32) + 0.5) / width * fx
    ix = np.floor(u).astype(np.int32) % fx
    tx = (u - np.floor(u)).astype(np.float32)
    ix1 = (ix + 1) % fx
    v = np.linspace(0.0, float(fy), height, endpoint=True, dtype=np.float32)
    iy = np.floor(v).astype(np.int32)
    iy = np.clip(iy, 0, fy - 1)
    ty = (v - iy).astype(np.float32)[:, None]
    g00 = g[iy][:, ix]
    g10 = g[iy][:, ix1]
    g01 = g[iy + 1][:, ix]
    g11 = g[iy + 1][:, ix1]
    top = g00 * (1 - tx)[None, :] + g10 * tx[None, :]
    bot = g01 * (1 - tx)[None, :] + g11 * tx[None, :]
    return top * (1 - ty) + bot * ty


def fractal_noise(width, height, seed=1, octaves=5, base_fx=4, base_fy=2):
    rng = np.random.default_rng(int(seed) & 0xFFFFFFFF)
    out = np.zeros((height, width), dtype=np.float32)
    amp = 1.0
    total = 0.0
    fx, fy = int(base_fx), int(base_fy)
    for _ in range(int(octaves)):
        out += amp * _value_noise_periodic_x(width, height, fx, fy, rng)
        total += amp
        amp *= 0.52
        fx *= 2
        fy *= 2
    return out / max(total, 1e-6)


def generate_procedural(width, height, seed=20270101):
    """Generate a generic, geologically plausible world (no Gross lore)."""
    width, height = int(width), int(height)
    seed = int(seed) & 0x7FFFFFFF
    big = fractal_noise(width, height, seed=seed, octaves=4, base_fx=3, base_fy=2)
    mid = fractal_noise(width, height, seed=seed + 71, octaves=5, base_fx=6, base_fy=3)
    fine = fractal_noise(width, height, seed=seed + 193, octaves=4, base_fx=18, base_fy=9)
    detail = fractal_noise(width, height, seed=seed + 811, octaves=3, base_fx=44, base_fy=22)
    ridge_src = fractal_noise(width, height, seed=seed + 419, octaves=4, base_fx=8, base_fy=4)
    ridge = (1.0 - np.abs(2.0 * ridge_src - 1.0)) ** 2.0
    ridge_hi = (1.0 - np.abs(2.0 * fractal_noise(width, height, seed=seed + 977, octaves=3, base_fx=22, base_fy=11) - 1.0)) ** 1.6

    field = 0.52 * big + 0.34 * mid + 0.14 * fine
    # gentle bias to keep a little more land in temperate belts
    y = np.linspace(-1.0, 1.0, height, dtype=np.float32)
    belt = (1.0 - y * y)[:, None]
    field = field + 0.035 * belt
    thr = float(np.quantile(field, 0.64))  # ~36% land
    rel = field - thr
    land = rel > 0.0
    span_hi = max(1e-5, float(field.max() - thr))
    span_lo = max(1e-5, float(thr - field.min()))
    land_norm = np.clip(rel / span_hi, 0.0, 1.0)
    ocean_norm = np.clip(-rel / span_lo, 0.0, 1.0)
    elev_land = (land_norm ** 1.05) * 3100.0 + 15.0
    # mountain belts on interior land
    interior = np.clip((elev_land - 300.0) / 1700.0, 0.0, 1.0)
    elev_land += (ridge ** 1.5) * 1650.0 * interior
    elev_land += ridge_hi * 420.0 * interior * (0.35 + 0.65 * ridge)
    elev_land += (fine - 0.5) * 300.0 * interior
    elev_land += (detail - 0.5) * 520.0 * interior
    elev_ocean = -(60.0 + (ocean_norm ** 0.62) * 5200.0) + (fine - 0.5) * 150.0 + (detail - 0.5) * 260.0 * (0.3 + ocean_norm)
    dem = np.where(land, elev_land, elev_ocean).astype(np.float32)
    dem = np.clip(dem, -9000.0, 9000.0)
    # guarantee both ocean and land exist for very small grids
    if not (dem > 0).any():
        dem[height // 2, width // 2] = 500.0
    if not (dem <= 0).any():
        dem[0, 0] = -1200.0
    return dem.astype(np.float32)


def dem_checksum(dem):
    return hashlib.sha1(np.ascontiguousarray(dem, dtype="<f4").tobytes()).hexdigest()


# --------------------------------------------------------------------------
# Shading / colour
# --------------------------------------------------------------------------
def elevation_rgb(dem):
    stops_m = np.array([s[0] for s in ELEVATION_RGB], dtype=np.float32)
    cols = np.array([s[1] for s in ELEVATION_RGB], dtype=np.float32)
    d = np.clip(dem, stops_m[0], stops_m[-1])
    out = np.empty(dem.shape + (3,), dtype=np.float32)
    for c in range(3):
        out[..., c] = np.interp(d, stops_m, cols[:, c])
    return out


def hillshade(dem, dx_m=1.0, dy_m=1.0, exaggeration=1.0, az_deg=315.0, alt_deg=45.0):
    """Standard hillshade; returns 0..1 float32. Caller may render with margins."""
    arr = np.asarray(dem, dtype=np.float32)
    if arr.shape[0] < 2 or arr.shape[1] < 2:
        return np.full(arr.shape, 0.6, dtype=np.float32)
    gy, gx = np.gradient(arr)
    sx = (gx / max(dx_m, 1e-6)) * float(exaggeration)
    sy = (gy / max(dy_m, 1e-6)) * float(exaggeration)
    nx = -sx
    ny = sy  # +row is south; normal north component is +sy? (choose consistent)
    nz = np.ones_like(nx)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    nx *= inv; ny *= inv; nz *= inv
    az = math.radians(az_deg)
    alt = math.radians(alt_deg)
    lx = math.sin(az) * math.cos(alt)
    ly = math.cos(az) * math.cos(alt)
    lz = math.sin(alt)
    dot = nx * lx + ny * ly + nz * lz
    return np.clip(0.5 + 0.5 * dot, 0.0, 1.0).astype(np.float32)


def terrain_rgb(dem, shade=None, ocean_boost=0.0):
    rgb = elevation_rgb(dem)
    if shade is not None:
        s = np.clip(shade, 0.0, 1.0)
        # land gets strong shading, ocean subtle
        is_land = (dem > 0.0).astype(np.float32)
        factor = 0.42 + 0.95 * s
        factor = factor * (0.28 * is_land + 0.72) + (0.72 * is_land * (factor - (0.28 * is_land + 0.72)) * 0.0)
        rgb *= factor[..., None]
    return np.clip(rgb, 0.0, 255.0).astype(np.uint8)


# --------------------------------------------------------------------------
# River geometry helpers
# --------------------------------------------------------------------------
def simplify_line(points, tolerance=0.18):
    """Douglas-Peucker simplification on [lon,lat] points."""
    pts = [(float(p[0]), float(p[1])) for p in points if p is not None]
    if len(pts) <= 2:
        return pts
    tol = float(tolerance)

    def dp(seg):
        if len(seg) <= 2:
            return seg
        ax, ay = seg[0]
        bx, by = seg[-1]
        dx, dy = bx - ax, by - ay
        den = math.hypot(dx, dy)
        best_i, best_d = 0, -1.0
        for i in range(1, len(seg) - 1):
            px, py = seg[i]
            if den < 1e-12:
                d = math.hypot(px - ax, py - ay)
            else:
                d = abs(dy * px - dx * py + bx * ay - by * ax) / den
            if d > best_d:
                best_i, best_d = i, d
        if best_d > tol:
            left = dp(seg[:best_i + 1])
            right = dp(seg[best_i:])
            return left[:-1] + right
        return [seg[0], seg[-1]]

    out = dp(pts)
    if len(out) < 2:
        out = [pts[0], pts[-1]]
    return out


def chaikin(points, iterations=2, closed=False):
    pts = [(float(p[0]), float(p[1])) for p in points]
    if len(pts) < 3:
        return pts
    for _ in range(int(iterations)):
        new = []
        if not closed:
            new.append(pts[0])
        n = len(pts)
        for i in range(n if closed else n - 1):
            p0 = pts[i]
            p1 = pts[(i + 1) % n]
            new.append((0.75 * p0[0] + 0.25 * p1[0], 0.75 * p0[1] + 0.25 * p1[1]))
            new.append((0.25 * p0[0] + 0.75 * p1[0], 0.25 * p0[1] + 0.75 * p1[1]))
        if not closed:
            new.append(pts[-1])
        pts = new
    return pts


def smooth_river_points(points, tolerance=0.18, iterations=2):
    """Simplify then Chaikin smooth; clamps to lon/lat bounds."""
    simp = simplify_line(points, tolerance=tolerance)
    sm = chaikin(simp, iterations=iterations, closed=False)
    out = []
    for lon, lat in sm:
        lon = ((lon + 180.0) % 360.0) - 180.0 if abs(lon) > 180.0 else lon
        out.append([round(max(-180.0, min(180.0, lon)), 6),
                    round(max(-90.0, min(90.0, lat)), 6)])
    if len(out) < 2:
        out = [[float(points[0][0]), float(points[0][1])],
               [float(points[-1][0]), float(points[-1][1])]] if points else out
    return out


def polyline_length_deg(points):
    total = 0.0
    for a, b in zip(points[:-1], points[1:]):
        dx = (float(b[0]) - float(a[0])) * math.cos(math.radians((float(a[1]) + float(b[1])) * 0.5))
        dy = float(b[1]) - float(a[1])
        total += math.hypot(dx, dy)
    return total


def _dist_point_to_polyline_deg(lon, lat, coords):
    best = 1e9
    cl = math.cos(math.radians(lat))
    for a, b in zip(coords[:-1], coords[1:]):
        ax, ay = float(a[0]) * cl, float(a[1])
        bx, by = float(b[0]) * cl, float(b[1])
        px, py = float(lon) * cl, float(lat)
        dx, dy = bx - ax, by - ay
        den = dx * dx + dy * dy
        if den < 1e-12:
            t = 0.0
        else:
            t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / den))
        d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
        if d < best:
            best = d
    return best


def _next_river_id(rivers):
    used = set()
    for f in rivers.get("features", []):
        used.add((f.get("properties") or {}).get("river_id"))
    n = 1
    while True:
        rid = f"river_{n:03d}"
        if rid not in used:
            return rid
        n += 1


def add_river(project, points, tier=1, width_scale=1.0, name=None,
              source_type="manual", simplify=True, smooth=True):
    tier = int(tier)
    if tier not in (1, 2, 3):
        raise ValueError("tier must be 1/2/3")
    pts = [[float(p[0]), float(p[1])] for p in points]
    if len(pts) < 2:
        raise ValueError("need at least 2 points")
    if simplify or smooth:
        pts = smooth_river_points(pts, tolerance=0.18 if simplify else 0.0,
                                  iterations=2 if smooth else 0)
    rivers = project.load_rivers()
    rid = _next_river_id(rivers)
    seq = int(project.state.get("river_seq", 0)) + 1
    project.state["river_seq"] = seq
    feat = {
        "type": "Feature",
        "properties": {
            "river_id": rid,
            "name": name or f"手绘河 {seq:03d}",
            "tier": tier,
            "width_scale": float(width_scale),
            "source_type": source_type,
        },
        "geometry": {"type": "LineString", "coordinates": pts},
    }
    rivers["features"].append(feat)
    validate_river_collection(rivers)
    project.save_rivers(rivers)
    return feat


def redraw_river(project, river_id, points, width_scale=None, simplify=True, smooth=True):
    rivers = project.load_rivers()
    target = None
    for f in rivers.get("features", []):
        if (f.get("properties") or {}).get("river_id") == river_id:
            target = f
            break
    if target is None:
        raise KeyError(f"river not found: {river_id}")
    pts = [[float(p[0]), float(p[1])] for p in points]
    if len(pts) < 2:
        raise ValueError("need at least 2 points")
    if simplify or smooth:
        pts = smooth_river_points(pts, tolerance=0.18 if simplify else 0.0,
                                  iterations=2 if smooth else 0)
    old_props = dict(target.get("properties") or {})
    target["geometry"] = {"type": "LineString", "coordinates": pts}
    # preserve river_id, name, tier; update width_scale / geometry; mark manual
    old_props["width_scale"] = float(width_scale) if width_scale is not None else float(old_props.get("width_scale", 1.0))
    old_props["source_type"] = "manual"
    old_props["tier"] = int(old_props.get("tier", 2))
    target["properties"] = old_props
    validate_river_collection(rivers)
    project.save_rivers(rivers)
    return target


def erase_rivers(project, eraser_points, radius_deg):
    rivers = project.load_rivers()
    kept = []
    changed = 0
    for f in rivers.get("features", []):
        coords = f["geometry"]["coordinates"]
        new_coords = []
        removed_any = False
        for pt in coords:
            hit = False
            for ep in eraser_points:
                dx = (float(pt[0]) - float(ep[0])) * math.cos(math.radians(float(pt[1])))
                dy = float(pt[1]) - float(ep[1])
                if abs(dx) <= radius_deg and abs(dy) <= radius_deg and math.hypot(dx, dy) <= radius_deg:
                    hit = True
                    break
            if hit:
                removed_any = True
            else:
                new_coords.append(pt)
        if removed_any:
            changed += 1
        if len(new_coords) >= 2:
            f["geometry"]["coordinates"] = new_coords
            kept.append(f)
        else:
            # whole feature removed
            changed += 1
    if changed:
        rivers["features"] = kept
        validate_river_collection(rivers)
        project.save_rivers(rivers)
    return {"changed": changed > 0, "removed_or_trimmed": changed,
            "remaining": len(rivers.get("features", []))}


def move_river_node(project, river_id, index, lon, lat, proportional=True):
    rivers = project.load_rivers()
    target = None
    for f in rivers.get("features", []):
        if (f.get("properties") or {}).get("river_id") == river_id:
            target = f
            break
    if target is None:
        raise KeyError(f"river not found: {river_id}")
    coords = target["geometry"]["coordinates"]
    idx = int(index)
    if idx < 0 or idx >= len(coords):
        raise IndexError("node index out of range")
    old_lon, old_lat = float(coords[idx][0]), float(coords[idx][1])
    nlon, nlat = float(lon), float(lat)
    dlon, dlat = nlon - old_lon, nlat - old_lat

    def clamp_pt(p):
        return [max(-180.0, min(180.0, float(p[0]))),
                max(-90.0, min(90.0, float(p[1])))]

    coords[idx] = clamp_pt([nlon, nlat])
    if proportional:
        for off, weight in ((1, 0.55), (-1, 0.55), (2, 0.25), (-2, 0.25)):
            j = idx + off
            if 0 <= j < len(coords):
                # endpoints move less to keep river mouth/source stable
                w = weight * (0.5 if j in (0, len(coords) - 1) else 1.0)
                p = coords[j]
                coords[j] = clamp_pt([float(p[0]) + dlon * w, float(p[1]) + dlat * w])
    validate_river_collection(rivers)
    project.save_rivers(rivers)
    return target


def clear_auto_rivers(project):
    rivers = project.load_rivers()
    before = len(rivers.get("features", []))
    rivers["features"] = [f for f in rivers.get("features", [])
                          if (f.get("properties") or {}).get("source_type") != "auto_d8"]
    removed = before - len(rivers["features"])
    if removed:
        project.save_rivers(rivers)
    return {"removed": removed, "remaining": len(rivers["features"])}


# --------------------------------------------------------------------------
# D8 automatic rivers (Priority-Flood depression fill + steepest descent)
# --------------------------------------------------------------------------
def priority_flood_fill(dem, ocean):
    """Barnes et al. Priority-Flood: raise pits to their spill elevation so
    every land cell has a strictly descending path to the ocean / map edge.
    Pure Python heapq; ~2-4 s on 1024x560."""
    import heapq
    H, W = dem.shape
    filled = dem.astype(np.float64).copy()
    visited = np.zeros((H, W), dtype=bool)
    eps = 1e-3
    heap = []
    oy, ox = np.nonzero(ocean)
    for y, x in zip(oy.tolist(), ox.tolist()):
        visited[y, x] = True
        heap.append((float(filled[y, x]), y * W + x))
    # polar rows act as outlets for land touching the top/bottom edge
    for x in range(W):
        for y in (0, H - 1):
            if not visited[y, x]:
                visited[y, x] = True
                heap.append((float(filled[y, x]), y * W + x))
    heapq.heapify(heap)
    offs = ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1))
    push = heapq.heappush
    pop = heapq.heappop
    flat = filled.ravel()
    vis = visited.ravel()
    while heap:
        level, idx = pop(heap)
        y, x = divmod(idx, W)
        for dy, dx in offs:
            ny = y + dy
            if ny < 0 or ny >= H:
                continue
            nx = (x + dx) % W
            nidx = ny * W + nx
            if vis[nidx]:
                continue
            vis[nidx] = True
            h = flat[nidx]
            if h <= level:
                h = level + eps
                flat[nidx] = h
            push(heap, (h, nidx))
    return filled


def auto_d8_rivers(project, threshold=None, max_rivers=48):
    dem = project.dem.astype(np.float64)
    H, W = dem.shape
    sea = float(project.sea_level_m)
    ocean = dem <= sea
    # fill pits first so flow directions reach the sea instead of dying in bowls
    flow_dem = priority_flood_fill(dem, ocean)
    # neighbours (dy, dx, distance)
    best_slope = np.zeros((H, W), dtype=np.float64)
    downstream = np.full((H, W), -1, dtype=np.int64)
    idx_grid = np.arange(H * W, dtype=np.int64).reshape(H, W)
    offsets = [(-1, -1, 1.4142), (-1, 0, 1.0), (-1, 1, 1.4142),
               (0, -1, 1.0), (0, 1, 1.0),
               (1, -1, 1.4142), (1, 0, 1.0), (1, 1, 1.4142)]
    for dy, dx, dist in offsets:
        ny = np.clip(np.arange(H) + dy, 0, H - 1)
        nx = (np.arange(W) + dx) % W
        cand = flow_dem[np.ix_(ny, nx)]
        drop = (flow_dem - cand) / dist
        valid = (drop > best_slope) & (~ocean)
        best_slope[valid] = drop[valid]
        downstream[valid] = idx_grid[np.ix_(ny, nx)][valid]
    # any cell with no lower neighbor drains to itself (sink) -> stop
    acc = np.ones(H * W, dtype=np.float64)
    dem_flat = flow_dem.ravel()
    ds_flat = downstream.ravel()
    order = np.argsort(dem_flat)[::-1]
    for cell in order:
        nxt = ds_flat[cell]
        if nxt >= 0:
            acc[nxt] += acc[cell]
    if threshold is None:
        threshold = max(35.0, (W * H) / 2600.0)
    acc2 = acc.reshape(H, W)
    selected = (acc2 >= threshold) & (~ocean)
    # heads: selected cells with no selected upstream neighbor
    has_up = np.zeros((H, W), dtype=bool)
    ds_grid = downstream
    sel_flat = selected.ravel()
    for cell in np.nonzero(sel_flat)[0]:
        nxt = ds_flat[cell]
        if nxt >= 0 and sel_flat[nxt]:
            has_up.ravel()[nxt] = True
    heads = np.argwhere(selected & (~has_up))
    # sort heads by accumulated flow descending; take biggest
    head_list = sorted(heads.tolist(), key=lambda yx: -acc2[yx[0], yx[1]])[:max_rivers * 3]
    lines = []
    for hy, hx in head_list:
        cy, cx = int(hy), int(hx)
        pts = []
        acc_peak = float(acc2[cy, cx])
        guard = 0
        seen = set()
        while guard < W * 2 + H:
            guard += 1
            key = cy * W + cx
            if key in seen:
                break
            seen.add(key)
            pts.append([-180.0 + (cx + 0.5) / W * 360.0,
                        90.0 - (cy + 0.5) / H * 180.0])
            nxt = int(ds_flat[key])
            if nxt < 0 or nxt in seen:
                # local sink / pit: the steepest-descent pointer died or points back
                # into an already-visited cell. Spill over the lowest unvisited
                # neighbour (depression fill approximation); seen prevents loops.
                best = None
                best_h = float(dem[cy, cx])
                for dy, dx, _dist in offsets:
                    ny0 = min(H - 1, max(0, cy + dy))
                    nx0 = (cx + dx) % W
                    if ny0 * W + nx0 in seen:
                        continue
                    h = float(dem[ny0, nx0])
                    if best is None or h < best_h:
                        best_h = h
                        best = (ny0, nx0)
                if best is None:
                    break
                if ocean[best[0], best[1]]:
                    pts.append([-180.0 + (best[1] + 0.5) / W * 360.0,
                                90.0 - (best[0] + 0.5) / H * 180.0])
                    break
                cy, cx = best
                continue
            ny, nx = divmod(nxt, W)
            acc_peak = max(acc_peak, float(acc2[ny, nx]))
            if ocean[ny, nx]:
                pts.append([-180.0 + (nx + 0.5) / W * 360.0,
                            90.0 - (ny + 0.5) / H * 180.0])
                break
            if not selected[ny, nx]:
                break
            cy, cx = ny, nx
        if len(pts) >= 4:
            span = max(abs(pts[0][0] - pts[-1][0]), abs(pts[0][1] - pts[-1][1]))
            if span < 1.2:
                continue
            # simplify lightly to keep vectors compact
            simp = simplify_line(pts, tolerance=0.08)
            sm = chaikin(simp, iterations=1)
            simp = [[round(p[0], 5), round(p[1], 5)] for p in sm]
            if len(simp) >= 3:
                lines.append((acc_peak, simp))
        if len(lines) >= max_rivers:
            break
    # deduplicate/merge overlaps not required for demo; sort by acc
    lines.sort(key=lambda t: -t[0])
    features = []
    for i, (peak, pts) in enumerate(lines[:max_rivers]):
        if peak >= threshold * 18:
            tier = 1
        elif peak >= threshold * 5:
            tier = 2
        else:
            tier = 3
        features.append({
            "type": "Feature",
            "properties": {
                "river_id": f"auto_{i + 1:03d}",
                "name": f"自动河 {i + 1:03d}",
                "tier": tier,
                "width_scale": 1.0,
                "source_type": "auto_d8",
            },
            "geometry": {"type": "LineString", "coordinates": pts},
        })
    rivers = project.load_rivers()
    manual = [f for f in rivers.get("features", [])
              if (f.get("properties") or {}).get("source_type") != "auto_d8"]
    manual.extend(features)
    out = {"type": "FeatureCollection", "features": manual}
    validate_river_collection(out)
    project.save_rivers(out)
    return out


# --------------------------------------------------------------------------
# River mask / orogeny
# --------------------------------------------------------------------------
def river_raster_mask(project, rivers=None, dilate=0):
    H, W = project.height, project.width
    mask = np.zeros((H, W), dtype=bool)
    rivers = rivers or project.load_rivers()
    for f in rivers.get("features", []):
        coords = f["geometry"]["coordinates"]
        for a, b in zip(coords[:-1], coords[1:]):
            x0, y0 = lonlat_to_px(a[0], a[1], W, H)
            x1, y1 = lonlat_to_px(b[0], b[1], W, H)
            steps = int(max(abs(x1 - x0), abs(y1 - y0))) + 1
            if steps > 4000:
                steps = 4000
            for t in np.linspace(0.0, 1.0, steps):
                x = int(round(x0 + (x1 - x0) * t)) % W
                y = int(round(y0 + (y1 - y0) * t))
                if 0 <= y < H:
                    mask[y, x] = True
    for _ in range(int(dilate)):
        m = mask.copy()
        m[1:, :] |= mask[:-1, :]
        m[:-1, :] |= mask[1:, :]
        m[:, 1:] |= mask[:, :-1]
        m[:, :-1] |= mask[:, 1:]
        mask = m
    return mask


def lonlat_to_px(lon, lat, width, height):
    x = (float(lon) + 180.0) / 360.0 * width - 0.5
    y = (90.0 - float(lat)) / 180.0 * height - 0.5
    return x, y


def px_to_lonlat(x, y, width, height):
    lon = (float(x) + 0.5) / width * 360.0 - 180.0
    lat = 90.0 - (float(y) + 0.5) / height * 180.0
    return lon, lat


def distance_to_mask(mask):
    """Two-pass chamfer distance transform (approx Euclidean) to True cells."""
    H, W = mask.shape
    INF = 1e9
    d = np.where(mask, 0.0, INF).astype(np.float64)
    # forward
    for y in range(H):
        row = d[y]
        if y > 0:
            prev = d[y - 1]
            row[:] = np.minimum(row, prev + 1.0)
            row[1:] = np.minimum(row[1:], prev[:-1] + 1.4142)
            row[:-1] = np.minimum(row[:-1], prev[1:] + 1.4142)
        # horizontal left-to-right (vectorized prefix min not exact; loop cols)
        for x in range(1, W):
            if row[x - 1] + 1.0 < row[x]:
                row[x] = row[x - 1] + 1.0
    # backward
    for y in range(H - 1, -1, -1):
        row = d[y]
        if y < H - 1:
            nxt = d[y + 1]
            row[:] = np.minimum(row, nxt + 1.0)
            row[1:] = np.minimum(row[1:], nxt[:-1] + 1.4142)
            row[:-1] = np.minimum(row[:-1], nxt[1:] + 1.4142)
        for x in range(W - 2, -1, -1):
            if row[x + 1] + 1.0 < row[x]:
                row[x] = row[x + 1] + 1.0
    return d


def reverse_orogeny(project, strength=1.0):
    """Raise mountain belts along watershed divides inferred from rivers."""
    rivers = project.load_rivers()
    if not rivers.get("features"):
        return {"changed": False, "reason": "no rivers"}
    mask = river_raster_mask(project, rivers)
    if not mask.any():
        return {"changed": False, "reason": "empty river mask"}
    dist = distance_to_mask(mask)
    H, W = dist.shape
    # local maxima ridge detection
    pad = np.pad(dist, 1, mode="edge")
    nb_max = np.zeros_like(dist)
    for dy in (0, 1, 2):
        for dx in (0, 1, 2):
            if dy == 1 and dx == 1:
                continue
            nb_max = np.maximum(nb_max, pad[dy:dy + H, dx:dx + W])
    ridge = (dist >= nb_max - 1e-6) & (dist > 0.5)
    # widen into belts
    for _ in range(2):
        r = ridge.copy()
        r[1:, :] |= ridge[:-1, :]
        r[:-1, :] |= ridge[1:, :]
        r[:, 1:] |= ridge[:, :-1]
        r[:, :-1] |= ridge[:, 1:]
        ridge = r
    maxd = max(1.0, float(dist.max()))
    factor = np.clip((dist - 1.0) / max(1.0, maxd * 0.55), 0.0, 1.0)
    factor = factor * factor * (3.0 - 2.0 * factor)
    rng = np.random.default_rng(8317)
    noise = fractal_noise(W, H, seed=8317, octaves=4, base_fx=10, base_fy=5)
    ridged = (1.0 - np.abs(2.0 * noise - 1.0)) ** 1.5
    land = project.dem > project.sea_level_m
    add = ridge.astype(np.float32) * factor.astype(np.float32) * land.astype(np.float32)
    add *= (620.0 + 1750.0 * ridged) * float(strength)
    if float(add.max()) <= 1.0:
        return {"changed": False, "reason": "no ridge cells"}
    project.push_undo()
    project.dem = np.clip(project.dem + add, -9000.0, 9500.0).astype(np.float32)
    project.save_dem()
    project.state["terrain_version"] = int(project.state.get("terrain_version", 0)) + 1
    project.state["climate_stale"] = True
    project.save_state()
    project.invalidate_caches()
    return {"changed": True, "max_add_m": float(add.max()),
            "mean_add_m": float(add[add > 0].mean()) if (add > 0).any() else 0.0,
            "terrain_version": project.state["terrain_version"]}


# --------------------------------------------------------------------------
# Sculpt brushes
# --------------------------------------------------------------------------
BRUSH_MODES = ("raise", "flatten", "ocean", "smooth", "erase")


def apply_brush(project, lon, lat, radius_px, mode="raise", strength=0.5,
                coast_protect=True):
    mode = str(mode)
    if mode not in BRUSH_MODES:
        raise ValueError("unknown brush mode: " + mode)
    radius = float(max(1.0, min(radius_px, max(project.width, project.height) * 0.6)))
    strength = float(max(0.01, min(1.0, strength)))
    H, W = project.height, project.width
    cx, cy = lonlat_to_px(lon, lat, W, H)
    cx = cx % W
    cy = max(0.0, min(H - 1.0, cy))
    r = int(math.ceil(radius)) + 2
    y0 = max(0, int(math.floor(cy - r)))
    y1 = min(H, int(math.ceil(cy + r)) + 1)
    xs = np.arange(int(math.floor(cx - r)), int(math.ceil(cx + r)) + 1)
    xw = xs % W
    if y1 <= y0 or len(xs) == 0:
        return {"changed": False, "changed_cells": 0,
                "sculpt_count": int(project.state.get("terrain_sculpt_count", 0))}
    yy, xx = np.meshgrid(np.arange(y0, y1, dtype=np.float32),
                         xs.astype(np.float32), indexing="ij")
    dx = np.abs(xx - cx)
    dx = np.minimum(dx, W - dx)
    dy = yy - cy
    dist = np.sqrt(dx * dx + dy * dy)
    falloff = np.clip(1.0 - dist / radius, 0.0, 1.0)
    falloff = (0.5 - 0.5 * np.cos(np.pi * falloff)) * (falloff > 0.0)
    if float(falloff.max()) <= 0.0:
        return {"changed": False, "changed_cells": 0,
                "sculpt_count": int(project.state.get("terrain_sculpt_count", 0))}
    sub = project.dem[np.ix_(np.arange(y0, y1), xw)].astype(np.float64)
    sea = float(project.sea_level_m)
    if coast_protect:
        land = sub > sea
        # coastal cells: land/ocean status differs from any 4-neighbour
        boundary = np.zeros_like(land)
        boundary[1:, :] |= land[1:, :] != land[:-1, :]
        boundary[:-1, :] |= land[:-1, :] != land[1:, :]
        boundary[:, 1:] |= land[:, 1:] != land[:, :-1]
        boundary[:, :-1] |= land[:, :-1] != land[:, 1:]
        # include immediate ocean shoreline cells too
        dil = np.pad(boundary, 1, mode="edge")
        for _ in range(2):
            d = dil.copy()
            d[1:, :] |= dil[:-1, :]
            d[:-1, :] |= dil[1:, :]
            d[:, 1:] |= dil[:, :-1]
            d[:, :-1] |= dil[:, 1:]
            dil = d
        prot = dil[1:-1, 1:-1]
        falloff = falloff * (~prot)
    if float(falloff.max()) <= 0.0:
        return {"changed": False, "changed_cells": 0,
                "sculpt_count": int(project.state.get("terrain_sculpt_count", 0))}
    new = sub.copy()
    if mode == "raise":
        new = sub + 950.0 * strength * falloff
    elif mode == "ocean":
        new = sub - 1350.0 * strength * falloff
    elif mode == "flatten":
        tot = float(falloff.sum())
        target = float((sub * falloff).sum() / max(tot, 1e-9))
        # flatten also softens micro relief inside brush
        new = sub + (target - sub) * np.clip(strength * 1.25 * falloff, 0.0, 1.0)
    elif mode == "smooth":
        pad = np.pad(sub, 1, mode="edge")
        blur = (pad[:-2, :-2] + pad[:-2, 1:-1] + pad[:-2, 2:] +
                pad[1:-1, :-2] + pad[1:-1, 1:-1] + pad[1:-1, 2:] +
                pad[2:, :-2] + pad[2:, 1:-1] + pad[2:, 2:]) / 9.0
        new = sub + (blur - sub) * np.clip(strength * 1.4 * falloff, 0.0, 1.0)
    elif mode == "erase":
        base = project.load_baseline()
        base_sub = base[np.ix_(np.arange(y0, y1), xw)].astype(np.float64)
        new = sub + (base_sub - sub) * np.clip(strength * 1.1 * falloff, 0.0, 1.0)
    new = np.clip(new, -9000.0, 9500.0)
    diff = np.abs(new - sub)
    changed_cells = int((diff > 1e-4).sum())
    if changed_cells == 0:
        return {"changed": False, "changed_cells": 0,
                "sculpt_count": int(project.state.get("terrain_sculpt_count", 0))}
    project.push_undo()
    # apply via flat indices to handle wrapped x columns safely
    rows_idx = np.arange(y0, y1)[:, None]
    project.dem[rows_idx, xw[None, :]] = new.astype(np.float32)
    project.save_dem()
    project.state["terrain_sculpt_count"] = int(project.state.get("terrain_sculpt_count", 0)) + 1
    project.state["terrain_version"] = int(project.state.get("terrain_version", 0)) + 1
    project.state["climate_stale"] = True
    project.save_state()
    project.invalidate_caches()
    return {
        "changed": True,
        "changed_cells": changed_cells,
        "sculpt_count": project.state["terrain_sculpt_count"],
        "terrain_version": project.state["terrain_version"],
        "checksum": dem_checksum(project.dem),
    }
