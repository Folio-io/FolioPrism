/* ==========================================================================
   FolioPrism（棱阅）—— 本地 PDF.js 按需加载、结构化分页抽取与指纹缓存校验
   ========================================================================== */

import { actions, pdfPagesCache, pdfTextCache, PDF_TEXT_TTL } from '../core/state.js';
import { api, rawUrl } from '../core/api.js';
import { lib, grabLib } from '../core/libs.js';

const PDF_CACHE_MAX_ENTRIES = 30;
let pdfjsLoadPromise = null;

/** 按需加载本地 vendor/pdf.min.mjs，并配置本地 worker 路径 */
export async function loadPdfJs() {
  if (lib.pdfjs) return lib.pdfjs;
  const preloaded = grabLib('pdfjs');
  if (preloaded) {
    lib.pdfjs = preloaded;
  } else {
    if (!pdfjsLoadPromise) {
      pdfjsLoadPromise = (async () => {
        try {
          const mod = await import('/vendor/pdf.min.mjs');
          const cand = mod && (mod.getDocument ? mod : mod.default || null);
          const resolved = cand && typeof cand.getDocument === 'function' ? cand : null;
          if (!resolved) pdfjsLoadPromise = null;
          return resolved;
        } catch (_) {
          pdfjsLoadPromise = null;
          return null;
        }
      })();
    }
    lib.pdfjs = await pdfjsLoadPromise;
  }
  if (
    lib.pdfjs &&
    lib.pdfjs.GlobalWorkerOptions &&
    !lib.pdfjs.GlobalWorkerOptions.workerSrc
  ) {
    lib.pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      '/vendor/pdf.worker.min.mjs',
      location.origin
    ).toString();
  }
  return lib.pdfjs;
}

export function buildFileSig(mtime, size) {
  const m = Number(mtime) || 0;
  const s = Number(size) || 0;
  return m > 0 || s > 0 ? m + ':' + s : '';
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v == null ? '' : String(v);
  }
  const lower = String(name || '').toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      const v = headers[k];
      return v == null ? '' : String(v);
    }
  }
  return '';
}

export function readResponseFileStamp(res) {
  if (!res || !res.headers) return { mtime: 0, size: 0, sig: '' };
  const rawMtime = getHeaderCaseInsensitive(res.headers, 'x-file-mtime');
  let mtime = parseInt(rawMtime, 10);
  if (!Number.isFinite(mtime) || mtime <= 0) {
    const lastMod = getHeaderCaseInsensitive(res.headers, 'last-modified');
    const parsed = lastMod ? Date.parse(lastMod) : NaN;
    mtime = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
  }
  const rawSize =
    getHeaderCaseInsensitive(res.headers, 'x-file-size') ||
    getHeaderCaseInsensitive(res.headers, 'content-length');
  let size = parseInt(rawSize, 10);
  if (!Number.isFinite(size) || size < 0) size = 0;
  return { mtime, size, sig: buildFileSig(mtime, size) };
}

/** 轻量 HEAD 探测磁盘文件 mtime / size，用于在命中缓存前校验文件是否被外部覆盖 */
export async function probePdfFileStamp(filePath) {
  if (!filePath) return null;
  try {
    const res = await fetch(rawUrl(filePath), { method: 'HEAD', cache: 'no-store' });
    if (!res) return null;
    if (!res.ok) {
      if (res.status === 404 || res.status === 403) {
        return { missing: true, status: res.status, mtime: 0, size: 0, sig: '' };
      }
      return null;
    }
    return readResponseFileStamp(res);
  } catch (_) {
    return null;
  }
}

