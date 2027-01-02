# -*- coding: utf-8 -*-
"""Fuzzy soil / geology inference (clean-room SoLIM-style, pure NumPy).

Scientific reference (concept level only, no third-party code copied):
  * fuzzy soil-landscape reasoning after SoLIM / iSoLIM (A-Xing Zhu et al.)
  * terrain wetness index (Beven & Kirkby 1979) + height above nearest drainage
    (Nobre et al. 2011) - see core/geology.py
  * WRB 2022 (IUSS, 4th ed.) soil group semantics for the 17 selected classes
  * parent material / orogenesis ideas after "Songs of the Eons"

Data discipline: every emitted number carries a source tag
  PHYS_INFERRED            - derived from terrain + climate by this engine
  MANUAL_OVERRIDE          - hand painted by the user (parent material / anthro)
  GEOLOGICAL_PROBABILITY   - derived mineralisation probability (not a claim)
Unknown stays unknown: no NaN ever leaves this module, and a project without
climate output returns a clean empty state ("please recompute climate first").
"""
import json
import math
import os
from pathlib import Path

import numpy as np

from . import climate as C
from . import geology as G

SOURCE_PHYS = "PHYS_INFERRED"
SOURCE_MANUAL = "MANUAL_OVERRIDE"
SOURCE_PROB = "GEOLOGICAL_PROBABILITY"

PARENT_MATERIALS = [
    ("granite_acid", "花岗岩 / 硅质酸性岩", "#b06a52"),
    ("limestone_carbonate", "石灰岩 / 碳酸盐岩", "#cfd2c4"),
    ("basalt_volcanic", "玄武岩 / 火山灰", "#5d5f6b"),
    ("sedimentary_loess", "冲积沉积 / 风成黄土", "#d8bd86"),
    ("evaporite_basin", "蒸发盐岩 / 内流盐盆", "#e3e0ea"),
]
PARENT_INDEX = {c: i for i, (c, _n, _col) in enumerate(PARENT_MATERIALS)}

ANTHRO_TAGS = [
    ("none", "无人类改造", "#7d8794"),
    ("irrigated_paddy", "灌溉稻田 / 沃土改良", "#7fc98a"),
    ("salinized", "次生盐碱化", "#d8b45a"),
    ("deforested_karst", "砍伐退化 / 石漠化", "#c08a86"),
]
ANTHRO_INDEX = {c: i for i, (c, _n, _col) in enumerate(ANTHRO_TAGS)}

