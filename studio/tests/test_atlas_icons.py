# -*- coding: utf-8 -*-
"""test_atlas_icons — 古典舆图 SVG 图标与装饰套件（XUZHI-ICONS-001）

校验点：
  1. atlas_icons.js 为合法 ES module，含 14 枚图标 + 4 件装饰，且无全画幅黑底板
  2. 无任何外网引用（仅允许 SVG 命名空间）
  3. ATTRIBUTION.md 归档存在，含 CC BY 3.0 / CC0 完整署名
  4. icon_renderer.js：主题进缓存键、LRU 上限、密度分层、位图就绪按批次只通知一次
     （绝不 rAF 轮询 / setInterval 轮询）
  5. index.html / app.js / server.py / core.labels.py 接线完整
"""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

STUDIO = Path(__file__).resolve().parent.parent
WEB = STUDIO / "web"
ATLAS = WEB / "atlas_icons.js"
RENDERER = WEB / "icon_renderer.js"
ATTRIB = STUDIO / "third_party" / "atlas_icons" / "ATTRIBUTION.md"

ICON_KEYS = ["capital", "city", "town", "port", "fort", "temple", "nomad",
             "pass", "mine", "lumber", "farm", "battle", "disaster", "bookmark"]
DECOR_KEYS = ["compass_rose", "diamond_divider", "corner_ornament", "cartouche_frame"]


def _find_node():
    cand = shutil.which("node")
    if cand:
        return cand
    try:
        import playwright  # noqa: F401
        base = Path(playwright.__file__).resolve().parent / "driver"
        for name in ("node.exe", "node"):
            p = base / name
            if p.exists():
                return str(p)
    except Exception:
        pass
    return None


def _node_module_stats():
    """用 node --input-type=module 真实导入图标源，统计条目并查黑底板。"""
    node = _find_node()
    if not node:
        pytest.skip("node not available")
    uri = ATLAS.resolve().as_uri()
    code = (
        "import('%s').then(m=>{const i=m.ATLAS_ICONS||{},d=m.ATLAS_DECOR||{};"
        "const all=Object.values(i).concat(Object.values(d)).join('|');"
        "console.log('__RESULT__'+JSON.stringify({icons:Object.keys(i),decor:Object.keys(d),"
        "black:all.indexOf('M0 0h512v512H0z')>=0,rect:all.indexOf('<rect')>=0,"
        "ext:(all.match(/https?:[^"'"'"'\\s]*/g)||[])}));})"
        ".catch(e=>{console.error(String(e&&e.stack||e));process.exit(3)})" % uri
    )
    proc = subprocess.run([node, "--input-type=module", "-e", code],
                          capture_output=True, text=True, timeout=120)
    assert proc.returncode == 0, proc.stderr[-2000:]
    lines = [l for l in proc.stdout.splitlines() if l.startswith("__RESULT__")]
    assert lines, proc.stdout[-2000:] + proc.stderr[-2000:]
    return json.loads(lines[-1][len("__RESULT__"):])


