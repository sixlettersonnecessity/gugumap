#!/usr/bin/env node
// -*- coding: utf-8 -*-
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 8799;
const RUNTIME = path.join(__dirname, '..', 'runtime_test');
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER = path.join(__dirname, '..', 'server.js');
const ROOT = path.join(__dirname, '..');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('  ✓ ' + msg); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitReady(child) {
  const t0 = Date.now();
  // Strict grid-independent monsoon convergence is intentionally slower than
  // the old one-pass path; allow the synchronous initial world build to finish.
  while (Date.now() - t0 < 240000) {
    if (child.exitCode !== null) throw new Error('server exited early: ' + child.exitCode);
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch {}
    await sleep(250);
  }
  throw new Error('server did not become ready');
}
async function fetchJSON(url, opts) {
  const r = await fetch(BASE + url, opts);
  const j = await r.json();
  j._status = r.status;
  return j;
}
async function postJob(url, body) {
  const r = await fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json();
  if (r.status !== 202) throw new Error(`${url} expected 202 got ${r.status}: ${JSON.stringify(j)}`);
  return j;
}
async function waitJob(jobId, timeoutMs = 600000) {
  const t0 = Date.now();
  for (;;) {
    const j = await fetchJSON('/api/job/' + encodeURIComponent(jobId));
    if (j.state === 'done' || j.state === 'error' || j.state === 'cancelled') return j;
    if (Date.now() - t0 > timeoutMs) throw new Error('job timeout: ' + jobId + ' stage=' + j.stage);
    await sleep(220);
  }
}
function startServer() {
  const child = spawn(process.execPath, [SERVER, '--port', String(PORT), '--data-dir', RUNTIME, '--engine', '140'], { cwd: ROOT, stdio: 'ignore' });
  return child;
}
async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill(); } catch {}
  for (let i = 0; i < 60 && child.exitCode === null; i++) await sleep(100);
  if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} await sleep(200); }
}

