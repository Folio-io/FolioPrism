/* ==========================================================================
   FolioPrism（棱阅）—— 文档原位高亮、批注卡片与右侧批注大纲（P0.1）
   ========================================================================== */

import { $, baseName, escapeHtml, toast } from '../core/dom.js';
import { api, apiPost } from '../core/api.js';
import { state, LS, actions } from '../core/state.js';
import { DOM_UI_CHROME_SELECTOR } from '../renderers/prose.js';
import { setRightPanelMode, openRightPanel, clearRightPanel, getRightPanelMode } from './right-panel.js';
import {
  buildAnchorFromRange, resolveAnnotationRange,
  captureTranslationSnapshot, sortAnnotationsInReadingOrder,
} from './annotation-anchor.js';
import { copyAnnotationsMarkdown, downloadAnnotationsMarkdown } from './annotation-export.js';

const SUPPORTED_KINDS = new Set(['markdown', 'html', 'docx', 'pdf']);
const ANNO_COLORS = ['anno-yellow', 'anno-green', 'anno-blue', 'anno-pink'];
const HIT_IGNORE_SELECTOR =
  'a, button, input, select, textarea, .pdf-flow-bar, .pdf-bar, ' +
  '.tts-block-btn, .pdf-block-trans-btn, .code-copy, ' + DOM_UI_CHROME_SELECTOR;

const anno = {
  filePath: '', docKind: '', isLocal: false, items: [],
  rangeMap: new Map(), anchorMetaMap: new Map(), activeId: '',
  pendingBuilt: null, pendingRect: null, cardMode: '', cardColor: 'anno-yellow',
  editingId: '', outlineCollapsed: false, loadSeq: 0, ui: null, initialized: false,
};

function byId(id) {
  if (typeof document === 'undefined') return null;
  if (typeof document.getElementById === 'function') return document.getElementById(id);
  const el = $('#' + id);
  return el && el.id === id ? el : null;
}

const onClick = (id, fn) => { const el = byId(id); if (el && el.addEventListener) el.addEventListener('click', fn); };
const hasHighlightApi = () => typeof CSS !== 'undefined' && CSS && CSS.highlights && typeof Highlight !== 'undefined';

function localKey() {
  const prefix = (LS && LS.annotations) || 'media-reader/annotations';
  return prefix + ':' + (baseName(anno.filePath) || anno.filePath || 'local');
}

function formatLocLabel(anchor) {
  const a = anchor || {};
  const parts = [];
  if (a.page && a.page > 0) parts.push('第 ' + a.page + ' 页');
  if (a.headingText) parts.push(a.headingText);
  if (!parts.length) parts.push(Number.isFinite(a.blockIndex) ? '第 ' + (a.blockIndex + 1) + ' 段' : '正文');
  return parts.join(' · ');
}

function getRangeRect(range) {
  if (!range) return null;
  try {
    if (typeof range.getClientRects === 'function') {
      const valid = Array.from(range.getClientRects() || []).find((r) => r && (r.width > 0 || r.height > 0));
      if (valid) return valid;
    }
    if (typeof range.getBoundingClientRect === 'function') return range.getBoundingClientRect();
  } catch (_) { /* ignore */ }
  return null;
}

function positionFloating(el, rect, preferAbove) {
  if (!el || !rect) return;
  const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200;
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
  const w = el.offsetWidth || 260;
  const h = el.offsetHeight || 44;
  const left = Math.max(8, Math.min(rect.left + (rect.width || 0) / 2 - w / 2, vw - w - 8));
  let top = preferAbove ? rect.top - h - 10 : rect.bottom + 8;
  if (preferAbove && top < 8) top = Math.min(vh - h - 8, rect.bottom + 8);
  if (!preferAbove && top + h > vh - 8) top = Math.max(8, rect.top - h - 10);
  el.style.left = Math.round(left) + 'px';
  el.style.top = Math.round(top) + 'px';
}

