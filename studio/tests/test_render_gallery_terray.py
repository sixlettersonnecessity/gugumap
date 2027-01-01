# -*- coding: utf-8 -*-
"""Tile seam margin, arbitrary aspect tiles, full-map export, gallery, Terray."""
import io

import numpy as np
import pytest
from PIL import Image

from core import gallery as G
from core import geotiff as GT
from core import render as R


def test_tile_layout_for_non_2to1_world():
    nx, ny, wz, hz = R.tile_layout(560, 245, 1)
    assert (nx, wz) == (2, 512)
    assert hz == int(round(512 * 245 / 560))
    assert ny == 1
    assert R.tile_world_dims(560, 245, 0) == (256, int(round(256 * 245 / 560)))
    assert R.native_max_zoom(1024, 560) == 2
    assert R.interactive_max_zoom(1024, 560) == 5


def test_render_tile_uses_48px_margin_and_no_seam(make_world):
    proj = make_world(name="tile_world", w=128, h=72, seed=9)
    t0 = np.asarray(R.render_tile(proj, "terrain", 1, 0, 0))
    t1 = np.asarray(R.render_tile(proj, "terrain", 1, 1, 0))
    assert t0.shape == (256, 256, 4) and t1.shape == (256, 256, 4)

    # default extra read margin is 48 px; interior pixels are unaffected by margin
    import inspect
    sig = inspect.signature(R.render_tile)
    assert sig.parameters["margin"].default == 48 == R.TILE_MARGIN
    t1_nomargin = np.asarray(R.render_tile(proj, "terrain", 1, 1, 0, margin=0))
    assert np.array_equal(t1[64:192, 64:192], t1_nomargin[64:192, 64:192])

    # boundary step between adjacent tiles must be comparable to an interior
    # column step (no seam); margin-cropped tiles must not be worse than margin=0
    def seam_metric(a, b):
        return float(np.abs(a[:, 255, :3].astype(np.float32) -
                            b[:, 0, :3].astype(np.float32)).mean())
    t1_nm = np.asarray(R.render_tile(proj, "terrain", 1, 1, 0, margin=0))
    seam = seam_metric(t0, t1)
    seam_nm = seam_metric(t0, t1_nm)
    inner = float(np.abs(t0[:, 100, :3].astype(np.float32) -
                        t0[:, 101, :3].astype(np.float32)).mean())
    assert seam <= max(inner * 4.0 + 2.0, 12.0), (seam, inner)
    assert seam <= seam_nm + 1e-6, (seam, seam_nm)


def test_tile_for_tall_non_2to1_marks_outside_transparent(make_world):
    proj = make_world(name="tall_world", w=560, h=245, seed=5)
    img = R.render_tile(proj, "terrain", 1, 0, 0)
    arr = np.asarray(img)
    assert arr.shape == (256, 256, 4)
    hz = int(round(512 * 245 / 560))  # 224
    assert (arr[hz:, :, 3] == 0).all(), "rows beyond world height must be transparent"
    assert (arr[:hz, :, 3] == 255).all()
    # another non-2:1 world taller than one tile row at z=1
    nx, ny, wz, hz2 = R.tile_layout(560, 300, 1)
    assert ny == 2 and hz2 == int(round(512 * 300 / 560))
    proj2 = make_world(name="wide_world", w=560, h=300, seed=6)
    arr2 = np.asarray(R.render_tile(proj2, "terrain", 1, 1, 1))
    assert arr2.shape == (256, 256, 4)
    valid_rows = hz2 - 256
    assert valid_rows > 0
    assert (arr2[:valid_rows, :, 3] == 255).all()
    assert (arr2[valid_rows:, :, 3] == 0).all()


def test_full_map_export_and_river_overlay(make_world):
    proj = make_world(name="export_world", w=128, h=72, seed=13)
    river = {"type": "FeatureCollection", "features": [{
        "type": "Feature",
        "properties": {"river_id": "r1", "name": "大河", "tier": 1,
                       "width_scale": 1.5, "source_type": "manual"},
        "geometry": {"type": "LineString",
                     "coordinates": [[-40.0, 10.0], [-10.0, 5.0], [20.0, 0.0]]},
    }]}
    proj.save_rivers(river)
    plain = np.asarray(R.render_full_map(proj, kind="terrain", out_width=256, with_rivers=False))
    with_r = np.asarray(R.render_full_map(proj, kind="terrain", out_width=256, with_rivers=True))
    assert plain.shape == (int(round(256 * 72 / 128)), 256, 3)
    assert with_r.shape == plain.shape
    assert not np.array_equal(plain, with_r), "rivers must be drawn with shared width law"
    clay = np.asarray(R.render_full_map(proj, kind="clay", out_width=192, with_rivers=False))
    assert clay.shape[1] == 192
    p = R.export_map_png(proj, kind="terrain", out_width=192, filename="test_map.png")
    assert p.exists() and p.stat().st_size > 1000
    im = Image.open(p)
    assert im.size[0] == 192
    # arbitrary aspect output height follows grid aspect
    assert im.size[1] == int(round(192 * 72 / 128))


