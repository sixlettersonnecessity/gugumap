/* GEO ATLAS STUDIO UI v2 explicit state machine (classic script, zero deps).
 *
 * Three orthogonal dimensions:
 *   mode       pan | sculpt | river | human | override | soil (exactly one active)
 *   panel      left_card (tool OR light) + right_card     (<1440px strictly exclusive)
 *   transient  modal | river_draft | dragging | space_pan (single slot, single exit path)
 *
 * Also owns versioned localStorage persistence for panel/tool/view preferences and
 * exposes the fixed Esc recovery priority (modal > draft > card > browse mode).
 */
(function (global) {
  'use strict';

  var VERSION = 1;
  var STORAGE_KEY = 'geo_studio_ui_v2_prefs';
  var MODES = ['pan', 'sculpt', 'river', 'human', 'override', 'soil'];
  var VIEW_KEYS = ['sat', 'hypso', 'clay', 'climate', 'terray'];
  var LAYERS = ['webgl', 'terrain', 'climate', 'terray'];
  var TRANSIENT_PRIORITY = { space_pan: 1, dragging: 2, river_draft: 3, modal: 4 };

  function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
  function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function clone(v) {
    if (v === null || v === undefined) return v;
    return JSON.parse(JSON.stringify(v));
  }

  function defaultPrefs() {
    return {
      mode: 'pan',
      panel: { leftOpen: true, leftCard: 'tool', rightOpen: true },
      view: {}
    };
  }

  function sanitizeView(raw) {
    var out = {};
    if (!isPlainObject(raw)) return out;
    if (VIEW_KEYS.indexOf(raw.viewKey) >= 0) out.viewKey = raw.viewKey;
    if (LAYERS.indexOf(raw.layer) >= 0) out.layer = raw.layer;
    var bools = ['realtimeOn', 'showOcean', 'showHuman', 'showGraticule', 'showRivers'];
    for (var i = 0; i < bools.length; i++) {
      if (typeof raw[bools[i]] === 'boolean') out[bools[i]] = raw[bools[i]];
    }
    if (typeof raw.styleMode === 'number' && isFinite(raw.styleMode)) {
      out.styleMode = Math.max(0, Math.min(2, Math.round(raw.styleMode)));
    }
    if (raw.palette === 'euro' || raw.palette === 'fresh') out.palette = raw.palette;
    return out;
  }

  function readPrefs(storage, key) {
    var out = defaultPrefs();
    try {
      if (!storage) return { prefs: out, loaded: false, discarded: false };
      var raw = storage.getItem(key);
      if (!raw) return { prefs: out, loaded: false, discarded: false };
      var doc = JSON.parse(raw);
      // versioned schema: any old / malformed payload is ignored wholesale
      if (!isPlainObject(doc) || doc.v !== VERSION) return { prefs: out, loaded: false, discarded: true };
      if (MODES.indexOf(doc.mode) >= 0) out.mode = doc.mode;
      if (isPlainObject(doc.panel)) {
        if (typeof doc.panel.leftOpen === 'boolean') out.panel.leftOpen = doc.panel.leftOpen;
        if (doc.panel.leftCard === 'tool' || doc.panel.leftCard === 'light') out.panel.leftCard = doc.panel.leftCard;
        if (typeof doc.panel.rightOpen === 'boolean') out.panel.rightOpen = doc.panel.rightOpen;
      }
      out.view = sanitizeView(doc.view);
      return { prefs: out, loaded: true, discarded: false };
    } catch (e) {
      return { prefs: out, loaded: false, discarded: true };
    }
  }

  function writePrefs(storage, key, data) {
    try {
      if (!storage) return false;
      storage.setItem(key, JSON.stringify(data));
      return true;
    } catch (e) {
      return false;
    }
  }

  function create(options) {
    options = options || {};
    var storage = null;
    try { storage = options.storage || global.localStorage || null; } catch (e) { storage = null; }
    var key = options.storageKey || STORAGE_KEY;
    var read = readPrefs(storage, key);
    var prefs = read.prefs;
    var prefsLoaded = !!read.loaded;
    var prefsDiscarded = !!read.discarded;

    var state = {
      mode: MODES.indexOf(options.mode) >= 0 ? options.mode : prefs.mode,
      panel: {
        left: { open: !!prefs.panel.leftOpen, card: prefs.panel.leftCard === 'light' ? 'light' : 'tool' },
        right: { open: !!prefs.panel.rightOpen }
      },
      transient: null,
      narrow: false
    };
    var viewPrefs = sanitizeView(prefs.view);
    var widePanelSnapshot = null;
    var lastPanel = null;
    var listeners = [];

    function snapshot() {
      return {
        mode: state.mode,
        panel: {
          left: { open: !!state.panel.left.open, card: state.panel.left.card === 'light' ? 'light' : 'tool' },
          right: { open: !!state.panel.right.open }
        },
        transient: state.transient,
        narrow: !!state.narrow
      };
    }

    function persist() {
      writePrefs(storage, key, {
        v: VERSION,
        mode: state.mode,
        panel: {
          leftOpen: !!state.panel.left.open,
          leftCard: state.panel.left.card,
          rightOpen: !!state.panel.right.open
        },
        view: sanitizeView(viewPrefs)
      });
    }

    function emit(reason) {
      var snap = snapshot();
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](snap, { reason: reason || '' }); } catch (e) { /* listeners are isolated */ }
      }
    }

    function enforceNarrow() {
      if (!state.narrow) return;
      if (state.panel.left.open && state.panel.right.open) state.panel.right.open = false;
    }

    var api = {
      version: VERSION,
      storageKey: key,
      prefsLoaded: prefsLoaded,
      prefsDiscarded: prefsDiscarded,
      subscribe: function (fn) {
        if (typeof fn !== 'function') return function () {};
        listeners.push(fn);
        return function () {
          var i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      getState: function () { return snapshot(); },
      getMode: function () { return state.mode; },
      isNarrow: function () { return !!state.narrow; },
      getTransient: function () { return state.transient; },
      getPrefs: function () {
        return {
          mode: state.mode,
          panel: {
            leftOpen: !!state.panel.left.open,
            leftCard: state.panel.left.card,
            rightOpen: !!state.panel.right.open
          },
          view: sanitizeView(viewPrefs)
        };
      },
      getViewPrefs: function () { return sanitizeView(viewPrefs); },
      setViewPrefs: function (patch) {
        if (!isPlainObject(patch)) return viewPrefs;
        var next = sanitizeView(Object.assign({}, viewPrefs, patch));
        viewPrefs = next;
        persist();
        return sanitizeView(viewPrefs);
      },

      /* ---------- mode (5 exclusive) ---------- */
      setMode: function (mode) {
        if (MODES.indexOf(mode) < 0) return false;
        if (state.mode === mode) return true;
        state.mode = mode;
        persist();
        emit('mode');
        return true;
      },

      /* ---------- panel (left_card / right_card) ---------- */
      setLeftCard: function (card) {
        if (card !== 'tool' && card !== 'light') return false;
        state.panel.left.open = true;
        state.panel.left.card = card;
        lastPanel = 'left';
        enforceNarrow();
        persist();
        emit('panel');
        return true;
      },
      restoreToolCard: function () { return api.setLeftCard('tool'); },
      toggleLightCard: function () {
        if (state.panel.left.open && state.panel.left.card === 'light') {
          state.panel.left.card = 'tool';
          state.panel.left.open = false;
          lastPanel = null;
          persist();
          emit('panel');
          return false;
        }
        return api.setLeftCard('light');
      },
      setPanel: function (side, open) {
        if (side !== 'left' && side !== 'right') return false;
        var next = !!open;
        if (state.panel[side].open === next) {
          if (next) { lastPanel = side; }
          return true;
        }
        state.panel[side].open = next;
        if (next) {
          lastPanel = side;
          if (state.narrow) {
            // <1440px: left & right cards are strictly mutually exclusive
            if (side === 'left') state.panel.right.open = false;
            else state.panel.left.open = false;
          }
        } else if (lastPanel === side) {
          lastPanel = state.panel[side === 'left' ? 'right' : 'left'].open
            ? (side === 'left' ? 'right' : 'left') : null;
        }
        persist();
        emit('panel');
        return true;
      },
      toggleLeftCard: function () {
        return state.panel.left.open
          ? api.setPanel('left', false)
          : api.setLeftCard(state.panel.left.card);
      },
      toggleRightCard: function () {
        return api.setPanel('right', !state.panel.right.open);
      },
      collapseAllCards: function () {
        var changed = false;
        if (state.panel.left.open) { state.panel.left.open = false; changed = true; }
        if (state.panel.right.open) { state.panel.right.open = false; changed = true; }
        if (changed) {
          lastPanel = null;
          persist();
          emit('panel');
        }
        return changed;
      },

      /* ---------- responsive constraint ---------- */
      setNarrow: function (flag) {
        flag = !!flag;
        if (flag === state.narrow) return false;
        if (flag) {
          widePanelSnapshot = {
            leftOpen: !!state.panel.left.open,
            leftCard: state.panel.left.card,
            rightOpen: !!state.panel.right.open
          };
          state.narrow = true;
          enforceNarrow();
        } else {
          state.narrow = false;
          if (widePanelSnapshot && widePanelSnapshot.rightOpen && !state.panel.right.open) {
            // left may stay collapsed if the user explicitly changed it while narrow
            state.panel.right.open = true;
          }
        }
        persist();
        emit('layout');
        return true;
      },

      /* ---------- transient (single slot, single exit path) ---------- */
      setTransient: function (kind) {
        if (kind === null || kind === undefined) return api.clearTransient();
        if (!has(TRANSIENT_PRIORITY, kind)) return false;
        if (state.transient && TRANSIENT_PRIORITY[state.transient] > TRANSIENT_PRIORITY[kind]) return false;
        if (state.transient === kind) return true;
        state.transient = kind;
        emit('transient');
        return true;
      },
      clearTransient: function (kind) {
        if (!state.transient) return true;
        if (kind !== undefined && kind !== null && state.transient !== kind) return false;
        state.transient = null;
        emit('transient');
        return true;
      },

      /* ---------- Esc priority: modal > river_draft > current card > pan ---------- */
      escape: function () {
        if (state.transient === 'modal') return { handled: 'modal' };
        if (state.transient === 'river_draft') return { handled: 'river_draft' };
        if (state.transient === 'dragging') return { handled: 'dragging' };
        if (state.transient === 'space_pan') return { handled: 'space_pan' };
        var side = null;
        if (lastPanel === 'right' && state.panel.right.open) side = 'right';
        else if (lastPanel === 'left' && state.panel.left.open) side = 'left';
        else if (state.panel.right.open) side = 'right';
        else if (state.panel.left.open) side = 'left';
        if (side) {
          api.setPanel(side, false);
          return { handled: 'panel', side: side };
        }
        if (state.mode !== 'pan') {
          api.setMode('pan');
          return { handled: 'mode', mode: 'pan' };
        }
        return { handled: null };
      },

      resetPrefs: function () {
        viewPrefs = {};
        state.mode = 'pan';
        state.panel.left = { open: true, card: 'tool' };
        state.panel.right = { open: true };
        lastPanel = null;
        widePanelSnapshot = null;
        persist();
        emit('reset');
        return snapshot();
      }
    };
    return api;
  }

  global.StudioStateMachine = {
    create: create,
    MODES: MODES.slice(),
    VERSION: VERSION,
    STORAGE_KEY: STORAGE_KEY,
    TRANSIENT_PRIORITY: TRANSIENT_PRIORITY
  };
})(window);
