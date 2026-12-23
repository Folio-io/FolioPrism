/* ==========================================================================
   FolioPrism（棱阅）—— 本地 PDF.js 按页懒解析、算子/字体采集、目录提取与指纹缓存
   ========================================================================== */

import { actions, pdfPagesCache, pdfTextCache, PDF_TEXT_TTL } from '../core/state.js';
import { api, rawUrl } from '../core/api.js';
import { lib, grabLib } from '../core/libs.js';

const PDF_CACHE_MAX = 30;
const PDF_BYTES_CACHE_MAX = 4;
const PDF_BYTES_MAX_SINGLE = 32 * 1024 * 1024;
const PDF_BYTES_MAX_TOTAL = 64 * 1024 * 1024;
const pdfBytesCache = new Map();
let pdfBytesTotal = 0;
let pdfjsLoadPromise = null;

function putPdfBytesCache(key, entry) {
  if (!key || !entry?.bytes || entry.bytes.byteLength > PDF_BYTES_MAX_SINGLE) return;
  const old = pdfBytesCache.get(key);
  if (old) { pdfBytesTotal = Math.max(0, pdfBytesTotal - old.bytes.byteLength); pdfBytesCache.delete(key); }
  while ((pdfBytesCache.size >= PDF_BYTES_CACHE_MAX || pdfBytesTotal + entry.bytes.byteLength > PDF_BYTES_MAX_TOTAL) && pdfBytesCache.size > 0) {
    const firstKey = pdfBytesCache.keys().next().value;
    const dropped = pdfBytesCache.get(firstKey);
    if (dropped) pdfBytesTotal = Math.max(0, pdfBytesTotal - dropped.bytes.byteLength);
    pdfBytesCache.delete(firstKey);
  }
  pdfBytesCache.set(key, entry);
  pdfBytesTotal += entry.bytes.byteLength;
}

function evictPdfBytesCache(key) {
  const old = pdfBytesCache.get(key);
  if (!old) return;
  pdfBytesTotal = Math.max(0, pdfBytesTotal - old.bytes.byteLength);
  pdfBytesCache.delete(key);
}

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

/** 从 page.commonObjs 收集字体真实名称与粗斜体/等宽/Type3 元数据 */
function collectPageFonts(page, tc) {
  const fonts = Object.create(null);
  const objs = page?.commonObjs;
  if (!objs || typeof objs.has !== 'function' || typeof objs.get !== 'function') return fonts;
  const seen = new Set();
  if (tc?.styles) for (const k of Object.keys(tc.styles)) seen.add(k);
  for (const it of tc?.items || []) if (it?.fontName) seen.add(it.fontName);
  for (const fk of seen) {
    try {
      if (!objs.has(fk)) continue;
      const f = objs.get(fk);
      if (f && typeof f === 'object') {
        fonts[fk] = {
          name: f.name || '', loadedName: f.loadedName || '',
          bold: Boolean(f.bold), italic: Boolean(f.italic), black: Boolean(f.black),
          fallbackName: f.fallbackName || '', isType3Font: Boolean(f.isType3Font),
        };
      }
    } catch (_) {}
  }
  return fonts;
}

/** 单页结构化抽取：并行获取文本流 + 绘图算子流 + 字体元数据并运行版面引擎 */
export async function extractSinglePageLayout(page, pdfjs, pageNum) {
  const layout = window.FolioPdfLayout;
  if (typeof layout?.extractPageBlocks !== 'function') return null;
  const vp = page.getViewport({ scale: 1 });
  const hasOps = typeof page.getOperatorList === 'function' && typeof layout.extractPageGraphics === 'function';
  const [tc, opList] = await Promise.all([
    page.getTextContent({ includeMarkedContent: true }),
    hasOps ? page.getOperatorList().catch(() => null) : Promise.resolve(null),
  ]);
  const fonts = collectPageFonts(page, tc);
  const graphics = opList ? layout.extractPageGraphics(opList, vp, pdfjs?.OPS) : undefined;
  return layout.extractPageBlocks(tc?.items || [], vp, pageNum, { styles: tc?.styles || null, fonts, graphics });
}

async function resolveOutlinePage(pdfDoc, dest) {
  try {
    let ref = dest;
    if (typeof ref === 'string' && typeof pdfDoc.getDestination === 'function') ref = await pdfDoc.getDestination(ref);
    if (Array.isArray(ref) && ref[0] && typeof pdfDoc.getPageIndex === 'function') {
      const idx = await pdfDoc.getPageIndex(ref[0]);
      return Number.isFinite(idx) && idx >= 0 ? idx + 1 : 0;
    }
  } catch (_) {}
  return 0;
}

