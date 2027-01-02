#!/usr/bin/env node
'use strict';
// Fit procedural mountain-belt geometry to the ETOPO2022 subset.
// Output is calibration parameters only; no Earth elevation grid is copied
// into procedural worlds.
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'data', 'earth_mountains', 'etopo2022_30s_subset.csv');
const target = path.join(root, 'data', 'earth_mountains', 'earth_mountain_belt_fit.json');
const BASE_M = 1000, POLAR_LIMIT_DEG = 60, MIN_CELLS = 6;
const R_KM = 6371, DEG_RAD = Math.PI / 180;

const quantile = (sorted, p) => {
  if (!sorted.length) return null;
  const x = (sorted.length - 1) * p, lo = Math.floor(x), hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (x - lo);
};
const round = (v, n = 4) => Number.isFinite(v) ? Number(v.toFixed(n)) : null;

function readGrid() {
  const lines = fs.readFileSync(source, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (lines.length < 3) throw new Error('ETOPO CSV is empty or missing data');
  const latList = [], lonList = [];
  const raw = [];
  for (let r = 2; r < lines.length; r++) {
    const a = lines[r].split(',');
    if (a.length < 3) continue;
    const lat = Number(a[0]), lon = Number(a[1]), z = Number(a[2]);
    if (![lat, lon, z].every(Number.isFinite)) throw new Error('non-finite ETOPO row ' + r);
    latList.push(lat); lonList.push(lon); raw.push([lat, lon, z]);
  }
  const lats = [...new Set(latList)].sort((a, b) => a - b);
  const lons = [...new Set(lonList)].sort((a, b) => a - b);
  const li = new Map(lats.map((v, i) => [v, i]));
  const oi = new Map(lons.map((v, i) => [v, i]));
  const H = lats.length, W = lons.length, z = new Float32Array(W * H);
  const seen = new Uint8Array(W * H);
  for (const [lat, lon, value] of raw) {
    const k = li.get(lat) * W + oi.get(lon);
    z[k] = value; seen[k] = 1;
  }
  for (let k = 0; k < W * H; k++) if (!seen[k]) throw new Error('ETOPO grid is not complete at ' + k);
  return { W, H, lats, lons, z };
}

const { W, H, lats, lons, z } = readGrid();
const N = W * H;
const dLat = Math.abs(lats[1] - lats[0]), dLon = Math.abs(lons[1] - lons[0]);
let zMin = Infinity, zMaxGlobal = -Infinity;
for (let i = 0; i < N; i++) { if (z[i] < zMin) zMin = z[i]; if (z[i] > zMaxGlobal) zMaxGlobal = z[i]; }
// Local gradient magnitude, m/m. dx is longitude physical spacing at latitude.
const slope = new Float32Array(N);
const dyM = R_KM * dLat * DEG_RAD * 1000;
for (let y = 0; y < H; y++) {
  const lat = lats[y], dxM = R_KM * dLon * DEG_RAD * Math.cos(lat * DEG_RAD) * 1000;
  for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const xm = (x + W - 1) % W, xp = (x + 1) % W;
    const ym = Math.max(0, y - 1), yp = Math.min(H - 1, y + 1);
    const dzdx = (z[y * W + xp] - z[y * W + xm]) / (2 * dxM);
    const dzdy = (z[yp * W + x] - z[ym * W + x]) / ((yp - ym) * dyM);
    slope[i] = Math.hypot(dzdx, dzdy);
  }
}

const mask = new Uint8Array(N);
let mountainCells = 0, plateauCells = 0;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = y * W + x;
  if (z[i] > BASE_M && Math.abs(lats[y]) < POLAR_LIMIT_DEG) {
    mask[i] = 1; mountainCells++;
    if (z[i] >= 3000) plateauCells++;
  }
}