HARNESS = r"""
const modPath = process.argv[2];
const IMAGES = [];
global.Image = function () {
  const img = { onload: null, onerror: null, naturalWidth: 0, complete: false };
  IMAGES.push(img);
  Object.defineProperty(img, 'src', {
    set: function (v) { img._src = v; },
    get: function () { return img._src; }
  });
  return img;
};
const api = require(modPath);
const out = { failures: [] };
function ok(cond, msg) { if (!cond) out.failures.push(msg); }

ok(api && Array.isArray(api.ICON_KEYS) && api.ICON_KEYS.length === 14, 'ICON_KEYS must hold 14 entries');
ok(Array.isArray(api.DECOR_KEYS) && api.DECOR_KEYS.length === 4, 'DECOR_KEYS must hold 4 entries');
ok(typeof global.StudioIconRenderer === 'object', 'window.StudioIconRenderer export missing');

const fake = {};
for (const k of api.ICON_KEYS) {
  fake[k] = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="currentColor">' +
            '<path fill="currentColor" d="M10 10H90V90H10Z"/></svg>';
}
const fakeDecor = {};
for (const k of api.DECOR_KEYS) {
  fakeDecor[k] = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="currentColor" stroke="currentColor">' +
                  '<circle cx="50" cy="50" r="48"/></svg>';
}
api.setIcons(fake, fakeDecor);

/* 主题必须进入缓存键：亮 / 暗各一份 */
const a = api.getIcon('city', 'dark', 18);
const b = api.getIcon('city', 'light', 18);
ok(a && b && a !== b, 'theme must split the bitmap cache');
ok(a && a.theme === 'dark' && b && b.theme === 'light', 'entry must remember its theme');
ok(api.getIcon('city', 'dark', 18) === a, 'same key must reuse the cached entry');

/* currentColor 必须被替换成主题墨色 / 描边色 */
ok(a.fill.img.src.indexOf('currentColor') < 0, 'currentColor must be replaced by the theme ink');
const inkSvg = decodeURIComponent(a.fill.img.src);
ok(inkSvg.indexOf(api.THEMES.dark.ink) >= 0, 'theme ink colour missing in the bitmap');
ok(a.rim && decodeURIComponent(a.rim.img.src).indexOf(api.THEMES.dark.rim) >= 0,
   'theme rim colour missing in the bitmap');
const lightSvg = decodeURIComponent(b.fill.img.src);
ok(lightSvg.indexOf(api.THEMES.light.ink) >= 0, 'light theme ink colour missing');

/* 密度分层：低倍率只显主要点位，拉近渐显 */
ok(api.tierAlpha('capital', 1) === 1, 'tier-1 icons must always show');
ok(api.tierAlpha('bookmark', 1) === 1, 'tier-1 icons must always show');
ok(api.tierAlpha('town', 1) === 0, 'tier-2 icons must stay hidden at low zoom');
ok(api.tierAlpha('town', 4.2) === 1, 'tier-2 icons must show when zoomed in');
ok(api.tierAlpha('pass', 2) === 0, 'tier-3 icons must stay hidden at mid zoom');
ok(api.tierAlpha('pass', 4.2) === 1, 'tier-3 icons must show when zoomed in');
ok(api.tierAlpha('nope', 9) === 0, 'unknown icon key must never show');

setTimeout(function () {
  let ready = 0;
  api.onReady(function () { ready++; });
  for (const img of IMAGES) {
    img.complete = true; img.naturalWidth = 36;
    if (img.onload) img.onload();
  }
  setTimeout(function () {
    ok(ready === 1, 'one bitmap batch must notify once, got ' + ready);
    for (let i = 0; i < 500; i++) api.getIcon('city', 'dark', (i % 60) + 8);
    ok(api.cacheSize() <= 320, 'LRU cap must hold, got ' + api.cacheSize());
    console.log('__RESULT__' + JSON.stringify(out));
  }, 40);
}, 15);
"""


def _run_harness(tmp_path):
    node = _find_node()
    if not node:
        pytest.skip("node not available for the JS behaviour harness")
    script = tmp_path / "icons_harness.js"
    script.write_text(HARNESS, encoding="utf-8")
    proc = subprocess.run([node, str(script), str(RENDERER)],
                          capture_output=True, text=True, timeout=120)
    assert proc.returncode == 0, proc.stderr[-2000:]
    lines = [l for l in proc.stdout.splitlines() if l.startswith("__RESULT__")]
    assert lines, proc.stdout[-2000:] + proc.stderr[-2000:]
    return json.loads(lines[-1][len("__RESULT__"):])


# ---------------------------------------------------------------- 资产层


def test_atlas_icons_entries_and_no_black_plate():
    """14 枚图标 + 4 件装饰齐全，且无 M0 0h512v512H0z 全画幅黑底板。"""
    assert ATLAS.exists(), "studio/web/atlas_icons.js missing"
    src = ATLAS.read_text(encoding="utf-8")
    assert "export const ATLAS_ICONS" in src
    assert "export const ATLAS_DECOR" in src
    stats = _node_module_stats()
    assert sorted(stats["icons"]) == sorted(ICON_KEYS), stats["icons"]
    assert sorted(stats["decor"]) == sorted(DECOR_KEYS), stats["decor"]
    assert stats["black"] is False, "全画幅黑底板残留"
    assert stats["rect"] is False, "图标内不得含整幅 rect 底板"
    assert "M0 0h512v512H0z" not in src


def test_atlas_icons_has_no_external_reference():
    """除 SVG 命名空间外不得有任何外网引用。"""
    src = ATLAS.read_text(encoding="utf-8")
    stats = _node_module_stats()
    for url in stats["ext"]:
        assert url == "http://www.w3.org/2000/svg", "外网引用：%s" % url
    assert "fetch(" not in src
    assert "XMLHttpRequest" not in src
    assert "//cdn" not in src


