(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var enc = encodeURIComponent;

  var TIER_COLORS = { 1: '#a8edff', 2: '#7fd6ff', 3: '#69bfe8' };
  var TIER_NAMES = { 1: '大江主干', 2: '一级支流', 3: '细溪' };
  var BRUSH_MODES = ['raise', 'flatten', 'ocean', 'smooth', 'erase'];

  var App = {
    state: null,
    projects: [],
    projectName: null,
    mode: 'pan',
    sm: null,
    prefsHydrating: false,
    prefsReady: false,
    recomputeBusy: false,
    jobId: null,
    soilLayer: '',
    soilVersion: 0,
    soilBusy: false,
    soilBrush: { kind: 'parent', value: 'granite_acid', radius: 3 },
    soilProbeKey: '',
    soilProbeRes: null,
    soilProbeResKey: '',
    soilProbeTimer: null,
    soilLegendToken: 0,
    soilStatusUserMsg: false,
    clouds: { enabled: false, paused: false, hiddenByUi: false, layer: null, raf: 0, coverage: 0.45, opacity: 0.70, speed: 1.0, shadow: 0.70, tabMode: 'hide', lastFade: 1 },
    labels: { enabled: false, layer: null, items: [], manual: [], list: [], projectName: null, userToggled: false, options: { showSubtext: true, collision: true, scale: 1 }, drawing: { active: false, preset: 'region', points: [] }, editingId: null, easing: false, raf: 0, suppress: false },
    icons: { enabled: true, exportDecor: false, loaded: false, decorTheme: null },
    spacePan: false,
    suppressMapClick: false,
    history: { stack: [], redo: [], busy: false },
    layer: 'terrain',
    viewKey: 'sat',
    realtimeOn: true,
    booted: false,
    dirty: false,
    savedAt: null,
    uiHidden: false,
    frosted: false,
    frostedWarned: false,
    frostedMonitor: null,
    settingsOpen: false,
    leftDockCollapsed: false,
    rightDockCollapsed: false,
    rightDockBeforeSettings: null,
    dockNarrow: null,
    brush: 'raise',
    brushRadius: 36,
    brushStrength: 0.55,
    riverAction: 'free',
    tier: 1,
    widthScale: 1.0,
    eraserRadius: 14,
    showOcean: false,
    showRivers: true,
    showHuman: false,
    showGraticule: true,
    showNodes: false,
    view: { scale: 1000, offX: 0, offY: 0, fitted: false },
    canvasSize: { w: 900, h: 700, dpr: 1 },
    rivers: { type: 'FeatureCollection', features: [] },
    streamlines: { type: 'FeatureCollection', features: [] },
    humanVectors: { towns: [], roads: [] },
    humanStats: null,
    selectedRiverId: null,
    hover: { active: false, lon: 0, lat: 0, data: null },
    probe: { pinned: false, data: null, lon: null, lat: null },
    pins: { A: null, B: null },
    bookmarks: [],
    scaleBarState: null,
    panMoved: false,
    pointer: { x: 0, y: 0, inside: false },
    drag: null,
    terrainBusy: false,
    terrainPending: null,
    terrainLastDab: null,
    tileImgs: new Map(),
    renderQueued: false,
    webglParams: { sunAzimuth: 315, sunElev: 20, relief: 1.4, tileDensity: 1.0, shadowStrength: 1.0, macroContrast: 1.0, humanOverlay: 0, styleMode: 0, palette: 'euro' },
    glCtrl: null,
    webglRaf: 0,
    interactLoopActive: false,
    interactLoopRaf: 0,
    lastInteractDraws: 0,
    lastGestureAt: 0,
    webglStatusAt: 0,
    hoverTimer: null,
    legendCollapsed: false,
    toastTimer: null,
    jobPoll: null,
    galleryBusy: false,
    newMode: 'procedural',
    debug: {
      terrainApplyCalls: 0,
      riverAddCalls: 0,
      riverRedrawCalls: 0,
      riverEraseCalls: 0,
      riverMoveNodeCalls: 0,
      explainCalls: 0,
      lastBlankRiverClickAt: 0,
      lastMode: 'pan',
      overlayRenders: 0,
      webglDraws: 0,
      interactDraws: 0,
      spacePanClicksSwallowed: 0,
      autoCommitDrafts: 0,
      draftUndoSteps: 0,
      blockedByRecompute: 0
    }
  };

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmt(v, d) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    return Number(v).toFixed(d === undefined ? 1 : d);
  }
  function fmtInt(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    return Math.round(Number(v)).toLocaleString('en-US');
  }
  function showToast(msg, isError) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.toggle('error', !!isError);
    t.classList.add('show');
    clearTimeout(App.toastTimer);
    App.toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2800);
  }
  function fmtSavedTime(ms) {
    if (!ms) return '尚未保存';
    var d = new Date(Number(ms));
    if (!isFinite(d.getTime())) return '尚未保存';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return '已保存 ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function updateSavePill() {
    var btn = $('btnSave');
    if (!btn) return;
    btn.classList.toggle('dirty', !!App.dirty);
    var txt = $('saveStateText');
    if (txt) txt.textContent = App.dirty ? '● 未保存修改' : fmtSavedTime(App.savedAt);
    btn.title = App.dirty
      ? '有未保存修改 · 点击保存并打包 Contract v1.0 (Ctrl+S)'
      : fmtSavedTime(App.savedAt) + ' · 点击保存并打包 Contract v1.0 (Ctrl+S)';
  }
  function markDirty() {
    if (!App.state) return;
    App.dirty = true;
    updateSavePill();
  }
  function markSaved(savedAtMs) {
    App.dirty = false;
    if (savedAtMs) App.savedAt = Number(savedAtMs);
    updateSavePill();
  }
  function syncSavedFromState(st) {
    if (st && st.saved_at_ms) App.savedAt = Number(st.saved_at_ms);
    updateSavePill();
  }
  function confirmDiscard(actionLabel) {
    if (!App.dirty) return true;
    var msg = '当前工程有未保存修改。继续' + actionLabel + '将丢失未保存修改，确定继续吗？';
    try { return window.confirm(msg); } catch (e) { return false; }
  }
  function updateBrightnessClass() {
    var vk = currentViewKey();
    var styleView = (App.layer === 'webgl' || vk === 'sat' || vk === 'hypso' || vk === 'clay');
    var bright = styleView || App.layer === 'terray' || vk === 'climate';
    document.body.classList.toggle('bright-basemap', !!bright);
  }
  function closeProjectMenu() {
    var m = $('projectMenu');
    if (m) m.classList.remove('open');
    var b = $('btnProjectMenu');
    if (b) b.setAttribute('aria-expanded', 'false');
  }
  function toggleProjectMenu() {
    var m = $('projectMenu');
    if (!m) return;
    var open = !m.classList.contains('open');
    m.classList.toggle('open', open);
    var b = $('btnProjectMenu');
    if (b) b.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  var MODE_LABELS = { pan: '✋ 浏览查看', sculpt: '⛰ 地形雕刻', river: '〰 河道编辑', human: '🏙 人文编辑', override: '🌡 气候覆写', soil: '🪨 地质与土壤' };
  var MODE_DOT = { pan: '#d9b46c', sculpt: '#e0a35a', river: '#7fe3ff', human: '#62b78d', override: '#d9a05a', soil: '#c08a86' };
  var MODE_PANEL = { pan: 'panelBrowse', sculpt: 'panelTerrain', river: 'panelRiver', human: 'panelHuman', override: 'panelOverride', soil: 'panelSoil' };
  var MODE_BY_KEY = { '1': 'pan', '2': 'sculpt', '3': 'river', '4': 'human', '5': 'override', '6': 'soil' };
  var LEGACY_MODE = { browse: 'pan', terrain: 'sculpt' };
  function normalizeMode(mode) {
    var m = LEGACY_MODE[mode] || mode;
    return MODE_PANEL[m] ? m : null;
  }
  function isNarrowViewport() { return window.innerWidth < 1440; }
  function dockWidthPx() { return Math.min(320, Math.max(240, Math.round(window.innerWidth * 0.22))); }
  function updateDockOffsets() {
    var st = App.sm ? App.sm.getState() : null;
    var leftOpen = st ? st.panel.left.open : !App.leftDockCollapsed;
    var rightOpen = st ? st.panel.right.open : !App.rightDockCollapsed;
    var lw = dockWidthPx();
    var leftOff = leftOpen ? (68 + lw + 10) : 68;
    var rightOff = rightOpen ? (lw + 20) : 56;
    document.documentElement.style.setProperty('--left-dock-offset', leftOff + 'px');
    document.documentElement.style.setProperty('--right-dock-offset', rightOff + 'px');
  }
  function syncUiFromStateMachine(st, meta) {
    if (!st) return;
    App.mode = st.mode;
    App.leftDockCollapsed = !st.panel.left.open;
    App.rightDockCollapsed = !st.panel.right.open;
    var leftBar = $('leftBar'), rightBar = $('rightBar');
    if (leftBar) {
      leftBar.classList.toggle('collapsed', !st.panel.left.open);
      leftBar.classList.toggle('light-mode', st.panel.left.open && st.panel.left.card === 'light');
    }
    if (rightBar) rightBar.classList.toggle('collapsed', !st.panel.right.open);
    var lightOpen = st.panel.left.open && st.panel.left.card === 'light';
    var lightWrap = $('panelLight');
    if (lightWrap) lightWrap.classList.toggle('hidden', !lightOpen);
    var toolWrap = $('toolCardWrap');
    if (toolWrap) toolWrap.classList.toggle('hidden', !(st.panel.left.open && st.panel.left.card === 'tool'));
    var badge = $('toolCardBadge');
    if (badge) badge.classList.toggle('hidden', !lightOpen);
    var ltab = $('leftDockTab');
    if (ltab) ltab.title = st.panel.left.open ? '收起左浮卡' : ('展开左浮卡（' + (st.panel.left.card === 'light' ? '光照卡' : '工具卡') + '）');
    var rtab = $('rightDockTab');
    if (rtab) rtab.title = st.panel.right.open ? '收起右浮卡' : '展开探查与图例卡';
    var lightBtn = $('btnLightCard');
    if (lightBtn) {
      var onLight = st.panel.left.open && st.panel.left.card === 'light';
      lightBtn.classList.toggle('active', onLight);
      lightBtn.setAttribute('aria-pressed', onLight ? 'true' : 'false');
    }
    document.body.classList.toggle('narrow-panels', !!st.narrow);
    updateModeUI();
    updateDockOffsets();
  }
  function setDockCollapsed(side, collapsed) {
    if (!App.sm) return;
    App.sm.setPanel(side, !collapsed);
  }
  function applyResponsiveDocks() {
    var narrow = isNarrowViewport();
    if (App.sm) App.sm.setNarrow(narrow);
    updateDockOffsets();
  }
  function toggleDock(side) {
    if (!App.sm) return;
    var st = App.sm.getState();
    var opening = side === 'left' ? !st.panel.left.open : !st.panel.right.open;
    if (opening && App.settingsOpen) closeSettings();
    if (side === 'left') App.sm.toggleLeftCard(); else App.sm.toggleRightCard();
  }
  function toggleLightCard() {
    if (!App.sm) return;
    if (App.settingsOpen) closeSettings();
    App.sm.toggleLightCard();
  }
  function initStateMachine() {
    var sm = null;
    if (window.StudioStateMachine && typeof window.StudioStateMachine.create === 'function') {
      sm = window.StudioStateMachine.create({});
    }
    App.sm = sm;
    if (sm) {
      sm.subscribe(function (st, meta) { syncUiFromStateMachine(st, meta); });
      syncUiFromStateMachine(sm.getState(), { reason: 'init' });
    } else {
      App.mode = 'pan';
    }
  }
  function collectViewPrefs() {
    return {
      viewKey: App.viewKey,
      layer: App.layer,
      realtimeOn: !!App.realtimeOn,
      showOcean: !!App.showOcean,
      showHuman: !!App.showHuman,
      showGraticule: !!App.showGraticule,
      showRivers: !!App.showRivers,
      styleMode: Math.max(0, Math.min(2, Math.round(Number(App.webglParams.styleMode || 0)))),
      palette: App.webglParams.palette === 'fresh' ? 'fresh' : 'euro'
    };
  }
  function saveViewPrefsDebounced() {
    if (!App.sm || App.prefsHydrating || !App.prefsReady) return;
    clearTimeout(App._prefsTimer);
    App._prefsTimer = setTimeout(function () {
      if (App.sm) App.sm.setViewPrefs(collectViewPrefs());
    }, 100);
  }
  function applyViewPrefsFromSM() {
    if (!App.sm) return;
    var vp = App.sm.getViewPrefs();
    if (!vp) return;
    App.prefsHydrating = true;
    try {
      if (typeof vp.showRivers === 'boolean') {
        App.showRivers = vp.showRivers;
        if ($('showRivers')) $('showRivers').checked = App.showRivers;
      }
      if (typeof vp.showGraticule === 'boolean') {
        App.showGraticule = vp.showGraticule;
        if ($('showGraticulePill')) $('showGraticulePill').checked = App.showGraticule;
      }
      if (typeof vp.showOcean === 'boolean') {
        if (vp.showOcean && App.state && App.state.has_climate) {
          App.showOcean = true;
          if ($('showOceanPill')) $('showOceanPill').checked = true;
          fetchStreamlines();
        } else {
          App.showOcean = false;
          if ($('showOceanPill')) $('showOceanPill').checked = false;
        }
      }
      if (vp.showHuman === true) {
        try { setHumanOverlay(true); } catch (e) { /* ignore */ }
      }
      if (typeof vp.styleMode === 'number' && webglSupported()) {
        App.webglParams.styleMode = vp.styleMode;
      }
      if (vp.palette === 'fresh' || vp.palette === 'euro') {
        App.webglParams.palette = vp.palette;
        syncPaletteButtons();
      }
      var vk = vp.viewKey;
      if (vk) {
        if (vk === 'climate' && !(App.state && App.state.has_climate)) vk = null;
        if (vk === 'terray' && !(App.state && App.state.has_terray_ortho)) vk = null;
        if (vk && vk !== currentViewKey()) selectView(vk);
      }
    } finally {
      App.prefsHydrating = false;
    }
  }
  function updateFrostedUI() {
    document.body.classList.toggle('frosted', !!App.frosted);
    var cb = $('frostedToggle');
    if (cb) cb.checked = !!App.frosted;
    var hint = $('frostedHint');
    if (hint) {
      hint.textContent = App.frosted
        ? '毛玻璃已开启；若连续 2 秒低于 40 FPS 将自动降级为实色底（只提示一次）。'
        : '默认实色底 #141a24：零 backdrop-filter 合成开销。';
    }
  }
  function stopFrostedMonitor() {
    if (App.frostedMonitor) {
      clearInterval(App.frostedMonitor);
      App.frostedMonitor = null;
    }
  }
  function frameCounter() {
    if (App.glCtrl && App.glCtrl.getInfo) {
      var info = App.glCtrl.getInfo();
      if (info && info.frames !== undefined) return Number(info.frames) || 0;
    }
    return Number(App.debug.overlayRenders) || 0;
  }
  function startFrostedMonitor() {
    stopFrostedMonitor();
    var lastFrames = frameCounter();
    var winStart = performance.now();
    var winFrames = 0;
    App.frostedMonitor = setInterval(function () {
      if (!App.frosted) { stopFrostedMonitor(); return; }
      var now = performance.now();
      var frames = frameCounter();
      var df = Math.max(0, frames - lastFrames);
      lastFrames = frames;
      winFrames += df;
      if (now - winStart >= 2000) {
        var elapsed = (now - winStart) / 1000;
        var fps = winFrames / Math.max(0.001, elapsed);
        var active = winFrames >= 6 || (!!App.drag && winFrames > 0);
        winFrames = 0;
        winStart = now;
        if (active && fps < 40) {
          App.frosted = false;
          updateFrostedUI();
          stopFrostedMonitor();
          if (!App.frostedWarned) {
            App.frostedWarned = true;
            showToast('毛玻璃浮层连续 2 秒低于 40 FPS，已自动降级为实色底（仅提示一次）', true);
          }
        }
      }
    }, 500);
  }
  function setFrosted(on) {
    App.frosted = !!on;
    updateFrostedUI();
    if (App.frosted) startFrostedMonitor(); else stopFrostedMonitor();
    return App.frosted;
  }
  function openSettings() {
    var d = $('settingsDrawer');
    if (!d) return;
    closeProjectMenu();
    App.rightDockBeforeSettings = App.sm ? App.sm.getState().panel.right.open : !App.rightDockCollapsed;
    if (App.sm) {
      if (isNarrowViewport()) App.sm.collapseAllCards();
      else App.sm.setPanel('right', false);
    }
    d.classList.remove('closed');
    d.setAttribute('aria-hidden', 'false');
    document.body.classList.add('settings-open');
    App.settingsOpen = true;
    if ($('btnSettings')) $('btnSettings').setAttribute('aria-expanded', 'true');
    updateDockOffsets();
    requestRender();
  }
  function closeSettings() {
    var d = $('settingsDrawer');
    if (!d) return;
    d.classList.add('closed');
    d.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('settings-open');
    App.settingsOpen = false;
    if ($('btnSettings')) $('btnSettings').setAttribute('aria-expanded', 'false');
    if (!isNarrowViewport() && App.rightDockBeforeSettings === true && App.sm) App.sm.setPanel('right', true);
    updateDockOffsets();
  }
  function toggleSettings() {
    if (App.settingsOpen) closeSettings(); else openSettings();
  }
  function setEngineMode(mode) {
    if (mode === 'webgl') {
      if (!webglSupported()) {
        showToast('当前浏览器不支持 WebGL2，已静默回退烘焙瓦片', true);
        syncWebglControls();
        return;
      }
      var vk = currentViewKey();
      if (vk === 'sat' || vk === 'hypso' || vk === 'clay') {
        if (App.layer === 'webgl') { setRealtimeLighting(true); }
        else { selectView(vk); }
      } else {
        selectView(App.viewKey === 'hypso' || App.viewKey === 'clay' ? App.viewKey : 'sat');
      }
    } else {
      if (App.layer === 'webgl') setRealtimeLighting(false);
      else syncWebglControls();
    }
  }
  function setUIHidden(hidden) {
    App.uiHidden = !!hidden;
    document.body.classList.toggle('ui-hidden', App.uiHidden);
    if (App.uiHidden) {
      closeProjectMenu();
      hideHover();
    }
    // 云雾：Tab 隐藏 UI 时按用户选择保留 / 隐藏（纯净截图保护）
    App.clouds.hiddenByUi = !!App.uiHidden && App.clouds.tabMode === 'hide';
    var ccv = $('cloudLayer');
    if (ccv) ccv.classList.toggle('cloud-on', App.clouds.enabled && !App.clouds.hiddenByUi);
    if (App.clouds.hiddenByUi) { cloudStopLoop(); cloudClear(); }
    else if (App.clouds.enabled) { cloudStartLoop(); }
  }
  function toggleUI() {
    if (!App.uiHidden) {
      if (App.drag && (App.drag.type === 'draw' || App.drag.type === 'erase' || App.drag.type === 'node')) {
        showToast('河道草稿进行中，暂不能隐藏界面（请先松开鼠标完成当前一笔）');
        return;
      }
      setUIHidden(true);
      showToast('已隐藏悬浮 UI · 按 Tab 恢复');
    } else {
      setUIHidden(false);
    }
  }
  async function api(path, opts) {
    var res = await fetch(path, opts || {});
    var text = await res.text();
    var data = null;
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { error: text }; }
    if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
    return data;
  }
  async function post(path, body) {
    return api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
  }
  function readFileAsBase64(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result || '')); };
      fr.onerror = function () { reject(new Error('文件读取失败')); };
      fr.readAsDataURL(file);
    });
  }
  function requestRender() {
    if (App.renderQueued) return;
    App.renderQueued = true;
    requestAnimationFrame(function () {
      App.renderQueued = false;
      render();
      updateScaleBar();
    });
  }

  /* ---------------- view / coordinates ---------------- */
  function worldAspect() { return App.state ? App.state.height / App.state.width : 0.5; }
  function resizeCanvas() {
    var panel = $('mapPanel');
    var cw = Math.max(100, panel.clientWidth);
    var ch = Math.max(100, panel.clientHeight);
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var canvas = $('overlay2d');
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    App.canvasSize = { w: cw, h: ch, dpr: dpr };
    var cc = $('cloudLayer');
    if (cc) { cc.width = canvas.width; cc.height = canvas.height; }
    var ot = $('overlayTop');
    if (ot) { ot.width = canvas.width; ot.height = canvas.height; }
    if (App.glCtrl) App.glCtrl.setSize(cw, ch, dpr);
    requestRender();
  }
  function fitView() {
    if (!App.state) return;
    var cw = App.canvasSize.w, ch = App.canvasSize.h;
    var aspect = worldAspect();
    var s = Math.min(cw * 0.93, ch * 0.90 / aspect);
    App.view.scale = s;
    App.view.offX = (cw - s) / 2;
    App.view.offY = (ch - s * aspect) / 2;
    App.view.fitted = true;
    requestRender();
  }
  function getFitScale() {
    if (!App.state) return 1000;
    var aspect = worldAspect();
    return Math.min(App.canvasSize.w * 0.93, App.canvasSize.h * 0.90 / aspect);
  }
  function lonLatToScreen(lon, lat) {
    var st = App.state;
    if (!st) return { x: 0, y: 0 };
    var s = App.view.scale;
    var worldH = s * st.height / st.width;
    return {
      x: App.view.offX + (lon + 180) / 360 * s,
      y: App.view.offY + (90 - lat) / 180 * worldH
    };
  }
  function screenToLonLat(x, y) {
    var st = App.state;
    if (!st) return { lon: 0, lat: 0 };
    var s = App.view.scale;
    var worldH = s * st.height / st.width;
    return {
      lon: ((x - App.view.offX) / s) * 360 - 180,
      lat: 90 - ((y - App.view.offY) / worldH) * 180
    };
  }
  function insideWorld(x, y) {
    if (!App.state) return false;
    var worldH = App.view.scale * worldAspect();
    return x >= App.view.offX && x <= App.view.offX + App.view.scale &&
           y >= App.view.offY && y <= App.view.offY + worldH;
  }
  function mousePos(e) {
    var r = $('map').getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function negLon(lon) {
    var v = ((lon + 180) % 360 + 360) % 360 - 180;
    return v;
  }
  function clampLat(lat) { return Math.max(-89.5, Math.min(89.5, lat)); }

  /* ---------------- river width law (screen-px atlas style, f^0.85) ---------------- */
  var RIVER_TIER_PX = { 1: [0.85, 1.9, 3.0], 2: [0.65, 1.2, 1.8], 3: [0.5, 0.75, 1.0] };
  var RIVER_COLORS = { 1: 'rgba(26,102,158,.93)', 2: 'rgba(50,132,184,.88)', 3: 'rgba(98,172,210,.82)' };
  /* 史图清新: clear cobalt-blue hairlines (#256be0 core) instead of the teal atlas blues */
  var RIVER_COLORS_FRESH = { 1: 'rgba(37,107,224,.94)', 2: 'rgba(37,129,226,.88)', 3: 'rgba(46,157,232,.80)' };
  function riverPaletteTable() {
    return App.webglParams.palette === 'fresh' ? RIVER_COLORS_FRESH : RIVER_COLORS;
  }
  function freshPaletteActive() { return App.webglParams.palette === 'fresh'; }
  function riverTierWidth(tier, f) {
    var t = RIVER_TIER_PX[tier] || RIVER_TIER_PX[2];
    var w0 = t[0], wm = t[1], wd = t[2];
    var ff = Math.max(0, Math.min(1, f || 0));
    if (ff <= 0.5) return w0 + (wm - w0) * Math.pow(ff / 0.5, 0.85);
    return wm + (wd - wm) * Math.pow((ff - 0.5) / 0.5, 0.85);
  }
  function riverZoomK(z) {
    z = Math.max(0.8, Math.min(24, z || 1));
    // old studio law: gentle growth zk=0.78 at world fit -> 1.0 at 7x, capped 1.22
    var base = z <= 1 ? Math.log(z) / Math.log(0.8) : 0;
    var k = z <= 1 ? 0.78 - 0.08 * base : 0.78 + 0.22 * Math.log(z) / Math.log(7);
    return Math.max(0.7, Math.min(1.22, k));
  }
  function riverWidthPx(tier, f, widthScale, zoom) {
    var ws = Math.max(0.5, Math.min(3, Number(widthScale) || 1));
    return Math.max(0.4, riverTierWidth(tier, f) * ws * riverZoomK(zoom));
  }

  /* ---------------- rendering ---------------- */
  function tileUrl(kind, z, tx, ty) {
    var st = App.state;
    var v = '0';
    if (!st) return '';
    if (kind === 'terrain' || kind === 'clay') v = String(st.terrain_version);
    else if (kind === 'climate') v = String(st.climate_version) + '_' + String(st.terrain_version);
    else if (kind === 'terray') v = st.terray ? String(st.terray.baked_at) : '0';
    else if (kind.indexOf('soil_') === 0) v = String(App.soilVersion || 0) + '_' + String(st.climate_version);
    return '/api/tile?project=' + enc(st.name) + '&kind=' + kind + '&z=' + z +
      '&x=' + tx + '&y=' + ty + '&v=' + v;
  }
  function getTileImage(url) {
    var rec = App.tileImgs.get(url);
    if (rec) return rec.img;
    var img = new Image();
    rec = { img: img, loaded: false, error: false };
    App.tileImgs.set(url, rec);
    img.onload = function () { rec.loaded = true; requestRender(); };
    img.onerror = function () { rec.error = true; };
    img.src = url;
    return img;
  }
  function drawStreamlines(ctx) {
    if (!App.state || !App.state.has_climate) return;
    var feats = (App.streamlines && App.streamlines.features) || [];
    if (!feats.length) return;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.globalAlpha = 0.88;
    var lw = Math.max(1.2, Math.min(2.8, App.view.scale / 640));
    for (var i = 0; i < feats.length; i++) {
      var f = feats[i];
      var coords = (f.geometry && f.geometry.coordinates) || [];
      if (coords.length < 2) continue;
      var props = f.properties || {};
      ctx.strokeStyle = props.thermal === 'warm' ? '#ff8b64' : '#69c8ff';
      ctx.fillStyle = props.thermal === 'warm' ? '#ff8b64' : '#69c8ff';
      ctx.lineWidth = lw;
      // split at the antimeridian so wrapped streamlines never draw a straight
      // chord across the whole map
      var started = false;
      ctx.beginPath();
      for (var k = 0; k < coords.length; k++) {
        if (k > 0 && Math.abs(coords[k][0] - coords[k - 1][0]) > 180) {
          ctx.stroke();
          ctx.beginPath();
          started = false;
        }
        var p = lonLatToScreen(coords[k][0], coords[k][1]);
        if (!started) { ctx.moveTo(p.x, p.y); started = true; }
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
      // small arrowhead at 62% of polyline
      var idx = Math.floor(coords.length * 0.62);
      if (idx > 0 && idx < coords.length - 1) {
        var a = lonLatToScreen(coords[idx - 1][0], coords[idx - 1][1]);
        var b = lonLatToScreen(coords[idx][0], coords[idx][1]);
        var ang = Math.atan2(b.y - a.y, b.x - a.x);
        var hl = Math.max(4, lw * 2.6);
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x - hl * Math.cos(ang - 0.5), b.y - hl * Math.sin(ang - 0.5));
        ctx.lineTo(b.x - hl * Math.cos(ang + 0.5), b.y - hl * Math.sin(ang + 0.5));
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();
  }
  function rebuildRiverPaths(feats, s, zoom) {
    var paths = [], pw = [], ptier = [], pcolor = [];
    var binIdx = new Map();
    var nseg = 0, npt = 0;
    for (var i = 0; i < feats.length; i++) {
      var feat = feats[i];
      var coords = (feat.geometry && feat.geometry.coordinates) || [];
      var n = coords.length;
      if (n < 2) continue;
      var props = feat.properties || {};
      var tier = Number(props.tier) || 2;
      if (!RIVER_TIER_PX[tier]) tier = 2;
      var wscale = Number(props.width_scale) || 1.0;
      var p0 = lonLatToScreen(coords[0][0], coords[0][1]);
      var prevBin = -1;
      npt += n;
      for (var j = 0; j < n - 1; j++) {
        var c0 = coords[j], c1 = coords[j + 1];
        var x1, y1;
        var p1 = lonLatToScreen(c1[0], c1[1]);
        x1 = p1.x; y1 = p1.y;
        if (Math.abs(c1[0] - c0[0]) > 180) {
          // antimeridian seam: break the path instead of chording across the map
          p0 = { x: x1, y: y1 };
          prevBin = -1;
          continue;
        }
        var f = (j + 0.5) / (n - 1);
        var w = riverWidthPx(tier, f, wscale, zoom) * (freshPaletteActive() ? 0.88 : 1.0);
        var q = Math.round(w * 20) / 20;
        var key = tier + '|' + q;
        var b = binIdx.get(key);
        if (b === undefined) {
          b = paths.length;
          binIdx.set(key, b);
          paths.push(new Path2D());
          pw.push(q);
          ptier.push(tier);
          pcolor.push(riverPaletteTable()[tier] || riverPaletteTable()[2]);
        }
        var path = paths[b];
        if (b !== prevBin) path.moveTo(p0.x, p0.y);
        path.lineTo(x1, y1);
        prevBin = b;
        nseg++;
        p0 = { x: x1, y: y1 };
      }
    }
    return { paths: paths, pw: pw, ptier: ptier, pcolor: pcolor, nseg: nseg, npt: npt, zoom: zoom };
  }
  function drawRivers(ctx) {
    var feats = (App.rivers && App.rivers.features) || [];
    if (!feats.length) return;
    var s = App.view.scale;
    var fit = getFitScale();
    var zoom = Math.max(0.8, Math.min(24, fit > 1e-6 ? s / fit : 1));
    var cs = App.canvasSize;
    var cacheKey = [s.toFixed(4), App.view.offX.toFixed(3), App.view.offY.toFixed(3),
      cs.w, cs.h, zoom.toFixed(4), feats.length,
      App.state ? App.state.river_version : 0,
      App.webglParams.palette || 'euro'].join('|');
    if (!App._riverCache || App._riverCache.key !== cacheKey) {
      App._riverCache = { key: cacheKey, data: rebuildRiverPaths(feats, s, zoom) };
    }
    var R = App._riverCache.data;
    var n = R.paths.length;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // trunk rivers get one uniform whisper-soft deep-teal underlay (never per-segment)
    for (var b = 0; b < n; b++) {
      if (R.ptier[b] !== 1) continue;
      var wpx = Math.max(0.6, R.pw[b]);
      ctx.lineWidth = wpx + 0.8;
      ctx.strokeStyle = freshPaletteActive() ? 'rgba(37,107,224,.14)' : 'rgba(9,48,72,.16)';
      ctx.stroke(R.paths[b]);
    }
    for (var c = 0; c < n; c++) {
      var w2 = Math.max(0.45, R.pw[c]);
      ctx.lineWidth = w2;
      ctx.strokeStyle = R.pcolor[c];
      ctx.stroke(R.paths[c]);
    }
    // selected river highlight (gold halo + dashed core), matching the old studio
    if (App.selectedRiverId) {
      for (var i = 0; i < feats.length; i++) {
        var props = feats[i].properties || {};
        if (props.river_id !== App.selectedRiverId) continue;
        var coords = (feats[i].geometry && feats[i].geometry.coordinates) || [];
        if (coords.length < 2) break;
        ctx.beginPath();
        for (var k = 0; k < coords.length; k++) {
          var p = lonLatToScreen(coords[k][0], coords[k][1]);
          if (k === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
        }
        ctx.strokeStyle = 'rgba(244,214,150,.38)';
        ctx.lineWidth = 6;
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255,232,176,.96)';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
        break;
      }
    }
    ctx.restore();
  }
  function _hashStr(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  function _rand01(seed) {
    var x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
    return x - Math.floor(x);
  }
  /* 中世纪城邦近景矢量（纯 Canvas2D，参考 Watabou/TownGeneratorOS 思路）：
     确定性随机种子 -> 城墙环（含棱角堡垒）+ 放射主街 + 红陶瓦 / 深石板不规则街区 + 淡东南投影 */
  /* 城镇最近河道方向（屏幕坐标单位向量）：城墙朝河一侧内缩，形成贴河形态 */
  function townRiverAvoid(tw, p) {
    var feats = (App.rivers && App.rivers.features) || [];
    if (!feats.length) return null;
    var lon0 = Number(tw && tw.lon) || 0, lat0 = Number(tw && tw.lat) || 0;
    var best = null, bd = 1e18;
    for (var i = 0; i < feats.length; i++) {
      var co = (feats[i] && feats[i].geometry && feats[i].geometry.coordinates) || [];
      for (var j = 0; j < co.length; j++) {
        var lo = co[j][0], la = co[j][1];
        var dlon = lo - lon0;
        if (dlon > 180) dlon -= 360; else if (dlon < -180) dlon += 360;
        var dlat = la - lat0;
        var dd = dlon * dlon + dlat * dlat;
        if (dd < bd) { bd = dd; best = [lo, la]; }
      }
    }
    if (!best) return null;
    var sp = lonLatToScreen(best[0], best[1]);
    var dx = sp.x - p.x, dy = sp.y - p.y;
    var len = Math.hypot(dx, dy) || 1;
    return { dx: dx / len, dy: dy / len, deg: Math.sqrt(bd) };
  }
  function drawTownCity(ctx, tw, p, rad, seed) {
    if (rad < 5) return;
    rad = Math.max(17, rad);          // 微型城邦保底尺度（放大后仍可读）
    var k = 0;
    var R = function () { k += 1; return _rand01(seed + k * 7.317); };
    var big = rad >= 22;
    var nWall = 9 + Math.floor(R() * 5);
    var riv = townRiverAvoid(tw, p);
    var wall = [];
    for (var i = 0; i < nWall; i++) {
      var a = (i / nWall) * Math.PI * 2 + (R() - 0.5) * 0.26;
      var rr = rad * (0.88 + R() * 0.22);
      if (riv) {
        /* 城墙贴河：朝河一侧的顶点内缩成折角 */
        var va = Math.atan2(Math.sin(a) * 0.86, Math.cos(a));
        var ra = Math.atan2(riv.dy, riv.dx);
        var diff = Math.abs(((va - ra + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
        if (diff < 0.75) rr *= 0.80;
      }
      wall.push({ x: p.x + Math.cos(a) * rr, y: p.y + Math.sin(a) * rr * 0.86 });
    }
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(wall[0].x, wall[0].y);
    for (var w1 = 1; w1 < wall.length; w1++) ctx.lineTo(wall[w1].x, wall[w1].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(122, 104, 80, 0.30)';
    ctx.fill();
    /* 放射主街 */
    var nSt = 4 + Math.floor(R() * 3);
    for (var s2 = 0; s2 < nSt; s2++) {
      var a3 = R() * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x + Math.cos(a3) * rad * 0.92, p.y + Math.sin(a3) * rad * 0.80);
      ctx.strokeStyle = 'rgba(228, 212, 180, 0.34)';
      ctx.lineWidth = Math.max(1.1, rad * 0.055);
      ctx.stroke();
    }
    /* 街区：红陶瓦 / 深石板不规则多边形 */
    var nBlocks = Math.round(16 + rad * 1.4);
    for (var b = 0; b < nBlocks; b++) {
      var a2 = R() * Math.PI * 2;
      var rr2 = Math.sqrt(R()) * rad * 0.84;
      var bx = p.x + Math.cos(a2) * rr2;
      var by = p.y + Math.sin(a2) * rr2 * 0.86;
      var bw = rad * (0.13 + R() * 0.19);
      var bh = bw * (0.55 + R() * 0.5);
      var rot = R() * Math.PI;
      var nv = 4 + Math.floor(R() * 3);
      var poly = [];
      for (var v = 0; v < nv; v++) {
        var va = rot + (v / nv) * Math.PI * 2;
        var vr = 0.62 + R() * 0.5;
        poly.push({ x: bx + Math.cos(va) * bw * 0.5 * vr, y: by + Math.sin(va) * bh * 0.5 * vr });
      }
      var tile = R();
      var body = tile < 0.60 ? 'rgb(150, 86, 64)' : (tile < 0.86 ? 'rgb(124, 70, 56)' : 'rgb(74, 74, 84)');
      ctx.beginPath();
      ctx.moveTo(poly[0].x + 1.4, poly[0].y + 2.2);
      for (var q = 1; q < poly.length; q++) ctx.lineTo(poly[q].x + 1.4, poly[q].y + 2.2);
      ctx.closePath();
      ctx.fillStyle = 'rgba(34, 24, 16, 0.26)';
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(poly[0].x, poly[0].y);
      for (var q2 = 1; q2 < poly.length; q2++) ctx.lineTo(poly[q2].x, poly[q2].y);
      ctx.closePath();
      ctx.globalAlpha = 0.88;
      ctx.fillStyle = body;
      ctx.fill();
      ctx.globalAlpha = 0.95;
      ctx.strokeStyle = 'rgba(46, 32, 22, 0.62)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
    /* 城墙线 + 棱角堡垒 */
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(wall[0].x, wall[0].y);
    for (var w2 = 1; w2 < wall.length; w2++) ctx.lineTo(wall[w2].x, wall[w2].y);
    ctx.closePath();
    ctx.strokeStyle = 'rgba(58, 42, 28, 0.78)';
    ctx.lineWidth = Math.max(1, rad * 0.035);
    ctx.stroke();
    if (big) {
      for (var t2 = 0; t2 < wall.length; t2 += 2) {
        var wt = wall[t2];
        var ts = Math.max(2.4, rad * 0.14);
        ctx.fillStyle = 'rgba(92, 74, 52, 0.92)';
        ctx.fillRect(wt.x - ts * 0.5, wt.y - ts * 0.5, ts, ts);
        ctx.strokeStyle = 'rgba(46, 32, 22, 0.8)';
        ctx.lineWidth = 0.9;
        ctx.strokeRect(wt.x - ts * 0.5, wt.y - ts * 0.5, ts, ts);
      }
    }
    ctx.restore();
  }
  function drawHumanVectors(ctx) {
    if (!App.showHuman || !App.state) return;
    if (Math.round(Number(App.webglParams.styleMode || 0)) === 2) return;
    var hv = App.humanVectors || {};
    var towns = hv.towns || [];
    var roads = hv.roads || [];
    if (!towns.length && !roads.length) return;
    var s = App.view.scale;
    var fit = getFitScale();
    var zoom = fit > 1e-6 ? s / fit : 1;
    var near = zoom >= 8;
    var pxPerCell = (App.state && App.state.width) ? (s / App.state.width) : (s / 1024);
    var worldH = s * worldAspect();
    ctx.save();
    ctx.beginPath();
    ctx.rect(App.view.offX, App.view.offY, s, worldH);
    ctx.clip();
    var nearRoads = near && roads.length;
    if (nearRoads) {
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (var r = 0; r < roads.length; r++) {
        var coords = (roads[r] && roads[r].coords) || [];
        if (coords.length < 2) continue;
        var pts = [];
        for (var ci = 0; ci < coords.length; ci++) pts.push(lonLatToScreen(coords[ci][0], coords[ci][1]));
        var lw = Math.max(2.0, Math.min(5.0, 1.3 + zoom * 0.13));
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (var pi = 1; pi < pts.length - 1; pi++) {
          var mx = (pts[pi].x + pts[pi + 1].x) * 0.5;
          var my = (pts[pi].y + pts[pi + 1].y) * 0.5;
          ctx.quadraticCurveTo(pts[pi].x, pts[pi].y, mx, my);
        }
        ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
        ctx.strokeStyle = 'rgba(52, 42, 32, 0.42)';
        ctx.lineWidth = lw + 1.8;
        ctx.stroke();
        ctx.strokeStyle = 'rgba(205, 180, 138, 0.72)';
        ctx.lineWidth = lw;
        ctx.stroke();
      }
    }
    var palette = ['#a55d43', '#96553d', '#746e66', '#67625c', '#b18560', '#8c5b48'];
    for (var t = 0; t < towns.length; t++) {
      var tw = towns[t];
      var p = lonLatToScreen(tw.lon, tw.lat);
      if (p.x < App.view.offX - 48 || p.x > App.view.offX + s + 48 ||
          p.y < App.view.offY - 48 || p.y > App.view.offY + worldH + 48) continue;
      if (!near) {
        /* 古典图标接管城镇点位时不再画旧小圆点（位图未就绪由图标层回落绘制） */
        if (!humanIconPlanned(tw, zoom)) {
        var dr = Math.max(2.2, Math.min(4.4, 1.6 + (tw.radius_cells || 1) * 0.9));
        ctx.beginPath();
        ctx.arc(p.x, p.y, dr + 1.5, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 246, 228, 0.84)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(p.x, p.y, dr, 0, Math.PI * 2);
        ctx.fillStyle = '#8f4d36';
        ctx.fill();
        ctx.lineWidth = 1.0;
        ctx.strokeStyle = 'rgba(40, 28, 20, .76)';
        ctx.stroke();
        }
      } else {
        var rad = Math.max(6.0, Math.min(52.0, (tw.radius_cells || 1) * pxPerCell * 0.95));
        var seed = _hashStr(tw.id + '|' + tw.name);
        drawTownCity(ctx, tw, p, rad, seed);
      }
      ctx.save();
      ctx.font = (near ? '600 12px' : '12px') + ' "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      var nrad = Math.max(6.0, Math.min(52.0, (tw.radius_cells || 1) * pxPerCell * 0.95));
      var lx = p.x + (near ? (nrad + 8) : (humanIconPlanned(tw, zoom) ? 15 : 7));
      var ly = p.y - (near ? 2 : 8);
      ctx.lineWidth = 3.0;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
      ctx.strokeText(tw.name, lx, ly);
      ctx.fillStyle = near ? 'rgba(48, 35, 25, 0.94)' : 'rgba(56, 40, 28, 0.96)';
      ctx.fillText(tw.name, lx, ly);
      ctx.restore();
    }
    ctx.restore();
  }
  function drawRiverNodes(ctx) {
    if (App.mode !== 'river' || !App.showNodes) return;
    var feats = (App.rivers && App.rivers.features) || [];
    var s = App.view.scale;
    ctx.save();
    for (var i = 0; i < feats.length; i++) {
      var feat = feats[i];
      var props = feat.properties || {};
      if (App.selectedRiverId && props.river_id !== App.selectedRiverId) continue;
      if (!App.selectedRiverId && feats.length > 8 && i > 3) continue;
      var coords = (feat.geometry && feat.geometry.coordinates) || [];
      for (var k = 0; k < coords.length; k++) {
        var p = lonLatToScreen(coords[k][0], coords[k][1]);
        var r = props.river_id === App.selectedRiverId ? 4.2 : 3.0;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fillStyle = props.river_id === App.selectedRiverId ? '#ffe4ac' : '#bfeaff';
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = '#0a1a27';
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  function drawDragPreview(ctx) {
    var d = App.drag;
    if (!d) return;
    ctx.save();
    if (d.type === 'draw' && d.points && d.points.length) {
      ctx.strokeStyle = 'rgba(255,220,140,.95)';
      ctx.lineWidth = 2.2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      for (var i = 0; i < d.points.length; i++) {
        var p = lonLatToScreen(d.points[i][0], d.points[i][1]);
        if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      for (var k = 0; k < d.points.length; k += Math.max(1, Math.floor(d.points.length / 10))) {
        var q = lonLatToScreen(d.points[k][0], d.points[k][1]);
        ctx.beginPath(); ctx.arc(q.x, q.y, 2.6, 0, Math.PI * 2);
        ctx.fillStyle = '#ffd98a'; ctx.fill();
      }
    } else if (d.type === 'erase') {
      var r = App.eraserRadius;
      if (d.points && d.points.length) {
        for (var j = 0; j < d.points.length; j++) {
          var e = lonLatToScreen(d.points[j][0], d.points[j][1]);
          ctx.beginPath(); ctx.arc(e.x, e.y, r, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(207,106,106,.16)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(240,150,150,.8)'; ctx.lineWidth = 1.2; ctx.stroke();
        }
      }
    }
    ctx.restore();
  }
  function drawBrushCursor(ctx) {
    if (App.mode !== 'sculpt' || !App.pointer.inside || App.drag) return;
    var st = App.state;
    if (!st) return;
    var p = App.pointer;
    var rPx = Math.max(3, App.brushRadius * App.view.scale / st.width);
    ctx.save();
    ctx.beginPath();
    ctx.arc(p.x, p.y, rPx, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(217,180,108,.07)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(242,217,164,.92)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }
  function drawGraticule(ctx) {
    var st = App.state;
    if (!st) return;
    var s = App.view.scale;
    var worldH = s * worldAspect();
    ctx.save();
    ctx.beginPath();
    ctx.rect(App.view.offX, App.view.offY, s, worldH);
    ctx.clip();
    ctx.strokeStyle = 'rgba(196,220,244,.13)';
    ctx.lineWidth = 1;
    for (var lon = -150; lon <= 150; lon += 30) {
      var a = lonLatToScreen(lon, -90);
      var b = lonLatToScreen(lon, 90);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    for (var lat = -60; lat <= 60; lat += 30) {
      var c = lonLatToScreen(-180, lat);
      var d = lonLatToScreen(180, lat);
      ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.stroke();
    }
    ctx.restore();
  }
  function render() {
    var canvas = $('overlay2d');
    var ctx = canvas.getContext('2d');
    var cs = App.canvasSize;
    ctx.setTransform(cs.dpr, 0, 0, cs.dpr, 0, 0);
    ctx.clearRect(0, 0, cs.w, cs.h);
    App.debug.overlayRenders = (App.debug.overlayRenders || 0) + 1;
    var panel = $('mapPanel');
    var webglMode = !!(App.layer === 'webgl' && App.glCtrl && webglSupported());
    if (App.layer === 'webgl' && !webglMode) {
      App.realtimeOn = false;
      App.layer = bakedFallbackLayer(App.viewKey);
      panel.classList.remove('webgl-active');
      syncLayerButtons();
      updateWebglLoop();
    }
    panel.classList.toggle('webgl-active', webglMode);
    if (!webglMode) {
      // zero-compositing solid backdrop matching canvas alpha:false clear colour
      ctx.fillStyle = '#141a24';
      ctx.fillRect(0, 0, cs.w, cs.h);
    }
    if (!App.state) return;
    var st = App.state;
    var s = App.view.scale;
    var aspect = st.height / st.width;
    var worldH = s * aspect;
    var layer = App.layer;
    if (layer === 'webgl') layer = bakedFallbackLayer(App.viewKey);
    if (layer === 'climate' && !st.has_climate) layer = 'terrain';
    if (layer === 'terray' && !st.has_terray_ortho) layer = 'terrain';
    if (webglMode && !App.soilLayer) {
      App.glCtrl.loadState(st);
      drawWebglOnce();
    } else {
      var z = Math.max(0, Math.min(st.max_zoom, Math.round(Math.log2(Math.max(1, s / 256)))));
      var tileDisp = s / Math.pow(2, z);
      var nx = Math.pow(2, z);
      var hz = Math.max(1, Math.round(256 * Math.pow(2, z) * aspect));
      var ny = Math.ceil(hz / 256);
      var tx0 = Math.floor((0 - App.view.offX) / tileDisp) - 1;
      var tx1 = Math.ceil((cs.w - App.view.offX) / tileDisp) + 1;
      var ty0 = Math.floor((0 - App.view.offY) / tileDisp) - 1;
      var ty1 = Math.ceil((cs.h - App.view.offY) / tileDisp) + 1;
      tx0 = Math.max(0, tx0); tx1 = Math.min(nx - 1, tx1);
      ty0 = Math.max(0, ty0); ty1 = Math.min(ny - 1, ty1);
      for (var ty = ty0; ty <= ty1; ty++) {
        for (var tx = tx0; tx <= tx1; tx++) {
          var url = tileUrl(layer, z, tx, ty);
          var img = getTileImage(url);
          var rec = App.tileImgs.get(url);
          if (rec && rec.loaded) {
            var dx = App.view.offX + tx * tileDisp;
            var dy = App.view.offY + ty * tileDisp;
            ctx.drawImage(img, dx, dy, tileDisp + 0.6, tileDisp + 0.6);
          }
        }
      }
      // ---- soil / geology analysis overlay (semi transparent over the hillshade) ----
      if (App.soilLayer && st.has_climate) {
        var soilKind = 'soil_' + App.soilLayer;
        ctx.save();
        ctx.globalAlpha = 0.78;
        for (var sty = ty0; sty <= ty1; sty++) {
          for (var stx = tx0; stx <= tx1; stx++) {
            var surl = tileUrl(soilKind, z, stx, sty);
            var simg = getTileImage(surl);
            var srec = App.tileImgs.get(surl);
            if (srec && srec.loaded) {
              ctx.drawImage(simg, App.view.offX + stx * tileDisp,
                            App.view.offY + sty * tileDisp, tileDisp + 0.6, tileDisp + 0.6);
            }
          }
        }
        ctx.restore();
      }
    }
    // world frame: subtle inner hairline + deeper outer stroke for bright basemaps
    ctx.save();
    ctx.strokeStyle = 'rgba(0,0,0,.55)';
    ctx.lineWidth = 4;
    ctx.strokeRect(App.view.offX, App.view.offY, s, worldH);
    ctx.strokeStyle = 'rgba(205,220,235,.38)';
    ctx.lineWidth = 1;
    ctx.strokeRect(App.view.offX, App.view.offY, s, worldH);
    ctx.restore();
    if (App.showGraticule) drawGraticule(ctx);
    if (App.showOcean) drawStreamlines(ctx);
    if (App.showRivers) drawRivers(ctx);
    if (App.showHuman) drawHumanVectors(ctx);
    drawRiverNodes(ctx);
    drawDragPreview(ctx);
    drawBrushCursor(ctx);
    // 顶层画布（云层之上）：弧形地名标注 + 古典图标（云不挡地名）
    var topCtx = null;
    var topCv = $('overlayTop');
    if (topCv && (App.labels.enabled || App.showHuman || App.wikiAnim)) {
      topCtx = topCv.getContext('2d');
      if (topCtx) {
        var tdpr = App.canvasSize.dpr || 1;
        topCtx.setTransform(tdpr, 0, 0, tdpr, 0, 0);
        topCtx.clearRect(0, 0, App.canvasSize.w, App.canvasSize.h);
      }
    }
    if (App.labels.enabled && labelsTarget() === 'overlay') labelsDrawOverlay(false, topCtx);
    // 人文城镇古典图标：绘于地名标注之后，按当前帧标注矩形避让（不与弯曲地名叠糊）
    if (App.showHuman) drawHumanIcons(topCtx);
    // 百科定位脉冲环（≤1.2s，动画结束即停 rAF）
    if (App.wikiAnim) drawWikiPulse(topCtx);
    // DOM 装饰（指南针玫瑰 / 菱形分割线）：主题切换时自动换用对应配色
    iconsApplyDecor();
    labelsAfterDraw();
    labelsDrawPreview(ctx);
    // 云层独立画布：仅在地图重绘时补一帧，保持与相机同步；云层自身 rAF 不回调 requestRender
    if (App.clouds.enabled) {
      cloudStartLoop();
      if (!App.clouds.raf) cloudDrawFrame();
    }
  }

  /* ---------------- UI rendering ---------------- */
  function kvHTML(rows) {
    var h = '';
    for (var i = 0; i < rows.length; i++) {
      h += '<div class="k">' + esc(rows[i][0]) + '</div><div class="v">' + esc(rows[i][1]) + '</div>';
    }
    return h;
  }
  function climateStateLabel(st) {
    if (!st.has_climate) return '未重算（点击 ⚡ 重算物理气候与洋流）';
    if (st.climate_stale) return '已修改地形/河道，气候待重算';
    return '已计算 · v' + st.climate_version;
  }
  function renderProjectInfo() {
    var st = App.state;
    if (!st) return;
    $('projectInfo').innerHTML = kvHTML([
      ['工程名', st.name],
      ['高分辨率网格', st.width + ' × ' + st.height + '（等距圆柱）'],
      ['引擎网格', st.engine_width + ' × ' + st.engine_height + '（面积加权）'],
      ['陆地 / 海洋格', fmtInt(st.land_count) + ' / ' + fmtInt(st.ocean_count)],
      ['河网条数', String(st.river_count) + '（其中自动 D8 可清空）'],
      ['内陆湖泊', String(st.lakes_count)],
      ['气候状态', climateStateLabel(st)],
      ['覆写条目', String((st.overrides && st.overrides.overrides || []).length)],
      ['标准目录', st.files.project_dir]
    ]);
    $('projMeta').textContent = st.width + '×' + st.height + ' · 引擎 ' + st.engine_width + '×' + st.engine_height +
      (st.has_climate ? (st.climate_stale ? ' · 气候待重算' : ' · 气候 ✓') : ' · 未重算气候');
    $('terrainInfo').innerHTML = kvHTML([
      ['雕刻笔数', String(st.terrain_sculpt_count)],
      ['地形版本', String(st.terrain_version)],
      ['河网版本', String(st.river_version)],
      ['气候版本', String(st.climate_version)],
      ['气候待重算', st.climate_stale ? '是（请重新点击重算）' : '否'],
      ['DEM SHA1', String(st.checksum).slice(0, 16) + '…']
    ]);
    $('sculptStat').textContent = '雕刻笔数：' + st.terrain_sculpt_count + ' · 地形版本 v' + st.terrain_version;
  }
  function renderTerrainStatsOnly() {
    var st = App.state;
    if (!st) return;
    $('terrainInfo').innerHTML = kvHTML([
      ['雕刻笔数', String(st.terrain_sculpt_count)],
      ['地形版本', String(st.terrain_version)],
      ['河网版本', String(st.river_version)],
      ['气候版本', String(st.climate_version)],
      ['气候待重算', st.climate_stale ? '是（请重新点击重算）' : '否'],
      ['DEM SHA1', String(st.checksum || '').slice(0, 16) + '…']
    ]);
    $('sculptStat').textContent = '雕刻笔数：' + st.terrain_sculpt_count + ' · 地形版本 v' + st.terrain_version;
    renderProjectInfo();
    renderEngineInfo();
  }
  function renderLegend() {
    var st = App.state;
    var box = $('legend');
    if (!st) { box.innerHTML = ''; return; }
    box.classList.remove('lgClimate', 'collapsed');
    if (App.soilLayer) { renderSoilLegend(box, st); return; }
    var collapsed = App.legendCollapsed;
    var title = '';
    var body = '';
    if (App.layer === 'webgl') {
      box.classList.add('lgClimate');
      var styleMode = Math.max(0, Math.min(2, Math.round(Number(App.webglParams.styleMode || 0))));
      title = (styleMode === 1 ? '实时分层设色 (WebGL2) · 16 位高程 + 长投影'
        : (styleMode === 2 ? '实时白模雕山 (WebGL2) · 16 位高程 + 长投影'
          : '实时卫星 (WebGL2) · Hex-Tiling + Height-Blend'));
      var wi = (App.glCtrl && App.glCtrl.getInfo) ? App.glCtrl.getInfo() : null;
      if (styleMode === 1) {
        if (App.webglParams.palette === 'fresh') {
          title = '实时分层设色 · 史图清新 (WebGL2)';
          body += '<div class="lgDesc">史图清新：明亮浅青绿平原 #b5d08e → 奶油黄绿丘陵 #d6d294 → 暖杏陶赭高原 #dc9f68；极轻柔和的浅灰绿低反差阴影（绝不压黑）+ 清澈钴蓝 #256be0 干净细河。</div>';
          body += '<div class="lgGrad" style="background:linear-gradient(90deg,#b5d08e 0%,#d6d294 36%,#dc9f68 60%,#e6bd93 78%,#ecdcc0 90%,#f5f1e6 100%)"></div>';
          body += '<div class="lgTicks"><span>0m 平原</span><span>650m 丘陵</span><span>1500m 高原</span><span>3600m+ 高地</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#b5d08e"></span><span class="lgName">0–140m 明亮浅青绿平原</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#d6d294"></span><span class="lgName">140–650m 奶油黄绿丘陵</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#dc9f68"></span><span class="lgName">650–1500m 暖杏陶赭高原</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#e6bd93"></span><span class="lgName">1500–2600m 淡暖沙丘高地</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#ecdcc0"></span><span class="lgName">2600–3600m 奶油色高地</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#f5f1e6"></span><span class="lgName">3600m+ 柔白雪顶</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#a9d2d6"></span><span class="lgName">浅海 / 大陆架（清新浅青）</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#33688f"></span><span class="lgName">深海（沉稳钢蓝，不压黑）</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#256be0"></span><span class="lgName">清澈钴蓝细河 #256be0</span></div>';
        } else {
          body += '<div class="lgDesc">实时分层设色：连续高程/水深色带（无阶梯渐变）+ RG8 16 位高程宏观法线 + 16 步定向长投影 + 多半径山谷 AO；太阳方位角/高度角/起伏/长投影/宏观对比与 315°/20° 默认光照全部实时联动。</div>';
          body += '<div class="lgGrad"></div><div class="lgTicks"><span>-3200m</span><span>海面 0</span><span>1500m</span><span>4200m+</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#8fbf6f"></span><span class="lgName">0–250m 低地绿 / 湿润海岸</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#c2c478"></span><span class="lgName">250–800m 黄绿 / 淡赭</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#ccb070"></span><span class="lgName">800–1500m 暖赭</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#a6805c"></span><span class="lgName">1500–2400m 棕黄</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#948a85"></span><span class="lgName">2400–3300m 高山灰</span></div>';
          body += '<div class="lgRow"><span class="sw" style="background:#f2f5fa"></span><span class="lgName">3300–4200m+ 雪白</span></div>';
          if (App.showHuman) {
            body += '<div class="lgRow"><span class="sw" style="background:#b08a4f"></span><span class="lgName">人文农田拼布（仅低地河谷，色带内轻度融合）</span></div>';
          }
        }
      } else if (styleMode === 2) {
        body += '<div class="lgDesc">实时白模雕山：暖白石膏山体 + 深石板蓝灰海面，由 RG8 16 位高程连续宏观法线、16 步定向长投影与多半径山谷 AO 雕刻立体感；太阳方位角/高度角/起伏/长投影/宏观对比实时拖动。</div>';
        body += '<div class="lgRow"><span class="sw" style="background:#e6dfd1"></span><span class="lgName">暖白石膏山体（clay sculpt）</span></div>';
        body += '<div class="lgRow"><span class="sw" style="background:#28313a"></span><span class="lgName">深石板蓝灰海面 / 湖泊</span></div>';
        body += '<div class="lgDesc" style="color:#b9c7d4">白模雕山为纯自然雕塑模式，不叠加人文农田/城镇层。</div>';
      } else {
        body += '<div class="lgDesc">WebGL2 实时着色：Hex-Tiling 六边形网格 3 次随机旋转/偏移采样并保对比度/亮度融合；材质按微高度竞争性陡峭混合（窄 contrast 窗口）。底层 RG8 16 位高程 + Canvas2D 顶层矢量河网/洋流/经纬网共用同一相机变换。</div>';
        body += '<div class="lgRow"><span class="sw" style="background:#132d4a"></span><span class="lgName">洋底 / 大陆架（ocean_bed）</span></div>';
        body += '<div class="lgRow"><span class="sw" style="background:#7fb069"></span><span class="lgName">温带冲积平原 / 草地（plains_fertile）</span></div>';
        body += '<div class="lgRow"><span class="sw" style="background:#2f6f48"></span><span class="lgName">森林微冠层（forest_canopy）</span></div>';
        body += '<div class="lgRow"><span class="sw" style="background:#c79a5b"></span><span class="lgName">干旱草原 / 砂砾（steppe_arid）</span></div>';
        body += '<div class="lgRow"><span class="sw" style="background:#6d7478"></span><span class="lgName">高山花岗岩（rock_alpine）</span></div>';
        body += '<div class="lgRow"><span class="sw" style="background:#f4f8fb"></span><span class="lgName">积雪 / 风雪纹（snow_ice）</span></div>';
        if (App.showHuman) {
          body += '<div class="lgRow"><span class="sw" style="background:#b08a4f"></span><span class="lgName">人文农田真实碎田（诺曼底林篱 EOX · 仅适宜河谷）</span></div>';
        }
      }
      body += '<div class="lgDesc">太阳方位角 ' + Math.round(App.webglParams.sunAzimuth) + '° · 高度角 ' +
        Math.round(App.webglParams.sunElev) + '° · 起伏 ' + Number(App.webglParams.relief).toFixed(2) +
        '× · 长投影 ' + Number(App.webglParams.shadowStrength).toFixed(2) +
        '× · 宏观对比 ' + Number(App.webglParams.macroContrast).toFixed(2) +
        '× · 风格 ' + ['实时卫星', '实时分层设色', '实时白模'][styleMode] +
        ' · 平铺密度 ' + Number(App.webglParams.tileDensity).toFixed(2) + '×' +
        (styleMode === 1 ? (' · 色板 ' + (App.webglParams.palette === 'fresh' ? '史图清新' : '欧式深海')) : '') + '</div>';
      if (App.showHuman && styleMode !== 2) {
        var hs = App.humanStats;
        body += '<div class="lgDesc" style="color:#f0cf9b">人文叠加：' +
          (hs ? ('耕地占陆地 ' + ((hs.farm_fraction_of_land || 0) * 100).toFixed(1) + '% · 城镇 ' +
            (hs.towns || 0) + ' 座 / 土路 ' + (hs.roads || 0) + ' 条 · 高海拔误铺 ' +
            ((hs.high_altitude_human_pixels !== undefined) ? hs.high_altitude_human_pixels : (hs.high_altitude_farm_pixels || 0)) +
            ' 像素（仅在低地河谷融合，雪山/峭壁零误铺）')
            : '加载人文掩膜…') + '</div>';
      }
      if (wi && wi.ready && styleMode !== 2) {
        body += '<div class="lgDesc" style="color:#9bdcf7">' +
          (wi.climate_fallback ? '当前工程未重算气候：湿润/温度权重由纬度、高程、河谷回退生成；重算后自动切换真实气候带与雨影。'
            : '权重来自工程气候场：湿润度 / 归一化温度 / 宏观坡度 / 林草权重，实时跟随气候带与雨影变化。') + '</div>';
      }
    } else if (App.layer === 'climate' && st.has_climate) {
      box.classList.add('lgClimate');
      title = 'Peel 30 类中文动态图例';
      var lg = st.legend || [];
      var counts = (st.climate && st.climate.class_counts) || [];
      body += '<div class="lgDesc">按 uuz 12 个月气温/降水降尺度后动态判定，叠加 climate_overrides.json。共 30 类，当前非零 ' +
        lg.filter(function (x) { return x.count > 0; }).length + ' 类；海洋格不参与陆地分类。</div>';
      body += '<div style="overflow-y:auto;">';
      for (var i = 0; i < lg.length; i++) {
        var it = lg[i];
        body += '<div class="lgRow"><span class="sw" style="background:' + esc(it.color) + '"></span>' +
          '<span class="lgCode">' + esc(it.code) + '</span>' +
          '<span class="lgName" title="' + esc(it.name) + '">' + esc(it.name) + '</span>' +
          '<span class="lgCnt">' + (it.count ? fmtInt(it.count) : '0') + '</span></div>';
      }
      body += '</div>';
      body += '<div class="lgDesc" style="margin-top:5px;border-top:1px solid rgba(255,255,255,.08);padding-top:5px">' +
        (App.showOcean ? '洋流流线：<span style="color:#ff8b64">暖流</span>（SST 高于纬向均值） / <span style="color:#69c8ff">寒流</span>（SST 低于纬向均值），全部零上陆 RK2。' : '勾选 [洋流] 叠加零上陆 RK2 平滑流线。') + '</div>';
    } else {
      title = '海拔 · 地形河网图例';
      body += '<div class="lgDesc">分层设色 + Hillshade（脏瓦片 48px 外扩边距后裁切，接缝一致）。</div>';
      body += '<div class="lgGrad"></div><div class="lgTicks"><span>-5000m</span><span>0</span><span>2500m</span><span>5000m+</span></div>';
      body += '<div class="lgDesc" style="margin-top:6px;color:#ead7b2;font-weight:600">河流 3 级宽度 · f^0.85 沿程渐宽（宽度倍率 ' + App.widthScale.toFixed(2) + '×）</div>';
      var previews = [
        [1, '1·大江主干 1.0→5.0 px'],
        [2, '2·一级支流 0.7→2.6 px'],
        [3, '3·细溪 0.5→1.3 px']
      ];
      for (var k = 0; k < previews.length; k++) {
        var t = previews[k][0];
        body += '<div class="lgRow"><span class="sw" style="background:' + TIER_COLORS[t] + ';border-radius:50%"></span>' +
          '<span class="lgName" style="white-space:normal">' + previews[k][1] + '</span></div>';
      }
      body += '<div class="lgDesc">16K 导出图与罗宾逊海报共享同一河宽函数（按地图宽度归一）。</div>';
      if (st.has_climate) {
        body += '<div class="lgDesc" style="color:#9bdcf7">当前工程已有气候输出：切换到 [柯本气候] 查看 Peel 30 类中文图例，勾选 [洋流] 查看 RK2 流线。</div>';
      }
    }
    box.innerHTML = '<div class="lgTitle" id="legendTitle"><span>' + esc(title) + '</span><span>' + (collapsed ? '▸' : '▾') + '</span></div>' +
      '<div class="lgBody' + (collapsed ? ' hidden' : '') + '">' + body + '</div>';
    var titleEl = $('legendTitle');
    if (titleEl) {
      titleEl.onclick = function () {
        App.legendCollapsed = !App.legendCollapsed;
        renderLegend();
      };
    }
  }
  function renderOverrides() {
    var st = App.state;
    var box = $('overrideList');
    if (!st) { box.innerHTML = ''; return; }
    var ovs = ((st.overrides && st.overrides.overrides) || []);
    if (!ovs.length) {
      box.innerHTML = '<div class="hint" style="margin-top:4px">暂无覆写。添加后写入 climate_overrides.json；重新调用 uuz 引擎后仍自动叠加。</div>';
      return;
    }
    var h = '';
    for (var i = 0; i < ovs.length; i++) {
      var o = ovs[i];
      h += '<div class="override-item"><div class="ov-main"><b>' + esc(o.label || o.note || o.id) + '</b>' +
        '<small>' + esc(fmt(o.lon, 2)) + '°, ' + esc(fmt(o.lat, 2)) + '° · 半径 ' + esc(fmt(o.radius_deg, 1)) + '° · ΔT ' +
        esc(fmt(o.temp_delta_c, 1)) + '°C · 降水×' + esc(fmt(o.precip_scale, 2)) +
        (o.climate_code ? ' · 强制 ' + esc(o.climate_code) : '') + '</small></div>' +
        '<button data-del-ov="' + esc(o.id) + '">删</button></div>';
    }
    box.innerHTML = h;
    var btns = box.querySelectorAll('[data-del-ov]');
    for (var j = 0; j < btns.length; j++) {
      btns[j].onclick = function () { deleteOverride(this.getAttribute('data-del-ov')); };
    }
  }
  function renderEngineInfo() {
    var st = App.state;
    if (!st) return;
    var caps = st.capabilities || {};
    var eng = caps.engine || {};
    var badge = $('engineBadge');
    badge.textContent = eng.engine_kind === 'mock' ? 'Mock 协议兼容' : 'uuz 外部引擎';
    badge.className = 'badge ' + (eng.engine_kind === 'mock' ? 'b-warn' : 'b-ok');
    var rows = [
      ['引擎', eng.label || '—'],
      ['Node', (eng.node_version || '—') + ' · ' + String(eng.node_path || '—').split('\\').pop()],
      ['CLI 入口', eng.engine_path || '—'],
      ['输出目录', 'climate_output/（tmp+rename 原子写入）'],
      ['状态', st.has_climate ? (st.climate_stale ? '气候已计算，但地形/河道已修改，待重算' : '气候输出已就绪') : '尚未重算气候'],
    ];
    $('engineInfo').innerHTML = kvHTML(rows);
    var cl = st.climate;
    var diag = '';
    if (cl) {
      var d = cl.diagnostics || {};
      var rb = d.radiativeBalance || {};
      var mf = d.monsoonFeedback || {};
      var om = d.oceanMetrics || {};
      var stats = d.stats || {};
      diag += '<div class="diag-card"><b>气候统计</b> · MAT 陆地均值 <b>' + esc(fmt(cl.MAT_land_mean_c, 2)) + '°C</b> · MAP <b>' +
        esc(fmt(cl.MAP_land_mean_mm, 1)) + ' mm</b><br>引擎耗时 ' + esc(fmt(cl.elapsed_ms, 0)) + ' ms · 覆写叠加 ' +
        String(cl.override_applied || 0) + ' 条 · 流线 ' + String(cl.streamline_count || 0) + ' 条 · 瓦片 ' + String(cl.baked_tiles || '缓存') + '</div>';
      diag += '<div class="diag-card"><b>辐射闭合</b> · 迭代 ' + esc(rb.iterations !== undefined ? rb.iterations : '—') +
        ' 次 · maxResidualK ' + esc(rb.maxResidualK !== undefined ? rb.maxResidualK : '—') +
        ' · <span class="' + (rb.converged ? 'ok' : 'bad') + '">' + (rb.converged ? '已收敛' : '未收敛') + '</span></div>';
      diag += '<div class="diag-card"><b>季风反馈</b> · 迭代 ' + esc(mf.iterations !== undefined ? mf.iterations : '—') +
        ' 次 · ΔU ' + esc(mf.maxDeltaU !== undefined ? mf.maxDeltaU : '—') + ' · ΔP ' +
        esc(mf.maxDeltaPrecip !== undefined ? mf.maxDeltaPrecip : '—') +
        ' · <span class="' + (mf.converged ? 'ok' : 'bad') + '">' + (mf.converged ? '已收敛' : '未收敛') + '</span></div>';
      diag += '<div class="diag-card"><b>海洋指标</b> · 西/东边界流速比 <b>' + esc(fmt(om.westEastRatio, 2)) +
        '</b> · 陆地最大流速 <b>' + esc(fmt(om.landMaxSpeed, 4)) + ' m/s</b> · 河道盐度耦合 <b>' +
        (om.riverSalinityCoupled ? 'true' : 'false') + '</b></div>';
      if (cl.warnings && cl.warnings.length) {
        diag += '<div class="diag-card"><b>warnings</b><br>' + cl.warnings.map(esc).join('<br>') + '</div>';
      }
    } else {
      diag += '<div class="diag-card">点击顶栏 <b>⚡ 重算物理气候与洋流</b> 调用 <code>node engine_cli.js --project ... --out .../climate_output</code>，随后自动 12 个月降尺度、重烘 <b>assets/tiles_climate</b> 并生成 RK2 流线。</div>';
    }
    $('engineDiag').innerHTML = diag;
  }
  function syncPlanetParamLabels() {
    var els = document.querySelectorAll('#planetParams [data-pp]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.type === 'checkbox') continue;
      var key = el.getAttribute('data-pp');
      var out = document.querySelector('#planetParams [data-pp-val="' + key + '"]');
      if (!out) continue;
      var v = parseFloat(el.value);
      if (!isFinite(v)) { out.textContent = '—'; continue; }
      if (key === 'radius_km' || key === 'sea_level_m') out.textContent = Math.round(v).toLocaleString('en-US');
      else if (key === 'axial_tilt_deg') out.textContent = v.toFixed(1) + '°';
      else if (key === 'surface_pressure_atm') out.textContent = v.toFixed(2) + ' atm';
      else if (key === 'gravity_g') out.textContent = v.toFixed(2) + ' g';
      else out.textContent = v.toFixed(2) + '×';
    }
  }
  function renderPlanetParams() {
    var st = App.state;
    if (!st) return;
    var pp = st.planet_params || {};
    var els = document.querySelectorAll('#planetParams [data-pp]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var key = el.getAttribute('data-pp');
      if (key === 'sea_level_m') {
        if (st.sea_level_m !== undefined && st.sea_level_m !== null) el.value = st.sea_level_m;
        continue;
      }
      if (!(key in pp)) continue;
      if (el.type === 'checkbox') el.checked = !!pp[key];
      else el.value = pp[key];
    }
    syncPlanetParamLabels();
  }
  function renderTD() {
    var st = App.state;
    if (!st) return;
    var cap = (st.capabilities && st.capabilities.terrain_diffusion) || {};
    var card = $('tdCard');
    if (cap.available) {
      card.style.borderColor = 'rgba(140,150,255,.6)';
      $('tdStatus').innerHTML = '<span class="badge b-pro">GPU 就绪</span> ' + esc(cap.gpu || '') + ' · ' + esc(cap.note || '');
    } else {
      card.style.borderColor = 'rgba(140,150,255,.22)';
      $('tdStatus').innerHTML = '<span class="badge">待命</span> ' + esc(cap.note || '未检测到本地 GPU 插件环境');
    }
  }
  function renderGross() {
    var st = App.state;
    if (!st) return;
    $('grossToggle').checked = !!st.gross_extension;
    var panel = $('grossExtensionPanel');
    if (st.gross_extension) {
      panel.classList.remove('hidden');
      $('grossExtensionMsg').textContent = '当前为通用纯净工程：世界观扩展包已开启接口占位，未加载 7,695 格经济槽位 / 民族 / 国家 / 商品数据；仅在加载世界观/剧情扩展包时激活。';
    } else {
      panel.classList.add('hidden');
    }
  }
  function renderRiverList() {
    var feats = (App.rivers && App.rivers.features) || [];
    $('riverCountBadge').textContent = String(feats.length);
    var box = $('riverList');
    if (!feats.length) {
      box.innerHTML = '<div class="hint">暂无河流。在河道编辑模式选择 [✎ 连续自由画河] 拖拽绘制。</div>';
      return;
    }
    var h = '';
    for (var i = 0; i < feats.length; i++) {
      var f = feats[i];
      var p = f.properties || {};
      var rid = String(p.river_id || '');
      var tier = Number(p.tier) || 2;
      var auto = p.source_type === 'auto_d8';
      h += '<div class="river-item' + (rid === App.selectedRiverId ? ' selected' : '') + '" data-rid="' + esc(rid) + '">' +
        '<span class="river-dot" style="background:' + (TIER_COLORS[tier] || TIER_COLORS[2]) + '"></span>' +
        '<span class="rname">' + esc(p.name || rid) + '</span>' +
        '<span class="rmeta">' + esc(TIER_NAMES[tier] || '支流') + ' · ' + (auto ? 'D8' : '手绘') + ' · ' + esc(fmt(p.width_scale, 2)) + '×</span></div>';
    }
    box.innerHTML = h;
    var items = box.querySelectorAll('.river-item');
    for (var j = 0; j < items.length; j++) {
      items[j].onclick = function () {
        App.selectedRiverId = this.getAttribute('data-rid');
        renderRiverList(); requestRender();
      };
    }
  }
  function renderWidthPreview() {
    var wrap = $('widthPreview');
    var canvas = wrap.querySelector('canvas');
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.width = 480; canvas.height = 52;
      wrap.appendChild(canvas);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.clearRect(0, 0, 240, 26);
    ctx.fillStyle = '#0e1823';
    ctx.fillRect(0, 0, 240, 26);
    var ys = [5, 13, 21];
    for (var t = 1; t <= 3; t++) {
      var y = ys[t - 1];
      for (var x = 12; x < 228; x += 4) {
        var f = (x - 12) / 216;
        var w = riverWidthPx(t, f, App.widthScale, 1024);
        ctx.strokeStyle = TIER_COLORS[t];
        ctx.lineWidth = w;
        ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 4, y); ctx.stroke();
      }
    }
  }
  function updateModeUI() {
    var btns = document.querySelectorAll('.mode-btn');
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-mode') === App.mode;
      btns[i].classList.toggle('active', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    var modeIds = ['panelBrowse', 'panelTerrain', 'panelRiver', 'panelHuman', 'panelOverride', 'panelSoil'];
    var activePanel = MODE_PANEL[App.mode] || 'panelBrowse';
    for (var j = 0; j < modeIds.length; j++) {
      var pel = $(modeIds[j]);
      if (pel) pel.classList.toggle('hidden', modeIds[j] !== activePanel);
    }
    if ($('modePillText')) $('modePillText').textContent = MODE_LABELS[App.mode] || App.mode;
    if ($('modePillDot')) $('modePillDot').style.background = MODE_DOT[App.mode] || '#d9b46c';
    var hint = $('toolCardModeHint');
    if (hint) hint.textContent = (MODE_LABELS[App.mode] || App.mode) + ' · 1–6 切换';
    updateCursor();
    updateUndoUI();
    App.debug.lastMode = App.mode;
    requestRender();
  }
  function updateCursor() {
    var c = $('map');
    var cls = 'cursor-grab';
    if (App.spacePan || (App.sm && App.sm.getTransient() === 'space_pan')) cls = 'cursor-grab';
    else if (App.mode === 'sculpt') cls = 'cursor-brush';
    else if (App.mode === 'river') {
      if (App.riverAction === 'eraser') cls = 'cursor-eraser';
      else if (App.riverAction === 'nodes') cls = 'cursor-node';
      else cls = 'cursor-river';
    }
    else if (App.mode === 'soil') cls = 'cursor-brush';
    if (App.drag && App.drag.type === 'pan') cls = 'cursor-grabbing';
    if (App.wikiHoverPlace) cls = 'cursor-pointer';
    c.className = cls;
  }
  function webglSupported() {
    return !!(window.WebGLTerrain && WebGLTerrain.isSupported());
  }
  function styleIndexForView(vk) {
    return vk === 'hypso' ? 1 : (vk === 'clay' ? 2 : 0);
  }
  function bakedFallbackLayer(vk) {
    return vk === 'clay' ? 'clay' : 'terrain';
  }
  function currentViewKey() {
    if (App.layer === 'webgl') {
      var sm = Math.max(0, Math.min(2, Math.round(Number(App.webglParams.styleMode || 0))));
      return ['sat', 'hypso', 'clay'][sm];
    }
    if (App.layer === 'climate') return 'climate';
    if (App.layer === 'terray') return 'terray';
    if (App.layer === 'clay') return 'clay';
    if (App.layer === 'terrain') {
      if (App.viewKey === 'hypso' || App.viewKey === 'clay') return App.viewKey;
      return 'sat';
    }
    return App.viewKey || 'sat';
  }
  function defaultFallbackView() {
    var sm = Math.max(0, Math.min(2, Math.round(Number(App.webglParams.styleMode || 0))));
    App.viewKey = ['sat', 'hypso', 'clay'][sm];
    if (webglSupported() && App.realtimeOn) return 'webgl';
    return bakedFallbackLayer(App.viewKey);
  }
  function syncRealtimeToggle() {
    var rt = $('webglRealtimeToggle');
    if (!rt) return;
    var supp = webglSupported();
    rt.checked = !!(App.realtimeOn && supp);
    rt.disabled = !supp;
    var lab = rt.parentNode;
    if (lab && lab.classList) lab.classList.toggle('disabled', !supp);
  }
  function syncLayerButtons() {
    var vk = currentViewKey();
    var all = document.querySelectorAll('#layerPill button[data-view]');
    for (var i = 0; i < all.length; i++) {
      all[i].classList.toggle('active', all[i].getAttribute('data-view') === vk);
    }
    syncRealtimeToggle();
    if ($('showGraticulePill')) $('showGraticulePill').checked = !!App.showGraticule;
    updateBrightnessClass();
    renderLegend();
  }
  function syncOceanCheckboxes() {
    if ($('showOcean')) $('showOcean').checked = App.showOcean;
    if ($('showOceanPill')) $('showOceanPill').checked = App.showOcean;
    renderLegend();
  }
  function syncHumanCheckboxes() {
    if ($('showHuman')) $('showHuman').checked = App.showHuman;
    if ($('showHumanPill')) $('showHumanPill').checked = App.showHuman;
    renderLegend();
  }
  function renderHumanStatus() {
    var el = $('humanStatus');
    if (!el) return;
    if (!App.showHuman) {
      el.textContent = '人文叠加已关闭：保持 100% 纯自然地理。开启后仅在平坦湿润的河谷冲积平原融合农田，并叠加矢量城镇/土路 LOD。';
      return;
    }
    var hs = App.humanStats;
    if (!hs) {
      el.textContent = '人文叠加已开启：正在加载人文掩膜与城镇/道路矢量…';
      return;
    }
    var badPx = (hs.high_altitude_human_pixels !== undefined) ? hs.high_altitude_human_pixels : (hs.high_altitude_farm_pixels || 0);
    el.textContent = '人文叠加已开启：耕地占陆地 ' + ((hs.farm_fraction_of_land || 0) * 100).toFixed(1) +
      '% · 城镇占陆地 ' + ((hs.town_fraction_of_land || 0) * 100).toFixed(1) +
      '% · 城镇 ' + (hs.towns || 0) + ' 座 / 土路 ' + (hs.roads || 0) + ' 条 · 高海拔误铺 ' +
      badPx + ' 像素';
  }
  async function loadHumanVectors() {
    if (!App.state) return;
    try {
      var man = await api('/api/webgl/manifest?project=' + enc(App.state.name) + '&_=' + Date.now());
      App.humanStats = man.human_stats || null;
      App.humanVectors = man.human_vectors || { towns: [], roads: [] };
      renderHumanStatus();
      requestRender();
    } catch (e) { /* manifest optional until WebGL is ready */ }
  }
  function setHumanOverlay(on) {
    App.showHuman = !!on;
    App.webglParams.humanOverlay = App.showHuman ? 1 : 0;
    if ($('showHuman')) $('showHuman').checked = App.showHuman;
    if ($('showHumanPill')) $('showHumanPill').checked = App.showHuman;
    if (App.layer === 'webgl') renderLegend();
    renderHumanStatus();
    syncWebglControls();
    updateWebglStatus();
    if (App.showHuman) loadHumanVectors();
    saveViewPrefsDebounced();
    requestRender();
  }
  async function generateHuman(seed) {
    if (!App.state) return null;
    if (App.layer !== 'webgl') setLayer('webgl');
    var sd = (seed === undefined || seed === null) ? (Math.floor(Math.random() * 900) + 1) : Number(seed);
    showToast('正在按适宜度生成测试农田 / 城镇…');
    try {
      var res = await post('/api/webgl/human/generate', { project: App.state.name, seed: sd });
      App.humanStats = res.human_stats || App.humanStats;
      if (!App.showHuman) {
        App.showHuman = true;
        App.webglParams.humanOverlay = 1;
        if ($('showHuman')) $('showHuman').checked = true;
        if ($('showHumanPill')) $('showHumanPill').checked = true;
        if (App.layer === 'webgl') renderLegend();
      }
      renderHumanStatus();
      if (App.glCtrl && App.glCtrl.reload) App.glCtrl.reload();
      await loadHumanVectors();
      var hs = App.humanStats || {};
      showToast('人文层已生成：耕地占陆地 ' + ((hs.farm_fraction_of_land || 0) * 100).toFixed(1) +
        '% · 城镇 ' + (hs.towns || 0) + ' 座 · 土路 ' + (hs.roads || 0) + ' 条');
      requestRender();
      return res;
    } catch (e) {
      showToast('人文层生成失败：' + e.message, true);
      return null;
    }
  }
  function renderGallery() {
    var st = App.state;
    var grid = $('galleryGrid');
    if (!st) return;
    var items = st.gallery || [];
    var h = '';
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      h += '<div class="gallery-card"><div class="gallery-card-head"><b>' + esc(it.title) + '</b>' +
        '<div class="row"><button data-regen="' + esc(it.key) + '"' + (App.galleryBusy ? ' disabled' : '') + '>⟳ 重生成</button>' +
        (it.exists ? '<button data-dl="' + esc(it.url) + '">⬇</button>' : '') + '</div></div>' +
        '<div class="desc">' + esc(it.desc) + '</div>';
      if (it.exists && it.url) {
        h += '<img class="gallery-preview" alt="' + esc(it.title) + '" src="' + esc(it.url) + '">';
      } else {
        h += '<div class="gallery-empty">尚未生成<br>点击上方 [⟳ 全部重生成] 按最新地形与手绘河网生成</div>';
      }
      h += '</div>';
    }
    grid.innerHTML = h;
    var regenBtns = grid.querySelectorAll('[data-regen]');
    for (var j = 0; j < regenBtns.length; j++) {
      regenBtns[j].onclick = function () { regenerateGallery(this.getAttribute('data-regen')); };
    }
    var dlBtns = grid.querySelectorAll('[data-dl]');
    for (var k = 0; k < dlBtns.length; k++) {
      dlBtns[k].onclick = function () { window.open(this.getAttribute('data-dl'), '_blank'); };
    }
    var ter = st.terray;
    $('terrayIngestInfo').textContent = ter ? ('已回烘 ' + ter.tile_count + ' 张瓦片 · ' + ter.width + '×' + ter.height) : '尚未回烘';
    $('terrayExportInfo').textContent = '当前地形版本 v' + st.terrain_version + ' · 海洋 NoData -9999';
  }
  function applyState(st, opts) {
    opts = opts || {};
    App.state = st;
    App.projectName = st.name;
    wikiLoadPlaces();   /* 切换工程后重载百科词条 */
    syncSavedFromState(st);
    App.rivers = st.rivers || { type: 'FeatureCollection', features: [] };
    if (App.layer === 'climate' && !st.has_climate) App.layer = defaultFallbackView();
    if (App.layer === 'terray' && !st.has_terray_ortho) App.layer = defaultFallbackView();
    if (App.selectedRiverId) {
      var found = false;
      var feats = App.rivers.features || [];
      for (var i = 0; i < feats.length; i++) {
        if ((feats[i].properties || {}).river_id === App.selectedRiverId) { found = true; break; }
      }
      if (!found) App.selectedRiverId = null;
    }
    // populate class select once
    var sel = $('ovClass');
    if (sel && sel.options.length <= 1 && st.legend) {
      for (var k = 0; k < st.legend.length; k++) {
        var o = document.createElement('option');
        o.value = st.legend[k].code;
        o.textContent = st.legend[k].code + ' · ' + st.legend[k].name;
        sel.appendChild(o);
      }
    }
    $('projectSelect').value = st.name;
    syncLayerButtons();
    renderProjectInfo();
    renderTerrainStatsOnly();
    renderOverrides();
    renderEngineInfo();
    renderPlanetParams();
    renderTD();
    renderGross();
    renderRiverList();
    renderWidthPreview();
    renderGallery();
    if (App.layer === 'webgl') {
      if (!webglSupported() || !ensureWebglController()) {
        App.realtimeOn = false;
        App.layer = bakedFallbackLayer(App.viewKey);
        syncLayerButtons();
      } else {
        App.glCtrl.loadState(st);
      }
    }
    syncWebglControls();
    updateWebglStatus();
    updateWebglLoop();
    updateSavePill();
    updateUndoUI();
    labelsFetch();
    if (opts.fit) fitView(); else requestRender();
  }

  /* ---------------- loading ---------------- */
  async function loadProjects(selectName) {
    var data = await api('/api/projects');
    App.projects = data.projects || [];
    var sel = $('projectSelect');
    sel.innerHTML = '';
    for (var i = 0; i < App.projects.length; i++) {
      var p = App.projects[i];
      var o = document.createElement('option');
      o.value = p.name;
      o.textContent = p.name + (p.has_climate ? ' ✓' : '');
      sel.appendChild(o);
    }
    var name = selectName || (App.state && App.state.name) || (App.projects[0] && App.projects[0].name);
    if (!name) return;
    sel.value = name;
    await loadState(name, { fit: true });
  }
  async function loadState(name, opts) {
    opts = opts || {};
    var st = await api('/api/state?project=' + enc(name));
    App.dirty = false;
    closeProjectMenu();
    var firstLoad = !App.booted;
    App.booted = true;
    App.selectedRiverId = null;
    App.history.stack.length = 0;
    App.history.redo.length = 0;
    App.history.busy = false;
    App.streamlines = { type: 'FeatureCollection', features: [] };
    App.humanVectors = { towns: [], roads: [] };
    App.humanStats = null;
    if (firstLoad) {
      // initial view on first page load only: [仿卫星] via WebGL2 when available (baked fallback otherwise)
      var supp0 = webglSupported();
      App.viewKey = 'sat';
      App.realtimeOn = supp0;
      App.webglParams.styleMode = 0;
      App.layer = supp0 ? 'webgl' : 'terrain';
    } else {
      // project switch: keep the user's current layer + styleMode; gentle fallback only if unavailable
      if (!webglSupported()) App.realtimeOn = false;
      if (App.layer === 'webgl' && !webglSupported()) App.layer = bakedFallbackLayer(App.viewKey);
      if (App.layer === 'webgl') {
        var smKept = Math.max(0, Math.min(2, Math.round(Number(App.webglParams.styleMode || 0))));
        App.viewKey = ['sat', 'hypso', 'clay'][smKept];
      }
    }
    App.showOcean = false;
    App.showHuman = false;
    App.webglParams.humanOverlay = 0;
    hideHover();
    App.tileImgs.clear();
    App.legendCollapsed = false;
    syncOceanCheckboxes();
    if ($('showHuman')) $('showHuman').checked = false;
    if ($('showHumanPill')) $('showHumanPill').checked = false;
    $('showRivers').checked = App.showRivers;
    applyState(st, opts);
    syncWebglControls();
    renderHumanStatus();
    if (st.has_climate) fetchStreamlines();
    if (firstLoad) {
      applyViewPrefsFromSM();
      App.prefsReady = true;
    }
    updateUndoUI();
    loadBookmarks();
    // reset the pinned probe / A-B pins when the project changes
    App.probe = { pinned: false, data: null, lon: null, lat: null };
    App.pins = { A: null, B: null };
    updateProbeUI();
    renderCompare();
    renderClimograph(null);
    var pc = $('probeContent');
    if (pc) {
      pc.innerHTML = '将鼠标悬停在地图上查看海拔、气候中文名、年均温/年降水、土壤湿度与 uuz 物理解释。';
      pc.classList.add('probe-empty');
    }
    var pcoord = $('probeCoords');
    if (pcoord) pcoord.textContent = '—';
    // default override form coords if none
  }
  async function refreshState(preserveLayer) {
    if (!App.state) return;
    var st = await api('/api/state?project=' + enc(App.state.name));
    applyState(st, { fit: false });
    if (App.state.has_climate) fetchStreamlines();
  }
  async function fetchStreamlines() {
    if (!App.state) return;
    try {
      var data = await api('/api/streamlines?project=' + enc(App.state.name));
      App.streamlines = data || { type: 'FeatureCollection', features: [] };
      requestRender();
    } catch (e) { /* ignore */ }
  }
  async function reloadRivers() {
    if (!App.state) return;
    try {
      var data = await api('/api/rivers?project=' + enc(App.state.name));
      App.rivers = data || { type: 'FeatureCollection', features: [] };
      if (App.state) App.state.river_count = (App.rivers.features || []).length;
      renderRiverList();
      labelsFetch();   // 河道变动 -> 弧形河名实时同步
      requestRender();
    } catch (e) { showToast('河网重载失败：' + e.message, true); }
  }

  /* ---------------- hover / explain ---------------- */
  function hideHover() {
    App.hover.active = false;
    var tip = $('hoverTip');
    tip.style.display = 'none';
  }
  function scheduleHover(x, y) {
    App.pointer.x = x; App.pointer.y = y; App.pointer.inside = true;
    if (App.drag) { hideHover(); return; }
    clearTimeout(App.hoverTimer);
    App.hoverTimer = setTimeout(function () { doHover(x, y); }, 120);
  }
  var probeUpgradeBusy = false;
  var probeUpgradeSeq = 0;
  function probeUrl(lon, lat) {
    return '/api/explain?project=' + enc(App.state.name) +
      '&lon=' + Number(lon).toFixed(2) + '&lat=' + Number(lat).toFixed(2);
  }
  async function requestProbe(lon, lat, target) {
    // The studio answers from climate_output/*.bin in milliseconds. The engine
    // explanation is fetched in the background under its own short budget and
    // only attached when it arrives - a probe never blocks the UI.
    var url = probeUrl(lon, lat);
    var data = await api(url);
    if (data && data.explain_pending && !probeUpgradeBusy) {
      probeUpgradeBusy = true;
      var seq = ++probeUpgradeSeq;
      var attempt = 0;
      var tryUpgrade = function () {
        api(url).then(function (d2) {
          if (seq !== probeUpgradeSeq) return;
          if (d2 && d2.explain_source === 'uuz-explain') {
            if (target === 'pin') {
              if (!App.probe || !App.probe.pinned ||
                  Math.abs(Number(App.probe.lon) - Number(lon)) > 0.02) return;
              App.probe = { pinned: true, data: d2, lon: Number(lon), lat: Number(lat) };
              App.hover = { active: true, lon: Number(lon), lat: Number(lat), data: d2,
                            x: App.pointer.x, y: App.pointer.y };
            } else {
              if (!App.hover || !App.hover.active ||
                  Math.abs(Number(App.hover.lon) - Number(lon)) > 0.02) return;
              App.hover = { active: true, lon: Number(lon), lat: Number(lat), data: d2,
                            x: App.hover.x, y: App.hover.y };
            }
            renderHover();
            if (App.probe.pinned) renderClimograph(App.probe.data);
            return;
          }
          if (attempt < 8) {
            attempt++;
            setTimeout(tryUpgrade, 800);
          }
        }).catch(function () {});
      };
      setTimeout(tryUpgrade, 600);
    }
    return data;
  }
  async function doHover(x, y) {
    if (!App.state || App.drag) return;
    if (!insideWorld(x, y)) { hideHover(); return; }
    var ll = screenToLonLat(x, y);
    var lon = Math.max(-180, Math.min(180, negLon(ll.lon)));
    var lat = clampLat(ll.lat);
    App.debug.explainCalls++;
    try {
      var data = await requestProbe(lon, lat, 'hover');
      if (!App.pointer.inside || App.drag) return;
      App.hover = { active: true, lon: lon, lat: lat, data: data, x: x, y: y };
      renderHover();
    } catch (e) {
      // ignore transient
    }
  }
  function climateLineHTML(d) {
    if (d.climate_name) {
      return '<div class="tipClimate"><span class="sw" style="background:' + esc(d.climate_color || '#23374a') + '"></span>' +
        esc(d.climate_code || '') + ' · ' + esc(d.climate_name) + '</div>';
    }
    return '<div class="tipClimate"><span class="sw" style="background:#12304a"></span>' + (d.is_land ? '未知气候' : '海洋格（仅 SST，不读陆地气温）') + '</div>';
  }
  /* --- 主导优势土壤：伴生土类 / 悬停读数（XUZHI-SOIL-002） --- */
  function hoverSoilMoistTxt(d) {
    return (d.soil_moisture !== null && d.soil_moisture !== undefined)
      ? ('土壤湿度 <b>' + fmt(d.soil_moisture, 3) + '</b> · ' + esc(d.soil_note || ''))
      : (d.is_land ? '土壤湿度 —（暂无气候输出）' : '土壤湿度 —（海洋格不参与陆地土壤湿度）');
  }
  function soilCompanionParts(pt, limit) {
    var comps = (pt && pt.companions) || [];
    var parts = [];
    for (var i = 0; i < comps.length; i++) {
      if (!comps[i] || !comps[i].name) continue;
      parts.push(esc(comps[i].name) + ' ' + fmt(comps[i].pct, 0) + '%');
      if (parts.length >= limit) break;
    }
    return parts;
  }
  function currentSoilPoint() {
    var h = App.hover;
    if (!h || !h.active) return null;
    var key = fmt(h.lon, 2) + ',' + fmt(h.lat, 2);
    if (App.soilProbeResKey !== key) return null;
    var res = App.soilProbeRes;
    return (res && res.point) ? res.point : null;
  }
  function soilDominantHtml(pt) {
    if (!pt || !pt.available || !pt.dominant_soil) return '<span class="probe-caliber">读取中…</span>';
    var dom = pt.dominant_soil;
    var parts = soilCompanionParts(pt, 3);
    return '<span class="sw" style="background:' + esc(dom.color || '#888888') + '"></span>' +
      '<b style="color:' + esc(dom.color || '#e6c99c') + '">' + esc(dom.name || '—') + '</b>' +
      ' <span class="soil-lg-code">' + esc(dom.short || dom.code || '') + '</span>' +
      ' <b>' + fmt(dom.pct, 0) + '%</b>' +
      (parts.length ? '<span class="soil-comp">（伴生: ' + parts.join(' · ') + '）</span>' : '');
  }
  function soilCapHtml() {
    if (App.soilLayer !== 'class') return '';
    var pt = currentSoilPoint();
    if (!pt || !pt.available || !pt.dominant_soil) return '';
    var dom = pt.dominant_soil;
    var parts = soilCompanionParts(pt, 2);
    return '<span class="cap-sep">·</span><span class="cap-soil">主导土类 <b>' + esc(dom.name || '—') +
      '</b> ' + fmt(dom.pct, 0) + '%' +
      (parts.length ? '（伴生: ' + parts.join(' · ') + '）' : '') + '</span>';
  }
  function hoverCapHtml(d, soilTxt) {
    return '<span class="cap-dot"></span>' +
      fmt(d.lon, 2) + '°, ' + fmt(d.lat, 2) + '°' +
      soilCapHtml() +
      '<span class="cap-sep">·</span>' + esc(d.surface || (d.is_land ? '陆地' : '海洋')) + ' ' + fmt(d.elevation_m, 0) + ' m' +
      '<span class="cap-sep">·</span>' + esc(d.climate_name || (d.is_land ? '未知气候' : '海洋格（仅 SST）')) +
      '<span class="cap-sep">·</span>年均温 <b>' + fmt(d.annual_temp_c, 2) + '°C</b>' +
      '<span class="cap-sep">·</span>年降水 <b>' + fmt(d.annual_precip_mm, 0) + ' mm</b>' +
      '<span class="cap-sep">·</span>' + soilTxt +
      '<span class="cap-sep">·</span><span class="cap-src">' + esc(d.explain_source || 'explain') + '</span>';
  }
  function renderHover() {
    var h = App.hover;
    if (!h.active || !h.data) return;
    var d = h.data;
    var tip = $('hoverTip');
    var soilTxt = hoverSoilMoistTxt(d);
    // 左下极简 1 行胶囊：坐标 · 地貌 · 气候 · 年均温/年降水 · 土壤湿度 · [主导优势土壤] · 解释来源
    tip.innerHTML = hoverCapHtml(d, soilTxt);
    tip.style.display = 'block';
    // right probe card
    $('probeCoords').textContent = fmt(d.lon, 2) + '°, ' + fmt(d.lat, 2) + '°';
    var sweRow = (d.snow_water_equivalent_mm !== null && d.snow_water_equivalent_mm !== undefined)
      ? '<div class="k">积雪水当量</div><div class="v"><b>' + fmt(d.snow_water_equivalent_mm, 1) + ' mm</b>' +
        (d.snow_water_equivalent_note ? ' <span class="probe-caliber">' + esc(d.snow_water_equivalent_note) + '</span>' : '') + '</div>'
      : '';
    var calibRow = d.caliber_note
      ? '<div class="k">口径对照</div><div class="v probe-caliber-v">' + esc(d.caliber_note) + '</div>'
      : '';
    var probe = '<div class="probe-grid">' +
      '<div class="k">地表 / 海拔</div><div class="v">' + esc(d.surface) + ' · <b>' + fmt(d.elevation_m, 0) + ' m</b></div>' +
      '<div class="k">年均温 / 年降水</div><div class="v">' + fmt(d.annual_temp_c, 2) + '°C / ' + fmt(d.annual_precip_mm, 0) + ' mm' +
        (d.annual_source_note ? ' <span class="probe-caliber">' + esc(d.annual_source_note) + '</span>' : '') + '</div>' +
      '<div class="k">最冷 / 最热月</div><div class="v">' + fmt(d.coldest_month_c, 1) + '°C / ' + fmt(d.hottest_month_c, 1) + '°C</div>' +
      '<div class="k">1月 / 7月风向</div><div class="v">' + esc(d.winter_wind || d.local_winter_wind || '—') + ' / ' + esc(d.summer_wind || d.local_summer_wind || '—') + '</div>' +
      '<div class="k">距海 / 海流</div><div class="v">' + esc(d.ocean_distance_note || '—') + '</div>' +
      '<div class="k">地形雨影</div><div class="v">' + esc(d.rain_shadow || '—') + '</div>' +
      sweRow + calibRow +
      (App.soilLayer === 'class' ? '<div class="k">主导优势土壤</div><div class="v" id="probeSoilDominant" data-testid="probe-soil-dominant">' + soilDominantHtml(currentSoilPoint()) + '</div>' : '') +
      '</div>' + climateLineHTML(d) +
      '<div class="probe-soil">' + soilTxt + '</div>' +
      (d.override_note ? '<div class="probe-soil" style="background:rgba(217,180,108,.09);border-color:rgba(217,180,108,.3);color:#f0dcb4">手动覆写：' + esc(d.override_note) + '</div>' : '') +
      '<details class="probe-fold" data-testid="probe-explain-fold"><summary>成因详述</summary>' +
      '<div class="probe-explain"><span class="uuzTag">' + esc(d.explain_source || 'explain') + '</span>' + esc(d.explanation || '') + '</div>' +
      (d.uuz_explanation ? '<div class="probe-explain"><span class="uuzTag">引擎原文</span>' + esc(d.uuz_explanation) +
        (d.uuz_explanation_note ? ' <span class="probe-caliber">' + esc(d.uuz_explanation_note) + '</span>' : '') + '</div>' : '') +
      '</details>';
    $('probeContent').innerHTML = probe;
    $('probeContent').classList.remove('probe-empty');
    if (!App.probe.pinned) renderClimograph(d);
    loadProbeSoil(h.lon, h.lat);
  }

  /* ---------------- soil & geology analysis layer (XUZHI-SOIL-001) ---------------- */
  var SOIL_LAYER_LABELS = {
    '': '无（常规视图）',
    'class': '主导优势土壤（WRB 17 类）',
    'fertility': '自然肥力 · 0–100',
    'parent': '母质基岩 · 5 类',
    'mineral': '成矿概率 · 金属/煤石/盐',
    'entropy': '土壤不确定性 · 归一化熵'
  };
  var SOIL_GRADIENTS = {
    fertility: 'linear-gradient(90deg,#784628 0%,#d2b45a 50%,#5ab46e 100%)',
    mineral: 'linear-gradient(90deg,#1e283c 0%,#785aa0 50%,#f0d278 100%)',
    entropy: 'linear-gradient(90deg,#466e96 0%,#d7d2a0 50%,#c85a50 100%)'
  };
  function soilCacheBump() {
    App.soilVersion = (App.soilVersion || 0) + 1;
    var kill = [];
    App.tileImgs.forEach(function (rec, url) { if (String(url).indexOf('kind=soil_') >= 0) kill.push(url); });
    for (var i = 0; i < kill.length; i++) App.tileImgs.delete(kill[i]);
  }
  function setSoilStatus(txt, userMsg) {
    var el = $('soilStatus');
    if (el) el.textContent = txt;
    if (userMsg) App.soilStatusUserMsg = true;
  }
  function syncSoilBrushButtons() {
    var pb = document.querySelectorAll('#soilParentButtons button[data-soil-parent]');
    for (var i = 0; i < pb.length; i++) {
      pb[i].classList.toggle('active', App.soilBrush.kind === 'parent' && pb[i].getAttribute('data-soil-parent') === App.soilBrush.value);
    }
    var ab = document.querySelectorAll('#soilAnthroButtons button[data-soil-anthro]');
    for (var j = 0; j < ab.length; j++) {
      ab[j].classList.toggle('active', App.soilBrush.kind === 'anthro' && ab[j].getAttribute('data-soil-anthro') === App.soilBrush.value);
    }
  }
  function closeSoilMenu() {
    var menu = $('soilLayerMenu');
    var pill = $('soilLayerPill');
    var btn = $('btnSoilLayer');
    if (menu) menu.classList.add('hidden');
    if (pill) pill.classList.remove('soil-menu-open');
    var bar = $('layerPill');
    if (bar) bar.classList.remove('soil-menu-open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  function setSoilLayer(kind) {
    kind = kind || '';
    App.soilLayer = kind;
    var btns = document.querySelectorAll('#soilLayerMenu button[data-soil-layer]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', (btns[i].getAttribute('data-soil-layer') || '') === kind);
    }
    var pill = $('soilLayerPill');
    var btn = $('btnSoilLayer');
    if (pill) pill.classList.toggle('soil-on', !!kind);
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.title = kind ? ('分析图层：' + (SOIL_LAYER_LABELS[kind] || kind) + '（半透明叠合地形晕渲）') : '分析图层（土壤 / 地质推理）';
    }
    closeSoilMenu();
    soilCacheBump();
    renderLegend();
    requestRender();
    var st = App.state;
    if (!kind) return;
    if (st && !st.has_climate) { showToast('土壤图层需先完成一次气候重算', true); return; }
    showToast('分析图层：' + (SOIL_LAYER_LABELS[kind] || kind));
  }
  function renderSoilLegend(box, st) {
    var layer = App.soilLayer;
    var head = '<div class="lgTitle"><span>' + esc(SOIL_LAYER_LABELS[layer] || '分析图层') + '</span><span class="hint">陆地占比</span></div>';
    if (!st || !st.has_climate) {
      box.innerHTML = head + '<div class="lgDesc">尚未计算土壤：请先点击「⚡ 重算气候」。<br>土壤推理需要气候输出（MAT / MAP / 干旱度 / 季节性 / 寒月数）。</div>';
      return;
    }
    box.innerHTML = head + '<div class="lgDesc">正在读取土壤分布…</div>';
    var token = (App.soilLegendToken = (App.soilLegendToken || 0) + 1);
    var wantLayer = layer;
    api('/api/soil/legend?project=' + enc(st.name)).then(function (res) {
      if (token !== App.soilLegendToken) return;
      if (App.soilLayer !== wantLayer) return;
      renderSoilLegendRows(box, head, wantLayer, res || {});
    }).catch(function (e) {
      if (token !== App.soilLegendToken) return;
      box.innerHTML = head + '<div class="lgDesc">土壤图例读取失败：' + esc(e.message) + '</div>';
    });
  }
  function renderSoilLegendRows(box, head, layer, res) {
    var body = '';
    if (layer === 'class') {
      body += '<div class="lgDesc">主导优势土壤（WRB 2022 精选 17 类）· 按陆地占比排序 · 悬停地图可读「主导 / 伴生」土类。</div>';
      var shares = res.shares || [];
      for (var i = 0; i < shares.length; i++) {
        var s = shares[i];
        body += '<div class="lgRow soil-lg-row" data-soil-code="' + esc(s.code || '') + '">' +
          '<span class="sw" style="background:' + esc(s.color) + '"></span>' +
          '<span class="lgName">' + esc(s.name) + '</span>' +
          '<span class="soil-lg-code" title="WRB ' + esc(s.code || '') + '">' + esc(s.short || s.code || '') + '</span>' +
          '<span class="soil-lg-pct">' + fmt(s.pct, 2) + '%</span></div>';
      }
      if (!shares.length) body += '<div class="lgDesc">陆地暂无优势土类。</div>';
    } else if (layer === 'parent') {
      body += '<div class="lgDesc">母质基岩 · 手刷为 MANUAL_OVERRIDE，自动推断为 AUTO_INFERRED · 右侧为陆地占比 %。</div>';
      var ps = res.parent_shares || [];
      for (var j = 0; j < ps.length; j++) {
        var pp = ps[j];
        body += '<div class="lgRow soil-lg-row"><span class="sw" style="background:' + esc(pp.color) + '"></span>' +
          '<span class="lgName">' + esc(pp.name) + '</span>' +
          '<span class="soil-lg-pct">' + fmt(pp.pct, 2) + '%</span></div>';
      }
      if (!ps.length) body += '<div class="lgDesc">陆地暂无母质分异。</div>';
    } else if (layer === 'fertility') {
      body += '<div class="lgDesc">自然肥力指数（PHYS_INFERRED，0–100）· 17 类属性表按隶属度加权并叠加母质 / 人类改造修正。</div>';
      body += '<div class="lgGrad" style="background:' + SOIL_GRADIENTS.fertility + '"></div>';
      body += '<div class="lgTicks"><span>0 贫瘠</span><span>50</span><span>100 肥沃</span></div>';
    } else if (layer === 'mineral') {
      body += '<div class="lgDesc">成矿概率（GEOLOGICAL_PROBABILITY）· 由母质 + 高程 + 坡度 + 干旱度推断，<b>非事实断言</b>。</div>';
      body += '<div class="lgGrad" style="background:' + SOIL_GRADIENTS.mineral + '"></div>';
      body += '<div class="lgTicks"><span>0 极低</span><span>金属基底 0.5</span><span>1 高</span></div>';
    } else if (layer === 'entropy') {
      body += '<div class="lgDesc">土壤不确定性熵（归一化 Shannon）· 0 = 单一优势土类，1 = 17 类完全无差别。</div>';
      body += '<div class="lgGrad" style="background:' + SOIL_GRADIENTS.entropy + '"></div>';
      body += '<div class="lgTicks"><span>0 确定</span><span>0.5</span><span>1 极不确定</span></div>';
    }
    box.innerHTML = head + '<div class="lgBody">' + body + '</div>';
  }
  function loadProbeSoil(lon, lat) {
    var box = $('probeSoil');
    if (!box) return;
    if (!App.state || !App.state.has_climate) {
      box.innerHTML = '<details class="probe-fold" data-testid="probe-soil-fold"><summary>土壤与地质</summary>' +
        '<div class="probe-soil-empty">尚未计算土壤：请先重算气候（土壤推理依赖气候输出）。</div></details>';
      return;
    }
    var key = fmt(lon, 2) + ',' + fmt(lat, 2);
    if (App.soilProbeKey === key && App.soilProbeRes) { renderProbeSoil(box, App.soilProbeRes); return; }
    clearTimeout(App.soilProbeTimer);
    App.soilProbeTimer = setTimeout(function () {
      if (!App.state) return;
      App.soilProbeKey = key;
      api('/api/soil?project=' + enc(App.state.name) + '&lon=' + fmt(lon, 4) + '&lat=' + fmt(lat, 4))
        .then(function (res) {
          if (App.soilProbeKey !== key) return;
          App.soilProbeRes = res;
          App.soilProbeResKey = key;
          renderProbeSoil(box, res);
          var domEl = $('probeSoilDominant');
          if (domEl) domEl.innerHTML = soilDominantHtml((res && res.point) ? res.point : null);
          var tip = $('hoverTip');
          if (tip && App.soilLayer === 'class' && App.hover.active && App.hover.data) {
            tip.innerHTML = hoverCapHtml(App.hover.data, hoverSoilMoistTxt(App.hover.data));
          }
        })
        .catch(function () { /* keep the graceful empty state */ });
    }, 120);
  }
  function renderProbeSoil(box, res) {
    if (!box) return;
    var wasOpen = !!(box.querySelector('details') && box.querySelector('details').open);
    var st = res && res.state ? res.state : null;
    var pt = res && res.point ? res.point : null;
    var head = '<details class="probe-fold"' + (wasOpen ? ' open' : '') + ' data-testid="probe-soil-fold"><summary>土壤与地质</summary>';
    if (!st || !st.available) {
      box.innerHTML = head + '<div class="probe-soil-empty">' + esc((st && st.reason) || '请先重算气候') + '</div></details>';
      return;
    }
    if (!pt || !pt.available) {
      box.innerHTML = head + '<div class="probe-soil-empty">' + esc((pt && pt.reason) || '该点暂无土壤数据') + '</div></details>';
      return;
    }
    var members = pt.all_members || [];
    var bar = '';
    var used = 0;
    var names = '';
    for (var i = 0; i < members.length; i++) {
      var m = members[i];
      used += (m.pct || 0);
      bar += '<i style="width:' + fmt(m.pct, 2) + '%;background:' + esc(m.color) + '"></i>';
      names += '<div class="soil-legend-line"><span class="soil-inline-sw" style="background:' + esc(m.color) + '"></span>' +
        esc(m.name) + ' <b>' + fmt(m.pct, 1) + '%</b></div>';
    }
    var rest = Math.max(0, 100 - used);
    if (rest > 0.05) bar += '<i style="width:' + fmt(rest, 2) + '%;background:rgba(140,155,175,.35)"></i>';
    var p = pt.properties || {};
    var props = [
      ['有机质', fmt(p.organic_matter_pct, 2) + '%'],
      ['肥力', fmt(p.fertility_index, 1)],
      ['pH', fmt(p.ph, 2)],
      ['土层', fmt(p.depth_cm, 1) + ' cm'],
      ['盐分', fmt(p.salinity, 3)],
      ['排水', fmt(p.drainage, 3)]
    ];
    var ph = '';
    for (var k = 0; k < props.length; k++) {
      ph += '<div class="soil-prop"><span>' + esc(props[k][0]) + '</span><b>' + esc(props[k][1]) + '</b></div>';
    }
    var tex = '<div class="soil-tex">' +
      '<i style="width:' + fmt(p.sand_pct, 2) + '%;background:#c9a227"></i>' +
      '<i style="width:' + fmt(p.silt_pct, 2) + '%;background:#9aa5b1"></i>' +
      '<i style="width:' + fmt(p.clay_pct, 2) + '%;background:#7f5a49"></i></div>';
    var par = pt.parent_material || {};
    var anth = pt.anthro_tag || {};
    var min = pt.minerals || {};
    var minRows = [['metal_base', '金属基底'], ['metal_precious', '贵金属'], ['coal_clay_lime', '煤石黏土'], ['salt', '盐类']];
    var minHtml = '';
    for (var q = 0; q < minRows.length; q++) {
      var mk = minRows[q][0];
      minHtml += '<span class="soil-mineral"><span class="prob-tag">概率</span>' + esc(minRows[q][1]) + ' <b>' + fmt(min[mk], 3) + '</b></span>';
    }
    var dom = pt.dominant_soil || {};
    var domParts = soilCompanionParts(pt, 3);
    var domLine = '<div class="soil-dominant" data-testid="probe-soil-dominant-line">' +
      '<span class="sw" style="background:' + esc(dom.color || '#888888') + '"></span>' +
      '<span class="soil-dominant-name">' + esc(dom.name || '—') + '</span>' +
      '<span class="soil-lg-code">' + esc(dom.short || dom.code || '') + '</span>' +
      '<b>' + fmt(dom.pct, 0) + '%</b>' +
      (domParts.length ? '<span class="soil-comp">（伴生: ' + domParts.join(' · ') + '）</span>' : '') +
      '</div>';
    box.innerHTML = head +
      '<div class="probe-soil-block">' +
      domLine +
      '<div class="soil-stack">' + bar + '</div>' + names +
      '<div class="soil-prop-grid">' + ph + '</div>' +
      '<div class="soil-legend-line">质地三元 砂 <b>' + fmt(p.sand_pct, 1) + '%</b> · 粉 <b>' + fmt(p.silt_pct, 1) + '%</b> · 粘 <b>' + fmt(p.clay_pct, 1) + '%</b></div>' + tex +
      '<div class="soil-legend-line">TWI <b>' + fmt(pt.twi, 2) + '</b> · HAND <b>' + fmt(pt.hand_m, 1) + ' m</b> · 坡度 <b>' + fmt(pt.slope_deg, 2) + '°</b> · 海拔 <b>' + fmt(pt.elevation_m, 0) + ' m</b></div>' +
      '<div class="soil-legend-line">优势土类 <b style="color:' + esc(dom.color || '#ffffff') + '">' + esc(dom.name || '—') + '</b> <span class="soil-lg-code">' + esc(dom.short || dom.code || '') + '</span> ' + fmt(dom.pct, 0) + '% · 不确定性熵 <b>' + fmt(pt.uncertainty_entropy, 3) + '</b></div>' +
      '<div class="soil-legend-line">母质 <b>' + esc(par.name || '—') + '</b> <span class="badge b-pro">' + esc(par.source || '—') + '</span></div>' +
      '<div class="soil-legend-line">人类改造 <b>' + esc(anth.name || '—') + '</b> <span class="badge b-warn">' + esc(anth.source || '—') + '</span></div>' +
      '<div class="soil-mineral-row">' + minHtml + '</div>' +
      '</div></details>';
  }
  async function soilDab(lon, lat) {
    if (!App.state) return;
    if (blockWriteDuringRecompute('地质与土壤笔刷')) return;
    var b = App.soilBrush;
    try {
      var res = await post('/api/soil/brush', {
        project: App.state.name, kind: b.kind, value: b.value,
        lon: lon, lat: lat, radius_deg: b.radius
      });
      soilCacheBump();
      setSoilStatus('已刷 ' + (b.kind === 'parent' ? '母质' : '人类改造') + '：' + b.value +
        '（母质笔 ' + ((res && res.parent_strokes) || 0) + ' · 改造笔 ' + ((res && res.anthro_strokes) || 0) +
        '）· 点「应用并刷新土壤」重算图层', true);
      renderLegend();
      requestRender();
    } catch (e) { showToast('土壤笔刷失败：' + e.message, true); }
  }
  async function applySoil() {
    if (!App.state) return;
    if (blockWriteDuringRecompute('土壤刷新')) return;
    var btn = $('btnSoilApply');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在重算土壤…'; }
    App.soilBusy = true;
    try {
      var res = await post('/api/soil/refresh', { project: App.state.name });
      soilCacheBump();
      var ms = (res && res.elapsed_ms) || 0;
      setSoilStatus('土壤已刷新 · 耗时 ' + ms + ' ms · 母质与人类改造标签已独立保存（重算气候或重跑 uuz 引擎都不会覆盖）', true);
      showToast('土壤重算完成：' + ms + ' ms');
      renderLegend();
      requestRender();
      if (App.hover.active) loadProbeSoil(App.hover.lon, App.hover.lat);
    } catch (e) {
      showToast('土壤刷新失败：' + e.message, true);
    } finally {
      App.soilBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = '🪨 应用并刷新土壤'; }
    }
  }
  async function undoSoilBrush() {
    if (!App.state) return;
    try {
      var res = await post('/api/soil/undo', { project: App.state.name });
      if (!res || !res.ok) { showToast((res && res.reason) || '没有可撤销的土壤笔刷'); return; }
      soilCacheBump();
      setSoilStatus('已撤销上一笔土壤笔刷（Ctrl+Z）', true);
      renderLegend();
      requestRender();
    } catch (e) { showToast('撤销失败：' + e.message, true); }
  }

  /* ---------------- 卫星云雾层（studio 接入 · 独立透明画布 + 严守 Dirty-Flag） ----------------
     * 云层跑在自己的 rAF 循环里，只画 #cloudLayer 一个画布：
     *   · 不调用 requestRender()，绝不触发 WebGL2 地形或 Canvas2D 矢量重绘；
     *   · 未勾选 / 暂停 / Tab 隐藏 / zoomFade 淡出至 0% → 循环严格停止并清空画布；
     *   · 相机（缩放 / 平移）由 cloudCamera() 换算为世界像素，东西经方向天然周期平铺。
     */
  var CLOUD_FADE_START = 6;    // 相对适应窗口的缩放倍率（与组件 6×→12× 语义一致）
  var CLOUD_FADE_END = 12;     // 放大到编辑近景时完全淡出
  function cloudLayer() {
    if (!App.clouds.layer && window.StudioClouds && window.StudioClouds.SatelliteCloudLayer) {
      App.clouds.layer = new window.StudioClouds.SatelliteCloudLayer({ seed: 20270102, tile: 512, quality: 0.5 });
    }
    return App.clouds.layer;
  }
  function cloudCanvas() { return $('cloudLayer'); }
  function cloudCamera() {
    var st = App.state;
    if (!st) return null;
    var cw = App.canvasSize.w, ch = App.canvasSize.h;
    var worldW = Math.max(1, Number(st.width) || 1);
    var pxPerWorld = App.view.scale / worldW;          // 屏幕 px / 世界 px
    if (!(pxPerWorld > 0)) return null;
    var fit = getFitScale();
    return {
      x: (cw / 2 - App.view.offX) / pxPerWorld,         // 屏幕中心的世界 px
      y: (ch / 2 - App.view.offY) / pxPerWorld,
      scale: pxPerWorld,
      zoom: fit > 0 ? App.view.scale / fit : 1          // 相对适应窗口的缩放倍率
    };
  }
  function cloudShadowDir() {
    var az = Number(App.webglParams.sunAzimuth);
    if (!isFinite(az)) az = 315;
    var a = az * Math.PI / 180;
    // 方位角 0=北 90=东；影子落在阳光的反方向（315° 西北光 → 影子投向东南）
    return { x: -Math.sin(a), y: Math.cos(a) };
  }
  function cloudApplyOptions() {
    var layer = cloudLayer();
    if (!layer) return;
    layer.setOptions({
      coverage: App.clouds.coverage,
      opacity: App.clouds.opacity,
      speed: App.clouds.speed,
      shadowStrength: App.clouds.shadow,
      shadowDir: cloudShadowDir(),
      cirrusAmount: 0.8, parallax: 1, windEnabled: true, zoomFade: true,
      fadeStart: CLOUD_FADE_START, fadeEnd: CLOUD_FADE_END, quality: 0.5
    });
  }
  function cloudClear() {
    var cv = cloudCanvas();
    if (!cv) return;
    var ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
  }
  function cloudDrawFrame() {
    var layer = cloudLayer();
    var cv = cloudCanvas();
    if (!layer || !cv) return;
    var ctx = cv.getContext('2d');
    if (!ctx) return;
    var cam = cloudCamera();
    if (!cam) return;
    // 云影方向随太阳方位角实时同步
    var dir = cloudShadowDir();
    if (Math.abs(layer.o.shadowDir.x - dir.x) > 1e-6 || Math.abs(layer.o.shadowDir.y - dir.y) > 1e-6) {
      layer.o.shadowDir = dir;
    }
    var dpr = App.canvasSize.dpr || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 云层裁剪到世界矩形内：不让云飘到地图之外的空白区
    var st = App.state;
    if (st) {
      var ws = App.view.scale, wh = ws * (st.height / st.width);
      ctx.save();
      ctx.beginPath();
      ctx.rect(App.view.offX, App.view.offY, ws, wh);
      ctx.clip();
    }
    layer.draw(ctx, App.canvasSize.w, App.canvasSize.h, cam);
    // 世界边缘羽化：消除矩形裁剪硬边（地图顶边约 5px 处的云层横缝）
    if (st) {
      var ws2 = App.view.scale, wh2 = ws2 * (st.height / st.width);
      var fade = 12;
      ctx.globalCompositeOperation = 'destination-out';
      var gTop = ctx.createLinearGradient(0, App.view.offY, 0, App.view.offY + fade);
      gTop.addColorStop(0, 'rgba(0,0,0,1)');
      gTop.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = gTop;
      ctx.fillRect(App.view.offX, App.view.offY, ws2, fade);
      var gBot = ctx.createLinearGradient(0, App.view.offY + wh2 - fade, 0, App.view.offY + wh2);
      gBot.addColorStop(0, 'rgba(0,0,0,0)');
      gBot.addColorStop(1, 'rgba(0,0,0,1)');
      ctx.fillStyle = gBot;
      ctx.fillRect(App.view.offX, App.view.offY + wh2 - fade, ws2, fade);
      ctx.globalCompositeOperation = 'source-over';
    }
    // 云雾开启时标注画在云层之上：避免云雾遮挡高优先级城市名
    if (App.labels.enabled && labelsTarget() === 'cloud') labelsDrawCloud(false);
    if (st) ctx.restore();
    labelsAfterDraw();
    App.clouds.lastFade = layer.lastFade;
  }
  function cloudVisible() {
    if (!App.clouds.enabled) return false;
    if (App.clouds.paused) return false;
    if (App.clouds.hiddenByUi) return false;
    var layer = App.clouds.layer;
    if (!layer) return false;
    var cam = cloudCamera();
    if (!cam) return false;
    if (layer.o.zoomFade && cam.zoom >= layer.o.fadeEnd) return false;   // 淡出至 0% → 停
    return true;
  }
  function cloudStopLoop() {
    if (App.clouds.raf) { cancelAnimationFrame(App.clouds.raf); App.clouds.raf = 0; }
  }
  function cloudStartLoop() {
    if (App.clouds.raf) return;
    if (!cloudVisible()) return;
    var tick = function () {
      App.clouds.raf = 0;
      if (!cloudVisible()) { cloudClear(); return; }
      cloudDrawFrame();
      App.clouds.raf = requestAnimationFrame(tick);
    };
    App.clouds.raf = requestAnimationFrame(tick);
  }
  function cloudRefreshFrame() {
    cloudApplyOptions();
    if (!App.clouds.raf) cloudDrawFrame();
    updateCloudStatus();
  }
  function setCloudsEnabled(on) {
    App.clouds.enabled = !!on;
    var cb = $('showCloudsPill');
    if (cb) cb.checked = App.clouds.enabled;
    var cv = cloudCanvas();
    if (cv) cv.classList.toggle('cloud-on', App.clouds.enabled && !App.clouds.hiddenByUi);
    if (App.clouds.enabled) {
      cloudApplyOptions();
      cloudStartLoop();
      cloudDrawFrame();
    } else {
      cloudStopLoop();
      cloudClear();
    }
    updateCloudStatus();
  }
  function toggleCloudPause() {
    App.clouds.paused = !App.clouds.paused;
    if (App.clouds.paused) cloudStopLoop(); else cloudStartLoop();
    updateCloudStatus();
  }
  function updateCloudStatus() {
    var el = $('cloudStatus');
    if (!el) return;
    var layer = App.clouds.layer;
    var fade = layer ? Math.round(layer.lastFade * 100) : 100;
    var az = Math.round(Number(App.webglParams.sunAzimuth) || 0);
    var txt = App.clouds.enabled
      ? '云雾已启用 · 可见度 ' + fade + '% · 云影跟随太阳方位角 ' + az + '°'
      : '云雾已关闭：rAF 循环停止，静止态零重绘。';
    if (App.clouds.paused) txt = '云雾已暂停（rAF 循环停止）· ' + txt;
    if (App.clouds.hiddenByUi) txt = 'UI 已隐藏 · 按设置' + (App.clouds.tabMode === 'hide' ? '隐藏' : '保留') + '云雾 · ' + txt;
    el.textContent = txt;
    var btn = $('btnCloudPause');
    if (btn) btn.textContent = App.clouds.paused ? '▶ 继续云雾' : '⏸ 暂停云雾';
  }
  /* ---------------- 弧形地名与河山标注 (XUZHI-LABELS-001) ---------------- */
  var LABEL_PRESET_NAMES = {
    empire: '帝国', region: '区域', river: '河流', mountain: '山脉', strait: '海峡', city: '城市'
  };
  /* ---------------- 古典舆图图标（XUZHI-ICONS-001） ---------------- */
  var ATLAS_ICON_KEYS = ['capital', 'city', 'town', 'port', 'fort', 'temple', 'nomad',
                         'pass', 'mine', 'lumber', 'farm', 'battle', 'disaster', 'bookmark'];
  var ATLAS_ICON_LABEL = {
    capital: '首都', city: '城市', town: '城镇', port: '港口', fort: '要塞', temple: '神殿',
    nomad: '游牧', pass: '山口', mine: '矿场', lumber: '伐木', farm: '农庄',
    battle: '战场', disaster: '灾变', bookmark: '书签'
  };
  function iconsEnabled() { return !!(App.icons && App.icons.enabled); }
  function iconsTheme() { return labelsTheme(); }
  /* 图标屏幕恒定舒适尺寸：16–22px 随缩放微调（远离时收敛到下限） */
  function iconPx() {
    var z = labelsZoom();
    var px = 16 + 6 * Math.max(0, Math.min(1, (z - 1.8) / 6));
    return Math.round(Math.max(16, Math.min(22, px)));
  }
  function setIconsEnabled(on) {
    App.icons.enabled = !!on;
    var cb = $('showIconsPill');
    if (cb) cb.checked = App.icons.enabled;
    labelsApplyOptions();
    requestRender();
  }
  /* 载入古典舆图图标源（ES module，离线同源；失败安静回退旧绘制） */
  function iconsLoadSource() {
    var R = window.StudioIconRenderer;
    if (!R) return;
    iconsSyncScale();
    if (R.onReady) R.onReady(function () { requestRender(); });
    import('/static/atlas_icons.js').then(function (m) {
      R.setIcons((m && m.ATLAS_ICONS) || {}, (m && m.ATLAS_DECOR) || {});
      App.icons.loaded = true;
      App.icons.decorTheme = null;
      iconsApplyDecor();
      iconsWarmDecor();
      requestRender();
    })['catch'](function (e) {
      if (window.console && window.console.warn) window.console.warn('[icons] 图标源载入失败：', e && e.message);
    });
  }

  /* ================= 地点百科 / 资料库（XUZHI-WIKI-001） =================
   * PlaceWikiManager 来自 /static/place_wiki.js（ES module，零外网、零构建）。
   * 词条持久化：projects/<name>/places_lore.json（GET / POST /api/places，原子写）。
   * 互动契约：仅「✋ 浏览查看」模式点击命中词条的地名才弹出第一级百科浮卡；编辑模式严禁误弹。
   * 浮卡与「当前探查」互斥；定位飞行 + 三圈扩散脉冲环 ≤1.2s，动画结束立即停 rAF。
   */
  var Wiki = null;
  App.wiki = null;
  App.wikiAnim = null;
  App.wikiHoverPlace = false;

  function wikiEnc(v) { return encodeURIComponent(String(v == null ? '' : v)); }
  function wikiProjectName() { return (App.state && App.state.name) || App.projectName || ''; }
  function wikiHas(name) {
    if (!Wiki || typeof Wiki[name] !== 'function') return false;
    try { return !!Wiki[name](); } catch (e) { return false; }
  }
  function wikiPlaces() {
    if (!Wiki || typeof Wiki.getPlaces !== 'function') return [];
    try { return Wiki.getPlaces() || []; } catch (e) { return []; }
  }
  function wikiPlaceById(id) {
    var list = wikiPlaces();
    for (var i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].id) === String(id)) return list[i];
    }
    return null;
  }

  function wikiLoadPlaces() {
    var name = wikiProjectName();
    if (!name || !Wiki) return;
    api('/api/places?project=' + wikiEnc(name)).then(function (d) {
      if (!Wiki) return;
      Wiki.setPlaces((d && d.places) || []);
    })['catch'](function () { /* 文件缺失时后端返回 []，此处忽略网络异常 */ });
  }

  function wikiSavePlaces(places) {
    var name = wikiProjectName();
    if (!name) return;
    post('/api/places', { project: name, places: places || [] }).then(function (d) {
      if (Wiki && d && d.ok && typeof Wiki.setPlaces === 'function') Wiki.setPlaces(d.places || []);
    })['catch'](function () { showToast('百科词条保存失败'); });
  }

  /* 只读实时地理徽章：海拔 · 柯本气候 · 主导土壤（本地 /api/probe + /api/soil） */
  function wikiProbe(lon, lat) {
    var out = { elevation: null, climate: null, soil: null };
    var name = wikiProjectName();
    if (!name) return Promise.resolve(out);
    var q = 'project=' + wikiEnc(name) +
            '&lon=' + Number(lon).toFixed(3) + '&lat=' + Number(lat).toFixed(3);
    return Promise.all([
      api('/api/probe?' + q)['catch'](function () { return null; }),
      api('/api/soil?' + q)['catch'](function () { return null; })
    ]).then(function (res) {
      var ex = res[0] || {};
      var sp = (res[1] && res[1].point) || {};
      var elev = (typeof ex.elevation_m === 'number' && isFinite(ex.elevation_m)) ? ex.elevation_m : null;
      var climate = (ex.climate_available && ex.climate_name) ? ex.climate_name : null;
      var soil = null;
      var dom = sp.dominant_soil;
      if (dom && typeof dom === 'object') {
        soil = dom.name ? (dom.code ? dom.name + ' ' + dom.code : dom.name) : (dom.code || null);
      } else if (typeof dom === 'string') {
        soil = dom;
      }
      return { elevation: elev, climate: climate, soil: soil };
    })['catch'](function () { return out; });
  }

  /* 词条 <-> 地图标注匹配：同 id 或同 name */
  function wikiPlaceForLabel(lhit) {
    if (!lhit) return null;
    var list = wikiPlaces();
    if (!list.length) return null;
    var text = String((lhit.text || lhit.name || '') || '').trim();
    var lid = String((lhit.id || lhit.rawId || '') || '').trim();
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p) continue;
      if (lid && String(p.id) === lid) return p;
      if (text && (String(p.name) === text || String(p.id) === text)) return p;
    }
    return null;
  }

  function wikiHoverPlace(x, y) {
    if (App.mode !== 'pan' || !Wiki) return null;
    return wikiPlaceForLabel(labelsHitAt(x, y));
  }

  function wikiOpenCard(place, sx, sy) {
    if (!Wiki || !place) return false;
    var anchor = (typeof sx === 'number' && typeof sy === 'number' &&
                  isFinite(sx) && isFinite(sy)) ? { x: sx, y: sy } : null;
    try {
      Wiki.openCard(place, anchor);
    } catch (e) {
      try { Wiki.openCard(place.id); } catch (e2) { return false; }
    }
    return true;
  }

  /* 百科浮卡 / 资料库 与「当前探查」互斥：打开时收起右侧探查浮卡 */
  function wikiSyncOverlayState(isOpen) {
    if (isOpen) document.body.classList.add('wiki-card-open');
    else document.body.classList.remove('wiki-card-open');
  }

  /* 卡内 [⌖ 探测气候土壤]：关卡并切回「当前探查」 */
  function wikiProbeHere(place) {
    if (!place) return;
    var lon = Number(place.lon), lat = Number(place.lat);
    if (Wiki && typeof Wiki.closeCard === 'function') Wiki.closeCard();
    if (isFinite(lon) && isFinite(lat) && typeof pinAt === 'function') {
      pinAt(Math.max(-180, Math.min(180, lon)), clampLat(lat));
    }
  }

  /* 定位飞行 + 三圈扩散脉冲环：总时长 ≤1.2s，动画消退后立即停掉 rAF 调度 */
  function wikiStopAnim() {
    if (App.wikiAnim) {
      if (App.wikiAnim.raf) cancelAnimationFrame(App.wikiAnim.raf);
      App.wikiAnim = null;
    }
  }
  function wikiLocate(place) {
    if (!place || !App.state) return;
    var lon = Number(place.lon), lat = Number(place.lat);
    if (!isFinite(lon) || !isFinite(lat)) return;
    var cs = App.canvasSize || { w: 800, h: 600 };
    var fit = getFitScale();
    var scale = Math.min(Math.max(App.view.scale, fit * 1.6), fit * 4.5);
    var aspect = worldAspect();
    var worldH = scale * aspect;
    var cx = cs.w / 2, cy = cs.h / 2;
    var to = {
      scale: scale,
      offX: cx - (lon + 180) / 360 * scale,
      offY: cy - (90 - lat) / 180 * worldH
    };
    wikiStopAnim();
    var anim = {
      t0: 0, dur: 1100, raf: 0, pulse: 0, cx: cx, cy: cy,
      from: { scale: App.view.scale, offX: App.view.offX, offY: App.view.offY },
      to: to
    };
    App.wikiAnim = anim;
    function step(ts) {
      if (App.wikiAnim !== anim) return;
      if (!anim.t0) anim.t0 = ts;
      var el = ts - anim.t0;
      var k = el >= anim.dur ? 1 : el / anim.dur;
      var e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      App.view.scale = anim.from.scale + (anim.to.scale - anim.from.scale) * e;
      App.view.offX = anim.from.offX + (anim.to.offX - anim.from.offX) * e;
      App.view.offY = anim.from.offY + (anim.to.offY - anim.from.offY) * e;
      anim.pulse = k;
      requestRender();
      if (k >= 1) {
        App.wikiAnim = null;
        anim.raf = 0;
        requestRender();   /* 收尾一帧：脉冲消退归零 */
        return;            /* 立即停掉 rAF 调度，静止态零帧 */
      }
      anim.raf = requestAnimationFrame(step);
    }
    anim.raf = requestAnimationFrame(step);
  }

  /* 脉冲环：Canvas2D 顶层叠加（云层之上），三圈错峰扩散 */
  function drawWikiPulse(ctx) {
    var a = App.wikiAnim;
    if (!a || !ctx) return;
    var k = a.pulse;
    if (k >= 1) return;
    var x = a.cx, y = a.cy;
    ctx.save();
    for (var i = 0; i < 3; i++) {
      var kk = k * 3 - i;
      if (kk < 0 || kk > 1) continue;
      var r = 16 + kk * 96;
      var alpha = (1 - kk) * (1 - kk) * 0.62;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(242, 217, 164, ' + alpha.toFixed(3) + ')';
      ctx.lineWidth = 2.4 * (1 - kk * 0.55);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(x, y, 3.4, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 236, 198, ' + (0.85 * (1 - k)).toFixed(3) + ')';
    ctx.fill();
    ctx.restore();
  }

  /* 主题联动：史图清新 / 白模雕山 -> light；仿卫星 / 柯本气候 / 正射 -> dark */
  function wikiSyncTheme(viewKey) {
    if (!Wiki || typeof Wiki.setTheme !== 'function') return;
    var vk = viewKey || App.viewKey || '';
    try { if (!vk) vk = currentViewKey(); } catch (e) { vk = 'sat'; }
    var light = (vk === 'hypso' || vk === 'clay');
    Wiki.setTheme(light ? 'light' : 'dark');
  }

  function wikiInit() {
    if (!window.Promise) return;
    import('/static/place_wiki.js').then(function (m) {
      var Ctor = m && (m.PlaceWikiManager || m.default);
      if (typeof Ctor !== 'function') return;
      Wiki = new Ctor({
        theme: 'dark',
        places: [],
        onLocate: function (place) { wikiLocate(place); },
        onSave: function (places) { wikiSavePlaces(places); },
        onOpenChange: function (isOpen) { wikiSyncOverlayState(isOpen); },
        onProbeHere: function (place) { wikiProbeHere(place); },
        probe: function (lon, lat) { return wikiProbe(lon, lat); }
      });
      App.wiki = Wiki;
      wikiSyncTheme();
      wikiLoadPlaces();
      var b = $('btnWiki');
      if (b) {
        b.disabled = false;
        b.setAttribute('aria-busy', 'false');
        b.addEventListener('click', function () {
          if (Wiki && typeof Wiki.openWiki === 'function') Wiki.openWiki();
        });
      }
    })['catch'](function (e) {
      if (window.console && window.console.warn) {
        window.console.warn('[wiki] 百科模块载入失败：', e && e.message);
      }
    });
  }

  function wikiInitSafe() {
    try { wikiInit(); } catch (e) { /* 静默：不拖垮主应用 */ }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wikiInitSafe);
  } else {
    wikiInitSafe();
  }

  function iconsSyncScale() {
    var R = window.StudioIconRenderer;
    if (R && R.setScale) R.setScale((App.canvasSize && App.canvasSize.dpr) || 1);
  }
  /* 导出装饰尺寸：device 像素坐标 + 位图缓存键用的 CSS 尺寸（两者必须一致，否则位图未就绪） */
  function exportDecorSpec() {
    var dpr = App.canvasSize.dpr || 1;
    var W = (App.canvasSize.w || 0) * dpr, H = (App.canvasSize.h || 0) * dpr;
    var cartW = Math.min(340 * dpr, W * 0.44);
    var cartH = cartW * 96 / 420;
    var rose = Math.min(92 * dpr, W * 0.13);
    return {
      dpr: dpr, W: W, H: H, cartW: cartW, cartH: cartH, rose: rose,
      cartPx: Math.max(8, Math.round(cartW / dpr)),
      rosePx: Math.max(8, Math.round(rose / dpr))
    };
  }
  function iconsWarmDecor() {
    var R = window.StudioIconRenderer;
    if (!R) return;
    try {
      var sp = exportDecorSpec();
      R.ensure('decor', 'cartouche_frame', iconsTheme(), sp.cartPx);
      R.ensure('decor', 'compass_rose', iconsTheme(), sp.rosePx);
    } catch (e) { /* ignore */ }
  }
  /* DOM 装饰：指南针玫瑰（保留正北箭头 + N 字样）与菱形分割线 */
  function iconsApplyDecor() {
    var R = window.StudioIconRenderer;
    if (!R || !App.icons.loaded) return;
    var theme = iconsTheme();
    if (App.icons.decorTheme === theme) return;
    App.icons.decorTheme = theme;
    var c = (R.THEMES && R.THEMES[theme]) || R.THEMES.dark;
    var rose = $('compassRose');
    if (rose) {
      var svg = R.getSvg('compass_rose');
      if (svg) {
        svg = svg.replace(/<\/svg>\s*$/, '<text x="60" y="13.5" font-size="11" font-weight="700" text-anchor="middle" fill="currentColor" font-family="Georgia,serif">N</text></svg>');
        svg = svg.replace(/^<svg/, '<svg style="color:' + c.accent + '"');
        rose.innerHTML = svg;
      }
    }
    var divs = [$('probeDivider'), $('galleryDivider')];
    for (var i = 0; i < divs.length; i++) {
      var d = divs[i];
      if (!d) continue;
      var ds = R.getSvg('diamond_divider');
      if (!ds) continue;
      /* 分割线落在深色卡片上：统一古金，亮 / 暗底都清晰 */
      ds = ds.replace(/^<svg/, '<svg style="color:#d9b46c"');
      d.innerHTML = ds;
    }
  }
  /* 图标类型下拉（书签 / 点标注） */
  function iconsFillSelects() {
    var opts = '';
    for (var i = 0; i < ATLAS_ICON_KEYS.length; i++) {
      var k = ATLAS_ICON_KEYS[i];
      opts += '<option value="' + k + '">' + esc(ATLAS_ICON_LABEL[k] || k) + ' · ' + k + '</option>';
    }
    var bm = $('bookmarkIcon');
    if (bm && !bm.getAttribute('data-filled')) {
      bm.innerHTML = opts;
      bm.value = 'bookmark';
      bm.setAttribute('data-filled', '1');
    }
    var lb = $('labelIcon');
    if (lb && !lb.getAttribute('data-filled')) {
      lb.innerHTML = '<option value="auto">自动（按类型 / 来源）</option><option value="none">无图标</option>' + opts;
      lb.value = 'auto';
      lb.setAttribute('data-filled', '1');
    }
  }
  /* 导出 PNG 角落铭牌 + 指南针（device 像素坐标） */
  function drawExportDecor(ctx, W, H) {
    var R = window.StudioIconRenderer;
    if (!R || !ctx) return;
    var sp = exportDecorSpec();
    var theme = iconsTheme();
    R.drawDecor(ctx, 'cartouche_frame', theme, sp.cartPx, 18 * sp.dpr, H - sp.cartH - 20 * sp.dpr, 0.95, sp.cartW);
    var roseX = W - sp.rose - 20 * sp.dpr, roseY = H - sp.rose - 20 * sp.dpr;
    R.drawDecor(ctx, 'compass_rose', theme, sp.rosePx, roseX, roseY, 0.95, sp.rose);
    /* 指南针正北标识：北向箭头 + N 字样 */
    ctx.save();
    ctx.globalAlpha = 0.95;
    ctx.fillStyle = (R.THEMES && R.THEMES[theme]) ? R.THEMES[theme].ink : '#f0dfba';
    ctx.font = '700 ' + Math.round(sp.rose * 0.11) + 'px Georgia, serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', roseX + sp.rose * 0.63, roseY + sp.rose * 0.12);
    ctx.restore();
  }
  /* 图标类型：字段缺失 = 未指定（按来源取默认）；null = 显式不要图标 */
  function labelIconOf(it) {
    if (Object.prototype.hasOwnProperty.call(it, 'icon')) {
      var v = it.icon;
      if (v === null || v === undefined || v === '') return null;
      return (ATLAS_ICON_KEYS.indexOf(String(v)) >= 0) ? String(v) : null;
    }
    if (it.source === 'bookmark') return 'bookmark';
    if ((it.preset || '') === 'city') return 'city';
    return null;
  }
  /* 人文城镇点位图标类型：港 / 城 / 镇 */
  function humanIconKey(tw) {
    var name = String((tw && tw.name) || '');
    if (/港|port|harbor/i.test(name)) return 'port';
    if (/都|城|堡|王都|capital/i.test(name)) return 'city';
    var rc = Number((tw && tw.radius_cells) || 0);
    return rc >= 3 ? 'city' : 'town';
  }
  function humanIconPlanned(tw, zoom) {
    if (!iconsEnabled()) return false;
    var R = (typeof window !== 'undefined' && window.StudioIconRenderer) || null;
    if (!R) return false;
    var key = humanIconKey(tw);
    if (!key) return false;
    if (typeof R.tierAlpha === 'function' && R.tierAlpha(key, zoom) <= 0.02) return false;
    return true;
  }
  /* 可见标注的外接矩形（当前帧）：人文城镇图标据此避让，避免与弯曲地名叠糊 */
  function labelBoundsSafe() {
    var layer = App.labels.layer;
    if (!layer || !App.labels.enabled) return [];
    try { return layer.acceptedBounds(); } catch (e) { return []; }
  }
  function pointOverlaps(bounds, x, y, px) {
    var h = px / 2 + 2;
    for (var i = 0; i < bounds.length; i++) {
      var b = bounds[i];
      if (x + h > b.x0 && x - h < b.x1 && y + h > b.y0 && y - h < b.y1) return true;
    }
    return false;
  }
  /* 人文城镇古典图标（替代单调小圆点）：屏幕恒定尺寸 + 主题色 + 炭黑细晕 */
  function drawHumanIcons(ctx) {
    if (!App.showHuman || !App.state) return;
    if (Math.round(Number(App.webglParams.styleMode || 0)) === 2) return;
    var R = (typeof window !== 'undefined' && window.StudioIconRenderer) || null;
    if (!R || !iconsEnabled()) return;
    var towns = (App.humanVectors || {}).towns || [];
    if (!towns.length) return;
    var s = App.view.scale;
    var fit = getFitScale();
    var zoom = fit > 1e-6 ? s / fit : 1;
    if (zoom >= 8) return;                   // 近景交给城邦矢量肌理，无需图标
    var theme = iconsTheme();
    var px = iconPx();
    var bounds = labelBoundsSafe();
    var worldH = s * worldAspect();
    ctx.save();
    ctx.beginPath();
    ctx.rect(App.view.offX, App.view.offY, s, worldH);
    ctx.clip();
    for (var t = 0; t < towns.length; t++) {
      var tw = towns[t];
      if (!humanIconPlanned(tw, zoom)) continue;
      var p = lonLatToScreen(tw.lon, tw.lat);
      if (p.x < App.view.offX - 48 || p.x > App.view.offX + s + 48 ||
          p.y < App.view.offY - 48 || p.y > App.view.offY + worldH + 48) continue;
      if (bounds.length && pointOverlaps(bounds, p.x, p.y, px)) continue;
      if (!R.drawIcon(ctx, humanIconKey(tw), theme, px, p.x, p.y, 0.95)) {
        /* 位图未就绪：回落旧小圆点（就绪后仅重绘一次） */
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = '#8f4d36';
        ctx.fill();
        ctx.lineWidth = 1.0;
        ctx.strokeStyle = 'rgba(40, 28, 20, .76)';
        ctx.stroke();
      }
    }
    ctx.restore();
  }
  function labelsLayer() {
    if (!App.labels.layer && window.StudioCurvedLabels && window.StudioCurvedLabels.CurvedLabelLayer) {
      App.labels.layer = new window.StudioCurvedLabels.CurvedLabelLayer({ theme: 'dark' });
    }
    return App.labels.layer;
  }
  /* 亮 / 暗底光晕自动跟随皮肤：史图清新 + 白模雕山 -> light；其余 -> dark */
  function labelsTheme() {
    var vk = currentViewKey();
    if (vk === 'hypso') return (App.webglParams.palette === 'fresh') ? 'light' : 'dark';
    if (vk === 'clay') return 'light';
    if (vk === 'climate') return 'dark';
    if (vk === 'terray') return 'dark';
    return 'dark';
  }
  /* 世界（经纬度）-> 屏幕 CSS 像素：studio 真实相机矩阵（东西经 ±180° 周期折返） */
  function labelsProject(x, y) {
    var st = App.state;
    if (!st) return { x: 0, y: 0 };
    var s = App.view.scale;
    var worldH = s * st.height / st.width;
    return {
      x: App.view.offX + (x + 180) / 360 * s,
      y: App.view.offY + (90 - y) / 180 * worldH
    };
  }
  function labelsZoom() {
    var fit = getFitScale();
    return fit > 0 ? App.view.scale / fit : 1;
  }
  /* 记录 -> 引擎标注：世界坐标 = 经纬度；跨 ±180° 的河道自动生成折返副本 */
  function labelsBuildList() {
    var out = [];
    var items = App.labels.items || [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (labelsHidden()[it.id]) continue;
      var pts = (it && it.points) || [];
      var clean = [];
      for (var j = 0; j < pts.length; j++) {
        var lon = Number(pts[j].lon), lat = Number(pts[j].lat);
        if (!isFinite(lon) || !isFinite(lat)) continue;
        clean.push({ lon: lon, lat: lat });
      }
      if (!clean.length) continue;
      var lons = [], prev = null;
      for (var j2 = 0; j2 < clean.length; j2++) {
        var lo = clean[j2].lon;
        if (prev !== null) {
          while (lo - prev > 180) lo -= 360;
          while (lo - prev < -180) lo += 360;
        }
        lons.push(lo); prev = lo;
      }
      var copies = lons.length >= 2 ? [-360, 0, 360] : [0];
      for (var c = 0; c < copies.length; c++) {
        var w = [];
        for (var k = 0; k < lons.length; k++) w.push({ x: lons[k] + copies[c], y: clean[k].lat });
        out.push({
          id: String(it.id) + '#' + c,
          text: it.text,
          subtext: it.subtext || '',
          preset: it.preset || 'region',
          priority: Number(it.priority) || 0,
          minZoom: Number(it.min_zoom) || 1,
          icon: labelIconOf(it),
          size: (it.size === undefined || it.size === null) ? undefined : Number(it.size),
          points: w
        });
      }
    }
    return out;
  }
  function labelsApplyOptions() {
    var layer = labelsLayer();
    if (!layer) return;
    layer.setOptions({
      theme: labelsTheme(),
      showSubtext: !!App.labels.options.showSubtext,
      collisionEnabled: !!App.labels.options.collision,
      globalScale: Number(App.labels.options.scale) || 1,
      iconsEnabled: iconsEnabled(),
      iconSize: iconPx()
    });
  }
  function labelsRebuild() {
    var layer = labelsLayer();
    if (!layer) return;
    App.labels.list = labelsBuildList();
    layer.setLabels(App.labels.list);
    labelsApplyOptions();
  }
  function labelsDrawOnto(ctx, instant) {
    var layer = labelsLayer();
    if (!layer || !ctx) return;
    layer.setOptions({ theme: labelsTheme(), instant: !!instant, iconsEnabled: iconsEnabled(), iconSize: iconPx() });
    layer.draw(ctx, App.canvasSize.w, App.canvasSize.h, { project: labelsProject, zoom: labelsZoom() });
  }
  /* 目标画布：云雾开启时标注画在云层之上（不遮挡高优先级城名），否则画在顶层 Canvas2D 叠加层 */
  function labelsTarget() {
    /* 标注与图标恒画在云层之上的顶层画布：云飘在地名之下，绝不遮挡高优先级城名 */
    return 'overlay';
  }
  function labelsDrawOverlay(instant, ctx0) {
    if (!App.labels.enabled || App.labels.suppress) return;
    var ctx = ctx0;
    if (!ctx) {
      var canvas = $('overlayTop') || $('overlay2d');
      if (!canvas) return;
      ctx = canvas.getContext('2d');
      if (!ctx) return;
      var dpr0 = App.canvasSize.dpr || 1;
      ctx.setTransform(dpr0, 0, 0, dpr0, 0, 0);
    }
    var st = App.state;
    ctx.save();
    if (st) {
      var ws = App.view.scale, wh = ws * (st.height / st.width);
      ctx.beginPath();
      ctx.rect(App.view.offX, App.view.offY, ws, wh);
      ctx.clip();
    }
    labelsDrawOnto(ctx, instant);
    ctx.restore();
  }
  function labelsDrawCloud(instant) {
    if (!App.labels.enabled || App.labels.suppress) return;
    var canvas = cloudCanvas();
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var st = App.state;
    ctx.save();
    if (st) {
      var ws = App.view.scale, wh = ws * (st.height / st.width);
      ctx.beginPath();
      ctx.rect(App.view.offX, App.view.offY, ws, wh);
      ctx.clip();
    }
    labelsDrawOnto(ctx, instant);
    ctx.restore();
  }
  /* 稳态零空转：仅当存在 |alpha-target| > 0.01 的过渡标签时短期调度重绘（≤400ms 即停） */
  function labelsAfterDraw() {
    var layer = App.labels.layer;
    if (!layer || !layer.transitioning) return;
    if (labelsTarget() !== 'overlay') return;   // 云层自身 rAF 已逐帧重绘标注
    labelsKick();
  }
  function labelsKick() {
    if (App.labels.easing) return;
    App.labels.easing = true;
    var t0 = performance.now();
    var tick = function () {
      App.labels.raf = 0;
      if (!App.labels.enabled) { App.labels.easing = false; return; }
      render();
      var layer = App.labels.layer;
      if (layer && layer.transitioning && performance.now() - t0 < 400) {
        App.labels.raf = requestAnimationFrame(tick);
      } else {
        if (layer) layer.snapAlpha();
        App.labels.easing = false;
      }
    };
    App.labels.raf = requestAnimationFrame(tick);
  }
  /* ---------------- 地图就地编辑卡（XUZHI-ART-POLISH-001） ---------------- */
  var LABEL_EDIT_PRESETS = [
    ['empire', '帝国'], ['region', '行省 / 区域'], ['mountain', '山脉'],
    ['river', '河流'], ['strait', '海峡'], ['city', '城市 / 城镇']
  ];
  function labelsHidden() {
    if (!App.labels.hidden) App.labels.hidden = {};
    return App.labels.hidden;
  }
  function labelsHitAt(sx, sy) {
    var layer = App.labels.layer;
    if (!layer || !App.labels.enabled) return null;
    try { return layer.hitTest(sx, sy); } catch (e) { return null; }
  }
  function labelEditCard() {
    var card = $('labelEditCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'labelEditCard';
      card.className = 'label-edit-card glass hidden';
      card.setAttribute('data-testid', 'label-edit-card');
      var host = $('map') && $('map').parentNode ? $('map').parentNode : document.body;
      host.appendChild(card);
    }
    return card;
  }
  function closeLabelEditor() {
    var card = $('labelEditCard');
    if (card) card.classList.add('hidden');
    if (App.labels.edit) App.labels.edit.mode = null;
    requestRender();
  }
  function openLabelEditor(lab, sx, sy) {
    if (!lab) return false;
    var rawId = String(lab.id || '').split('#')[0];
    var items = App.labels.items || [];
    var rec = null;
    for (var i = 0; i < items.length; i++) {
      if (String(items[i].id) === rawId) { rec = items[i]; break; }
    }
    if (!rec) return false;
    var card = labelEditCard();
    var opts = '';
    for (var p = 0; p < LABEL_EDIT_PRESETS.length; p++) {
      opts += '<option value="' + LABEL_EDIT_PRESETS[p][0] + '">' + LABEL_EDIT_PRESETS[p][1] + '</option>';
    }
    var iopts = '<option value="auto">自动</option><option value="none">无图标</option>';
    for (var k = 0; k < ATLAS_ICON_KEYS.length; k++) {
      iopts += '<option value="' + ATLAS_ICON_KEYS[k] + '">' + (ATLAS_ICON_LABEL[ATLAS_ICON_KEYS[k]] || ATLAS_ICON_KEYS[k]) + '</option>';
    }
    var iconVal = Object.prototype.hasOwnProperty.call(rec, 'icon')
      ? (rec.icon === null ? 'none' : String(rec.icon)) : 'auto';
    card.innerHTML =
      '<div class="lec-head">就地编辑 · ' + esc(rec.source || 'manual') + '</div>' +
      '<input id="lecText" type="text" maxlength="32" placeholder="中文名" value="' + esc(rec.text || '') + '">' +
      '<input id="lecSub" type="text" maxlength="32" placeholder="副标（英文 / 拉丁）" value="' + esc(rec.subtext || '') + '">' +
      '<div class="lec-row"><select id="lecPreset">' + opts + '</select><select id="lecIcon">' + iopts + '</select></div>' +
      '<div class="lec-row"><label>minZoom<input id="lecMinZoom" type="number" min="0.1" max="40" step="0.1" value="' + (rec.min_zoom || 1) + '"></label>' +
      '<label>字号<input id="lecScale" type="range" min="0.6" max="1.8" step="0.05" value="' + (rec.size === undefined || rec.size === null ? 1 : rec.size) + '"></label></div>' +
      '<div class="lec-actions"><button id="lecMove">移动点位</button><button id="lecVertex">顶点</button>' +
      '<button id="lecHide">隐藏</button><button id="lecDelete">删除</button>' +
      '<button id="lecSave" class="primary">保存</button><button id="lecClose">关闭</button></div>' +
      '<div class="lec-hint" id="lecHint">改完即时刷新画布 · Esc 关闭</div>';
    var panel = $('mapPanel');
    var pw = panel ? panel.clientWidth : 0, ph = panel ? panel.clientHeight : 0;
    var cw = 272, ch = 226;
    card.style.left = Math.max(8, Math.min(Math.max(8, pw - cw - 8), sx - 26)) + 'px';
    card.style.top = Math.max(8, Math.min(Math.max(8, ph - ch - 8), sy - 18)) + 'px';
    card.classList.remove('hidden');
    App.labels.edit = { id: rec.id, rec: rec, mode: null, rawId: rawId };
    if (!App.labels.editEscBound) {
      App.labels.editEscBound = true;
      window.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') closeLabelEditor();
      });
    }
    var ed = App.labels.edit;
    var apply = function () {
      var t = ($('lecText') || {}).value || '';
      var s = ($('lecSub') || {}).value || '';
      var pre = ($('lecPreset') || {}).value || rec.preset;
      var ic = ($('lecIcon') || {}).value || 'auto';
      var mz = parseFloat(($('lecMinZoom') || {}).value);
      var sz = parseFloat(($('lecScale') || {}).value);
      if (t.trim()) rec.text = t.trim();
      rec.subtext = s.trim() || null;
      rec.preset = pre;
      if (ic === 'auto') delete rec.icon;
      else if (ic === 'none') rec.icon = null;
      else rec.icon = ic;
      if (isFinite(mz)) rec.min_zoom = Math.max(0.1, Math.min(40, mz));
      if (isFinite(sz)) rec.size = Math.max(0.6, Math.min(1.8, sz));
      labelsRebuild();
      requestRender();
    };
    ['lecText', 'lecSub', 'lecPreset', 'lecIcon', 'lecMinZoom', 'lecScale'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('input', apply);
      el.addEventListener('change', apply);
    });
    if ($('lecMove')) $('lecMove').addEventListener('click', function () {
      if (!rec.points || rec.points.length !== 1) { showToast('仅单点标注可移动点位', true); return; }
      ed.mode = ed.mode === 'move' ? null : 'move';
      showToast(ed.mode ? '移动模式：在地图上拖动该点位' : '已退出移动模式');
      requestRender();
    });
    if ($('lecVertex')) $('lecVertex').addEventListener('click', function () {
      if (!rec.points || rec.points.length < 2) { showToast('仅弧线标注可编辑顶点', true); return; }
      ed.mode = ed.mode === 'vertex' ? null : 'vertex';
      showToast(ed.mode ? '顶点模式：拖动地图上的控制点' : '已退出顶点模式');
      requestRender();
    });
    if ($('lecHide')) $('lecHide').addEventListener('click', function () {
      labelsHidden()[rec.id] = true;
      closeLabelEditor();
      labelsRebuild();
      requestRender();
      showToast('已隐藏该标注（本次会话）');
    });
    if ($('lecDelete')) $('lecDelete').addEventListener('click', function () { deleteLabelById(rec); });
    if ($('lecSave')) $('lecSave').addEventListener('click', function () { saveLabelEdit(rec); });
    if ($('lecClose')) $('lecClose').addEventListener('click', closeLabelEditor);
    return true;
  }
  async function saveLabelEdit(rec) {
    if (!rec || !App.state) return;
    try {
      if (rec.source === 'bookmark') {
        var bid = String(rec.id).replace(/^bookmark__/, '');
        await post('/api/bookmarks', { project: App.state.name, action: 'rename', id: bid, name: rec.text });
        if (Object.prototype.hasOwnProperty.call(rec, 'icon') && rec.icon) {
          await post('/api/bookmarks', { project: App.state.name, action: 'icon', id: bid, icon: rec.icon });
        }
        await loadBookmarks();
        await labelsFetch();
        showToast('书签已更新：' + rec.text);
        return;
      }
      if (rec.source === 'auto_river') {
        var man = (App.labels.manual || []).slice();
        man.push({
          id: 'manual_' + Date.now().toString(36),
          text: rec.text, subtext: rec.subtext || null, preset: rec.preset || 'river',
          priority: rec.priority || 60, min_zoom: rec.min_zoom || 1,
          points: (rec.points || []).map(function (pt) { return { lon: pt.lon, lat: pt.lat }; })
        });
        await labelsPostManual(man);
        showToast('已转为手工标注：' + rec.text);
        return;
      }
      var list = (App.labels.manual || []).slice();
      var payload = {
        id: rec.id, text: rec.text, subtext: rec.subtext || null,
        preset: rec.preset || 'region', priority: rec.priority || 55,
        min_zoom: rec.min_zoom || 1,
        points: (rec.points || []).map(function (pt) { return { lon: pt.lon, lat: pt.lat }; })
      };
      if (Object.prototype.hasOwnProperty.call(rec, 'icon')) payload.icon = rec.icon;
      if (rec.size !== undefined && rec.size !== null) payload.size = rec.size;
      var idx = -1;
      for (var i = 0; i < list.length; i++) { if (list[i].id === rec.id) { idx = i; break; } }
      if (idx >= 0) list[idx] = payload; else list.push(payload);
      await labelsPostManual(list);
      showToast('标注已保存：' + rec.text);
    } catch (e) {
      showToast('保存失败：' + e.message, true);
    }
  }
  async function deleteLabelById(rec) {
    if (!rec || !App.state) return;
    try {
      if (rec.source === 'bookmark') {
        await post('/api/bookmarks', { project: App.state.name, action: 'remove', id: String(rec.id).replace(/^bookmark__/, '') });
        await loadBookmarks();
        await labelsFetch();
        showToast('书签已删除');
        return;
      }
      if (rec.source === 'auto_river') {
        labelsHidden()[rec.id] = true;
        closeLabelEditor();
        labelsRebuild();
        requestRender();
        showToast('已隐藏该自动河名');
        return;
      }
      var list = (App.labels.manual || []).filter(function (l) { return l.id !== rec.id; });
      await labelsPostManual(list);
      closeLabelEditor();
      showToast('标注已删除');
    } catch (e) {
      showToast('删除失败：' + e.message, true);
    }
  }
  /* 拖动点位 / 弧线顶点：实时改写记录并重绘 */
  function labelsDragMove(e) {
    var ed = App.labels.edit;
    if (!ed || !ed.mode) return false;
    var rec = ed.rec;
    if (!rec || !rec.points) return false;
    var p = mousePos(e);
    var ll = screenToLonLat(p.x, p.y);
    var lon = Math.max(-180, Math.min(180, negLon(ll.lon)));
    var lat = clampLat(ll.lat);
    if (ed.mode === 'move' && rec.points.length === 1) {
      rec.points[0] = { lon: Math.round(lon * 1e5) / 1e5, lat: Math.round(lat * 1e5) / 1e5 };
      labelsRebuild();
      requestRender();
      return true;
    }
    if (ed.mode === 'vertex' && rec.points.length > 1) {
      var bi = -1, bd = 1e9;
      for (var i = 0; i < rec.points.length; i++) {
        var sp = labelsProject(rec.points[i].lon, rec.points[i].lat);
        var d = (sp.x - p.x) * (sp.x - p.x) + (sp.y - p.y) * (sp.y - p.y);
        if (d < bd) { bd = d; bi = i; }
      }
      if (bi >= 0 && bd < 60 * 60) {
        rec.points[bi] = { lon: Math.round(lon * 1e5) / 1e5, lat: Math.round(lat * 1e5) / 1e5 };
        labelsRebuild();
        requestRender();
      }
      return true;
    }
    return false;
  }
  function labelsDragEnd() {
    var ed = App.labels.edit;
    if (!ed || !ed.mode) return false;
    ed.mode = null;
    saveLabelEdit(ed.rec);
    return true;
  }
  /* 顶点编辑手柄 */
  function labelsDrawEditHandles(ctx) {
    var ed = App.labels.edit;
    if (!ed || ed.mode !== 'vertex' || !ed.rec || !ed.rec.points) return;
    for (var i = 0; i < ed.rec.points.length; i++) {
      var vp = labelsProject(ed.rec.points[i].lon, ed.rec.points[i].lat);
      ctx.beginPath();
      ctx.arc(vp.x, vp.y, 5, 0, 6.2832);
      ctx.fillStyle = '#d9b46c';
      ctx.fill();
      ctx.strokeStyle = 'rgba(16,22,30,.92)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }
  function labelsDrawPreview(ctx) {
    labelsDrawEditHandles(ctx);
    var d = App.labels.drawing;
    if (!d || !d.points || !d.points.length) return;
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = 'rgba(217,180,108,.85)';
    ctx.fillStyle = 'rgba(217,180,108,.9)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (var i = 0; i < d.points.length; i++) {
      var p = labelsProject(d.points[i].lon, d.points[i].lat);
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    for (var j = 0; j < d.points.length; j++) {
      var q = labelsProject(d.points[j].lon, d.points[j].lat);
      ctx.beginPath(); ctx.arc(q.x, q.y, 3.2, 0, 6.2832); ctx.fill();
    }
    ctx.restore();
  }
  async function labelsFetch() {
    if (!App.state) return;
    var name = App.state.name;
    if (App.labels.projectName !== name) {
      App.labels.projectName = name;
      App.labels.userToggled = false;
      App.labels.manual = [];
    }
    try {
      var res = await api('/api/labels?project=' + enc(name));
      // 竞态保护：工程已切换时丢弃过期响应（绝不把别的工程的标注写进来）
      if (!App.state || App.state.name !== name) return;
      var list = (res && res.labels) || [];
      App.labels.items = list;
      App.labels.manual = list.filter(function (l) { return l.source === 'manual'; });
      labelsRebuild();
      labelsRenderList();
      labelsUpdateStatus();
      if (!App.labels.userToggled) {
        var has = list.some(function (l) { return l.text && l.points && l.points.length; });
        setLabelsEnabled(has, true);
      } else {
        requestRender();
      }
    } catch (e) {
      App.labels.items = [];
      App.labels.manual = [];
      labelsRebuild();
      labelsRenderList();
      labelsUpdateStatus();
      requestRender();
    }
  }
  function setLabelsEnabled(on, auto) {
    App.labels.enabled = !!on;
    if (!auto) App.labels.userToggled = true;
    var cb = $('showLabelsPill');
    if (cb) cb.checked = App.labels.enabled;
    var btn = $('btnLabelsPanel');
    if (btn) btn.classList.toggle('active', App.labels.enabled);
    if (App.labels.enabled) {
      labelsApplyOptions();
      requestRender();
      if (labelsTarget() === 'cloud') cloudDrawFrame();
    } else {
      if (App.labels.layer) App.labels.layer.snapAlpha();
      requestRender();
    }
    labelsUpdateStatus();
  }
  function labelsUpdateStatus() {
    var el = $('labelsStatus');
    if (!el) return;
    var items = App.labels.items || [];
    if (!items.length) {
      el.textContent = '当前工程暂无命名标注 · 勾选 [地名] 也不会显示任何内容。';
      return;
    }
    var manual = 0, rivers = 0, bm = 0;
    for (var i = 0; i < items.length; i++) {
      var s = items[i].source;
      if (s === 'manual') manual++; else if (s === 'auto_river') rivers++; else if (s === 'bookmark') bm++;
    }
    el.textContent = '手动 ' + manual + ' · 河名 ' + rivers + ' · 书签 ' + bm +
      ' · 光晕 ' + (labelsTheme() === 'light' ? '纸白' : '炭黑');
  }
  function labelsRenderList() {
    var box = $('labelsList');
    if (!box) return;
    var manual = App.labels.manual || [];
    if (!manual.length) { box.innerHTML = ''; return; }
    var html = '';
    for (var i = 0; i < manual.length; i++) {
      var m = manual[i];
      html += '<div class="labels-item" data-label-id="' + esc(m.id) + '">' +
        '<span class="li-name">' + esc(m.text) + '</span>' +
        '<span class="li-tag">' + esc(LABEL_PRESET_NAMES[m.preset] || m.preset) + '</span>' +
        '<button data-label-edit="' + esc(m.id) + '" title="编辑">✎</button>' +
        '<button data-label-del="' + esc(m.id) + '" title="删除">✕</button>' +
        '</div>';
    }
    box.innerHTML = html;
  }
  function toggleLabelsPanel(force) {
    var panel = $('labelsPanel');
    if (!panel) return;
    var open = force !== undefined ? !!force : panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !open);
    var btn = $('btnLabelsPanel');
    if (btn) {
      btn.classList.toggle('active', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
  }
  function labelsDrawHint(txt) { var el = $('labelsDrawHint'); if (el) el.textContent = txt; }
  function labelsOpenAdd() {
    var form = $('labelsAddForm');
    if (form) form.classList.remove('hidden');
    App.labels.editingId = null;
    App.labels.drawing = { active: false, preset: 'region', points: [] };
    if ($('labelName')) $('labelName').value = '';
    if ($('labelSubtext')) $('labelSubtext').value = '';
    if ($('labelPreset')) $('labelPreset').value = 'region';
    if ($('labelIcon')) $('labelIcon').value = 'auto';
    if ($('labelPriority')) $('labelPriority').value = '55';
    if ($('labelMinZoom')) $('labelMinZoom').value = '1';
    if ($('btnLabelsDrawStart')) $('btnLabelsDrawStart').classList.remove('hidden');
    if ($('btnLabelsDrawEnd')) $('btnLabelsDrawEnd').classList.add('hidden');
    labelsDrawHint('未绘制位置 · 点击「在地图上绘制」后在地图上取点。');
    requestRender();
  }
  function labelsStartDraw() {
    var preset = ($('labelPreset') || {}).value || 'region';
    App.labels.drawing = { active: true, preset: preset, points: [] };
    if ($('btnLabelsDrawStart')) $('btnLabelsDrawStart').classList.add('hidden');
    if ($('btnLabelsDrawEnd')) $('btnLabelsDrawEnd').classList.remove('hidden');
    labelsDrawHint(preset === 'city'
      ? '绘制中：在地图上点击一个位置放置城名。'
      : '绘制中：在地图上依次点击取点（至少 2 点），点「结束绘制」完成。');
    showToast(preset === 'city' ? '在地图上点击放置城名' : '在地图上依次点击取点绘制弧线');
  }
  function labelsStopDraw() {
    if (App.labels.drawing) App.labels.drawing.active = false;
    if ($('btnLabelsDrawStart')) $('btnLabelsDrawStart').classList.remove('hidden');
    if ($('btnLabelsDrawEnd')) $('btnLabelsDrawEnd').classList.add('hidden');
    var n = (App.labels.drawing && App.labels.drawing.points) || [];
    labelsDrawHint(n.length ? ('已取 ' + n.length + ' 点 · 填写名称后保存。') : '未绘制位置 · 点击「在地图上绘制」后在地图上取点。');
    requestRender();
  }
  function labelsAddPoint(x, y) {
    var d = App.labels.drawing;
    if (!d || !d.active) return;
    var ll = screenToLonLat(x, y);
    var lon = Math.max(-180, Math.min(180, negLon(ll.lon)));
    var lat = clampLat(ll.lat);
    d.points.push({ lon: Math.round(lon * 1e5) / 1e5, lat: Math.round(lat * 1e5) / 1e5 });
    labelsDrawHint('已取 ' + d.points.length + ' 点' + (d.preset === 'city' ? '（城名单点）' : ''));
    if (d.preset === 'city') labelsStopDraw();
    requestRender();
  }
  async function labelsPostManual(list) {
    if (!App.state) return;
    try {
      var res = await post('/api/labels', { project: App.state.name, labels: list });
      var out = (res && res.labels) || [];
      App.labels.items = out;
      App.labels.manual = out.filter(function (l) { return l.source === 'manual'; });
      labelsRebuild();
      labelsRenderList();
      labelsUpdateStatus();
      setLabelsEnabled(true, true);
      requestRender();
    } catch (e) {
      showToast('标注保存失败：' + e.message, true);
    }
  }
  async function labelsSave() {
    var name = (($('labelName') || {}).value || '').trim();
    var sub = (($('labelSubtext') || {}).value || '').trim();
    var preset = ($('labelPreset') || {}).value || 'region';
    var priority = parseInt(($('labelPriority') || {}).value, 10);
    var minZoom = parseFloat(($('labelMinZoom') || {}).value);
    var iconSel = (($('labelIcon') || {}).value || 'auto');
    var pts = (App.labels.drawing && App.labels.drawing.points) || [];
    if (!name) { showToast('请填写标注名称', true); return; }
    if (!pts.length) { showToast('请先在地图上绘制标注位置', true); return; }
    var id = App.labels.editingId ||
      ('manual_' + Date.now().toString(36) + '_' + Math.floor(Math.random() * 1e4).toString(36));
    var rec = {
      id: id,
      text: name,
      subtext: sub || null,
      preset: preset,
      priority: isFinite(priority) ? priority : 55,
      min_zoom: isFinite(minZoom) ? minZoom : 1,
      points: pts
    };
    /* 图标类型：auto = 未指定（按类型默认）；none = 显式不要图标；其余为 14 枚图标键 */
    if (iconSel && iconSel !== 'auto') rec.icon = (iconSel === 'none') ? null : iconSel;
    var list = (App.labels.manual || []).slice();
    var idx = -1;
    for (var i = 0; i < list.length; i++) { if (list[i].id === id) { idx = i; break; } }
    if (idx >= 0) list[idx] = rec; else list.push(rec);
    await labelsPostManual(list);
    labelsOpenAdd();
    showToast('标注已保存：' + name);
  }
  function labelsEdit(id) {
    var m = null;
    var list = App.labels.manual || [];
    for (var i = 0; i < list.length; i++) { if (list[i].id === id) m = list[i]; }
    if (!m) return;
    var form = $('labelsAddForm');
    if (form) form.classList.remove('hidden');
    App.labels.editingId = m.id;
    App.labels.drawing = {
      active: false,
      preset: m.preset || 'region',
      points: (m.points || []).map(function (p) { return { lon: p.lon, lat: p.lat }; })
    };
    if ($('labelName')) $('labelName').value = m.text || '';
    if ($('labelSubtext')) $('labelSubtext').value = m.subtext || '';
    if ($('labelPreset')) $('labelPreset').value = m.preset || 'region';
    if ($('labelIcon')) $('labelIcon').value = (m.icon === null || m.icon === undefined) ? 'auto' : String(m.icon);
    if ($('labelPriority')) $('labelPriority').value = String(m.priority === undefined ? 55 : m.priority);
    if ($('labelMinZoom')) $('labelMinZoom').value = String(m.min_zoom === undefined ? 1 : m.min_zoom);
    if ($('btnLabelsDrawStart')) $('btnLabelsDrawStart').classList.remove('hidden');
    if ($('btnLabelsDrawEnd')) $('btnLabelsDrawEnd').classList.add('hidden');
    labelsDrawHint('已载入标注 · 可改名称 / 样式，或重新绘制后保存。');
    requestRender();
  }
  async function labelsDelete(id) {
    var list = (App.labels.manual || []).filter(function (l) { return l.id !== id; });
    await labelsPostManual(list);
    showToast('标注已删除');
  }
  function labelsCancel() {
    App.labels.drawing = { active: false, preset: 'region', points: [] };
    App.labels.editingId = null;
    var form = $('labelsAddForm');
    if (form) form.classList.add('hidden');
    requestRender();
  }

  function exportCurrentViewPng() {
    var ov = $('overlay2d'), gl = $('glTerrain'), cl = cloudCanvas();
    if (!ov || !ov.width) return null;
    // 导出时先重绘一次不含标注的叠加层，避免叠加"半透明过渡帧"
    var prevSuppress = App.labels.suppress;
    App.labels.suppress = true;
    try {
      render();
      if (App.clouds.enabled && cl && getComputedStyle(cl).display !== 'none') cloudDrawFrame();
    } catch (e) { /* ignore */ }
    var out = document.createElement('canvas');
    out.width = ov.width; out.height = ov.height;
    var ctx = out.getContext('2d');
    var tp = $('overlayTop');
    if (gl && gl.width && getComputedStyle(gl).display !== 'none') ctx.drawImage(gl, 0, 0);
    ctx.drawImage(ov, 0, 0);
    if (App.clouds.enabled && cl && getComputedStyle(cl).display !== 'none') ctx.drawImage(cl, 0, 0);
    if (tp && tp.width && getComputedStyle(tp).display !== 'none') ctx.drawImage(tp, 0, 0);
    if (App.labels.enabled) {
      // 导出按目标 alpha 即时绘制（绝不截到半透明过渡帧）
      App.labels.suppress = false;
      try {
        var dpr = App.canvasSize.dpr || 1;
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        var st = App.state;
        if (st) {
          var ws = App.view.scale, wh = ws * (st.height / st.width);
          ctx.beginPath();
          ctx.rect(App.view.offX, App.view.offY, ws, wh);
          ctx.clip();
        }
        labelsDrawOnto(ctx, true);
        ctx.restore();
      } catch (e) { /* ignore */ }
    }
    /* 导出铭牌：古典标题铭牌框 + 指南针玫瑰（印在角落，可勾选） */
    if (App.icons.exportDecor) drawExportDecor(ctx, out.width, out.height);
    App.labels.suppress = prevSuppress;
    requestRender();
    return out.toDataURL('image/png');
  }
  /* 导出时先等装饰位图就绪（铭牌 / 指南针），再合成最终 PNG */
  async function exportCurrentViewPngAsync() {
    if (App.icons.exportDecor) {
      var R = window.StudioIconRenderer;
      if (R) {
        try {
          var sp = exportDecorSpec();
          await R.ensure('decor', 'cartouche_frame', iconsTheme(), sp.cartPx);
          await R.ensure('decor', 'compass_rose', iconsTheme(), sp.rosePx);
        } catch (e) { /* ignore */ }
      }
    }
    return exportCurrentViewPng();
  }
  async function downloadCurrentViewPng() {
    var url = await exportCurrentViewPngAsync();
    if (!url) { showToast('当前视图导出失败', true); return; }
    var a = document.createElement('a');
    a.download = 'studio_view_' + Date.now() + '.png';
    a.href = url;
    a.click();
  }

  /* ---------------- UI v2 P2 · 探查固定 / 复制 / 气候图 / A-B 对比 / 比例尺 / 书签 ---------------- */
  function hasMonthlySeries(d) {
    return !!(d && d.has_monthly && Array.isArray(d.monthly_temp_c) && d.monthly_temp_c.length === 12);
  }
  function renderClimograph(d) {
    var box = $('probeClimograph');
    if (!box) return;
    if (!d) {
      box.innerHTML = '<div class="clim-empty">尚无气候数据 · 点「重算气候」<span class="clim-mode">未选中探查点</span></div>';
      return;
    }
    if (hasMonthlySeries(d) && window.StudioClimograph) {
      var svg = window.StudioClimograph.render({
        temp: d.monthly_temp_c,
        precip: d.monthly_precip_mm,
        title: '12 个月气候图'
      });
      if (svg) {
        box.innerHTML = svg + '<div class="clim-caption">12 个月降水（蓝柱）与月均温（珊瑚红折线）· ' +
          fmt(d.lon, 2) + '°, ' + fmt(d.lat, 2) + '°</div>';
        return;
      }
    }
    if (d.climate_available && (d.annual_temp_c !== null || d.annual_precip_mm !== null)) {
      box.innerHTML = '<div class="clim-empty">仅年均值模式<span class="clim-mode">年均温 ' +
        fmt(d.annual_temp_c, 2) + '°C · 年降水 ' + fmt(d.annual_precip_mm, 0) + ' mm（缺 12 个月序列）</span></div>';
      return;
    }
    box.innerHTML = '<div class="clim-empty">尚无气候数据 · 点「重算气候」<span class="clim-mode">' +
      esc(d.surface || '') + ' · 海拔 ' + fmt(d.elevation_m, 0) + ' m</span></div>';
  }
  function probePayload() {
    if (App.probe.pinned && App.probe.data) return App.probe.data;
    return (App.hover.active && App.hover.data) ? App.hover.data : null;
  }
  function updateProbeUI() {
    var st = $('probePinState');
    if (st) st.textContent = App.probe.pinned ? '已固定' : '未固定';
  }
  async function pinAt(lon, lat) {
    if (!App.state) return false;
    try {
      var data = await requestProbe(lon, lat, 'pin');
      App.probe = { pinned: true, data: data, lon: Number(lon), lat: Number(lat) };
      App.hover = { active: true, lon: Number(lon), lat: Number(lat), data: data, x: App.pointer.x, y: App.pointer.y };
      updateProbeUI();
      renderHover();
      renderClimograph(data);
      showToast('已固定探查点：' + fmt(lon, 2) + '°, ' + fmt(lat, 2) + '°');
      return true;
    } catch (e) {
      showToast('探查失败：' + e.message, true);
      return false;
    }
  }
  function pinProbe() {
    if (!App.hover.active || !App.hover.data) {
      showToast('先把指针移到地图上再固定', true);
      return false;
    }
    App.probe = { pinned: true, data: App.hover.data, lon: App.hover.lon, lat: App.hover.lat };
    updateProbeUI();
    renderClimograph(App.probe.data);
    showToast('已固定探查点：' + fmt(App.hover.lon, 2) + '°, ' + fmt(App.hover.lat, 2) + '°');
    return true;
  }
  function legacyCopy(text, ok) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'readonly');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* clipboard unavailable */ }
    document.body.removeChild(ta);
    ok();
  }
  function copyToClipboard(text, label) {
    if (!text) { showToast('没有可复制的内容', true); return false; }
    var ok = function () { showToast('已复制' + (label ? ' ' + label : '')); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(ok, function () { legacyCopy(text, ok); });
      return true;
    }
    legacyCopy(text, ok);
    return true;
  }
  function copyCoord() {
    var d = probePayload();
    if (!d) { showToast('没有探查点', true); return false; }
    return copyToClipboard('经度 ' + fmt(d.lon, 4) + '°, 纬度 ' + fmt(d.lat, 4) + '°', '坐标');
  }
  function copyGeoJSON() {
    var d = probePayload();
    if (!d) { showToast('没有探查点', true); return false; }
    var gj = {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [Number(d.lon), Number(d.lat)] },
      properties: {
        elevation_m: d.elevation_m,
        surface: d.surface,
        climate_code: d.climate_code,
        climate_name: d.climate_name,
        annual_temp_c: d.annual_temp_c,
        annual_precip_mm: d.annual_precip_mm,
        soil_moisture: d.soil_moisture,
        explain_source: d.explain_source
      }
    };
    return copyToClipboard(JSON.stringify(gj, null, 2), 'GeoJSON');
  }
  function copyRow() {
    var d = probePayload();
    if (!d) { showToast('没有探查点', true); return false; }
    var head = 'lon,lat,elevation_m,surface,climate_code,climate_name,annual_temp_c,annual_precip_mm,soil_moisture';
    var row = [d.lon, d.lat, d.elevation_m, d.surface, d.climate_code || '', d.climate_name || '',
      d.annual_temp_c, d.annual_precip_mm, d.soil_moisture].join(',');
    return copyToClipboard(head + '\n' + row, '数据行');
  }
  function setPin(slot) {
    if (!App.hover.active || !App.hover.data) { showToast('先把指针移到地图上再钉点', true); return false; }
    App.pins[slot] = { lon: App.hover.lon, lat: App.hover.lat, data: App.hover.data };
    renderCompare();
    showToast('已钉为 ' + slot + ' 点');
    return true;
  }
  function renderCompare() {
    var box = $('probeCompare');
    if (!box) return;
    var A = App.pins.A, B = App.pins.B;
    if (!A && !B) { box.classList.remove('on'); box.innerHTML = ''; return; }
    box.classList.add('on');
    var rows = [
      ['坐标', function (p) { return fmt(p.lon, 2) + '°, ' + fmt(p.lat, 2) + '°'; }],
      ['气候', function (p) { return (p.data.climate_code || '—') + ' ' + (p.data.climate_name || '—'); }],
      ['年均温', function (p) { return fmt(p.data.annual_temp_c, 2) + '°C'; }],
      ['年降水', function (p) { return fmt(p.data.annual_precip_mm, 0) + ' mm'; }],
      ['海拔', function (p) { return fmt(p.data.elevation_m, 0) + ' m'; }]
    ];
    var html = '<div class="cmp-head"><span>A 点</span><span>B 点</span></div><div class="cmp-grid">';
    for (var i = 0; i < rows.length; i++) {
      html += '<div class="k">' + rows[i][0] + '</div>' +
        '<div class="v">' + (A ? esc(rows[i][1](A)) : '—') + '</div>' +
        '<div class="v">' + (B ? esc(rows[i][1](B)) : '—') + '</div>';
    }
    box.innerHTML = html + '</div>';
  }
  function updateScaleBar() {
    var label = $('scaleBarLabel'), line = $('scaleBarLine');
    if (!label || !line) return;
    var cw = App.canvasSize.w, ch = App.canvasSize.h;
    var aspect = worldAspect();
    var cLat = 90 - ((ch / 2 - App.view.offY) / (App.view.scale * aspect)) * 180;
    var R = 6371;
    if (App.state && App.state.planet_params && App.state.planet_params.radius_km) {
      R = Number(App.state.planet_params.radius_km) || R;
    }
    // App.view.scale = 整个 360° 经度幅宽的像素数，故 1° lon = scale/360 px
    var kmPerDeg = Math.PI / 180 * R * Math.cos(cLat * Math.PI / 180);
    var kmPerPx = kmPerDeg * 360 / Math.max(1e-6, App.view.scale);
    if (!(kmPerPx > 0) || !isFinite(kmPerPx)) { label.textContent = '— km'; return; }
    var rawKm = kmPerPx * 96;
    var exp = Math.floor(Math.log(rawKm) / Math.LN10);
    var base = Math.pow(10, exp);
    var f = rawKm / base;
    var nice = (f < 1.5 ? 1 : (f < 3.5 ? 2 : (f < 7.5 ? 5 : 10))) * base;
    var px = nice / kmPerPx;
    if (px < 26) { nice = nice * 2; px = nice / kmPerPx; }
    var txt = (nice >= 1000 ? (nice / 1000) + ' 千 km' : nice + ' km');
    var key = txt + '|' + px.toFixed(1);
    if (App.scaleBarState === key) return;
    App.scaleBarState = key;
    label.textContent = txt;
    line.style.width = px.toFixed(1) + 'px';
  }
  function focusPoint(lon, lat, mult) {
    if (!App.state) return null;
    var fit = getFitScale();
    var s = Math.max(fit * 0.8, Math.min(fit * 40, fit * Number(mult || 8)));
    var cw = App.canvasSize.w, ch = App.canvasSize.h;
    var aspect = worldAspect();
    App.view.scale = s;
    App.view.offX = cw / 2 - ((lon + 180) / 360) * s;
    App.view.offY = ch / 2 - ((90 - lat) / 180) * s * aspect;
    App.view.fitted = false;
    requestRender();
    return { scale: s, offX: App.view.offX, offY: App.view.offY };
  }
  function bookmarkListFrom(doc) {
    if (!doc) return [];
    if (Array.isArray(doc)) return doc;
    if (Array.isArray(doc.bookmarks)) return doc.bookmarks;
    if (doc.bookmarks && Array.isArray(doc.bookmarks.bookmarks)) return doc.bookmarks.bookmarks;
    return [];
  }
  async function loadBookmarks() {
    if (!App.state) return [];
    try {
      var doc = await api('/api/bookmarks?project=' + enc(App.state.name));
      App.bookmarks = bookmarkListFrom(doc);
    } catch (e) {
      App.bookmarks = [];
    }
    renderBookmarks();
    return App.bookmarks;
  }
  function renderBookmarks() {
    var box = $('bookmarkList');
    if (!box) return;
    var cnt = $('bookmarkCount');
    if (cnt) cnt.textContent = String(App.bookmarks.length);
    if (!App.bookmarks.length) {
      box.innerHTML = '<div class="hint">尚无书签：点击地图固定一点后在此命名保存。</div>';
      return;
    }
    var html = '';
    for (var i = 0; i < App.bookmarks.length; i++) {
      var b = App.bookmarks[i] || {};
      html += '<div class="bookmark-item" data-testid="bookmark-item" data-bm-id="' + esc(b.id || '') + '">' +
        '<span class="bm-name" data-bm-jump="' + esc(b.id || '') + '" title="跳转到书签">' + esc(b.name || '未命名') + '</span>' +
        '<span class="bm-icon">' + esc(ATLAS_ICON_LABEL[b.icon] || '书签') + '</span>' +
        '<span class="bm-coord">' + fmt(b.lon, 2) + ', ' + fmt(b.lat, 2) + '</span>' +
        '<button class="bm-del" data-bm-del="' + esc(b.id || '') + '" title="删除书签">×</button></div>';
    }
    box.innerHTML = html;
  }
  async function saveBookmark() {
    var lon = null, lat = null;
    if (App.probe.pinned && App.probe.lon !== null) { lon = App.probe.lon; lat = App.probe.lat; }
    else if (App.hover.active) { lon = App.hover.lon; lat = App.hover.lat; }
    if (lon === null || lat === null) { showToast('先把指针移到地图上再存书签', true); return false; }
    var input = $('bookmarkName');
    var name = (input && input.value && input.value.trim())
      ? input.value.trim()
      : ('点位 ' + fmt(lon, 2) + '°, ' + fmt(lat, 2) + '°');
    try {
      var bmIcon = (($('bookmarkIcon') || {}).value || 'bookmark');
      var res = await post('/api/bookmarks', { project: App.state.name, action: 'add', name: name, lon: lon, lat: lat, icon: bmIcon });
      App.bookmarks = bookmarkListFrom(res && res.bookmarks ? res.bookmarks : res);
      renderBookmarks();
      if (input) input.value = '';
      showToast('书签已保存到工程：' + name);
      return true;
    } catch (e) {
      showToast('书签保存失败：' + e.message, true);
      return false;
    }
  }
  async function deleteBookmark(id) {
    try {
      var res = await post('/api/bookmarks', { project: App.state.name, action: 'remove', id: id });
      App.bookmarks = bookmarkListFrom(res && res.bookmarks ? res.bookmarks : res);
      renderBookmarks();
      showToast('书签已删除');
      return true;
    } catch (e) {
      showToast('书签删除失败：' + e.message, true);
      return false;
    }
  }
  function jumpBookmark(id) {
    for (var i = 0; i < App.bookmarks.length; i++) {
      var b = App.bookmarks[i] || {};
      if (b.id === id) {
        focusPoint(Number(b.lon), Number(b.lat), 8);
        showToast('已跳转：' + (b.name || '书签'));
        return true;
      }
    }
    return false;
  }
  function bindP2Events() {
    var bind = function (id, fn) {
      var el = $(id);
      if (el) el.addEventListener('click', fn);
    };
    bind('btnCopyCoord', copyCoord);
    bind('btnCopyGeoJSON', copyGeoJSON);
    bind('btnCopyRow', copyRow);
    bind('btnPinA', function () { setPin('A'); });
    bind('btnPinB', function () { setPin('B'); });
    bind('btnAddBookmark', saveBookmark);
    bind('btnBookmarkAdd', saveBookmark);
    var list = $('bookmarkList');
    if (list) {
      list.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.getAttribute) return;
        var del = t.getAttribute('data-bm-del');
        if (del) { deleteBookmark(del); return; }
        var jump = t.getAttribute('data-bm-jump');
        if (jump) jumpBookmark(jump);
      });
    }
    renderClimograph(null);
    updateProbeUI();
  }

  /* ---------------- mode / layer handlers ---------------- */
  function applyModeSwitch(mode, opts) {
    opts = opts || {};
    App.mode = mode;
    App.drag = null;
    stopInteractionLoop();
    hideHover();
    if (App.sm) {
      App.sm.setMode(mode);
      var st = App.sm.getState();
      if (opts.reveal !== false) {
        if (!st.panel.left.open || st.panel.left.card !== 'tool') App.sm.setLeftCard('tool');
      }
    }
    if (App.settingsOpen && isNarrowViewport()) closeSettings();
    updateModeUI();
    saveViewPrefsDebounced();
  }
  async function setMode(mode, opts) {
    opts = opts || {};
    var m = normalizeMode(mode);
    if (!m) return false;
    if (App.drag) {
      var tr = App.sm ? App.sm.getTransient() : null;
      if (tr === 'river_draft' && (App.drag.type === 'draw' || App.drag.type === 'erase' || App.drag.type === 'node')) {
        // never silently drop a river draft: auto-commit first, then switch tool
        try {
          await finishRiverDrag();
          App.debug.autoCommitDrafts++;
          showToast('已自动提交当前画河草稿，可按 Ctrl+Z 撤销');
        } catch (e) { /* finishRiverDrag reports its own errors */ }
      } else {
        cancelActiveDragSilently();
      }
    }
    if (App.spacePan) endSpacePan(true);
    applyModeSwitch(m, opts);
    return true;
  }
  function cancelActiveDragSilently() {
    var d = App.drag;
    App.drag = null;
    stopInteractionLoop();
    if (App.sm) {
      var tr = App.sm.getTransient();
      if (tr === 'dragging' || tr === 'river_draft') App.sm.clearTransient(tr);
    }
    updateCursor();
    updateUndoUI();
    requestRender();
    return d;
  }
  function ensureWebglController() {
    if (App.glCtrl) return true;
    if (!window.WebGLTerrain || !WebGLTerrain.isSupported()) return false;
    var ctrl = WebGLTerrain.create($('glTerrain'));
    if (!ctrl || ctrl.error || typeof ctrl.draw !== 'function') {
      if (ctrl && ctrl.error) showToast('WebGL2 着色器初始化失败：' + ctrl.error, true);
      return false;
    }
    ctrl.onUpdate = function () {
      if (ctrl.manifest) {
        App.humanStats = ctrl.manifest.human_stats || App.humanStats;
        App.humanVectors = ctrl.manifest.human_vectors || App.humanVectors;
        renderHumanStatus();
      }
      updateWebglStatus();
      requestRender();
    };
    ctrl.onError = function (err) {
      showToast('实时卫星贴图加载失败：' + ((err && err.message) || err), true);
      updateWebglStatus();
    };
    App.glCtrl = ctrl;
    var cs = App.canvasSize;
    ctrl.setSize(cs.w, cs.h, cs.dpr);
    return true;
  }
  function syncWebglControls() {
    var p = App.webglParams;
    if ($('sunAzimuth')) {
      $('sunAzimuth').value = String(p.sunAzimuth);
      $('sunAzimuthVal').textContent = Math.round(p.sunAzimuth) + '°';
    }
    if ($('sunElev')) {
      $('sunElev').value = String(p.sunElev);
      $('sunElevVal').textContent = Math.round(p.sunElev) + '°';
    }
    if ($('reliefScale')) {
      $('reliefScale').value = String(p.relief);
      $('reliefScaleVal').textContent = Number(p.relief).toFixed(2) + '×';
    }
    if ($('tileDensity')) {
      $('tileDensity').value = String(p.tileDensity);
      $('tileDensityVal').textContent = Number(p.tileDensity).toFixed(2) + '×';
    }
    if ($('shadowStrength')) {
      $('shadowStrength').value = String(p.shadowStrength);
      $('shadowStrengthVal').textContent = Number(p.shadowStrength).toFixed(2) + '×';
    }
    if ($('macroContrast')) {
      $('macroContrast').value = String(p.macroContrast);
      $('macroContrastVal').textContent = Number(p.macroContrast).toFixed(2) + '×';
    }
    syncPaletteButtons();
    var engBtns = document.querySelectorAll('#engineModeButtons button');
    for (var i = 0; i < engBtns.length; i++) {
      var isWebgl = engBtns[i].getAttribute('data-engine') === 'webgl';
      engBtns[i].classList.toggle('active', isWebgl ? (App.layer === 'webgl') : (App.layer !== 'webgl'));
    }
    var ft = $('frostedToggle');
    if (ft) ft.checked = !!App.frosted;
  }
  function syncPaletteButtons() {
    var cur = App.webglParams.palette === 'fresh' ? 'fresh' : 'euro';
    var btns = document.querySelectorAll('#hypsoPaletteButtons button[data-palette]');
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-palette') === cur;
      btns[i].classList.toggle('active', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    var hint = $('hypsoPaletteHint');
    if (hint) {
      hint.textContent = cur === 'fresh'
        ? '史图清新已启用：浅青绿平原 #b5d08e · 奶油黄绿丘陵 #d6d294 · 暖杏陶赭高原 #dc9f68；浅灰绿低反差柔和阴影；河网为清澈钴蓝 #256be0 细河。'
        : '欧式深海（默认）：原有分层设色配色与阴影保持不变。可随时切回【史图清新】。';
    }
  }
  function setHypsoPalette(name) {
    var p = name === 'fresh' ? 'fresh' : 'euro';
    App.webglParams.palette = p;
    syncWebglControls();
    if (currentViewKey() !== 'hypso') {
      selectView('hypso');
    } else {
      if (App.layer === 'webgl') renderLegend();
      requestRender();
    }
    saveViewPrefsDebounced();
    showToast(p === 'fresh'
      ? '已切换【史图清新】色板：浅青绿平原 · 奶油丘陵 · 陶赭高原 · 钴蓝细河'
      : '已切换【欧式深海】色板（默认配色）');
    return App.webglParams.palette;
  }
  function setWebglParams(patch) {
    if (!patch) return Object.assign({}, App.webglParams);
    var p = App.webglParams;
    if (patch.sunAzimuth !== undefined) p.sunAzimuth = Math.max(0, Math.min(360, Number(patch.sunAzimuth)));
    if (patch.sunElev !== undefined) p.sunElev = Math.max(8, Math.min(75, Number(patch.sunElev)));
    if (patch.relief !== undefined) p.relief = Math.max(0.5, Math.min(4.0, Number(patch.relief)));
    if (patch.reliefScale !== undefined) p.relief = Math.max(0.5, Math.min(4.0, Number(patch.reliefScale)));
    if (patch.tileDensity !== undefined) p.tileDensity = Math.max(0.5, Math.min(4.0, Number(patch.tileDensity)));
    if (patch.shadowStrength !== undefined) p.shadowStrength = Math.max(0.0, Math.min(1.5, Number(patch.shadowStrength)));
    if (patch.macroContrast !== undefined) p.macroContrast = Math.max(0.4, Math.min(2.0, Number(patch.macroContrast)));
    if (patch.styleMode !== undefined) p.styleMode = Math.max(0, Math.min(2, Math.round(Number(patch.styleMode) || 0)));
    if (patch.palette !== undefined) p.palette = patch.palette === 'fresh' ? 'fresh' : 'euro';
    if (patch.humanOverlay !== undefined) {
      App.showHuman = !!Number(patch.humanOverlay);
      p.humanOverlay = App.showHuman ? 1 : 0;
      if ($('showHuman')) $('showHuman').checked = App.showHuman;
      if ($('showHumanPill')) $('showHumanPill').checked = App.showHuman;
      renderHumanStatus();
    }
    syncWebglControls();
    syncLayerButtons();
    updateWebglStatus();
    saveViewPrefsDebounced();
    requestRender();
    return Object.assign({}, p);
  }
  function updateWebglStatus() {
    var el = $('webglStatus');
    var meta = $('webglMeta');
    if (!el) return;
    if (!window.WebGLTerrain || !WebGLTerrain.isSupported()) {
      el.textContent = '当前浏览器不支持 WebGL2：底部胶囊条三套实时风格将静默回退到烘焙瓦片。';
      el.classList.add('warn');
      return;
    }
    var c = App.glCtrl;
    if (!c) {
      el.textContent = '未启用：底部胶囊条点击 [仿卫星] / [分层设色] / [白模雕山]，或打开 [使用 WebGL2 实时光影] 进入实时着色。';
      el.classList.remove('warn', 'good');
      return;
    }
    var info = c.getInfo();
    if (info.error) {
      el.textContent = '错误：' + info.error;
      el.classList.add('warn');
      el.classList.remove('good');
    } else if (info.loading) {
      el.textContent = '正在加载 16 位 RG8 高程 / 气候权重 / 人文掩膜 / 7 组无缝微材质…';
      el.classList.remove('warn', 'good');
    } else if (info.ready) {
      el.textContent = '实时就绪 · Dirty-Flag 按需渲染（静止零重绘） · ' + String(info.renderer || '').slice(0, 64) +
        (info.climate_fallback ? ' · 气候回退权重' : ' · 真实气候权重');
      el.classList.remove('warn');
      el.classList.add('good');
      if (meta) {
        meta.textContent = 'RG8 16 位 · 步长 ' + Number(info.height_step_m).toFixed(3) +
          ' m · 最大往返误差 ' + Number(info.max_roundtrip_error_m).toFixed(3) +
          ' m · 贴图 ' + info.texture_width + '×' + info.texture_height +
          ' · ' + info.materials + ' 组微材质 · 长投影 16 步 · 实时卫星/分层设色/白模 · 人文城镇 ' +
          ((info.human_stats && info.human_stats.towns) || 0) + ' 座';
      }
    } else {
      el.textContent = App.layer === 'webgl' ? '准备中…' : '待机（打开 [使用 WebGL2 实时光影] 可调回 WebGL2 实时渲染）';
      el.classList.remove('warn', 'good');
    }
  }
  function drawWebglOnce() {
    if (App.layer !== 'webgl' || !App.glCtrl || !App.state) return false;
    var st = App.state;
    App.debug.webglDraws = (App.debug.webglDraws || 0) + 1;
    return App.glCtrl.draw({
      scale: App.view.scale,
      offX: App.view.offX,
      offY: App.view.offY,
      worldAspect: st.height / st.width
    }, App.webglParams);
  }
  function webglFrame() { App.webglRaf = 0; }
  // Dirty-Flag rendering: no persistent rAF loop. render() draws WebGL once per dirty frame;
  // idle state performs zero rAF callbacks and zero GL draws. While a drag/wheel gesture is
  // active, a temporary pacing loop keeps one GL draw per frame (sparse on-demand draws show
  // GPU wake-up tail latency); it stops by itself once the gesture ends.
  function interactionTick() {
    if (!App.interactLoopActive) { App.interactLoopRaf = 0; return; }
    if (!interactionPacingAllowed()) { stopInteractionLoop(); return; }
    var dragging = !!App.drag;
    var zooming = !!App.lastGestureAt && (performance.now() - App.lastGestureAt < 180);
    if (!dragging && !zooming) {
      App.interactLoopActive = false;
      App.interactLoopRaf = 0;
      return;
    }
    if (App.layer === 'webgl' && App.glCtrl && webglSupported()) {
      if (App.debug.webglDraws === App.lastInteractDraws) {
        if (drawWebglOnce()) App.debug.interactDraws = (App.debug.interactDraws || 0) + 1;
      }
      App.lastInteractDraws = App.debug.webglDraws;
    }
    App.interactLoopRaf = requestAnimationFrame(interactionTick);
  }
  function interactionPacingAllowed() {
    if (!App.glCtrl || !App.glCtrl.getInfo) return false;
    var info = App.glCtrl.getInfo();
    var renderer = String((info && info.renderer) || '');
    // Software rasterizers (SwiftShader / llvmpipe) take hundreds of ms per full-screen
    // WebGL frame; extra pacing frames would starve input, so stay strictly on-demand.
    return !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);
  }
  function startInteractionLoop() {
    if (App.interactLoopActive) return;
    if (App.layer !== 'webgl' || !App.glCtrl || !App.state || !webglSupported()) return;
    if (!interactionPacingAllowed()) return;
    App.interactLoopActive = true;
    App.lastInteractDraws = App.debug.webglDraws || 0;
    App.interactLoopRaf = requestAnimationFrame(interactionTick);
  }
  function stopInteractionLoop() {
    if (App.interactLoopRaf) cancelAnimationFrame(App.interactLoopRaf);
    App.interactLoopRaf = 0;
    App.interactLoopActive = false;
  }
  function updateWebglLoop() {
    if (App.webglRaf) {
      cancelAnimationFrame(App.webglRaf);
      App.webglRaf = 0;
    }
    if (App.layer !== 'webgl') stopInteractionLoop();
  }
  function setLayer(layer, opts) {
    opts = opts || {};
    if (!App.state) return false;
    if (layer === 'climate' && !App.state.has_climate) {
      if (!opts.silent) showToast('尚未生成气候输出：请先点击 [⚡ 重算物理气候与洋流]', true);
      return false;
    }
    if (layer === 'terray' && !App.state.has_terray_ortho) {
      if (!opts.silent) showToast('尚未回烘 Terray 正射：请打开 [🖼 图册与海报] 导入正射 PNG', true);
      return false;
    }
    if (layer === 'webgl') {
      if (!webglSupported()) {
        if (!opts.silent) showToast('当前浏览器不支持 WebGL2，已自动回退烘焙瓦片', true);
        if (App.layer === 'webgl') App.layer = bakedFallbackLayer(App.viewKey);
        syncLayerButtons();
        updateWebglLoop();
        requestRender();
        return false;
      }
      if (!ensureWebglController()) {
        if (!opts.silent) showToast('WebGL2 渲染器初始化失败，已自动回退烘焙瓦片', true);
        if (App.layer === 'webgl') App.layer = bakedFallbackLayer(App.viewKey);
        syncLayerButtons();
        updateWebglLoop();
        requestRender();
        return false;
      }
      App.glCtrl.loadState(App.state);
    } else if (layer === 'climate') {
      App.viewKey = 'climate';
    } else if (layer === 'terray') {
      App.viewKey = 'terray';
    } else if (layer === 'terrain' && !opts.keepViewKey) {
      if (App.viewKey !== 'sat' && App.viewKey !== 'hypso') App.viewKey = 'hypso';
    } else if (layer === 'clay' && !opts.keepViewKey) {
      App.viewKey = 'clay';
    }
    App.layer = layer;
    App.legendCollapsed = false;
    syncLayerButtons();
    syncWebglControls();
    updateWebglStatus();
    updateWebglLoop();
    saveViewPrefsDebounced();
    requestRender();
    return true;
  }
  function selectView(viewKey) {
    if (!App.state) return;
    wikiSyncTheme(viewKey);   /* 主题联动：史图清新/白模 -> light，仿卫星/柯本/正射 -> dark */
    if (viewKey === 'sat' || viewKey === 'hypso' || viewKey === 'clay') {
      App.viewKey = viewKey;
      App.webglParams.styleMode = styleIndexForView(viewKey);
      if (webglSupported()) {
        // clicking [仿卫星] / [分层设色] / [白模雕山] always turns WebGL2 realtime back on
        App.realtimeOn = true;
        syncWebglControls();
        if (setLayer('webgl')) return;
        App.realtimeOn = false;
      } else {
        App.realtimeOn = false;
      }
      // WebGL2 unsupported (or controller failed): silent fallback to baked tiles
      setLayer(bakedFallbackLayer(viewKey), { silent: true, keepViewKey: true });
      syncWebglControls();
      wikiSyncTheme(viewKey);
      return;
    }
    if (viewKey === 'climate' || viewKey === 'terray') {
      setLayer(viewKey);
      wikiSyncTheme(viewKey);
      return;
    }
  }
  function setRealtimeLighting(on) {
    var supp = webglSupported();
    App.realtimeOn = !!on && supp;
    var vk = currentViewKey();
    var isStyleView = (vk === 'sat' || vk === 'hypso' || vk === 'clay');
    if (!isStyleView) {
      syncLayerButtons();
      saveViewPrefsDebounced();
      return;
    }
    if (App.realtimeOn) {
      if (setLayer('webgl')) return;
      App.realtimeOn = false;
    }
    if (App.layer === 'webgl') {
      setLayer(bakedFallbackLayer(vk), { silent: true, keepViewKey: true });
    } else {
      syncLayerButtons();
    }
    updateWebglStatus();
    saveViewPrefsDebounced();
  }
  function setRiverAction(act) {
    if (['free', 'redraw', 'eraser', 'nodes'].indexOf(act) < 0) return;
    App.riverAction = act;
    var btns = document.querySelectorAll('#riverActions button');
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i].getAttribute('data-act') === act);
    $('eraserRow').classList.toggle('hidden', act !== 'eraser');
    var hints = {
      free: '自由画河：按住左键一笔拖完自动抽稀 + Chaikin 平滑；河道模式点击空白绝不触发地形雕刻。',
      redraw: '选中一笔重画：先点中旧河并按住拖拽画新线，覆盖旧几何，保留 river_id / 名称 / 级别，并更新 width_scale。',
      eraser: '橡皮扫除：按住左键扫除多余支流或河段；可一键清空自动 D8 河。',
      nodes: '微调节点：默认隐藏节点；勾选 [显示节点] 后拖拽节点，邻近节点按比例软跟随（±1:0.55 / ±2:0.25）。'
    };
    $('riverHint').textContent = hints[act];
    updateCursor();
    requestRender();
  }
  function setTier(tier) {
    App.tier = tier;
    var btns = document.querySelectorAll('#tierButtons button');
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('active', Number(btns[i].getAttribute('data-tier')) === tier);
    renderLegend();
  }
  function setBrush(brush) {
    if (BRUSH_MODES.indexOf(brush) < 0) return;
    App.brush = brush;
    var btns = document.querySelectorAll('#brushButtons button');
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i].getAttribute('data-brush') === brush);
  }

  /* ---------------- terrain editing (only in terrain mode) ---------------- */
  function brushJobFromScreen(x, y) {
    if (App.mode !== 'sculpt' || !App.state) return null;
    if (!insideWorld(x, y)) return null;
    var ll = screenToLonLat(x, y);
    return {
      project: App.state.name,
      lon: Math.max(-180, Math.min(180, negLon(ll.lon))),
      lat: clampLat(ll.lat),
      radius_px: App.brushRadius,
      mode: App.brush,
      strength: App.brushStrength,
      coast_protect: $('coastProtect').checked
    };
  }
  function terrainDab(x, y) {
    if (App.mode !== 'sculpt') return;
    if (blockWriteDuringRecompute('地形雕刻')) return;
    var job = brushJobFromScreen(x, y);
    if (!job) return;
    App.terrainPending = job;
    if (!App.terrainBusy) flushTerrain();
  }
  async function flushTerrain() {
    if (App.recomputeBusy) {
      App.terrainPending = null;
      blockWriteDuringRecompute('地形雕刻');
      return;
    }
    if (App.terrainBusy) return;
    var job = App.terrainPending;
    App.terrainPending = null;
    if (!job) return;
    App.terrainBusy = true;
    App.debug.terrainApplyCalls++;
    try {
      if (App.recomputeBusy) {
        blockWriteDuringRecompute('地形雕刻');
        return;
      }
      var res = await post('/api/terrain/apply', job);
      if (res.changed && App.state) {
        App.state.terrain_sculpt_count = res.terrain_sculpt_count;
        App.state.terrain_version = res.terrain_version;
        App.state.checksum = res.dem_checksum;
        if (App.state.has_climate) App.state.climate_stale = true;
        renderTerrainStatsOnly();
        markDirty();
        pushHistory({ kind: 'terrain', label: '地形' });
        requestRender();
      }
    } catch (e) {
      showToast('雕刻失败：' + e.message, true);
    } finally {
      App.terrainBusy = false;
      if (App.terrainPending) flushTerrain();
    }
  }
  async function undoTerrain() {
    return historyUndo();
  }
  async function doOrogeny() {
    if (!App.state) return;
    if (blockWriteDuringRecompute('地形雕刻')) return;
    try {
      var res = await post('/api/terrain/orogeny', { project: App.state.name, strength: 1.0 });
      if (res.changed) {
        await refreshState(true);
        markDirty();
        pushHistory({ kind: 'terrain', label: '地形' });
        showToast('河流反推分水岭造山带完成：最大抬升 ' + fmt(res.max_add_m, 0) + ' m');
      } else {
        showToast('造山带未生成：' + (res.reason || '无河流'), true);
      }
    } catch (e) { showToast('造山带失败：' + e.message, true); }
  }

  /* ---------------- history (draft-first Ctrl+Z / Ctrl+Y) ---------------- */
  function cloneRiversState() {
    var base = (App.rivers && App.rivers.features) ? App.rivers : { type: 'FeatureCollection', features: [] };
    return JSON.parse(JSON.stringify(base));
  }
  function pushHistory(entry) {
    var h = App.history;
    h.stack.push(entry);
    while (h.stack.length > 40) h.stack.shift();
    h.redo.length = 0;
    updateUndoUI();
  }
  function recordRiverHistory(before, selectedBefore) {
    var after = cloneRiversState();
    if (JSON.stringify(before) === JSON.stringify(after)) return false;
    pushHistory({
      kind: 'river', label: '河道',
      before: before, after: after,
      selectedBefore: selectedBefore || null,
      selectedAfter: App.selectedRiverId || null
    });
    return true;
  }
  function draftStrokeCount() {
    var d = App.drag;
    if (!d) return 0;
    if ((d.type === 'draw' || d.type === 'erase') && d.points && d.points.length) return 1;
    if (d.type === 'node') return 1;
    return 0;
  }
  function updateUndoUI() {
    var el = $('undoStatusText');
    var undoBtn = $('btnHistoryUndo');
    var redoBtn = $('btnHistoryRedo');
    var h = App.history || { stack: [], redo: [] };
    var draft = draftStrokeCount();
    var total = h.stack.length + draft;
    var target = '';
    if (draft) target = '撤销·草稿笔划';
    else if (h.stack.length) {
      var top = h.stack[h.stack.length - 1];
      target = top.kind === 'river' ? '撤销·河道' : '撤销·地形';
    } else target = '暂无历史';
    var text = '可撤 ' + total + ' 步 · ' + target;
    if (el) el.textContent = text;
    if (undoBtn) {
      undoBtn.disabled = total === 0;
      undoBtn.title = '撤销（Ctrl+Z）' + (total ? ' · ' + target : '');
    }
    if (redoBtn) {
      var redoTop = h.redo.length ? h.redo[h.redo.length - 1] : null;
      redoBtn.disabled = h.redo.length === 0;
      redoBtn.title = '重做（Ctrl+Y）' + (redoTop ? ' · 重做·' + (redoTop.kind === 'river' ? '河道' : '地形') : '');
    }
    var panelUndo = $('btnUndo');
    if (panelUndo) panelUndo.title = 'Ctrl+Z · ' + text;
  }
  function restoreRiverCoords(riverId, startCoords) {
    var feat = findRiver(riverId);
    if (!feat || !startCoords) return;
    var coords = [];
    for (var i = 0; i < startCoords.length; i++) coords.push([startCoords[i][0], startCoords[i][1]]);
    feat.geometry.coordinates = coords;
  }
  function undoDraftStep() {
    var d = App.drag;
    if (!d) return false;
    if (d.type === 'draw' || d.type === 'erase') {
      var pts = d.points || [];
      if (!pts.length) return false;
      pts.pop();
      App.debug.draftUndoSteps = (App.debug.draftUndoSteps || 0) + 1;
      if (!pts.length) {
        App.drag = null;
        stopInteractionLoop();
        if (App.sm && App.sm.getTransient() === 'river_draft') App.sm.clearTransient('river_draft');
        updateCursor();
        showToast('已撤销草稿内笔划并取消当前草稿');
      } else {
        showToast('已撤销草稿内 1 个笔划点（剩余 ' + pts.length + '）');
      }
      updateUndoUI();
      requestRender();
      return true;
    }
    if (d.type === 'node') {
      restoreRiverCoords(d.riverId, d.startCoords);
      App.drag = null;
      stopInteractionLoop();
      if (App.sm && App.sm.getTransient() === 'river_draft') App.sm.clearTransient('river_draft');
      App.debug.draftUndoSteps = (App.debug.draftUndoSteps || 0) + 1;
      updateCursor();
      updateUndoUI();
      requestRender();
      showToast('已撤销节点拖拽草稿（恢复到拖拽前）');
      return true;
    }
    return false;
  }
  function cancelRiverDraft() {
    var d = App.drag;
    if (!d) {
      if (App.sm && App.sm.getTransient() === 'river_draft') App.sm.clearTransient('river_draft');
      return false;
    }
    if (d.type === 'draw' || d.type === 'erase' || d.type === 'node') {
      if (d.type === 'node') restoreRiverCoords(d.riverId, d.startCoords);
      App.drag = null;
      stopInteractionLoop();
      if (App.sm && App.sm.getTransient() === 'river_draft') App.sm.clearTransient('river_draft');
      updateCursor();
      updateUndoUI();
      requestRender();
      showToast('已取消当前画河草稿（未写入）');
      return true;
    }
    return false;
  }
  function removeHistoryEntry(stack, entry) {
    if (stack[stack.length - 1] === entry) { stack.pop(); return; }
    var idx = stack.lastIndexOf(entry);
    if (idx >= 0) stack.splice(idx, 1);
  }
  async function replayRiverSnapshot(snapshot, selectedId) {
    var res = await post('/api/rivers/save', { project: App.state.name, rivers: snapshot });
    if (res && res.state) applyState(res.state, { fit: false });
    else await reloadRivers();
    App.selectedRiverId = (selectedId && findRiver(selectedId)) ? selectedId : null;
    markDirty();
    renderRiverList();
    requestRender();
  }
  async function historyUndo() {
    if (!App.state) return false;
    if (undoDraftStep()) return true;
    if (App.history.busy) return false;
    var stack = App.history.stack;
    if (!stack.length) { showToast('没有可撤销的已提交历史'); return false; }
    var entry = stack[stack.length - 1];
    App.history.busy = true;
    try {
      if (entry.kind === 'terrain') {
        var res = await post('/api/terrain/undo', { project: App.state.name });
        if (!res.undone) { showToast('服务端无更早的地形笔迹（可能已被撤销）', true); return false; }
        removeHistoryEntry(stack, entry);
        App.history.redo.push(entry);
        await refreshState(true);
        markDirty();
        showToast('已撤销 1 步 · 地形');
        return true;
      }
      if (entry.kind === 'river') {
        await replayRiverSnapshot(entry.before, entry.selectedBefore);
        removeHistoryEntry(stack, entry);
        App.history.redo.push(entry);
        showToast('已撤销 1 步 · 河道');
        return true;
      }
      return false;
    } catch (e) {
      showToast('撤销失败：' + e.message, true);
      return false;
    } finally {
      App.history.busy = false;
      updateUndoUI();
    }
  }
  async function historyRedo() {
    if (!App.state) return false;
    if (App.history.busy) return false;
    var redo = App.history.redo;
    if (!redo.length) { showToast('没有可重做的历史'); return false; }
    var entry = redo[redo.length - 1];
    if (entry.kind === 'terrain') {
      showToast('地形重做暂不支持（服务端仅保留单向地形撤销栈）', true);
      return false;
    }
    App.history.busy = true;
    try {
      if (entry.kind === 'river') {
        await replayRiverSnapshot(entry.after, entry.selectedAfter);
        removeHistoryEntry(redo, entry);
        App.history.stack.push(entry);
        while (App.history.stack.length > 40) App.history.stack.shift();
        showToast('已重做 1 步 · 河道');
        return true;
      }
      return false;
    } catch (e) {
      showToast('重做失败：' + e.message, true);
      return false;
    } finally {
      App.history.busy = false;
      updateUndoUI();
    }
  }

  /* ---------------- river interactions ---------------- */
  function cloneCoords(feat) {
    var out = [];
    var coords = feat.geometry.coordinates;
    for (var i = 0; i < coords.length; i++) out.push([coords[i][0], coords[i][1]]);
    return out;
  }
  function hitTestRiver(x, y) {
    var feats = (App.rivers && App.rivers.features) || [];
    var best = null, bestD = 14;
    for (var i = 0; i < feats.length; i++) {
      var f = feats[i];
      var coords = (f.geometry && f.geometry.coordinates) || [];
      for (var j = 0; j < coords.length - 1; j++) {
        var a = lonLatToScreen(coords[j][0], coords[j][1]);
        var b = lonLatToScreen(coords[j + 1][0], coords[j + 1][1]);
        var dx = b.x - a.x, dy = b.y - a.y;
        var den = dx * dx + dy * dy;
        var t = den > 1e-9 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / den)) : 0;
        var px = a.x + t * dx, py = a.y + t * dy;
        var d = Math.hypot(x - px, y - py);
        if (d < bestD) { bestD = d; best = f; }
      }
    }
    return best;
  }
  function hitTestNode(x, y) {
    var feats = (App.rivers && App.rivers.features) || [];
    var best = null, bestD = 11;
    for (var i = 0; i < feats.length; i++) {
      var f = feats[i];
      var props = f.properties || {};
      if (App.selectedRiverId && props.river_id !== App.selectedRiverId) continue;
      var coords = (f.geometry && f.geometry.coordinates) || [];
      for (var k = 0; k < coords.length; k++) {
        var p = lonLatToScreen(coords[k][0], coords[k][1]);
        var d = Math.hypot(x - p.x, y - p.y);
        if (d < bestD) { bestD = d; best = { riverId: props.river_id, index: k }; }
      }
    }
    return best;
  }
  function findRiver(id) {
    var feats = (App.rivers && App.rivers.features) || [];
    for (var i = 0; i < feats.length; i++) {
      if ((feats[i].properties || {}).river_id === id) return feats[i];
    }
    return null;
  }
  function addDrawPoint(x, y) {
    if (!App.drag || App.drag.type !== 'draw') return;
    var ll = screenToLonLat(x, y);
    var lon = Math.max(-180, Math.min(180, negLon(ll.lon)));
    var lat = clampLat(ll.lat);
    var pts = App.drag.points;
    if (pts.length) {
      var last = pts[pts.length - 1];
      var ls = lonLatToScreen(last[0], last[1]);
      if (Math.hypot(x - ls.x, y - ls.y) < 2.4) return;
    }
    pts.push([lon, lat]);
  }
  function addEraserPoint(x, y) {
    if (!App.drag || App.drag.type !== 'erase') return;
    var ll = screenToLonLat(x, y);
    var lon = Math.max(-180, Math.min(180, negLon(ll.lon)));
    var lat = clampLat(ll.lat);
    var pts = App.drag.points;
    if (pts.length) {
      var last = pts[pts.length - 1];
      var ls = lonLatToScreen(last[0], last[1]);
      if (Math.hypot(x - ls.x, y - ls.y) < 4) return;
    }
    pts.push([lon, lat]);
  }
  function updateNodeDrag(x, y) {
    var d = App.drag;
    if (!d || d.type !== 'node') return;
    var feat = findRiver(d.riverId);
    if (!feat) return;
    var ll = screenToLonLat(x, y);
    var nlon = Math.max(-180, Math.min(180, negLon(ll.lon)));
    var nlat = clampLat(ll.lat);
    var old = d.startCoords[d.index];
    var dlon = nlon - old[0], dlat = nlat - old[1];
    var coords = [];
    for (var i = 0; i < d.startCoords.length; i++) coords.push([d.startCoords[i][0], d.startCoords[i][1]]);
    function clampPt(p) { return [Math.max(-180, Math.min(180, p[0])), Math.max(-90, Math.min(90, p[1]))]; }
    coords[d.index] = clampPt([nlon, nlat]);
    var offs = [[1, 0.55], [-1, 0.55], [2, 0.25], [-2, 0.25]];
    for (var k = 0; k < offs.length; k++) {
      var j = d.index + offs[k][0];
      if (j >= 0 && j < coords.length) {
        var w = offs[k][1] * ((j === 0 || j === coords.length - 1) ? 0.5 : 1.0);
        coords[j] = clampPt([d.startCoords[j][0] + dlon * w, d.startCoords[j][1] + dlat * w]);
      }
    }
    feat.geometry.coordinates = coords;
    d.finalLon = nlon; d.finalLat = nlat;
    requestRender();
  }
  async function finishRiverDrag() {
    var d = App.drag;
    App.drag = null;
    stopInteractionLoop();
    if (App.sm && App.sm.getTransient() === 'river_draft') App.sm.clearTransient('river_draft');
    updateCursor();
    updateUndoUI();
    if (!d) return { committed: false };
    var committed = false;
    if (d.type === 'draw') {
      var pts = d.points || [];
      if (pts.length < 2) { requestRender(); return { committed: false }; }
      var beforeDraw = d.beforeRivers || cloneRiversState();
      var selBeforeDraw = d.selectedBefore !== undefined ? d.selectedBefore : App.selectedRiverId;
      try {
        if (d.redrawOf) {
          App.debug.riverRedrawCalls++;
          await post('/api/rivers/redraw', {
            project: App.state.name, river_id: d.redrawOf, points: pts,
            width_scale: App.widthScale
          });
          App.selectedRiverId = d.redrawOf;
          await reloadRivers();
          markDirty();
          requestRender();
          recordRiverHistory(beforeDraw, selBeforeDraw);
          committed = true;
          showToast('已重画并替换几何（保留 ID / 名称 / 级别，宽度倍率 ' + App.widthScale.toFixed(2) + '×）');
        } else {
          App.debug.riverAddCalls++;
          var res = await post('/api/rivers/add', {
            project: App.state.name, points: pts, tier: App.tier,
            width_scale: App.widthScale
          });
          App.selectedRiverId = res.feature.properties.river_id;
          await reloadRivers();
          markDirty();
          requestRender();
          recordRiverHistory(beforeDraw, selBeforeDraw);
          committed = true;
          showToast('已新增 ' + TIER_NAMES[App.tier] + '（' + res.feature.geometry.coordinates.length + ' 节点，已抽稀+平滑）');
        }
      } catch (e) { showToast('河道保存失败：' + e.message, true); requestRender(); }
    } else if (d.type === 'erase') {
      var epts = d.points || [];
      if (!epts.length) { requestRender(); return { committed: false }; }
      var beforeErase = d.beforeRivers || cloneRiversState();
      var selBeforeErase = d.selectedBefore !== undefined ? d.selectedBefore : App.selectedRiverId;
      var radiusDeg = App.eraserRadius / App.view.scale * 360;
      try {
        App.debug.riverEraseCalls++;
        var res3 = await post('/api/rivers/erase', {
          project: App.state.name, points: epts, radius_deg: radiusDeg
        });
        if (App.selectedRiverId && !findRiver(App.selectedRiverId)) App.selectedRiverId = null;
        await reloadRivers();
        markDirty();
        requestRender();
        if (res3.removed_or_trimmed > 0) { recordRiverHistory(beforeErase, selBeforeErase); committed = true; }
        showToast('橡皮扫除完成：调整 ' + res3.removed_or_trimmed + ' 条河道');
      } catch (e) { showToast('橡皮扫除失败：' + e.message, true); }
    } else if (d.type === 'node') {
      var beforeNode = d.startRivers || cloneRiversState();
      var selBeforeNode = d.riverId;
      if (d.finalLon !== undefined) {
        try {
          App.debug.riverMoveNodeCalls++;
          await post('/api/rivers/move_node', {
            project: App.state.name, river_id: d.riverId, index: d.index,
            lon: d.finalLon, lat: d.finalLat, proportional: true
          });
          await reloadRivers();
          markDirty();
          requestRender();
          recordRiverHistory(beforeNode, selBeforeNode);
          committed = true;
          showToast('节点已移动（邻近节点按比例软跟随）');
        } catch (e) { showToast('节点移动失败：' + e.message, true); await reloadRivers(); }
      } else {
        await reloadRivers();
      }
    }
    updateUndoUI();
    return { committed: committed };
  }

  /* ---------------- canvas events ---------------- */
  function onMouseDown(e) {
    if (e.button !== 0 || !App.state) return;
    var p = mousePos(e);
    App.pointer.x = p.x; App.pointer.y = p.y; App.pointer.inside = true;
    App.panMoved = false;
    hideHover();
    // 弧形地名标注绘制中：地图点击只取点，不启动平移拖拽
    if (App.labels.drawing && App.labels.drawing.active) { App.panMoved = false; return; }
    var spaceActive = !!App.spacePan || (App.sm && App.sm.getTransient() === 'space_pan');
    if (spaceActive || App.mode === 'pan' || App.mode === 'human' || App.mode === 'override') {
      App.drag = {
        type: 'pan', startX: p.x, startY: p.y,
        startOffX: App.view.offX, startOffY: App.view.offY,
        moved: false, space: spaceActive
      };
      if (!spaceActive && App.sm) App.sm.setTransient('dragging');
      startInteractionLoop();
      updateCursor();
      updateUndoUI();
      return;
    }
    if (App.mode === 'soil') {
      if (!insideWorld(p.x, p.y)) return;
      if (blockWriteDuringRecompute('地质与土壤笔刷')) return;
      var sll = screenToLonLat(p.x, p.y);
      App.drag = { type: 'soil_brush' };
      if (App.sm) App.sm.setTransient('dragging');
      startInteractionLoop();
      soilDab(Math.max(-180, Math.min(180, negLon(sll.lon))), clampLat(sll.lat));
      updateUndoUI();
      return;
    }
    if (App.mode === 'sculpt') {
      if (!insideWorld(p.x, p.y)) return;
      if (blockWriteDuringRecompute('地形雕刻')) return;
      App.drag = { type: 'brush' };
      if (App.sm) App.sm.setTransient('dragging');
      App.terrainLastDab = { x: p.x, y: p.y };
      startInteractionLoop();
      terrainDab(p.x, p.y);
      updateUndoUI();
      requestRender();
      return;
    }
    if (App.mode === 'river') {
      if (!insideWorld(p.x, p.y)) return;
      if (App.riverAction === 'free') {
        App.drag = { type: 'draw', points: [], beforeRivers: cloneRiversState(), selectedBefore: App.selectedRiverId };
        if (App.sm) App.sm.setTransient('river_draft');
        startInteractionLoop();
        addDrawPoint(p.x, p.y);
        updateUndoUI();
        requestRender();
      } else if (App.riverAction === 'redraw') {
        var hit = hitTestRiver(p.x, p.y);
        if (!hit) {
          App.debug.lastBlankRiverClickAt = Date.now();
          showToast('重画模式：请点中一条旧河后直接拖拽画新线', true);
          return;
        }
        var prevSel = App.selectedRiverId;
        App.selectedRiverId = (hit.properties || {}).river_id;
        renderRiverList();
        App.drag = { type: 'draw', points: [], redrawOf: App.selectedRiverId, beforeRivers: cloneRiversState(), selectedBefore: prevSel };
        if (App.sm) App.sm.setTransient('river_draft');
        startInteractionLoop();
        addDrawPoint(p.x, p.y);
        updateUndoUI();
        requestRender();
      } else if (App.riverAction === 'eraser') {
        App.drag = { type: 'erase', points: [], beforeRivers: cloneRiversState(), selectedBefore: App.selectedRiverId };
        if (App.sm) App.sm.setTransient('river_draft');
        startInteractionLoop();
        addEraserPoint(p.x, p.y);
        updateUndoUI();
        requestRender();
      } else if (App.riverAction === 'nodes') {
        if (!App.showNodes) {
          showToast('微调节点默认隐藏：请先勾选 [显示节点]', true);
          return;
        }
        var nh = hitTestNode(p.x, p.y);
        if (nh) {
          var f = findRiver(nh.riverId);
          if (f) {
            var prevSel2 = App.selectedRiverId;
            App.selectedRiverId = nh.riverId;
            renderRiverList();
            App.drag = {
              type: 'node', riverId: nh.riverId, index: nh.index,
              startCoords: cloneCoords(f),
              startRivers: cloneRiversState(),
              selectedBefore: prevSel2
            };
            if (App.sm) App.sm.setTransient('river_draft');
            startInteractionLoop();
            updateCursor();
            updateUndoUI();
            requestRender();
          }
        } else {
          var hit2 = hitTestRiver(p.x, p.y);
          if (hit2) {
            App.selectedRiverId = (hit2.properties || {}).river_id;
            renderRiverList();
            requestRender();
          }
        }
      }
    }
  }
  function onMouseMove(e) {
    if (labelsDragMove(e)) return;
    var p = mousePos(e);
    App.pointer.x = p.x; App.pointer.y = p.y; App.pointer.inside = true;
    // 浏览模式下悬停已绑定词条的地名 -> 手型光标
    var hp = wikiHoverPlace(p.x, p.y);
    if (!!hp !== !!App.wikiHoverPlace) {
      App.wikiHoverPlace = !!hp;
      updateCursor();
    }
    var d = App.drag;
    if (d) {
      if (!App.interactLoopActive) startInteractionLoop();
      if (d.type === 'pan') {
        var dx = p.x - d.startX, dy = p.y - d.startY;
        if (Math.abs(dx) + Math.abs(dy) > 2) d.moved = true;
        App.view.offX = d.startOffX + dx;
        App.view.offY = d.startOffY + dy;
        requestRender();
        return;
      }
      if (d.type === 'brush') {
        var last = App.terrainLastDab;
        var minDist = Math.max(3, (App.brushRadius * App.view.scale / (App.state ? App.state.width : 1024)) * 0.45);
        if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= minDist) {
          App.terrainLastDab = { x: p.x, y: p.y };
          terrainDab(p.x, p.y);
        }
        requestRender();
        return;
      }
      if (d.type === 'soil_brush') {
        var slast = App.soilLastDab;
        var sll2 = screenToLonLat(p.x, p.y);
        var slon = Math.max(-180, Math.min(180, negLon(sll2.lon)));
        var slat = clampLat(sll2.lat);
        var sMin = Math.max(0.05, App.soilBrush.radius * 0.35);
        if (!slast || Math.hypot(slon - slast.lon, (slat - slast.lat) * Math.cos(slat * Math.PI / 180)) >= sMin) {
          App.soilLastDab = { lon: slon, lat: slat };
          soilDab(slon, slat);
        }
        return;
      }
      if (d.type === 'draw') {
        addDrawPoint(p.x, p.y);
        updateUndoUI();
        requestRender();
        return;
      }
      if (d.type === 'erase') {
        addEraserPoint(p.x, p.y);
        updateUndoUI();
        requestRender();
        return;
      }
      if (d.type === 'node') {
        updateNodeDrag(p.x, p.y);
        return;
      }
    }
    if (App.mode === 'sculpt') requestRender();
    scheduleHover(p.x, p.y);
  }
  function onMouseUp(e) {
    if (labelsDragEnd()) return;
    var d = App.drag;
    if (!d) return;
    stopInteractionLoop();
    if (d.type === 'pan') {
      App.drag = null;
      App.panMoved = !!d.moved;
      if (App.sm && App.sm.getTransient() === 'dragging') App.sm.clearTransient('dragging');
      updateCursor();
      if (d.space || App.spacePan || (App.sm && App.sm.getTransient() === 'space_pan')) {
        // space_pan swallows the click that follows mouseup so no accidental probe fires
        App.suppressMapClick = true;
        setTimeout(function () { App.suppressMapClick = false; }, 400);
      } else if (!d.moved) {
        var p = mousePos(e);
        scheduleHover(p.x, p.y);
      }
      updateUndoUI();
      return;
    }
    if (d.type === 'brush') {
      App.drag = null;
      if (App.sm && App.sm.getTransient() === 'dragging') App.sm.clearTransient('dragging');
      requestRender();
      return;
    }
    if (d.type === 'soil_brush') {
      App.drag = null;
      if (App.sm && App.sm.getTransient() === 'dragging') App.sm.clearTransient('dragging');
      updateCursor();
      updateUndoUI();
      return;
    }
    if (d.type === 'draw' || d.type === 'erase' || d.type === 'node') {
      finishRiverDrag();
      return;
    }
    App.drag = null;
    updateCursor();
  }
  function onMouseLeave() {
    App.pointer.inside = false;
    clearTimeout(App.hoverTimer);
    hideHover();
    requestRender();
  }
  function onWheel(e) {
    if (!App.state) return;
    e.preventDefault();
    var p = mousePos(e);
    var factor = Math.exp(-e.deltaY * 0.0012);
    var oldScale = App.view.scale;
    var fit = getFitScale();
    var newScale = Math.max(fit * 0.8, Math.min(fit * 40, oldScale * factor));
    var u = (p.x - App.view.offX) / oldScale;
    var worldH = oldScale * worldAspect();
    var v = (p.y - App.view.offY) / worldH;
    App.view.scale = newScale;
    App.view.offX = p.x - u * newScale;
    App.view.offY = p.y - v * newScale * worldAspect();
    App.lastGestureAt = performance.now();
    startInteractionLoop();
    requestRender();
  }

  /* ---------------- overrides / params / jobs ---------------- */
  async function addOverride() {
    if (!App.state) return;
    if (blockWriteDuringRecompute('气候覆写')) return;
    var lon = parseFloat($('ovLon').value), lat = parseFloat($('ovLat').value);
    if (!isFinite(lon) || !isFinite(lat)) { showToast('请输入有效经纬度', true); return; }
    var body = {
      project: App.state.name,
      override: {
        lon: lon, lat: lat,
        radius_deg: parseFloat($('ovRadius').value) || 6,
        temp_delta_c: parseFloat($('ovTemp').value) || 0,
        precip_scale: parseFloat($('ovPscale').value) || 1,
        soil_delta: parseFloat($('ovSoil').value) || 0,
        climate_code: $('ovClass').value || null,
        label: $('ovLabel').value || '手动气候覆写',
        note: $('ovLabel').value || ''
      }
    };
    try {
      var res = await post('/api/climate_overrides', body);
      App.tileImgs.clear();
      applyState(res.state, { fit: false });
      if (App.state.has_climate) fetchStreamlines();
      markDirty();
      requestRender();
      showToast('覆写已写入 climate_overrides.json，并已叠加到气候呈现');
    } catch (e) { showToast('覆写失败：' + e.message, true); }
  }
  async function deleteOverride(id) {
    if (!App.state) return;
    if (blockWriteDuringRecompute('气候覆写')) return;
    try {
      var res = await post('/api/climate_overrides/delete', { project: App.state.name, id: id });
      App.tileImgs.clear();
      applyState(res.state, { fit: false });
      markDirty();
      requestRender();
      showToast('已删除覆写');
    } catch (e) { showToast('删除覆写失败：' + e.message, true); }
  }
  async function saveParams() {
    if (!App.state) return;
    var pp = {};
    var sea = null;
    var els = document.querySelectorAll('#planetParams [data-pp]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var key = el.getAttribute('data-pp');
      if (el.type === 'checkbox') pp[key] = el.checked;
      else if (key === 'sea_level_m') sea = parseFloat(el.value);
      else pp[key] = parseFloat(el.value);
    }
    var payload = { project: App.state.name, planet_params: pp };
    if (sea !== null && isFinite(sea)) payload.sea_level_m = sea;
    try {
      var res = await post('/api/project/params', payload);
      applyState(res.state, { fit: false });
      markSaved(res.state && res.state.saved_at_ms);
      showToast('行星参数已写入 project.json（下次重算生效）');
    } catch (e) { showToast('保存行星参数失败：' + e.message, true); }
  }
  function showProgress(show, pct, stage, log) {
    var ov = $('progressOverlay');
    var cancelBtn = $('btnCancelRecompute');
    if (!show) {
      ov.classList.add('hidden');
      if (cancelBtn) cancelBtn.disabled = true;
      return;
    }
    ov.classList.remove('hidden');
    if (stage !== undefined) $('progressStage').textContent = stage;
    if (pct !== undefined) $('progressBar').style.transform = 'scaleX(' + (Math.max(0, Math.min(100, pct)) / 100) + ')';
    if (log !== undefined) $('progressLog').textContent = log || '';
    if (cancelBtn) cancelBtn.disabled = false;
  }
  async function cancelRecompute() {
    if (!App.jobId) { showToast('没有进行中的重算任务', true); return; }
    var btn = $('btnCancelRecompute');
    if (btn) { btn.disabled = true; btn.textContent = '取消中…'; }
    try {
      await post('/api/climate/job/cancel', { id: App.jobId, project: App.state ? App.state.name : '' });
      showToast('已请求取消重算');
    } catch (e) {
      showToast('取消失败：' + e.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '取消'; }
    }
  }
  function setRecomputeBusy(on) {
    App.recomputeBusy = !!on;
    document.body.classList.toggle('recompute-busy', App.recomputeBusy);
  }
  function blockWriteDuringRecompute(what) {
    if (!App.recomputeBusy) return false;
    var now = Date.now();
    if (!App._recomputeBlockToastAt || now - App._recomputeBlockToastAt > 900) {
      App._recomputeBlockToastAt = now;
      App.debug.blockedByRecompute = (App.debug.blockedByRecompute || 0) + 1;
      showToast('气候重算进行中：暂禁用' + what + '写回（等待重算完成）', true);
    }
    return true;
  }
  async function recompute() {
    if (!App.state) return;
    if (App.jobPoll || App.recomputeBusy) { showToast('已有重算任务正在进行…'); return; }
    setRecomputeBusy(true);
    try {
      var res = await post('/api/climate/recompute', { project: App.state.name });
      App.jobId = res.job_id;
      showProgress(true, 2, '启动 uuz 物理引擎调度…', '');
      App.jobPoll = setInterval(function () { pollJob(res.job_id); }, 220);
      pollJob(res.job_id);
    } catch (e) { setRecomputeBusy(false); showToast('启动重算失败：' + e.message, true); }
  }
  async function pollJob(jobId) {
    try {
      var j = await api('/api/climate/job?id=' + enc(jobId));
      var lastLog = (j.logs && j.logs.length) ? j.logs[j.logs.length - 1].msg : '';
      showProgress(true, j.percent, j.stage, lastLog);
      if (j.status === 'done') {
        clearInterval(App.jobPoll); App.jobPoll = null;
        App.jobId = null;
        setRecomputeBusy(false);
        await refreshState(true);
        markDirty();
        App.layer = 'climate';
        App.legendCollapsed = false;
        syncLayerButtons();
        App.showOcean = true;
        syncOceanCheckboxes();
        await fetchStreamlines();
        App.tileImgs.clear();
        requestRender();
        showProgress(false);
        var r = j.result || {};
        showToast('重算完成：MAT ' + fmt(r.MAT_land_mean_c, 1) + '°C · MAP ' + fmt(r.MAP_land_mean_mm, 0) +
          ' mm · 复盖 ' + (r.override_applied || 0) + ' 条 · 流线 ' + (r.streamline_count || 0) + ' 条');
      } else if (j.status === 'error') {
        clearInterval(App.jobPoll); App.jobPoll = null;
        App.jobId = null;
        setRecomputeBusy(false);
        showProgress(false);
        showToast('重算失败：' + (j.error || '未知错误'), true);
      } else if (j.status === 'cancelled') {
        clearInterval(App.jobPoll); App.jobPoll = null;
        App.jobId = null;
        setRecomputeBusy(false);
        showProgress(false);
        showToast('重算已取消（引擎进程已终止）');
      } else if (j.status === 'cancelling') {
        showProgress(true, j.percent, '正在取消…（终止引擎进程）', lastLog);
      }
    } catch (e) {
      clearInterval(App.jobPoll); App.jobPoll = null;
      setRecomputeBusy(false);
      showProgress(false);
      showToast('任务查询失败：' + e.message, true);
    }
  }
  async function regenerateGallery(kind) {
    if (!App.state || App.galleryBusy) return;
    App.galleryBusy = true;
    var btn = kind === 'all' ? $('btnRegenAll') : null;
    if (btn) { btn.disabled = true; btn.textContent = '生成中…'; }
    showToast('正在按最新地形与河网重生成图册/海报…');
    try {
      var res = await post('/api/gallery/regenerate', { project: App.state.name, kind: kind });
      await refreshState(true);
      App.galleryBusy = false;
      renderGallery();
      if (res.errors && res.errors.length) {
        showToast('部分图件未生成：' + res.errors.map(function (e) { return e.kind + ': ' + e.error; }).join('；'), true);
      } else {
        showToast('图册与海报已按最新地形河网重生成');
      }
    } catch (e) {
      App.galleryBusy = false;
      showToast('图册重生成失败：' + e.message, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '⟳ 全部重生成'; }
      if (App.state) renderGallery();
    }
  }

  /* ---------------- modals ---------------- */
  function openModal(id) {
    var el = $(id);
    if (!el) return;
    closeProjectMenu();
    if (App.settingsOpen) closeSettings();
    el.classList.add('open');
    if (App.sm) App.sm.setTransient('modal');
  }
  function closeModal(id) {
    var el = $(id);
    if (el) el.classList.remove('open');
    if (App.sm && !document.querySelector('.modal-overlay.open')) {
      if (App.sm.getTransient() === 'modal') App.sm.clearTransient('modal');
    }
  }
  function closeTopModal() {
    var el = document.querySelector('.modal-overlay.open');
    if (!el) return null;
    closeModal(el.id);
    return el.id;
  }

  async function createProject() {
    var name = $('newName').value.trim() || 'new_world';
    var width = parseInt($('newW').value, 10), height = parseInt($('newH').value, 10);
    if (!(width >= 16 && height >= 16)) { showToast('网格宽高至少 16×16', true); return; }
    var body = {
      name: name, width: width, height: height,
      mode: App.newMode,
      seed: parseInt($('newSeed').value, 10) || 1,
      sea_level_m: parseFloat($('newSea').value) || 0,
      auto_rivers: $('newAutoRivers').checked
    };
    var ew = parseInt($('newEW').value, 10), eh = parseInt($('newEH').value, 10);
    if (ew > 0) body.engine_width = ew;
    if (eh > 0) body.engine_height = eh;
    if (!confirmDiscard('创建并切换工程')) return;
    try {
      var res = await post('/api/projects', body);
      closeModal('modalNew');
      await loadProjects(res.project);
      showToast('已创建工程 ' + res.project + '（' + res.state.width + '×' + res.state.height + '）');
    } catch (e) { showToast('新建失败：' + e.message, true); }
  }
  async function submitImportDem() {
    var file = $('demFile').files && $('demFile').files[0];
    if (!file) { showToast('请选择 DEM 文件', true); return; }
    if (!confirmDiscard('导入外部 DEM 并切换工程')) return;
    try {
      showToast('正在读取并导入 DEM…');
      var b64 = await readFileAsBase64(file);
      var body = {
        filename: file.name,
        data_base64: b64,
        sea_level_m: parseFloat($('demSea').value) || 0,
        min_m: parseFloat($('demMin').value),
        max_m: parseFloat($('demMax').value)
      };
      var nm = $('demName').value.trim();
      if (nm) body.name = nm;
      var w = parseInt($('demW').value, 10), h = parseInt($('demH').value, 10);
      if (w > 0) body.width = w;
      if (h > 0) body.height = h;
      if ($('demMeters').checked) body.assume_meters = true;
      var res = await post('/api/import/dem', body);
      closeModal('modalImportDem');
      await loadProjects(res.project);
      showToast('已导入外部 DEM 并创建工程 ' + res.project + '（' + res.width + '×' + res.height + '）');
    } catch (e) { showToast('导入 DEM 失败：' + e.message, true); }
  }
  async function submitImportAzgaar() {
    var file = $('azFile').files && $('azFile').files[0];
    if (!file) { showToast('请选择 JSON / GeoJSON 文件', true); return; }
    if (!confirmDiscard('导入 Azgaar/GeoJSON')) return;
    try {
      showToast('正在解析 Azgaar / GeoJSON…');
      var raw = await readFileAsBase64(file);
      var body = { data_base64: raw };
      if ($('azIntoCurrent').checked && App.state) body.project = App.state.name;
      else {
        var nm = $('azName').value.trim();
        if (nm) body.name = nm;
        var w = parseInt($('azW').value, 10);
        if (w > 0) body.width = w;
      }
      var res = await post('/api/import/azgaar', body);
      closeModal('modalImportAzgaar');
      if (body.project) {
        await refreshState(true);
        await reloadRivers();
        showToast('GeoJSON 河流/湖泊已导入当前工程');
      } else {
        await loadProjects(res.project);
        showToast('已导入 Azgaar/GeoJSON 并创建工程 ' + res.project);
      }
    } catch (e) { showToast('导入 Azgaar/GeoJSON 失败：' + e.message, true); }
  }

  /* ---------------- keyboard / space pan ---------------- */
  function beginSpacePan() {
    if (App.spacePan) return true;
    if (App.sm) {
      var tr = App.sm.getTransient();
      if (tr !== null && tr !== 'space_pan') return false;
      App.sm.setTransient('space_pan');
    }
    App.spacePan = true;
    document.body.classList.add('space-pan');
    updateCursor();
    return true;
  }
  function endSpacePan(silent) {
    if (App.sm && App.sm.getTransient() === 'space_pan') App.sm.clearTransient('space_pan');
    document.body.classList.remove('space-pan');
    if (!App.spacePan) return;
    App.spacePan = false;
    if (!silent) {
      App.suppressMapClick = true;
      setTimeout(function () { App.suppressMapClick = false; }, 400);
    }
    updateCursor();
  }
  function panBy(dx, dy) {
    if (!App.state) return;
    App.view.offX += dx;
    App.view.offY += dy;
    App.view.fitted = false;
    App.lastGestureAt = performance.now();
    startInteractionLoop();
    requestRender();
  }
  function zoomByCenter(factor) {
    if (!App.state) return;
    var fit = getFitScale();
    var ns = Math.max(fit * 0.8, Math.min(fit * 40, App.view.scale * factor));
    if (Math.abs(ns - App.view.scale) < 1e-9) return;
    var cx = App.canvasSize.w / 2, cy = App.canvasSize.h / 2;
    var aspect = worldAspect();
    var u = (cx - App.view.offX) / App.view.scale;
    var v = (cy - App.view.offY) / (App.view.scale * aspect);
    App.view.scale = ns;
    App.view.offX = cx - u * ns;
    App.view.offY = cy - v * ns * aspect;
    App.view.fitted = false;
    App.lastGestureAt = performance.now();
    startInteractionLoop();
    requestRender();
  }
  function openShortcuts() { openModal('modalShortcuts'); }
  function handleEscapeKey() {
    // Wiki 优先级链：Wiki确认框 > Wiki编辑器 > 目录抽屉 > 资料库 > 百科浮卡 > 其余模式
    if (wikiHas('hasConfirm')) { Wiki.handleEsc(); return; }
    if (wikiHas('hasEditor')) { Wiki.handleEsc(); return; }
    // fixed recovery priority: modal > river draft > current floating card / settings > browse mode
    var modalEl = document.querySelector('.modal-overlay.open');
    if (modalEl) { closeModal(modalEl.id); return; }
    if (App.sm && App.sm.getTransient() === 'modal') App.sm.clearTransient('modal');
    if (App.sm && App.sm.getTransient() === 'river_draft') { cancelRiverDraft(); return; }
    if (App.sm && App.sm.getTransient() === 'dragging') { cancelActiveDragSilently(); return; }
    if (App.settingsOpen) { closeSettings(); return; }
    if ($('projectMenu') && $('projectMenu').classList.contains('open')) { closeProjectMenu(); return; }
    if (wikiHas('hasWiki')) { Wiki.handleEsc(); return; }
    if (wikiHas('hasCard')) { Wiki.handleEsc(); return; }
    if ($('layerPill') && $('layerPill').classList.contains('overflow-open')) {
      $('layerPill').classList.remove('overflow-open');
      if ($('btnPillOverflow')) $('btnPillOverflow').setAttribute('aria-expanded', 'false');
      return;
    }
    if (App.sm) {
      var r = App.sm.escape();
      if (r && r.handled === 'space_pan') { endSpacePan(true); return; }
      if (r && r.handled === 'panel') return;
      if (r && r.handled === 'mode') return;
    }
  }
  function handleKeyDown(e) {
    var tgt = e.target;
    var tag = String((tgt && tgt.tagName) || '').toLowerCase();
    var isField = tag === 'input' || tag === 'textarea' || tag === 'select' || !!(tgt && tgt.isContentEditable);
    var key = e.key;
    var lower = String(key || '').toLowerCase();
    var modalOpen = !!document.querySelector('.modal-overlay.open');
    if (isField) {
      // Wiki 搜索框 / 长文输入：严格禁止 1–5 / Tab / Space / F 等全局快捷键；Esc 交回 Wiki 链
      if (wikiHas('isInputFocused')) {
        if (key === 'Escape') { e.preventDefault(); handleEscapeKey(); }
        return;
      }
      // strict: global shortcuts are fully disabled while typing; Esc may dismiss an open modal
      if (key === 'Escape' && modalOpen) { e.preventDefault(); closeTopModal(); }
      return;
    }
    if (key === 'Escape') { e.preventDefault(); handleEscapeKey(); return; }
    if (modalOpen) return;
    if (e.ctrlKey || e.metaKey) {
      if (lower === 's') { e.preventDefault(); saveProject(); return; }
      if (lower === 'z') {
        e.preventDefault();
        if (App.mode === 'soil') { undoSoilBrush(); return; }
        if (e.shiftKey) historyRedo(); else historyUndo(); return;
      }
      if (lower === 'y') { e.preventDefault(); historyRedo(); return; }
      return;
    }
    if (e.altKey) return;
    if (e.code === 'Space' || key === ' ' || key === 'Spacebar') {
      e.preventDefault();
      if (e.repeat) return;
      beginSpacePan();
      return;
    }
    if (key === 'Tab') { e.preventDefault(); toggleUI(); return; }
    if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
      e.preventDefault();
      if (App.drag) return;
      var step = e.shiftKey ? 180 : 60;
      if (key === 'ArrowLeft') panBy(step, 0);
      else if (key === 'ArrowRight') panBy(-step, 0);
      else if (key === 'ArrowUp') panBy(0, step);
      else panBy(0, -step);
      return;
    }
    if (key === '+' || key === '=') { e.preventDefault(); zoomByCenter(1.25); return; }
    if (key === '-' || key === '_') { e.preventDefault(); zoomByCenter(0.8); return; }
    if (lower === 'f') { e.preventDefault(); fitView(); return; }
    if (lower === 'l') { e.preventDefault(); toggleLightCard(); return; }
    if (key === '?' || (key === '/' && e.shiftKey)) { e.preventDefault(); openShortcuts(); return; }
    if (MODE_BY_KEY[key]) {
      if (App.drag || App.spacePan || (App.sm && (App.sm.getTransient() === 'dragging' || App.sm.getTransient() === 'river_draft' || App.sm.getTransient() === 'space_pan'))) {
        var now = Date.now();
        if (!App._numKeyTipAt || now - App._numKeyTipAt > 1200) {
          App._numKeyTipAt = now;
          showToast('拖拽 / 落笔中已禁用数字键切换工具', true);
        }
        return;
      }
      e.preventDefault();
      setMode(MODE_BY_KEY[key], { reveal: true });
      return;
    }
  }
  function handleKeyUp(e) {
    if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
      var tgt = e.target;
      var tag = String((tgt && tgt.tagName) || '').toLowerCase();
      var isField = tag === 'input' || tag === 'textarea' || tag === 'select' || !!(tgt && tgt.isContentEditable);
      if (isField) return;
      if (App.spacePan) { e.preventDefault(); endSpacePan(false); }
    }
  }

  /* ---------------- bind events ---------------- */
  function bindEvents() {
    var canvas = $('map');
    canvas.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', function (e) {
      if (App.drag) onMouseMove(e);
      else if (e.target === canvas) onMouseMove(e);
    });
    window.addEventListener('mouseup', onMouseUp);
    canvas.addEventListener('mouseleave', onMouseLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('blur', function () { stopInteractionLoop(); endSpacePan(true); });
    canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    canvas.addEventListener('click', function (e) {
      if (App.suppressMapClick) {
        App.suppressMapClick = false;
        App.debug.spacePanClicksSwallowed = (App.debug.spacePanClicksSwallowed || 0) + 1;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // 弧形地名标注绘制中：地图点击 = 取点
      if (App.labels.drawing && App.labels.drawing.active) {
        var lpt = mousePos(e);
        if (insideWorld(lpt.x, lpt.y)) labelsAddPoint(lpt.x, lpt.y);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!App.state) return;
      var cp = mousePos(e);
      var lhit = labelsHitAt(cp.x, cp.y);
      // 命中已绑定词条的地名：仅「✋ 浏览查看」模式弹出第一级百科浮卡（编辑模式严禁误弹）
      if (lhit && App.mode === 'pan') {
        var wplace = wikiPlaceForLabel(lhit);
        if (wplace) {
          if (App.panMoved) { App.panMoved = false; return; }
          wikiOpenCard(wplace, cp.x, cp.y);
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      // 命中已有标注 -> 就地弹出轻巧行内编辑卡（点 / 双击皆可）
      if (!(App.labels.drawing && App.labels.drawing.active)) {
        if (lhit) {
          if (App.panMoved) { App.panMoved = false; return; }
          openLabelEditor(lhit, cp.x, cp.y);
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      // 浮卡打开时点击空白地面 -> 关卡并切回「当前探查」
      if (wikiHas('hasCard')) {
        Wiki.closeCard();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (App.mode !== 'pan') return;
      if (App.panMoved) { App.panMoved = false; return; }
      if (!insideWorld(cp.x, cp.y)) return;
      var cll = screenToLonLat(cp.x, cp.y);
      pinAt(Math.max(-180, Math.min(180, negLon(cll.lon))), clampLat(cll.lat));
    }, true);
    canvas.addEventListener('dblclick', function (e) {
      if (App.labels.drawing && App.labels.drawing.active) return;
      if (!App.state) return;
      var p = mousePos(e);
      var lhit2 = labelsHitAt(p.x, p.y);
      if (lhit2) {
        openLabelEditor(lhit2, p.x, p.y);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      var ll = screenToLonLat(p.x, p.y);
      if ((App.mode === 'pan' || App.mode === 'human' || App.mode === 'override') && insideWorld(p.x, p.y)) {
        // zoom in around click
        var fit = getFitScale();
        var ns = Math.min(fit * 40, App.view.scale * 1.7);
        var aspect = worldAspect();
        var u = (p.x - App.view.offX) / App.view.scale;
        var v = (p.y - App.view.offY) / (App.view.scale * aspect);
        App.view.scale = ns;
        App.view.offX = p.x - u * ns;
        App.view.offY = p.y - v * ns * aspect;
        requestRender();
      }
    });

    document.querySelectorAll('.mode-btn').forEach(function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-mode'), { reveal: true }); });
    });
    if ($('showIconsPill')) $('showIconsPill').addEventListener('change', function () { setIconsEnabled(this.checked); });
    if ($('exportDecorCheck')) $('exportDecorCheck').addEventListener('change', function () {
      App.icons.exportDecor = !!this.checked;
      if (this.checked) iconsWarmDecor();
    });
    if ($('btnLightCard')) $('btnLightCard').addEventListener('click', toggleLightCard);
    if ($('btnShortcuts')) $('btnShortcuts').addEventListener('click', openShortcuts);
    if ($('toolCardBadge')) $('toolCardBadge').addEventListener('click', function () { if (App.sm) App.sm.restoreToolCard(); });
    if ($('btnCollapseLeft')) $('btnCollapseLeft').addEventListener('click', function () { if (App.sm) App.sm.setPanel('left', false); });
    if ($('btnCollapseRight')) $('btnCollapseRight').addEventListener('click', function () { if (App.sm) App.sm.setPanel('right', false); });
    if ($('btnPillOverflow')) {
      $('btnPillOverflow').addEventListener('click', function (e) {
        e.stopPropagation();
        var pill = $('layerPill');
        var open = !pill.classList.contains('overflow-open');
        pill.classList.toggle('overflow-open', open);
        this.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }
    if ($('btnHistoryUndo')) $('btnHistoryUndo').addEventListener('click', function () { historyUndo(); });
    if ($('btnHistoryRedo')) $('btnHistoryRedo').addEventListener('click', function () { historyRedo(); });
    document.querySelectorAll('#layerPill button[data-view]').forEach(function (b) {
      b.addEventListener('click', function () { selectView(b.getAttribute('data-view')); });
    });
    document.querySelectorAll('#hypsoPaletteButtons button[data-palette]').forEach(function (b) {
      b.addEventListener('click', function () { setHypsoPalette(this.getAttribute('data-palette')); });
    });
    // ---- soil & geology analysis layer (XUZHI-SOIL-001) ----
    var soilBtn = $('btnSoilLayer');
    if (soilBtn) {
      soilBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var menu = $('soilLayerMenu');
        var pill = $('soilLayerPill');
        if (!menu) return;
        var open = menu.classList.contains('hidden');
        menu.classList.toggle('hidden', !open);
        if (pill) pill.classList.toggle('soil-menu-open', open);
        var bar = $('layerPill');
        if (bar) bar.classList.toggle('soil-menu-open', open);
        soilBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }
    document.querySelectorAll('#soilLayerMenu button[data-soil-layer]').forEach(function (b) {
      b.addEventListener('click', function () { setSoilLayer(b.getAttribute('data-soil-layer') || ''); });
    });
    document.querySelectorAll('#soilParentButtons button[data-soil-parent]').forEach(function (b) {
      b.addEventListener('click', function () {
        App.soilBrush.kind = 'parent';
        App.soilBrush.value = b.getAttribute('data-soil-parent');
        syncSoilBrushButtons();
        setSoilStatus('当前笔刷：母质基岩 · ' + b.textContent.trim() + '（在地图上左键刷涂，半径 ' +
          fmt(App.soilBrush.radius, 1) + '°）', true);
      });
    });
    document.querySelectorAll('#soilAnthroButtons button[data-soil-anthro]').forEach(function (b) {
      b.addEventListener('click', function () {
        App.soilBrush.kind = 'anthro';
        App.soilBrush.value = b.getAttribute('data-soil-anthro');
        syncSoilBrushButtons();
        setSoilStatus('当前笔刷：人类改造 · ' + b.textContent.trim() + '（在地图上左键刷涂，半径 ' +
          fmt(App.soilBrush.radius, 1) + '°）', true);
      });
    });
    if ($('soilBrushRadius')) {
      $('soilBrushRadius').addEventListener('input', function () {
        App.soilBrush.radius = Number(this.value) || 3;
        if ($('soilBrushVal')) $('soilBrushVal').textContent = fmt(App.soilBrush.radius, 1) + '°';
      });
    }
    if ($('btnSoilApply')) $('btnSoilApply').addEventListener('click', applySoil);
    if ($('btnSoilUndo')) $('btnSoilUndo').addEventListener('click', undoSoilBrush);
    syncSoilBrushButtons();

    // ---- 卫星云雾层（独立画布 / 严守 Dirty-Flag）----
    if ($('showCloudsPill')) {
      $('showCloudsPill').addEventListener('change', function () { setCloudsEnabled(this.checked); });
    }
    if ($('cloudCoverage')) {
      $('cloudCoverage').addEventListener('input', function () {
        App.clouds.coverage = Number(this.value) / 100;
        if ($('cloudCoverageVal')) $('cloudCoverageVal').textContent = Math.round(this.value) + '%';
        cloudRefreshFrame();
      });
    }
    if ($('cloudOpacity')) {
      $('cloudOpacity').addEventListener('input', function () {
        App.clouds.opacity = Number(this.value) / 100;
        if ($('cloudOpacityVal')) $('cloudOpacityVal').textContent = Math.round(this.value) + '%';
        cloudRefreshFrame();
      });
    }
    if ($('cloudSpeed')) {
      $('cloudSpeed').addEventListener('input', function () {
        App.clouds.speed = Number(this.value) / 100;
        if ($('cloudSpeedVal')) $('cloudSpeedVal').textContent = (Number(this.value) / 100).toFixed(1) + '×';
        cloudRefreshFrame();
      });
    }
    if ($('cloudShadow')) {
      $('cloudShadow').addEventListener('input', function () {
        App.clouds.shadow = Number(this.value) / 100;
        if ($('cloudShadowVal')) $('cloudShadowVal').textContent = Math.round(this.value) + '%';
        cloudRefreshFrame();
      });
    }
    if ($('cloudTabMode')) {
      $('cloudTabMode').addEventListener('change', function () {
        App.clouds.tabMode = this.value === 'keep' ? 'keep' : 'hide';
        if (App.uiHidden) setUIHidden(true);
        else updateCloudStatus();
      });
    }
    if ($('btnCloudPause')) $('btnCloudPause').addEventListener('click', toggleCloudPause);
    if ($('btnCloudReseed')) {
      $('btnCloudReseed').addEventListener('click', function () {
        var layer = cloudLayer();
        if (!layer) return;
        layer.reseed();
        cloudRefreshFrame();
        showToast('已重新生成云系（确定性种子随机）');
      });
    }
    if ($('btnCloudExport')) $('btnCloudExport').addEventListener('click', downloadCurrentViewPng);
    // ---- 弧形地名标注 (XUZHI-LABELS-001) ----
    if ($('showLabelsPill')) $('showLabelsPill').addEventListener('change', function () { setLabelsEnabled(this.checked, false); });
    if ($('btnLabelsPanel')) $('btnLabelsPanel').addEventListener('click', function (e) {
      e.stopPropagation();
      toggleLabelsPanel();
    });
    if ($('labelsSubtext')) $('labelsSubtext').addEventListener('change', function () {
      App.labels.options.showSubtext = this.checked;
      labelsApplyOptions();
      requestRender();
    });
    if ($('labelsCollision')) $('labelsCollision').addEventListener('change', function () {
      App.labels.options.collision = this.checked;
      labelsApplyOptions();
      requestRender();
    });
    if ($('labelsScale')) $('labelsScale').addEventListener('input', function () {
      App.labels.options.scale = Number(this.value) || 1;
      var v = $('labelsScaleVal');
      if (v) v.textContent = App.labels.options.scale.toFixed(2) + '\u00d7';
      labelsApplyOptions();
      requestRender();
    });
    if ($('labelPreset')) $('labelPreset').addEventListener('change', function () {
      if (App.labels.drawing && !App.labels.drawing.active) App.labels.drawing.preset = this.value;
    });
    if ($('btnLabelsAdd')) $('btnLabelsAdd').addEventListener('click', labelsOpenAdd);
    if ($('btnLabelsDrawStart')) $('btnLabelsDrawStart').addEventListener('click', labelsStartDraw);
    if ($('btnLabelsDrawEnd')) $('btnLabelsDrawEnd').addEventListener('click', labelsStopDraw);
    if ($('btnLabelsSave')) $('btnLabelsSave').addEventListener('click', labelsSave);
    if ($('btnLabelsCancel')) $('btnLabelsCancel').addEventListener('click', labelsCancel);
    if ($('labelsList')) $('labelsList').addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.getAttribute) return;
      var del = t.getAttribute('data-label-del');
      if (del) { labelsDelete(del); return; }
      var ed = t.getAttribute('data-label-edit');
      if (ed) labelsEdit(ed);
    });
    updateCloudStatus();

    if ($('webglRealtimeToggle')) {
      $('webglRealtimeToggle').addEventListener('change', function () { setRealtimeLighting(this.checked); });
    }
    if ($('showGraticulePill')) {
      $('showGraticulePill').addEventListener('change', function () {
        App.showGraticule = this.checked;
        saveViewPrefsDebounced();
        requestRender();
      });
    }
    if ($('showOceanPill')) $('showOceanPill').addEventListener('change', function () {
      if (this.checked && !(App.state && App.state.has_climate)) {
        this.checked = false; showToast('请先重算气候与洋流，再显示 RK2 流线', true); return;
      }
      App.showOcean = this.checked;
      syncOceanCheckboxes();
      if (App.showOcean && App.state && App.state.has_climate) fetchStreamlines();
      saveViewPrefsDebounced();
      requestRender();
    });
    $('showRivers').addEventListener('change', function () { App.showRivers = this.checked; saveViewPrefsDebounced(); requestRender(); });
    if ($('showHuman')) {
      $('showHuman').addEventListener('change', function () { setHumanOverlay(this.checked); });
    }
    if ($('showHumanPill')) {
      $('showHumanPill').addEventListener('change', function () { setHumanOverlay(this.checked); });
    }
    if ($('btnHumanGenerate')) {
      $('btnHumanGenerate').addEventListener('click', function () { generateHuman(); });
    }

    $('zoomIn').addEventListener('click', function () {
      if (!App.state) return;
      var fit = getFitScale();
      var ns = Math.min(fit * 40, App.view.scale * 1.3);
      var cx = App.canvasSize.w / 2, cy = App.canvasSize.h / 2;
      var u = (cx - App.view.offX) / App.view.scale;
      var v = (cy - App.view.offY) / (App.view.scale * worldAspect());
      App.view.scale = ns;
      App.view.offX = cx - u * ns;
      App.view.offY = cy - v * ns * worldAspect();
      requestRender();
    });
    $('zoomOut').addEventListener('click', function () {
      if (!App.state) return;
      var fit = getFitScale();
      var ns = Math.max(fit * 0.8, App.view.scale / 1.3);
      var cx = App.canvasSize.w / 2, cy = App.canvasSize.h / 2;
      var u = (cx - App.view.offX) / App.view.scale;
      var v = (cy - App.view.offY) / (App.view.scale * worldAspect());
      App.view.scale = ns;
      App.view.offX = cx - u * ns;
      App.view.offY = cy - v * ns * worldAspect();
      requestRender();
    });
    $('zoomFit').addEventListener('click', fitView);

    // WebGL2 realtime lighting sliders
    var wgSliders = [
      ['sunAzimuth', 'sunAzimuth', 0, 360],
      ['sunElev', 'sunElev', 8, 75],
      ['reliefScale', 'relief', 0.5, 4.0],
      ['tileDensity', 'tileDensity', 0.5, 4.0],
      ['shadowStrength', 'shadowStrength', 0.0, 1.5],
      ['macroContrast', 'macroContrast', 0.4, 2.0]
    ];
    wgSliders.forEach(function (spec) {
      var el = $(spec[0]);
      if (!el) return;
      var handler = function () {
        var v = parseFloat(this.value);
        if (!isFinite(v)) return;
        v = Math.max(spec[2], Math.min(spec[3], v));
        App.webglParams[spec[1]] = v;
        syncWebglControls();
        if (App.layer === 'webgl') renderLegend();
        updateWebglStatus();
        requestRender();
      };
      el.addEventListener('input', handler);
      el.addEventListener('change', handler);
    });

    // terrain controls
    document.querySelectorAll('#brushButtons button').forEach(function (b) {
      b.addEventListener('click', function () { setBrush(b.getAttribute('data-brush')); });
    });
    $('brushSize').addEventListener('input', function () {
      App.brushRadius = parseInt(this.value, 10) || 36;
      $('brushSizeVal').textContent = App.brushRadius + ' px';
      requestRender();
    });
    $('brushStrength').addEventListener('input', function () {
      App.brushStrength = (parseInt(this.value, 10) || 55) / 100;
      $('brushStrVal').textContent = App.brushStrength.toFixed(2);
    });
    $('btnUndo').addEventListener('click', undoTerrain);
    $('btnOrogeny').addEventListener('click', doOrogeny);
    $('btnDiffusion').addEventListener('click', async function () {
      try {
        var res = await post('/api/terrain/diffusion', { project: App.state ? App.state.name : '' });
        showToast(res.message || '插件状态已更新');
      } catch (e) { showToast('插件请求失败：' + e.message, true); }
    });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('beforeunload', function (e) {
      if (!App.dirty) return;
      e.preventDefault();
      e.returnValue = '当前工程有未保存修改，确定离开吗？';
      return e.returnValue;
    });
    document.addEventListener('click', function (e) {
      if (!e.target || !e.target.closest || !e.target.closest('.proj-cluster')) closeProjectMenu();
      var pill = $('layerPill');
      if (pill && pill.classList.contains('overflow-open') && (!e.target || !e.target.closest || !e.target.closest('#layerPill'))) {
        pill.classList.remove('overflow-open');
        if ($('btnPillOverflow')) $('btnPillOverflow').setAttribute('aria-expanded', 'false');
      }
      if (!e.target || !e.target.closest || !e.target.closest('#soilLayerPill')) closeSoilMenu();
    });

    // river controls
    document.querySelectorAll('#riverActions button').forEach(function (b) {
      b.addEventListener('click', function () { setRiverAction(b.getAttribute('data-act')); });
    });
    $('showNodes').addEventListener('change', function () {
      App.showNodes = this.checked;
      requestRender();
    });
    document.querySelectorAll('#tierButtons button').forEach(function (b) {
      b.addEventListener('click', function () { setTier(Number(b.getAttribute('data-tier'))); });
    });
    $('riverWidth').addEventListener('input', function () {
      App.widthScale = (parseInt(this.value, 10) || 100) / 100;
      $('riverWidthVal').textContent = App.widthScale.toFixed(2) + '×';
      renderWidthPreview();
      renderLegend();
      requestRender();
    });
    $('eraserSize').addEventListener('input', function () {
      App.eraserRadius = parseInt(this.value, 10) || 14;
      $('eraserSizeVal').textContent = App.eraserRadius + ' px';
      requestRender();
    });
    $('btnRiverSave').addEventListener('click', async function () {
      if (!App.state) return;
      try {
        var res = await post('/api/rivers/save', { project: App.state.name, rivers: App.rivers });
        applyState(res.state, { fit: false });
        markSaved(res.state && res.state.saved_at_ms);
        showToast('河道已写入 rivers.geojson 并完成 Contract 打包');
      } catch (e) { showToast('保存河道失败：' + e.message, true); }
    });
    $('btnRiverReload').addEventListener('click', reloadRivers);
    $('btnClearAuto').addEventListener('click', async function () {
      if (!App.state) return;
      try {
        var beforeClear = cloneRiversState();
        var res = await post('/api/rivers/clear_auto', { project: App.state.name });
        await reloadRivers();
        markDirty();
        if (res.removed > 0) recordRiverHistory(beforeClear, App.selectedRiverId);
        showToast('已清空自动 D8 河 ' + res.removed + ' 条，保留手绘河 ' + res.remaining + ' 条');
      } catch (e) { showToast('清空自动河失败：' + e.message, true); }
    });
    $('btnDeleteRiver').addEventListener('click', async function () {
      if (!App.state) return;
      if (!App.selectedRiverId) { showToast('请先在河网列表或地图上选中一条河', true); return; }
      try {
        var rid = App.selectedRiverId;
        var beforeDel = cloneRiversState();
        var prevSel = App.selectedRiverId;
        await post('/api/rivers/delete', { project: App.state.name, river_id: rid });
        App.selectedRiverId = null;
        await reloadRivers();
        markDirty();
        recordRiverHistory(beforeDel, prevSel);
        showToast('已删除选中河道 ' + rid);
      } catch (e) { showToast('删除失败：' + e.message, true); }
    });

    // top bar
    $('projectSelect').addEventListener('change', function () {
      if (this.value && (!App.state || this.value !== App.state.name)) {
        if (!confirmDiscard('切换工程')) {
          this.value = App.state ? App.state.name : '';
          return;
        }
        loadState(this.value, { fit: true }).catch(function (e) { showToast(e.message, true); });
      }
    });
    $('btnProjectMenu').addEventListener('click', function (e) {
      e.stopPropagation();
      toggleProjectMenu();
    });
    $('btnMenuSave').addEventListener('click', function () { closeProjectMenu(); saveProject(); });
    $('btnNew').addEventListener('click', function () {
      closeProjectMenu();
      if (!confirmDiscard('新建工程')) return;
      openModal('modalNew');
    });
    $('btnImportDem').addEventListener('click', function () {
      closeProjectMenu();
      if (!confirmDiscard('导入外部 DEM')) return;
      openModal('modalImportDem');
    });
    $('btnImportAzgaar').addEventListener('click', function () {
      closeProjectMenu();
      if (!confirmDiscard('导入 Azgaar/GeoJSON')) return;
      openModal('modalImportAzgaar');
    });
    $('btnSave').addEventListener('click', saveProject);
    $('btnExportProj').addEventListener('click', function () {
      closeProjectMenu();
      if (!App.state) return;
      window.open('/api/project/export?project=' + enc(App.state.name), '_blank');
    });
    $('btnTerrayMenu').addEventListener('click', function () {
      closeProjectMenu();
      if (!App.state) return;
      renderGallery();
      openModal('modalGallery');
      setTimeout(function () {
        var tp = $('terrayPanel');
        if (tp && tp.scrollIntoView) tp.scrollIntoView({ block: 'nearest' });
      }, 30);
    });
    $('btnSettings').addEventListener('click', toggleSettings);
    $('btnCloseSettings').addEventListener('click', closeSettings);
    $('btnGallery').addEventListener('click', function () {
      if (!App.state) return;
      renderGallery();
      openModal('modalGallery');
    });
    $('btnRecompute').addEventListener('click', recompute);
    if ($('btnCancelRecompute')) $('btnCancelRecompute').addEventListener('click', cancelRecompute);
    $('leftDockTab').addEventListener('click', function () { toggleDock('left'); });
    $('rightDockTab').addEventListener('click', function () { toggleDock('right'); });
    document.querySelectorAll('#engineModeButtons button').forEach(function (b) {
      b.addEventListener('click', function () { setEngineMode(b.getAttribute('data-engine')); });
    });
    if ($('frostedToggle')) {
      $('frostedToggle').addEventListener('change', function () { setFrosted(this.checked); });
    }
    document.querySelectorAll('#planetParams [data-pp]').forEach(function (el) {
      var ev = el.type === 'checkbox' ? 'change' : 'input';
      el.addEventListener(ev, function () {
        syncPlanetParamLabels();
        markDirty();
      });
    });
    $('grossToggle').addEventListener('change', async function () {
      if (!App.state) { this.checked = false; return; }
      try {
        var res = await post('/api/project/gross_extension', { project: App.state.name, enabled: this.checked });
        App.state.gross_extension = res.gross_extension;
        renderGross();
        markDirty();
      } catch (e) { showToast('切换世界观扩展包失败：' + e.message, true); }
    });
    $('btnSaveParams').addEventListener('click', saveParams);
    $('btnAddOverride').addEventListener('click', addOverride);

    // modals close
    document.querySelectorAll('[data-close]').forEach(function (b) {
      b.addEventListener('click', function () { closeModal(b.getAttribute('data-close')); });
    });
    document.querySelectorAll('.modal-overlay').forEach(function (ov) {
      ov.addEventListener('mousedown', function (e) { if (e.target === ov) closeModal(ov.id); });
    });
    document.querySelectorAll('#newModeTabs .tab-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        App.newMode = b.getAttribute('data-newmode');
        document.querySelectorAll('#newModeTabs .tab-btn').forEach(function (x) { x.classList.toggle('active', x === b); });
        $('newHint').textContent = App.newMode === 'blank'
          ? '空白海洋工程：全域初始 -4200 m，可在 [⛰ 地形雕刻] 中抬山造陆。'
          : '程序造陆：周期经度分形噪声 + 山脊造山带，支持任意非 2:1 尺寸。';
      });
    });
    $('btnCreateProject').addEventListener('click', createProject);
    $('btnSubmitDem').addEventListener('click', submitImportDem);
    $('btnSubmitAzgaar').addEventListener('click', submitImportAzgaar);

    // gallery modal
    $('btnRegenAll').addEventListener('click', function () { regenerateGallery('all'); });
    $('btnTerrayExport').addEventListener('click', async function () {
      if (!App.state) return;
      try {
        var res = await post('/api/terray/export', { project: App.state.name });
        $('terrayExportInfo').textContent = res.path + ' · ' + res.size_bytes + ' B · 海洋 NoData ' + res.nodata;
        window.open(res.download_url, '_blank');
        showToast('已导出喂料 GeoTIFF（海洋 NoData 镂空）');
      } catch (e) { showToast('导出 GeoTIFF 失败：' + e.message, true); }
    });
    $('btnTerrayIngest').addEventListener('click', async function () {
      if (!App.state) return;
      var file = $('terrayPng').files && $('terrayPng').files[0];
      if (!file) { showToast('请选择 Terray 正射 PNG 文件', true); return; }
      try {
        showToast('正在从 Terray 正射 PNG 回烘瓦片…');
        var b64 = await readFileAsBase64(file);
        var res = await post('/api/terray/ingest', { project: App.state.name, filename: file.name, data_base64: b64 });
        App.tileImgs.clear();
        applyState(res.state, { fit: false });
        markDirty();
        $('terrayIngestInfo').textContent = '已回烘 ' + res.tile_count + ' 张瓦片 · ' + res.width + '×' + res.height;
        showToast('Terray 正射已回烘 ' + res.tile_count + ' 张瓦片');
      } catch (e) { showToast('回烘 Terray 正射失败：' + e.message, true); }
    });
  }
  async function saveProject() {
    if (!App.state) return;
    try {
      var res = await post('/api/project/save', { project: App.state.name });
      applyState(res.state, { fit: false });
      markSaved(res.state && res.state.saved_at_ms);
      showToast('工程已保存并打包 Contract v1.0 标准文件');
    } catch (e) { showToast('保存失败：' + e.message, true); }
  }

  /* ---------------- init ---------------- */
  async function init() {
    initStateMachine();
    bindEvents();
    iconsFillSelects();
    iconsLoadSource();
    resizeCanvas();
    applyResponsiveDocks();
    updateFrostedUI();
    updateSavePill();
    window.addEventListener('resize', function () {
      resizeCanvas();
      iconsSyncScale();
      applyResponsiveDocks();
      if (App.state && !App.view.fitted) fitView();
    });
    // ensure default labels
    setRiverAction('free');
    setBrush('raise');
    setTier(1);
    renderWidthPreview();
    syncWebglControls();
    syncPlanetParamLabels();
    updateWebglStatus();
    renderHumanStatus();
    try {
      await loadProjects();
    } catch (e) {
      showToast('初始化失败：' + e.message, true);
    }
    updateUndoUI();
    window.__studio = {
      getApp: function () { return App; },
      getState: function () { return App.state; },
      getCounts: function () { return Object.assign({}, App.debug); },
      getDirty: function () { return !!App.dirty; },
      getSavedAt: function () { return App.savedAt; },
      isUIHidden: function () { return !!App.uiHidden; },
      setUIHidden: setUIHidden,
      toggleUI: toggleUI,
      getFrosted: function () { return !!App.frosted; },
      setFrosted: setFrosted,
      openSettings: openSettings,
      closeSettings: closeSettings,
      toggleSettings: toggleSettings,
      getSettingsOpen: function () { return !!App.settingsOpen; },
      toggleDock: toggleDock,
      getDockState: function () { return { left: !!App.leftDockCollapsed, right: !!App.rightDockCollapsed, narrow: isNarrowViewport() }; },
      getUIState: function () { return App.sm ? App.sm.getState() : null; },
      getUIPrefs: function () { return App.sm ? App.sm.getPrefs() : null; },
      toggleLightCard: toggleLightCard,
      openShortcuts: openShortcuts,
      getUndoState: function () {
        var h = App.history;
        var top = h.stack.length ? h.stack[h.stack.length - 1] : null;
        return {
          steps: h.stack.length + draftStrokeCount(),
          committed: h.stack.length,
          redo: h.redo.length,
          topKind: top ? top.kind : null,
          draft: draftStrokeCount() > 0,
          label: $('undoStatusText') ? $('undoStatusText').textContent : ''
        };
      },
      historyUndo: historyUndo,
      historyRedo: historyRedo,
      getRecomputeBusy: function () { return !!App.recomputeBusy; },
      setRecomputeBusy: setRecomputeBusy,
      setCamera: function (opts) {
        opts = opts || {};
        var st = App.state;
        if (!st) return null;
        var cw = App.canvasSize.w, ch = App.canvasSize.h;
        var fit = getFitScale();
        var zoom = Number(opts.zoom) || 1;
        var s = fit * zoom;
        var worldH = s * st.height / st.width;
        var lon = Number(opts.lon === undefined ? 0 : opts.lon);
        var lat = Number(opts.lat === undefined ? 0 : opts.lat);
        App.view.scale = s;
        App.view.offX = cw / 2 - (lon + 180) / 360 * s;
        App.view.offY = ch / 2 - (90 - lat) / 180 * worldH;
        App.view.fitted = true;
        requestRender();
        return { scale: s, zoom: zoom, lon: lon, lat: lat };
      },
      getLabelBounds: function () {
        var layer = App.labels.layer;
        if (!layer || typeof layer.acceptedBounds !== 'function') return [];
        var list = layer.labels || [];
        return layer.acceptedBounds().map(function (b) {
          var t = '';
          for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].id === b.id) { t = list[i].text || ''; break; }
          }
          return { id: b.id, text: t, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
        });
      },
      getCamera: function () {
        return { scale: App.view.scale, offX: App.view.offX, offY: App.view.offY };
      },
      getLabels: function () {
        var layer = App.labels.layer;
        return {
          enabled: !!App.labels.enabled,
          count: (App.labels.items || []).length,
          manual: (App.labels.manual || []).length,
          theme: labelsTheme(),
          visible: layer ? layer.visibleCount : 0,
          flipCount: layer ? layer.flipCount : 0,
          transitioning: layer ? layer.transitioning : false,
          zoom: labelsZoom()
        };
      },
      setLabelsEnabled: function (on) { return setLabelsEnabled(on, false); },
      getIcons: function () {
        var R = window.StudioIconRenderer;
        return {
          enabled: !!App.icons.enabled,
          loaded: !!App.icons.loaded,
          theme: iconsTheme(),
          px: iconPx(),
          cache: R ? R.cacheSize() : 0,
          iconKeys: ATLAS_ICON_KEYS.length,
          decorKeys: (R && R.DECOR_KEYS) ? R.DECOR_KEYS.length : 0
        };
      },
      setIconsEnabled: function (on) { setIconsEnabled(on); return !!App.icons.enabled; },
      setExportDecor: function (on) {
        App.icons.exportDecor = !!on;
        var c = $('exportDecorCheck');
        if (c) c.checked = App.icons.exportDecor;
        if (App.icons.exportDecor) iconsWarmDecor();
        return App.icons.exportDecor;
      },
      getLabelsEnabled: function () { return !!App.labels.enabled; },
      refreshLabels: labelsFetch,
      snapLabels: function () { if (App.labels.layer) App.labels.layer.snapAlpha(); requestRender(); },
      exportPngDataUrl: function () { return exportCurrentViewPng(); },
      exportPngDataUrlAsync: function () { return exportCurrentViewPngAsync(); },
      toggleLabelsPanel: toggleLabelsPanel,
      openWikiLibrary: function () { if (!Wiki) return false; Wiki.openWiki(); return true; },
      openWikiCard: function (id) { var p = wikiPlaceById(id); return p ? wikiOpenCard(p) : false; },
      closeWiki: function () { if (!Wiki) return false; Wiki.closeAll(); return true; },
      getWikiState: function () {
        return {
          loaded: !!Wiki,
          open: wikiHas('isOpen'),
          card: wikiHas('hasCard'),
          library: wikiHas('hasWiki'),
          editor: wikiHas('hasEditor'),
          places: wikiPlaces().length,
          animating: !!App.wikiAnim
        };
      },
      getWikiPlaces: function () { return wikiPlaces(); },
      setWikiPlaces: function (list) { if (Wiki) Wiki.setPlaces(list || []); },
      wikiLocate: function (id) { var p = wikiPlaceById(id); if (p) wikiLocate(p); },
      getPerf: function () {
        return {
          overlayRenders: App.debug.overlayRenders || 0,
          webglDraws: App.debug.webglDraws || 0,
          interactDraws: App.debug.interactDraws || 0,
          interactLoop: !!App.interactLoopActive,
          interactPacing: interactionPacingAllowed(),
          raf: App.webglRaf || 0,
          frames: App.glCtrl && App.glCtrl.getInfo ? App.glCtrl.getInfo().frames : 0
        };
      },
      getView: function () { return Object.assign({}, App.view, { W: App.state ? App.state.width : 0, H: App.state ? App.state.height : 0 }); },
      screenOfLonLat: lonLatToScreen,
      lonLatOfScreen: screenToLonLat,
      setMode: setMode,
      setLayer: setLayer,
      setRiverAction: setRiverAction,
      setTier: setTier,
      fitView: fitView,
      refreshState: refreshState,
      getWebgl: function () { return App.glCtrl ? App.glCtrl.getInfo() : null; },
      getWebglParams: function () { return Object.assign({}, App.webglParams); },
      setWebglParams: setWebglParams,
      setSun: function (az, el) { return setWebglParams({ sunAzimuth: az, sunElev: el }); },
      setHumanOverlay: setHumanOverlay,
      setStyleMode: function (n) { return setWebglParams({ styleMode: n }); },
      setPalette: function (name) { return setHypsoPalette(name); },
      getPalette: function () { return App.webglParams.palette === 'fresh' ? 'fresh' : 'euro'; },
      selectView: selectView,
      setRealtimeLighting: setRealtimeLighting,
      getViewKey: function () { return currentViewKey(); },
      generateHuman: generateHuman,
      getHuman: function () {
        return { show: App.showHuman, stats: App.humanStats, vectors: App.humanVectors };
      },
      getShadow: function () { return { strength: App.webglParams.shadowStrength, macroContrast: App.webglParams.macroContrast }; },
      getWebglController: function () { return App.glCtrl; },
      getOverlayCanvas: function () { return $('overlay2d'); },
      getGlCanvas: function () { return $('glTerrain'); },
      webglUvOfScreen: function (x, y) {
        if (!App.state || !window.WebGLTerrain) return null;
        return WebGLTerrain.screenToUv({ scale: App.view.scale, offX: App.view.offX, offY: App.view.offY, worldAspect: worldAspect() }, x, y);
      },
      zoomTo: function (mult, lon, lat) {
        if (!App.state) return null;
        var fit = getFitScale();
        var s = Math.max(fit * 0.8, Math.min(fit * 40, fit * Number(mult || 1)));
        var cw = App.canvasSize.w, ch = App.canvasSize.h;
        var aspect = worldAspect();
        if (typeof lon === 'number' && typeof lat === 'number') {
          App.view.offX = cw / 2 - ((lon + 180) / 360) * s;
          App.view.offY = ch / 2 - ((90 - lat) / 180) * s * aspect;
        } else {
          var cu = (cw / 2 - App.view.offX) / App.view.scale;
          var cv = (ch / 2 - App.view.offY) / (App.view.scale * aspect);
          App.view.offX = cw / 2 - cu * s;
          App.view.offY = ch / 2 - cv * s * aspect;
        }
        App.view.scale = s;
        App.view.fitted = false;
        requestRender();
        return { scale: s, mult: s / fit, offX: App.view.offX, offY: App.view.offY };
      },
      getRivers: function () { return App.rivers; },
      openGallery: function () { renderGallery(); openModal('modalGallery'); },
      closeModals: function () {
        var opens = document.querySelectorAll('.modal-overlay.open');
        for (var i = 0; i < opens.length; i++) closeModal(opens[i].id);
      },
      getClouds: function () { return { enabled: App.clouds.enabled, paused: App.clouds.paused, hiddenByUi: App.clouds.hiddenByUi, fade: App.clouds.lastFade, running: !!App.clouds.raf }; },
      setCloudsEnabled: setCloudsEnabled,
      toggleCloudPause: toggleCloudPause,
      setCloudOption: function (key, value) { if (key in App.clouds) { App.clouds[key] = value; cloudRefreshFrame(); } },
      exportCurrentViewPng: exportCurrentViewPng,
      setSoilLayer: setSoilLayer,
      getSoilLayer: function () { return App.soilLayer; },
      getSoilBrush: function () { return Object.assign({}, App.soilBrush); },
      setSoilBrush: function (kind, value, radius) {
        if (kind) App.soilBrush.kind = kind;
        if (value) App.soilBrush.value = value;
        if (radius) {
          App.soilBrush.radius = radius;
          if ($('soilBrushRadius')) $('soilBrushRadius').value = String(radius);
          if ($('soilBrushVal')) $('soilBrushVal').textContent = fmt(radius, 1) + '\u00b0';
        }
        syncSoilBrushButtons();
        return Object.assign({}, App.soilBrush);
      },
      soilBrushAt: function (lon, lat) { return soilDab(lon, lat); },
      applySoil: applySoil,
      undoSoilBrush: undoSoilBrush,
      getSoilPoint: function (lon, lat) {
        return api('/api/soil?project=' + enc(App.state.name) + '&lon=' + lon + '&lat=' + lat);
      },
      setHoverForTest: async function (lon, lat) {
        var p = lonLatToScreen(lon, lat);
        App.pointer.inside = true;
        App.pointer.x = p.x; App.pointer.y = p.y;
        await doHover(p.x, p.y);
        return { x: p.x, y: p.y };
      },
      pinProbe: function () { return pinProbe(); },
      pinAt: function (lon, lat) { return pinAt(lon, lat); },
      getProbe: function () {
        var d = probePayload();
        if (!d) return null;
        return {
          lon: d.lon, lat: d.lat, elevation_m: d.elevation_m, surface: d.surface,
          climate_code: d.climate_code, climate_name: d.climate_name,
          annual_temp_c: d.annual_temp_c, annual_precip_mm: d.annual_precip_mm,
          soil_moisture: d.soil_moisture, has_monthly: !!d.has_monthly,
          monthly_temp_c: d.monthly_temp_c, monthly_precip_mm: d.monthly_precip_mm,
          climate_available: !!d.climate_available,
          pinned: !!App.probe.pinned
        };
      },
      getClimographSVG: function () {
        var box = $('probeClimograph');
        var svg = box ? box.querySelector('svg') : null;
        return svg ? svg.outerHTML : '';
      },
      getPins: function () { return { A: App.pins.A, B: App.pins.B }; },
      listBookmarks: function () { return loadBookmarks(); },
      addBookmark: function (name) {
        var input = $('bookmarkName');
        if (name && input) input.value = name;
        return saveBookmark();
      },
      jumpBookmark: function (id) { return jumpBookmark(id); },
      focusPoint: function (lon, lat, mult) { return focusPoint(lon, lat, mult); },
      getScaleBar: function () {
        var lb = $('scaleBarLabel'), ln = $('scaleBarLine');
        return { label: lb ? lb.textContent : '', width: ln ? ln.style.width : '' };
      },
      copyProbeCoord: copyCoord,
      copyProbeGeoJSON: copyGeoJSON,
      copyProbeRow: copyRow
    };
  }

  window.addEventListener('DOMContentLoaded', function () { init(); bindP2Events(); });
})();
