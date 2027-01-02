// -*- coding: utf-8 -*-
// SoA/active-list simplified Betts-Miller kernel, 8-level column (current default).
// Guided by jax-gcm (Apache-2.0) and SpeedyWeather.jl SBM references.
'use strict';
const { qsat, moistDtdlnp } = require('./betts_miller.js');
const PH = [20000, 32500, 47500, 62500, 75000, 84000, 91000, 97000, 101325];
const P = [26250, 40000, 55000, 68750, 79500, 87500, 94000, 99162.5];
const DP = P.map((_, k) => PH[k + 1] - PH[k]);
const L = P.length, TOP = L - 1;
const G = 9.80665, CP = 1004.0, LV = 2.5e6;
const SIGMA_PH = PH.map(v => v / PH[L]);

/** Sigma-scaled 8-level pressure grid: its bottom half-level equals p_surface. */
function columnPressureProfile(surfacePressurePa = 101325) {
  const ps = Math.max(1000, Number.isFinite(surfacePressurePa) ? surfacePressurePa : 101325);
  const ph = new Array(L), p = new Array(L), dp = new Array(L);
  for (let k = 0; k < L; k++) {
    ph[k] = SIGMA_PH[k] * ps;
  }
  // ph[k] is the lower boundary of layer k. Midpoint p[k]=0.5*(ph[k]+ph[k+1]);
  // at the reference pressure this reproduces PLEV/PHLEV/DPLEV exactly.
  for (let k = 0; k < L; k++) p[k] = 0.5 * (ph[k] + (k + 1 < L ? ph[k + 1] : ps));
  for (let k = 0; k < L; k++) dp[k] = (k + 1 < L ? ph[k + 1] : ps) - ph[k];
  return { p, ph, dp, surfacePressurePa: ps };
}

/** Per-column SoA pressure state consumed by sbmGridStep. */
function makePressureState(N, surfacePressurePa) {
  const p = Array.from({ length: L }, () => new Float32Array(N));
  const ph = Array.from({ length: L }, () => new Float32Array(N));
  const dp = Array.from({ length: L }, () => new Float32Array(N));
  for (let i = 0; i < N; i++) {
    const profile = columnPressureProfile(surfacePressurePa ? surfacePressurePa[i] : 101325);
    for (let k = 0; k < L; k++) { p[k][i] = profile.p[k]; ph[k][i] = profile.ph[k]; dp[k][i] = profile.dp[k]; }
  }
  return { p, ph, dp, surfacePressurePa };
}

function makeColumn8(surfaceC, pwMM, surfacePressurePa = 101325) {
  const profile = columnPressureProfile(surfacePressurePa);
  const P8 = profile.p, DP8 = profile.dp, ps = profile.surfacePressurePa;
  const Ts = surfaceC + 273.15, T = new Array(L), q = new Array(L), rh = new Array(L);
  let sum = 0;
  for (let k = 0; k < L; k++) {
    T[k] = Math.max(180, Ts * Math.pow(P8[k] / ps, 287.05 / 1004.0));
    rh[k] = 0.30 + 0.50 * k / (L - 1);
    q[k] = rh[k] * qsat(T[k], P8[k]);
    sum += q[k] * DP8[k] / G;
  }
  const sc = sum > 1e-9 ? Math.max(0, pwMM) / sum : 1;
  for (let k = 0; k < L; k++) q[k] *= sc;
  return { T, q, p: P8, ph: profile.ph.slice(), dp: DP8.slice(), surfacePressurePa: ps };
}

function qsatColumn8(surfaceC, surfacePressurePa = 101325) {
  const profile = columnPressureProfile(surfacePressurePa);
  const P8 = profile.p, DP8 = profile.dp, ps = profile.surfacePressurePa;
  const Ts = surfaceC + 273.15;
  let sum = 0;
  for (let k = 0; k < L; k++) {
    const T = Math.max(180, Ts * Math.pow(P8[k] / ps, 287.05 / 1004.0));
    sum += qsat(T, P8[k]) * DP8[k] / G;
  }
  return sum; // column-integrated saturation specific humidity, kg/m2 = mm
}

