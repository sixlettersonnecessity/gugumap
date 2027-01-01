# -*- coding: utf-8 -*-
"""Edge headless WebGL2 validation & screenshot harness (XUZHI-RENDER-WEBGL2-002).

Usage (both servers must already be running; terra_nova has climate output):

    python tests/webgl2_screenshots.py \
        --base-url http://127.0.0.1:8765 \
        --old-base-url http://127.0.0.1:8766

The old server is only needed for the "before" relief panel (it must serve the
pre-002 renderer, commit 7689140).  Alternatively pass --before-map with a saved
before map crop.

Outputs (default: studio/screenshots/):
    webgl2_v2_before_after_relief.png   same view: 205/38 no long shadow vs 315/20 + 16-step shadow
    webgl2_v2_farmland_and_city.png     human overlay 14x lowland valley + 30x snow inset (zero spill)
    webgl2_v2_style_modes.png           same view: realtime satellite / hypsometric / clay via uStyleMode
    webgl2_v2_swiftshader_check.png     software-rendering validation capture

Checks (hardware run unless noted):
    * default params 315/20, shadowStrength 1.0, macroContrast 1.0, human overlay OFF
    * new UI sliders exist with the required ranges and drive live params/labels
    * [生成测试农田/城镇] button regenerates the human layer, zero spill on high/steep cells,
      then seed 0 is restored for the deliverable captures
    * ray-marched long shadow measurably changes the canvas (on vs off)
    * human overlay measurably changes the lowland valley canvas, status shows zero spill
    * human overlay changes the 30x snow canvas by ~0 (zero farmland/town spill on 4,000m snow)
    * [分层设色] / [白模雕山] layer buttons + 3 realtime style buttons are visible and labelled;
      clicking 实时分层设色 / 实时白模 switches uStyleMode live, keeps the long shadow active and
      updates the legend/labels, then restores 实时卫星 cleanly
    * zero pageerror / console error / external network request on both servers
    * real measured FPS (overview / 12x relief / 14x human / 30x snow)
    * SwiftShader: renderer is SwiftShader, canvas not black, no errors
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
VIEW_RELIEF = (-16.0, 36.0)   # rugged snow / rock valley for before/after relief
VIEW_STYLE = (40.0, -5.0)     # coast + 200m lowland + 4,100m snow peak for the three realtime styles
VIEW_HUMAN = (53.4, 47.0)     # lowland valley: farmland + towns + dirt roads
VIEW_SNOW = (-15.75, 50.4)    # 4,000m+ snow ridge: must stay 100% natural
MAP_UI_IDS = ["legend", "modePill", "plotLabel", "hoverTip", "layerPill", "zoomControls", "progressOverlay"]
DEFAULTS = {
    "sunAzimuth": 315.0, "sunElev": 20.0, "relief": 1.4, "tileDensity": 1.0,
    "shadowStrength": 1.0, "macroContrast": 1.0, "humanOverlay": 0.0, "styleMode": 0.0,
}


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
    prefix = base_url.rstrip("/")

    def on_request(req):
        url = req.url or ""
        if url.startswith(prefix) or url.startswith("data:") or url.startswith("blob:"):
            return
        bag["external_requests"].append(url)

    page.on("request", on_request)
    page.on("pageerror", lambda e: bag["pageerrors"].append(str(e)))
    page.on("console", lambda m: bag["console_errors"].append(m.text) if m.type == "error" else None)
    page.on("requestfailed", lambda req: bag["failed_requests"].append({"url": req.url, "err": req.failure}))


def _assert_clean_bag(bag, label):
    if bag["external_requests"] or bag["pageerrors"] or bag["console_errors"]:
        raise RuntimeError("%s validation failed: %r" % (label, bag))


def _canvas_image(page):
    data = page.evaluate("() => document.getElementById('glTerrain').toDataURL('image/png')")
    raw = base64.b64decode(data.split(",", 1)[1])
    return Image.open(BytesIO(raw)).convert("RGB")


def _img_stats(im):
    rgb = im.convert("RGB")
    px = rgb.tobytes()
    n = len(px)
    step = max(3, (n // 3 // 60000) * 3)
    vals = px[::step]
    mean = sum(vals) / max(1, len(vals))
    var = sum((v - mean) ** 2 for v in vals) / max(1, len(vals))
    return {"w": rgb.width, "h": rgb.height, "mean": round(mean, 2), "std": round(var ** 0.5, 2)}


def _img_diff_stats(a, b):
    a2 = a.convert("RGB").resize((160, 100), Image.BILINEAR).tobytes()
    b2 = b.convert("RGB").resize((160, 100), Image.BILINEAR).tobytes()
    if len(a2) != len(b2):
        raise RuntimeError("image size mismatch for diff")
    mean = sum(abs(x - y) for x, y in zip(a2, b2)) / float(len(a2))
    ra = a.convert("RGB").tobytes()[::3]
    rb = b.convert("RGB").tobytes()[::3]
    n = max(1, len(ra))
    changed = sum(1 for i in range(n) if abs(ra[i] - rb[i]) > 6)
    return {"mean": round(mean, 4), "changed_frac": round(changed / float(n), 4)}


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


def _open_webgl_page(p, edge, base_url, viewport, extra_args=None):
    args = [
        "--ignore-gpu-blocklist",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
    ]
    if extra_args:
        args.extend(extra_args)
    browser = p.chromium.launch(executable_path=edge, headless=True, args=args)
    ctx = browser.new_context(viewport=viewport, device_scale_factor=1)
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


def _hide_map_ui(page):
    page.evaluate(
        "(ids) => { for (const id of ids) { const el = document.getElementById(id); if (el) el.style.display = 'none'; } }",
        MAP_UI_IDS)


def _show_map_ui(page):
    page.evaluate(
        "(ids) => { for (const id of ids) { const el = document.getElementById(id); if (el) el.style.display = ''; } }",
        MAP_UI_IDS)


def _rivers_off(page):
    page.evaluate("""() => {
        const r = document.getElementById('showRivers');
        if (r && r.checked) { r.checked = false; r.dispatchEvent(new Event('change')); }
    }""")


def _zoom(page, zoom, lon, lat):
    page.evaluate("([z, lo, la]) => window.__geoDebug.zoomTo(z, lo, la)", [zoom, lon, lat])


def _set_params(page, params):
    return page.evaluate("(p) => window.__geoDebug.setWebglParams(p)", params)


def _crop_map(full_png, box, out_path):
    im = Image.open(full_png).convert("RGB")
    x0 = max(0, int(round(box["x"])))
    y0 = max(0, int(round(box["y"])))
    x1 = min(im.width, int(round(box["x"] + box["width"])))
    y1 = min(im.height, int(round(box["y"] + box["height"])))
    if x1 - x0 < 100 or y1 - y0 < 100:
        raise RuntimeError("bad mapPanel crop box: %r" % (box,))
    crop = im.crop((x0, y0, x1, y1))
    crop.save(out_path)
    return out_path


def _check_defaults_and_ui(page, info):
    wg = info["webgl"]
    params = page.evaluate("() => window.__geoDebug.getWebglParams()")
    for key, want in DEFAULTS.items():
        got = float(params.get(key))
        if abs(got - want) > 1e-6:
            raise RuntimeError("default param %s expected %r, got %r (params=%r)" % (key, want, got, params))
    if wg.get("materials") != 7 or not wg.get("materials_ok"):
        raise RuntimeError("expected 7 materials, got %r ok=%r" % (wg.get("materials"), wg.get("materials_ok")))
    if not wg.get("has_climate"):
        raise RuntimeError("terra_nova has no climate output; run /api/climate/recompute first")
    hs = wg.get("human_stats") or {}
    if hs.get("seed") != 0:
        raise RuntimeError("expected human_stats.seed 0, got %r" % (hs.get("seed"),))

    ui = page.evaluate("""() => {
        const q = (id) => document.getElementById(id);
        const f = (id) => { const e = q(id); return e ? {
            value: e.value, min: e.min, max: e.max, step: e.step,
            type: e.type, checked: e.checked, text: (e.textContent || '').trim()
        } : null; };
        const rectOf = (e) => {
            const r = e.getBoundingClientRect();
            const cs = getComputedStyle(e);
            return {
                text: (e.textContent || '').trim(), x: Math.round(r.x), y: Math.round(r.y),
                w: Math.round(r.width), h: Math.round(r.height),
                visible: cs.display !== 'none' && cs.visibility !== 'hidden' &&
                    parseFloat(cs.opacity || '1') > 0 && r.width > 8 && r.height > 8,
                inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight
            };
        };
        const layers = {};
        document.querySelectorAll('#layerButtons button').forEach((b) => {
            layers[b.getAttribute('data-layer')] = rectOf(b);
        });
        const pill = {};
        document.querySelectorAll('#layerPill button[data-layer]').forEach((b) => {
            pill[b.getAttribute('data-layer')] = rectOf(b);
        });
        const styles = [];
        document.querySelectorAll('#webglStyleButtons button').forEach((b) => {
            const o = rectOf(b);
            o.style = b.getAttribute('data-style');
            o.active = b.classList.contains('active');
            styles.push(o);
        });
        return {
            sunAzimuth: f('sunAzimuth'), sunElev: f('sunElev'),
            shadowStrength: f('shadowStrength'), macroContrast: f('macroContrast'),
            showHuman: f('showHuman'), btnHumanGenerate: f('btnHumanGenerate'),
            layers: layers, pill: pill, styles: styles,
            styleModeVal: (q('styleModeVal') || {}).textContent || '',
            labels: { az: f('sunAzimuthVal'), el: f('sunElevVal'),
                      shadow: f('shadowStrengthVal'), macro: f('macroContrastVal') }
        };
    }""")
    for key in ("sunAzimuth", "sunElev", "shadowStrength", "macroContrast", "showHuman", "btnHumanGenerate"):
        if not ui.get(key):
            raise RuntimeError("missing UI control: %s" % key)
    if abs(float(ui["sunAzimuth"]["value"]) - 315) > 1e-6:
        raise RuntimeError("sunAzimuth slider default != 315: %r" % (ui["sunAzimuth"],))
    if ui["sunAzimuth"]["min"] != "0" or ui["sunAzimuth"]["max"] != "360":
        raise RuntimeError("sunAzimuth range wrong: %r" % (ui["sunAzimuth"],))
    if abs(float(ui["sunElev"]["value"]) - 20) > 1e-6 or ui["sunElev"]["min"] != "8" or ui["sunElev"]["max"] != "75":
        raise RuntimeError("sunElev slider wrong: %r" % (ui["sunElev"],))
    sh = ui["shadowStrength"]
    if abs(float(sh["min"]) - 0.0) > 1e-6 or abs(float(sh["max"]) - 1.5) > 1e-6 or abs(float(sh["value"]) - 1.0) > 1e-6:
        raise RuntimeError("shadowStrength slider wrong: %r" % (sh,))
    mc = ui["macroContrast"]
    if abs(float(mc["min"]) - 0.4) > 1e-6 or abs(float(mc["max"]) - 2.0) > 1e-6 or abs(float(mc["value"]) - 1.0) > 1e-6:
        raise RuntimeError("macroContrast slider wrong: %r" % (mc,))
    if ui["showHuman"]["checked"]:
        raise RuntimeError("human overlay must default OFF")
    if not (ui["labels"]["shadow"]["text"] or "").endswith("×"):
        raise RuntimeError("shadowStrength label missing: %r" % (ui["labels"],))
    if not (ui["labels"]["macro"]["text"] or "").endswith("×"):
        raise RuntimeError("macroContrast label missing: %r" % (ui["labels"],))
    # [分层设色] and [白模雕山] layer buttons must be clearly labelled and visible in both switch bars
    for key, want in (("terrain", "分层设色"), ("clay", "白模雕山")):
        lb = (ui.get("layers") or {}).get(key)
        if not lb or lb.get("text") != want:
            raise RuntimeError("layer button %s label wrong: %r" % (key, lb))
        if not (lb.get("visible") and lb.get("inView")):
            raise RuntimeError("layer button %s is not clearly visible: %r" % (key, lb))
        pb = (ui.get("pill") or {}).get(key)
        if not pb or pb.get("text") != want:
            raise RuntimeError("layer pill button %s label wrong: %r" % (key, pb))
        if not (pb.get("visible") and pb.get("inView")):
            raise RuntimeError("layer pill button %s is not clearly visible: %r" % (key, pb))
    styles = ui.get("styles") or []
    want_styles = ["实时卫星", "实时分层设色", "实时白模"]
    if len(styles) != 3:
        raise RuntimeError("expected 3 WebGL style buttons, got %r" % (styles,))
    for i, (sb, want) in enumerate(zip(styles, want_styles)):
        if sb.get("text") != want or sb.get("style") != str(i):
            raise RuntimeError("style button %d wrong: %r" % (i, sb))
        if not (sb.get("visible") and sb.get("inView")):
            raise RuntimeError("style button %d is not clearly visible: %r" % (i, sb))
        if bool(sb.get("active")) != (i == 0):
            raise RuntimeError("style button default active state wrong: %r" % (styles,))
    if (ui.get("styleModeVal") or "").strip() != "实时卫星":
        raise RuntimeError("styleModeVal default label wrong: %r" % (ui.get("styleModeVal"),))
    if int(float(params.get("styleMode", -1))) != 0 or int(wg.get("style_mode", -1)) != 0:
        raise RuntimeError("default styleMode must be 0 (satellite): params=%r info=%r" % (
            params.get("styleMode"), wg.get("style_mode")))
    return {"params": params, "ui": ui}


def _slider_interaction(page):
    page.evaluate("""() => {
        const s = document.getElementById('shadowStrength');
        s.value = '0.6'; s.dispatchEvent(new Event('input', { bubbles: true }));
        const m = document.getElementById('macroContrast');
        m.value = '1.5'; m.dispatchEvent(new Event('input', { bubbles: true }));
    }""")
    time.sleep(0.25)
    p = page.evaluate("() => window.__geoDebug.getWebglParams()")
    labels = page.evaluate("""() => ({
        shadow: document.getElementById('shadowStrengthVal').textContent.trim(),
        macro: document.getElementById('macroContrastVal').textContent.trim()
    })""")
    if abs(float(p["shadowStrength"]) - 0.6) > 1e-6 or labels["shadow"] != "0.60×":
        raise RuntimeError("shadowStrength slider did not drive params/label: %r %r" % (p, labels))
    if abs(float(p["macroContrast"]) - 1.5) > 1e-6 or labels["macro"] != "1.50×":
        raise RuntimeError("macroContrast slider did not drive params/label: %r %r" % (p, labels))
    # reset through the same real input event path
    page.evaluate("""() => {
        const s = document.getElementById('shadowStrength');
        s.value = '1'; s.dispatchEvent(new Event('input', { bubbles: true }));
        const m = document.getElementById('macroContrast');
        m.value = '1'; m.dispatchEvent(new Event('input', { bubbles: true }));
    }""")
    time.sleep(0.25)
    p2 = page.evaluate("() => window.__geoDebug.getWebglParams()")
    if abs(float(p2["shadowStrength"]) - 1.0) > 1e-6 or abs(float(p2["macroContrast"]) - 1.0) > 1e-6:
        raise RuntimeError("slider reset failed: %r" % (p2,))
    return {"shadow": p["shadowStrength"], "macro": p["macroContrast"], "labels": labels}


def _human_generate_roundtrip(page):
    prev = page.evaluate("() => { const h = window.__geoDebug.getHuman(); return h.stats ? h.stats.seed : null; }")
    btn = page.locator("#btnHumanGenerate")
    btn.scroll_into_view_if_needed()
    btn.click()
    page.wait_for_function(
        "(prev) => { const h = window.__geoDebug.getHuman(); return h && h.show === true && h.stats && h.stats.seed !== prev; }",
        arg=prev, timeout=120000)
    new_seed = page.evaluate("() => window.__geoDebug.getHuman().stats.seed")
    page.wait_for_function(
        "(s) => { const g = window.__geoDebug.getWebgl(); return g && g.ready && g.human_stats && g.human_stats.seed === s; }",
        arg=new_seed, timeout=120000)
    gen_stats = page.evaluate("() => window.__geoDebug.getHuman().stats")
    for k in ("high_altitude_farm_pixels", "high_altitude_town_pixels", "high_altitude_human_pixels", "steep_human_pixels"):
        if int(gen_stats.get(k, -1)) != 0:
            raise RuntimeError("generated human layer spilled onto snow/cliff: %s=%r" % (k, gen_stats.get(k)))
    if float(gen_stats.get("farm_fraction_of_land", 0)) <= 0.0 or int(gen_stats.get("towns", 0)) < 1:
        raise RuntimeError("generated human layer empty: %r" % (gen_stats,))
    status = page.evaluate("() => document.getElementById('humanStatus').textContent.trim()")
    if "人文叠加已开启" not in status or "高海拔误铺 0 像素" not in status:
        raise RuntimeError("human status text missing expected stats: %r" % (status,))

    # restore the deterministic seed 0 used by the deliverable screenshots
    page.evaluate("async () => await window.__geoDebug.generateHuman(0)")
    page.wait_for_function(
        "() => { const g = window.__geoDebug.getWebgl(); const h = window.__geoDebug.getHuman();"
        " return g && g.ready && g.human_stats && g.human_stats.seed === 0 && h.stats && h.stats.seed === 0; }",
        timeout=120000)
    restored = page.evaluate("() => ({ stats: window.__geoDebug.getHuman().stats, status: document.getElementById('humanStatus').textContent.trim() })")
    rs = restored["stats"]
    for k in ("high_altitude_farm_pixels", "high_altitude_town_pixels", "high_altitude_human_pixels", "steep_human_pixels"):
        if int(rs.get(k, -1)) != 0:
            raise RuntimeError("seed-0 human layer spilled onto snow/cliff: %s=%r" % (k, rs.get(k)))
    if "耕地占陆地" not in restored["status"]:
        raise RuntimeError("restored human status missing stats: %r" % (restored["status"],))
    return {"generated_seed": new_seed, "generated_stats": gen_stats, "seed0_stats": rs,
            "seed0_status": restored["status"]}


def _style_modes_check(page, tmp_dir, map_box):
    """Switch real-time styles (satellite / hypsometric / clay) through real UI clicks
    and verify each style renders non-blank, differs clearly, keeps the 16-step long
    shadow active, updates the legend/label and restores satellite cleanly."""
    _set_params(page, DEFAULTS)
    _zoom(page, 12, VIEW_STYLE[0], VIEW_STYLE[1])
    time.sleep(1.0)
    sat_canvas = _canvas_image(page)
    sat_stats = _img_stats(sat_canvas)
    if sat_stats["mean"] < 4.0 or sat_stats["std"] < 6.0:
        raise RuntimeError("satellite canvas blank before style test: %r" % (sat_stats,))
    sat_title = page.evaluate("() => (document.getElementById('legendTitle') || {}).textContent || ''")
    _hide_map_ui(page)
    time.sleep(0.7)
    full_s = tmp_dir / "sat_full_tmp.png"
    page.screenshot(path=str(full_s))
    sat_map = _crop_map(full_s, map_box, tmp_dir / "sat_map_tmp.png")
    _show_map_ui(page)
    time.sleep(0.4)
    out = {"satellite": {
        "stats": sat_stats,
        "legend_title": sat_title,
        "sat_map": sat_map,
    }}

    # ---- realtime hypsometric (实时分层设色) ----
    page.locator('#webglStyleButtons button[data-style="1"]').click()
    page.wait_for_function(
        "() => { const g = window.__geoDebug.getWebgl(); const p = window.__geoDebug.getWebglParams();"
        " return g && g.ready && g.style_mode === 1 && Number(p.styleMode) === 1; }", timeout=30000)
    time.sleep(0.8)
    hyp = _canvas_image(page)
    hyp_stats = _img_stats(hyp)
    if hyp_stats["mean"] < 4.0 or hyp_stats["std"] < 6.0:
        raise RuntimeError("hypsometric canvas blank: %r" % (hyp_stats,))
    d_sat_hyp = _img_diff_stats(hyp, sat_canvas)
    if d_sat_hyp["mean"] < 3.0:
        raise RuntimeError("hypsometric style barely differs from satellite: %r" % (d_sat_hyp,))
    title_hyp = page.evaluate("() => (document.getElementById('legendTitle') || {}).textContent || ''")
    if "实时分层设色" not in title_hyp:
        raise RuntimeError("hypsometric legend title missing: %r" % (title_hyp,))
    if page.evaluate("() => document.getElementById('styleModeVal').textContent.trim()") != "实时分层设色":
        raise RuntimeError("styleModeVal not updated for hypsometric")
    active = page.evaluate("() => Array.from(document.querySelectorAll('#webglStyleButtons button.active')).map(b => b.getAttribute('data-style'))")
    if active != ["1"]:
        raise RuntimeError("style button active state wrong (hypsometric): %r" % (active,))
    _set_params(page, {"shadowStrength": 0.0})
    time.sleep(0.6)
    hyp_sh = _img_diff_stats(hyp, _canvas_image(page))
    _set_params(page, {"shadowStrength": 1.0})
    time.sleep(0.6)
    if hyp_sh["mean"] < 0.1 or hyp_sh["changed_frac"] < 0.003:
        raise RuntimeError("long shadow not effectful in hypsometric style: %r" % (hyp_sh,))
    fps_hyp = _measure_fps(page, 800)
    if fps_hyp < 24.0:
        raise RuntimeError("hypsometric FPS too low: %.1f" % (fps_hyp,))
    _hide_map_ui(page)
    time.sleep(0.7)
    full_h = tmp_dir / "hyp_full_tmp.png"
    page.screenshot(path=str(full_h))
    hyp_map = _crop_map(full_h, map_box, tmp_dir / "hyp_map_tmp.png")
    _show_map_ui(page)
    time.sleep(0.4)

    # ---- realtime clay sculpt (实时白模) ----
    page.locator('#webglStyleButtons button[data-style="2"]').click()
    page.wait_for_function(
        "() => { const g = window.__geoDebug.getWebgl(); const p = window.__geoDebug.getWebglParams();"
        " return g && g.ready && g.style_mode === 2 && Number(p.styleMode) === 2; }", timeout=30000)
    time.sleep(0.8)
    clay = _canvas_image(page)
    clay_stats = _img_stats(clay)
    if clay_stats["mean"] < 4.0 or clay_stats["std"] < 6.0:
        raise RuntimeError("clay canvas blank: %r" % (clay_stats,))
    d_sat_clay = _img_diff_stats(clay, sat_canvas)
    d_hyp_clay = _img_diff_stats(clay, hyp)
    if d_sat_clay["mean"] < 3.0 or d_hyp_clay["mean"] < 3.0:
        raise RuntimeError("clay style barely differs: sat=%r hyp=%r" % (d_sat_clay, d_hyp_clay))
    title_clay = page.evaluate("() => (document.getElementById('legendTitle') || {}).textContent || ''")
    if "实时白模雕山" not in title_clay:
        raise RuntimeError("clay legend title missing: %r" % (title_clay,))
    if page.evaluate("() => document.getElementById('styleModeVal').textContent.trim()") != "实时白模":
        raise RuntimeError("styleModeVal not updated for clay")
    active = page.evaluate("() => Array.from(document.querySelectorAll('#webglStyleButtons button.active')).map(b => b.getAttribute('data-style'))")
    if active != ["2"]:
        raise RuntimeError("style button active state wrong (clay): %r" % (active,))
    _set_params(page, {"shadowStrength": 0.0})
    time.sleep(0.6)
    clay_sh = _img_diff_stats(clay, _canvas_image(page))
    _set_params(page, {"shadowStrength": 1.0})
    time.sleep(0.6)
    if clay_sh["mean"] < 0.1 or clay_sh["changed_frac"] < 0.003:
        raise RuntimeError("long shadow not effectful in clay style: %r" % (clay_sh,))
    fps_clay = _measure_fps(page, 800)
    if fps_clay < 24.0:
        raise RuntimeError("clay FPS too low: %.1f" % (fps_clay,))
    _hide_map_ui(page)
    time.sleep(0.7)
    full_c = tmp_dir / "clay_full_tmp.png"
    page.screenshot(path=str(full_c))
    clay_map = _crop_map(full_c, map_box, tmp_dir / "clay_map_tmp.png")
    _show_map_ui(page)
    time.sleep(0.4)

    # ---- back to realtime satellite ----
    page.locator('#webglStyleButtons button[data-style="0"]').click()
    page.wait_for_function(
        "() => { const g = window.__geoDebug.getWebgl(); const p = window.__geoDebug.getWebglParams();"
        " return g && g.ready && g.style_mode === 0 && Number(p.styleMode) === 0; }", timeout=30000)
    time.sleep(0.8)
    sat_back = _img_diff_stats(_canvas_image(page), sat_canvas)
    if sat_back["mean"] > 0.5:
        raise RuntimeError("satellite style did not restore cleanly: %r" % (sat_back,))
    if page.evaluate("() => document.getElementById('styleModeVal').textContent.trim()") != "实时卫星":
        raise RuntimeError("styleModeVal not restored to satellite")
    active = page.evaluate("() => Array.from(document.querySelectorAll('#webglStyleButtons button.active')).map(b => b.getAttribute('data-style'))")
    if active != ["0"]:
        raise RuntimeError("style button active state wrong after restore: %r" % (active,))

    out.update({
        "hypsometric": {
            "stats": hyp_stats, "diff_vs_satellite": d_sat_hyp, "shadow_diff": hyp_sh,
            "fps": fps_hyp, "legend_title": title_hyp, "map": hyp_map,
        },
        "clay": {
            "stats": clay_stats, "diff_vs_satellite": d_sat_clay, "diff_vs_hypsometric": d_hyp_clay,
            "shadow_diff": clay_sh, "fps": fps_clay, "legend_title": title_clay, "map": clay_map,
        },
        "restore_satellite_diff": sat_back,
    })
    return out


def _capture_hardware(p, edge, base_url, tmp_dir):
    viewport = {"width": 1600, "height": 1000}
    browser, page, bag, info = _open_webgl_page(
        p, edge, base_url, viewport,
        extra_args=["--use-angle=d3d11", "--enable-gpu-rasterization"])
    try:
        st = info["state"]
        if st.get("name") != "terra_nova":
            raise RuntimeError("expected project terra_nova, got %r" % st.get("name"))
        checks = _check_defaults_and_ui(page, info)
        results = {
            "hardware": {
                "renderer": info["webgl"].get("renderer"),
                "texture": [info["webgl"].get("texture_width"), info["webgl"].get("texture_height")],
                "height_step_m": info["webgl"].get("height_step_m"),
                "max_roundtrip_error_m": info["webgl"].get("max_roundtrip_error_m"),
                "materials": info["webgl"].get("materials"),
                "materials_ok": info["webgl"].get("materials_ok"),
                "has_climate": info["webgl"].get("has_climate"),
                "human_stats_seed0": info["webgl"].get("human_stats"),
            },
            "ui": checks["ui"],
        }
        time.sleep(0.8)
        results["fps_overview"] = _measure_fps(page, 800)
        results["overview_canvas"] = _img_stats(_canvas_image(page))
        results["sliders"] = _slider_interaction(page)

        # real button click: regenerate human layer, verify zero spill, restore seed 0
        results["human_roundtrip"] = _human_generate_roundtrip(page)
        time.sleep(0.5)

        # ---- 12x relief view: shadow on vs off + after map capture ----
        _zoom(page, 12, VIEW_RELIEF[0], VIEW_RELIEF[1])
        _set_params(page, DEFAULTS)
        time.sleep(0.9)
        im_shadow_on = _canvas_image(page)
        _set_params(page, {"shadowStrength": 0.0})
        time.sleep(0.7)
        im_shadow_off = _canvas_image(page)
        shadow_diff = _img_diff_stats(im_shadow_on, im_shadow_off)
        if shadow_diff["mean"] < 0.15 or shadow_diff["changed_frac"] < 0.005:
            raise RuntimeError("long shadow had no measurable visual effect (diff=%r)" % (shadow_diff,))
        _set_params(page, {"shadowStrength": 1.0})
        time.sleep(0.7)
        results["shadow_diff"] = shadow_diff
        results["shadow_on_stats"] = _img_stats(im_shadow_on)
        results["shadow_off_stats"] = _img_stats(im_shadow_off)

        _rivers_off(page)
        _hide_map_ui(page)
        time.sleep(0.9)
        results["fps_relief_12x"] = _measure_fps(page, 800)
        map_box = page.locator("#mapPanel").bounding_box()
        after_full = tmp_dir / "after_full_tmp.png"
        page.screenshot(path=str(after_full))
        after_map = _crop_map(after_full, map_box, tmp_dir / "after_map_tmp.png")
        results["after_map_stats"] = _img_stats(Image.open(after_map))
        _show_map_ui(page)
        time.sleep(0.4)

        # ---- realtime styles: satellite / hypsometric / clay on the same 12x view ----
        styles = _style_modes_check(page, tmp_dir, map_box)
        results["styles"] = styles
        results["fps_hypsometric_12x"] = styles["hypsometric"]["fps"]
        results["fps_clay_12x"] = styles["clay"]["fps"]

        # ---- 14x human lowland valley: off vs on diff, status, main screenshot ----
        _zoom(page, 14, VIEW_HUMAN[0], VIEW_HUMAN[1])
        time.sleep(0.9)
        im_h_off = _canvas_image(page)
        cb = page.locator("#showHuman")
        cb.scroll_into_view_if_needed()
        cb.check()
        page.wait_for_function(
            "() => { const h = window.__geoDebug.getHuman(); return h.show === true && h.stats; }",
            timeout=60000)
        time.sleep(1.0)
        im_h_on = _canvas_image(page)
        human_diff = _img_diff_stats(im_h_on, im_h_off)
        if human_diff["mean"] < 1.0:
            raise RuntimeError("human overlay had no measurable effect in lowland valley (diff=%r)" % (human_diff,))
        status = page.evaluate("() => document.getElementById('humanStatus').textContent.trim()")
        if "人文叠加已开启" not in status or "高海拔误铺 0 像素" not in status:
            raise RuntimeError("human status text wrong: %r" % (status,))
        human_info = page.evaluate("() => window.__geoDebug.getWebgl()")
        hstats = human_info.get("human_stats") or {}
        if int(hstats.get("high_altitude_human_pixels", -1)) != 0 or int(hstats.get("steep_human_pixels", -1)) != 0:
            raise RuntimeError("human_stats show high/steep spill: %r" % (hstats,))
        results["human"] = {
            "overlay_diff": human_diff,
            "off_stats": _img_stats(im_h_off),
            "on_stats": _img_stats(im_h_on),
            "status": status,
            "stats": hstats,
        }
        results["fps_human_14x"] = _measure_fps(page, 800)
        # let any toast expire so the deliverable screenshot is clean
        page.wait_for_function(
            "() => { const t = document.getElementById('toast'); return !t || !t.classList.contains('show'); }",
            timeout=15000)
        # make sure sidebar auto-scroll from the clicks did not shift the deliverable layout
        page.evaluate("() => { document.querySelectorAll('*').forEach((e) => { if (e.scrollTop) e.scrollTop = 0; }); }")
        time.sleep(0.3)
        human_full = tmp_dir / "human_full_tmp.png"
        page.screenshot(path=str(human_full))
        results["human_full"] = human_full
        results["human_full_stats"] = _img_stats(Image.open(human_full))

        # ---- 30x snow ridge: human overlay must change ~0 pixels ----
        _hide_map_ui(page)
        _zoom(page, 30, VIEW_SNOW[0], VIEW_SNOW[1])
        time.sleep(0.9)
        im_snow_on = _canvas_image(page)
        page.evaluate("() => window.__geoDebug.setHumanOverlay(false)")
        time.sleep(0.7)
        im_snow_off = _canvas_image(page)
        snow_diff = _img_diff_stats(im_snow_on, im_snow_off)
        if snow_diff["mean"] > 0.05 or snow_diff["changed_frac"] > 0.0005:
            raise RuntimeError("human overlay changed the 30x snow view (diff=%r) -> spill!" % (snow_diff,))
        page.evaluate("() => window.__geoDebug.setHumanOverlay(true)")
        time.sleep(0.7)
        results["human"]["snow_diff"] = snow_diff
        results["fps_snow_30x"] = _measure_fps(page, 800)
        snow_full = tmp_dir / "snow_full_tmp.png"
        page.screenshot(path=str(snow_full))
        snow_map = _crop_map(snow_full, map_box, tmp_dir / "snow_map_tmp.png")
        results["snow_map"] = snow_map
        results["snow_map_stats"] = _img_stats(Image.open(snow_map))
        _show_map_ui(page)

        for key in ("overview_canvas", "after_map_stats", "human_full_stats", "snow_map_stats"):
            cs = results[key]
            if cs["mean"] < 4.0 or cs["std"] < 6.0:
                raise RuntimeError("canvas looks blank (%s): %r" % (key, cs))
        for key in ("fps_overview", "fps_relief_12x", "fps_hypsometric_12x", "fps_clay_12x",
                    "fps_human_14x", "fps_snow_30x"):
            if results[key] < 24.0:
                raise RuntimeError("hardware FPS too low (%s = %.1f)" % (key, results[key]))
        _assert_clean_bag(bag, "hardware")
        results["external_requests"] = list(bag["external_requests"])
        results["pageerrors"] = list(bag["pageerrors"])
        results["console_errors"] = list(bag["console_errors"])
        results["failed_requests"] = list(bag["failed_requests"])
        results["map_box"] = map_box
        results["after_map"] = after_map
        return results
    finally:
        browser.close()


def _capture_old_relief(p, edge, old_base_url, tmp_dir):
    viewport = {"width": 1600, "height": 1000}
    browser, page, bag, info = _open_webgl_page(
        p, edge, old_base_url, viewport,
        extra_args=["--use-angle=d3d11", "--enable-gpu-rasterization"])
    try:
        page.evaluate("(p) => window.__geoDebug.setWebglParams(p)",
                      {"sunAzimuth": 205, "sunElev": 38, "relief": 1.4, "tileDensity": 1.0})
        _rivers_off(page)
        _zoom(page, 12, VIEW_RELIEF[0], VIEW_RELIEF[1])
        _hide_map_ui(page)
        time.sleep(1.0)
        fps = _measure_fps(page, 800)
        box = page.locator("#mapPanel").bounding_box()
        full = tmp_dir / "before_full_tmp.png"
        page.screenshot(path=str(full))
        before_map = _crop_map(full, box, tmp_dir / "before_map_tmp.png")
        _assert_clean_bag(bag, "old-server")
        params = page.evaluate("() => window.__geoDebug.getWebglParams()")
        return {
            "fps": fps, "box": box, "map": before_map,
            "stats": _img_stats(Image.open(before_map)),
            "renderer": info["webgl"].get("renderer"),
            "params": params,
        }
    finally:
        browser.close()


def _short_renderer(name):
    s = str(name or "GPU")
    if "NVIDIA GeForce" in s:
        tail = s.split("NVIDIA GeForce", 1)[1].split("(", 1)[0].strip()
        return ("NVIDIA GeForce " + tail).strip()
    if "AMD Radeon" in s:
        tail = s.split("AMD Radeon", 1)[1].split("(", 1)[0].strip()
        return ("AMD Radeon " + tail).strip()
    return s[:64]


def _fit_side_by_side(im, width):
    height = int(round(im.height * width / float(im.width)))
    return im.resize((width, height), Image.LANCZOS)


def _compose_relief(before_map, after_map, out_path, before_meta, after_meta, hw):
    left = _fit_side_by_side(Image.open(before_map).convert("RGB"), 760)
    right = _fit_side_by_side(Image.open(after_map).convert("RGB"), 760)
    after_fps = float(after_meta.get("fps_relief_12x", after_meta.get("fps", 0.0)))
    gap = 16
    header = 92
    footer = 60
    w = left.width * 2 + gap
    h = left.height + header + footer
    canvas = Image.new("RGB", (w, h), (10, 16, 24))
    canvas.paste(left, (0, header))
    canvas.paste(right, (left.width + gap, header))
    d = ImageDraw.Draw(canvas)
    f_title = _font(25)
    f_sub = _font(17)
    f_foot = _font(18)

    def label(x, title, sub, accent):
        d.text((x + 14, 14), title, fill=accent, font=f_title)
        d.text((x + 14, 54), sub, fill=(168, 196, 218), font=f_sub)
        d.rectangle([x + 10, header - 4, x + 10 + 6, header + left.height], fill=accent)

    label(0, "修复前 · 205° / 38° · 无长投影",
          "旧默认光照 · 起伏 1.40× · 实测 %.1f FPS" % before_meta["fps"], (236, 178, 138))
    label(left.width + gap, "修复后 · 315° / 20° · 16 步长投影 + 谷底微雾 + 宏微分离",
          "长投影 1.00× · 宏观对比 1.00× · 实测 %.1f FPS" % after_fps, (255, 232, 170))
    renderer = _short_renderer(
        (hw.get("hardware") or {}).get("renderer") or hw.get("renderer") or before_meta.get("renderer"))
    foot = ("同机位 (-16.0°, 36.0°) @ 12× · 河网隐藏 · 长投影开关差分均值 %.2f · "
            "零 pageerror / 零 console error / 零外网请求 · %s" % (
                (hw.get("shadow_diff") or {}).get("mean", 0.0), renderer))
    d.text((16, header + left.height + 18), foot, fill=(188, 202, 214), font=f_foot)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path)
    return {"file": out_path.name, "bytes": out_path.stat().st_size,
            "before_fps": before_meta["fps"], "after_fps": after_fps,
            "before_stats": before_meta["stats"],
            "after_stats": after_meta.get("after_map_stats") or _img_stats(Image.open(after_map))}


def _compose_human(human_full, snow_map, out_path, hw):
    base = Image.open(human_full).convert("RGB")
    stats = hw["human"]["stats"]
    snow = Image.open(snow_map).convert("RGB")
    inset_w = 300
    snow = snow.resize((inset_w, inset_w), Image.LANCZOS)
    title_h = 32
    foot_h = 28
    card_w = inset_w
    card_h = title_h + inset_w + foot_h
    box = hw.get("map_box")
    if box:
        # top-left of the map panel: empty forest area, clear of town labels / legend / bottom layer pill
        x = int(round(box["x"])) + 20
        y = int(round(box["y"])) + 56
    else:
        x = base.width - card_w - 32
        y = base.height - card_h - 26
    d = ImageDraw.Draw(base)
    # drop shadow then border
    d.rectangle([x - 3, y - 3, x + card_w + 3, y + card_h + 3], fill=(6, 10, 16))
    d.rectangle([x, y, x + card_w, y + title_h], fill=(12, 20, 30))
    d.rectangle([x, y + title_h + inset_w, x + card_w, y + card_h], fill=(12, 20, 30))
    base.paste(snow, (x, y + title_h))
    f_t = _font(15)
    f_f = _font(13)
    d.text((x + 10, y + 7), "30× 雪山/峭壁 · 人文叠加开启", fill=(255, 232, 170), font=f_t)
    bad_high = int(stats.get("high_altitude_human_pixels", 0))
    bad_steep = int(stats.get("steep_human_pixels", 0))
    d.text((x + 10, y + title_h + inset_w + 6),
           "高海拔误铺 %d 像素 · 陡坡误铺 %d 像素" % (bad_high, bad_steep),
           fill=(168, 226, 190), font=f_f)
    d.rectangle([x - 2, y - 2, x + card_w + 2, y + card_h + 2], outline=(236, 190, 110), width=2)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    base.save(out_path)
    return {"file": out_path.name, "bytes": out_path.stat().st_size,
            "inset_box": [x, y, x + card_w, y + card_h],
            "high_altitude_human_pixels": bad_high, "steep_human_pixels": bad_steep}


def _compose_styles(styles, out_path):
    sat_fps = float(styles.get("sat_fps", 0.0))
    hw = styles.get("hardware") or {}
    panels = [
        ("实时卫星（Hex-Tiling 微材质）", "315°/20° · 长投影 1.00× · 实测 %.1f FPS" % sat_fps,
         (255, 232, 170), styles["satellite"]["sat_map"]),
        ("实时分层设色（16 位高程无阶梯）", "315°/20° · 长投影 1.00× · 实测 %.1f FPS" % styles["hypsometric"]["fps"],
         (190, 226, 250), styles["hypsometric"]["map"]),
        ("实时白模雕山（16 位高程 + 长投影）", "315°/20° · 长投影 1.00× · 实测 %.1f FPS" % styles["clay"]["fps"],
         (235, 220, 200), styles["clay"]["map"]),
    ]
    pw = 640
    gap = 14
    header = 92
    footer = 60
    canvas = Image.new("RGB", (pw * 3 + gap * 2, pw + header + footer), (10, 16, 24))
    d = ImageDraw.Draw(canvas)
    f_title = _font(21)
    f_sub = _font(16)
    f_foot = _font(17)
    for i, (title, sub, accent, path) in enumerate(panels):
        x = i * (pw + gap)
        im = _fit_side_by_side(Image.open(path).convert("RGB"), pw)
        canvas.paste(im, (x, header))
        d.rectangle([x + 8, header - 4, x + 14, header + pw], fill=accent)
        d.text((x + 16, 14), title, fill=accent, font=f_title)
        d.text((x + 16, 52), sub, fill=(168, 196, 218), font=f_sub)
    renderer = _short_renderer(hw.get("renderer"))
    foot = ("同机位 (%.1f°, %.1f°) @ 12× · 同一 shader 通过 uStyleMode 实时切换 · 16 步长投影 · "
            "长投影开关差分 分层 %.2f / 白模 %.2f · 零 pageerror / 零外网请求 · %s" % (
                VIEW_STYLE[0], VIEW_STYLE[1],
                styles["hypsometric"]["shadow_diff"]["mean"], styles["clay"]["shadow_diff"]["mean"], renderer))
    d.text((16, header + pw + 18), foot, fill=(188, 202, 214), font=f_foot)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path)
    return {"file": out_path.name, "bytes": out_path.stat().st_size,
            "fps_satellite": sat_fps, "fps_hypsometric": styles["hypsometric"]["fps"],
            "fps_clay": styles["clay"]["fps"],
            "shadow_diff_hypsometric": styles["hypsometric"]["shadow_diff"],
            "shadow_diff_clay": styles["clay"]["shadow_diff"]}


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
        stats = _img_stats(_canvas_image(page))
        if stats["mean"] < 4.0 or stats["std"] < 6.0:
            raise RuntimeError("SwiftShader render looks black: %r" % (stats,))
        shot_path = out_dir / "webgl2_v2_swiftshader_check.png"
        page.screenshot(path=str(shot_path))
        _assert_clean_bag(bag, "swiftshader")
        return {
            "renderer": renderer,
            "fps": wg.get("fps"),
            "canvas": stats,
            "screenshot": {"file": shot_path.name, "bytes": shot_path.stat().st_size},
            "human_stats": wg.get("human_stats"),
            "external_requests": list(bag["external_requests"]),
            "pageerrors": list(bag["pageerrors"]),
            "console_errors": list(bag["console_errors"]),
        }
    finally:
        browser.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--base-url", default="http://127.0.0.1:8765")
    ap.add_argument("--old-base-url", default="http://127.0.0.1:8766")
    ap.add_argument("--before-map", default="", help="optional saved before map crop (skips old server)")
    ap.add_argument("--out", default=str(ROOT / "screenshots"))
    ap.add_argument("--tmp", default="", help="temp dir for intermediate captures (default screenshots/_tmp_v2)")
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
    old_base = args.old_base_url.rstrip("/")
    if not args.before_map:
        try:
            old_health = _http_health(old_base)
        except Exception as exc:
            print("ERROR: old studio server not reachable at %s (%r). Start the pre-002 renderer on it "
                  "or pass --before-map." % (old_base, exc), file=sys.stderr)
            return 2
        if not old_health.get("ok"):
            print("ERROR: unhealthy old server: %r" % (old_health,), file=sys.stderr)
            return 2

    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        print("ERROR: Playwright is required to run this harness: %r" % (exc,), file=sys.stderr)
        return 2

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(args.tmp) if args.tmp else (out_dir / "_tmp_v2")
    tmp_dir.mkdir(parents=True, exist_ok=True)

    summary = {"base_url": base_url, "old_base_url": old_base, "out_dir": str(out_dir)}
    with sync_playwright() as p:
        hw = _capture_hardware(p, args.edge, base_url, tmp_dir)
        if args.before_map:
            before_map = Path(args.before_map)
            if not before_map.exists():
                raise RuntimeError("--before-map not found: %s" % before_map)
            before_meta = {"fps": 0.0, "box": hw["map_box"],
                           "stats": _img_stats(Image.open(before_map)), "params": {}}
        else:
            before_meta = _capture_old_relief(p, args.edge, old_base, tmp_dir)
            b1 = before_meta["box"]
            b2 = hw["map_box"]
            for k in ("x", "y", "width", "height"):
                if abs(float(b1[k]) - float(b2[k])) > 2.0:
                    raise RuntimeError("mapPanel box differs between old/new servers: %r vs %r" % (b1, b2))
            before_map = before_meta["map"]

        relief_path = out_dir / "webgl2_v2_before_after_relief.png"
        summary["relief_composite"] = _compose_relief(
            before_map, hw["after_map"], relief_path, before_meta, hw, hw)
        farmland_path = out_dir / "webgl2_v2_farmland_and_city.png"
        summary["farmland_composite"] = _compose_human(
            hw["human_full"], hw["snow_map"], farmland_path, hw)
        style_path = out_dir / "webgl2_v2_style_modes.png"
        styles_in = dict(hw["styles"])
        styles_in["sat_fps"] = hw["fps_relief_12x"]
        styles_in["hardware"] = hw["hardware"]
        summary["style_modes_composite"] = _compose_styles(styles_in, style_path)

        summary["hardware"] = hw["hardware"]
        summary["fps"] = {
            "overview": round(hw["fps_overview"], 1),
            "relief_12x": round(hw["fps_relief_12x"], 1),
            "hypsometric_12x": round(hw["fps_hypsometric_12x"], 1),
            "clay_12x": round(hw["fps_clay_12x"], 1),
            "human_14x": round(hw["fps_human_14x"], 1),
            "snow_30x": round(hw["fps_snow_30x"], 1),
        }
        summary["styles"] = {
            "satellite": {k: v for k, v in hw["styles"]["satellite"].items() if k != "sat_map"},
            "hypsometric": {k: v for k, v in hw["styles"]["hypsometric"].items() if k != "map"},
            "clay": {k: v for k, v in hw["styles"]["clay"].items() if k != "map"},
            "restore_satellite_diff": hw["styles"]["restore_satellite_diff"],
        }
        summary["shadow_diff"] = hw["shadow_diff"]
        summary["human"] = hw["human"]
        summary["human_roundtrip"] = hw["human_roundtrip"]
        summary["sliders"] = hw["sliders"]
        summary["network_external"] = hw["external_requests"]
        summary["pageerrors"] = hw["pageerrors"]
        summary["console_errors"] = hw["console_errors"]
        summary["failed_requests"] = hw["failed_requests"]
        if not args.before_map:
            summary["before"] = {"fps": before_meta["fps"], "params": before_meta["params"],
                                 "stats": before_meta["stats"], "renderer": before_meta["renderer"]}
        if not args.skip_sw:
            summary["swiftshader"] = _capture_swiftshader(p, args.edge, base_url, out_dir)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
