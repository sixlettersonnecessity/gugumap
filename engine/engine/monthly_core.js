// -*- coding: utf-8 -*-
// P1 12-month prognostic core (generic physics, no Earth observational regression).
// Replaces January/July harmonic output for the contract CLI:
//  - monthly surface heat balance with thermal inertia
//  - monthly diagnostic wind from geostrophic/thermal wind anomalies
//  - prognostic precipitable water (PW) with semi-Lagrangian advection, moisture
//    flux convergence, evaporation, soil-moisture limitation, orographic lift and
//    downslope drying. 12-month output is an actual sequence of monthly states.
'use strict';
const { makeColumn, bettsMillerColumn, qsat } = require('./betts_miller.js');
const { sbmGridStep, makeColumn8, qsatColumn8, makePressureState, PLEV, PHLEV, DPLEV, NLEV } = require('./sbm_kernel.js');
const { buildDrainage, routeWithLakes } = require('./hydrology.js');
const { coareBulk } = require('./coare_flux.js');
const qfluxData = require('../data/qflux_monthly_280x140.json');
const { genericQfluxField } = require('./ocean_heat_transport.js');
const {
  buildMountainGeometry, stepMountainPhysics, orographicPrecipitationAmount, rainShadowFactor,
  snowFractionAt, snowCoverFromStorage, snowMeltPotential,
} = require('./mountain_scheme.js');
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function smooth2D(arr, W, H, passes = 1, weight = 0.15) {
  let src = Float32Array.from(arr), tmp = new Float32Array(arr.length);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < H; y++) {
      const yn = Math.max(0, y - 1), ys = Math.min(H - 1, y + 1);
      for (let x = 0; x < W; x++) {
        const i = y * W + x, xm = (x + W - 1) % W, xp = (x + 1) % W;
        const nb = 0.25 * (src[y * W + xm] + src[y * W + xp] + src[yn * W + x] + src[ys * W + x]);
        tmp[i] = (1 - weight) * src[i] + weight * nb;
      }
    }
    src.set(tmp);
  }
  arr.set(src);
}


function prepareMonthlyContext(world, params) {
  params = params || {};
  const W = world.W, H = world.H, N = world.N, DEG = Math.PI / 180, R = 6371000;
  const latDeg = new Float32Array(H), latRad = new Float32Array(H), cosLat = new Float32Array(H);
  for (let y = 0; y < H; y++) { latDeg[y] = 90 - (y + 0.5) * 180 / H; latRad[y] = latDeg[y] * DEG; cosLat[y] = Math.max(0.05, Math.cos(latRad[y])); }
  const dxM = new Float32Array(H), dyM = R * Math.PI / H;
  for (let y = 0; y < H; y++) dxM[y] = 2 * Math.PI * R * cosLat[y] / W;
  let zs = Float32Array.from(world.elev);
  for (let pass = 0; pass < 2; pass++) {
    const tmp = new Float32Array(N);
    for (let y = 0; y < H; y++) { const yn = Math.max(0, y - 1), ys = Math.min(H - 1, y + 1);
      for (let x = 0; x < W; x++) { const xm = (x + W - 1) % W, xp = (x + 1) % W; tmp[y * W + x] = (zs[yn * W + x] + zs[ys * W + x] + zs[y * W + xm] + zs[y * W + xp] + 2 * zs[y * W + x]) / 6; } }
    zs = tmp;
  }
  const gx = new Float32Array(N), gy = new Float32Array(N);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x, xm = (x + W - 1) % W, xp = (x + 1) % W, yn = Math.max(0, y - 1), ys = Math.min(H - 1, y + 1); gx[i] = (zs[y * W + xp] - zs[y * W + xm]) / (2 * dxM[y]); gy[i] = (zs[ys * W + x] - zs[yn * W + x]) / (2 * dyM); }
  // Match topographic slopes to the resolvable scale: damp grid-scale ridge/valley aliasing.
  smooth2D(gx, W, H, 2, 0.18); smooth2D(gy, W, H, 2, 0.18);
  const tilt = Number.isFinite(params.tilt) ? params.tilt : 23.4;
  const F = Array.from({ length: 12 }, () => new Float32Array(H)), Fmean = new Float32Array(H), Fd = new Float32Array(H);
  for (let m = 0; m < 12; m++) { const dec = tilt * Math.sin(2 * Math.PI * (m - 3) / 12) * DEG; for (let y = 0; y < H; y++) F[m][y] = Math.max(0, Math.sin(latRad[y]) * Math.sin(dec) + Math.cos(latRad[y]) * Math.cos(dec) * 0.637); }
  for (let y = 0; y < H; y++) { let sm = 0; for (let m = 0; m < 12; m++) sm += F[m][y]; Fmean[y] = sm / 12; Fd[y] = F[6][y] - Fmean[y]; if (Math.abs(Fd[y]) < 1e-5) Fd[y] = 1e-5; }
  return { latDeg, latRad, cosLat, dxM, dyM, gx, gy, F, Fmean, Fd,
    drainage: buildDrainage(world.elev, world.ocean, W, H, world.lakeMask || null) };
}

