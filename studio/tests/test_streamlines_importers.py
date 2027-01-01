# -*- coding: utf-8 -*-
"""RK2 zero-on-land streamlines, Peel JSON safety, DEM/Azgaar/GeoJSON importers."""
import io
import json

import numpy as np
import pytest
from PIL import Image

from core import climate as C
from core import geotiff as GT
from core import importers as I
from core import project as P


def _fields_with_island(W=36, H=18):
    """Ocean everywhere except a solid land rectangle; poisoned currents on land."""
    lf = np.zeros((H, W), dtype=np.float32)
    lf[4:14, 12:24] = 1.0           # solid continent
    lat = 90.0 - (np.arange(H, dtype=np.float32) + 0.5) / H * 180.0
    sst0 = (18.0 - np.abs(lat) * 0.35).astype(np.float32)
    sst = np.repeat(sst0[:, None], W, axis=1).astype(np.float32)
    land = lf >= 1.0 - 1e-5
    sst12 = np.repeat(sst[None, :, :], 12, axis=0)
    sst12[:, land] = np.nan
    ocean_u = np.full((H, W), 1.6, dtype=np.float32)
    ocean_v = np.full((H, W), 0.18, dtype=np.float32)
    # deliberately poison land currents: compute_streamlines must mask them out
    ocean_u[land] = 25.0
    ocean_v[land] = -25.0
    return {"W": W, "H": H, "lf": lf, "sst": sst12,
            "ocean_u": ocean_u, "ocean_v": ocean_v}


def test_rk2_streamlines_are_strictly_ocean_and_json_strict():
    fields = _fields_with_island()
    fc = C.compute_streamlines(fields, max_lines=40)
    assert fc["type"] == "FeatureCollection"
    feats = fc["features"]
    assert len(feats) >= 1, "expected some streamlines on the open ocean"
    # browser-compatible strict JSON (no NaN / Infinity)
    text = json.dumps(fc, ensure_ascii=False, allow_nan=False)
    assert "NaN" not in text and "Infinity" not in text
    lf = fields["lf"]
    H, W = fields["H"], fields["W"]
    for f in feats:
        props = f["properties"]
        assert isinstance(props["sst_mean"], float) and np.isfinite(props["sst_mean"])
        assert isinstance(props["speed_mean"], float) and np.isfinite(props["speed_mean"])
        assert props["thermal"] in ("warm", "cold")
        assert props["color"] in ("#ef6a4a", "#58b9ff")
        coords = f["geometry"]["coordinates"]
        assert len(coords) >= 4
        for lon, lat in coords:
            assert np.isfinite(lon) and np.isfinite(lat)
            assert -180.0 <= lon <= 180.0
            assert -89.95 <= lat <= 89.95
            # nearest grid cell must be ocean (never pure land)
            x = int(((lon + 180.0) / 360.0 * W)) % W
            y = int(np.clip((90.0 - lat) / 180.0 * H, 0, H - 1))
            assert lf[y, x] < 1.0 - 1e-5, "streamline point on pure land cell"
            assert np.isfinite(fields["sst"][0, y, x])


def test_streamlines_empty_on_zero_current_or_all_land():
    fields = _fields_with_island()
    fields["ocean_u"] = np.zeros_like(fields["ocean_u"])
    fields["ocean_v"] = np.zeros_like(fields["ocean_v"])
    fc = C.compute_streamlines(fields, max_lines=10)
    assert fc["features"] == []

    fields2 = _fields_with_island()
    fields2["lf"] = np.ones_like(fields2["lf"])
    fields2["sst"][:] = np.nan
    fc2 = C.compute_streamlines(fields2, max_lines=10)
    assert fc2["features"] == []
    # strict json even when empty
    json.dumps(fc2, allow_nan=False)


def test_import_png_8bit_and_16bit():
    a8 = np.tile(np.arange(64, dtype=np.uint8) * 4, (32, 1))
    buf = io.BytesIO()
    Image.fromarray(a8, "L").save(buf, format="PNG")
    dem = I.decode_dem_bytes("height.png", buf.getvalue(), min_m=-4000.0, max_m=6000.0)
    assert dem.shape == (32, 64) and dem.dtype == np.float32
    assert abs(float(dem.min()) - (-4000.0)) < 5.0
    assert abs(float(dem.max()) - 6000.0) < 5.0
    assert np.isfinite(dem).all()

    a16 = np.tile(np.linspace(0, 65535, 64).astype(np.uint16), (32, 1))
    buf16 = io.BytesIO()
    Image.fromarray(a16).save(buf16, format="PNG")
    dem16 = I.decode_dem_bytes("height16.png", buf16.getvalue(), min_m=-3000.0, max_m=5000.0)
    assert dem16.shape == (32, 64)
    assert abs(float(dem16.min()) - (-3000.0)) < 5.0
    assert abs(float(dem16.max()) - 5000.0) < 5.0
    # optional resizing on import
    dem_small = I.decode_dem_bytes("height.png", buf.getvalue(), width=16, height=8,
                                   min_m=-1000.0, max_m=2000.0)
    assert dem_small.shape == (8, 16)


def test_import_float32_bin():
    w, h = 20, 10
    arr = np.linspace(-2000, 3000, w * h, dtype="<f4").reshape(h, w)
    dem = I.decode_dem_bytes("dem.bin", arr.tobytes(), width=w, height=h)
    assert dem.shape == (h, w)
    assert np.allclose(dem, arr, atol=1e-3)
    with pytest.raises(ValueError):
        I.decode_dem_bytes("dem.bin", arr.tobytes(), width=w, height=h + 1)


