# -*- coding: utf-8 -*-
"""Import external DEM (GeoTIFF / 8-16bit PNG / Float32 .bin), Azgaar JSON,
and GeoJSON rivers / polygon heightmaps."""
import io
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from .project import (empty_lakes, empty_rivers, validate_lake_collection,
                      validate_river_collection)


def _image_to_array(im):
    if im.mode in ("I;16", "I;16B", "I;16L"):
        a = np.array(im)
        return a.astype(np.float64), False
    if im.mode == "I":
        a = np.array(im)
        return a.astype(np.float64), False
    if im.mode == "F":
        a = np.array(im)
        return a.astype(np.float64), True
    # 8-bit / RGB -> grayscale
    if im.mode not in ("L",):
        im = im.convert("L")
    a = np.array(im).astype(np.float64)
    return a, False


def decode_dem_bytes(filename, data, width=None, height=None,
                     min_m=-6000.0, max_m=8000.0, sea_level_m=0.0,
                     assume_meters=None):
    """Decode uploaded DEM file into float32 (H,W) elevation in metres."""
    name = (filename or "").lower()
    raw = bytes(data)
    is_float = False
    raw_arr = None
    if name.endswith(".bin") or name.endswith(".raw") or name.endswith(".f32"):
        if not width or not height:
            raise ValueError(".bin import requires width and height")
        w, h = int(width), int(height)
        a = np.frombuffer(raw, dtype="<f4")
        if a.size != w * h:
            raise ValueError(f".bin size mismatch: {a.size} floats != {w}*{h}")
        raw_arr = a.reshape(h, w).astype(np.float64)
        is_float = True
    else:
        raw_arr = None
        if name.endswith((".tif", ".tiff")):
            # prefer our float GeoTIFF reader (handles the Terray feed with
            # -9999 ocean NoData); map NoData back to deep ocean metres
            try:
                from .geotiff import read_geotiff_float32
                a = read_geotiff_float32(raw)
                if a.ndim == 2 and a.size >= 4:
                    a = a.astype(np.float64)
                    nod = np.isclose(a, -9999.0, atol=0.5)
                    if nod.any() and not nod.all():
                        a = np.where(nod, float(sea_level_m) - 4500.0, a)
                    raw_arr = a
                    is_float = True
            except Exception:
                raw_arr = None
        if raw_arr is None:
            im = Image.open(io.BytesIO(raw))
            raw_arr, is_float = _image_to_array(im)
        if width and height and (raw_arr.shape[1] != int(width) or raw_arr.shape[0] != int(height)):
            im2 = Image.fromarray(raw_arr.astype(np.float32), mode="F").resize(
                (int(width), int(height)), Image.Resampling.BILINEAR)
            raw_arr = np.array(im2).astype(np.float64)
    if raw_arr.ndim != 2:
        raise ValueError("DEM must be single-band 2D")
    if assume_meters is None:
        assume_meters = bool(is_float)
    if assume_meters:
        dem = raw_arr
    else:
        a = raw_arr.astype(np.float64)
        rmin = float(np.nanmin(a)); rmax = float(np.nanmax(a))
        if not math.isfinite(rmin) or not math.isfinite(rmax) or rmax <= rmin:
            dem = np.zeros_like(a)
        else:
            # if geotiff integer already looks like metres, keep it
            if assume_meters is False and rmin >= -2000 and rmax <= 9000 and rmax > 50 and name.endswith((".tif", ".tiff")):
                dem = a
            else:
                dem = float(min_m) + (a - rmin) / (rmax - rmin) * (float(max_m) - float(min_m))
    dem = np.nan_to_num(dem, nan=float(min_m), posinf=float(max_m), neginf=float(min_m))
    dem = np.clip(dem, -9000.0, 9500.0).astype(np.float32)
    return dem


def _norm_cell_vert(cell_v):
    if cell_v is None:
        return []
    if isinstance(cell_v, str):
        if not cell_v.strip():
            return []
        return [int(x) for x in cell_v.replace(" ", ",").split(",") if x.strip().lstrip("-").isdigit()]
    try:
        return [int(x) for x in cell_v]
    except Exception:
        return []


