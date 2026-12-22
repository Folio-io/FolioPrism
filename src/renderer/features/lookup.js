/* ==========================================================================
   FolioPrism（棱阅）—— 悬停 / 选词查词浮层、LRU 缓存、例句提取与 O(1) 取词
   ========================================================================== */

import { $, byId, onEl, onId, toggleCls, stopEv, el, baseName, dirOf, createLruMap, readJsonStore, writeStore } from '../core/dom.js';
import { state, runtimeCfg, actions } from '../core/state.js';
import { api, apiPost } from '../core/api.js';
import { DOM_NON_PROSE_BASE, DOM_UI_CHROME_SELECTOR } from '../renderers/prose.js';

const HOVER_DELAY_MS = 2000, PREFETCH_DELAY_MS = 600, GRACE_DELAY_MS = 300, KEEPALIVE_MS = 12000;
const CONTEXT_BLOCK_SEL = 'p, li, td, th, blockquote, figcaption, h1, h2, h3, h4, .pdf-flow-src-text, .pdf-text-block, .pdf-bi-box, .bi-en, .trans-src-text, div';
const CONTEXT_SKIP_CLS = ['tts-block-btn', 'bi-zh', 'trans-block', 'pdf-block-trans-btn', 'pdf-bi-tools', 'pdf-eq-num', 'pdf-page-badge'];
const SENT_BOUNDARY_RE = /[.!?。！？;；\n]/, DICT_CACHE_KEY = 'folioprism.dictCache.v1';

const segmenterCache = new Map(), dictCache = createLruMap(500);
let dictCacheLoaded = false, dictCacheTimer = null, lastMoveX = NaN, lastMoveY = NaN;
let keyMemo = { cfg: null, g: null, dir: '', meta: '', prefix: '' };

export const wordTip = {
  timer: null, hideTimer: null, graceTimer: null, prefetchTimer: null,
  abortCtrl: null, prefetchCtrl: null, prefetchPromise: null, prefetchSeq: 0, prefetchKey: '',
  current: '', pendingWord: '', shownWord: '', context: '', contextGetter: null,
  seq: 0, data: null, locked: false, pendingLocked: false, pointerInTip: false, draggingInTip: false,
  hideRemainingMs: KEEPALIVE_MS, hideDeadline: 0, graceCandidate: null,
};

const getTipEl = () => byId('word-tip') || $('#word-tip');
const asElement = (n) => (!n ? null : n.nodeType === 1 ? n : (n.parentElement || null));
const currentLookupDir = () => (state.isWebLocalFile ? '' : dirOf(state.currentFile || ''));
const resetLastMove = () => { lastMoveX = lastMoveY = NaN; };
const displayWordTitle = (t) => { const s = String(t || ''); return s.length > 40 ? s.slice(0, 40) + '…' : s; };

function ensureDictCacheLoaded() {
  if (dictCacheLoaded) return;
  dictCacheLoaded = true;
  const arr = readJsonStore(DICT_CACHE_KEY, null);
  if (Array.isArray(arr)) for (const p of arr) if (Array.isArray(p) && typeof p[0] === 'string' && p[1]) dictCache.set(p[0], p[1]);
}

function getDictCacheKey(dir, word) {
  const cfg = runtimeCfg?.trans;
  if (!cfg) return '';
  const d = dir || '', svc = cfg.service || 'bing', model = svc === 'openai' ? (cfg.openai?.model || '') : '';
  const style = cfg.translationStyle || 'academic', tgt = cfg.targetLang || 'zh-CN';
  const g = cfg.glossary && typeof cfg.glossary === 'object' ? cfg.glossary : null, meta = `${tgt}|${svc}|${model}|${style}`;
  if (keyMemo.cfg !== cfg || keyMemo.g !== g || keyMemo.dir !== d || keyMemo.meta !== meta) {
    const h = typeof window !== 'undefined' ? window.FolioGlossary : null;
    const gPart = !g ? style : (h?.resolveEffectiveGlossary && h?.glossaryFingerprint
      ? h.glossaryFingerprint(style, h.resolveEffectiveGlossary(g, d).entries)
      : `${style}:${String(g.global || '')}\u0000${g.byDir ? JSON.stringify(g.byDir) : ''}`);
    keyMemo = { cfg, g, dir: d, meta, prefix: [tgt, svc, model, gPart, d, ''].join('|') };
  }
  return keyMemo.prefix + String(word || '').trim().toLowerCase();
}

