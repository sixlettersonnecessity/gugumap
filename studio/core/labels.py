# -*- coding: utf-8 -*-
"""弧形地名标注存储与自动汇聚（XUZHI-LABELS-001 · 仅 studio 侧）。

labels.json 是 studio 自有的标注存储文件，与 Contract v1.0 无关、不进 engine/：

    {
      "schema_version": 1,
      "labels": [
        {"id": "...", "text": "白脉山脉", "subtext": "BAIMAI RANGE",
         "preset": "mountain", "priority": 60, "min_zoom": 1.0,
         "points": [{"lon": 12.5, "lat": -3.25}, ...],
         "source": "manual"}
      ]
    }

三类来源（source）：
    manual     手动新增 / 编辑（UI 轻量编辑入口）
    auto_river 已命名河流（rivers.geojson 中人类可读名称的 tier 1/2 干支流）
    bookmark   书签 / 图钉（bookmarks.json）

未知值语义：缺失即缺省（不补零）；非法预设、非法来源、空坐标一律拒绝。
"""
import math
import re
from pathlib import Path

from .io_utils import atomic_write_json, read_json

LABELS_FILE = "labels.json"
SCHEMA_LABELS = 1

#: 允许的标注预设（与前端 CurvedLabelLayer.presets 一致）
LABEL_PRESETS = ("empire", "region", "river", "mountain", "strait", "city")
#: 允许的标注来源
LABEL_SOURCES = ("manual", "auto_river", "bookmark")
#: 允许的点标注图标类型（与前端 ATLAS_ICON_KEYS 一致，14 枚古典舆图图标）
LABEL_ICONS = ("capital", "city", "town", "port", "fort", "temple", "nomad",
                "pass", "mine", "lumber", "farm", "battle", "disaster", "bookmark")

#: 纯自动编号的河名（如 d8_0313 / D8·干流001 / D8支流011）不算人类可读名称
_AUTO_RIVER_NAME = re.compile(
    r"^(?:d8|D8)\s*[·\-_\.]?\s*(?:干流|支流|溪流|main|trib|branch)?\s*\d+$")
_PURE_NUMBER_NAME = re.compile(r"^\d+$")
_GENERIC_NAME = re.compile(r"^(?:river|stream|riv|creek|tributary)\s*[\-_\.]?\s*\d+$",
                            re.IGNORECASE)
#: "手绘河 586" 一类机器编号河名（用户未命名的自动草稿）
_MACHINE_RIVER_NAME = re.compile(r"^\s*手绘\s*(?:河|水道|支流|干流|溪)?\s*[\d\-_\.·]*\d*\s*$")
#: 单字碎河名（自动分叉产生的碎片）
_SINGLE_CHAR_NAME = re.compile(r"^[\u4e00-\u9fff]$")


def is_readable_river_name(name):
    """是否人类可读河名（过滤 d8_0313 一类纯自动编号）。"""
    n = str(name or "").strip()
    if not n:
        return False
    if _AUTO_RIVER_NAME.match(n):
        return False
    if _PURE_NUMBER_NAME.match(n):
        return False
    if _GENERIC_NAME.match(n):
        return False
    if _MACHINE_RIVER_NAME.match(n):
        return False
    if _SINGLE_CHAR_NAME.match(n):
        return False
    return True


# ----------------------------------------------------------------------
# 读写
# ----------------------------------------------------------------------
def labels_file(project_path):
    """labels.json 的绝对路径。"""
    return Path(project_path) / LABELS_FILE


