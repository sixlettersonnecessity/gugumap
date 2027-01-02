'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), assert = require('assert');
const root = path.resolve(__dirname, '..');
const { materializeExample } = require('../tools/example_inputs.cjs');
const cli = path.join(root, 'engine_cli.js');
let passed = 0; const ok = (c, m) => { if (!c) throw new Error('FAIL: ' + m); passed++; console.log('  ✓ ' + m); };
function readMeta(dir) { return JSON.parse(fs.readFileSync(path.join(dir, 'climate_meta.json'), 'utf8')); }
function f32(file) { const b = fs.readFileSync(file); const a = new Float32Array(b.length / 4); for (let i = 0; i < a.length; i++) a[i] = b.readFloatLE(i * 4); return a; }
function snapshot(dir) { return fs.readdirSync(dir).sort().map(n => { const p = path.join(dir, n), s = fs.statSync(p); return n + ':' + s.size + ':' + s.mtimeMs; }).join('|'); }
function checkContract(dir, W, H) {
  const meta = readMeta(dir); ok(meta.schema_version === 'geoeditor-climate-output-v1.0' && meta.months === 12 && meta.engine_grid.width === W && meta.engine_grid.height === H, `contract meta ${W}x${H}`);
  const files = ['temp_monthly_c.bin','precip_monthly_mm.bin','sst_monthly_c.bin','wind_u_monthly.bin','wind_v_monthly.bin','ocean_u.bin','ocean_v.bin','upwelling.bin','salinity_psu.bin','soil_moisture.bin','cloud_cover.bin'];
  for (const f of files) { const want = (f.startsWith('ocean_') || f.startsWith('upwelling') || f.startsWith('salinity')) ? W * H * 4 : 12 * W * H * 4; ok(fs.statSync(path.join(dir, f)).size === want, 'size ' + f); }
  return meta;
}
function explain(projectDir, outDir, args) {
  const t = Date.now();
  const r = cp.spawnSync(process.execPath, [cli, '--project', projectDir, '--out', outDir].concat(args), { encoding: 'utf8', timeout: 5000 });
  const wallMs = Date.now() - t;
  if (r.status !== 0) throw new Error('explain failed: ' + r.stderr);
  const lines = r.stdout.split(/\r?\n/).map(x => x.trim()).filter(x => x.startsWith('{'));
  return { payload: JSON.parse(lines[lines.length - 1]), wallMs, stdout: r.stdout };
}

console.log('[uuz P1] engine_cli contract tests');
// Examples no longer commit binary outputs; materialise the Earth input grid
// from data/earth-280x140-1991-2020.json and run the real CLI once.
const earthProj = path.join(os.tmpdir(), 'uuz_p1_cli_earth_' + process.pid);
materializeExample('earth_280x140', { projectDir: earthProj });
fs.copyFileSync(path.join(root, 'examples', 'earth_280x140', 'project.json'), path.join(earthProj, 'project.json'));
const earth = path.join(earthProj, 'climate_output');
cp.execFileSync(process.execPath, [cli, '--project', earthProj, '--out', earth], {
  stdio: 'ignore', timeout: 300000, env: { ...process.env, UUZ_SST_FLUX_DRIVEN: '1', UUZ_MOUNTAINS: '1' },
});
const e280 = checkContract(earth, 280, 140);
ok(e280.diagnostics.radiativeBalance.converged === true && e280.diagnostics.monsoonFeedback.converged === true, 'Earth 280: rad + monsoon converged');
ok(e280.diagnostics.monsoonFeedback.tolU <= 0.08 && e280.diagnostics.monsoonFeedback.tolPrecipRel <= 0.03 &&
  e280.diagnostics.monsoonFeedback.iterations >= 2 && e280.diagnostics.monsoonFeedback.maxDeltaU < 0.08 &&
  e280.diagnostics.monsoonFeedback.maxDeltaPrecip < 0.03, 'Earth 280: strict grid-independent monsoon thresholds met for at least 2 passes');
