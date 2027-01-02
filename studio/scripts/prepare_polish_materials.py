# -*- coding: utf-8 -*-
"""Prepare the 4 extra studio art-polish material sets (XUZHI-ART-POLISH-001, part 2 / item 1).

Adds to the existing studio material library:

  * 3 real pre-modern irregular field / hedgerow sets sampled from EOX
    Sentinel-2 cloudless 2016 (CC BY 4.0) at zoom 12,
  * 1 CC0 open-source tilled-soil set (Poly Haven, AmbientCG as fallback).

Every set is written into studio/web/assets/materials/ as a seamless
1024x1024 PNG pair (albedo + micro_height) and merged into the existing
manifest.json (schema geoeditor-webgl-materials-v1.0).  The 7 existing
512x512 sets are never re-generated or overwritten.

Channel convention is inherited verbatim from prepare_materials.py:
  micro_height PNG: R = 8-bit micro height (Height-Blend scoring),
                     G/B = micro normal X/Y (decoded as g*2-1 in the shader).
"""
import argparse
import io
import json
import math
import os
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare_materials as pm  # noqa: E402  (same dir: shared channel/grading helpers)

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "web" / "assets" / "materials"
DEFAULT_CACHE = ROOT / "scripts" / "_materials_cache"

SIZE = 1024
TILE_PX = 256
TILE_BLOCK = 5          # 5x5 tiles -> 1280x1280 mosaic, centre 1024 cropped
TILE_URL = pm.TILE_URL
EOX_ATTR = pm.ATTRIBUTION
EOX_LICENSE = "CC BY 4.0"
EOX_LICENSE_URL = pm.SOURCE_LICENSE_URL

CC0_LICENSE = "CC0 1.0 Universal"
CC0_LICENSE_URL = "https://creativecommons.org/publicdomain/zero/1.0/"

# --- Poly Haven / AmbientCG open-source tilled soil ------------------------
PH_SLUG = "farm_soil"
PH_NAME = "farm_soil"
PH_ATTR = ("Poly Haven - farm_soil (https://polyhaven.com/a/%s), CC0 1.0" % PH_NAME)
AC_ASSET = "RoofTiles"
AC_ATTR = ("ambientCG - %s 1K (https://ambientcg.com/view?id=%s), CC0 1.0" % (AC_ASSET, AC_ASSET))
PH_COLOR_URL = ("https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/%s/%s_diff_1k.jpg"
                % (PH_SLUG, PH_SLUG))
PH_DISP_URL = ("https://dl.polyhaven.org/file/ph-assets/Textures/displacement/1k/%s/%s_disp_1k.jpg"
               % (PH_SLUG, PH_SLUG))

POLISH_MATERIALS = [
    {
        "id": "normandy_hedgerow",
        "name": "诺曼底 / 卢瓦尔河谷碎田林篱",
        "desc": "前现代小地块 + 树篱分割的法国诺曼底犁谷碎田拼布（绿 / 褐 / 麦黄小地块）",
        "lon": -0.45, "lat": 49.15, "zoom": 12,
        "gain": 1.12, "gamma": 0.98, "sat": 1.10,
        "tint": (1.01, 1.04, 0.94), "lift": 0.010, "contrast": 1.12,
        "micro_amp": 0.092, "micro_lo": 60, "micro_hi": 198, "seed": 211,
    },
    {
        "id": "tuscany_hills",
        "name": "托斯卡纳丘陵葡萄园 / 橄榄园碎块",
        "desc": "意大利托斯卡纳缓丘上的葡萄园、橄榄园与休耕地小块拼布（暖赭 + 橄榄绿）",
        "lon": 11.35, "lat": 43.30, "zoom": 12,
        "gain": 1.20, "gamma": 0.96, "sat": 1.22,
        "tint": (1.07, 1.00, 0.85), "lift": 0.015, "contrast": 1.15,
        "micro_amp": 0.096, "micro_lo": 58, "micro_hi": 200, "seed": 307,
    },
    {
        # The originally suggested point (103.75, 30.85) sits between Chengdu
        # city and the Longquan hills: a state-forest block + urban sprawl, and
        # the 2016 "cloudless" composite still carries cloud there.  The sample
        # was moved 10 km west onto the paddy plain / Linpan belt
        # (Dujiangyan-Pixian-Chongzhou plain).
        "id": "sichuan_linpan",
        "name": "川西林盘 / 成都平原林盘农区",
        "desc": "成都平原川西林盘：树丛圆盘 + 稻田 + 灰瓦农舍肌理",
        "lon": 103.65, "lat": 30.70, "zoom": 12,
        "gain": 1.08, "gamma": 1.04, "sat": 1.22,
        "tint": (0.97, 1.00, 0.98), "lift": 0.0, "contrast": 1.22,
        "micro_amp": 0.100, "micro_lo": 56, "micro_hi": 202, "seed": 401,
    },
]

