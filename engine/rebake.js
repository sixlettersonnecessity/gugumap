// -*- coding: utf-8 -*-
// Shared synchronous rebake core used by boot and worker_threads.
'use strict';

const fs = require('fs');
const path = require('path');
const engine = require('./engine/model.js');
const { MappingService, KOPPEN_CODES } = require('./mapping.js');
const { renderSkins, writeSkinAssets, buildStreamlinesHighRes, renderRobinsonPoster, renderLegend,
  renderElevationDiff, writePNG } = require('./renderer.js');

const PRES_W = 1120, PRES_H = 560;
const ROOT = __dirname;

function upsampleField(src, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const sy = Math.max(0, Math.min(sh - 1, (y + 0.5) * sh / dh - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(sh - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = (x + 0.5) * sw / dw - 0.5;
      let x0 = Math.floor(sx); const fx = sx - x0;
      x0 = ((x0 % sw) + sw) % sw;
      const x1 = (x0 + 1) % sw;
      const a = src[y0 * sw + x0] * (1 - fx) + src[y0 * sw + x1] * fx;
      const b = src[y1 * sw + x0] * (1 - fx) + src[y1 * sw + x1] * fx;
      out[y * dw + x] = a * (1 - fy) + b * fy;
    }
  }
  return out;
}

function loadEarthBase() {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'earth-560x280.json'), 'utf8'));
  return upsampleField(raw.elevation, raw.width, raw.height, PRES_W, PRES_H);
}

function atomicWrite(file, data) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function buildStats(world, packet, elapsedMs, opts) {
  const W = packet.W, H = packet.H;
  // C11 unified statistics: MAT/MAP/land-area are computed on the engine grid with cos(lat)
  // area weights (same口径 as anomaly-forge v1.8 Earth validation). Peel class shares are
  // computed on the presentation grid from the 12-month mapped fields.
  let sw = 0, tsum = 0, psum = 0, landN = 0;
  for (let y = 0; y < world.H; y++) {
    const c = Math.max(0.05, Math.cos((90 - (y + 0.5) * 180 / world.H) * Math.PI / 180));
    for (let x = 0; x < world.W; x++) {
      const i = y * world.W + x;
      if (world.ocean[i]) continue;
      sw += c; tsum += c * world.tempAnnualC[i]; psum += c * world.precipAnnual[i]; landN++;
    }
  }
  const counts = new Uint32Array(30);
  let landHi = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (packet.ocean[i]) continue;
      counts[packet.koppenIdx[i]]++; landHi++;
    }
  }
  const shares = {};
  for (let k = 0; k < 30; k++) if (counts[k]) shares[KOPPEN_CODES[k]] = Number((counts[k] / Math.max(1, landHi) * 100).toFixed(2));
  const entries = Object.entries(shares).sort((a, b) => b[1] - a[1]);
  const sharesObj = Object.fromEntries(entries);
  let oceanSpeed = 0, oceanN = 0, landMax = 0;
  for (let i = 0; i < world.N; i++) {
    const sp = Math.hypot(world.currentU[i], world.currentV[i]);
    if (world.ocean[i]) { oceanSpeed += sp; oceanN++; }
    else if (sp > landMax) landMax = sp;
  }
  return {
    land_cells: landN,
    MAT_land_mean: Number((tsum / Math.max(1e-9, sw)).toFixed(2)),
    MAP_land_mean: Number((psum / Math.max(1e-9, sw)).toFixed(1)),
    koppen_class_count: entries.length,
    koppen_shares_pct: sharesObj,
    koppen_note: 'Peel 30 类：使用引擎 12 个月温度/降水场分类（12 个月为 2 季谐波重构）',
    ocean: {
      current_speed_mean_ms: Number((oceanSpeed / Math.max(1, oceanN)).toFixed(4)),
      land_speed_max_ms: Number(landMax.toFixed(6)),
      ocean_cells: oceanN
    },
    engine_grid: `${world.W} × ${world.H}`,
    engine_grid_width: world.W,
    engine_grid_height: world.H,
    stats_grid: 'engine grid · cos(lat) area weighted · land cells',
    stats_land_cells_engine: landN,
    stats_land_cells_presentation: landHi,
    presentation_grid: `${W} × ${H}`,
    mapping_version: 'mapping-v1.2',
    engine_version: 'anomaly-forge-1.8.0-single-track',
    precip_mode: 'single-track hybrid (80% fast + 20% Geo PW, global 0.95, P0=800, kMoist=4.5, K=5.0)',
    radiative_feedback: 'active (AplusBT/cloud anomaly, default radFeedbackK=0.06)',
    radiative_closure: 'iterative fixed-point (cloud -> radiation -> T/SST, converges in 2 passes)',
    ocean_solver: 'hybrid 65% coastal + 35% Stommel-Munk iterative vorticity solver; depth-weighted friction; upwelling index',
    salinity_coupling: 'active: river runoff -> plume diffusion -> surface salinity (PSU) + weak coastal current damping',
    precipitation_core: 'legacy 80% + Geo PW 20%; global scale from params.precipScale (Earth preset opts into 0.95; P0 map regression removed)',
    wind_meridional: 'ITCZ/Ferrel amplitudes from params (defaults untuned: taper 2.4, ferrelAmp 0; Earth preset opts in)',
    sst_slab: 'symmetric configurable mixed-layer depth (+ shortwave penetration); no Earth-fitted hemispheric table',
    grid_registry: '2:1 levels 280x140 / 560x280 / 1120x560 / 2240x1120 / 4096x2048',
    source: opts.source,
    preset: opts.preset,
    seed: opts.seed,
    last_rebake_ms: elapsedMs
  };
}

