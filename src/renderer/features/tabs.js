/* ==========================================================================
   FolioPrism（棱阅）—— 轻量级多标签页与文档快照管理（P1.1）
   单活动文档容器 + 轻量快照切换，附带文本 LRU 缓存与会话持久化。
   ========================================================================== */

import { $, $$, baseName, kindOf } from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';

const MAX_TABS = 20;
const MAX_CLOSED = 20;
const TEXT_CACHE_MAX = 8;
const VIRTUAL_PREFIX = '__onboarding__/';

let tabs = [];
let activeTabId = '';
const closedStack = [];
const textCache = new Map();
let tabSeq = 0;
let draggingTabId = '';
let initialized = false;

const byId = (id) => (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(id) : null);
const storageKey = () => (LS && LS.tabs) || 'media-reader/tabs';
const preventEv = (e) => { if (e && typeof e.preventDefault === 'function') e.preventDefault(); };
const stopEv = (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); };
const clamp01 = (n) => { const v = Number(n); return Number.isFinite(v) ? Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000 : 0; };
const isVirtualPath = (p) => String(p == null ? '' : p).trim().replace(/\\/g, '/').startsWith(VIRTUAL_PREFIX);
const isPersistableTab = (t) => Boolean(t && !t.isWebLocal && String(t.path || '').trim() && !isVirtualPath(t.path));
const isModalOpen = () => { const m = byId('trans-modal'); return Boolean(m && !m.hidden); };
const getTabIdFromEl = (el) => (el ? ((typeof el.getAttribute === 'function' && el.getAttribute('data-tab-id')) || (el.dataset && el.dataset.tabId) || '') : '');

function getPdfFlowPage(pf) {
  if (!pf) return 1;
  const raw = typeof pf.currentPage === 'function' ? pf.currentPage()
    : typeof pf.getCurrentPage === 'function' ? pf.getCurrentPage() : pf.currentPage;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function computeScrollRatio() {
  if (typeof document === 'undefined') return 0;
  const doc = document.documentElement;
  const max = doc ? (doc.scrollHeight || 0) - (doc.clientHeight || 0) : 0;
  const y = (typeof window !== 'undefined' ? window.scrollY : 0) || (doc && doc.scrollTop) || 0;
  return max > 0 ? clamp01(y / max) : 0;
}

function readActiveMediaTime() {
  if (typeof document === 'undefined') return 0;
  try {
    for (const m of $$('#content video, #content audio')) {
      const t = Number(m && m.currentTime);
      if (Number.isFinite(t) && t > 0) return Math.round(t * 100) / 100;
    }
  } catch (_) { /* ignore */ }
  return 0;
}

function isEditableEl(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable) ||
    Boolean(typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true');
}

function isEditableTarget(e) {
  return isEditableEl(e && e.target) || isEditableEl(typeof document !== 'undefined' ? document.activeElement : null);
}

function makeTabRecord(raw, forceNonLocal) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const path = String(s.path || '').trim();
  const isWebLocal = forceNonLocal ? false : Boolean(s.isWebLocal);
  const pg = Number(s.pdfFlowPage);
  const mt = Number(s.mediaTime);
  const ts = Number(s.updatedAt);
  return {
    id: 'tab-' + (++tabSeq),
    path,
    title: String(s.title || (path ? baseName(path) : '') || path),
    kind: String(s.kind || (path ? kindOf(path) : '')),
    isWebLocal,
    fileObj: isWebLocal && s.fileObj ? s.fileObj : null,
    scrollRatio: typeof s.scrollRatio === 'number' ? clamp01(s.scrollRatio) : 0,
    bilingualMode: typeof s.bilingualMode === 'string' && s.bilingualMode ? s.bilingualMode : 'off',
    pdfFlowActive: Boolean(s.pdfFlowActive),
    pdfFlowPage: Number.isFinite(pg) && pg >= 1 ? Math.floor(pg) : 1,
    pdfFlowView: typeof s.pdfFlowView === 'string' && s.pdfFlowView ? s.pdfFlowView : 'dual',
    pdfFlowGran: typeof s.pdfFlowGran === 'string' && s.pdfFlowGran ? s.pdfFlowGran : 'para',
    mediaTime: Number.isFinite(mt) && mt >= 0 ? Math.round(mt * 100) / 100 : 0,
    updatedAt: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
  };
}

