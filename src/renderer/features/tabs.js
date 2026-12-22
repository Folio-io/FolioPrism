/* ==========================================================================
   FolioPrism（棱阅）—— 轻量级多标签页、文档快照与 DOM/文本 LRU 缓存
   ========================================================================== */

import {
  $, $$, byId, baseName, kindOf, formatStyleOf, applyFormatStyle, createFormatIcon, preventEv, stopEv,
  isEditableTarget, isModalOpen, readJsonStore, writeStore, createLruMap,
} from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';

const MAX_TABS = 20, MAX_CLOSED = 20, VIRTUAL_PREFIX = '__onboarding__/';
let tabs = [], activeTabId = '', tabSeq = 0, draggingTabId = '', initialized = false;
const closedStack = [], textCache = createLruMap(8), domViewCache = createLruMap(6);

const storageKey = () => LS?.tabs || 'media-reader/tabs';
const clamp01 = (n) => { const v = Number(n); return Number.isFinite(v) ? Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000 : 0; };
const isVirtual = (p) => String(p ?? '').trim().replace(/\\/g, '/').startsWith(VIRTUAL_PREFIX);
const isPersistable = (t) => Boolean(t && !t.isWebLocal && String(t.path || '').trim() && !isVirtual(t.path));

export function normalizeTabPath(p) {
  const s = String(p ?? '').trim();
  if (!s) return '';
  if (/^[A-Za-z]:/.test(s)) { const sl = s.replace(/\\/g, '/').replace(/\/+/g, '/'); return (sl.length > 3 ? sl.replace(/\/+$/, '') : sl).toLowerCase(); }
  if (/^\\\\/.test(s)) return ('//' + s.slice(2).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '')).toLowerCase();
  if (s.startsWith('//')) return '//' + s.slice(2).replace(/\/+/g, '/').replace(/\/+$/, '');
  const c = s.replace(/\/+/g, '/');
  return c.length > 1 ? c.replace(/\/+$/, '') : c;
}

