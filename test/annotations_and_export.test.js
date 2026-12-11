'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const http = require('node:http');
const crypto = require('node:crypto');
const {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  createDomHarness,
} = require('./helpers/render_harness');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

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

async function withLiveServer(rootDir, fn) {
  const tmpApp = makeTempDir('fp-anno-srv-');
  const harnessPath = path.join(tmpApp, 'run_server.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});`,
      `server.start({ port: 0, root: ${JSON.stringify(rootDir)}, openBrowser: false }).then((p) => {`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p, token: server.getToken() }) + '\\n');`,
      `});`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 50); } });`,
    ].join('\n'),
    'utf8'
  );

  const child = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: Object.assign({}, process.env, { LOCALAPPDATA: tmpApp, XDG_DATA_HOME: tmpApp }),
  });

  try {
    const info = await new Promise((resolve, reject) => {
      let buf = '';
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 10000);
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.stdout.on('data', (d) => {
        buf += d.toString();
        for (const line of buf.split('\n')) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            if (j.ready) {
              clearTimeout(timer);
              resolve(j);
              return;
            }
          } catch (_) {}
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('server exited early code=' + code + ' stderr=' + stderr));
      });
    });

    await fn(Object.assign({ tmpApp }, info));
  } finally {
    try { child.stdin.write('shutdown\n'); } catch (_) {}
    await new Promise((r) => {
      const t = setTimeout(() => { try { child.kill(); } catch (_) {} r(); }, 1500);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
    rmrf(tmpApp);
  }
}

async function waitFor(pred, timeoutMs = 2500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

/* ------------------------------------------------------------------ */
/* 1. HTML / CSS 契约                                                   */
/* ------------------------------------------------------------------ */

test('P0.1 contract: index.html and style.css expose right-panel, selection-bar, anno-card, and 4 highlight colors', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'style.css'), 'utf8');

  for (const id of ['right-panel', 'btn-right-panel', 'selection-bar', 'anno-card', 'sb-note', 'sb-lookup', 'sb-speak', 'sb-copy', 'ac-save', 'ac-delete']) {
    assert.ok(html.includes('id="' + id + '"'), 'index.html must contain #' + id);
  }
  for (const hl of ['anno-yellow', 'anno-green', 'anno-blue', 'anno-pink', 'anno-active']) {
    assert.ok(css.includes('::highlight(' + hl + ')'), 'style.css must define ::highlight(' + hl + ')');
  }
});

/* ------------------------------------------------------------------ */
/* 2. 服务端持久化、数据主权（零改动原文件）与移动/重命名采样哈希找回       */
/* ------------------------------------------------------------------ */

