/* ==========================================================================
   FolioPrism（棱阅）—— 统一本地状态同步桥（核心底座层）
   将 21 个 localStorage 键镜像至 /api/state，支持指数退避、脏键保护、
   HTTP 409 并发冲突合并闭环与同源 BroadcastChannel 跨窗体即时同步。
   ========================================================================== */

import { normPath } from './dom.js';
import { LS } from './state.js';
import { api, apiPost } from './api.js';

const SYNC_DEBOUNCE_MS = 400;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 16000;
const MAX_CONFLICT_RETRIES = 3;
const MAX_CONFLICT_HISTORY = 50;
const MAX_MERGED_TABS = 20;
const PERMANENT_HTTP_STATUS = new Set([400, 401, 403, 413]);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SYNC_KEYS = new Set(Object.values(LS));

let bridgeInstalled = false, destroyed = false, serverAvailable = false, hydrated = false, suppressPush = false;
let flushTimer = null, retryTimer = null, hydrateRetryTimer = null;
let flushing = false, activeFlushPromise = null, hydratingPromise = null;
let retryCount = 0, nextRetryDelayMs = 0, hydrateRetryCount = 0, nextHydrateDelayMs = 0;
let serverRevision = null, conflictCount = 0, conflictResolver = null;
let permanentError = null, lastError = null, unsupportedServer = false, bc = null;

const conflictHistory = [];
const pendingSet = new Map();
const pendingRemove = new Set();
const dirtyKeys = new Set();

const backoffMs = (n) => Math.min(RETRY_BASE_MS * Math.pow(2, Math.min(Math.max(0, n), 10)), RETRY_MAX_MS);
const isPermStatus = (s) => PERMANENT_HTTP_STATUS.has(s);
const isAuthPerm = () => Boolean(permanentError && (permanentError.status === 401 || permanentError.status === 403));
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const byTs = (f) => (s, l) => ((Number(s?.[f]) || 0) > (Number(l?.[f]) || 0) ? s : l);
const errStatus = (e) => { const st = e && Number(e.status); return Number.isInteger(st) && st >= 100 && st <= 599 ? st : 0; };
const parseJson = (s) => { if (typeof s !== 'string') return undefined; try { return JSON.parse(s); } catch (_) { return undefined; } };

function parseRev(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

const setRev = (raw) => { const n = parseRev(raw); if (n !== null) serverRevision = n; };
const safeGetLocal = (k) => { try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(k); } catch (_) { return null; } };

function applyLocalSilent(key, value) {
  if (typeof localStorage === 'undefined') return;
  const prev = suppressPush;
  suppressPush = true;
  try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, String(value)); } catch (_) {}
  finally { suppressPush = prev; }
}

function emitEvent(name, detail) {
  try {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    const payload = Object.assign({}, detail);
    window.dispatchEvent(typeof CustomEvent === 'function' ? new CustomEvent(name, { detail: payload }) : { type: name, detail: payload });
  } catch (_) {}
}

const notifyExternal = (key, value, revision) => emitEvent('folioprism:state-external-sync', { key, value, revision });
const recordErr = (status, permanent) => {
  const e = { status: status || 0, permanent: Boolean(permanent), at: Date.now() };
  lastError = e;
  if (permanent) permanentError = e;
};
const resetDiag = () => { retryCount = 0; nextRetryDelayMs = 0; permanentError = null; lastError = null; };
const clearFlushTimers = () => { clearTimeout(flushTimer); flushTimer = null; clearTimeout(retryTimer); retryTimer = null; };
const clearHydrateTimer = () => { clearTimeout(hydrateRetryTimer); hydrateRetryTimer = null; };

function recordConflict(entry) {
  conflictCount += 1;
  conflictHistory.push(entry);
  if (conflictHistory.length > MAX_CONFLICT_HISTORY) conflictHistory.splice(0, conflictHistory.length - MAX_CONFLICT_HISTORY);
  emitEvent('folioprism:state-conflict', entry);
}