const readDictCache = (k) => { ensureDictCacheLoaded(); return dictCache.get(k) ?? null; };
function writeDictCache(key, data, queryWord) {
  if (!key || !data || data.source === 'glossary' || data.cacheable === false || !Array.isArray(data.meanings)) return;
  const clean = data.meanings.map((m) => String(m ?? '').trim()).filter(Boolean), qLow = String(queryWord || data.word || '').trim().toLowerCase();
  if (!clean.length || (data.source === 'translate' && clean.length === 1 && qLow && clean[0].toLowerCase() === qLow)) return;
  ensureDictCacheLoaded(); dictCache.set(key, data);
  if (!dictCacheTimer) dictCacheTimer = setTimeout(() => { dictCacheTimer = null; writeStore(DICT_CACHE_KEY, Array.from(dictCache.entries()).slice(-200)); }, 800);
}

export function clearLookupCache() {
  clearTimeout(dictCacheTimer); dictCacheTimer = null; dictCache.clear(); keyMemo.cfg = null;
  try { localStorage.removeItem(DICT_CACHE_KEY); } catch (_) {}
}

function clampSentenceWindow(sent, ws, we, limit) {
  if (sent.length <= limit) return sent;
  if (limit <= 2) return sent.slice(Math.max(0, ws), Math.max(0, ws) + limit);
  const center = Math.floor((ws + we) / 2), half = Math.floor((limit - 1) / 2);
  const snapL = (s) => { const sp = sent.indexOf(' ', s); return sp >= 0 && sp < ws && sp - s <= 12 ? sp + 1 : s; };
  const snapR = (e) => { const sp = sent.lastIndexOf(' ', e); return sp >= we && e - sp <= 12 ? sp : e; };
  if (center <= half && we <= limit - 1) return sent.slice(0, snapR(limit - 1)).trimEnd() + '…';
  if (sent.length - center <= half && ws >= sent.length - (limit - 1)) return '…' + sent.slice(snapL(sent.length - (limit - 1))).trimStart();
  const avail = Math.max(1, limit - 2), start = Math.max(1, Math.min(sent.length - avail - 1, center - Math.floor(avail / 2)));
  const out = '…' + sent.slice(snapL(start), snapR(Math.min(sent.length, start + avail))).trim() + '…';
  return out.length <= limit ? out : out.slice(0, limit - 1) + '…';
}

