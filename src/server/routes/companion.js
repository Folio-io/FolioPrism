'use strict';

/**
 * 音视频伴读笔记与视频截帧路由（零第三方依赖）
 *   - GET  /api/companion/note?mediaPath=...
 *   - POST /api/companion/note
 *   - POST /api/companion/frame
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const formats = require('../../shared/formats');
const { sendJson, readJsonBody } = require('../http_utils');

const NOTE_MAX_BYTES = 2 * 1024 * 1024;
const FRAME_MAX_BYTES = 8 * 1024 * 1024;

function makeHttpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function isInsideDir(target, parentDir) {
  const p = process.platform === 'win32' ? parentDir.toLowerCase() : parentDir;
  const t = process.platform === 'win32' ? target.toLowerCase() : target;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return t.startsWith(prefix);
}

/**
 * 先 lstat 检查符号链接与文件类型，再 realpath 校验是否仍在预期父目录内。
 * 即使目标为悬空（broken）符号链接，lstat.isSymbolicLink() 也会在 realpath/mkdir 前直接拦截。
 */
async function assertNoEscape(targetPath, expectedParentDir, requireFile) {
  let lst;
  try {
    lst = await fs.promises.lstat(targetPath);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  if (lst.isSymbolicLink()) {
    throw makeHttpError(403, 'symlink escape forbidden', 'symlink-escape');
  }
  if (requireFile && !lst.isFile()) {
    throw makeHttpError(403, 'target is not a regular file', 'not-regular-file');
  }
  if (!requireFile && !lst.isDirectory()) {
    throw makeHttpError(403, 'assets target is not a directory', 'not-directory');
  }
  const realTarget = await fs.promises.realpath(targetPath);
  if (!isInsideDir(realTarget, expectedParentDir)) {
    throw makeHttpError(403, 'symlink escape forbidden', 'symlink-escape');
  }
  return lst;
}

async function resolveMediaContext(mediaPath) {
  if (typeof mediaPath !== 'string' || !mediaPath.trim() || mediaPath.indexOf('\0') >= 0) {
    throw makeHttpError(400, 'missing or invalid mediaPath', 'bad-request');
  }
  const rawKind = formats.kindOf(mediaPath);
  if (rawKind !== 'video' && rawKind !== 'audio') {
    throw makeHttpError(403, 'mediaPath must be a supported video or audio file', 'unsupported-media');
  }

  let realMediaPath;
  try {
    realMediaPath = await fs.promises.realpath(mediaPath);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
      throw makeHttpError(404, 'media file not found', 'not-found');
    }
    throw e;
  }

  let st;
  try {
    st = await fs.promises.stat(realMediaPath);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
      throw makeHttpError(404, 'media file not found', 'not-found');
    }
    throw e;
  }
  if (!st.isFile()) {
    throw makeHttpError(404, 'mediaPath is not a file', 'not-found');
  }

  const realKind = formats.kindOf(realMediaPath);
  if (realKind !== 'video' && realKind !== 'audio') {
    throw makeHttpError(403, 'symlink target is not a supported media file', 'symlink-escape');
  }

  const realDir = path.dirname(realMediaPath);
  const stem = path.basename(realMediaPath, path.extname(realMediaPath));
  return {
    realMediaPath,
    realKind,
    realDir,
    stem,
    notePath: path.join(realDir, stem + '.md'),
    assetsDir: path.join(realDir, stem + '.assets'),
  };
}

function detectImageExt(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return '';
}

async function atomicWriteFile(dir, prefix, targetPath, data, encoding) {
  const tmp = path.join(
    dir,
    '.' + prefix + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex')
  );
  try {
    if (encoding) {
      await fs.promises.writeFile(tmp, data, encoding);
    } else {
      await fs.promises.writeFile(tmp, data);
    }
    await fs.promises.rename(tmp, targetPath);
  } catch (err) {
    try {
      await fs.promises.unlink(tmp);
    } catch (_) {
      /* ignore */
    }
    throw err;
  }
}

function formatFrameFileName(timeSec, ext) {
  const n = Number(timeSec);
  const safeSec = Number.isFinite(n) && n > 0 ? n : 0;
  const totalMs = Math.max(0, Math.round(safeSec * 1000));
  const totalSec = Math.floor(totalMs / 1000);
  const ms = String(totalMs % 1000).padStart(3, '0');
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return 'frame-' + mm + 'm' + ss + 's-' + ms + '.' + ext;
}

function sendRouteError(res, e) {
  const status = (e && Number.isInteger(e.status) && e.status) || 500;
  sendJson(res, status, {
    error: (e && e.message) || String(e),
    code: (e && e.code) || '',
  });
}

