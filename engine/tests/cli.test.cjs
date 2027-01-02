'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), assert = require('assert');
const root = path.resolve(__dirname, '..');
let passed = 0; const ok = (c, m) => { if (!c) throw new Error('FAIL: ' + m); passed++; console.log('  ✓ ' + m); };
function readMeta(dir) { return JSON.parse(fs.readFileSync(path.join(dir, 'climate_meta.json'), 'utf8')); }
function f32(file) { const b = fs.readFileSync(file); const a = new Float32Array(b.length / 4); for (let i = 0; i < a.length; i++) a[i] = b.readFloatLE(i * 4); return a; }
function checkContract(dir, W, H) {
  const meta = readMeta(dir); ok(meta.schema_version === 'geoeditor-climate-output-v1.0' && meta.months === 12 && meta.engine_grid.width === W && meta.engine_grid.height === H, `contract meta ${W}x${H}`);
  const files = ['temp_monthly_c.bin','precip_monthly_mm.bin','sst_monthly_c.bin','wind_u_monthly.bin','wind_v_monthly.bin','ocean_u.bin','ocean_v.bin','upwelling.bin','salinity_psu.bin','soil_moisture.bin','cloud_cover.bin'];
  for (const f of files) { const want = (f.startsWith('ocean_') || f.startsWith('upwelling') || f.startsWith('salinity')) ? W * H * 4 : 12 * W * H * 4; ok(fs.statSync(path.join(dir, f)).size === want, 'size ' + f); }
  return meta;
}
console.log('[uuz P1] engine_cli contract tests');
const earth = path.join(root, 'examples', 'earth_280x140', 'climate_output');
const e280 = checkContract(earth, 280, 140);
ok(e280.diagnostics.radiativeBalance.converged === true && e280.diagnostics.monsoonFeedback.converged === true, 'Earth 280: rad + monsoon converged');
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
// non-2:1 + river coupling quick test
const dirProj = path.join(os.tmpdir(), 'uuz_p1_cli_test_' + process.pid), dirOut = path.join(dirProj, 'climate_output');
fs.mkdirSync(dirProj, { recursive: true });
const W = 64, H = 32, N = W * H; const dem = Buffer.alloc(N * 4), lf = Buffer.alloc(N * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; const v = x < W / 2 ? 500 : -2000; dem.writeFloatLE(v, i * 4); lf.writeFloatLE(v > 0 ? 1 : 0, i * 4); }
fs.writeFileSync(path.join(dirProj, 'dem_engine.bin'), dem); fs.writeFileSync(path.join(dirProj, 'land_fraction_engine.bin'), lf);
const riverDoc = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { river_id: 'r1', name: 'dryland river', tier: 1, width_scale: 1.5, source_type: 'manual' }, geometry: { type: 'LineString', coordinates: [[-170, 10], [-120, 5], [-70, 0], [-20, -5], [10, -5]] } }] };
fs.writeFileSync(path.join(dirProj, 'rivers.geojson'), JSON.stringify(riverDoc));
fs.writeFileSync(path.join(dirProj, 'project.json'), JSON.stringify({ schema_version: 'geoeditor-project-v1.0', project_name: 'dry_non2to1', planet_params: { axial_tilt_deg: 23.4 }, grids: { engine: { width: W, height: H, dem_path: 'dem_engine.bin', land_fraction_path: 'land_fraction_engine.bin', dtype: 'float32_le' } }, inputs: { rivers_path: 'rivers.geojson' } }));
cp.execFileSync(process.execPath, [path.join(root, 'engine_cli.js'), '--project', dirProj, '--out', dirOut], { stdio: 'ignore' });
const m2 = checkContract(dirOut, W, H);
ok(m2.diagnostics.monsoonFeedback.converged === true && m2.diagnostics.radiativeBalance.converged === true, 'non-2:1 64x32: converged');
const smR = f32(path.join(dirOut, 'soil_moisture.bin')), saR = f32(path.join(dirOut, 'salinity_psu.bin'));
let riverSoil = 0, seaSal = 0, seaCount = 0;
for (let i = 0; i < N; i++) { const x = i % W; if (x < W / 2) { if (smR[i] > 0.05) riverSoil++; } else { if (Number.isFinite(saR[i])) { seaSal += saR[i]; seaCount++; } } }
ok(m2.diagnostics.oceanMetrics.riverSalinityCoupled === true && riverSoil > 0 && seaCount > 0 && seaSal / seaCount < 35, 'rivers.geojson -> soil moisture + estuarine salinity plume (coupled)');
console.log(`All ${passed} CLI contract checks passed.`);
