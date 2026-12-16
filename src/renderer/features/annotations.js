/* ==========================================================================
   FolioPrism（棱阅）—— 文档原位高亮、批注卡片与右侧批注大纲（P0.1）
   ========================================================================== */

import {
  byId, onEl, onId, toggleCls, dataAttr, stopEv, preventEv,
  baseName, copyText, escapeHtml, toast,
} from '../core/dom.js';
import { api, apiPost } from '../core/api.js';
import { state, LS, actions } from '../core/state.js';
import { DOM_UI_CHROME_SELECTOR } from '../renderers/prose.js';
import { setRightPanelMode, openRightPanel, clearRightPanel, getRightPanelMode } from './right-panel.js';
import {
  createDocAnchorIndex, findNearestProseBlock, buildAnchorFromRange,
  resolveAnnotationRange, captureTranslationSnapshot, sortAnnotationsInReadingOrder,
} from './annotation-anchor.js';
import { copyAnnotationsMarkdown, downloadAnnotationsMarkdown } from './annotation-export.js';

const SUPPORTED_KINDS = new Set(['markdown', 'html', 'docx', 'pdf', 'epub']);
const ANNO_COLORS = ['anno-yellow', 'anno-green', 'anno-blue', 'anno-pink'];
const HIT_IGNORE_SELECTOR =
  'a, button, input, select, textarea, .pdf-flow-bar, .pdf-bar, ' +
  '.tts-block-btn, .pdf-block-trans-btn, .code-copy, ' + DOM_UI_CHROME_SELECTOR;

const anno = {
  filePath: '', docKind: '', isLocal: false, items: [],
  rangeMap: new Map(), anchorMetaMap: new Map(), blockToItems: new Map(), activeId: '',
  pendingBuilt: null, pendingRect: null, cardMode: '', cardColor: 'anno-yellow',
  editingId: '', outlineCollapsed: false, loadSeq: 0, outlineRaf: 0, ui: null, initialized: false,
};
const hlPool = new Map();
let persistInFlight = null, persistDirty = false, persistTarget = null;

const hasHighlightApi = () => typeof CSS !== 'undefined' && Boolean(CSS?.highlights) && typeof Highlight !== 'undefined';
const canMutateHl = () => typeof Highlight !== 'undefined' && typeof Highlight.prototype?.clear === 'function' && typeof Highlight.prototype?.add === 'function';
const safeColor = (c) => (ANNO_COLORS.includes(c) ? c : 'anno-yellow');
const localKey = (fp = anno.filePath) => ((LS?.annotations) || 'media-reader/annotations') + ':' + (baseName(fp) || fp || 'local');
const getSel = () => (typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null);

function formatLocLabel(a = {}) {
  const parts = [];
  if (a.page > 0) parts.push('第 ' + a.page + ' 页');
  if (a.headingText) parts.push(a.headingText);
  if (!parts.length) parts.push(Number.isFinite(a.blockIndex) ? '第 ' + (a.blockIndex + 1) + ' 段' : '正文');
  return parts.join(' · ');
}

function getRangeRect(range) {
  if (!range) return null;
  try {
    const valid = range.getClientRects && Array.from(range.getClientRects() || []).find((r) => r && (r.width > 0 || r.height > 0));
    if (valid) return valid;
    if (range.getBoundingClientRect) return range.getBoundingClientRect();
  } catch (_) {}
  return null;
}

function positionFloating(el, rect, preferAbove) {
  if (!el || !rect) return;
  const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200;
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
  const w = el.offsetWidth || 260, h = el.offsetHeight || 44;
  const left = Math.max(8, Math.min(rect.left + (rect.width || 0) / 2 - w / 2, vw - w - 8));
  let top = preferAbove ? rect.top - h - 10 : rect.bottom + 8;
  if (preferAbove && top < 8) top = Math.min(vh - h - 8, rect.bottom + 8);
  if (!preferAbove && top + h > vh - 8) top = Math.max(8, rect.top - h - 10);
  el.style.left = Math.round(left) + 'px';
  el.style.top = Math.round(top) + 'px';
}

function locateBlockEl(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  return el ? (el.closest?.('.pdf-flow-block') || findNearestProseBlock(el)) : null;
}