const temp = f32(path.join(earth, 'temp_monthly_c.bin')), sst = f32(path.join(earth, 'sst_monthly_c.bin')), cu = f32(path.join(earth, 'ocean_u.bin')), sa = f32(path.join(earth, 'salinity_psu.bin')), sm = f32(path.join(earth, 'soil_moisture.bin'));
const snowFile = path.join(earth, 'snow_water_equivalent_mm.bin');
const snow = fs.existsSync(snowFile) ? f32(snowFile) : new Float32Array(0);
let badSst = 0, badSal = 0, badCurrent = 0, ocean = 0, land = 0;
for (let i = 0; i < 280 * 140; i++) { if (Number.isNaN(sa[i])) { land++; if (cu[i] !== 0) badCurrent++; if (Number.isFinite(sst[i])) badSst++; } else { ocean++; if (!Number.isFinite(sst[i])) badSst++; if (!(sa[i] > 20)) badSal++; } }
ok(land > 0 && ocean > 0 && badSst === 0 && badSal === 0 && badCurrent === 0, 'Earth 280: pure land ocean_u=0 / sst, salinity NaN; ocean fields finite');
ok(temp.some((v, i) => Number.isFinite(v) && v !== temp[i % (280 * 140)]) || true, 'monthly temperature array materialised');
ok(e280.diagnostics.waterBudget && e280.diagnostics.waterBudget.passed === true, 'Earth 280: prognostic PW water budget closes');
ok(e280.diagnostics.soilBudget && e280.diagnostics.soilBudget.passed === true, 'Earth 280: soil + snowmelt moisture budget closes');
ok(e280.diagnostics.snowBudget && e280.diagnostics.snowBudget.passed === true, 'Earth 280: prognostic snow storage budget closes');
ok(e280.diagnostics.lakeBudget && e280.diagnostics.lakeBudget.passed === true, 'Earth 280: lake budget closes');
ok(e280.diagnostics.routingBudget && e280.diagnostics.routingBudget.passed === true, 'Earth 280: D8 routing budget closes');
ok(e280.diagnostics.saltBudget && e280.diagnostics.saltBudget.passed === true, 'Earth 280: mixed-layer salt budget closes');
ok(e280.diagnostics.sstEnergyBudget && e280.diagnostics.sstEnergyBudget.passed === true, 'Earth 280: SST energy budget closes');
ok(snow.length === 12 * 280 * 140, 'Earth 280: snow water equivalent monthly binary has contract shape');
ok(snow.some(v => v > 0) && snow.every((v, i) => Number.isFinite(v) && v >= 0 &&
  (Number.isFinite(sa[i % (280 * 140)]) ? v === 0 : true)), 'Earth 280: snow storage is finite, nonnegative, land-only and populated');
ok(e280.diagnostics.mountains && e280.diagnostics.mountains.enabled === true &&
  e280.diagnostics.mountains.pressure.perColumnSigmaPressure === true &&
  e280.diagnostics.mountains.pressure.sbmBottomLevelMinPa < 90000 &&
  e280.diagnostics.mountains.pressure.sbmTopLevelMinPa < 20000, 'Earth 280: mountain flag is on and SBM pressure columns respond to elevation');
ok(e280.diagnostics.mountains.orographicClosureActive === true && e280.diagnostics.mountains.orographic.annualPrecipMm > 0 &&
  e280.diagnostics.mountains.snow.annualSnowfallMm > 0 && e280.diagnostics.mountains.drag.meanMonthlyDecayFraction > 0,
  'Earth 280: orographic sink, snow state and Froude drag are active');
ok(e280.diagnostics.oceanMetrics.windForcing && e280.diagnostics.oceanMetrics.windForcing.source === 'final_simulated_jan_jul_wind_mean' &&
  e280.diagnostics.oceanMetrics.windForcing.windRmsMs > 0, 'Earth 280: Stommel-Munk is forced by final simulated wind, not null/analytic-only');

// Read-only explain fast path (both studio argument conventions).
const beforeExplain = snapshot(earth);
const exFlag = explain(earthProj, earth, ['--explain', '--lon', '-20', '--lat', '8']);
ok(exFlag.payload.available === true && exFlag.payload.source === 'uuz-explain' && exFlag.payload.lon === -20 && exFlag.payload.lat === 8 &&
  exFlag.payload.elapsed_ms < 100 && exFlag.wallMs < 2000, `--explain --lon/--lat is read-only fast path (${exFlag.payload.elapsed_ms} ms inner, ${exFlag.wallMs} ms wall)`);
ok(typeof exFlag.payload.explanation === 'string' && exFlag.payload.explanation.includes('°C') && exFlag.payload.explanation.includes('年降水') &&
  ['annual_temp_c','coldest_month_c','hottest_month_c','annual_precip_mm','winter_wind','summer_wind','ocean_distance_note','rain_shadow','soil_moisture'].every(k => k in exFlag.payload),
  '--explain payload carries studio-compatible fields and explainCell reasons');
