'use strict';

/**
 * 统一文件身份与快速变更指纹模块（零第三方依赖）
 *   - pathHashOf(filePath): 归一化绝对路径的 SHA-1（Windows 不区分大小写）
 *   - computeFileSampleHash(filePath): 大小 + 头尾 64KB 的 SHA-256（用于文件移动/改名后的跨实体追踪）
 *   - computeFileStatFingerprint(filePath): mtimeMs:size 轻量磁盘变更指纹（不持有文件锁，供热重载与缓存失效使用）
 *   - normalizePortablePath / toWorkspaceRelative / resolveFromWorkspaces: 工作区相对路径映射工具
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SAMPLE_BYTES = 65536;

/** 统一斜杠与尾斜杠，但保留原始大小写（用于展示与返回给调用方的相对路径）。 */
function portableSlashedPath(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  if (/^[A-Za-z]:/.test(s)) {
    const slashed = s.replace(/\\/g, '/').replace(/\/+/g, '/');
    return slashed.length > 3 ? slashed.replace(/\/+$/, '') : slashed;
  }
  if (/^(?:\\\\|\/\/)/.test(s)) {
    return '//' + s.slice(2).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  }
  const clean = s.replace(/\/+/g, '/');
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

function normalizePortablePath(p) {
  const slashed = portableSlashedPath(p);
  if (!slashed) return '';
  // Windows 盘符与 UNC 路径不区分大小写；相对路径保留大小写。
  if (/^[A-Za-z]:/.test(slashed) || /^\/\//.test(slashed)) return slashed.toLowerCase();
  return slashed;
}

function pathHashOf(filePath) {
  const resolved = path.resolve(String(filePath));
  const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return crypto.createHash('sha1').update(norm).digest('hex');
}

async function computeFileSampleHash(filePath) {
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const st = await fh.stat();
    if (!st.isFile()) return { sampleHash: '', size: 0 };
    const size = st.size;
    const headLen = Math.min(SAMPLE_BYTES, size);
    const tailLen = Math.min(SAMPLE_BYTES, size);
    const headBuf = Buffer.alloc(headLen);
    if (headLen > 0) await fh.read(headBuf, 0, headLen, 0);
    const tailBuf = Buffer.alloc(tailLen);
    if (tailLen > 0) {
      const tailOffset = Math.max(0, size - tailLen);
      await fh.read(tailBuf, 0, tailLen, tailOffset);
    }
    const h = crypto.createHash('sha256');
    h.update(String(size) + '\0');
    h.update(headBuf);
    h.update('\0');
    h.update(tailBuf);
    return { sampleHash: h.digest('hex'), size };
  } catch (_) {
    return { sampleHash: '', size: 0 };
  } finally {
    if (fh) {
      try { await fh.close(); } catch (_) { /* ignore */ }
    }
  }
}

async function computeFileStatFingerprint(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.indexOf('\0') >= 0) {
    return { exists: false, isFile: false, mtimeMs: 0, size: 0, fingerprint: '' };
  }
  try {
    const st = await fs.promises.stat(filePath);
    if (!st.isFile()) {
      return { exists: true, isFile: false, mtimeMs: 0, size: 0, fingerprint: '' };
    }
    const mtimeMs = Math.floor(st.mtimeMs || 0);
    const size = Number.isFinite(st.size) ? st.size : 0;
    return {
      exists: true,
      isFile: true,
      mtimeMs,
      size,
      fingerprint: mtimeMs + ':' + size,
    };
  } catch (_) {
    return { exists: false, isFile: false, mtimeMs: 0, size: 0, fingerprint: '' };
  }
}

function toWorkspaceRelative(filePath, workspaces) {
  const normFile = normalizePortablePath(filePath);
  if (!normFile || !Array.isArray(workspaces) || !workspaces.length) return '';
  let bestRoot = '';
  for (const ws of workspaces) {
    const rawRoot = typeof ws === 'string' ? ws : (ws && ws.path);
    const normRoot = normalizePortablePath(rawRoot);
    if (!normRoot) continue;
    const prefix = normRoot.endsWith('/') ? normRoot : normRoot + '/';
    if (normFile.startsWith(prefix) && normRoot.length > bestRoot.length) {
      bestRoot = normRoot;
    }
  }
  if (!bestRoot) return '';
  const prefix = bestRoot.endsWith('/') ? bestRoot : bestRoot + '/';
  // 匹配用归一化（小写）路径，返回给调用方的相对路径保留磁盘上的原始大小写。
  const displayFile = portableSlashedPath(filePath);
  if (displayFile.length === normFile.length) return displayFile.slice(prefix.length);
  return normFile.slice(prefix.length);
}

async function resolveFromWorkspaces(relPath, workspaces) {
  const cleanRel = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('..') || !Array.isArray(workspaces)) return '';
  for (const ws of workspaces) {
    const rawRoot = typeof ws === 'string' ? ws : (ws && ws.path);
    if (!rawRoot || typeof rawRoot !== 'string') continue;
    const candidate = path.resolve(rawRoot, cleanRel);
    try {
      const st = await fs.promises.stat(candidate);
      if (st.isFile()) return candidate;
    } catch (_) { /* ignore */ }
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