test('P0.1 server: /api/annotations preserves original document bytes, survives edits by pathHash, and migrates on rename via sampleHash', async () => {
  const workDir = makeTempDir('fp-anno-work-');
  const origDoc = path.join(workDir, 'paper.md');
  const renamedDoc = path.join(workDir, 'paper-renamed.md');
  const docContent = '# Introduction\n\nAttention is all you need for sequence modeling.\n'.repeat(20);
  fs.writeFileSync(origDoc, docContent, 'utf8');
  const origSha = sha256(fs.readFileSync(origDoc));

  try {
    await withLiveServer(workDir, async ({ port, token, tmpApp }) => {
      const authHdr = { 'x-reader-token': token };
      const postHdr = Object.assign({ 'Content-Type': 'application/json' }, authHdr);

      // 未鉴权拒绝 401
      const rUnauth = await httpReq(port, {
        urlPath: '/api/annotations?path=' + encodeURIComponent(origDoc),
      });
      assert.equal(rUnauth.status, 401);

      // 参数校验 400
      const rBad = await httpReq(port, {
        method: 'POST',
        urlPath: '/api/annotations',
        headers: postHdr,
        body: JSON.stringify({ path: origDoc, items: 'not-an-array' }),
      });
      assert.equal(rBad.status, 400);

      // 写入批注（夹带非法颜色，应被规整为 anno-yellow）
      const sampleItem = {
        id: 'anno-1',
        color: 'evil-color',
        quote: 'Attention is all you need',
        translation: '注意力就是你所需要的全部',
        note: '核心论点',
        docKind: 'markdown',
        anchor: {
          mode: 'prose',
          headingId: 'introduction',
          headingText: 'Introduction',
          blockIndex: 1,
          startOffset: 0,
          endOffset: 25,
          prefix: '',
          suffix: ' for sequence modeling.',
        },
        createdAt: 1700000000000,
      };
      const rPost = await httpReq(port, {
        method: 'POST',
        urlPath: '/api/annotations',
        headers: postHdr,
        body: JSON.stringify({ path: origDoc, items: [sampleItem] }),
      });
      assert.equal(rPost.status, 200);
      assert.equal(rPost.json.count, 1);
      assert.ok(rPost.json.sampleHash.length === 64);

      // 原文件字节严格未改动（数据主权）
      assert.equal(sha256(fs.readFileSync(origDoc)), origSha);

      // 侧车 JSON 位于 APP_DIR/annotations/<pathHash>.json，不在原目录
      const annoDir = path.join(tmpApp, 'folioprism', 'annotations');
      assert.equal(fs.existsSync(path.join(annoDir, rPost.json.pathHash + '.json')), true);
      assert.equal(fs.existsSync(path.join(annoDir, 'index.json')), true);
      assert.deepStrictEqual(fs.readdirSync(workDir), ['paper.md']);

      // 将原文件重命名/移动到新路径，验证按 sampleHash 自动找回迁移
      fs.renameSync(origDoc, renamedDoc);
      const rMigrated = await httpReq(port, {
        urlPath: '/api/annotations?path=' + encodeURIComponent(renamedDoc),
        headers: authHdr,
      });
      assert.equal(rMigrated.status, 200);
      assert.equal(rMigrated.json.migratedFrom, rPost.json.pathHash);
      assert.equal(rMigrated.json.items.length, 1);
      assert.equal(rMigrated.json.items[0].color, 'anno-yellow');
      assert.equal(rMigrated.json.items[0].quote, 'Attention is all you need');

      // 轻微修改文档（mtime 与 size 变化），当前路径依然直接命中历史批注
      fs.appendFileSync(renamedDoc, '\nAppended note line.\n', 'utf8');
      const rAfterEdit = await httpReq(port, {
        urlPath: '/api/annotations?path=' + encodeURIComponent(renamedDoc),
        headers: authHdr,
      });
      assert.equal(rAfterEdit.status, 200);
      assert.equal(rAfterEdit.json.items.length, 1);
      assert.equal(rAfterEdit.json.items[0].id, 'anno-1');
    });
  } finally {
    rmrf(workDir);
  }
});

/* ------------------------------------------------------------------ */
/* 3. 前端划词高亮、零 DOM 侵入、双语切换重锚、点击编辑与阅读序导出         */
/* ------------------------------------------------------------------ */