# --- WRB 2022 selected soil groups ------------------------------------------
# props: om (organic matter %), ph, sand/silt/clay (%), depth (cm),
#        sal (0..1), drain (0..1), fert (0..100)
SOIL_CLASSES = [
    dict(code="Chernozem", name="黑钙土 / 黑土", color="#3b2c1c",
         props=dict(om=6.5, ph=7.2, sand=28, silt=55, clay=17, depth=120, sal=0.05, drain=0.72, fert=88),
         memb=dict(elevation=(20, 60, 320, 700), slope=(0, 0, 10, 26), mat=(1, 3, 18, 26),
                   map=(250, 330, 780, 1200), aridity=(0.35, 0.45, 1.1, 1.6),
                   twi=(2.0, 3.0, 7.0, 10.0)),
         parent={"sedimentary_loess": 1.0, "granite_acid": 0.55, "limestone_carbonate": 0.6}),
    dict(code="Fluvisols", name="冲积土", color="#ccd093",
         props=dict(om=3.5, ph=6.8, sand=42, silt=40, clay=18, depth=180, sal=0.08, drain=0.80, fert=84),
         memb=dict(elevation=(0, 0, 120, 400), slope=(0, 0, 5, 16), hand=(0, 0, 12, 45),
                   twi=(4.0, 5.0, 11.0, 13.0), map=(450, 550, 2200, 3200),
                   aridity=(0.6, 0.8, 2.6, 3.2)),
         parent={"sedimentary_loess": 1.0, "basalt_volcanic": 0.5}),
    dict(code="Luvisols", name="棕壤 / 淋溶土", color="#8d6b3f",
         props=dict(om=2.6, ph=6.4, sand=38, silt=42, clay=20, depth=150, sal=0.05, drain=0.70, fert=78),
         memb=dict(elevation=(30, 80, 600, 1200), slope=(0, 0, 14, 32), mat=(4, 6, 17, 24),
                   map=(550, 650, 1400, 2400), aridity=(0.8, 0.95, 2.2, 3.0)),
         parent={"sedimentary_loess": 0.85, "granite_acid": 0.6, "limestone_carbonate": 0.7}),
    dict(code="Kastanozems", name="栗钙土 / 黄土过渡", color="#b5651d",
         props=dict(om=3.2, ph=7.4, sand=33, silt=48, clay=19, depth=110, sal=0.08, drain=0.60, fert=74),
         memb=dict(elevation=(60, 120, 700, 1400), slope=(0, 0, 13, 30), mat=(3, 5, 15, 22),
                   map=(220, 260, 480, 700), aridity=(0.22, 0.28, 0.7, 1.0)),
         parent={"sedimentary_loess": 0.95, "granite_acid": 0.5}),
    dict(code="Vertisols", name="变性土 / 黑棉土", color="#594a45",
         props=dict(om=4.0, ph=7.6, sand=20, silt=32, clay=48, depth=150, sal=0.15, drain=0.35, fert=80),
         memb=dict(elevation=(0, 0, 400, 900), slope=(0, 0, 6, 18), mat=(16, 19, 33, 40),
                   map=(350, 450, 1200, 2000), seasonality=(0.3, 0.38, 0.9, 1.0)),
         parent={"sedimentary_loess": 1.0, "basalt_volcanic": 0.8}),
    dict(code="Calcisols", name="钙积土", color="#ada37b",
         props=dict(om=1.4, ph=8.1, sand=35, silt=42, clay=23, depth=90, sal=0.12, drain=0.55, fert=58),
         memb=dict(elevation=(60, 120, 1100, 2200), slope=(0, 0, 18, 36), mat=(11, 13, 30, 38),
                   map=(120, 160, 560, 900), aridity=(0.1, 0.16, 0.6, 1.0)),
         parent={"limestone_carbonate": 1.0, "sedimentary_loess": 0.7}),
    dict(code="Ferralsols", name="砖红壤 / 强淋溶红壤", color="#b03a26",
         props=dict(om=2.2, ph=5.2, sand=55, silt=25, clay=20, depth=120, sal=0.05, drain=0.75, fert=42),
         memb=dict(elevation=(0, 0, 700, 1600), slope=(0, 0, 18, 36), mat=(19, 21, 34, 40),
                   map=(1100, 1300, 3200, 4500), aridity=(0.9, 1.1, 2.8, 3.4)),
         parent={"granite_acid": 0.85, "basalt_volcanic": 0.9, "sedimentary_loess": 0.4}),
    dict(code="Nitisols", name="暗红铁铝土", color="#7d3a2a",
         props=dict(om=3.6, ph=6.5, sand=33, silt=33, clay=34, depth=160, sal=0.06, drain=0.72, fert=88),
         memb=dict(elevation=(0, 0, 600, 1400), slope=(1, 3, 18, 34), mat=(19, 21, 31, 37),
                   map=(950, 1100, 2400, 3400), aridity=(0.85, 1.0, 2.5, 3.2)),
         parent={"basalt_volcanic": 1.0}),
    dict(code="Podzols", name="灰化土", color="#c9c1b4",
         props=dict(om=3.0, ph=4.4, sand=62, silt=30, clay=8, depth=70, sal=0.03, drain=0.78, fert=34),
         memb=dict(elevation=(60, 120, 900, 1800), slope=(0, 0, 18, 38), mat=(-3, -1, 9, 16),
                   map=(450, 550, 1300, 2200), cold=(0, 1, 7, 10)),
         parent={"granite_acid": 1.0, "sedimentary_loess": 0.5}),
    dict(code="Histosols", name="泥炭土", color="#3e4a2a",
         props=dict(om=28.0, ph=5.6, sand=12, silt=58, clay=30, depth=210, sal=0.05, drain=0.12, fert=52),
         memb=dict(elevation=(0, 0, 120, 400), slope=(0, 0, 3, 12), hand=(0, 0, 6, 25),
                   twi=(6.5, 7.5, 12.0, 14.0), mat=(-6, -3, 20, 28)),
         parent={"sedimentary_loess": 0.8, "evaporite_basin": 0.6}),
    dict(code="Gleysols", name="潜育土", color="#4f7a86",
         props=dict(om=4.2, ph=6.6, sand=28, silt=48, clay=24, depth=110, sal=0.12, drain=0.22, fert=62),
         memb=dict(elevation=(0, 0, 300, 700), slope=(0, 0, 5, 16), hand=(0, 0, 18, 50),
                   twi=(5.5, 6.5, 12.0, 14.0), map=(450, 550, 1800, 2800)),
         parent={"sedimentary_loess": 0.7, "granite_acid": 0.5}),
    dict(code="Solonchaks", name="盐碱土", color="#eef2e6",
         props=dict(om=1.8, ph=8.4, sand=42, silt=38, clay=20, depth=70, sal=0.72, drain=0.30, fert=26),
         memb=dict(elevation=(-20, 0, 300, 700), slope=(0, 0, 7, 20), hand=(0, 0, 25, 70),
                   aridity=(0.02, 0.06, 0.42, 0.7), mat=(11, 13, 36, 42)),
         parent={"evaporite_basin": 1.0, "sedimentary_loess": 0.45}),
    dict(code="Arenosols", name="荒漠风沙土", color="#d9ab63",
         props=dict(om=0.5, ph=6.5, sand=88, silt=9, clay=3, depth=60, sal=0.04, drain=0.85, fert=14),
         memb=dict(elevation=(0, 0, 600, 1400), slope=(0, 0, 14, 32),
                   map=(0, 0, 220, 520), aridity=(0.01, 0.03, 0.36, 0.8)),
         parent={"sedimentary_loess": 0.9, "evaporite_basin": 0.5}),
    dict(code="Leptosols", name="山地石质薄土", color="#8a8175",
         props=dict(om=1.6, ph=6.2, sand=48, silt=34, clay=18, depth=25, sal=0.05, drain=0.66, fert=30),
         memb=dict(elevation=(250, 450, 2600, 4000), slope=(12, 20, 50, 70),
                   mat=(-8, -4, 24, 32)),
         parent={"granite_acid": 0.95, "limestone_carbonate": 0.95, "basalt_volcanic": 0.7}),
    dict(code="Cryosols", name="永冻 / 苔原土", color="#a8cbe0",
         props=dict(om=6.0, ph=5.2, sand=40, silt=42, clay=18, depth=55, sal=0.04, drain=0.50, fert=28),
         memb=dict(elevation=(150, 300, 2600, 4000), mat=(-30, -25, 0, 6), cold=(4, 6, 12, 12)),
         parent={"granite_acid": 0.6, "sedimentary_loess": 0.5}),
    dict(code="Andosols", name="火山灰土", color="#4b4a70",
         props=dict(om=6.5, ph=6.2, sand=25, silt=55, clay=20, depth=190, sal=0.05, drain=0.78, fert=92),
         memb=dict(elevation=(0, 0, 1500, 3000), slope=(0, 0, 22, 42), mat=(4, 7, 24, 32),
                   map=(700, 900, 2400, 3600)),
         parent={"basalt_volcanic": 1.0}),
    dict(code="Anthrosols", name="人为改造土", color="#7ea03a",
         props=dict(om=4.5, ph=6.8, sand=38, silt=45, clay=17, depth=120, sal=0.06, drain=0.72, fert=95),
         memb=dict(elevation=(0, 0, 220, 700), slope=(0, 0, 6, 20), hand=(0, 0, 10, 40),
                   twi=(0.50, 0.62, 1.02, 1.22), map=(600, 700, 2400, 3400)),
         parent={"sedimentary_loess": 0.9}),
]
# WRB group short codes (used by the dynamic legend / probe readout).
WRB_SHORT = {
    "Chernozem": "CH",
    "Fluvisols": "FL",
    "Luvisols": "LV",
    "Kastanozems": "KS",
    "Vertisols": "VR",
    "Calcisols": "CA",
    "Ferralsols": "FR",
    "Nitisols": "NT",
    "Podzols": "PZ",
    "Histosols": "HS",
    "Gleysols": "GL",
    "Solonchaks": "SC",
    "Arenosols": "AR",
    "Leptosols": "LP",
    "Cryosols": "CR",
    "Andosols": "AN",
    "Anthrosols": "AT",
}
WRB_SHORT_INDEX = {v: k for k, v in WRB_SHORT.items()}

