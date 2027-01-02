#!/usr/bin/env node
// -*- coding: utf-8 -*-
// Tiled high-resolution presentation baker CLI.
// Usage: node tools/bake_highres.js --width 2240 --height 1120 --out runtime_2240 [--engine 140]
//        node tools/bake_highres.js --width 4096 --height 2048 --out runtime_4096
'use strict';
const fs = require('fs');
const path = require('path');
const { bakeTiledPresentation } = require('../tile_pipeline.js');
const { loadEarthBase, PRES_W, PRES_H } = require('../rebake.js');
const { fullParams } = require('../presets.js');
const argv = process.argv.slice(2);
function arg(name, def) { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def; }
const ROOT = path.resolve(__dirname, '..');
const W = Number(arg('width', 2240)), H = Number(arg('height', 1120));
const engineH = Number(arg('engine', 140)) === 280 ? 280 : 140;
const runtime = path.resolve(arg('runtime', path.join(ROOT, 'runtime')));
const outDir = path.resolve(arg('out', path.join(ROOT, `runtime_${W}x${H}`)));
let base = loadEarthBase();
const demP = path.join(runtime, 'highres_dem.bin');
if (fs.existsSync(demP)) {
  const buf = fs.readFileSync(demP);
  if (buf.length === PRES_W * PRES_H * 4) base = Float32Array.from(new Float32Array(buf.buffer, buf.byteOffset, PRES_W * PRES_H));
}
let state = {};
try { state = JSON.parse(fs.readFileSync(path.join(runtime, 'terrain_state.json'), 'utf8')); } catch {}
const params = fullParams(state.params || {});
console.log(`[bake] ${W}x${H} tiles from base ${PRES_W}x${PRES_H}, engine ${engineH * 2}x${engineH}, out=${outDir}`);
const t0 = Date.now();
bakeTiledPresentation({ presentationWidth: W, presentationHeight: H, engineHeight: engineH, baseElev: base, params, seed: state.seed || 'earth', outDir,
  onProgress: (stage, pct) => { if (pct % 20 === 0 || pct === 100) console.log(`[bake] ${stage} ${pct}%`); }
}).then(res => {
  console.log(`[bake] done in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${res.width}x${res.height}, ${res.tiles} tiles, preview ${res.preview.width}x${res.preview.height}`);
}).catch(e => { console.error(e); process.exit(1); });
