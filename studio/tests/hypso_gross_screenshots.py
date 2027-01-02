# -*- coding: utf-8 -*-
"""Deliverable screenshot harness for XUZHI-FIX-HYPSO-RIVER-001.

Renders the real 16K gross_world DEM with the live hypsometric WebGL2 style and
writes the two acceptance captures:

    studio/screenshots/fix_hypso_gross_overview.png   full-world hypso + rivers
    studio/screenshots/fix_hypso_gross_closeup.png    7x Kotchin camera (old atlas_v7 framing)

gross_world is local-only (gitignored). Build it first with:

    python scripts/import_gross_world.py --force

Start the studio server, then run from the studio directory (Edge + Playwright):

    python tests/hypso_gross_screenshots.py --base-url http://127.0.0.1:8765

Hard checks (raises on violation):
    * gross_world loaded, WebGL2 ready, style_mode == 1 (hypsometric), HD height skin in use
    * default cartographic params (315/20, relief 1.4, shadow 1.0, macro 1.0, human 0, rivers on)
    * rivers drawn as grouped canvas paths (a handful of buckets, not per-segment beads)
      and every river stroke stays <= 3.2 px (no marker-pen / bead artifacts)
    * legend hidden; zero pageerror / console error / external request
    * both PNGs exist at 1920x1080 and are non-blank
"""
import argparse
import base64
import json
import sys
import time
from io import BytesIO
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
CLOSEUP_CAM = (7.0, -25.3, -18.4)  # zoom, lon, lat: same framing as old atlas_v7_pure_ulansa
VIEWPORT = {"width": 1920, "height": 1080}
EXPECT_PARAMS = {
    "sunAzimuth": 315.0,
    "sunElev": 20.0,
    "relief": 1.4,
    "shadowStrength": 1.0,
    "macroContrast": 1.0,
    "humanOverlay": 0.0,
    "styleMode": 1.0,
}

RIVER_JS = """() => {
    const A = window.__geoDebug.getApp();
    const R = A._riverCache && A._riverCache.data;
    if (!R) return null;
    let minw = 1e9, maxw = 0;
    for (let i = 0; i < R.pw.length; i++) {
        const w = R.pw[i];
        if (w < minw) minw = w;
        if (w > maxw) maxw = w;
    }
    return {
        buckets: R.paths.length,
        nseg: R.nseg,
        npt: R.npt,
        zoom: Math.round(R.zoom * 1000) / 1000,
        minw: Math.round(minw * 100) / 100,
        maxw: Math.round(maxw * 100) / 100,
        selectedRiver: A.selectedRiverId || null,
    };
}"""

FPS_JS = """(ms) => new Promise((resolve) => {
    let n = 0;
    const t0 = performance.now();
    function tick(t) {
        n += 1;
        if (t - t0 >= ms) resolve(Math.round((n / ((t - t0) / 1000.0)) * 10) / 10);
        else requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
})"""


def _fail(msg):
    raise RuntimeError("hypso gross capture failed: " + msg)


def _canvas_stats(page):
    data = page.evaluate("() => document.getElementById('glTerrain').toDataURL('image/png')")
    raw = base64.b64decode(data.split(",", 1)[1])
    im = Image.open(BytesIO(raw)).convert("RGB")
    px = im.tobytes()
    sample = px[::30]
    mean = sum(sample) / float(len(sample))
    var = sum((v - mean) ** 2 for v in sample) / float(len(sample))
    return {"w": im.width, "h": im.height, "mean": round(mean, 2), "std": round(var ** 0.5, 2)}


