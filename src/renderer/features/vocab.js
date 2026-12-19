/* ==========================================================================
   FolioPrism（棱阅）—— 生词本（划词/悬停收录 · 增量查词计数 · CSV/Anki 导出）
   ========================================================================== */

import { byId, setButtonLabel, escapeHtml, escapeAttr, baseName, toast, readJsonStore, writeStore, downloadTextFile } from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';
import { api, apiPost, apiPatch } from '../core/api.js';
import { registerVocabPanel } from './right-panel.js';

const CSV_HEADER = 'Word,Phonetic,Meaning,Context,Source,Mastered,LookupCount,CreatedAt';
const UNSAFE_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const vocab = { items: [], byKey: new Map(), filter: { scope: 'all', status: 'all', query: '' }, serverStatus: 'unknown', loadSeq: 0, ui: null, initialized: false };

const localKey = () => LS?.vocab || 'media-reader/vocab';
const syncWordTipUi = () => actions.syncWordTipVocabButton?.();
export const normalizeVocabWord = (w) => String(w ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const clampCtx = (s, max = 280) => { const c = String(s ?? '').replace(/\s+/g, ' ').trim(); return c.length <= max ? c : c.slice(0, Math.max(1, max - 1)).trimEnd() + '…'; };
const cleanStr = (v, max) => (typeof v === 'string' && !v.includes('\0') ? v.slice(0, max) : '');
const cleanTsv = (s) => String(s ?? '').replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
const readLocalItems = () => { const a = readJsonStore(localKey(), []); return Array.isArray(a) ? a : []; };
const writeLocalItems = (items) => writeStore(localKey(), JSON.stringify(items));

function sanitizeMeanings(raw) {
  const out = [], seen = new Set();
  for (const m of Array.isArray(raw) ? raw : (typeof raw === 'string' && raw.trim() ? [raw] : [])) {
    if (typeof m !== 'string') continue;
    const s = m.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (s && !seen.has(s)) { seen.add(s); out.push(s); if (out.length >= 12) break; }
  }
  return out;
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const word = String(raw.word ?? '').replace(/\s+/g, ' ').trim().slice(0, 120), key = normalizeVocabWord(word);
  if (!key) return null;
  const now = Date.now(), createdAt = Number(raw.createdAt) > 0 ? Math.floor(Number(raw.createdAt)) : now;
  const sourceFile = cleanStr(raw.sourceFile, 1024), hashRaw = typeof raw.sourceSampleHash === 'string' ? raw.sourceSampleHash.trim() : '';
  const idRaw = typeof raw.id === 'string' ? raw.id.trim().slice(0, 100) : '';
  return {
    id: idRaw && !UNSAFE_IDS.has(idRaw) ? idRaw : `vocab-${now}-${Math.random().toString(36).slice(2, 7)}`,
    word, normalizedWord: key, phonetic: String(raw.phonetic ?? '').trim().slice(0, 120),
    meanings: sanitizeMeanings(raw.meanings), context: clampCtx(raw.context || ''),
    sourceFile, sourceName: String(raw.sourceName || (sourceFile ? baseName(sourceFile) : '') || '').trim().slice(0, 256),
    sourceDir: cleanStr(raw.sourceDir, 1024),
    sourceSampleHash: /^[0-9a-f]{64}$/i.test(hashRaw) ? hashRaw.toLowerCase() : '',
    sourceRelPath: cleanStr(raw.sourceRelPath, 1024), mastered: Boolean(raw.mastered),
    lookupCount: Number(raw.lookupCount) >= 1 ? Math.floor(Number(raw.lookupCount)) : 1,
    createdAt, updatedAt: Number(raw.updatedAt) > 0 ? Math.floor(Number(raw.updatedAt)) : createdAt,
  };
}

function rebuildIndex(list) {
  vocab.items = []; vocab.byKey.clear();
  for (const raw of Array.isArray(list) ? list : []) {
    const it = normalizeEntry(raw);
    if (it && !vocab.byKey.has(it.normalizedWord)) { vocab.byKey.set(it.normalizedWord, it); vocab.items.push(it); }
  }
}

async function persistVocab() {
  const snap = getVocabItems();
  if (vocab.serverStatus === 'offline' || (state.isWebLocalFile && vocab.serverStatus !== 'online')) { writeLocalItems(snap); return { ok: true, storage: 'local' }; }
  try {
    const res = await apiPost('/api/vocab', { items: snap });
    if (res && (res.ok || Array.isArray(res.items) || typeof res.count === 'number')) {
      vocab.serverStatus = 'online';
      for (const r of Array.isArray(res.items) ? res.items : []) {
        const local = vocab.byKey.get(normalizeVocabWord(r?.word));
        if (!local) continue;
        if (typeof r.sourceSampleHash === 'string' && /^[0-9a-f]{64}$/i.test(r.sourceSampleHash.trim())) local.sourceSampleHash = r.sourceSampleHash.trim().toLowerCase();
        if (typeof r.sourceRelPath === 'string' && !r.sourceRelPath.includes('\0')) local.sourceRelPath = r.sourceRelPath.slice(0, 1024);
      }
      return { ok: true, storage: 'server' };
    }
    vocab.serverStatus = 'offline'; writeLocalItems(snap); return { ok: true, storage: 'local' };
  } catch (_) { vocab.serverStatus = 'offline'; writeLocalItems(snap); return { ok: false, storage: 'local' }; }
}

export const escapeCsvCell = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

export function buildVocabCsv(items) {
  const rows = (Array.isArray(items) ? items : []).map((o = {}) => {
    const d = Number(o.createdAt) > 0 ? new Date(Number(o.createdAt)) : null;
    return [
      o.word || '', o.phonetic || '', Array.isArray(o.meanings) ? o.meanings.filter(Boolean).join('; ') : String(o.meaning || ''),
      o.context || '', o.sourceName || (o.sourceFile ? baseName(o.sourceFile) : ''), o.mastered ? 'Yes' : 'No',
      String(Math.max(1, Math.floor(Number(o.lookupCount) || 1))), d && !Number.isNaN(d.getTime()) ? d.toISOString() : '',
    ].map(escapeCsvCell).join(',');
  });
  return '\uFEFF' + CSV_HEADER + '\r\n' + rows.join('\r\n');
}

function highlightWordHtml(context, word) {
  const ctx = cleanTsv(context), w = cleanTsv(word);
  if (!ctx || !w) return escapeHtml(ctx);
  const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ascii = /^[A-Za-z0-9_]/.test(w) && /[A-Za-z0-9_]$/.test(w);
  let re = new RegExp(ascii ? '\\b' + esc + '\\b' : esc, 'gi');
  if (ascii && !re.test(ctx)) re = new RegExp(esc, 'gi');
  re.lastIndex = 0;
  let out = '', last = 0, m;
  while ((m = re.exec(ctx)) !== null) {
    if (!m[0]) { re.lastIndex++; continue; }
    if (m.index > last) out += escapeHtml(ctx.slice(last, m.index));
    out += '<b>' + escapeHtml(m[0]) + '</b>'; last = m.index + m[0].length;
  }
  return last < ctx.length ? out + escapeHtml(ctx.slice(last)) : out;
}

export function buildVocabAnkiTsv(items) {
  const lines = ['#separator:tab', '#html:true', '#tags column:5'];
  for (const o of Array.isArray(items) ? items : []) {
    if (!o) continue;
    const word = cleanTsv(o.word), phon = cleanTsv(o.phonetic).replace(/^\/+|\/+$/g, '');
    const front = escapeHtml(word) + (phon ? `<br><small>/${escapeHtml(phon)}/</small>` : '');
    const back = (Array.isArray(o.meanings) ? o.meanings : []).map(cleanTsv).filter(Boolean).map(escapeHtml).join('<br>');
    const src = cleanTsv(o.sourceName || (o.sourceFile ? baseName(o.sourceFile) : ''));
    const tag = src.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
    lines.push([front, back, highlightWordHtml(o.context, word), escapeHtml(src), tag ? 'FolioPrism ' + tag : 'FolioPrism'].map((f) => String(f).replace(/[\t\r\n]+/g, ' ')).join('\t'));
  }
  return lines.join('\n');
}

const exportVocab = (list, content, mime, fileName) => {
  const ok = downloadTextFile(content, fileName, mime);
  toast(ok ? `已导出 ${fileName}（${list.length} 词）` : '当前环境不支持导出文件', ok ? '' : 'warn');
  return { ok, fileName, content, count: list.length };
};
export const downloadVocabCsv = (items) => { const l = Array.isArray(items) ? items : getVocabItems(); return exportVocab(l, buildVocabCsv(l), 'text/csv;charset=utf-8', 'folioprism-vocab.csv'); };
export const downloadVocabAnki = (items) => { const l = Array.isArray(items) ? items : getVocabItems(); return exportVocab(l, buildVocabAnkiTsv(l), 'text/tab-separated-values;charset=utf-8', 'folioprism-anki.txt'); };

function matchesCurrentDoc(item) {
  const cur = state.currentFile || '';
  if (!cur) return false;
  if (!state.isWebLocalFile && item.sourceFile) return item.sourceFile === cur || ((/^[A-Za-z]:/.test(cur) || /^[A-Za-z]:/.test(item.sourceFile)) && item.sourceFile.toLowerCase() === cur.toLowerCase());
  const cn = baseName(cur) || cur, name = item.sourceName || (item.sourceFile ? baseName(item.sourceFile) : '');
  return Boolean(cn && name && name === cn);
}

function getFilteredItems() {
  const q = String(vocab.filter.query || '').trim().toLowerCase();
  return vocab.items.filter((it) => {
    if (vocab.filter.scope === 'current' && !matchesCurrentDoc(it)) return false;
    if ((vocab.filter.status === 'learning' && it.mastered) || (vocab.filter.status === 'mastered' && !it.mastered)) return false;
    return !q || `${it.word}\n${it.phonetic}\n${it.meanings.join(' ')}\n${it.context}\n${it.sourceName}`.toLowerCase().includes(q);
  }).sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
}

function makeCardEl(item) {
  const card = document.createElement('div');
  card.className = 'vocab-card' + (item.mastered ? ' mastered' : '');
  if (card.dataset) card.dataset.vocabId = item.id;
  card.setAttribute?.('data-vocab-id', item.id);
  const srcLabel = item.sourceName || (item.sourceFile ? baseName(item.sourceFile) : '');
  const srcHtml = item.sourceFile ? `<button type="button" class="vocab-source-link" title="${escapeAttr(item.sourceFile)}">${escapeHtml(srcLabel)}</button>` : (srcLabel ? `<span class="vocab-source-label">${escapeHtml(srcLabel)}</span>` : '');
  card.innerHTML =
    `<div class="vocab-card-head"><div class="vocab-word-line"><span class="vocab-word">${escapeHtml(item.word)}</span>${item.phonetic ? `<span class="vocab-phonetic">/${escapeHtml(item.phonetic.replace(/^\/+|\/+$/g, ''))}/</span>` : ''}${item.lookupCount > 1 ? `<span class="vocab-lookup-badge" title="累计查词次数">×${item.lookupCount}</span>` : ''}</div><button type="button" class="btn btn-mini vocab-speak-btn" title="朗读单词" aria-label="朗读单词">🔊</button></div>` +
    `<div class="vocab-meanings">${item.meanings.length ? item.meanings.map((m) => `<div class="vocab-meaning">${escapeHtml(m)}</div>`).join('') : '<div class="vocab-meaning muted">暂无释义</div>'}</div>` +
    (item.context ? `<div class="vocab-context">${highlightWordHtml(item.context, item.word)}</div>` : '') +
    (srcHtml ? `<div class="vocab-meta">${srcHtml}</div>` : '') +
    `<div class="vocab-card-actions"><button type="button" class="btn btn-mini vocab-master-btn">${item.mastered ? '已掌握' : '标记掌握'}</button><button type="button" class="btn btn-mini vocab-glossary-btn" title="加入个人专业术语表">加入术语表</button><button type="button" class="btn btn-mini vocab-del-btn">删除</button></div>`;
  return card;
}

function ensureUi() {
  if (vocab.ui || typeof document === 'undefined' || typeof document.createElement !== 'function') return vocab.ui;
  const actionsEl = document.createElement('div');
  actionsEl.className = 'vocab-actions';
  actionsEl.innerHTML = '<span id="vocab-count" class="vocab-count">0 词</span><button type="button" id="vocab-export-csv" class="btn btn-mini" title="导出 CSV 表格">CSV</button><button type="button" id="vocab-export-anki" class="btn btn-mini" title="导出 Anki 卡片">Anki</button>';
  const bodyEl = document.createElement('div');
  bodyEl.className = 'vocab-wrap';
  bodyEl.innerHTML = '<div class="vocab-toolbar"><input id="vocab-search" class="vocab-search" type="search" spellcheck="false" placeholder="搜索生词 / 释义 / 例句…" aria-label="搜索生词"><div class="vocab-filters"><div class="vocab-filter-group" role="group" aria-label="文档范围"><button type="button" class="btn btn-mini active" data-vocab-scope="all">全部文档</button><button type="button" class="btn btn-mini" data-vocab-scope="current">当前文档</button></div><div class="vocab-filter-group" role="group" aria-label="掌握状态"><button type="button" class="btn btn-mini active" data-vocab-status="all">全部</button><button type="button" class="btn btn-mini" data-vocab-status="learning">待掌握</button><button type="button" class="btn btn-mini" data-vocab-status="mastered">已掌握</button></div></div></div><div id="vocab-list" class="vocab-list"></div>';
  const countEl = actionsEl.querySelector('#vocab-count'), csvBtn = actionsEl.querySelector('#vocab-export-csv'), ankiBtn = actionsEl.querySelector('#vocab-export-anki');
  const searchEl = bodyEl.querySelector('#vocab-search'), listEl = bodyEl.querySelector('#vocab-list');
  const scopeBtns = Array.from(bodyEl.querySelectorAll('[data-vocab-scope]') || []), statusBtns = Array.from(bodyEl.querySelectorAll('[data-vocab-status]') || []);
  const pickExport = () => { const f = getFilteredItems(); if (!f.length) { toast(vocab.items.length ? '当前筛选结果为空' : '生词本暂无词条可导出', 'warn'); return null; } return f; };
  csvBtn?.addEventListener('click', () => { const l = pickExport(); if (l) downloadVocabCsv(l); });
  ankiBtn?.addEventListener('click', () => { const l = pickExport(); if (l) downloadVocabAnki(l); });
  searchEl?.addEventListener('input', () => setVocabFilter({ query: searchEl.value || '' }));
  scopeBtns.forEach((b) => b.addEventListener('click', () => setVocabFilter({ scope: b.getAttribute('data-vocab-scope') || 'all' })));
  statusBtns.forEach((b) => b.addEventListener('click', () => setVocabFilter({ status: b.getAttribute('data-vocab-status') || 'all' })));
  listEl?.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('button'), card = btn?.closest?.('.vocab-card');
    const id = card?.dataset?.vocabId || card?.getAttribute?.('data-vocab-id'), item = id && vocab.items.find((it) => it.id === id);
    if (!item) return;
    if (btn.classList.contains('vocab-speak-btn')) actions.speakOne?.(item.word);
    else if (btn.classList.contains('vocab-source-link') && item.sourceFile) actions.openFile?.(item.sourceFile);
    else if (btn.classList.contains('vocab-master-btn')) toggleVocabMastered(item.id);
    else if (btn.classList.contains('vocab-glossary-btn')) promoteVocabToGlossary(item.id);
    else if (btn.classList.contains('vocab-del-btn')) removeVocabWord(item.id);
  });
  return (vocab.ui = { actionsEl, bodyEl, countEl, csvBtn, ankiBtn, searchEl, listEl, scopeBtns, statusBtns });
}