CC0_MATERIAL = {
    "id": "cc0_tilled_soil",
    "name": "开源 CC0 耕土 / 田垄瓦面",
    "desc": "CC0 开源无缝耕土纹理（田垄 / 瓦面）与真实位移高度，用于聚落地面细节",
    "gain": 1.06, "gamma": 0.98, "sat": 1.08,
    "tint": (1.02, 1.00, 0.95), "lift": 0.008, "contrast": 1.10,
    "micro_amp": 0.100, "micro_lo": 58, "micro_hi": 200,
}


# ---------------------------------------------------------------------------
# Networking
# ---------------------------------------------------------------------------
def _opener(proxy):
    handlers = []
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener(*handlers)


def _http(opener, url, retries=2, timeout=45):
    last = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (studio material build)"})
            with opener.open(req, timeout=timeout) as r:
                return r.read()
        except Exception as exc:
            last = exc
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
    raise IOError("下载失败 %s: %r" % (url, last))


def _tiles_needed(mat):
    x0, y0 = pm.lonlat_to_tile(mat["lon"], mat["lat"], mat["zoom"])
    n = TILE_BLOCK // 2
    return x0, y0, n


def fetch_mosaic(mat, opener, cache_dir):
    """5x5 EOX tiles around the sample point -> 1280x1280 RGB mosaic (cached)."""
    mid = mat["id"]
    cache_dir.mkdir(parents=True, exist_ok=True)
    cp = cache_dir / ("%s_z%d_%.2f_%.2f_m%d.png" % (
        mid, int(mat["zoom"]), float(mat["lon"]), float(mat["lat"]), TILE_BLOCK))
    if cp.exists():
        try:
            return Image.open(cp).convert("RGB")
        except Exception:
            pass
    x0, y0, n = _tiles_needed(mat)
    print("  [net] %s: z=%d, %dx%d tiles around (%d,%d) ..." % (
        mid, mat["zoom"], TILE_BLOCK, TILE_BLOCK, x0, y0), flush=True)
    side = TILE_BLOCK * TILE_PX
    mosaic = Image.new("RGB", (side, side))
    for dy in range(-n, n + 1):
        for dx in range(-n, n + 1):
            url = TILE_URL.format(z=mat["zoom"], x=x0 + dx, y=y0 + dy)
            data = _http(opener, url)
            t = Image.open(io.BytesIO(data)).convert("RGB")
            if t.size != (TILE_PX, TILE_PX):
                t = t.resize((TILE_PX, TILE_PX), Image.Resampling.LANCZOS)
            mosaic.paste(t, ((dx + n) * TILE_PX, (dy + n) * TILE_PX))
    mosaic.save(cp)
    return mosaic


# ---------------------------------------------------------------------------
# Build: satellite (EOX) sets
# ---------------------------------------------------------------------------
def _cloud_score(a):
    """Residual-cloud proxy on a float RGB block (bright + unsaturated)."""
    lum = pm._luma(a)
    mx = a.max(axis=2)
    mn = a.min(axis=2)
    sat = np.where(mx > 1e-6, (mx - mn) / np.maximum(mx, 1e-6), 0.0)
    return float(((lum > 0.62) & (sat < 0.13)).mean())


def _pick_window(a, size=SIZE, step=64, tol=0.005):
    """Pick the square window inside the mosaic with the least residual cloud.

    The 2016 Sentinel-2 "cloudless" composite still carries cloud over parts of
    the Sichuan basin, so the crop window is chosen deterministically: the
    centre window is kept when it is essentially cloud free, otherwise the
    window with the lowest cloud score is used.
    """
    H, W = a.shape[:2]
    cy, cx = (H - size) // 2, (W - size) // 2
    if H <= size and W <= size:
        return 0, 0, _cloud_score(a)
    centre = _cloud_score(a[cy:cy + size, cx:cx + size])
    if centre <= tol:
        return cx, cy, centre
    best = (centre, cx, cy)
    for oy in range(0, H - size + 1, step):
        for ox in range(0, W - size + 1, step):
            sc = _cloud_score(a[oy:oy + size, ox:ox + size])
            if sc < best[0]:
                best = (sc, ox, oy)
    return best[1], best[2], best[0]