function mergeObj(sObj, lObj, pick) {
  const out = {};
  for (const k of Object.keys(sObj)) if (!UNSAFE_KEYS.has(k)) out[k] = sObj[k];
  for (const k of Object.keys(lObj)) {
    if (!UNSAFE_KEYS.has(k)) out[k] = hasOwn(out, k) && pick ? pick(out[k], lObj[k]) : lObj[k];
  }
  return out;
}

function mergeArr(sArr, lArr, getKey, pick) {
  const map = new Map();
  for (const it of sArr) { const k = getKey(it); if (k) map.set(k, it); }
  for (const it of lArr) { const k = getKey(it); if (k) map.set(k, map.has(k) ? pick(map.get(k), it) : it); }
  return Array.from(map.values());
}

const pickActive = (items, lCand, sCand, match, fallback) =>
  (lCand && items.some((x) => x && match(x, lCand))) ? lCand
    : (sCand && items.some((x) => x && match(x, sCand))) ? sCand
      : ((items[0] && fallback(items[0])) || '');

function trimTabs(items, activePath) {
  const ak = normPath(activePath);
  while (items.length > MAX_MERGED_TABS) {
    let idx = -1, oldest = Infinity;
    for (let i = 0; i < items.length; i++) {
      if (ak && normPath(items[i]?.path) === ak) continue;
      const ts = Number(items[i]?.updatedAt) || 0;
      if (ts < oldest) { oldest = ts; idx = i; }
    }
    items.splice(idx >= 0 ? idx : 0, 1);
  }
}

function tryMergeStructured(key, lVal, sVal) {
  const l = parseJson(lVal), s = parseJson(sVal);
  if (l === undefined || s === undefined) return null;
  if ((key === LS.scroll || key === LS.video) && isObj(s) && isObj(l)) {
    return { value: JSON.stringify(mergeObj(s, l, key === LS.video ? byTs('at') : null)), strategy: 'merge-map' };
  }
  if (key === LS.continueFiles && Array.isArray(s) && Array.isArray(l)) {
    const items = mergeArr(s, l, (x) => normPath(x?.path), byTs('at')).sort((a, b) => (Number(b?.at) || 0) - (Number(a?.at) || 0));
    return { value: JSON.stringify(items), strategy: 'merge-list' };
  }
  if (key === LS.vocab && Array.isArray(s) && Array.isArray(l)) {
    const items = mergeArr(s, l, (x) => String(x?.word ?? '').replace(/\s+/g, ' ').trim().toLowerCase(), byTs('updatedAt'));
    return { value: JSON.stringify(items), strategy: 'merge-list' };
  }
  if (isObj(s) && isObj(l) && Array.isArray(s.items) && Array.isArray(l.items)) {
    if (key === LS.favorites) {
      const items = mergeArr(s.items, l.items, (x) => normPath(x?.path), byTs('pinnedAt')).sort((a, b) => (Number(b?.pinnedAt) || 0) - (Number(a?.pinnedAt) || 0));
      return { value: JSON.stringify({ version: 1, items }), strategy: 'merge-envelope' };
    }
    if (key === LS.workspaces) {
      const items = mergeArr(s.items, l.items, (x) => normPath(x?.path) || String(x?.id || ''), byTs('addedAt'));
      const activeId = pickActive(items, l.activeId, s.activeId, (w, id) => w.id === id, (w) => w.id);
      return { value: JSON.stringify({ version: 1, activeId, items }), strategy: 'merge-envelope' };
    }
    if (key === LS.tabs) {
      const items = mergeArr(s.items, l.items, (x) => normPath(x?.path), byTs('updatedAt'));
      const activePath = pickActive(items, l.activePath, s.activePath, (t, p) => normPath(t.path) === normPath(p), (t) => t.path);
      trimTabs(items, activePath);
      return { value: JSON.stringify({ version: 1, activePath, items }), strategy: 'merge-envelope' };
    }
  }
  if (key === LS.annotations) {
    if (isObj(s) && isObj(l)) return { value: JSON.stringify(mergeObj(s, l)), strategy: 'merge-map' };
    if (Array.isArray(s) && Array.isArray(l)) {
      return { value: JSON.stringify(mergeArr(s, l, (x) => String(x?.id || JSON.stringify(x)), byTs('updatedAt'))), strategy: 'merge-list' };
    }
  }
  return null;
}

