/* ==========================================================================
   FolioPrism（棱阅）—— Office 渲染器：Word（mammoth）与 Excel（SheetJS + 图片）
   ========================================================================== */

import { $, $$, escapeHtml, extOf, toast } from '../core/dom.js';
import { state, getOpenSeq, registerBlobUrl } from '../core/state.js';
import { rawUrl } from '../core/api.js';
import { lib, grabLib, ensureLib, warnOptionalLibsOnce } from '../core/libs.js';
import { sanitizeHtml } from '../core/sanitize.js';
import {
  hasVisibleDocBody, makeDocFallbackNotice, configureLightboxImage,
  clearToc, finalizeProseDocument,
} from './prose.js';

const XLSX_DISPIMG_RE = /^\s*=?\s*(?:_xlfn\.)?DISPIMG\(\s*["']([^"']+)["'](?:\s*,[^)]*)?\)\s*$/i;
const XLSX_IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif' };
const ATTR_RE_CACHE = new Map();
const SHEET_SYNC_ROWS = 500;
const SHEET_CHUNK_ROWS = 300;

async function fetchOfficeBuffer(libName, errLabel, filePath, seq) {
  await ensureLib([libName]);
  if (seq !== getOpenSeq()) return null;
  if (!lib[libName]) throw new Error(errLabel + ' 库未就绪');
  const url = rawUrl(filePath), res = await fetch(url);
  if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, requestUrl: url });
  const buf = await res.arrayBuffer();
  return seq === getOpenSeq() ? buf : null;
}

export async function renderDocxBuffer(buf, filePath, seq, isLocalPreview) {
  const mammoth = lib.mammoth || (lib.mammoth = grabLib('mammoth'));
  if (!mammoth) throw new Error('mammoth 库未就绪');
  warnOptionalLibsOnce();
  const out = await mammoth.convertToHtml({ arrayBuffer: buf });
  if (seq !== getOpenSeq()) return;
  if (typeof out?.value !== 'string') throw new Error('Word 文档解析结果为空或格式无效');
  const c = $('#content');
  c.innerHTML = `<div class="doc-meta">${escapeHtml(filePath)}${isLocalPreview ? ' · 浏览器本地预览' : ''}</div>${sanitizeHtml(out.value)}`;
  if (!hasVisibleDocBody(c)) {
    c.appendChild(makeDocFallbackNotice('此 Word 文档没有可显示的正文内容（可能为空文档或仅包含暂不支持的元素）'));
  }
  finalizeProseDocument({ filePath: isLocalPreview ? '' : filePath, rawText: c.textContent || '' });
}

export async function renderDocx(filePath, seq) {
  const buf = await fetchOfficeBuffer('mammoth', 'mammoth', filePath, seq);
  if (buf) await renderDocxBuffer(buf, filePath, seq, false);
}

