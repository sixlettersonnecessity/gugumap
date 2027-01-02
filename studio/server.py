# -*- coding: utf-8 -*-
"""Geo Editor Studio HTTP server (stdlib only, Contract v1.0 + Mock uuz)."""
import base64
import json
import math
import mimetypes
import os
import sys
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

import numpy as np

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import climate as C
from core import gallery as G
from core import importers as I
from core import labels as LABELS
from core import project as P
from core import render as R
from core import runtime as RT
from core import soil as SOIL
from core import terrain as T
from core import webgl_textures as WT
from core.constants import (DEFAULT_PLANET_PARAMS, PEEL_CLASSES, PROJECTS_DIR,
                            SCHEMA_PROJECT, WEB_DIR)
from core.io_utils import (atomic_write_bytes, atomic_write_json, ensure_dir,
                           read_float32_bin, read_json)

APP_VERSION = "XUZHI-STUDIO-P1-001"
WEB_DIR = Path(WEB_DIR)
PROJECT_CACHE = {}

#: 静态资源 MIME（ES module 必须以 JS MIME 返回，否则浏览器拒绝加载模块）
STATIC_MIME = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
}
PROJECT_LOCK = threading.RLock()
JOBS = {}
JOBS_LOCK = threading.Lock()
CAPS_CACHE = {"ts": 0.0, "data": None}


def get_project(name, force_reload=False):
    if not name:
        raise ValueError("project parameter required")
    with PROJECT_LOCK:
        if name in PROJECT_CACHE and not force_reload:
            return PROJECT_CACHE[name]
        proj = P.Project(name)
        PROJECT_CACHE[name] = proj
        return proj


def clear_climate_caches(proj):
    proj._derived = None
    proj._derived_mtime = None
    proj._explain_cache.clear()
    cache = proj.path / "cache"
    for n in ("class_grid.npy", "mat.npy", "map.npy", "soil.npy", "sst.npy",
              "streamlines.json", "climate_summary.json"):
        try:
            (cache / n).unlink()
        except OSError:
            pass


def capabilities_cached():
    now = time.time()
    if CAPS_CACHE["data"] is not None and now - CAPS_CACHE["ts"] < 45:
        return CAPS_CACHE["data"]
    data = {
        "terrain_diffusion": RT.terrain_diffusion_capability(),
        "engine": RT.engine_info(),
    }
    CAPS_CACHE["ts"] = now
    CAPS_CACHE["data"] = data
    return data


def gallery_with_urls(proj):
    items = G.gallery_manifest(proj)
    for it in items:
        if it["exists"]:
            it["url"] = f"/api/gallery/image?project={quote(proj.name)}&name={quote(it['filename'])}&v={it['mtime']}"
        else:
            it["url"] = ""
    return items


# ---- 地点百科词条持久化（XUZHI-WIKI-001）----
# projects/<name>/places_lore.json；缺失时读回空列表，写入走 io_utils 原子 tmp+rename。
PLACES_FILE = "places_lore.json"
_PLACE_ID_MAX = 64
_PLACE_NAME_MAX = 80
_PLACE_TIER_MAX = 40
_PLACE_TEXT_MAX = 4000
_PLACE_OPTIONAL_TEXT = ("sub", "category", "art", "icon", "image",
                         "epitaph", "summary")
_PLACE_SECTIONS = ("history", "economy", "politics", "rumors")
_PLACE_CRUMB = ("continent", "region", "country")


def _places_path(proj):
    return Path(proj.path) / PLACES_FILE


def load_places(proj):
    """读取工程词条；文件缺失 / 损坏时优雅返回空列表。"""
    raw = read_json(_places_path(proj), default=None)
    if raw is None:
        return []
    if isinstance(raw, dict):
        raw = raw.get("places")
    if not isinstance(raw, list):
        return []
    return [p for p in raw if isinstance(p, dict)]


def _req_text(value, field, limit):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("%s 必须是非空字符串" % field)
    if len(value) > limit:
        raise ValueError("%s 长度超过 %d" % (field, limit))
    return value.strip()


def _opt_text(value, field, limit):
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("%s 必须是字符串或 null" % field)
    if len(value) > limit:
        raise ValueError("%s 长度超过 %d" % (field, limit))
    return value


def _validate_place(raw, idx):
    if not isinstance(raw, dict):
        raise ValueError("places[%d] 必须是对象" % idx)
    prefix = "places[%d]" % idx
    place = dict(raw)
    place["id"] = _req_text(raw.get("id"), prefix + ".id", _PLACE_ID_MAX)
    place["name"] = _req_text(raw.get("name"), prefix + ".name", _PLACE_NAME_MAX)
    tier = raw.get("tier_type") or raw.get("typeLabel")
    tier = _req_text(tier, prefix + ".tier_type", _PLACE_TIER_MAX)
    place["tier_type"] = tier
    label = raw.get("typeLabel")
    place["typeLabel"] = label.strip() if isinstance(label, str) and label.strip() else tier
    for field in _PLACE_OPTIONAL_TEXT:
        if field in raw:
            place[field] = _opt_text(raw.get(field), prefix + "." + field, _PLACE_TEXT_MAX)
    if "map" in raw:
        flag = raw.get("map")
        if flag is None:
            place["map"] = None
        elif isinstance(flag, bool):
            place["map"] = flag
        else:
            raise ValueError(prefix + ".map 必须是布尔值或 null")
    crumb = raw.get("crumb")
    if crumb is not None:
        if not isinstance(crumb, dict):
            raise ValueError(prefix + ".crumb 必须是对象或 null")
        out_crumb = {}
        for key in _PLACE_CRUMB:
            out_crumb[key] = _opt_text(crumb.get(key), prefix + ".crumb." + key,
                                       _PLACE_NAME_MAX)
        place["crumb"] = out_crumb
    facts = raw.get("facts")
    if facts is not None:
        if not isinstance(facts, list):
            raise ValueError(prefix + ".facts 必须是数组或 null")
        out_facts = []
        for j, f in enumerate(facts):
            if not isinstance(f, dict):
                raise ValueError(prefix + ".facts[%d] 必须是对象" % j)
            key = _req_text(f.get("k"), prefix + ".facts[%d].k" % j, _PLACE_NAME_MAX)
            val = f.get("v")
            if isinstance(val, list):
                out_facts.append({"k": key, "v": [
                    _req_text(t, prefix + ".facts[%d].v" % j, _PLACE_TEXT_MAX)
                    for t in val]})
            else:
                out_facts.append({"k": key, "v": _opt_text(
                    val, prefix + ".facts[%d].v" % j, _PLACE_TEXT_MAX)})
            if isinstance(f.get("color"), str) and f["color"].strip():
                out_facts[-1]["color"] = f["color"].strip()[:24]
        place["facts"] = out_facts
    sections = raw.get("sections")
    if sections is not None:
        if not isinstance(sections, dict):
            raise ValueError(prefix + ".sections 必须是对象或 null")
        out_sections = {}
        for key in _PLACE_SECTIONS:
            if key in sections:
                out_sections[key] = _opt_text(sections[key], prefix + ".sections." + key,
                                                 _PLACE_TEXT_MAX)
        place["sections"] = out_sections
    links = raw.get("links")
    if links is not None:
        if not isinstance(links, list):
            raise ValueError(prefix + ".links 必须是数组或 null")
        place["links"] = [_req_text(x, prefix + ".links", _PLACE_ID_MAX)
                           for x in links]
    for field, lo, hi in (("lon", -180.0, 180.0), ("lat", -90.0, 90.0)):
        value = raw.get(field)
        if value is None:
            place[field] = None      # 未知：该词条未标注坐标（不得补零）
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(prefix + "." + field + " 必须是数值或 null")
        fval = float(value)
        if not math.isfinite(fval):
            raise ValueError(prefix + "." + field + " 必须是有限数值")
        if fval < lo or fval > hi:
            raise ValueError(prefix + "." + field + " 超出范围 [%g, %g]" % (lo, hi))
        place[field] = fval
    return place


