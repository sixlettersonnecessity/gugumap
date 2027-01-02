# -*- coding: utf-8 -*-
"""XUZHI-ART-POLISH-001 材质库统一化脚本（在两个 prepare_* 脚本之后运行）。

做两件事：

1) 7 组旧 512x512 材质 LANCZOS 升采样到 1024x1024。
   原因：WebGL2 的 7 层 TEXTURE_2D_ARRAY 要求所有层同分辨率，而本任务
   新增的真实碎田为原生 1024x1024，故整库统一到 1024（升采样不引入
   新细节，只放大既有无缝母版，首尾接缝性质保持不变）。

2) 把 Poly Haven CC0 耕土位移（28%）混入诺曼底碎田的 micro_height，
   让真实树篱 / 田块结构之外再叠加开源耕土的田垄与土路微细节。

3) 同步 manifest.json（size / attribution / license / total_bytes）与 SOURCES.md。

用法：
    python scripts/prepare_art_polish_library.py
"""
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
MDIR = ROOT / "web" / "assets" / "materials"
sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare_polish_materials as ppm  # noqa: E402  (same dir)

TARGET = 1024
CC0_MIX = 0.28
FARM_ID = "normandy_hedgerow"
CC0_ID = "cc0_tilled_soil"


def upsample(path):
    """Upscale a 512 master to 1024 (LANCZOS). Returns True when written."""
    with Image.open(path) as im:
        if im.size == (TARGET, TARGET):
            return False
        out = im.convert("RGB").resize((TARGET, TARGET), Image.Resampling.LANCZOS)
    out.save(path, optimize=True)
    return True


def blend_cc0_micro():
    """Mix the CC0 tilled-soil displacement into the real patchwork height."""
    n_path = MDIR / (FARM_ID + "_micro_height.png")
    c_path = MDIR / (CC0_ID + "_micro_height.png")
    n = np.asarray(Image.open(n_path).convert("RGB"), dtype=np.float32)
    with Image.open(c_path) as im:
        c = np.asarray(im.convert("RGB").resize((TARGET, TARGET), Image.Resampling.LANCZOS),
                       dtype=np.float32)
    mixed = n * (1.0 - CC0_MIX) + c * CC0_MIX
    Image.fromarray(np.clip(np.rint(mixed), 0, 255).astype(np.uint8), "RGB").save(
        n_path, optimize=True)
    return mixed


def seam_stats(path):
    a = np.asarray(Image.open(path).convert("RGB"), dtype=np.float32)
    dx = float(np.median(np.abs(a[:, -1, :] - a[:, 0, :])))
    dy = float(np.median(np.abs(a[-1, :, :] - a[0, :, :])))
    adjx = float(np.mean(np.abs(np.diff(a, axis=1))))
    adjy = float(np.mean(np.abs(np.diff(a, axis=0))))
    return dx, dy, adjx, adjy


def main():
    doc = json.loads((MDIR / "manifest.json").read_text(encoding="utf-8"))
    mats = doc["materials"]
    changed = []
    for m in mats:
        for key in ("albedo", "micro_height"):
            p = MDIR / m[key]
            if upsample(p):
                changed.append(m["id"])
        if int(m.get("size", 512)) != TARGET:
            m["size"] = TARGET
    blend_cc0_micro()
    for m in mats:
        if m["id"] == FARM_ID:
            m["attribution"] = (ppm.EOX_ATTR + "；micro_height 混入 " + ppm.PH_ATTR +
                                " 位移（28%%）")
            m["license"] = "CC BY 4.0 / CC0 1.0"
            m["desc"] = (m.get("desc", "") +
                         "；micro_height 混入 CC0 耕土位移 28%，叠加田垄 / 土路微细节")
    total = 0
    for m in mats:
        for key in ("albedo", "micro_height"):
            total += (MDIR / m[key]).stat().st_size
    doc["total_bytes"] = int(total)
    doc["license_note"] = (
        "混合许可：%d 组 EOX Sentinel-2 cloudless 2016 派生材质为 CC BY 4.0；"
        "1 组开源 CC0 材质为 CC0 1.0；%s 的 micro_height 另混入 28%% Poly Haven "
        "farm_soil 位移（CC0 1.0）。逐组许可见 materials[].license。"
        % (len(mats) - 1, FARM_ID))
    (MDIR / "manifest.json").write_text(
        json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    ppm.write_sources_md(MDIR, doc)

    extra = [
        "",
        "## 三、整库 1024 统一与 CC0 耕土混合（XUZHI-ART-POLISH-001 收尾）",
        "",
        "- WebGL2 的 7 层微材质使用 TEXTURE_2D_ARRAY，各层必须同分辨率；"
        "本任务新增的真实碎田为原生 1024x1024，故把原有 7 组 512x512 无缝母版"
        "以 LANCZOS 升采样到 1024x1024（不引入新细节，首尾接缝性质保持不变），"
        "整库统一为 1024x1024；",
        "- 诺曼底碎田的 micro_height = 卫星派生高度 72%% + Poly Haven farm_soil "
        "（CC0 1.0）位移 28%%，叠加田垄 / 土路微细节，R = 高度、G/B = 微法线 xy；",
        "- 生成脚本：scripts/prepare_art_polish_library.py（在 "
        "prepare_materials.py 与 prepare_polish_materials.py 之后运行）。",
        "",
    ]
    src_path = MDIR / "SOURCES.md"
    with src_path.open("a", encoding="utf-8") as f:
        f.write("\n".join(extra))
    print("upscaled groups:", sorted(set(changed)))
    print("materials:", len(mats), "total_bytes:", total)
    for m in mats:
        if m["id"] in (FARM_ID, "farmland_patchwork"):
            print(m["id"], "seam", seam_stats(MDIR / m["albedo"]))


if __name__ == "__main__":
    main()
