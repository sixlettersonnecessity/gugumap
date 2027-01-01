# -*- coding: utf-8 -*-
"""Test helpers: run the mock engine synchronously and derive climate."""
import json
import shutil
from pathlib import Path

import numpy as np


def run_engine_sync(project, progress_log=None, timeout=180):
    from core import runtime as RT
    proc, cmd = RT.run_engine(project, progress_log)
    out, err = proc.communicate(timeout=timeout)
    return proc.returncode, out, err, cmd


def run_engine_cli(project, extra_args=None, timeout=180, env=None):
    """Direct subprocess invocation (UTF-8 decoded) for CLI-level tests."""
    import os
    import subprocess
    from core import runtime as RT
    node = RT.find_node()
    assert node, "Node.js runtime not found"
    engine = RT.find_engine_cli(project)
    out_dir = Path(project.path) / "climate_output"
    cmd = [node, engine, "--project", str(project.path), "--out", str(out_dir)]
    if extra_args:
        cmd.extend(extra_args)
    e = os.environ.copy()
    if env:
        e.update(env)
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=timeout, cwd=str(Path(__file__).resolve().parent.parent), env=e)
    return r


def derive_project(project):
    """pack contract -> mock engine -> validate -> downscale/classify/streamlines."""
    from core import climate as C
    project.pack_contract()
    rc, out, err, cmd = run_engine_sync(project)
    assert rc == 0, "engine_cli failed: " + (err or "")[-1200:]
    lf = np.fromfile(project.path / "land_fraction_engine.bin", dtype="<f4").reshape(project.eh, project.ew)
    assert C.validate_engine_output(project.path / "climate_output", lf) is True
    return C.derive_climate(project, force=True)


def copy_climate_output(project, dest):
    """Copy climate_output to dest; dest must be named climate_output for the
    strict Contract reader, with land_fraction_engine.bin in its parent."""
    src = Path(project.path) / "climate_output"
    dest = Path(dest)
    if dest.name != "climate_output":
        dest = dest / "climate_output"
    shutil.copytree(src, dest)
    shutil.copy2(Path(project.path) / "land_fraction_engine.bin", dest.parent / "land_fraction_engine.bin")
    return dest


def rewrite_bin(path, arr):
    np.ascontiguousarray(arr, dtype="<f4").tofile(path)


def read_meta(project):
    return json.loads((Path(project.path) / "climate_output" / "climate_meta.json").read_text(encoding="utf-8"))