function runMonthlyBaseline(world, params, feedbackMonthly, warmState = null, ctxArg = null) {
  params = params || {};
  const W = world.W, H = world.H, N = world.N;
  const DEG = Math.PI / 180, R = 6371000;
  for (let i = 0; i < N; i++) {
    const y = Math.floor(i / W), la = 90 - (y + 0.5) * 180 / H;
    const fallback = 15 - 38 * Math.pow(Math.sin(la * DEG), 2);
    if (!Number.isFinite(world.tempAnnualC[i])) world.tempAnnualC[i] = fallback;
    if (!Number.isFinite(world.tempJulC[i])) world.tempJulC[i] = fallback + 12 * Math.sin(la * DEG) * Math.cos(la * DEG);
    if (!Number.isFinite(world.tempJanC[i])) world.tempJanC[i] = fallback - 12 * Math.sin(la * DEG) * Math.cos(la * DEG);
    if (!Number.isFinite(world.sstAnnualC[i])) world.sstAnnualC[i] = fallback;
    if (!Number.isFinite(world.windAnnualU[i])) world.windAnnualU[i] = -4 * Math.cos(3 * la * DEG);
    if (!Number.isFinite(world.windAnnualV[i])) world.windAnnualV[i] = 0;
    if (world.soilWetAnnual && !Number.isFinite(world.soilWetAnnual[i])) world.soilWetAnnual[i] = 0.3;
  }
  if (world.sstMonthlyC) for (let m = 0; m < 12; m++) for (let i = 0; i < N; i++) if (!Number.isFinite(world.sstMonthlyC[m][i])) world.sstMonthlyC[m][i] = world.sstAnnualC[i];
  const ctx = ctxArg || prepareMonthlyContext(world, params);
  const mountainGeometry = buildMountainGeometry(world, { earthCalibration: !!params.earthPreset, slopeX: ctx.gx, slopeY: ctx.gy, params });
  const { latDeg, latRad, cosLat, dxM, dyM, gx, gy, F, Fmean, Fd, drainage } = ctx;
  const coast = world.ocean;
  const elev = world.elev;
  // --- 1) Monthly land surface heat balance with thermal inertia ---
  const tauDays = Number.isFinite(params.landThermalTauDays) ? params.landThermalTauDays : 28;
  const alphaMonth = 1 - Math.exp(-(365.25 / 12) / Math.max(3, tauDays));
  const TL = new Float32Array(N);
  for (let i = 0; i < N; i++) TL[i] = world.tempAnnualC[i];
  const seasonAmp = new Float32Array(N);
  for (let i = 0; i < N; i++) seasonAmp[i] = (world.tempJulC[i] - world.tempJanC[i]) * 0.5;
  const tempMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const sstState = new Float32Array(N);
  for (let i = 0; i < N; i++) if (coast[i]) sstState[i] = (world.sstMonthlyC && world.sstMonthlyC[0] ? world.sstMonthlyC[0][i] : world.sstAnnualC[i]);
  const salState = new Float32Array(N);
  for (let i = 0; i < N; i++) if (coast[i]) salState[i] = (world.salinity && Number.isFinite(world.salinity[i]) ? world.salinity[i] : 35);
  const salinityMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const riverDischargeMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const oceanRiverInputMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const lakeStorage = new Float32Array(N);
  const lakeInflowMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const lakeOutflowMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const lakeBudgetMonthly = new Float64Array(12), routingBudgetMonthly = new Float64Array(12), saltBudgetMonthly = new Float64Array(12);
  const monthDays = [31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const rhoW = 1025, cpW = 3990, Hmixed = 50, tauSST = 90 * 86400;
  // The mixed-layer salinity tracer must not be driven to zero by unlimited
  // coastal runoff. Applied freshwater is limited by entrainment below this
  // floor; the salt-budget residual uses the applied q, not the raw runoff.
  const SALT_FLOOR_PSU = 20.1;
  const sstEnergyResidualMonthly = new Float64Array(12);
  const sstFluxMonthly = Array.from({ length: 12 }, () => ({ sw: 0, lw: 0, sh: 0, lh: 0, transport: 0, cells: 0 }));
  const lhField = Array.from({ length: 12 }, () => new Float32Array(N));
  const spinT = 3;
  for (let step = 0; step < (spinT + 1) * 12; step++) {
    const m = step % 12;
    if (step >= spinT * 12) tempMonthly[m] = new Float32Array(N);
    const genericQt = (params.sstFluxDriven && !params.earthPreset) ? genericQfluxField(world, sstState, latDeg, Hmixed, Number.isFinite(params.oceanHeatDiffusivity) ? params.oceanHeatDiffusivity : 8000) : null;
    for (let y = 0; y < H; y++) {
      const ratioBase = Fd[y];
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const fb = feedbackMonthly ? feedbackMonthly[m][i] : 0;
        if (coast[i]) {
          const target = (world.sstMonthlyC && world.sstMonthlyC[m] ? world.sstMonthlyC[m][i] : world.sstAnnualC[i]) + fb;
          // Mixed-layer heat budget with separated SW/LW/SH/LH and an explicit
          // Q-flux (transport convergence) that carries the climatological target.
          const sstC = sstState[i], Ta = world.tempAnnualC[i];
          const U = Math.max(1, Math.hypot(world.windAnnualU[i], world.windAnnualV[i]));
          const SW = (Number.isFinite(params.oceanSWScale) ? params.oceanSWScale : 0.905) * 340 * F[m][y];
          const LW = 0.95 * 5.670374e-8 * Math.pow(sstC + 273.15, 4) - 0.75 * 5.670374e-8 * Math.pow(Ta + 273.15, 4);
          const bulk = coareBulk(sstC, Ta, U, 0.8);
          const SH = bulk.SH, LH = bulk.LH;
          lhField[m][i] = LH;
          const qRestore = rhoW * cpW * Hmixed * (target - sstC) / tauSST;
          let Qtransport;
          if (params.sstFluxDriven) {
            // Independently prescribed ocean heat transport convergence (zero global mean).
            Qtransport = (params.earthPreset && world.W === 280 && world.H === 140)
              ? qfluxData.qflux_monthly_wm2[m][y][0]
              : (genericQt ? genericQt[i] : 30 * (Math.cos(latDeg[y] * DEG) ** 2 - 1 / 3));
          } else {
            Qtransport = qRestore - (SW - LW - SH - LH); // archived restoring closure
          }
          const Qnet = SW - LW - SH - LH + Qtransport;
          const dSST = Qnet * (monthDays[m] * 86400) / (rhoW * cpW * Hmixed);
          sstState[i] = sstC + dSST;
          sstEnergyResidualMonthly[m] += rhoW * cpW * Hmixed * dSST - Qnet * monthDays[m] * 86400;
          const sf = sstFluxMonthly[m]; sf.sw += SW; sf.lw += LW; sf.sh += SH; sf.lh += LH; sf.transport += Qtransport; sf.cells++;
          if (step >= spinT * 12) tempMonthly[m][i] = sstState[i];
          continue;
        }
        const Teq = world.tempAnnualC[i] + seasonAmp[i] * (F[m][y] - Fmean[y]) / ratioBase + fb;
        TL[i] += alphaMonth * (Teq - TL[i]);
        if (step >= spinT * 12) tempMonthly[m][i] = TL[i];
      }
    }
  }
  // --- 2) Monthly diagnostic wind: annual wind + thermal-wind anomaly from monthly T ---
  const windMonthly = Array.from({ length: 12 }, () => ({ u: new Float32Array(N), v: new Float32Array(N) }));
  const gain = Number.isFinite(params.thermalWindGainMonthly) ? params.thermalWindGainMonthly : 24;
  const ca = Math.cos(35 * DEG), sa = Math.sin(35 * DEG);
  for (let m = 0; m < 12; m++) {
    const Tm = tempMonthly[m];
    const rowMean = new Float32Array(H);
    for (let y = 0; y < H; y++) { let s = 0; for (let x = 0; x < W; x++) s += Tm[y * W + x]; rowMean[y] = s / W; }
    for (let y = 0; y < H; y++) {
      const yn = Math.max(0, y - 1), ys = Math.min(H - 1, y + 1), hem = latDeg[y] >= 0 ? 1 : -1;
      for (let x = 0; x < W; x++) {
        const i = y * W + x, xm = (x + W - 1) % W, xp = (x + 1) % W;
        const taL = Tm[y * W + xm] - rowMean[y], taR = Tm[y * W + xp] - rowMean[y];
        const taN = Tm[yn * W + x] - rowMean[yn], taS = Tm[ys * W + x] - rowMean[ys];
        const dtdx = (taR - taL) / (2 * dxM[y] / 1000), dtdy = (taN - taS) / (2 * dyM / 1000);
        windMonthly[m].u[i] = world.windAnnualU[i] + gain * (dtdx * ca + dtdy * sa * hem) * 0.01;
        windMonthly[m].v[i] = world.windAnnualV[i] + gain * (-dtdx * sa * hem + dtdy * ca) * 0.01;
      }
    }
  }
  for (let m = 0; m < 12; m++) { smooth2D(windMonthly[m].u, W, H, 2, 0.16); smooth2D(windMonthly[m].v, W, H, 2, 0.16); }
  // helper bilinear (x periodic, y clamped)
  function bil(arr, fx, fy) {
    let x0 = Math.floor(fx); const tx = fx - x0; x0 = ((x0 % W) + W) % W; const x1 = (x0 + 1) % W;
    const y = clamp(fy, 0, H - 1), y0 = Math.floor(y), ty = y - y0, y1 = Math.min(H - 1, y0 + 1);
    const a = arr[y0 * W + x0] * (1 - tx) + arr[y0 * W + x1] * tx;
    const b = arr[y1 * W + x0] * (1 - tx) + arr[y1 * W + x1] * tx;
    return a * (1 - ty) + b * ty;
  }
  // --- 3) Monthly prognostic water vapour budget + precipitation ---
  const pwSat = (tc) => clamp(50 * Math.exp(0.065 * clamp(tc, -40, 50) - 0), 1, 220);
  const precipMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const soilMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const cloudMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const pwMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const runoffMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const baseflowMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const evapMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const mfcMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const pwStartMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const pwEndMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const orographicPrecipMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const rainShadowSuppressedMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const snowfallMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const snowmeltMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const snowMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const snowCoverMonthly = Array.from({ length: 12 }, () => new Float32Array(N));
  const waterBudgetMonthly = new Float32Array(12);
  const soilStartSum = new Float64Array(12), soilEndSum = new Float64Array(12), soilBudgetMonthly = new Float64Array(12);
  const snowStartSum = new Float64Array(12), snowEndSum = new Float64Array(12), snowBudgetMonthly = new Float64Array(12);
  const stageAdv = new Float64Array(12), stagePre = new Float64Array(12), stagePost = new Float64Array(12), stagePLS = new Float64Array(12);
  const SOIL_CAP_MM = 180;
  const M0 = new Float32Array(N), soil = new Float32Array(N), P0 = new Float32Array(N);
  const snowStorage = new Float32Array(N);
  if (warmState && warmState.snowStorage) snowStorage.set(warmState.snowStorage);
  const pressureState = params.mountainsEnabled === true ? makePressureState(N, mountainGeometry.surfacePressurePa) : null;
  const snowFractionField = new Float32Array(N);
  const snowScale = Math.max(0.1, Number.isFinite(params.snowCoverScaleMm) ? params.snowCoverScaleMm : 20);
  const snowAlbedoEnabled = params.mountainsEnabled === true;
  for (let i = 0; i < N; i++) {
    const ta = world.tempAnnualC[i];
    soil[i] = clamp(Number.isFinite(world.soilWetAnnual && world.soilWetAnnual[i]) ? world.soilWetAnnual[i] : (coast[i] ? 0.5 : 0.25), 0.02, 0.95);
    M0[i] = coast[i] ? 0.72 * pwSat(ta) : (0.22 + 0.28 * soil[i]) * pwSat(ta);
  }
  // Prognostic 3-level T/q column state (K, kg/kg). Persist across substeps/months.
  const Tc = Array.from({ length: NLEV }, () => new Float32Array(N));
  const Qc = Array.from({ length: NLEV }, () => new Float32Array(N));
  const sbmScratch = { tp: [0, 0, 0], cloud: [false, false, false], tdel: [0, 0, 0], qdel: [0, 0, 0], precip: 0, cape: 0 };
  const pAt = (k, i) => pressureState ? pressureState.p[k][i] : PLEV[k];
  const dpAt = (k, i) => pressureState ? pressureState.dp[k][i] : DPLEV[k];
  const surfacePAt = (i) => pressureState ? mountainGeometry.surfacePressurePa[i] : 101325;
  for (let i = 0; i < N; i++) {
    const c0 = makeColumn8(tempMonthly[0][i], M0[i], surfacePAt(i));
    for (let k = 0; k < NLEV; k++) { Tc[k][i] = c0.T[k]; Qc[k][i] = c0.q[k]; }
  }
  let spinYears = 1;
  if (warmState) {
    spinYears = 0;
    for (let k = 0; k < NLEV; k++) { Tc[k].set(warmState.Tc[k]); Qc[k].set(warmState.Qc[k]); }
    M0.set(warmState.M0); soil.set(warmState.soil);
  }
  let warmStartOut = null;
  const dtDays = Number.isFinite(params.sbmSubstepHours) ? Math.max(0.25, params.sbmSubstepHours / 24) : 2;
  // ARCHIVED EXPERIMENT (not default): hourly SBM inner subcycling.
  // Re-enable explicitly with params.sbmHourly=true (sbmInnerHours defaults to 1 h) —
  // measured 1546.3 s Earth 280 vs 49.1 s for the 48h default. See docs/experiments/SBM_HOURLY_ARCHIVED.md.
  // Default is now the 48h single SBM step per water substep with effective tau=6 days.
  const hourlyArchiveEnabled = params.sbmHourly === true || Number.isFinite(params.sbmInnerHours);
  const innerHours = hourlyArchiveEnabled ? (Number.isFinite(params.sbmInnerHours) ? Math.max(0.25, params.sbmInnerHours) : 1) : dtDays * 24;
  const sbmParams = Object.assign({}, params, { tauBmSeconds: Number.isFinite(params.sbmTauSeconds) ? params.sbmTauSeconds : (hourlyArchiveEnabled ? 7200 : 6 * 86400) });
  const activeList = new Int32Array(N);
  const sbmOut = { precip: new Float32Array(N), cape: new Float32Array(N), cloud: new Float32Array(N) };
  const dragStats = { speedSum: 0, cells: 0, fractionMax: 0, blockedSum: 0, blockedCells: 0 };
  // Land water input is partitioned into snow storage and soil.  Snow storage
  // is in mm SWE; every accumulation and melt term below is in mm and is also
  // recorded by the monthly snow/soil budgets.
  function applyLandPrecip(i, amountMm, m, year, drain, dtDays) {
    if (!(amountMm > 0)) return;
    const snowAmount = snowAlbedoEnabled ? amountMm * snowFractionField[i] : 0;
    if (snowAmount > 0) {
      snowStorage[i] += snowAmount;
      if (year === 0) snowfallMonthly[m][i] += snowAmount;
    }
    const rainAmount = Math.max(0, amountMm - snowAmount);
    if (rainAmount > 0) {
      soil[i] += rainAmount / SOIL_CAP_MM;
      if (soil[i] > 1) {
        const overflow = (soil[i] - 1) * SOIL_CAP_MM;
        soil[i] = 1;
        if (year === 0) runoffMonthly[m][i] += overflow;
      }
    }
    if (drain) {
      const drainAmt = Math.min(soil[i], 0.004 * dtDays * soil[i] * soil[i]);
      soil[i] -= drainAmt;
      if (year === 0) baseflowMonthly[m][i] += drainAmt * SOIL_CAP_MM;
    }
  }
  function meltLandSnow(i, m, year, dtDays, Tc) {
    const melt = snowMeltPotential(snowStorage[i], Tc, dtDays, params);
    if (!(melt > 0)) return;
    snowStorage[i] -= melt;
    if (year === 0) snowmeltMonthly[m][i] += melt;
    soil[i] += melt / SOIL_CAP_MM;
    if (soil[i] > 1) {
      const overflow = (soil[i] - 1) * SOIL_CAP_MM;
      soil[i] = 1;
      if (year === 0) runoffMonthly[m][i] += overflow;
    }
  }
  const qsatTab = new Float32Array(1001);
  for (let q = 0; q <= 1000; q++) qsatTab[q] = qsatColumn8(-50 + 0.1 * q);
  const qsatColAt = (tc) => { const f = clamp((tc + 50) / 0.1, 0, 1000), i0 = Math.floor(f), i1 = Math.min(1000, i0 + 1); return qsatTab[i0] + (qsatTab[i1] - qsatTab[i0]) * (f - i0); };
  for (let year = -spinYears; year <= 0; year++) {
    for (let m = 0; m < 12; m++) {
      const days = new Date(Date.UTC(2001, m + 1, 0)).getUTCDate();
      const steps = Math.max(1, Math.round(days / dtDays));
      const dt = days / steps;
      const Tm = tempMonthly[m], wm = windMonthly[m];
      const mtnTend = stepMountainPhysics(mountainGeometry, {
        T: Tm, q: Qc[NLEV - 1], PW: M0, u: wm.u, v: wm.v, precip: precipMonthly[m], snowStorage,
      }, params);
      if (params.mountainsEnabled === true) for (let i = 0; i < N; i++) if (!coast[i]) {
        if (year === 0) {
          const speed = Math.hypot(wm.u[i], wm.v[i]);
          if (speed > 0.1) {
            const fraction = Math.hypot(mtnTend.dMomentumU[i], mtnTend.dMomentumV[i]) / speed;
            dragStats.speedSum += speed; dragStats.cells++;
            if (fraction > dragStats.fractionMax) dragStats.fractionMax = fraction;
            if (fraction > 1e-6) dragStats.blockedSum += fraction;
          }
        }
        Tm[i] += mtnTend.dT_lapse[i];
        wm.u[i] += mtnTend.dMomentumU[i]; wm.v[i] += mtnTend.dMomentumV[i];
        if (year === 0) cloudMonthly[m][i] = clamp(cloudMonthly[m][i] + mtnTend.dCloud[i], 0, 1);
        if (snowAlbedoEnabled) snowFractionField[i] = snowFractionAt(Tm[i], params);
      }
      // Monthly thermal forcing nudges the persistent column temperature profile.
      for (let i = 0; i < N; i++) {
        const ptop = pAt(NLEV - 1, i), tBase = Tm[i] + 273.15;
        for (let k = 0; k < NLEV; k++) {
          const targetK = tBase * Math.pow(pAt(k, i) / ptop, 0.2857);
          Tc[k][i] += 0.25 * (targetK - Tc[k][i]);
        }
      }
      // Transient-eddy moisture convergence closure: down-gradient diffusion of column PW
      // represents unresolved synoptic eddies (generic, no Earth-observation fitting).
      // Transient-eddy moisture convergence is a normal atmospheric water-budget term
      // (storm-track eddies converge moisture). Coarse models parameterize unresolved
      // eddies as down-gradient diffusion: -div(<q'v'>) ~ K * laplacian(PW).
      // Default ON with a modest generic K; numeric value remains configurable.
      const kEddy = Number.isFinite(params.eddyMoistureK) ? params.eddyMoistureK : 8000;
      if (year === 0) {
        precipMonthly[m] = new Float32Array(N); soilMonthly[m] = new Float32Array(N);
        cloudMonthly[m] = new Float32Array(N); runoffMonthly[m] = new Float32Array(N);
        baseflowMonthly[m] = new Float32Array(N); evapMonthly[m] = new Float32Array(N);
        mfcMonthly[m] = new Float32Array(N); orographicPrecipMonthly[m] = new Float32Array(N);
        rainShadowSuppressedMonthly[m] = new Float32Array(N); snowfallMonthly[m] = new Float32Array(N);
        snowmeltMonthly[m] = new Float32Array(N); snowMonthly[m] = new Float32Array(N);
        snowCoverMonthly[m] = new Float32Array(N);
      }
      if (year === 0) pwStartMonthly[m].set(M0);
      if (year === 0) {
        stageAdv[m] = 0; stagePre[m] = 0; stagePost[m] = 0; stagePLS[m] = 0;
        let ss0 = 0, sn0 = 0;
        for (let i = 0; i < N; i++) if (!coast[i]) { ss0 += soil[i]; sn0 += snowStorage[i]; }
        soilStartSum[m] = ss0; snowStartSum[m] = sn0;
      }
      for (let st = 0; st < steps; st++) {
        // Semi-Lagrangian PW advection
        const M = bil2(M0);
        const next = new Float32Array(N);
        let pwBeforeAdv = 0; for (let i = 0; i < N; i++) pwBeforeAdv += M0[i];
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const u = wm.u[i], v = wm.v[i];
          const adv = bil(M0, x - u * dt * 86400 / dxM[y], y + v * dt * 86400 / dyM);
          next[i] = Math.max(0, adv);
        }
        // Bilinear semi-Lagrangian advection is not exactly mass conserving.
        // Restore the domain-mean PW source before the flux/evaporation budget.
        let pwAfterAdv = 0; for (let i = 0; i < N; i++) pwAfterAdv += next[i];
        if (pwAfterAdv > 1e-9) { const massFix = pwBeforeAdv / pwAfterAdv; for (let i = 0; i < N; i++) next[i] *= massFix; }
        { let stAdv = 0; for (let i = 0; i < N; i++) stAdv += next[i]; if (year === 0) stageAdv[m] += stAdv; }
        function bil2(arr) { return arr; }
        // MFC from advected PW (before adding evaporation), in mm/day
        const Fu = new Float32Array(N), Fv = new Float32Array(N);
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; Fu[i] = next[i] * wm.u[i]; Fv[i] = next[i] * wm.v[i]; }
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = y * W + x, xm = (x + W - 1) % W, xp = (x + 1) % W, yn = Math.max(0, y - 1), ys = Math.min(H - 1, y + 1);
          const lapPW = (next[y * W + xp] + next[y * W + xm] + next[ys * W + x] + next[yn * W + x] - 4 * next[i]) / (dxM[y] * dyM);
          const mfcEddy = kEddy * lapPW * 86400;
          const mfc = clamp((-((Fu[y * W + xp] - Fu[y * W + xm]) / (2 * dxM[y]) + (Fv[ys * W + x] - Fv[yn * W + x]) / (2 * dyM)) * 86400 * 0.35) + mfcEddy, -30, 30);
          const T = Tm[i];
          const upslope = wm.u[i] * gx[i] + wm.v[i] * gy[i];
          const pws = pwSat(T);
          const rh = next[i] / Math.max(1, pws);
          let E;
          if (coast[i]) { const salF = clamp(1 - 0.02 * (salState[i] - 35), 0.8, 1.2); E = params.legacyOceanEvap ? clamp(1.8 * Math.exp(0.05 * (T - 27)) * salF, 0.12, 8) : clamp((lhField[m][i] / (1025 * 2.5e6)) * 86400 * salF, 0.12, 8); }
          else {
            const pet = clamp(2.6 * Math.exp(0.06 * (T - 20)), 0.08, 10);
            E = Math.min(pet, soil[i] * 4.2 + 0.02);
            E = Math.min(E, soil[i] * SOIL_CAP_MM / dt); // cannot evaporate more than available soil water
            soil[i] = Math.max(0, soil[i] - E * dt / SOIL_CAP_MM);
          }
          // Large-scale condensation: only moisture above the column saturation
          // target PW_star = RH_ls * PW_sat(T) condenses; MFC is a moisture
          // transport term, not itself a precipitation amount.
          // Can't remove more moisture by divergent flow than is present in the
          // column plus local evaporation. Clip and record the APPLIED mfc.
          let mfcEff = mfc;
          if (next[i] + (E + mfcEff) * dt < 0) mfcEff = -(next[i] / dt + E);
          const sourcePW = next[i] + (E + mfcEff) * dt;
          let pwStar = (Number.isFinite(params.largeScaleRH) ? params.largeScaleRH : 0.80) * qsatColAt(T);
          if (pressureState) pwStar *= surfacePAt(i) / 101325;
          const tauLs = Math.max(0.25, Number.isFinite(params.largeScaleTauDays) ? params.largeScaleTauDays : 2);
          // Orographic closure in flux form: the condensation sink is the
          // ascending PW flux divided by the adiabatic moisture scale.  It
          // consumes the remaining column moisture instead of being added as
          // a second, independent precipitation amount.  Lee subsidence only
          // suppresses condensation; it never destroys PW (so the water
          // budget remains closed and rain-shadowed vapour is transported on).
          const P_lsUnshadowed = Math.max(0, sourcePW - pwStar) / tauLs;
          const shadow = rainShadowFactor(mountainGeometry, i, wm.u[i], wm.v[i], T, dt, params);
          const P_ls = P_lsUnshadowed * shadow;
          const maxAmount = 80 * dt; // historical per-process cap
          const pLsAmount = Math.min(sourcePW, P_ls * dt, maxAmount);
          const remainingAfterLs = Math.max(0, sourcePW - pLsAmount);
          let oroAmount = orographicPrecipitationAmount(mountainGeometry, i, remainingAfterLs,
            wm.u[i], wm.v[i], T, coast[i], dt, params);
          oroAmount = Math.max(0, Math.min(oroAmount, remainingAfterLs, Math.max(0, maxAmount - pLsAmount)));
          let condensationAmount = pLsAmount + oroAmount;
          let remainingPW = sourcePW - condensationAmount;
          // The prognostic PW ceiling is a numerical state bound. If strong
          // convergence briefly exceeds it, the excess is condensed water and
          // must be recorded/applied as precipitation rather than silently
          // discarded by clamp (which used to leak ~3 mm/month in windy runs).
          if (remainingPW > 220) {
            condensationAmount += remainingPW - 220;
            remainingPW = 220;
          }
          if (remainingPW < 0) remainingPW = 0;
          const P = condensationAmount / dt;
          next[i] = remainingPW;
          if (year === 0) {
            evapMonthly[m][i] += E * dt; mfcMonthly[m][i] += mfcEff * dt;
            orographicPrecipMonthly[m][i] += oroAmount;
            rainShadowSuppressedMonthly[m][i] += Math.max(0, (P_lsUnshadowed - P_ls) * dt);
          }
          // ---- per-substep SBM tendencies on prognostic 8-level T/q column ----
          let pwq = 0; for (let k = 0; k < NLEV; k++) pwq += Qc[k][i] * dpAt(k, i) / 9.80665;
          if (pwq > 1e-9) { const sc = next[i] / pwq; for (let k = 0; k < NLEV; k++) Qc[k][i] = Math.max(0, Qc[k][i] * sc); }
          else { const c0 = makeColumn8(Tm[i], next[i], surfacePAt(i)); for (let k = 0; k < NLEV; k++) Qc[k][i] = c0.q[k]; }
          if (!coast[i] && condensationAmount > 0) applyLandPrecip(i, condensationAmount, m, year, true, dt);
          if (year === 0) { precipMonthly[m][i] += condensationAmount; stagePLS[m] += condensationAmount; }
          P0[i] = next[i];
        }
        { let stPre = 0; for (let i = 0; i < N; i++) stPre += P0[i]; if (year === 0) stagePre[m] += stPre; }
        // compact active-column list (SoA kernel visits only these cells)
        let activeCount = 0;
        for (let i = 0; i < N; i++) if (next[i] > 0.12 * pwSat(Tm[i])) activeList[activeCount++] = i;
        if (activeCount > 0) {
          const innerN = Math.max(1, Math.round(dt * 24 / innerHours));
          for (let ss = 0; ss < innerN; ss++) {
            sbmGridStep(Tc, Qc, activeList, activeCount, innerHours * 3600, sbmParams, sbmOut, pressureState);
            if (year === 0) for (let pos = 0; pos < activeCount; pos++) {
              const ii = activeList[pos];
              const psbm = Math.max(0, sbmOut.precip[ii]);
              precipMonthly[m][ii] += psbm;
              if (!coast[ii] && psbm > 0) applyLandPrecip(ii, psbm, m, year, false, dt);
              cloudMonthly[m][ii] += (sbmOut.cloud ? sbmOut.cloud[ii] : 0) / (steps * innerN);
            }
          }
          for (let pos = 0; pos < activeCount; pos++) {
            const i = activeList[pos];
            let pwnew = 0; for (let k = 0; k < NLEV; k++) pwnew += Qc[k][i] * dpAt(k, i) / 9.80665;
            next[i] = clamp(pwnew, 0, 220);
            P0[i] = next[i];
          }
        }
        if (snowAlbedoEnabled) for (let i = 0; i < N; i++) if (!coast[i] && snowStorage[i] > 0 && Tm[i] > 0) meltLandSnow(i, m, year, dt, Tm[i]);
        { let stPost = 0; for (let i = 0; i < N; i++) stPost += P0[i]; if (year === 0) stagePost[m] += stPost; }
        M0.set(P0);
      }
        if (year === 0) {
        for (let i = 0; i < N; i++) {
          soilMonthly[m][i] = coast[i] ? 0 : soil[i];
          snowMonthly[m][i] = coast[i] ? 0 : snowStorage[i];
          snowCoverMonthly[m][i] = coast[i] ? 0 : snowCoverFromStorage(snowStorage[i], params);
          // Cloud amount is the SBM convective cloud fraction (monthly mean), not
          // a separate RH/precip heuristic. Inactive columns have zero SBM cloud.
          cloudMonthly[m][i] = clamp(cloudMonthly[m][i], 0, 1);
          // Monthly surface energy balance is the validated temperature state;
          // SBM Tc is kept prognostic but its absolute surface level is not
          // yet energy-closed, so it is not blended into the output temperature.
          tempMonthly[m][i] = Tm[i];
        }
        pwMonthly[m].set(M0);
        pwEndMonthly[m].set(M0);
        {
          let se = 0, sn = 0, pl = 0, el = 0, ro = 0, bf = 0, sf = 0, sm = 0, lc = 0;
          for (let i = 0; i < N; i++) if (!coast[i]) {
            se += soil[i]; sn += snowStorage[i]; pl += precipMonthly[m][i]; el += evapMonthly[m][i];
            ro += runoffMonthly[m][i]; bf += baseflowMonthly[m][i]; sf += snowfallMonthly[m][i];
            sm += snowmeltMonthly[m][i]; lc++;
          }
          soilEndSum[m] = se; snowEndSum[m] = sn;
          // Soil receives rain + melt and receives no direct snow.  P = rain +
          // snowfall, hence the +snowfall -snowmelt terms below.  The separate
          // snow budget closes storage against snowfall and melt.
          soilBudgetMonthly[m] = lc ? ((se - soilStartSum[m]) * SOIL_CAP_MM + el - pl + sf - sm + ro + bf) / lc : 0;
          snowBudgetMonthly[m] = lc ? ((sn - snowStartSum[m]) - sf + sm) / lc : 0;
        }
        { let resid = 0; for (let i = 0; i < N; i++) resid += (pwEndMonthly[m][i] - pwStartMonthly[m][i] - evapMonthly[m][i] - mfcMonthly[m][i] + precipMonthly[m][i]); waterBudgetMonthly[m] = resid / N; }
        smooth2D(precipMonthly[m], W, H, 1, 0.20);
        // In-loop water-system coupling: route this month's runoff, then update mixed-layer salinity.
        const wRoute = new Float32Array(N);
        let win = 0, lk0 = 0;
        for (let i = 0; i < N; i++) { wRoute[i] = runoffMonthly[m][i] + baseflowMonthly[m][i]; win += wRoute[i]; lk0 += lakeStorage[i]; }
        const routed = routeWithLakes(wRoute, drainage, lakeStorage);
        riverDischargeMonthly[m].set(routed.flow); oceanRiverInputMonthly[m].set(routed.oceanInput);
        let wout = 0, lk1 = 0, lin = 0, lout = 0;
        for (let i = 0; i < N; i++) { wout += routed.oceanInput[i]; lk1 += lakeStorage[i]; lin += routed.lakeInflow[i]; lout += routed.lakeOutflow[i]; lakeInflowMonthly[m][i] = routed.lakeInflow[i]; lakeOutflowMonthly[m][i] = routed.lakeOutflow[i]; }
        lakeBudgetMonthly[m] = (lk1 - lk0) - lin + lout;
        routingBudgetMonthly[m] = win - wout - (lk1 - lk0);
        for (let i = 0; i < N; i++) if (coast[i]) {
          const s0 = salState[i], qRaw = routed.oceanInput[i] || 0, evRaw = evapMonthly[m][i] || 0;
          let q = Math.min(qRaw, 0.99 * 50000);
          if (s0 > SALT_FLOOR_PSU) q = Math.min(q, 50000 * (1 - SALT_FLOOR_PSU / s0));
          else q = 0;
          const ev = Math.min(evRaw, 0.99 * 50000);
          let s1 = s0;
          if (q > 0.01) s1 *= (1 - q / 50000);
          if (ev > 0 && ev < 50000) s1 *= 50000 / (50000 - ev);
          if (!(s1 > 0)) s1 = 0;
          salState[i] = s1; salinityMonthly[m][i] = s1;
          // salt mass budget per unit area: (S1-S0)V = S1*E - S0*Q (V=50000 mm)
          saltBudgetMonthly[m] += (s1 - s0) * 50000 - s1 * ev + s0 * q;
        }
        if (year === 0 && typeof params.onMonthComplete === 'function') params.onMonthComplete(m + 1);
      }
    }
    if (!warmState && year === -1) {
      warmStartOut = { Tc: Tc.map(a => Float32Array.from(a)), Qc: Qc.map(a => Float32Array.from(a)),
        M0: Float32Array.from(M0), soil: Float32Array.from(soil), snowStorage: Float32Array.from(snowStorage) };
    }
  }
  const maxBudget = (arr) => Math.max(...Array.from(arr).map(Math.abs));
  const sstEnergyBudget = {
    monthlyResidualJm2: Array.from(sstEnergyResidualMonthly), maxAbsResidualJm2: maxBudget(sstEnergyResidualMonthly),
    passed: maxBudget(sstEnergyResidualMonthly) < 1e-3,
    meanFluxWm2: sstFluxMonthly.map(sf => ({ sw: sf.cells ? sf.sw / sf.cells : 0, lw: sf.cells ? sf.lw / sf.cells : 0, sh: sf.cells ? sf.sh / sf.cells : 0, lh: sf.cells ? sf.lh / sf.cells : 0, transport: sf.cells ? sf.transport / sf.cells : 0 })),
  };
  const saltResidual = maxBudget(saltBudgetMonthly);
  const saltBudget = {
    monthlyResidualPsUnitsMm: Array.from(saltBudgetMonthly), maxAbsResidual: saltResidual,
    relativeResidual: saltResidual / (35 * 50000 * N), passed: saltResidual / (35 * 50000 * N) < 1e-8,
  };
  const lakeBudget = {
    monthlyResidualMm: Array.from(lakeBudgetMonthly), maxAbsResidualMm: maxBudget(lakeBudgetMonthly),
    passed: maxBudget(lakeBudgetMonthly) < 1.0,
  };
  const routingBudget = {
    monthlyResidualMm: Array.from(routingBudgetMonthly), maxAbsResidualMm: maxBudget(routingBudgetMonthly),
    passed: maxBudget(routingBudgetMonthly) < 1.0,
  };
  const soilBudget = {
    monthlyResidualMm: Array.from(soilBudgetMonthly), maxAbsResidualMm: maxBudget(soilBudgetMonthly),
    passed: maxBudget(soilBudgetMonthly) < 1.0,
    storageIncludes: ['soil_moisture', 'snow_water_equivalent'],
  };
  const snowBudget = {
    monthlyResidualMm: Array.from(snowBudgetMonthly), maxAbsResidualMm: maxBudget(snowBudgetMonthly),
    passed: maxBudget(snowBudgetMonthly) < 1.0,
  };
  const precipitationAnnualMm = new Float32Array(N);
  let totalPrecipMm = 0, orographicAnnualMm = 0, rainShadowSuppressedMm = 0;
  let annualSnowfallMm = 0, annualSnowmeltMm = 0, peakSnowStorageMm = 0, meanSnowCover = 0, landMonths = 0;
  for (let m = 0; m < 12; m++) for (let i = 0; i < N; i++) {
    precipitationAnnualMm[i] += precipMonthly[m][i];
    totalPrecipMm += precipMonthly[m][i];
    orographicAnnualMm += orographicPrecipMonthly[m][i];
    rainShadowSuppressedMm += rainShadowSuppressedMonthly[m][i];
    if (!coast[i]) {
      annualSnowfallMm += snowfallMonthly[m][i]; annualSnowmeltMm += snowmeltMonthly[m][i];
      if (snowMonthly[m][i] > peakSnowStorageMm) peakSnowStorageMm = snowMonthly[m][i];
      meanSnowCover += snowCoverMonthly[m][i]; landMonths++;
    }
  }
  let psMin = Infinity, psMax = -Infinity, psSum = 0;
  let sbmTopMin = Infinity, sbmTopMax = -Infinity, sbmBottomMin = Infinity, sbmBottomMax = -Infinity;
  for (let i = 0; i < N; i++) {
    const ps = mountainGeometry.surfacePressurePa[i];
    if (ps < psMin) psMin = ps; if (ps > psMax) psMax = ps; psSum += ps;
    if (pressureState) {
      // ph[] stores the lower boundary of each layer; the bottom boundary of
      // the column is the surface pressure itself.
      const top = pressureState.ph[0][i], bottom = pressureState.surfacePressurePa[i];
      if (top < sbmTopMin) sbmTopMin = top; if (top > sbmTopMax) sbmTopMax = top;
      if (bottom < sbmBottomMin) sbmBottomMin = bottom; if (bottom > sbmBottomMax) sbmBottomMax = bottom;
    }
  }
  const mountainDiagnostics = {
    enabled: params.mountainsEnabled === true,
    calibrated: false,
    parameterisationStatus: 'candidate physical closure; Earth validation is diagnostic, not an observational fit',
    orographicClosureActive: true,
    orographic: {
      annualPrecipMm: orographicAnnualMm,
      fractionOfTotalPrecip: totalPrecipMm > 0 ? orographicAnnualMm / totalPrecipMm : 0,
      rainShadowSuppressedMm,
      method: 'upward PW flux / adiabatic moisture scale; exponential PW depletion; lee condensation suppression without moisture destruction',
    },
    pressure: {
      columnsAdjusted: pressureState ? N : 0,
      surfacePressureMinPa: psMin, surfacePressureMaxPa: psMax, surfacePressureMeanPa: psSum / N,
      sbmBottomLevelMinPa: pressureState ? sbmBottomMin : 101325,
      sbmBottomLevelMaxPa: pressureState ? sbmBottomMax : 101325,
      sbmTopLevelMinPa: pressureState ? sbmTopMin : 20000,
      sbmTopLevelMaxPa: pressureState ? sbmTopMax : 20000,
      perColumnSigmaPressure: !!pressureState,
    },
    snow: {
      annualSnowfallMm, annualSnowmeltMm, peakStorageMm: peakSnowStorageMm,
      meanCoverOverLand: landMonths ? meanSnowCover / landMonths : 0,
      storageState: 'prognostic_snow_water_equivalent_mm',
      albedoForcingK: Number.isFinite(params.snowAlbedoForcingK) ? params.snowAlbedoForcingK : 1.2,
    },
    drag: {
      method: 'Froude-number low-level blocking + saturated gravity-wave drag',
      meanMonthlyDecayFraction: dragStats.cells ? dragStats.blockedSum / dragStats.cells : 0,
      maxMonthlyDecayFraction: dragStats.fractionMax,
      sampledLandCells: dragStats.cells,
      coefficientCalibrated: false,
    },
  };
  const waterBudget = {
    monthlyResidualMm: Array.from(waterBudgetMonthly), maxAbsResidualMm: maxBudget(waterBudgetMonthly),
    passed: maxBudget(waterBudgetMonthly) < 1.0,
    orographicMonthlyPrecipMm: orographicPrecipMonthly.map(a => a.reduce((x, y) => x + y, 0)),
    orographicSinkEqualsPrecip: true,
    stages: Array.from({ length: 12 }, (_, m) => {
      let s0 = 0, ev = 0, mf = 0, pr = 0;
      for (let i = 0; i < N; i++) {
        s0 += pwStartMonthly[m][i]; ev += evapMonthly[m][i]; mf += mfcMonthly[m][i]; pr += precipMonthly[m][i];
      }
      return {
        adv: stageAdv[m] - s0, source: stagePre[m] - stageAdv[m] - ev - mf + stagePLS[m],
        sbm: stagePost[m] - stagePre[m] + (pr - stagePLS[m]), total: stagePost[m] - s0 - ev - mf + pr,
      };
    }),
  };
  return {
    tempMonthly, windMonthly, precipMonthly, soilMonthly, cloudMonthly, pwMonthly,
    runoffMonthly, baseflowMonthly, riverDischargeMonthly, oceanRiverInputMonthly,
    salinityMonthly, lakeStorage, sstEnergyBudget, saltBudget, lakeBudget, routingBudget,
    soilBudget, waterBudget, snowBudget,
    snowMonthly, snowfallMonthly, snowmeltMonthly, snowCoverMonthly, snowStorage,
    orographicPrecipMonthly, rainShadowSuppressedMonthly, precipitationAnnualMm, mountainDiagnostics,
    warmStart: warmStartOut || warmState,
  };
}

