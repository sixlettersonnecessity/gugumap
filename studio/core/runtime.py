# -*- coding: utf-8 -*-
"""Runtime discovery: Node, Mock/real uuz engine_cli.js, GPU capability."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from .constants import ENGINE_DIR, ROOT

# Real physics engines need minutes, not seconds (uuz 560x245 measured ~200 s).
ENGINE_TIMEOUT_S = 600
# A point probe must never stall the UI: the engine explain call gets its own
# short budget and falls back to the local physical explanation.
EXPLAIN_TIMEOUT_S = 5
# Cached explain payloads stay valid this long (per project + rounded point).
EXPLAIN_CACHE_TTL_S = 120
# After an engine that cannot answer within the short budget, stop asking for
# this long (per project) so probing stays millisecond-fast.
EXPLAIN_UNSUPPORTED_COOLDOWN_S = 600

_PROGRESS_RE = re.compile(r"PROGRESS\s+([0-9]+(?:\.[0-9]+)?)\s*%", re.I)
_EXPLAIN_PAYLOAD_KEYS = ("explanation", "annual_temp_c", "annual_precip_mm", "climate_name",
                         "soil_moisture", "winter_wind", "summer_wind", "source")


def parse_progress_line(line):
    """Extract a 0..100 percent from an engine stdout line.

    Accepts the uuz convention "PROGRESS 42%" and the studio JSON progress
    records {"percent": 42, "stage": ...}. Returns None when the line carries
    no progress information.
    """
    if not line:
        return None
    s = line.strip()
    m = _PROGRESS_RE.search(s)
    if m:
        try:
            return max(0.0, min(100.0, float(m.group(1))))
        except ValueError:
            return None
    if s.startswith("{"):
        try:
            rec = json.loads(s)
        except Exception:
            return None
        if isinstance(rec, dict):
            for k in ("percent", "pct", "progress"):
                if k in rec:
                    try:
                        return max(0.0, min(100.0, float(rec[k])))
                    except (TypeError, ValueError):
                        return None
    return None


def looks_like_explain_payload(payload):
    """True when a JSON line is a point explanation, not a run summary."""
    if not isinstance(payload, dict):
        return False
    has_explain = any(k in payload for k in _EXPLAIN_PAYLOAD_KEYS)
    if payload.get("ok") is True and "elapsed_ms" in payload and not has_explain:
        return False
    return has_explain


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


def _attach_stream_readers(proc, on_progress=None):
    """Drain stdout/stderr in background threads (avoids pipe-full deadlocks)."""
    out_lines, err_lines = [], []

    def _pump(stream, sink):
        try:
            for raw in stream:
                line = raw.rstrip("\n")
                sink.append(line)
                if len(sink) > 400:
                    del sink[:200]
                if on_progress is not None:
                    pct = parse_progress_line(line)
                    if pct is not None:
                        try:
                            on_progress(pct, line)
                        except Exception:
                            pass
        except Exception:
            pass

    t_out = threading.Thread(target=_pump, args=(proc.stdout, out_lines), daemon=True)
    t_err = threading.Thread(target=_pump, args=(proc.stderr, err_lines), daemon=True)
    t_out.start()
    t_err.start()
    proc._studio_stdout = out_lines
    proc._studio_stderr = err_lines
    proc._studio_threads = [t_out, t_err]


def engine_output(proc, timeout=30):
    """Return (stdout, stderr) whether or not stream readers were attached.

    With readers attached the process is waited for and the reader threads are
    joined, so the caller always sees the complete engine output and a final
    return code.
    """
    out = getattr(proc, "_studio_stdout", None)
    err = getattr(proc, "_studio_stderr", None)
    if out is not None and err is not None:
        try:
            proc.wait(timeout=timeout)
        except Exception:
            pass
        for th in getattr(proc, "_studio_threads", []) or []:
            try:
                th.join(timeout=5)
            except Exception:
                pass
        return "\n".join(out), "\n".join(err)
    try:
        return proc.communicate(timeout=timeout)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
        return "", ""


def run_engine(project, progress_log=None, timeout=ENGINE_TIMEOUT_S, on_progress=None):
    """Launch the external engine.

    on_progress(percent, line) is called from a background reader thread for
    every progress record the engine prints (uuz prints "PROGRESS 42%" on
    stdout). With readers attached the caller must use engine_output(proc)
    instead of proc.communicate().
    """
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
    if on_progress is not None:
        _attach_stream_readers(proc, on_progress)
    return proc, cmd


# --- point explain: short budget, temp output, cached, with cooldown ---
_EXPLAIN_CACHE = {}      # project path -> {point key: (ts, payload)}
_EXPLAIN_STATE = {}      # project path -> {"supported": bool|None, "checked_at": ts}
_EXPLAIN_PENDING = {}    # project path -> True while a background probe is running
_EXPLAIN_LOCK = threading.Lock()


def _explain_key(lon, lat):
    return "%.2f,%.2f" % (round(float(lon), 2), round(float(lat), 2))


def explain_supported(project):
    """None = unknown, True/False = known (False = engine cannot answer fast)."""
    with _EXPLAIN_LOCK:
        st = _EXPLAIN_STATE.get(str(project.path))
        if not st:
            return None
        if st.get("supported") is False:
            cooldown = EXPLAIN_UNSUPPORTED_COOLDOWN_S
            if time.time() - float(st.get("checked_at") or 0) < cooldown:
                return False
            return None
        return st.get("supported")


def explain_cache_get(project, lon, lat):
    """Cached engine explanation for this point, or None."""
    with _EXPLAIN_LOCK:
        st = _EXPLAIN_STATE.get(str(project.path))
        if st and st.get("supported") is False:
            return None
        entry = (_EXPLAIN_CACHE.get(str(project.path)) or {}).get(_explain_key(lon, lat))
    if not entry:
        return None
    ts, payload = entry
    if time.time() - ts > EXPLAIN_CACHE_TTL_S:
        return None
    return payload


def explain_cache_put(project, lon, lat, payload):
    with _EXPLAIN_LOCK:
        _EXPLAIN_CACHE.setdefault(str(project.path), {})[_explain_key(lon, lat)] = (time.time(), payload)
        st = _EXPLAIN_STATE.setdefault(str(project.path), {})
        st["supported"] = True
        st["checked_at"] = time.time()


def explain_cache_mark_unsupported(project):
    with _EXPLAIN_LOCK:
        st = _EXPLAIN_STATE.setdefault(str(project.path), {})
        st["supported"] = False
        st["checked_at"] = time.time()


def _probe_explain(project, lon, lat, timeout=EXPLAIN_TIMEOUT_S):
    """Ask the engine for a point explanation inside a hard, short budget.

    The engine writes into a throwaway output directory, so a probe can never
    overwrite the project's climate_output. Returns (payload, ok).
    """
    node = find_node()
    if not node:
        return None, False
    engine = find_engine_cli(project)
    if not Path(engine).exists():
        return None, False
    tmp_dir = tempfile.mkdtemp(prefix="studio_explain_")
    try:
        cmd = [node, engine, "--project", str(project.path),
               "--out", os.path.join(tmp_dir, "climate_output"),
               "--explain", f"{float(lon):.4f},{float(lat):.4f}"]
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout, cwd=str(ROOT))
        if r.returncode != 0:
            return None, False
        lines = [ln.strip() for ln in (r.stdout or "").splitlines() if ln.strip().startswith("{")]
        if not lines:
            return None, False
        try:
            payload = json.loads(lines[-1])
        except Exception:
            return None, False
        if not looks_like_explain_payload(payload):
            return None, False
        return payload, True
    except subprocess.TimeoutExpired:
        return None, False
    except Exception:
        return None, False
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def start_explain_prefetch(project, lon, lat, timeout=EXPLAIN_TIMEOUT_S):
    """Start a background engine explanation fetch; the caller never blocks.

    Returns True when a fetch was started (the caller should ask for the probe
    again shortly to pick the engine text up), False when nothing was started
    (already cached, engine known to be too slow, or a fetch already running).
    """
    path = str(project.path)
    with _EXPLAIN_LOCK:
        st = _EXPLAIN_STATE.get(path)
        if st and st.get("supported") is False:
            cooled = time.time() - float(st.get("checked_at") or 0)
            if cooled < EXPLAIN_UNSUPPORTED_COOLDOWN_S:
                return False
        if _EXPLAIN_PENDING.get(path):
            # a fetch is already running for this project: report "pending" so the
            # caller asks again later (a new fetch for this point starts as soon
            # as the running one is done)
            return True
        _EXPLAIN_PENDING[path] = True

    def _work():
        try:
            payload, ok = _probe_explain(project, lon, lat, timeout=timeout)
            if ok and payload is not None:
                explain_cache_put(project, lon, lat, payload)
            else:
                explain_cache_mark_unsupported(project)
        except Exception:
            try:
                explain_cache_mark_unsupported(project)
            except Exception:
                pass
        finally:
            with _EXPLAIN_LOCK:
                _EXPLAIN_PENDING.pop(path, None)

    threading.Thread(target=_work, daemon=True).start()
    return True


def run_explain(project, lon, lat, timeout=EXPLAIN_TIMEOUT_S):
    """Engine explanation for one point, or None (never blocks longer than the budget).

    Results are cached per project+point; an engine that cannot answer inside
    the budget is marked unsupported and skipped for a cooldown window, so the
    UI stays responsive and no probe can trigger a full recompute.
    """
    cached = explain_cache_get(project, lon, lat)
    if cached is not None:
        return cached
    if explain_supported(project) is False:
        return None
    payload, ok = _probe_explain(project, lon, lat, timeout=timeout)
    if ok and payload is not None:
        explain_cache_put(project, lon, lat, payload)
        return payload
    explain_cache_mark_unsupported(project)
    return None
