// -*- coding: utf-8 -*-
// Terrain-aware mountain physics for the monthly climate core.
//
// This is a physically based candidate parameterisation, not an Earth-fitted
// climate correction.  Terrain comes from the world state; the Earth elevation
// sample is used separately for belt geometry calibration.
'use strict';

const { qsat } = require('./betts_miller.js');
const RD = 287.05, RV = 461.5, CP = 1004.0, G0 = 9.80665, LV = 2.5e6;
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const num = (v, d) => Number.isFinite(Number(v)) ? Number(v) : d;

function atmosphereParams(params = {}) {
  return {
    gravity: Math.max(0.2, num(params.gravity, 1)),
    pressureAtm: Math.max(0.2, num(params.pressure, 1)),
    gasConstant: Math.max(100, num(params.airGasConstant, RD)),
    cp: Math.max(300, num(params.dryAirCp, CP)),
    meanTemperatureK: Math.max(150, num(params.meanAtmosphereTemperatureK, 288.15)),
  };
}

/**
 * Build static geometry. surfacePressurePa is the hydrostatic surface pressure
 * for every column (sea-level pressure scaled by world gravity/composition).
 * The SBM pressure grid and the moisture saturation terms consume this field.
 */
function buildMountainGeometry(world, opts = {}) {
  const N = world.N;
  const params = opts.params || opts;
  const atmo = atmosphereParams(params);
  const scaleHeightM = atmo.gasConstant * atmo.meanTemperatureK / (G0 * atmo.gravity);
  const referencePressurePa = 101325 * atmo.pressureAtm;
  const bands = opts.bands || null;
  const mask = new Uint8Array(N);
  const threshold = Math.max(0, num(opts.mountainThresholdM, 1000));
  if (opts.mountainMask) mask.set(opts.mountainMask);
  else for (let i = 0; i < N; i++) mask[i] = (!world.ocean[i] && world.elev[i] >= threshold) ? 1 : 0;
  const surfacePressurePa = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    surfacePressurePa[i] = referencePressurePa * Math.exp(-Math.max(0, world.elev[i]) / scaleHeightM);
  }
  return {
    elevation: world.elev, ocean: world.ocean, landFraction: world.landFraction || null,
    bands, ridgeDistance: opts.ridgeDistance || null,
    slopeX: opts.slopeX || null, slopeY: opts.slopeY || null,
    mountainMask: mask, surfacePressurePa, referencePressurePa, seaLevelPressurePa: referencePressurePa,
    atmosphereScaleHeightM: scaleHeightM, earthCalibration: !!opts.earthCalibration,
  };
}

function emptyTendencies(N) {
  return {
    dT_lapse: new Float32Array(N), dT_albedo: new Float32Array(N),
    dq_rainShadow: new Float32Array(N),
    dP_orographic: new Float32Array(N), dSnow: new Float32Array(N),
    dSnowCover: new Float32Array(N), dSoilWater: new Float32Array(N),
    dMomentumU: new Float32Array(N), dMomentumV: new Float32Array(N),
    dCloud: new Float32Array(N), dPW: new Float32Array(N),
    diagnostics: { enabled: false, calibrated: false, method: 'disabled' },
  };
}

/** Dry and saturated lapse rates (K/m) from this world's g, cp and moisture. */
function lapseRates(TK, q, params = {}) {
  const atmo = atmosphereParams(params);
  const g = G0 * atmo.gravity;
  const T = Math.max(150, num(TK, 288.15));
  const qv = Math.max(0, num(q, 0));
  const dry = g / atmo.cp;
  // First law along a pseudo-adiabat, dT/dln(p).  Convert to dT/dz with the
  // hydrostatic relation.  q=0 recovers the dry adiabatic lapse rate.
  const a = (atmo.gasConstant / atmo.cp) * T + (LV / atmo.cp) * qv;
  const b = (LV * LV * qv) / (atmo.cp * RV * T * T);
  const moistRaw = (a / (1 + b)) * g / (atmo.gasConstant * T);
  return { dry, moist: clamp(moistRaw, 0.0005, dry) };
}

