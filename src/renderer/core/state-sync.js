/* ==========================================================================
   FolioPrism（棱阅）—— 统一本地状态同步桥（核心底座层）
   将 21 个 localStorage 状态键透明镜像至服务端 /api/state（APP_DIR/state.json），
   消除端口漂移或 Electron/Web 切换导致的同源隔离状态丢失；支持指数退避重试、
   in-flight 重入锁、永久错误识别、启动水合失败恢复、脏键保护，以及基于
   baseRevision 与 HTTP 409 的客户端并发冲突闭环（异键自动合并 + 同键保留双方数据）。
   ========================================================================== */

import { LS } from './state.js';
import { api, apiPost, buildUrl } from './api.js';

const SYNC_DEBOUNCE_MS = 400;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 16000;
const MAX_CONFLICT_RETRIES = 3;
const MAX_CONFLICT_HISTORY = 50;
const MAX_MERGED_TABS = 20;
const PERMANENT_HTTP_STATUS = new Set([400, 401, 403, 413]);
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SYNC_KEYS = new Set(Object.values(LS));

let bridgeInstalled = false;
let destroyed = false;
let serverAvailable = false;
let hydrated = false;
let suppressPush = false;

let flushTimer = null;
let retryTimer = null;
let hydrateRetryTimer = null;

let flushing = false;
let activeFlushPromise = null;
let hydratingPromise = null;

let retryCount = 0;
let nextRetryDelayMs = 0;
let hydrateRetryCount = 0;
let nextHydrateDelayMs = 0;

let serverRevision = null;
let conflictCount = 0;
const conflictHistory = [];
let conflictResolver = null;

let permanentError = null;
let lastError = null;
let unsupportedServer = false;

const pendingSet = new Map();
const pendingRemove = new Set();
const dirtyKeys = new Set();

const computeBackoffDelay = (attempt) => Math.min(RETRY_BASE_MS * Math.pow(2, Math.min(Math.max(0, attempt), 10)), RETRY_MAX_MS);
const isPermanentStatus = (status) => PERMANENT_HTTP_STATUS.has(status);
const isAuthPermanentError = () => Boolean(permanentError && (permanentError.status === 401 || permanentError.status === 403));
const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const pickByTimestamp = (field) => (s, l) => ((Number(s && s[field]) || 0) > (Number(l && l[field]) || 0) ? s : l);

function safeGetLocal(key) {
  try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key); }
  catch (_) { return null; }
}

function safeSetLocalRaw(storage, origSet, key, value) {
  try { origSet.call(storage, key, String(value)); } catch (_) { /* ignore */ }
}

function applyLocalValueSilent(key, value) {
  if (typeof localStorage === 'undefined') return;
  const prev = suppressPush;
  suppressPush = true;
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  } catch (_) { /* ignore */ }
  finally { suppressPush = prev; }
}

function dispatchSyncEvent(name, detail) {
  try {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    const payload = Object.assign({}, detail);
    const ev = typeof CustomEvent === 'function' ? new CustomEvent(name, { detail: payload }) : { type: name, detail: payload };
    window.dispatchEvent(ev);
  } catch (_) { /* ignore */ }
}

const notifyExternalStateSync = (key, value, revision) => dispatchSyncEvent('folioprism:state-external-sync', { key, value, revision });

function parseRevision(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function updateServerRevision(raw) {
  const n = parseRevision(raw);
  if (n !== null) serverRevision = n;
}

function normPathKey(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(s)) {
    const sl = s.replace(/\\/g, '/').replace(/\/+/g, '/');
    return (sl.length === 2 ? sl + '/' : (sl.length > 3 ? sl.replace(/\/+$/, '') : sl)).toLowerCase();
  }
  if (/^\\\\/.test(s)) return ('//' + s.slice(2).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '')).toLowerCase();
  if (s.startsWith('//')) return '//' + s.slice(2).replace(/\/+/g, '/').replace(/\/+$/, '');
  const c = s.replace(/\/+/g, '/');
  return c.length > 1 ? c.replace(/\/+$/, '') : c;
}

