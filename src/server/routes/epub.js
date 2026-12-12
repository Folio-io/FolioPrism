'use strict';

/**
 * 轻量原生 EPUB 阅读服务端路由：/api/epub/meta、/api/epub/chapter、/api/epub/resource
 * 依赖零第三方库的 src/server/zip.js，按 mtime:size 自动失效缓存。
 */

const fs = require('node:fs');
const path = require('node:path');
const { sendJson } = require('../http_utils');
const { openZipArchive, normalizeZipEntryPath, resolveZipRelativePath } = require('../zip');

const MAX_CACHED_BOOKS = 8;
const bookCache = new Map();

const RESOURCE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  css: 'text/css; charset=utf-8',
};

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseAttrs(tagStr) {
  const attrs = Object.create(null);
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tagStr)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] != null ? m[2] : m[3]);
  }
  return attrs;
}

function parseEpubArchive(filePath) {
  const st = fs.statSync(filePath);
  const cacheKey = `${filePath}|${Math.trunc(st.mtimeMs)}:${st.size}`;
  if (bookCache.has(cacheKey)) return bookCache.get(cacheKey);

  // 清除同一文件的旧版本缓存（热重载/外部替换时立即失效）
  for (const k of Array.from(bookCache.keys())) {
    if (k.startsWith(filePath + '|')) bookCache.delete(k);
  }

  const zip = openZipArchive(filePath);
  const containerXml = zip.readEntryText('META-INF/container.xml', 256 * 1024);
  if (!containerXml) throw new Error('无效 EPUB：缺少 META-INF/container.xml');

  const rootMatch = containerXml.match(/<rootfile\b[^>]*full-path\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  const opfPath = normalizeZipEntryPath((rootMatch && (rootMatch[1] || rootMatch[2])) || '');
  if (!opfPath) throw new Error('无效 EPUB：无法定位 OPF 清单路径');

  const opfXml = zip.readEntryText(opfPath, 2 * 1024 * 1024);
  if (!opfXml) throw new Error('无效 EPUB：无法读取 OPF 清单');

  const titleMatch = opfXml.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i);
  const authorMatch = opfXml.match(/<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i);
  const title = decodeXmlEntities((titleMatch && titleMatch[1]) || path.basename(filePath, '.epub')).trim();
  const author = decodeXmlEntities((authorMatch && authorMatch[1]) || '').trim();

  const manifest = new Map();
  let navHref = '';
  let ncxHref = '';
  const itemRe = /<item\b([^>]*)\/?>/gi;
  let im;
  while ((im = itemRe.exec(opfXml)) !== null) {
    const a = parseAttrs(im[1]);
    if (!a.id || !a.href) continue;
    const fullHref = resolveZipRelativePath(opfPath, a.href);
    if (!fullHref) continue;
    manifest.set(a.id, { id: a.id, href: fullHref, mediaType: a['media-type'] || '', properties: a.properties || '' });
    if (/\bnav\b/i.test(a.properties || '')) navHref = fullHref;
    if (/dtbncx/i.test(a['media-type'] || '')) ncxHref = fullHref;
  }

  // 解析章节标题映射（优先 EPUB3 nav.xhtml，其次 EPUB2 toc.ncx）
  const tocTitles = new Map();
  if (navHref) {
    const navXml = zip.readEntryText(navHref, 1024 * 1024) || '';
    const aRe = /<a\b[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi;
    let am;
    while ((am = aRe.exec(navXml)) !== null) {
      const target = resolveZipRelativePath(navHref, am[1] || am[2]);
      const label = decodeXmlEntities(am[3].replace(/<[^>]+>/g, '')).trim();
      if (target && label && !tocTitles.has(target)) tocTitles.set(target, label);
    }
  } else if (ncxHref) {
    const ncxXml = zip.readEntryText(ncxHref, 1024 * 1024) || '';
    const npRe = /<navPoint\b[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
    let nm;
    while ((nm = npRe.exec(ncxXml)) !== null) {
      const target = resolveZipRelativePath(ncxHref, nm[2] || nm[3]);
      const label = decodeXmlEntities(nm[1].replace(/<[^>]+>/g, '')).trim();
      if (target && label && !tocTitles.has(target)) tocTitles.set(target, label);
    }
  }

  const chapters = [];
  const spineRe = /<itemref\b([^>]*)\/?>/gi;
  let sm;
  while ((sm = spineRe.exec(opfXml)) !== null) {
    const a = parseAttrs(sm[1]);
    const item = a.idref && manifest.get(a.idref);
    if (!item) continue;
    const chIdx = chapters.length;
    chapters.push({
      index: chIdx,
      id: item.id,
      href: item.href,
      title: tocTitles.get(item.href) || `第 ${chIdx + 1} 章`,
    });
  }

  const book = { filePath, title, author, chapters, zip, mtimeMs: st.mtimeMs, size: st.size };
  bookCache.set(cacheKey, book);
  if (bookCache.size > MAX_CACHED_BOOKS) {
    const oldestKey = bookCache.keys().next().value;
    bookCache.delete(oldestKey);
  }
  return book;
}

function rewriteChapterHtml(rawXhtml, filePath, chapterHref) {
  let html = String(rawXhtml || '');
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) html = bodyMatch[1];

  // 服务端纵深防御：剥离脚本/样式/嵌入容器
  html = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '');

  // 重写相对图片资源路径为受鉴权的 /api/epub/resource
  html = html.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]+)"|'([^']+)')/gi, (full, prefix, d1, d2) => {
    const rawSrc = d1 != null ? d1 : d2;
    const resolved = resolveZipRelativePath(chapterHref, rawSrc);
    if (!resolved) return full;
    const proxied = `/api/epub/resource?path=${encodeURIComponent(filePath)}&entry=${encodeURIComponent(resolved)}`;
    return `${prefix}"${proxied}"`;
  });

  // 标记章内/跨章相对链接供前端切章跳转
  html = html.replace(/(<a\b[^>]*?\bhref\s*=\s*)(?:"([^"]+)"|'([^']+)')/gi, (full, prefix, d1, d2) => {
    const rawHref = d1 != null ? d1 : d2;
    if (/^(?:https?:|mailto:|#)/i.test(rawHref)) return full;
    const resolved = resolveZipRelativePath(chapterHref, rawHref);
    if (!resolved) return full;
    return `${prefix}"#" data-epub-href="${resolved.replace(/"/g, '&quot;')}"`;
  });

  return html;
}

