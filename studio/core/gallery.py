# -*- coding: utf-8 -*-
"""Gallery charts, Robinson world posters (hypsometric & clay), Terray I/O."""
import io
import json
import math
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .climate import derive_climate, get_streamlines, get_summary
from .constants import (ELEVATION_RGB, PRECIP_STOPS, TEMP_STOPS,
                        river_width_px)
from .geotiff import write_geotiff_float32
from .io_utils import atomic_write_bytes, atomic_write_json, ensure_dir
from .render import (encode_png, native_max_zoom, render_full_map, tile_layout)
from .terrain import dem_checksum

# Fix invalid placeholder above by keeping imports clean below (see patch at end).
GALLERY_ITEMS = [
    ("climate_4panel", "1/7月气温降水四联图", "按 uuz 12 个月物理场与混合海岸降尺度重生成"),
    ("ocean_monsoon", "寒暖流与季风航海图", "RK2 零上陆流线 + 1/7月季风风场"),
    ("poster_hypsometric", "罗宾逊世界海报 · 分层设色", "最新地形与手绘河网，共享 f^0.85 河宽律"),
    ("poster_clay", "罗宾逊世界海报 · 白模雕山", "白模山体阴影与最新水系"),
]


def load_font(size, bold=False):
    cands = (["C:/Windows/Fonts/msyhbd.ttc", "C:/Windows/Fonts/msyh.ttc",
              "C:/Windows/Fonts/simhei.ttf", "C:/Windows/Fonts/arialbd.ttf"] if bold else
             ["C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/msyhbd.ttc",
              "C:/Windows/Fonts/simhei.ttf", "C:/Windows/Fonts/arial.ttf"])
    for p in cands:
        try:
            if Path(p).exists():
                return ImageFont.truetype(p, int(size))
        except Exception:
            pass
    return ImageFont.load_default()


