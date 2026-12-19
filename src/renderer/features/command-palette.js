/* ==========================================================================
   FolioPrism（棱阅）—— Ctrl+K 统一命令面板与跨文档 BM25 全局检索
   ========================================================================== */

import { escapeHtml, toast } from '../core/dom.js';
import { state } from '../core/state.js';
import { api, apiPost } from '../core/api.js';

const SOURCE_LABELS = { document: '正文', epub: 'EPUB', subtitle: '字幕', annotation: '批注', vocab: '生词', command: '命令' };
const queryCache = new Map();
const cacheGet = (k) => { if (!queryCache.has(k)) return null; const v = queryCache.get(k); queryCache.delete(k); queryCache.set(k, v); return v; };
const cacheSet = (k, v) => { queryCache.delete(k); queryCache.set(k, v); if (queryCache.size > 64) queryCache.delete(queryCache.keys().next().value); };

let initialized = false, isOpen = false, reindexing = false;
let overlayEl = null, inputEl = null, listEl = null, statusEl = null, reindexBtn = null;
let activeIdx = 0, currentItems = [], debounceTimer = null, activeAbort = null;
let registeredCommands = [], openFileHandler = null;

function ensureModal() {
  if (overlayEl) return overlayEl;
  if (typeof document === 'undefined' || !document.body) return null;
  const wrap = document.createElement('div');
  wrap.id = 'cmd-palette-overlay';
  wrap.className = 'cmd-palette-overlay';
  wrap.hidden = true;
  wrap.innerHTML =
    '<div class="cmd-palette-box" role="dialog" aria-modal="true" aria-label="命令面板与全局检索">' +
    '<div class="cmd-palette-head"><input id="cmd-palette-input" class="cmd-palette-input" type="text" placeholder="搜索工作区全文 / 批注 / 生词，或输入 > 执行命令…" autocomplete="off" /></div>' +
    '<div id="cmd-palette-list" class="cmd-palette-list"></div>' +
    '<div class="cmd-palette-foot"><span id="cmd-palette-status" class="muted">Ctrl+K 切换 · ↑↓ 选择 · Enter 打开 · Esc 关闭</span>' +
    '<button id="cmd-palette-reindex" class="btn btn-mini" type="button">重建当前工作区索引</button></div></div>';
  document.body.appendChild(wrap);
  overlayEl = wrap;
  inputEl = wrap.querySelector('#cmd-palette-input');
  listEl = wrap.querySelector('#cmd-palette-list');
  statusEl = wrap.querySelector('#cmd-palette-status');
  reindexBtn = wrap.querySelector('#cmd-palette-reindex');

  wrap.addEventListener('click', (e) => { if (e.target === wrap) closeCommandPalette(); });
  inputEl?.addEventListener('input', scheduleQuery);
  listEl?.addEventListener('click', (e) => {
    const row = e.target?.closest?.('.cmd-item');
    const idx = row ? parseInt(row.dataset?.idx || '-1', 10) : -1;
    if (idx >= 0) executeItem(idx);
  });
  reindexBtn?.addEventListener('click', triggerReindex);
  return overlayEl;
}

function renderList() {
  if (!listEl) return;
  if (!currentItems.length) {
    listEl.innerHTML = '<div class="cmd-empty muted">无匹配结果。可输入 > 查看快捷命令，或点击右下角重建工作区索引。</div>';
    return;
  }
  if (activeIdx < 0 || activeIdx >= currentItems.length) activeIdx = 0;
  listEl.innerHTML = currentItems.map((it, idx) =>
    `<div class="${idx === activeIdx ? 'cmd-item active' : 'cmd-item'}" data-idx="${idx}">` +
    `<span class="cmd-badge">${escapeHtml(SOURCE_LABELS[it.sourceType] || '结果')}</span>` +
    `<div class="cmd-main"><div class="cmd-title">${escapeHtml(it.title || '')}</div>` +
    (it.snippet ? `<div class="cmd-snippet muted">${escapeHtml(it.snippet)}</div>` : '') + '</div></div>'
  ).join('');
}

function moveActive(delta) {
  const n = currentItems.length;
  if (!n) return;
  const prev = activeIdx;
  activeIdx = (activeIdx + delta + n) % n;
  if (!listEl || prev === activeIdx) return;
  const oldRow = listEl.children?.[prev] || listEl.querySelector?.(`[data-idx="${prev}"]`);
  const newRow = listEl.children?.[activeIdx] || listEl.querySelector?.(`[data-idx="${activeIdx}"]`);
  if (oldRow?.classList && newRow?.classList) {
    oldRow.classList.remove('active');
    newRow.classList.add('active');
    newRow.scrollIntoView?.({ block: 'nearest' });
  } else renderList();
}

function filterCommands(raw) {
  const q = String(raw || '').trim().toLowerCase();
  return registeredCommands
    .filter((c) => !q || c.title.toLowerCase().includes(q) || (c.keywords || '').toLowerCase().includes(q))
    .map((c) => ({ sourceType: 'command', title: c.title, snippet: c.hint || '', run: c.run }));
}

