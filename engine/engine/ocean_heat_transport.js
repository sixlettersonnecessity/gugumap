// -*- coding: utf-8 -*-
// Generic, world-state-driven ocean heat transport convergence.
// Earth observations are used only to calibrate D_eff (if available); the
// returned Qflux is recomputed from the current SST field for any world.
'use strict';
const R = 6371000;
function genericQfluxField(world, sstState, latDeg, Hmixed, D_eff = 8000) {
  const H = world.H, W = world.W, N = world.N;
  const dphi = Math.PI / H, rho = 1025, cp = 3990, k = rho * cp * Hmixed * D_eff;
  const q = new Float32Array(N), fy = new Float32Array(N);
  // Northward diffusive heat flux at every cell center; zero across land faces.
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; if (!world.ocean[i]) continue;
    const yn = Math.max(0, y - 1), ys = Math.min(H - 1, y + 1), phi = latDeg[y] * Math.PI / 180;
    const north = world.ocean[yn * W + x] ? -k * (sstState[yn * W + x] - sstState[i]) / (R * dphi) : 0;
    const south = world.ocean[ys * W + x] ? -k * (sstState[i] - sstState[ys * W + x]) / (R * dphi) : 0;
    fy[i] = 0.5 * (north + south);
    const div = (north - south) / (R * dphi); // outward flux divergence
    q[i] = -div;
    if (!Number.isFinite(q[i])) q[i] = 0;
    q[i] = Math.max(-150, Math.min(150, q[i]));
  }
  let sw = 0, swq = 0;
  for (let y = 0; y < H; y++) { const w = Math.max(0.05, Math.cos(latDeg[y] * Math.PI / 180)); for (let x = 0; x < W; x++) { const i = y * W + x; if (world.ocean[i]) { sw += w; swq += w * q[i]; } } }
  const off = sw > 0 ? swq / sw : 0;
  for (let i = 0; i < N; i++) if (world.ocean[i]) q[i] -= off;
  return q;
}
module.exports = { genericQfluxField, genericQfluxLat: genericQfluxField };
