/* ==========================================================================
   FolioPrism（棱阅）—— 悬停 / 选词翻译浮层（停留 2 秒自动查词 + 语境例句提取）
   ========================================================================== */

import { $, baseName, dirOf } from '../core/dom.js';
import { state, runtimeCfg, actions } from '../core/state.js';
import { api, apiPost } from '../core/api.js';
import { DOM_NON_PROSE_BASE, DOM_UI_CHROME_SELECTOR } from '../renderers/prose.js';

const CONTEXT_BLOCK_SEL = 'p, li, td, th, blockquote, figcaption, h1, h2, h3, h4, .pdf-flow-src-text, .bi-en, .trans-src-text, div';
const CONTEXT_SKIP_CLS = ['tts-block-btn', 'bi-zh', 'trans-block', 'pdf-block-trans-btn'];
const SENT_BOUNDARY_RE = /[.!?。！？;；\n]/;
const HOVER_DELAY_MS = 2000;
const GRACE_DELAY_MS = 300;
const KEEPALIVE_MS = 12000;
const segmenterCache = new Map();
let lastMoveX = NaN;
let lastMoveY = NaN;

export const wordTip = {
  timer: null,
  hideTimer: null,
  graceTimer: null,
  abortCtrl: null,
  current: '',
  pendingWord: '',
  shownWord: '',
  context: '',
  seq: 0,
  data: null,
  locked: false,
  pendingLocked: false,
  pointerInTip: false,
  draggingInTip: false,
  hideRemainingMs: KEEPALIVE_MS,
  hideDeadline: 0,
  graceCandidate: null,
};

const DICT_CACHE_KEY = 'folioprism.dictCache.v1';
const DICT_CACHE_MAX = 500;
const dictCache = new Map();
let dictCacheLoaded = false;
let dictCacheTimer = null;

function ensureDictCacheLoaded() {
  if (dictCacheLoaded) return;
  dictCacheLoaded = true;
  try {
    const arr = JSON.parse(localStorage.getItem(DICT_CACHE_KEY) || '');
    if (!Array.isArray(arr)) return;
    for (const pair of arr) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1]) dictCache.set(pair[0], pair[1]);
    }
  } catch (_) { /* ignore */ }
}

function getDictCacheKey(dir, word) {
  const cfg = runtimeCfg && runtimeCfg.trans;
  if (!cfg) return '';
  const svc = cfg.service || 'bing';
  const model = svc === 'openai' ? ((cfg.openai && cfg.openai.model) || '') : '';
  const style = cfg.translationStyle || 'academic';
  const g = cfg.glossary && typeof cfg.glossary === 'object' ? cfg.glossary : null;
  const h = typeof window !== 'undefined' ? window.FolioGlossary : null;
  const gPart = !g ? style : (h && h.resolveEffectiveGlossary && h.glossaryFingerprint
    ? h.glossaryFingerprint(style, h.resolveEffectiveGlossary(g, dir || '').entries)
    : style + ':' + String(g.global || '') + '\u0000' + (g.byDir ? JSON.stringify(g.byDir) : ''));
  return [cfg.targetLang || 'zh-CN', svc, model, gPart, dir || '', String(word || '').trim().toLowerCase()].join('|');
}

function readDictCache(key) {
  ensureDictCacheLoaded();
  if (!dictCache.has(key)) return null;
  const val = dictCache.get(key);
  dictCache.delete(key);
  dictCache.set(key, val);
  return val;
}

function writeDictCache(key, data, queryWord) {
  if (!key || !data || data.source === 'glossary' || data.cacheable === false || !Array.isArray(data.meanings)) return;
  const clean = data.meanings.map((m) => String(m == null ? '' : m).trim()).filter(Boolean);
  const qLow = String(queryWord || data.word || '').trim().toLowerCase();
  if (!clean.length || (data.source === 'translate' && clean.length === 1 && qLow && clean[0].toLowerCase() === qLow)) return;
  ensureDictCacheLoaded();
  if (dictCache.has(key)) dictCache.delete(key);
  dictCache.set(key, data);
  while (dictCache.size > DICT_CACHE_MAX) dictCache.delete(dictCache.keys().next().value);
  if (!dictCacheTimer) {
    dictCacheTimer = setTimeout(() => {
      dictCacheTimer = null;
      try { localStorage.setItem(DICT_CACHE_KEY, JSON.stringify(Array.from(dictCache.entries()).slice(-200))); } catch (_) { /* ignore */ }
    }, 800);
  }
}

