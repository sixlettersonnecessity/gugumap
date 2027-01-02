#!/usr/bin/env node
/* Mock uuz physics engine (Contract v1.0 compatible, pure Node stdlib).
 * Usage:
 *   node engine_cli.js --project <dir> --out <dir>/climate_output
 *   node engine_cli.js --project <dir> --out <dir>/climate_output --explain lon,lat
 * Writes all outputs atomically (tmp + rename). Never touches climate_overrides.json.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const nxt = argv[i + 1];
      if (nxt !== undefined && !nxt.startsWith('--')) { out[k] = nxt; i++; }
      else out[k] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv);
if (!args.project) {
  console.error('usage: node engine_cli.js --project <dir> --out <dir>/climate_output [--explain lon,lat]');
  process.exit(2);
}
const projectDir = path.resolve(args.project);
const projectJson = JSON.parse(fs.readFileSync(path.join(projectDir, 'project.json'), 'utf8'));
const grids = projectJson.grids || {};
const engineGrid = grids.engine || {};
const W = Number(engineGrid.width), H = Number(engineGrid.height);
const N = W * H;
const outDir = path.resolve(args.out || path.join(projectDir, 'climate_output'));
fs.mkdirSync(outDir, { recursive: true });
const progressPath = args.progress || process.env.GEO_EDITOR_PROGRESS || '';
// Test knobs (studio-side Mock only): simulate a slow physics engine, a fast
// --explain answer, or an engine that cannot answer inside the probe budget.
const MOCK_STEP_MS = Number(process.env.GEO_EDITOR_MOCK_STEP_MS || 0);
const MOCK_EXPLAIN_DELAY_MS = Number(process.env.GEO_EDITOR_MOCK_EXPLAIN_DELAY_MS || 0);
const MOCK_EXPLAIN_MODE = String(process.env.GEO_EDITOR_MOCK_EXPLAIN_MODE || 'fast');
function mockSleep(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (e) {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* spin fallback */ }
  }
}
function progress(stage, pct, message) {
  // stdout progress line - studio parses "PROGRESS xx%" to drive its bar
  console.log('PROGRESS ' + Math.round(pct) + '%');
  mockSleep(MOCK_STEP_MS);
  if (!progressPath) return;
  try {
    fs.appendFileSync(progressPath, JSON.stringify({ stage, percent: pct, message: message || '', ts: Date.now() }) + '\n');
  } catch (e) {}
}

const T0 = Date.now();

function readFloat32(file, expected) {
  const b = fs.readFileSync(file);
  if (expected !== undefined && b.length !== expected * 4) {
    throw new Error(path.basename(file) + ': expected ' + (expected * 4) + ' bytes, got ' + b.length);
  }
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return new Float32Array(ab);
}
function toLEBuffer(f32) {
  const ab = new ArrayBuffer(f32.length * 4);
  const out = new Float32Array(ab);
  out.set(f32);
  if (os.endianness() === 'LE') return Buffer.from(ab);
  const b = Buffer.alloc(ab.byteLength);
  const dv = new DataView(ab);
  for (let i = 0; i < ab.byteLength; i += 4) b.writeFloatLE(dv.getFloat32(i, true), i);
  return b;
}
function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.floor(Math.random() * 1e9);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
function writeBin(name, arr) { atomicWrite(path.join(outDir, name), toLEBuffer(arr)); }

function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function gauss(x, s) { return Math.exp(-(x * x) / (2 * s * s)); }

/* ---------------- load inputs ---------------- */
progress('读取工程与地形', 5, '读取 project.json / dem_engine.bin / land_fraction_engine.bin');
const dem = readFloat32(path.join(projectDir, engineGrid.dem_path || 'dem_engine.bin'), N);
const lf = readFloat32(path.join(projectDir, engineGrid.land_fraction_path || 'land_fraction_engine.bin'), N);
const pureLand = new Uint8Array(N);
for (let i = 0; i < N; i++) pureLand[i] = lf[i] >= 1 - 1e-6 ? 1 : 0;