function paintHighlights() {
  if (!hasHighlightApi()) return;
  for (const name of [...ANNO_COLORS, 'anno-active']) {
    try { CSS.highlights.delete(name); } catch (_) { /* ignore */ }
  }
  const byColor = new Map(ANNO_COLORS.map((c) => [c, []]));
  for (const item of anno.items) {
    const r = anno.rangeMap.get(item.id);
    if (!r) continue;
    byColor.get(ANNO_COLORS.includes(item.color) ? item.color : 'anno-yellow').push(r);
  }
  for (const [color, ranges] of byColor.entries()) {
    if (!ranges.length) continue;
    try { CSS.highlights.set(color, new Highlight(...ranges)); } catch (_) { /* ignore */ }
  }
  if (anno.activeId && anno.rangeMap.has(anno.activeId)) {
    try { CSS.highlights.set('anno-active', new Highlight(anno.rangeMap.get(anno.activeId))); } catch (_) { /* ignore */ }
  }
}

function reanchorAll() {
  anno.rangeMap.clear();
  anno.anchorMetaMap.clear();
  if (!anno.items.length) return;
  if (anno.docKind === 'pdf' && !(state.pdfFlow && state.pdfFlow.active)) return;
  for (const item of anno.items) {
    const res = resolveAnnotationRange(item);
    anno.anchorMetaMap.set(item.id, { anchored: res.anchored, fallback: res.fallback });
    if (res.anchored && res.range) anno.rangeMap.set(item.id, res.range);
  }
}

async function persistAnnotations() {
  if (!anno.filePath || !SUPPORTED_KINDS.has(anno.docKind)) return;
  const payload = anno.items.slice();
  if (anno.isLocal || state.isWebLocalFile) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(localKey(), JSON.stringify(payload));
    } catch (_) { toast('本地存储空间不足，无法保存批注', 'warn'); }
    return;
  }
  try {
    await apiPost('/api/annotations', { path: anno.filePath, items: payload });
  } catch (e) {
    toast('保存批注失败：' + ((e && e.message) || '未知错误'), 'err');
  }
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
  if (typeof actions.hideWordTip === 'function') actions.hideWordTip();
  const place = () => positionFloating(bar, rect, true);
  place();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(place);
}