export function clearLookupCache() {
  if (dictCacheTimer) { clearTimeout(dictCacheTimer); dictCacheTimer = null; }
  dictCache.clear();
  try { localStorage.removeItem(DICT_CACHE_KEY); } catch (_) { /* ignore */ }
}

function getWordSegmenter(locale) {
  const key = locale || 'en';
  let seg = segmenterCache.get(key);
  if (!seg) {
    seg = new Intl.Segmenter(key, { granularity: 'word' });
    segmenterCache.set(key, seg);
  }
  return seg;
}
function abortActiveLookup() {
  if (wordTip.abortCtrl) {
    try { wordTip.abortCtrl.abort(); } catch (_) { /* ignore */ }
    wordTip.abortCtrl = null;
  }
}
function resetLastMove() {
  lastMoveX = NaN;
  lastMoveY = NaN;
}
function resolveContext(contextOrGetter) {
  if (typeof contextOrGetter === 'function') {
    try { return String(contextOrGetter() || ''); } catch (_) { return ''; }
  }
  return typeof contextOrGetter === 'string' ? contextOrGetter : '';
}
function displayWordTitle(text) {
  const s = String(text || '');
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}
function positionWordTip(tip, rect) {
  if (!tip || !rect || typeof requestAnimationFrame !== 'function') return;
  requestAnimationFrame(() => {
    if (tip.hidden) return;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - w / 2, window.innerWidth - w - 8));
    let top = rect.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 8);
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  });
}

function byId(id) {
  if (typeof document === 'undefined') return null;
  if (typeof document.getElementById === 'function') return document.getElementById(id);
  const el = $('#' + id);
  return el && el.id === id ? el : null;
}
function getTipEl() {
  return byId('word-tip') || $('#word-tip');
}
function asElement(node) {
  if (!node) return null;
  return node.nodeType === 1 ? node : (node.parentElement || null);
}
function clearPendingHover() {
  clearTimeout(wordTip.timer);
  wordTip.timer = null;
  wordTip.pendingWord = '';
  wordTip.pendingLocked = false;
  wordTip.current = wordTip.shownWord || '';
}
function clearGraceTimer() {
  clearTimeout(wordTip.graceTimer);
  wordTip.graceTimer = null;
  wordTip.graceCandidate = null;
}
function clearHideTimer() {
  clearTimeout(wordTip.hideTimer);
  wordTip.hideTimer = null;
  wordTip.hideDeadline = 0;
}
function pauseHideTimer() {
  if (wordTip.hideTimer) {
    if (wordTip.hideDeadline > 0) {
      wordTip.hideRemainingMs = Math.max(0, wordTip.hideDeadline - Date.now());
    }
    clearTimeout(wordTip.hideTimer);
    wordTip.hideTimer = null;
  }
  wordTip.hideDeadline = 0;
}
function resumeHideTimer() {
  clearHideTimer();
  const tip = getTipEl();
  if (!tip || tip.hidden || wordTip.locked || wordTip.pointerInTip || wordTip.draggingInTip) return;
  if (wordTip.hideRemainingMs <= 0) {
    hideWordTip();
    return;
  }
  const wait = wordTip.hideRemainingMs;
  wordTip.hideDeadline = Date.now() + wait;
  wordTip.hideTimer = setTimeout(() => {
    wordTip.hideTimer = null;
    wordTip.hideDeadline = 0;
    hideWordTip();
  }, wait);
}
export function resetWordTipKeepalive() {
  wordTip.hideRemainingMs = KEEPALIVE_MS;
  clearHideTimer();
  const tip = getTipEl();
  if (tip && !tip.hidden && !wordTip.locked && !wordTip.pointerInTip && !wordTip.draggingInTip) {
    resumeHideTimer();
  }
}
export function isWordTipDragging() {
  return Boolean(wordTip.draggingInTip);
}