function indexItemBlock(item, blockEl) {
  if (!blockEl) return;
  let bucket = anno.blockToItems.get(blockEl);
  if (!bucket) { bucket = []; anno.blockToItems.set(blockEl, bucket); }
  if (!bucket.includes(item)) bucket.push(item);
}

function setHighlightRanges(name, ranges) {
  if (!hasHighlightApi()) return;
  if (!ranges.length) {
    try { CSS.highlights.delete(name); } catch (_) {}
    hlPool.get(name)?.clear?.();
    return;
  }
  try {
    if (canMutateHl()) {
      let hl = hlPool.get(name);
      if (!hl) { hl = new Highlight(); hlPool.set(name, hl); }
      hl.clear();
      for (const r of ranges) hl.add(r);
      if (!CSS.highlights.has(name)) CSS.highlights.set(name, hl);
    } else CSS.highlights.set(name, new Highlight(...ranges));
  } catch (_) {}
}

function paintActiveHighlight() {
  const r = anno.activeId ? anno.rangeMap.get(anno.activeId) : null;
  setHighlightRanges('anno-active', r ? [r] : []);
}

function paintHighlights() {
  if (!hasHighlightApi()) return;
  const byColor = new Map(ANNO_COLORS.map((c) => [c, []]));
  for (const item of anno.items) {
    const r = anno.rangeMap.get(item.id);
    if (r) byColor.get(safeColor(item.color)).push(r);
  }
  for (const [color, ranges] of byColor) setHighlightRanges(color, ranges);
  paintActiveHighlight();
}

function reanchorAll(incremental = false) {
  anno.blockToItems.clear();
  if (!anno.items.length || (anno.docKind === 'pdf' && !state.pdfFlow?.active)) {
    const hadAny = anno.rangeMap.size > 0 || anno.anchorMetaMap.size > 0;
    anno.rangeMap.clear();
    anno.anchorMetaMap.clear();
    return hadAny;
  }
  let docIndex = null, changed = false;
  for (const item of anno.items) {
    const prevRange = anno.rangeMap.get(item.id);
    const prevMeta = anno.anchorMetaMap.get(item.id);
    if (incremental && prevRange?.startContainer?.isConnected && prevRange?.endContainer?.isConnected && prevRange.toString() === item.quote) {
      indexItemBlock(item, prevMeta?.blockEl || locateBlockEl(prevRange.startContainer));
      continue;
    }
    docIndex ||= createDocAnchorIndex();
    const res = resolveAnnotationRange(item, docIndex);
    const blockEl = res.blockEl || (res.range ? locateBlockEl(res.range.startContainer) : null);
    anno.anchorMetaMap.set(item.id, { anchored: res.anchored, fallback: res.fallback, pendingLazy: Boolean(res.pendingLazy), blockEl });
    if (res.anchored && res.range) {
      anno.rangeMap.set(item.id, res.range);
      indexItemBlock(item, blockEl);
      changed = true;
    } else {
      if (prevRange || prevMeta?.anchored !== res.anchored || prevMeta?.pendingLazy !== Boolean(res.pendingLazy)) changed = true;
      anno.rangeMap.delete(item.id);
    }
  }
  return changed;
}

function sendPersist(snap, opts) {
  if (!snap) return Promise.resolve();
  if (snap.isLocal) {
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(localKey(snap.filePath), JSON.stringify(snap.items)); }
    catch (_) { toast('本地存储空间不足，无法保存批注', 'warn'); }
    return Promise.resolve();
  }
  return apiPost('/api/annotations', { path: snap.filePath, items: snap.items }, opts)
    .catch((e) => { if (!opts?.keepalive) toast('保存批注失败：' + (e?.message || '未知错误'), 'err'); });
}

function persistAnnotations() {
  if (!anno.filePath || !SUPPORTED_KINDS.has(anno.docKind)) return Promise.resolve();
  const snap = { filePath: anno.filePath, isLocal: anno.isLocal || state.isWebLocalFile, items: anno.items.slice() };
  if (snap.isLocal) return sendPersist(snap);
  persistTarget = snap;
  persistDirty = true;
  if (persistInFlight) return persistInFlight;
  persistInFlight = (async () => {
    while (persistDirty && persistTarget) { const cur = persistTarget; persistDirty = false; await sendPersist(cur); }
  })().finally(() => { persistInFlight = null; });
  return persistInFlight;
}