function extractErrorStatus(err) {
  const st = err && Number(err.status);
  return Number.isInteger(st) && st >= 100 && st <= 599 ? st : 0;
}

function recordDiagnosticError(status, permanent) {
  const entry = { status: status || 0, permanent: Boolean(permanent), at: Date.now() };
  lastError = entry;
  if (permanent) permanentError = entry;
}

function resetFlushDiagnostics() {
  retryCount = 0;
  nextRetryDelayMs = 0;
  permanentError = null;
  lastError = null;
}

function recordConflictEntry(entry) {
  conflictCount += 1;
  conflictHistory.push(entry);
  if (conflictHistory.length > MAX_CONFLICT_HISTORY) conflictHistory.splice(0, conflictHistory.length - MAX_CONFLICT_HISTORY);
  dispatchSyncEvent('folioprism:state-conflict', entry);
}

function tryParseJson(raw) {
  if (typeof raw !== 'string') return undefined;
  try { return JSON.parse(raw); } catch (_) { return undefined; }
}

function mergePlainObject(serverObj, localObj, pickVal) {
  const out = {};
  for (const k of Object.keys(serverObj)) if (!UNSAFE_OBJECT_KEYS.has(k)) out[k] = serverObj[k];
  for (const k of Object.keys(localObj)) {
    if (UNSAFE_OBJECT_KEYS.has(k)) continue;
    out[k] = hasOwn(out, k) && pickVal ? pickVal(out[k], localObj[k]) : localObj[k];
  }
  return out;
}

function mergeArrayByKey(serverArr, localArr, getKey, pickItem) {
  const map = new Map();
  for (const item of serverArr) {
    const k = getKey(item);
    if (k) map.set(k, item);
  }
  for (const item of localArr) {
    const k = getKey(item);
    if (!k) continue;
    map.set(k, map.has(k) ? pickItem(map.get(k), item) : item);
  }
  return Array.from(map.values());
}

function pickValidActive(items, localCand, serverCand, matchFn, getFallback) {
  if (localCand && items.some((x) => x && matchFn(x, localCand))) return localCand;
  if (serverCand && items.some((x) => x && matchFn(x, serverCand))) return serverCand;
  return (items[0] && getFallback(items[0])) || '';
}

function trimMergedTabs(items, activePath) {
  const activeKey = normPathKey(activePath);
  while (items.length > MAX_MERGED_TABS) {
    let evictIdx = -1;
    let oldestAt = Infinity;
    for (let i = 0; i < items.length; i++) {
      if (activeKey && normPathKey(items[i] && items[i].path) === activeKey) continue;
      const ts = Number(items[i] && items[i].updatedAt) || 0;
      if (ts < oldestAt) { oldestAt = ts; evictIdx = i; }
    }
    items.splice(evictIdx >= 0 ? evictIdx : 0, 1);
  }
}

