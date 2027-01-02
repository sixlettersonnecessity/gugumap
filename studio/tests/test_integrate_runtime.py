# -*- coding: utf-8 -*-
"""XUZHI-INTEGRATE-001 regression tests.

Covers the four studio-side adaptations:
  1. engine timeout budget 600 s + stdout "PROGRESS xx%" parsing + cancel;
  2. probe is local-first (millisecond level) and only attaches the engine
     explanation when the engine answers inside its own 5 s budget;
  3. optional Contract field snow_water_equivalent_mm.bin;
  4. same-coordinate caliber alignment between the probe card and the engine text.
"""
import json
import os
import shutil
import threading
import time
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pytest

from core import climate as C
from core import project as P
from core import runtime as RT
from helpers import derive_project

ROOT = Path(__file__).resolve().parent.parent
MOCK_CLI = ROOT / "engine" / "engine_cli.js"


@pytest.fixture(autouse=True)
def force_mock_engine(monkeypatch):
    """Always drive the studio Mock engine (never the sibling uuz engine)."""
    monkeypatch.setenv("GEO_EDITOR_ENGINE_CLI", str(MOCK_CLI))


@pytest.fixture
def climate_world(make_world):
    """A derived world (climate_output present) on the studio Mock engine."""
    proj = make_world(name="integrate_world", w=96, h=54, seed=11)
    derive_project(proj)
    proj.state["has_climate"] = True
    proj.state["climate_version"] = 1
    proj.state["climate_stale"] = False
    proj.save_state()
    proj._derived = None
    return proj


def _land_point(proj):
    dem = proj.dem
    ys, xs = np.nonzero(dem > proj.sea_level_m)
    i = len(ys) // 2
    y, x = int(ys[i]), int(xs[i])
    lon = -180.0 + (x + 0.5) / proj.width * 360.0
    lat = 90.0 - (y + 0.5) / proj.height * 180.0
    return lon, lat


# ---------------------------------------------------------------- progress ---
def test_parse_progress_line_handles_uuz_stdout_and_json():
    assert RT.parse_progress_line("PROGRESS 42%") == 42.0
    assert RT.parse_progress_line("progress 7.5 %") == 7.5
    assert RT.parse_progress_line('{"percent": 33, "stage": "物理计算中"}') == 33.0
    assert RT.parse_progress_line('{"stage": "x"}') is None
    assert RT.parse_progress_line("not a progress line") is None
    assert RT.parse_progress_line("") is None


def test_runtime_budgets_match_the_task_book():
    # 600 s for the real physics engine (uuz 560x245 measured ~200 s)
    assert RT.ENGINE_TIMEOUT_S == 600
    # 5 s independent budget for the point probe
    assert RT.EXPLAIN_TIMEOUT_S == 5
    assert RT.EXPLAIN_CACHE_TTL_S > 0
    assert RT.EXPLAIN_UNSUPPORTED_COOLDOWN_S >= 60


def test_server_worker_no_longer_uses_the_old_240s_budget():
    src = (ROOT / "server.py").read_text(encoding="utf-8")
    assert "RT.ENGINE_TIMEOUT_S" in src
    assert "engine_cli timeout (>240s)" not in src


def test_run_engine_streams_stdout_progress(climate_world):
    seen = []
    proc, _cmd = RT.run_engine(climate_world, None, on_progress=lambda pct, line: seen.append(pct))
    out, err = RT.engine_output(proc)
    assert proc.returncode == 0, err[-800:]
    assert seen, "engine stdout PROGRESS lines were not parsed"
    assert all(0.0 <= p <= 100.0 for p in seen)
    assert max(seen) >= 80.0
    assert "PROGRESS" in out


# ------------------------------------------------------- optional SWE field ---
def test_engine_writes_optional_swe_and_contract_accepts_it(climate_world):
    swe_path = Path(climate_world.path) / "climate_output" / "snow_water_equivalent_mm.bin"
    assert swe_path.exists(), "mock engine must emit the optional SWE field"
    fields = C.read_engine_output(climate_world)
    swe = fields["snow_water_equivalent_mm"]
    assert swe is not None and swe.shape[0] == 12
    lf = np.fromfile(Path(climate_world.path) / "land_fraction_engine.bin",
                     dtype="<f4").reshape(climate_world.eh, climate_world.ew)
    assert C.validate_engine_output(Path(climate_world.path) / "climate_output", lf) is True


def test_contract_tolerates_a_missing_swe_file(climate_world):
    swe_path = Path(climate_world.path) / "climate_output" / "snow_water_equivalent_mm.bin"
    swe_path.unlink()
    fields = C.read_engine_output(climate_world)
    assert fields["snow_water_equivalent_mm"] is None
    lf = np.fromfile(Path(climate_world.path) / "land_fraction_engine.bin",
                     dtype="<f4").reshape(climate_world.eh, climate_world.ew)
    assert C.validate_engine_output(Path(climate_world.path) / "climate_output", lf) is True
    lon, lat = _land_point(climate_world)
    res = C.explain_point(climate_world, lon, lat)
    assert res["snow_water_equivalent_mm"] is None


