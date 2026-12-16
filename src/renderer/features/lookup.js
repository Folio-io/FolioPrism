/* ==========================================================================
   FolioPrism（棱阅）—— 悬停 / 选词翻译浮层（2 秒悬停 + 静默预取 + 锁定/保活）
   ========================================================================== */

import { $, byId, onEl, onId, toggleCls, stopEv, el, baseName, dirOf } from '../core/dom.js';
import { state, runtimeCfg, actions } from '../core/state.js';
import { api, apiPost } from '../core/api.js';
import { DOM_UI_CHROME_SELECTOR } from '../renderers/prose.js';
import {
  getDictCacheKey, readDictCache, writeDictCache, clearLookupCache,
  resolveContext, displayWordTitle, extractSentenceContext, contextFromSelection, wordAtPoint,
} from './lookup-core.js';

export { clearLookupCache, extractSentenceContext, wordAtPoint };

const HOVER_DELAY_MS = 2000;
const PREFETCH_DELAY_MS = 600;
const GRACE_DELAY_MS = 300;
const KEEPALIVE_MS = 12000;
let lastMoveX = NaN, lastMoveY = NaN;

export const wordTip = {
  timer: null, hideTimer: null, graceTimer: null, prefetchTimer: null,
  abortCtrl: null, prefetchCtrl: null, prefetchPromise: null, prefetchSeq: 0, prefetchKey: '',
  current: '', pendingWord: '', shownWord: '', context: '', contextGetter: null,
  seq: 0, data: null, locked: false, pendingLocked: false,
  pointerInTip: false, draggingInTip: false,
  hideRemainingMs: KEEPALIVE_MS, hideDeadline: 0, graceCandidate: null,
};

const getTipEl = () => byId('word-tip') || $('#word-tip');
const asElement = (node) => (!node ? null : (node.nodeType === 1 ? node : (node.parentElement || null)));
const currentLookupDir = () => (state.isWebLocalFile ? '' : dirOf(state.currentFile || ''));
const resetLastMove = () => { lastMoveX = NaN; lastMoveY = NaN; };

function abortCtrlOf(field) {
  if (wordTip[field]) { try { wordTip[field].abort(); } catch (_) {} wordTip[field] = null; }
}
function abortActiveLookup() { abortCtrlOf('abortCtrl'); }
function abortPrefetch() {
  clearTimeout(wordTip.prefetchTimer); wordTip.prefetchTimer = null;
  abortCtrlOf('prefetchCtrl');
  wordTip.prefetchPromise = null; wordTip.prefetchSeq = 0; wordTip.prefetchKey = '';
}
function clearPendingHover() {
  clearTimeout(wordTip.timer); wordTip.timer = null;
  abortPrefetch();
  wordTip.pendingWord = ''; wordTip.pendingLocked = false;
  wordTip.current = wordTip.shownWord || '';
}
function clearGraceTimer() { clearTimeout(wordTip.graceTimer); wordTip.graceTimer = null; wordTip.graceCandidate = null; }
function clearHideTimer() { clearTimeout(wordTip.hideTimer); wordTip.hideTimer = null; wordTip.hideDeadline = 0; }
function pauseHideTimer() {
  if (wordTip.hideTimer) {
    if (wordTip.hideDeadline > 0) wordTip.hideRemainingMs = Math.max(0, wordTip.hideDeadline - Date.now());
    clearTimeout(wordTip.hideTimer); wordTip.hideTimer = null;
  }
  wordTip.hideDeadline = 0;
}
function resumeHideTimer() {
  clearHideTimer();
  const tip = getTipEl();
  if (!tip || tip.hidden || wordTip.locked || wordTip.pointerInTip || wordTip.draggingInTip) return;
  if (wordTip.hideRemainingMs <= 0) { hideWordTip(); return; }
  const wait = wordTip.hideRemainingMs;
  wordTip.hideDeadline = Date.now() + wait;
  wordTip.hideTimer = setTimeout(() => { wordTip.hideTimer = null; wordTip.hideDeadline = 0; hideWordTip(); }, wait);
}

