/* ==========================================================================
   FolioPrism（棱阅）—— 生词本（划词/悬停收录 · 语境例句 · CSV/Anki 导出 · 升级术语）
   ========================================================================== */

import { $, escapeHtml, escapeAttr, baseName, toast } from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';
import { api, apiPost } from '../core/api.js';
import { registerVocabPanel } from './right-panel.js';

const MAX_CONTEXT_LEN = 280;
const MAX_WORD_LEN = 120;
const MAX_MEANINGS = 12;
const CSV_HEADER = 'Word,Phonetic,Meaning,Context,Source,Mastered,LookupCount,CreatedAt';
const UNSAFE_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const vocab = {
  items: [], byKey: new Map(),
  filter: { scope: 'all', status: 'all', query: '' },
  serverStatus: 'unknown', loadSeq: 0, ui: null, initialized: false,
};

function byId(id) {
  if (typeof document === 'undefined') return null;
  if (typeof document.getElementById === 'function') return document.getElementById(id);
  const el = $('#' + id);
  return el && el.id === id ? el : null;
}
const localKey = () => (LS && LS.vocab) || 'media-reader/vocab';
const syncWordTipUi = () => { if (typeof actions.syncWordTipVocabButton === 'function') actions.syncWordTipVocabButton(); };

export function normalizeVocabWord(w) {
  return String(w == null ? '' : w).replace(/\s+/g, ' ').trim().toLowerCase();
}

function clampContext(s, maxLen = MAX_CONTEXT_LEN) {
  const clean = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function sanitizeMeanings(raw) {
  const src = Array.isArray(raw) ? raw : (typeof raw === 'string' && raw.trim() ? [raw] : []);
  const out = [], seen = new Set();
  for (const m of src) {
    if (typeof m !== 'string') continue;
    const s = m.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!s || seen.has(s)) continue;
    seen.add(s); out.push(s);
    if (out.length >= MAX_MEANINGS) break;
  }
  return out;
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const word = String(raw.word == null ? '' : raw.word).replace(/\s+/g, ' ').trim().slice(0, MAX_WORD_LEN);
  const key = normalizeVocabWord(word);
  if (!key) return null;
  const now = Date.now();
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Math.floor(Number(raw.createdAt)) : now;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Math.floor(Number(raw.updatedAt)) : createdAt;
  const lookupCount = Number.isFinite(Number(raw.lookupCount)) && Number(raw.lookupCount) >= 1 ? Math.floor(Number(raw.lookupCount)) : 1;
  const sourceFile = typeof raw.sourceFile === 'string' && !raw.sourceFile.includes('\0') ? raw.sourceFile.slice(0, 1024) : '';
  const sourceName = String(raw.sourceName || (sourceFile ? baseName(sourceFile) : '') || '').trim().slice(0, 256);
  const sourceDir = typeof raw.sourceDir === 'string' && !raw.sourceDir.includes('\0') ? raw.sourceDir.slice(0, 1024) : '';
  // 服务端补全的文件采样哈希与工作区相对路径必须原样往返，
  // 否则每次整表保存都会丢掉哈希，文件移动/改名后无法自愈来源路径。
  const sourceSampleHash = typeof raw.sourceSampleHash === 'string' && /^[0-9a-f]{64}$/i.test(raw.sourceSampleHash.trim())
    ? raw.sourceSampleHash.trim().toLowerCase()
    : '';
  const sourceRelPath = typeof raw.sourceRelPath === 'string' && !raw.sourceRelPath.includes('\0')
    ? raw.sourceRelPath.slice(0, 1024)
    : '';
  const idRaw = typeof raw.id === 'string' ? raw.id.trim().slice(0, 100) : '';
  const id = idRaw && !UNSAFE_IDS.has(idRaw) ? idRaw : ('vocab-' + now + '-' + Math.random().toString(36).slice(2, 7));
  return {
    id, word, normalizedWord: key,
    phonetic: String(raw.phonetic == null ? '' : raw.phonetic).trim().slice(0, 120),
    meanings: sanitizeMeanings(raw.meanings), context: clampContext(raw.context || '', MAX_CONTEXT_LEN),
    sourceFile, sourceName, sourceDir, sourceSampleHash, sourceRelPath,
    mastered: Boolean(raw.mastered), lookupCount, createdAt, updatedAt,
  };
}

