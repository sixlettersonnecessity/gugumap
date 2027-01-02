#!/usr/bin/env node
// uuz P1 headless physics engine — GEO-CONTRACT-001 v1.0
'use strict';
const fs = require('fs');
const path = require('path');
const M = require('./engine/model.js');
const { runMonthlyClimate } = require('./engine/monthly_core.js');
const VERSION = require('./package.json').version;
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;

function args() {
  const a = process.argv.slice(2); const o = {};
  for (let i = 0; i < a.length; i++) if (a[i] === '--project') o.project = a[++i]; else if (a[i] === '--out') o.out = a[++i];
  if (!o.project) throw new Error('usage: node engine_cli.js --project <project_dir> --out <project_dir>/climate_output');
  return o;
}
function atomicWrite(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, buf); fs.renameSync(tmp, file);
}
function readFloat(file, count, optional = false) {
  if (!fs.existsSync(file)) { if (optional) return null; throw new Error('missing ' + file); }
  const b = fs.readFileSync(file); if (b.length !== count * 4) throw new Error(`${path.basename(file)}: expected ${count * 4} bytes, got ${b.length}`);
  const a = new Float32Array(count); for (let i = 0; i < count; i++) a[i] = b.readFloatLE(i * 4); return a;
}
function writeF32(file, arr) { const b = Buffer.alloc(arr.length * 4); for (let i = 0; i < arr.length; i++) b.writeFloatLE(Number.isFinite(arr[i]) ? arr[i] : NaN, i * 4); atomicWrite(file, b); }
function bilin2(arr, W, H, lon, lat) {
  const fx = ((lon + 180) / 360 * W - 0.5 + W) % W, fy = clamp((90 - lat) / 180 * H - 0.5, 0, H - 1);
  const x0 = Math.floor(fx), x1 = (x0 + 1) % W, y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1), tx = fx - x0, ty = fy - y0;
  return (arr[y0 * W + x0] * (1 - tx) + arr[y0 * W + x1] * tx) * (1 - ty) + (arr[y1 * W + x0] * (1 - tx) + arr[y1 * W + x1] * tx) * ty;
}
function rasterRivers(file, W, H) {
  const mask = new Float32Array(W * H); let count = 0;
  if (!file || !fs.existsSync(file)) return { mask, count };
  let doc; try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { mask, count }; }
  const feats = doc.features || [];
  for (const f of feats) {
    const g = f.geometry || {}; const lines = g.type === 'MultiLineString' ? g.coordinates : (g.type === 'LineString' ? [g.coordinates] : []);
    const p = f.properties || {}; const w = (Number(p.tier) === 1 ? 1 : Number(p.tier) === 2 ? 0.6 : 0.3) * Math.max(0.2, Number(p.width_scale) || 1);
    for (const line of lines) for (let k = 0; k + 1 < line.length; k++) {
      const a = line[k], b = line[k + 1]; const dist = Math.hypot((b[0] - a[0]) * Math.cos((a[1] + b[1]) * Math.PI / 360), b[1] - a[1]);
      const n = Math.max(1, Math.ceil(dist / 0.15));
      for (let s = 0; s <= n; s++) {
        const lon = a[0] + (b[0] - a[0]) * s / n, lat = a[1] + (b[1] - a[1]) * s / n;
        const x = Math.floor(((lon + 180) / 360) * W), y = Math.floor(((90 - lat) / 180) * H);
        if (x >= 0 && x < W && y >= 0 && y < H) { mask[y * W + x] = Math.max(mask[y * W + x], w); count++; }
      }
    }
  }
  return { mask, count };
}
function diffuseOcean(mask, W, H, passes = 3) {
  const a = Float32Array.from(mask), b = new Float32Array(W * H);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, xm = (x + W - 1) % W, xp = (x + 1) % W, yn = Math.max(0, y - 1), yp = Math.min(H - 1, y + 1);
      b[i] = (a[i] * 2 + a[y * W + xm] + a[y * W + xp] + a[yn * W + x] + a[yp * W + x]) / 6;
    }
    a.set(b);
  }
  return a;
}

