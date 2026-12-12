'use strict';

/**
 * 零依赖本地 BM25 词法检索引擎（对齐 docs/AI_RAG_ARCHITECTURE.md Phase 1）
 * - 支持英文词元 + 中文单字/双字 2-gram 混合分词
 * - 索引落盘于 APP_DIR/rag/lexical/index.json（原子写，绝不污染用户工作区）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const MAX_CHUNKS_TOTAL = 20000;

function tokenizeBilingual(text) {
  const s = String(text || '').toLowerCase();
  const tokens = [];
  // 英文 / 数字词元
  const ascii = s.match(/[a-z0-9_]{2,}/g);
  if (ascii) {
    for (const w of ascii) tokens.push(w);
  }
  // 中文连续片段 -> 单字 + 双字 2-gram
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.push(run);
      } else {
        for (let i = 0; i < run.length; i++) {
          tokens.push(run[i]);
          if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

function buildSnippet(text, queryTokens, maxLen = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const low = clean.toLowerCase();
  let hitIdx = -1;
  for (const tok of queryTokens) {
    const idx = low.indexOf(tok);
    if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) hitIdx = idx;
  }
  if (hitIdx < 0) return clean.slice(0, maxLen) + '…';
  const start = Math.max(0, hitIdx - 32);
  const end = Math.min(clean.length, start + maxLen);
  return (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : '');
}

function docIdOf(filePath, sourceType = 'document') {
  return crypto.createHash('sha1').update(`${sourceType}:${filePath}`).digest('hex').slice(0, 16);
}

function createBm25Index({ indexDir }) {
  const indexFile = path.join(indexDir, 'index.json');
  const docs = new Map(); // docId -> { docId, filePath, sourceType, title, fingerprint, chunks: [...] }

  function load() {
    docs.clear();
    try {
      if (!fs.existsSync(indexFile)) return false;
      const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      if (raw && Array.isArray(raw.docs)) {
        for (const d of raw.docs) {
          if (d && d.docId && Array.isArray(d.chunks)) docs.set(d.docId, d);
        }
        return true;
      }
    } catch (_) { /* ignore corrupted cache and rebuild cleanly */ }
    return false;
  }

  function save() {
    fs.mkdirSync(indexDir, { recursive: true });
    const tmp = indexFile + '.' + process.pid + '.' + Date.now() + '.tmp';
    const payload = JSON.stringify({ version: 1, updatedAt: Date.now(), docs: Array.from(docs.values()) });
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, indexFile);
  }

  function totalChunksCount() {
    let n = 0;
    for (const d of docs.values()) n += d.chunks.length;
    return n;
  }

  function upsertDoc(doc) {
    if (!doc || !doc.docId || !Array.isArray(doc.chunks)) return false;
    const preparedChunks = [];
    for (const ch of doc.chunks) {
      const text = String((ch && ch.text) || '').trim();
      if (!text) continue;
      const tokens = tokenizeBilingual(text);
      if (!tokens.length) continue;
      const tf = Object.create(null);
      for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
      preparedChunks.push({
        chunkId: ch.chunkId || `${doc.docId}:${preparedChunks.length}`,
        text: text.slice(0, 1600),
        len: tokens.length,
        tf,
        locator: ch.locator || {},
      });
    }
    const prev = docs.get(doc.docId);
    const projected = totalChunksCount() - (prev ? prev.chunks.length : 0) + preparedChunks.length;
    if (projected > MAX_CHUNKS_TOTAL) return false;

    docs.set(doc.docId, {
      docId: doc.docId,
      filePath: doc.filePath || '',
      sourceType: doc.sourceType || 'document',
      title: doc.title || path.basename(doc.filePath || '') || 'Untitled',
      fingerprint: doc.fingerprint || '',
      chunks: preparedChunks,
    });
    return true;
  }

  function removeDoc(docId) {
    return docs.delete(docId);
  }

  function getDoc(docId) {
    return docs.get(docId) || null;
  }

  function pruneMissingFiles(allowedRoot) {
    let removed = 0;
    const normRoot = allowedRoot ? path.resolve(allowedRoot) : '';
    for (const [id, d] of Array.from(docs.entries())) {
      if (d.sourceType !== 'document' && d.sourceType !== 'epub' && d.sourceType !== 'subtitle') continue;
      if (normRoot && d.filePath && !path.resolve(d.filePath).startsWith(normRoot)) continue;
      if (d.filePath && !fs.existsSync(d.filePath)) {
        docs.delete(id);
        removed++;
      }
    }
    return removed;
  }

  function search(query, opts = {}) {
    const qTokens = Array.from(new Set(tokenizeBilingual(query)));
    if (!qTokens.length) return [];
    const limit = Math.max(1, Math.min(100, Number(opts.limit) || 20));
    const typeFilter = opts.sourceType ? new Set(String(opts.sourceType).split(',').map((x) => x.trim()).filter(Boolean)) : null;

    const allChunks = [];
    let totalLen = 0;
    const df = Object.create(null);

    for (const d of docs.values()) {
      if (typeFilter && !typeFilter.has(d.sourceType)) continue;
      for (const ch of d.chunks) {
        allChunks.push({ doc: d, ch });
        totalLen += ch.len;
        for (const qt of qTokens) {
          if (ch.tf[qt]) df[qt] = (df[qt] || 0) + 1;
        }
      }
    }

    const N = allChunks.length;
    if (!N) return [];
    const avgdl = totalLen / N || 1;
    const scored = [];

    for (const { doc, ch } of allChunks) {
      let score = 0;
      for (const qt of qTokens) {
        const f = ch.tf[qt] || 0;
        if (!f) continue;
        const n = df[qt] || 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        score += idf * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (ch.len / avgdl))));
      }
      // 标题命中轻微加权
      const titleLow = (doc.title || '').toLowerCase();
      for (const qt of qTokens) {
        if (titleLow.includes(qt)) score += 0.35;
      }
      if (score > 0) {
        scored.push({
          docId: doc.docId,
          filePath: doc.filePath,
          sourceType: doc.sourceType,
          title: doc.title,
          score: Number(score.toFixed(4)),
          snippet: buildSnippet(ch.text, qTokens),
          locator: ch.locator,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  function stats() {
    return { totalDocs: docs.size, totalChunks: totalChunksCount() };
  }

  return { load, save, upsertDoc, removeDoc, getDoc, pruneMissingFiles, search, stats };
}

module.exports = {
  tokenizeBilingual,
  docIdOf,
  createBm25Index,
};
