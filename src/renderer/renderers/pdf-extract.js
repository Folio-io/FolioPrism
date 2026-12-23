/* ==========================================================================
   FolioPrism（棱阅）—— 本地 PDF.js 按需加载、结构化分页抽取与指纹缓存校验
   ========================================================================== */

import { actions, pdfPagesCache, pdfTextCache, PDF_TEXT_TTL } from '../core/state.js';
import { api, rawUrl } from '../core/api.js';
import { lib, grabLib } from '../core/libs.js';

const PDF_CACHE_MAX = 30;
let pdfjsLoadPromise = null;

export async function loadPdfJs() {
  if (lib.pdfjs) return lib.pdfjs;
  const preloaded = grabLib('pdfjs');
  if (preloaded) lib.pdfjs = preloaded;
  else {
    if (!pdfjsLoadPromise) {
      pdfjsLoadPromise = import('/vendor/pdf.min.mjs')
        .then((mod) => {
          const cand = mod?.getDocument ? mod : mod?.default || null;
          const ok = typeof cand?.getDocument === 'function' ? cand : null;
          if (!ok) pdfjsLoadPromise = null;
          return ok;
        })
        .catch(() => { pdfjsLoadPromise = null; return null; });
    }
    lib.pdfjs = await pdfjsLoadPromise;
  }
  if (lib.pdfjs?.GlobalWorkerOptions && !lib.pdfjs.GlobalWorkerOptions.workerSrc) {
    lib.pdfjs.GlobalWorkerOptions.workerSrc = new URL('/vendor/pdf.worker.min.mjs', location.origin).toString();
  }
  return lib.pdfjs;
}

export function buildFileSig(mtime, size) {
  const m = Number(mtime) || 0, s = Number(size) || 0;
  return m > 0 || s > 0 ? `${m}:${s}` : '';
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) ?? '');
  const low = String(name || '').toLowerCase();
  for (const k of Object.keys(headers)) if (k.toLowerCase() === low) return String(headers[k] ?? '');
  return '';
}

export function readResponseFileStamp(res) {
  if (!res?.headers) return { mtime: 0, size: 0, sig: '' };
  let mtime = parseInt(getHeader(res.headers, 'x-file-mtime'), 10);
  if (!Number.isFinite(mtime) || mtime <= 0) {
    const p = Date.parse(getHeader(res.headers, 'last-modified') || '');
    mtime = Number.isFinite(p) && p > 0 ? Math.round(p) : 0;
  }
  let size = parseInt(getHeader(res.headers, 'x-file-size') || getHeader(res.headers, 'content-length'), 10);
  if (!Number.isFinite(size) || size < 0) size = 0;
  return { mtime, size, sig: buildFileSig(mtime, size) };
}

export async function probePdfFileStamp(filePath) {
  if (!filePath) return null;
  try {
    const res = await fetch(rawUrl(filePath), { method: 'HEAD', cache: 'no-store' });
    if (!res) return null;
    if (!res.ok) return (res.status === 404 || res.status === 403) ? { missing: true, status: res.status, mtime: 0, size: 0, sig: '' } : null;
    return readResponseFileStamp(res);
  } catch (_) { return null; }
}

function setBounded(map, key, entry) {
  map.delete(key);
  map.set(key, entry);
  while (map.size > PDF_CACHE_MAX) map.delete(map.keys().next().value);
}

const isBufLike = (v) => Boolean(v && typeof v === 'object' && (v instanceof ArrayBuffer || /^\[object (?:Shared)?ArrayBuffer\]$/.test(Object.prototype.toString.call(v))));

