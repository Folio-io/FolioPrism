/* ==========================================================================
   FolioPrism（棱阅）—— 多工作区目录树、侧栏双视图与收藏夹固定（P1.3）
   ========================================================================== */

import { $, formats, extOf, baseName, dirOf, kindOf, toast } from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';
import { api } from '../core/api.js';

const DRIVES_PATH = '__DRIVES__', VIRTUAL_PREFIX = '__onboarding__/';
const MAX_FAVORITES = 100, MAX_WORKSPACES = 30, MAX_TREE_DEPTH = 12;

let favorites = [], workspaces = [], activeWorkspaceId = '', sidebarTab = 'outline', outlineListTab = 'recent';
let currentBrowsePath = '', currentBrowseParent = null, showAllFiles = false, browseSeq = 0, wsSeq = 0, initialized = false;
const dirCache = new Map(), expandedDirs = new Set(), loadingDirs = new Set(), brokenFavs = new Set();

const keyOf = (k, fb) => (LS && LS[k]) || fb;
const byId = (id) => (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(id) : null);
const queryAll = (sel) => {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
  try { return Array.from(document.querySelectorAll(sel) || []); } catch (_) { return []; }
};
const onEl = (el, ev, fn) => { if (el && typeof el.addEventListener === 'function') el.addEventListener(ev, fn); };
const toggleCls = (el, cls, on) => { if (el && el.classList && typeof el.classList.toggle === 'function') el.classList.toggle(cls, Boolean(on)); };
const setElHidden = (el, hide) => { if (el) { const h = Boolean(hide); el.hidden = h; toggleCls(el, 'hidden', h); } };
const dataOf = (el, key, attr) => (!el ? '' : (el.dataset && typeof el.dataset[key] === 'string' && el.dataset[key]) || (typeof el.getAttribute === 'function' ? (el.getAttribute(attr) || '') : ''));
const stopEv = (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); };
const preventEv = (e) => { if (e && typeof e.preventDefault === 'function') e.preventDefault(); };
const isVirtual = (p) => String(p == null ? '' : p).trim().replace(/\\/g, '/').startsWith(VIRTUAL_PREFIX);
const makeWsId = () => 'ws-' + Date.now().toString(36) + '-' + (++wsSeq);
const activeFileKey = () => (state.currentFile && !state.isWebLocalFile ? normPath(state.currentFile) : '');
const activeWs = () => workspaces.find((w) => w.id === activeWorkspaceId) || null;
const labelForPath = (p) => { const r = String(p || '').trim(); return !r ? '' : r === DRIVES_PATH ? '此电脑' : r === '/' ? '/' : (baseName(r) || r); };
const extBadgeOf = (entry) => String((entry && entry.ext) || extOf((entry && entry.name) || '') || '').trim().toUpperCase().slice(0, 6);

function mk(tag, cls, text, attrs, children) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'title' || k === 'type' || k === 'value') n[k] = String(v);
    else if (k === 'disabled') n.disabled = Boolean(v);
    else if (k === 'paddingLeft') n.style.paddingLeft = String(v);
    else n.setAttribute(k, String(v));
  }
  if (children) for (const c of children) if (c) n.appendChild(c);
  return n;
}

export function normPath(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s || s === DRIVES_PATH) return s;
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(s)) {
    const sl = s.replace(/\\/g, '/').replace(/\/+/g, '/');
    return (sl.length === 2 ? sl + '/' : (sl.length > 3 ? sl.replace(/\/+$/, '') : sl)).toLowerCase();
  }
  if (/^(?:\\\\|\/\/)/.test(s)) return ('//' + s.slice(2).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '')).toLowerCase();
  const c = s.replace(/\/+/g, '/');
  return c.length > 1 ? c.replace(/\/+$/, '') : c;
}

function isOpenableFile(name) {
  if (!name) return false;
  if (formats && typeof formats.isOpenable === 'function') return Boolean(formats.isOpenable(name));
  const k = kindOf(name);
  if (k && k !== 'unsupported') return true;
  const e = extOf(name);
  return Boolean(e && formats && Array.isArray(formats.OPENABLE_EXT) && formats.OPENABLE_EXT.includes(e));
}

/* ----------------------------------------------------------- 持久化读写 */

