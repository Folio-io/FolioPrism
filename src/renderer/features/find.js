/* ==========================================================================
   FolioPrism（棱阅）—— 文档内查找（Ctrl+F，CSS Custom Highlight API）
   ========================================================================== */

import { byId, onEl, onId, preventEv, toast } from '../core/dom.js';
import { actions } from '../core/state.js';
import { DOM_UI_CHROME_SELECTOR } from '../renderers/prose.js';

const FIND_EXCLUDE_SELECTOR =
  DOM_UI_CHROME_SELECTOR +
  ', .tts-block-btn, .code-copy, .pdf-bar, .pdf-flow-bar, .pdf-flow-page-head, ' +
  '.pdf-flow-loading, .pdf-progress, .pdf-log, .pdf-block-trans-btn, .pdf-bi-tools, ' +
  '.pdf-page-badge, .pdf-scan-banner, .pdf-page-nav, .pdf-modes';

const findState = { ranges: [], index: -1, query: '' };
let findTimer = null, curHl = null;

export function findSupported() {
  return typeof CSS !== 'undefined' && Boolean(CSS?.highlights) && typeof Highlight !== 'undefined';
}

export function clearFind(hideBar) {
  if (findTimer) { clearTimeout(findTimer); findTimer = null; }
  findState.ranges = []; findState.index = -1; findState.query = '';
  if (findSupported()) { CSS.highlights.delete('find-all'); CSS.highlights.delete('find-current'); curHl?.clear?.(); }
  const input = byId('find-input'), count = byId('find-count'), bar = hideBar ? byId('find-bar') : null;
  if (input) input.value = '';
  if (count) count.textContent = '';
  if (bar) bar.hidden = true;
}

export function collectFindRanges(query) {
  const root = byId('content'), q = String(query || '').toLowerCase();
  if (!root || !q) return [];
  const ranges = [], qLen = q.length;
  const canFilterEl = typeof NodeFilter !== 'undefined' && Boolean(NodeFilter.SHOW_ELEMENT && NodeFilter.FILTER_REJECT && NodeFilter.FILTER_ACCEPT && NodeFilter.FILTER_SKIP);
  const walker = canFilterEl
    ? document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          if (n.nodeType === 1) return n.matches?.(FIND_EXCLUDE_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
          return n.nodeValue && n.nodeValue.length >= qLen ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
      })
    : document.createTreeWalker(root, typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4);

  for (let node = walker.nextNode(); node && ranges.length < 2000; node = walker.nextNode()) {
    if (node.nodeType !== 3) continue;
    const text = node.nodeValue || '';
    if (text.length < qLen || (!canFilterEl && node.parentElement?.closest?.(FIND_EXCLUDE_SELECTOR))) continue;
    const lower = text.toLowerCase();
    for (let from = 0;;) {
      const at = lower.indexOf(q, from);
      if (at < 0) break;
      const r = document.createRange();
      try { r.setStart(node, at); r.setEnd(node, at + qLen); ranges.push(r); } catch (_) { break; }
      from = at + qLen;
      if (ranges.length >= 2000) break;
    }
  }
  return ranges;
}

function paintFindCurrent() {
  if (!findSupported()) return;
  const cur = findState.ranges[findState.index];
  if (!cur) { CSS.highlights.delete('find-current'); curHl?.clear?.(); return; }
  if (typeof Highlight.prototype?.clear === 'function' && typeof Highlight.prototype?.add === 'function') {
    curHl ||= new Highlight();
    curHl.clear(); curHl.add(cur);
    if (!CSS.highlights.has('find-current')) CSS.highlights.set('find-current', curHl);
  } else CSS.highlights.set('find-current', new Highlight(cur));
}

function paintFindAll() {
  if (!findSupported()) return;
  if (!findState.ranges.length) { CSS.highlights.delete('find-all'); CSS.highlights.delete('find-current'); curHl?.clear?.(); return; }
  CSS.highlights.set('find-all', new Highlight(...findState.ranges));
  paintFindCurrent();
}

function updateFindCount() {
  const el = byId('find-count');
  if (el) el.textContent = findState.ranges.length ? (findState.index + 1) + '/' + findState.ranges.length : '0/0';
}

function scrollToFindRange(r) {
  if (!r) return;
  const host = r.startContainer?.nodeType === 1 ? r.startContainer : r.startContainer?.parentElement;
  if (host?.closest?.('.pdf-pages-scroller')) {
    host.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    return;
  }
  const top = Math.max(0, window.scrollY + r.getBoundingClientRect().top - window.innerHeight * 0.35);
  if (Math.abs(top - (window.scrollY || 0)) > (window.innerHeight || 800) * 0.5) actions.pushJumpPoint?.('文档查找');
  window.scrollTo({ top, behavior: 'smooth' });
}

export function jumpFind(delta) {
  const n = findState.ranges.length;
  if (!n) return;
  findState.index = (findState.index + delta + n) % n;
  paintFindCurrent();
  updateFindCount();
  scrollToFindRange(findState.ranges[findState.index]);
}

export function runFind(query) {
  findState.query = String(query || '');
  findState.ranges = collectFindRanges(findState.query);
  findState.index = findState.ranges.length ? 0 : -1;
  paintFindAll();
  updateFindCount();
  if (findState.index >= 0) scrollToFindRange(findState.ranges[0]);
}

export function openFind() {
  if (!findSupported()) { toast('当前 Electron 版本不支持文档内高亮查找', 'err'); return; }
  const bar = byId('find-bar'), input = byId('find-input');
  if (!bar || !input) return;
  bar.hidden = false;
  input.focus(); input.select();
  if (input.value.trim()) runFind(input.value.trim());
}

export function closeFind() { clearFind(true); }

export function initFind() {
  const bar = byId('find-bar'), input = byId('find-input');
  if (!bar || !input) return;
  onEl(input, 'input', () => { clearTimeout(findTimer); findTimer = setTimeout(() => { findTimer = null; runFind(input.value.trim()); }, 120); });
  onId('find-prev', 'click', () => jumpFind(-1));
  onId('find-next', 'click', () => jumpFind(1));
  onId('find-close', 'click', closeFind);
  onEl(document, 'keydown', (e) => {
    const k = String(e.key || '');
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'f') { preventEv(e); openFind(); return; }
    if (k === 'F3' || (k === 'Enter' && e.target === input && !bar.hidden)) {
      preventEv(e);
      if (bar.hidden) { openFind(); return; }
      const q = input.value.trim();
      if (findTimer && q !== findState.query) { clearTimeout(findTimer); findTimer = null; runFind(q); }
      else jumpFind(e.shiftKey ? -1 : 1);
      return;
    }
    if (k === 'Escape' && !bar.hidden) { preventEv(e); closeFind(); }
  });
}
