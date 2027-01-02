# -*- coding: utf-8 -*-
"""地点百科 / 资料库浏览器 E2E（XUZHI-WIKI-001）。

真实 Edge headless + Playwright，全部在 a_wiki_e2e 沙盒工程内进行，绝不触碰正式工程：
  · 浏览模式点击绑定词条的地名 -> 弹出第一级百科浮卡；编辑模式严禁误弹；悬停呈手型光标
  · 百科浮卡与「当前探查」互斥；点击空白地面切回探查
  · 顶栏[📚 资料库]打开二级资料库；搜索筛选；[[双向链接]]跳转与返回栈
  · 新建 / 编辑词条 -> 原子落盘持久化（重载页面仍在）
  · 定位飞行 + 三圈扩散脉冲环 ≤1.2s；动画消退后静止态回归零帧
  · 焦点在 Wiki 搜索框 / 长文输入内时，1 / Tab / Space / F 不触发主界面快捷键
  · 1280×720 下地图可交互净空 ≥ 60%（浮卡口径：百科卡 / 资料库 / 探查卡覆盖占比）
  · 零 pageerror / 零 console error / 零外网请求
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SANDBOX = "a_wiki_e2e"
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"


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


PLACES = [
    {"id": "tc1", "name": "测试城", "sub": "TEST CITY", "tier_type": "city", "typeLabel": "城邑",
     "category": "cityport", "art": "compass_rose", "icon": "capital", "lon": 10.0, "lat": 5.0,
     "epitaph": "风与钟声之城",
     "facts": [{"k": "人口", "v": "十二万"}, {"k": "物产", "v": ["麦", "盐", "铁"]}],
     "summary": "测试城建城于北河渡口，北望[[白脉关]]。",
     "sections": {"history": "旧王朝余绪中筑城", "economy": "麦与盐为大宗",
                 "politics": "议会与行会共治", "rumors": "夜半有钟声自城北来"},
     "links": ["bp1"], "crumb": {"continent": "c1", "region": "r1"}},
    {"id": "bp1", "name": "白脉关", "sub": "BAIMAI PASS", "tier_type": "pass", "typeLabel": "关隘",
     "category": "nature", "art": "diamond_divider", "icon": "pass", "lon": 20.0, "lat": 15.0,
     "epitaph": "雪峰之门",
     "facts": [{"k": "海拔", "v": "二千四百米"}],
     "summary": "白脉关扼守北道，南望[[测试城]]。",
     "sections": {"history": "初代关吏设此", "economy": "商旅歇脚",
                 "politics": "驻军与关吏共治", "rumors": "关墙夜里会自己长高"},
     "links": ["tc1"], "crumb": {"continent": "c1", "region": "r1"}},
    {"id": "c1", "name": "南大陆", "sub": "SOUTH CONTINENT", "tier_type": "region", "typeLabel": "区域",
     "category": "region", "art": "compass_rose", "icon": "compass_rose", "lon": 0.0, "lat": 0.0,
     "summary": "南大陆概述。", "sections": {"history": "未知", "economy": "未知"},
     "facts": [], "links": []},
]


@pytest.mark.skipif(not HAS_PLAYWRIGHT, reason="Playwright not installed in current Python")
def test_place_wiki_browser_workflow(tmp_path):
    from playwright.sync_api import sync_playwright

    sandbox_dir = ROOT / "projects" / SANDBOX
    shutil.rmtree(sandbox_dir, ignore_errors=True)
    port = _free_port()
    base = "http://127.0.0.1:%d" % port
    env = os.environ.copy()
    env["GEO_EDITOR_QUIET"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    log_path = tmp_path / "server.log"
    log_f = open(log_path, "wb")
    proc = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--port", str(port)],
                            cwd=str(ROOT), stdout=log_f, stderr=subprocess.STDOUT, env=env)
    try:
        _wait_health(base, proc, log_path)

        created = _http_json(base + "/api/projects", {
            "name": SANDBOX, "width": 256, "height": 144, "mode": "procedural",
            "seed": 20270304, "sea_level_m": 0.0, "auto_rivers": True, "max_rivers": 4})
        assert created.get("ok") is True, created

        saved = _http_json(base + "/api/places", {"project": SANDBOX, "places": PLACES})
        assert saved.get("ok") is True and len(saved["places"]) == 3, saved

        lab = _http_json(base + "/api/labels", {"project": SANDBOX, "labels": [
            {"id": "m1", "text": "测试城", "preset": "city", "priority": 90,
             "points": [{"lon": 10.0, "lat": 5.0}]}]})
        assert lab.get("ok") is True, lab

        page_errors = []
        console_errors = []
        external = []

        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=EDGE, headless=True,
                                       args=["--disable-gpu", "--no-sandbox", "--use-gl=swiftshader"])
            pg = browser.new_page(viewport={"width": 1600, "height": 1000})
            pg.on("pageerror", lambda e: page_errors.append(str(e)[:300]))
            pg.on("console", lambda m: console_errors.append(m.text[:200]) if m.type == "error" else None)
            pg.on("request", lambda r: external.append(r.url) if not r.url.startswith(base) else None)
            pg.on("dialog", lambda d: d.accept())
            try:
                pg.goto(base + "/", wait_until="load")
                pg.wait_for_timeout(2500)

                # 切到沙盒工程（词条随工程加载）
                pg.evaluate("(n) => { const s = document.getElementById('projectSelect');"
                            " s.value = n; s.dispatchEvent(new Event('change')); }", SANDBOX)
                pg.wait_for_function("() => window.__studio && window.__studio.getWikiState()"
                                     " && window.__studio.getWikiState().places === 3", timeout=15000)

                # 标注刷新 + 地名图层打开
                pg.evaluate("() => { const c = document.getElementById('showLabelsPill');"
                            " if (c && !c.checked) { c.checked = true; c.dispatchEvent(new Event('change')); } }")
                pg.evaluate("() => window.__studio.refreshLabels()")
                pg.wait_for_timeout(1800)

                # ---------- 1. 浏览模式点地名开卡 + 手型光标 ----------
                bounds = pg.evaluate("() => window.__studio.getLabelBounds()")
                hit = [b for b in bounds if b["text"] == "测试城"]
                assert hit, "测试城 标注未命中: %s" % json.dumps(bounds, ensure_ascii=False)[:300]
                box = hit[0]
                rect = pg.evaluate("() => { const r = document.getElementById('map')"
                                   ".getBoundingClientRect(); return { x: r.x, y: r.y }; }")
                cx = rect["x"] + (box["x0"] + box["x1"]) / 2.0
                cy = rect["y"] + (box["y0"] + box["y1"]) / 2.0
                pg.mouse.move(cx, cy)
                pg.wait_for_timeout(500)
                assert "cursor-pointer" in pg.evaluate("() => document.getElementById('map').className"), \
                       "悬停绑定词条的地名未呈手型光标"
                pg.mouse.click(cx, cy)
                pg.wait_for_timeout(900)
                assert pg.locator("[data-testid='wiki-card']").is_visible(), "点击地名未弹出百科浮卡"
                assert pg.evaluate("() => window.__studio.getWikiState().card") is True
                assert "wiki-card-open" in pg.evaluate("() => document.body.className"), \
                       "百科浮卡未与当前探查互斥"
                assert pg.evaluate("() => { const r = document.getElementById('rightBar');"
                                   " return getComputedStyle(r).opacity; }") == "0", \
                       "百科浮卡打开时探查卡未收起"
                assert pg.evaluate("() => { const t = document.querySelector('.pw-title');"
                                   " return t ? t.textContent : ''; }") == "测试城"

                # 实时地理徽章：海拔已知，气候未算时优雅降级
                geo = pg.evaluate("() => { const g = document.querySelector('[data-testid=wiki-geo]');"
                                  " return g ? g.textContent.trim() : ''; }")
                assert "海拔" in geo and ("气候未算" in geo or "柯本气候" in geo), geo

                # ---------- 2. 点击空白地面切回探查 ----------
                pg.mouse.click(rect["x"] + 60, rect["y"] + 60)
                pg.wait_for_timeout(600)
                assert pg.evaluate("() => window.__studio.getWikiState().card") is False, \
                       "点击空白地面未关闭百科浮卡"

                # ---------- 3. 编辑模式严禁误弹 ----------
                pg.keyboard.press("2")
                pg.wait_for_timeout(600)
                assert "地形雕刻" in pg.evaluate("() => document.getElementById('modePillText').textContent")
                pg.mouse.click(cx, cy)
                pg.wait_for_timeout(700)
                assert pg.evaluate("() => window.__studio.getWikiState().card") is False, \
                       "编辑模式下误弹百科卡"
                pg.keyboard.press("Escape")
                pg.wait_for_timeout(400)
                pg.keyboard.press("1")
                pg.wait_for_timeout(600)
                assert "浏览查看" in pg.evaluate("() => document.getElementById('modePillText').textContent")

                # ---------- 4. 资料库 / 搜索 / 双向链接 / 返回栈 ----------
                pg.locator("[data-testid='btn-wiki']").click()
                pg.wait_for_timeout(800)
                assert pg.locator("[data-testid='wiki-library']").is_visible(), "资料库未打开"
                pg.fill("[data-testid='wiki-search']", "白脉")
                pg.wait_for_timeout(500)
                names = pg.evaluate("() => Array.from(document.querySelectorAll('.pw-item-name'))"
                                    ".map(e => e.textContent)")
                assert "白脉关" in names, names
                assert len(names) < 4, names   # 搜索确实收窄了目录树
                pg.fill("[data-testid='wiki-search']", "")
                pg.wait_for_timeout(400)
                pg.locator(".pw-item").filter(has_text="测试城").first.click()
                pg.wait_for_timeout(600)
                link = pg.locator(".pw-read-body .pw-wl").first
                assert link.count() > 0, "正文 [[双向链接]] 未解析"
                link.click()
                pg.wait_for_timeout(600)
                crumb = pg.evaluate("() => document.querySelector('.pw-read-crumb').textContent")
                assert "白脉关" in crumb, crumb
                pg.locator("[data-testid='wiki-back']").click()
                pg.wait_for_timeout(600)
                crumb2 = pg.evaluate("() => document.querySelector('.pw-read-crumb').textContent")
                assert "测试城" in crumb2, crumb2

                # ---------- 5. 新建词条 -> 持久化 ----------
                pg.locator("[data-testid='wiki-new']").click()
                pg.wait_for_timeout(700)
                assert pg.locator("[data-testid='wiki-editor']").is_visible(), "编辑器未打开"
                pg.fill("#edName", "沙盒新城")
                pg.fill("#edType", "城邑")
                pg.fill("#edLon", "5")
                pg.fill("#edLat", "5")
                pg.fill("#edSummary", "沙盒工程里新建的城。")
                pg.locator("[data-act='ed-save']").click()
                pg.wait_for_timeout(1200)
                after = _http_json(base + "/api/places?project=" + SANDBOX)
                assert any(p["name"] == "沙盒新城" for p in after["places"]), after
                pg.reload(wait_until="load")
                pg.wait_for_timeout(2500)
                pg.wait_for_function("() => window.__studio && window.__studio.getWikiState()"
                                     " && window.__studio.getWikiState().places >= 4", timeout=15000)

                # ---------- 6. 焦点在 Wiki 输入框内：全局快捷键必须被屏蔽 ----------
                pg.locator("[data-testid='btn-wiki']").click()
                pg.wait_for_timeout(700)
                pg.locator("[data-testid='wiki-search']").click()
                pg.wait_for_timeout(200)
                mode_before = pg.evaluate("() => document.getElementById('modePillText').textContent")
                cam_before = pg.evaluate("() => window.__studio.getCamera()")
                pg.keyboard.press("1")
                pg.keyboard.press("Tab")
                pg.keyboard.press(" ")
                pg.keyboard.press("f")
                pg.wait_for_timeout(700)
                assert pg.evaluate("() => document.getElementById('modePillText').textContent") == mode_before, \
                       "Wiki 输入框内按 1 仍切换了模式"
                assert pg.evaluate("() => document.body.classList.contains('ui-hidden')") is False, \
                       "Wiki 输入框内按 Tab 仍隐藏了界面"
                cam_after = pg.evaluate("() => window.__studio.getCamera()")
                assert abs(cam_after["scale"] - cam_before["scale"]) < 1e-6, \
                       "Wiki 输入框内按 F 仍执行了适应全图"

                # ---------- 7. 定位飞行 + 脉冲环：结束后静止态零帧 ----------
                pg.keyboard.press("Escape")
                pg.wait_for_timeout(400)
                pg.evaluate("() => window.__studio.openWikiCard('tc1')")
                pg.wait_for_timeout(700)
                assert pg.locator("[data-testid='wiki-card']").is_visible()
                pg.locator("[data-testid='wiki-locate']").click()
                pg.wait_for_timeout(300)
                assert pg.evaluate("() => window.__studio.getWikiState().animating") is True, \
                       "定位动画未启动"
                pg.wait_for_timeout(1600)
                assert pg.evaluate("() => window.__studio.getWikiState().animating") is False, \
                       "定位动画未在 1.2s 内结束"
                prev = -1
                stable = False
                for _ in range(40):
                    cur = pg.evaluate("() => window.__studio.getPerf().overlayRenders")
                    if cur == prev:
                        stable = True
                        break
                    prev = cur
                    pg.wait_for_timeout(250)
                assert stable, "动画结束后仍在持续重绘"
                r1 = pg.evaluate("() => window.__studio.getPerf().overlayRenders")
                pg.wait_for_timeout(1200)
                r2 = pg.evaluate("() => window.__studio.getPerf().overlayRenders")
                assert r2 == r1, "脉冲结束后静止态仍有帧: %s -> %s" % (r1, r2)

                # ---------- 8. 主题联动 ----------
                pg.locator("[data-testid='view-button-hypso']").click()
                pg.wait_for_timeout(1200)
                assert pg.evaluate("() => document.querySelector('.pw-root').getAttribute('data-theme')") == "light", \
                       "分层设色未切到 light 主题"
                pg.locator("[data-testid='view-button-sat']").click()
                pg.wait_for_timeout(1200)
                assert pg.evaluate("() => document.querySelector('.pw-root').getAttribute('data-theme')") == "dark", \
                       "仿卫星未切回 dark 主题"

                # ---------- 9. 1280x720 净空 ≥ 60% ----------
                pg.set_viewport_size({"width": 1280, "height": 720})
                pg.wait_for_timeout(900)
                pg.evaluate("() => window.__studio.openWikiCard('tc1')")
                pg.wait_for_timeout(800)
                assert pg.locator("[data-testid='wiki-card']").is_visible(), "净空测量时百科卡未打开"
                net = pg.evaluate("""() => {
                  const map = document.getElementById('map');
                  const r = map.getBoundingClientRect();
                  const cols = 96, rows = 54;
                  const wikiOpen = document.body.classList.contains('wiki-card-open');
                  const sel = wikiOpen ? '.pw-card, .pw-wiki' : '.pw-card, .pw-wiki, #rightBar';
                  const boxes = [];
                  document.querySelectorAll(sel).forEach(el => {
                    if (el.hidden) return;
                    const cs = getComputedStyle(el);
                    if (cs.display === 'none' || cs.opacity === '0') return;
                    const b = el.getBoundingClientRect();
                    if (b.width < 1 || b.height < 1) return;
                    boxes.push(b);
                  });
                  let free = 0, total = 0;
                  for (let i = 0; i < cols; i++) {
                    for (let j = 0; j < rows; j++) {
                      const x = r.left + (i + 0.5) * r.width / cols;
                      const y = r.top + (j + 0.5) * r.height / rows;
                      total++;
                      let covered = false;
                      for (const b of boxes) {
                        if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) { covered = true; break; }
                      }
                      if (!covered) free++;
                    }
                  }
                  return { free: free / total, boxes: boxes.length };
                }""")
                assert net["boxes"] >= 1, "净空测量未计入任何浮卡: %s" % net
                assert net["free"] >= 0.60, "1280x720 地图净空不足 60%%: %s" % net

                # ---------- 10. 零错误 / 零外网 ----------
                assert page_errors == [], page_errors
                assert console_errors == [], console_errors
                assert external == [], external
            finally:
                browser.close()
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
