// -*- coding: utf-8 -*-
// WorldSource: single source of truth for editable high-resolution elevation,
// Gaussian edit history and 24x24 per-subcell patches.
'use strict';
const fs = require('fs');
const path = require('path');

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

class WorldSource {
  constructor(width, height, elevation) {
    this.width = width; this.height = height;
    this.elev = Float32Array.from(elevation);
    this.patches = []; // {originX, originY, size, deltas: number[]}
  }
  static load(runtimeDir, width, height) {
    const dem = path.join(runtimeDir, 'highres_dem.bin');
    const stateP = path.join(runtimeDir, 'terrain_state.json');
    if (!fs.existsSync(dem)) return null;
    const buf = fs.readFileSync(dem);
    if (buf.length !== width * height * 4) return null;
    const elev = Float32Array.from(new Float32Array(buf.buffer, buf.byteOffset, width * height));
    const ws = new WorldSource(width, height, elev);
    if (fs.existsSync(stateP)) {
      try {
        const doc = JSON.parse(fs.readFileSync(stateP, 'utf8'));
        if (Array.isArray(doc.subgrid_patches)) ws.patches = doc.subgrid_patches.slice(-200);
      } catch {}
    }
    return ws;
  }
  applyGaussian(edits) {
    const lon = new Float32Array(this.width), lat = new Float32Array(this.height);
    for (let x = 0; x < this.width; x++) lon[x] = (x + 0.5) / this.width * 360 - 180;
    for (let y = 0; y < this.height; y++) lat[y] = 90 - (y + 0.5) / this.height * 180;
    let applied = 0;
    for (const e of edits) {
      if (!e || !Number.isFinite(+e.lon) || !Number.isFinite(+e.lat)) continue;
      const elon = +e.lon, elat = +e.lat;
      if (elon < -180 || elon > 180 || elat < -90 || elat > 90) continue;
      const delta = clamp(Number(e.delta_m) || 80, -3000, 3000);
      const rad = clamp(Number(e.radius_deg) || 4, 0.2, 45);
      const rows = [];
      for (let y = 0; y < this.height; y++) { const dy = lat[y] - elat; if (Math.abs(dy) <= rad * 3) rows.push([y, dy]); }
      if (!rows.length) continue;
      const dxF = Math.cos(elat * Math.PI / 180);
      for (let x = 0; x < this.width; x++) {
        let dx = lon[x] - elon;
        if (dx > 180) dx -= 360; else if (dx < -180) dx += 360;
        const ddx = dx * dx * dxF * dxF;
        if (ddx > rad * rad * 9) continue;
        for (const [y, dy] of rows) {
          const q = (ddx + dy * dy) / (rad * rad);
          if (q > 9) continue;
          const idx = y * this.width + x;
          this.elev[idx] = clamp(this.elev[idx] + delta * Math.exp(-q), -9000, 9000);
        }
      }
      applied++;
    }
    return applied;
  }
  // Local 24x24 highs-res cell block around lon/lat (actual cells, not resampled)
  localWindow(lon, lat, size = 24) {
    const cx = Math.floor((lon + 180) / 360 * this.width);
    const cy = Math.floor((90 - lat) / 180 * this.height);
    const x0 = cx - Math.floor(size / 2), y0 = cy - Math.floor(size / 2);
    const cells = new Array(size * size);
    let mn = 1e9, mx = -1e9;
    for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      const x = ((x0 + i) % this.width + this.width) % this.width;
      const y = clamp(y0 + j, 0, this.height - 1);
      const v = this.elev[y * this.width + x];
      cells[j * size + i] = Number(v.toFixed(1));
      if (v < mn) mn = v; if (v > mx) mx = v;
    }
    return { originX: x0, originY: y0, size, cells, minElev: mn, maxElev: mx, cellSizeDeg: [360 / this.width, 180 / this.height] };
  }
  applySubgridPatch(originX, originY, size, deltas) {
    if (size !== 24 || !Array.isArray(deltas) || deltas.length !== size * size) throw new Error('expected 24x24 deltas');
    const clean = deltas.map(v => clamp(Number(v) || 0, -1000, 1000));
    if (!clean.some(v => v !== 0)) throw new Error('patch has no non-zero delta');
    for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      const d = clean[j * size + i]; if (!d) continue;
      const x = ((originX + i) % this.width + this.width) % this.width;
      const y = clamp(originY + j, 0, this.height - 1);
      const idx = y * this.width + x;
      this.elev[idx] = clamp(this.elev[idx] + d, -9000, 9000);
    }
    this.patches.push({ originX, originY, size, deltas: clean, at: new Date().toISOString() });
    if (this.patches.length > 200) this.patches.shift();
    return clean.filter(v => v !== 0).length;
  }
  snapshot() { return Float32Array.from(this.elev); }
  restore(snap) { this.elev = Float32Array.from(snap); }
}

module.exports = { WorldSource };
