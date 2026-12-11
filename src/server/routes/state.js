'use strict';

/**
 * 统一本地状态持久化与脱敏资产备份路由（零第三方依赖）
 *   - GET  /api/state                读取持久化到 <appDir>/state.json 的前端状态
 *   - POST /api/state                增量合并/删除状态键（串行写队列 + 按键级版本冲突检测 + 原子替换）
 *   - GET  /api/state/backup         导出可迁移个人资产快照（含 SHA-256 完整性摘要，严格剥离敏感凭据）
 *   - POST /api/state/backup/preview 只读校验并生成恢复前预览（不修改任何现有用户数据）
 *   - POST /api/state/backup/restore 恢复可迁移资产快照（完整性校验 + 事务回滚 + 速率限制）
 *
 * 自动轮转备份：可在启动时调用 createAutoBackupIfDue()，在 <appDir>/backups/ 保留最近 5 份按日快照。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sendJson, readJsonBody } = require('../http_utils');
const {
  MAX_BACKUP_BYTES,
  stripConfigSecrets,
  computeBackupIntegrity,
  validateBackupPayload,
  buildBackupPreview,
  createRollbackSnapshot,
  restoreRollbackSnapshot,
  cleanupRollbackSnapshot,
} = require('../backup');

const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_AUTO_BACKUPS = 5;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_RESTORE_WINDOW_MS = 60 * 1000;
const DEFAULT_RESTORE_MAX_HITS = 10;

/** 与 src/renderer/core/state.js 中 LS 严格对齐的 21 个白名单状态键 */
const ALLOWED_STATE_KEYS = new Set([
  'media-reader/theme',
  'media-reader/font',
  'media-reader/pdfZoom',
  'media-reader/wide',
  'media-reader/tocOff',
  'media-reader/lastRoot',
  'media-reader/lastFile',
  'media-reader/scroll',
  'media-reader/bilingualMode',
  'media-reader/continueFiles',
  'media-reader/videoProgress',
  'media-reader/rightPanelWidth',
  'media-reader/annotations',
  'media-reader/tabs',
  'media-reader/onboarded',
  'media-reader/vocab',
  'media-reader/favorites',
  'media-reader/workspaces',
  'media-reader/activeWorkspace',
  'media-reader/sidebarTab',
  'media-reader/outlineListTab',
]);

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
  const tmp = path.join(
    dir,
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

function sanitizeStateMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of Object.keys(raw)) {
    if (UNSAFE_KEYS.has(k) || !ALLOWED_STATE_KEYS.has(k)) continue;
    const v = raw[k];
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function sanitizeKeyRevisions(raw, maxRev) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of Object.keys(raw)) {
    if (UNSAFE_KEYS.has(k) || !ALLOWED_STATE_KEYS.has(k)) continue;
    const n = Number(raw[k]);
    if (Number.isFinite(n) && n >= 0) {
      out[k] = Math.min(maxRev, Math.floor(n));
    }
  }
  return out;
}

function todayStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function createSlidingRateLimiter(opts) {
  if (opts === false) return () => ({ allowed: true, retryAfterSec: 0 });
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const windowMs = Number.isFinite(cfg.windowMs) && cfg.windowMs > 0 ? cfg.windowMs : DEFAULT_RESTORE_WINDOW_MS;
  const maxHits = Number.isFinite(cfg.max) && cfg.max > 0 ? Math.floor(cfg.max) : DEFAULT_RESTORE_MAX_HITS;
  const hits = [];

  return function checkLimit() {
    const now = Date.now();
    const cutoff = now - windowMs;
    while (hits.length && hits[0] <= cutoff) hits.shift();
    if (hits.length >= maxHits) {
      const retryAfterSec = Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    hits.push(now);
    return { allowed: true, retryAfterSec: 0 };
  };
}

function createStateRoutes({ appDir, translator, restoreRateLimit, backupLimits, writeJsonOverride }) {
  const STATE_FILE = path.join(appDir, 'state.json');
  const VOCAB_FILE = path.join(appDir, 'vocab', 'vocab.json');
  const ANNO_DIR = path.join(appDir, 'annotations');
  const CONFIG_FILE = path.join(appDir, 'config.json');
  const BACKUPS_DIR = path.join(appDir, 'backups');
  const writeAtomic = typeof writeJsonOverride === 'function' ? writeJsonOverride : writeJsonAtomic;
  const checkRestoreRate = createSlidingRateLimiter(restoreRateLimit);

  let writeChain = Promise.resolve();
  function enqueueWrite(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  async function readStateDoc() {
    const raw = await readJsonSafe(STATE_FILE);
    if (!raw) return { version: 1, revision: 0, updatedAt: 0, values: {}, keyRevisions: {} };
    const rev = Number(raw.revision);
    const ts = Number(raw.updatedAt);
    const revision = Number.isFinite(rev) && rev >= 0 ? Math.floor(rev) : 0;
    return {
      version: 1,
      revision,
      updatedAt: Number.isFinite(ts) && ts >= 0 ? Math.floor(ts) : 0,
      values: sanitizeStateMap(raw.values),
      keyRevisions: sanitizeKeyRevisions(raw.keyRevisions, revision),
    };
  }

  async function buildBackupSnapshot() {
    const stateDoc = await readStateDoc();
    const vocabDoc = await readJsonSafe(VOCAB_FILE);
    const rawCfg = await readJsonSafe(CONFIG_FILE);
    const config = stripConfigSecrets(rawCfg || {});

    const annotations = {};
    try {
      const entries = await fs.promises.readdir(ANNO_DIR, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
        if (UNSAFE_KEYS.has(ent.name)) continue;
        const parsed = await readJsonSafe(path.join(ANNO_DIR, ent.name));
        if (parsed) annotations[ent.name] = parsed;
      }
    } catch (_) { /* annotations dir may not exist yet */ }

    const snap = {
      schema: 'folioprism-backup-v1',
      exportedAt: Date.now(),
      portable: Boolean(process.env.FOLIOPRISM_PORTABLE_DIR || fs.existsSync(path.join(appDir, '..', 'portable.flag'))),
      state: {
        version: stateDoc.version,
        revision: stateDoc.revision,
        updatedAt: stateDoc.updatedAt,
        values: stateDoc.values,
      },
      config,
      vocab: vocabDoc && Array.isArray(vocabDoc.items)
        ? { version: 1, updatedAt: vocabDoc.updatedAt || 0, items: vocabDoc.items }
        : { version: 1, updatedAt: 0, items: [] },
      annotations,
    };
    snap.integrity = computeBackupIntegrity(snap);
    return snap;
  }

  async function createAutoBackupIfDue() {
    try {
      const target = path.join(BACKUPS_DIR, 'auto-' + todayStamp() + '.json');
      try {
        await fs.promises.access(target);
        return { created: false, file: target };
      } catch (_) { /* not yet created today */ }

      const snap = await buildBackupSnapshot();
      const hasData =
        Object.keys(snap.state.values).length > 0 ||
        snap.vocab.items.length > 0 ||
        Object.keys(snap.annotations).length > 0;
      if (!hasData) return { created: false, file: '' };

      await writeAtomic(target, snap);

      const files = (await fs.promises.readdir(BACKUPS_DIR))
        .filter((f) => /^auto-\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .sort();
      if (files.length > MAX_AUTO_BACKUPS) {
        for (const old of files.slice(0, files.length - MAX_AUTO_BACKUPS)) {
          try { await fs.promises.unlink(path.join(BACKUPS_DIR, old)); } catch (_) { /* ignore */ }
        }
      }
      return { created: true, file: target };
    } catch (_) {
      return { created: false, file: '' };
    }
  }

  async function handleStateRoutes(req, res, parsed, pathname) {
    /* --- GET / POST /api/state --- */
    if (pathname === '/api/state') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const doc = await readStateDoc();
        sendJson(res, 200, {
          version: doc.version,
          revision: doc.revision,
          updatedAt: doc.updatedAt,
          values: doc.values,
        });
        return true;
      }
      if (req.method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req, MAX_STATE_BYTES);
        } catch (e) {
          const status = (e && (e.status === 413 || e.code === 'too-large' || /过大/.test(String(e.message)))) ? 413 : 400;
          sendJson(res, status, { error: (e && e.message) || '请求体解析失败' });
          return true;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { error: '参数无效：需要 JSON 对象' });
          return true;
        }
        const incoming = body.values && typeof body.values === 'object' && !Array.isArray(body.values)
          ? body.values
          : null;
        const removeKeys = Array.isArray(body.remove) ? body.remove : [];
        const replace = Boolean(body.replace);

        if (!incoming && !removeKeys.length && !replace) {
          sendJson(res, 400, { error: '参数无效：需要 values 或 remove' });
          return true;
        }

        let hasBaseRev = false;
        let baseRevision = 0;
        if (body.baseRevision !== undefined && body.baseRevision !== null) {
          const n = Number(body.baseRevision);
          if (!Number.isInteger(n) || n < 0) {
            sendJson(res, 400, { error: '参数无效：baseRevision 必须为非负整数' });
            return true;
          }
          hasBaseRev = true;
          baseRevision = n;
        }

        const result = await enqueueWrite(async () => {
          const cur = await readStateDoc();
          const touchedKeys = new Set();
          if (incoming) {
            for (const k of Object.keys(incoming)) {
              if (!UNSAFE_KEYS.has(k) && ALLOWED_STATE_KEYS.has(k)) {
                const v = incoming[k];
                if (v === null || typeof v === 'string') touchedKeys.add(k);
              }
            }
          }
          for (const rk of removeKeys) {
            if (typeof rk === 'string' && ALLOWED_STATE_KEYS.has(rk)) touchedKeys.add(rk);
          }

          // 按键级乐观并发检测：仅当客户端携带 baseRevision 且同一键已被更新版本修改时返回 409；
          // 修改互不相交的键时直接安全合并。
          if (hasBaseRev && baseRevision < cur.revision) {
            const conflictKeys = [];
            if (replace) {
              for (const k of Object.keys(cur.keyRevisions)) {
                if (cur.keyRevisions[k] > baseRevision) conflictKeys.push(k);
              }
              if (!conflictKeys.length && cur.revision > baseRevision) {
                conflictKeys.push(...Object.keys(cur.values));
              }
            } else {
              for (const k of touchedKeys) {
                const keyRev = Object.prototype.hasOwnProperty.call(cur.keyRevisions, k)
                  ? cur.keyRevisions[k]
                  : 0;
                if (keyRev > baseRevision) conflictKeys.push(k);
              }
            }
            if (conflictKeys.length > 0) {
              const serverValues = {};
              for (const k of conflictKeys) {
                serverValues[k] = Object.prototype.hasOwnProperty.call(cur.values, k) ? cur.values[k] : null;
              }
              return {
                conflict: true,
                revision: cur.revision,
                updatedAt: cur.updatedAt,
                conflictKeys,
                serverValues,
              };
            }
          }

          const nextValues = replace ? {} : Object.assign({}, cur.values);
          const nextKeyRevisions = Object.assign({}, cur.keyRevisions);
          const nextRev = cur.revision + 1;

          if (replace) {
            for (const k of Object.keys(cur.values)) {
              nextKeyRevisions[k] = nextRev;
            }
          }
          if (incoming) {
            for (const k of Object.keys(incoming)) {
              if (UNSAFE_KEYS.has(k) || !ALLOWED_STATE_KEYS.has(k)) continue;
              const v = incoming[k];
              if (v === null) {
                delete nextValues[k];
                nextKeyRevisions[k] = nextRev;
              } else if (typeof v === 'string') {
                nextValues[k] = v;
                nextKeyRevisions[k] = nextRev;
              }
            }
          }
          for (const rk of removeKeys) {
            if (typeof rk === 'string' && ALLOWED_STATE_KEYS.has(rk)) {
              delete nextValues[rk];
              nextKeyRevisions[rk] = nextRev;
            }
          }

          const nextDoc = {
            version: 1,
            revision: nextRev,
            updatedAt: Date.now(),
            values: nextValues,
            keyRevisions: nextKeyRevisions,
          };
          await writeAtomic(STATE_FILE, nextDoc);
          return { conflict: false, doc: nextDoc };
        });

        if (result.conflict) {
          sendJson(res, 409, {
            error: '状态版本冲突：部分键已被其他窗口更新',
            code: 'state-conflict',
            revision: result.revision,
            updatedAt: result.updatedAt,
            conflictKeys: result.conflictKeys,
            serverValues: result.serverValues,
          });
          return true;
        }

        sendJson(res, 200, {
          ok: true,
          revision: result.doc.revision,
          updatedAt: result.doc.updatedAt,
          count: Object.keys(result.doc.values).length,
        });
        return true;
      }
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }

    /* --- GET /api/state/backup --- */
    if (pathname === '/api/state/backup') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const snap = await buildBackupSnapshot();
      sendJson(res, 200, snap);
      return true;
    }

    /* --- POST /api/state/backup/preview（只读校验与恢复前预览，绝不写盘） --- */
    if (pathname === '/api/state/backup/preview') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, MAX_BACKUP_BYTES);
      } catch (e) {
        const status = (e && (e.status === 413 || e.code === 'too-large' || /过大/.test(String(e.message)))) ? 413 : 400;
        sendJson(res, status, { valid: false, error: (e && e.message) || '备份文件解析失败' });
        return true;
      }
      const preview = buildBackupPreview(body, ALLOWED_STATE_KEYS, backupLimits);
      sendJson(res, preview.valid ? 200 : 400, preview);
      return true;
    }

    /* --- POST /api/state/backup/restore --- */
    if (pathname === '/api/state/backup/restore') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const rate = checkRestoreRate();
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        sendJson(res, 429, { error: '备份恢复请求过于频繁，请稍后重试', retryAfterSec: rate.retryAfterSec });
        return true;
      }

      let body;
      try {
        body = await readJsonBody(req, MAX_BACKUP_BYTES);
      } catch (e) {
        const status = (e && (e.status === 413 || e.code === 'too-large' || /过大/.test(String(e.message)))) ? 413 : 400;
        sendJson(res, status, { error: (e && e.message) || '备份文件解析失败' });
        return true;
      }

      const check = validateBackupPayload(body, backupLimits);
      if (!check.ok) {
        sendJson(res, check.status || 400, { error: check.error });
        return true;
      }

      try {
        const summary = await enqueueWrite(async () => {
          const rollbackSnap = await createRollbackSnapshot({
            appDir,
            stateFile: STATE_FILE,
            vocabFile: VOCAB_FILE,
            annoDir: ANNO_DIR,
            configFile: CONFIG_FILE,
          });

          try {
            let stateKeys = 0;
            let vocabItems = 0;
            let annotationFiles = 0;
            let configRestored = false;

            // 1) 恢复 state.json
            if (body.state && body.state.values && typeof body.state.values === 'object') {
              const cur = await readStateDoc();
              const clean = sanitizeStateMap(body.state.values);
              stateKeys = Object.keys(clean).length;
              const nextRev = cur.revision + 1;
              const nextKeyRevs = {};
              for (const k of Object.keys(clean)) nextKeyRevs[k] = nextRev;
              await writeAtomic(STATE_FILE, {
                version: 1,
                revision: nextRev,
                updatedAt: Date.now(),
                values: clean,
                keyRevisions: nextKeyRevs,
              });
            }

            // 2) 恢复 vocab.json
            if (body.vocab && Array.isArray(body.vocab.items)) {
              vocabItems = body.vocab.items.length;
              await writeAtomic(VOCAB_FILE, {
                version: 1,
                updatedAt: Date.now(),
                items: body.vocab.items,
              });
            }

            // 3) 恢复 annotations/*.json（仅允许安全文件名）
            if (body.annotations && typeof body.annotations === 'object' && !Array.isArray(body.annotations)) {
              for (const fname of Object.keys(body.annotations)) {
                if (!/^(?:index|[0-9a-f]{40})\.json$/i.test(fname)) continue;
                const doc = body.annotations[fname];
                if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
                await writeAtomic(path.join(ANNO_DIR, fname), doc);
                annotationFiles++;
              }
            }

            // 4) 恢复非敏感配置与术语表（绝不覆盖本机加密凭据）
            if (body.config && typeof body.config === 'object' && translator && typeof translator.updateConfig === 'function') {
              const safeCfg = stripConfigSecrets(body.config);
              translator.updateConfig(safeCfg);
              configRestored = true;
            }

            return {
              stateKeys,
              vocabItems,
              annotationFiles,
              configRestored,
              integrityVerified: Boolean(check.integrity && check.integrity.verified),
              legacyFormat: Boolean(check.integrity && check.integrity.legacy),
            };
          } catch (writeErr) {
            await restoreRollbackSnapshot(rollbackSnap);
            throw writeErr;
          } finally {
            await cleanupRollbackSnapshot(rollbackSnap);
          }
        });

        sendJson(res, 200, Object.assign({ ok: true }, summary));
      } catch (_) {
        sendJson(res, 500, { error: '恢复失败，已回滚至恢复前数据' });
      }
      return true;
    }

    return false;
  }

  handleStateRoutes.createAutoBackupIfDue = createAutoBackupIfDue;
  return handleStateRoutes;
}

module.exports = {
  ALLOWED_STATE_KEYS,
  stripConfigSecrets,
  createStateRoutes,
};
