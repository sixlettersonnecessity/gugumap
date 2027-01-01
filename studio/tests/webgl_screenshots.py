# -*- coding: utf-8 -*-
"""Edge headless WebGL2 screenshot & validation harness (XUZHI-RENDER-WEBGL2-001).

Usage (server must already be running on --base-url, project terra_nova):

    python tests/webgl_screenshots.py --base-url http://127.0.0.1:8765

Outputs (default: studio/screenshots/):
    webgl_01_overview.png
    webgl_02_zoom_12x.png
    webgl_03_extreme_30x_snow_rock.png
    webgl_04_sun_angle_compare.png
    webgl_swiftshader_check.png   (software-rendering validation capture)

Checks performed on both the hardware GPU run and the SwiftShader run:
    * zero pageerror / console errors
    * zero external network requests (only the local studio origin)
    * the WebGL2 canvas is not black (luminance mean/std sanity check)
    * real measured FPS from the live render loop
"""
import argparse
import base64
import json
import sys
import time
import urllib.request
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
FONT_CANDIDATES = [
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
]
VIEW_OVERVIEW = None
VIEW_12X = (-41.0, 37.1)       # D8 river junction / forest / snow-mountain front
VIEW_30X = (-15.75, 50.4)      # snow peak ridge: snow fills crevices, rock pokes out
VIEW_SUN = (-16.0, 36.0)       # rugged snow/rock valley for 15 deg vs 50 deg
SUN_AZIMUTH = 240.0


def _http_health(base_url):
    with urllib.request.urlopen(base_url.rstrip("/") + "/api/health", timeout=5) as r:
        return json.loads(r.read().decode("utf-8"))


def _font(size):
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                pass
    return ImageFont.load_default()


def _track(page, base_url, bag):
    def on_request(req):
        url = req.url or ""
        if url.startswith(base_url.rstrip("/")) or url.startswith("data:") or url.startswith("blob:"):
            return
        bag["external_requests"].append(url)

    page.on("request", on_request)
    page.on("pageerror", lambda e: bag["pageerrors"].append(str(e)))
    page.on("console", lambda m: bag["console_errors"].append(m.text) if m.type == "error" else None)
    page.on("requestfailed", lambda req: bag["failed_requests"].append({"url": req.url, "err": req.failure}))