function syncCardColorButtons(color) {
  const card = byId('anno-card');
  if (!card || typeof card.querySelectorAll !== 'function') return;
  card.querySelectorAll('[data-ac-color]').forEach((btn) => {
    const c = btn.getAttribute ? btn.getAttribute('data-ac-color') : (btn.dataset && btn.dataset.acColor);
    if (btn.classList) btn.classList.toggle('active', c === color);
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
  anno.cardColor = (item && ANNO_COLORS.includes(item.color)) ? item.color : 'anno-yellow';
  anno.editingId = item ? item.id : '';
  if (built) anno.pendingBuilt = built;

  const quoteEl = byId('ac-quote');
  if (quoteEl) quoteEl.textContent = (item ? item.quote : (built && built.quote)) || '';
  const transEl = byId('ac-trans');
  const transText = item ? (item.translation || '') : (built && built.range ? captureTranslationSnapshot(built.range) : '');
  if (transEl) { transEl.textContent = transText; transEl.hidden = !transText; }
  const noteEl = byId('ac-note');
  if (noteEl) noteEl.value = (item && item.note) || '';
  const delBtn = byId('ac-delete');
  if (delBtn) delBtn.hidden = mode !== 'edit';

  syncCardColorButtons(anno.cardColor);
  card.hidden = false;
  const place = () => positionFloating(card, rect || anno.pendingRect, false);
  place();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(place);
  if (noteEl && typeof noteEl.focus === 'function') noteEl.focus();
}

function clearBrowserSelection() {
  try {
    const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (sel && typeof sel.removeAllRanges === 'function') sel.removeAllRanges();
  } catch (_) { /* ignore */ }
}

function createAnnotationFromBuilt(built, color, noteText) {
  if (!built) return null;
  const now = Date.now();
  const item = {
    id: 'anno-' + now + '-' + Math.random().toString(36).slice(2, 7),
    color: ANNO_COLORS.includes(color) ? color : 'anno-yellow',
    quote: built.quote,
    note: String(noteText || '').trim(),
    translation: built.range ? captureTranslationSnapshot(built.range) : '',
    docKind: anno.docKind || 'markdown',
    anchor: built.anchor,
    createdAt: now,
    updatedAt: now,
  };
  anno.items.push(item);
  if (built.range) anno.rangeMap.set(item.id, built.range);
  anno.anchorMetaMap.set(item.id, { anchored: Boolean(built.range), fallback: false });
  anno.activeId = item.id;
  clearBrowserSelection();
  hideSelectionBar();
  paintHighlights();
  renderOutline();
  persistAnnotations();
  if (typeof actions.notifyOnboardingStep === 'function') actions.notifyOnboardingStep('highlight');
  return item;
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
  const copyBtn = actionsEl.querySelector('#ao-copy-md');
  const exportBtn = actionsEl.querySelector('#ao-export-md');
  const collapseBtn = bodyEl.querySelector('#ao-collapse-btn');
  const listEl = bodyEl.querySelector('#ao-list');

  if (copyBtn) copyBtn.addEventListener('click', () => copyAnnotationsMarkdown({ filePath: anno.filePath, docKind: anno.docKind, items: anno.items, rangeMap: anno.rangeMap }));
  if (exportBtn) exportBtn.addEventListener('click', () => downloadAnnotationsMarkdown({ filePath: anno.filePath, docKind: anno.docKind, items: anno.items, rangeMap: anno.rangeMap }));
  if (collapseBtn && listEl) {
    collapseBtn.addEventListener('click', () => {
      anno.outlineCollapsed = !anno.outlineCollapsed;
      listEl.hidden = anno.outlineCollapsed;
      collapseBtn.textContent = (anno.outlineCollapsed ? '▸ ' : '▾ ') + '批注大纲';
      if (collapseBtn.setAttribute) collapseBtn.setAttribute('aria-expanded', anno.outlineCollapsed ? 'false' : 'true');
    });
  }
  anno.ui = { actionsEl, bodyEl, countEl, collapseBtn, listEl };
  return anno.ui;
}

async function jumpToAnnotation(item) {
  if (!item) return;
  if (typeof actions.pushJumpPoint === 'function') actions.pushJumpPoint('批注跳转');
  anno.activeId = item.id;

  if (anno.docKind === 'pdf' && state.pdfFlow && !state.pdfFlow.active && typeof state.pdfFlow.toggle === 'function') {
    await state.pdfFlow.toggle(true);
    reanchorAll();
  }
  if (anno.docKind === 'pdf' && state.pdfFlow && state.pdfFlow.view === 'zh' && typeof state.pdfFlow.setView === 'function') {
    state.pdfFlow.setView('dual');
  } else if (
    anno.docKind !== 'pdf' && typeof document !== 'undefined' && document.body &&
    document.body.classList && document.body.classList.contains('trans-zh') && typeof actions.setBilingualMode === 'function'
  ) {
    actions.setBilingualMode('dual');
  }

  paintHighlights();
  renderOutline();
  const range = anno.rangeMap.get(item.id);
  if (!range) { toast('该批注已脱锚，原文可能已被修改或移除', 'warn'); return; }
  const node = range.startContainer;
  const el = node && node.nodeType === 1 ? node : (node && node.parentElement);
  if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderOutline() {
  const ui = ensureOutlineUi();
  if (!ui) return;
  const waitingPdfFlow = anno.docKind === 'pdf' && !(state.pdfFlow && state.pdfFlow.active);
  const ordered = sortAnnotationsInReadingOrder(anno.items, anno.rangeMap);
  if (ui.countEl) ui.countEl.textContent = ordered.length + ' 条';
  if (getRightPanelMode() === 'annotations') {
    const rpBtn = byId('btn-right-panel');
    if (rpBtn) rpBtn.textContent = ordered.length > 0 ? '批注 (' + ordered.length + ')' : '批注';
  }
  if (!ui.listEl) return;

  ui.listEl.innerHTML = '';
  if (waitingPdfFlow) {
    const hint = document.createElement('div');
    hint.className = 'ao-pdf-hint';
    hint.innerHTML =
      '<span>当前为原版 PDF 视图，切到「流式阅读」可划词高亮与批注；点击下方条目将自动切换并定位。</span>' +
      '<button type="button" class="btn btn-mini ao-switch-flow">切到流式阅读</button>';
    const sw = hint.querySelector('.ao-switch-flow');
    if (sw && sw.addEventListener) {
      sw.addEventListener('click', () => {
        if (state.pdfFlow && typeof state.pdfFlow.toggle === 'function') state.pdfFlow.toggle(true);
      });
    }
    ui.listEl.appendChild(hint);
  }
  if (!ordered.length) {
    const empty = document.createElement('div');
    empty.className = 'ao-empty';
    empty.textContent = waitingPdfFlow ? '暂无批注，点击上方按钮切到流式阅读即可开始高亮' : '划词选中文本即可添加高亮与批注';
    ui.listEl.appendChild(empty);
    return;
  }
  for (const item of ordered) {
    const meta = anno.anchorMetaMap.get(item.id);
    const isUnanchored = !waitingPdfFlow && (!meta || !meta.anchored);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ao-item' + (item.id === anno.activeId ? ' active' : '') + (isUnanchored ? ' unanchored' : '');
    if (btn.dataset) btn.dataset.annoId = item.id;

    const colorCls = ANNO_COLORS.includes(item.color) ? item.color : 'anno-yellow';
    const quoteShort = String(item.quote || '').slice(0, 140);
    const transShort = String(item.translation || '').slice(0, 100);
    const noteShort = String(item.note || '').slice(0, 140);
    btn.innerHTML =
      '<div class="ao-item-head"><span class="ao-dot ' + escapeHtml(colorCls) + '"></span>' +
      '<span class="ao-loc">' + escapeHtml(formatLocLabel(item.anchor)) + '</span>' +
      (isUnanchored ? '<span class="ao-badge-unanchored">已脱锚</span>' : '') + '</div>' +
      '<div class="ao-quote">' + escapeHtml(quoteShort) + '</div>' +
      (transShort ? '<div class="ao-trans">' + escapeHtml(transShort) + '</div>' : '') +
      (noteShort ? '<div class="ao-note">' + escapeHtml(noteShort) + '</div>' : '');
    btn.addEventListener('click', () => jumpToAnnotation(item));
    ui.listEl.appendChild(btn);
  }
}

function handleSelectionCheck(e) {
  if (typeof actions.isWordTipDragging === 'function' && actions.isWordTipDragging()) {
    hideSelectionBar();
    return;
  }
  const target = e && e.target ? (e.target.nodeType === 3 ? e.target.parentElement : e.target) : null;
  if (target && typeof target.closest === 'function' && target.closest('#word-tip')) {
    hideSelectionBar();
    return;
  }
  if (!SUPPORTED_KINDS.has(anno.docKind)) { hideSelectionBar(); return; }
  if (anno.docKind === 'pdf' && !(state.pdfFlow && state.pdfFlow.active)) { hideSelectionBar(); return; }
  const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || !sel.rangeCount) { hideSelectionBar(); return; }
  let rawRange = null;
  try { rawRange = sel.getRangeAt(0); } catch (_) { rawRange = null; }
  const startEl = rawRange && rawRange.startContainer
    ? (rawRange.startContainer.nodeType === 1 ? rawRange.startContainer : rawRange.startContainer.parentElement)
    : null;
  const endEl = rawRange && rawRange.endContainer
    ? (rawRange.endContainer.nodeType === 1 ? rawRange.endContainer : rawRange.endContainer.parentElement)
    : null;
  if ((startEl && startEl.closest && startEl.closest('#word-tip')) ||
      (endEl && endEl.closest && endEl.closest('#word-tip'))) {
    hideSelectionBar();
    return;
  }
  const built = rawRange ? buildAnchorFromRange(rawRange) : null;
  if (!built) { hideSelectionBar(); return; }
  const rect = getRangeRect(built.range) || getRangeRect(rawRange);
  if (!rect || (!rect.width && !rect.height)) { hideSelectionBar(); return; }
  showSelectionBar(built, rect);
}

function pointInRange(range, x, y) {
  if (!range) return null;
  let rects = [];
  try {
    if (typeof range.getClientRects === 'function') rects = Array.from(range.getClientRects() || []);
    else if (typeof range.getBoundingClientRect === 'function') { const br = range.getBoundingClientRect(); if (br) rects = [br]; }
  } catch (_) { rects = []; }
  for (const r of rects) {
    if (r && (r.width || r.height) && x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) return r;
  }
  return null;
}

function handleContentClick(e) {
  if (!SUPPORTED_KINDS.has(anno.docKind)) return;
  if (anno.docKind === 'pdf' && !(state.pdfFlow && state.pdfFlow.active)) return;
  const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (sel && sel.isCollapsed === false) return;
  const t = e && e.target;
  if (t && typeof t.closest === 'function' && t.closest(HIT_IGNORE_SELECTOR)) return;
  for (let i = anno.items.length - 1; i >= 0; i--) {
    const item = anno.items[i];
    const hitRect = pointInRange(anno.rangeMap.get(item.id), e.clientX, e.clientY);
    if (!hitRect) continue;
    anno.activeId = item.id;
    paintHighlights();
    renderOutline();
    openAnnoCard({ mode: 'edit', item, rect: hitRect });
    return;
  }
}

async function copyPlainText(text) {
  const s = String(text || '');
  if (!s) return;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(s);
    } else if (typeof document !== 'undefined' && document.body) {
      const ta = document.createElement('textarea');
      ta.value = s; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand && document.execCommand('copy');
      ta.remove();
    }
    toast('已复制选中内容');
  } catch (_) { toast('复制失败', 'warn'); }
}