function rebuildIndex(list) {
  vocab.items = []; vocab.byKey.clear();
  for (const raw of Array.isArray(list) ? list : []) {
    const item = normalizeEntry(raw);
    if (!item || vocab.byKey.has(item.normalizedWord)) continue;
    vocab.byKey.set(item.normalizedWord, item);
    vocab.items.push(item);
  }
}

function readLocalItems() {
  try {
    const parsed = typeof localStorage !== 'undefined' ? JSON.parse(localStorage.getItem(localKey()) || '[]') : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) { return []; }
}

function writeLocalItems(items) {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(localKey(), JSON.stringify(items)); return true; }
  catch (_) { return false; }
}

async function persistVocab() {
  const snapshot = vocab.items.map((it) => Object.assign({}, it, { meanings: it.meanings.slice() }));
  if (vocab.serverStatus === 'offline' || (state.isWebLocalFile && vocab.serverStatus !== 'online')) {
    writeLocalItems(snapshot); return { ok: true, storage: 'local' };
  }
  try {
    const res = await apiPost('/api/vocab', { items: snapshot });
    if (res && (res.ok || Array.isArray(res.items) || typeof res.count === 'number')) {
      vocab.serverStatus = 'online'; return { ok: true, storage: 'server' };
    }
    vocab.serverStatus = 'offline'; writeLocalItems(snapshot);
    return { ok: true, storage: 'local' };
  } catch (_) {
    vocab.serverStatus = 'offline'; writeLocalItems(snapshot);
    return { ok: false, storage: 'local' };
  }
}

/* ------------------------------------------------ 纯导出格式化：CSV / Anki TSV */

export function escapeCsvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function formatCreatedAt(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

export function buildVocabCsv(items) {
  const rows = (Array.isArray(items) ? items : []).map((it) => {
    const o = it || {};
    const meaning = Array.isArray(o.meanings) ? o.meanings.filter(Boolean).join('; ') : String(o.meaning || '');
    const source = o.sourceName || (o.sourceFile ? baseName(o.sourceFile) : '');
    return [
      o.word || '', o.phonetic || '', meaning, o.context || '', source,
      o.mastered ? 'Yes' : 'No', String(Math.max(1, Math.floor(Number(o.lookupCount) || 1))), formatCreatedAt(o.createdAt),
    ].map(escapeCsvCell).join(',');
  });
  return '\uFEFF' + CSV_HEADER + '\r\n' + rows.join('\r\n');
}

const cleanTsvText = (s) => String(s == null ? '' : s).replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sanitizeAnkiTag = (raw) =>
  cleanTsvText(raw).replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);

function highlightWordInContextHtml(context, word) {
  const cleanCtx = cleanTsvText(context);
  if (!cleanCtx) return '';
  const cleanWord = cleanTsvText(word);
  if (!cleanWord) return escapeHtml(cleanCtx);
  const esc = escapeRegExp(cleanWord);
  const asciiEdges = /^[A-Za-z0-9_]/.test(cleanWord) && /[A-Za-z0-9_]$/.test(cleanWord);
  let re = asciiEdges ? new RegExp('\\b' + esc + '\\b', 'gi') : new RegExp(esc, 'gi');
  if (asciiEdges && !re.test(cleanCtx)) re = new RegExp(esc, 'gi');
  re.lastIndex = 0;
  let out = '', last = 0, m;
  while ((m = re.exec(cleanCtx)) !== null) {
    if (!m[0]) { re.lastIndex++; continue; }
    if (m.index > last) out += escapeHtml(cleanCtx.slice(last, m.index));
    out += '<b>' + escapeHtml(m[0]) + '</b>';
    last = m.index + m[0].length;
  }
  return last < cleanCtx.length ? out + escapeHtml(cleanCtx.slice(last)) : out;
}