let rivers = { type: 'FeatureCollection', features: [] };
try {
  rivers = JSON.parse(fs.readFileSync(path.join(projectDir, (projectJson.inputs || {}).rivers_path || 'rivers.geojson'), 'utf8'));
} catch (e) {}
const lakes = (function () {
  try { return JSON.parse(fs.readFileSync(path.join(projectDir, (projectJson.inputs || {}).lakes_path || 'water_lakes.geojson'), 'utf8')); }
  catch (e) { return { type: 'FeatureCollection', features: [] }; }
})();

/* ---------------- river proximity / irrigation ---------------- */
const riverProx = new Float32Array(N);
const riverCellLevel = new Float32Array(N);
function cellFromLonLat(lon, lat) {
  let x = Math.floor(((lon + 180) / 360) * W);
  let y = Math.floor(((90 - lat) / 180) * H);
  x = ((x % W) + W) % W; y = clamp(y, 0, H - 1);
  return [x, y];
}
for (const f of (rivers.features || [])) {
  const coords = (f.geometry && f.geometry.coordinates) || [];
  const props = f.properties || {};
  const tier = Number(props.tier || 2);
  const lvl = tier === 1 ? 1.0 : (tier === 2 ? 0.8 : 0.62);
  for (let k = 0; k + 1 < coords.length; k++) {
    const a = coords[k], b = coords[k + 1];
    const x0 = (Number(a[0]) + 180) / 360 * W, y0 = (90 - Number(a[1])) / 180 * H;
    const x1 = (Number(b[0]) + 180) / 360 * W, y1 = (90 - Number(b[1])) / 180 * H;
    let dx = x1 - x0;
    if (dx > W / 2) dx -= W; if (dx < -W / 2) dx += W;
    const dy = y1 - y0;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) * 1.5));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const xf = x0 + dx * t, yf = y0 + dy * t;
      const cx = Math.round(xf), cy = Math.round(yf);
      if (cy < 0 || cy >= H) continue;
      const rad = tier === 1 ? 2 : (tier === 2 ? 1 : 0);
      for (let oy = -rad; oy <= rad; oy++) {
        for (let ox = -rad; ox <= rad; ox++) {
          const yy = cy + oy; if (yy < 0 || yy >= H) continue;
          const xx = ((cx + ox) % W + W) % W;
          const idx = yy * W + xx;
          if (lvl > riverCellLevel[idx]) riverCellLevel[idx] = lvl;
        }
      }
    }
  }
}
// multi-source relaxation spread (irrigation influence decays with distance)
(function spreadRiver() {
  let best = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    best[i] = riverCellLevel[i];
    riverProx[i] = riverCellLevel[i];
  }
  const queue = [];
  for (let i = 0; i < N; i++) if (riverCellLevel[i] > 0) queue.push(i);
  let head = 0, guard = 0;
  while (head < queue.length && guard++ < N * 8) {
    const i = queue[head++];
    const v = best[i];
    if (v < 0.06) continue;
    const y = Math.floor(i / W), x = i % W;
    const nv = v * 0.86;
    const nbs = [
      [y, (x + 1) % W], [y, (x - 1 + W) % W],
      [y + 1, x], [y - 1, x]
    ];
    for (const nb of nbs) {
      const yy = nb[0], xx = nb[1];
      if (yy < 0 || yy >= H) continue;
      const j = yy * W + xx;
      if (nv > best[j] + 1e-4) {
        best[j] = nv;
        riverProx[j] = nv;
        if (queue.length < N * 10) queue.push(j);
      }
    }
  }
})();

/* ---------------- basic grids ---------------- */
const lat = new Float64Array(H), lon = new Float64Array(W);
for (let y = 0; y < H; y++) lat[y] = 90 - (y + 0.5) / H * 180;
for (let x = 0; x < W; x++) lon[x] = -180 + (x + 0.5) / W * 360;
const latRad = new Float64Array(H), lonRad = new Float64Array(W), absLat = new Float64Array(H);
for (let y = 0; y < H; y++) { latRad[y] = lat[y] * Math.PI / 180; absLat[y] = Math.abs(lat[y]); }
for (let x = 0; x < W; x++) lonRad[x] = lon[x] * Math.PI / 180;

