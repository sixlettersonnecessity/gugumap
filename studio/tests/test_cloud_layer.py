# -*- coding: utf-8 -*-
"""卫星云雾层接入的单测（静态契约，不依赖浏览器）。"""
import re
from pathlib import Path

WEB = Path(__file__).resolve().parent.parent / "web"


def _read(name):
    return (WEB / name).read_text(encoding="utf-8")


def test_clouds_js_is_dependency_free_component_only():
    src = _read("clouds.js")
    assert "class SatelliteCloudLayer" in src
    assert "StudioClouds" in src
    # 零外部依赖：不得出现网络请求 / ES import / 外链
    assert "fetch(" not in src
    assert "XMLHttpRequest" not in src
    assert not re.search(r"^\s*import\s", src, re.M)
    assert "http://" not in src and "https://" not in src
    # 不得把 demo 的控制台 HTML / 地形烘焙搬进来
    for junk in ('id="panel"', 'id="veil"', 'id="hudFps"', "bakeTerrain", "drawGuides"):
        assert junk not in src
    # 两处最小扩展必须在：云影方向 + zoom 指标
    assert "shadowDir" in src
    assert "camera.zoom" in src or "cam.zoom" in src


def test_cloud_canvas_and_controls_are_wired():
    html = _read("index.html")
    assert 'id="cloudLayer"' in html
    assert 'id="showCloudsPill"' in html
    for cid in ("cloudCoverage", "cloudOpacity", "cloudSpeed", "cloudShadow", "cloudTabMode"):
        assert 'id="%s"' % cid in html
    assert 'src="/static/clouds.js"' in html
    css = _read("styles.css")
    assert "#cloudLayer" in css
    assert "#cloudLayer,#glTerrain" not in css  # 云层默认隐藏
    m = re.search(r"#glTerrain,#overlay2d,#cloudLayer(?:,#overlayTop)?\{([^}]*)\}", css)
    assert m and "pointer-events:none" in m.group(1)


def test_dirty_flag_discipline_is_preserved():
    js = _read("app.js")
    m = re.search(r"function cloudStartLoop\(\)\s*\{(.*?)\n  \}", js, re.S)
    assert m, "cloudStartLoop not found"
    body = m.group(1)
    # 云层 rAF 回调绝不触发地图重绘（地形 WebGL2 / Canvas2D 矢量）
    assert "requestRender(" not in body
    assert "requestAnimationFrame" in body
    # 停止条件齐全：未勾选 / 暂停 / Tab 隐藏 / zoomFade 淡出至 0%
    for token in ("App.clouds.enabled", "App.clouds.paused", "App.clouds.hiddenByUi", "fadeEnd"):
        assert token in js, token
    # 相机换算与东西经周期平铺
    assert "cloudCamera" in js
    assert "period" not in js  # 周期性噪声在组件内，编辑器侧不做重复噪声
    # 导出 PNG 仅在云雾开启时合成云层
    assert "exportCurrentViewPng" in js
    assert "App.clouds.enabled && cl" in js