# -*- coding: utf-8 -*-
"""Mixed-coast isolated downscaling, -6.5 C/km lapse, overrides, Peel 30 classes."""
import numpy as np
import pytest

from core import climate as C
from core.constants import OCEAN_CLASS_INDEX, PEEL_BY_CODE, PEEL_CLASSES


def _index_of(code):
    return PEEL_CLASSES.index(next(x for x in PEEL_CLASSES if x[0] == code))


def make_fields():
    """Engine 4x8 grid: cols 0-2 pure land, col 3 mixed 0.5, cols 4-7 pure ocean.
    Ocean near-surface temperature is poisoned with -999 to detect land leakage."""
    He, We = 4, 8
    lf = np.zeros((He, We), dtype=np.float32)
    lf[:, 0:3] = 1.0
    lf[:, 3] = 0.5
    lf[:, 4:8] = 0.0
    temp = np.full((12, He, We), -999.0, dtype=np.float32)
    temp[:, :, 0:4] = 20.0
    precip = np.zeros((12, He, We), dtype=np.float32)
    precip[:, :, 0:4] = 100.0
    precip[:, :, 4:8] = 5.0
    sst = np.full((12, He, We), np.nan, dtype=np.float32)
    sst[:, :, 0:3] = np.nan
    sst[:, :, 3] = 8.0
    sst[:, :, 4:8] = 12.0
    soil = np.zeros((12, He, We), dtype=np.float32)
    soil[:, :, 0:4] = 0.4
    soil[:, :, 4:8] = 0.05
    wind_u = np.zeros((12, He, We), dtype=np.float32)
    wind_v = np.zeros((12, He, We), dtype=np.float32)
    dem_eng = np.full((He, We), -3000.0, dtype=np.float32)
    dem_eng[:, 0:4] = 500.0
    return {"lf": lf, "temp": temp, "precip": precip, "sst": sst, "soil": soil,
            "wind_u": wind_u, "wind_v": wind_v, "dem_eng": dem_eng,
            "W": We, "H": He}


def make_dem_hr():
    Hh, Wh = 8, 16
    dem = np.full((Hh, Wh), -3000.0, dtype=np.float32)
    dem[:, 1:9] = 500.0          # high-res land columns 1..8
    dem[2, 2] = 1500.0           # explicit +1000 m pixel for lapse check
    return dem


def test_mixed_coast_land_ocean_strict_isolation():
    fields = make_fields()
    dem = make_dem_hr()
    res = C.downscale_climate(dem, fields, sea_level=0.0, overrides=None,
                              lapse=-6.5, orographic=True)
    # --- pure land pixel (row 2, col 2): only land-weighted interpolation
    assert np.isnan(res["sst"][:, 2, 2]).all(), "land SST must stay NaN"
    assert np.isfinite(res["temp_land"][:, 2, 2]).all()
    # 20 C at engine 500 m, high-res 1500 m -> -6.5 C/km * 1 km = 13.5 C
    assert np.allclose(res["temp_land"][:, 2, 2], 13.5, atol=1e-3)
    # land precip does not see ocean value 5, soil & surface follow land
    assert np.allclose(res["precip_land"][:, 2, 2], 100.0, atol=1e-3)
    assert np.allclose(res["precip"][:, 2, 2], 100.0, atol=1e-3)
    assert np.allclose(res["temp_surface"][:, 2, 2], 13.5, atol=1e-3)
    assert np.allclose(res["soil"][:, 2, 2], 0.4, atol=1e-3)

    # --- pure ocean pixel (row 2, col 13): only SST, never land near-surface temp
    assert np.isfinite(res["sst"][:, 2, 13]).all()
    assert np.allclose(res["sst"][:, 2, 13], 12.0, atol=1e-3)
    assert np.isnan(res["temp_land"][:, 2, 13]).all()
    assert np.allclose(res["temp_surface"][:, 2, 13], 12.0, atol=1e-3)
    assert np.allclose(res["precip"][:, 2, 13], 5.0, atol=1e-3)
    assert np.isnan(res["soil"][:, 2, 13]).all()
    # ocean SST never picks up the -999 ocean temperature sentinel or land values
    ocean_mask = ~res["land_mask"]
    assert np.isfinite(res["sst"][:, ocean_mask]).all()
    assert float(res["sst"][:, ocean_mask].min()) >= 8.0 - 1e-3
    # land temperatures never pick up the -999 sentinel
    land_mask = res["land_mask"]
    assert float(res["temp_land"][:, land_mask].min()) > -100.0

    # --- interior land pixel with no elevation offset stays at 20 C
    assert np.allclose(res["temp_land"][:, 4, 4], 20.0, atol=1e-3)
    # mixed-coast engine cell contributes land-weighted values only on land pixels
    assert np.isfinite(res["temp_land"][:, 2, 6]).all()
    assert np.allclose(res["temp_land"][:, 2, 6], 20.0, atol=1e-3)


