/* ==========================================================================
   FolioPrism（棱阅）—— PDF 原生视口图层渲染：交互文本层、背景采样、公式芯片与防溢出排版
   ========================================================================== */

const SAFE_INLINE_TAGS = new Set(['I', 'SUB', 'SUP', 'SPAN', 'B', 'EM', 'STRONG']);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const median = (arr) => {
  if (!arr.length) return 255;
  arr.sort((a, b) => a - b);
  return arr[arr.length >> 1];
};

function parseHexColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function getSlotPixels(slot) {
  if (!slot?.srcCanvas || !slot.srcCanvas.width || !slot.srcCanvas.height) return null;
  if (slot.pagePixels) return slot.pagePixels;
  try {
    const ctx = slot.srcCanvas.getContext?.('2d');
    if (!ctx || typeof ctx.getImageData !== 'function') return null;
    const img = ctx.getImageData(0, 0, slot.srcCanvas.width, slot.srcCanvas.height);
    if (img?.data?.length) return (slot.pagePixels = { data: img.data, width: slot.srcCanvas.width, height: slot.srcCanvas.height });
  } catch (_) {}
  return null;
}

/** 从已渲染页面 Canvas 边界采样中位数背景色并计算高对比度前景色 */
export function sampleBlockBgColor(slot, bbox, pageW, pageH, blockColor) {
  const fallback = { bg: '#ffffff', fg: blockColor || '#1a1d24', isDark: false };
  const px = getSlotPixels(slot);
  if (!px || !bbox || !pageW || !pageH) return fallback;
  const sx = px.width / pageW, sy = px.height / pageH;
  const x0 = clamp(Math.floor(bbox.x0 * sx) - 1, 0, px.width - 1);
  const x1 = clamp(Math.ceil(bbox.x1 * sx) + 1, 0, px.width - 1);
  const y0 = clamp(Math.floor(bbox.y0 * sy) - 1, 0, px.height - 1);
  const y1 = clamp(Math.ceil(bbox.y1 * sy) + 1, 0, px.height - 1);
  const rs = [], gs = [], bs = [];
  const pushPt = (x, y) => {
    const idx = (y * px.width + x) * 4;
    if (px.data[idx + 3] < 200) return;
    rs.push(px.data[idx]); gs.push(px.data[idx + 1]); bs.push(px.data[idx + 2]);
  };
  for (let i = 0; i <= 4; i++) {
    const t = i / 4;
    const rx = Math.round(x0 + (x1 - x0) * t), ry = Math.round(y0 + (y1 - y0) * t);
    pushPt(rx, y0); pushPt(rx, y1);
    if (i > 0 && i < 4) { pushPt(x0, ry); pushPt(x1, ry); }
  }
  if (!rs.length) return fallback;
  const r = median(rs), g = median(gs), b = median(bs);
  const bgLum = 0.299 * r + 0.587 * g + 0.114 * b;
  const isDark = bgLum < 135;
  let fg = isDark ? '#f3f4f6' : '#1a1d24';
  const parsed = parseHexColor(blockColor);
  if (parsed && Math.abs((0.299 * parsed.r + 0.587 * parsed.g + 0.114 * parsed.b) - bgLum) >= 70) fg = blockColor;
  return { bg: `rgb(${r},${g},${b})`, fg, isDark };
}

function makeTextNode(text) {
  return typeof document.createTextNode === 'function'
    ? document.createTextNode(text)
    : Object.assign(document.createElement('span'), { textContent: text });
}

/** 安全构建轻量行内公式节点（仅允许白名单内联标签，零 innerHTML 注入面） */
export function appendSafeFormulaHtml(parent, html, fallbackText) {
  const wrap = document.createElement('span');
  wrap.className = 'pdf-formula-inline';
  const raw = String(html || '');
  if (!raw || raw.indexOf('<') < 0) {
    wrap.textContent = fallbackText || raw;
    parent.appendChild(wrap);
    return;
  }
  const stack = [wrap];
  const re = /<(\/?)(i|sub|sup|span|b|em|strong)\b[^>]*>|([^<]+)/gi;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m[3] != null) {
      const txt = m[3].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"');
      if (txt) stack[stack.length - 1].appendChild(makeTextNode(txt));
    } else if (m[1]) {
      const closeTag = m[2].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) if (stack[i].tagName === closeTag) { stack.length = i; break; }
    } else {
      const tag = m[2].toUpperCase();
      if (!SAFE_INLINE_TAGS.has(tag)) continue;
      const el = document.createElement(tag.toLowerCase());
      stack[stack.length - 1].appendChild(el);
      stack.push(el);
    }
  }
  if (!wrap.textContent && fallbackText) wrap.textContent = fallbackText;
  parent.appendChild(wrap);
}

