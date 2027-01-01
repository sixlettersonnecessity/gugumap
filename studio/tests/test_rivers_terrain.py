# -*- coding: utf-8 -*-
"""Shared river width law, river CRUD (redraw identity), brushes/undo, coast
protection, Priority-Flood D8 rivers, orogeny, procedural arbitrary sizes."""
import json

import numpy as np
import pytest

from core import project as P
from core import terrain as T
from core.constants import RIVER_TIER_WIDTH, river_width_px


def _line(*pts):
    return [list(p) for p in pts]


# ---------------------------------------------------------------- width law
def test_shared_river_width_law_all_tiers_and_scales():
    # exact base widths at 1024 px map, width_scale 1.0
    for tier, (base, mouth) in RIVER_TIER_WIDTH.items():
        assert abs(river_width_px(tier, 0.0, 1.0, 1024) - base) < 1e-9
        assert abs(river_width_px(tier, 1.0, 1.0, 1024) - mouth) < 1e-9
    assert RIVER_TIER_WIDTH == {1: (1.0, 5.0), 2: (0.7, 2.6), 3: (0.5, 1.3)}
    # f^0.85 taper
    for tier in (1, 2, 3):
        base, mouth = RIVER_TIER_WIDTH[tier]
        for f in (0.1, 0.25, 0.5, 0.75, 0.9):
            expected = base + (mouth - base) * (f ** 0.85)
            assert abs(river_width_px(tier, f, 1.0, 1024) - expected) < 1e-9
        # monotonic widening along flow direction
        ws = [river_width_px(tier, i / 10.0, 1.0, 1024) for i in range(11)]
        assert all(b >= a for a, b in zip(ws[:-1], ws[1:]))
    # width_scale multiplication (0.5x .. 3.0x)
    w_mid = river_width_px(1, 0.5, 1.0, 1024)
    assert abs(river_width_px(1, 0.5, 0.5, 1024) - w_mid * 0.5) < 1e-9
    assert abs(river_width_px(1, 0.5, 3.0, 1024) - w_mid * 3.0) < 1e-9
    # resolution normalisation: 16K export = 16x the 1024 px width
    for tier in (1, 2, 3):
        assert abs(river_width_px(tier, 0.8, 1.0, 16384) - river_width_px(tier, 0.8, 1.0, 1024) * 16.0) < 1e-6
    # clamped fraction & minimum width floor
    assert abs(river_width_px(1, 2.0, 1.0, 1024) - 5.0) < 1e-9
    assert abs(river_width_px(1, -1.0, 1.0, 1024) - 1.0) < 1e-9
    assert river_width_px(3, 0.0, 0.5, 1024) >= 0.35 - 1e-9
    # invalid tier falls back to tier 2
    assert abs(river_width_px(9, 0.5, 1.0, 1024) - river_width_px(2, 0.5, 1.0, 1024)) < 1e-9


