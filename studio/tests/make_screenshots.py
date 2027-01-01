# -*- coding: utf-8 -*-
"""Generate the four acceptance screenshots for XUZHI-STUDIO-P1-001.

Run with a Python that has numpy / Pillow (for the server) and Playwright
installed:
    python tests/make_screenshots.py

It launches a fresh server on an ephemeral port, creates a temporary
showcase project (removed afterwards), drives a real Edge/Chromium browser
through tests/_screenshots_browser.py with the same interpreter
(sys.executable) and writes the four PNG deliverables into screenshots/.
"""
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TESTS_DIR = Path(__file__).resolve().parent
SHOWCASE = "showcase_atlas"
SHOTS = ROOT / "screenshots"
EXPECTED = [
    "01_pristine_startup.png",
    "02_river_redraw_3tiers.png",
    "03_gallery_poster_modal.png",
    "04_uuz_closed_loop.png",
]


def poly(lon0, lon1, lat0, lat1, amp, n=9):
    out = []
    for i in range(n):
        f = i / float(n - 1)
        out.append([
            round(lon0 + (lon1 - lon0) * f, 4),
            round(lat0 + (lat1 - lat0) * f + amp * math.sin(math.pi * f), 4),
        ])
    return out


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def http_json(url, body=None, timeout=240):
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def wait_health(base, proc, log_path, timeout=90):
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
    raise RuntimeError("server health timeout: %r" % (last,))


def _has_playwright():
    try:
        import importlib.util
        return importlib.util.find_spec("playwright") is not None
    except Exception:
        return False


def main():
    if not _has_playwright():
        print("Playwright is not installed in the current Python:", sys.executable)
        return 2
    SHOTS.mkdir(parents=True, exist_ok=True)
    showcase_dir = ROOT / "projects" / SHOWCASE
    if showcase_dir.exists():
        shutil.rmtree(showcase_dir, ignore_errors=True)

    port = free_port()
    base = "http://127.0.0.1:%d" % port
    env = os.environ.copy()
    env["GEO_EDITOR_QUIET"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    log_path = Path(tempfile.gettempdir()) / ("geo_shots_server_%d.log" % port)
    log_f = open(log_path, "wb")
    proc = subprocess.Popen(
        [sys.executable, str(ROOT / "server.py"), "--port", str(port)],
        cwd=str(ROOT), stdout=log_f, stderr=subprocess.STDOUT, env=env)
    cfg_path = None
    try:
        wait_health(base, proc, log_path)
        created = http_json(base + "/api/projects", {
            "name": SHOWCASE, "width": 1024, "height": 560,
            "mode": "procedural", "seed": 20270101,
            "sea_level_m": 0.0, "auto_rivers": False,
        })
        if not created.get("ok"):
            raise RuntimeError("failed to create showcase project: %r" % created)

        cfg = {
            "base": base,
            "shots_dir": str(SHOTS),
            "terra_project": "terra_nova",
            "showcase_project": SHOWCASE,
            "rivers": [
                {"tier": 1, "width_pct": 240, "points": poly(-98, -66, 41, 45, 4.0)},
                {"tier": 2, "width_pct": 100, "points": poly(-102, -70, 18, 14, 3.5)},
                {"tier": 3, "width_pct": 75, "points": poly(-110, -78, -13, -17, 3.0)},
            ],
            "redraw_points": poly(-94, -58, 42, 34, 5.0, n=10),
            "zoom_center": [-88.0, 14.0],
            "zoom_delta_y": -729,
            "hover_point": [-89.47, 22.34],
            "override": {
                "lon": -89.47, "lat": 22.34, "radius_deg": 10.0,
                "temp_delta_c": 2.5, "precip_scale": 1.4, "soil_delta": 0.10,
                "label": "龙脊暖谷",
            },
            "brush_size": 30,
            "brush_strength": 70,
        }
        fd, cfg_name = tempfile.mkstemp(prefix="geo_shots_cfg_", suffix=".json")
        os.close(fd)
        cfg_path = Path(cfg_name)
        cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")

        r = subprocess.run(
            [sys.executable, str(TESTS_DIR / "_screenshots_browser.py"), "--config", str(cfg_path)],
            cwd=str(ROOT), capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=480)
        print(r.stdout)
        if r.stderr:
            print("--- browser stderr ---")
            print(r.stderr[-3000:])
        missing = [n for n in EXPECTED if not (SHOTS / n).exists() or (SHOTS / n).stat().st_size < 20000]
        if r.returncode != 0 or missing:
            print("screenshots failed rc=%s missing=%s" % (r.returncode, missing))
            try:
                log = log_path.read_text(encoding="utf-8", errors="replace")
                print("--- server log tail ---")
                print(log[-2500:])
            except Exception:
                pass
            return 1
        for n in EXPECTED:
            p = SHOTS / n
            print("OK %s  %d bytes" % (n, p.stat().st_size))
        return 0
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
        if cfg_path is not None:
            try:
                cfg_path.unlink()
            except OSError:
                pass
        try:
            log_path.unlink()
        except OSError:
            pass
        shutil.rmtree(showcase_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
