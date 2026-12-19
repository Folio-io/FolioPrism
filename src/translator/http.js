'use strict';

/** 翻译模块底层 HTTP 与并发工具（基于 Node 内置 fetch，自动连接池与压缩解码） */

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
};
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function doFetch(url, method, headers, body, opts, extra) {
  const tSig = AbortSignal.timeout(opts?.timeout || 30000);
  const signal = opts?.signal ? AbortSignal.any([tSig, opts.signal]) : tSig;
  const init = { method, headers, signal, ...extra };
  if (body && method !== 'GET' && method !== 'HEAD') init.body = body;
  try { return await fetch(url, init); }
  catch (e) { throw tSig.aborted && !opts?.signal?.aborted ? new Error('请求超时') : e; }
}

async function request(urlStr, opts = {}) {
  const res = await doFetch(urlStr, String(opts.method || 'GET').toUpperCase(), { ...DEFAULT_HEADERS, ...(opts.headers || {}) }, opts.body, opts);
  const text = await res.text();
  if (res.status >= 400) throw Object.assign(new Error(`HTTP ${res.status} ${text.slice(0, 200)}`), { status: res.status });
  return text;
}

async function requestRetry(urlStr, opts, times) {
  const n = times || 3;
  let lastErr;
  for (let i = 0; i < n; i++) {
    try { return await request(urlStr, opts); }
    catch (e) {
      lastErr = e;
      if (e?.status === 400 || e?.status === 401 || e?.status === 403 || opts?.signal?.aborted) break;
      if (i + 1 < n) await sleep(500 * (i + 1));
    }
  }
  throw lastErr;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let i; (i = idx++) < items.length;) out[i] = await fn(items[i], i);
  }));
  return out;
}

/** 跟随重定向并累计 Cookie（Bing 常从 www.bing.com 302 至 cn.bing.com） */
async function requestFull(urlStr, opts = {}) {
  const headers = { ...(opts.headers || {}) }, jar = [headers.Cookie || headers.cookie].filter(Boolean).map(String);
  delete headers.Cookie; delete headers.cookie;
  let url = urlStr, method = String(opts.method || 'GET').toUpperCase(), body = opts.body;
  for (let depth = 0; ; depth++) {
    const res = await doFetch(url, method, jar.length ? { ...headers, Cookie: jar.join('; ') } : headers, body, opts, { redirect: 'manual' });
    const setCookies = res.headers.getSetCookie?.() || [];
    for (const c of setCookies) { const p = String(c).split(';')[0].trim(); if (p) jar.push(p); }
    const loc = res.headers.get('location');
    if (depth < 5 && loc && REDIRECTS.has(res.status)) {
      let nextUrl = ''; try { nextUrl = new URL(loc, url).toString(); } catch (_) {}
      if (nextUrl) {
        res.body?.cancel?.().catch(() => {});
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
          method = 'GET'; body = '';
          for (const k of Object.keys(headers)) if (/^content-(?:length|type)$/i.test(k)) delete headers[k];
        }
        url = nextUrl; continue;
      }
    }
    const outHeaders = Object.fromEntries(res.headers.entries());
    if (setCookies.length) outHeaders['set-cookie'] = setCookies;
    return { status: res.status, headers: outHeaders, body: await res.text(), url, cookies: jar };
  }
}

module.exports = { request, sleep, requestRetry, mapLimit, requestFull };
