/* ==========================================================================
   FolioPrism（棱阅）—— 悬停 / 选词翻译浮层（停留 2 秒自动查词 + 语境例句提取）
   ========================================================================== */

import { $, baseName, dirOf } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { api } from '../core/api.js';
import { DOM_NON_PROSE_BASE } from '../renderers/prose.js';

const CONTEXT_BLOCK_SEL = 'p, li, td, th, blockquote, figcaption, h1, h2, h3, h4, .pdf-flow-src-text, .bi-en, .trans-src-text, div';
const CONTEXT_SKIP_CLS = ['tts-block-btn', 'bi-zh', 'trans-block', 'pdf-block-trans-btn'];
const SENT_BOUNDARY_RE = /[.!?。！？;；\n]/;

export const wordTip = { timer: null, hideTimer: null, current: '', context: '', seq: 0, data: null };

function byId(id) {
  if (typeof document === 'undefined') return null;
  if (typeof document.getElementById === 'function') return document.getElementById(id);
  const el = $('#' + id);
  return el && el.id === id ? el : null;
}
function clearPendingHover() { clearTimeout(wordTip.timer); wordTip.timer = null; wordTip.current = ''; }
function resetHideTimer() { clearTimeout(wordTip.hideTimer); wordTip.hideTimer = setTimeout(hideWordTip, 12000); }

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
  clearPendingHover();
  clearTimeout(wordTip.hideTimer);
  wordTip.hideTimer = null;
  wordTip.seq++;
  const tip = $('#word-tip');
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
  if (!el || !el.closest('#content') || el.closest('code') || el.closest(DOM_NON_PROSE_BASE)) return null;
  if (el.closest('.pdf-wrap') && !el.closest('.pdf-flow-src-text, .bi-en')) return null;

  const text = node.nodeValue || '';
  let off = Math.max(0, Math.min(range.startOffset, text.length));
  let start = -1, end = -1, word = '';
  try {
    const locale = typeof actions.localeForText === 'function' ? actions.localeForText(text) : 'en';
    for (const part of new Intl.Segmenter(locale, { granularity: 'word' }).segment(text)) {
      if (part.index <= off && off < part.index + part.segment.length) {
        if (!part.isWordLike) return null;
        start = part.index; end = part.index + part.segment.length; word = part.segment;
        break;
      }
    }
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
  return { word, rect, context: extractSentenceContext(node, start, end) };
}

function showWordTip(data, rect) {
  const tip = $('#word-tip');
  wordTip.data = data;
  $('#wt-word').textContent = data.word || '';
  $('#wt-phonetic').textContent = data.phonetic ? '/' + data.phonetic + '/' : '';
  const defs = $('#wt-defs');
  defs.innerHTML = '';
  const meanings = (data.meanings || []).filter(Boolean);
  for (const m of meanings.length ? meanings : ['没有查到释义']) {
    const d = document.createElement('div');
    d.className = meanings.length ? 'wt-def' : 'wt-loading';
    d.textContent = m;
    defs.appendChild(d);
  }
  const srcLabel = data.source === 'glossary' ? '个人术语表' : data.source === 'youdao' ? '有道词典' : '机器翻译';
  $('#wt-foot').textContent = srcLabel + ' · 悬停 / 选中 2 秒自动查词';
  if (typeof actions.touchVocabLookup === 'function' && typeof actions.hasVocabWord === 'function' && actions.hasVocabWord(data.word)) {
    actions.touchVocabLookup(data.word);
  }
  syncWordTipVocabButton();
  tip.hidden = false;
  if (typeof actions.notifyOnboardingStep === 'function') actions.notifyOnboardingStep('lookup');
  requestAnimationFrame(() => {
    const w = tip.offsetWidth, h = tip.offsetHeight;
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - w / 2, window.innerWidth - w - 8));
    let top = rect.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 8);
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  });
  resetHideTimer();
}

async function lookupWord(text, rect, seq, context) {
  try {
    const dir = state.isWebLocalFile ? '' : dirOf(state.currentFile || '');
    const data = await api('/api/dict', dir ? { word: text, dir } : { word: text });
    if (seq !== wordTip.seq) return;
    wordTip.context = typeof context === 'string' ? context : '';
    showWordTip(data, rect);
  } catch (_) { if (seq === wordTip.seq) hideWordTip(); }
}

export function lookupTextAtRect(text, rect, context) {
  const q = String(text || '').replace(/\s+/g, ' ').trim();
  if (!q) return;
  clearTimeout(wordTip.timer); wordTip.timer = null;
  wordTip.current = q;
  const ctx = typeof context === 'string' ? context : contextFromSelection();
  wordTip.context = ctx;
  const seq = ++wordTip.seq;
  const r = rect && typeof rect.left === 'number'
    ? rect : { left: window.innerWidth / 2 - 40, right: window.innerWidth / 2 + 40, top: 80, bottom: 100, width: 80, height: 20 };
  lookupWord(q, r, seq, ctx);
}

function scheduleWord(text, rect, context) {
  if (!text || state.selectionBarOpen || (wordTip.current === text && wordTip.timer)) return;
  clearTimeout(wordTip.timer);
  wordTip.current = text;
  wordTip.context = typeof context === 'string' ? context : '';
  const seq = ++wordTip.seq;
  wordTip.timer = setTimeout(() => {
    wordTip.timer = null;
    if (!state.selectionBarOpen) lookupWord(text, rect, seq, wordTip.context);
  }, 2000);
}

export function initWordTip() {
  const content = $('#content');
  content.addEventListener('mousemove', (e) => {
    if (state.selectionBarOpen) { clearPendingHover(); return; }
    const hit = wordAtPoint(e.clientX, e.clientY);
    if (!hit) { clearPendingHover(); return; }
    if (hit.word !== wordTip.current) {
      if (!$('#word-tip').hidden) hideWordTip();
      scheduleWord(hit.word, hit.rect, hit.context);
    }
  });
  content.addEventListener('mouseleave', clearPendingHover);
  content.addEventListener('mouseup', () => {
    if (state.selectionBarOpen) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) return;
    let rect = null;
    try { rect = sel.getRangeAt(0).getBoundingClientRect(); } catch (_) { rect = null; }
    if (!rect || (!rect.width && !rect.height)) return;
    scheduleWord(text, rect, contextFromSelection());
  });
  document.addEventListener('mousedown', (e) => {
    if (!e.target || !e.target.closest || !e.target.closest('#word-tip')) hideWordTip();
  });
  window.addEventListener('scroll', hideWordTip, { passive: true });
  $('#wt-close').addEventListener('click', hideWordTip);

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
      resetHideTimer();
    });
  }
}
