/* ==========================================================================
   FolioPrism（棱阅）—— 本地 HTTP 服务请求、URL 构造与并发翻译批调度
   ========================================================================== */

export function buildUrl(pathname, params) {
  const u = new URL(pathname, location.origin);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, v);
    }
  }
  return u;
}

async function requestJson(method, pathname, { params, body, signal, keepalive } = {}) {
  const u = buildUrl(pathname, params);
  const init = method === 'GET' ? {} : {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  };
  if (signal) init.signal = signal;
  if (keepalive) init.keepalive = true;
  let res;
  try {
    res = Object.keys(init).length ? await fetch(u.toString(), init) : await fetch(u.toString());
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw Object.assign(new Error('网络请求失败：' + e.message), { requestUrl: u.toString() });
  }
  if (res.ok && typeof res.json === 'function') {
    try { return await res.json(); } catch (_) { return null; }
  }
  let data = null;
  let detail = '';
  if (typeof res.text === 'function') {
    const text = await res.text();
    detail = text;
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
  } else if (typeof res.json === 'function') {
    try { data = await res.json(); detail = JSON.stringify(data); } catch (_) {}
  }
  if (!res.ok) {
    const msg = (data && data.error) || ('HTTP ' + res.status + (method === 'GET' && detail ? ' ' + detail : ''));
    throw Object.assign(new Error(msg), { status: res.status, code: (data && data.code) || '', data, requestUrl: u.toString() });
  }
  return data;
}

export const api = (pathname, params, opts) => requestJson('GET', pathname, Object.assign({ params }, opts));
export const apiPost = (pathname, body, opts) => requestJson('POST', pathname, Object.assign({ body }, opts));
export const apiPatch = (pathname, body, opts) => requestJson('PATCH', pathname, Object.assign({ body }, opts));

export const rawUrl = (filePath) => buildUrl('/api/raw', { path: filePath }).toString();
export const assetUrl = (filePath, ref) => { const u = buildUrl('/api/asset', { file: filePath, ref }); return u.pathname + u.search; };

export async function runConcurrentTranslateBatches({
  texts, dir = '', cache, concurrency = 3, priorityCount = 0, firstBatchSize = 8, batchSize = 20,
  signal, isCancelled, onBatchDone,
}) {
  const list = Array.isArray(texts) ? texts : [];
  if (!list.length) return { done: 0, failed: 0 };
  const batches = [];
  const prioEnd = Math.min(list.length, Math.max(0, priorityCount || 0));
  for (let i = 0; i < prioEnd; i += firstBatchSize) batches.push(list.slice(i, Math.min(prioEnd, i + firstBatchSize)));
  for (let i = prioEnd; i < list.length; i += batchSize) batches.push(list.slice(i, i + batchSize));

  let cursor = 0, totalGot = 0, totalFailed = 0, firstError = null;
  const userCancelled = () => Boolean(signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled());
  const cancelled = () => Boolean(firstError) || userCancelled();
  const reqOpts = signal ? { signal } : undefined;

  async function worker() {
    while (!cancelled()) {
      const idx = cursor++;
      if (idx >= batches.length) return;
      const part = batches[idx];
      let r;
      try { r = await apiPost('/api/translate', { texts: part, dir }, reqOpts); }
      catch (e) {
        if ((e && e.name === 'AbortError') || userCancelled()) return;
        if (!firstError) firstError = e;
        return;
      }
      if (cancelled()) return;
      const trs = (r && r.translations) || [];
      let got = 0, failed = 0;
      const filledTexts = [];
      for (let j = 0; j < part.length; j++) {
        const t = part[j];
        const zh = trs[j] ? String(trs[j]).trim() : '';
        if (!zh) { failed++; continue; }
        if (zh !== t && cache) cache.set(t, zh);
        filledTexts.push(t);
        got++;
      }
      totalGot += got; totalFailed += failed;
      if (typeof onBatchDone === 'function') onBatchDone({ part, filledTexts, got, failed });
    }
  }

  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), batches.length) }, worker));
  if (firstError && !userCancelled()) throw firstError;
  return { done: totalGot, failed: totalFailed };
}
