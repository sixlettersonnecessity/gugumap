# -*- coding: utf-8 -*-
"""Project model, Contract v1.0 packing/reading, area-weighted downsampling."""
import copy
import io
import json
import math
import re
import shutil
import zipfile
from pathlib import Path

import numpy as np

from .constants import (DEFAULT_BOUNDS, DEFAULT_PLANET_PARAMS, PROJECTS_DIR,
                        SCHEMA_BOOKMARKS, SCHEMA_OVERRIDES, SCHEMA_PROJECT)
from .io_utils import (atomic_write_bytes, atomic_write_json, atomic_write_text,
                       ensure_dir, read_float32_bin, read_json,
                       write_float32_bin)

REQUIRED_PROJECT_FILES = [
    "project.json", "dem_highres.bin", "dem_engine.bin",
    "land_fraction_engine.bin", "rivers.geojson", "water_lakes.geojson",
    "climate_overrides.json",
]
REQUIRED_ENGINE_OUTPUT_FILES = [
    "climate_meta.json", "temp_monthly_c.bin", "precip_monthly_mm.bin",
    "sst_monthly_c.bin", "wind_u_monthly.bin", "wind_v_monthly.bin",
    "ocean_u.bin", "ocean_v.bin", "upwelling.bin", "salinity_psu.bin",
    "soil_moisture.bin", "cloud_cover.bin",
]


def default_planet_params():
    return copy.deepcopy(DEFAULT_PLANET_PARAMS)


def default_editor_state():
    return {
        "terrain_sculpt_count": 0,
        "terrain_version": 0,
        "river_version": 0,
        "climate_version": 0,
        "river_seq": 0,
        "has_climate": False,
        "climate_stale": False,
        "last_climate": None,
        "gross_extension": False,
    }


def slug_project_name(name):
    name = (name or "").strip()
    name = re.sub(r"[^0-9A-Za-z_\-\u4e00-\u9fff]+", "_", name)
    name = name.strip("._-")
    if not name:
        name = "untitled_world"
    return name[:64]


def default_engine_size(width, height):
    """Open grid: no hard-coded 2:1. Engine width capped at 560, aspect preserved."""
    ew = int(min(560, max(16, width)))
    eh = int(max(2, round(ew * float(height) / float(width))))
    return ew, eh


def default_manifest(name, width, height, engine_width=None, engine_height=None,
                     sea_level_m=0.0, planet_params=None):
    width, height = int(width), int(height)
    if width < 2 or height < 2:
        raise ValueError("grid dimensions must be >= 2")
    if engine_width is None or engine_height is None:
        ew, eh = default_engine_size(width, height)
    else:
        ew, eh = int(engine_width), int(engine_height)
    if ew < 2 or eh < 2:
        raise ValueError("engine grid dimensions must be >= 2")
    pp = default_planet_params()
    if planet_params:
        pp.update(planet_params)
    return {
        "schema_version": SCHEMA_PROJECT,
        "project_name": name,
        "bounds_deg": list(DEFAULT_BOUNDS),
        "sea_level_m": float(sea_level_m),
        "planet_params": pp,
        "grids": {
            "highres": {
                "width": width,
                "height": height,
                "dem_path": "dem_highres.bin",
                "dtype": "float32_le",
            },
            "engine": {
                "width": ew,
                "height": eh,
                "dem_path": "dem_engine.bin",
                "land_fraction_path": "land_fraction_engine.bin",
                "dtype": "float32_le",
            },
        },
        "inputs": {
            "rivers_path": "rivers.geojson",
            "lakes_path": "water_lakes.geojson",
        },
    }


def empty_rivers():
    return {"type": "FeatureCollection", "features": []}


def empty_lakes():
    return {"type": "FeatureCollection", "features": []}


def default_overrides():
    return {"schema_version": SCHEMA_OVERRIDES, "overrides": []}