def validate_places(raw_list):
    if not isinstance(raw_list, list):
        raise ValueError("places 必须是数组")
    if len(raw_list) > 5000:
        raise ValueError("词条数量超过 5000 上限")
    out = []
    seen = set()
    for idx, raw in enumerate(raw_list):
        place = _validate_place(raw, idx)
        if place["id"] in seen:
            raise ValueError("词条 id 重复: %s" % place["id"])
        seen.add(place["id"])
        out.append(place)
    return out


def save_places(proj, body):
    """全量覆盖（places）或按 id 单条 upsert（place）；原子写 tmp + rename。"""
    if not isinstance(body, dict):
        raise ValueError("请求体必须是 JSON 对象")
    if body.get("place") is not None:
        incoming = validate_places([body["place"]])
        merged = {p["id"]: p for p in load_places(proj)}
        for place in incoming:
            merged[place["id"]] = place
        result = list(merged.values())
    elif "places" in body:
        result = validate_places(body.get("places") or [])
    else:
        raise ValueError("请求体需要 places 数组或 place 对象")
    atomic_write_json(_places_path(proj), result)
    return result


def build_state(proj):
    summary = C.get_summary(proj) if proj.has_climate_output() else None
    counts = summary.get("class_counts") if summary else None
    rivers = proj.load_rivers()
    overrides = proj.load_overrides()
    lakes = proj.load_lakes()
    caps = capabilities_cached()
    terray = read_json(proj.path / "assets" / "terray_ingest.json", None)
    ocean_count = int((proj.dem <= proj.sea_level_m).sum())
    land_count = int(proj.dem.size - ocean_count)
    has_climate = bool(proj.has_climate_output() and summary is not None)
    try:
        saved_at_ms = int((proj.path / "project.json").stat().st_mtime * 1000)
    except OSError:
        saved_at_ms = None
    return {
        "app_version": APP_VERSION,
        "saved_at_ms": saved_at_ms,
        "schema_version": SCHEMA_PROJECT,
        "name": proj.name,
        "width": proj.width,
        "height": proj.height,
        "engine_width": proj.ew,
        "engine_height": proj.eh,
        "bounds_deg": proj.manifest.get("bounds_deg", [-180, 180, -90, 90]),
        "sea_level_m": proj.sea_level_m,
        "planet_params": proj.manifest.get("planet_params", DEFAULT_PLANET_PARAMS),
        "terrain_sculpt_count": int(proj.state.get("terrain_sculpt_count", 0)),
        "terrain_version": int(proj.state.get("terrain_version", 0)),
        "river_version": int(proj.state.get("river_version", 0)),
        "climate_version": int(proj.state.get("climate_version", 0)),
        "has_climate": has_climate,
        "climate_stale": bool(proj.state.get("climate_stale", False)),
        "climate": summary,
        "legend": C.peel_legend(counts) if counts else C.peel_legend(None),
        "land_count": land_count,
        "ocean_count": ocean_count,
        "rivers": rivers,
        "river_count": len(rivers.get("features", [])),
        "lakes": lakes,
        "lakes_count": len(lakes.get("features", [])),
        "overrides": overrides,
        "gross_extension": bool(proj.state.get("gross_extension", False)),
        "capabilities": caps,
        "terray": terray,
        "gallery": gallery_with_urls(proj),
        "checksum": T.dem_checksum(proj.dem),
        "native_zoom": R.native_max_zoom(proj.width, proj.height),
        "max_zoom": R.interactive_max_zoom(proj.width, proj.height),
        "files": {
            "project_dir": str(proj.path),
            "project_json": "project.json",
            "dem_highres": "dem_highres.bin",
            "dem_engine": "dem_engine.bin",
            "land_fraction": "land_fraction_engine.bin",
            "rivers": "rivers.geojson",
            "lakes": "water_lakes.geojson",
            "overrides": "climate_overrides.json",
            "climate_output": "climate_output/",
        },
        "has_terray_ortho": (proj.path / "assets" / "terray_ortho.png").exists(),
    }


def ensure_default_project():
    P.PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
    existing = P.list_projects()
    if existing:
        return
    name = "terra_nova"
    w, h = 1024, 560
    dem = T.generate_procedural(w, h, seed=20270101)
    proj = P.create_project(name, w, h, dem, mode="procedural", seed=20270101)
    try:
        T.auto_d8_rivers(proj, max_rivers=24)
    except Exception:
        pass
    proj.pack_contract()
    try:
        R.bake_tiles(proj, "terrain")
    except Exception:
        pass
    PROJECT_CACHE[name] = proj


def _job_snapshot(job_id):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return None
        snap = dict(job)
    snap.pop("proc", None)
    snap["logs"] = (snap.get("logs") or [])[-30:]
    return snap


def start_climate_job(proj):
    job_id = uuid.uuid4().hex[:12]
    job = {
        "id": job_id,
        "project": proj.name,
        "status": "queued",
        "stage": "排队等待",
        "percent": 0,
        "logs": [],
        "error": None,
        "result": None,
        "engine_cmd": None,
        "cancel_requested": False,
        "started_at": time.time(),
        "finished_at": None,
    }
    with JOBS_LOCK:
        JOBS[job_id] = job
        if len(JOBS) > 60:
            oldest = sorted(JOBS.keys(), key=lambda k: JOBS[k]["started_at"])[:10]
            for k in oldest:
                if k != job_id and JOBS[k]["status"] in ("done", "error"):
                    JOBS.pop(k, None)
    th = threading.Thread(target=_climate_worker, args=(proj, job_id), daemon=True)
    th.start()
    return job_id


def _update_job(job_id, **kw):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return
        for k, v in kw.items():
            if k == "log":
                job["logs"].append({"ts": time.time(), "msg": v})
            else:
                job[k] = v


def _job_cancel_requested(job_id):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        return bool(job and job.get("cancel_requested"))


