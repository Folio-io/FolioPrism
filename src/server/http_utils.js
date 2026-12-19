'use strict';

/**
 * 服务端通用 HTTP 辅助、安全原语、原子落盘与批量异步日志工具（零第三方依赖）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sendBuf(res, code, contentType, buf, extra) {
  try {
    res.writeHead(code, Object.assign({ 'Content-Type': contentType, 'Content-Length': buf.length }, extra));
    res.end(buf);
  } catch (_) {}
}

function sendJson(res, code, obj) {
  let buf;
  try { buf = Buffer.from(JSON.stringify(obj), 'utf8'); }
  catch (_) { buf = Buffer.from('{"error":"serialize failed"}', 'utf8'); }
  sendBuf(res, code, 'application/json; charset=utf-8', buf, { 'Cache-Control': 'no-store' });
}

function sendPlain(res, code, text) {
  sendBuf(res, code, 'text/plain; charset=utf-8', Buffer.from(String(text), 'utf8'));
}

function readJsonBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        fail(Object.assign(new Error('请求体过大'), { status: 413, code: 'too-large' }));
        try { req.resume(); } catch (_) {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) { settled = true; return resolve({}); }
      try { const parsed = JSON.parse(raw); settled = true; resolve(parsed); }
      catch (_) { fail(Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'invalid-json' })); }
    });
    req.on('error', fail);
  });
}

async function readJsonOr400(req, res, maxBytes, opts) {
  try {
    const body = await readJsonBody(req, maxBytes);
    if (opts && opts.requireObject && (!body || typeof body !== 'object' || Array.isArray(body))) {
      sendJson(res, 400, Object.assign({ error: '请求体必须是 JSON 对象' }, opts.extraError));
      return null;
    }
    return body;
  } catch (e) {
    const status = (e && (e.status || (/过大/.test(String(e.message)) ? 413 : 400))) || 400;
    sendJson(res, status, Object.assign({ error: (e && e.message) || '请求体解析失败' }, opts && opts.extraError));
    return null;
  }
}

function isValidPathStr(v) {
  return typeof v === 'string' && v.trim().length > 0 && v.indexOf('\0') < 0;
}

function requirePathParam(parsed, res, name = 'path') {
  const v = parsed.searchParams.get(name);
  if (!isValidPathStr(v)) {
    sendJson(res, 400, { error: 'missing ' + name });
    return null;
  }
  return v;
}

function decodeSafe(s) {
  try { return decodeURIComponent(s); } catch (_) { return s; }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let i = idx++; i < items.length; i = idx++) out[i] = await fn(items[i], i);
    })
  );
  return out;
}

const LOG_EXIT_HOOK_SYM = Symbol.for('folioprism.server.logExitHook');
const LOG_EXIT_REG_SYM = Symbol.for('folioprism.server.logExitRegistered');

function createLogger(logFile, maxBytes = 5 * 1024 * 1024) {
  const memLogs = [];
  let pendingLogs = [];
  let timer = null;
  let flushing = false;
  let logBytes = -1;

  async function flushLogs() {
    timer = null;
    if (!pendingLogs.length || flushing) return;
    const chunk = pendingLogs.join('\n') + '\n';
    pendingLogs = [];
    flushing = true;
    try {
      logBytes = await fs.promises.stat(logFile).then((s) => s.size, () => 0);
      if (logBytes >= maxBytes) {
        await fs.promises.rm(logFile + '.1', { force: true }).catch(() => {});
        await fs.promises.rename(logFile, logFile + '.1').catch(() => {});
        logBytes = 0;
      }
      await fs.promises.appendFile(logFile, chunk, 'utf8');
      logBytes += Buffer.byteLength(chunk);
    } catch (_) {}
    flushing = false;
    if (pendingLogs.length) flushLogs();
  }

  function logEntry(entry) {
    const line = JSON.stringify(entry);
    memLogs.push(line);
    if (memLogs.length > 500) memLogs.splice(0, memLogs.length - 500);
    pendingLogs.push(line);
    if (pendingLogs.length >= 100) {
      if (timer) { clearTimeout(timer); timer = null; }
      flushLogs();
    } else if (!timer && !flushing) {
      timer = setTimeout(flushLogs, 1000);
      if (timer.unref) timer.unref();
    }
  }

  function flushSync() {
    if (!pendingLogs.length) return;
    try { fs.appendFileSync(logFile, pendingLogs.join('\n') + '\n'); } catch (_) {}
    pendingLogs = [];
  }

  process[LOG_EXIT_HOOK_SYM] = flushSync;
  if (!process[LOG_EXIT_REG_SYM]) {
    process[LOG_EXIT_REG_SYM] = true;
    process.on('exit', () => { if (typeof process[LOG_EXIT_HOOK_SYM] === 'function') process[LOG_EXIT_HOOK_SYM](); });
  }
  return { logEntry, getRecentLogs: () => memLogs.slice(-500), flushSync };
}

async function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) { return null; }
}

async function writeFileAtomic(targetPath, content, encoding = 'utf8') {
  const dir = path.dirname(targetPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(targetPath) + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex'));
  try {
    await fs.promises.writeFile(tmp, content, Buffer.isBuffer(content) ? undefined : encoding);
    await fs.promises.rename(tmp, targetPath);
  } catch (e) {
    try { await fs.promises.unlink(tmp); } catch (_) {}
    throw e;
  }
}

async function writeJsonAtomic(targetPath, data, pretty = false) {
  return writeFileAtomic(targetPath, pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data), 'utf8');
}

function createWriteQueue() {
  let chain = Promise.resolve();
  return (fn) => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
}

const clampStr = (v, maxLen) => (typeof v !== 'string' ? '' : v.length > maxLen ? v.slice(0, maxLen) : v);
const clampInt = (v, fallback = 0) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback; };

module.exports = {
  UNSAFE_KEYS,
  sendJson,
  sendPlain,
  readJsonBody,
  readJsonOr400,
  isValidPathStr,
  requirePathParam,
  decodeSafe,
  mapLimit,
  createLogger,
  readJsonSafe,
  writeFileAtomic,
  writeJsonAtomic,
  createWriteQueue,
  clampStr,
  clampInt,
};
