/* ==========================================================================
   FolioPrism（棱阅）—— 外部文件变更探测与无感热重载（Auto-Reload）
   通过轻量 GET /api/file/stat（mtimeMs:size 指纹）在窗口重新聚焦或切换标签时探测磁盘改动，
   区分「跳过节流检查（force: true）」与「绕过指纹强制重载（forceReload: true / forceReloadCurrentFile）」，
   在文件暂时缺失、重载失败或处于未保存编辑状态时非破坏性保留当前阅读现场与批注视图。
   ========================================================================== */

import { kindOf, toast } from '../core/dom.js';
import { state, actions, pdfTextCache, pdfPagesCache } from '../core/state.js';
import { api } from '../core/api.js';
import {
  normalizeTabPath, getCachedText, setCachedText,
  invalidateCachedText, captureActiveTabSnapshot
} from './tabs.js';

const CHECK_THROTTLE_MS = 1200;
const VIRTUAL_PREFIX = '__onboarding__/';

const knownFingerprints = new Map();
const missingFiles = new Set();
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
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    Boolean(el.isContentEditable) ||
    Boolean(typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true')
  );
}

function isModalOpen() {
  if (typeof document === 'undefined') return false;
  const m = typeof document.getElementById === 'function' ? document.getElementById('trans-modal') : null;
  return Boolean(m && !m.hidden);
}

function hasUnsavedEditState() {
  if (isModalOpen() || isEditableFocused()) return true;
  if (typeof document === 'undefined') return false;
  if (typeof document.getElementById === 'function') {
    const annoCard = document.getElementById('anno-card');
    if (annoCard && !annoCard.hidden) return true;
    const cnStatus = document.getElementById('cn-status');
    if (cnStatus && /未保存|保存失败|冲突/.test(String(cnStatus.textContent || ''))) return true;
    const cnConflict = document.getElementById('cn-conflict');
    if (cnConflict && !cnConflict.hidden) return true;
  }
  if (typeof document.querySelectorAll === 'function') {
    const dirtyEls = document.querySelectorAll('[data-unsaved="true"], [data-dirty="true"]');
    for (const el of dirtyEls) {
      if (el && !el.hidden) return true;
    }
  }
  return false;
}

function byId(id) {
  return typeof document !== 'undefined' && typeof document.getElementById === 'function'
    ? document.getElementById(id)
    : null;
}

function captureSceneForRollback(filePath) {
  const contentEl = byId('content');
  const tocEl = byId('toc');
  const crumbEl = byId('crumb');
  return {
    contentHtml: contentEl ? contentEl.innerHTML : null,
    tocHtml: tocEl ? tocEl.innerHTML : null,
    crumbHtml: crumbEl ? crumbEl.innerHTML : null,
    crumbTitle: crumbEl ? crumbEl.title : '',
    scrollY: typeof window !== 'undefined' ? (window.scrollY || 0) : 0,
    translatable: state.translatable,
    docLang: state.docLang,
    pdfView:
      typeof document !== 'undefined' && document.body && document.body.classList
        ? document.body.classList.contains('pdf-view')
        : false,
    cachedText: getCachedText(filePath),
    ready: typeof window !== 'undefined' && window.__reader ? window.__reader.ready : true,
  };
}

function restoreSceneFromRollback(filePath, rb) {
  if (!rb) return;
  const contentEl = byId('content');
  const tocEl = byId('toc');
  const crumbEl = byId('crumb');
  if (contentEl && rb.contentHtml !== null) contentEl.innerHTML = rb.contentHtml;
  if (tocEl && rb.tocHtml !== null) tocEl.innerHTML = rb.tocHtml;
  if (crumbEl && rb.crumbHtml !== null) {
    crumbEl.innerHTML = rb.crumbHtml;
    crumbEl.title = rb.crumbTitle || '';
  }
  if (typeof document !== 'undefined' && document.body && document.body.classList) {
    document.body.classList.toggle('pdf-view', Boolean(rb.pdfView));
  }
  state.translatable = rb.translatable;
  state.docLang = rb.docLang;
  if (rb.cachedText) setCachedText(filePath, rb.cachedText);
  if (typeof window !== 'undefined') {
    if (typeof window.scrollTo === 'function') {
      try { window.scrollTo({ top: rb.scrollY, left: 0, behavior: 'instant' }); } catch (_) { /* ignore */ }
    }
    if (window.__reader) window.__reader.ready = rb.ready;
  }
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
    const norm = normalizeTabPath(filePath);
    knownFingerprints.set(norm, st.fingerprint);
    missingFiles.delete(norm);
    return st.fingerprint;
  }
  return '';
}

export function getKnownFingerprint(filePath) {
  if (!filePath) return '';
  return knownFingerprints.get(normalizeTabPath(filePath)) || '';
}

/**
 * 供标签页切换前调用：如果后台标签页对应文件在磁盘上已被修改或从缺失恢复，返回 true 并自动失效缓存。
 */
export async function checkTabFreshness(filePath) {
  if (!filePath || isVirtualPath(filePath)) return false;
  const norm = normalizeTabPath(filePath);
  const prev = knownFingerprints.get(norm);
  const wasMissing = missingFiles.has(norm);
  if (!prev && !wasMissing) return false;
  const st = await fetchFileStat(filePath);
  if (!st || !st.exists || !st.fingerprint) return false;
  if (wasMissing || st.fingerprint !== prev) {
    knownFingerprints.set(norm, st.fingerprint);
    missingFiles.delete(norm);
    invalidateDocCaches(filePath);
    return true;
  }
  return false;
}