def _center_of_points(poly):
    if not poly:
        return None
    a = np.asarray(poly, dtype=np.float64)
    return float(a[:, 0].mean()), float(a[:, 1].mean())


def import_azgaar_full(data, out_width=None, out_height=None,
                       sea_level_raw=20.0, meters_per_unit=120.0, seed=1):
    """Parse Azgaar Full JSON (pack.cells.h + vertices/polygons).

    Returns dict(dem, rivers, lakes, source_width, source_height).
    """
    info = data.get("info") or {}
    params = data.get("params") or {}
    map_w = float(info.get("width") or params.get("width") or 1000.0)
    map_h = float(info.get("height") or params.get("height") or map_w * 0.5)
    if out_width is None:
        out_width = 1024
    ow = int(out_width)
    oh = int(out_height) if out_height else int(max(32, round(ow * map_h / map_w)))
    pack = data.get("pack") or {}
    cells = pack.get("cells") or {}
    verts = pack.get("vertices") or {}
    vp = verts.get("p") if isinstance(verts, dict) else None
    h_list = cells.get("h")
    if h_list is None:
        grid = data.get("grid") or {}
        gcells = grid.get("cells") or {}
        h_list = gcells.get("h")
        gw = grid.get("width") or info.get("width") or 1000
        gh = grid.get("height") or info.get("height") or 500
        if h_list is not None and cells.get("h") is None:
            # grid-only Azgaar: scalar cells laid row-major
            a = np.asarray(h_list, dtype=np.float32)
            if a.size >= 4 and int(gw) * int(gh) == a.size:
                hgrid = a.reshape(int(gh), int(gw))
            else:
                side = int(round(math.sqrt(a.size)))
                hgrid = a[:side * side].reshape(side, side)
            im = Image.fromarray(hgrid.astype(np.float32), mode="F").resize(
                (ow, oh), Image.Resampling.BILINEAR)
            hres = np.array(im, dtype=np.float32)
            dem = ((hres - float(sea_level_raw)) * float(meters_per_unit)).astype(np.float32)
            return {"dem": np.clip(dem, -9000, 9500).astype(np.float32),
                    "rivers": empty_rivers(), "lakes": empty_lakes(),
                    "source_width": int(gw), "source_height": int(gh)}
    if h_list is None:
        # fall back to GeoJSON raster if present
        if data.get("type") == "FeatureCollection":
            dem = geojson_polygons_to_dem(data, ow, oh)
            return {"dem": dem, "rivers": geojson_to_rivers(data),
                    "lakes": empty_lakes(), "source_width": ow, "source_height": oh}
        raise ValueError("Azgaar JSON missing pack.cells.h / grid.cells.h")
    hvals = np.asarray(h_list, dtype=np.float64)
    ncell = len(hvals)
    cell_polys = []
    cell_centers = []
    v_arr = None
    if vp and isinstance(vp, list) and len(vp) > 0:
        v_arr = np.asarray(vp, dtype=np.float64)
    if v_arr is not None and cells.get("v") is not None:
        cv = cells.get("v")
        for i in range(ncell):
            ids = _norm_cell_vert(cv[i]) if i < len(cv) else []
            ids = [j for j in ids if 0 <= j < len(v_arr)]
            poly = [(float(v_arr[j, 0]), float(v_arr[j, 1])) for j in ids]
            cell_polys.append(poly)
            cell_centers.append(_center_of_points(poly))
    elif cells.get("p") is not None:
        cp = cells["p"]
        for i in range(ncell):
            p = cp[i] if i < len(cp) else None
            if isinstance(p, (list, tuple)) and len(p) >= 2:
                cell_centers.append((float(p[0]), float(p[1])))
            else:
                cell_centers.append(None)
    # rasterize polygons via PIL index map
    if any(cell_polys):
        idx_img = Image.new("I", (ow, oh), 0)
        dr = ImageDraw.Draw(idx_img)
        for i, poly in enumerate(cell_polys):
            if len(poly) < 3:
                continue
            pts = [(x / map_w * ow, y / map_h * oh) for x, y in poly]
            dr.polygon(pts, fill=i + 1)
        idx = np.array(idx_img, dtype=np.int32)
        dem = np.full((oh, ow), -4500.0, dtype=np.float32)
        valid = idx > 0
        hv = np.clip((hvals - float(sea_level_raw)) * float(meters_per_unit), -9000.0, 9500.0)
        dem[valid] = hv[idx[valid] - 1].astype(np.float32)
    else:
        # nearest-centre fallback
        centers = [c for c in cell_centers if c is not None]
        if not centers:
            raise ValueError("Azgaar cells lack polygons and centres")
        cxy = np.asarray(centers, dtype=np.float32)
        dem = np.full((oh, ow), -4500.0, dtype=np.float32)
        yy, xx = np.mgrid[0:oh, 0:ow]
        px = (xx + 0.5) / ow * map_w
        py = (yy + 0.5) / oh * map_h
        pts = np.stack([px.ravel(), py.ravel()], axis=1)
        out = np.zeros(pts.shape[0], dtype=np.int32)
        for s in range(0, pts.shape[0], 4096):
            d2 = ((pts[s:s + 4096, None, :] - cxy[None, :, :]) ** 2).sum(axis=2)
            out[s:s + 4096] = d2.argmin(axis=1)
        hv = np.clip((hvals - float(sea_level_raw)) * float(meters_per_unit), -9000.0, 9500.0)
        dem = hv[out].reshape(oh, ow).astype(np.float32)
    # rivers
    rivers = empty_rivers()
    pr = pack.get("rivers") or []
    seq = 0
    if isinstance(pr, list):
        for r in pr:
            if not isinstance(r, dict):
                continue
            cells_idx = r.get("cells") or r.get("path") or []
            if isinstance(cells_idx, str):
                cells_idx = _norm_cell_vert(cells_idx)
            pts = []
            for ci in cells_idx:
                try:
                    ci = int(ci)
                except Exception:
                    continue
                if 0 <= ci < len(cell_centers) and cell_centers[ci] is not None:
                    cx, cy = cell_centers[ci]
                    pts.append([round(cx / map_w * 360.0 - 180.0, 5),
                                round(90.0 - cy / map_h * 180.0, 5)])
            # optional explicit points
            if len(pts) < 2 and isinstance(r.get("points"), list):
                for p in r["points"]:
                    if isinstance(p, (list, tuple)) and len(p) >= 2:
                        pts.append([round(float(p[0]) / map_w * 360.0 - 180.0, 5),
                                    round(90.0 - float(p[1]) / map_h * 180.0, 5)])
            if len(pts) < 2:
                continue
            seq += 1
            wf = float(r.get("widthFactor") or r.get("width") or 1.0)
            tier = 1 if wf >= 1.5 else (2 if wf >= 0.75 else 3)
            name = str(r.get("name") or f"Azgaar河 {seq:03d}")
            rivers["features"].append({
                "type": "Feature",
                "properties": {
                    "river_id": f"azgaar_{seq:03d}",
                    "name": name,
                    "tier": tier,
                    "width_scale": max(0.5, min(3.0, wf)),
                    "source_type": "auto_d8",
                },
                "geometry": {"type": "LineString", "coordinates": pts},
            })
    validate_river_collection(rivers)
    # lakes
    lakes = empty_lakes()
    pl = pack.get("lakes") or []
    if isinstance(pl, list) and v_arr is not None:
        lseq = 0
        for lk in pl:
            if not isinstance(lk, dict):
                continue
            shore = lk.get("shoreline") or lk.get("points") or []
            if isinstance(shore, str):
                shore = _norm_cell_vert(shore)
            ring = []
            for j in shore:
                try:
                    j = int(j)
                except Exception:
                    continue
                if 0 <= j < len(v_arr):
                    ring.append([round(float(v_arr[j, 0]) / map_w * 360.0 - 180.0, 5),
                                 round(90.0 - float(v_arr[j, 1]) / map_h * 180.0, 5)])
            if len(ring) >= 3:
                if ring[0] != ring[-1]:
                    ring.append(ring[0])
                lseq += 1
                lakes["features"].append({
                    "type": "Feature",
                    "properties": {"lake_id": f"lake_{lseq:03d}", "name": str(lk.get("name") or f"湖泊 {lseq}")},
                    "geometry": {"type": "Polygon", "coordinates": [ring]},
                })
        validate_lake_collection(lakes)
    return {"dem": np.clip(dem, -9000, 9500).astype(np.float32),
            "rivers": rivers, "lakes": lakes,
            "source_width": int(map_w), "source_height": int(map_h)}


