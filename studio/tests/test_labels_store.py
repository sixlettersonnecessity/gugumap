# -*- coding: utf-8 -*-
"""弧形地名标注存储 / 汇聚单测（XUZHI-LABELS-001）。

覆盖：
  · labels.json 读写往返；空工程目录优雅返回 []
  · 非法预设 / 非法来源 / 空坐标 / 越界坐标 一律拦截（绝不静默通过）
  · 已命名河流（tier 1/2，过滤 d8_0313 / D8·干流001 类自动编号）-> river 弧形标注
  · 书签 -> city 水平标注
  · 手动标注落盘后与自动条目共存

全部写临时沙盒工程（tmp_path），绝不触碰正式工程目录。
"""
import json

import pytest

from core import labels as L


def _river(rid, name, tier=1, coords=None, source_type="auto_d8"):
    coords = coords or [[0.0, 0.0], [1.0, 1.0]]
    return {
        "type": "Feature",
        "geometry": {"type": "LineString", "coordinates": coords},
        "properties": {
            "river_id": rid,
            "name": name,
            "tier": tier,
            "width_scale": 1.0,
            "source_type": source_type,
        },
    }


def _rivers():
    return {"type": "FeatureCollection", "features": [
        _river("r_auto", "D8·干流001", 1),
        _river("r_auto2", "d8_0313", 2),
        _river("r_named", "哈特", 1, [[10.0, 20.0], [12.0, 21.5], [14.0, 23.0]]),
        _river("r_t3", "无名细流", 3),
    ]}


def _manual():
    return {"id": "m1", "text": "白脉山脉", "subtext": "BAIMAI RANGE",
            "preset": "mountain", "priority": 55, "min_zoom": 1.0,
            "points": [{"lon": 10.5, "lat": -3.25}, {"lon": 12.0, "lat": -2.0}],
            "source": "manual"}


# ---------------------------------------------------------------- 读写
def test_empty_project_dir_returns_empty_list(tmp_path):
    d = tmp_path / "empty"
    d.mkdir()
    assert L.read_labels(d) == []
    assert not L.labels_file(d).exists()


def test_write_read_roundtrip(tmp_path):
    L.write_labels(tmp_path, [L.validate_label(_manual())])
    got = L.read_labels(tmp_path)
    assert len(got) == 1
    assert got[0]["text"] == "白脉山脉"
    assert got[0]["subtext"] == "BAIMAI RANGE"
    assert got[0]["preset"] == "mountain"
    assert got[0]["points"][0] == {"lon": 10.5, "lat": -3.25}
    doc = json.loads(L.labels_file(tmp_path).read_text(encoding="utf-8"))
    assert doc["schema_version"] == L.SCHEMA_LABELS
    assert len(doc["labels"]) == 1


def test_broken_records_are_skipped_not_fatal(tmp_path):
    L.write_labels(tmp_path, [{"id": "bad", "text": "坏", "preset": "volcano",
                               "points": [{"lon": 0, "lat": 0}]}])
    assert L.read_labels(tmp_path) == []


# ---------------------------------------------------------------- 校验拦截
@pytest.mark.parametrize("rec", [
    {"id": "x", "text": "火山", "preset": "volcano", "points": [{"lon": 0, "lat": 0}]},
    {"id": "x", "text": "火山", "preset": "", "points": [{"lon": 0, "lat": 0}]},
    {"id": "x", "text": "空来源", "preset": "region", "source": "import",
     "points": [{"lon": 0, "lat": 0}]},
    {"id": "", "text": "无名", "preset": "region", "points": [{"lon": 0, "lat": 0}]},
    {"id": "x", "text": "", "preset": "region", "points": [{"lon": 0, "lat": 0}]},
    {"id": "x", "text": "空坐标", "preset": "region", "points": []},
    {"id": "x", "text": "无坐标", "preset": "region"},
    {"id": "x", "text": "坏坐标", "preset": "region", "points": [{"lon": "abc", "lat": 0}]},
    {"id": "x", "text": "缺经度", "preset": "region", "points": [{"lat": 0}]},
    {"id": "x", "text": "越界经度", "preset": "region", "points": [{"lon": 200, "lat": 0}]},
    {"id": "x", "text": "越界纬度", "preset": "region", "points": [{"lon": 0, "lat": 95}]},
    {"id": "x", "text": "非法缩放", "preset": "region", "min_zoom": 900,
     "points": [{"lon": 0, "lat": 0}]},
])
def test_invalid_records_are_rejected(rec):
    with pytest.raises(ValueError):
        L.validate_label(rec)