function positionWordTip(tip, rect) {
  if (!tip) return;
  const place = () => {
    if (tip.hidden) { tip.style.visibility = ''; return; }
    if (rect) {
      const w = tip.offsetWidth, h = tip.offsetHeight;
      const left = Math.max(8, Math.min(rect.left + rect.width / 2 - w / 2, window.innerWidth - w - 8));
      let top = rect.bottom + 8;
      if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 8);
      tip.style.left = left + 'px'; tip.style.top = top + 'px';
    }
    tip.style.visibility = '';
  };
  tip.style.visibility = 'hidden';
  tip.hidden = false;
  if (rect && (tip.offsetWidth || tip.offsetHeight)) place();
  else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(place);
  else place();
}

export function resetWordTipKeepalive() {
  wordTip.hideRemainingMs = KEEPALIVE_MS;
  clearHideTimer();
  const tip = getTipEl();
  if (tip && !tip.hidden && !wordTip.locked && !wordTip.pointerInTip && !wordTip.draggingInTip) resumeHideTimer();
}
export const isWordTipDragging = () => Boolean(wordTip.draggingInTip);

export function hideWordTip() {
  abortActiveLookup(); abortPrefetch(); resetLastMove();
  clearTimeout(wordTip.timer); wordTip.timer = null;
  clearHideTimer(); clearGraceTimer();
  Object.assign(wordTip, {
    pendingWord: '', shownWord: '', current: '', context: '', contextGetter: null,
    locked: false, pendingLocked: false, pointerInTip: false, draggingInTip: false,
    hideRemainingMs: KEEPALIVE_MS,
  });
  wordTip.seq++;
  const tip = getTipEl();
  if (tip) { tip.hidden = true; tip.style.visibility = ''; }
}

export function syncWordTipVocabButton() {
  const btn = byId('wt-save-vocab');
  if (!btn) return;
  const word = wordTip.data?.word || '';
  const saved = Boolean(word && actions.hasVocabWord?.(word));
  btn.textContent = saved ? '★ 已收录' : '+ 生词本';
  toggleCls(btn, 'saved', saved);
  btn.setAttribute?.('aria-pressed', saved ? 'true' : 'false');
}

function renderWordTip(mode, payload, rect, opts) {
  const tip = getTipEl();
  if (!tip) return;
  clearGraceTimer(); clearTimeout(wordTip.timer); wordTip.timer = null;
  const o = opts || {}, locked = Boolean(o.locked);
  const isRes = mode === 'result';
  wordTip.locked = locked;
  wordTip.pendingLocked = mode === 'loading' ? locked : false;
  wordTip.data = isRes ? payload : null;
  wordTip.shownWord = isRes ? (o.queryWord || payload?.word || wordTip.current || '') : (payload || '');
  wordTip.current = wordTip.shownWord;
  wordTip.pendingWord = '';
  const wordEl = $('#wt-word'), phonEl = $('#wt-phonetic'), defs = $('#wt-defs'), foot = $('#wt-foot');
  if (wordEl) wordEl.textContent = isRes ? (payload?.word || '') : displayWordTitle(payload);
  if (phonEl) phonEl.textContent = isRes && payload?.phonetic ? '/' + payload.phonetic + '/' : '';
  if (defs) {
    defs.innerHTML = '';
    if (mode === 'loading') {
      defs.appendChild(el('div', { className: 'wt-loading', text: '正在查询…' }));
    } else if (mode === 'error') {
      defs.appendChild(el('div', { className: 'wt-def wt-error', text: o.message || '查询失败，请稍后重试' }));
      if (typeof o.onRetry === 'function') {
        defs.appendChild(el('div', { className: 'wt-error-actions' },
          el('button', { type: 'button', className: 'btn btn-mini wt-retry-btn', text: '重试', onClick: (ev) => { stopEv(ev); o.onRetry(); } })));
      }
    } else {
      const meanings = (Array.isArray(payload?.meanings) ? payload.meanings : []).filter(Boolean);
      for (const m of meanings.length ? meanings : ['没有查到释义']) {
        defs.appendChild(el('div', { className: meanings.length ? 'wt-def' : 'wt-loading', text: m }));
      }
    }
  }
  if (foot) {
    foot.textContent = mode === 'loading' ? '正在查询…' : mode === 'error' ? '查询失败 · 可点击重试或按 Esc 关闭'
      : (payload.source === 'glossary' ? '个人术语表' : payload.source === 'youdao' ? '有道词典' : '机器翻译')
        + (o.truncated ? ' · 已截断前 500 字' : '') + ' · 悬停 / 选中 2 秒自动查词';
  }
  if (isRes && payload?.word && actions.hasVocabWord?.(payload.word)) actions.touchVocabLookup?.(payload.word);
  syncWordTipVocabButton();
  positionWordTip(tip, rect);
  if (isRes) actions.notifyOnboardingStep?.('lookup');
  if (mode === 'loading') clearHideTimer(); else resetWordTipKeepalive();
}

