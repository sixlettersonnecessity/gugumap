#!/usr/bin/env node
// -*- coding: utf-8 -*-
// Geo Climate Studio 2-in-1 local server (Stage A: persistent state, worker_threads jobs,
// undo/redo/reset, generator API, single-track engine).
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { URL } = require('url');
const { MappingService, GridRegistry } = require('./mapping.js');
const { performRebake, loadEarthBase, PRES_W, PRES_H } = require('./rebake.js');
const { DEFAULTS, PRESETS, fullParams, findPreset } = require('./presets.js');
const { renderHeightmap, encodePNG } = require('./renderer.js');
const { WorldSource } = require('./worldsource.js');

const ROOT = __dirname;
const WEB_DIR = path.join(ROOT, 'web');
const argv = process.argv.slice(2);
function arg(name, def) { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def; }
const HOST = arg('host', '127.0.0.1');
const PORT = Number(arg('port', process.env.PORT || 8765));
const RUNTIME = path.resolve(arg('data-dir', path.join(ROOT, 'runtime')));
const INIT_ENGINE_H = Number(arg('engine', 140)) === 280 ? 280 : 140;
const FORCE_RESET = argv.includes('--reset');
const STATE_SCHEMA = 'geo-climate-studio-2in1-state-v2';
const MAPPING_VERSION = 'mapping-v1.2';
function clampI(v, a, b) { return v < a ? a : v > b ? b : v; }

fs.mkdirSync(RUNTIME, { recursive: true });
fs.mkdirSync(path.join(RUNTIME, 'previews'), { recursive: true });

const state = {
  engineH: INIT_ENGINE_H,
  engineW: INIT_ENGINE_H * 2,
  source: 'earth',
  seed: 'earth',
  preset: 'earth',
  params: fullParams({}),
  highresElev: null,
  worldSource: null,
  meta: null,
  streamlines: null,
  revision: 1,
  rebakeCount: 0,
  lastRebakeMs: 0,
  undoStack: [],
  redoStack: [],
  currentJob: null,
  worker: null,
  jobs: new Map(),
  jobSeq: 0,
  busy: false
};

function ensureRiversDoc() {
  const p = path.join(RUNTIME, 'rivers_editable.json');
  if (!fs.existsSync(p)) fs.writeFileSync(p, JSON.stringify({ schema: 'geo-climate-rivers-v1', rivers: [] }));
  return p;
}
function getRiversDoc() {
  try { return JSON.parse(fs.readFileSync(ensureRiversDoc(), 'utf8')); } catch { return { schema: 'geo-climate-rivers-v1', rivers: [] }; }
}
function readDemFile() {
  const p = path.join(RUNTIME, 'highres_dem.bin');
  if (!fs.existsSync(p)) return null;
  const buf = fs.readFileSync(p);
  if (buf.length !== PRES_W * PRES_H * 4) return null;
  return Float32Array.from(new Float32Array(buf.buffer, buf.byteOffset, PRES_W * PRES_H));
}
function loadRuntimeIntoState() {
  try {
    const sp = path.join(RUNTIME, 'terrain_state.json');
    const mp = path.join(RUNTIME, 'terrain_meta.json');
    if (!fs.existsSync(sp) || !fs.existsSync(mp)) return false;
    const doc = JSON.parse(fs.readFileSync(sp, 'utf8'));
    if (doc.schema !== STATE_SCHEMA || doc.mappingVersion !== MAPPING_VERSION) return false;
    if (!doc.engineGrid || doc.engineGrid.width !== doc.engineGrid.height * 2) return false;
    const dem = readDemFile();
    if (!dem) return false;
    const meta = JSON.parse(fs.readFileSync(mp, 'utf8'));
    const sl = fs.existsSync(path.join(RUNTIME, 'ocean_streamlines.json'))
      ? JSON.parse(fs.readFileSync(path.join(RUNTIME, 'ocean_streamlines.json'), 'utf8')) : { streamlines: [] };
    state.engineH = doc.engineGrid.height; state.engineW = doc.engineGrid.width;
    state.source = doc.source || 'earth'; state.seed = doc.seed || 'earth';
    state.preset = doc.preset || 'earth'; state.params = fullParams(doc.params || {});
    state.highresElev = dem;
    state.worldSource = WorldSource.load(RUNTIME, PRES_W, PRES_H) || new WorldSource(PRES_W, PRES_H, dem);
    state.meta = meta; state.streamlines = sl;
    state.revision = doc.revision || 1; state.rebakeCount = doc.sculpt_render_count || 0;
    state.lastRebakeMs = meta.stats && meta.stats.last_rebake_ms || 0;
    return true;
  } catch (e) { console.error('[2in1] loadRuntime failed:', e.message); return false; }
}
function saveLoadedStateOnly() { /* worker writes persistence; boot only reads */ }