export function renderVocabList() {
  const total = vocab.items.length, topBtn = byId('btn-vocab-panel');
  if (topBtn) {
    const lbl = total > 0 ? `生词本 (${total})` : '生词本';
    setButtonLabel(topBtn, lbl);
    if (topBtn.dataset) topBtn.dataset.badge = total > 0 ? String(total > 99 ? '99+' : total) : '';
    topBtn.title = lbl;
    topBtn.setAttribute?.('aria-label', lbl);
  }
  const ui = ensureUi();
  if (!ui) return;
  const filtered = getFilteredItems();
  if (ui.countEl) ui.countEl.textContent = filtered.length === total ? `${total} 词` : `${filtered.length}/${total} 词`;
  for (const [btns, attr, val] of [[ui.scopeBtns, 'data-vocab-scope', vocab.filter.scope], [ui.statusBtns, 'data-vocab-status', vocab.filter.status]]) {
    for (const b of btns) { const a = b.getAttribute(attr) === val; b.classList?.toggle('active', a); b.setAttribute?.('aria-pressed', String(a)); }
  }
  if (ui.searchEl && ui.searchEl.value !== vocab.filter.query) ui.searchEl.value = vocab.filter.query;
  if (!ui.listEl) return;
  ui.listEl.innerHTML = '';
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'vocab-empty';
    empty.textContent = total === 0 ? '悬停或划词查词后点击「+ 生词本」即可收录生词与上下文例句' : '没有符合当前筛选条件的生词';
    ui.listEl.appendChild(empty);
    return;
  }
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : null;
  for (const item of filtered) (frag || ui.listEl).appendChild(makeCardEl(item));
  if (frag) ui.listEl.appendChild(frag);
}

