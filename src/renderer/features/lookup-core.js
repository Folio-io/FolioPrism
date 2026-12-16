/* ==========================================================================
   FolioPrism（棱阅）—— 查词核心工具（LRU 缓存、例句提取、O(1) 命中取词）
   ========================================================================== */

import { createLruMap, readJsonStore, writeStore } from '../core/dom.js';
import { runtimeCfg, actions } from '../core/state.js';
import { DOM_NON_PROSE_BASE } from '../renderers/prose.js';

const CONTEXT_BLOCK_SEL = 'p, li, td, th, blockquote, figcaption, h1, h2, h3, h4, .pdf-flow-src-text, .bi-en, .trans-src-text, div';
const CONTEXT_SKIP_CLS = ['tts-block-btn', 'bi-zh', 'trans-block', 'pdf-block-trans-btn'];
const SENT_BOUNDARY_RE = /[.!?。！？;；\n]/;
const DICT_CACHE_KEY = 'folioprism.dictCache.v1';

const segmenterCache = new Map();
const dictCache = createLruMap(500);
let dictCacheLoaded = false;
let dictCacheTimer = null;
let keyMemo = { cfg: null, g: null, dir: '', meta: '', prefix: '' };

function ensureDictCacheLoaded() {
  if (dictCacheLoaded) return;
  dictCacheLoaded = true;
  const arr = readJsonStore(DICT_CACHE_KEY, null);
  if (!Array.isArray(arr)) return;
  for (const pair of arr) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1]) dictCache.set(pair[0], pair[1]);
  }
}

export function getDictCacheKey(dir, word) {
  const cfg = runtimeCfg?.trans;
  if (!cfg) return '';
  const d = dir || '';
  const svc = cfg.service || 'bing';
  const model = svc === 'openai' ? (cfg.openai?.model || '') : '';
  const style = cfg.translationStyle || 'academic';
  const tgt = cfg.targetLang || 'zh-CN';
  const g = cfg.glossary && typeof cfg.glossary === 'object' ? cfg.glossary : null;
  const meta = `${tgt}|${svc}|${model}|${style}`;
  if (keyMemo.cfg !== cfg || keyMemo.g !== g || keyMemo.dir !== d || keyMemo.meta !== meta) {
    const h = typeof window !== 'undefined' ? window.FolioGlossary : null;
    const gPart = !g ? style : (h?.resolveEffectiveGlossary && h?.glossaryFingerprint
      ? h.glossaryFingerprint(style, h.resolveEffectiveGlossary(g, d).entries)
      : `${style}:${String(g.global || '')}\u0000${g.byDir ? JSON.stringify(g.byDir) : ''}`);
    keyMemo = { cfg, g, dir: d, meta, prefix: [tgt, svc, model, gPart, d, ''].join('|') };
  }
  return keyMemo.prefix + String(word || '').trim().toLowerCase();
}

export function readDictCache(key) {
  ensureDictCacheLoaded();
  return dictCache.get(key) ?? null;
}

export function writeDictCache(key, data, queryWord) {
  if (!key || !data || data.source === 'glossary' || data.cacheable === false || !Array.isArray(data.meanings)) return;
  const clean = data.meanings.map((m) => String(m ?? '').trim()).filter(Boolean);
  const qLow = String(queryWord || data.word || '').trim().toLowerCase();
  if (!clean.length || (data.source === 'translate' && clean.length === 1 && qLow && clean[0].toLowerCase() === qLow)) return;
  ensureDictCacheLoaded();
  dictCache.set(key, data);
  if (!dictCacheTimer) {
    dictCacheTimer = setTimeout(() => {
      dictCacheTimer = null;
      writeStore(DICT_CACHE_KEY, Array.from(dictCache.entries()).slice(-200));
    }, 800);
  }
}

export function clearLookupCache() {
  if (dictCacheTimer) { clearTimeout(dictCacheTimer); dictCacheTimer = null; }
  dictCache.clear();
  keyMemo.cfg = null;
  try { localStorage.removeItem(DICT_CACHE_KEY); } catch (_) {}
}

