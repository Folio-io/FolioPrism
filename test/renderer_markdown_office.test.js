'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  httpGet,
  createDomHarness,
  buildTestXlsxBuffer,
} = require('./helpers/render_harness');

test('renderTextFile renders .txt and code files with hljs without insertBefore crash', async () => {
  const files = {
    'D:\\notes\\hello.txt': { text: '第一行文本\nSecond line', encoding: 'utf-8' },
    'D:\\notes\\main.py': { text: 'def greet():\n    return "hi"', encoding: 'utf-8' },
    'D:\\notes\\cfg.json': { text: '{"ok": true}', encoding: 'utf-8' },
    'D:\\notes\\app.ini': { text: '[main]\nport=7788', encoding: 'gbk' },
  };
  const { sandbox, content, toastBox, hljsCalls } = createDomHarness({ withHljs: true, files });
  await new Promise((r) => setTimeout(r, 20));

  const okTxt = await sandbox.__reader.openFile('D:\\notes\\hello.txt');
  assert.equal(okTxt, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('第一行文本'));
  assert.ok(content.textContent.includes('utf-8'));
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(content.querySelectorAll('button.code-copy').length, 1);
  assert.equal(hljsCalls.length, 0, '.txt must not invoke hljs.highlightElement');

  const okPy = await sandbox.__reader.openFile('D:\\notes\\main.py');
  assert.equal(okPy, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('def greet():'));
  assert.equal(hljsCalls.length, 1);
  assert.ok(hljsCalls[0].className.includes('language-py'));

  const okJson = await sandbox.__reader.openFile('D:\\notes\\cfg.json');
  assert.equal(okJson, true);
  assert.equal(hljsCalls.length, 2);

  // hljs 不认识的扩展名（如未注册的 ini）应回退为 language-plaintext 而不抛错
  const okIni = await sandbox.__reader.openFile('D:\\notes\\app.ini');
  assert.equal(okIni, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('gbk'));
  assert.equal(hljsCalls.length, 2);
  assert.equal(toastBox.childNodes.length, 0);
});

test('renderTextFile gracefully renders when window.hljs is missing', async () => {
  const files = {
    'D:\\notes\\plain.txt': { text: '纯文本降级测试', encoding: 'gbk' },
    'D:\\notes\\script.py': { text: 'print(42)', encoding: 'utf-8' },
  };
  const { sandbox, content, toastBox } = createDomHarness({ withHljs: false, files });
  await new Promise((r) => setTimeout(r, 20));

  const okTxt = await sandbox.__reader.openFile('D:\\notes\\plain.txt');
  assert.equal(okTxt, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('纯文本降级测试'));
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(toastBox.childNodes.length, 0, '.txt without hljs must not show warning toast');

  const okPy = await sandbox.__reader.openFile('D:\\notes\\script.py');
  assert.equal(okPy, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('print(42)'));
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(content.querySelectorAll('button.code-copy').length, 1);
  assert.ok(
    toastBox.childNodes.some((t) => t.className.includes('warn') && t.textContent.includes('纯文本')),
    'missing hljs for code file should show non-blocking warn toast'
  );
});