function serializeTab(t) {
  return {
    path: t.path, title: t.title, kind: t.kind, scrollRatio: clamp01(t.scrollRatio),
    bilingualMode: t.bilingualMode || 'off', pdfFlowActive: Boolean(t.pdfFlowActive),
    pdfFlowPage: t.pdfFlowPage >= 1 ? t.pdfFlowPage : 1,
    pdfFlowView: t.pdfFlowView || 'dual', pdfFlowGran: t.pdfFlowGran || 'para',
    mediaTime: typeof t.mediaTime === 'number' && Number.isFinite(t.mediaTime) ? t.mediaTime : 0,
    updatedAt: typeof t.updatedAt === 'number' && Number.isFinite(t.updatedAt) ? t.updatedAt : Date.now(),
  };
}

function sanitizePersistedItems(rawItems) {
  const seen = new Set();
  const out = [];
  if (!Array.isArray(rawItems)) return out;
  for (let i = 0; i < rawItems.length && out.length < MAX_TABS; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object' || item.isWebLocal) continue;
    const p = String(item.path || '').trim();
    const norm = p && !isVirtualPath(p) ? normalizeTabPath(p) : '';
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(makeTabRecord(item, true));
  }
  return out;
}

function persistTabs() {
  if (typeof localStorage === 'undefined') return;
  const items = tabs.filter(isPersistableTab).slice(0, MAX_TABS).map(serializeTab);
  const active = tabs.find((t) => t.id === activeTabId) || null;
  const activePath = isPersistableTab(active) ? active.path : '';
  try { localStorage.setItem(storageKey(), JSON.stringify({ version: 1, activePath, items })); } catch (_) {}
}

/* ----------------------------------------------------- 路径归一化 & 文本缓存 */

