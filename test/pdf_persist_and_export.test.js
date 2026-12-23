'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const http = require('node:http');
const { ROOT_DIR, makeTempDir, rmrf } = require('./helpers/render_harness');
const { createPdfFlowHarness } = require('./helpers/pdf_harness');
const mainMod = require('../src/main');

const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function httpReq(port, { method = 'GET', urlPath, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(buf.toString('utf8')); } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function startIsolatedServer(tmpDir, workDir) {
  const serverScript = path.join(ROOT_DIR, 'src', 'server', 'index.js');
  const child = cp.spawn(process.execPath, [serverScript, '--port=0', '--no-open', '--root=' + workDir], {
    env: Object.assign({}, process.env, { LOCALAPPDATA: tmpDir, XDG_DATA_HOME: tmpDir }),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} reject(new Error('server start timeout: ' + stderr)); }, 10000);
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      const m = /http:\/\/localhost:(\d+)\/\?token=([A-Za-z0-9_-]+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve({ child, port: parseInt(m[1], 10), token: m[2] });
      }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${stderr}`)); });
  });
}

test('Stage 3.1: /api/pdf-blocks persists block translations & manual edits in SQLite, survives rename via sampleHash, isolates languages, and validates auth', async () => {
  const tmpRoot = makeTempDir('fp-pdf-db-');
  const workDir = path.join(tmpRoot, 'docs');
  fs.mkdirSync(workDir, { recursive: true });
  const pdfA = path.join(workDir, 'paper_v1.pdf');
  const pdfRenamed = path.join(workDir, 'paper_renamed.pdf');
  fs.writeFileSync(pdfA, Buffer.from('%PDF-1.7\nFolioPrism persistence test payload 001\n%%EOF'));

  let srv = await startIsolatedServer(tmpRoot, workDir);
  const auth = () => ({ 'x-reader-token': srv.token, 'Content-Type': 'application/json' });

  try {
    // 未鉴权必须返回 401
    const unauth = await httpReq(srv.port, { urlPath: '/api/pdf-blocks?path=' + encodeURIComponent(pdfA) });
    assert.equal(unauth.status, 401);

    // 非法 docSig 返回 400
    const badSig = await httpReq(srv.port, { urlPath: '/api/pdf-blocks?docSig=' + encodeURIComponent('../escape'), headers: auth() });
    assert.equal(badSig.status, 400);

    // 写入自动译文 + 人工精校块（zh-CN）以及另一语言（ja）
    const saveZh = await httpReq(srv.port, {
      method: 'POST', urlPath: '/api/pdf-blocks', headers: auth(),
      body: JSON.stringify({
        path: pdfA, target: 'zh-CN',
        items: [
          { blockId: 'p1-b0', page: 1, srcHash: 'abcd1234:18', text: '神经网络版面保持', manual: false },
          { blockId: 'p1-b1', page: 1, srcHash: 'ef015678:25', text: '人工精校的核心段落译文。', manual: true },
        ],
      }),
    });
    assert.equal(saveZh.status, 200);
    assert.equal(saveZh.json.saved, 2);

    const saveJa = await httpReq(srv.port, {
      method: 'POST', urlPath: '/api/pdf-blocks', headers: auth(),
      body: JSON.stringify({
        path: pdfA, target: 'ja',
        items: [{ blockId: 'p1-b0', page: 1, srcHash: 'abcd1234:18', text: 'ニューラルレイアウト保持', manual: false }],
      }),
    });
    assert.equal(saveJa.status, 200);

    // 重启后端服务并重命名 PDF 文件，验证 SQLite 跨重启持久化 + sampleHash 跨重命名跟随
    srv.child.kill();
    await wait(200);
    fs.renameSync(pdfA, pdfRenamed);
    srv = await startIsolatedServer(tmpRoot, workDir);

    const gotZh = await httpReq(srv.port, {
      urlPath: '/api/pdf-blocks?path=' + encodeURIComponent(pdfRenamed) + '&target=zh-CN',
      headers: auth(),
    });
    assert.equal(gotZh.status, 200);
    assert.equal(gotZh.json.count, 2, 'renamed PDF with identical bytes must inherit persisted translations');
    assert.equal(gotZh.json.blocks['p1-b0'].text, '神经网络版面保持');
    assert.equal(gotZh.json.blocks['p1-b0'].manual, false);
    assert.equal(gotZh.json.blocks['p1-b1'].text, '人工精校的核心段落译文。');
    assert.equal(gotZh.json.blocks['p1-b1'].manual, true);

    // 语言隔离
    const gotJa = await httpReq(srv.port, {
      urlPath: '/api/pdf-blocks?path=' + encodeURIComponent(pdfRenamed) + '&target=ja',
      headers: auth(),
    });
    assert.equal(gotJa.json.count, 1);
    assert.equal(gotJa.json.blocks['p1-b0'].text, 'ニューラルレイアウト保持');

    // 选择性清理：仅清自动译文，保留人工精校块
    const clrAuto = await httpReq(srv.port, {
      method: 'POST', urlPath: '/api/pdf-blocks', headers: auth(),
      body: JSON.stringify({ path: pdfRenamed, target: 'zh-CN', clear: true, includeManual: false }),
    });
    assert.equal(clrAuto.status, 200);
    const afterClrAuto = await httpReq(srv.port, {
      urlPath: '/api/pdf-blocks?path=' + encodeURIComponent(pdfRenamed) + '&target=zh-CN',
      headers: auth(),
    });
    assert.equal(afterClrAuto.json.count, 1);
    assert.ok(afterClrAuto.json.blocks['p1-b1'] && afterClrAuto.json.blocks['p1-b1'].manual === true);

    // 修改 PDF 原始字节 -> sampleHash 变化 -> 不返回陈旧译文
    fs.writeFileSync(pdfRenamed, Buffer.from('%PDF-1.7\nCompletely different modified content 999\n%%EOF'));
    const afterModify = await httpReq(srv.port, {
      urlPath: '/api/pdf-blocks?path=' + encodeURIComponent(pdfRenamed) + '&target=zh-CN',
      headers: auth(),
    });
    assert.equal(afterModify.json.count, 0, 'modified PDF bytes must invalidate sampleHash cache');

    // Web 本地文件 docSig 支持
    const saveLocal = await httpReq(srv.port, {
      method: 'POST', urlPath: '/api/pdf-blocks', headers: auth(),
      body: JSON.stringify({ docSig: 'local:web.pdf:170000:512', target: 'zh-CN', items: [{ blockId: 'p1-b0', page: 1, text: '本地缓存命中' }] }),
    });
    assert.equal(saveLocal.status, 200);
    const gotLocal = await httpReq(srv.port, {
      urlPath: '/api/pdf-blocks?docSig=' + encodeURIComponent('local:web.pdf:170000:512') + '&target=zh-CN',
      headers: auth(),
    });
    assert.equal(gotLocal.json.blocks['p1-b0'].text, '本地缓存命中');
  } finally {
    try { srv.child.kill(); } catch (_) {}
    await wait(150);
    rmrf(tmpRoot);
  }
});

test('Stage 3.2: native PDF viewer auto-saves, auto-hydrates on reopen with 0 /api/translate calls, and rejects mismatched srcHash', async () => {
  const persistedStore = new Map();
  let pdfVersion = 1;
  const mockPdfjsLib = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getViewport: ({ scale = 1 } = {}) => ({ width: 600 * scale, height: 800 * scale, transform: [scale, 0, 0, -scale, 0, 800 * scale] }),
          getTextContent: async () => ({
            items: [
              { str: pdfVersion === 1 ? 'Persistent Paper Heading' : 'Changed Paper Heading', width: 200, height: 16, transform: [16, 0, 0, 16, 60, 730], fontName: 'f1' },
              { str: 'Stable body sentence across reloads.', width: 240, height: 10, transform: [10, 0, 0, 10, 60, 700], fontName: 'f2' },
            ],
          }),
          cleanup() {},
        }),
        async cleanup() {},
      }),
      async destroy() {},
    }),
  };

  function setupHarness() {
    const h = createPdfFlowHarness({
      withPdfLayout: true,
      pdfjsLib: mockPdfjsLib,
      translateMap: {
        'Persistent Paper Heading': '持久化论文标题',
        'Stable body sentence across reloads.': '跨重载保持稳定的正文句子。',
      },
    });
    const origFetch = h.sandbox.fetch;
    h.sandbox.fetch = async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === '/api/pdf-blocks') {
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          const blocks = {};
          for (const [k, v] of persistedStore.entries()) blocks[k] = v;
          return { ok: true, status: 200, json: async () => ({ ok: true, count: persistedStore.size, blocks }) };
        }
        const body = JSON.parse(init?.body || '{}');
        if (body.clear) persistedStore.clear();
        for (const it of body.items || []) persistedStore.set(it.blockId, { text: it.text, page: it.page, srcHash: it.srcHash, manual: Boolean(it.manual) });
        return { ok: true, status: 200, json: async () => ({ ok: true, saved: (body.items || []).length }) };
      }
      return origFetch(url, init);
    };
    return h;
  }

  // 会话 1：翻译并人工精校第 2 块，落盘持久化
  const h1 = setupHarness();
  await wait(20);
  await h1.sandbox.__reader.openFile('D:\\papers\\persist.pdf');
  const v1 = h1.sandbox.__reader.pdfViewer();
  await v1.readyPromise;
  await v1.startTranslation({ scope: 'viewport' });
  assert.equal(h1.translateCalls.length, 1);
  v1.setBlockTranslation('p1-b1', '人工精校：跨重载稳定正文。', { manual: true });
  await v1.flushPersist();
  assert.equal(persistedStore.size, 2);
  assert.equal(persistedStore.get('p1-b1').manual, true);

  // 会话 2（全新沙箱、空内存 biCache）：重新打开同一 PDF -> 自动水合，切双语零翻译请求
  const h2 = setupHarness();
  await wait(20);
  await h2.sandbox.__reader.openFile('D:\\papers\\persist.pdf');
  const v2 = h2.sandbox.__reader.pdfViewer();
  await v2.readyPromise;
  await v2.hydratePromise;
  v2.setMode('dual');
  await wait(30);
  assert.equal(h2.translateCalls.length, 0, 'reopened PDF must hydrate from /api/pdf-blocks with 0 /api/translate calls');
  const boxes2 = h2.content.querySelectorAll('.pdf-bi-box');
  assert.equal(boxes2.length, 2);
  assert.equal(boxes2[0].querySelector('.pdf-bi-content').textContent, '持久化论文标题');
  assert.equal(boxes2[1].querySelector('.pdf-bi-content').textContent, '人工精校：跨重载稳定正文。');
  assert.equal(boxes2[1].classList.contains('pdf-bi-edited'), true);

  // 会话 3：第 1 块原文改动 -> srcHash 不匹配自动丢弃陈旧块，但未改动的第 2 块依然命中
  pdfVersion = 2;
  const h3 = setupHarness();
  await wait(20);
  await h3.sandbox.__reader.openFile('D:\\papers\\persist.pdf');
  const v3 = h3.sandbox.__reader.pdfViewer();
  await v3.readyPromise;
  await v3.hydratePromise;
  await wait(20);
  v3.setMode('dual');
  await wait(20);
  const boxes3 = h3.content.querySelectorAll('.pdf-bi-box');
  assert.equal(boxes3.length, 1, 'block with changed srcHash must not display stale translation');
  assert.equal(boxes3[0].dataset.blockId, 'p1-b1');
});

test('Stage 3.3: Electron exportCurrentWindowPdf atomically saves vector printToPDF buffer and handles cancel', async () => {
  const tmpDir = makeTempDir('fp-export-pdf-');
  const targetFile = path.join(tmpDir, 'out-bilingual');
  const printCalls = [];
  const fakePdfBytes = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');
  const mockWin = {
    isDestroyed: () => false,
    webContents: {
      printToPDF: async (opts) => { printCalls.push(opts); return fakePdfBytes; },
    },
  };

  try {
    // 1) 用户取消保存对话框
    const canceled = await mainMod.exportCurrentWindowPdf(
      { defaultName: 'paper-双语.pdf', startDir: tmpDir, landscape: true },
      { win: mockWin, dialogApi: { showSaveDialog: async () => ({ canceled: true }) } }
    );
    assert.equal(canceled.ok, false);
    assert.equal(canceled.canceled, true);
    assert.equal(printCalls.length, 0);

    // 2) 确认导出：自动补全 .pdf 扩展名，传 preferCSSPageSize + printBackground + 零边距，原子落盘无残留 .tmp
    const res = await mainMod.exportCurrentWindowPdf(
      { defaultName: 'paper-双语.pdf', startDir: tmpDir, landscape: true },
      { win: mockWin, dialogApi: { showSaveDialog: async () => ({ canceled: false, filePath: targetFile }) } }
    );
    assert.equal(res.ok, true);
    assert.equal(res.path, targetFile + '.pdf');
    assert.equal(res.bytes, fakePdfBytes.length);
    assert.equal(printCalls.length, 1);
    assert.equal(printCalls[0].printBackground, true);
    assert.equal(printCalls[0].preferCSSPageSize, true);
    assert.equal(printCalls[0].landscape, true);
    assert.deepStrictEqual(printCalls[0].margins, { top: 0, bottom: 0, left: 0, right: 0 });
    assert.deepStrictEqual(fs.readFileSync(targetFile + '.pdf'), fakePdfBytes);
    const leftoverTmp = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
    assert.deepStrictEqual(leftoverTmp, [], 'atomic export must leave zero .tmp files');
  } finally {
    rmrf(tmpDir);
  }
});

test('Stage 3.4: native PDF export prepares exact @page pt dimensions for dual & mono modes in Electron and Web print', async () => {
  const pagesSpec = Array.from({ length: 3 }, (_, i) => ({
    items: [{ str: `Export test page ${i + 1} paragraph.`, width: 220, height: 10, transform: [10, 0, 0, 10, 60, 700], fontName: 'f1' }],
  }));
  const mockPdfjsLib = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 3,
        getPage: async (p) => ({
          getViewport: ({ scale = 1 } = {}) => ({ width: 600 * scale, height: 800 * scale, transform: [scale, 0, 0, -scale, 0, 800 * scale] }),
          getTextContent: async () => ({ items: pagesSpec[p - 1].items }),
          render: () => ({ promise: Promise.resolve(), cancel() {} }),
          cleanup() {},
        }),
        async cleanup() {},
      }),
      async destroy() {},
    }),
  };

  const { sandbox, content } = createPdfFlowHarness({ withPdfLayout: true, pdfjsLib: mockPdfjsLib });
  let capturedDuringElectronExport = null;
  sandbox.readerNative = {
    isElectron: true,
    exportPdf: async (opts) => {
      const styleEl = sandbox.document.body.querySelector('#fp-pdf-export-style');
      capturedDuringElectronExport = {
        opts,
        exportingClass: sandbox.document.body.classList.contains('pdf-exporting'),
        dualClass: sandbox.document.body.classList.contains('pdf-export-dual'),
        pageCss: styleEl?.textContent || '',
        paneWidth: content.querySelector('.pdf-page-slot[data-page="3"] .pdf-pane-src')?.style?.width || '',
      };
      return { ok: true, path: 'D:\\exports\\demo-双语.pdf', bytes: 4096 };
    },
  };
  await wait(20);

  await sandbox.__reader.openFile('D:\\papers\\demo.pdf');
  const viewer = sandbox.__reader.pdfViewer();
  await viewer.readyPromise;
  await wait(30);

  // Electron 模式：点击「导出 PDF」导出双语横向对开页（2*600pt = 1200pt x 800pt），导出后完全恢复视图态
  const exportBtn = content.querySelector('#pdf-export');
  assert.ok(exportBtn && exportBtn.hidden === false, 'export button must be visible when native viewer is ready');
  exportBtn.click();
  await wait(80);

  assert.ok(capturedDuringElectronExport, 'readerNative.exportPdf must be invoked');
  assert.equal(capturedDuringElectronExport.opts.defaultName, 'demo-双语.pdf');
  assert.equal(capturedDuringElectronExport.opts.landscape, true);
  assert.equal(capturedDuringElectronExport.exportingClass, true);
  assert.equal(capturedDuringElectronExport.dualClass, true);
  assert.equal(capturedDuringElectronExport.pageCss, '@page { size: 1200pt 800pt; margin: 0; }');
  assert.equal(capturedDuringElectronExport.paneWidth, '800px', '600pt at 96/72 CSS scale must equal exact 800px');
  assert.equal(sandbox.document.body.classList.contains('pdf-exporting'), false, 'export class must clean up after export');
  assert.equal(sandbox.document.body.querySelector('#fp-pdf-export-style'), null, '@page style tag must clean up after export');

  // Web 模式（无 readerNative.exportPdf）：mono 模式调用 window.print 且精确输出单页 600pt x 800pt
  delete sandbox.readerNative;
  let capturedWebPrint = null;
  sandbox.print = () => {
    const styleEl = sandbox.document.body.querySelector('#fp-pdf-export-style');
    capturedWebPrint = {
      monoClass: sandbox.document.body.classList.contains('pdf-export-mono'),
      pageCss: styleEl?.textContent || '',
    };
  };
  viewer.setMode('mono');
  const webRes = await viewer.exportPdf();
  assert.equal(webRes.ok, true);
  assert.equal(webRes.mode, 'web-print');
  assert.equal(capturedWebPrint.monoClass, true);
  assert.equal(capturedWebPrint.pageCss, '@page { size: 600pt 800pt; margin: 0; }');
  assert.equal(sandbox.document.body.classList.contains('pdf-exporting'), false);
});
