/* ==========================================================================
   FolioPrism（棱阅）—— 外部文件变更探测与无感热重载（Auto-Reload）
   ========================================================================== */

import { byId, isEditableTarget, isModalOpen, kindOf, toast } from '../core/dom.js';
import { state, actions, pdfTextCache, pdfPagesCache } from '../core/state.js';
import { api } from '../core/api.js';
import {
  normalizeTabPath, getCachedText, setCachedText, invalidateCachedText, captureActiveTabSnapshot,
} from './tabs.js';

const CHECK_THROTTLE_MS = 1200, VIRTUAL_PREFIX = '__onboarding__/';
const knownFingerprints = new Map(), missingFiles = new Set();
let initialized = false, checking = false, lastCheckAt = 0;

const isVirtual = (p) => String(p ?? '').trim().replace(/\\/g, '/').startsWith(VIRTUAL_PREFIX);

function hasUnsavedEditState() {
  if (isModalOpen('trans-modal') || isEditableTarget(null)) return true;
  if (typeof document === 'undefined') return false;
  if (byId('anno-card') && !byId('anno-card').hidden) return true;
  if (/未保存|保存失败|冲突/.test(String(byId('cn-status')?.textContent || ''))) return true;
  const conflict = byId('cn-conflict-bar') || byId('cn-conflict');
  if (conflict && !conflict.hidden) return true;
  if (typeof document.querySelectorAll === 'function') {
    for (const el of document.querySelectorAll('[data-unsaved="true"], [data-dirty="true"]')) if (el && !el.hidden) return true;
  }
  return false;
}

function captureRollback(filePath) {
  const c = byId('content'), toc = byId('toc'), crumb = byId('crumb');
  return {
    contentHtml: c ? c.innerHTML : null, tocHtml: toc ? toc.innerHTML : null,
    crumbHtml: crumb ? crumb.innerHTML : null, crumbTitle: crumb?.title || '',
    scrollY: window?.scrollY || 0, translatable: state.translatable, docLang: state.docLang,
    pdfView: Boolean(document?.body?.classList?.contains('pdf-view')),
    cachedText: getCachedText(filePath), ready: window?.__reader ? window.__reader.ready : true,
  };
}

function restoreRollback(filePath, rb) {
  if (!rb) return;
  const c = byId('content'), toc = byId('toc'), crumb = byId('crumb');
  if (c && rb.contentHtml !== null) c.innerHTML = rb.contentHtml;
  if (toc && rb.tocHtml !== null) toc.innerHTML = rb.tocHtml;
  if (crumb && rb.crumbHtml !== null) { crumb.innerHTML = rb.crumbHtml; crumb.title = rb.crumbTitle; }
  document?.body?.classList?.toggle('pdf-view', rb.pdfView);
  state.translatable = rb.translatable; state.docLang = rb.docLang;
  if (rb.cachedText) setCachedText(filePath, rb.cachedText);
  try { window?.scrollTo?.({ top: rb.scrollY, left: 0, behavior: 'instant' }); } catch (_) {}
  if (window?.__reader) window.__reader.ready = rb.ready;
}

export function invalidateDocCaches(filePath) {
  if (!filePath) return;
  invalidateCachedText(filePath);
  const norm = normalizeTabPath(filePath);
  for (const cache of [pdfTextCache, pdfPagesCache]) {
    if (typeof cache?.keys !== 'function') continue;
    for (const k of Array.from(cache.keys())) if (k === filePath || normalizeTabPath(k) === norm) cache.delete(k);
  }
}

export async function fetchFileStat(filePath) {
  if (!filePath || isVirtual(filePath)) return null;
  try { return await api('/api/file/stat?path=' + encodeURIComponent(filePath)); } catch (_) { return null; }
}

export async function recordFileFingerprint(filePath) {
  if (!filePath || state.isWebLocalFile || isVirtual(filePath)) return '';
  const st = await fetchFileStat(filePath);
  if (st?.exists && st.fingerprint) {
    const norm = normalizeTabPath(filePath);
    knownFingerprints.set(norm, st.fingerprint);
    missingFiles.delete(norm);
    return st.fingerprint;
  }
  return '';
}

export const getKnownFingerprint = (filePath) => (filePath ? knownFingerprints.get(normalizeTabPath(filePath)) || '' : '');

export async function checkTabFreshness(filePath) {
  if (!filePath || isVirtual(filePath)) return false;
  const norm = normalizeTabPath(filePath), prev = knownFingerprints.get(norm), wasMissing = missingFiles.has(norm);
  if (!prev && !wasMissing) return false;
  const st = await fetchFileStat(filePath);
  if (!st?.exists || !st.fingerprint) return false;
  if (wasMissing || st.fingerprint !== prev) {
    knownFingerprints.set(norm, st.fingerprint); missingFiles.delete(norm); invalidateDocCaches(filePath);
    return true;
  }
  return false;
}