function findContextBlock(node) {
  const el = node && node.nodeType === 3 ? node.parentElement : (node && node.nodeType === 1 ? node : null);
  if (!el || typeof el.closest !== 'function') return el;
  const contentRoot = el.closest('#content');
  const hit = el.closest(CONTEXT_BLOCK_SEL);
  if (hit && hit !== contentRoot && (!contentRoot || hit.closest('#content') === contentRoot)) return hit;
  return contentRoot ? el : (hit || el);
}

function clampSentenceWindow(sent, wordStart, wordEnd, limit) {
  if (sent.length <= limit) return sent;
  if (limit <= 2) return sent.slice(Math.max(0, wordStart), Math.max(0, wordStart) + limit);
  const center = Math.floor((wordStart + wordEnd) / 2);
  const half = Math.floor((limit - 1) / 2);
  const snapL = (s) => { const sp = sent.indexOf(' ', s); return sp >= 0 && sp < wordStart && sp - s <= 12 ? sp + 1 : s; };
  const snapR = (e) => { const sp = sent.lastIndexOf(' ', e); return sp >= wordEnd && e - sp <= 12 ? sp : e; };
  if (center <= half && wordEnd <= limit - 1) return sent.slice(0, snapR(limit - 1)).trimEnd() + '…';
  if (sent.length - center <= half && wordStart >= sent.length - (limit - 1)) {
    return '…' + sent.slice(snapL(sent.length - (limit - 1))).trimStart();
  }
  const avail = Math.max(1, limit - 2);
  const start = Math.max(1, Math.min(sent.length - avail - 1, center - Math.floor(avail / 2)));
  const out = '…' + sent.slice(snapL(start), snapR(Math.min(sent.length, start + avail))).trim() + '…';
  return out.length <= limit ? out : out.slice(0, limit - 1) + '…';
}

/** 从 DOM 节点与字符偏移提取所属完整例句（跳过译文/按钮，超长居中截断 <= maxLen） */
export function extractSentenceContext(node, startOffset, endOffset, maxLen = 280) {
  if (!node) return '';
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.floor(Number(maxLen)) : 280;
  const sOff = Math.max(0, Number(startOffset) || 0);
  const eOff = Math.max(sOff, Number(endOffset) || sOff);
  const container = findContextBlock(node);
  let raw = '', matchStart = -1, matchEnd = -1;

  if (!container) {
    if (node.nodeType !== 3) return '';
    raw = node.nodeValue || '';
    matchStart = Math.min(sOff, raw.length);
    matchEnd = Math.min(Math.max(matchStart, eOff), raw.length);
  } else {
    const walk = (cur) => {
      if (!cur) return;
      if (cur.nodeType === 3) {
        const val = cur.nodeValue || '';
        if (cur === node) {
          const cs = Math.min(sOff, val.length);
          matchStart = raw.length + cs;
          matchEnd = raw.length + Math.min(Math.max(cs, eOff), val.length);
        }
        raw += val;
        return;
      }
      if (cur.nodeType !== 1) return;
      if (cur !== container && cur.classList && CONTEXT_SKIP_CLS.some((c) => cur.classList.contains(c))) return;
      if (String(cur.tagName || '').toUpperCase() === 'BR') { raw += '\n'; return; }
      const kids = cur.childNodes || [];
      let curStart = -1;
      for (let i = 0; i < kids.length; i++) {
        if (cur === node && i === sOff) curStart = raw.length;
        walk(kids[i]);
        if (cur === node && i + 1 === eOff && curStart >= 0) { matchStart = curStart; matchEnd = raw.length; }
      }
      if (cur === node && matchStart < 0 && curStart >= 0) { matchStart = curStart; matchEnd = raw.length; }
    };
    walk(container);
  }
  if (!raw.trim()) return '';
  if (matchStart < 0) { matchStart = 0; matchEnd = 0; }

  let left = matchStart, right = matchEnd;
  while (left > 0 && !SENT_BOUNDARY_RE.test(raw[left - 1])) left--;
  while (right < raw.length && !SENT_BOUNDARY_RE.test(raw[right])) right++;
  if (right < raw.length && raw[right] !== '\n') right++;

  const slice = raw.slice(left, right);
  const localStart = Math.max(0, matchStart - left);
  const localEnd = Math.max(localStart, Math.min(slice.length, matchEnd - left));
  let sent = '', wordStart = -1, wordEnd = -1, prevSpace = true;
  for (let i = 0; i < slice.length; i++) {
    if (i === localStart) wordStart = sent.length;
    if (/\s/.test(slice[i])) { if (!prevSpace) { sent += ' '; prevSpace = true; } }
    else { sent += slice[i]; prevSpace = false; }
    if (i + 1 === localEnd) wordEnd = sent.length;
  }
  sent = sent.replace(/ $/, '');
  if (!sent) return '';
  wordStart = wordStart < 0 ? 0 : wordStart;
  wordEnd = Math.min(sent.length, Math.max(wordStart, wordEnd));
  return clampSentenceWindow(sent, wordStart, wordEnd, limit);
}

