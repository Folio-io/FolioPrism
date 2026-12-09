/* ==========================================================================
   FolioPrism（棱阅）—— 文档内与跨文档跳转历史栈（P1.1）
   支持 Alt+←/→、macOS Cmd+[/]、鼠标侧键（button 3/4）与顶栏后退/前进按钮。
   ========================================================================== */

import { baseName } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { normalizeTabPath } from './tabs.js';

const MAX_HISTORY = 50;
const DEDUP_SCROLL_PX = 120;
const DEDUP_WINDOW_MS = 2000;

const backStack = [];
const forwardStack = [];
let navigating = false;
let initialized = false;

const byId = (id) => (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(id) : null);
const preventEv = (e) => { if (e && typeof e.preventDefault === 'function') e.preventDefault(); };

function getPdfFlowPage(pf) {
  if (!pf) return 1;
  const raw = typeof pf.currentPage === 'function' ? pf.currentPage()
    : typeof pf.getCurrentPage === 'function' ? pf.getCurrentPage()
    : pf.currentPage;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function isModalOpen() {
  const modal = byId('trans-modal');
  return Boolean(modal && !modal.hidden);
}

function isEditableEl(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' ||
    Boolean(el.isContentEditable) ||
    Boolean(typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true');
}

function isEditableTarget(e) {
  return isEditableEl(e && e.target) || isEditableEl(typeof document !== 'undefined' ? document.activeElement : null);
}

function isMacPlatform() {
  if (typeof navigator === 'undefined' || !navigator) return false;
  const plat = String((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '');
  return /mac/i.test(plat);
}

function syncNavBtn(id, stack, verb, emptyTip, keyHint) {
  const btn = byId(id);
  if (!btn) return;
  const enabled = stack.length > 0;
  btn.disabled = !enabled;
  if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  const top = enabled ? stack[stack.length - 1] : null;
  const tip = top
    ? verb + '：' + (top.label || baseName(top.filePath) || top.filePath) + ' (' + keyHint + ')'
    : emptyTip + ' (' + keyHint + ')';
  btn.title = tip;
  if (typeof btn.setAttribute === 'function') btn.setAttribute('title', tip);
}

function updateNavButtons() {
  syncNavBtn('btn-nav-back', backStack, '返回', '返回上一个阅读位置', 'Alt+←');
  syncNavBtn('btn-nav-forward', forwardStack, '前进', '前进到下一个阅读位置', 'Alt+→');
}

export function captureCurrentLocation(label) {
  if (!state.currentFile || state.isWebLocalFile) return null;
  const doc = typeof document !== 'undefined' ? document.documentElement : null;
  const rawY = (typeof window !== 'undefined' ? window.scrollY : 0) || (doc && doc.scrollTop) || 0;
  const scrollY = Math.max(0, Math.round(Number(rawY) || 0));
  const max = doc ? Math.max(0, (doc.scrollHeight || 0) - (doc.clientHeight || 0)) : 0;
  const scrollRatio = max > 0 ? Math.round(Math.min(1, Math.max(0, scrollY / max)) * 1000) / 1000 : 0;
  const pf = state.pdfFlow;
  const pdfFlowActive = Boolean(pf && pf.active);
  return {
    filePath: state.currentFile,
    scrollY,
    scrollRatio,
    pdfFlowActive,
    pdfFlowPage: pdfFlowActive ? getPdfFlowPage(pf) : 1,
    label: String(label || baseName(state.currentFile) || '').trim(),
    ts: Date.now(),
  };
}

export function pushJumpPoint(label) {
  if (navigating) return false;
  const loc = captureCurrentLocation(label);
  if (!loc) return false;
  const top = backStack.length ? backStack[backStack.length - 1] : null;
  if (
    top &&
    normalizeTabPath(top.filePath) === normalizeTabPath(loc.filePath) &&
    Boolean(top.pdfFlowActive) === Boolean(loc.pdfFlowActive) &&
    top.pdfFlowPage === loc.pdfFlowPage &&
    Math.abs(loc.scrollY - top.scrollY) < DEDUP_SCROLL_PX &&
    Math.abs(loc.ts - top.ts) <= DEDUP_WINDOW_MS
  ) {
    return false;
  }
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
    if (!pf.active && typeof pf.toggle === 'function') await Promise.resolve(pf.toggle(true));
    if (typeof pf.goToPage === 'function' && Number(entry.pdfFlowPage) >= 1) {
      pf.goToPage(Math.floor(Number(entry.pdfFlowPage)));
    }
    if (typeof actions.updateProgress === 'function') actions.updateProgress();
    return true;
  }
  if (pf && pf.active && !entry.pdfFlowActive && typeof pf.toggle === 'function') {
    await Promise.resolve(pf.toggle(false));
  }
  if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    const doc = typeof document !== 'undefined' ? document.documentElement : null;
    const max = doc ? Math.max(0, (doc.scrollHeight || 0) - (doc.clientHeight || 0)) : 0;
    let top = 0;
    if (typeof entry.scrollRatio === 'number' && Number.isFinite(entry.scrollRatio) && max > 0) {
      top = Math.round(Math.min(1, Math.max(0, entry.scrollRatio)) * max);
    } else if (typeof entry.scrollY === 'number' && Number.isFinite(entry.scrollY)) {
      top = Math.max(0, Math.round(entry.scrollY));
    }
    window.scrollTo({ top, left: 0, behavior: 'instant' });
  }
  if (typeof actions.updateProgress === 'function') actions.updateProgress();
  return true;
}

async function navigateStack(fromStack, toStack) {
  if (navigating || !fromStack.length) return false;
  const target = fromStack.pop();
  if (!target || !target.filePath) { updateNavButtons(); return false; }
  const cur = captureCurrentLocation();
  if (cur) {
    toStack.push(cur);
    if (toStack.length > MAX_HISTORY) toStack.shift();
  }
  updateNavButtons();

  navigating = true;
  try {
    const sameFile = Boolean(
      state.currentFile && !state.isWebLocalFile &&
      normalizeTabPath(target.filePath) === normalizeTabPath(state.currentFile)
    );
    if (sameFile) { await applyJumpLocation(target); return true; }
    if (typeof actions.openFile === 'function') {
      return await Promise.resolve(actions.openFile(target.filePath, { restoreJump: { ...target } }));
    }
    return false;
  } finally {
    navigating = false;
    updateNavButtons();
  }
}

export function jumpBack() { return navigateStack(backStack, forwardStack); }
export function jumpForward() { return navigateStack(forwardStack, backStack); }

function onJumpKeyDown(e) {
  if (!e || isModalOpen() || isEditableTarget(e)) return;
  const key = String(e.key || '');
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (key === 'ArrowLeft') { preventEv(e); jumpBack(); return; }
    if (key === 'ArrowRight') { preventEv(e); jumpForward(); return; }
  }
  if (isMacPlatform() && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    if (key === '[') { preventEv(e); jumpBack(); }
    else if (key === ']') { preventEv(e); jumpForward(); }
  }
}

function onJumpMouseUp(e) {
  if (!e || isModalOpen()) return;
  if (e.button === 3) { preventEv(e); jumpBack(); }
  else if (e.button === 4) { preventEv(e); jumpForward(); }
}

export function initJumpHistory() {
  if (initialized) return;
  initialized = true;
  updateNavButtons();
  const backBtn = byId('btn-nav-back');
  if (backBtn && typeof backBtn.addEventListener === 'function') backBtn.addEventListener('click', () => jumpBack());
  const fwdBtn = byId('btn-nav-forward');
  if (fwdBtn && typeof fwdBtn.addEventListener === 'function') fwdBtn.addEventListener('click', () => jumpForward());
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', onJumpKeyDown);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('mouseup', onJumpMouseUp);
  }
}

export function getJumpHistoryState() {
  return {
    backCount: backStack.length,
    forwardCount: forwardStack.length,
    canBack: backStack.length > 0,
    canForward: forwardStack.length > 0,
    backStack: backStack.map((x) => ({ ...x })),
    forwardStack: forwardStack.map((x) => ({ ...x })),
  };
}

export function clearJumpHistory() {
  backStack.length = 0;
  forwardStack.length = 0;
  navigating = false;
  updateNavButtons();
}