function buildMeta(world, packet, elapsedMs, opts) {
  const stats = buildStats(world, packet, elapsedMs, opts);
  return {
    schema: 'geo-climate-studio-2in1-v2',
    name: 'Geo Climate Studio 2-in-1',
    grid: { width: packet.W, height: packet.H },
    presentationGrid: { width: packet.W, height: packet.H },
    engineGrid: { width: world.W, height: world.H },
    mappingVersion: 'mapping-v1.2',
    revision: opts.revision,
    sculpt_render_count: opts.rebakeCount,
    source: opts.source,
    preset: opts.preset,
    seed: opts.seed,
    params: opts.params,
    updated_at: new Date().toISOString(),
    skins: {
      satellite: { label: '仿卫星', dir: 'tiles_satellite', preview: 'previews/satellite.png' },
      hypsometric: { label: '分层设色', dir: 'tiles_hypsometric', preview: 'previews/hypsometric.png' },
      white: { label: '白模', dir: 'tiles_white', preview: 'previews/white.png' },
      koppen: { label: '柯本气候', dir: 'tiles_koppen', preview: 'previews/koppen.png' }
    },
    previews: {
      overview: 'previews/overview.png', satellite: 'previews/satellite.png',
      hypsometric: 'previews/hypsometric.png', white: 'previews/white.png', koppen: 'previews/koppen.png'
    },
    stats,
    attribution: 'anomaly-forge engine (PolyForm/MIT notices) + Geo Climate Studio (MIT) + climlab (MIT)'
  };
}

