/* ==========================================================================
   FolioPrism（棱阅）—— 统一本地状态同步桥（核心底座层）
   将 21 个 localStorage 状态键透明镜像至服务端 /api/state（APP_DIR/state.json），
   消除端口漂移或 Electron/Web 切换导致的同源隔离状态丢失；支持指数退避重试、
   in-flight 重入锁、永久错误识别、启动水合失败恢复与脏键保护。
   ========================================================================== */

import { LS } from './state.js';
import { api, apiPost, buildUrl } from './api.js';

const SYNC_DEBOUNCE_MS = 400;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 16000;
const PERMANENT_HTTP_STATUS = new Set([400, 401, 403, 413]);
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

let permanentError = null;
let lastError = null;
let unsupportedServer = false;

const pendingSet = new Map();
const pendingRemove = new Set();
const dirtyKeys = new Set();

function safeGetLocal(key) {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch (_) {
    return null;
  }
}

function safeSetLocalRaw(storage, origSet, key, value) {
  try {
    origSet.call(storage, key, String(value));
  } catch (_) { /* ignore */ }
}

function computeBackoffDelay(attempt) {
  const exp = Math.min(Math.max(0, attempt), 10);
  return Math.min(RETRY_BASE_MS * Math.pow(2, exp), RETRY_MAX_MS);
}

function extractErrorStatus(err) {
  const st = err && Number(err.status);
  return Number.isInteger(st) && st >= 100 && st <= 599 ? st : 0;
}

function isPermanentStatus(status) {
  return PERMANENT_HTTP_STATUS.has(status);
}

function recordDiagnosticError(status, permanent) {
  const entry = {
    status: status || 0,
    permanent: Boolean(permanent),
    at: Date.now(),
  };
  lastError = entry;
  if (permanent) permanentError = entry;
}

function clearFlushTimer() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function clearHydrateRetryTimer() {
  if (hydrateRetryTimer) {
    clearTimeout(hydrateRetryTimer);
    hydrateRetryTimer = null;
  }
}

function clearFlushTimers() {
  clearFlushTimer();
  clearRetryTimer();
}

function isAuthPermanentError() {
  return Boolean(permanentError && (permanentError.status === 401 || permanentError.status === 403));
}

function scheduleFlush() {
  if (destroyed || !serverAvailable || isAuthPermanentError()) return;
  if (flushing || retryTimer) return;
  clearFlushTimer();
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushStateSync();
  }, SYNC_DEBOUNCE_MS);
}

function scheduleFlushRetry() {
  if (destroyed || !serverAvailable || permanentError) return 0;
  if (!pendingSet.size && !pendingRemove.size) return 0;
  clearFlushTimers();
  const delay = computeBackoffDelay(retryCount);
  retryCount += 1;
  nextRetryDelayMs = delay;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (destroyed) return;
    flushStateSync();
  }, delay);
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
    if (destroyed || hydrated || serverAvailable || permanentError) return;
    hydrateStateFromServer({ retryOnFail: true });
  }, delay);
  return delay;
}

async function sendStatePayload(payload, keepalive) {
  if (keepalive && typeof fetch === 'function') {
    const url = buildUrl('/api/state').toString();
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    });
    if (res && res.ok === false) {
      const err = new Error('HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return true;
  }
  await apiPost('/api/state', payload);
  return true;
}

function requeueUnoverwritten(values, remove) {
  for (const [k, v] of Object.entries(values)) {
    if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v);
  }
  for (const k of remove) {
    if (!pendingSet.has(k)) pendingRemove.add(k);
  }
}

export async function flushStateSync(opts) {
  if (destroyed) return false;
  const keepalive = Boolean(opts && opts.keepalive);
  clearFlushTimers();

  if (!serverAvailable) {
    // 服务端暂不可用时保留 pendingSet / pendingRemove，不丢弃待同步变更
    if (!hydrated && !unsupportedServer && !hydratingPromise && !hydrateRetryTimer && !permanentError && !keepalive) {
      scheduleHydrateRetry();
    }
    return false;
  }

  if (flushing) {
    if (!keepalive && activeFlushPromise) return activeFlushPromise;
    return false;
  }

  if (!pendingSet.size && !pendingRemove.size) return true;

  flushing = true;
  const run = (async () => {
    try {
      while (!destroyed && serverAvailable && (pendingSet.size > 0 || pendingRemove.size > 0)) {
        const values = {};
        for (const [k, v] of pendingSet.entries()) values[k] = v;
        const remove = Array.from(pendingRemove);
        pendingSet.clear();
        pendingRemove.clear();

        try {
          await sendStatePayload({ values, remove }, keepalive);
          retryCount = 0;
          nextRetryDelayMs = 0;
          permanentError = null;
          lastError = null;
          if (keepalive) return true;
        } catch (err) {
          requeueUnoverwritten(values, remove);
          const status = extractErrorStatus(err);
          const permanent = isPermanentStatus(status);
          recordDiagnosticError(status, permanent);
          if (permanent) {
            retryCount = 0;
            nextRetryDelayMs = 0;
            clearFlushTimers();
          } else if (!destroyed && !keepalive) {
            scheduleFlushRetry();
          }
          return false;
        }
      }
      return !destroyed;
    } finally {
      flushing = false;
      activeFlushPromise = null;
      // 若在途结束时仍有残留且未处于永久错误/销毁/已安排退避状态，补触发下一轮
      if (
        !destroyed &&
        !keepalive &&
        serverAvailable &&
        !permanentError &&
        !retryTimer &&
        !flushTimer &&
        (pendingSet.size > 0 || pendingRemove.size > 0)
      ) {
        scheduleFlush();
      }
    }
  })();

  activeFlushPromise = run;
  return run;
}