function getPdfFlowPage(pf) {
  const raw = typeof pf?.currentPage === 'function' ? pf.currentPage() : (typeof pf?.getCurrentPage === 'function' ? pf.getCurrentPage() : pf?.currentPage);
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function computeScrollRatio() {
  if (typeof document === 'undefined') return 0;
  const doc = document.documentElement, max = doc ? (doc.scrollHeight || 0) - (doc.clientHeight || 0) : 0;
  return max > 0 ? clamp01(((typeof window !== 'undefined' ? window.scrollY : 0) || doc?.scrollTop || 0) / max) : 0;
}

function readActiveMediaTime() {
  try { for (const m of $$('#content video, #content audio')) { const t = Number(m?.currentTime); if (Number.isFinite(t) && t > 0) return Math.round(t * 100) / 100; } } catch (_) {}
  return 0;
}

function makeTabRecord(raw, forceNonLocal) {
  const s = raw && typeof raw === 'object' ? raw : {}, path = String(s.path || '').trim();
  const isWebLocal = forceNonLocal ? false : Boolean(s.isWebLocal);
  const pg = Number(s.pdfFlowPage), mt = Number(s.mediaTime), ts = Number(s.updatedAt);
  return {
    id: 'tab-' + (++tabSeq), path, title: String(s.title || (path ? baseName(path) : '') || path),
    kind: String(s.kind || (path ? kindOf(path) : '')), isWebLocal, fileObj: isWebLocal && s.fileObj ? s.fileObj : null,
    scrollRatio: typeof s.scrollRatio === 'number' ? clamp01(s.scrollRatio) : 0,
    bilingualMode: typeof s.bilingualMode === 'string' && s.bilingualMode ? s.bilingualMode : 'off',
    pdfFlowActive: Boolean(s.pdfFlowActive), pdfFlowPage: Number.isFinite(pg) && pg >= 1 ? Math.floor(pg) : 1,
    pdfFlowView: typeof s.pdfFlowView === 'string' && s.pdfFlowView ? s.pdfFlowView : 'dual',
    pdfFlowGran: typeof s.pdfFlowGran === 'string' && s.pdfFlowGran ? s.pdfFlowGran : 'para',
    pdfViewerPage: Number.isFinite(Number(s.pdfViewerPage)) && Number(s.pdfViewerPage) >= 1 ? Math.floor(Number(s.pdfViewerPage)) : 0,
    pdfViewerMode: typeof s.pdfViewerMode === 'string' && s.pdfViewerMode ? s.pdfViewerMode : 'src',
    mediaTime: Number.isFinite(mt) && mt >= 0 ? Math.round(mt * 100) / 100 : 0,
    updatedAt: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
  };
}

const serializeTab = (t) => ({
  path: t.path, title: t.title, kind: t.kind, scrollRatio: clamp01(t.scrollRatio), bilingualMode: t.bilingualMode || 'off',
  pdfFlowActive: Boolean(t.pdfFlowActive), pdfFlowPage: t.pdfFlowPage >= 1 ? t.pdfFlowPage : 1,
  pdfFlowView: t.pdfFlowView || 'dual', pdfFlowGran: t.pdfFlowGran || 'para',
  pdfViewerPage: t.pdfViewerPage >= 1 ? t.pdfViewerPage : 0, pdfViewerMode: t.pdfViewerMode || 'src',
  mediaTime: Number.isFinite(t.mediaTime) ? t.mediaTime : 0, updatedAt: Number.isFinite(t.updatedAt) ? t.updatedAt : Date.now(),
});

function sanitizePersistedItems(rawItems) {
  const seen = new Set(), out = [];
  for (const item of Array.isArray(rawItems) ? rawItems : []) {
    if (out.length >= MAX_TABS || !item || typeof item !== 'object' || item.isWebLocal) continue;
    const p = String(item.path || '').trim(), norm = p && !isVirtual(p) ? normalizeTabPath(p) : '';
    if (!norm || seen.has(norm)) continue;
    seen.add(norm); out.push(makeTabRecord(item, true));
  }
  return out;
}

function persistTabs() {
  const items = tabs.filter(isPersistable).slice(0, MAX_TABS).map(serializeTab);
  const active = tabs.find((t) => t.id === activeTabId) || null;
  writeStore(storageKey(), JSON.stringify({ version: 1, activePath: isPersistable(active) ? active.path : '', items }));
}

export function getCachedText(fp) { const e = textCache.get(normalizeTabPath(fp)); if (!e) return null; e.at = Date.now(); return e.data; }
export function setCachedText(fp, data) { const k = normalizeTabPath(fp); if (k && data != null) textCache.set(k, { data, at: Date.now() }); }
export function invalidateCachedText(fp) { const k = normalizeTabPath(fp); if (k) { textCache.delete(k); domViewCache.delete(k); } }
export function getCachedDomView(fp) {
  const k = normalizeTabPath(fp);
  if (!k || !domViewCache.has(k)) return null;
  const e = domViewCache.get(k); domViewCache.delete(k);
  return e?.frag?.childNodes?.length ? e : null;
}
export function setCachedDomView(fp, e) { const k = normalizeTabPath(fp); if (k && e?.frag?.childNodes?.length) domViewCache.set(k, e); }
export function invalidateCachedDomView(fp) { if (!fp) domViewCache.clear(); else { const k = normalizeTabPath(fp); if (k) domViewCache.delete(k); } }

export function captureCurrentDomView(filePath, opts = {}) {
  if (!filePath) return false;
  const prevKind = kindOf(filePath), contentEl = $('#content');
  if (!opts.ready || opts.biMode !== 'off' || typeof document === 'undefined' || typeof document.createDocumentFragment !== 'function' ||
      !contentEl?.childNodes.length || contentEl.querySelector?.('iframe, video, audio') ||
      (prevKind !== 'markdown' && prevKind !== 'html' && prevKind !== 'text')) {
    invalidateCachedDomView(filePath); return false;
  }
  const frag = document.createDocumentFragment();
  while (contentEl.firstChild) frag.appendChild(contentEl.firstChild);
  setCachedDomView(filePath, {
    frag, kind: prevKind, translatable: Boolean(state.translatable), docLang: state.docLang || '',
    lightboxItems: Array.isArray(state.lightboxItems) ? state.lightboxItems.slice() : [],
    statusInfo: state.statusInfo ? { ...state.statusInfo } : null,
  });
  return true;
}

export function loadPersistedTabs() {
  const parsed = readJsonStore(storageKey(), null);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items) || (parsed.version !== 1 && parsed.version !== undefined)) return { version: 1, activePath: '', items: [] };
  return { version: 1, activePath: typeof parsed.activePath === 'string' && !isVirtual(parsed.activePath) ? parsed.activePath.trim() : '', items: sanitizePersistedItems(parsed.items) };
}

