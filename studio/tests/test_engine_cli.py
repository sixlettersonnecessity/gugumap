# -*- coding: utf-8 -*-
"""Mock uuz engine_cli.js Contract v1.0 outputs, invariants, explain & atomicIO."""
import json
import shutil
from pathlib import Path

import numpy as np
import pytest

from core import climate as C
from core import runtime as RT
from helpers import (copy_climate_output, read_meta, rewrite_bin,
                     run_engine_cli, run_engine_sync)

NODE = RT.find_node()
pytestmark = pytest.mark.skipif(not NODE, reason="Node.js runtime not found for engine_cli.js")


@pytest.fixture
def engine_world(make_world, synth_dem):
    proj = make_world(name="engine_world", dem=synth_dem(64, 36))
    # one manual river across the landmass near the coast (for irrigation coupling)
    rivers = {"type": "FeatureCollection", "features": [{
        "type": "Feature",
        "properties": {"river_id": "r_demo", "name": "样例大河", "tier": 1,
                       "width_scale": 1.0, "source_type": "manual"},
        "geometry": {"type": "LineString",
                     "coordinates": [[-30.0, 10.0], [-20.0, 8.0], [-10.0, 4.0], [0.0, 2.0]]},
    }]}
    proj.save_rivers(rivers)
    proj.save_overrides({"schema_version": "geoeditor-overrides-v1.0", "overrides": [
        {"id": "ov_engine", "lon": -20.0, "lat": 8.0, "radius_deg": 6.0,
         "temp_delta_c": 2.5, "precip_scale": 1.2, "soil_delta": 0.05, "label": "测试暖谷"}]})
    proj.pack_contract()
    return proj


def _run(proj, progress=None):
    rc, out, err, cmd = run_engine_sync(proj, progress_log=progress)
    assert rc == 0, "engine_cli failed rc=%s err=%s" % (rc, (err or "")[-1200:])
    return cmd


def test_engine_outputs_contract_files_and_meta(engine_world):
    proj = engine_world
    cmd = _run(proj)
    assert any("engine_cli.js" in c for c in cmd)
    out_dir = proj.path / "climate_output"
    for name in [
        "climate_meta.json", "temp_monthly_c.bin", "precip_monthly_mm.bin",
        "sst_monthly_c.bin", "wind_u_monthly.bin", "wind_v_monthly.bin",
        "ocean_u.bin", "ocean_v.bin", "upwelling.bin", "salinity_psu.bin",
        "soil_moisture.bin", "cloud_cover.bin",
    ]:
        assert (out_dir / name).exists(), name
    meta = read_meta(proj)
    assert meta["schema_version"] == "geoeditor-climate-output-v1.0"
    assert meta["months"] == 12
    assert meta["engine_grid"] == {"width": proj.ew, "height": proj.eh}
    assert meta["elapsed_ms"] >= 0
    diag = meta["diagnostics"]
    assert diag["radiativeBalance"]["converged"] is True
    assert diag["monsoonFeedback"]["converged"] is True
    assert diag["oceanMetrics"]["riverSalinityCoupled"] is True
    assert diag["oceanMetrics"]["landMaxSpeed"] == 0.0
    assert isinstance(meta.get("warnings"), list)

    fields = C.read_engine_output(proj)
    W, H = proj.ew, proj.eh
    assert fields["temp"].shape == (12, H, W)
    assert fields["precip"].shape == (12, H, W)
    assert fields["sst"].shape == (12, H, W)
    assert fields["ocean_u"].shape == (H, W)
    assert fields["salinity"].shape == (H, W)
    # little-endian float32 raw size
    assert (out_dir / "temp_monthly_c.bin").stat().st_size == 12 * W * H * 4
    assert (out_dir / "ocean_u.bin").stat().st_size == W * H * 4

    lf = np.fromfile(proj.path / "land_fraction_engine.bin", dtype="<f4").reshape(H, W)
    assert C.validate_engine_output(out_dir, lf) is True
    # no tmp leftovers from atomic writes
    assert list(out_dir.glob("*.tmp*")) == []
    assert list(out_dir.glob("*tmp-*")) == []


def test_pure_land_ocean_strict_masking(engine_world):
    proj = engine_world
    _run(proj)
    fields = C.read_engine_output(proj)
    W, H = proj.ew, proj.eh
    lf = np.fromfile(proj.path / "land_fraction_engine.bin", dtype="<f4").reshape(H, W)
    pure_land = lf >= 1.0 - 1e-6
    pure_ocean = lf <= 1e-6
    assert pure_land.any() and pure_ocean.any()
    # pure land: SST and salinity must be NaN (never 0/sentinel), currents exactly 0
    assert np.isnan(fields["sst"][:, pure_land]).all()
    assert np.isnan(fields["salinity"][pure_land]).all()
    assert np.allclose(fields["ocean_u"][pure_land], 0.0, atol=1e-7)
    assert np.allclose(fields["ocean_v"][pure_land], 0.0, atol=1e-7)
    # pure ocean: SST finite, currents finite (not NaN)
    assert np.isfinite(fields["sst"][:, pure_ocean]).all()
    assert np.isfinite(fields["ocean_u"][pure_ocean]).all()
    assert np.isfinite(fields["ocean_v"][pure_ocean]).all()
    # precipitation non-negative, probability/ratio fields in [0,1]
    assert (fields["precip"] >= 0).all()
    for k in ("soil_moisture", "cloud_cover"):
        assert np.isfinite(fields[k]).all()
        assert fields[k].min() >= -1e-5 and fields[k].max() <= 1.0 + 1e-5
    assert np.isfinite(fields["upwelling"]).all()
    assert 0.0 - 1e-6 <= float(fields["upwelling"].min()) and float(fields["upwelling"].max()) <= 1.0 + 1e-6
    # temperatures are finite everywhere
    assert np.isfinite(fields["temp"]).all()
    assert np.isfinite(fields["wind_u"]).all() and np.isfinite(fields["wind_v"]).all()