function tryMergeStructuredKey(key, localVal, serverVal) {
  if (typeof localVal !== 'string' || typeof serverVal !== 'string') return null;
  const lParsed = tryParseJson(localVal);
  const sParsed = tryParseJson(serverVal);
  if (lParsed === undefined || sParsed === undefined) return null;

  if (key === LS.scroll || key === LS.video) {
    if (!isPlainObject(sParsed) || !isPlainObject(lParsed)) return null;
    const picker = key === LS.video ? pickByTimestamp('at') : null;
    return { value: JSON.stringify(mergePlainObject(sParsed, lParsed, picker)), strategy: 'merge-map' };
  }
  if (key === LS.continueFiles && Array.isArray(sParsed) && Array.isArray(lParsed)) {
    const merged = mergeArrayByKey(sParsed, lParsed, (x) => normPathKey(x && x.path), pickByTimestamp('at'));
    merged.sort((a, b) => (Number(b && b.at) || 0) - (Number(a && a.at) || 0));
    return { value: JSON.stringify(merged), strategy: 'merge-list' };
  }
  if (key === LS.vocab && Array.isArray(sParsed) && Array.isArray(lParsed)) {
    const merged = mergeArrayByKey(
      sParsed, lParsed,
      (x) => String(x && x.word != null ? x.word : '').replace(/\s+/g, ' ').trim().toLowerCase(),
      pickByTimestamp('updatedAt')
    );
    return { value: JSON.stringify(merged), strategy: 'merge-list' };
  }
  if (isPlainObject(sParsed) && isPlainObject(lParsed) && Array.isArray(sParsed.items) && Array.isArray(lParsed.items)) {
    if (key === LS.favorites) {
      const items = mergeArrayByKey(sParsed.items, lParsed.items, (x) => normPathKey(x && x.path), pickByTimestamp('pinnedAt'));
      items.sort((a, b) => (Number(b && b.pinnedAt) || 0) - (Number(a && a.pinnedAt) || 0));
      return { value: JSON.stringify({ version: 1, items }), strategy: 'merge-envelope' };
    }
    if (key === LS.workspaces) {
      const items = mergeArrayByKey(sParsed.items, lParsed.items, (x) => normPathKey(x && x.path) || String((x && x.id) || ''), pickByTimestamp('addedAt'));
      const activeId = pickValidActive(items, lParsed.activeId, sParsed.activeId, (w, id) => w.id === id, (w) => w.id);
      return { value: JSON.stringify({ version: 1, activeId, items }), strategy: 'merge-envelope' };
    }
    if (key === LS.tabs) {
      const items = mergeArrayByKey(sParsed.items, lParsed.items, (x) => normPathKey(x && x.path), pickByTimestamp('updatedAt'));
      const activePath = pickValidActive(items, lParsed.activePath, sParsed.activePath, (t, p) => normPathKey(t.path) === normPathKey(p), (t) => t.path);
      trimMergedTabs(items, activePath);
      return { value: JSON.stringify({ version: 1, activePath, items }), strategy: 'merge-envelope' };
    }
  }
  if (key === LS.annotations) {
    if (isPlainObject(sParsed) && isPlainObject(lParsed)) {
      return { value: JSON.stringify(mergePlainObject(sParsed, lParsed)), strategy: 'merge-map' };
    }
    if (Array.isArray(sParsed) && Array.isArray(lParsed)) {
      const items = mergeArrayByKey(sParsed, lParsed, (x) => String((x && x.id) || JSON.stringify(x)), pickByTimestamp('updatedAt'));
      return { value: JSON.stringify(items), strategy: 'merge-list' };
    }
  }
  return null;
}

function resolveConflictingKey(key, localVal, serverVal) {
  if (localVal === serverVal) return { value: serverVal, strategy: 'identical' };
  const structured = tryMergeStructuredKey(key, localVal, serverVal);
  if (structured) return structured;
  if (typeof conflictResolver === 'function') {
    try {
      const custom = conflictResolver({ key, localValue: localVal, serverValue: serverVal });
      if (custom && typeof custom === 'object' && (custom.value === null || typeof custom.value === 'string')) {
        return { value: custom.value, strategy: String(custom.strategy || 'custom') };
      }
    } catch (_) { /* ignore resolver errors and fall back to server-wins */ }
  }
  return { value: serverVal, strategy: 'server-wins' };
}

function clearFlushTimers() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
}

function clearHydrateRetryTimer() {
  if (hydrateRetryTimer) { clearTimeout(hydrateRetryTimer); hydrateRetryTimer = null; }
}

function scheduleFlush() {
  if (destroyed || !serverAvailable || isAuthPermanentError() || flushing || retryTimer) return;
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  flushTimer = setTimeout(() => { flushTimer = null; flushStateSync(); }, SYNC_DEBOUNCE_MS);
}

function scheduleFlushRetry() {
  if (destroyed || !serverAvailable || permanentError || (!pendingSet.size && !pendingRemove.size)) return 0;
  clearFlushTimers();
  const delay = computeBackoffDelay(retryCount);
  retryCount += 1;
  nextRetryDelayMs = delay;
  retryTimer = setTimeout(() => { retryTimer = null; if (!destroyed) flushStateSync(); }, delay);
  return delay;
}