export function buildVocabAnkiTsv(items) {
  const lines = ['#separator:tab', '#html:true', '#tags column:5'];
  for (const raw of Array.isArray(items) ? items : []) {
    const it = raw || {};
    const word = cleanTsvText(it.word);
    const phonetic = cleanTsvText(it.phonetic).replace(/^\/+|\/+$/g, '');
    const front = escapeHtml(word) + (phonetic ? '<br><small>/' + escapeHtml(phonetic) + '/</small>' : '');
    const back = (Array.isArray(it.meanings) ? it.meanings : []).map(cleanTsvText).filter(Boolean).map(escapeHtml).join('<br>');
    const contextHtml = highlightWordInContextHtml(it.context, word);
    const sourceRaw = cleanTsvText(it.sourceName || (it.sourceFile ? baseName(it.sourceFile) : ''));
    const srcTag = sanitizeAnkiTag(sourceRaw);
    const tags = srcTag ? 'FolioPrism ' + srcTag : 'FolioPrism';
    lines.push([front, back, contextHtml, escapeHtml(sourceRaw), tags].map((f) => String(f).replace(/[\t\r\n]+/g, ' ')).join('\t'));
  }
  return lines.join('\n');
}

function triggerDownload(content, mime, fileName, count) {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof document === 'undefined') {
    toast('当前环境不支持导出文件', 'warn'); return { ok: false, fileName, content, count };
  }
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement('a');
  a.href = url; a.download = fileName; a.style.display = 'none';
  if (document.body) document.body.appendChild(a);
  a.click(); a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ } }, 1000);
  toast('已导出 ' + fileName + '（' + count + ' 词）');
  return { ok: true, fileName, content, count };
}

export function downloadVocabCsv(items) {
  const list = Array.isArray(items) ? items : getVocabItems();
  return triggerDownload(buildVocabCsv(list), 'text/csv;charset=utf-8', 'folioprism-vocab.csv', list.length);
}
export function downloadVocabAnki(items) {
  const list = Array.isArray(items) ? items : getVocabItems();
  return triggerDownload(buildVocabAnkiTsv(list), 'text/tab-separated-values;charset=utf-8', 'folioprism-anki.txt', list.length);
}

/* ------------------------------------------------ 筛选、抽屉渲染与数据操作 */

function matchesCurrentDoc(item) {
  const curFile = state.currentFile || '';
  if (!curFile) return false;
  if (!state.isWebLocalFile && item.sourceFile) {
    if (item.sourceFile === curFile) return true;
    return (/^[A-Za-z]:/.test(curFile) || /^[A-Za-z]:/.test(item.sourceFile)) && item.sourceFile.toLowerCase() === curFile.toLowerCase();
  }
  const curName = baseName(curFile) || curFile;
  const itemName = item.sourceName || (item.sourceFile ? baseName(item.sourceFile) : '');
  return Boolean(curName && itemName && itemName === curName);
}

