/* ==========================================================================
   FolioPrism（棱阅）—— 双层耐重排批注锚点引擎与译文快照提取
   ========================================================================== */

import { $, $$ } from '../core/dom.js';
import { DOM_NON_PROSE_BASE, DOM_NON_PROSE_SELECTOR } from '../renderers/prose.js';

const EXTRA_EXCLUDE =
  '.tts-block-btn, .trans-block, .bi-zh, .pdf-block-trans-btn, .code-copy, ' +
  '.pdf-bar, .pdf-flow-bar, .pdf-flow-page-head, .pdf-flow-loading, .pdf-progress, .pdf-log';

export const ANNO_PROSE_EXCLUDE_SELECTOR = DOM_NON_PROSE_SELECTOR + ', ' + EXTRA_EXCLUDE;
export const ANNO_FLOW_EXCLUDE_SELECTOR = DOM_NON_PROSE_BASE + ', ' + EXTRA_EXCLUDE;

const PROSE_BLOCK_TAG_RE = /^(P|H1|H2|H3|H4|H5|H6|LI|TD|TH|FIGCAPTION|BLOCKQUOTE)$/;
const CONTEXT_LEN = 32;

const asEl = (n) => (!n ? null : n.nodeType === 1 ? n : nodeParent(n));
const nodeParent = (n) => n.parentElement || null;
const getData = (el, key, attr) => (el && el.dataset && el.dataset[key]) || (el && el.getAttribute && el.getAttribute(attr)) || '';
const normWs = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const compactWs = (s) => String(s == null ? '' : s).replace(/\s+/g, '');

function isDescendantOrSelf(node, ancestor) {
  for (let cur = node; cur; cur = cur.parentNode) if (cur === ancestor) return true;
  return false;
}
function cleanElementText(el) {
  if (!el) return '';
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let out = '';
  while (walker.nextNode()) {
    const n = walker.currentNode;
    if (!(n.parentElement && n.parentElement.closest('.tts-block-btn'))) out += n.nodeValue || '';
  }
  return out.replace(/\s+/g, ' ').trim();
}
function buildNodeOrderMap(root) {
  const order = new Map();
  if (!root) return order;
  let idx = 0;
  const walk = (n) => { order.set(n, idx++); if (n.nodeType === 1) for (const ch of Array.from(n.childNodes || [])) walk(ch); };
  walk(root);
  return order;
}

function getFlowTextRoots(blockEl) {
  if (!blockEl) return [];
  if (blockEl.classList && blockEl.classList.contains('pdf-flow-sent-mode')) {
    return $$('.bi-en .pdf-flow-src-text', blockEl);
  }
  const roots = [];
  for (const ch of Array.from(blockEl.children || [])) {
    if (ch.classList && ch.classList.contains('pdf-flow-src')) {
      for (const sub of Array.from(ch.children || [])) {
        if (sub.classList && sub.classList.contains('pdf-flow-src-text')) roots.push(sub);
      }
    }
  }
  return roots;
}

export function collectBlockTextSegments(blockEl, isFlow) {
  const segments = [];
  let pos = 0;
  const excludeSel = isFlow ? ANNO_FLOW_EXCLUDE_SELECTOR : ANNO_PROSE_EXCLUDE_SELECTOR;
  const roots = isFlow ? getFlowTextRoots(blockEl) : (blockEl ? [blockEl] : []);
  for (const r of roots) {
    const walker = document.createTreeWalker(r, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const n = walker.currentNode;
      const val = n.nodeValue || '';
      if (!val || (n.parentElement && n.parentElement.closest(excludeSel))) continue;
      segments.push({ node: n, start: pos, end: pos + val.length, text: val });
      pos += val.length;
    }
  }
  return { segments, fullText: segments.map((s) => s.text).join('') };
}

function isLeafProseBlock(el) {
  if (!el || el.nodeType !== 1 || !PROSE_BLOCK_TAG_RE.test(el.tagName)) return false;
  if (el.closest(ANNO_PROSE_EXCLUDE_SELECTOR)) return false;
  if ((el.tagName === 'LI' || el.tagName === 'BLOCKQUOTE') && el.querySelector('p, ul, ol, blockquote')) return false;
  return !el.querySelector('pre');
}

