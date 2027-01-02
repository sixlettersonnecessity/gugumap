# -*- coding: utf-8 -*-
"""WebGL2 terrain textures: 16-bit RG8 packing precision + material library checks."""
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from core import webgl_textures as WT

STUDIO_DIR = Path(__file__).resolve().parent.parent
MATERIAL_IDS = [
    "plains_fertile",
    "forest_canopy",
    "steppe_arid",
    "rock_alpine",
    "snow_ice",
    "ocean_bed",
    "normandy_hedgerow",
]


def test_rg8_height_packing_precision():
    """16-bit RG8 packing must round-trip with error < 0.5 m and no 8-bit terraces."""
    w, h = 512, 256
    # a wide world span (-9000 .. +8000 m) plus fine continuous detail
    xs = np.linspace(-9000.0, 8000.0, w, dtype=np.float64)
    ys = np.linspace(0.0, 1300.0, h, dtype=np.float64)
    elev = xs[None, :] + ys[:, None] * 0.001 + 0.37 * np.sin(np.linspace(0, 18 * np.pi, w))[None, :]
    elev = elev.astype(np.float64)

    vmin, vmax = WT.height_range(elev)
    assert vmin <= float(elev.min()) and vmax >= float(elev.max())
    assert vmax - vmin >= 17000.0

    moisture = np.clip((elev - vmin) / (vmax - vmin), 0.0, 1.0)
    mask = np.where(elev > 0.0, WT.MASK_LAND, WT.MASK_OCEAN).astype(np.uint8)
    max_err, mean_err, rgba = WT.roundtrip_error_rg8(elev, vmin, vmax)

    assert max_err < 0.5, "RG8 round-trip max error too large: %.4f m" % max_err
    assert mean_err < 0.25, "RG8 round-trip mean error too large: %.4f m" % mean_err
    # the 16-bit step for this span is ~0.26 m => half-step ~0.13 m, far below 0.5 m
    assert max_err <= (vmax - vmin) / 65535.0 * 0.5 + 1e-3

    # prove there are far more than 256 distinct elevation levels (no 8-bit staircase)
    codes = rgba[..., 0].astype(np.uint32) * 256 + rgba[..., 1].astype(np.uint32)
    assert len(np.unique(codes)) > 256
    assert int(codes.min()) == 0 or int(codes.min()) == 0
    assert int(codes.max()) <= 65535
    assert int(codes.min()) < 5 and int(codes.max()) > 65500

    # PNG encode/decode keeps bytes intact (no premultiplied alpha loss)
    png = WT.encode_rgba_png(rgba, compress_level=1)
    dec = WT.decode_rgba_png(png)
    assert dec.shape == rgba.shape
    assert np.array_equal(dec[..., 0], rgba[..., 0])
    assert np.array_equal(dec[..., 1], rgba[..., 1])
    assert np.array_equal(dec[..., 2], rgba[..., 2])

    # moisture hint round-trip (alpha encoded in 1..255 to survive premultiplied decoders)
    rgba2 = WT.pack_height_rg8(elev, vmin, vmax, mask=mask, moisture=moisture)
    assert int(rgba2[..., 3].min()) >= 1 and int(rgba2[..., 3].max()) <= 255
    back, mask_back, moist_back = WT.unpack_height_rg8(
        WT.decode_rgba_png(WT.encode_rgba_png(rgba2, 1)), vmin, vmax
    )
    assert float(np.abs(back - elev).max()) < 0.5
    assert np.allclose(mask_back, mask.astype(np.float64) / 255.0, atol=1e-6)
    assert float(np.abs(moist_back - moisture.astype(np.float32)).max()) < 0.005


def test_rg8_default_terrain_scale_roundtrip():
    """At a typical planet elevation span (~10 km) the error stays below 0.5 m."""
    rng = np.random.default_rng(20270101)
    elev = rng.uniform(-5258.0, 4618.0, size=(180, 320)).astype(np.float64)
    max_err, mean_err, _ = WT.roundtrip_error_rg8(elev)
    assert max_err < 0.5, max_err
    assert mean_err < 0.2, mean_err


