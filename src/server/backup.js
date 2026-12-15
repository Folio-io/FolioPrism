'use strict';

/**
 * 备份完整性校验、结构安全边界、恢复预览与事务回滚模块（零第三方依赖）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { UNSAFE_KEYS } = require('./http_utils');

const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
const BACKUP_LIMITS = Object.freeze({
  maxDepth: 16, maxKeysPerObject: 2000, maxArrayLength: 10000, maxStringLength: 262144, maxTotalNodes: 120000,
});
const PRESERVED_LOCAL_SETTINGS = Object.freeze([
  'openai.apiKey', 'openai.apiKeyEncrypted', 'openai.apiKeyEncoding',
  'pdf.pdf2zhPath', 'pdf.extraArgs', 'install.uvPath',
  'tts.edgeTtsPath', 'tts.localPythonPath', 'tts.localModelDir',
]);

function stripConfigSecrets(rawCfg) {
  if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) return {};
  const clone = JSON.parse(JSON.stringify(rawCfg));
  for (const keyPath of PRESERVED_LOCAL_SETTINGS) {
    const [sec, field] = keyPath.split('.');
    if (clone[sec] && typeof clone[sec] === 'object') delete clone[sec][field];
  }
  return clone;
}

function canonicalStringify(value, skipTopKey) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((x) => (x === undefined ? 'null' : canonicalStringify(x))).join(',') + ']';
  const parts = [];
  for (const k of Object.keys(value).sort()) {
    if (k === skipTopKey || value[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + canonicalStringify(value[k]));
  }
  return '{' + parts.join(',') + '}';
}

function computeBackupIntegrity(snapshot) {
  return {
    algorithm: 'sha256',
    digest: crypto.createHash('sha256').update(canonicalStringify(snapshot, 'integrity'), 'utf8').digest('hex'),
  };
}

function verifyBackupIntegrity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hasIntegrity: false, verified: false, legacy: false, error: '无效的备份对象' };
  }
  if (raw.integrity == null) return { hasIntegrity: false, verified: false, legacy: true, error: '' };
  if (typeof raw.integrity !== 'object' || Array.isArray(raw.integrity)) {
    return { hasIntegrity: true, verified: false, legacy: false, error: '备份完整性字段格式无效' };
  }
  const alg = String(raw.integrity.algorithm || '').toLowerCase();
  const digest = typeof raw.integrity.digest === 'string' ? raw.integrity.digest.trim().toLowerCase() : '';
  if (alg !== 'sha256' || !/^[0-9a-f]{64}$/.test(digest)) {
    return { hasIntegrity: true, verified: false, legacy: false, error: '不支持的完整性算法或摘要格式无效' };
  }
  const a = Buffer.from(digest, 'hex');
  const b = Buffer.from(computeBackupIntegrity(raw).digest, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { hasIntegrity: true, verified: false, legacy: false, error: '备份完整性校验失败：文件内容可能已损坏或被修改' };
  }
  return { hasIntegrity: true, verified: true, legacy: false, error: '' };
}

function validateBackupLimits(root, customLimits) {
  const lim = Object.assign({}, BACKUP_LIMITS, customLimits || {});
  let totalNodes = 0;
  const walk = (node, depth) => {
    if (++totalNodes > lim.maxTotalNodes) return '备份结构节点数超过安全上限';
    if (depth > lim.maxDepth) return `备份 JSON 嵌套深度超过安全上限（最大 ${lim.maxDepth} 层）`;
    if (typeof node === 'string') return node.length > lim.maxStringLength ? `备份中包含超长字符串字段（上限 ${lim.maxStringLength} 字符）` : '';
    if (!node || typeof node !== 'object') return '';
    if (Array.isArray(node)) {
      if (node.length > lim.maxArrayLength) return `备份中数组长度超过安全上限（上限 ${lim.maxArrayLength} 项）`;
      for (let i = 0; i < node.length; i++) { const err = walk(node[i], depth + 1); if (err) return err; }
      return '';
    }
    const keys = Object.keys(node);
    if (keys.length > lim.maxKeysPerObject) return `备份中对象字段数超过安全上限（上限 ${lim.maxKeysPerObject} 个）`;
    for (const k of keys) {
      if (UNSAFE_KEYS.has(k)) return '备份包含不安全的对象键名';
      const err = walk(node[k], depth + 1);
      if (err) return err;
    }
    return '';
  };
  const error = walk(root, 0);
  return { ok: !error, error };
}

function validateBackupPayload(body, customLimits) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, status: 400, error: '无效的备份格式：需要 JSON 对象' };
  const lim = validateBackupLimits(body, customLimits);
  if (!lim.ok) return { ok: false, status: 400, error: lim.error };
  if (body.schema !== 'folioprism-backup-v1') return { ok: false, status: 400, error: '无效的备份格式（需要 folioprism-backup-v1）' };
  const integrity = verifyBackupIntegrity(body);
  if (integrity.hasIntegrity && !integrity.verified) return { ok: false, status: 400, error: integrity.error, integrity };
  return { ok: true, status: 200, error: '', integrity };
}

function buildBackupPreview(body, allowedStateKeys, customLimits) {
  const check = validateBackupPayload(body, customLimits);
  if (!check.ok) {
    return {
      valid: false, compatible: false,
      schema: (body && typeof body === 'object' && typeof body.schema === 'string') ? body.schema : '',
      error: check.error, hasIntegrity: Boolean(check.integrity && check.integrity.hasIntegrity),
      integrityVerified: false, legacyFormat: false,
      counts: { stateKeys: 0, vocabItems: 0, annotationFiles: 0, annotationItems: 0 },
      preservedLocalSettings: PRESERVED_LOCAL_SETTINGS.slice(), overwriteCategories: [], warnings: [check.error],
    };
  }
  const warnings = [];
  if (check.integrity.legacy) warnings.push('该备份为旧版 v1 格式，不包含 SHA-256 完整性摘要，已按结构兼容模式校验。');
  const overwriteCategories = [];
  let stateKeys = 0, ignoredState = 0, vocabItems = 0, annotationFiles = 0, annotationItems = 0, ignoredAnno = 0;

  if (body.state && body.state.values && typeof body.state.values === 'object' && !Array.isArray(body.state.values)) {
    overwriteCategories.push('state');
    for (const [k, v] of Object.entries(body.state.values)) {
      if (UNSAFE_KEYS.has(k) || !allowedStateKeys.has(k) || typeof v !== 'string') ignoredState++;
      else stateKeys++;
    }
    if (ignoredState > 0) warnings.push(`将忽略 ${ignoredState} 个非白名单或格式无效的状态键。`);
  }
  if (body.vocab && Array.isArray(body.vocab.items)) { overwriteCategories.push('vocab'); vocabItems = body.vocab.items.length; }
  if (body.annotations && typeof body.annotations === 'object' && !Array.isArray(body.annotations)) {
    overwriteCategories.push('annotations');
    for (const [fname, doc] of Object.entries(body.annotations)) {
      if (!/^(?:index|[0-9a-f]{40})\.json$/i.test(fname) || !doc || typeof doc !== 'object' || Array.isArray(doc)) { ignoredAnno++; continue; }
      annotationFiles++;
      if (Array.isArray(doc.items)) annotationItems += doc.items.length;
    }
    if (ignoredAnno > 0) warnings.push(`将忽略 ${ignoredAnno} 个非法批注文件名或结构无效的条目。`);
  }
  if (body.config && typeof body.config === 'object' && !Array.isArray(body.config)) overwriteCategories.push('config');

  return {
    valid: true, compatible: true, schema: body.schema,
    exportedAt: Number.isFinite(Number(body.exportedAt)) ? Math.floor(Number(body.exportedAt)) : 0,
    hasIntegrity: check.integrity.hasIntegrity, integrityVerified: check.integrity.verified, legacyFormat: check.integrity.legacy,
    counts: { stateKeys, vocabItems, annotationFiles, annotationItems },
    preservedLocalSettings: PRESERVED_LOCAL_SETTINGS.slice(), overwriteCategories, warnings,
  };
}

async function copyIfExists(src, dst) {
  try { await fs.promises.access(src); } catch (_) { return false; }
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  await fs.promises.copyFile(src, dst);
  return true;
}

async function createRollbackSnapshot({ appDir, stateFile, vocabFile, annoDir, configFile }) {
  const snapDir = path.join(appDir, '.restore-rollback-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  await fs.promises.mkdir(snapDir, { recursive: true });
  const singles = [
    ['state.json', stateFile], ['vocab.json', vocabFile], ['config.json', configFile],
  ];
  const had = {};
  for (const [name, target] of singles) had[name] = await copyIfExists(target, path.join(snapDir, name));
  const existingAnnoFiles = [];
  try {
    for (const ent of await fs.promises.readdir(annoDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.json')) {
        await copyIfExists(path.join(annoDir, ent.name), path.join(snapDir, 'annotations', ent.name));
        existingAnnoFiles.push(ent.name);
      }
    }
  } catch (_) {}
  return { snapDir, stateFile, vocabFile, annoDir, configFile, hadState: had['state.json'], hadVocab: had['vocab.json'], hadConfig: had['config.json'], existingAnnoFiles };
}

async function restoreRollbackSnapshot(snap) {
  if (!snap) return;
  for (const [had, name, dst] of [[snap.hadState, 'state.json', snap.stateFile], [snap.hadVocab, 'vocab.json', snap.vocabFile], [snap.hadConfig, 'config.json', snap.configFile]]) {
    if (had) await copyIfExists(path.join(snap.snapDir, name), dst);
    else await fs.promises.rm(dst, { force: true }).catch(() => {});
  }
  const prevSet = new Set(snap.existingAnnoFiles || []);
  try {
    for (const ent of await fs.promises.readdir(snap.annoDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.json') && !prevSet.has(ent.name)) {
        await fs.promises.rm(path.join(snap.annoDir, ent.name), { force: true }).catch(() => {});
      }
    }
  } catch (_) {}
  for (const fname of prevSet) await copyIfExists(path.join(snap.snapDir, 'annotations', fname), path.join(snap.annoDir, fname));
}

async function cleanupRollbackSnapshot(snap) {
  if (snap && snap.snapDir) await fs.promises.rm(snap.snapDir, { recursive: true, force: true }).catch(() => {});
}

module.exports = {
  MAX_BACKUP_BYTES, BACKUP_LIMITS, PRESERVED_LOCAL_SETTINGS,
  stripConfigSecrets, canonicalStringify, computeBackupIntegrity, verifyBackupIntegrity,
  validateBackupLimits, validateBackupPayload, buildBackupPreview,
  createRollbackSnapshot, restoreRollbackSnapshot, cleanupRollbackSnapshot,
};
