'use strict';

/**
 * 零依赖本地 BM25 词法检索引擎（底座层：仅依赖 node:* 内置模块）
 * - 汉英分离双通道分词：中文 Intl.Segmenter 主词 + 2-gram 兜底 + 单字收敛；英文驼峰/符号拆分 + 轻量词尾归一
 * - 内存倒排索引 postings + 排序英文词表 enVocab（二分查找 O(log V) 前缀匹配，上限前 32 高频词）
 * - 磁盘 index.json 结构升级为 version: 2，读到旧版 version: 1 自动忽略以触发干净重建
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const INDEX_VERSION = 2;
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const MAX_CHUNKS_TOTAL = 20000;
const MAX_PREFIX_EXPANSIONS = 32;

const WEIGHT_ZH_WORD = 1.0;
const WEIGHT_ZH_BIGRAM = 0.3;
const WEIGHT_ZH_CHAR_INDEX = 0.2;
const WEIGHT_ZH_CHAR_QUERY = 1.0;
const WEIGHT_EN_EXACT = 1.0;
const WEIGHT_EN_STEM = 0.85;
const WEIGHT_EN_PREFIX = 0.65;

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const LATIN_RUN_RE = /[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*/g;
const LANG_DIRECTIVE_RE = /(?:^|\s)lang:(all|zh|en)(?=\s|$)/gi;

const ZH_STOPWORDS = new Set([
  '的', '了', '在', '是', '和', '与', '也', '就', '都', '而', '及', '着', '把', '被', '等',
]);

let cachedZhSegmenter = null;
function getZhSegmenter() {
  if (cachedZhSegmenter === null) {
    cachedZhSegmenter =
      typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
        : false;
  }
  return cachedZhSegmenter || null;
}

