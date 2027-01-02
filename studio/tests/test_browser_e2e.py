# -*- coding: utf-8 -*-
"""Real-browser E2E test (Edge/Chromium + Playwright).

Launches a fresh server process on an ephemeral port, creates an isolated
non-2:1 sandbox project, drives the full editing loop in a real browser via
tests/e2e_browser.py with the same interpreter (sys.executable, requires
Playwright), then removes the
sandbox project. Never touches the default terra_nova project.
"""
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.request
import zlib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
TESTS_DIR = Path(__file__).resolve().parent
SANDBOX = "e2e_sandbox"


def _has_playwright():
    try:
        import importlib.util
        return importlib.util.find_spec("playwright") is not None
    except Exception:
        return False


HAS_PLAYWRIGHT = _has_playwright()


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def _http_json(url, body=None, timeout=240):
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _write_png(path, w=64, h=36):
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        for x in range(w):
            raw += bytes(((x * 4) % 256, (y * 7) % 256, 120 + (x + y) % 100))

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
           + chunk(b"IEND", b""))
    Path(path).write_bytes(png)


def _wait_health(base, proc, log_path, timeout=90):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        if proc.poll() is not None:
            log = Path(log_path).read_text(encoding="utf-8", errors="replace")
            raise RuntimeError("server exited early rc=%s\n%s" % (proc.returncode, log[-2000:]))
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=3) as r:
                if json.loads(r.read().decode("utf-8")).get("ok"):
                    return True
        except Exception as exc:
            last = exc
        time.sleep(0.25)
    log = Path(log_path).read_text(encoding="utf-8", errors="replace")
    raise RuntimeError("server health timeout: %r\n%s" % (last, log[-2000:]))


@pytest.mark.skipif(not HAS_PLAYWRIGHT, reason="Playwright not installed in current Python")
def test_real_browser_full_workflow(tmp_path):
    sandbox_dir = ROOT / "projects" / SANDBOX
    if sandbox_dir.exists():
        shutil.rmtree(sandbox_dir, ignore_errors=True)

    port = _free_port()
    base = "http://127.0.0.1:%d" % port
    env = os.environ.copy()
    env["GEO_EDITOR_QUIET"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    log_path = tmp_path / "server.log"
    log_f = open(log_path, "wb")
    proc = subprocess.Popen(
        [sys.executable, str(ROOT / "server.py"), "--port", str(port)],
        cwd=str(ROOT), stdout=log_f, stderr=subprocess.STDOUT, env=env)
    try:
        _wait_health(base, proc, log_path)

        created = _http_json(base + "/api/projects", {
            "name": SANDBOX, "width": 512, "height": 280,
            "mode": "procedural", "seed": 20270303,
            "sea_level_m": 0.0, "auto_rivers": True, "max_rivers": 8,
        })
        assert created.get("ok") is True, created
        st0 = _http_json(base + "/api/state?project=" + SANDBOX)
        assert st0["width"] == 512 and st0["height"] == 280
        assert st0["terrain_sculpt_count"] == 0
        assert st0["has_climate"] is False
        assert len(st0["rivers"]["features"]) > 0

        png_path = tmp_path / "terray_ortho_test.png"
        _write_png(png_path)
        report_path = tmp_path / "e2e_report.json"
        cmd = [
            sys.executable, str(TESTS_DIR / "e2e_browser.py"),
            "--base", base,
            "--project", SANDBOX,
            "--project-dir", str(sandbox_dir),
            "--terray-png", str(png_path),
            "--report", str(report_path),
        ]
        r = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=1500)
        report = {}
        if report_path.exists():
            try:
                report = json.loads(report_path.read_text(encoding="utf-8"))
            except Exception:
                report = {}
        if r.returncode != 0 or not report.get("ok"):
            failed = [c for c in report.get("checks", []) if not c.get("ok")]
            tail = "\n".join((r.stdout or "").splitlines()[-60:])
            err = "\n".join((r.stderr or "").splitlines()[-30:])
            raise AssertionError(
                "browser E2E driver failed rc=%s\nfailed checks: %s\nconsole errors: %s\n--- stdout tail ---\n%s\n--- stderr tail ---\n%s"
                % (r.returncode, json.dumps(failed, ensure_ascii=False, indent=2),
                   json.dumps(report.get("console_errors", []), ensure_ascii=False), tail, err))

        checks = report.get("checks", [])
        assert len(checks) >= 50, "expected comprehensive checkpoints, got %d" % len(checks)
        assert all(c.get("ok") for c in checks), [c for c in checks if not c.get("ok")]

        # ---- pytest-side independent cross-checks against the live server ----
        st = _http_json(base + "/api/state?project=" + SANDBOX)
        assert st["terrain_sculpt_count"] == 0
        assert st["checksum"] == st0["checksum"], "DEM must be fully restored after undo"
        assert st["has_climate"] is True
        assert st["climate_stale"] is False
        assert st["climate_version"] >= 1
        assert st["has_terray_ortho"] is True
        assert st["river_count"] >= 2
        rivers = st["rivers"]["features"]
        for f in rivers:
            p = f["properties"]
            assert p["source_type"] == "manual", p
            for k in ("river_id", "name", "tier", "width_scale", "source_type"):
                assert k in p, p
            assert 0.4 <= float(p["width_scale"]) <= 3.01, p
            assert len(f["geometry"]["coordinates"]) >= 2
        redrawn_id = report.get("ids", {}).get("redrawn")
        assert redrawn_id, "redrawn river id missing from report"
        red = next((f for f in rivers if f["properties"]["river_id"] == redrawn_id), None)
        assert red is not None
        assert red["properties"]["name"] == report["ids"]["redraw_name"]
        assert int(red["properties"]["tier"]) == int(report["ids"]["redraw_tier"])
        assert abs(float(red["properties"]["width_scale"]) - 2.4) < 0.02
        assert any(o.get("label") == "E2E龙脊暖谷" for o in st["overrides"]["overrides"])

        # ---- file-level contract checks ----
        ov_doc = json.loads((sandbox_dir / "climate_overrides.json").read_text(encoding="utf-8"))
        assert any(o.get("label") == "E2E龙脊暖谷" for o in ov_doc.get("overrides", []))
        meta = json.loads((sandbox_dir / "climate_output" / "climate_meta.json").read_text(encoding="utf-8"))
        assert meta.get("schema_version") == "geoeditor-climate-output-v1.0"
        for name in ("temp_monthly_c.bin", "precip_monthly_mm.bin", "sst_monthly_c.bin",
                     "wind_u_monthly.bin", "wind_v_monthly.bin", "ocean_u.bin", "ocean_v.bin",
                     "upwelling.bin", "salinity_psu.bin", "soil_moisture.bin", "cloud_cover.bin"):
            assert (sandbox_dir / "climate_output" / name).exists(), name
            assert (sandbox_dir / "climate_output" / name).stat().st_size > 0, name
        rd = json.loads((sandbox_dir / "rivers.geojson").read_text(encoding="utf-8"))
        assert len(rd["features"]) == len(rivers)
        assert all(f["properties"]["source_type"] == "manual" for f in rd["features"])
        assert report.get("console_errors") == []
    finally:
        try:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except Exception:
                proc.kill()
                proc.wait(timeout=5)
        except Exception:
            pass
        log_f.close()
        shutil.rmtree(sandbox_dir, ignore_errors=True)