def test_import_geotiff_with_nodata_ocean(tmp_path):
    h, w = 24, 32
    dem = np.full((h, w), 800.0, dtype=np.float32)
    dem[:, :8] = -2000.0  # ocean
    path = tmp_path / "feed.tif"
    GT.write_geotiff_float32(path, dem, nodata=-9999.0)
    raw = path.read_bytes()
    back = GT.read_geotiff_float32(raw)
    assert back.shape == (h, w)
    assert np.allclose(back[:, :8], -9999.0)
    im = I.decode_dem_bytes("feed.tif", raw, sea_level_m=0.0)
    assert im.shape == (h, w)
    assert np.allclose(im[:, 8:], 800.0, atol=1.0)
    # NoData mapped to deep ocean (sea level - 4500), not left at -9999
    assert np.allclose(im[:, :8], -4500.0, atol=1.0)
    assert float(im.min()) >= -9000.0


def _azgaar_fixture():
    p = [[0, 0], [100, 0], [200, 0],
         [0, 50], [100, 50], [200, 50],
         [0, 100], [100, 100], [200, 100]]
    return {
        "info": {"width": 200, "height": 100},
        "params": {"width": 200, "height": 100},
        "pack": {
            "cells": {
                "h": [10, 40, 5, 22],          # sea_level_raw=20 -> -1200, 2400, -1800, 240
                "v": ["0,1,4,3", "1,2,5,4", "3,4,7,6", "4,5,8,7"],
            },
            "vertices": {"p": p},
            "rivers": [{"cells": [3, 1], "widthFactor": 2.0, "name": "阿兹大河"}],
            "lakes": [{"name": "阿兹湖", "shoreline": [0, 1, 4, 3]}],
        },
    }


def test_import_azgaar_full_pack_with_rivers_and_lakes():
    data = _azgaar_fixture()
    res = I.import_azgaar_full(data, out_width=64)
    dem = res["dem"]
    assert dem.shape == (32, 64)
    assert res["source_width"] == 200 and res["source_height"] == 100
    assert np.isfinite(dem).all()
    # cell centres land in the right quadrants
    assert abs(float(dem[8, 48]) - 2400.0) < 150.0   # cell 1 top-right (h=40)
    assert abs(float(dem[8, 16]) - (-1200.0)) < 150.0  # cell 0 top-left (h=10)
    assert abs(float(dem[24, 16]) - (-1800.0)) < 150.0  # cell 2 bottom-left (h=5)
    assert abs(float(dem[24, 48]) - 240.0) < 150.0   # cell 3 bottom-right (h=22)
    rivers = res["rivers"]
    P.validate_river_collection(rivers)
    assert len(rivers["features"]) == 1
    rp = rivers["features"][0]["properties"]
    assert rp["name"] == "阿兹大河"
    assert rp["tier"] == 1
    assert rp["width_scale"] == 2.0
    assert rp["source_type"] in ("auto_d8", "manual")
    assert rp["river_id"].startswith("azgaar_")
    coords = rivers["features"][0]["geometry"]["coordinates"]
    assert len(coords) >= 2
    assert abs(coords[0][0] - 90.0) < 1.0 and abs(coords[0][1] - (-45.0)) < 1.0
    lakes = res["lakes"]
    P.validate_lake_collection(lakes)
    assert len(lakes["features"]) == 1
    ring = lakes["features"][0]["geometry"]["coordinates"][0]
    assert len(ring) >= 4 and ring[0] == ring[-1]


def test_import_azgaar_grid_only_fallback():
    data = {"info": {"width": 1000, "height": 500},
            "grid": {"width": 4, "height": 2, "cells": {"h": [10, 30, 5, 25]}}}
    res = I.import_azgaar_full(data, out_width=100)
    assert res["dem"].shape == (50, 100)
    assert np.isfinite(res["dem"]).all()
    assert float(res["dem"].max()) > 0 and float(res["dem"].min()) < 0
    assert res["source_width"] == 4 and res["source_height"] == 2


def test_geojson_rivers_lakes_and_polygon_dem():
    fc = {
        "type": "FeatureCollection",
        "features": [
            {"type": "Feature",
             "properties": {"name": "测试河", "tier": 1, "width_scale": 2.5, "source_type": "manual"},
             "geometry": {"type": "LineString",
                          "coordinates": [[10.0, 20.0], [12.0, 18.0], [15.0, 14.0]]}},
            {"type": "Feature",
             "properties": {"name": "测试湖", "lake": True},
             "geometry": {"type": "Polygon",
                          "coordinates": [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]]}},
            {"type": "Feature",
             "properties": {"name": "山地", "elevation_m": 1800.0},
             "geometry": {"type": "Polygon",
                          "coordinates": [[[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]]]}},
        ],
    }
    rivers = I.geojson_to_rivers(fc)
    P.validate_river_collection(rivers)
    assert len(rivers["features"]) == 1
    rp = rivers["features"][0]["properties"]
    assert rp["river_id"] and rp["tier"] == 1 and rp["width_scale"] == 2.5
    assert rp["name"] == "测试河"
    lakes = I.geojson_to_lakes(fc)
    P.validate_lake_collection(lakes)
    # the elevation polygon must be treated as terrain, not a lake
    assert len(lakes["features"]) == 1
    assert lakes["features"][0]["properties"]["name"] == "测试湖"
    dem = I.geojson_polygons_to_dem(fc, 64, 32, base_m=-4000.0)
    assert dem.shape == (32, 64)
    # centre pixel inside the elevation polygon gets the polygon elevation
    assert abs(float(dem[16, 32]) - 1800.0) < 1.0
    assert float(dem[0, 0]) == -4000.0