export async function checkCurrentFileForReload(opts = {}) {
  const forceReload = Boolean(opts.forceReload), skipThrottle = Boolean(opts.force || forceReload);
  if (checking) return { reloaded: false, reason: 'busy' };
  const filePath = state.currentFile;
  if (!filePath || state.isWebLocalFile || isVirtual(filePath)) return { reloaded: false, reason: 'not-applicable' };
  if (!skipThrottle && Date.now() - lastCheckAt < CHECK_THROTTLE_MS) return { reloaded: false, reason: 'throttled' };
  if (!forceReload && hasUnsavedEditState()) return { reloaded: false, reason: 'editing', deferred: true };

  const norm = normalizeTabPath(filePath), prevFp = knownFingerprints.get(norm);
  checking = true; lastCheckAt = Date.now();
  try {
    const st = await fetchFileStat(filePath);
    if (st?.exists === false) {
      const first = !missingFiles.has(norm); missingFiles.add(norm);
      if (first || skipThrottle) toast('文件暂时不存在或已被删除，已保留当前标签、阅读现场与批注', 'warn');
      return { reloaded: false, reason: 'missing', preserved: true };
    }
    if (!st?.exists && !forceReload) return { reloaded: false, reason: st ? 'missing' : 'stat-failed', preserved: true };

    const nextFp = st?.fingerprint || '', wasMissing = missingFiles.has(norm);
    if (!prevFp && !forceReload && !wasMissing) { if (nextFp) knownFingerprints.set(norm, nextFp); return { reloaded: false, reason: 'recorded', fingerprint: nextFp }; }
    if (!forceReload && !wasMissing && nextFp && nextFp === prevFp) return { reloaded: false, reason: 'unchanged', fingerprint: nextFp };
    if (state.currentFile !== filePath) return { reloaded: false, reason: 'switched' };
    if (!forceReload && hasUnsavedEditState()) return { reloaded: false, reason: 'editing', deferred: true };
    if (typeof actions.openFile !== 'function') return { reloaded: false, reason: 'no-openFile' };

    const kind = kindOf(filePath), isText = kind === 'markdown' || kind === 'html' || kind === 'text';
    let prefetched = null;
    if (isText) {
      try { prefetched = await api('/api/read', { path: filePath }); }
      catch (_) { toast(forceReload ? '强制刷新失败，已保留当前阅读现场' : '自动刷新失败，已保留当前阅读现场', 'warn'); return { reloaded: false, reason: 'reload-failed', preserved: true }; }
      if (state.currentFile !== filePath) return { reloaded: false, reason: 'switched' };
    }

    const snap = captureActiveTabSnapshot(), rollback = captureRollback(filePath);
    invalidateDocCaches(filePath);
    if (prefetched) setCachedText(filePath, prefetched);

    let ok = false;
    try {
      ok = Boolean(await actions.openFile(filePath, {
        fromAutoReload: true, usePrefetchedCache: Boolean(prefetched), skipTabRegister: true, tabSnapshot: snap || undefined,
      }));
    } catch (_) { ok = false; }
    if (state.currentFile !== filePath) return { reloaded: false, reason: 'switched' };
    if (!ok) {
      restoreRollback(filePath, rollback);
      toast(forceReload ? '强制刷新失败，已保留当前阅读现场' : '自动刷新失败，已保留当前阅读现场', 'warn');
      return { reloaded: false, reason: 'reload-failed', preserved: true };
    }

    if (nextFp) knownFingerprints.set(norm, nextFp);
    missingFiles.delete(norm);
    toast(forceReload ? '已强制刷新当前文档' : wasMissing ? '检测到文件已恢复，已自动刷新' : '检测到外部修改，已自动刷新');
    return { reloaded: true, forced: forceReload, recovered: wasMissing, fingerprint: nextFp };
  } finally { lastCheckAt = Date.now(); checking = false; }
}

export const forceReloadCurrentFile = (opts) => checkCurrentFileForReload(Object.assign({}, opts || {}, { force: true, forceReload: true }));
export const getAutoReloadState = () => ({ initialized, checking, lastCheckAt, knownCount: knownFingerprints.size, missingFiles: Array.from(missingFiles) });

export function initAutoReload() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  window.addEventListener('focus', () => checkCurrentFileForReload());
  document?.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'visible') checkCurrentFileForReload(); });
}

export function clearAutoReloadState() { knownFingerprints.clear(); missingFiles.clear(); lastCheckAt = 0; }