// 8-connected highland components (periodic in longitude).
const visited = new Uint8Array(N), queue = new Int32Array(N), components = [];
for (let sy = 0; sy < H; sy++) for (let sx = 0; sx < W; sx++) {
  const seed = sy * W + sx;
  if (!mask[seed] || visited[seed]) continue;
  let head = 0, tail = 0; queue[tail++] = seed; visited[seed] = 1;
  const cells = [];
  while (head < tail) {
    const i = queue[head++], x = i % W, y = (i / W) | 0; cells.push(i);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const yy = y + dy; if (yy < 0 || yy >= H) continue;
      const j = yy * W + ((x + dx + W) % W);
      if (mask[j] && !visited[j]) { visited[j] = 1; queue[tail++] = j; }
    }
  }
  if (cells.length >= MIN_CELLS) components.push(cells);
}

const records = [];
for (const cells of components) {
  let latSum = 0, zMax = -Infinity, zSum = 0;
  for (const i of cells) {
    const y = (i / W) | 0, lat = lats[y];
    latSum += lat; zSum += z[i]; if (z[i] > zMax) zMax = z[i];
  }
  const n = cells.length, lat0 = latSum / n, lon0 = lons[cells[0] % W];
  let mx = 0, my = 0;
  const xs = new Float64Array(n), ys = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const i = cells[k], y = (i / W) | 0, x = i % W;
    const rawLon = lons[x];
    const dlon = (((rawLon - lon0 + 540) % 360) - 180) * Math.cos(lat0 * DEG_RAD) * 111.32;
    const dlat = (lats[y] - lat0) * 110.57;
    xs[k] = dlon; ys[k] = dlat; mx += dlon; my += dlat;
  }
  mx /= n; my /= n;
  let xx = 0, xy = 0, yy = 0;
  for (let k = 0; k < n; k++) {
    const x = xs[k] - mx, y = ys[k] - my;
    xx += x * x; xy += x * y; yy += y * y;
  }
  xx /= n; xy /= n; yy /= n;
  const disc = Math.sqrt(Math.max(0, (xx - yy) * (xx - yy) / 4 + xy * xy));
  const lambdaMax = (xx + yy) / 2 + disc, lambdaMin = (xx + yy) / 2 - disc;
  const fullWidthKm = Math.sqrt(Math.max(0, 12 * lambdaMin));
  const lengthKm = Math.sqrt(Math.max(0, 12 * lambdaMax));
  records.push({
    cells: n, centroidLatDeg: lat0, peakM: zMax, meanElevationM: zSum / n,
    fullWidthKm, halfWidthKm: fullWidthKm / 2, lengthKm, aspect: lengthKm / Math.max(1e-9, fullWidthKm),
  });
}

// Fit accepted elongated mountain belts.  Width is the 2-sigma-equivalent
// full strip width of the principal cross-section; halfWidthKm is the
// ridge-to-base half-width used by the procedural cross-profile.
const accepted = records.filter(r => r.halfWidthKm > 10 && r.fullWidthKm < 1500 &&
  r.aspect > 1.5 && r.peakM > 1200);
if (accepted.length < 10) throw new Error('too few accepted ETOPO belts: ' + accepted.length);
const logFit = (() => {
  const x = accepted.map(r => Math.log(r.peakM)), y = accepted.map(r => Math.log(r.halfWidthKm));
  const mx = x.reduce((a, b) => a + b, 0) / x.length, my = y.reduce((a, b) => a + b, 0) / y.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < x.length; i++) { sxx += (x[i] - mx) ** 2; sxy += (x[i] - mx) * (y[i] - my); syy += (y[i] - my) ** 2; }
  const b = sxy / sxx, a = my - b * mx, r = sxy / Math.sqrt(sxx * syy);
  return { aHalfWidthLog: a, bPeakLogSlope: b, correlation: r };
})();
const peaks = accepted.map(r => r.peakM).sort((a, b) => a - b);
const widths = accepted.map(r => r.halfWidthKm).sort((a, b) => a - b);
const fullWidths = accepted.map(r => r.fullWidthKm).sort((a, b) => a - b);
const slopesMKm = [];
for (let i = 0; i < N; i++) if (mask[i]) slopesMKm.push(slope[i] * 1000);
slopesMKm.sort((a, b) => a - b);
const defaultPeakM = Math.round(quantile(peaks, 0.5) / 10) * 10;
const predictedHalfWidthKm = Math.exp(logFit.aHalfWidthLog + logFit.bPeakLogSlope * Math.log(defaultPeakM));
const meanRidgeSlope = defaultPeakM / predictedHalfWidthKm; // m per km in the half-width profile
const slope75 = quantile(slopesMKm, 0.75);
// For h=peak*(1-n)^p the steepest ridge slope is peak*p/halfWidth.
// Match that diagnosed slope to the upper-quartile ETOPO slope.
const profileExponent = Math.max(0.35, Math.min(3, slope75 / meanRidgeSlope));
const plateauFraction = plateauCells / Math.max(1, mountainCells);

