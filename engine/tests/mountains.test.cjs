#!/usr/bin/env node
'use strict';
const assert = require('assert');
const M = require('../engine/model.js');
const { runMonthlyClimate } = require('../engine/monthly_core.js');
const {
  buildMountainGeometry, stepMountainPhysics, orographicPrecipitationAmount, orographicRate,
  rainShadowFactor, gravityWaveDrag, lapseRates, snowFractionAt, snowCoverFromStorage,
  snowMeltPotential, moistureScaleHeightM,
} = require('../engine/mountain_scheme.js');
const {
  sbmGridStep, makeColumn8, qsatColumn8, columnPressureProfile, makePressureState, NLEV,
} = require('../engine/sbm_kernel.js');
const {
  applyMountainBelts, describeBelts, calibratedWidthKm, DEFAULT_CALIBRATION,
} = require('../engine/mountain_arrangement.js');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('  ✓ ' + msg); }
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;
function sum(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s; }

console.log('[1] ETOPO-calibrated belt geometry');
const CAL = DEFAULT_CALIBRATION;
ok(CAL.source.cells === 259200 && CAL.counts.acceptedBelts === 41, 'ETOPO sample has 259,200 cells and 41 accepted elongated belts');
ok(CAL.fit.correlation > 0.55 && CAL.fit.bPeakLogSlope > 0, 'fitted width-height regression is positive and correlated');
ok(CAL.defaults.peakHeightM !== 3000 && CAL.defaults.peakHeightM === 1810, 'default peak height comes from calibrated peak quantile');
ok(Math.abs(CAL.defaults.widthKm - 65.43) < 0.1 && CAL.defaults.widthKm !== 400, 'default half-width comes from fitted regression, not the old 400 km constant');
ok(CAL.elevation.slopeMMPerKmQuantiles.p25 < CAL.elevation.slopeMMPerKmQuantiles.p50 &&
  CAL.elevation.slopeMMPerKmQuantiles.p50 < CAL.elevation.slopeMMPerKmQuantiles.p90, 'ETOPO slope quantiles are populated and ordered');
const defaultBelt = describeBelts([{ ridgeLine: [[0, 0], [40, 0]] }])[0];
ok(near(defaultBelt.peakHeightM, CAL.defaults.peakHeightM) && near(defaultBelt.widthKm, CAL.defaults.widthKm, 0.05) &&
  near(defaultBelt.profileExponent, CAL.defaults.profileExponent), 'apply/describe use calibrated defaults when belt geometry is omitted');
const explicitBelt = describeBelts([{ ridgeLine: [[0, 0], [40, 0]], widthKm: 400, peakHeightM: 3000, plateauFraction: 0.2, profileExponent: 1.35 }])[0];
ok(explicitBelt.widthKm === 400 && explicitBelt.peakHeightM === 3000 && explicitBelt.plateauFraction === 0.2, 'explicit per-belt parameters still override calibration');
const peakA = 2000, peakB = 3500;
ok(calibratedWidthKm(peakB, CAL) > calibratedWidthKm(peakA, CAL), 'fitted width grows with peak height');
const beltNarrow = new Float32Array(360 * 180), beltWide = new Float32Array(360 * 180);
applyMountainBelts(beltNarrow, 360, 180, [{ ridgeLine: [[-100, 0.5], [100, 0.5]], peakHeightM: 1400, widthKm: 120, seed: 3 }]);
applyMountainBelts(beltWide, 360, 180, [{ ridgeLine: [[-100, 0.5], [100, 0.5]], peakHeightM: 1400, widthKm: 480, seed: 3 }]);
ok(sum(beltNarrow) > 0 && sum(beltWide) > sum(beltNarrow), 'ridge line raises elevation and calibrated cross-profile width controls mountain volume');
const ridgeOnly = describeBelts([{ ridgeLine: [[0, 0], [30, 0]] }])[0];
ok(ridgeOnly.k === 2 && Number.isFinite(ridgeOnly.widthKm), 'belt description reports resolved ridge and geometry parameters');

