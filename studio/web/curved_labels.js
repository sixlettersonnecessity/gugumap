/* studio/web/curved_labels.js
 * 弧形弯曲地名与河山标注引擎（XUZHI-LABELS-001）
 * ---------------------------------------------------------------------------
 * 由交付件《弧形弯曲地名与河山标注引擎》演示页"第一部分：可独立拆出的组件"
 * 干净拆分而来：只保留 Catmull-Rom 平滑 / 弧长表 / 等弧长排字 / 防倒字 /
 * 碰撞避让 / 光晕纯函数与 CurvedLabelLayer 核心类。
 * 不含演示底图、右侧控制台、硬编码假地名；零外部依赖、纯离线、classic script
 * （node --check 可校验，无构建步骤）。
 *
 * 导出：window.StudioCurvedLabels = { CurvedLabelLayer, catmullRom, arcTable,
 *                                     pointAt, PRESETS, VERSION }
 *
 * 相机契约（供 studio 真实相机矩阵映射）：
 *   camera = {
 *     project: (x, y) => ({x, y}),  // 世界坐标 -> 屏幕 CSS 像素（studio 传入）
 *     zoom: number                  // 相对适应窗口的缩放倍率（用于 min_zoom 判定）
 *     scale/x/y                     // 未提供 project 时的回退相机（演示模型）
 *   }
 */