def test_lapse_rate_is_exactly_minus_6_5_c_per_km():
    fields = make_fields()
    dem = make_dem_hr()
    base = C.downscale_climate(dem, fields, sea_level=0.0, lapse=-6.5, orographic=False)
    dem2 = dem.copy()
    dem2[4, 4] = 1500.0   # +1000 m above engine reference 500 m
    hi = C.downscale_climate(dem2, fields, sea_level=0.0, lapse=-6.5, orographic=False)
    diff = hi["temp_land"][0, 4, 4] - base["temp_land"][0, 4, 4]
    assert abs(float(diff) - (-6.5)) < 1e-3
    dem3 = dem.copy()
    dem3[4, 4] = 100.0    # -400 m below reference 500 m -> +2.6 C
    lo = C.downscale_climate(dem3, fields, sea_level=0.0, lapse=-6.5, orographic=False)
    diff2 = lo["temp_land"][0, 4, 4] - base["temp_land"][0, 4, 4]
    assert abs(float(diff2) - 2.6) < 1e-3


def test_precip_never_negative_even_with_extreme_gradient():
    fields = make_fields()
    fields["precip"][:] = 0.0
    dem = make_dem_hr()
    dem[4, 4] = 6000.0
    fields["wind_u"][:] = 8.0
    fields["wind_v"][:] = 4.0
    res = C.downscale_climate(dem, fields, sea_level=0.0, lapse=-6.5, orographic=True)
    assert float(res["precip"].min()) >= 0.0
    assert np.isfinite(res["precip"]).all()
    assert np.isfinite(res["precip_land"][np.broadcast_to(res["land_mask"], res["precip_land"].shape)]).all()


