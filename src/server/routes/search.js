'use strict';

/**
 * 跨文档全局检索路由：POST /api/search/index、GET /api/search/query
 * 直连共享 SQLite WAL + FTS5（零 56MB index.json，毫秒启动），严格 Opt-In 工作区索引 + 批注/生词实时同步。
 */

const fs = require('node:fs');
const path = require('node:path');
const { sendJson, readJsonOr400, mapLimit } = require('../http_utils');
const { readTextSmart } = require('../files');
const { openZipArchive, parseEpubPackage, decodeXmlEntities } = require('../zip');
const { createBm25Index, docIdOf, parseQueryLanguage } = require('../rag_bm25');
const { openAppDb, attachServerClose } = require('../db');

const INDEXABLE_EXT = new Set([
  'md', 'markdown', 'txt', 'html', 'htm', 'srt', 'vtt', 'epub',
  'js', 'ts', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'css', 'json', 'yaml', 'yml', 'toml', 'sh', 'sql',
]);
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', '.venv', '__pycache__']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_FILES = 600;
const WATCH_DEBOUNCE_MS = 350;

function stripHtmlTags(raw) {
  return decodeXmlEntities(
    String(raw || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|section|article)\b[^>]*>|<br\s*\/?>/gi, '\n\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitParagraphChunks(text, baseLocator = {}) {
  const chunks = [];
  let buf = '';
  const flush = () => {
    if (buf) { chunks.push({ text: buf, locator: Object.assign({ chunkIndex: chunks.length }, baseLocator) }); buf = ''; }
  };
  for (const para of String(text || '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const clean = para.trim();
    if (!clean) continue;
    for (let off = 0; off < clean.length; off += 600) {
      const part = clean.slice(off, off + 600).trim();
      if (!part) continue;
      if (buf && buf.length + part.length > 600) flush();
      buf = buf ? buf + '\n' + part : part;
    }
  }
  flush();
  return chunks;
}

function extractEpubChunks(filePath) {
  const zip = openZipArchive(filePath, 64 * 1024 * 1024);
  const pkg = parseEpubPackage(zip);
  const chunks = [];
  pkg.spine.forEach((href, chapterIndex) => {
    const raw = zip.readEntryText(href, 1024 * 1024);
    if (raw) {
      const plain = stripHtmlTags(raw);
      if (plain) chunks.push(...splitParagraphChunks(plain, { mode: 'epub', chapterIndex }));
    }
  });
  return chunks;
}

const sourceTypeOf = (ext) => (ext === 'epub' ? 'epub' : (ext === 'srt' || ext === 'vtt' ? 'subtitle' : 'document'));

async function collectWorkspaceFiles(rootDir) {
  const out = [];
  const stack = [path.resolve(rootDir)];
  while (stack.length && out.length < MAX_WALK_FILES) {
    const cur = stack.pop();
    let ents = [];
    try { ents = await fs.promises.readdir(cur, { withFileTypes: true }); } catch (_) { continue; }
    for (const ent of ents) {
      if (out.length >= MAX_WALK_FILES) break;
      if (ent.name.startsWith('.') && ent.name !== '.env') continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) stack.push(full); }
      else if (ent.isFile()) {
        const ext = path.extname(ent.name).slice(1).toLowerCase();
        if (INDEXABLE_EXT.has(ext)) out.push({ full, ext });
      }
    }
  }
  return out;
}