function readStore(key, fallback) {
  if (typeof localStorage === 'undefined') return fallback;
  try { const v = localStorage.getItem(key); return v == null ? fallback : String(v); } catch (_) { return fallback; }
}
function writeStore(key, val) {
  if (typeof localStorage === 'undefined') return;
  try { localStorage.setItem(key, typeof val === 'string' ? val : JSON.stringify(val)); } catch (_) {}
}
function loadPersistedList(key, max, buildItem) {
  let parsed = null;
  try { const raw = readStore(key, ''); parsed = raw ? JSON.parse(raw) : null; } catch (_) { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items) || (parsed.version !== 1 && parsed.version !== undefined)) return { raw: null, items: [] };
  const seen = new Set(), items = [];
  for (let i = 0; i < parsed.items.length && items.length < max; i++) {
    const it = parsed.items[i], p = it && typeof it === 'object' ? String(it.path || '').trim() : '', k = normPath(p);
    if (!k || k === DRIVES_PATH || isVirtual(p) || seen.has(k)) continue;
    seen.add(k);
    items.push(buildItem(it, p));
  }
  return { raw: parsed, items };
}
const loadPersistedFavorites = () => loadPersistedList(keyOf('favorites', 'media-reader/favorites'), MAX_FAVORITES, (it, p) => {
  const ts = Number(it.pinnedAt);
  return { path: p, type: it.type === 'dir' ? 'dir' : 'file', name: String(it.name || '').trim() || labelForPath(p), pinnedAt: Number.isFinite(ts) && ts > 0 ? ts : Date.now() };
}).items;
function loadPersistedWorkspaces() {
  const seenId = new Set();
  const { raw, items } = loadPersistedList(keyOf('workspaces', 'media-reader/workspaces'), MAX_WORKSPACES, (it, p) => {
    let id = typeof it.id === 'string' && it.id.trim() ? it.id.trim() : makeWsId();
    if (seenId.has(id)) id = makeWsId();
    seenId.add(id);
    const ts = Number(it.addedAt);
    return { id, path: p, name: String(it.name || '').trim() || labelForPath(p), addedAt: Number.isFinite(ts) && ts > 0 ? ts : Date.now() };
  });
  const req = raw && typeof raw.activeId === 'string' ? raw.activeId.trim() : '';
  return { activeId: items.some((w) => w.id === req) ? req : (items[0] ? items[0].id : ''), items };
}
const persistFavorites = () => writeStore(keyOf('favorites', 'media-reader/favorites'), { version: 1, items: favorites.slice(0, MAX_FAVORITES) });
const persistWorkspaces = () => writeStore(keyOf('workspaces', 'media-reader/workspaces'), { version: 1, activeId: activeWorkspaceId, items: workspaces.slice(0, MAX_WORKSPACES) });

/* ----------------------------------------------------------- 侧栏双视图 */

function syncTabButtons(sel, dataKey, attr, activeVal) {
  for (const btn of queryAll(sel)) {
    const on = dataOf(btn, dataKey, attr) === activeVal;
    toggleCls(btn, 'active', on);
    if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-selected', on ? 'true' : 'false');
  }
}
function applySidebarTab(tab, opts) {
  sidebarTab = tab === 'files' ? 'files' : 'outline';
  writeStore(keyOf('sidebarTab', 'media-reader/sidebarTab'), sidebarTab);
  syncTabButtons('[data-sb-tab]', 'sbTab', 'data-sb-tab', sidebarTab);
  setElHidden(byId('sb-pane-outline'), sidebarTab !== 'outline');
  setElHidden(byId('sb-pane-files'), sidebarTab !== 'files');
  if (sidebarTab === 'files' && !(opts && opts.skipAutoLoad)) {
    const ws = activeWs();
    void loadDirectory(currentBrowsePath || (ws && ws.path) || (state.root && !isVirtual(state.root) ? state.root : '') || DRIVES_PATH);
  }
  return sidebarTab;
}
export const setSidebarTab = (tab) => applySidebarTab(tab);
export function setOutlineListTab(tab) {
  outlineListTab = tab === 'favorites' ? 'favorites' : 'recent';
  writeStore(keyOf('outlineListTab', 'media-reader/outlineListTab'), outlineListTab);
  syncTabButtons('[data-olist-tab]', 'olistTab', 'data-olist-tab', outlineListTab);
  setElHidden(byId('continue'), outlineListTab !== 'recent');
  setElHidden(byId('favorites-list'), outlineListTab !== 'favorites');
  if (outlineListTab === 'favorites') renderFavorites();
  return outlineListTab;
}