export function collectProseBlocksWithSections(root) {
  const container = root || $('#content');
  if (!container) return [];
  const out = [];
  let headingId = '';
  let headingText = '';
  let blockIndex = 0;
  const walk = (el) => {
    for (const ch of Array.from(el.children || [])) {
      if (ch.nodeType !== 1) continue;
      if (ch.matches ? ch.matches(ANNO_PROSE_EXCLUDE_SELECTOR) : (ch.closest && ch.closest(ANNO_PROSE_EXCLUDE_SELECTOR))) continue;
      if (ch.classList && ch.classList.contains('pdf-wrap')) continue;
      if (/^H[1-4]$/.test(ch.tagName)) {
        headingId = ch.id || '';
        headingText = cleanElementText(ch);
        blockIndex = 0;
        if (isLeafProseBlock(ch)) out.push({ blockEl: ch, headingId, headingText, blockIndex: blockIndex++ });
        continue;
      }
      if (isLeafProseBlock(ch)) out.push({ blockEl: ch, headingId, headingText, blockIndex: blockIndex++ });
      else walk(ch);
    }
  };
  walk(container);
  return out;
}

function findNearestProseBlock(node) {
  const content = $('#content');
  if (!content) return null;
  for (let cur = asEl(node); cur && cur !== content; cur = cur.parentElement) {
    if (isLeafProseBlock(cur)) return cur;
  }
  return null;
}

function locateSegmentPosition(segments, offset, isEnd) {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (offset < seg.end) return { node: seg.node, offset: Math.max(0, offset - seg.start) };
    if (offset === seg.end) {
      return (isEnd || i === segments.length - 1)
        ? { node: seg.node, offset: seg.text.length }
        : { node: segments[i + 1].node, offset: 0 };
    }
  }
  const last = segments[segments.length - 1];
  return last ? { node: last.node, offset: last.text.length } : null;
}

export function buildRangeFromOffsets(segments, startOffset, endOffset) {
  const a = locateSegmentPosition(segments, startOffset, false);
  const b = locateSegmentPosition(segments, endOffset, true);
  if (!a || !b) return null;
  try {
    const r = document.createRange();
    r.setStart(a.node, a.offset);
    r.setEnd(b.node, b.offset);
    return r;
  } catch (_) {
    return null;
  }
}

function resolveBoundaryOffset(blockEl, segments, container, offset, isEnd) {
  const totalLen = segments.length ? segments[segments.length - 1].end : 0;
  for (const seg of segments) {
    if (seg.node === container) return seg.start + Math.max(0, Math.min(offset, seg.text.length));
  }
  if (!isDescendantOrSelf(container, blockEl)) return isEnd ? totalLen : 0;

  const orderMap = buildNodeOrderMap(blockEl);
  let targetRef = container;
  if (container.nodeType === 1 && container.childNodes && container.childNodes.length) {
    if (offset >= container.childNodes.length) {
      let lastSeg = null;
      for (const seg of segments) if (isDescendantOrSelf(seg.node, container)) lastSeg = seg;
      if (lastSeg) return lastSeg.end;
    } else {
      targetRef = container.childNodes[Math.max(0, offset)];
    }
  }
  const refIdx = orderMap.get(targetRef);
  if (refIdx == null) return isEnd ? totalLen : 0;
  if (!isEnd) {
    for (const seg of segments) if ((orderMap.get(seg.node) || 0) >= refIdx) return seg.start;
    return totalLen;
  }
  for (let i = segments.length - 1; i >= 0; i--) {
    if ((orderMap.get(segments[i].node) || 0) <= refIdx) return segments[i].end;
  }
  return 0;
}

