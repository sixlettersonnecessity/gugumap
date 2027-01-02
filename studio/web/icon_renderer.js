/* studio/web/icon_renderer.js
 * 古典舆图 SVG 图标 / 装饰套件的离屏光栅缓存（XUZHI-ICONS-001）
 * ---------------------------------------------------------------------------
 * 把 ATLAS_ICONS / ATLAS_DECOR 的内联 SVG（currentColor 着色）按主题色烘成
 * 离屏位图：data:image/svg+xml -> Image，完全离线、零外网请求、零构建。
 *
 * 纪律：
 *   · 缓存键 = kind|key|theme|px|scale，Map + LRU 淘汰（上限 MAX_CACHE）；
 *   · 每张位图只在 onload 回调里发一次「就绪」通知，通知按宏任务合并，
 *     订阅方最多触发一次重绘 —— 绝不开启连续 rAF 轮询；
 *   · 亮 / 暗底各用各的缓存（theme 进入键），切换皮肤自动换用对应缓存。
 *
 * 导出：window.StudioIconRenderer
 */
(function (global) {
  'use strict';

  /* 主题配色
   *   暗底：象牙 #f0dfba / 古金 #d9b46c + 深炭黑细描边 #141a24
   *   亮底：墨褐 #2a241d / #3e352a + 浅纸白微晕 #fcf9f2
   */
  var THEMES = {
    dark:  { ink: '#f0dfba', accent: '#d9b46c', rim: '#141a24', rimAlpha: 0.95 },
    light: { ink: '#2a241d', accent: '#3e352a', rim: '#fcf9f2', rimAlpha: 0.92 }
  };

  var ICON_KEYS = ['capital', 'city', 'town', 'port', 'fort', 'temple', 'nomad',
                   'pass', 'mine', 'lumber', 'farm', 'battle', 'disaster', 'bookmark'];
  var DECOR_KEYS = ['compass_rose', 'diamond_divider', 'corner_ornament', 'cartouche_frame'];

  /* 缩放感知密度分层：层级 1 常显；层级 2 在 [1.8, 3.0] 渐显；层级 3 在 [3.5, 4.2] 渐显 */
  var TIERS = {
    capital: 1, city: 1, bookmark: 1,
    town: 2, port: 2, fort: 2,
    temple: 3, nomad: 3, pass: 3, mine: 3, lumber: 3, farm: 3, battle: 3, disaster: 3
  };
  var TIER_FADE = { 2: [1.8, 3.0], 3: [3.5, 4.2] };

  var MAX_CACHE = 320;
  var cache = new Map();      /* cacheKey -> entry */
  var icons = null;           /* ATLAS_ICONS */
  var decor = null;           /* ATLAS_DECOR */
  var listeners = [];         /* 就绪回调（位图加载完成 -> 触发一次重绘） */
  var waiters = [];          /* ensure* 的 Promise 等待者 */
  var notifyTimer = null;     /* 通知合并计时器 */
  var SCALE = 1;              /* 位图超采样倍数（= 设备像素比） */

  function themeOf(theme) { return THEMES[theme] || THEMES.dark; }

  /** 设置位图超采样倍数（HiDPI 下位图更锐利；变化时清缓存） */
  function setScale(s) {
    var v = Number(s);
    if (!isFinite(v) || v < 1) v = 1;
    if (v > 3) v = 3;
    if (v === SCALE) return SCALE;
    SCALE = v;
    cache.clear();
    return SCALE;
  }
  function scale() { return SCALE; }

  /** 图标层级在给定缩放下的可见度（0..1 的渐显系数） */
  function tierAlpha(key, zoom) {
    var t = TIERS[key];
    if (!t) return 0;
    if (t <= 1) return 1;
    var w = TIER_FADE[t];
    if (!w) return 1;
    var z = Number(zoom);
    if (!isFinite(z)) z = 1;
    if (z <= w[0]) return 0;
    if (z >= w[1]) return 1;
    return (z - w[0]) / (w[1] - w[0]);
  }

  /** currentColor -> 具体颜色（其余 SVG 原样保留） */
  function themedSvg(svg, color) {
    return String(svg).split('currentColor').join(color);
  }

  /** 内联 SVG -> 离线 data URL（不产生任何网络请求） */
  function dataUrl(svg) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  /** 按 viewBox 比例注入 width/height，保证位图有确定尺寸 */
  function sizedSvg(svg, pxW) {
    var vb = /viewBox="([\d.\-\s]+)"/.exec(svg);
    var ratio = 1;
    if (vb) {
      var nums = vb[1].trim().split(/[\s,]+/).map(Number);
      if (nums.length === 4 && nums[2] > 0) ratio = nums[3] / nums[2];
    }
    var w = Math.max(1, Math.round(pxW));
    var h = Math.max(1, Math.round(w * ratio));
    var s = String(svg);
    if (/\swidth=/.test(s)) s = s.replace(/\swidth="[^"]*"/, ' width="' + w + '"');
    else s = s.replace(/<svg/, '<svg width="' + w + '"');
    if (/\sheight=/.test(s)) s = s.replace(/\sheight="[^"]*"/, ' height="' + h + '"');
    else s = s.replace(/<svg/, '<svg height="' + h + '"');
    return { svg: s, w: w, h: h };
  }

  function flush() {
    notifyTimer = null;
    /* 订阅者常驻：每个「位图就绪批次」各回调一次（订阅方自行合并为 1 次重绘） */
    var ls = listeners.slice();
    for (var i = 0; i < ls.length; i++) {
      try { ls[i](); } catch (e) { /* ignore */ }
    }
    var ws = waiters.slice();
    waiters.length = 0;
    for (var j = 0; j < ws.length; j++) {
      try { ws[j](); } catch (e2) { /* ignore */ }
    }
  }

  /** 通知合并：同一批 onload 只触发一次订阅回调（一次重绘），杜绝连续空转 */
  function notify() {
    if (notifyTimer !== null) return;
    notifyTimer = setTimeout(flush, 0);
  }

  function evict() {
    while (cache.size > MAX_CACHE) {
      var oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }

  /** 生成一张位图；加载完成时只发一次通知（无 rAF 轮询） */
  function raster(svg, pxW) {
    var sized = sizedSvg(svg, pxW);
    var img = new Image();
    img.decoding = 'async';
    img.src = dataUrl(sized.svg);
    return { img: img, w: sized.w, h: sized.h, loaded: false };
  }

  /** 位图条目：fill = 墨色剪影；rim = 同形描边版（放大铺底即成细描边 / 微晕） */
  function makeEntry(kind, key, theme, pxW, svg, withRim) {
    var c = themeOf(theme);
    var e = { kind: kind, key: key, theme: theme, px: pxW, loaded: false, fill: null, rim: null, w: 0, h: 0 };
    e.fill = raster(themedSvg(svg, c.ink), pxW);
    e.w = e.fill.w; e.h = e.fill.h;
    var pending = 1;
    e.fill.img.onload = function () {
      e.fill.loaded = true;
      if (--pending === 0) { e.loaded = true; notify(); }
    };
    if (withRim) {
      e.rim = raster(themedSvg(svg, c.rim), pxW);
      pending++;
      e.rim.img.onload = function () {
        e.rim.loaded = true;
        if (--pending === 0) { e.loaded = true; notify(); }
      };
    }
    return e;
  }

  function cacheKey(kind, key, theme, px) {
    return kind + '|' + key + '|' + theme + '|' + px + '|' + SCALE;
  }

  /** 取图标位图条目（未加载完成时 loaded=false，调用方自行回退） */
  function getIcon(key, theme, px) {
    if (!icons || !Object.prototype.hasOwnProperty.call(icons, key)) return null;
    px = Math.max(8, Math.min(72, Math.round(px || 18)));
    var ck = cacheKey('icon', key, theme, px);
    var e = cache.get(ck);
    if (e) { cache.delete(ck); cache.set(ck, e); return e; }
    e = makeEntry('icon', key, theme, px * SCALE, icons[key], true);
    cache.set(ck, e);
    evict();
    return e;
  }

  /** 取装饰位图条目（铭牌框 / 罗盘等） */
  function getDecor(key, theme, pxW) {
    if (!decor || !Object.prototype.hasOwnProperty.call(decor, key)) return null;
    pxW = Math.max(8, Math.min(1200, Math.round(pxW || 120)));
    var ck = cacheKey('decor', key, theme, pxW);
    var e = cache.get(ck);
    if (e) { cache.delete(ck); cache.set(ck, e); return e; }
    e = makeEntry('decor', key, theme, pxW * SCALE, decor[key], false);
    cache.set(ck, e);
    evict();
    return e;
  }

  /** 原始 SVG 字符串（供 DOM 内联使用，CSS color 即可换主题） */
  function getSvg(key) {
    if (icons && Object.prototype.hasOwnProperty.call(icons, key)) return icons[key];
    if (decor && Object.prototype.hasOwnProperty.call(decor, key)) return decor[key];
    return null;
  }

  /** 等待某条目加载完成（导出铭牌用） */
  function ensure(kind, key, theme, px) {
    var e = kind === 'decor' ? getDecor(key, theme, px) : getIcon(key, theme, px);
    if (!e) return Promise.resolve(null);
    if (e.loaded) return Promise.resolve(e);
    return new Promise(function (resolve) {
      waiters.push(function () { resolve(e); });
    });
  }

  /** 预热导出用装饰（铭牌 + 罗盘），就绪后仅触发一次重绘 */
  function warmDecor(theme, px) {
    return Promise.all([
      ensure('decor', 'compass_rose', theme, 120),
      ensure('decor', 'cartouche_frame', theme, px || 320)
    ]);
  }

  /** 在 ctx 上以中心点绘制图标（炭黑细描边垫底 + 主体色），返回是否绘制成功 */
  function drawIcon(ctx, key, theme, px, cx, cy, alpha) {
    var e = getIcon(key, theme, px);
    if (!e || !e.loaded || !ctx) return false;
    var a = (alpha === undefined || alpha === null) ? 1 : Number(alpha);
    if (!isFinite(a) || a <= 0.01) return false;
    var w = e.w, h = e.h;
    var c = themeOf(theme);
    var pad = Math.max(1, w * 0.09);
    ctx.save();
    if (e.rim && e.rim.loaded) {
      ctx.globalAlpha = a * c.rimAlpha;
      ctx.drawImage(e.rim.img, cx - w / 2 - pad, cy - h / 2 - pad, w + pad * 2, h + pad * 2);
    }
    ctx.globalAlpha = a;
    ctx.drawImage(e.fill.img, cx - w / 2, cy - h / 2, w, h);
    ctx.restore();
    return true;
  }

  /** 在 ctx 上绘制装饰（铭牌框 / 罗盘），左上角定位 */
  function drawDecor(ctx, key, theme, px, x, y, alpha, widthPx) {
    var e = getDecor(key, theme, px);
    if (!e || !e.loaded || !ctx) return false;
    var a = (alpha === undefined || alpha === null) ? 1 : Number(alpha);
    if (!isFinite(a) || a <= 0.01) return false;
    var w = widthPx || e.w;
    var h = e.h * (w / e.w);
    ctx.save();
    ctx.globalAlpha = a;
    ctx.drawImage(e.fill.img, x, y, w, h);
    ctx.restore();
    return true;
  }

  function setIcons(iconMap, decorMap) {
    icons = iconMap || null;
    decor = decorMap || null;
    cache.clear();
    notify();
  }

  /** 就绪批次订阅（常驻）：位图加载完成后按批次触发，订阅方合并为 1 次重绘 */
  function onReady(cb) { if (typeof cb === 'function') listeners.push(cb); }

  var api = {
    THEMES: THEMES,
    ICON_KEYS: ICON_KEYS,
    DECOR_KEYS: DECOR_KEYS,
    TIERS: TIERS,
    TIER_FADE: TIER_FADE,
    setIcons: setIcons,
    setScale: setScale,
    scale: scale,
    getIcon: getIcon,
    getDecor: getDecor,
    getSvg: getSvg,
    ensure: ensure,
    warmDecor: warmDecor,
    drawIcon: drawIcon,
    drawDecor: drawDecor,
    tierAlpha: tierAlpha,
    onReady: onReady,
    cacheSize: function () { return cache.size; },
    themeOf: themeOf
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.StudioIconRenderer = api;
})(typeof window !== 'undefined' ? window : globalThis);
