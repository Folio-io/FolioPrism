/* ==========================================================================
   FolioPrism（棱阅）—— 多工作区目录树、侧栏双视图与收藏夹固定（事件委托版）
   ========================================================================== */

import {
  $, $$, byId, onEl, toggleCls, stopEv, preventEv, dataAttr, el,
  formats, extOf, baseName, dirOf, kindOf, normPath,
  readJsonStore, writeStore, createLruMap, syncTabGroup, toast,
} from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';
import { api } from '../core/api.js';

export { normPath };

const DRIVES_PATH = '__DRIVES__', VIRTUAL_PREFIX = '__onboarding__/';
const MAX_FAVORITES = 100, MAX_WORKSPACES = 30, MAX_TREE_DEPTH = 12;

let favorites = [], workspaces = [], activeWorkspaceId = '', sidebarTab = 'outline', outlineListTab = 'recent';
let currentBrowsePath = '', currentBrowseParent = null, showAllFiles = false, browseSeq = 0, wsSeq = 0, initialized = false;
const dirCache = createLruMap(64);
const favKeySet = new Set(), expandedDirs = new Set(), loadingDirs = new Set(), brokenFavs = new Set();

const keyOf = (k, fb) => LS?.[k] || fb;
const setHidden = (node, hide) => { if (node) { node.hidden = Boolean(hide); toggleCls(node, 'hidden', hide); } };
const isVirtual = (p) => String(p ?? '').trim().replace(/\\/g, '/').startsWith(VIRTUAL_PREFIX);
const makeWsId = () => `ws-${Date.now().toString(36)}-${++wsSeq}`;
const activeFileKey = () => (state.currentFile && !state.isWebLocalFile ? normPath(state.currentFile) : '');
const activeWs = () => workspaces.find((w) => w.id === activeWorkspaceId) || null;
const labelForPath = (p) => { const r = String(p || '').trim(); return !r ? '' : r === DRIVES_PATH ? '此电脑' : r === '/' ? '/' : (baseName(r) || r); };
const extBadgeOf = (e) => String(e?.ext || extOf(e?.name || '') || '').trim().toUpperCase().slice(0, 6);
const isOpenableFile = (name) => Boolean(name && (formats?.isOpenable ? formats.isOpenable(name) : (kindOf(name) !== 'unsupported' || formats?.OPENABLE_EXT?.includes(extOf(name)))));

function rebuildFavKeys() {
  favKeySet.clear();
  for (const f of favorites) favKeySet.add(normPath(f.path));
}

function loadPersistedList(key, max, buildItem) {
  const parsed = readJsonStore(key, null);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items) || (parsed.version !== 1 && parsed.version !== undefined)) {
    return { raw: null, items: [] };
  }
  const seen = new Set(), items = [];
  for (const it of parsed.items) {
    if (items.length >= max || !it || typeof it !== 'object') continue;
    const p = String(it.path || '').trim(), k = normPath(p);
    if (!k || k === DRIVES_PATH || isVirtual(p) || seen.has(k)) continue;
    seen.add(k); items.push(buildItem(it, p));
  }
  return { raw: parsed, items };
}

const loadPersistedFavorites = () => loadPersistedList(keyOf('favorites', 'media-reader/favorites'), MAX_FAVORITES, (it, p) => ({
  path: p, type: it.type === 'dir' ? 'dir' : 'file',
  name: String(it.name || '').trim() || labelForPath(p),
  pinnedAt: Number(it.pinnedAt) > 0 ? Number(it.pinnedAt) : Date.now(),
})).items;

function loadPersistedWorkspaces() {
  const seenId = new Set();
  const { raw, items } = loadPersistedList(keyOf('workspaces', 'media-reader/workspaces'), MAX_WORKSPACES, (it, p) => {
    let id = typeof it.id === 'string' && it.id.trim() ? it.id.trim() : makeWsId();
    if (seenId.has(id)) id = makeWsId();
    seenId.add(id);
    return { id, path: p, name: String(it.name || '').trim() || labelForPath(p), addedAt: Number(it.addedAt) > 0 ? Number(it.addedAt) : Date.now() };
  });
  const req = typeof raw?.activeId === 'string' ? raw.activeId.trim() : '';
  return { activeId: items.some((w) => w.id === req) ? req : (items[0]?.id || ''), items };
}

