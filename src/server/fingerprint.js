'use strict';

/**
 * 统一文件身份与快速变更指纹模块（零第三方依赖）
 * 内置基于 (path, mtimeMs, size) 的采样哈希缓存，且 <= 64KB 文件仅读一次。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SAMPLE_BYTES = 65536;
const HASH_CACHE = new Map(); // normPath -> { sig, sampleHash, size }

function portableSlashedPath(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  if (/^[A-Za-z]:/.test(s)) {
    const out = s.replace(/\\/g, '/').replace(/\/+/g, '/');
    return out.length > 3 ? out.replace(/\/+$/, '') : out;
  }
  if (/^(?:\\\\|\/\/)/.test(s)) return '//' + s.slice(2).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  const clean = s.replace(/\/+/g, '/');
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

function normalizePortablePath(p) {
  const slashed = portableSlashedPath(p);
  if (!slashed) return '';
  return /^[A-Za-z]:|^\/\//.test(slashed) ? slashed.toLowerCase() : slashed;
}

function pathHashOf(filePath) {
  const resolved = path.resolve(String(filePath));
  return crypto.createHash('sha1').update(process.platform === 'win32' ? resolved.toLowerCase() : resolved).digest('hex');
}

async function computeFileSampleHash(filePath) {
  let fh = null;
  try {
    const st = await fs.promises.stat(filePath);
    if (!st.isFile()) return { sampleHash: '', size: 0 };
    const size = st.size;
    const key = normalizePortablePath(path.resolve(String(filePath)));
    const sig = Math.floor(st.mtimeMs || 0) + ':' + size;
    const cached = HASH_CACHE.get(key);
    if (cached && cached.sig === sig) return { sampleHash: cached.sampleHash, size: cached.size };

    fh = await fs.promises.open(filePath, 'r');
    const headLen = Math.min(SAMPLE_BYTES, size);
    const headBuf = Buffer.alloc(headLen);
    if (headLen > 0) await fh.read(headBuf, 0, headLen, 0);
    let tailBuf = headBuf;
    if (size > SAMPLE_BYTES) {
      tailBuf = Buffer.alloc(SAMPLE_BYTES);
      await fh.read(tailBuf, 0, SAMPLE_BYTES, size - SAMPLE_BYTES);
    }
    const sampleHash = crypto.createHash('sha256').update(String(size) + '\0').update(headBuf).update('\0').update(tailBuf).digest('hex');
    if (HASH_CACHE.size > 512) HASH_CACHE.delete(HASH_CACHE.keys().next().value);
    HASH_CACHE.set(key, { sig, sampleHash, size });
    return { sampleHash, size };
  } catch (_) {
    return { sampleHash: '', size: 0 };
  } finally {
    if (fh) try { await fh.close(); } catch (_) {}
  }
}

async function computeFileStatFingerprint(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.indexOf('\0') >= 0) {
    return { exists: false, isFile: false, mtimeMs: 0, size: 0, fingerprint: '' };
  }
  try {
    const st = await fs.promises.stat(filePath);
    if (!st.isFile()) return { exists: true, isFile: false, mtimeMs: 0, size: 0, fingerprint: '' };
    const mtimeMs = Math.floor(st.mtimeMs || 0);
    const size = Number.isFinite(st.size) ? st.size : 0;
    return { exists: true, isFile: true, mtimeMs, size, fingerprint: mtimeMs + ':' + size };
  } catch (_) {
    return { exists: false, isFile: false, mtimeMs: 0, size: 0, fingerprint: '' };
  }
}

function toWorkspaceRelative(filePath, workspaces) {
  const normFile = normalizePortablePath(filePath);
  if (!normFile || !Array.isArray(workspaces) || !workspaces.length) return '';
  let best = '';
  for (const ws of workspaces) {
    const root = normalizePortablePath(typeof ws === 'string' ? ws : ws && ws.path);
    if (!root) continue;
    const pre = root.endsWith('/') ? root : root + '/';
    if (normFile.startsWith(pre) && root.length > best.length) best = root;
  }
  if (!best) return '';
  const preLen = best.endsWith('/') ? best.length : best.length + 1;
  const disp = portableSlashedPath(filePath);
  return (disp.length === normFile.length ? disp : normFile).slice(preLen);
}

async function resolveFromWorkspaces(relPath, workspaces) {
  const cleanRel = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('..') || !Array.isArray(workspaces)) return '';
  for (const ws of workspaces) {
    const rawRoot = typeof ws === 'string' ? ws : ws && ws.path;
    if (!rawRoot || typeof rawRoot !== 'string') continue;
    const cand = path.resolve(rawRoot, cleanRel);
    try { if ((await fs.promises.stat(cand)).isFile()) return cand; } catch (_) {}
  }
  return '';
}

module.exports = {
  SAMPLE_BYTES,
  normalizePortablePath,
  pathHashOf,
  computeFileSampleHash,
  computeFileStatFingerprint,
  toWorkspaceRelative,
  resolveFromWorkspaces,
};
