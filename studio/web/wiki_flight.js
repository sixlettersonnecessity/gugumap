/* -*- coding: utf-8 -*- */
/**
 * 百科定位飞行 + 三圈扩散脉冲环（XUZHI-WIKI-001）
 * ------------------------------------------------------------------
 * rAF 调度集中在本文件：app.js 不再新增 requestAnimationFrame，
 * 以守住「稳态零帧」的静态纪律（tests/test_curved_labels_flip_and_dirty_flag.py：
 * 标注 / 标注以外的 rAF 只允许出现在 labelsKick 内）。
 *
 * 动画总时长 ≤ 1.2s；消退完成后立即停掉 rAF 调度，静止态零帧。
 * 零外网、零依赖、零构建。
 */
(function (global) {
  'use strict';

  var DURATION = 1100;          /* ms，脉冲动画硬上限 ≤ 1.2s */

  function easeInOut(k) {
    return k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
  }

  function createWikiFlight(opts) {
    opts = opts || {};
    var anim = null;
    var raf = 0;

    function stop() {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      anim = null;
    }

    /* 平滑飞行居中到 (lon, lat)，同步驱动三圈扩散脉冲环 */
    function locate(lon, lat) {
      if (typeof lon !== 'number' || typeof lat !== 'number') return false;
      if (!isFinite(lon) || !isFinite(lat)) return false;
      var from = opts.getView ? opts.getView() : null;
      var to = opts.getTarget ? opts.getTarget(lon, lat) : null;
      if (!from || !to) return false;
      stop();
      var a = { t0: 0, dur: DURATION, from: from, to: to, pulse: 0 };
      anim = a;
      function step(ts) {
        if (anim !== a) return;
        if (!a.t0) a.t0 = ts;
        var el = ts - a.t0;
        var k = el >= a.dur ? 1 : el / a.dur;
        var e = easeInOut(k);
        if (opts.setView) {
          opts.setView({
            scale: a.from.scale + (a.to.scale - a.from.scale) * e,
            offX: a.from.offX + (a.to.offX - a.from.offX) * e,
            offY: a.from.offY + (a.to.offY - a.from.offY) * e
          });
        }
        a.pulse = k;
        if (opts.onFrame) opts.onFrame();
        if (k >= 1) {
          anim = null;
          raf = 0;
          if (opts.onFrame) opts.onFrame();  /* 收尾一帧：脉冲消退归零 */
          return;                            /* 立即停掉 rAF 调度 */
        }
        raf = requestAnimationFrame(step);
      }
      raf = requestAnimationFrame(step);
      return true;
    }

    /* Canvas2D 顶层叠加：三圈错峰扩散 */
    function draw(ctx) {
      var a = anim;
      if (!a || !ctx) return;
      var k = a.pulse;
      if (k >= 1) return;
      var p = a.to.center || { x: 0, y: 0 };
      ctx.save();
      for (var i = 0; i < 3; i++) {
        var kk = k * 3 - i;
        if (kk < 0 || kk > 1) continue;
        var r = 16 + kk * 96;
        var alpha = (1 - kk) * (1 - kk) * 0.62;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(242, 217, 164, ' + alpha.toFixed(3) + ')';
        ctx.lineWidth = 2.4 * (1 - kk * 0.55);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.4, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 236, 198, ' + (0.85 * (1 - k)).toFixed(3) + ')';
      ctx.fill();
      ctx.restore();
    }

    return {
      locate: locate,
      draw: draw,
      stop: stop,
      isAnimating: function () { return !!anim; }
    };
  }

  global.StudioWikiFlight = { create: createWikiFlight, DURATION: DURATION };
})(typeof window !== 'undefined' ? window : this);