function createCompanionRoutes() {
  return async function handleCompanionRoutes(req, res, parsed, pathname) {
    if (pathname === '/api/companion/note' && req.method === 'GET') {
      try {
        const mediaPath = parsed.searchParams.get('mediaPath') || '';
        const ctx = await resolveMediaContext(mediaPath);
        const st = await assertNoEscape(ctx.notePath, ctx.realDir, true);
        if (!st) {
          sendJson(res, 200, {
            exists: false,
            notePath: ctx.notePath,
            text: '',
            mtime: 0,
          });
          return true;
        }
        if (st.size > NOTE_MAX_BYTES) {
          sendJson(res, 413, { error: '笔记文件超过 2 MB 上限', code: 'too-large' });
          return true;
        }
        const text = await fs.promises.readFile(ctx.notePath, 'utf8');
        sendJson(res, 200, {
          exists: true,
          notePath: ctx.notePath,
          text,
          mtime: Math.round(st.mtimeMs),
        });
      } catch (e) {
        sendRouteError(res, e);
      }
      return true;
    }

    if (pathname === '/api/companion/note' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req, NOTE_MAX_BYTES + 256 * 1024);
      } catch (e) {
        const status = e && e.status === 413 ? 413 : 400;
        sendJson(res, status, {
          error: (e && e.message) || '请求体无效',
          code: status === 413 ? 'too-large' : 'bad-request',
        });
        return true;
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { error: '请求体必须是 JSON 对象', code: 'bad-request' });
        return true;
      }

      try {
        const ctx = await resolveMediaContext(body.mediaPath);
        if (typeof body.text !== 'string') {
          sendJson(res, 400, { error: 'text must be a string', code: 'bad-request' });
          return true;
        }
        if (Buffer.byteLength(body.text, 'utf8') > NOTE_MAX_BYTES) {
          sendJson(res, 413, { error: '笔记内容超过 2 MB 上限', code: 'too-large' });
          return true;
        }

        const hasExpected = body.expectedMtime !== undefined && body.expectedMtime !== null;
        let expectedMtime = 0;
        if (hasExpected) {
          const validType =
            typeof body.expectedMtime === 'number' ||
            (typeof body.expectedMtime === 'string' && body.expectedMtime.trim() !== '');
          const parsedMtime = Number(body.expectedMtime);
          if (!validType || !Number.isFinite(parsedMtime)) {
            sendJson(res, 400, { error: 'invalid expectedMtime', code: 'bad-request' });
            return true;
          }
          expectedMtime = parsedMtime;
        }

        const st = await assertNoEscape(ctx.notePath, ctx.realDir, true);
        const diskMtime = st ? Math.round(st.mtimeMs) : 0;
        if (hasExpected && expectedMtime !== diskMtime) {
          let diskText = '';
          if (st && st.size <= NOTE_MAX_BYTES) {
            try {
              diskText = await fs.promises.readFile(ctx.notePath, 'utf8');
            } catch (_) {
              diskText = '';
            }
          }
          sendJson(res, 409, {
            error: '磁盘上的笔记已被外部修改',
            code: 'conflict',
            diskMtime,
            diskText,
          });
          return true;
        }

        await atomicWriteFile(ctx.realDir, ctx.stem + '.md', ctx.notePath, body.text, 'utf8');
        const newSt = await fs.promises.stat(ctx.notePath);
        sendJson(res, 200, {
          ok: true,
          notePath: ctx.notePath,
          mtime: Math.round(newSt.mtimeMs),
        });
      } catch (e) {
        sendRouteError(res, e);
      }
      return true;
    }

    if (pathname === '/api/companion/frame' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req, FRAME_MAX_BYTES);
      } catch (e) {
        const status = e && e.status === 413 ? 413 : 400;
        sendJson(res, status, {
          error: (e && e.message) || '请求体无效',
          code: status === 413 ? 'too-large' : 'bad-request',
        });
        return true;
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { error: '请求体必须是 JSON 对象', code: 'bad-request' });
        return true;
      }

      try {
        const ctx = await resolveMediaContext(body.mediaPath);
        if (ctx.realKind !== 'video') {
          sendJson(res, 400, { error: 'frame capture requires video', code: 'bad-request' });
          return true;
        }
        if (typeof body.dataBase64 !== 'string' || !body.dataBase64.trim()) {
          sendJson(res, 400, { error: 'missing dataBase64', code: 'bad-request' });
          return true;
        }

        const rawB64 = body.dataBase64
          .replace(/^data:image\/(?:jpeg|jpg|png|webp);base64,/i, '')
          .replace(/\s+/g, '');
        if (!rawB64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)) {
          sendJson(res, 400, { error: 'unsupported or invalid image data', code: 'invalid-image' });
          return true;
        }

        const buf = Buffer.from(rawB64, 'base64');
        const ext = detectImageExt(buf);
        if (!ext) {
          sendJson(res, 400, { error: 'unsupported or invalid image data', code: 'invalid-image' });
          return true;
        }

        await assertNoEscape(ctx.assetsDir, ctx.realDir, false);
        await fs.promises.mkdir(ctx.assetsDir, { recursive: true });
        await assertNoEscape(ctx.assetsDir, ctx.realDir, false);

        const fileName = formatFrameFileName(body.timeSec, ext);
        const targetFile = path.join(ctx.assetsDir, fileName);
        await assertNoEscape(targetFile, ctx.assetsDir, true);
        await atomicWriteFile(ctx.assetsDir, fileName, targetFile, buf, null);

        sendJson(res, 200, {
          ok: true,
          relPath: './' + ctx.stem + '.assets/' + fileName,
          fileName,
          notePath: ctx.notePath,
        });
      } catch (e) {
        sendRouteError(res, e);
      }
      return true;
    }

    return false;
  };
}

module.exports = {
  createCompanionRoutes,
};