function scheduleHydrateRetry() {
  if (destroyed || hydrated || serverAvailable || permanentError) return 0;
  if (hydrateRetryTimer || hydratingPromise) return nextHydrateDelayMs;
  const delay = computeBackoffDelay(hydrateRetryCount);
  hydrateRetryCount += 1;
  nextHydrateDelayMs = delay;
  hydrateRetryTimer = setTimeout(() => {
    hydrateRetryTimer = null;
    if (!destroyed && !hydrated && !serverAvailable && !permanentError) hydrateStateFromServer({ retryOnFail: true });
  }, delay);
  return delay;
}

async function sendStatePayload(payload, keepalive) {
  if (keepalive && typeof fetch === 'function') {
    const res = await fetch(buildUrl('/api/state').toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    });
    let data = null;
    if (res && typeof res.text === 'function') {
      try { const text = await res.text(); data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    } else if (res && typeof res.json === 'function') {
      try { data = await res.json(); } catch (_) { data = null; }
    }
    if (res && res.ok === false) {
      const err = new Error((data && data.error) || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data || { ok: true };
  }
  return apiPost('/api/state', payload);
}

function requeueUnoverwritten(values, remove) {
  for (const [k, v] of Object.entries(values)) {
    if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v);
  }
  for (const k of remove) {
    if (!pendingSet.has(k)) pendingRemove.add(k);
  }
}

/**
 * 收到 HTTP 409 冲突后的恢复闭环：
 *   1. 重新读取服务端最新状态与 revision
 *   2. 未冲突键保留并随安全 baseRevision 重新提交，实现自动合并
 *   3. 同键冲突执行结构化并集合并或策略解决，并保留双方快照至冲突记录
 */
async function recoverFromConflict(values, remove, errData) {
  const prevBaseRev = serverRevision;
  const errRev = parseRevision(errData && errData.revision);
  const latest = await api('/api/state');
  if (destroyed) return;
  if (!latest || !isPlainObject(latest.values)) {
    const err = new Error('冲突恢复时服务端返回无效状态');
    err.status = 409;
    throw err;
  }

  const latestRev = parseRevision(latest.revision);
  const remoteValues = latest.values;
  const submittedKeys = new Set([...Object.keys(values), ...remove]);
  const hasExplicitConflicts = Array.isArray(errData && errData.conflictKeys) && errData.conflictKeys.length > 0;
  const conflictKeySet = hasExplicitConflicts ? new Set(errData.conflictKeys) : submittedKeys;
  const advancedDuringRecover = hasExplicitConflicts && errRev !== null && latestRev !== null && latestRev > errRev;
  const resolvedBaseRev = latestRev !== null ? latestRev : errRev;

  // 同步服务端上未参与本次提交且本地未脏的键，避免本窗口持有过时视图
  for (const key of SYNC_KEYS) {
    if (submittedKeys.has(key) || pendingSet.has(key) || pendingRemove.has(key)) continue;
    if (hasOwn(remoteValues, key) && typeof remoteValues[key] === 'string' && safeGetLocal(key) !== remoteValues[key]) {
      applyLocalValueSilent(key, remoteValues[key]);
      notifyExternalStateSync(key, remoteValues[key], resolvedBaseRev);
    }
  }

  // 1) 未冲突键直接重新入队，等待携带安全 baseRevision 自动合并
  let hasRequeuedDisjoint = false;
  for (const [k, v] of Object.entries(values)) {
    if (!conflictKeySet.has(k)) {
      if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v);
      hasRequeuedDisjoint = true;
    }
  }
  for (const k of remove) {
    if (!conflictKeySet.has(k)) {
      if (!pendingSet.has(k)) pendingRemove.add(k);
      hasRequeuedDisjoint = true;
    }
  }

  // 2) 同键冲突：执行合并/策略解决，在途新写入同步纳入结构化合并，避免丢失服务端增量
  for (const k of conflictKeySet) {
    const hasLocalSet = hasOwn(values, k);
    const hasLocalRemove = remove.includes(k);
    if (!hasLocalSet && !hasLocalRemove) continue;

    const hasPendingSet = pendingSet.has(k);
    const hasPendingRemove = pendingRemove.has(k);
    const hasPendingMutation = hasPendingSet || hasPendingRemove;
    const effectiveLocalVal = hasPendingSet ? pendingSet.get(k) : (hasPendingRemove ? null : (hasLocalSet ? values[k] : null));
    const serverVal = hasOwn(remoteValues, k) && typeof remoteValues[k] === 'string' ? remoteValues[k] : null;

    let resolved;
    let applyMergedOverPending = false;
    if (hasPendingMutation) {
      if (effectiveLocalVal === serverVal) {
        resolved = { value: serverVal, strategy: 'identical' };
        applyMergedOverPending = true;
      } else {
        const mergedPending = tryMergeStructuredKey(k, effectiveLocalVal, serverVal);
        if (mergedPending) { resolved = mergedPending; applyMergedOverPending = true; }
        else resolved = { value: effectiveLocalVal, strategy: 'local-pending' };
      }
    } else {
      resolved = resolveConflictingKey(k, effectiveLocalVal, serverVal);
    }

    const entryRev = resolvedBaseRev !== null ? resolvedBaseRev : serverRevision;
    recordConflictEntry({
      key: k,
      localValue: effectiveLocalVal,
      serverValue: serverVal,
      resolvedValue: resolved.value,
      strategy: resolved.strategy,
      baseRevision: prevBaseRev,
      serverRevision: entryRev,
      at: Date.now(),
    });

    const changedByListener = hasPendingMutation
      ? (hasPendingSet ? pendingSet.get(k) !== effectiveLocalVal : !pendingRemove.has(k))
      : (pendingSet.has(k) || pendingRemove.has(k));

    if (!changedByListener && (!hasPendingMutation || applyMergedOverPending)) {
      applyLocalValueSilent(k, resolved.value);
      notifyExternalStateSync(k, resolved.value, entryRev);
      pendingSet.delete(k);
      pendingRemove.delete(k);
      if (resolved.value !== serverVal) {
        if (resolved.value === null) pendingRemove.add(k);
        else pendingSet.set(k, resolved.value);
      }
    }
  }

  // 若 409 与 GET 之间服务端又推进且存在未按 latestRev 校验的待提交键，暂以 errRev 重提让服务端精准校验
  const hasUncheckedPending =
    hasRequeuedDisjoint ||
    Array.from(pendingSet.keys()).some((k) => !conflictKeySet.has(k)) ||
    Array.from(pendingRemove).some((k) => !conflictKeySet.has(k));

  if (advancedDuringRecover && hasUncheckedPending) serverRevision = errRev;
  else if (resolvedBaseRev !== null) serverRevision = resolvedBaseRev;
}