def _hex(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


# --------------------------------------------------------------------------
# Robinson projection (Arthur H. Robinson 5-deg table)
# --------------------------------------------------------------------------
PLEN = np.array([1.0000, 0.9986, 0.9954, 0.9900, 0.9822, 0.9730, 0.9600, 0.9427, 0.9216, 0.8962,
                 0.8679, 0.8350, 0.7986, 0.7597, 0.7186, 0.6732, 0.6213, 0.5722, 0.5322], dtype=np.float64)
PDFE = np.array([0.0000, 0.0620, 0.1240, 0.1860, 0.2480, 0.3100, 0.3720, 0.4340, 0.4958, 0.5571,
                 0.6176, 0.6769, 0.7346, 0.7903, 0.8435, 0.8936, 0.9394, 0.9761, 1.0000], dtype=np.float64)
_LAT5 = np.arange(0, 91, 5, dtype=np.float64)


def _plen_scalar(lat):
    return float(np.interp(abs(lat), _LAT5, PLEN))


def _pdfe_scalar(lat):
    return float(np.interp(abs(lat), _LAT5, PDFE))


def forward_xy(lon_deg, lat_deg):
    plen = _plen_scalar(lat_deg)
    pdfe = _pdfe_scalar(lat_deg)
    xr = plen * (float(lon_deg) * math.pi / 180.0) / math.pi
    yr = math.copysign(pdfe, float(lat_deg))
    return xr, yr


def robinson_inverse(x_ratio, y_ratio):
    xr = np.asarray(x_ratio, dtype=np.float64)
    yr = np.asarray(y_ratio, dtype=np.float64)
    target = np.abs(yr)
    lat = target * 90.0
    for _ in range(8):
        f = np.interp(np.clip(lat, 0, 90), _LAT5, PDFE)
        # finite difference derivative (PDFE increasing with latitude)
        f2 = np.interp(np.clip(lat + 0.25, 0, 90), _LAT5, PDFE)
        df = np.maximum((f2 - f) / 0.25, 1e-6)
        step = (f - target) / df
        lat = np.clip(lat - step, 0.0, 90.0)
    lat_signed = np.sign(yr) * lat
    plen = np.interp(lat, _LAT5, PLEN)
    plen = np.maximum(plen, 1e-6)
    lon_rad = xr * math.pi / plen
    valid = (np.abs(lon_rad) <= math.pi + 1e-9) & (np.abs(yr) <= 1.0 + 1e-9)
    lon_deg = np.clip(np.degrees(lon_rad), -180.0, 180.0)
    return lon_deg, lat_signed, valid


def _bilinear_rgb(src, lon, lat):
    sh, sw = src.shape[:2]
    fx = (np.clip(lon, -180.0, 180.0) + 180.0) / 360.0 * (sw - 1)
    fy = (90.0 - np.clip(lat, -90.0, 90.0)) / 180.0 * (sh - 1)
    x0 = np.floor(fx).astype(np.int32)
    y0 = np.floor(fy).astype(np.int32)
    x0 = np.clip(x0, 0, sw - 2); y0 = np.clip(y0, 0, sh - 2)
    wx = (fx - x0).astype(np.float32)[..., None]
    wy = (fy - y0).astype(np.float32)[..., None]
    srcf = src.astype(np.float32)
    c00 = srcf[y0, x0]; c10 = srcf[y0, x0 + 1]
    c01 = srcf[y0 + 1, x0]; c11 = srcf[y0 + 1, x0 + 1]
    top = c00 * (1 - wx) + c10 * wx
    bot = c01 * (1 - wx) + c11 * wx
    return np.clip(top * (1 - wy) + bot * wy, 0, 255).astype(np.uint8)


def project_to_robinson(src_arr, ew, eh):
    xr = ((np.arange(ew, dtype=np.float32) + 0.5) / ew * 2.0 - 1.0)[None, :]
    yr = (1.0 - (np.arange(eh, dtype=np.float32) + 0.5) / eh * 2.0)[:, None]
    xg = np.broadcast_to(xr, (eh, ew))
    yg = np.broadcast_to(yr, (eh, ew))
    lon, lat, valid = robinson_inverse(xg, yg)
    rgb = _bilinear_rgb(src_arr, lon.astype(np.float32), lat.astype(np.float32))
    bg = np.array([12, 24, 38], dtype=np.uint8)
    rgb[~valid] = bg
    return Image.fromarray(rgb, "RGB"), valid


def _ri(v):
    return int(round(v))


def _draw_rivers_projected(draw, rivers, mx, my, mw, mh, width_map=None,
                           color=(126, 226, 255), outline=(7, 38, 56)):
    width_map = width_map or mw
    for f in rivers.get("features", []):
        coords = f["geometry"]["coordinates"]
        if len(coords) < 2:
            continue
        props = f.get("properties") or {}
        tier = int(props.get("tier", 2))
        wscale = float(props.get("width_scale", 1.0))
        pts = []
        for c in coords:
            xr, yr = forward_xy(float(c[0]), float(c[1]))
            pts.append((mx + (xr * 0.5 + 0.5) * mw, my + (0.5 - yr * 0.5) * mh))
        seglens = [math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(pts[:-1], pts[1:])]
        total = sum(seglens)
        if total < 1.0:
            continue
        acc = 0.0
        for i, ((x0, y0), (x1, y1)) in enumerate(zip(pts[:-1], pts[1:])):
            fm = (acc + seglens[i] * 0.5) / total
            acc += seglens[i]
            if abs(float(coords[i + 1][0]) - float(coords[i][0])) > 180 or abs(x1 - x0) > mw * 0.5:
                continue  # antimeridian wrap segment
            w = river_width_px(tier, fm, wscale, map_width=width_map)
            wi = max(1, int(round(w)))
            wo = wi + max(1, int(round(wi * 0.4)))
            draw.line([(x0, y0), (x1, y1)], fill=outline, width=wo)
            draw.line([(x0, y0), (x1, y1)], fill=color, width=wi)


def _robinson_outline(n=180):
    pts = []
    for lat in np.linspace(-90, 90, n):
        xr, yr = forward_xy(180.0, float(lat))
        pts.append((xr * 0.5 + 0.5, 0.5 - yr * 0.5))
    for lat in np.linspace(90, -90, n)[1:]:
        xr, yr = forward_xy(-180.0, float(lat))
        pts.append((xr * 0.5 + 0.5, 0.5 - yr * 0.5))
    return pts


def _gradient_background(w, h, top=(10, 18, 29), bottom=(17, 30, 46)):
    t = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None, None]
    top_a = np.array(top, dtype=np.float32)[None, None, :]
    bot_a = np.array(bottom, dtype=np.float32)[None, None, :]
    arr = np.broadcast_to(top_a * (1 - t) + bot_a * t, (h, w, 3))
    # subtle vignette
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    r = np.sqrt(((xx - w / 2) / (w / 2)) ** 2 + ((yy - h / 2) / (h / 2)) ** 2)
    vig = np.clip(1.0 - 0.22 * np.clip(r - 0.45, 0, 1.4), 0.7, 1.0)
    arr = arr * vig[..., None]
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")


