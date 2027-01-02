# -*- coding: utf-8 -*-
"""地点百科词条接口测试（XUZHI-WIKI-001）。

覆盖：
  · GET /api/places：文件缺失时优雅返回 [] 空态
  · POST /api/places：原子写入（tmp + rename，无残file）后返回更新列表，读回一致
  · 非法输入拦截：缺 id / name / tier_type、经纬度越界、类型错误、重复 id 一律 400 且不落盘
  · 单条 upsert（place）保留其它词条
  · places_lore.json 不属于 Contract v1.0 必需文件

全部写临时沙盒工程（tmp_path），绝不触碰正式工程目录。
"""
import json
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pytest

import server as S
from core import project as P

PROJ = "a_places_api"


def _http_json(url, timeout=30):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _post_json(url, payload, timeout=30):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _place(pid="p1", name="王都", tier="city", lon=12.5, lat=-3.0, **kw):
    rec = {"id": pid, "name": name, "tier_type": tier, "lon": lon, "lat": lat}
    rec.update(kw)
    return rec


@pytest.fixture
def api(tmp_path, monkeypatch):
    projects = tmp_path / "projects"
    projects.mkdir()
    monkeypatch.setattr(P, "PROJECTS_DIR", projects)
    dem = np.full((18, 32), -3200.0, dtype=np.float32)
    dem[4:14, 6:26] = 520.0
    P.create_project(PROJ, 32, 18, dem)
    S.PROJECT_CACHE.clear()
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), S.Handler)
    port = httpd.server_address[1]
    th = threading.Thread(target=httpd.serve_forever, daemon=True)
    th.start()
    try:
        yield "http://127.0.0.1:%d" % port, Path(projects) / PROJ
    finally:
        httpd.shutdown()
        httpd.server_close()
        S.PROJECT_CACHE.clear()


def test_get_returns_empty_list_when_file_missing(api):
    base, projdir = api
    assert not (projdir / "places_lore.json").exists()
    out = _http_json(base + "/api/places?project=" + PROJ)
    assert out["ok"] is True
    assert out["places"] == []


def test_post_writes_atomically_and_roundtrips(api):
    base, projdir = api
    payload = {"project": PROJ, "places": [_place(),
                                         _place("p2", "白脉关", "pass", 20.0, 5.0)]}
    out = _post_json(base + "/api/places", payload)
    assert out["ok"] is True
    assert [p["id"] for p in out["places"]] == ["p1", "p2"]
    target = projdir / "places_lore.json"
    assert target.exists()
    doc = json.loads(target.read_text(encoding="utf-8"))
    assert doc[0]["name"] == "王都"
    assert doc[0]["tier_type"] == "city"
    assert doc[0]["lon"] == 12.5
    assert doc[1]["lat"] == 5.0
    assert not list(projdir.glob("places_lore.json.tmp*"))
    again = _http_json(base + "/api/places?project=" + PROJ)
    assert again["places"] == out["places"]


@pytest.mark.parametrize("bad", [
    {"name": "无 id", "tier_type": "city", "lon": 0, "lat": 0},
    {"id": "", "name": "空 id", "tier_type": "city", "lon": 0, "lat": 0},
    {"id": "x", "tier_type": "city", "lon": 0, "lat": 0},
    {"id": "x", "name": "缺类型", "lon": 0, "lat": 0},
    {"id": "x", "name": "越界经", "tier_type": "city", "lon": 200, "lat": 0},
    {"id": "x", "name": "越界纬", "tier_type": "city", "lon": 0, "lat": 95},
    {"id": "x", "name": "错类型经", "tier_type": "city", "lon": "12", "lat": 0},
    {"id": "x", "name": "布尔经度", "tier_type": "city", "lon": True, "lat": 0},
    {"id": "x", "name": "错 map", "tier_type": "city", "lon": 0, "lat": 0, "map": "yes"},
    {"id": "x", "name": "坏 facts", "tier_type": "city", "lon": 0, "lat": 0,
     "facts": [{"k": "", "v": "x"}]},
    {"id": "x", "name": "坏 sections", "tier_type": "city", "lon": 0, "lat": 0,
     "sections": {"history": 5}},
])
def test_invalid_places_are_rejected_and_not_persisted(api, bad):
    base, projdir = api
    with pytest.raises(urllib.error.HTTPError) as exc:
        _post_json(base + "/api/places", {"project": PROJ, "places": [bad]})
    assert exc.value.code == 400
    assert not (projdir / "places_lore.json").exists()


