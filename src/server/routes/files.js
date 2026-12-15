'use strict';

/**
 * 本地文件系统路由：/api/browse、/api/read、/api/raw、/api/asset、/api/file/stat、/api/subtitles
 */

const fs = require('node:fs');
const path = require('node:path');
const formats = require('../../shared/formats');
const { sendJson, mapLimit, requirePathParam } = require('../http_utils');
const { computeFileStatFingerprint } = require('../fingerprint');
const {
  BINARY_READ_EXT, ASSET_EXT, READ_MAX_BYTES,
  kindFor, applyRawPolicy, sendFile, findByNameRecursive, readTextSmart, safeJoin,
} = require('../files');

/** /api/browse 的虚拟路径：列出本机所有磁盘根 */
const DRIVES_PATH = '__DRIVES__';
const DRIVES_TTL = 30_000;
const DRIVE_STAT_TIMEOUT_MS = 1500;
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const WINDOWS_LETTERS = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));

const READ_ERRORS = {
  'not-file': (_e, p) => [404, { error: '不是文件: ' + p }],
  'binary-file': (e, _p, ext) => [415, { error: e.message, code: 'binary-file', ext, hint: '/api/raw' }],
  'too-large': (e, p) => [413, { error: e.message, code: 'too-large', path: p, maxBytes: READ_MAX_BYTES }],
  ENOENT: (_e, p) => [404, { error: '文件不存在: ' + p }],
};

let drivesCache = { ts: 0, entries: null };

