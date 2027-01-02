# -*- coding: utf-8 -*-
"""Real-browser end-to-end driver for GEO EDITOR STUDIO.

Invoked by tests/test_browser_e2e.py with a Python interpreter that has
Playwright installed (numpy / Pillow are NOT required here). It drives a real
Edge/Chromium browser against a freshly launched server and reports every
checkpoint as JSON.
"""
import argparse
import array
import json
import math
import os
import sys
import time
import traceback
import urllib.parse
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]

CHECKS = []
ERRORS = []


def record(name, ok, detail=""):
    ok = bool(ok)
    if isinstance(detail, (dict, list)):
        detail = json.dumps(detail, ensure_ascii=False)
    detail = str(detail)
    CHECKS.append({"name": name, "ok": ok, "detail": detail[:1200]})
    print(("PASS " if ok else "FAIL ") + name + (" :: " + detail[:280] if detail else ""))
    return ok


def check(name, cond, detail=""):
    return record(name, cond, detail)


def api_get(base, path, timeout=60):
    with urllib.request.urlopen(base + path, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def api_post(base, path, body=None, timeout=180):
    data = json.dumps(body or {}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(base + path, data=data,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def api_bytes(base, path, timeout=60):
    with urllib.request.urlopen(base + path, timeout=timeout) as r:
        return r.read()


# ---------------------------------------------------------------------------
# Terrain / river geometry helpers (DEM read directly with stdlib array)
# ---------------------------------------------------------------------------
def load_dem(project_dir):
    pdir = Path(project_dir)
    pj = json.loads((pdir / "project.json").read_text(encoding="utf-8"))
    hg = pj["grids"]["highres"]
    W, H = int(hg["width"]), int(hg["height"])
    raw = (pdir / hg.get("dem_path", "dem_highres.bin")).read_bytes()
    dem = array.array("f")
    dem.frombytes(raw)
    if sys.byteorder != "little":
        dem.byteswap()
    if len(dem) != W * H:
        raise RuntimeError("dem size mismatch: %d != %d (%dx%d)" % (len(dem), W * H, W, H))
    return pj, dem, W, H


def cell_of(lon, lat, W, H):
    ix = int((lon + 180.0) / 360.0 * W)
    iy = int((90.0 - lat) / 180.0 * H)
    return max(0, min(W - 1, ix)), max(0, min(H - 1, iy))


def elev_at(dem, W, H, lon, lat):
    ix, iy = cell_of(lon, lat, W, H)
    return dem[iy * W + ix]


def find_interior_land(dem, W, H):
    """Pick a cell whose ~14 degree neighbourhood is comfortably above sea.

    The default 36px brush at the fitted view spans ~15 degrees; this point is
    guaranteed not to be blocked by coast protection.
    """
    rx, ry = 22, 24
    offsets = []
    for dy in range(-ry, ry + 1, 3):
        for dx in range(-rx, rx + 1, 3):
            if (dx / float(rx)) ** 2 + (dy / float(ry)) ** 2 <= 1.0:
                offsets.append((dx, dy))
    best = None
    for cy in range(ry + 2, H - ry - 2, 4):
        for cx in range(rx + 2, W - rx - 2, 4):
            e = dem[cy * W + cx]
            if e <= 150.0:
                continue
            min_e = e
            for dx, dy in offsets:
                v = dem[(cy + dy) * W + (cx + dx)]
                if v < min_e:
                    min_e = v
            score = min_e - 0.05 * abs(cy - H * 0.5)
            if best is None or score > best[0]:
                best = (score, cx, cy, e, min_e)
    return best


def angular_dist(a, b):
    dlon = abs(a[0] - b[0])
    if dlon > 180.0:
        dlon = 360.0 - dlon
    mlat = math.radians((a[1] + b[1]) * 0.5)
    return math.hypot(dlon * math.cos(mlat), a[1] - b[1])


def make_poly(lon0, lat0, span=34.0, amp=6.0, n=8):
    pts = []
    for i in range(n):
        f = i / float(n - 1)
        pts.append((lon0 + span * f, lat0 + amp * math.sin(math.pi * f) - amp * 0.5))
    return pts


def densify(pts, sub=4):
    out = []
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        for k in range(sub):
            t = k / float(sub)
            out.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
    out.append(pts[-1])
    return out


def find_river_zones(dem, W, H, river_pts):
    def zone_ok(pts, chosen):
        dense = densify(pts, 4)
        for (lon, lat) in dense:
            if not (-70.0 <= lat <= 70.0 and -172.0 <= lon <= 55.0):
                return False
            if elev_at(dem, W, H, lon, lat) > -450.0:
                return False
        for (lon, lat) in dense:
            for rp in river_pts:
                if angular_dist((lon, lat), rp) < 14.0:
                    return False
        if chosen:
            for cz in chosen:
                for a in dense:
                    for b in densify(cz["pts"], 2):
                        if angular_dist(a, b) < 14.0:
                            return False
        return True

    zones = []
    lat_candidates = [44.0, -46.0, 10.0, -22.0, 30.0, -58.0, 58.0, -6.0, 68.0, -68.0]
    for lat0 in lat_candidates:
        if len(zones) >= 3:
            break
        for lon0 in range(-166, 8, 12):
            pts = make_poly(float(lon0), lat0)
            if zone_ok(pts, zones):
                zones.append({"lon0": float(lon0), "lat0": lat0, "pts": pts})
                break
    return zones


def find_blank_ocean(dem, W, H, river_pts, zones):
    for lat in [0.0, -30.0, 30.0, -15.0, 15.0, -45.0, 45.0, 60.0, -60.0]:
        for lon in range(-170, 165, 15):
            if elev_at(dem, W, H, float(lon), lat) > -800.0:
                continue
            if any(angular_dist((float(lon), lat), rp) < 20.0 for rp in river_pts):
                continue
            if any(angular_dist((float(lon), lat), zp) < 22.0
                   for z in zones for zp in densify(z["pts"], 2)):
                continue
            return (float(lon), lat)
    return None


# ---------------------------------------------------------------------------
# Main browser flow
# ---------------------------------------------------------------------------
def run(args):
    base = args.base.rstrip("/")
    project = args.project
    pdir = Path(args.project_dir)
    qproj = urllib.parse.quote(project)
    pj, dem, W, H = load_dem(pdir)

    init_state = api_get(base, "/api/state?project=" + qproj)
    init_checksum = init_state["checksum"]
    check("初始地形笔数为 0", init_state["terrain_sculpt_count"] == 0, init_state["terrain_sculpt_count"])
    check("初始工程无气候输出", init_state["has_climate"] is False, init_state["has_climate"])
    check("沙盒工程为任意非 2:1 尺寸", W == 512 and H == 280, "%dx%d" % (W, H))
    auto_initial = [f for f in init_state["rivers"]["features"]
                    if f["properties"].get("source_type") == "auto_d8"]
    check("初始自动 D8 河网已生成", len(auto_initial) > 0, len(auto_initial))

    rivers_doc = json.loads((pdir / "rivers.geojson").read_text(encoding="utf-8"))
    river_pts = []
    for f in rivers_doc.get("features", []):
        for c in f.get("geometry", {}).get("coordinates", []):
            river_pts.append((float(c[0]), float(c[1])))

    land = find_interior_land(dem, W, H)
    if land is None:
        raise RuntimeError("no interior land cell found in sandbox DEM")
    _, lcx, lcy, lelev, lmin = land
    land_lon = (lcx + 0.5) / W * 360.0 - 180.0
    land_lat = 90.0 - (lcy + 0.5) / H * 180.0
    check("找到远离海岸的内陆格用于雕刻与覆写", lmin > 100.0,
          {"lon": round(land_lon, 2), "lat": round(land_lat, 2),
           "elev_m": round(float(lelev), 1), "min_ring_m": round(float(lmin), 1)})

    zones = find_river_zones(dem, W, H, river_pts)
    check("找到 3 处远离自动河流的开阔海洋手绘区", len(zones) == 3,
          [{"lon0": z["lon0"], "lat0": z["lat0"]} for z in zones])
    if len(zones) < 3:
        raise RuntimeError("could not find 3 clear river zones")
    blank = find_blank_ocean(dem, W, H, river_pts, zones)
    check("找到远离河流的空白点击点", blank is not None, blank)

    report = {
        "ok": False,
        "checks": CHECKS,
        "console_errors": ERRORS,
        "project": project,
        "grid": [W, H],
        "land_point": [round(land_lon, 3), round(land_lat, 3)],
        "ids": {},
    }

    browser = None
    try:
        with sync_playwright() as pw:
            exe = next((p for p in EDGE_CANDIDATES if os.path.exists(p)), None)
            launch_args = ["--disable-gpu", "--no-sandbox"]
            if exe:
                browser = pw.chromium.launch(executable_path=exe, headless=True, args=launch_args)
                report["browser"] = "edge:" + exe
            else:
                browser = pw.chromium.launch(headless=True, args=launch_args)
                report["browser"] = "chromium"
            ctx = browser.new_context(viewport={"width": 1600, "height": 1000}, device_scale_factor=1)
            page = ctx.new_page()
            page.set_default_timeout(15000)
            page.on("console", lambda m: ERRORS.append("console." + m.type + ": " + m.text)
                    if m.type == "error" else None)
            page.on("pageerror", lambda e: ERRORS.append("pageerror: " + str(e)))

            page.goto(base + "/", wait_until="load", timeout=60000)
            page.wait_for_function("() => window.__studio && window.__studio.getState()", timeout=30000)

            # ---------------- select the sandbox project ----------------
            page.select_option("#projectSelect", project)
            page.wait_for_function(
                "(n) => window.__studio.getState() && window.__studio.getState().name === n",
                arg=project, timeout=30000)
            page.wait_for_function("() => window.__studio.getView().fitted === true", timeout=15000)
            page.wait_for_function(
                "() => { const A = window.__studio.getApp(); const imgs = Array.from(A.tileImgs.values()); if (imgs.some(r => r.loaded)) return true; const g = window.__studio.getWebgl(); return !!(g && g.ready); }",
                timeout=30000)
            time.sleep(0.8)
            st0 = page.evaluate("() => window.__studio.getState()")
            check("沙盒工程加载为纯净通用开局", st0["name"] == project and st0["has_climate"] is False
                  and st0["gross_extension"] is False, {"name": st0["name"], "has_climate": st0["has_climate"]})

            def js(expr, arg=None):
                if arg is None:
                    return page.evaluate(expr)
                return page.evaluate(expr, arg)

            def canvas_box():
                return page.locator("#map").bounding_box()

            def page_pt(lon, lat):
                p = js("([lon, lat]) => window.__studio.screenOfLonLat(lon, lat)", [lon, lat])
                b = canvas_box()
                return b["x"] + p["x"], b["y"] + p["y"], p["x"], p["y"]

            def hit_is_canvas(px, py):
                return js("([x, y]) => { const el = document.elementFromPoint(x, y); return !!el && el.id === 'map'; }", [px, py])

            def get_rivers():
                return js("() => window.__studio.getRivers()")

            def counts():
                return js("() => window.__studio.getCounts()")

            def state():
                return js("() => window.__studio.getState()")

            def server_rivers():
                return api_get(base, "/api/rivers?project=" + qproj)["features"]

            def set_slider(selector, value):
                page.evaluate(
                    "([sel, val]) => { const el = document.querySelector(sel); el.value = String(val); el.dispatchEvent(new Event('input', {bubbles: true})); }",
                    [selector, value])

            def drag_points(pts, steps=8, down_wait=0.05):
                b = canvas_box()
                sp = []
                for lon, lat in pts:
                    p = js("([lon, lat]) => window.__studio.screenOfLonLat(lon, lat)", [lon, lat])
                    sp.append((b["x"] + p["x"], b["y"] + p["y"]))
                page.mouse.move(sp[0][0], sp[0][1])
                page.mouse.down()
                time.sleep(down_wait)
                for (px, py) in sp[1:]:
                    page.mouse.move(px, py, steps=steps)
                    time.sleep(0.015)
                page.mouse.up()

            def hide_ui():
                page.evaluate("() => window.__studio.setUIHidden(true)")
                time.sleep(0.03)

            def show_ui():
                page.evaluate("() => window.__studio.setUIHidden(false)")
                time.sleep(0.22)

            def wait_until(fn, timeout=20.0, interval=0.2):
                deadline = time.time() + timeout
                last = None
                while time.time() < deadline:
                    last = fn()
                    if last:
                        return last
                    time.sleep(interval)
                return last

            # collapse the legend so the whole fitted map canvas is clickable
            if js("() => !!document.querySelector('#legend .lgBody:not(.hidden)')"):
                page.click("#legend .lgTitle")
                time.sleep(0.2)
            check("图例可折叠以释放画布交互区", js("() => !!document.querySelector('#legend .lgBody.hidden')") is True)

            # ---------------- P1: six mutually exclusive modes / explicit state machine ----------------
            check("初始处于浏览模式", js("() => window.__studio.getApp().mode") == "pan"
                  and js("() => Array.from(document.querySelectorAll('.mode-btn.active')).length") == 1)
            check("P1: 48px 竖排工具栏 + 6 工具按钮",
                  abs(js("() => document.getElementById('toolRail').getBoundingClientRect().width") - 48) < 1.5
                  and js("() => document.querySelectorAll('.mode-btn').length") == 6)
            ui0 = js("() => window.__studio.getUIState()")
            check("P1: 状态机初始快照（mode/panel/transient 正交）",
                  ui0.get("mode") == "pan" and ui0.get("transient") is None
                  and ui0["panel"]["left"]["card"] == "tool" and ui0["panel"]["left"]["open"] is True
                  and ui0["panel"]["right"]["open"] is True, ui0)
            # light card folds the tool card and leaves a restore badge
            page.click("#btnLightCard")
            time.sleep(0.15)
            ui_light = js("() => ({st: window.__studio.getUIState(), lightVisible: !document.getElementById('panelLight').classList.contains('hidden'), toolHidden: document.getElementById('toolCardWrap').classList.contains('hidden')})")
            check("P1: 光照卡与工具卡互斥（自动收起工具卡留角标）",
                  ui_light["st"]["panel"]["left"]["card"] == "light" and ui_light["lightVisible"] and ui_light["toolHidden"]
                  and js("() => !document.getElementById('toolCardBadge').classList.contains('hidden')"), ui_light)
            page.click("#toolCardBadge")
            time.sleep(0.12)
            check("P1: 折叠角标一键恢复工具卡",
                  js("() => window.__studio.getUIState().panel.left.card") == "tool"
                  and js("() => !document.getElementById('toolCardWrap').classList.contains('hidden')"))
            # keyboard: ? opens shortcuts modal; Esc priority closes modal first
            page.keyboard.press("?")
            time.sleep(0.15)
            check("P1: ? 打开快捷键帮助弹窗",
                  js("() => document.getElementById('modalShortcuts').classList.contains('open')")
                  and js("() => window.__studio.getUIState().transient") == "modal")
            page.keyboard.press("Escape")
            time.sleep(0.12)
            check("P1: Esc 优先级 弹窗 > 浮卡 > 模式",
                  js("() => !document.getElementById('modalShortcuts').classList.contains('open')")
                  and js("() => window.__studio.getUIState().transient") is None)
            # arrow pan / +/- zoom / F fit
            page.click("#modeBrowse")
            time.sleep(0.1)
            v_pan0 = js("() => window.__studio.getView()")
            page.keyboard.press("ArrowRight")
            time.sleep(0.08)
            v_pan1 = js("() => window.__studio.getView()")
            check("P1: 方向键平移视图", abs(v_pan1["offX"] - v_pan0["offX"]) > 5,
                  {"dx": v_pan1["offX"] - v_pan0["offX"]})
            sc0 = js("() => window.__studio.getView().scale")
            page.keyboard.press("+")
            time.sleep(0.08)
            sc1 = js("() => window.__studio.getView().scale")
            check("P1: +/- 缩放视图", sc1 > sc0 * 1.01, {"before": sc0, "after": sc1})
            page.keyboard.press("f")
            time.sleep(0.12)
            check("P1: F 适应全图", js("() => window.__studio.getView().fitted") is True)
            for mode, panel, click_sel in [
                ("pan", "panelBrowse", "#modeBrowse"),
                ("sculpt", "panelTerrain", "#modeTerrain"),
                ("river", "panelRiver", "#modeRiver"),
                ("human", "panelHuman", "#modeHuman"),
                ("override", "panelOverride", "#modeOverride"),
                ("soil", "panelSoil", "#modeSoil"),
            ]:
                page.click(click_sel)
                time.sleep(0.15)
                active = js("() => Array.from(document.querySelectorAll('.mode-btn.active')).map(b => b.getAttribute('data-mode'))")
                visible = js("() => Array.from(document.querySelectorAll('.mode-panel')).filter(p => !p.classList.contains('hidden')).map(p => p.id)")
                cur = js("() => window.__studio.getApp().mode")
                check("三模式互斥-" + mode,
                      active == [mode] and visible == [panel] and cur == mode,
                      {"active": active, "visible": visible, "mode": cur})

            # ---------------- river mode: blank clicks never sculpt ----------------
            page.click("#modeRiver")
            page.click('#riverActions button[data-act="redraw"]')
            time.sleep(0.15)
            hide_ui()
            bx, by = blank
            cx, cy, sx0, sy0 = page_pt(bx, by)
            check("空白测试点未被覆盖层遮挡", hit_is_canvas(cx, cy), {"x": sx0, "y": sy0})
            c_before = counts()
            page.mouse.click(cx, cy)
            time.sleep(0.6)
            c_after = counts()
            st_after = state()
            check("重画模式点击空白：零地形请求调用", c_before["terrainApplyCalls"] == 0 and c_after["terrainApplyCalls"] == 0,
                  {"before": c_before["terrainApplyCalls"], "after": c_after["terrainApplyCalls"]})
            check("重画模式点击空白：雕刻笔数=0", st_after["terrain_sculpt_count"] == 0, st_after["terrain_sculpt_count"])
            check("重画模式点击空白：记录空点命中", c_after["lastBlankRiverClickAt"] > 0, c_after["lastBlankRiverClickAt"])
            check("重画模式点击空白：仍停留河道模式", js("() => window.__studio.getApp().mode") == "river")

            show_ui()
            page.click('#riverActions button[data-act="free"]')
            time.sleep(0.15)
            hide_ui()
            c_before = counts()
            rc_before = len(get_rivers().get("features", []))
            page.mouse.click(cx, cy)
            time.sleep(0.6)
            c_after = counts()
            st_after = state()
            check("自由模式空白单击：零地形请求 / 零新增河",
                  c_after["terrainApplyCalls"] == 0 and c_after["riverAddCalls"] == c_before["riverAddCalls"]
                  and len(get_rivers()["features"]) == rc_before,
                  {"terrainApplyCalls": c_after["terrainApplyCalls"], "addBefore": c_before["riverAddCalls"],
                   "addAfter": c_after["riverAddCalls"], "riversBefore": rc_before,
                   "riversAfter": len(get_rivers()["features"])})
            check("河道操作后 DEM checksum 不变且雕刻笔数仍为 0",
                  st_after["terrain_sculpt_count"] == 0 and st_after["checksum"] == init_checksum)

            # ---------------- free draw 3 rivers of different tiers ----------------
            tier_specs = [(1, 150, 1.5), (2, 100, 1.0), (3, 65, 0.65)]
            drawn = []
            for idx, zone in enumerate(zones):
                tier, width_pct, wscale = tier_specs[idx]
                show_ui()
                page.click('#riverActions button[data-act="free"]')
                page.click('#tierButtons button[data-tier="%d"]' % tier)
                set_slider("#riverWidth", width_pct)
                time.sleep(0.12)
                ui_ws = js("() => window.__studio.getApp().widthScale")
                check("宽度倍率 UI 同步-tier%d" % tier, abs(ui_ws - wscale) < 1e-6, ui_ws)

                pts = zone["pts"]
                hide_ui()
                obstructed = []
                for (lon, lat) in pts:
                    qx, qy, sx2, sy2 = page_pt(lon, lat)
                    if not hit_is_canvas(qx, qy):
                        obstructed.append([round(sx2, 1), round(sy2, 1)])
                check("自由画河区域无遮挡-tier%d" % tier, len(obstructed) == 0, obstructed)

                prev = get_rivers()
                prev_count = len(prev.get("features", []))
                prev_ids = set((f.get("properties") or {}).get("river_id") for f in prev.get("features", []))
                drag_points(pts, steps=8)
                page.wait_for_function(
                    "(n) => (window.__studio.getRivers().features || []).length === n",
                    arg=prev_count + 1, timeout=15000)
                time.sleep(0.15)
                rr = get_rivers()
                new_feats = [f for f in rr["features"]
                             if (f.get("properties") or {}).get("river_id") not in prev_ids]
                check("自由画河新增 1 条-tier%d" % tier, len(new_feats) == 1, len(new_feats))
                if not new_feats:
                    continue
                props = new_feats[0]["properties"]
                coords = new_feats[0]["geometry"]["coordinates"]
                drawn.append({"id": props["river_id"], "tier": tier, "width_scale": wscale,
                              "coords": coords, "zone": zone})
                check("手绘河 tier 持久化-tier%d" % tier, int(props["tier"]) == tier, props)
                check("手绘河 width_scale 持久化-tier%d" % tier, abs(float(props["width_scale"]) - wscale) < 0.02, props)
                check("手绘河 Contract 字段完整-tier%d" % tier,
                      props.get("source_type") == "manual" and bool(props.get("name")) and bool(props.get("river_id")),
                      props)
                check("手绘河带有效几何-tier%d" % tier, len(coords) >= 3, len(coords))

            check("已自由绘制 3 条不同级别手绘河", len(drawn) == 3, len(drawn))
            if len(drawn) != 3:
                raise RuntimeError("free draw did not create 3 rivers")
            check("自由画河调用计数=3", counts()["riverAddCalls"] == 3, counts()["riverAddCalls"])
            badge_text = page.locator("#riverCountBadge").inner_text()
            check("河网列表计数徽标与工程河数一致", int(badge_text) == len(get_rivers()["features"]), badge_text)

            # ---------------- redraw: replace geometry, keep id/name/tier ----------------
            show_ui()
            page.click('#riverActions button[data-act="redraw"]')
            set_slider("#riverWidth", 240)
            time.sleep(0.12)
            riverA = drawn[0]
            oldA = next(f for f in get_rivers()["features"] if f["properties"]["river_id"] == riverA["id"])
            old_coords = [list(c) for c in oldA["geometry"]["coordinates"]]
            old_name = oldA["properties"]["name"]
            old_tier = int(oldA["properties"]["tier"])
            old_mid = old_coords[len(old_coords) // 2]
            z = riverA["zone"]
            span = z["pts"][-1][0] - z["pts"][0][0]
            new_pts = []
            n = 8
            for i in range(n):
                f = i / float(n - 1)
                new_pts.append((z["lon0"] + 2.0 + (span - 4.0) * f, z["lat0"] + 8.0 - 14.0 * f))

            count_before_redraw = len(get_rivers()["features"])
            start_x, start_y, _, _ = page_pt(old_mid[0], old_mid[1])
            hide_ui()
            check("重画起点无遮挡", hit_is_canvas(start_x, start_y))
            c_before = counts()
            page.mouse.move(start_x, start_y)
            page.mouse.down()
            time.sleep(0.05)
            for (lon, lat) in new_pts:
                qx, qy, _, _ = page_pt(lon, lat)
                page.mouse.move(qx, qy, steps=8)
                time.sleep(0.015)
            page.mouse.up()
            page.wait_for_function("() => window.__studio.getCounts().riverRedrawCalls >= 1", timeout=15000)
            aftA = wait_until(lambda: next(
                (f for f in server_rivers() if f["properties"]["river_id"] == riverA["id"]
                 and f["geometry"]["coordinates"] != old_coords), None), timeout=15.0)
            c_after = counts()
            aftA = next((f for f in server_rivers() if f["properties"]["river_id"] == riverA["id"]), None)
            check("重画调用计数增加", c_after["riverRedrawCalls"] >= 1 and c_after["riverRedrawCalls"] > c_before["riverRedrawCalls"],
                  c_after["riverRedrawCalls"])
            check("重画河数不变（未新增也未删除）", len(get_rivers()["features"]) == count_before_redraw)
            check("重画保留同一 river_id / 名称 / 级别",
                  aftA is not None and int(aftA["properties"]["tier"]) == old_tier
                  and aftA["properties"]["name"] == old_name,
                  aftA["properties"] if aftA else None)
            new_coords = aftA["geometry"]["coordinates"] if aftA else []
            d_start = math.hypot(new_coords[0][0] - old_coords[0][0], new_coords[0][1] - old_coords[0][1]) if new_coords else 0.0
            check("重画替换为新几何", aftA is not None and (d_start > 1.0 or new_coords != old_coords),
                  {"old_n": len(old_coords), "new_n": len(new_coords), "start_shift_deg": round(d_start, 2)})
            check("重画更新 width_scale=2.4",
                  aftA is not None and abs(float(aftA["properties"]["width_scale"]) - 2.4) < 0.02,
                  aftA["properties"]["width_scale"] if aftA else None)
            report["ids"]["redrawn"] = riverA["id"]
            report["ids"]["redraw_name"] = old_name
            report["ids"]["redraw_tier"] = old_tier
            if aftA:
                drawn[0]["coords"] = new_coords

            # ---------------- eraser sweep across river B ----------------
            show_ui()
            page.click('#riverActions button[data-act="eraser"]')
            set_slider("#eraserSize", 20)
            time.sleep(0.12)
            riverB = drawn[1]
            curB = next((f for f in get_rivers()["features"] if f["properties"]["river_id"] == riverB["id"]), None)
            sweep = []
            if curB:
                bc = curB["geometry"]["coordinates"]
                i0 = max(0, len(bc) // 3)
                i1 = min(len(bc) - 1, (2 * len(bc)) // 3)
                if i1 <= i0:
                    i0, i1 = 0, len(bc) - 1
                sweep = [(float(bc[i][0]), float(bc[i][1])) for i in range(i0, i1 + 1)]
            if len(sweep) < 2:
                sweep = riverB["zone"]["pts"][2:6]
            before_manual = {f["properties"]["river_id"]: json.dumps(f["geometry"]["coordinates"])
                             for f in server_rivers() if f["properties"]["source_type"] == "manual"}
            c_before = counts()
            hide_ui()
            drag_points(sweep, steps=6)
            page.wait_for_function("() => window.__studio.getCounts().riverEraseCalls >= 1", timeout=15000)
            changed = wait_until(lambda: (
                lambda now: now.get(riverB["id"]) != before_manual.get(riverB["id"]) or riverB["id"] not in now
            )({f["properties"]["river_id"]: json.dumps(f["geometry"]["coordinates"])
               for f in server_rivers() if f["properties"]["source_type"] == "manual"}), timeout=15.0)
            erase_calls = counts()["riverEraseCalls"]
            after_manual = [f for f in server_rivers() if f["properties"]["source_type"] == "manual"]
            check("橡皮扫除命中并修改/移除目标河段", bool(changed) and erase_calls >= 1,
                  {"changed": bool(changed), "eraseCalls": erase_calls,
                   "manualBefore": len(before_manual), "manualAfter": len(after_manual)})
            check("橡皮扫除未影响其他手绘河",
                  all(any(f["properties"]["river_id"] == rid for f in after_manual)
                      for rid in (riverA["id"], drawn[2]["id"])))

            # ---------------- node proportional soft drag ----------------
            show_ui()
            page.check("#showNodes")
            time.sleep(0.1)
            check("勾选显示节点", js("() => window.__studio.getApp().showNodes") is True)
            page.click('#riverActions button[data-act="nodes"]')
            curA = next((f for f in get_rivers()["features"]
                         if f["properties"]["river_id"] == riverA["id"]), None)
            ac = [list(c) for c in (curA["geometry"]["coordinates"] if curA else [])]
            check("待微调河具备足够节点", len(ac) >= 5, len(ac))
            if len(ac) >= 5:
                idx = len(ac) // 2
                pre_coords = [list(c) for c in ac]
                old_node = pre_coords[idx]
                tlon = max(-170.0, min(170.0, old_node[0] + 6.0))
                tlat = max(-80.0, min(80.0, old_node[1] + 4.0))
                nx_, ny_, _, _ = page_pt(old_node[0], old_node[1])
                tx_, ty_, _, _ = page_pt(tlon, tlat)
                hide_ui()
                check("节点拖拽起止点无遮挡", hit_is_canvas(nx_, ny_) and hit_is_canvas(tx_, ty_))
                c_before = counts()
                page.mouse.move(nx_, ny_)
                page.mouse.down()
                time.sleep(0.05)
                page.mouse.move(tx_, ty_, steps=6)
                time.sleep(0.05)
                page.mouse.up()
                page.wait_for_function("() => window.__studio.getCounts().riverMoveNodeCalls >= 1", timeout=15000)
                moved = wait_until(lambda: (
                    lambda f: f is not None and math.hypot(f["geometry"]["coordinates"][idx][0] - tlon,
                                                           f["geometry"]["coordinates"][idx][1] - tlat) < 0.6
                )(next((f for f in server_rivers() if f["properties"]["river_id"] == riverA["id"]), None)), timeout=15.0)
                postA = next((f for f in server_rivers() if f["properties"]["river_id"] == riverA["id"]), None)
                pc = postA["geometry"]["coordinates"] if postA else []
                check("节点移动调用计数增加", counts()["riverMoveNodeCalls"] >= 1, counts()["riverMoveNodeCalls"])
                moved_ok = len(pc) == len(pre_coords) and abs(pc[idx][0] - tlon) < 0.6 and abs(pc[idx][1] - tlat) < 0.6
                check("拖拽节点移动到目标位置", moved_ok,
                      {"target": [tlon, tlat], "actual": pc[idx] if len(pc) > idx else None})
                near_idx = [j for j in (idx - 2, idx - 1, idx + 1, idx + 2) if 0 <= j < len(pc)]
                near_moved = any(math.hypot(pc[j][0] - pre_coords[j][0], pc[j][1] - pre_coords[j][1]) > 1e-4
                                 for j in near_idx)
                far_idx = [j for j in range(len(pc)) if abs(j - idx) > 2]
                far_same = all(math.hypot(pc[j][0] - pre_coords[j][0], pc[j][1] - pre_coords[j][1]) < 1e-6
                               for j in far_idx)
                check("邻近节点按比例软跟随", near_moved, {"near": near_idx})
                check("远离节点保持不动", far_same, {"far_count": len(far_idx)})

            # ---------------- clear auto rivers, keep manual ----------------
            show_ui()
            pre_clear = server_rivers()
            auto_before = [f for f in pre_clear if f["properties"]["source_type"] == "auto_d8"]
            manual_before = [f for f in pre_clear if f["properties"]["source_type"] == "manual"]
            page.click("#btnClearAuto")
            cleared = wait_until(lambda: len([f for f in server_rivers()
                                              if f["properties"]["source_type"] == "auto_d8"]) == 0, timeout=15.0)
            post_clear = server_rivers()
            manual_after = [f for f in post_clear if f["properties"]["source_type"] == "manual"]
            check("清空自动 D8 河：自动河清零", bool(cleared) and len(auto_before) > 0,
                  {"autoBefore": len(auto_before)})
            check("清空自动 D8 河：手绘河全部保留",
                  len(manual_after) == len(manual_before) and len(manual_after) >= 2,
                  {"manualBefore": len(manual_before), "manualAfter": len(manual_after)})
            check("清空自动河不触碰地形 DEM",
                  state()["checksum"] == init_checksum and state()["terrain_sculpt_count"] == 0)

            page.click("#btnRiverSave")
            page.wait_for_function(
                "() => document.getElementById('toast').textContent.indexOf('河道已写入') >= 0", timeout=15000)
            check("保存河道按钮完成 Contract 写盘", "河道已写入" in page.locator("#toast").inner_text())

            # ---------------- terrain brush & Ctrl+Z undo ----------------
            page.click("#modeTerrain")
            page.click('#brushButtons button[data-brush="raise"]')
            set_slider("#brushSize", 22)
            time.sleep(0.15)
            check("海岸保护默认开启", js("() => document.getElementById('coastProtect').checked") is True)
            check("通过滑块切换到抬山笔刷", js("() => window.__studio.getApp().brush") == "raise"
                  and int(js("() => window.__studio.getApp().brushRadius")) == 22)
            before_st = state()
            pre_ex = api_get(base, "/api/explain?project=%s&lon=%.2f&lat=%.2f" % (qproj, land_lon, land_lat))
            pre_elev = pre_ex.get("elevation_m")
            lx, ly, _, _ = page_pt(land_lon, land_lat)
            hide_ui()
            check("内陆雕刻点无遮挡", hit_is_canvas(lx, ly))
            c_before = counts()
            page.mouse.click(lx, ly)
            page.wait_for_function("(n) => window.__studio.getState().terrain_sculpt_count > n",
                                   arg=before_st["terrain_sculpt_count"], timeout=15000)
            page.wait_for_function("(n) => window.__studio.getCounts().terrainApplyCalls > n",
                                   arg=c_before["terrainApplyCalls"], timeout=15000)
            time.sleep(0.45)
            after_st = state()
            post_ex = api_get(base, "/api/explain?project=%s&lon=%.2f&lat=%.2f" % (qproj, land_lon, land_lat))
            post_elev = post_ex.get("elevation_m")
            check("地形抬山生效：雕刻笔数增加 1",
                  after_st["terrain_sculpt_count"] == before_st["terrain_sculpt_count"] + 1,
                  after_st["terrain_sculpt_count"])
            check("地形抬山生效：DEM checksum 变化", after_st["checksum"] != init_checksum)
            check("抬山使内陆点海拔上升",
                  pre_elev is not None and post_elev is not None and post_elev > pre_elev + 3.0,
                  {"before_m": pre_elev, "after_m": post_elev})
            page.keyboard.press("Control+z")
            page.wait_for_function(
                "(args) => { const s = window.__studio.getState(); return s.terrain_sculpt_count === args.n && s.checksum === args.c; }",
                arg={"n": before_st["terrain_sculpt_count"], "c": init_checksum}, timeout=15000)
            restored = state()
            check("Ctrl+Z 撤销：雕刻笔数归 0 且 DEM checksum 恢复",
                  restored["terrain_sculpt_count"] == 0 and restored["checksum"] == init_checksum,
                  {"sculpt": restored["terrain_sculpt_count"], "checksum": restored["checksum"]})

            # ---------------- manual climate override ----------------
            show_ui()
            page.click("#modeOverride")
            time.sleep(0.15)
            check("P1: 覆写表单位于互斥覆写模式面板",
                  js("() => window.__studio.getApp().mode") == "override"
                  and js("() => !document.getElementById('panelOverride').classList.contains('hidden')")
                  and js("() => document.getElementById('panelBrowse').classList.contains('hidden')"))
            page.fill("#ovLon", "%.2f" % land_lon)
            page.fill("#ovLat", "%.2f" % land_lat)
            page.fill("#ovRadius", "10")
            page.fill("#ovTemp", "2.5")
            page.fill("#ovPscale", "1.3")
            page.fill("#ovSoil", "0.08")
            page.select_option("#ovClass", "")
            page.fill("#ovLabel", "E2E龙脊暖谷")
            page.click("#btnAddOverride")
            page.wait_for_function(
                "() => ((window.__studio.getState().overrides || {}).overrides || []).length >= 1",
                timeout=15000)
            time.sleep(0.2)
            ovs = state()["overrides"]["overrides"]
            check("添加人工覆写写入 climate_overrides.json",
                  len(ovs) == 1 and ovs[0].get("label") == "E2E龙脊暖谷", ovs)
            check("覆写列表 UI 显示标签", "E2E龙脊暖谷" in page.locator("#overrideList").inner_text())
            check("添加覆写不改动 DOM / DEM",
                  state()["checksum"] == init_checksum and state()["terrain_sculpt_count"] == 0)

            # ---------------- recompute via mock uuz engine_cli.js ----------------
            pre_ver = state()["climate_version"]
            page.click("#btnRecompute")
            try:
                page.wait_for_function(
                    "() => !document.getElementById('progressOverlay').classList.contains('hidden')",
                    timeout=6000)
                saw_progress = True
            except Exception:
                saw_progress = False
            check("重算进度浮层出现", saw_progress)
            page.wait_for_function(
                "(v) => { const s = window.__studio.getState(); return s && s.has_climate && s.climate_version > v && document.getElementById('progressOverlay').classList.contains('hidden'); }",
                arg=pre_ver, timeout=240000)
            page.wait_for_function(
                "() => { const A = window.__studio.getApp(); return A.layer === 'climate' && A.showOcean === true && ((A.streamlines && A.streamlines.features) || []).length > 0 && document.getElementById('showOceanPill').checked === true; }",
                timeout=30000)
            time.sleep(0.5)
            st_cl = state()
            check("重算完成：has_climate=true 且 climate_version 增加",
                  st_cl["has_climate"] is True and st_cl["climate_version"] > pre_ver,
                  {"before": pre_ver, "after": st_cl["climate_version"]})
            check("重算完成：climate_stale=false", st_cl["climate_stale"] is False, st_cl["climate_stale"])
            ovs_after = st_cl["overrides"]["overrides"]
            check("重读 climate_output 后 climate_overrides.json 覆写不丢失",
                  len(ovs_after) >= 1 and any(o.get("label") == "E2E龙脊暖谷" for o in ovs_after), ovs_after)
            app_now = js("() => { const A = window.__studio.getApp(); return {layer: A.layer, showOcean: A.showOcean, sl: (A.streamlines.features || []).length}; }")
            check("重算后自动切到柯本气候层 + 零上陆流线",
                  app_now["layer"] == "climate" and app_now["showOcean"] is True and app_now["sl"] > 0, app_now)
            check("洋流复选框与内部状态同步", js("() => document.getElementById('showOceanPill').checked") is True)

            # ---------------- Peel 30-class Chinese legend ----------------
            if js("() => !!document.querySelector('#legend .lgBody.hidden')"):
                page.click("#legend .lgTitle")
                time.sleep(0.25)
            legend_text = page.locator("#legend").inner_text()
            lg = st_cl["legend"]
            nonzero = [x for x in lg if x.get("count", 0) > 0]
            check("Peel 30 类中文图例完整", len(lg) == 30 and "Peel 30 类中文动态图例" in legend_text, len(lg))
            check("图例含非零气候类的中文名", len(nonzero) > 0 and any(x["name"] in legend_text for x in nonzero),
                  {"nonzero_classes": len(nonzero)})
            check("图例说明海洋格不参与陆地分类且统计非零类",
                  ("海洋格不参与陆地分类" in legend_text) and ("非零" in legend_text))
            active_layer = js("() => Array.from(document.querySelectorAll('#layerPill button[data-view].active')).map(b => b.getAttribute('data-view'))")
            check("气候图层按钮高亮", active_layer == ["climate"], active_layer)

            # ---------------- explain / hover soil moisture + override ----------------
            ex = api_get(base, "/api/explain?project=%s&lon=%.2f&lat=%.2f" % (qproj, land_lon, land_lat))
            # local-first: studio answers in milliseconds, the engine text is
            # attached by a background fetch under its own 5 s budget
            ex_deadline = time.time() + 45
            while ex.get("explain_source") != "uuz-explain" and time.time() < ex_deadline:
                time.sleep(0.4)
                ex = api_get(base, "/api/explain?project=%s&lon=%.2f&lat=%.2f" % (qproj, land_lon, land_lat))
            check("explain 返回中文气候名/年均温/年降水/土壤湿度",
                  bool(ex.get("is_land")) and bool(ex.get("climate_name"))
                  and ex.get("annual_temp_c") is not None and ex.get("annual_precip_mm") is not None
                  and ex.get("soil_moisture") is not None,
                  {k: ex.get(k) for k in ("is_land", "climate_code", "climate_name",
                                           "annual_temp_c", "annual_precip_mm", "soil_moisture")})
            check("explain 解释来源为 uuz-explain", ex.get("explain_source") == "uuz-explain",
                  ex.get("explain_source"))
            check("explain 叠加手动覆写标签", "E2E龙脊暖谷" in str(ex.get("override_note") or ""),
                  ex.get("override_note"))
            hov = js("([lon, lat]) => window.__studio.setHoverForTest(lon, lat)", [land_lon, land_lat])
            time.sleep(0.35)
            tip_visible = js("() => getComputedStyle(document.getElementById('hoverTip')).display !== 'none'")
            tip_text = page.locator("#hoverTip").inner_text()
            probe_text = page.locator("#probeContent").inner_text()
            # the engine text may arrive asynchronously (background 5 s fetch)
            tip_deadline = time.time() + 45
            while "uuz-explain" not in tip_text and time.time() < tip_deadline:
                time.sleep(0.4)
                tip_text = page.locator("#hoverTip").inner_text()
                probe_text = page.locator("#probeContent").inner_text()
            check("悬停 tooltip 可见", tip_visible is True, hov)
            check("悬停 tooltip 含气候中文名/年均温/年降水/土壤湿度",
                  ex["climate_name"] in tip_text and "年均温" in tip_text and "年降水" in tip_text
                  and "土壤湿度" in tip_text, tip_text[:260])
            check("悬停 tooltip 含 uuz-explain 解释", "uuz-explain" in tip_text, tip_text[:260])
            check("右侧探查卡显示覆写标签与土壤湿度",
                  ("手动覆写" in probe_text) and ("E2E龙脊暖谷" in probe_text) and ("土壤湿度" in probe_text),
                  probe_text[:260])
            hd = js("() => { const A = window.__studio.getApp(); return (A.hover && A.hover.data) ? {source: A.hover.data.explain_source, name: A.hover.data.climate_name, soil: A.hover.data.soil_moisture, note: A.hover.data.override_note} : null; }")
            check("悬停数据含覆写叠加后的土壤湿度",
                  bool(hd) and hd["source"] == "uuz-explain" and hd["name"] == ex["climate_name"]
                  and hd["soil"] is not None and "E2E龙脊暖谷" in str(hd["note"] or ""), hd)
            check("explain 悬停调用计数增加", counts()["explainCalls"] >= 1, counts()["explainCalls"])
            check("探查卡显示同一坐标采样口径对照（本地降尺度 vs 引擎粗网格）",
                  ("口径对照" in probe_text) and (str(ex.get("uuz_annual_precip_mm")) in probe_text),
                  {"uuz_annual_precip_mm": ex.get("uuz_annual_precip_mm"),
                   "annual_precip_mm": ex.get("annual_precip_mm"),
                   "caliber_note": ex.get("caliber_note")})
            check("探查卡显示积雪水当量（可选 Contract 字段）",
                  ("积雪水当量" in probe_text) and (ex.get("snow_water_equivalent_mm") is not None),
                  ex.get("snow_water_equivalent_mm"))
            # the engine quote lives inside the collapsed "成因详述" fold
            js("() => { const d = document.querySelector('#probeContent details.probe-fold'); if (d) d.open = true; }")
            time.sleep(0.3)
            probe_text = page.locator("#probeContent").inner_text()
            check("探查卡显示引擎原文引用并标注口径", ("引擎原文" in probe_text), probe_text[:200])
            check("重算进度面板提供取消按钮",
                  js("() => !!document.getElementById('btnCancelRecompute')") is True)

            # ---------------- gallery modal + regenerate ----------------
            page.click("#btnGallery")
            page.wait_for_function("() => document.getElementById('modalGallery').classList.contains('open')", timeout=10000)
            page.click("#btnRegenAll")
            page.wait_for_function(
                "() => { const b = document.getElementById('btnRegenAll'); return b && !b.disabled && b.textContent.indexOf('全部重生成') >= 0; }",
                timeout=150000)
            page.wait_for_function(
                "() => { const g = window.__studio.getState().gallery || []; return g.length === 4 && g.every(x => x.exists && x.url); }",
                timeout=60000)
            page.wait_for_function(
                "() => { const imgs = Array.from(document.querySelectorAll('#modalGallery img')); return imgs.length === 4 && imgs.every(i => i.complete && i.naturalWidth > 0); }",
                timeout=60000)
            gimgs = js("() => Array.from(document.querySelectorAll('#modalGallery img')).map(i => ({src: i.getAttribute('src'), w: i.naturalWidth, h: i.naturalHeight, ok: i.complete && i.naturalWidth > 0}))")
            check("图册弹窗 4 图全部加载成功", len(gimgs) == 4 and all(x["ok"] for x in gimgs), gimgs)
            check("图册包含罗宾逊世界海报",
                  any("poster" in str(x["src"]).lower() for x in gimgs), [x["src"] for x in gimgs])

            # ---------------- Terray ortho PNG ingest & layer switch ----------------
            page.set_input_files("#terrayPng", args.terray_png)
            page.click("#btnTerrayIngest")
            page.wait_for_function("() => window.__studio.getState().has_terray_ortho === true", timeout=60000)
            page.wait_for_function(
                "() => document.getElementById('terrayIngestInfo').textContent.indexOf('已回烘') >= 0",
                timeout=15000)
            ter = state().get("terray") or {}
            check("Terray 正射 PNG 回烘成功",
                  ter.get("width") == 64 and ter.get("height") == 36 and int(ter.get("tile_count", 0)) > 0, ter)
            check("Terray 回烘信息 UI 更新", "已回烘" in page.locator("#terrayIngestInfo").inner_text(),
                  page.locator("#terrayIngestInfo").inner_text())
            js("() => window.__studio.closeModals()")
            time.sleep(0.25)
            page.click("#modeBrowse")
            page.click('#layerPill button[data-view="terray"]')
            time.sleep(0.25)
            check("可切换到 Terray 正射图层", js("() => window.__studio.getApp().layer") == "terray")
            tile_bytes = api_bytes(base, "/api/tile?project=%s&kind=terray&z=0&x=0&y=0" % qproj)
            check("Terray 瓦片接口返回 PNG", tile_bytes[:8] == b"\x89PNG\r\n\x1a\n", len(tile_bytes))
            page.click('#layerPill button[data-view="climate"]')
            time.sleep(0.2)

            # ---------------- save & final no-error check ----------------
            page.click("#btnSave")
            page.wait_for_function(
                "() => document.getElementById('toast').textContent.indexOf('已保存') >= 0", timeout=15000)
            check("保存按钮完成 Contract 打包", "已保存" in page.locator("#toast").inner_text())
            time.sleep(0.7)

            # ---------------- P0: switching project preserves current style ----------------
            page.click('#layerPill button[data-view="hypso"]')
            page.wait_for_function(
                "() => { const A = window.__studio.getApp(); return A.layer === 'webgl' && Number(A.webglParams.styleMode) === 1 && window.__studio.getViewKey() === 'hypso'; }",
                timeout=15000)
            page.select_option("#projectSelect", "terra_nova")
            page.wait_for_function(
                "(n) => window.__studio.getState() && window.__studio.getState().name === n",
                arg="terra_nova", timeout=30000)
            kept = js("() => { const A = window.__studio.getApp(); return {layer: A.layer, styleMode: Number(A.webglParams.styleMode), viewKey: window.__studio.getViewKey(), realtimeOn: !!A.realtimeOn}; }")
            check("切换工程保留当前风格（WebGL2 分层设色）",
                  kept["layer"] == "webgl" and kept["styleMode"] == 1 and kept["viewKey"] == "hypso",
                  kept)

            # ---------------- P0: no-WebGL2 silent fallback to baked tiles ----------------
            nw_ctx = browser.new_context(viewport={"width": 1280, "height": 720}, device_scale_factor=1)
            nw_ctx.add_init_script("""
              (() => {
                const orig = HTMLCanvasElement.prototype.getContext;
                HTMLCanvasElement.prototype.getContext = function(type) {
                  if (String(type || '').toLowerCase().indexOf('webgl') === 0) return null;
                  return orig.apply(this, arguments);
                };
              })();
            """)
            nw_page = nw_ctx.new_page()
            nw_page.set_default_timeout(15000)
            nw_page.on("console", lambda m: ERRORS.append("no-webgl console." + m.type + ": " + m.text)
                       if m.type == "error" else None)
            nw_page.on("pageerror", lambda e: ERRORS.append("no-webgl pageerror: " + str(e)))
            nw_page.goto(base + "/", wait_until="load", timeout=60000)
            nw_page.wait_for_function("() => window.__studio && window.__studio.getState()", timeout=30000)
            nw_page.wait_for_function("() => window.__studio.getView().fitted === true", timeout=15000)
            nw0 = nw_page.evaluate("() => ({ supp: !!(window.WebGLTerrain && WebGLTerrain.isSupported()), layer: window.__studio.getApp().layer, realtimeOn: !!window.__studio.getApp().realtimeOn, status: document.getElementById('webglStatus').textContent })")
            check("无 WebGL2：首屏静默回退烘焙瓦片",
                  nw0["supp"] is False and nw0["layer"] == "terrain" and nw0["realtimeOn"] is False
                  and "静默回退" in nw0["status"], nw0)
            nw_page.click('#layerPill button[data-view="hypso"]')
            time.sleep(0.25)
            nw1 = nw_page.evaluate("() => ({ layer: window.__studio.getApp().layer, vk: window.__studio.getViewKey(), active: document.getElementById('mapPanel').classList.contains('webgl-active') })")
            check("无 WebGL2：点击分层设色静默回退烘焙层级",
                  nw1["layer"] == "terrain" and nw1["vk"] == "hypso" and nw1["active"] is False, nw1)
            nw_page.click('#layerPill button[data-view="clay"]')
            time.sleep(0.25)
            nw2 = nw_page.evaluate("() => ({ layer: window.__studio.getApp().layer, vk: window.__studio.getViewKey(), active: document.getElementById('mapPanel').classList.contains('webgl-active') })")
            check("无 WebGL2：点击白模雕山回退烘焙 clay 层",
                  nw2["layer"] == "clay" and nw2["vk"] == "clay" and nw2["active"] is False, nw2)
            nw_ctx.close()

            report["gallery_sizes"] = [[x["w"], x["h"]] for x in gimgs]
            report["counts"] = counts()
            report["state_summary"] = {
                "climate_version": state()["climate_version"],
                "has_climate": state()["has_climate"],
                "has_terray_ortho": state()["has_terray_ortho"],
                "terrain_sculpt_count": state()["terrain_sculpt_count"],
                "checksum": state()["checksum"],
                "river_count": len(get_rivers().get("features", [])),
            }
            browser.close()
            browser = None
    except Exception as exc:
        ERRORS.append("driver-exception: " + repr(exc))
        record("E2E 驱动执行未抛异常", False, traceback.format_exc()[-1600:])
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass

    # ---------------- final server-side contract checks ----------------
    try:
        fin = api_get(base, "/api/state?project=" + qproj)
        check("最终服务端状态：地形笔数 0 且 DEM checksum 恢复",
              fin["terrain_sculpt_count"] == 0 and fin["checksum"] == init_checksum,
              {"sculpt": fin["terrain_sculpt_count"], "checksum": fin["checksum"]})
        check("最终服务端状态：气候输出保留且非 stale",
              fin["has_climate"] is True and fin["climate_stale"] is False)
        check("最终服务端状态：Terray 正射已登记", fin["has_terray_ortho"] is True)
        fr = fin["rivers"]["features"]
        check("最终河网：自动 D8 河清零且仅剩手绘河",
              len(fr) >= 2 and all(f["properties"].get("source_type") == "manual" for f in fr), len(fr))
        req_keys = ("river_id", "name", "tier", "width_scale", "source_type")
        check("最终河网每条字段完整", len(fr) > 0 and all(
            all(k in f["properties"] for k in req_keys) for f in fr))
        red_id = report["ids"].get("redrawn")
        if red_id:
            red = next((f for f in fr if f["properties"]["river_id"] == red_id), None)
            check("重画河最终保留 ID/名称/级别与 2.4 倍率",
                  red is not None and red["properties"]["name"] == report["ids"].get("redraw_name")
                  and int(red["properties"]["tier"]) == int(report["ids"].get("redraw_tier", 1))
                  and abs(float(red["properties"]["width_scale"]) - 2.4) < 0.02,
                  red["properties"] if red else None)
        ov_final = fin["overrides"]["overrides"]
        check("最终 state 保留 climate_overrides 覆写标签",
              any(o.get("label") == "E2E龙脊暖谷" for o in ov_final), ov_final)
        # disk-level checks
        ovdoc = json.loads((pdir / "climate_overrides.json").read_text(encoding="utf-8"))
        check("磁盘 climate_overrides.json 保留覆写",
              any(o.get("label") == "E2E龙脊暖谷" for o in ovdoc.get("overrides", [])))
        meta_path = pdir / "climate_output" / "climate_meta.json"
        meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
        check("Contract climate_meta.json schema 版本正确",
              meta.get("schema_version") == "geoeditor-climate-output-v1.0", meta.get("schema_version"))
        rd = json.loads((pdir / "rivers.geojson").read_text(encoding="utf-8"))
        check("磁盘 rivers.geojson 与 state 一致且字段完整",
              len(rd.get("features", [])) == len(fr) and all(
                  all(k in f["properties"] for k in req_keys) for f in rd.get("features", [])))
        pj2 = json.loads((pdir / "project.json").read_text(encoding="utf-8"))
        check("project.json 仍为合法工程清单",
              pj2.get("project_name") == project and pj2.get("schema_version") is not None,
              pj2.get("schema_version"))
    except Exception as exc:
        ERRORS.append("final-check-exception: " + repr(exc))
        record("最终服务端校验执行未抛异常", False, traceback.format_exc()[-1600:])

    record("浏览器无 console error / pageerror", len(ERRORS) == 0, ERRORS[:12])
    report["ok"] = (len(CHECKS) > 0 and all(c["ok"] for c in CHECKS) and len(ERRORS) == 0)
    report["checks"] = CHECKS
    report["console_errors"] = ERRORS
    if args.report:
        Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("E2E_RESULT " + json.dumps({"ok": report["ok"], "total": len(CHECKS),
                                      "failed": [c["name"] for c in CHECKS if not c["ok"]],
                                      "errors": ERRORS[:5]}, ensure_ascii=False))
    return 0 if report["ok"] else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    ap.add_argument("--project", required=True)
    ap.add_argument("--project-dir", required=True)
    ap.add_argument("--terray-png", required=True)
    ap.add_argument("--report", default="")
    args = ap.parse_args()
    try:
        return run(args)
    except Exception:
        traceback.print_exc()
        return 2


if __name__ == "__main__":
    sys.exit(main())