/* ----------------------------------------------------------- 收藏夹与星标 */

export function isFavorited(p) { const k = normPath(p); return Boolean(k && favorites.some((f) => normPath(f.path) === k)); }
function applyStarUi(btn, fav, titleOn, titleOff) {
  toggleCls(btn, 'active', fav);
  btn.textContent = fav ? '★' : '☆';
  if (typeof btn.setAttribute === 'function') { btn.setAttribute('aria-pressed', fav ? 'true' : 'false'); btn.setAttribute('title', fav ? titleOn : titleOff); }
}
function syncTreeStars() {
  for (const btn of queryAll('#ws-tree .ws-star')) applyStarUi(btn, isFavorited(dataOf(btn, 'starPath', 'data-star-path')), '取消收藏', '加入收藏');
}
export function syncCurrentFileStar() {
  const btn = byId('btn-star-current') || $('#btn-star-current');
  if (!btn) return;
  const cur = state.currentFile, canStar = Boolean(cur && !state.isWebLocalFile && !isVirtual(cur));
  btn.hidden = !canStar;
  applyStarUi(btn, canStar && isFavorited(cur), '取消收藏当前文件', '收藏当前文件');
}
function refreshFavoritesUi() { persistFavorites(); renderFavorites(); syncCurrentFileStar(); syncTreeStars(); }

export function toggleFavorite(item) {
  const rawPath = typeof item === 'string' ? item.trim() : String((item && item.path) || '').trim(), key = normPath(rawPath);
  if (!key || key === DRIVES_PATH || isVirtual(rawPath)) return { favorited: false };
  const idx = favorites.findIndex((f) => normPath(f.path) === key);
  if (idx >= 0) { favorites.splice(idx, 1); brokenFavs.delete(key); refreshFavoritesUi(); return { favorited: false }; }
  const type = item && typeof item === 'object' && item.type === 'dir' ? 'dir' : 'file';
  const name = (item && typeof item === 'object' && String(item.name || '').trim()) || labelForPath(rawPath);
  favorites.unshift({ path: rawPath, type, name, pinnedAt: Date.now() });
  if (favorites.length > MAX_FAVORITES) favorites.length = MAX_FAVORITES;
  brokenFavs.delete(key); refreshFavoritesUi();
  return { favorited: true };
}
export function removeFavorite(p) {
  const key = normPath(p);
  if (!key) return false;
  const prevLen = favorites.length;
  favorites = favorites.filter((f) => normPath(f.path) !== key);
  brokenFavs.delete(key);
  if (favorites.length === prevLen) return false;
  refreshFavoritesUi(); return true;
}
export function markFavoriteBroken(p) { const k = normPath(p); if (k) { brokenFavs.add(k); renderFavorites(); } }

async function openFavoriteItem(item, key) {
  let ok = false;
  if (item.type === 'dir') ok = await openDirectoryInSidebar(item.path);
  else if (typeof actions.openFile === 'function') { try { ok = (await actions.openFile(item.path)) !== false; } catch (_) { ok = false; } }
  else return;
  if (!ok) {
    markFavoriteBroken(item.path);
    toast((item.type === 'dir' ? '收藏目录已失效或无法访问：' : '收藏文件已失效或无法打开：') + (item.name || labelForPath(item.path)), 'warn');
  } else if (brokenFavs.has(key)) { brokenFavs.delete(key); renderFavorites(); }
}