export function normalizeTabPath(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  if (/^[A-Za-z]:/.test(s)) {
    const slashed = s.replace(/\\/g, '/').replace(/\/+/g, '/');
    return (slashed.length > 3 ? slashed.replace(/\/+$/, '') : slashed).toLowerCase();
  }
  if (/^\\\\/.test(s)) return ('//' + s.slice(2).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '')).toLowerCase();
  if (s.startsWith('//')) return '//' + s.slice(2).replace(/\/+/g, '/').replace(/\/+$/, '');
  const collapsed = s.replace(/\/+/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

export function getCachedText(filePath) {
  const key = normalizeTabPath(filePath);
  if (!key || !textCache.has(key)) return null;
  const entry = textCache.get(key);
  textCache.delete(key);
  entry.at = Date.now();
  textCache.set(key, entry);
  return entry.data;
}

export function setCachedText(filePath, data) {
  const key = normalizeTabPath(filePath);
  if (!key || data == null) return;
  if (textCache.has(key)) textCache.delete(key);
  textCache.set(key, { data, at: Date.now() });
  while (textCache.size > TEXT_CACHE_MAX) {
    const oldest = textCache.keys().next().value;
    if (oldest === undefined) break;
    textCache.delete(oldest);
  }
}

export function invalidateCachedText(filePath) {
  const key = normalizeTabPath(filePath);
  if (key) {
    textCache.delete(key);
    domViewCache.delete(key);
  }
}

const DOM_VIEW_CACHE_MAX = 6;
const domViewCache = new Map();

export function getCachedDomView(filePath) {
  const key = normalizeTabPath(filePath);
  if (!key || !domViewCache.has(key)) return null;
  const entry = domViewCache.get(key);
  domViewCache.delete(key);
  if (!entry || !entry.frag || !entry.frag.childNodes || !entry.frag.childNodes.length) return null;
  return entry;
}

export function setCachedDomView(filePath, entry) {
  const key = normalizeTabPath(filePath);
  if (!key || !entry || !entry.frag || !entry.frag.childNodes || !entry.frag.childNodes.length) return;
  if (domViewCache.has(key)) domViewCache.delete(key);
  domViewCache.set(key, entry);
  while (domViewCache.size > DOM_VIEW_CACHE_MAX) {
    domViewCache.delete(domViewCache.keys().next().value);
  }
}

export function invalidateCachedDomView(filePath) {
  if (!filePath) { domViewCache.clear(); return; }
  const key = normalizeTabPath(filePath);
  if (key) domViewCache.delete(key);
}

export function captureCurrentDomView(filePath, opts) {
  if (!filePath) return false;
  const o = opts || {};
  const prevKind = kindOf(filePath);
  const contentEl = $('#content');
  const canFrag = typeof document !== 'undefined' && typeof document.createDocumentFragment === 'function';
  const hasMedia = Boolean(contentEl && typeof contentEl.querySelector === 'function' && contentEl.querySelector('iframe, video, audio'));
  if (!o.ready || o.biMode !== 'off' || !canFrag || !contentEl || !contentEl.childNodes.length ||
      hasMedia || (prevKind !== 'markdown' && prevKind !== 'html' && prevKind !== 'text')) {
    invalidateCachedDomView(filePath);
    return false;
  }
  const frag = document.createDocumentFragment();
  while (contentEl.firstChild) frag.appendChild(contentEl.firstChild);
  setCachedDomView(filePath, {
    frag,
    kind: prevKind,
    translatable: Boolean(state.translatable),
    docLang: state.docLang || '',
    lightboxItems: Array.isArray(state.lightboxItems) ? state.lightboxItems.slice() : [],
  });
  return true;
}



/* -------------------------------------------------------- 持久化读取 & 启动同步 */

export function loadPersistedTabs() {
  const empty = { version: 1, activePath: '', items: [] };
  if (typeof localStorage === 'undefined') return empty;
  let parsed = null;
  try {
    const raw = localStorage.getItem(storageKey());
    if (!raw) return empty;
    parsed = JSON.parse(raw);
  } catch (_) { return empty; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return empty;
  if (parsed.version !== 1 && parsed.version !== undefined) return empty;
  const activePath = typeof parsed.activePath === 'string' && !isVirtualPath(parsed.activePath) ? parsed.activePath.trim() : '';
  return { version: 1, activePath, items: sanitizePersistedItems(parsed.items) };
}

export function getRestorableTabs() { return loadPersistedTabs(); }

export function setTabsForBoot(persistedTabs, activePath) {
  const rawItems = Array.isArray(persistedTabs) ? persistedTabs : (persistedTabs && persistedTabs.items);
  const target = typeof activePath === 'string' ? activePath.trim()
    : (persistedTabs && typeof persistedTabs.activePath === 'string' ? persistedTabs.activePath.trim() : '');
  tabs = sanitizePersistedItems(rawItems);
  const norm = normalizeTabPath(target);
  const hit = norm ? tabs.find((t) => normalizeTabPath(t.path) === norm) : null;
  activeTabId = hit ? hit.id : (tabs[0] ? tabs[0].id : '');
  renderTabBar();
  persistTabs();
  return getTabs();
}

/* ----------------------------------------------------------- 标签快照与操作 */

export function captureActiveTabSnapshot() {
  const tab = tabs.find((t) => t.id === activeTabId);
  if (!tab) return null;
  tab.scrollRatio = computeScrollRatio();
  if (typeof actions.getBiMode === 'function') {
    const mode = actions.getBiMode();
    if (typeof mode === 'string' && mode) tab.bilingualMode = mode;
  }
  const pf = state.pdfFlow;
  if (pf) {
    tab.pdfFlowActive = Boolean(pf.active);
    tab.pdfFlowPage = getPdfFlowPage(pf);
    if (typeof pf.view === 'string' && pf.view) tab.pdfFlowView = pf.view;
    if (typeof pf.gran === 'string' && pf.gran) tab.pdfFlowGran = pf.gran;
  } else {
    tab.pdfFlowActive = false;
  }
  tab.mediaTime = readActiveMediaTime();
  tab.updatedAt = Date.now();
  persistTabs();
  return { ...tab };
}

export function registerTabForFile(info) {
  if (!info || typeof info !== 'object') return null;
  const rawPath = String(info.path || '').trim();
  if (!rawPath) return null;
  const isWebLocal = Boolean(info.isWebLocal);
  const fileObj = isWebLocal && info.fileObj ? info.fileObj : null;
  let tab = isWebLocal
    ? (fileObj ? tabs.find((t) => t.isWebLocal && t.fileObj === fileObj) : tabs.find((t) => t.isWebLocal && t.path === rawPath))
    : tabs.find((t) => !t.isWebLocal && normalizeTabPath(t.path) === normalizeTabPath(rawPath));
  if (tab) {
    if (info.title) tab.title = String(info.title);
    if (info.kind) tab.kind = String(info.kind);
    if (isWebLocal && fileObj) tab.fileObj = fileObj;
    tab.updatedAt = Date.now();
  } else {
    if (tabs.length >= MAX_TABS) {
      let evictIdx = -1;
      let oldestAt = Infinity;
      for (let i = 0; i < tabs.length; i++) {
        if (tabs[i].id !== activeTabId && tabs[i].updatedAt < oldestAt) { oldestAt = tabs[i].updatedAt; evictIdx = i; }
      }
      const [evicted] = tabs.splice(evictIdx >= 0 ? evictIdx : 0, 1);
      if (evicted && evicted.path) invalidateCachedDomView(evicted.path);
    }
    tab = makeTabRecord(info, false);
    tabs.push(tab);
  }
  activeTabId = tab.id;
  renderTabBar();
  persistTabs();
  return tab;
}

export function activateTab(tabId, opts) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab || tab.id === activeTabId) return false;
  if (activeTabId) captureActiveTabSnapshot();
  activeTabId = tab.id;
  tab.updatedAt = Date.now();
  renderTabBar();
  persistTabs();
  const snapshot = { ...tab };
  const fromCloseTab = Boolean(opts && opts.fromCloseTab);
  if (tab.isWebLocal && tab.fileObj) {
    return typeof actions.openWebLocalFile === 'function' ? actions.openWebLocalFile(tab.fileObj, { fromTab: true, fromCloseTab, tabSnapshot: snapshot }) : true;
  }
  if (!tab.isWebLocal && tab.path) {
    return typeof actions.openFile === 'function' ? actions.openFile(tab.path, { fromTab: true, fromCloseTab, tabSnapshot: snapshot }) : true;
  }
  return false;
}

