/* ==========================================================================
   FolioPrism（棱阅）—— 双层耐重排批注锚点引擎与译文快照提取
   ========================================================================== */

import { $, $$, dataAttr } from '../core/dom.js';
import { DOM_NON_PROSE_BASE, DOM_NON_PROSE_SELECTOR } from '../renderers/prose.js';

const EXTRA_EXCLUDE = '.tts-block-btn, .trans-block, .bi-zh, .pdf-block-trans-btn, .code-copy, .pdf-bar, .pdf-flow-bar, .pdf-flow-page-head, .pdf-flow-loading, .pdf-progress, .pdf-log, .pdf-bi-tools, .pdf-page-badge, .pdf-scan-banner';
export const ANNO_PROSE_EXCLUDE_SELECTOR = DOM_NON_PROSE_SELECTOR + ', ' + EXTRA_EXCLUDE;
export const ANNO_FLOW_EXCLUDE_SELECTOR = DOM_NON_PROSE_BASE + ', ' + EXTRA_EXCLUDE;
const PROSE_TAG_RE = /^(P|H[1-6]|LI|TD|TH|FIGCAPTION|BLOCKQUOTE)$/;
const CONTEXT_LEN = 32;

const asEl = (n) => (!n ? null : n.nodeType === 1 ? n : (n.parentElement || null));
const matchesSel = (el, sel) => (el.matches ? el.matches(sel) : Boolean(el.closest?.(sel)));
const normWs = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const compactWs = (s) => String(s ?? '').replace(/\s+/g, '');

function cleanElementText(el) {
  if (!el) return '';
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let out = '';
  while (w.nextNode()) if (!w.currentNode.parentElement?.closest('.tts-block-btn')) out += w.currentNode.nodeValue || '';
  return normWs(out);
}

function getFlowTextRoots(blockEl) {
  if (!blockEl) return [];
  if (blockEl.classList?.contains('pdf-text-block')) return [blockEl];
  if (blockEl.classList?.contains('pdf-flow-sent-mode')) return $$('.bi-en .pdf-flow-src-text', blockEl);
  const roots = [];
  for (const ch of blockEl.children || []) {
    if (!ch.classList?.contains('pdf-flow-src')) continue;
    for (const sub of ch.children || []) if (sub.classList?.contains('pdf-flow-src-text')) roots.push(sub);
  }
  return roots;
}

export function collectBlockTextSegments(blockEl, isFlow) {
  const segments = [], excludeSel = isFlow ? ANNO_FLOW_EXCLUDE_SELECTOR : ANNO_PROSE_EXCLUDE_SELECTOR;
  let pos = 0, fullText = '';
  for (const r of isFlow ? getFlowTextRoots(blockEl) : (blockEl ? [blockEl] : [])) {
    const w = document.createTreeWalker(r, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) {
      const n = w.currentNode, val = n.nodeValue || '';
      if (!val || n.parentElement?.closest(excludeSel)) continue;
      segments.push({ node: n, start: pos, end: pos + val.length, text: val });
      pos += val.length; fullText += val;
    }
  }
  return { segments, fullText };
}

function isLeafProseBlock(el) {
  return Boolean(el?.nodeType === 1 && PROSE_TAG_RE.test(el.tagName) && !el.closest(ANNO_PROSE_EXCLUDE_SELECTOR) &&
    !((el.tagName === 'LI' || el.tagName === 'BLOCKQUOTE') && el.querySelector('p, ul, ol, blockquote')) && !el.querySelector('pre'));
}

export function findNearestProseBlock(node) {
  const content = $('#content');
  if (!content) return null;
  for (let cur = asEl(node); cur && cur !== content; cur = cur.parentElement) if (isLeafProseBlock(cur)) return cur;
  return null;
}

