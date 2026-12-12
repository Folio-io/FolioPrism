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
const { tokenizeBilingual, createBm25Index, docIdOf } = require(path.join(ROOT, 'src', 'server', 'rag_bm25'));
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
