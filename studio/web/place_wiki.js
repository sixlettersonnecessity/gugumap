/* =====================================================================
 *  PlaceWikiManager — 可交互地图百科弹窗与资料库（ESM 模块 · 零依赖）
 *  ---------------------------------------------------------------------
 *  两级渐进式阅读：
 *    Level 1  紧凑地点卡片  openCard(placeOrId, anchor?)  —— 头图 / 类型胶囊 / 徽章 /
 *                                                      面包屑 / 实时地理徽章 / 灵魂题记 /
 *                                                      菱形分割线 / 两栏档案 / 固定页脚
 *    Level 2  完整资料库    openWiki(idOrNull)            —— 左目录树(搜索+分类) + 右长文阅读(四章) +
 *                                                      [[双向超链接]] + 返回栈 + 可视化编辑器 + 导入导出
 *
 *  公开 API：
 *    const wiki = new PlaceWikiManager({
 *      theme: 'dark',                     // 'dark' 古典黑金王庭 | 'light' 羊皮纸古籍
 *      places: [],                        // 初始词条数组
 *      onLocate(place) {},                // [定位] 被点击：主地图飞行到 (place.lon, place.lat)
 *      onSave(places) {},                 // 新建 / 编辑 / 删除 / 导入后回调最新词条数组
 *      onOpenChange(isOpen) {},           // 卡片或资料库的打开状态变化
 *      probe: async (lon, lat) => ({ elevation, climate, soil })  // 只读实时地理徽章数据源
 *    });
 *    wiki.setPlaces(places)  wiki.getPlaces()  wiki.setTheme('dark'|'light')
 *    wiki.openCard(placeOrId, anchor)  wiki.closeCard()
 *    wiki.openWiki(idOrNull)  wiki.closeWiki()
 *    wiki.openEditor(idOrNull)  wiki.closeEditor()  wiki.closeAll()
 *    wiki.isOpen()  wiki.hasCard()  wiki.hasWiki()  wiki.hasEditor()  wiki.hasConfirm()
 *    wiki.handleEsc()  wiki.isInputFocused()
 *    wiki.toast(msg, isErr)  wiki.exportJSON()  wiki.importJSON(text)
 *
 *  词条数据结构：
 *    { id, name, sub, typeLabel, category, art, icon, map, lon, lat, image,
 *      crumb:{continent,region,country}, epitaph,
 *      facts:[{ k, v: 文本 | [胶囊...], color? }],
 *      summary, sections:{history,economy,politics,rumors}, links:[id] }
 *    icon 取 ATLAS_ICONS 的键；art 取 ATLAS_DECOR 的键；category ∈ country/region/cityport/nature/faction。
 *    正文与摘要中的 [[词条名]] 会被解析为可点击的双向超链接；未收录名称可一键新建。
 *
 *  样式：全部 .pw- 作用域样式由 place_wiki.css 承载（由 index.html 以 <link> 引入），
 *        本模块不再运行时注入 <style>；徽章 / 头图 / 菱形分割线一律取自 atlas_icons.js。
 * ===================================================================== */

import { ATLAS_ICONS, ATLAS_DECOR } from './atlas_icons.js';

const PW_CATS = [
  { key:'all', label:'全部' },
  { key:'country', label:'国家' },
  { key:'region', label:'区域' },
  { key:'cityport', label:'城市港口' },
  { key:'nature', label:'山川海峡' },
  { key:'faction', label:'势力宗教' },
];
const PW_CAT_LABEL = { country:'国家', region:'区域', cityport:'城市与港口', nature:'山川海峡', faction:'势力与宗教' };
const PW_CAT_ORDER = ['country','region','cityport','nature','faction'];
const PW_SECS = [['history','历史沿革'],['economy','经济与风物'],['politics','政治与势力'],['rumors','传闻轶事']];
const PW_CAP_COLORS = [['gold','金色'],['teal','青绿'],['green','苔绿'],['crimson','绯红'],['violet','紫晶'],['amber','琥珀'],['blue','靛蓝']];

/* 图标 / 装饰键一律由 atlas_icons.js 派生，本模块不内联任何 SVG 字符串 */
const PW_ICON_KEYS = Object.keys(ATLAS_ICONS);
const PW_DECOR_KEYS = Object.keys(ATLAS_DECOR);

/* ─────────────────────────────────────────────────────────────
 *  工具函数
 * ───────────────────────────────────────────────────────────── */