# --- map-normalised factor preferences ------------------------------------
# The physical TWI (ln(a / tan beta), a in m^2) saturates on a planet sized
# grid, so the fuzzy engine uses the per-map relative wetness (0..1) and the
# signed profile curvature (-1..1) instead.  Both physical fields stay
# available in the probe card; only the inference scale changes.
# TWI_PREF: relative wetness knots (x0,x1,x2,x3) -> [0,1,1,0].
TWI_PREF = {
    "Chernozem": (0.08, 0.20, 0.42, 0.62),
    "Fluvisols": (0.42, 0.52, 0.90, 1.20),
    "Gleysols": (0.50, 0.62, 1.02, 1.22),
    "Histosols": (0.62, 0.74, 1.05, 1.25),
}
# CURV_PREF: signed profile curvature knots; negative = concave (valley),
# positive = convex (ridge / crest).
CURV_PREF = {
    "Chernozem": (-0.40, -0.10, 0.30, 0.65),
    "Fluvisols": (-0.85, -0.45, -0.02, 0.32),
    "Luvisols": (-0.45, -0.12, 0.30, 0.70),
    "Kastanozems": (-0.35, -0.05, 0.38, 0.75),
    "Vertisols": (-0.35, 0.00, 0.45, 0.85),
    "Calcisols": (-0.15, 0.10, 0.55, 0.90),
    "Ferralsols": (-0.40, -0.05, 0.40, 0.78),
    "Nitisols": (-0.35, -0.02, 0.42, 0.82),
    "Podzols": (-0.08, 0.12, 0.52, 0.90),
    "Histosols": (-0.85, -0.50, -0.05, 0.30),
    "Gleysols": (-0.88, -0.55, -0.08, 0.28),
    "Solonchaks": (-0.80, -0.45, -0.02, 0.33),
    "Arenosols": (-0.10, 0.15, 0.55, 0.92),
    "Leptosols": (-0.12, 0.08, 0.50, 0.88),
    "Cryosols": (-0.12, 0.08, 0.50, 0.88),
    "Andosols": (-0.30, 0.00, 0.45, 0.85),
    "Anthrosols": (-0.75, -0.40, 0.00, 0.35),
}

for _cls in SOIL_CLASSES:
    _cls["memb"].pop("twi", None)
    _cls["memb"]["curv_profile"] = CURV_PREF[_cls["code"]]
    if _cls["code"] in TWI_PREF:
        _cls["memb"]["twi"] = TWI_PREF[_cls["code"]]

SOIL_INDEX = {c["code"]: i for i, c in enumerate(SOIL_CLASSES)}
N_SOIL = len(SOIL_CLASSES)

# factor weights of the fuzzy conjunction (SoLIM style)
FACTOR_WEIGHTS = dict(elevation=1.0, slope=1.2, curv_profile=0.8, twi=1.2, hand=1.2,
                       mat=1.0, map=1.0, aridity=1.0, seasonality=0.6, cold=0.8)
PARENT_WEIGHT = 1.6

# parent material modifiers on the continuous properties
PARENT_MOD = {
    "granite_acid": dict(ph=-0.4, fert=-6, depth=-15, sand=4, clay=-2),
    "limestone_carbonate": dict(ph=0.5, fert=3, depth=-10, drain=0.05),
    "basalt_volcanic": dict(ph=0.2, fert=12, depth=25, clay=4, sand=-3),
    "sedimentary_loess": dict(fert=5, depth=20, silt=6, sand=-3),
    "evaporite_basin": dict(sal=0.35, ph=0.6, fert=-14, drain=-0.10),
}
ANTHRO_MOD = {
    "none": dict(),
    "irrigated_paddy": dict(fert=18, om=2.5, ph=-0.2, drain=-0.12, sand=-6, clay=5),
    "salinized": dict(sal=0.40, fert=-22, ph=0.5),
    "deforested_karst": dict(om=-1.8, depth=-18, fert=-16),
}

OVERRIDES_FILE = "soil_overrides.json"
PARENT_BIN = "parent_material.bin"


# ---------------------------------------------------------------- utilities
def _sigmoid(x):
    return 1.0 / (1.0 + np.exp(-np.clip(x, -40.0, 40.0)))


def _trapezoid(values, knots):
    """Bell/trapezoid membership through (x0, x1, x2, x3) -> [0,1,1,0]."""
    x0, x1, x2, x3 = knots
    xs = np.array([x0, x1, x2, x3], dtype=np.float64)
    ys = np.array([0.0, 1.0, 1.0, 0.0], dtype=np.float64)
    return np.interp(np.asarray(values, dtype=np.float64), xs, ys)


def _norm01(v, mask):
    """Robust 0..1 normalisation of a field over the land mask (p2..p98)."""
    a = np.asarray(v, dtype=np.float64)
    if mask.any():
        lo, hi = np.percentile(a[mask], [2.0, 98.0])
    else:
        lo, hi = float(a.min()), float(a.max())
    if hi - lo < 1e-9:
        hi = lo + 1.0
    out = np.clip((a - lo) / (hi - lo), 0.0, 1.0)
    out[~mask] = 0.0
    return out.astype(np.float32)


def _norm_signed(v, mask):
    """Robust signed normalisation (median / MAD) into [-1, 1]."""
    a = np.asarray(v, dtype=np.float64)
    if mask.any():
        vals = a[mask]
        med = float(np.median(vals))
        mad = float(np.median(np.abs(vals - med)))
        scale = 1.4826 * mad
        if scale < 1e-12:
            scale = float(np.std(vals))
        if scale < 1e-12:
            scale = 1.0
    else:
        med, scale = 0.0, 1.0
    out = np.clip((a - med) / scale / 3.0, -1.0, 1.0)
    out[~mask] = 0.0
    return out.astype(np.float32)



def _clamp(a, lo, hi):
    return float(min(max(float(a), lo), hi))