function saveAnnoCard() {
  const noteEl = byId('ac-note');
  const noteText = noteEl ? String(noteEl.value || '').trim() : '';
  if (anno.cardMode === 'create') {
    const built = anno.pendingBuilt;
    hideAnnoCard();
    if (built) createAnnotationFromBuilt(built, anno.cardColor, noteText);
    return;
  }
  if (anno.cardMode === 'edit' && anno.editingId) {
    const item = anno.items.find((x) => x.id === anno.editingId);
    if (item) {
      item.color = ANNO_COLORS.includes(anno.cardColor) ? anno.cardColor : 'anno-yellow';
      item.note = noteText;
      item.updatedAt = Date.now();
    }
    hideAnnoCard(); paintHighlights(); renderOutline(); persistAnnotations();
  }
}

function deleteActiveAnno() {
  if (!anno.editingId) return;
  const idx = anno.items.findIndex((x) => x.id === anno.editingId);
  if (idx >= 0) {
    const [removed] = anno.items.splice(idx, 1);
    anno.rangeMap.delete(removed.id);
    anno.anchorMetaMap.delete(removed.id);
    if (anno.activeId === removed.id) anno.activeId = '';
  }
  hideAnnoCard(); paintHighlights(); renderOutline(); persistAnnotations();
}