def test_duplicate_ids_are_rejected(api):
    base, projdir = api
    payload = {"project": PROJ, "places": [_place("p1"), _place("p1", "重名")]}
    with pytest.raises(urllib.error.HTTPError) as exc:
        _post_json(base + "/api/places", payload)
    assert exc.value.code == 400
    assert not (projdir / "places_lore.json").exists()


def test_body_without_places_or_place_is_rejected(api):
    base, projdir = api
    with pytest.raises(urllib.error.HTTPError) as exc:
        _post_json(base + "/api/places", {"project": PROJ})
    assert exc.value.code == 400
    assert not (projdir / "places_lore.json").exists()


def test_single_place_upsert_keeps_other_entries(api):
    base, projdir = api
    _post_json(base + "/api/places", {"project": PROJ, "places": [_place(), _place("p2", "白脉关", "pass", 20.0, 5.0)]})
    out = _post_json(base + "/api/places",
                     {"project": PROJ, "place": _place("p1", "王都 · 改", lon=13.0)})
    assert [p["id"] for p in out["places"]] == ["p1", "p2"]
    assert out["places"][0]["name"] == "王都 · 改"
    assert out["places"][0]["lon"] == 13.0
    assert out["places"][1]["name"] == "白脉关"


def test_unknown_values_stay_null(api):
    """未知值语义：null 保持 null，不得被自动补零。"""
    base, projdir = api
    _post_json(base + "/api/places", {"project": PROJ,
                                      "places": [_place(sub=None, epitaph=None, summary="x")]})
    doc = json.loads((projdir / "places_lore.json").read_text(encoding="utf-8"))
    assert doc[0]["sub"] is None
    assert doc[0]["epitaph"] is None


def test_unlocated_place_keeps_null_coordinates(api):
    """未标注坐标的词条：lon / lat 保持 null（未知），不得补零。"""
    base, projdir = api
    _post_json(base + "/api/places", {"project": PROJ,
                                      "places": [_place(lon=None, lat=None, map=True)]})
    doc = json.loads((projdir / "places_lore.json").read_text(encoding="utf-8"))
    assert doc[0]["lon"] is None
    assert doc[0]["lat"] is None
    assert doc[0]["map"] is True


def test_editor_shape_is_accepted(api):
    """编辑器保存的词条结构（含 typeLabel / map 布尔 / 空字符串）必须被接受。"""
    base, projdir = api
    rec = {"id": "p2k9x8a1234", "name": "沙盒新城", "sub": "", "typeLabel": "城邑",
           "category": "cityport", "art": "compass_rose", "icon": "capital",
           "lon": 5, "lat": 5, "image": "",
           "crumb": {"continent": "", "region": "", "country": ""}, "epitaph": "",
           "facts": [], "summary": "沙盒工程里新建的城。",
           "sections": {"history": "", "economy": "", "politics": "", "rumors": ""},
           "links": [], "map": True}
    out = _post_json(base + "/api/places", {"project": PROJ, "places": [rec]})
    assert out["ok"] is True
    assert out["places"][0]["tier_type"] == "城邑"
    assert out["places"][0]["map"] is True


def test_places_file_is_not_a_contract_required_file(api):
    from core.project import REQUIRED_PROJECT_FILES
    assert "places_lore.json" not in REQUIRED_PROJECT_FILES

