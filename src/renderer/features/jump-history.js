/* ==========================================================================
   FolioPrism（棱阅）—— 文档内与跨文档跳转历史栈（P1.1）
   ========================================================================== */

import { byId, onId, baseName, preventEv, isEditableTarget, isModalOpen } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { normalizeTabPath } from './tabs.js';

const MAX_HISTORY = 50, DEDUP_SCROLL_PX = 120, DEDUP_WINDOW_MS = 2000;
const backStack = [], forwardStack = [];
let navigating = false, initialized = false;

const getPdfFlowPage = (pf) => {
  const raw = typeof pf?.currentPage === 'function' ? pf.currentPage() : (typeof pf?.getCurrentPage === 'function' ? pf.getCurrentPage() : pf?.currentPage);
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
};
const isMac = () => typeof navigator !== 'undefined' && /mac/i.test(String(navigator?.userAgentData?.platform || navigator?.platform || navigator?.userAgent || ''));

function syncNavBtn(id, stack, verb, emptyTip, keyHint) {
  const btn = byId(id);
  if (!btn) return;
  const enabled = stack.length > 0, top = enabled ? stack[stack.length - 1] : null;
  btn.disabled = !enabled;
  btn.setAttribute?.('aria-disabled', String(!enabled));
  const tip = top ? `${verb}：${top.label || baseName(top.filePath) || top.filePath} (${keyHint})` : `${emptyTip} (${keyHint})`;
  btn.title = tip;
  btn.setAttribute?.('title', tip);
}

const updateNavButtons = () => {
  syncNavBtn('btn-nav-back', backStack, '返回', '返回上一个阅读位置', 'Alt+←');
  syncNavBtn('btn-nav-forward', forwardStack, '前进', '前进到下一个阅读位置', 'Alt+→');
};

export function captureCurrentLocation(label) {
  if (!state.currentFile || state.isWebLocalFile) return null;
  const doc = typeof document !== 'undefined' ? document.documentElement : null;
  const scrollY = Math.max(0, Math.round(Number((typeof window !== 'undefined' ? window.scrollY : 0) || doc?.scrollTop || 0) || 0));
  const max = doc ? Math.max(0, (doc.scrollHeight || 0) - (doc.clientHeight || 0)) : 0;
  const pf = state.pdfFlow, pdfFlowActive = Boolean(pf?.active), pv = state.pdfViewer;
  return {
    filePath: state.currentFile, scrollY,
    scrollRatio: max > 0 ? Math.round(Math.min(1, Math.max(0, scrollY / max)) * 1000) / 1000 : 0,
    pdfFlowActive, pdfFlowPage: pdfFlowActive ? getPdfFlowPage(pf) : 1,
    pdfViewerPage: !pdfFlowActive && pv?.active ? getPdfFlowPage(pv) : 0,
    label: String(label || baseName(state.currentFile) || '').trim(), ts: Date.now(),
  };
}

export function pushJumpPoint(label) {
  if (navigating) return false;
  const loc = captureCurrentLocation(label);
  if (!loc) return false;
  const top = backStack[backStack.length - 1];
  if (top && normalizeTabPath(top.filePath) === normalizeTabPath(loc.filePath) &&
      Boolean(top.pdfFlowActive) === Boolean(loc.pdfFlowActive) && top.pdfFlowPage === loc.pdfFlowPage &&
      (top.pdfViewerPage || 0) === (loc.pdfViewerPage || 0) &&
      Math.abs(loc.scrollY - top.scrollY) < DEDUP_SCROLL_PX && Math.abs(loc.ts - top.ts) <= DEDUP_WINDOW_MS) return false;
  backStack.push(loc);
  if (backStack.length > MAX_HISTORY) backStack.shift();
  forwardStack.length = 0;
  updateNavButtons();
  return true;
}

export async function applyJumpLocation(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const pf = state.pdfFlow;
  if (pf && entry.pdfFlowActive) {
    if (!pf.active) await Promise.resolve(pf.toggle?.(true));
    if (Number(entry.pdfFlowPage) >= 1) pf.goToPage?.(Math.floor(Number(entry.pdfFlowPage)));
    actions.updateProgress?.();
    return true;
  }
  if (pf?.active && !entry.pdfFlowActive) await Promise.resolve(pf.toggle?.(false));
  if (!entry.pdfFlowActive && Number(entry.pdfViewerPage) >= 1 && state.pdfViewer?.active) {
    state.pdfViewer.goToPage?.(Math.floor(Number(entry.pdfViewerPage)), { silent: true });
    actions.updateProgress?.();
    return true;
  }
  if (typeof window?.scrollTo === 'function') {
    const doc = document?.documentElement, max = doc ? Math.max(0, (doc.scrollHeight || 0) - (doc.clientHeight || 0)) : 0;
    const top = typeof entry.scrollRatio === 'number' && Number.isFinite(entry.scrollRatio) && max > 0
      ? Math.round(Math.min(1, Math.max(0, entry.scrollRatio)) * max)
      : Math.max(0, Math.round(Number(entry.scrollY) || 0));
    window.scrollTo({ top, left: 0, behavior: 'instant' });
  }
  actions.updateProgress?.();
  return true;
}

async function navigateStack(fromStack, toStack) {
  if (navigating || !fromStack.length) return false;
  const target = fromStack.pop();
  if (!target?.filePath) { updateNavButtons(); return false; }
  const cur = captureCurrentLocation();
  if (cur) { toStack.push(cur); if (toStack.length > MAX_HISTORY) toStack.shift(); }
  updateNavButtons();
  navigating = true;
  try {
    if (state.currentFile && !state.isWebLocalFile && normalizeTabPath(target.filePath) === normalizeTabPath(state.currentFile)) {
      await applyJumpLocation(target); return true;
    }
    return actions.openFile ? await Promise.resolve(actions.openFile(target.filePath, { restoreJump: { ...target } })) : false;
  } finally { navigating = false; updateNavButtons(); }
}

export const jumpBack = () => navigateStack(backStack, forwardStack);
export const jumpForward = () => navigateStack(forwardStack, backStack);

export function initJumpHistory() {
  if (initialized) return;
  initialized = true;
  updateNavButtons();
  onId('btn-nav-back', 'click', jumpBack);
  onId('btn-nav-forward', 'click', jumpForward);
  document?.addEventListener?.('keydown', (e) => {
    if (!e || isModalOpen('trans-modal') || isEditableTarget(e)) return;
    const k = String(e.key || '');
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (k === 'ArrowLeft') { preventEv(e); jumpBack(); }
      else if (k === 'ArrowRight') { preventEv(e); jumpForward(); }
    } else if (isMac() && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (k === '[') { preventEv(e); jumpBack(); }
      else if (k === ']') { preventEv(e); jumpForward(); }
    }
  });
  window?.addEventListener?.('mouseup', (e) => {
    if (!e || isModalOpen('trans-modal')) return;
    if (e.button === 3) { preventEv(e); jumpBack(); }
    else if (e.button === 4) { preventEv(e); jumpForward(); }
  });
}

export const getJumpHistoryState = () => ({
  backCount: backStack.length, forwardCount: forwardStack.length,
  canBack: backStack.length > 0, canForward: forwardStack.length > 0,
  backStack: backStack.map((x) => ({ ...x })), forwardStack: forwardStack.map((x) => ({ ...x })),
});

export function clearJumpHistory() { backStack.length = forwardStack.length = 0; navigating = false; updateNavButtons(); }
