// -*- coding: utf-8 -*-
// Simplified Betts-Miller column closure, JS port/reimplementation guided by
// jax-gcm (Apache-2.0) jcm/physics/convection/betts_miller/betts_miller.py
// (itself a JAX port of Isca betts_miller.f90, GPLv3 reference only; no Isca code copied).
// A 3-level column is enough for the monthly 2-D model's vertical skeleton.
'use strict';
const RD = 287.05, CP = 1004.0, RV = 461.5, G = 9.80665, LV = 2.5e6, AKAP = RD / CP, P0 = 100000;
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function esPa(TC) { // Tetens over liquid water, hPa -> Pa
  const t = Math.min(60, Math.max(-60, TC));
  return 611.2 * Math.exp(17.67 * t / (t + 243.5));
}
function qsat(TK, p) { // specific humidity kg/kg
  const es = esPa(TK - 273.15), e = Math.min(es, 0.95 * p);
  const eps = RD / RV;
  return eps * e / Math.max(1, p - e);
}
function moistDtdlnp(T, q) {
  const a = AKAP * T + LV / CP * q;
  const b = LV * LV * q / (CP * RV * T * T);
  return a / (1 + b);
}
// Build a synthetic 3-level T/q column from monthly surface temperature (C) and
// column precipitable water (mm). Pressure levels top->surface [Pa].
function makeColumn(surfaceC, pwMM, pressure = [30000, 60000, 100000]) {
  const phalf = [20000, 45000, 80000, 101325];
  const T = new Array(3), q = new Array(3);
  const Ts = surfaceC + 273.15;
  for (let k = 0; k < 3; k++) T[k] = Math.max(180, Ts * Math.pow(pressure[k] / P0, AKAP));
  // initial RH-like q profile scaled to match PW
  const rh = [0.30, 0.55, 0.80];
  let sum = 0; const dp = [];
  for (let k = 0; k < 3; k++) { dp[k] = phalf[k + 1] - phalf[k]; q[k] = rh[k] * qsat(T[k], pressure[k]); sum += q[k] * dp[k] / G; }
  const target = Math.max(0, pwMM); const scale = sum > 1e-9 ? target / sum : 1; // PW mm = kg/m2
  for (let k = 0; k < 3; k++) q[k] *= scale;
  return { T, q, p: pressure.slice(), ph: phalf, dp };
}
// Column closure. Returns tendencies and convective precipitation (mm) over dtSeconds.
function bettsMillerColumn(col, dtSeconds, params = {}, out = null) {
  const { T, q, p, ph, dp } = col;
  const rhbm = params.rhbm ?? 0.80, tau = Math.max(60, params.tauBmSeconds ?? 7200);
  const kick = params.buoyancyKick ?? 0;
  const t_floor = params.tFloorK ?? 173.16;
  const t_s = T[2] + kick, qparcel = q[2], theta0 = t_s * Math.pow(P0 / p[2], AKAP);
  const tp = out ? out.tp : new Array(3);
  const cloud = out ? out.cloud : [false, false, false];
  if (out) { cloud[0] = cloud[1] = cloud[2] = false; }
  let prevT = t_s, prevQ = qparcel, prevP = p[2], saturated = false, hasCape = false, stopped = false, klzb = 3, cape = 0;
  for (let k = 2; k >= 0; k--) {
    const pk = p[k];
    const tDry = theta0 * Math.pow(pk / P0, AKAP);
    const qDry = qsat(tDry, pk);
    if (!saturated && qparcel >= qDry) saturated = true;
    const tMoist = Math.max(prevT + moistDtdlnp(prevT, prevQ) * Math.log(Math.max(pk, 1) / Math.max(prevP, 1)), t_floor); // (fixed sign: p decreases upward)
    const tK = saturated ? tMoist : tDry;
    const qMoist = qsat(tMoist, pk);
    const qK = saturated ? Math.min(qMoist, qparcel) : qparcel;
    const buoyant = tK > T[k];
    const dlnp = Math.log(Math.max(ph[k + 1], 1) / Math.max(ph[k], 1));
    const contrib = RD * (tK - T[k]) * dlnp;
    const active = saturated && buoyant && !stopped;
    if (active) { hasCape = true; cape += Math.max(0, contrib); klzb = k; }
    if (hasCape && !buoyant) stopped = true;
    tp[k] = tK; prevT = tK; prevQ = qK; prevP = pk;
  }
  if (!hasCape) {
    if (out) { out.tdel.fill(0); out.qdel.fill(0); out.precip = 0; out.cape = 0; out.cloud = cloud; return out; }
    return { precip: 0, tdel: [0, 0, 0], qdel: [0, 0, 0], cape: 0, cloud };
  }
  for (let k = klzb; k < 3; k++) cloud[k] = true;
  const tdel = out ? out.tdel : [0, 0, 0], qdel = out ? out.qdel : [0, 0, 0];
  if (out) { tdel.fill(0); qdel.fill(0); }
  let precip = 0, precipT = 0;
  const frac = Math.min(1, dtSeconds / tau); // relax toward reference
  for (let k = 0; k < 3; k++) {
    if (!cloud[k]) continue;
    // do_envsat=true flavour: reference RH is defined against environmental T.
    const tref = tp[k], qref = rhbm * qsat(T[k], p[k]);
    tdel[k] = -(T[k] - tref) * frac;
    qdel[k] = -(q[k] - qref) * frac;
    precip += -qdel[k] * dp[k] / G;             // kg/m2 = mm
    precipT += CP / LV * tdel[k] * dp[k] / G;   // energy-consistent equivalent
  }
  // Energy-consistency correction: do not precipitate more than latent-heat
  // temperature change supports; if it does, shorten the q relaxation.
  if (precip > 0 && precipT > 0) {
    if (precip > precipT) { const s = precipT / precip; precip *= s; for (let k = 0; k < 3; k++) qdel[k] *= s; }
    else { const s = precip / precipT; for (let k = 0; k < 3; k++) tdel[k] *= s; }
  } else if (precip <= 0 && precipT > 0) {
    // ShallowScheme.SHALLOWER (jax-gcm default): trim top moistening cloud
    // layers until the surface-ward suffix has non-negative precip, then
    // zero the net heating while conserving enthalpy.
    const lp = [0, 0, 0];
    for (let k = 0; k < 3; k++) lp[k] = cloud[k] ? -qdel[k] * dp[k] / G : 0;
    const cumsurf = [lp[2], lp[1] + lp[2], lp[0] + lp[1] + lp[2]];
    let j = 3;
    for (let k = 0; k < 3; k++) if (cloud[k] && cumsurf[k] >= 0) { j = Math.min(j, k); }
    if (j < 3) {
      const boundary = j - 1;
      let below = 0;
      for (let k = j; k < 3; k++) if (cloud[k]) below += lp[k];
      const lp_b = boundary >= 0 && boundary < 3 && cloud[boundary] ? lp[boundary] : 0;
      const frac = Math.abs(lp_b) > 1e-12 ? -below / lp_b : 0;
      const scale = [0, 0, 0];
      for (let k = 0; k < 3; k++) scale[k] = (k >= j && cloud[k]) ? 1 : (k === boundary && cloud[k] ? frac : 0);
      for (let k = 0; k < 3; k++) { tdel[k] *= scale[k]; qdel[k] *= scale[k]; }
      let keepDp = 0, net = 0;
      for (let k = 0; k < 3; k++) if (scale[k] > 0) { keepDp += dp[k]; net += tdel[k] * dp[k]; }
      const deltak = keepDp > 0 ? -net / keepDp : 0;
      for (let k = 0; k < 3; k++) tdel[k] = scale[k] > 0 ? tdel[k] + deltak : 0;
      precip = 0;
    } else {
      precip = 0;
      for (let k = 0; k < 3; k++) { tdel[k] = 0; qdel[k] = 0; }
    }
  } else {
    // deep_ok false (precip_t <= 0): zero tendencies and precipitation
    precip = 0;
    for (let k = 0; k < 3; k++) { tdel[k] = 0; qdel[k] = 0; }
  }
  if (out) { out.precip = Math.max(0, precip); out.cape = cape; out.cloud = cloud; return out; }
  return { precip: Math.max(0, precip), tdel, qdel, cape, cloud };
}
module.exports = { esPa, qsat, moistDtdlnp, makeColumn, bettsMillerColumn };