function getWordSegmenter(locale) {
  const key = locale || 'en';
  let seg = segmenterCache.get(key);
  if (!seg) segmenterCache.set(key, (seg = new Intl.Segmenter(key, { granularity: 'word' })));
  return seg;
}

export function resolveContext(ctx) {
  if (typeof ctx === 'function') { try { return String(ctx() || ''); } catch (_) { return ''; } }
  return typeof ctx === 'string' ? ctx : '';
}

export const displayWordTitle = (text) => { const s = String(text || ''); return s.length > 40 ? s.slice(0, 40) + '…' : s; };

function findContextBlock(node) {
  const el = node?.nodeType === 3 ? node.parentElement : (node?.nodeType === 1 ? node : null);
  if (!el || typeof el.closest !== 'function') return el;
  const root = el.closest('#content');
  const hit = el.closest(CONTEXT_BLOCK_SEL);
  return hit && hit !== root && (!root || hit.closest('#content') === root) ? hit : (root ? el : (hit || el));
}

function clampSentenceWindow(sent, ws, we, limit) {
  if (sent.length <= limit) return sent;
  if (limit <= 2) return sent.slice(Math.max(0, ws), Math.max(0, ws) + limit);
  const center = Math.floor((ws + we) / 2), half = Math.floor((limit - 1) / 2);
  const snapL = (s) => { const sp = sent.indexOf(' ', s); return sp >= 0 && sp < ws && sp - s <= 12 ? sp + 1 : s; };
  const snapR = (e) => { const sp = sent.lastIndexOf(' ', e); return sp >= we && e - sp <= 12 ? sp : e; };
  if (center <= half && we <= limit - 1) return sent.slice(0, snapR(limit - 1)).trimEnd() + '…';
  if (sent.length - center <= half && ws >= sent.length - (limit - 1)) return '…' + sent.slice(snapL(sent.length - (limit - 1))).trimStart();
  const avail = Math.max(1, limit - 2);
  const start = Math.max(1, Math.min(sent.length - avail - 1, center - Math.floor(avail / 2)));
  const out = '…' + sent.slice(snapL(start), snapR(Math.min(sent.length, start + avail))).trim() + '…';
  return out.length <= limit ? out : out.slice(0, limit - 1) + '…';
}

export function extractSentenceContext(node, startOffset, endOffset, maxLen = 280) {
  if (!node) return '';
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.floor(Number(maxLen)) : 280;
  const sOff = Math.max(0, Number(startOffset) || 0), eOff = Math.max(sOff, Number(endOffset) || sOff);
  const container = findContextBlock(node);
  let raw = '', mStart = -1, mEnd = -1;
  if (!container) {
    if (node.nodeType !== 3) return '';
    raw = node.nodeValue || '';
    mStart = Math.min(sOff, raw.length);
    mEnd = Math.min(Math.max(mStart, eOff), raw.length);
  } else {
    const walk = (cur) => {
      if (!cur) return;
      if (cur.nodeType === 3) {
        const val = cur.nodeValue || '';
        if (cur === node) { mStart = raw.length + Math.min(sOff, val.length); mEnd = raw.length + Math.min(Math.max(sOff, eOff), val.length); }
        raw += val;
        return;
      }
      if (cur.nodeType !== 1 || (cur !== container && cur.classList && CONTEXT_SKIP_CLS.some((c) => cur.classList.contains(c)))) return;
      if (String(cur.tagName || '').toUpperCase() === 'BR') { raw += '\n'; return; }
      let curStart = -1;
      for (let i = 0, kids = cur.childNodes || []; i < kids.length; i++) {
        if (cur === node && i === sOff) curStart = raw.length;
        walk(kids[i]);
        if (cur === node && i + 1 === eOff && curStart >= 0) { mStart = curStart; mEnd = raw.length; }
      }
      if (cur === node && mStart < 0 && curStart >= 0) { mStart = curStart; mEnd = raw.length; }
    };
    walk(container);
  }
  if (!raw.trim()) return '';
  if (mStart < 0) mStart = mEnd = 0;
  let left = mStart, right = mEnd;
  while (left > 0 && !SENT_BOUNDARY_RE.test(raw[left - 1])) left--;
  while (right < raw.length && !SENT_BOUNDARY_RE.test(raw[right])) right++;
  if (right < raw.length && raw[right] !== '\n') right++;
  const slice = raw.slice(left, right);
  const lStart = Math.max(0, mStart - left), lEnd = Math.max(lStart, Math.min(slice.length, mEnd - left));
  let sent = '', ws = -1, we = -1, prevSp = true;
  for (let i = 0; i < slice.length; i++) {
    if (i === lStart) ws = sent.length;
    if (/\s/.test(slice[i])) { if (!prevSp) { sent += ' '; prevSp = true; } }
    else { sent += slice[i]; prevSp = false; }
    if (i + 1 === lEnd) we = sent.length;
  }
  sent = sent.replace(/ $/, '');
  return sent ? clampSentenceWindow(sent, ws < 0 ? 0 : ws, Math.min(sent.length, Math.max(ws < 0 ? 0 : ws, we)), limit) : '';
}