function main() {
  const opt = args(); const projectDir = path.resolve(opt.project); const outDir = path.resolve(opt.out || path.join(projectDir, 'climate_output'));
  const project = JSON.parse(fs.readFileSync(path.join(projectDir, 'project.json'), 'utf8'));
  if (project.schema_version !== 'geoeditor-project-v1.0') throw new Error('unsupported schema_version');
  const grid = project.grids && project.grids.engine; if (!grid) throw new Error('project.grids.engine missing');
  const W = Number(grid.width), HH = Number(grid.height), N = W * HH;
  if (!Number.isInteger(W) || !Number.isInteger(HH) || W < 2 || HH < 1) throw new Error('bad engine grid');
  const elevPath = path.resolve(projectDir, grid.dem_path || 'dem_engine.bin');
  const elev = readFloat(elevPath, N); const landFrac = readFloat(path.resolve(projectDir, grid.land_fraction_path || 'land_fraction_engine.bin'), N, true);
  if (landFrac) for (let i = 0; i < N; i++) { if (landFrac[i] === 0 && elev[i] > 0) elev[i] = -1; else if (landFrac[i] === 1 && elev[i] <= 0) elev[i] = 1; }
  const pp = project.planet_params || {};
  const params = {
    insolation: pp.insolation_scale ?? 1, tilt: pp.axial_tilt_deg ?? 23.4, spin: pp.rotation_rate ?? 1,
    retrograde: !!pp.retrograde, gravity: pp.gravity_g ?? 1, pressure: pp.surface_pressure_atm ?? 1,
    greenhouse: pp.greenhouse_scale ?? 0.68, monsoon: pp.monsoon_strength ?? 1, current: pp.current_strength ?? 1,
    tidalLock: !!pp.tidal_locked
    ,eddyMoistureK: Number.isFinite(Number(pp.eddy_moisture_k)) ? Number(pp.eddy_moisture_k) : 8000
    ,sstFluxDriven: process.env.UUZ_SST_FLUX_DRIVEN === '1'
    ,earthPreset: process.env.UUZ_EARTH_PRESET === '1'
    ,oceanHeatDiffusivity: process.env.UUZ_D_EFF !== undefined ? Number(process.env.UUZ_D_EFF) : undefined
    ,legacyOceanEvap: process.env.UUZ_LEGACY_EOCEAN === '1'
    ,oroScale: process.env.UUZ_ORO_SCALE !== undefined ? Number(process.env.UUZ_ORO_SCALE) : 1
    ,mountainsEnabled: process.env.UUZ_MOUNTAINS === '1'
  };
  const t0 = Date.now();
  const world = M.generateWorldFromElevation(params, project.project_name || 'project', elev, null, false, W, HH);
  const monthly = runMonthlyClimate(world, params);
  // --- Manual vector river -> soil moisture + estuarine salinity plume ---
  const inputs = project.inputs || {};
  const rr = rasterRivers(inputs.rivers_path ? path.resolve(projectDir, inputs.rivers_path) : null, W, HH);
  const fmask = diffuseOcean(rr.mask, W, HH, 2);
  const soilFactor = new Float32Array(N), runoff = new Float32Array(N);
  for (let i = 0; i < N; i++) { runoff[i] = clamp(rr.mask[i] + 0.55 * fmask[i], 0, 1); soilFactor[i] = 1 + 0.55 * runoff[i]; }
  let coupled = rr.count > 0;
  // modify annual/seasonal soil wetness copies and ocean salinity plume
  const soilAnn = Float32Array.from(world.soilWetAnnual || new Float32Array(N));
  const soilJul = Float32Array.from(world.soilWetJul || soilAnn);
  const soilJan = Float32Array.from(world.soilWetJan || soilAnn);
  // Some dry/imported terrains have no bucket wetness yet; derive a bounded moisture
  // index from precipitation so rivers always have a physical soil reservoir to boost.
  let soilMax = 0; for (let i = 0; i < N; i++) if (!world.ocean[i] && soilAnn[i] > soilMax) soilMax = soilAnn[i];
  if (soilMax < 1e-6) for (let i = 0; i < N; i++) if (!world.ocean[i]) { soilAnn[i] = clamp(world.precipAnnual[i] / (world.precipAnnual[i] + 600), 0, 1); soilJul[i] = clamp(world.precipJul[i] / (world.precipJul[i] + 600), 0, 1); soilJan[i] = clamp(world.precipJan[i] / (world.precipJan[i] + 600), 0, 1); }
  for (let i = 0; i < N; i++) if (!world.ocean[i]) {
    if (!Number.isFinite(soilAnn[i])) soilAnn[i] = 0.2;
    if (!Number.isFinite(soilJul[i])) soilJul[i] = 0.2;
    if (!Number.isFinite(soilJan[i])) soilJan[i] = 0.2;
  }
  const sal = Float32Array.from(world.salinity || new Float32Array(N));
  if (monthly.salinityMonthly) for (let i = 0; i < N; i++) if (world.ocean[i]) { let s = 0; for (let m = 0; m < 12; m++) s += monthly.salinityMonthly[m][i]; sal[i] = s / 12; }
  const freshAnnual = new Float32Array(N);
  if (monthly.oceanRiverInputMonthly) for (let m = 0; m < 12; m++) for (let i = 0; i < N; i++) freshAnnual[i] += monthly.oceanRiverInputMonthly[m][i] || 0;
  // The D8 routing salt budget above is exact. This additional surface plume
  // is a diagnostic sub-grid mixing post-process for the exported estuarine
  // salinity: 10 PSU at full plume strength (clamped 25..38), spread by two
  // diffusion passes. It is intentionally NOT used as a budget term.
  for (let i = 0; i < N; i++) {
    if (!world.ocean[i]) { soilAnn[i] = clamp(soilAnn[i] * soilFactor[i] + 0.18 * runoff[i], 0, 1); soilJul[i] = clamp(soilJul[i] * soilFactor[i] + 0.18 * runoff[i], 0, 1); soilJan[i] = clamp(soilJan[i] * soilFactor[i] + 0.18 * runoff[i], 0, 1); soilFactor[i] = soilAnn[i]; }
    else if (coupled) { const plume = clamp(0.55 * fmask[i], 0, 1); if (plume > 0.001) sal[i] = clamp(sal[i] - 10.0 * plume, 25, 38); }
  }
  // D8 river freshwater -> mixed-layer salinity dilution (H=50 m): dS=-S*Qfresh/H.
  let riverOceanCells = 0;
  if (monthly.salinityMonthly) for (let i = 0; i < N; i++) if (world.ocean[i] && freshAnnual[i] > 0.01) riverOceanCells++;
  if (monthly.oceanRiverInputMonthly && !monthly.salinityMonthly) for (let i = 0; i < N; i++) if (world.ocean[i] && freshAnnual[i] > 0.01) {
    sal[i] = clamp(sal[i] * (1 - freshAnnual[i] / 50000), 25, 38); riverOceanCells++;
  }
  // Conservation/sanity assertions (fail loudly instead of silently clamping).
  const assertion = { passed: true, finite: true, soilRange: true, precipNonnegative: true, runoffNonnegative: true, riverFinite: true };
  for (let m = 0; m < 12; m++) for (let i = 0; i < N; i++) {
    if (!Number.isFinite(monthly.soilMonthly[m][i]) || !Number.isFinite(monthly.precipMonthly[m][i])) assertion.finite = false;
    if (monthly.soilMonthly[m][i] < 0 || monthly.soilMonthly[m][i] > 1) assertion.soilRange = false;
    if (monthly.precipMonthly[m][i] < -1e-6) assertion.precipNonnegative = false;
    if (monthly.runoffMonthly && monthly.runoffMonthly[m][i] < -1e-6) assertion.runoffNonnegative = false;
    if (monthly.riverDischargeMonthly && !Number.isFinite(monthly.riverDischargeMonthly[m][i])) assertion.riverFinite = false;
  }
  assertion.passed = assertion.finite && assertion.soilRange && assertion.precipNonnegative && assertion.runoffNonnegative && assertion.riverFinite;
  if (!assertion.passed) throw new Error('conservation assertion failed: ' + JSON.stringify(assertion));
  // --- contract outputs ---
  const Wm = W, Hm = HH;
  const M12 = (m) => ((m) % 12);
  const cosPhase = (m) => Math.cos((2 * Math.PI * ((m) - 6)) / 12); // Jan=-1, Jul=+1
  const harmonic = (jan, jul, m) => { const a = (jan + jul) * 0.5, b = (jul - jan) * 0.5; return a + b * cosPhase(m); };
  const tempSet = world.tempMonthlyC && world.tempMonthlyC.length === 12 ? world.tempMonthlyC : null;
  const precipSet = world.precipMonthlyC && world.precipMonthlyC.length === 12 ? world.precipMonthlyC : null;
  const sstSet = world.sstMonthlyC && world.sstMonthlyC.length === 12 ? world.sstMonthlyC : null;
  const cloudA = world.cloudAnnual || new Float32Array(N), cloudJ = world.cloudJul || cloudA, cloudN = world.cloudJan || cloudA;
  // build monthly arrays and write
  const out = (name, arr) => writeF32(path.join(outDir, name), arr);
  const monthTemp = new Float32Array(12 * N), monthP = new Float32Array(12 * N), monthSST = new Float32Array(12 * N);
  const monthU = new Float32Array(12 * N), monthV = new Float32Array(12 * N), monthSM = new Float32Array(12 * N), monthCloud = new Float32Array(12 * N);
  const monthSnow = new Float32Array(12 * N);
  for (let m = 0; m < 12; m++) {
    for (let i = 0; i < N; i++) {
      const idx = m * N + i;
      monthTemp[idx] = monthly.tempMonthly[m][i];
      monthP[idx] = Math.max(0, monthly.precipMonthly[m][i]);
    if (world.ocean[i]) monthSST[idx] = monthly.tempMonthly[m][i];
      else monthSST[idx] = NaN;
      monthU[idx] = monthly.windMonthly[m].u[i];
      monthV[idx] = monthly.windMonthly[m].v[i];
      monthSM[idx] = world.ocean[i] ? 0 : clamp(monthly.soilMonthly[m][i] + 0.18 * runoff[i], 0, 1);
      monthCloud[idx] = clamp(monthly.cloudMonthly[m][i], 0, 1);
      monthSnow[idx] = world.ocean[i] ? 0 : (monthly.snowMonthly ? monthly.snowMonthly[m][i] : 0);
    }
  }
  out('temp_monthly_c.bin', monthTemp); out('precip_monthly_mm.bin', monthP); out('sst_monthly_c.bin', monthSST);
  out('wind_u_monthly.bin', monthU); out('wind_v_monthly.bin', monthV);
  const cu = new Float32Array(N), cv = new Float32Array(N), up = new Float32Array(N);
  for (let i = 0; i < N; i++) { cu[i] = world.ocean[i] ? (world.currentU ? world.currentU[i] : 0) : 0; cv[i] = world.ocean[i] ? (world.currentV ? world.currentV[i] : 0) : 0; up[i] = world.ocean[i] ? clamp(world.upwelling ? world.upwelling[i] : 0, 0, 1) : 0; }
  out('ocean_u.bin', cu); out('ocean_v.bin', cv); out('upwelling.bin', up);
  const salOut = new Float32Array(N); for (let i = 0; i < N; i++) salOut[i] = world.ocean[i] ? sal[i] : NaN; out('salinity_psu.bin', salOut);
  out('soil_moisture.bin', monthSM); out('cloud_cover.bin', monthCloud);
  out('snow_water_equivalent_mm.bin', monthSnow);
  // ocean metrics
  let landMax = 0; for (let i = 0; i < N; i++) if (!world.ocean[i]) landMax = Math.max(landMax, Math.hypot(cu[i], cv[i]));
  let wSpeed = 0, wCnt = 0, eSpeed = 0, eCnt = 0;
  for (let y = 0; y < HH; y++) for (let x = 0; x < W; x++) { const i = y * W + x; if (!world.ocean[i]) continue; const s = Math.hypot(cu[i], cv[i]); if (x < W * 0.25) { wSpeed += s; wCnt++; } if (x > W * 0.75) { eSpeed += s; eCnt++; } }
  const west = wCnt ? wSpeed / wCnt : 0, east = eCnt ? eSpeed / eCnt : 0;
  const rad = world.radiativeBalance || { iterations: 0, maxResidual: 0, converged: false };
  const mon = world.monsoonFeedback || { iterations: 0, maxDeltaU: 0, maxDeltaPrecip: 0, converged: false };
  const stats = world.stats || {};
  let sw = 0, mat = 0, map = 0;
  for (let y = 0; y < HH; y++) {
    const cw = Math.max(0.02, Math.cos((90 - (y + 0.5) * 180 / HH) * Math.PI / 180));
    for (let x = 0; x < W; x++) { const i = y * W + x; if (world.ocean[i]) continue; sw += cw; mat += cw * world.tempAnnualC[i]; map += cw * world.precipAnnual[i]; }
  }
  const matMean = sw > 0 ? mat / sw : null, mapMean = sw > 0 ? map / sw : null;
  const meta = {
    schema_version: 'geoeditor-climate-output-v1.0', model_version: VERSION,
    run_config: {
      mountainsEnabled: params.mountainsEnabled === true,
      sstFluxDriven: params.sstFluxDriven === true,
      earthPreset: params.earthPreset === true,
      eddyMoistureK: params.eddyMoistureK,
      oroScale: params.oroScale,
    },
    engine_grid: { width: W, height: HH }, months: 12,
    elapsed_ms: Date.now() - t0,
    diagnostics: {
      radiativeBalance: { iterations: rad.iterations || 0, maxResidualK: rad.maxResidual || 0, converged: !!rad.converged },
      monthlyCoupling: monthly.coupling || { iterations: 0, maxResidualK: 0, converged: false },
      monsoonFeedback: { iterations: mon.iterations || 0, maxDeltaU: mon.maxDeltaU || 0, maxDeltaPrecip: mon.maxDeltaPrecip || 0, converged: !!mon.converged },
      oceanMetrics: { landMaxSpeed: landMax, westBoundaryMeanMs: west, eastBoundaryMeanMs: east, westEastRatio: east > 0 ? west / east : null, riverSalinityCoupled: coupled || riverOceanCells > 0, riverOceanCells, solver: 'pure Stommel-Munk iterative vorticity' },
      conservation: assertion,
      waterDiagnostics: { oceanRiverFreshAnnualCells: riverOceanCells, runoffMonthlyReturned: !!monthly.runoffMonthly, riverDischargeMonthlyReturned: !!monthly.riverDischargeMonthly },
      waterBudget: monthly.waterBudget || null,
      soilBudget: monthly.soilBudget || null,
      snowBudget: monthly.snowBudget || null,
      lakeBudget: monthly.lakeBudget || null,
      routingBudget: monthly.routingBudget || null,
      saltBudget: monthly.saltBudget || null,
      sstEnergyBudget: monthly.sstEnergyBudget || null,
      mountains: monthly.mountainDiagnostics || { enabled: false, orographicClosureActive: false },
      stats: { MAT_land_mean_c: matMean, MAP_land_mean_mm: mapMean }
    },
    warnings: [
      'P1 12-month prognostic core: monthly surface heat balance, diagnostic thermal wind, prognostic PW advection + moisture convergence + transient-eddy down-gradient moisture diffusion (eddyMoistureK default 8000 m2/s) + soil-limited evaporation + mass-closed orographic PW depletion; SST retains slab monthly integration. It is a 2-D column/water-budget model, not a full 3-D GCM.',
      'P0 Earth-specific precipitation regression coefficients were removed; pure physics metrics differ from P0 v1.6.',
      'Precipitation output is now single-track monthly PW core with SBM CAPE-based convective modulation (monthlyPrecipCoreWeight=1.0 by default); legacy two-season climatology blend is disabled by default. SBM uses a 3-level T/q column and CAPE trigger; deep SBM precipitation is still a diagnostic pending full prognostic column integration.',
      'UUZ_MOUNTAINS defaults to OFF. When set to 1 it enables terrain-scaled lapse/albedo, prognostic snow storage and melt, per-column 8-level SBM pressure and Froude-number mountain drag; the mass-closed orographic moisture sink and lee condensation suppression are always active. The gravity-wave drag coefficient is physically scaled but not observationally calibrated.',
      'Manual rivers.geojson is rasterised into soil moisture and estuary salinity in the CLI; lakes.geojson polygon masking is not yet applied. D8/lake routing and snow storage are prognostic inside the monthly core.'
    ]
  };
  atomicWrite(path.join(outDir, 'climate_meta.json'), Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
  console.log(JSON.stringify({ ok: true, out: outDir, grid: [W, HH], elapsed_ms: Date.now() - t0, monsoonConverged: !!mon.converged, radConverged: !!rad.converged, rivers: rr.count, meta: meta.diagnostics }));
}
try { main(); } catch (e) { console.error('engine_cli error:', e.stack || e.message); process.exit(1); }