export async function loadVocab() {
  const seq = ++vocab.loadSeq;
  try {
    const res = await api('/api/vocab');
    if (seq !== vocab.loadSeq) return getVocabItems();
    if (Array.isArray(res?.items)) { vocab.serverStatus = 'online'; rebuildIndex(res.items); }
    else { vocab.serverStatus = 'offline'; rebuildIndex(readLocalItems()); }
  } catch (_) {
    if (seq !== vocab.loadSeq) return getVocabItems();
    vocab.serverStatus = 'offline'; rebuildIndex(readLocalItems());
  }
  renderVocabList(); syncWordTipUi();
  return getVocabItems();
}

export const hasVocabWord = (word) => { const k = normalizeVocabWord(word); return Boolean(k && vocab.byKey.has(k)); };

export function addOrUpdateVocab(entry) {
  const norm = normalizeEntry(typeof entry === 'string' ? { word: entry } : entry);
  if (!norm) return null;
  const ex = vocab.byKey.get(norm.normalizedWord), now = Date.now();
  let saved;
  if (ex) {
    ex.word = norm.word || ex.word;
    if (norm.phonetic) ex.phonetic = norm.phonetic;
    if (norm.meanings.length) ex.meanings = sanitizeMeanings([...norm.meanings, ...ex.meanings]);
    if (norm.context) ex.context = clampCtx(norm.context);
    for (const k of ['sourceFile', 'sourceName', 'sourceDir']) if (norm[k]) ex[k] = norm[k];
    ex.lookupCount = Math.max(1, ex.lookupCount) + 1; ex.updatedAt = now; saved = ex;
  } else {
    norm.createdAt = norm.updatedAt = now;
    vocab.byKey.set(norm.normalizedWord, norm); vocab.items.unshift(norm); saved = norm;
  }
  persistVocab(); renderVocabList(); syncWordTipUi();
  return saved;
}