def cancel_climate_job(job_id):
    """Stop a running recompute job: kill the engine process, keep the UI alive."""
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return None
        if job.get("status") in ("done", "error", "cancelled"):
            return job
        job["cancel_requested"] = True
        job["status"] = "cancelling"
        job["stage"] = "正在取消…"
        proc = job.get("proc")
    if proc is not None:
        try:
            if proc.poll() is None:
                proc.kill()
        except Exception:
            pass
    return job


def _climate_worker(proj, job_id):
    progress_log = proj.path / "cache" / f"progress_{job_id}.log"
    try:
        _update_job(job_id, status="running", stage="打包 Contract v1.0（面积加权下采样）", percent=5,
                    log="开始打包 dem_highres -> dem_engine / land_fraction_engine")
        proj.pack_contract()
        try:
            progress_log.unlink()
        except OSError:
            pass
        _update_job(job_id, stage="调用 engine_cli.js 物理引擎", percent=12,
                    log="node engine_cli.js --project ... --out .../climate_output")
        def _on_progress(pct, line):
            """Engine stdout progress: "PROGRESS 42%" or a JSON progress record."""
            stage = "物理计算中"
            msg = ""
            s = (line or "").strip()
            if s.startswith("{"):
                try:
                    rec = json.loads(s)
                    stage = str(rec.get("stage") or stage)
                    msg = str(rec.get("message") or "")
                except Exception:
                    pass
            job_pct = 12 + min(60, int(float(pct) * 0.60))
            _update_job(job_id, stage=stage, percent=max(12, min(72, job_pct)))
            if msg:
                _update_job(job_id, log=stage + " · " + msg)

        proc, cmd = RT.run_engine(proj, progress_log, on_progress=_on_progress)
        _update_job(job_id, engine_cmd=" ".join(cmd))
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if job is not None:
                job["proc"] = proc
        t0 = time.time()
        last_pos = 0
        while proc.poll() is None:
            time.sleep(0.08)
            if _job_cancel_requested(job_id):
                proc.kill()
                break
            if time.time() - t0 > RT.ENGINE_TIMEOUT_S:
                proc.kill()
                raise RuntimeError("engine_cli timeout (>%ds)" % int(RT.ENGINE_TIMEOUT_S))
            try:
                if progress_log.exists():
                    with open(progress_log, "r", encoding="utf-8", errors="replace") as f:
                        f.seek(last_pos)
                        chunk = f.read()
                        last_pos = f.tell()
                    for line in chunk.splitlines():
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            rec = json.loads(line)
                        except Exception:
                            continue
                        pct = 12 + min(60, int(float(rec.get("percent", 10)) * 0.60))
                        stage = str(rec.get("stage") or "物理计算中")
                        msg = str(rec.get("message") or "")
                        _update_job(job_id, stage=stage, percent=max(12, min(72, pct)))
                        if msg:
                            _update_job(job_id, log=stage + " · " + msg)
            except Exception:
                pass
        stdout, stderr = RT.engine_output(proc)
        if _job_cancel_requested(job_id):
            _update_job(job_id, status="cancelled", stage="已取消重算",
                        log="用户取消重算，引擎进程已终止", finished_at=time.time())
            return
        if proc.returncode != 0:
            raise RuntimeError(f"engine_cli.js failed rc={proc.returncode}: {(stderr or '')[-1000:]}")
        _update_job(job_id, stage="校验 Contract v1.0 输出与海陆隔离约束", percent=76,
                    log="engine_cli.js 完成，读取 climate_meta.json 与 12 个月 .bin")
        out_dir = proj.path / "climate_output"
        lf = read_float32_bin(proj.path / "land_fraction_engine.bin").reshape(proj.eh, proj.ew)
        C.validate_engine_output(out_dir, lf)
        _update_job(job_id, stage="12 个月混合海岸降尺度 + Peel 30 类 + 叠加覆写", percent=84,
                    log="陆地读陆格气温 + DEM -6.5°C/km + 迎风/雨影；海洋只读 SST + 叠加 climate_overrides.json")
        clear_climate_caches(proj)
        try:
            SOIL.clear_cache(proj)
        except Exception:
            pass
        derived = C.derive_climate(proj, force=True)
        _update_job(job_id, stage="重烘 assets/tiles_climate 瓦片", percent=92,
                    log="按最新地形河网与降尺度气候场重烘瓦片")
        tile_count = R.bake_tiles(proj, "climate")
        try:
            if not (proj.path / "assets" / "tiles_terrain").exists() or not list((proj.path / "assets" / "tiles_terrain").rglob("*.png")):
                R.bake_tiles(proj, "terrain")
        except Exception:
            pass
        summary = C.get_summary(proj) or {}
        proj.state["has_climate"] = True
        proj.state["climate_version"] = int(proj.state.get("climate_version", 0)) + 1
        proj.state["climate_stale"] = False
        proj.state["last_climate"] = {
            "MAT_land_mean_c": derived["MAT_land_mean_c"],
            "MAP_land_mean_mm": derived["MAP_land_mean_mm"],
            "elapsed_ms": derived["meta"].get("elapsed_ms"),
            "override_applied": derived.get("override_applied", 0),
            "streamline_count": len(derived["streamlines"].get("features", [])),
        }
        proj.save_state()
        result = {
            "MAT_land_mean_c": round(derived["MAT_land_mean_c"], 3),
            "MAP_land_mean_mm": round(derived["MAP_land_mean_mm"], 2),
            "elapsed_ms": derived["meta"].get("elapsed_ms"),
            "engine_grid": derived["meta"].get("engine_grid"),
            "diagnostics": derived["meta"].get("diagnostics"),
            "warnings": derived["meta"].get("warnings", []),
            "override_applied": derived.get("override_applied", 0),
            "baked_tiles": tile_count,
            "streamline_count": len(derived["streamlines"].get("features", [])),
            "climate_class_count": int(sum(1 for n in derived["class_counts"] if n > 0)),
            "climate_version": proj.state["climate_version"],
        }
        _update_job(job_id, status="done", stage="完成", percent=100, result=result,
                    finished_at=time.time(), log="气候与洋流重算完成")
    except Exception as exc:
        tb = traceback.format_exc()
        _update_job(job_id, status="error", stage="失败", error=str(exc),
                    log=tb[-1500:], finished_at=time.time())
    finally:
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if job is not None:
                job.pop("proc", None)
        try:
            progress_log.unlink()
        except OSError:
            pass


class ApiError(Exception):
    def __init__(self, message, code=400):
        super().__init__(message)
        self.code = code