# ---------------------------------------------------------------- river CRUD
def test_river_add_redraw_preserves_identity_and_replaces_geometry(make_world):
    proj = make_world(name="river_crud", w=96, h=54)
    old_pts = _line((-30.0, 12.0), (-20.0, 9.0), (-10.0, 5.0), (0.0, 2.0))
    feat = T.add_river(proj, old_pts, tier=1, width_scale=0.5)
    rid = feat["properties"]["river_id"]
    name = feat["properties"]["name"]
    assert rid == "river_001"
    assert feat["properties"]["tier"] == 1
    assert feat["properties"]["width_scale"] == 0.5
    assert feat["properties"]["source_type"] == "manual"
    assert len(feat["geometry"]["coordinates"]) >= 2
    P.validate_river_collection(proj.load_rivers())

    # redraw: new geometry + new width_scale, same id/name/tier
    new_pts = _line((40.0, -10.0), (52.0, -6.0), (60.0, 0.0), (65.0, 8.0))
    feat2 = T.redraw_river(proj, rid, new_pts, width_scale=2.5)
    props2 = feat2["properties"]
    assert props2["river_id"] == rid
    assert props2["name"] == name
    assert props2["tier"] == 1
    assert props2["width_scale"] == 2.5
    assert props2["source_type"] == "manual"
    coords2 = np.asarray(feat2["geometry"]["coordinates"], dtype=float)
    # geometry replaced (new coordinates are far from old river)
    assert coords2[:, 0].min() >= 39.0
    assert coords2[:, 1].max() <= 9.0
    # persisted version also replaced and still valid
    loaded = proj.load_rivers()
    P.validate_river_collection(loaded)
    assert len(loaded["features"]) == 1
    assert loaded["features"][0]["properties"]["width_scale"] == 2.5
    lc = np.asarray(loaded["features"][0]["geometry"]["coordinates"], dtype=float)
    assert lc[:, 0].min() >= 39.0

    # redraw without width_scale keeps current width_scale
    feat3 = T.redraw_river(proj, rid, _line((-60.0, 20.0), (-50.0, 18.0), (-42.0, 14.0)))
    assert feat3["properties"]["width_scale"] == 2.5
    assert feat3["properties"]["river_id"] == rid

    # error cases
    with pytest.raises(KeyError):
        T.redraw_river(proj, "river_nope", _line((0, 0), (1, 1)))
    with pytest.raises(ValueError):
        T.redraw_river(proj, rid, _line((0, 0)))
    with pytest.raises(ValueError):
        T.add_river(proj, _line((0, 0), (1, 1)), tier=7)
    with pytest.raises(ValueError):
        T.add_river(proj, _line((0, 0)))


def test_river_move_node_proportional_and_erase_and_clear_auto(make_world):
    proj = make_world(name="river_ops", w=96, h=54)
    # add a long manual river and a fake auto_d8 river
    manual = T.add_river(proj, _line((-40.0, 10.0), (-30.0, 8.0), (-20.0, 6.0),
                                     (-10.0, 4.0), (0.0, 2.0), (10.0, 0.0)),
                         tier=2, width_scale=1.0, name="手绘测试河",
                         simplify=False, smooth=False)
    auto = {"type": "FeatureCollection", "features": [{
        "type": "Feature",
        "properties": {"river_id": "auto_001", "name": "自动河 001", "tier": 1,
                       "width_scale": 1.0, "source_type": "auto_d8"},
        "geometry": {"type": "LineString", "coordinates": [[-5.0, 20.0], [-2.0, 16.0], [0.0, 10.0]]},
    }]}
    cur = proj.load_rivers()
    cur["features"].extend(auto["features"])
    proj.save_rivers(cur)

    rid = manual["properties"]["river_id"]
    before = proj.load_rivers()["features"][0]["geometry"]["coordinates"]
    idx = 2
    old_nb = [list(before[idx - 1]), list(before[idx + 1])]
    moved = T.move_river_node(proj, rid, idx, before[idx][0] + 3.0, before[idx][1] + 1.5, proportional=True)
    after = moved["geometry"]["coordinates"]
    assert abs(after[idx][0] - (before[idx][0] + 3.0)) < 1e-6
    assert abs(after[idx][1] - (before[idx][1] + 1.5)) < 1e-6
    # neighbors follow proportionally (weight 0.55), endpoints damped 0.5x
    assert abs(after[idx + 1][0] - (old_nb[1][0] + 3.0 * 0.55)) < 1e-4
    assert abs(after[idx - 1][1] - (old_nb[0][1] + 1.5 * 0.55)) < 1e-4
    # proportional=False only moves the node itself
    before2 = proj.load_rivers()["features"][0]["geometry"]["coordinates"]
    moved2 = T.move_river_node(proj, rid, idx, before2[idx][0] + 1.0, before2[idx][1], proportional=False)
    after2 = moved2["geometry"]["coordinates"]
    assert abs(after2[idx][0] - (before2[idx][0] + 1.0)) < 1e-6
    assert after2[idx + 1][0] == before2[idx + 1][0]
    assert after2[idx - 1][0] == before2[idx - 1][0]

    # eraser trims/removes geometry in radius
    res = T.erase_rivers(proj, [[-10.0, 4.0]], radius_deg=4.0)
    assert res["changed"] is True
    assert res["removed_or_trimmed"] >= 1
    P.validate_river_collection(proj.load_rivers())

    # clear auto keeps manual rivers only
    res2 = T.clear_auto_rivers(proj)
    assert res2["removed"] == 1
    feats = proj.load_rivers()["features"]
    assert all(f["properties"]["source_type"] != "auto_d8" for f in feats)
    assert any(f["properties"]["river_id"] == rid for f in feats)