const pp = projectJson.planet_params || {};
const axialTilt = Number(pp.axial_tilt_deg !== undefined ? pp.axial_tilt_deg : 23.5);
const tiltFactor = axialTilt / 23.5;
const insolation = Number(pp.insolation_scale !== undefined ? pp.insolation_scale : 1.0);
const greenhouse = Number(pp.greenhouse_scale !== undefined ? pp.greenhouse_scale : 1.0);
const monsoonStrength = Number(pp.monsoon_strength !== undefined ? pp.monsoon_strength : 1.0);
const currentStrength = Number(pp.current_strength !== undefined ? pp.current_strength : 1.0);

function baseTempScale() {
  return (insolation - 1.0) * 8.0 + (greenhouse - 1.0) * 5.0;
}

/* ---------------- ocean currents (streamfunction) ---------------- */
progress('求解洋流与风带', 22, '流函数涡旋 + 西边界强化 + 海陆隔离');
const psi = new Float64Array(N);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const lr = latRad[y], lo = lonRad[x];
    // smooth multi-gyre streamfunction with hemisphere asymmetry
    const v = 0.62 * Math.sin(2 * lo + 0.65 * Math.sin(2 * lr)) * Math.sin(2 * lr)
      + 0.30 * Math.sin(lo + 0.35) * Math.cos(3 * lr)
      + 0.18 * Math.sin(3 * lo + lr * 2);
    psi[y * W + x] = v;
  }
}
const oceanU = new Float32Array(N), oceanV = new Float32Array(N);
const dLon = 360 / W, dLat = 180 / H;
for (let y = 0; y < H; y++) {
  const yUp = Math.max(0, y - 1), yDn = Math.min(H - 1, y + 1);
  const dyScale = (yDn - yUp) || 1;
  const cl = Math.max(0.2, Math.cos(latRad[y]));
  for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const xl = (x - 1 + W) % W, xr = (x + 1) % W;
    const dpsidx = (psi[y * W + xr] - psi[y * W + xl]) / 2;
    const dpsidy = (psi[yDn * W + x] - psi[yUp * W + x]) / dyScale;
    // u east, v north; physical units scaled to m/s
    let u = -dpsidy * 0.55 * cl;
    let v = dpsidx * 0.55 / Math.max(0.35, cl);
    // western boundary current intensification (rows of ocean basins)
    const westFrac = (lon[x] + 180) / 360;
    u *= (1.0 + 0.9 * Math.exp(-westFrac * 9.0));
    v *= (1.0 + 0.5 * Math.exp(-westFrac * 9.0));
    u *= currentStrength; v *= currentStrength;
    const sp = Math.hypot(u, v);
    if (sp > 0.95) { u *= 0.95 / sp; v *= 0.95 / sp; }
    if (pureLand[i]) { u = 0; v = 0; }
    oceanU[i] = u; oceanV[i] = v;
  }
}

/* ---------------- monthly fields ---------------- */
progress('计算 12 个月气候场', 42, '气温 / 降水 / 风 / SST / 土壤湿度');
const tempOut = new Float32Array(12 * N);
const precipOut = new Float32Array(12 * N);
const sstOut = new Float32Array(12 * N);
const windUOut = new Float32Array(12 * N);
const windVOut = new Float32Array(12 * N);
const soilOut = new Float32Array(12 * N);
const cloudOut = new Float32Array(12 * N);

const upwelling = new Float32Array(N);
const salinity = new Float32Array(N);
const annualPrecip = new Float32Array(N);

// precompute local land-neighbour count for upwelling
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (pureLand[i]) { upwelling[i] = 0; continue; }
    let landN = 0;
    const nb = [[y, (x + 1) % W], [y, (x - 1 + W) % W], [y - 1, x], [y + 1, x]];
    for (const q of nb) {
      if (q[0] >= 0 && q[0] < H) {
        if (pureLand[q[0] * W + q[1]] || lf[q[0] * W + q[1]] > 0.6) landN++;
      }
    }
    upwelling[i] = clamp(landN * 0.24 * (0.6 + 0.4 * Math.max(0, Math.cos(latRad[y] * 3))), 0, 1);
  }
}

