/* ==========================================================================
   FolioPrism（棱阅）—— 本地 HTTP 服务请求与 URL 构造
   ========================================================================== */

export function buildUrl(pathname, params) {
  const u = new URL(pathname, location.origin);
  if (params) {
    Object.keys(params).forEach((k) => {
      if (params[k] !== undefined && params[k] !== null) u.searchParams.set(k, params[k]);
    });
  }
  return u;
}

export async function api(pathname, params, opts) {
  const u = buildUrl(pathname, params);
  const fetchOpts = opts && opts.signal ? { signal: opts.signal } : undefined;
  let res;
  try {
    res = fetchOpts ? await fetch(u.toString(), fetchOpts) : await fetch(u.toString());
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    const err = new Error('网络请求失败：' + e.message);
    err.requestUrl = u.toString();
    throw err;
  }
  if (!res.ok) {
    let data = null;
    let detail = '';
    try {
      data = await res.json();
      detail = JSON.stringify(data);
    } catch (_) { /* ignore */ }
    const err = new Error(
      (data && data.error) ? data.error : ('HTTP ' + res.status + (detail ? ' ' + detail : ''))
    );
    err.status = res.status;
    err.code = (data && data.code) || '';
    err.data = data;
    err.requestUrl = u.toString();
    throw err;
  }
  return res.json();
}

export async function apiPost(pathname, body, opts) {
  const u = buildUrl(pathname);
  const fetchOpts = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  };
  if (opts && opts.signal) fetchOpts.signal = opts.signal;
  let res;
  try {
    res = await fetch(u.toString(), fetchOpts);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    const err = new Error('网络请求失败：' + e.message);
    err.requestUrl = u.toString();
    throw err;
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  if (!res.ok) {
    const err = new Error((data && data.error) || 'HTTP ' + res.status);
    err.status = res.status;
    err.data = data;
    err.requestUrl = u.toString();
    throw err;
  }
  return data;
}

export function rawUrl(filePath) {
  return buildUrl('/api/raw', { path: filePath }).toString();
}

/** 图片/视频解析：把 Markdown 里的相对路径交给服务端翻译成磁盘绝对路径 */
export function assetUrl(filePath, ref) {
  const u = buildUrl('/api/asset', { file: filePath, ref: ref });
  return u.pathname + u.search;
}

/**
 * 并发批次翻译调度器（供正文双语与 PDF 流式逐页翻译复用）：
 * 前段高优先级文本拆为小批（默认 8 句）快速出字，其余按 20 句并发管线推进。
 */
export async function runConcurrentTranslateBatches({
  texts,
  dir = '',
  cache,
  concurrency = 3,
  priorityCount = 0,
  firstBatchSize = 8,
  batchSize = 20,
  signal,
  isCancelled,
  onBatchDone,
}) {
  const list = Array.isArray(texts) ? texts : [];
  if (!list.length) return { done: 0, failed: 0 };

  const batches = [];
  const prioEnd = Math.min(list.length, Math.max(0, priorityCount || 0));
  for (let i = 0; i < prioEnd; i += firstBatchSize) {
    batches.push(list.slice(i, Math.min(prioEnd, i + firstBatchSize)));
  }
  for (let i = prioEnd; i < list.length; i += batchSize) {
    batches.push(list.slice(i, i + batchSize));
  }

  let cursor = 0;
  let totalGot = 0;
  let totalFailed = 0;
  let firstError = null;
  const userCancelled = () => Boolean(signal && signal.aborted) || (typeof isCancelled === 'function' && isCancelled());
  const cancelled = () => Boolean(firstError) || userCancelled();
  const reqOpts = signal ? { signal } : undefined;

  async function worker() {
    while (!cancelled()) {
      const idx = cursor++;
      if (idx >= batches.length) return;
      const part = batches[idx];
      let r;
      try {
        r = await apiPost('/api/translate', { texts: part, dir }, reqOpts);
      } catch (e) {
        if ((e && e.name === 'AbortError') || userCancelled()) return;
        if (!firstError) firstError = e;
        return;
      }
      if (cancelled()) return;
      const trs = (r && r.translations) || [];
      let got = 0;
      let failed = 0;
      const filledTexts = [];
      for (let j = 0; j < part.length; j++) {
        const t = part[j];
        const zh = trs[j] ? String(trs[j]).trim() : '';
        if (!zh) {
          failed++;
          continue;
        }
        // 译文和原文相同通常意味着服务端没翻（纯数字/公式），不算失败
        if (zh !== t && cache) cache.set(t, zh);
        filledTexts.push(t);
        got++;
      }
      totalGot += got;
      totalFailed += failed;
      if (typeof onBatchDone === 'function') {
        onBatchDone({ part, filledTexts, got, failed });
      }
    }
  }

  const workers = [];
  const count = Math.min(Math.max(1, concurrency), batches.length);
  for (let w = 0; w < count; w++) workers.push(worker());
  await Promise.all(workers);
  if (firstError && !userCancelled()) throw firstError;
  return { done: totalGot, failed: totalFailed };
}