def _texture(sand, silt, clay):
    """Strictly conservative texture triple: sum == 100.0 exactly."""
    s = max(0.0, float(sand)); si = max(0.0, float(silt)); c = max(0.0, float(clay))
    tot = s + si + c
    if tot <= 1e-9:
        return 33.4, 33.3, 33.3
    s, si, c = s * 100.0 / tot, si * 100.0 / tot, c * 100.0 / tot
    s = round(s, 1); si = round(si, 1); c = round(c, 1)
    c = round(100.0 - s - si, 1)
    if c < 0:
        c = 0.0
        s = round(s + si + c - 100.0, 1)
        si = round(100.0 - s, 1)
    return s, si, c


# ------------------------------------------------------- parent / anthro IO
def _overrides_path(project):
    return Path(project.path) / OVERRIDES_FILE


def load_overrides(project):
    p = _overrides_path(project)
    doc = {}
    try:
        if p.exists():
            doc = json.loads(p.read_text(encoding="utf-8")) or {}
    except Exception:
        doc = {}
    doc.setdefault("version", 1)
    doc.setdefault("parent_strokes", [])
    doc.setdefault("anthro_strokes", [])
    return doc


def save_overrides(project, doc):
    from .io_utils import atomic_write_json
    atomic_write_json(_overrides_path(project), doc)


def _disc_cells(w, h, lon, lat, radius_deg):
    """Flat indices of a lon/lat disc on the working grid."""
    lon = ((float(lon) + 180.0) % 360.0) - 180.0
    lat = float(lat)
    r = max(0.05, float(radius_deg))
    ys = np.arange(h)
    xs = np.arange(w)
    lat_c = 90.0 - (ys + 0.5) / h * 180.0
    lon_c = -180.0 + (xs + 0.5) / w * 360.0
    dlat = np.abs(lat_c - lat)
    dlon = np.abs(((lon_c - lon + 180.0) % 360.0) - 180.0) * np.cos(np.radians(lat))
    d = np.sqrt(dlon[None, :] ** 2 + dlat[:, None] ** 2)
    return d <= r


def _apply_strokes(codes, anthro, doc, w, h):
    """Paint the manual strokes onto the working-grid rasters."""
    manual = np.zeros((h, w), dtype=bool)
    for st in doc.get("parent_strokes") or []:
        try:
            mat = str(st.get("material"))
            idx = PARENT_INDEX[mat]
        except Exception:
            continue
        m = _disc_cells(w, h, st.get("lon", 0.0), st.get("lat", 0.0), st.get("radius_deg", 2.0))
        codes[m] = idx
        manual |= m
    for st in doc.get("anthro_strokes") or []:
        try:
            tag = str(st.get("tag"))
            idx = ANTHRO_INDEX[tag]
        except Exception:
            continue
        m = _disc_cells(w, h, st.get("lon", 0.0), st.get("lat", 0.0), st.get("radius_deg", 2.0))
        anthro[m] = idx
    return codes, anthro, manual


# ------------------------------------------------------------- inference
def _infer_parent(z, met, clim):
    """AUTO_INFERRED parent material scores (5 x h x w)."""
    h, w = z.shape
    elev = z
    relief = (elev - float(elev.min())) / max(1e-6, float(elev.max() - elev.min()))
    slope = met["slope_deg"]
    twi = met["twi_rel"]
    hand = met["hand"]
    aridity = clim["aridity"]
    mat = clim["mat"]
    # orogeny / mountain belt
    mountain = _sigmoid((slope - 11.0) / 7.0) * _sigmoid((elev - 320.0) / 420.0) * _sigmoid((relief - 0.35) / 0.18)
    # transitional plateau (karst belts)
    plateau = _sigmoid((slope - 4.0) / 9.0) * _sigmoid((14.0 - slope) / 9.0) * _sigmoid((elev - 120.0) / 320.0)
    # fluvial basin / flood plain
    basin = _sigmoid((8.0 - slope) / 6.0) * _sigmoid((twi - 0.55) / 0.20) * _sigmoid((600.0 - elev) / 700.0)
    basin = basin * (1.0 - 0.6 * _sigmoid((aridity - 0.28) / 0.16))
    # arid endoreic lowland
    arid_low = _sigmoid((0.48 - aridity) / 0.18) * _sigmoid((320.0 - elev) / 320.0) * _sigmoid((6.5 - slope) / 5.0)
    arid_low = arid_low * _sigmoid((hand - 4.0) / 18.0)
    # deterministic volcanic hotspots (a few percent, reserved for hand editing)
    yy = np.arange(h)[:, None] / max(1, h - 1)
    xx = np.arange(w)[None, :] / max(1, w - 1)
    field = (np.sin(xx * 21.0 + 0.7) * np.cos(yy * 17.0 - 0.4)
             + 0.7 * np.sin(xx * 7.3 + 1.9) * np.cos(yy * 9.1 + 0.2))
    thr = float(np.quantile(field, 0.985))
    hotspot = _sigmoid((field - thr) / 0.02) * _sigmoid((elev - 60.0) / 300.0)
    sc = np.zeros((5, h, w), dtype=np.float32)
    sc[0] = 0.95 * mountain                                   # granite_acid
    sc[1] = 0.70 * plateau * (1.0 - 0.55 * mountain)          # limestone_carbonate
    sc[2] = 0.80 * hotspot                                     # basalt_volcanic
    sc[3] = 0.85 * basin                                       # sedimentary_loess
    sc[4] = 0.80 * arid_low                                   # evaporite_basin
    sc += 0.02
    return sc


def _pet_mm(temp12, lat, dx_m=None):
    """FAO-56 Hargreaves reference evapotranspiration (mm per month)."""
    h, w = temp12.shape[1], temp12.shape[2]
    tmax = np.nan_to_num(np.nanmax(temp12, axis=0), nan=0.0)
    tmin = np.nan_to_num(np.nanmin(temp12, axis=0), nan=0.0)
    tmean = np.nan_to_num(np.nanmean(temp12, axis=0), nan=0.0)
    days = np.array([31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]).reshape(12, 1, 1)
    doy = np.array([15, 46, 74, 105, 135, 166, 196, 227, 258, 288, 319, 349]).reshape(12, 1, 1)
    phi = np.radians(lat)[None, :, None]
    dr = 1.0 + 0.033 * np.cos(2 * np.pi * doy / 365.0)
    dec = 0.409 * np.sin(2 * np.pi * doy / 365.0 - 1.39)
    cosw = np.clip(-np.tan(phi) * np.tan(dec), -1.0, 1.0)
    ws = np.arccos(cosw)
    ra = ((24 * 60 / np.pi) * 0.0820 * dr
          * (ws * np.sin(phi) * np.cos(dec)
             + np.cos(phi) * np.sin(dec) * (ws - np.sin(ws))))
    et0 = 0.0023 * ra * (tmean + 17.8) * np.sqrt(np.maximum(tmax - tmin, 0.0))
    pet = np.maximum(et0, 0.0) * days
    return np.clip(pet.sum(axis=0), 1.0, 6000.0)