function performRebake(opts) {
  const t0 = Date.now();
  const runtimeDir = opts.runtimeDir;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(path.join(runtimeDir, 'previews'), { recursive: true });
  onProgress('准备高程', 5);
  let hi;
  if (opts.highresElev && opts.highresElev.length === PRES_W * PRES_H) {
    hi = Float32Array.from(opts.highresElev);
  } else if (opts.source === 'procedural') {
    // Generate a fresh procedural world at 560x280 then upsample to presentation 1120x560.
    onProgress('生成程序化世界（560×280 基准）', 10);
    const wBase = engine.generateWorld(opts.params || {}, opts.seed || 'world', 560, 280);
    hi = upsampleField(wBase.elev, 560, 280, PRES_W, PRES_H);
    // ensure land/sea mask from base; highres keeps continuous elevation
  } else {
    hi = loadEarthBase();
  }
  const engineW = opts.engineW, engineH = opts.engineH;
  const mapping = new MappingService(PRES_W, PRES_H);
  mapping.setHighresElevation(hi);
  mapping.setEngineGrid(engineW, engineH);
  onProgress('Mapping 下采样（面积平均）', 18);
  const coarseElev = mapping.downsampleElevation();
  onProgress('JS 引擎重算温度/降水/风/洋流/SST', 30);
  const world = engine.generateWorldFromElevation(opts.params || {}, opts.seed || 'earth', coarseElev, null, false);
  onProgress('Mapping 上采样（递减率/雨影/海岸 SST/Peel）', 68);
  const packet = mapping.upsampleClimate(world);
  onProgress('渲染四皮肤', 74);
  const skins = renderSkins(packet, opts.rivers || null);
  onProgress('写入瓦片与预览', 86);
  writeSkinAssets(runtimeDir, packet, skins);
  onProgress('罗宾逊海报与图例', 90);
  const poster = renderRobinsonPoster(packet, skins.satellite, 'satellite');
  writePNG(path.join(runtimeDir, 'previews', 'poster_robinson.png'), poster.rgb, poster.width, poster.height);
  const legend = renderLegend(packet);
  writePNG(path.join(runtimeDir, 'previews', 'legend.png'), legend.rgb, legend.width, legend.height);
  let diff = null;
  if (opts.previousHighresElev && opts.previousHighresElev.length === PRES_W * PRES_H) {
    diff = renderElevationDiff({ W: PRES_W, H: PRES_H, elev: hi, ocean: packet.ocean }, opts.previousHighresElev);
    if (diff) writePNG(path.join(runtimeDir, 'previews', 'diff.png'), diff.rgb, diff.width, diff.height);
  } else {
    try { fs.rmSync(path.join(runtimeDir, 'previews', 'diff.png'), { force: true }); } catch {}
  }
  onProgress('重建高分辨率洋流流线（RK2）', 94);
  const streamlines = buildStreamlinesHighRes(packet, 110);
  const elapsedMs = Date.now() - t0;
  const meta = buildMeta(world, packet, elapsedMs, opts);
  meta.previews.poster = 'previews/poster_robinson.png';
  meta.previews.legend = 'previews/legend.png';
  if (diff) meta.previews.diff = 'previews/diff.png';
  meta.updated_at = new Date().toISOString();
  onProgress('写入状态与索引', 97);
  fs.writeFileSync(path.join(runtimeDir, 'ocean_streamlines.json'), JSON.stringify(streamlines));
  fs.writeFileSync(path.join(runtimeDir, 'terrain_meta.json'), JSON.stringify(meta, null, 2));
  const stateDoc = {
    schema: 'geo-climate-studio-2in1-state-v2',
    mappingVersion: 'mapping-v1.2',
    engineGrid: { width: engineW, height: engineH },
    presentationGrid: { width: PRES_W, height: PRES_H },
    source: opts.source, preset: opts.preset, seed: opts.seed, params: opts.params,
    revision: opts.revision, sculpt_render_count: opts.rebakeCount,
    subgrid_patches: Array.isArray(opts.subgridPatches) ? opts.subgridPatches.slice(-200) : [],
    updated_at: meta.updated_at
  };
  atomicWrite(path.join(runtimeDir, 'terrain_state.json'), JSON.stringify(stateDoc, null, 2));
  atomicWrite(path.join(runtimeDir, 'highres_dem.bin'), Buffer.from(hi.buffer, hi.byteOffset, hi.byteLength));
  onProgress('完成', 100);
  return { meta, streamlines, elapsedMs };
}

module.exports = { performRebake, loadEarthBase, upsampleField, atomicWrite, PRES_W, PRES_H };
