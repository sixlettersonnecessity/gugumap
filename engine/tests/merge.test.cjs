#!/usr/bin/env node
// -*- coding: utf-8 -*-
'use strict';
const assert = require('assert');
const engine = require('../engine/model.js');
const { MappingService, GridRegistry } = require('../mapping.js');
const { renderSkins, encodePNG, buildStreamlines, buildStreamlinesHighRes,
  renderRobinsonPoster, renderLegend, renderHeightmap, renderElevationDiff } = require('../renderer.js');
const { WorldSource } = require('../worldsource.js');
const { bakeTiledPresentation } = require('../tile_pipeline.js');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('  ✓ ' + msg); }
function bilinearUpsample(src, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const sy = Math.max(0, Math.min(sh - 1, (y + 0.5) * sh / dh - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(sh - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = (x + 0.5) * sw / dw - 0.5;
      let x0 = Math.floor(sx); const fx = sx - x0;
      x0 = ((x0 % sw) + sw) % sw; const x1 = (x0 + 1) % sw;
      const a = src[y0 * sw + x0] * (1 - fx) + src[y0 * sw + x1] * fx;
      const b = src[y1 * sw + x0] * (1 - fx) + src[y1 * sw + x1] * fx;
      out[y * dw + x] = a * (1 - fy) + b * fy;
    }
  }
  return out;
}

(async () => {
  console.log('[1] engine + mapping conservation');
  const world = engine.generateWorld({}, 'merged-test', 280, 140);
  ok(world.W === 280 && world.H === 140, 'engine generates a 280x140 world');
  ok(Array.isArray(world.tempMonthlyC) && world.tempMonthlyC.length === 12 && Array.isArray(world.precipMonthlyC) && world.precipMonthlyC.length === 12,
    'engine exports 12 monthly temperature and precipitation fields');
  let monthlyOk = true;
  for (let i = 0; i < world.N; i += 53) {
    let ps = 0, ts = 0;
    for (let m = 0; m < 12; m++) {
      if (!Number.isFinite(world.tempMonthlyC[m][i]) || !Number.isFinite(world.precipMonthlyC[m][i]) || world.precipMonthlyC[m][i] < 0) monthlyOk = false;
      ps += world.precipMonthlyC[m][i]; ts += world.tempMonthlyC[m][i];
    }
    if (Math.abs(ps - world.precipAnnual[i]) > 1e-3) monthlyOk = false;
    if (!world.ocean[i] && Math.abs(ts / 12 - world.tempAnnualC[i]) > 0.05) monthlyOk = false;
  }
  ok(monthlyOk, 'monthly precipitation sums to annual and land monthly temperature averages to annual');
  ok(GridRegistry.list().length >= 5 && GridRegistry.get('1120x560').parent === '2240x1120' && GridRegistry.is2to1(4096, 2048),
    'Grid Registry exposes 2:1 engine/presentation levels and parent links');
  ok(world.radiativeFeedback && world.radiativeFeedback.length === world.N && world.radiativeFeedback.some(v => Math.abs(v) > 1e-4),
    'climlab-style cloud/radiation feedback is active (non-zero radiative temperature correction)');
  ok(world.radiativeBalance && world.radiativeBalance.iterations >= 1 && world.radiativeBalance.converged &&
    world.radiativeBalance.maxResidual < 0.01, 'radiative-convective loop iterates to convergence (iterations=' + world.radiativeBalance.iterations + ', residual=' + world.radiativeBalance.maxResidual.toExponential(2) + ' K)');
  let salOk = true, salN = 0, salSum = 0;
  for (let i = 0; i < world.N; i++) {
    if (world.ocean[i]) { if (!(world.salinity[i] >= 27.5 && world.salinity[i] <= 38)) salOk = false; salN++; salSum += world.salinity[i]; }
    else if (!Number.isNaN(world.salinity[i])) salOk = false;
  }
  ok(salOk && salN > 0 && Number.isFinite(world.riverFreshwater[0]) && world.salinityNote, 'river freshwater -> salinity tracer is populated on ocean and NaN on land (mean ' + (salSum / Math.max(1, salN)).toFixed(3) + ' PSU)');
  let upBad = 0, upSum = 0;
  for (let i = 0; i < world.N; i += 31) {
    if (!world.ocean[i]) continue;
    const v = world.upwelling[i];
    if (!Number.isFinite(v) || v < 0 || v > 1) upBad++;
    upSum += v;
  }
  ok(upBad === 0 && upSum > 0, 'coastal upwelling index is physical and populated');
  const mapping = new MappingService(1120, 560);
  mapping.setEngineGrid(280, 140);
  const hiElev = bilinearUpsample(world.elev, 280, 140, 1120, 560);
  mapping.setHighresElevation(hiElev);
  ok(mapping.downsampleElevation().length === 280 * 140, 'downsample elevation returns engine grid');
  const hi = mapping.upsampleClimate(world);
  ok(hi.W === 1120 && hi.H === 560 && hi.tempAnnualC.length === 1120 * 560, 'upsampleClimate returns 1120x560 presentation packet');
  let bad = 0;
  for (let i = 0; i < hi.N; i += 37) {
    if (!Number.isFinite(hi.tempAnnualC[i]) || !Number.isFinite(hi.precipAnnual[i]) || hi.precipAnnual[i] < 0) bad++;
    if (!hi.ocean[i] && Number.isFinite(hi.sstAnnualC[i])) bad++;
  }
  ok(bad === 0, 'temperature/precip finite, precip non-negative, land SST is NaN');
  let sstOcean = 0, oceanN = 0;
  for (let i = 0; i < hi.N; i += 29) if (hi.ocean[i]) { oceanN++; if (Number.isFinite(hi.sstAnnualC[i])) sstOcean++; }
  ok(oceanN > 0 && sstOcean / oceanN > 0.8, 'ocean SST is populated without land bleed');
  // parent-cell mean conservation (sample parent cells)
  let maxTempErr = 0, maxPrecErr = 0;
  for (let py = 4; py < 136; py += 17) {
    for (let px = 4; px < 276; px += 19) {
      if (world.ocean[py * 280 + px]) continue;
      let pureLand = true;
      for (let yy = 0; yy < 4 && pureLand; yy++) for (let xx = 0; xx < 4; xx++) {
        const i = (py * 4 + yy) * 1120 + px * 4 + xx;
        if (hi.ocean[i]) { pureLand = false; break; }
      }
      if (!pureLand) continue;
      let ts = 0, ps = 0, n = 0;
      for (let yy = 0; yy < 4; yy++) for (let xx = 0; xx < 4; xx++) {
        const i = (py * 4 + yy) * 1120 + px * 4 + xx;
        ts += hi.tempAnnualC[i]; ps += hi.precipAnnual[i]; n++;
      }
      maxTempErr = Math.max(maxTempErr, Math.abs(ts / n - world.tempAnnualC[py * 280 + px]));
      maxPrecErr = Math.max(maxPrecErr, Math.abs(ps / n - world.precipAnnual[py * 280 + px]));
    }
  }
  ok(maxTempErr < 0.05, 'upscaled temperature preserves parent cell mean (max err ' + maxTempErr.toExponential(2) + ' °C)');
  ok(maxPrecErr < 2.0, 'upscaled precipitation preserves parent cell mean (max err ' + maxPrecErr.toFixed(2) + ' mm)');
  let coastTempErr = 0, coastPrecErr = 0, coastN = 0;
  for (let py = 1; py < 139; py++) {
    for (let px = 1; px < 279; px++) {
      let landC = 0, ocC = 0, ts = 0, psL = 0, psO = 0;
      for (let yy = 0; yy < 4; yy++) for (let xx = 0; xx < 4; xx++) {
        const i = (py * 4 + yy) * 1120 + px * 4 + xx;
        if (hi.ocean[i]) { ocC++; psO += hi.precipAnnual[i]; }
        else { landC++; ts += hi.tempAnnualC[i]; psL += hi.precipAnnual[i]; }
      }
      if (!landC || !ocC) continue;
      coastN++;
      coastTempErr = Math.max(coastTempErr, Math.abs(ts / landC - world.tempAnnualC[py * 280 + px]));
      coastPrecErr = Math.max(coastPrecErr, Math.abs(psL / landC - world.precipAnnual[py * 280 + px]));
    }
  }
  ok(coastN > 0 && coastTempErr < 0.05, 'mixed coast cells preserve land-mean temperature (' + coastN + ' cells, max err ' + coastTempErr.toExponential(2) + ')');
  ok(coastN > 0 && coastPrecErr < 2.0, 'mixed coast cells preserve land-mean precipitation (max err ' + coastPrecErr.toFixed(2) + ' mm)');

  console.log('\n[2] high-res edit -> coarse feedback');
  let seedIdx = -1;
  for (let i = 0; i < world.N; i++) if (!world.ocean[i] && world.elev[i] > 100) { seedIdx = i; break; }
  ok(seedIdx >= 0, 'found a land cell for brush test');
  const sx = seedIdx % 280, sy = Math.floor(seedIdx / 280);
  const lon = (sx + 0.5) / 280 * 360 - 180, lat = 90 - (sy + 0.5) / 140 * 180;
  const beforeCoarse = mapping.downsampleElevation();
  const beforeAt = beforeCoarse[seedIdx];
  const applied = mapping.applyEdits([{ lon, lat, delta_m: 600, radius_deg: 4 }]);
  ok(applied === 1, 'Gaussian brush applied to high-res DEM');
  const afterCoarse = mapping.downsampleElevation();
  ok(afterCoarse[seedIdx] > beforeAt + 50, 'brush change propagates to engine grid via area average (' + beforeAt.toFixed(0) + ' → ' + afterCoarse[seedIdx].toFixed(0) + ' m)');
  const world2 = engine.generateWorldFromElevation({}, 'merged-test', afterCoarse, null, false);
  ok(world2.tempAnnualC[seedIdx] < world.tempAnnualC[seedIdx] - 0.1, 'engine rerun cools the edited mountain cell');
  const hi2 = mapping.upsampleClimate(world2);
  const hiIdx = (sy * 4) * 1120 + sx * 4;
  ok(hi2.elev[hiIdx] > hiElev[hiIdx], 'high-res presentation reflects edited terrain');
  ok(hi.koppenIdx.every(v => v >= 0 && v < 30), 'Peel-30 indices are in 0..29 range');

  console.log('\n[2b] ocean / coastal edit -> currents and SST feedback');
  let ocIdx = -1, ocSpeed = -1;
  for (let i = 0; i < world.N; i++) {
    if (!world.ocean[i]) continue;
    const sp = Math.hypot(world.currentU[i], world.currentV[i]);
    if (sp > ocSpeed) { ocSpeed = sp; ocIdx = i; }
  }
  ok(ocIdx >= 0, 'found an ocean cell for coastal edit test');
  const ox = ocIdx % 280, oy = Math.floor(ocIdx / 280);
  const olon = (ox + 0.5) / 280 * 360 - 180, olat = 90 - (oy + 0.5) / 140 * 180;
  const mapOcean = new MappingService(1120, 560);
  mapOcean.setEngineGrid(280, 140);
  mapOcean.setHighresElevation(bilinearUpsample(world.elev, 280, 140, 1120, 560));
  mapOcean.applyEdits([{ lon: olon, lat: olat, delta_m: 3000, radius_deg: 8 }]);
  const oceanCoarse = mapOcean.downsampleElevation();
  const worldOcean = engine.generateWorldFromElevation({}, 'merged-test', oceanCoarse, null, false);
  let maxDU = 0, maxDS = 0;
  for (let i = 0; i < world.N; i++) {
    if (!world.ocean[i]) continue;
    maxDU = Math.max(maxDU, Math.hypot(worldOcean.currentU[i] - world.currentU[i], worldOcean.currentV[i] - world.currentV[i]));
    if (Number.isFinite(world.sstAnnualC[i]) && Number.isFinite(worldOcean.sstAnnualC[i])) {
      maxDS = Math.max(maxDS, Math.abs(worldOcean.sstAnnualC[i] - world.sstAnnualC[i]));
    }
  }
  ok(maxDU > 0.05, 'coastal/ocean edit changes ocean currents (max Δu/v ' + maxDU.toFixed(3) + ' m/s)');
  ok(maxDS > 0.05, 'coastal/ocean edit propagates to SST (max ΔSST ' + maxDS.toFixed(2) + ' °C)');

  console.log('\n[3] rendering and streamlines');
  const skins = renderSkins(hi);
  ok(['satellite', 'hypsometric', 'white', 'koppen'].every(k => skins[k] && skins[k].length === 1120 * 560 * 3), 'four skin RGB buffers rendered at 1120x560');
  const png = encodePNG(skins.white, 64, 64);
  ok(png.slice(0, 8).toString('hex') === '89504e470d0a1a0a', 'pure-JS PNG encoder emits valid PNG signature');
  const sl = buildStreamlines(world, 72);
  ok(sl.streamlines.length > 10, 'ocean streamlines generated (' + sl.streamlines.length + ' lines)');
  let slBad = 0, landPts = 0, points = 0;
  for (const line of sl.streamlines) for (const p of line.points) {
    points++;
    if (p[0] < -180 || p[0] > 180 || p[1] < -90 || p[1] > 90) slBad++;
    const x = Math.min(279, Math.max(0, Math.floor((p[0] + 180) / 360 * 280)));
    const y = Math.min(139, Math.max(0, Math.floor((90 - p[1]) / 180 * 140)));
    if (!world.ocean[y * 280 + x]) landPts++;
  }
  ok(slBad === 0 && points > 200, 'all streamline points stay in lon/lat bounds (' + points + ' points)');
  ok(landPts / points < 0.02, 'streamlines stay off land (rounding-tolerance land points=' + landPts + ')');
  ok(hi.currentU && hi.currentV && hi.upwelling && hi.currentU.length === hi.N, 'presentation packet exposes high-res current vectors and upwelling');
  const slHi = buildStreamlinesHighRes(hi, 60);
  let hiSlBad = 0, hiLand = 0, hiPts = 0;
  for (const line of slHi.streamlines) for (const p of line.points) {
    hiPts++;
    if (p[0] < -180 || p[0] > 180 || p[1] < -90 || p[1] > 90) hiSlBad++;
    const x = Math.min(1119, Math.max(0, Math.floor((p[0] + 180) / 360 * 1120)));
    const y = Math.min(559, Math.max(0, Math.floor((90 - p[1]) / 180 * 560)));
    if (!hi.ocean[y * 1120 + x]) hiLand++;
  }
  ok(slHi.streamlines.length > 10 && hiSlBad === 0 && hiLand / Math.max(1, hiPts) < 0.03, 'high-resolution RK2 streamlines stay in bounds/off land (' + slHi.streamlines.length + ' lines, ' + hiPts + ' pts)');
  const poster = renderRobinsonPoster(hi, skins.satellite, 'satellite');
  ok(poster.width === 1600 && poster.height === 1000 && encodePNG(poster.rgb, poster.width, poster.height).slice(0, 8).toString('hex') === '89504e470d0a1a0a',
    'Robinson poster rendered as a valid 1600x1000 PNG');
  const legend = renderLegend(hi);
  ok(legend.width === 1000 && legend.height === 300 && legend.rgb.length === legend.width * legend.height * 3, 'poster legend rendered');
  const hmap = renderHeightmap(hi);
  ok(hmap.width === 1120 && hmap.height === 560 && hmap.rgb[0] === 0, 'Azgaar-compatible grayscale heightmap rendered (ocean=0)');
  const diff = renderElevationDiff(hi, hiElev);
  ok(diff && diff.rgb.length === hi.W * hi.H * 3, 'elevation before/after diff map rendered');
  const riverDoc = { schema: 'geo-climate-rivers-v1', rivers: [{ id: 'r', p: [-20, 10, 0, 15, 20, 12], level: 2, width_scale: 1.5 }] };
  const skinsR = renderSkins(hi, riverDoc);
  let riverDiffPx = 0;
  for (let i = 0; i < skins.satellite.length; i += 3) if (skins.satellite[i] !== skinsR.satellite[i] || skins.satellite[i + 1] !== skinsR.satellite[i + 1]) riverDiffPx++;
  ok(riverDiffPx > 5, 'editable rivers are baked into rendered skin (' + riverDiffPx + ' changed pixels)');
  // WorldSource per-subcell patch semantics
  const ws = new WorldSource(1120, 560, hiElev);
  const win = ws.localWindow(0, 0, 24);
  const deltas = new Array(576).fill(0); deltas[12 * 24 + 12] = 200;
  const beforePatch = ws.elev[(win.originY + 12) * 1120 + ((win.originX + 12 + 1120) % 1120)];
  const changed = ws.applySubgridPatch(win.originX, win.originY, 24, deltas);
  const afterPatch = ws.elev[(win.originY + 12) * 1120 + ((win.originX + 12 + 1120) % 1120)];
  ok(changed === 1 && Math.abs(afterPatch - beforePatch - 200) < 0.02 && ws.patches.length === 1,
    'WorldSource stores a genuine per-subcell 24x24 patch (+200 m at one cell, Δ=' + (afterPatch - beforePatch).toFixed(3) + ')');
  // Tiled high-res pipeline smoke (1120x560; 2240/4096 verified separately in tools/bake_highres.js)
  const tmpTile = path.join(os.tmpdir(), 'af2in1_tile_test_' + Date.now());
  const tileRes = await bakeTiledPresentation({ presentationWidth: 1120, presentationHeight: 560, engineHeight: 140, baseElev: hiElev, seed: 'tile-test', outDir: tmpTile });
  ok(tileRes.skins.length === 4 && fs.existsSync(path.join(tmpTile, 'tiles_satellite', 'manifest.json')), 'tiled presentation pipeline bakes 4-skin tiles independently');
  fs.rmSync(tmpTile, { recursive: true, force: true });

  console.log('\nAll ' + passed + ' merge core checks passed.');
})().catch(e => { console.error(e); process.exit(1); });
