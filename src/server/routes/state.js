'use strict';

/**
 * 统一本地状态持久化与脱敏资产备份路由（基于内置 SQLite WAL，零第三方依赖）
 *   GET/POST /api/state | GET /api/state/backup | POST /api/state/backup/preview | POST /api/state/backup/restore
 */

const fs = require('node:fs');
const path = require('node:path');
const { UNSAFE_KEYS, sendJson, readJsonOr400, readJsonSafe, writeJsonAtomic, createWriteQueue } = require('../http_utils');
const {
  MAX_BACKUP_BYTES, stripConfigSecrets, computeBackupIntegrity, validateBackupPayload,
  buildBackupPreview, createRollbackSnapshot, restoreRollbackSnapshot, cleanupRollbackSnapshot,
} = require('../backup');
const { openAppDb, attachServerClose } = require('../db');

const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_AUTO_BACKUPS = 5;

/** 与 src/renderer/core/state.js 中 LS 严格对齐的 21 个白名单状态键 */
const ALLOWED_STATE_KEYS = new Set([
  'media-reader/theme', 'media-reader/font', 'media-reader/pdfZoom', 'media-reader/wide',
  'media-reader/tocOff', 'media-reader/lastRoot', 'media-reader/lastFile', 'media-reader/scroll',
  'media-reader/bilingualMode', 'media-reader/continueFiles', 'media-reader/videoProgress',
  'media-reader/rightPanelWidth', 'media-reader/annotations', 'media-reader/tabs',
  'media-reader/onboarded', 'media-reader/vocab', 'media-reader/favorites',
  'media-reader/workspaces', 'media-reader/activeWorkspace', 'media-reader/sidebarTab',
  'media-reader/outlineListTab',
]);

function sanitizeStateMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of Object.keys(raw)) {
    if (!UNSAFE_KEYS.has(k) && ALLOWED_STATE_KEYS.has(k) && typeof raw[k] === 'string') out[k] = raw[k];
  }
  return out;
}

const todayStamp = () => {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function createSlidingRateLimiter(opts) {
  if (opts === false) return () => ({ allowed: true, retryAfterSec: 0 });
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const windowMs = Number.isFinite(cfg.windowMs) && cfg.windowMs > 0 ? cfg.windowMs : 60000;
  const maxHits = Number.isFinite(cfg.max) && cfg.max > 0 ? Math.floor(cfg.max) : 10;
  const hits = [];
  return () => {
    const now = Date.now(), cutoff = now - windowMs;
    while (hits.length && hits[0] <= cutoff) hits.shift();
    if (hits.length >= maxHits) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000)) };
    hits.push(now);
    return { allowed: true, retryAfterSec: 0 };
  };
}