async function normalizeOutlineNodes(pdfDoc, nodes, depth = 0) {
  if (!Array.isArray(nodes) || !nodes.length || depth > 5) return [];
  const out = [];
  for (const n of nodes) {
    const title = String(n?.title || '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const page = n.dest ? await resolveOutlinePage(pdfDoc, n.dest) : 0;
    const items = Array.isArray(n.items) && n.items.length ? await normalizeOutlineNodes(pdfDoc, n.items, depth + 1) : [];
    out.push({ title, page, items });
  }
  return out;
}

async function readSourceBytes(source, opts = {}) {
  if (isBufLike(source) || ArrayBuffer.isView(source)) {
    return { bytes: copyBytes(source), path: String(opts.path || ''), mtime: Number(opts.mtime) || 0, size: Number(opts.size) || source.byteLength };
  }
  if (source && typeof source === 'object' && typeof source.arrayBuffer === 'function') {
    const buf = await source.arrayBuffer();
    return { bytes: copyBytes(buf), path: String(opts.path || source.name || ''), mtime: Math.round(Number(source.lastModified) || 0), size: Number(source.size) || buf?.byteLength || 0 };
  }
  const filePath = String(source || '');
  if (!filePath) return null;
  const cached = pdfBytesCache.get(filePath);
  if (cached && Date.now() - cached.at < PDF_TEXT_TTL) {
    const stamp = await probePdfFileStamp(filePath);
    if (stamp?.missing) {
      evictPdfBytesCache(filePath);
      pdfPagesCache.delete(filePath);
      throw Object.assign(new Error('HTTP ' + stamp.status), { status: stamp.status });
    }
    if (!stamp?.sig || (cached.sig && cached.sig === stamp.sig)) {
      cached.at = Date.now();
      return { bytes: copyBytes(cached.bytes), path: filePath, mtime: cached.mtime, size: cached.size };
    }
    evictPdfBytesCache(filePath);
    pdfPagesCache.delete(filePath);
  }
  const url = rawUrl(filePath), res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, requestUrl: url });
  const stamp = readResponseFileStamp(res), buf = await res.arrayBuffer(), raw = copyBytes(buf);
  const size = stamp.size || raw.byteLength, sig = buildFileSig(stamp.mtime, size);
  putPdfBytesCache(filePath, { bytes: raw, path: filePath, mtime: stamp.mtime, size, sig, at: Date.now() });
  return { bytes: copyBytes(raw), path: filePath, mtime: stamp.mtime, size };
}

/** 打开按页懒解析 PDF 文档会话（供原生视口、流式视图与后台预解析共享同一 pdfDoc） */
export async function openPdfSession(source, opts = {}) {
  const layout = window.FolioPdfLayout;
  if (typeof layout?.extractPageBlocks !== 'function') return null;
  const pdfjs = await loadPdfJs();
  if (typeof pdfjs?.getDocument !== 'function') return null;
  const loaded = await readSourceBytes(source, opts);
  if (!loaded?.bytes) return null;

  const origin = typeof location !== 'undefined' && location?.origin ? location.origin : 'http://127.0.0.1';
  const task = pdfjs.getDocument({
    data: loaded.bytes,
    cMapUrl: new URL('/vendor/pdfjs-cmaps/', origin).toString(),
    cMapPacked: true,
    standardFontDataUrl: new URL('/vendor/pdfjs-standard-fonts/', origin).toString(),
    wasmUrl: new URL('/vendor/pdfjs-wasm/', origin).toString(),
    fontExtraProperties: true,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
  });
  const pdfDoc = await task.promise;
  const numPages = Number(pdfDoc.numPages) || 0;
  const pageLayoutCache = new Map();
  const pageInflight = new Map();
  let outlineCache = null, outlinePromise = null, disposed = false, docAnalyzed = false;

  async function getPageLayout(pageNum, { keepPage = false } = {}) {
    const p = Math.floor(Number(pageNum) || 0);
    if (disposed || p < 1 || p > numPages) return null;
    if (pageLayoutCache.has(p)) return pageLayoutCache.get(p);
    if (pageInflight.has(p)) return pageInflight.get(p);
    const job = (async () => {
      const page = await pdfDoc.getPage(p);
      try {
        const res = await extractSinglePageLayout(page, pdfjs, p);
        if (!disposed && res) pageLayoutCache.set(p, res);
        return res;
      } finally {
        if (!keepPage) try { page?.cleanup?.(); } catch (_) {}
      }
    })();
    pageInflight.set(p, job);
    try { return await job; } finally { if (pageInflight.get(p) === job) pageInflight.delete(p); }
  }

  async function getPagesRange(startPage, endPage, { concurrency = 3, signal } = {}) {
    const s = Math.max(1, Math.floor(Number(startPage) || 1));
    const e = Math.min(numPages, Math.floor(Number(endPage) || s));
    const nums = [];
    for (let p = s; p <= e; p++) nums.push(p);
    let cursor = 0;
    const worker = async () => {
      while (!disposed && !signal?.aborted) {
        const idx = cursor++;
        if (idx >= nums.length) return;
        await getPageLayout(nums[idx]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), nums.length) }, worker));
    return nums.map((p) => pageLayoutCache.get(p)).filter(Boolean);
  }

  async function getOutline() {
    if (outlineCache) return outlineCache;
    if (disposed || typeof pdfDoc.getOutline !== 'function') return [];
    if (!outlinePromise) {
      outlinePromise = pdfDoc.getOutline()
        .then((raw) => (raw ? normalizeOutlineNodes(pdfDoc, raw) : []))
        .then((res) => { outlineCache = res; return res; })
        .catch(() => []);
    }
    return outlinePromise;
  }

  async function extractAllPages({ concurrency = 3, onProgress, signal } = {}) {
    let done = 0;
    const nums = Array.from({ length: numPages }, (_, i) => i + 1);
    let cursor = 0;
    const worker = async () => {
      while (!disposed && !signal?.aborted) {
        const idx = cursor++;
        if (idx >= nums.length) return;
        await getPageLayout(nums[idx]);
        done++;
        if (typeof onProgress === 'function') onProgress(done, numPages);
      }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), nums.length) }, worker));
    if (disposed || signal?.aborted) return null;
    const pages = nums.map((p) => pageLayoutCache.get(p)).filter(Boolean);
    if (!docAnalyzed && typeof layout.analyzeDocumentLayout === 'function') {
      layout.analyzeDocumentLayout(pages);
      docAnalyzed = true;
    }
    const sample = pages.slice(0, 2).map((pg) => (pg.blocks || []).map((b) => b.text).join(' ')).join(' ').slice(0, 4000);
    return {
      path: loaded.path, pageCount: pages.length, pages,
      lang: actions.guessDocLang?.(sample) || '', sample, source: 'pdfjs',
      mtime: loaded.mtime, size: loaded.size, sig: buildFileSig(loaded.mtime, loaded.size),
    };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    pageLayoutCache.clear();
    pageInflight.clear();
    try { await pdfDoc?.cleanup?.(); } catch (_) {}
    try { if (pdfDoc?.destroy) await pdfDoc.destroy(); else await task?.destroy?.(); } catch (_) {}
  }

  return {
    path: loaded.path, numPages, pdfDoc, pdfjs,
    mtime: loaded.mtime, size: loaded.size, sig: buildFileSig(loaded.mtime, loaded.size),
    getPage: (p) => (disposed ? Promise.resolve(null) : pdfDoc.getPage(p)),
    getCachedPageLayout: (p) => pageLayoutCache.get(p) || null,
    getPageLayout, getPagesRange, getOutline, extractAllPages, dispose,
    get disposed() { return disposed; },
  };
}