async function lookupWord(text, rect, seq, contextOrGetter, opts) {
  const locked = Boolean(opts?.locked);
  abortActiveLookup();
  clearTimeout(wordTip.prefetchTimer); wordTip.prefetchTimer = null;
  wordTip.context = typeof contextOrGetter === 'string' ? contextOrGetter : '';
  wordTip.contextGetter = typeof contextOrGetter === 'function' ? contextOrGetter : null;
  const dir = currentLookupDir(), transRef = runtimeCfg?.trans;
  const dKey = text.length <= 80 ? getDictCacheKey(dir, text) : '';
  const cached = dKey ? readDictCache(dKey) : null;
  if (cached) {
    abortPrefetch();
    renderWordTip('result', cached, rect, { locked, queryWord: text, truncated: false });
    return;
  }
  const adopt = text.length <= 80 && wordTip.prefetchPromise && wordTip.prefetchSeq === seq && wordTip.prefetchKey === dKey;
  let ctrl, promise;
  if (adopt) {
    ctrl = wordTip.prefetchCtrl; promise = wordTip.prefetchPromise;
    wordTip.prefetchCtrl = null; wordTip.prefetchPromise = null; wordTip.prefetchSeq = 0; wordTip.prefetchKey = '';
  } else {
    abortPrefetch();
    ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  }
  wordTip.abortCtrl = ctrl;
  const signal = ctrl?.signal;
  renderWordTip('loading', text, rect, { locked });
  try {
    let data, truncated = false;
    if (text.length > 80) {
      truncated = text.length > 500;
      const res = await apiPost('/api/translate', { texts: [text.slice(0, 500)], dir }, signal ? { signal } : undefined);
      const translated = (Array.isArray(res?.translations) && res.translations[0]) || '';
      data = { word: displayWordTitle(text), phonetic: '', meanings: translated ? [translated] : [], source: 'translate' };
    } else {
      data = await (promise || api('/api/dict', dir ? { word: text, dir } : { word: text }, signal ? { signal } : undefined));
    }
    if (seq !== wordTip.seq) return;
    if (!promise && text.length <= 80 && dKey && runtimeCfg?.trans === transRef) writeDictCache(dKey, data, text);
    renderWordTip('result', data, rect, { locked, queryWord: text, truncated });
  } catch (e) {
    if (e?.name === 'AbortError' || seq !== wordTip.seq) return;
    renderWordTip('error', text, rect, {
      locked, message: e?.message || '查询失败，请稍后重试',
      onRetry: () => lookupWord(text, rect, ++wordTip.seq, contextOrGetter, { locked }),
    });
  } finally {
    if (ctrl && wordTip.abortCtrl === ctrl) wordTip.abortCtrl = null;
  }
}