(function (global) {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 纯函数：Catmull-Rom 平滑 / 弧长表 / 等弧长取点
   * ------------------------------------------------------------------ */

  /** Catmull-Rom 平滑采样（闭合可选），返回密集折线 */
  function catmullRom(pts, perSeg, closed) {
    const n = pts.length;
    if (n < 2) return pts.slice();
    if (n === 2) {
      const out = [];
      for (let i = 0; i <= perSeg; i++) {
        const t = i / perSeg;
        out.push({
          x: pts[0].x + (pts[1].x - pts[0].x) * t,
          y: pts[0].y + (pts[1].y - pts[0].y) * t
        });
      }
      return out;
    }
    const out = [];
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const p0 = pts[closed ? (i - 1 + n) % n : Math.max(i - 1, 0)];
      const p1 = pts[i];
      const p2 = pts[(i + 1) % n];
      const p3 = pts[closed ? (i + 2) % n : Math.min(i + 2, n - 1)];
      for (let j = 0; j < perSeg; j++) {
        const t = j / perSeg, t2 = t * t, t3 = t2 * t;
        out.push({
          x: 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
          y: 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3)
        });
      }
    }
    out.push(closed ? { x: out[0].x, y: out[0].y } : { x: pts[n - 1].x, y: pts[n - 1].y });
    return out;
  }

  /** 弧长表 */
  function arcTable(samples) {
    const cum = new Float64Array(samples.length);
    for (let i = 1; i < samples.length; i++)
      cum[i] = cum[i - 1] + Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y);
    return cum;
  }

  /** 等弧长取点（二分），返回位置与单位切线 */
  function pointAt(samples, cum, s) {
    const L = cum[cum.length - 1];
    s = Math.max(0, Math.min(L, s));
    let lo = 0, hi = cum.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid; else hi = mid;
    }
    const span = (cum[hi] - cum[lo]) || 1;
    const t = (s - cum[lo]) / span;
    const a = samples[lo], b = samples[hi];
    let tx = b.x - a.x, ty = b.y - a.y;
    const tl = Math.hypot(tx, ty) || 1;
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, tx: tx / tl, ty: ty / tl };
  }

  const PRESETS = ['empire', 'region', 'river', 'mountain', 'strait', 'city'];

  /* ------------------------------------------------------------------ *
   * CurvedLabelLayer
   * ------------------------------------------------------------------ */
  class CurvedLabelLayer {
    constructor(opts) {
      this.o = Object.assign({
        theme: 'light',          // 'light' | 'dark'
        showSubtext: true,
        collisionEnabled: true,
        globalScale: 1,          // 屏幕字号倍率
        tracking: 1,             // 字距张力倍率
        halo: 1,                 // 光晕强度倍率
        padding: 4,              // 碰撞盒安全边距（屏幕 px）
        fadeRate: 14,            // alpha 缓动速率（1/s）：过渡在 ~300ms 内收敛
        debug: false,
        instant: false,          // true：直接按目标 alpha 绘制（PNG 导出 / headless 截图）
        iconsEnabled: true,      // 古典舆图图标绘制开关（XUZHI-ICONS-001）
        iconSize: 18             // 图标屏幕恒定尺寸（16–22px）
      }, opts || {});
      this.labels = [];
      this.flipCount = 0;        // 本帧防倒字纠正次数
      this.visibleCount = 0;
      this.hoverId = null;
      this._transitioning = false; // 存在 |alpha-target| > 0.01 的过渡标签
      this._mw = new Map();      // 字宽缓存：font|char -> 100px 字号下的宽度
      this._lastT = 0;
      this._mc = document.createElement('canvas').getContext('2d');

      /* 出版级预设：字号 / 字重 / 字族 / 字距(em) / 副标比例 / 斜体 / 副标大写 */
      this.presets = {
        empire:   { size: 34, weight: 700, family: 'serif', track: .38, subRatio: .40, subTrack: .30, italic: false, subUpper: true },
        region:   { size: 21, weight: 600, family: 'serif', track: .22, subRatio: .50, subTrack: .22, italic: false, subUpper: true },
        river:    { size: 16, weight: 500, family: 'serif', track: .12, subRatio: .55, subTrack: .14, italic: true,  subUpper: true },
        mountain: { size: 18, weight: 600, family: 'serif', track: .30, subRatio: .50, subTrack: .24, italic: false, subUpper: true },
        strait:   { size: 17, weight: 600, family: 'serif', track: .26, subRatio: .52, subTrack: .20, italic: true,  subUpper: true },
        city:     { size: 15, weight: 600, family: 'sans',  track: .06, subRatio: .55, subTrack: .14, italic: false, subUpper: true }
      };
      this.fonts = {
        serif: 'Georgia,"Times New Roman","Songti SC","STSong","SimSun",serif',
        sans: '"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif'
      };
      /* 双主题墨色：任何地形上靠光晕保证锐利 */
      this.inks = {
        light: { empire: '#7a2e1f', region: '#4a3a26', river: '#2b6f9e', mountain: '#6b4a2f',
                 strait: '#2a7f86', city: '#3a3128', halo: 'rgba(252,249,242,0.92)',
                 debug: 'rgba(163,59,46,0.55)', hover: '#b0713a' },
        dark:  { empire: '#e8c07a', region: '#d8cdb8', river: '#7fc4e8', mountain: '#c9a075',
                 strait: '#7fd4d0', city: '#e6eef4', halo: 'rgba(8,14,20,0.88)',
                 debug: 'rgba(111,192,232,0.55)', hover: '#e0a468' }
      };
    }

    setOptions(patch) { Object.assign(this.o, patch); }

    /** 归一化：preset/type、min_zoom/minZoom、points（>=2 弧形，==1 点标注） */
    setLabels(list) {
      this.labels = (list || []).map(l => {
        const c = Object.assign({}, l);
        c.type = c.preset || c.type || 'region';
        c.priority = Number(c.priority) || 0;
        c.minZoom = (c.minZoom !== undefined && c.minZoom !== null)
          ? Number(c.minZoom)
          : (c.min_zoom !== undefined && c.min_zoom !== null ? Number(c.min_zoom) : 1);
        if (!isFinite(c.minZoom) || c.minZoom <= 0) c.minZoom = 1;
        /* 图标类型：未指定 = undefined（由调用方按来源取默认）；null = 显式不要图标 */
        c.icon = Object.prototype.hasOwnProperty.call(c, 'icon')
          ? (c.icon === null ? null : (String(c.icon || '').trim() || null))
          : undefined;
        c._a = 0; c._target = 0; c._boxes = [];
        const pts = Array.isArray(c.points) ? c.points : [];
        if (pts.length >= 2) {
          c._world = catmullRom(pts.map(p => ({ x: p.x, y: p.y })), 16, false);
          c._scr = new Float64Array(c._world.length * 2);
          c._cum = new Float64Array(c._world.length);
          c._samples = new Array(c._world.length);
        } else if (pts.length === 1) {
          c._pt = { x: pts[0].x, y: pts[0].y };
        } else if (c.x !== undefined && c.y !== undefined) {
          c._pt = { x: c.x, y: c.y };
        }
        return c;
      });
      /* 优先级降序：帝国 > 区域 > 河山 > 城镇 */
      this.labels.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    }

    /** 100px 字号下的字宽缓存 */
    _charW(font, ch) {
      const key = font + '|' + ch;
      let w = this._mw.get(key);
      if (w === undefined) {
        this._mc.font = font.replace(/[\d.]+px/, '100px');
        w = this._mc.measureText(ch).width;
        this._mw.set(key, w);
      }
      return w;
    }
    _font(p, size, italic) {
      return (italic ? 'italic ' : '') + p.weight + ' ' + size.toFixed(2) + 'px ' + this.fonts[p.family];
    }

    /** 点标注的古典图标信息（层级渐显 + 屏幕恒定尺寸 16–22px）；无可用图标返回 null */
    _iconOf(l, zoom) {
      if (!this.o.iconsEnabled) return null;
      const key = l.icon;
      if (!key) return null;
      const R = (typeof window !== 'undefined' && window.StudioIconRenderer) || null;
      if (!R || typeof R.getIcon !== 'function') return null;
      const px = Math.max(16, Math.min(22, Math.round(this.o.iconSize || 18)));
      if (!R.getIcon(key, this.o.theme, px)) return null;
      const a = typeof R.tierAlpha === 'function' ? R.tierAlpha(key, zoom) : 1;
      if (!(a > 0.02)) return null;
      return { key: key, px: px, alpha: a };
    }

    /** 舒适字距求解：弧长富余则展开字距，不足则按比例缩字号 */
    _layout(chars, widths, size, L, baseTrack) {
      const n = chars.length;
      let sumW = widths.reduce((a, b) => a + b, 0);
      let natural = sumW + baseTrack * (n - 1);
      const avail = L * 0.86;
      let s = size, track = baseTrack;
      if (natural > avail && natural > 0) {
        s = size * Math.max(0.62, avail / natural);
        sumW *= s / size; track = baseTrack * s / size;
        natural = sumW + track * (n - 1);
      } else if (n > 1) {
        const extra = (avail - natural) / (n - 1);
        track = baseTrack + Math.max(0, Math.min(extra, size * 1.1 * this.o.tracking));
      }
      const total = sumW + track * (n - 1);
      const start = Math.max(L * 0.04, (L - total) / 2);
      return { size: s, track, total, start, sumW };
    }

    /** 是否仍有 |alpha-target| > 0.01 的过渡标签（稳态判定用） */
    get transitioning() { return this._transitioning === true; }

    /** 立即收敛所有 alpha（过渡结束 / 导出即时绘制） */
    snapAlpha() {
      for (const l of this.labels) l._a = l._target;
      this._transitioning = false;
    }

    draw(ctx, width, height, camera) {
      const o = this.o, cam = camera || {};
      const proj = typeof cam.project === 'function' ? cam.project : null;
      const s = cam.scale || 1;
      const ox = width / 2 - (cam.x || 0) * s;
      const oy = height / 2 - (cam.y || 0) * s;
      const zoom = (cam.zoom !== undefined && cam.zoom !== null) ? cam.zoom : s;
      const ink = this.inks[o.theme] || this.inks.light;
      const now = performance.now();
      const dt = this._lastT ? Math.min(0.1, (now - this._lastT) / 1000) : 0.016;
      this._lastT = now;
      this.flipCount = 0;
      const P = (p) => {
        if (proj) { const r = proj(p.x, p.y); return { x: r.x, y: r.y }; }
        return { x: p.x * s + ox, y: p.y * s + oy };
      };

      /* --- 1) 屏幕空间弧长 + 防倒字 + 可见性目标 --- */
      for (const l of this.labels) {
        const p = this.presets[l.type] || this.presets.region;
        l._p = p;
        if (l._world) {
          const w = l._world, scr = l._scr, samples = l._samples;
          for (let i = 0; i < w.length; i++) {
            const sp = P(w[i]);
            scr[i * 2] = sp.x; scr[i * 2 + 1] = sp.y;
            samples[i] = { x: sp.x, y: sp.y };
          }
          const cum = l._cum; cum[0] = 0;
          for (let i = 1; i < w.length; i++)
            cum[i] = cum[i - 1] + Math.hypot(scr[i * 2] - scr[(i - 1) * 2], scr[i * 2 + 1] - scr[(i - 1) * 2 + 1]);
          const L = cum[w.length - 1];
          /* 防倒字：中点切线自右向左 -> 反转；近垂直时保证自上而下 */
          const mid = pointAt(samples, cum, L / 2);
          let flip = mid.tx < -1e-4 || (Math.abs(mid.tx) < 0.35 * Math.abs(mid.ty) && mid.ty < 0);
          if (flip) {
            this.flipCount++;
            const rev = new Float64Array(scr.length);
            for (let i = 0; i < w.length; i++) {
              rev[i * 2] = scr[(w.length - 1 - i) * 2];
              rev[i * 2 + 1] = scr[(w.length - 1 - i) * 2 + 1];
              samples[i] = { x: rev[i * 2], y: rev[i * 2 + 1] };
            }
            l._scr = rev; l._scrRev = true;
            cum[0] = 0;
            for (let i = 1; i < w.length; i++)
              cum[i] = cum[i - 1] + Math.hypot(rev[i * 2] - rev[(i - 1) * 2], rev[i * 2 + 1] - rev[(i - 1) * 2 + 1]);
          } else l._scrRev = false;
          l._L = L;
        }
        /* 离屏剔除：屏幕包围盒完全在画布外的标注跳过布局与碰撞（深缩放性能护栏） */
        const M = 140;
        let culled = false;
        if (l._world) {
          let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
          const scr = l._scr;
          for (let i = 0; i < scr.length / 2; i++) {
            const x = scr[i * 2], y = scr[i * 2 + 1];
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
          }
          l._bbox = { x0: minX, y0: minY, x1: maxX, y1: maxY };
          culled = maxX < -M || minX > width + M || maxY < -M || minY > height + M;
        } else if (l._pt) {
          const sp = P(l._pt);
          l._ptScreen = sp;
          l._bbox = { x0: sp.x, y0: sp.y, x1: sp.x, y1: sp.y };
          culled = sp.x < -M || sp.x > width + M || sp.y < -M || sp.y > height + M;
        }
        l._culled = culled;
        let target = (zoom >= (l.minZoom || 1)) ? 1 : 0;
        if (l._world && l._L < 34) target = 0;
        if (culled) target = 0;
        l._target = target;
      }

      /* --- 2) 碰撞 acceptance（优先级降序，逐字旋转盒 AABB） --- */
      const accepted = [];
      const pad = o.padding;
      const overlaps = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
      for (const l of this.labels) {
        l._boxes.length = 0;
        if (l._target <= 0) { continue; }
        const p = l._p;
        const size = (l.size || p.size) * o.globalScale;
        const boxes = [];
        if (l._world) {
          const scr = l._scr, cum = l._cum, samples = l._samples;
          const chars = Array.from(l.text || '');
          const font = this._font(p, size, p.italic);
          const widths = chars.map(c => this._charW(font, c) * size / 100);
          const lay = this._layout(chars, widths, size, l._L, p.track * size * this.o.tracking);
          l._lay = lay; l._chars = chars; l._widths = widths;
          let acc = lay.start;
          for (let i = 0; i < chars.length; i++) {
            const w = widths[i] * (lay.size / size);
            const pt = pointAt(samples, cum, acc + w / 2);
            acc += w + lay.track;
            const ang = Math.atan2(pt.ty, pt.tx);
            const hw = w / 2 + pad, hh = lay.size * 0.62 + pad;
            const cx = Math.abs(Math.cos(ang)), sy = Math.abs(Math.sin(ang));
            const ex = hw * cx + hh * sy, ey = hw * sy + hh * cx;
            boxes.push({ x0: pt.x - ex, y0: pt.y - ey, x1: pt.x + ex, y1: pt.y + ey, cx: pt.x, cy: pt.y, ang, w, ch: chars[i] });
          }
          /* 副标盒（沿法线偏移的第二行） */
          if (o.showSubtext && l.subtext) {
            const ss = lay.size * p.subRatio;
            const sfont = this._font(p, ss, false);
            const schars = Array.from(p.subUpper ? String(l.subtext).toUpperCase() : String(l.subtext));
            const sw = schars.map(c => this._charW(sfont, c) * ss / 100);
            const slay = this._layout(schars, sw, ss, l._L, p.subTrack * ss * this.o.tracking);
            l._slay = slay; l._schars = schars; l._sw = sw;
            let sa = slay.start;
            const off = lay.size * 0.78 + ss * 0.5;
            for (let i = 0; i < schars.length; i++) {
              const w = sw[i] * (slay.size / ss);
              const pt = pointAt(samples, cum, sa + w / 2);
              sa += w + slay.track;
              const nx = -pt.ty, ny = pt.tx;
              const cx = pt.x + nx * off, cy = pt.y + ny * off;
              const hw = w / 2 + pad, hh = slay.size * 0.62 + pad;
              const ang = Math.atan2(pt.ty, pt.tx);
              const ca = Math.abs(Math.cos(ang)), sa2 = Math.abs(Math.sin(ang));
              boxes.push({ x0: cx - hw * ca - hh * sa2, y0: cy - hw * sa2 - hh * ca, x1: cx + hw * ca + hh * sa2, y1: cy + hw * sa2 + hh * ca, sub: true });
            }
          }
        } else if (l._pt) {
          const sp = l._ptScreen || P(l._pt);
          const cx = sp.x, cy = sp.y;
          const font = this._font(p, size, false);
          const tw = Array.from(l.text || '').reduce((a, c) => a + this._charW(font, c), 0) * size / 100;
          const subW = (o.showSubtext && l.subtext)
            ? Array.from(String(l.subtext).toUpperCase()).reduce((a, c) => a + this._charW(this._font(p, size * p.subRatio, false), c), 0) * size * p.subRatio / 100 : 0;
          const bw = Math.max(tw, subW);
          /* 古典舆图图标（可选）：与地名共用同一碰撞体系，图标盒随文字盒一起参与避让 */
          const ic = this._iconOf(l, zoom);
          l._icon = ic;
          const icHalf = ic ? ic.px / 2 : 0;
          const tx = cx + (ic ? icHalf + 3 : 11);
          l._tx = tx;
          const yTop = cy - Math.max(size * 0.7, icHalf) - pad;
          const yBot = cy + Math.max(size * (o.showSubtext && l.subtext ? 1.35 : 0.7), icHalf) + pad;
          boxes.push({ x0: cx + (ic ? -icHalf : -7) - pad, y0: yTop, x1: tx + bw + pad, y1: yBot });
          l._cx = cx; l._cy = cy; l._tw = tw;
        }
        l._boxes = boxes;
        if (o.collisionEnabled) {
          let blocked = false;
          for (const b of boxes) {
            for (const a of accepted) { if (overlaps(a, b)) { blocked = true; break; } }
            if (blocked) break;
          }
          if (blocked) { l._target = 0; continue; }
        }
        accepted.push(...boxes);
      }

      /* --- 3) alpha 缓动 + 绘制（优先级升序 -> 高优先级压顶） --- */
      ctx.save();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round'; ctx.miterLimit = 2;
      let visible = 0;
      let transitioning = false;
      const order = this.labels.slice().reverse();
      for (const l of order) {
        const goal = l._target;
        if (o.instant) l._a = goal;
        else l._a += (goal - l._a) * Math.min(1, dt * o.fadeRate);
        if (Math.abs(l._a - goal) > 0.01) transitioning = true;
        if (goal > 0.5) visible++;
        if (l._a < 0.02) continue;
        const p = l._p, inkC = ink[l.type] || ink.region;
        const hovered = this.hoverId === l.id;
        const alpha = l._a;
        const haloW = (2.4 + 2.4 * o.halo) * Math.max(0.8, Math.min(1.7, (l.size || p.size) * o.globalScale / 18));
        if (l._world) {
          const samples = l._samples, cum = l._cum, lay = l._lay;
          ctx.font = this._font(p, lay.size, p.italic);
          let acc = lay.start;
          for (let i = 0; i < l._chars.length; i++) {
            const b = l._boxes[i];
            const w = b.w;
            ctx.save();
            ctx.translate(b.cx, b.cy); ctx.rotate(b.ang);
            ctx.globalAlpha = alpha * 0.92;
            if (hovered) { ctx.strokeStyle = ink.hover; ctx.lineWidth = haloW + 3; ctx.strokeText(b.ch, 0, 0); }
            ctx.strokeStyle = ink.halo; ctx.lineWidth = haloW; ctx.strokeText(b.ch, 0, 0);
            ctx.globalAlpha = alpha;
            ctx.fillStyle = inkC; ctx.fillText(b.ch, 0, 0);
            ctx.restore();
            acc += w + lay.track;
          }
          if (o.showSubtext && l.subtext && l._slay) {
            const slay = l._slay, ss = slay.size;
            ctx.font = this._font(p, ss, false);
            const off = lay.size * 0.78 + ss * 0.5;
            let sa = slay.start;
            for (let i = 0; i < l._schars.length; i++) {
              const w = l._sw[i] * (slay.size / ss);
              const pt = pointAt(samples, cum, sa + w / 2);
              sa += w + slay.track;
              const ang = Math.atan2(pt.ty, pt.tx);
              ctx.save();
              ctx.translate(pt.x - pt.ty * off, pt.y + pt.tx * off); ctx.rotate(ang);
              ctx.globalAlpha = alpha * 0.8;
              ctx.strokeStyle = ink.halo; ctx.lineWidth = haloW * 0.7; ctx.strokeText(l._schars[i], 0, 0);
              ctx.globalAlpha = alpha * 0.9;
              ctx.fillStyle = inkC; ctx.fillText(l._schars[i], 0, 0);
              ctx.restore();
            }
          }
        } else {
          const size = (l.size || p.size) * o.globalScale;
          const cx = l._cx, cy = l._cy;
          const ic = l._icon;
          if (ic) {
            /* 古典图标替代小圆点：主题色 + 炭黑细晕；离屏位图未就绪则本帧回落旧圆点（就绪后仅重绘一次） */
            const R = (typeof window !== 'undefined' && window.StudioIconRenderer) || null;
            let drewIcon = false;
            if (R) drewIcon = R.drawIcon(ctx, ic.key, o.theme, ic.px, cx, cy, alpha * ic.alpha);
            if (!drewIcon) {
              ctx.globalAlpha = alpha;
              ctx.fillStyle = inkC; ctx.strokeStyle = ink.halo; ctx.lineWidth = haloW * 0.8;
              ctx.beginPath();
              ctx.arc(cx, cy, (l.priority >= 70 ? 4.2 : 3.2) * Math.max(.8, o.globalScale), 0, 6.2832);
              ctx.stroke(); ctx.fill();
            }
          } else {
            ctx.globalAlpha = alpha;
            ctx.fillStyle = inkC; ctx.strokeStyle = ink.halo; ctx.lineWidth = haloW * 0.8;
            ctx.beginPath();
            if (l.capital) {
              const r = 6.5 * Math.max(.8, o.globalScale);
              ctx.moveTo(cx, cy - r); ctx.lineTo(cx + r * 0.28, cy - r * 0.28); ctx.lineTo(cx + r, cy);
              ctx.lineTo(cx + r * 0.28, cy + r * 0.28); ctx.lineTo(cx, cy + r); ctx.lineTo(cx - r * 0.28, cy + r * 0.28);
              ctx.lineTo(cx - r, cy); ctx.lineTo(cx - r * 0.28, cy - r * 0.28); ctx.closePath();
            } else {
              ctx.arc(cx, cy, (l.priority >= 70 ? 4.2 : 3.2) * Math.max(.8, o.globalScale), 0, 6.2832);
            }
            ctx.stroke(); ctx.fill();
          }
          ctx.font = this._font(p, size, false);
          ctx.textAlign = 'left';
          const tx = (l._tx !== undefined) ? l._tx : (cx + 11);
          if (hovered) { ctx.globalAlpha = alpha * 0.9; ctx.strokeStyle = ink.hover; ctx.lineWidth = haloW + 3; ctx.strokeText(l.text, tx, cy); }
          ctx.globalAlpha = alpha * 0.92; ctx.strokeStyle = ink.halo; ctx.lineWidth = haloW; ctx.strokeText(l.text, tx, cy);
          ctx.globalAlpha = alpha; ctx.fillStyle = inkC; ctx.fillText(l.text, tx, cy);
          if (o.showSubtext && l.subtext) {
            const ss = size * p.subRatio;
            ctx.font = this._font(p, ss, false);
            ctx.globalAlpha = alpha * 0.85; ctx.strokeStyle = ink.halo; ctx.lineWidth = haloW * 0.7;
            ctx.strokeText(String(l.subtext).toUpperCase(), tx, cy + size * 0.85);
            ctx.globalAlpha = alpha * 0.9; ctx.fillStyle = inkC;
            ctx.fillText(String(l.subtext).toUpperCase(), tx, cy + size * 0.85);
          }
          ctx.textAlign = 'center';
        }
      }
      this.visibleCount = visible;
      this._transitioning = transitioning;

      /* --- 4) 检视图：样条路径 + 碰撞盒 --- */
      if (o.debug) {
        ctx.globalAlpha = 0.9;
        ctx.strokeStyle = ink.debug; ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        for (const l of this.labels) {
          if (l._world) {
            const scr = l._scr;
            ctx.beginPath();
            ctx.moveTo(scr[0], scr[1]);
            for (let i = 1; i < scr.length / 2; i++) ctx.lineTo(scr[i * 2], scr[i * 2 + 1]);
            ctx.stroke();
          }
          ctx.setLineDash([]);
          for (const b of l._boxes) {
            ctx.globalAlpha = l._target > 0 ? 0.55 : 0.18;
            ctx.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
          }
          ctx.setLineDash([5, 4]);
        }
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    /** 可见标注的外接矩形（每条一个 AABB），供图标避让使用 */
    acceptedBounds() {
      const out = [];
      for (const l of this.labels) {
        if (!(l._target > 0) || !l._boxes || !l._boxes.length) continue;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const b of l._boxes) {
          if (b.x0 < x0) x0 = b.x0;
          if (b.x1 > x1) x1 = b.x1;
          if (b.y0 < y0) y0 = b.y0;
          if (b.y1 > y1) y1 = b.y1;
        }
        out.push({ id: l.id, x0: x0, y0: y0, x1: x1, y1: y1 });
      }
      return out;
    }

    /** 屏幕坐标命中测试 -> 返回最高优先级命中标注 */
    hitTest(mx, my) {
      for (const l of this.labels) {
        if (l._a < 0.5) continue;
        for (const b of l._boxes) {
          if (mx >= b.x0 && mx <= b.x1 && my >= b.y0 && my <= b.y1) return l;
        }
      }
      return null;
    }
  }

  const api = { CurvedLabelLayer, catmullRom, arcTable, pointAt, PRESETS, VERSION: '1.0.0' };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.StudioCurvedLabels = api;
})(typeof window !== 'undefined' ? window : globalThis);
