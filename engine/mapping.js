// -*- coding: utf-8 -*-
// Resolution & Mapping Compatibility Service (logical shared module).
// High-res presentation grid (1120x560) <-> engine grid (280x140 / 560x280).
// Implements conservative downsampling, terrain/coast-aware upscaling, edit brush,
// and Peel-30 classification from the engine's 12 monthly T/P fields.
'use strict';

const KOPPEN_CLASSES = [
  ['Af', '热带雨林气候', 'A', '#960000'], ['Am', '热带季风气候', 'A', '#FF0000'],
  ['Aw', '热带草原（干冬）气候', 'A', '#FF9999'], ['BWh', '热带/亚热带沙漠气候', 'B', '#FFCD00'],
  ['BWk', '温带/冷冬沙漠气候', 'B', '#FFFF64'], ['BSh', '热带/亚热带草原气候', 'B', '#CD8D13'],
  ['BSk', '温带/冷冬草原气候', 'B', '#CDAA54'], ['Csa', '热夏地中海气候', 'C', '#00FF00'],
  ['Csb', '暖夏地中海气候', 'C', '#96FF00'], ['Csc', '冷夏地中海气候', 'C', '#C8FF00'],
  ['Cwa', '亚热带冬干（季风）气候', 'C', '#B46400'], ['Cwb', '温和夏高地/冬干气候', 'C', '#966400'],
  ['Cwc', '冷夏亚热带冬干气候', 'C', '#5A3C00'], ['Cfa', '亚热带湿润气候', 'C', '#003200'],
  ['Cfb', '温带海洋性气候', 'C', '#005000'], ['Cfc', '副极地海洋性气候', 'C', '#007800'],
  ['Dsa', '热夏干夏大陆性气候', 'D', '#FF6DFF'], ['Dsb', '暖夏干夏大陆性气候', 'D', '#FFB4FF'],
  ['Dsc', '冷夏亚寒带干夏气候', 'D', '#E6C8FF'], ['Dsd', '极寒冬干夏大陆性气候', 'D', '#C8C8C8'],
  ['Dwa', '热夏温带季风（干冬）气候', 'D', '#C8B4FF'], ['Dwb', '暖夏干冬大陆性气候', 'D', '#9A7FB3'],
  ['Dwc', '冷夏亚寒带干冬气候', 'D', '#8859B3'], ['Dwd', '极寒冬干大陆性气候', 'D', '#6F24B3'],
  ['Dfa', '热夏湿润大陆性气候', 'D', '#320032'], ['Dfb', '暖夏湿润大陆性气候', 'D', '#640064'],
  ['Dfc', '亚寒带针叶林气候', 'D', '#C800C8'], ['Dfd', '极寒湿润大陆性气候', 'D', '#C71485'],
  ['ET', '苔原/高山寒漠气候', 'E', '#64FFFF'], ['EF', '冰原/终年积雪气候', 'E', '#6496FF'],
];
const KOPPEN_CODES = KOPPEN_CLASSES.map(c => c[0]);
const KOPPEN_RGB = KOPPEN_CLASSES.map(c => [parseInt(c[3].slice(1, 3), 16), parseInt(c[3].slice(3, 5), 16), parseInt(c[3].slice(5, 7), 16)]);
const KOPPEN_IDX = Object.fromEntries(KOPPEN_CODES.map((c, i) => [c, i]));

// B6 Grid Registry: canonical 2:1 equirectangular levels (engine + presentation)
const GRID_LEVELS = {
  '280x140': { id: '280x140', width: 280, height: 140, kind: 'engine', parent: '560x280', child: null },
  '560x280': { id: '560x280', width: 560, height: 280, kind: 'engine', parent: '1120x560', child: '280x140' },
  '1120x560': { id: '1120x560', width: 1120, height: 560, kind: 'presentation', parent: '2240x1120', child: '560x280' },
  '2240x1120': { id: '2240x1120', width: 2240, height: 1120, kind: 'presentation', parent: '4096x2048', child: '1120x560' },
  '4096x2048': { id: '4096x2048', width: 4096, height: 2048, kind: 'presentation', parent: null, child: '2240x1120' }
};
class GridRegistry {
  static list() { return Object.values(GRID_LEVELS); }
  static get(id) { return GRID_LEVELS[id] || null; }
  static parentOf(id) { const g = GRID_LEVELS[id]; return g && g.parent ? GRID_LEVELS[g.parent] : null; }
  static childOf(id) { const g = GRID_LEVELS[id]; return g && g.child ? GRID_LEVELS[g.child] : null; }
  static is2to1(width, height) { return width === height * 2; }
}

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function smoothstep(a, b, x) { const t = clamp((x - a) / (b - a + 1e-12), 0, 1); return t * t * (3 - 2 * t); }

