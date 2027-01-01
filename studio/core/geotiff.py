# -*- coding: utf-8 -*-
"""Minimal pure-Python GeoTIFF writer/reader for float32 terrain feed."""
import io
import struct
from pathlib import Path

import numpy as np

from .io_utils import atomic_write_bytes


def build_geotiff_float32(dem, nodata=-9999.0, bounds=(-180.0, 180.0, -90.0, 90.0),
                          sea_level=0.0):
    """Create uncompressed single-band float32 little-endian GeoTIFF.

    Ocean cells (dem <= sea_level) are replaced with nodata (-9999) so Terray
    receives a true NoData ocean cut-out. Land cells keep their elevation.
    """
    arr = np.asarray(dem, dtype=np.float32)
    H, W = arr.shape
    data = arr.copy()
    data[data <= float(sea_level)] = float(nodata)
    data = np.ascontiguousarray(data, dtype="<f4")
    payload = data.tobytes()
    west, east, south, north = bounds
    sx = (east - west) / float(W)
    sy = (north - south) / float(H)

    # tags must be sorted by tag id
    entries = []

    def add_tag(tag, dtype, count, value_bytes):
        entries.append((tag, dtype, count, value_bytes))

    def u32(v):
        return struct.pack("<I", int(v))

    def u16(v):
        return struct.pack("<H", int(v))

    add_tag(256, 4, 1, u32(W))          # ImageWidth
    add_tag(257, 4, 1, u32(H))          # ImageLength
    add_tag(258, 3, 1, u16(32))         # BitsPerSample
    add_tag(259, 3, 1, u16(1))          # Compression = none
    add_tag(262, 3, 1, u16(1))          # Photometric = min is black
    # StripOffsets placeholder updated after IFD
    add_tag(273, 4, 1, u32(0))
    add_tag(277, 3, 1, u16(1))          # SamplesPerPixel
    add_tag(278, 4, 1, u32(H))          # RowsPerStrip
    add_tag(279, 4, 1, u32(len(payload)))  # StripByteCounts
    add_tag(284, 3, 1, u16(1))          # PlanarConfiguration
    add_tag(339, 3, 1, u16(3))          # SampleFormat = IEEE float
    add_tag(33550, 12, 3, struct.pack("<3d", sx, sy, 0.0))  # ModelPixelScale
    add_tag(33922, 12, 6, struct.pack("<6d", 0.0, 0.0, 0.0, west, north, 0.0))
    # GeoKeyDirectory: geographic lat/lon WGS84 EPSG:4326
    geokeys = [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326]
    add_tag(34735, 3, len(geokeys), struct.pack("<" + "H" * len(geokeys), *geokeys))
    nd = str(nodata).encode("ascii") + b"\x00"
    add_tag(42113, 2, len(nd), nd)

    entries.sort(key=lambda e: e[0])
    n = len(entries)
    # layout: header 8 bytes, IFD (2 + 12*n + 4), then overflow values, then payload
    ifd_offset = 8
    ifd_size = 2 + 12 * n + 4
    extra_offset = ifd_offset + ifd_size
    extra_blobs = []
    cur = extra_offset
    entry_blobs = []
    for tag, dtype, count, val in entries:
        size = len(val)
        if size <= 4:
            raw = val + b"\x00" * (4 - size)
            entry_blobs.append((tag, dtype, count, raw))
        else:
            entry_blobs.append((tag, dtype, count, u32(cur)))
            extra_blobs.append((cur, val))
            cur += size
            if cur % 2:
                cur += 1
    data_offset = cur
    # patch StripOffsets
    patched = []
    for tag, dtype, count, raw in entry_blobs:
        if tag == 273:
            raw = u32(data_offset)
        patched.append((tag, dtype, count, raw))
    out = io.BytesIO()
    out.write(b"II")
    out.write(struct.pack("<H", 42))
    out.write(struct.pack("<I", ifd_offset))
    out.write(struct.pack("<H", n))
    for tag, dtype, count, raw in patched:
        out.write(struct.pack("<HHI", tag, dtype, count))
        out.write(raw)
    out.write(struct.pack("<I", 0))  # next IFD
    for off, blob in extra_blobs:
        while out.tell() < off:
            out.write(b"\x00")
        out.write(blob)
    while out.tell() < data_offset:
        out.write(b"\x00")
    out.write(payload)
    return out.getvalue()


def write_geotiff_float32(path, dem, nodata=-9999.0, bounds=(-180.0, 180.0, -90.0, 90.0),
                          sea_level=0.0):
    blob = build_geotiff_float32(dem, nodata=nodata, bounds=bounds,
                                 sea_level=sea_level)
    atomic_write_bytes(path, blob)
    return Path(path)


def read_geotiff_float32(path_or_bytes):
    """Read our uncompressed float GeoTIFF (or Pillow fallback)."""
    if isinstance(path_or_bytes, (bytes, bytearray)):
        raw = bytes(path_or_bytes)
    else:
        raw = Path(path_or_bytes).read_bytes()
    if len(raw) >= 8 and raw[:4] == b"II*\x00":
        pass
    try:
        from PIL import Image
        im = Image.open(io.BytesIO(raw))
        arr = np.array(im)
        return arr.astype(np.float32)
    except Exception:
        pass
    # manual fallback parse simple TIFF
    bo = "<" if raw[:2] == b"II" else ">"
    magic, ifd = struct.unpack(bo + "HI", raw[2:8])
    n = struct.unpack(bo + "H", raw[ifd:ifd + 2])[0]
    tags = {}
    pos = ifd + 2
    for _ in range(n):
        tag, dtype, count = struct.unpack(bo + "HHI", raw[pos:pos + 8])
        val = raw[pos + 8:pos + 12]
        tags[tag] = (dtype, count, val)
        pos += 12
    W = struct.unpack(bo + "I", tags[256][2])[0]
    H = struct.unpack(bo + "I", tags[257][2])[0]
    off = struct.unpack(bo + "I", tags[273][2])[0]
    dt = "<f4" if bo == "<" else ">f4"
    return np.frombuffer(raw[off:off + W * H * 4], dtype=dt).reshape(H, W).astype(np.float32)