export function setTabsForBoot(persistedTabs, activePath) {
  const rawItems = Array.isArray(persistedTabs) ? persistedTabs : persistedTabs?.items;
  const target = typeof activePath === 'string' ? activePath.trim() : (typeof persistedTabs?.activePath === 'string' ? persistedTabs.activePath.trim() : '');
  tabs = sanitizePersistedItems(rawItems);
  const norm = normalizeTabPath(target);
  activeTabId = (norm && tabs.find((t) => normalizeTabPath(t.path) === norm)?.id) || tabs[0]?.id || '';
  renderTabBar(); persistTabs();
  return getTabs();
}

export function captureActiveTabSnapshot(opts) {
  const tab = tabs.find((t) => t.id === activeTabId);
  if (!tab) return null;
  tab.scrollRatio = computeScrollRatio();
  const mode = actions.getBiMode?.();
  if (typeof mode === 'string' && mode) tab.bilingualMode = mode;
  const pf = state.pdfFlow, pv = state.pdfViewer;
  if (pf) { tab.pdfFlowActive = Boolean(pf.active); tab.pdfFlowPage = getPdfFlowPage(pf); if (pf.view) tab.pdfFlowView = pf.view; if (pf.gran) tab.pdfFlowGran = pf.gran; }
  else tab.pdfFlowActive = false;
  if (pv?.ready) { tab.pdfViewerPage = getPdfFlowPage(pv); tab.pdfViewerMode = pv.mode || 'src'; }
  tab.mediaTime = readActiveMediaTime(); tab.updatedAt = Date.now();
  if (!opts?.skipPersist) persistTabs();
  return { ...tab };
}

export function registerTabForFile(info) {
  if (!info || typeof info !== 'object') return null;
  const rawPath = String(info.path || '').trim();
  if (!rawPath) return null;
  const isWebLocal = Boolean(info.isWebLocal), fileObj = isWebLocal && info.fileObj ? info.fileObj : null;
  let tab = isWebLocal ? tabs.find((t) => t.isWebLocal && (fileObj ? t.fileObj === fileObj : t.path === rawPath))
    : tabs.find((t) => !t.isWebLocal && normalizeTabPath(t.path) === normalizeTabPath(rawPath));
  if (tab) {
    if (info.title) tab.title = String(info.title);
    if (info.kind) tab.kind = String(info.kind);
    if (isWebLocal && fileObj) tab.fileObj = fileObj;
    tab.updatedAt = Date.now();
  } else {
    if (tabs.length >= MAX_TABS) {
      let evictIdx = 0, oldest = Infinity;
      tabs.forEach((t, i) => { if (t.id !== activeTabId && t.updatedAt < oldest) { oldest = t.updatedAt; evictIdx = i; } });
      const [evicted] = tabs.splice(evictIdx, 1);
      if (evicted?.path) invalidateCachedDomView(evicted.path);
    }
    tabs.push((tab = makeTabRecord(info, false)));
  }
  activeTabId = tab.id; renderTabBar(); persistTabs();
  return tab;
}

