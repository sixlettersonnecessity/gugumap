# -*- coding: utf-8 -*-
"""XUZHI-SOIL-001 · soil & geology reasoning tests (5 fast unit tests).

  1. TWI / HAND discriminate a valley from a ridge
  2. membership normalisation + strict texture conservation + finite entropy
  3. parent material / anthropogenic tag effect, and 100% survival of the
     manual override after a simulated climate recompute
  4. mineralisation probability stays inside [0, 1] and is tagged as a
     probability, never as a fact
  5. a project without climate output returns a graceful empty state
"""
import os
from pathlib import Path

import numpy as np
import pytest

from core import soil as SOIL
from core import terrain as T
from core.project import create_project
from helpers import derive_project

STUDIO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def soil_world(tmp_path_factory):
    """A small procedural world with a real (bundled Mock) climate output."""
    root = tmp_path_factory.mktemp("soil_projects")
    mock_cli = STUDIO_ROOT / "engine" / "engine_cli.js"
    if mock_cli.exists():
        os.environ["GEO_EDITOR_ENGINE_CLI"] = str(mock_cli)
    dem = T.generate_procedural(96, 54, seed=11)
    proj = create_project("soil_world", 96, 54, dem, project_root=root)
    proj._derived = derive_project(proj)
    proj.state["has_climate"] = True
    proj.state["climate_version"] = 1
    proj.state["climate_stale"] = False
    proj.save_state()
    return proj