def _climate_fields(project, h, w, dem=None):
    """Climate drivers on the working grid.

    The very same downscaling code as the studio climate pipeline is applied
    on the efficient soil working grid (<= 560 columns) instead of the full
    resolution DEM, so the whole soil map is built in seconds while keeping a
    single 口径 (mixed-coast land/ocean isolation, -6.5 C/km lapse, local
    orographic modifier and the manual climate overrides).
    """
    dem = np.asarray(dem if dem is not None else project.dem, dtype=np.float32)
    temp = precip = None
    try:
        fields = C._engine_fields_for_project(project)
        overrides = (project.load_overrides() or {}).get("overrides", [])
        ds = C.downscale_climate(dem, fields, sea_level=project.sea_level_m,
                                 overrides=overrides, lapse=-6.5, orographic=True)
        temp = np.asarray(ds["temp_surface"], dtype=np.float32)
        precip = np.asarray(ds["precip"], dtype=np.float32)
    except Exception:
        temp = precip = None
    if temp is None or temp.size == 0:
        d = C.derive_climate(project)
        temp = np.asarray(d["temp_surface"], dtype=np.float32)
        precip = np.asarray(d["precip"], dtype=np.float32)
    if temp.shape[1:] != (h, w):
        temp = G.block_mean_to(temp, h, w)
        precip = G.block_mean_to(precip, h, w)
    mat = np.nan_to_num(np.nanmean(temp, axis=0), nan=0.0)
    map_mm = np.nan_to_num(np.nansum(np.clip(precip, 0.0, None), axis=0), nan=0.0)
    monthly = np.nansum(precip, axis=0)
    seasonality = np.where(map_mm > 1.0,
                           (np.nan_to_num(np.nanmax(monthly, axis=0), nan=0.0)
                            - np.nan_to_num(np.nanmin(monthly, axis=0), nan=0.0))
                           / np.maximum(map_mm, 1.0), 0.0)
    cold = (temp < 0.0).sum(axis=0).astype(np.float32)
    lat = G.lat_axis(h)
    pet = _pet_mm(temp, lat)
    aridity = map_mm / pet
    return {
        "mat": mat.astype(np.float32),
        "map": map_mm.astype(np.float32),
        "aridity": aridity.astype(np.float32),
        "seasonality": seasonality.astype(np.float32),
        "cold": cold.astype(np.float32),
        "pet": pet.astype(np.float32),
        "temp12": temp.astype(np.float32),
        "precip12": precip.astype(np.float32),
    }


def _memberships(values, parent_codes, parent_scores, anthro_codes):
    """SoLIM-style fuzzy similarity vector (N_SOIL x h x w), rows sum to 1."""
    h, w = values["twi"].shape
    memb = np.zeros((N_SOIL, h, w), dtype=np.float32)
    for ci, cls in enumerate(SOIL_CLASSES):
        logm = np.zeros((h, w), dtype=np.float64)
        wsum = 0.0
        for factor, knots in (cls.get("memb") or {}).items():
            if factor not in values:
                continue
            m_f = _trapezoid(values[factor], knots)
            wt = FACTOR_WEIGHTS.get(factor, 1.0)
            logm += wt * np.log(np.maximum(m_f, 1e-4))
            wsum += wt
        # parent material preference
        pref = np.zeros((h, w), dtype=np.float64)
        for code, val in (cls.get("parent") or {}).items():
            idx = PARENT_INDEX.get(code)
            if idx is None:
                continue
            pref = np.maximum(pref, val * (parent_codes == idx))
        logm += PARENT_WEIGHT * np.log(np.maximum(pref, 0.03))
        wsum += PARENT_WEIGHT
        if wsum <= 0:
            wsum = 1.0
        memb[ci] = np.exp(logm / wsum).astype(np.float32)
    # anthropogenic overrides, applied on the normalised field and renormalised
    paddy = anthro_codes == ANTHRO_INDEX["irrigated_paddy"]
    salin = anthro_codes == ANTHRO_INDEX["salinized"]
    defor = anthro_codes == ANTHRO_INDEX["deforested_karst"]
    total = memb.sum(axis=0)
    total = np.where(total <= 1e-9, 1.0, total)
    memb /= total[None, :, :]
    if paddy.any():
        # a hand painted paddy is decisive: it is the only possible class there
        memb[:, paddy] = 0.0
        memb[SOIL_INDEX["Anthrosols"], paddy] = 1.0
    if salin.any():
        memb[SOIL_INDEX["Solonchaks"], salin] *= 2.2
        memb[:, salin] *= 0.9
    if defor.any():
        memb[SOIL_INDEX["Leptosols"], defor] *= 2.4
        memb[SOIL_INDEX["Calcisols"], defor] *= 1.5
    total = memb.sum(axis=0)
    total = np.where(total <= 1e-9, 1.0, total)
    memb /= total[None, :, :]
    return memb