export function activateTab(tabId, opts) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab || tab.id === activeTabId) return false;
  if (activeTabId) captureActiveTabSnapshot({ skipPersist: true });
  activeTabId = tab.id; tab.updatedAt = Date.now(); renderTabBar(); persistTabs();
  const payload = { fromTab: true, fromCloseTab: Boolean(opts?.fromCloseTab), tabSnapshot: { ...tab } };
  if (tab.isWebLocal && tab.fileObj) return actions.openWebLocalFile ? actions.openWebLocalFile(tab.fileObj, payload) : true;
  if (!tab.isWebLocal && tab.path) return actions.openFile ? actions.openFile(tab.path, payload) : true;
  return false;
}

export function closeTab(tabId) {
  const idx = tabs.findIndex((t) => t.id === (tabId || activeTabId));
  if (idx < 0) return false;
  const wasActive = tabs[idx].id === activeTabId;
  if (wasActive) captureActiveTabSnapshot({ skipPersist: true });
  const [removed] = tabs.splice(idx, 1);
  if (removed?.path) invalidateCachedDomView(removed.path);
  if (isPersistable(removed)) { closedStack.push(serializeTab(removed)); if (closedStack.length > MAX_CLOSED) closedStack.shift(); }
  if (!wasActive) { renderTabBar(); persistTabs(); return true; }
  if (tabs.length) { activeTabId = ''; return activateTab(tabs[Math.min(idx, tabs.length - 1)].id, { fromCloseTab: true }); }
  activeTabId = ''; renderTabBar(); persistTabs(); actions.showWelcome?.();
  return true;
}

export function reopenLastClosedTab() {
  while (closedStack.length) {
    const rec = closedStack.pop();
    if (rec?.path) return actions.openFile ? actions.openFile(rec.path, { tabSnapshot: { ...rec } }) : true;
  }
  return false;
}

export function reorderTab(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return false;
  const fromIdx = tabs.findIndex((t) => t.id === fromId), toIdx = tabs.findIndex((t) => t.id === toId);
  if (fromIdx < 0 || toIdx < 0) return false;
  tabs.splice(toIdx, 0, tabs.splice(fromIdx, 1)[0]);
  renderTabBar(); persistTabs(); return true;
}

const clearDragClasses = () => Array.from((byId('tabbar-list') || byId('tabbar'))?.querySelectorAll?.('.tab-item') || []).forEach((n) => n.classList?.remove('dragging', 'drag-over'));

