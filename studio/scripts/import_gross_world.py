# -*- coding: utf-8 -*-
"""Import the canonical Gross 16K terrain into studio/projects/gross_world.

Read-only inputs (never modified):
  * terrain_diffusion_work/dem16k_working.tif   16384x7168 float32 DEM (latest sculpt)
  * gross_slot_studio/assets/rivers_editable.json  586 editable vector rivers
  * 格罗斯/map/provinces.geojson   feature_type=lake inland lake polygons
    (central-sea cells listed in strait_patches.json are promoted to ocean)

Writes only under studio/projects/gross_world/ (gitignored):
  * dem_highres.bin             4096x1792 area-downsampled base grid for studio
  * rivers.geojson              586 LineStrings (tier 1/2)
  * water_lakes.geojson         inland lake polygons
  * cache/webgl/height_hd.png   8192x3584 RG8 16-bit height skin for WebGL2
  * cache/webgl/height_hd.meta.json
  * cache/webgl/*               normal base textures (built by build_project_textures)

Run:
  python scripts/import_gross_world.py --force
"""
import argparse
import json
import shutil
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

Image.MAX_IMAGE_PIXELS = None

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import project as P
from core import webgl_textures as WT
from core.io_utils import atomic_write_json, ensure_dir

DEFAULT_DEM = r"D:\ai数据\minimax\terrain_diffusion_work\dem16k_working.tif"
DEFAULT_RIVERS = r"D:\ai数据\minimax\gross_slot_studio\assets\rivers_editable.json"
DEFAULT_PROVINCES = r"D:\ai数据\minimax\格罗斯\map\provinces.geojson"
STRAIT_PATCH_CANDIDATES = [
    r"D:\ai数据\minimax\gross_slot_studio\assets\strait_patches.json",
    r"D:\ai数据\minimax\terrain_diffusion_work\strait_patches.json",
]


def pack_height_chunks(elev, vmin, vmax, mask, chunk_rows=256):
    """Pack RG8 RGBA in row chunks so a 16K grid stays inside a modest RAM budget."""
    H, W = elev.shape
    out = np.empty((H, W, 4), dtype=np.uint8)
    for y0 in range(0, H, int(chunk_rows)):
        y1 = min(H, y0 + int(chunk_rows))
        out[y0:y1] = WT.pack_height_rg8(
            elev[y0:y1], vmin, vmax, mask=mask[y0:y1], moisture=None)
    return out


def load_dem_float32(path):
    im = Image.open(path)
    if im.mode != "F":
        im = im.convert("F")
    arr = np.asarray(im, dtype=np.float32)
    if arr.ndim != 2:
        raise RuntimeError("unexpected DEM shape: %r" % (arr.shape,))
    return arr


