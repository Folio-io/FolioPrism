/* ==========================================================================
   FolioPrism（棱阅）—— 共享右侧工作区槽位（批注大纲 / 音视频伴读笔记 / 全局生词本共存）
   ========================================================================== */

import { $ } from '../core/dom.js';
import { LS } from '../core/state.js';

const MIN_WIDTH = 260;
const MAX_WIDTH = 560;
const DEFAULT_WIDTH = 340;

let primarySlot = { mode: 'none', title: '', buttonLabel: '', actionsEl: null, bodyEl: null };
let vocabSlot = null;
let activeView = 'primary';
let panelOpen = false;
let initialized = false;

const widthStorageKey = () => LS.rightPanelWidth || 'media-reader/rightPanelWidth';

function byId(id) {
  if (typeof document === 'undefined') return null;
  if (typeof document.getElementById === 'function') return document.getElementById(id);
  const el = $('#' + id);
  return el && el.id === id ? el : null;
}

function clampWidth(val) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(n))) : DEFAULT_WIDTH;
}

function applyPanelWidth(width, persist) {
  const w = clampWidth(width);
  const rootEl = typeof document !== 'undefined' ? document.documentElement : null;
  if (rootEl && rootEl.style && typeof rootEl.style.setProperty === 'function') {
    rootEl.style.setProperty('--right-panel-width', w + 'px');
  }
  if (persist) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(widthStorageKey(), String(w));
    } catch (_) { /* ignore */ }
  }
  return w;
}

function canShowActiveView() {
  return activeView === 'vocab' ? Boolean(vocabSlot) : primarySlot.mode !== 'none';
}

function clearContainer(container) {
  if (!container) return;
  while (container.firstChild) {
    if (typeof container.removeChild === 'function') container.removeChild(container.firstChild);
    else if (typeof container.firstChild.remove === 'function') container.firstChild.remove();
    else { container.innerHTML = ''; break; }
  }
  if (container.childNodes && container.childNodes.length) container.innerHTML = '';
}

function mountContent(container, nodeOrList) {
  if (!container) return;
  const list = !nodeOrList ? [] : (Array.isArray(nodeOrList) ? nodeOrList.filter(Boolean) : [nodeOrList]);
  if (list.length === 1 && container.childNodes && container.childNodes.length === 1 && container.childNodes[0] === list[0]) {
    return;
  }
  clearContainer(container);
  for (const item of list) {
    if (item && typeof container.appendChild === 'function') container.appendChild(item);
  }
}

function mountActiveSlot() {
  const slot = activeView === 'vocab' ? vocabSlot : (primarySlot.mode !== 'none' ? primarySlot : null);
  const titleEl = byId('rp-title');
  if (titleEl) titleEl.textContent = slot ? (slot.title || '') : '';
  mountContent(byId('rp-actions'), slot ? slot.actionsEl : null);
  mountContent(byId('rp-body'), slot ? slot.bodyEl : null);
}

function syncTabsDom() {
  const tabsEl = byId('rp-tabs');
  if (!tabsEl) return;
  const showTabs = primarySlot.mode !== 'none' && Boolean(vocabSlot);
  tabsEl.hidden = !showTabs;
  clearContainer(tabsEl);
  if (!showTabs || typeof document === 'undefined' || typeof document.createElement !== 'function') return;

  const primaryLabel = primarySlot.buttonLabel || primarySlot.title || (primarySlot.mode === 'companion' ? '笔记' : '批注');
  const vocabLabel = (vocabSlot && vocabSlot.title) || '生词本';
  for (const d of [{ view: 'primary', label: primaryLabel }, { view: 'vocab', label: vocabLabel }]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rp-tab' + (activeView === d.view ? ' active' : '');
    btn.textContent = d.label;
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('data-rp-view', d.view);
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', activeView === d.view ? 'true' : 'false');
    }
    if (typeof btn.addEventListener === 'function') {
      btn.addEventListener('click', () => switchRightPanelView(d.view));
    }
    if (typeof tabsEl.appendChild === 'function') tabsEl.appendChild(btn);
  }
}

function syncToggleBtn(el, hidden, expanded) {
  if (!el) return;
  el.hidden = hidden;
  if (typeof el.setAttribute === 'function') el.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  if (el.classList && typeof el.classList.toggle === 'function') el.classList.toggle('active', expanded);
}

function syncPanelDom() {
  const show = panelOpen && canShowActiveView();
  const panel = byId('right-panel');
  if (panel) panel.hidden = !show;

  const body = typeof document !== 'undefined' ? document.body : null;
  if (body && body.classList && typeof body.classList.toggle === 'function') {
    body.classList.toggle('right-panel-open', show);
  }

  syncToggleBtn(byId('btn-right-panel'), primarySlot.mode === 'none', show && activeView === 'primary');
  syncToggleBtn(byId('btn-vocab-panel'), !vocabSlot, show && activeView === 'vocab');
  syncTabsDom();
}

function bindClick(id, fn) {
  const el = byId(id);
  if (el && typeof el.addEventListener === 'function') el.addEventListener('click', fn);
}