function contextFromSelection() {
  try {
    const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
    const r = sel.getRangeAt(0);
    if (!r || !r.startContainer) return '';
    const endOff = r.endContainer === r.startContainer
      ? r.endOffset
      : (r.startContainer.nodeType === 3 ? (r.startContainer.nodeValue || '').length : r.startOffset + 1);
    return extractSentenceContext(r.startContainer, r.startOffset, endOff);
  } catch (_) { return ''; }
}

export function hideWordTip() {
  abortActiveLookup();
  resetLastMove();
  clearTimeout(wordTip.timer);
  wordTip.timer = null;
  clearHideTimer();
  clearGraceTimer();
  wordTip.pendingWord = '';
  wordTip.shownWord = '';
  wordTip.current = '';
  wordTip.context = '';
  wordTip.locked = false;
  wordTip.pendingLocked = false;
  wordTip.pointerInTip = false;
  wordTip.draggingInTip = false;
  wordTip.hideRemainingMs = KEEPALIVE_MS;
  wordTip.seq++;
  const tip = getTipEl();
  if (tip) tip.hidden = true;
}

export function syncWordTipVocabButton() {
  const btn = byId('wt-save-vocab');
  if (!btn) return;
  const word = wordTip.data && wordTip.data.word ? wordTip.data.word : '';
  const saved = Boolean(word && typeof actions.hasVocabWord === 'function' && actions.hasVocabWord(word));
  btn.textContent = saved ? '★ 已收录' : '+ 生词本';
  if (btn.classList && typeof btn.classList.toggle === 'function') btn.classList.toggle('saved', saved);
  if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', saved ? 'true' : 'false');
}

/** 取鼠标位置下面的英文/多语单词；不处理代码、译文和 PDF 区域 */
export function wordAtPoint(x, y) {
  if (!document.caretRangeFromPoint) return null;
  const range = document.caretRangeFromPoint(x, y);
  if (!range || !range.startContainer || range.startContainer.nodeType !== 3) return null;
  const node = range.startContainer;
  const el = node.parentElement;
  if (!el || el.closest('#word-tip') || !el.closest('#content') || el.closest('code') || el.closest(DOM_NON_PROSE_BASE)) return null;
  if (el.closest('.pdf-wrap') && !el.closest('.pdf-flow-src-text, .bi-en')) return null;

  const text = node.nodeValue || '';
  let off = Math.max(0, Math.min(range.startOffset, text.length));
  let start = -1, end = -1, word = '';
  try {
    const locale = typeof actions.localeForText === 'function' ? actions.localeForText(text) : 'en';
    const seg = getWordSegmenter(locale);
    let hitPart = null;
    let prevPart = null;
    for (const part of seg.segment(text)) {
      if (part.index <= off && off < part.index + part.segment.length) {
        hitPart = part;
        break;
      }
      prevPart = part;
    }
    let chosen = hitPart && hitPart.isWordLike ? hitPart : null;
    if (!chosen && off > 0) {
      const backOff = off - 1;
      if (prevPart && prevPart.index <= backOff && backOff < prevPart.index + prevPart.segment.length && prevPart.isWordLike) {
        chosen = prevPart;
      }
    }
    if (!chosen) return null;
    start = chosen.index;
    end = chosen.index + chosen.segment.length;
    word = chosen.segment;
  } catch (_) { /* 无 Intl.Segmenter 时走正则兜底 */ }

  if (start < 0) {
    const isWordChar = (ch) => /[\p{L}\p{M}'’-]/u.test(ch);
    if (!isWordChar(text[off]) && off > 0 && isWordChar(text[off - 1])) off -= 1;
    start = off; end = off;
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;
    word = text.slice(start, end);
  }
  word = word.replace(/^[-'’]+|[-'’]+$/g, '');
  if (!word || !/\p{L}/u.test(word)) return null;

  const r = document.createRange();
  r.setStart(node, start); r.setEnd(node, end);
  const rect = r.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) return null;
  return { word, rect, getContext: () => extractSentenceContext(node, start, end) };
}