export function renderFavorites() {
  const box = byId('favorites-list');
  if (!box || typeof document === 'undefined') return;
  box.innerHTML = '';
  if (!favorites.length) { box.appendChild(mk('div', 'fav-empty', '暂无收藏，点击顶栏 ☆ 或文件树星标固定常用文件与目录')); return; }
  const curKey = activeFileKey();
  for (const item of favorites) {
    const key = normPath(item.path), isBroken = brokenFavs.has(key), isActive = item.type === 'file' && Boolean(curKey && curKey === key);
    const mainBtn = mk('button', 'fav-main', null, { type: 'button', title: isBroken ? (item.path + '（路径已失效或无法访问）') : item.path }, [
      mk('span', 'fav-ico', item.type === 'dir' ? '📁' : '📄', { 'aria-hidden': 'true' }),
      mk('span', 'fav-name', item.name || labelForPath(item.path)),
      isBroken ? mk('span', 'fav-broken-badge', '已失效') : null,
    ]);
    onEl(mainBtn, 'click', () => { void openFavoriteItem(item, key); });
    const rmBtn = mk('button', 'fav-rm', '×', { type: 'button', title: '取消收藏', 'aria-label': '取消收藏' });
    onEl(rmBtn, 'click', (e) => { stopEv(e); removeFavorite(item.path); });
    let brokenBar = null;
    if (isBroken) {
      const rmBroken = mk('button', 'btn btn-mini fav-broken-rm', '移除', { type: 'button' });
      onEl(rmBroken, 'click', (e) => { stopEv(e); removeFavorite(item.path); });
      brokenBar = mk('div', 'fav-broken-bar', null, null, [mk('span', 'fav-broken-hint', '路径已失效'), rmBroken]);
    }
    box.appendChild(mk('div', 'fav-item' + (isBroken ? ' broken' : '') + (isActive ? ' active' : ''), null, { 'data-fav-path': item.path, 'data-fav-type': item.type }, [mk('div', 'fav-row', null, null, [mainBtn, rmBtn]), brokenBar]));
  }
}

/* ----------------------------------------------------------- 多工作区管理 */

function renderWorkspaceBar() {
  const sel = byId('ws-select'), rmBtn = byId('ws-remove-btn');
  if (sel && typeof document !== 'undefined') {
    sel.innerHTML = '';
    if (!workspaces.length) { sel.appendChild(mk('option', '', '未添加工作区', { value: '' })); sel.value = ''; sel.disabled = true; }
    else { sel.disabled = false; for (const ws of workspaces) sel.appendChild(mk('option', '', ws.name, { value: ws.id, title: ws.path })); sel.value = activeWorkspaceId; }
  }
  if (rmBtn) rmBtn.disabled = !workspaces.length || !activeWorkspaceId;
}
function updateBrowseHeader() {
  const curEl = byId('ws-cur-path'), upBtn = byId('ws-up-btn'), pinBtn = byId('ws-pin-cur-btn'), input = byId('ws-path-input');
  if (curEl) { curEl.textContent = currentBrowsePath === DRIVES_PATH ? '此电脑' : (currentBrowsePath || '未选择目录'); curEl.title = currentBrowsePath || ''; }
  if (upBtn) upBtn.disabled = !currentBrowsePath || currentBrowsePath === DRIVES_PATH;
  if (pinBtn) pinBtn.disabled = !currentBrowsePath || currentBrowsePath === DRIVES_PATH || isVirtual(currentBrowsePath);
  if (input && currentBrowsePath && currentBrowsePath !== DRIVES_PATH) input.value = currentBrowsePath;
}
async function activateWorkspaceObj(ws) {
  activeWorkspaceId = ws.id; persistWorkspaces(); renderWorkspaceBar(); expandedDirs.clear();
  await loadDirectory(ws.path);
  return { ...ws };
}
export async function addWorkspace(dirPath, name) {
  const raw = String(dirPath || '').trim(), key = normPath(raw);
  if (!key || key === DRIVES_PATH || isVirtual(raw)) return null;
  let ws = workspaces.find((w) => normPath(w.path) === key) || null;
  if (ws) { if (typeof name === 'string' && name.trim()) ws.name = name.trim(); }
  else {
    ws = { id: makeWsId(), name: (typeof name === 'string' && name.trim()) || labelForPath(raw), path: raw, addedAt: Date.now() };
    workspaces.push(ws);
    if (workspaces.length > MAX_WORKSPACES) workspaces.shift();
  }
  return activateWorkspaceObj(ws);
}
export function removeWorkspace(id) {
  const idx = workspaces.findIndex((w) => w.id === (id || activeWorkspaceId));
  if (idx < 0) return false;
  const wasActive = workspaces[idx].id === activeWorkspaceId;
  workspaces.splice(idx, 1);
  if (wasActive) activeWorkspaceId = workspaces[Math.min(idx, workspaces.length - 1)] ? workspaces[Math.min(idx, workspaces.length - 1)].id : '';
  persistWorkspaces(); renderWorkspaceBar();
  if (wasActive) {
    expandedDirs.clear();
    const nextWs = activeWs();
    if (nextWs) void loadDirectory(nextWs.path);
    else { currentBrowsePath = ''; currentBrowseParent = null; updateBrowseHeader(); renderTree(); }
  }
  return true;
}
export async function selectWorkspace(id) {
  const ws = workspaces.find((w) => w.id === id) || null;
  return ws ? activateWorkspaceObj(ws) : null;
}
export async function openDirectoryInSidebar(dirPath) {
  const target = String(dirPath || '').trim();
  if (!target) return false;
  const match = workspaces.find((w) => normPath(w.path) === normPath(target));
  if (match) { activeWorkspaceId = match.id; persistWorkspaces(); renderWorkspaceBar(); }
  currentBrowsePath = target; expandedDirs.clear(); applySidebarTab('files', { skipAutoLoad: true });
  return Boolean(await loadDirectory(target));
}
export async function browseDrivesFallback() {
  expandedDirs.clear(); applySidebarTab('files', { skipAutoLoad: true });
  return loadDirectory(DRIVES_PATH, { refresh: true });
}
export async function promptAddWorkspace() {
  const native = typeof window !== 'undefined' ? window.readerNative : null;
  if (native && typeof native.pickDirectory === 'function') {
    const startDir = currentBrowsePath && currentBrowsePath !== DRIVES_PATH ? currentBrowsePath : (state.root && !isVirtual(state.root) ? state.root : '');
    const chosen = await native.pickDirectory(startDir);
    if (!chosen) return null;
    applySidebarTab('files', { skipAutoLoad: true });
    return addWorkspace(chosen);
  }
  setElHidden(byId('ws-path-bar'), false);
  const input = byId('ws-path-input');
  if (input) { if (!input.value && state.root && !isVirtual(state.root)) input.value = state.root; if (typeof input.focus === 'function') input.focus(); }
  await browseDrivesFallback();
  return null;
}

