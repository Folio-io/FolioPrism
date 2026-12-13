'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const vm = require('node:vm');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const {
  INDEX_VERSION,
  tokenizeBilingual,
  tokenizeDualChannel,
  parseQueryLanguage,
  createBm25Index,
  docIdOf,
} = require(path.join(ROOT, 'src', 'server', 'rag_bm25'));
const { withServerHarness } = require('./helpers/install_harness');

function httpReq(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body != null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = Object.assign({}, headers);
    if (payload != null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: reqHeaders,
      agent: false,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

function buildMiniEpub(textContent) {
  const entries = [
    { name: 'META-INF/container.xml', data: '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>' },
    { name: 'content.opf', data: '<package><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>' },
    { name: 'ch1.xhtml', data: `<html><body><p>${textContent}</p></body></html>` },
  ];
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const e of entries) {
    const nb = Buffer.from(e.name, 'utf8');
    const rb = Buffer.from(e.data, 'utf8');
    const cb = zlib.deflateRawSync(rb);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(cb.length, 18);
    lfh.writeUInt32LE(rb.length, 22);
    lfh.writeUInt16LE(nb.length, 26);
    localParts.push(lfh, nb, cb);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(cb.length, 20);
    cd.writeUInt32LE(rb.length, 24);
    cd.writeUInt16LE(nb.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nb);
    offset += lfh.length + nb.length + cb.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('Batch 3: rag_bm25 tokenizes CJK+EN, ranks relevant docs higher, and persists atomically', () => {
  const toks = tokenizeBilingual('量子计算 Transformer architecture');
  assert.ok(toks.includes('量子'));
  assert.ok(toks.includes('计算'));
  assert.ok(toks.includes('transformer'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bm25-'));
  try {
    const idx = createBm25Index({ indexDir: tmpDir });
    idx.upsertDoc({
      docId: docIdOf('/a.md'),
      filePath: '/a.md',
      sourceType: 'document',
      title: 'Attention Paper',
      fingerprint: '1:100',
      chunks: [{ text: 'Transformer self-attention mechanism revolutionizes sequence modeling.', locator: { chunkIndex: 0 } }],
    });
    idx.upsertDoc({
      docId: docIdOf('/b.md'),
      filePath: '/b.md',
      sourceType: 'document',
      title: 'Cooking Notes',
      fingerprint: '1:100',
      chunks: [{ text: 'Boil water and add salt before pasta.', locator: { chunkIndex: 0 } }],
    });
    idx.save();

    const idx2 = createBm25Index({ indexDir: tmpDir });
    assert.equal(idx2.load(), true);
    const hits = idx2.search('transformer attention');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].filePath, '/a.md');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch 3: /api/search/index & /api/search/query enforce auth, Opt-In dir, incremental skip, EPUB/SRT indexing, and deleted file pruning', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-search-ws-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-search-out-'));
  const mdPath = path.join(wsDir, 'notes.md');
  const srtPath = path.join(wsDir, 'talk.srt');
  const epubPath = path.join(wsDir, 'book.epub');
  fs.writeFileSync(mdPath, '# 并发架构\nHTTP 409 optimistic concurrency loop in FolioPrism.\n', 'utf8');
  fs.writeFileSync(srtPath, '1\n00:00:02,000 --> 00:00:05,000\nSubtitles mention entanglement.\n', 'utf8');
  fs.writeFileSync(epubPath, buildMiniEpub('Epub chapter discusses relativistic electrodynamics.'));
  fs.writeFileSync(path.join(outsideDir, 'secret.md'), 'UltraSecretOutsideWorkspaceToken999\n', 'utf8');

  try {
    await withServerHarness({}, async ({ port, token }) => {
      const unauth = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=concurrency`);
      assert.equal(unauth.status, 401);

      const idx1 = await httpReq(`http://127.0.0.1:${port}/api/search/index`, {
        method: 'POST',
        headers: { 'X-Reader-Token': token },
        body: { dir: wsDir },
      });
      assert.equal(idx1.status, 200);
      assert.equal(idx1.json.indexedFiles, 3);
      assert.equal(idx1.json.skippedUnchanged, 0);

      // Second run skips unchanged files via mtime:size
      const idx2 = await httpReq(`http://127.0.0.1:${port}/api/search/index`, {
        method: 'POST',
        headers: { 'X-Reader-Token': token },
        body: { dir: wsDir },
      });
      assert.equal(idx2.status, 200);
      assert.equal(idx2.json.indexedFiles, 0);
      assert.equal(idx2.json.skippedUnchanged, 3);

      // Query hits MD, SRT, EPUB
      const qMd = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=optimistic+concurrency`, { headers: { 'X-Reader-Token': token } });
      assert.equal(qMd.status, 200);
      assert.equal(qMd.json.results[0].filePath, mdPath);

      const qEpub = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=electrodynamics`, { headers: { 'X-Reader-Token': token } });
      assert.equal(qEpub.json.results[0].sourceType, 'epub');
      assert.equal(qEpub.json.results[0].locator.chapterIndex, 0);

      const qSub = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=entanglement`, { headers: { 'X-Reader-Token': token } });
      assert.equal(qSub.json.results[0].sourceType, 'subtitle');

      // Outside file must NEVER be indexed (Opt-In)
      const qOut = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=UltraSecretOutsideWorkspaceToken999`, { headers: { 'X-Reader-Token': token } });
      assert.equal(qOut.json.results.length, 0);

      // Delete file -> re-index prunes ghost result
      fs.unlinkSync(srtPath);
      const idx3 = await httpReq(`http://127.0.0.1:${port}/api/search/index`, {
        method: 'POST',
        headers: { 'X-Reader-Token': token },
        body: { dir: wsDir },
      });
      assert.ok(idx3.json.pruned >= 1);
      const qSubAfter = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=entanglement`, { headers: { 'X-Reader-Token': token } });
      assert.equal(qSubAfter.json.results.length, 0);
    });
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Batch 3: command-palette opens on Ctrl+K, runs > commands on Enter, and traps Escape', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'features', 'command-palette.js'), 'utf8')
    .replace(/import\s+\{[^}]*\}\s+from\s+['"][^'"]+['"];\s*/g, '')
    .replace(/export\s+function\s+/g, 'function ');

  const docListeners = [];
  let inputVal = '';
  const makeNode = () => ({
    hidden: true,
    innerHTML: '',
    textContent: '',
    get value() { return inputVal; },
    set value(v) { inputVal = String(v); },
    focus() {},
    addEventListener() {},
    querySelector(sel) {
      if (sel === '#cmd-palette-input') return inputNode;
      if (sel === '#cmd-palette-list') return listNode;
      if (sel === '#cmd-palette-status') return statusNode;
      return makeNode();
    },
  });
  const inputNode = makeNode();
  const listNode = makeNode();
  const statusNode = makeNode();

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    escapeHtml: (s) => String(s),
    toast: () => {},
    state: { rootDir: '/ws' },
    api: async () => ({ results: [], totalDocs: 0, totalChunks: 0 }),
    apiPost: async () => ({ ok: true }),
    document: {
      body: { appendChild() {} },
      createElement: () => makeNode(),
      addEventListener: (ev, fn) => { if (ev === 'keydown') docListeners.push(fn); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;this.__exports = { initCommandPalette, openCommandPalette, closeCommandPalette, isCommandPaletteOpen };', sandbox);
  const mod = sandbox.__exports;

  let ran = 0;
  mod.initCommandPalette({
    commands: [{ title: 'Toggle Bilingual', keywords: 'bi', run: () => { ran++; } }],
  });

  // Ctrl+K opens palette
  let stopped = false;
  docListeners[0]({ ctrlKey: true, key: 'k', preventDefault() {}, stopImmediatePropagation() { stopped = true; } });
  assert.equal(mod.isCommandPaletteOpen(), true);
  assert.equal(stopped, true);

  // Enter runs first command
  docListeners[0]({ key: 'Enter', preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(ran, 1);
  assert.equal(mod.isCommandPaletteOpen(), false);

  // Reopen & Escape closes with stopImmediatePropagation
  mod.openCommandPalette('');
  let escStopped = false;
  docListeners[0]({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() { escStopped = true; } });
  assert.equal(mod.isCommandPaletteOpen(), false);
  assert.equal(escStopped, true);
});

/* ========================================================================== */
/* P0：汉英分离双通道分词 + 内存倒排索引验收测试                                  */
/* ========================================================================== */

test('P0-1: dual-channel language isolation (lang=en / lang=zh / lang=all and inline lang:zh / lang:en)', () => {
  const dual = tokenizeDualChannel('pdfLayout 与 rag_bm25 的 Transformer 注意力机制');
  const enTerms = dual.en.map((t) => t.term);
  const zhWords = dual.zh.filter((t) => t.kind === 'word').map((t) => t.term);
  const zhBigrams = dual.zh.filter((t) => t.kind === 'bigram').map((t) => t.term);
  assert.ok(enTerms.includes('pdf') && enTerms.includes('layout') && enTerms.includes('pdflayout'));
  assert.ok(enTerms.includes('rag') && enTerms.includes('bm25') && enTerms.includes('rag_bm25'));
  assert.ok(zhWords.includes('注意力'));
  assert.ok(zhBigrams.includes('注意') && zhBigrams.includes('意力'));
  assert.equal(zhWords.includes('的'), false, 'stopwords must be filtered from zh words');
  assert.equal(zhWords.includes('与'), false, 'stopwords must be filtered from zh words');

  assert.deepStrictEqual(parseQueryLanguage('lang:en attention', ''), { cleanQuery: 'attention', lang: 'en' });
  assert.deepStrictEqual(parseQueryLanguage('注意力 lang:zh', 'all'), { cleanQuery: '注意力', lang: 'zh' });
  assert.deepStrictEqual(parseQueryLanguage('Transformer 注意力', ''), { cleanQuery: 'Transformer 注意力', lang: 'all' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bm25-lang-'));
  try {
    const idx = createBm25Index({ indexDir: tmpDir });
    idx.upsertDoc({
      docId: docIdOf('/bilingual.md'),
      filePath: '/bilingual.md',
      sourceType: 'document',
      title: 'Bilingual Paper',
      fingerprint: '1:1',
      chunks: [{ text: 'Transformer attention mechanism 解释了注意力在序列建模中的核心作用。', locator: { chunkIndex: 0 } }],
    });
    idx.upsertDoc({
      docId: docIdOf('/en-only.md'),
      filePath: '/en-only.md',
      sourceType: 'document',
      title: 'English Paper',
      fingerprint: '1:2',
      chunks: [{ text: 'Transformer model uses multi-head attention across layers.', locator: { chunkIndex: 0 } }],
    });
    idx.upsertDoc({
      docId: docIdOf('/zh-only.md'),
      filePath: '/zh-only.md',
      sourceType: 'document',
      title: '中文论文',
      fingerprint: '1:3',
      chunks: [{ text: '注意力机制可以动态分配不同位置的权重。', locator: { chunkIndex: 0 } }],
    });

    // lang=en: 搜 attention 命中、搜 注意力 返回 0
    const enHit = idx.search('attention', { lang: 'en' });
    assert.ok(enHit.length >= 2);
    assert.equal(idx.search('注意力', { lang: 'en' }).length, 0);
    assert.equal(idx.search('lang:en 注意力').length, 0);

    // lang=zh: 搜 注意力 命中、搜 attention 返回 0
    const zhHit = idx.search('注意力', { lang: 'zh' });
    assert.ok(zhHit.length >= 2);
    assert.equal(idx.search('attention', { lang: 'zh' }).length, 0);
    assert.equal(idx.search('lang:zh attention').length, 0);

    // lang=all: 中英混搜 Transformer 注意力 精准命中且双语文档排第一
    const mixed = idx.search('Transformer 注意力', { lang: 'all' });
    assert.ok(mixed.length >= 1);
    assert.equal(mixed[0].filePath, '/bilingual.md');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2: Chinese anti-noise single-char convergence suppresses scattered chars while allowing explicit 1-char query', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bm25-zh-noise-'));
  try {
    const idx = createBm25Index({ indexDir: tmpDir });
    idx.upsertDoc({
      docId: docIdOf('/nn.md'),
      filePath: '/nn.md',
      sourceType: 'document',
      title: '深度学习',
      fingerprint: '1:1',
      chunks: [{ text: '深度神经网络在图像识别与自然语言处理中应用广泛。', locator: { chunkIndex: 0 } }],
    });

    const distractors = [
      '神话故事很精彩，经典著作值得细读，网球比赛精彩纷呈，联络方式已发送。',
      '神、经、网、络四字分散出现：神神神，经经经，网网网，络络络，刻意重复刷频。',
      '神秘的经历在网站与脉络之间交织，神采飞扬，经营有方，渔网结实，气氛热络。',
      '大神路过网吧时发现了一本经络图谱，神情专注地翻阅。',
      '神州大地风光壮丽，经济稳步前行，网速大幅提升，客商络绎不绝。',
    ];
    distractors.forEach((txt, i) => {
      idx.upsertDoc({
        docId: docIdOf(`/noise-${i}.md`),
        filePath: `/noise-${i}.md`,
        sourceType: 'document',
        title: `干扰文档 ${i}`,
        fingerprint: `1:${i + 10}`,
        chunks: [{ text: txt, locator: { chunkIndex: 0 } }],
      });
    });

    const hits = idx.search('神经网络');
    assert.equal(hits.length, 1, 'scattered single-char distractors must not match multi-char zh query');
    assert.equal(hits[0].filePath, '/nn.md');

    // 即使额外加入只含跨词 2-gram 巧合的文档（大神经过 -> 神经），完整“神经网络”仍稳居第 1
    idx.upsertDoc({
      docId: docIdOf('/partial-bigram.md'),
      filePath: '/partial-bigram.md',
      sourceType: 'document',
      title: '局部偶合文档',
      fingerprint: '1:99',
      chunks: [{ text: '大神经过网吧时顺手翻了翻经络图。', locator: { chunkIndex: 0 } }],
    });
    const hitsWithPartial = idx.search('神经网络');
    assert.equal(hitsWithPartial[0].filePath, '/nn.md');
    assert.ok(hitsWithPartial[0].score > (hitsWithPartial[1] ? hitsWithPartial[1].score : 0));

    // 显式单字查询仍可走单字通道命中
    const singleHits = idx.search('神');
    assert.equal(singleHits.length, 7, 'explicit 1-char zh query must match docs containing that char');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-3: English prefix match, camelCase/hyphen splitting, deterministic stemming, and exact > prefix scoring', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bm25-en-'));
  try {
    const idx = createBm25Index({ indexDir: tmpDir });
    idx.upsertDoc({
      docId: docIdOf('/tech.md'),
      filePath: '/tech.md',
      sourceType: 'document',
      title: 'Architecture Guide',
      fingerprint: '1:1',
      chunks: [{ text: 'The pdfLayout engine renders Transformer queries while indexing documents.', locator: { chunkIndex: 0 } }],
    });
    idx.upsertDoc({
      docId: docIdOf('/trans-exact.md'),
      filePath: '/trans-exact.md',
      sourceType: 'document',
      title: 'Shorthand Note',
      fingerprint: '1:2',
      chunks: [{ text: 'The trans module handles shorthand identifiers in logs.', locator: { chunkIndex: 0 } }],
    });

    // trans（前缀）、layout（驼峰子词）、pdf-layout（连字符拆分）均命中 /tech.md
    const transHits = idx.search('trans');
    assert.ok(transHits.some((r) => r.filePath === '/tech.md'), 'prefix trans must hit Transformer');
    assert.equal(transHits[0].filePath, '/trans-exact.md', 'exact word trans must outrank prefix hit Transformer');

    const fullHit = idx.search('transformer');
    const prefixHitOnTech = transHits.find((r) => r.filePath === '/tech.md');
    assert.equal(fullHit.length, 1);
    assert.ok(fullHit[0].score > prefixHitOnTech.score, 'exact full-word score must exceed prefix score');

    const layoutHits = idx.search('layout');
    assert.equal(layoutHits.length, 1);
    assert.equal(layoutHits[0].filePath, '/tech.md');

    const hyphenHits = idx.search('pdf-layout');
    assert.equal(hyphenHits.length, 1);
    assert.equal(hyphenHits[0].filePath, '/tech.md');

    // 轻量词尾归一：ies -> y, -ing, -s
    assert.equal(idx.search('query')[0].filePath, '/tech.md');
    assert.equal(idx.search('indexed')[0].filePath, '/tech.md');
    assert.equal(idx.search('document')[0].filePath, '/tech.md');

    // removeDoc 与 upsertDoc 覆盖均同步清理内存倒排与英文词表
    idx.removeDoc(docIdOf('/tech.md'));
    assert.equal(idx.search('transformer').length, 0);
    assert.equal(idx.search('pdf-layout').length, 0);

    // 前缀扩展上限验证：注入 40 个不同 pre* 词项，高频前 32 命中而低频尾部被截断防爆炸
    for (let i = 0; i < 40; i++) {
      const term = 'preword' + String(i).padStart(2, '0');
      const copies = i < 32 ? 3 : 1;
      const chunks = [];
      for (let c = 0; c < copies; c++) {
        chunks.push({ chunkId: `p${i}:${c}`, text: `${term} benchmark token`, locator: { chunkIndex: c } });
      }
      idx.upsertDoc({
        docId: docIdOf(`/prefix/${term}.md`),
        filePath: `/prefix/${term}.md`,
        sourceType: 'document',
        title: term,
        fingerprint: `p:${i}`,
        chunks,
      });
    }
    const cappedHits = idx.search('preword', { limit: 100 });
    const hitFiles = new Set(cappedHits.map((r) => r.filePath));
    assert.ok(hitFiles.has('/prefix/preword00.md'), 'high-df prefix term must be included in top-32');
    assert.ok(hitFiles.has('/prefix/preword31.md'), '32nd high-df prefix term must be included in top-32');
    assert.equal(hitFiles.has('/prefix/preword39.md'), false, 'low-df prefix term beyond top-32 must be capped');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-4: legacy version 1 index.json is ignored without error and rebuilt as version 2', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bm25-v1-'));
  try {
    const indexFile = path.join(tmpDir, 'index.json');
    fs.writeFileSync(
      indexFile,
      JSON.stringify({
        version: 1,
        updatedAt: 1700000000000,
        docs: [
          {
            docId: 'legacy01',
            filePath: '/legacy.md',
            sourceType: 'document',
            title: 'Legacy Doc',
            fingerprint: '1:10',
            chunks: [{ chunkId: 'legacy01:0', text: 'Legacy transformer note', len: 3, tf: { legacy: 1, transformer: 1 }, locator: {} }],
          },
        ],
      }),
      'utf8'
    );

    const idx = createBm25Index({ indexDir: tmpDir });
    assert.equal(idx.load(), false, 'load() must return false for legacy version: 1 index');
    assert.equal(idx.stats().totalDocs, 0);
    assert.equal(idx.search('transformer').length, 0);

    // 干净重建并持久化为 version: 2
    idx.upsertDoc({
      docId: docIdOf('/rebuilt.md'),
      filePath: '/rebuilt.md',
      sourceType: 'document',
      title: 'Rebuilt Doc',
      fingerprint: '2:20',
      chunks: [{ text: 'Rebuilt Transformer 神经网络 index.', locator: { chunkIndex: 0 } }],
    });
    idx.save();

    const persisted = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.equal(persisted.version, INDEX_VERSION);
    assert.equal(persisted.version, 2);

    const idx2 = createBm25Index({ indexDir: tmpDir });
    assert.equal(idx2.load(), true);
    assert.equal(idx2.search('trans 神经网络')[0].filePath, '/rebuilt.md');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-5: /api/search/query supports lang query param and inline lang:zh / lang:en directives', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-search-lang-http-'));
  const docPath = path.join(wsDir, 'bilingual.md');
  fs.writeFileSync(docPath, '# Transformer 注意力\nTransformer attention mechanism 与注意力机制详解。\n', 'utf8');

  try {
    await withServerHarness({}, async ({ port, token }) => {
      const idxRes = await httpReq(`http://127.0.0.1:${port}/api/search/index`, {
        method: 'POST',
        headers: { 'X-Reader-Token': token },
        body: { dir: wsDir },
      });
      assert.equal(idxRes.status, 200);

      const enOk = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=attention&lang=en`, {
        headers: { 'X-Reader-Token': token },
      });
      assert.equal(enOk.status, 200);
      assert.equal(enOk.json.lang, 'en');
      assert.equal(enOk.json.results.length, 1);

      const enBlockZh = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=${encodeURIComponent('注意力')}&lang=en`, {
        headers: { 'X-Reader-Token': token },
      });
      assert.equal(enBlockZh.status, 200);
      assert.equal(enBlockZh.json.results.length, 0);

      const zhInlineOk = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=${encodeURIComponent('lang:zh 注意力')}`, {
        headers: { 'X-Reader-Token': token },
      });
      assert.equal(zhInlineOk.status, 200);
      assert.equal(zhInlineOk.json.lang, 'zh');
      assert.equal(zhInlineOk.json.results.length, 1);

      const zhInlineBlockEn = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=${encodeURIComponent('lang:zh attention')}`, {
        headers: { 'X-Reader-Token': token },
      });
      assert.equal(zhInlineBlockEn.status, 200);
      assert.equal(zhInlineBlockEn.json.results.length, 0);

      const mixed = await httpReq(`http://127.0.0.1:${port}/api/search/query?q=${encodeURIComponent('trans 注意力')}`, {
        headers: { 'X-Reader-Token': token },
      });
      assert.equal(mixed.status, 200);
      assert.equal(mixed.json.lang, 'all');
      assert.equal(mixed.json.results.length, 1);
      assert.equal(mixed.json.results[0].filePath, docPath);
    });
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P0-6: performance baseline on 2,000 chunks completes mixed zh+en prefix query in < 15ms', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bm25-perf-'));
  try {
    const idx = createBm25Index({ indexDir: tmpDir });
    const topics = ['compiler', 'database', 'graphics', 'network', 'storage', 'parser', 'renderer', 'scheduler'];
    const zhTopics = ['编译器优化', '数据库事务', '图形渲染管线', '网络协议栈', '存储引擎设计', '语法解析器', '排版渲染器', '任务调度器'];

    // 注入 200 篇文档 x 10 切片 = 2,000 个切片（约 10% 含不同 trans* 前缀词，1 个目标切片含 Transformer + 注意力机制）
    for (let d = 0; d < 200; d++) {
      const chunks = [];
      for (let c = 0; c < 10; c++) {
        const g = d * 10 + c;
        const extraEn = g % 10 === 0 ? ` and trans${(g / 10) % 10}Service` : '';
        const text =
          g === 1337
            ? 'Target benchmark chunk: Transformer self-attention 与多头注意力机制在长文本检索中的高效实现。'
            : `Section ${g} covers ${topics[g % topics.length]}Module_${g % 40}${extraEn} with ${zhTopics[g % zhTopics.length]} 以及日常工程实践记录。`;
        chunks.push({ chunkId: `d${d}:c${c}`, text, locator: { chunkIndex: c } });
      }
      idx.upsertDoc({
        docId: docIdOf(`/perf/doc-${d}.md`),
        filePath: `/perf/doc-${d}.md`,
        sourceType: 'document',
        title: `Perf Doc ${d}`,
        fingerprint: `1:${d}`,
        chunks,
      });
    }

    assert.equal(idx.stats().totalChunks, 2000);

    // 预热一次使排序词表 enVocab 与 V8 JIT 就绪，再测单次中英混合前缀查询耗时
    idx.search('compiler');

    const t0 = performance.now();
    const hits = idx.search('trans 注意力');
    const elapsedMs = performance.now() - t0;

    assert.ok(hits.length >= 1);
    assert.equal(hits[0].filePath, '/perf/doc-133.md');
    assert.ok(idx.search('trans', { lang: 'en', limit: 100 }).some((r) => r.filePath === '/perf/doc-133.md'));
    assert.ok(elapsedMs < 15, `mixed zh+en prefix query on 2,000 chunks took ${elapsedMs.toFixed(2)}ms (expected < 15ms)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
