'use strict';

/**
 * 备份完整性校验、结构安全边界、恢复预览与事务回滚模块（零第三方依赖）
 *
 * 注意：同文件内的 SHA-256 摘要仅用于检测传输或落盘过程中的意外损坏，
 * 不能单独证明备份文件未被恶意篡改。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const BACKUP_LIMITS = Object.freeze({
  maxDepth: 16,
  maxKeysPerObject: 2000,
  maxArrayLength: 10000,
  maxStringLength: 262144,
  maxTotalNodes: 120000,
});

const PRESERVED_LOCAL_SETTINGS = Object.freeze([
  'openai.apiKey',
  'openai.apiKeyEncrypted',
  'openai.apiKeyEncoding',
  'pdf.pdf2zhPath',
  'pdf.extraArgs',
  'install.uvPath',
  'tts.edgeTtsPath',
  'tts.localPythonPath',
  'tts.localModelDir',
]);

/** 严格剥离任何敏感凭据与本机绝对路径，只保留可安全迁移的配置与术语表 */
function stripConfigSecrets(rawCfg) {
  if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) return {};
  const clone = JSON.parse(JSON.stringify(rawCfg));
  if (clone.openai && typeof clone.openai === 'object') {
    delete clone.openai.apiKey;
    delete clone.openai.apiKeyEncrypted;
    delete clone.openai.apiKeyEncoding;
  }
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

/** 稳定 JSON 序列化（按对象键字典序排序），确保 SHA-256 摘要跨平台可复现 */
function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalStringify(item))).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + canonicalStringify(value[k]));
  }
  return '{' + parts.join(',') + '}';
}

function payloadWithoutIntegrity(snapshot) {
  const out = {};
  for (const k of Object.keys(snapshot)) {
    if (k === 'integrity') continue;
    out[k] = snapshot[k];
  }
  return out;
}

/** 为备份快照生成 SHA-256 完整性摘要（不含 integrity 字段本身） */
function computeBackupIntegrity(snapshot) {
  const canonical = canonicalStringify(payloadWithoutIntegrity(snapshot));
  const digest = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { algorithm: 'sha256', digest };
}

/**
 * 校验备份完整性摘要：
 * - 新版备份带 integrity：严格校验 algorithm 与 SHA-256 摘要；
 * - 旧版 v1 备份无 integrity：按旧格式兼容放行，并标记 legacy: true。
 */
function verifyBackupIntegrity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hasIntegrity: false, verified: false, legacy: false, error: '无效的备份对象' };
  }
  if (raw.integrity === undefined || raw.integrity === null) {
    return { hasIntegrity: false, verified: false, legacy: true, error: '' };
  }
  if (typeof raw.integrity !== 'object' || Array.isArray(raw.integrity)) {
    return { hasIntegrity: true, verified: false, legacy: false, error: '备份完整性字段格式无效' };
  }
  const alg = String(raw.integrity.algorithm || '').toLowerCase();
  const digest = typeof raw.integrity.digest === 'string' ? raw.integrity.digest.trim().toLowerCase() : '';
  if (alg !== 'sha256' || !/^[0-9a-f]{64}$/.test(digest)) {
    return { hasIntegrity: true, verified: false, legacy: false, error: '不支持的完整性算法或摘要格式无效' };
  }
  const expected = computeBackupIntegrity(raw).digest;
  const a = Buffer.from(digest, 'hex');
  const b = Buffer.from(expected, 'hex');
  const match = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!match) {
    return { hasIntegrity: true, verified: false, legacy: false, error: '备份完整性校验失败：文件内容可能已损坏或被修改' };
  }
  return { hasIntegrity: true, verified: true, legacy: false, error: '' };
}

/**
 * 服务端结构安全校验：限制对象深度、键数、数组长度、单字符串长度与总节点数，
 * 防止恶意构造的超深或超大 JSON 触发 DoS 或原型污染。
 */