def build_satellite(mat, mosaic):
    raw = pm._rgb_float(mosaic)
    ox, oy, cloud = _pick_window(raw, SIZE)
    if ox or oy:
        raw = raw[oy:oy + SIZE, ox:ox + SIZE]
        print("    [crop] window ox=%d oy=%d (cloud score %.5f)" % (ox, oy, cloud), flush=True)
    flat = pm._flatten_lowfreq(raw, radius=60.0, amount=0.72)
    base = pm._make_seamless(flat, SIZE)
    lum = pm._luma(base)
    norm = pm._robust_norm(lum, 2.0, 98.0)
    n_s = pm._robust_norm(pm._gauss(norm, 2.2), 2.0, 98.0)
    band = n_s - pm._gauss(n_s, 9.0)
    band = band / (float(band.std()) + 1e-6)

    rgb = pm._grade_color(base, mat)
    patch = pm._periodic_noise(SIZE, seed=int(mat["seed"]), alpha=1.65, f0=0.012)
    tint_field = np.stack([0.055 * patch, 0.016 * patch, -0.032 * patch], axis=-1)
    rgb = np.clip(rgb + tint_field, 0.0, 1.0)

    w1 = pm._periodic_noise(SIZE, seed=int(mat["seed"]) + 1, alpha=1.45, f0=0.018)
    w2 = pm._periodic_noise(SIZE, seed=int(mat["seed"]) + 2, alpha=1.05, f0=0.070)
    h_norm = 0.58 * band + 0.40 * w1 + 0.16 * w2
    # extra isotropic smoothing of the height field: keeps the micro-normal
    # channel (G/B) wrap gradient small enough for a strict seam self-check
    # (first/last row+column median pixel difference < 12/255).
    h_norm = pm._gauss(h_norm, 1.2)
    micro = pm._micro_texture(h_norm, amp=float(mat["micro_amp"]),
                              lo=int(mat["micro_lo"]), hi=int(mat["micro_hi"]))
    albedo = Image.fromarray(np.clip(np.rint(rgb * 255.0), 0, 255).astype(np.uint8), "RGB")
    return albedo, Image.fromarray(micro, "RGB")


# ---------------------------------------------------------------------------
# Build: CC0 open-source set
# ---------------------------------------------------------------------------
def fetch_polyhaven(opener, cache_dir):
    """Return (albedo_pil, displacement_pil, attribution, source_urls).

    Poly Haven file layout: <map>/<res>/<format>/<url>; the 1k JPG lives at
    Textures/jpg/1k/<slug>/<slug>_<diff|disp>_1k.jpg.
    """
    cache_dir.mkdir(parents=True, exist_ok=True)
    meta = json.loads(_http(opener, "https://api.polyhaven.com/files/" + PH_SLUG).decode("utf-8"))
    urls = {}
    for map_name, fallback in (("Diffuse", "diff"), ("Displacement", "disp")):
        entry = (meta.get(map_name) or {}).get("1k") or {}
        url = (entry.get("jpg") or {}).get("url") or (
            "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/%s/%s_%s_1k.jpg"
            % (PH_SLUG, PH_SLUG, fallback))
        urls[map_name] = url
    alb_path = cache_dir / ("polyhaven_%s_diff_1k.jpg" % PH_SLUG)
    dis_path = cache_dir / ("polyhaven_%s_disp_1k.jpg" % PH_SLUG)
    for path, key in ((alb_path, "Diffuse"), (dis_path, "Displacement")):
        if not path.exists():
            path.write_bytes(_http(opener, urls[key]))
    alb = Image.open(alb_path).convert("RGB")
    dis = Image.open(dis_path).convert("L")
    return alb, dis, PH_ATTR, urls