def _canvas_stats(page):
    data = page.evaluate("() => document.getElementById('glTerrain').toDataURL('image/png')")
    raw = base64.b64decode(data.split(",", 1)[1])
    im = Image.open(BytesIO(raw)).convert("RGB")
    px = im.tobytes()
    n = len(px)
    step = max(3, (n // 3 // 60000) * 3)
    vals = px[::step]
    mean = sum(vals) / max(1, len(vals))
    var = sum((v - mean) ** 2 for v in vals) / max(1, len(vals))
    return {"w": im.width, "h": im.height, "mean": round(mean, 2), "std": round(var ** 0.5, 2)}


def _measure_fps(page, ms=800):
    """Count real rAF frames over a short window (independent of app readouts)."""
    return float(page.evaluate("""
        (ms) => new Promise((resolve) => {
            let n = 0;
            const t0 = performance.now();
            function tick(t) {
                n += 1;
                if (t - t0 >= ms) resolve(n / ((t - t0) / 1000.0));
                else requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
        })
    """, int(ms)))


def _shot(page, path):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(path))
    return {"file": path.name, "bytes": path.stat().st_size}


def _open_webgl_page(p, edge, base_url, viewport, dpr=1, extra_args=None):
    args = [
        "--ignore-gpu-blocklist",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
    ]
    if extra_args:
        args.extend(extra_args)
    browser = p.chromium.launch(executable_path=edge, headless=True, args=args)
    ctx = browser.new_context(viewport=viewport, device_scale_factor=dpr)
    page = ctx.new_page()
    bag = {"external_requests": [], "pageerrors": [], "console_errors": [], "failed_requests": []}
    _track(page, base_url, bag)
    page.goto(base_url.rstrip("/") + "/", wait_until="networkidle", timeout=120000)
    page.wait_for_function("() => window.__geoDebug && window.__geoDebug.getState()", timeout=90000)
    page.evaluate("() => window.__geoDebug.setLayer('webgl')")
    page.wait_for_function(
        "() => { const g = window.__geoDebug.getWebgl(); return g && (g.ready || g.error); }",
        timeout=180000)
    info = page.evaluate("() => ({ webgl: window.__geoDebug.getWebgl(), state: window.__geoDebug.getState() })")
    if not info["webgl"].get("ready"):
        raise RuntimeError("WebGL renderer not ready: %r" % (info["webgl"],))
    return browser, page, bag, info


def _capture_hardware(p, edge, base_url, out_dir):
    viewport = {"width": 1600, "height": 1000}
    browser, page, bag, info = _open_webgl_page(
        p, edge, base_url, viewport,
        extra_args=["--use-angle=d3d11", "--enable-gpu-rasterization"])
    try:
        st = info["state"]
        if st.get("name") != "terra_nova":
            raise RuntimeError("expected project terra_nova, got %r" % st.get("name"))
        if not info["webgl"].get("has_climate"):
            raise RuntimeError("terra_nova has no climate output; run /api/climate/recompute first")

        # make sure default controls start from a clean, known state
        page.evaluate(
            "() => window.__geoDebug.setWebglParams({sunAzimuth: 205, sunElev: 38, relief: 1.4, tileDensity: 1.0})")
        time.sleep(1.2)
        results = {}
        results["overview"] = _shot(page, out_dir / "webgl_01_overview.png")
        results["overview_canvas"] = _canvas_stats(page)
        results["overview_webgl"] = page.evaluate("() => window.__geoDebug.getWebgl()")

        # hide the floating legend so the extreme-zoom views keep the full field visible
        page.evaluate("() => { const el = document.getElementById('legend'); if (el) el.style.display = 'none'; }")

        # ---- 12x river / forest / snow-mountain junction ----
        page.evaluate("([lo, la]) => window.__geoDebug.zoomTo(12, lo, la)", list(VIEW_12X))
        page.evaluate("() => window.__geoDebug.setWebglParams({sunAzimuth: 205, sunElev: 38, relief: 1.4, tileDensity: 1.0})")
        time.sleep(1.0)
        results["zoom_12x"] = _shot(page, out_dir / "webgl_02_zoom_12x.png")
        results["zoom_12x_canvas"] = _canvas_stats(page)
        results["zoom_12x_view"] = page.evaluate("() => window.__geoDebug.getWebgl()")

        # ---- 30x snow peak ridge (core deliverable) ----
        page.evaluate("([lo, la]) => window.__geoDebug.zoomTo(30, lo, la)", list(VIEW_30X))
        time.sleep(1.0)
        results["zoom_30x"] = _shot(page, out_dir / "webgl_03_extreme_30x_snow_rock.png")
        results["zoom_30x_canvas"] = _canvas_stats(page)
        results["zoom_30x_view"] = page.evaluate("() => window.__geoDebug.getWebgl()")

        # ---- sun angle comparison: same view, 15 deg dawn vs 50 deg noon ----
        page.evaluate("([lo, la]) => window.__geoDebug.zoomTo(12, lo, la)", list(VIEW_SUN))
        page.evaluate(
            "([az]) => window.__geoDebug.setWebglParams({sunAzimuth: az, sunElev: 15, relief: 1.4, tileDensity: 1.0})",
            [SUN_AZIMUTH])
        time.sleep(1.0)
        low_fps = _measure_fps(page, 800)
        low_stats = _canvas_stats(page)
        low_png = out_dir / "_sun_low_tmp.png"
        page.screenshot(path=str(low_png))

        page.evaluate(
            "([az]) => window.__geoDebug.setWebglParams({sunAzimuth: az, sunElev: 50, relief: 1.4, tileDensity: 1.0})",
            [SUN_AZIMUTH])
        time.sleep(1.0)
        high_fps = _measure_fps(page, 800)
        high_stats = _canvas_stats(page)
        high_png = out_dir / "_sun_high_tmp.png"
        page.screenshot(path=str(high_png))

        map_box = page.locator("#mapPanel").bounding_box()
        results["sun_compare"] = _compose_sun(
            low_png, high_png, map_box, out_dir / "webgl_04_sun_angle_compare.png",
            low_fps, high_fps, low_stats, high_stats)
        for pth in (low_png, high_png):
            try:
                pth.unlink()
            except OSError:
                pass

        results["hardware"] = {
            "renderer": info["webgl"].get("renderer"),
            "fps_after_load": info["webgl"].get("fps"),
            "texture": [info["webgl"].get("texture_width"), info["webgl"].get("texture_height")],
            "height_step_m": info["webgl"].get("height_step_m"),
            "max_roundtrip_error_m": info["webgl"].get("max_roundtrip_error_m"),
            "has_climate": info["webgl"].get("has_climate"),
            "climate_fallback": info["webgl"].get("climate_fallback"),
            "materials": info["webgl"].get("materials"),
        }
        results["network_external"] = list(bag["external_requests"])
        results["pageerrors"] = list(bag["pageerrors"])
        results["console_errors"] = list(bag["console_errors"])
        if bag["external_requests"] or bag["pageerrors"] or bag["console_errors"]:
            raise RuntimeError("validation failed: %r" % bag)
        for key in ("overview_canvas", "zoom_12x_canvas", "zoom_30x_canvas"):
            cs = results[key]
            if cs["mean"] < 4.0 or cs["std"] < 6.0:
                raise RuntimeError("canvas looks blank (%s): %r" % (key, cs))
        if low_stats["mean"] < 4.0 or high_stats["mean"] < 4.0:
            raise RuntimeError("sun comparison canvas looks blank")
        return results
    finally:
        browser.close()


def _compose_sun(low_png, high_png, map_box, out_path, low_fps, high_fps, low_stats, high_stats):
    low = Image.open(low_png).convert("RGB")
    high = Image.open(high_png).convert("RGB")
    box = None
    if map_box:
        x0 = max(0, int(round(map_box["x"])))
        y0 = max(0, int(round(map_box["y"])))
        x1 = min(low.width, int(round(map_box["x"] + map_box["width"])))
        y1 = min(low.height, int(round(map_box["y"] + map_box["height"])))
        if x1 - x0 > 100 and y1 - y0 > 100:
            box = (x0, y0, x1, y1)
    if box:
        low = low.crop(box)
        high = high.crop(box)
    w = min(low.width, 960)
    h = int(round(low.height * w / float(low.width)))
    low = low.resize((w, h), Image.LANCZOS)
    high = high.resize((w, h), Image.LANCZOS)
    gap = 14
    header = 74
    footer = 52
    canvas = Image.new("RGB", (w * 2 + gap, h + header + footer), (10, 16, 24))
    canvas.paste(low, (0, header))
    canvas.paste(high, (w + gap, header))
    d = ImageDraw.Draw(canvas)
    f_big = _font(30)
    f_small = _font(21)

    def label(x, title, fps, stats):
        tw = d.textlength(title, font=f_big)
        sub = "实测 %.1f FPS · 画面均值 %.1f" % (fps, stats["mean"])
        sw = d.textlength(sub, font=f_small)
        bw = int(max(tw, sw) + 34)
        d.rectangle([x + 10, 12, x + 10 + bw, 12 + 52], fill=(7, 12, 18))
        d.text((x + 22, 16), title, fill=(255, 236, 190), font=f_big)
        d.text((x + 22, 50), sub, fill=(168, 196, 218), font=f_small)

    label(0, "低角度黎明斜阳 15°", low_fps, low_stats)
    label(w + gap, "高角度正午 50°", high_fps, high_stats)
    d.rectangle([0, header + h, canvas.width, canvas.height], fill=(10, 16, 24))
    foot = ("同一视野 · 12× 放大 · 太阳方位角 %d° · 起伏夸张 1.40× · 材质平铺密度 1.00× · "
            "太阳高度角 15° vs 50° 实时复杂光影与冷石板蓝灰半球环境光" % int(SUN_AZIMUTH))
    d.text((16, header + h + 13), foot, fill=(188, 202, 214), font=f_small)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path)
    return {"file": out_path.name, "bytes": out_path.stat().st_size,
            "low_fps": low_fps, "high_fps": high_fps,
            "low_mean": low_stats["mean"], "high_mean": high_stats["mean"]}