export function toggleVocabWord(entry) {
  const key = normalizeVocabWord(typeof entry === 'string' ? entry : entry?.word);
  if (!key) return { saved: false, item: null };
  const ex = vocab.byKey.get(key);
  if (ex) {
    vocab.byKey.delete(key);
    const idx = vocab.items.indexOf(ex);
    if (idx >= 0) vocab.items.splice(idx, 1);
    persistVocab(); renderVocabList(); syncWordTipUi();
    toast(`已从生词本移除「${ex.word}」`);
    return { saved: false, item: null };
  }
  const added = addOrUpdateVocab(typeof entry === 'string' ? { word: entry } : entry);
  if (added) toast(`已加入生词本「${added.word}」`);
  return { saved: Boolean(added), item: added };
}

export function touchVocabLookup(word) {
  const item = vocab.byKey.get(normalizeVocabWord(word)) || null;
  if (!item) return null;
  item.lookupCount = Math.max(1, item.lookupCount) + 1; item.updatedAt = Date.now();
  vocab.serverStatus === 'online' ? apiPatch('/api/vocab/touch', { word: item.word }).catch(() => persistVocab()) : persistVocab();
  renderVocabList(); return item;
}

export function toggleVocabMastered(id) {
  const item = vocab.items.find((it) => it.id === id);
  if (!item) return null;
  item.mastered = !item.mastered; item.updatedAt = Date.now();
  persistVocab(); renderVocabList(); return item;
}

