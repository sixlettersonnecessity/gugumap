# -*- coding: utf-8 -*-
"""Runtime discovery: Node, Mock/real uuz engine_cli.js, GPU capability."""
import os
import shutil
import subprocess
import sys
from pathlib import Path

from .constants import ENGINE_DIR, ROOT


def _node_names():
    return ("node.exe", "node") if os.name == "nt" else ("node",)


def _iter_site_dirs():
    """Yield candidate site-packages dirs for the current Python interpreter."""
    dirs = []
    try:
        import site
        for sp in (site.getsitepackages() or []):
            dirs.append(Path(sp))
        usp = site.getusersitepackages()
        if usp:
            dirs.append(Path(usp))
    except Exception:
        pass
    prefixes = []
    for attr in ("prefix", "base_prefix", "exec_prefix", "base_exec_prefix"):
        val = getattr(sys, attr, None)
        if val:
            prefixes.append(Path(val))
    exe = Path(sys.executable)
    prefixes.extend([exe.parent, exe.parent.parent])
    for pref in prefixes:
        if os.name == "nt":
            dirs.append(pref / "Lib" / "site-packages")
        else:
            lib = pref / "lib"
            dirs.append(lib / "site-packages")
            try:
                for sp in lib.glob("python*/site-packages"):
                    dirs.append(sp)
            except Exception:
                pass
    seen = set()
    for d in dirs:
        try:
            key = os.path.normcase(os.path.abspath(str(d)))
        except Exception:
            key = str(d)
        if key in seen:
            continue
        seen.add(key)
        yield d


def _iter_playwright_node_candidates():
    for site_dir in _iter_site_dirs():
        for name in _node_names():
            p = site_dir / "playwright" / "driver" / name
            if p.exists():
                yield p


def _iter_common_node_candidates():
    if os.name == "nt":
        roots = []
        for env_key in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
            val = os.environ.get(env_key)
            if val:
                roots.append(Path(val))
        for root in roots:
            yield root / "nodejs" / "node.exe"
        yield Path(r"C:\Program Files\nodejs\node.exe")
        yield Path(r"C:\Program Files (x86)\nodejs\node.exe")
    else:
        for p in ("/usr/local/bin/node", "/usr/bin/node", "/opt/homebrew/bin/node"):
            yield Path(p)


def find_node():
    """Resolve Node.js: env -> PATH -> Playwright-bundled node -> common installs."""
    env = os.environ.get("GEO_EDITOR_NODE")
    if env and Path(env).exists():
        return str(Path(env))
    for name in ("node", "node.exe"):
        w = shutil.which(name)
        if w:
            return w
    for p in _iter_playwright_node_candidates():
        return str(p)
    for p in _iter_common_node_candidates():
        if p.exists():
            return str(p)
    return None


def find_engine_cli(project=None):
    """Resolve engine_cli.js: env -> sibling monorepo ../engine -> bundled Mock."""
    env = os.environ.get("GEO_EDITOR_ENGINE_CLI")
    if env and Path(env).exists():
        return str(Path(env))
    sibling = ROOT.parent / "engine" / "engine_cli.js"
    if sibling.exists():
        return str(sibling)
    return str(ENGINE_DIR / "engine_cli.js")


def engine_info():
    node = find_node()
    ver = None
    if node:
        try:
            r = subprocess.run([node, "--version"], capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=8)
            ver = (r.stdout or "").strip() or None
        except Exception:
            pass
    engine = find_engine_cli()
    is_mock = False
    try:
        txt = Path(engine).read_text(encoding="utf-8", errors="ignore")[:600]
        is_mock = "Mock uuz physics engine" in txt
    except Exception:
        pass
    return {
        "node_path": node,
        "node_version": ver,
        "engine_path": engine,
        "engine_exists": Path(engine).exists(),
        "engine_kind": "mock" if is_mock else "external-uuz",
        "label": "Mock 协议兼容引擎 (uuz 未交付前兜底)" if is_mock else "uuz 外部物理引擎",
    }


def _find_terrain_diffusion_dir():
    env = os.environ.get("GEO_TERRAIN_DIFFUSION_DIR")
    if env and Path(env).exists():
        return Path(env)
    for cand in (ROOT.parent / "terrain_diffusion_work",
                 ROOT.parent.parent / "terrain_diffusion_work",
                 ROOT / "terrain_diffusion_work"):
        if cand.exists():
            return cand
    return None


def terrain_diffusion_capability():
    gpu = None
    smi = shutil.which("nvidia-smi")
    if smi:
        try:
            r = subprocess.run([smi, "--query-gpu=name,memory.total", "--format=csv,noheader"],
                               capture_output=True, text=True, encoding="utf-8",
                               errors="replace", timeout=6)
            line = (r.stdout or "").strip().splitlines()
            if line:
                gpu = line[0].strip()
        except Exception:
            pass
    workdir = _find_terrain_diffusion_dir()
    has_workdir = workdir is not None
    avail = bool(gpu and has_workdir)
    return {
        "available": avail,
        "gpu": gpu,
        "workdir": str(workdir) if has_workdir else None,
        "label": "Terrain Diffusion 90m / 30m",
        "note": ("检测到本地 GPU 与 Terrain Diffusion 工作区，可启用高精度地形精炼插件"
                 if avail else "未检测到可用本地 GPU 插件环境，Pro 能力暂不可用"),
    }


def run_engine(project, progress_log=None, timeout=240):
    node = find_node()
    if not node:
        raise RuntimeError("Node.js not found (set GEO_EDITOR_NODE)")
    engine = find_engine_cli(project)
    if not Path(engine).exists():
        raise FileNotFoundError("engine_cli.js not found: " + str(engine))
    out_dir = Path(project.path) / "climate_output"
    out_dir.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    if progress_log:
        env["GEO_EDITOR_PROGRESS"] = str(progress_log)
    cmd = [node, engine, "--project", str(project.path), "--out", str(out_dir)]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, encoding="utf-8", errors="replace",
                            cwd=str(ROOT), env=env)
    return proc, cmd


def run_explain(project, lon, lat, timeout=45):
    node = find_node()
    if not node:
        return None
    engine = find_engine_cli(project)
    if not Path(engine).exists():
        return None
    out_dir = Path(project.path) / "climate_output"
    cmd = [node, engine, "--project", str(project.path), "--out", str(out_dir),
           "--explain", f"{float(lon):.4f},{float(lat):.4f}"]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout, cwd=str(ROOT))
        if r.returncode != 0:
            return None
        lines = [ln.strip() for ln in (r.stdout or "").splitlines() if ln.strip().startswith("{")]
        if not lines:
            return None
        import json
        return json.loads(lines[-1])
    except Exception:
        return None
