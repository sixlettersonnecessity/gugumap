# -*- coding: utf-8 -*-
"""Atomic file IO helpers (write tmp + os.replace)."""
import json
import os
import tempfile
import time
from pathlib import Path


def ensure_dir(path):
    Path(path).mkdir(parents=True, exist_ok=True)
    return Path(path)


def atomic_write_bytes(path, data, replace_retries=60, retry_delay=0.02):
    path = Path(path)
    ensure_dir(path.parent)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".tmp-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        # On Windows os.replace raises PermissionError when another thread or
        # process is momentarily reading the target file; retry with a short
        # backoff so concurrent HTTP API reads never surface a transient 500.
        last_exc = None
        for attempt in range(max(1, int(replace_retries))):
            try:
                os.replace(tmp, path)
                last_exc = None
                break
            except PermissionError as exc:
                last_exc = exc
                if attempt + 1 < replace_retries:
                    time.sleep(retry_delay)
        if last_exc is not None:
            raise last_exc
    finally:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass


def atomic_write_text(path, text, encoding="utf-8"):
    atomic_write_bytes(path, text.encode(encoding))


def atomic_write_json(path, obj, indent=2):
    # allow_nan=False: browsers reject NaN/Infinity in JSON, fail loudly here
    atomic_write_text(path, json.dumps(obj, ensure_ascii=False, indent=indent, allow_nan=False) + "\n")


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def write_float32_bin(path, arr):
    import numpy as np
    a = np.ascontiguousarray(arr, dtype="<f4")
    atomic_write_bytes(path, a.tobytes())


def read_float32_bin(path, shape=None):
    import numpy as np
    a = np.fromfile(path, dtype="<f4")
    if shape is not None:
        a = a.reshape(shape)
    return a
