# -*- coding: utf-8 -*-
"""test_curved_labels_flip_and_dirty_flag

弧形标注引擎的行为单测（XUZHI-LABELS-001）：

  1. 右->左 路径自动正向翻转，字形不倒字（每个字形的屏幕旋转 cos > 0）
  2. alpha 过渡在 ~300ms 内收敛，之后稳态不再产生过渡（上层即可停止调度重绘）
  3. instant 模式（PNG 导出 / headless 截图）直接按目标 alpha 绘制，不截半透明帧
  4. app.js 侧的脏标记纪律：只有存在过渡标签时才短期调度 rAF，且有硬上限

前端模块是 classic script（无构建），用 node 直接加载并以桩 DOM 驱动。
"""
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

STUDIO = Path(__file__).resolve().parent.parent
WEB = STUDIO / "web"
MODULE = WEB / "curved_labels.js"

HARNESS = r"""
const modPath = process.argv[2];
let NOW = 1000;
Object.defineProperty(global, 'performance', {
  value: { now: function () { return NOW; } },
  configurable: true, writable: true
});

const GLYPHS = [];
function makeCtx() {
  const st = { tx: 0, ty: 0, rot: 0, stack: [] };
  const ctx = {
    font: '', textAlign: '', textBaseline: '', lineJoin: '', miterLimit: 0,
    globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1,
    save: function () { st.stack.push({ tx: st.tx, ty: st.ty, rot: st.rot, alpha: ctx.globalAlpha }); },
    restore: function () {
      const s = st.stack.pop();
      if (s) { st.tx = s.tx; st.ty = s.ty; st.rot = s.rot; ctx.globalAlpha = s.alpha; }
    },
    translate: function (x, y) { st.tx += x; st.ty += y; },
    rotate: function (a) { st.rot += a; },
    measureText: function (ch) { return { width: 12 }; },
    fillText: function (ch, x, y) {
      GLYPHS.push({ ch: ch, x: st.tx + x, y: st.ty + y, rot: st.rot, alpha: ctx.globalAlpha, stroke: false });
    },
    strokeText: function (ch, x, y) {
      GLYPHS.push({ ch: ch, x: st.tx + x, y: st.ty + y, rot: st.rot, alpha: ctx.globalAlpha, stroke: true });
    },
    beginPath: function () {}, moveTo: function () {}, lineTo: function () {},
    arc: function () {}, closePath: function () {}, stroke: function () {},
    fill: function () {}, setLineDash: function () {}, strokeRect: function () {},
    rect: function () {}, clip: function () {}
  };
  return ctx;
}
global.document = {
  createElement: function () {
    return { getContext: function () { return makeCtx(); } };
  }
};

const api = require(modPath);
const CurvedLabelLayer = api.CurvedLabelLayer;
const ctx = makeCtx();
const failures = [];
function check(name, cond, extra) {
  if (!cond) failures.push(name + (extra ? (' :: ' + extra) : ''));
}
const identity = { project: function (x, y) { return { x: x, y: y }; }, zoom: 1 };

/* ---------- A. 右 -> 左 路径自动正向翻转，不倒字 ---------- */
const layer = new CurvedLabelLayer({ theme: 'light' });
layer.setLabels([{ id: 'r1', text: '测试河名', preset: 'river', priority: 50, minZoom: 1,
  points: [{ x: 320, y: 120 }, { x: 240, y: 130 }, { x: 160, y: 140 }] }]);
GLYPHS.length = 0;
layer.draw(ctx, 800, 600, identity);
check('flip_count_is_one', layer.flipCount === 1, 'flipCount=' + layer.flipCount);
const drawn = GLYPHS.filter(function (g) { return !g.stroke; });
check('glyphs_are_drawn', drawn.length >= 4, 'drawn=' + drawn.length);
let allForward = true, rmin = 0, rmax = 0;
for (const g of drawn) {
  if (Math.cos(g.rot) <= 0) allForward = false;
  rmin = Math.min(rmin, g.rot); rmax = Math.max(rmax, g.rot);
}
check('no_upside_down_glyphs', allForward, 'rot=' + rmin.toFixed(3) + '..' + rmax.toFixed(3));
let monotonic = true;
for (let i = 1; i < drawn.length; i++) {
  if (drawn[i].x < drawn[i - 1].x - 0.001) monotonic = false;
}
check('glyphs_read_left_to_right', monotonic);
check('text_not_mirrored', drawn.map(function (g) { return g.ch; }).join('') === '测试河名',
  drawn.map(function (g) { return g.ch; }).join(''));

/* 正向路径不触发翻转 */
const layerL = new CurvedLabelLayer({ theme: 'light' });
layerL.setLabels([{ id: 'r2', text: '正向河名', preset: 'river', priority: 50, minZoom: 1,
  points: [{ x: 160, y: 140 }, { x: 240, y: 130 }, { x: 320, y: 120 }] }]);
GLYPHS.length = 0;
layerL.draw(ctx, 800, 600, identity);
check('no_flip_for_left_to_right', layerL.flipCount === 0, 'flipCount=' + layerL.flipCount);

/* ---------- B. alpha 过渡收敛后稳态（上层据此停止调度重绘） ---------- */
const layerT = new CurvedLabelLayer({ theme: 'light' });
layerT.setLabels([{ id: 'c1', text: '测试城', preset: 'city', priority: 60, minZoom: 1,
  points: [{ x: 200, y: 200 }] }]);
NOW = 2000;
layerT.draw(ctx, 800, 600, identity);
check('transitioning_after_first_draw', layerT.transitioning === true);
let frames = 0;
while (layerT.transitioning && frames < 200) {
  NOW += 16; frames++;
  layerT.draw(ctx, 800, 600, identity);
}
check('transition_settles', layerT.transitioning === false, 'frames=' + frames);
check('transition_within_300ms', frames <= 20, 'frames=' + frames + ' (~' + Math.round(frames * 16) + 'ms)');
NOW += 16;
layerT.draw(ctx, 800, 600, identity);
check('steady_state_stays_settled', layerT.transitioning === false);

/* ---------- C. instant 模式：导出 / headless 截图按目标 alpha 即时绘制 ---------- */
const layerI = new CurvedLabelLayer({ theme: 'dark', instant: true });
layerI.setLabels([{ id: 'c2', text: '导出城', preset: 'city', priority: 60, minZoom: 1,
  points: [{ x: 300, y: 300 }] }]);
GLYPHS.length = 0;
layerI.draw(ctx, 800, 600, identity);
const alphas = GLYPHS.filter(function (g) { return !g.stroke; }).map(function (g) { return g.alpha; });
check('instant_alpha_is_full', alphas.length > 0 && alphas.every(function (a) { return a >= 0.999; }),
  JSON.stringify(alphas));
check('instant_not_transitioning', layerI.transitioning === false);

/* ---------- D. 模块契约 ---------- */
check('catmullRom_exported', typeof api.catmullRom === 'function');
check('arcTable_exported', typeof api.arcTable === 'function');
check('pointAt_exported', typeof api.pointAt === 'function');
check('six_presets', api.PRESETS.length === 6, 'n=' + api.PRESETS.length);
check('snapAlpha_settles', (function () {
  const l = new CurvedLabelLayer({});
  l.setLabels([{ id: 'z', text: 'Z', preset: 'city', points: [{ x: 10, y: 10 }] }]);
  l.draw(ctx, 400, 300, identity);
  l.snapAlpha();
  return l.transitioning === false;
})());

console.log('__RESULT__' + JSON.stringify({ failures: failures, frames: frames }));
"""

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


