'use strict';

/**
 * 服务端通用 HTTP 辅助与批量异步日志工具（零第三方依赖）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function sendJson(res, code, obj) {
  let buf;
  try {
    buf = Buffer.from(JSON.stringify(obj), 'utf8');
  } catch (_) {
    buf = Buffer.from('{"error":"serialize failed"}', 'utf8');
  }
  try {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      // 配置、日志、文件内容都不应被浏览器或代理缓存
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  } catch (_) {
    /* 客户端可能已断开 */
  }
}

function sendPlain(res, code, text) {
  const buf = Buffer.from(String(text), 'utf8');
  try {
    res.writeHead(code, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': buf.length,
    });
    res.end(buf);
  } catch (_) {
    /* 客户端可能已断开 */
  }
}

/** 读取 POST 的 JSON 请求体（默认上限 2 MB，翻译段落够用） */
function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const max = limit || 2 * 1024 * 1024;
    const chunks = [];
    let size = 0;
    let settled = false;
    let tooLarge = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (c) => {
      if (settled || tooLarge) return;
      size += c.length;
      if (size > max) {
        tooLarge = true;
        chunks.length = 0;
        const err = new Error('请求体过大');
        err.status = 413;
        err.code = 'too-large';
        fail(err);
        try { req.resume(); } catch (_) {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled || tooLarge) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        settled = true;
        return resolve({});
      }
      try {
        const parsed = JSON.parse(raw);
        settled = true;
        resolve(parsed);
      } catch (_) {
        const err = new Error('请求体不是合法 JSON');
        err.status = 400;
        fail(err);
      }
    });
    req.on('error', (err) => {
      if (settled || tooLarge) return;
      fail(err);
    });
  });
}

function decodeSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch (_) {
    return s;
  }
}

/** 小并发批处理，避免大目录一次性打开几千个 stat */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const LOG_EXIT_HOOK_SYM = Symbol.for('folioprism.server.logExitHook');
const LOG_EXIT_REG_SYM = Symbol.for('folioprism.server.logExitRegistered');

/**
 * 批量异步日志器：攒一批异步落盘并按 5 MB 轮转，进程退出前同步刷盘。
 */
function createLogger(logFile, maxBytes) {
  const memLogs = [];
  const logMaxBytes = maxBytes || 5 * 1024 * 1024;
  let pendingLogs = [];
  let logFlushTimer = null;
  let logFlushing = false;
  let logBytes = -1;

  function flushLogs() {
    logFlushTimer = null;
    if (!pendingLogs.length || logFlushing) return;
    const chunk = pendingLogs.join('\n') + '\n';
    pendingLogs = [];
    logFlushing = true;

    fs.promises
      .stat(logFile)
      .then((st) => {
        logBytes = st.size;
      })
      .catch(() => {
        logBytes = 0;
      })
      .then(() => {
        if (logBytes < logMaxBytes) return null;
        // 超过 5 MB 就轮转，只保留一份 .1，避免 runtime.log 无限增长
        return fs.promises
          .rm(logFile + '.1', { force: true })
          .catch(() => {})
          .then(() => fs.promises.rename(logFile, logFile + '.1'))
          .catch(() => {})
          .then(() => {
            logBytes = 0;
          });
      })
      .then(() => fs.promises.appendFile(logFile, chunk, 'utf8'))
      .catch(() => {})
      .then(() => {
        logBytes += Buffer.byteLength(chunk);
        logFlushing = false;
        if (pendingLogs.length) flushLogs();
      });
  }

  function logEntry(entry) {
    const line = JSON.stringify(entry);
    memLogs.push(line);
    if (memLogs.length > 500) memLogs.splice(0, memLogs.length - 500);

    pendingLogs.push(line);
    if (pendingLogs.length >= 100) {
      if (logFlushTimer) {
        clearTimeout(logFlushTimer);
        logFlushTimer = null;
      }
      flushLogs();
      return;
    }
    if (!logFlushTimer && !logFlushing) {
      logFlushTimer = setTimeout(flushLogs, 1000);
      if (logFlushTimer.unref) logFlushTimer.unref();
    }
  }

  function flushSync() {
    if (!pendingLogs.length) return;
    try {
      fs.appendFileSync(logFile, pendingLogs.join('\n') + '\n');
    } catch (_) {
      /* ignore */
    }
    pendingLogs = [];
  }

  process[LOG_EXIT_HOOK_SYM] = flushSync;
  if (!process[LOG_EXIT_REG_SYM]) {
    process[LOG_EXIT_REG_SYM] = true;
    process.on('exit', () => {
      const fn = process[LOG_EXIT_HOOK_SYM];
      if (typeof fn === 'function') fn();
    });
  }

  return {
    logEntry,
    getRecentLogs: () => memLogs.slice(-500),
    flushSync,
  };
}


async function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

async function writeJsonAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(targetPath) + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex'));
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fs.promises.rename(tmp, targetPath);
  } catch (e) {
    try { await fs.promises.unlink(tmp); } catch (_) { /* ignore */ }
    throw e;
  }
}

function createWriteQueue() {
  let chain = Promise.resolve();
  return function enqueueWrite(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
}

function clampStr(v, maxLen) {
  if (typeof v !== 'string') return '';
  return v.length > maxLen ? v.slice(0, maxLen) : v;
}

async function readJsonOr400(req, res, maxBytes) {
  try {
    return await readJsonBody(req, maxBytes);
  } catch (e) {
    sendJson(res, e.status || 400, { error: e.message });
    return null;
  }
}

module.exports = {
  sendJson,
  sendPlain,
  readJsonBody,
  readJsonOr400,
  decodeSafe,
  mapLimit,
  createLogger,
  readJsonSafe,
  writeJsonAtomic,
  createWriteQueue,
  clampStr,
};