/** 将复杂行内公式直接从高 DPI 原页 Canvas 精确裁剪为行内图像芯片 */
export function createFormulaChip(formula, srcCanvas, pageW, pageH, scale) {
  if (!formula?.bbox || !srcCanvas?.width || !srcCanvas?.height || !pageW || !pageH) return null;
  const pad = 1.5;
  const bx0 = clamp(formula.bbox.x0 - pad, 0, pageW), by0 = clamp(formula.bbox.y0 - pad, 0, pageH);
  const bx1 = clamp(formula.bbox.x1 + pad, bx0 + 2, pageW), by1 = clamp(formula.bbox.y1 + pad, by0 + 2, pageH);
  const sx = srcCanvas.width / pageW, sy = srcCanvas.height / pageH;
  const cx = Math.floor(bx0 * sx), cy = Math.floor(by0 * sy);
  const cw = Math.max(2, Math.ceil((bx1 - bx0) * sx)), ch = Math.max(2, Math.ceil((by1 - by0) * sy));
  const chip = document.createElement('canvas');
  chip.className = 'pdf-formula-chip';
  chip.width = cw; chip.height = ch;
  const ctx = chip.getContext?.('2d');
  if (!ctx || typeof ctx.drawImage !== 'function') return null;
  try { ctx.drawImage(srcCanvas, cx, cy, cw, ch, 0, 0, cw, ch); } catch (_) { return null; }
  if (chip.style) {
    chip.style.width = ((bx1 - bx0) * scale).toFixed(1) + 'px';
    chip.style.height = ((by1 - by0) * scale).toFixed(1) + 'px';
  }
  chip.title = formula.raw || '';
  chip.setAttribute?.('aria-label', formula.raw || '公式');
  return chip;
}

function estimateTextUnits(text) {
  let u = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    u += c === 32 ? 0.3 : c > 0x2e7f ? 1.0 : 0.54;
  }
  return u;
}

export function buildPlainRestoredText(translated, formulas) {
  const layout = window.FolioPdfLayout;
  if (typeof layout?.restoreFormulaPlaceholders === 'function') {
    return layout.restoreFormulaPlaceholders(translated, formulas, (f) => f.raw || '');
  }
  return String(translated || '');
}

/** 构建交互透明文本层（Layer 2），统一 data-block-id 支持划词/查词/批注/Ctrl+F */
export function buildTextLayer(slot, layout, scale, blockById) {
  if (!slot?.textLayer) return;
  slot.textLayer.innerHTML = '';
  const blocks = layout?.blocks || [];
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : slot.textLayer;
  for (const blk of blocks) {
    if (!blk?.bbox) continue;
    blockById?.set(blk.id, { blk, slot });
    const bEl = document.createElement('div');
    bEl.className = 'pdf-text-block';
    bEl.dataset.blockId = blk.id;
    bEl.dataset.page = String(slot.page);
    bEl.dataset.kind = blk.kind || 'paragraph';
    if (bEl.style) {
      bEl.style.left = (blk.bbox.x0 * scale).toFixed(1) + 'px';
      bEl.style.top = (blk.bbox.y0 * scale).toFixed(1) + 'px';
      bEl.style.width = Math.max(10, (blk.bbox.x1 - blk.bbox.x0) * scale).toFixed(1) + 'px';
      bEl.style.height = Math.max(10, (blk.bbox.y1 - blk.bbox.y0) * scale).toFixed(1) + 'px';
    }
    const lines = Array.isArray(blk.lines) && blk.lines.length
      ? blk.lines
      : [{ text: blk.text, x0: blk.bbox.x0, y0: blk.bbox.y0, x1: blk.bbox.x1, y1: blk.bbox.y1, size: blk.fontSize || 10 }];
    for (let li = 0; li < lines.length; li++) {
      const ln = lines[li], span = document.createElement('span');
      span.className = 'pdf-text-line';
      span.textContent = (ln.text || '') + (li + 1 < lines.length ? ' ' : '');
      if (span.style) {
        span.style.left = Math.max(0, (ln.x0 - blk.bbox.x0) * scale).toFixed(1) + 'px';
        span.style.top = Math.max(0, (ln.y0 - blk.bbox.y0) * scale).toFixed(1) + 'px';
        span.style.width = Math.max(8, (ln.x1 - ln.x0) * scale).toFixed(1) + 'px';
        span.style.fontSize = Math.max(6, (ln.size || blk.fontSize || 10) * scale).toFixed(1) + 'px';
        span.style.lineHeight = '1.15';
      }
      bEl.appendChild(span);
    }
    frag.appendChild(bEl);
  }
  if (frag !== slot.textLayer) slot.textLayer.appendChild(frag);
}