export async function extractPdfPagesFromBytes(inputBytes, meta = {}) {
  const session = await openPdfSession(inputBytes, meta);
  if (!session) return null;
  try { return await session.extractAllPages({ concurrency: 3 }); }
  finally { await session.dispose(); }
}

export async function extractPdfPagesLocal(source, opts = {}) {
  const session = await openPdfSession(source, opts);
  if (!session) return null;
  try { return await session.extractAllPages({ concurrency: 3 }); }
  finally { await session.dispose(); }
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
  const liveSession = opts.session && !opts.session.disposed ? opts.session : null;
  const cacheKey = isLocal ? 'local:' + String(filePath || '') : String(filePath || '');
  if (isLocal) {
    const expectedSig = liveSession?.sig || (!localSource ? '' : (isBufLike(localSource) || ArrayBuffer.isView(localSource))
      ? buildFileSig(0, localSource.byteLength)
      : buildFileSig(Math.round(Number(localSource.lastModified) || 0), Number(localSource.size) || 0));
    const cached = pdfPagesCache.get(cacheKey);
    if (cached && Date.now() - cached.at < PDF_TEXT_TTL && cached.sourceRef === localSource && (!expectedSig || !cached.sig || cached.sig === expectedSig)) {
      return cached.data;
    }
    if (!liveSession && !localSource) throw new Error('本地 PDF 文件句柄不可用，请重新打开该文件');
    const data = liveSession
      ? await liveSession.extractAllPages({ concurrency: 3 })
      : (opts.skipLocalPdfJs ? null : await extractPdfPagesLocal(localSource, { path: filePath }));
    if (!data) throw new Error('本地 PDF 解析引擎未就绪，请刷新页面后重试');
    setBounded(pdfPagesCache, cacheKey, { data, at: Date.now(), sig: data.sig || expectedSig, sourceRef: localSource });
    return data;
  }

  let stamp = null;
  const cached = pdfPagesCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PDF_TEXT_TTL) {
    if (liveSession) {
      if (!liveSession.sig || (cached.sig && cached.sig === liveSession.sig)) return cached.data;
    } else {
      const res = await checkRemoteCache(pdfPagesCache, cacheKey);
      if (res.hit) return res.hit;
      stamp = res.stamp;
    }
  }
  let data = null;
  if (liveSession) {
    try { data = await liveSession.extractAllPages({ concurrency: 3 }); } catch (_) {}
  } else if (!opts.skipLocalPdfJs && typeof window.FolioPdfLayout?.extractPageBlocks === 'function') {
    try { data = await extractPdfPagesLocal(filePath); } catch (_) {}
  }
  if (!data && !opts.localOnly) data = await api('/api/pdf-pages', { path: filePath });
  if (!data) return null;
  setBounded(pdfPagesCache, cacheKey, { data, at: Date.now(), sig: data.sig || buildFileSig(data.mtime, data.size) || liveSession?.sig || stamp?.sig || '' });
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