/** Temperature threshold for snow/rain partitioning (Celsius, linear mix). */
function snowFractionAt(Tc, params = {}) {
  const transition = Math.max(0.1, num(params.snowRainTransitionC, 4));
  return clamp((transition - num(Tc, 0)) / transition, 0, 1);
}

function snowCoverFromStorage(storageMm, params = {}) {
  const scale = Math.max(0.1, num(params.snowCoverScaleMm, 20));
  return clamp(1 - Math.exp(-Math.max(0, num(storageMm, 0)) / scale), 0, 1);
}

function snowMeltPotential(storageMm, Tc, dtDays, params = {}) {
  const snow = Math.max(0, num(storageMm, 0));
  const T = Math.max(0, num(Tc, 0));
  if (snow <= 0 || T <= 0) return 0;
  const factor = Math.max(0, num(params.snowMeltMmPerDayK, 3.5));
  return Math.min(snow, factor * T * Math.max(0, dtDays));
}

/**
 * Moisture-scale depth for saturated lapse. Clausius-Clapeyron gives the
 * e-folding depth of saturated vapour under adiabatic lifting.  This is the
 * denominator that converts upward moisture flux (PW * u.grad(z), kg m-1 s-1)
 * into a condensate sink (kg m-2 s-1); it is not a precipitation multiplier.
 */
function moistureScaleHeightM(Tc, params = {}) {
  const atmo = atmosphereParams(params);
  const T = Math.max(180, num(Tc, 15) + 273.15);
  const ps = 101325 * atmo.pressureAtm;
  const qs = qsat(T, ps);
  const rates = lapseRates(T, qs, params);
  return clamp(RV * T * T / (LV * Math.max(0.0005, rates.moist)), 600, 6000);
}

/**
 * Mass-closed orographic precipitation amount (mm) for a column over dtDays.
 * Only ascending flow (u.grad z > 0) removes water.  Water vapour is depleted
 * exponentially along the lifted air path, so the same PW cannot rain twice
 * and the amount is strictly bounded by the available column moisture.
 */
function orographicPrecipitationAmount(geometry, i, pw, u, v, Tc, isOcean, dtDays, params = {}) {
  const sx = geometry.slopeX ? geometry.slopeX[i] : null;
  const sy = geometry.slopeY ? geometry.slopeY[i] : null;
  if (sx === null || sy === null) return 0;
  const lift = num(u, 0) * sx + num(v, 0) * sy; // terrain-following upward velocity, m/s
  const water = Math.max(0, num(pw, 0));
  if (lift <= 0 || water <= 0 || !(dtDays > 0)) return 0;
  const scale = clamp(num(params.oroScale, 1), 0, 4);
  if (scale <= 0) return 0;
  const eta = Math.max(0, num(params.orographicEfficiency, 0.20)) * scale *
    (isOcean ? Math.max(0, num(params.orographicOceanEfficiencyFactor, 0.35)) : 1);
  if (eta <= 0) return 0;
  const H = moistureScaleHeightM(Tc, params);
  const exponent = eta * lift * dtDays * 86400 / H;
  return water * (1 - Math.exp(-exponent));
}

/**
 * Lee-side subsidence suppression for large-scale condensation.  Descending
 * air is warmed relative to the terrain-following parcel; the existing PW is
 * intentionally NOT destroyed (that would break the atmospheric budget).
 * Instead its saturation excess is suppressed, so the moisture survives and
 * can rain again only after advection/evaporation, producing a rain shadow.
 */
function rainShadowFactor(geometry, i, u, v, Tc, dtDays, params = {}) {
  const sx = geometry.slopeX ? geometry.slopeX[i] : null;
  const sy = geometry.slopeY ? geometry.slopeY[i] : null;
  if (sx === null || sy === null) return 1;
  const lift = num(u, 0) * sx + num(v, 0) * sy;
  if (lift >= 0) return 1;
  const H = moistureScaleHeightM(Tc, params);
  const strength = Math.max(0, num(params.rainShadowEfficiency, 1));
  const exponent = strength * (-lift) * Math.max(0, num(dtDays, 0)) * 86400 / H;
  return clamp(Math.exp(-exponent), Math.max(0, num(params.rainShadowMin, 0.02)), 1);
}