export function renderTabBar() {
  if (typeof document === 'undefined') return;
  document.body?.classList?.toggle('has-tabs', tabs.length > 0);
  const bar = byId('tabbar'), list = byId('tabbar-list') || bar;
  if (bar) bar.hidden = tabs.length === 0;
  if (!list) return;
  if (!list.getAttribute?.('role')) list.setAttribute?.('role', 'tablist');
  list.innerHTML = '';
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : list;
  for (const tab of tabs) {
    const isActive = tab.id === activeTabId, title = tab.title || baseName(tab.path) || tab.path;
    const fmt = formatStyleOf(tab.path || title, tab.kind);
    const node = document.createElement('div');
    node.className = 'tab-item' + (isActive ? ' active' : '');
    node.draggable = true; node.title = tab.path || title;
    if (node.dataset) node.dataset.tabId = tab.id;
    applyFormatStyle(node, fmt);
    for (const [k, v] of [['role', 'tab'], ['aria-selected', String(isActive)], ['tabindex', isActive ? '0' : '-1'], ['draggable', 'true'], ['data-tab-id', tab.id], ['title', tab.path || title]]) node.setAttribute(k, v);
    const ico = createFormatIcon(fmt, 'tab-ico');
    const label = document.createElement('span'); label.className = 'tab-label'; label.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button'; closeBtn.className = 'tab-close'; closeBtn.textContent = '×'; closeBtn.title = '关闭标签 (Ctrl+W)';
    if (closeBtn.dataset) closeBtn.dataset.tabId = tab.id;
    for (const [k, v] of [['title', '关闭标签 (Ctrl+W)'], ['aria-label', '关闭 ' + title], ['data-tab-id', tab.id]]) closeBtn.setAttribute(k, v);
    closeBtn.addEventListener('click', (e) => { stopEv(e); closeTab(tab.id); });
    node.addEventListener('click', (e) => { stopEv(e); activateTab(tab.id); });
    node.addEventListener('mousedown', (e) => { if (e?.button === 1) { preventEv(e); stopEv(e); } });
    node.addEventListener('auxclick', (e) => { if (e?.button === 1) { preventEv(e); stopEv(e); closeTab(tab.id); } });
    node.addEventListener('dragstart', (e) => { stopEv(e); draggingTabId = tab.id; node.classList?.add('dragging'); try { if (e?.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData?.('text/plain', tab.id); } } catch (_) {} });
    node.addEventListener('dragover', (e) => {
      if (!draggingTabId) return;
      stopEv(e); preventEv(e);
      try { if (e?.dataTransfer) e.dataTransfer.dropEffect = 'move'; } catch (_) {}
      Array.from((byId('tabbar-list') || byId('tabbar'))?.querySelectorAll?.('.tab-item.drag-over') || []).forEach((n) => { if (n !== node) n.classList?.remove('drag-over'); });
      if (tab.id !== draggingTabId) node.classList?.add('drag-over');
    });
    node.addEventListener('drop', (e) => { stopEv(e); const f = draggingTabId || e?.dataTransfer?.getData?.('text/plain') || ''; draggingTabId = ''; clearDragClasses(); if (f) { preventEv(e); if (f !== tab.id) reorderTab(f, tab.id); } });
    node.addEventListener('dragend', (e) => { stopEv(e); draggingTabId = ''; clearDragClasses(); });
    node.appendChild(ico); node.appendChild(label); node.appendChild(closeBtn);
    frag.appendChild(node);
  }
  if (frag !== list) list.appendChild(frag);
}

function onTabsKeyDown(e) {
  if (!e || isModalOpen('trans-modal') || isEditableTarget(e)) return;
  const key = String(e.key || ''), lower = key.toLowerCase(), mod = Boolean(e.ctrlKey || e.metaKey);
  if (e.ctrlKey && !e.altKey && !e.metaKey && key === 'Tab' && tabs.length) {
    preventEv(e); if (tabs.length < 2) return;
    activateTab(tabs[(Math.max(0, tabs.findIndex((t) => t.id === activeTabId)) + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length].id);
  } else if (mod && !e.shiftKey && !e.altKey && lower === 'w' && activeTabId) { preventEv(e); closeTab(activeTabId); }
  else if (mod && e.shiftKey && !e.altKey && lower === 't' && closedStack.length) { preventEv(e); reopenLastClosedTab(); }
  else if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(key) && tabs.length) {
    const idx = key === '9' ? tabs.length - 1 : parseInt(key, 10) - 1;
    if (idx < tabs.length) { preventEv(e); activateTab(tabs[idx].id); }
  }
}

function syncTabsFromStorage() {
  const saved = loadPersistedTabs();
  if (!saved.items.length && !tabs.some(isPersistable)) return;
  const byPath = new Map(tabs.filter(isPersistable).map((t) => [normalizeTabPath(t.path), t]));
  tabs = saved.items.map((rec) => {
    const cur = byPath.get(normalizeTabPath(rec.path));
    if (cur && cur.id !== activeTabId && rec.updatedAt > cur.updatedAt) Object.assign(cur, serializeTab(rec));
    return cur || rec;
  }).concat(tabs.filter((t) => !isPersistable(t)));
  if (activeTabId && !tabs.some((t) => t.id === activeTabId)) {
    activeTabId = (saved.activePath && tabs.find((t) => !t.isWebLocal && normalizeTabPath(t.path) === normalizeTabPath(saved.activePath))?.id) || tabs[0]?.id || '';
  }
  renderTabBar();
}