export function closeTab(tabId) {
  const idx = tabs.findIndex((t) => t.id === (tabId || activeTabId));
  if (idx < 0) return false;
  const wasActive = tabs[idx].id === activeTabId;
  if (wasActive) captureActiveTabSnapshot();
  const [removed] = tabs.splice(idx, 1);
  if (removed && removed.path) invalidateCachedDomView(removed.path);
  if (isPersistableTab(removed)) {
    closedStack.push(serializeTab(removed));
    if (closedStack.length > MAX_CLOSED) closedStack.shift();
  }
  if (!wasActive) { renderTabBar(); persistTabs(); return true; }
  if (tabs.length > 0) {
    const neighbor = tabs[Math.min(idx, tabs.length - 1)];
    activeTabId = '';
    return activateTab(neighbor.id, { fromCloseTab: true });
  }
  activeTabId = '';
  renderTabBar();
  persistTabs();
  if (typeof actions.showWelcome === 'function') actions.showWelcome();
  return true;
}

export function reopenLastClosedTab() {
  while (closedStack.length > 0) {
    const rec = closedStack.pop();
    if (!rec || !rec.path) continue;
    return typeof actions.openFile === 'function' ? actions.openFile(rec.path, { tabSnapshot: { ...rec } }) : true;
  }
  return false;
}

export function reorderTab(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return false;
  const fromIdx = tabs.findIndex((t) => t.id === fromId);
  const toIdx = tabs.findIndex((t) => t.id === toId);
  if (fromIdx < 0 || toIdx < 0) return false;
  const [moved] = tabs.splice(fromIdx, 1);
  tabs.splice(toIdx, 0, moved);
  renderTabBar();
  persistTabs();
  return true;
}