function bootState() {
  ensureRiversDoc();
  if (!FORCE_RESET && loadRuntimeIntoState()) {
    console.log(`[2in1] restored persisted state: engine ${state.engineW}x${state.engineH}, source=${state.source}, seed=${state.seed}, preset=${state.preset}, sculpts=${state.meta.sculpt_render_count || 0}`);
    return;
  }
  console.log('[2in1] initializing Earth world and building 1120x560 presentation...');
  state.engineH = INIT_ENGINE_H; state.engineW = INIT_ENGINE_H * 2;
  state.source = 'earth'; state.seed = 'earth'; state.preset = 'earth'; state.params = fullParams({});
  state.highresElev = loadEarthBase();
  state.worldSource = new WorldSource(PRES_W, PRES_H, state.highresElev);
  state.revision = 1; state.rebakeCount = 0;
  const res = performRebake({
    runtimeDir: RUNTIME, highresElev: state.highresElev,
    engineW: state.engineW, engineH: state.engineH,
    source: state.source, seed: state.seed, preset: state.preset, params: state.params,
    revision: state.revision, rebakeCount: state.rebakeCount,
    onProgress: (stage, pct) => { if (pct === 5 || pct === 30 || pct === 86) console.log(`[2in1] boot ${stage} (${pct}%)`); }
  });
  state.meta = res.meta; state.streamlines = res.streamlines; state.lastRebakeMs = res.elapsedMs;
  console.log(`[2in1] boot complete in ${res.elapsedMs} ms: MAT=${res.meta.stats.MAT_land_mean} MAP=${res.meta.stats.MAP_land_mean} koppen=${res.meta.stats.koppen_class_count}/30`);
}

function applyHighresEdits(baseElev, edits) {
  const m = new MappingService(PRES_W, PRES_H);
  m.setHighresElevation(baseElev);
  m.setEngineGrid(state.engineW, state.engineH);
  const applied = m.applyEdits(edits);
  return { elev: Float32Array.from(m.elev), applied };
}

function pruneJobs() {
  if (state.jobs.size > 24) {
    const ids = [...state.jobs.keys()];
    for (let i = 0; i < ids.length - 24; i++) state.jobs.delete(ids[i]);
  }
}