def _run_harness(tmp_path):
    node = _find_node()
    if not node:
        pytest.skip("node not available for the JS behaviour harness")
    script = tmp_path / "harness.js"
    script.write_text(HARNESS, encoding="utf-8")
    proc = subprocess.run([node, str(script), str(MODULE)],
                          capture_output=True, text=True, timeout=120)
    assert proc.returncode == 0, proc.stderr[-2000:]
    line = [l for l in proc.stdout.splitlines() if l.startswith("__RESULT__")]
    assert line, proc.stdout[-2000:] + proc.stderr[-2000:]
    return json.loads(line[-1][len("__RESULT__"):])


def test_module_is_dependency_free_and_syntax_clean():
    assert MODULE.exists()
    src = MODULE.read_text(encoding="utf-8")
    assert "class CurvedLabelLayer" in src
    assert "StudioCurvedLabels" in src
    assert "fetch(" not in src
    assert "XMLHttpRequest" not in src
    assert not re.search(r"^\s*import\s", src, re.M)
    assert "http://" not in src and "https://" not in src
    # 不得搬入 demo 的演示底图 / 控制台 / 硬编码假地名
    for junk in ('id="panel"', 'id="hudFps"', 'drawGuides', 'bakeTerrain'):
        assert junk not in src
    node = _find_node()
    if node:
        proc = subprocess.run([node, "--check", str(MODULE)],
                              capture_output=True, text=True, timeout=60)
        assert proc.returncode == 0, proc.stderr[-1500:]


def test_curved_labels_flip_and_dirty_flag(tmp_path):
    """右->左 自动正向翻转不倒字 + 过渡完成后稳态停止重绘。"""
    res = _run_harness(tmp_path)
    assert res["failures"] == [], res["failures"]
    assert res["frames"] <= 20, res


def test_app_side_dirty_flag_is_bounded():
    """app.js：只有存在过渡标签时才短期调度 rAF，且有硬上限；稳态零空转。"""
    js = (WEB / "app.js").read_text(encoding="utf-8")
    m = re.search(r"function labelsAfterDraw\(\) \{(.*?)\n  \}", js, re.S)
    assert m, "labelsAfterDraw not found"
    body = m.group(1)
    assert "!layer.transitioning" in body
    assert "labelsKick" in body
    k = re.search(r"function labelsKick\(\) \{(.*?)\n  \}", js, re.S)
    assert k, "labelsKick not found"
    kb = k.group(1)
    assert "requestAnimationFrame" in kb
    assert "layer.transitioning" in kb
    assert "performance.now() - t0 < 400" in kb, "过渡重绘必须有硬上限"
    assert "snapAlpha" in kb
    # 标注专属 rAF 只允许出现在 labelsKick 内部（稳态不存在常驻循环）
    section = js[js.index("/* ---------------- 弧形地名与河山标注"):js.index("function exportCurrentViewPng()")]
    kick_start = section.index("function labelsKick()")
    kick_end = section.index("function labelsDrawPreview(")
    for m in re.finditer(r"requestAnimationFrame", section):
        assert kick_start < m.start() < kick_end, "标注 rAF 出现在 labelsKick 之外"
    assert js.count("App.labels.raf = requestAnimationFrame(tick)") == 2
    # 渲染主循环不得直接申请标注 rAF
    assert "labelsKick()" in js