export function lookupTextAtRect(text, rect, context) {
  const q = String(text || '').replace(/\s+/g, ' ').trim();
  if (!q) return;
  abortPrefetch(); clearTimeout(wordTip.timer); wordTip.timer = null; clearHideTimer(); clearGraceTimer();
  Object.assign(wordTip, { locked: true, pendingLocked: true, pendingWord: q, current: q, contextGetter: null });
  const ctx = typeof context === 'string' ? context : contextFromSelection();
  wordTip.context = ctx;
  const r = rect && typeof rect.left === 'number'
    ? rect : { left: window.innerWidth / 2 - 40, right: window.innerWidth / 2 + 40, top: 80, bottom: 100, width: 80, height: 20 };
  lookupWord(q, r, ++wordTip.seq, ctx, { locked: true });
}

function scheduleWord(text, rect, contextOrGetter, opts) {
  const locked = Boolean(opts?.locked);
  if (!text || state.selectionBarOpen) return;
  if (wordTip.pendingWord === text && wordTip.timer && wordTip.pendingLocked === locked) return;
  abortActiveLookup(); abortPrefetch();
  clearTimeout(wordTip.timer); wordTip.timer = null;
  wordTip.pendingLocked = locked; wordTip.pendingWord = text; wordTip.current = text;
  wordTip.context = typeof contextOrGetter === 'string' ? contextOrGetter : '';
  wordTip.contextGetter = typeof contextOrGetter === 'function' ? contextOrGetter : null;
  const seq = ++wordTip.seq;
  if (!locked && text.length <= 80) {
    const dKey = getDictCacheKey(currentLookupDir(), text);
    if (!dKey || !readDictCache(dKey)) {
      wordTip.prefetchTimer = setTimeout(() => {
        wordTip.prefetchTimer = null;
        if (seq !== wordTip.seq || wordTip.pendingWord !== text || wordTip.locked || wordTip.pendingLocked || state.selectionBarOpen) return;
        const pDir = currentLookupDir(), pKey = getDictCacheKey(pDir, text), transRef = runtimeCfg?.trans;
        if (pKey && readDictCache(pKey)) return;
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        wordTip.prefetchCtrl = ctrl; wordTip.prefetchSeq = seq; wordTip.prefetchKey = pKey;
        const p = api('/api/dict', pDir ? { word: text, dir: pDir } : { word: text }, ctrl ? { signal: ctrl.signal } : undefined)
          .then((data) => {
            if (pKey && runtimeCfg?.trans === transRef) writeDictCache(pKey, data, text);
            if (data?.cacheable === false && wordTip.prefetchPromise === p) wordTip.prefetchPromise = null;
            return data;
          });
        p.catch(() => { if (wordTip.prefetchPromise === p) wordTip.prefetchPromise = null; })
          .finally(() => { if (wordTip.prefetchCtrl === ctrl) wordTip.prefetchCtrl = null; });
        wordTip.prefetchPromise = p;
      }, PREFETCH_DELAY_MS);
    }
  }
  wordTip.timer = setTimeout(() => {
    wordTip.timer = null;
    if (state.selectionBarOpen) { clearPendingHover(); return; }
    lookupWord(text, rect, seq, contextOrGetter, { locked });
  }, HOVER_DELAY_MS);
}