def test_materials_manifest_and_attribution():
    mdir = STUDIO_DIR / "web" / "assets" / "materials"
    man_path = mdir / "manifest.json"
    assert man_path.exists(), "materials manifest.json missing"
    man = json.loads(man_path.read_text(encoding="utf-8"))

    assert man["license"] == "CC BY 4.0"
    assert "creativecommons.org/licenses/by/4.0" in man["license_url"]
    assert "Sentinel-2 cloudless" in man["attribution"]
    assert "EOX IT Services" in man["attribution"]
    assert "2016" in man["attribution"]
    assert man["source_url"].startswith("https://tiles.maps.eox.at/")

    mats = {m["id"]: m for m in man["materials"]}
    assert set(MATERIAL_IDS).issubset(set(mats.keys()))
    assert {"normandy_hedgerow", "tuscany_hills", "sichuan_linpan", "cc0_tilled_soil"} <= set(mats.keys())
    assert len(man["materials"]) >= 7

    total_bytes = 0
    for mid in MATERIAL_IDS:
        m = mats[mid]
        exp_size = int(m.get("size", 512))
        alb = mdir / m["albedo"]
        mic = mdir / m["micro_height"]
        assert alb.exists(), "missing albedo " + m["albedo"]
        assert mic.exists(), "missing micro_height " + m["micro_height"]
        assert alb.name != mic.name
        for p in (alb, mic):
            total_bytes += p.stat().st_size
            with Image.open(p) as im:
                assert im.size == (exp_size, exp_size), (p.name, im.size)
                allowed = ("RGB", "RGBA") if p is alb else ("L", "RGB", "RGBA")
                assert im.mode in allowed, (p.name, im.mode)
                arr = np.asarray(im.convert("RGB"), dtype=np.float32) / 255.0
                assert float(arr.std()) > 0.01, "texture looks empty: " + p.name
        # micro_height should carry real spatial detail (R = height, G/B = normal XY)
        with Image.open(mic) as im:
            m = np.asarray(im, dtype=np.float32)
        g = m[..., 0] if m.ndim == 3 else m
        assert float(g.std()) > 3.0, (mid, float(g.std()))
        assert float(g.min()) < 110.0 and float(g.max()) > 150.0, (mid, float(g.min()), float(g.max()))
        if m.ndim == 3 and m.shape[2] >= 3:
            assert float(m[..., 1].std()) > 3.0, (mid, "normal X channel flat")
            assert float(m[..., 2].std()) > 3.0, (mid, "normal Y channel flat")

    # total library size (11 groups, 1024x1024 each)
    assert 2.0 * 1024 * 1024 <= total_bytes <= 64.0 * 1024 * 1024, total_bytes

    # snow_ice must be bright & near-neutral (no dirty grey snow source)
    with Image.open(mdir / mats["snow_ice"]["albedo"]) as im:
        snow = np.asarray(im.convert("RGB"), dtype=np.float32)
    assert snow.mean() > 200.0, snow.mean()
    assert (snow.max(axis=2).mean() - snow.min(axis=2).mean()) < 12.0

    # normandy_hedgerow: real pre-modern patchwork (hedges / olive / ochre) and tile-safe seams
    with Image.open(mdir / mats["normandy_hedgerow"]["albedo"]) as im:
        farm = np.asarray(im.convert("RGB"), dtype=np.float32)
    assert farm.std() > 18.0, farm.std()
    assert farm[..., 0].mean() > farm[..., 2].mean(), "farmland should read warm/earthy, not cold"
    seam_x = float(np.abs(farm[:, 0] - farm[:, -1]).mean())
    seam_y = float(np.abs(farm[0, :] - farm[-1, :]).mean())
    adj_x = float(np.abs(np.diff(farm, axis=1)).mean())
    adj_y = float(np.abs(np.diff(farm, axis=0)).mean())
    assert seam_x <= adj_x * 1.8 + 2.0, (seam_x, adj_x)
    assert seam_y <= adj_y * 1.8 + 2.0, (seam_y, adj_y)

    # attribution file
    src = (mdir / "SOURCES.md").read_text(encoding="utf-8")
    assert "CC BY 4.0" in src
    assert "creativecommons.org/licenses/by/4.0" in src
    assert "Sentinel-2 cloudless" in src
    assert "EOX IT Services GmbH" in src
    assert "2016" in src
    assert "s2cloudless_3857" in src
    for mid in MATERIAL_IDS:
        assert mid in src