def _axis_overlaps(n_in, n_out):
    """Area overlap mapping from fine cells to coarse cells along one axis."""
    n_in, n_out = int(n_in), int(n_out)
    ratio = float(n_in) / float(n_out)
    out = []
    for j in range(n_out):
        a = j * ratio
        b = (j + 1) * ratio
        s = max(0, int(math.floor(a)))
        e = min(n_in, int(math.ceil(b)))
        if e <= s:
            idx = np.array([min(n_in - 1, max(0, s))], dtype=np.int32)
            w = np.array([1.0], dtype=np.float64)
        else:
            idx = np.arange(s, e, dtype=np.int32)
            w = np.minimum(idx + 1.0, b) - np.maximum(idx.astype(np.float64), a)
            w = np.maximum(w, 0.0)
            tot = w.sum()
            if tot <= 1e-12:
                idx = np.array([min(n_in - 1, s)], dtype=np.int32)
                w = np.array([1.0], dtype=np.float64)
            else:
                w = w / tot
        out.append((idx, w))
    return out


def area_downsample_2d(arr, out_w, out_h):
    """Separable exact area-weighted downsampling (arbitrary aspect ratios)."""
    a = np.asarray(arr, dtype=np.float64)
    h, w = a.shape
    out_w, out_h = int(out_w), int(out_h)
    x_map = _axis_overlaps(w, out_w)
    y_map = _axis_overlaps(h, out_h)
    tmp = np.zeros((h, out_w), dtype=np.float64)
    for j, (idx, wt) in enumerate(x_map):
        tmp[:, j] = a[:, idx] @ wt
    out = np.zeros((out_h, out_w), dtype=np.float64)
    for i, (idx, wt) in enumerate(y_map):
        out[i, :] = wt @ tmp[idx, :]
    return out.astype(np.float32)


def validate_river_feature(feat):
    if not isinstance(feat, dict) or feat.get("type") != "Feature":
        raise ValueError("river must be a GeoJSON Feature")
    geom = feat.get("geometry") or {}
    if geom.get("type") != "LineString":
        raise ValueError("river geometry must be LineString")
    coords = geom.get("coordinates")
    if not isinstance(coords, list) or len(coords) < 2:
        raise ValueError("river LineString needs at least 2 points")
    for pt in coords:
        if not (isinstance(pt, (list, tuple)) and len(pt) >= 2):
            raise ValueError("invalid river coordinate")
        lon, lat = float(pt[0]), float(pt[1])
        if not (-360.0 <= lon <= 360.0 and -90.0 <= lat <= 90.0):
            raise ValueError("river coordinate out of range")
    props = feat.get("properties") or {}
    for k in ("river_id", "name", "tier", "width_scale", "source_type"):
        if k not in props:
            raise ValueError("river properties missing " + k)
    if int(props["tier"]) not in (1, 2, 3):
        raise ValueError("river tier must be 1/2/3")
    if props["source_type"] not in ("auto_d8", "manual"):
        raise ValueError("river source_type must be auto_d8 or manual")
    if not isinstance(props["river_id"], str) or not props["river_id"]:
        raise ValueError("river_id must be a non-empty string")
    return True


def validate_river_collection(obj):
    if not isinstance(obj, dict) or obj.get("type") != "FeatureCollection":
        raise ValueError("rivers.geojson must be a FeatureCollection")
    feats = obj.get("features")
    if not isinstance(feats, list):
        raise ValueError("rivers.features must be a list")
    for f in feats:
        validate_river_feature(f)
    return True


def validate_lake_collection(obj):
    if not isinstance(obj, dict) or obj.get("type") != "FeatureCollection":
        raise ValueError("water_lakes.geojson must be a FeatureCollection")
    for f in obj.get("features", []):
        if not isinstance(f, dict) or f.get("type") != "Feature":
            raise ValueError("lake must be a GeoJSON Feature")
        g = f.get("geometry") or {}
        if g.get("type") not in ("Polygon", "MultiPolygon"):
            raise ValueError("lake geometry must be Polygon/MultiPolygon")
    return True


