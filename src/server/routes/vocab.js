'use strict';

/**
 * 生词本持久化路由：GET/POST /api/vocab、POST /api/vocab/relocate、PATCH /api/vocab/touch
 * 基于内置 SQLite WAL，零第三方依赖。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { UNSAFE_KEYS, sendJson, readJsonOr400, isValidPathStr, clampStr } = require('../http_utils');
const { computeFileSampleHash, normalizePortablePath } = require('../fingerprint');
const { openAppDb, attachServerClose } = require('../db');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ITEMS = 10000;

const collapseStr = (v, maxLen) => (typeof v !== 'string' ? '' : v.replace(/\s+/g, ' ').trim().slice(0, maxLen).trim());
const clampPathStr = (v, maxLen) => (typeof v !== 'string' || v.includes('\0') ? '' : v.slice(0, maxLen));
const toIntInRange = (v, min, max, fallback) => { const n = Number(v); return Number.isFinite(n) && n >= min ? Math.min(max, Math.floor(n)) : fallback; };
const normalizeWordKey = (word) => (typeof word === 'string' ? word.replace(/\s+/g, ' ').trim().toLowerCase() : '');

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
  const now = Date.now();
  const createdAt = toIntInRange(raw.createdAt, 1, Number.MAX_SAFE_INTEGER, now);
  return {
    id: rawId && !UNSAFE_KEYS.has(rawId) ? rawId : 'vocab-' + now + '-' + crypto.randomBytes(3).toString('hex'),
    word,
    normalizedWord,
    phonetic: clampStr(typeof raw.phonetic === 'string' ? raw.phonetic.trim() : '', 120),
    meanings: sanitizeMeanings(raw.meanings),
    context: collapseStr(raw.context, 280),
    sourceFile: clampPathStr(raw.sourceFile, 1024),
    sourceName: clampStr(typeof raw.sourceName === 'string' ? raw.sourceName.trim() : '', 256),
    sourceDir: clampPathStr(raw.sourceDir, 1024),
    sourceSampleHash: clampStr(typeof raw.sourceSampleHash === 'string' ? raw.sourceSampleHash.trim() : '', 64),
    sourceRelPath: clampPathStr(raw.sourceRelPath, 1024),
    mastered: Boolean(raw.mastered),
    lookupCount: toIntInRange(raw.lookupCount, 1, 1000000, 1),
    createdAt,
    updatedAt: toIntInRange(raw.updatedAt, 1, Number.MAX_SAFE_INTEGER, createdAt),
  };
}

function mergeVocabItems(prev, next) {
  const pri = next.updatedAt > prev.updatedAt ? next : prev;
  const sec = pri === next ? prev : next;
  return {
    id: prev.id,
    word: pri.word,
    normalizedWord: prev.normalizedWord,
    phonetic: pri.phonetic || sec.phonetic,
    meanings: sanitizeMeanings([...pri.meanings, ...sec.meanings]),
    context: pri.context || sec.context,
    sourceFile: pri.sourceFile || sec.sourceFile,
    sourceName: pri.sourceName || sec.sourceName,
    sourceDir: pri.sourceDir || sec.sourceDir,
    sourceSampleHash: pri.sourceSampleHash || sec.sourceSampleHash,
    sourceRelPath: pri.sourceRelPath || sec.sourceRelPath,
    mastered: next.updatedAt === prev.updatedAt ? Boolean(prev.mastered || next.mastered) : pri.mastered,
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
    if (prev) byWord.set(item.normalizedWord, mergeVocabItems(prev, item));
    else if (byWord.size < MAX_ITEMS) byWord.set(item.normalizedWord, item);
  }
  return Array.from(byWord.values());
}

function createVocabRoutes({ appDir }) {
  const appDb = openAppDb(appDir);

  function readAllVocab() {
    const raw = [];
    let maxUpd = appDb.getMetaInt('vocab_updated_at', 0);
    for (const r of appDb.stmts.allVocab.all()) {
      try { raw.push(JSON.parse(r.data_json)); } catch (_) {}
      if (r.updated_at > maxUpd) maxUpd = r.updated_at;
    }
    return { updatedAt: maxUpd, items: sanitizeVocabList(raw) };
  }

  async function enrichSampleHashes(items) {
    const memo = new Map();
    for (const it of items) {
      if (!it.sourceFile || it.sourceSampleHash) continue;
      if (!memo.has(it.sourceFile)) memo.set(it.sourceFile, (await computeFileSampleHash(it.sourceFile)).sampleHash || '');
      const h = memo.get(it.sourceFile);
      if (h) it.sourceSampleHash = h;
    }
  }

  return async function handleVocabRoutes(req, res, parsed, pathname) {
    if (pathname !== '/api/vocab' && pathname !== '/api/vocab/relocate' && pathname !== '/api/vocab/touch') return false;
    attachServerClose(req, appDir);

    if (pathname === '/api/vocab/touch') {
      if (req.method !== 'PATCH') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
      const body = await readJsonOr400(req, res, 4096, { requireObject: true });
      if (!body) return true;
      const key = normalizeWordKey(body.word);
      if (!key) { sendJson(res, 400, { error: '参数无效：需要 word' }); return true; }
      const item = appDb.tx(() => {
        const row = appDb.stmts.getVocab.get(key);
        if (!row) return null;
        let parsedRow;
        try { parsedRow = JSON.parse(row.data_json); } catch (_) { return null; }
        const it = sanitizeVocabItem(parsedRow);
        if (!it) return null;
        const now = Date.now();
        it.lookupCount = Math.min(1000000, it.lookupCount + 1);
        it.updatedAt = now;
        appDb.stmts.putVocab.run(key, it.word, JSON.stringify(it), now);
        appDb.setMeta('vocab_updated_at', now);
        return it;
      });
      if (!item) { sendJson(res, 404, { ok: false, error: 'word not found', item: null }); return true; }
      sendJson(res, 200, { ok: true, item });
      return true;
    }

    if (pathname === '/api/vocab/relocate') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
      const body = await readJsonOr400(req, res, 65536, { requireObject: true });
      if (!body) return true;
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : '';
      if (!isValidPathStr(filePath)) { sendJson(res, 400, { error: '参数无效：需要 filePath' }); return true; }
      const { sampleHash, size } = await computeFileSampleHash(filePath);
      if (!sampleHash || size <= 0) { sendJson(res, 200, { ok: true, updated: 0, sampleHash: '' }); return true; }

      const normNew = normalizePortablePath(filePath);
      const newDir = path.dirname(filePath);
      const newName = path.basename(filePath);
      const { items } = readAllVocab();
      const existsMemo = new Map();
      const changed = [];
      for (const it of items) {
        if (!it.sourceSampleHash || it.sourceSampleHash !== sampleHash || normalizePortablePath(it.sourceFile) === normNew) continue;
        let oldExists = false;
        if (it.sourceFile) {
          if (!existsMemo.has(it.sourceFile)) existsMemo.set(it.sourceFile, await fs.promises.stat(it.sourceFile).then(() => true, () => false));
          oldExists = existsMemo.get(it.sourceFile);
        }
        if (oldExists) continue;
        it.sourceFile = filePath;
        it.sourceDir = newDir;
        it.sourceName = newName;
        changed.push(it);
      }
      if (changed.length) {
        const now = Date.now();
        appDb.tx(() => {
          for (const it of changed) appDb.stmts.putVocab.run(it.normalizedWord, it.word, JSON.stringify(it), it.updatedAt || now);
          appDb.setMeta('vocab_updated_at', now);
        });
        appDb.notifySearch({ type: 'vocab', items });
      }
      sendJson(res, 200, { ok: true, updated: changed.length, sampleHash });
      return true;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const { updatedAt, items } = readAllVocab();
      sendJson(res, 200, { version: 1, updatedAt, items });
      return true;
    }

    if (req.method === 'POST') {
      const body = await readJsonOr400(req, res, MAX_BODY_BYTES, { requireObject: true });
      if (!body) return true;
      if (!Array.isArray(body.items)) { sendJson(res, 400, { error: '参数无效：需要 items（数组）' }); return true; }
      const items = sanitizeVocabList(body.items);
      await enrichSampleHashes(items);
      const now = Date.now();
      appDb.tx(() => {
        appDb.stmts.clearVocab.run();
        for (const it of items) appDb.stmts.putVocab.run(it.normalizedWord, it.word, JSON.stringify(it), it.updatedAt || now);
        appDb.setMeta('vocab_updated_at', now);
      });
      appDb.notifySearch({ type: 'vocab', items });
      sendJson(res, 200, { ok: true, count: items.length, updatedAt: now, items });
      return true;
    }

    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  };
}

module.exports = { createVocabRoutes, sanitizeVocabItem, sanitizeVocabList, normalizeWordKey };