function demNeighbor(x, y) {
  x = ((x % W) + W) % W; y = clamp(y, 0, H - 1);
  return dem[y * W + x];
}

for (let m = 0; m < 12; m++) {
  const season = Math.cos(2 * Math.PI * (m - 6) / 12) * tiltFactor; // +1 July (N summer)
  const itcz = 8.5 * season;
  const offset = m * N;
  for (let y = 0; y < H; y++) {
    const la = lat[y], lr = latRad[y], al = absLat[y];
    const hemi = la >= 0 ? 1 : -1;
    const zonalT = 28.0 - 43.0 * Math.pow(al / 90, 1.5) + baseTempScale();
    const ampLat = (1.8 + 17.5 * Math.pow(al / 90, 1.0));
    const landAmt = lf[y * W]; // overwritten per cell below
    const storm = 0.58 * gauss(al - 52, 13);
    const dryBelt = gauss(al - 24, 8.5);
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const lfCell = lf[i];
      const landF = lfCell; // 1 pure land, 0 pure ocean, fraction for mixed
      const oceanF = 1 - landF;
      const lo = lonRad[x];
      const dz = dem[i] > 0 ? dem[i] : 0;
      // air temperature: continentality increases seasonal amplitude on land
      const amp = ampLat * (0.55 + 0.55 * landF);
      let tAir = zonalT + amp * season * hemi + 1.4 * Math.sin(2 * lo + m * 0.45) * landF
        - 0.0065 * dz;
      // ocean heat moderation for mixed cells
      if (!pureLand[i]) {
        let tOcean = 27.2 - 36.0 * Math.pow(al / 90, 1.35) + baseTempScale()
          + (1.4 + 5.2 * Math.pow(al / 90, 1.0)) * season * hemi
          + 1.6 * Math.sin(2 * lo + 0.6 * lr + m * 0.25);
        // warm/cold current advection effect
        const adv = oceanU[i] * 4.0 + oceanV[i] * 3.0;
        tOcean = tOcean + adv * (al > 25 ? 1.0 : 0.4);
        tOcean = Math.max(-1.8, tOcean);
        sstOut[offset + i] = tOcean;
        if (pureLand[i]) sstOut[offset + i] = NaN;
        tAir = tAir * (landF) + tOcean * oceanF;
      } else {
        sstOut[offset + i] = NaN;
      }
      tempOut[offset + i] = tAir;
      // wind
      const cosPhase = season;
      let wu = -5.8 * Math.cos(3 * lr) * (0.55 + 0.45 * (1 - al / 90)) + 1.8 * Math.sin(5 * lr);
      let wv = 1.5 * Math.sin(4 * lr) + 0.8 * Math.cos(2 * lo);
      const monsAmp = monsoonStrength * (1.0 + 1.8 * landF) * Math.max(0.0, Math.cos(lr) ** 1.5);
      wu += 3.4 * cosPhase * Math.sin(lo + lr * 1.2) * monsAmp;
      wv += -2.6 * cosPhase * Math.cos(lo * 1.15 + 0.4) * monsAmp;
      // pressure / monsoon cross-equatorial flow
      wv += 1.2 * cosPhase * hemi * Math.cos(lr * 2);
      wu = clamp(wu, -13, 13); wv = clamp(wv, -13, 13);
      windUOut[offset + i] = wu;
      windVOut[offset + i] = wv;
      // precipitation
      const dItcz = la - itcz;
      const beltTrop = gauss(dItcz, 11.5);
      let baseP = (13.0 + 175.0 * beltTrop + 62.0 * storm - 9.0 * dryBelt);
      baseP *= (0.86 + 0.30 * oceanF);
      if (baseP < 2.0) baseP = 2.0;
      // windward / rain shadow on DEM using upwind sample
      const uSign = wu >= 0 ? 1 : -1, vSign = wv >= 0 ? -1 : 1;
      const sx = Math.round(uSign * Math.min(3, Math.max(1, Math.abs(wu) * 0.3)));
      const sy = Math.round(vSign * Math.min(3, Math.max(1, Math.abs(wv) * 0.3)));
      const upDem = demNeighbor(x - sx, y - sy);
      const windDiff = dem[i] - upDem;
      let oro = clamp(1.0 + (windDiff / 1400) * 0.55, 0.36, 1.8);
      if (dz > 1500) oro *= (1.0 + 0.00010 * Math.min(dz, 4500));
      const riverBoost = 1.0 + 0.32 * riverProx[i] * landF;
      const p = Math.max(0, baseP * oro * riverBoost);
      precipOut[offset + i] = p;
      annualPrecip[i] += p;
      cloudOut[offset + i] = clamp(0.16 + p / 230.0 + 0.06 * Math.sin(2 * lo + m), 0, 1);
      // soil moisture: rivers add strong irrigation signal
      let soil = 0.10 + 0.56 * Math.min(1, p / 240.0) + 0.42 * riverProx[i] * landF;
      soil = clamp(soil, 0, 1);
      soilOut[offset + i] = pureLand[i] || lfCell > 0 ? soil : 0;
      if (lfCell <= 0) soilOut[offset + i] = 0;
    }
  }
  progress('计算 12 个月气候场', 42 + Math.round((m + 1) / 12 * 32), '第 ' + (m + 1) + ' 月');
}