function statWithTimeout(p, ms) {
  let timer;
  return Promise.race([
    fs.promises.stat(p),
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error('timeout')), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function listDrives() {
  if (process.platform !== 'win32') {
    return [{ name: '/', isDir: true, path: '/', size: 0, ext: '', mtime: 0 }];
  }
  if (drivesCache.entries && Date.now() - drivesCache.ts < DRIVES_TTL) return drivesCache.entries;
  const entries = (await mapLimit(WINDOWS_LETTERS, 8, async (letter) => {
    const root = letter + ':\\';
    try {
      const st = await statWithTimeout(root, DRIVE_STAT_TIMEOUT_MS);
      return st.isDirectory() ? { name: letter + ':', isDir: true, path: root, size: 0, ext: '', mtime: 0 } : null;
    } catch (_) { return null; }
  })).filter(Boolean);
  drivesCache = { ts: Date.now(), entries };
  return entries;
}

function createFileRoutes({ auth, getRoot, fallbackImageRoots }) {
  return async function handleFileRoutes(req, res, parsed, pathname) {
    /* --- /api/browse --- */
    if (pathname === '/api/browse') {
      const p = parsed.searchParams.get('path') || getRoot();
      if (p === DRIVES_PATH) {
        sendJson(res, 200, { path: DRIVES_PATH, parent: null, entries: await listDrives(), hiddenCount: 0, depsHiddenCount: 0 });
        return true;
      }

      const stat = await fs.promises.stat(p).catch(() => null);
      if (!stat) return sendJson(res, 404, { error: '目录不存在: ' + p }), true;
      if (!stat.isDirectory()) return sendJson(res, 404, { error: '不是目录: ' + p }), true;

      let dirents;
      try { dirents = await fs.promises.readdir(p, { withFileTypes: true }); }
      catch (_) { return sendJson(res, 404, { error: '无法读取目录: ' + p }), true; }

      const showHidden = parsed.searchParams.get('hidden') === '1';
      const showDeps = parsed.searchParams.get('deps') === '1';
      let hiddenCount = 0;
      let depsHiddenCount = 0;
      const visible = [];
      for (const d of dirents) {
        if (d.name === 'node_modules') { depsHiddenCount++; if (!showDeps) continue; }
        else if (d.name.startsWith('.')) { hiddenCount++; if (!showHidden) continue; }
        visible.push(d);
      }

      // 普通目录直接复用 dirent 类型跳过多余 stat；符号链接/文件仍 stat 以暴露 unreadable 占位与体积
      const entries = await mapLimit(visible, 32, async (d) => {
        const full = path.join(p, d.name);
        if (d.isDirectory() && !d.isSymbolicLink()) {
          return { name: d.name, path: full, isDir: true, size: 0, ext: '', mtime: 0 };
        }
        try {
          const st = await fs.promises.stat(full);
          const isDir = st.isDirectory();
          return {
            name: d.name, path: full, isDir,
            size: isDir ? 0 : st.size,
            ext: isDir ? '' : formats.extOf(d.name),
            mtime: Math.round(st.mtimeMs),
          };
        } catch (err) {
          const isDir = Boolean(d.isDirectory?.());
          return {
            name: d.name, path: full, isDir, size: 0,
            ext: isDir ? '' : formats.extOf(d.name), mtime: 0,
            unreadable: true, error: err?.code || err?.message || '不可访问',
          };
        }
      });

      entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : NAME_COLLATOR.compare(a.name, b.name)));
      const parentDir = path.dirname(p);
      sendJson(res, 200, { path: p, parent: parentDir === p ? null : parentDir, entries, hiddenCount, depsHiddenCount });
      return true;
    }

    /* --- /api/read --- */
    if (pathname === '/api/read') {
      const p = requirePathParam(parsed, res);
      if (!p) return true;
      const ext = formats.extOf(p);
      if (BINARY_READ_EXT.has(ext)) {
        sendJson(res, 415, { error: `不支持通过 /api/read 读取二进制文件（.${ext}），请改用 /api/raw`, code: 'binary-file', ext, hint: '/api/raw' });
        return true;
      }
      try {
        const info = await readTextSmart(p);
        sendJson(res, 200, {
          path: p, dir: formats.dirOf(p) || path.dirname(p), name: path.basename(p),
          ext, kind: kindFor(p), size: info.size, encoding: info.encoding, text: info.text,
        });
      } catch (e) {
        const mapper = READ_ERRORS[e?.code];
        const [status, body] = mapper ? mapper(e, p, ext) : [500, { error: '读取失败: ' + e.message }];
        sendJson(res, status, body);
      }
      return true;
    }

    /* --- /api/raw --- */
    if (pathname === '/api/raw') {
      const ticket = parsed.searchParams.get('ticket');
      let p = auth.isAuthorized(req, parsed) ? parsed.searchParams.get('path') : '';
      if (!p && ticket) {
        p = auth.consumeTicket(ticket);
        if (!p) return sendJson(res, 403, { error: 'ticket expired or invalid' }), true;
      }
      if (!p) return sendJson(res, 400, { error: 'missing path' }), true;
      applyRawPolicy(res, p);
      res.setHeader('Cache-Control', 'no-cache');
      await sendFile(req, res, p);
      return true;
    }

    /* --- /api/asset --- */
    if (pathname === '/api/asset') {
      const file = parsed.searchParams.get('file');
      const ref = parsed.searchParams.get('ref');
      if (!file || ref === null) return sendJson(res, 400, { error: 'missing file or ref' }), true;
      if (/^https?:\/\//i.test(ref)) {
        try { res.writeHead(302, { Location: ref }); res.end(); } catch (_) {}
        return true;
      }
      if (!ref || ref.includes('\0') || /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/.test(ref)) {
        return sendJson(res, 403, { error: 'absolute ref is not allowed' }), true;
      }
      let resolved = null;
      try { resolved = path.resolve(path.dirname(file), ref); } catch (_) {}
      if (!resolved) return sendJson(res, 404, { error: 'asset not found' }), true;

      const refExt = path.extname(resolved).slice(1).toLowerCase();
      if (!ASSET_EXT.has(refExt)) return sendJson(res, 403, { error: 'asset type not allowed', ext: refExt }), true;

      const real = await fs.promises.realpath(resolved).catch(() => '');
      if (real && (await fs.promises.stat(real).catch(() => null))?.isFile()) {
        await sendFile(req, res, real);
        return true;
      }
      const base = path.basename(resolved);
      for (const root of fallbackImageRoots) {
        const found = await findByNameRecursive(root, base, 6, 20000);
        if (found) { await sendFile(req, res, found); return true; }
      }
      sendJson(res, 404, { error: 'asset not found', file, ref, resolved });
      return true;
    }

    /* --- /api/file/stat --- */
    if (pathname === '/api/file/stat') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' }), true;
      const p = requirePathParam(parsed, res);
      if (!p) return true;
      sendJson(res, 200, Object.assign({ path: p }, await computeFileStatFingerprint(p)));
      return true;
    }

    /* --- /api/subtitles --- */
    if (pathname === '/api/subtitles') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' }), true;
      const p = requirePathParam(parsed, res);
      if (!p) return true;
      const resolvedMedia = path.resolve(p);
      const st = await fs.promises.stat(resolvedMedia).catch(() => null);
      if (!st?.isFile()) return sendJson(res, 404, { error: 'media file not found', tracks: [] }), true;

      const dir = path.dirname(resolvedMedia);
      const base = path.basename(resolvedMedia);
      const ext = path.extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      const stemLower = stem.toLowerCase();
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      const tracks = [];
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        const name = ent.name;
        const low = name.toLowerCase();
        if (!low.endsWith('.srt') && !low.endsWith('.vtt')) continue;
        const subStem = name.slice(0, -4);
        const subStemLow = subStem.toLowerCase();
        if (subStemLow !== stemLower && !subStemLow.startsWith(stemLower + '.')) continue;
        const fullSub = safeJoin(dir, name);
        if (!fullSub) continue;
        try {
          const subStat = await fs.promises.stat(fullSub);
          if (!subStat.isFile() || subStat.size > 4 * 1024 * 1024) continue;
          const { text } = await readTextSmart(fullSub);
          tracks.push({ name, lang: subStemLow === stemLower ? '' : subStem.slice(stem.length + 1), ext: low.endsWith('.vtt') ? 'vtt' : 'srt', text });
        } catch (_) {}
        if (tracks.length >= 12) break;
      }
      tracks.sort((a, b) => NAME_COLLATOR.compare(a.name, b.name));
      sendJson(res, 200, { path: p, tracks });
      return true;
    }

    return false;
  };
}

module.exports = { DRIVES_PATH, createFileRoutes };