const persistFavorites = () => writeStore(keyOf('favorites', 'media-reader/favorites'), JSON.stringify({ version: 1, items: favorites.slice(0, MAX_FAVORITES) }));
const persistWorkspaces = () => writeStore(keyOf('workspaces', 'media-reader/workspaces'), JSON.stringify({ version: 1, activeId: activeWorkspaceId, items: workspaces.slice(0, MAX_WORKSPACES) }));

function applySidebarTab(tab, opts) {
  sidebarTab = tab === 'files' ? 'files' : 'outline';
  writeStore(keyOf('sidebarTab', 'media-reader/sidebarTab'), sidebarTab);
  syncTabGroup($$('[data-sb-tab]'), sidebarTab, 'data-sb-tab');
  setHidden(byId('sb-pane-outline'), sidebarTab !== 'outline');
  setHidden(byId('sb-pane-files'), sidebarTab !== 'files');
  if (sidebarTab === 'files' && !opts?.skipAutoLoad) {
    void loadDirectory(currentBrowsePath || activeWs()?.path || (state.root && !isVirtual(state.root) ? state.root : '') || DRIVES_PATH);
  }
  return sidebarTab;
}
export const setSidebarTab = (tab) => applySidebarTab(tab);

export function setOutlineListTab(tab) {
  outlineListTab = tab === 'favorites' ? 'favorites' : 'recent';
  writeStore(keyOf('outlineListTab', 'media-reader/outlineListTab'), outlineListTab);
  syncTabGroup($$('[data-olist-tab]'), outlineListTab, 'data-olist-tab');
  setHidden(byId('continue'), outlineListTab !== 'recent');
  setHidden(byId('favorites-list'), outlineListTab !== 'favorites');
  if (outlineListTab === 'favorites') renderFavorites();
  return outlineListTab;
}

export const isFavorited = (p) => { const k = normPath(p); return Boolean(k && favKeySet.has(k)); };

function applyStarUi(btn, fav, titleOn, titleOff) {
  toggleCls(btn, 'active', fav);
  btn.textContent = fav ? '★' : '☆';
  btn.setAttribute?.('aria-pressed', fav ? 'true' : 'false');
  btn.setAttribute?.('title', fav ? titleOn : titleOff);
}

const syncTreeStars = () => $$('#ws-tree .ws-star').forEach((btn) => applyStarUi(btn, isFavorited(dataAttr(btn, 'starPath', 'data-star-path')), '取消收藏', '加入收藏'));

export function syncCurrentFileStar() {
  const btn = byId('btn-star-current') || $('#btn-star-current');
  if (!btn) return;
  const cur = state.currentFile, canStar = Boolean(cur && !state.isWebLocalFile && !isVirtual(cur));
  btn.hidden = !canStar;
  applyStarUi(btn, canStar && isFavorited(cur), '取消收藏当前文件', '收藏当前文件');
}

function refreshFavoritesUi() { rebuildFavKeys(); persistFavorites(); renderFavorites(); syncCurrentFileStar(); syncTreeStars(); }

export function toggleFavorite(item) {
  const rawPath = typeof item === 'string' ? item.trim() : String(item?.path || '').trim(), key = normPath(rawPath);
  if (!key || key === DRIVES_PATH || isVirtual(rawPath)) return { favorited: false };
  const idx = favorites.findIndex((f) => normPath(f.path) === key);
  if (idx >= 0) { favorites.splice(idx, 1); brokenFavs.delete(key); refreshFavoritesUi(); return { favorited: false }; }
  favorites.unshift({
    path: rawPath, type: item?.type === 'dir' ? 'dir' : 'file',
    name: (typeof item === 'object' && String(item?.name || '').trim()) || labelForPath(rawPath),
    pinnedAt: Date.now(),
  });
  if (favorites.length > MAX_FAVORITES) favorites.length = MAX_FAVORITES;
  brokenFavs.delete(key); refreshFavoritesUi();
  return { favorited: true };
}

export function removeFavorite(p) {
  const key = normPath(p);
  if (!key) return false;
  const prev = favorites.length;
  favorites = favorites.filter((f) => normPath(f.path) !== key);
  brokenFavs.delete(key);
  if (favorites.length === prev) return false;
  refreshFavoritesUi();
  return true;
}

export function markFavoriteBroken(p) { const k = normPath(p); if (k) { brokenFavs.add(k); renderFavorites(); } }