def _draw_graticule(draw, mx, my, mw, mh, valid_fn=None):
    col = (255, 255, 255)
    # light grid via semi-transparent not needed; subtle grey-blue
    grid_col = (68, 94, 118)
    for lat in (-60, -30, 0, 30, 60):
        pts = []
        for lon in np.linspace(-180, 180, 241):
            xr, yr = forward_xy(float(lon), float(lat))
            px = mx + (xr * 0.5 + 0.5) * mw
            py = my + (0.5 - yr * 0.5) * mh
            pts.append((px, py))
        if lat == 0:
            draw.line(pts, fill=(205, 170, 105), width=2)
        else:
            draw.line(pts, fill=grid_col, width=1)
    for lon in range(-150, 181, 30):
        pts = []
        for lat in np.linspace(-90, 90, 121):
            xr, yr = forward_xy(float(lon), float(lat))
            px = mx + (xr * 0.5 + 0.5) * mw
            py = my + (0.5 - yr * 0.5) * mh
            pts.append((px, py))
        draw.line(pts, fill=grid_col, width=1)


def make_robinson_poster(project, kind="terrain", out_size=(2400, 1720)):
    """kind: 'terrain' (hypsometric) or 'clay' (white-model relief)."""
    W, H = out_size
    img = _gradient_background(W, H)
    draw = ImageDraw.Draw(img)
    f_title = load_font(56, True)
    f_sub = load_font(25, False)
    f_small = load_font(19, False)
    f_tiny = load_font(16, False)
    f_legend = load_font(20, True)
    accent = (217, 180, 108)
    # top header
    proj_label = str(project.name or "WORLD").replace("_", " ").strip().upper() or "WORLD"
    draw.text((W // 2, 74), f"{proj_label}  ·  罗宾逊世界海报", font=f_title,
              fill=(240, 222, 180), anchor="mm")
    subtitle = ("分层设色 · 最新地形与手绘河网" if kind == "terrain"
                else "白模雕山 · 最新地形与手绘河网")
    draw.text((W // 2, 128), subtitle, font=f_sub, fill=(170, 190, 208), anchor="mm")
    draw.text((W - 70, 54), f"{project.name}  |  {project.width}×{project.height}",
              font=f_tiny, fill=(130, 150, 170), anchor="rm")
    draw.line([(120, 168), (W - 120, 168)], fill=(70, 92, 112), width=1)
    # map rect
    mw, mh = 2080, 1080
    mx, my = (W - mw) // 2, 230
    src = render_full_map(project, kind="terrain" if kind == "terrain" else "clay",
                          out_width=1600, with_rivers=False)
    proj, valid = project_to_robinson(np.array(src.convert("RGB")), mw, mh)
    img.paste(proj, (mx, my))
    # graticule and rivers (clipped inside map; rivers on land anyway)
    _draw_graticule(draw, mx, my, mw, mh)
    rivers = project.load_rivers()
    _draw_rivers_projected(draw, rivers, mx, my, mw, mh, width_map=mw)
    # outline
    outline_pts = [(mx + p[0] * mw, my + p[1] * mh) for p in _robinson_outline()]
    draw.line(outline_pts + [outline_pts[0]], fill=(215, 190, 130), width=3)
    # lat labels
    for lat in (-60, -30, 0, 30, 60):
        xr, yr = forward_xy(-180.0, float(lat))
        py = my + (0.5 - yr * 0.5) * mh
        draw.text((mx - 14, py), ("%d°" % lat), font=f_tiny, fill=(140, 160, 180), anchor="rm")
    # elevation colorbar legend
    ly = my + mh + 62
    bx, bw, bh = (W - 860) // 2, 860, 22
    draw.text((bx, ly - 26), "海拔色标 · Elevation (m)", font=f_legend, fill=(225, 232, 240))
    xs = np.linspace(-4000, 5500, bw)
    stops_m = np.array([s[0] for s in ELEVATION_RGB], dtype=np.float32)
    cols = np.array([s[1] for s in ELEVATION_RGB], dtype=np.float32)
    bar = np.zeros((bh, bw, 3), dtype=np.uint8)
    for c in range(3):
        bar[:, :, c] = np.interp(xs, stops_m, cols[:, c]).astype(np.uint8)[None, :]
    img.paste(Image.fromarray(bar, "RGB"), (bx, ly))
    draw.rectangle([bx, ly, bx + bw - 1, ly + bh - 1], outline=(190, 202, 214), width=1)
    for val, lab in ((-4000, "-4000 m"), (0, "0 m"), (2000, "2000 m"), (4000, "4000 m+"), (5500, "")):
        px = bx + (val + 4000) / 9500.0 * bw
        draw.line([(px, ly + bh), (px, ly + bh + 7)], fill=(210, 222, 234), width=1)
        if lab:
            draw.text((px, ly + bh + 12), lab, font=f_tiny, fill=(170, 188, 204), anchor="mt")
    # river legend
    ry = ly + 78
    draw.text((bx, ry), "手绘河网 · 共享 f^0.85 河宽律（与 16K 导出图一致）", font=f_small,
              fill=(190, 208, 224))
    lx = bx + 720
    for tier, label in ((1, "大江主干"), (2, "一级支流"), (3, "细溪")):
        w = river_width_px(tier, 0.85, 1.0, map_width=mw)
        wi = max(1, int(round(w * 0.62)))
        draw.line([(lx, ry + 10), (lx + 72, ry + 10)], fill=(7, 38, 56), width=wi + 2)
        draw.line([(lx, ry + 10), (lx + 72, ry + 10)], fill=(126, 226, 255), width=wi)
        draw.text((lx + 80, ry + 10), label, font=f_tiny, fill=(180, 200, 220), anchor="lm")
        lx += 180
    # footer
    draw.text((W // 2, H - 34),
              "GEO ATLAS STUDIO  |  通用地理 · 气候 · 水文 16K 编辑器  |  Robinson Projection",
              font=f_tiny, fill=(110, 132, 152), anchor="mm")
    out_dir = ensure_dir(project.path / "gallery")
    name = "poster_hypsometric.png" if kind == "terrain" else "poster_clay.png"
    path = out_dir / name
    img.save(path, format="PNG")
    return path


# --------------------------------------------------------------------------
# Temperature / precipitation four-panel
# --------------------------------------------------------------------------
def _colorize_field(arr, stops, vmin, vmax, out_w, out_h):
    im = Image.fromarray(np.asarray(arr, dtype=np.float32), mode="F").resize(
        (out_w, out_h), Image.Resampling.BILINEAR)
    a = np.array(im, dtype=np.float32)
    vals = np.array([s[0] for s in stops], dtype=np.float32)
    cols = np.array([_hex(s[1]) for s in stops], dtype=np.float32)
    out = np.empty((out_h, out_w, 3), dtype=np.float32)
    for c in range(3):
        out[..., c] = np.interp(np.clip(a, vmin, vmax), vals, cols[:, c])
    return out.astype(np.uint8), a


def _panel_colorbar(draw, x, y, w, stops, vmin, vmax, font, fmt="{:.0f}"):
    n = 160
    xs = np.linspace(vmin, vmax, n)
    vals = np.array([s[0] for s in stops], dtype=np.float32)
    cols = np.array([_hex(s[1]) for s in stops], dtype=np.float32)
    bar = np.zeros((10, n, 3), dtype=np.uint8)
    for c in range(3):
        bar[:, :, c] = np.interp(xs, vals, cols[:, c]).astype(np.uint8)[None, :]
    draw.rectangle([x - 48, y + 4, x + w + 48, y + 18], fill=(16, 26, 38))
    # paste via drawing small rectangles (cheap)
    for i in range(n):
        draw.line([(x + i, y), (x + i, y + 9)], fill=tuple(int(v) for v in bar[0, i]))
    draw.rectangle([x, y, x + w - 1, y + 9], outline=(150, 170, 188), width=1)
    for frac, val in ((0.0, vmin), (0.5, (vmin + vmax) / 2), (1.0, vmax)):
        px = x + frac * (w - 1)
        lab = fmt.format(val)
        draw.text((px, y + 13), lab, font=font, fill=(170, 188, 204), anchor="mt")


def make_climate_panel(project, out_size=(1600, 1240)):
    d = derive_climate(project)
    if d is None:
        raise ValueError("climate output not available; run engine first")
    W, H = out_size
    img = _gradient_background(W, H)
    draw = ImageDraw.Draw(img)
    f_title = load_font(40, True)
    f_sub = load_font(21, False)
    f_lab = load_font(24, True)
    f_tiny = load_font(16, False)
    draw.text((W // 2, 54), "气温与降水四联图  ·  1月 / 7月", font=f_title,
              fill=(240, 222, 180), anchor="mm")
    draw.text((W // 2, 96),
              f"{project.name}  |  uuz 12 个月物理场 · 混合海岸隔离降尺度 · 叠加 climate_overrides.json",
              font=f_sub, fill=(160, 180, 198), anchor="mm")
    draw.line([(60, 122), (W - 60, 122)], fill=(70, 92, 112), width=1)
    temp = d["temp_surface"]
    precip = d["precip"]
    # global display range fixed for comparability
    t_stops = TEMP_STOPS
    p_stops = PRECIP_STOPS
    panels = [
        (0, 0, "1月 气温 (°C)", temp[0], t_stops, -30, 35),
        (0, 1, "1月 降水 (mm/月)", precip[0], p_stops, 0, 600),
        (1, 0, "7月 气温 (°C)", temp[6], t_stops, -30, 35),
        (1, 1, "7月 降水 (mm/月)", precip[6], p_stops, 0, 600),
    ]
    margin_x, gap_x, gap_y = 52, 28, 56
    pw = (W - margin_x * 2 - gap_x) // 2
    ph = (H - 150 - gap_y * 2) // 2
    top0 = 148
    for col, row, title, arr, stops, vmin, vmax in panels:
        x = margin_x + col * (pw + gap_x)
        y = top0 + row * (ph + gap_y)
        draw.rounded_rectangle([x - 8, y - 8, x + pw + 8, y + ph + 58], radius=12,
                               fill=(15, 25, 37), outline=(55, 76, 96), width=1)
        draw.text((x + 6, y), title, font=f_lab, fill=(230, 226, 214))
        rgb, arr_res = _colorize_field(arr, stops, vmin, vmax, pw, ph - 24)
        img.paste(Image.fromarray(rgb, "RGB"), (x, y + 32))
        # border
        draw.rectangle([x, y + 32, x + pw - 1, y + 31 + (ph - 24) - 1],
                       outline=(76, 96, 116), width=1)
        sub = ("全球均值 %.1f°C  |  陆地均值 %.1f°C" % (float(np.nanmean(arr)), float(np.nanmean(np.where(d["ds"]["land_mask"], arr, np.nan))))) if "气温" in title else ("全球均值 %.0f mm/月" % float(np.nanmean(arr)))
        draw.text((x + pw - 4, y), sub, font=f_tiny, fill=(150, 170, 190), anchor="rt")
        _panel_colorbar(draw, x + 6, y + 32 + (ph - 24) + 8, 220, stops, vmin, vmax, f_tiny,
                        "{:.0f}°C" if "气温" in title else "{:.0f} mm")
    draw.text((W - 52, H - 24), "Peel 30 类气候图例见主界面动态图例", font=f_tiny,
              fill=(120, 140, 160), anchor="rm")
    out_dir = ensure_dir(project.path / "gallery")
    path = out_dir / "climate_4panel.png"
    img.save(path, format="PNG")
    return path


# --------------------------------------------------------------------------
# Warm/cold currents + monsoon nautical chart
# --------------------------------------------------------------------------
def _arrow(draw, x0, y0, x1, y1, color, width=2, head=8):
    draw.line([(x0, y0), (x1, y1)], fill=color, width=width)
    ang = math.atan2(y1 - y0, x1 - x0)
    for da in (2.5, -2.5):
        draw.line([(x1, y1), (x1 + head * math.cos(ang + da), y1 + head * math.sin(ang + da))],
                  fill=color, width=width)


def make_ocean_monsoon_chart(project, out_size=(1600, 1180)):
    d = derive_climate(project)
    if d is None:
        raise ValueError("climate output not available")
    W, H = out_size
    img = _gradient_background(W, H)
    draw = ImageDraw.Draw(img)
    f_title = load_font(40, True)
    f_sub = load_font(20, False)
    f_lab = load_font(19, True)
    f_tiny = load_font(15, False)
    draw.text((W // 2, 52), "寒暖流与季风航海图", font=f_title,
              fill=(240, 222, 180), anchor="mm")
    draw.text((W // 2, 94),
              "RK2 零上陆流线（基于 ocean_u/v.bin 与 SST） · 1月/7月季风（uuz wind_u/v）",
              font=f_sub, fill=(160, 180, 198), anchor="mm")
    draw.line([(56, 120), (W - 56, 120)], fill=(70, 92, 112), width=1)
    mw = W - 120
    mh = int(round(mw * project.height / project.width))
    mx, my = 60, 150
    # dark base map
    base = render_full_map(project, kind="terrain", out_width=mw, with_rivers=False).resize(
        (mw, mh), Image.Resampling.LANCZOS)
    base = Image.eval(base, lambda v: int(v * 0.42))
    img.paste(base, (mx, my))
    _draw_graticule(draw, mx, my, mw, mh)
    # optional rivers
    rivers = project.load_rivers()
    if rivers.get("features"):
        _draw_rivers_projected(draw, rivers, mx, my, mw, mh, width_map=mw,
                               color=(84, 160, 190), outline=(6, 30, 44))

    def to_xy(lon, lat):
        return (mx + (lon + 180.0) / 360.0 * mw,
                my + (90.0 - lat) / 180.0 * mh)

    # streamlines
    sl = get_streamlines(project)
    for feat in sl.get("features", []):
        coords = feat["geometry"]["coordinates"]
        props = feat.get("properties") or {}
        col = (255, 112, 78) if props.get("thermal") == "warm" else (86, 186, 255)
        pts = [to_xy(c[0], c[1]) for c in coords]
        if len(pts) < 2:
            continue
        # split at antimeridian wraps (>180 deg longitude jump)
        runs = []
        cur = [pts[0]]
        for k in range(1, len(coords)):
            if abs(coords[k][0] - coords[k - 1][0]) > 180:
                if len(cur) >= 2:
                    runs.append(cur)
                cur = [pts[k]]
            else:
                cur.append(pts[k])
        if len(cur) >= 2:
            runs.append(cur)
        for run in runs:
            draw.line(run, fill=col, width=2)
            # arrowheads at mid & 3/4 of each continuous run
            for frac in (0.5, 0.78):
                idx = int(frac * (len(run) - 2))
                if 0 <= idx and idx + 1 < len(run):
                    x0, y0 = run[idx]; x1, y1 = run[idx + 1]
                    if math.hypot(x1 - x0, y1 - y0) > 1.0:
                        _arrow(draw, x0, y0, x1, y1, col, width=2, head=6)
    # monsoon wind arrows from engine fields
    fields = d["fields"]
    wu = fields["wind_u"]; wv = fields["wind_v"]
    ew, eh = fields["W"], fields["H"]
    for month, col, label_off in ((0, (242, 193, 78), -1), (6, (112, 224, 190), 1)):
        nx = 14; ny = max(5, int(round(nx * project.height / project.width)))
        for iy in range(ny):
            for ix in range(nx):
                lon = -180 + (ix + 0.5) / nx * 360
                lat = 90 - (iy + 0.5) / ny * 180
                ex = int(np.clip((lon + 180) / 360 * ew, 0, ew - 1))
                ey = int(np.clip((90 - lat) / 180 * eh, 0, eh - 1))
                u = float(wu[month, ey, ex]); v = float(wv[month, ey, ex])
                sp = math.hypot(u, v)
                if sp < 0.6:
                    continue
                x, y = to_xy(lon, lat)
                length = min(34.0, 5.0 + sp * 3.0)
                dx = (u / sp) * length
                dy = -(v / sp) * length
                # offset slightly north/south to separate Jan/Jul
                y += label_off * 5
                _arrow(draw, x - dx / 2, y - dy / 2, x + dx / 2, y + dy / 2,
                       col, width=2, head=6)
    # border
    draw.rectangle([mx, my, mx + mw - 1, my + mh - 1], outline=(190, 170, 120), width=2)
    # legend panel
    ly = my + mh + 34
    draw.rounded_rectangle([56, ly - 12, W - 56, ly + 64], radius=12,
                           fill=(14, 24, 36), outline=(56, 78, 98), width=1)
    items = [
        ((255, 112, 78), "暖流（SST 高于纬向均值）"),
        ((86, 186, 255), "寒流（SST 低于纬向均值）"),
        ((242, 193, 78), "1月季风风向"),
        ((112, 224, 190), "7月季风风向"),
    ]
    x = 88
    for col, txt in items:
        draw.line([(x, ly + 16), (x + 46, ly + 16)], fill=col, width=4)
        draw.text((x + 56, ly + 16), txt, font=f_tiny, fill=(210, 222, 234), anchor="lm")
        x += 360
    draw.text((W - 88, ly + 46),
              f"流线 {len(sl.get('features', []))} 条 · 全部位于海洋格（零上陆）",
              font=f_tiny, fill=(140, 160, 180), anchor="rm")
    out_dir = ensure_dir(project.path / "gallery")
    path = out_dir / "ocean_monsoon.png"
    img.save(path, format="PNG")
    return path


# --------------------------------------------------------------------------
# Gallery manifest / regeneration
# --------------------------------------------------------------------------
def gallery_manifest(project, base_url=""):
    out = []
    gallery_dir = project.path / "gallery"
    for key, title, desc in GALLERY_ITEMS:
        path = gallery_dir / (key + ".png")
        exists = path.exists()
        mtime = int(path.stat().st_mtime) if exists else 0
        if base_url:
            url = f"{base_url}/api/gallery/image?project={project.name}&name={key}.png&v={mtime}"
        else:
            url = path.as_posix() if exists else ""
        out.append({
            "key": key, "title": title, "desc": desc, "filename": key + ".png",
            "exists": exists, "mtime": mtime, "url": url,
            "path": str(path),
        })
    return out


def regenerate_gallery(project, kind="all"):
    errors = []
    generated = []
    try:
        if kind in ("all", "climate_4panel"):
            generated.append(str(make_climate_panel(project)))
    except Exception as exc:
        errors.append({"kind": "climate_4panel", "error": str(exc)})
    try:
        if kind in ("all", "ocean_monsoon"):
            generated.append(str(make_ocean_monsoon_chart(project)))
    except Exception as exc:
        errors.append({"kind": "ocean_monsoon", "error": str(exc)})
    try:
        if kind in ("all", "poster_hypsometric"):
            generated.append(str(make_robinson_poster(project, "terrain")))
    except Exception as exc:
        errors.append({"kind": "poster_hypsometric", "error": str(exc)})
    try:
        if kind in ("all", "poster_clay"):
            generated.append(str(make_robinson_poster(project, "clay")))
    except Exception as exc:
        errors.append({"kind": "poster_clay", "error": str(exc)})
    return {"generated": generated, "errors": errors, "gallery": gallery_manifest(project)}


# --------------------------------------------------------------------------
# Terray interface
# --------------------------------------------------------------------------
def export_terray_geotiff(project):
    bounds = project.manifest.get("bounds_deg") or [-180.0, 180.0, -90.0, 90.0]
    out_dir = ensure_dir(project.path / "exports")
    path = out_dir / "terray_feed_geotiff.tif"
    write_geotiff_float32(path, project.dem, nodata=-9999.0, bounds=bounds,
                          sea_level=float(project.sea_level_m))
    return {
        "path": str(path),
        "size_bytes": path.stat().st_size,
        "width": project.width, "height": project.height,
        "nodata": -9999.0,
        "ocean_cutout": True,
        "terrain_version": project.state.get("terrain_version", 0),
    }


def bake_terray_tiles(project, img, size=256):
    """Bake 16K-style ortho PNG back into assets/tiles_terray pyramid tiles."""
    out_dir = ensure_dir(project.path / "assets" / "tiles_terray")
    # clear old
    for p in out_dir.rglob("*.png"):
        try:
            p.unlink()
        except OSError:
            pass
    W, H = project.width, project.height
    max_z = native_max_zoom(W, H, size)
    count = 0
    for z in range(0, max_z + 1):
        nx, ny, wz, hz = tile_layout(W, H, z, size)
        im = img.resize((wz, hz), Image.Resampling.LANCZOS)
        for tx in range(nx):
            for ty in range(ny):
                tile = Image.new("RGBA", (size, size), (0, 0, 0, 0))
                x0 = tx * size; y0 = ty * size
                x1 = min(wz, x0 + size); y1 = min(hz, y0 + size)
                if x1 > x0 and y1 > y0:
                    crop = im.crop((x0, y0, x1, y1)).convert("RGBA")
                    tile.paste(crop, (0, 0))
                zp = ensure_dir(out_dir / str(z))
                (zp / f"{tx}_{ty}.png").write_bytes(encode_png(tile))
                count += 1
    return count


def ingest_terray_png(project, data_bytes, filename="terray_ortho.png"):
    raw = bytes(data_bytes)
    im = Image.open(io.BytesIO(raw)).convert("RGB")
    ortho = project.path / "assets" / "terray_ortho.png"
    ensure_dir(ortho.parent)
    # save normalized PNG atomically
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    atomic_write_bytes(ortho, buf.getvalue())
    tiles = bake_terray_tiles(project, im)
    info = {
        "filename": filename,
        "width": im.width, "height": im.height,
        "ortho_path": "assets/terray_ortho.png",
        "tile_count": tiles,
        "baked_at": int(time.time()),
        "terrain_version": project.state.get("terrain_version", 0),
    }
    atomic_write_json(project.path / "assets" / "terray_ingest.json", info)
    return info