def geojson_polygons_to_dem(data, width, height, base_m=-4500.0):
    im = Image.new("F", (int(width), int(height)), float(base_m))
    dr = ImageDraw.Draw(im)
    for f in data.get("features", []):
        geom = f.get("geometry") or {}
        if geom.get("type") not in ("Polygon", "MultiPolygon"):
            continue
        props = f.get("properties") or {}
        elev = props.get("elevation_m", props.get("elev", props.get("height_m")))
        if elev is None:
            continue
        elev = float(elev)
        polys = [geom.get("coordinates")] if geom.get("type") == "Polygon" else geom.get("coordinates")
        for poly in polys or []:
            if not poly:
                continue
            ring = poly[0]
            pts = [((float(p[0]) + 180.0) / 360.0 * width,
                    (90.0 - float(p[1])) / 180.0 * height) for p in ring]
            if len(pts) >= 3:
                dr.polygon(pts, fill=elev)
    return np.array(im, dtype=np.float32)


def geojson_to_rivers(data):
    out = empty_rivers()
    seq = 0
    for f in data.get("features", []):
        geom = f.get("geometry") or {}
        gtype = geom.get("type")
        lines = []
        if gtype == "LineString":
            lines = [geom.get("coordinates") or []]
        elif gtype == "MultiLineString":
            lines = geom.get("coordinates") or []
        elif gtype == "Polygon":
            # polygon boundary can be coastline; skip for rivers
            continue
        for coords in lines:
            pts = []
            for c in coords:
                if isinstance(c, (list, tuple)) and len(c) >= 2:
                    pts.append([float(c[0]), float(c[1])])
            if len(pts) < 2:
                continue
            seq += 1
            props = f.get("properties") or {}
            tier = int(props.get("tier", 2))
            if tier not in (1, 2, 3):
                tier = 2
            src = props.get("source_type", "manual")
            if src not in ("auto_d8", "manual"):
                src = "manual"
            out["features"].append({
                "type": "Feature",
                "properties": {
                    "river_id": str(props.get("river_id") or props.get("id") or f"geojson_{seq:03d}"),
                    "name": str(props.get("name") or f"导入河 {seq:03d}"),
                    "tier": tier,
                    "width_scale": float(props.get("width_scale", 1.0)),
                    "source_type": src,
                },
                "geometry": {"type": "LineString", "coordinates": pts},
            })
    validate_river_collection(out)
    return out


def geojson_to_lakes(data):
    feats = []
    for f in data.get("features", []):
        geom = f.get("geometry") or {}
        if geom.get("type") not in ("Polygon", "MultiPolygon"):
            continue
        props = f.get("properties") or {}
        if geom.get("type") == "Polygon" and not (props.get("lake") or props.get("water") or props.get("lake_id")):
            # polygon with elevation is terrain, not lake
            if any(k in props for k in ("elevation_m", "elev", "height_m")):
                continue
        feats.append({
            "type": "Feature",
            "properties": {"lake_id": str(props.get("lake_id") or props.get("id") or f"lake_{len(feats)+1:03d}"),
                           "name": str(props.get("name") or f"湖泊 {len(feats)+1}")},
            "geometry": geom,
        })
    out = {"type": "FeatureCollection", "features": feats}
    validate_lake_collection(out)
    return out
