/*
 * 异境气候炉 — 轻量世界气候模型
 * ---------------------------------------------------------------------------
 * 这是一个"讲得通就行"的奇想世界沙盘，不是 GCM。
 * 它把地球气候里最容易被读懂的那几件事串起来：
 *   板块碰撞造山 → 海陆与高程 → 纬度日照 → 大气环流带 → 风生洋流
 *   → 洋流搬运冷热 → 水汽沿风平流 → 地形抬升致雨／雨影 → 季节与季风 → 群系
 *
 * 全部计算在浏览器内完成，无外部依赖。网格固定为 280 × 140（2:1 等距圆柱）。
 * 结果不追求量值精确，只追求"改动前提 → 结果按直觉变化"的可玩性。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.AnomalyModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // 默认 280×140；高分辨率模式（560×280）在每次生成开始时动态切换。
  // 所有地形/气候函数都读取这里的当前网格宽高，生成结束后 world 自带 W/H。
  let W = 280;
  let H = 140;
  let N = W * H;
  const DEG = Math.PI / 180;
  const EARTH_RADIUS_M = 6371000;
  // Intentional zero in this two-season driver: monthly_core.js applies the
  // thermal wind at its own calibrated gain (thermalWindGainMonthly=24).
  // Enabling it here as well would double-count the same temperature gradient.
  const THERMAL_WIND_GAIN = 0.0;

  const DEFAULTS = Object.freeze({
    insolation: 1.0, // 相对地球的日照
    tilt: 23.4, // 轴倾角（°）
    spin: 1.0, // 自转速度倍率（始终为正，方向用 retrograde 表示）
    retrograde: false,
    gravity: 1.0, // g
    pressure: 1.0, // 地表气压（atm）
    greenhouse: 0.68, // 温室光学厚度 τ：1 + τ 的有效辐射
    ocean: 0.68, // 希望达到的海洋面积占比
    plate: 0.85, // 板块活跃度（只影响造山带/裂谷的夸张程度）
    monsoon: 1.0, // 季风强度倍率
    current: 1.0, // 洋流强度与热输送倍率
    tidalLock: false
  });

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smoothstep = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };

  // ---------------------------------------------------------------- random
  function hashSeed(seed) {
    let h = 2166136261 >>> 0;
    const s = String(seed);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // -------------------------------------------------------------- Perlin 3D
  function Perlin(rng) {
    const perm = new Uint8Array(256);
    for (let i = 0; i < 256; i++) perm[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = perm[i];
      perm[i] = perm[j];
      perm[j] = t;
    }
    this.p = new Uint8Array(512);
    for (let i = 0; i < 512; i++) this.p[i] = perm[i & 255];
  }

  Perlin.prototype.noise = function (x, y, z) {
    const p = this.p;
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(z);
    const X = fx & 255;
    const Y = fy & 255;
    const Z = fz & 255;
    x -= fx;
    y -= fy;
    z -= fz;
    const u = x * x * x * (x * (x * 6 - 15) + 10);
    const v = y * y * y * (y * (y * 6 - 15) + 10);
    const w = z * z * z * (z * (z * 6 - 15) + 10);
    const A = p[X] + Y;
    const AA = p[A] + Z;
    const AB = p[A + 1] + Z;
    const B = p[X + 1] + Y;
    const BA = p[B] + Z;
    const BB = p[B + 1] + Z;

    function grad(h, gx, gy, gz) {
      h &= 15;
      const a = h < 8 ? gx : gy;
      const b = h < 4 ? gy : h === 12 || h === 14 ? gx : gz;
      return ((h & 1) === 0 ? a : -a) + ((h & 2) === 0 ? b : -b);
    }
    const n000 = grad(p[AA], x, y, z);
    const n100 = grad(p[BA], x - 1, y, z);
    const n010 = grad(p[AB], x, y - 1, z);
    const n110 = grad(p[BB], x - 1, y - 1, z);
    const n001 = grad(p[AA + 1], x, y, z - 1);
    const n101 = grad(p[BA + 1], x - 1, y, z - 1);
    const n011 = grad(p[AB + 1], x, y - 1, z - 1);
    const n111 = grad(p[BB + 1], x - 1, y - 1, z - 1);

    const nx00 = lerp(n000, n100, u);
    const nx10 = lerp(n010, n110, u);
    const nx01 = lerp(n001, n101, u);
    const nx11 = lerp(n011, n111, u);
    const nxy0 = lerp(nx00, nx10, v);
    const nxy1 = lerp(nx01, nx11, v);
    return lerp(nxy0, nxy1, w);
  };

  function fbm(noise, x, y, z, octaves, lacunarity, gain) {
    let sum = 0;
    let amp = 1;
    let norm = 0;
    let f = 1;
    for (let o = 0; o < octaves; o++) {
      sum += amp * noise.noise(x * f, y * f, z * f);
      norm += amp;
      amp *= gain;
      f *= lacunarity;
    }
    return sum / norm;
  }

  // ------------------------------------------------------------- helpers
  function cellGeometry() {
    const latRad = new Float32Array(H);
    const latDeg = new Float32Array(H);
    const cosLat = new Float32Array(H);
    const rowWeight = new Float32Array(H);
    let sumW = 0;
    for (let y = 0; y < H; y++) {
      latDeg[y] = 90 - ((y + 0.5) * 180) / H;
      latRad[y] = latDeg[y] * DEG;
      cosLat[y] = Math.max(0.06, Math.cos(latRad[y]));
      rowWeight[y] = cosLat[y];
      sumW += cosLat[y];
    }
    // per-cell area weight: sum over the whole grid = 1
    for (let y = 0; y < H; y++) rowWeight[y] = cosLat[y] / (sumW * W);
    return { latRad, latDeg, cosLat, rowWeight };
  }

  let GEO = cellGeometry();

  function configureGrid(width, height) {
    const w = Number(width), h = Number(height);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 2 || h < 1) {
      throw new Error("grid must be positive integer width x height");
    }
    W = w;
    H = h;
    N = W * H;
    GEO = cellGeometry();
  }

  function sphericalXYZ(i) {
    const y = Math.floor(i / W);
    const x = i - y * W;
    const lat = GEO.latRad[y];
    const lon = (-180 + ((x + 0.5) * 360) / W) * DEG;
    const cl = Math.cos(lat);
    return [cl * Math.cos(lon), Math.sin(lat), cl * Math.sin(lon)];
  }

  function bilinear(field, x, y) {
    let x0 = Math.floor(x);
    const fx = x - x0;
    x0 = ((x0 % W) + W) % W;
    const x1 = (x0 + 1) % W;
    let y0 = Math.floor(y);
    if (y0 < 0) y0 = 0;
    if (y0 > H - 1) y0 = H - 1;
    const fy = y - Math.floor(y);
    let y1 = y0 + 1;
    if (y1 > H - 1) y1 = H - 1;

    const a = field[y0 * W + x0] * (1 - fx) + field[y0 * W + x1] * fx;
    const b = field[y1 * W + x0] * (1 - fx) + field[y1 * W + x1] * fx;
    return a * (1 - fy) + b * fy;
  }

  function diffuse(field, passes, retain) {
    let a = Float32Array.from(field);
    let b = new Float32Array(N);
    for (let pass = 0; pass < passes; pass++) {
      for (let y = 0; y < H; y++) {
        const ym = y === 0 ? 0 : y - 1;
        const yp = y === H - 1 ? H - 1 : y + 1;
        for (let x = 0; x < W; x++) {
          const xm = x === 0 ? W - 1 : x - 1;
          const xp = x === W - 1 ? 0 : x + 1;
          const i = y * W + x;
          const avg = (a[y * W + xm] + a[y * W + xp] + a[ym * W + x] + a[yp * W + x]) * 0.25;
          b[i] = retain * a[i] + (1 - retain) * avg;
        }
      }
      const t = a;
      a = b;
      b = t;
    }
    return a;
  }

  function weightedMean(field) {
    let s = 0;
    for (let y = 0; y < H; y++) {
      let row = 0;
      for (let x = 0; x < W; x++) row += field[y * W + x];
      s += row * GEO.rowWeight[y];
    }
    return s;
  }

  function percentileOf(values, q) {
    if (!values.length) return 0;
    values.sort((a, b) => a - b);
    return values[Math.min(values.length - 1, Math.max(0, Math.floor(q * (values.length - 1))))];
  }

  // ------------------------------------------------------------- terrain
  function buildTerrain(params, rng) {
    const noise = new Perlin(rng);
    const elev = new Float32Array(N);
    const ocean = new Uint8Array(N);
    const raw = new Float32Array(N);
    const convField = new Float32Array(N);
    const plateField = new Uint8Array(N);

    // 球面斐波那契播撒板块种子，再稍微抖动
    const nPlates = 8 + Math.floor(rng() * 5);
    const plates = [];
    const ga = Math.PI * (3 - Math.sqrt(5));
    for (let k = 0; k < nPlates; k++) {
      const yy = 1 - ((k + 0.5) / nPlates) * 2;
      const rr = Math.sqrt(Math.max(0, 1 - yy * yy));
      const th = ga * k + rng() * 0.6;
      let p = [rr * Math.cos(th), yy, rr * Math.sin(th)];
      // 轻微扰动
      p = normalize3([p[0] + (rng() - 0.5) * 0.2, p[1] + (rng() - 0.5) * 0.2, p[2] + (rng() - 0.5) * 0.2]);
      const axis = normalize3([rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1]);
      plates.push({
        p,
        axis,
        speed: 0.55 + rng() * 0.9,
        craton: rng() < 0.5 ? 1 : -1
      });
    }

    for (let i = 0; i < N; i++) {
      const [px, py, pz] = sphericalXYZ(i);
      let best = -2;
      let second = -2;
      let bi = 0;
      let bj = 0;
      for (let k = 0; k < nPlates; k++) {
        const q = plates[k].p;
        const dot = px * q[0] + py * q[1] + pz * q[2];
        if (dot > best) {
          second = best;
          bj = bi;
          best = dot;
          bi = k;
        } else if (dot > second) {
          second = dot;
          bj = k;
        }
      }
      plateField[i] = bi;
      const d1 = Math.sqrt(Math.max(0, 2 - 2 * best));
      const d2 = Math.sqrt(Math.max(0, 2 - 2 * second));
      const boundary = Math.exp(-Math.pow((d2 - d1) / 0.12, 2));
      const nearEdge = smoothstep(0.012, 0.16, d2 - d1);

      // 两个板块在边界处的相对运动：用绕轴旋转的速度场叉积近似
      const A = plates[bi];
      const B = plates[bj];
      const vAx = A.axis[1] * pz - A.axis[2] * py;
      const vAy = A.axis[2] * px - A.axis[0] * pz;
      const vAz = A.axis[0] * py - A.axis[1] * px;
      const vBx = B.axis[1] * pz - B.axis[2] * py;
      const vBy = B.axis[2] * px - B.axis[0] * pz;
      const vBz = B.axis[0] * py - B.axis[1] * px;
      const dvx = vAx * A.speed - vBx * B.speed;
      const dvy = vAy * A.speed - vBy * B.speed;
      const dvz = vAz * A.speed - vBz * B.speed;
      // 指向另一个板块种子方向的切向量
      const other = plates[bj].p;
      let gx = other[0] - px;
      let gy = other[1] - py;
      let gz = other[2] - pz;
      const gd = gx * px + gy * py + gz * pz;
      gx -= gd * px;
      gy -= gd * py;
      gz -= gd * pz;
      const gl = Math.hypot(gx, gy, gz) || 1;
      gx /= gl;
      gy /= gl;
      gz /= gl;
      const conv = clamp((dvx * gx + dvy * gy + dvz * gz) * 1.9, -1, 1);
      convField[i] = conv;

      // 大陆盾地噪声：低频 fBm + 一块次大陆尺度的扰动
      const freq = 1.35;
      let base = fbm(noise, px * freq + 11.3, py * freq - 4.7, pz * freq + 2.1, 5, 2.03, 0.52);
      const mid = fbm(noise, px * 2.8 - 3.1, py * 2.8 + 7.7, pz * 2.8 - 9.2, 4, 2.0, 0.5);
      base = base * 1.18 + mid * 0.28 + A.craton * 0.055;

      let ridge = 1 - Math.abs(noise.noise(px * 4.3 + 50, py * 4.3 - 20, pz * 4.3 + 8));
      ridge = ridge * ridge;

      let h = base;
      const activity = params.plate;
      if (conv > 0.04) {
        // 会聚：大陆碰撞成山，洋—陆会聚成沿岸山／岛弧
        const cont = clamp(0.35 + 0.65 * smoothstep(-0.15, 0.3, base), 0, 1);
        h += boundary * conv * activity * (0.21 + 0.2 * cont) * nearEdge * (0.55 + 0.75 * ridge);
      } else if (conv < -0.04) {
        // 离散：洋中脊微隆，大陆裂谷下陷
        h += boundary * conv * activity * (0.085 + 0.035 * ridge);
      }
      h += boundary * 0.02 * ridge * activity;
      h += 0.018 * noise.noise(px * 9.1, py * 9.1, pz * 9.1);
      raw[i] = h;
    }

    // 按面积权重确定海平面，使海洋占比贴近参数
    const order = Array.from({ length: N }, (_, i) => i);
    order.sort((a, b) => raw[a] - raw[b]);
    let acc = 0;
    let threshold = raw[order[N - 1]];
    for (let k = 0; k < N; k++) {
      const i = order[k];
      acc += GEO.rowWeight[Math.floor(i / W)];
      if (acc >= params.ocean) {
        threshold = raw[i];
        break;
      }
    }
    if (params.ocean <= 0.001) threshold = Math.min(...raw) - 1;

    let minRaw = Infinity;
    let maxRaw = -Infinity;
    for (let i = 0; i < N; i++) {
      if (raw[i] < minRaw) minRaw = raw[i];
      if (raw[i] > maxRaw) maxRaw = raw[i];
    }

    for (let i = 0; i < N; i++) {
      if (raw[i] < threshold) {
        ocean[i] = 1;
        const t = clamp((threshold - raw[i]) / Math.max(1e-5, threshold - minRaw), 0, 1);
        elev[i] = -(30 + 4700 * Math.pow(t, 1.1));
      } else {
        ocean[i] = 0;
        const t = clamp((raw[i] - threshold) / Math.max(1e-5, maxRaw - threshold), 0, 1);
        elev[i] = 15 + 5400 * Math.pow(t, 1.12);
      }
    }

    return { elev, ocean, raw, convField, plateField, noise };
  }

  function normalize3(v) {
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  }

  // ------------------------------------------------------------- winds
  function beltWind(params, shift = 0, seasonSign = 0, landField = null) {
    // 行星风带：数目随自转加快而增多；逆行则全体反向。
    const spinAbs = Math.max(0.05, params.spin);
    const nBands = clamp(2.65 * Math.sqrt(spinAbs), 1, 6);
    const sign = params.retrograde ? -1 : 1;
    const u0 = 5.05 * Math.pow(spinAbs, 0.42);
    const u = new Float32Array(N);
    for (let y = 0; y < H; y++) {
      // shift 是整条风带图案的季节平移量（度，北为正）
      const absLat = Math.abs(GEO.latDeg[y] - shift);
      const val = -sign * u0 * Math.sin((2 * nBands * absLat * Math.PI) / 180);
      const hemi = GEO.latDeg[y] >= 0 ? 1 : -1;
      const winter = seasonSign && hemi * seasonSign < 0;
      const lowLat = winter ? Math.exp(-Math.pow(GEO.latDeg[y] / 35, 4)) : 0;
      const winterRelax = 0.95;
      for (let x = 0; x < W; x++) u[y * W + x] = val;
      if (winter) {
        for (let x = 0; x < W; x++) {
          const mask = landField ? landField[y * W + x] : 1;
          u[y * W + x] *= 1 - winterRelax * lowLat * mask;
        }
      }
    }
    return { u, nBands, u0 };
  }

  function itczLatitudeByLon(tempFieldC, seasonSign, params, ocean) {
    // 逐经度热赤道：把软最大值放在季节温度场的热带/副热带峰值上，
    // 陆地暖区把辐合带拉向夏半球（参考 `itczOf` 的软加权思路）。
    const base = seasonSign * (3 + 6.5 * clamp(params.tilt / 23.4, 0, 2.2));
    const out = new Float32Array(W);
    const cosl = new Float32Array(H);
    for (let y = 0; y < H; y++) cosl[y] = Math.max(0.05, Math.cos(GEO.latRad[y]));
    for (let x = 0; x < W; x++) {
      let tmax = -Infinity;
      for (let y = 0; y < H; y++) {
        if (Math.abs(GEO.latDeg[y]) > 34) continue;
        const t = tempFieldC[y * W + x];
        if (t > tmax) tmax = t;
      }
      if (!Number.isFinite(tmax)) { out[x] = base; continue; }
      let sw = 0, sl = 0, lw = 0;
      for (let y = 0; y < H; y++) {
        const la = GEO.latDeg[y];
        if (Math.abs(la) > 34) continue;
        const i = y * W + x;
        const w = Math.exp((tempFieldC[i] - tmax) / 2.5) * cosl[y];
        sw += w;
        sl += w * la;
        lw += w * (ocean[i] ? 0 : 1);
      }
      const lt = sw > 0 ? sl / sw : base;
      const landFrac = sw > 0 ? lw / sw : 0;
      const lim = Math.min(32, 6 + Math.abs(base) * 1.4);
      out[x] = Math.max(-lim, Math.min(lim, base + (0.3 + 0.7 * landFrac) * (lt - base)));
    }
    // 沿经度平滑，避免热赤道出现锯齿
    const R = Math.max(2, Math.round(W / 90));
    for (let pass = 0; pass < 2; pass++) {
      const b = new Float32Array(W);
      for (let x = 0; x < W; x++) {
        let s = 0;
        for (let k = -R; k <= R; k++) s += out[(x + k + W * 2) % W];
        b[x] = s / (2 * R + 1);
      }
      out.set(b);
    }
    return out;
  }

  function itczWind(tempFieldC, seasonSign, params, ocean, uOut, vOut) {
    // 热赤道随太阳直射带向夏半球移动，并随热低压在经度上弯曲；
    // 低纬流向热赤道，形成辐合。
    const itczLats = itczLatitudeByLon(tempFieldC, seasonSign, params, ocean);
    const width = 12.5 + 4.5 * clamp(params.tilt / 23.4, 0, 2.2);
    for (let y = 0; y < H; y++) {
      const lat = GEO.latDeg[y];
      for (let x = 0; x < W; x++) {
        const d = lat - itczLats[x];
        const taper = Number.isFinite(params.itczTaper) ? params.itczTaper : 2.4;
        const ferrel = Number.isFinite(params.ferrelAmp) ? params.ferrelAmp : 0.0;
        const env = Math.exp(-Math.pow(d / (width * taper), 2));
        const v = -2.6 * Math.tanh(d / width) * env
          + ferrel * Math.sign(lat) * Math.exp(-Math.pow((Math.abs(lat) - 48) / 16, 2));
        const i = y * W + x;
        vOut[i] += v;
      }
    }
  }

  function landTroughWeight(elev, ocean) {
    // 低地大陆权重：夏季陆地热低压主要来自低海拔大陆内部；
    // 1 km 以下为 1，1.5 km 以上为 0（高原另走"高原热源"项）。
    let w = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (ocean[i]) continue;
      const h = elev[i];
      w[i] = h <= 1000 ? 1 : h >= 1500 ? 0 : (1500 - h) / 500;
    }
    w = diffuse(w, 4, 0.5);
    for (let i = 0; i < N; i++) w[i] = Math.min(1, w[i] / 0.55);
    return w;
  }

  function bucketWetness(precipField, ocean) {
    // 一层桶式土壤水分的季节记忆代理：0（干）..1（湿）。
    // 用上一季（本模型的两个快照里取另一季）的降水作为土壤水库充填。
    const w = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (ocean[i]) continue;
      const p = Math.max(0, precipField[i]);
      w[i] = clamp(p / (p + 600), 0, 1);
    }
    return w;
  }

  function regionalLandField(ocean) {
    // 约 650 km 宽的大陆尺度陆面掩码（跨海扩散），给越赤道季风气流用。
    const src = new Float32Array(N);
    for (let i = 0; i < N; i++) src[i] = ocean[i] ? 0 : 1;
    const r = Math.max(2, Math.round(650 / ((2 * Math.PI * 6371) / W)));
    const tmp = new Float32Array(N);
    for (let p = 0; p < 2; p++) {
      for (let y = 0; y < H; y++) {
        const o = y * W;
        let acc = 0;
        for (let k = -r; k <= r; k++) acc += src[o + ((k + W * 2) % W)];
        for (let x = 0; x < W; x++) {
          tmp[o + x] = acc / (2 * r + 1);
          acc += src[o + ((x + r + 1 + W) % W)] - src[o + ((x - r + W * 2) % W)];
        }
      }
      for (let x = 0; x < W; x++) {
        let acc = 0;
        for (let k = -r; k <= r; k++) acc += tmp[Math.max(0, Math.min(H - 1, k)) * W + x];
        for (let y = 0; y < H; y++) {
          src[y * W + x] = acc / (2 * r + 1);
          acc += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x];
        }
      }
    }
    return src;
  }

  function crossEquatorialWind(params, ocean, regionalLand, seasonSign, uOut, vOut) {
    // 夏季半球越赤道低层气流：由夏季大陆热低压和热带带激发，
    // 在北半球向右/南半球向左偏转，把跨赤道流变成季风西风。
    // 借鉴「星球推演」的 crossFlow 思路，并限制在局地夏季（避免冬季反向劣化）。
    const mon = clamp(params.monsoon, 0, 3);
    if (mon <= 0.001) return;
    const tiltScale = clamp(params.tilt / 23.4, 0, 1.5);
    if (tiltScale <= 0.001) return;
    const retro = params.retrograde ? -1 : 1;
    const K = 5.0 * mon * tiltScale;
    for (let y = 0; y < H; y++) {
      const la = GEO.latDeg[y];
      const hemi = Math.tanh(la / 9);
      if (seasonSign * hemi <= 0) continue;
      const tropicalBelt = Math.exp(-Math.pow((Math.abs(la) - 18) / 16, 2));
      const summerContrast = seasonSign * hemi * tiltScale;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const sinla = Math.abs(Math.sin(GEO.latRad[y]));
        const latGate = sinla / (sinla + 0.08);
        const cf = K * summerContrast * tropicalBelt * regionalLand[i] * latGate;
        uOut[i] += retro * 0.90 * cf;
        vOut[i] += hemi * 0.50 * cf;
      }
    }
  }

  function qsatHpa(tempK, p_hpa) {
    const tc = tempK - 273.15;
    const es = 6.112 * Math.exp((17.67 * tc) / Math.max(1, tc + 243.5));
    return clamp(0.622 * es / Math.max(50, p_hpa - es), 0, 0.04);
  }

  // 3 层气柱（边界层 / 对流层中层 / 高层）+ 简化 Betts–Miller：
  // 降水强的地方柱内更接近湿绝热参考廓线，给出潜热/厚度加热场（K）。
  // 参考 Frierson (2007) 的 qref 松弛思想；这里只有 3 个诊断层，不做完整原始方程。
  function columnBettsMiller(tempK, precipField, ocean, params, seasonSign) {
    const levels = [
      { name: "PBL", zKm: 0.75, p: 925, w: 0.10, rhEnv: 0.78, rhRef: 0.88 },
      { name: "mid", zKm: 3.50, p: 650, w: 0.33, rhEnv: 0.58, rhRef: 0.72 },
      { name: "upper", zKm: 8.50, p: 350, w: 0.57, rhEnv: 0.38, rhRef: 0.52 }
    ];
    const lapse = 6.5 * Math.pow(Math.max(0.2, params.gravity), 0.85) * Math.pow(Math.max(0.2, params.pressure), 0.1);
    const moistLapse = lapse * 0.72;
    const out = {
      levels,
      heating: new Float32Array(N),
      convFrac: new Float32Array(N),
      tLayer: [new Float32Array(N), new Float32Array(N), new Float32Array(N)],
      qLayer: [new Float32Array(N), new Float32Array(N), new Float32Array(N)]
    };
    for (let i = 0; i < N; i++) {
      const ts = tempK[i];
      const p = Math.max(0, precipField[i]);
      // Single-track convective closure: precipitation is one field (hybrid fast+Betts–Miller moisture);
      // the saturation scale is calibrated so that monsoon pressure feedback stays balanced.
      const convFrac = clamp(p / (p + 800), 0, 1);
      const alpha = 0.42 * convFrac;
      let heat = 0;
      for (let k = 0; k < 3; k++) {
        const lv = levels[k];
        const tEnv = ts - lapse * lv.zKm;
        const tRef = ts - moistLapse * lv.zKm;
        const qEnv = lv.rhEnv * qsatHpa(tEnv, lv.p);
        const qRef = lv.rhRef * qsatHpa(tRef, lv.p);
        const tNew = tEnv + alpha * (tRef - tEnv);
        const qNew = qEnv + alpha * (qRef - qEnv);
        out.tLayer[k][i] = tNew;
        out.qLayer[k][i] = qNew;
        heat += lv.w * alpha * (tRef - tEnv);
      }
      out.heating[i] = Math.max(0, heat);
      out.convFrac[i] = convFrac;
    }
    return out;
  }

  function solvePressureWind(p, params, ocean, uOut, vOut) {
    // 线性 Rayleigh 摩擦 + Coriolis 气压风求解器；用于总气压场或诊断分量。
    const OMEGA_E = 7.2921e-5;
    const omega = OMEGA_E * Math.max(0.05, params.spin) * (params.retrograde ? -1 : 1);
    const rho = 1.2 * clamp(params.pressure, 0.2, 3);
    const pSm = diffuse(p, 1, 0.5);
    const dLon = (2 * Math.PI) / W;
    const dLat = Math.PI / H;
    const tanOcean = Math.tan(16 * DEG);
    const tanLand = Math.tan(35 * DEG);
    for (let y = 0; y < H; y++) {
      const dx = EARTH_RADIUS_M * Math.max(0.2, Math.cos(GEO.latRad[y])) * dLon;
      const dy = EARTH_RADIUS_M * dLat;
      const f = 2 * omega * Math.sin(GEO.latRad[y]);
      const yn = y === 0 ? 0 : y - 1;
      const ys = y === H - 1 ? H - 1 : y + 1;
      for (let x = 0; x < W; x++) {
        const xm = x === 0 ? W - 1 : x - 1;
        const xp = x === W - 1 ? 0 : x + 1;
        const i = y * W + x;
        // hPa → Pa；向北的梯度用北侧减南侧
        const dpdx = ((pSm[y * W + xp] - pSm[y * W + xm]) / (2 * dx)) * 100;
        const dpdn = ((pSm[yn * W + x] - pSm[ys * W + x]) / (2 * dy)) * 100;
        const gx = -dpdx / rho;
        const gy = -dpdn / rho;
        const r = Math.max(3e-5, Math.abs(f) * (ocean[i] ? tanOcean : tanLand));
        const det = r * r + f * f;
        uOut[i] += (r * gx + f * gy) / det;
        vOut[i] += (-f * gx + r * gy) / det;
      }
    }
  }

  // 单层板式海洋混合层：每月向“无惯性海洋平衡温度”松弛，产生季节滞后与阻尼。
  // 混合层热容 C=ρw·cpw·hm；交换系数含辐射阻尼 + 风致感热/潜热项。
  function slabOcean(params, ocean, elev, tempPack, beltJul, beltJan) {
    const rhoW = 1025, cpW = 3990;
    // Generic symmetric mixed-layer depth: configurable equator-to-pole profile (no Earth-fitted hemispheres).
    const hMixField = new Float32Array(N);
    const hmEq = Number.isFinite(params.mixedLayerEqM) ? params.mixedLayerEqM : 35;
    const hmPole = Number.isFinite(params.mixedLayerPoleM) ? params.mixedLayerPoleM : 60;
    for (let y = 0; y < H; y++) {
      const lat = GEO.latDeg[y];
      const s = Math.sin(lat * Math.PI / 180);
      const hh = hmEq + (hmPole - hmEq) * s * s;
      for (let x = 0; x < W; x++) if (ocean[y * W + x]) hMixField[y * W + x] = hh;
    }
    const dt = (365.25 / 12) * 86400; // s，月步长
    const rhoA = 1.2, cpA = 1005, Lv = 2.5e6;
    const C_H = 1.2e-3, C_E = 1.2e-3;
    const lambdaRad = 8.0;           // W/m^2/K，长波/辐射阻尼
    const slabMix = 0.0;             // 每月横向热量混合比例
    const warmPoolK = Number.isFinite(params.warmPoolK) ? params.warmPoolK : 1.2;
    const shelfWarmK = Number.isFinite(params.shelfWarmK) ? params.shelfWarmK : 6.0;
    const spinupYears = 3;
    const T = new Float32Array(N);
    const Tstep = new Float32Array(N);
    // 风生热输运：由低纬信风与海盆东西向几何得到暖池西侧＋冷舌东侧
    const zWest = new Float32Array(N), zEast = new Float32Array(N);
    for (let y = 0; y < H; y++) {
      const o = y * W;
      let last = -1e9;
      for (let rep = 0; rep < 2; rep++) {
        for (let x = 0; x < W; x++) {
          const i = o + x;
          if (!ocean[i]) last = x + rep * W;
          else if (rep === 1) zWest[i] = Math.min(999, x + W - last);
          else zWest[i] = Math.min(999, x - last);
        }
      }
      last = 1e9;
      for (let rep = 0; rep < 2; rep++) {
        for (let x = W - 1; x >= 0; x--) {
          const i = o + x;
          if (!ocean[i]) last = x - rep * W;
          else if (rep === 1) zEast[i] = Math.min(999, last + W - x);
          else zEast[i] = Math.min(999, last - x);
        }
      }
    }
    const poolIdx = new Float32Array(N);
    let poolMean = 0, poolWeight = 0;
    for (let y = 0; y < H; y++) {
      const latW = Math.max(0.05, Math.cos(GEO.latRad[y]));
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (!ocean[i]) continue;
        const v = zEast[i] / Math.max(1, zEast[i] + zWest[i]);
        poolIdx[i] = v;
        poolMean += v * latW;
        poolWeight += latW;
      }
    }
    poolMean = poolWeight > 0 ? poolMean / poolWeight : 0.5;
    for (let i = 0; i < N; i++) if (ocean[i]) T[i] = tempPack.Tannual[i];
    const sstMonthlyC = Array.from({ length: 12 }, () => {
      const a = new Float32Array(N);
      a.fill(NaN);
      return a;
    });
    for (let step = 0; step < (spinupYears + 1) * 12; step++) {
      const m = step % 12;
      const phase = Math.cos((2 * Math.PI * (m - 6)) / 12); // 1 月 = -1，7 月 = +1
      for (let i = 0; i < N; i++) {
        if (!ocean[i]) continue;
        const Tann = tempPack.Tannual[i];
        const amp = (tempPack.tempJul[i] - tempPack.tempJan[i]) * 0.5;
        const uJul = beltJul.u[i];
        const uJan = beltJan.u[i];
        const uSeason = (uJul + uJan) * 0.5 + (uJul - uJan) * 0.5 * phase;
        const trade = Math.max(0, -uSeason);
        const lowLatEnv = Math.exp(-Math.pow(GEO.latDeg[Math.floor(i / W)] / 25, 2));
        const poolShift = warmPoolK * lowLatEnv * trade * (poolIdx[i] - poolMean);
        const depth = Math.max(0, -elev[i]);
        const shallow = clamp((4000 - depth) / 4000, 0, 1);
        const shelfShift = shelfWarmK * lowLatEnv * shallow;
        // Shortwave penetration: a fraction of seasonal solar forcing passes below a
        // thin mixed layer instead of heating it directly (reduces/phase-lags surface amplitude).
        const swPen = 1 - 0.15 * Math.exp(-hMixField[i] / 30);
        const Teq = Tann + amp * phase * swPen + poolShift + shelfShift;
        const wJul = Math.max(1.0, Math.abs(beltJul.u[i]));
        const wJan = Math.max(1.0, Math.abs(beltJan.u[i]));
        const ws = Math.max(0.5, (wJul + wJan) * 0.5 + (wJul - wJan) * 0.5 * phase);
        const Tc = clamp(T[i] - 273.15, -3, 40);
        const qs = qsatHpa(T[i], 1000);
        const dq = qs * (17.67 * 243.5) / Math.pow(Tc + 243.5, 2);
        const lambda = lambdaRad + rhoA * cpA * C_H * ws + rhoA * Lv * C_E * ws * dq;
        const C = rhoW * cpW * hMixField[i];
        const tau = C / Math.max(1.0, lambda);
        const alpha = 1 - Math.exp(-dt / tau);
        T[i] += alpha * (Teq - T[i]);
      }
      if (step >= spinupYears * 12) {
        for (let i = 0; i < N; i++) if (ocean[i]) sstMonthlyC[m][i] = T[i] - 273.15;
      }
      if (slabMix > 0) {
        Tstep.set(T);
        for (let y = 0; y < H; y++) {
          const ym = y === 0 ? 0 : y - 1;
          const yp = y === H - 1 ? H - 1 : y + 1;
          for (let x = 0; x < W; x++) {
            const i = y * W + x;
            if (!ocean[i]) continue;
            const xm = x === 0 ? W - 1 : x - 1;
            const xp = x === W - 1 ? 0 : x + 1;
            let sum = 0, cnt = 0;
            for (const j of [y * W + xm, y * W + xp, ym * W + x, yp * W + x]) {
              if (ocean[j]) { sum += Tstep[j]; cnt++; }
            }
            if (cnt) T[i] = Tstep[i] + slabMix * (sum / cnt - Tstep[i]);
          }
        }
      }
    }
    const sstAnnualC = new Float32Array(N);
    sstAnnualC.fill(NaN);
    for (let m = 0; m < 12; m++) {
      for (let i = 0; i < N; i++) {
        if (!ocean[i]) continue;
        if (m === 0) sstAnnualC[i] = 0;
        sstAnnualC[i] += sstMonthlyC[m][i] / 12;
      }
    }
    return { sstAnnualC, sstJanC: sstMonthlyC[0], sstJulC: sstMonthlyC[6], sstMonthlyC, hMixField };
  }

  function pressureMonsoonWind(params, elev, ocean, landWeight, seasonSign, uOut, vOut, latentField, parts) {
    // 轻量版"夏季陆地热力槽 + 高原热源"：
    //   夏季陆地/低纬高原的净加热 → 气压负异常（hPa）
    //   用 Rayleigh 摩擦 + Coriolis 平衡：r·u + f k×u = −∇p/ρ
    // 解出近地面风，叠加到背景风带上。参数取自简化 AGCM 的常用量级
    // （陆地热力槽 ~5 hPa、高原加热 ~2 hPa/km、边界层摩擦角 16°/35°）。
    const mon = clamp(params.monsoon, 0, 3);
    if (mon <= 0.001) return;
    const tiltScale = clamp(params.tilt / 23.4, 0, 1.5);
    if (tiltScale <= 0.001) return;
    const A_sum = 5.0 * mon * tiltScale;
    const A_plat = 2.0 * mon * tiltScale;
    const p = new Float32Array(N);
    const pLand = parts ? new Float32Array(N) : null;
    const pPlat = parts ? new Float32Array(N) : null;
    const pThick = parts ? new Float32Array(N) : null;
    const dryF = latentField && latentField.dry ? diffuse(latentField.dry, 20, 0.5) : null;
    const moistF = latentField && latentField.moist ? diffuse(latentField.moist, 20, 0.5) : null;

    for (let y = 0; y < H; y++) {
      const la = GEO.latDeg[y];
      const ab = Math.abs(la);
      const localSummer = la * seasonSign > 0;
      const lowEnv = Math.exp(-Math.pow((ab - 22) / 18, 2));
      const lowLat = Math.exp(-Math.pow(la / 38, 4));
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (!localSummer) continue;
        let v = -A_sum * lowEnv * landWeight[i];
        if (pLand) pLand[i] = v;
        let platV = 0;
        if (!ocean[i]) {
          const h = Math.max(0, elev[i]);
          const t = clamp((h - 800) / 1400, 0, 1);
          const plW = t * t * (3 - 2 * t);
          platV = -A_plat * (h / 1000) * plW * lowLat;
          v += platV;
        }
        if (pPlat) pPlat[i] = platV;
        p[i] = v;
      }
    }
    if (dryF || moistF) {
      // 柱厚度 → 低层热低压：
      // 只允许局地夏季 + 正异常的柱加热产生低压；冬季负厚度不再变高压。
      // dry = 干热季节厚度；moist = Betts–Miller 湿对流加热季节异常。
      const kDry = 0.02;
      const kMoist = 4.50;
      for (let y = 0; y < H; y++) {
        if (GEO.latDeg[y] * seasonSign <= 0) continue;
        const latW = Math.exp(-Math.pow(GEO.latDeg[y] / 55, 4));
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          let pv = 0;
          if (dryF && dryF[i] > 0) pv -= kDry * dryF[i] * latW;
          if (moistF && moistF[i] > 0) pv -= kMoist * moistF[i] * latW;
          p[i] += pv;
          if (pThick) pThick[i] = pv;
        }
      }
    }
    solvePressureWind(p, params, ocean, uOut, vOut);
    if (parts) {
      // 线性分解：三个气压分量分别求解，贡献与总风场严格相加。
      solvePressureWind(pLand, params, ocean, parts.troughU, parts.troughV);
      solvePressureWind(pPlat, params, ocean, parts.plateauU, parts.plateauV);
      solvePressureWind(pThick, params, ocean, parts.thicknessU, parts.thicknessV);
    }
  }

  function tidalWind(params) {
    // 潮汐锁定：近地面风从永夜侧吹向永昼侧的次恒星点。
    const u = new Float32Array(N);
    const v = new Float32Array(N);
    const speed = 5.5 * Math.pow(params.insolation, 0.2);
    for (let y = 0; y < H; y++) {
      const lat = GEO.latRad[y];
      const cl = Math.cos(lat);
      const sl = Math.sin(lat);
      for (let x = 0; x < W; x++) {
        const lon = (-180 + ((x + 0.5) * 360) / W) * DEG;
        const px = cl * Math.cos(lon);
        const py = sl;
        const pz = cl * Math.sin(lon);
        // 次恒星点 S = (1, 0, 0)；切向指向 S
        const dot = px;
        const tx = 1 - dot * px;
        const ty = -dot * py;
        const tz = -dot * pz;
        // east = (-sin lon, 0, cos lon), north = (-sin lat cos lon, cos lat, -sin lat sin lon)
        const east = [-Math.sin(lon), 0, Math.cos(lon)];
        const north = [-sl * Math.cos(lon), cl, -sl * Math.sin(lon)];
        const uu = tx * east[0] + tz * east[2];
        const vv = tx * north[0] + ty * north[1] + tz * north[2];
        const mag = Math.hypot(uu, vv) || 1;
        const strength = speed * (0.35 + 0.65 * Math.min(1, mag * 2.5));
        const i = y * W + x;
        u[i] = (uu / mag) * strength;
        v[i] = (vv / mag) * strength;
      }
    }
    return { u, v };
  }

  // ------------------------------------------------------------- oceans
  // Pure Stommel-Munk surface currents + coastal upwelling index.
  // The former coastal-distance/PolyForm-derived gyre code was removed in v1.9.2.
  function computeOceanCurrentsSM(ocean, params, annualAirC, elev, windU = null, windV = null) {
    const sm = solveStommelMunk(ocean, elev, params, windU, windV);
    const cellKm = (2 * Math.PI * 6371) / W;
    const isLand = new Uint8Array(N);
    for (let i = 0; i < N; i++) isLand[i] = ocean[i] ? 0 : 1;
    // Generic chamfer distance to nearest land (km), used only by upwelling index.
    const distLand = new Float32Array(N);
    for (let i = 0; i < N; i++) distLand[i] = isLand[i] ? 0 : 1e9;
    for (let rep = 0; rep < 2; rep++) {
      for (let y = 0; y < H; y++) {
        const dx = cellKm * Math.max(0.05, Math.cos(GEO.latRad[y]));
        const dg = Math.hypot(dx, cellKm);
        for (let x = 0; x < W; x++) {
          const i = y * W + x; let v = distLand[i];
          const l = y * W + ((x - 1 + W) % W); if (distLand[l] + dx < v) v = distLand[l] + dx;
          if (y > 0) { const u = i - W; if (distLand[u] + cellKm < v) v = distLand[u] + cellKm;
            const ul = (y - 1) * W + ((x - 1 + W) % W), ur = (y - 1) * W + ((x + 1) % W);
            if (distLand[ul] + dg < v) v = distLand[ul] + dg; if (distLand[ur] + dg < v) v = distLand[ur] + dg; }
          distLand[i] = v;
        }
      }
      for (let y = H - 1; y >= 0; y--) {
        const dx = cellKm * Math.max(0.05, Math.cos(GEO.latRad[y]));
        const dg = Math.hypot(dx, cellKm);
        for (let x = W - 1; x >= 0; x--) {
          const i = y * W + x; let v = distLand[i];
          const r = y * W + ((x + 1) % W); if (distLand[r] + dx < v) v = distLand[r] + dx;
          if (y < H - 1) { const d = i + W; if (distLand[d] + cellKm < v) v = distLand[d] + cellKm;
            const dl = (y + 1) * W + ((x - 1 + W) % W), dr = (y + 1) * W + ((x + 1) % W);
            if (distLand[dl] + dg < v) v = distLand[dl] + dg; if (distLand[dr] + dg < v) v = distLand[dr] + dg; }
          distLand[i] = v;
        }
      }
    }
    const curU = new Float32Array(N), curV = new Float32Array(N), upwelling = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (!ocean[i]) { curU[i] = 0; curV[i] = 0; continue; }
      curU[i] = sm.u[i]; curV[i] = sm.v[i];
      let depth = 2000; if (elev && Number.isFinite(elev[i])) depth = clamp(-elev[i], 60, 4000);
      const coastF = Math.exp(-distLand[i] / 260);
      const shallowF = clamp((3500 - depth) / 3000, 0, 1);
      const speedF = clamp(0.35 + Math.abs(curV[i]) * 2.2, 0, 1);
      upwelling[i] = clamp(coastF * (0.30 + 0.70 * shallowF) * speedF, 0, 1);
    }
    return { u: curU, v: curV, upwelling };
  }

  function solveStommelMunk(ocean, elev, params, windU = null, windV = null) {
    const u = new Float32Array(N), v = new Float32Array(N);
    const belt = beltWind(params);
    const wu = windU || belt.u, wv = new Float32Array(N);
    // 2-D wind stress: if no passed v, use a Hadley/Ferrel meridional profile (not zero).
    for (let y = 0; y < H; y++) {
      const la = GEO.latDeg[y];
      const vt = 2.4 * Math.sin((la * Math.PI) / 30) * Math.exp(-Math.pow(la / 55, 4));
      for (let x = 0; x < W; x++) wv[y * W + x] = windV ? windV[y * W + x] : vt;
    }
    const rhoA = 1.2, Cd = 1.3e-3;
    const tx = new Float32Array(N), ty = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const sp = Math.hypot(wu[i], wv[i]);
      tx[i] = rhoA * Cd * sp * wu[i];
      ty[i] = rhoA * Cd * sp * wv[i];
    }
    const curl = new Float32Array(N);
    let maxCurl = 1e-12;
    const cellRad = (2 * Math.PI * 6371000) / W;
    for (let y = 0; y < H; y++) {
      const dx = Math.max(1, cellRad * Math.max(0.12, Math.cos(GEO.latRad[y])));
      const dy = Math.max(1, cellRad * Math.PI / H);
      const yn = Math.max(0, y - 1), ys = Math.min(H - 1, y + 1);
      for (let x = 0; x < W; x++) {
        const xm = (x + W - 1) % W, xp = (x + 1) % W;
        const c = (ty[y * W + xp] - ty[y * W + xm]) / (2 * dx)
          - (tx[ys * W + x] - tx[yn * W + x]) / (2 * dy);
        curl[y * W + x] = c;

      }
    }
    // Work in physical stress-curl units. The linear Stommel-Munk solve is
    // followed by a fixed target-speed scale, so no arbitrary 1.5e8 multiplier
    // is needed (it only conditioned the old intermediate values).
    const rhoWater = 1025, mixedLayerM = 50;
    for (let i = 0; i < N; i++) curl[i] /= rhoWater * mixedLayerM;
    const psi = new Float32Array(N), next = new Float32Array(N);
    const r0 = 0.85;
    const beta0 = 0.95;
    const omega = 1.25;
    const passes = Math.max(120, Math.min(320, Math.round(220 * 140 / H)));
    for (let p = 0; p < passes; p++) {
      for (let y = 0; y < H; y++) {
        const lat = GEO.latDeg[y];
        // beta = 2Ω cos(lat) / R; nondimensionalized around mid-latitudes
        const beta = beta0 * Math.max(0.05, Math.cos(lat * Math.PI / 180));
        const row = y * W, north = Math.max(0, y - 1) * W, south = Math.min(H - 1, y + 1) * W;
        for (let x = 0; x < W; x++) {
          const i = row + x;
          if (!ocean[i]) { next[i] = 0; continue; }
          let depth = 2000; if (elev && Number.isFinite(elev[i])) depth = clamp(-elev[i], 60, 4000);
          const rEff = r0 * clamp(Math.pow(2000 / Math.max(60, depth), 0.4), 1.0, 4.0);
          const xm = (x + W - 1) % W, xp = (x + 1) % W;
          const Wv = psi[row + xm], Ev = psi[row + xp];
          const Nv = psi[north + x], Sv = psi[south + x];
          const lap = (Ev + Wv + Nv + Sv - 4 * psi[i]);
          // β ∂ψ/∂x + r∇²ψ = curl ; ∂ψ/∂x ~ (Ev-Wv)/2
          const target = (4 * rEff * psi[i] + rEff * lap + 0.5 * beta * (Ev - Wv) - curl[i]) / (4 * rEff);
          next[i] = psi[i] + omega * (target - psi[i]);
        }
      }
      psi.set(next);
    }
    // velocities from psi in cell coordinates
    const vx = new Float32Array(N);
    for (let y = 0; y < H; y++) {
      const lonKm = cellRad * Math.max(0.12, Math.cos(GEO.latRad[y])) / 1000;
      const latKm = cellRad * Math.PI / H / 1000;
      const yn = Math.max(0, y - 1), ys = Math.min(H - 1, y + 1);
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (!ocean[i]) continue;
        const xm = (x + W - 1) % W, xp = (x + 1) % W;
        // index units; scale to m/s via characteristic velocity, then normalize to target p90
        vx[i] = (psi[ys * W + x] - psi[yn * W + x]) / (2 * latKm);
        v[i] = (psi[y * W + xp] - psi[y * W + xm]) / (2 * lonKm);
        u[i] = -vx[i];
      }
    }
    const mags = [];
    for (let i = 0; i < N; i++) if (ocean[i]) { const m = Math.hypot(u[i], v[i]); if (m > 0) mags.push(m); }
    const p90 = percentileOf(mags, 0.9) || 1;
    const spinEff = params.tidalLock ? 0.7 : Math.max(0.05, params.spin);
    const target = 0.18 * Math.max(0, params.current) * Math.pow(spinEff, 0.32);
    const scale = target / p90;
    for (let i = 0; i < N; i++) {
      if (!ocean[i]) { u[i] = 0; v[i] = 0; continue; }
      u[i] *= scale; v[i] *= scale;
    }
    return { u, v };
  }

  function currentTemperatureEffect(current, baseTempK, ocean, params) {
    // 逆流追溯：海水记得它从哪里来。
    const anom = new Float32Array(N);
    const cu = current.u;
    const cv = current.v;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (!ocean[i]) continue;
        let px = x;
        let py = y;
        let sum = 0;
        let wsum = 0;
        for (let step = 0; step < 16; step++) {
          const uu = bilinear(cu, px, py);
          const vv = bilinear(cv, px, py);
          const sp = Math.hypot(uu, vv);
          if (sp < 0.01) break;
          px -= (uu / sp) * 1.25;
          py += (vv / sp) * 1.25;
          if (px < 0) px += W;
          if (px >= W) px -= W;
          if (py < 0 || py > H - 1) break;
          const upT = bilinear(baseTempK, px, py);
          const w = 1 - step / 22;
          sum += upT * w;
          wsum += w;
        }
        if (wsum > 0) {
          const upT = sum / wsum;
          const local = baseTempK[i];
          anom[i] = clamp((upT - local) * 0.62 * params.current, -9, 9);
        }
      }
    }
    // 让沿岸陆地也感到洋流的冷暖
    const spread = diffuse(anom, 5, 0.55);
    return spread;
  }

  // ------------------------------------------------------------- temperature
  function meanBaseTemperature(params) {
    // 一层灰体温室：T_s = 255 K × S^¼ × (1+τ)^¼，S=1、τ=0.62 时约 288.4 K
    return 255 * Math.pow(params.insolation, 0.25) * Math.pow(1 + params.greenhouse, 0.25);
  }

  function baseTemperature(params, elev) {
    const Tmean = meanBaseTemperature(params);
    let grad = 28 * Math.pow(params.insolation, 0.25) / (1 + 0.35 * params.greenhouse);
    grad *= 1 - 0.22 * clamp(params.tilt / 60, 0, 1);
    const lapse = 6.5 * Math.pow(Math.max(0.2, params.gravity), 0.85) * Math.pow(Math.max(0.2, params.pressure), 0.1);
    const T = new Float32Array(N);
    for (let y = 0; y < H; y++) {
      const s = Math.sin(GEO.latRad[y]);
      const zonal = Tmean - grad * ((3 * s * s - 1) / 2);
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        T[i] = zonal - (elev[i] > 0 ? lapse * (elev[i] / 1000) : 0);
      }
    }
    return { T, grad, lapse, Tmean };
  }

  function tidalBaseTemperature(params, elev) {
    const Tmean = meanBaseTemperature(params);
    const T = new Float32Array(N);
    for (let y = 0; y < H; y++) {
      const lat = GEO.latRad[y];
      for (let x = 0; x < W; x++) {
        const lon = (-180 + ((x + 0.5) * 360) / W) * DEG;
        const mu = Math.cos(lat) * Math.cos(lon);
        // 海气热输送让永夜侧不至于绝对零度；线性分布，保证全球平均 ≈ Tmean
        const f = Math.max(0.3, 1 + 0.65 * mu);
        const i = y * W + x;
        let tk = Tmean * Math.pow(f, 0.25);
        if (elev[i] > 0) tk -= 5.2 * (elev[i] / 1000);
        T[i] = tk;
      }
    }
    // 一点热扩散，避免昼夜梯度像刀切
    const sm = diffuse(T, 8, 0.58);
    return sm;
  }

  function buildTemperature(params, elev, ocean, currentAnomaly, landInfluence, broadLand = null) {
    const base = baseTemperature(params, elev);
    const Tannual = new Float32Array(N);
    for (let i = 0; i < N; i++) Tannual[i] = base.T[i] + (currentAnomaly ? currentAnomaly[i] : 0);
    const tempJul = new Float32Array(N);
    const tempJan = new Float32Array(N);
    const ampArr = new Float32Array(N);
    const ampBase = 18 * Math.pow(params.tilt / 23.4, 1.15);
    const ampContBase = 0.15;
    const ampContScale = 1.1;
    const ampLatPow = 0.9;
    const snowCover = new Float32Array(N);
    const seaIce = new Float32Array(N);
    // 雪/冰反照率修正：先按无雪温度估计陆面积雪与海冰覆盖，再冷却；
    // 做两遍小迭代让覆盖与温度自洽。只影响表面能量收支，不改变温室参数。
    const snowAlbedoK = 16;
    const smooth = (a, b, x) => {
      const t = clamp((x - a) / (b - a), 0, 1);
      return t * t * (3 - 2 * t);
    };
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < H; y++) {
        const solar = 0.45 + 0.55 * Math.max(0, Math.cos(GEO.latRad[y]));
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const tc = Tannual[i] - 273.15;
          if (ocean[i]) {
            snowCover[i] = 0;
            seaIce[i] = 1 - smooth(-6.0, -1.5, tc);
            Tannual[i] = base.T[i] + (currentAnomaly ? currentAnomaly[i] : 0)
              - snowAlbedoK * seaIce[i] * 0.45 * solar;
          } else {
            seaIce[i] = 0;
            snowCover[i] = 1 - smooth(-6.0, 1.0, tc);
            Tannual[i] = base.T[i] + (currentAnomaly ? currentAnomaly[i] : 0)
              - snowAlbedoK * snowCover[i] * 0.50 * solar;
          }
        }
      }
    }
    for (let y = 0; y < H; y++) {
      const sl = Math.abs(Math.sin(GEO.latRad[y]));
      const hemi = GEO.latDeg[y] >= 0 ? 1 : -1;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const li = landInfluence[i];
        const cont = ocean[i]
          ? (0.3 + 0.7 * li)
          : (ampContBase + ampContScale * (broadLand ? broadLand[i] : li));
        let amp = ampBase * cont * Math.pow(sl, ampLatPow);
        amp = Math.min(48, amp);
        ampArr[i] = amp;
        tempJul[i] = Tannual[i] + hemi * amp;
        tempJan[i] = Tannual[i] - hemi * amp;
      }
    }
    return { Tannual, tempJul, tempJan, ampArr, base, snowCover, seaIce };
  }

  function landInfluenceField(ocean) {
    let li = new Float32Array(N);
    for (let i = 0; i < N; i++) li[i] = ocean[i] ? 0 : 1;
    for (let pass = 0; pass < 9; pass++) {
      const b = new Float32Array(N);
      for (let y = 1; y < H - 1; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          if (ocean[i]) { b[i] = 0; continue; }
          const xm = x === 0 ? W - 1 : x - 1;
          const xp = x === W - 1 ? 0 : x + 1;
          const avg = (li[y * W + xm] + li[y * W + xp] + li[(y - 1) * W + x] + li[(y + 1) * W + x]) * 0.25;
          b[i] = 0.5 * li[i] + 0.5 * avg;
        }
      }
      li = b;
    }
    return li;
  }

  // ------------------------------------------------------------- precipitation
  function convergenceField(u, v) {
    const conv = new Float32Array(N);
    const dt = 21600; // 6 h
    const dLon = (2 * Math.PI) / W;
    const dLat = Math.PI / H;
    for (let y = 0; y < H; y++) {
      const coslat = Math.max(0.2, Math.cos(GEO.latRad[y]));
      const dx = EARTH_RADIUS_M * coslat * dLon;
      const dy = EARTH_RADIUS_M * dLat;
      const yn = y === 0 ? 0 : y - 1;
      const ys = y === H - 1 ? H - 1 : y + 1;
      for (let x = 0; x < W; x++) {
        const xm = x === 0 ? W - 1 : x - 1;
        const xp = x === W - 1 ? 0 : x + 1;
        const i = y * W + x;
        const div = (u[y * W + xp] - u[y * W + xm]) / (2 * dx) + (v[yn * W + x] - v[ys * W + x]) / (2 * dy);
        conv[i] = -div * dt;
      }
    }
    return conv;
  }

  function simulatePrecipitationLegacy(params, elev, ocean, tempC, u, v, tidal, soilWet, seasonSign = 0) {
    const conv = convergenceField(u, v);
    const qA = new Float32Array(N);
    const qB = new Float32Array(N);
    const accum = new Float32Array(N);
    const dt = 21600;
    const dLon = (2 * Math.PI) / W;
    const dLat = Math.PI / H;
    const baseK = new Float32Array(N);
    const evap = new Float32Array(N);
    const E0 = 0.0165;

    for (let y = 0; y < H; y++) {
      const coslat = Math.max(0.22, Math.cos(GEO.latRad[y]));
      const lat = GEO.latDeg[y];
      const subtrop = 1 - 0.42 * Math.exp(-Math.pow((Math.abs(lat) - 26) / 9, 2));
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const t = tempC[i];
        // t is °C here: −22 °C 以下几乎不蒸发，33 °C 以上趋于饱和
        const warmth = clamp((t + 22) / 55, 0, 1.4);
        let k = (0.0105 + 0.025 * warmth) * (tidal ? 1 : subtrop) * (ocean[i] ? 0.75 : 1);
        // 暖脚的对流雨
        k += 0.02 * clamp((t - 17) / 10, 0, 1.3);
        baseK[i] = k;
        if (ocean[i]) {
          let evFactor = clamp(0.25 + 1.05 * clamp((t + 5) / 30, 0, 1.8), 0.1, 2.4);
          evap[i] = E0 * evFactor;
        } else {
          const sw = soilWet ? 0.65 + 0.35 * soilWet[i] : 1;
          evap[i] = E0 * 0.22 * sw * clamp(0.3 + 0.9 * clamp((t + 5) / 30, 0, 1.8), 0.1, 2.0);
        }
      }
    }

    const spinUp = 24;
    const steps = 78;
    let qPrev = qA;
    let qNext = qB;
    for (let step = 0; step < steps; step++) {
      for (let y = 0; y < H; y++) {
        const coslat = Math.max(0.22, Math.cos(GEO.latRad[y]));
        const dx = EARTH_RADIUS_M * coslat * dLon;
        const dy = EARTH_RADIUS_M * dLat;
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const uu = u[i];
          const vv = v[i];
          const xBack = x - (uu * dt) / dx;
          let yBack = y + (vv * dt) / dy;
          if (yBack < 0) yBack = 0;
          if (yBack > H - 1) yBack = H - 1;
          const qAdv = bilinear(qPrev, xBack, yBack);
          const elevBack = bilinear(elev, xBack, yBack);
          let lift = Math.max(0, (elev[i] - elevBack) / 1000);
          if (lift > 3) lift = 3;
          const c = conv[i] > 0 ? conv[i] : 0;
          let k = baseK[i] + 0.36 * lift + 0.62 * c;
          k = Math.min(0.3, k);
          let q = qAdv + evap[i];
          const rain = q * k;
          q -= rain;
          qNext[i] = q;
          if (step >= spinUp) accum[i] += rain;
        }
      }
      const tmp = qPrev;
      qPrev = qNext;
      qNext = tmp;
    }
    // mm/year：把每 6 小时一步的降水份额换算成一年量
    const scale = 2000;
    const out = new Float32Array(N);
    for (let i = 0; i < N; i++) out[i] = accum[i] * scale;
    return out;
  }

  // Single-track precipitation: 80% fast soil-bucket core + 20% Geo-style precipitable-water core.
  // Every downstream field (soil wetness, 3-layer column/Betts–Miller, monsoon pressure feedback,
  // cloud/radiation and final display) uses this one precipitation field.
  function simulatePrecipitation(params, elev, ocean, tempC, u, v, tidal, soilWet, seasonSign = 0) {
    const a = simulatePrecipitationLegacy(params, elev, ocean, tempC, u, v, tidal, soilWet, seasonSign);
    const b = simulatePrecipitationGeo(params, elev, ocean, tempC, u, v, tidal, soilWet, seasonSign);
    const out = new Float32Array(N);
    const precipScale = Number.isFinite(params.precipScale) ? params.precipScale : 1.0;
    for (let i = 0; i < N; i++) out[i] = precipScale * (0.8 * a[i] + 0.2 * b[i]);
    return out;
  }

  // Geo Climate Studio 风格的 2 季版本降水：
  // 可降水量 M (mm) 半拉格朗日平流 + 海陆蒸发/土壤记忆 + 风场垂直速度干湿 + 地形坡度迎风抬升。
  // 原方案参考 geo_climate_studio_opensource (MIT) / Stommel–Munk 同源资料，参数按本项目校准。
  function simulatePrecipitationGeo(params, elev, ocean, tempC, u, v, tidal, soilWet, seasonSign = 0) {
    const dtDays = 0.5;
    const dt = dtDays * 86400;
    const spinSteps = 40;      // 20 天预热
    const accSteps = 60;       // 30 天累积
    const pwSat = (tc) => 50 * Math.exp(0.065 * (tc - 27));
    const N2 = N;
    // 平滑陆地高程（3×3 [1 2 1] 两次近似 gaussian sigma≈1）
    const z0 = new Float32Array(N2);
    for (let i = 0; i < N2; i++) z0[i] = Math.max(0, elev[i]);
    let zs = z0;
    for (let pass = 0; pass < 2; pass++) {
      const src = zs;
      const dst = new Float32Array(N2);
      for (let y = 0; y < H; y++) {
        const ym = y === 0 ? 0 : y - 1, yp = y === H - 1 ? H - 1 : y + 1;
        for (let x = 0; x < W; x++) {
          const xm = x === 0 ? W - 1 : x - 1, xp = x === W - 1 ? 0 : x + 1;
          dst[y * W + x] = (src[ym * W + x] + 2 * src[y * W + x] + src[yp * W + x]
            + src[y * W + xm] + 2 * src[y * W + x] + src[y * W + xp]) / 8;
        }
      }
      zs = dst;
    }
    const gx = new Float32Array(N2), gy = new Float32Array(N2);
    const dxRow = new Float32Array(H), dy = 111320 * (180 / H);
    for (let y = 0; y < H; y++) {
      const coslat = Math.max(0.12, Math.cos(GEO.latRad[y]));
      const dx = 111320 * coslat * (360 / W);
      dxRow[y] = Math.max(40000, dx);
      const ym = y === 0 ? 0 : y - 1, yp = y === H - 1 ? H - 1 : y + 1;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const xm = x === 0 ? W - 1 : x - 1, xp = x === W - 1 ? 0 : x + 1;
        gx[i] = (zs[y * W + xp] - zs[y * W + xm]) / (2 * dx);
        gy[i] = (zs[ym * W + x] - zs[yp * W + x]) / (2 * dy);
      }
    }
    // 纬度带垂直速度：ITCZ 上升、副热带下沉、风暴带上升、极地下沉
    const wRow = new Float32Array(H);
    const phi = 13 * (seasonSign || 0);
    const hsN = 30 + 0.75 * phi, hsS = -(30 - 0.75 * phi);
    const stN = 45 + 0.30 * phi, stS = -(45 - 0.30 * phi);
    const winterN = 1 - 0.7 * seasonSign, winterS = 1 + 0.7 * seasonSign;
    for (let y = 0; y < H; y++) {
      const L = GEO.latDeg[y], a = Math.abs(L);
      const itczUp = 1.05 * Math.exp(-Math.pow((L - phi) / 8.5, 2));
      const subDn = 0.80 * (Math.exp(-Math.pow((L - hsN) / 6.5, 2)) + Math.exp(-Math.pow((L - hsS) / 6.5, 2)));
      const storm = 1.08 * (winterN * Math.exp(-Math.pow((L - stN) / 13.5, 2))
        + winterS * Math.exp(-Math.pow((L - stS) / 13.5, 2)));
      const polDn = 0.30 * clamp((a - 68) / 18, 0, 1);
      wRow[y] = itczUp - subDn + storm - polDn;
    }
    // 每格目标可降水量、蒸发松弛、平流位移、地形雨率
    const pwW = new Float32Array(N2), pwL = new Float32Array(N2);
    const M = new Float32Array(N2), dcol = new Float32Array(N2), drow = new Float32Array(N2);
    const wPos = new Float32Array(N2), wNeg = new Float32Array(N2), epW = new Float32Array(N2), epL = new Float32Array(N2);
    const dcolRow = new Float32Array(H), drowRow = new Float32Array(H);
    for (let y = 0; y < H; y++) {
      dcolRow[y] = dt / dxRow[y];
      drowRow[y] = dt / dy;
    }
    for (let i = 0; i < N2; i++) {
      const tc = tempC[i];
      const pw = pwSat(tc);
      pwW[i] = Math.max(0.05, Math.min(200, 0.95 * pw));
      const sw = soilWet ? clamp(soilWet[i], 0, 1) : 0.5;
      const landRH = 0.25 + 0.14 * sw;
      pwL[i] = Math.max(0.05, Math.min(200, landRH * pw));
      M[i] = ocean[i] ? pwW[i] : pwL[i];
      dcol[i] = u[i] * dcolRow[Math.floor(i / W)];
      drow[i] = v[i] * drowRow[Math.floor(i / W)];
      const w = wRow[Math.floor(i / W)];
      wPos[i] = Math.max(0, w); wNeg[i] = Math.min(0, w);
      epW[i] = dtDays / 2.0;
      epL[i] = dtDays / 10.0;
    }
    const P_acc = new Float32Array(N2);
    const tmp = new Float32Array(N2);
    const rateCap = 0.50;
    const outScale = 2.08;      // 可降水量/雨率总体标定（把单位转成本项目年化 mm/年）
    const seasonLandK = 0.45;   // 夏季半球陆地偏多 → 全球降水季节增强（由海陆分布推导）
    let northLand = 0, southLand = 0;
    for (let y = 0; y < H; y++) {
      const lat = GEO.latDeg[y];
      const cw = Math.cos(GEO.latRad[y]);
      for (let x = 0; x < W; x++) {
        if (ocean[y * W + x]) continue;
        if (lat > 0) northLand += cw; else southLand += cw;
      }
    }
    const landAsym = clamp((northLand - southLand) / Math.max(1e-6, northLand + southLand), -1, 1);
    const seasonFactor = 1 + seasonLandK * landAsym * seasonSign;
    for (let step = 0; step < spinSteps + accSteps; step++) {
      // 半拉格朗日平流
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          tmp[i] = bilinear(M, x - dcol[i], y + drow[i]);
        }
      }
      // 蒸发/土壤记忆 + 下沉干燥 + 地形坡面抬升
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          let m = tmp[i];
          if (ocean[i]) m += (pwW[i] - m) * epW[i];
          else m += (pwL[i] - m) * epL[i];
          m *= Math.exp(0.30 * wNeg[i] * dtDays);
          const upslope = u[i] * gx[i] + v[i] * gy[i];
          const wOro = Math.max(0, upslope);
          let rate = 0.26 * wPos[i] + 2.5 * wOro + 0.014 * Math.max(0, 1 + (wPos[i] + wNeg[i]));
          if (rate > rateCap) rate = rateCap;
          const pStep = m * rate * dtDays;
          if (step >= spinSteps) P_acc[i] += pStep;
          m = Math.max(0, m - pStep);
          const capM = 1.15 * Math.max(pwW[i], pwL[i]);
          if (m > capM) m = capM;
          M[i] = m;
        }
      }
    }
    const out = new Float32Array(N2);
    for (let i = 0; i < N2; i++) {
      // P_acc 为 30 天 mm；outScale 为总体标定，×12 转为本项目的“季节年化 mm/年”
      out[i] = P_acc[i] * outScale * 12 * seasonFactor;
    }
    return out;
  }

  // ------------------------------------------------------------- biomes & stats
  const BIOMES = [
    { id: 0, key: "ice", name: "冰原", color: "#e8eef0" },
    { id: 1, key: "tundra", name: "苔原", color: "#94a694" },
    { id: 2, key: "taiga", name: "针叶林", color: "#4a7162" },
    { id: 3, key: "temperate", name: "温带阔叶林", color: "#71935a" },
    { id: 4, key: "steppe", name: "草原", color: "#aaa960" },
    { id: 5, key: "desert", name: "荒漠", color: "#d8bd87" },
    { id: 6, key: "maquis", name: "地中海灌丛", color: "#93a15c" },
    { id: 7, key: "savanna", name: "稀树草原", color: "#c8ae60" },
    { id: 8, key: "monsoon", name: "季风林", color: "#3f9477" },
    { id: 9, key: "rainforest", name: "热带雨林", color: "#2f7e59" },
    { id: 10, key: "alpine", name: "高山", color: "#b7aea0" }
  ];
  const BIOME_NAMES = BIOMES.map(b => b.name);

  function classifyBiomes(world, params) {
    const { elev, ocean, tempAnnual, precipAnnual, precipJul, precipJan, tempJul, tempJan } = world;
    const biome = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (ocean[i]) { biome[i] = 255; continue; }
      const t = tempAnnual[i] - 273.15;
      const p = precipAnnual[i];
      const sj = precipJul[i];
      const sw = precipJan[i];
      let id;
      const summerShare = sj / Math.max(1, sj + sw);
      const seasonal = Math.abs(sj - sw) / Math.max(1, p);
      if (elev[i] > 3700) id = 0; // 永久雪线以上
      else if (t < -12) id = 0; // 冰原
      else if (elev[i] > 2900) id = 10; // 高山
      else if (t < -2) id = 1; // 苔原
      else if (t < 7) id = p > 240 ? 2 : p > 90 ? 4 : 1;
      else if (t < 15) {
        if (p < 180) id = 5;
        else if (p < 420) id = 4;
        else id = 3;
      } else if (t < 22) {
        if (p < 150) id = 5;
        else if (p < 330) id = 4;
        else if (p < 850) {
          id = summerShare < 0.38 ? 6 : 3; // 夏干冬湿 → 地中海
        } else id = 3;
      } else {
        if (p < 160) id = 5;
        else if (p < 520) id = 4;
        else if (seasonal > 0.44 && p < 2400) id = 8; // 季风林
        else if (p < 1500) id = 7;
        else id = 9;
      }
      biome[i] = id;
    }
    return biome;
  }

  // River freshwater -> surface salinity tracer + weak buoyancy damping of coastal currents.
  // River runoff is taken from the engine river network (DEM-derived); a 3-pass diffusion
  // spreads it onto the ocean mask. Salinity (PSU) is a new coupled field exposed on world.
  function applyRiverSalinityCoupling(world) {
    const riverSrc = new Float32Array(N);
    if (world.river) {
      for (let i = 0; i < N; i++) {
        if (!oceanMaskForRiver(world, i) && world.river[i] > 0) riverSrc[i] = 0.55 + 0.25 * Math.min(3, world.river[i]);
      }
    }
    const plumes = diffuse(riverSrc, 3, 0.5);
    const salinity = new Float32Array(N).fill(NaN);
    const freshwater = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (world.ocean && world.ocean[i]) {
        const plume = clamp(plumes[i], 0, 1.5);
        freshwater[i] = plume;
        salinity[i] = clamp(35 - 5.5 * plume, 27.5, 38);
        if (plume > 0.01) {
          // baroclinic buoyancy effect: fresher coastal water slightly damps surface current
          const damp = 1 - 0.18 * clamp(plume / 1.0, 0, 1);
          if (world.currentU) world.currentU[i] *= damp;
          if (world.currentV) world.currentV[i] *= damp;
        }
      }
    }
    world.salinity = salinity;
    world.riverFreshwater = freshwater;
    world.salinityNote = 'river runoff -> 3-pass plume diffusion -> surface salinity (PSU) + weak coastal current damping';
  }
  function oceanMaskForRiver(world, i) { return !!(world.ocean && world.ocean[i]); }

  function computeRivers(world) {
    // D8 汇流：降水作为每格来水，往最低邻格流。只用于点出几条主要河系。
    const { elev, ocean, precipAnnual } = world;
    const idx = [];
    for (let i = 0; i < N; i++) if (!ocean[i]) idx.push(i);
    idx.sort((a, b) => elev[a] - elev[b]);
    const flow = new Float32Array(N);
    for (let i = 0; i < N; i++) flow[i] = ocean[i] ? 0 : Math.max(0, precipAnnual[i]);
    const downstream = new Int32Array(N).fill(-1);
    const river = new Uint8Array(N);
    for (let k = idx.length - 1; k >= 0; k--) {
      const i = idx[k];
      const y = Math.floor(i / W);
      const x = i - y * W;
      let best = i;
      let bestH = elev[i];
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          let xx = x + dx;
          const yy = y + dy;
          if (yy < 0 || yy >= H) continue;
          if (xx < 0) xx += W;
          if (xx >= W) xx -= W;
          const j = yy * W + xx;
          if (elev[j] < bestH) { bestH = elev[j]; best = j; }
        }
      }
      if (best !== i) {
        downstream[i] = best;
        flow[best] += flow[i];
      }
    }
    for (let i = 0; i < N; i++) {
      if (ocean[i]) river[i] = 0;
      else if (flow[i] > 4500) river[i] = 1;
    }
    return { river, flow };
  }

  function summarize(world, params) {
    const { ocean, elev, tempAnnual, tempJul, tempJan, precipAnnual, precipJul, precipJan, biome, ampArr } = world;
    let landShare = 0;
    let meanT = 0;
    let wetSum = 0;
    let iceShare = 0;
    let iHot = 0, iCold = 0, iWet = 0, iDry = 0, iSwing = 0;
    let tHot = -1e9, tCold = 1e9, pWet = -1, pDry = 1e9, swingMax = -1;
    let landCount = 0;
    for (let y = 0; y < H; y++) {
      const w = GEO.rowWeight[y];
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const t = tempAnnual[i] - 273.15;
        meanT += t * w;
        if (ocean[i]) wetSum += precipAnnual[i] * w;
        else {
          landShare += w;
          landCount++;
          if (t > tHot) { tHot = t; iHot = i; }
          if (t < tCold) { tCold = t; iCold = i; }
          if (precipAnnual[i] > pWet) { pWet = precipAnnual[i]; iWet = i; }
          if (precipAnnual[i] < pDry) { pDry = precipAnnual[i]; iDry = i; }
          const sw = Math.abs(tempJul[i] - tempJan[i]);
          if (sw > swingMax) { swingMax = sw; iSwing = i; }
        }
        if (t < -2) iceShare += w;
      }
    }
    // 从海洋面积中取平均；不做也没关系
    let oceanN = 0;
    let wetOcean = 0;
    for (let i = 0; i < N; i++) if (ocean[i]) { oceanN++; wetOcean += precipAnnual[i]; }
    const xy = i => {
      const y = Math.floor(i / W);
      const x = i - y * W;
      return { x, y, lon: -180 + ((x + 0.5) * 360) / W, lat: 90 - ((y + 0.5) * 180) / H };
    };
    let maxWarmAnom = 0, maxColdAnom = 0;
    if (world.currentTempAnomaly) {
      for (let i = 0; i < N; i++) {
        if (!ocean[i]) continue;
        if (world.currentTempAnomaly[i] > maxWarmAnom) maxWarmAnom = world.currentTempAnomaly[i];
        if (world.currentTempAnomaly[i] < maxColdAnom) maxColdAnom = world.currentTempAnomaly[i];
      }
    }
    return {
      meanT: meanT,
      landShare,
      iceShare,
      hot: { ...xy(iHot), t: tHot },
      cold: { ...xy(iCold), t: tCold },
      wet: { ...xy(iWet), p: pWet },
      dry: { ...xy(iDry), p: pDry },
      swing: { ...xy(iSwing), v: swingMax },
      maxWarmAnom, maxColdAnom,
      oceanMeanPrecip: oceanN ? wetOcean / oceanN : 0
    };
  }

  // ------------------------------------------------------------- main entry
  function generateWorld(userParams, seed, width = 280, height = 140) {
    configureGrid(width, height);
    const params = Object.assign({}, DEFAULTS, userParams || {});
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const rng = mulberry32(hashSeed(seed));

    const terrain = buildTerrain(params, rng);
    if (Array.isArray(userParams && userParams.mountains) && userParams.mountains.length) {
      // Optional procedural mountain belts: uplift/elevation only, then the
      // normal elevation -> ocean -> climate -> hydrology pipeline runs.
      const { applyMountainBelts } = require('./mountain_arrangement.js');
      applyMountainBelts(terrain.elev, width, height, userParams.mountains);
      for (let i = 0; i < width * height; i++) terrain.ocean[i] = terrain.elev[i] > 0 ? 0 : 1;
      terrain.mountainBelts = userParams.mountains;
    }
    const world = finishWorld(params, seed, terrain, t0);
    world.terrainSource = "seeded";
    return world;
  }

  /**
   * Real-world validation entry: use an externally supplied elevation array
   * (metres, row-major from north to south, 280 × 140) instead of the seeded
   * plate sketch. Everything after terrain — temperature, winds, monsoon,
   * currents, moisture, biomes, rivers — is the same code as generateWorld().
   * Ocean is where elevation <= 0; the `ocean` slider is ignored on this path.
   */
  function generateWorldFromElevation(userParams, seed, elevation, fineDetails = null, diag = false, width = null, height = null, lakeMask = null) {
    const params = Object.assign({}, DEFAULTS, userParams || {});
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const len = elevation && elevation.length ? elevation.length : 0;
    let gw, gh;
    if (width && height) { gw = Number(width); gh = Number(height); }
    else {
      const inferredH = Math.round(Math.sqrt(len / 2));
      if (!len || inferredH < 1 || inferredH * 2 * inferredH !== len) {
        throw new Error("generateWorldFromElevation expects a 2:1 elevation array (e.g. 280×140 or 560×280) or explicit width/height");
      }
      gw = inferredH * 2; gh = inferredH;
    }
    if (!Number.isInteger(gw) || !Number.isInteger(gh) || gw * gh !== len) throw new Error('grid width*height must equal elevation length');
    configureGrid(gw, gh);
    const elev = new Float32Array(N);
    const ocean = new Uint8Array(N);
    const lakes = lakeMask && lakeMask.length === N ? lakeMask : null;
    for (let i = 0; i < N; i++) {
      const e = Number(elevation[i]);
      if (!Number.isFinite(e)) throw new Error("elevation value " + i + " is not a finite number");
      // Vector lake polygons are inland fresh water. A lake cell is never
      // classified as saline ocean, even when its DEM is at/below sea level;
      // keep it at a small positive surface elevation for the land physics.
      if (lakes && lakes[i]) { elev[i] = Math.max(1, e); ocean[i] = 0; }
      else { elev[i] = e; ocean[i] = e <= 0 ? 1 : 0; }
    }
    const terrain = {
      elev,
      ocean,
      lakeMask: lakes ? Uint8Array.from(lakes) : null,
      plateField: new Uint8Array(N), // the plate layer is not meaningful for imported terrain
      convField: new Float32Array(N)
    };
    const world = finishWorld(params, seed, terrain, t0, fineDetails, diag);
    world.terrainSource = "imported";
    return world;
  }

  // 热力风异常：由温度纬向异常的梯度旋转得到经向/纬向风异常（参考 Geo Climate Studio）。
  // tempField 为 K；温差梯度单位 K/km；返回增量写入 outU/outV。
  function addThermalWind(tempField, outU, outV, gain) {
    if (!(gain > 0)) return;
    const ang = 35 * DEG, ca = Math.cos(ang), sa = Math.sin(ang);
    const dyKm = 111.32 * (180 / H);
    const rowMean = new Float32Array(H);
    for (let y = 0; y < H; y++) {
      let s = 0;
      for (let x = 0; x < W; x++) s += tempField[y * W + x];
      rowMean[y] = s / W;
    }
    for (let y = 0; y < H; y++) {
      const dxKm = 111.32 * Math.max(0.12, Math.cos(GEO.latRad[y])) * (360 / W);
      const ym = y === 0 ? 0 : y - 1, yp = y === H - 1 ? H - 1 : y + 1;
      const north = GEO.latDeg[y] >= 0 ? 1 : -1;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const xm = x === 0 ? W - 1 : x - 1, xp = x === W - 1 ? 0 : x + 1;
        const taL = tempField[y * W + xm] - rowMean[y];
        const taR = tempField[y * W + xp] - rowMean[y];
        const taN = tempField[ym * W + x] - rowMean[ym];
        const taS = tempField[yp * W + x] - rowMean[yp];
        const dtdx = (taR - taL) / (2 * dxKm);
        const dtdy = (taN - taS) / (2 * dyKm);
        outU[i] += gain * (dtdx * ca + dtdy * sa * north);
        outV[i] += gain * (-dtdx * sa * north + dtdy * ca);
      }
    }
  }

  function finishWorld(params, seed, terrain, t0, fineDetails = null, diag = false) {
    const { elev, ocean } = terrain;

    // 潮汐锁定与常规：两条温度/风场路径
    let tempAnnual, tempJul, tempJan, ampArr;
    let windJulU, windJulV, windJanU, windJanV, windAnnualU, windAnnualV;
    let current, currentAnomaly, currentTempAnomaly, currentWindForcing = null;
    let precipJul, precipJan, soilWetJul = null, soilWetJan = null, soilWetAnnual = null;
    let column = null;
    let monsoonFeedback = null;
    let snowCover = null, seaIce = null;
    let sstAnnualC = null, sstJanC = null, sstJulC = null, sstMonthlyC = null, mixedLayerDepth = null;
    const diagWind = diag ? { jul: null, jan: null } : null;
    const landInfluence = landInfluenceField(ocean);
    const broadLandBase = new Float32Array(N);
    for (let i = 0; i < N; i++) broadLandBase[i] = ocean[i] ? 0 : 1;
    const broadLand = diffuse(broadLandBase, 100, 0.5);
    const tJulC = new Float32Array(N);
    const tJanC = new Float32Array(N);
    const tYearC = new Float32Array(N);
    const fillTC = () => {
      for (let i = 0; i < N; i++) {
        tJulC[i] = tempJul[i] - 273.15;
        tJanC[i] = tempJan[i] - 273.15;
        tYearC[i] = tempAnnual[i] - 273.15;
      }
    };

    if (params.tidalLock) {
      const tidalT = tidalBaseTemperature(params, elev);
      const tw = tidalWind(params);
      const tidalAir = new Float32Array(H);
      for (let y = 0; y < H; y++) {
        let s = 0;
        for (let x = 0; x < W; x++) s += tidalT[y * W + x];
        tidalAir[y] = s / W - 273.15;
      }
      current = computeOceanCurrentsSM(ocean, params, tidalAir, elev, tw.u, tw.v);
      currentWindForcing = { source: 'tidal_diagnostic_wind', windRmsMs: null, solver: 'Stommel-Munk wind-stress curl, water-column scaled' };
      currentTempAnomaly = currentTemperatureEffect(current, tidalT, ocean, params);
      tempAnnual = new Float32Array(N);
      for (let i = 0; i < N; i++) tempAnnual[i] = tidalT[i] + currentTempAnomaly[i];
      tempJul = tempAnnual;
      tempJan = tempAnnual;
      ampArr = new Float32Array(N);
      windJulU = tw.u; windJulV = tw.v;
      windJanU = tw.u; windJanV = tw.v;
      windAnnualU = tw.u; windAnnualV = tw.v;
      currentAnomaly = currentTempAnomaly;
      fillTC();
      precipJul = simulatePrecipitation(params, elev, ocean, tJulC, windJulU, windJulV, true, null, 0);
      precipJan = Float32Array.from(precipJul);
    } else {
      const belt = beltWind(params);
      // 季节平移：7 月风带整体北移、1 月南移（副高脊线与热赤道一起摆动）。
      const beltShift = 2.5 * clamp(params.tilt / 23.4, 0, 1.5);
      // 冬季低纬信风使用大陆尺度宽陆地掩码（约 1500–2500 km），
      // 让近海的孟加拉湾/阿拉伯海/南海也受到大陆冬季冷却影响，而不是只作用在陆格上。
      const beltJul = beltWind(params, beltShift, 1, broadLand);
      const beltJan = beltWind(params, -beltShift, -1, broadLand);
      const baseT = baseTemperature(params, elev);
      const rowAir = new Float32Array(H);
      for (let y = 0; y < H; y++) {
        let s = 0;
        for (let x = 0; x < W; x++) s += baseT.T[y * W + x];
        rowAir[y] = s / W - 273.15;
      }
      current = computeOceanCurrentsSM(ocean, params, rowAir, elev);
      currentTempAnomaly = currentTemperatureEffect(current, baseT.T, ocean, params);
      const tempPack = buildTemperature(params, elev, ocean, currentTempAnomaly, landInfluence, broadLand);
      tempAnnual = tempPack.Tannual;
      tempJul = tempPack.tempJul;
      tempJan = tempPack.tempJan;
      ampArr = tempPack.ampArr;
      snowCover = tempPack.snowCover;
      seaIce = tempPack.seaIce;
      currentAnomaly = currentTempAnomaly;
      const slab = slabOcean(params, ocean, elev, tempPack, beltJul, beltJan);
      sstAnnualC = slab.sstAnnualC;
      mixedLayerDepth = slab.hMixField || null;
      sstJanC = slab.sstJanC;
      sstJulC = slab.sstJulC;
      sstMonthlyC = slab.sstMonthlyC;
      for (let i = 0; i < N; i++) {
        if (!ocean[i]) continue;
        tempAnnual[i] = slab.sstAnnualC[i] + 273.15;
        tempJul[i] = slab.sstJulC[i] + 273.15;
        tempJan[i] = slab.sstJanC[i] + 273.15;
        ampArr[i] = (tempJul[i] - tempJan[i]) * 0.5;
        // 与最终 SST 保持一致的简化海冰覆盖（陆面积雪仍用原字段）
        seaIce[i] = clamp((-1.5 - (tempAnnual[i] - 273.15)) / 4.5, 0, 1);
      }

      const landWeight = landTroughWeight(elev, ocean);
      const regionalLand = regionalLandField(ocean);
      const makeSeasonWind = (seasonSign, tempField, beltSeason, latentField, capture) => {
        const u = Float32Array.from(beltSeason.u);
        const v = new Float32Array(N);
        const parts = capture ? {
          troughU: new Float32Array(N), troughV: new Float32Array(N),
          plateauU: new Float32Array(N), plateauV: new Float32Array(N),
          thicknessU: new Float32Array(N), thicknessV: new Float32Array(N)
        } : null;
        itczWind(tempField, seasonSign, params, ocean, u, v);
        pressureMonsoonWind(params, elev, ocean, landWeight, seasonSign, u, v, latentField, parts);
        const thermalU = new Float32Array(N), thermalV = new Float32Array(N);
        addThermalWind(tempField, thermalU, thermalV, THERMAL_WIND_GAIN);
        for (let i = 0; i < N; i++) { u[i] += thermalU[i]; v[i] += thermalV[i]; }
        if (capture && diagWind) {
          const itczU0 = new Float32Array(N), itczV0 = new Float32Array(N);
          itczWind(tempField, seasonSign, params, ocean, itczU0, itczV0);
          const crossU = new Float32Array(N), crossV = new Float32Array(N);
          crossEquatorialWind(params, ocean, regionalLand, seasonSign, crossU, crossV);
          diagWind[seasonSign > 0 ? "jul" : "jan"] = {
            beltU: Float32Array.from(beltSeason.u), beltV: new Float32Array(N),
            itczU: itczU0, itczV: itczV0,
            troughU: parts.troughU, troughV: parts.troughV,
            plateauU: parts.plateauU, plateauV: parts.plateauV,
            thicknessU: parts.thicknessU, thicknessV: parts.thicknessV,
            thermalU, thermalV,
            crossU, crossV
          };
        }
        crossEquatorialWind(params, ocean, regionalLand, seasonSign, u, v);
        return [u, v];
      };
      // 第 1 遍：基础压力季风风场 → 降水 → 土壤湿度记忆
      const pass1Jul = makeSeasonWind(1, tempJul, beltJul, null, false);
      const pass1Jan = makeSeasonWind(-1, tempJan, beltJan, null, false);
      fillTC();
      const precip1Jul = simulatePrecipitation(params, elev, ocean, tJulC, pass1Jul[0], pass1Jul[1], false, null, 1);
      const precip1Jan = simulatePrecipitation(params, elev, ocean, tJanC, pass1Jan[0], pass1Jan[1], false, null, -1);
      soilWetJul = bucketWetness(precip1Jan, ocean);
      soilWetJan = bucketWetness(precip1Jul, ocean);
      soilWetAnnual = new Float32Array(N);
      for (let i = 0; i < N; i++) soilWetAnnual[i] = (soilWetJul[i] + soilWetJan[i]) * 0.5;
      // 第 1.5 遍：3 层气柱 + 简化 Betts–Miller 潜热/厚度加热
      const colJul = columnBettsMiller(tempJul, precip1Jul, ocean, params, 1);
      const colJan = columnBettsMiller(tempJan, precip1Jan, ocean, params, -1);
      const tColJul = new Float32Array(N);
      const tColJan = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        let a = 0, b = 0;
        for (let k = 0; k < 3; k++) {
          const w = colJul.levels[k].w;
          a += w * colJul.tLayer[k][i];
          b += w * colJan.tLayer[k][i];
        }
        tColJul[i] = a;
        tColJan[i] = b;
      }
      const tColAnn = new Float32Array(N);
      const thickJul = new Float32Array(N);
      const thickJan = new Float32Array(N);
      const dryThickJul = new Float32Array(N);
      const dryThickJan = new Float32Array(N);
      const moistThickJul = new Float32Array(N);
      const moistThickJan = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        tColAnn[i] = (tColJul[i] + tColJan[i]) * 0.5;
        thickJul[i] = tColJul[i] - tColAnn[i];
        thickJan[i] = tColJan[i] - tColAnn[i];
        const hAnn = (colJul.heating[i] + colJan.heating[i]) * 0.5;
        const moistJul = colJul.heating[i] - hAnn;
        const moistJan = colJan.heating[i] - hAnn;
        moistThickJul[i] = moistJul;
        moistThickJan[i] = moistJan;
        dryThickJul[i] = thickJul[i] - moistJul;
        dryThickJan[i] = thickJan[i] - moistJan;
      }
      column = {
        jul: colJul, jan: colJan, tColJul, tColJan,
        thicknessJul: thickJul, thicknessJan: thickJan,
        dryThicknessJul: dryThickJul, dryThicknessJan: dryThickJan,
        moistThicknessJul: moistThickJul, moistThicknessJan: moistThickJan
      };
      // 第 2 遍：把柱内对流加热反馈回气压场，并用土壤湿度修正陆面蒸发
      const pass2Jul = makeSeasonWind(1, tempJul, beltJul, { dry: dryThickJul, moist: moistThickJul }, diag);
      const pass2Jan = makeSeasonWind(-1, tempJan, beltJan, { dry: dryThickJan, moist: moistThickJan }, diag);
      windJulU = pass2Jul[0]; windJulV = pass2Jul[1];
      windJanU = pass2Jan[0]; windJanV = pass2Jan[1];
      windAnnualU = new Float32Array(N);
      windAnnualV = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        windAnnualU[i] = (windJulU[i] + windJanU[i]) * 0.5;
        windAnnualV[i] = (windJulV[i] + windJanV[i]) * 0.5;
      }
      precipJul = simulatePrecipitation(params, elev, ocean, tJulC, windJulU, windJulV, false, soilWetJul, 1);
      precipJan = simulatePrecipitation(params, elev, ocean, tJanC, windJanU, windJanV, false, soilWetJan, -1);

      // 季风湿反馈：在 pass1/pass2 之后再迭代 2 轮 wind ↔ precip ↔ column，
      // 用松弛系数和收敛判据避免湿对流正反馈震荡/吹爆。
      monsoonFeedback = {
        // Strict fixed tolerances need a somewhat stronger under-relaxation;
        // 0.06 converges on the Earth 280x140 grid in 89 passes (see history).
        passes: Number.isFinite(params.monsoonPasses) ? Math.max(2, Math.min(400, params.monsoonPasses)) : 160,
        relax: Number.isFinite(params.monsoonRelax) ? Math.max(0.002, Math.min(0.2, params.monsoonRelax)) : 0.06,
        iterations: 0, converged: false,
        maxDeltaU: 0, maxDeltaPrecip: 0, history: []
      };
      // Strict grid-independent thresholds; at least two feedback passes are
      // always required, so coarse runs cannot claim convergence after one.
      monsoonFeedback.tolU = 0.08;
      monsoonFeedback.tolPrecipRel = 0.03;
      monsoonFeedback.minIterations = 2;
      let latestColJul = colJul, latestColJan = colJan;
      let latestTColJul = tColJul, latestTColJan = tColJan;
      let latestThickJul = thickJul, latestThickJan = thickJan;
      let latestDryJul = dryThickJul, latestDryJan = dryThickJan;
      let latestMoistJul = moistThickJul, latestMoistJan = moistThickJan;
      for (let iter = 0; iter < monsoonFeedback.passes; iter++) {
        const nextColJul = columnBettsMiller(tempJul, precipJul, ocean, params, 1);
        const nextColJan = columnBettsMiller(tempJan, precipJan, ocean, params, -1);
        const nTColJul = new Float32Array(N), nTColJan = new Float32Array(N);
        const nThickJul = new Float32Array(N), nThickJan = new Float32Array(N);
        const nDryJul = new Float32Array(N), nDryJan = new Float32Array(N);
        const nMoistJul = new Float32Array(N), nMoistJan = new Float32Array(N);
        for (let i = 0; i < N; i++) {
          let a = 0, b = 0;
          for (let k = 0; k < 3; k++) {
            a += nextColJul.levels[k].w * nextColJul.tLayer[k][i];
            b += nextColJan.levels[k].w * nextColJan.tLayer[k][i];
          }
          nTColJul[i] = a; nTColJan[i] = b;
          const ann = (a + b) * 0.5;
          nThickJul[i] = a - ann; nThickJan[i] = b - ann;
          const hAnn = (nextColJul.heating[i] + nextColJan.heating[i]) * 0.5;
          const mJul = nextColJul.heating[i] - hAnn;
          const mJan = nextColJan.heating[i] - hAnn;
          nMoistJul[i] = mJul; nMoistJan[i] = mJan;
          nDryJul[i] = nThickJul[i] - mJul; nDryJan[i] = nThickJan[i] - mJan;
          const r = monsoonFeedback.relax;
          latestThickJul[i] += r * (nThickJul[i] - latestThickJul[i]);
          latestThickJan[i] += r * (nThickJan[i] - latestThickJan[i]);
          latestDryJul[i] += r * (nDryJul[i] - latestDryJul[i]);
          latestDryJan[i] += r * (nDryJan[i] - latestDryJan[i]);
          latestMoistJul[i] += r * (nMoistJul[i] - latestMoistJul[i]);
          latestMoistJan[i] += r * (nMoistJan[i] - latestMoistJan[i]);
          latestTColJul[i] = ann + latestThickJul[i];
          latestTColJan[i] = ann + latestThickJan[i];
        }
        latestColJul = nextColJul; latestColJan = nextColJan;
        const nextWindJul = makeSeasonWind(1, tempJul, beltJul, { dry: latestDryJul, moist: latestMoistJul }, diag);
        const nextWindJan = makeSeasonWind(-1, tempJan, beltJan, { dry: latestDryJan, moist: latestMoistJan }, diag);
        const nextPrecipJul = simulatePrecipitation(params, elev, ocean, tJulC, nextWindJul[0], nextWindJul[1], false, soilWetJul, 1);
        const nextPrecipJan = simulatePrecipitation(params, elev, ocean, tJanC, nextWindJan[0], nextWindJan[1], false, soilWetJan, -1);
        let maxU = 0, maxPrecipRel = 0;
        for (let i = 0; i < N; i++) {
          const du = Math.max(Math.abs(nextWindJul[0][i] - windJulU[i]), Math.abs(nextWindJul[1][i] - windJulV[i]),
            Math.abs(nextWindJan[0][i] - windJanU[i]), Math.abs(nextWindJan[1][i] - windJanV[i]));
          if (du > maxU) maxU = du;
          const dp = Math.max(Math.abs(nextPrecipJul[i] - precipJul[i]) / (Math.abs(precipJul[i]) + 100),
            Math.abs(nextPrecipJan[i] - precipJan[i]) / (Math.abs(precipJan[i]) + 100));
          if (dp > maxPrecipRel) maxPrecipRel = dp;
        }
        windJulU = nextWindJul[0]; windJulV = nextWindJul[1];
        windJanU = nextWindJan[0]; windJanV = nextWindJan[1];
        precipJul = nextPrecipJul; precipJan = nextPrecipJan;
        for (let i = 0; i < N; i++) {
          windAnnualU[i] = (windJulU[i] + windJanU[i]) * 0.5;
          windAnnualV[i] = (windJulV[i] + windJanV[i]) * 0.5;
        }
        monsoonFeedback.iterations = iter + 1;
        monsoonFeedback.maxDeltaU = maxU;
        monsoonFeedback.maxDeltaPrecip = maxPrecipRel;
        monsoonFeedback.history.push([maxU, maxPrecipRel]);
        if (iter + 1 >= monsoonFeedback.minIterations && maxU < monsoonFeedback.tolU && maxPrecipRel < monsoonFeedback.tolPrecipRel) {
          monsoonFeedback.converged = true;
          break;
        }
      }
      column = {
        jul: latestColJul, jan: latestColJan, tColJul: latestTColJul, tColJan: latestTColJan,
        thicknessJul: latestThickJul, thicknessJan: latestThickJan,
        dryThicknessJul: latestDryJul, dryThicknessJan: latestDryJan,
        moistThicknessJul: latestMoistJul, moistThicknessJan: latestMoistJan
      };
      // Drive the final Stommel-Munk currents with the simulated Jan/Jul wind
      // climatology (their annual mean), not the analytic zonal fallback.
      // The preliminary current above remains the thermal first guess; this
      // final wind-forced current is what the contract ocean fields export.
      const windDriven = computeOceanCurrentsSM(ocean, params, tYearC, elev, windAnnualU, windAnnualV);
      current = { u: windDriven.u, v: windDriven.v, upwelling: windDriven.upwelling };
      let wRms = 0, wN = 0;
      for (let i = 0; i < N; i++) if (ocean[i]) {
        wRms += windAnnualU[i] * windAnnualU[i] + windAnnualV[i] * windAnnualV[i]; wN++;
      }
      currentWindForcing = {
        source: 'final_simulated_jan_jul_wind_mean', windRmsMs: wN ? Math.sqrt(wRms / wN) : 0,
        solver: 'Stommel-Munk wind-stress curl, water-column scaled',
      };
    }

    if (!sstAnnualC) {
      sstAnnualC = new Float32Array(N);
      sstJanC = new Float32Array(N);
      sstJulC = new Float32Array(N);
      sstAnnualC.fill(NaN); sstJanC.fill(NaN); sstJulC.fill(NaN);
      for (let i = 0; i < N; i++) if (ocean[i]) {
        sstAnnualC[i] = tempAnnual[i] - 273.15;
        sstJanC[i] = tempJan[i] - 273.15;
        sstJulC[i] = tempJul[i] - 273.15;
      }
      sstMonthlyC = null;
    }

    const precipAnnual = new Float32Array(N);
    for (let i = 0; i < N; i++) precipAnnual[i] = (precipJul[i] + precipJan[i]) * 0.5;

    // Iterative radiative-convective closure (C+ refactor):
    // cloud (3-layer RH) -> radiation -> cloud radiative feedback -> update T/SST -> repeat
    // until the cloud-radiation fixed point converges. Each iteration targets
    // ΔT = radFeedbackK * cloudRadiativeForcing / 8K; the residual against already-applied
    // correction is relaxed so the global-mean temperature stays anchored.
    const cloudJul = new Float32Array(N), cloudJan = new Float32Array(N), cloudAnnual = new Float32Array(N);
    const cloudFallback = (p, tc) => clamp(0.12 + 0.63 * (1 - Math.exp(-Math.max(0, p) / 1400)) + 0.18 * clamp((tc + 8) / 28, 0, 1), 0.03, 0.96);
    const cloudOfColumn = (col, pField) => {
      const out = new Float32Array(N);
      if (!col || !col.tLayer || !col.qLayer) return out;
      for (let i = 0; i < N; i++) {
        let rh = 0, wsum = 0;
        const w = [0.45, 0.35, 0.20];
        for (let k = 0; k < 3; k++) {
          const lv = col.levels[k];
          const qs = qsatHpa(col.tLayer[k][i], lv.p);
          rh += w[k] * clamp(col.qLayer[k][i] / Math.max(1e-7, qs), 0, 1.4);
          wsum += w[k];
        }
        rh /= Math.max(1e-6, wsum);
        const rhTerm = clamp((rh - 0.78) / 0.14, 0, 1);
        const precipTerm = 1 - Math.exp(-Math.max(0, pField[i]) / 1200);
        out[i] = clamp(0.10 + 0.45 * rhTerm * rhTerm + 0.40 * precipTerm, 0.03, 0.96);
      }
      return out;
    };
    const olrAnnual = new Float32Array(N), olrJul = new Float32Array(N), olrJan = new Float32Array(N);
    const swNetAnnual = new Float32Array(N), swNetJul = new Float32Array(N), swNetJan = new Float32Array(N);
    const radOf = (tc, cloud, lat, snow, ice) => {
      const l = Math.max(0, Math.cos(lat));
      const albedo = clamp((ice > 0 ? 0.55 * ice : 0.0) + (snow > 0 ? 0.55 * snow : 0.0) + 0.16, 0.05, 0.85);
      const sw = Math.max(0, 340 * (0.65 + 0.35 * l) * (1 - albedo - 0.30 * cloud));
      const olr = 210 + 2.0 * tc - 12 * cloud;
      return [olr, sw];
    };
    const radFeedbackK = Number.isFinite(params.radFeedbackK) ? params.radFeedbackK : 0.06;
    const radIterations = Math.max(1, Math.min(8, Math.round(params.radIterations || 3)));
    const radiativeFeedback = new Float32Array(N);
    let radUsed = 0, radMaxResidual = 0, radConverged = false, cloudRef = 0.45;
    for (let radIter = 0; radIter < radIterations; radIter++) {
      // Cloud fields from the current 3-layer column (recomputed from current T/precip each pass).
      let colJulNow = column && column.jul, colJanNow = column && column.jan;
      if (radIter > 0) {
        colJulNow = columnBettsMiller(tempJul, precipJul, ocean, params, 1);
        colJanNow = columnBettsMiller(tempJan, precipJan, ocean, params, -1);
      }
      if (colJulNow && colJanNow) {
        cloudJul.set(cloudOfColumn(colJulNow, precipJul));
        cloudJan.set(cloudOfColumn(colJanNow, precipJan));
      } else {
        for (let i = 0; i < N; i++) {
          cloudJul[i] = cloudFallback(precipJul[i], tJulC[i]);
          cloudJan[i] = cloudFallback(precipJan[i], tJanC[i]);
        }
      }
      for (let i = 0; i < N; i++) cloudAnnual[i] = (cloudJul[i] + cloudJan[i]) * 0.5;
      // Radiation diagnostics for the current cloud/T state.
      for (let y = 0; y < H; y++) {
        const la = GEO.latDeg[y];
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const [oA, sA] = radOf(tYearC[i], cloudAnnual[i], la, snowCover ? snowCover[i] : 0, seaIce ? seaIce[i] : 0);
          const [oJ, sJ] = radOf(tJulC[i], cloudJul[i], la, snowCover ? snowCover[i] : 0, seaIce ? seaIce[i] : 0);
          const [oN, sN] = radOf(tJanC[i], cloudJan[i], la, snowCover ? snowCover[i] : 0, seaIce ? seaIce[i] : 0);
          olrAnnual[i] = oA; swNetAnnual[i] = sA;
          olrJul[i] = oJ; swNetJul[i] = sJ;
          olrJan[i] = oN; swNetJan[i] = sN;
        }
      }
      // Global-mean cloud reference (zero-mean radiative anomaly).
      let cw = 0, csum = 0;
      for (let y = 0; y < H; y++) {
        const w = Math.max(0.05, Math.cos(GEO.latRad[y]));
        for (let x = 0; x < W; x++) { csum += w * cloudAnnual[y * W + x]; cw += w; }
      }
      cloudRef = csum / Math.max(1e-9, cw);
      let maxResidual = 0;
      for (let y = 0; y < H; y++) {
        const l = Math.max(0, Math.cos(GEO.latRad[y]));
        const swSens = 340 * (0.65 + 0.35 * l) * 0.30;
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const cloudA = cloudAnnual[i] - cloudRef;
          const netCloud = (-12 - swSens) * cloudA;
          let target = radFeedbackK * netCloud / 8.0;
          if (ocean[i]) target *= 0.5;
          target = clamp(target, -1.8, 1.8);
          let dT = clamp(target - radiativeFeedback[i], -0.6, 0.6);
          if (Math.abs(dT) < 1e-6) continue;
          radiativeFeedback[i] += dT;
          tYearC[i] += dT; tJulC[i] += dT; tJanC[i] += dT;
          tempAnnual[i] += dT; tempJul[i] += dT; tempJan[i] += dT;
          if (ocean[i]) {
            if (Number.isFinite(sstAnnualC[i])) sstAnnualC[i] += dT;
            if (Number.isFinite(sstJanC[i])) sstJanC[i] += dT;
            if (Number.isFinite(sstJulC[i])) sstJulC[i] += dT;
            if (sstMonthlyC) for (let m = 0; m < 12; m++) if (Number.isFinite(sstMonthlyC[m][i])) sstMonthlyC[m][i] += dT;
            if (seaIce) seaIce[i] = clamp((-1.5 - (sstAnnualC[i])) / 4.5, 0, 1);
          }
          if (Math.abs(dT) > maxResidual) maxResidual = Math.abs(dT);
        }
      }
      radUsed = radIter + 1; radMaxResidual = maxResidual;
      if (maxResidual < 0.005) { radConverged = true; break; }
    }
    const radiation = { olrAnnual, olrJul, olrJan, swNetAnnual, swNetJul, swNetJan };
    const radiativeBalance = { iterations: radUsed, maxResidual: radMaxResidual, converged: radConverged, radFeedbackK, cloudRef };

    // 12-month harmonic reconstruction of the 2-season physical state (ocean uses slab SST monthly).
    // Peel-30 classification is applied to these 12 monthly fields, not to an ad-hoc 3-value formula.
    const tempMonthlyC = Array.from({ length: 12 }, () => new Float32Array(N));
    const precipMonthlyC = Array.from({ length: 12 }, () => new Float32Array(N));
    for (let i = 0; i < N; i++) {
      const ampT = (tJulC[i] - tJanC[i]) * 0.5;
      const ampP = (precipJul[i] - precipJan[i]) * 0.5;
      for (let m = 0; m < 12; m++) {
        const c = Math.cos(2 * Math.PI * (m - 6) / 12);
        let tv = tYearC[i] + ampT * c;
        if (ocean[i] && sstMonthlyC && sstMonthlyC[m] && Number.isFinite(sstMonthlyC[m][i])) tv = sstMonthlyC[m][i];
        tempMonthlyC[m][i] = tv;
        precipMonthlyC[m][i] = Math.max(0, precipAnnual[i] / 12 + (ampP / 12) * c);
      }
    }

    const world = {
      seed,
      params,
      W, H,
      N,
      elev, ocean, lakeMask: terrain.lakeMask || new Uint8Array(N), biome: null,
      tempAnnual: new Float32Array(N),
      tempJul, tempJan,
      tempAnnualC: tYearC, tempJulC: tJulC, tempJanC: tJanC,
      precipAnnual, precipJul, precipJan,
      tempMonthlyC, precipMonthlyC,
      cloudAnnual, cloudJul, cloudJan,
      radiation,
      radiativeFeedback,
      radiativeBalance,
      soilWetJul, soilWetJan, soilWetAnnual,
      column,
      windAnnualU, windAnnualV, windJulU, windJulV, windJanU, windJanV,
      currentU: current.u, currentV: current.v, upwelling: current.upwelling || new Float32Array(N),
      currentWindForcing,
      currentTempAnomaly,
      landInfluence, ampArr, latDeg: GEO.latDeg,
      snowCover, seaIce,
      sstAnnualC, sstJanC, sstJulC, sstMonthlyC,
      mixedLayerDepth,
      windCirculation: { itczTaper: params.itczTaper ?? 2.4, ferrelAmp: params.ferrelAmp ?? 0.0 },
      monsoonFeedback,
      plateField: terrain.plateField, convField: terrain.convField
    };
    for (let i = 0; i < N; i++) world.tempAnnual[i] = tempAnnual[i];
    world.biome = classifyBiomes(world, params);
    const rivers = computeRivers(world);
    world.river = rivers.river;
    world.flow = rivers.flow;
    applyRiverSalinityCoupling(world);
    world.stats = summarize(world, params);
    world.properties = inspectWorld(world, params);
    if (diag) world.diag = { wind: diagWind };
    world.elapsedMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    return world;
  }

  // some derived prose helpers used by the app but kept here for deterministic tests
  function inspectWorld(world) {
    const s = world.stats;
    const p = world.params;
    const fmt = (n, d = 0) => Number(n).toFixed(d);
    let seasonDiff = 0;
    let seasonI = 0;
    for (let i = 0; i < N; i++) {
      if (world.ocean[i]) continue;
      const d = world.precipJul[i] - world.precipJan[i];
      if (d > seasonDiff) { seasonDiff = d; seasonI = i; }
    }
    return {
      monsoonRain: seasonDiff
    };
  }

  function explainCell(world, i, seasonName) {
    // seasonName: 'annual' | 'jul' | 'jan'
    // The read-only --explain path reconstructs a sparse world without
    // running generateWorld(), so use the world's grid instead of module W/H.
    const Wd = world.W || W, Hd = world.H || H;
    const y = Math.floor(i / Wd);
    const x = i - y * Wd;
    const lat = GEO.latDeg[y];
    const out = [];
    const ocean = world.ocean[i] === 1;
    const elev = world.elev[i];
    let t = world.tempAnnualC[i];
    let pr = world.precipAnnual[i];
    let uu = world.windAnnualU[i], vv = world.windAnnualV[i];
    if (seasonName === "jul") { t = world.tempJulC[i]; pr = world.precipJul[i]; uu = world.windJulU[i]; vv = world.windJulV[i]; }
    if (seasonName === "jan") { t = world.tempJanC[i]; pr = world.precipJan[i]; uu = world.windJanU[i]; vv = world.windJanV[i]; }
    if (ocean) {
      out.push(`海面 · 水深 ${Math.round(-elev)} m`);
      if (world.currentTempAnomaly[i] > 0.4) out.push(`暖流经过，沿岸增温约 +${fmt1(world.currentTempAnomaly[i])} °C`);
      else if (world.currentTempAnomaly[i] < -0.4) out.push(`寒流经过，沿岸降温约 ${fmt1(world.currentTempAnomaly[i])} °C`);
      if (t < -2) out.push("海冰封住海面");
    } else {
      out.push(`陆地 · 海拔 ${Math.round(elev)} m`);
      const xm = x === 0 ? Wd - 1 : x - 1;
      const xp = x === Wd - 1 ? 0 : x + 1;
      const ym = y > 0 ? y - 1 : y;
      const yp = y < Hd - 1 ? y + 1 : y;
      const dE = (world.elev[yp * Wd + x] - world.elev[ym * Wd + x]) / 2;
      const dN = (world.elev[ym * Wd + x] - world.elev[yp * Wd + x]) / 2;
      const dX = (world.elev[y * Wd + xp] - world.elev[y * Wd + xm]) / 2;
      const uphill = uu * dX + vv * dN;
      if (uphill > 0.6 && pr > 350) out.push("迎风坡：水汽被地形抬升，雨下得勤");
      else if (uphill < -0.6 && pr < 500) out.push("背风坡：雨影让这里偏干");
      if (!world.params.tidalLock) {
        if (t < -15) out.push("极寒");
        else if (t > 30) out.push("酷热");
      }
      if (pr < 200 && Math.abs(lat) < 38 && Math.abs(lat) > 12 && !world.params.tidalLock) out.push("副热带下沉带，干旱少雨");
      if (Math.abs(lat) < 12 && pr > 900) out.push("赤道辐合带，对流旺盛");
      if (seasonName === "jul" && world.precipJul[i] - world.precipJan[i] > 250) out.push("此时正值季风雨季");
      if (seasonName === "jan" && world.precipJan[i] - world.precipJul[i] > 250) out.push("此时正值季风雨季");
    }
    return out;
  }

  function fmt1(v) {
    return (v >= 0 ? "+" : "") + Number(v).toFixed(1);
  }

  // ------------------------------------------------------------- local zoom
  // 把一格粗格拆成 n×n 子格：高程用邻格双线性插值 + 随种子确定的山脊噪声重构，
  // 均值对齐粗格；温度按同一递减率从粗格基准下推；降水按局地迎风坡/背风坡重分配。
  // 仅用于局部放大镜的示意细化，不代表真实的 1 km 级 DEM；海洋格返回 null。
  function subgridCell(world, x, y, n = 24, fixedElev = null, alignMean = true) {
    n = Math.max(4, Math.min(48, Math.round(n)));
    const xi = ((Math.round(x) % W) + W) % W;
    const yi = clamp(Math.round(y), 0, H - 1);
    const idx = yi * W + xi;
    if (world.ocean[idx]) return null;

    const wrapX = (xx) => ((xx % W) + W) % W;
    const clampY = (yy) => Math.max(0, Math.min(H - 1, yy));
    const coarseElev = world.elev[idx];
    const params = world.params || DEFAULTS;

    // 局部起伏决定子格细节的幅度
    let lo = Infinity, hi = -Infinity;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const z = world.elev[clampY(yi + dy) * W + wrapX(xi + dx)];
        if (z > 0) { lo = Math.min(lo, z); hi = Math.max(hi, z); }
      }
    }
    if (!Number.isFinite(lo)) { lo = coarseElev; hi = coarseElev; }
    const elev = new Float32Array(n * n);
    if (fixedElev && fixedElev.length === n * n) {
      // 真实 DEM / 用户编辑的 24×24 子格：直接采用，只保留陆地格下限。
      for (let k = 0; k < n * n; k++) elev[k] = Math.max(5, Number(fixedElev[k]) || 5);
    } else {
      const relief = Math.max(0, hi - lo);
      const amp = clamp(relief * 0.9 + Math.max(0, coarseElev) * 0.06, 12, 1150);
      const noise = new Perlin(mulberry32(hashSeed(String(world.seed) + "|subgrid")));
      const base = new Float32Array(n * n);
      const bump = new Float32Array(n * n);
      for (let sy = 0; sy < n; sy++) {
        for (let sx = 0; sx < n; sx++) {
          const u = (sx + 0.5) / n;
          const v = (sy + 0.5) / n;
          const gx = xi + u - 0.5;
          const gy = yi + v - 0.5;
          const x0 = Math.floor(gx);
          const y0 = Math.floor(gy);
          const fx = gx - x0;
          const fy = gy - y0;
          const xa = wrapX(x0), xb = wrapX(x0 + 1);
          const ya = clampY(y0), yb = clampY(y0 + 1);
          const z00 = world.elev[ya * W + xa], z10 = world.elev[ya * W + xb];
          const z01 = world.elev[yb * W + xa], z11 = world.elev[yb * W + xb];
          const b = (z00 * (1 - fx) + z10 * fx) * (1 - fy) + (z01 * (1 - fx) + z11 * fx) * fy;
          const lon = (-180 + ((xi + u) * 360) / W) * DEG;
          const lat = (90 - ((yi + v) * 180) / H) * DEG;
          const cl = Math.cos(lat);
          const nv = fbm(noise, cl * Math.cos(lon) * 115, cl * Math.sin(lon) * 115, Math.sin(lat) * 115, 4, 2.05, 0.5);
          const k = sy * n + sx;
          base[k] = b;
          bump[k] = 1 - 2 * Math.abs(nv); // 山脊状：峰尖、谷宽
        }
      }
      let mb = 0;
      for (let k = 0; k < n * n; k++) mb += bump[k];
      mb /= n * n;
      for (let k = 0; k < n * n; k++) elev[k] = base[k] + (bump[k] - mb) * amp;
    }
    // 默认让子格均值对齐粗格高程（真实 DEM 或用户编辑预览时可关闭）。
    if (alignMean) {
      for (let pass = 0; pass < 2; pass++) {
        let mean = 0;
        for (let k = 0; k < n * n; k++) mean += elev[k];
        mean /= n * n;
        const delta = coarseElev - mean;
        for (let k = 0; k < n * n; k++) elev[k] = Math.max(5, elev[k] + delta);
      }
    }

    const lapse = 6.5 * Math.pow(Math.max(0.2, params.gravity), 0.85) * Math.pow(Math.max(0.2, params.pressure), 0.1);
    const tempAnnual = new Float32Array(n * n);
    const tempJul = new Float32Array(n * n);
    const tempJan = new Float32Array(n * n);
    for (let k = 0; k < n * n; k++) {
      const dz = (elev[k] - coarseElev) / 1000;
      const off = -lapse * dz;
      tempAnnual[k] = world.tempAnnualC[idx] + off;
      tempJul[k] = world.tempJulC[idx] + off;
      tempJan[k] = world.tempJanC[idx] + off;
    }

    function sampleLocal(arr, fx, fy) {
      const ax = Math.max(0, Math.min(n - 1 - 1e-6, fx));
      const ay = Math.max(0, Math.min(n - 1 - 1e-6, fy));
      const x0 = Math.floor(ax), y0 = Math.floor(ay);
      const tx = ax - x0, ty = ay - y0;
      const x1 = Math.min(n - 1, x0 + 1), y1 = Math.min(n - 1, y0 + 1);
      const a = arr[y0 * n + x0] * (1 - tx) + arr[y0 * n + x1] * tx;
      const b = arr[y1 * n + x0] * (1 - tx) + arr[y1 * n + x1] * tx;
      return a * (1 - ty) + b * ty;
    }

    const precipAnnual = new Float32Array(n * n);
    const precipJul = new Float32Array(n * n);
    const precipJan = new Float32Array(n * n);
    for (const [arr, uu, vv, pp] of [
      [world.precipAnnual, world.windAnnualU, world.windAnnualV, precipAnnual],
      [world.precipJul, world.windJulU, world.windJulV, precipJul],
      [world.precipJan, world.windJanU, world.windJanV, precipJan]
    ]) {
      const u0 = uu[idx], v0 = vv[idx];
      const sp = Math.hypot(u0, v0);
      const factor = new Float32Array(n * n);
      let fsum = 0;
      for (let sy = 0; sy < n; sy++) {
        for (let sx = 0; sx < n; sx++) {
          const k = sy * n + sx;
          let f = 1;
          if (sp > 0.2) {
            // 网格 y 向南；沿风的逆方向取上风点
            const fx = sx - (u0 / sp) * 1.7;
            const fy = sy + (v0 / sp) * 1.7;
            const zUp = sampleLocal(elev, fx, fy);
            f = clamp(1 + (elev[k] - zUp) * 0.0007, 0.25, 2.5);
          }
          factor[k] = f;
          fsum += f;
        }
      }
      const fm = fsum / (n * n) || 1;
      for (let k = 0; k < n * n; k++) pp[k] = arr[idx] * (factor[k] / fm);
    }

    return {
      x: xi, y: yi, n,
      coarseElev,
      elev, tempAnnual, tempJul, tempJan, precipAnnual, precipJul, precipJan,
      localKm: (111.32 * 180 / H) * Math.cos(GEO.latRad[yi])
    };
  }

  const api = {
    DEFAULTS, BIOMES,
    generateWorld, generateWorldFromElevation, explainCell, hashSeed, subgridCell
  };
  Object.defineProperties(api, {
    W: { enumerable: true, get: () => W },
    H: { enumerable: true, get: () => H },
    N: { enumerable: true, get: () => N },
    _internals: {
      enumerable: true,
      get: () => ({ Perlin, fbm, diffuse, bilinear, GEO, meanBaseTemperature })
    }
  });
  return api;
});