export function removeVocabWord(id) {
  const idx = vocab.items.findIndex((it) => it.id === id);
  if (idx < 0) return false;
  vocab.byKey.delete(vocab.items.splice(idx, 1)[0].normalizedWord);
  persistVocab(); renderVocabList(); syncWordTipUi(); return true;
}

export async function promoteVocabToGlossary(id) {
  const item = vocab.items.find((it) => it.id === id);
  if (!item) return null;
  const primary = String(item.meanings?.[0] || '').trim();
  if (!primary) { toast('该生词暂无释义，无法加入术语表', 'warn'); return null; }
  if (typeof actions.appendGlossaryTerm !== 'function') { toast('术语表功能暂不可用', 'warn'); return null; }
  try {
    const res = await actions.appendGlossaryTerm(item.word, primary, { scope: 'global' });
    toast(`已将「${item.word}」加入个人术语表`);
    return res;
  } catch (e) { toast('加入术语表失败：' + (e?.message || '未知错误'), 'err'); return null; }
}

export function setVocabFilter(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  if (p.scope === 'all' || p.scope === 'current') vocab.filter.scope = p.scope;
  if (p.status === 'all' || p.status === 'learning' || p.status === 'mastered') vocab.filter.status = p.status;
  if (typeof p.query === 'string') vocab.filter.query = p.query;
  renderVocabList(); return { ...vocab.filter };
}

export const onVocabDocChanged = () => renderVocabList();
export const getVocabItems = () => vocab.items.map((it) => ({ ...it, meanings: it.meanings.slice() }));
export const getVocabState = () => {
  const masteredCount = vocab.items.filter((it) => it.mastered).length;
  return { count: vocab.items.length, masteredCount, learningCount: vocab.items.length - masteredCount, filter: { ...vocab.filter }, serverStatus: vocab.serverStatus, items: getVocabItems() };
};

export function initVocab() {
  if (vocab.initialized) return;
  vocab.initialized = true;
  const ui = ensureUi();
  if (ui) registerVocabPanel({ title: '生词本', actionsEl: ui.actionsEl, bodyEl: ui.bodyEl });
  loadVocab();
}