test('Markdown opens when hljs is missing (optional library no longer blocks rendering)', async () => {
  const LF = String.fromCharCode(10);
  const files = {
    'D:/notes/no-hljs.md': { text: ['# 标题', '', '正文内容。'].join(LF) },
  };
  const { sandbox, content, toastBox } = createDomHarness({
    withHljs: false,
    files,
    markedParse: (text) => {
      const lines = String(text).split(LF);
      return '<h1>' + lines[0].replace(/^# +/, '') + '</h1><p>' + lines.slice(2).join(' ') + '</p>';
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:/notes/no-hljs.md');
  assert.equal(ok, true, 'Markdown must open without highlight.js');
  assert.equal(content.querySelectorAll('.err-card').length, 0, 'must not render an error card');
  assert.equal(content.querySelectorAll('h1').length, 1, 'heading element must render');
  assert.equal(content.querySelectorAll('p').length, 1, 'paragraph element must render');
  assert.ok(
    toastBox.childNodes.some((t) => t.className.includes('warn') && t.textContent.includes('highlight.js')),
    'missing optional highlight.js should show a one-time non-blocking warning'
  );
});

test('enhanceCode wraps Markdown fenced code block in-place preserving sibling order', async () => {
  const files = {
    'D:\\notes\\readme.md': { text: '# Title\n\nBefore\n\n```js\nconst a = 1;\n```\n\nAfter' },
  };
  const { sandbox, content, hljsCalls } = createDomHarness({
    withHljs: true,
    files,
    markedParse: () => '<p>Before</p><pre><code class="language-js">const a = 1;</code></pre><p>After</p>',
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\readme.md');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(hljsCalls.length, 1);

  const tags = content.childNodes.map((n) => ({ tag: n.tagName, cls: n.className }));
  assert.equal(tags[0].cls, 'doc-meta');
  assert.equal(tags[1].tag, 'P');
  assert.equal(tags[2].tag, 'DIV');
  assert.ok(tags[2].cls.includes('code-block'));
  assert.equal(tags[3].tag, 'P');
  assert.equal(content.childNodes[2].querySelectorAll('button.code-copy').length, 1);
  assert.equal(content.childNodes[2].querySelectorAll('pre').length, 1);
});

test('openFile renders dotfiles, extensionless files, audio files, friendly 413 card, and Web local File objects', async () => {
  const files = {
    'D:\\repo\\.gitignore': { text: 'node_modules/\ndist/\n', encoding: 'utf-8' },
    'D:\\repo\\.env': { text: 'PORT=7788\n', encoding: 'utf-8' },
    'D:\\repo\\Makefile': { text: 'build:\n\tnode pack.js\n', encoding: 'utf-8' },
    'D:\\repo\\Dockerfile': { text: 'FROM node:22-alpine\n', encoding: 'utf-8' },
    'D:\\repo\\LICENSE': { text: 'MIT License\nCopyright (c) 2026 YJH', encoding: 'utf-8' },
    'D:\\repo\\huge.log': { tooLarge: true },
  };
  const { sandbox, content, hljsCalls } = createDomHarness({
    withHljs: true,
    supportedLangs: ['makefile', 'dockerfile', 'python', 'py', 'json', 'js'],
    files,
  });
  await new Promise((r) => setTimeout(r, 20));

  // 1. 点文件与无扩展名文件
  for (const p of ['D:\\repo\\.gitignore', 'D:\\repo\\.env', 'D:\\repo\\Makefile', 'D:\\repo\\Dockerfile', 'D:\\repo\\LICENSE']) {
    const ok = await sandbox.__reader.openFile(p);
    assert.equal(ok, true, 'openFile should succeed for ' + p);
    assert.equal(content.querySelectorAll('.err-card').length, 0);
    assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  }
  assert.ok(hljsCalls.some((c) => c.className.includes('language-makefile')));
  assert.ok(hljsCalls.some((c) => c.className.includes('language-dockerfile')));

  // 2. 音频文件渲染
  const okAudio = await sandbox.__reader.openFile('D:\\music\\demo.mp3');
  assert.equal(okAudio, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('.audio-embed').length, 1);
  assert.equal(content.querySelectorAll('audio').length, 1);

  // 3. >32MB HTTP 413 渲染友好卡片（不含 .err-card 与无效 #btn-retry）
  const okHuge = await sandbox.__reader.openFile('D:\\repo\\huge.log');
  assert.equal(okHuge, false);
  assert.equal(content.querySelectorAll('.err-card').length, 0, '413 must NOT render red .err-card');
  assert.equal(content.querySelectorAll('#btn-retry').length, 0, '413 must NOT render useless retry button');
  assert.equal(content.querySelectorAll('.card').length, 1, '413 must render friendly info card');
  assert.ok(content.textContent.includes('32 MB'));

  // 4. Web 模式本地 File 对象预览（不污染 lastFile）
  const prevLastFile = sandbox.localStorage.getItem('media-reader/lastFile');
  const fakeLocalFile = {
    name: 'local_note.txt',
    size: 18,
    arrayBuffer: async () => Buffer.from('本地文件预览测试', 'utf8'),
  };
  const okLocal = await sandbox.__reader.openLocalFile(fakeLocalFile);
  assert.equal(okLocal, true);
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.ok(content.textContent.includes('本地文件预览测试'));
  assert.equal(sandbox.localStorage.getItem('media-reader/lastFile'), prevLastFile, 'Web local File must not overwrite LS.lastFile');
});

test('renderSheetBuffer renders WPS DISPIMG images, hides veryHidden sheet, supports lightbox/Web File, and revokes Blobs', async () => {
  const xlsxBuf = buildTestXlsxBuffer({ mode: 'wps' });
  const { sandbox, content, lightbox, blobTracker } = createDomHarness({
    withXlsx: true,
    trackBlobs: true,
    rawFiles: { 'D:\\sheets\\wps_cats.xlsx': xlsxBuf },
    files: { 'D:\\notes\\after.txt': { text: '切走清理 Blob' } },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\sheets\\wps_cats.xlsx');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);

  // 1) 隐藏表 WpsReserved_CellImgList 不应在标签栏中出现
  const tabs = content.querySelectorAll('.sheet-tab');
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].textContent, 'Sheet1');

  // 2) 合法图片渲染成 img.sheet-cell-img，外链与 SVG 被拦截降级为 .sheet-img-fallback
  const imgs = content.querySelectorAll('img.sheet-cell-img');
  assert.equal(imgs.length, 1);
  assert.ok(String(imgs[0].src).startsWith('blob:http://127.0.0.1:7788/mock-'));
  assert.equal(imgs[0].alt, '小橘猫测试图');
  assert.equal(content.querySelectorAll('.sheet-img-fallback').length, 2);
  assert.equal(content.textContent.includes('=DISPIMG('), false, 'DISPIMG formula text must not remain visible');
  assert.ok(content.textContent.includes('正常嵌入图片'));

  // 3) 点击表格内图片可打开灯箱
  imgs[0].click();
  assert.equal(lightbox.hidden, false);
  assert.equal(lightbox.querySelector('#lb-img').src, imgs[0].src);

  // 4) 切换到其他文件时应释放之前创建的全部 Blob URL
  const createdBeforeSwitch = blobTracker.created.map((b) => b.url);
  assert.equal(createdBeforeSwitch.length, 1);
  await sandbox.__reader.openFile('D:\\notes\\after.txt');
  assert.ok(blobTracker.revoked.includes(createdBeforeSwitch[0]), 'switching files must revoke sheet image Blob URLs');

  // 5) Web 本地 File 预览模式同样能渲染 XLSX 内嵌图片
  const ab = xlsxBuf.buffer.slice(xlsxBuf.byteOffset, xlsxBuf.byteOffset + xlsxBuf.byteLength);
  const okLocal = await sandbox.__reader.openLocalFile({
    name: 'local_wps.xlsx',
    size: xlsxBuf.length,
    arrayBuffer: async () => ab,
  });
  assert.equal(okLocal, true);
  assert.equal(content.querySelectorAll('img.sheet-cell-img').length, 1);
  assert.equal(content.textContent.includes('=DISPIMG('), false);
});

test('renderSheetBuffer renders standard Excel drawing anchor images in corresponding cells', async () => {
  const xlsxBuf = buildTestXlsxBuffer({ mode: 'drawing' });
  const { sandbox, content } = createDomHarness({
    withXlsx: true,
    trackBlobs: true,
    rawFiles: { 'D:\\sheets\\drawing_cats.xlsx': xlsxBuf },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\sheets\\drawing_cats.xlsx');
  assert.equal(ok, true);
  const imgs = content.querySelectorAll('img.sheet-cell-img');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].alt, '浮动测试图');
  assert.ok(String(imgs[0].src).startsWith('blob:http://127.0.0.1:7788/mock-'));
  assert.ok(content.textContent.includes('浮动锚点图'));
});

/* ------------------------------------------------------------------ */
/* 2. server.js /api/read 多编码读取验证                               */
/* ------------------------------------------------------------------ */

test('server /api/read decodes UTF-8, UTF-8 BOM, UTF-16 LE/BE, and GBK cleanly', async () => {
  const tmpRoot = makeTempDir('fp-read-enc-');
  const fakeLocalAppData = path.join(tmpRoot, 'localappdata');
  fs.mkdirSync(fakeLocalAppData, { recursive: true });

  const utf8File = path.join(tmpRoot, 'utf8.txt');
  const bomFile = path.join(tmpRoot, 'bom.txt');
  const u16leFile = path.join(tmpRoot, 'u16le.txt');
  const u16beFile = path.join(tmpRoot, 'u16be.txt');
  const gbkFile = path.join(tmpRoot, 'gbk.txt');

  fs.writeFileSync(utf8File, 'UTF-8 中文测试', 'utf8');
  fs.writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('BOM 中文测试', 'utf8')]));
  fs.writeFileSync(u16leFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF16LE 中文', 'utf16le')]));
  const u16beBody = Buffer.from('UTF16BE 中文', 'utf16le');
  u16beBody.swap16();
  fs.writeFileSync(u16beFile, Buffer.concat([Buffer.from([0xfe, 0xff]), u16beBody]));
  // 0xd6d0 0xcec4 0xb2e2 0xcad4 => "中文测试" (GBK)
  fs.writeFileSync(gbkFile, Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]));

  const port = 7950 + (process.pid % 200);
  const token = 'test-read-token-1234';
  const harnessPath = path.join(tmpRoot, 'run_server.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `process.argv.push('--port=${port}', '--token=${token}', '--no-open');`,
      `const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});`,
      `server.start({ port: ${port}, root: ${JSON.stringify(tmpRoot)}, openBrowser: false }).then((p) => {`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p }) + '\\n');`,
      `});`,
      `process.stdin.setEncoding('utf8');`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 50); } });`,
    ].join('\n'),
    'utf8'
  );

  const srv = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    windowsHide: true,
    env: Object.assign({}, process.env, { LOCALAPPDATA: fakeLocalAppData }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  srv.stderr.on('data', (d) => { stderr += d.toString(); });

  try {
    await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 10000);
      srv.stdout.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('"ready":true')) {
          clearTimeout(timer);
          resolve();
        }
      });
      srv.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('server exited early code=' + code + ' stderr=' + stderr));
      });
    });

    const cases = [
      { file: utf8File, expectText: 'UTF-8 中文测试', expectEnc: 'utf-8' },
      { file: bomFile, expectText: 'BOM 中文测试', expectEnc: 'utf-8-bom' },
      { file: u16leFile, expectText: 'UTF16LE 中文', expectEnc: 'utf-16le' },
      { file: u16beFile, expectText: 'UTF16BE 中文', expectEnc: 'utf-16be' },
      { file: gbkFile, expectText: '中文测试', expectEnc: 'gbk' },
    ];
    for (const c of cases) {
      const res = await httpGet(port, '/api/read?token=' + token + '&path=' + encodeURIComponent(c.file));
      assert.equal(res.status, 200, 'HTTP 200 expected for ' + c.file);
      const json = JSON.parse(res.body.toString('utf8'));
      assert.equal(json.text, c.expectText);
      assert.equal(json.encoding, c.expectEnc);
      assert.ok(!json.text.includes('\uFEFF'), 'BOM must be stripped for ' + c.file);
    }
  } finally {
    try { srv.stdin.write('shutdown\n'); } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
    if (srv.exitCode === null) {
      try { cp.spawnSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {}
    }
    rmrf(tmpRoot);
  }
});