/* ----------------------------------------------------------- 懒加载目录树 */

function cacheBrowseRec(key, data, fallbackPath, errMsg) {
  const rec = {
    path: (data && data.path) || fallbackPath, parent: data && data.parent ? String(data.parent) : null,
    entries: Array.isArray(data && data.entries) ? data.entries : [],
    hiddenCount: Number((data && data.hiddenCount) || 0), depsHiddenCount: Number((data && data.depsHiddenCount) || 0),
    error: errMsg || '', fetchedAt: Date.now(),
  };
  dirCache.set(key, rec);
  const rk = normPath(rec.path);
  if (rk) dirCache.set(rk, rec);
  return rec;
}
export async function loadDirectory(dirPath, opts) {
  const target = String(dirPath || '').trim() || DRIVES_PATH, key = normPath(target), seq = ++browseSeq;
  currentBrowsePath = target; updateBrowseHeader();
  if (!(opts && opts.refresh) && dirCache.has(key) && !dirCache.get(key).error) {
    const c = dirCache.get(key);
    currentBrowsePath = c.path || target; currentBrowseParent = c.parent || null;
    updateBrowseHeader(); renderTree(); return c;
  }
  const tree = byId('ws-tree');
  if (tree && typeof document !== 'undefined') { tree.innerHTML = ''; tree.appendChild(mk('div', 'ws-status', '正在读取目录…')); }
  try {
    const rec = cacheBrowseRec(key, await api('/api/browse', { path: target }), target, '');
    if (seq !== browseSeq) return null;
    currentBrowsePath = rec.path; currentBrowseParent = rec.parent;
    const rk = normPath(rec.path);
    if (brokenFavs.has(rk)) { brokenFavs.delete(rk); renderFavorites(); }
    updateBrowseHeader(); renderTree(); return rec;
  } catch (err) {
    if (seq !== browseSeq) return null;
    currentBrowseParent = target !== DRIVES_PATH && dirOf(target) !== target ? dirOf(target) : null;
    updateBrowseHeader();
    if (tree && typeof document !== 'undefined') {
      tree.innerHTML = '';
      const retry = mk('button', 'btn btn-mini', '浏览此电脑', { type: 'button' });
      onEl(retry, 'click', () => { void browseDrivesFallback(); });
      tree.appendChild(mk('div', 'ws-error', null, null, [mk('div', 'ws-error-msg', '无法读取目录：' + ((err && err.message) || '无法读取目录')), retry]));
    }
    return null;
  }
}
export async function toggleSubdir(dirPath) {
  const target = String(dirPath || '').trim(), key = normPath(target);
  if (!key) return;
  if (expandedDirs.has(key)) { expandedDirs.delete(key); renderTree(); return; }
  expandedDirs.add(key);
  if (dirCache.has(key) && !dirCache.get(key).error) { renderTree(); return; }
  if (loadingDirs.has(key)) return;
  loadingDirs.add(key); renderTree();
  try { cacheBrowseRec(key, await api('/api/browse', { path: target }), target, ''); }
  catch (err) { cacheBrowseRec(key, null, target, (err && err.message) || '无法读取目录'); }
  finally { loadingDirs.delete(key); renderTree(); }
}

