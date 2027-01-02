// -*- coding: utf-8 -*-
// Pure-JS PNG renderer, four map skins, tile pyramid, previews and ocean streamlines.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { KOPPEN_RGB } = require('./mapping.js');

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function lerp(a, b, t) { return a + (b - a) * t; }
function mix(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }
function ramp(stops, t) {
  t = clamp(t, 0, 1) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(t)), f = t - i;
  return [lerp(stops[i][0], stops[i + 1][0], f), lerp(stops[i][1], stops[i + 1][1], f), lerp(stops[i][2], stops[i + 1][2], f)];
}

// ---------- PNG encoder (RGB, no external deps) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const b = Buffer.alloc(8 + data.length + 4);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, 4, 'ascii');
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
}
function encodePNG(rgb, width, height) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}
function writePNG(file, rgb, width, height) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encodePNG(rgb, width, height));
}
function cropTile(rgb, W, H, x0, y0, tw, th) {
  const out = new Uint8Array(tw * th * 3);
  for (let y = 0; y < th; y++) {
    const sy = Math.min(H - 1, y0 + y);
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(W - 1, x0 + x);
      const si = (sy * W + sx) * 3, di = (y * tw + x) * 3;
      out[di] = rgb[si]; out[di + 1] = rgb[si + 1]; out[di + 2] = rgb[si + 2];
    }
  }
  return out;
}
function downsampleRGB(rgb, W, H, targetW, targetH) {
  const out = new Uint8Array(targetW * targetH * 3);
  for (let y = 0; y < targetH; y++) {
    const sy = Math.min(H - 1, Math.floor((y + 0.5) * H / targetH));
    for (let x = 0; x < targetW; x++) {
      const sx = Math.min(W - 1, Math.floor((x + 0.5) * W / targetW));
      const si = (sy * W + sx) * 3, di = (y * targetW + x) * 3;
      out[di] = rgb[si]; out[di + 1] = rgb[si + 1]; out[di + 2] = rgb[si + 2];
    }
  }
  return out;
}

// ---------- skins ----------
function drawRiversOnSkin(rgb, W, H, rivers) {
  if (!rivers || !Array.isArray(rivers.rivers)) return;
  const list = rivers.rivers;
  function plot(x, y, col, alpha) {
    if (x < 0 || x >= W - 1 || y < 0 || y >= H - 1) return;
    const ix = Math.round(x), iy = Math.round(y);
    for (let dy = 0; dy <= 1; dy++) for (let dx = 0; dx <= 1; dx++) {
      const xx = Math.min(W - 1, ix + dx), yy = Math.min(H - 1, iy + dy);
      const i = (yy * W + xx) * 3;
      rgb[i] = Math.round(lerp(rgb[i], col[0], alpha));
      rgb[i + 1] = Math.round(lerp(rgb[i + 1], col[1], alpha));
      rgb[i + 2] = Math.round(lerp(rgb[i + 2], col[2], alpha));
    }
  }
  for (const rv of list) {
    if (!rv || rv.hidden || !Array.isArray(rv.p) || rv.p.length < 4) continue;
    const pts = rv.p;
    const widthScale = Number(rv.width_scale) || 1;
    for (let k = 0; k + 3 < pts.length; k += 2) {
      const x0p = (Number(pts[k]) + 180) / 360 * W, y0p = (90 - Number(pts[k + 1])) / 180 * H;
      const x1p = (Number(pts[k + 2]) + 180) / 360 * W, y1p = (90 - Number(pts[k + 3])) / 180 * H;
      if (![x0p, y0p, x1p, y1p].every(Number.isFinite)) continue;
      const steps = Math.max(1, Math.ceil(Math.hypot(x1p - x0p, y1p - y0p) * 1.5));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const x = x0p + (x1p - x0p) * t, y = y0p + (y1p - y0p) * t;
        plot(x, y, [56, 146, 214], 0.82);
        if (widthScale > 1.1) plot(x + 0.8, y + 0.4, [56, 146, 214], 0.55);
      }
    }
  }
}