/* ------------------------------------------------------------------ */
/* 3. Issue 1 & Issue 2: 第三方库降级、DOM 能力识别与交互隔离         */
/* ------------------------------------------------------------------ */

test('Issue 1: Markdown renders safely via basicSanitize when DOMPurify is missing', async () => {
  const md = [
    '# Safe Title',
    '',
    'Safe paragraph with [ok](https://example.com).',
    '',
    '- [x] task done',
    '',
    '<script>alert(1)</script>',
    '<img src="https://x.test/a.png" onerror="alert(1)">',
    '<a href="javascript:alert(1)">bad</a>',
    '<div id="content">clobber</div>',
    '<svg onload="alert(1)"></svg>',
  ].join('\n');

  const { sandbox, content, toc, toastBox } = createDomHarness({
    withDomPurify: false,
    withHljs: true,
    files: { 'D:\\notes\\xss.md': { text: md } },
    markedParse: () =>
      '<h1>Safe Title</h1>' +
      '<p>Safe paragraph with <a href="https://example.com">ok</a>.</p>' +
      '<ul><li class="task-list-item"><input type="checkbox" checked> task done</li></ul>' +
      '<script>alert(1)</script>' +
      '<img src="https://x.test/a.png" onerror="alert(1)">' +
      '<a href="javascript:alert(1)">bad</a>' +
      '<div id="content">clobber</div>' +
      '<svg onload="alert(1)"></svg>',
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\xss.md');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('script').length, 0, '<script> must be stripped');
  assert.equal(content.querySelectorAll('svg').length, 0, '<svg> must be stripped');
  assert.equal(content.querySelectorAll('#content').length, 0, 'id="content" clobbering must be stripped');

  const imgs = content.querySelectorAll('img');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].getAttribute('onerror'), null, 'onerror attribute must be stripped');

  const links = content.querySelectorAll('a');
  const safeLink = links.find((a) => a.textContent === 'ok');
  const badLink = links.find((a) => a.textContent === 'bad');
  assert.ok(safeLink && safeLink.getAttribute('href') === 'https://example.com');
  assert.ok(badLink && badLink.getAttribute('href') === null, 'javascript: href must be stripped');

  const cb = content.querySelector('input');
  assert.ok(cb && cb.type === 'checkbox' && cb.disabled === true && cb.checked === true);
  assert.ok(toc.querySelectorAll('a').length >= 1);
  assert.equal(sandbox.__reader.state.translatable, true);
  const domPurifyWarns = toastBox.childNodes.filter(
    (t) => t.className.includes('warn') && t.textContent.includes('DOMPurify')
  );
  assert.equal(domPurifyWarns.length, 1, 'missing DOMPurify should warn once');
});

