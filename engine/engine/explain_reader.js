// -*- coding: utf-8 -*-
// Read-only point explanation from an existing Contract v1.0 climate_output.
// No climate simulation, model construction or file writes are performed here.
'use strict';
const fs = require('fs');
const path = require('path');
const M = require('./model.js');

function unavailable(reason, lon, lat, extra) {
  return Object.assign({ available: false, reason, lon, lat }, extra || {});
}
function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return -1; }
}
function parseFloatArray(buf, count) {
  const a = new Float32Array(count);
  for (let i = 0; i < count; i++) a[i] = buf.readFloatLE(i * 4);
  return a;
}
function readMonthlyCell(file, N, i) {
  const fd = fs.openSync(file, 'r'), one = Buffer.allocUnsafe(4), out = new Array(12);
  try {
    for (let m = 0; m < 12; m++) {
      fs.readSync(fd, one, 0, 4, (m * N + i) * 4);
      out[m] = one.readFloatLE(0);
    }
  } finally { fs.closeSync(fd); }
  return out;
}
function windName(u, v) {
  if (!Number.isFinite(u) || !Number.isFinite(v)) return '静风';
  const sp = Math.hypot(u, v);
  if (sp < 0.15) return '静风';
  const ang = (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360;
  const dirs = ['北风', '东北风', '东风', '东南风', '南风', '西南风', '西风', '西北风'];
  return `${dirs[Math.floor((ang + 22.5) / 45) % 8]} ${sp.toFixed(1)} m/s`;
}
const round = (v, n = 2) => Number.isFinite(v) ? Number(v.toFixed(n)) : null;

/**
 * Build a payload without touching the output directory.
 * Required outputs: monthly temperature, precipitation, u/v wind and salinity.
 * Soil moisture, elevation and land fraction are read from the project if valid.
 */
function readExplain(projectDir, outDir, lon, lat) {
  const t0 = process.hrtime.bigint();
  const projectFile = path.join(projectDir, 'project.json');
  let project;
  try { project = JSON.parse(fs.readFileSync(projectFile, 'utf8')); }
  catch { return unavailable('project_unreadable', lon, lat); }
  const grid = project.grids && project.grids.engine;
  if (!grid) return unavailable('project_grid_missing', lon, lat);
  const W = Number(grid.width), H = Number(grid.height), N = W * H;
  if (!Number.isInteger(W) || !Number.isInteger(H) || W < 1 || H < 1) return unavailable('project_grid_invalid', lon, lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return unavailable('lon_lat_required', lon, lat);

  const metaPath = path.join(outDir, 'climate_meta.json');
  if (fileSize(metaPath) < 0) return unavailable('climate_output_missing', lon, lat);
  let meta;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); }
  catch { return unavailable('climate_meta_unreadable', lon, lat); }
  if (!meta.engine_grid || meta.engine_grid.width !== W || meta.engine_grid.height !== H || meta.months !== 12) {
    return unavailable('climate_meta_mismatch', lon, lat);
  }
  const monthlyNames = ['temp_monthly_c.bin', 'precip_monthly_mm.bin', 'wind_u_monthly.bin', 'wind_v_monthly.bin'];
  for (const name of monthlyNames) {
    const file = path.join(outDir, name);
    if (fileSize(file) !== 12 * N * 4) return unavailable('climate_output_missing', lon, lat, { missing: name });
  }
  const salFile = path.join(outDir, 'salinity_psu.bin');
  if (fileSize(salFile) !== N * 4) return unavailable('climate_output_missing', lon, lat, { missing: 'salinity_psu.bin' });
  const demRel = grid.dem_path || 'dem_engine.bin';
  const demFile = path.resolve(projectDir, demRel);
  if (fileSize(demFile) !== N * 4) return unavailable('project_input_missing', lon, lat, { missing: demRel });

  const rawLon = Number(lon), rawLat = Number(lat);
  const lonN = ((rawLon + 180) % 360 + 360) % 360 - 180;
  const latN = Math.max(-89.999999, Math.min(89.999999, rawLat));
  const x = Math.min(W - 1, Math.max(0, Math.floor((lonN + 180) / 360 * W)));
  const y = Math.min(H - 1, Math.max(0, Math.floor((90 - latN) / 180 * H)));
  const i = y * W + x;

  const salBuf = fs.readFileSync(salFile);
  const salinity = salBuf.readFloatLE(i * 4);
  const isOcean = Number.isFinite(salinity);
  const elev = parseFloatArray(fs.readFileSync(demFile), N);
  const f32 = () => new Float32Array(N);
  const world = {
    W, H, N, elev, ocean: new Uint8Array(N), params: {
      tidalLock: !!((project.planet_params || {}).tidal_locked),
      gravity: Number((project.planet_params || {}).gravity_g ?? 1),
      pressure: Number((project.planet_params || {}).surface_pressure_atm ?? 1),
    },
    tempAnnualC: f32(), tempJulC: f32(), tempJanC: f32(),
    tempAnnual: f32(), tempJul: f32(), tempJan: f32(),
    precipAnnual: f32(), precipJul: f32(), precipJan: f32(),
    windAnnualU: f32(), windAnnualV: f32(), windJulU: f32(), windJanU: f32(),
    windJulV: f32(), windJanV: f32(),
    currentTempAnomaly: f32(), sstAnnualC: f32(),
  };
  world.ocean[i] = isOcean ? 1 : 0;

  const monthlyTemp = readMonthlyCell(path.join(outDir, 'temp_monthly_c.bin'), N, i);
  const monthlyPrecip = readMonthlyCell(path.join(outDir, 'precip_monthly_mm.bin'), N, i);
  const monthlyWindU = readMonthlyCell(path.join(outDir, 'wind_u_monthly.bin'), N, i);
  const monthlyWindV = readMonthlyCell(path.join(outDir, 'wind_v_monthly.bin'), N, i);
  let sumT = 0, sumP = 0, sumU = 0, sumV = 0;
  for (let m = 0; m < 12; m++) {
    const t = monthlyTemp[m], p = monthlyPrecip[m], u = monthlyWindU[m], v = monthlyWindV[m];
    sumT += t; sumP += p; sumU += u; sumV += v;
  }
  const tMean = sumT / 12, pMean = sumP / 12, uMean = sumU / 12, vMean = sumV / 12;
  world.tempAnnualC[i] = tMean; world.tempJanC[i] = monthlyTemp[0]; world.tempJulC[i] = monthlyTemp[6];
  world.tempAnnual[i] = tMean + 273.15; world.tempJan[i] = monthlyTemp[0] + 273.15; world.tempJul[i] = monthlyTemp[6] + 273.15;
  world.precipAnnual[i] = pMean; world.precipJan[i] = monthlyPrecip[0]; world.precipJul[i] = monthlyPrecip[6];
  world.windAnnualU[i] = uMean; world.windAnnualV[i] = vMean;
  world.windJanU[i] = monthlyWindU[0]; world.windJanV[i] = monthlyWindV[0];
  world.windJulU[i] = monthlyWindU[6]; world.windJulV[i] = monthlyWindV[6];
  if (isOcean) world.sstAnnualC[i] = tMean;

  let soilMean = null;
  const soilFile = path.join(outDir, 'soil_moisture.bin');
  if (fileSize(soilFile) === 12 * N * 4) {
    const soil = readMonthlyCell(soilFile, N, i);
    soilMean = round(soil.reduce((a, b) => a + b, 0) / 12, 3);
  }
  const reasons = M.explainCell(world, i, 'annual');
  const annualTemp = round(tMean, 2), annualPrecip = round(sumP, 1);
  const winterWind = windName(monthlyWindU[0], monthlyWindV[0]);
  const summerWind = windName(monthlyWindU[6], monthlyWindV[6]);
  const hasOro = reasons.find(s => s.includes('迎风坡'));
  const hasShadow = reasons.find(s => s.includes('背风坡'));
  const rainShadow = isOcean ? '不适用（海面）' : (hasShadow || hasOro || '未判为显著迎风/背风地形雨影');
  const oceanDistance = isOcean ? '海面格；SST 与洋流由 uuz 计算' : '陆地格；海陆热力与水分影响已计入气候场';
  const explanation = `${isOcean ? '海面' : '陆地'}格：年均温 ${annualTemp.toFixed(1)}°C，年降水 ${annualPrecip.toFixed(0)} mm。` +
    (reasons.length ? reasons.join('；') + '。' : '未识别到显著地形或气候异常。');
  const elapsed = Number(process.hrtime.bigint() - t0) / 1e6;
  return {
    available: true, source: 'uuz-explain', lon: round(lonN, 4), lat: round(rawLat, 4), pixel: [x, y],
    surface: isOcean ? '海洋' : '陆地', is_ocean: isOcean,
    annual_temp_c: annualTemp, coldest_month_c: round(Math.min(...monthlyTemp), 2),
    hottest_month_c: round(Math.max(...monthlyTemp), 2), annual_precip_mm: annualPrecip,
    monthly_temp_c: monthlyTemp.map(v => round(v, 2)), monthly_precip_mm: monthlyPrecip.map(v => round(v, 1)),
    winter_wind: winterWind, summer_wind: summerWind,
    ocean_distance_note: oceanDistance, rain_shadow: rainShadow,
    soil_moisture: isOcean ? null : soilMean, explanation, reasons,
    geo_grid: [W, H], elapsed_ms: round(elapsed, 3),
  };
}

module.exports = { readExplain, windName };