/**
 * Surface gravity-wave + low-Froude-number blocking drag.
 *
 * Fr = U/(N h), with N from the local dry/moist static stability and the
 * world's gravity.  Subcritical flow (Fr < 1) additionally excites blocked
 * flow.  The wave-stress saturation depth is min(h, U/N).  The returned
 * decayFraction is the fraction of wind removed over dtDays.  Dimensionless
 * coefficients are explicit model parameters, not hidden Earth corrections.
 */
function gravityWaveDrag(geometry, i, u, v, Tc, q, params = {}, dtDays = 365.25 / 12) {
  const h = Math.max(0, num(geometry.elevation && geometry.elevation[i], 0));
  const speed = Math.hypot(num(u, 0), num(v, 0));
  if (h <= 0 || speed <= 0.1) return { decayFraction: 0, blockingFraction: 0, froude: 0, buoyancyFrequency: 0 };
  const atmo = atmosphereParams(params);
  const g = G0 * atmo.gravity;
  const TK = Math.max(180, num(Tc, 15) + 273.15);
  const p = Math.max(1000, num(geometry.surfacePressurePa && geometry.surfacePressurePa[i], 101325 * atmo.pressureAtm));
  const qv = Math.max(0, num(q, 0.7 * qsat(TK, p)));
  const rates = lapseRates(TK, qv, params);
  // Environmental stability relative to a lapse typical of a baroclinic
  // troposphere; moist static stability is the limiting case for the dry term.
  const envLapse = 0.0065 * Math.pow(atmo.gravity, 0.85) * Math.pow(atmo.pressureAtm, 0.1);
  const stabilityDiff = Math.max(rates.dry - rates.moist, rates.dry - envLapse, 1e-7);
  const N = Math.sqrt((g / TK) * stabilityDiff);
  const hCap = Math.min(h, Math.max(100, num(params.mountainDragDepthM, 3000)));
  const froude = speed / Math.max(1e-9, N * hCap);
  const blocking = clamp(1 - froude, 0, 1);
  const H = Math.max(1000, num(geometry.atmosphereScaleHeightM,
    atmo.gasConstant * atmo.meanTemperatureK / g));
  // Saturated wave amplitude for supercritical flow is limited to U/N.
  const hEff = Math.min(hCap, speed / Math.max(1e-9, N));
  // Initial physical-scale coefficients (not an Earth wind-fit): with
  // U=2 m/s and h=2 km they remove a few percent of momentum per month.
  const waveRatePerSec = Math.max(0, num(params.gravityWaveDragCoeff, 2e-8)) * N * hEff * hEff / H;
  const blockRatePerSec = blocking * Math.max(0, num(params.gravityWaveBlockingCoeffPerDay, 0.0012)) / 86400;
  const totalRate = Math.max(0, waveRatePerSec + blockRatePerSec);
  const cap = clamp(num(params.mountainMaxWindDragFraction, 0.30), 0, 0.9);
  const decayFraction = clamp(1 - Math.exp(-totalRate * Math.max(0, dtDays) * 86400), 0, cap);
  return { decayFraction, blockingFraction: blocking, froude, buoyancyFrequency: N };
}

/**
 * One month of adiabatic/lapse, snow-cover albedo, cloud, wave drag and a
 * diagnostic moisture tendency.  The host applies the water tendency per
 * substep through orographicPrecipitationAmount() so the atmospheric budget
 * remains exact; the values here use the supplied PW/precip snapshots.
 *
 * Units: dT_lapse/dT_albedo K, dMomentumU/V m/s, dCloud fraction,
 * dP_orographic/dSnow mm per call, dPW=-dP_orographic mm.
 */
