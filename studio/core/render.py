# -*- coding: utf-8 -*-
"""Tile rendering (margin-cropped hillshade, no seams), map export, terray tiles."""
import io
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from .climate import get_class_grid
from .constants import (ELEVATION_RGB, OCEAN_CLASS_INDEX, PEEL_RGB,
                        river_width_px)
from .io_utils import ensure_dir

TILE_SIZE = 256
TILE_MARGIN = 48


def tile_world_dims(width, height, z, tile_size=TILE_SIZE):
    wz = int(tile_size) * (2 ** int(z))
    hz = max(1, int(round(wz * float(height) / float(width))))
    return wz, hz


def tile_layout(width, height, z, tile_size=TILE_SIZE):
    wz, hz = tile_world_dims(width, height, z, tile_size)
    nx = 2 ** int(z)
    ny = int(math.ceil(hz / float(tile_size)))
    return nx, ny, wz, hz


def native_max_zoom(width, height, tile_size=TILE_SIZE):
    return max(0, int(math.ceil(math.log2(max(width, height) / float(tile_size)))))


def interactive_max_zoom(width, height, tile_size=TILE_SIZE):
    return native_max_zoom(width, height, tile_size) + 3


def _sample_bilinear(arr, xs, ys, wrap_x=True, fill=0.0):
    H, W = arr.shape
    x = np.asarray(xs, dtype=np.float32)
    y = np.asarray(ys, dtype=np.float32)
    if wrap_x:
        xm = np.mod(x, W)
    else:
        xm = np.clip(x, 0, W - 1)
    yc = np.clip(y, 0, H - 1)
    x0 = np.floor(xm).astype(np.int32)
    y0 = np.floor(yc).astype(np.int32)
    x0 = np.mod(x0, W) if wrap_x else np.clip(x0, 0, W - 1)
    x1 = np.mod(x0 + 1, W) if wrap_x else np.clip(x0 + 1, 0, W - 1)
    y0 = np.clip(y0, 0, H - 1)
    y1 = np.clip(y0 + 1, 0, H - 1)
    tx = (xm - np.floor(xm)).astype(np.float32)
    ty = (yc - np.floor(yc)).astype(np.float32)
    c00 = arr[y0, x0]; c10 = arr[y0, x1]
    c01 = arr[y1, x0]; c11 = arr[y1, x1]
    top = c00 * (1 - tx) + c10 * tx
    bot = c01 * (1 - tx) + c11 * tx
    return top * (1 - ty) + bot * ty


def _elevation_palette(arr, sea_level=0.0):
    stops_m = np.array([s[0] for s in ELEVATION_RGB], dtype=np.float32)
    cols = np.array([s[1] for s in ELEVATION_RGB], dtype=np.float32)
    d = np.clip(arr - sea_level, stops_m[0], stops_m[-1])
    out = np.empty(arr.shape + (3,), dtype=np.float32)
    for c in range(3):
        out[..., c] = np.interp(d, stops_m, cols[:, c])
    return out


def _shade_for_grid(elev, z, wz, hz, height_hr, exaggeration=7.0):
    # real-world pixel spacing in metres (approximate at tile centre)
    lat_mid = 0.0
    dx_m = max(1.0, (360.0 / wz) * 111320.0 * max(0.15, math.cos(math.radians(lat_mid))))
    dy_m = max(1.0, (180.0 / hz) * 111320.0)
    gy, gx = np.gradient(elev.astype(np.float32))
    sx = (gx / dx_m) * exaggeration
    sy = (gy / dy_m) * exaggeration
    nx = -sx
    ny = sy
    nz = np.ones_like(nx)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    lx = -0.5; ly = 0.5; lz = 0.70710678
    dot = (nx * lx + ny * ly + nz * lz) * inv
    return np.clip(0.5 + 0.5 * dot, 0.0, 1.0).astype(np.float32)