function applySearchData(q, data) {
  const rows = Array.isArray(data?.results) ? data.results : [];
  currentItems = rows.concat(filterCommands(q).slice(0, 3));
  activeIdx = 0;
  if (statusEl && data) statusEl.textContent = `已索引 ${data.totalDocs || 0} 篇 / ${data.totalChunks || 0} 切片`;
  renderList();
}

async function runQuery() {
  const q = inputEl ? inputEl.value.trim() : '';
  if (!q || q.startsWith('>')) {
    currentItems = filterCommands(q.startsWith('>') ? q.slice(1).trim() : '');
    activeIdx = 0;
    renderList();
    return;
  }
  const cached = cacheGet(q);
  if (cached) { applySearchData(q, cached); return; }
  if (activeAbort) { try { activeAbort.abort(); } catch (_) {} activeAbort = null; }
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  activeAbort = ctrl;
  try {
    const data = await api('/api/search/query?q=' + encodeURIComponent(q) + '&limit=20', null, ctrl ? { signal: ctrl.signal } : undefined);
    if (ctrl?.signal.aborted) return;
    if (data) cacheSet(q, data);
    applySearchData(q, data);
  } catch (e) {
    if (e?.name === 'AbortError') return;
    currentItems = filterCommands(q);
    activeIdx = 0;
    renderList();
  }
}

function scheduleQuery() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => { debounceTimer = null; runQuery(); }, 35);
}

async function triggerReindex() {
  if (reindexing) return;
  reindexing = true;
  if (reindexBtn) reindexBtn.disabled = true;
  const dir = state.root || state.rootDir || '';
  if (statusEl) statusEl.textContent = '正在增量建立工作区索引…';
  try {
    const res = await apiPost('/api/search/index', { dir });
    queryCache.clear();
    if (statusEl && res) statusEl.textContent = `索引完成：新增/更新 ${res.indexedFiles || 0} 篇，跳过未改 ${res.skippedUnchanged || 0} 篇（共 ${res.totalDocs || 0} 篇）`;
    runQuery();
  } catch (e) {
    toast('索引构建失败：' + (e?.message || '未知错误'), 'err');
  } finally {
    reindexing = false;
    if (reindexBtn) reindexBtn.disabled = false;
  }
}

function executeItem(idx) {
  const it = currentItems[idx];
  if (!it) return;
  closeCommandPalette();
  if (typeof it.run === 'function') { it.run(); return; }
  if (it.filePath && typeof openFileHandler === 'function') {
    const loc = it.locator && typeof it.locator === 'object' ? it.locator : null;
    const opts = {};
    if (loc) {
      if (Number.isInteger(loc.chapterIndex)) opts.chapterIndex = loc.chapterIndex;
      if (Number.isInteger(loc.page)) opts.page = loc.page;
      if (Number.isInteger(loc.chunkIndex)) opts.chunkIndex = loc.chunkIndex;
      if (loc.id != null) opts.id = loc.id;
      opts.locator = { ...(it.snippet ? { snippet: it.snippet } : null), ...loc };
    }
    if (it.snippet) opts.snippet = it.snippet;
    openFileHandler(it.filePath, opts);
  }
}

export function openCommandPalette(initialText = '') {
  const modal = ensureModal();
  if (!modal) return;
  isOpen = true;
  modal.hidden = false;
  if (inputEl) { inputEl.value = initialText; inputEl.focus?.(); }
  runQuery();
}

export function closeCommandPalette() {
  isOpen = false;
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  if (activeAbort) { try { activeAbort.abort(); } catch (_) {} activeAbort = null; }
  if (overlayEl) overlayEl.hidden = true;
}

export function isCommandPaletteOpen() { return isOpen; }

export function initCommandPalette({ commands = [], openFile = null } = {}) {
  registeredCommands = Array.isArray(commands) ? commands.slice() : [];
  openFileHandler = openFile;
  if (initialized) return;
  initialized = true;
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;

  if (typeof document.getElementById === 'function') {
    document.getElementById('btn-cmd-capsule')?.addEventListener?.('click', () => openCommandPalette(''));
  }

  document.addEventListener('keydown', (e) => {
    const key = String(e?.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && key === 'k') {
      e.preventDefault(); e.stopImmediatePropagation?.();
      isOpen ? closeCommandPalette() : openCommandPalette('');
      return;
    }
    if (!isOpen) return;
    if (key === 'escape') { e.preventDefault(); e.stopImmediatePropagation?.(); closeCommandPalette(); }
    else if (key === 'arrowdown') { e.preventDefault(); moveActive(1); }
    else if (key === 'arrowup') { e.preventDefault(); moveActive(-1); }
    else if (key === 'enter') { e.preventDefault(); executeItem(activeIdx); }
  }, true);
}