function splitCamelCase(seg) {
  return String(seg || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(' ')
    .filter(Boolean);
}

/**
 * 确定性、低误伤英文词尾归一：ies -> y、复数去 -s/-es、长度 >= 5 去 -ing/-ed
 */
function stemEnglish(word) {
  if (!word || word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  if (word.length >= 5 && word.endsWith('ies')) {
    return word.slice(0, -3) + 'y';
  }
  if (word.length >= 5 && word.endsWith('ing')) {
    let base = word.slice(0, -3);
    if (base.length >= 4 && /([bcdfghjklmnpqrstvwxz])\1$/.test(base) && !/(?:ss|ll|ff|zz)$/.test(base)) {
      base = base.slice(0, -1);
    }
    return base.length >= 2 ? base : word;
  }
  if (word.length >= 5 && word.endsWith('ed') && !word.endsWith('eed')) {
    let base = word.slice(0, -2);
    if (base.length >= 4 && /([bcdfghjklmnpqrstvwxz])\1$/.test(base) && !/(?:ss|ll|ff|zz)$/.test(base)) {
      base = base.slice(0, -1);
    }
    return base.length >= 2 ? base : word;
  }
  if (word.length >= 5 && /(?:ches|shes|xes|zes|sses|oes)$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.length >= 4 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * 汉英分离双通道分词器：
 * - mode: 'index'（默认）用于建索引，产出 zh(word/bigram/char) 与 en(exact/part/stem)
 * - mode: 'query' 用于查询，执行中文单字收敛规则（总汉字数 >= 2 时禁止单字召回）
 */
function tokenizeDualChannel(text, opts) {
  const mode = opts && opts.mode === 'query' ? 'query' : 'index';
  const raw = String(text || '');
  const zh = [];
  const en = [];

  // 1) 中文通道（CJK 脚本流）
  const cjkRuns = raw.match(CJK_RUN_RE) || [];
  let zhCharCount = 0;
  for (const run of cjkRuns) zhCharCount += run.length;

  let zhPrimaryCount = 0;
  const segmenter = getZhSegmenter();

  if (mode === 'query' && zhCharCount === 1) {
    const ch = cjkRuns[0];
    if (ch && !ZH_STOPWORDS.has(ch)) {
      zh.push({ lang: 'zh', kind: 'char', term: ch, key: 'zh:c:' + ch, weight: WEIGHT_ZH_CHAR_QUERY });
      zhPrimaryCount = 1;
    }
  } else if (zhCharCount > 0) {
    for (const run of cjkRuns) {
      if (segmenter) {
        for (const part of segmenter.segment(run)) {
          if (!part.isWordLike) continue;
          const seg = part.segment;
          if (!seg || ZH_STOPWORDS.has(seg)) continue;
          if (seg.length >= 2) {
            zh.push({ lang: 'zh', kind: 'word', term: seg, key: 'zh:w:' + seg, weight: WEIGHT_ZH_WORD });
            zhPrimaryCount++;
          } else if (mode === 'index') {
            zhPrimaryCount++;
          }
        }
      } else if (run.length >= 2) {
        zhPrimaryCount += Math.ceil(run.length / 2);
      }

      if (run.length >= 2) {
        for (let i = 0; i < run.length - 1; i++) {
          const bg = run.slice(i, i + 2);
          zh.push({ lang: 'zh', kind: 'bigram', term: bg, key: 'zh:b:' + bg, weight: WEIGHT_ZH_BIGRAM });
        }
      }

      // 单字仅在建索引阶段写入独立 zh:c: 通道；查询长度 >= 2 时不产出单字词元
      if (mode === 'index') {
        for (let i = 0; i < run.length; i++) {
          const ch = run[i];
          if (!ZH_STOPWORDS.has(ch)) {
            zh.push({ lang: 'zh', kind: 'char', term: ch, key: 'zh:c:' + ch, weight: WEIGHT_ZH_CHAR_INDEX });
          }
        }
      }
    }
  }

  // 2) 英文/数字通道（Latin 脚本流）
  const latinRuns = raw.match(LATIN_RUN_RE) || [];
  let enWordCount = 0;
  for (const span of latinRuns) {
    const rawLower = span.toLowerCase();
    const emitted = new Set();
    let spanProduced = false;

    const pushEn = (term, kind, weight) => {
      if (!term || term.length < 2 || emitted.has(term)) return;
      emitted.add(term);
      en.push({ lang: 'en', kind, term, key: 'en:' + term, weight });
      spanProduced = true;
    };

    const delimParts = span.split(/[_-]+/).filter(Boolean);
    const subParts = [];
    for (const dp of delimParts) {
      for (const cp of splitCamelCase(dp)) {
        const low = cp.toLowerCase();
        if (low.length >= 2) subParts.push(low);
      }
    }

    if (rawLower.length >= 2) {
      pushEn(rawLower, 'exact', WEIGHT_EN_EXACT);
    }
    for (const part of subParts) {
      pushEn(part, 'part', WEIGHT_EN_EXACT);
    }

    // 词干归一：保留原词并补充确定性词干
    const stemSources = subParts.length ? subParts : (rawLower.length >= 2 ? [rawLower] : []);
    for (const src of stemSources) {
      const stem = stemEnglish(src);
      if (stem && stem !== src && stem.length >= 2) {
        pushEn(stem, 'stem', WEIGHT_EN_STEM);
      }
    }

    if (spanProduced) enWordCount++;
  }

  const docLen = Math.max(1, zhPrimaryCount + enWordCount);
  return { zh, en, zhCharCount, enWordCount, docLen };
}

/**
 * 向后兼容导出：保留 flat string[] 返回形式（量子、计算、transformer 等均命中）
 */
function tokenizeBilingual(text) {
  const dual = tokenizeDualChannel(text, { mode: 'index' });
  const out = [];
  for (const tok of dual.en) {
    if (tok.kind !== 'stem') out.push(tok.term);
  }
  for (const tok of dual.zh) {
    if (tok.kind === 'word' || tok.kind === 'bigram' || (dual.zhCharCount === 1 && tok.kind === 'char')) {
      out.push(tok.term);
    }
  }
  return out;
}

function normalizeLang(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'zh' || v === 'en' || v === 'all') return v;
  return '';
}

/**
 * 解析查询语言过滤器：支持 query 参数 lang=all|zh|en 与查询词内联指令 lang:zh / lang:en
 */
function parseQueryLanguage(rawQuery, explicitLang) {
  let inlineLang = '';
  const stripped = String(rawQuery || '').replace(LANG_DIRECTIVE_RE, (_m, g1) => {
    inlineLang = String(g1 || '').toLowerCase();
    return ' ';
  });
  const cleanQuery = stripped.replace(/\s+/g, ' ').trim();
  const lang = inlineLang || normalizeLang(explicitLang) || 'all';
  return { cleanQuery, lang };
}

function buildSnippet(text, queryTerms, maxLen = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const low = clean.toLowerCase();
  let hitIdx = -1;
  for (const tok of queryTerms) {
    if (!tok) continue;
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

function lowerBound(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function chunkKeyOf(docId, chunkId) {
  return docId + '\u0000' + chunkId;
}

function createBm25Index({ indexDir }) {
  const indexFile = path.join(indexDir, 'index.json');
  const docs = new Map(); // docId -> docRecord（持久化结构）
  const chunkIndex = new Map(); // chunkKey -> { doc, ch, titleLow, titleEnSet }
  const postings = new Map(); // termKey -> Map<chunkKey, tf>
  const enTermSet = new Set(); // 英文 bare term 集合，与 postings 中的 en:* 保持同步
  let enVocab = []; // 排序去重后的英文词表，用于 O(log V) 二分前缀查找
  let enVocabDirty = false;
  let totalChunks = 0;
  let totalLen = 0;
  const typeStats = new Map(); // sourceType -> { count, totalLen }

  function clearMemory() {
    docs.clear();
    chunkIndex.clear();
    postings.clear();
    enTermSet.clear();
    enVocab = [];
    enVocabDirty = false;
    totalChunks = 0;
    totalLen = 0;
    typeStats.clear();
  }

  function ensureEnVocab() {
    if (!enVocabDirty) return enVocab;
    enVocab = Array.from(enTermSet).sort();
    enVocabDirty = false;
    return enVocab;
  }

  function addTypeStat(sourceType, len) {
    let st = typeStats.get(sourceType);
    if (!st) {
      st = { count: 0, totalLen: 0 };
      typeStats.set(sourceType, st);
    }
    st.count++;
    st.totalLen += len;
  }

  function removeTypeStat(sourceType, len) {
    const st = typeStats.get(sourceType);
    if (!st) return;
    st.count--;
    st.totalLen -= len;
    if (st.count <= 0) typeStats.delete(sourceType);
  }

  function buildTitleMeta(doc) {
    const titleLow = String(doc.title || '').toLowerCase();
    const titleEnSet = new Set();
    if (doc.title) {
      const dual = tokenizeDualChannel(doc.title, { mode: 'index' });
      for (const t of dual.en) titleEnSet.add(t.term);
    }
    return { titleLow, titleEnSet };
  }

  function indexDocInMemory(doc) {
    const { titleLow, titleEnSet } = buildTitleMeta(doc);
    for (const ch of doc.chunks) {
      const ck = chunkKeyOf(doc.docId, ch.chunkId);
      const len = Number(ch.len) > 0 ? Number(ch.len) : 1;
      chunkIndex.set(ck, { doc, ch, titleLow, titleEnSet });
      totalChunks++;
      totalLen += len;
      addTypeStat(doc.sourceType, len);

      const tfObj = ch.tf || {};
      for (const termKey of Object.keys(tfObj)) {
        const freq = tfObj[termKey];
        if (!freq) continue;
        let map = postings.get(termKey);
        if (!map) {
          map = new Map();
          postings.set(termKey, map);
          if (termKey.startsWith('en:')) {
            enTermSet.add(termKey.slice(3));
            enVocabDirty = true;
          }
        }
        map.set(ck, freq);
      }
    }
  }

  function unindexDocInMemory(doc) {
    for (const ch of doc.chunks) {
      const ck = chunkKeyOf(doc.docId, ch.chunkId);
      if (!chunkIndex.delete(ck)) continue;
      const len = Number(ch.len) > 0 ? Number(ch.len) : 1;
      totalChunks--;
      totalLen -= len;
      removeTypeStat(doc.sourceType, len);

      const tfObj = ch.tf || {};
      for (const termKey of Object.keys(tfObj)) {
        const map = postings.get(termKey);
        if (!map) continue;
        map.delete(ck);
        if (map.size === 0) {
          postings.delete(termKey);
          if (termKey.startsWith('en:')) {
            enTermSet.delete(termKey.slice(3));
            enVocabDirty = true;
          }
        }
      }
    }
  }

  function load() {
    clearMemory();
    try {
      if (!fs.existsSync(indexFile)) return false;
      const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      // 兼容性守卫：仅接受 version === 2；旧版 version: 1 自动忽略并返回 false 触发干净重建
      if (!raw || raw.version !== INDEX_VERSION || !Array.isArray(raw.docs)) {
        return false;
      }
      for (const d of raw.docs) {
        if (!d || !d.docId || !Array.isArray(d.chunks)) continue;
        const cleanChunks = [];
        for (const ch of d.chunks) {
          if (!ch || !ch.chunkId || !ch.tf || typeof ch.tf !== 'object') continue;
          cleanChunks.push(ch);
        }
        const docRecord = {
          docId: d.docId,
          filePath: d.filePath || '',
          sourceType: d.sourceType || 'document',
          title: d.title || path.basename(d.filePath || '') || 'Untitled',
          fingerprint: d.fingerprint || '',
          chunks: cleanChunks,
        };
        docs.set(docRecord.docId, docRecord);
        indexDocInMemory(docRecord);
      }
      ensureEnVocab();
      return true;
    } catch (_) {
      clearMemory();
      return false;
    }
  }

  function save() {
    fs.mkdirSync(indexDir, { recursive: true });
    const tmp =
      indexFile + '.' + process.pid + '.' + Date.now() + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    const payload = JSON.stringify({
      version: INDEX_VERSION,
      updatedAt: Date.now(),
      docs: Array.from(docs.values()),
    });
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, indexFile);
  }

  function upsertDoc(doc) {
    if (!doc || !doc.docId || !Array.isArray(doc.chunks)) return false;
    const preparedChunks = [];
    const seenIds = new Set();

    for (const ch of doc.chunks) {
      const text = String((ch && ch.text) || '').trim();
      if (!text) continue;
      const dual = tokenizeDualChannel(text, { mode: 'index' });
      if (!dual.zh.length && !dual.en.length) continue;

      const tf = Object.create(null);
      for (const t of dual.zh) tf[t.key] = (tf[t.key] || 0) + 1;
      for (const t of dual.en) tf[t.key] = (tf[t.key] || 0) + 1;

      let cid = (ch && ch.chunkId) ? String(ch.chunkId) : `${doc.docId}:${preparedChunks.length}`;
      if (seenIds.has(cid)) cid = `${cid}:${preparedChunks.length}`;
      seenIds.add(cid);

      preparedChunks.push({
        chunkId: cid,
        text: text.slice(0, 1600),
        len: dual.docLen,
        tf,
        locator: (ch && ch.locator) || {},
      });
    }

    const prev = docs.get(doc.docId);
    const projected = totalChunks - (prev ? prev.chunks.length : 0) + preparedChunks.length;
    if (projected > MAX_CHUNKS_TOTAL) return false;

    if (prev) unindexDocInMemory(prev);

    const nextDoc = {
      docId: doc.docId,
      filePath: doc.filePath || '',
      sourceType: doc.sourceType || 'document',
      title: doc.title || path.basename(doc.filePath || '') || 'Untitled',
      fingerprint: doc.fingerprint || '',
      chunks: preparedChunks,
    };
    docs.set(nextDoc.docId, nextDoc);
    indexDocInMemory(nextDoc);
    return true;
  }

  function removeDoc(docId) {
    const prev = docs.get(docId);
    if (!prev) return false;
    unindexDocInMemory(prev);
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
        if (removeDoc(id)) removed++;
      }
    }
    return removed;
  }

  /**
   * 在排序词表 enVocab 中做 O(log V) 二分前缀查找，按文档频次降序截取前 maxCount 个高频词
   */
  function findEnPrefixTerms(prefix, maxCount) {
    if (!prefix || prefix.length < 2 || !enVocab.length) return [];
    const start = lowerBound(enVocab, prefix);
    const matches = [];
    for (let i = start; i < enVocab.length; i++) {
      const term = enVocab[i];
      if (!term.startsWith(prefix)) break;
      if (term === prefix) continue;
      const pm = postings.get('en:' + term);
      if (!pm || !pm.size) continue;
      matches.push({ term, df: pm.size });
    }
    if (matches.length <= maxCount) return matches.map((m) => m.term);
    matches.sort((a, b) => (b.df - a.df) || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
    return matches.slice(0, maxCount).map((m) => m.term);
  }

  function buildQueryGroups(cleanQuery, lang) {
    const qDual = tokenizeDualChannel(cleanQuery, { mode: 'query' });
    const groups = [];
    const snippetTerms = [];

    if (lang === 'all' || lang === 'zh') {
      const seenZhKeys = new Set();
      for (const tok of qDual.zh) {
        if (seenZhKeys.has(tok.key)) continue;
        seenZhKeys.add(tok.key);
        groups.push({
          lang: 'zh',
          displayTerm: tok.term,
          titleWeight: tok.weight,
          variants: [{ key: tok.key, term: tok.term, weight: tok.weight }],
        });
        if (tok.kind === 'word' || tok.kind === 'char') snippetTerms.push(tok.term);
      }
      for (const tok of qDual.zh) {
        if (tok.kind === 'bigram' && !snippetTerms.includes(tok.term)) snippetTerms.push(tok.term);
      }
    }

    if (lang === 'all' || lang === 'en') {
      ensureEnVocab();
      const seenEnBase = new Set();
      for (const tok of qDual.en) {
        if (tok.kind === 'stem') continue;
        if (seenEnBase.has(tok.term)) continue;
        seenEnBase.add(tok.term);
        snippetTerms.push(tok.term);

        const variants = [{ key: 'en:' + tok.term, term: tok.term, weight: WEIGHT_EN_EXACT }];
        const seenVar = new Set([tok.term]);

        const stem = stemEnglish(tok.term);
        if (stem && stem !== tok.term && !seenVar.has(stem)) {
          seenVar.add(stem);
          variants.push({ key: 'en:' + stem, term: stem, weight: WEIGHT_EN_STEM });
        }

        if (tok.term.length >= 2) {
          const prefixTerms = findEnPrefixTerms(tok.term, MAX_PREFIX_EXPANSIONS);
          for (const pTerm of prefixTerms) {
            if (seenVar.has(pTerm)) continue;
            seenVar.add(pTerm);
            variants.push({ key: 'en:' + pTerm, term: pTerm, weight: WEIGHT_EN_PREFIX });
          }
        }

        groups.push({
          lang: 'en',
          displayTerm: tok.term,
          titleWeight: WEIGHT_EN_EXACT,
          variants,
        });
      }
    }

    return { groups, snippetTerms };
  }

  function search(rawQuery, opts = {}) {
    const { cleanQuery, lang } = parseQueryLanguage(rawQuery, opts.lang);
    if (!cleanQuery) return [];

    const limit = Math.max(1, Math.min(100, Number(opts.limit) || 20));
    const typeFilter = opts.sourceType
      ? new Set(String(opts.sourceType).split(',').map((x) => x.trim()).filter(Boolean))
      : null;

    let N = 0;
    let sumLen = 0;
    if (typeFilter) {
      for (const st of typeFilter) {
        const info = typeStats.get(st);
        if (info) {
          N += info.count;
          sumLen += info.totalLen;
        }
      }
    } else {
      N = totalChunks;
      sumLen = totalLen;
    }
    if (!N) return [];
    const avgdl = sumLen / N || 1;

    const { groups, snippetTerms } = buildQueryGroups(cleanQuery, lang);
    if (!groups.length) return [];

    // 仅遍历命中词的 posting list；单变体直接累加，多变体（exact/stem/prefix）取 DisMax
    const chunkScores = new Map();
    const k1Plus1 = BM25_K1 + 1;
    const k1OneMinusB = BM25_K1 * (1 - BM25_B);
    const k1BOverAvgdl = (BM25_K1 * BM25_B) / avgdl;

    const scoreVariant = (v, targetMap, accumulate) => {
      const postingMap = postings.get(v.key);
      if (!postingMap || postingMap.size === 0) return;
      let df = postingMap.size;
      if (typeFilter) {
        df = 0;
        for (const ck of postingMap.keys()) {
          const entry = chunkIndex.get(ck);
          if (entry && typeFilter.has(entry.doc.sourceType)) df++;
        }
        if (!df) return;
      }
      const wIdf = v.weight * Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const [ck, tf] of postingMap.entries()) {
        const entry = chunkIndex.get(ck);
        if (!entry) continue;
        if (typeFilter && !typeFilter.has(entry.doc.sourceType)) continue;
        const termScore = wIdf * ((tf * k1Plus1) / (tf + k1OneMinusB + k1BOverAvgdl * (entry.ch.len || 1)));
        const prev = targetMap.get(ck);
        if (accumulate) {
          targetMap.set(ck, (prev || 0) + termScore);
        } else if (prev === undefined || termScore > prev) {
          targetMap.set(ck, termScore);
        }
      }
    };

    for (const group of groups) {
      if (group.variants.length === 1) {
        scoreVariant(group.variants[0], chunkScores, true);
        continue;
      }
      const groupBest = new Map();
      for (const v of group.variants) scoreVariant(v, groupBest, false);
      for (const [ck, s] of groupBest.entries()) {
        chunkScores.set(ck, (chunkScores.get(ck) || 0) + s);
      }
    }

    if (!chunkScores.size) return [];

    // 仅对倒排召回的候选切片做通道隔离的轻量标题加权（按 docId 缓存避免重复扫描）
    const titleBoostCache = new Map();
    const scored = [];
    for (const [ck, baseScore] of chunkScores.entries()) {
      const entry = chunkIndex.get(ck);
      if (!entry) continue;
      const did = entry.doc.docId;
      let boost = titleBoostCache.get(did);
      if (boost === undefined) {
        boost = 0;
        for (const group of groups) {
          if (group.lang === 'zh') {
            if (group.displayTerm && entry.titleLow.includes(group.displayTerm)) {
              boost += 0.35 * group.titleWeight;
            }
          } else if (group.lang === 'en') {
            if (entry.titleEnSet.has(group.displayTerm)) {
              boost += 0.35 * WEIGHT_EN_EXACT;
            } else {
              for (let i = 1; i < group.variants.length; i++) {
                if (entry.titleEnSet.has(group.variants[i].term)) {
                  boost += 0.35 * group.variants[i].weight;
                  break;
                }
              }
            }
          }
        }
        titleBoostCache.set(did, boost);
      }
      scored.push({ entry, score: baseScore + boost });
    }

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);
    return top.map(({ entry, score }) => ({
      docId: entry.doc.docId,
      filePath: entry.doc.filePath,
      sourceType: entry.doc.sourceType,
      title: entry.doc.title,
      score: Number(score.toFixed(4)),
      snippet: buildSnippet(entry.ch.text, snippetTerms),
      locator: entry.ch.locator,
    }));
  }

  function stats() {
    return {
      version: INDEX_VERSION,
      totalDocs: docs.size,
      totalChunks,
      totalTerms: postings.size,
      enVocabSize: enTermSet.size,
    };
  }

  return { load, save, upsertDoc, removeDoc, getDoc, pruneMissingFiles, search, stats };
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