def _land_point(res):
    """A land cell of the working grid, expressed as (lon, lat)."""
    land = res["land_mask"]
    idx = np.argwhere(land)
    iy, ix = idx[len(idx) // 2]
    h = int(res["grid"]["h"])
    w = int(res["grid"]["w"])
    lat = 90.0 - (int(iy) + 0.5) / h * 180.0
    lon = -180.0 + (int(ix) + 0.5) / w * 360.0
    return float(lon), float(lat)


def test_twi_and_hand_separate_valley_from_ridge(soil_world):
    res = SOIL.compute(soil_world)
    assert res["available"] is True
    met = res["metrics"]
    twi = met["twi"]
    hand = met["hand"]
    acc = met["flow_accum_m2"]
    z = res["z"]
    land = res["land_mask"]
    assert np.all(np.isfinite(twi)), "TWI must never be NaN"
    assert np.all(np.isfinite(hand)), "HAND must never be NaN"
    acc_p = np.percentile(acc[land], [25, 80])
    z_p = np.percentile(z[land], 70)
    valley = land & (acc >= acc_p[1])
    ridge = land & (z >= z_p) & (acc <= acc_p[0])
    assert int(valley.sum()) > 0 and int(ridge.sum()) > 0
    twi_valley = float(twi[valley].mean())
    twi_ridge = float(twi[ridge].mean())
    hand_valley = float(hand[valley].mean())
    hand_ridge = float(hand[ridge].mean())
    assert twi_valley > twi_ridge + 1.0, (twi_valley, twi_ridge)
    assert hand_valley < hand_ridge, (hand_valley, hand_ridge)


def test_membership_normalisation_texture_conservation_and_entropy(soil_world):
    res = SOIL.compute(soil_world)
    memb = res["membership"]
    assert memb.shape[0] == 17, "WRB 17 selected classes"
    assert np.all(np.isfinite(memb)) and np.all(memb >= 0.0)
    totals = memb.sum(axis=0)
    assert np.allclose(totals, 1.0, atol=1e-4), "memberships must sum to 1.0"
    props = res["props"]
    for key in ("om", "ph", "sand", "silt", "clay", "depth", "sal", "drain", "fert"):
        assert np.all(np.isfinite(props[key])), key + " must never be NaN"
    tex = props["sand"] + props["silt"] + props["clay"]
    assert np.allclose(tex, 100.0, atol=0.05), "texture must stay conservative"
    assert props["om"].min() >= 0.0 and props["om"].max() <= 40.0
    assert props["fert"].min() >= 0.0 and props["fert"].max() <= 100.0
    assert props["ph"].min() >= 4.0 and props["ph"].max() <= 9.2
    assert props["depth"].min() >= 10.0 and props["depth"].max() <= 220.0
    assert props["sal"].min() >= 0.0 and props["sal"].max() <= 1.0
    assert props["drain"].min() >= 0.0 and props["drain"].max() <= 1.0
    ent = res["entropy"]
    assert np.all(np.isfinite(ent)), "entropy must never be NaN"
    assert ent.min() >= 0.0 and ent.max() <= 1.0


def test_parent_and_anthro_effects_survive_climate_recompute(soil_world):
    proj = soil_world
    res = SOIL.compute(proj)
    lon, lat = _land_point(res)
    before = SOIL.point(proj, lon, lat)
    assert before["available"] is True
    assert before["dominant_soil"]["code"] != "Anthrosols"
    SOIL.brush(proj, "parent", "basalt_volcanic", lon, lat, 6.0)
    SOIL.brush(proj, "anthro", "irrigated_paddy", lon, lat, 6.0)
    after = SOIL.point(proj, lon, lat)
    assert after["parent_material"]["code"] == "basalt_volcanic"
    assert after["parent_material"]["source"] == SOIL.SOURCE_MANUAL
    assert after["anthro_tag"]["code"] == "irrigated_paddy"
    assert after["anthro_tag"]["source"] == SOIL.SOURCE_MANUAL
    assert after["dominant_soil"]["code"] == "Anthrosols"
    assert after["all_members"][0]["pct"] == 100.0
    # ---- simulate a climate recompute (real engine run) + studio cache reset ----
    proj._derived = derive_project(proj)
    SOIL.clear_cache(proj)
    after2 = SOIL.point(proj, lon, lat)
    assert after2["parent_material"]["code"] == "basalt_volcanic", "manual parent must survive"
    assert after2["parent_material"]["source"] == SOIL.SOURCE_MANUAL
    assert after2["anthro_tag"]["code"] == "irrigated_paddy", "manual tag must survive"
    assert after2["dominant_soil"]["code"] == "Anthrosols"
    assert after2["all_members"][0]["pct"] == 100.0
    # the authoritative persistence files survive untouched
    assert (Path(proj.path) / "soil_overrides.json").exists()
    assert (Path(proj.path) / "parent_material.bin").exists()
    doc = SOIL.load_overrides(proj)
    assert len(doc["parent_strokes"]) >= 1
    assert len(doc["anthro_strokes"]) >= 1


def test_mineral_probability_bounds_and_tagging(soil_world):
    res = SOIL.compute(soil_world)
    mins = res["minerals"]
    assert set(mins.keys()) == {"metal_base", "metal_precious", "coal_clay_lime", "salt"}
    for key, arr in mins.items():
        assert np.all(np.isfinite(arr)), key
        assert float(arr.min()) >= 0.0 and float(arr.max()) <= 1.0, key
    lon, lat = _land_point(res)
    pt = SOIL.point(soil_world, lon, lat)
    assert pt["minerals"]["source"] == SOIL.SOURCE_PROB == "GEOLOGICAL_PROBABILITY"
    for key in ("metal_base", "metal_precious", "coal_clay_lime", "salt"):
        v = pt["minerals"][key]
        assert 0.0 <= v <= 1.0, (key, v)


def test_no_climate_output_returns_graceful_empty_state(tmp_path):
    root = tmp_path / "projects"
    root.mkdir()
    dem = T.generate_procedural(64, 36, seed=3)
    proj = create_project("no_climate", 64, 36, dem, project_root=root)
    assert proj.has_climate_output() is False
    st = SOIL.state(proj)
    assert st["available"] is False
    assert st["reason"] == "请先重算气候"
    res = SOIL.compute(proj)
    assert res["available"] is False
    assert "membership" not in res
    pt = SOIL.point(proj, 10.0, 20.0)
    assert pt["available"] is False
    assert pt["reason"]
    assert SOIL.layer_arrays(proj) is None
    assert SOIL.legend_shares(proj) == []
    assert SOIL.parent_shares(proj) == []


def test_soil_class_tile_leaves_ocean_transparent_and_finite(soil_world):
    """Soil overlay must not paint ocean cells (they stay pure water) and never emits NaN."""
    from core import render as R
    res = SOIL.compute(soil_world)
    factor = float(res["grid"].get("factor") or 1.0)
    land = res["land_mask"]
    ocean_idx = np.argwhere(~land)
    assert len(ocean_idx) > 0, "the fixture world must contain water cells"
    iy, ix = ocean_idx[len(ocean_idx) // 2]
    tile = R._render_soil_tile(soil_world, "class",
                               np.array([float(ix) * factor], dtype=np.float32),
                               np.array([float(iy) * factor], dtype=np.float32),
                               np.ones((1, 1), dtype=bool), 0, 1)
    arr = np.asarray(tile)
    assert int(arr[..., 3].max()) == 0, "ocean cells must stay transparent in the soil overlay"
    land_idx = np.argwhere(land)
    ly, lx = land_idx[len(land_idx) // 2]
    tile2 = R._render_soil_tile(soil_world, "class",
                                np.array([float(lx) * factor], dtype=np.float32),
                                np.array([float(ly) * factor], dtype=np.float32),
                                np.ones((1, 1), dtype=bool), 0, 1)
    arr2 = np.asarray(tile2).astype(np.float32)
    assert int(arr2[..., 3].max()) > 0, "land cells must receive a soil colour"
    assert np.isfinite(arr2).all(), "soil tile must never contain NaN"


def _srgb_to_lab(hexcol):
    def lin(c):
        c = c / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (lin(int(hexcol[i:i + 2], 16)) for i in (1, 3, 5))
    X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047
    Y = (0.2126 * r + 0.7152 * g + 0.0722 * b)
    Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883

    def f(t):
        return t ** (1.0 / 3.0) if t > 0.008856 else (7.787 * t + 16.0 / 116.0)
    fx, fy, fz = f(X), f(Y), f(Z)
    return (116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz))


def _delta_e(a, b):
    la, lb = _srgb_to_lab(a), _srgb_to_lab(b)
    return sum((la[i] - lb[i]) ** 2 for i in range(3)) ** 0.5


def test_wrb17_short_codes_and_distinguishable_palette():
    """17 WRB groups: unique short codes + a palette whose colours stay apart."""
    import re
    codes = [c["code"] for c in SOIL.SOIL_CLASSES]
    assert len(codes) == 17 and len(set(codes)) == 17
    shorts = [SOIL.WRB_SHORT[c] for c in codes]
    assert len(set(shorts)) == 17, "WRB short codes must be unique"
    assert all(re.fullmatch(r"[A-Z]{2}", s) for s in shorts)
    for c in SOIL.SOIL_CLASSES:
        assert c["name"] and any("\u4e00" <= ch <= "\u9fff" for ch in c["name"]), c["code"]
        assert re.fullmatch(r"#[0-9a-f]{6}", c["color"]), c["code"]
    worst = 999.0
    pair = None
    for i, a in enumerate(SOIL.SOIL_CLASSES):
        for b in SOIL.SOIL_CLASSES[i + 1:]:
            d = _delta_e(a["color"], b["color"])
            if d < worst:
                worst, pair = d, (a["code"], b["code"])
    assert worst >= 12.0, "two soil colours are too close: %s (dE=%.1f)" % (pair, worst)


def test_legend_shares_report_code_short_and_land_share(soil_world):
    shares = SOIL.legend_shares(soil_world)
    assert shares, "a climate-complete world must expose soil shares"
    pcts = [s["pct"] for s in shares]
    assert pcts == sorted(pcts, reverse=True), "legend must be sorted by land share"
    for s in shares:
        assert s["code"] in SOIL.WRB_SHORT
        assert s["short"] == SOIL.WRB_SHORT[s["code"]]
        assert s["color"].startswith("#")
        assert 0.0 < s["pct"] <= 100.0
        assert s["count"] > 0
    # per-class shares are rounded to 2 decimals, so the sum may exceed 100 by a hair
    assert sum(s["pct"] for s in shares) <= 100.0 + 0.05 * len(shares)


def test_point_reports_dominant_soil_and_companions(soil_world):
    res = SOIL.compute(soil_world)
    lon, lat = _land_point(res)
    pt = SOIL.point(soil_world, lon, lat)
    assert pt["available"] is True
    dom = pt["dominant_soil"]
    assert dom["code"] in SOIL.WRB_SHORT
    assert dom["short"] == SOIL.WRB_SHORT[dom["code"]]
    assert 0.0 <= dom["pct"] <= 100.0
    comps = pt["companions"]
    assert 1 <= len(comps) <= 3
    for c in comps:
        assert c["short"] == SOIL.WRB_SHORT[c["code"]]
        assert 0.0 <= c["pct"] <= 100.0
    assert pt["all_members"][0]["code"] == dom["code"]
    # ocean cells never report a soil class
    ocean_idx = np.argwhere(~res["land_mask"])
    if len(ocean_idx):
        iy, ix = ocean_idx[0]
        h = int(res["grid"]["h"])
        w = int(res["grid"]["w"])
        olon = -180.0 + (int(ix) + 0.5) / w * 360.0
        olat = 90.0 - (int(iy) + 0.5) / h * 180.0
        opt = SOIL.point(soil_world, olon, olat)
        assert opt["available"] is False
        assert opt.get("is_land") is False


def test_soil_layer_entry_and_dominant_readout_are_wired():
    html = (STUDIO_ROOT / "web" / "index.html").read_text(encoding="utf-8")
    assert "主导优势土壤（WRB 17 类）" in html
    app = (STUDIO_ROOT / "web" / "app.js").read_text(encoding="utf-8")
    assert "'class': '主导优势土壤（WRB 17 类）'" in app
    assert "soilCapHtml" in app
    assert "probe-soil-dominant" in app
    assert "soil-lg-code" in app
    assert "WRB_SHORT" in (STUDIO_ROOT / "core" / "soil.py").read_text(encoding="utf-8")