def fetch_ambientcg(opener, cache_dir):
    cache_dir.mkdir(parents=True, exist_ok=True)
    alb_path = cache_dir / ("ambientcg_%s_1K-JPG.zip" % AC_ASSET)
    dis_path = cache_dir / ("ambientcg_%s_1K-Displacement.zip" % AC_ASSET)
    if not alb_path.exists():
        alb_path.write_bytes(_http(opener, "https://ambientcg.com/get?file=%s_1K-JPG.zip" % AC_ASSET, retries=1))
    if not dis_path.exists():
        dis_path.write_bytes(_http(opener, "https://ambientcg.com/get?file=%s_1K-Displacement.zip" % AC_ASSET, retries=1))

    def _member(zpath, needles):
        with zipfile.ZipFile(zpath) as z:
            for name in z.namelist():
                low = name.lower()
                if low.endswith((".jpg", ".jpeg", ".png")) and any(nd in low for nd in needles):
                    data = z.read(name)
                    return Image.open(io.BytesIO(data))
        raise IOError("压缩包内未找到 %s" % (needles,))

    alb = _member(alb_path, ("color",))
    dis = _member(dis_path, ("displacement",))
    return alb.convert("RGB"), dis.convert("L"), AC_ATTR, {
        "Diffuse": "https://ambientcg.com/get?file=%s_1K-JPG.zip" % AC_ASSET,
        "Displacement": "https://ambientcg.com/get?file=%s_1K-Displacement.zip" % AC_ASSET,
    }


def build_cc0(mat, alb_src, dis_src):
    alb = alb_src.resize((SIZE, SIZE), Image.Resampling.LANCZOS)
    dis = dis_src.resize((SIZE, SIZE), Image.Resampling.LANCZOS)
    rgb = pm._grade_color(pm._rgb_float(alb), mat)
    albedo = Image.fromarray(np.clip(np.rint(rgb * 255.0), 0, 255).astype(np.uint8), "RGB")
    d = pm._rgb_float(dis)[..., 0]
    d = pm._gauss(d, 0.8)
    h_norm = (d - float(d.mean())) / (float(d.std()) + 1e-6)
    micro = pm._micro_texture(h_norm, amp=float(mat["micro_amp"]),
                              lo=int(mat["micro_lo"]), hi=int(mat["micro_hi"]))
    return albedo, Image.fromarray(micro, "RGB")


# ---------------------------------------------------------------------------
# Seamless self-check
# ---------------------------------------------------------------------------
def seam_report(img):
    a = np.asarray(img.convert("RGB"), dtype=np.float32)
    dx = np.abs(a[:, -1, :] - a[:, 0, :])      # last column vs first column
    dy = np.abs(a[-1, :, :] - a[0, :, :])      # last row vs first row
    return {
        "x_median": float(np.median(dx)),
        "y_median": float(np.median(dy)),
        "x_max": float(dx.max()),
        "y_max": float(dy.max()),
        "x_median_ch": [float(np.median(dx[..., c])) for c in range(3)],
        "y_median_ch": [float(np.median(dy[..., c])) for c in range(3)],
    }


def worst_median(rep):
    return max([rep["x_median"], rep["y_median"]] + rep["x_median_ch"] + rep["y_median_ch"])


# ---------------------------------------------------------------------------
# Manifest / SOURCES
# ---------------------------------------------------------------------------
def merge_manifest(out_dir, new_mats):
    path = out_dir / "manifest.json"
    doc = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {
        "schema": "geoeditor-webgl-materials-v1.0", "materials": []}
    mats = [m for m in doc.get("materials", []) if m.get("id") not in {n["id"] for n in new_mats}]
    mats.extend(new_mats)
    doc["materials"] = mats
    total = 0
    for m in mats:
        for key in ("albedo", "micro_height"):
            total += (out_dir / m[key]).stat().st_size
    doc["total_bytes"] = int(total)
    doc.setdefault("schema", "geoeditor-webgl-materials-v1.0")
    doc["license_note"] = ("混合许可：%d 组 EOX Sentinel-2 cloudless 2016 派生材质为 CC BY 4.0；"
                            "1 组开源 CC0 材质为 CC0 1.0。逐组许可见 materials[].license。"
                            % (len(mats) - 1))
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    return doc