export function collectProseBlocksWithSections(root) {
  const container = root || $('#content'), out = [];
  if (!container) return out;
  let headingId = '', headingText = '', blockIndex = 0;
  const walk = (el) => {
    for (const ch of el.children || []) {
      if (ch.nodeType !== 1 || matchesSel(ch, ANNO_PROSE_EXCLUDE_SELECTOR) || ch.classList?.contains('pdf-wrap')) continue;
      if (/^H[1-4]$/.test(ch.tagName)) { headingId = ch.id || ''; headingText = cleanElementText(ch); blockIndex = 0; }
      if (isLeafProseBlock(ch)) out.push({ blockEl: ch, headingId, headingText, blockIndex: blockIndex++ });
      else if (!/^H[1-4]$/.test(ch.tagName)) walk(ch);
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
    if (/^H[1-4]$/.test(el.tagName)) { if (isLeafProseBlock(el)) count++; return { headingId: el.id || '', headingText: cleanElementText(el), blockIndex: count }; }
    if (isLeafProseBlock(el)) { count++; return null; }
    for (let i = (el.children || []).length - 1; i >= 0; i--) { const h = scanRev(el.children[i]); if (h) return h; }
    return null;
  };
  for (let cur = blockEl; cur && cur !== container; cur = cur.parentElement) {
    for (let prev = cur.previousElementSibling; prev; prev = prev.previousElementSibling) { const h = scanRev(prev); if (h) return h; }
  }
  return { headingId: '', headingText: '', blockIndex: count };
}

export function createDocAnchorIndex(root) {
  const container = root || $('#content');
  const pageByNum = new Map(), pageBlocks = new Map(), blockById = new Map(), hydratedPages = new Set();
  const segCache = new WeakMap(), byEl = new Map(), byHeadingId = new Map(), byHeadingText = new Map();
  let flowBlocksCache = null, proseBlocksCache = null;

  const flowRootEl = container ? container.querySelector('#pdf-flow') : null;
  const flowPages = container && (!flowRootEl || !flowRootEl.hidden) ? $$('.pdf-flow-page', container) : [];
  const viewerRootEl = container ? container.querySelector('#pdf-viewer') : null;
  const nativePages = !flowPages.length && container && viewerRootEl && !viewerRootEl.hidden ? $$('.pdf-page-slot', viewerRootEl) : [];
  const pdfPages = flowPages.length ? flowPages : nativePages;
  const blockSel = flowPages.length ? '.pdf-flow-block' : '.pdf-text-block';
  for (const pageEl of pdfPages) {
    const num = Number(dataAttr(pageEl, 'page', 'data-page')) || 0;
    if (num) pageByNum.set(num, pageEl);
    const blks = $$(blockSel, pageEl);
    if (!blks.length) continue;
    if (num) { hydratedPages.add(num); pageBlocks.set(num, blks); }
    for (const b of blks) { const bid = dataAttr(b, 'blockId', 'data-block-id'); if (bid) blockById.set(bid, b); }
  }

  const pushMap = (map, k, v) => { let a = map.get(k); if (!a) map.set(k, (a = [])); a.push(v); };
  const ensureProse = () => {
    if (proseBlocksCache) return proseBlocksCache;
    proseBlocksCache = container ? collectProseBlocksWithSections(container) : [];
    for (const m of proseBlocksCache) {
      byEl.set(m.blockEl, m); pushMap(byHeadingId, m.headingId || '', m);
      if (m.headingText) pushMap(byHeadingText, m.headingText, m);
    }
    return proseBlocksCache;
  };
  const getBlockData = (blockEl, isFlow) => {
    let e = segCache.get(blockEl);
    if (!e) segCache.set(blockEl, (e = { ...collectBlockTextSegments(blockEl, isFlow), normMap: null, compactMap: null }));
    return e;
  };
  return {
    container, hasFlow: pdfPages.length > 0, pageByNum, pageBlocks, blockById, hydratedPages, segCache, getBlockData,
    get flowBlocks() { return flowBlocksCache || (flowBlocksCache = container ? $$(blockSel, flowPages.length ? container : (viewerRootEl || container)) : []); },
    get proseBlocks() { return ensureProse(); },
    get byEl() { ensureProse(); return byEl; },
    get byHeadingId() { ensureProse(); return byHeadingId; },
    get byHeadingText() { ensureProse(); return byHeadingText; },
  };
}

function locateSegPos(segments, offset, isEnd) {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (offset < s.end) return { node: s.node, offset: Math.max(0, offset - s.start) };
    if (offset === s.end) return (isEnd || i === segments.length - 1) ? { node: s.node, offset: s.text.length } : { node: segments[i + 1].node, offset: 0 };
  }
  const last = segments[segments.length - 1];
  return last ? { node: last.node, offset: last.text.length } : null;
}