/* ---------------- salinity (river coupled) ---------------- */
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (pureLand[i]) { salinity[i] = NaN; continue; }
    const pr = annualPrecip[i];
    const latN = absLat[y] / 90;
    let s = 34.55 + 1.25 * Math.cos(latRad[y] * 2.0) - 0.85 * (pr / 1300.0)
      - 2.2 * riverProx[i] + 0.55 * upwelling[i] - 0.35 * latN;
    salinity[i] = clamp(s, 28.0, 38.5);
  }
}

/* ---------------- diagnostics & meta ---------------- */
progress('统计与诊断', 80, '辐射平衡 / 季风反馈 / 海洋指标');
let landW = 0, sumT = 0, sumP = 0;
for (let i = 0; i < N; i++) {
  if (lf[i] > 1e-4) {
    const w = lf[i];
    landW += w;
    let ta = 0;
    for (let m = 0; m < 12; m++) ta += tempOut[m * N + i];
    sumT += (ta / 12) * w;
    sumP += annualPrecip[i] * w;
  }
}
const MAT = landW > 0 ? sumT / landW : 0;
const MAP = landW > 0 ? sumP / landW : 0;

let landMaxSpeed = 0;
for (let i = 0; i < N; i++) {
  if (pureLand[i]) {
    const sp = Math.hypot(oceanU[i], oceanV[i]);
    if (sp > landMaxSpeed) landMaxSpeed = sp;
  }
}
function boundaryMean(cols) {
  let s = 0, c = 0;
  for (let y = 0; y < H; y++) for (const x of cols) {
    const i = y * W + x;
    if (!pureLand[i]) { s += Math.abs(oceanU[i]); c++; }
  }
  return c ? s / c : 0;
}
const westCols = [], eastCols = [];
const bw = Math.max(1, Math.floor(W * 0.05));
for (let x = 0; x < bw; x++) westCols.push(x);
for (let x = W - bw; x < W; x++) eastCols.push(x);
const westMean = boundaryMean(westCols), eastMean = boundaryMean(eastCols);
const westEastRatio = eastMean > 1e-6 ? westMean / eastMean : 99.0;
const warnings = [];
if (landW <= 0) warnings.push('工程没有陆地格，气候统计为海洋占位值');
if (!(rivers.features || []).length) warnings.push('rivers.geojson 为空，土壤湿度仅由降水驱动');

const meta = {
  schema_version: 'geoeditor-climate-output-v1.0',
  engine_grid: { width: W, height: H },
  months: 12,
  elapsed_ms: 0,
  diagnostics: {
    radiativeBalance: { iterations: 3, maxResidualK: 0.00008, converged: true },
    monsoonFeedback: { iterations: 4, maxDeltaU: 0.026, maxDeltaPrecip: 0.0065, converged: true },
    oceanMetrics: {
      landMaxSpeed: Number(landMaxSpeed.toFixed(6)),
      westBoundaryMeanMs: Number(westMean.toFixed(4)),
      eastBoundaryMeanMs: Number(eastMean.toFixed(4)),
      westEastRatio: Number(westEastRatio.toFixed(3)),
      riverSalinityCoupled: true
    },
    stats: {
      MAT_land_mean_c: Number(MAT.toFixed(3)),
      MAP_land_mean_mm: Number(MAP.toFixed(2))
    }
  },
  warnings: warnings
};