function resolveConflict(key, localVal, serverVal) {
  if (localVal === serverVal) return { value: serverVal, strategy: 'identical' };
  const merged = tryMergeStructured(key, localVal, serverVal);
  if (merged) return merged;
  if (typeof conflictResolver === 'function') {
    try {
      const c = conflictResolver({ key, localValue: localVal, serverValue: serverVal });
      if (c && typeof c === 'object' && (c.value === null || typeof c.value === 'string')) {
        return { value: c.value, strategy: String(c.strategy || 'custom') };
      }
    } catch (_) {}
  }
  return { value: serverVal, strategy: 'server-wins' };
}

function scheduleFlush() {
  if (destroyed || !serverAvailable || isAuthPerm() || flushing || retryTimer) return;
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => { flushTimer = null; flushStateSync(); }, SYNC_DEBOUNCE_MS);
}

function scheduleFlushRetry() {
  if (destroyed || !serverAvailable || permanentError || (!pendingSet.size && !pendingRemove.size)) return 0;
  clearFlushTimers();
  const delay = backoffMs(retryCount++);
  nextRetryDelayMs = delay;
  retryTimer = setTimeout(() => { retryTimer = null; if (!destroyed) flushStateSync(); }, delay);
  return delay;
}

function scheduleHydrateRetry() {
  if (destroyed || hydrated || serverAvailable || permanentError) return 0;
  if (hydrateRetryTimer || hydratingPromise) return nextHydrateDelayMs;
  const delay = backoffMs(hydrateRetryCount++);
  nextHydrateDelayMs = delay;
  hydrateRetryTimer = setTimeout(() => {
    hydrateRetryTimer = null;
    if (!destroyed && !hydrated && !serverAvailable && !permanentError) hydrateStateFromServer({ retryOnFail: true });
  }, delay);
  return delay;
}

function requeueUnoverwritten(values, remove) {
  for (const [k, v] of Object.entries(values)) if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v);
  for (const k of remove) if (!pendingSet.has(k)) pendingRemove.add(k);
}