/* -------------------------------------------------------- 拖拽、渲染与初始化 */

function clearDragClasses() {
  const list = byId('tabbar-list') || byId('tabbar');
  if (list && typeof list.querySelectorAll === 'function') {
    Array.from(list.querySelectorAll('.tab-item')).forEach((el) => el && el.classList && el.classList.remove('dragging', 'drag-over'));
  }
}

function onDragStart(tabEl, e) {
  const id = getTabIdFromEl(tabEl);
  if (!id) return;
  draggingTabId = id;
  if (tabEl.classList) tabEl.classList.add('dragging');
  if (e && e.dataTransfer) {
    try { e.dataTransfer.effectAllowed = 'move'; if (typeof e.dataTransfer.setData === 'function') e.dataTransfer.setData('text/plain', id); } catch (_) {}
  }
}

function onDragOver(tabEl, e) {
  const toId = draggingTabId ? getTabIdFromEl(tabEl) : '';
  if (!toId) return;
  preventEv(e);
  if (e && e.dataTransfer) { try { e.dataTransfer.dropEffect = 'move'; } catch (_) {} }
  const list = byId('tabbar-list') || byId('tabbar');
  if (list && typeof list.querySelectorAll === 'function') {
    Array.from(list.querySelectorAll('.tab-item.drag-over')).forEach((el) => { if (el !== tabEl && el.classList) el.classList.remove('drag-over'); });
  }
  if (toId !== draggingTabId && tabEl.classList) tabEl.classList.add('drag-over');
}

function onDrop(tabEl, e) {
  const fromId = draggingTabId || (e && e.dataTransfer && typeof e.dataTransfer.getData === 'function' ? e.dataTransfer.getData('text/plain') : '');
  const toId = getTabIdFromEl(tabEl);
  draggingTabId = '';
  clearDragClasses();
  if (!fromId || !toId) return;
  preventEv(e);
  if (fromId !== toId) reorderTab(fromId, toId);
}

function onDragEnd() { draggingTabId = ''; clearDragClasses(); }

export function renderTabBar() {
  if (typeof document === 'undefined') return;
  if (document.body && document.body.classList) document.body.classList.toggle('has-tabs', tabs.length > 0);
  const bar = byId('tabbar');
  if (bar) bar.hidden = tabs.length === 0;
  const list = byId('tabbar-list') || bar;
  if (!list) return;
  if (typeof list.setAttribute === 'function' && (!list.getAttribute || !list.getAttribute('role'))) list.setAttribute('role', 'tablist');
  list.innerHTML = '';

  for (const tab of tabs) {
    const isActive = tab.id === activeTabId;
    const titleText = tab.title || baseName(tab.path) || tab.path;
    const el = document.createElement('div');
    el.className = 'tab-item' + (isActive ? ' active' : '');
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', isActive ? 'true' : 'false');
    el.setAttribute('tabindex', isActive ? '0' : '-1');
    el.setAttribute('draggable', 'true');
    el.draggable = true;
    el.setAttribute('data-tab-id', tab.id);
    if (el.dataset) el.dataset.tabId = tab.id;
    el.title = tab.path || titleText;
    el.setAttribute('title', tab.path || titleText);

    const label = document.createElement('span');
    label.className = 'tab-label';
    label.textContent = titleText;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tab-close';
    closeBtn.textContent = '×';
    closeBtn.title = '关闭标签 (Ctrl+W)';
    closeBtn.setAttribute('title', '关闭标签 (Ctrl+W)');
    closeBtn.setAttribute('aria-label', '关闭 ' + titleText);
    closeBtn.setAttribute('data-tab-id', tab.id);
    if (closeBtn.dataset) closeBtn.dataset.tabId = tab.id;

    closeBtn.addEventListener('click', (e) => { stopEv(e); closeTab(tab.id); });
    el.addEventListener('click', (e) => { stopEv(e); activateTab(tab.id); });
    el.addEventListener('mousedown', (e) => { if (e && e.button === 1) { preventEv(e); stopEv(e); } });
    el.addEventListener('auxclick', (e) => { if (e && e.button === 1) { preventEv(e); stopEv(e); closeTab(tab.id); } });
    el.addEventListener('dragstart', (e) => { stopEv(e); onDragStart(el, e); });
    el.addEventListener('dragover', (e) => { stopEv(e); onDragOver(el, e); });
    el.addEventListener('drop', (e) => { stopEv(e); onDrop(el, e); });
    el.addEventListener('dragend', (e) => { stopEv(e); onDragEnd(); });

    el.appendChild(label);
    el.appendChild(closeBtn);
    list.appendChild(el);
  }
}

