'use strict';

/**
 * 轻量原生 EPUB 阅读服务端路由：/api/epub/meta、/api/epub/chapter、/api/epub/resource
 * 复用 src/server/zip.js 的共享解析与 src/server/files.js 的 MIME 表，真 LRU + mtime:size 缓存失效。
 */

const fs = require('node:fs');
const path = require('node:path');
const { sendJson, requirePathParam } = require('../http_utils');
const { contentTypeFor } = require('../files');
const { openZipArchive, normalizeZipEntryPath, resolveZipRelativePath, parseEpubPackage } = require('../zip');

const MAX_CACHED_BOOKS = 8;
const bookCache = new Map();

function parseEpubArchive(filePath) {
  const st = fs.statSync(filePath);
  const cacheKey = `${filePath}|${Math.trunc(st.mtimeMs)}:${st.size}`;
  const hit = bookCache.get(cacheKey);
  if (hit) {
    bookCache.delete(cacheKey);
    bookCache.set(cacheKey, hit);
    return hit;
  }
  for (const k of bookCache.keys()) if (k.startsWith(filePath + '|')) bookCache.delete(k);

  const zip = openZipArchive(filePath);
  const pkg = parseEpubPackage(zip);
  const tocTitles = new Map();
  for (const item of pkg.toc) {
    if (item.href && item.title && !tocTitles.has(item.href)) tocTitles.set(item.href, item.title);
  }
  const hrefToId = new Map();
  for (const item of pkg.manifest.values()) {
    if (!hrefToId.has(item.href)) hrefToId.set(item.href, item.id);
  }
  const chapters = pkg.spine.map((href, index) => ({
    index,
    id: hrefToId.get(href) || `ch-${index}`,
    href,
    title: tocTitles.get(href) || `第 ${index + 1} 章`,
  }));

  const book = {
    filePath,
    title: pkg.title || path.basename(filePath, '.epub'),
    author: pkg.author,
    chapters,
    zip,
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
  bookCache.set(cacheKey, book);
  if (bookCache.size > MAX_CACHED_BOOKS) bookCache.delete(bookCache.keys().next().value);
  return book;
}

function rewriteChapterHtml(rawXhtml, filePath, chapterHref) {
  let html = String(rawXhtml || '');
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) html = bodyMatch[1];

  html = html.replace(/<(script|style|iframe|object)\b[\s\S]*?<\/\1>/gi, '');

  html = html.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]+)"|'([^']+)')/gi, (full, prefix, d1, d2) => {
    const resolved = resolveZipRelativePath(chapterHref, d1 ?? d2);
    if (!resolved) return full;
    return `${prefix}"/api/epub/resource?path=${encodeURIComponent(filePath)}&entry=${encodeURIComponent(resolved)}"`;
  });

  html = html.replace(/(<a\b[^>]*?\bhref\s*=\s*)(?:"([^"]+)"|'([^']+)')/gi, (full, prefix, d1, d2) => {
    const rawHref = d1 ?? d2;
    if (/^(?:https?:|mailto:|#)/i.test(rawHref)) return full;
    const resolved = resolveZipRelativePath(chapterHref, rawHref);
    return resolved ? `${prefix}"#" data-epub-href="${resolved.replace(/"/g, '&quot;')}"` : full;
  });

  return html;
}

function createEpubRoutes() {
  return async function handleEpubRoutes(req, res, parsed, pathname) {
    if (pathname !== '/api/epub/meta' && pathname !== '/api/epub/chapter' && pathname !== '/api/epub/resource') {
      return false;
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' }), true;
    const p = requirePathParam(parsed, res);
    if (!p) return true;
    const resolvedPath = path.resolve(p);
    if (!resolvedPath.toLowerCase().endsWith('.epub')) return sendJson(res, 400, { error: 'not an epub file' }), true;

    let book;
    try {
      book = parseEpubArchive(resolvedPath);
    } catch (e) {
      const code = e?.code;
      const status = code === 'ENOENT' ? 404 : (code === 'zip-slip' || code === 'zip-bomb' ? 400 : 500);
      return sendJson(res, status, { error: e?.message || 'EPUB 解析失败', code: code || 'epub-error' }), true;
    }

    if (pathname === '/api/epub/meta') {
      return sendJson(res, 200, { path: p, title: book.title, author: book.author, chapters: book.chapters }), true;
    }

    if (pathname === '/api/epub/chapter') {
      const idx = parseInt(parsed.searchParams.get('index') || '0', 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= book.chapters.length) {
        return sendJson(res, 404, { error: 'chapter out of range' }), true;
      }
      const ch = book.chapters[idx];
      const raw = book.zip.readEntryText(ch.href, 4 * 1024 * 1024);
      if (raw == null) return sendJson(res, 404, { error: 'chapter entry missing' }), true;
      sendJson(res, 200, {
        index: ch.index, total: book.chapters.length, title: ch.title, href: ch.href,
        html: rewriteChapterHtml(raw, p, ch.href),
      });
      return true;
    }

    const entry = normalizeZipEntryPath(parsed.searchParams.get('entry') || '');
    if (!entry) return sendJson(res, 400, { error: 'invalid resource entry' }), true;
    const data = book.zip.readEntryBuffer(entry, 8 * 1024 * 1024);
    if (!data) return sendJson(res, 404, { error: 'resource not found' }), true;
    res.writeHead(200, {
      'Content-Type': contentTypeFor(entry),
      'Content-Length': data.length,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=300',
    });
    res.end(data);
    return true;
  };
}

module.exports = { createEpubRoutes, parseEpubArchive };