export async function flushStateSync(opts) {
  if (destroyed) return false;
  const keepalive = Boolean(opts && opts.keepalive);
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
      while (!destroyed && serverAvailable && (pendingSet.size > 0 || pendingRemove.size > 0)) {
        const values = {};
        for (const [k, v] of pendingSet.entries()) values[k] = v;
        const remove = Array.from(pendingRemove);
        pendingSet.clear();
        pendingRemove.clear();

        const payload = { values, remove };
        if (serverRevision !== null) payload.baseRevision = serverRevision;

        try {
          const res = await sendStatePayload(payload, keepalive);
          updateServerRevision(res && res.revision);
          conflictRetries = 0;
          resetFlushDiagnostics();
          if (keepalive) return true;
        } catch (err) {
          const status = extractErrorStatus(err);
          if (status === 409 && !keepalive && !destroyed) {
            conflictRetries += 1;
            if (conflictRetries <= MAX_CONFLICT_RETRIES) {
              try {
                await recoverFromConflict(values, remove, err && err.data);
                continue;
              } catch (recoverErr) {
                requeueUnoverwritten(values, remove);
                const rStatus = extractErrorStatus(recoverErr);
                const rPerm = isPermanentStatus(rStatus);
                recordDiagnosticError(rStatus, rPerm);
                if (rPerm) { retryCount = 0; nextRetryDelayMs = 0; clearFlushTimers(); }
                else if (!destroyed) scheduleFlushRetry();
                return false;
              }
            }
          }

          requeueUnoverwritten(values, remove);
          const permanent = isPermanentStatus(status);
          recordDiagnosticError(status, permanent);
          if (permanent) { retryCount = 0; nextRetryDelayMs = 0; clearFlushTimers(); }
          else if (!destroyed && !keepalive) scheduleFlushRetry();
          return false;
        }
      }
      if (!destroyed && serverAvailable && pendingSet.size === 0 && pendingRemove.size === 0) resetFlushDiagnostics();
      return !destroyed;
    } finally {
      flushing = false;
      activeFlushPromise = null;
      if (!destroyed && !keepalive && serverAvailable && !permanentError && !retryTimer && !flushTimer && (pendingSet.size > 0 || pendingRemove.size > 0)) {
        scheduleFlush();
      }
    }
  })();

  activeFlushPromise = run;
  return run;
}

