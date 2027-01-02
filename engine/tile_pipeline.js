// -*- coding: utf-8 -*-
// Tiled high-resolution presentation baker: memory-bounded generation of 2240x1120 / 4096x2048
// tile pyramids directly from the engine world + base high-res DEM (no full-image monthly arrays).
'use strict';
const fs = require('fs');
const path = require('path');
const engine = require('./engine/model.js');
const { MappingService, KOPPEN_RGB, peelClassify, KOPPEN_CODES } = require('./mapping.js');
const { encodePNG, writePNG } = require('./renderer.js');
const { loadEarthBase, upsampleField, PRES_W, PRES_H } = require('./rebake.js');

const TILE = 256;
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function lerp(a, b, t) { return a + (b - a) * t; }
function mix(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }
function ramp(stops, t) {
  t = clamp(t, 0, 1) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(t)), f = t - i;
  return [lerp(stops[i][0], stops[i + 1][0], f), lerp(stops[i][1], stops[i + 1][1], f), lerp(stops[i][2], stops[i + 1][2], f)];
}
const ELEV_STOPS = [[36,96,56],[92,138,72],[164,160,92],[194,154,104],[144,118,98],[220,220,220]];

function bilinearField(field, pw, ph, px, py) {
  px = ((px % pw) + pw) % pw; py = clamp(py, 0, ph - 1);
  const x0 = Math.floor(px), y0 = Math.floor(py), x1 = (x0 + 1) % pw, y1 = Math.min(ph - 1, y0 + 1);
  const fx = px - x0, fy = py - y0;
  const a = field[y0 * pw + x0], b = field[y0 * pw + x1], c = field[y1 * pw + x0], d = field[y1 * pw + x1];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}
function nearestOceanMap(pw, ph, ocean) {
  const out = new Int32Array(pw * ph).fill(-1), q = new Int32Array(pw * ph);
  let head = 0, tail = 0;
  for (let i = 0; i < out.length; i++) if (ocean[i]) { out[i] = i; q[tail++] = i; }
  while (head < tail) {
    const i = q[head++], x = i % pw, y = (i / pw) | 0;
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const xx = (x + dx + pw) % pw, yy = y + dy; if (yy < 0 || yy >= ph) continue;
      const j = yy * pw + xx; if (out[j] < 0) { out[j] = out[i]; q[tail++] = j; }
    }
  }
  return out;
}