function showWordTipLoading(word, rect, opts) {
  const tip = getTipEl();
  if (!tip) return;
  clearGraceTimer();
  clearTimeout(wordTip.timer);
  wordTip.timer = null;
  clearHideTimer();
  const locked = Boolean(opts && opts.locked);
  wordTip.locked = locked;
  wordTip.pendingLocked = locked;
  wordTip.data = null;
  wordTip.shownWord = word || '';
  wordTip.current = wordTip.shownWord;
  wordTip.pendingWord = '';
  const wordEl = $('#wt-word');
  if (wordEl) wordEl.textContent = displayWordTitle(word);
  const phoneticEl = $('#wt-phonetic');
  if (phoneticEl) phoneticEl.textContent = '';
  const defs = $('#wt-defs');
  if (defs) {
    defs.innerHTML = '';
    const d = document.createElement('div');
    d.className = 'wt-loading';
    d.textContent = '正在查询…';
    defs.appendChild(d);
  }
  const foot = $('#wt-foot');
  if (foot) foot.textContent = '正在查询…';
  syncWordTipVocabButton();
  tip.hidden = false;
  positionWordTip(tip, rect);
}

function showWordTipError(word, rect, message, onRetry, opts) {
  const tip = getTipEl();
  if (!tip) return;
  clearGraceTimer();
  clearTimeout(wordTip.timer);
  wordTip.timer = null;
  const locked = Boolean(opts && opts.locked);
  wordTip.locked = locked;
  wordTip.pendingLocked = false;
  wordTip.data = null;
  wordTip.shownWord = word || '';
  wordTip.current = wordTip.shownWord;
  wordTip.pendingWord = '';
  const wordEl = $('#wt-word');
  if (wordEl) wordEl.textContent = displayWordTitle(word);
  const phoneticEl = $('#wt-phonetic');
  if (phoneticEl) phoneticEl.textContent = '';
  const defs = $('#wt-defs');
  if (defs) {
    defs.innerHTML = '';
    const errEl = document.createElement('div');
    errEl.className = 'wt-def wt-error';
    errEl.textContent = message || '查询失败，请稍后重试';
    defs.appendChild(errEl);
    if (typeof onRetry === 'function') {
      const row = document.createElement('div');
      row.className = 'wt-error-actions';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-mini wt-retry-btn';
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', (ev) => {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
        onRetry();
      });
      row.appendChild(retryBtn);
      defs.appendChild(row);
    }
  }
  const foot = $('#wt-foot');
  if (foot) foot.textContent = '查询失败 · 可点击重试或按 Esc 关闭';
  syncWordTipVocabButton();
  tip.hidden = false;
  positionWordTip(tip, rect);
  wordTip.hideRemainingMs = KEEPALIVE_MS;
  clearHideTimer();
  if (!wordTip.locked && !wordTip.pointerInTip && !wordTip.draggingInTip) {
    resumeHideTimer();
  }
}

