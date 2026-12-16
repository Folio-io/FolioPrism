/* ==========================================================================
   FolioPrism（棱阅）—— 双层耐重排批注锚点引擎与译文快照提取
   ========================================================================== */

import { $, $$, dataAttr } from '../core/dom.js';
import { DOM_NON_PROSE_BASE, DOM_NON_PROSE_SELECTOR } from '../renderers/prose.js';

const EXTRA_EXCLUDE =
  '.tts-block-btn, .trans-block, .bi-zh, .pdf-block-trans-btn, .code-copy, ' +
  '.pdf-bar, .pdf-flow-bar, .pdf-flow-page-head, .pdf-flow-loading, .pdf-progress, .pdf-log';

export const ANNO_PROSE_EXCLUDE_SELECTOR = DOM_NON_PROSE_SELECTOR + ', ' + EXTRA_EXCLUDE;
export const ANNO_FLOW_EXCLUDE_SELECTOR = DOM_NON_PROSE_BASE + ', ' + EXTRA_EXCLUDE;

const PROSE_BLOCK_TAG_RE = /^(P|H1|H2|H3|H4|H5|H6|LI|TD|TH|FIGCAPTION|BLOCKQUOTE)$/;
const CONTEXT_LEN = 32;

const asEl = (n) => (!n ? null : n.nodeType === 1 ? n : (n.parentElement || null));
const matchesSel = (el, sel) => (el.matches ? el.matches(sel) : Boolean(el.closest?.(sel)));
const isIn = (node, anc) => Boolean(anc?.contains ? anc.contains(node) : false);
const normWs = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const compactWs = (s) => String(s == null ? '' : s).replace(/\s+/g, '');

function cleanElementText(el) {
  if (!el) return '';
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let out = '';
  while (w.nextNode()) {
    const n = w.currentNode;
    if (!n.parentElement?.closest('.tts-block-btn')) out += n.nodeValue || '';
  }
  return normWs(out);
}

function buildNodeOrderMap(root) {
  const order = new Map();
  if (!root) return order;
  let idx = 0;
  const walk = (n) => { order.set(n, idx++); if (n.nodeType === 1) for (const ch of n.childNodes || []) walk(ch); };
  walk(root);
  return order;
}

function getFlowTextRoots(blockEl) {
  if (!blockEl) return [];
  if (blockEl.classList?.contains('pdf-flow-sent-mode')) return $$('.bi-en .pdf-flow-src-text', blockEl);
  const roots = [];
  for (const ch of blockEl.children || []) {
    if (!ch.classList?.contains('pdf-flow-src')) continue;
    for (const sub of ch.children || []) if (sub.classList?.contains('pdf-flow-src-text')) roots.push(sub);
  }
  return roots;
}

export function collectBlockTextSegments(blockEl, isFlow) {
  const segments = [];
  let pos = 0, fullText = '';
  const excludeSel = isFlow ? ANNO_FLOW_EXCLUDE_SELECTOR : ANNO_PROSE_EXCLUDE_SELECTOR;
  for (const r of isFlow ? getFlowTextRoots(blockEl) : (blockEl ? [blockEl] : [])) {
    const w = document.createTreeWalker(r, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) {
      const n = w.currentNode, val = n.nodeValue || '';
      if (!val || n.parentElement?.closest(excludeSel)) continue;
      segments.push({ node: n, start: pos, end: pos + val.length, text: val });
      pos += val.length;
      fullText += val;
    }
  }
  return { segments, fullText };
}

function isLeafProseBlock(el) {
  if (!el || el.nodeType !== 1 || !PROSE_BLOCK_TAG_RE.test(el.tagName)) return false;
  if (el.closest(ANNO_PROSE_EXCLUDE_SELECTOR)) return false;
  if ((el.tagName === 'LI' || el.tagName === 'BLOCKQUOTE') && el.querySelector('p, ul, ol, blockquote')) return false;
  return !el.querySelector('pre');
}

export function findNearestProseBlock(node) {
  const content = $('#content');
  if (!content) return null;
  for (let cur = asEl(node); cur && cur !== content; cur = cur.parentElement) {
    if (isLeafProseBlock(cur)) return cur;
  }
  return null;
}