function setBoundedCache(map, key, entry) {
  map.delete(key);
  map.set(key, entry);
  while (map.size > PDF_CACHE_MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function isArrayBufferLike(v) {
  if (!v || typeof v !== 'object') return false;
  if (v instanceof ArrayBuffer) return true;
  const tag = Object.prototype.toString.call(v);
  return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
}

function toDetachedSafeUint8Array(input) {
  if (!input || typeof input !== 'object') return null;
  if (ArrayBuffer.isView(input)) {
    const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  }
  if (isArrayBufferLike(input)) {
    const view = new Uint8Array(input);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  }
  return null;
}

/** 直接从 ArrayBuffer / Uint8Array 通过本地 PDF.js 抽取结构化分页 */
export async function extractPdfPagesFromBytes(inputBytes, meta) {
  const layout = window.FolioPdfLayout;
  if (!layout || typeof layout.extractPageBlocks !== 'function') return null;
  const pdfjs = await loadPdfJs();
  if (!pdfjs || typeof pdfjs.getDocument !== 'function') return null;
  const bytes = toDetachedSafeUint8Array(inputBytes);
  if (!bytes) return null;

  const info = meta || {};
  const label = String(info.path || '');
  const mtime = Number(info.mtime) || 0;
  const size = Number(info.size) || bytes.byteLength;

  const task = pdfjs.getDocument({
    data: bytes,
    cMapUrl: new URL('/vendor/pdfjs-cmaps/', location.origin).toString(),
    cMapPacked: true,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
  });
  const pdfDoc = await task.promise;
  const pages = [];
  try {
    const total = Number(pdfDoc.numPages) || 0;
    for (let p = 1; p <= total; p++) {
      const page = await pdfDoc.getPage(p);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        pages.push(layout.extractPageBlocks(tc && tc.items ? tc.items : [], viewport, p));
      } finally {
        if (page && typeof page.cleanup === 'function') {
          try { page.cleanup(); } catch (_) {}
        }
      }
    }
  } finally {
    try {
      if (pdfDoc && typeof pdfDoc.cleanup === 'function') await pdfDoc.cleanup();
    } catch (_) {}
    try {
      if (pdfDoc && typeof pdfDoc.destroy === 'function') await pdfDoc.destroy();
      else if (task && typeof task.destroy === 'function') await task.destroy();
    } catch (_) {}
  }

  const sample = pages
    .slice(0, 2)
    .map((pg) => (pg.blocks || []).map((b) => b.text).join(' '))
    .join(' ')
    .slice(0, 4000);
  const lang = typeof actions.guessDocLang === 'function' ? actions.guessDocLang(sample) : '';

  return {
    path: label,
    pageCount: pages.length,
    pages,
    lang,
    sample,
    source: 'pdfjs',
    mtime,
    size,
    sig: buildFileSig(mtime, size),
  };
}

/**
 * 使用本地 PDF.js 与 FolioPdfLayout 抽取结构化分页，解耦后端 pdf2zh/fitz。
 * source 可为服务端路径字符串、Web 本地 File/Blob、ArrayBuffer 或 Uint8Array。
 */
export async function extractPdfPagesLocal(source, opts) {
  const o = opts || {};
  if (isArrayBufferLike(source) || ArrayBuffer.isView(source)) {
    return extractPdfPagesFromBytes(source, {
      path: o.path || '',
      mtime: o.mtime || 0,
      size: o.size || source.byteLength,
    });
  }
  if (source && typeof source === 'object' && typeof source.arrayBuffer === 'function') {
    const buf = await source.arrayBuffer();
    const mtime = Math.round(Number(source.lastModified) || 0);
    const size = Number(source.size) || (buf ? buf.byteLength : 0);
    return extractPdfPagesFromBytes(buf, {
      path: o.path || source.name || '',
      mtime,
      size,
    });
  }

  const filePath = String(source || '');
  if (!filePath) return null;
  const layout = window.FolioPdfLayout;
  if (!layout || typeof layout.extractPageBlocks !== 'function') return null;
  const pdfjs = await loadPdfJs();
  if (!pdfjs || typeof pdfjs.getDocument !== 'function') return null;

  const url = rawUrl(filePath);
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, requestUrl: url });
  }
  const stamp = readResponseFileStamp(res);
  const buf = await res.arrayBuffer();
  return extractPdfPagesFromBytes(buf, {
    path: filePath,
    mtime: stamp.mtime,
    size: stamp.size || buf.byteLength,
  });
}