function validateBackupLimits(root, customLimits) {
  const lim = Object.assign({}, BACKUP_LIMITS, customLimits || {});
  let totalNodes = 0;

  function walk(node, depth) {
    totalNodes++;
    if (totalNodes > lim.maxTotalNodes) {
      return '备份结构节点数超过安全上限';
    }
    if (depth > lim.maxDepth) {
      return '备份 JSON 嵌套深度超过安全上限（最大 ' + lim.maxDepth + ' 层）';
    }
    if (typeof node === 'string') {
      if (node.length > lim.maxStringLength) {
        return '备份中包含超长字符串字段（上限 ' + lim.maxStringLength + ' 字符）';
      }
      return '';
    }
    if (!node || typeof node !== 'object') return '';

    if (Array.isArray(node)) {
      if (node.length > lim.maxArrayLength) {
        return '备份中数组长度超过安全上限（上限 ' + lim.maxArrayLength + ' 项）';
      }
      for (let i = 0; i < node.length; i++) {
        const err = walk(node[i], depth + 1);
        if (err) return err;
      }
      return '';
    }

    const keys = Object.keys(node);
    if (keys.length > lim.maxKeysPerObject) {
      return '备份中对象字段数超过安全上限（上限 ' + lim.maxKeysPerObject + ' 个）';
    }
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (UNSAFE_KEYS.has(k)) {
        return '备份包含不安全的对象键名';
      }
      const err = walk(node[k], depth + 1);
      if (err) return err;
    }
    return '';
  }

  const err = walk(root, 0);
  return err ? { ok: false, error: err } : { ok: true, error: '' };
}

/** 综合校验备份格式、结构边界与完整性摘要 */
function validateBackupPayload(body, customLimits) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: '无效的备份格式：需要 JSON 对象' };
  }
  const limitRes = validateBackupLimits(body, customLimits);
  if (!limitRes.ok) {
    return { ok: false, status: 400, error: limitRes.error };
  }
  if (body.schema !== 'folioprism-backup-v1') {
    return { ok: false, status: 400, error: '无效的备份格式（需要 folioprism-backup-v1）' };
  }
  const integrity = verifyBackupIntegrity(body);
  if (integrity.hasIntegrity && !integrity.verified) {
    return { ok: false, status: 400, error: integrity.error, integrity };
  }
  return { ok: true, status: 200, error: '', integrity };
}

/** 只读解析备份并生成恢复前预览（不触碰任何本地数据文件） */
function buildBackupPreview(body, allowedStateKeys, customLimits) {
  const check = validateBackupPayload(body, customLimits);
  if (!check.ok) {
    return {
      valid: false,
      compatible: false,
      schema: (body && typeof body === 'object' && typeof body.schema === 'string') ? body.schema : '',
      error: check.error,
      hasIntegrity: Boolean(check.integrity && check.integrity.hasIntegrity),
      integrityVerified: false,
      legacyFormat: false,
      counts: { stateKeys: 0, vocabItems: 0, annotationFiles: 0, annotationItems: 0 },
      preservedLocalSettings: PRESERVED_LOCAL_SETTINGS.slice(),
      overwriteCategories: [],
      warnings: [check.error],
    };
  }

  const warnings = [];
  if (check.integrity.legacy) {
    warnings.push('该备份为旧版 v1 格式，不包含 SHA-256 完整性摘要，已按结构兼容模式校验。');
  }

  let stateKeys = 0;
  let ignoredStateKeys = 0;
  const overwriteCategories = [];

  if (body.state && body.state.values && typeof body.state.values === 'object' && !Array.isArray(body.state.values)) {
    overwriteCategories.push('state');
    for (const k of Object.keys(body.state.values)) {
      if (UNSAFE_KEYS.has(k) || !allowedStateKeys.has(k) || typeof body.state.values[k] !== 'string') {
        ignoredStateKeys++;
      } else {
        stateKeys++;
      }
    }
    if (ignoredStateKeys > 0) {
      warnings.push('将忽略 ' + ignoredStateKeys + ' 个非白名单或格式无效的状态键。');
    }
  }

  let vocabItems = 0;
  if (body.vocab && Array.isArray(body.vocab.items)) {
    overwriteCategories.push('vocab');
    vocabItems = body.vocab.items.length;
  }

  let annotationFiles = 0;
  let annotationItems = 0;
  let ignoredAnnoFiles = 0;
  if (body.annotations && typeof body.annotations === 'object' && !Array.isArray(body.annotations)) {
    overwriteCategories.push('annotations');
    for (const fname of Object.keys(body.annotations)) {
      if (!/^(?:index|[0-9a-f]{40})\.json$/i.test(fname)) {
        ignoredAnnoFiles++;
        continue;
      }
      const doc = body.annotations[fname];
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        ignoredAnnoFiles++;
        continue;
      }
      annotationFiles++;
      if (Array.isArray(doc.items)) annotationItems += doc.items.length;
    }
    if (ignoredAnnoFiles > 0) {
      warnings.push('将忽略 ' + ignoredAnnoFiles + ' 个非法批注文件名或结构无效的条目。');
    }
  }

  if (body.config && typeof body.config === 'object' && !Array.isArray(body.config)) {
    overwriteCategories.push('config');
  }

  return {
    valid: true,
    compatible: true,
    schema: body.schema,
    exportedAt: Number.isFinite(Number(body.exportedAt)) ? Math.floor(Number(body.exportedAt)) : 0,
    hasIntegrity: check.integrity.hasIntegrity,
    integrityVerified: check.integrity.verified,
    legacyFormat: check.integrity.legacy,
    counts: { stateKeys, vocabItems, annotationFiles, annotationItems },
    preservedLocalSettings: PRESERVED_LOCAL_SETTINGS.slice(),
    overwriteCategories,
    warnings,
  };
}