function createSearchRoutes({ appDir }) {
  const appDb = openAppDb(appDir);
  const idx = createBm25Index({ db: appDb.db });
  idx.load();

  const watchers = new Map(); // resolvedDir -> { watcher, timers }
  const closeWatchers = () => {
    for (const { watcher, timers } of watchers.values()) {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      try { watcher.close(); } catch (_) {}
    }
    watchers.clear();
  };
  const origClose = appDb.close;
  appDb.close = () => { closeWatchers(); origClose(); };

  function syncAnnotationDoc(pathHash, filePath, items, updatedAt, force = false) {
    const did = docIdOf(pathHash, 'annotation');
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return idx.removeDoc(did) ? 1 : 0;
    const fp = `${updatedAt || 0}:${list.length}`;
    if (!force && idx.getDoc(did)?.fingerprint === fp) return 0;
    const chunks = list.map((it, i) => ({
      chunkId: `${did}:${it.id || i}`,
      text: [it.quote, it.note, it.translation].filter(Boolean).join(' — '),
      locator: { mode: 'annotation', id: it.id || '', page: (it.anchor && it.anchor.page) || it.page || null },
    }));
    idx.upsertDoc({ docId: did, filePath: filePath || '', sourceType: 'annotation', title: '批注 · ' + (path.basename(filePath || '') || pathHash.slice(0, 8)), fingerprint: fp, chunks });
    return 1;
  }

  function syncVocabDoc(items, updatedAt, force = false) {
    const did = docIdOf('vocab', 'vocab');
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return idx.removeDoc(did) ? 1 : 0;
    const fp = `${updatedAt || 0}:${list.length}`;
    if (!force && idx.getDoc(did)?.fingerprint === fp) return 0;
    const chunks = list.map((it, i) => ({
      chunkId: `${did}:${it.normalizedWord || it.word || i}`,
      text: [it.word, Array.isArray(it.meanings) ? it.meanings.join('；') : (it.meaning || ''), it.context].filter(Boolean).join(' · '),
      locator: { mode: 'vocab', word: it.word || '', sourcePath: it.sourceFile || it.sourcePath || '' },
    }));
    idx.upsertDoc({ docId: did, filePath: '', sourceType: 'vocab', title: '生词本', fingerprint: fp, chunks });
    return 1;
  }

  function indexAnnotationsAndVocab(force = false) {
    let indexed = 0;
    for (const r of appDb.stmts.allAnno.all()) {
      try { indexed += syncAnnotationDoc(r.path_hash, r.file_path, JSON.parse(r.items_json || '[]'), r.updated_at, force); } catch (_) {}
    }
    const vocabItems = [];
    let vocabUpd = appDb.getMetaInt('vocab_updated_at', 0);
    for (const r of appDb.stmts.allVocab.all()) {
      try { const it = JSON.parse(r.data_json); if (it && typeof it === 'object') vocabItems.push(it); } catch (_) {}
      if (r.updated_at > vocabUpd) vocabUpd = r.updated_at;
    }
    indexed += syncVocabDoc(vocabItems, vocabUpd, force);
    return indexed;
  }

  appDb.onSearchSync = (ev) => {
    if (!ev || appDb.closed) return;
    if (ev.type === 'annotation') syncAnnotationDoc(ev.pathHash, ev.filePath, ev.items, Date.now(), true);
    else if (ev.type === 'vocab') syncVocabDoc(ev.items, Date.now(), true);
    else if (ev.type === 'reload') indexAnnotationsAndVocab(true);
  };

  async function indexSingleFile(full, ext) {
    const fst = await fs.promises.stat(full).catch(() => null);
    if (!fst || !fst.isFile() || fst.size > MAX_FILE_BYTES) return 'skip';
    const fp = `${Math.trunc(fst.mtimeMs)}:${fst.size}`;
    const sourceType = sourceTypeOf(ext);
    const did = docIdOf(full, sourceType);
    if (idx.getDoc(did)?.fingerprint === fp) return 'unchanged';
    let chunks = [];
    if (ext === 'epub') chunks = extractEpubChunks(full);
    else {
      const { text } = await readTextSmart(full);
      chunks = splitParagraphChunks(ext === 'html' || ext === 'htm' ? stripHtmlTags(text) : text, { mode: sourceType });
    }
    idx.upsertDoc({ docId: did, filePath: full, sourceType, title: path.basename(full), fingerprint: fp, chunks });
    return 'indexed';
  }

  function ensureWatcher(resolvedDir) {
    if (watchers.has(resolvedDir) || watchers.size >= 8) return;
    const timers = new Map();
    try {
      const watcher = fs.watch(resolvedDir, { recursive: true }, (_ev, rel) => {
        if (appDb.closed || !rel) return;
        const relStr = String(rel);
        const segs = relStr.split(/[\\/]+/);
        if (segs.some((s) => !s || SKIP_DIRS.has(s) || (s.startsWith('.') && s !== '.env'))) return;
        const ext = path.extname(relStr).slice(1).toLowerCase();
        if (!INDEXABLE_EXT.has(ext)) return;
        const full = path.join(resolvedDir, relStr);
        clearTimeout(timers.get(full));
        const t = setTimeout(async () => {
          timers.delete(full);
          if (appDb.closed) return;
          const exists = await fs.promises.stat(full).then((s) => s.isFile(), () => false);
          if (exists) await indexSingleFile(full, ext).catch(() => {});
          else idx.removeDoc(docIdOf(full, sourceTypeOf(ext)));
        }, WATCH_DEBOUNCE_MS);
        if (t.unref) t.unref();
        timers.set(full, t);
      });
      if (watcher.unref) watcher.unref();
      watcher.on('error', () => {});
      watchers.set(resolvedDir, { watcher, timers });
    } catch (_) {}
  }

  return async function handleSearchRoutes(req, res, parsed, pathname) {
    if (pathname !== '/api/search/index' && pathname !== '/api/search/query') return false;
    attachServerClose(req, appDir);

    if (pathname === '/api/search/index') {
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
      const body = await readJsonOr400(req, res, 64 * 1024);
      if (!body) return true;
      const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
      let indexedFiles = 0, skippedUnchanged = 0, pruned = 0;

      if (dir) {
        const resolvedDir = path.resolve(dir);
        const st = await fs.promises.stat(resolvedDir).catch(() => null);
        if (!st || !st.isDirectory()) { sendJson(res, 400, { error: 'workspace directory not found' }); return true; }
        const existingWatch = watchers.get(resolvedDir);
        if (existingWatch) { for (const t of existingWatch.timers.values()) clearTimeout(t); existingWatch.timers.clear(); }
        pruned = idx.pruneMissingFiles(resolvedDir);
        const files = await collectWorkspaceFiles(resolvedDir);
        const statuses = await mapLimit(files, 6, ({ full, ext }) => indexSingleFile(full, ext).catch(() => 'skip'));
        for (const s of statuses) { if (s === 'indexed') indexedFiles++; else if (s === 'unchanged') skippedUnchanged++; }
        ensureWatcher(resolvedDir);
      }

      const metaIndexed = indexAnnotationsAndVocab();
      const s = idx.stats();
      sendJson(res, 200, { ok: true, indexedFiles, metaIndexed, skippedUnchanged, pruned, totalDocs: s.totalDocs, totalChunks: s.totalChunks });
      return true;
    }

    if (req.method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
    const q = (parsed.searchParams.get('q') || '').trim();
    const limit = parseInt(parsed.searchParams.get('limit') || '20', 10);
    const sourceType = parsed.searchParams.get('type') || '';
    const { cleanQuery, lang } = parseQueryLanguage(q, parsed.searchParams.get('lang') || '');
    const s = idx.stats();
    const results = cleanQuery ? idx.search(cleanQuery, { limit, sourceType, lang }) : [];
    sendJson(res, 200, { query: q, lang, results, totalDocs: s.totalDocs, totalChunks: s.totalChunks });
    return true;
  };
}

module.exports = { createSearchRoutes };