test('Issue 1: HTML renders safely with basicSanitize when DOMPurify and hljs are missing', async () => {
  const htmlDoc =
    '<!doctype html><html><head><title>Doc</title><style>body{display:none}</style><script>evil()</script></head>' +
    '<body><p onclick="evil()">Read me.</p><a href="javascript:evil()">x</a>' +
    '<pre><code class="language-js">const x = 1;</code></pre></body></html>';

  const { sandbox, content, toastBox } = createDomHarness({
    withDomPurify: false,
    withHljs: false,
    files: { 'D:\\notes\\page.html': { text: htmlDoc } },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\page.html');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('script').length, 0);
  assert.equal(content.querySelectorAll('style').length, 0);

  const p = content.querySelector('p');
  assert.ok(p && p.textContent === 'Read me.');
  assert.equal(p.getAttribute('onclick'), null);

  const a = content.querySelector('a');
  assert.ok(a && a.getAttribute('href') === null);
  assert.equal(content.querySelectorAll('.code-block').length, 1);
  assert.equal(sandbox.__reader.state.translatable, true);
  assert.ok(
    toastBox.childNodes.some(
      (t) => t.className.includes('warn') && t.textContent.includes('highlight.js') && t.textContent.includes('DOMPurify')
    )
  );
});

test('Issue 1: DOCX renders safely via basicSanitize when DOMPurify and hljs are missing', async () => {
  const { sandbox, content, toastBox } = createDomHarness({
    withDomPurify: false,
    withHljs: false,
    rawFiles: { 'D:\\notes\\a.docx': Buffer.from('PK-docx') },
    mammothConvertToHtml: async () => ({
      value:
        '<p>Word prose.</p>' +
        '<img src="https://x.test/a.png" onerror="alert(1)">' +
        '<script>bad()</script>' +
        '<pre><code class="language-py">x=1</code></pre>',
    }),
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\a.docx');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('script').length, 0);
  const img = content.querySelector('img');
  assert.ok(img && img.getAttribute('onerror') === null);
  assert.ok(content.textContent.includes('Word prose.'));
  assert.equal(content.querySelectorAll('.code-block').length, 1);
  assert.equal(sandbox.__reader.state.translatable, true);
  assert.ok(toastBox.childNodes.some((t) => t.className.includes('warn') && t.textContent.includes('DOMPurify')));
});

test('Issue 1: broken non-callable library objects trigger warnings and safe fallbacks', async () => {
  const md = '# Heading\n\nBody text.\n\n```js\nconst a = 1;\n```\n\n<script>bad()</script>';
  const h1 = createDomHarness({
    domPurifyObj: {},
    hljsObj: {},
    markedObj: {},
    files: { 'D:\\notes\\broken.md': { text: md } },
  });
  await new Promise((r) => setTimeout(r, 20));

  const okMd = await h1.sandbox.__reader.openFile('D:\\notes\\broken.md');
  assert.equal(okMd, true);
  assert.equal(h1.content.querySelectorAll('.err-card').length, 0);
  assert.equal(h1.content.querySelectorAll('script').length, 0);
  assert.equal(h1.content.querySelectorAll('.code-block').length, 1);
  assert.equal(h1.content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.ok(
    h1.toastBox.childNodes.some(
      (t) => t.className.includes('warn') && t.textContent.includes('highlight.js') && t.textContent.includes('DOMPurify')
    )
  );

  const h2 = createDomHarness({
    mammothObj: {},
    rawFiles: { 'D:\\notes\\broken.docx': Buffer.from('PK-docx') },
  });
  await new Promise((r) => setTimeout(r, 20));
  const okDocx = await h2.sandbox.__reader.openFile('D:\\notes\\broken.docx');
  assert.equal(okDocx, false);
  assert.equal(h2.content.querySelectorAll('.err-card').length, 1);
});

test('Issue 1: basicSanitize does not throw or inject raw script when DOMParser is missing or throws', async () => {
  for (const harnessOpts of [
    { withDomPurify: false, withDomParser: false },
    { withDomPurify: false, domParserThrow: true },
  ]) {
    const { sandbox, content } = createDomHarness(Object.assign({}, harnessOpts, {
      files: { 'D:\\notes\\raw.md': { text: '<script>alert(1)</script>' } },
      markedParse: (t) => t,
    }));
    await new Promise((r) => setTimeout(r, 20));

    const ok = await sandbox.__reader.openFile('D:\\notes\\raw.md');
    assert.equal(ok, true);
    assert.equal(content.querySelectorAll('script').length, 0);
    assert.equal(content.innerHTML.includes('<script>'), false);
  }
});

test('Issue 2: marked missing renders semantic fallback in openFile and openLocalFile with bilingual + TTS', async () => {
  const md = [
    '# Fallback Heading',
    '',
    'First fallback sentence. Second fallback sentence.',
    '',
    '- list item alpha',
    '1. ordered step one',
    '',
    '---',
    '',
    '```js',
    'const a = 1;',
    '```',
    '',
    '<script>alert(1)</script>',
  ].join('\n');

  const { sandbox, content, toc, toastBox, translateRequests, audioInstances } = createDomHarness({
    markedParse: null,
    withHljs: true,
    files: { 'D:\\notes\\fallback.md': { text: md } },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\fallback.md');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.equal(content.querySelectorAll('h1').length, 1);
  assert.ok(content.querySelectorAll('p').length >= 1);
  assert.equal(content.querySelectorAll('ul li').length, 1);
  assert.equal(content.querySelectorAll('ol li').length, 1);
  assert.equal(content.querySelectorAll('hr').length, 1);
  assert.equal(content.querySelectorAll('.code-block').length, 1);
  assert.equal(content.querySelectorAll('button.code-copy').length, 1);
  assert.equal(content.querySelectorAll('script').length, 0);
  assert.ok(toc.querySelectorAll('a').length >= 1);
  assert.equal(sandbox.__reader.state.translatable, true);
  assert.ok(toastBox.childNodes.some((t) => t.className.includes('warn')));

  sandbox.__reader.bilingual.setMode('dual');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(translateRequests.length >= 1);
  assert.ok(content.querySelectorAll('.bi-zh, .trans-block').length >= 1);

  await sandbox.__reader.tts.start();
  assert.ok(audioInstances.length >= 1);
  sandbox.__reader.tts.stop();

  const localOk = await sandbox.__reader.openLocalFile({
    name: 'local_fallback.md',
    size: Buffer.byteLength(md, 'utf8'),
    arrayBuffer: async () => Buffer.from(md, 'utf8'),
  });
  assert.equal(localOk, true);
  assert.equal(content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.equal(content.querySelectorAll('h1').length, 1);
  assert.equal(sandbox.__reader.state.translatable, true);
});

test('Issue 2: marked.parse throwing or returning non-string triggers semantic fallback instead of raw pre trap', async () => {
  const md = '# Heading\n\nValid paragraph text.';
  for (const markedParse of [
    () => { throw new Error('parse fail'); },
    () => 42,
  ]) {
    const { sandbox, content, toastBox } = createDomHarness({
      markedParse,
      files: { 'D:\\notes\\bad_marked.md': { text: md } },
    });
    await new Promise((r) => setTimeout(r, 20));

    const ok = await sandbox.__reader.openFile('D:\\notes\\bad_marked.md');
    assert.equal(ok, true);
    assert.equal(content.querySelectorAll('.doc-fallback-notice').length, 1);
    assert.equal(content.querySelectorAll('h1').length, 1);
    assert.equal(content.querySelectorAll('p').length, 1);
    assert.equal(content.querySelectorAll('pre').length, 0);
    assert.equal(sandbox.__reader.state.translatable, true);
    assert.ok(toastBox.childNodes.some((t) => t.className.includes('warn')));
  }
});

test('Issue 2: empty and code-only MD, HTML, and DOCX set state.translatable = false', async () => {
  const h = createDomHarness({
    markedParse: (t) => (t.includes('```') ? '<pre><code class="language-js">const a = 1;</code></pre>' : ''),
    files: {
      'D:\\notes\\code_only.md': { text: '```js\nconst a = 1;\n```' },
      'D:\\notes\\empty.md': { text: '' },
      'D:\\notes\\empty.html': { text: '<script>alert(1)</script>' },
    },
    rawFiles: {
      'D:\\notes\\empty.docx': Buffer.from('PK-empty'),
      'D:\\notes\\code.docx': Buffer.from('PK-code'),
    },
    mammothConvertToHtml: async ({ arrayBuffer }) => {
      const s = Buffer.from(arrayBuffer).toString('utf8');
      if (s === 'PK-code') return { value: '<pre><code>x = 1</code></pre>' };
      return { value: '' };
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await h.sandbox.__reader.openFile('D:\\notes\\code_only.md');
  assert.equal(h.sandbox.__reader.state.translatable, false);

  await h.sandbox.__reader.openFile('D:\\notes\\empty.md');
  assert.equal(h.sandbox.__reader.state.translatable, false);

  await h.sandbox.__reader.openFile('D:\\notes\\empty.html');
  assert.equal(h.content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.equal(h.sandbox.__reader.state.translatable, false);

  await h.sandbox.__reader.openFile('D:\\notes\\empty.docx');
  assert.equal(h.content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.equal(h.sandbox.__reader.state.translatable, false);

  await h.sandbox.__reader.openFile('D:\\notes\\code.docx');
  assert.equal(h.sandbox.__reader.state.translatable, false);

  const hNoMarked = createDomHarness({
    markedParse: null,
    files: { 'D:\\notes\\code_nomarked.md': { text: '```js\nconst a = 1;\n```' } },
  });
  await new Promise((r) => setTimeout(r, 20));
  await hNoMarked.sandbox.__reader.openFile('D:\\notes\\code_nomarked.md');
  assert.equal(hNoMarked.sandbox.__reader.state.translatable, false);
});

test('Issue 2: setBilingualMode reverts to off on 0-unit target-language docs and rejects non-translatable docs', async () => {
  const { sandbox, body, btnBilingual, toastBox } = createDomHarness({
    config: { targetLang: 'zh-CN', sourceLang: 'auto', tts: {} },
    detectedLang: 'zh',
    markedParse: (t) => (t.includes('```') ? '<pre><code>const a = 1;</code></pre>' : '<h1>中文标题</h1><p>这是纯中文正文段落。</p>'),
    files: {
      'D:\\notes\\zh.md': { text: '中文正文' },
      'D:\\notes\\code.md': { text: '```\ncode\n```' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\notes\\zh.md');
  assert.equal(sandbox.__reader.state.translatable, true);

  sandbox.__reader.bilingual.setMode('dual');
  assert.equal(sandbox.__reader.bilingual.mode(), 'off');
  assert.equal(body.classList.contains('trans-off'), true);
  assert.equal(body.classList.contains('trans-dual'), false);
  assert.equal(btnBilingual.textContent, '双语');
  assert.equal(btnBilingual.classList.contains('active'), false);
  assert.equal(sandbox.localStorage.getItem('media-reader/bilingualMode'), 'off');
  assert.ok(toastBox.childNodes.some((t) => t.textContent.includes('已是目标语言')));
  assert.equal(sandbox.__reader.state.translatable, true, 'pure-Chinese prose must remain TTS-capable');

  // autoResume on openFile should revert active mode without erasing saved preference
  sandbox.localStorage.setItem('media-reader/bilingualMode', 'dual');
  await sandbox.__reader.openFile('D:\\notes\\zh.md');
  assert.equal(sandbox.__reader.bilingual.mode(), 'off');
  assert.equal(body.classList.contains('trans-off'), true);
  assert.equal(sandbox.localStorage.getItem('media-reader/bilingualMode'), 'dual');

  // clicking #btn-bilingual on code-only doc keeps mode off and shows toast
  const beforeToasts = toastBox.childNodes.length;
  await sandbox.__reader.openFile('D:\\notes\\code.md');
  assert.equal(sandbox.__reader.state.translatable, false);
  btnBilingual.click();
  assert.equal(sandbox.__reader.bilingual.mode(), 'off');
  assert.ok(toastBox.childNodes.length > beforeToasts);
});

test('Issue 2: startArticle rejects empty or code-only docs cleanly without flashing ttsBar', async () => {
  const { sandbox, ttsBar, btnRead, toastBox } = createDomHarness({
    markedParse: () => '<pre><code>const a = 1;</code></pre>',
    files: { 'D:\\notes\\code.md': { text: '```js\nconst a = 1;\n```' } },
    rawFiles: { 'D:\\notes\\empty.docx': Buffer.from('PK-empty') },
    mammothConvertToHtml: async () => ({ value: '' }),
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\notes\\code.md');
  await sandbox.__reader.tts.start();
  assert.equal(sandbox.__reader.tts.state.mode, 'idle');
  assert.equal(ttsBar.hidden, true);
  assert.equal(btnRead.classList.contains('active'), false);
  assert.ok(toastBox.childNodes.some((t) => t.className.includes('warn') && t.textContent.includes('可朗读')));

  await sandbox.__reader.openFile('D:\\notes\\empty.docx');
  await sandbox.__reader.tts.start();
  assert.equal(sandbox.__reader.tts.state.mode, 'idle');
  assert.equal(ttsBar.hidden, true);
  assert.equal(btnRead.classList.contains('active'), false);
});

test('Issue 2: wordAtPoint and collectFindRanges exclude fallback notices, cards, code, metadata, and translations', async () => {
  let activeRange = null;
  const h = createDomHarness({
    fastTimers: true,
    caretRangeFromPoint: () => activeRange,
    markedParse: null,
    files: {
      'D:\\notes\\doc.md': { text: '# TargetWord Heading\n\nHello TargetWord prose.' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await h.sandbox.__reader.openFile('D:\\notes\\doc.md');

  const excludedClasses = ['doc-fallback-notice', 'err-card', 'card', 'code-block', 'doc-meta', 'bi-zh', 'trans-block', 'sheet-body'];
  for (const cls of excludedClasses) {
    const box = h.sandbox.document.createElement('div');
    box.className = cls;
    const p = h.sandbox.document.createElement('p');
    const tn = h.sandbox.document.createTextNode('TargetWord sample');
    p.appendChild(tn);
    box.appendChild(p);
    h.content.appendChild(box);
    activeRange = { startContainer: tn, startOffset: 2 };
    h.content.dispatchEvent({ type: 'mousemove', clientX: 10, clientY: 10 });
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(h.dictCalls.length, 0, 'excluded containers must never trigger /api/dict');

  const proseP = h.content.querySelector('p');
  const proseText = proseP.firstChild;
  activeRange = { startContainer: proseText, startOffset: 1 };
  h.content.dispatchEvent({ type: 'mousemove', clientX: 10, clientY: 10 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.dictCalls.length, 1, 'prose <p> hover must trigger /api/dict');

  h.findInput.value = 'TargetWord';
  h.findInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 160));
  const findAll = h.sandbox.CSS.highlights.get('find-all');
  // .code-block and .sheet-body are searchable in Ctrl+F, while notices/cards/meta/translations are excluded
  assert.equal(h.findCount.textContent, '1/4');
  assert.equal(findAll.ranges.length, 4);
  for (const r of findAll.ranges) {
    assert.equal(
      Boolean(r.startContainer.parentElement.closest('.doc-fallback-notice, .err-card, .card, .doc-meta, .bi-zh, .trans-block')),
      false,
      'find ranges must exclude notices, error/info cards, doc-meta, and translation blocks'
    );
  }
});

test('Issue 2: mammoth conversion error is isolated and does not break subsequent openFile or openLocalFile', async () => {
  const { sandbox, content, toc, audioInstances } = createDomHarness({
    markedParse: (t) => '<h1>' + t + '</h1><p>Valid English sentence.</p>',
    rawFiles: { 'D:\\notes\\bad.docx': Buffer.from('corrupt') },
    files: { 'D:\\notes\\good.md': { text: 'Good Doc' } },
    mammothConvertToHtml: async () => { throw new Error('corrupt docx'); },
  });
  await new Promise((r) => setTimeout(r, 20));

  const okBad = await sandbox.__reader.openFile('D:\\notes\\bad.docx');
  assert.equal(okBad, false);
  assert.equal(content.querySelectorAll('.err-card').length, 1);
  assert.equal(sandbox.__reader.state.translatable, false);
  assert.equal(sandbox.__reader.bilingual.mode(), 'off');
  assert.equal(sandbox.__reader.tts.state.mode, 'idle');
  assert.equal(toc.querySelectorAll('a').length, 0);
  assert.equal(sandbox.__reader.ready, true);

  const okGood = await sandbox.__reader.openFile('D:\\notes\\good.md');
  assert.equal(okGood, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(sandbox.__reader.state.translatable, true);
  sandbox.__reader.bilingual.setMode('dual');
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(content.querySelectorAll('.trans-block').length >= 1);
  await sandbox.__reader.tts.start();
  assert.ok(audioInstances.length >= 1);
  sandbox.__reader.tts.stop();

  const okLocal = await sandbox.__reader.openLocalFile({
    name: 'good_local.md',
    size: 10,
    arrayBuffer: async () => Buffer.from('Local Good', 'utf8'),
  });
  assert.equal(okLocal, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(sandbox.__reader.state.translatable, true);
});

test('Regression guard: renderTextFromData and PDF #btn-bilingual behavior remain intact in upgraded harness', async () => {
  const { sandbox, body, content, btnBilingual, toastBox } = createDomHarness({
    withHljs: true,
    files: {
      'D:\\notes\\plain.txt': { text: 'Plain text line.' },
      'D:\\notes\\app.py': { text: 'print("ok")' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  const okTxt = await sandbox.__reader.openFile('D:\\notes\\plain.txt');
  assert.equal(okTxt, true);
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(content.querySelectorAll('button.code-copy').length, 1);
  assert.equal(sandbox.__reader.state.translatable, false);

  const okPy = await sandbox.__reader.openFile('D:\\notes\\app.py');
  assert.equal(okPy, true);
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(sandbox.__reader.state.translatable, false);

  const okPdf = await sandbox.__reader.openFile('D:\\papers\\demo.pdf');
  assert.equal(okPdf, true);
  assert.equal(body.classList.contains('pdf-view'), true);
  assert.equal(sandbox.__reader.state.translatable, false);
  btnBilingual.click();
  assert.ok(toastBox.childNodes.some((t) => t.textContent.includes('流式阅读')));
});

test('R2.2b: extractXlsxImages failure isolates gracefully and renders Excel tabs and text tables', async () => {
  const xlsxBuf = buildTestXlsxBuffer({ mode: 'wps' });
  const { sandbox, content, toastBox } = createDomHarness({
    withXlsx: true,
    trackBlobs: true,
    rawFiles: { 'D:\\sheets\\broken_imgs.xlsx': xlsxBuf },
  });
  await new Promise((r) => setTimeout(r, 20));

  const origRead = sandbox.XLSX.read.bind(sandbox.XLSX);
  sandbox.XLSX.read = function (data, opts) {
    const wb = origRead(data, opts);
    Object.defineProperty(wb, 'files', {
      configurable: true,
      get() {
        throw new Error('simulated corrupt zip wb.files');
      },
    });
    return wb;
  };

  const ok = await sandbox.__reader.openFile('D:\\sheets\\broken_imgs.xlsx');
  assert.equal(ok, true, 'openFile must succeed even if extractXlsxImages throws');
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('.sheet-tab').length, 1);
  assert.equal(content.querySelector('.sheet-tab').textContent, 'Sheet1');
  assert.equal(content.querySelectorAll('table.sheet-table').length, 1);
  assert.ok(content.textContent.includes('正常嵌入图片'));
  assert.ok(content.textContent.includes('图片案例'));
  assert.ok(
    content.querySelectorAll('.sheet-img-fallback').length >= 1,
    'DISPIMG cells should degrade to .sheet-img-fallback when image extraction fails'
  );
  assert.ok(
    toastBox.childNodes.some(
      (t) => t.className.includes('warn') && t.textContent.includes('Excel 图片提取失败')
    )
  );

  // Web local File 预览同样隔离
  const ab = xlsxBuf.buffer.slice(xlsxBuf.byteOffset, xlsxBuf.byteOffset + xlsxBuf.byteLength);
  const okLocal = await sandbox.__reader.openLocalFile({
    name: 'local_broken_imgs.xlsx',
    size: xlsxBuf.length,
    arrayBuffer: async () => ab,
  });
  assert.equal(okLocal, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('table.sheet-table').length, 1);
  assert.ok(content.textContent.includes('正常嵌入图片'));
});

test('R2.2b: single corrupt media entry in getUrl degrades only that image to .sheet-img-fallback', async () => {
  const xlsxBuf = buildTestXlsxBuffer({ mode: 'wps' });
  const { sandbox, content } = createDomHarness({
    withXlsx: true,
    trackBlobs: true,
    rawFiles: { 'D:\\sheets\\partial_img_err.xlsx': xlsxBuf },
  });
  await new Promise((r) => setTimeout(r, 20));

  const origRead = sandbox.XLSX.read.bind(sandbox.XLSX);
  sandbox.XLSX.read = function (data, opts) {
    const wb = origRead(data, opts);
    const key = Object.keys(wb.files).find((k) => k.toLowerCase().endsWith('image1.png'));
    assert.ok(key, 'test fixture must contain xl/media/image1.png');
    wb.files[key] = {
      get content() {
        throw new Error('simulated corrupt png entry');
      },
    };
    return wb;
  };

  const ok = await sandbox.__reader.openFile('D:\\sheets\\partial_img_err.xlsx');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('img.sheet-cell-img').length, 0);
  assert.equal(content.querySelectorAll('.sheet-img-fallback').length, 3);
  assert.ok(content.textContent.includes('正常嵌入图片'));
});

test('R1-C2 & R1-C4: missing hljs warns once across code+markdown and Ctrl+F excludes UI placeholders', async () => {
  const { sandbox, content, toastBox, findInput, findCount } = createDomHarness({
    withHljs: false,
    withXlsx: true,
    markedParse: (t) => '<p>' + t + '</p><pre><code class="language-js">FindNeedle();</code></pre>',
    files: {
      'D:\\notes\\a.py': { text: 'print("FindNeedle")' },
      'D:\\notes\\b.md': { text: 'FindNeedle prose' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\notes\\a.py');
  await sandbox.__reader.openFile('D:\\notes\\b.md');
  const hljsWarns = toastBox.childNodes.filter(
    (t) =>
      t.className.includes('warn') &&
      (t.textContent.includes('代码高亮库未加载') || t.textContent.includes('highlight.js'))
  );
  assert.equal(hljsWarns.length, 1, 'missing hljs should warn only once across code + markdown');

  for (const cls of ['welcome', 'img-error', 'media-error', 'pdf-flow-loading']) {
    const el = sandbox.document.createElement('div');
    el.className = cls;
    el.textContent = 'FindNeedle';
    content.appendChild(el);
  }
  const sheet = sandbox.document.createElement('div');
  sheet.className = 'sheet-body';
  sheet.textContent = 'FindNeedle';
  content.appendChild(sheet);

  findInput.value = 'FindNeedle';
  findInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 160));
  // Matches <p>, .code-block, and .sheet-body (= 3); excludes .welcome/.img-error/.media-error/.pdf-flow-loading
  assert.equal(findCount.textContent, '1/3');
});

test('P0-2: SheetJS 0.20.3 renders multi-sheet workbooks, merged cells, CSV, and legacy .xls cleanly', async () => {
  const XLSX = require('xlsx');
  const pkgPath = path.join(ROOT_DIR, 'node_modules', 'xlsx', 'package.json');
  const xlsxPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  assert.equal(xlsxPkg.version, '0.20.3', 'installed xlsx must be SheetJS 0.20.3');

  // 1) Multi-sheet .xlsx with merged cells
  const wb = XLSX.utils.book_new();
  const ws1 = XLSX.utils.aoa_to_sheet([
    ['地区', 'Q1', 'Q2'],
    ['华东', 120, 180],
    ['合计', 300, ''],
  ]);
  ws1['!merges'] = [{ s: { r: 2, c: 1 }, e: { r: 2, c: 2 } }];
  const ws2 = XLSX.utils.aoa_to_sheet([
    ['项目', '状态'],
    ['安全升级', '已完成'],
  ]);
  XLSX.utils.book_append_sheet(wb, ws1, '季度汇总');
  XLSX.utils.book_append_sheet(wb, ws2, '明细表');
  const multiBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  // 2) Legacy binary .xls (BIFF8)
  const xlsBuf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' });

  // 3) CSV
  const csvBuf = Buffer.from('Name,Score,Note\nAlice,98,"Hello, world"\nBob,85,OK\n', 'utf8');

  const { sandbox, content } = createDomHarness({
    withXlsx: true,
    rawFiles: {
      'D:\\sheets\\multi.xlsx': multiBuf,
      'D:\\sheets\\legacy.xls': xlsBuf,
      'D:\\sheets\\scores.csv': csvBuf,
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  // Multi-sheet .xlsx + merged colSpan + tab switching
  assert.equal(await sandbox.__reader.openFile('D:\\sheets\\multi.xlsx'), true);
  const tabs = content.querySelectorAll('.sheet-tab');
  assert.equal(tabs.length, 2);
  assert.equal(tabs[0].textContent, '季度汇总');
  assert.equal(tabs[1].textContent, '明细表');
  assert.ok(content.textContent.includes('华东'));
  assert.ok(content.querySelectorAll('td').some((td) => td.colSpan === 2), 'merged cell must keep colSpan=2');
  tabs[1].click();
  assert.ok(content.textContent.includes('安全升级'));

  // Legacy .xls
  assert.equal(await sandbox.__reader.openFile('D:\\sheets\\legacy.xls'), true);
  assert.equal(content.querySelectorAll('.sheet-tab').length, 2);
  assert.ok(content.textContent.includes('华东'));

  // CSV
  assert.equal(await sandbox.__reader.openFile('D:\\sheets\\scores.csv'), true);
  assert.ok(content.textContent.includes('Alice'));
  assert.ok(content.textContent.includes('Hello, world'));
});

test('P2-2: .media-error and .audio-embed are excluded by DOM_NON_PROSE_BASE for lookup, bilingual, TTS, and Ctrl+F', async () => {
  const proseSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'renderers', 'prose.js'), 'utf8');
  const findSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'features', 'find.js'), 'utf8');
  assert.ok(proseSrc.includes('DOM_UI_CHROME_SELECTOR'), 'prose.js should export shared DOM_UI_CHROME_SELECTOR');
  assert.ok(proseSrc.includes('.media-error'), 'DOM_NON_PROSE_BASE must exclude .media-error');
  assert.ok(proseSrc.includes('.audio-embed'), 'DOM_NON_PROSE_BASE must exclude .audio-embed');
  assert.ok(findSrc.includes('DOM_UI_CHROME_SELECTOR'), 'find.js must derive exclusions from DOM_UI_CHROME_SELECTOR');

  const { sandbox, content, dictCalls } = createDomHarness({
    files: { 'D:\\notes\\hello.md': { text: 'Readable paragraph text.' } },
  });
  await new Promise((r) => setTimeout(r, 20));

  // Build audio error DOM structure matching renderAudioFile + initVideoProgress error handler
  const fig = sandbox.document.createElement('figure');
  fig.className = 'audio-embed';
  const card = sandbox.document.createElement('div');
  card.className = 'audio-card';
  const frame = sandbox.document.createElement('div');
  frame.className = 'audio-frame';
  const errBox = sandbox.document.createElement('div');
  errBox.className = 'media-error';
  const errText = { nodeType: 3, nodeValue: 'Audio playback failed here', parentElement: errBox };
  errBox.appendChild(errText);
  frame.appendChild(errBox);
  card.appendChild(frame);
  fig.appendChild(card);

  const soloErr = sandbox.document.createElement('div');
  soloErr.className = 'media-error';
  const soloText = { nodeType: 3, nodeValue: 'Standalone error message', parentElement: soloErr };
  soloErr.appendChild(soloText);

  content.innerHTML = '';
  content.appendChild(fig);
  content.appendChild(soloErr);

  // Simulate hover caret over both audio .media-error and standalone .media-error
  let activeTextNode = errText;
  sandbox.document.caretRangeFromPoint = () => ({ startContainer: activeTextNode, startOffset: 2 });
  content.dispatchEvent({ type: 'mousemove', clientX: 10, clientY: 10 });
  activeTextNode = soloText;
  content.dispatchEvent({ type: 'mousemove', clientX: 20, clientY: 20 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((dictCalls || []).length, 0, 'hovering .media-error must never schedule dictionary lookup');
});