async function copyIfExists(src, dst) {
  try {
    await fs.promises.access(src);
  } catch (_) {
    return false;
  }
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  await fs.promises.copyFile(src, dst);
  return true;
}

/** 恢复前为当前本地数据建立临时回滚快照，确保中途失败可完整恢复 */
async function createRollbackSnapshot({ appDir, stateFile, vocabFile, annoDir, configFile }) {
  const snapDir = path.join(appDir, '.restore-rollback-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  await fs.promises.mkdir(snapDir, { recursive: true });

  const hadState = await copyIfExists(stateFile, path.join(snapDir, 'state.json'));
  const hadVocab = await copyIfExists(vocabFile, path.join(snapDir, 'vocab.json'));
  const hadConfig = await copyIfExists(configFile, path.join(snapDir, 'config.json'));

  const annoBackupDir = path.join(snapDir, 'annotations');
  const existingAnnoFiles = [];
  try {
    const entries = await fs.promises.readdir(annoDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      await copyIfExists(path.join(annoDir, ent.name), path.join(annoBackupDir, ent.name));
      existingAnnoFiles.push(ent.name);
    }
  } catch (_) { /* annotations dir may not exist yet */ }

  return {
    snapDir,
    stateFile,
    vocabFile,
    annoDir,
    configFile,
    hadState,
    hadVocab,
    hadConfig,
    existingAnnoFiles,
  };
}

/** 恢复中途失败时按快照回滚所有已写文件并清理新增残留 */
async function restoreRollbackSnapshot(snap) {
  if (!snap) return;
  const restoreSingle = async (had, src, dst) => {
    if (had) {
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      await fs.promises.copyFile(src, dst);
    } else {
      await fs.promises.rm(dst, { force: true }).catch(() => {});
    }
  };

  await restoreSingle(snap.hadState, path.join(snap.snapDir, 'state.json'), snap.stateFile);
  await restoreSingle(snap.hadVocab, path.join(snap.snapDir, 'vocab.json'), snap.vocabFile);
  await restoreSingle(snap.hadConfig, path.join(snap.snapDir, 'config.json'), snap.configFile);

  const prevSet = new Set(snap.existingAnnoFiles || []);
  try {
    const curEntries = await fs.promises.readdir(snap.annoDir, { withFileTypes: true });
    for (const ent of curEntries) {
      if (ent.isFile() && ent.name.endsWith('.json') && !prevSet.has(ent.name)) {
        await fs.promises.rm(path.join(snap.annoDir, ent.name), { force: true }).catch(() => {});
      }
    }
  } catch (_) { /* ignore */ }

  for (const fname of prevSet) {
    await copyIfExists(path.join(snap.snapDir, 'annotations', fname), path.join(snap.annoDir, fname));
  }
}

async function cleanupRollbackSnapshot(snap) {
  if (!snap || !snap.snapDir) return;
  try {
    await fs.promises.rm(snap.snapDir, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
}

module.exports = {
  MAX_BACKUP_BYTES,
  BACKUP_LIMITS,
  PRESERVED_LOCAL_SETTINGS,
  stripConfigSecrets,
  canonicalStringify,
  computeBackupIntegrity,
  verifyBackupIntegrity,
  validateBackupLimits,
  validateBackupPayload,
  buildBackupPreview,
  createRollbackSnapshot,
  restoreRollbackSnapshot,
  cleanupRollbackSnapshot,
};