def _capture_swiftshader(p, edge, base_url, out_dir):
    viewport = {"width": 1280, "height": 800}
    browser, page, bag, info = _open_webgl_page(
        p, edge, base_url, viewport,
        extra_args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
                    "--ignore-gpu-blocklist"])
    try:
        time.sleep(2.5)
        wg = page.evaluate("() => window.__geoDebug.getWebgl()")
        renderer = str(wg.get("renderer") or "")
        if "SwiftShader" not in renderer:
            raise RuntimeError("SwiftShader was not active: %r" % renderer)
        shot = _shot(page, out_dir / "webgl_swiftshader_check.png")
        stats = _canvas_stats(page)
        if stats["mean"] < 4.0 or stats["std"] < 6.0:
            raise RuntimeError("SwiftShader render looks black: %r" % (stats,))
        if bag["external_requests"] or bag["pageerrors"] or bag["console_errors"]:
            raise RuntimeError("SwiftShader validation failed: %r" % bag)
        return {
            "renderer": renderer,
            "fps": wg.get("fps"),
            "frames": wg.get("frames"),
            "canvas": stats,
            "screenshot": shot,
            "external_requests": list(bag["external_requests"]),
            "pageerrors": list(bag["pageerrors"]),
            "console_errors": list(bag["console_errors"]),
        }
    finally:
        browser.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--base-url", default="http://127.0.0.1:8765")
    ap.add_argument("--out", default=str(ROOT / "screenshots"))
    ap.add_argument("--edge", default=DEFAULT_EDGE)
    ap.add_argument("--skip-sw", action="store_true", help="skip the SwiftShader software-rendering check")
    args = ap.parse_args()

    base_url = args.base_url.rstrip("/")
    try:
        health = _http_health(base_url)
    except Exception as exc:
        print("ERROR: studio server not reachable at %s (%r). Start it with: python server.py --port 8765" % (
            base_url, exc), file=sys.stderr)
        return 2
    if not health.get("ok"):
        print("ERROR: unhealthy server: %r" % (health,), file=sys.stderr)
        return 2
    if not Path(args.edge).exists():
        print("ERROR: Edge executable not found: %s" % args.edge, file=sys.stderr)
        return 2

    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        print("ERROR: Playwright is required to run this harness: %r" % (exc,), file=sys.stderr)
        return 2

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    summary = {"base_url": base_url, "out_dir": str(out_dir)}
    with sync_playwright() as p:
        summary["hardware"] = _capture_hardware(p, args.edge, base_url, out_dir)
        if not args.skip_sw:
            summary["swiftshader"] = _capture_swiftshader(p, args.edge, base_url, out_dir)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
