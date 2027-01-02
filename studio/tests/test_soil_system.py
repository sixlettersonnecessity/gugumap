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
