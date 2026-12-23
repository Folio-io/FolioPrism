'use strict';

/** FolioPrism PDF 版面与公式分析引擎（UMD：Node 与浏览器共享，零依赖，O(N log N)） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FolioPdfLayout = factory();
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function () {
  const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/, SENT_END_RE = /[.!?。！？:：\u201d\u2019"'）\]]$/;
  const BULLET_RE = /^(?:[•▪◦●‣■□◆◇★☆–—]|-\s+|\(?\d+[.)]\s+|[a-zA-Z][.)]\s+)/;
  const CAPTION_RE = /^(?:Fig(?:ure|\.)?|Table|Tab\.|Algorithm|Alg\.|Listing|Chart|Scheme|Plate|图|表|算法)\s*[A-Za-z0-9.\-–]+(?:\s*[:：.—\-]|\s|$)/i;
  const HEADING_NUM_RE = /^(?:(?:\d+(?:\.\d+)*\.?|[IVXLC]+\.|[A-Z]\.)\s+\S|Abstract$|Introduction$|Conclusion(?:s)?$|References$|Acknowledgments?$|Appendix\b|Related Work$|Method(?:ology|s)?$|Experiments?$|Discussion$|摘要$|引言$|结论$|参考文献$)/i;
  const PAGE_NUM_RE = /^(?:[-–—\s]*\d{1,5}[-–—\s]*|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?|\d+\s*\/\s*\d+|第\s*\d+\s*页)$/i;
  const EQ_NUM_RE = /^\(\s*\d+(?:\.\d+)*[a-z]?\s*\)$|^\[\s*\d+(?:\.\d+)*\s*\]$/;
  const NUM_CELL_RE = /^[+\-−±~≈<>≤≥$€£¥%]?\s*\d[\d,.\s/%×x*eE+\-−±()]*$/;
  const MATH_FONT_RE = /(?:^|[-_+\s])(?:CM(?:MI|SY|EX|MIB|SYB|BSY)|LM(?:Math|SY|EX|MI)|MS(?:AM|BM)|EU(?:FM|RM|SM|EX)|MT(?:EX|SY|MI|Extra)|STIX(?:Integrals|Size|Variants|NonUnicode|Math)?|Cambria\s*Math|Asana[- ]?Math|XITS[- ]?Math|TeXGyre.*Math|LatinModernMath|LibertinusMath|MathJax|Symbol|StandardSymL|AppleSymbols|MathematicalPi|Euclid(?:Math|Symbol|Extra)|tx(?:mi|sy|ex)|px(?:mi|sy|ex)|rtx(?:mi|r)|zplm|newtxmath|eulervm|bbm|dsrom|stmary|wasy|rsfs|esint|yhcmex)/i;
  const MONO_FONT_RE = /(?:Mono|Courier|Consolas|Menlo|Monaco|Inconsolata|FiraCode|JetBrains|SourceCode|DejaVuSansMono|LiberationMono|CMTT|LMTT|txtt|pxtt|pcrr|fcr|BeraSansMono|UbuntuMono)/i;
  const BOLD_FONT_RE = /(?:^|[-_+,.])(?:Bold|Black|Heavy|Demi|SemiBold|Semibold|CMBX|LMBX|BX\d+)/i;
  const ITALIC_FONT_RE = /(?:^|[-_+,.])(?:Italic|Oblique|Slant|CMTI|LMTI|TI\d+)/i;
  const MATH_SYM_RE = /[=<>≤≥≠≈≡±∓×÷∑∏∫∮∬∭∂∇∞∈∉∋⊂⊃⊆⊇∪∩∀∃⇒⇔→←↔↦⟹⟺α-ωΑ-Ωℝℕℤℚℂℓℏ√∝∼≃≅⊕⊗⊥∥∧∨¬⊢⊨⌊⌋⌈⌉⟨⟩]/;
  const COMPLEX_MATH_RE = /[∑∏∫∮∬∭⋃⋂⋁⋀√∂∇\uE000-\uF8FF]/;
  const CODE_KW_RE = /\b(?:def|function|return|import|export|const|let|var|class|struct|while|for|foreach|if|else|elif|endif|endfor|endwhile|Algorithm|Input:|Output:|Require:|Ensure:|procedure|void|int|float|double|public|private)\b/;
  const PROSE_WORD_RE = /[A-Za-z]{3,}|[\u4e00-\u9fff]{2,}/g, GARBLED_RE = /[\uFFFD\uE000-\uF8FF\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

  const DEFAULT_OPS = {
    save: 10, restore: 11, transform: 12, stroke: 20, closeStroke: 21, fill: 22, eoFill: 23, fillStroke: 24, eoFillStroke: 25,
    closeFillStroke: 26, closeEOFillStroke: 27, endPath: 28, beginText: 31, endText: 32, moveText: 40, setLeadingMoveText: 41,
    setTextMatrix: 42, showText: 44, showSpacedText: 45, setStrokeGray: 56, setFillGray: 57, setStrokeRGBColor: 58, setFillRGBColor: 59,
    setStrokeCMYKColor: 60, setFillCMYKColor: 61, paintFormXObjectBegin: 74, paintFormXObjectEnd: 75, paintImageMaskXObject: 83,
    paintImageXObject: 85, paintInlineImageXObject: 86, paintSolidColorImageMask: 90, constructPath: 91, setStrokeTransparent: 92, setFillTransparent: 93, rawFillPath: 94,
  };

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v), r2 = (n) => Math.round(n * 100) / 100;
  const hexByte = (v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  const stripSubset = (s) => String(s || '').replace(/^[A-Z]{6}\+/, '');
  const escapeHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const isWsCode = (c) => c <= 32 || c === 160 || (c >= 0x2000 && c <= 0x200a) || c === 0x3000;
  const isCjkCode = (c) => (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af);
  const collapseWs = (s) => (s.indexOf('  ') >= 0 || s.indexOf('\t') >= 0 || s.indexOf('\n') >= 0 || s.indexOf('\r') >= 0 ? s.replace(/\s+/g, ' ').trim() : s.trim());
  const needSp = (a, b, tailCode, headCode) => {
    if (b.script || a.script || isWsCode(tailCode) || isWsCode(headCode) || isCjkCode(tailCode) || isCjkCode(headCode)) return false;
    const sz = b.size > a.size ? b.size : a.size;
    return b.x0 - a.x1 > (sz > 1 ? sz : 1) * 0.16;
  };
  const renderRunHtml = (r) => { let h = escapeHtml(r.str.trim()); if (r.italic) h = `<i>${h}</i>`; if (r.bold) h = `<b>${h}</b>`; return r.script ? `<${r.script}>${h}</${r.script}>` : h; };
  const isDropCap = (t, sz, med) => { const s = String(t || '').trim(); return s.length === 1 && s >= 'A' && s <= 'Z' && sz >= med * 1.5; };
  const isSameColumn = (ax0, ax1, bx0, bx1, med) => Math.abs(bx0 - ax0) <= med * 2.5 || (Math.min(ax1, bx1) - Math.max(ax0, bx0)) / Math.max(1, Math.min(ax1 - ax0, bx1 - bx0)) > 0.5;
  const mulMat = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
  function lowerBound(arr, target, get) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (get(arr[m]) < target) lo = m + 1; else hi = m; } return lo; }
  function mergeBbox(list) { let { x0, y0, x1, y1 } = list[0]; for (let i = 1; i < list.length; i++) { const r = list[i]; if (r.x0 < x0) x0 = r.x0; if (r.y0 < y0) y0 = r.y0; if (r.x1 > x1) x1 = r.x1; if (r.y1 > y1) y1 = r.y1; } return { x0, y0, x1, y1 }; }
  function pickDominantFont(list, gf, gw) { const c = Object.create(null); let b = '', bl = -1; for (const it of list) { const f = gf(it); if (f && (c[f] = (c[f] || 0) + gw(it)) > bl) { bl = c[f]; b = f; } } return b; }
  function calcLineHeight(lines, avg) { let s = 0, n = 0; for (let i = 1; i < lines.length; i++) { const d = lines[i].y0 - lines[i - 1].y0; if (d > 0) { s += d; n++; } } return n ? s / n : avg * 1.25; }
  function findRegion(regions, b) { const cx = (b.x0 + b.x1) * 0.5, cy = (b.y0 + b.y1) * 0.5; for (let i = 0; i < regions.length; i++) { const r = regions[i]; if (cx >= r.x0 - 2 && cx <= r.x1 + 2 && cy >= r.y0 - 2 && cy <= r.y1 + 2) return r; } return null; }
  function hasBarrier(arr, key, a, b, match) { if (!arr.length) return false; for (let i = lowerBound(arr, a + 1e-6, (x) => x[key]); i < arr.length; i++) { if (arr[i][key] >= b) break; if (match(arr[i])) return true; } return false; }

  function transformBBox(r, m) {
    if (m[1] === 0 && m[2] === 0) {
      const a0 = m[0] * r[0] + m[4], a1 = m[0] * r[2] + m[4], b0 = m[3] * r[1] + m[5], b1 = m[3] * r[3] + m[5];
      return { x0: a0 < a1 ? a0 : a1, y0: b0 < b1 ? b0 : b1, x1: a0 > a1 ? a0 : a1, y1: b0 > b1 ? b0 : b1 };
    }
    const x0 = m[0] * r[0] + m[2] * r[1] + m[4], x1 = m[0] * r[2] + m[2] * r[1] + m[4], x2 = m[0] * r[0] + m[2] * r[3] + m[4], x3 = m[0] * r[2] + m[2] * r[3] + m[4];
    const y0 = m[1] * r[0] + m[3] * r[1] + m[5], y1 = m[1] * r[2] + m[3] * r[1] + m[5], y2 = m[1] * r[0] + m[3] * r[3] + m[5], y3 = m[1] * r[2] + m[3] * r[3] + m[5];
    return { x0: Math.min(x0, x1, x2, x3), y0: Math.min(y0, y1, y2, y3), x1: Math.max(x0, x1, x2, x3), y1: Math.max(y0, y1, y2, y3) };
  }

  function parseColorArgs(fn, args, O) {
    if (!args?.length) return '';
    if (fn === O.setFillRGBColor || fn === O.setStrokeRGBColor) {
      if (typeof args[0] === 'string') return args[0].trim();
      const a = Array.isArray(args[0]) || ArrayBuffer.isView(args[0]) ? args[0] : args;
      if (a.length >= 3) { const s = a[0] <= 1 && a[1] <= 1 && a[2] <= 1 ? 255 : 1; return '#' + hexByte(a[0] * s) + hexByte(a[1] * s) + hexByte(a[2] * s); }
    } else if (fn === O.setFillGray || fn === O.setStrokeGray) {
      const g = Number(args[0]); if (Number.isFinite(g)) { const h = hexByte(g <= 1 ? g * 255 : g); return '#' + h + h + h; }
    } else if (fn === O.setFillCMYKColor || fn === O.setStrokeCMYKColor) {
      const a = Array.isArray(args[0]) ? args[0] : args;
      if (a.length >= 4) return '#' + hexByte(255 * (1 - a[0]) * (1 - a[3])) + hexByte(255 * (1 - a[1]) * (1 - a[3])) + hexByte(255 * (1 - a[2]) * (1 - a[3]));
    }
    return '';
  }

  /** 空间哈希 Union-Find O(K) 聚类矢量图表区域 */
  function clusterVectorPaths(paths, pageW, pageH) {
    const cap = Math.min(paths.length, 4000), cell = 18;
    if (cap < 10) return [];
    const parent = new Int32Array(cap), grid = new Map(), groups = new Map();
    for (let i = 0; i < cap; i++) parent[i] = i;
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    for (let i = 0; i < cap; i++) {
      const p = paths[i], gx0 = Math.floor((p.x0 - 8) / cell), gx1 = Math.floor((p.x1 + 8) / cell), gy0 = Math.floor((p.y0 - 8) / cell), gy1 = Math.floor((p.y1 + 8) / cell);
      if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 80) continue;
      for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) {
        const k = (gx + 512) * 4096 + (gy + 512), f = grid.get(k);
        if (f === undefined) grid.set(k, i); else { const ra = find(f), rb = find(i); if (ra !== rb) parent[rb] = ra; }
      }
    }
    for (let i = 0; i < cap; i++) {
      const r = find(i), p = paths[i]; let g = groups.get(r);
      if (!g) groups.set(r, { x0: p.x0, y0: p.y0, x1: p.x1, y1: p.y1, count: 1 });
      else { g.count++; if (p.x0 < g.x0) g.x0 = p.x0; if (p.y0 < g.y0) g.y0 = p.y0; if (p.x1 > g.x1) g.x1 = p.x1; if (p.y1 > g.y1) g.y1 = p.y1; }
    }
    const pageArea = Math.max(1, pageW * pageH), out = [];
    for (const g of groups.values()) {
      const w = g.x1 - g.x0, h = g.y1 - g.y0;
      if (g.count >= 10 && w >= 45 && h >= 35 && w * h >= 3000 && w * h < pageArea * 0.8) out.push({ x0: r2(g.x0), y0: r2(g.y0), x1: r2(g.x1), y1: r2(g.y1), kind: 'vector', count: g.count });
    }
    return out;
  }

  function detectTableRegions(hLines, vLines, pageW, pageH) {
    const longH = hLines.filter((l) => l.len >= Math.min(120, pageW * 0.22)).sort((a, b) => a.cy - b.cy);
    if (longH.length < 2) return [];
    const groups = [], tables = [];
    for (const ln of longH) {
      const g = groups.find((x) => (Math.min(x.x1, ln.x1) - Math.max(x.x0, ln.x0)) / Math.max(1, Math.min(x.x1 - x.x0, ln.x1 - ln.x0)) >= 0.7 && ln.cy - x.lastY <= pageH * 0.55);
      if (g) { g.lines.push(ln); g.x0 = Math.min(g.x0, ln.x0); g.x1 = Math.max(g.x1, ln.x1); g.lastY = ln.cy; }
      else groups.push({ x0: ln.x0, x1: ln.x1, firstY: ln.cy, lastY: ln.cy, lines: [ln] });
    }
    for (const g of groups) {
      const y0 = g.firstY, y1 = g.lastY, h = y1 - y0;
      if (g.lines.length < 2 || h < 20 || h > pageH * 0.78 || (g.lines.length === 2 && y0 < pageH * 0.1 && y1 > pageH * 0.9)) continue;
      const innerV = vLines.filter((v) => v.cx >= g.x0 - 4 && v.cx <= g.x1 + 4 && v.y1 >= y0 - 4 && v.y0 <= y1 + 4 && v.len >= Math.min(16, h * 0.35));
      if (g.lines.length >= 3 || innerV.length >= 2) tables.push({ x0: r2(g.x0), y0: r2(y0), x1: r2(g.x1), y1: r2(y1), hLines: g.lines.map((l) => r2(l.cy)), colXs: [...new Set(innerV.map((v) => Math.round(v.cx)))].sort((a, b) => a - b) });
    }
    return tables;
  }

  /** 单趟 O(M) 提取页面图像、水平/垂直矢量线、背景框、矢量图表、表格边界与彩色文本点 */
  function extractPageGraphics(opList, viewport, opsOverride) {
    const pageW = Number(viewport?.width) > 0 ? Number(viewport.width) : 600, pageH = Number(viewport?.height) > 0 ? Number(viewport.height) : 800;
    const vpT = Array.isArray(viewport?.transform) && viewport.transform.length >= 6 ? viewport.transform : [1, 0, 0, -1, 0, pageH];
    const empty = { images: [], hLines: [], vLines: [], rects: [], figureRegions: [], tableRegions: [], textColors: [], maxImageCoverage: 0 };
    if (!opList || !Array.isArray(opList.fnArray) || !Array.isArray(opList.argsArray)) return empty;

    const O = opsOverride ? { ...DEFAULT_OPS, ...opsOverride } : DEFAULT_OPS, pageArea = Math.max(1, pageW * pageH);
    const strokeSet = new Set([O.stroke, O.closeStroke, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
    const fillSet = new Set([O.fill, O.eoFill, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
    const imgSet = new Set([O.paintImageXObject, O.paintInlineImageXObject, O.paintImageMaskXObject, O.paintSolidColorImageMask]);
    const images = [], hLines = [], vLines = [], rects = [], vectorPaths = [], textColors = [], stack = [];
    let ctm = vpT.slice(), fillColor = '#000000', strokeColor = '#000000', tm = [1, 0, 0, 1, 0, 0], tlm = [1, 0, 0, 1, 0, 0], inText = false, maxCov = 0;
    const pushS = () => { if (stack.length < 256) stack.push({ ctm: ctm.slice(), fillColor, strokeColor }); };
    const popS = () => { const s = stack.pop(); if (s) ({ ctm, fillColor, strokeColor } = s); };
    const clip = (b) => ({ x0: clamp(b.x0, 0, pageW), y0: clamp(b.y0, 0, pageH), x1: clamp(b.x1, 0, pageW), y1: clamp(b.y1, 0, pageH) });

    for (let i = 0, fns = opList.fnArray, argsArr = opList.argsArray; i < fns.length; i++) {
      const fn = fns[i], args = argsArr[i];
      if (fn === O.save) pushS();
      else if (fn === O.restore || fn === O.paintFormXObjectEnd) popS();
      else if (fn === O.transform && args?.length >= 6) ctm = mulMat(ctm, args);
      else if (fn === O.paintFormXObjectBegin) { pushS(); if (Array.isArray(args?.[0]) && args[0].length >= 6) ctm = mulMat(ctm, args[0]); }
      else if (fn === O.setFillRGBColor || fn === O.setFillGray || fn === O.setFillCMYKColor) { const c = parseColorArgs(fn, args, O); if (c) fillColor = c; }
      else if (fn === O.setStrokeRGBColor || fn === O.setStrokeGray || fn === O.setStrokeCMYKColor) { const c = parseColorArgs(fn, args, O); if (c) strokeColor = c; }
      else if (fn === O.setFillTransparent) fillColor = 'transparent';
      else if (fn === O.setStrokeTransparent) strokeColor = 'transparent';
      else if (fn === O.beginText) { inText = true; tm = [1, 0, 0, 1, 0, 0]; tlm = [1, 0, 0, 1, 0, 0]; }
      else if (fn === O.endText) inText = false;
      else if (inText && fn === O.setTextMatrix && args?.length >= 6) { tm = args.slice(0, 6); tlm = tm.slice(); }
      else if (inText && (fn === O.moveText || fn === O.setLeadingMoveText) && args?.length >= 2) { tlm = mulMat(tlm, [1, 0, 0, 1, args[0], args[1]]); tm = tlm.slice(); }
      else if (inText && (fn === O.showText || fn === O.showSpacedText) && fillColor && fillColor !== '#000000' && fillColor !== 'transparent' && textColors.length < 2000) {
        const m = mulMat(ctm, tm); textColors.push({ x: r2(m[4]), y: r2(m[5]), color: fillColor });
      } else if (imgSet.has(fn)) {
        const b = clip(transformBBox([0, 0, 1, 1], ctm)), w = b.x1 - b.x0, h = b.y1 - b.y0, cov = (w * h) / pageArea;
        if (cov > maxCov) maxCov = cov;
        if (w >= 6 && h >= 6 && cov <= 0.88) images.push({ x0: r2(b.x0), y0: r2(b.y0), x1: r2(b.x1), y1: r2(b.y1), kind: 'image' });
      } else if (fn === O.constructPath || fn === O.rawFillPath) {
        let sub = fn === O.rawFillPath ? O.fill : args?.[0], mm = null;
        if (fn === O.constructPath) {
          if (typeof sub === 'number') { if (sub === O.endPath) continue; mm = (Array.isArray(args?.[2]) || ArrayBuffer.isView(args?.[2])) ? args[2] : null; }
          else if (Array.isArray(args?.[0]) && Array.isArray(args?.[1])) {
            sub = O.stroke;
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            for (let k = 0; k + 1 < args[1].length; k += 2) { const x = args[1][k], y = args[1][k + 1]; if (Number.isFinite(x) && Number.isFinite(y)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
            if (Number.isFinite(x0)) mm = [x0, y0, x1, y1];
          }
        } else if (Array.isArray(args?.[1]) || ArrayBuffer.isView(args?.[1])) mm = args[1];
        if (!mm || mm.length < 4) continue;
        const b = clip(transformBBox(mm, ctm)), w = b.x1 - b.x0, h = b.y1 - b.y0;
        if (w <= 0.1 && h <= 0.1) continue;
        if (w >= 4 && h <= 3.5 && w >= h * 2.2) hLines.push({ x0: r2(b.x0), y0: r2(b.y0), x1: r2(b.x1), y1: r2(b.y1), cy: r2((b.y0 + b.y1) * 0.5), len: r2(w) });
        else if (h >= 6 && w <= 3.5 && h >= w * 2.2) vLines.push({ x0: r2(b.x0), y0: r2(b.y0), x1: r2(b.x1), y1: r2(b.y1), cx: r2((b.x0 + b.x1) * 0.5), len: r2(h) });
        else {
          if (w >= 12 && h >= 8 && w * h < pageArea * 0.85) rects.push({ x0: r2(b.x0), y0: r2(b.y0), x1: r2(b.x1), y1: r2(b.y1), fill: fillSet.has(sub) ? fillColor : '', stroke: strokeSet.has(sub) ? strokeColor : '', isFilled: fillSet.has(sub), isStroked: strokeSet.has(sub) });
          if (w * h < pageArea * 0.5 && vectorPaths.length < 5000) vectorPaths.push(b);
        }
      }
    }
    return { images, hLines, vLines, rects, figureRegions: images.concat(clusterVectorPaths(vectorPaths, pageW, pageH)), tableRegions: detectTableRegions(hLines, vLines, pageW, pageH), textColors, maxImageCoverage: r2(maxCov) };
  }

  function joinLines(parts) {
    let out = '';
    for (let i = 0; i < parts.length; i++) {
      const s = collapseWs(String(parts[i] || '')); if (!s) continue;
      if (!out) out = s;
      else {
        const last = out.charCodeAt(out.length - 1), prev = out.length > 1 ? out.charCodeAt(out.length - 2) : 0, first = s.charCodeAt(0);
        const isAsciiAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
        if (last === 45 && isAsciiAlpha(prev) && isAsciiAlpha(first)) out = out.slice(0, -1) + s;
        else out += (isCjkCode(last) || isCjkCode(first) ? '' : ' ') + s;
      }
    }
    return collapseWs(out);
  }

  function splitByGap(items, p0, p1, s0, minGap) {
    const sorted = items.slice().sort((a, b) => Math.round(a[p0] * 10) - Math.round(b[p0] * 10) || Math.round(a[s0] * 10) - Math.round(b[s0] * 10)), groups = [];
    let cur = [sorted[0]], maxEnd = sorted[0][p1];
    for (let i = 1; i < sorted.length; i++) {
      const it = sorted[i];
      if (it[p0] - maxEnd >= minGap) { groups.push(cur); cur = [it]; maxEnd = it[p1]; }
      else { cur.push(it); if (it[p1] > maxEnd) maxEnd = it[p1]; }
    }
    groups.push(cur); return { sorted, groups };
  }

  function xySort(items, minGapY, minGapX) {
    if (!items || items.length <= 1) return items ? items.slice() : [];
    const y = splitByGap(items, 'y0', 'y1', 'x0', minGapY);
    if (y.groups.length >= 2) return y.groups.flatMap((g) => xySort(g, minGapY, minGapX));
    const x = splitByGap(items, 'x0', 'x1', 'y0', minGapX);
    return x.groups.length >= 2 ? x.groups.flatMap((g) => xySort(g, minGapY, minGapX)) : y.sorted;
  }

  function classifyFont(fontKey, item, styles, fonts) {
    const fObj = fonts && fontKey ? fonts[fontKey] : null, st = styles && fontKey ? styles[fontKey] : null;
    const raw = stripSubset(fObj?.name || fObj?.loadedName || item.fontName || ''), fam = String(st?.fontFamily || fObj?.fallbackName || '').toLowerCase();
    const bold = Boolean(item.bold || fObj?.bold || fObj?.black || BOLD_FONT_RE.test(raw)), base = raw || String(fontKey || '');
    return { fontName: bold && base && !/bold/i.test(base) ? base + '+bold' : base || (bold ? 'bold' : ''), bold, italic: Boolean(item.italic || fObj?.italic || ITALIC_FONT_RE.test(raw)), isMathFont: MATH_FONT_RE.test(raw), isMonoFont: fam === 'monospace' || MONO_FONT_RE.test(raw), isType3: Boolean(fObj?.isType3Font), ascent: Number(st?.ascent) || 0.85, descent: Number(st?.descent) || -0.2 };
  }

  function normalizeRuns(list, vpTransform, opts) {
    const styles = opts?.styles || null, fonts = opts?.fonts || null, textColors = opts?.graphics?.textColors || [];
    const runs = [], sizes = [], rotatedRuns = [], fontMemo = Object.create(null), colorGrid = new Map();
    for (const tc of textColors) { const k = (Math.round(tc.x * 0.25) + 4096) * 16384 + (Math.round(tc.y * 0.25) + 4096); if (!colorGrid.has(k)) colorGrid.set(k, tc.color); }
    const lookupColor = (x, y) => {
      if (!colorGrid.size) return '#000000';
      const gx = Math.round(x * 0.25) + 4096, gy = Math.round(y * 0.25) + 4096;
      for (const ox of [0, -1, 1]) for (const oy of [0, -1, 1]) { const h = colorGrid.get((gx + ox) * 16384 + (gy + oy)); if (h) return h; }
      return '#000000';
    };
    let totalChars = 0, garbledChars = 0;
    for (const it of list) {
      if (!it || typeof it.str !== 'string' || !it.str.trim()) continue;
      const str = it.str, trimmed = str.trim(); totalChars += trimmed.length;
      const gm = trimmed.match(GARBLED_RE); if (gm) garbledChars += gm.length;
      const fk = String(it.fontName || ''), canMemo = !it.bold && !it.italic && fk;
      const f = (canMemo && fontMemo[fk]) || classifyFont(fk, it, styles, fonts);
      if (canMemo && !fontMemo[fk]) fontMemo[fk] = f;
      let x0, y0, x1, y1, fontSize, baselineY, rotated = false;
      if (Number.isFinite(it.x0) && Number.isFinite(it.y0) && Number.isFinite(it.x1) && Number.isFinite(it.y1)) {
        ({ x0, y0, x1, y1 } = it); fontSize = Number(it.fontSize || it.size) || Math.max(1, y1 - y0) || 10; baselineY = y1 - fontSize * 0.18;
      } else {
        const t = Array.isArray(it.transform) && it.transform.length >= 6 ? it.transform : [10, 0, 0, 10, 0, 0];
        const m0 = vpTransform[0] * t[0] + vpTransform[2] * t[1], m1 = vpTransform[1] * t[0] + vpTransform[3] * t[1];
        const m2 = vpTransform[0] * t[2] + vpTransform[2] * t[3], m3 = vpTransform[1] * t[2] + vpTransform[3] * t[3];
        const m4 = vpTransform[0] * t[4] + vpTransform[2] * t[5] + vpTransform[4], m5 = vpTransform[1] * t[4] + vpTransform[3] * t[5] + vpTransform[5];
        fontSize = Math.hypot(m2, m3) || Math.hypot(m0, m1) || Math.abs(Number(it.height) || 0) || 10;
        if (fontSize <= 0.5) continue;
        rotated = Math.abs(m1) > Math.abs(m0) * 1.5;
        const w = Number(it.width) > 0 ? Number(it.width) : fontSize * str.length * 0.5;
        baselineY = m5;
        if (rotated) { x0 = m4 - fontSize * Math.abs(f.ascent || 0.85); x1 = m4 + fontSize * Math.abs(f.descent || 0.2); y0 = m1 < 0 ? m5 - w : m5; y1 = m1 < 0 ? m5 : m5 + w; }
        else { x0 = m4; x1 = x0 + w; y0 = m5 - fontSize * clamp(Math.abs(f.ascent), 0.65, 1.05); y1 = m5 + fontSize * clamp(Math.abs(f.descent), 0.12, 0.35); }
      }
      const run = { str, x0, y0, x1, y1, cy: (y0 + y1) * 0.5, baselineY, size: fontSize, script: '', fontName: f.fontName, bold: f.bold, italic: f.italic, isMathFont: f.isMathFont, isMonoFont: f.isMonoFont, isType3: f.isType3, color: it.color || lookupColor(x0, baselineY) };
      if (rotated) rotatedRuns.push(run); else { runs.push(run); sizes.push(fontSize); }
    }
    return { runs, sizes, rotatedRuns, totalChars, garbledRatio: totalChars ? r2(garbledChars / totalChars) : 0 };
  }

  function isMathRun(r, prev, next) {
    const s = r.str.trim();
    if (!s) return false;
    if (r.isMathFont || MATH_SYM_RE.test(s) || (r.isType3 && s.length <= 6 && !/^[A-Za-z]{3,}$/.test(s))) return true;
    if (r.script) {
      const pt = prev?.str?.trim() || '';
      return !(r.script === 'sup' && /^\d+(?:[,–\-]\d+)*$/.test(s) && /[a-z.,;)\]]$/.test(pt) && pt.length >= 3 && !prev?.isMathFont) && (s.length <= 8 || MATH_SYM_RE.test(s));
    }
    if (r.italic && /^[A-Za-z](?:['′*])?$/.test(s)) {
      if (s === 'a' || s === 'I') return Boolean(prev?.isMathFont || next?.isMathFont || next?.script || (prev && MATH_SYM_RE.test(prev.str)));
      const pP = prev && !prev.italic && !prev.isMathFont && /[A-Za-z]{2,}$/.test(prev.str.trim()) && r.x0 - prev.x1 > r.size * 0.15;
      const nP = next && !next.italic && !next.isMathFont && /^[A-Za-z]{2,}/.test(next.str.trim()) && next.x0 - r.x1 > r.size * 0.15;
      return !(pP && nP && !next?.script);
    }
    return false;
  }

  function buildLineSegment(rawRuns) {
    const runs = [rawRuns[0]];
    for (let i = 1; i < rawRuns.length; i++) {
      const r = rawRuns[i], p = runs[runs.length - 1], gap = r.x0 - p.x1, sz = r.size > p.size ? r.size : (p.size > 1 ? p.size : 1);
      if (r.fontName === p.fontName && r.script === p.script && r.bold === p.bold && r.italic === p.italic && r.isMathFont === p.isMathFont && r.isMonoFont === p.isMonoFont && r.isType3 === p.isType3 &&
          Math.abs(r.size - p.size) <= sz * 0.08 && gap >= -sz * 0.25 && gap <= sz * 0.16 && !isWsCode(p.str.charCodeAt(p.str.length - 1)) && !isWsCode(r.str.charCodeAt(0))) {
        p.str += r.str; if (r.x1 > p.x1) p.x1 = r.x1; if (r.y0 < p.y0) p.y0 = r.y0; if (r.y1 > p.y1) p.y1 = r.y1; p.cy = (p.y0 + p.y1) * 0.5;
      } else runs.push(r);
    }
    const n = runs.length;
    let hasMath = false;
    const flags = new Uint8Array(n);
    for (let i = 0; i < n; i++) { if (isMathRun(runs[i], i > 0 ? runs[i - 1] : undefined, i + 1 < n ? runs[i + 1] : undefined)) { flags[i] = 1; hasMath = true; } }
    if (hasMath) {
      for (let i = 1; i < n; i++) {
        if (flags[i]) continue;
        const s = runs[i].str.trim(), sz = Math.max(runs[i].size, runs[i - 1].size, 10), gap = runs[i].x0 - runs[i - 1].x1;
        if (i + 1 < n && flags[i - 1] && flags[i + 1] && s.length <= 6 && !/[A-Za-z]{3,}|[\u4e00-\u9fff]/.test(s) && gap <= sz * 1.4 && runs[i + 1].x0 - runs[i].x1 <= sz * 1.4) flags[i] = 1;
        else if (flags[i - 1] && gap <= sz * 1.2 && ((/[=<>≤≥≠≈≡±∓×÷+−→←↔∈∉⊂⊃]$/.test(runs[i - 1].str.trim()) && /^[+\-−]?\d[\d.,eE%]*[)\]]*$/.test(s)) || (/^[)\]}]+$/.test(s) && gap <= sz * 0.5))) flags[i] = 1;
      }
    }
    let text = '', maxSize = 0, mathC = 0, monoC = 0, boldC = 0, italicC = 0, nonWs = 0, color = '#000000';
    let bx0 = runs[0].x0, by0 = runs[0].y0, bx1 = runs[0].x1, by1 = runs[0].y1;
    let singleFont = runs[0].fontName, multiFont = false;
    const inlineSpans = [], transParts = hasMath ? [] : null;
    for (let i = 0; i < n; ) {
      const r = runs[i];
      if (r.x0 < bx0) bx0 = r.x0; if (r.y0 < by0) by0 = r.y0; if (r.x1 > bx1) bx1 = r.x1; if (r.y1 > by1) by1 = r.y1;
      if (r.fontName !== singleFont) multiFont = true;
      if (!flags[i]) {
        const len = r.str.trim().length;
        if (r.size > maxSize) maxSize = r.size;
        if (color === '#000000' && r.color && r.color !== '#000000') color = r.color;
        nonWs += len; if (r.isMonoFont) monoC += len; if (r.bold) boldC += len; if (r.italic) italicC += len;
        const sp = text && needSp(runs[i - 1], r, text.charCodeAt(text.length - 1), r.str.charCodeAt(0)) ? ' ' : '';
        text += sp + r.str; if (transParts) transParts.push((transParts.length && sp ? ' ' : '') + r.str); i++; continue;
      }
      let j = i;
      while (j + 1 < n && flags[j + 1] && runs[j + 1].x0 - runs[j].x1 <= Math.max(runs[j].size, 10) * 1.6) j++;
      const grp = runs.slice(i, j + 1);
      for (let k = 0; k < grp.length; k++) {
        const g = grp[k], len = g.str.trim().length, prev = k === 0 ? runs[i - 1] : grp[k - 1];
        if (g.x0 < bx0) bx0 = g.x0; if (g.y0 < by0) by0 = g.y0; if (g.x1 > bx1) bx1 = g.x1; if (g.y1 > by1) by1 = g.y1;
        if (g.fontName !== singleFont) multiFont = true;
        if (g.size > maxSize) maxSize = g.size;
        if (color === '#000000' && g.color && g.color !== '#000000') color = g.color;
        nonWs += len; mathC += len; if (g.isMonoFont) monoC += len; if (g.bold) boldC += len; if (g.italic) italicC += len;
        text += (text && prev && needSp(prev, g, text.charCodeAt(text.length - 1), g.str.charCodeAt(0)) ? ' ' : '') + g.str;
      }
      const raw = grp.map((g, k) => (k > 0 && needSp(grp[k - 1], g, grp[k - 1].str.charCodeAt(grp[k - 1].str.length - 1), g.str.charCodeAt(0)) ? ' ' : '') + g.str.trim()).join('').trim();
      const strong = grp.some((g) => g.isMathFont || g.isType3 || g.script || MATH_SYM_RE.test(g.str));
      if (!raw || (!strong && grp.length === 1 && /^[A-Za-z]$/.test(raw) && !grp[0].italic)) {
        for (const g of grp) transParts.push((transParts.length ? ' ' : '') + g.str);
      } else {
        const box = mergeBbox(grp), idx = inlineSpans.length;
        inlineSpans.push({ raw, html: grp.map(renderRunHtml).join(''), bbox: { x0: r2(box.x0), y0: r2(box.y0), x1: r2(box.x1), y1: r2(box.y1) }, complex: grp.some((g) => g.isMathFont || g.isType3 || COMPLEX_MATH_RE.test(g.str)) || grp.filter((g) => g.script).length >= 2 });
        transParts.push((transParts.length && i > 0 && grp[0].x0 - runs[i - 1].x1 > grp[0].size * 0.16 ? ' ' : '') + `\u0002M${idx}\u0003`);
      }
      i = j + 1;
    }
    const clean = collapseWs(text);
    if (!clean) return null;
    const dominantFont = multiFont ? pickDominantFont(runs, (r) => r.fontName, (r) => r.str.trim().length) : singleFont;
    return { x0: bx0, y0: by0, x1: bx1, y1: by1, size: maxSize, dominantFont, text: clean, transRaw: transParts ? collapseWs(transParts.join('')) : clean, inlineSpans, mathRatio: nonWs ? mathC / nonWs : 0, monoRatio: nonWs ? monoC / nonWs : 0, boldRatio: nonWs ? boldC / nonWs : 0, italicRatio: nonWs ? italicC / nonWs : 0, color, isFraction: false };
  }

  function mergeDropCaps(itemsOut, med) {
    const dropCaps = [], lcTargets = [], dropped = new Set();
    itemsOut.forEach((it, i) => { if (isDropCap(it.text, it.size, med) && it.mathRatio < 0.5) dropCaps.push(i); else if (/^[a-z]/.test(it.text)) lcTargets.push({ idx: i, item: it }); });
    if (!dropCaps.length || !lcTargets.length) return itemsOut;
    lcTargets.sort((a, b) => a.item.y0 - b.item.y0 || a.idx - b.idx);
    const prefixMaxY1 = new Float64Array(lcTargets.length);
    for (let k = 0, m = -Infinity; k < lcTargets.length; k++) prefixMaxY1[k] = m = Math.max(m, lcTargets[k].item.y1);
    for (const i of dropCaps) {
      const cap = itemsOut[i], hi = lowerBound(lcTargets, Math.max(cap.y1, cap.y0 + med * 1.5) + 1e-6, (x) => x.item.y0);
      let bestJ = -1, bestDx = 1e9;
      for (let k = hi - 1; k >= 0; k--) {
        if (prefixMaxY1[k] <= cap.y0 && lcTargets[k].item.y0 < cap.y0 - med * 1.5) break;
        const { idx: j, item: o } = lcTargets[k], dx = o.x0 - cap.x1;
        if (!/^[a-z]/.test(o.text) || (Math.min(cap.y1, o.y1) - Math.max(cap.y0, o.y0) <= 0 && Math.abs(o.y0 - cap.y0) > med * 1.5)) continue;
        if (dx >= -med * 0.5 && dx <= med * 2.5 && (dx < bestDx || (dx === bestDx && j < bestJ))) { bestDx = dx; bestJ = j; }
      }
      if (bestJ >= 0) { const t = itemsOut[bestJ], ch = cap.text.trim(); t.text = ch + t.text; t.transText = ch + (t.transText || t.text.slice(ch.length)); t.x0 = Math.min(t.x0, cap.x0); t.y0 = Math.min(t.y0, cap.y0); dropped.add(i); }
    }
    return itemsOut.filter((_, i) => !dropped.has(i));
  }

  function detectFractions(segments, hLines, med, pageW) {
    const shortH = hLines.filter((l) => l.len >= 6 && l.len <= Math.min(220, pageW * 0.42));
    if (!shortH.length || segments.length < 2) return segments;
    segments.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const dropped = new Set(), maxDy = med * 0.9, winY = med * 2.8;
    for (const bar of shortH) {
      const above = [], below = [];
      for (let i = lowerBound(segments, bar.cy - winY, (s) => s.y0); i < segments.length; i++) {
        if (dropped.has(i)) continue;
        const s = segments[i]; if (s.y0 > bar.cy + maxDy + 2) break;
        const ov = Math.min(s.x1, bar.x1 + 3) - Math.max(s.x0, bar.x0 - 3);
        if (ov <= 0 || ov < Math.min(s.x1 - s.x0, bar.len) * 0.45) continue;
        if (s.y1 <= bar.cy + 2 && bar.cy - s.y1 <= maxDy) above.push(i);
        else if (s.y0 >= bar.cy - 2 && s.y0 - bar.cy <= maxDy) below.push(i);
      }
      if (above.length === 1 && below.length === 1) {
        const a = segments[above[0]], b = segments[below[0]];
        if (a.text.length <= 40 && b.text.length <= 40 && !/[.!?。！？]$/.test(a.text)) {
          const box = mergeBbox([a, b, bar]), combined = `(${a.text})/(${b.text})`;
          Object.assign(a, box, { text: combined, transRaw: '\u0002M0\u0003', mathRatio: 1, isFraction: true, inlineSpans: [{ raw: combined, html: `<span class="math-frac">${escapeHtml(a.text)}/${escapeHtml(b.text)}</span>`, bbox: { x0: r2(box.x0), y0: r2(box.y0), x1: r2(box.x1), y1: r2(box.y1) }, complex: true }] });
          dropped.add(below[0]);
        }
      }
    }
    return dropped.size ? segments.filter((_, i) => !dropped.has(i)) : segments;
  }

  function assembleBlockFormulas(lines) {
    const formulas = [], transLines = [];
    for (const ln of lines) {
      let s = ln.transRaw || ln.text;
      if (ln.inlineSpans?.length) s = s.replace(/\u0002M(\d+)\u0003/g, (_, idx) => { const sp = ln.inlineSpans[Number(idx)]; if (!sp) return ''; const id = 'm' + formulas.length; formulas.push({ id, placeholder: `{${id}}`, raw: sp.raw, html: sp.html, bbox: sp.bbox, complex: Boolean(sp.complex) }); return `{${id}}`; });
      transLines.push(s);
    }
    return { transText: joinLines(transLines), formulas };
  }

  function classifyBlock(blk, med, pageW, pageH, graphics) {
    const txt = blk.text, cy = (blk.y0 + blk.y1) * 0.5, w = blk.x1 - blk.x0, h = blk.y1 - blk.y0;
    if ((cy < pageH * 0.055 || cy > pageH * 0.945) && (PAGE_NUM_RE.test(txt) || (txt.length <= 2 && !CJK_RE.test(txt)))) return { kind: 'artifact', translatable: false };
    if (blk.lineCount === 1 && txt.length < 75 && blk.size <= med * 1.05 && (blk.y1 < pageH * 0.048 || blk.y0 > pageH * 0.955)) return { kind: 'artifact', translatable: false };
    if (CAPTION_RE.test(txt) && blk.size <= med * 1.18) return { kind: 'caption', translatable: true };
    const fig = findRegion(graphics.figureRegions, blk);
    if (fig && txt.length < 220 && w * h <= (fig.x1 - fig.x0) * (fig.y1 - fig.y0) * 1.05) return { kind: 'figure-text', translatable: false };
    if (findRegion(graphics.tableRegions, blk)) return { kind: 'table-cell', translatable: !(NUM_CELL_RE.test(txt) || !/\p{L}/u.test(txt)) };
    if (blk.monoRatio >= 0.65 || (blk.monoRatio >= 0.4 && CODE_KW_RE.test(txt))) return { kind: 'code', translatable: false };
    const proseWords = (txt.match(PROSE_WORD_RE) || []).length, centered = Math.abs((blk.x0 + blk.x1) * 0.5 - pageW * 0.5) <= pageW * 0.12 && w < pageW * 0.72;
    if (EQ_NUM_RE.test(txt) || blk.hasFraction || (blk.mathRatio >= 0.55 && proseWords <= 2) || (centered && blk.mathRatio >= 0.38 && MATH_SYM_RE.test(txt) && proseWords <= 3)) return { kind: 'formula', translatable: false };
    const isHeading = (blk.size >= med * 1.22 && txt.length < 200) || (blk.boldRatio >= 0.8 && blk.lineCount <= 2 && txt.length < 140 && !/[.。!?！？]$/.test(txt) && (blk.size >= med * 1.04 || HEADING_NUM_RE.test(txt)));
    return isHeading ? { kind: 'heading', translatable: true } : { kind: 'paragraph', translatable: /\p{L}/u.test(txt) };
  }

  function detectColumns(items, pageW, med) {
    const cols = [], clean = [];
    for (const it of items) {
      if (it.x1 - it.x0 > pageW * 0.56) continue;
      const c = cols.find((b) => isSameColumn(b.x0, b.x1, it.x0, it.x1, med));
      if (c) { c.x0 = Math.min(c.x0, it.x0); c.x1 = Math.max(c.x1, it.x1); } else cols.push({ x0: it.x0, x1: it.x1, idx: 0 });
    }
    for (const c of cols.sort((a, b) => a.x0 - b.x0)) {
      const p = clean[clean.length - 1];
      if (p && c.x0 < p.x1 - med * 0.5) { p.x0 = Math.min(p.x0, c.x0); p.x1 = Math.max(p.x1, c.x1); } else clean.push(c);
    }
    clean.forEach((c, i) => { c.idx = i; });
    const pb = items.length ? mergeBbox(items) : { x0: 0, x1: pageW };
    return { cols: clean, pageX0: pb.x0, pageX1: pb.x1 };
  }

  function detectAlignment(blk, lines, colX0, colX1, med) {
    const colW = Math.max(1, colX1 - colX0), lGap = blk.x0 - colX0, rGap = colX1 - blk.x1;
    if (lines.length >= 2 && lines.slice(0, -1).some((l) => (l.x0 - colX0) <= med * 2.2 && (colX1 - l.x1) <= med * 1.5)) return 'justify';
    if (blk.x1 - blk.x0 < colW * 0.85 && Math.abs(lGap - rGap) <= Math.max(14, colW * 0.1) && lGap > med) return 'center';
    return rGap <= med * 1.2 && lGap > colW * 0.28 ? 'right' : 'left';
  }

  function computeSafeBottoms(blocks, graphics, pageH) {
    const obs = blocks.map((b) => ({ x0: b.bbox.x0, y0: b.bbox.y0, x1: b.bbox.x1, self: b }))
      .concat(graphics.figureRegions.map((f) => ({ x0: f.x0, y0: f.y0, x1: f.x1, self: null })))
      .concat(graphics.hLines.filter((l) => l.len >= 60).map((l) => ({ x0: l.x0, y0: l.y0, x1: l.x1, self: null })))
      .sort((a, b) => a.y0 - b.y0);
    const floor = r2(pageH * 0.96);
    for (const b of blocks) {
      let best = floor;
      for (let k = lowerBound(obs, b.bbox.y1 - 2, (o) => o.y0); k < obs.length; k++) {
        const ob = obs[k]; if (ob.y0 >= best) break;
        if (ob.self !== b && Math.min(b.bbox.x1, ob.x1) - Math.max(b.bbox.x0, ob.x0) > 2) { best = ob.y0; break; }
      }
      b.safeBottom = r2(Math.max(b.bbox.y1, best));
    }
  }

  function extractPageBlocks(items, viewport, pageNum, opts) {
    const pNum = Number.isFinite(Number(pageNum)) && Number(pageNum) >= 1 ? Math.floor(Number(pageNum)) : 1;
    const pageW = Number(viewport?.width) > 0 ? Number(viewport.width) : 600, pageH = Number(viewport?.height) > 0 ? Number(viewport.height) : 800;
    const vpT = Array.isArray(viewport?.transform) && viewport.transform.length >= 6 ? viewport.transform : [1, 0, 0, -1, 0, pageH];
    const graphics = opts?.graphics || { images: [], hLines: [], vLines: [], rects: [], figureRegions: [], tableRegions: [], textColors: [], maxImageCoverage: 0 };
    const { runs, sizes, rotatedRuns, totalChars, garbledRatio } = normalizeRuns(Array.isArray(items) ? items : [], vpT, opts);
    const meta = { width: r2(pageW), height: r2(pageH), medianFontSize: 10, garbledRatio, isScanned: totalChars < 30 && graphics.maxImageCoverage > 0.35, artifacts: [], graphics: { images: graphics.images, figureRegions: graphics.figureRegions, tableRegions: graphics.tableRegions, hLinesCount: graphics.hLines.length, vLinesCount: graphics.vLines.length } };
    for (const rr of rotatedRuns) if (rr.x1 < pageW * 0.12 || rr.x0 > pageW * 0.88) meta.artifacts.push({ text: rr.str.trim(), bbox: { x0: r2(rr.x0), y0: r2(rr.y0), x1: r2(rr.x1), y1: r2(rr.y1) }, reason: 'rotated-margin' });
    if (!runs.length) return { page: pNum, width: meta.width, height: meta.height, blocks: [], meta };

    sizes.sort((a, b) => a - b);
    const med = sizes[Math.floor(sizes.length / 2)] || 10; meta.medianFontSize = r2(med);

    let lineSegments = [];
    const baseRuns = [], smallRuns = [], yBands = [], orphanSmall = [];
    const pushSeg = (rs) => { const seg = buildLineSegment(rs); if (seg) lineSegments.push(seg); };
    for (const r of runs) { if (isDropCap(r.str, r.size, med) && !r.isMathFont) pushSeg([r]); else if (r.size < med * 0.72) smallRuns.push(r); else baseRuns.push(r); }
    const clusterBands = (list) => {
      list.sort((a, b) => a.cy - b.cy || a.x0 - b.x0);
      for (const r of list) {
        const last = yBands[yBands.length - 1];
        if (last && Math.abs(r.cy - last.cy) <= Math.max(r.size, last.maxSize) * 0.45) {
          last.cy = (last.cy * last.runs.length + r.cy) / (last.runs.length + 1);
          last.maxSize = Math.max(last.maxSize, r.size); last.minY0 = Math.min(last.minY0, r.y0); last.maxY1 = Math.max(last.maxY1, r.y1); last.runs.push(r);
        } else yBands.push({ cy: r.cy, maxSize: r.size, minY0: r.y0, maxY1: r.y1, runs: [r] });
      }
    };
    clusterBands(baseRuns);
    if (smallRuns.length && yBands.length) {
      yBands.sort((a, b) => a.cy - b.cy);
      for (const sr of smallRuns) {
        const lo = lowerBound(yBands, sr.cy, (b) => b.cy); let best = null, bestDy = Infinity;
        for (let k = Math.max(0, lo - 2); k <= Math.min(yBands.length - 1, lo + 1); k++) {
          const b = yBands[k], tol = b.maxSize * 0.48;
          if (sr.cy < b.minY0 - tol || sr.cy > b.maxY1 + tol || !b.runs.some((br) => sr.x0 <= br.x1 + b.maxSize * 1.2 && sr.x1 >= br.x0 - b.maxSize * 1.2)) continue;
          const dy = Math.abs(sr.cy - b.cy); if (dy < bestDy) { bestDy = dy; best = b; }
        }
        if (best && sr.size < best.maxSize * 0.82) { sr.script = sr.cy < best.cy - best.maxSize * 0.14 ? 'sup' : sr.cy > best.cy + best.maxSize * 0.14 ? 'sub' : ''; best.runs.push(sr); }
        else orphanSmall.push(sr);
      }
    } else orphanSmall.push(...smallRuns);
    if (orphanSmall.length) clusterBands(orphanSmall);

    const vLinesS = graphics.vLines.length > 1 ? graphics.vLines.slice().sort((a, b) => a.cx - b.cx) : graphics.vLines;
    const hLinesS = graphics.hLines.length > 1 ? graphics.hLines.slice().sort((a, b) => a.cy - b.cy) : graphics.hLines;
    for (const band of yBands) {
      const row = band.runs.sort((a, b) => a.x0 - b.x0);
      let segRuns = [row[0]], segMaxX1 = row[0].x1;
      for (let i = 1; i < row.length; i++) {
        const cur = row[i], prev = row[i - 1], gap = cur.x0 - segMaxX1;
        const bar = gap > 1 && hasBarrier(vLinesS, 'cx', segMaxX1, cur.x0, (v) => v.y0 <= Math.max(cur.y1, prev.y1) + 2 && v.y1 >= Math.min(cur.y0, prev.y0) - 2);
        if (bar || gap > Math.max(Math.max(cur.size, prev.size) * 0.95, 8.5)) { pushSeg(segRuns); segRuns = [cur]; segMaxX1 = cur.x1; }
        else { segRuns.push(cur); segMaxX1 = Math.max(segMaxX1, cur.x1); }
      }
      pushSeg(segRuns);
    }
    lineSegments = detectFractions(lineSegments, graphics.hLines, med, pageW);

    lineSegments.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const openBlocks = [], itemsOut = [], maxBlockGap = med * 0.65;
    const flushBlock = (lines) => {
      const joined = lines.length ? joinLines(lines.map((l) => l.text)) : ''; if (!joined) return;
      const box = mergeBbox(lines), { transText, formulas } = assembleBlockFormulas(lines);
      let len = 0, mathW = 0, monoW = 0, boldW = 0, italicW = 0, sizeW = 0, hasFraction = false;
      for (const l of lines) { const w = Math.max(1, l.text.length); len += w; mathW += l.mathRatio * w; monoW += l.monoRatio * w; boldW += l.boldRatio * w; italicW += l.italicRatio * w; sizeW += l.size * w; if (l.isFraction) hasFraction = true; }
      const avgSize = sizeW / len, nonBlack = lines.find((l) => l.color && l.color !== '#000000');
      itemsOut.push({ ...box, size: avgSize, lineHeight: calcLineHeight(lines, avgSize), dominantFont: pickDominantFont(lines, (l) => l.dominantFont, (l) => l.text.length), lineCount: lines.length, text: joined, transText, formulas, lines, mathRatio: mathW / len, monoRatio: monoW / len, boldRatio: boldW / len, italicRatio: italicW / len, hasFraction, color: nonBlack ? nonBlack.color : '#000000' });
    };
    for (const ln of lineSegments) {
      let write = 0;
      for (let i = 0; i < openBlocks.length; i++) { const blk = openBlocks[i]; if (ln.y0 - blk.lines[blk.lines.length - 1].y1 > maxBlockGap) flushBlock(blk.lines); else openBlocks[write++] = blk; }
      openBlocks.length = write;
      if (isDropCap(ln.text, ln.size, med) && ln.mathRatio < 0.5) { flushBlock([ln]); continue; }
      const lnTbl = findRegion(graphics.tableRegions, ln);
      let bestIdx = -1, bestDist = 1e9;
      for (let i = openBlocks.length - 1; i >= 0; i--) {
        const blk = openBlocks[i], prev = blk.lines[blk.lines.length - 1], gap = ln.y0 - prev.y1, sDiff = Math.abs(ln.size - prev.size);
        if (lnTbl || blk.inTable) { if (!lnTbl || !blk.inTable || gap < -med * 0.2 || gap > med * 0.35 || Math.abs(ln.x0 - blk.minX0) > med * 1.2) continue; }
        else {
          if (gap < -med * 0.3 || gap > Math.max(1, prev.y1 - prev.y0, ln.y1 - ln.y0) * 0.45 || !isSameColumn(blk.minX0, blk.maxX1, ln.x0, ln.x1, med)) continue;
          if (sDiff >= med * 0.15 || (sDiff >= med * 0.07 && prev.dominantFont && ln.dominantFont && prev.dominantFont !== ln.dominantFont)) continue;
          if ((ln.x0 - blk.minX0 > med * 0.8 && SENT_END_RE.test(prev.text.trimEnd())) || BULLET_RE.test(ln.text.trimStart()) || (prev.monoRatio >= 0.7) !== (ln.monoRatio >= 0.7) || CAPTION_RE.test(ln.text)) continue;
          if (hasBarrier(hLinesS, 'cy', prev.y1 - 1, ln.y0 + 1, (h) => h.len >= 40 && Math.min(h.x1, ln.x1) - Math.max(h.x0, ln.x0) > 10)) continue;
        }
        if (Math.abs(gap) < bestDist) { bestDist = Math.abs(gap); bestIdx = i; }
      }
      if (bestIdx >= 0) { const b = openBlocks[bestIdx]; b.lines.push(ln); b.minX0 = Math.min(b.minX0, ln.x0); b.maxX1 = Math.max(b.maxX1, ln.x1); }
      else openBlocks.push({ minX0: ln.x0, maxX1: ln.x1, lines: [ln], inTable: Boolean(lnTbl) });
    }
    for (const blk of openBlocks) flushBlock(blk.lines);

    const sorted = xySort(mergeDropCaps(itemsOut, med), Math.max(6, med * 0.85), Math.max(5, med * 0.55)), merged = [];
    for (const it of sorted) {
      const prev = merged[merged.length - 1];
      if (prev) {
        const gap = it.y0 - prev.y1, pt = prev.text.trimEnd();
        const prevSub = prev.lineCount <= 2 && prev.text.length < 120 && prev.size - it.size >= med * 0.07 && Boolean(prev.dominantFont && it.dominantFont && prev.dominantFont !== it.dominantFont);
        const sameSp = (prev.monoRatio >= 0.65) === (it.monoRatio >= 0.65) && !prev.hasFraction && !it.hasFraction && prev.mathRatio < 0.55 && it.mathRatio < 0.55;
        const inSp = Boolean(findRegion(graphics.tableRegions, prev) || findRegion(graphics.tableRegions, it) || findRegion(graphics.figureRegions, prev) || findRegion(graphics.figureRegions, it));
        if (!inSp && sameSp && !CAPTION_RE.test(it.text) && isSameColumn(prev.x0, prev.x1, it.x0, it.x1, med) && Math.abs(it.size - prev.size) <= med * 0.25 && gap >= -med * 0.3 && gap <= med * 1.5 &&
            (!SENT_END_RE.test(pt) || pt.endsWith('-')) && prev.size < med * 1.25 && !prevSub && !BULLET_RE.test(it.text.trimStart())) {
          prev.lines = prev.lines.concat(it.lines); prev.text = joinLines([prev.text, it.text]);
          const re = assembleBlockFormulas(prev.lines); prev.transText = re.transText; prev.formulas = re.formulas;
          prev.x0 = Math.min(prev.x0, it.x0); prev.x1 = Math.max(prev.x1, it.x1); prev.y1 = Math.max(prev.y1, it.y1);
          prev.lineCount += it.lineCount; prev.lineHeight = calcLineHeight(prev.lines, prev.size); continue;
        }
      }
      merged.push(it);
    }

    const classified = [];
    for (const it of merged) {
      const txt = it.text.trim(); if (!txt) continue;
      const cls = classifyBlock(it, med, pageW, pageH, graphics);
      if (cls.kind === 'artifact') meta.artifacts.push({ text: txt, bbox: { x0: r2(it.x0), y0: r2(it.y0), x1: r2(it.x1), y1: r2(it.y1) }, reason: 'margin' });
      else classified.push({ it, txt, cls });
    }
    const { cols, pageX0, pageX1 } = detectColumns(classified.map((c) => c.it), pageW, med);
    const blocks = classified.map(({ it, txt, cls }, idx) => {
      const wide = cols.length >= 2 && it.x1 - it.x0 > pageW * 0.56;
      const col = wide ? { x0: pageX0, x1: pageX1, idx: -1 } : (cols.find((c) => isSameColumn(c.x0, c.x1, it.x0, it.x1, med)) || { x0: it.x0, x1: it.x1, idx: 0 });
      const firstIndent = it.lines.length >= 2 ? r2(Math.max(0, it.lines[0].x0 - Math.min(...it.lines.slice(1).map((l) => l.x0)))) : 0;
      return { id: `p${pNum}-b${idx}`, kind: cls.kind, translatable: cls.translatable, text: txt, transText: cls.translatable ? (it.transText || txt) : txt, formulas: cls.translatable ? it.formulas : [], bbox: { x0: r2(it.x0), y0: r2(it.y0), x1: r2(it.x1), y1: r2(it.y1) }, fontSize: r2(it.size), lineHeight: r2(it.lineHeight), lineCount: it.lineCount, bold: it.boldRatio >= 0.6, italic: it.italicRatio >= 0.6, align: detectAlignment(it, it.lines, col.x0, col.x1, med), color: it.color || '#000000', firstIndent, column: col.idx, safeBottom: r2(pageH * 0.96), continuesToNext: false, continuedFromPrev: false, mergeGroupId: '' };
    });
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind !== 'formula' || !EQ_NUM_RE.test(b.text)) continue;
      const host = blocks.find((h) => h !== b && h.kind === 'formula' && !EQ_NUM_RE.test(h.text) && Math.min(h.bbox.y1, b.bbox.y1) - Math.max(h.bbox.y0, b.bbox.y0) > 0 && b.bbox.x0 > h.bbox.x1 - 4);
      if (host) { host.bbox = { x0: Math.min(host.bbox.x0, b.bbox.x0), y0: Math.min(host.bbox.y0, b.bbox.y0), x1: Math.max(host.bbox.x1, b.bbox.x1), y1: Math.max(host.bbox.y1, b.bbox.y1) }; host.eqNum = b.text; blocks.splice(i, 1); }
    }
    blocks.forEach((b, idx) => { b.id = `p${pNum}-b${idx}`; });
    computeSafeBottoms(blocks, graphics, pageH);
    return { page: pNum, width: meta.width, height: meta.height, blocks, meta };
  }

  /** 文档级跨页分析：重复页眉/页脚去噪 + 跨页断段语义衔接 */
  function analyzeDocumentLayout(pages) {
    if (!Array.isArray(pages) || pages.length < 2) return pages || [];
    if (pages.length >= 3) {
      const sigCounts = new Map(), cands = [], normSig = (t) => String(t || '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
      for (const pg of pages) {
        const h = Number(pg?.height || pg?.meta?.height) || 800;
        for (const blk of pg?.blocks || []) {
          if (!blk?.bbox || blk.lineCount > 1 || blk.text.length > 90) continue;
          const isTop = blk.bbox.y1 < h * 0.11, isBot = blk.bbox.y0 > h * 0.89;
          if (!isTop && !isBot) continue;
          const key = (isTop ? 'T:' : 'B:') + Math.round(((blk.bbox.y0 + blk.bbox.y1) * 0.5) / 10) + ':' + normSig(blk.text);
          if (key.length > 5) { sigCounts.set(key, (sigCounts.get(key) || 0) + 1); cands.push({ blk, key }); }
        }
      }
      const threshold = Math.max(2, Math.ceil(pages.length * 0.4)), drop = new Set();
      for (const c of cands) if ((sigCounts.get(c.key) || 0) >= threshold) drop.add(c.blk);
      if (drop.size) for (const pg of pages) if (Array.isArray(pg?.blocks)) {
        pg.blocks = pg.blocks.filter((b) => { if (!drop.has(b)) return true; (pg.meta ||= { artifacts: [] }).artifacts = (pg.meta.artifacts || []).concat({ text: b.text, bbox: b.bbox, reason: 'running-header-footer' }); return false; });
      }
    }
    for (let i = 0; i + 1 < pages.length; i++) {
      const cur = pages[i]?.blocks || [], nxt = pages[i + 1]?.blocks || [];
      let tail = null, head = null;
      for (let k = cur.length - 1; k >= 0; k--) { if (cur[k].kind === 'paragraph' && cur[k].translatable) { tail = cur[k]; break; } if (cur[k].kind === 'heading') break; }
      for (let k = 0; k < nxt.length; k++) { if (nxt[k].kind === 'paragraph' && nxt[k].translatable) { head = nxt[k]; break; } if (nxt[k].kind === 'heading') break; }
      if (!tail || !head) continue;
      const tEnd = tail.text.trimEnd(), hStart = head.text.trimStart();
      if ((!SENT_END_RE.test(tEnd) || /[A-Za-z]-$/.test(tEnd)) && Math.abs((tail.fontSize || 10) - (head.fontSize || 10)) <= Math.max(1.5, (tail.fontSize || 10) * 0.18) &&
          ((!BULLET_RE.test(hStart) && (head.firstIndent || 0) <= (head.fontSize || 10) * 0.6) || /^[a-z]/.test(hStart))) {
        const gid = tail.mergeGroupId || ('mg-' + tail.id);
        tail.continuesToNext = true; head.continuedFromPrev = true; tail.mergeGroupId = head.mergeGroupId = gid;
      }
    }
    return pages;
  }

  /** 将页面块构建为待翻译单元（合并跨页断段并重编公式占位符） */
  function buildTranslationUnits(pages) {
    const units = [], byGroup = new Map();
    for (const pg of pages || []) for (const blk of pg?.blocks || []) {
      if (!blk.translatable) continue;
      if (blk.mergeGroupId) {
        let u = byGroup.get(blk.mergeGroupId);
        if (!u) { u = { key: blk.mergeGroupId, blocks: [], text: '', formulas: [] }; byGroup.set(blk.mergeGroupId, u); units.push(u); }
        u.blocks.push(blk);
      } else units.push({ key: blk.id, blocks: [blk], text: blk.transText || blk.text, formulas: blk.formulas || [] });
    }
    for (const u of units) {
      if (u.blocks.length <= 1) continue;
      const parts = [], mergedF = [];
      for (const blk of u.blocks) {
        const base = mergedF.length;
        parts.push((blk.transText || blk.text).replace(/\{m(\d+)\}/g, (_, n) => `{m${base + Number(n)}}`));
        for (const f of blk.formulas || []) { const id = 'm' + mergedF.length; mergedF.push({ ...f, id, placeholder: `{${id}}`, sourceBlockId: blk.id }); }
      }
      u.text = joinLines(parts); u.formulas = mergedF;
    }
    return units;
  }

  /** 将合并翻译后的跨页译文按句边界/比例精准回填且不切碎 {mN} 占位符 */
  function distributeMergedTranslation(translatedText, blocks) {
    const full = String(translatedText || '').trim();
    if (!Array.isArray(blocks) || !blocks.length) return [];
    if (blocks.length === 1) return [full];
    const weights = blocks.map((b) => Math.max(1, (b.text || '').length)), out = [];
    let cursor = 0, remW = weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < blocks.length; i++) {
      if (i === blocks.length - 1) { out.push(full.slice(cursor).trim()); break; }
      let cut = clamp(cursor + Math.round((full.length - cursor) * (weights[i] / remW)), cursor + 1, Math.max(cursor + 1, full.length - 1));
      remW -= weights[i];
      const win = Math.max(12, Math.round(full.length * 0.12));
      let best = -1, bestD = Infinity;
      for (const re of [/[。！？.!?;；]/, /[，,、\s]/]) {
        for (let p = Math.max(cursor + 1, cut - win); p <= Math.min(full.length - 1, cut + win); p++) if (re.test(full[p - 1])) { const d = Math.abs(p - cut); if (d < bestD) { bestD = d; best = p; } }
        if (best > 0) break;
      }
      if (best > 0) cut = best;
      const phRe = /\{m\d+\}/g; let m;
      while ((m = phRe.exec(full)) !== null) if (m.index < cut && cut < m.index + m[0].length) { cut = m.index > cursor ? m.index : m.index + m[0].length; break; }
      out.push(full.slice(cursor, cut).trim()); cursor = cut;
    }
    return out;
  }

  function restoreFormulaPlaceholders(translatedText, formulas, formatter) {
    const src = String(translatedText || '');
    if (!Array.isArray(formulas) || !formulas.length) return src;
    const byId = Object.create(null);
    for (const f of formulas) byId[f.id] = f;
    return src.replace(/\{\s*m\s*(\d+)\s*\}/gi, (match, num) => { const f = byId['m' + num]; return !f ? match : (typeof formatter === 'function' ? formatter(f) : f.raw); });
  }

  return { joinLines, xySort, extractPageGraphics, extractPageBlocks, analyzeDocumentLayout, buildTranslationUnits, distributeMergedTranslation, restoreFormulaPlaceholders };
});