def test_attribution_is_archived():
    """署名清单归档：CC BY 3.0 三位作者 + Mapbox Maki CC0。"""
    assert ATTRIB.exists(), "studio/third_party/atlas_icons/ATTRIBUTION.md missing"
    txt = ATTRIB.read_text(encoding="utf-8")
    for token in ("Delapouite", "Lorc", "Carl Olsen", "CC BY 3.0", "Mapbox", "CC0"):
        assert token in txt, "署名缺少：%s" % token
    assert "Game-icons.net" in txt


def test_demo_and_fetcher_are_not_shipped():
    """演示页与抓取脚本不得进入运行时目录。"""
    assert not (WEB / "atlas_icons_demo.html").exists()
    assert not (WEB / "fetch_and_unify_icons.py").exists()


# ---------------------------------------------------------------- 前端模块层


def test_icon_renderer_contract(tmp_path):
    """缓存键含主题、LRU 上限、密度分层、就绪按批次只通知一次。"""
    res = _run_harness(tmp_path)
    assert res["failures"] == [], res["failures"]


def test_icon_renderer_has_no_polling_loop():
    """只允许 onload 触发一次通知：严禁 rAF / setInterval 轮询。"""
    src = RENDERER.read_text(encoding="utf-8")
    assert "requestAnimationFrame" not in src
    assert "setInterval" not in src
    assert "setTimeout(flush, 0)" in src
    assert "window.StudioIconRenderer" in src
    node = _find_node()
    if node:
        proc = subprocess.run([node, "--check", str(RENDERER)],
                              capture_output=True, text=True, timeout=60)
        assert proc.returncode == 0, proc.stderr[-1500:]


# ---------------------------------------------------------------- 接线层


def test_frontend_wiring():
    html = (WEB / "index.html").read_text(encoding="utf-8")
    app = (WEB / "app.js").read_text(encoding="utf-8")
    assert "/static/icon_renderer.js" in html
    for tid in ("toggle-icons", "bookmark-icon", "label-icon", "export-decor"):
        assert tid in html, "前端缺少控件：%s" % tid
    for eid in ("showIconsPill", "bookmarkIcon", "labelIcon", "exportDecorCheck",
                "probeDivider", "galleryDivider", "compassRose"):
        assert eid in html, "前端缺少节点：%s" % eid
    assert "/static/atlas_icons.js" in app
    assert "StudioIconRenderer" in app
    assert "drawExportDecor" in app
    assert "ATLAS_ICON_KEYS" in app
    assert "iconsApplyDecor" in app
    # 指南针玫瑰改为装饰资产 + 保留正北标识
    assert "compass_rose" in app
    assert "diamond_divider" in app
    assert "cartouche_frame" in app


def test_labels_store_icon_field():
    """labels.json：icon 三态（缺失 / null / 指定），非法图标直接拒绝。"""
    import sys
    if str(STUDIO) not in sys.path:
        sys.path.insert(0, str(STUDIO))
    from core import labels as L
    assert set(L.LABEL_ICONS) == set(ICON_KEYS)
    base = {"id": "x1", "text": "测试", "preset": "city", "points": [{"lon": 1.0, "lat": 2.0}]}
    rec = L.validate_label(dict(base))
    assert "icon" not in rec, "缺省不得写入 icon 键（否则会被当作显式无图标）"
    rec = L.validate_label(dict(base, icon="city"))
    assert rec["icon"] == "city"
    rec = L.validate_label(dict(base, icon=None))
    assert rec["icon"] is None
    with pytest.raises(ValueError):
        L.validate_label(dict(base, icon="nope"))


def test_server_static_mime_and_bookmark_icon():
    """静态 .js 必须以 JS MIME 返回（否则 ES module 被浏览器拒绝）；书签 icon 需落盘。"""
    import sys
    if str(STUDIO) not in sys.path:
        sys.path.insert(0, str(STUDIO))
    import server
    assert "javascript" in server.STATIC_MIME[".js"]
    assert "text/css" in server.STATIC_MIME[".css"]
    src = (STUDIO / "server.py").read_text(encoding="utf-8")
    assert '"icon": icon' in src
    assert 'action == "icon"' in src