function bindTabBarDelegation(bar) {
  if (!bar || typeof bar.addEventListener !== 'function') return;
  const closestTab = (t) => (t && typeof t.closest === 'function' ? t.closest('[data-tab-id]') : null);
  bar.addEventListener('click', (e) => {
    const t = e && e.target;
    if (!t || typeof t.closest !== 'function') return;
    const closeEl = t.closest('.tab-close');
    if (closeEl) { const cid = getTabIdFromEl(closeEl) || getTabIdFromEl(closestTab(closeEl)); if (cid) closeTab(cid); return; }
    const tid = getTabIdFromEl(closestTab(t));
    if (tid) activateTab(tid);
  });
  bar.addEventListener('mousedown', (e) => { if (e && e.button === 1 && closestTab(e.target)) preventEv(e); });
  bar.addEventListener('auxclick', (e) => { const tid = e && e.button === 1 ? getTabIdFromEl(closestTab(e.target)) : ''; if (tid) { preventEv(e); closeTab(tid); } });
  bar.addEventListener('dragstart', (e) => { const el = closestTab(e && e.target); if (el) onDragStart(el, e); });
  bar.addEventListener('dragover', (e) => { const el = closestTab(e && e.target); if (el) onDragOver(el, e); });
  bar.addEventListener('drop', (e) => { const el = closestTab(e && e.target); if (el) onDrop(el, e); });
  bar.addEventListener('dragend', onDragEnd);
}

function onTabsKeyDown(e) {
  if (!e || isModalOpen() || isEditableTarget(e)) return;
  const key = String(e.key || '');
  const lower = key.toLowerCase();
  const mod = Boolean(e.ctrlKey || e.metaKey);
  if (e.ctrlKey && !e.altKey && !e.metaKey && key === 'Tab') {
    if (!tabs.length) return;
    preventEv(e);
    if (tabs.length < 2) return;
    const cur = Math.max(0, tabs.findIndex((t) => t.id === activeTabId));
    activateTab(tabs[(cur + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length].id);
  } else if (mod && !e.shiftKey && !e.altKey && lower === 'w' && tabs.length && activeTabId) {
    preventEv(e);
    closeTab(activeTabId);
  } else if (mod && e.shiftKey && !e.altKey && lower === 't' && closedStack.length) {
    preventEv(e);
    reopenLastClosedTab();
  } else if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(key) && tabs.length) {
    const num = parseInt(key, 10);
    const idx = num === 9 ? tabs.length - 1 : num - 1;
    if (idx >= 0 && idx < tabs.length) { preventEv(e); activateTab(tabs[idx].id); }
  }
}

function syncTabsFromStorage() {
  const saved = loadPersistedTabs();
  if (!saved.items.length && !tabs.some(isPersistableTab)) return;
  const existingByPath = new Map();
  for (const t of tabs) {
    if (isPersistableTab(t)) existingByPath.set(normalizeTabPath(t.path), t);
  }
  const nextPersistable = [];
  for (const rec of saved.items) {
    const cur = existingByPath.get(normalizeTabPath(rec.path));
    if (cur) {
      if (cur.id !== activeTabId && rec.updatedAt > cur.updatedAt) {
        cur.title = rec.title;
        cur.kind = rec.kind;
        cur.scrollRatio = rec.scrollRatio;
        cur.bilingualMode = rec.bilingualMode;
        cur.pdfFlowActive = rec.pdfFlowActive;
        cur.pdfFlowPage = rec.pdfFlowPage;
        cur.pdfFlowView = rec.pdfFlowView;
        cur.pdfFlowGran = rec.pdfFlowGran;
        cur.mediaTime = rec.mediaTime;
        cur.updatedAt = rec.updatedAt;
      }
      nextPersistable.push(cur);
    } else {
      nextPersistable.push(rec);
    }
  }
  const localOnly = tabs.filter((t) => !isPersistableTab(t));
  tabs = nextPersistable.concat(localOnly);
  if (activeTabId && !tabs.some((t) => t.id === activeTabId)) {
    const hit = saved.activePath ? tabs.find((t) => !t.isWebLocal && normalizeTabPath(t.path) === normalizeTabPath(saved.activePath)) : null;
    activeTabId = hit ? hit.id : (tabs[0] ? tabs[0].id : '');
  }
  renderTabBar();
}