export function collectProseBlocksWithSections(root) {
  const container = root || $('#content');
  if (!container) return [];
  const out = [];
  let headingId = '', headingText = '', blockIndex = 0;
  const walk = (el) => {
    for (const ch of el.children || []) {
      if (ch.nodeType !== 1 || matchesSel(ch, ANNO_PROSE_EXCLUDE_SELECTOR) || ch.classList?.contains('pdf-wrap')) continue;
      if (/^H[1-4]$/.test(ch.tagName)) {
        headingId = ch.id || ''; headingText = cleanElementText(ch); blockIndex = 0;
        if (isLeafProseBlock(ch)) out.push({ blockEl: ch, headingId, headingText, blockIndex: blockIndex++ });
      } else if (isLeafProseBlock(ch)) out.push({ blockEl: ch, headingId, headingText, blockIndex: blockIndex++ });
      else walk(ch);
    }
  };
  walk(container);
  return out;
}

function findSectionMetaForBlock(container, blockEl) {
  if (/^H[1-4]$/.test(blockEl.tagName)) return { headingId: blockEl.id || '', headingText: cleanElementText(blockEl), blockIndex: 0 };
  let count = 0;
  const scanRev = (el) => {
    if (el.nodeType !== 1 || matchesSel(el, ANNO_PROSE_EXCLUDE_SELECTOR) || el.classList?.contains('pdf-wrap')) return null;
    if (/^H[1-4]$/.test(el.tagName)) {
      if (isLeafProseBlock(el)) count++;
      return { headingId: el.id || '', headingText: cleanElementText(el), blockIndex: count };
    }
    if (isLeafProseBlock(el)) { count++; return null; }
    const kids = el.children || [];
    for (let i = kids.length - 1; i >= 0; i--) { const hit = scanRev(kids[i]); if (hit) return hit; }
    return null;
  };
  for (let cur = blockEl; cur && cur !== container; cur = cur.parentElement) {
    for (let prev = cur.previousElementSibling; prev; prev = prev.previousElementSibling) {
      const hit = scanRev(prev);
      if (hit) return hit;
    }
  }
  return { headingId: '', headingText: '', blockIndex: count };
}

export function createDocAnchorIndex(root) {
  const container = root || $('#content');
  const pageByNum = new Map(), pageBlocks = new Map(), blockById = new Map(), hydratedPages = new Set();
  const segCache = new WeakMap(), byEl = new Map(), byHeadingId = new Map(), byHeadingText = new Map();
  let flowBlocksCache = null, proseBlocksCache = null;

  const flowPages = container ? $$('.pdf-flow-page', container) : [];
  for (const pageEl of flowPages) {
    const num = Number(dataAttr(pageEl, 'page', 'data-page')) || 0;
    if (num) pageByNum.set(num, pageEl);
    const blks = $$('.pdf-flow-block', pageEl);
    if (!blks.length) continue;
    if (num) { hydratedPages.add(num); pageBlocks.set(num, blks); }
    for (const b of blks) { const bid = dataAttr(b, 'blockId', 'data-block-id'); if (bid) blockById.set(bid, b); }
  }

  const pushMap = (map, k, v) => { let a = map.get(k); if (!a) { a = []; map.set(k, a); } a.push(v); };
  const ensureProse = () => {
    if (proseBlocksCache) return proseBlocksCache;
    proseBlocksCache = container ? collectProseBlocksWithSections(container) : [];
    for (const m of proseBlocksCache) {
      byEl.set(m.blockEl, m);
      pushMap(byHeadingId, m.headingId || '', m);
      if (m.headingText) pushMap(byHeadingText, m.headingText, m);
    }
    return proseBlocksCache;
  };

  const getBlockData = (blockEl, isFlow) => {
    let entry = segCache.get(blockEl);
    if (!entry) { entry = { ...collectBlockTextSegments(blockEl, isFlow), normMap: null, compactMap: null }; segCache.set(blockEl, entry); }
    return entry;
  };

  return {
    container, hasFlow: flowPages.length > 0, pageByNum, pageBlocks, blockById, hydratedPages, segCache, getBlockData,
    get flowBlocks() { return flowBlocksCache || (flowBlocksCache = container ? $$('.pdf-flow-block', container) : []); },
    get proseBlocks() { return ensureProse(); },
    get byEl() { ensureProse(); return byEl; },
    get byHeadingId() { ensureProse(); return byHeadingId; },
    get byHeadingText() { ensureProse(); return byHeadingText; },
  };
}

