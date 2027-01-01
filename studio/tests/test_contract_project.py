# -*- coding: utf-8 -*-
"""Contract v1.0 project packing/reading, arbitrary non-2:1 grids, validation."""
import json
import zipfile

import numpy as np
import pytest

from core import project as P
from core import render as R
from core.constants import (DEFAULT_PLANET_PARAMS, SCHEMA_OVERRIDES,
                            SCHEMA_PROJECT)


def _river(rid="r1", tier=2, source="manual", width_scale=1.0):
    return {
        "type": "Feature",
        "properties": {"river_id": rid, "name": "测试河", "tier": tier,
                       "width_scale": width_scale, "source_type": source},
        "geometry": {"type": "LineString",
                     "coordinates": [[10.0, 10.0], [12.0, 8.0], [14.0, 4.0]]},
    }


def _lakes():
    return {
        "type": "FeatureCollection",
        "features": [{
            "type": "Feature",
            "properties": {"lake_id": "lake_001", "name": "内陆湖"},
            "geometry": {"type": "Polygon",
                         "coordinates": [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]]},
        }],
    }


def test_create_pack_and_independent_read(tmp_path):
    root = tmp_path / "projects"
    dem = np.linspace(-2500, 3200, 96 * 54, dtype=np.float32).reshape(54, 96)
    rivers = {"type": "FeatureCollection", "features": [_river()]}
    proj = P.create_project("contract_t", 96, 54, dem, rivers=rivers,
                            lakes=_lakes(), project_root=root)
    info = proj.pack_contract()
    assert info["engine_shape"] == [proj.eh, proj.ew]
    assert info["highres_shape"] == [54, 96]

    # project.json text must be strict JSON (no NaN / Infinity)
    raw_text = (proj.path / "project.json").read_text(encoding="utf-8")
    assert "NaN" not in raw_text and "Infinity" not in raw_text
    manifest = json.loads(raw_text)
    assert manifest["schema_version"] == SCHEMA_PROJECT
    assert manifest["project_name"] == "contract_t"
    assert manifest["bounds_deg"] == [-180.0, 180.0, -90.0, 90.0]
    assert set(DEFAULT_PLANET_PARAMS).issubset(manifest["planet_params"].keys())
    assert manifest["grids"]["highres"]["dtype"] == "float32_le"
    assert manifest["grids"]["engine"]["land_fraction_path"] == "land_fraction_engine.bin"

    # required standard files exist
    for name in P.REQUIRED_PROJECT_FILES:
        assert (proj.path / name).exists(), name

    read = P.read_contract_project(proj.path)
    assert read["highres_shape"] == (54, 96)
    assert read["engine_shape"] == (proj.eh, proj.ew)
    assert np.allclose(read["dem_highres"], dem.reshape(54, 96))
    lf = read["land_fraction"]
    assert lf.min() >= 0.0 and lf.max() <= 1.0 + 1e-6
    assert np.isfinite(lf).all()
    # land fraction average should match high-res land share after area weighting
    expected_land = float((dem.reshape(54, 96) > 0.0).mean())
    assert abs(float(lf.mean()) - expected_land) < 0.02
    assert read["rivers"]["features"][0]["properties"]["river_id"] == "r1"
    assert len(read["lakes"]["features"]) == 1