function sbmGridStep(Tc, Qc, active, activeCount, dtSeconds, params, out, pressureState = null) {
  params = params || {};
  const rhbm = params.rhbm ?? 0.80;
  const tau = Math.max(60, params.tauBmSeconds ?? 7200);
  const frac = Math.min(1, dtSeconds / tau);
  const tfloor = params.tFloorK ?? 173.16;
  const precip = out.precip, cape = out.cape, cloudOut = out.cloud;
  const T = new Array(L), q = new Array(L), tp = new Array(L), tdel = new Array(L), qdel = new Array(L), cloud = new Array(L);
  const pL = new Array(L), phL = new Array(L), dpL = new Array(L);
  for (let pos = 0; pos < activeCount; pos++) {
    const i = active[pos];
    for (let k = 0; k < L; k++) {
      T[k] = Tc[k][i]; q[k] = Qc[k][i]; cloud[k] = false; tdel[k] = 0; qdel[k] = 0;
      pL[k] = pressureState ? pressureState.p[k][i] : P[k];
      phL[k] = pressureState ? pressureState.ph[k][i] : PH[k];
      dpL[k] = pressureState ? pressureState.dp[k][i] : DP[k];
    }
    const pTop = pL[TOP], pBot = pressureState ? pressureState.surfacePressurePa[i] : 101325;
    const t_s = T[TOP] + (params.buoyancyKick ?? 0);
    const qparcel = q[TOP], theta0 = t_s * Math.pow(pBot / pTop, 287.05 / 1004.0);
    let prevT = t_s, prevQ = qparcel, prevP = pTop, saturated = qparcel >= qsat(t_s, pTop);
    let hasCape = false, stopped = false, klzb = L, capeSum = 0;
    for (let k = TOP; k >= 0; k--) {
      const pk = pL[k], tDry = theta0 * Math.pow(pk / pBot, 287.05 / 1004.0);
      let tK, qK;
      if (saturated) {
        tK = Math.max(prevT + moistDtdlnp(prevT, prevQ) * Math.log(Math.max(pk, 1) / Math.max(prevP, 1)), tfloor);
        qK = Math.min(qsat(tK, pk), qparcel);
      } else if (qparcel < qsat(tDry, pk)) {
        tK = tDry; qK = qparcel;
      } else {
        // Find LCL inside the layer once, then moist-adiabatic ascent above it.
        let lo = Math.log(pk), hi = Math.log(prevP);
        for (let it = 0; it < 18; it++) {
          const mid = 0.5 * (lo + hi), pm = Math.exp(mid);
          const tm = theta0 * Math.pow(pm / 100000, 287.05 / 1004.0);
          if (qsat(tm, pm) > qparcel) lo = mid; else hi = mid;
        }
        const pL = Math.exp(0.5 * (lo + hi)), tL = theta0 * Math.pow(pL / 100000, 287.05 / 1004.0);
        tK = Math.max(tL + moistDtdlnp(tL, qparcel) * Math.log(pk / pL), tfloor);
        qK = Math.min(qsat(tK, pk), qparcel); saturated = true;
      }
      const buoyant = tK * (1 + 0.608 * qK) > T[k] * (1 + 0.608 * q[k]);
      const dlnp = Math.log(Math.max(k + 1 < L ? phL[k + 1] : pBot, 1) / Math.max(phL[k], 1));
      const contrib = 287.05 * (tK - T[k]) * dlnp;
      if (saturated && buoyant && !stopped) { hasCape = true; capeSum += Math.max(0, contrib); klzb = k; }
      if (hasCape && !buoyant) stopped = true;
      tp[k] = tK; prevT = tK; prevQ = qK; prevP = pk;
    }
    if (!hasCape) { precip[i] = 0; cape[i] = 0; if (cloudOut) cloudOut[i] = 0; continue; }
    for (let k = klzb; k < L; k++) cloud[k] = true;
    if (cloudOut) { let nc = 0; for (let k = 0; k < L; k++) if (cloud[k]) nc++; cloudOut[i] = nc / L; }
    let prec = 0, precT = 0;
    for (let k = 0; k < L; k++) if (cloud[k]) {
      const tref = tp[k], qref = rhbm * qsat(T[k], pL[k]); // do_envsat=true flavour
      tdel[k] = -(T[k] - tref) * frac;
      qdel[k] = -(q[k] - qref) * frac;
      prec += -qdel[k] * dpL[k] / G;
      precT += CP / LV * tdel[k] * dpL[k] / G;
    }
    if (prec > 0 && precT > 0) {
      if (prec > precT) { const s = precT / prec; prec *= s; for (let k = 0; k < L; k++) qdel[k] *= s; }
      else { const s = prec / precT; for (let k = 0; k < L; k++) tdel[k] *= s; }
      // Do not remove more moisture than the layer actually holds; recompute
      // precipitation from the actually applied qdel so the budget is exact.
      for (let k = 0; k < L; k++) if (q[k] + qdel[k] < 0) qdel[k] = -q[k];
      prec = 0; for (let k = 0; k < L; k++) prec += -qdel[k] * dpL[k] / G;
      for (let k = 0; k < L; k++) { Tc[k][i] = Math.max(180, T[k] + tdel[k]); Qc[k][i] = Math.max(0, q[k] + qdel[k]); }
      precip[i] = Math.max(0, prec); cape[i] = capeSum; continue;
    }
    if (prec <= 0 && precT > 0) {
      const lp = new Array(L), cs = new Array(L);
      for (let k = 0; k < L; k++) lp[k] = cloud[k] ? -qdel[k] * dpL[k] / G : 0;
      let acc = 0; for (let k = TOP; k >= 0; k--) { acc += lp[k]; cs[k] = acc; }
      let j = L; for (let k = 0; k < L; k++) if (cloud[k] && cs[k] >= 0) j = Math.min(j, k);
      if (j < L) {
        const b = j - 1; let below = 0; for (let k = j; k < L; k++) if (cloud[k]) below += lp[k];
        const lpb = b >= 0 && cloud[b] ? lp[b] : 0, sc = Math.abs(lpb) > 1e-12 ? -below / lpb : 0;
        for (let k = 0; k < L; k++) { const s = (k >= j && cloud[k]) ? 1 : (k === b && cloud[k] ? sc : 0); tdel[k] *= s; qdel[k] *= s; }
        let kd = 0, net = 0;
        for (let k = 0; k < L; k++) if ((k >= j && cloud[k]) || (k === b && cloud[k] && sc)) { kd += dpL[k]; net += tdel[k] * dpL[k]; }
        const dk = kd > 0 ? -net / kd : 0;
        for (let k = 0; k < L; k++) if (q[k] + qdel[k] < 0) qdel[k] = -q[k];
        let netQ = 0; for (let k = 0; k < L; k++) netQ += -qdel[k] * dpL[k] / G;
        if (netQ < 0) { for (let k = 0; k < L; k++) { qdel[k] = 0; tdel[k] = 0; } netQ = 0; }
        for (let k = 0; k < L; k++) {
          const keep = (k >= j && cloud[k]) || (k === b && cloud[k] && sc);
          Tc[k][i] = Math.max(180, T[k] + (keep ? tdel[k] + dk : 0));
          Qc[k][i] = Math.max(0, q[k] + qdel[k]);
        }
        precip[i] = netQ; cape[i] = capeSum; continue;
      }
    }
    precip[i] = 0; cape[i] = capeSum;
  }
  return out;
}
module.exports = {
  sbmGridStep, makeColumn8, qsatColumn8, columnPressureProfile, makePressureState,
  PLEV: P, PHLEV: PH, DPLEV: DP, NLEV: L,
};