export function contextFromSelection() {
  try {
    const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
    const r = sel.getRangeAt(0);
    if (!r?.startContainer) return '';
    const endOff = r.endContainer === r.startContainer ? r.endOffset : (r.startContainer.nodeType === 3 ? (r.startContainer.nodeValue || '').length : r.startOffset + 1);
    return extractSentenceContext(r.startContainer, r.startOffset, endOff);
  } catch (_) { return ''; }
}

export function wordAtPoint(x, y, skipTip) {
  if (!document.caretRangeFromPoint) return null;
  const range = document.caretRangeFromPoint(x, y);
  if (!range?.startContainer || range.startContainer.nodeType !== 3) return null;
  const node = range.startContainer, el = node.parentElement;
  if (!el || el.closest('#word-tip') || !el.closest('#content') || el.closest('code') || el.closest(DOM_NON_PROSE_BASE)) return null;
  if (el.closest('.pdf-wrap') && !el.closest('.pdf-flow-src-text, .bi-en')) return null;
  const text = node.nodeValue || '';
  let off = Math.max(0, Math.min(range.startOffset, text.length));
  let start = -1, end = -1, word = '';
  const winStart = Math.max(0, off - 64);
  const winText = text.slice(winStart, Math.min(text.length, off + 64));
  const localOff = off - winStart;
  try {
    const locale = typeof actions.localeForText === 'function' ? actions.localeForText(winText) : 'en';
    const segs = getWordSegmenter(locale).segment(winText);
    const hit = segs.containing(localOff);
    const chosen = hit?.isWordLike ? hit : (localOff > 0 ? segs.containing(localOff - 1) : null);
    if (!chosen?.isWordLike) return null;
    start = winStart + chosen.index;
    end = start + chosen.segment.length;
    word = chosen.segment;
  } catch (_) {}
  if (start < 0) {
    const isWordChar = (ch) => /[\p{L}\p{M}'’-]/u.test(ch);
    if (!isWordChar(text[off]) && off > 0 && isWordChar(text[off - 1])) off -= 1;
    start = end = off;
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;
    word = text.slice(start, end);
  }
  word = word.replace(/^[-'’]+|[-'’]+$/g, '');
  if (!word || !/\p{L}/u.test(word)) return null;
  if (skipTip && (word === skipTip.pendingWord || word === skipTip.shownWord)) return { word, rect: null, sameWord: true };
  const r = document.createRange();
  r.setStart(node, start); r.setEnd(node, end);
  const rect = r.getBoundingClientRect();
  return rect && (rect.width || rect.height) ? { word, rect, getContext: () => extractSentenceContext(node, start, end) } : null;
}