export function buildRangeFromOffsets(segments, startOffset, endOffset) {
  const a = locateSegPos(segments, startOffset, false), b = locateSegPos(segments, endOffset, true);
  if (!a || !b) return null;
  try { const r = document.createRange(); r.setStart(a.node, a.offset); r.setEnd(b.node, b.offset); return r; } catch (_) { return null; }
}

function buildNodeOrderMap(root) {
  const order = new Map();
  if (!root) return order;
  let idx = 0;
  const walk = (n) => { order.set(n, idx++); if (n.nodeType === 1) for (const ch of n.childNodes || []) walk(ch); };
  walk(root);
  return order;
}

function resolveBoundaryOffset(blockEl, segments, container, offset, isEnd) {
  const totalLen = segments.length ? segments[segments.length - 1].end : 0;
  for (const s of segments) if (s.node === container) return s.start + Math.max(0, Math.min(offset, s.text.length));
  if (!blockEl?.contains?.(container)) return isEnd ? totalLen : 0;
  const orderMap = buildNodeOrderMap(blockEl);
  let targetRef = container;
  if (container.nodeType === 1 && container.childNodes?.length) {
    if (offset >= container.childNodes.length) {
      for (let i = segments.length - 1; i >= 0; i--) if (container.contains?.(segments[i].node)) return segments[i].end;
    } else targetRef = container.childNodes[Math.max(0, offset)];
  }
  const refIdx = orderMap.get(targetRef);
  if (refIdx == null) return isEnd ? totalLen : 0;
  if (!isEnd) { for (const s of segments) if ((orderMap.get(s.node) || 0) >= refIdx) return s.start; return totalLen; }
  for (let i = segments.length - 1; i >= 0; i--) if ((orderMap.get(segments[i].node) || 0) <= refIdx) return segments[i].end;
  return 0;
}