console.log('[2] mass-closed orographic moisture + rain shadow');
const N3 = 3;
const elev3 = new Float32Array([1500, 1500, 1500]);
const ocean3 = new Uint8Array([0, 0, 1]);
const geo3 = buildMountainGeometry({ N: N3, elev: elev3, ocean: ocean3 }, {
  params: { gravity: 1, pressure: 1 }, slopeX: new Float32Array([0.01, 0.01, -0.01]), slopeY: new Float32Array(N3),
});
const wet = orographicPrecipitationAmount(geo3, 0, 30, 10, 0, 10, false, 2, {});
const wetter = orographicPrecipitationAmount(geo3, 0, 60, 10, 0, 10, false, 2, {});
ok(wet > 0 && wet < 30 && wetter > wet && wetter < 60, 'orographic precipitation is positive and bounded by available PW');
ok(orographicPrecipitationAmount(geo3, 0, 30, 0, 0, 10, false, 2, {}) === 0, 'calm wind produces no orographic sink');
ok(orographicPrecipitationAmount(geo3, 2, 30, 10, 0, 10, true, 2, {}) === 0, 'downslope/lee flow produces no direct orographic precipitation');
const highEff = orographicPrecipitationAmount(geo3, 0, 30, 10, 0, 10, false, 2, { orographicEfficiency: 0.4 });
ok(highEff > wet && highEff <= 30, 'higher condensation efficiency removes more PW but cannot exceed the column');
ok(orographicPrecipitationAmount(geo3, 0, 30, 10, 0, 10, false, 2, { oroScale: 0 }) === 0, 'UUZ_ORO_SCALE=0 disables the orographic sink');
const wet1day = orographicPrecipitationAmount(geo3, 0, 30, 10, 0, 10, false, 1, {});
const rate1day = orographicRate(geo3, 0, 30, 10, 0, false, { temperatureC: 10, rateDays: 1 });
const rate2day = orographicRate(geo3, 0, 30, 10, 0, false, { temperatureC: 10, rateDays: 2 });
ok(near(rate1day * 1, wet1day, 1e-6) && near(rate2day * 2, wet, 1e-6), 'legacy orographicRate evaluates the same bounded closure per day');
const leeFactor = rainShadowFactor(geo3, 2, 1, 0, 10, 0.5, {});
ok(leeFactor < 1 && rainShadowFactor(geo3, 0, 10, 0, 10, 2, {}) === 1 &&
  rainShadowFactor(geo3, 2, 0, 0, 10, 2, {}) === 1, 'rain shadow suppresses only descending flow and is inactive at rest');
const strongerLee = rainShadowFactor(geo3, 2, 1, 0, 10, 1, {});
ok(strongerLee < leeFactor && strongerLee >= 0.02, 'longer descent strengthens lee suppression without destroying PW');
ok(moistureScaleHeightM(20, {}) > moistureScaleHeightM(-20, {}) &&
  moistureScaleHeightM(20, {}) < 6000, 'adiabatic moisture scale is finite and temperature-dependent');

console.log('[3] tendencies, snow state and pressure-column coupling');
const fields = {
  T: new Float32Array([-5, 0, 15]), q: new Float32Array([0.003, 0.002, 0.010]),
  PW: new Float32Array([30, 30, 30]), u: new Float32Array([10, 10, 0]), v: new Float32Array(N3),
  precip: new Float32Array([20, 20, 20]), snowStorage: new Float32Array([0, 30, 0]),
};
const tend = stepMountainPhysics(geo3, fields, { mountainsEnabled: true, dtDays: 2, snowMeltMmPerDayK: 0 });
ok(sum(tend.dP_orographic) > 0 && near(sum(tend.dP_orographic), -sum(tend.dPW), 1e-5), 'step moisture sink is mass-balanced: dPW = -dP_orographic');
let dqExpected = 0, dPExpected = 0;
for (let i = 0; i < N3; i++) { dqExpected += -tend.dP_orographic[i] * 9.80665 / geo3.surfacePressurePa[i]; dPExpected += tend.dq_rainShadow[i]; }
ok(near(dqExpected, dPExpected, 1e-8), 'specific-humidity sink matches column PW sink and local surface pressure');
ok(tend.dT_lapse[0] < 0 && tend.dMomentumU[0] < 0 && tend.dMomentumV[0] === 0, 'mountain lapse and drag cool/slow flow in the wind direction');
ok(tend.dSnow[0] > 0 && tend.dSnow[1] > 0 && tend.dSnow[2] === 0, 'cold land precipitates as snow storage; ocean has no snow');
const off = stepMountainPhysics(geo3, fields, {});
ok(!off.diagnostics.enabled && sum(off.dT_lapse) === 0 && sum(off.dP_orographic) === 0 && sum(off.dMomentumU) === 0, 'mountainsEnabled=false is a true no-op in stepMountainPhysics');
ok(lapseRates(270, 0, { gravity: 2 }).dry > lapseRates(270, 0, { gravity: 1 }).dry &&
  lapseRates(280, 0.02, { gravity: 1 }).moist < lapseRates(280, 0.02, { gravity: 1 }).dry, 'dry lapse follows world gravity; moisture lowers the moist lapse');