function renderSubdirBox(entryKey, depth, ancestors) {
  const pad = ((depth + 1) * 14 + 10) + 'px', subBox = mk('div', 'ws-children');
  if (loadingDirs.has(entryKey)) subBox.appendChild(mk('div', 'ws-status ws-sub-status', '载入中…', { paddingLeft: pad }));
  else if (dirCache.has(entryKey)) {
    const subRec = dirCache.get(entryKey);
    if (subRec.error) subBox.appendChild(mk('div', 'ws-status ws-err-inline', '无法读取：' + subRec.error, { paddingLeft: pad }));
    else {
      const nextAnc = new Set(ancestors); nextAnc.add(entryKey);
      const res = renderEntries(subBox, subRec.entries, depth + 1, nextAnc, false);
      if (res.visibleCount === 0) subBox.appendChild(mk('div', 'ws-status ws-sub-status', res.hiddenNonOpenable > 0 ? '（无阅读格式文件，已隐藏 ' + res.hiddenNonOpenable + ' 项）' : '（空目录）', { paddingLeft: pad }));
    }
  }
  return subBox;
}
function renderEntries(container, entries, depth, ancestors, isDrivesRoot) {
  const curKey = activeFileKey();
  let visibleCount = 0, hiddenNonOpenable = 0;
  for (const entry of entries) {
    if (!entry || !entry.path) continue;
    const isDir = Boolean(entry.isDir), unreadable = Boolean(entry.unreadable), openable = !isDir && isOpenableFile(entry.name);
    if (!isDir && !openable && !unreadable && !showAllFiles) { hiddenNonOpenable++; continue; }
    visibleCount++;
    const entryKey = normPath(entry.path), expanded = isDir && expandedDirs.has(entryKey), isActive = !isDir && Boolean(curKey && curKey === entryKey);
    const errTitle = unreadable ? (entry.path + (entry.error ? ' — ' + entry.error : '（不可访问）')) : entry.path;
    const badge = !isDir && openable ? extBadgeOf(entry) : '';
    const mainBtn = mk('button', 'ws-main', null, { type: 'button', title: errTitle, disabled: unreadable }, [
      isDir ? mk('span', 'ws-caret', expanded ? '▾' : '▸', { 'aria-hidden': 'true' }) : null,
      mk('span', 'ws-ico', isDir ? (isDrivesRoot ? '💿' : '📁') : '📄', { 'aria-hidden': 'true' }),
      mk('span', 'ws-name', entry.name), badge ? mk('span', 'ws-ext-badge', badge) : null,
    ]);
    if (!unreadable) onEl(mainBtn, 'click', () => {
      if (isDir) void toggleSubdir(entry.path);
      else if (typeof actions.openFile === 'function') Promise.resolve(actions.openFile(entry.path)).then(() => onActiveFileChanged(), () => {});
    });
    let acts = null;
    if (!unreadable) {
      const pinBtn = isDir ? mk('button', 'ws-act ws-pin-ws', '设为工作区', { type: 'button', title: '设为工作区', 'aria-label': '设为工作区' }) : null;
      if (pinBtn) onEl(pinBtn, 'click', (e) => { stopEv(e); void addWorkspace(entry.path, entry.name); toast('已设为工作区：' + entry.name); });
      const starBtn = mk('button', 'ws-act ws-star', null, { type: 'button', 'data-star-path': entry.path });
      applyStarUi(starBtn, isFavorited(entry.path), '取消收藏', '加入收藏');
      onEl(starBtn, 'click', (e) => { stopEv(e); toggleFavorite({ path: entry.path, type: isDir ? 'dir' : 'file', name: entry.name }); });
      acts = mk('span', 'ws-row-actions', null, null, [pinBtn, starBtn]);
    }
    const rowCls = 'ws-row ' + (isDir ? 'ws-dir' : 'ws-file') + (expanded ? ' expanded' : '') + (!isDir && openable ? ' ws-openable' : '') + (!isDir && !openable ? ' ws-non-openable' : '') + (unreadable ? ' unreadable' : '') + (isActive ? ' active' : '');
    container.appendChild(mk('div', rowCls, null, { 'data-ws-path': entry.path, 'data-ws-type': isDir ? 'dir' : 'file', title: unreadable ? errTitle : undefined, paddingLeft: (depth * 14 + 6) + 'px' }, [mainBtn, acts]));
    if (isDir && expanded && !unreadable && depth < MAX_TREE_DEPTH && !ancestors.has(entryKey)) container.appendChild(renderSubdirBox(entryKey, depth, ancestors));
  }
  return { visibleCount, hiddenNonOpenable };
}
function renderTree() {
  const tree = byId('ws-tree');
  if (!tree || typeof document === 'undefined') return;
  tree.innerHTML = '';
  if (!currentBrowsePath) { tree.appendChild(mk('div', 'ws-empty', '暂无工作区，点击「+ 添加」或「此电脑」浏览本地目录')); return; }
  const rec = dirCache.get(normPath(currentBrowsePath));
  if (!rec) return;
  const { visibleCount, hiddenNonOpenable } = renderEntries(tree, rec.entries, 0, new Set([normPath(rec.path)]), rec.path === DRIVES_PATH);
  if (visibleCount === 0) tree.appendChild(mk('div', 'ws-status', hiddenNonOpenable > 0 ? '无支持阅读的文件（已隐藏 ' + hiddenNonOpenable + ' 个其他文件，可勾选「显示全部」）' : '目录为空'));
  else if (hiddenNonOpenable > 0) tree.appendChild(mk('div', 'ws-foot-hint', '已隐藏 ' + hiddenNonOpenable + ' 个非阅读格式文件'));
}