/**
 * 启动期双向水合与一次性无损迁移：
 *   1. 拉取服务端 state.json，记录服务端 revision，并区分请求失败与合法空对象 { values: {} }
 *   2. 首次水合完成前本地已写入的脏键（dirtyKeys）以本地值为准并排队上传
 *   3. 未脏键由远端回填至 localStorage；仅存在于本地的旧键迁移至服务端
 */
export async function hydrateStateFromServer(opts) {
  if (destroyed) return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
  const o = opts || {};
  if (hydrated && serverAvailable && !o.force) {
    return { available: true, hydrated: 0, migrated: 0, alreadyHydrated: true, revision: serverRevision, reason: 'already-hydrated' };
  }
  if (hydratingPromise) return hydratingPromise;

  const retryOnFail = Boolean(o.retryOnFail);
  clearHydrateRetryTimer();
  let shouldScheduleRetry = false;

  const run = (async () => {
    let remote;
    try {
      remote = await api('/api/state');
    } catch (err) {
      serverAvailable = false;
      unsupportedServer = false;
      const status = extractErrorStatus(err);
      const permanent = isPermanentStatus(status);
      recordDiagnosticError(status, permanent);
      if (permanent) {
        hydrateRetryCount = 0;
        nextHydrateDelayMs = 0;
        return { available: false, hydrated: 0, migrated: 0, reason: 'permanent-error', errorStatus: status };
      }
      if (retryOnFail && !destroyed) shouldScheduleRetry = true;
      return { available: false, hydrated: 0, migrated: 0, reason: 'request-failed', errorStatus: status };
    }

    if (destroyed) return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
    if (!remote || !isPlainObject(remote.values)) {
      serverAvailable = false;
      unsupportedServer = true;
      return { available: false, hydrated: 0, migrated: 0, reason: 'invalid-response' };
    }

    serverAvailable = true;
    unsupportedServer = false;
    hydrated = true;
    hydrateRetryCount = 0;
    nextHydrateDelayMs = 0;
    permanentError = null;
    lastError = null;
    updateServerRevision(remote.revision);
    clearHydrateRetryTimer();

    const remoteValues = remote.values;
    const isEmptyRemote = Object.keys(remoteValues).length === 0;
    const toMigrate = {};
    const externalSynced = [];
    let hydratedCount = 0;
    let migratedCount = 0;
    let preservedDirtyCount = 0;

    suppressPush = true;
    try {
      for (const key of SYNC_KEYS) {
        const hasRemote = hasOwn(remoteValues, key) && typeof remoteValues[key] === 'string';
        const localVal = safeGetLocal(key);

        if (dirtyKeys.has(key)) {
          preservedDirtyCount++;
          if (pendingRemove.has(key)) {
            pendingSet.delete(key);
          } else if (localVal !== null) {
            pendingRemove.delete(key);
            pendingSet.set(key, localVal);
          } else {
            pendingSet.delete(key);
            pendingRemove.add(key);
          }
          continue;
        }

        if (hasRemote) {
          if (localVal !== remoteValues[key]) {
            try { localStorage.setItem(key, remoteValues[key]); } catch (_) { /* ignore */ }
            externalSynced.push([key, remoteValues[key]]);
          }
          hydratedCount++;
        } else if (localVal !== null) {
          toMigrate[key] = localVal;
          migratedCount++;
        }
      }
    } finally {
      suppressPush = false;
    }

    for (const [k, v] of externalSynced) notifyExternalStateSync(k, v, serverRevision);
    dirtyKeys.clear();
    for (const [k, v] of Object.entries(toMigrate)) {
      if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v);
    }
    if (!destroyed && (pendingSet.size > 0 || pendingRemove.size > 0)) await flushStateSync();

    return {
      available: true,
      hydrated: hydratedCount,
      migrated: migratedCount,
      preservedDirty: preservedDirtyCount,
      empty: isEmptyRemote,
      revision: serverRevision,
      reason: 'ok',
    };
  })();

  hydratingPromise = run;
  try { return await run; }
  finally {
    if (hydratingPromise === run) hydratingPromise = null;
    if (shouldScheduleRetry && !destroyed && !hydrated && !serverAvailable && !permanentError) scheduleHydrateRetry();
  }
}