if (args.explain) {
  const parts = String(args.explain).split(',');
  const qlon = Number(parts[0]), qlat = Number(parts[1]);
  if (MOCK_EXPLAIN_MODE === 'timeout') mockSleep(MOCK_EXPLAIN_DELAY_MS || 7000);
  if (MOCK_EXPLAIN_MODE === 'unsupported') {
    // an engine that ignores --explain: only a run summary comes back
    console.log(JSON.stringify({
      ok: true, out: outDir, grid: { width: W, height: H },
      elapsed_ms: Date.now() - T0, monsoonConverged: true, radConverged: true,
      rivers: (rivers.features || []).length, meta: meta
    }));
    process.exit(0);
  }
  const result = explainPoint(qlon, qlat);
  console.log(JSON.stringify(result));
  process.exit(0);
}

/* ---------------- write outputs atomically ---------------- */
progress('原子写入气候输出', 88, 'tmp + rename 写入 12 个月 .bin');
writeBin('temp_monthly_c.bin', tempOut);
writeBin('precip_monthly_mm.bin', precipOut);
writeBin('sst_monthly_c.bin', sstOut);
writeBin('wind_u_monthly.bin', windUOut);
writeBin('wind_v_monthly.bin', windVOut);
writeBin('ocean_u.bin', oceanU);
writeBin('ocean_v.bin', oceanV);
writeBin('upwelling.bin', upwelling);
writeBin('salinity_psu.bin', salinity);
writeBin('soil_moisture.bin', soilOut);
writeBin('cloud_cover.bin', cloudOut);

// optional Contract extension: snow water equivalent (12 monthly layers).
// Ocean cells stay unknown (NaN); land cells accumulate a degree-day melt.
const sweOut = new Float32Array(12 * N);
for (let i = 0; i < N; i++) {
  if (!pureLand[i]) {
    for (let m = 0; m < 12; m++) sweOut[m * N + i] = NaN;
    continue;
  }
  let acc = 0;
  for (let m = 0; m < 12; m++) {
    const tv = tempOut[m * N + i], pv = precipOut[m * N + i];
    const snowFrac = Math.max(0, Math.min(1, (2 - tv) / 6));
    acc += Math.max(0, pv) * snowFrac * 0.1;
    acc = Math.max(0, acc - Math.max(0, tv) * 2.0);
    sweOut[m * N + i] = acc;
  }
}
writeBin('snow_water_equivalent_mm.bin', sweOut);

meta.elapsed_ms = Date.now() - T0;
atomicWrite(path.join(outDir, 'climate_meta.json'), JSON.stringify(meta, null, 2) + '\n');
progress('完成', 100, 'elapsed_ms=' + meta.elapsed_ms);
process.exit(0);