export function buildAnchorFromRange(range) {
  const content = $('#content'), startEl = asEl(range?.startContainer), endEl = asEl(range?.endContainer);
  if (!content || !startEl || !endEl) return null;
  if ((startEl !== content && !startEl.closest('#content')) || (endEl !== content && !endEl.closest('#content'))) return null;
  if (startEl.closest('#word-tip') || endEl.closest('#word-tip')) return null;
  const flowBlock = startEl.closest('.pdf-flow-block, .pdf-text-block'), isFlow = Boolean(flowBlock);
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
  const quote = endOffset > startOffset ? fullText.slice(startOffset, endOffset) : '';
  if (!quote.trim()) return null;
  const anchor = {
    mode: isFlow ? 'pdf-flow' : 'prose', page: 0, blockId: '', headingId: '', headingText: '',
    blockTag: blockEl.tagName || 'P', blockIndex: 0, startOffset, endOffset,
    prefix: fullText.slice(Math.max(0, startOffset - CONTEXT_LEN), startOffset),
    suffix: fullText.slice(endOffset, Math.min(fullText.length, endOffset + CONTEXT_LEN)),
  };
  if (isFlow) {
    const isNative = blockEl.classList?.contains('pdf-text-block');
    const pageEl = blockEl.closest(isNative ? '.pdf-page-slot' : '.pdf-flow-page');
    const srcEl = !isNative ? Array.from(blockEl.children || []).find((c) => c.classList?.contains('pdf-flow-src')) : null;
    anchor.page = pageEl ? (parseInt(dataAttr(pageEl, 'page', 'data-page') || '0', 10) || 0) : 0;
    anchor.blockId = dataAttr(blockEl, 'blockId', 'data-block-id');
    anchor.blockIndex = pageEl ? Math.max(0, $$(isNative ? '.pdf-text-block' : '.pdf-flow-block', pageEl).indexOf(blockEl)) : 0;
    anchor.blockTag = isNative ? (dataAttr(blockEl, 'kind', 'data-kind') === 'heading' ? 'H3' : 'P') : (srcEl ? srcEl.tagName : 'P');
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

function scanText(haystack, needle, map, fullText, prefix, suffix, baseScore) {
  let best = null;
  for (let pos = 0; pos <= haystack.length;) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    const start = map ? map.origStart[idx] : idx, end = map ? map.origEnd[idx + needle.length - 1] : idx + needle.length;
    let score = baseScore + 1;
    if (prefix) {
      const b = fullText.slice(Math.max(0, start - prefix.length), start);
      score += b === prefix ? 20 : (compactWs(b) && compactWs(prefix).endsWith(compactWs(b).slice(-12)) ? 8 : 0);
    }
    if (suffix) {
      const a = fullText.slice(end, Math.min(fullText.length, end + suffix.length));
      score += a === suffix ? 20 : (compactWs(a) && compactWs(suffix).startsWith(compactWs(a).slice(0, 12)) ? 8 : 0);
    }
    if (!best || score > best.score) best = { start, end, score };
    pos = idx + 1;
  }
  return best;
}

function tryMatchInBlock(blockEl, isFlow, item, allowExact, docIndex) {
  const anchor = item?.anchor || {};
  const entry = docIndex ? docIndex.getBlockData(blockEl, isFlow) : { ...collectBlockTextSegments(blockEl, isFlow), normMap: null, compactMap: null };
  const { segments, fullText } = entry;
  if (!segments.length || !fullText) return null;
  if (allowExact && Number.isFinite(anchor.startOffset) && Number.isFinite(anchor.endOffset) && anchor.endOffset > anchor.startOffset && anchor.endOffset <= fullText.length) {
    const slice = fullText.slice(anchor.startOffset, anchor.endOffset);
    if (slice === item.quote || normWs(slice) === normWs(item.quote)) {
      const r = buildRangeFromOffsets(segments, anchor.startOffset, anchor.endOffset);
      if (r) return { range: r, fallback: false, score: 200 };
    }
  }
  let m = scanText(fullText, item.quote, null, fullText, anchor.prefix, anchor.suffix, 100);
  if (!m) { const nn = normWs(item.quote); if (nn) { entry.normMap ||= buildMappedText(fullText, false); m = scanText(entry.normMap.text, nn, entry.normMap, fullText, anchor.prefix, anchor.suffix, 60); } }
  if (!m) { const cn = compactWs(item.quote); if (cn.length >= 2) { entry.compactMap ||= buildMappedText(fullText, true); m = scanText(entry.compactMap.text, cn, entry.compactMap, fullText, anchor.prefix, anchor.suffix, 30); } }
  const range = m ? buildRangeFromOffsets(segments, m.start, m.end) : null;
  return range ? { range, fallback: true, score: m.score } : null;
}

export function resolveAnnotationRange(item, docIndex) {
  const idx = docIndex || createDocAnchorIndex();
  if (!item?.quote || !idx.container) return { range: null, anchored: false, fallback: false };
  const anchor = item.anchor || {}, isFlowDoc = anchor.mode === 'pdf-flow' && idx.hasFlow;
  if (isFlowDoc) {
    const pNum = Number(anchor.page) || 0;
    if (pNum && idx.pageByNum.has(pNum) && !idx.hydratedPages.has(pNum)) return { range: null, anchored: false, fallback: false, pendingLazy: true };
    const pageEl = pNum ? idx.pageByNum.get(pNum) : null, pBlks = pNum ? idx.pageBlocks.get(pNum) : null;
    let blk = null;
    if (anchor.blockId) {
      const byId = idx.blockById.get(anchor.blockId);
      blk = (byId && (!pageEl || byId.parentElement === pageEl || byId.closest?.('.pdf-flow-page, .pdf-page-slot') === pageEl))
        ? byId : (pBlks?.find((b) => dataAttr(b, 'blockId', 'data-block-id') === anchor.blockId) || byId || null);
    }
    if (!blk && pBlks && Number.isFinite(anchor.blockIndex)) blk = pBlks[anchor.blockIndex] || null;
    const hit = blk && tryMatchInBlock(blk, true, item, true, idx);
    if (hit) return { range: hit.range, anchored: true, fallback: hit.fallback, blockEl: blk };
  } else if (anchor.mode !== 'pdf-flow') {
    const sec = (idx.byHeadingId.get(anchor.headingId || '')?.length ? idx.byHeadingId.get(anchor.headingId || '') : (anchor.headingText ? idx.byHeadingText.get(anchor.headingText) : null)) || [];
    const targetIdx = Number.isFinite(anchor.blockIndex) ? anchor.blockIndex : 0;
    const near = sec[targetIdx]?.blockIndex === targetIdx
      ? [0, -1, 1, -2, 2].map((d) => ({ b: sec[targetIdx + d], d, dist: Math.abs(d) })).filter((x) => x.b?.blockIndex === targetIdx + x.d)
      : sec.map((b) => ({ b, dist: Math.abs(b.blockIndex - targetIdx) })).filter((x) => x.dist <= 2).sort((a, b) => a.dist - b.dist);
    for (const c of near) {
      const hit = tryMatchInBlock(c.b.blockEl, false, item, c.dist === 0, idx);
      if (hit) return { range: hit.range, anchored: true, fallback: c.dist !== 0 || hit.fallback, blockEl: c.b.blockEl };
    }
  }
  let best = null;
  for (const c of isFlowDoc ? idx.flowBlocks : idx.proseBlocks) {
    const blockEl = isFlowDoc ? c : c.blockEl, hit = tryMatchInBlock(blockEl, isFlowDoc, item, false, idx);
    if (!hit) continue;
    const totalScore = hit.score + (anchor.blockTag && blockEl.tagName === anchor.blockTag ? 2 : 0);
    if (!best || totalScore > best.totalScore) best = { range: hit.range, totalScore, blockEl };
  }
  return best ? { range: best.range, anchored: true, fallback: true, blockEl: best.blockEl } : { range: null, anchored: false, fallback: false };
}

export function captureTranslationSnapshot(range) {
  const el = asEl(range?.startContainer);
  if (!el) return '';
  const biEn = el.closest('.bi-en');
  if (biEn?.nextElementSibling?.classList?.contains('bi-zh')) return cleanElementText(biEn.nextElementSibling);
  const flowBlock = el.closest('.pdf-flow-block');
  if (flowBlock) return cleanElementText($('.pdf-flow-zh', flowBlock));
  const nativeBlock = el.closest('.pdf-text-block');
  if (nativeBlock) {
    const bid = dataAttr(nativeBlock, 'blockId', 'data-block-id'), slot = nativeBlock.closest('.pdf-page-slot');
    if (bid && slot) {
      const box = slot.querySelector(`.pdf-bi-box[data-block-id="${bid.replace(/["\\]/g, '\\$&')}"] .pdf-bi-content`);
      if (box) return cleanElementText(box);
    }
    return '';
  }
  const proseBlock = findNearestProseBlock(el);
  if (!proseBlock) return '';
  const inHost = Array.from(proseBlock.children || []).find((c) => c.classList?.contains('trans-block'));
  if (inHost) return cleanElementText(inHost);
  return proseBlock.nextElementSibling?.classList?.contains('trans-block') ? cleanElementText(proseBlock.nextElementSibling) : '';
}

export function sortAnnotationsInReadingOrder(items, rangeMap) {
  const list = Array.isArray(items) ? items.slice() : [];
  if (list.length <= 1) return list;
  let nodeOrder = null;
  const getRange = (id) => (!rangeMap ? null : typeof rangeMap.get === 'function' ? rangeMap.get(id) : rangeMap[id]) || null;
  return list.sort((a, b) => {
    const rA = getRange(a?.id), rB = getRange(b?.id);
    if (rA && rB) {
      if (typeof rA.compareBoundaryPoints === 'function' && typeof Range !== 'undefined') {
        try { return rA.compareBoundaryPoints(Range.START_TO_START, rB) || rA.compareBoundaryPoints(Range.END_TO_END, rB) || ((a.createdAt || 0) - (b.createdAt || 0)); } catch (_) {}
      }
      nodeOrder ||= buildNodeOrderMap($('#content'));
      const iA = nodeOrder.get(rA.startContainer), iB = nodeOrder.get(rB.startContainer);
      return (iA != null && iB != null ? (iA - iB) || ((rA.startOffset || 0) - (rB.startOffset || 0)) : 0) || ((a.createdAt || 0) - (b.createdAt || 0));
    }
    if (rA || rB) return rA ? -1 : 1;
    const x = a?.anchor || {}, y = b?.anchor || {};
    return ((x.page || 0) - (y.page || 0)) || ((x.blockIndex || 0) - (y.blockIndex || 0)) || ((x.startOffset || 0) - (y.startOffset || 0)) || ((a.createdAt || 0) - (b.createdAt || 0));
  });
}