def _tile_sampling_grid(project, z, tx, ty, size, margin):
    W, H = project.width, project.height
    wz, hz = tile_world_dims(W, H, z, size)
    e = size + 2 * margin
    px = np.arange(-margin, size + margin, dtype=np.float32) + 0.5
    py = np.arange(-margin, size + margin, dtype=np.float32) + 0.5
    wx = tx * size + px[None, :]
    wy = ty * size + py[:, None]
    sx = (wx / wz) * W - 0.5
    sy = (wy / hz) * H - 0.5
    valid = (wy >= 0) & (wy < hz) & (np.arange(size + 2 * margin)[:, None] >= 0)
    valid = np.broadcast_to(valid, (e, e))
    return sx.astype(np.float32), sy.astype(np.float32), valid


def _crop_margin(rgb_crop, valid_crop, margin, size):
    e = size + 2 * margin
    rgb = np.clip(rgb_crop[margin:margin + size, margin:margin + size], 0, 255).astype(np.uint8)
    val = valid_crop[margin:margin + size, margin:margin + size]
    rgba = np.zeros((size, size, 4), dtype=np.uint8)
    rgba[..., :3] = rgb
    rgba[..., 3] = np.where(val, 255, 0)
    return rgba


def render_tile(project, kind, z, tx, ty, size=TILE_SIZE, margin=TILE_MARGIN):
    """Render a tile with 48px extra read margin before cropping.

    Hillshade / AO are computed on the extended grid then cropped, so adjacent
    dirty tiles share identical edge samples and cannot show horizontal seams.
    """
    W, H = project.width, project.height
    nx, ny, wz, hz = tile_layout(W, H, z, size)
    if tx < 0 or tx >= nx or ty < 0 or ty >= ny:
        return Image.new("RGBA", (size, size), (0, 0, 0, 0))
    sx, sy, valid = _tile_sampling_grid(project, z, tx, ty, size, margin)
    e = size + 2 * margin
    sea = float(project.sea_level_m)
    if kind == "terray":
        return _render_terray_tile(project, z, tx, ty, size)
    elev = _sample_bilinear(project.dem.astype(np.float32), sx, sy, wrap_x=True)
    shade = _shade_for_grid(elev, z, wz, hz, H, exaggeration=9.0)
    if kind == "terrain":
        rgb = _elevation_palette(elev, sea)
        land = elev > sea
        f = np.where(land, 0.38 + 1.02 * shade, 0.64 + 0.44 * shade)
        rgb = rgb * f[..., None]
    elif kind == "clay":
        # white-model relief (clay render) with subtle AO
        pad = np.pad(elev, 1, mode="edge")
        local_mean = (pad[:-2, 1:-1] + pad[2:, 1:-1] + pad[1:-1, :-2] + pad[1:-1, 2:] + elev) / 5.0
        relief = np.abs(elev - local_mean)
        ao = np.clip(1.0 - relief / 1400.0, 0.45, 1.0)
        land = elev > sea
        base = np.empty(elev.shape + (3,), dtype=np.float32)
        base[..., 0] = 232.0; base[..., 1] = 226.0; base[..., 2] = 213.0
        # slightly cooler high peaks
        hi = np.clip((elev - 2500.0) / 4500.0, 0.0, 1.0)
        base[..., 0] -= 22 * hi; base[..., 1] -= 14 * hi; base[..., 2] -= 5 * hi
        land_rgb = base * (0.30 + 1.02 * shade * ao)[..., None]
        ocean_rgb = np.empty(elev.shape + (3,), dtype=np.float32)
        ocean_rgb[..., 0] = 12; ocean_rgb[..., 1] = 29; ocean_rgb[..., 2] = 46
        ocean_rgb = ocean_rgb * (0.65 + 0.5 * shade)[..., None]
        rgb = np.where(land[..., None], land_rgb, ocean_rgb)
    elif kind == "climate":
        classes = get_class_grid(project)
        if classes is None:
            return Image.new("RGBA", (size, size), (0, 0, 0, 0))
        ix = np.where(np.isfinite(sx), np.mod(np.round(sx).astype(np.int32), W), 0)
        iy = np.clip(np.round(np.where(np.isfinite(sy), sy, 0)).astype(np.int32), 0, H - 1)
        cls = classes[iy, ix]
        lut = np.zeros((256, 3), dtype=np.float32)
        lut[:len(PEEL_RGB)] = np.array(PEEL_RGB, dtype=np.float32)
        lut[OCEAN_CLASS_INDEX] = np.array([13, 33, 54], dtype=np.float32)
        rgb = lut[cls].copy()
        land = elev > sea
        f = np.where(land, 0.72 + 0.44 * shade, 0.70 + 0.32 * shade)
        rgb = rgb * f[..., None]
    elif kind.startswith("soil_"):
        return _render_soil_tile(project, kind[5:], sx, sy, valid, margin, size)
    else:
        raise ValueError("unknown tile kind: " + str(kind))
    rgba = _crop_margin(rgb, valid, margin, size)
    return Image.fromarray(rgba, "RGBA")


