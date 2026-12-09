'use strict';

/**
 * 生词本持久化路由：GET/POST /api/vocab
 * 零第三方依赖；串行写入队列与原子替换落盘到 <appDir>/vocab/vocab.json。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sendJson, readJsonBody } = require('../http_utils');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ITEMS = 10000;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function clampStr(v, maxLen) {
  if (typeof v !== 'string') return '';
  return v.length > maxLen ? v.slice(0, maxLen) : v;
}

function collapseStr(v, maxLen) {
  if (typeof v !== 'string') return '';
  const cleaned = v.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

function clampPathStr(v, maxLen) {
  if (typeof v !== 'string' || v.indexOf('\0') >= 0) return '';
  return v.length > maxLen ? v.slice(0, maxLen) : v;
}

function toIntInRange(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, Math.floor(n));
}

function normalizeWordKey(word) {
  if (typeof word !== 'string') return '';
  return word.replace(/\s+/g, ' ').trim().toLowerCase();
}

function sanitizeMeanings(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    const s = clampStr(entry.trim(), 300).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}

function sanitizeVocabItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.word !== 'string') return null;

  const word = collapseStr(raw.word, 120);
  const normalizedWord = normalizeWordKey(word);
  if (!word || !normalizedWord) return null;

  const rawId = typeof raw.id === 'string' ? clampStr(raw.id.trim(), 100).trim() : '';
  const id = rawId && !UNSAFE_KEYS.has(rawId)
    ? rawId
    : 'vocab-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');

  const now = Date.now();
  const createdAt = toIntInRange(raw.createdAt, 1, Number.MAX_SAFE_INTEGER, now);
  const updatedAt = toIntInRange(raw.updatedAt, 1, Number.MAX_SAFE_INTEGER, createdAt);

  return {
    id,
    word,
    normalizedWord,
    phonetic: clampStr(typeof raw.phonetic === 'string' ? raw.phonetic.trim() : '', 120),
    meanings: sanitizeMeanings(raw.meanings),
    context: collapseStr(raw.context, 280),
    sourceFile: clampPathStr(raw.sourceFile, 1024),
    sourceName: clampStr(typeof raw.sourceName === 'string' ? raw.sourceName.trim() : '', 256),
    sourceDir: clampPathStr(raw.sourceDir, 1024),
    mastered: Boolean(raw.mastered),
    lookupCount: toIntInRange(raw.lookupCount, 1, 1000000, 1),
    createdAt,
    updatedAt,
  };
}

function mergeVocabItems(prev, next) {
  const nextIsNewer = next.updatedAt > prev.updatedAt;
  const primary = nextIsNewer ? next : prev;
  const secondary = nextIsNewer ? prev : next;
  const mastered = next.updatedAt === prev.updatedAt
    ? Boolean(prev.mastered || next.mastered)
    : primary.mastered;

  return {
    id: prev.id,
    word: primary.word,
    normalizedWord: prev.normalizedWord,
    phonetic: primary.phonetic || secondary.phonetic,
    meanings: sanitizeMeanings([...primary.meanings, ...secondary.meanings]),
    context: primary.context || secondary.context,
    sourceFile: primary.sourceFile || secondary.sourceFile,
    sourceName: primary.sourceName || secondary.sourceName,
    sourceDir: primary.sourceDir || secondary.sourceDir,
    mastered,
    lookupCount: Math.max(prev.lookupCount, next.lookupCount),
    createdAt: Math.min(prev.createdAt, next.createdAt),
    updatedAt: Math.max(prev.updatedAt, next.updatedAt),
  };
}

function sanitizeVocabList(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const byWord = new Map();
  for (const raw of rawItems) {
    const item = sanitizeVocabItem(raw);
    if (!item) continue;
    const prev = byWord.get(item.normalizedWord);
    if (!prev) {
      if (byWord.size >= MAX_ITEMS) continue;
      byWord.set(item.normalizedWord, item);
    } else {
      byWord.set(item.normalizedWord, mergeVocabItems(prev, item));
    }
  }
  return Array.from(byWord.values());
}

async function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function createVocabRoutes({ appDir }) {
  const VOCAB_DIR = path.join(appDir, 'vocab');
  const VOCAB_FILE = path.join(VOCAB_DIR, 'vocab.json');

  let writeChain = Promise.resolve();
  function enqueueWrite(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  async function writeJsonAtomic(targetPath, data) {
    await fs.promises.mkdir(VOCAB_DIR, { recursive: true });
    const tmp = path.join(
      VOCAB_DIR,
      '.' + path.basename(targetPath) + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex')
    );
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
      await fs.promises.rename(tmp, targetPath);
    } catch (e) {
      try { await fs.promises.unlink(tmp); } catch (_) { /* ignore */ }
      throw e;
    }
  }

  return async function handleVocabRoutes(req, res, parsed, pathname) {
    if (pathname !== '/api/vocab') return false;

    if (req.method === 'GET' || req.method === 'HEAD') {
      const existing = await readJsonSafe(VOCAB_FILE);
      if (!existing || !Array.isArray(existing.items)) {
        sendJson(res, 200, { version: 1, updatedAt: 0, items: [] });
        return true;
      }
      const updatedAt = toIntInRange(existing.updatedAt, 0, Number.MAX_SAFE_INTEGER, 0);
      const items = sanitizeVocabList(existing.items);
      sendJson(res, 200, { version: 1, updatedAt, items });
      return true;
    }

    if (req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES);
      } catch (e) {
        const status = (e && (e.status === 413 || e.code === 'too-large' || /过大/.test(String(e.message)))) ? 413 : 400;
        sendJson(res, status, { error: (e && e.message) || '请求体解析失败' });
        return true;
      }

      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.items)) {
        sendJson(res, 400, { error: '参数无效：需要 items（数组）' });
        return true;
      }

      const items = sanitizeVocabList(body.items);
      const now = await enqueueWrite(async () => {
        const ts = Date.now();
        await writeJsonAtomic(VOCAB_FILE, { version: 1, updatedAt: ts, items });
        return ts;
      });

      sendJson(res, 200, { ok: true, count: items.length, updatedAt: now, items });
      return true;
    }

    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  };
}

module.exports = { createVocabRoutes, sanitizeVocabItem, sanitizeVocabList, normalizeWordKey };
