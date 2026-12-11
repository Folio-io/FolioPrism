'use strict';

/**
 * 原位高亮与批注持久化路由：GET/POST /api/annotations
 * 零第三方依赖；严格遵守数据主权原则，绝不修改原始文档（PDF/DOCX 等）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sendJson, readJsonBody } = require('../http_utils');
const { pathHashOf, computeFileSampleHash } = require('../fingerprint');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const VALID_COLORS = new Set(['anno-yellow', 'anno-green', 'anno-blue', 'anno-pink']);
const VALID_DOC_KINDS = new Set(['markdown', 'html', 'docx', 'pdf']);
const VALID_ANCHOR_MODES = new Set(['pdf-flow', 'prose']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function clampStr(v, maxLen) {
  if (typeof v !== 'string') return '';
  return v.length > maxLen ? v.slice(0, maxLen) : v;
}

function toNonNegInt(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function sanitizeAnchor(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = VALID_ANCHOR_MODES.has(src.mode) ? src.mode : 'prose';
  const startOffset = toNonNegInt(src.startOffset, 0);
  const endOffset = Math.max(startOffset, toNonNegInt(src.endOffset, startOffset));
  return {
    mode,
    page: toNonNegInt(src.page, 0),
    blockId: clampStr(src.blockId, 80),
    headingId: clampStr(src.headingId, 200),
    headingText: clampStr(src.headingText, 300),
    blockTag: clampStr(src.blockTag, 24).toUpperCase(),
    blockIndex: toNonNegInt(src.blockIndex, 0),
    startOffset,
    endOffset,
    prefix: clampStr(src.prefix, 128),
    suffix: clampStr(src.suffix, 128),
  };
}

function sanitizeAnnotation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  const id = rawId
    ? clampStr(rawId, 100)
    : 'anno-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  const color = VALID_COLORS.has(raw.color) ? raw.color : 'anno-yellow';
  const quote = clampStr(raw.quote, 32768);
  const note = clampStr(raw.note, 65536);
  const translation = clampStr(raw.translation, 65536);
  const docKind = VALID_DOC_KINDS.has(raw.docKind) ? raw.docKind : 'markdown';
  const createdRaw = Number(raw.createdAt);
  const createdAt = Number.isFinite(createdRaw) && createdRaw > 0 ? Math.floor(createdRaw) : Date.now();
  const updatedRaw = Number(raw.updatedAt);
  const updatedAt = Number.isFinite(updatedRaw) && updatedRaw > 0 ? Math.floor(updatedRaw) : createdAt;

  return {
    id,
    color,
    quote,
    note,
    translation,
    docKind,
    anchor: sanitizeAnchor(raw.anchor),
    createdAt,
    updatedAt,
  };
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function createEmptyIndex() {
  return {
    version: 1,
    byPathHash: Object.create(null),
    bySampleHash: Object.create(null),
  };
}

function normalizeIndex(raw) {
  const idx = createEmptyIndex();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return idx;
  if (raw.byPathHash && typeof raw.byPathHash === 'object' && !Array.isArray(raw.byPathHash)) {
    for (const [k, v] of Object.entries(raw.byPathHash)) {
      if (UNSAFE_KEYS.has(k) || !v || typeof v !== 'object') continue;
      idx.byPathHash[k] = {
        filePath: typeof v.filePath === 'string' ? v.filePath : '',
        sampleHash: typeof v.sampleHash === 'string' ? v.sampleHash : '',
        count: toNonNegInt(v.count, 0),
        updatedAt: toNonNegInt(v.updatedAt, 0),
      };
    }
  }
  if (raw.bySampleHash && typeof raw.bySampleHash === 'object' && !Array.isArray(raw.bySampleHash)) {
    for (const [k, list] of Object.entries(raw.bySampleHash)) {
      if (UNSAFE_KEYS.has(k) || !Array.isArray(list)) continue;
      const clean = [];
      for (const h of list) {
        if (typeof h === 'string' && h && !UNSAFE_KEYS.has(h) && !clean.includes(h)) {
          clean.push(h);
        }
      }
      if (clean.length) idx.bySampleHash[k] = clean;
    }
  }
  return idx;
}

function removeFromSampleIndex(idx, sampleHash, pathHash) {
  if (!sampleHash || UNSAFE_KEYS.has(sampleHash)) return;
  const list = idx.bySampleHash[sampleHash];
  if (!Array.isArray(list)) return;
  const next = list.filter((h) => h !== pathHash);
  if (next.length) idx.bySampleHash[sampleHash] = next;
  else delete idx.bySampleHash[sampleHash];
}

function addToSampleIndex(idx, sampleHash, pathHash) {
  if (!sampleHash || UNSAFE_KEYS.has(sampleHash)) return;
  const list = Array.isArray(idx.bySampleHash[sampleHash]) ? idx.bySampleHash[sampleHash] : [];
  const next = list.filter((h) => h !== pathHash);
  next.push(pathHash);
  idx.bySampleHash[sampleHash] = next;
}

function createAnnotationRoutes({ appDir }) {
  const ANNO_DIR = path.join(appDir, 'annotations');
  const INDEX_FILE = path.join(ANNO_DIR, 'index.json');

  let writeChain = Promise.resolve();
  function enqueueWrite(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  async function writeJsonAtomic(targetPath, data) {
    await fs.promises.mkdir(ANNO_DIR, { recursive: true });
    const tmp = path.join(
      ANNO_DIR,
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

  async function readIndex() {
    const raw = await readJsonSafe(INDEX_FILE);
    return normalizeIndex(raw);
  }

  function recordPathOf(pathHash) {
    return path.join(ANNO_DIR, pathHash + '.json');
  }

  return async function handleAnnotationRoutes(req, res, parsed, pathname) {
    if (pathname !== '/api/annotations') return false;

    if (req.method === 'GET' || req.method === 'HEAD') {
      const filePath = parsed.searchParams.get('path');
      if (!filePath || typeof filePath !== 'string' || !filePath.trim() || filePath.indexOf('\0') >= 0) {
        sendJson(res, 400, { error: 'missing path' });
        return true;
      }

      const pathHash = pathHashOf(filePath);
      const recordFile = recordPathOf(pathHash);
      const { sampleHash, size } = await computeFileSampleHash(filePath);

      const existing = await readJsonSafe(recordFile);
      if (existing && Array.isArray(existing.items)) {
        sendJson(res, 200, {
          filePath,
          pathHash,
          sampleHash: sampleHash || existing.sampleHash || '',
          items: existing.items,
        });
        return true;
      }

      if (size > 0 && sampleHash) {
        const migrated = await enqueueWrite(async () => {
          const raceCheck = await readJsonSafe(recordFile);
          if (raceCheck && Array.isArray(raceCheck.items)) {
            return {
              filePath,
              pathHash,
              sampleHash: sampleHash || raceCheck.sampleHash || '',
              items: raceCheck.items,
            };
          }

          const idx = await readIndex();
          const candidates = Array.isArray(idx.bySampleHash[sampleHash])
            ? idx.bySampleHash[sampleHash].slice()
            : [];
          if (!candidates.length) return null;

          // 优先最新更新且 items 非空的记录
          const scored = candidates
            .filter((h) => h && h !== pathHash)
            .map((h, order) => ({
              hash: h,
              order,
              updatedAt: (idx.byPathHash[h] && idx.byPathHash[h].updatedAt) || 0,
            }))
            .sort((a, b) => (b.updatedAt - a.updatedAt) || (b.order - a.order));

          for (const cand of scored) {
            const oldRec = await readJsonSafe(recordPathOf(cand.hash));
            if (!oldRec || !Array.isArray(oldRec.items) || oldRec.items.length === 0) continue;

            // 仅当原路径已不在磁盘上时才视为「移动/改名」并迁移批注；
            // 若原文件仍在磁盘上，说明当前打开的是同内容副本，跳过迁移避免误拷贝原文件批注。
            const oldPath =
              (typeof oldRec.filePath === 'string' && oldRec.filePath.trim()) ||
              (idx.byPathHash[cand.hash] &&
                typeof idx.byPathHash[cand.hash].filePath === 'string' &&
                idx.byPathHash[cand.hash].filePath.trim()) ||
              '';
            let oldExists = false;
            if (oldPath) {
              try {
                const st = await fs.promises.stat(oldPath);
                oldExists = st.isFile();
              } catch (_) {
                oldExists = false;
              }
            }
            if (oldExists) continue;

            const cleanItems = oldRec.items.map(sanitizeAnnotation).filter(Boolean);
            if (!cleanItems.length) continue;

            const now = Date.now();
            const newRec = {
              version: 1,
              filePath,
              pathHash,
              sampleHash,
              migratedFrom: cand.hash,
              updatedAt: now,
              items: cleanItems,
            };
            await writeJsonAtomic(recordFile, newRec);
            idx.byPathHash[pathHash] = {
              filePath,
              sampleHash,
              count: cleanItems.length,
              updatedAt: now,
            };
            addToSampleIndex(idx, sampleHash, pathHash);
            await writeJsonAtomic(INDEX_FILE, idx);

            return {
              filePath,
              pathHash,
              sampleHash,
              migratedFrom: cand.hash,
              items: cleanItems,
            };
          }
          return null;
        });

        if (migrated) {
          sendJson(res, 200, migrated);
          return true;
        }
      }

      sendJson(res, 200, {
        filePath,
        pathHash,
        sampleHash: sampleHash || '',
        items: [],
      });
      return true;
    }

    if (req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES);
      } catch (e) {
        const status = (e && (e.status === 413 || /过大/.test(String(e.message)))) ? 413 : 400;
        sendJson(res, status, { error: (e && e.message) || '请求体解析失败' });
        return true;
      }

      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        typeof body.path !== 'string' ||
        !body.path.trim() ||
        body.path.indexOf('\0') >= 0 ||
        !Array.isArray(body.items)
      ) {
        sendJson(res, 400, { error: '参数无效：需要 path（字符串）和 items（数组）' });
        return true;
      }

      const filePath = body.path;
      const pathHash = pathHashOf(filePath);
      const items = body.items.map(sanitizeAnnotation).filter(Boolean);
      const { sampleHash, size } = await computeFileSampleHash(filePath);

      await enqueueWrite(async () => {
        const idx = await readIndex();
        const prevMeta = idx.byPathHash[pathHash];
        if (prevMeta && prevMeta.sampleHash && prevMeta.sampleHash !== sampleHash) {
          removeFromSampleIndex(idx, prevMeta.sampleHash, pathHash);
        }

        const now = Date.now();
        const rec = {
          version: 1,
          filePath,
          pathHash,
          sampleHash,
          updatedAt: now,
          items,
        };
        await writeJsonAtomic(recordPathOf(pathHash), rec);

        idx.byPathHash[pathHash] = {
          filePath,
          sampleHash,
          count: items.length,
          updatedAt: now,
        };
        if (size > 0 && sampleHash) {
          addToSampleIndex(idx, sampleHash, pathHash);
        } else if (sampleHash) {
          removeFromSampleIndex(idx, sampleHash, pathHash);
        }
        await writeJsonAtomic(INDEX_FILE, idx);
      });

      sendJson(res, 200, {
        ok: true,
        filePath,
        pathHash,
        sampleHash,
        count: items.length,
      });
      return true;
    }

    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  };
}

module.exports = {
  createAnnotationRoutes,
  pathHashOf,
  computeFileSampleHash,
};
