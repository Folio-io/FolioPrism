'use strict';

/**
 * 零依赖 ZIP 归档只读解析器（基于 node:zlib）
 * 面向 EPUB / CBZ / DOCX 等容器：内置 Zip Slip 路径穿越拦截与 Zip Bomb 解压上限防护。
 */

const fs = require('node:fs');
const zlib = require('node:zlib');

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const MAX_ZIP_ENTRIES = 5000;
const DEFAULT_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_INFLATE_RATIO = 120;

/**
 * 归一化 ZIP 内部路径并拦截任何路径穿越（Zip Slip）
 */
function normalizeZipEntryPath(raw) {
  let s = String(raw == null ? '' : raw).replace(/\\/g, '/').trim();
  if (!s || s.indexOf('\0') >= 0) return '';
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return '';
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return '';
    parts.push(seg);
  }
  return parts.join('/');
}

/**
 * 在归档内解析相对路径（如在 OEBPS/text/ch1.xhtml 中解析 ../images/a.png）
 */
function resolveZipRelativePath(baseEntryPath, relHref) {
  const cleanRel = String(relHref || '').split('#')[0].split('?')[0].trim();
  if (!cleanRel || /^(?:https?:|data:|mailto:|javascript:|tel:)/i.test(cleanRel)) return '';
  let decoded = cleanRel;
  try { decoded = decodeURIComponent(cleanRel); } catch (_) { /* keep raw */ }
  const baseParts = normalizeZipEntryPath(baseEntryPath).split('/');
  baseParts.pop(); // drop filename
  const relParts = decoded.replace(/\\/g, '/').split('/');
  const stack = decoded.startsWith('/') ? [] : baseParts.slice();
  for (const seg of relParts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!stack.length) return '';
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return normalizeZipEntryPath(stack.join('/'));
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

function parseZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('无效的 ZIP 归档（文件过短）');
  }
  const eocdOff = findEocdOffset(buf);
  if (eocdOff < 0) throw new Error('无效的 ZIP 归档（缺少 EOCD 标记）');

  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error('ZIP 条目数超出安全上限（' + MAX_ZIP_ENTRIES + '）');
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('ZIP 中央目录越界');
  }

  const entries = new Map();
  let off = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== CD_SIG) {
      throw new Error('ZIP 中央目录记录损坏');
    }
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const lfhOffset = buf.readUInt32LE(off + 42);
    const rawName = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith('/')) continue;
    const safeName = normalizeZipEntryPath(rawName);
    if (!safeName) {
      const err = new Error('检测到不安全的 ZIP 路径条目：' + rawName);
      err.code = 'zip-slip';
      throw err;
    }
    entries.set(safeName, {
      name: safeName,
      method,
      compSize,
      uncompSize,
      lfhOffset,
    });
  }

  function readEntryBuffer(entryName, maxBytes = DEFAULT_MAX_ENTRY_BYTES) {
    const safe = normalizeZipEntryPath(entryName);
    if (!safe) {
      const err = new Error('非法的归档路径');
      err.code = 'zip-slip';
      throw err;
    }
    const ent = entries.get(safe);
    if (!ent) return null;
    if (ent.uncompSize > maxBytes) {
      const err = new Error('ZIP 条目解压体积超过安全上限');
      err.code = 'zip-bomb';
      throw err;
    }
    if (ent.compSize > 0 && ent.uncompSize / ent.compSize > MAX_INFLATE_RATIO && ent.uncompSize > 1024 * 1024) {
      const err = new Error('ZIP 压缩比异常，疑似解压炸弹');
      err.code = 'zip-bomb';
      throw err;
    }
    if (ent.lfhOffset + 30 > buf.length || buf.readUInt32LE(ent.lfhOffset) !== LFH_SIG) {
      throw new Error('ZIP 本地文件头损坏');
    }
    const nameLen = buf.readUInt16LE(ent.lfhOffset + 26);
    const extraLen = buf.readUInt16LE(ent.lfhOffset + 28);
    const dataStart = ent.lfhOffset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + ent.compSize;
    if (dataEnd > buf.length) throw new Error('ZIP 条目数据越界');
    const slice = buf.subarray(dataStart, dataEnd);

    if (ent.method === 0) {
      if (slice.length > maxBytes) {
        const err = new Error('ZIP 条目体积超过安全上限');
        err.code = 'zip-bomb';
        throw err;
      }
      return Buffer.from(slice);
    }
    if (ent.method === 8) {
      let out;
      try {
        out = zlib.inflateRawSync(slice, { maxOutputLength: maxBytes });
      } catch (e) {
        const err = new Error('ZIP 条目解压失败或超出安全体积上限');
        err.code = e && e.code === 'ERR_BUFFER_TOO_LARGE' ? 'zip-bomb' : 'zip-inflate-error';
        throw err;
      }
      if (ent.compSize > 0 && out.length / ent.compSize > MAX_INFLATE_RATIO && out.length > 1024 * 1024) {
        const err = new Error('ZIP 解压结果压缩比异常，疑似解压炸弹');
        err.code = 'zip-bomb';
        throw err;
      }
      return out;
    }
    throw new Error('不支持的 ZIP 压缩算法：' + ent.method);
  }

  return {
    entries: Array.from(entries.values()),
    hasEntry: (name) => entries.has(normalizeZipEntryPath(name)),
    readEntryBuffer,
    readEntryText: (name, maxBytes) => {
      const b = readEntryBuffer(name, maxBytes);
      return b ? b.toString('utf8').replace(/^\uFEFF/, '') : null;
    },
  };
}

function openZipArchive(filePath, maxArchiveBytes = 128 * 1024 * 1024) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new Error('目标不是普通文件');
  if (st.size > maxArchiveBytes) {
    const err = new Error('归档文件过大（超过 128 MB 上限）');
    err.code = 'too-large';
    throw err;
  }
  return parseZipBuffer(fs.readFileSync(filePath));
}

module.exports = {
  normalizeZipEntryPath,
  resolveZipRelativePath,
  parseZipBuffer,
  openZipArchive,
};