function renderSkins(hi, rivers = null) {
  const W = hi.W, H = hi.H, N = W * H;
  const elev = hi.elev, ocean = hi.ocean;
  const temp = hi.tempAnnualC, precip = hi.precipAnnual, sst = hi.sstAnnualC;
  const snow = hi.snowCover, ice = hi.seaIce, cloud = hi.cloudAnnual;
  const koppen = hi.koppenIdx;
  // hillshade from presentation elevation
  const shade = new Float32Array(N);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - 1), y1 = Math.min(H - 1, y + 1);
    for (let x = 0; x < W; x++) {
      const x0 = (x + W - 1) % W, x1 = (x + 1) % W;
      const dx = (elev[y * W + x1] - elev[y * W + x0]) / 8;
      const dy = (elev[y0 * W + x] - elev[y1 * W + x]) / 8;
      shade[y * W + x] = clamp(0.82 + (-dx * 0.55 - dy * 0.35) / 55, 0.55, 1.25);
    }
  }
  const out = {};
  for (const skin of ['satellite', 'hypsometric', 'white', 'koppen']) out[skin] = new Uint8Array(N * 3);
  const coast = new Uint8Array(N);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (ocean[i]) continue;
    const l = ocean[y * W + (x + W - 1) % W], r = ocean[y * W + (x + 1) % W];
    const u = y > 0 ? ocean[(y - 1) * W + x] : 1, d = y < H - 1 ? ocean[(y + 1) * W + x] : 1;
    if (l || r || u || d) coast[i] = 1;
  }
  const elevStops = [[36, 96, 56], [92, 138, 72], [164, 160, 92], [194, 154, 104], [144, 118, 98], [220, 220, 220]];
  for (let i = 0; i < N; i++) {
    const z = elev[i], isO = ocean[i];
    const s = shade[i];
    const lat = 90 - (((i / W) | 0) + 0.5) * 180 / H;
    let col;
    const si = i * 3, base = si;
    // hypsometric
    if (isO) {
      const depth = clamp(-z / 6000, 0, 1);
      col = mix([38, 116, 148], [8, 24, 48], depth);
    } else {
      col = ramp(elevStops, clamp((z + 100) / 5000, 0, 1));
      if (snow && snow[i] > 0.05) col = mix(col, [240, 244, 248], clamp(snow[i] * 0.85, 0, 0.85));
    }
    let r = col[0] * s, g = col[1] * s, b = col[2] * s;
    if (coast[i]) { r = lerp(r, 205, 0.45); g = lerp(g, 190, 0.45); b = lerp(b, 145, 0.45); }
    out.hypsometric[si] = clamp(r, 0, 255); out.hypsometric[si + 1] = clamp(g, 0, 255); out.hypsometric[si + 2] = clamp(b, 0, 255);

    // satellite
    if (isO) {
      const t = Number.isFinite(sst[i]) ? sst[i] : clamp(temp[i], -2, 30);
      col = mix([32, 104, 134], [9, 30, 62], clamp(-z / 5500, 0, 1));
      col = mix(col, [156, 196, 190], clamp((t - 12) / 22, 0, 1) * 0.24);
      const ic = ice ? clamp(ice[i], 0, 1) : clamp((-1.5 - t) / 4.5, 0, 1);
      if (ic > 0.02) col = mix(col, [230, 240, 246], ic * 0.9);
    } else {
      const wet = clamp(precip[i] / 1800, 0, 1);
      const tempN = clamp((temp[i] - 8) / 20, 0, 1);
      col = mix([188, 166, 112], [52, 112, 62], wet);
      col = mix(col, [94, 134, 66], tempN * 0.22);
      if (z > 1600) col = mix(col, [134, 122, 104], clamp((z - 1600) / 2500, 0, 1));
      const sc = snow ? clamp(snow[i], 0, 1) : clamp((-1 - temp[i]) / 10, 0, 1);
      if (sc > 0.02) col = mix(col, [242, 246, 250], sc * 0.92);
      const cl = cloud ? clamp(cloud[i], 0, 1) : 0.3;
      col = mix(col, [230, 236, 238], cl * 0.16);
    }
    r = col[0] * s; g = col[1] * s; b = col[2] * s;
    if (coast[i]) { r = lerp(r, 215, 0.45); g = lerp(g, 198, 0.45); b = lerp(b, 160, 0.45); }
    out.satellite[si] = clamp(r, 0, 255); out.satellite[si + 1] = clamp(g, 0, 255); out.satellite[si + 2] = clamp(b, 0, 255);

    // white
    if (isO) { col = [26, 42, 58]; }
    else { const t = clamp((z + 200) / 5200, 0, 1); col = mix([232, 236, 238], [156, 166, 174], t); }
    r = col[0] * s; g = col[1] * s; b = col[2] * s;
    if (coast[i]) { r = lerp(r, 190, 0.35); g = lerp(g, 180, 0.35); b = lerp(b, 160, 0.35); }
    out.white[si] = clamp(r, 0, 255); out.white[si + 1] = clamp(g, 0, 255); out.white[si + 2] = clamp(b, 0, 255);

    // koppen
    if (isO) { col = [12, 26, 40]; }
    else { col = KOPPEN_RGB[koppen[i]] || KOPPEN_RGB[28]; col = [col[0], col[1], col[2]]; }
    r = col[0]; g = col[1]; b = col[2];
    if (coast[i]) { r = lerp(r, 220, 0.28); g = lerp(g, 210, 0.28); b = lerp(b, 180, 0.28); }
    out.koppen[si] = clamp(r, 0, 255); out.koppen[si + 1] = clamp(g, 0, 255); out.koppen[si + 2] = clamp(b, 0, 255);
  }
  if (rivers) for (const skin of Object.keys(out)) drawRiversOnSkin(out[skin], W, H, rivers);
  return out;
}