def _properties(memb, parent_codes, anthro_codes, met, clim):
    """Blend the class property table and apply parent / anthro modifiers."""
    h, w = memb.shape[1], memb.shape[2]
    out = {}
    for key in ("om", "ph", "sand", "silt", "clay", "depth", "sal", "drain", "fert"):
        table = np.array([c["props"][key] for c in SOIL_CLASSES], dtype=np.float32).reshape(N_SOIL, 1, 1)
        out[key] = (memb * table).sum(axis=0)
    for pi, (code, _n, _c) in enumerate(PARENT_MATERIALS):
        mod = PARENT_MOD.get(code) or {}
        m = parent_codes == pi
        if not m.any():
            continue
        for key, delta in mod.items():
            out[key] = np.where(m, out[key] + delta, out[key])
    for ai, (code, _n, _c) in enumerate(ANTHRO_TAGS):
        mod = ANTHRO_MOD.get(code) or {}
        m = anthro_codes == ai
        if not m.any():
            continue
        for key, delta in mod.items():
            out[key] = np.where(m, out[key] + delta, out[key])
    # climate modifiers: cold reduces decomposition, extreme rain leaches
    cold = np.clip(clim["cold"] / 12.0, 0.0, 1.0)
    out["om"] = out["om"] * (1.0 - 0.25 * cold)
    out["depth"] = out["depth"] * (1.0 - 0.20 * cold)
    wet = _sigmoid((clim["map"] - 1600.0) / 700.0)
    out["ph"] = out["ph"] - 0.45 * wet
    out["fert"] = out["fert"] * (1.0 - 0.12 * wet)
    # texture must stay conservative
    tot = out["sand"] + out["silt"] + out["clay"]
    tot = np.where(tot <= 1e-6, 1.0, tot)
    for key in ("sand", "silt", "clay"):
        out[key] = out[key] * 100.0 / tot
    out["om"] = np.clip(out["om"], 0.0, 40.0)
    out["ph"] = np.clip(out["ph"], 4.0, 9.2)
    out["depth"] = np.clip(out["depth"], 10.0, 220.0)
    out["sal"] = np.clip(out["sal"], 0.0, 1.0)
    out["drain"] = np.clip(out["drain"], 0.0, 1.0)
    out["fert"] = np.clip(out["fert"], 0.0, 100.0)
    return out


def _assemblage(memb):
    """Dominant soil, top-3 companions and the normalised Shannon entropy."""
    h, w = memb.shape[1], memb.shape[2]
    flat = memb.reshape(N_SOIL, -1).T
    order = np.argsort(-flat, axis=1)[:, :4]
    dom = order[:, 0].reshape(h, w)
    ent = -(flat * np.log(np.maximum(flat, 1e-12))).sum(axis=1) / math.log(N_SOIL)
    ent = np.clip(ent, 0.0, 1.0)
    return order, dom, ent.reshape(h, w)


def _minerals(parent_scores, met, clim):
    """Derived mineralisation probability (GEOLOGICAL_PROBABILITY)."""
    slope = met["slope_deg"]
    twi = met["twi_rel"]
    elev = met.get("elev", np.zeros_like(slope))
    aridity = clim["aridity"]
    mat = clim["mat"]
    relief = _sigmoid((elev - np.percentile(elev, 55)) / 220.0)
    mountain = _sigmoid((slope - 12.0) / 8.0) * relief
    orographic = _sigmoid((twi - 0.55) / 0.20) * _sigmoid((slope - 8.0) / 9.0)
    acid = parent_scores[0] / 0.95
    basalt = parent_scores[2] / 0.80
    loess = parent_scores[3] / 0.85
    lime = parent_scores[1] / 0.70
    evap = parent_scores[4] / 0.80
    metal_base = np.clip(0.90 * mountain * orographic * (0.35 + 0.65 * acid), 0.0, 1.0)
    metal_precious = np.clip(0.85 * mountain * _sigmoid((basalt - 0.25) / 0.35)
                             * (0.30 + 0.70 * acid), 0.0, 1.0)
    coal_clay_lime = np.clip(0.55 * loess * _sigmoid((twi - 0.50) / 0.22)
                             + 0.60 * lime, 0.0, 1.0)
    salt = np.clip(0.90 * evap * _sigmoid((0.55 - aridity) / 0.22)
                   + 0.22 * _sigmoid((0.45 - aridity) / 0.20) * _sigmoid((25.0 - mat) / 12.0),
                   0.0, 1.0)
    return {
        "metal_base": metal_base.astype(np.float32),
        "metal_precious": metal_precious.astype(np.float32),
        "coal_clay_lime": coal_clay_lime.astype(np.float32),
        "salt": salt.astype(np.float32),
    }


# ------------------------------------------------------------ public API
def compute(project, force=False):
    """Compute (and cache) the soil inference for a project.

    Returns a dict with "available": False when the project has no climate
    output yet (clean empty state, never fake numbers).
    """
    cached = getattr(project, "_soil", None)
    if cached is not None and not force:
        return cached
    if not project.has_climate_output():
        state = {
            "available": False,
            "reason": "请先重算气候",
            "source": SOURCE_PHYS,
            "computed_at": None,
        }
        project._soil = state
        return state
    z, factor = G.downsample_dem(project.dem, 560)
    h, w = z.shape
    met = G.hydrology(z, project, project.sea_level_m)
    met["elev"] = z
    land = z > project.sea_level_m
    met["twi_rel"] = _norm01(met["twi"], land)
    met["curv_rel"] = _norm_signed(met["curv_profile"], land)
    clim = _climate_fields(project, h, w, z)
    doc = load_overrides(project)
    parent_scores = _infer_parent(z, met, clim)
    parent_codes = np.argmax(parent_scores, axis=0).astype(np.uint8)
    anthro_codes = np.zeros((h, w), dtype=np.uint8)
    parent_codes, anthro_codes, manual_mask = _apply_strokes(parent_codes, anthro_codes, doc, w, h)
    values = {
        "elevation": z,
        "slope": met["slope_deg"],
        "curv_profile": met["curv_rel"],
        "twi": met["twi_rel"],
        "hand": met["hand"],
        "mat": clim["mat"],
        "map": clim["map"],
        "aridity": clim["aridity"],
        "seasonality": clim["seasonality"],
        "cold": clim["cold"],
    }
    memb = _memberships(values, parent_codes, parent_scores, anthro_codes)
    props = _properties(memb, parent_codes, anthro_codes, met, clim)
    order, dom, ent = _assemblage(memb)
    minerals = _minerals(parent_scores, met, clim)
    res = {
        "available": True,
        "source": SOURCE_PHYS,
        "reason": None,
        "grid": {"w": int(w), "h": int(h), "factor": float(factor),
                 "dem_w": int(project.width), "dem_h": int(project.height)},
        "z": z,
        "metrics": met,
        "climate": clim,
        "parent_codes": parent_codes,
        "parent_scores": parent_scores,
        "anthro_codes": anthro_codes,
        "manual_mask": manual_mask,
        "membership": memb,
        "props": props,
        "order": order,
        "dominant": dom,
        "entropy": ent,
        "minerals": minerals,
        "land_mask": land,
    }
    project._soil = res
    _write_parent_bin(project, parent_codes, w, h)
    return res