def test_overrides_apply_after_downscale_and_never_touch_ocean_class():
    fields = make_fields()
    dem = make_dem_hr()
    base = C.downscale_climate(dem, fields, sea_level=0.0, overrides=None)
    bwh = _index_of("BWh")

    # land-centred override: exact centre at high-res pixel (row 2, col 2)
    ov_land = {"id": "ov1", "lon": -123.75, "lat": 33.75, "radius_deg": 35.0,
               "temp_delta_c": 5.0, "precip_scale": 2.0, "precip_add_mm": 10.0,
               "soil_delta": 0.2, "climate_code": "BWh", "label": "暖谷"}
    res = C.downscale_climate(dem, fields, sea_level=0.0, overrides=[ov_land])
    assert abs(float(res["temp_land"][0, 2, 2] - base["temp_land"][0, 2, 2]) - 5.0) < 1e-2
    assert abs(float(res["precip_land"][0, 2, 2] - (base["precip_land"][0, 2, 2] * 2.0 + 10.0))) < 1e-2
    assert abs(float(res["soil"][0, 2, 2] - 0.6)) < 1e-2
    assert int(res["manual_cls"][2, 2]) == bwh
    assert int(res["override_applied"]) == 1

    # huge override covering both land & ocean: forced climate class only on land
    ov_big = {"id": "ov2", "lon": 0.0, "lat": 33.75, "radius_deg": 180.0,
              "temp_delta_c": 1.0, "precip_scale": 1.1, "soil_delta": 0.0,
              "climate_code": "BWh"}
    res2 = C.downscale_climate(dem, fields, sea_level=0.0, overrides=[ov_big])
    assert int(res2["manual_cls"][2, 2]) == bwh        # land inside radius -> forced
    assert int(res2["manual_cls"][2, 13]) == OCEAN_CLASS_INDEX  # ocean never forced
    ocean_px = ~res2["land_mask"]
    assert (res2["manual_cls"][ocean_px] == OCEAN_CLASS_INDEX).all()
    # soil stays NaN on ocean even after soil_delta override
    assert np.isnan(res2["soil"][:, 2, 13]).all()

    # deleting override (empty list) equals base at centre
    res3 = C.downscale_climate(dem, fields, sea_level=0.0, overrides=[])
    assert np.allclose(res3["temp_land"][:, 2, 2], base["temp_land"][:, 2, 2], atol=1e-4)
    assert int(res3["manual_cls"][2, 2]) == OCEAN_CLASS_INDEX


def test_peel_30_classes_chinese_legend_and_colors():
    assert len(PEEL_CLASSES) == 30
    codes = [c[0] for c in PEEL_CLASSES]
    assert len(set(codes)) == 30
    for code, name, color in PEEL_CLASSES:
        assert code and name and color.startswith("#") and len(color) == 7
        assert any("\u4e00" <= ch <= "\u9fff" for ch in name), name
    # all Peel codes are unique and Chinese names non-empty
    assert "热带雨林气候" in [c[1] for c in PEEL_CLASSES]
    assert "苔原气候" in [c[1] for c in PEEL_CLASSES]
    assert "冰原气候" in [c[1] for c in PEEL_CLASSES]
    legend = C.peel_legend(None)
    assert len(legend) == 30
    assert all(item["count"] == 0 for item in legend)
    counts = [0] * 30
    counts[0] = 7
    counts[29] = 3
    lg = C.peel_legend(counts)
    assert lg[0]["count"] == 7 and lg[29]["count"] == 3
    assert lg[0]["name"] == "热带雨林气候"


def test_classify_peel_known_profiles_and_ocean_untouched():
    H, W = 6, 2
    t = np.zeros((12, H, W), dtype=np.float32)
    p = np.zeros((12, H, W), dtype=np.float32)
    profiles = [
        ("Af", np.full(12, 27.0), np.full(12, 250.0)),
        ("BWh", np.full(12, 30.0), np.zeros(12)),
        ("EF", np.full(12, -30.0), np.full(12, 10.0)),
        ("ET", np.full(12, 5.0), np.full(12, 20.0)),
        ("Cfb", np.linspace(10, 20, 12), np.full(12, 80.0)),
        ("Dfb", np.linspace(-12, 18, 12), np.full(12, 60.0)),
    ]
    for row, (_, temps, precs) in enumerate(profiles):
        t[:, row, 0] = temps
        p[:, row, 0] = precs
        t[:, row, 1] = temps       # ocean column values are ignored
        p[:, row, 1] = precs
    land = np.zeros((H, W), dtype=bool)
    land[:, 0] = True
    cls = C.classify_peel(t, p, land)
    for row, (code, _, _) in enumerate(profiles):
        assert int(cls[row, 0]) == _index_of(code), code
    assert (cls[:, 1] == OCEAN_CLASS_INDEX).all()
    counts = C.class_counts(cls)
    assert counts[_index_of("Af")] >= 1
    assert counts[OCEAN_CLASS_INDEX] if len(counts) > OCEAN_CLASS_INDEX else True
    assert len(counts) == 30