const output = {
  schema: 'geo-climate-mountain-belt-fit-v1',
  generatedBy: 'tools/calibrate_mountains.cjs',
  source: {
    path: 'data/earth_mountains/etopo2022_30s_subset.csv',
    cells: N, grid: { width: W, height: H, latitudeSpacingDeg: dLat, longitudeSpacingDeg: dLon },
    elevationRangeM: [zMin, zMaxGlobal],
  },
  method: {
    mountainMask: { baseElevationM: BASE_M, polarExclusionAbsLatDeg: POLAR_LIMIT_DEG },
    components: '8-connected cells above base elevation, periodic longitude, minimum 6 cells',
    acceptance: 'halfWidthKm > 10, fullWidthKm < 1500, aspectRatio > 1.5, peakM > 1200',
    width: 'half of sqrt(12*lambda_min) from PCA of component cell coordinates (ridge-to-base half-width)',
    heightWidthFit: 'ordinary least squares on log(halfWidthKm) vs log(peakM)',
    profileExponent: 'ETOPO slope p75 (m/km) divided by fitted peak/halfWidth (m/km)',
    slope: 'central spherical finite differences of the ETOPO grid on the accepted mountain mask',
    earthUse: 'Calibration parameters only. Procedural worlds use their own generated elevation and belt ridges.',
  },
  counts: { allComponents: records.length, acceptedBelts: accepted.length, mountainCells, plateauCells },
  elevation: {
    peakMQuantiles: { p25: round(quantile(peaks, 0.25), 2), p50: round(quantile(peaks, 0.5), 2), p75: round(quantile(peaks, 0.75), 2), p90: round(quantile(peaks, 0.9), 2) },
    slopeMMPerKmQuantiles: { p25: round(quantile(slopesMKm, 0.25), 2), p50: round(quantile(slopesMKm, 0.5), 2), p75: round(quantile(slopesMKm, 0.75), 2), p90: round(quantile(slopesMKm, 0.9), 2) },
  },
  width: {
    fullWidthKmQuantiles: { p25: round(quantile(fullWidths, 0.25), 2), p50: round(quantile(fullWidths, 0.5), 2), p75: round(quantile(fullWidths, 0.75), 2), p90: round(quantile(fullWidths, 0.9), 2) },
    halfWidthKmQuantiles: { p25: round(quantile(widths, 0.25), 2), p50: round(quantile(widths, 0.5), 2), p75: round(quantile(widths, 0.75), 2), p90: round(quantile(widths, 0.9), 2) },
  },
  fit: {
    model: 'halfWidthKm = exp(a + b * ln(peakHeightM))',
    aHalfWidthLog: round(logFit.aHalfWidthLog, 8),
    bPeakLogSlope: round(logFit.bPeakLogSlope, 8),
    correlation: round(logFit.correlation, 6),
  },
  defaults: {
    peakHeightM: defaultPeakM,
    widthKm: round(predictedHalfWidthKm, 2),
    profileExponent: round(profileExponent, 4),
    plateauFraction: round(Math.max(0, Math.min(0.5, plateauFraction)), 4),
  },
};
fs.writeFileSync(target, JSON.stringify(output, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ ok: true, target: path.relative(root, target), counts: output.counts, fit: output.fit, defaults: output.defaults, slope: output.elevation.slopeMMPerKmQuantiles }, null, 2));