def test_contract_rejects_a_negative_swe_value(climate_world):
    out_dir = Path(climate_world.path) / "climate_output"
    swe_path = out_dir / "snow_water_equivalent_mm.bin"
    arr = np.fromfile(swe_path, dtype="<f4").copy()
    arr[0] = -5.0
    swe_path.write_bytes(arr.astype("<f4").tobytes())
    with pytest.raises(ValueError):
        C.validate_engine_output(out_dir)


def test_contract_rejects_a_malformed_swe_length(climate_world):
    out_dir = Path(climate_world.path) / "climate_output"
    (out_dir / "snow_water_equivalent_mm.bin").write_bytes(b"\x00\x00\x00\x00")
    with pytest.raises(ValueError):
        C.read_engine_output(out_dir)


def test_probe_reports_snow_water_equivalent_and_local_wind(climate_world):
    lon, lat = _land_point(climate_world)
    res = C.explain_point(climate_world, lon, lat)
    assert res["snow_water_equivalent_mm"] is not None
    assert res["snow_water_equivalent_mm"] >= 0.0
    assert "引擎网格" in (res["snow_water_equivalent_note"] or "")
    assert res["local_winter_wind"] and res["local_summer_wind"]
    assert res["has_monthly"] is True
    assert len(res["monthly_temp_c"]) == 12
    assert res["annual_source"] == "local-downscale"


# ------------------------------------------------------------ caliber align ---
def test_probe_card_and_engine_text_use_one_caliber(climate_world):
    lon, lat = _land_point(climate_world)
    res = C.explain_point(climate_world, lon, lat)
    local_precip = res["annual_precip_mm"]
    payload = {
        "source": "uuz-mock-explain",
        "annual_temp_c": 3.5,
        "annual_precip_mm": round(local_precip * 0.5, 1),
        "explanation": "年均温 3.5°C，年降水 1 mm；引擎粗网格口径原文。",
    }
    res = C.explain_point(climate_world, lon, lat, payload)
    # headline stays on the local downscale (same numbers as the map tiles)
    assert res["annual_precip_mm"] == local_precip
    assert res["annual_source"] == "local-downscale"
    # engine numbers are exposed as a labelled reference only
    assert res["uuz_annual_precip_mm"] == payload["annual_precip_mm"]
    assert res["uuz_annual_temp_c"] == 3.5
    assert "引擎粗网格口径" in res["caliber_note"]
    assert str(payload["annual_precip_mm"]) in res["caliber_note"]
    # the composed text carries the local number, the engine text stays a quote
    assert str(local_precip) in res["explanation"]
    assert res["uuz_explanation"] == payload["explanation"]
    assert res["uuz_explanation_note"] == "引擎粗网格口径原文"
    assert res["explain_source"] == "uuz-explain"


# --------------------------------------------------------- explain budget ----
def test_explain_prefetch_fast_engine_attaches_the_text(climate_world, monkeypatch):
    monkeypatch.setenv("GEO_EDITOR_MOCK_EXPLAIN_MODE", "fast")
    lon, lat = _land_point(climate_world)
    assert RT.start_explain_prefetch(climate_world, lon, lat) is True
    payload = None
    deadline = time.time() + 30
    while time.time() < deadline:
        payload = RT.explain_cache_get(climate_world, lon, lat)
        if payload is not None:
            break
        time.sleep(0.2)
    assert payload is not None, "fast --explain answer was not cached"
    assert payload.get("source") == "uuz-mock-explain"
    assert RT.explain_supported(climate_world) is True


def test_explain_prefetch_times_out_and_falls_back(climate_world, monkeypatch):
    monkeypatch.setenv("GEO_EDITOR_MOCK_EXPLAIN_MODE", "timeout")
    monkeypatch.setenv("GEO_EDITOR_MOCK_EXPLAIN_DELAY_MS", "7000")
    lon, lat = _land_point(climate_world)
    t0 = time.time()
    assert RT.start_explain_prefetch(climate_world, lon, lat) is True
    deadline = time.time() + 20
    while time.time() < deadline and RT.explain_supported(climate_world) is None:
        time.sleep(0.2)
    # the engine could not answer inside its own budget -> graceful fallback
    assert RT.explain_supported(climate_world) is False
    assert RT.explain_cache_get(climate_world, lon, lat) is None
    assert time.time() - t0 < 20
    res = C.explain_point(climate_world, lon, lat)
    assert res["explain_source"] == "local-fallback"
    assert res["annual_precip_mm"] is not None


def test_explain_prefetch_ignores_an_engine_without_explain_support(climate_world, monkeypatch):
    monkeypatch.setenv("GEO_EDITOR_MOCK_EXPLAIN_MODE", "unsupported")
    lon, lat = _land_point(climate_world)
    payload, ok = RT._probe_explain(climate_world, lon, lat, timeout=30)
    assert ok is False and payload is None
    assert RT.looks_like_explain_payload({"ok": True, "elapsed_ms": 12, "grid": {}}) is False


