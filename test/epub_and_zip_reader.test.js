'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const { parseZipBuffer, normalizeZipEntryPath, resolveZipRelativePath } = require(path.join(ROOT, 'src', 'server', 'zip'));
const { withServerHarness, waitForCondition } = require('./helpers/install_harness');
const { createDomHarness } = require('./helpers/render_harness');

/**
 * 极简纯 Node ZIP 打包器（用于构造真实 Store/Deflate EPUB 与恶意 Zip Slip / Zip Bomb 样本）
 */
function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const rawBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data || ''), 'utf8');
    const method = ent.deflate ? 8 : 0;
    const compBuf = method === 8 ? zlib.deflateRawSync(rawBuf) : rawBuf;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(ent.fakeUncompSize != null ? ent.fakeUncompSize : rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lfh, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(ent.fakeUncompSize != null ? ent.fakeUncompSize : rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + compBuf.length;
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

function buildSampleEpub({ title = 'Quantum Notes', ch1Body = '<p>Hello EPUB</p>' } = {}) {
  const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const opfXml = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>Ada</dc:creator></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/><item id="img1" href="images/fig.png" media-type="image/png"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`;
  const navXml = `<html xmlns="http://www.w3.org/1999/xhtml"><body><nav><ol><li><a href="text/ch1.xhtml">Chapter One</a></li><li><a href="text/ch2.xhtml">Chapter Two</a></li></ol></nav></body></html>`;
  const ch1 = `<html><body><h1>Intro</h1>${ch1Body}<img src="../images/fig.png"/><a href="ch2.xhtml">Next</a><script>alert(1)</script></body></html>`;
  const ch2 = `<html><body><h1>Second</h1><p>Page two content</p></body></html>`;
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  return buildZip([
    { name: 'mimetype', data: 'application/epub+zip', deflate: false },
    { name: 'META-INF/container.xml', data: containerXml, deflate: true },
    { name: 'OEBPS/content.opf', data: opfXml, deflate: true },
    { name: 'OEBPS/nav.xhtml', data: navXml, deflate: true },
    { name: 'OEBPS/text/ch1.xhtml', data: ch1, deflate: true },
    { name: 'OEBPS/text/ch2.xhtml', data: ch2, deflate: true },
    { name: 'OEBPS/images/fig.png', data: fakePng, deflate: false },
  ]);
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
      });
    });
    req.on('error', reject);
  });
}

test('Batch 2: zip.js reads Store/Deflate, blocks Zip Slip, and blocks Zip Bomb', () => {
  assert.equal(normalizeZipEntryPath('../evil.txt'), '');
  assert.equal(normalizeZipEntryPath('/etc/passwd'), '');
  assert.equal(normalizeZipEntryPath('C:\\Windows\\win.ini'), '');
  assert.equal(resolveZipRelativePath('OEBPS/text/ch1.xhtml', '../images/fig.png'), 'OEBPS/images/fig.png');
  assert.equal(resolveZipRelativePath('OEBPS/text/ch1.xhtml', '../../../etc/passwd'), '');

  // Zip Slip entry in archive rejected
  const slipZip = buildZip([{ name: '../escape.txt', data: 'bad' }]);
  assert.throws(() => parseZipBuffer(slipZip), /不安全的 ZIP 路径/);

  // Zip Bomb (highly compressible 2MB zeros) rejected when maxBytes=64KB or ratio exceeded
  const bombZip = buildZip([{ name: 'bomb.txt', data: Buffer.alloc(2 * 1024 * 1024, 0x41), deflate: true }]);
  const parsedBomb = parseZipBuffer(bombZip);
  assert.throws(() => parsedBomb.readEntryBuffer('bomb.txt', 64 * 1024), /安全上限|解压炸弹/);
});

test('Batch 2: EPUB HTTP routes require auth, parse TOC/chapters, rewrite resources, strip scripts, and invalidate on mtime change', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-epub-'));
  const epubPath = path.join(tmpDir, 'sample.epub');
  fs.writeFileSync(epubPath, buildSampleEpub({ title: 'First Edition', ch1Body: '<p>Edition 1</p>' }));

  try {
    await withServerHarness({}, async ({ port, token }) => {
      const unauth = await httpGet(`http://127.0.0.1:${port}/api/epub/meta?path=${encodeURIComponent(epubPath)}`);
      assert.equal(unauth.status, 401);

      const meta = await httpGet(
        `http://127.0.0.1:${port}/api/epub/meta?path=${encodeURIComponent(epubPath)}`,
        { 'X-Reader-Token': token }
      );
      assert.equal(meta.status, 200);
      assert.equal(meta.json.title, 'First Edition');
      assert.equal(meta.json.author, 'Ada');
      assert.deepEqual(meta.json.chapters.map((c) => c.title), ['Chapter One', 'Chapter Two']);

      const ch1 = await httpGet(
        `http://127.0.0.1:${port}/api/epub/chapter?path=${encodeURIComponent(epubPath)}&index=0`,
        { 'X-Reader-Token': token }
      );
      assert.equal(ch1.status, 200);
      assert.equal(ch1.json.html.includes('<script>'), false);
      assert.ok(ch1.json.html.includes('/api/epub/resource?'));
      assert.ok(ch1.json.html.includes('data-epub-href="OEBPS/text/ch2.xhtml"'));

      const img = await httpGet(
        `http://127.0.0.1:${port}/api/epub/resource?path=${encodeURIComponent(epubPath)}&entry=${encodeURIComponent('OEBPS/images/fig.png')}`,
        { 'X-Reader-Token': token }
      );
      assert.equal(img.status, 200);
      assert.equal(img.headers['content-type'], 'image/png');
      assert.equal(img.headers['x-content-type-options'], 'nosniff');
      assert.ok(String(img.headers['content-security-policy'] || '').includes('sandbox'));

      const trav = await httpGet(
        `http://127.0.0.1:${port}/api/epub/resource?path=${encodeURIComponent(epubPath)}&entry=${encodeURIComponent('../secret')}`,
        { 'X-Reader-Token': token }
      );
      assert.equal(trav.status, 400);

      // Modify file on disk -> cache must invalidate automatically
      fs.writeFileSync(epubPath, buildSampleEpub({ title: 'Second Edition', ch1Body: '<p>Edition 2 updated</p>' }));
      const meta2 = await httpGet(
        `http://127.0.0.1:${port}/api/epub/meta?path=${encodeURIComponent(epubPath)}`,
        { 'X-Reader-Token': token }
      );
      assert.equal(meta2.status, 200);
      assert.equal(meta2.json.title, 'Second Edition');
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EPUB frontend renderer binds lightbox zoom via bindZoom without rewriting /api/epub/ image URLs', async () => {
  const epubPath = 'D:\\Books\\demo.epub';
  const epubImgUrl = '/api/epub/resource?path=D%3A%5CBooks%5Cdemo.epub&entry=OEBPS%2Fimages%2Ffig.png';
  const h = createDomHarness({
    customFetch: async (u, _init, jsonRes) => {
      if (u.pathname === '/api/epub/meta') {
        return jsonRes(200, {
          path: epubPath,
          title: 'Demo EPUB',
          author: 'Ada',
          chapters: [{ index: 0, id: 'c1', href: 'OEBPS/text/ch1.xhtml', title: 'Chapter 1' }],
        });
      }
      if (u.pathname === '/api/epub/chapter') {
        return jsonRes(200, {
          index: 0,
          total: 1,
          title: 'Chapter 1',
          href: 'OEBPS/text/ch1.xhtml',
          html: `<h1>Intro</h1><p><img src="${epubImgUrl}" alt="Figure 1"></p>`,
        });
      }
      if (u.pathname === '/api/annotations') {
        return jsonRes(200, { filePath: epubPath, items: [] });
      }
      return undefined;
    },
  });
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  const ok = await h.sandbox.__reader.openFile(epubPath);
  assert.equal(ok, true);
  const img = h.content.querySelector('#epub-body img');
  assert.ok(img, 'EPUB chapter image must render');
  assert.equal(img.getAttribute('src'), epubImgUrl, 'EPUB image src must not be rewritten');
  assert.equal(h.content.querySelectorAll('.md-figure').length, 0, 'EPUB must not invoke rewriteImages .md-figure wrapping');

  img.click();
  assert.equal(h.lightbox.hidden, false, 'clicking EPUB image must open lightbox');
  assert.equal(h.lightbox.querySelector('#lb-img').src, epubImgUrl);
});