async function recoverFromConflict(values, remove, errData) {
  const prevBaseRev = serverRevision, errRev = parseRev(errData?.revision);
  const latest = await api('/api/state');
  if (destroyed) return;
  if (!latest || !isObj(latest.values)) { const e = new Error('冲突恢复时服务端返回无效状态'); e.status = 409; throw e; }

  const latestRev = parseRev(latest.revision), remote = latest.values;
  const submitted = new Set([...Object.keys(values), ...remove]);
  const hasExplicit = Array.isArray(errData?.conflictKeys) && errData.conflictKeys.length > 0;
  const conflicts = hasExplicit ? new Set(errData.conflictKeys) : submitted;
  const advanced = hasExplicit && errRev !== null && latestRev !== null && latestRev > errRev;
  const resolvedBase = latestRev !== null ? latestRev : errRev;

  for (const key of SYNC_KEYS) {
    if (submitted.has(key) || pendingSet.has(key) || pendingRemove.has(key)) continue;
    if (hasOwn(remote, key) && typeof remote[key] === 'string' && safeGetLocal(key) !== remote[key]) {
      applyLocalSilent(key, remote[key]);
      notifyExternal(key, remote[key], resolvedBase);
    }
  }

  let hasRequeuedDisjoint = false;
  for (const [k, v] of Object.entries(values)) {
    if (!conflicts.has(k)) { if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v); hasRequeuedDisjoint = true; }
  }
  for (const k of remove) {
    if (!conflicts.has(k)) { if (!pendingSet.has(k)) pendingRemove.add(k); hasRequeuedDisjoint = true; }
  }

  for (const k of conflicts) {
    const hasLSet = hasOwn(values, k), hasLRem = remove.includes(k);
    if (!hasLSet && !hasLRem) continue;
    const hasPSet = pendingSet.has(k), hasPRem = pendingRemove.has(k), hasPending = hasPSet || hasPRem;
    const effLocal = hasPSet ? pendingSet.get(k) : (hasPRem ? null : (hasLSet ? values[k] : null));
    const serverVal = hasOwn(remote, k) && typeof remote[k] === 'string' ? remote[k] : null;

    let resolved, applyOverPending = false;
    if (hasPending) {
      if (effLocal === serverVal) { resolved = { value: serverVal, strategy: 'identical' }; applyOverPending = true; }
      else {
        const merged = tryMergeStructured(k, effLocal, serverVal);
        resolved = merged || { value: effLocal, strategy: 'local-pending' };
        applyOverPending = Boolean(merged);
      }
    } else resolved = resolveConflict(k, effLocal, serverVal);

    const entryRev = resolvedBase !== null ? resolvedBase : serverRevision;
    recordConflict({
      key: k, localValue: effLocal, serverValue: serverVal, resolvedValue: resolved.value,
      strategy: resolved.strategy, baseRevision: prevBaseRev, serverRevision: entryRev, at: Date.now(),
    });

    const mutatedByListener = hasPending
      ? (hasPSet ? pendingSet.get(k) !== effLocal : !pendingRemove.has(k))
      : (pendingSet.has(k) || pendingRemove.has(k));
    if (!mutatedByListener && (!hasPending || applyOverPending)) {
      applyLocalSilent(k, resolved.value);
      notifyExternal(k, resolved.value, entryRev);
      pendingSet.delete(k); pendingRemove.delete(k);
      if (resolved.value !== serverVal) {
        resolved.value === null ? pendingRemove.add(k) : pendingSet.set(k, resolved.value);
      }
    }
  }

  const hasUnchecked = hasRequeuedDisjoint ||
    [...pendingSet.keys(), ...pendingRemove].some((k) => !conflicts.has(k));
  if (advanced && hasUnchecked) serverRevision = errRev;
  else if (resolvedBase !== null) serverRevision = resolvedBase;
}

export async function flushStateSync(opts) {
  if (destroyed) return false;
  const keepalive = Boolean(opts?.keepalive);
  clearFlushTimers();
  if (!serverAvailable) {
    if (!hydrated && !unsupportedServer && !hydratingPromise && !hydrateRetryTimer && !permanentError && !keepalive) scheduleHydrateRetry();
    return false;
  }
  if (flushing) return (!keepalive && activeFlushPromise) ? activeFlushPromise : false;
  if (!pendingSet.size && !pendingRemove.size) return true;

  flushing = true;
  const run = (async () => {
    let conflictRetries = 0;
    try {
      while (!destroyed && serverAvailable && (pendingSet.size || pendingRemove.size)) {
        const values = Object.fromEntries(pendingSet.entries());
        const remove = Array.from(pendingRemove);
        pendingSet.clear(); pendingRemove.clear();
        const payload = serverRevision !== null ? { values, remove, baseRevision: serverRevision } : { values, remove };
        try {
          const res = await apiPost('/api/state', payload, keepalive ? { keepalive: true } : undefined);
          setRev(res?.revision);
          conflictRetries = 0;
          resetDiag();
          try { bc?.postMessage({ values, remove, revision: serverRevision }); } catch (_) {}
          if (keepalive) return true;
        } catch (err) {
          const st = errStatus(err);
          if (st === 409 && !keepalive && !destroyed && ++conflictRetries <= MAX_CONFLICT_RETRIES) {
            try { await recoverFromConflict(values, remove, err?.data); continue; }
            catch (recErr) {
              requeueUnoverwritten(values, remove);
              const rs = errStatus(recErr), rp = isPermStatus(rs);
              recordErr(rs, rp);
              if (rp) { retryCount = 0; nextRetryDelayMs = 0; clearFlushTimers(); }
              else if (!destroyed) scheduleFlushRetry();
              return false;
            }
          }
          requeueUnoverwritten(values, remove);
          const perm = isPermStatus(st);
          recordErr(st, perm);
          if (perm) { retryCount = 0; nextRetryDelayMs = 0; clearFlushTimers(); }
          else if (!destroyed && !keepalive) scheduleFlushRetry();
          return false;
        }
      }
      if (!destroyed && serverAvailable && !pendingSet.size && !pendingRemove.size) resetDiag();
      return !destroyed;
    } finally {
      flushing = false; activeFlushPromise = null;
      if (!destroyed && !keepalive && serverAvailable && !permanentError && !retryTimer && !flushTimer && (pendingSet.size || pendingRemove.size)) {
        scheduleFlush();
      }
    }
  })();
  return (activeFlushPromise = run);
}

