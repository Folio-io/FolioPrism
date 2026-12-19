'use strict';

/** 零依赖 ZIP 归档随机读取解析器与共享 EPUB 元数据解析（含 Zip Slip / Zip Bomb 防护） */
const fs = require('node:fs'), zlib = require('node:zlib');

const EOCD_SIG = 0x06054b50, CD_SIG = 0x02014b50, LFH_SIG = 0x04034b50;
const MAX_ZIP_ENTRIES = 5000, DEFAULT_MAX_ENTRY_BYTES = 16 * 1024 * 1024, MAX_INFLATE_RATIO = 120;
const zipErr = (msg, code) => Object.assign(new Error(msg), code ? { code } : {});

function normalizeZipEntryPath(raw) {
  const s = String(raw == null ? '' : raw).replace(/\\/g, '/').trim();
  if (!s || s.includes('\0') || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return '';
  const parts = [];
  for (const seg of s.split('/')) { if (!seg || seg === '.') continue; if (seg === '..') return ''; parts.push(seg); }
  return parts.join('/');
}

function resolveZipRelativePath(baseEntryPath, relHref) {
  const cleanRel = String(relHref || '').split('#')[0].split('?')[0].trim();
  if (!cleanRel || /^(?:https?:|data:|mailto:|javascript:|tel:)/i.test(cleanRel)) return '';
  let decoded = cleanRel; try { decoded = decodeURIComponent(cleanRel); } catch (_) {}
  const baseParts = normalizeZipEntryPath(baseEntryPath).split('/'); baseParts.pop();
  const stack = decoded.startsWith('/') ? [] : baseParts.slice();
  for (const seg of decoded.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (!stack.length) return ''; stack.pop(); } else stack.push(seg);
  }
  return normalizeZipEntryPath(stack.join('/'));
}

function findEocdOffset(buf) {
  for (let i = buf.length - 22, min = Math.max(0, buf.length - 65557); i >= min; i--) if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  return -1;
}

function parseCentralDir(cdBuf, totalEntries) {
  const entries = new Map();
  for (let i = 0, off = 0; i < totalEntries; i++) {
    if (off + 46 > cdBuf.length || cdBuf.readUInt32LE(off) !== CD_SIG) throw zipErr('ZIP 中央目录记录损坏');
    const method = cdBuf.readUInt16LE(off + 10), compSize = cdBuf.readUInt32LE(off + 20), uncompSize = cdBuf.readUInt32LE(off + 24);
    const nameLen = cdBuf.readUInt16LE(off + 28), extraLen = cdBuf.readUInt16LE(off + 30), commentLen = cdBuf.readUInt16LE(off + 32);
    const lfhOffset = cdBuf.readUInt32LE(off + 42), rawName = cdBuf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith('/')) continue;
    const safeName = normalizeZipEntryPath(rawName);
    if (!safeName) throw zipErr('检测到不安全的 ZIP 路径条目：' + rawName, 'zip-slip');
    entries.set(safeName, { name: safeName, method, compSize, uncompSize, lfhOffset });
  }
  return entries;
}

function parseEocdAndCd(tail, totalSize, readCd) {
  const eocdOff = findEocdOffset(tail);
  if (eocdOff < 0) throw zipErr('无效的 ZIP 归档（缺少 EOCD 标记）');
  const totalEntries = tail.readUInt16LE(eocdOff + 10), cdSize = tail.readUInt32LE(eocdOff + 12), cdOffset = tail.readUInt32LE(eocdOff + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) throw zipErr('ZIP 条目数超出安全上限（' + MAX_ZIP_ENTRIES + '）');
  if (cdOffset + cdSize > totalSize) throw zipErr('ZIP 中央目录越界');
  return parseCentralDir(readCd(cdOffset, cdSize), totalEntries);
}

function inflateEntry(ent, slice, maxBytes) {
  if (ent.method === 0) { if (slice.length > maxBytes) throw zipErr('ZIP 条目体积超过安全上限', 'zip-bomb'); return Buffer.from(slice); }
  if (ent.method !== 8) throw zipErr('不支持的 ZIP 压缩算法：' + ent.method);
  let out;
  try { out = zlib.inflateRawSync(slice, { maxOutputLength: maxBytes }); }
  catch (e) { throw zipErr('ZIP 条目解压失败或超出安全体积上限', e?.code === 'ERR_BUFFER_TOO_LARGE' ? 'zip-bomb' : 'zip-inflate-error'); }
  if (ent.compSize > 0 && out.length / ent.compSize > MAX_INFLATE_RATIO && out.length > 1024 * 1024) throw zipErr('ZIP 解压结果压缩比异常，疑似解压炸弹', 'zip-bomb');
  return out;
}