def _write_parent_bin(project, codes, w, h):
    """Persist the effective parent material raster (never touched by climate)."""
    try:
        p = Path(project.path) / PARENT_BIN
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".bin.tmp")
        np.asarray(codes, dtype=np.uint8).tofile(str(tmp))
        os.replace(str(tmp), str(p))
    except Exception:
        pass


def state(project, force=False):
    """Lightweight availability check (no heavy computation)."""
    if not project.has_climate_output():
        return {"available": False, "reason": "请先重算气候", "source": SOURCE_PHYS}
    res = compute(project, force=force)
    return {"available": bool(res.get("available")), "reason": res.get("reason"),
            "source": res.get("source", SOURCE_PHYS),
            "grid": res.get("grid")}


def clear_cache(project):
    project._soil = None


def point(project, lon, lat):
    """Probe block for the right-hand card (soil & geology section)."""
    if not project.has_climate_output():
        return {"available": False, "reason": "请先重算气候", "source": SOURCE_PHYS}
    res = compute(project)
    w = res["grid"]["w"]
    h = res["grid"]["h"]
    land = bool(G.sample_grid(res["land_mask"].astype(np.float32), lon, lat, w, h) > 0.5)
    if not land:
        return {"available": False, "reason": "海洋格不参与土壤推理", "source": SOURCE_PHYS,
                "is_land": False}
    memb = res["membership"]
    px = G.sample_grid(memb.sum(axis=0), lon, lat, w, h)
    dom_idx = int(np.argmax(_cell_membership(res, lon, lat)))
    order_cell = _cell_membership(res, lon, lat)
    ranked = np.argsort(-order_cell)[:4]
    comps = []
    for ci in ranked:
        cls = SOIL_CLASSES[int(ci)]
        comps.append({"code": cls["code"], "short": WRB_SHORT.get(cls["code"], ""),
                      "name": cls["name"], "color": cls["color"],
                      "pct": round(float(order_cell[int(ci)]) * 100.0, 1),
                      "source": SOURCE_PHYS})
    dom = comps[0]
    props = {}
    for key in ("om", "ph", "sand", "silt", "clay", "depth", "sal", "drain", "fert"):
        props[key] = float(G.sample_grid(res["props"][key], lon, lat, w, h))
    s, si, c = _texture(props["sand"], props["silt"], props["clay"])
    pcode = int(PARENT_INDEX_BY_CELL(res, lon, lat))
    acode = int(ANTHRO_INDEX_BY_CELL(res, lon, lat))
    ent = float(G.sample_grid(res["entropy"], lon, lat, w, h))
    twi = float(G.sample_grid(res["metrics"]["twi"], lon, lat, w, h))
    hand = float(G.sample_grid(res["metrics"]["hand"], lon, lat, w, h))
    slope = float(G.sample_grid(res["metrics"]["slope_deg"], lon, lat, w, h))
    elev = float(G.sample_grid(res["z"], lon, lat, w, h))
    manual = bool(_manual_at(res, lon, lat))
    minerals = {}
    for k, v in res["minerals"].items():
        minerals[k] = round(float(G.sample_grid(v, lon, lat, w, h)), 3)
    return {
        "available": True,
        "reason": None,
        "source": SOURCE_PHYS,
        "is_land": True,
        "dominant_soil": {"code": dom["code"], "short": dom.get("short", ""),
                          "name": dom["name"], "color": dom["color"],
                          "pct": dom["pct"], "source": SOURCE_PHYS},
        "companions": comps[1:4],
        "all_members": comps,
        "uncertainty_entropy": round(ent, 4),
        "properties": {
            "organic_matter_pct": round(_clamp(props["om"], 0.0, 40.0), 2),
            "fertility_index": round(_clamp(props["fert"], 0.0, 100.0), 1),
            "ph": round(_clamp(props["ph"], 4.0, 9.2), 2),
            "sand_pct": s, "silt_pct": si, "clay_pct": c,
            "depth_cm": round(_clamp(props["depth"], 10.0, 220.0), 1),
            "salinity": round(_clamp(props["sal"], 0.0, 1.0), 3),
            "drainage": round(_clamp(props["drain"], 0.0, 1.0), 3),
        },
        "twi": round(twi, 2),
        "hand_m": round(hand, 1),
        "slope_deg": round(slope, 2),
        "elevation_m": round(elev, 1),
        "parent_material": {"code": PARENT_MATERIALS[pcode][0],
                            "name": PARENT_MATERIALS[pcode][1],
                            "color": PARENT_MATERIALS[pcode][2],
                            "source": SOURCE_MANUAL if manual else "AUTO_INFERRED"},
        "anthro_tag": {"code": ANTHRO_TAGS[acode][0], "name": ANTHRO_TAGS[acode][1],
                       "color": ANTHRO_TAGS[acode][2],
                       "source": SOURCE_MANUAL if acode else "AUTO_INFERRED"},
        "minerals": {"source": SOURCE_PROB, **minerals},
    }


def _cell_membership(res, lon, lat):
    w = res["grid"]["w"]
    h = res["grid"]["h"]
    memb = res["membership"]
    out = np.zeros(N_SOIL, dtype=np.float64)
    for ci in range(N_SOIL):
        out[ci] = G.sample_grid(memb[ci], lon, lat, w, h) or 0.0
    tot = out.sum()
    if tot <= 1e-9:
        out[:] = 1.0 / N_SOIL
    else:
        out /= tot
    return out


def PARENT_INDEX_BY_CELL(res, lon, lat):
    v = G.sample_grid(res["parent_codes"].astype(np.float32), lon, lat,
                      res["grid"]["w"], res["grid"]["h"])
    return int(round(v or 0))


def ANTHRO_INDEX_BY_CELL(res, lon, lat):
    v = G.sample_grid(res["anthro_codes"].astype(np.float32), lon, lat,
                      res["grid"]["w"], res["grid"]["h"])
    return int(round(v or 0))


def _manual_at(res, lon, lat):
    v = G.sample_grid(res["manual_mask"].astype(np.float32), lon, lat,
                      res["grid"]["w"], res["grid"]["h"])
    return (v or 0.0) > 0.5