test('P0.1 frontend prose: zero-DOM CSS.highlights, selection-bar mousedown guard, lookup suppression, bilingual re-anchor, click edit, and reading-order export', async () => {
  const vendorMarked = path.join(ROOT_DIR, 'src', 'renderer', 'vendor', 'marked.min.js');
  const markedMod = require(vendorMarked);
  const markedObj = markedMod.marked || markedMod;

  const docPath = 'D:\\Docs\\paper.md';
  const mdText = [
    '# Overview',
    '',
    'First sentence explains transformers clearly. Second sentence highlights attention scaling.',
    '',
    '## Details',
    '',
    'Deep networks benefit from residual connections and layer normalization.',
  ].join('\n');

  const store = new Map();
  let lastSaved = null;
  let copiedClipboard = '';

  const h = createDomHarness({
    markedObj,
    trackBlobs: true,
    fastTimers: true,
    files: { [docPath]: { text: mdText } },
    translateMap: {
      'First sentence explains transformers clearly.': '第一句清晰解释了变换器。',
      'Second sentence highlights attention scaling.': '第二句强调了注意力缩放。',
      'Deep networks benefit from residual connections and layer normalization.': '深度网络受益于残差连接和层归一化。',
      Overview: '概述',
      Details: '细节',
    },
    customFetch: async (u, init, jsonRes) => {
      if (u.pathname === '/api/annotations' && (!init || init.method !== 'POST')) {
        const p = u.searchParams.get('path') || '';
        return jsonRes(200, { filePath: p, items: store.get(p) || [] });
      }
      if (u.pathname === '/api/annotations' && init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        store.set(body.path, body.items);
        lastSaved = body;
        return jsonRes(200, { ok: true, count: body.items.length });
      }
      return undefined;
    },
  });

  h.sandbox.navigator = {
    clipboard: {
      writeText: async (s) => { copiedClipboard = s; },
    },
  };

  await waitFor(() => h.sandbox.__reader && h.sandbox.__reader.ready);
  await h.sandbox.__reader.openFile(docPath);

  // 开启双语模式，确保创建批注时能捕获对应译文快照
  h.sandbox.__reader.bilingual.setMode('dual');
  await waitFor(() => h.content.querySelectorAll('.bi-zh.filled').length >= 2);

  // 先在第二段创建高亮，再在第一段创建高亮，后续检验阅读顺序排序（而非创建时间）
  const paragraphs = h.content.querySelectorAll('p');
  assert.ok(paragraphs.length >= 2);

  function selectTextInNode(textNode, sub, rect) {
    const idx = textNode.nodeValue.indexOf(sub);
    assert.ok(idx >= 0, 'substring not found: ' + sub);
    const r = h.sandbox.document.createRange();
    r.setStart(textNode, idx);
    r.setEnd(textNode, idx + sub.length);
    r._rect = rect;
    h.sandbox.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => r,
      toString: () => sub,
      removeAllRanges() {
        h.sandbox.getSelection = () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' });
      },
    });
    h.content.dispatchEvent({ type: 'mouseup', target: textNode.parentElement });
    return r;
  }

  // 选第二段中的 "residual connections"
  const p2Text = paragraphs[1].querySelector('.trans-src-text')
    ? paragraphs[1].querySelector('.trans-src-text').firstChild
    : paragraphs[1].firstChild;
  selectTextInNode(p2Text, 'residual connections', { left: 20, top: 240, right: 160, bottom: 260, width: 140, height: 20 });

  assert.equal(h.selectionBar.hidden, false, '#selection-bar must show on valid text selection');
  assert.equal(h.sandbox.__reader.state.selectionBarOpen, true);

  // 验证 #selection-bar 的 mousedown 会调用 preventDefault()，避免点击按钮前先折叠选区导致竞态丢失
  let prevented = false;
  h.selectionBar.dispatchEvent({ type: 'mousedown', preventDefault() { prevented = true; } });
  assert.equal(prevented, true, '#selection-bar mousedown must preventDefault to protect selection click');

  // 等待快定时器结束，确认 lookup.js 没有弹出冲突查词框
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.sandbox.document.getElementById('word-tip').hidden, true);

  // 点击绿色高亮按钮
  const greenBtn = h.selectionBar.querySelector('[data-anno-color="anno-green"]');
  greenBtn.click();
  await waitFor(() => lastSaved && lastSaved.items.length === 1);
  assert.equal(h.content.querySelectorAll('mark').length, 0, 'must not inject <mark> into prose DOM');
  assert.ok(h.sandbox.CSS.highlights.get('anno-green'), 'anno-green highlight must be registered');
  assert.equal(lastSaved.items[0].translation, '深度网络受益于残差连接和层归一化。');

  // 再在第一段双语 .bi-en 中选 "attention scaling" 并打开批注卡片写笔记
  const biEnNodes = paragraphs[0].querySelectorAll('.bi-en');
  assert.ok(biEnNodes.length >= 2);
  selectTextInNode(biEnNodes[1].firstChild, 'attention scaling', { left: 20, top: 140, right: 150, bottom: 160, width: 130, height: 20 });
  assert.equal(h.selectionBar.hidden, false);
  h.sandbox.document.getElementById('sb-note').click();
  assert.equal(h.annoCard.hidden, false);
  h.sandbox.document.getElementById('ac-note').value = '关键缩放机制';
  h.sandbox.document.getElementById('ac-save').click();
  await waitFor(() => lastSaved && lastSaved.items.length === 2);
  assert.equal(lastSaved.items[1].translation, '第二句强调了注意力缩放。');
  assert.equal(lastSaved.items[1].note, '关键缩放机制');

  // 关闭双语再重新开启双语：正文 DOM 经历两次完整重建，高亮依然全部成功重锚！
  h.sandbox.__reader.bilingual.setMode('off');
  assert.equal(h.content.querySelectorAll('.bi-lines').length, 0);
  assert.equal(h.sandbox.CSS.highlights.get('anno-yellow').ranges.length, 1);
  assert.equal(h.sandbox.CSS.highlights.get('anno-green').ranges.length, 1);

  h.sandbox.__reader.bilingual.setMode('dual');
  await waitFor(() => h.content.querySelectorAll('.bi-zh.filled').length >= 2);
  assert.equal(h.sandbox.CSS.highlights.get('anno-yellow').ranges.length, 1);
  assert.equal(h.sandbox.CSS.highlights.get('anno-green').ranges.length, 1);

  // 点击高亮矩形坐标（委托 click + Range.getClientRects 命中）弹出编辑卡片并改色
  const yellowRange = h.sandbox.CSS.highlights.get('anno-yellow').ranges[0];
  yellowRange._rect = { left: 50, top: 140, right: 180, bottom: 160, width: 130, height: 20 };
  h.content.dispatchEvent({ type: 'click', target: paragraphs[0], clientX: 80, clientY: 150 });
  assert.equal(h.annoCard.hidden, false, 'clicking highlighted rect must open edit card');
  h.annoCard.querySelector('[data-ac-color="anno-pink"]').click();
  h.sandbox.document.getElementById('ac-note').value = '已更新批注';
  h.sandbox.document.getElementById('ac-save').click();
  await waitFor(() => h.sandbox.CSS.highlights.get('anno-pink'));
  assert.equal(h.sandbox.CSS.highlights.get('anno-pink').ranges.length, 1);

  // 导出与复制 Markdown：验证严格按文档阅读序（Overview 第一段在前，Details 第二段在后）
  h.sandbox.document.getElementById('ao-copy-md').click();
  await waitFor(() => copiedClipboard.length > 0);
  const idxFirst = copiedClipboard.indexOf('attention scaling');
  const idxSecond = copiedClipboard.indexOf('residual connections');
  assert.ok(idxFirst > 0 && idxSecond > idxFirst, 'exported Markdown must follow document reading order');
  assert.ok(copiedClipboard.includes('第二句强调了注意力缩放。'));
  assert.ok(copiedClipboard.includes('已更新批注'));

  const blobsBefore = h.blobTracker.created.length;
  h.sandbox.document.getElementById('ao-export-md').click();
  assert.equal(h.blobTracker.created.length, blobsBefore + 1);

  // 删除一条批注并校验持久化更新
  const pinkRange = h.sandbox.CSS.highlights.get('anno-pink').ranges[0];
  pinkRange._rect = { left: 50, top: 140, right: 180, bottom: 160, width: 130, height: 20 };
  h.content.dispatchEvent({ type: 'click', target: paragraphs[0], clientX: 80, clientY: 150 });
  h.sandbox.document.getElementById('ac-delete').click();
  await waitFor(() => lastSaved && lastSaved.items.length === 1);
  assert.equal(h.sandbox.CSS.highlights.get('anno-pink'), undefined);
});