async function openFavoriteItem(item, key) {
  let ok = false;
  if (item.type === 'dir') ok = await openDirectoryInSidebar(item.path);
  else if (typeof actions.openFile === 'function') { try { ok = (await actions.openFile(item.path)) !== false; } catch (_) {} }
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
  if (!favorites.length) { box.appendChild(el('div', { class: 'fav-empty', text: '暂无收藏，点击顶栏 ☆ 或文件树星标固定常用文件与目录' })); return; }
  const curKey = activeFileKey();
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : box;
  for (const item of favorites) {
    const key = normPath(item.path), broken = brokenFavs.has(key), active = item.type === 'file' && Boolean(curKey && curKey === key);
    frag.appendChild(el('div', {
      class: 'fav-item' + (broken ? ' broken' : '') + (active ? ' active' : ''),
      'data-fav-path': item.path, 'data-fav-type': item.type,
    },
      el('div', { class: 'fav-row' },
        el('button', { type: 'button', class: 'fav-main', title: broken ? `${item.path}（路径已失效或无法访问）` : item.path },
          el('span', { class: 'fav-ico', 'aria-hidden': 'true', text: item.type === 'dir' ? '📁' : '📄' }),
          el('span', { class: 'fav-name', text: item.name || labelForPath(item.path) }),
          broken ? el('span', { class: 'fav-broken-badge', text: '已失效' }) : null),
        el('button', { type: 'button', class: 'fav-rm', title: '取消收藏', 'aria-label': '取消收藏', text: '×' })),
      broken ? el('div', { class: 'fav-broken-bar' },
        el('span', { class: 'fav-broken-hint', text: '路径已失效' }),
        el('button', { type: 'button', class: 'btn btn-mini fav-broken-rm', text: '移除' })) : null));
  }
  if (frag !== box) box.appendChild(frag);
}

function renderWorkspaceBar() {
  const sel = byId('ws-select'), rmBtn = byId('ws-remove-btn');
  if (sel && typeof document !== 'undefined') {
    sel.innerHTML = '';
    if (!workspaces.length) { sel.appendChild(el('option', { value: '', text: '未添加工作区' })); sel.value = ''; sel.disabled = true; }
    else { sel.disabled = false; workspaces.forEach((ws) => sel.appendChild(el('option', { value: ws.id, title: ws.path, text: ws.name }))); sel.value = activeWorkspaceId; }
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
  if (wasActive) activeWorkspaceId = workspaces[Math.min(idx, workspaces.length - 1)]?.id || '';
  persistWorkspaces(); renderWorkspaceBar();
  if (wasActive) {
    expandedDirs.clear();
    const nextWs = activeWs();
    if (nextWs) void loadDirectory(nextWs.path);
    else { currentBrowsePath = ''; currentBrowseParent = null; updateBrowseHeader(); renderTree(); }
  }
  return true;
}

export async function selectWorkspace(id) { const ws = workspaces.find((w) => w.id === id); return ws ? activateWorkspaceObj(ws) : null; }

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
  if (typeof native?.pickDirectory === 'function') {
    const startDir = currentBrowsePath && currentBrowsePath !== DRIVES_PATH ? currentBrowsePath : (state.root && !isVirtual(state.root) ? state.root : '');
    const chosen = await native.pickDirectory(startDir);
    if (!chosen) return null;
    applySidebarTab('files', { skipAutoLoad: true });
    return addWorkspace(chosen);
  }
  setHidden(byId('ws-path-bar'), false);
  const input = byId('ws-path-input');
  if (input) { if (!input.value && state.root && !isVirtual(state.root)) input.value = state.root; input.focus?.(); }
  await browseDrivesFallback();
  return null;
}