/**
 * 检查当前打开文档是否需要重载：
 *   - opts.force: 仅跳过节流窗口检查，仍严格按 mtimeMs:size 指纹判断是否变化
 *   - opts.forceReload: 绕过指纹比对与编辑态暂缓，强制失效缓存并重新载入最新内容
 */
export async function checkCurrentFileForReload(opts) {
  const o = opts || {};
  const forceReload = Boolean(o.forceReload);
  const skipThrottle = Boolean(o.force || forceReload);

  if (checking) return { reloaded: false, reason: 'busy' };
  const filePath = state.currentFile;
  if (!filePath || state.isWebLocalFile || isVirtualPath(filePath)) {
    return { reloaded: false, reason: 'not-applicable' };
  }
  if (!skipThrottle) {
    const now = Date.now();
    if (now - lastCheckAt < CHECK_THROTTLE_MS) {
      return { reloaded: false, reason: 'throttled' };
    }
  }
  if (!forceReload && hasUnsavedEditState()) {
    return { reloaded: false, reason: 'editing', deferred: true };
  }

  const norm = normalizeTabPath(filePath);
  const prevFp = knownFingerprints.get(norm);

  checking = true;
  lastCheckAt = Date.now();
  try {
    const st = await fetchFileStat(filePath);

    // 明确确认文件不存在/已被删除：非破坏性保留当前标签、正文现场与批注视图
    if (st && st.exists === false) {
      const firstMissing = !missingFiles.has(norm);
      missingFiles.add(norm);
      if (firstMissing || skipThrottle) {
        toast('文件暂时不存在或已被删除，已保留当前标签、阅读现场与批注', 'warn');
      }
      return { reloaded: false, reason: 'missing', preserved: true };
    }

    if (!st || !st.exists) {
      if (!forceReload) {
        return { reloaded: false, reason: st ? 'missing' : 'stat-failed', preserved: true };
      }
    }

    const nextFp = (st && st.fingerprint) || '';
    const wasMissing = missingFiles.has(norm);

    if (!prevFp && !forceReload && !wasMissing) {
      if (nextFp) knownFingerprints.set(norm, nextFp);
      return { reloaded: false, reason: 'recorded', fingerprint: nextFp };
    }

    if (!forceReload && !wasMissing && nextFp && nextFp === prevFp) {
      return { reloaded: false, reason: 'unchanged', fingerprint: nextFp };
    }

    if (state.currentFile !== filePath) {
      return { reloaded: false, reason: 'switched' };
    }

    if (!forceReload && hasUnsavedEditState()) {
      return { reloaded: false, reason: 'editing', deferred: true };
    }

    if (typeof actions.openFile !== 'function') {
      return { reloaded: false, reason: 'no-openFile' };
    }

    // 文本类文档先预拉取 /api/read：若读取失败则零 DOM 破坏地保留原阅读现场与批注
    const kind = kindOf(filePath);
    const isTextKind = kind === 'markdown' || kind === 'html' || kind === 'text';
    let prefetchedData = null;
    if (isTextKind) {
      try {
        prefetchedData = await api('/api/read', { path: filePath });
      } catch (_) {
        toast(
          forceReload ? '强制刷新失败，已保留当前阅读现场' : '自动刷新失败，已保留当前阅读现场',
          'warn'
        );
        return { reloaded: false, reason: 'reload-failed', preserved: true };
      }
      if (state.currentFile !== filePath) {
        return { reloaded: false, reason: 'switched' };
      }
    }

    const snap = captureActiveTabSnapshot();
    const rollback = captureSceneForRollback(filePath);
    invalidateDocCaches(filePath);
    if (prefetchedData) {
      setCachedText(filePath, prefetchedData);
    }

    let ok = false;
    try {
      ok = Boolean(
        await actions.openFile(filePath, {
          fromAutoReload: true,
          usePrefetchedCache: Boolean(prefetchedData),
          skipTabRegister: true,
          tabSnapshot: snap || undefined,
        })
      );
    } catch (_) {
      ok = false;
    }

    if (state.currentFile !== filePath) {
      return { reloaded: false, reason: 'switched' };
    }

    if (!ok) {
      restoreSceneFromRollback(filePath, rollback);
      toast(
        forceReload ? '强制刷新失败，已保留当前阅读现场' : '自动刷新失败，已保留当前阅读现场',
        'warn'
      );
      return { reloaded: false, reason: 'reload-failed', preserved: true };
    }

    if (nextFp) knownFingerprints.set(norm, nextFp);
    missingFiles.delete(norm);

    if (forceReload) {
      toast('已强制刷新当前文档');
    } else if (wasMissing) {
      toast('检测到文件已恢复，已自动刷新');
    } else {
      toast('检测到外部修改，已自动刷新');
    }
    return {
      reloaded: true,
      forced: forceReload,
      recovered: wasMissing,
      fingerprint: nextFp,
    };
  } finally {
    lastCheckAt = Date.now();
    checking = false;
  }
}

/**
 * 绕过 mtimeMs:size 指纹检测，一键强制刷新当前文档最新内容。
 */
export function forceReloadCurrentFile(opts) {
  return checkCurrentFileForReload(Object.assign({}, opts || {}, { force: true, forceReload: true }));
}

export function getAutoReloadState() {
  return {
    initialized,
    checking,
    lastCheckAt,
    knownCount: knownFingerprints.size,
    missingFiles: Array.from(missingFiles),
  };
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
  missingFiles.clear();
  lastCheckAt = 0;
}
