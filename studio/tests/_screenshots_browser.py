# -*- coding: utf-8 -*-
"""Real-browser screenshot capture driver (Playwright venv Python)."""
import argparse
import json
import sys
import time
import traceback
from pathlib import Path

from playwright.sync_api import sync_playwright

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]
ERRORS = []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    base = cfg["base"].rstrip("/")
    out_dir = Path(cfg["shots_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as pw:
        exe = next((p for p in EDGE_CANDIDATES if Path(p).exists()), None)
        if exe:
            browser = pw.chromium.launch(executable_path=exe, headless=True,
                                         args=["--disable-gpu", "--no-sandbox"])
        else:
            browser = pw.chromium.launch(headless=True, args=["--disable-gpu", "--no-sandbox"])
        ctx = browser.new_context(viewport={"width": 1920, "height": 1080}, device_scale_factor=1)
        page = ctx.new_page()
        page.set_default_timeout(15000)
        page.on("console", lambda m: ERRORS.append("console." + m.type + ": " + m.text)
                if m.type == "error" else None)
        page.on("pageerror", lambda e: ERRORS.append("pageerror: " + str(e)))
        page.goto(base + "/", wait_until="networkidle", timeout=60000)
        page.wait_for_function("() => window.__geoDebug && window.__geoDebug.getState()", timeout=30000)

        def js(expr, arg=None):
            if arg is None:
                return page.evaluate(expr)
            return page.evaluate(expr, arg)

        def sleep(s):
            time.sleep(s)

        def canvas_box():
            return page.locator("#map").bounding_box()

        def page_xy(lon, lat):
            p = js("([lon, lat]) => window.__geoDebug.screenOfLonLat(lon, lat)", [lon, lat])
            b = canvas_box()
            return b["x"] + p["x"], b["y"] + p["y"]

        def hit_is_canvas(px, py):
            return js("([x, y]) => { const el = document.elementFromPoint(x, y); return !!el && el.id === 'map'; }", [px, py])

        def set_slider(sel, val):
            page.evaluate(
                "([sel, val]) => { const el = document.querySelector(sel); el.value = String(val); el.dispatchEvent(new Event('input', {bubbles: true})); }",
                [sel, val])

        def get_rivers():
            return js("() => window.__geoDebug.getRivers()")

        def wait_until(fn, timeout=30.0, interval=0.2):
            t = time.time() + timeout
            last = None
            while time.time() < t:
                last = fn()
                if last:
                    return last
                time.sleep(interval)
            return last

        def wait_tiles(timeout=25.0):
            page.wait_for_function(
                "() => { const imgs = Array.from(window.__geoDebug.getApp().tileImgs.values()); return imgs.length > 0 && imgs.every(r => r.loaded || r.error); }",
                timeout=int(timeout * 1000))
            sleep(0.5)

        def select_project(name):
            page.select_option("#projectSelect", name)
            page.wait_for_function("(n) => window.__geoDebug.getState() && window.__geoDebug.getState().name === n",
                                   arg=name, timeout=30000)
            page.wait_for_function("() => window.__geoDebug.getView().fitted === true", timeout=15000)
            wait_tiles()
            sleep(0.8)

        def drag_points(pts, steps=10):
            b = canvas_box()
            sp = []
            for lon, lat in pts:
                p = js("([lon, lat]) => window.__geoDebug.screenOfLonLat(lon, lat)", [lon, lat])
                sp.append((b["x"] + p["x"], b["y"] + p["y"]))
            page.mouse.move(sp[0][0], sp[0][1])
            page.mouse.down()
            sleep(0.05)
            for (px, py) in sp[1:]:
                page.mouse.move(px, py, steps=steps)
                sleep(0.015)
            page.mouse.up()

        # ---------------- 01 pristine generic startup ----------------
        select_project(cfg["terra_project"])
        page.click("#modeBrowse")
        if js("() => window.__geoDebug.getApp().layer") != "terrain":
            page.evaluate("() => window.__geoDebug.setRealtimeLighting(false)")
        page.click("#zoomFit")
        sleep(0.5)
        wait_tiles()
        page.mouse.move(5, 5)
        sleep(0.6)
        page.screenshot(path=str(out_dir / "01_pristine_startup.png"))
        print("shot 01 done", flush=True)

        # ---------------- showcase project: 02 river redraw + 3 tiers ----------------
        select_project(cfg["showcase_project"])
        st0 = js("() => window.__geoDebug.getState()")
        assert st0["river_count"] == 0, st0["river_count"]
        assert st0["has_climate"] is False, st0["has_climate"]
        page.click("#modeRiver")
        sleep(0.3)
        main_id = None
        for idx, rv in enumerate(cfg["rivers"]):
            page.click('#riverActions button[data-act="free"]')
            page.click('#tierButtons button[data-tier="%d"]' % rv["tier"])
            set_slider("#riverWidth", rv["width_pct"])
            sleep(0.15)
            before = len(get_rivers()["features"])
            drag_points(rv["points"], steps=10)
            page.wait_for_function("(n) => (window.__geoDebug.getRivers().features || []).length === n",
                                   arg=before + 1, timeout=20000)
            sleep(0.25)
            if idx == 0:
                main_id = js("() => window.__geoDebug.getApp().selectedRiverId")
                assert main_id, "main river id missing"

        page.click('#riverActions button[data-act="redraw"]')
        set_slider("#riverWidth", 240)
        sleep(0.15)
        feats = get_rivers()["features"]
        main = next((f for f in feats if f["properties"]["river_id"] == main_id), None)
        if main is None:
            main = next(f for f in feats if int(f["properties"]["tier"]) == 1)
        coords = main["geometry"]["coordinates"]
        mid = coords[len(coords) // 2]
        sx, sy = page_xy(mid[0], mid[1])
        assert hit_is_canvas(sx, sy), "redraw start not on canvas"
        page.mouse.move(sx, sy)
        page.mouse.down()
        sleep(0.05)
        for lon, lat in cfg["redraw_points"]:
            qx, qy = page_xy(lon, lat)
            page.mouse.move(qx, qy, steps=10)
            sleep(0.015)
        page.mouse.up()
        page.wait_for_function("() => window.__geoDebug.getCounts().riverRedrawCalls >= 1", timeout=20000)
        sleep(1.1)
        feats2 = get_rivers()["features"]
        assert len(feats2) == 3, len(feats2)
        page.click('#tierButtons button[data-tier="1"]')
        page.check("#showNodes")
        sleep(0.2)

        zx, zy = page_xy(cfg["zoom_center"][0], cfg["zoom_center"][1])
        page.mouse.move(zx, zy)
        page.mouse.wheel(0, float(cfg["zoom_delta_y"]))
        page.mouse.move(5, 5)
        sleep(1.0)
        wait_tiles(timeout=25.0)
        sleep(0.8)
        view = js("() => { const A = window.__geoDebug.getApp(); return {scale: A.view.scale, offX: A.view.offX, offY: A.view.offY, cw: A.canvasSize.w, ch: A.canvasSize.h}; }")
        print("view after zoom: " + json.dumps(view), flush=True)
        # restore the explore card to its neutral initial prompt for a clean frame
        page.evaluate("() => { const c = document.getElementById('probeContent'); c.innerHTML = '将鼠标悬停在地图上查看海拔、气候中文名、年均温/年降水、土壤湿度与 uuz 物理解释。'; c.classList.add('probe-empty'); document.getElementById('probeCoords').textContent = '—'; const t = document.getElementById('hoverTip'); t.style.display = 'none'; }")
        page.mouse.move(5, 5)
        sleep(0.6)
        page.screenshot(path=str(out_dir / "02_river_redraw_3tiers.png"))
        print("shot 02 done", flush=True)

        # ---------------- 04 uuz closed loop: terrain edit + override + recompute + hover ----------------
        page.click("#zoomFit")
        sleep(0.6)
        wait_tiles()
        page.click("#modeTerrain")
        page.click('#brushButtons button[data-brush="raise"]')
        set_slider("#brushSize", cfg["brush_size"])
        set_slider("#brushStrength", cfg["brush_strength"])
        sleep(0.15)
        hp = cfg["hover_point"]
        hx, hy = page_xy(hp[0], hp[1])
        assert hit_is_canvas(hx, hy), "hover point not on canvas at fit view"
        cs_before = js("() => window.__geoDebug.getState().checksum")
        page.mouse.click(hx, hy)
        page.wait_for_function("(n) => window.__geoDebug.getState().terrain_sculpt_count > n", arg=0, timeout=20000)
        page.wait_for_function("(c) => window.__geoDebug.getState().checksum !== c", arg=cs_before, timeout=20000)
        sleep(0.8)

        ov = cfg["override"]
        page.fill("#ovLon", "%.2f" % ov["lon"])
        page.fill("#ovLat", "%.2f" % ov["lat"])
        page.fill("#ovRadius", "%.1f" % ov["radius_deg"])
        page.fill("#ovTemp", "%.2f" % ov["temp_delta_c"])
        page.fill("#ovPscale", "%.2f" % ov["precip_scale"])
        page.fill("#ovSoil", "%.2f" % ov["soil_delta"])
        page.select_option("#ovClass", "")
        page.fill("#ovLabel", ov["label"])
        page.click("#btnAddOverride")
        page.wait_for_function("() => ((window.__geoDebug.getState().overrides || {}).overrides || []).length >= 1",
                               timeout=20000)
        sleep(0.4)

        page.click("#btnRecompute")
        page.wait_for_function("() => !document.getElementById('progressOverlay').classList.contains('hidden')",
                               timeout=10000)
        page.wait_for_function(
            "() => { const s = window.__geoDebug.getState(); const A = window.__geoDebug.getApp(); return s && s.has_climate && s.climate_version >= 1 && document.getElementById('progressOverlay').classList.contains('hidden') && A.layer === 'climate' && A.showOcean === true && ((A.streamlines && A.streamlines.features) || []).length > 0; }",
            timeout=300000)
        sleep(0.5)
        wait_tiles(timeout=30.0)
        wait_until(lambda: not js("() => document.getElementById('toast').classList.contains('show')"),
                   timeout=8.0, interval=0.25)
        page.evaluate("([lon, lat]) => window.__geoDebug.setHoverForTest(lon, lat)", [hp[0], hp[1]])
        page.wait_for_function("() => getComputedStyle(document.getElementById('hoverTip')).display !== 'none'",
                               timeout=15000)
        sleep(0.6)
        exp = js("() => { const A = window.__geoDebug.getApp(); return (A.hover && A.hover.data) ? {source: A.hover.data.explain_source, climate: A.hover.data.climate_name, soil: A.hover.data.soil_moisture, note: A.hover.data.override_note} : null; }")
        print("hover data: " + json.dumps(exp, ensure_ascii=False), flush=True)
        assert exp and exp.get("climate") and exp.get("soil") is not None and exp.get("source") == "uuz-explain", exp
        page.screenshot(path=str(out_dir / "04_uuz_closed_loop.png"))
        print("shot 04 done", flush=True)
        sleep(0.3)

        # ---------------- 03 gallery modal with Robinson posters ----------------
        page.click("#btnGallery")
        page.wait_for_function("() => document.getElementById('modalGallery').classList.contains('open')", timeout=10000)
        page.click("#btnRegenAll")
        page.wait_for_function(
            "() => { const b = document.getElementById('btnRegenAll'); return b && !b.disabled && b.textContent.indexOf('全部重生成') >= 0; }",
            timeout=180000)
        page.wait_for_function(
            "() => { const imgs = Array.from(document.querySelectorAll('#modalGallery img')); return imgs.length === 4 && imgs.every(i => i.complete && i.naturalWidth > 0); }",
            timeout=90000)
        sleep(1.0)
        page.screenshot(path=str(out_dir / "03_gallery_poster_modal.png"))
        print("shot 03 done", flush=True)
        browser.close()

    if ERRORS:
        print("console/page errors: " + json.dumps(ERRORS[:10], ensure_ascii=False))
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        traceback.print_exc()
        sys.exit(2)