function showWordTip(data, rect, opts) {
  const tip = getTipEl();
  clearGraceTimer();
  clearTimeout(wordTip.timer);
  wordTip.timer = null;
  wordTip.locked = Boolean(opts && opts.locked);
  wordTip.pendingLocked = false;
  wordTip.data = data;
  wordTip.shownWord = (opts && opts.queryWord) || (data && data.word) || wordTip.current || '';
  wordTip.current = wordTip.shownWord;
  wordTip.pendingWord = '';
  $('#wt-word').textContent = (data && data.word) || '';
  $('#wt-phonetic').textContent = data && data.phonetic ? '/' + data.phonetic + '/' : '';
  const defs = $('#wt-defs');
  defs.innerHTML = '';
  const meanings = (data && Array.isArray(data.meanings) ? data.meanings : []).filter(Boolean);
  for (const m of meanings.length ? meanings : ['没有查到释义']) {
    const d = document.createElement('div');
    d.className = meanings.length ? 'wt-def' : 'wt-loading';
    d.textContent = m;
    defs.appendChild(d);
  }
  const srcLabel = data.source === 'glossary' ? '个人术语表' : data.source === 'youdao' ? '有道词典' : '机器翻译';
  const truncHint = opts && opts.truncated ? ' · 已截断前 500 字' : '';
  $('#wt-foot').textContent = srcLabel + truncHint + ' · 悬停 / 选中 2 秒自动查词';
  if (typeof actions.touchVocabLookup === 'function' && typeof actions.hasVocabWord === 'function' && actions.hasVocabWord(data.word)) {
    actions.touchVocabLookup(data.word);
  }
  syncWordTipVocabButton();
  tip.hidden = false;
  if (typeof actions.notifyOnboardingStep === 'function') actions.notifyOnboardingStep('lookup');
  positionWordTip(tip, rect);
  wordTip.hideRemainingMs = KEEPALIVE_MS;
  clearHideTimer();
  if (!wordTip.locked && !wordTip.pointerInTip && !wordTip.draggingInTip) {
    resumeHideTimer();
  }
}

async function lookupWord(text, rect, seq, contextOrGetter, opts) {
  const o = opts || {};
  const locked = Boolean(o.locked);
  const resolvedContext = resolveContext(contextOrGetter);
  abortActiveLookup();
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  wordTip.abortCtrl = ctrl;
  const signal = ctrl ? ctrl.signal : undefined;
  wordTip.context = resolvedContext;
  const dir = state.isWebLocalFile ? '' : dirOf(state.currentFile || '');
  const dKey = text.length <= 80 ? getDictCacheKey(dir, text) : '';
  const cached = dKey ? readDictCache(dKey) : null;
  if (cached) {
    if (ctrl && wordTip.abortCtrl === ctrl) wordTip.abortCtrl = null;
    showWordTip(cached, rect, { locked, queryWord: text, truncated: false });
    return;
  }
  showWordTipLoading(text, rect, { locked });
  try {
    let data;
    let truncated = false;
    if (text.length > 80) {
      truncated = text.length > 500;
      const res = await apiPost(
        '/api/translate',
        { texts: [text.slice(0, 500)], dir },
        signal ? { signal } : undefined
      );
      const translated = (res && Array.isArray(res.translations) && res.translations[0]) || '';
      data = {
        word: displayWordTitle(text),
        phonetic: '',
        meanings: translated ? [translated] : [],
        source: 'translate',
      };
    } else {
      data = await api('/api/dict', dir ? { word: text, dir } : { word: text }, signal ? { signal } : undefined);
    }
    if (seq !== wordTip.seq) return;
    if (text.length <= 80 && dKey && dKey === getDictCacheKey(dir, text)) writeDictCache(dKey, data, text);
    wordTip.context = resolvedContext;
    showWordTip(data, rect, { locked, queryWord: text, truncated });
  } catch (e) {
    if ((e && e.name === 'AbortError') || seq !== wordTip.seq) return;
    const message = (e && e.message) ? e.message : '查询失败，请稍后重试';
    showWordTipError(text, rect, message, () => lookupWord(text, rect, ++wordTip.seq, resolvedContext, { locked }), { locked });
  } finally {
    if (ctrl && wordTip.abortCtrl === ctrl) wordTip.abortCtrl = null;
  }
}

export function lookupTextAtRect(text, rect, context) {
  const q = String(text || '').replace(/\s+/g, ' ').trim();
  if (!q) return;
  clearTimeout(wordTip.timer);
  wordTip.timer = null;
  clearHideTimer();
  clearGraceTimer();
  wordTip.locked = true;
  wordTip.pendingLocked = true;
  wordTip.pendingWord = q;
  wordTip.current = q;
  const ctx = typeof context === 'string' ? context : contextFromSelection();
  wordTip.context = ctx;
  const seq = ++wordTip.seq;
  const r = rect && typeof rect.left === 'number'
    ? rect
    : { left: window.innerWidth / 2 - 40, right: window.innerWidth / 2 + 40, top: 80, bottom: 100, width: 80, height: 20 };
  lookupWord(q, r, seq, ctx, { locked: true });
}