def test_valid_record_is_normalised():
    out = L.validate_label({"id": " x ", "text": " 白脉 ", "preset": "MOUNTAIN",
                             "priority": 900, "min_zoom": 2,
                             "points": [{"lon": 1.23456789, "lat": -2.0}]})
    assert out["id"] == "x"
    assert out["text"] == "白脉"
    assert out["preset"] == "mountain"
    assert out["priority"] == 100
    assert out["min_zoom"] == 2.0
    assert out["points"][0] == {"lon": 1.234568, "lat": -2.0}


# ---------------------------------------------------------------- 自动汇聚
def test_only_readable_tier12_rivers_become_labels(make_world):
    proj = make_world(name="labels_world", w=96, h=54, rivers=_rivers())
    out = L.collect_labels(proj)
    ids = [x["id"] for x in out]
    assert "auto_river__r_named" in ids
    assert "auto_river__r_auto" not in ids      # D8·干流001 自动编号
    assert "auto_river__r_auto2" not in ids     # d8_0313 自动编号
    assert "auto_river__r_t3" not in ids        # tier 3 不进标注
    named = [x for x in out if x["id"] == "auto_river__r_named"][0]
    assert named["preset"] == "river"
    assert named["source"] == "auto_river"
    assert len(named["points"]) >= 2
    assert named["priority"] > 50


def test_bookmarks_become_city_labels(make_world):
    proj = make_world(name="bm_world", w=96, h=54)
    proj.save_bookmarks({"schema_version": 1, "bookmarks": [
        {"id": "bm1", "name": "王都", "lon": 12.5, "lat": -3.0},
        {"id": "bm2", "name": "", "lon": 1.0, "lat": 1.0},
    ]})
    out = L.collect_labels(proj)
    bm = [x for x in out if x["source"] == "bookmark"]
    assert len(bm) == 1
    assert bm[0]["preset"] == "city"
    assert bm[0]["text"] == "王都"
    assert bm[0]["points"] == [{"lon": 12.5, "lat": -3.0}]


def test_manual_labels_are_persisted_and_merged_with_auto(make_world):
    proj = make_world(name="save_world", w=96, h=54, rivers=_rivers())
    out = L.save_manual_labels(proj, [_manual()])
    assert any(x["id"] == "m1" and x["source"] == "manual" for x in out)
    assert any(x["source"] == "auto_river" for x in out)
    assert L.labels_file(proj.path).exists()
    again = L.collect_labels(proj)
    assert any(x["id"] == "m1" for x in again)
    doc = json.loads(L.labels_file(proj.path).read_text(encoding="utf-8"))
    assert {x["source"] for x in doc["labels"]} == {"manual", "auto_river"}


def test_save_rejects_invalid_manual_payload(make_world):
    proj = make_world(name="bad_world", w=96, h=54)
    with pytest.raises(ValueError):
        L.save_manual_labels(proj, [{"id": "x", "text": "坏", "preset": "volcano",
                                     "points": [{"lon": 0, "lat": 0}]}])
    with pytest.raises(ValueError):
        L.save_manual_labels(proj, [{"id": "x", "text": "坏", "preset": "region",
                                     "points": []}])
    assert not L.labels_file(proj.path).exists()


def test_labels_file_is_not_a_contract_required_file(make_world):
    """labels.json 属于 studio 自有存储，不进 Contract v1.0 必需文件清单。"""
    from core.project import REQUIRED_PROJECT_FILES
    proj = make_world(name="contract_world", w=64, h=36)
    L.save_manual_labels(proj, [_manual()])
    assert "labels.json" not in REQUIRED_PROJECT_FILES
    assert L.labels_file(proj.path).name == "labels.json"