(async () => {
  fs.rmSync(RUNTIME, { recursive: true, force: true });
  let child = startServer();
  try {
    let health = await waitReady(child);
    ok(health.ok && health.engine === 'anomaly-forge-1.8.0-single-track' && health.mapping === 'mapping-v1.2', 'server boots with single-track engine + mapping v1.2');
    ok(health.engineGrid.width === 280 && health.presentationGrid.width === 1120, 'default engine 280x140 -> presentation 1120x560');

    const html = await (await fetch(BASE + '/')).text();
    ok(html.includes('Geo Climate Studio 2-in-1') && html.includes('selEngine') && html.includes('btnGenerate') && html.includes('btnUndo'), 'Studio HTML has engine selector, generator controls and undo/redo');

    let meta = await fetchJSON('/api/meta');
    ok(meta.schema === 'geo-climate-studio-2in1-v2' && meta.grid.width === 1120 && meta.engineGrid.width === 280, 'meta v2 exposes presentation and engine grids');
    ok(meta.skins.satellite && meta.skins.hypsometric && meta.skins.white && meta.skins.koppen, 'four skins present');
    ok(meta.stats.source === 'earth' && meta.stats.seed === 'earth' && meta.stats.precip_mode.includes('single-track'), 'single-track metadata persisted in stats');
    ok(meta.stats.koppen_class_count >= 10 && meta.stats.koppen_class_count <= 30, 'Peel-30 classes from 12-month engine fields (' + meta.stats.koppen_class_count + '/30)');
    ok(meta.previews.poster === 'previews/poster_robinson.png' && meta.previews.legend === 'previews/legend.png', 'meta exposes Robinson poster and legend previews');
    const posterRes = await fetch(BASE + '/assets/previews/poster_robinson.png');
    const pb = new Uint8Array(await posterRes.arrayBuffer());
    ok(posterRes.ok && pb[0] === 0x89 && pb[1] === 0x50, 'Robinson poster PNG served');

    const sl = await fetchJSON('/api/streamlines');
    ok(Array.isArray(sl.streamlines) && sl.streamlines.length > 10 && sl.land_points === 0, 'streamlines endpoint returns ocean-only lines (' + sl.streamlines.length + ')');
    const tile = await fetch(BASE + '/assets/tiles_satellite/2/0/0.png');
    const tb = new Uint8Array(await tile.arrayBuffer());
    ok(tile.ok && tb[0] === 0x89 && tb[1] === 0x50, 'PNG tile served');

    // presets endpoint
    const pd = await fetchJSON('/api/presets');
    ok(Array.isArray(pd.presets) && pd.presets.length >= 10 && pd.defaults && pd.defaults.tilt === 23.4, 'presets/defaults endpoint available');

    // async sculpt: POST returns 202 immediately; worker runs
    const t0 = Date.now();
    const sj = await postJob('/api/sculpt', { edits: [{ lon: 85, lat: 28, delta_m: 1000, radius_deg: 5 }], recompute: true });
    ok(!!sj.jobId && Date.now() - t0 < 1000, 'sculpt POST returns 202 + jobId immediately (non-blocking)');
    const hDuring = await fetchJSON('/api/health');
    ok(hDuring.ok && (hDuring.busy === true || hDuring.busy === false), 'health endpoint remains responsive while worker runs');
    const done = await waitJob(sj.jobId);
    ok(done.state === 'done' && done.meta.sculpt_render_count === 1 && done.meta.engineGrid.width === 280, 'sculpt worker completes with persistent rebake count');
    ok(done.meta.stats && done.meta.stats.engine_version === 'anomaly-forge-1.8.0-single-track', 'worker returns v2 meta with single-track stats');
    ok(done.meta.previews.diff === 'previews/diff.png', 'meta exposes before/after terrain diff after sculpt');
    const diffRes = await fetch(BASE + '/assets/previews/diff.png');
    ok(diffRes.ok, 'before/after terrain diff PNG served');
    const metaAfterSculpt = await fetchJSON('/api/meta');
    ok(metaAfterSculpt.updated_at === done.meta.updated_at, 'meta file refreshed after sculpt');

    // undo / redo
    const uj = await postJob('/api/undo', {});
    const udone = await waitJob(uj.jobId);
    ok(udone.state === 'done' && udone.meta.sculpt_render_count === 2, 'undo terrain triggers async rebake');
    const rj = await postJob('/api/redo', {});
    const rdone = await waitJob(rj.jobId);
    ok(rdone.state === 'done' && rdone.meta.sculpt_render_count === 3, 'redo terrain triggers async rebake');

    // cancel resolution job and confirm rollback
    const cj = await postJob('/api/resolution', { engineHeight: 280 });
    await sleep(350);
    const cancelRes = await fetchJSON('/api/job/' + cj.jobId + '/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    ok(cancelRes.ok && cancelRes.cancelled, 'running job can be cancelled');
    await sleep(350);
    const hAfterCancel = await fetchJSON('/api/health');
    ok(hAfterCancel.engineGrid.width === 280 && hAfterCancel.busy === false, 'cancel rolls state back to last persisted grid');

    // resolution 560 -> 280
    const t1 = Date.now();
    const j560 = await postJob('/api/resolution', { engineHeight: 280 });
    const r560 = await waitJob(j560.jobId);
    ok(r560.state === 'done' && r560.meta.engineGrid.width === 560, 'resolution switch to 560x280 works in ' + ((Date.now() - t1) / 1000).toFixed(1) + ' s');
    const j280 = await postJob('/api/resolution', { engineHeight: 140 });
    const r280 = await waitJob(j280.jobId);
    ok(r280.state === 'done' && r280.meta.engineGrid.width === 280, 'resolution switch back to 280x140 works');

    // rivers
    const river = { rivers: [{ id: 'r-test', name: 'Test River', level: 2, width_scale: 1, p: [-10, 5, 0, 8, 10, 7] }] };
    const rr = await fetch(BASE + '/api/rivers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(river) });
    const rj2 = await rr.json();
    ok(rr.ok && rj2.count === 1, 'river save endpoint persists editable rivers');
    const rg = await fetchJSON('/api/rivers');
    ok(rg.rivers.length === 1 && rg.rivers[0].name === 'Test River', 'river list readable after save');
    const geo = await fetch(BASE + '/api/export/rivers.geojson');
    const geoj = await geo.json();
    ok(geo.ok && geoj.type === 'FeatureCollection' && geoj.features.length === 1 && geoj.features[0].geometry.type === 'LineString', 'rivers GeoJSON export works');
    const hmRes = await fetch(BASE + '/api/export/heightmap.png');
    const hb = new Uint8Array(await hmRes.arrayBuffer());
    ok(hmRes.ok && hb[0] === 0x89 && hb[1] === 0x50, 'Azgaar-compatible heightmap PNG export works');
    const wRes = await fetch(BASE + '/api/export/world.json');
    const ws = await wRes.json();
    ok(wRes.ok && ws.schema === 'geo-climate-studio-2in1-world-v1' && typeof ws.highresDemBase64 === 'string' && ws.highresDemBase64.length > 100000, 'world save JSON export includes high-res DEM');
    const local = await fetchJSON('/api/local?lon=20&lat=10');
    ok(local.ok && local.size === 24 && local.cells.length === 576 && Number.isFinite(local.originX) && Number.isFinite(local.originY), '24x24 local detail endpoint returns real high-res subgrid cells + origin');
    const patchDeltas = new Array(576).fill(0); patchDeltas[12 * 24 + 12] = 200;
    const patchJob = await postJob('/api/local/patch', { originX: local.originX, originY: local.originY, deltas: patchDeltas });
    const patchDone = await waitJob(patchJob.jobId);
    ok(patchDone.state === 'done' && patchDone.meta.sculpt_render_count > 0, '24x24 per-subcell patch rebakes through mapping/engine');
    const stateDoc = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'terrain_state.json'), 'utf8'));
    ok(Array.isArray(stateDoc.subgrid_patches) && stateDoc.subgrid_patches.length >= 1 && stateDoc.subgrid_patches[stateDoc.subgrid_patches.length - 1].deltas[12 * 24 + 12] === 200, 'subgrid patch is persisted in terrain_state.json');

    // persistence across restart: sculpt count / source / seed / grid survive
    const beforeRestart = await fetchJSON('/api/meta');
    await stopServer(child);
    child = startServer();
    health = await waitReady(child);
    const afterRestart = await fetchJSON('/api/meta');
    ok(afterRestart.sculpt_render_count === beforeRestart.sculpt_render_count && afterRestart.updated_at === beforeRestart.updated_at, 'persisted sculpt/rebake state survives server restart');
    ok(afterRestart.engineGrid.width === 280 && afterRestart.stats.source === 'earth', 'engine grid and source restored after restart');

    // generator: procedural preset world, then reset
    const gParams = { tilt: 10, spin: 0.32 };
    const gj = await postJob('/api/generate', { source: 'procedural', seed: 'test-world-42', preset: 'slow', params: gParams });
    const gdone = await waitJob(gj.jobId, 600000);
    ok(gdone.state === 'done' && gdone.meta.source === 'procedural' && gdone.meta.seed === 'test-world-42' && gdone.meta.preset === 'slow', 'procedural world generator works with seed/preset/params');
    ok(gdone.meta.engineGrid.width === 280 && gdone.streamlines && gdone.streamlines.streamlines.length > 0, 'generated world is mapped, rendered and has streamlines');
    const reset = await postJob('/api/reset', {});
    const rdone2 = await waitJob(reset.jobId, 600000);
    ok(rdone2.state === 'done' && rdone2.meta.source === 'earth' && rdone2.meta.seed === 'earth' && rdone2.meta.preset === 'earth' && rdone2.meta.sculpt_render_count === 0, 'reset restores Earth/default generator state');

    // invalid request
    const bad = await fetch(BASE + '/api/sculpt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    ok(bad.status === 400, 'invalid sculpt request rejected with 400');

    console.log('\nAll ' + passed + ' API smoke checks passed.');
  } finally {
    await stopServer(child);
    await sleep(200);
    fs.rmSync(RUNTIME, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