function scheduleWord(text, rect, contextOrGetter, opts) {
  const locked = Boolean(opts && opts.locked);
  if (!text || state.selectionBarOpen) return;
  if (!locked && wordTip.pendingWord === text && wordTip.timer && !wordTip.pendingLocked) return;
  if (locked && wordTip.pendingLocked && wordTip.pendingWord === text && wordTip.timer) return;
  abortActiveLookup();
  clearTimeout(wordTip.timer);
  wordTip.timer = null;
  wordTip.pendingLocked = locked;
  wordTip.pendingWord = text;
  wordTip.current = text;
  wordTip.context = typeof contextOrGetter === 'string' ? contextOrGetter : '';
  const seq = ++wordTip.seq;
  wordTip.timer = setTimeout(() => {
    wordTip.timer = null;
    if (state.selectionBarOpen) {
      wordTip.pendingLocked = false;
      wordTip.pendingWord = '';
      wordTip.current = wordTip.shownWord || '';
      return;
    }
    lookupWord(text, rect, seq, contextOrGetter, { locked });
  }, HOVER_DELAY_MS);
}

function isValidContentSelectionNode(node, contentEl) {
  const el = asElement(node);
  if (!el || !contentEl || typeof el.closest !== 'function') return false;
  if (el !== contentEl && el.closest('#content') !== contentEl) return false;
  if (el.closest('#word-tip') || el.closest(DOM_UI_CHROME_SELECTOR)) return false;
  return true;
}

function finishTipDrag() {
  if (!wordTip.draggingInTip) return;
  wordTip.draggingInTip = false;
  const tip = getTipEl();
  if (tip && !tip.hidden && !wordTip.locked && !wordTip.pointerInTip) {
    resumeHideTimer();
  }
}

function onGraceExpire() {
  wordTip.graceTimer = null;
  const cand = wordTip.graceCandidate;
  wordTip.graceCandidate = null;
  const tip = getTipEl();
  if (!tip || tip.hidden || wordTip.locked || wordTip.pointerInTip || wordTip.draggingInTip) return;
  hideWordTip();
  if (cand && cand.word && !state.selectionBarOpen) {
    scheduleWord(cand.word, cand.rect, cand.getContext || cand.context, { locked: false });
  }
}

