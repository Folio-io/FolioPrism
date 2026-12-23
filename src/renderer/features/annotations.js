/* ==========================================================================
   FolioPrism（棱阅）—— 文档原位高亮、批注卡片、右侧大纲与 Markdown 导出（P0.1）
   ========================================================================== */

import {
  byId, onEl, onId, toggleCls, setButtonLabel, dataAttr, stopEv, preventEv,
  baseName, copyText, downloadTextFile, escapeHtml, toast,
} from '../core/dom.js';
import { api, apiPost } from '../core/api.js';
import { state, LS, actions } from '../core/state.js';
import { DOM_UI_CHROME_SELECTOR } from '../renderers/prose.js';
import { setRightPanelMode, openRightPanel, clearRightPanel, getRightPanelMode } from './right-panel.js';
import {
  createDocAnchorIndex, findNearestProseBlock, buildAnchorFromRange,
  resolveAnnotationRange, captureTranslationSnapshot, sortAnnotationsInReadingOrder,
} from './annotation-anchor.js';

const SUPPORTED_KINDS = new Set(['markdown', 'html', 'docx', 'pdf', 'epub']);
const COLOR_LABELS = { 'anno-yellow': '黄色高亮', 'anno-green': '绿色高亮', 'anno-blue': '蓝色高亮', 'anno-pink': '粉色高亮' };
const DOC_KIND_LABELS = { markdown: 'Markdown', html: 'HTML', docx: 'Word (DOCX)', pdf: 'PDF 流式双语', epub: 'EPUB' };
const HIT_IGNORE_SELECTOR = 'a, button, input, select, textarea, .pdf-flow-bar, .pdf-bar, .tts-block-btn, .pdf-block-trans-btn, .pdf-bi-tools, .code-copy, ' + DOM_UI_CHROME_SELECTOR;

const anno = {
  filePath: '', docKind: '', isLocal: false, items: [],
  rangeMap: new Map(), anchorMetaMap: new Map(), blockToItems: new Map(), activeId: '',
  pendingBuilt: null, pendingRect: null, cardMode: '', cardColor: 'anno-yellow',
  editingId: '', outlineCollapsed: false, loadSeq: 0, outlineRaf: 0, ui: null, initialized: false, lastWaitingFlow: false,
};
const hlPool = new Map();
let persistInFlight = null, persistDirty = false, persistTarget = null;

const hasHlApi = () => typeof CSS !== 'undefined' && Boolean(CSS?.highlights) && typeof Highlight !== 'undefined';
const canMutateHl = () => typeof Highlight !== 'undefined' && typeof Highlight.prototype?.clear === 'function' && typeof Highlight.prototype?.add === 'function';
const safeColor = (c) => (Object.prototype.hasOwnProperty.call(COLOR_LABELS, c) ? c : 'anno-yellow');
const localKey = (fp = anno.filePath) => ((LS?.annotations) || 'media-reader/annotations') + ':' + (baseName(fp) || fp || 'local');
const getSel = () => (typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null);
const elOf = (n) => (n?.nodeType === 1 ? n : n?.parentElement);
const locateBlockEl = (n) => { const el = elOf(n); return el ? (el.closest?.('.pdf-flow-block, .pdf-text-block') || findNearestProseBlock(el)) : null; };
const isPdfNativeReady = () => Boolean(anno.docKind === 'pdf' && state.pdfViewer?.active && state.pdfViewer?.ready);
const isPdfWaitingFlow = () => Boolean(anno.docKind === 'pdf' && !state.pdfFlow?.active && !isPdfNativeReady());
const toBlockquote = (t) => String(t || '').replace(/\r\n?/g, '\n').split('\n').map((l) => '> ' + l).join('\n');

function formatLoc(a = {}, wrapHeading = false) {
  const parts = [];
  if (a.page > 0) parts.push('第 ' + a.page + ' 页');
  if (a.headingText) parts.push(wrapHeading ? `章节「${a.headingText}」` : a.headingText);
  if (!parts.length) parts.push(Number.isFinite(a.blockIndex) ? '第 ' + (a.blockIndex + 1) + ' 段' : '正文');
  return parts.join(' · ');
}