const decodeXmlAttr = (s) => String(s || '').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function readXmlAttr(attrs, names) {
  for (const n of Array.isArray(names) ? names : [names]) {
    let re = ATTR_RE_CACHE.get(n);
    if (!re) { re = new RegExp(`(?:^|\\s)${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'); ATTR_RE_CACHE.set(n, re); }
    const m = re.exec(attrs || '');
    if (m) return decodeXmlAttr(m[1] ?? m[2]);
  }
  return '';
}

function normZip(p) {
  const out = [];
  for (const seg of String(p || '').replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

function resolveZipRel(baseFile, target) {
  const raw = String(target || '').replace(/\\/g, '/').trim();
  if (!raw) return '';
  if (raw[0] === '/') return normZip(raw);
  const base = normZip(baseFile), idx = base.lastIndexOf('/');
  return normZip((idx >= 0 ? base.slice(0, idx + 1) : '') + raw);
}

function relsPathFor(partPath) {
  const n = normZip(partPath), idx = n.lastIndexOf('/');
  return (idx >= 0 ? n.slice(0, idx + 1) : '') + '_rels/' + (idx >= 0 ? n.slice(idx + 1) : n) + '.rels';
}

function toBytes(content) {
  if (!content) return null;
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (ArrayBuffer.isView(content)) return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  return (Array.isArray(content) || typeof content.length === 'number') ? new Uint8Array(content) : null;
}

function readZipText(entry) {
  if (!entry?.content) return '';
  if (typeof entry.content === 'string') return entry.content;
  const bytes = toBytes(entry.content);
  if (!bytes?.length) return '';
  try { if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes); } catch (_) {}
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function parseXmlRels(xml) {
  const map = new Map();
  if (!xml) return map;
  const re = /<(?:\w+:)?Relationship\b([^>]*)\/?>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    if (/^external$/i.test(readXmlAttr(m[1], 'TargetMode'))) continue;
    const id = readXmlAttr(m[1], 'Id'), target = readXmlAttr(m[1], 'Target'), type = readXmlAttr(m[1], 'Type');
    if (id && target) map.set(id, { target, type });
  }
  return map;
}

function detectImageMime(mediaPath, b) {
  const ext = extOf(mediaPath);
  if (ext && Object.prototype.hasOwnProperty.call(XLSX_IMAGE_MIME, ext)) return XLSX_IMAGE_MIME[ext];
  if (!ext || ext === 'bin' || ext === 'dat') {
    if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  }
  return '';
}

function toBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function extractXlsxImages(wb) {
  const byId = new Map(), bySheetCell = new Map(), zipMap = new Map(), urlCache = new Map();
  if (wb?.files && typeof wb.files === 'object') {
    for (const k of Object.keys(wb.files)) {
      const n = normZip(k);
      if (n && wb.files[k]) zipMap.set(n.toLowerCase(), wb.files[k]);
    }
  }
  const readText = (p) => readZipText(zipMap.get(normZip(p).toLowerCase()));
  const wbRels = parseXmlRels(readText('xl/_rels/workbook.xml.rels'));

  const collectPicIds = (xml, basePath, tagRe, skipExisting) => {
    if (!xml) return;
    const rels = parseXmlRels(readText(relsPathFor(basePath)));
    let m;
    while ((m = tagRe.exec(xml)) !== null) {
      const cnv = /<(?:\w+:)?cNvPr\b([^>]*)\/?>/i.exec(m[1]), blip = /<(?:\w+:)?blip\b([^>]*)\/?>/i.exec(m[1]);
      if (!cnv || !blip) continue;
      const id = readXmlAttr(cnv[1], 'name');
      if (!id || (skipExisting && byId.has(id))) continue;
      const rel = rels.get(readXmlAttr(blip[1], ['r:embed', 'embed']));
      if (rel?.target) byId.set(id, { mediaPath: resolveZipRel(basePath, rel.target), descr: readXmlAttr(cnv[1], 'descr') });
    }
  };

  let cellImgPath = '';
  wbRels.forEach((rel) => { if (!cellImgPath && /cellimage/i.test(rel.type || '')) cellImgPath = resolveZipRel('xl/workbook.xml', rel.target); });
  cellImgPath = cellImgPath || 'xl/cellimages.xml';
  collectPicIds(readText(cellImgPath), cellImgPath, /<(?:\w+:)?cellImage\b[^>]*>([\s\S]*?)<\/(?:\w+:)?cellImage>/gi, false);
  zipMap.forEach((entry, lower) => {
    if (/^xl\/drawings\/[^/]+\.xml$/i.test(lower)) collectPicIds(readZipText(entry), lower, /<(?:\w+:)?pic\b[^>]*>([\s\S]*?)<\/(?:\w+:)?pic>/gi, true);
  });

  for (const s of Array.isArray(wb?.Workbook?.Sheets) ? wb.Workbook.Sheets : []) {
    if (!s?.name || s.Hidden === 2 || s.name === 'WpsReserved_CellImgList') continue;
    const sheetRel = s.id ? wbRels.get(s.id) : null;
    if (!sheetRel?.target) continue;
    const sheetXml = resolveZipRel('xl/workbook.xml', sheetRel.target);
    const sheetCellMap = new Map();
    parseXmlRels(readText(relsPathFor(sheetXml))).forEach((rel) => {
      if (!/\/drawing$/i.test(rel.type || '') && !/(?:^|\/)drawings\/[^/]+\.xml$/i.test(rel.target || '')) return;
      const dPath = resolveZipRel(sheetXml, rel.target), dXml = readText(dPath);
      if (!dXml) return;
      const dRels = parseXmlRels(readText(relsPathFor(dPath)));
      const anchorRe = /<(?:\w+:)?(oneCellAnchor|twoCellAnchor)\b[^>]*>([\s\S]*?)<\/(?:\w+:)?\1>/gi;
      let m;
      while ((m = anchorRe.exec(dXml)) !== null) {
        const fromM = /<(?:\w+:)?from\b[^>]*>([\s\S]*?)<\/(?:\w+:)?from>/i.exec(m[2]);
        const blip = /<(?:\w+:)?blip\b([^>]*)\/?>/i.exec(m[2]);
        if (!fromM || !blip) continue;
        const rowM = /<(?:\w+:)?row\b[^>]*>\s*(\d+)\s*<\/(?:\w+:)?row>/i.exec(fromM[1]);
        const colM = /<(?:\w+:)?col\b[^>]*>\s*(\d+)\s*<\/(?:\w+:)?col>/i.exec(fromM[1]);
        const rel = dRels.get(readXmlAttr(blip[1], ['r:embed', 'embed']));
        if (!rowM || !colM || !rel?.target) continue;
        const cnv = /<(?:\w+:)?cNvPr\b([^>]*)\/?>/i.exec(m[2]);
        const key = `${parseInt(rowM[1], 10)}:${parseInt(colM[1], 10)}`;
        const arr = sheetCellMap.get(key) || [];
        arr.push({ mediaPath: resolveZipRel(dPath, rel.target), descr: cnv ? (readXmlAttr(cnv[1], 'descr') || readXmlAttr(cnv[1], 'name')) : '' });
        sheetCellMap.set(key, arr);
      }
    });
    if (sheetCellMap.size) bySheetCell.set(s.name, sheetCellMap);
  }

  function getUrl(mediaPath) {
    if (!mediaPath) return '';
    const key = normZip(mediaPath).toLowerCase();
    if (urlCache.has(key)) return urlCache.get(key);
    try {
      const bytes = toBytes(zipMap.get(key)?.content);
      const mime = bytes?.length ? detectImageMime(mediaPath, bytes) : '';
      const url = !mime ? ''
        : (typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function')
          ? registerBlobUrl(URL.createObjectURL(new Blob([bytes], { type: mime })))
          : `data:${mime};base64,${toBase64(bytes)}`;
      urlCache.set(key, url);
      return url;
    } catch (err) {
      console.warn('Excel 图片解码失败:', mediaPath, err);
      urlCache.set(key, '');
      return '';
    }
  }
  return { byId, bySheetCell, getUrl };
}

export function renderSheetBuffer(buf, filePath) {
  if (!lib.XLSX) throw new Error('xlsx 库未就绪');
  const wb = lib.XLSX.read(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf, { type: 'array', bookFiles: true });
  let sheetImages;
  try { sheetImages = extractXlsxImages(wb); }
  catch (err) {
    console.warn('Excel 图片提取失败，已仅显示表格文字:', err);
    sheetImages = { byId: new Map(), bySheetCell: new Map(), getUrl: () => '' };
    toast('Excel 图片提取失败，已仅显示表格文字', 'warn');
  }

  const hiddenMap = new Map((wb.Workbook?.Sheets || []).filter((s) => s?.name).map((s) => [s.name, s.Hidden]));
  const allSheets = wb.SheetNames || [];
  const filtered = allSheets.filter((n) => hiddenMap.get(n) !== 2 && n !== 'WpsReserved_CellImgList');
  const visibleSheets = filtered.length ? filtered : allSheets;

  const c = $('#content');
  c.innerHTML = `<div class="doc-meta">${escapeHtml(filePath)}</div>`;
  const tabs = document.createElement('div'); tabs.className = 'sheet-tabs';
  const body = document.createElement('div'); body.className = 'sheet-body';
  let renderGen = 0;

  function show(name) {
    const myGen = ++renderGen;
    const ws = wb.Sheets[name], anchoredMap = sheetImages.bySheetCell.get(name) || null;
    body.innerHTML = ''; state.lightboxItems = [];
    let imgIndex = 0;

    if (!ws || (!ws['!ref'] && !anchoredMap?.size)) {
      body.innerHTML = '<div class="muted">此工作表没有可显示的数据</div>';
    } else {
      try {
        const XLSX = lib.XLSX;
        const base = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } };
        let maxR = base.e.r, maxC = base.e.c;
        anchoredMap?.forEach((_, k) => {
          const [ar, ac] = k.split(':').map(Number);
          if (Number.isFinite(ar) && ar > maxR && ar <= base.e.r + 200) maxR = ar;
          if (Number.isFinite(ac) && ac > maxC && ac <= base.e.c + 50) maxC = ac;
        });
        const rows = ws['!ref'] ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: true }) : [];
        const colCount = maxC - base.s.c + 1, rowCount = maxR - base.s.r + 1;
        const spans = new Map(), covered = new Set();
        for (const m of Array.isArray(ws['!merges']) ? ws['!merges'] : []) {
          if (!m?.s || !m?.e) continue;
          spans.set(`${m.s.r}:${m.s.c}`, { rs: m.e.r - m.s.r + 1, cs: m.e.c - m.s.c + 1 });
          for (let r = m.s.r; r <= m.e.r; r++) for (let col = m.s.c; col <= m.e.c; col++) if (r !== m.s.r || col !== m.s.c) covered.add(`${r}:${col}`);
        }

        const appendImg = (td, info, caption, fallbackLabel) => {
          const url = info ? sheetImages.getUrl(info.mediaPath) : '';
          if (!url) {
            const miss = document.createElement('span');
            miss.className = 'sheet-img-fallback'; miss.textContent = '图片无法显示';
            if (fallbackLabel) miss.title = String(fallbackLabel);
            td.appendChild(miss); return;
          }
          td.classList.add('sheet-img-cell');
          const img = document.createElement('img');
          img.className = 'sheet-cell-img'; img.alt = caption || '';
          configureLightboxImage(img, url, caption, {
            eager: imgIndex++ < 6,
            onError: () => {
              const miss = document.createElement('span');
              miss.className = 'sheet-img-fallback'; miss.textContent = '图片加载失败';
              if (img.parentNode) img.replaceWith(miss);
            },
          });
          td.appendChild(img);
        };

        const table = document.createElement('table');
        table.className = 'sheet-table';
        const appendRowSlice = (start, end) => {
          const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : table;
          for (let ri = start; ri < end; ri++) {
            const row = rows[ri], rAbs = base.s.r + ri, tr = document.createElement('tr');
            for (let ci = 0; ci < colCount; ci++) {
              const cAbs = base.s.c + ci, key = `${rAbs}:${cAbs}`;
              if (covered.has(key)) continue;
              const td = document.createElement('td'), val = row ? row[ci] : '';
              const addr = XLSX.utils.encode_cell({ r: rAbs, c: cAbs }), rawCell = ws[addr];
              const disp = (rawCell?.f && XLSX_DISPIMG_RE.exec(String(rawCell.f))) || (val != null && XLSX_DISPIMG_RE.exec(String(val)));
              if (disp) {
                const info = sheetImages.byId.get(disp[1]);
                appendImg(td, info, info?.descr || `${name} · ${addr}`, disp[1]);
              } else td.textContent = val == null ? '' : String(val);
              anchoredMap?.get(key)?.forEach((item) => appendImg(td, item, item.descr || `${name} · ${addr}`, item.mediaPath));
              if (rAbs === base.s.r) td.classList.add('sheet-head');
              const sp = spans.get(key);
              if (sp) { if (sp.rs > 1) td.rowSpan = sp.rs; if (sp.cs > 1) td.colSpan = sp.cs; }
              tr.appendChild(td);
            }
            frag.appendChild(tr);
          }
          if (frag !== table) table.appendChild(frag);
        };

        const firstEnd = Math.min(rowCount, SHEET_SYNC_ROWS);
        appendRowSlice(0, firstEnd);
        body.appendChild(table);
        if (firstEnd < rowCount) {
          let cursor = firstEnd;
          const pump = () => {
            if (myGen !== renderGen) return;
            const next = Math.min(rowCount, cursor + SHEET_CHUNK_ROWS);
            appendRowSlice(cursor, next);
            cursor = next;
            if (cursor < rowCount) (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : setTimeout)(pump, 0);
          };
          (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : setTimeout)(pump, 0);
        }
      } catch (e) {
        body.innerHTML = `<div class="muted">此工作表无法渲染：${escapeHtml(e.message)}</div>`;
      }
    }
    $$('.sheet-tab', tabs).forEach((t) => t.classList.toggle('active', t.dataset.name === name));
  }

  visibleSheets.forEach((name) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'sheet-tab'; b.dataset.name = name; b.textContent = name;
    b.addEventListener('click', () => show(name));
    tabs.appendChild(b);
  });
  c.appendChild(tabs);
  c.appendChild(body);
  if (visibleSheets.length) show(visibleSheets[0]);
  clearToc();
}

export async function renderSheet(filePath, seq) {
  const buf = await fetchOfficeBuffer('XLSX', 'xlsx', filePath, seq);
  if (buf) renderSheetBuffer(buf, filePath);
}