function initResizer(resizer) {
  let dragging = false;
  let activePointerId = null;
  const finishDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    const pid = e && e.pointerId !== undefined ? e.pointerId : activePointerId;
    if (pid !== null && pid !== undefined && typeof resizer.releasePointerCapture === 'function') {
      try { resizer.releasePointerCapture(pid); } catch (_) { /* ignore */ }
    }
    activePointerId = null;
    const body = typeof document !== 'undefined' ? document.body : null;
    if (body && body.classList && typeof body.classList.remove === 'function') body.classList.remove('rp-resizing');
  };

  resizer.addEventListener('pointerdown', (e) => {
    if (e && e.button !== undefined && e.button !== 0) return;
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    dragging = true;
    activePointerId = e && e.pointerId !== undefined ? e.pointerId : null;
    if (activePointerId !== null && typeof resizer.setPointerCapture === 'function') {
      try { resizer.setPointerCapture(activePointerId); } catch (_) { /* ignore */ }
    }
    const body = typeof document !== 'undefined' ? document.body : null;
    if (body && body.classList && typeof body.classList.add === 'function') body.classList.add('rp-resizing');
  });

  resizer.addEventListener('pointermove', (e) => {
    if (!dragging || !e || typeof e.clientX !== 'number') return;
    const vw =
      (typeof window !== 'undefined' && window.innerWidth) ||
      (typeof document !== 'undefined' && document.documentElement && document.documentElement.clientWidth) ||
      1200;
    applyPanelWidth(vw - e.clientX, true);
  });

  resizer.addEventListener('pointerup', finishDrag);
  resizer.addEventListener('pointercancel', finishDrag);
  resizer.addEventListener('lostpointercapture', finishDrag);
}

export function initRightPanel() {
  if (initialized) return;
  initialized = true;

  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(widthStorageKey());
      if (saved) applyPanelWidth(saved, false);
    }
  } catch (_) { /* ignore */ }

  bindClick('btn-right-panel', () => toggleRightPanel());
  bindClick('btn-vocab-panel', () => toggleVocabPanel());
  bindClick('rp-close', () => closeRightPanel());

  const resizer = byId('rp-resizer');
  if (resizer && typeof resizer.addEventListener === 'function') initResizer(resizer);

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', (e) => {
      if (!e || e.key !== 'Escape' || e.defaultPrevented || !isRightPanelOpen()) return;
      const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200;
      if (vw > 960) return;
      const lb = byId('lightbox');
      const tm = byId('trans-modal');
      if ((lb && !lb.hidden) || (tm && !tm.hidden)) return;
      closeRightPanel();
    });
  }

  syncPanelDom();
}

export function setRightPanelMode(mode, opts) {
  const o = opts || {};
  const nextMode = mode === 'annotations' || mode === 'companion' ? mode : 'none';

  if (nextMode === 'none') {
    primarySlot = { mode: 'none', title: '', buttonLabel: '', actionsEl: null, bodyEl: null };
    const btn = byId('btn-right-panel');
    if (btn) btn.hidden = true;
    if (activeView === 'primary') {
      panelOpen = false;
      mountActiveSlot();
    }
    syncPanelDom();
    return;
  }

  primarySlot = {
    mode: nextMode,
    title: o.title || '',
    buttonLabel: o.buttonLabel || '侧栏',
    actionsEl: o.actionsEl || null,
    bodyEl: o.bodyEl || null,
  };

  const btn = byId('btn-right-panel');
  if (btn) {
    btn.hidden = false;
    btn.textContent = primarySlot.buttonLabel;
  }

  if (o.open === true) {
    activeView = 'primary';
    panelOpen = true;
    mountActiveSlot();
  } else if (activeView === 'primary') {
    if (o.open === false) panelOpen = false;
    mountActiveSlot();
  }

  syncPanelDom();
}

export function registerVocabPanel({ title, actionsEl, bodyEl } = {}) {
  vocabSlot = {
    title: title || '生词本',
    actionsEl: actionsEl || null,
    bodyEl: bodyEl || null,
  };
  if (activeView === 'vocab') mountActiveSlot();
  syncPanelDom();
}

export function switchRightPanelView(view) {
  const target = view === 'vocab' ? 'vocab' : 'primary';
  if (target === 'vocab' && !vocabSlot) return false;
  if (target === 'primary' && primarySlot.mode === 'none') return false;
  activeView = target;
  mountActiveSlot();
  syncPanelDom();
  return true;
}

export function openRightPanel() {
  if (primarySlot.mode === 'none') return false;
  activeView = 'primary';
  panelOpen = true;
  mountActiveSlot();
  syncPanelDom();
  return true;
}

export function openVocabPanel() {
  if (!vocabSlot) return false;
  activeView = 'vocab';
  panelOpen = true;
  mountActiveSlot();
  syncPanelDom();
  return true;
}

export function closeRightPanel() {
  panelOpen = false;
  syncPanelDom();
}

export function toggleRightPanel() {
  if (primarySlot.mode === 'none') return false;
  if (panelOpen && activeView === 'primary') {
    panelOpen = false;
  } else {
    activeView = 'primary';
    panelOpen = true;
    mountActiveSlot();
  }
  syncPanelDom();
  return panelOpen && activeView === 'primary';
}

export function toggleVocabPanel() {
  if (!vocabSlot) return false;
  if (panelOpen && activeView === 'vocab') {
    closeRightPanel();
    return false;
  }
  return openVocabPanel();
}

export function isRightPanelOpen() {
  return panelOpen && canShowActiveView();
}

export function getRightPanelMode() {
  return primarySlot.mode;
}

export function getActiveRightPanelView() {
  return activeView;
}

export function clearRightPanel(modeFilter) {
  if (modeFilter && primarySlot.mode !== modeFilter) return;
  setRightPanelMode('none', { open: false, title: '' });
}
