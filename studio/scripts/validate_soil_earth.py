# -*- coding: utf-8 -*-
"""Compare the studio soil inference against LOCAL reference data.

Design rules (XUZHI-SOIL-001):
  * this script NEVER downloads anything - it only reads files that already
    exist on this machine;
  * when no local reference data is present it exits cleanly with a clear
    "SKIPPED" report instead of failing or inventing numbers;
  * the reserved interfaces cover a plain CSV, SoilGrids style CSV exports
    and WoSIS style profile exports.

Local reference data is looked up in this order:
  1. --csv <path> given on the command line
  2. $GEO_EDITOR_SOIL_REFERENCE_DIR
  3. <studio>/data/soil_reference/*.csv
  4. <project>/soil_reference/*.csv

CSV columns that are understood (extra columns are ignored):
  lon, lat                     - required, decimal degrees
  soil_class | wrb | soil      - optional WRB class name to compare
  ph | pH                      - optional pH
  sand | sand_pct              - optional sand %
  silt | silt_pct              - optional silt %
  clay | clay_pct              - optional clay %
  organic_matter | om         - optional organic matter %

Usage:
  python studio/scripts/validate_soil_earth.py --project gross_world
  python studio/scripts/validate_soil_earth.py --project gross_world \
      --csv C:\\data\\soilgrids_sample.csv --out report.json
"""
from __future__ import print_function

import argparse
import csv
import json
import os
import sys
from pathlib import Path

STUDIO_ROOT = Path(__file__).resolve().parent.parent
if str(STUDIO_ROOT) not in sys.path:
    sys.path.insert(0, str(STUDIO_ROOT))

from core import soil as SOIL  # noqa: E402

REFERENCE_DIR_NAME = "soil_reference"
NAME_ALIASES = {
    "lon": ("lon", "long", "longitude", "x"),
    "lat": ("lat", "latitude", "y"),
    "soil_class": ("soil_class", "wrb", "soil", "soil_type", "wrb_class"),
    "ph": ("ph", "phh2o", "ph_value"),
    "sand": ("sand", "sand_pct", "sand_top", "sandcontent"),
    "silt": ("silt", "silt_pct", "siltcontent"),
    "clay": ("clay", "clay_pct", "claycontent"),
    "organic_matter": ("organic_matter", "om", "organic_matter_pct", "soc"),
}


def _norm_key(key):
    return str(key or "").strip().lower().replace(" ", "_")


def _pick(row, field):
    for alias in NAME_ALIASES.get(field, ()):
        if alias in row and str(row[alias]).strip() != "":
            return row[alias]
    return None


def _to_float(value):
    if value is None:
        return None
    try:
        return float(str(value).strip())
    except (TypeError, ValueError):
        return None


def find_reference_csv(project_path, explicit=None):
    """Locate a local reference CSV. Returns (path, reason)."""
    if explicit:
        p = Path(explicit)
        return (p, "explicit") if p.exists() else (None, "explicit path not found: %s" % p)
    env_dir = os.environ.get("GEO_EDITOR_SOIL_REFERENCE_DIR")
    candidates = []
    if env_dir:
        candidates.append(Path(env_dir))
    candidates.append(STUDIO_ROOT / "data" / REFERENCE_DIR_NAME)
    if project_path:
        candidates.append(Path(project_path) / REFERENCE_DIR_NAME)
    for d in candidates:
        if not d.exists() or not d.is_dir():
            continue
        for p in sorted(d.glob("*.csv")):
            return p, "auto-discovered in %s" % d
    return None, "no local reference data found"