def _ramp_rgb(v, stops):
    """3-stop colour ramp for scalar overlay layers."""
    t = np.clip(np.asarray(v, dtype=np.float32), 0.0, 1.0)
    c0 = np.array(stops[0], dtype=np.float32)
    c1 = np.array(stops[1], dtype=np.float32)
    c2 = np.array(stops[2], dtype=np.float32)
    mid = 0.5
    rgb = np.where(t[..., None] < mid,
                   c0 + (c1 - c0) * (t / mid)[..., None],
                   c1 + (c2 - c1) * ((t - mid) / (1.0 - mid))[..., None])
    return np.clip(rgb, 0, 255).astype(np.uint8)


def _crop_margin_rgba(rgba_crop, valid_crop, margin, size):
    e = size + 2 * margin
    out = np.zeros((size, size, 4), dtype=np.uint8)
    out[:] = rgba_crop[margin:margin + size, margin:margin + size]
    val = valid_crop[margin:margin + size, margin:margin + size]
    out[..., 3] = np.where(val, out[..., 3], 0)
    return out


def _render_soil_tile(project, which, sx, sy, valid, margin, size):
    """Soil / geology overlay tile (WRB classes, fertility, parent, mineral, entropy)."""
    from . import soil as SOIL
    res = SOIL.compute(project)
    if not res.get("available"):
        return Image.new("RGBA", (size, size), (0, 0, 0, 0))
    grid = res["grid"]
    factor = float(grid.get("factor") or 1.0) or 1.0
    w = int(grid["w"]); h = int(grid["h"])
    ix = np.clip(np.round(np.asarray(sx, dtype=np.float32) / factor).astype(np.int32), 0, w - 1)
    iy = np.clip(np.round(np.asarray(sy, dtype=np.float32) / factor).astype(np.int32), 0, h - 1)
    land = res["land_mask"][iy, ix]
    if which == "class":
        idx = res["dominant"][iy, ix]
        lut = np.zeros((len(SOIL.SOIL_CLASSES), 3), dtype=np.uint8)
        for ci, cls in enumerate(SOIL.SOIL_CLASSES):
            hx = cls["color"].lstrip("#")
            lut[ci] = (int(hx[0:2], 16), int(hx[2:4], 16), int(hx[4:6], 16))
        rgb = lut[idx]
    elif which == "parent":
        idx = res["parent_codes"][iy, ix]
        lut = np.zeros((len(SOIL.PARENT_MATERIALS), 3), dtype=np.uint8)
        for pi, (_c, _n, col) in enumerate(SOIL.PARENT_MATERIALS):
            hx = col.lstrip("#")
            lut[pi] = (int(hx[0:2], 16), int(hx[2:4], 16), int(hx[4:6], 16))
        rgb = lut[idx]
    elif which == "fertility":
        rgb = _ramp_rgb(res["props"]["fert"][iy, ix] / 100.0,
                        ((120, 70, 40), (210, 180, 90), (90, 180, 110)))
    elif which == "mineral":
        rgb = _ramp_rgb(res["minerals"]["metal_base"][iy, ix],
                        ((30, 40, 60), (120, 90, 160), (240, 210, 120)))
    elif which == "entropy":
        rgb = _ramp_rgb(res["entropy"][iy, ix],
                        ((70, 110, 150), (215, 210, 160), (200, 90, 80)))
    else:
        raise ValueError("unknown soil tile kind: " + str(which))
    rgba = np.zeros(rgb.shape[:2] + (4,), dtype=np.uint8)
    rgba[..., :3] = rgb
    rgba[..., 3] = np.where(land, 232, 0)
    return Image.fromarray(_crop_margin_rgba(rgba, valid, margin, size), "RGBA")