def validate_label(rec):
    """校验并归一化一条标注；非法输入抛 ValueError（绝不静默丢弃）。"""
    if not isinstance(rec, dict):
        raise ValueError("label must be a JSON object")
    ident = str(rec.get("id") or "").strip()
    if not ident:
        raise ValueError("label id is required")
    text = str(rec.get("text") or "").strip()
    if not text:
        raise ValueError("label text is required")
    text = text[:64]
    subtext = rec.get("subtext")
    if subtext is not None:
        subtext = str(subtext).strip()
        subtext = subtext[:64] if subtext else None
    preset = str(rec.get("preset") or "").strip().lower()
    if preset not in LABEL_PRESETS:
        raise ValueError("invalid label preset: %s" % preset)
    source = str(rec.get("source") or "manual").strip().lower()
    if source not in LABEL_SOURCES:
        raise ValueError("invalid label source: %s" % source)
    # 图标三态：字段缺失 = 未指定（前端按类型 / 来源取默认）；null = 显式不要图标
    has_icon = "icon" in rec
    icon = None
    if has_icon:
        raw_icon = rec.get("icon")
        if raw_icon is not None:
            icon = str(raw_icon).strip().lower()
            if icon not in LABEL_ICONS:
                raise ValueError("invalid label icon: %s" % raw_icon)
    raw_priority = rec.get("priority", 50)
    if raw_priority is None:
        raw_priority = 50
    try:
        priority = int(raw_priority)
    except (TypeError, ValueError):
        raise ValueError("label priority must be an integer")
    priority = max(0, min(100, priority))
    # 字号倍率（可选）：缺失 = 用预设字号
    has_size = "size" in rec
    size = None
    if has_size and rec.get("size") is not None:
        try:
            size = float(rec.get("size"))
        except (TypeError, ValueError):
            raise ValueError("label size must be a number")
        if not math.isfinite(size) or not (0.5 <= size <= 3.0):
            raise ValueError("label size out of range")
    raw_min_zoom = rec.get("min_zoom", rec.get("minZoom", 1))
    if raw_min_zoom is None:
        raw_min_zoom = 1
    try:
        min_zoom = float(raw_min_zoom)
    except (TypeError, ValueError):
        raise ValueError("label min_zoom must be a number")
    if not math.isfinite(min_zoom) or not (0.05 <= min_zoom <= 40.0):
        raise ValueError("label min_zoom out of range")
    points = rec.get("points")
    if not isinstance(points, list) or not points:
        raise ValueError("label needs at least one point")
    pts = []
    for p in points:
        if not isinstance(p, dict):
            raise ValueError("invalid label point")
        try:
            lon = float(p.get("lon"))
            lat = float(p.get("lat"))
        except (TypeError, ValueError):
            raise ValueError("label point needs numeric lon/lat")
        if not math.isfinite(lon) or not math.isfinite(lat):
            raise ValueError("label point lon/lat must be finite")
        if not (-180.0 <= lon <= 180.0):
            raise ValueError("label point lon out of range")
        if not (-90.0 <= lat <= 90.0):
            raise ValueError("label point lat out of range")
        pts.append({"lon": round(lon, 6), "lat": round(lat, 6)})
    out = {
        "id": ident,
        "text": text,
        "subtext": subtext,
        "preset": preset,
        "priority": priority,
        "min_zoom": min_zoom,
        "points": pts,
        "source": source,
    }
    if has_icon:
        out["icon"] = icon
    if has_size:
        out["size"] = size
    return out


def read_labels(project_path):
    """读取 labels.json；文件不存在 / 目录为空时优雅返回 []。"""
    obj = read_json(labels_file(project_path), None)
    if not isinstance(obj, dict):
        return []
    items = obj.get("labels")
    if not isinstance(items, list):
        return []
    out = []
    for rec in items:
        try:
            out.append(validate_label(rec))
        except ValueError:
            continue  # 单条非法记录不阻断整份文件
    return out


def write_labels(project_path, labels):
    """原子写入 labels.json。"""
    doc = {"schema_version": SCHEMA_LABELS, "labels": list(labels)}
    atomic_write_json(labels_file(project_path), doc)
    return doc


# ----------------------------------------------------------------------
# 自动汇聚：已命名河流 + 书签
# ----------------------------------------------------------------------
def _at_length(pts, cum, s):
    """按累计弧长取点（线性插值）。"""
    total = cum[-1]
    if total <= 0:
        return pts[0]
    s = max(0.0, min(total, s))
    lo = 0
    while lo < len(cum) - 2 and cum[lo + 1] < s:
        lo += 1
    span = (cum[lo + 1] - cum[lo]) or 1e-12
    t = (s - cum[lo]) / span
    a, b = pts[lo], pts[lo + 1]
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)


def _river_window(coords, frac=0.45, max_pts=14):
    """取河道中部一段（弧长窗口）并等弧长重采样 -> [(lon, lat), ...]。

    返回 (points, total_length_deg)；坐标无效或点数不足返回 ([], 0.0)。
    """
    pts = []
    for c in coords or []:
        try:
            lon = float(c[0])
            lat = float(c[1])
        except (TypeError, ValueError, IndexError):
            continue
        if not (math.isfinite(lon) and math.isfinite(lat)):
            continue
        if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
            continue
        if pts and abs(lon - pts[-1][0]) < 1e-9 and abs(lat - pts[-1][1]) < 1e-9:
            continue
        pts.append((lon, lat))
    if len(pts) < 2:
        return [], 0.0
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0],
                                        pts[i][1] - pts[i - 1][1]))
    total = cum[-1]
    if total <= 1e-9:
        return [], 0.0
    if total <= 4.0:
        return pts[:max_pts], total
    lo = total * (0.5 - frac / 2.0)
    hi = total * (0.5 + frac / 2.0)
    n = max(3, min(max_pts, len(pts)))
    out = []
    for i in range(n):
        s = lo + (hi - lo) * (i / (n - 1))
        out.append(_at_length(pts, cum, s))
    return out, total