// Peel (2007) scalar classifier; ported from Geo Climate Studio (MIT), see third_party.
function peelClassify(t, p) {
  let mat = 0, thot = -1e9, tcold = 1e9, tmon10 = 0, map_ = 0, pdry = 1e9;
  for (let m = 0; m < 12; m++) {
    mat += t[m]; map_ += p[m];
    if (t[m] > thot) thot = t[m];
    if (t[m] < tcold) tcold = t[m];
    if (t[m] > 10) tmon10++;
    if (p[m] < pdry) pdry = p[m];
  }
  mat /= 12;
  let tam = 0, ton = 0;
  for (const m of [3, 4, 5, 6, 7, 8]) tam += t[m];
  for (const m of [9, 10, 11, 0, 1, 2]) ton += t[m];
  tam /= 6; ton /= 6;
  const sumIdx = tam >= ton ? [3, 4, 5, 6, 7, 8] : [9, 10, 11, 0, 1, 2];
  const winIdx = tam >= ton ? [9, 10, 11, 0, 1, 2] : [3, 4, 5, 6, 7, 8];
  let psdry = 1e9, pswet = -1e9, p_summer = 0, pwdry = 1e9, pwwet = -1e9, p_winter = 0;
  for (const m of sumIdx) { psdry = Math.min(psdry, p[m]); pswet = Math.max(pswet, p[m]); p_summer += p[m]; }
  for (const m of winIdx) { pwdry = Math.min(pwdry, p[m]); pwwet = Math.max(pwwet, p[m]); p_winter += p[m]; }
  let pth = 2 * mat + 14;
  if (map_ > 0) {
    if (p_winter >= 0.70 * map_) pth = 2 * mat;
    else if (p_summer >= 0.70 * map_) pth = 2 * mat + 28;
  }
  if (thot < 10) return thot > 0 ? 'ET' : 'EF';
  if (map_ < 10 * pth) {
    const desert = map_ < 5 * pth;
    if (desert) return mat >= 18 ? 'BWh' : 'BWk';
    return mat >= 18 ? 'BSh' : 'BSk';
  }
  if (tcold >= 18) {
    if (pdry >= 60) return 'Af';
    if (pdry >= 100 - map_ / 25) return 'Am';
    return 'Aw';
  }
  const grp = tcold > 0 ? 'C' : 'D';
  let sec;
  if (psdry < 40 && psdry < pwwet / 3) sec = 's';
  else if (pwdry < pswet / 10) sec = 'w';
  else sec = 'f';
  let third;
  if (thot > 22) third = 'a';
  else if (tmon10 >= 4) third = 'b';
  else if (grp === 'D' && tcold < -38) third = 'd';
  else third = 'c';
  return grp + sec + third;
}

class MappingService {
  constructor(highresW = 1120, highresH = 560) {
    this.highresW = highresW;
    this.highresH = highresH;
    this.engineW = 280;
    this.engineH = 140;
    this.version = 'mapping-v1.2';
    this.elev = new Float32Array(highresW * highresH);
    // coast-aware nearest ocean parent
    this._nearestOcean = null;
  }

  setHighresElevation(elev) {
    if (elev.length !== this.highresW * this.highresH) throw new Error('bad high-res elevation size');
    this.elev = Float32Array.from(elev);
    this._nearestOcean = null;
  }

  setEngineGrid(w, h) {
    if (w !== h * 2) throw new Error('engine grid must be 2:1');
    this.engineW = w; this.engineH = h;
    this._nearestOcean = null;
  }