export async function hydrateStateFromServer(opts = {}) {
  if (destroyed) return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
  if (hydrated && serverAvailable && !opts.force) {
    return { available: true, hydrated: 0, migrated: 0, alreadyHydrated: true, revision: serverRevision, reason: 'already-hydrated' };
  }
  if (hydratingPromise) return hydratingPromise;
  clearHydrateTimer();
  let shouldRetry = false;

  const run = (async () => {
    let remote;
    try { remote = await api('/api/state'); }
    catch (err) {
      serverAvailable = unsupportedServer = false;
      const st = errStatus(err), perm = isPermStatus(st);
      recordErr(st, perm);
      if (perm) { hydrateRetryCount = 0; nextHydrateDelayMs = 0; return { available: false, hydrated: 0, migrated: 0, reason: 'permanent-error', errorStatus: st }; }
      if (opts.retryOnFail && !destroyed) shouldRetry = true;
      return { available: false, hydrated: 0, migrated: 0, reason: 'request-failed', errorStatus: st };
    }
    if (destroyed) return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
    if (!remote || !isObj(remote.values)) {
      serverAvailable = false; unsupportedServer = true;
      return { available: false, hydrated: 0, migrated: 0, reason: 'invalid-response' };
    }

    serverAvailable = hydrated = true;
    unsupportedServer = false;
    hydrateRetryCount = nextHydrateDelayMs = 0;
    permanentError = lastError = null;
    setRev(remote.revision);
    clearHydrateTimer();

    const rv = remote.values, toMigrate = {}, synced = [];
    let hydratedCount = 0, migratedCount = 0, preservedDirty = 0;
    suppressPush = true;
    try {
      for (const key of SYNC_KEYS) {
        const hasR = hasOwn(rv, key) && typeof rv[key] === 'string', localVal = safeGetLocal(key);
        if (dirtyKeys.has(key)) {
          preservedDirty++;
          if (pendingRemove.has(key)) pendingSet.delete(key);
          else if (localVal !== null) { pendingRemove.delete(key); pendingSet.set(key, localVal); }
          else { pendingSet.delete(key); pendingRemove.add(key); }
          continue;
        }
        if (hasR) {
          if (localVal !== rv[key]) { try { localStorage.setItem(key, rv[key]); } catch (_) {} synced.push([key, rv[key]]); }
          hydratedCount++;
        } else if (localVal !== null) { toMigrate[key] = localVal; migratedCount++; }
      }
    } finally { suppressPush = false; }

    for (const [k, v] of synced) notifyExternal(k, v, serverRevision);
    dirtyKeys.clear();
    for (const [k, v] of Object.entries(toMigrate)) if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v);
    if (!destroyed && (pendingSet.size || pendingRemove.size)) await flushStateSync();
    return { available: true, hydrated: hydratedCount, migrated: migratedCount, preservedDirty, empty: !Object.keys(rv).length, revision: serverRevision, reason: 'ok' };
  })();

  hydratingPromise = run;
  try { return await run; }
  finally {
    if (hydratingPromise === run) hydratingPromise = null;
    if (shouldRetry && !destroyed && !hydrated && !serverAvailable && !permanentError) scheduleHydrateRetry();
  }
}