def derive_river_labels(proj, limit=160):
    """从 rivers.geojson 汇聚"人类可读名称"的 tier 1/2 河流为弧形标注。

    随手绘改河道后重新调用即可实时同步（河道几何永远以文件为准）。
    """
    try:
        rivers = proj.load_rivers()
    except Exception:
        return []
    feats = (rivers or {}).get("features") or []
    out = []
    for f in feats:
        if not isinstance(f, dict):
            continue
        props = f.get("properties") or {}
        try:
            tier = int(props.get("tier", 0))
        except (TypeError, ValueError):
            continue
        if tier not in (1, 2):
            continue
        name = str(props.get("name") or "").strip()
        if not is_readable_river_name(name):
            continue
        geom = f.get("geometry") or {}
        if geom.get("type") != "LineString":
            continue
        pts, length = _river_window(geom.get("coordinates") or [])
        if len(pts) < 2:
            continue
        rid = str(props.get("river_id") or name)
        out.append({
            "id": "auto_river__" + rid,
            "text": name,
            "subtext": None,
            "preset": "river",
            "priority": 78 if tier == 1 else 62,
            "min_zoom": 1.0 if tier == 1 else 1.35,
            "points": [{"lon": round(p[0], 6), "lat": round(p[1], 6)} for p in pts],
            "source": "auto_river",
            "_length": length,
        })
    out.sort(key=lambda r: (-float(r.get("_length") or 0.0), r["id"]))
    if limit and len(out) > limit:
        out = out[:limit]
    for r in out:
        r.pop("_length", None)
    return out


def derive_bookmark_labels(proj):
    """从 bookmarks.json 汇聚书签 / 图钉为水平点标注（city 预设）。"""
    try:
        doc = proj.load_bookmarks()
    except Exception:
        return []
    items = doc.get("bookmarks") if isinstance(doc, dict) else None
    out = []
    for b in items or []:
        if not isinstance(b, dict):
            continue
        name = str(b.get("name") or "").strip()
        if not name:
            continue
        try:
            lon = float(b.get("lon"))
            lat = float(b.get("lat"))
        except (TypeError, ValueError):
            continue
        if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
            continue
        bid = str(b.get("id") or name)
        out.append({
            "id": "bookmark__" + bid,
            "text": name[:64],
            "subtext": None,
            "preset": "city",
            "priority": 82,   # 城名优先级高于河名（点状参照物优先）
            "min_zoom": 1.0,
            "points": [{"lon": round(lon, 6), "lat": round(lat, 6)}],
            "source": "bookmark",
            "icon": str(b.get("icon") or "bookmark"),
        })
    return out


def _same_place(a, b, eps=1e-4):
    """同名且同位点（书签与手工标注互相重复）判定。"""
    if str(a.get("text") or "") != str(b.get("text") or ""):
        return False
    pa = a.get("points") or []
    pb = b.get("points") or []
    if not pa or not pb or len(pa) != len(pb):
        return False
    for x, y in zip(pa, pb):
        if abs(float(x["lon"]) - float(y["lon"])) > eps:
            return False
        if abs(float(x["lat"]) - float(y["lat"])) > eps:
            return False
    return True


def collect_labels(proj):
    """手动（labels.json）+ 自动（河流 / 书签）全量汇聚，按优先级降序。

    同名同位点只保留一条（手工标注优先，可编辑）；机器编号河名默认不绘制。
    """
    stored = read_labels(proj.path)
    manual = [l for l in stored if l.get("source") == "manual"]
    auto = derive_river_labels(proj) + derive_bookmark_labels(proj)
    out = []
    kept = []
    for rec in manual + auto:
        if any(_same_place(rec, k) for k in kept):
            continue
        kept.append(rec)
        out.append(rec)
    out.sort(key=lambda l: (-int(l.get("priority") or 0), str(l.get("id"))))
    return out


def save_manual_labels(proj, manual_records):
    """保存手动标注（覆盖 labels.json 中的 manual 条目），自动条目同步落盘快照。"""
    if manual_records is None:
        manual_records = []
    if not isinstance(manual_records, list):
        raise ValueError("labels must be a list")
    manual = []
    for rec in manual_records:
        if not isinstance(rec, dict):
            raise ValueError("label must be a JSON object")
        item = dict(rec)
        item["source"] = "manual"
        manual.append(validate_label(item))
    auto = derive_river_labels(proj) + derive_bookmark_labels(proj)
    write_labels(proj.path, manual + auto)
    out = manual + auto
    out.sort(key=lambda l: (-int(l.get("priority") or 0), str(l.get("id"))))
    return out
