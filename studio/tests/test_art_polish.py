# -*- coding: utf-8 -*-
"""test_art_polish — 图层层级 / 就地编辑 / 城邦矢量 / 河名去重（XUZHI-ART-POLISH-001）"""
import sys
from pathlib import Path

import pytest

STUDIO = Path(__file__).resolve().parent.parent
WEB = STUDIO / "web"


def _core():
    if str(STUDIO) not in sys.path:
        sys.path.insert(0, str(STUDIO))
    from core import labels as L
    return L


def test_labels_layer_above_clouds():
    """标注与图标层必须位于云层之上（云不挡地名）。"""
    html = (WEB / "index.html").read_text(encoding="utf-8")
    assert html.index('id="cloudLayer"') < html.index('id="overlayTop"'), "overlayTop 必须排在 cloudLayer 之后"
    css = (WEB / "styles.css").read_text(encoding="utf-8")
    assert "#overlayTop" in css


def test_app_wiring():
    app = (WEB / "app.js").read_text(encoding="utf-8")
    assert "function drawTownCity" in app, "缺少中世纪城邦矢量绘制"
    assert "destination-out" in app, "缺少云层边缘羽化（顶边横缝）"
    assert "function labelsHitAt" in app
    assert "function openLabelEditor" in app
    assert "$('overlayTop')" in app
    assert "label-edit-card" in (WEB / "styles.css").read_text(encoding="utf-8")
    # 城邦近景阈值降到 8x
    assert "var near = zoom >= 8;" in app


def test_machine_river_names_filtered():
    """纯机器编号河名 / 单字碎河名默认不绘制。"""
    L = _core()
    for junk in ("手绘河 586", "手绘河586", "手绘河", "d8_0313", "D8·干流001", "123", "河", "溪"):
        assert L.is_readable_river_name(junk) is False, junk
    for ok in ("哈特河", "白脉河", "莱茵河", "多瑙河"):
        assert L.is_readable_river_name(ok) is True, ok


def test_label_size_field():
    L = _core()
    base = {"id": "a", "text": "T", "preset": "city", "points": [{"lon": 1.0, "lat": 2.0}]}
    assert "size" not in L.validate_label(dict(base))
    assert L.validate_label(dict(base, size=1.2))["size"] == 1.2
    with pytest.raises(ValueError):
        L.validate_label(dict(base, size=9))


def test_same_place_dedupe():
    """同名同位点只保留一条（书签与手工标注不重复出图标）。"""
    L = _core()
    a = {"text": "长溪港", "points": [{"lon": 36.7, "lat": 17.4}]}
    b = {"text": "长溪港", "points": [{"lon": 36.7, "lat": 17.4}]}
    c = {"text": "长溪港", "points": [{"lon": 39.5, "lat": 17.0}]}
    assert L._same_place(a, b) is True
    assert L._same_place(a, c) is False