export async function recoverStateSync() {
  if (destroyed) return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
  installStateSyncBridge();
  if (hydrated && serverAvailable) {
    if (!flushing && !permanentError && (pendingSet.size > 0 || pendingRemove.size > 0)) scheduleFlush();
    return { available: true, hydrated: 0, migrated: 0, alreadyHydrated: true, revision: serverRevision, reason: 'already-hydrated' };
  }
  if (permanentError) {
    return { available: false, hydrated: 0, migrated: 0, reason: 'permanent-error', errorStatus: permanentError.status };
  }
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
  const target = proto && typeof proto.setItem === 'function' ? proto : localStorage;
  const origSet = target.setItem;
  const origRemove = target.removeItem;
  if (typeof origSet !== 'function' || typeof origRemove !== 'function') return false;

  target.setItem = function patchedSetItem(key, value) {
    const k = String(key);
    const v = String(value);
    safeSetLocalRaw(this, origSet, k, v);
    if (!suppressPush && !destroyed && SYNC_KEYS.has(k)) {
      pendingRemove.delete(k);
      pendingSet.set(k, v);
      if (!hydrated) dirtyKeys.add(k);
      if (serverAvailable) scheduleFlush();
    }
  };

  target.removeItem = function patchedRemoveItem(key) {
    const k = String(key);
    try { origRemove.call(this, k); } catch (_) { /* ignore */ }
    if (!suppressPush && !destroyed && SYNC_KEYS.has(k)) {
      pendingSet.delete(k);
      pendingRemove.add(k);
      if (!hydrated) dirtyKeys.add(k);
      if (serverAvailable) scheduleFlush();
    }
  };

  bridgeInstalled = true;
  return true;
}

export function destroyStateSync() {
  destroyed = true;
  clearFlushTimers();
  clearHydrateRetryTimer();
  nextRetryDelayMs = 0;
  nextHydrateDelayMs = 0;
}

export const isStateSyncAvailable = () => serverAvailable;
export const setStateConflictResolver = (fn) => { conflictResolver = typeof fn === 'function' ? fn : null; };
export const getStateSyncConflicts = () => conflictHistory.map((item) => Object.assign({}, item));
export const clearStateSyncConflicts = () => { conflictHistory.length = 0; };

export function getStateSyncStats() {
  return {
    available: serverAvailable,
    hydrated,
    bridgeInstalled,
    destroyed,
    flushing,
    serverRevision,
    conflictCount,
    conflictHistoryLength: conflictHistory.length,
    retryCount,
    nextRetryDelayMs,
    hydrateRetryCount,
    nextHydrateDelayMs,
    pendingSetCount: pendingSet.size,
    pendingRemoveCount: pendingRemove.size,
    dirtyKeyCount: dirtyKeys.size,
    permanentError: permanentError ? Object.assign({}, permanentError) : null,
    lastError: lastError ? Object.assign({}, lastError) : null,
  };
}