class Handler(BaseHTTPRequestHandler):
    server_version = "GeoEditorStudio/1.0"

    def log_message(self, fmt, *args):
        if os.environ.get("GEO_EDITOR_QUIET") != "1":
            sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    # ---------------- response helpers ----------------
    def _send_bytes(self, data, content_type="application/octet-stream", code=200, headers=None):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if headers:
            for k, v in headers.items():
                self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(self, obj, code=200):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(data, "application/json; charset=utf-8", code)

    def _send_file(self, path, content_type=None, download_name=None, code=200):
        path = Path(path)
        if not path.exists() or not path.is_file():
            self._send_json({"error": "file not found"}, 404)
            return
        if content_type is None:
            content_type = mimetypes.guess_type(str(path))[0] or "application/octet-stream"
        data = path.read_bytes()
        headers = {}
        if download_name:
            headers["Content-Disposition"] = f'attachment; filename="{download_name}"'
        self._send_bytes(data, content_type, code, headers)

    def _read_json(self, max_bytes=400 * 1024 * 1024):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > max_bytes:
            raise ApiError("request body too large", 413)
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ApiError("invalid JSON body: " + str(exc), 400)

    def _q(self, key, default=None):
        qs = parse_qs(urlparse(self.path).query)
        v = qs.get(key)
        return v[0] if v else default

    def _project_from_q(self, force=False):
        name = self._q("project")
        if not name:
            projects = P.list_projects()
            if not projects:
                raise ApiError("no projects", 404)
            name = projects[0]["name"]
        try:
            return get_project(name, force_reload=force)
        except FileNotFoundError:
            raise ApiError("project not found: " + str(name), 404)

    def _project_from_body(self, body, key="project"):
        name = body.get(key) or body.get("name")
        if not name:
            raise ApiError("project required")
        try:
            return get_project(str(name))
        except FileNotFoundError:
            raise ApiError("project not found: " + str(name), 404)

    # ---------------- dispatch ----------------
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()

    def do_GET(self):
        try:
            self._route_get()
        except ApiError as exc:
            self._send_json({"error": str(exc)}, exc.code)
        except Exception as exc:
            traceback.print_exc()
            self._send_json({"error": str(exc)}, 500)

    def do_POST(self):
        try:
            self._route_post()
        except ApiError as exc:
            self._send_json({"error": str(exc)}, exc.code)
        except KeyError as exc:
            self._send_json({"error": "not found: " + str(exc)}, 404)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, 400)
        except FileExistsError as exc:
            self._send_json({"error": str(exc)}, 409)
        except Exception as exc:
            traceback.print_exc()
            self._send_json({"error": str(exc)}, 500)

    # ---------------- GET routes ----------------
    def _route_get(self):
        path = urlparse(self.path).path
        if path in ("/", "/index.html"):
            self._send_file(WEB_DIR / "index.html", "text/html; charset=utf-8")
            return
        if path.startswith("/static/"):
            rel = unquote(path[len("/static/"):])
            target = (WEB_DIR / rel).resolve()
            try:
                target.relative_to(WEB_DIR.resolve())
            except ValueError:
                raise ApiError("forbidden", 403)
            self._send_file(target, STATIC_MIME.get(target.suffix.lower()))
            return
        if path == "/favicon.ico":
            self._send_bytes(b"", "image/x-icon", 204)
            return
        if path == "/api/health":
            self._send_json({"ok": True, "version": APP_VERSION,
                             "engine": RT.engine_info(),
                             "node": RT.find_node()})
            return
        if path == "/api/projects":
            self._send_json({"projects": P.list_projects(),
                             "active": self._q("project")})
            return
        if path == "/api/state":
            proj = self._project_from_q()
            self._send_json(build_state(proj))
            return
        if path == "/api/webgl/manifest":
            proj = self._project_from_q()
            with PROJECT_LOCK:
                meta = WT.build_project_textures(proj)
            mat_doc = WT.load_materials_manifest() or {}
            materials = []
            for m in mat_doc.get("materials", []):
                alb = m.get("albedo")
                mic = m.get("micro_height")
                if not alb or not mic:
                    continue
                materials.append({
                    "id": m.get("id"),
                    "name": m.get("name", m.get("id")),
                    "albedo": "/static/assets/materials/" + alb,
                    "micro_height": "/static/assets/materials/" + mic,
                    "size": int(m.get("size", 512)),
                    "source": m.get("source", ""),
                    "mean_rgb": m.get("mean_rgb", [128, 128, 128]),
                })
            try:
                ver = int((proj.path / "cache" / "webgl" / "meta.json").stat().st_mtime_ns)
            except OSError:
                ver = int(time.time() * 1000)
            qs = "project=" + quote(proj.name) + "&v=" + str(ver)
            hd_info = WT.height_hd_info(proj)
            hd_payload = None
            if hd_info:
                levels_payload = []
                for lv in hd_info.get("levels", []):
                    lv_qs = ("project=" + quote(proj.name) + "&level=" + quote(str(lv["id"])) +
                             "&v=" + str(lv["mtime_ns"]))
                    levels_payload.append({
                        "id": lv["id"],
                        "url": "/api/webgl/height_hd?" + lv_qs,
                        "tex_width": int(lv["tex_width"]),
                        "tex_height": int(lv["tex_height"]),
                        "height_min_m": float(lv["height_min_m"]),
                        "height_max_m": float(lv["height_max_m"]),
                        "height_step_m": float(lv["height_step_m"]),
                        "source": lv.get("source", ""),
                    })
                if levels_payload:
                    hd_payload = dict(levels_payload[0])
                    hd_payload["source"] = hd_info.get("source", hd_payload.get("source", ""))
                    hd_payload["levels"] = levels_payload
            self._send_json({
                "schema": meta.get("schema"),
                "width": meta.get("width"), "height": meta.get("height"),
                "tex_width": meta.get("tex_width"), "tex_height": meta.get("tex_height"),
                "height_min_m": meta.get("height_min_m"),
                "height_max_m": meta.get("height_max_m"),
                "height_step_m": meta.get("height_step_m"),
                "max_roundtrip_error_m": meta.get("max_roundtrip_error_m"),
                "sea_level_m": meta.get("sea_level_m"),
                "has_climate": meta.get("has_climate"),
                "climate_fallback": meta.get("climate_fallback"),
                "height_url": "/api/webgl/height?" + qs,
                "height_hd": hd_payload,
                "weights_url": "/api/webgl/weights?" + qs,
                "human_url": "/api/webgl/human_landuse?" + qs + "&h=" + str(meta.get("human_stamp", "")),
                "human_stats": meta.get("human_stats") or {},
                "human_vectors": meta.get("human_vectors") or {"towns": [], "roads": []},
                "materials": materials,
                "materials_attribution": mat_doc.get("attribution", ""),
                "materials_license": mat_doc.get("license", ""),
                "materials_ok": bool(materials),
            })
            return
        if path == "/api/webgl/height" or path == "/api/webgl/weights":
            proj = self._project_from_q()
            with PROJECT_LOCK:
                meta = WT.build_project_textures(proj)
            target = meta["height_path"] if path.endswith("/height") else meta["weights_path"]
            self._send_file(target, "image/png")
            return
        if path == "/api/webgl/height_hd":
            proj = self._project_from_q()
            hd_info = WT.height_hd_info(proj)
            if not hd_info:
                raise ApiError("hd height texture not available", 404)
            want_level = self._q("level", "")
            target = hd_info
            for lv in hd_info.get("levels", []):
                if str(lv.get("id")) == want_level:
                    target = lv
                    break
            self._send_file(target["path"], "image/png")
            return
        if path == "/api/webgl/human_landuse":
            proj = self._project_from_q()
            with PROJECT_LOCK:
                meta = WT.build_project_textures(proj)
            self._send_file(meta["human_path"], "image/png")
            return
        if path == "/api/rivers":
            proj = self._project_from_q()
            self._send_json(proj.load_rivers())
            return
        if path == "/api/bookmarks":
            proj = self._project_from_q()
            self._send_json(proj.load_bookmarks())
            return
        if path == "/api/labels":
            proj = self._project_from_q()
            with PROJECT_LOCK:
                out = LABELS.collect_labels(proj)
            self._send_json({"ok": True, "labels": out})
            return
        if path == "/api/places":
            proj = self._project_from_q()
            with PROJECT_LOCK:
                out = load_places(proj)
            self._send_json({"ok": True, "places": out})
            return
        if path == "/api/soil":
            proj = self._project_from_q()
            st = SOIL.state(proj)
            out = {"ok": True, "state": st}
            try:
                lon = float(self._q("lon")); lat = float(self._q("lat"))
                if st.get("available"):
                    out["point"] = SOIL.point(proj, lon, lat)
            except Exception:
                pass
            self._send_json(out)
            return
        if path == "/api/soil/legend":
            proj = self._project_from_q()
            self._send_json({
                "ok": True,
                "available": proj.has_climate_output(),
                "shares": SOIL.legend_shares(proj) if proj.has_climate_output() else [],
                "parent_shares": SOIL.parent_shares(proj) if proj.has_climate_output() else [],
                "anthro_shares": SOIL.anthro_shares(proj) if proj.has_climate_output() else [],
                "classes": [{"code": c["code"], "name": c["name"], "color": c["color"]}
                            for c in SOIL.SOIL_CLASSES],
                "parents": [{"code": c, "name": n, "color": col}
                            for c, n, col in SOIL.PARENT_MATERIALS],
                "anthro": [{"code": c, "name": n, "color": col}
                           for c, n, col in SOIL.ANTHRO_TAGS],
            })
            return
        if path == "/api/streamlines":
            proj = self._project_from_q()
            self._send_json(C.get_streamlines(proj) if proj.has_climate_output() else {"type": "FeatureCollection", "features": []})
            return
        if path == "/api/tile":
            proj = self._project_from_q()
            kind = self._q("kind", "terrain")
            try:
                z = int(self._q("z", "0")); tx = int(self._q("x", "0")); ty = int(self._q("y", "0"))
            except ValueError:
                raise ApiError("bad tile coords")
            if kind == "climate" and not proj.has_climate_output():
                raise ApiError("climate output not available", 404)
            if kind == "terray" and not (proj.path / "assets" / "terray_ortho.png").exists():
                raise ApiError("terray ortho not ingested", 404)
            img = R.render_tile(proj, kind, z, tx, ty)
            self._send_bytes(R.encode_png(img), "image/png")
            return
        if path == "/api/gallery/image":
            proj = self._project_from_q()
            name = self._q("name", "")
            if not name or "/" in name or "\\" in name or not name.endswith(".png"):
                raise ApiError("bad gallery image name", 400)
            self._send_file(proj.path / "gallery" / name, "image/png")
            return
        if path == "/api/explain" or path == "/api/probe":
            proj = self._project_from_q()
            try:
                lon = float(self._q("lon")); lat = float(self._q("lat"))
            except Exception:
                raise ApiError("lon/lat required")
            key = (round(lon, 2), round(lat, 2),
                   int(proj.state.get("climate_version", 0)),
                   int(proj.state.get("terrain_version", 0)),
                   int(proj.state.get("river_version", 0)))
            ov_path = proj.path / "climate_overrides.json"
            try:
                key = key + (int(ov_path.stat().st_mtime_ns),)
            except OSError:
                pass
            cached = proj._explain_cache.get(key)
            if cached is not None:
                self._send_json(cached)
                return
            # Local first: studio reads climate_output/*.bin itself (millisecond
            # level). The engine explanation is attached only when the engine can
            # answer inside its own short budget; a pending fetch is picked up by
            # the next request, so a probe never blocks and never triggers a
            # full recompute.
            payload = None
            pending = False
            if proj.has_climate_output():
                payload = RT.explain_cache_get(proj, lon, lat)
                if payload is None:
                    pending = RT.start_explain_prefetch(proj, lon, lat)
            result = C.explain_point(proj, lon, lat, payload)
            result["explain_pending"] = bool(pending)
            if not pending:
                proj._explain_cache[key] = result
                if len(proj._explain_cache) > 300:
                    proj._explain_cache.clear()
            self._send_json(result)
            return
        if path == "/api/climate/job":
            jid = self._q("id", "")
            snap = _job_snapshot(jid)
            if not snap:
                raise ApiError("job not found", 404)
            self._send_json(snap)
            return
        if path == "/api/project/export":
            proj = self._project_from_q()
            proj.pack_contract()
            zp = proj.export_zip()
            self._send_file(zp, "application/zip", download_name=f"{proj.name}_project.zip")
            return
        if path == "/api/terray/geotiff":
            proj = self._project_from_q()
            info = G.export_terray_geotiff(proj)
            self._send_file(info["path"], "image/tiff", download_name="terray_feed_geotiff.tif")
            return
        if path == "/api/export/map":
            proj = self._project_from_q()
            kind = self._q("kind", "terrain")
            try:
                width = int(self._q("width", str(proj.width)))
            except ValueError:
                raise ApiError("bad width")
            if width < 16 or width > 16384:
                raise ApiError("width must be 16..16384")
            if kind == "climate" and not proj.has_climate_output():
                raise ApiError("climate output not available", 404)
            img = R.render_full_map(proj, kind=kind, out_width=width, with_rivers=True)
            buf = R.encode_png(img, compress_level=4)
            self._send_bytes(buf, "image/png", 200,
                             {"Content-Disposition": f'attachment; filename="{proj.name}_{kind}_{width}.png"'})
            return
        if path.startswith("/project-file/"):
            # safe read of project gallery/exports
            parts = path.split("/")
            if len(parts) < 4:
                raise ApiError("bad path", 400)
            proj = get_project(unquote(parts[2]))
            rel = "/".join(unquote(p) for p in parts[3:])
            if rel.startswith("climate_output") or rel in ("project.json", "dem_highres.bin"):
                raise ApiError("forbidden", 403)
            target = (proj.path / rel).resolve()
            try:
                target.relative_to(proj.path.resolve())
            except ValueError:
                raise ApiError("forbidden", 403)
            self._send_file(target)
            return
        raise ApiError("not found: " + path, 404)

    # ---------------- POST routes ----------------
    def _route_post(self):
        path = urlparse(self.path).path
        body = self._read_json()

        if path == "/api/webgl/human/generate":
            proj = self._project_from_body(body)
            try:
                seed = int(body.get("seed") or 0)
            except Exception:
                seed = 0
            with PROJECT_LOCK:
                meta = WT.rebuild_human(proj, seed=seed)
            self._send_json({
                "ok": True,
                "human_stats": meta.get("human_stats") or {},
                "human_stamp": meta.get("human_stamp"),
                "human_seed": meta.get("human_seed"),
            })
            return
        if path == "/api/projects":
            name = P.slug_project_name(body.get("name") or "new_world")
            width = int(body.get("width") or 1024)
            height = int(body.get("height") or 448)
            mode = body.get("mode") or "procedural"
            seed = int(body.get("seed") or 20270101)
            ew = body.get("engine_width"); eh = body.get("engine_height")
            ew = int(ew) if ew else None; eh = int(eh) if eh else None
            sea = float(body.get("sea_level_m") or 0.0)
            if body.get("mode") == "procedural":
                dem = T.generate_procedural(width, height, seed=seed)
            else:
                dem = np.full((height, width), -4200.0, dtype=np.float32)
            proj = P.create_project(name, width, height, dem, engine_width=ew,
                                    engine_height=eh, sea_level_m=sea,
                                    mode=mode, seed=seed)
            if mode == "procedural" and body.get("auto_rivers", True):
                try:
                    T.auto_d8_rivers(proj, max_rivers=int(body.get("max_rivers") or 24))
                except Exception:
                    pass
            proj.pack_contract()
            try:
                if width <= 2048 and height <= 1024:
                    R.bake_tiles(proj, "terrain")
            except Exception:
                pass
            PROJECT_CACHE[name] = proj
            self._send_json({"ok": True, "project": name, "state": build_state(proj)})
            return

        if path == "/api/project/params":
            proj = self._project_from_body(body)
            pp = body.get("planet_params")
            if isinstance(pp, dict):
                cur = dict(proj.manifest.get("planet_params") or {})
                for k in DEFAULT_PLANET_PARAMS:
                    if k in pp:
                        cur[k] = pp[k]
                # numeric coercion
                for k in ("radius_km", "gravity_g", "axial_tilt_deg", "insolation_scale",
                          "rotation_rate", "surface_pressure_atm", "greenhouse_scale",
                          "monsoon_strength", "current_strength"):
                    if k in cur:
                        cur[k] = float(cur[k])
                for k in ("retrograde", "tidal_locked"):
                    if k in cur:
                        cur[k] = bool(cur[k])
                proj.manifest["planet_params"] = cur
            if "sea_level_m" in body and body["sea_level_m"] is not None:
                proj.sea_level_m = float(body["sea_level_m"])
                proj.state["climate_stale"] = True
            proj.save_manifest()
            proj.save_state()
            self._send_json({"ok": True, "state": build_state(proj)})
            return

        if path == "/api/project/save":
            proj = self._project_from_body(body)
            info = proj.pack_contract()
            proj.save_state()
            self._send_json({"ok": True, "pack": info, "state": build_state(proj)})
            return

        if path == "/api/project/gross_extension":
            proj = self._project_from_body(body)
            proj.state["gross_extension"] = bool(body.get("enabled", False))
            proj.save_state()
            self._send_json({"ok": True, "gross_extension": proj.state["gross_extension"]})
            return

        if path == "/api/import/dem":
            raw_b64 = body.get("data_base64")
            if not raw_b64:
                raise ApiError("data_base64 required")
            if "," in raw_b64 and raw_b64.strip().startswith("data:"):
                raw_b64 = raw_b64.split(",", 1)[1]
            try:
                raw = base64.b64decode(raw_b64)
            except Exception:
                raise ApiError("invalid base64")
            filename = body.get("filename") or "upload.png"
            name = P.slug_project_name(body.get("name") or Path(filename).stem or "imported_world")
            if (PROJECTS_DIR / name).exists():
                raise ApiError("project already exists: " + name, 409)
            dem = I.decode_dem_bytes(
                filename, raw, width=body.get("width"), height=body.get("height"),
                min_m=float(body.get("min_m", -6000.0)),
                max_m=float(body.get("max_m", 8000.0)),
                sea_level_m=float(body.get("sea_level_m", 0.0)),
                assume_meters=body.get("assume_meters"))
            h, w = dem.shape
            proj = P.create_project(name, w, h, dem, sea_level_m=float(body.get("sea_level_m", 0.0)),
                                    mode="import_dem")
            proj.pack_contract()
            PROJECT_CACHE[name] = proj
            self._send_json({"ok": True, "project": name, "width": w, "height": h,
                             "state": build_state(proj)})
            return

        if path == "/api/import/azgaar":
            data = body.get("data")
            if data is None and body.get("data_base64"):
                raw = body["data_base64"]
                if "," in raw and raw.strip().startswith("data:"):
                    raw = raw.split(",", 1)[1]
                try:
                    data = json.loads(base64.b64decode(raw).decode("utf-8"))
                except Exception:
                    raise ApiError("invalid JSON upload")
            if not isinstance(data, dict):
                raise ApiError("JSON object required")
            # GeoJSON river/lake import into existing project
            if data.get("type") == "FeatureCollection" and body.get("project"):
                proj = self._project_from_body(body)
                feats = data.get("features") or []
                has_lines = any((f.get("geometry") or {}).get("type") in ("LineString", "MultiLineString") for f in feats)
                if has_lines:
                    rivers = I.geojson_to_rivers(data)
                    proj.save_rivers(rivers)
                lakes_in = I.geojson_to_lakes(data)
                if lakes_in.get("features"):
                    cur = proj.load_lakes()
                    cur["features"].extend(lakes_in["features"])
                    proj.save_lakes(cur)
                proj.pack_contract()
                self._send_json({"ok": True, "project": proj.name,
                                 "rivers": len(proj.load_rivers().get("features", [])),
                                 "state": build_state(proj)})
                return
            name = P.slug_project_name(body.get("name") or "azgaar_world")
            if (PROJECTS_DIR / name).exists():
                raise ApiError("project already exists: " + name, 409)
            width = int(body.get("width") or 1024)
            if data.get("type") == "FeatureCollection":
                has_elev = any(any(k in (f.get("properties") or {}) for k in ("elevation_m", "elev", "height_m"))
                               and (f.get("geometry") or {}).get("type") in ("Polygon", "MultiPolygon")
                               for f in data.get("features", []))
                height = int(body.get("height") or max(32, round(width * 0.5)))
                if has_elev:
                    dem = I.geojson_polygons_to_dem(data, width, height)
                else:
                    dem = np.full((height, width), -4200.0, dtype=np.float32)
                rivers = I.geojson_to_rivers(data)
                lakes = I.geojson_to_lakes(data)
                src_w, src_h = width, height
            else:
                parsed = I.import_azgaar_full(data, out_width=width, out_height=body.get("height"))
                dem = parsed["dem"]; rivers = parsed["rivers"]; lakes = parsed["lakes"]
                src_w, src_h = parsed["source_width"], parsed["source_height"]
            h, w = dem.shape
            proj = P.create_project(name, w, h, dem, rivers=rivers, lakes=lakes,
                                    mode="import_azgaar")
            proj.pack_contract()
            PROJECT_CACHE[name] = proj
            self._send_json({"ok": True, "project": name, "width": w, "height": h,
                             "source_width": src_w, "source_height": src_h,
                             "rivers": len(rivers.get("features", [])),
                             "state": build_state(proj)})
            return

        if path == "/api/climate/job/cancel":
            job_id = str(body.get("id") or body.get("job_id") or "")
            if not job_id:
                raise ApiError("id required")
            job = cancel_climate_job(job_id)
            if not job:
                raise ApiError("job not found", 404)
            self._send_json({"ok": True, "job_id": job_id,
                             "status": job.get("status")})
            return

        if path == "/api/soil/brush":
            proj = self._project_from_body(body)
            res = SOIL.brush(proj, str(body.get("kind") or "parent"),
                             str(body.get("value") or ""),
                             float(body.get("lon") or 0.0), float(body.get("lat") or 0.0),
                             float(body.get("radius_deg") or 3.0))
            self._send_json(res)
            return
        if path == "/api/soil/undo":
            proj = self._project_from_body(body)
            self._send_json(SOIL.undo(proj))
            return
        if path == "/api/soil/refresh":
            proj = self._project_from_body(body)
            SOIL.clear_cache(proj)
            t0 = time.time()
            res = SOIL.compute(proj, force=True)
            self._send_json({"ok": True,
                             "elapsed_ms": int((time.time() - t0) * 1000),
                             "state": {"available": res.get("available"),
                                       "reason": res.get("reason")}})
            return

        # project required for remaining endpoints
        proj = self._project_from_body(body)

        if path == "/api/terrain/apply":
            mode = body.get("mode", "raise")
            lon = float(body.get("lon")); lat = float(body.get("lat"))
            radius_px = float(body.get("radius_px", 24))
            strength = float(body.get("strength", 0.5))
            coast = bool(body.get("coast_protect", True))
            res = T.apply_brush(proj, lon, lat, radius_px, mode=mode,
                                strength=strength, coast_protect=coast)
            if res.get("changed") and proj.has_climate_output():
                proj.state["climate_stale"] = True
                proj.save_state()
            self._send_json({"ok": True, **res,
                             "dem_checksum": T.dem_checksum(proj.dem),
                             "terrain_sculpt_count": int(proj.state.get("terrain_sculpt_count", 0))})
            return

        if path == "/api/terrain/undo":
            ok = proj.undo()
            self._send_json({"ok": ok, "undone": ok,
                             "terrain_sculpt_count": int(proj.state.get("terrain_sculpt_count", 0)),
                             "terrain_version": int(proj.state.get("terrain_version", 0)),
                             "checksum": T.dem_checksum(proj.dem)})
            return

        if path == "/api/terrain/orogeny":
            res = T.reverse_orogeny(proj, strength=float(body.get("strength", 1.0)))
            if res.get("changed") and proj.has_climate_output():
                proj.state["climate_stale"] = True
                proj.save_state()
            self._send_json({"ok": True, **res, "checksum": T.dem_checksum(proj.dem)})
            return

        if path == "/api/terrain/auto_rivers":
            threshold = body.get("threshold")
            coll = T.auto_d8_rivers(proj, threshold=float(threshold) if threshold else None,
                                    max_rivers=int(body.get("max_rivers") or 36))
            proj.state["climate_stale"] = True
            proj.save_state()
            self._send_json({"ok": True, "count": len(coll.get("features", [])),
                             "rivers": coll})
            return

        if path == "/api/terrain/diffusion":
            cap = RT.terrain_diffusion_capability()
            msg = ("已请求 Terrain Diffusion 90m/30m 精炼任务（本地插件环境已就绪）"
                   if cap.get("available") else "当前环境未检测到 RTX / Terrain Diffusion 工作区，Pro 插件保持待命")
            self._send_json({"ok": True, "capability": cap, "message": msg})
            return

        if path == "/api/rivers/add":
            pts = body.get("points") or []
            feat = T.add_river(proj, pts, tier=int(body.get("tier", 2)),
                               width_scale=float(body.get("width_scale", 1.0)),
                               name=body.get("name"),
                               source_type="manual",
                               simplify=bool(body.get("simplify", True)),
                               smooth=bool(body.get("smooth", True)))
            proj.state["climate_stale"] = True
            proj.save_state()
            self._send_json({"ok": True, "feature": feat, "river_count": len(proj.load_rivers().get("features", []))})
            return

        if path == "/api/rivers/redraw":
            rid = str(body.get("river_id") or "")
            pts = body.get("points") or []
            ws = body.get("width_scale")
            feat = T.redraw_river(proj, rid, pts,
                                  width_scale=float(ws) if ws is not None else None,
                                  simplify=bool(body.get("simplify", True)),
                                  smooth=bool(body.get("smooth", True)))
            proj.state["climate_stale"] = True
            proj.save_state()
            self._send_json({"ok": True, "feature": feat})
            return

        if path == "/api/rivers/erase":
            pts = body.get("points") or []
            radius = float(body.get("radius_deg", 3.0))
            res = T.erase_rivers(proj, pts, radius)
            if res.get("changed"):
                proj.state["climate_stale"] = True
                proj.save_state()
            self._send_json({"ok": True, **res})
            return

        if path == "/api/rivers/move_node":
            rid = str(body.get("river_id") or "")
            feat = T.move_river_node(proj, rid, int(body.get("index")),
                                     float(body.get("lon")), float(body.get("lat")),
                                     proportional=bool(body.get("proportional", True)))
            proj.state["climate_stale"] = True
            proj.save_state()
            self._send_json({"ok": True, "feature": feat})
            return

        if path == "/api/rivers/clear_auto":
            res = T.clear_auto_rivers(proj)
            if res.get("removed"):
                proj.state["climate_stale"] = True
                proj.save_state()
            self._send_json({"ok": True, **res})
            return

        if path == "/api/rivers/delete":
            rid = str(body.get("river_id") or "")
            rivers = proj.load_rivers()
            before = len(rivers.get("features", []))
            rivers["features"] = [f for f in rivers.get("features", [])
                                  if (f.get("properties") or {}).get("river_id") != rid]
            if len(rivers["features"]) < before:
                proj.save_rivers(rivers)
                proj.state["climate_stale"] = True
                proj.save_state()
            self._send_json({"ok": True, "removed": before - len(rivers["features"])})
            return

        if path == "/api/rivers/save":
            if "rivers" in body and isinstance(body["rivers"], dict):
                proj.save_rivers(body["rivers"])
            if "lakes" in body and isinstance(body["lakes"], dict):
                proj.save_lakes(body["lakes"])
            proj.pack_contract()
            self._send_json({"ok": True, "state": build_state(proj)})
            return

        if path == "/api/climate_overrides":
            if "override" in body or "overrides" in body:
                doc = proj.load_overrides()
                if "override" in body and isinstance(body["override"], dict):
                    ov = dict(body["override"])
                    ov.setdefault("id", "ov_" + uuid.uuid4().hex[:8])
                    # validate numeric ranges gracefully
                    ov["lon"] = max(-180.0, min(180.0, float(ov.get("lon", 0.0))))
                    ov["lat"] = max(-90.0, min(90.0, float(ov.get("lat", 0.0))))
                    ov["radius_deg"] = max(0.5, min(120.0, float(ov.get("radius_deg", 6.0))))
                    ov["temp_delta_c"] = max(-30.0, min(30.0, float(ov.get("temp_delta_c", 0.0))))
                    ov["precip_scale"] = max(0.0, min(5.0, float(ov.get("precip_scale", 1.0))))
                    ov["precip_add_mm"] = max(-200.0, min(500.0, float(ov.get("precip_add_mm", 0.0))))
                    ov["soil_delta"] = max(-0.8, min(0.8, float(ov.get("soil_delta", 0.0))))
                    doc["overrides"].append(ov)
                if isinstance(body.get("overrides"), list):
                    doc["overrides"] = body["overrides"]
                proj.save_overrides(doc)
                if proj.has_climate_output():
                    clear_climate_caches(proj)
                    C.derive_climate(proj, force=True)
                    try:
                        R.bake_tiles(proj, "climate")
                    except Exception:
                        pass
                    proj.state["climate_version"] = int(proj.state.get("climate_version", 0)) + 1
                    proj.state["climate_stale"] = False
                    proj.save_state()
                self._send_json({"ok": True, "overrides": proj.load_overrides(),
                                 "state": build_state(proj)})
                return
            self._send_json({"ok": True, "overrides": proj.load_overrides()})
            return

        if path == "/api/climate_overrides/delete":
            oid = str(body.get("id") or "")
            doc = proj.load_overrides()
            before = len(doc.get("overrides", []))
            doc["overrides"] = [o for o in doc.get("overrides", []) if o.get("id") != oid]
            proj.save_overrides(doc)
            if len(doc["overrides"]) < before and proj.has_climate_output():
                clear_climate_caches(proj)
                C.derive_climate(proj, force=True)
                try:
                    R.bake_tiles(proj, "climate")
                except Exception:
                    pass
                proj.state["climate_version"] = int(proj.state.get("climate_version", 0)) + 1
                proj.save_state()
            self._send_json({"ok": True, "overrides": proj.load_overrides(),
                             "state": build_state(proj)})
            return

        if path == "/api/bookmarks":
            proj = self._project_from_body(body)
            doc = proj.load_bookmarks()
            action = str(body.get("action") or "add")
            if action == "add":
                name = str(body.get("name") or "未命名地点").strip()[:40] or "未命名地点"
                try:
                    lon = max(-180.0, min(180.0, float(body.get("lon", 0.0))))
                    lat = max(-90.0, min(90.0, float(body.get("lat", 0.0))))
                except (TypeError, ValueError):
                    raise ApiError("lon/lat required")
                bid = str(body.get("id") or ("bm_" + uuid.uuid4().hex[:8]))
                icon = str(body.get("icon") or "bookmark").strip().lower()
                if icon not in LABELS.LABEL_ICONS:
                    raise ApiError("invalid bookmark icon: %s" % icon)
                doc["bookmarks"] = [b for b in doc.get("bookmarks", []) if b.get("id") != bid]
                doc["bookmarks"].append({
                    "id": bid, "name": name, "lon": lon, "lat": lat, "icon": icon,
                    "created_ms": int(time.time() * 1000),
                })
            elif action == "remove":
                bid = str(body.get("id") or "")
                doc["bookmarks"] = [b for b in doc.get("bookmarks", []) if b.get("id") != bid]
            elif action == "rename":
                bid = str(body.get("id") or "")
                name = str(body.get("name") or "未命名地点").strip()[:40] or "未命名地点"
                for b in doc.get("bookmarks", []):
                    if b.get("id") == bid:
                        b["name"] = name
            elif action == "icon":
                bid = str(body.get("id") or "")
                icon = str(body.get("icon") or "").strip().lower()
                if icon not in LABELS.LABEL_ICONS:
                    raise ApiError("invalid bookmark icon: %s" % icon)
                for b in doc.get("bookmarks", []):
                    if b.get("id") == bid:
                        b["icon"] = icon
            proj.save_bookmarks(doc)
            self._send_json({"ok": True, "bookmarks": proj.load_bookmarks()})
            return

        if path == "/api/labels":
            proj = self._project_from_body(body)
            try:
                with PROJECT_LOCK:
                    out = LABELS.save_manual_labels(proj, body.get("labels") or [])
            except ValueError as exc:
                raise ApiError(str(exc), 400)
            self._send_json({"ok": True, "labels": out})
            return

        if path == "/api/places":
            proj = self._project_from_body(body)
            try:
                with PROJECT_LOCK:
                    out = save_places(proj, body)
            except ValueError as exc:
                raise ApiError(str(exc), 400)
            self._send_json({"ok": True, "places": out})
            return

        if path == "/api/climate/recompute":
            job_id = start_climate_job(proj)
            self._send_json({"ok": True, "job_id": job_id})
            return

        if path == "/api/gallery/regenerate":
            kind = body.get("kind") or "all"
            res = G.regenerate_gallery(proj, kind)
            for it in res["gallery"]:
                if it["exists"]:
                    it["url"] = f"/api/gallery/image?project={quote(proj.name)}&name={quote(it['filename'])}&v={it['mtime']}"
                else:
                    it["url"] = ""
            self._send_json({"ok": True, **res})
            return

        if path == "/api/terray/export":
            info = G.export_terray_geotiff(proj)
            info["download_url"] = f"/api/terray/geotiff?project={quote(proj.name)}"
            self._send_json({"ok": True, **info})
            return

        if path == "/api/terray/ingest":
            raw_b64 = body.get("data_base64")
            if not raw_b64:
                raise ApiError("data_base64 required")
            if "," in raw_b64 and raw_b64.strip().startswith("data:"):
                raw_b64 = raw_b64.split(",", 1)[1]
            try:
                raw = base64.b64decode(raw_b64)
            except Exception:
                raise ApiError("invalid base64")
            info = G.ingest_terray_png(proj, raw, filename=body.get("filename") or "terray.png")
            self._send_json({"ok": True, **info, "state": build_state(proj)})
            return

        raise ApiError("not found: " + path, 404)


def run_server(host="127.0.0.1", port=8765):
    ensure_default_project()
    srv = ThreadingHTTPServer((host, int(port)), Handler)
    print(f"[geo_editor_studio] serving {ROOT} at http://{host}:{port}/")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


def main():
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    run_server(args.host, args.port)


if __name__ == "__main__":
    main()
