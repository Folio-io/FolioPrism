/* ==========================================================================
   FolioPrism（棱阅）—— 共享右侧工作区槽位（批注大纲 / 音视频笔记 / 生词本）
   ========================================================================== */

import { byId, onId, toggleCls, setButtonLabel, writeStore } from '../core/dom.js';
import { LS } from '../core/state.js';

const MIN_W = 260, MAX_W = 560, DEFAULT_W = 340;
let primarySlot = { mode: 'none', title: '', buttonLabel: '', actionsEl: null, bodyEl: null };
let vocabSlot = null, activeView = 'primary', panelOpen = false, initialized = false, currentWidth = DEFAULT_W;

const widthKey = () => LS.rightPanelWidth || 'media-reader/rightPanelWidth';
const clampW = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(MIN_W, Math.min(MAX_W, Math.round(n))) : DEFAULT_W; };
const canShow = () => (activeView === 'vocab' ? Boolean(vocabSlot) : primarySlot.mode !== 'none');

function applyWidth(w, persist) {
  currentWidth = clampW(w);
  document?.documentElement?.style?.setProperty?.('--right-panel-width', currentWidth + 'px');
  if (persist) writeStore(widthKey(), String(currentWidth));
  return currentWidth;
}

function mountContent(box, nodeOrList) {
  if (!box) return;
  const list = !nodeOrList ? [] : (Array.isArray(nodeOrList) ? nodeOrList.filter(Boolean) : [nodeOrList]);
  if (list.length === 1 && box.childNodes?.length === 1 && box.childNodes[0] === list[0]) return;
  while (box.firstChild) {
    if (typeof box.removeChild === 'function') box.removeChild(box.firstChild);
    else if (typeof box.firstChild.remove === 'function') box.firstChild.remove();
    else { box.innerHTML = ''; break; }
  }
  if (box.childNodes?.length) box.innerHTML = '';
  for (const item of list) box.appendChild?.(item);
}

function mountActiveSlot() {
  const slot = activeView === 'vocab' ? vocabSlot : (primarySlot.mode !== 'none' ? primarySlot : null);
  const titleEl = byId('rp-title');
  if (titleEl) titleEl.textContent = slot?.title || '';
  mountContent(byId('rp-actions'), slot?.actionsEl || null);
  mountContent(byId('rp-body'), slot?.bodyEl || null);
}

function syncPanelDom() {
  const show = panelOpen && canShow();
  const panel = byId('right-panel');
  if (panel) panel.hidden = !show;
  toggleCls(document?.body, 'right-panel-open', show);

  const syncBtn = (id, hidden, expanded) => {
    const b = byId(id);
    if (!b) return;
    b.hidden = hidden;
    b.setAttribute?.('aria-expanded', expanded ? 'true' : 'false');
    toggleCls(b, 'active', expanded);
  };
  syncBtn('btn-right-panel', primarySlot.mode === 'none', show && activeView === 'primary');
  syncBtn('btn-vocab-panel', !vocabSlot, show && activeView === 'vocab');

  const tabsEl = byId('rp-tabs');
  if (!tabsEl) return;
  const showTabs = primarySlot.mode !== 'none' && Boolean(vocabSlot);
  tabsEl.hidden = !showTabs;
  mountContent(tabsEl, null);
  if (!showTabs || typeof document?.createElement !== 'function') return;
  const pLabel = primarySlot.buttonLabel || primarySlot.title || (primarySlot.mode === 'companion' ? '笔记' : '批注');
  for (const [view, label] of [['primary', pLabel], ['vocab', vocabSlot?.title || '生词本']]) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'rp-tab' + (activeView === view ? ' active' : ''); btn.textContent = label;
    btn.setAttribute?.('data-rp-view', view); btn.setAttribute?.('role', 'tab'); btn.setAttribute?.('aria-selected', String(activeView === view));
    btn.addEventListener?.('click', () => switchRightPanelView(view));
    tabsEl.appendChild?.(btn);
  }
}

function initResizer(resizer) {
  let dragging = false, pid = null, rafId = 0, pendingW = 0;
  const finish = (e) => {
    if (!dragging) return;
    dragging = false;
    if (rafId && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(rafId); rafId = 0; }
    if (pendingW) { applyWidth(pendingW, true); pendingW = 0; } else applyWidth(currentWidth, true);
    const id = e?.pointerId ?? pid;
    if (id != null) try { resizer.releasePointerCapture?.(id); } catch (_) {}
    pid = null;
    toggleCls(document?.body, 'rp-resizing', false);
  };
  resizer.addEventListener('pointerdown', (e) => {
    if (e?.button !== undefined && e.button !== 0) return;
    e?.preventDefault?.();
    dragging = true; pid = e?.pointerId ?? null;
    if (pid != null) try { resizer.setPointerCapture?.(pid); } catch (_) {}
    toggleCls(document?.body, 'rp-resizing', true);
  });
  resizer.addEventListener('pointermove', (e) => {
    if (!dragging || typeof e?.clientX !== 'number') return;
    const vw = window?.innerWidth || document?.documentElement?.clientWidth || 1200;
    pendingW = vw - e.clientX;
    if (typeof requestAnimationFrame === 'function') {
      if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; if (pendingW) applyWidth(pendingW, false); });
    } else applyWidth(pendingW, false);
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) resizer.addEventListener(ev, finish);
}