function isValidContentSelectionNode(node, contentEl) {
  const n = asElement(node);
  return Boolean(n && contentEl && typeof n.closest === 'function' && (n === contentEl || n.closest('#content') === contentEl) && !n.closest('#word-tip') && !n.closest(DOM_UI_CHROME_SELECTOR));
}
function finishTipDrag() {
  if (!wordTip.draggingInTip) return;
  wordTip.draggingInTip = false;
  const tip = getTipEl();
  if (tip && !tip.hidden && !wordTip.locked && !wordTip.pointerInTip) resumeHideTimer();
}
function onGraceExpire() {
  wordTip.graceTimer = null;
  const cand = wordTip.graceCandidate; wordTip.graceCandidate = null;
  const tip = getTipEl();
  if (!tip || tip.hidden || wordTip.locked || wordTip.pointerInTip || wordTip.draggingInTip) return;
  hideWordTip();
  if (cand?.word && !state.selectionBarOpen) scheduleWord(cand.word, cand.rect, cand.getContext || cand.context, { locked: false });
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
      if (hit.word === wordTip.shownWord) { clearGraceTimer(); return; }
      clearPendingHover();
      wordTip.graceCandidate = hit;
      if (!wordTip.graceTimer) wordTip.graceTimer = setTimeout(onGraceExpire, GRACE_DELAY_MS);
      return;
    }
    if (!hit) { clearPendingHover(); return; }
    if (hit.word !== wordTip.pendingWord) scheduleWord(hit.word, hit.rect, hit.getContext || hit.context, { locked: false });
  });
  onEl(content, 'mouseleave', () => { resetLastMove(); if (!wordTip.pendingLocked) clearPendingHover(); wordTip.graceCandidate = null; });
  onEl(content, 'mouseup', (e) => {
    if (state.selectionBarOpen || wordTip.draggingInTip || asElement(e?.target)?.closest?.('#word-tip')) return;
    const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || (typeof sel.rangeCount === 'number' && sel.rangeCount === 0)) return;
    let range = null;
    try { range = typeof sel.getRangeAt === 'function' ? sel.getRangeAt(0) : null; } catch (_) {}
    if (range && (range.startContainer || range.endContainer)) {
      if (!range.startContainer || !range.endContainer || !isValidContentSelectionNode(range.startContainer, content) || !isValidContentSelectionNode(range.endContainer, content)) return;
    }
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) return;
    let rect = null;
    try { rect = range?.getBoundingClientRect?.() || null; } catch (_) {}
    if (!rect || (!rect.width && !rect.height)) return;
    scheduleWord(text, rect, contextFromSelection(), { locked: true });
  });
  onEl(content, 'scroll', (e) => { if (!asElement(e?.target)?.closest?.('#word-tip')) hideWordTip(); }, { capture: true, passive: true });

  onEl(tip, 'mouseenter', () => { resetLastMove(); wordTip.pointerInTip = true; clearGraceTimer(); if (!wordTip.pendingLocked) clearPendingHover(); pauseHideTimer(); });
  onEl(tip, 'mouseleave', () => { resetLastMove(); wordTip.pointerInTip = false; resumeHideTimer(); });
  onEl(tip, 'mousedown', (e) => {
    if (typeof e?.button === 'number' && e.button !== 0) return;
    wordTip.draggingInTip = true; clearGraceTimer(); if (!wordTip.pendingLocked) clearPendingHover(); pauseHideTimer();
  });
  onEl(document, 'mouseup', finishTipDrag);
  onEl(document, 'mousedown', (e) => { if (!asElement(e?.target)?.closest?.('#word-tip')) hideWordTip(); });
  onEl(document, 'keydown', (e) => { if (e?.key === 'Escape') hideWordTip(); });
  onEl(window, 'blur', finishTipDrag);
  onEl(window, 'scroll', hideWordTip, { passive: true });
  onEl(byId('wt-close') || $('#wt-close'), 'click', hideWordTip);
  onId('wt-speak', 'click', resetWordTipKeepalive);
  onId('wt-save-vocab', 'click', () => {
    if (!wordTip.data?.word || typeof actions.toggleVocabWord !== 'function') return;
    const context = wordTip.context || (wordTip.context = resolveContext(wordTip.contextGetter));
    actions.toggleVocabWord({
      word: wordTip.data.word, phonetic: wordTip.data.phonetic || '',
      meanings: Array.isArray(wordTip.data.meanings) ? wordTip.data.meanings : [], context,
      sourceFile: state.isWebLocalFile ? '' : (state.currentFile || ''),
      sourceName: baseName(state.currentFile || ''), sourceDir: currentLookupDir(),
    });
    syncWordTipVocabButton();
    resetWordTipKeepalive();
  });
}