export function buildAnchorFromRange(range) {
  if (!range || !range.startContainer || !range.endContainer) return null;
  const content = $('#content');
  const startEl = asEl(range.startContainer);
  const endEl = asEl(range.endContainer);
  if (!content || !startEl || !endEl) return null;
  if (startEl !== content && !startEl.closest('#content')) return null;
  if (endEl !== content && !endEl.closest('#content')) return null;
  if (startEl.closest('#word-tip') || endEl.closest('#word-tip')) return null;

  const flowBlock = startEl.closest('.pdf-flow-block');
  const isFlow = Boolean(flowBlock);
  if (isFlow && (startEl.closest(ANNO_FLOW_EXCLUDE_SELECTOR) || endEl.closest(ANNO_FLOW_EXCLUDE_SELECTOR))) return null;
  if (!isFlow && (
    startEl.closest('.pdf-wrap') || endEl.closest('.pdf-wrap') ||
    startEl.closest(ANNO_PROSE_EXCLUDE_SELECTOR) || endEl.closest(ANNO_PROSE_EXCLUDE_SELECTOR)
  )) return null;

  const blockEl = isFlow ? flowBlock : findNearestProseBlock(startEl);
  if (!blockEl) return null;

  const { segments, fullText } = collectBlockTextSegments(blockEl, isFlow);
  if (!segments.length || !fullText) return null;

  let startOffset = resolveBoundaryOffset(blockEl, segments, range.startContainer, range.startOffset || 0, false);
  let endOffset = resolveBoundaryOffset(blockEl, segments, range.endContainer, range.endOffset || 0, true);
  while (startOffset < endOffset && /\s/.test(fullText[startOffset])) startOffset++;
  while (endOffset > startOffset && /\s/.test(fullText[endOffset - 1])) endOffset--;
  if (endOffset <= startOffset) return null;

  const quote = fullText.slice(startOffset, endOffset);
  if (!quote.trim()) return null;

  const anchor = {
    mode: isFlow ? 'pdf-flow' : 'prose', page: 0, blockId: '', headingId: '', headingText: '',
    blockTag: blockEl.tagName || 'P', blockIndex: 0, startOffset, endOffset,
    prefix: fullText.slice(Math.max(0, startOffset - CONTEXT_LEN), startOffset),
    suffix: fullText.slice(endOffset, Math.min(fullText.length, endOffset + CONTEXT_LEN)),
  };
  if (isFlow) {
    const pageEl = blockEl.closest('.pdf-flow-page');
    const srcEl = Array.from(blockEl.children || []).find((c) => c.classList && c.classList.contains('pdf-flow-src'));
    anchor.page = pageEl ? (parseInt(getData(pageEl, 'page', 'data-page') || '0', 10) || 0) : 0;
    anchor.blockId = getData(blockEl, 'blockId', 'data-block-id');
    anchor.blockIndex = pageEl ? Math.max(0, $$('.pdf-flow-block', pageEl).indexOf(blockEl)) : 0;
    anchor.blockTag = srcEl ? srcEl.tagName : 'P';
  } else {
    const meta = collectProseBlocksWithSections(content).find((b) => b.blockEl === blockEl);
    if (meta) Object.assign(anchor, { headingId: meta.headingId, headingText: meta.headingText, blockIndex: meta.blockIndex });
  }
  return { quote, range: buildRangeFromOffsets(segments, startOffset, endOffset), blockEl, anchor };
}

function buildMappedText(str, stripAll) {
  const chars = [], origStart = [], origEnd = [];
  let i = 0;
  if (!stripAll) while (i < str.length && /\s/.test(str[i])) i++;
  while (i < str.length) {
    if (/\s/.test(str[i])) {
      const s = i;
      while (i < str.length && /\s/.test(str[i])) i++;
      if (!stripAll && i < str.length) { chars.push(' '); origStart.push(s); origEnd.push(i); }
    } else {
      chars.push(str[i]); origStart.push(i); origEnd.push(++i);
    }
  }
  return { text: chars.join(''), origStart, origEnd };
}

function scoreContext(fullText, start, end, prefix, suffix) {
  let score = 1;
  if (prefix) {
    const before = fullText.slice(Math.max(0, start - prefix.length), start);
    if (before === prefix) score += 20;
    else if (compactWs(before) && compactWs(prefix).endsWith(compactWs(before).slice(-12))) score += 8;
  }
  if (suffix) {
    const after = fullText.slice(end, Math.min(fullText.length, end + suffix.length));
    if (after === suffix) score += 20;
    else if (compactWs(after) && compactWs(suffix).startsWith(compactWs(after).slice(0, 12))) score += 8;
  }
  return score;
}