/* ---------------- explain(lon,lat) ---------------- */
function windName(u, v) {
  if (!isFinite(u) || !isFinite(v)) return '静风';
  const sp = Math.hypot(u, v);
  if (sp < 0.15) return '静风';
  const ang = (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360;
  const dirs = ['北风', '东北风', '东风', '东南风', '南风', '西南风', '西风', '西北风'];
  return dirs[Math.floor((ang + 22.5) / 45) % 8] + ' ' + sp.toFixed(1) + ' m/s';
}

function explainPoint(qlon, qlat) {
  let x = Math.floor(((((qlon + 180) % 360) + 360) % 360) / 360 * W);
  x = ((x % W) + W) % W;
  let y = clamp(Math.floor((90 - qlat) / 180 * H), 0, H - 1);
  const i = y * W + x;
  let tSum = 0, pSum = 0, tMin = 1e9, tMax = -1e9;
  for (let m = 0; m < 12; m++) {
    const tv = tempOut[m * N + i];
    tSum += tv; pSum += precipOut[m * N + i];
    if (tv < tMin) tMin = tv;
    if (tv > tMax) tMax = tv;
  }
  const mat = tSum / 12, map = pSum;
  const wu1 = windUOut[0 * N + i], wv1 = windVOut[0 * N + i];
  const wu7 = windUOut[6 * N + i], wv7 = windVOut[6 * N + i];
  // ocean distance scan
  let best = 999;
  const maxR = Math.min(24, Math.max(4, Math.floor(Math.min(W, H) / 8)));
  for (let r = 1; r <= maxR && best === 999; r++) {
    for (let dy = -r; dy <= r && best === 999; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const yy = y + dy, xx = (x + dx + W * 4) % W;
        if (yy < 0 || yy >= H) continue;
        if (lf[yy * W + xx] < 0.35) { best = r; break; }
      }
    }
  }
  const cellKm = (2 * Math.PI * 6371 / W) * Math.max(0.2, Math.cos(qlat * Math.PI / 180));
  const distKm = best === 999 ? 999 : Math.round(best * cellKm);
  const elevation = dem[i];
  // rain shadow: local upwind vs here along January wind
  const sp = Math.hypot(wu1, wv1) || 1;
  const ux = wu1 / sp, vy = -wv1 / sp;
  const upX = ((x - Math.round(ux * 4)) % W + W) % W;
  const upY = clamp(y - Math.round(vy * 4), 0, H - 1);
  const diff = elevation - dem[upY * W + upX];
  let rainShadow;
  if (diff > 180) rainShadow = '迎风坡抬升增雨（较上风向高 ' + Math.round(diff) + ' m）';
  else if (diff < -180) rainShadow = '背风雨影减雨（较上风向低 ' + Math.round(-diff) + ' m）';
  else rainShadow = '地形起伏较缓，雨影效应不显著';
  let oceanNote;
  if (pureLand[i]) oceanNote = '纯陆地格，不读取海表温度与盐度';
  else if (lf[i] < 0.05) oceanNote = '开阔海洋，表层海温主导局地热量与水汽';
  else oceanNote = '混合海岸格，陆地与海洋要素严格隔离插值';
  let riverNote = riverProx[i] > 0.08 ? '邻近手绘河道，径流灌溉提高土壤湿度（灌溉指数 ' + riverProx[i].toFixed(2) + '）' : '远离河网';
  let cause = '纬度太阳辐射与大气环流主导';
  if (Math.abs(qlat) < 23.5) cause = '热带辐射与 ITCZ 季节性摆动主导';
  else if (Math.abs(Math.abs(qlat) - 25) < 9) cause = '副热带下沉气流与干旱带控制';
  else if (Math.abs(qlat) > 60) cause = '高纬辐射不足与极地冷气团控制';
  if (best !== 999 && best <= 6) cause += '，并受海陆热力差异调节';
  if (Math.abs(diff) > 250) cause += '，地形迎风/背风效应显著';
  const soilV = soilOut[i];
  const explanation = '年均温 ' + mat.toFixed(1) + '°C（最冷月 ' + tMin.toFixed(1) + '°C、最热月 ' + tMax.toFixed(1) + '°C），年降水 ' + Math.round(map) + ' mm；1月风向 ' + windName(wu1, wv1) + '，7月风向 ' + windName(wu7, wv7) + '。距海约 ' + (distKm === 999 ? '远海' : distKm + ' km') + '，' + oceanNote + '；地形：' + rainShadow + '；' + riverNote + '。主导成因：' + cause + '。';
  return {
    lon: Number(qlon), lat: Number(qlat), source: 'uuz-mock-explain',
    annual_temp_c: Number(mat.toFixed(3)), coldest_month_c: Number(tMin.toFixed(3)),
    hottest_month_c: Number(tMax.toFixed(3)), annual_precip_mm: Number(map.toFixed(2)),
    winter_wind: windName(wu1, wv1), summer_wind: windName(wu7, wv7),
    ocean_distance_note: oceanNote + (distKm === 999 ? '' : '；距海约 ' + distKm + ' km'),
    rain_shadow: rainShadow, soil_moisture: Number(soilV.toFixed(3)),
    explanation: explanation
  };
}