function flushAnnotationsKeepalive() {
  if ((!persistDirty && !persistInFlight) || !persistTarget || persistTarget.isLocal) return;
  const cur = persistTarget;
  persistDirty = false;
  sendPersist(cur, { keepalive: true });
}

function hideSelectionBar() {
  const bar = byId('selection-bar');
  if (bar) bar.hidden = true;
  state.selectionBarOpen = false;
}

function showSelectionBar(built, rect) {
  const bar = byId('selection-bar');
  anno.pendingBuilt = built;
  anno.pendingRect = rect;
  if (!bar) { state.selectionBarOpen = false; return; }
  bar.hidden = false;
  state.selectionBarOpen = true;
  actions.hideWordTip?.();
  const place = () => positionFloating(bar, rect, true);
  place();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(place);
}

function syncCardColorButtons(color) {
  byId('anno-card')?.querySelectorAll?.('[data-ac-color]').forEach((btn) => {
    toggleCls(btn, 'active', dataAttr(btn, 'acColor', 'data-ac-color') === color);
  });
}

function hideAnnoCard() {
  const card = byId('anno-card');
  if (card) card.hidden = true;
  anno.cardMode = '';
  anno.editingId = '';
}

function openAnnoCard({ mode, item, built, rect }) {
  const card = byId('anno-card');
  if (!card) return;
  anno.cardMode = mode;
  anno.cardColor = safeColor(item?.color);
  anno.editingId = item ? item.id : '';
  if (built) anno.pendingBuilt = built;

  const quoteEl = byId('ac-quote'), transEl = byId('ac-trans'), noteEl = byId('ac-note'), delBtn = byId('ac-delete');
  if (quoteEl) quoteEl.textContent = (item ? item.quote : built?.quote) || '';
  const transText = item ? (item.translation || '') : (built?.range ? captureTranslationSnapshot(built.range) : '');
  if (transEl) { transEl.textContent = transText; transEl.hidden = !transText; }
  if (noteEl) noteEl.value = item?.note || '';
  if (delBtn) delBtn.hidden = mode !== 'edit';

  syncCardColorButtons(anno.cardColor);
  card.hidden = false;
  const place = () => positionFloating(card, rect || anno.pendingRect, false);
  place();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(place);
  noteEl?.focus?.();
}

function createAnnotationFromBuilt(built, color, noteText) {
  if (!built) return null;
  const now = Date.now();
  const item = {
    id: 'anno-' + now + '-' + Math.random().toString(36).slice(2, 7),
    color: safeColor(color), quote: built.quote, note: String(noteText || '').trim(),
    translation: built.range ? captureTranslationSnapshot(built.range) : '',
    docKind: anno.docKind || 'markdown', anchor: built.anchor, createdAt: now, updatedAt: now,
  };
  anno.items.push(item);
  const blockEl = built.blockEl || locateBlockEl(built.range?.startContainer);
  if (built.range) { anno.rangeMap.set(item.id, built.range); indexItemBlock(item, blockEl); }
  anno.anchorMetaMap.set(item.id, { anchored: Boolean(built.range), fallback: false, pendingLazy: false, blockEl });
  anno.activeId = item.id;
  try { getSel()?.removeAllRanges?.(); } catch (_) {}
  hideSelectionBar();
  paintHighlights();
  renderOutline();
  persistAnnotations();
  actions.notifyOnboardingStep?.('highlight');
  return item;
}