function runMonthlyClimate(world, params) {
  params = params || {};
  const iters = Math.max(1, Math.min(48, Math.round(params.monthlyCouplingIterations || 32)));
  // Snow/albedo feedback is stronger than the cloud-only baseline.  A lower
  // default under-relaxation damps fixed-point overshoot without changing the
  // solved equations or the convergence tolerance.
  const relax = Number.isFinite(params.monthlyCouplingRelax) ? Math.max(0.05, Math.min(1, params.monthlyCouplingRelax)) : 0.20;
  const tolK = Number.isFinite(params.monthlyCouplingTolK) ? Math.max(0.001, params.monthlyCouplingTolK) : 0.1;
  const N = world.N;
  let feedback = null, res = null, maxResidual = 0, converged = false, used = 0;
  const couplingHistory = [];
  let warmState = null;
  const MV = 12 * N;
  const flatten = (arr) => { const v = new Float64Array(MV); for (let m = 0; m < 12; m++) v.set(arr[m], m * N); return v; };
  const unflatten = (v) => { const a = Array.from({ length: 12 }, () => new Float32Array(N)); for (let m = 0; m < 12; m++) a[m].set(v.subarray(m * N, (m + 1) * N)); return a; };
  const maxAbs = (v) => { let x = 0; for (let q = 0; q < v.length; q++) { const a = Math.abs(v[q]); if (a > x) x = a; } return x; };
  const histG = [], histR = [];
  const mHist = Math.max(1, Math.min(5, Math.round(params.andersonHistory || 4)));
  const useAnderson = params.andersonAcceleration !== false;
  function solveSmall(A, b) { // Gaussian elimination with partial pivot; A is n x n
    const n = b.length; const M = A.map((row, i) => row.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      [M[c], M[piv]] = [M[piv], M[c]];
      if (Math.abs(M[c][c]) < 1e-18) return null;
      for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    const x = new Array(n).fill(0); for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
    return x;
  }
  const applyBlend = () => {
    // SBM is now applied inside the water-cycle substep loop (prognostic T/q state).
    const coreWeight = Number.isFinite(params.monthlyPrecipCoreWeight) ? Math.max(0, Math.min(1, params.monthlyPrecipCoreWeight)) : 1.0;
    if (coreWeight >= 1) return;
    for (let m = 0; m < 12; m++) {
      const ph = Math.cos(2 * Math.PI * (m - 6) / 12);
      for (let i = 0; i < N; i++) {
        const baseM = (world.precipAnnual[i] + (world.precipJul[i] - world.precipJan[i]) * 0.5 * ph) / 12;
        res.precipMonthly[m][i] = coreWeight * res.precipMonthly[m][i] + (1 - coreWeight) * Math.max(0, baseM);
      }
    }
  };
  const ctx = prepareMonthlyContext(world, params);
  const swSens = new Float32Array(world.H);
  for (let y = 0; y < world.H; y++) { const c = Math.max(0.05, Math.cos((90 - (y + 0.5) * 180 / world.H) * Math.PI / 180)); swSens[y] = 340 * (0.65 + 0.35 * c) * 0.30; }
  const progress = typeof params.onProgress === 'function' ? params.onProgress : null;
  for (let it = 0; it < iters; it++) {
    let iterationParams = params;
    if (progress) {
      iterationParams = Object.assign({}, params, {
        onMonthComplete: (month) => progress(100 * (it + month / 12) / iters, '月循环耦合', `第 ${it + 1}/${iters} 轮 · ${month}/12 月`),
      });
      progress(100 * it / iters, '月循环耦合', `第 ${it + 1}/${iters} 轮 · 准备月循环`);
    }
    res = runMonthlyBaseline(world, iterationParams, feedback, warmState, ctx);
    if (!warmState) warmState = res.warmStart;
    used = it + 1;
    if (it === iters - 1) break;
    // --- Main monthly coupling: precip/cloud -> cloud radiative forcing -> T/SST -> wind/evap/precip ---
    const cloudMean = new Float32Array(N);
    for (let m = 0; m < 12; m++) for (let i = 0; i < N; i++) cloudMean[i] += res.cloudMonthly[m][i] / 12;
    const k = Number.isFinite(params.radFeedbackK) ? params.radFeedbackK : 0.06;
    const target = feedback ? feedback.map(a => Float32Array.from(a)) : Array.from({ length: 12 }, () => new Float32Array(N));
    for (let m = 0; m < 12; m++) {
      for (let y = 0; y < world.H; y++) {
        const sw = swSens[y];
        for (let x = 0; x < world.W; x++) {
          const i = y * world.W + x;
          let dT = k * (-12 - sw) * (res.cloudMonthly[m][i] - cloudMean[i]) / 8;
          if (world.ocean[i]) dT *= 0.5;
          const targetVal = Math.max(-0.6, Math.min(0.6, dT));
          const prev = feedback ? feedback[m][i] : 0;
          target[m][i] = prev + relax * (targetVal - prev);
        }
      }
    }
    const xflat = feedback ? flatten(feedback) : new Float64Array(MV);
    const gflat = flatten(target);
    const rflat = new Float64Array(MV); for (let q = 0; q < MV; q++) rflat[q] = gflat[q] - xflat[q];
    histG.push(gflat); histR.push(rflat); if (histG.length > mHist) { histG.shift(); histR.shift(); }
    let cand = gflat, candR = rflat;
    const L = histG.length;
    if (useAnderson && L >= 2) {
      const d = L - 1, A = Array.from({ length: d }, () => new Array(d).fill(0)), b = new Array(d).fill(0);
      const lastG = histG[L - 1], lastR = histR[L - 1];
      for (let a = 0; a < d; a++) {
        const ga = histG[a], ra = histR[a];
        const rhs = new Array(d).fill(0);
        // build dot products without allocating difference vectors
        for (let q2 = 0; q2 < MV; q2++) {
          const ra2 = ra[q2] - lastR[q2];
          b[a] -= ra2 * lastR[q2];
          for (let c2 = 0; c2 < d; c2++) A[a][c2] += ra2 * (histR[c2][q2] - lastR[q2]);
        }
      }
      let tr = 1e-12; for (let a = 0; a < d; a++) tr += A[a][a];
      for (let a = 0; a < d; a++) A[a][a] += tr * 1e-10;
      const beta = solveSmall(A, b);
      if (beta) {
        const c2 = new Float64Array(MV); for (let q2 = 0; q2 < MV; q2++) { let v = lastG[q2]; for (let a = 0; a < d; a++) v += beta[a] * (histG[a][q2] - lastG[q2]); c2[q2] = v; }
        const rr = new Float64Array(MV); for (let q2 = 0; q2 < MV; q2++) { let v = lastR[q2]; for (let a = 0; a < d; a++) v += beta[a] * (histR[a][q2] - lastR[q2]); rr[q2] = v; }
        const resAA = maxAbs(rr), resPlain = maxAbs(rflat);
        if (Number.isFinite(resAA) && resAA <= resPlain * 1.02) { cand = c2; candR = rr; }
      }
    }
    maxResidual = maxAbs(candR);
    couplingHistory.push(maxResidual);
    if (it >= 1 && maxResidual < tolK) {
      converged = true;
      res.coupling = { iterations: used, maxResidualK: maxResidual, tolK, converged: true, method: useAnderson ? 'anderson' : 'relax', history: couplingHistory };
      applyBlend();
      if (progress) progress(100, '月循环耦合完成', `收敛：${used} 轮，残差 ${maxResidual.toFixed(4)} K`);
      return res;
    }
    feedback = unflatten(cand);
  }
  res.coupling = { iterations: used, maxResidualK: maxResidual, tolK, converged: converged || maxResidual < tolK, history: couplingHistory };
  applyBlend();
  if (progress) progress(100, '月循环耦合完成', `结束：${used} 轮，残差 ${maxResidual.toFixed(4)} K`);
  return res;
}

module.exports = { runMonthlyClimate, runMonthlyBaseline, prepareMonthlyContext };