export function extractSentenceContext(node, startOffset, endOffset, maxLen = 280) {
  if (!node) return '';
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.floor(Number(maxLen)) : 280;
  const sOff = Math.max(0, Number(startOffset) || 0), eOff = Math.max(sOff, Number(endOffset) || sOff);
  const baseEl = asElement(node), root = baseEl?.closest?.('#content'), hit = baseEl?.closest?.(CONTEXT_BLOCK_SEL);
  const container = !baseEl || typeof baseEl.closest !== 'function' ? baseEl : (hit && hit !== root && (!root || hit.closest('#content') === root) ? hit : (root ? baseEl : (hit || baseEl)));
  let raw = '', mStart = -1, mEnd = -1;
  if (!container) {
    if (node.nodeType !== 3) return '';
    raw = node.nodeValue || ''; mStart = Math.min(sOff, raw.length); mEnd = Math.min(Math.max(mStart, eOff), raw.length);
  } else {
    const walk = (cur) => {
      if (!cur) return;
      if (cur.nodeType === 3) {
        const val = cur.nodeValue || '';
        if (cur === node) { mStart = raw.length + Math.min(sOff, val.length); mEnd = raw.length + Math.min(Math.max(sOff, eOff), val.length); }
        raw += val; return;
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
  const slice = raw.slice(left, right), lStart = Math.max(0, mStart - left), lEnd = Math.max(lStart, Math.min(slice.length, mEnd - left));
  let sent = '', ws = -1, we = -1, prevSp = true;
  for (let i = 0; i < slice.length; i++) {
    if (i === lStart) ws = sent.length;
    if (/\s/.test(slice[i])) { if (!prevSp) { sent += ' '; prevSp = true; } } else { sent += slice[i]; prevSp = false; }
    if (i + 1 === lEnd) we = sent.length;
  }
  sent = sent.replace(/ $/, '');
  return sent ? clampSentenceWindow(sent, ws < 0 ? 0 : ws, Math.min(sent.length, Math.max(ws < 0 ? 0 : ws, we)), limit) : '';
}

function contextFromSelection() {
  try {
    const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
    const r = sel.getRangeAt(0);
    if (!r?.startContainer) return '';
    return extractSentenceContext(r.startContainer, r.startOffset, r.endContainer === r.startContainer ? r.endOffset : (r.startContainer.nodeType === 3 ? (r.startContainer.nodeValue || '').length : r.startOffset + 1));
  } catch (_) { return ''; }
}

export function wordAtPoint(x, y, skipTip) {
  if (!document.caretRangeFromPoint) return null;
  const range = document.caretRangeFromPoint(x, y);
  if (!range?.startContainer || range.startContainer.nodeType !== 3) return null;
  const node = range.startContainer, parent = node.parentElement;
  if (!parent || parent.closest('#word-tip') || !parent.closest('#content') || parent.closest('code') || parent.closest(DOM_NON_PROSE_BASE)) return null;
  if (parent.closest('.pdf-wrap') && (!parent.closest('.pdf-flow-src-text, .bi-en, .pdf-text-layer, .pdf-bi-box') || parent.closest('.pdf-bi-tools'))) return null;
  const text = node.nodeValue || '';
  let off = Math.max(0, Math.min(range.startOffset, text.length)), start = -1, end = -1, word = '';
  const winStart = Math.max(0, off - 64), winText = text.slice(winStart, Math.min(text.length, off + 64)), localOff = off - winStart;
  try {
    const loc = (typeof actions.localeForText === 'function' ? actions.localeForText(winText) : 'en') || 'en';
    let seg = segmenterCache.get(loc);
    if (!seg) segmenterCache.set(loc, (seg = new Intl.Segmenter(loc, { granularity: 'word' })));
    const segs = seg.segment(winText), hit = segs.containing(localOff), chosen = hit?.isWordLike ? hit : (localOff > 0 ? segs.containing(localOff - 1) : null);
    if (!chosen?.isWordLike) return null;
    start = winStart + chosen.index; end = start + chosen.segment.length; word = chosen.segment;
  } catch (_) {}
  if (start < 0) {
    const isWc = (ch) => /[\p{L}\p{M}'’-]/u.test(ch);
    if (!isWc(text[off]) && off > 0 && isWc(text[off - 1])) off -= 1;
    start = end = off;
    while (start > 0 && isWc(text[start - 1])) start--;
    while (end < text.length && isWc(text[end])) end++;
    word = text.slice(start, end);
  }
  word = word.replace(/^[-'’]+|[-'’]+$/g, '');
  if (!word || !/\p{L}/u.test(word)) return null;
  if (skipTip && (word === skipTip.pendingWord || word === skipTip.shownWord)) return { word, rect: null, sameWord: true };
  const r = document.createRange(); r.setStart(node, start); r.setEnd(node, end);
  const rect = r.getBoundingClientRect();
  return rect && (rect.width || rect.height) ? { word, rect, getContext: () => extractSentenceContext(node, start, end) } : null;
}

const abortCtrlOf = (f) => { if (wordTip[f]) { try { wordTip[f].abort(); } catch (_) {} wordTip[f] = null; } };
const abortPrefetch = () => { clearTimeout(wordTip.prefetchTimer); wordTip.prefetchTimer = null; abortCtrlOf('prefetchCtrl'); wordTip.prefetchPromise = null; wordTip.prefetchSeq = 0; wordTip.prefetchKey = ''; };
const clearPendingHover = () => { clearTimeout(wordTip.timer); wordTip.timer = null; abortPrefetch(); wordTip.pendingWord = ''; wordTip.pendingLocked = false; wordTip.current = wordTip.shownWord || ''; };
const clearGraceTimer = () => { clearTimeout(wordTip.graceTimer); wordTip.graceTimer = null; wordTip.graceCandidate = null; };
const clearHideTimer = () => { clearTimeout(wordTip.hideTimer); wordTip.hideTimer = null; wordTip.hideDeadline = 0; };
function pauseHideTimer() {
  if (wordTip.hideTimer) { if (wordTip.hideDeadline > 0) wordTip.hideRemainingMs = Math.max(0, wordTip.hideDeadline - Date.now()); clearTimeout(wordTip.hideTimer); wordTip.hideTimer = null; }
  wordTip.hideDeadline = 0;
}
function resumeHideTimer() {
  clearHideTimer();
  const tip = getTipEl();
  if (!tip || tip.hidden || wordTip.locked || wordTip.pointerInTip || wordTip.draggingInTip) return;
  if (wordTip.hideRemainingMs <= 0) return hideWordTip();
  wordTip.hideDeadline = Date.now() + wordTip.hideRemainingMs;
  wordTip.hideTimer = setTimeout(() => { wordTip.hideTimer = null; wordTip.hideDeadline = 0; hideWordTip(); }, wordTip.hideRemainingMs);
}

function positionWordTip(tip, rect) {
  if (!tip) return;
  const place = () => {
    if (tip.hidden) { tip.style.visibility = ''; return; }
    if (rect) {
      const w = tip.offsetWidth, h = tip.offsetHeight;
      const left = Math.max(8, Math.min(rect.left + rect.width / 2 - w / 2, window.innerWidth - w - 8));
      let top = rect.bottom + 8; if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 8);
      tip.style.left = left + 'px'; tip.style.top = top + 'px';
    }
    tip.style.visibility = '';
  };
  tip.style.visibility = 'hidden'; tip.hidden = false;
  if (rect && (tip.offsetWidth || tip.offsetHeight)) place();
  else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(place);
  else place();
}

export function resetWordTipKeepalive() {
  wordTip.hideRemainingMs = KEEPALIVE_MS; clearHideTimer();
  const tip = getTipEl();
  if (tip && !tip.hidden && !wordTip.locked && !wordTip.pointerInTip && !wordTip.draggingInTip) resumeHideTimer();
}
export const isWordTipDragging = () => Boolean(wordTip.draggingInTip);

export function hideWordTip() {
  abortCtrlOf('abortCtrl'); abortPrefetch(); resetLastMove();
  clearTimeout(wordTip.timer); wordTip.timer = null; clearHideTimer(); clearGraceTimer();
  Object.assign(wordTip, { pendingWord: '', shownWord: '', current: '', context: '', contextGetter: null, locked: false, pendingLocked: false, pointerInTip: false, draggingInTip: false, hideRemainingMs: KEEPALIVE_MS });
  wordTip.seq++;
  const tip = getTipEl();
  if (tip) { tip.hidden = true; tip.style.visibility = ''; }
}

export function syncWordTipVocabButton() {
  const btn = byId('wt-save-vocab');
  if (!btn) return;
  const saved = Boolean(wordTip.data?.word && actions.hasVocabWord?.(wordTip.data.word));
  btn.textContent = saved ? '★ 已收录' : '+ 生词本'; toggleCls(btn, 'saved', saved); btn.setAttribute?.('aria-pressed', String(saved));
}

function renderWordTip(mode, payload, rect, opts = {}) {
  const tip = getTipEl(); if (!tip) return;
  clearGraceTimer(); clearTimeout(wordTip.timer); wordTip.timer = null;
  const locked = Boolean(opts.locked), isRes = mode === 'result';
  wordTip.locked = locked; wordTip.pendingLocked = mode === 'loading' ? locked : false; wordTip.data = isRes ? payload : null;
  wordTip.current = wordTip.shownWord = isRes ? (opts.queryWord || payload?.word || wordTip.current || '') : (payload || '');
  wordTip.pendingWord = '';
  const wordEl = $('#wt-word'), phonEl = $('#wt-phonetic'), defs = $('#wt-defs'), foot = $('#wt-foot');
  if (wordEl) wordEl.textContent = isRes ? (payload?.word || '') : displayWordTitle(payload);
  if (phonEl) phonEl.textContent = isRes && payload?.phonetic ? '/' + payload.phonetic + '/' : '';
  if (defs) {
    defs.innerHTML = '';
    if (mode === 'loading') defs.appendChild(el('div', { className: 'wt-loading', text: '正在查询…' }));
    else if (mode === 'error') {
      defs.appendChild(el('div', { className: 'wt-def wt-error', text: opts.message || '查询失败，请稍后重试' }));
      if (typeof opts.onRetry === 'function') defs.appendChild(el('div', { className: 'wt-error-actions' }, el('button', { type: 'button', className: 'btn btn-mini wt-retry-btn', text: '重试', onClick: (ev) => { stopEv(ev); opts.onRetry(); } })));
    } else {
      const meanings = (Array.isArray(payload?.meanings) ? payload.meanings : []).filter(Boolean);
      for (const m of meanings.length ? meanings : ['没有查到释义']) defs.appendChild(el('div', { className: meanings.length ? 'wt-def' : 'wt-loading', text: m }));
    }
  }
  if (foot) foot.textContent = mode === 'loading' ? '正在查询…' : mode === 'error' ? '查询失败 · 可点击重试或按 Esc 关闭'
    : (payload.source === 'glossary' ? '个人术语表' : payload.source === 'youdao' ? '有道词典' : '机器翻译') + (opts.truncated ? ' · 已截断前 500 字' : '') + ' · 悬停 / 选中 2 秒自动查词';
  if (isRes && payload?.word && actions.hasVocabWord?.(payload.word)) actions.touchVocabLookup?.(payload.word);
  syncWordTipVocabButton(); positionWordTip(tip, rect);
  if (isRes) actions.notifyOnboardingStep?.('lookup');
  mode === 'loading' ? clearHideTimer() : resetWordTipKeepalive();
}

async function lookupWord(text, rect, seq, contextOrGetter, opts) {
  const locked = Boolean(opts?.locked);
  abortCtrlOf('abortCtrl'); clearTimeout(wordTip.prefetchTimer); wordTip.prefetchTimer = null;
  wordTip.context = typeof contextOrGetter === 'string' ? contextOrGetter : '';
  wordTip.contextGetter = typeof contextOrGetter === 'function' ? contextOrGetter : null;
  const dir = currentLookupDir(), transRef = runtimeCfg?.trans, dKey = text.length <= 80 ? getDictCacheKey(dir, text) : '';
  const cached = dKey ? readDictCache(dKey) : null;
  if (cached) { abortPrefetch(); return renderWordTip('result', cached, rect, { locked, queryWord: text, truncated: false }); }
  const adopt = text.length <= 80 && wordTip.prefetchPromise && wordTip.prefetchSeq === seq && wordTip.prefetchKey === dKey;
  let ctrl, promise;
  if (adopt) { ctrl = wordTip.prefetchCtrl; promise = wordTip.prefetchPromise; wordTip.prefetchCtrl = wordTip.prefetchPromise = null; wordTip.prefetchSeq = 0; wordTip.prefetchKey = ''; }
  else { abortPrefetch(); ctrl = typeof AbortController === 'function' ? new AbortController() : null; }
  wordTip.abortCtrl = ctrl;
  const signal = ctrl?.signal;
  renderWordTip('loading', text, rect, { locked });
  try {
    let data, truncated = false;
    if (text.length > 80) {
      truncated = text.length > 500;
      const res = await apiPost('/api/translate', { texts: [text.slice(0, 500)], dir }, signal ? { signal } : undefined);
      const tr = (Array.isArray(res?.translations) && res.translations[0]) || '';
      data = { word: displayWordTitle(text), phonetic: '', meanings: tr ? [tr] : [], source: 'translate' };
    } else data = await (promise || api('/api/dict', dir ? { word: text, dir } : { word: text }, signal ? { signal } : undefined));
    if (seq !== wordTip.seq) return;
    if (!promise && text.length <= 80 && dKey && runtimeCfg?.trans === transRef) writeDictCache(dKey, data, text);
    renderWordTip('result', data, rect, { locked, queryWord: text, truncated });
  } catch (e) {
    if (e?.name === 'AbortError' || seq !== wordTip.seq) return;
    renderWordTip('error', text, rect, { locked, message: e?.message || '查询失败，请稍后重试', onRetry: () => lookupWord(text, rect, ++wordTip.seq, contextOrGetter, { locked }) });
  } finally { if (ctrl && wordTip.abortCtrl === ctrl) wordTip.abortCtrl = null; }
}

export function lookupTextAtRect(text, rect, context) {
  const q = String(text || '').replace(/\s+/g, ' ').trim();
  if (!q) return;
  abortPrefetch(); clearTimeout(wordTip.timer); wordTip.timer = null; clearHideTimer(); clearGraceTimer();
  const ctx = typeof context === 'string' ? context : contextFromSelection();
  Object.assign(wordTip, { locked: true, pendingLocked: true, pendingWord: q, current: q, context: ctx, contextGetter: null });
  const r = rect && typeof rect.left === 'number' ? rect : { left: window.innerWidth / 2 - 40, right: window.innerWidth / 2 + 40, top: 80, bottom: 100, width: 80, height: 20 };
  lookupWord(q, r, ++wordTip.seq, ctx, { locked: true });
}

function scheduleWord(text, rect, contextOrGetter, opts) {
  const locked = Boolean(opts?.locked);
  if (!text || state.selectionBarOpen || (wordTip.pendingWord === text && wordTip.timer && wordTip.pendingLocked === locked)) return;
  abortCtrlOf('abortCtrl'); abortPrefetch(); clearTimeout(wordTip.timer); wordTip.timer = null;
  Object.assign(wordTip, { pendingLocked: locked, pendingWord: text, current: text, context: typeof contextOrGetter === 'string' ? contextOrGetter : '', contextGetter: typeof contextOrGetter === 'function' ? contextOrGetter : null });
  const seq = ++wordTip.seq;
  if (!locked && text.length <= 80 && !readDictCache(getDictCacheKey(currentLookupDir(), text))) {
    wordTip.prefetchTimer = setTimeout(() => {
      wordTip.prefetchTimer = null;
      if (seq !== wordTip.seq || wordTip.pendingWord !== text || wordTip.locked || wordTip.pendingLocked || state.selectionBarOpen) return;
      const pDir = currentLookupDir(), pKey = getDictCacheKey(pDir, text), transRef = runtimeCfg?.trans;
      if (pKey && readDictCache(pKey)) return;
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      wordTip.prefetchCtrl = ctrl; wordTip.prefetchSeq = seq; wordTip.prefetchKey = pKey;
      const p = api('/api/dict', pDir ? { word: text, dir: pDir } : { word: text }, ctrl ? { signal: ctrl.signal } : undefined).then((data) => {
        if (pKey && runtimeCfg?.trans === transRef) writeDictCache(pKey, data, text);
        if (data?.cacheable === false && wordTip.prefetchPromise === p) wordTip.prefetchPromise = null;
        return data;
      });
      p.catch(() => { if (wordTip.prefetchPromise === p) wordTip.prefetchPromise = null; }).finally(() => { if (wordTip.prefetchCtrl === ctrl) wordTip.prefetchCtrl = null; });
      wordTip.prefetchPromise = p;
    }, PREFETCH_DELAY_MS);
  }
  wordTip.timer = setTimeout(() => { wordTip.timer = null; if (state.selectionBarOpen) clearPendingHover(); else lookupWord(text, rect, seq, contextOrGetter, { locked }); }, HOVER_DELAY_MS);
}

const isValidSelNode = (node, contentEl) => { const n = asElement(node); return Boolean(n && contentEl && typeof n.closest === 'function' && (n === contentEl || n.closest('#content') === contentEl) && !n.closest('#word-tip') && !n.closest(DOM_UI_CHROME_SELECTOR)); };
function finishTipDrag() {
  if (!wordTip.draggingInTip) return;
  wordTip.draggingInTip = false;
  const tip = getTipEl(); if (tip && !tip.hidden && !wordTip.locked && !wordTip.pointerInTip) resumeHideTimer();
}

export function initWordTip() {
  const content = $('#content'), tip = getTipEl();
  onEl(content, 'mousemove', (e) => {
    if (state.selectionBarOpen) { resetLastMove(); if (!wordTip.pendingLocked) clearPendingHover(); return; }
    if (wordTip.draggingInTip) { if (typeof e?.buttons === 'number' && e.buttons === 0) finishTipDrag(); return; }
    if (wordTip.locked || wordTip.pendingLocked || wordTip.pointerInTip) return;
    const hasCoords = typeof e?.clientX === 'number' && typeof e?.clientY === 'number';
    if (hasCoords && e.clientX === lastMoveX && e.clientY === lastMoveY) return;
    const hit = wordAtPoint(e.clientX, e.clientY, wordTip);
    if (hit && hasCoords) { lastMoveX = e.clientX; lastMoveY = e.clientY; } else resetLastMove();
    if (tip && !tip.hidden) {
      if (!hit) { clearPendingHover(); if (wordTip.graceTimer) wordTip.graceCandidate = null; return; }
      if (hit.word === wordTip.shownWord) return clearGraceTimer();
      clearPendingHover(); wordTip.graceCandidate = hit;
      if (!wordTip.graceTimer) wordTip.graceTimer = setTimeout(() => {
        wordTip.graceTimer = null; const cand = wordTip.graceCandidate; wordTip.graceCandidate = null;
        const curTip = getTipEl();
        if (!curTip || curTip.hidden || wordTip.locked || wordTip.pointerInTip || wordTip.draggingInTip) return;
        hideWordTip(); if (cand?.word && !state.selectionBarOpen) scheduleWord(cand.word, cand.rect, cand.getContext || cand.context, { locked: false });
      }, GRACE_DELAY_MS);
      return;
    }
    if (!hit) return clearPendingHover();
    if (hit.word !== wordTip.pendingWord) scheduleWord(hit.word, hit.rect, hit.getContext || hit.context, { locked: false });
  });
  onEl(content, 'mouseleave', () => { resetLastMove(); if (!wordTip.pendingLocked) clearPendingHover(); wordTip.graceCandidate = null; });
  onEl(content, 'mouseup', (e) => {
    if (state.selectionBarOpen || wordTip.draggingInTip || asElement(e?.target)?.closest?.('#word-tip')) return;
    const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || (typeof sel.rangeCount === 'number' && sel.rangeCount === 0)) return;
    let range = null; try { range = typeof sel.getRangeAt === 'function' ? sel.getRangeAt(0) : null; } catch (_) {}
    if (range && (range.startContainer || range.endContainer) && (!range.startContainer || !range.endContainer || !isValidSelNode(range.startContainer, content) || !isValidSelNode(range.endContainer, content))) return;
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) return;
    let rect = null; try { rect = range?.getBoundingClientRect?.() || null; } catch (_) {}
    if (rect && (rect.width || rect.height)) scheduleWord(text, rect, contextFromSelection(), { locked: true });
  });
  onEl(content, 'scroll', (e) => { if (!asElement(e?.target)?.closest?.('#word-tip')) hideWordTip(); }, { capture: true, passive: true });
  onEl(tip, 'mouseenter', () => { resetLastMove(); wordTip.pointerInTip = true; clearGraceTimer(); if (!wordTip.pendingLocked) clearPendingHover(); pauseHideTimer(); });
  onEl(tip, 'mouseleave', () => { resetLastMove(); wordTip.pointerInTip = false; resumeHideTimer(); });
  onEl(tip, 'mousedown', (e) => { if (typeof e?.button === 'number' && e.button !== 0) return; wordTip.draggingInTip = true; clearGraceTimer(); if (!wordTip.pendingLocked) clearPendingHover(); pauseHideTimer(); });
  onEl(document, 'mouseup', finishTipDrag);
  onEl(document, 'mousedown', (e) => { if (!asElement(e?.target)?.closest?.('#word-tip')) hideWordTip(); });
  onEl(document, 'keydown', (e) => { if (e?.key === 'Escape') hideWordTip(); });
  onEl(window, 'blur', finishTipDrag);
  onEl(window, 'scroll', hideWordTip, { passive: true });
  onEl(byId('wt-close') || $('#wt-close'), 'click', hideWordTip);
  onId('wt-speak', 'click', resetWordTipKeepalive);
  onId('wt-save-vocab', 'click', () => {
    if (!wordTip.data?.word || typeof actions.toggleVocabWord !== 'function') return;
    const context = wordTip.context || (wordTip.context = typeof wordTip.contextGetter === 'function' ? (() => { try { return String(wordTip.contextGetter() || ''); } catch (_) { return ''; } })() : '');
    actions.toggleVocabWord({
      word: wordTip.data.word, phonetic: wordTip.data.phonetic || '',
      meanings: Array.isArray(wordTip.data.meanings) ? wordTip.data.meanings : [], context,
      sourceFile: state.isWebLocalFile ? '' : (state.currentFile || ''), sourceName: baseName(state.currentFile || ''), sourceDir: currentLookupDir(),
    });
    syncWordTipVocabButton(); resetWordTipKeepalive();
  });
}