function scanMapped(map, needle, fullText, prefix, suffix, baseScore) {
  let best = null;
  for (let pos = 0; pos <= map.text.length;) {
    const idx = map.text.indexOf(needle, pos);
    if (idx < 0) break;
    const start = map.origStart[idx];
    const end = map.origEnd[idx + needle.length - 1];
    const score = baseScore + scoreContext(fullText, start, end, prefix, suffix);
    if (!best || score > best.score) best = { start, end, score };
    pos = idx + 1;
  }
  return best;
}

function findMatchesInText(fullText, quote, prefix, suffix) {
  if (!fullText || !quote) return null;
  let best = null;
  for (let from = 0; from <= fullText.length;) {
    const idx = fullText.indexOf(quote, from);
    if (idx < 0) break;
    const end = idx + quote.length;
    const score = 100 + scoreContext(fullText, idx, end, prefix, suffix);
    if (!best || score > best.score) best = { start: idx, end, score };
    from = idx + 1;
  }
  if (best) return best;
  const normNeedle = normWs(quote);
  if (normNeedle) {
    best = scanMapped(buildMappedText(fullText, false), normNeedle, fullText, prefix, suffix, 60);
    if (best) return best;
  }
  const compactNeedle = compactWs(quote);
  return compactNeedle.length >= 2
    ? scanMapped(buildMappedText(fullText, true), compactNeedle, fullText, prefix, suffix, 30)
    : null;
}

function tryMatchInBlock(blockEl, isFlow, item, allowExactOffset) {
  const anchor = (item && item.anchor) || {};
  const { segments, fullText } = collectBlockTextSegments(blockEl, isFlow);
  if (!segments.length || !fullText) return null;

  if (
    allowExactOffset && Number.isFinite(anchor.startOffset) && Number.isFinite(anchor.endOffset) &&
    anchor.endOffset > anchor.startOffset && anchor.endOffset <= fullText.length
  ) {
    const slice = fullText.slice(anchor.startOffset, anchor.endOffset);
    if (slice === item.quote || normWs(slice) === normWs(item.quote)) {
      const range = buildRangeFromOffsets(segments, anchor.startOffset, anchor.endOffset);
      if (range) return { range, fallback: false, score: 200 };
    }
  }
  const m = findMatchesInText(fullText, item.quote, anchor.prefix, anchor.suffix);
  if (!m) return null;
  const range = buildRangeFromOffsets(segments, m.start, m.end);
  return range ? { range, fallback: true, score: m.score } : null;
}

export function resolveAnnotationRange(item) {
  const content = $('#content');
  if (!item || !item.quote || !content) return { range: null, anchored: false, fallback: false };
  const anchor = item.anchor || {};
  const flowPages = $$('.pdf-flow-page', content);

  if (anchor.mode === 'pdf-flow' && flowPages.length) {
    const pageEl = anchor.page ? flowPages.find((p) => Number(getData(p, 'page', 'data-page')) === Number(anchor.page)) : null;
    let blk = pageEl && anchor.blockId
      ? $$('.pdf-flow-block', pageEl).find((b) => getData(b, 'blockId', 'data-block-id') === anchor.blockId) || null
      : null;
    if (!blk && anchor.blockId) blk = $$('.pdf-flow-block', content).find((b) => getData(b, 'blockId', 'data-block-id') === anchor.blockId) || null;
    if (!blk && pageEl && Number.isFinite(anchor.blockIndex)) blk = $$('.pdf-flow-block', pageEl)[anchor.blockIndex] || null;
    if (blk) {
      const hit = tryMatchInBlock(blk, true, item, true);
      if (hit) return { range: hit.range, anchored: true, fallback: hit.fallback };
    }
  } else if (anchor.mode !== 'pdf-flow') {
    const all = collectProseBlocksWithSections(content);
    let sec = all.filter((b) => b.headingId === (anchor.headingId || ''));
    if (!sec.length && anchor.headingText) sec = all.filter((b) => b.headingText === anchor.headingText);
    const targetIdx = Number.isFinite(anchor.blockIndex) ? anchor.blockIndex : 0;
    const nearby = sec.map((b) => ({ b, dist: Math.abs(b.blockIndex - targetIdx) }))
      .filter((x) => x.dist <= 2).sort((a, b) => a.dist - b.dist);
    for (const c of nearby) {
      const hit = tryMatchInBlock(c.b.blockEl, false, item, c.dist === 0);
      if (hit) return { range: hit.range, anchored: true, fallback: c.dist !== 0 || hit.fallback };
    }
  }

  const candidates = (anchor.mode === 'pdf-flow' && flowPages.length)
    ? $$('.pdf-flow-block', content).map((blockEl) => ({ blockEl, isFlow: true }))
    : collectProseBlocksWithSections(content).map((b) => ({ blockEl: b.blockEl, isFlow: false }));

  let bestHit = null;
  for (const c of candidates) {
    const hit = tryMatchInBlock(c.blockEl, c.isFlow, item, false);
    if (!hit) continue;
    const totalScore = hit.score + (anchor.blockTag && c.blockEl.tagName === anchor.blockTag ? 2 : 0);
    if (!bestHit || totalScore > bestHit.totalScore) bestHit = { range: hit.range, totalScore };
  }
  return bestHit ? { range: bestHit.range, anchored: true, fallback: true } : { range: null, anchored: false, fallback: false };
}

