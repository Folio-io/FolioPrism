'use strict';

/**
 * 跨文档全局检索路由：POST /api/search/index、GET /api/search/query
 * 严格 Opt-In：仅索引用户显式指定的工作区目录 + 本地批注与生词本，绝不后台扫描全盘。
 */

const fs = require('node:fs');
const path = require('node:path');
const { sendJson, readJsonBody } = require('../http_utils');
const { readTextSmart } = require('../files');
const { openZipArchive, normalizeZipEntryPath, resolveZipRelativePath } = require('../zip');
const { createBm25Index, docIdOf, parseQueryLanguage } = require('../rag_bm25');

const INDEXABLE_TEXT_EXT = new Set(['md', 'markdown', 'txt', 'html', 'htm', 'srt', 'vtt']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', '.venv', '__pycache__']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_FILES = 600;

function stripHtmlTags(raw) {
  return String(raw || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitParagraphChunks(text, baseLocator = {}) {
  const paras = String(text || '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const chunks = [];
  let buf = '';
  for (const p of paras) {
    const clean = p.trim();
    if (!clean) continue;
    if (buf.length + clean.length > 600 && buf) {
      chunks.push({ text: buf, locator: Object.assign({ chunkIndex: chunks.length }, baseLocator) });
      buf = clean;
    } else {
      buf = buf ? buf + '\n' + clean : clean;
    }
  }
  if (buf) chunks.push({ text: buf, locator: Object.assign({ chunkIndex: chunks.length }, baseLocator) });
  return chunks;
}

function extractEpubChunks(filePath) {
  const zip = openZipArchive(filePath, 64 * 1024 * 1024);
  const cXml = zip.readEntryText('META-INF/container.xml', 256 * 1024) || '';
  const rm = cXml.match(/<rootfile\b[^>]*full-path\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
  const opfPath = normalizeZipEntryPath((rm && (rm[1] || rm[2])) || '');
  if (!opfPath) return [];
  const opf = zip.readEntryText(opfPath, 2 * 1024 * 1024) || '';
  const manifest = new Map();
  const itemRe = /<item\b([^>]*)\/?>/gi;
  let m;
  while ((m = itemRe.exec(opf)) !== null) {
    const idm = m[1].match(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    const hm = m[1].match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    if (idm && hm) {
      const resolved = resolveZipRelativePath(opfPath, hm[1] || hm[2]);
      if (resolved) manifest.set(idm[1] || idm[2], resolved);
    }
  }
  const chunks = [];
  const spineRe = /<itemref\b[^>]*idref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let chIdx = 0;
  let sm;
  while ((sm = spineRe.exec(opf)) !== null) {
    const href = manifest.get(sm[1] || sm[2]);
    if (!href) continue;
    const raw = zip.readEntryText(href, 1024 * 1024);
    if (raw) {
      const plain = stripHtmlTags(raw);
      if (plain) chunks.push(...splitParagraphChunks(plain, { mode: 'epub', chapterIndex: chIdx }));
    }
    chIdx++;
  }
  return chunks;
}

function collectWorkspaceFiles(rootDir) {
  const out = [];
  const stack = [path.resolve(rootDir)];
  while (stack.length && out.length < MAX_WALK_FILES) {
    const cur = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch (_) { continue; }
    for (const ent of ents) {
      if (out.length >= MAX_WALK_FILES) break;
      if (ent.name.startsWith('.') && ent.name !== '.env') continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) stack.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).slice(1).toLowerCase();
        if (INDEXABLE_TEXT_EXT.has(ext) || ext === 'epub') out.push({ full, ext });
      }
    }
  }
  return out;
}

function createSearchRoutes({ appDir }) {
  const indexDir = path.join(appDir, 'rag', 'lexical');
  const idx = createBm25Index({ indexDir });
  idx.load();

  function indexAnnotationsAndVocab() {
    let indexed = 0;
    const annDir = path.join(appDir, 'annotations');
    if (fs.existsSync(annDir)) {
      let files = [];
      try { files = fs.readdirSync(annDir); } catch (_) { files = []; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const full = path.join(annDir, f);
        try {
          const st = fs.statSync(full);
          const fp = `${Math.trunc(st.mtimeMs)}:${st.size}`;
          const did = docIdOf(full, 'annotation');
          const prev = idx.getDoc(did);
          if (prev && prev.fingerprint === fp) continue;
          const data = JSON.parse(fs.readFileSync(full, 'utf8'));
          const items = Array.isArray(data && data.items) ? data.items : [];
          const chunks = items.map((it, i) => ({
            chunkId: `${did}:${it.id || i}`,
            text: [it.quote, it.note].filter(Boolean).join(' — '),
            locator: { mode: 'annotation', id: it.id || '', page: it.page || null },
          }));
          idx.upsertDoc({
            docId: did,
            filePath: (data && data.filePath) || '',
            sourceType: 'annotation',
            title: '批注 · ' + path.basename((data && data.filePath) || f),
            fingerprint: fp,
            chunks,
          });
          indexed++;
        } catch (_) { /* ignore malformed annotation */ }
      }
    }

    const vocabFile = path.join(appDir, 'vocab.json');
    if (fs.existsSync(vocabFile)) {
      try {
        const st = fs.statSync(vocabFile);
        const fp = `${Math.trunc(st.mtimeMs)}:${st.size}`;
        const did = docIdOf(vocabFile, 'vocab');
        const prev = idx.getDoc(did);
        if (!prev || prev.fingerprint !== fp) {
          const data = JSON.parse(fs.readFileSync(vocabFile, 'utf8'));
          const items = Array.isArray(data && data.items) ? data.items : (Array.isArray(data) ? data : []);
          const chunks = items.map((it, i) => ({
            chunkId: `${did}:${i}`,
            text: [it.word, it.meaning, it.context].filter(Boolean).join(' · '),
            locator: { mode: 'vocab', word: it.word || '', sourcePath: it.sourcePath || '' },
          }));
          idx.upsertDoc({
            docId: did,
            filePath: '',
            sourceType: 'vocab',
            title: '生词本',
            fingerprint: fp,
            chunks,
          });
          indexed++;
        }
      } catch (_) { /* ignore malformed vocab */ }
    }
    return indexed;
  }

  return async function handleSearchRoutes(req, res, parsed, pathname) {
    if (pathname === '/api/search/index') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      let body = {};
      try {
        body = (await readJsonBody(req, 64 * 1024)) || {};
      } catch (_) {
        sendJson(res, 400, { error: 'invalid json' });
        return true;
      }
      const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
      let indexedFiles = 0;
      let skippedUnchanged = 0;
      let pruned = 0;

      if (dir) {
        const resolvedDir = path.resolve(dir);
        let st;
        try { st = fs.statSync(resolvedDir); } catch (_) { st = null; }
        if (!st || !st.isDirectory()) {
          sendJson(res, 400, { error: 'workspace directory not found' });
          return true;
        }
        pruned = idx.pruneMissingFiles(resolvedDir);
        const files = collectWorkspaceFiles(resolvedDir);
        for (let i = 0; i < files.length; i++) {
          if (i > 0 && i % 10 === 0) await new Promise((r) => setImmediate(r));
          const { full, ext } = files[i];
          try {
            const fst = fs.statSync(full);
            if (!fst.isFile() || fst.size > MAX_FILE_BYTES) continue;
            const fp = `${Math.trunc(fst.mtimeMs)}:${fst.size}`;
            const sourceType = ext === 'epub' ? 'epub' : (ext === 'srt' || ext === 'vtt' ? 'subtitle' : 'document');
            const did = docIdOf(full, sourceType);
            const prev = idx.getDoc(did);
            if (prev && prev.fingerprint === fp) {
              skippedUnchanged++;
              continue;
            }
            let chunks = [];
            if (ext === 'epub') {
              chunks = extractEpubChunks(full);
            } else {
              const { text } = await readTextSmart(full);
              const plain = ext === 'html' || ext === 'htm' ? stripHtmlTags(text) : text;
              chunks = splitParagraphChunks(plain, { mode: sourceType });
            }
            idx.upsertDoc({
              docId: did,
              filePath: full,
              sourceType,
              title: path.basename(full),
              fingerprint: fp,
              chunks,
            });
            indexedFiles++;
          } catch (_) { /* skip unreadable file */ }
        }
      }

      const metaIndexed = indexAnnotationsAndVocab();
      idx.save();
      const s = idx.stats();
      sendJson(res, 200, {
        ok: true,
        indexedFiles,
        metaIndexed,
        skippedUnchanged,
        pruned,
        totalDocs: s.totalDocs,
        totalChunks: s.totalChunks,
      });
      return true;
    }

    if (pathname === '/api/search/query') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const q = (parsed.searchParams.get('q') || '').trim();
      const limit = parseInt(parsed.searchParams.get('limit') || '20', 10);
      const sourceType = parsed.searchParams.get('type') || '';
      const rawLang = parsed.searchParams.get('lang') || '';
      const { cleanQuery, lang } = parseQueryLanguage(q, rawLang);
      const s = idx.stats();
      const results = cleanQuery ? idx.search(cleanQuery, { limit, sourceType, lang }) : [];
      sendJson(res, 200, { query: q, lang, results, totalDocs: s.totalDocs, totalChunks: s.totalChunks });
      return true;
    }

    return false;
  };
}

module.exports = {
  createSearchRoutes,
};
