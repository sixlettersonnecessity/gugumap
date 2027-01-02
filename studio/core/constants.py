# -*- coding: utf-8 -*-
"""Shared constants: paths, palettes, Peel 30-class Chinese legend."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROJECTS_DIR = ROOT / "projects"
ENGINE_DIR = ROOT / "engine"
WEB_DIR = ROOT / "web"
SCREENSHOTS_DIR = ROOT / "screenshots"
REPORTS_DIR = ROOT / "reports"

SCHEMA_PROJECT = "geoeditor-project-v1.0"
SCHEMA_CLIMATE = "geoeditor-climate-output-v1.0"
SCHEMA_OVERRIDES = "geoeditor-overrides-v1.0"
# UI v2 P2 bookmarks (studio-side annotation store; not part of Contract v1.0)
SCHEMA_BOOKMARKS = "geoeditor-bookmarks-v1.0"

DEFAULT_PLANET_PARAMS = {
    "radius_km": 6371.0,
    "gravity_g": 1.0,
    "axial_tilt_deg": 23.5,
    "insolation_scale": 1.0,
    "rotation_rate": 1.0,
    "surface_pressure_atm": 1.0,
    "greenhouse_scale": 1.0,
    "retrograde": False,
    "tidal_locked": False,
    "monsoon_strength": 1.0,
    "current_strength": 1.0,
}

DEFAULT_BOUNDS = [-180.0, 180.0, -90.0, 90.0]

# Peel / Koppen-Geiger 30 classes in Chinese.
# (code, chinese_name, hex_color)
PEEL_CLASSES = [
    ("Af", "热带雨林气候", "#1f4f9c"),
    ("Am", "热带季风气候", "#2b6cb0"),
    ("Aw", "热带草原气候", "#3d8fd1"),
    ("BWh", "热带沙漠气候", "#d73027"),
    ("BWk", "温带沙漠气候", "#e06c5a"),
    ("BSh", "热带半干旱气候", "#f08c4b"),
    ("BSk", "温带半干旱气候", "#e8b36b"),
    ("Csa", "地中海气候·炎夏", "#e6c84a"),
    ("Csb", "地中海气候·暖夏", "#c9cc5a"),
    ("Csc", "地中海气候·凉夏", "#a8b86a"),
    ("Cwa", "冬干亚热带气候", "#7cb342"),
    ("Cwb", "冬干温带气候", "#8fbf6f"),
    ("Cwc", "冬干亚寒带气候", "#9fcf9a"),
    ("Cfa", "亚热带季风气候", "#2e8b57"),
    ("Cfb", "温带海洋性气候", "#4caf7a"),
    ("Cfc", "亚寒带海洋性气候", "#70c4a8"),
    ("Dsa", "夏干亚寒带·炎夏", "#9b6fb3"),
    ("Dsb", "夏干亚寒带·暖夏", "#a984c4"),
    ("Dsc", "夏干亚寒带·凉夏", "#b79bd1"),
    ("Dsd", "夏干极寒亚寒带", "#c3b0dc"),
    ("Dwa", "冬干亚寒带季风·炎夏", "#6b6fc4"),
    ("Dwb", "冬干亚寒带季风·暖夏", "#8085d2"),
    ("Dwc", "冬干亚寒带季风·凉夏", "#989ddb"),
    ("Dwd", "冬干极寒亚寒带", "#aeb2e4"),
    ("Dfa", "温带大陆性湿润·炎夏", "#5e8fb5"),
    ("Dfb", "温带大陆性湿润·暖夏", "#7ba6c7"),
    ("Dfc", "亚寒带大陆性气候", "#9abfd6"),
    ("Dfd", "极寒大陆性气候", "#b8d3e3"),
    ("ET", "苔原气候", "#9e9e9e"),
    ("EF", "冰原气候", "#d9d9d9"),
]
PEEL_BY_CODE = {c: {"code": c, "name": n, "color": col, "index": i}
                for i, (c, n, col) in enumerate(PEEL_CLASSES)}
PEEL_CODE_TO_INDEX = {c: i for i, (c, _, _) in enumerate(PEEL_CLASSES)}
OCEAN_CLASS_INDEX = 255


def hex_to_rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


PEEL_RGB = [hex_to_rgb(c[2]) for c in PEEL_CLASSES]

# Elevation hypsometric palette: (meters, hex)
ELEVATION_STOPS = [
    (-9000, "#06111f"),
    (-5000, "#0a2138"),
    (-2500, "#0e3452"),
    (-300, "#155273"),
    (0, "#237a86"),
    (80, "#3d8158"),
    (500, "#5f9648"),
    (1200, "#9ca552"),
    (2200, "#b6955f"),
    (3400, "#9d7f67"),
    (4600, "#c5bdb1"),
    (6200, "#f2f5f8"),
    (9000, "#ffffff"),
]
ELEVATION_RGB = [(m, hex_to_rgb(c)) for m, c in ELEVATION_STOPS]

TEMP_STOPS = [
    (-40, "#2b1a6b"),
    (-20, "#2554a3"),
    (-5, "#3fa7d6"),
    (5, "#7ad6c8"),
    (15, "#f3e37c"),
    (25, "#f29a4b"),
    (35, "#c83e3e"),
    (45, "#6b1010"),
]
PRECIP_STOPS = [
    (0, "#2b2118"),
    (20, "#6b4b2a"),
    (60, "#b08a3e"),
    (150, "#6aa35a"),
    (300, "#2f8f9a"),
    (600, "#2563ab"),
    (1200, "#1c3f8a"),
]

# River styles shared by UI and export / posters.
# tier -> (headwater_px_at_1024, mouth_px_at_1024)
RIVER_TIER_WIDTH = {
    1: (1.0, 5.0),   # 大江主干
    2: (0.7, 2.6),   # 一级支流
    3: (0.5, 1.3),   # 细溪
}
RIVER_WIDTH_EXPONENT = 0.85
RIVER_TIER_NAMES = {1: "大江主干", 2: "一级支流", 3: "细溪"}


def river_width_px(tier, fraction, width_scale=1.0, map_width=1024.0):
    """Shared river width law: base + (mouth-base) * f^0.85, scaled by width_scale
    and resolution-normalised so 16K export and Robinson poster have identical
    geographic river widths. At map_width=1024 the base widths are exactly
    1.0->5.0 / 0.7->2.6 / 0.5->1.3 px.
    """
    t = int(tier) if int(tier) in RIVER_TIER_WIDTH else 2
    base, mouth = RIVER_TIER_WIDTH[t]
    f = min(1.0, max(0.0, float(fraction)))
    w = (base + (mouth - base) * (f ** RIVER_WIDTH_EXPONENT)) * float(width_scale)
    w *= float(map_width) / 1024.0
    return max(0.35 * (float(map_width) / 1024.0), w)