class Project:
    def __init__(self, name, path=None):
        self.name = name
        self.path = Path(path) if path else (PROJECTS_DIR / name)
        self._undo = []
        self._derived = None
        self._derived_mtime = None
        self._explain_cache = {}
        self.reload()

    # ---------------- basic load/save ----------------
    def reload(self):
        self.path = Path(self.path)
        manifest_path = self.path / "project.json"
        if not manifest_path.exists():
            raise FileNotFoundError(f"project not found: {self.name}")
        self.manifest = read_json(manifest_path)
        hg = self.manifest["grids"]["highres"]
        eg = self.manifest["grids"]["engine"]
        self.width = int(hg["width"])
        self.height = int(hg["height"])
        self.ew = int(eg["width"])
        self.eh = int(eg["height"])
        self.sea_level_m = float(self.manifest.get("sea_level_m", 0.0))
        dem_path = self.path / hg.get("dem_path", "dem_highres.bin")
        arr = read_float32_bin(dem_path)
        if arr.size != self.width * self.height:
            raise ValueError(f"dem_highres.bin size mismatch: {arr.size} != {self.width*self.height}")
        self.dem = arr.reshape(self.height, self.width).astype(np.float32)
        self.state = default_editor_state()
        saved = read_json(self.path / "editor_state.json", {})
        if isinstance(saved, dict):
            self.state.update(saved)
        for sub in ("cache", "assets", "gallery", "exports", "climate_output"):
            ensure_dir(self.path / sub)

    def save_manifest(self):
        self._sync_manifest()
        atomic_write_json(self.path / "project.json", self.manifest)

    def _sync_manifest(self):
        self.manifest["schema_version"] = SCHEMA_PROJECT
        self.manifest["project_name"] = self.name
        self.manifest.setdefault("bounds_deg", list(DEFAULT_BOUNDS))
        self.manifest["sea_level_m"] = float(self.sea_level_m)
        pp = default_planet_params()
        pp.update(self.manifest.get("planet_params") or {})
        self.manifest["planet_params"] = pp
        self.manifest["grids"] = {
            "highres": {
                "width": self.width, "height": self.height,
                "dem_path": "dem_highres.bin", "dtype": "float32_le",
            },
            "engine": {
                "width": self.ew, "height": self.eh,
                "dem_path": "dem_engine.bin",
                "land_fraction_path": "land_fraction_engine.bin",
                "dtype": "float32_le",
            },
        }
        self.manifest["inputs"] = {
            "rivers_path": "rivers.geojson",
            "lakes_path": "water_lakes.geojson",
        }

    def save_dem(self):
        write_float32_bin(self.path / "dem_highres.bin", self.dem)

    def save_state(self):
        atomic_write_json(self.path / "editor_state.json", self.state)

    def bump(self, key, n=1):
        self.state[key] = int(self.state.get(key, 0)) + n
        self.save_state()

    # ---------------- rivers / lakes / overrides ----------------
    def load_rivers(self):
        obj = read_json(self.path / "rivers.geojson", None)
        if not obj:
            obj = empty_rivers()
        return obj

    def save_rivers(self, obj):
        validate_river_collection(obj)
        atomic_write_json(self.path / "rivers.geojson", obj)
        self.state["river_version"] = int(self.state.get("river_version", 0)) + 1
        self.save_state()
        return obj

    def load_lakes(self):
        obj = read_json(self.path / "water_lakes.geojson", None)
        if not obj:
            obj = empty_lakes()
        return obj

    def save_lakes(self, obj):
        validate_lake_collection(obj)
        atomic_write_json(self.path / "water_lakes.geojson", obj)
        return obj

    def load_overrides(self):
        obj = read_json(self.path / "climate_overrides.json", None)
        if not isinstance(obj, dict):
            obj = default_overrides()
        obj.setdefault("schema_version", SCHEMA_OVERRIDES)
        obj.setdefault("overrides", [])
        return obj

    def save_overrides(self, obj):
        obj.setdefault("schema_version", SCHEMA_OVERRIDES)
        obj.setdefault("overrides", [])
        atomic_write_json(self.path / "climate_overrides.json", obj)
        return obj

    # ---------------- bookmarks (UI v2 P2) ----------------
    # Studio-side annotation store persisted inside the project folder.
    # It is NOT part of Contract v1.0 (no required file, no schema change).
    def load_bookmarks(self):
        obj = read_json(self.path / "bookmarks.json", None)
        if not isinstance(obj, dict):
            obj = {"schema_version": SCHEMA_BOOKMARKS, "bookmarks": []}
        obj.setdefault("schema_version", SCHEMA_BOOKMARKS)
        if not isinstance(obj.get("bookmarks"), list):
            obj["bookmarks"] = []
        return obj

    def save_bookmarks(self, obj):
        obj.setdefault("schema_version", SCHEMA_BOOKMARKS)
        if not isinstance(obj.get("bookmarks"), list):
            obj["bookmarks"] = []
        atomic_write_json(self.path / "bookmarks.json", obj)
        return obj

    # ---------------- baseline & undo ----------------
    def baseline_path(self):
        return self.path / "cache" / "dem_baseline.bin"

    def ensure_baseline(self):
        bp = self.baseline_path()
        if not bp.exists():
            write_float32_bin(bp, self.dem)

    def load_baseline(self):
        bp = self.baseline_path()
        if bp.exists():
            a = read_float32_bin(bp)
            if a.size == self.width * self.height:
                return a.reshape(self.height, self.width).astype(np.float32)
        return self.dem.copy()

    def push_undo(self):
        self._undo.append((self.dem.copy(), int(self.state.get("terrain_sculpt_count", 0))))
        if len(self._undo) > 40:
            self._undo.pop(0)

    def undo(self):
        if not self._undo:
            return False
        item = self._undo.pop()
        if isinstance(item, tuple):
            self.dem, saved_sculpt = item
            self.state["terrain_sculpt_count"] = int(saved_sculpt)
        else:
            self.dem = item
        self.save_dem()
        self.state["terrain_version"] = int(self.state.get("terrain_version", 0)) + 1
        self.state["climate_stale"] = True
        self.save_state()
        self.invalidate_caches()
        return True

    def invalidate_caches(self):
        self._derived = None
        self._derived_mtime = None
        self._explain_cache.clear()
        # remove derived compact cache
        cache = self.path / "cache"
        for n in ("class_grid.npy", "mat.npy", "map.npy", "soil.npy", "sst.npy",
                  "streamlines.json", "climate_summary.json"):
            try:
                (cache / n).unlink()
            except OSError:
                pass
        try:
            for kind in ("tiles_terrain", "tiles_clay"):
                d = self.path / "assets" / kind
                if d.exists():
                    for f in d.rglob("*.png"):
                        try:
                            f.unlink()
                        except OSError:
                            pass
        except OSError:
            pass

    # ---------------- Contract pack ----------------
    def pack_contract(self):
        ensure_dir(self.path / "climate_output")
        ensure_dir(self.path / "assets")
        self._sync_manifest()
        sea = float(self.sea_level_m)
        land_mask = (self.dem > sea).astype(np.float32)
        dem_e = area_downsample_2d(self.dem.astype(np.float64), self.ew, self.eh)
        lf_e = area_downsample_2d(land_mask.astype(np.float64), self.ew, self.eh)
        lf_e = np.clip(lf_e, 0.0, 1.0)
        write_float32_bin(self.path / "dem_engine.bin", dem_e.astype(np.float32))
        write_float32_bin(self.path / "land_fraction_engine.bin", lf_e.astype(np.float32))
        # canonical standard input files must exist
        if not (self.path / "rivers.geojson").exists():
            atomic_write_json(self.path / "rivers.geojson", empty_rivers())
        else:
            validate_river_collection(self.load_rivers())
        if not (self.path / "water_lakes.geojson").exists():
            atomic_write_json(self.path / "water_lakes.geojson", empty_lakes())
        else:
            validate_lake_collection(self.load_lakes())
        if not (self.path / "climate_overrides.json").exists():
            atomic_write_json(self.path / "climate_overrides.json", default_overrides())
        atomic_write_json(self.path / "project.json", self.manifest)
        return {
            "project_json": str(self.path / "project.json"),
            "dem_engine": str(self.path / "dem_engine.bin"),
            "land_fraction": str(self.path / "land_fraction_engine.bin"),
            "engine_shape": [self.eh, self.ew],
            "highres_shape": [self.height, self.width],
        }

    def has_climate_output(self):
        out = self.path / "climate_output"
        return all((out / n).exists() for n in REQUIRED_ENGINE_OUTPUT_FILES)

    # ---------------- export ----------------
    def export_zip(self):
        exports = ensure_dir(self.path / "exports")
        out_path = exports / f"{self.name}_project.zip"
        buf = io.BytesIO()
        skip_dirs = {"cache", "assets", "exports", "gallery"}
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for p in sorted(self.path.rglob("*")):
                if not p.is_file():
                    continue
                rel = p.relative_to(self.path)
                if rel.parts and rel.parts[0] in skip_dirs:
                    continue
                if p.name == "editor_state.json":
                    continue
                zf.write(p, f"{self.name}/{rel.as_posix()}")
        atomic_write_bytes(out_path, buf.getvalue())
        return out_path