def brush(project, kind, value, lon, lat, radius_deg=3.0):
    """Paint parent material or an anthropogenic tag (manual override)."""
    if kind not in ("parent", "anthro"):
        raise ValueError("unknown soil brush kind: " + str(kind))
    doc = load_overrides(project)
    if kind == "parent":
        if value not in PARENT_INDEX:
            raise ValueError("unknown parent material: " + str(value))
        doc["parent_strokes"].append({"lon": float(lon), "lat": float(lat),
                                      "radius_deg": float(radius_deg), "material": value})
    else:
        if value not in ANTHRO_INDEX:
            raise ValueError("unknown anthro tag: " + str(value))
        doc["anthro_strokes"].append({"lon": float(lon), "lat": float(lat),
                                      "radius_deg": float(radius_deg), "tag": value})
    save_overrides(project, doc)
    clear_cache(project)
    return {"ok": True, "kind": kind, "value": value,
            "parent_strokes": len(doc["parent_strokes"]),
            "anthro_strokes": len(doc["anthro_strokes"])}


def undo(project):
    """Undo the most recent soil stroke."""
    doc = load_overrides(project)
    if doc["parent_strokes"]:
        doc["parent_strokes"].pop()
    elif doc["anthro_strokes"]:
        doc["anthro_strokes"].pop()
    else:
        return {"ok": False, "reason": "没有可撤销的土壤笔刷"}
    save_overrides(project, doc)
    clear_cache(project)
    return {"ok": True}


def layer_arrays(project, kind="class"):
    """Raster payloads for the map overlay layers."""
    res = compute(project)
    if not res.get("available"):
        return None
    if kind == "class":
        idx = res["dominant"].astype(np.int32)
        rgba = np.zeros(idx.shape + (4,), dtype=np.uint8)
        for ci, cls in enumerate(SOIL_CLASSES):
            m = idx == ci
            if m.any():
                hexc = cls["color"].lstrip("#")
                rgba[m, 0] = int(hexc[0:2], 16)
                rgba[m, 1] = int(hexc[2:4], 16)
                rgba[m, 2] = int(hexc[4:6], 16)
                rgba[m, 3] = 235
        rgba[~res["land_mask"]] = (0, 0, 0, 0)
        return rgba
    if kind == "fertility":
        v = np.clip(res["props"]["fert"], 0.0, 100.0) / 100.0
        rgba = _ramp_rgba(v, res["land_mask"], ((120, 70, 40), (210, 180, 90), (90, 180, 110)))
        return rgba
    if kind == "parent":
        codes = res["parent_codes"]
        rgba = np.zeros(codes.shape + (4,), dtype=np.uint8)
        for pi, (_c, _n, col) in enumerate(PARENT_MATERIALS):
            m = codes == pi
            hexc = col.lstrip("#")
            rgba[m, 0] = int(hexc[0:2], 16)
            rgba[m, 1] = int(hexc[2:4], 16)
            rgba[m, 2] = int(hexc[4:6], 16)
            rgba[m, 3] = 225
        rgba[~res["land_mask"]] = (0, 0, 0, 0)
        return rgba
    if kind == "mineral":
        v = res["minerals"]["metal_base"]
        rgba = _ramp_rgba(v, res["land_mask"], ((30, 40, 60), (120, 90, 160), (240, 210, 120)))
        return rgba
    if kind == "entropy":
        v = np.clip(res["entropy"], 0.0, 1.0)
        rgba = _ramp_rgba(v, res["land_mask"], ((70, 110, 150), (215, 210, 160), (200, 90, 80)))
        return rgba
    return None


def _ramp_rgba(v, land, stops):
    t = np.clip(v, 0.0, 1.0)
    c0 = np.array(stops[0], dtype=np.float32)
    c1 = np.array(stops[1], dtype=np.float32)
    c2 = np.array(stops[2], dtype=np.float32)
    mid = 0.5
    rgb = np.where(t[..., None] < mid,
                   c0 + (c1 - c0) * (t / mid)[..., None],
                   c1 + (c2 - c1) * ((t - mid) / (1 - mid))[..., None])
    out = np.zeros(v.shape + (4,), dtype=np.uint8)
    out[..., :3] = np.clip(rgb, 0, 255).astype(np.uint8)
    out[..., 3] = np.where(land, 225, 0).astype(np.uint8)
    return out


def parent_shares(project):
    """Land share (percent) per parent material (manual strokes included)."""
    res = compute(project)
    if not res.get("available"):
        return []
    land = res["land_mask"]
    total = int(land.sum())
    if total <= 0:
        return []
    codes = res["parent_codes"]
    manual = res["manual_mask"]
    out = []
    for pi, (code, name, col) in enumerate(PARENT_MATERIALS):
        m = codes == pi
        cnt = int((m & land).sum())
        if cnt <= 0:
            continue
        out.append({"code": code, "name": name, "color": col, "count": cnt,
                    "pct": round(cnt * 100.0 / total, 2),
                    "manual": bool((m & manual).any())})
    out.sort(key=lambda d: -d["count"])
    return out


def anthro_shares(project):
    """Land share (percent) per anthropogenic tag."""
    res = compute(project)
    if not res.get("available"):
        return []
    land = res["land_mask"]
    total = int(land.sum())
    if total <= 0:
        return []
    codes = res["anthro_codes"]
    out = []
    for ai, (code, name, col) in enumerate(ANTHRO_TAGS):
        cnt = int(((codes == ai) & land).sum())
        if cnt <= 0:
            continue
        out.append({"code": code, "name": name, "color": col, "count": cnt,
                    "pct": round(cnt * 100.0 / total, 2)})
    out.sort(key=lambda d: -d["count"])
    return out



def legend_shares(project):
    """Land share (percent) per soil class for the dynamic legend card."""
    res = compute(project)
    if not res.get("available"):
        return []
    land = res["land_mask"]
    total = int(land.sum())
    if total <= 0:
        return []
    dom = res["dominant"]
    out = []
    for ci, cls in enumerate(SOIL_CLASSES):
        cnt = int(((dom == ci) & land).sum())
        if cnt <= 0:
            continue
        out.append({"code": cls["code"], "short": WRB_SHORT.get(cls["code"], ""),
                    "name": cls["name"], "color": cls["color"],
                    "count": cnt, "pct": round(cnt * 100.0 / total, 2)})
    out.sort(key=lambda d: -d["count"])
    return out