export function initRightPanel() {
  if (initialized) return;
  initialized = true;
  try { const saved = localStorage?.getItem(widthKey()); if (saved) applyWidth(saved, false); } catch (_) {}
  onId('btn-right-panel', 'click', toggleRightPanel);
  onId('btn-vocab-panel', 'click', toggleVocabPanel);
  onId('rp-close', 'click', closeRightPanel);
  const resizer = byId('rp-resizer');
  if (resizer?.addEventListener) initResizer(resizer);
  document?.addEventListener?.('keydown', (e) => {
    if (!e || e.key !== 'Escape' || e.defaultPrevented || !isRightPanelOpen() || (window?.innerWidth || 1200) > 960) return;
    if ((byId('lightbox') && !byId('lightbox').hidden) || (byId('trans-modal') && !byId('trans-modal').hidden)) return;
    closeRightPanel();
  });
  syncPanelDom();
}

export function setRightPanelMode(mode, opts = {}) {
  const next = mode === 'annotations' || mode === 'companion' ? mode : 'none';
  if (next === 'none') {
    primarySlot = { mode: 'none', title: '', buttonLabel: '', actionsEl: null, bodyEl: null };
    const btn = byId('btn-right-panel');
    if (btn) { btn.hidden = true; if (btn.dataset) btn.dataset.badge = ''; }
    if (activeView === 'primary') { panelOpen = false; mountActiveSlot(); }
    return syncPanelDom();
  }
  primarySlot = { mode: next, title: opts.title || '', buttonLabel: opts.buttonLabel || '侧栏', actionsEl: opts.actionsEl || null, bodyEl: opts.bodyEl || null };
  const btn = byId('btn-right-panel');
  if (btn) {
    btn.hidden = false;
    setButtonLabel(btn, primarySlot.buttonLabel);
    const tip = primarySlot.title || primarySlot.buttonLabel;
    btn.title = tip;
    btn.setAttribute?.('aria-label', tip);
    if (next === 'companion' && btn.dataset) btn.dataset.badge = '';
  }
  if (opts.open === true) { activeView = 'primary'; panelOpen = true; mountActiveSlot(); }
  else if (activeView === 'primary') { if (opts.open === false) panelOpen = false; mountActiveSlot(); }
  syncPanelDom();
}

export function registerVocabPanel({ title, actionsEl, bodyEl } = {}) {
  vocabSlot = { title: title || '生词本', actionsEl: actionsEl || null, bodyEl: bodyEl || null };
  if (activeView === 'vocab') mountActiveSlot();
  syncPanelDom();
}

export function switchRightPanelView(view) {
  const target = view === 'vocab' ? 'vocab' : 'primary';
  if (target === 'vocab' ? !vocabSlot : primarySlot.mode === 'none') return false;
  activeView = target; mountActiveSlot(); syncPanelDom();
  return true;
}

export function openRightPanel() {
  if (primarySlot.mode === 'none') return false;
  activeView = 'primary'; panelOpen = true; mountActiveSlot(); syncPanelDom();
  return true;
}

export function openVocabPanel() {
  if (!vocabSlot) return false;
  activeView = 'vocab'; panelOpen = true; mountActiveSlot(); syncPanelDom();
  return true;
}

export function closeRightPanel() { panelOpen = false; syncPanelDom(); }
export function toggleRightPanel() { return primarySlot.mode === 'none' ? false : (panelOpen && activeView === 'primary' ? (closeRightPanel(), false) : openRightPanel()); }
export function toggleVocabPanel() { return !vocabSlot ? false : (panelOpen && activeView === 'vocab' ? (closeRightPanel(), false) : openVocabPanel()); }
export const isRightPanelOpen = () => panelOpen && canShow();
export const getRightPanelMode = () => primarySlot.mode;
export const getActiveRightPanelView = () => activeView;
export function clearRightPanel(modeFilter) { if (!modeFilter || primarySlot.mode === modeFilter) setRightPanelMode('none', { open: false, title: '' }); }