export function initWordTip() {
  const content = $('#content');
  const tip = getTipEl();

  content.addEventListener('mousemove', (e) => {
    if (state.selectionBarOpen) {
      resetLastMove();
      if (!wordTip.pendingLocked) clearPendingHover();
      return;
    }
    if (wordTip.draggingInTip) {
      if (e && typeof e.buttons === 'number' && e.buttons === 0) finishTipDrag();
      return;
    }
    if (wordTip.locked || wordTip.pendingLocked || wordTip.pointerInTip) return;
    const hasCoords = Boolean(e && typeof e.clientX === 'number' && typeof e.clientY === 'number');
    if (hasCoords && e.clientX === lastMoveX && e.clientY === lastMoveY) return;
    const hit = wordAtPoint(e.clientX, e.clientY);
    if (hit && hasCoords) {
      lastMoveX = e.clientX;
      lastMoveY = e.clientY;
    } else {
      resetLastMove();
    }
    const tipVisible = Boolean(tip && !tip.hidden);
    if (tipVisible) {
      if (!hit) {
        clearPendingHover();
        if (wordTip.graceTimer) wordTip.graceCandidate = null;
        return;
      }
      if (hit.word === wordTip.shownWord) {
        clearGraceTimer();
        return;
      }
      clearPendingHover();
      wordTip.graceCandidate = hit;
      if (!wordTip.graceTimer) {
        wordTip.graceTimer = setTimeout(onGraceExpire, GRACE_DELAY_MS);
      }
      return;
    }
    if (!hit) { clearPendingHover(); return; }
    if (hit.word !== wordTip.pendingWord) {
      scheduleWord(hit.word, hit.rect, hit.getContext || hit.context, { locked: false });
    }
  });
  content.addEventListener('mouseleave', () => {
    resetLastMove();
    if (!wordTip.pendingLocked) clearPendingHover();
    wordTip.graceCandidate = null;
  });
  content.addEventListener('mouseup', (e) => {
    if (state.selectionBarOpen || wordTip.draggingInTip) return;
    const targetEl = asElement(e && e.target);
    if (targetEl && typeof targetEl.closest === 'function' && targetEl.closest('#word-tip')) return;
    const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (!sel || sel.isCollapsed) return;
    if (typeof sel.rangeCount === 'number' && sel.rangeCount === 0) return;
    let range = null;
    try { range = typeof sel.getRangeAt === 'function' ? sel.getRangeAt(0) : null; } catch (_) { range = null; }
    if (range && (range.startContainer || range.endContainer)) {
      if (!range.startContainer || !range.endContainer) return;
      if (!isValidContentSelectionNode(range.startContainer, content)) return;
      if (!isValidContentSelectionNode(range.endContainer, content)) return;
    }
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) return;
    let rect = null;
    try { rect = range && typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null; } catch (_) { rect = null; }
    if (!rect || (!rect.width && !rect.height)) return;
    scheduleWord(text, rect, contextFromSelection(), { locked: true });
  });
  content.addEventListener('scroll', (e) => {
    const targetEl = asElement(e && e.target);
    if (targetEl && typeof targetEl.closest === 'function' && targetEl.closest('#word-tip')) return;
    hideWordTip();
  }, { capture: true, passive: true });

  if (tip && typeof tip.addEventListener === 'function') {
    tip.addEventListener('mouseenter', () => {
      resetLastMove();
      wordTip.pointerInTip = true;
      clearGraceTimer();
      if (!wordTip.pendingLocked) clearPendingHover();
      pauseHideTimer();
    });
    tip.addEventListener('mouseleave', () => {
      resetLastMove();
      wordTip.pointerInTip = false;
      resumeHideTimer();
    });
    tip.addEventListener('mousedown', (e) => {
      if (e && typeof e.button === 'number' && e.button !== 0) return;
      wordTip.draggingInTip = true;
      clearGraceTimer();
      if (!wordTip.pendingLocked) clearPendingHover();
      pauseHideTimer();
    });
  }

  document.addEventListener('mouseup', finishTipDrag);
  document.addEventListener('mousedown', (e) => {
    const targetEl = asElement(e && e.target);
    if (!targetEl || !targetEl.closest || !targetEl.closest('#word-tip')) hideWordTip();
  });
  document.addEventListener('keydown', (e) => {
    if (e && e.key === 'Escape') hideWordTip();
  });
  window.addEventListener('blur', finishTipDrag);
  window.addEventListener('scroll', hideWordTip, { passive: true });

  const closeBtn = byId('wt-close') || $('#wt-close');
  if (closeBtn && typeof closeBtn.addEventListener === 'function') {
    closeBtn.addEventListener('click', hideWordTip);
  }
  const speakBtn = byId('wt-speak');
  if (speakBtn && typeof speakBtn.addEventListener === 'function') {
    speakBtn.addEventListener('click', resetWordTipKeepalive);
  }
  const saveBtn = byId('wt-save-vocab');
  if (saveBtn && typeof saveBtn.addEventListener === 'function') {
    saveBtn.addEventListener('click', () => {
      if (!wordTip.data || !wordTip.data.word || typeof actions.toggleVocabWord !== 'function') return;
      actions.toggleVocabWord({
        word: wordTip.data.word,
        phonetic: wordTip.data.phonetic || '',
        meanings: Array.isArray(wordTip.data.meanings) ? wordTip.data.meanings : [],
        context: wordTip.context || '',
        sourceFile: state.isWebLocalFile ? '' : (state.currentFile || ''),
        sourceName: baseName(state.currentFile || ''),
        sourceDir: state.isWebLocalFile ? '' : dirOf(state.currentFile || ''),
      });
      syncWordTipVocabButton();
      resetWordTipKeepalive();
    });
  }
}