function writeSkinAssets(runtimeDir, hi, skinRgb) {
  const W = hi.W, H = hi.H, tile = 256;
  const nx = Math.ceil(W / tile), ny = Math.ceil(H / tile);
  const lw = Math.ceil(W / 2), lh = Math.ceil(H / 2);
  const lnx = Math.ceil(lw / tile), lny = Math.ceil(lh / tile);
  const manifestBase = {
    tile_size: tile,
    levels: {
      '1': { width: lw, height: lh, nx: lnx, ny: lny },
      '2': { width: W, height: H, nx, ny }
    },
    attribution: 'Geo Climate Studio 2-in-1 · anomaly-forge JS engine + mapping v1.0'
  };
  for (const skin of Object.keys(skinRgb)) {
    const rgb = skinRgb[skin];
    const dir = path.join(runtimeDir, `tiles_${skin}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, '2'), { recursive: true });
    for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
      const tw = Math.min(tile, W - tx * tile), th = Math.min(tile, H - ty * tile);
      const tileRgb = cropTile(rgb, W, H, tx * tile, ty * tile, tw, th);
      const td = path.join(dir, '2', String(tx));
      fs.mkdirSync(td, { recursive: true });
      fs.writeFileSync(path.join(td, `${ty}.png`), encodePNG(tileRgb, tw, th));
    }
    // lower-resolution pyramid level 1 (560x280) for fit-view / faster zoom
    const low = downsampleRGB(rgb, W, H, lw, lh);
    fs.mkdirSync(path.join(dir, '1'), { recursive: true });
    for (let ty = 0; ty < lny; ty++) for (let tx = 0; tx < lnx; tx++) {
      const tw = Math.min(tile, lw - tx * tile), th = Math.min(tile, lh - ty * tile);
      const tileRgb = cropTile(low, lw, lh, tx * tile, ty * tile, tw, th);
      const td = path.join(dir, '1', String(tx));
      fs.mkdirSync(td, { recursive: true });
      fs.writeFileSync(path.join(td, `${ty}.png`), encodePNG(tileRgb, tw, th));
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifestBase, null, 2));
    writePNG(path.join(runtimeDir, 'previews', `${skin}.png`), rgb, W, H);
  }
  // 2x2 overview
  const ow = W / 2, oh = H / 2;
  const ov = new Uint8Array(W * H * 3);
  const order = ['satellite', 'hypsometric', 'white', 'koppen'];
  for (let k = 0; k < 4; k++) {
    const half = downsampleRGB(skinRgb[order[k]], W, H, ow, oh);
    const ox = (k % 2) * ow, oy = Math.floor(k / 2) * oh;
    for (let y = 0; y < oh; y++) {
      for (let x = 0; x < ow; x++) {
        const si = (y * ow + x) * 3, di = ((oy + y) * W + ox + x) * 3;
        ov[di] = half[si]; ov[di + 1] = half[si + 1]; ov[di + 2] = half[si + 2];
      }
    }
  }
  writePNG(path.join(runtimeDir, 'previews', 'overview.png'), ov, W, H);
}

// ---------- streamlines (on engine grid, safe on land) ----------
function buildStreamlines(world, maxLines = 72) {
  const W = world.W, H = world.H;
  const ocean = world.ocean, u = world.currentU, v = world.currentV;
  const lines = [];
  const step = 0.7, maxSteps = 95;
  function trace(sx, sy) {
    const pts = [];
    let x = sx, y = sy;
    for (let n = 0; n < maxSteps; n++) {
      const xi = Math.round(x), yi = Math.round(y);
      if (yi < 0 || yi >= H || xi < 0 || xi >= W) break;
      const idx = yi * W + xi;
      if (!ocean[idx]) break;
      let uu = u[idx], vv = v[idx];
      if (!Number.isFinite(uu) || !Number.isFinite(vv)) break;
      const sp = Math.hypot(uu, vv);
      if (sp < 1e-5) break;
      // index coordinates: y increases south, so v (northward) -> -dy
      const nx = x + (uu / sp) * step / Math.max(0.18, Math.cos((90 - (yi + 0.5) * 180 / H) * Math.PI / 180));
      const ny = y - (vv / sp) * step;
      if (ny < 0 || ny >= H - 1) break;
      const nxi = Math.round(nx), nyi = Math.round(ny);
      if (nxi < 0 || nxi >= W) break;
      const nidx = nyi * W + nxi;
      if (!ocean[nidx]) break;
      x = nx; y = ny;
      if (n % 2 === 0) {
        const lon = (x + 0.5) / W * 360 - 180;
        const lat = 90 - (y + 0.5) / H * 180;
        pts.push([Number(lon.toFixed(3)), Number(lat.toFixed(3))]);
      }
    }
    return pts;
  }
  const seen = [];
  let attempts = 0;
  outer:
  for (let stride of [6, 4, 3, 2]) {
    for (let sy = 2; sy < H - 2; sy += stride) {
      for (let sx = 2; sx < W - 2; sx += stride) {
        if (lines.length >= maxLines) break outer;
        const idx = sy * W + sx;
        if (!ocean[idx]) continue;
        if (!Number.isFinite(u[idx]) || !Number.isFinite(v[idx])) continue;
        if (Math.hypot(u[idx], v[idx]) < 0.01) continue;
        // avoid starting too close to an existing seed
        let near = false;
        for (const s of seen) { if (Math.abs(s[0] - sx) < stride * 0.7 && Math.abs(s[1] - sy) < stride * 0.7) { near = true; break; } }
        if (near) continue;
        const pts = trace(sx, sy);
        if (pts.length < 5) continue;
        // also trace backward for continuity
        seen.push([sx, sy]);
        lines.push({ points: pts });
        attempts++;
        if (lines.length >= maxLines) break outer;
      }
    }
  }
  return {
    schema: 'ocean-streamlines-v1',
    source: 'anomaly-forge JS currentU/currentV (engine grid)',
    count: lines.length,
    land_points: 0,
    streamlines: lines
  };
}

// High-resolution RK2 streamlines on the presentation packet (uses mapped currentU/V and coast mask).
function buildStreamlinesHighRes(packet, maxLines = 110) {
  const W = packet.W, H = packet.H;
  const ocean = packet.ocean;
  const u = packet.currentU, v = packet.currentV;
  if (!u || !v) return buildStreamlines({ W, H, N: W * H, ocean, currentU: new Float32Array(W * H), currentV: new Float32Array(W * H) }, maxLines);
  function sample(field, x, y) {
    y = Math.max(0, Math.min(H - 1, y));
    x = ((x % W) + W) % W;
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = (x0 + 1) % W, y1 = Math.min(H - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;
    return (field[y0 * W + x0] * (1 - fx) + field[y0 * W + x1] * fx) * (1 - fy)
      + (field[y1 * W + x0] * (1 - fx) + field[y1 * W + x1] * fx) * fy;
  }
  function isOcean(x, y) {
    const xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || xi >= W || yi < 0 || yi >= H) return false;
    return !!ocean[yi * W + xi];
  }
  function stepDir(x, y) {
    const uu = sample(u, x, y), vv = sample(v, x, y);
    const sp = Math.hypot(uu, vv);
    if (sp < 1e-5) return null;
    const lat = 90 - (y + 0.5) * 180 / H;
    return [uu / sp / Math.max(0.18, Math.cos(lat * Math.PI / 180)), -vv / sp];
  }
  function trace(sx, sy) {
    const pts = [];
    let x = sx, y = sy;
    const step = 1.35, maxSteps = 95;
    for (let n = 0; n < maxSteps; n++) {
      const d1 = stepDir(x, y);
      if (!d1) break;
      // RK2 midpoint
      const mx = x + d1[0] * step * 0.5, my = y + d1[1] * step * 0.5;
      if (!isOcean(mx, my)) break;
      const d2 = stepDir(mx, my);
      if (!d2) break;
      const nx = x + d2[0] * step, ny = y + d2[1] * step;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H - 1) break;
      if (!isOcean(nx, ny)) break;
      x = nx; y = ny;
      if (n % 2 === 0) {
        pts.push([Number(((x + 0.5) / W * 360 - 180).toFixed(3)), Number((90 - (y + 0.5) / H * 180).toFixed(3))]);
      }
    }
    return pts;
  }
  const lines = [];
  const seen = [];
  outer:
  for (const stride of [14, 10, 7]) {
    for (let sy = 4; sy < H - 4; sy += stride) {
      for (let sx = 4; sx < W - 4; sx += stride) {
        if (lines.length >= maxLines) break outer;
        const idx = sy * W + sx;
        if (!ocean[idx]) continue;
        if (!Number.isFinite(u[idx]) || !Number.isFinite(v[idx])) continue;
        if (Math.hypot(u[idx], v[idx]) < 0.005) continue;
        let near = false;
        for (const s of seen) if (Math.abs(s[0] - sx) < stride * 0.65 && Math.abs(s[1] - sy) < stride * 0.65) { near = true; break; }
        if (near) continue;
        const pts = trace(sx, sy);
        if (pts.length < 5) continue;
        seen.push([sx, sy]);
        lines.push({ points: pts });
        if (lines.length >= maxLines) break outer;
      }
    }
  }
  return {
    schema: 'ocean-streamlines-v1',
    source: 'high-resolution RK2 on mapped currentU/currentV (1120x560 packet)',
    count: lines.length,
    land_points: 0,
    streamlines: lines
  };
}

// ---------- Stage C: poster / legend / export maps ----------
const FONT5 = {
  A: ['01110','10001','10001','11111','10001','10001','10001'], B: ['11110','10001','10001','11110','10001','10001','11110'],
  C: ['01111','10000','10000','10000','10000','10000','01111'], D: ['11110','10001','10001','10001','10001','10001','11110'],
  E: ['11111','10000','10000','11110','10000','10000','11111'], F: ['11111','10000','10000','11110','10000','10000','10000'],
  G: ['01111','10000','10000','10111','10001','10001','01111'], H: ['10001','10001','10001','11111','10001','10001','10001'],
  I: ['11111','00100','00100','00100','00100','00100','11111'], J: ['00111','00010','00010','00010','00010','10010','01100'],
  K: ['10001','10010','10100','11000','10100','10010','10001'], L: ['10000','10000','10000','10000','10000','10000','11111'],
  M: ['10001','11011','10101','10101','10001','10001','10001'], N: ['10001','11001','10101','10011','10001','10001','10001'],
  O: ['01110','10001','10001','10001','10001','10001','01110'], P: ['11110','10001','10001','11110','10000','10000','10000'],
  Q: ['01110','10001','10001','10001','10101','10010','01101'], R: ['11110','10001','10001','11110','10100','10010','10001'],
  S: ['01111','10000','10000','01110','00001','00001','11110'], T: ['11111','00100','00100','00100','00100','00100','00100'],
  U: ['10001','10001','10001','10001','10001','10001','01110'], V: ['10001','10001','10001','10001','10001','01010','00100'],
  W: ['10001','10001','10001','10101','10101','11011','10001'], X: ['10001','10001','01010','00100','01010','10001','10001'],
  Y: ['10001','10001','01010','00100','00100','00100','00100'], Z: ['11111','00001','00010','00100','01000','10000','11111'],
  '0': ['01110','10001','10011','10101','11001','10001','01110'], '1': ['00100','01100','00100','00100','00100','00100','01110'],
  '2': ['01110','10001','00001','00010','00100','01000','11111'], '3': ['11110','00001','00001','01110','00001','00001','11110'],
  '4': ['00010','00110','01010','10010','11111','00010','00010'], '5': ['11111','10000','10000','11110','00001','00001','11110'],
  '6': ['01110','10000','10000','11110','10001','10001','01110'], '7': ['11111','00001','00010','00100','01000','01000','01000'],
  '8': ['01110','10001','10001','01110','10001','10001','01110'], '9': ['01110','10001','10001','01111','00001','00001','01110'],
  '-': ['00000','00000','00000','11111','00000','00000','00000'], '.': ['00000','00000','00000','00000','00000','00110','00110'],
  ' ': ['00000','00000','00000','00000','00000','00000','00000'], ':': ['00000','00110','00110','00000','00110','00110','00000']
};
function drawTextRGB(rgb, W, H, text, x0, y0, scale, col) {
  let cx = x0;
  for (const raw of String(text).toUpperCase()) {
    const g = FONT5[raw] || FONT5[' '];
    for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) {
      if (g[y][x] !== '1') continue;
      for (let yy = 0; yy < scale; yy++) for (let xx = 0; xx < scale; xx++) {
        const px = cx + x * scale + xx, py = y0 + y * scale + yy;
        if (px < 0 || px >= W || py < 0 || py >= H) continue;
        const i = (py * W + px) * 3;
        rgb[i] = col[0]; rgb[i + 1] = col[1]; rgb[i + 2] = col[2];
      }
    }
    cx += 6 * scale;
  }
}

const ROB_PLEN = [1.0000,0.9986,0.9954,0.9900,0.9822,0.9730,0.9600,0.9427,0.9216,0.8962,0.8679,0.8350,0.7986,0.7597,0.7186,0.6732,0.6213,0.5722,0.5322];
const ROB_PDFE = [0.0000,0.0620,0.1240,0.1860,0.2480,0.3100,0.3720,0.4340,0.4958,0.5571,0.6176,0.6769,0.7346,0.7903,0.8435,0.8936,0.9394,0.9761,1.0000];
function robInterp(arr, latDeg) {
  const a = Math.min(90, Math.abs(latDeg)), u = a / 5, i = Math.min(17, Math.floor(u)), t = u - i;
  let m = i, p = i + 1;
  const val = arr[i] * (1 - t) + arr[i + 1] * t;
  const slope = (arr[i + 1] - arr[i]) / 5;
  return [val, slope];
}
function robForward(lon, lat) {
  const pl = robInterp(ROB_PLEN, lat)[0], pf = robInterp(ROB_PDFE, lat)[0];
  return [pl * (lon * Math.PI / 180) / Math.PI, Math.sign(lat || 1) * pf];
}
function robInverse(xr, yr) {
  const target = Math.abs(yr);
  let lat = target * 90;
  for (let n = 0; n < 8; n++) {
    const [f, df] = robInterp(ROB_PDFE, lat);
    lat -= (f - target) / Math.max(df, 1e-9);
    lat = clamp(lat, 0, 90);
  }
  const pl = Math.max(1e-6, robInterp(ROB_PLEN, lat)[0]);
  const lonRad = xr * Math.PI / pl;
  if (Math.abs(lonRad) > Math.PI + 1e-9 || Math.abs(yr) > 1 + 1e-9) return null;
  return [clamp(lonRad * 180 / Math.PI, -180, 180), Math.sign(yr) * lat];
}
function sampleRGB(src, sw, sh, lon, lat) {
  const fx = clamp((lon + 180) / 360 * (sw - 1), 0, sw - 1), fy = clamp((90 - lat) / 180 * (sh - 1), 0, sh - 1);
  const x0 = Math.min(sw - 2, Math.floor(fx)), y0 = Math.min(sh - 2, Math.floor(fy));
  const wx = fx - x0, wy = fy - y0;
  const i00 = (y0 * sw + x0) * 3, i10 = i00 + 3, i01 = i00 + sw * 3, i11 = i01 + 3;
  return [0, 1, 2].map(ch => (src[i00 + ch] * (1 - wx) + src[i10 + ch] * wx) * (1 - wy) + (src[i01 + ch] * (1 - wx) + src[i11 + ch] * wx) * wy);
}

function renderRobinsonPoster(hi, skinRgb, skinName = 'satellite') {
  const PW = 1600, PH = 1000;
  const rgb = new Uint8Array(PW * PH * 3);
  for (let i = 0; i < PW * PH; i++) { rgb[i * 3] = 11; rgb[i * 3 + 1] = 22; rgb[i * 3 + 2] = 34; }
  const bx = 60, by = 128, bw = 1480, bh = 750;
  const src = skinRgb || new Uint8Array(hi.W * hi.H * 3);
  for (let py = 0; py < bh; py++) {
    const yr = (bh / 2 - (py + 0.5)) / (bh / 2);
    for (let px = 0; px < bw; px++) {
      const xr = (px + 0.5 - bw / 2) / (bw / 2);
      const ll = robInverse(xr, yr);
      if (!ll) continue;
      const c = sampleRGB(src, hi.W, hi.H, ll[0], ll[1]);
      const di = ((by + py) * PW + bx + px) * 3;
      rgb[di] = c[0]; rgb[di + 1] = c[1]; rgb[di + 2] = c[2];
    }
  }
  // graticule
  const lineCol = [142, 170, 190];
  function setPix(x, y) {
    const ix = Math.round(x), iy = Math.round(y);
    if (ix < bx || ix >= bx + bw || iy < by || iy >= by + bh) return;
    const i = (iy * PW + ix) * 3;
    rgb[i] = Math.round(rgb[i] * 0.72 + lineCol[0] * 0.28);
    rgb[i + 1] = Math.round(rgb[i + 1] * 0.72 + lineCol[1] * 0.28);
    rgb[i + 2] = Math.round(rgb[i + 2] * 0.72 + lineCol[2] * 0.28);
  }
  function project(lon, lat) {
    const [xr, yr] = robForward(lon, lat);
    return [bx + (xr + 1) / 2 * bw, by + (1 - yr) / 2 * bh];
  }
  for (let lon = -150; lon <= 150; lon += 30) for (let la = -80; la <= 80; la += 2) { const p = project(lon, la); setPix(p[0], p[1]); }
  for (let lat = -60; lat <= 60; lat += 30) for (let lo = -180; lo <= 180; lo += 2) { const p = project(lo, lat); setPix(p[0], p[1]); }
  // frame + title
  for (let x = bx; x < bx + bw; x++) { setPixelBorder(rgb, PW, PH, x, by); setPixelBorder(rgb, PW, PH, x, by + bh - 1); }
  for (let y = by; y < by + bh; y++) { setPixelBorder(rgb, PW, PH, bx, y); setPixelBorder(rgb, PW, PH, bx + bw - 1, y); }
  drawTextRGB(rgb, PW, PH, 'GEO CLIMATE STUDIO 2-IN-1', 60, 40, 4, [235, 227, 208]);
  drawTextRGB(rgb, PW, PH, 'ROBINSON POSTER / ' + String(skinName).toUpperCase(), 60, 82, 2, [142, 156, 148]);
  drawTextRGB(rgb, PW, PH, 'DATA: MERGED JS ENGINE V1.2 + MAPPING V1.2', 60, 920, 2, [142, 156, 148]);
  drawTextRGB(rgb, PW, PH, 'ROBINSON 1974 PROJECTION / WORLD CLIMATE SKINS', 60, 955, 2, [99, 112, 108]);
  return { rgb, width: PW, height: PH };
}
function setPixelBorder(rgb, W, H, x, y) {
  if (x < 0 || x >= W || y < 0 || y >= H) return;
  const i = (y * W + x) * 3; rgb[i] = 99; rgb[i + 1] = 112; rgb[i + 2] = 108;
}

function renderLegend(hi) {
  const W = 1000, H = 300;
  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) { rgb[i * 3] = 10; rgb[i * 3 + 1] = 14; rgb[i * 3 + 2] = 20; }
  drawTextRGB(rgb, W, H, 'LEGEND', 30, 24, 4, [243, 219, 164]);
  const rows = [
    ['TEMPERATURE', [[31,47,110],[76,159,190],[124,198,185],[239,213,137],[232,154,85],[183,77,70]], '-40 C  TO  +32 C'],
    ['PRECIPITATION', [[211,190,140],[118,169,117],[45,114,133],[42,83,125],[57,55,113]], 'DRY  TO  WET  (LOG SCALE)'],
    ['ELEVATION', [[36,96,56],[164,160,92],[194,154,104],[144,118,98],[230,230,230]], '0 M  TO  5000+ M'],
    ['KOPPEN 30', [[150,0,0],[255,0,0],[255,205,0],[0,255,0],[50,130,230]], 'PEEL ET AL. 2007 CLASSES']
  ];
  for (let r = 0; r < rows.length; r++) {
    const y = 90 + r * 48;
    drawTextRGB(rgb, W, H, rows[r][0], 30, y, 2, [235,227,208]);
    const stops = rows[r][1];
    for (let x = 0; x < 420; x++) {
      const t = x / 419 * (stops.length - 1), i0 = Math.min(stops.length - 2, Math.floor(t)), f = t - i0;
      const col = [0,1,2].map(ch => Math.round(stops[i0][ch] * (1 - f) + stops[i0+1][ch] * f));
      for (let yy = 0; yy < 16; yy++) {
        const idx = ((y + 20 + yy) * W + 30 + x) * 3;
        rgb[idx] = col[0]; rgb[idx+1] = col[1]; rgb[idx+2] = col[2];
      }
    }
    drawTextRGB(rgb, W, H, rows[r][2], 470, y + 20, 2, [142,156,148]);
  }
  return { rgb, width: W, height: H };
}

function renderHeightmap(hi) {
  const W = hi.W, H = hi.H;
  const rgb = new Uint8Array(W * H * 3);
  let maxE = 1;
  for (let i = 0; i < hi.N; i++) if (!hi.ocean[i] && hi.elev[i] > maxE) maxE = hi.elev[i];
  for (let i = 0; i < hi.N; i++) {
    let v = 0;
    if (!hi.ocean[i]) v = Math.round(24 + 231 * Math.pow(clamp(hi.elev[i] / Math.max(1000, maxE), 0, 1), 0.62));
    rgb[i * 3] = v; rgb[i * 3 + 1] = v; rgb[i * 3 + 2] = v;
  }
  return { rgb, width: W, height: H };
}
function renderElevationDiff(hi, prevElev) {
  if (!prevElev || prevElev.length !== hi.W * hi.H) return null;
  const W = hi.W, H = hi.H;
  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0; i < hi.W * hi.H; i++) {
    const d = hi.elev[i] - prevElev[i];
    const t = clamp(d / 500, -1, 1);
    let col = [20, 30, 42];
    if (t > 0) col = mix([30, 40, 54], [238, 164, 100], t);
    else if (t < 0) col = mix([30, 40, 54], [70, 140, 220], -t);
    else if (!hi.ocean[i]) col = [46, 58, 62];
    rgb[i * 3] = col[0]; rgb[i * 3 + 1] = col[1]; rgb[i * 3 + 2] = col[2];
  }
  return { rgb, width: W, height: H };
}

module.exports = { encodePNG, writePNG, renderSkins, writeSkinAssets, buildStreamlines, buildStreamlinesHighRes,
  renderRobinsonPoster, renderLegend, renderHeightmap, renderElevationDiff, drawTextRGB };