function pwEsc(s){
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function pwIcon(key){ return ATLAS_ICONS[key] || ATLAS_ICONS.bookmark || ''; }
function pwDecor(key){ return ATLAS_DECOR[key] || ATLAS_DECOR.compass_rose || ''; }
function pwDivider(){ return ATLAS_DECOR.diamond_divider || ''; }

export class PlaceWikiManager {
  constructor(opts = {}){
    this.opts = opts;
    this.places = [];
    this.theme = opts.theme === 'light' ? 'light' : 'dark';
    this.cardId = null;
    this.wikiOpen = false;
    this.wikiId = null;
    this.history = [];            // 返回栈（不含当前词条）
    this.filter = 'all';
    this.query = '';
    this.editing = null;          // 正在编辑的词条 id；'__new__' 表示新建
    this._edDraft = null;
    this._lastSec = null;         // 最近聚焦的正文输入域，用于快速插入 [[词条]]
    this._lastWikiId = null;
    this._wasOpen = false;
    this._cfRes = null;
    this._toastTimer = 0;
    this._geoSeq = 0;
    this._build();
    if(Array.isArray(opts.places) && opts.places.length) this.setPlaces(opts.places);
  }

  /* ── 构建弹窗 DOM 与注入样式（一次） ── */
  _build(){
    const root = document.createElement('div');
    root.className = 'pw-root';
    root.dataset.theme = this.theme;
    root.setAttribute('data-testid', 'pw-root');
    root.innerHTML = `
      <div class="pw-card" data-testid="wiki-card" hidden role="dialog" aria-label="地点词条卡片"></div>
      <div class="pw-wiki" data-testid="wiki-library" hidden role="dialog" aria-modal="true" aria-label="资料库">
        <div class="pw-wiki-box">
          <aside class="pw-side">
            <div class="pw-side-head">
              <div class="pw-side-title"><span class="pw-seal">${ATLAS_DECOR.compass_rose}</span>资料库</div>
              <div class="pw-search-wrap"><input id="pwSearch" class="pw-search" type="search" data-testid="wiki-search" placeholder="搜索词条 · 名称 / 摘要…" autocomplete="off"/><span class="pw-search-ico">⌕</span></div>
              <div class="pw-caps" data-role="caps"></div>
            </div>
            <div class="pw-tree pw-scroll" data-role="tree"></div>
            <div class="pw-side-foot">
              <button type="button" class="pw-btn pw-btn--gold" data-act="new-entry" data-testid="wiki-new">＋ 新建词条</button>
              <div class="pw-side-foot-row">
                <button type="button" class="pw-btn" data-act="export-all" title="导出全部词条为 places_wiki.json">导出 places_wiki.json</button>
                <button type="button" class="pw-btn" data-act="import" title="从 JSON 文件导入词条">导入 JSON</button>
              </div>
            </div>
          </aside>
          <section class="pw-read-wrap">
            <header class="pw-read-top">
              <button type="button" class="pw-btn pw-btn--sm" data-act="wiki-back" data-role="backBtn" data-testid="wiki-back">← 返回</button>
              <button type="button" class="pw-btn pw-btn--sm pw-side-toggle" data-act="side-toggle">☰ 目录</button>
              <span class="pw-read-crumb" data-role="readCrumb"></span>
              <button type="button" class="pw-icon-btn" data-act="wiki-close" title="关闭 (Esc)">✕</button>
            </header>
            <div class="pw-read pw-scroll" data-role="reader"></div>
          </section>
        </div>
      </div>
      <div class="pw-editor" data-testid="wiki-editor" hidden role="dialog" aria-modal="true" aria-label="编辑词条">
        <div class="pw-ed-box pw-scroll">
          <div class="pw-ed-head">
            <div><div class="pw-ed-title" data-role="edTitle">编辑词条</div><div class="pw-ed-sub">正文与摘要中使用 [[词条名]] 即可创建双向超链接；未收录的名称会显示为可一键新建的虚线链接</div></div>
            <button type="button" class="pw-icon-btn" data-act="ed-cancel" title="关闭 (Esc)">✕</button>
          </div>
          <div class="pw-ed-body" data-role="edBody"></div>
          <div class="pw-ed-foot">
            <button type="button" class="pw-btn pw-btn--danger" data-act="ed-del" data-role="edDel">删除词条</button>
            <span class="pw-spacer"></span>
            <button type="button" class="pw-btn" data-act="ed-cancel">取消</button>
            <button type="button" class="pw-btn pw-btn--gold" data-act="ed-save">保存词条</button>
          </div>
        </div>
      </div>
      <div class="pw-confirm" hidden role="alertdialog" aria-modal="true">
        <div class="pw-confirm-box">
          <div class="pw-confirm-title" data-role="cfTitle"></div>
          <div class="pw-confirm-text" data-role="cfText"></div>
          <div class="pw-confirm-btns"><button type="button" class="pw-btn" data-act="cf-cancel">取消</button><button type="button" class="pw-btn pw-btn--danger" data-act="cf-ok">确认删除</button></div>
        </div>
      </div>
      <div class="pw-toast" data-role="toast" hidden></div>
      <input type="file" accept=".json,application/json" hidden data-role="file"/>
    `;
    document.body.appendChild(root);
    this.root = root;
    const q = s => root.querySelector(s);
    this.el = {
      card: q('.pw-card'), wiki: q('.pw-wiki'), side: q('.pw-side'),
      caps: q('[data-role=caps]'), tree: q('[data-role=tree]'), reader: q('[data-role=reader]'),
      backBtn: q('[data-role=backBtn]'), readCrumb: q('[data-role=readCrumb]'),
      editor: q('.pw-editor'), edTitle: q('[data-role=edTitle]'), edBody: q('[data-role=edBody]'), edDel: q('[data-role=edDel]'),
      confirm: q('.pw-confirm'), cfTitle: q('[data-role=cfTitle]'), cfText: q('[data-role=cfText]'), cfOk: q('[data-act=cf-ok]'),
      toast: q('[data-role=toast]'), file: q('[data-role=file]'),
    };

    root.addEventListener('click', e => this._onClick(e));
    root.addEventListener('input', e => {
      if(e.target && e.target.id === 'pwSearch'){ this.query = e.target.value.trim(); this._renderTree(); }
    });
    root.addEventListener('focusin', e => {
      if(e.target && e.target.matches && e.target.matches('[data-sec]')) this._lastSec = e.target;
    });
    root.addEventListener('change', e => {
      if(e.target && e.target.classList && e.target.classList.contains('pw-fr-kind')){
        const row = e.target.closest('.pw-fact-row');
        const col = row.querySelector('.pw-fr-color');
        if(col) col.disabled = e.target.value !== 'capsule';
      }
    });
    this.el.file.addEventListener('change', e => this._onFile(e));
  }

  /* ══════════════ 公开 API ══════════════ */
  setPlaces(list){
    this.places = (list || []).map(p => ({
      ...p,
      crumb: { ...(p.crumb || {}) },
      facts: (p.facts || []).map(f => ({ ...f, v: Array.isArray(f.v) ? [...f.v] : f.v })),
      sections: { ...(p.sections || {}) },
      links: [...(p.links || [])],
    }));
    if(this.wikiOpen) { if(!this._get(this.wikiId)) this.wikiId = this.places[0] ? this.places[0].id : null; }
    this._renderTree();
    this._refreshOpen();
    this._openChanged();
  }
  getPlaces(){ return JSON.parse(JSON.stringify(this.places)); }
  exportJSON(){ return JSON.stringify(this.places, null, 2); }
  importJSON(text){
    try{
      const data = JSON.parse(text);
      const arr = Array.isArray(data) ? data : (data && Array.isArray(data.places) ? data.places : null);
      if(!arr || !arr.every(p => p && typeof p.id === 'string' && typeof p.name === 'string')) throw new Error('文件不是有效的词条数组');
      this.setPlaces(arr);
      this._emitSave();
      this.toast('已导入 ' + arr.length + ' 条词条');
      return true;
    }catch(err){
      this.toast('导入失败：' + (err instanceof SyntaxError ? 'JSON 语法有误，请检查文件内容' : err.message), true);
      return false;
    }
  }
  setTheme(t){
    this.theme = t === 'light' ? 'light' : 'dark';
    this.root.dataset.theme = this.theme;
  }

  openCard(placeOrId, anchor){
    const p = this._resolvePlace(placeOrId);
    if(!p) return false;
    this.cardId = p.id;
    this._renderCard(p);
    this.el.card.hidden = false;
    this._placeCard(anchor);
    this._syncLocateTestid();
    this._openChanged();
    return true;
  }
  openWiki(idOrNull){
    let id = (idOrNull && typeof idOrNull === 'object') ? idOrNull.id : idOrNull;
    if(!this._get(id)) id = this.places[0] ? this.places[0].id : null;
    if(!id && !this.places.length){
      /* 空态：资料库照常打开，引导用户「＋ 新建词条」 */
      this.cardId = null;
      this.el.card.hidden = true;
      this.history = [];
      this.wikiOpen = true;
      this.wikiId = null;
      this.el.wiki.hidden = false;
      this._closeSide();
      this._renderTree();
      this._renderReader();
      this._syncLocateTestid();
      this._openChanged();
      return true;
    }
    if(!id){ this.toast('资料库暂无词条', true); return false; }
    this.cardId = null;
    this.el.card.hidden = true;
    this.history = [];
    this.wikiOpen = true;
    this.wikiId = id;
    this._lastWikiId = id;
    this.el.wiki.hidden = false;
    this._closeSide();
    this._renderTree();
    this._renderReader();
    this._syncLocateTestid();
    this._openChanged();
    return true;
  }
  closeCard(){
    this.cardId = null;
    this.el.card.hidden = true;
    this._syncLocateTestid();
    this._openChanged();
  }
  closeWiki(){
    this.wikiOpen = false;
    this.wikiId = null;
    this.history = [];
    this.el.wiki.hidden = true;
    this._closeSide();
    this._syncLocateTestid();
    this._openChanged();
  }
  closeAll(){
    if(!this.el.confirm.hidden) this._resolveConfirm(false);
    if(!this.el.editor.hidden) this._closeEditor();
    this.closeCard();
    this.closeWiki();
  }
  openEditor(idOrNull){ this._openEditor((idOrNull && typeof idOrNull === 'object') ? idOrNull.id : (idOrNull || null), ''); }
  closeEditor(){ this._closeEditor(); }
  isOpen(){ return !!this.cardId || this.wikiOpen; }
  hasCard(){ return !!this.cardId; }
  hasWiki(){ return !!this.wikiOpen; }
  hasEditor(){ return !!this.editing; }
  hasConfirm(){ return !this.el.confirm.hidden; }
  /* Esc 分层处理：确认框 > 编辑器 > 资料库 > 卡片；命中并关闭返回 true */
  handleEsc(){
    if(!this.el.confirm.hidden){ this._resolveConfirm(false); return true; }
    if(!this.el.editor.hidden){ this._closeEditor(); return true; }
    if(this.wikiOpen){
      if(this.el.side.classList.contains('is-open')){ this._closeSide(); return true; }
      this.closeWiki();
      return true;
    }
    if(this.cardId){ this.closeCard(); return true; }
    return false;
  }
  /* 焦点是否落在 .pw-root 内的 input / textarea / select（应用层据此屏蔽全局快捷键） */
  isInputFocused(){
    const a = document.activeElement;
    if(!a || !this.root || !this.root.contains(a)) return false;
    const tag = (a.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select';
  }
  toast(msg, isErr){
    const t = this.el.toast;
    t.textContent = msg;
    t.classList.toggle('is-err', !!isErr);
    t.hidden = false;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { t.hidden = true; }, 2400);
  }

  /* ══════════════ 内部工具 ══════════════ */
  _get(id){ return this.places.find(p => p.id === id) || null; }
  /* 允许传入词条 id 或词条对象 */
  _resolvePlace(placeOrId){
    if(placeOrId && typeof placeOrId === 'object'){
      const p = this._get(placeOrId.id);
      if(p) return p;
      return placeOrId.name ? placeOrId : null;
    }
    return this._get(placeOrId);
  }
  /* 定位按钮在卡片与资料库之间互斥地持有 data-testid="wiki-locate" */
  _syncLocateTestid(){
    const cardBtn = this.el.card.querySelector('[data-act=card-locate]');
    const readBtn = this.el.reader.querySelector('[data-act=wiki-locate]');
    if(cardBtn) cardBtn.removeAttribute('data-testid');
    if(readBtn) readBtn.removeAttribute('data-testid');
    const active = this.wikiOpen ? readBtn : (this.cardId ? cardBtn : null);
    if(active) active.setAttribute('data-testid', 'wiki-locate');
  }
  /* 只读实时地理徽章：海拔 · 柯本气候 · 主导土壤 */
  _probeGeo(p, row){
    const token = ++this._geoSeq;
    if(!row || typeof this.opts.probe !== 'function') return;
    const lon = p.lon, lat = p.lat;
    if(typeof lon !== 'number' || typeof lat !== 'number' || !isFinite(lon) || !isFinite(lat)) return;
    let out;
    try{ out = this.opts.probe(lon, lat); }catch(err){ return; }
    if(out && typeof out.then === 'function'){
      out.then(v => this._applyGeo(token, row, v)).catch(() => {});
    }else{
      this._applyGeo(token, row, out);
    }
  }
  _applyGeo(token, row, v){
    if(token !== this._geoSeq) return;
    if(!row || !row.isConnected) return;
    const d = (v && typeof v === 'object') ? v : {};
    const elev = (typeof d.elevation === 'number' && isFinite(d.elevation)) ? d.elevation : null;
    const climate = (typeof d.climate === 'string' && d.climate.trim()) ? d.climate.trim() : null;
    const soil = (typeof d.soil === 'string' && d.soil.trim()) ? d.soil.trim() : null;
    const set = (k, txt) => { const el = row.querySelector('[data-geo=' + k + ']'); if(el) el.textContent = txt; };
    set('elevation', elev == null ? '—' : (Math.round(elev * 10) / 10) + ' m');
    set('climate', climate == null ? '气候未算' : climate);
    set('soil', soil == null ? '—' : soil);
  }
  _emitSave(){ if(typeof this.opts.onSave === 'function') this.opts.onSave(this.getPlaces()); }
  _openChanged(){
    const open = !!this.cardId || this.wikiOpen;
    if(open !== this._wasOpen){
      this._wasOpen = open;
      if(typeof this.opts.onOpenChange === 'function') this.opts.onOpenChange(open);
    }
  }
  _closeSide(){ this.el.side.classList.remove('is-open'); }
  _download(name, text){
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  }
  _resolveConfirm(ok){
    if(!this._cfRes) return;
    const r = this._cfRes; this._cfRes = null;
    this.el.confirm.hidden = true;
    r(ok);
  }
  _confirm(title, text, okLabel){
    return new Promise(res => {
      this._cfRes = res;
      this.el.cfTitle.textContent = title;
      this.el.cfText.textContent = text;
      this.el.cfOk.textContent = okLabel || '确认删除';
      this.el.confirm.hidden = false;
    });
  }

  /* [[名称]] → 可点击双向超链接；未收录 → 可一键新建的虚线链接 */
  _rich(text){
    return pwEsc(text).replace(/\[\[([^\[\]]+)\]\]/g, (m, name) => {
      const key = name.trim();
      const p = this.places.find(x => x.name === key || x.id === key);
      if(p) return `<button type="button" class="pw-wl" data-act="wl" data-id="${p.id}" title="跳转到「${pwEsc(p.name)}」">${pwEsc(p.name)}</button>`;
      return `<button type="button" class="pw-wl pw-wl--new" data-act="wl-new" data-new="${key}" title="尚未收录 · 点击创建词条">${key}</button>`;
    }).replace(/\n/g, '<br/>');
  }
  _backlinks(p){
    const n1 = '[[' + p.name + ']]', n2 = '[[' + p.id + ']]';
    const out = [];
    this.places.forEach(o => {
      if(o.id === p.id) return;
      const txt = (o.summary || '') + '\n' + Object.values(o.sections || {}).join('\n');
      if(txt.includes(n1) || txt.includes(n2)) out.push(o);
    });
    return out;
  }
  _crumbs(p){
    const c = p.crumb || {};
    const parts = [];
    ['continent','region','country'].forEach(k => {
      const id = c[k]; if(!id || id === p.id) return;
      const t = this._get(id); if(!t) return;
      parts.push(`<button type="button" class="pw-crumb" data-act="crumb" data-id="${t.id}" title="跳转到上级词条「${pwEsc(t.name)}」">${pwEsc(t.name)}</button>`);
    });
    return parts.length ? `<nav class="pw-crumbs" aria-label="上级词条">${parts.join('<span class="pw-crumb-sep">›</span>')}</nav>` : '';
  }
  _fact(f){
    const isList = Array.isArray(f.v);
    const val = isList
      ? f.v.map(x => `<span class="pw-cap pw-cap--${f.color || 'gold'}">${pwEsc(x)}</span>`).join('')
      : `<span class="pw-fact-text">${this._rich(String(f.v == null ? '' : f.v))}</span>`;
    return `<div class="pw-fact"><div class="pw-fact-k">${pwEsc(f.k)}</div><div class="pw-fact-v">${val}</div></div>`;
  }

  /* ══════════════ Level 1 · 卡片 ══════════════ */
  _renderCard(p){
    if(!p) return;
    const art = pwDecor(p.art);
    const hasPin = typeof p.lon === 'number' && typeof p.lat === 'number';
    const head = p.image ? `<img class="pw-card-img" src="${pwEsc(p.image)}" alt=""/>` : `<div class="pw-card-art">${art}</div>`;
    this.el.card.innerHTML = `
      <div class="pw-card-head">
        ${head}
        <span class="pw-type-pill">${pwEsc(p.typeLabel || '地点')}</span>
        <div class="pw-card-topbtns">
          <button type="button" class="pw-ghost-btn" data-act="card-wiki">展开资料库</button>
          <button type="button" class="pw-ghost-btn" data-act="card-close" title="关闭 (Esc)">✕ 关闭</button>
        </div>
      </div>
      <div class="pw-badge" title="${pwEsc(p.typeLabel || '')}">${pwIcon(p.icon)}</div>
      <div class="pw-card-body pw-scroll">
        <h2 class="pw-title">${pwEsc(p.name)}</h2>
        ${p.sub ? `<div class="pw-sub">${pwEsc(p.sub)}</div>` : ''}
        ${this._crumbs(p)}
        <div class="pw-geo" data-testid="wiki-geo" title="实时地理徽章（只读）">
          <span class="pw-geo-i"><i>海拔</i><b data-geo="elevation">—</b></span>
          <span class="pw-geo-dot">·</span>
          <span class="pw-geo-i"><i>柯本气候</i><b data-geo="climate">—</b></span>
          <span class="pw-geo-dot">·</span>
          <span class="pw-geo-i"><i>主导土壤</i><b data-geo="soil">—</b></span>
        </div>
        ${p.epitaph ? `<blockquote class="pw-epigraph">${pwEsc(p.epitaph)}</blockquote>` : ''}
        <div class="pw-divider">${pwDivider()}</div>
        ${(p.facts && p.facts.length) ? `<div class="pw-facts">${p.facts.map(f => this._fact(f)).join('')}</div>` : ''}
        ${p.summary ? `<p class="pw-summary">${this._rich(p.summary)}</p>` : ''}
      </div>
      <div class="pw-card-foot">
        <button type="button" class="pw-btn pw-btn--gold pw-btn--wide" data-act="card-wiki">📖 查阅完整资料<span class="pw-chev">›</span></button>
        <button type="button" class="pw-btn pw-btn--wide" data-act="card-probe" data-testid="wiki-probe-here" ${hasPin ? '' : 'disabled title="该词条未标注坐标"'}>⌖ 探测气候土壤</button>
        <div class="pw-foot-row">
          <button type="button" class="pw-btn" data-act="card-locate" ${hasPin ? '' : 'disabled title="该词条未标注坐标"'}>⌖ 定位</button>
          <button type="button" class="pw-btn" data-act="card-edit">✎ 编辑词条</button>
          <button type="button" class="pw-btn" data-act="card-export">导出 JSON</button>
        </div>
      </div>`;
    const img = this.el.card.querySelector('.pw-card-img');
    if(img) img.addEventListener('error', () => {
      const holder = img.parentElement;
      img.remove();
      const artEl = document.createElement('div');
      artEl.className = 'pw-card-art';
      artEl.innerHTML = art;
      holder.insertBefore(artEl, holder.firstChild);
    }, { once: true });
    this._probeGeo(p, this.el.card.querySelector('[data-testid=wiki-geo]'));
    this._syncLocateTestid();
  }
  _placeCard(anchor){
    const card = this.el.card;
    const vw = window.innerWidth, vh = window.innerHeight;
    if(vw <= 680){
      card.style.left = ''; card.style.top = '';
      return;
    }
    const ow = card.offsetWidth, oh = card.offsetHeight;
    const w = ow > 100 ? ow : 360;
    const h = oh > 100 ? oh : 480;
    let left, top;
    if(anchor && isFinite(anchor.x) && isFinite(anchor.y)){
      left = anchor.x + 44;
      if(left + w > vw - 12) left = anchor.x - w - 44;
      top = anchor.y - 96;
    }else{
      left = vw - w - 24; top = 82;
    }
    left = Math.max(12, Math.min(left, vw - w - 12));
    top = Math.max(74, Math.min(top, vh - h - 14));
    card.style.left = left + 'px';
    card.style.top = top + 'px';
  }

  /* ══════════════ Level 2 · 资料库 ══════════════ */
  _renderTree(){
    const counts = { all: this.places.length };
    PW_CATS.forEach(c => { if(c.key !== 'all') counts[c.key] = this.places.filter(p => p.category === c.key).length; });
    this.el.caps.innerHTML = PW_CATS.map(c =>
      `<button type="button" class="pw-pill ${this.filter === c.key ? 'is-on' : ''}" data-act="cap" data-key="${c.key}">${c.label}<span class="pw-pill-n">${counts[c.key] || 0}</span></button>`
    ).join('');
    const q = this.query.toLowerCase();
    const hit = p => {
      if(this.filter !== 'all' && p.category !== this.filter) return false;
      if(!q) return true;
      return (p.name + ' ' + (p.sub || '') + ' ' + (p.summary || '') + ' ' + (p.typeLabel || '')).toLowerCase().includes(q);
    };
    let html = '';
    PW_CAT_ORDER.forEach(g => {
      const items = this.places.filter(p => p.category === g && hit(p));
      if(!items.length) return;
      html += `<div class="pw-group"><div class="pw-group-title">${PW_CAT_LABEL[g]}<span>${items.length}</span></div>` +
        items.map(p => `<button type="button" class="pw-item ${p.id === this.wikiId ? 'is-active' : ''}" data-act="wl" data-id="${p.id}">
          <span class="pw-item-ico">${pwIcon(p.icon)}</span>
          <span class="pw-item-tx"><span class="pw-item-name">${pwEsc(p.name)}</span><span class="pw-item-sub">${pwEsc(p.sub || p.typeLabel || '')}</span></span>
          ${p.map ? '<span class="pw-item-pin" title="地图上有标记">⌖</span>' : ''}
        </button>`).join('') + `</div>`;
    });
    if(!html) html = `<div class="pw-empty">未找到匹配「${pwEsc(this.query)}」的词条<br/><span>试试其他关键词，或切换上方分类筛选</span></div>`;
    this.el.tree.innerHTML = html;
  }
  _renderReader(){
    const p = this._get(this.wikiId);
    if(!p){
      this.el.backBtn.disabled = true;
      this.el.readCrumb.textContent = '';
      this.el.reader.innerHTML = `<div class="pw-empty" style="padding-top:120px">资料库暂无词条<br/><span>点击左下角「＋ 新建词条」开始撰写</span></div>`;
      return;
    }
    const prev = this.history.length ? this._get(this.history[this.history.length - 1]) : null;
    this.el.backBtn.disabled = !this.history.length;
    this.el.backBtn.textContent = prev ? ('← 返回 · ' + prev.name) : '← 返回';
    this.el.backBtn.title = prev ? ('返回上一词条：' + prev.name) : '暂无更早的浏览记录';
    this.el.readCrumb.textContent = (PW_CAT_LABEL[p.category] || '词条') + ' / ' + p.name;
    const art = pwDecor(p.art);
    const icon = pwIcon(p.icon);
    const hasPin = typeof p.lon === 'number' && typeof p.lat === 'number';
    const secs = PW_SECS.map(([k, label]) => {
      const txt = ((p.sections && p.sections[k]) || '').trim();
      if(!txt) return '';
      return `<section class="pw-sec"><h3><span class="pw-dia"></span>${label}</h3><p>${this._rich(txt)}</p></section>`;
    }).join('');
    const backs = this._backlinks(p);
    const rel = (p.links || []).map(id => this._get(id)).filter(x => x && x.id !== p.id);
    this.el.reader.innerHTML = `
      <div class="pw-banner">
        ${p.image ? `<img class="pw-banner-img" src="${pwEsc(p.image)}" alt=""/>` : `<div class="pw-banner-art">${art}</div>`}
        <div class="pw-banner-fade"></div>
        <div class="pw-banner-info">
          <div class="pw-badge pw-badge--sm">${icon}</div>
          <div style="min-width:0">
            <span class="pw-type-pill">${pwEsc(p.typeLabel || '地点')}</span>
            <h1 class="pw-read-title">${pwEsc(p.name)}</h1>
            ${p.sub ? `<div class="pw-sub">${pwEsc(p.sub)}</div>` : ''}
          </div>
        </div>
      </div>
      <div class="pw-read-body">
        ${this._crumbs(p)}
        ${p.epitaph ? `<blockquote class="pw-epigraph">${pwEsc(p.epitaph)}</blockquote>` : ''}
        <div class="pw-divider">${pwDivider()}</div>
        ${(p.facts && p.facts.length) ? `<div class="pw-facts">${p.facts.map(f => this._fact(f)).join('')}</div>` : ''}
        ${p.summary ? `<p class="pw-summary">${this._rich(p.summary)}</p>` : ''}
        ${secs}
        ${backs.length ? `<div class="pw-block-label">被引用于 · BACKLINKS</div><div class="pw-chips">${backs.map(b => `<button type="button" class="pw-chip" data-act="wl" data-id="${b.id}">↩ ${pwEsc(b.name)}</button>`).join('')}</div>` : ''}
        ${rel.length ? `<div class="pw-block-label">相关词条 · RELATED</div><div class="pw-chips">${rel.map(b => `<button type="button" class="pw-chip" data-act="wl" data-id="${b.id}">${pwEsc(b.name)}</button>`).join('')}</div>` : ''}
        <div class="pw-read-foot">
          <button type="button" class="pw-btn pw-btn--gold" data-act="wiki-locate" ${hasPin ? '' : 'disabled title="该词条未标注坐标"'}>⌖ 定位到地图</button>
          <button type="button" class="pw-btn" data-act="wiki-edit">✎ 编辑词条</button>
          <button type="button" class="pw-btn" data-act="wiki-export">导出此词条 JSON</button>
        </div>
      </div>`;
    const img = this.el.reader.querySelector('.pw-banner-img');
    if(img) img.addEventListener('error', () => {
      const holder = img.parentElement;
      img.remove();
      const artEl = document.createElement('div');
      artEl.className = 'pw-banner-art';
      artEl.innerHTML = art;
      holder.insertBefore(artEl, holder.firstChild);
    }, { once: true });
    this.el.reader.scrollTop = 0;
    this._syncLocateTestid();
  }
  _nav(id){
    if(!this._get(id) || id === this.wikiId) return;
    this.history.push(this.wikiId);
    this.wikiId = id;
    this._lastWikiId = id;
    this._closeSide();
    this._renderReader();
    this._renderTree();
  }
  _back(){
    if(!this.history.length) return;
    this.wikiId = this.history.pop();
    this._lastWikiId = this.wikiId;
    this._renderReader();
    this._renderTree();
  }
  _refreshOpen(){
    if(this.wikiOpen){
      if(!this._get(this.wikiId)){ this.closeWiki(); }
      else { this._renderReader(); }
    }
    if(this.cardId){
      const p = this._get(this.cardId);
      if(p){ this._renderCard(p); this._placeCard(); }
      else { this.closeCard(); }
    }
  }

  /* ══════════════ 可视化编辑器 ══════════════ */
  _openEditor(id, presetName){
    const existing = id ? this._get(id) : null;
    if(id && !existing) return;
    this.editing = id || '__new__';
    const d = existing ? JSON.parse(JSON.stringify(existing)) : {
      id: '', name: presetName || '', sub: '', typeLabel: '', category: 'cityport',
      art: PW_DECOR_KEYS[0] || '', icon: PW_ICON_KEYS.indexOf('city') >= 0 ? 'city' : (PW_ICON_KEYS[0] || ''),
      lon: null, lat: null, image: '', crumb: {}, epitaph: '', facts: [], summary: '', sections: {}, links: [],
    };
    this._edDraft = d;
    this._lastSec = null;
    this.el.edTitle.textContent = existing ? ('编辑词条 · ' + existing.name) : (presetName ? ('新建词条 · ' + presetName) : '新建词条');
    this.el.edDel.hidden = !existing;
    this._renderEditorForm();
    this.el.editor.hidden = false;
    const box = this.el.editor.querySelector('.pw-ed-box');
    if(box) box.scrollTop = 0;
    const nameInput = this.root.querySelector('#edName');
    if(nameInput && !existing && !presetName) nameInput.focus();
  }
  _closeEditor(){
    this.editing = null;
    this.el.editor.hidden = true;
  }
  _factRow(f){
    f = f || {};
    const isArr = Array.isArray(f.v);
    const val = isArr ? f.v.join('、') : (f.v == null ? '' : String(f.v));
    const col = f.color || 'gold';
    return `<div class="pw-fact-row">
      <input class="pw-input pw-fr-k" value="${pwEsc(f.k || '')}" placeholder="键 · 如 主要物产"/>
      <input class="pw-input pw-fr-v" value="${pwEsc(val)}" placeholder="值；胶囊用顿号 / 逗号分隔"/>
      <select class="pw-input pw-fr-kind" title="值类型"><option value="text" ${isArr ? '' : 'selected'}>文本</option><option value="capsule" ${isArr ? 'selected' : ''}>胶囊</option></select>
      <select class="pw-input pw-fr-color" title="胶囊配色" ${isArr ? '' : 'disabled'}>${PW_CAP_COLORS.map(([v, l]) => `<option value="${v}" ${v === col ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <button type="button" class="pw-icon-btn pw-fr-del" data-act="ed-delfact" title="删除该条目">✕</button>
    </div>`;
  }
  _renderEditorForm(){
    const d = this._edDraft;
    const others = this.places.filter(x => x.id !== d.id);
    const crumbSel = key => {
      const cur = (d.crumb && d.crumb[key]) || '';
      return `<option value="">（无）</option>` + this.places.filter(x => x.id !== d.id).map(x => `<option value="${x.id}" ${x.id === cur ? 'selected' : ''}>${pwEsc(x.name)}</option>`).join('');
    };
    this.el.edBody.innerHTML = `
      <div class="pw-ed-grid">
        <label class="pw-field"><span>名称 *</span><input id="edName" class="pw-input" value="${pwEsc(d.name || '')}" placeholder="如：科琴圣城"/></label>
        <label class="pw-field"><span>双语副题</span><input id="edSub" class="pw-input" value="${pwEsc(d.sub || '')}" placeholder="如：KEQIN SANCTUM"/></label>
        <label class="pw-field"><span>类型胶囊（左上角短标签）</span><input id="edType" class="pw-input" value="${pwEsc(d.typeLabel || '')}" placeholder="如：圣城 · 商港"/></label>
        <label class="pw-field"><span>分类（目录树分组）</span><select id="edCat" class="pw-input">${PW_CAT_ORDER.map(v => `<option value="${v}" ${d.category === v ? 'selected' : ''}>${PW_CAT_LABEL[v]}</option>`).join('')}</select></label>
        <label class="pw-field"><span>徽章图标（ATLAS_ICONS 键）</span><select id="edIcon" class="pw-input">${PW_ICON_KEYS.map(v => `<option value="${v}" ${d.icon === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label class="pw-field"><span>头图装饰（ATLAS_DECOR 键）</span><select id="edArt" class="pw-input">${PW_DECOR_KEYS.map(v => `<option value="${v}" ${(d.art || '') === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label class="pw-field"><span>自定义头图 URL（可留空）</span><input id="edImage" class="pw-input" value="${pwEsc(d.image || '')}" placeholder="https://… 留空则使用自动场景插画"/></label>
        <div class="pw-field pw-field--pair">
          <label><span>坐标 lon / X</span><input id="edLon" class="pw-input" type="number" value="${d.lon == null ? '' : d.lon}"/></label>
          <label><span>坐标 lat / Y</span><input id="edLat" class="pw-input" type="number" value="${d.lat == null ? '' : d.lat}"/></label>
        </div>
      </div>
      <div class="pw-ed-sec-title">归属面包屑<span class="pw-ed-hint">卡片 / 词条顶部的「大陆 › 区域 › 国家」可点击跳转到对应上级词条</span></div>
      <div class="pw-ed-grid pw-ed-grid--3">
        <label class="pw-field"><span>大陆</span><select id="edC1" class="pw-input">${crumbSel('continent')}</select></label>
        <label class="pw-field"><span>区域</span><select id="edC2" class="pw-input">${crumbSel('region')}</select></label>
        <label class="pw-field"><span>所属国家</span><select id="edC3" class="pw-input">${crumbSel('country')}</select></label>
      </div>
      <label class="pw-field" style="margin-bottom:10px"><span>灵魂题记（斜体短句 · 左侧金线）</span><input id="edEpitaph" class="pw-input" value="${pwEsc(d.epitaph || '')}" placeholder="一句概括此地气质的短句"/></label>
      <label class="pw-field"><span>摘要简介（卡片底部 / 词条导语）</span><textarea id="edSummary" class="pw-input" rows="2" placeholder="卡片摘要；可使用 [[词条名]] 链接">${pwEsc(d.summary || '')}</textarea></label>
      <div class="pw-ed-sec-title">结构化档案（两栏键值）<button type="button" class="pw-btn pw-btn--sm" data-act="ed-addfact">＋ 添加条目</button></div>
      <div class="pw-facts-ed" data-role="factsEd">${(d.facts || []).map(f => this._factRow(f)).join('')}</div>
      <div class="pw-ed-sec-title">正文四章<span class="pw-ed-hint">先点正文框定位光标，再点下方词条名 → 插入 [[词条名]]</span></div>
      <div class="pw-chips" style="margin:0 0 10px">${others.map(x => `<button type="button" class="pw-chip pw-chip--ins" data-act="ins-link" data-name="${pwEsc(x.name)}">＋ ${pwEsc(x.name)}</button>`).join('') || '<span class="pw-ed-hint">暂无其他词条可关联</span>'}</div>
      <div class="pw-ed-grid pw-ed-grid--2">
        ${PW_SECS.map(([k, l]) => `<label class="pw-field"><span>${l}</span><textarea class="pw-input" data-sec="${k}" rows="4" placeholder="${l}正文，可写 [[${others[0] ? pwEsc(others[0].name) : '关联地名'}]]">${pwEsc((d.sections && d.sections[k]) || '')}</textarea></label>`).join('')}
      </div>
      <div class="pw-ed-sec-title">关联词条（词条底部「相关词条」芯片 · 双向互链）</div>
      <div class="pw-chips" data-role="linkChips">${others.map(x => `<button type="button" class="pw-chip ${(d.links || []).includes(x.id) ? 'is-on' : ''}" data-act="toggle-link" data-id="${x.id}">${pwEsc(x.name)}</button>`).join('') || '<span class="pw-ed-hint">暂无其他词条</span>'}</div>
      <div style="height:6px"></div>`;
  }
  _saveEditor(){
    const q = s => this.root.querySelector(s);
    const name = q('#edName').value.trim();
    if(!name){ this.toast('请填写词条名称', true); q('#edName').focus(); return; }
    const facts = [...this.root.querySelectorAll('.pw-fact-row')].map(r => {
      const k = r.querySelector('.pw-fr-k').value.trim();
      const v = r.querySelector('.pw-fr-v').value.trim();
      const kind = r.querySelector('.pw-fr-kind').value;
      if(!k && !v) return null;
      if(kind === 'capsule'){
        const list = v.split(/[、,，]/).map(s => s.trim()).filter(Boolean);
        return { k, v: list, color: r.querySelector('.pw-fr-color').value || 'gold' };
      }
      return { k, v };
    }).filter(Boolean);
    const sections = {};
    PW_SECS.forEach(([k]) => { sections[k] = q('[data-sec="' + k + '"]').value.trim(); });
    const num = v => { const n = parseFloat(v); return isFinite(n) ? n : null; };
    const links = [...this.root.querySelectorAll('[data-role=linkChips] .pw-chip.is-on')].map(el => el.dataset.id);
    const isNew = this.editing === '__new__';
    const id = isNew ? ('p' + Date.now().toString(36) + Math.floor(Math.random() * 90 + 10)) : this.editing;
    const p = {
      id, name,
      sub: q('#edSub').value.trim(),
      typeLabel: q('#edType').value.trim() || '地点',
      category: q('#edCat').value,
      art: ATLAS_DECOR[q('#edArt').value] ? q('#edArt').value : (PW_DECOR_KEYS[0] || ''),
      icon: ATLAS_ICONS[q('#edIcon').value] ? q('#edIcon').value : (PW_ICON_KEYS[0] || ''),
      lon: num(q('#edLon').value),
      lat: num(q('#edLat').value),
      image: q('#edImage').value.trim(),
      crumb: { continent: q('#edC1').value || '', region: q('#edC2').value || '', country: q('#edC3').value || '' },
      epitaph: q('#edEpitaph').value.trim(),
      facts,
      summary: q('#edSummary').value.trim(),
      sections,
      links,
    };
    if(isNew){
      p.map = p.lon != null && p.lat != null;
      this.places.push(p);
    }else{
      const idx = this.places.findIndex(x => x.id === id);
      if(idx < 0) return;
      p.map = this.places[idx].map;
      this.places[idx] = p;
    }
    this._closeEditor();
    this._emitSave();
    if(this.wikiOpen){ this.wikiId = id; this._lastWikiId = id; this._renderTree(); this._renderReader(); }
    else { this._renderTree(); }
    if(this.cardId){
      const t = this._get(this.cardId) || p;
      this.cardId = t.id;
      this._renderCard(t);
      this._placeCard();
    }
    this.toast('已保存「' + name + '」');
  }
  _deleteEditing(){
    const id = this.editing;
    const p = this._get(id);
    if(!p) return;
    this._confirm('删除词条', `确认删除「${p.name}」？删除后正文中指向它的 [[链接]] 将变为「未收录」虚线链接。`, '确认删除').then(ok => {
      if(!ok) return;
      this.places = this.places.filter(x => x.id !== id);
      this._closeEditor();
      this._emitSave();
      if(this.cardId && (this.cardId === id || !this._get(this.cardId))){
        if(this.wikiOpen){
          this.cardId = null; this.el.card.hidden = true;
        }else{
          this.closeCard();
        }
      }
      if(this.wikiOpen){
        this.history = this.history.filter(x => x !== id && this._get(x));
        if(this.wikiId === id || !this._get(this.wikiId)){
          this.wikiId = this.history.pop() || (this.places[0] ? this.places[0].id : null);
        }
        if(this.wikiId){ this._renderTree(); this._renderReader(); }
        else { this.closeWiki(); }
      }else{
        this._renderTree();
      }
      this.toast('已删除「' + p.name + '」');
    });
  }
  _insertLink(name){
    let ta = this._lastSec;
    if(!ta || !ta.isConnected) ta = this.root.querySelector('[data-sec]');
    if(!ta) return;
    const token = '[[' + name + ']]';
    const start = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const end = ta.selectionEnd == null ? ta.value.length : ta.selectionEnd;
    ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
    const pos = start + token.length;
    ta.focus();
    try{ ta.setSelectionRange(pos, pos); }catch(e){}
    this._lastSec = ta;
  }
  _onFile(e){
    const f = e.target.files && e.target.files[0];
    if(!f) return;
    const rd = new FileReader();
    rd.onload = () => { this.importJSON(String(rd.result)); };
    rd.readAsText(f);
    e.target.value = '';
  }

  /* ══════════════ 事件委托 ══════════════ */
  _onClick(e){
    if(e.target === this.el.wiki){ this.closeWiki(); return; }
    const el = e.target.closest('[data-act]');
    if(!el || !this.root.contains(el)) return;
    const act = el.dataset.act;
    switch(act){
      case 'card-close': this.closeCard(); break;
      case 'card-wiki': this.openWiki(this.cardId); break;
      case 'card-locate': {
        const p = this._get(this.cardId);
        if(p){ if(typeof this.opts.onLocate === 'function') this.opts.onLocate(this.getPlaces().find(x => x.id === p.id)); this.toast('已定位 · ' + p.name); }
        break;
      }
      case 'card-probe': {
        const pp = this._get(this.cardId);
        if(pp && typeof this.opts.onProbeHere === 'function') this.opts.onProbeHere(this.getPlaces().find(x => x.id === pp.id));
        break;
      }
      case 'card-edit': this._openEditor(this.cardId); break;
      case 'card-export': {
        const p = this._get(this.cardId);
        if(p){ this._download(p.id + '.json', JSON.stringify(p, null, 2)); this.toast('已导出 ' + p.id + '.json'); }
        break;
      }
      case 'crumb': {
        const id = el.dataset.id;
        if(this.wikiOpen) this._nav(id); else this.openWiki(id);
        break;
      }
      case 'wiki-close': this.closeWiki(); break;
      case 'wiki-back': this._back(); break;
      case 'side-toggle': this.el.side.classList.toggle('is-open'); break;
      case 'wl': {
        const id = el.dataset.id;
        if(!this.wikiOpen) this.openWiki(id); else this._nav(id);
        break;
      }
      case 'wl-new': this._openEditor(null, el.dataset.new || ''); break;
      case 'cap': this.filter = el.dataset.key || 'all'; this._renderTree(); break;
      case 'new-entry': this._openEditor(null, ''); break;
      case 'export-all': this._download('places_wiki.json', this.exportJSON()); this.toast('已导出 places_wiki.json（' + this.places.length + ' 条）'); break;
      case 'import': this.el.file.click(); break;
      case 'wiki-locate': {
        const p = this._get(this.wikiId);
        if(p){ if(typeof this.opts.onLocate === 'function') this.opts.onLocate(this.getPlaces().find(x => x.id === p.id)); }
        break;
      }
      case 'wiki-edit': this._openEditor(this.wikiId); break;
      case 'wiki-export': {
        const p = this._get(this.wikiId);
        if(p){ this._download(p.id + '.json', JSON.stringify(p, null, 2)); this.toast('已导出 ' + p.id + '.json'); }
        break;
      }
      case 'ed-save': this._saveEditor(); break;
      case 'ed-cancel': this._closeEditor(); break;
      case 'ed-del': this._deleteEditing(); break;
      case 'ed-addfact': {
        const wrap = this.root.querySelector('[data-role=factsEd]');
        if(wrap){ wrap.insertAdjacentHTML('beforeend', this._factRow({})); const rows = wrap.querySelectorAll('.pw-fact-row'); const last = rows[rows.length - 1]; last.scrollIntoView({ block: 'nearest' }); const k = last.querySelector('.pw-fr-k'); if(k) k.focus(); }
        break;
      }
      case 'ed-delfact': {
        const row = el.closest('.pw-fact-row');
        if(row) row.remove();
        break;
      }
      case 'ins-link': this._insertLink(el.dataset.name || ''); break;
      case 'toggle-link': el.classList.toggle('is-on'); break;
      case 'cf-ok': this._resolveConfirm(true); break;
      case 'cf-cancel': this._resolveConfirm(false); break;
    }
  }
}

/* 便于嵌入方与调试者直接取用 */

/* 便于嵌入方与调试者直接取用 */
if(typeof window !== 'undefined') window.PlaceWikiManager = PlaceWikiManager;