def create_project(name, width, height, dem, engine_width=None, engine_height=None,
                   sea_level_m=0.0, mode="procedural", seed=None,
                   rivers=None, lakes=None, project_root=None):
    """Create a standard project directory with given high-res DEM."""
    name = slug_project_name(name)
    root = Path(project_root) if project_root else PROJECTS_DIR
    ensure_dir(root)
    pdir = root / name
    if pdir.exists():
        raise FileExistsError(f"project already exists: {name}")
    dem = np.ascontiguousarray(dem, dtype=np.float32)
    if dem.ndim != 2 or dem.shape[1] != int(width) or dem.shape[0] != int(height):
        raise ValueError("dem shape does not match width/height")
    ensure_dir(pdir)
    for sub in ("cache", "assets", "gallery", "exports", "climate_output", "reports"):
        ensure_dir(pdir / sub)
    manifest = default_manifest(name, width, height, engine_width, engine_height,
                                sea_level_m=sea_level_m)
    atomic_write_json(pdir / "project.json", manifest)
    write_float32_bin(pdir / "dem_highres.bin", dem)
    atomic_write_json(pdir / "rivers.geojson", rivers or empty_rivers())
    atomic_write_json(pdir / "water_lakes.geojson", lakes or empty_lakes())
    atomic_write_json(pdir / "climate_overrides.json", default_overrides())
    state = default_editor_state()
    atomic_write_json(pdir / "editor_state.json", state)
    proj = Project(name, pdir)
    proj.ensure_baseline()
    proj.pack_contract()
    return proj