def read_reference(path):
    """Read a reference CSV into a list of dicts with normalised keys."""
    rows = []
    with open(str(path), "r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        for raw in reader:
            row = {_norm_key(k): v for k, v in raw.items()}
            lon = _to_float(_pick(row, "lon"))
            lat = _to_float(_pick(row, "lat"))
            if lon is None or lat is None:
                continue
            rows.append({
                "lon": lon, "lat": lat,
                "soil_class": _pick(row, "soil_class"),
                "ph": _to_float(_pick(row, "ph")),
                "sand": _to_float(_pick(row, "sand")),
                "silt": _to_float(_pick(row, "silt")),
                "clay": _to_float(_pick(row, "clay")),
                "organic_matter": _to_float(_pick(row, "organic_matter")),
            })
    return rows


def _class_match(a, b):
    """Loose WRB name comparison (case, spaces and '/' vs ' ' insensitive)."""
    if not a or not b:
        return None
    na = str(a).strip().lower().replace("/", " ").replace("-", " ")
    nb = str(b).strip().lower().replace("/", " ").replace("-", " ")
    na = " ".join(na.split())
    nb = " ".join(nb.split())
    if na == nb:
        return True
    for cls in SOIL.SOIL_CLASSES:
        cn = cls["code"].lower()
        nn = cls["name"].split(" / ")[0].lower()
        if na == cn or na == nn or nb == cn or nb == nn:
            return cn == nn or na in (cn, nn) or nb in (cn, nn)
    return False


def compare(project, rows, ph_tol=0.6, tex_tol=12.0):
    """Compare the studio inference with the reference rows."""
    stats = {
        "sampled": 0, "matched_class": 0, "class_mismatch": 0, "class_unknown": 0,
        "ph_samples": 0, "ph_sum_abs": 0.0, "ph_max_abs": 0.0,
        "tex_samples": 0, "tex_sum_abs": 0.0, "tex_max_abs": 0.0,
        "worst_ph": None, "worst_tex": None,
    }
    details = []
    for row in rows:
        try:
            pt = SOIL.point(project, row["lon"], row["lat"])
        except Exception:
            continue
        if not pt or not pt.get("available"):
            continue
        stats["sampled"] += 1
        props = pt.get("properties") or {}
        rec = {"lon": row["lon"], "lat": row["lat"],
               "studio_class": (pt.get("dominant_soil") or {}).get("name")}
        if row["soil_class"]:
            m = _class_match(row["soil_class"], (pt.get("dominant_soil") or {}).get("code"))
            if m is None:
                stats["class_unknown"] += 1
            elif m:
                stats["matched_class"] += 1
            else:
                stats["class_mismatch"] += 1
                rec["reference_class"] = row["soil_class"]
        if row["ph"] is not None and props.get("ph") is not None:
            d = abs(float(props["ph"]) - float(row["ph"]))
            stats["ph_samples"] += 1
            stats["ph_sum_abs"] += d
            stats["ph_max_abs"] = max(stats["ph_max_abs"], d)
            if stats["worst_ph"] is None or d > stats["worst_ph"]["abs_diff"]:
                stats["worst_ph"] = {"lon": row["lon"], "lat": row["lat"], "abs_diff": round(d, 3),
                                     "studio": round(float(props["ph"]), 2), "reference": row["ph"]}
        ref_tex = None
        if row["sand"] is not None and row["silt"] is not None and row["clay"] is not None:
            ref_tex = (row["sand"], row["silt"], row["clay"])
        elif row["sand"] is not None and row["clay"] is not None:
            ref_tex = (row["sand"], 100.0 - row["sand"] - row["clay"], row["clay"])
        if ref_tex is not None and props.get("sand_pct") is not None:
            st_tex = (float(props["sand_pct"]), float(props["silt_pct"]), float(props["clay_pct"]))
            d = max(abs(st_tex[i] - ref_tex[i]) for i in range(3))
            stats["tex_samples"] += 1
            stats["tex_sum_abs"] += d
            stats["tex_max_abs"] = max(stats["tex_max_abs"], d)
            if stats["worst_tex"] is None or d > stats["worst_tex"]["abs_diff"]:
                stats["worst_tex"] = {"lon": row["lon"], "lat": row["lat"], "abs_diff": round(d, 2),
                                      "studio": [round(v, 1) for v in st_tex],
                                      "reference": [round(v, 1) for v in ref_tex]}
        details.append(rec)
    stats["ph_mean_abs"] = round(stats["ph_sum_abs"] / stats["ph_samples"], 3) if stats["ph_samples"] else None
    stats["tex_mean_abs"] = round(stats["tex_sum_abs"] / stats["tex_samples"], 2) if stats["tex_samples"] else None
    stats["ph_within_tolerance"] = bool(stats["ph_max_abs"] <= ph_tol) if stats["ph_samples"] else None
    stats["tex_within_tolerance"] = bool(stats["tex_max_abs"] <= tex_tol) if stats["tex_samples"] else None
    return stats, details


def main(argv=None):
    ap = argparse.ArgumentParser(description="Local-only soil / earth validation (never downloads)")
    ap.add_argument("--project", default="", help="studio project name (default: the only one)")
    ap.add_argument("--csv", default="", help="local reference CSV (SoilGrids / WoSIS export)")
    ap.add_argument("--out", default="", help="optional JSON report path")
    ap.add_argument("--ph-tolerance", type=float, default=0.6, help="max accepted |pH difference")
    ap.add_argument("--texture-tolerance", type=float, default=12.0, help="max accepted texture difference (%%)")
    ap.add_argument("--max-details", type=int, default=40)
    args = ap.parse_args(argv)

    from core.project import Project, list_projects

    names = [p["name"] for p in list_projects()]
    name = args.project or (names[0] if len(names) == 1 else "")
    if not name:
        print(json.dumps({"status": "SKIPPED", "reason": "no project given and not exactly one project exists",
                          "projects": names}, ensure_ascii=False, indent=2))
        return 0
    try:
        project = Project(name)
    except Exception as exc:
        print(json.dumps({"status": "SKIPPED", "reason": "project not found: %s" % exc}, ensure_ascii=False, indent=2))
        return 0

    if not project.has_climate_output():
        report = {"status": "SKIPPED", "reason": "请先重算气候（项目 %s 无气候输出）" % name, "project": name}
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if args.out:
            Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return 0

    csv_path, reason = find_reference_csv(project.path, args.csv)
    if csv_path is None:
        report = {"status": "SKIPPED", "reason": reason,
                  "hint": "把本地 SoilGrids / WoSIS 导出 CSV 放到 studio/data/soil_reference/ 或用 --csv 指定；本脚本绝不联网下载。",
                  "project": name}
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if args.out:
            Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return 0

    rows = read_reference(csv_path)
    if not rows:
        report = {"status": "SKIPPED", "reason": "reference CSV has no usable lon/lat rows",
                  "csv": str(csv_path)}
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if args.out:
            Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return 0

    stats, details = compare(project, rows, args.ph_tolerance, args.texture_tolerance)
    ok = True
    if stats["ph_within_tolerance"] is False:
        ok = False
    if stats["tex_within_tolerance"] is False:
        ok = False
    report = {
        "status": "OK" if ok else "DEVIATION",
        "project": name,
        "csv": str(csv_path),
        "reference_source": reason,
        "stats": stats,
        "details": details[:args.max_details],
        "note": "对比仅用于校准检查；studio 输出为推理结果（PHYS_INFERRED / MANUAL_OVERRIDE / GEOLOGICAL_PROBABILITY）。",
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if args.out:
        Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
