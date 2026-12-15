'use strict';

/**
 * 原位高亮与批注持久化路由：GET/POST /api/annotations（基于内置 SQLite WAL）
 * 零第三方依赖；严格遵守数据主权原则，绝不修改原始文档（PDF/DOCX/EPUB 等）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sendJson, readJsonOr400, isValidPathStr, requirePathParam, writeJsonAtomic, clampStr, clampInt } = require('../http_utils');
const { pathHashOf, computeFileSampleHash } = require('../fingerprint');
const { openAppDb, attachServerClose } = require('../db');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const VALID_COLORS = new Set(['anno-yellow', 'anno-green', 'anno-blue', 'anno-pink']);
const VALID_DOC_KINDS = new Set(['markdown', 'html', 'docx', 'pdf', 'epub']);
const VALID_ANCHOR_MODES = new Set(['pdf-flow', 'prose']);

function sanitizeAnchor(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const startOffset = clampInt(s.startOffset, 0);
  return {
    mode: VALID_ANCHOR_MODES.has(s.mode) ? s.mode : 'prose',
    page: clampInt(s.page, 0),
    blockId: clampStr(s.blockId, 80),
    headingId: clampStr(s.headingId, 200),
    headingText: clampStr(s.headingText, 300),
    blockTag: clampStr(s.blockTag, 24).toUpperCase(),
    blockIndex: clampInt(s.blockIndex, 0),
    startOffset,
    endOffset: Math.max(startOffset, clampInt(s.endOffset, startOffset)),
    prefix: clampStr(s.prefix, 128),
    suffix: clampStr(s.suffix, 128),
  };
}

function sanitizeAnnotation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const now = Date.now();
  const createdRaw = Number(raw.createdAt);
  const createdAt = Number.isFinite(createdRaw) && createdRaw > 0 ? Math.floor(createdRaw) : now;
  const updatedRaw = Number(raw.updatedAt);
  return {
    id: rawId ? clampStr(rawId, 100) : 'anno-' + now + '-' + crypto.randomBytes(3).toString('hex'),
    color: VALID_COLORS.has(raw.color) ? raw.color : 'anno-yellow',
    quote: clampStr(raw.quote, 32768),
    note: clampStr(raw.note, 65536),
    translation: clampStr(raw.translation, 65536),
    docKind: VALID_DOC_KINDS.has(raw.docKind) ? raw.docKind : 'markdown',
    anchor: sanitizeAnchor(raw.anchor),
    createdAt,
    updatedAt: Number.isFinite(updatedRaw) && updatedRaw > 0 ? Math.floor(updatedRaw) : createdAt,
  };
}

const parseItems = (json) => { try { const a = JSON.parse(json || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; } };

function createAnnotationRoutes({ appDir }) {
  const appDb = openAppDb(appDir);
  const annoDir = path.join(appDir, 'annotations');
  const indexFile = path.join(annoDir, 'index.json');

  return async function handleAnnotationRoutes(req, res, parsed, pathname) {
    if (pathname !== '/api/annotations') return false;
    attachServerClose(req, appDir);

    if (req.method === 'GET' || req.method === 'HEAD') {
      const filePath = requirePathParam(parsed, res, 'path');
      if (!filePath) return true;

      const pathHash = pathHashOf(filePath);
      const hit = appDb.stmts.getAnno.get(pathHash);
      if (hit) {
        sendJson(res, 200, { filePath, pathHash, sampleHash: hit.sample_hash || '', items: parseItems(hit.items_json) });
        return true;
      }

      const { sampleHash, size } = await computeFileSampleHash(filePath);
      if (size > 0 && sampleHash) {
        for (const cand of appDb.stmts.bySampleAnno.all(sampleHash, pathHash)) {
          const oldItems = parseItems(cand.items_json).map(sanitizeAnnotation).filter(Boolean);
          if (!oldItems.length) continue;
          const oldExists = cand.file_path
            ? await fs.promises.stat(cand.file_path).then((s) => s.isFile(), () => false)
            : false;
          if (oldExists) continue;

          const migrated = appDb.tx(() => {
            const race = appDb.stmts.getAnno.get(pathHash);
            if (race) return { filePath, pathHash, sampleHash: race.sample_hash || sampleHash, items: parseItems(race.items_json) };
            appDb.stmts.putAnno.run(pathHash, filePath, sampleHash, Date.now(), JSON.stringify(oldItems), oldItems.length);
            return { filePath, pathHash, sampleHash, migratedFrom: cand.path_hash, items: oldItems };
          });
          if (migrated.migratedFrom) appDb.notifySearch({ type: 'annotation', pathHash, filePath, items: migrated.items });
          sendJson(res, 200, migrated);
          return true;
        }
      }
      sendJson(res, 200, { filePath, pathHash, sampleHash: sampleHash || '', items: [] });
      return true;
    }

    if (req.method === 'POST') {
      const body = await readJsonOr400(req, res, MAX_BODY_BYTES, { requireObject: true });
      if (!body) return true;
      if (!isValidPathStr(body.path) || !Array.isArray(body.items)) {
        sendJson(res, 400, { error: '参数无效：需要 path（字符串）和 items（数组）' });
        return true;
      }

      const filePath = body.path;
      const pathHash = pathHashOf(filePath);
      const items = body.items.map(sanitizeAnnotation).filter(Boolean);
      const { sampleHash } = await computeFileSampleHash(filePath);
      const now = Date.now();

      appDb.tx(() => appDb.stmts.putAnno.run(pathHash, filePath, sampleHash, now, JSON.stringify(items), items.length));
      appDb.notifySearch({ type: 'annotation', pathHash, filePath, items });

      await writeJsonAtomic(path.join(annoDir, pathHash + '.json'), { version: 1, filePath, pathHash, sampleHash, updatedAt: now, items });
      await fs.promises.access(indexFile).catch(() => writeJsonAtomic(indexFile, { version: 1, engine: 'sqlite' }));

      sendJson(res, 200, { ok: true, filePath, pathHash, sampleHash, count: items.length });
      return true;
    }

    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  };
}

module.exports = { createAnnotationRoutes, pathHashOf, computeFileSampleHash };