function locateSegmentPosition(segments, offset, isEnd) {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (offset < seg.end) return { node: seg.node, offset: Math.max(0, offset - seg.start) };
    if (offset === seg.end) {
      return (isEnd || i === segments.length - 1) ? { node: seg.node, offset: seg.text.length } : { node: segments[i + 1].node, offset: 0 };
    }
  }
  const last = segments[segments.length - 1];
  return last ? { node: last.node, offset: last.text.length } : null;
}

export function buildRangeFromOffsets(segments, startOffset, endOffset) {
  const a = locateSegmentPosition(segments, startOffset, false);
  const b = locateSegmentPosition(segments, endOffset, true);
  if (!a || !b) return null;
  try { const r = document.createRange(); r.setStart(a.node, a.offset); r.setEnd(b.node, b.offset); return r; }
  catch (_) { return null; }
}

function resolveBoundaryOffset(blockEl, segments, container, offset, isEnd) {
  const totalLen = segments.length ? segments[segments.length - 1].end : 0;
  for (const seg of segments) if (seg.node === container) return seg.start + Math.max(0, Math.min(offset, seg.text.length));
  if (!isIn(container, blockEl)) return isEnd ? totalLen : 0;

  const orderMap = buildNodeOrderMap(blockEl);
  let targetRef = container;
  if (container.nodeType === 1 && container.childNodes?.length) {
    if (offset >= container.childNodes.length) {
      for (let i = segments.length - 1; i >= 0; i--) if (isIn(segments[i].node, container)) return segments[i].end;
    } else targetRef = container.childNodes[Math.max(0, offset)];
  }
  const refIdx = orderMap.get(targetRef);
  if (refIdx == null) return isEnd ? totalLen : 0;
  if (!isEnd) { for (const seg of segments) if ((orderMap.get(seg.node) || 0) >= refIdx) return seg.start; return totalLen; }
  for (let i = segments.length - 1; i >= 0; i--) if ((orderMap.get(segments[i].node) || 0) <= refIdx) return segments[i].end;
  return 0;
}

export function buildAnchorFromRange(range) {
  const content = $('#content'), startEl = asEl(range?.startContainer), endEl = asEl(range?.endContainer);
  if (!content || !startEl || !endEl) return null;
  if ((startEl !== content && !startEl.closest('#content')) || (endEl !== content && !endEl.closest('#content'))) return null;
  if (startEl.closest('#word-tip') || endEl.closest('#word-tip')) return null;

  const flowBlock = startEl.closest('.pdf-flow-block'), isFlow = Boolean(flowBlock);
  const excl = isFlow ? ANNO_FLOW_EXCLUDE_SELECTOR : ANNO_PROSE_EXCLUDE_SELECTOR;
  if (startEl.closest(excl) || endEl.closest(excl) || (!isFlow && (startEl.closest('.pdf-wrap') || endEl.closest('.pdf-wrap')))) return null;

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
    const srcEl = Array.from(blockEl.children || []).find((c) => c.classList?.contains('pdf-flow-src'));
    anchor.page = pageEl ? (parseInt(dataAttr(pageEl, 'page', 'data-page') || '0', 10) || 0) : 0;
    anchor.blockId = dataAttr(blockEl, 'blockId', 'data-block-id');
    anchor.blockIndex = pageEl ? Math.max(0, $$('.pdf-flow-block', pageEl).indexOf(blockEl)) : 0;
    anchor.blockTag = srcEl ? srcEl.tagName : 'P';
  } else Object.assign(anchor, findSectionMetaForBlock(content, blockEl));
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
    } else { chars.push(str[i]); origStart.push(i); origEnd.push(++i); }
  }
  return { text: chars.join(''), origStart, origEnd };
}