export function initTabs() {
  if (initialized) return;
  initialized = true;
  const saved = loadPersistedTabs();
  if (saved.items.length && !tabs.length) {
    tabs = saved.items;
    activeTabId = (saved.activePath && tabs.find((t) => normalizeTabPath(t.path) === normalizeTabPath(saved.activePath))?.id) || tabs[0].id;
  }
  renderTabBar();
  document?.addEventListener?.('keydown', onTabsKeyDown);
  window?.addEventListener?.('folioprism:state-external-sync', (ev) => { if (ev?.detail?.key === storageKey()) syncTabsFromStorage(); });
}

export const getTabs = () => tabs.map((t) => ({ ...t }));
export const getActiveTab = () => { const t = tabs.find((x) => x.id === activeTabId); return t ? { ...t } : null; };
export const getTabsState = () => ({ tabs: getTabs(), activeTabId, activeTab: getActiveTab(), closedCount: closedStack.length, textCacheSize: textCache.size, domViewCacheSize: domViewCache.size });

export async function applyTabSnapshot(snap, isStillCurrent) {
  if (!snap || (typeof isStillCurrent === 'function' && !isStillCurrent())) return false;
  let handled = false;
  if (snap.pdfFlowActive && state.pdfFlow?.toggle) {
    await state.pdfFlow.toggle(true);
    if (typeof isStillCurrent === 'function' && !isStillCurrent()) return true;
    if (snap.pdfFlowView) state.pdfFlow.setView?.(snap.pdfFlowView);
    if (snap.pdfFlowGran) state.pdfFlow.setGran?.(snap.pdfFlowGran);
    if (snap.pdfFlowPage > 0) { state.pdfFlow.goToPage?.(snap.pdfFlowPage); handled = true; }
  } else if (!snap.pdfFlowActive && state.pdfViewer && (snap.pdfViewerPage > 1 || (snap.pdfViewerMode && snap.pdfViewerMode !== 'src'))) {
    await state.pdfViewer.readyPromise;
    if (typeof isStillCurrent === 'function' && !isStillCurrent()) return true;
    if (state.pdfViewer?.ready) {
      if (snap.pdfViewerPage > 1) { state.pdfViewer.goToPage?.(snap.pdfViewerPage, { silent: true, instant: true }); handled = true; }
      if (snap.pdfViewerMode === 'dual' || snap.pdfViewerMode === 'mono') state.pdfViewer.setMode?.(snap.pdfViewerMode);
    }
  }
  if (typeof snap.scrollRatio === 'number' && Number.isFinite(snap.scrollRatio) && !handled) {
    const doc = document.documentElement, max = Math.max(0, (doc.scrollHeight || 0) - (doc.clientHeight || 0));
    window.scrollTo({ top: Math.round(clamp01(snap.scrollRatio) * max), left: 0, behavior: 'instant' });
    handled = true;
  }
  if (typeof snap.mediaTime === 'number' && snap.mediaTime > 0) {
    const m = $('#content video, #content audio');
    if (m) { const seek = () => { try { m.currentTime = snap.mediaTime; } catch (_) {} }; m.readyState >= 1 ? seek() : m.addEventListener?.('loadedmetadata', seek, { once: true }); }
  }
  if (state.translatable && (snap.bilingualMode === 'dual' || snap.bilingualMode === 'zh')) {
    if (!state.docLang) state.docLang = actions.guessDocLang?.(($('#content').textContent || '').slice(0, 2000)) || '';
    actions.setBilingualMode?.(snap.bilingualMode, { autoResume: true });
  }
  return handled;
}