/* ------------------------------------------------------------------ */
/* 4. PDF 流式视图 para <-> sent 重锚、原版 PDF 自动切换与脱锚保留         */
/* ------------------------------------------------------------------ */

test('P0.1 frontend PDF flow & orphan resilience: switches from iframe to flow on outline click, survives para/sent switch, and preserves orphaned notes', async () => {
  const pdfPath = 'D:\\Papers\\study.pdf';
  const savedItems = [
    {
      id: 'pdf-a1',
      color: 'anno-blue',
      quote: 'Transformer architecture',
      translation: '变换器架构',
      note: '核心模型',
      docKind: 'pdf',
      anchor: {
        mode: 'pdf-flow',
        page: 1,
        blockId: 'p1-b0',
        blockIndex: 0,
        startOffset: 4,
        endOffset: 28,
        prefix: 'The ',
        suffix: ' replaces recurrence completely.',
      },
      createdAt: 1000,
    },
    {
      id: 'pdf-orphan',
      color: 'anno-yellow',
      quote: 'This sentence was deleted in a newer PDF revision',
      translation: '这句在新版本中被删掉了',
      note: '旧版保留笔记',
      docKind: 'pdf',
      anchor: {
        mode: 'pdf-flow',
        page: 1,
        blockId: 'p1-b9',
        blockIndex: 9,
        startOffset: 0,
        endOffset: 49,
        prefix: '',
        suffix: '',
      },
      createdAt: 2000,
    },
  ];

  const h = createDomHarness({
    translateMap: {
      'The Transformer architecture replaces recurrence completely. It enables massive parallelization.':
        '变换器架构完全取代了循环结构。它实现了大规模并行化。',
      'The Transformer architecture replaces recurrence completely.': '变换器架构完全取代了循环结构。',
      'It enables massive parallelization.': '它实现了大规模并行化。',
    },
    customFetch: async (u, init, jsonRes) => {
      if (u.pathname === '/api/annotations') {
        return jsonRes(200, { filePath: pdfPath, items: savedItems });
      }
      if (u.pathname === '/api/pdf-translate/current') {
        return jsonRes(200, { job: null, output: null });
      }
      if (u.pathname === '/api/pdf-pages') {
        return jsonRes(200, {
          path: pdfPath,
          pageCount: 1,
          lang: 'en',
          mtime: 12345,
          size: 2048,
          pages: [
            {
              page: 1,
              blocks: [
                {
                  id: 'p1-b0',
                  kind: 'paragraph',
                  text: 'The Transformer architecture replaces recurrence completely. It enables massive parallelization.',
                },
              ],
            },
          ],
        });
      }
      return undefined;
    },
  });

  await waitFor(() => h.sandbox.__reader && h.sandbox.__reader.ready);
  await h.sandbox.__reader.openFile(pdfPath);

  // 原版 PDF 视图：右侧批注大纲自动展开并显示原版 PDF 引导条 + 2 条批注
  await waitFor(() => h.sandbox.document.getElementById('ao-list') && h.sandbox.document.getElementById('ao-list').querySelectorAll('.ao-item').length === 2);
  assert.equal(h.rightPanel.hidden, false);
  assert.ok(h.sandbox.document.getElementById('ao-list').querySelector('.ao-pdf-hint'), 'original PDF view must show hint to switch to flow');
  assert.equal(h.sandbox.__reader.pdfFlow().active, false);

  // 点击第一条批注条目：自动切换到流式阅读并成功锚定 + 绘制高亮，同时第二条标记为「已脱锚」但完整保留
  const firstOutlineBtn = h.sandbox.document.getElementById('ao-list').querySelector('.ao-item');
  firstOutlineBtn.click();
  await waitFor(() => h.sandbox.__reader.pdfFlow().active === true && h.sandbox.CSS.highlights.get('anno-blue'));
  assert.equal(h.sandbox.CSS.highlights.get('anno-blue').ranges.length, 1);
  assert.ok(h.sandbox.document.getElementById('ao-list').querySelector('.ao-badge-unanchored'), 'orphaned item must show badge and remain visible');

  // 翻译本页并从 para 切换到 sent（逐句模式重建 .bi-lines），验证高亮依然牢牢重锚！
  await h.sandbox.__reader.pdfFlow().translatePage(1);
  h.sandbox.__reader.pdfFlow().setGran('sent');
  await h.sandbox.__reader.pdfFlow().translatePage(1);
  assert.ok(h.content.querySelector('.pdf-flow-sent-mode'), 'PDF flow should enter sentence mode');
  assert.equal(h.sandbox.CSS.highlights.get('anno-blue').ranges.length, 1, 'highlight must survive para -> sent DOM rebuild');

  // 切回 para 依然重锚
  h.sandbox.__reader.pdfFlow().setGran('para');
  assert.equal(h.sandbox.CSS.highlights.get('anno-blue').ranges.length, 1, 'highlight must survive sent -> para DOM rebuild');
});
