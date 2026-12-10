/* ==========================================================================
   FolioPrism（棱阅）—— 外部文件变更探测与无感热重载（Auto-Reload）
   通过轻量 GET /api/file/stat（mtime:size 指纹）在窗口重新聚焦或切换标签时探测磁盘改动，
   自动失效 tabs 文本缓存与 PDF 文本/分页缓存，并保留滚动位置、双语模式与批注重锚定。
   ========================================================================== */

import { toast } from '../core/dom.js';
import { state, actions, pdfTextCache, pdfPagesCache } from '../core/state.js';
import { api } from '../core/api.js';
import { normalizeTabPath, invalidateCachedText, captureActiveTabSnapshot } from './tabs.js';

const CHECK_THROTTLE_MS = 1200;
const VIRTUAL_PREFIX = '__onboarding__/';

const knownFingerprints = new Map();
let initialized = false;
let checking = false;
let lastCheckAt = 0;

function isVirtualPath(p) {
  return String(p == null ? '' : p).trim().replace(/\\/g, '/').startsWith(VIRTUAL_PREFIX);
}

function isEditableFocused() {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement;
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}

function isModalOpen() {
  if (typeof document === 'undefined') return false;
  const m = typeof document.getElementById === 'function' ? document.getElementById('trans-modal') : null;
  return Boolean(m && !m.hidden);
}

export function invalidateDocCaches(filePath) {
  if (!filePath) return;
  invalidateCachedText(filePath);
  const norm = normalizeTabPath(filePath);
  for (const cache of [pdfTextCache, pdfPagesCache]) {
    if (!cache || typeof cache.keys !== 'function') continue;
    for (const key of Array.from(cache.keys())) {
      if (key === filePath || normalizeTabPath(key) === norm) {
        cache.delete(key);
      }
    }
  }
}

export async function fetchFileStat(filePath) {
  if (!filePath || isVirtualPath(filePath)) return null;
  try {
    return await api('/api/file/stat?path=' + encodeURIComponent(filePath));
  } catch (_) {
    return null;
  }
}

export async function recordFileFingerprint(filePath) {
  if (!filePath || state.isWebLocalFile || isVirtualPath(filePath)) return '';
  const st = await fetchFileStat(filePath);
  if (st && st.exists && st.fingerprint) {
    knownFingerprints.set(normalizeTabPath(filePath), st.fingerprint);
    return st.fingerprint;
  }
  return '';
}

export function getKnownFingerprint(filePath) {
  if (!filePath) return '';
  return knownFingerprints.get(normalizeTabPath(filePath)) || '';
}

/**
 * 供标签页切换前调用：如果后台标签页对应文件在磁盘上已被修改，返回 true 并自动失效缓存。
 */
export async function checkTabFreshness(filePath) {
  if (!filePath || isVirtualPath(filePath)) return false;
  const norm = normalizeTabPath(filePath);
  const prev = knownFingerprints.get(norm);
  if (!prev) return false;
  const st = await fetchFileStat(filePath);
  if (!st || !st.exists || !st.fingerprint) return false;
  if (st.fingerprint !== prev) {
    knownFingerprints.set(norm, st.fingerprint);
    invalidateDocCaches(filePath);
    return true;
  }
  return false;
}

export async function checkCurrentFileForReload(opts) {
  const o = opts || {};
  if (checking) return { reloaded: false, reason: 'busy' };
  const filePath = state.currentFile;
  if (!filePath || state.isWebLocalFile || isVirtualPath(filePath)) {
    return { reloaded: false, reason: 'not-applicable' };
  }
  if (!o.force) {
    const now = Date.now();
    if (now - lastCheckAt < CHECK_THROTTLE_MS) return { reloaded: false, reason: 'throttled' };
    if (isModalOpen() || isEditableFocused()) return { reloaded: false, reason: 'editing' };
  }

  const norm = normalizeTabPath(filePath);
  const prevFp = knownFingerprints.get(norm);
  if (!prevFp) {
    await recordFileFingerprint(filePath);
    return { reloaded: false, reason: 'recorded' };
  }

  checking = true;
  lastCheckAt = Date.now();
  try {
    const st = await fetchFileStat(filePath);
    if (!st || !st.exists || !st.fingerprint) {
      return { reloaded: false, reason: 'missing' };
    }
    if (st.fingerprint === prevFp) {
      return { reloaded: false, reason: 'unchanged' };
    }
    if (state.currentFile !== filePath) {
      return { reloaded: false, reason: 'switched' };
    }

    // 记录当前阅读现场快照并失效内存缓存，随后无感重载
    const snap = captureActiveTabSnapshot();
    knownFingerprints.set(norm, st.fingerprint);
    invalidateDocCaches(filePath);

    if (typeof actions.openFile === 'function') {
      await actions.openFile(filePath, {
        fromAutoReload: true,
        skipTabRegister: true,
        tabSnapshot: snap || undefined,
      });
      toast('检测到外部修改，已自动刷新');
      return { reloaded: true, fingerprint: st.fingerprint };
    }
    return { reloaded: false, reason: 'no-openFile' };
  } finally {
    checking = false;
  }
}

export function initAutoReload() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  window.addEventListener('focus', () => {
    checkCurrentFileForReload();
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        checkCurrentFileForReload();
      }
    });
  }
}

export function clearAutoReloadState() {
  knownFingerprints.clear();
  lastCheckAt = 0;
}
