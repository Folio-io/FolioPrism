'use strict';

/**
 * 音视频伴读笔记与视频截帧路由（零第三方依赖）
 *   - GET  /api/companion/note?mediaPath=...
 *   - POST /api/companion/note
 *   - POST /api/companion/frame
 */

const fs = require('node:fs');
const path = require('node:path');
const formats = require('../../shared/formats');
const { sendJson, readJsonOr400, isValidPathStr, requirePathParam, writeFileAtomic, createWriteQueue } = require('../http_utils');

const NOTE_MAX_BYTES = 2 * 1024 * 1024;
const FRAME_MAX_BYTES = 8 * 1024 * 1024;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isMedia = (k) => k === 'video' || k === 'audio';
const httpErr = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

function isInsideDir(target, parentDir) {
  const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const p = norm(parentDir);
  return norm(target).startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** 先 lstat 拦截悬空/合法符号链接与非预期类型，再 realpath 校验仍在父目录内 */
async function assertNoEscape(targetPath, expectedParentDir, requireFile) {
  let lst;
  try { lst = await fs.promises.lstat(targetPath); }
  catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
  if (lst.isSymbolicLink()) throw httpErr(403, 'symlink escape forbidden', 'symlink-escape');
  if (requireFile && !lst.isFile()) throw httpErr(403, 'target is not a regular file', 'not-regular-file');
  if (!requireFile && !lst.isDirectory()) throw httpErr(403, 'assets target is not a directory', 'not-directory');
  if (!isInsideDir(await fs.promises.realpath(targetPath), expectedParentDir)) {
    throw httpErr(403, 'symlink escape forbidden', 'symlink-escape');
  }
  return lst;
}

async function resolveMediaContext(mediaPath) {
  if (!isValidPathStr(mediaPath)) throw httpErr(400, 'missing or invalid mediaPath', 'bad-request');
  if (!isMedia(formats.kindOf(mediaPath))) throw httpErr(403, 'mediaPath must be a supported video or audio file', 'unsupported-media');
  let realMediaPath, st;
  try {
    realMediaPath = await fs.promises.realpath(mediaPath);
    st = await fs.promises.stat(realMediaPath);
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw httpErr(404, 'media file not found', 'not-found');
    throw e;
  }
  if (!st.isFile()) throw httpErr(404, 'mediaPath is not a file', 'not-found');
  const realKind = formats.kindOf(realMediaPath);
  if (!isMedia(realKind)) throw httpErr(403, 'symlink target is not a supported media file', 'symlink-escape');
  const realDir = path.dirname(realMediaPath);
  const stem = path.basename(realMediaPath, path.extname(realMediaPath));
  return {
    realMediaPath, realKind, realDir, stem,
    notePath: path.join(realDir, stem + '.md'),
    assetsDir: path.join(realDir, stem + '.assets'),
  };
}

function detectImageExt(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return 'png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return '';
}

function formatFrameFileName(timeSec, ext) {
  const n = Number(timeSec);
  const totalMs = Math.max(0, Math.round((Number.isFinite(n) && n > 0 ? n : 0) * 1000));
  const totalSec = Math.floor(totalMs / 1000);
  const pad = (v, len = 2) => String(v).padStart(len, '0');
  return `frame-${pad(Math.floor(totalSec / 60))}m${pad(totalSec % 60)}s-${pad(totalMs % 1000, 3)}.${ext}`;
}

function sendRouteError(res, e) {
  sendJson(res, Number.isInteger(e?.status) ? e.status : 500, { error: e?.message || String(e), code: e?.code || '' });
}

function createCompanionRoutes() {
  const queues = new Map();
  const enqueueNote = (notePath, fn) => {
    const key = process.platform === 'win32' ? notePath.toLowerCase() : notePath;
    let q = queues.get(key);
    if (!q) {
      if (queues.size >= 64) queues.delete(queues.keys().next().value);
      q = createWriteQueue();
      queues.set(key, q);
    }
    return q(fn);
  };

  return async function handleCompanionRoutes(req, res, parsed, pathname) {
    if (pathname === '/api/companion/note' && req.method === 'GET') {
      const mediaPath = requirePathParam(parsed, res, 'mediaPath');
      if (!mediaPath) return true;
      try {
        const ctx = await resolveMediaContext(mediaPath);
        const st = await assertNoEscape(ctx.notePath, ctx.realDir, true);
        if (!st) return sendJson(res, 200, { exists: false, notePath: ctx.notePath, text: '', mtime: 0 }), true;
        if (st.size > NOTE_MAX_BYTES) return sendJson(res, 413, { error: '笔记文件超过 2 MB 上限', code: 'too-large' }), true;
        const text = await fs.promises.readFile(ctx.notePath, 'utf8');
        sendJson(res, 200, { exists: true, notePath: ctx.notePath, text, mtime: Math.round(st.mtimeMs) });
      } catch (e) { sendRouteError(res, e); }
      return true;
    }

    if (pathname === '/api/companion/note' && req.method === 'POST') {
      const body = await readJsonOr400(req, res, NOTE_MAX_BYTES + 256 * 1024, { requireObject: true });
      if (!body) return true;
      try {
        const ctx = await resolveMediaContext(body.mediaPath);
        if (typeof body.text !== 'string') return sendJson(res, 400, { error: 'text must be a string', code: 'bad-request' }), true;
        if (Buffer.byteLength(body.text, 'utf8') > NOTE_MAX_BYTES) {
          return sendJson(res, 413, { error: '笔记内容超过 2 MB 上限', code: 'too-large' }), true;
        }
        const hasExpected = body.expectedMtime !== undefined && body.expectedMtime !== null;
        let expectedMtime = 0;
        if (hasExpected) {
          const okType = typeof body.expectedMtime === 'number' || (typeof body.expectedMtime === 'string' && body.expectedMtime.trim() !== '');
          expectedMtime = Number(body.expectedMtime);
          if (!okType || !Number.isFinite(expectedMtime)) return sendJson(res, 400, { error: 'invalid expectedMtime', code: 'bad-request' }), true;
        }

        // 按媒体文件串行化伴读笔记写入，消除自动保存与 Ctrl+S 并发 409 竞态
        await enqueueNote(ctx.notePath, async () => {
          const st = await assertNoEscape(ctx.notePath, ctx.realDir, true);
          const diskMtime = st ? Math.round(st.mtimeMs) : 0;
          if (hasExpected && expectedMtime !== diskMtime) {
            const diskText = st && st.size <= NOTE_MAX_BYTES ? await fs.promises.readFile(ctx.notePath, 'utf8').catch(() => '') : '';
            return sendJson(res, 409, { error: '磁盘上的笔记已被外部修改', code: 'conflict', diskMtime, diskText });
          }
          await writeFileAtomic(ctx.notePath, body.text, 'utf8');
          const newSt = await fs.promises.stat(ctx.notePath);
          sendJson(res, 200, { ok: true, notePath: ctx.notePath, mtime: Math.round(newSt.mtimeMs) });
        });
      } catch (e) { sendRouteError(res, e); }
      return true;
    }

    if (pathname === '/api/companion/frame' && req.method === 'POST') {
      const body = await readJsonOr400(req, res, FRAME_MAX_BYTES, { requireObject: true });
      if (!body) return true;
      try {
        const ctx = await resolveMediaContext(body.mediaPath);
        if (ctx.realKind !== 'video') return sendJson(res, 400, { error: 'frame capture requires video', code: 'bad-request' }), true;
        if (typeof body.dataBase64 !== 'string' || !body.dataBase64.trim()) {
          return sendJson(res, 400, { error: 'missing dataBase64', code: 'bad-request' }), true;
        }
        const rawB64 = body.dataBase64.replace(/^data:image\/(?:jpeg|jpg|png|webp);base64,/i, '').replace(/\s+/g, '');
        if (!rawB64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)) {
          return sendJson(res, 400, { error: 'unsupported or invalid image data', code: 'invalid-image' }), true;
        }
        const buf = Buffer.from(rawB64, 'base64');
        const ext = detectImageExt(buf);
        if (!ext) return sendJson(res, 400, { error: 'unsupported or invalid image data', code: 'invalid-image' }), true;

        await assertNoEscape(ctx.assetsDir, ctx.realDir, false);
        await fs.promises.mkdir(ctx.assetsDir, { recursive: true });
        await assertNoEscape(ctx.assetsDir, ctx.realDir, false);
        const fileName = formatFrameFileName(body.timeSec, ext);
        const targetFile = path.join(ctx.assetsDir, fileName);
        await assertNoEscape(targetFile, ctx.assetsDir, true);
        await writeFileAtomic(targetFile, buf);
        sendJson(res, 200, { ok: true, relPath: `./${ctx.stem}.assets/${fileName}`, fileName, notePath: ctx.notePath });
      } catch (e) { sendRouteError(res, e); }
      return true;
    }

    return false;
  };
}

module.exports = { createCompanionRoutes };
