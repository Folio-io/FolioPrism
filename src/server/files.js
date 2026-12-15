'use strict';

/**
 * 服务端文件安全边界与传输层：safeJoin、MIME、Range 传输、编码探测与带缓存的递归找图
 */

const fs = require('node:fs');
const path = require('node:path');
const formats = require('../shared/formats');
const { sendJson } = require('./http_utils');

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', ogg: 'audio/ogg', ogv: 'video/ogg', mov: 'video/quicktime',
  m4v: 'video/mp4', mkv: 'video/x-matroska', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac',
  pdf: 'application/pdf', zip: 'application/zip', wasm: 'application/wasm', bcmap: 'application/octet-stream',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', xhtml: 'application/xhtml+xml; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'application/javascript; charset=utf-8', mjs: 'application/javascript; charset=utf-8',
  cjs: 'application/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  md: 'text/markdown; charset=utf-8', markdown: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
};

const INLINE_RAW_EXT = formats.INLINE_RAW_EXT;
const ASSET_EXT = formats.ASSET_EXT;
const READ_MAX_BYTES = 32 * 1024 * 1024;
const BINARY_READ_EXT = new Set([
  ...INLINE_RAW_EXT,
  'bin', 'exe', 'dll', 'so', 'dylib', 'zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz', 'wasm',
  'pyc', 'class', 'o', 'obj', 'lib', 'a', 'iso', 'dmg', 'msi', 'apk', 'deb', 'rpm',
  'db', 'sqlite', 'sqlite3', 'ttf', 'otf', 'woff', 'woff2', 'eot', 'doc', 'ppt', 'bcmap',
]);

const contentTypeFor = (p) => MIME[path.extname(p).slice(1).toLowerCase() || formats.extOf(p)] || 'application/octet-stream';
const kindFor = (filePathOrExt) => formats.serverKindFor(filePathOrExt);

function applyRawPolicy(res, filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (ext === 'svg') { res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'"); return; }
  if (!INLINE_RAW_EXT.has(ext)) {
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  }
}

function safeJoin(base, rel) {
  const target = path.resolve(base, rel);
  const b = base.toLowerCase();
  const t = target.toLowerCase();
  return (t === b || t.startsWith(b + path.sep)) ? target : null;
}

function send416(res, total) {
  res.writeHead(416, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Range': 'bytes */' + total });
  res.end('{"error":"range not satisfiable"}');
}

async function sendFile(req, res, filePath) {
  let stat;
  try { stat = await fs.promises.stat(filePath); } catch (_) { return sendJson(res, 404, { error: 'file not found' }); }
  if (!stat.isFile()) return sendJson(res, 404, { error: 'not a file' });

  const total = stat.size;
  const headers = {
    'Content-Type': contentTypeFor(filePath),
    'Accept-Ranges': 'bytes',
    'X-File-Mtime': String(Math.round(stat.mtimeMs || 0)),
    'X-File-Size': String(total),
  };
  if (stat.mtime && typeof stat.mtime.toUTCString === 'function') headers['Last-Modified'] = stat.mtime.toUTCString();

  let status = 200;
  let streamOpts;
  const rangeHeader = req.headers['range'];
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    if (!m) return send416(res, total);
    let start = m[1] === '' ? null : parseInt(m[1], 10);
    let end = m[2] === '' ? null : parseInt(m[2], 10);
    if (start === null && end === null) { start = 0; end = total - 1; }
    else if (start === null) { start = Math.max(0, total - end); end = total - 1; }
    else if (end === null || end >= total) end = total - 1;
    if (start > end || start >= total) return send416(res, total);
    status = 206;
    headers['Content-Length'] = end - start + 1;
    headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    streamOpts = { start, end };
  } else {
    headers['Content-Length'] = total;
  }

  try {
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath, streamOpts);
    stream.on('error', () => { try { res.end(); } catch (_) {} });
    stream.pipe(res);
  } catch (_) { try { res.end(); } catch (_) {} }
}

const FIND_CACHE = new Map();
const FIND_TTL_MS = 30000;

async function findByNameRecursive(root, baseName, maxDepth, maxEntries) {
  if (!root) return null;
  const needle = String(baseName).toLowerCase();
  const cKey = root.toLowerCase() + '\0' + needle;
  const hit = FIND_CACHE.get(cKey);
  if (hit && Date.now() < hit.exp) return hit.val;

  let scanned = 0, head = 0;
  const queue = [{ dir: root, depth: 0 }];
  let found = null;
  while (head < queue.length) {
    const cur = queue[head++];
    if (cur.depth > maxDepth) continue;
    let items;
    try { items = await fs.promises.readdir(cur.dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const it of items) {
      if (++scanned > maxEntries) { head = queue.length; break; }
      const full = path.join(cur.dir, it.name);
      if (it.isDirectory()) {
        if (it.name !== 'node_modules' && !it.name.startsWith('.')) queue.push({ dir: full, depth: cur.depth + 1 });
      } else if (it.isFile() && it.name.toLowerCase() === needle) { found = full; head = queue.length; break; }
    }
  }
  if (FIND_CACHE.size > 256) FIND_CACHE.delete(FIND_CACHE.keys().next().value);
  FIND_CACHE.set(cKey, { val: found, exp: Date.now() + FIND_TTL_MS });
  return found;
}

const DEC_UTF8 = new TextDecoder('utf-8');
const DEC_UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const DEC_UTF16LE = new TextDecoder('utf-16le');
const DEC_UTF16BE = new TextDecoder('utf-16be');
let DEC_GBK = null;
try { DEC_GBK = new TextDecoder('gbk'); } catch (_) {}

async function readTextSmart(filePath) {
  const st = await fs.promises.stat(filePath);
  if (!st.isFile()) throw Object.assign(new Error('不是文件'), { code: 'not-file' });
  if (st.size > READ_MAX_BYTES) throw Object.assign(new Error('文件过大，暂不支持内联预览（上限 32 MB）'), { code: 'too-large' });
  const buf = await fs.promises.readFile(filePath);

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: DEC_UTF8.decode(buf.subarray(3)), encoding: 'utf-8-bom', size: st.size };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: DEC_UTF16LE.decode(buf.subarray(2)), encoding: 'utf-16le', size: st.size };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: DEC_UTF16BE.decode(buf.subarray(2)), encoding: 'utf-16be', size: st.size };

  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0x00) throw Object.assign(new Error('不支持通过 /api/read 读取二进制文件，请改用 /api/raw'), { code: 'binary-file' });
  }
  try { return { text: DEC_UTF8_FATAL.decode(buf), encoding: 'utf-8', size: st.size }; }
  catch (_) {
    if (DEC_GBK) try { return { text: DEC_GBK.decode(buf), encoding: 'gbk', size: st.size }; } catch (_) {}
    return { text: buf.toString('latin1'), encoding: 'latin1', size: st.size };
  }
}

module.exports = {
  MIME, INLINE_RAW_EXT, BINARY_READ_EXT, ASSET_EXT, READ_MAX_BYTES,
  contentTypeFor, kindFor, applyRawPolicy, safeJoin, sendFile, findByNameRecursive, readTextSmart,
};