def test_engine_never_touches_climate_overrides(engine_world):
    proj = engine_world
    ov_path = proj.path / "climate_overrides.json"
    before = ov_path.read_bytes()
    _run(proj)
    assert ov_path.read_bytes() == before
    doc = json.loads(ov_path.read_text(encoding="utf-8"))
    assert doc["overrides"][0]["id"] == "ov_engine"
    # running twice still keeps the file untouched
    _run(proj)
    assert ov_path.read_bytes() == before


def test_engine_progress_json_lines(engine_world, tmp_path):
    proj = engine_world
    prog = tmp_path / "progress.log"
    _run(proj, progress=prog)
    assert prog.exists()
    lines = [ln for ln in prog.read_text(encoding="utf-8").splitlines() if ln.strip()]
    assert len(lines) >= 4
    recs = [json.loads(ln) for ln in lines]
    assert all(("stage" in r and "percent" in r) for r in recs)
    assert recs[-1]["percent"] == 100
    assert recs[-1]["stage"] == "完成"


def test_engine_explain_cli_outputs_chinese_json(engine_world):
    proj = engine_world
    r = run_engine_cli(proj, extra_args=["--explain", "-20.0,8.0"])
    assert r.returncode == 0, r.stderr[-500:]
    lines = [ln.strip() for ln in (r.stdout or "").splitlines() if ln.strip().startswith("{")]
    assert lines, r.stdout[:400]
    res = json.loads(lines[-1])
    assert res["source"] == "uuz-mock-explain"
    assert res["lon"] == -20.0 and res["lat"] == 8.0
    for key in ("annual_temp_c", "coldest_month_c", "hottest_month_c", "annual_precip_mm",
                "winter_wind", "summer_wind", "ocean_distance_note", "rain_shadow",
                "soil_moisture", "explanation"):
        assert key in res, key
    assert isinstance(res["explanation"], str) and len(res["explanation"]) > 20
    assert "°C" in res["explanation"] and "年降水" in res["explanation"]
    assert "风" in res["winter_wind"] or res["winter_wind"] == "静风"


@pytest.mark.parametrize("case", ["sst_land_zero", "salinity_land_zero", "land_current",
                                  "negative_precip", "bad_schema", "bad_months"])
def test_validate_engine_output_rejects_violations(engine_world, tmp_path, case):
    proj = engine_world
    _run(proj)
    bad = copy_climate_output(proj, tmp_path / ("bad_" + case))
    W, H = proj.ew, proj.eh
    lf = np.fromfile(proj.path / "land_fraction_engine.bin", dtype="<f4").reshape(H, W)
    pure_land = lf >= 1.0 - 1e-6
    if case == "sst_land_zero":
        a = np.fromfile(bad / "sst_monthly_c.bin", dtype="<f4").reshape(12, H, W).copy()
        a[:, pure_land] = 0.0
        rewrite_bin(bad / "sst_monthly_c.bin", a)
    elif case == "salinity_land_zero":
        a = np.fromfile(bad / "salinity_psu.bin", dtype="<f4").reshape(H, W).copy()
        a[pure_land] = 0.0
        rewrite_bin(bad / "salinity_psu.bin", a)
    elif case == "land_current":
        a = np.fromfile(bad / "ocean_u.bin", dtype="<f4").reshape(H, W).copy()
        a[pure_land] = 0.25
        rewrite_bin(bad / "ocean_u.bin", a)
    elif case == "negative_precip":
        a = np.fromfile(bad / "precip_monthly_mm.bin", dtype="<f4").reshape(12, H, W).copy()
        a[0, 0, 0] = -3.0
        rewrite_bin(bad / "precip_monthly_mm.bin", a)
    else:
        meta = json.loads((bad / "climate_meta.json").read_text(encoding="utf-8"))
        if case == "bad_schema":
            meta["schema_version"] = "geoeditor-climate-output-v0.9"
        else:
            meta["months"] = 6
        (bad / "climate_meta.json").write_text(json.dumps(meta), encoding="utf-8")
    with pytest.raises(ValueError):
        C.validate_engine_output(bad, lf)
    # the original output still validates
    assert C.validate_engine_output(proj.path / "climate_output", lf) is True