def test_river_mode_actions_never_touch_terrain_count_or_dem(make_world):
    proj = make_world(name="river_no_sculpt", w=96, h=54)
    T.auto_d8_rivers(proj, max_rivers=6)
    checksum0 = T.dem_checksum(proj.dem)
    assert int(proj.state.get("terrain_sculpt_count", 0)) == 0
    # simulate many river-mode operations
    f1 = T.add_river(proj, _line((-10.0, 10.0), (0.0, 8.0), (10.0, 5.0)), tier=1, width_scale=1.2)
    f2 = T.add_river(proj, _line((20.0, -10.0), (30.0, -8.0), (40.0, -4.0)), tier=3, width_scale=0.6)
    T.redraw_river(proj, f1["properties"]["river_id"], _line((-20.0, 15.0), (-10.0, 12.0), (0.0, 9.0)), width_scale=2.0)
    coords = f2["geometry"]["coordinates"]
    T.move_river_node(proj, f2["properties"]["river_id"], 1, coords[1][0] + 1.0, coords[1][1] - 1.0)
    T.erase_rivers(proj, [[-15.0, 14.0]], radius_deg=3.0)
    T.clear_auto_rivers(proj)
    # terrain must be byte-identical and sculpt count still 0
    assert T.dem_checksum(proj.dem) == checksum0
    assert np.array_equal(proj.dem, proj.load_baseline())
    assert int(proj.state.get("terrain_sculpt_count", 0)) == 0
    assert int(proj.state.get("terrain_version", 0)) == 0
    # only the terrain brush increments the sculpt count
    res = T.apply_brush(proj, 0.0, 0.0, radius_px=6, mode="raise", strength=0.5, coast_protect=True)
    assert res["changed"] is True
    assert int(proj.state["terrain_sculpt_count"]) == 1