function stepMountainPhysics(geometry, inputFields, params = {}) {
  const N = geometry.elevation.length;
  const out = emptyTendencies(N);
  if (params.mountainsEnabled !== true) return out;
  out.diagnostics.enabled = true;
  out.diagnostics.calibrated = false;
  out.diagnostics.method = 'mass-closed upslope-PW sink + prognostic snow + Froude gravity-wave drag';
  const dtDays = Math.max(0.01, num(params.mountainStepDays, 365.25 / 12));
  const lapseFraction = clamp(num(params.mountainLapseFraction, 0.12), 0, 1);
  const lapseRefH = Math.max(0, num(params.mountainLapseRefM, 500));
  const albedoK = Math.max(0, num(params.snowAlbedoForcingK, 1.2));
  const p0 = Math.max(1000, num(geometry.seaLevelPressurePa, 101325));
  for (let i = 0; i < N; i++) {
    if (geometry.ocean[i]) continue;
    const h = Math.max(0, geometry.elevation[i]);
    const Tc = inputFields.T ? inputFields.T[i] : 15;
    const Tk = Math.max(180, Tc + 273.15);
    const ps = Math.max(1000, geometry.surfacePressurePa[i]);
    const qIn = inputFields.q ? inputFields.q[i] : 0.7 * qsat(Tk, ps);
    const qv = Math.max(0, Math.min(num(qIn, 0), qsat(Tk, ps)));
    const rates = lapseRates(Tk, qv, params);
    const storage = Math.max(0, num(inputFields.snowStorage && inputFields.snowStorage[i], 0));
    const cover = inputFields.snowCover
      ? clamp(inputFields.snowCover[i], 0, 1)
      : snowCoverFromStorage(storage, params);

    // The host's temperature already contains the resolved environmental
    // lapse.  This term adds only the calibrated unresolved sub-grid lapse.
    out.dT_lapse[i] = -rates.moist * lapseFraction * Math.max(0, h - lapseRefH);
    out.dT_albedo[i] = -albedoK * cover;
    out.dT_lapse[i] += out.dT_albedo[i];
    out.dSnowCover[i] = cover;
    out.dCloud[i] = 0.04 * Math.min(1, h / 4000) * clamp(ps / p0, 0, 1);

    if (inputFields.precip) {
      const precip = Math.max(0, num(inputFields.precip[i], 0));
      out.dSnow[i] = precip * snowFractionAt(Tc, params) - snowMeltPotential(storage, Tc, dtDays, params);
    }

    const drag = gravityWaveDrag(geometry, i, inputFields.u ? inputFields.u[i] : 0,
      inputFields.v ? inputFields.v[i] : 0, Tc, qv, params, dtDays);
    const u = inputFields.u ? inputFields.u[i] : 0, v = inputFields.v ? inputFields.v[i] : 0;
    out.dMomentumU[i] = -drag.decayFraction * u;
    out.dMomentumV[i] = -drag.decayFraction * v;

    if (inputFields.PW) {
      const amount = orographicPrecipitationAmount(geometry, i, inputFields.PW[i], u, v, Tc,
        false, dtDays, params);
      out.dP_orographic[i] = amount;
      out.dPW[i] = -amount;
      // Column-mean specific-humidity equivalent of the vapour sink.
      out.dq_rainShadow[i] = -amount * (G0 * atmosphereParams(params).gravity) / ps;
    }
  }
  out.diagnostics.lapseFraction = lapseFraction;
  out.diagnostics.orographicSinkEqualsPrecip = true;
  return out;
}

/**
 * Backwards-compatible rate helper used by older diagnostics and direct
 * callers.  It now evaluates the same mass-limited closure, in mm/day, and
 * never returns an unbounded additive precipitation multiplier.
 */
function orographicRate(geometry, i, pw, u, v, isOcean, params = {}) {
  const days = Math.max(0.01, num(params.rateDays, 1));
  const Tc = num(params.temperatureC, 15);
  return orographicPrecipitationAmount(geometry, i, pw, u, v, Tc, isOcean, days, params) / days;
}

module.exports = {
  buildMountainGeometry, stepMountainPhysics, emptyTendencies, orographicRate,
  orographicPrecipitationAmount, rainShadowFactor, gravityWaveDrag, lapseRates,
  snowFractionAt, snowCoverFromStorage, snowMeltPotential, moistureScaleHeightM,
  atmosphereParams,
};
