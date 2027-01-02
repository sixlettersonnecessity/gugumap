#!/usr/bin/env node
'use strict';
// Validate a completed Earth 280x140 mountain-mode run and emit a report.
// Optional --run executes the CLI with UUZ_SST_FLUX_DRIVEN=1 UUZ_MOUNTAINS=1.
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const root = path.resolve(__dirname, '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
const hasFlag = name => process.argv.includes(name);
const project = path.resolve(root, arg('--project', 'examples/earth_280x140'));
const out = path.resolve(root, arg('--out', path.join('examples', 'earth_280x140', 'climate_output')));
const reportPath = path.resolve(root, arg('--report', path.join('reports', 'current', 'mountains_earth_280x140.json')));
const figurePath = path.resolve(root, arg('--figure', path.join('docs', 'mountains_earth_validation.png')));
const observationPath = path.join(root, 'data', 'earth-280x140-1991-2020.json');

if (hasFlag('--run')) {
  // Binary fixtures are intentionally not committed. Materialise the example
  // DEM/land-fraction inputs from the checked-in reference JSON on demand.
  const { materializeExample, EXAMPLES } = require('./example_inputs.cjs');
  if (!fs.existsSync(path.join(project, 'dem_engine.bin')) || !fs.existsSync(path.join(project, 'land_fraction_engine.bin'))) {
    const name = Object.keys(EXAMPLES).find(k => path.resolve(root, 'examples', k) === project);
    if (name) materializeExample(name);
  }
  console.log('[validate_mountains] running Earth CLI with UUZ_SST_FLUX_DRIVEN=1 UUZ_MOUNTAINS=1');
  const run = cp.spawnSync(process.execPath, [path.join(root, 'engine_cli.js'), '--project', project, '--out', out], {
    cwd: root, stdio: 'inherit',
    env: { ...process.env, UUZ_SST_FLUX_DRIVEN: '1', UUZ_MOUNTAINS: '1' },
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error('engine_cli exited with ' + run.status);
}

const readJSON = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const meta = readJSON(path.join(out, 'climate_meta.json'));
const obsData = readJSON(observationPath);
const calibration = readJSON(path.join(root, 'data', 'earth_mountains', 'earth_mountain_belt_fit.json'));
const W = meta.engine_grid.width, H = meta.engine_grid.height, N = W * H;
if (W !== 280 || H !== 140) throw new Error('validation expects the 280x140 Earth project, got ' + W + 'x' + H);
function readF32(name, expected) {
  const file = path.join(out, name), b = fs.readFileSync(file);
  if (expected && b.length !== expected * 4) throw new Error(`${name}: expected ${expected} floats, got ${b.length / 4}`);
  const a = new Float32Array(expected || b.length / 4);
  for (let i = 0; i < a.length; i++) a[i] = b.readFloatLE(i * 4);
  return a;
}
const tempMonthly = readF32('temp_monthly_c.bin', 12 * N);
const precipMonthly = readF32('precip_monthly_mm.bin', 12 * N);
const salinity = readF32('salinity_psu.bin', N);
const snowMonthly = readF32('snow_water_equivalent_mm.bin', 12 * N);

const modelTemp = new Float64Array(N), modelPrecip = new Float64Array(N);
let snowFinite = true, snowNonnegative = true, oceanSnowMax = 0, snowMax = 0, snowSumLand = 0, landCountGrid = 0;
for (let i = 0; i < N; i++) {
  let ts = 0, ps = 0;
  for (let m = 0; m < 12; m++) { ts += tempMonthly[m * N + i]; ps += precipMonthly[m * N + i]; }
  modelTemp[i] = ts / 12; modelPrecip[i] = ps;
}
for (let i = 0; i < 12 * N; i++) {
  const s = snowMonthly[i];
  if (!Number.isFinite(s)) snowFinite = false;
  if (s < 0) snowNonnegative = false;
  if (s > snowMax) snowMax = s;
  if (Number.isFinite(salinity[i % N])) { if (s > oceanSnowMax) oceanSnowMax = s; }
  else { snowSumLand += s; }
}
for (let i = 0; i < N; i++) if (!Number.isFinite(salinity[i])) landCountGrid++;
const snowMeanLand = snowSumLand / Math.max(1, landCountGrid * 12);
const obs = obsData.obs;
// Use the model's own ocean mask (land salinity is NaN) so model and
// observations refer to the same cells. Area weights are cos(lat), matching
// the engine's reported land-mean diagnostic.
const landMask = Array.from(salinity, v => Number.isNaN(v));
const areaWeights = new Float64Array(N);
for (let y = 0; y < H; y++) {
  const w = Math.max(0.02, Math.cos((90 - (y + 0.5) * 180 / H) * Math.PI / 180));
  for (let x = 0; x < W; x++) areaWeights[y * W + x] = w;
}

function metrics(model, observed, mask) {
  let n = 0, sw = 0, sm = 0, so = 0, sm2 = 0, so2 = 0, sxy = 0;
  for (let i = 0; i < N; i++) if (!mask || mask[i]) {
    const m = model[i], o = observed[i];
    if (!Number.isFinite(m) || !Number.isFinite(o)) continue;
    const w = areaWeights[i];
    n++; sw += w; sm += w * m; so += w * o; sm2 += w * m * m; so2 += w * o * o; sxy += w * m * o;
  }
  if (!n || !(sw > 0)) return null;
  const mm = sm / sw, oo = so / sw, vm = Math.max(0, sm2 / sw - mm * mm), vo = Math.max(0, so2 / sw - oo * oo);
  let mse = 0;
  for (let i = 0; i < N; i++) if (!mask || mask[i]) {
    const m = model[i], o = observed[i];
    if (Number.isFinite(m) && Number.isFinite(o)) mse += areaWeights[i] * (m - o) * (m - o);
  }
  const r4 = v => Number(v.toFixed(4));
  return {
    n, model_mean: r4(mm), observed_mean: r4(oo), bias: r4(mm - oo), rmse: r4(Math.sqrt(mse / sw)),
    corr: vm > 0 && vo > 0 ? r4((sxy / sw - mm * oo) / Math.sqrt(vm * vo)) : null,
  };
}
function fieldOfMonthly(slice) {
  const a = new Float64Array(N); for (let i = 0; i < N; i++) a[i] = slice[i]; return a;
}
const mJanT = fieldOfMonthly(tempMonthly.subarray(0, N)), mJulT = fieldOfMonthly(tempMonthly.subarray(6 * N, 7 * N));
const mJanP = fieldOfMonthly(precipMonthly.subarray(0, N)), mJulP = fieldOfMonthly(precipMonthly.subarray(6 * N, 7 * N));
const metricResults = {
  temp_annual: metrics(modelTemp, obs.tempAnnual, landMask),
  temp_jan: metrics(mJanT, obs.tempJan, landMask),
  temp_jul: metrics(mJulT, obs.tempJul, landMask),
  precip_annual: metrics(modelPrecip, obs.precipAnnual, landMask),
  precip_jan: metrics(mJanP, obs.precipJan, landMask),
  precip_jul: metrics(mJulP, obs.precipJul, landMask),
};
const budgetKeys = ['waterBudget', 'soilBudget', 'snowBudget', 'lakeBudget', 'routingBudget', 'saltBudget', 'sstEnergyBudget'];
const budgets = {};
for (const key of budgetKeys) {
  const b = meta.diagnostics[key];
  budgets[key] = b ? {
    passed: b.passed === true,
    maxAbsResidual: b.maxAbsResidualMm ?? b.maxAbsResidualJm2 ?? b.maxAbsResidual ?? null,
    units: key === 'sstEnergyBudget' ? 'J/m2' : (key === 'saltBudget' ? 'PSU*mm' : 'mm'),
  } : { passed: false, maxAbsResidual: null, units: null };
}
const mtn = meta.diagnostics.mountains || null;
const outputSnowFile = path.join(out, 'snow_water_equivalent_mm.bin');
const checks = {
  allSevenBudgetsPassed: budgetKeys.every(k => budgets[k].passed),
  mountainModeEnabled: !!(mtn && mtn.enabled === true),
  massClosedOrographicSinkActive: !!(mtn && mtn.orographicClosureActive === true &&
    mtn.orographic && mtn.orographic.annualPrecipMm > 0),
  perColumnPressureActive: !!(mtn && mtn.pressure && mtn.pressure.perColumnSigmaPressure === true &&
    mtn.pressure.sbmBottomLevelMinPa < mtn.pressure.surfacePressureMaxPa && mtn.pressure.sbmTopLevelMinPa < 20000),
  snowStateActive: !!(mtn && mtn.snow && mtn.snow.annualSnowfallMm > 0 && mtn.snow.peakStorageMm > 0 &&
    snowFinite && snowNonnegative && oceanSnowMax === 0),
  dragActive: !!(mtn && mtn.drag && mtn.drag.meanMonthlyDecayFraction > 0 && mtn.drag.maxMonthlyDecayFraction <= 0.300001),
  snowBinaryShapeValid: fs.existsSync(outputSnowFile) && fs.statSync(outputSnowFile).size === 12 * N * 4,
  monthlyCouplingConverged: meta.diagnostics.monthlyCoupling && meta.diagnostics.monthlyCoupling.converged === true,
  monsoonStrictGridIndependent: !!(meta.diagnostics.monsoonFeedback && meta.diagnostics.monsoonFeedback.converged === true &&
    meta.diagnostics.monsoonFeedback.tolU <= 0.08 && meta.diagnostics.monsoonFeedback.tolPrecipRel <= 0.03 &&
    meta.diagnostics.monsoonFeedback.iterations >= 2),
  windForcedStommelMunk: !!(meta.diagnostics.oceanMetrics && meta.diagnostics.oceanMetrics.windForcing &&
    meta.diagnostics.oceanMetrics.windForcing.source === 'final_simulated_jan_jul_wind_mean'),
  radiativeBalanceConverged: meta.diagnostics.radiativeBalance && meta.diagnostics.radiativeBalance.converged === true,
  monsoonFeedbackConverged: meta.diagnostics.monsoonFeedback && meta.diagnostics.monsoonFeedback.converged === true,
};
const report = {
  schema: 'geo-climate-mountain-validation-v1',
  version: meta.model_version || null,
  generated_at: new Date().toISOString(),
  status: 'candidate-physics-validation',
  grid: [W, H],
  run: {
    project: path.relative(root, project).replace(/\\/g, '/'),
    output: path.relative(root, out).replace(/\\/g, '/'),
    elapsed_ms: meta.elapsed_ms,
    run_config: meta.run_config || {
      note: 'climate_meta.json predates run_config; CLI was launched with UUZ_SST_FLUX_DRIVEN=1 UUZ_MOUNTAINS=1',
    },
    expected_environment: { UUZ_SST_FLUX_DRIVEN: '1', UUZ_MOUNTAINS: '1' },
    monthlyCoupling: meta.diagnostics.monthlyCoupling,
    radiativeBalance: meta.diagnostics.radiativeBalance,
    monsoonFeedback: meta.diagnostics.monsoonFeedback,
    oceanMetrics: meta.diagnostics.oceanMetrics,
  },
  observations: {
    period: '1991-2020', source_file: 'data/earth-280x140-1991-2020.json',
    temperature: 'NCEP/NCAR surface air long-term mean', precipitation: 'NOAA CMAP long-term mean',
    metric_mask: 'model land mask (land salinity is NaN); cos(latitude) area weighted',
    snow_observation: 'none; snow fields are model diagnostics only',
  },
  metrics: metricResults,
  budgets,
  mountainDiagnostics: mtn,
  snowField: {
    file: path.relative(root, outputSnowFile).replace(/\\/g, '/'), shape: [12, H, W],
    finite: snowFinite, nonnegative: snowNonnegative, oceanMaxMm: oceanSnowMax,
    peakCellMonthMm: snowMax, meanLandCellMonthMm: Number(snowMeanLand.toFixed(4)),
  },
  calibration: {
    file: 'data/earth_mountains/earth_mountain_belt_fit.json', acceptedBelts: calibration.counts.acceptedBelts,
    fit: calibration.fit, defaults: calibration.defaults,
    elevation: calibration.elevation, width: calibration.width,
  },
  checks,
  warnings: [
    'Candidate two-dimensional climate model, not a full 3D GCM.',
    'ETOPO is used to fit belt width-height-slope defaults only; the procedural world uses its own ridge lines and elevation.',
    'Gravity-wave/blocking coefficients are physically scaled initial values; they were not calibrated against Earth mountain wind observations.',
    'Snow albedo is a diagnosed temperature forcing tied to prognostic snow storage; it is not a separately energy-closed snow layer.',
    'Metrics are diagnostics of a coupled candidate run, not proof of predictive skill.',
  ],
};
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ ok: true, report: path.relative(root, reportPath), checks, budgets, metrics: metricResults, snowField: report.snowField }, null, 2));