export function buildAnnotationsMarkdown({ filePath = '', docKind = '', items = [], rangeMap = null, exportedAt = null } = {}) {
  const ordered = sortAnnotationsInReadingOrder(items, rangeMap);
  const d = exportedAt ? new Date(exportedAt) : new Date();
  const stamp = Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString().replace('T', ' ').slice(0, 19);
  const lines = [
    '# 文档批注与高亮：' + (filePath ? baseName(filePath) : '未命名文档'), '',
    '- 来源文件：`' + (filePath || '浏览器本地文件') + '`',
    '- 文档类型：' + (DOC_KIND_LABELS[docKind] || docKind || '文档'),
    '- 导出时间：' + stamp, '- 批注数量：' + ordered.length, '',
  ];
  if (!ordered.length) return lines.concat('_暂无批注与高亮。_', '').join('\n');
  ordered.forEach((item, idx) => {
    const mapped = !rangeMap ? null : typeof rangeMap.has === 'function' ? rangeMap.has(item.id) : Boolean(rangeMap[item.id]);
    const marker = (mapped === null ? item.anchored === false : !mapped) ? ' [已脱锚]' : '';
    lines.push(`## ${idx + 1}. ${formatLoc(item.anchor, true)}（${COLOR_LABELS[item.color] || '高亮'}）${marker}`, '', toBlockquote(item.quote), '');
    const tr = String(item.translation || '').trim(), note = String(item.note || '').trim();
    if (tr) lines.push('**译文快照：**', '', toBlockquote(tr), '');
    if (note) lines.push('**我的批注：**', '', note, '');
  });
  return lines.join('\n');
}