function startJob(type, payload = {}) {
  if (state.currentJob && ['queued', 'running'].includes(state.currentJob.state)) return null;
  const jobId = `job-${Date.now()}-${++state.jobSeq}`;
  const job = { id: jobId, type, state: 'queued', stage: '排队', percent: 0, startedAt: Date.now() };
  state.jobs.set(jobId, job); pruneJobs();
  state.currentJob = job;
  const nextRevision = state.revision + 1;
  const nextRebakeCount = type === 'reset' ? 0 : state.rebakeCount + 1;
  const workerData = {
    jobType: type, runtimeDir: RUNTIME,
    highresElev: payload.highresElev ? new Float32Array(payload.highresElev) : null,
    previousHighresElev: payload.previousHighresElev ? new Float32Array(payload.previousHighresElev) : null,
    rivers: getRiversDoc(),
    subgridPatches: state.worldSource ? state.worldSource.patches : [],
    engineW: state.engineW, engineH: state.engineH,
    source: state.source, seed: state.seed, preset: state.preset, params: state.params,
    revision: nextRevision, rebakeCount: nextRebakeCount
  };
  let worker;
  try {
    worker = new Worker(path.join(ROOT, 'worker.js'), { workerData });
  } catch (e) {
    job.state = 'error'; job.error = String(e.message || e); state.currentJob = null; return jobId;
  }
  state.worker = worker;
  worker.on('message', (msg) => {
    if (msg.type === 'progress') {
      job.state = 'running'; job.stage = msg.stage; job.percent = Math.max(job.percent || 0, msg.pct || 0);
      return;
    }
    if (msg.type === 'done') {
      const r = msg.result;
      job.state = 'done'; job.stage = '完成'; job.percent = 100;
      job.elapsedMs = r.elapsedMs; job.meta = r.meta; job.streamlines = r.streamlines;
      state.meta = r.meta; state.streamlines = r.streamlines;
      state.revision = r.meta.revision; state.rebakeCount = r.meta.sculpt_render_count || 0;
      state.lastRebakeMs = r.elapsedMs;
      const dem = readDemFile(); if (dem) state.highresElev = dem;
      const loadedWs = WorldSource.load(RUNTIME, PRES_W, PRES_H);
      if (loadedWs) { state.worldSource = loadedWs; state.highresElev = loadedWs.elev; }
      if (payload.clearHistory) { state.undoStack = []; state.redoStack = []; }
      state.currentJob = null; state.worker = null;
      try { worker.terminate(); } catch {}
      return;
    }
    if (msg.type === 'error') {
      job.state = 'error'; job.error = msg.error || 'worker error'; job.stack = msg.stack;
      console.error('[2in1] job error', job.error);
      state.currentJob = null; state.worker = null;
      rollbackFromRuntime();
      try { worker.terminate(); } catch {}
    }
  });
  worker.on('error', (err) => {
    job.state = 'error'; job.error = String(err && err.message || err);
    if (state.currentJob === job) { state.currentJob = null; state.worker = null; rollbackFromRuntime(); }
  });
  worker.on('exit', (code) => {
    if (job.state === 'queued' || job.state === 'running') {
      if (job.state !== 'cancelled') { job.state = 'error'; job.error = `worker exited ${code}`; rollbackFromRuntime(); }
    }
    if (state.currentJob === job) { state.currentJob = null; state.worker = null; }
  });
  return jobId;
}

function rollbackFromRuntime() {
  // Reload last successful persisted state after a failed/cancelled job.
  if (!loadRuntimeIntoState()) {
    state.meta = state.meta || null;
  }
}