function scoreContext(fullText, start, end, prefix, suffix) {
  let score = 1;
  if (prefix) {
    const before = fullText.slice(Math.max(0, start - prefix.length), start);
    score += before === prefix ? 20 : (compactWs(before) && compactWs(prefix).endsWith(compactWs(before).slice(-12)) ? 8 : 0);
  }
  if (suffix) {
    const after = fullText.slice(end, Math.min(fullText.length, end + suffix.length));
    score += after === suffix ? 20 : (compactWs(after) && compactWs(suffix).startsWith(compactWs(after).slice(0, 12)) ? 8 : 0);
  }
  return score;
}

function scanText(haystack, needle, map, fullText, prefix, suffix, baseScore) {
  let best = null;
  for (let pos = 0; pos <= haystack.length;) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    const start = map ? map.origStart[idx] : idx;
    const end = map ? map.origEnd[idx + needle.length - 1] : idx + needle.length;
    const score = baseScore + scoreContext(fullText, start, end, prefix, suffix);
    if (!best || score > best.score) best = { start, end, score };
    pos = idx + 1;
  }
  return best;
}

function tryMatchInBlock(blockEl, isFlow, item, allowExactOffset, docIndex) {
  const anchor = item?.anchor || {};
  const entry = docIndex ? docIndex.getBlockData(blockEl, isFlow) : { ...collectBlockTextSegments(blockEl, isFlow), normMap: null, compactMap: null };
  const { segments, fullText } = entry;
  if (!segments.length || !fullText) return null;

  if (allowExactOffset && Number.isFinite(anchor.startOffset) && Number.isFinite(anchor.endOffset) && anchor.endOffset > anchor.startOffset && anchor.endOffset <= fullText.length) {
    const slice = fullText.slice(anchor.startOffset, anchor.endOffset);
    if (slice === item.quote || normWs(slice) === normWs(item.quote)) {
      const range = buildRangeFromOffsets(segments, anchor.startOffset, anchor.endOffset);
      if (range) return { range, fallback: false, score: 200 };
    }
  }
  let m = scanText(fullText, item.quote, null, fullText, anchor.prefix, anchor.suffix, 100);
  if (!m) {
    const normNeedle = normWs(item.quote);
    if (normNeedle) {
      entry.normMap ||= buildMappedText(fullText, false);
      m = scanText(entry.normMap.text, normNeedle, entry.normMap, fullText, anchor.prefix, anchor.suffix, 60);
    }
  }
  if (!m) {
    const compactNeedle = compactWs(item.quote);
    if (compactNeedle.length >= 2) {
      entry.compactMap ||= buildMappedText(fullText, true);
      m = scanText(entry.compactMap.text, compactNeedle, entry.compactMap, fullText, anchor.prefix, anchor.suffix, 30);
    }
  }
  const range = m ? buildRangeFromOffsets(segments, m.start, m.end) : null;
  return range ? { range, fallback: true, score: m.score } : null;
}

