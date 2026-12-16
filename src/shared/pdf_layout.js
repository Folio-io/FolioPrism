'use strict';

/**
 * FolioPrism（棱阅）—— PDF 版面结构化重构模块（Node PyMuPDF 与浏览器 PDF.js 共享 UMD）
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FolioPdfLayout = factory();
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function () {
  const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
  const SENTENCE_END_RE = /[.!?。！？:：\u201d\u2019"'）\]]$/;
  const BULLET_RE = /^(?:[•▪◦●‣]|-\s+)/;

  const isDropCap = (text, size, median) => {
    const t = String(text || '').trim();
    return t.length === 1 && t >= 'A' && t <= 'Z' && size >= median * 1.5;
  };
  const isSameColumn = (ax0, ax1, bx0, bx1, median) =>
    Math.abs(bx0 - ax0) <= median * 2.5 ||
    (Math.min(ax1, bx1) - Math.max(ax0, bx0)) / Math.max(1, Math.min(ax1 - ax0, bx1 - bx0)) > 0.5;
  const multiplyTransform = (a, b) => [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
  ];

  function joinLines(parts) {
    let out = '';
    for (const raw of parts) {
      const s = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!s) continue;
      if (!out) out = s;
      else if (/[A-Za-z]-$/.test(out) && /^[A-Za-z]/.test(s)) out = out.slice(0, -1) + s;
      else out += (CJK_CHAR_RE.test(out[out.length - 1]) || CJK_CHAR_RE.test(s[0]) ? '' : ' ') + s;
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  function splitByGap(items, p0, p1, s0, minGap) {
    const sorted = items.slice().sort(
      (a, b) => Math.round(a[p0] * 10) - Math.round(b[p0] * 10) || Math.round(a[s0] * 10) - Math.round(b[s0] * 10)
    );
    const groups = [];
    let cur = [sorted[0]], maxEnd = sorted[0][p1];
    for (let i = 1; i < sorted.length; i++) {
      const it = sorted[i];
      if (it[p0] - maxEnd >= minGap) { groups.push(cur); cur = [it]; maxEnd = it[p1]; }
      else { cur.push(it); if (it[p1] > maxEnd) maxEnd = it[p1]; }
    }
    groups.push(cur);
    return { sorted, groups };
  }

  function xySort(items, minGapY, minGapX) {
    if (!items || items.length <= 1) return items ? items.slice() : [];
    const y = splitByGap(items, 'y0', 'y1', 'x0', minGapY);
    if (y.groups.length >= 2) return y.groups.flatMap((g) => xySort(g, minGapY, minGapX));
    const x = splitByGap(items, 'x0', 'x1', 'y0', minGapX);
    return x.groups.length >= 2 ? x.groups.flatMap((g) => xySort(g, minGapY, minGapX)) : y.sorted;
  }

  function mergeBbox(list) {
    let { x0, y0, x1, y1 } = list[0];
    for (let i = 1; i < list.length; i++) {
      const r = list[i];
      x0 = Math.min(x0, r.x0); y0 = Math.min(y0, r.y0); x1 = Math.max(x1, r.x1); y1 = Math.max(y1, r.y1);
    }
    return { x0, y0, x1, y1 };
  }

  function pickDominantFont(list, getFont, getWeight) {
    const counts = Object.create(null);
    let best = '', bestLen = -1;
    for (const item of list) {
      const f = getFont(item);
      if (f && (counts[f] = (counts[f] || 0) + getWeight(item)) > bestLen) { bestLen = counts[f]; best = f; }
    }
    return best;
  }

  function buildLineSegment(runs) {
    let text = '', maxSize = 0;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i], s = r.str;
      if (r.size > maxSize) maxSize = r.size;
      if (!text) { text = s; continue; }
      const prev = runs[i - 1], prevLast = text[text.length - 1], curFirst = s[0];
      const needSpace = !/\s/.test(prevLast) && !/\s/.test(curFirst) &&
        !CJK_CHAR_RE.test(prevLast) && !CJK_CHAR_RE.test(curFirst) &&
        r.x0 - prev.x1 > Math.max(r.size, prev.size, 1) * 0.16;
      text += needSpace ? ' ' + s : s;
    }
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return null;
    return { ...mergeBbox(runs), size: maxSize, dominantFont: pickDominantFont(runs, (r) => r.fontName, (r) => r.str.trim().length), text: clean };
  }

  function normalizeRuns(list, vpTransform) {
    const runs = [], sizes = [];
    for (const it of list) {
      if (!it || typeof it.str !== 'string' || !it.str.trim()) continue;
      let x0, y0, x1, y1, fontSize;
      if (Number.isFinite(it.x0) && Number.isFinite(it.y0) && Number.isFinite(it.x1) && Number.isFinite(it.y1)) {
        ({ x0, y0, x1, y1 } = it);
        fontSize = Number(it.fontSize || it.size) || Math.max(1, y1 - y0) || 10;
      } else {
        const m = multiplyTransform(vpTransform, Array.isArray(it.transform) && it.transform.length >= 6 ? it.transform : [10, 0, 0, 10, 0, 0]);
        fontSize = Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || Math.abs(Number(it.height) || 0) || 10;
        const w = Number(it.width) > 0 ? Number(it.width) : fontSize * it.str.length * 0.5;
        x0 = m[4]; x1 = x0 + w; y0 = m[5] - fontSize * 0.85; y1 = m[5] + fontSize * 0.2;
      }
      const base = String(it.fontName || '');
      const fontName = it.bold && base && !/bold/i.test(base) ? base + '+bold' : base || (it.bold ? 'bold' : '');
      runs.push({ str: it.str, x0, y0, x1, y1, cy: (y0 + y1) * 0.5, size: fontSize, fontName });
      sizes.push(fontSize);
    }
    return { runs, sizes };
  }

  function mergeDropCaps(itemsOut, medianSize) {
    const dropCaps = [], lcTargets = [], dropped = new Set();
    for (let i = 0; i < itemsOut.length; i++) {
      const it = itemsOut[i];
      if (isDropCap(it.text, it.size, medianSize)) dropCaps.push(i);
      else if (/^[a-z]/.test(it.text)) lcTargets.push({ idx: i, item: it });
    }
    if (!dropCaps.length || !lcTargets.length) return itemsOut;
    lcTargets.sort((a, b) => a.item.y0 - b.item.y0 || a.idx - b.idx);
    const prefixMaxY1 = new Float64Array(lcTargets.length);
    for (let k = 0, runMax = -Infinity; k < lcTargets.length; k++) prefixMaxY1[k] = runMax = Math.max(runMax, lcTargets[k].item.y1);
    for (const i of dropCaps) {
      const cap = itemsOut[i], yMax = Math.max(cap.y1, cap.y0 + medianSize * 1.5);
      let lo = 0, hi = lcTargets.length, bestJ = -1, bestDx = 1e9;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (lcTargets[mid].item.y0 <= yMax) lo = mid + 1; else hi = mid; }
      for (let k = lo - 1; k >= 0; k--) {
        if (prefixMaxY1[k] <= cap.y0 && lcTargets[k].item.y0 < cap.y0 - medianSize * 1.5) break;
        const { idx: j, item: other } = lcTargets[k];
        if (!/^[a-z]/.test(other.text)) continue;
        if (Math.min(cap.y1, other.y1) - Math.max(cap.y0, other.y0) <= 0 && Math.abs(other.y0 - cap.y0) > medianSize * 1.5) continue;
        const dx = other.x0 - cap.x1;
        if (dx >= -medianSize * 0.5 && dx <= medianSize * 2.5 && (dx < bestDx || (dx === bestDx && j < bestJ))) { bestDx = dx; bestJ = j; }
      }
      if (bestJ >= 0) {
        const t = itemsOut[bestJ];
        t.text = cap.text.trim() + t.text; t.x0 = Math.min(t.x0, cap.x0); t.y0 = Math.min(t.y0, cap.y0);
        dropped.add(i);
      }
    }
    return itemsOut.filter((_, i) => !dropped.has(i));
  }

  function extractPageBlocks(items, viewport, pageNum) {
    const pNum = Number.isFinite(Number(pageNum)) && Number(pageNum) >= 1 ? Math.floor(Number(pageNum)) : 1;
    const pageH = viewport && Number(viewport.height) > 0 ? Number(viewport.height) : 800;
    const vpTransform = Array.isArray(viewport?.transform) && viewport.transform.length >= 6 ? viewport.transform : [1, 0, 0, -1, 0, pageH];
    const { runs, sizes } = normalizeRuns(Array.isArray(items) ? items : [], vpTransform);
    if (!runs.length) return { page: pNum, blocks: [] };
    sizes.sort((a, b) => a - b);
    const medianSize = sizes[Math.floor(sizes.length / 2)] || 10;

    // 1) 分离首字下沉，按水平同行且不跨栏聚合成行段
    const lineSegments = [], normalRuns = [], yBands = [];
    const pushSeg = (rs) => { const seg = buildLineSegment(rs); if (seg) lineSegments.push(seg); };
    for (const r of runs) { if (isDropCap(r.str, r.size, medianSize)) pushSeg([r]); else normalRuns.push(r); }
    normalRuns.sort((a, b) => a.cy - b.cy || a.x0 - b.x0);
    for (const r of normalRuns) {
      const last = yBands[yBands.length - 1];
      if (last && Math.abs(r.cy - last.cy) <= Math.max(r.size, last.maxSize) * 0.45) {
        last.cy = (last.cy * last.runs.length + r.cy) / (last.runs.length + 1);
        last.maxSize = Math.max(last.maxSize, r.size); last.runs.push(r);
      } else yBands.push({ cy: r.cy, maxSize: r.size, runs: [r] });
    }
    for (const band of yBands) {
      const row = band.runs.sort((a, b) => a.x0 - b.x0);
      let segRuns = [row[0]], segMaxX1 = row[0].x1;
      for (let i = 1; i < row.length; i++) {
        const cur = row[i], prev = row[i - 1];
        if (cur.x0 - segMaxX1 > Math.max(Math.max(cur.size, prev.size) * 0.95, 8.5)) { pushSeg(segRuns); segRuns = [cur]; segMaxX1 = cur.x1; }
        else { segRuns.push(cur); segMaxX1 = Math.max(segMaxX1, cur.x1); }
      }
      pushSeg(segRuns);
    }

    // 2) 同栏内纵向紧邻行段聚合成块（实时退役远离当前 y0 的块，保持 O(L)）
    lineSegments.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const openBlocks = [], itemsOut = [], maxBlockGap = medianSize * 0.65;
    const flushBlock = (lines) => {
      const joined = lines.length ? joinLines(lines.map((l) => l.text)) : '';
      if (!joined) return;
      const box = mergeBbox(lines), cy = (box.y0 + box.y1) * 0.5;
      if (joined.length <= 2 && !CJK_CHAR_RE.test(joined) && (cy < pageH * 0.03 || cy > pageH * 0.97)) return;
      const size = lines.reduce((s, l) => s + l.size, 0) / lines.length;
      itemsOut.push({ ...box, size, dominantFont: pickDominantFont(lines, (l) => l.dominantFont, (l) => l.text.length), lineCount: lines.length, text: joined });
    };
    for (const ln of lineSegments) {
      let write = 0;
      for (let i = 0; i < openBlocks.length; i++) {
        const blk = openBlocks[i];
        if (ln.y0 - blk.lines[blk.lines.length - 1].y1 > maxBlockGap) flushBlock(blk.lines);
        else openBlocks[write++] = blk;
      }
      openBlocks.length = write;
      if (isDropCap(ln.text, ln.size, medianSize)) { flushBlock([ln]); continue; }
      let bestIdx = -1, bestDist = 1e9;
      for (let i = openBlocks.length - 1; i >= 0; i--) {
        const blk = openBlocks[i], prev = blk.lines[blk.lines.length - 1], gap = ln.y0 - prev.y1;
        if (gap < -medianSize * 0.3 || gap > Math.max(1, prev.y1 - prev.y0, ln.y1 - ln.y0) * 0.45) continue;
        if (!isSameColumn(blk.minX0, blk.maxX1, ln.x0, ln.x1, medianSize)) continue;
        const sizeDiff = Math.abs(ln.size - prev.size);
        if (sizeDiff >= medianSize * 0.15 || (sizeDiff >= medianSize * 0.07 && prev.dominantFont && ln.dominantFont && prev.dominantFont !== ln.dominantFont)) continue;
        if ((ln.x0 - blk.minX0 > medianSize * 0.8 && SENTENCE_END_RE.test(prev.text.trimEnd())) || BULLET_RE.test(ln.text.trimStart())) continue;
        if (Math.abs(gap) < bestDist) { bestDist = Math.abs(gap); bestIdx = i; }
      }
      if (bestIdx >= 0) {
        const blk = openBlocks[bestIdx];
        blk.lines.push(ln); blk.minX0 = Math.min(blk.minX0, ln.x0); blk.maxX1 = Math.max(blk.maxX1, ln.x1);
      } else openBlocks.push({ minX0: ln.x0, maxX1: ln.x1, lines: [ln] });
    }
    for (const blk of openBlocks) flushBlock(blk.lines);

    // 3) 首字下沉合并 -> 4) 递归 X-Y Cut 排序 -> 5) 同栏未结束段落续接合并
    const sorted = xySort(mergeDropCaps(itemsOut, medianSize), Math.max(6, medianSize * 0.85), Math.max(5, medianSize * 0.55));
    const merged = [];
    for (const it of sorted) {
      const prev = merged[merged.length - 1];
      if (prev) {
        const gap = it.y0 - prev.y1, prevTrim = prev.text.trimEnd();
        const prevSubhead = prev.lineCount <= 2 && prev.text.length < 120 && prev.size - it.size >= medianSize * 0.07 &&
          Boolean(prev.dominantFont && it.dominantFont && prev.dominantFont !== it.dominantFont);
        if (isSameColumn(prev.x0, prev.x1, it.x0, it.x1, medianSize) && Math.abs(it.size - prev.size) <= medianSize * 0.25 &&
            gap >= -medianSize * 0.3 && gap <= medianSize * 1.5 && (!SENTENCE_END_RE.test(prevTrim) || prevTrim.endsWith('-')) &&
            prev.size < medianSize * 1.25 && !prevSubhead && !BULLET_RE.test(it.text.trimStart())) {
          prev.text = joinLines([prev.text, it.text]);
          prev.x0 = Math.min(prev.x0, it.x0); prev.x1 = Math.max(prev.x1, it.x1); prev.y1 = Math.max(prev.y1, it.y1);
          continue;
        }
      }
      merged.push(it);
    }
    const blocks = [];
    for (const it of merged) {
      const txt = it.text.trim();
      if (txt) blocks.push({ id: `p${pNum}-b${blocks.length}`, kind: it.size >= medianSize * 1.25 && txt.length < 180 ? 'heading' : 'paragraph', text: txt });
    }
    return { page: pNum, blocks };
  }
  return { joinLines, xySort, extractPageBlocks };
});