def test_explain_probe_never_writes_into_the_project_output(climate_world):
    out_dir = Path(climate_world.path) / "climate_output"
    before = {p.name: p.stat().st_mtime_ns for p in out_dir.iterdir()}
    lon, lat = _land_point(climate_world)
    RT._probe_explain(climate_world, lon, lat, timeout=30)
    after = {p.name: p.stat().st_mtime_ns for p in out_dir.iterdir()}
    assert before == after, "a probe must never overwrite the project climate_output"


# ---------------------------------------------------------- server endpoints --
def _http_json(url, timeout=30):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def test_probe_endpoint_is_local_first_and_upgrades_without_recompute(tmp_path, monkeypatch):
    import server as S
    monkeypatch.setenv("GEO_EDITOR_MOCK_EXPLAIN_MODE", "fast")
    projects = tmp_path / "projects"
    projects.mkdir()
    monkeypatch.setattr(P, "PROJECTS_DIR", projects)
    name = "a_integrate_probe"
    dem = np.full((54, 96), -3200.0, dtype=np.float32)
    dem[9:45, 16:80] = 520.0
    dem[18:36, 32:64] = 2400.0
    proj = P.create_project(name, 96, 54, dem, project_root=projects)
    derive_project(proj)
    out_dir = Path(proj.path) / "climate_output"
    before = {p.name: p.stat().st_mtime_ns for p in out_dir.iterdir()}

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), S.Handler)
    port = httpd.server_address[1]
    th = threading.Thread(target=httpd.serve_forever, daemon=True)
    th.start()
    try:
        lon, lat = _land_point(proj)
        url = "http://127.0.0.1:%d/api/probe?project=%s&lon=%.2f&lat=%.2f" % (port, name, lon, lat)
        t0 = time.time()
        first = _http_json(url)
        cold = time.time() - t0
        assert cold < 10.0, "probe blocked for %.2fs" % cold
        assert first["annual_precip_mm"] is not None
        assert first["climate_name"]
        assert first["explain_source"] in ("local-fallback", "uuz-explain")
        # steady state: the local probe answers in millisecond range
        t1 = time.time()
        second = _http_json(url)
        warm = time.time() - t1
        assert warm < 0.5, "steady-state probe took %.3fs" % warm
        assert second["annual_precip_mm"] == first["annual_precip_mm"]

        upgraded = None
        deadline = time.time() + 40
        while time.time() < deadline:
            payload = _http_json(url)
            if payload.get("explain_source") == "uuz-explain":
                upgraded = payload
                break
            time.sleep(0.4)
        assert upgraded is not None, "engine explanation never attached"
        assert upgraded["uuz_explanation"]
        assert upgraded["caliber_note"]
    finally:
        httpd.shutdown()
        httpd.server_close()
    after = {p.name: p.stat().st_mtime_ns for p in out_dir.iterdir()}
    assert before == after, "the probe must not trigger a full recompute"
    shutil.rmtree(Path(proj.path), ignore_errors=True)


def test_climate_job_reports_progress_and_can_be_cancelled(tmp_path, monkeypatch):
    import server as S
    monkeypatch.setenv("GEO_EDITOR_MOCK_STEP_MS", "400")
    proj = P.create_project("a_integrate_job", 64, 36,
                            np.full((36, 64), -3200.0, dtype=np.float32),
                            project_root=tmp_path)
    job_id = S.start_climate_job(proj)
    assert job_id
    saw_progress = False
    deadline = time.time() + 30
    while time.time() < deadline:
        snap = S._job_snapshot(job_id)
        assert snap is not None
        if snap.get("percent", 0) > 12:
            saw_progress = True
            break
        if snap.get("status") in ("done", "error"):
            break
        time.sleep(0.15)
    assert saw_progress, "stdout PROGRESS lines never advanced the job bar"

    S.cancel_climate_job(job_id)
    deadline = time.time() + 20
    status = None
    while time.time() < deadline:
        snap = S._job_snapshot(job_id)
        status = snap.get("status")
        if status in ("cancelled", "error", "done"):
            break
        time.sleep(0.15)
    assert status == "cancelled", "cancel did not stop the job (status=%s)" % status
    snap = S._job_snapshot(job_id)
    assert "proc" not in snap, "the process handle must not leak into the JSON snapshot"
    shutil.rmtree(Path(proj.path), ignore_errors=True)


def test_climate_job_timeout_uses_the_runtime_budget(tmp_path, monkeypatch):
    import server as S
    monkeypatch.setenv("GEO_EDITOR_MOCK_STEP_MS", "400")
    monkeypatch.setattr(RT, "ENGINE_TIMEOUT_S", 3)
    proj = P.create_project("a_integrate_timeout", 64, 36,
                            np.full((36, 64), -3200.0, dtype=np.float32),
                            project_root=tmp_path)
    job_id = S.start_climate_job(proj)
    deadline = time.time() + 40
    snap = None
    while time.time() < deadline:
        snap = S._job_snapshot(job_id)
        if snap.get("status") in ("error", "done", "cancelled"):
            break
        time.sleep(0.2)
    assert snap.get("status") == "error", snap
    assert "timeout" in str(snap.get("error") or "")
    shutil.rmtree(Path(proj.path), ignore_errors=True)
