'use strict';

/**
 * 零依赖本地 BM25 词法检索引擎（基于内置 node:sqlite FTS5 + fts5vocab）
 * - 汉英分离双通道分词：中文 Intl.Segmenter 主词 + 2-gram + 单字收敛；英文驼峰/连字符拆分 + 确定性词尾归一
 * - 生产模式直连共享持久化 SQLite WAL；单测独立模式运行内存 FTS5 + VACUUM INTO 原子持久化，避免 Windows 锁文件
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const INDEX_VERSION = 2;
const MAX_CHUNKS_TOTAL = 20000;
const MAX_PREFIX_EXPANSIONS = 32;

const W = { zhW: 1.0, zhB: 0.3, zhCIdx: 0.2, zhCQ: 1.0, enExact: 1.0, enStem: 0.85, enPrefix: 0.65 };
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const LATIN_RUN_RE = /[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*/g;
const LANG_DIR_RE = /(?:^|\s)lang:(all|zh|en)(?=\s|$)/gi;
const ZH_STOP = new Set(['的', '了', '在', '是', '和', '与', '也', '就', '都', '而', '及', '着', '把', '被', '等']);

let cachedSeg = null;
const getZhSeg = () => cachedSeg !== null ? cachedSeg || null : (cachedSeg = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh-CN', { granularity: 'word' }) : false) || null;

const splitCamelCase = (seg) => String(seg || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(' ').filter(Boolean);

function stemEnglish(word) {
  if (!word || word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  const trimDouble = (base) => (base.length >= 4 && /([bcdfghjklmnpqrstvwxz])\1$/.test(base) && !/(?:ss|ll|ff|zz)$/.test(base) ? base.slice(0, -1) : base);
  if (word.length >= 5 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.length >= 5 && word.endsWith('ing')) { const b = trimDouble(word.slice(0, -3)); return b.length >= 2 ? b : word; }
  if (word.length >= 5 && word.endsWith('ed') && !word.endsWith('eed')) { const b = trimDouble(word.slice(0, -2)); return b.length >= 2 ? b : word; }
  if (word.length >= 5 && /(?:ches|shes|xes|zes|sses|oes)$/.test(word)) return word.slice(0, -2);
  if (word.length >= 4 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

function tokenizeDualChannel(text, opts) {
  const mode = opts && opts.mode === 'query' ? 'query' : 'index';
  const raw = String(text || '');
  const zh = [];
  const en = [];
  const cjkRuns = raw.match(CJK_RUN_RE) || [];
  let zhCharCount = 0;
  for (const r of cjkRuns) zhCharCount += r.length;

  let zhPrimary = 0;
  const seg = getZhSeg();
  if (mode === 'query' && zhCharCount === 1) {
    const ch = cjkRuns[0];
    if (ch && !ZH_STOP.has(ch)) { zh.push({ lang: 'zh', kind: 'char', term: ch, key: 'zh:c:' + ch, weight: W.zhCQ }); zhPrimary = 1; }
  } else if (zhCharCount > 0) {
    for (const run of cjkRuns) {
      if (seg) {
        for (const p of seg.segment(run)) {
          if (!p.isWordLike || !p.segment || ZH_STOP.has(p.segment)) continue;
          if (p.segment.length >= 2) { zh.push({ lang: 'zh', kind: 'word', term: p.segment, key: 'zh:w:' + p.segment, weight: W.zhW }); zhPrimary++; }
          else if (mode === 'index') zhPrimary++;
        }
      } else if (run.length >= 2) zhPrimary += Math.ceil(run.length / 2);
      if (run.length >= 2) for (let i = 0; i < run.length - 1; i++) { const bg = run.slice(i, i + 2); zh.push({ lang: 'zh', kind: 'bigram', term: bg, key: 'zh:b:' + bg, weight: W.zhB }); }
      if (mode === 'index') for (let i = 0; i < run.length; i++) { const ch = run[i]; if (!ZH_STOP.has(ch)) zh.push({ lang: 'zh', kind: 'char', term: ch, key: 'zh:c:' + ch, weight: W.zhCIdx }); }
    }
  }

  const latinRuns = raw.match(LATIN_RUN_RE) || [];
  let enWordCount = 0;
  for (const span of latinRuns) {
    const rawLow = span.toLowerCase();
    const emitted = new Set();
    let hit = false;
    const pushEn = (term, kind, weight) => {
      if (!term || term.length < 2 || emitted.has(term)) return;
      emitted.add(term); en.push({ lang: 'en', kind, term, key: 'en:' + term, weight }); hit = true;
    };
    const subParts = [];
    for (const dp of span.split(/[_-]+/).filter(Boolean)) {
      for (const cp of splitCamelCase(dp)) { const low = cp.toLowerCase(); if (low.length >= 2) subParts.push(low); }
    }
    if (rawLow.length >= 2) pushEn(rawLow, 'exact', W.enExact);
    for (const p of subParts) pushEn(p, 'part', W.enExact);
    for (const src of (subParts.length ? subParts : rawLow.length >= 2 ? [rawLow] : [])) {
      const st = stemEnglish(src);
      if (st && st !== src && st.length >= 2) pushEn(st, 'stem', W.enStem);
    }
    if (hit) enWordCount++;
  }
  return { zh, en, zhCharCount, enWordCount, docLen: Math.max(1, zhPrimary + enWordCount) };
}

function tokenizeBilingual(text) {
  const dual = tokenizeDualChannel(text, { mode: 'index' });
  const out = [];
  for (const t of dual.en) if (t.kind !== 'stem') out.push(t.term);
  for (const t of dual.zh) if (t.kind === 'word' || t.kind === 'bigram' || (dual.zhCharCount === 1 && t.kind === 'char')) out.push(t.term);
  return out;
}

function parseQueryLanguage(rawQuery, explicitLang) {
  let inline = '';
  const cleanQuery = String(rawQuery || '').replace(LANG_DIR_RE, (_m, g1) => { inline = g1.toLowerCase(); return ' '; }).replace(/\s+/g, ' ').trim();
  const norm = (v) => { const s = String(v || '').trim().toLowerCase(); return s === 'zh' || s === 'en' || s === 'all' ? s : ''; };
  return { cleanQuery, lang: inline || norm(explicitLang) || 'all' };
}

function buildSnippet(text, queryTerms, maxLen = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const low = clean.toLowerCase();
  let hit = -1;
  for (const tok of queryTerms) {
    if (!tok) continue;
    const i = low.indexOf(tok);
    if (i >= 0 && (hit < 0 || i < hit)) hit = i;
  }
  if (hit < 0) return clean.slice(0, maxLen) + '…';
  const start = Math.max(0, hit - 32);
  const end = Math.min(clean.length, start + maxLen);
  return (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : '');
}

const docIdOf = (filePath, sourceType = 'document') => crypto.createHash('sha1').update(`${sourceType}:${filePath}`).digest('hex').slice(0, 16);
const ftsEscape = (term) => '"' + String(term).replace(/"/g, '""') + '"';

const FTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS rag_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS rag_docs (
    doc_id TEXT PRIMARY KEY, file_path TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL DEFAULT 'document', title TEXT NOT NULL DEFAULT 'Untitled',
    fingerprint TEXT NOT NULL DEFAULT '', chunk_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS rag_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, chunk_id TEXT NOT NULL,
    source_type TEXT NOT NULL, text TEXT NOT NULL, locator_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc ON rag_chunks(doc_id);
  CREATE INDEX IF NOT EXISTS idx_rag_chunks_type ON rag_chunks(source_type);
  CREATE VIRTUAL TABLE IF NOT EXISTS rag_fts USING fts5(
    zh_w, zh_b, zh_c, en, title_zh, title_en,
    content='', tokenize="unicode61 tokenchars '_-'", prefix='2 3'
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS rag_vocab USING fts5vocab(rag_fts, col);
`;

function createBm25Index({ indexDir, db: sharedDb } = {}) {
  const indexFile = indexDir ? path.join(indexDir, 'index.sqlite') : '';
  const legacyJson = indexDir ? path.join(indexDir, 'index.json') : '';
  const isShared = Boolean(sharedDb);
  let db = isShared ? sharedDb : new DatabaseSync(':memory:');
  let st = null;

  function initSchema(targetDb) {
    targetDb.exec(FTS_SCHEMA);
    targetDb.prepare('INSERT OR IGNORE INTO rag_meta(k, v) VALUES (?, ?)').run('version', String(INDEX_VERSION));
    st = {
      getMeta: targetDb.prepare('SELECT v FROM rag_meta WHERE k = ?'),
      setMeta: targetDb.prepare('INSERT INTO rag_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
      getDoc: targetDb.prepare('SELECT doc_id AS docId, file_path AS filePath, source_type AS sourceType, title, fingerprint, chunk_count FROM rag_docs WHERE doc_id = ?'),
      allDocs: targetDb.prepare('SELECT doc_id AS docId, file_path AS filePath, source_type AS sourceType, title, fingerprint FROM rag_docs'),
      putDoc: targetDb.prepare('INSERT INTO rag_docs(doc_id, file_path, source_type, title, fingerprint, chunk_count) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id) DO UPDATE SET file_path = excluded.file_path, source_type = excluded.source_type, title = excluded.title, fingerprint = excluded.fingerprint, chunk_count = excluded.chunk_count'),
      delDoc: targetDb.prepare('DELETE FROM rag_docs WHERE doc_id = ?'),
      docChunks: targetDb.prepare('SELECT id, text FROM rag_chunks WHERE doc_id = ?'),
      delChunks: targetDb.prepare('DELETE FROM rag_chunks WHERE doc_id = ?'),
      insChunk: targetDb.prepare('INSERT INTO rag_chunks(doc_id, chunk_id, source_type, text, locator_json) VALUES (?, ?, ?, ?, ?)'),
      insFts: targetDb.prepare('INSERT INTO rag_fts(rowid, zh_w, zh_b, zh_c, en, title_zh, title_en) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      delFts: targetDb.prepare("INSERT INTO rag_fts(rag_fts, rowid, zh_w, zh_b, zh_c, en, title_zh, title_en) VALUES ('delete', ?, ?, ?, ?, ?, ?, ?)"),
      countDocs: targetDb.prepare('SELECT COUNT(*) AS c FROM rag_docs'),
      countChunks: targetDb.prepare('SELECT COUNT(*) AS c FROM rag_chunks'),
      countTerms: targetDb.prepare('SELECT COUNT(DISTINCT term) AS c FROM rag_vocab'),
      countEnVocab: targetDb.prepare("SELECT COUNT(*) AS c FROM rag_vocab WHERE col = 'en'"),
      prefixEn: targetDb.prepare("SELECT term, doc FROM rag_vocab WHERE col = 'en' AND term > ? AND term < ? ORDER BY doc DESC, term ASC LIMIT ?"),
    };
  }
  initSchema(db);

  function extractChannels(text) {
    const d = tokenizeDualChannel(text, { mode: 'index' });
    const zhW = [], zhB = [], zhC = [], en = [];
    for (const t of d.zh) {
      if (t.kind === 'word') zhW.push(t.term);
      else if (t.kind === 'bigram') zhB.push(t.term);
      else zhC.push(t.term);
    }
    for (const t of d.en) en.push(t.term);
    return { zhW: zhW.join(' '), zhB: zhB.join(' '), zhC: zhC.join(' '), en: en.join(' '), hasTokens: d.zh.length > 0 || d.en.length > 0 };
  }

  function titleChannels(title) {
    const d = tokenizeDualChannel(title || '', { mode: 'index' });
    const tz = [], te = [];
    for (const t of d.zh) if (t.kind !== 'char' || d.zhCharCount === 1) tz.push(t.term);
    for (const t of d.en) te.push(t.term);
    return { tz: tz.join(' '), te: te.join(' ') };
  }

  function unindexDoc(docId, title) {
    const rows = st.docChunks.all(docId);
    if (!rows.length) return;
    const tc = titleChannels(title);
    for (const r of rows) {
      const ch = extractChannels(r.text);
      st.delFts.run(r.id, ch.zhW, ch.zhB, ch.zhC, ch.en, tc.tz, tc.te);
    }
    st.delChunks.run(docId);
  }

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  }

  function load() {
    if (isShared) {
      const v = st.getMeta.get('version');
      return Boolean(v && Number(v.v) === INDEX_VERSION && st.countDocs.get().c > 0);
    }
    if (!indexFile || !fs.existsSync(indexFile)) {
      if (legacyJson && fs.existsSync(legacyJson)) {
        try {
          const raw = JSON.parse(fs.readFileSync(legacyJson, 'utf8'));
          if (!raw || raw.version !== INDEX_VERSION) return false;
        } catch (_) { return false; }
      }
      return false;
    }
    let src = null;
    try {
      src = new DatabaseSync(indexFile, { readOnly: true });
      const v = src.prepare('SELECT v FROM rag_meta WHERE k = ?').get('version');
      if (!v || Number(v.v) !== INDEX_VERSION) return false;
      const docs = src.prepare('SELECT doc_id, file_path, source_type, title, fingerprint FROM rag_docs').all();
      const chunksStmt = src.prepare('SELECT chunk_id, text, locator_json FROM rag_chunks WHERE doc_id = ?');
      db.close();
      db = new DatabaseSync(':memory:');
      initSchema(db);
      tx(() => {
        for (const d of docs) {
          const rows = chunksStmt.all(d.doc_id);
          upsertDocInner({
            docId: d.doc_id, filePath: d.file_path, sourceType: d.source_type, title: d.title, fingerprint: d.fingerprint,
            chunks: rows.map((r) => ({ chunkId: r.chunk_id, text: r.text, locator: JSON.parse(r.locator_json || '{}') })),
          });
        }
      });
      return true;
    } catch (_) {
      return false;
    } finally {
      if (src) try { src.close(); } catch (_) {}
    }
  }

  function save() {
    if (isShared || !indexFile) return;
    fs.mkdirSync(indexDir, { recursive: true });
    const tmp = indexFile + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try {
      db.exec('VACUUM INTO ' + "'" + tmp.replace(/'/g, "''") + "'");
      try { fs.rmSync(indexFile, { force: true }); } catch (_) {}
      fs.renameSync(tmp, indexFile);
      st.setMeta.run('version', String(INDEX_VERSION));
      if (legacyJson && fs.existsSync(legacyJson)) {
        fs.writeFileSync(legacyJson, JSON.stringify({ version: INDEX_VERSION, engine: 'sqlite' }), 'utf8');
      }
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) {}
      throw e;
    }
  }

  function upsertDocInner(doc) {
    if (!doc || !doc.docId || !Array.isArray(doc.chunks)) return false;
    const prepared = [];
    const seen = new Set();
    for (const ch of doc.chunks) {
      const text = String((ch && ch.text) || '').trim();
      if (!text) continue;
      const sliced = text.slice(0, 1600);
      const chans = extractChannels(sliced);
      if (!chans.hasTokens) continue;
      let cid = ch && ch.chunkId ? String(ch.chunkId) : `${doc.docId}:${prepared.length}`;
      if (seen.has(cid)) cid = `${cid}:${prepared.length}`;
      seen.add(cid);
      prepared.push({ cid, text: sliced, chans, locatorJson: JSON.stringify((ch && ch.locator) || {}) });
    }
    const prev = st.getDoc.get(doc.docId);
    const total = st.countChunks.get().c;
    if (total - (prev ? prev.chunk_count : 0) + prepared.length > MAX_CHUNKS_TOTAL) return false;
    if (prev) unindexDoc(doc.docId, prev.title);
    const title = doc.title || path.basename(doc.filePath || '') || 'Untitled';
    const srcType = doc.sourceType || 'document';
    const tc = titleChannels(title);
    st.putDoc.run(doc.docId, doc.filePath || '', srcType, title, doc.fingerprint || '', prepared.length);
    for (const p of prepared) {
      const info = st.insChunk.run(doc.docId, p.cid, srcType, p.text, p.locatorJson);
      st.insFts.run(info.lastInsertRowid, p.chans.zhW, p.chans.zhB, p.chans.zhC, p.chans.en, tc.tz, tc.te);
    }
    return true;
  }

  const upsertDoc = (doc) => tx(() => upsertDocInner(doc));

  function removeDoc(docId) {
    const prev = st.getDoc.get(docId);
    if (!prev) return false;
    tx(() => { unindexDoc(docId, prev.title); st.delDoc.run(docId); });
    return true;
  }

  const getDoc = (docId) => st.getDoc.get(docId) || null;

  function pruneMissingFiles(allowedRoot) {
    let removed = 0;
    const normRoot = allowedRoot ? path.resolve(allowedRoot) : '';
    const prefix = normRoot ? (normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep) : '';
    for (const d of st.allDocs.all()) {
      if (d.sourceType !== 'document' && d.sourceType !== 'epub' && d.sourceType !== 'subtitle') continue;
      if (normRoot && d.filePath) {
        const res = path.resolve(d.filePath);
        if (res !== normRoot && !res.startsWith(prefix)) continue;
      }
      if (d.filePath && !fs.existsSync(d.filePath)) { if (removeDoc(d.docId)) removed++; }
    }
    return removed;
  }

  function findEnPrefixes(prefix) {
    if (!prefix || prefix.length < 2) return [];
    const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    return st.prefixEn.all(prefix, upper, MAX_PREFIX_EXPANSIONS);
  }

  function search(rawQuery, opts = {}) {
    const { cleanQuery, lang } = parseQueryLanguage(rawQuery, opts.lang);
    if (!cleanQuery) return [];
    const limit = Math.max(1, Math.min(100, Number(opts.limit) || 20));
    const types = opts.sourceType ? String(opts.sourceType).split(',').map((x) => x.trim()).filter(Boolean) : [];
    const qDual = tokenizeDualChannel(cleanQuery, { mode: 'query' });

    const clauses = [];
    const snippetTerms = [];
    const enGroups = [];
    const zhWords = [];

    if (lang === 'all' || lang === 'zh') {
      const seen = new Set();
      for (const t of qDual.zh) {
        if (seen.has(t.key)) continue;
        seen.add(t.key);
        const col = t.kind === 'word' ? 'zh_w' : t.kind === 'bigram' ? 'zh_b' : 'zh_c';
        clauses.push(`(${col}:${ftsEscape(t.term)} OR title_zh:${ftsEscape(t.term)})`);
        if (t.kind === 'word' || t.kind === 'char') { snippetTerms.push(t.term); zhWords.push(t.term); }
      }
      for (const t of qDual.zh) if (t.kind === 'bigram' && !snippetTerms.includes(t.term)) snippetTerms.push(t.term);
    }

    if (lang === 'all' || lang === 'en') {
      const seen = new Set();
      const totalN = Math.max(1, st.countChunks.get().c);
      for (const t of qDual.en) {
        if (t.kind === 'stem' || seen.has(t.term)) continue;
        seen.add(t.term);
        snippetTerms.push(t.term);
        const vars = [{ term: t.term, weight: W.enExact, idf: Math.log(1 + totalN) }];
        const seenVar = new Set([t.term]);
        const stem = stemEnglish(t.term);
        if (stem && stem !== t.term && !seenVar.has(stem)) {
          seenVar.add(stem);
          vars.push({ term: stem, weight: W.enStem, idf: Math.log(1 + totalN) });
        }
        for (const p of findEnPrefixes(t.term)) {
          if (seenVar.has(p.term)) continue;
          seenVar.add(p.term);
          vars.push({ term: p.term, weight: W.enPrefix, idf: Math.log(1 + (totalN - p.doc + 0.5) / (p.doc + 0.5)) });
        }
        enGroups.push({ exact: t.term, vars });
        clauses.push('(' + vars.map((v) => `en:${ftsEscape(v.term)} OR title_en:${ftsEscape(v.term)}`).join(' OR ') + ')');
      }
    }

    if (!clauses.length) return [];
    const matchExpr = clauses.join(' OR ');
    const whereType = types.length ? ` AND c.source_type IN (${types.map(() => '?').join(',')})` : '';
    const sql = `
      SELECT c.id, c.doc_id AS docId, c.text, c.locator_json AS locatorJson,
             d.file_path AS filePath, d.source_type AS sourceType, d.title,
             -bm25(rag_fts, 3.0, 0.5, 1.0, 2.0, 1.2, 1.2) AS baseScore
      FROM rag_fts
      JOIN rag_chunks c ON c.id = rag_fts.rowid
      JOIN rag_docs d ON d.doc_id = c.doc_id
      WHERE rag_fts MATCH ?${whereType}
      ORDER BY baseScore DESC
      LIMIT ?
    `;
    const fetchLimit = Math.min(500, Math.max(limit * 4, 120));
    let rows;
    try { rows = db.prepare(sql).all(matchExpr, ...types, fetchLimit); }
    catch (_) { return []; }

    const scored = rows.map((r) => {
      const low = r.text.toLowerCase();
      const tLow = (r.title || '').toLowerCase();
      let score = zhWords.length ? Math.max(0.01, Number(r.baseScore) || 0.01) : 0;
      for (const g of enGroups) {
        let best = 0;
        for (const v of g.vars) {
          const esc = v.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const hit = v.weight === W.enPrefix
            ? low.includes(v.term)
            : new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`).test(low);
          if (hit) {
            const s = v.weight * v.idf * (v.weight === W.enExact ? 1.5 : 1.0);
            if (s > best) best = s;
          }
        }
        if (best === 0 && (Number(r.baseScore) || 0) > 0) best = Math.min(2.0, Number(r.baseScore) * 0.25);
        if (tLow.includes(g.exact)) best += 0.5;
        score += best;
      }
      for (const zw of zhWords) {
        if (r.text.includes(zw)) score += 1.2;
        if ((r.title || '').includes(zw)) score += 0.5;
      }
      return {
        docId: r.docId,
        filePath: r.filePath,
        sourceType: r.sourceType,
        title: r.title,
        score: Number(score.toFixed(4)),
        snippet: buildSnippet(r.text, snippetTerms),
        locator: JSON.parse(r.locatorJson || '{}'),
      };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  function stats() {
    return {
      version: INDEX_VERSION,
      totalDocs: st.countDocs.get().c,
      totalChunks: st.countChunks.get().c,
      totalTerms: st.countTerms.get().c,
      enVocabSize: st.countEnVocab.get().c,
    };
  }

  return {
    load, save, upsertDoc, removeDoc, getDoc, pruneMissingFiles, search, stats,
    close: () => { if (!isShared) try { db.close(); } catch (_) {} },
  };
}

module.exports = {
  INDEX_VERSION,
  tokenizeDualChannel,
  tokenizeBilingual,
  parseQueryLanguage,
  stemEnglish,
  docIdOf,
  createBm25Index,
};