ok(snowFractionAt(-5, {}) === 1 && near(snowFractionAt(2, {}), 0.5, 1e-9) && snowFractionAt(5, {}) === 0, 'snow/rain partitioning transitions smoothly across freezing');
ok(snowCoverFromStorage(80, {}) > snowCoverFromStorage(10, {}) && snowCoverFromStorage(0, {}) === 0, 'snow albedo cover is derived from the prognostic storage');
ok(snowMeltPotential(100, 5, 1) > 0 && snowMeltPotential(100, -5, 1) === 0 && snowMeltPotential(100, 50, 1) <= 100, 'degree-day melt is positive only above freezing and bounded by snow storage');
const flat = { elevation: new Float32Array([0]), surfacePressurePa: new Float32Array([101325]), atmosphereScaleHeightM: 8414 };
const hillLow = { ...flat, elevation: new Float32Array([500]) };
const hillHigh = { ...flat, elevation: new Float32Array([2500]) };
const dFlat = gravityWaveDrag(flat, 0, 5, 0, 0, 0.005, {}), dCalm = gravityWaveDrag(hillHigh, 0, 0, 0, 0, 0.005, {});
const dLow = gravityWaveDrag(hillLow, 0, 2, 0, 0, 0.005, {}), dHigh = gravityWaveDrag(hillHigh, 0, 2, 0, 0, 0.005, {});
const dFast = gravityWaveDrag(hillHigh, 0, 20, 0, 0, 0.005, {});
ok(dFlat.decayFraction === 0 && dCalm.decayFraction === 0, 'gravity-wave drag vanishes over flat terrain and in calm wind');
ok(dHigh.decayFraction > dLow.decayFraction && dFast.decayFraction >= dHigh.decayFraction &&
  dFast.decayFraction <= 0.3, 'drag increases with obstacle height and wind, bounded for stability');
const refP = columnPressureProfile(101325), lowP = columnPressureProfile(50000);
const maxPdiff = Math.max(...refP.p.map((v, k) => Math.abs(v - [26250, 40000, 55000, 68750, 79500, 87500, 94000, 99162.5][k])));
ok(maxPdiff < 1e-6 && lowP.surfacePressurePa === 50000 && lowP.p[NLEV - 1] < 50000, 'SBM pressure profile reproduces reference levels and scales bottom to surface pressure');
ok(lowP.p[0] < lowP.p[NLEV - 1] && lowP.dp.every(v => v > 0) && near(lowP.dp.reduce((a, b) => a + b, 0), 50000 - lowP.ph[0], 1e-6), '8-level column has monotone pressures and layer thicknesses summing to column mass');
const stateP = makePressureState(2, new Float32Array([50000, 101325]));
ok(near(stateP.ph[NLEV - 1][0], 47865.778, 1e-2) && near(stateP.p[NLEV - 1][1], 99162.5, 1e-3), 'per-column pressure state carries terrain-adjusted levels into the kernel');
ok(Math.abs(qsatColumn8(20, 50000) - qsatColumn8(20, 101325)) > 0.01 &&
  makeColumn8(20, 30, 50000).p[NLEV - 1] < makeColumn8(20, 30).p[NLEV - 1], 'lower surface pressure changes column saturation and lowers pressure levels');

