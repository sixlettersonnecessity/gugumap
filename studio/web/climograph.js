/* GEO ATLAS STUDIO · UI v2 P2 — 纯原生 SVG 12 月温湿双轴气候图
 *
 * 纯函数、零第三方图表库、零构建。render() 只吃数据、只吐 SVG 字符串：
 * 不读写 DOM、不依赖任何全局状态，可在离线 file:// 下单独调用。
 *
 * 视觉规则（Dark Atlas token）：
 *   降水 = 蓝色半透明柱（左轴 mm） / 月均温 = 珊瑚红折线（右轴 °C）
 *   0 °C 参考虚线 / 数字一律 tabular-nums 等宽防抖动 / 缺测值不画、不补零
 */
(function (global) {
  'use strict';

  var MONTHS = ['1月', '2月', '3月', '4月', '5月', '6月',
                '7月', '8月', '9月', '10月', '11月', '12月'];

  var C = {
    barFill: 'rgba(72,148,232,0.40)',
    barStroke: 'rgba(122,186,255,0.62)',
    line: '#ff7a6b',
    dot: '#ffab9d',
    grid: 'rgba(255,255,255,0.075)',
    axis: '#8fa2b6',
    text: '#c3d0dd',
    zero: 'rgba(255,255,255,0.34)'
  };

  function num(v) {
    var n = typeof v === 'number' ? v : parseFloat(v);
    return (n === null || n === undefined || !isFinite(n)) ? null : n;
  }

  /* 12 个槽位：缺失 = null（未知），绝不用 0 冒充 */
  function toSeries(arr) {
    var out = [];
    for (var i = 0; i < 12; i++) {
      out.push(arr && arr.length > i ? num(arr[i]) : null);
    }
    return out;
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function extent(values) {
    var lo = null, hi = null;
    for (var i = 0; i < values.length; i++) {
      var v = values[i];
      if (v === null) continue;
      if (lo === null || v < lo) lo = v;
      if (hi === null || v > hi) hi = v;
    }
    return { lo: lo, hi: hi };
  }

  function fmt(v, digits) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var d = digits === undefined ? 1 : digits;
    var s = v.toFixed(d);
    return s.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
  }

  function niceCeil(v) {
    if (!(v > 0)) return 1;
    var exp = Math.floor(Math.log(v) / Math.LN10);
    var base = Math.pow(10, exp);
    var f = v / base;
    var m = f <= 1 ? 1 : (f <= 2 ? 2 : (f <= 2.5 ? 2.5 : (f <= 5 ? 5 : 10)));
    return m * base;
  }

  /**
   * render({temp:[12], precip:[12], width, height, title})
   * -> SVG 字符串；无可用数据时返回 ''（调用方负责优雅降级，绝不输出 NaN）
   */
  function render(opts) {
    opts = opts || {};
    var W = Math.max(220, opts.width || 316);
    var H = Math.max(150, opts.height || 186);
    var t = toSeries(opts.temp);
    var p = toSeries(opts.precip);
    var hasT = extent(t).lo !== null;
    var hasP = extent(p).lo !== null;
    if (!hasT && !hasP) return '';

    var ml = 38, mr = 34, mt = 20, mb = 24;
    var x0 = ml, x1 = W - mr, y0 = mt, y1 = H - mb;
    var pw = x1 - x0, ph = y1 - y0;
    var step = pw / 12;
    var barW = Math.max(3, step * 0.52);

    var pExt = extent(p);
    var pMax = hasP ? niceCeil(pExt.hi > 0 ? pExt.hi : 1) : 1;
    var tExt = extent(t);
    var tLo = hasT ? Math.min(tExt.lo, 0) : 0;
    var tHi = hasT ? Math.max(tExt.hi, 0) : 1;
    if (tHi - tLo < 2) { tHi = tLo + 2; }
    var tPad = (tHi - tLo) * 0.12;
    tLo -= tPad; tHi += tPad;

    function yP(v) { return y1 - (v / pMax) * ph; }
    function yT(v) { return y1 - ((v - tLo) / (tHi - tLo)) * ph; }

    var s = [];
    s.push('<svg class="climograph-svg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H +
           '" role="img" aria-label="12 个月降水与气温气候图" ' +
           'style="font-variant-numeric:tabular-nums" xmlns="http://www.w3.org/2000/svg">');
    s.push('<title>' + esc(opts.title || '12 个月气候图') + '</title>');

    /* 网格 + 左轴（降水 mm） */
    s.push('<g stroke="' + C.grid + '" stroke-width="1">');
    for (var g = 0; g <= 3; g++) {
      var gy = y1 - (ph * g / 3);
      s.push('<line x1="' + x0 + '" y1="' + gy.toFixed(1) + '" x2="' + x1 + '" y2="' + gy.toFixed(1) + '"/>');
    }
    s.push('</g>');
    if (hasP) {
      s.push('<g fill="' + C.axis + '" font-size="9" text-anchor="end">');
      for (var g2 = 0; g2 <= 3; g2++) {
        var val = pMax * g2 / 3;
        var gy2 = y1 - (ph * g2 / 3);
        s.push('<text x="' + (x0 - 5) + '" y="' + (gy2 + 3).toFixed(1) + '">' + fmt(val, 0) + '</text>');
      }
      s.push('</g>');
      s.push('<text x="' + (x0 - 5) + '" y="' + (y0 - 6) + '" fill="' + C.barStroke + '" font-size="9" text-anchor="end">mm</text>');
    }

    /* 右轴（气温 °C） */
    if (hasT) {
      s.push('<g fill="' + C.axis + '" font-size="9" text-anchor="start">');
      for (var g3 = 0; g3 <= 3; g3++) {
        var tv = tLo + (tHi - tLo) * g3 / 3;
        var ty = y1 - (ph * g3 / 3);
        s.push('<text x="' + (x1 + 5) + '" y="' + (ty + 3).toFixed(1) + '">' + fmt(tv, 0) + '</text>');
      }
      s.push('</g>');
      s.push('<text x="' + (x1 + 5) + '" y="' + (y0 - 6) + '" fill="' + C.line + '" font-size="9">°C</text>');
    }

    /* 0 °C 参考虚线 */
    if (hasT && tLo <= 0 && tHi >= 0) {
      var zy = yT(0);
      s.push('<line x1="' + x0 + '" y1="' + zy.toFixed(1) + '" x2="' + x1 + '" y2="' + zy.toFixed(1) +
             '" stroke="' + C.zero + '" stroke-width="1" stroke-dasharray="4 3"/>');
      s.push('<text x="' + (x1 + 5) + '" y="' + (zy + 3).toFixed(1) + '" fill="' + C.zero + '" font-size="8.5">0°</text>');
    }

    /* 降水柱 */
    if (hasP) {
      for (var i = 0; i < 12; i++) {
        if (p[i] === null) continue;
        var bx = x0 + step * i + (step - barW) / 2;
        var by = yP(p[i]);
        var bh = Math.max(0, y1 - by);
        s.push('<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + barW.toFixed(1) +
               '" height="' + bh.toFixed(1) + '" fill="' + C.barFill + '" stroke="' + C.barStroke + '" stroke-width="0.8" rx="1"/>');
      }
    }

    /* 月均温折线（缺测处断开，绝不插值造数） */
    if (hasT) {
      var segs = [], cur = [];
      for (var j = 0; j < 12; j++) {
        if (t[j] === null) {
          if (cur.length) { segs.push(cur); cur = []; }
          continue;
        }
        cur.push([x0 + step * j + step / 2, yT(t[j])]);
      }
      if (cur.length) segs.push(cur);
      for (var k = 0; k < segs.length; k++) {
        var seg = segs[k];
        var d = '';
        for (var m = 0; m < seg.length; m++) {
          d += (m === 0 ? 'M' : 'L') + seg[m][0].toFixed(1) + ' ' + seg[m][1].toFixed(1) + ' ';
        }
        s.push('<path d="' + d.trim() + '" fill="none" stroke="' + C.line + '" stroke-width="1.7" ' +
               'stroke-linejoin="round" stroke-linecap="round"/>');
        for (var n = 0; n < seg.length; n++) {
          s.push('<circle cx="' + seg[n][0].toFixed(1) + '" cy="' + seg[n][1].toFixed(1) +
                 '" r="2" fill="' + C.dot + '"/>');
        }
      }
    }

    /* 月份标签 */
    s.push('<g fill="' + C.axis + '" font-size="8.5" text-anchor="middle">');
    for (var q = 0; q < 12; q++) {
      s.push('<text x="' + (x0 + step * q + step / 2).toFixed(1) + '" y="' + (y1 + 13) + '">' +
             (q === 0 || q === 6 || q === 11 ? MONTHS[q] : (q + 1)) + '</text>');
    }
    s.push('</g>');

    /* 图例 */
    s.push('<g font-size="9" fill="' + C.text + '">');
    s.push('<rect x="' + x0 + '" y="' + (mt - 14) + '" width="9" height="7" fill="' + C.barFill +
           '" stroke="' + C.barStroke + '" stroke-width="0.7"/>');
    s.push('<text x="' + (x0 + 13) + '" y="' + (mt - 7) + '">降水 mm</text>');
    s.push('<line x1="' + (x0 + 62) + '" y1="' + (mt - 11) + '" x2="' + (x0 + 78) + '" y2="' + (mt - 11) +
           '" stroke="' + C.line + '" stroke-width="1.7"/>');
    s.push('<text x="' + (x0 + 82) + '" y="' + (mt - 7) + '">月均温 °C</text>');
    s.push('</g>');

    s.push('</svg>');
    return s.join('');
  }

  global.StudioClimograph = { render: render, MONTHS: MONTHS.slice() };
})(typeof window !== 'undefined' ? window : this);