/* ----------------------------------------------------------- 外部状态查询与初始化 */

export function getFavorites() { return favorites.map((f) => ({ ...f, broken: brokenFavs.has(normPath(f.path)) })); }
export function getWorkspaces() { return workspaces.map((w) => ({ ...w })); }
export function getWorkspaceState() {
  return { sidebarTab, outlineListTab, activeWorkspaceId, currentBrowsePath, currentBrowseParent, showAllFiles, workspaces: getWorkspaces(), favorites: getFavorites(), expandedCount: expandedDirs.size, cacheSize: dirCache.size };
}
export function onActiveFileChanged() {
  syncCurrentFileStar();
  const curKey = activeFileKey();
  for (const row of queryAll('#ws-tree .ws-file')) toggleCls(row, 'active', Boolean(curKey && normPath(dataOf(row, 'wsPath', 'data-ws-path')) === curKey));
  for (const row of queryAll('#favorites-list .fav-item')) toggleCls(row, 'active', dataOf(row, 'favType', 'data-fav-type') === 'file' && Boolean(curKey && normPath(dataOf(row, 'favPath', 'data-fav-path')) === curKey));
}
function submitPathInput() { const inp = byId('ws-path-input'); const v = String((inp && inp.value) || '').trim(); if (v) void openDirectoryInSidebar(v); }