function localSourceSignature(source) {
  if (!source) return '';
  if (isArrayBufferLike(source) || ArrayBuffer.isView(source)) {
    return buildFileSig(0, source.byteLength);
  }
  if (typeof source === 'object') {
    return buildFileSig(Math.round(Number(source.lastModified) || 0), Number(source.size) || 0);
  }
  return '';
}

/**
 * 统一读取 PDF 结构化分页缓存（流式阅读与全文朗读共用），
 * 命中缓存前校验文件 mtime + size 指纹，防止覆盖同名 PDF 后读到旧文本。
 */
export async function loadPdfPagesCached(filePath, opts) {
  const o = opts || {};
  const localSource = o.localSource || null;
  const isLocal = Boolean(o.isLocal || localSource);
  const cacheKey = isLocal ? 'local:' + String(filePath || '') : String(filePath || '');
  const now = Date.now();
  const cached = pdfPagesCache.get(cacheKey);

  if (isLocal) {
    const expectedSig = localSourceSignature(localSource);
    if (
      cached &&
      now - cached.at < PDF_TEXT_TTL &&
      cached.sourceRef === localSource &&
      (!expectedSig || !cached.sig || cached.sig === expectedSig)
    ) {
      return cached.data;
    }
    if (!localSource) {
      throw new Error('本地 PDF 文件句柄不可用，请重新打开该文件');
    }
    const data = await extractPdfPagesLocal(localSource, { path: filePath });
    if (!data) {
      throw new Error('本地 PDF 解析引擎未就绪，请刷新页面后重试');
    }
    const sig = data.sig || expectedSig;
    setBoundedCache(pdfPagesCache, cacheKey, { data, at: Date.now(), sig, sourceRef: localSource });
    return data;
  }

  let probedStamp = null;
  if (cached && now - cached.at < PDF_TEXT_TTL) {
    probedStamp = await probePdfFileStamp(filePath);
    if (probedStamp && probedStamp.missing) {
      pdfPagesCache.delete(cacheKey);
      throw Object.assign(new Error('HTTP ' + probedStamp.status), { status: probedStamp.status });
    }
    if (!probedStamp || !probedStamp.sig) {
      return cached.data;
    }
    if (cached.sig && cached.sig === probedStamp.sig) {
      return cached.data;
    }
  }

  let data = null;
  if (window.FolioPdfLayout && typeof window.FolioPdfLayout.extractPageBlocks === 'function') {
    try {
      data = await extractPdfPagesLocal(filePath);
    } catch (_) {
      data = null;
    }
  }
  if (!data && !o.localOnly) {
    data = await api('/api/pdf-pages', { path: filePath });
  }
  if (!data) return null;

  const sig =
    data.sig ||
    buildFileSig(data.mtime, data.size) ||
    (probedStamp && probedStamp.sig) ||
    '';
  setBoundedCache(pdfPagesCache, cacheKey, { data, at: Date.now(), sig });
  return data;
}

/** 统一读取 PDF 纯文本回退缓存（/api/pdf-text），同样校验文件 mtime + size */
export async function loadPdfTextCached(filePath) {
  const key = String(filePath || '');
  const cached = pdfTextCache.get(key);
  let probedStamp = null;
  if (cached && Date.now() - cached.at < PDF_TEXT_TTL) {
    probedStamp = await probePdfFileStamp(key);
    if (probedStamp && probedStamp.missing) {
      pdfTextCache.delete(key);
      throw Object.assign(new Error('HTTP ' + probedStamp.status), { status: probedStamp.status });
    }
    if (!probedStamp || !probedStamp.sig) {
      return cached.data;
    }
    if (cached.sig && cached.sig === probedStamp.sig) {
      return cached.data;
    }
  }

  const data = await api('/api/pdf-text', { path: key });
  const sig = buildFileSig(data && data.mtime, data && data.size) || (probedStamp && probedStamp.sig) || '';
  setBoundedCache(pdfTextCache, key, { data, at: Date.now(), sig });
  return data;
}