@pytest.mark.parametrize("w,h", [(560, 245), (560, 280), (1024, 560), (1024, 448), (333, 177)])
def test_arbitrary_non_2to1_sizes(tmp_path, w, h):
    ew, eh = P.default_engine_size(w, h)
    assert ew <= 560 and ew >= 16
    # aspect preserved (within rounding), never forced to 2:1
    assert abs((eh / ew) - (h / w)) <= 0.01
    dem = np.full((h, w), -100.0, dtype=np.float32)
    dem[h // 4:h * 3 // 4, w // 4:w * 3 // 4] = 800.0
    proj = P.create_project("size_" + str(w) + "x" + str(h), w, h, dem, project_root=tmp_path / "p")
    proj.pack_contract()
    read = P.read_contract_project(proj.path)
    assert read["highres_shape"] == (h, w)
    assert read["engine_shape"] == (eh, ew)
    assert (proj.path / "dem_engine.bin").stat().st_size == ew * eh * 4
    assert (proj.path / "dem_highres.bin").stat().st_size == w * h * 4
    # note: 560x280 happens to be exactly 2:1, other cases are non-2:1


def test_16384_metadata_and_tile_layout_without_allocating():
    # 16K non-2:1 metadata path must work without allocating 16K arrays
    m = P.default_manifest("mega_16k", 16384, 7168)
    assert m["grids"]["highres"]["width"] == 16384
    assert m["grids"]["highres"]["height"] == 7168
    ew = m["grids"]["engine"]["width"]
    eh = m["grids"]["engine"]["height"]
    assert ew == 560 and eh == 245
    assert R.native_max_zoom(16384, 7168) == 6
    nx, ny, wz, hz = R.tile_layout(16384, 7168, 6)
    assert (nx, ny, wz, hz) == (64, 28, 16384, 7168)
    assert R.interactive_max_zoom(16384, 7168) == 9
    # classic 2:1 16K still fine
    nx2, ny2, wz2, hz2 = R.tile_layout(16384, 8192, 6)
    assert (nx2, ny2, wz2, hz2) == (64, 32, 16384, 8192)


@pytest.mark.parametrize("missing", ["river_id", "name", "tier", "width_scale", "source_type"])
def test_river_validation_requires_all_contract_fields(missing):
    feat = _river()
    feat["properties"].pop(missing)
    coll = {"type": "FeatureCollection", "features": [feat]}
    with pytest.raises(ValueError):
        P.validate_river_collection(coll)


def test_river_validation_rejects_bad_values():
    bad_tier = _river(tier=4)
    with pytest.raises(ValueError):
        P.validate_river_collection({"type": "FeatureCollection", "features": [bad_tier]})
    bad_src = _river(source="handmade")
    with pytest.raises(ValueError):
        P.validate_river_collection({"type": "FeatureCollection", "features": [bad_src]})
    short = _river()
    short["geometry"]["coordinates"] = [[0, 0]]
    with pytest.raises(ValueError):
        P.validate_river_collection({"type": "FeatureCollection", "features": [short]})
    # valid auto_d8 accepted
    ok = _river(rid="a1", source="auto_d8")
    assert P.validate_river_collection({"type": "FeatureCollection", "features": [ok]}) is True


def test_pack_contract_never_overwrites_overrides(make_world):
    proj = make_world(name="ov_pack")
    doc = {"schema_version": SCHEMA_OVERRIDES, "overrides": [
        {"id": "ov_keep", "lon": 12.0, "lat": 30.0, "radius_deg": 8.0,
         "temp_delta_c": 4.0, "precip_scale": 1.4, "precip_add_mm": 0.0,
         "soil_delta": 0.1, "climate_code": "BWh", "label": "龙脊暖谷"}]}
    proj.save_overrides(doc)
    before = (proj.path / "climate_overrides.json").read_bytes()
    proj.pack_contract()
    proj.pack_contract()
    after = (proj.path / "climate_overrides.json").read_bytes()
    assert before == after
    assert json.loads(after.decode("utf-8"))["overrides"][0]["label"] == "龙脊暖谷"


def test_pack_contract_rejects_invalid_rivers(make_world):
    proj = make_world(name="bad_rivers")
    bad = {"type": "FeatureCollection", "features": [_river(tier=9)]}
    with pytest.raises(ValueError):
        proj.save_rivers(bad)
    # writing an invalid file directly is caught when packing the contract
    proj.path.joinpath("rivers.geojson").write_text(json.dumps(bad), encoding="utf-8")
    with pytest.raises(ValueError):
        proj.pack_contract()


def test_export_zip_contains_contract_files(make_world):
    proj = make_world(name="zip_world")
    proj.save_rivers({"type": "FeatureCollection", "features": [_river()]})
    proj.pack_contract()
    zp = proj.export_zip()
    assert zp.exists() and zp.stat().st_size > 500
    with zipfile.ZipFile(zp) as zf:
        names = zf.namelist()
    rels = {n.split("/", 1)[1] for n in names if "/" in n}
    for req in P.REQUIRED_PROJECT_FILES:
        assert req in rels, req
    assert not any(n.startswith("zip_world/cache/") or n.startswith("zip_world/assets/") for n in names)
    with zipfile.ZipFile(zp) as zf:
        data = json.loads(zf.read("zip_world/project.json").decode("utf-8"))
        assert data["schema_version"] == SCHEMA_PROJECT


def test_list_projects_reports_climate_and_versions(make_world):
    proj = make_world(name="list_world_a")
    make_world(name="list_world_b")
    listed = P.list_projects(project_root=proj.path.parent)
    names = [x["name"] for x in listed]
    assert "list_world_a" in names and "list_world_b" in names
    a = [x for x in listed if x["name"] == "list_world_a"][0]
    assert a["width"] == proj.width and a["height"] == proj.height
    assert a["has_climate"] is False