def test_full_map_climate_and_tile_climate(climate_project):
    proj = climate_project
    cm = np.asarray(R.render_full_map(proj, kind="climate", out_width=192, with_rivers=True))
    assert cm.shape == (int(round(192 * proj.height / proj.width)), 192, 3)
    assert cm.std() > 5
    tile = np.asarray(R.render_tile(proj, "climate", 0, 0, 0))
    assert tile.shape == (256, 256, 4)
    assert tile[:, :, 3].max() == 255
    # terrain and clay tiles also work
    for kind in ("terrain", "clay"):
        t = np.asarray(R.render_tile(proj, kind, 0, 0, 0))
        assert t.shape == (256, 256, 4) and t[:, :, 3].max() == 255


def test_bake_tiles_counts_and_files(make_world):
    proj = make_world(name="bake_world", w=128, h=72, seed=4)
    cnt = R.bake_tiles(proj, "terrain", max_z=2)
    # z0: 1x1=1, z1: 2x2=4, z2: 4x3=12 -> 17
    assert cnt == 17
    files = list((proj.path / "assets" / "tiles_terrain").rglob("*.png"))
    assert len(files) == 17
    im = Image.open(proj.path / "assets" / "tiles_terrain" / "2" / "0_0.png")
    assert im.size == (256, 256)


def test_gallery_regenerates_four_images(climate_project):
    proj = climate_project
    res = G.regenerate_gallery(proj, "all")
    assert res["errors"] == [], res["errors"]
    assert len(res["generated"]) == 4
    manifest = G.gallery_manifest(proj)
    assert len(manifest) == 4
    by_key = {m["key"]: m for m in manifest}
    for key in ("climate_4panel", "ocean_monsoon", "poster_hypsometric", "poster_clay"):
        assert by_key[key]["exists"] is True, key
        assert by_key[key]["mtime"] > 0
    expected_sizes = {
        "climate_4panel": (1600, 1240),
        "ocean_monsoon": (1600, 1180),
        "poster_hypsometric": (2400, 1720),
        "poster_clay": (2400, 1720),
    }
    arrays = {}
    for key, size in expected_sizes.items():
        im = Image.open(proj.path / "gallery" / (key + ".png")).convert("RGB")
        assert im.size == size, key
        a = np.asarray(im, dtype=np.uint8)
        arrays[key] = a
        assert a.std() > 4.0, key + " looks blank"
    assert not np.array_equal(arrays["poster_hypsometric"], arrays["poster_clay"])
    # regenerate only one item
    res2 = G.regenerate_gallery(proj, "poster_clay")
    assert res2["errors"] == []
    assert len(res2["generated"]) == 1
    assert res2["generated"][0].endswith("poster_clay.png")


def test_terray_geotiff_nodata_and_ortho_ingest(climate_project):
    proj = climate_project
    info = G.export_terray_geotiff(proj)
    path = info["path"]
    assert info["nodata"] == -9999.0
    assert info["width"] == proj.width and info["height"] == proj.height
    raw = open(path, "rb").read(4)
    assert raw[:2] == b"II" and raw[2:4] == b"*\x00"
    arr = GT.read_geotiff_float32(path)
    assert arr.shape == (proj.height, proj.width)
    ocean = proj.dem <= proj.sea_level_m
    land = ~ocean
    assert ocean.any() and land.any()
    assert np.allclose(arr[ocean], -9999.0, atol=1e-3)
    assert np.allclose(arr[land], proj.dem[land], atol=1e-2)

    # synthetic full-colour ortho PNG round-trip
    W, H = proj.width, proj.height
    yy, xx = np.mgrid[0:H, 0:W]
    rgb = np.stack([(xx * 255 // W), (yy * 255 // H), np.full_like(xx, 90)], axis=-1).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(rgb, "RGB").save(buf, format="PNG")
    ing = G.ingest_terray_png(proj, buf.getvalue(), filename="ortho_test.png")
    assert ing["filename"] == "ortho_test.png"
    assert ing["width"] == W and ing["height"] == H
    assert ing["tile_count"] == 1  # 96x54 -> native zoom 0, single tile
    assert (proj.path / "assets" / "terray_ortho.png").exists()
    assert (proj.path / "assets" / "terray_ingest.json").exists()
    tile = np.asarray(R.render_tile(proj, "terray", 0, 0, 0))
    assert tile.shape == (256, 256, 4)
    hz = int(round(256 * H / W))
    assert tile[:hz, :, 3].max() == 255
    assert (tile[hz:, :, 3] == 0).all()
