# -*- coding: utf-8 -*-
"""Shared pytest fixtures for GEO EDITOR STUDIO core tests."""
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parent.parent
TESTS_DIR = Path(__file__).resolve().parent
for p in (str(ROOT), str(TESTS_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from core.project import create_project  # noqa: E402
from core import terrain as T  # noqa: E402
from helpers import derive_project  # noqa: E402


def world_dem(w, h, seed=7):
    return T.generate_procedural(w, h, seed=seed)


@pytest.fixture
def project_root(tmp_path):
    d = tmp_path / "projects"
    d.mkdir()
    return d


@pytest.fixture
def make_world(project_root):
    def _make(name="test_world", w=96, h=54, seed=11, dem=None, sea=0.0,
              ew=None, eh=None, rivers=None, lakes=None):
        if dem is None:
            dem = world_dem(w, h, seed)
        hh, ww = dem.shape
        return create_project(name, ww, hh, dem, engine_width=ew, engine_height=eh,
                              sea_level_m=sea, rivers=rivers, lakes=lakes,
                              project_root=project_root)
    return _make


@pytest.fixture
def synth_dem():
    def _make(w=64, h=36):
        dem = np.full((h, w), -3200.0, dtype=np.float32)
        dem[h // 6:h * 5 // 6, w // 6:w * 5 // 6] = 520.0
        dem[h // 3:h * 2 // 3, w // 3:w * 2 // 3] = 2400.0
        return dem
    return _make


@pytest.fixture
def climate_project(make_world):
    proj = make_world(name="climate_world", w=96, h=54, seed=11)
    d = derive_project(proj)
    proj.state["has_climate"] = True
    proj.state["climate_version"] = 1
    proj.state["climate_stale"] = False
    proj.save_state()
    proj._derived = d
    return proj