export function resolveAnnotationRange(item, docIndex) {
  const idx = docIndex || createDocAnchorIndex();
  if (!item?.quote || !idx.container) return { range: null, anchored: false, fallback: false };
  const anchor = item.anchor || {};
  const isFlowDoc = anchor.mode === 'pdf-flow' && idx.hasFlow;

  if (isFlowDoc) {
    const pNum = Number(anchor.page) || 0;
    if (pNum && idx.pageByNum.has(pNum) && !idx.hydratedPages.has(pNum)) {
      return { range: null, anchored: false, fallback: false, pendingLazy: true };
    }
    const pageEl = pNum ? idx.pageByNum.get(pNum) : null;
    const pBlks = pNum ? idx.pageBlocks.get(pNum) : null;
    let blk = null;
    if (anchor.blockId) {
      const byId = idx.blockById.get(anchor.blockId);
      blk = (byId && (!pageEl || byId.parentElement === pageEl || byId.closest?.('.pdf-flow-page') === pageEl))
        ? byId : (pBlks?.find((b) => dataAttr(b, 'blockId', 'data-block-id') === anchor.blockId) || byId || null);
    }
    if (!blk && pBlks && Number.isFinite(anchor.blockIndex)) blk = pBlks[anchor.blockIndex] || null;
    if (blk) {
      const hit = tryMatchInBlock(blk, true, item, true, idx);
      if (hit) return { range: hit.range, anchored: true, fallback: hit.fallback, blockEl: blk };
    }
  } else if (anchor.mode !== 'pdf-flow') {
    let sec = idx.byHeadingId.get(anchor.headingId || '') || [];
    if (!sec.length && anchor.headingText) sec = idx.byHeadingText.get(anchor.headingText) || [];
    const targetIdx = Number.isFinite(anchor.blockIndex) ? anchor.blockIndex : 0;
    const nearby = sec.map((b) => ({ b, dist: Math.abs(b.blockIndex - targetIdx) }))
      .filter((x) => x.dist <= 2).sort((a, b) => a.dist - b.dist);
    for (const c of nearby) {
      const hit = tryMatchInBlock(c.b.blockEl, false, item, c.dist === 0, idx);
      if (hit) return { range: hit.range, anchored: true, fallback: c.dist !== 0 || hit.fallback, blockEl: c.b.blockEl };
    }
  }

  let bestHit = null;
  for (const c of isFlowDoc ? idx.flowBlocks : idx.proseBlocks) {
    const blockEl = isFlowDoc ? c : c.blockEl;
    const hit = tryMatchInBlock(blockEl, isFlowDoc, item, false, idx);
    if (!hit) continue;
    const totalScore = hit.score + (anchor.blockTag && blockEl.tagName === anchor.blockTag ? 2 : 0);
    if (!bestHit || totalScore > bestHit.totalScore) bestHit = { range: hit.range, totalScore, blockEl };
  }
  return bestHit ? { range: bestHit.range, anchored: true, fallback: true, blockEl: bestHit.blockEl } : { range: null, anchored: false, fallback: false };
}

export function captureTranslationSnapshot(range) {
  const el = asEl(range?.startContainer);
  if (!el) return '';
  const biEn = el.closest('.bi-en');
  if (biEn?.nextElementSibling?.classList?.contains('bi-zh')) return cleanElementText(biEn.nextElementSibling);
  const flowBlock = el.closest('.pdf-flow-block');
  if (flowBlock) return cleanElementText($('.pdf-flow-zh', flowBlock));
  const proseBlock = findNearestProseBlock(el);
  if (!proseBlock) return '';
  const inHost = Array.from(proseBlock.children || []).find((c) => c.classList?.contains('trans-block'));
  if (inHost) return cleanElementText(inHost);
  const next = proseBlock.nextElementSibling;
  return next?.classList?.contains('trans-block') ? cleanElementText(next) : '';
}

export function sortAnnotationsInReadingOrder(items, rangeMap) {
  const list = Array.isArray(items) ? items.slice() : [];
  if (list.length <= 1) return list;
  let nodeOrder = null;
  const getOrder = () => (nodeOrder || (nodeOrder = buildNodeOrderMap($('#content'))));
  const getRange = (id) => (!rangeMap ? null : typeof rangeMap.get === 'function' ? rangeMap.get(id) : rangeMap[id]) || null;

  return list.sort((a, b) => {
    const rA = getRange(a?.id), rB = getRange(b?.id);
    if (rA && rB) {
      if (typeof rA.compareBoundaryPoints === 'function' && typeof Range !== 'undefined') {
        try {
          return rA.compareBoundaryPoints(Range.START_TO_START, rB)
            || rA.compareBoundaryPoints(Range.END_TO_END, rB)
            || ((a.createdAt || 0) - (b.createdAt || 0));
        } catch (_) {}
      }
      const ord = getOrder();
      const idxA = ord.get(rA.startContainer), idxB = ord.get(rB.startContainer);
      if (idxA != null && idxB != null) return (idxA - idxB) || ((rA.startOffset || 0) - (rB.startOffset || 0)) || ((a.createdAt || 0) - (b.createdAt || 0));
      return (a.createdAt || 0) - (b.createdAt || 0);
    }
    if (rA || rB) return rA ? -1 : 1;
    const ancA = a?.anchor || {}, ancB = b?.anchor || {};
    return ((ancA.page || 0) - (ancB.page || 0)) || ((ancA.blockIndex || 0) - (ancB.blockIndex || 0))
      || ((ancA.startOffset || 0) - (ancB.startOffset || 0)) || ((a.createdAt || 0) - (b.createdAt || 0));
  });
}