function setActiveAnno(nextId) {
  const prevId = anno.activeId;
  anno.activeId = nextId || '';
  paintActiveHighlight();
  const list = anno.ui?.listEl;
  if (!list || prevId === anno.activeId) return;
  const esc = (s) => String(s).replace(/["\\]/g, '\\$&');
  if (prevId) toggleCls(list.querySelector('[data-anno-id="' + esc(prevId) + '"]'), 'active', false);
  if (anno.activeId) toggleCls(list.querySelector('[data-anno-id="' + esc(anno.activeId) + '"]'), 'active', true);
}

function ensureOutlineUi() {
  if (anno.ui || typeof document === 'undefined' || typeof document.createElement !== 'function') return anno.ui;
  const actionsEl = document.createElement('div');
  actionsEl.className = 'ao-actions';
  actionsEl.innerHTML =
    '<span id="ao-count" class="ao-count">0 条</span>' +
    '<button type="button" id="ao-copy-md" class="btn btn-mini" title="复制批注 Markdown">复制</button>' +
    '<button type="button" id="ao-export-md" class="btn btn-mini" title="导出 .md 文件">导出 .md</button>';

  const bodyEl = document.createElement('div');
  bodyEl.className = 'ao-wrap';
  bodyEl.innerHTML =
    '<div class="ao-head"><button type="button" id="ao-collapse-btn" class="btn btn-mini ao-collapse-btn" aria-expanded="true">▾ 批注大纲</button></div>' +
    '<div id="ao-list" class="ao-list"></div>';

  const countEl = actionsEl.querySelector('#ao-count');
  const collapseBtn = bodyEl.querySelector('#ao-collapse-btn');
  const listEl = bodyEl.querySelector('#ao-list');
  const exportOpts = () => ({ filePath: anno.filePath, docKind: anno.docKind, items: anno.items, rangeMap: anno.rangeMap });
  onEl(actionsEl.querySelector('#ao-copy-md'), 'click', () => copyAnnotationsMarkdown(exportOpts()));
  onEl(actionsEl.querySelector('#ao-export-md'), 'click', () => downloadAnnotationsMarkdown(exportOpts()));
  onEl(collapseBtn, 'click', () => {
    anno.outlineCollapsed = !anno.outlineCollapsed;
    if (listEl) listEl.hidden = anno.outlineCollapsed;
    collapseBtn.textContent = (anno.outlineCollapsed ? '▸ ' : '▾ ') + '批注大纲';
    collapseBtn.setAttribute?.('aria-expanded', anno.outlineCollapsed ? 'false' : 'true');
  });
  onEl(listEl, 'click', (e) => {
    const t = e?.target;
    if (t?.closest?.('.ao-switch-flow')) { state.pdfFlow?.toggle?.(true); return; }
    const id = dataAttr(t?.closest?.('[data-anno-id]'), 'annoId', 'data-anno-id');
    const item = id && anno.items.find((x) => x.id === id);
    if (item) jumpToAnnotation(item);
  });
  return (anno.ui = { actionsEl, bodyEl, countEl, collapseBtn, listEl });
}

async function jumpToAnnotation(item) {
  if (!item) return;
  actions.pushJumpPoint?.('批注跳转');
  let needSync = false;
  if (anno.docKind === 'pdf' && state.pdfFlow && !state.pdfFlow.active && typeof state.pdfFlow.toggle === 'function') {
    await state.pdfFlow.toggle(true);
    needSync = true;
  }
  if (anno.docKind === 'pdf' && item.anchor?.page > 0 && !anno.rangeMap.get(item.id) && typeof state.pdfFlow?.goToPage === 'function') {
    await Promise.resolve(state.pdfFlow.goToPage(item.anchor.page));
    needSync = true;
  }
  if (anno.docKind === 'pdf' && state.pdfFlow?.view === 'zh') state.pdfFlow.setView?.('dual');
  else if (anno.docKind !== 'pdf' && document?.body?.classList?.contains('trans-zh')) actions.setBilingualMode?.('dual');

  if (needSync) { anno.activeId = item.id; reanchorAll(); paintHighlights(); renderOutline(); }
  else setActiveAnno(item.id);
  const range = anno.rangeMap.get(item.id);
  if (!range) { toast('该批注已脱锚，原文可能已被修改或移除', 'warn'); return; }
  const node = range.startContainer;
  (node?.nodeType === 1 ? node : node?.parentElement)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
}

function renderOutline() {
  if (anno.outlineRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(anno.outlineRaf); anno.outlineRaf = 0; }
  const ui = ensureOutlineUi();
  if (!ui) return;
  const waitingPdfFlow = anno.docKind === 'pdf' && !state.pdfFlow?.active;
  const ordered = sortAnnotationsInReadingOrder(anno.items, anno.rangeMap);
  if (ui.countEl) ui.countEl.textContent = ordered.length + ' 条';
  if (getRightPanelMode() === 'annotations') {
    const rpBtn = byId('btn-right-panel');
    if (rpBtn) rpBtn.textContent = ordered.length > 0 ? '批注 (' + ordered.length + ')' : '批注';
  }
  if (!ui.listEl) return;

  const parts = [];
  if (waitingPdfFlow) {
    parts.push('<div class="ao-pdf-hint"><span>当前为原版 PDF 视图，切到「流式阅读」可划词高亮与批注；点击下方条目将自动切换并定位。</span><button type="button" class="btn btn-mini ao-switch-flow">切到流式阅读</button></div>');
  }
  if (!ordered.length) {
    parts.push('<div class="ao-empty">' + (waitingPdfFlow ? '暂无批注，点击上方按钮切到流式阅读即可开始高亮' : '划词选中文本即可添加高亮与批注') + '</div>');
  } else {
    for (const item of ordered) {
      const meta = anno.anchorMetaMap.get(item.id);
      const isUnanchored = !waitingPdfFlow && (!meta || (!meta.anchored && !meta.pendingLazy));
      const cls = 'ao-item' + (item.id === anno.activeId ? ' active' : '') + (isUnanchored ? ' unanchored' : '');
      const tr = String(item.translation || '').slice(0, 100), note = String(item.note || '').slice(0, 140);
      parts.push(
        `<button type="button" class="${cls}" data-anno-id="${escapeHtml(item.id)}">` +
        `<div class="ao-item-head"><span class="ao-dot ${escapeHtml(safeColor(item.color))}"></span>` +
        `<span class="ao-loc">${escapeHtml(formatLocLabel(item.anchor))}</span>` +
        (isUnanchored ? '<span class="ao-badge-unanchored">已脱锚</span>' : '') + '</div>' +
        `<div class="ao-quote">${escapeHtml(String(item.quote || '').slice(0, 140))}</div>` +
        (tr ? `<div class="ao-trans">${escapeHtml(tr)}</div>` : '') +
        (note ? `<div class="ao-note">${escapeHtml(note)}</div>` : '') + '</button>'
      );
    }
  }
  ui.listEl.innerHTML = parts.join('');
}

function scheduleOutlineRender() {
  if (typeof requestAnimationFrame !== 'function') { renderOutline(); return; }
  if (anno.outlineRaf) return;
  anno.outlineRaf = requestAnimationFrame(() => { anno.outlineRaf = 0; renderOutline(); });
}

function handleSelectionCheck(e) {
  const target = e?.target?.nodeType === 3 ? e.target.parentElement : e?.target;
  if (actions.isWordTipDragging?.() || target?.closest?.('#word-tip')) { hideSelectionBar(); return; }
  if (!SUPPORTED_KINDS.has(anno.docKind) || (anno.docKind === 'pdf' && !state.pdfFlow?.active)) { hideSelectionBar(); return; }
  const sel = getSel();
  if (!sel || sel.isCollapsed || !sel.rangeCount) { hideSelectionBar(); return; }
  let rawRange = null;
  try { rawRange = sel.getRangeAt(0); } catch (_) {}
  const elOf = (n) => (n?.nodeType === 1 ? n : n?.parentElement);
  if (elOf(rawRange?.startContainer)?.closest?.('#word-tip') || elOf(rawRange?.endContainer)?.closest?.('#word-tip')) { hideSelectionBar(); return; }
  const built = rawRange ? buildAnchorFromRange(rawRange) : null;
  const rect = built && (getRangeRect(built.range) || getRangeRect(rawRange));
  if (!built || !rect || (!rect.width && !rect.height)) { hideSelectionBar(); return; }
  showSelectionBar(built, rect);
}

function pointInRange(range, x, y) {
  if (!range) return null;
  let rects = [];
  try {
    if (range.getClientRects) rects = Array.from(range.getClientRects() || []);
    else if (range.getBoundingClientRect) { const br = range.getBoundingClientRect(); if (br) rects = [br]; }
  } catch (_) {}
  return rects.find((r) => r && (r.width || r.height) && x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) || null;
}

function handleContentClick(e) {
  if (!SUPPORTED_KINDS.has(anno.docKind) || (anno.docKind === 'pdf' && !state.pdfFlow?.active) || !anno.items.length) return;
  if (getSel()?.isCollapsed === false) return;
  const t = e?.target;
  if (t?.closest?.(HIT_IGNORE_SELECTOR)) return;
  let candidates = anno.items;
  if (anno.blockToItems.size && typeof t?.closest === 'function') {
    const blk = locateBlockEl(t);
    candidates = blk ? (anno.blockToItems.get(blk) || []) : [];
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    const item = candidates[i];
    const hitRect = pointInRange(anno.rangeMap.get(item.id), e.clientX, e.clientY);
    if (!hitRect) continue;
    setActiveAnno(item.id);
    openAnnoCard({ mode: 'edit', item, rect: hitRect });
    return;
  }
}

function saveAnnoCard() {
  const noteText = String(byId('ac-note')?.value || '').trim();
  if (anno.cardMode === 'create') {
    const built = anno.pendingBuilt;
    hideAnnoCard();
    if (built) createAnnotationFromBuilt(built, anno.cardColor, noteText);
    return;
  }
  if (anno.cardMode === 'edit' && anno.editingId) {
    const item = anno.items.find((x) => x.id === anno.editingId);
    if (item) { item.color = safeColor(anno.cardColor); item.note = noteText; item.updatedAt = Date.now(); }
    hideAnnoCard(); paintHighlights(); renderOutline(); persistAnnotations();
  }
}

function deleteActiveAnno() {
  const idx = anno.editingId ? anno.items.findIndex((x) => x.id === anno.editingId) : -1;
  if (idx >= 0) {
    const [removed] = anno.items.splice(idx, 1);
    const blk = anno.anchorMetaMap.get(removed.id)?.blockEl;
    if (blk) {
      const bucket = anno.blockToItems.get(blk);
      if (bucket) { const bi = bucket.indexOf(removed); if (bi >= 0) bucket.splice(bi, 1); if (!bucket.length) anno.blockToItems.delete(blk); }
    }
    anno.rangeMap.delete(removed.id);
    anno.anchorMetaMap.delete(removed.id);
    if (anno.activeId === removed.id) anno.activeId = '';
  }
  hideAnnoCard(); paintHighlights(); renderOutline(); persistAnnotations();
}

function bindOverlayEvents() {
  const bar = byId('selection-bar');
  // 防止点击悬浮条按钮时浏览器先触发 selectionchange 折叠选区导致悬浮条被隐藏、按钮 click 丢失
  onEl(bar, 'mousedown', preventEv);
  onEl(bar, 'click', (e) => {
    const btn = e?.target?.closest?.('[data-anno-color]');
    if (!btn) return;
    stopEv(e);
    if (anno.pendingBuilt) createAnnotationFromBuilt(anno.pendingBuilt, dataAttr(btn, 'annoColor', 'data-anno-color') || 'anno-yellow', '');
  });
  onId('sb-note', 'click', () => { const b = anno.pendingBuilt, r = anno.pendingRect; hideSelectionBar(); if (b) openAnnoCard({ mode: 'create', built: b, rect: r }); });
  onId('sb-lookup', 'click', () => { const b = anno.pendingBuilt, r = anno.pendingRect; hideSelectionBar(); if (b) actions.lookupSelection?.(b.quote, r); });
  onId('sb-speak', 'click', () => { const b = anno.pendingBuilt; hideSelectionBar(); if (b) actions.speakOne?.(b.quote); });
  onId('sb-copy', 'click', () => { const b = anno.pendingBuilt; hideSelectionBar(); if (b) copyText(b.quote, '已复制选中内容', '复制失败'); });

  onEl(byId('anno-card'), 'click', (e) => {
    const btn = e?.target?.closest?.('[data-ac-color]');
    const c = dataAttr(btn, 'acColor', 'data-ac-color');
    if (ANNO_COLORS.includes(c)) { anno.cardColor = c; syncCardColorButtons(c); }
  });
  onId('ac-save', 'click', saveAnnoCard);
  onId('ac-delete', 'click', deleteActiveAnno);
  onId('ac-cancel', 'click', hideAnnoCard);
  onId('ac-close', 'click', hideAnnoCard);
  onId('ac-note', 'keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { preventEv(e); saveAnnoCard(); } });
}

export function initAnnotations() {
  if (anno.initialized) return;
  anno.initialized = true;
  ensureOutlineUi();
  bindOverlayEvents();
  const content = byId('content');
  onEl(content, 'mouseup', handleSelectionCheck);
  onEl(content, 'keyup', handleSelectionCheck);
  onEl(content, 'click', handleContentClick);
  if (typeof document !== 'undefined') {
    onEl(document, 'mousedown', (e) => {
      const t = e?.target;
      if (!t?.closest?.('#selection-bar')) hideSelectionBar();
      if (!t?.closest?.('#anno-card') && !t?.closest?.('#selection-bar')) hideAnnoCard();
    });
    onEl(document, 'selectionchange', () => { if (state.selectionBarOpen && (!getSel() || getSel().isCollapsed)) hideSelectionBar(); });
    onEl(document, 'keydown', (e) => { if (e?.key === 'Escape') { hideSelectionBar(); hideAnnoCard(); } });
  }
  if (typeof window !== 'undefined') {
    onEl(window, 'scroll', hideSelectionBar, { passive: true });
    onEl(window, 'beforeunload', flushAnnotationsKeepalive);
  }
}

function resetDocState(filePath, docKind, isLocal) {
  if (anno.outlineRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(anno.outlineRaf); anno.outlineRaf = 0; }
  anno.filePath = filePath || ''; anno.docKind = docKind || ''; anno.isLocal = Boolean(isLocal);
  anno.items = []; anno.rangeMap.clear(); anno.anchorMetaMap.clear(); anno.blockToItems.clear();
  anno.activeId = ''; anno.pendingBuilt = null;
  hideSelectionBar(); hideAnnoCard(); paintHighlights();
}

export function onDocContentMutated() {
  if (!SUPPORTED_KINDS.has(anno.docKind)) return;
  if (state.selectionBarOpen) hideSelectionBar();
  if (!anno.items.length) return;
  if (reanchorAll(true)) { paintHighlights(); scheduleOutlineRender(); }
}

export function openAnnotationOutline() {
  if (!SUPPORTED_KINDS.has(anno.docKind)) return false;
  const ui = ensureOutlineUi();
  if (ui) setRightPanelMode('annotations', { title: '批注大纲', buttonLabel: '批注', actionsEl: ui.actionsEl, bodyEl: ui.bodyEl, open: true });
  renderOutline();
  return openRightPanel();
}

export function clearAnnotationsView() {
  anno.loadSeq++;
  resetDocState('', '', false);
  clearRightPanel('annotations');
}

export async function loadAnnotationsForDoc({ filePath, docKind, isLocal } = {}) {
  const seq = ++anno.loadSeq;
  resetDocState(filePath, docKind, isLocal || state.isWebLocalFile);
  if (!anno.filePath || !SUPPORTED_KINDS.has(anno.docKind)) { clearRightPanel('annotations'); return []; }
  const ui = ensureOutlineUi();
  if (ui) setRightPanelMode('annotations', { title: '批注大纲', buttonLabel: '批注', actionsEl: ui.actionsEl, bodyEl: ui.bodyEl, open: false });
  renderOutline();

  let loaded = [];
  if (anno.isLocal) {
    try {
      const parsed = typeof localStorage !== 'undefined' ? JSON.parse(localStorage.getItem(localKey()) || '[]') : [];
      if (Array.isArray(parsed)) loaded = parsed;
    } catch (_) {}
  } else {
    try {
      const res = await api('/api/annotations', { path: anno.filePath });
      if (seq !== anno.loadSeq || anno.filePath !== filePath) return [];
      if (Array.isArray(res?.items)) loaded = res.items;
    } catch (_) { if (seq !== anno.loadSeq) return []; }
  }
  if (seq !== anno.loadSeq || anno.filePath !== filePath) return [];
  anno.items = loaded;
  reanchorAll();
  paintHighlights();
  renderOutline();
  if (anno.items.length > 0) openRightPanel();
  return anno.items;
}
