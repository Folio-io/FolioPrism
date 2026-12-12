/* ==========================================================================
   FolioPrism（棱阅）—— 查词核心工具（缓存、例句提取、命中点取词）
   ========================================================================== */

import { runtimeCfg, actions } from '../core/state.js';
import { DOM_NON_PROSE_BASE } from '../renderers/prose.js';

const CONTEXT_BLOCK_SEL = 'p, li, td, th, blockquote, figcaption, h1, h2, h3, h4, .pdf-flow-src-text, .bi-en, .trans-src-text, div';
const CONTEXT_SKIP_CLS = ['tts-block-btn', 'bi-zh', 'trans-block', 'pdf-block-trans-btn'];
const SENT_BOUNDARY_RE = /[.!?。！？;；\n]/;
const segmenterCache = new Map();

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

export function getDictCacheKey(dir, word) {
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

export function readDictCache(key) {
  ensureDictCacheLoaded();
  if (!dictCache.has(key)) return null;
  const val = dictCache.get(key);
  dictCache.delete(key);
  dictCache.set(key, val);
  return val;
}

export function writeDictCache(key, data, queryWord) {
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

export function resolveContext(contextOrGetter) {
  if (typeof contextOrGetter === 'function') {
    try { return String(contextOrGetter() || ''); } catch (_) { return ''; }
  }
  return typeof contextOrGetter === 'string' ? contextOrGetter : '';
}

export function displayWordTitle(text) {
  const s = String(text || '');
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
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

export function contextFromSelection() {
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