function cacheBrowseRec(key, data, fallbackPath, errMsg) {
  const rec = {
    path: data?.path || fallbackPath, parent: data?.parent ? String(data.parent) : null,
    entries: Array.isArray(data?.entries) ? data.entries : [],
    hiddenCount: Number(data?.hiddenCount || 0), depsHiddenCount: Number(data?.depsHiddenCount || 0),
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
  if (!opts?.refresh && dirCache.has(key) && !dirCache.get(key).error) {
    const c = dirCache.get(key);
    currentBrowsePath = c.path || target; currentBrowseParent = c.parent || null;
    updateBrowseHeader(); renderTree(); return c;
  }
  const tree = byId('ws-tree');
  if (tree && typeof document !== 'undefined') { tree.innerHTML = ''; tree.appendChild(el('div', { class: 'ws-status', text: '正在读取目录…' })); }
  try {
    const rec = cacheBrowseRec(key, await api('/api/browse', { path: target }), target, '');
    if (seq !== browseSeq) return null;
    currentBrowsePath = rec.path; currentBrowseParent = rec.parent;
    if (brokenFavs.delete(normPath(rec.path))) renderFavorites();
    updateBrowseHeader(); renderTree(); return rec;
  } catch (err) {
    if (seq !== browseSeq) return null;
    currentBrowseParent = target !== DRIVES_PATH && dirOf(target) !== target ? dirOf(target) : null;
    updateBrowseHeader();
    if (tree && typeof document !== 'undefined') {
      tree.innerHTML = '';
      tree.appendChild(el('div', { class: 'ws-error' },
        el('div', { class: 'ws-error-msg', text: '无法读取目录：' + (err?.message || '无法读取目录') }),
        el('button', { type: 'button', class: 'btn btn-mini', text: '浏览此电脑', onClick: () => { void browseDrivesFallback(); } })));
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
  catch (err) { cacheBrowseRec(key, null, target, err?.message || '无法读取目录'); }
  finally { loadingDirs.delete(key); renderTree(); }
}

function renderEntries(container, entries, depth, ancestors, isDrivesRoot) {
  const curKey = activeFileKey();
  let visibleCount = 0, hiddenNonOpenable = 0;
  for (const entry of entries) {
    if (!entry?.path) continue;
    const isDir = Boolean(entry.isDir), unreadable = Boolean(entry.unreadable), openable = !isDir && isOpenableFile(entry.name);
    if (!isDir && !openable && !unreadable && !showAllFiles) { hiddenNonOpenable++; continue; }
    visibleCount++;
    const entryKey = normPath(entry.path), expanded = isDir && expandedDirs.has(entryKey), active = !isDir && Boolean(curKey && curKey === entryKey);
    const errTitle = unreadable ? (entry.path + (entry.error ? ' — ' + entry.error : '（不可访问）')) : entry.path;
    const badge = !isDir && openable ? extBadgeOf(entry) : '';
    const starBtn = !unreadable ? el('button', { type: 'button', class: 'ws-act ws-star', 'data-star-path': entry.path }) : null;
    if (starBtn) applyStarUi(starBtn, isFavorited(entry.path), '取消收藏', '加入收藏');
    const rowCls = `ws-row ${isDir ? 'ws-dir' : 'ws-file'}${expanded ? ' expanded' : ''}${!isDir ? (openable ? ' ws-openable' : ' ws-non-openable') : ''}${unreadable ? ' unreadable' : ''}${active ? ' active' : ''}`;
    container.appendChild(el('div', {
      class: rowCls, 'data-ws-path': entry.path, 'data-ws-type': isDir ? 'dir' : 'file', 'data-ws-name': entry.name,
      title: unreadable ? errTitle : undefined, style: { paddingLeft: (depth * 14 + 6) + 'px' },
    },
      el('button', { type: 'button', class: 'ws-main', title: errTitle, disabled: unreadable },
        isDir ? el('span', { class: 'ws-caret', 'aria-hidden': 'true', text: expanded ? '▾' : '▸' }) : null,
        el('span', { class: 'ws-ico', 'aria-hidden': 'true', text: isDir ? (isDrivesRoot ? '💿' : '📁') : '📄' }),
        el('span', { class: 'ws-name', text: entry.name }), badge ? el('span', { class: 'ws-ext-badge', text: badge }) : null),
      !unreadable ? el('span', { class: 'ws-row-actions' },
        isDir ? el('button', { type: 'button', class: 'ws-act ws-pin-ws', title: '设为工作区', 'aria-label': '设为工作区', text: '设为工作区' }) : null,
        starBtn) : null));
    if (isDir && expanded && !unreadable && depth < MAX_TREE_DEPTH && !ancestors.has(entryKey)) {
      const pad = ((depth + 1) * 14 + 10) + 'px', subBox = el('div', { class: 'ws-children' });
      if (loadingDirs.has(entryKey)) subBox.appendChild(el('div', { class: 'ws-status ws-sub-status', style: { paddingLeft: pad }, text: '载入中…' }));
      else if (dirCache.has(entryKey)) {
        const subRec = dirCache.get(entryKey);
        if (subRec.error) subBox.appendChild(el('div', { class: 'ws-status ws-err-inline', style: { paddingLeft: pad }, text: '无法读取：' + subRec.error }));
        else {
          const nextAnc = new Set(ancestors); nextAnc.add(entryKey);
          const res = renderEntries(subBox, subRec.entries, depth + 1, nextAnc, false);
          if (!res.visibleCount) subBox.appendChild(el('div', { class: 'ws-status ws-sub-status', style: { paddingLeft: pad }, text: res.hiddenNonOpenable > 0 ? `（无阅读格式文件，已隐藏 ${res.hiddenNonOpenable} 项）` : '（空目录）' }));
        }
      }
      container.appendChild(subBox);
    }
  }
  return { visibleCount, hiddenNonOpenable };
}

function renderTree() {
  const tree = byId('ws-tree');
  if (!tree || typeof document === 'undefined') return;
  tree.innerHTML = '';
  if (!currentBrowsePath) { tree.appendChild(el('div', { class: 'ws-empty', text: '暂无工作区，点击「+ 添加」或「此电脑」浏览本地目录' })); return; }
  const rec = dirCache.get(normPath(currentBrowsePath));
  if (!rec) return;
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : tree;
  const { visibleCount, hiddenNonOpenable } = renderEntries(frag, rec.entries, 0, new Set([normPath(rec.path)]), rec.path === DRIVES_PATH);
  if (!visibleCount) frag.appendChild(el('div', { class: 'ws-status', text: hiddenNonOpenable > 0 ? `无支持阅读的文件（已隐藏 ${hiddenNonOpenable} 个其他文件，可勾选「显示全部」）` : '目录为空' }));
  else if (hiddenNonOpenable > 0) frag.appendChild(el('div', { class: 'ws-foot-hint', text: `已隐藏 ${hiddenNonOpenable} 个非阅读格式文件` }));
  if (frag !== tree) tree.appendChild(frag);
}

export const getFavorites = () => favorites.map((f) => ({ ...f, broken: brokenFavs.has(normPath(f.path)) }));
export const getWorkspaces = () => workspaces.map((w) => ({ ...w }));
export const getWorkspaceState = () => ({
  sidebarTab, outlineListTab, activeWorkspaceId, currentBrowsePath, currentBrowseParent,
  showAllFiles, workspaces: getWorkspaces(), favorites: getFavorites(), expandedCount: expandedDirs.size, cacheSize: dirCache.size,
});

export function onActiveFileChanged() {
  syncCurrentFileStar();
  const curKey = activeFileKey();
  $$('#ws-tree .ws-file').forEach((r) => toggleCls(r, 'active', Boolean(curKey && normPath(dataAttr(r, 'wsPath', 'data-ws-path')) === curKey)));
  $$('#favorites-list .fav-item').forEach((r) => toggleCls(r, 'active', dataAttr(r, 'favType', 'data-fav-type') === 'file' && Boolean(curKey && normPath(dataAttr(r, 'favPath', 'data-fav-path')) === curKey)));
}

const submitPathInput = () => { const v = String(byId('ws-path-input')?.value || '').trim(); if (v) void openDirectoryInSidebar(v); };

export function initWorkspace() {
  favorites = loadPersistedFavorites(); rebuildFavKeys();
  const loadedWs = loadPersistedWorkspaces();
  workspaces = loadedWs.items; activeWorkspaceId = loadedWs.activeId;
  sidebarTab = (typeof localStorage !== 'undefined' ? localStorage.getItem(keyOf('sidebarTab', 'media-reader/sidebarTab')) : '') === 'files' ? 'files' : 'outline';
  outlineListTab = (typeof localStorage !== 'undefined' ? localStorage.getItem(keyOf('outlineListTab', 'media-reader/outlineListTab')) : '') === 'favorites' ? 'favorites' : 'recent';
  currentBrowsePath = ''; currentBrowseParent = null;
  dirCache.clear(); expandedDirs.clear(); loadingDirs.clear(); brokenFavs.clear();
  const showAllEl = byId('ws-show-all');
  showAllFiles = Boolean(showAllEl?.checked);
  renderWorkspaceBar(); updateBrowseHeader(); renderFavorites(); syncCurrentFileStar();
  setOutlineListTab(outlineListTab); applySidebarTab(sidebarTab);
  if (initialized) return;
  initialized = true;

  onEl(byId('ws-tree'), 'click', (e) => {
    const btn = e.target?.closest?.('button'), row = btn?.closest?.('.ws-row');
    if (!btn || !row || btn.disabled) return;
    const p = dataAttr(row, 'wsPath', 'data-ws-path'), type = dataAttr(row, 'wsType', 'data-ws-type'), name = dataAttr(row, 'wsName', 'data-ws-name') || labelForPath(p);
    if (btn.classList.contains('ws-star')) { stopEv(e); toggleFavorite({ path: p, type: type === 'dir' ? 'dir' : 'file', name }); }
    else if (btn.classList.contains('ws-pin-ws')) { stopEv(e); void addWorkspace(p, name); toast('已设为工作区：' + name); }
    else if (btn.classList.contains('ws-main')) {
      if (type === 'dir') void toggleSubdir(p);
      else if (actions.openFile) Promise.resolve(actions.openFile(p)).then(() => onActiveFileChanged(), () => {});
    }
  });
  onEl(byId('favorites-list'), 'click', (e) => {
    const btn = e.target?.closest?.('button'), row = btn?.closest?.('.fav-item');
    if (!btn || !row) return;
    const p = dataAttr(row, 'favPath', 'data-fav-path'), key = normPath(p);
    if (btn.classList.contains('fav-rm') || btn.classList.contains('fav-broken-rm')) { stopEv(e); removeFavorite(p); }
    else if (btn.classList.contains('fav-main')) {
      const item = favorites.find((f) => normPath(f.path) === key);
      if (item) void openFavoriteItem(item, key);
    }
  });

  window?.addEventListener?.('folioprism:state-external-sync', (ev) => {
    const k = ev?.detail?.key;
    if (k === keyOf('favorites', 'media-reader/favorites')) { favorites = loadPersistedFavorites(); rebuildFavKeys(); renderFavorites(); syncCurrentFileStar(); syncTreeStars(); }
    else if (k === keyOf('workspaces', 'media-reader/workspaces')) { const w = loadPersistedWorkspaces(); workspaces = w.items; activeWorkspaceId = w.activeId; renderWorkspaceBar(); }
  });
  onEl(byId('btn-star-current') || $('#btn-star-current'), 'click', () => {
    if (!state.currentFile || state.isWebLocalFile || isVirtual(state.currentFile)) return;
    const res = toggleFavorite({ path: state.currentFile, type: 'file', name: baseName(state.currentFile) });
    toast(res.favorited ? '已加入收藏' : '已取消收藏');
  });
  $$('[data-sb-tab]').forEach((b) => onEl(b, 'click', () => setSidebarTab(dataAttr(b, 'sbTab', 'data-sb-tab'))));
  $$('[data-olist-tab]').forEach((b) => onEl(b, 'click', () => setOutlineListTab(dataAttr(b, 'olistTab', 'data-olist-tab'))));
  onEl(byId('ws-select'), 'change', () => { const v = byId('ws-select')?.value; if (v) void selectWorkspace(v); });
  onEl(byId('ws-add-btn'), 'click', () => { void promptAddWorkspace(); });
  onEl(byId('ws-pin-cur-btn'), 'click', () => {
    const target = currentBrowsePath && currentBrowsePath !== DRIVES_PATH ? currentBrowsePath : (state.root && !isVirtual(state.root) ? state.root : '');
    if (!target) return toast('请先进入具体目录再设为工作区', 'warn');
    void addWorkspace(target); toast('已添加工作区：' + labelForPath(target));
  });
  onEl(byId('ws-remove-btn'), 'click', () => { if (removeWorkspace(activeWorkspaceId)) toast('已移除工作区'); });
  onEl(byId('ws-up-btn'), 'click', () => { if (currentBrowseParent) void loadDirectory(currentBrowseParent); else if (currentBrowsePath && currentBrowsePath !== DRIVES_PATH) void browseDrivesFallback(); });
  onEl(byId('ws-refresh-btn'), 'click', () => { dirCache.clear(); void loadDirectory(currentBrowsePath || activeWs()?.path || DRIVES_PATH, { refresh: true }); });
  onEl(byId('ws-drives-btn'), 'click', () => { void browseDrivesFallback(); });
  onEl(showAllEl, 'change', () => { showAllFiles = Boolean(showAllEl?.checked); renderTree(); });
  onEl(byId('ws-path-go'), 'click', submitPathInput);
  onEl(byId('ws-path-input'), 'keydown', (e) => { if (e?.key === 'Enter') { preventEv(e); submitPathInput(); } });
  window?.readerNative?.onOpenFolder?.((dir) => { if (dir) { applySidebarTab('files', { skipAutoLoad: true }); void addWorkspace(dir); } });
}