function cancelCurrentJob() {
  const job = state.currentJob;
  if (!job) return false;
  if (job.state === 'queued' || job.state === 'running') {
    job.state = 'cancelled'; job.stage = '已取消'; job.percent = job.percent || 0;
    const w = state.worker; state.currentJob = null; state.worker = null;
    if (w) { try { w.terminate(); } catch {} }
    rollbackFromRuntime();
    return true;
  }
  return false;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > 8 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('invalid JSON')); } });
    req.on('error', reject);
  });
}
function sendJSON(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}
function sendFile(res, file, forceType) {
  try {
    const b = fs.readFileSync(file);
    const ext = path.extname(file).toLowerCase();
    const type = forceType || ({ '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.webp': 'image/png', '.css': 'text/css; charset=utf-8', '.md': 'text/markdown; charset=utf-8' }[ext] || 'application/octet-stream');
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': b.length, 'Cache-Control': 'no-cache' });
    res.end(b);
  } catch (e) { sendJSON(res, 404, { ok: false, error: 'not found' }); }
}
function safeJoin(base, rel) {
  const clean = decodeURIComponent(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(base, clean);
  if (!target.startsWith(path.resolve(base) + path.sep) && target !== path.resolve(base)) return null;
  return target;
}
function publicJob(job) {
  if (!job) return null;
  const out = { ...job };
  // meta/streamlines are already small; keep for frontend consumption
  return out;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    if (req.method === 'GET') {
      if (p === '/' || p === '/index.html') return sendFile(res, path.join(WEB_DIR, 'index.html'));
      if (p === '/api/health') return sendJSON(res, 200, {
        ok: true, service: 'geo-climate-studio-2in1', engine: 'anomaly-forge-1.8.0-single-track', mapping: MAPPING_VERSION,
        engineGrid: { width: state.engineW, height: state.engineH }, presentationGrid: { width: PRES_W, height: PRES_H },
        source: state.source, seed: state.seed, preset: state.preset, busy: !!state.currentJob, job: state.currentJob ? state.currentJob.id : null
      });
      if (p === '/api/presets') return sendJSON(res, 200, { defaults: DEFAULTS, presets: PRESETS, grids: GridRegistry.list() });
      if (p === '/api/meta') return sendJSON(res, 200, state.meta);
      if (p === '/api/streamlines') return sendJSON(res, 200, state.streamlines || { streamlines: [] });
      if (p === '/api/rivers') return sendFile(res, ensureRiversDoc());
      if (p === '/api/local') {
        const lon = Number(u.searchParams.get('lon')), lat = Number(u.searchParams.get('lat'));
        if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -88 || lat > 88) return sendJSON(res, 400, { ok: false, error: 'invalid lon/lat' });
        const ws = state.worldSource || (state.worldSource = WorldSource.load(RUNTIME, PRES_W, PRES_H));
        if (!ws) return sendJSON(res, 500, { ok: false, error: 'world source missing' });
        const win = ws.localWindow(lon, lat, 24);
        return sendJSON(res, 200, {
          ok: true, lon, lat, size: 24, originX: win.originX, originY: win.originY,
          cellSizeDeg: win.cellSizeDeg, span_deg: [24 * win.cellSizeDeg[0], 24 * win.cellSizeDeg[1]],
          minElev: win.minElev, maxElev: win.maxElev, centerElev: win.cells[12 * 24 + 12], cells: win.cells
        });
      }
      if (p === '/api/export/heightmap.png') {
        const ocean = new Uint8Array(PRES_W * PRES_H);
        for (let i = 0; i < ocean.length; i++) ocean[i] = state.highresElev[i] <= 0 ? 1 : 0;
        const hm = renderHeightmap({ W: PRES_W, H: PRES_H, N: PRES_W * PRES_H, elev: state.highresElev, ocean });
        const png = encodePNG(hm.rgb, hm.width, hm.height);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Content-Disposition': 'attachment; filename="geo_climate_heightmap.png"', 'Cache-Control': 'no-store' });
        return res.end(png);
      }
      if (p === '/api/export/rivers.geojson') {
        const rd = getRiversDoc();
        const feats = (rd.rivers || []).map((rv, idx) => {
          const coords = [];
          for (let k = 0; k + 1 < rv.p.length; k += 2) coords.push([rv.p[k], rv.p[k + 1]]);
          return { type: 'Feature', properties: { id: rv.id || `r${idx}`, name: rv.name || '', level: rv.level || 2, width_scale: rv.width_scale || 1 }, geometry: { type: 'LineString', coordinates: coords } };
        });
        const geo = { type: 'FeatureCollection', features: feats };
        const b = Buffer.from(JSON.stringify(geo, null, 2), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/geo+json; charset=utf-8', 'Content-Length': b.length, 'Content-Disposition': 'attachment; filename="rivers.geojson"', 'Cache-Control': 'no-store' });
        return res.end(b);
      }
      if (p === '/api/export/world.json') {
        const dem = Buffer.from(state.highresElev.buffer, state.highresElev.byteOffset, state.highresElev.byteLength).toString('base64');
        return sendJSON(res, 200, {
          schema: 'geo-climate-studio-2in1-world-v1', mappingVersion: MAPPING_VERSION,
          engineGrid: { width: state.engineW, height: state.engineH }, presentationGrid: { width: PRES_W, height: PRES_H },
          source: state.source, seed: state.seed, preset: state.preset, params: state.params,
          highresDemBase64: dem, rivers: getRiversDoc()
        });
      }
      if (p.startsWith('/api/job/')) {
        const id = p.slice('/api/job/'.length);
        if (id.endsWith('/cancel')) return sendJSON(res, 405, { ok: false, error: 'use POST to cancel' });
        const job = state.jobs.get(id);
        if (!job) return sendJSON(res, 404, { ok: false, error: 'job not found' });
        return sendJSON(res, 200, publicJob(job));
      }
      if (p.startsWith('/assets/')) {
        const fp = safeJoin(RUNTIME, p.slice('/assets/'.length));
        if (!fp || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) return sendJSON(res, 404, { ok: false, error: 'asset not found' });
        return sendFile(res, fp);
      }
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
      return sendJSON(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (p.startsWith('/api/job/') && p.endsWith('/cancel')) {
        const id = p.slice('/api/job/'.length, -'/cancel'.length);
        if (!state.currentJob || state.currentJob.id !== id) return sendJSON(res, 404, { ok: false, error: 'job not running' });
        const ok = cancelCurrentJob();
        return sendJSON(res, 200, { ok, cancelled: ok, id });
      }
      if (p === '/api/rivers') {
        const rivers = Array.isArray(body.rivers) ? body.rivers.slice(0, 2000) : null;
        if (!rivers) return sendJSON(res, 400, { ok: false, error: 'rivers list expected' });
        const clean = [];
        for (let i = 0; i < rivers.length; i++) {
          const rv = rivers[i]; if (!rv || !Array.isArray(rv.p) || rv.p.length < 4 || rv.p.length % 2) continue;
          const pts = rv.p.slice(0, 20000).map(Number);
          if (pts.some(v => !Number.isFinite(v) || Math.abs(v) > 1e6)) continue;
          clean.push({ id: String(rv.id || `r${i}`).slice(0, 64), name: String(rv.name || `River ${i + 1}`).slice(0, 80), level: Math.max(1, Math.min(3, parseInt(rv.level, 10) || 2)), width_scale: Math.max(0.5, Math.min(3, Number(rv.width_scale) || 1)), p: pts.map(v => +v.toFixed(5)), hidden: !!rv.hidden });
        }
        const doc = { schema: 'geo-climate-rivers-v1', rivers: clean, updated_at: new Date().toISOString() };
        fs.writeFileSync(path.join(RUNTIME, 'rivers_editable.json'), JSON.stringify(doc, null, 2));
        return sendJSON(res, 200, { ok: true, count: clean.length });
      }
      if (p === '/api/sculpt') {
        const edits = Array.isArray(body.edits) ? body.edits.slice(0, 64) : [];
        if (!edits.length) return sendJSON(res, 400, { ok: false, error: 'edits list expected' });
        if (state.currentJob) return sendJSON(res, 409, { ok: false, error: 'another rebake job is running' });
        const prev = state.highresElev;
        const prevSnap = state.worldSource ? state.worldSource.snapshot() : Float32Array.from(prev);
        const applied = state.worldSource ? state.worldSource.applyGaussian(edits) : applyHighresEdits(prev, edits).applied;
        const elev = state.worldSource ? state.worldSource.elev : applyHighresEdits(prev, edits).elev;
        if (!applied) return sendJSON(res, 400, { ok: false, error: 'no valid edits' });
        state.undoStack.push(prevSnap);
        if (state.undoStack.length > 20) state.undoStack.shift();
        state.redoStack = [];
        state.highresElev = elev;
        const jobId = startJob('sculpt', { highresElev: elev, previousHighresElev: prev });
        return sendJSON(res, 202, { ok: true, jobId, state: 'queued', edits_applied: applied, undoDepth: state.undoStack.length, redoDepth: state.redoStack.length });
      }
      if (p === '/api/undo' || p === '/api/redo') {
        if (state.currentJob) return sendJSON(res, 409, { ok: false, error: 'another rebake job is running' });
        const isUndo = p === '/api/undo';
        const from = isUndo ? state.undoStack : state.redoStack;
        const to = isUndo ? state.redoStack : state.undoStack;
        if (!from.length) return sendJSON(res, 400, { ok: false, error: 'nothing to ' + (isUndo ? 'undo' : 'redo') });
        const prev = Float32Array.from(state.highresElev);
        to.push(prev);
        const target = from.pop(); state.highresElev = target;
        if (state.worldSource) state.worldSource.elev = Float32Array.from(target);
        const jobId = startJob(isUndo ? 'undo' : 'redo', { highresElev: target, previousHighresElev: prev });
        return sendJSON(res, 202, { ok: true, jobId, state: 'queued', undoDepth: state.undoStack.length, redoDepth: state.redoStack.length });
      }
      if (p === '/api/reset') {
        if (state.currentJob) return sendJSON(res, 409, { ok: false, error: 'another rebake job is running' });
        const prev = state.highresElev ? Float32Array.from(state.highresElev) : null;
        state.engineH = INIT_ENGINE_H; state.engineW = INIT_ENGINE_H * 2;
        state.source = 'earth'; state.seed = 'earth'; state.preset = 'earth'; state.params = fullParams({});
        state.highresElev = loadEarthBase();
        state.worldSource = new WorldSource(PRES_W, PRES_H, state.highresElev);
        state.undoStack = []; state.redoStack = [];
        const jobId = startJob('reset', { highresElev: state.highresElev, previousHighresElev: prev, clearHistory: true });
        return sendJSON(res, 202, { ok: true, jobId, state: 'queued' });
      }
      if (p === '/api/resolution') {
        const eh = Number(body.engineHeight);
        if (eh !== 140 && eh !== 280) return sendJSON(res, 400, { ok: false, error: 'engineHeight must be 140 or 280' });
        if (state.currentJob) return sendJSON(res, 409, { ok: false, error: 'another rebake job is running' });
        state.engineH = eh; state.engineW = eh * 2;
        const jobId = startJob('resolution', { highresElev: state.highresElev, previousHighresElev: state.highresElev });
        return sendJSON(res, 202, { ok: true, jobId, state: 'queued' });
      }
      if (p === '/api/generate') {
        if (state.currentJob) return sendJSON(res, 409, { ok: false, error: 'another rebake job is running' });
        const prev = state.highresElev ? Float32Array.from(state.highresElev) : null;
        const source = body.source === 'procedural' ? 'procedural' : 'earth';
        const presetId = typeof body.preset === 'string' && PRESETS.some(x => x.id === body.preset) ? body.preset : 'earth';
        const preset = findPreset(presetId);
        const merged = fullParams(Object.assign({}, preset.params, (body.params && typeof body.params === 'object') ? body.params : {}));
        state.source = source;
        state.seed = String(body.seed || (source === 'earth' ? 'earth' : 'world')).slice(0, 80) || 'world';
        state.preset = presetId;
        state.params = merged;
        state.undoStack = []; state.redoStack = [];
        const jobId = startJob(source === 'procedural' ? 'generate-procedural' : 'generate-earth', {
          highresElev: null, previousHighresElev: prev, clearHistory: true
        });
        return sendJSON(res, 202, { ok: true, jobId, state: 'queued', source, seed: state.seed, preset: state.preset, params: merged });
      }
      if (p === '/api/import') {
        if (state.currentJob) return sendJSON(res, 409, { ok: false, error: 'another rebake job is running' });
        if (body.schema !== 'geo-climate-studio-2in1-world-v1' || typeof body.highresDemBase64 !== 'string') return sendJSON(res, 400, { ok: false, error: 'invalid world save' });
        const buf = Buffer.from(body.highresDemBase64, 'base64');
        if (buf.length !== PRES_W * PRES_H * 4) return sendJSON(res, 400, { ok: false, error: 'bad DEM size' });
        const prev = state.highresElev ? Float32Array.from(state.highresElev) : null;
        const dem = Float32Array.from(new Float32Array(buf.buffer, buf.byteOffset, PRES_W * PRES_H));
        const eh = body.engineGrid && body.engineGrid.height === 280 ? 280 : 140;
        state.engineH = eh; state.engineW = eh * 2;
        state.source = body.source === 'procedural' ? 'procedural' : 'earth';
        state.seed = String(body.seed || 'earth');
        state.preset = PRESETS.some(x => x.id === body.preset) ? body.preset : 'earth';
        state.params = fullParams(body.params || {});
        state.highresElev = dem; state.worldSource = new WorldSource(PRES_W, PRES_H, dem); state.undoStack = []; state.redoStack = [];
        if (body.rivers) { try { fs.writeFileSync(path.join(RUNTIME, 'rivers_editable.json'), JSON.stringify(body.rivers, null, 2)); } catch {} }
        const jobId = startJob('import', { highresElev: dem, previousHighresElev: prev, clearHistory: true });
        return sendJSON(res, 202, { ok: true, jobId, state: 'queued' });
      }
      if (p === '/api/local/patch') {
        if (state.currentJob) return sendJSON(res, 409, { ok: false, error: 'another rebake job is running' });
        const ws = state.worldSource || (state.worldSource = WorldSource.load(RUNTIME, PRES_W, PRES_H));
        if (!ws) return sendJSON(res, 500, { ok: false, error: 'world source missing' });
        const prev = ws.snapshot();
        let originX = Number(body.originX), originY = Number(body.originY);
        if (!Number.isFinite(originX) || !Number.isFinite(originY)) return sendJSON(res, 400, { ok: false, error: 'originX/originY required' });
        try {
          const changed = ws.applySubgridPatch(originX, originY, 24, body.deltas);
          state.undoStack.push(prev);
          if (state.undoStack.length > 20) state.undoStack.shift();
          state.redoStack = [];
          state.highresElev = ws.elev;
          const jobId = startJob('subgrid', { highresElev: ws.elev, previousHighresElev: prev });
          return sendJSON(res, 202, { ok: true, jobId, state: 'queued', changed });
        } catch (e) { return sendJSON(res, 400, { ok: false, error: String(e.message || e) }); }
      }
      return sendJSON(res, 404, { ok: false, error: 'unknown endpoint' });
    }
    sendJSON(res, 405, { ok: false, error: 'method not allowed' });
  } catch (e) {
    console.error('[2in1] request error', e);
    sendJSON(res, 500, { ok: false, error: String(e && e.message || e) });
  }
});

function boot() {
  bootState();
  server.listen(PORT, HOST, () => {
    console.log(`[2in1] ready: http://${HOST}:${PORT}/`);
    console.log(`[2in1] engine: anomaly-forge v1.8 single-track | mapping: ${MAPPING_VERSION} | state: ${state.engineW}x${state.engineH} -> ${PRES_W}x${PRES_H} | source=${state.source} preset=${state.preset} seed=${state.seed}`);
    if (state.meta) console.log(`[2in1] stats: MAT=${state.meta.stats.MAT_land_mean} MAP=${state.meta.stats.MAP_land_mean} koppen=${state.meta.stats.koppen_class_count}/30`);
  });
}
boot();
