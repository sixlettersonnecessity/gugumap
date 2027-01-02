/* GEO ATLAS STUDIO · 卫星云雾叠加层（SatelliteCloudLayer）
 *
 * 来源：D:\TRPG\格罗斯\satellite_clouds_demo.html —— 仅拆出核心组件类与其
 * 零依赖工具函数（mulberry32 / PeriodicNoise / FBM / smoothstep / mod），
 * demo 页的测试控制台 HTML / 地形烘焙 / HUD 一概未搬入。
 *
 * 特性：程序化周期性 fBM + Domain Warp 无缝贴图、行星三条风带、双层视差、
 * 冷蓝灰云影、Zoom Fade、半分辨率内部缓冲。零外部依赖、纯离线。
 *
 * 与 demo 的两处最小扩展（供编辑器相机 / 光照联动）：
 *   1. options.shadowDir —— 云影偏移方向，默认东南（{x:0.7071,y:0.7071}），
 *      编辑器按太阳方位角实时改写；
 *   2. camera.zoom —— Zoom Fade 使用的缩放指标（缺省回退 camera.scale），
 *      编辑器传入"相对适应窗口的缩放倍率"，与 demo 的 6×→12× 语义一致。
 */
(function (global) {
  'use strict';

  /** 确定性伪随机数发生器（同一 seed → 同一云系） */
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  /**
   * 周期性值噪声：格点按 period 取模回绕，
   * 保证任意整数倍频率采样下贴图四边无缝。
   */
  class PeriodicNoise {
    constructor(rand, period) {
      this.p = period;
      this.g = new Float32Array(period * period);
      for (let i = 0; i < this.g.length; i++) this.g[i] = rand();
    }
    /** x,y 为格点坐标（可越界，内部回绕） */
    noise(x, y) {
      const p = this.p, g = this.g;
      const xi = Math.floor(x), yi = Math.floor(y);
      const fx = x - xi, fy = y - yi;
      const x0 = ((xi % p) + p) % p, y0 = ((yi % p) + p) % p;
      const x1 = (x0 + 1) % p, y1 = (y0 + 1) % p;
      // 五次插值（quintic），比 smoothstep 更平滑，避免格点棱线
      const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
      const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
      const a = g[y0 * p + x0], b = g[y0 * p + x1];
      const c = g[y1 * p + x0], d = g[y1 * p + x1];
      return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
    }
  }

  /** 分形布朗运动：倍频程叠加，每层周期翻倍 → 整体无缝 */
  class FBM {
    constructor(rand, basePeriod, octaves, gain) {
      this.base = basePeriod;
      this.gain = gain || 0.55;
      this.layers = [];
      for (let i = 0; i < octaves; i++) this.layers.push(new PeriodicNoise(rand, basePeriod << i));
    }
    /** u,v ∈ [0,1)，返回 0..1 */
    sample(u, v) {
      let sum = 0, amp = 1, norm = 0, f = this.base;
      for (let i = 0; i < this.layers.length; i++) {
        sum += amp * this.layers[i].noise(u * f, v * f);
        norm += amp; amp *= this.gain; f *= 2;
      }
      return sum / norm;
    }
  }

  function smoothstep(a, b, x) {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  }
  function mod(x, m) { return ((x % m) + m) % m; }

  /* ══════════════════════════════════════════════════════════════════
     SatelliteCloudLayer —— 卫星风飘动云雾叠加层
     ------------------------------------------------------------------
     用法：
       const clouds = new SatelliteCloudLayer({ seed: 20270102 });
       clouds.resize(cssWidth, cssHeight);
       // 每帧（背景画完之后）：
       clouds.draw(ctx, cssWidth, cssHeight, { x: camX, y: camY, scale: zoom });
     API：
       setOptions({opacity,speed,coverage,windEnabled,shadowEnabled,zoomFade,
                   shadowStrength,cirrusAmount,parallax,quality,shadowDir})
       pause() / resume() / resize(w,h) / reseed(seed)
     ══════════════════════════════════════════════════════════════════ */
  class SatelliteCloudLayer {

    constructor(opts) {
      this.o = Object.assign({
        seed: 20270102,
        tile: 512,            // 噪声贴图边长（px）
        quality: 0.5,         // 内部缓冲分辨率倍率
        opacity: 0.9,         // 整体不透明度
        coverage: 0.55,       // 云量 0..1
        speed: 1,             // 风速倍率
        windEnabled: true,    // 风带环流开关
        shadowEnabled: true,  // 云影开关
        shadowStrength: 0.7,  // 云影浓度
        cirrusAmount: 0.8,    // 高层卷云密度
        parallax: 1,          // 双层视差强度倍率
        zoomFade: true,       // 放大自动淡出
        fadeStart: 6,         // 淡出起始缩放
        fadeEnd: 12,          // 完全淡出缩放
        // 扩展 1：云影偏移方向（单位向量）。默认东南，对应 315° 西北阳光。
        shadowDir: { x: 0.7071, y: 0.7071 }
      }, opts || {});

      this.paused = false;
      this.lastFade = 1;
      this._lastT = 0;
      this._lutDirty = true;
      this._patDirty = true;

      // 两条风层配置：世界尺寸 / 基础风速 / 视差系数 / 云影高度偏移
      this.layers = [
        { name: 'low', worldTile: 980, baseSpeed: 16, par: 1.06, shadowOff: 16, shadowA: 0.46, alpha: 1.00 },
        { name: 'high', worldTile: 720, baseSpeed: 30, par: 1.16, shadowOff: 34, shadowA: 0.30, alpha: 0.85 }
      ];
      // 三条纬度风带：方向（世界坐标，+x 为东）与遮罩渐变停靠点
      this.bands = [
        { dir: { x: 1, y: 0.16 }, stops: [[0, 1], [0.30, 1], [0.40, 0], [1, 0]] },      // 北半球西风带 →
        { dir: { x: -1, y: 0.00 }, stops: [[0, 0], [0.30, 0], [0.40, 1], [0.60, 1], [0.70, 0], [1, 0]] }, // 信风带 ←
        { dir: { x: 1, y: -0.16 }, stops: [[0, 0], [0.60, 0], [0.70, 1], [1, 1]] }       // 南半球西风带 →
      ];
      // 每层 × 每带的累计风偏移（世界 px）
      this.wind = this.layers.map(() => this.bands.map(() => ({ x: 0, y: 0 })));

      const mk = () => document.createElement('canvas');
      this.tiles = [mk(), mk()];               // 烘焙后的 RGBA 无缝贴图
      this.fields = [null, null];              // 灰度噪声场（Uint8）
      this.bufs = [mk(), mk()];                // 每帧合成的层缓冲
      this.scratch = mk();                     // 共用临时画布（风带拼接 / 云影着色）
      this.masks = [mk(), mk(), mk()];         // 风带羽化遮罩（4×H 拉伸使用）
      this.W = 0; this.H = 0; this.cssW = 0; this.cssH = 0;

      this._bakeFields(this.o.seed);
      this.resize(2, 2);
    }

    /* ---------- 噪声场烘焙（仅初始化 / reseed 时执行） ---------- */
    _bakeFields(seed) {
      const N = this.o.tile;
      const rand = mulberry32(seed);
      const warpA = new FBM(rand, 4, 3);
      const warpB = new FBM(rand, 4, 3);
      const cumF = new FBM(rand, 4, 5, 0.55);   // 积云主体
      const cirF = new FBM(rand, 4, 5, 0.52);   // 卷云主体
      const strF = new FBM(rand, 4, 4, 0.55);   // 卷云丝缕（纵向高频 → 水平拉伸）

      const low = new Uint8Array(N * N), high = new Uint8Array(N * N);
      for (let y = 0; y < N; y++) {
        const v = y / N;
        for (let x = 0; x < N; x++) {
          const u = x / N, i = y * N + x;
          // Domain Warp：扭曲场本身也是周期噪声 → 扭曲后依旧无缝
          const wx = warpA.sample(u, v) - 0.5;
          const wy = warpB.sample(u, v) - 0.5;
          // 底层积云：中等扭曲 + 横向拉伸（纵向频率×2，整数倍保证无缝）
          const cu = u + 0.18 * wx, cv = v + 0.18 * wy;
          const c = cumF.sample(cu, cv * 2);
          low[i] = Math.max(0, Math.min(255, Math.round(c * 255)));
          // 高层卷云：更强漩涡扭曲 + 丝缕场混合 → 羽状卷云带 / 气旋勾卷
          const hu = u + 0.28 * wx, hv = v + 0.28 * wy;
          const m = cirF.sample(hu, hv);
          const s = strF.sample(hu, hv * 3);
          const h = Math.pow(0.5 * m + 0.5 * s, 1.35);
          high[i] = Math.max(0, Math.min(255, Math.round(h * 255)));
        }
      }
      this.fields = [low, high];
      this._lutDirty = true;
    }

    /* ---------- 云量 LUT：灰度场 → RGBA 贴图（coverage 变化时重刷） ---------- */
    _rebuildTiles() {
      const N = this.o.tile, cov = this.o.coverage;
      // 云量越高 → 阈值越低 → 更多噪声区域成云
      const cfg = [
        { t: 0.80 - 0.54 * cov, soft: 0.20, r0: 236, g0: 242, b0: 250, aMax: 255 }, // 积云：边缘略清晰
        { t: 0.74 - 0.52 * cov, soft: 0.36, r0: 220, g0: 233, b0: 250, aMax: 235 }  // 卷云：宽羽化更轻薄
      ];
      for (let l = 0; l < 2; l++) {
        const { t, soft, r0, g0, b0, aMax } = cfg[l];
        const lut = new Uint8ClampedArray(1024);
        for (let v = 0; v < 256; v++) {
          const a = smoothstep(t, t + soft, v / 255);
          lut[v * 4] = r0 + (255 - r0) * a;
          lut[v * 4 + 1] = g0 + (255 - g0) * a;
          lut[v * 4 + 2] = b0 + (255 - b0) * a;
          lut[v * 4 + 3] = a * aMax;
        }
        const tile = this.tiles[l];
        tile.width = tile.height = N;
        const tctx = tile.getContext('2d');
        const img = tctx.createImageData(N, N);
        const d = img.data, f = this.fields[l];
        for (let i = 0; i < f.length; i++) {
          const s = f[i] * 4, o = i * 4;
          d[o] = lut[s]; d[o + 1] = lut[s + 1]; d[o + 2] = lut[s + 2]; d[o + 3] = lut[s + 3];
        }
        tctx.putImageData(img, 0, 0);
      }
      this._lutDirty = false;
      this._patDirty = true;
    }

    /* ---------- 尺寸 / 画质 ---------- */
    resize(w, h) {
      this.cssW = Math.max(1, w); this.cssH = Math.max(1, h);
      const q = this.o.quality;
      this.W = Math.max(4, Math.round(this.cssW * q));
      this.H = Math.max(4, Math.round(this.cssH * q));
      for (const b of this.bufs) { b.width = this.W; b.height = this.H; }
      this.scratch.width = this.W; this.scratch.height = this.H;
      // 风带羽化遮罩：宽 4px 即可，绘制时横向拉伸
      for (let b = 0; b < 3; b++) {
        const m = this.masks[b];
        m.width = 4; m.height = this.H;
        const mc = m.getContext('2d');
        const g = mc.createLinearGradient(0, 0, 0, this.H);
        for (const [pos, a] of this.bands[b].stops) g.addColorStop(pos, 'rgba(255,255,255,' + a + ')');
        mc.fillStyle = g; mc.fillRect(0, 0, 4, this.H);
      }
      this._patDirty = true;
    }

    /* ---------- 参数 ---------- */
    setOptions(patch) {
      patch = patch || {};
      const needLUT = ('coverage' in patch) && patch.coverage !== this.o.coverage;
      const needResize = ('quality' in patch) && patch.quality !== this.o.quality;
      Object.assign(this.o, patch);
      if (needLUT) this._lutDirty = true;
      if (needResize) this.resize(this.cssW, this.cssH);
    }
    pause() { this.paused = true; }
    resume() { this.paused = false; this._lastT = 0; }
    reseed(seed) {
      this._bakeFields(seed === undefined ? (Math.random() * 1e9) | 0 : seed);
    }

    /* ---------- 每帧绘制（叠加调用，不清空目标画布） ---------- */
    draw(ctx, width, height, camera) {
      if (this._lutDirty) this._rebuildTiles();
      if (width !== this.cssW || height !== this.cssH) this.resize(width, height);
      const o = this.o, W = this.W, H = this.H, q = o.quality;
      const cam = camera || { x: 0, y: 0, scale: 1 };
      const s = Math.max(0.05, cam.scale || 1);

      // 时间推进（暂停时仍渲染，方便调参即时预览）
      const now = performance.now();
      let dt = this._lastT ? Math.min(0.1, (now - this._lastT) / 1000) : 0;
      this._lastT = now;
      if (this.paused || !o.windEnabled) dt = 0;
      for (let l = 0; l < 2; l++) {
        const sp = this.layers[l].baseSpeed * o.speed * dt;
        for (let b = 0; b < 3; b++) {
          this.wind[l][b].x += this.bands[b].dir.x * sp;
          this.wind[l][b].y += this.bands[b].dir.y * sp;
        }
      }

      // Zoom Fade：编辑器传入相对缩放倍率 camera.zoom，缺省回退 camera.scale
      const zMetric = (cam.zoom === undefined || cam.zoom === null) ? s : Math.max(0.05, cam.zoom);
      const fade = o.zoomFade ? 1 - smoothstep(o.fadeStart, o.fadeEnd, zMetric) : 1;
      this.lastFade = fade;
      const masterA = o.opacity * fade;
      if (masterA < 0.004) return;

      const sctx = this.scratch.getContext('2d');
      if (this._patDirty) {
        this.pats = this.tiles.map(t => sctx.createPattern(t, 'repeat'));
        this._patDirty = false;
      }

      /* --- 逐层 × 逐风带：pattern 平移 + 遮罩羽化拼接 --- */
      for (let l = 0; l < 2; l++) {
        const L = this.layers[l];
        const bctx = this.bufs[l].getContext('2d');
        bctx.clearRect(0, 0, W, H);
        const a = (L.worldTile * s * q) / o.tile;       // 贴图 → 缓冲的缩放
        const span = a * o.tile;
        const par = 1 + (L.par - 1) * o.parallax;       // 镜头视差系数
        for (let b = 0; b < 3; b++) {
          const px = mod((-cam.x * par + this.wind[l][b].x) * s * q, span);
          const py = mod((-cam.y * par + this.wind[l][b].y) * s * q, span);
          sctx.setTransform(1, 0, 0, 1, 0, 0);
          sctx.globalCompositeOperation = 'source-over';
          sctx.clearRect(0, 0, W, H);
          sctx.setTransform(a, 0, 0, a, px, py);
          sctx.fillStyle = this.pats[l];
          sctx.fillRect(-px / a, -py / a, W / a + 2, H / a + 2);
          sctx.setTransform(1, 0, 0, 1, 0, 0);
          sctx.globalCompositeOperation = 'destination-in';
          sctx.drawImage(this.masks[b], 0, 0, W, H);
          sctx.globalCompositeOperation = 'source-over';
          bctx.drawImage(this.scratch, 0, 0);
        }
        // 日照染色：西北暖亮 → 东南冷暗，呼应 315° 阳光
        const g = bctx.createLinearGradient(0, 0, W, H);
        g.addColorStop(0, 'rgba(255,248,235,0.13)');
        g.addColorStop(1, 'rgba(70,110,165,0.10)');
        bctx.globalCompositeOperation = 'source-atop';
        bctx.fillStyle = g; bctx.fillRect(0, 0, W, H);
        bctx.globalCompositeOperation = 'source-over';
      }

      /* --- 合成到目标：低层云影 → 低层云 → 高层云影 → 高层云 --- */
      const dir = o.shadowDir || { x: 0.7071, y: 0.7071 };
      const dlen = Math.max(1e-6, Math.hypot(dir.x, dir.y));
      const dx = dir.x / dlen, dy = dir.y / dlen;
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      for (let l = 0; l < 2; l++) {
        const L = this.layers[l];
        const layerA = masterA * L.alpha * (l === 1 ? o.cirrusAmount : 1);
        if (layerA < 0.004) continue;
        if (o.shadowEnabled && o.shadowStrength > 0.01) {
          // 冷蓝灰云影：source-in 单色化后按光照方向偏移
          sctx.setTransform(1, 0, 0, 1, 0, 0);
          sctx.globalCompositeOperation = 'source-over';
          sctx.clearRect(0, 0, W, H);
          sctx.drawImage(this.bufs[l], 0, 0);
          sctx.globalCompositeOperation = 'source-in';
          sctx.fillStyle = '#16304e';
          sctx.fillRect(0, 0, W, H);
          sctx.globalCompositeOperation = 'source-over';
          const off = Math.min(46, Math.max(5, L.shadowOff * Math.sqrt(s)));
          ctx.globalAlpha = layerA * L.shadowA * o.shadowStrength;
          ctx.drawImage(this.scratch, dx * off, dy * off, this.cssW, this.cssH);
        }
        ctx.globalAlpha = layerA;
        ctx.drawImage(this.bufs[l], 0, 0, this.cssW, this.cssH);
      }
      ctx.restore();
    }
  }

  global.StudioClouds = {
    SatelliteCloudLayer: SatelliteCloudLayer,
    mulberry32: mulberry32,
    PeriodicNoise: PeriodicNoise,
    FBM: FBM
  };
})(window);