function createStateRoutes({ appDir, translator, restoreRateLimit, backupLimits, writeJsonOverride }) {
  const appDb = openAppDb(appDir);
  const STATE_FILE = path.join(appDir, 'state.json');
  const VOCAB_FILE = path.join(appDir, 'vocab', 'vocab.json');
  const ANNO_DIR = path.join(appDir, 'annotations');
  const CONFIG_FILE = path.join(appDir, 'config.json');
  const BACKUPS_DIR = path.join(appDir, 'backups');
  const hasOverride = typeof writeJsonOverride === 'function';
  const writeAtomic = hasOverride ? writeJsonOverride : writeJsonAtomic;
  const checkRestoreRate = createSlidingRateLimiter(restoreRateLimit);
  const enqueueWrite = createWriteQueue();

  function readTombstones(maxRev) {
    const out = {};
    try {
      const raw = JSON.parse(appDb.getMeta('state_tombstones') || '{}');
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          const n = Number(v);
          if (!UNSAFE_KEYS.has(k) && ALLOWED_STATE_KEYS.has(k) && Number.isFinite(n) && n >= 0) out[k] = Math.min(maxRev, Math.floor(n));
        }
      }
    } catch (_) {}
    return out;
  }

  function readStateDoc() {
    const revision = Math.max(0, appDb.getMetaInt('state_rev', 0));
    const updatedAt = Math.max(0, appDb.getMetaInt('state_updated_at', 0));
    const values = {};
    const tombstones = readTombstones(revision);
    const keyRevisions = Object.assign({}, tombstones);
    for (const r of appDb.stmts.allKv.all()) {
      if (UNSAFE_KEYS.has(r.k) || !ALLOWED_STATE_KEYS.has(r.k)) continue;
      values[r.k] = r.v;
      keyRevisions[r.k] = Math.min(revision, Math.max(0, Math.floor(Number(r.rev) || 0)));
    }
    return { version: 1, revision, updatedAt, values, keyRevisions, tombstones };
  }

  async function buildBackupSnapshot() {
    const stateDoc = readStateDoc();
    const config = stripConfigSecrets((await readJsonSafe(CONFIG_FILE)) || {});
    const vocabItems = [];
    let vocabUpd = appDb.getMetaInt('vocab_updated_at', 0);
    for (const r of appDb.stmts.allVocab.all()) {
      try { const it = JSON.parse(r.data_json); if (it && typeof it === 'object') vocabItems.push(it); } catch (_) {}
      if (r.updated_at > vocabUpd) vocabUpd = r.updated_at;
    }
    const annotations = {};
    for (const r of appDb.stmts.allAnno.all()) {
      let items = [];
      try { const a = JSON.parse(r.items_json || '[]'); if (Array.isArray(a)) items = a; } catch (_) {}
      annotations[r.path_hash + '.json'] = { version: 1, filePath: r.file_path || '', pathHash: r.path_hash, sampleHash: r.sample_hash || '', updatedAt: r.updated_at || 0, items };
    }
    const snap = {
      schema: 'folioprism-backup-v1',
      exportedAt: Date.now(),
      portable: Boolean(process.env.FOLIOPRISM_PORTABLE_DIR || fs.existsSync(path.join(appDir, '..', 'portable.flag'))),
      state: { version: 1, revision: stateDoc.revision, updatedAt: stateDoc.updatedAt, values: stateDoc.values },
      config,
      vocab: { version: 1, updatedAt: vocabUpd, items: vocabItems },
      annotations,
    };
    snap.integrity = computeBackupIntegrity(snap);
    return snap;
  }

  async function createAutoBackupIfDue() {
    try {
      const target = path.join(BACKUPS_DIR, 'auto-' + todayStamp() + '.json');
      if (await fs.promises.access(target).then(() => true, () => false)) return { created: false, file: target };
      const snap = await buildBackupSnapshot();
      if (!Object.keys(snap.state.values).length && !snap.vocab.items.length && !Object.keys(snap.annotations).length) {
        return { created: false, file: '' };
      }
      await writeAtomic(target, snap);
      const files = (await fs.promises.readdir(BACKUPS_DIR)).filter((f) => /^auto-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      for (const old of files.slice(0, Math.max(0, files.length - MAX_AUTO_BACKUPS))) {
        await fs.promises.unlink(path.join(BACKUPS_DIR, old)).catch(() => {});
      }
      return { created: true, file: target };
    } catch (_) {
      return { created: false, file: '' };
    }
  }

  async function handleStatePost(req, res) {
    const body = await readJsonOr400(req, res, MAX_STATE_BYTES, { requireObject: true });
    if (!body) return;
    const incoming = body.values && typeof body.values === 'object' && !Array.isArray(body.values) ? body.values : null;
    const removeKeys = Array.isArray(body.remove) ? body.remove : [];
    const replace = Boolean(body.replace);
    if (!incoming && !removeKeys.length && !replace) return sendJson(res, 400, { error: '参数无效：需要 values 或 remove' });

    let hasBaseRev = false, baseRevision = 0;
    if (body.baseRevision !== undefined && body.baseRevision !== null) {
      const n = Number(body.baseRevision);
      if (!Number.isInteger(n) || n < 0) return sendJson(res, 400, { error: '参数无效：baseRevision 必须为非负整数' });
      hasBaseRev = true;
      baseRevision = n;
    }

    const result = await enqueueWrite(async () => {
      const cur = readStateDoc();
      const touched = new Set();
      if (incoming) for (const k of Object.keys(incoming)) if (!UNSAFE_KEYS.has(k) && ALLOWED_STATE_KEYS.has(k) && (incoming[k] === null || typeof incoming[k] === 'string')) touched.add(k);
      for (const rk of removeKeys) if (typeof rk === 'string' && ALLOWED_STATE_KEYS.has(rk)) touched.add(rk);

      if (hasBaseRev && baseRevision < cur.revision) {
        const conflictKeys = replace
          ? Object.keys(cur.keyRevisions).filter((k) => cur.keyRevisions[k] > baseRevision)
          : Array.from(touched).filter((k) => (cur.keyRevisions[k] || 0) > baseRevision);
        if (replace && !conflictKeys.length) conflictKeys.push(...Object.keys(cur.values));
        if (conflictKeys.length) {
          const serverValues = {};
          for (const k of conflictKeys) serverValues[k] = Object.prototype.hasOwnProperty.call(cur.values, k) ? cur.values[k] : null;
          return { conflict: true, revision: cur.revision, updatedAt: cur.updatedAt, conflictKeys, serverValues, values: cur.values };
        }
      }

      const nextRev = cur.revision + 1, now = Date.now();
      const nextValues = replace ? {} : Object.assign({}, cur.values);
      const nextKeyRevs = Object.assign({}, cur.keyRevisions);
      const nextTombs = Object.assign({}, cur.tombstones);
      if (replace) for (const k of Object.keys(cur.values)) { nextKeyRevs[k] = nextRev; nextTombs[k] = nextRev; }
      if (incoming) {
        for (const k of Object.keys(incoming)) {
          if (UNSAFE_KEYS.has(k) || !ALLOWED_STATE_KEYS.has(k)) continue;
          const v = incoming[k];
          if (v === null) { delete nextValues[k]; nextKeyRevs[k] = nextRev; nextTombs[k] = nextRev; }
          else if (typeof v === 'string') { nextValues[k] = v; nextKeyRevs[k] = nextRev; delete nextTombs[k]; }
        }
      }
      for (const rk of removeKeys) {
        if (typeof rk === 'string' && ALLOWED_STATE_KEYS.has(rk)) { delete nextValues[rk]; nextKeyRevs[rk] = nextRev; nextTombs[rk] = nextRev; }
      }

      appDb.tx(() => {
        if (replace) appDb.stmts.clearKv.run();
        for (const [k, v] of Object.entries(nextValues)) {
          if (replace || nextKeyRevs[k] === nextRev) appDb.stmts.putKv.run(k, v, nextRev, now);
        }
        for (const k of Object.keys(nextTombs)) if (nextTombs[k] === nextRev) appDb.stmts.delKv.run(k);
        appDb.setMeta('state_rev', nextRev);
        appDb.setMeta('state_updated_at', now);
        appDb.setMeta('state_tombstones', JSON.stringify(nextTombs));
      });
      await writeAtomic(STATE_FILE, { version: 1, revision: nextRev, updatedAt: now, values: nextValues, keyRevisions: nextKeyRevs });
      return { conflict: false, revision: nextRev, updatedAt: now, count: Object.keys(nextValues).length };
    });

    if (result.conflict) {
      return sendJson(res, 409, {
        error: '状态版本冲突：部分键已被其他窗口更新',
        code: 'state-conflict',
        revision: result.revision,
        updatedAt: result.updatedAt,
        conflictKeys: result.conflictKeys,
        serverValues: result.serverValues,
        values: result.values,
      });
    }
    sendJson(res, 200, { ok: true, revision: result.revision, updatedAt: result.updatedAt, count: result.count });
  }

  async function handleRestore(req, res) {
    const rate = checkRestoreRate();
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      return sendJson(res, 429, { error: '备份恢复请求过于频繁，请稍后重试', retryAfterSec: rate.retryAfterSec });
    }
    const body = await readJsonOr400(req, res, MAX_BACKUP_BYTES);
    if (!body) return;
    const check = validateBackupPayload(body, backupLimits);
    if (!check.ok) return sendJson(res, check.status || 400, { error: check.error });

    try {
      const summary = await enqueueWrite(async () => {
        const now = Date.now();
        const hasState = Boolean(body.state && body.state.values && typeof body.state.values === 'object' && !Array.isArray(body.state.values));
        const cleanState = hasState ? sanitizeStateMap(body.state.values) : null;
        const nextRev = hasState ? readStateDoc().revision + 1 : 0;
        const hasVocab = Boolean(body.vocab && Array.isArray(body.vocab.items));
        const hasAnno = Boolean(body.annotations && typeof body.annotations === 'object' && !Array.isArray(body.annotations));
        const annoEntries = [];
        if (hasAnno) {
          for (const fname of Object.keys(body.annotations)) {
            if (!/^(?:index|[0-9a-f]{40})\.json$/i.test(fname)) continue;
            const doc = body.annotations[fname];
            if (doc && typeof doc === 'object' && !Array.isArray(doc)) annoEntries.push([fname, doc]);
          }
        }
        const safeCfg = body.config && typeof body.config === 'object' && !Array.isArray(body.config) && translator && typeof translator.updateConfig === 'function'
          ? stripConfigSecrets(body.config)
          : null;

        const rollbackSnap = hasOverride
          ? await createRollbackSnapshot({ appDir, stateFile: STATE_FILE, vocabFile: VOCAB_FILE, annoDir: ANNO_DIR, configFile: CONFIG_FILE })
          : null;
        const prevCfg = !hasOverride ? await fs.promises.readFile(CONFIG_FILE).catch(() => null) : null;

        try {
          if (hasOverride) {
            if (hasState) {
              const keyRevs = {};
              for (const k of Object.keys(cleanState)) keyRevs[k] = nextRev;
              await writeJsonOverride(STATE_FILE, { version: 1, revision: nextRev, updatedAt: now, values: cleanState, keyRevisions: keyRevs });
            }
            if (hasVocab) await writeJsonOverride(VOCAB_FILE, { version: 1, updatedAt: now, items: body.vocab.items });
            for (const [fname, doc] of annoEntries) await writeJsonOverride(path.join(ANNO_DIR, fname), doc);
          }

          appDb.tx(() => {
            if (hasState) {
              appDb.stmts.clearKv.run();
              for (const [k, v] of Object.entries(cleanState)) appDb.stmts.putKv.run(k, v, nextRev, now);
              appDb.setMeta('state_rev', nextRev);
              appDb.setMeta('state_updated_at', now);
              appDb.setMeta('state_tombstones', '{}');
            }
            if (hasVocab) {
              appDb.stmts.clearVocab.run();
              for (const it of body.vocab.items) {
                if (!it || typeof it.word !== 'string' || !it.word.trim()) continue;
                const wk = it.word.replace(/\s+/g, ' ').trim().toLowerCase();
                appDb.stmts.putVocab.run(wk, it.word, JSON.stringify(it), Number(it.updatedAt) || now);
              }
              appDb.setMeta('vocab_updated_at', now);
            }
            if (hasAnno) {
              appDb.stmts.clearAnno.run();
              for (const [fname, doc] of annoEntries) {
                if (!/^[0-9a-f]{40}\.json$/i.test(fname)) continue;
                const items = Array.isArray(doc.items) ? doc.items : [];
                appDb.stmts.putAnno.run(fname.slice(0, 40).toLowerCase(), doc.filePath || '', doc.sampleHash || '', Number(doc.updatedAt) || now, JSON.stringify(items), items.length);
              }
            }
            if (safeCfg) translator.updateConfig(safeCfg);
          });

          appDb.notifySearch({ type: 'reload' });
          return {
            stateKeys: cleanState ? Object.keys(cleanState).length : 0,
            vocabItems: hasVocab ? body.vocab.items.length : 0,
            annotationFiles: annoEntries.length,
            configRestored: Boolean(safeCfg),
            integrityVerified: Boolean(check.integrity && check.integrity.verified),
            legacyFormat: Boolean(check.integrity && check.integrity.legacy),
          };
        } catch (err) {
          if (rollbackSnap) await restoreRollbackSnapshot(rollbackSnap);
          else if (prevCfg !== null) await fs.promises.writeFile(CONFIG_FILE, prevCfg).catch(() => {});
          else await fs.promises.rm(CONFIG_FILE, { force: true }).catch(() => {});
          throw err;
        } finally {
          if (rollbackSnap) await cleanupRollbackSnapshot(rollbackSnap);
        }
      });
      sendJson(res, 200, Object.assign({ ok: true }, summary));
    } catch (_) {
      sendJson(res, 500, { error: '恢复失败，已回滚至恢复前数据' });
    }
  }

  async function handleStateRoutes(req, res, parsed, pathname) {
    if (pathname !== '/api/state' && !pathname.startsWith('/api/state/backup')) return false;
    attachServerClose(req, appDir);

    if (pathname === '/api/state') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const d = readStateDoc();
        sendJson(res, 200, { version: d.version, revision: d.revision, updatedAt: d.updatedAt, values: d.values });
      } else if (req.method === 'POST') await handleStatePost(req, res);
      else sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    if (pathname === '/api/state/backup') {
      if (req.method !== 'GET' && req.method !== 'HEAD') sendJson(res, 405, { error: 'method not allowed' });
      else sendJson(res, 200, await buildBackupSnapshot());
      return true;
    }
    if (pathname === '/api/state/backup/preview') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
      const body = await readJsonOr400(req, res, MAX_BACKUP_BYTES, { extraError: { valid: false } });
      if (!body) return true;
      const preview = buildBackupPreview(body, ALLOWED_STATE_KEYS, backupLimits);
      sendJson(res, preview.valid ? 200 : 400, preview);
      return true;
    }
    if (pathname === '/api/state/backup/restore') {
      if (req.method !== 'POST') sendJson(res, 405, { error: 'method not allowed' });
      else await handleRestore(req, res);
      return true;
    }
    return false;
  }

  handleStateRoutes.createAutoBackupIfDue = createAutoBackupIfDue;
  return handleStateRoutes;
}

module.exports = { ALLOWED_STATE_KEYS, stripConfigSecrets, createStateRoutes };