async function bakeTiledPresentation(opts) {
  const W = opts.presentationWidth || 2240, H = opts.presentationHeight || 1120;
  if (W !== H * 2) throw new Error('presentation must be 2:1');
  const engineH = opts.engineHeight === 280 ? 280 : 140, engineW = engineH * 2;
  const outDir = opts.outDir;
  fs.mkdirSync(outDir, { recursive: true });
  // base high-res DEM: prefer provided base (1120x560) else load Earth base
  let base = opts.baseElev && opts.baseElev.length === PRES_W * PRES_H ? Float32Array.from(opts.baseElev) : loadEarthBase();
  const mapping = new MappingService(PRES_W, PRES_H);
  mapping.setHighresElevation(base);
  mapping.setEngineGrid(engineW, engineH);
  const coarse = mapping.downsampleElevation();
  const world = engine.generateWorldFromElevation(opts.params || {}, opts.seed || 'earth', coarse, null, false);
  const pw = world.W, ph = world.H;
  const nearestOcean = nearestOceanMap(pw, ph, world.ocean);
  const skins = ['satellite', 'hypsometric', 'white', 'koppen'];
  for (const s of skins) fs.rmSync(path.join(outDir, `tiles_${s}`), { recursive: true, force: true });
  const nx = Math.ceil(W / TILE), ny = Math.ceil(H / TILE);
  for (const s of skins) for (let tx = 0; tx < nx; tx++) fs.mkdirSync(path.join(outDir, `tiles_${s}`, '2', String(tx)), { recursive: true });
  // low-res preview accumulators (1/4 scale for 2240, 1/8 for 4096)
  const pScale = W <= 2240 ? 4 : 8, prevW = Math.floor(W / pScale), prevH = Math.floor(H / pScale);
  const previews = {}; for (const s of skins) previews[s] = new Uint8Array(prevW * prevH * 3);
  const tBuf = {}; for (const s of skins) tBuf[s] = new Uint8Array(TILE * TILE * 3);
  function highElevAt(x, y) {
    // sample base DEM bilinear at target pixel (presentation coordinate)
    const sx = (x + 0.5) * PRES_W / W - 0.5, sy = (y + 0.5) * PRES_H / H - 0.5;
    let x0 = Math.floor(sx); const fx = sx - x0; x0 = ((x0 % PRES_W) + PRES_W) % PRES_W; const x1 = (x0 + 1) % PRES_W;
    const y0 = Math.floor(sy), y1 = Math.min(PRES_H - 1, y0 + 1), fy = clamp(sy - y0, 0, 1);
    const a = base[clamp(y0, 0, PRES_H - 1) * PRES_W + x0] * (1 - fx) + base[clamp(y0, 0, PRES_H - 1) * PRES_W + x1] * fx;
    const b = base[y1 * PRES_W + x0] * (1 - fx) + base[y1 * PRES_W + x1] * fx;
    return a * (1 - fy) + b * fy;
  }
  function colorAt(x, y) {
    const lat = 90 - (y + 0.5) * 180 / H, lon = (x + 0.5) * 360 / W - 180;
    const elev = highElevAt(x, y); const isO = elev <= 0;
    const px = (x + 0.5) * pw / W - 0.5, py = (y + 0.5) * ph / H - 0.5;
    let pi = Math.min(ph - 1, Math.max(0, Math.floor((y + 0.5) * ph / H))) * pw + Math.min(pw - 1, Math.max(0, Math.floor((x + 0.5) * pw / W)));
    if (isO && !world.ocean[pi]) { const n = nearestOcean[pi]; if (n >= 0) pi = n; }
    const parentElev = bilinearField(world.elev, pw, ph, px, py);
    const dz = clamp(elev - parentElev, -4000, 4000);
    let temp = bilinearField(world.tempAnnualC, pw, ph, px, py) - (isO ? 0 : 6.5 * dz / 1000);
    if (isO) {
      const sst = world.sstAnnualC[pi];
      if (Number.isFinite(sst)) temp = sst;
    }
    const precip = Math.max(0, bilinearField(world.precipAnnual, pw, ph, px, py));
    const cloud = bilinearField(world.cloudAnnual, pw, ph, px, py);
    const snow = isO ? 0 : clamp(bilinearField(world.snowCover || new Float32Array(world.N), pw, ph, px, py), 0, 1);
    const ice = isO ? clamp(bilinearField(world.seaIce || new Float32Array(world.N), pw, ph, px, py), 0, 1) : 0;
    const shade = clamp(0.9 + ((highElevAt(x + 2, y) - highElevAt(x - 2, y)) / 80 * 0.4 + (highElevAt(x, y - 2) - highElevAt(x, y + 2)) / 80 * 0.35), 0.55, 1.25);
    // hypsometric
    let col;
    if (isO) col = mix([38,116,148],[8,24,48], clamp(-elev/6000,0,1));
    else { col = ramp(ELEV_STOPS, clamp((elev + 100) / 5000, 0, 1)); if (snow > 0.05) col = mix(col,[240,244,248], clamp(snow*0.85,0,0.85)); }
    let r = clamp(col[0]*shade,0,255), g = clamp(col[1]*shade,0,255), b = clamp(col[2]*shade,0,255);
    const hyp = [r,g,b];
    // satellite
    if (isO) {
      col = mix([32,104,134],[9,30,62], clamp(-elev/5500,0,1));
      col = mix(col,[156,196,190], clamp((temp-12)/22,0,1)*0.24);
      if (ice>0.02) col = mix(col,[230,240,246], ice*0.9);
    } else {
      const wet = clamp(precip/1800,0,1), tN = clamp((temp-8)/20,0,1);
      col = mix([188,166,112],[52,112,62], wet); col = mix(col,[94,134,66], tN*0.22);
      if (elev>1600) col = mix(col,[134,122,104], clamp((elev-1600)/2500,0,1));
      const sc = snow || clamp((-1-temp)/10,0,1); if (sc>0.02) col = mix(col,[242,246,250], sc*0.92);
      col = mix(col,[230,236,238], clamp(cloud,0,1)*0.16);
    }
    const sat = [clamp(col[0]*shade,0,255), clamp(col[1]*shade,0,255), clamp(col[2]*shade,0,255)];
    // white
    col = isO ? [26,42,58] : mix([232,236,238],[156,166,174], clamp((elev+200)/5200,0,1));
    const wht = [clamp(col[0]*shade,0,255), clamp(col[1]*shade,0,255), clamp(col[2]*shade,0,255)];
    // koppen: engine 12-month fields at nearest parent cell + high-res lapse correction
    let kcol;
    if (isO) kcol = [12,26,40];
    else {
      const tM = new Float32Array(12), pM = new Float32Array(12);
      for (let m = 0; m < 12; m++) {
        tM[m] = world.tempMonthlyC[m][pi] + 6.5 * dz / 1000;
        pM[m] = Math.max(0, world.precipMonthlyC[m][pi]);
      }
      const code = peelClassify(tM, pM);
      const idx = KOPPEN_CODES.indexOf(code);
      kcol = (KOPPEN_RGB[idx] || KOPPEN_RGB[28]).slice();
    }
    // coast highlight using local neighbor ocean check
    const coast = !isO && (highElevAt(x+1,y)<=0 || highElevAt(x-1,y)<=0 || highElevAt(x,y+1)<=0 || highElevAt(x,y-1)<=0);
    if (coast) {
      hyp[0]=lerp(hyp[0],205,0.42); hyp[1]=lerp(hyp[1],190,0.42); hyp[2]=lerp(hyp[2],145,0.42);
      sat[0]=lerp(sat[0],215,0.42); sat[1]=lerp(sat[1],198,0.42); sat[2]=lerp(sat[2],160,0.42);
      wht[0]=lerp(wht[0],190,0.35); wht[1]=lerp(wht[1],180,0.35); wht[2]=lerp(wht[2],160,0.35);
      kcol[0]=lerp(kcol[0],220,0.28); kcol[1]=lerp(kcol[1],210,0.28); kcol[2]=lerp(kcol[2],180,0.28);
    }
    return { satellite: sat, hypsometric: hyp, white: wht, koppen: kcol };
  }
  for (let ty = 0; ty < ny; ty++) {
    const th = Math.min(TILE, H - ty * TILE);
    for (let tx = 0; tx < nx; tx++) {
      const tw = Math.min(TILE, W - tx * TILE);
      for (const s of skins) tBuf[s].fill(18);
      for (let j = 0; j < th; j++) {
        const y = ty * TILE + j;
        for (let i = 0; i < tw; i++) {
          const x = tx * TILE + i;
          const cols = colorAt(x, y);
          const ti = (j * TILE + i) * 3;
          for (const s of skins) { tBuf[s][ti] = cols[s][0]; tBuf[s][ti+1] = cols[s][1]; tBuf[s][ti+2] = cols[s][2]; }
          if (x % pScale === 0 && y % pScale === 0) {
            const px = Math.floor(x / pScale), py = Math.floor(y / pScale);
            if (px < prevW && py < prevH) for (const s of skins) {
              const pi2 = (py * prevW + px) * 3; const c = cols[s];
              previews[s][pi2] = c[0]; previews[s][pi2+1] = c[1]; previews[s][pi2+2] = c[2];
            }
          }
        }
      }
      for (const s of skins) {
        const tileRgb = new Uint8Array(tw * th * 3);
        for (let j = 0; j < th; j++) tileRgb.set(tBuf[s].subarray(j * TILE * 3, j * TILE * 3 + tw * 3), j * tw * 3);
        fs.writeFileSync(path.join(outDir, `tiles_${s}`, '2', String(tx), `${ty}.png`), encodePNG(tileRgb, tw, th));
      }
    }
    if (opts.onProgress) opts.onProgress('tile rows', Math.round((ty + 1) / ny * 100));
  }
  const manifest = { tile_size: TILE, levels: { '2': { width: W, height: H, nx, ny } }, attribution: '2-in-1 tiled pipeline' };
  for (const s of skins) fs.writeFileSync(path.join(outDir, `tiles_${s}`, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.mkdirSync(path.join(outDir, 'previews'), { recursive: true });
  for (const s of skins) writePNG(path.join(outDir, 'previews', `${s}_highres_preview.png`), previews[s], prevW, prevH);
  return { width: W, height: H, engineWidth: engineW, engineHeight: engineH, skins, tiles: skins.length * nx * ny, preview: { width: prevW, height: prevH }, manifest };
}

module.exports = { bakeTiledPresentation };