def test_weights_packing_and_project_textures(make_world):
    """Weight packing stays in [1,255] alpha, and project textures build + cache."""
    wet = np.linspace(0.0, 1.0, 64, dtype=np.float32)[None, :].repeat(32, axis=0)
    temp = np.linspace(-40.0, 35.0, 32, dtype=np.float32)[:, None].repeat(64, axis=1)
    slope = np.linspace(0.0, 1.0, 64, dtype=np.float32)[None, :].repeat(32, axis=0)
    forest = np.full((32, 64), 0.5, dtype=np.float32)
    rgba = WT.pack_weights_rgba(wet, temp, slope, forest)
    assert rgba.shape == (32, 64, 4)
    assert rgba.dtype == np.uint8
    assert int(rgba[..., 3].min()) >= 1 and int(rgba[..., 3].max()) <= 255
    assert int(rgba[..., 0].min()) == 0 and int(rgba[..., 0].max()) == 255
    dec = WT.decode_rgba_png(WT.encode_rgba_png(rgba, 1))
    assert np.array_equal(dec[..., 0], rgba[..., 0])

    proj = make_world(name="webgl_tex_world", w=96, h=54, seed=11)
    meta = WT.build_project_textures(proj)
    assert meta["schema"] == WT.SCHEMA
    assert Path(meta["height_path"]).exists()
    assert Path(meta["weights_path"]).exists()
    assert meta["max_roundtrip_error_m"] < 0.5, meta["max_roundtrip_error_m"]
    assert meta["height_step_m"] > 0.0
    assert meta["tex_width"] > 0 and meta["tex_height"] > 0
    assert "climate_fallback" in meta and isinstance(meta["has_climate"], bool)

    # cache is reused unless forced
    meta2 = WT.build_project_textures(proj)
    assert meta2["height_bytes"] == meta["height_bytes"]
    assert meta2["width"] == meta["width"] and meta2["height"] == meta["height"]

    # height PNG actually decodes and matches the DEM within 0.5 m
    rgba_h = WT.decode_rgba_png(Path(meta["height_path"]).read_bytes())
    assert rgba_h.shape[2] == 4
    elev_back, _, _ = WT.unpack_height_rg8(rgba_h, meta["height_min_m"], meta["height_max_m"])
    assert elev_back.shape == (meta["tex_height"], meta["tex_width"])
    assert float(elev_back.min()) >= meta["height_min_m"] - 1.0
    assert float(elev_back.max()) <= meta["height_max_m"] + 1.0

    # human land-use layer is built alongside height/weights and cached
    assert Path(meta["human_path"]).exists()
    hs = meta["human_stats"]
    assert hs["high_altitude_farm_pixels"] == 0
    assert hs["high_altitude_town_pixels"] == 0
    assert hs["high_altitude_human_pixels"] == 0
    assert hs["steep_human_pixels"] == 0
    assert hs["towns"] >= 0 and hs["roads"] >= 0
    hv = meta["human_vectors"]
    assert isinstance(hv["towns"], list) and isinstance(hv["roads"], list)
    assert hs["towns"] == len(hv["towns"])
    assert hs["roads"] == len(hv["roads"])
    hm = WT.decode_rgba_png(Path(meta["human_path"]).read_bytes())
    assert hm.shape[2] == 4 and hm.shape[:2] == (meta["tex_height"], meta["tex_width"])
    assert int(hm[..., 3].min()) == 255 and int(hm[..., 2].max()) == 0
    assert float(hm[..., 0].mean()) >= 0.0

    # manual regeneration by suitability seed updates the human mask/vectors only
    m3 = WT.rebuild_human(proj, seed=3)
    assert m3["human_seed"] == 3 and m3["human_stats"]["seed"] == 3
    assert Path(m3["human_path"]).exists()
    assert m3["height_bytes"] == meta["height_bytes"]

    manifest = WT.load_materials_manifest()
    assert manifest is not None and len(manifest["materials"]) >= 7


def test_human_landuse_mask_suitability_and_guards(make_world):
    """Farmland/town mask only grows on flat warm moist lowlands; mountains/cliffs stay zero."""
    proj = make_world(name="human_mask_world", w=96, h=54, seed=11)
    W, H = 192, 108
    elev = np.full((H, W), 260.0, dtype=np.float64)
    elev[:H // 3, :] = 4300.0            # cold high massif (must never receive human land use)
    slope = np.full((H, W), 0.06, dtype=np.float64)
    slope[:H // 3, :] = 0.25
    slope[H // 2:H // 2 + 8, :W // 3] = 0.95   # lowland cliff band (must also stay empty)
    land = elev > 0.0
    moisture = np.full((H, W), 0.45, dtype=np.float64)
    temp_c = np.where(elev > 2500.0, -14.0, 17.0)
    forest = np.zeros((H, W), dtype=np.float64)
    hint = np.zeros((H, W), dtype=np.float64)
    farm, town, peaks = WT.human_landuse_fields(
        proj, elev, land, moisture, temp_c, slope, forest, hint, W, H, 0.0, seed=0)
    assert farm.shape == (H, W) and town.shape == (H, W)
    assert float(farm.min()) >= 0.0 and float(farm.max()) <= 1.0
    assert float(town.min()) >= 0.0 and float(town.max()) <= 1.0
    high = elev > 2000.0
    assert float(farm[high].max()) == 0.0
    assert float(town[high].max()) == 0.0
    steep = slope > 0.85
    assert float(farm[steep].max()) == 0.0
    assert float(town[steep].max()) == 0.0
    lowland = (elev > 0.0) & (elev < 1000.0) & (slope < 0.5)
    assert float(farm[lowland].max()) > 0.2
    assert 1 <= len(peaks) <= 22
    for pk in peaks:
        assert 0.0 < pk["radius_cells"] <= 6.5
    # heterogeneous farm texture weights across the lowland
    assert float(farm[lowland].std()) > 0.02
    # RGBA packing layout: R = farm, G = town, B = 0, A = 255
    rgba = WT.pack_human_mask_rgba(farm, town)
    assert rgba.shape == (H, W, 4) and rgba.dtype == np.uint8
    assert np.array_equal(rgba[..., 0], np.clip(np.rint(farm * 255.0), 0, 255).astype(np.uint8))
    assert np.array_equal(rgba[..., 1], np.clip(np.rint(town * 255.0), 0, 255).astype(np.uint8))
    assert int(rgba[..., 2].max()) == 0 and int(rgba[..., 3].min()) == 255
    back = WT.decode_rgba_png(WT.encode_rgba_png(rgba, 1))
    assert np.array_equal(back, rgba)