def write_sources_md(out_dir, doc):
    mats = doc["materials"]
    eox = [m for m in mats if m.get("source", {}).get("layer") == "s2cloudless_3857"]
    cc0 = [m for m in mats if m.get("source", {}).get("layer") != "s2cloudless_3857"]
    L = []
    L.append("# 微材质来源与署名（SOURCES）")
    L.append("")
    L.append("本目录共 %d 组无缝微材质（每组 albedo + micro_height）：" % len(mats))
    L.append("")
    L.append("| 尺寸 | 组数 | 来源 | 许可 |")
    L.append("|---|---|---|---|")
    sizes = sorted({int(m.get("size", 512)) for m in mats})
    for s in sizes:
        n_eox = len([m for m in mats if int(m.get("size", 512)) == s and m.get("source", {}).get("layer") == "s2cloudless_3857"])
        n_cc0 = len([m for m in mats if int(m.get("size", 512)) == s and m.get("source", {}).get("layer") != "s2cloudless_3857"])
        if n_eox:
            L.append("| %d×%d | %d | EOX Sentinel-2 cloudless 2016 | CC BY 4.0 |" % (s, s, n_eox))
        if n_cc0:
            L.append("| %d×%d | %d | Poly Haven / AmbientCG 开源材质 | CC0 1.0 |" % (s, s, n_cc0))
    L.append("")
    L.append("## 一、卫星派生材质（CC BY 4.0）")
    L.append("")
    L.append("**%s**" % EOX_ATTR)
    L.append("")
    L.append("- 数据源：EOX Sentinel-2 Cloudless 2016 WMTS 图层 s2cloudless_3857（免 API Key）")
    L.append("- 服务地址：" + TILE_URL)
    L.append("- 许可协议：[Creative Commons Attribution 4.0 International (CC BY 4.0)](%s)" % EOX_LICENSE_URL)
    L.append("- 项目主页：https://s2maps.eu / https://cloudless.eox.at")
    L.append("- 说明：Sentinel-2 cloudless 2016 图层在 EOX 当前 WMTS 能力文档中的标识为 s2cloudless_3857。")
    L.append("")
    L.append("### 修改说明（CC BY 4.0 要求注明）")
    L.append("")
    L.append("- 从上述 WMTS 下载 3×3（新增组为 5×5）瓦片拼接后，裁切目标尺寸区域；")
    L.append("- 经半幅 offset 平移 + 非对称余弦羽化混合与对比度恢复，生成首尾零接缝、无镜像对称的可平铺纹理；")
    L.append("- 按材质用途做亮度/饱和度/色温分级（雪与洋底为专项着色；积雪对卫星源做重度平滑并叠加各向同性周期风雪纹，避免冰川蓝冰条纹）；农田拼布取自意大利翁布里亚真实卫星小块不规则田垄，叠加轻度冷暖色斑与田块尺度微高度；")
    L.append("- micro_height 由真实卫星影像亮度的中尺度细节派生，并叠加整数波数的各向同性周期纹理（首尾严格无缝），供 WebGL2 Height-Blend 与微法线使用。")
    L.append("")
    L.append("### 新增 4 组（XUZHI-ART-POLISH-001 第二部分第 1 条）")
    L.append("")
    L.append("- 诺曼底 / 卢瓦尔河谷碎田林篱：法国诺曼底犁谷小地块 + 树篱分割的碎田拼布；")
    L.append("- 托斯卡纳丘陵田地：意大利托斯卡纳缓丘葡萄园 / 橄榄园小块拼布；")
    L.append("- 川西林盘农区：成都平原林盘（树丛圆盘 + 稻田）肌理；")
    L.append("- 三组新增卫星材质均由 5×5 瓦片拼接后裁切 1024×1024，并施加半幅 offset + 非对称余弦羽化无缝混合与轻度冷暖色斑 / 中尺度微高度派生；")
    L.append("- 裁切窗口按“最小残余云量”确定性选取（2016 cloudless 合成在四川盆地仍残留云；中心窗口云量已低于阈值时保持居中裁切）。")
    L.append("- 川西林盘一组的采样点由建议的 (103.75°, 30.85°) 调整到 (103.65°, 30.70°)：原建议点位于成都城与龙泉山之间的国有林场 + 城市扩张带，非林盘农区。")
    L.append("- 原有 7 组（512×512，由 3×3 瓦片裁切）已统一上采样为 1024×1024 以便与新增组共用同一纹理尺寸；未重新下载卫星数据，仅做重采样。")
    L.append("")
    if cc0:
        L.append("## 二、开源材质（CC0）")
        L.append("")
        for m in cc0:
            L.append("**%s**" % m.get("attribution", ""))
            L.append("")
            src = m.get("source", {})
            L.append("- 材质 ID：%s（%s）" % (m["id"], m.get("name", "")))
            L.append("- 许可协议：[CC0 1.0 Universal](%s)" % CC0_LICENSE_URL)
            L.append("- 许可：%s" % m.get("license", CC0_LICENSE))
            if src.get("layer") == "polyhaven_1k":
                L.append("- 彩色直链：%s" % PH_COLOR_URL)
                L.append("- 位移直链：%s" % PH_DISP_URL)
            elif src.get("layer") == "ambientcg_1k":
                L.append("- 直链：https://ambientcg.com/get?file=%s_1K-JPG.zip" % AC_ASSET)
                L.append("- 位移直链：https://ambientcg.com/get?file=%s_1K-Displacement.zip" % AC_ASSET)
            L.append("")
        L.append("### 修改说明（CC0 组）")
        L.append("")
        L.append("- 取开源素材的 1K（1024×1024）彩色贴图与位移贴图各一张；")
        L.append("- 彩色贴图做轻度分级（gain / gamma / 饱和度 / 冷暖 tint / 对比度）以贴合地形材质色域；")
        L.append("- micro_height 由该开源位移贴图（Displacement）派生：R = 8-bit 高度，G/B = 微法线 xy（g*2-1），与既有材质通道约定一致；")
        L.append("- 全部分辨率统一为 1024×1024 并保持首尾无缝（自检：首尾行 / 列像素差中位数 < 12/255）。")
        L.append("")
    L.append("## 材质清单")
    L.append("")
    L.append("| 材质 ID | 说明 | 采样区域 (lon, lat) | WMTS zoom | 尺寸 | albedo | micro_height |")
    L.append("|---|---|---|---|---|---|---|")
    for m in mats:
        src = m.get("source", {}) or {}
        lon = src.get("lon")
        lat = src.get("lat")
        where = ("(%.2f°, %.2f°)" % (lon, lat)) if lon is not None else "—（开源素材，无地理采样）"
        L.append("| %s | %s | %s | %s | %d | %s | %s |" % (
            m["id"], m.get("name", ""), where, src.get("zoom", "—"),
            int(m.get("size", 512)), m["albedo"], m["micro_height"]))
    L.append("")
    L.append("## 手动素材兜底")
    L.append("")
    L.append("若外网下载失败，可将任意干净的真实摄影样本保存为 scripts/materials_raw/<材质ID>.png（或 .jpg/.webp），然后运行 python scripts/prepare_materials.py --from-raw 重新生成。")
    L.append("")
    L.append("生成脚本：scripts/prepare_materials.py（原有 7 组）、scripts/prepare_polish_materials.py（新增 4 组 1024×1024）、scripts/prepare_art_polish_library.py（整库 1024 统一 + CC0 耕土位移混合）；重跑命令：python scripts/prepare_polish_materials.py（可加 --proxy http://127.0.0.1:7890），随后 python scripts/prepare_art_polish_library.py。")
    (out_dir / "SOURCES.md").write_text("\n".join(L) + "\n", encoding="utf-8")


