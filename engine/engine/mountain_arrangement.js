// -*- coding: utf-8 -*-
// Deterministic procedural mountain belts. Earth real terrain is only used to
// calibrate belt width/height/slope statistics; other worlds use this module.
'use strict';
const DEFAULT_CALIBRATION = require('../data/earth_mountains/earth_mountain_belt_fit.json');
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
function calibratedWidthKm(peakHeightM, calibration = DEFAULT_CALIBRATION) {
  const f = calibration.fit;
  return Math.exp(f.aHalfWidthLog + f.bPeakLogSlope * Math.log(Math.max(1, peakHeightM)));
}
function resolveBelt(belt, calibration = DEFAULT_CALIBRATION) {
  const peakHeightM = Number.isFinite(belt.peakHeightM) ? Math.max(100, belt.peakHeightM) : calibration.defaults.peakHeightM;
  const widthKm = Number.isFinite(belt.widthKm) ? Math.max(1, belt.widthKm) : calibratedWidthKm(peakHeightM, calibration);
  return {
    peakHeightM, widthKm,
    plateauFraction: clamp(Number.isFinite(belt.plateauFraction) ? belt.plateauFraction : calibration.defaults.plateauFraction, 0, 0.95),
    profileExponent: clamp(Number.isFinite(belt.profileExponent) ? belt.profileExponent : calibration.defaults.profileExponent, 0.2, 4),
    taperPower: Math.max(0.05, Number.isFinite(belt.taperPower) ? belt.taperPower : 0.55),
  };
}
function hash2(x, y, seed = 1) { let h = (x * 374761393 + y * 668265263 + seed * 1442695041) >>> 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295; }
function noise(x, y, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed), c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}
/**
 * Add mountain belts to an elevation field. belts: [{ridgeLine:[[lon,lat],...],
 * widthKm, peakHeightM, plateauFraction, seed}]. Pure deterministic (no RNG).
 * If width/peak/plateau/profile exponent are omitted, the ETOPO-calibrated
 * defaults (data/earth_mountains/earth_mountain_belt_fit.json) are used.
 * Every supplied belt keeps its own ridge line and world elevation; Earth's
 * elevation field is never embedded here.
 */
function applyMountainBelts(elev, W, H, belts, options = {}) {
  const calibration = options.calibration || DEFAULT_CALIBRATION;
  for (const b of (belts || [])) {
    const pts = b.ridgeLine || []; if (pts.length < 2) continue;
    const resolved = resolveBelt(b, calibration);
    const width = resolved.widthKm, peak = resolved.peakHeightM, seed = b.seed || 1;
    const plat = resolved.plateauFraction;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const lon = -180 + (x + 0.5) * 360 / W, lat = 90 - (y + 0.5) * 180 / H;
      let best = 1e30, along = 0, total = 0;
      for (let k = 0; k < pts.length - 1; k++) {
        const [lon0, lat0] = pts[k], [lon1, lat1] = pts[k + 1];
        const mx = (lon0 + lon1) / 2, my = (lat0 + lat1) / 2, dx = (lon1 - lon0) * Math.cos(my * Math.PI / 180) * 111.32, dy = (lat1 - lat0) * 110.57;
        const L2 = dx * dx + dy * dy; if (L2 < 1e-6) continue;
        const px = (lon - lon0) * Math.cos(my * Math.PI / 180) * 111.32, py = (lat - lat0) * 110.57;
        let t = Math.max(0, Math.min(1, (px * dx + py * dy) / L2));
        const dist = Math.hypot(px - t * dx, py - t * dy);
        if (dist < best) { best = dist; along = (k + t) / (pts.length - 1); }
        total += L2;
      }
      const s = along; const taper = Math.pow(Math.sin(Math.PI * Math.max(0, Math.min(1, s))), resolved.taperPower);
      const n = best / width;
      const cross = n <= plat ? 1 : Math.max(0, 1 - (n - plat) / (1 - plat));
      const ragged = 0.65 + 0.35 * noise(lon / 4 + seed, lat / 4, seed) + 0.15 * noise(lon / 1.3, lat / 1.3, seed + 7);
      // The cross-profile exponent is fitted from the ETOPO slope quantile;
      // a wider belt then has lower mean slope at the calibrated peak height.
      const add = peak * taper * Math.pow(cross, resolved.profileExponent) * Math.max(0, ragged);
      if (add > 0) elev[y * W + x] += add;
    }
  }
  return elev;
}
function describeBelts(belts, calibration = DEFAULT_CALIBRATION) {
  return (belts || []).map(b => {
    const r = resolveBelt(b, calibration);
    return { k: b.ridgeLine ? b.ridgeLine.length : 0, ...r };
  });
}
module.exports = { applyMountainBelts, describeBelts, noise, calibratedWidthKm, resolveBelt, DEFAULT_CALIBRATION };