function getFilteredItems() {
  const q = String(vocab.filter.query || '').trim().toLowerCase();
  return vocab.items.filter((item) => {
    if (vocab.filter.scope === 'current' && !matchesCurrentDoc(item)) return false;
    if (vocab.filter.status === 'learning' && item.mastered) return false;
    if (vocab.filter.status === 'mastered' && !item.mastered) return false;
    if (q) {
      const hay = (item.word + '\n' + item.phonetic + '\n' + item.meanings.join(' ') + '\n' + item.context + '\n' + item.sourceName).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }).sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
}

function syncFilterControls() {
  if (!vocab.ui) return;
  const syncBtns = (btns, attr, val) => {
    for (const btn of btns) {
      const active = btn.getAttribute(attr) === val;
      if (btn.classList) btn.classList.toggle('active', active);
      if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  };
  syncBtns(vocab.ui.scopeBtns, 'data-vocab-scope', vocab.filter.scope);
  syncBtns(vocab.ui.statusBtns, 'data-vocab-status', vocab.filter.status);
  if (vocab.ui.searchEl && vocab.ui.searchEl.value !== vocab.filter.query) vocab.ui.searchEl.value = vocab.filter.query;
}

function makeCardEl(item) {
  const card = document.createElement('div');
  card.className = 'vocab-card' + (item.mastered ? ' mastered' : '');
  if (card.dataset) card.dataset.vocabId = item.id;
  if (typeof card.setAttribute === 'function') card.setAttribute('data-vocab-id', item.id);
  const meaningsHtml = item.meanings.length
    ? item.meanings.map((m) => '<div class="vocab-meaning">' + escapeHtml(m) + '</div>').join('')
    : '<div class="vocab-meaning muted">暂无释义</div>';
  const contextHtml = item.context ? '<div class="vocab-context">' + highlightWordInContextHtml(item.context, item.word) + '</div>' : '';
  const sourceLabel = item.sourceName || (item.sourceFile ? baseName(item.sourceFile) : '');
  const sourceHtml = item.sourceFile
    ? '<button type="button" class="vocab-source-link" title="' + escapeAttr(item.sourceFile) + '">' + escapeHtml(sourceLabel) + '</button>'
    : (sourceLabel ? '<span class="vocab-source-label">' + escapeHtml(sourceLabel) + '</span>' : '');
  const countBadge = item.lookupCount > 1 ? '<span class="vocab-lookup-badge" title="累计查词次数">×' + item.lookupCount + '</span>' : '';
  card.innerHTML =
    '<div class="vocab-card-head"><div class="vocab-word-line"><span class="vocab-word">' + escapeHtml(item.word) + '</span>' +
      (item.phonetic ? '<span class="vocab-phonetic">/' + escapeHtml(item.phonetic.replace(/^\/+|\/+$/g, '')) + '/</span>' : '') +
      countBadge + '</div><button type="button" class="btn btn-mini vocab-speak-btn" title="朗读单词" aria-label="朗读单词">🔊</button></div>' +
    '<div class="vocab-meanings">' + meaningsHtml + '</div>' + contextHtml +
    (sourceHtml ? '<div class="vocab-meta">' + sourceHtml + '</div>' : '') +
    '<div class="vocab-card-actions">' +
      '<button type="button" class="btn btn-mini vocab-master-btn">' + (item.mastered ? '已掌握' : '标记掌握') + '</button>' +
      '<button type="button" class="btn btn-mini vocab-glossary-btn" title="加入个人专业术语表">加入术语表</button>' +
      '<button type="button" class="btn btn-mini vocab-del-btn">删除</button></div>';
  const bind = (sel, fn) => { const el = card.querySelector && card.querySelector(sel); if (el && el.addEventListener) el.addEventListener('click', fn); };
  bind('.vocab-speak-btn', () => { if (typeof actions.speakOne === 'function') actions.speakOne(item.word); });
  bind('.vocab-source-link', () => { if (item.sourceFile && typeof actions.openFile === 'function') actions.openFile(item.sourceFile); });
  bind('.vocab-master-btn', () => toggleVocabMastered(item.id));
  bind('.vocab-glossary-btn', () => promoteVocabToGlossary(item.id));
  bind('.vocab-del-btn', () => removeVocabWord(item.id));
  return card;
}

function ensureUi() {
  if (vocab.ui || typeof document === 'undefined' || typeof document.createElement !== 'function') return vocab.ui;
  const actionsEl = document.createElement('div');
  actionsEl.className = 'vocab-actions';
  actionsEl.innerHTML =
    '<span id="vocab-count" class="vocab-count">0 词</span>' +
    '<button type="button" id="vocab-export-csv" class="btn btn-mini" title="导出 CSV 表格">CSV</button>' +
    '<button type="button" id="vocab-export-anki" class="btn btn-mini" title="导出 Anki 卡片">Anki</button>';
  const bodyEl = document.createElement('div');
  bodyEl.className = 'vocab-wrap';
  bodyEl.innerHTML =
    '<div class="vocab-toolbar">' +
      '<input id="vocab-search" class="vocab-search" type="search" spellcheck="false" placeholder="搜索生词 / 释义 / 例句…" aria-label="搜索生词">' +
      '<div class="vocab-filters"><div class="vocab-filter-group" role="group" aria-label="文档范围">' +
        '<button type="button" class="btn btn-mini active" data-vocab-scope="all">全部文档</button>' +
        '<button type="button" class="btn btn-mini" data-vocab-scope="current">当前文档</button></div>' +
      '<div class="vocab-filter-group" role="group" aria-label="掌握状态">' +
        '<button type="button" class="btn btn-mini active" data-vocab-status="all">全部</button>' +
        '<button type="button" class="btn btn-mini" data-vocab-status="learning">待掌握</button>' +
        '<button type="button" class="btn btn-mini" data-vocab-status="mastered">已掌握</button></div></div>' +
    '</div><div id="vocab-list" class="vocab-list"></div>';
  const countEl = actionsEl.querySelector('#vocab-count');
  const csvBtn = actionsEl.querySelector('#vocab-export-csv');
  const ankiBtn = actionsEl.querySelector('#vocab-export-anki');
  const searchEl = bodyEl.querySelector('#vocab-search');
  const listEl = bodyEl.querySelector('#vocab-list');
  const scopeBtns = Array.from(bodyEl.querySelectorAll('[data-vocab-scope]') || []);
  const statusBtns = Array.from(bodyEl.querySelectorAll('[data-vocab-status]') || []);
  const pickExport = () => {
    const filtered = getFilteredItems();
    if (!filtered.length) { toast(vocab.items.length ? '当前筛选结果为空' : '生词本暂无词条可导出', 'warn'); return null; }
    return filtered;
  };
  if (csvBtn) csvBtn.addEventListener('click', () => { const list = pickExport(); if (list) downloadVocabCsv(list); });
  if (ankiBtn) ankiBtn.addEventListener('click', () => { const list = pickExport(); if (list) downloadVocabAnki(list); });
  if (searchEl) searchEl.addEventListener('input', () => setVocabFilter({ query: searchEl.value || '' }));
  for (const btn of scopeBtns) btn.addEventListener('click', () => setVocabFilter({ scope: btn.getAttribute('data-vocab-scope') || 'all' }));
  for (const btn of statusBtns) btn.addEventListener('click', () => setVocabFilter({ status: btn.getAttribute('data-vocab-status') || 'all' }));
  return (vocab.ui = { actionsEl, bodyEl, countEl, csvBtn, ankiBtn, searchEl, listEl, scopeBtns, statusBtns });
}

export function renderVocabList() {
  const total = vocab.items.length;
  const topBtn = byId('btn-vocab-panel');
  if (topBtn) topBtn.textContent = total > 0 ? '生词本 (' + total + ')' : '生词本';
  const ui = ensureUi();
  if (!ui) return;
  const filtered = getFilteredItems();
  if (ui.countEl) ui.countEl.textContent = filtered.length === total ? (total + ' 词') : (filtered.length + '/' + total + ' 词');
  syncFilterControls();
  if (!ui.listEl) return;
  ui.listEl.innerHTML = '';
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'vocab-empty';
    empty.textContent = total === 0
      ? '悬停或划词查词后点击「+ 生词本」即可收录生词与上下文例句' : '没有符合当前筛选条件的生词';
    ui.listEl.appendChild(empty);
    return;
  }
  for (const item of filtered) ui.listEl.appendChild(makeCardEl(item));
}

export async function loadVocab() {
  const seq = ++vocab.loadSeq;
  try {
    const res = await api('/api/vocab');
    if (seq !== vocab.loadSeq) return getVocabItems();
    if (res && Array.isArray(res.items)) { vocab.serverStatus = 'online'; rebuildIndex(res.items); }
    else { vocab.serverStatus = 'offline'; rebuildIndex(readLocalItems()); }
  } catch (_) {
    if (seq !== vocab.loadSeq) return getVocabItems();
    vocab.serverStatus = 'offline'; rebuildIndex(readLocalItems());
  }
  renderVocabList(); syncWordTipUi();
  return getVocabItems();
}

export function hasVocabWord(word) { const k = normalizeVocabWord(word); return Boolean(k && vocab.byKey.has(k)); }

export function addOrUpdateVocab(entry) {
  const norm = normalizeEntry(typeof entry === 'string' ? { word: entry } : entry);
  if (!norm) return null;
  const existing = vocab.byKey.get(norm.normalizedWord);
  const now = Date.now();
  let savedItem;
  if (existing) {
    existing.word = norm.word || existing.word;
    if (norm.phonetic) existing.phonetic = norm.phonetic;
    if (norm.meanings.length) existing.meanings = sanitizeMeanings([...norm.meanings, ...existing.meanings]);
    if (norm.context) existing.context = clampContext(norm.context, MAX_CONTEXT_LEN);
    if (norm.sourceFile) existing.sourceFile = norm.sourceFile;
    if (norm.sourceName) existing.sourceName = norm.sourceName;
    if (norm.sourceDir) existing.sourceDir = norm.sourceDir;
    existing.lookupCount = Math.max(1, existing.lookupCount) + 1;
    existing.updatedAt = now;
    savedItem = existing;
  } else {
    norm.createdAt = now; norm.updatedAt = now;
    vocab.byKey.set(norm.normalizedWord, norm); vocab.items.unshift(norm);
    savedItem = norm;
  }
  persistVocab(); renderVocabList(); syncWordTipUi();
  return savedItem;
}

export function toggleVocabWord(entry) {
  const key = normalizeVocabWord(typeof entry === 'string' ? entry : (entry && entry.word));
  if (!key) return { saved: false, item: null };
  const existing = vocab.byKey.get(key);
  if (existing) {
    vocab.byKey.delete(key);
    const idx = vocab.items.indexOf(existing);
    if (idx >= 0) vocab.items.splice(idx, 1);
    persistVocab(); renderVocabList(); syncWordTipUi();
    toast('已从生词本移除「' + existing.word + '」');
    return { saved: false, item: null };
  }
  const added = addOrUpdateVocab(typeof entry === 'string' ? { word: entry } : entry);
  if (added) toast('已加入生词本「' + added.word + '」');
  return { saved: Boolean(added), item: added };
}

export function touchVocabLookup(word) {
  const item = vocab.byKey.get(normalizeVocabWord(word)) || null;
  if (!item) return null;
  item.lookupCount = Math.max(1, item.lookupCount) + 1;
  item.updatedAt = Date.now();
  persistVocab(); renderVocabList();
  return item;
}

export function toggleVocabMastered(id) {
  const item = vocab.items.find((it) => it.id === id);
  if (!item) return null;
  item.mastered = !item.mastered;
  item.updatedAt = Date.now();
  persistVocab(); renderVocabList();
  return item;
}

export function removeVocabWord(id) {
  const idx = vocab.items.findIndex((it) => it.id === id);
  if (idx < 0) return false;
  const [removed] = vocab.items.splice(idx, 1);
  vocab.byKey.delete(removed.normalizedWord);
  persistVocab(); renderVocabList(); syncWordTipUi();
  return true;
}

export async function promoteVocabToGlossary(id) {
  const item = vocab.items.find((it) => it.id === id);
  if (!item) return null;
  const primaryMeaning = (item.meanings && item.meanings[0] ? String(item.meanings[0]) : '').trim();
  if (!primaryMeaning) { toast('该生词暂无释义，无法加入术语表', 'warn'); return null; }
  if (typeof actions.appendGlossaryTerm !== 'function') { toast('术语表功能暂不可用', 'warn'); return null; }
  try {
    const res = await actions.appendGlossaryTerm(item.word, primaryMeaning, { scope: 'global' });
    toast('已将「' + item.word + '」加入个人术语表');
    return res;
  } catch (e) {
    toast('加入术语表失败：' + ((e && e.message) || '未知错误'), 'err');
    return null;
  }
}

export function setVocabFilter(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  if (p.scope === 'all' || p.scope === 'current') vocab.filter.scope = p.scope;
  if (p.status === 'all' || p.status === 'learning' || p.status === 'mastered') vocab.filter.status = p.status;
  if (typeof p.query === 'string') vocab.filter.query = p.query;
  renderVocabList();
  return Object.assign({}, vocab.filter);
}

export function onVocabDocChanged() { renderVocabList(); }
export function getVocabItems() { return vocab.items.map((it) => Object.assign({}, it, { meanings: it.meanings.slice() })); }
export function getVocabState() {
  const masteredCount = vocab.items.filter((it) => it.mastered).length;
  return {
    count: vocab.items.length, masteredCount, learningCount: vocab.items.length - masteredCount,
    filter: Object.assign({}, vocab.filter), serverStatus: vocab.serverStatus, items: getVocabItems(),
  };
}

export function initVocab() {
  if (vocab.initialized) return;
  vocab.initialized = true;
  const ui = ensureUi();
  if (ui) registerVocabPanel({ title: '生词本', actionsEl: ui.actionsEl, bodyEl: ui.bodyEl });
  loadVocab();
}