# ---------------------------------------------------------------- brushes
def test_terrain_brushes_and_undo_restores_dem_and_count(make_world):
    proj = make_world(name="brush_world", w=96, h=54)
    dem0 = proj.dem.copy()
    # raise
    res = T.apply_brush(proj, 0.0, 0.0, radius_px=10, mode="raise", strength=0.8, coast_protect=True)
    assert res["changed"] is True
    assert res["sculpt_count"] == 1
    assert int(proj.state["terrain_version"]) == 1
    cy0, cx0 = proj.height // 2, proj.width // 2
    assert float(proj.dem[cy0, cx0]) > float(dem0[cy0, cx0]) + 100.0
    raised = proj.dem.copy()
    # undo via Project.undo restores DEM byte-for-byte and sculpt count snapshot
    assert proj.undo() is True
    assert np.array_equal(proj.dem, dem0)
    assert int(proj.state["terrain_sculpt_count"]) == 0
    assert int(proj.state["terrain_version"]) == 2
    assert proj.undo() is False

    # flatten reduces local variance
    T.apply_brush(proj, 0.0, 0.0, radius_px=12, mode="raise", strength=0.7, coast_protect=True)
    res_flat = T.apply_brush(proj, 0.0, 0.0, radius_px=12, mode="flatten", strength=0.9, coast_protect=True)
    assert res_flat["changed"] is True
    # ocean brush lowers elevation
    before_ocean = proj.dem.copy()
    res_oc = T.apply_brush(proj, 0.0, 0.0, radius_px=8, mode="ocean", strength=0.6, coast_protect=True)
    assert res_oc["changed"] is True
    assert float(proj.dem[proj.height // 2, proj.width // 2]) < float(before_ocean[proj.height // 2, proj.width // 2])
    # smooth changes DEM
    res_sm = T.apply_brush(proj, 0.0, 0.2, radius_px=8, mode="smooth", strength=0.8, coast_protect=True)
    assert res_sm["changed"] is True
    # erase restores baseline at brush centre
    T.apply_brush(proj, 0.0, 0.0, radius_px=7, mode="raise", strength=0.9, coast_protect=True)
    res_er = T.apply_brush(proj, 0.0, 0.0, radius_px=7, mode="erase", strength=1.0, coast_protect=True)
    assert res_er["changed"] is True
    cy = proj.height // 2
    cx = proj.width // 2
    assert abs(float(proj.dem[cy, cx]) - float(dem0[cy, cx])) < 2.0
    with pytest.raises(ValueError):
        T.apply_brush(proj, 0.0, 0.0, radius_px=4, mode="nope", strength=0.5)


def test_coast_protection_keeps_shoreline_cells_untouched(tmp_path):
    w, h = 40, 24
    dem = np.full((h, w), -60.0, dtype=np.float32)
    dem[:, 20:] = 120.0  # straight coast between x=19 and x=20
    proj_p = P.create_project("prot_on", w, h, dem.copy(), project_root=tmp_path / "a")
    proj_u = P.create_project("prot_off", w, h, dem.copy(), project_root=tmp_path / "b")
    # boundary cells: land/ocean status differs from any 4-neighbour
    land = dem > 0
    bnd = np.zeros_like(land)
    bnd[1:, :] |= land[1:, :] != land[:-1, :]
    bnd[:-1, :] |= land[:-1, :] != land[1:, :]
    bnd[:, 1:] |= land[:, 1:] != land[:, :-1]
    bnd[:, :-1] |= land[:, :-1] != land[:, 1:]
    prot = bnd.copy()
    for _ in range(2):
        d = prot.copy()
        d[1:, :] |= prot[:-1, :]
        d[:-1, :] |= prot[1:, :]
        d[:, 1:] |= prot[:, :-1]
        d[:, :-1] |= prot[:, 1:]
        prot = d
    # apply ocean brush 2 px inside land with radius reaching the coast
    x, y = 21, 12
    lon = -180.0 + (x + 0.5) / w * 360.0
    lat = 90.0 - (y + 0.5) / h * 180.0
    res_on = T.apply_brush(proj_p, lon, lat, radius_px=8, mode="ocean", strength=1.0, coast_protect=True)
    res_off = T.apply_brush(proj_u, lon, lat, radius_px=8, mode="ocean", strength=1.0, coast_protect=False)
    assert res_on["changed"] is True and res_off["changed"] is True
    assert np.array_equal(proj_p.dem[prot], dem[prot]), "protected coast cells must be untouched"
    assert not np.array_equal(proj_u.dem[prot], dem[prot]), "without protection coastal cells change"
    # land/ocean mask of protected cells is stable under protection
    assert np.array_equal((proj_p.dem > 0)[prot], land[prot])
    assert not np.array_equal((proj_u.dem > 0)[prot], land[prot])


# ---------------------------------------------------------------- D8 / flood
def test_priority_flood_fill_removes_all_interior_sinks():
    H, W = 24, 24
    dem = np.full((H, W), 800.0, dtype=np.float64)
    dem[8:16, 8:16] = 200.0       # big closed basin
    dem[0, :] = -100.0
    dem[-1, :] = -100.0
    dem[:, 0] = -100.0
    dem[:, -1] = -100.0
    ocean = dem <= 0
    filled = T.priority_flood_fill(dem, ocean)
    assert filled.shape == dem.shape
    assert (filled >= dem - 1e-9).all()
    assert np.allclose(filled[ocean], dem[ocean])
    assert float(filled[8:16, 8:16].min()) > 200.0
    # every land cell not on the polar rows has an 8-neighbour with lower filled elevation
    land = ~ocean
    sinks = 0
    for y in range(1, H - 1):
        for x in range(0, W):
            if not land[y, x]:
                continue
            nb = []
            for dy in (-1, 1):
                for dx in (-1, 0, 1):
                    nx = (x + dx) % W
                    nb.append(filled[y + dy, nx])
            for dy in (0,):
                for dx in (-1, 1):
                    nb.append(filled[y, (x + dx) % W])
            if min(nb) >= filled[y, x] - 1e-9:
                sinks += 1
    assert sinks == 0


def test_auto_d8_rivers_contract_and_reaches_outlets(make_world):
    proj = make_world(name="d8_world", w=128, h=72, seed=17)
    coll = T.auto_d8_rivers(proj, max_rivers=10)
    P.validate_river_collection(coll)
    feats = coll["features"]
    assert 1 <= len(feats) <= 10
    ids = [f["properties"]["river_id"] for f in feats]
    assert len(set(ids)) == len(ids)
    reached = 0
    for f in feats:
        p = f["properties"]
        assert p["source_type"] == "auto_d8"
        assert p["tier"] in (1, 2, 3)
        assert p["width_scale"] == 1.0
        coords = f["geometry"]["coordinates"]
        assert len(coords) >= 3
        lon, lat = coords[-1]
        px, py = T.lonlat_to_px(lon, lat, proj.width, proj.height)
        xi = int(round(px)) % proj.width
        yi = int(min(proj.height - 1, max(0, round(py))))
        if proj.dem[yi, xi] <= proj.sea_level_m or yi in (0, proj.height - 1):
            reached += 1
    assert reached >= max(1, len(feats) // 2)
    # stored file equals returned collection and passes validation
    loaded = proj.load_rivers()
    assert len(loaded["features"]) == len(feats)
    P.validate_river_collection(loaded)
    # rerun keeps manual rivers and replaces auto ones without duplicates
    T.add_river(proj, _line((-20.0, 10.0), (-5.0, 6.0), (10.0, 2.0)), tier=1, width_scale=1.0)
    prev_total = len(proj.load_rivers()["features"])
    coll2 = T.auto_d8_rivers(proj, max_rivers=4)
    ids2 = [f["properties"]["river_id"] for f in coll2["features"]]
    assert len(ids2) == len(set(ids2))
    assert any(f["properties"]["source_type"] == "manual" for f in coll2["features"])
    assert len([f for f in coll2["features"] if f["properties"]["source_type"] == "auto_d8"]) <= 4
    assert len(proj.load_rivers()["features"]) <= prev_total


def test_reverse_orogeny_raises_only_land_and_undo(make_world):
    proj = make_world(name="orogeny_world", w=128, h=72, seed=23)
    T.add_river(proj, _line((-18.0, 12.0), (-6.0, 7.0), (4.0, 2.0), (12.0, -6.0)), tier=1, width_scale=1.0)
    base = proj.dem.copy()
    res = T.reverse_orogeny(proj, strength=1.0)
    assert res["changed"] is True
    assert res["max_add_m"] > 10.0
    ocean = base <= proj.sea_level_m
    assert ocean.any()
    assert np.allclose(proj.dem[ocean], base[ocean])
    assert float(proj.dem[~ocean].max()) >= float(base[~ocean].max())
    assert int(proj.state["terrain_version"]) == 1
    assert proj.undo() is True
    assert np.allclose(proj.dem, base, atol=1e-5)


# ---------------------------------------------------------------- procedural
def test_generate_procedural_arbitrary_non_2to1_and_deterministic():
    a = T.generate_procedural(70, 33, seed=42)
    b = T.generate_procedural(70, 33, seed=42)
    c = T.generate_procedural(70, 33, seed=43)
    assert a.shape == (33, 70) and a.dtype == np.float32
    assert np.isfinite(a).all()
    assert np.array_equal(a, b)
    assert not np.array_equal(a, c)
    assert float(a.max()) > 500.0 and float(a.min()) < -500.0
    assert -9000.0 <= float(a.min()) and float(a.max()) <= 9000.0
    # non-2:1 and tiny grids are supported
    for w, h in ((560, 245), (560, 280), (1024, 560), (17, 9)):
        d = T.generate_procedural(w, h, seed=7)
        assert d.shape == (h, w)
        assert (d > 0).any() and (d <= 0).any()