function createEpubRoutes() {
  return async function handleEpubRoutes(req, res, parsed, pathname) {
    if (pathname !== '/api/epub/meta' && pathname !== '/api/epub/chapter' && pathname !== '/api/epub/resource') {
      return false;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    const p = parsed.searchParams.get('path') || '';
    if (!p || p.indexOf('\0') >= 0) {
      sendJson(res, 400, { error: 'missing path' });
      return true;
    }
    const resolvedPath = path.resolve(p);
    if (!resolvedPath.toLowerCase().endsWith('.epub')) {
      sendJson(res, 400, { error: 'not an epub file' });
      return true;
    }

    let book;
    try {
      book = parseEpubArchive(resolvedPath);
    } catch (e) {
      const code = e && e.code;
      const status = code === 'ENOENT' ? 404 : (code === 'zip-slip' || code === 'zip-bomb' ? 400 : 500);
      sendJson(res, status, { error: (e && e.message) || 'EPUB 解析失败', code: code || 'epub-error' });
      return true;
    }

    if (pathname === '/api/epub/meta') {
      sendJson(res, 200, {
        path: p,
        title: book.title,
        author: book.author,
        chapters: book.chapters,
      });
      return true;
    }

    if (pathname === '/api/epub/chapter') {
      const idx = parseInt(parsed.searchParams.get('index') || '0', 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= book.chapters.length) {
        sendJson(res, 404, { error: 'chapter out of range' });
        return true;
      }
      const ch = book.chapters[idx];
      const raw = book.zip.readEntryText(ch.href, 4 * 1024 * 1024);
      if (raw == null) {
        sendJson(res, 404, { error: 'chapter entry missing' });
        return true;
      }
      const html = rewriteChapterHtml(raw, p, ch.href);
      sendJson(res, 200, {
        index: ch.index,
        total: book.chapters.length,
        title: ch.title,
        href: ch.href,
        html,
      });
      return true;
    }

    if (pathname === '/api/epub/resource') {
      const entry = normalizeZipEntryPath(parsed.searchParams.get('entry') || '');
      if (!entry) {
        sendJson(res, 400, { error: 'invalid resource entry' });
        return true;
      }
      const data = book.zip.readEntryBuffer(entry, 8 * 1024 * 1024);
      if (!data) {
        sendJson(res, 404, { error: 'resource not found' });
        return true;
      }
      const ext = path.extname(entry).slice(1).toLowerCase();
      const mime = RESOURCE_MIME[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': data.length,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, max-age=300',
      });
      res.end(data);
      return true;
    }

    return false;
  };
}

module.exports = {
  createEpubRoutes,
  parseEpubArchive,
};