function getRangeRect(range) {
  if (!range) return null;
  try {
    return (range.getClientRects && Array.from(range.getClientRects() || []).find((r) => r && (r.width > 0 || r.height > 0)))
      || range.getBoundingClientRect?.() || null;
  } catch (_) { return null; }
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

function indexItemBlock(item, blockEl) {
  if (!blockEl) return;
  let bucket = anno.blockToItems.get(blockEl);
  if (!bucket) anno.blockToItems.set(blockEl, (bucket = []));
  if (!bucket.includes(item)) bucket.push(item);
}

function setHighlightRanges(name, ranges) {
  if (!hasHlApi()) return;
  if (!ranges.length) { try { CSS.highlights.delete(name); } catch (_) {} hlPool.get(name)?.clear?.(); return; }
  try {
    if (canMutateHl()) {
      let hl = hlPool.get(name);
      if (!hl) hlPool.set(name, (hl = new Highlight()));
      hl.clear();
      for (const r of ranges) hl.add(r);
      if (!CSS.highlights.has(name)) CSS.highlights.set(name, hl);
    } else CSS.highlights.set(name, new Highlight(...ranges));
  } catch (_) {}
}

function paintHighlights() {
  if (!hasHlApi()) return;
  const byColor = new Map(Object.keys(COLOR_LABELS).map((c) => [c, []]));
  for (const item of anno.items) { const r = anno.rangeMap.get(item.id); if (r) byColor.get(safeColor(item.color)).push(r); }
  for (const [color, ranges] of byColor) setHighlightRanges(color, ranges);
  const active = anno.activeId ? anno.rangeMap.get(anno.activeId) : null;
  setHighlightRanges('anno-active', active ? [active] : []);
}

function reanchorAll(incremental = false) {
  anno.blockToItems.clear();
  if (!anno.items.length || isPdfWaitingFlow()) {
    const hadAny = anno.rangeMap.size > 0 || anno.anchorMetaMap.size > 0;
    anno.rangeMap.clear(); anno.anchorMetaMap.clear();
    return hadAny;
  }
  let docIndex = null, changed = false;
  for (const item of anno.items) {
    const prevR = anno.rangeMap.get(item.id), prevM = anno.anchorMetaMap.get(item.id);
    if (incremental && prevR?.startContainer?.isConnected && prevR?.endContainer?.isConnected && prevR.toString() === item.quote) {
      indexItemBlock(item, prevM?.blockEl || locateBlockEl(prevR.startContainer));
      continue;
    }
    docIndex ||= createDocAnchorIndex();
    const res = resolveAnnotationRange(item, docIndex);
    const blockEl = res.blockEl || (res.range ? locateBlockEl(res.range.startContainer) : null);
    anno.anchorMetaMap.set(item.id, { anchored: res.anchored, fallback: res.fallback, pendingLazy: Boolean(res.pendingLazy), blockEl });
    if (res.anchored && res.range) { anno.rangeMap.set(item.id, res.range); indexItemBlock(item, blockEl); changed = true; }
    else { if (prevR || prevM?.anchored !== res.anchored || prevM?.pendingLazy !== Boolean(res.pendingLazy)) changed = true; anno.rangeMap.delete(item.id); }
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
  persistTarget = snap; persistDirty = true;
  if (persistInFlight) return persistInFlight;
  return (persistInFlight = (async () => {
    while (persistDirty && persistTarget) { const cur = persistTarget; persistDirty = false; await sendPersist(cur); }
  })().finally(() => { persistInFlight = null; }));
}

function flushAnnotationsKeepalive() {
  if ((!persistDirty && !persistInFlight) || !persistTarget || persistTarget.isLocal) return;
  persistDirty = false;
  sendPersist(persistTarget, { keepalive: true });
}

function hideSelectionBar() { const b = byId('selection-bar'); if (b) b.hidden = true; state.selectionBarOpen = false; }
function hideAnnoCard() { const c = byId('anno-card'); if (c) c.hidden = true; anno.cardMode = anno.editingId = ''; }
const syncCardColorButtons = (color) => byId('anno-card')?.querySelectorAll?.('[data-ac-color]').forEach((b) => toggleCls(b, 'active', dataAttr(b, 'acColor', 'data-ac-color') === color));

function showSelectionBar(built, rect) {
  const bar = byId('selection-bar');
  anno.pendingBuilt = built; anno.pendingRect = rect;
  if (!bar) { state.selectionBarOpen = false; return; }
  bar.hidden = false; state.selectionBarOpen = true;
  actions.hideWordTip?.();
  const place = () => positionFloating(bar, rect, true);
  place();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(place);
}

function openAnnoCard({ mode, item, built, rect }) {
  const card = byId('anno-card');
  if (!card) return;
  anno.cardMode = mode; anno.cardColor = safeColor(item?.color); anno.editingId = item ? item.id : '';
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
    id: `anno-${now}-${Math.random().toString(36).slice(2, 7)}`,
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
  hideSelectionBar(); paintHighlights(); renderOutline(); persistAnnotations();
  actions.notifyOnboardingStep?.('highlight');
  return item;
}

function setActiveAnno(nextId) {
  const prevId = anno.activeId;
  anno.activeId = nextId || '';
  const active = anno.activeId ? anno.rangeMap.get(anno.activeId) : null;
  setHighlightRanges('anno-active', active ? [active] : []);
  const list = anno.ui?.listEl;
  if (!list || prevId === anno.activeId) return;
  const esc = (s) => String(s).replace(/["\\]/g, '\\$&');
  if (prevId) toggleCls(list.querySelector(`[data-anno-id="${esc(prevId)}"]`), 'active', false);
  if (anno.activeId) toggleCls(list.querySelector(`[data-anno-id="${esc(anno.activeId)}"]`), 'active', true);
}

function ensureOutlineUi() {
  if (anno.ui || typeof document === 'undefined' || typeof document.createElement !== 'function') return anno.ui;
  const actionsEl = document.createElement('div');
  actionsEl.className = 'ao-actions';
  actionsEl.innerHTML = '<span id="ao-count" class="ao-count">0 条</span><button type="button" id="ao-copy-md" class="btn btn-mini" title="复制批注 Markdown">复制</button><button type="button" id="ao-export-md" class="btn btn-mini" title="导出 .md 文件">导出 .md</button>';
  const bodyEl = document.createElement('div');
  bodyEl.className = 'ao-wrap';
  bodyEl.innerHTML = '<div class="ao-head"><button type="button" id="ao-collapse-btn" class="btn btn-mini ao-collapse-btn" aria-expanded="true">▾ 批注大纲</button></div><div id="ao-list" class="ao-list"></div>';
  const countEl = actionsEl.querySelector('#ao-count'), collapseBtn = bodyEl.querySelector('#ao-collapse-btn'), listEl = bodyEl.querySelector('#ao-list');
  const exportMd = () => buildAnnotationsMarkdown({ filePath: anno.filePath, docKind: anno.docKind, items: anno.items, rangeMap: anno.rangeMap });
  onEl(actionsEl.querySelector('#ao-copy-md'), 'click', () => copyText(exportMd(), '已复制批注 Markdown', '复制失败，请使用导出 .md 文件'));
  onEl(actionsEl.querySelector('#ao-export-md'), 'click', () => {
    const fileName = ((anno.filePath ? baseName(anno.filePath) : 'annotations').replace(/\.[^.]+$/, '') || 'annotations') + '-annotations.md';
    if (downloadTextFile(exportMd(), fileName)) toast('已导出 ' + fileName);
  });
  onEl(collapseBtn, 'click', () => {
    anno.outlineCollapsed = !anno.outlineCollapsed;
    if (listEl) listEl.hidden = anno.outlineCollapsed;
    collapseBtn.textContent = (anno.outlineCollapsed ? '▸ ' : '▾ ') + '批注大纲';
    collapseBtn.setAttribute?.('aria-expanded', String(!anno.outlineCollapsed));
  });
  onEl(listEl, 'click', (e) => {
    if (e?.target?.closest?.('.ao-switch-flow')) { state.pdfFlow?.toggle?.(true); return; }
    const id = dataAttr(e?.target?.closest?.('[data-anno-id]'), 'annoId', 'data-anno-id');
    const item = id && anno.items.find((x) => x.id === id);
    if (item) jumpToAnnotation(item);
  });
  return (anno.ui = { actionsEl, bodyEl, countEl, collapseBtn, listEl });
}

async function jumpToAnnotation(item) {
  if (!item) return;
  actions.pushJumpPoint?.('批注跳转');
  let needSync = false;
  if (isPdfWaitingFlow() && state.pdfFlow && typeof state.pdfFlow.toggle === 'function') { await state.pdfFlow.toggle(true); needSync = true; }
  if (anno.docKind === 'pdf' && item.anchor?.page > 0 && !anno.rangeMap.get(item.id)) {
    if (state.pdfFlow?.active && typeof state.pdfFlow.goToPage === 'function') { await Promise.resolve(state.pdfFlow.goToPage(item.anchor.page)); needSync = true; }
    else if (isPdfNativeReady() && typeof state.pdfViewer.goToPage === 'function') { state.pdfViewer.goToPage(item.anchor.page); needSync = true; }
  }
  if (anno.docKind === 'pdf' && state.pdfFlow?.view === 'zh') state.pdfFlow.setView?.('dual');
  else if (anno.docKind !== 'pdf' && document?.body?.classList?.contains('trans-zh')) actions.setBilingualMode?.('dual');
  if (needSync) { anno.activeId = item.id; reanchorAll(); paintHighlights(); renderOutline(); }
  else setActiveAnno(item.id);
  const range = anno.rangeMap.get(item.id);
  if (!range) return toast('该批注已脱锚，原文可能已被修改或移除', 'warn');
  elOf(range.startContainer)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
}

function renderOutline() {
  if (anno.outlineRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(anno.outlineRaf); anno.outlineRaf = 0; }
  const ui = ensureOutlineUi();
  if (!ui) return;
  const waitingFlow = isPdfWaitingFlow();
  anno.lastWaitingFlow = waitingFlow;
  const ordered = sortAnnotationsInReadingOrder(anno.items, anno.rangeMap);
  if (ui.countEl) ui.countEl.textContent = ordered.length + ' 条';
  const rpBtn = getRightPanelMode() === 'annotations' ? byId('btn-right-panel') : null;
  if (rpBtn) {
    const lbl = ordered.length > 0 ? `批注 (${ordered.length})` : '批注';
    setButtonLabel(rpBtn, lbl);
    if (rpBtn.dataset) rpBtn.dataset.badge = ordered.length > 0 ? String(ordered.length > 99 ? '99+' : ordered.length) : '';
    rpBtn.title = ordered.length > 0 ? `批注大纲 (${ordered.length})` : '批注大纲';
    rpBtn.setAttribute?.('aria-label', rpBtn.title);
  }
  if (!ui.listEl) return;
  const parts = waitingFlow ? ['<div class="ao-pdf-hint"><span>当前为原版 PDF 视图，切到「流式阅读」可划词高亮与批注；点击下方条目将自动切换并定位。</span><button type="button" class="btn btn-mini ao-switch-flow">切到流式阅读</button></div>'] : [];
  if (!ordered.length) parts.push(`<div class="ao-empty">${waitingFlow ? '暂无批注，点击上方按钮切到流式阅读即可开始高亮' : '划词选中文本即可添加高亮与批注'}</div>`);
  else for (const item of ordered) {
    const meta = anno.anchorMetaMap.get(item.id);
    const unanchored = !waitingFlow && (!meta || (!meta.anchored && !meta.pendingLazy));
    const cls = 'ao-item' + (item.id === anno.activeId ? ' active' : '') + (unanchored ? ' unanchored' : '');
    const tr = String(item.translation || '').slice(0, 100), note = String(item.note || '').slice(0, 140);
    parts.push(`<button type="button" class="${cls}" data-anno-id="${escapeHtml(item.id)}"><div class="ao-item-head"><span class="ao-dot ${escapeHtml(safeColor(item.color))}"></span><span class="ao-loc">${escapeHtml(formatLoc(item.anchor))}</span>${unanchored ? '<span class="ao-badge-unanchored">已脱锚</span>' : ''}</div><div class="ao-quote">${escapeHtml(String(item.quote || '').slice(0, 140))}</div>${tr ? `<div class="ao-trans">${escapeHtml(tr)}</div>` : ''}${note ? `<div class="ao-note">${escapeHtml(note)}</div>` : ''}</button>`);
  }
  ui.listEl.innerHTML = parts.join('');
}

function handleSelectionCheck(e) {
  const target = elOf(e?.target);
  if (actions.isWordTipDragging?.() || target?.closest?.('#word-tip') || !SUPPORTED_KINDS.has(anno.docKind) || isPdfWaitingFlow()) return hideSelectionBar();
  const sel = getSel();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return hideSelectionBar();
  let rawRange = null;
  try { rawRange = sel.getRangeAt(0); } catch (_) {}
  if (elOf(rawRange?.startContainer)?.closest?.('#word-tip') || elOf(rawRange?.endContainer)?.closest?.('#word-tip')) return hideSelectionBar();
  const built = rawRange ? buildAnchorFromRange(rawRange) : null;
  const rect = built && (getRangeRect(built.range) || getRangeRect(rawRange));
  if (!built || !rect || (!rect.width && !rect.height)) return hideSelectionBar();
  showSelectionBar(built, rect);
}

function handleContentClick(e) {
  if (!SUPPORTED_KINDS.has(anno.docKind) || isPdfWaitingFlow() || !anno.items.length || getSel()?.isCollapsed === false) return;
  const t = e?.target;
  if (t?.closest?.(HIT_IGNORE_SELECTOR)) return;
  const candidates = (anno.blockToItems.size && typeof t?.closest === 'function') ? (anno.blockToItems.get(locateBlockEl(t)) || []) : anno.items;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const item = candidates[i], r = anno.rangeMap.get(item.id);
    let rects = [];
    try { rects = r?.getClientRects ? Array.from(r.getClientRects() || []) : (r?.getBoundingClientRect ? [r.getBoundingClientRect()] : []); } catch (_) {}
    const hit = rects.find((rc) => rc && (rc.width || rc.height) && e.clientX >= rc.left - 2 && e.clientX <= rc.right + 2 && e.clientY >= rc.top - 2 && e.clientY <= rc.bottom + 2);
    if (hit) { setActiveAnno(item.id); openAnnoCard({ mode: 'edit', item, rect: hit }); return; }
  }
}

function saveAnnoCard() {
  const noteText = String(byId('ac-note')?.value || '').trim();
  if (anno.cardMode === 'create') { const built = anno.pendingBuilt; hideAnnoCard(); if (built) createAnnotationFromBuilt(built, anno.cardColor, noteText); return; }
  if (anno.cardMode === 'edit' && anno.editingId) {
    const item = anno.items.find((x) => x.id === anno.editingId);
    if (item) Object.assign(item, { color: safeColor(anno.cardColor), note: noteText, updatedAt: Date.now() });
    hideAnnoCard(); paintHighlights(); renderOutline(); persistAnnotations();
  }
}

function deleteActiveAnno() {
  const idx = anno.editingId ? anno.items.findIndex((x) => x.id === anno.editingId) : -1;
  if (idx >= 0) {
    const [removed] = anno.items.splice(idx, 1), blk = anno.anchorMetaMap.get(removed.id)?.blockEl;
    const bucket = blk && anno.blockToItems.get(blk);
    if (bucket) { const bi = bucket.indexOf(removed); if (bi >= 0) bucket.splice(bi, 1); if (!bucket.length) anno.blockToItems.delete(blk); }
    anno.rangeMap.delete(removed.id); anno.anchorMetaMap.delete(removed.id);
    if (anno.activeId === removed.id) anno.activeId = '';
  }
  hideAnnoCard(); paintHighlights(); renderOutline(); persistAnnotations();
}

export function initAnnotations() {
  if (anno.initialized) return;
  anno.initialized = true;
  ensureOutlineUi();
  const bar = byId('selection-bar');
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
  onEl(byId('anno-card'), 'click', (e) => { const c = dataAttr(e?.target?.closest?.('[data-ac-color]'), 'acColor', 'data-ac-color'); if (Object.prototype.hasOwnProperty.call(COLOR_LABELS, c)) { anno.cardColor = c; syncCardColorButtons(c); } });
  onId('ac-save', 'click', saveAnnoCard);
  onId('ac-delete', 'click', deleteActiveAnno);
  onId('ac-cancel', 'click', hideAnnoCard);
  onId('ac-close', 'click', hideAnnoCard);
  onId('ac-note', 'keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { preventEv(e); saveAnnoCard(); } });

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
  Object.assign(anno, { filePath: filePath || '', docKind: docKind || '', isLocal: Boolean(isLocal), items: [], activeId: '', pendingBuilt: null });
  anno.rangeMap.clear(); anno.anchorMetaMap.clear(); anno.blockToItems.clear();
  hideSelectionBar(); hideAnnoCard(); paintHighlights();
}

export function onDocContentMutated() {
  if (!SUPPORTED_KINDS.has(anno.docKind)) return;
  if (state.selectionBarOpen) hideSelectionBar();
  const waitingChanged = anno.lastWaitingFlow !== isPdfWaitingFlow();
  const reanchored = anno.items.length ? reanchorAll(true) : false;
  if (!reanchored && !waitingChanged) return;
  if (reanchored) paintHighlights();
  if (typeof requestAnimationFrame !== 'function') renderOutline();
  else if (!anno.outlineRaf) anno.outlineRaf = requestAnimationFrame(() => { anno.outlineRaf = 0; renderOutline(); });
}

export function openAnnotationOutline() {
  if (!SUPPORTED_KINDS.has(anno.docKind)) return false;
  const ui = ensureOutlineUi();
  if (ui) setRightPanelMode('annotations', { title: '批注大纲', buttonLabel: '批注', actionsEl: ui.actionsEl, bodyEl: ui.bodyEl, open: true });
  renderOutline();
  return openRightPanel();
}

export function clearAnnotationsView() { anno.loadSeq++; resetDocState('', '', false); clearRightPanel('annotations'); }

export async function loadAnnotationsForDoc({ filePath, docKind, isLocal } = {}) {
  const seq = ++anno.loadSeq;
  resetDocState(filePath, docKind, isLocal || state.isWebLocalFile);
  if (!anno.filePath || !SUPPORTED_KINDS.has(anno.docKind)) { clearRightPanel('annotations'); return []; }
  const ui = ensureOutlineUi();
  if (ui) setRightPanelMode('annotations', { title: '批注大纲', buttonLabel: '批注', actionsEl: ui.actionsEl, bodyEl: ui.bodyEl, open: false });
  renderOutline();
  let loaded = [];
  try {
    if (anno.isLocal) {
      const parsed = typeof localStorage !== 'undefined' ? JSON.parse(localStorage.getItem(localKey()) || '[]') : [];
      if (Array.isArray(parsed)) loaded = parsed;
    } else {
      const res = await api('/api/annotations', { path: anno.filePath });
      if (seq !== anno.loadSeq || anno.filePath !== filePath) return [];
      if (Array.isArray(res?.items)) loaded = res.items;
    }
  } catch (_) { if (seq !== anno.loadSeq) return []; }
  if (seq !== anno.loadSeq || anno.filePath !== filePath) return [];
  anno.items = loaded;
  reanchorAll(); paintHighlights(); renderOutline();
  if (anno.items.length > 0) openRightPanel();
  return anno.items;
}
