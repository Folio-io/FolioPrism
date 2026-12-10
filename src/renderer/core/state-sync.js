/* ==========================================================================
   FolioPrism（棱阅）—— 统一本地状态同步桥（核心底座层）
   将 21 个 localStorage 状态键透明镜像至服务端 /api/state（APP_DIR/state.json），
   消除端口漂移或 Electron/Web 切换导致的同源隔离状态丢失；无后端时优雅降级。
   ========================================================================== */

import { LS } from './state.js';
import { api, apiPost } from './api.js';

const SYNC_DEBOUNCE_MS = 400;
const SYNC_KEYS = new Set(Object.values(LS));

let bridgeInstalled = false;
let serverAvailable = false;
let suppressPush = false;
let flushTimer = null;
const pendingSet = new Map();
const pendingRemove = new Set();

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

function scheduleFlush() {
  if (!serverAvailable) return;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushStateSync();
  }, SYNC_DEBOUNCE_MS);
}

export async function flushStateSync(opts) {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!serverAvailable) {
    pendingSet.clear();
    pendingRemove.clear();
    return false;
  }
  if (!pendingSet.size && !pendingRemove.size) return true;

  const values = {};
  for (const [k, v] of pendingSet.entries()) values[k] = v;
  const remove = Array.from(pendingRemove);
  pendingSet.clear();
  pendingRemove.clear();

  const payload = { values, remove };
  const keepalive = Boolean(opts && opts.keepalive);

  try {
    if (keepalive && typeof fetch === 'function') {
      const res = await fetch('/api/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      });
      if (res && res.ok === false) throw new Error('HTTP ' + res.status);
      return true;
    }
    await apiPost('/api/state', payload);
    return true;
  } catch (_) {
    // 发送失败：把仍未被后续写入覆盖的键放回队列，等下一次防抖重试，
    // 避免一次网络抖动就永久丢掉尚未落盘的界面状态。
    for (const [k, v] of Object.entries(values)) {
      if (!pendingSet.has(k) && !pendingRemove.has(k)) pendingSet.set(k, v);
    }
    for (const k of remove) {
      if (!pendingSet.has(k)) pendingRemove.add(k);
    }
    return false;
  }
}

/**
 * 启动期双向水合与一次性无损迁移：
 *   1. 拉取服务端 state.json
 *   2. 服务端已有的键回填至 localStorage（确保新端口/换浏览器立即可见）
 *   3. 仅存在于旧 localStorage 的键自动一次性上传迁移至服务端
 */
export async function hydrateStateFromServer() {
  let remote;
  try {
    remote = await api('/api/state');
  } catch (_) {
    serverAvailable = false;
    return { available: false, hydrated: 0, migrated: 0 };
  }

  if (!remote || typeof remote !== 'object' || !remote.values || typeof remote.values !== 'object') {
    serverAvailable = false;
    return { available: false, hydrated: 0, migrated: 0 };
  }

  serverAvailable = true;
  const remoteValues = remote.values;
  const toMigrate = {};
  let hydrated = 0;
  let migrated = 0;

  suppressPush = true;
  try {
    for (const key of SYNC_KEYS) {
      const hasRemote = Object.prototype.hasOwnProperty.call(remoteValues, key) && typeof remoteValues[key] === 'string';
      const localVal = safeGetLocal(key);
      if (hasRemote) {
        if (localVal !== remoteValues[key]) {
          try { localStorage.setItem(key, remoteValues[key]); } catch (_) { /* ignore */ }
        }
        hydrated++;
      } else if (localVal !== null) {
        toMigrate[key] = localVal;
        migrated++;
      }
    }
  } finally {
    suppressPush = false;
  }

  if (migrated > 0) {
    try {
      await apiPost('/api/state', { values: toMigrate });
    } catch (_) { /* ignore migration retry next time */ }
  }

  return { available: true, hydrated, migrated };
}

/**
 * 安装透明同步桥：拦截 LS 白名单键的 localStorage 写入/删除，防抖批量同步至服务端。
 * 无需改造 tabs / workspace / nav / media 等现有模块的 localStorage 调用。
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
    if (!suppressPush && serverAvailable && SYNC_KEYS.has(k)) {
      pendingRemove.delete(k);
      pendingSet.set(k, v);
      scheduleFlush();
    }
  };

  target.removeItem = function patchedRemoveItem(key) {
    const k = String(key);
    try { origRemove.call(this, k); } catch (_) { /* ignore */ }
    if (!suppressPush && serverAvailable && SYNC_KEYS.has(k)) {
      pendingSet.delete(k);
      pendingRemove.add(k);
      scheduleFlush();
    }
  };

  bridgeInstalled = true;
  return true;
}

export function isStateSyncAvailable() {
  return serverAvailable;
}

export function getStateSyncStats() {
  return {
    available: serverAvailable,
    bridgeInstalled,
    pendingSetCount: pendingSet.size,
    pendingRemoveCount: pendingRemove.size,
  };
}