function buildArchiveHandle(entries, totalSize, readSlice) {
  function readEntryBuffer(entryName, maxBytes = DEFAULT_MAX_ENTRY_BYTES) {
    const safe = normalizeZipEntryPath(entryName);
    if (!safe) throw zipErr('非法的归档路径', 'zip-slip');
    const ent = entries.get(safe);
    if (!ent) return null;
    if (ent.uncompSize > maxBytes) throw zipErr('ZIP 条目解压体积超过安全上限', 'zip-bomb');
    if (ent.compSize > 0 && ent.uncompSize / ent.compSize > MAX_INFLATE_RATIO && ent.uncompSize > 1024 * 1024) throw zipErr('ZIP 压缩比异常，疑似解压炸弹', 'zip-bomb');
    if (ent.lfhOffset + 30 > totalSize) throw zipErr('ZIP 本地文件头损坏');
    const lfh = readSlice(ent.lfhOffset, 30);
    if (lfh.readUInt32LE(0) !== LFH_SIG) throw zipErr('ZIP 本地文件头损坏');
    const dataStart = ent.lfhOffset + 30 + lfh.readUInt16LE(26) + lfh.readUInt16LE(28);
    if (dataStart + ent.compSize > totalSize) throw zipErr('ZIP 条目数据越界');
    return inflateEntry(ent, readSlice(dataStart, ent.compSize), maxBytes);
  }
  return {
    entries: Array.from(entries.values()), hasEntry: (name) => entries.has(normalizeZipEntryPath(name)), readEntryBuffer,
    readEntryText: (name, maxBytes) => { const b = readEntryBuffer(name, maxBytes); return b ? b.toString('utf8').replace(/^\uFEFF/, '') : null; },
  };
}

function parseZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw zipErr('无效的 ZIP 归档（文件过短）');
  const entries = parseEocdAndCd(buf, buf.length, (off, len) => buf.subarray(off, off + len));
  return buildArchiveHandle(entries, buf.length, (off, len) => buf.subarray(off, off + len));
}

function openZipArchive(filePath, maxArchiveBytes = 128 * 1024 * 1024) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw zipErr('目标不是普通文件');
  if (st.size > maxArchiveBytes) throw zipErr('归档文件过大（超过 128 MB 上限）', 'too-large');
  if (st.size < 22) throw zipErr('无效的 ZIP 归档（文件过短）');
  const fd = fs.openSync(filePath, 'r');
  let entries;
  try {
    const tailLen = Math.min(st.size, 65557), tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, st.size - tailLen);
    entries = parseEocdAndCd(tail, st.size, (off, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, off); return b; });
  } finally { fs.closeSync(fd); }
  return buildArchiveHandle(entries, st.size, (off, len) => {
    const out = Buffer.alloc(len), f = fs.openSync(filePath, 'r');
    try { fs.readSync(f, out, 0, len, off); } finally { fs.closeSync(f); }
    return out;
  });
}

const decodeXmlEntities = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
const xmlAttr = (tag, name) => { const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')); return m ? decodeXmlEntities(m[1] !== undefined ? m[1] : m[2]) : ''; };

function parseEpubPackage(zip) {
  const rm = (zip.readEntryText('META-INF/container.xml', 256 * 1024) || '').match(/<rootfile\b[^>]*>/i);
  const opfPath = normalizeZipEntryPath(rm ? xmlAttr(rm[0], 'full-path') : '');
  if (!opfPath) throw zipErr('EPUB 缺少 container.xml / OPF 路径');
  const opf = zip.readEntryText(opfPath, 2 * 1024 * 1024) || '';
  const pickTag = (tag) => { const m = opf.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i')); return m ? decodeXmlEntities(m[1].replace(/<[^>]+>/g, '').trim()) : ''; };
  const manifest = new Map(), spine = [], toc = [];
  let navHref = '', ncxHref = '';
  for (const m of opf.matchAll(/<item\b([^>]*)\/?>/gi)) {
    const id = xmlAttr(m[1], 'id'), href = xmlAttr(m[1], 'href'), props = xmlAttr(m[1], 'properties'), mt = xmlAttr(m[1], 'media-type');
    const resolved = id && href ? resolveZipRelativePath(opfPath, href) : '';
    if (!resolved) continue;
    manifest.set(id, { id, href: resolved, mediaType: mt, properties: props });
    if (/\bnav\b/i.test(props)) navHref = resolved;
    if (/ncx/i.test(mt) || resolved.endsWith('.ncx')) ncxHref = resolved;
  }
  for (const m of opf.matchAll(/<itemref\b([^>]*)\/?>/gi)) { const it = manifest.get(xmlAttr(m[1], 'idref')); if (it) spine.push(it.href); }
  const pushToc = (label, base, href) => {
    const clean = decodeXmlEntities(label.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()), resolved = resolveZipRelativePath(base, href);
    if (clean && resolved) toc.push({ title: clean, href: resolved });
  };
  if (navHref) {
    const navXml = zip.readEntryText(navHref, 1024 * 1024) || '';
    const tocBlock = (navXml.match(/<nav\b[^>]*epub:type\s*=\s*["'][^"']*toc[^"']*["'][^>]*>([\s\S]*?)<\/nav>/i) || [])[1] || navXml;
    for (const m of tocBlock.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) pushToc(m[2], navHref, xmlAttr(m[1], 'href'));
  }
  if (!toc.length && ncxHref) {
    for (const m of (zip.readEntryText(ncxHref, 1024 * 1024) || '').matchAll(/<navPoint\b[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b([^>]*)\/?>/gi)) pushToc(m[1], ncxHref, xmlAttr(m[2], 'src'));
  }
  return { opfPath, title: pickTag('dc:title') || pickTag('title') || '', author: pickTag('dc:creator') || '', language: pickTag('dc:language') || '', manifest, spine, toc };
}

module.exports = { normalizeZipEntryPath, resolveZipRelativePath, parseZipBuffer, openZipArchive, decodeXmlEntities, parseEpubPackage };
