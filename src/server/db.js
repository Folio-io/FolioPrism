'use strict';

/**
 * 统一内置 SQLite 数据内核（基于 node:sqlite，零第三方依赖）
 * 统一承载 kv_state、annotations、vocab、text_cache、本地词典与全文索引数据，
 * 启用 WAL + 64MB mmap，首次打开自动幂等导入历史 JSON 数据。
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DB_CACHE = new Map(); // resolvedAppDir -> handle
const SERVER_HOOKS = new WeakSet();

const SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA mmap_size = 67108864;
  PRAGMA temp_store = MEMORY;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS kv_state (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS annotations (
    path_hash TEXT PRIMARY KEY,
    file_path TEXT NOT NULL DEFAULT '',
    sample_hash TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0,
    items_json TEXT NOT NULL DEFAULT '[]',
    count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_anno_sample ON annotations(sample_hash);
  CREATE TABLE IF NOT EXISTS vocab (
    word_key TEXT PRIMARY KEY,
    word TEXT NOT NULL,
    data_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS text_cache (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS dict (
    word TEXT PRIMARY KEY,
    phonetic TEXT NOT NULL DEFAULT '',
    meanings_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pdf_translations (
    doc_sig TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    block_id TEXT NOT NULL,
    page INTEGER NOT NULL DEFAULT 1,
    src_hash TEXT NOT NULL DEFAULT '',
    translated_text TEXT NOT NULL,
    is_manual INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (doc_sig, target_lang, block_id)
  );
  CREATE INDEX IF NOT EXISTS idx_pdf_tr_doc ON pdf_translations(doc_sig, target_lang, page);
`;

function tryReadJsonSync(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const v = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch (_) { return null; }
}

function openAppDb(appDir) {
  const root = path.resolve(String(appDir || '.'));
  const existing = DB_CACHE.get(root);
  if (existing && !existing.closed) return existing;

  fs.mkdirSync(root, { recursive: true });
  const dbPath = path.join(root, 'folioprism.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);

  const stmts = {
    getMeta: db.prepare('SELECT v FROM meta WHERE k = ?'),
    setMeta: db.prepare('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
    allKv: db.prepare('SELECT k, v, rev, updated_at FROM kv_state'),
    getKv: db.prepare('SELECT k, v, rev, updated_at FROM kv_state WHERE k = ?'),
    putKv: db.prepare('INSERT INTO kv_state(k, v, rev, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, rev = excluded.rev, updated_at = excluded.updated_at'),
    delKv: db.prepare('DELETE FROM kv_state WHERE k = ?'),
    clearKv: db.prepare('DELETE FROM kv_state'),
    getAnno: db.prepare('SELECT * FROM annotations WHERE path_hash = ?'),
    allAnno: db.prepare('SELECT * FROM annotations'),
    bySampleAnno: db.prepare('SELECT * FROM annotations WHERE sample_hash = ? AND path_hash != ? AND count > 0 ORDER BY updated_at DESC'),
    putAnno: db.prepare('INSERT INTO annotations(path_hash, file_path, sample_hash, updated_at, items_json, count) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(path_hash) DO UPDATE SET file_path = excluded.file_path, sample_hash = excluded.sample_hash, updated_at = excluded.updated_at, items_json = excluded.items_json, count = excluded.count'),
    clearAnno: db.prepare('DELETE FROM annotations'),
    allVocab: db.prepare('SELECT word_key, word, data_json, updated_at FROM vocab ORDER BY updated_at DESC'),
    getVocab: db.prepare('SELECT word_key, word, data_json, updated_at FROM vocab WHERE word_key = ?'),
    putVocab: db.prepare('INSERT INTO vocab(word_key, word, data_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(word_key) DO UPDATE SET word = excluded.word, data_json = excluded.data_json, updated_at = excluded.updated_at'),
    clearVocab: db.prepare('DELETE FROM vocab'),
    getPdfTrDoc: db.prepare('SELECT block_id, page, src_hash, translated_text, is_manual, updated_at FROM pdf_translations WHERE doc_sig = ? AND target_lang = ? ORDER BY page ASC, block_id ASC'),
    putPdfTr: db.prepare('INSERT INTO pdf_translations(doc_sig, target_lang, block_id, page, src_hash, translated_text, is_manual, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(doc_sig, target_lang, block_id) DO UPDATE SET page = excluded.page, src_hash = excluded.src_hash, translated_text = excluded.translated_text, is_manual = excluded.is_manual, updated_at = excluded.updated_at'),
    delPdfTrDoc: db.prepare('DELETE FROM pdf_translations WHERE doc_sig = ? AND target_lang = ?'),
    delPdfTrAuto: db.prepare('DELETE FROM pdf_translations WHERE doc_sig = ? AND target_lang = ? AND is_manual = 0'),
  };

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
  }

  function getMetaInt(k, fallback = 0) {
    const row = stmts.getMeta.get(k);
    const n = row ? Number(row.v) : NaN;
    return Number.isFinite(n) ? n : fallback;
  }

  function importLegacyIfNeeded() {
    if (stmts.getMeta.get('legacy_imported')) return;
    tx(() => {
      if (stmts.getMeta.get('legacy_imported')) return;
      // 1) state.json
      const stRaw = tryReadJsonSync(path.join(root, 'state.json'));
      if (stRaw && stRaw.values && typeof stRaw.values === 'object' && !Array.isArray(stRaw.values)) {
        const rev = Number.isFinite(Number(stRaw.revision)) ? Math.floor(Number(stRaw.revision)) : 0;
        const ts = Number.isFinite(Number(stRaw.updatedAt)) ? Math.floor(Number(stRaw.updatedAt)) : Date.now();
        const keyRevs = stRaw.keyRevisions && typeof stRaw.keyRevisions === 'object' ? stRaw.keyRevisions : {};
        for (const [k, v] of Object.entries(stRaw.values)) {
          if (typeof v === 'string') stmts.putKv.run(k, v, Number.isFinite(Number(keyRevs[k])) ? Math.floor(Number(keyRevs[k])) : rev, ts);
        }
        stmts.setMeta.run('state_rev', String(rev));
        stmts.setMeta.run('state_updated_at', String(ts));
      }
      // 2) vocab/vocab.json
      const vcRaw = tryReadJsonSync(path.join(root, 'vocab', 'vocab.json'));
      if (vcRaw && Array.isArray(vcRaw.items)) {
        for (const it of vcRaw.items) {
          if (!it || typeof it.word !== 'string' || !it.word.trim()) continue;
          const wk = it.word.replace(/\s+/g, ' ').trim().toLowerCase();
          stmts.putVocab.run(wk, it.word, JSON.stringify(it), Number(it.updatedAt) || Date.now());
        }
      }
      // 3) annotations/*.json
      const annDir = path.join(root, 'annotations');
      if (fs.existsSync(annDir)) {
        for (const f of fs.readdirSync(annDir)) {
          if (!/^[0-9a-f]{40}\.json$/i.test(f)) continue;
          const rec = tryReadJsonSync(path.join(annDir, f));
          if (!rec || !Array.isArray(rec.items)) continue;
          const ph = f.slice(0, 40).toLowerCase();
          stmts.putAnno.run(ph, rec.filePath || '', rec.sampleHash || '', Number(rec.updatedAt) || Date.now(), JSON.stringify(rec.items), rec.items.length);
        }
      }
      stmts.setMeta.run('legacy_imported', '1');
    });
  }

  importLegacyIfNeeded();

  const handle = {
    db,
    dbPath,
    appDir: root,
    stmts,
    closed: false,
    tx,
    getMetaInt,
    setMeta: (k, v) => stmts.setMeta.run(k, String(v)),
    getMeta: (k) => { const r = stmts.getMeta.get(k); return r ? r.v : null; },
    onSearchSync: null,
    notifySearch(event) {
      if (typeof handle.onSearchSync === 'function') {
        try { handle.onSearchSync(event); } catch (_) {}
      }
    },
    close() {
      if (handle.closed) return;
      handle.closed = true;
      DB_CACHE.delete(root);
      try { db.close(); } catch (_) {}
    },
  };

  DB_CACHE.set(root, handle);
  return handle;
}

function attachServerClose(req, appDir) {
  const srv = req && req.socket && req.socket.server;
  if (!srv || SERVER_HOOKS.has(srv)) return;
  SERVER_HOOKS.add(srv);
  srv.once('close', () => closeAppDb(appDir));
}

function closeAppDb(appDir) {
  const root = path.resolve(String(appDir || '.'));
  const h = DB_CACHE.get(root);
  if (h) h.close();
}

function closeAllDbs() {
  for (const h of Array.from(DB_CACHE.values())) h.close();
}

process.on('exit', closeAllDbs);

module.exports = {
  openAppDb,
  closeAppDb,
  closeAllDbs,
  attachServerClose,
};