function bindOverlayEvents() {
  const bar = byId('selection-bar');
  if (bar && bar.addEventListener) {
    // 防止点击悬浮条按钮时浏览器先触发 selectionchange 折叠选区导致悬浮条被隐藏、按钮 click 丢失
    bar.addEventListener('mousedown', (e) => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
    });
  }
  if (bar && bar.querySelectorAll) {
    bar.querySelectorAll('[data-anno-color]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        if (e && e.stopPropagation) e.stopPropagation();
        const c = btn.getAttribute ? btn.getAttribute('data-anno-color') : (btn.dataset && btn.dataset.annoColor);
        if (anno.pendingBuilt) createAnnotationFromBuilt(anno.pendingBuilt, c || 'anno-yellow', '');
      });
    });
  }
  onClick('sb-note', () => { const b = anno.pendingBuilt, r = anno.pendingRect; hideSelectionBar(); if (b) openAnnoCard({ mode: 'create', built: b, rect: r }); });
  onClick('sb-lookup', () => { const b = anno.pendingBuilt, r = anno.pendingRect; hideSelectionBar(); if (b && typeof actions.lookupSelection === 'function') actions.lookupSelection(b.quote, r); });
  onClick('sb-speak', () => { const b = anno.pendingBuilt; hideSelectionBar(); if (b && typeof actions.speakOne === 'function') actions.speakOne(b.quote); });
  onClick('sb-copy', () => { const b = anno.pendingBuilt; hideSelectionBar(); if (b) copyPlainText(b.quote); });

  const card = byId('anno-card');
  if (card && card.querySelectorAll) {
    card.querySelectorAll('[data-ac-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = btn.getAttribute ? btn.getAttribute('data-ac-color') : (btn.dataset && btn.dataset.acColor);
        if (ANNO_COLORS.includes(c)) { anno.cardColor = c; syncCardColorButtons(c); }
      });
    });
  }
  onClick('ac-save', saveAnnoCard);
  onClick('ac-delete', deleteActiveAnno);
  onClick('ac-cancel', hideAnnoCard);
  onClick('ac-close', hideAnnoCard);
  const noteEl = byId('ac-note');
  if (noteEl && noteEl.addEventListener) {
    noteEl.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); saveAnnoCard(); }
    });
  }
}