export function initWorkspace() {
  favorites = loadPersistedFavorites();
  const loadedWs = loadPersistedWorkspaces();
  workspaces = loadedWs.items; activeWorkspaceId = loadedWs.activeId;
  sidebarTab = readStore(keyOf('sidebarTab', 'media-reader/sidebarTab'), 'outline') === 'files' ? 'files' : 'outline';
  outlineListTab = readStore(keyOf('outlineListTab', 'media-reader/outlineListTab'), 'recent') === 'favorites' ? 'favorites' : 'recent';
  currentBrowsePath = ''; currentBrowseParent = null;
  dirCache.clear(); expandedDirs.clear(); loadingDirs.clear(); brokenFavs.clear();
  const showAllEl = byId('ws-show-all');
  showAllFiles = Boolean(showAllEl && showAllEl.checked);
  renderWorkspaceBar(); updateBrowseHeader(); renderFavorites(); syncCurrentFileStar();
  setOutlineListTab(outlineListTab); applySidebarTab(sidebarTab);
  if (initialized) return;
  initialized = true;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('folioprism:state-external-sync', (ev) => {
      const k = ev && ev.detail && ev.detail.key;
      if (k === keyOf('favorites', 'media-reader/favorites')) {
        favorites = loadPersistedFavorites();
        renderFavorites();
        syncCurrentFileStar();
        syncTreeStars();
      } else if (k === keyOf('workspaces', 'media-reader/workspaces')) {
        const syncedWs = loadPersistedWorkspaces();
        workspaces = syncedWs.items;
        activeWorkspaceId = syncedWs.activeId;
        renderWorkspaceBar();
      }
    });
  }
  onEl(byId('btn-star-current') || $('#btn-star-current'), 'click', () => {
    if (!state.currentFile || state.isWebLocalFile || isVirtual(state.currentFile)) return;
    const res = toggleFavorite({ path: state.currentFile, type: 'file', name: baseName(state.currentFile) });
    toast(res.favorited ? '已加入收藏' : '已取消收藏');
  });
  for (const btn of queryAll('[data-sb-tab]')) onEl(btn, 'click', () => setSidebarTab(dataOf(btn, 'sbTab', 'data-sb-tab')));
  for (const btn of queryAll('[data-olist-tab]')) onEl(btn, 'click', () => setOutlineListTab(dataOf(btn, 'olistTab', 'data-olist-tab')));
  onEl(byId('ws-select'), 'change', () => { const sel = byId('ws-select'); if (sel && sel.value) void selectWorkspace(sel.value); });
  onEl(byId('ws-add-btn'), 'click', () => { void promptAddWorkspace(); });
  onEl(byId('ws-pin-cur-btn'), 'click', () => {
    const target = currentBrowsePath && currentBrowsePath !== DRIVES_PATH ? currentBrowsePath : (state.root && !isVirtual(state.root) ? state.root : '');
    if (!target) { toast('请先进入具体目录再设为工作区', 'warn'); return; }
    void addWorkspace(target); toast('已添加工作区：' + labelForPath(target));
  });
  onEl(byId('ws-remove-btn'), 'click', () => { if (removeWorkspace(activeWorkspaceId)) toast('已移除工作区'); });
  onEl(byId('ws-up-btn'), 'click', () => { if (currentBrowseParent) void loadDirectory(currentBrowseParent); else if (currentBrowsePath && currentBrowsePath !== DRIVES_PATH) void browseDrivesFallback(); });
  onEl(byId('ws-refresh-btn'), 'click', () => { dirCache.clear(); const ws = activeWs(); void loadDirectory(currentBrowsePath || (ws && ws.path) || DRIVES_PATH, { refresh: true }); });
  onEl(byId('ws-drives-btn'), 'click', () => { void browseDrivesFallback(); });
  onEl(showAllEl, 'change', () => { showAllFiles = Boolean(showAllEl && showAllEl.checked); renderTree(); });
  onEl(byId('ws-path-go'), 'click', submitPathInput);
  onEl(byId('ws-path-input'), 'keydown', (e) => { if (e && e.key === 'Enter') { preventEv(e); submitPathInput(); } });
  const native = typeof window !== 'undefined' ? window.readerNative : null;
  if (native && typeof native.onOpenFolder === 'function') {
    native.onOpenFolder((dir) => { if (!dir) return; applySidebarTab('files', { skipAutoLoad: true }); void addWorkspace(dir); });
  }
}