def _check_rivers(rivers, view_mode):
    if not rivers:
        _fail(view_mode + ": river cache missing")
    if rivers["nseg"] < 1000:
        _fail(view_mode + ": unexpectedly few river segments: %r" % rivers)
    # grouped Path2D: buckets are tier*width bins, nowhere near one-per-segment
    if rivers["buckets"] >= rivers["nseg"]:
        _fail(view_mode + ": rivers look per-segment, not grouped: %r" % rivers)
    if rivers["maxw"] > 3.2:
        _fail(view_mode + ": river stroke too thick (bead/marker risk): %r" % rivers)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default="http://127.0.0.1:8765")
    ap.add_argument("--project", default="gross_world")
    ap.add_argument("--edge", default=DEFAULT_EDGE)
    ap.add_argument("--out-dir", default=str(ROOT / "screenshots"))
    args = ap.parse_args(argv)

    base = args.base_url.rstrip("/")
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    overview_path = out_dir / "fix_hypso_gross_overview.png"
    closeup_path = out_dir / "fix_hypso_gross_closeup.png"

    report = {"base_url": base, "project": args.project}
    bag = {"pageerrors": [], "console_errors": [], "external_requests": [], "failed_requests": []}

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=args.edge,
            headless=True,
            args=["--ignore-gpu-blocklist", "--hide-scrollbars", "--force-device-scale-factor=1"],
        )
        ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=1)
        page = ctx.new_page()
        page.on("request", lambda req: bag["external_requests"].append(req.url)
                if not ((req.url or "").startswith(base) or (req.url or "").startswith("data:")
                        or (req.url or "").startswith("blob:")) else None)
        page.on("pageerror", lambda e: bag["pageerrors"].append(str(e)))
        page.on("console", lambda m: bag["console_errors"].append(m.text) if m.type == "error" else None)
        page.on("requestfailed", lambda req: bag["failed_requests"].append({"url": req.url, "err": req.failure}))

        page.goto(base + "/", wait_until="load", timeout=120000)
        page.wait_for_function("() => window.__geoDebug && window.__geoDebug.getState()", timeout=90000)
        page.select_option("#projectSelect", args.project)
        page.wait_for_function(
            "(name) => { const s = window.__geoDebug.getState(); return s && s.name === name; }",
            arg=args.project, timeout=60000)
        page.evaluate("() => window.__geoDebug.setLayer('webgl')")
        page.wait_for_function(
            "() => { const g = window.__geoDebug.getWebgl(); return g && (g.ready || g.error); }",
            timeout=300000)
        if page.evaluate("() => window.__geoDebug.getWebgl().error || ''"):
            _fail("WebGL2 error: %r" % page.evaluate("() => window.__geoDebug.getWebgl().error"))

        # switch to the live hypsometric view via the sole view switcher (bottom pill)
        page.locator('#layerPill button[data-view="hypso"]').click()
        page.wait_for_function(
            "() => { const g = window.__geoDebug.getWebgl();"
            " return g && g.ready && !g.loading && g.style_mode === 1 && g.height_hd_in_use; }",
            timeout=300000)

        state = page.evaluate(
            "() => { const s = window.__geoDebug.getState();"
            " return s ? {name: s.name, width: s.width, height: s.height} : null; }")
        if not state or state["name"] != args.project:
            _fail("project not loaded: %r" % state)
        if (state["width"] or 0) < 2048:
            _fail("not the real gross 16K project, width=%r" % state["width"])

        params = page.evaluate("() => window.__geoDebug.getWebglParams()")
        for k, want in EXPECT_PARAMS.items():
            got = params.get(k)
            if got is None or abs(float(got) - float(want)) > 1e-6:
                _fail("param %s expected %r got %r" % (k, want, got))

        if not page.locator("#showRivers").is_checked():
            page.locator("#showRivers").check()
            page.wait_for_timeout(200)
        if not page.evaluate("() => !!window.__geoDebug.getApp().showRivers"):
            _fail("river layer is not visible")

        gl = page.evaluate("() => window.__geoDebug.getWebgl()")
        if not gl.get("height_hd_in_use") or not gl.get("height_hd_level"):
            _fail("HD height skin not in use: %r" % gl)
        if gl.get("style_mode") != 1:
            _fail("style_mode != 1: %r" % gl)

        # clean UI for the deliverable captures
        page.evaluate("() => { const e = document.getElementById('legend'); if (e) e.style.display = 'none'; }")
        page.evaluate("() => { const e = document.getElementById('hoverTip'); if (e) e.style.display = 'none'; }")
        page.mouse.move(4, 320)
        time.sleep(1.2)

        overview_stats = _canvas_stats(page)
        if overview_stats["std"] < 8.0:
            _fail("overview canvas looks blank: %r" % overview_stats)
        rivers_overview = page.evaluate(RIVER_JS)
        _check_rivers(rivers_overview, "overview")
        page.screenshot(path=str(overview_path))
        overview_fps = page.evaluate(FPS_JS, 800)
        report["overview"] = {
            "state": state, "canvas": overview_stats, "rivers": rivers_overview, "fps": overview_fps,
            "webgl": {k: gl.get(k) for k in (
                "ready", "style_mode", "renderer", "texture_width", "texture_height",
                "weight_tex_width", "weight_tex_height", "height_min_m", "height_max_m",
                "height_hd_available", "height_hd_in_use", "height_hd_level", "fps")},
        }

        # closeup: same camera/framing as old gross_slot_studio atlas_v7_pure_ulansa
        page.evaluate("(cam) => window.__geoDebug.zoomTo(cam[0], cam[1], cam[2])", list(CLOSEUP_CAM))
        time.sleep(1.1)
        closeup_stats = _canvas_stats(page)
        if closeup_stats["std"] < 8.0:
            _fail("closeup canvas looks blank: %r" % closeup_stats)
        rivers_closeup = page.evaluate(RIVER_JS)
        _check_rivers(rivers_closeup, "closeup")
        page.screenshot(path=str(closeup_path))
        closeup_fps = page.evaluate(FPS_JS, 800)
        report["closeup"] = {
            "camera": {"zoom": CLOSEUP_CAM[0], "lon": CLOSEUP_CAM[1], "lat": CLOSEUP_CAM[2]},
            "canvas": closeup_stats, "rivers": rivers_closeup, "fps": closeup_fps,
        }

        report["bag"] = bag
        browser.close()

    if bag["pageerrors"] or bag["console_errors"] or bag["external_requests"]:
        _fail("page/console/external errors: %r" % {
            "pageerrors": bag["pageerrors"], "console_errors": bag["console_errors"],
            "external_requests": bag["external_requests"]})

    report["files"] = {}
    for key, path in (("overview", overview_path), ("closeup", closeup_path)):
        if not path.exists():
            _fail("missing screenshot: %s" % path)
        im = Image.open(path)
        if im.size != (VIEWPORT["width"], VIEWPORT["height"]):
            _fail("%s has wrong size %r" % (path.name, im.size))
        if path.stat().st_size < 200 * 1024:
            _fail("%s is suspiciously small (%d bytes)" % (path.name, path.stat().st_size))
        report["files"][key] = {"path": str(path), "size": list(im.size), "bytes": path.stat().st_size}

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