def list_projects(project_root=None):
    root = Path(project_root) if project_root else PROJECTS_DIR
    ensure_dir(root)
    out = []
    for p in sorted(root.iterdir()):
        if not p.is_dir() or not (p / "project.json").exists():
            continue
        try:
            m = read_json(p / "project.json")
            hg = m["grids"]["highres"]
            eg = m["grids"]["engine"]
            st = read_json(p / "editor_state.json", {}) or {}
            out.append({
                "name": p.name,
                "width": int(hg["width"]),
                "height": int(hg["height"]),
                "engine_width": int(eg["width"]),
                "engine_height": int(eg["height"]),
                "has_climate": bool(st.get("has_climate", False)) and
                (p / "climate_output" / "climate_meta.json").exists(),
                "terrain_version": int(st.get("terrain_version", 0)),
                "river_version": int(st.get("river_version", 0)),
                "climate_version": int(st.get("climate_version", 0)),
            })
        except Exception as exc:
            out.append({"name": p.name, "error": str(exc)})
    return out


def read_contract_project(path):
    """Independent reader/validator for Contract v1.0 projects."""
    path = Path(path)
    manifest = read_json(path / "project.json")
    if not manifest:
        raise ValueError("missing project.json")
    if manifest.get("schema_version") != SCHEMA_PROJECT:
        raise ValueError("bad schema_version")
    hg = manifest["grids"]["highres"]
    eg = manifest["grids"]["engine"]
    hw, hh = int(hg["width"]), int(hg["height"])
    ew, eh = int(eg["width"]), int(eg["height"])
    dem_h = read_float32_bin(path / hg["dem_path"])
    dem_e = read_float32_bin(path / eg["dem_path"])
    lf_e = read_float32_bin(path / eg["land_fraction_path"])
    if dem_h.size != hw * hh:
        raise ValueError("highres dem length mismatch")
    if dem_e.size != ew * eh:
        raise ValueError("engine dem length mismatch")
    if lf_e.size != ew * eh:
        raise ValueError("land fraction length mismatch")
    lf_e = lf_e.reshape(eh, ew)
    if np.isnan(lf_e).any() or float(lf_e.min()) < -1e-6 or float(lf_e.max()) > 1.0 + 1e-6:
        raise ValueError("land fraction out of [0,1]")
    rivers = read_json(path / manifest["inputs"]["rivers_path"])
    validate_river_collection(rivers)
    lakes = read_json(path / manifest["inputs"]["lakes_path"])
    validate_lake_collection(lakes)
    overrides = read_json(path / "climate_overrides.json", default_overrides())
    return {
        "manifest": manifest,
        "dem_highres": dem_h.reshape(hh, hw).astype(np.float32),
        "dem_engine": dem_e.reshape(eh, ew).astype(np.float32),
        "land_fraction": lf_e.astype(np.float32),
        "rivers": rivers,
        "lakes": lakes,
        "overrides": overrides,
        "highres_shape": (hh, hw),
        "engine_shape": (eh, ew),
    }
