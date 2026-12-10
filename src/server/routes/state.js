'use strict';

/**
 * 统一本地状态持久化与脱敏资产备份路由（零第三方依赖）
 *   - GET  /api/state                读取持久化到 <appDir>/state.json 的前端状态
 *   - POST /api/state                增量合并/删除状态键（串行写队列 + 原子替换）
 *   - GET  /api/state/backup         导出可迁移个人资产快照（严格剥离 API Key 密文与可重建缓存）
 *   - POST /api/state/backup/restore 恢复可迁移资产快照（绝不覆盖本机已有的 safeStorage 加密凭据）
 *
 * 自动轮转备份：可在启动时调用 createAutoBackupIfDue()，在 <appDir>/backups/ 保留最近 5 份按日快照。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sendJson, readJsonBody } = require('../http_utils');

const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
const MAX_AUTO_BACKUPS = 5;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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

/** 严格剥离任何敏感凭据，只保留可安全迁移的配置与术语表 */
function stripConfigSecrets(rawCfg) {
  if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) return {};
  const clone = JSON.parse(JSON.stringify(rawCfg));
  if (clone.openai && typeof clone.openai === 'object') {
    delete clone.openai.apiKey;
    delete clone.openai.apiKeyEncrypted;
    delete clone.openai.apiKeyEncoding;
  }
  // 剥离本机可执行程序绝对路径，避免跨机迁移时指向无效路径
  if (clone.pdf && typeof clone.pdf === 'object') {
    delete clone.pdf.pdf2zhPath;
    delete clone.pdf.extraArgs;
  }
  if (clone.install && typeof clone.install === 'object') {
    delete clone.install.uvPath;
  }
  if (clone.tts && typeof clone.tts === 'object') {
    delete clone.tts.edgeTtsPath;
    delete clone.tts.localPythonPath;
    delete clone.tts.localModelDir;
  }
  return clone;
}

function todayStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function createStateRoutes({ appDir, translator }) {
  const STATE_FILE = path.join(appDir, 'state.json');
  const VOCAB_FILE = path.join(appDir, 'vocab', 'vocab.json');
  const ANNO_DIR = path.join(appDir, 'annotations');
  const CONFIG_FILE = path.join(appDir, 'config.json');
  const BACKUPS_DIR = path.join(appDir, 'backups');

  let writeChain = Promise.resolve();
  function enqueueWrite(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  async function readStateDoc() {
    const raw = await readJsonSafe(STATE_FILE);
    if (!raw) return { version: 1, revision: 0, updatedAt: 0, values: {} };
    const rev = Number(raw.revision);
    const ts = Number(raw.updatedAt);
    return {
      version: 1,
      revision: Number.isFinite(rev) && rev >= 0 ? Math.floor(rev) : 0,
      updatedAt: Number.isFinite(ts) && ts >= 0 ? Math.floor(ts) : 0,
      values: sanitizeStateMap(raw.values),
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

    return {
      schema: 'folioprism-backup-v1',
      exportedAt: Date.now(),
      portable: Boolean(process.env.FOLIOPRISM_PORTABLE_DIR || fs.existsSync(path.join(appDir, '..', 'portable.flag'))),
      state: stateDoc,
      config,
      vocab: vocabDoc && Array.isArray(vocabDoc.items)
        ? { version: 1, updatedAt: vocabDoc.updatedAt || 0, items: vocabDoc.items }
        : { version: 1, updatedAt: 0, items: [] },
      annotations,
    };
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

      await writeJsonAtomic(target, snap);

      // 仅保留最近 MAX_AUTO_BACKUPS 份自动快照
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
        sendJson(res, 200, doc);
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

        const saved = await enqueueWrite(async () => {
          const cur = await readStateDoc();
          const nextValues = replace ? {} : Object.assign({}, cur.values);
          if (incoming) {
            for (const k of Object.keys(incoming)) {
              if (UNSAFE_KEYS.has(k) || !ALLOWED_STATE_KEYS.has(k)) continue;
              const v = incoming[k];
              if (v === null) {
                delete nextValues[k];
              } else if (typeof v === 'string') {
                nextValues[k] = v;
              }
            }
          }
          for (const rk of removeKeys) {
            if (typeof rk === 'string' && ALLOWED_STATE_KEYS.has(rk)) {
              delete nextValues[rk];
            }
          }
          const nextDoc = {
            version: 1,
            revision: cur.revision + 1,
            updatedAt: Date.now(),
            values: nextValues,
          };
          await writeJsonAtomic(STATE_FILE, nextDoc);
          return nextDoc;
        });

        sendJson(res, 200, { ok: true, revision: saved.revision, updatedAt: saved.updatedAt, count: Object.keys(saved.values).length });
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

    /* --- POST /api/state/backup/restore --- */
    if (pathname === '/api/state/backup/restore') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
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
      if (!body || typeof body !== 'object' || body.schema !== 'folioprism-backup-v1') {
        sendJson(res, 400, { error: '无效的备份格式（需要 folioprism-backup-v1）' });
        return true;
      }

      const summary = await enqueueWrite(async () => {
        let stateKeys = 0;
        let vocabItems = 0;
        let annotationFiles = 0;
        let configRestored = false;

        // 1) 恢复 state.json
        if (body.state && body.state.values && typeof body.state.values === 'object') {
          const cur = await readStateDoc();
          const clean = sanitizeStateMap(body.state.values);
          stateKeys = Object.keys(clean).length;
          await writeJsonAtomic(STATE_FILE, {
            version: 1,
            revision: cur.revision + 1,
            updatedAt: Date.now(),
            values: clean,
          });
        }

        // 2) 恢复 vocab.json
        if (body.vocab && Array.isArray(body.vocab.items)) {
          vocabItems = body.vocab.items.length;
          await writeJsonAtomic(VOCAB_FILE, {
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
            await writeJsonAtomic(path.join(ANNO_DIR, fname), doc);
            annotationFiles++;
          }
        }

        // 4) 恢复非敏感配置与术语表（绝不覆盖本机加密凭据）
        if (body.config && typeof body.config === 'object' && translator && typeof translator.updateConfig === 'function') {
          const safeCfg = stripConfigSecrets(body.config);
          translator.updateConfig(safeCfg);
          configRestored = true;
        }

        return { stateKeys, vocabItems, annotationFiles, configRestored };
      });

      sendJson(res, 200, Object.assign({ ok: true }, summary));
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