/**
 * 启动期双向水合与一次性无损迁移：
 *   1. 拉取服务端 state.json，明确区分请求失败与合法空对象 { values: {} }
 *   2. 首次水合完成前本地已写入的脏键（dirtyKeys）以本地值为准并排队上传
 *   3. 未脏键由远端回填至 localStorage；仅存在于本地的旧键迁移至服务端
 */
export async function hydrateStateFromServer(opts) {
  if (destroyed) {
    return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
  }
  const o = opts || {};
  if (hydrated && serverAvailable && !o.force) {
    return { available: true, hydrated: 0, migrated: 0, alreadyHydrated: true, reason: 'already-hydrated' };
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
        return {
          available: false,
          hydrated: 0,
          migrated: 0,
          reason: 'permanent-error',
          errorStatus: status,
        };
      }
      if (retryOnFail && !destroyed) shouldScheduleRetry = true;
      return {
        available: false,
        hydrated: 0,
        migrated: 0,
        reason: 'request-failed',
        errorStatus: status,
      };
    }

    if (destroyed) {
      return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
    }

    if (
      !remote ||
      typeof remote !== 'object' ||
      !remote.values ||
      typeof remote.values !== 'object' ||
      Array.isArray(remote.values)
    ) {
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
    clearHydrateRetryTimer();

    const remoteValues = remote.values;
    const isEmptyRemote = Object.keys(remoteValues).length === 0;
    const toMigrate = {};
    let hydratedCount = 0;
    let migratedCount = 0;
    let preservedDirtyCount = 0;

    suppressPush = true;
    try {
      for (const key of SYNC_KEYS) {
        const hasRemote =
          Object.prototype.hasOwnProperty.call(remoteValues, key) &&
          typeof remoteValues[key] === 'string';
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

    dirtyKeys.clear();

    for (const [k, v] of Object.entries(toMigrate)) {
      if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v);
    }

    if (!destroyed && (pendingSet.size > 0 || pendingRemove.size > 0)) {
      await flushStateSync();
    }

    return {
      available: true,
      hydrated: hydratedCount,
      migrated: migratedCount,
      preservedDirty: preservedDirtyCount,
      empty: isEmptyRemote,
      reason: 'ok',
    };
  })();

  hydratingPromise = run;
  try {
    return await run;
  } finally {
    if (hydratingPromise === run) hydratingPromise = null;
    if (shouldScheduleRetry && !destroyed && !hydrated && !serverAvailable && !permanentError) {
      scheduleHydrateRetry();
    }
  }
}

/**
 * 幂等恢复入口：首轮水合失败后在 /api/config 成功或外部触发时补水合，
 * 若服务端仍暂不可用则进入有上限的指数退避重连，避免单次失败导致整个会话停用同步。
 */
export async function recoverStateSync() {
  if (destroyed) {
    return { available: false, hydrated: 0, migrated: 0, reason: 'destroyed' };
  }
  installStateSyncBridge();
  if (hydrated && serverAvailable) {
    if (!flushing && !permanentError && (pendingSet.size > 0 || pendingRemove.size > 0)) {
      scheduleFlush();
    }
    return { available: true, hydrated: 0, migrated: 0, alreadyHydrated: true, reason: 'already-hydrated' };
  }
  if (permanentError) {
    return {
      available: false,
      hydrated: 0,
      migrated: 0,
      reason: 'permanent-error',
      errorStatus: permanentError.status,
    };
  }
  return hydrateStateFromServer({ retryOnFail: true });
}

/**
 * 在初始化默认偏好等非用户写入期间临时抑制同步与脏键标记，避免覆盖远端状态。
 */
export function runWithoutSyncPush(fn) {
  const prev = suppressPush;
  suppressPush = true;
  try {
    return fn();
  } finally {
    suppressPush = prev;
  }
}

/**
 * 安装透明同步桥：拦截 LS 白名单键的 localStorage 写入/删除，防抖批量同步至服务端。
 * 保持幂等，绝不重复包装 localStorage。
 */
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

/**
 * 清理所有防抖/退避定时器并停止后续网络请求（供 beforeunload 与测试卸载调用）。
 */
export function destroyStateSync() {
  destroyed = true;
  clearFlushTimers();
  clearHydrateRetryTimer();
  nextRetryDelayMs = 0;
  nextHydrateDelayMs = 0;
}

export function isStateSyncAvailable() {
  return serverAvailable;
}

export function getStateSyncStats() {
  return {
    available: serverAvailable,
    hydrated,
    bridgeInstalled,
    destroyed,
    flushing,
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