console.log('[4] monthly water/energy closure with mountain mode on and off');
const W = 48, H = 24, N = W * H;
const elev = new Float32Array(N), lf = new Float32Array(N);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = y * W + x, lon = x / W * 2 * Math.PI, lat = y / H * Math.PI;
  const ocean = Math.cos(lon * 3 + lat * 2) < -0.15;
  elev[i] = ocean ? -2000 : 300 + 2600 * Math.pow(Math.max(0, Math.sin(lon * 2) * Math.sin(lat)), 2);
  lf[i] = ocean ? 0 : 1;
}
const params = {
  insolation: 1, tilt: 23.4, spin: 1, retrograde: false, gravity: 1, pressure: 1,
  greenhouse: 0.68, monsoon: 1, current: 1, tidalLock: false, eddyMoistureK: 8000,
  sstFluxDriven: true, monthlyCouplingIterations: 1, monthlyCouplingTolK: 0.1, monthlyCouplingRelax: 0.35,
};
const worldOn = M.generateWorldFromElevation({ ...params, mountainsEnabled: true }, 'mtn-test', elev, lf, false, W, H);
const on = runMonthlyClimate(worldOn, { ...params, mountainsEnabled: true });
for (const name of ['waterBudget', 'soilBudget', 'snowBudget', 'lakeBudget', 'routingBudget', 'saltBudget', 'sstEnergyBudget']) {
  ok(on[name].passed === true, `mountain-enabled ${name} closes (${on[name].maxAbsResidualMm ?? on[name].maxAbsResidualJm2 ?? on[name].maxAbsResidual})`);
}
const md = on.mountainDiagnostics;
ok(md.enabled && md.pressure.perColumnSigmaPressure && md.pressure.columnsAdjusted === N &&
  md.pressure.surfacePressureMinPa < md.pressure.surfacePressureMaxPa &&
  md.pressure.sbmBottomLevelMinPa < md.pressure.sbmBottomLevelMaxPa, 'mountain mode adapts all 8-level columns to terrain surface pressure');
ok(md.snow.annualSnowfallMm > 0 && md.snow.annualSnowmeltMm > 0 && md.snow.peakStorageMm > 0 &&
  md.snow.meanCoverOverLand > 0 && md.snow.meanCoverOverLand <= 1, 'snow storage accumulates, melts and drives nonzero albedo cover');
ok(md.orographic.annualPrecipMm > 0 && md.orographic.fractionOfTotalPrecip > 0 &&
  md.orographic.rainShadowSuppressedMm > 0, 'orographic moisture sink and lee suppression are active in the water-closed run');
ok(md.drag.meanMonthlyDecayFraction > 0 && md.drag.meanMonthlyDecayFraction < 0.15 && md.drag.maxMonthlyDecayFraction <= 0.3,
  'Froude drag produces a nonzero but bounded monthly wind decay');
let finiteOceanSalinity = true, minSal = Infinity;
for (let m = 0; m < 12; m++) for (let i = 0; i < N; i++) if (worldOn.ocean[i]) {
  const s = on.salinityMonthly[m][i]; if (!Number.isFinite(s) || s < 20) finiteOceanSalinity = false; if (s < minSal) minSal = s;
}
ok(finiteOceanSalinity, 'salinity tracer remains finite and above 20 PSU in every ocean cell (min ' + minSal.toFixed(2) + ')');
const worldOff = M.generateWorldFromElevation({ ...params, mountainsEnabled: false }, 'mtn-test-off', elev, lf, false, W, H);
const offRes = runMonthlyClimate(worldOff, { ...params, mountainsEnabled: false });
ok(['waterBudget', 'soilBudget', 'snowBudget', 'lakeBudget', 'routingBudget', 'saltBudget', 'sstEnergyBudget'].every(k => offRes[k].passed) &&
  !offRes.mountainDiagnostics.enabled && offRes.mountainDiagnostics.pressure.columnsAdjusted === 0 &&
  sum(offRes.snowStorage) === 0, 'mountainsEnabled=false leaves the optional mountain branch off while budgets remain closed');

console.log(`All ${passed} mountain physics checks passed.`);