def _render_terray_tile(project, z, tx, ty, size=TILE_SIZE):
    ortho = project.path / "assets" / "terray_ortho.png"
    if not ortho.exists():
        return Image.new("RGBA", (size, size), (0, 0, 0, 0))
    try:
        im = Image.open(ortho).convert("RGB")
    except Exception:
        return Image.new("RGBA", (size, size), (0, 0, 0, 0))
    W, H = project.width, project.height
    nx, ny, wz, hz = tile_layout(W, H, z, size)
    im = im.resize((wz, hz), Image.Resampling.BICUBIC)
    tile = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    x0 = tx * size
    y0 = ty * size
    x1 = min(wz, x0 + size)
    y1 = min(hz, y0 + size)
    if x1 > x0 and y1 > y0:
        crop = im.crop((x0, y0, x1, y1)).convert("RGBA")
        tile.paste(crop, (0, 0))
    return tile


def encode_png(img, compress_level=3):
    buf = io.BytesIO()
    img.save(buf, format="PNG", compress_level=compress_level)
    return buf.getvalue()


def bake_tiles(project, kind, max_z=None, size=TILE_SIZE, margin=TILE_MARGIN):
    """Bake native pyramid tiles into assets/tiles_<kind>/ (dirty rebake)."""
    if max_z is None:
        max_z = native_max_zoom(project.width, project.height, size)
    out_dir = project.path / "assets" / f"tiles_{kind}"
    ensure_dir(out_dir)
    count = 0
    for z in range(0, int(max_z) + 1):
        nx, ny, _, _ = tile_layout(project.width, project.height, z, size)
        for tx in range(nx):
            for ty in range(ny):
                img = render_tile(project, kind, z, tx, ty, size=size, margin=margin)
                zp = ensure_dir(out_dir / str(z))
                fp = zp / f"{tx}_{ty}.png"
                fp.write_bytes(encode_png(img))
                count += 1
    return count


def draw_rivers_pil(img, rivers, map_width, map_height, color=(126, 226, 255),
                    outline=(8, 42, 60), min_px=1.0):
    """Draw rivers with the shared width law (same as frontend / poster)."""
    img = img.convert("RGB")
    draw = ImageDraw.Draw(img)
    for f in rivers.get("features", []):
        coords = f["geometry"]["coordinates"]
        props = f.get("properties") or {}
        tier = int(props.get("tier", 2))
        wscale = float(props.get("width_scale", 1.0))
        if len(coords) < 2:
            continue
        pts = [((float(c[0]) + 180.0) / 360.0 * map_width - 0.5,
                (90.0 - float(c[1])) / 180.0 * map_height - 0.5) for c in coords]
        # cumulative geodesic-ish length
        seglens = []
        total = 0.0
        for (x0, y0), (x1, y1) in zip(pts[:-1], pts[1:]):
            l = math.hypot(x1 - x0, y1 - y0)
            seglens.append(l)
            total += l
        if total <= 1e-6:
            continue
        acc = 0.0
        for i, ((x0, y0), (x1, y1)) in enumerate(zip(pts[:-1], pts[1:])):
            f_mid = (acc + seglens[i] * 0.5) / total
            acc += seglens[i]
            w = river_width_px(tier, f_mid, wscale, map_width=map_width)
            wi = max(int(round(w)), 1 if map_width < 2048 else 1)
            if map_width >= 2048:
                wi = max(1, int(round(w)))
            # skip antimeridian wrap chords
            if abs(float(coords[i + 1][0]) - float(coords[i][0])) > 180:
                continue
            # outline slightly larger for readability
            wo = wi + max(1, int(round(wi * 0.35)))
            draw.line([(x0, y0), (x1, y1)], fill=outline, width=wo)
            draw.line([(x0, y0), (x1, y1)], fill=color, width=wi)
    return img


