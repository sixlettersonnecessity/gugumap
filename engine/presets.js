// -*- coding: utf-8 -*-
// anomaly-forge presets & defaults for merged generator
'use strict';
const DEFAULTS = Object.freeze({
  insolation: 1.0,
  tilt: 23.4,
  spin: 1.0,
  retrograde: false,
  gravity: 1.0,
  pressure: 1.0,
  greenhouse: 0.68,
  ocean: 0.68,
  plate: 0.85,
  monsoon: 1.0,
  current: 1.0,
  tidalLock: false,
  radFeedbackK: 0.06,
  precipScale: 1.0,
  itczTaper: 2.4,
  ferrelAmp: 0.0,
  mixedLayerEqM: 35,
  mixedLayerPoleM: 60,
  warmPoolK: 1.2,
  shelfWarmK: 6.0
  ,eddyMoistureK: 8000
});
const PRESETS = [
  { id: 'earth', name: '蔚蓝故土', brief: '基准的地球式家园', params: { precipScale: 0.95, mixedLayerEqM: 34, mixedLayerPoleM: 75, itczTaper: 1.1, ferrelAmp: 3.2 } },
  { id: 'tidal', name: '永昼永夜', brief: '潮汐锁定：一半永昼，一半永夜', params: { tidalLock: true, ocean: 0.66 } },
  { id: 'retro', name: '倒行星球', brief: '自转倒着来：信风、西风、洋流一起掉头', params: { retrograde: true } },
  { id: 'slow', name: '长日慢摇', brief: '自转只有地球的三分之一：风带变宽', params: { spin: 0.32, tilt: 10 } },
  { id: 'tilted', name: '斜日四季', brief: '55° 轴倾角：一季暴晒，一季长夜', params: { tilt: 55, ocean: 0.64, monsoon: 1.15 } },
  { id: 'heavy', name: '重浊巨人', brief: '2.1g、2.2atm：空气又厚又沉', params: { gravity: 2.1, pressure: 2.2, greenhouse: 0.8, tilt: 18, spin: 1.2, ocean: 0.66, plate: 0.9, insolation: 1.03 } },
  { id: 'hothouse', name: '烬火太盛', brief: '强日照叠着厚温室：连极地也冒汗', params: { insolation: 1.22, greenhouse: 0.95, tilt: 16, ocean: 0.62, monsoon: 1.3 } },
  { id: 'snowball', name: '苍白永冬', brief: '太阳暗下去、温室漏了气：雪线吞没大陆', params: { insolation: 0.7, greenhouse: 0.4, tilt: 20, ocean: 0.65, pressure: 0.85 } },
  { id: 'dry', name: '无海荒星', brief: '只剩百分之二的残海：风与太阳把大陆撕成干湿两季', params: { ocean: 0.02, pressure: 0.6, greenhouse: 0.82, insolation: 1.1, tilt: 30, monsoon: 0.4, current: 0.4 } },
  { id: 'dragon', name: '龙息季风', brief: '把季风与洋流都拧到两倍', params: { monsoon: 2.0, current: 1.8, tilt: 25, insolation: 1.05, ocean: 0.72, plate: 0.9 } }
];
function fullParams(params) { return Object.assign({}, DEFAULTS, params || {}); }
function findPreset(id) { return PRESETS.find(p => p.id === id) || PRESETS[0]; }
module.exports = { DEFAULTS, PRESETS, fullParams, findPreset };