export function captureTranslationSnapshot(range) {
  const el = range && range.startContainer ? asEl(range.startContainer) : null;
  if (!el) return '';
  const biEn = el.closest('.bi-en');
  if (biEn && biEn.nextElementSibling && biEn.nextElementSibling.classList && biEn.nextElementSibling.classList.contains('bi-zh')) {
    return cleanElementText(biEn.nextElementSibling);
  }
  const flowBlock = el.closest('.pdf-flow-block');
  if (flowBlock) return cleanElementText($('.pdf-flow-zh', flowBlock));
  const proseBlock = findNearestProseBlock(el);
  if (!proseBlock) return '';
  const inHost = Array.from(proseBlock.children || []).find((c) => c.classList && c.classList.contains('trans-block'));
  if (inHost) return cleanElementText(inHost);
  const next = proseBlock.nextElementSibling;
  return (next && next.classList && next.classList.contains('trans-block')) ? cleanElementText(next) : '';
}
function getMappedRange(rangeMap, id) {
  if (!rangeMap) return null;
  return typeof rangeMap.get === 'function' ? (rangeMap.get(id) || null)
    : (Object.prototype.hasOwnProperty.call(rangeMap, id) ? rangeMap[id] : null);
}

export function sortAnnotationsInReadingOrder(items, rangeMap) {
  const list = Array.isArray(items) ? items.slice() : [];
  if (list.length <= 1) return list;
  const nodeOrder = buildNodeOrderMap($('#content'));

  return list.sort((a, b) => {
    const rA = getMappedRange(rangeMap, a && a.id);
    const rB = getMappedRange(rangeMap, b && b.id);
    if (rA && rB) {
      if (typeof rA.compareBoundaryPoints === 'function' && typeof Range !== 'undefined') {
        try {
          const cmp = rA.compareBoundaryPoints(Range.START_TO_START, rB);
          if (cmp !== 0) return cmp;
          const endCmp = rA.compareBoundaryPoints(Range.END_TO_END, rB);
          if (endCmp !== 0) return endCmp;
        } catch (_) { /* fallback below */ }
      }
      const idxA = nodeOrder.get(rA.startContainer);
      const idxB = nodeOrder.get(rB.startContainer);
      if (idxA != null && idxB != null) {
        if (idxA !== idxB) return idxA - idxB;
        if ((rA.startOffset || 0) !== (rB.startOffset || 0)) return (rA.startOffset || 0) - (rB.startOffset || 0);
      }
      return (a.createdAt || 0) - (b.createdAt || 0);
    }
    if (rA && !rB) return -1;
    if (!rA && rB) return 1;
    const ancA = (a && a.anchor) || {};
    const ancB = (b && b.anchor) || {};
    return ((ancA.page || 0) - (ancB.page || 0)) || ((ancA.blockIndex || 0) - (ancB.blockIndex || 0)) ||
      ((ancA.startOffset || 0) - (ancB.startOffset || 0)) || ((a.createdAt || 0) - (b.createdAt || 0));
  });
}