def render_full_map(project, kind="terrain", out_width=None, out_height=None,
                    with_rivers=True, as_image=True):
    """Render whole-world equirect image at arbitrary resolution."""
    W, H = project.width, project.height
    ow = int(out_width or W)
    oh = int(out_height or max(2, round(ow * H / W)))
    # sampling coords in source pixel space
    xs = ((np.arange(ow, dtype=np.float32) + 0.5) / ow * W - 0.5)[None, :]
    ys = ((np.arange(oh, dtype=np.float32) + 0.5) / oh * H - 0.5)[:, None]
    xs = np.broadcast_to(xs, (oh, ow))
    ys = np.broadcast_to(ys, (oh, ow))
    elev = _sample_bilinear(project.dem, xs, ys, wrap_x=True)
    sea = float(project.sea_level_m)
    # real spacing at this output resolution (approx equator)
    dx_m = max(1.0, (360.0 / ow) * 111320.0)
    dy_m = max(1.0, (180.0 / oh) * 111320.0)
    gy, gx = np.gradient(elev.astype(np.float32))
    exag = 9.0
    nx = -(gx / dx_m) * exag
    ny = (gy / dy_m) * exag
    nz = np.ones_like(nx)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    shade = np.clip(0.5 + 0.5 * ((-0.5 * nx + 0.5 * ny + 0.70710678 * nz) * inv), 0.0, 1.0)
    if kind == "terrain":
        rgb = _elevation_palette(elev, sea)
        land = elev > sea
        f = np.where(land, 0.46 + 0.88 * shade, 0.66 + 0.40 * shade)
        rgb = np.clip(rgb * f[..., None], 0, 255).astype(np.uint8)
    elif kind == "clay":
        land = elev > sea
        base = np.empty(elev.shape + (3,), dtype=np.float32)
        base[..., 0] = 232.0; base[..., 1] = 226.0; base[..., 2] = 213.0
        hi = np.clip((elev - 2500.0) / 4500.0, 0.0, 1.0)
        base[..., 0] -= 22 * hi; base[..., 1] -= 14 * hi; base[..., 2] -= 5 * hi
        land_rgb = base * (0.30 + 1.02 * shade)[..., None]
        ocean_rgb = np.array([12, 29, 46], dtype=np.float32)[None, None, :] * (0.65 + 0.5 * shade)[..., None]
        rgb = np.clip(np.where(land[..., None], land_rgb, ocean_rgb), 0, 255).astype(np.uint8)
    elif kind == "climate":
        cls = get_class_grid(project)
        if cls is None:
            raise ValueError("climate output not computed")
        ix = np.mod(np.round(xs).astype(np.int32), W)
        iy = np.clip(np.round(ys).astype(np.int32), 0, H - 1)
        c = cls[iy, ix]
        lut = np.zeros((256, 3), dtype=np.float32)
        lut[:len(PEEL_RGB)] = np.array(PEEL_RGB, dtype=np.float32)
        lut[OCEAN_CLASS_INDEX] = np.array([13, 33, 54], dtype=np.float32)
        rgb = lut[c]
        land = elev > sea
        f = np.where(land, 0.76 + 0.38 * shade, 0.72 + 0.28 * shade)
        rgb = np.clip(rgb * f[..., None], 0, 255).astype(np.uint8)
    else:
        raise ValueError("unknown map kind: " + str(kind))
    img = Image.fromarray(rgb, "RGB")
    if with_rivers:
        rivers = project.load_rivers()
        if rivers.get("features"):
            img = draw_rivers_pil(img, rivers, ow, oh)
    return img


def export_map_png(project, kind="terrain", out_width=None, out_height=None,
                   filename=None, with_rivers=True):
    img = render_full_map(project, kind=kind, out_width=out_width,
                          out_height=out_height, with_rivers=with_rivers)
    out_dir = ensure_dir(project.path / "exports")
    fn = filename or f"map_{kind}_{img.width}x{img.height}.png"
    path = out_dir / fn
    img.save(path, format="PNG")
    return path