export function initAnnotations() {
  if (anno.initialized) return;
  anno.initialized = true;
  ensureOutlineUi();
  bindOverlayEvents();

  const content = byId('content');
  if (content && content.addEventListener) {
    content.addEventListener('mouseup', handleSelectionCheck);
    content.addEventListener('keyup', handleSelectionCheck);
    content.addEventListener('click', handleContentClick);
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('mousedown', (e) => {
      const t = e && e.target;
      if (t && typeof t.closest === 'function') {
        if (!t.closest('#selection-bar')) hideSelectionBar();
        if (!t.closest('#anno-card') && !t.closest('#selection-bar')) hideAnnoCard();
      } else { hideSelectionBar(); hideAnnoCard(); }
    });
    document.addEventListener('selectionchange', () => {
      if (!state.selectionBarOpen) return;
      const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
      if (!sel || sel.isCollapsed) hideSelectionBar();
    });
    document.addEventListener('keydown', (e) => { if (e && e.key === 'Escape') { hideSelectionBar(); hideAnnoCard(); } });
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('scroll', hideSelectionBar, { passive: true });
  }
}

function resetDocState(filePath, docKind, isLocal) {
  anno.filePath = filePath || '';
  anno.docKind = docKind || '';
  anno.isLocal = Boolean(isLocal);
  anno.items = [];
  anno.rangeMap.clear();
  anno.anchorMetaMap.clear();
  anno.activeId = '';
  anno.pendingBuilt = null;
  hideSelectionBar();
  hideAnnoCard();
  paintHighlights();
}

export function onDocContentMutated() {
  if (!SUPPORTED_KINDS.has(anno.docKind)) return;
  hideSelectionBar();
  reanchorAll();
  paintHighlights();
  renderOutline();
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
  if (!anno.filePath || !SUPPORTED_KINDS.has(anno.docKind)) {
    clearRightPanel('annotations');
    return [];
  }
  const ui = ensureOutlineUi();
  if (ui) setRightPanelMode('annotations', { title: '批注大纲', buttonLabel: '批注', actionsEl: ui.actionsEl, bodyEl: ui.bodyEl, open: false });
  renderOutline();

  let loaded = [];
  if (anno.isLocal) {
    try {
      if (typeof localStorage !== 'undefined') {
        const parsed = JSON.parse(localStorage.getItem(localKey()) || '[]');
        if (Array.isArray(parsed)) loaded = parsed;
      }
    } catch (_) { loaded = []; }
  } else {
    try {
      const res = await api('/api/annotations', { path: anno.filePath });
      if (seq !== anno.loadSeq || anno.filePath !== filePath) return [];
      if (res && Array.isArray(res.items)) loaded = res.items;
    } catch (_) {
      if (seq !== anno.loadSeq) return [];
      loaded = [];
    }
  }
  if (seq !== anno.loadSeq || anno.filePath !== filePath) return [];
  anno.items = loaded;
  reanchorAll();
  paintHighlights();
  renderOutline();
  if (anno.items.length > 0) openRightPanel();
  return anno.items;
}