def block_mean_2x2(arr):
    h, w = arr.shape
    if h % 2 or w % 2:
        raise RuntimeError("DEM dimensions must be even for 2x2 downsample: %dx%d" % (w, h))
    a = arr.reshape(h // 2, 2, w // 2, 2)
    return a.mean(axis=(1, 3), dtype=np.float32)


def convert_rivers(path):
    doc = json.loads(Path(path).read_text(encoding="utf-8"))
    feats = []
    skipped = 0
    for i, rv in enumerate(doc.get("rivers", [])):
        if rv.get("hidden"):
            skipped += 1
            continue
        flat = rv.get("p") or []
        coords = []
        for k in range(0, len(flat) - 1, 2):
            coords.append([round(float(flat[k]), 6), round(float(flat[k + 1]), 6)])
        if len(coords) < 2:
            skipped += 1
            continue
        lvl = int(rv.get("level") or 2)
        tier = lvl if lvl in (1, 2, 3) else 2
        rid = str(rv.get("id") or ("gross_river_%03d" % i))
        nm = str(rv.get("nm") or rid)
        raw_src = str(rv.get("source") or "").lower()
        src_type = "manual" if "manual" in raw_src else "auto_d8"
        props = {
            "river_id": rid,
            "name": nm,
            "tier": tier,
            "width_scale": float(rv.get("width_scale") or 1.0),
            "source_type": src_type,
            "gross_level": lvl,
            "gross_type": rv.get("ty"),
        }
        feats.append({
            "type": "Feature",
            "properties": props,
            "geometry": {"type": "LineString", "coordinates": coords},
        })
    out = {"type": "FeatureCollection", "features": feats}
    P.validate_river_collection(out)
    return out, skipped


def central_sea_ids():
    for sp in STRAIT_PATCH_CANDIDATES:
        try:
            doc = json.loads(Path(sp).read_text(encoding="utf-8"))
            ids = ((doc.get("central_sea") or {}).get("p_ids") or [])
            if ids:
                return set(ids)
        except Exception:
            continue
    return set()


def convert_lakes(path, exclude_ids):
    doc = json.loads(Path(path).read_text(encoding="utf-8"))
    feats = []
    for f in doc.get("features", []):
        props = f.get("properties") or {}
        if props.get("feature_type") != "lake":
            continue
        pid = props.get("province_id")
        if pid in exclude_ids:
            continue
        geom = f.get("geometry") or {}
        if geom.get("type") not in ("Polygon", "MultiPolygon"):
            continue
        if not geom.get("coordinates"):
            continue
        feats.append({
            "type": "Feature",
            "properties": {
                "name": props.get("name") or str(pid or "lake"),
                "province_id": pid,
                "area_km2": props.get("area_km2"),
            },
            "geometry": geom,
        })
    out = {"type": "FeatureCollection", "features": feats}
    P.validate_lake_collection(out)
    return out


def rasterize_lakes(lakes, W, H):
    mask = Image.new("L", (W, H), 0)
    draw = ImageDraw.Draw(mask)
    for feat in lakes.get("features", []):
        geom = feat.get("geometry") or {}
        gtype = geom.get("type")
        coords = geom.get("coordinates") or []
        polys = [coords] if gtype == "Polygon" else coords
        for poly in polys:
            if not poly:
                continue
            ring = poly[0]
            pts = []
            for pt in ring:
                if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                    continue
                lon = float(pt[0]); lat = float(pt[1])
                pts.append(((lon + 180.0) / 360.0 * W, (90.0 - lat) / 180.0 * H))
            if len(pts) >= 3:
                draw.polygon(pts, fill=255)
    return np.asarray(mask, dtype=np.uint8) > 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dem", default=DEFAULT_DEM)
    ap.add_argument("--rivers", default=DEFAULT_RIVERS)
    ap.add_argument("--provinces", default=DEFAULT_PROVINCES)
    ap.add_argument("--project", default="gross_world")
    ap.add_argument("--base-width", type=int, default=4096)
    ap.add_argument("--base-height", type=int, default=1792)
    ap.add_argument("--hd-width", type=int, default=8192)
    ap.add_argument("--hd-height", type=int, default=3584)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--skip-base-textures", action="store_true")
    ap.add_argument("--skip-16k", action="store_true")
    args = ap.parse_args()

    t0 = time.time()
    print("[1/6] reading 16K DEM:", args.dem, flush=True)
    dem = load_dem_float32(args.dem)
    H, W = dem.shape
    print("      shape=%dx%d min=%.1f max=%.1f in %.1fs" % (
        W, H, float(dem.min()), float(dem.max()), time.time() - t0), flush=True)
    if W != 16384 or H != 7168:
        print("      WARNING: expected 16384x7168, got %dx%d" % (W, H), flush=True)

    print("[2/6] downsampling to 8K HD fallback and 4K studio base ...", flush=True)
    hd8 = block_mean_2x2(dem)
    base = block_mean_2x2(hd8)
    if base.shape != (args.base_height, args.base_width):
        raise RuntimeError("base shape %r != requested %dx%d" % (
            base.shape, args.base_width, args.base_height))
    if hd8.shape != (args.hd_height, args.hd_width):
        raise RuntimeError("hd shape %r != requested %dx%d" % (
            hd8.shape, args.hd_width, args.hd_height))

    print("[3/6] converting rivers/lakes ...", flush=True)
    rivers, skipped_riv = convert_rivers(args.rivers)
    lakes = convert_lakes(args.provinces, central_sea_ids())
    print("      rivers=%d (skipped %d), lakes=%d" % (
        len(rivers["features"]), skipped_riv, len(lakes["features"])), flush=True)

    root = P.PROJECTS_DIR
    pdir = root / args.project
    if pdir.exists():
        if not args.force:
            raise SystemExit("project already exists: %s (pass --force to rebuild)" % pdir)
        print("[4/6] removing old project dir:", pdir, flush=True)
        shutil.rmtree(pdir)
    print("[4/6] creating project", args.project, "...", flush=True)
    t1 = time.time()
    proj = P.create_project(
        args.project, args.base_width, args.base_height, base,
        sea_level_m=0.0, mode="import_gross", rivers=rivers, lakes=lakes)
    print("      project ready in %.1fs" % (time.time() - t1), flush=True)

    print("[5/6] building HD RG8 height skins ...", flush=True)
    t2 = time.time()
    cdir = ensure_dir(pdir / "cache" / "webgl")
    lake_mask = rasterize_lakes(lakes, args.hd_width, args.hd_height)
    lake_mask16 = None
    if not args.skip_16k:
        lake_mask16 = rasterize_lakes(lakes, W, H)

    levels = []
    sources = []
    if not args.skip_16k:
        sources.append(("16k", "height_hd_16k.png", dem, W, H, lake_mask16))
    sources.append(("8k", "height_hd_8k.png", hd8, args.hd_width, args.hd_height, lake_mask))
    for lv_id, fname, arr, lw, lh, lmask in sources:
        tl = time.time()
        land = arr > 0.0
        mask = np.where(land, WT.MASK_LAND, WT.MASK_OCEAN).astype(np.uint8)
        mask[lmask] = WT.MASK_LAKE
        del land
        vmin, vmax = WT.height_range(arr)
        rgba = pack_height_chunks(arr, vmin, vmax, mask, chunk_rows=256)
        del mask
        step = (float(vmax) - float(vmin)) / 65535.0
        png = WT.encode_rgba_png(rgba, compress_level=3)
        del rgba
        (cdir / fname).write_bytes(png)
        levels.append({
            "id": lv_id,
            "file": fname,
            "tex_width": int(lw),
            "tex_height": int(lh),
            "height_min_m": float(vmin),
            "height_max_m": float(vmax),
            "height_step_m": float(step),
            "bytes": len(png),
        })
        print("      %s %dx%d %.1f MB in %.1fs (%.3f m/step)" % (
            fname, lw, lh, len(png) / 1048576.0, time.time() - tl, step), flush=True)
        del png
        if lv_id == "16k":
            lake_mask16 = None
    del lake_mask, dem, hd8
    hd_meta = {
        "schema": WT.SCHEMA,
        "source": "gross_world_16k",
        "source_dem": str(args.dem),
        "built_at": int(time.time() * 1000),
        "levels": levels,
    }
    atomic_write_json(cdir / WT.HD_HEIGHT_META, hd_meta)
    vmin = float(levels[0]["height_min_m"])
    vmax = float(levels[0]["height_max_m"])
    step = float(levels[0]["height_step_m"])

    if not args.skip_base_textures:
        print("[6/6] building base WebGL textures ...", flush=True)
        t3 = time.time()
        meta = WT.build_project_textures(proj, force=True)
        print("      base textures %dx%d in %.1fs (land_fraction=%.4f)" % (
            int(meta["tex_width"]), int(meta["tex_height"]),
            time.time() - t3, float(meta["land_fraction"])), flush=True)
    else:
        print("[6/6] skipped base textures", flush=True)

    summary = {
        "project": args.project,
        "project_dir": str(pdir),
        "base_grid": [args.base_width, args.base_height],
        "hd_levels": [{"id": l["id"], "size": [l["tex_width"], l["tex_height"]], "mb": round(l["bytes"] / 1048576.0, 1)} for l in levels],
        "height_range_m": [float(vmin), float(vmax)],
        "rivers": len(rivers["features"]),
        "lakes": len(lakes["features"]),
        "seconds": round(time.time() - t0, 1),
    }
    print("DONE " + json.dumps(summary, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
