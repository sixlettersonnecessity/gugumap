// -*- coding: utf-8 -*-
// Priority-Flood depression filling + D8 downstream routing for 12-month runoff.
// The depression filling follows the standard priority-flood algorithm; D8 then
// chooses the steepest lower-filled neighbour. No external libraries.
'use strict';
function buildDrainage(elev, ocean, W, H, lakeMask = null) {
  const N = W * H, filled = Float32Array.from(elev), visited = new Uint8Array(N), parent = new Int32Array(N).fill(-1);
  const heapI = new Int32Array(N), heapK = new Float64Array(N); let hn = 0;
  const push = (i, k) => { let p = hn++; heapI[p] = i; heapK[p] = k; while (p > 0) { const q = (p - 1) >> 1; if (heapK[q] <= heapK[p]) break; const ti = heapI[q], tk = heapK[q]; heapI[q] = heapI[p]; heapK[q] = heapK[p]; heapI[p] = ti; heapK[p] = tk; p = q; } };
  const pop = () => { const i = heapI[0], k = heapK[0]; hn--; heapI[0] = heapI[hn]; heapK[0] = heapK[hn]; let p = 0; for (;;) { let c = 2 * p + 1; if (c >= hn) break; if (c + 1 < hn && heapK[c + 1] < heapK[c]) c++; if (heapK[p] <= heapK[c]) break; const ti = heapI[p], tk = heapK[p]; heapI[p] = heapI[c]; heapK[p] = heapK[c]; heapI[c] = ti; heapK[c] = tk; p = c; } return i; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; if (ocean[i] || y === 0 || y === H - 1 || x === 0 || x === W - 1) { visited[i] = 1; filled[i] = elev[i]; push(i, elev[i]); } }
  while (hn > 0) {
    const i = pop(), x = i % W, y = (i / W) | 0, fi = filled[i];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue; const yy = y + dy; if (yy < 0 || yy >= H) continue;
      const xx = (x + dx + W) % W, j = yy * W + xx; if (visited[j]) continue;
      visited[j] = 1; parent[j] = i; filled[j] = Math.max(elev[j], fi); push(j, filled[j]);
    }
  }
  // D8 steepest descent on filled surface; fall back to the priority-flood parent.
  const dir = new Int32Array(N).fill(-1);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; if (ocean[i]) continue;
    let best = -1, bh = filled[i]; // strict descent avoids equal-elevation D8 cycles
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue; const yy = y + dy; if (yy < 0 || yy >= H) continue;
      const j = yy * W + ((x + dx + W) % W);
      if (filled[j] < bh) { bh = filled[j]; best = j; }
    }
    dir[i] = best >= 0 ? best : (parent[i] >= 0 ? parent[i] : -1);
  }
  const land = []; for (let i = 0; i < N; i++) if (!ocean[i]) land.push(i);
  // Topological upstream->downstream order. Sorting by elevation is not
  // sufficient on filled flats (equal elevations can put a receiver before
  // its source, losing accumulated flow).
  const indeg = new Int32Array(N);
  for (let i = 0; i < N; i++) if (!ocean[i]) { const j = dir[i]; if (j >= 0 && !ocean[j]) indeg[j]++; }
  const q = new Int32Array(N); let qh = 0, qt = 0;
  for (let i = 0; i < N; i++) if (!ocean[i] && indeg[i] === 0) q[qt++] = i;
  const topo = new Int32Array(N); let tn = 0;
  while (qh < qt) { const i = q[qh++]; topo[tn++] = i; const j = dir[i]; if (j >= 0 && !ocean[j] && --indeg[j] === 0) q[qt++] = j; }
  if (tn < land.length) for (let i = 0; i < N; i++) if (!ocean[i] && indeg[i] > 0) topo[tn++] = i;
  const lake = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!ocean[i] && (filled[i] - elev[i] > 1 || (lakeMask && lakeMask[i]))) lake[i] = 1;
  }
  return { filled, dir, order: topo.slice(0, tn), lake, ocean };
}
function routeRunoff(water, drainage) {
  const flow = Float32Array.from(water);
  for (let k = 0; k < drainage.order.length; k++) { const i = drainage.order[k], j = drainage.dir[i]; if (j >= 0) flow[j] += flow[i]; }
  return flow;
}
function routeWithLakes(water, drainage, lakeStorage) {
  const flow = Float32Array.from(water), oceanInput = new Float32Array(flow.length);
  const lakeInflow = new Float32Array(flow.length), lakeOutflow = new Float32Array(flow.length);
  for (let k = 0; k < drainage.order.length; k++) {
    const i = drainage.order[k];
    if (drainage.lake[i]) {
      lakeInflow[i] = flow[i];
      lakeStorage[i] += flow[i];
      // simple lake bucket: 30% outflow per routing step (month), reserve for evaporation/spill
      const out = 0.30 * lakeStorage[i];
      lakeStorage[i] -= out; flow[i] = out; lakeOutflow[i] = out;
    }
    const j = drainage.dir[i];
    if (j >= 0) flow[j] += flow[i]; else oceanInput[i] += flow[i]; // terminal land boundary sink
  }
  // downstream ocean input: sum land outflow whose D8 target is ocean
  for (let i = 0; i < flow.length; i++) if (!drainage.ocean[i] && drainage.dir[i] >= 0 && drainage.ocean[drainage.dir[i]]) oceanInput[drainage.dir[i]] += flow[i];
  return { flow, oceanInput, lakeInflow, lakeOutflow };
}
module.exports = { buildDrainage, routeRunoff, routeWithLakes };