export async function recoverStateSync() {
  if (destroyed) return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
  installStateSyncBridge();
  if (hydrated && serverAvailable) {
    if (!flushing && !permanentError && (pendingSet.size || pendingRemove.size)) scheduleFlush();
    return { available: true, hydrated: 0, migrated: 0, alreadyHydrated: true, revision: serverRevision, reason: 'already-hydrated' };
  }
  if (permanentError) return { available: false, hydrated: 0, migrated: 0, reason: 'permanent-error', errorStatus: permanentError.status };
  return hydrateStateFromServer({ retryOnFail: true });
}

export function runWithoutSyncPush(fn) {
  const prev = suppressPush;
  suppressPush = true;
  try { return fn(); } finally { suppressPush = prev; }
}

export function installStateSyncBridge() {
  if (bridgeInstalled || typeof localStorage === 'undefined') return false;
  const proto = Object.getPrototypeOf(localStorage);
  const target = typeof proto?.setItem === 'function' ? proto : localStorage;
  const { setItem: origSet, removeItem: origRemove } = target;
  if (typeof origSet !== 'function' || typeof origRemove !== 'function') return false;

  const track = (k, val) => {
    if (suppressPush || destroyed || !SYNC_KEYS.has(k)) return;
    if (val === null) { pendingSet.delete(k); pendingRemove.add(k); }
    else { pendingRemove.delete(k); pendingSet.set(k, val); }
    if (!hydrated) dirtyKeys.add(k);
    if (serverAvailable) scheduleFlush();
  };
  target.setItem = function (key, value) {
    const k = String(key), v = String(value);
    try { origSet.call(this, k, v); } catch (_) {}
    track(k, v);
  };
  target.removeItem = function (key) {
    const k = String(key);
    try { origRemove.call(this, k); } catch (_) {}
    track(k, null);
  };
  if (typeof BroadcastChannel === 'function') {
    try {
      bc = new BroadcastChannel('folioprism-state-sync');
      bc.onmessage = (ev) => {
        if (destroyed || !ev?.data) return;
        const { values, remove, revision } = ev.data;
        if (parseRev(revision) !== null && (serverRevision === null || revision > serverRevision)) serverRevision = revision;
        for (const [k, v] of Object.entries(values || {})) {
          if (SYNC_KEYS.has(k) && !pendingSet.has(k) && !pendingRemove.has(k) && safeGetLocal(k) !== v) {
            applyLocalSilent(k, v); notifyExternal(k, v, serverRevision);
          }
        }
        for (const k of (remove || [])) {
          if (SYNC_KEYS.has(k) && !pendingSet.has(k) && !pendingRemove.has(k) && safeGetLocal(k) !== null) {
            applyLocalSilent(k, null); notifyExternal(k, null, serverRevision);
          }
        }
      };
    } catch (_) { bc = null; }
  }
  bridgeInstalled = true;
  return true;
}

export function destroyStateSync() {
  destroyed = true;
  clearFlushTimers();
  clearHydrateTimer();
  nextRetryDelayMs = nextHydrateDelayMs = 0;
  try { bc?.close(); } catch (_) {}
  bc = null;
}

export const isStateSyncAvailable = () => serverAvailable;
export const setStateConflictResolver = (fn) => { conflictResolver = typeof fn === 'function' ? fn : null; };
export const getStateSyncConflicts = () => conflictHistory.map((item) => Object.assign({}, item));
export const clearStateSyncConflicts = () => { conflictHistory.length = 0; };
export const getStateSyncStats = () => ({
  available: serverAvailable, hydrated, bridgeInstalled, destroyed, flushing,
  serverRevision, conflictCount, conflictHistoryLength: conflictHistory.length,
  retryCount, nextRetryDelayMs, hydrateRetryCount, nextHydrateDelayMs,
  pendingSetCount: pendingSet.size, pendingRemoveCount: pendingRemove.size, dirtyKeyCount: dirtyKeys.size,
  permanentError: permanentError ? Object.assign({}, permanentError) : null,
  lastError: lastError ? Object.assign({}, lastError) : null,
});