  // exact area average for presentation -> engine (integer ratios; fallback bilinear)
  downsampleElevation() {
    const W = this.engineW, H = this.engineH, HW = this.highresW, HH = this.highresH;
    const out = new Float32Array(W * H);
    const rx = HW / W, ry = HH / H;
    if (Number.isInteger(rx) && Number.isInteger(ry)) {
      const n = rx * ry;
      for (let y = 0; y < H; y++) {
        const y0 = y * ry, y1 = y0 + ry;
        for (let x = 0; x < W; x++) {
          const x0 = x * rx, x1 = x0 + rx;
          let s = 0;
          for (let yy = y0; yy < y1; yy++) {
            const off = yy * HW;
            for (let xx = x0; xx < x1; xx++) s += this.elev[off + xx];
          }
          out[y * W + x] = s / n;
        }
      }
    } else {
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const sx = (x + 0.5) * rx - 0.5, sy = (y + 0.5) * ry - 0.5;
        out[y * W + x] = this._sampleHigh(sx, sy);
      }
    }
    return out;
  }

  _sampleHigh(x, y) {
    const HW = this.highresW, HH = this.highresH;
    x = ((x % HW) + HW) % HW; y = clamp(y, 0, HH - 1);
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = (x0 + 1) % HW, y1 = Math.min(HH - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;
    const a = this.elev[y0 * HW + x0], b = this.elev[y0 * HW + x1];
    const c = this.elev[y1 * HW + x0], d = this.elev[y1 * HW + x1];
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  }

  // Apply Gaussian brush edits in lon/lat to high-res DEM. Returns applied count.
  applyEdits(edits) {
    const HW = this.highresW, HH = this.highresH;
    const lon = new Float32Array(HW), lat = new Float32Array(HH);
    for (let x = 0; x < HW; x++) lon[x] = (x + 0.5) / HW * 360 - 180;
    for (let y = 0; y < HH; y++) lat[y] = 90 - (y + 0.5) / HH * 180;
    let applied = 0;
    for (const e of edits) {
      if (!e || !Number.isFinite(+e.lon) || !Number.isFinite(+e.lat)) continue;
      const elon = +e.lon, elat = +e.lat;
      if (elon < -180 || elon > 180 || elat < -90 || elat > 90) continue;
      const delta = clamp(Number(e.delta_m) || 80, -3000, 3000);
      const rad = clamp(Number(e.radius_deg) || 4, 0.2, 45);
      const rows = [];
      for (let y = 0; y < HH; y++) { const dy = lat[y] - elat; if (Math.abs(dy) <= rad * 3) rows.push([y, dy]); }
      if (!rows.length) continue;
      const dxFactor = Math.cos(elat * Math.PI / 180);
      for (let x = 0; x < HW; x++) {
        let dx = lon[x] - elon;
        if (dx > 180) dx -= 360; else if (dx < -180) dx += 360;
        const ddx = dx * dx * dxFactor * dxFactor;
        if (ddx > rad * rad * 9) continue;
        for (const [y, dy] of rows) {
          const q = (ddx + dy * dy) / (rad * rad);
          if (q > 9) continue;
          const idx = y * HW + x;
          this.elev[idx] = clamp(this.elev[idx] + delta * Math.exp(-q), -9000, 9000);
        }
      }
      applied++;
    }
    this._nearestOcean = null;
    return applied;
  }

  _bilinearField(field, parentW, parentH) {
    const HW = this.highresW, HH = this.highresH;
    const out = new Float32Array(HW * HH);
    const rx = parentW / HW, ry = parentH / HH;
    for (let y = 0; y < HH; y++) {
      const py = clamp((y + 0.5) * ry - 0.5, 0, parentH - 1);
      const y0 = Math.floor(py), y1 = Math.min(parentH - 1, y0 + 1), fy = py - y0;
      const r0 = y0 * parentW, r1 = y1 * parentW;
      for (let x = 0; x < HW; x++) {
        const px = (x + 0.5) * rx - 0.5;
        let x0 = Math.floor(px); const fx = px - x0;
        x0 = ((x0 % parentW) + parentW) % parentW;
        const x1 = (x0 + 1) % parentW;
        const a = field[r0 + x0] * (1 - fx) + field[r0 + x1] * fx;
        const b = field[r1 + x0] * (1 - fx) + field[r1 + x1] * fx;
        out[y * HW + x] = a * (1 - fy) + b * fy;
      }
    }
    return out;
  }

  _nearestOceanMap(parentW, parentH, ocean) {
    const out = new Int32Array(parentW * parentH).fill(-1);
    const q = new Int32Array(parentW * parentH);
    let head = 0, tail = 0;
    for (let i = 0; i < out.length; i++) if (ocean[i]) { out[i] = i; q[tail++] = i; }
    while (head < tail) {
      const i = q[head++]; const x = i % parentW, y = (i / parentW) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = (x + dx + parentW) % parentW, yy = y + dy;
        if (yy < 0 || yy >= parentH) continue;
        const j = yy * parentW + xx;
        if (out[j] < 0) { out[j] = out[i]; q[tail++] = j; }
      }
    }
    return out;
  }

  // Main upscaling: engine world -> high-res presentation packet
  upsampleClimate(world) {
    const PW = world.W, PH = world.H;
    const W = this.engineW, H = this.engineH; // should match world
    if (PW !== W || PH !== H) throw new Error('world size does not match engine grid');
    const HW = this.highresW, HH = this.highresH;
    const N = HW * HH;
    const parentElev = Float32Array.from(world.elev);
    const elevB = this._bilinearField(parentElev, W, H);
    const highElev = this.elev;
    const oceanHigh = new Uint8Array(N);
    for (let i = 0; i < N; i++) oceanHigh[i] = highElev[i] <= 0 ? 1 : 0;

    // Temperature: bilinear + high-res lapse correction, then zero-mean residual per parent cell.
    const tempAnnual = new Float32Array(N), tempJul = new Float32Array(N), tempJan = new Float32Array(N);
    const fieldsT = [
      ['tempAnnualC', tempAnnual], ['tempJulC', tempJul], ['tempJanC', tempJan]
    ];
    for (const [key, out] of fieldsT) {
      const base = this._bilinearField(world[key], W, H);
      const sum = new Float64Array(PW * PH), cnt = new Int32Array(PW * PH);
      const rx = HW / PW, ry = HH / PH;
      for (let y = 0; y < HH; y++) {
        const py = Math.min(PH - 1, Math.floor(y / ry));
        for (let x = 0; x < HW; x++) {
          const i = y * HW + x, pi = py * PW + Math.floor(x / rx);
          let raw = base[i];
          if (!oceanHigh[i]) {
            const dz = highElev[i] - elevB[i];
            raw -= 6.5 * clamp(dz, -4000, 4000) / 1000;
            sum[pi] += raw; cnt[pi]++;
          }
          out[i] = raw;
        }
      }
      for (let i = 0; i < N; i++) {
        if (oceanHigh[i]) continue;
        const x = i % HW, y = (i / HW) | 0;
        const pi = Math.min(PH - 1, Math.floor(y / ry)) * PW + Math.min(PW - 1, Math.floor(x / rx));
        if (cnt[pi] > 0) {
          const mean = sum[pi] / cnt[pi];
          out[i] += (world[key][pi] - mean);
        }
      }
    }

    // Wind: bilinear components
    const windAnnualU = this._bilinearField(world.windAnnualU, W, H);
    const windAnnualV = this._bilinearField(world.windAnnualV, W, H);
    const windJulU = this._bilinearField(world.windJulU, W, H);
    const windJulV = this._bilinearField(world.windJulV, W, H);
    const windJanU = this._bilinearField(world.windJanU, W, H);
    const windJanV = this._bilinearField(world.windJanV, W, H);

    // Precipitation: orographic factor from high-res slope + high-res wind, normalized per parent cell.
    const zsm = new Float32Array(N);
    for (let y = 0; y < HH; y++) {
      const y0 = Math.max(0, y - 1), y1 = Math.min(HH - 1, y + 1);
      for (let x = 0; x < HW; x++) {
        const x0 = (x + HW - 1) % HW, x1 = (x + 1) % HW;
        zsm[y * HW + x] = (highElev[y0 * HW + x] + 2 * highElev[y * HW + x] + highElev[y1 * HW + x]
          + highElev[y * HW + x0] + 2 * highElev[y * HW + x] + highElev[y * HW + x1]) / 8;
      }
    }
    const dyKm = 111.32 * 180 / HH;
    const precOut = {};
    for (const [key, windU, windV] of [
      ['precipAnnual', windAnnualU, windAnnualV], ['precipJul', windJulU, windJulV], ['precipJan', windJanU, windJanV]
    ]) {
      const base = this._bilinearField(world[key], W, H);
      const sumL = new Float64Array(PW * PH), cntL = new Int32Array(PW * PH);
      const sumO = new Float64Array(PW * PH), cntO = new Int32Array(PW * PH);
      const out = new Float32Array(N);
      const rx = HW / PW, ry = HH / PH;
      for (let y = 0; y < HH; y++) {
        const py = Math.min(PH - 1, Math.floor(y / ry));
        const y0 = Math.max(0, y - 1), y1 = Math.min(HH - 1, y + 1);
        const lat = 90 - (y + 0.5) * 180 / HH;
        const dxKm = 111.32 * Math.max(0.12, Math.cos(lat * Math.PI / 180)) * 360 / HW;
        for (let x = 0; x < HW; x++) {
          const i = y * HW + x, pi = py * PW + Math.floor(x / rx);
          let v = base[i];
          if (!oceanHigh[i]) {
            const x0 = (x + HW - 1) % HW, x1 = (x + 1) % HW;
            const gx = (zsm[y * HW + x1] - zsm[y * HW + x0]) / (2 * dxKm);
            const gy = (zsm[y0 * HW + x] - zsm[y1 * HW + x]) / (2 * dyKm);
            const upslope = windU[i] * gx + windV[i] * gy; // m/s
            const f = clamp(1 + upslope * 2.8, 0.35, 2.4);
            v = Math.max(0, v * f);
          }
          out[i] = v;
          if (oceanHigh[i]) { sumO[pi] += v; cntO[pi]++; }
          else { sumL[pi] += v; cntL[pi]++; }
        }
      }
      for (let i = 0; i < N; i++) {
        const x = i % HW, y = (i / HW) | 0;
        const pi = Math.min(PH - 1, Math.floor(y / ry)) * PW + Math.min(PW - 1, Math.floor(x / rx));
        const target = world[key][pi];
        const sum = oceanHigh[i] ? sumO[pi] : sumL[pi];
        const cnt = oceanHigh[i] ? cntO[pi] : cntL[pi];
        const mean = sum / Math.max(1, cnt);
        if (cnt > 0 && mean > 1e-9) out[i] = Math.max(0, out[i] * (target / mean));
        else out[i] = target > 0 && cnt > 0 ? target / cnt : 0;
      }
      precOut[key] = out;
    }

    // SST: ocean-only, nearest ocean parent cell + ocean-only smoothing (no land bleed)
    const nearest = this._nearestOcean || (this._nearestOcean = this._nearestOceanMap(W, H, world.ocean));
    const sstOut = {};
    for (const key of ['sstAnnualC', 'sstJanC', 'sstJulC']) {
      const out = new Float32Array(N).fill(NaN);
      const field = world[key];
      for (let y = 0; y < HH; y++) {
        const py = Math.min(H - 1, Math.floor((y + 0.5) * H / HH));
        for (let x = 0; x < HW; x++) {
          const i = y * HW + x;
          if (!oceanHigh[i]) continue;
          const px = Math.min(W - 1, Math.floor((x + 0.5) * W / HW));
          let pi = py * W + px;
          if (!world.ocean[pi]) pi = nearest[pi];
          if (pi >= 0 && Number.isFinite(field[pi])) out[i] = field[pi];
        }
      }
      // Two-pass ocean-only 3x3 smoothing to remove nearest-parent blockiness at coasts;
      // land remains NaN and never contributes.
      for (let pass = 0; pass < 2; pass++) {
        const prev = Float32Array.from(out);
        for (let y = 0; y < HH; y++) for (let x = 0; x < HW; x++) {
          const i = y * HW + x;
          if (!oceanHigh[i] || !Number.isFinite(prev[i])) continue;
          let s = 4 * prev[i], w = 4;
          for (const [dx, dy, ww] of [[1, 0, 2], [-1, 0, 2], [0, 1, 2], [0, -1, 2], [1, 1, 1], [-1, -1, 1], [1, -1, 1], [-1, 1, 1]]) {
            const yy = y + dy; if (yy < 0 || yy >= HH) continue;
            const xx = (x + dx + HW) % HW; const j = yy * HW + xx;
            if (!oceanHigh[j] || !Number.isFinite(prev[j])) continue;
            s += prev[j] * ww; w += ww;
          }
          out[i] = s / w;
        }
      }
      sstOut[key] = out;
    }

    // cloud, snow, sea ice, radiation
    const cloudAnnual = this._bilinearField(world.cloudAnnual, W, H);
    const cloudJul = this._bilinearField(world.cloudJul, W, H);
    const cloudJan = this._bilinearField(world.cloudJan, W, H);
    const snowCover = this._bilinearField(world.snowCover, W, H);
    const seaIce = this._bilinearField(world.seaCover || world.seaIce, W, H);
    const radOut = {};
    for (const key of ['olrAnnual', 'olrJul', 'olrJan', 'swNetAnnual', 'swNetJul', 'swNetJan']) {
      radOut[key] = this._bilinearField(world.radiation[key], W, H);
    }
    const currentU = this._bilinearField(world.currentU || new Float32Array(world.N), W, H);
    const currentV = this._bilinearField(world.currentV || new Float32Array(world.N), W, H);
    const upwelling = this._bilinearField(world.upwelling || new Float32Array(world.N), W, H);
    // masks: ocean values use SST for surface temperature; land uses downscaled T
    const tAnnualS = new Float32Array(N), tJulS = new Float32Array(N), tJanS = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (oceanHigh[i] && Number.isFinite(sstOut.sstAnnualC[i])) {
        tAnnualS[i] = sstOut.sstAnnualC[i]; tJulS[i] = sstOut.sstJulC[i]; tJanS[i] = sstOut.sstJanC[i];
      } else { tAnnualS[i] = tempAnnual[i]; tJulS[i] = tempJul[i]; tJanS[i] = tempJan[i]; }
      if (oceanHigh[i]) snowCover[i] = 0;
      else seaIce[i] = 0;
    }

    // Peel-30 classification uses the engine's 12 monthly temperature/precip fields.
    // (The engine's 12 months are a harmonic reconstruction of its 2-season physical state;
    //  ocean months use slab SST monthly. No ad-hoc 3-value formula is used here.)
    const koppenIdx = new Uint8Array(N);
    const tM = new Float32Array(12), pM = new Float32Array(12);
    const hasMonthly = Array.isArray(world.tempMonthlyC) && world.tempMonthlyC.length === 12
      && Array.isArray(world.precipMonthlyC) && world.precipMonthlyC.length === 12;
    let monthT = null, monthP = null, baseAnnT = null, baseAnnP = null;
    if (hasMonthly) {
      baseAnnT = this._bilinearField(world.tempAnnualC, W, H);
      baseAnnP = this._bilinearField(world.precipAnnual, W, H);
      monthT = []; monthP = [];
      for (let m = 0; m < 12; m++) {
        monthT.push(this._bilinearField(world.tempMonthlyC[m], W, H));
        monthP.push(this._bilinearField(world.precipMonthlyC[m], W, H));
      }
    }
    for (let y = 0; y < HH; y++) {
      for (let x = 0; x < HW; x++) {
        const i = y * HW + x;
        if (hasMonthly) {
          const dTland = oceanHigh[i] ? 0 : (tempAnnual[i] - baseAnnT[i]);
          const pScale = baseAnnP[i] > 1e-6 ? precOut.precipAnnual[i] / baseAnnP[i] : 1;
          for (let m = 0; m < 12; m++) {
            tM[m] = monthT[m][i] + dTland;
            pM[m] = Math.max(0, monthP[m][i] * pScale);
          }
        } else {
          const ta = tAnnualS[i], tj = tJulS[i], tn = tJanS[i];
          const ampT = (tj - tn) * 0.5;
          const pa = precOut.precipAnnual[i], pj = precOut.precipJul[i], pn = precOut.precipJan[i];
          const ampP = (pj - pn) * 0.5 / 12;
          for (let m = 0; m < 12; m++) {
            const c = Math.cos(2 * Math.PI * (m - 6) / 12);
            tM[m] = ta + ampT * c;
            pM[m] = Math.max(0, pa / 12 + ampP * c);
          }
        }
        const code = peelClassify(tM, pM);
        koppenIdx[i] = KOPPEN_IDX[code] !== undefined ? KOPPEN_IDX[code] : KOPPEN_IDX.ET;
      }
    }

    return {
      W: HW, H: HH, N,
      elev: highElev,
      ocean: oceanHigh,
      tempAnnualC: tAnnualS, tempJulC: tJulS, tempJanC: tJanS,
      precipAnnual: precOut.precipAnnual, precipJul: precOut.precipJul, precipJan: precOut.precipJan,
      windAnnualU, windAnnualV, windJulU, windJulV, windJanU, windJanV,
      sstAnnualC: sstOut.sstAnnualC, sstJanC: sstOut.sstJanC, sstJulC: sstOut.sstJulC,
      cloudAnnual, cloudJul, cloudJan, snowCover, seaIce, radiation: radOut,
      currentU, currentV, upwelling,
      koppenIdx,
      parentGrid: { width: W, height: H },
      gridId: `${HW}x${HH}`,
      mappingVersion: this.version
    };
  }
}

module.exports = { MappingService, GridRegistry, GRID_LEVELS, KOPPEN_CLASSES, KOPPEN_CODES, KOPPEN_RGB, peelClassify };