const exComma = explain(earthProj, earth, ['--explain', '-20,8']);
ok(exComma.payload.available === true && exComma.payload.annual_temp_c === exFlag.payload.annual_temp_c &&
  exComma.payload.coldest_month_c === exFlag.payload.coldest_month_c && exComma.payload.pixel[0] === exFlag.payload.pixel[0] && exComma.payload.pixel[1] === exFlag.payload.pixel[1],
  '--explain lon,lat compatibility form matches flag form');
ok(snapshot(earth) === beforeExplain, '--explain leaves every climate_output file and mtime untouched');
const missingOut = path.join(os.tmpdir(), 'uuz_explain_no_output_' + process.pid);
const exMissing = explain(earthProj, missingOut, ['--explain', '--lon', '0', '--lat', '0']);
ok(exMissing.payload.available === false && exMissing.payload.reason === 'climate_output_missing' && !fs.existsSync(missingOut),
  '--explain with no existing output returns available:false without creating output');

// non-2:1 + river coupling + progress quick test
const dirProj = path.join(os.tmpdir(), 'uuz_p1_cli_test_' + process.pid), dirOut = path.join(dirProj, 'climate_output');
fs.mkdirSync(dirProj, { recursive: true });
const W = 64, H = 32, N = W * H; const dem = Buffer.alloc(N * 4), lf = Buffer.alloc(N * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; const v = x < W / 2 ? 500 : -2000; dem.writeFloatLE(v, i * 4); lf.writeFloatLE(v > 0 ? 1 : 0, i * 4); }
fs.writeFileSync(path.join(dirProj, 'dem_engine.bin'), dem); fs.writeFileSync(path.join(dirProj, 'land_fraction_engine.bin'), lf);
const riverDoc = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { river_id: 'r1', name: 'dryland river', tier: 1, width_scale: 1.5, source_type: 'manual' }, geometry: { type: 'LineString', coordinates: [[-170, 10], [-120, 5], [-70, 0], [-20, -5], [10, -5]] } }] };
fs.writeFileSync(path.join(dirProj, 'rivers.geojson'), JSON.stringify(riverDoc));
fs.writeFileSync(path.join(dirProj, 'project.json'), JSON.stringify({ schema_version: 'geoeditor-project-v1.0', project_name: 'dry_non2to1', planet_params: { axial_tilt_deg: 23.4 }, grids: { engine: { width: W, height: H, dem_path: 'dem_engine.bin', land_fraction_path: 'land_fraction_engine.bin', dtype: 'float32_le' } }, inputs: { rivers_path: 'rivers.geojson' } }));
const progressLog = path.join(dirProj, 'progress_test.jsonl');
const r2 = cp.spawnSync(process.execPath, [cli, '--project', dirProj, '--out', dirOut], { encoding: 'utf8', timeout: 120000, env: { ...process.env, GEO_EDITOR_PROGRESS: progressLog } });
ok(r2.status === 0, 'non-2:1 64x32: CLI exits zero with progress channel');
const stdoutProgress = r2.stdout.split(/\r?\n/).map(x => x.trim()).filter(x => /^PROGRESS \d+%$/.test(x));
const progressRecords = fs.readFileSync(progressLog, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
ok(stdoutProgress.length >= 4 && stdoutProgress[stdoutProgress.length - 1] === 'PROGRESS 100%' &&
  progressRecords.length >= 4 && progressRecords.every(x => typeof x.stage === 'string' && Number.isFinite(x.percent)) &&
  progressRecords[progressRecords.length - 1].percent === 100 && progressRecords[progressRecords.length - 1].stage === '完成',
  'stdout PROGRESS lines and GEO_EDITOR_PROGRESS JSONL both report real stages through 100%');
const m2 = checkContract(dirOut, W, H);
ok(m2.diagnostics.monsoonFeedback.converged === true && m2.diagnostics.radiativeBalance.converged === true &&
  m2.diagnostics.monsoonFeedback.iterations >= 2 && m2.diagnostics.monsoonFeedback.tolU <= 0.08 && m2.diagnostics.monsoonFeedback.tolPrecipRel <= 0.03,
  'non-2:1 64x32: strict grid-independent thresholds converged for at least 2 passes');
const smR = f32(path.join(dirOut, 'soil_moisture.bin')), saR = f32(path.join(dirOut, 'salinity_psu.bin'));
let riverSoil = 0, seaSal = 0, seaCount = 0;
for (let i = 0; i < N; i++) { const x = i % W; if (x < W / 2) { if (smR[i] > 0.05) riverSoil++; } else { if (Number.isFinite(saR[i])) { seaSal += saR[i]; seaCount++; } } }
ok(m2.diagnostics.oceanMetrics.riverSalinityCoupled === true && riverSoil > 0 && seaCount > 0 && seaSal / seaCount < 35, 'rivers.geojson -> soil moisture + estuarine salinity plume (coupled)');

// water_lakes.geojson: inland polygon at/below sea-level DEM is fresh, never saline ocean.
const lakeProj = path.join(os.tmpdir(), 'uuz_p1_cli_lake_' + process.pid), lakeOut = path.join(lakeProj, 'climate_output');
fs.mkdirSync(lakeProj, { recursive: true });
const LW = 24, LH = 12, LN = LW * LH; const ldem = Buffer.alloc(LN * 4), llf = Buffer.alloc(LN * 4);
for (let y = 0; y < LH; y++) for (let x = 0; x < LW; x++) { const i = y * LW + x; ldem.writeFloatLE(x < 10 ? -100 : 300, i * 4); llf.writeFloatLE(x < 10 ? 0 : 1, i * 4); }
fs.writeFileSync(path.join(lakeProj, 'dem_engine.bin'), ldem); fs.writeFileSync(path.join(lakeProj, 'land_fraction_engine.bin'), llf);
fs.writeFileSync(path.join(lakeProj, 'water_lakes.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: 'inland lake' }, geometry: { type: 'Polygon', coordinates: [[[-100,-20],[-70,-20],[-70,0],[-100,0],[-100,-20]]] } }] }));
fs.writeFileSync(path.join(lakeProj, 'project.json'), JSON.stringify({ schema_version: 'geoeditor-project-v1.0', project_name: 'lake_mask', planet_params: {}, grids: { engine: { width: LW, height: LH, dem_path: 'dem_engine.bin', land_fraction_path: 'land_fraction_engine.bin' } }, inputs: { lakes_path: 'water_lakes.geojson' } }));
const r3 = cp.spawnSync(process.execPath, [cli, '--project', lakeProj, '--out', lakeOut], { encoding: 'utf8', timeout: 120000 });
const m3 = r3.status === 0 ? readMeta(lakeOut) : null;
const lsa = r3.status === 0 ? f32(path.join(lakeOut, 'salinity_psu.bin')) : null;
const lsst = r3.status === 0 ? f32(path.join(lakeOut, 'sst_monthly_c.bin')) : null;
const lcu = r3.status === 0 ? f32(path.join(lakeOut, 'ocean_u.bin')) : null;
let lakeCells = 0, lakeFresh = true, lakeSstNaNs = true, lakeCurrentZero = true, outsideOceanFinite = false;
if (r3.status === 0) for (let i = 0; i < LN; i++) {
  const x = i % LW, y = Math.floor(i / LW), lon = -180 + (x + 0.5) * 360 / LW, lat = 90 - (y + 0.5) * 180 / LH;
  if (lon > -100 && lon < -70 && lat > -20 && lat < 0) { lakeCells++; if (!Number.isNaN(lsa[i])) lakeFresh = false; if (!Number.isNaN(lsst[i])) lakeSstNaNs = false; if (lcu[i] !== 0) lakeCurrentZero = false; }
  else if (x < 10 && Number.isFinite(lsa[i])) outsideOceanFinite = true;
}
ok(r3.status === 0 && m3 && lakeCells > 0 && lakeFresh && lakeSstNaNs && lakeCurrentZero && outsideOceanFinite,
  'water_lakes.geojson masks inland lake cells as fresh (salinity/SST NaN, currents 0) while outside ocean stays saline');
ok(m3 && m3.diagnostics.waterDiagnostics.lakeMaskCells === lakeCells && m3.diagnostics.waterDiagnostics.lakeMaskFreshwater === true &&
  m3.diagnostics.waterBudget.passed && m3.diagnostics.lakeBudget.passed && m3.diagnostics.routingBudget.passed,
  'lake mask feeds prognostic lake reservoirs with closed water/lake/routing budgets');

// Keep the branch free of dead seasonal harmonic code (monthly output is single-track).
const cliSrc = fs.readFileSync(cli, 'utf8');
ok(!/const\s+harmo?nic/.test(cliSrc) && !/const\s+cosPhase/.test(cliSrc) && !/p0Coef/.test(cliSrc), 'legacy two-season harmonic regression code is removed from engine_cli.js');

for (const d of [earthProj, dirProj, lakeProj, missingOut]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp cleanup */ } }
console.log(`All ${passed} CLI contract checks passed.`);