export function renderTranslatedContent(contentEl, rawTranslated, blk, slot, scale) {
  contentEl.innerHTML = '';
  const byId = Object.create(null);
  for (const f of Array.isArray(blk.formulas) ? blk.formulas : []) byId[f.id] = f;
  for (const part of String(rawTranslated || '').split(/(\{\s*m\s*\d+\s*\})/gi)) {
    if (!part) continue;
    const fm = /^\{\s*m\s*(\d+)\s*\}$/i.exec(part);
    const f = fm ? byId['m' + fm[1]] : null;
    if (!f) { contentEl.appendChild(makeTextNode(part)); continue; }
    const chip = f.complex ? createFormulaChip(f, slot.srcCanvas, slot.pageW, slot.pageH, scale) : null;
    if (chip) contentEl.appendChild(chip);
    else appendSafeFormulaHtml(contentEl, f.html, f.raw);
  }
  if (blk.eqNum) {
    const eq = document.createElement('span');
    eq.className = 'pdf-eq-num';
    eq.textContent = blk.eqNum;
    contentEl.appendChild(eq);
  }
}

/** 渲染或更新单个双语覆盖块（Layer 3） */
export function paintOverlayBlock(slot, blk, { text, isEdited = false, scale = 1 } = {}) {
  if (!slot?.biLayer || !blk?.bbox || !blk.translatable) return null;
  const escId = blk.id.replace(/["\\]/g, '\\$&');
  let box = slot.biLayer.querySelector(`.pdf-bi-box[data-block-id="${escId}"]`);
  if (!text) { if (box) box.remove(); return null; }

  const pad = 1;
  const left = Math.max(0, blk.bbox.x0 * scale - pad);
  const top = Math.max(0, blk.bbox.y0 * scale - pad);
  const width = Math.max(24, (blk.bbox.x1 - blk.bbox.x0) * scale + pad * 2);
  const boxH = Math.max(12, (blk.bbox.y1 - blk.bbox.y0) * scale + pad * 2);
  const safeBot = Number.isFinite(blk.safeBottom) ? blk.safeBottom : blk.bbox.y1;
  const maxH = Math.max(boxH, (safeBot - blk.bbox.y0) * scale + pad);

  if (!box) {
    box = document.createElement('div');
    box.className = 'pdf-bi-box';
    box.dataset.blockId = blk.id;
    box.dataset.page = String(slot.page);
    box.dataset.kind = blk.kind || 'paragraph';
    const contentEl = document.createElement('div');
    contentEl.className = 'pdf-bi-content';
    const tools = document.createElement('div');
    tools.className = 'pdf-bi-tools';
    tools.innerHTML = '<button type="button" data-act="speak" title="朗读译文">🔊</button><button type="button" data-act="retrans" title="重新翻译本段">↻</button><button type="button" data-act="edit" title="编辑译文">✎</button><button type="button" data-act="peek" title="透视原文">👁</button>';
    box.appendChild(contentEl);
    box.appendChild(tools);
    slot.biLayer.appendChild(box);
  }

  const { bg, fg, isDark } = sampleBlockBgColor(slot, blk.bbox, slot.pageW, slot.pageH, blk.color);
  box.classList.toggle('pdf-bi-dark', isDark);
  box.classList.toggle('pdf-bi-edited', Boolean(isEdited));
  box.classList.remove('pdf-bi-overflow');

  const baseFs = Math.max(7.5, (blk.fontSize || 10) * scale);
  const plain = buildPlainRestoredText(text, blk.formulas);
  const formulaPx = (blk.formulas || []).reduce((acc, f) => acc + (f.complex && f.bbox ? (f.bbox.x1 - f.bbox.x0) * scale : 0), 0);
  const estLines = Math.max(1, Math.ceil((estimateTextUnits(plain) * baseFs + formulaPx) / Math.max(18, width - 2)));
  const lh0 = estLines <= 1 ? 1.18 : 1.28;
  const ratio = (estLines * baseFs * lh0) > boxH * 1.05
    ? clamp(Math.sqrt(Math.min(maxH, boxH * 1.22) / (estLines * baseFs * lh0)), 0.74, 1.02)
    : 1;
  const fs = Math.max(7.5, Math.round(baseFs * ratio * 10) / 10);

  if (box.style) {
    box.style.left = left.toFixed(1) + 'px';
    box.style.top = top.toFixed(1) + 'px';
    box.style.width = width.toFixed(1) + 'px';
    box.style.minHeight = boxH.toFixed(1) + 'px';
    box.style.maxHeight = maxH.toFixed(1) + 'px';
    box.style.fontSize = fs + 'px';
    box.style.lineHeight = String(ratio < 0.88 ? 1.2 : 1.32);
    box.style.backgroundColor = bg;
    box.style.color = fg;
    box.style.fontWeight = (blk.bold || blk.kind === 'heading') ? '700' : '';
    box.style.textAlign = blk.align === 'center' || blk.align === 'right' ? blk.align : 'left';
    box.style.textIndent = (blk.kind === 'paragraph' && (blk.firstIndent || 0) > 2) ? Math.min(width * 0.25, blk.firstIndent * scale).toFixed(1) + 'px' : '';
  }

  const contentEl = box.querySelector('.pdf-bi-content');
  if (contentEl) renderTranslatedContent(contentEl, text, blk, slot, scale);

  if (box.scrollHeight > maxH + 2 && box.clientHeight > 0 && box.style) {
    box.style.fontSize = Math.max(7.2, Math.round(fs * 0.88 * 10) / 10) + 'px';
    if (box.scrollHeight > maxH + 2) box.classList.add('pdf-bi-overflow');
  }
  return box;
}

export function paintPageBanner(slot, meta) {
  if (!slot?.bannerEl) return;
  if (meta?.isScanned) {
    slot.bannerEl.textContent = '本页为扫描图片页，未检测到可选文本，原图已保持清晰显示';
    slot.bannerEl.hidden = false;
  } else if ((meta?.garbledRatio || 0) > 0.45) {
    slot.bannerEl.textContent = '本页字体映射存在异常，部分文字可能无法完整抽取';
    slot.bannerEl.hidden = false;
  } else {
    slot.bannerEl.hidden = true;
  }
}

/** 轻量 FNV-1a 32-bit 文本指纹，用于校验持久化译文与当前源文本块是否一致 */
export function hashBlockText(str) {
  const s = String(str || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + ':' + s.length;
}

/** 为零依赖矢量 PDF 导出注入精确的 @page 纸张尺寸样式并切换导出态 */
export function enterPdfExportLayout({ pageW = 595, pageH = 842, mode = 'dual' } = {}) {
  const isDual = mode === 'dual';
  const wPt = Math.max(200, Math.round((isDual ? pageW * 2 : pageW) * 10) / 10);
  const hPt = Math.max(200, Math.round(pageH * 10) / 10);
  let styleEl = typeof document.getElementById === 'function' ? document.getElementById('fp-pdf-export-style') : null;
  if (!styleEl && typeof document.createElement === 'function') {
    styleEl = document.createElement('style');
    styleEl.id = 'fp-pdf-export-style';
    (document.head || document.body)?.appendChild?.(styleEl);
  }
  if (styleEl) styleEl.textContent = `@page { size: ${wPt}pt ${hPt}pt; margin: 0; }`;
  document.body?.classList?.add('pdf-exporting', isDual ? 'pdf-export-dual' : 'pdf-export-mono');
  return () => {
    document.body?.classList?.remove('pdf-exporting', 'pdf-export-dual', 'pdf-export-mono');
    if (styleEl && typeof styleEl.remove === 'function') styleEl.remove();
  };
}