function copyBytes(input) {
  if (!input || typeof input !== 'object') return null;
  const view = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : isBufLike(input) ? new Uint8Array(input) : null;
  if (!view) return null;
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

export async function extractPdfPagesFromBytes(inputBytes, meta = {}) {
  const layout = window.FolioPdfLayout;
  if (typeof layout?.extractPageBlocks !== 'function') return null;
  const pdfjs = await loadPdfJs();
  if (typeof pdfjs?.getDocument !== 'function') return null;
  const bytes = copyBytes(inputBytes);
  if (!bytes) return null;

  const task = pdfjs.getDocument({
    data: bytes, cMapUrl: new URL('/vendor/pdfjs-cmaps/', location.origin).toString(),
    cMapPacked: true, isEvalSupported: false, useSystemFonts: true, verbosity: 0,
  });
  const pdfDoc = await task.promise;
  const pages = [];
  try {
    for (let p = 1, total = Number(pdfDoc.numPages) || 0; p <= total; p++) {
      const page = await pdfDoc.getPage(p);
      try {
        const tc = await page.getTextContent();
        pages.push(layout.extractPageBlocks(tc?.items || [], page.getViewport({ scale: 1 }), p));
      } finally { try { page?.cleanup?.(); } catch (_) {} }
    }
  } finally {
    try { await pdfDoc?.cleanup?.(); } catch (_) {}
    try { if (pdfDoc?.destroy) await pdfDoc.destroy(); else await task?.destroy?.(); } catch (_) {}
  }

  const sample = pages.slice(0, 2).map((pg) => (pg.blocks || []).map((b) => b.text).join(' ')).join(' ').slice(0, 4000);
  const mtime = Number(meta.mtime) || 0, size = Number(meta.size) || bytes.byteLength;
  return {
    path: String(meta.path || ''), pageCount: pages.length, pages,
    lang: actions.guessDocLang?.(sample) || '', sample, source: 'pdfjs',
    mtime, size, sig: buildFileSig(mtime, size),
  };
}

export async function extractPdfPagesLocal(source, opts = {}) {
  if (isBufLike(source) || ArrayBuffer.isView(source)) {
    return extractPdfPagesFromBytes(source, { path: opts.path || '', mtime: opts.mtime || 0, size: opts.size || source.byteLength });
  }
  if (source && typeof source === 'object' && typeof source.arrayBuffer === 'function') {
    const buf = await source.arrayBuffer();
    return extractPdfPagesFromBytes(buf, { path: opts.path || source.name || '', mtime: Math.round(Number(source.lastModified) || 0), size: Number(source.size) || buf?.byteLength || 0 });
  }
  const filePath = String(source || '');
  if (!filePath || typeof window.FolioPdfLayout?.extractPageBlocks !== 'function') return null;
  const pdfjs = await loadPdfJs();
  if (typeof pdfjs?.getDocument !== 'function') return null;
  const url = rawUrl(filePath), res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, requestUrl: url });
  const stamp = readResponseFileStamp(res), buf = await res.arrayBuffer();
  return extractPdfPagesFromBytes(buf, { path: filePath, mtime: stamp.mtime, size: stamp.size || buf.byteLength });
}

async function checkRemoteCache(map, key) {
  const cached = map.get(key);
  if (!cached || Date.now() - cached.at >= PDF_TEXT_TTL) return { hit: null, stamp: null };
  const stamp = await probePdfFileStamp(key);
  if (stamp?.missing) { map.delete(key); throw Object.assign(new Error('HTTP ' + stamp.status), { status: stamp.status }); }
  if (!stamp?.sig || (cached.sig && cached.sig === stamp.sig)) return { hit: cached.data, stamp };
  return { hit: null, stamp };
}

export async function loadPdfPagesCached(filePath, opts = {}) {
  const localSource = opts.localSource || null, isLocal = Boolean(opts.isLocal || localSource);
  const cacheKey = isLocal ? 'local:' + String(filePath || '') : String(filePath || '');
  if (isLocal) {
    const expectedSig = !localSource ? '' : (isBufLike(localSource) || ArrayBuffer.isView(localSource))
      ? buildFileSig(0, localSource.byteLength)
      : buildFileSig(Math.round(Number(localSource.lastModified) || 0), Number(localSource.size) || 0);
    const cached = pdfPagesCache.get(cacheKey);
    if (cached && Date.now() - cached.at < PDF_TEXT_TTL && cached.sourceRef === localSource && (!expectedSig || !cached.sig || cached.sig === expectedSig)) {
      return cached.data;
    }
    if (!localSource) throw new Error('本地 PDF 文件句柄不可用，请重新打开该文件');
    const data = await extractPdfPagesLocal(localSource, { path: filePath });
    if (!data) throw new Error('本地 PDF 解析引擎未就绪，请刷新页面后重试');
    setBounded(pdfPagesCache, cacheKey, { data, at: Date.now(), sig: data.sig || expectedSig, sourceRef: localSource });
    return data;
  }

  let stamp = null;
  const cached = pdfPagesCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PDF_TEXT_TTL) {
    const res = await checkRemoteCache(pdfPagesCache, cacheKey);
    if (res.hit) return res.hit;
    stamp = res.stamp;
  }
  let data = null;
  if (typeof window.FolioPdfLayout?.extractPageBlocks === 'function') {
    try { data = await extractPdfPagesLocal(filePath); } catch (_) {}
  }
  if (!data && !opts.localOnly) data = await api('/api/pdf-pages', { path: filePath });
  if (!data) return null;
  setBounded(pdfPagesCache, cacheKey, { data, at: Date.now(), sig: data.sig || buildFileSig(data.mtime, data.size) || stamp?.sig || '' });
  return data;
}

export async function loadPdfTextCached(filePath) {
  const key = String(filePath || '');
  let stamp = null;
  const cached = pdfTextCache.get(key);
  if (cached && Date.now() - cached.at < PDF_TEXT_TTL) {
    const res = await checkRemoteCache(pdfTextCache, key);
    if (res.hit) return res.hit;
    stamp = res.stamp;
  }
  const data = await api('/api/pdf-text', { path: key });
  setBounded(pdfTextCache, key, { data, at: Date.now(), sig: buildFileSig(data?.mtime, data?.size) || stamp?.sig || '' });
  return data;
}