export function initTabs() {
  if (initialized) return;
  initialized = true;
  const saved = loadPersistedTabs();
  if (saved.items.length && !tabs.length) {
    tabs = saved.items;
    const hit = saved.activePath ? tabs.find((t) => normalizeTabPath(t.path) === normalizeTabPath(saved.activePath)) : null;
    activeTabId = hit ? hit.id : tabs[0].id;
  }
  renderTabBar();
  bindTabBarDelegation(byId('tabbar') || byId('tabbar-list'));
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('keydown', onTabsKeyDown);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', () => captureActiveTabSnapshot());
    window.addEventListener('folioprism:state-external-sync', (ev) => {
      if (ev && ev.detail && ev.detail.key === storageKey()) syncTabsFromStorage();
    });
  }
}

export function getTabs() { return tabs.map((t) => ({ ...t })); }
export function getActiveTab() { const t = tabs.find((x) => x.id === activeTabId); return t ? { ...t } : null; }
export function getTabsState() {
  return { tabs: getTabs(), activeTabId, activeTab: getActiveTab(), closedCount: closedStack.length, textCacheSize: textCache.size, domViewCacheSize: domViewCache.size };
}

export async function applyTabSnapshot(snap, isStillCurrent) {
  if (!snap || (typeof isStillCurrent === 'function' && !isStillCurrent())) return false;
  let handledScroll = false;
  if (snap.pdfFlowActive && state.pdfFlow && typeof state.pdfFlow.toggle === 'function') {
    await state.pdfFlow.toggle(true);
    if (typeof isStillCurrent === 'function' && !isStillCurrent()) return true;
    if (snap.pdfFlowView && typeof state.pdfFlow.setView === 'function') state.pdfFlow.setView(snap.pdfFlowView);
    if (snap.pdfFlowGran && typeof state.pdfFlow.setGran === 'function') state.pdfFlow.setGran(snap.pdfFlowGran);
    if (snap.pdfFlowPage > 0 && typeof state.pdfFlow.goToPage === 'function') {
      state.pdfFlow.goToPage(snap.pdfFlowPage);
      handledScroll = true;
    }
  }
  if (typeof snap.scrollRatio === 'number' && Number.isFinite(snap.scrollRatio) && !handledScroll) {
    const doc = document.documentElement;
    const max = Math.max(0, (doc.scrollHeight || 0) - (doc.clientHeight || 0));
    window.scrollTo({ top: Math.round(Math.max(0, Math.min(1, snap.scrollRatio)) * max), left: 0, behavior: 'instant' });
    handledScroll = true;
  }
  if (typeof snap.mediaTime === 'number' && snap.mediaTime > 0) {
    const m = $('#content video, #content audio');
    if (m) {
      const seek = () => { try { m.currentTime = snap.mediaTime; } catch (_) { /* ignore */ } };
      if (m.readyState >= 1) seek();
      else if (typeof m.addEventListener === 'function') m.addEventListener('loadedmetadata', seek, { once: true });
    }
  }
  if (state.translatable && (snap.bilingualMode === 'dual' || snap.bilingualMode === 'zh')) {
    if (!state.docLang && typeof actions.guessDocLang === 'function') {
      state.docLang = actions.guessDocLang(($('#content').textContent || '').slice(0, 2000));
    }
    if (typeof actions.setBilingualMode === 'function') actions.setBilingualMode(snap.bilingualMode, { autoResume: true });
  }
  return handledScroll;
}