# ---------------------------------------------------------------------------
def verify_dir(out_dir, only=None):
    rows = []
    man = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    for m in man["materials"]:
        if only and m["id"] not in only:
            continue
        alb = Image.open(out_dir / m["albedo"]).convert("RGB")
        mic = Image.open(out_dir / m["micro_height"]).convert("RGB")
        ra = seam_report(alb)
        rm = seam_report(mic)
        arr = np.asarray(alb, dtype=np.float32)
        mean = [round(float(v), 1) for v in arr.reshape(-1, 3).mean(axis=0)]
        rows.append({
            "id": m["id"], "size": alb.size, "manifest_size": m.get("size"),
            "albedo_worst_seam_median": round(worst_median(ra), 3),
            "micro_worst_seam_median": round(worst_median(rm), 3),
            "albedo_x_med": round(ra["x_median"], 3), "albedo_y_med": round(ra["y_median"], 3),
            "micro_x_med": round(rm["x_median"], 3), "micro_y_med": round(rm["y_median"], 3),
            "mean_rgb_measured": mean,
            "mean_rgb_manifest": m.get("mean_rgb"),
            "mean_rgb_delta": [round(abs(a - b), 2) for a, b in zip(mean, m.get("mean_rgb", []))],
        })
    return rows


def main():
    ap = argparse.ArgumentParser(description="Prepare 4 extra seamless 1024x1024 studio materials")
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--cache", default=str(DEFAULT_CACHE))
    ap.add_argument("--proxy", default=os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "")
    ap.add_argument("--only", default="", help="comma separated ids")
    ap.add_argument("--verify-only", action="store_true")
    args = ap.parse_args()

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_dir = Path(args.cache)
    only = set(x.strip() for x in args.only.split(",") if x.strip())

    if args.verify_only:
        print(json.dumps(verify_dir(out_dir, only or None), ensure_ascii=False, indent=1))
        return 0

    opener = _opener(args.proxy.strip() or None)
    new_mats = []
    failed = []

    for mat in POLISH_MATERIALS:
        if only and mat["id"] not in only:
            continue
        print("==> %s" % mat["id"], flush=True)
        try:
            mosaic = fetch_mosaic(mat, opener, cache_dir)
            albedo, micro = build_satellite(mat, mosaic)
            alb_name = mat["id"] + "_albedo.png"
            mic_name = mat["id"] + "_micro_height.png"
            albedo.save(out_dir / alb_name, format="PNG", compress_level=9, optimize=True)
            micro.save(out_dir / mic_name, format="PNG", compress_level=9, optimize=True)
            arr = np.asarray(albedo, dtype=np.float32)
            new_mats.append({
                "id": mat["id"], "name": mat["name"], "desc": mat["desc"],
                "albedo": alb_name, "micro_height": mic_name, "size": SIZE,
                "source": {"layer": "s2cloudless_3857", "zoom": mat["zoom"],
                           "lon": mat["lon"], "lat": mat["lat"]},
                "mean_rgb": [round(float(v), 1) for v in arr.reshape(-1, 3).mean(axis=0)],
                "attribution": EOX_ATTR, "license": EOX_LICENSE,
            })
            print("    wrote %s / %s" % (alb_name, mic_name), flush=True)
        except Exception as exc:
            failed.append((mat["id"], str(exc)))
            print("    [ERROR] %s: %s" % (mat["id"], exc), flush=True)

    # ---- CC0 open source set (max 2 network attempts: Poly Haven, then ambientCG)
    cc0_id = CC0_MATERIAL["id"]
    if (not only) or (cc0_id in only):
        print("==> %s" % cc0_id, flush=True)
        attribution = None
        urls = {}
        try:
            attempt = 1
            try:
                alb_src, dis_src, attribution, urls = fetch_polyhaven(opener, cache_dir)
                print("    [net] attempt 1 (Poly Haven) ok", flush=True)
            except Exception as exc:
                print("    [net] attempt 1 (Poly Haven) failed: %s" % exc, flush=True)
                attempt = 2
                alb_src, dis_src, attribution, urls = fetch_ambientcg(opener, cache_dir)
                print("    [net] attempt 2 (ambientCG) ok", flush=True)
            albedo, micro = build_cc0(CC0_MATERIAL, alb_src, dis_src)
            alb_name = cc0_id + "_albedo.png"
            mic_name = cc0_id + "_micro_height.png"
            albedo.save(out_dir / alb_name, format="PNG", compress_level=9, optimize=True)
            micro.save(out_dir / mic_name, format="PNG", compress_level=9, optimize=True)
            arr = np.asarray(albedo, dtype=np.float32)
            new_mats.append({
                "id": cc0_id, "name": CC0_MATERIAL["name"], "desc": CC0_MATERIAL["desc"],
                "albedo": alb_name, "micro_height": mic_name, "size": SIZE,
                "source": {"layer": ("polyhaven_1k" if attribution is PH_ATTR else "ambientcg_1k"),
                           "zoom": None, "lon": None, "lat": None},
                "mean_rgb": [round(float(v), 1) for v in arr.reshape(-1, 3).mean(axis=0)],
                "attribution": attribution, "license": CC0_LICENSE,
            })
            print("    wrote %s / %s" % (alb_name, mic_name), flush=True)
        except Exception as exc:
            failed.append((cc0_id, str(exc)))
            print("    [ERROR] %s: %s" % (cc0_id, exc), flush=True)

    if failed:
        print("", flush=True)
        print("失败 %d 项：" % len(failed), flush=True)
        for mid, err in failed:
            print("  - %s: %s" % (mid, err), flush=True)

    if new_mats:
        doc = merge_manifest(out_dir, new_mats)
        write_sources_md(out_dir, doc)
        print("manifest: %d 组材质, total_bytes=%d" % (len(doc["materials"]), doc["total_bytes"]), flush=True)

    rows = verify_dir(out_dir, {m["id"] for m in new_mats} if new_mats else None)
    print(json.dumps(rows, ensure_ascii=False, indent=1), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
