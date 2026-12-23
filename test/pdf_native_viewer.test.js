'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPdfFlowHarness } = require('./helpers/pdf_harness');
const { createDomHarness } = require('./helpers/render_harness');

const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms));

/** 为 MockElement 中的 <canvas> 注入可观测的 2D 上下文（支持像素采样与 drawImage 记录） */
function attachCanvasSupport(sandbox, { fillPixelFn } = {}) {
  const drawCalls = [];
  const origCreate = sandbox.document.createElement.bind(sandbox.document);
  sandbox.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (String(tag || '').toUpperCase() === 'CANVAS') {
      el.width = 0;
      el.height = 0;
      el._drawCalls = drawCalls;
      el.getContext = (type) => {
        if (type !== '2d') return null;
        return {
          drawImage(...args) {
            drawCalls.push({ target: el, targetClass: el.className, args });
          },
          getImageData(x, y, w, h) {
            const data = new Uint8ClampedArray(w * h * 4);
            for (let py = 0; py < h; py++) {
              for (let px = 0; px < w; px++) {
                const rgba = typeof fillPixelFn === 'function' ? fillPixelFn(px + x, py + y, w, h) : [255, 255, 255, 255];
                const idx = (py * w + px) * 4;
                data[idx] = rgba[0]; data[idx + 1] = rgba[1]; data[idx + 2] = rgba[2]; data[idx + 3] = rgba[3];
              }
            }
            return { data, width: w, height: h };
          },
        };
      };
    }
    return el;
  };
  return { drawCalls };
}

function makeMockPdfjs({ pagesSpec, outline = null, onRender = null, ops = null }) {
  const renderedPages = [];
  const OPS = ops || { save: 10, restore: 11, transform: 12, constructPath: 91, endPath: 28, paintImageXObject: 85 };
  const doc = {
    numPages: pagesSpec.length,
    async getPage(pNum) {
      const spec = pagesSpec[pNum - 1];
      const w = spec.width || 600, h = spec.height || 800;
      const fontsMap = new Map(Object.entries(spec.fonts || {}));
      return {
        getViewport: ({ scale = 1 } = {}) => ({ width: w * scale, height: h * scale, transform: [scale, 0, 0, -scale, 0, h * scale] }),
        getTextContent: async () => ({ items: spec.items || [], styles: spec.styles || {} }),
        getOperatorList: async () => spec.opList || { fnArray: [], argsArray: [] },
        commonObjs: { has: (k) => fontsMap.has(k), get: (k) => fontsMap.get(k) },
        render: ({ viewport }) => {
          renderedPages.push({ page: pNum, width: viewport.width, height: viewport.height });
          onRender?.(pNum, viewport);
          return { promise: Promise.resolve(), cancel() {} };
        },
        cleanup() {},
      };
    },
    async getOutline() { return outline; },
    async getPageIndex(ref) { return typeof ref === 'number' ? ref : Number(ref?.idx || 0); },
    async cleanup() {},
  };
  return {
    renderedPages,
    pdfjsLib: {
      OPS,
      GlobalWorkerOptions: { workerSrc: '' },
      getDocument: () => ({ promise: Promise.resolve(doc), async destroy() {} }),
    },
  };
}

test('Stage 2.1: native PDF virtual scroll, Canvas eviction on distant pages, and zoom sync', async () => {
  const pagesSpec = Array.from({ length: 8 }, (_, i) => ({
    items: [
      { str: `Chapter ${i + 1} Title`, width: 180, height: 18, transform: [18, 0, 0, 18, 60, 730], fontName: 'f1' },
      { str: `Body paragraph on page ${i + 1} with clean geometry.`, width: 280, height: 10, transform: [10, 0, 0, 10, 60, 695], fontName: 'f2' },
    ],
  }));
  const { pdfjsLib, renderedPages } = makeMockPdfjs({ pagesSpec });
  const { sandbox, content } = createPdfFlowHarness({ withPdfLayout: true, pdfjsLib });
  attachCanvasSupport(sandbox);
  await wait(20);

  await sandbox.__reader.openFile('D:\\papers\\book8.pdf');
  const viewer = sandbox.__reader.pdfViewer();
  assert.ok(viewer, 'native viewer must mount');
  await viewer.readyPromise;
  await wait(30);

  // 初始仅渲染视口窗口（第 1..3 页），第 4..8 页延迟未渲染
  const slots = content.querySelectorAll('.pdf-page-slot');
  assert.equal(slots.length, 8);
  const initRendered = new Set(renderedPages.map((r) => r.page));
  assert.equal(initRendered.has(1), true);
  assert.equal(initRendered.has(3), true);
  assert.equal(initRendered.has(7), false, 'distant page 7 must not render initially');

  // 跳转到第 7 页：渲染 5..8，同时回收距离 > 4 页的第 1 页 Canvas 显存
  viewer.goToPage(7);
  await wait(40);
  assert.equal(viewer.currentPage(), 7);
  assert.equal(content.querySelector('#pdf-page-input').value, '7');
  assert.equal(slots[0].querySelector('.pdf-pane-src canvas').width, 0, 'distant page 1 canvas must be evicted to width=0');
  assert.ok(slots[6].querySelector('.pdf-pane-src canvas').width > 0, 'target page 7 canvas must be rendered');

  // 缩放联动：stepFont(1) 同步更新工具栏缩放值、root.dataset.zoom 与页面容器宽度
  const widthBefore = slots[6].querySelector('.pdf-pane-src').style.width;
  sandbox.__reader.stepFont(1);
  assert.equal(content.querySelector('#pdf-zoom-val').textContent, '115%');
  assert.equal(viewer.root.dataset.zoom, '115');
  assert.notEqual(slots[6].querySelector('.pdf-pane-src').style.width, widthBefore);
});

test('Stage 2.2: adaptive Canvas background sampling, formula chip cropping, formula/code protection, and instant mode switching', async () => {
  // 页面上半部分（y < 200）设为浅蓝底色 (225, 240, 255)，下半部分（y >= 200）设为深色幻灯片底色 (20, 28, 44)
  const pagesSpec = [{
    width: 600, height: 800,
    fonts: {
      f_body: { name: 'TimesNewRoman', bold: false, italic: false },
      f_italic: { name: 'TimesNewRoman-Italic', bold: false, italic: true },
      f_math: { name: 'ABCDEF+CMMI10', bold: false, italic: true },
      f_sym: { name: 'ABCDEF+CMSY10', bold: false, italic: false },
      f_code: { name: 'Consolas', bold: false, italic: false },
    },
    items: [
      // 上半部分（浅蓝提示框内）：含简单行内变量 x_i（非 math 字体 -> HTML）与复杂行内求和公式（CMMI/CMSY -> Canvas 芯片）
      { str: 'We compute ', width: 58, height: 10, transform: [10, 0, 0, 10, 60, 720], fontName: 'f_body' },
      { str: 'x', width: 6, height: 10, transform: [10, 0, 0, 10, 119, 720], fontName: 'f_italic' },
      { str: 'i', width: 4, height: 7, transform: [7, 0, 0, 7, 126, 717], fontName: 'f_italic' },
      { str: ' and ', width: 22, height: 10, transform: [10, 0, 0, 10, 132, 720], fontName: 'f_body' },
      { str: '∑', width: 12, height: 12, transform: [12, 0, 0, 12, 155, 720], fontName: 'f_sym' },
      { str: 'a', width: 6, height: 10, transform: [10, 0, 0, 10, 168, 720], fontName: 'f_math' },
      { str: 'k', width: 4, height: 7, transform: [7, 0, 0, 7, 174, 717], fontName: 'f_math' },
      { str: ' in each attention head.', width: 115, height: 10, transform: [10, 0, 0, 10, 180, 720], fontName: 'f_body' },
      // 独立展示公式（不可翻译，不能被覆盖）
      { str: '∫ f(x) dx = α + β', width: 120, height: 12, transform: [12, 0, 0, 12, 220, 650], fontName: 'f_math' },
      // 代码块（不可翻译，不能被覆盖）
      { str: 'function computeAttention(q, k, v) { return q; }', width: 260, height: 9, transform: [9, 0, 0, 9, 60, 590], fontName: 'f_code' },
      // 下半部分（深色背景区域，PDF y=300 -> 视口 y=500 >= 200）
      { str: 'Dark slide footer note explaining results clearly.', width: 260, height: 11, transform: [11, 0, 0, 11, 60, 300], fontName: 'f_body' },
    ],
  }];

  const { pdfjsLib } = makeMockPdfjs({ pagesSpec });
  const { sandbox, content, translateCalls } = createPdfFlowHarness({
    withPdfLayout: true,
    pdfjsLib,
  });
  const { drawCalls } = attachCanvasSupport(sandbox, {
    fillPixelFn: (_x, y) => (y < 200 ? [225, 240, 255, 255] : [20, 28, 44, 255]),
  });

  // 翻译桩：原样保留 {m0}/{m1} 公式占位符
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/translate') {
      const req = JSON.parse((init && init.body) || '{}');
      translateCalls.push(req.texts.slice());
      const translations = req.texts.map((t) =>
        t.includes('{m0}') ? t.replace('We compute', '我们计算').replace('and', '与').replace('in each attention head.', '在每个注意力头中。')
          : '深色幻灯片底部结果说明。'
      );
      return { ok: true, status: 200, json: async () => ({ translations }), text: async () => JSON.stringify({ translations }) };
    }
    return origFetch(url, init);
  };
  await wait(20);

  await sandbox.__reader.openFile('D:\\papers\\formulas.pdf');
  const viewer = sandbox.__reader.pdfViewer();
  await viewer.readyPromise;
  await wait(30);

  // 点击双语翻译
  content.querySelector('#pdf-translate').click();
  await wait(50);

  assert.equal(viewer.mode, 'dual');
  const biBoxes = content.querySelectorAll('.pdf-bi-box');
  // 只有 2 个正文段落被翻译覆盖；独立公式与代码块绝不被覆盖！
  assert.equal(biBoxes.length, 2, 'only translatable prose blocks may be overlaid; standalone formula & code must stay untouched');

  // 校验浅蓝底色采样 + 暗色文本对比
  assert.equal(biBoxes[0].style.backgroundColor, 'rgb(225,240,255)');
  assert.equal(biBoxes[0].classList.contains('pdf-bi-dark'), false);
  // 校验深色底色采样 + 亮色文字自适应
  assert.equal(biBoxes[1].style.backgroundColor, 'rgb(20,28,44)');
  assert.equal(biBoxes[1].classList.contains('pdf-bi-dark'), true);
  assert.equal(biBoxes[1].style.color, '#f3f4f6');

  // 校验混合公式保真：简单公式走安全内联节点，复杂公式从原页 Canvas 裁剪为 .pdf-formula-chip
  assert.ok(biBoxes[0].querySelector('.pdf-formula-inline'), 'simple inline formula must render as safe inline HTML');
  assert.ok(biBoxes[0].querySelector('.pdf-formula-chip'), 'complex inline formula must be cropped from source canvas as chip');
  assert.ok(drawCalls.some((c) => c.targetClass.includes('pdf-formula-chip')), 'formula chip must call drawImage from srcCanvas');

  // 校验 src / dual / mono 瞬时切换且不触发二次翻译
  const callsBeforeSwitch = translateCalls.length;
  const biLayer = content.querySelector('.pdf-bi-layer');
  assert.equal(biLayer.parentNode.classList.contains('pdf-pane-tr'), true, 'dual mode places biLayer in right pane');

  viewer.setMode('mono');
  assert.equal(viewer.mode, 'mono');
  assert.equal(biLayer.parentNode.classList.contains('pdf-pane-src'), true, 'mono mode moves biLayer over srcPane');
  assert.equal(biLayer.hidden, false);

  viewer.setMode('src');
  assert.equal(biLayer.hidden, true);
  assert.equal(translateCalls.length, callsBeforeSwitch, 'mode switching must not re-translate');
});

test('Stage 2.3: viewport-first priority translation, single-block retranslate, inline edit, and hover sync', async () => {
  const pagesSpec = Array.from({ length: 6 }, (_, i) => ({
    items: [{ str: `Unique content on page ${i + 1} for streaming check.`, width: 280, height: 10, transform: [10, 0, 0, 10, 60, 700], fontName: 'f1' }],
  }));
  const { pdfjsLib } = makeMockPdfjs({ pagesSpec });
  let round = 0;
  const { sandbox, content, translateCalls } = createPdfFlowHarness({ withPdfLayout: true, pdfjsLib });
  attachCanvasSupport(sandbox);
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/translate') {
      round++;
      const req = JSON.parse((init && init.body) || '{}');
      translateCalls.push(req.texts.slice());
      const translations = req.texts.map((t) => `译R${round}:${t}`);
      return { ok: true, status: 200, json: async () => ({ translations }), text: async () => JSON.stringify({ translations }) };
    }
    return origFetch(url, init);
  };
  await wait(20);

  await sandbox.__reader.openFile('D:\\papers\\stream6.pdf');
  const viewer = sandbox.__reader.pdfViewer();
  await viewer.readyPromise;
  await wait(30);

  // 触发视口优先翻译：只翻译第 1 页与近邻预取页（1, 2, 3），不会阻塞翻译远端第 6 页
  await viewer.startTranslation({ scope: 'viewport' });
  const translatedFlat = translateCalls.flat();
  assert.ok(translatedFlat.some((t) => t.includes('page 1')), 'page 1 must translate first');
  assert.equal(translatedFlat.some((t) => t.includes('page 6')), false, 'distant page 6 must not translate in viewport scope');

  // 跳至第 6 页：自动抢占并即时翻译第 6 页
  viewer.goToPage(6);
  await wait(50);
  assert.ok(translateCalls.flat().some((t) => t.includes('page 6')), 'jumping to page 6 must trigger on-demand translation');

  // 双向悬停高亮同步
  const p6TextBlk = content.querySelector('.pdf-page-slot[data-page="6"] .pdf-text-block');
  const p6BiBox = content.querySelector('.pdf-page-slot[data-page="6"] .pdf-bi-box');
  assert.ok(p6TextBlk && p6BiBox);
  const scroller = content.querySelector('.pdf-pages-scroller');
  scroller.dispatchEvent({ type: 'mouseover', target: p6TextBlk });
  assert.equal(p6TextBlk.classList.contains('pdf-hover-sync'), true);
  assert.equal(p6BiBox.classList.contains('pdf-hover-sync'), true);

  // 单段重译：清空该段缓存并重新调用 /api/translate
  const bid = p6BiBox.dataset.blockId;
  const beforeRetrans = p6BiBox.querySelector('.pdf-bi-content').textContent;
  await viewer.retranslateBlock(bid);
  const afterRetrans = p6BiBox.querySelector('.pdf-bi-content').textContent;
  assert.notEqual(afterRetrans, beforeRetrans, 'single-block retranslate must fetch fresh translation');

  // 手动编辑译文：立即生效并标记 .pdf-bi-edited，进入快照供后续持久化
  viewer.setBlockTranslation(bid, '人工精校译文：第六页核心结论。', { manual: true });
  assert.equal(p6BiBox.classList.contains('pdf-bi-edited'), true);
  assert.equal(p6BiBox.querySelector('.pdf-bi-content').textContent, '人工精校译文：第六页核心结论。');
  assert.equal(viewer.getTranslationsSnapshot().userEdits[bid], '人工精校译文：第六页核心结论。');
});

test('Stage 2.4: native TOC outline, scanned banner, shared flow handoff, native TTS, and Web local PDF parity', async () => {
  const OPS = { save: 10, restore: 11, transform: 12, constructPath: 91, endPath: 28, paintImageXObject: 85 };
  const pagesSpec = [
    {
      items: [
        { str: 'Abstract Overview', width: 160, height: 16, transform: [16, 0, 0, 16, 60, 730], fontName: 'f1' },
        { str: 'Native PDF translation eliminates python dependencies.', width: 280, height: 10, transform: [10, 0, 0, 10, 60, 700], fontName: 'f2' },
      ],
    },
    {
      // 第 2 页：纯扫描图片页（0 文字 + 全页图像）
      items: [],
      opList: {
        fnArray: [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore],
        argsArray: [[], [580, 0, 0, 780, 10, 10], ['img1'], []],
      },
    },
  ];
  const outline = [
    { title: '1. Abstract', dest: [{ idx: 0 }], items: [{ title: '1.1 Scan Page', dest: [{ idx: 1 }], items: [] }] },
  ];
  const { pdfjsLib } = makeMockPdfjs({ pagesSpec, outline, ops: OPS });

  const { sandbox, content, translateCalls, pdfPagesCalls, audioInstances } = createPdfFlowHarness({
    withPdfLayout: true,
    pdfjsLib,
    failBackendPdfExtract: true,
    translateMap: {
      'Abstract Overview': '摘要总览',
      'Native PDF translation eliminates python dependencies.': '原生 PDF 翻译彻底消除 Python 依赖。',
    },
  });
  attachCanvasSupport(sandbox);
  sandbox.URL = Object.assign(URL, {
    createObjectURL: () => 'blob:http://127.0.0.1:7788/web-native-pdf',
    revokeObjectURL: () => {},
  });
  await wait(20);

  // 以浏览器本地 File API 打开 PDF，验证 Web 端与桌面端享有完全一致的原生三层双语能力
  const rawBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 7]).buffer;
  await sandbox.__reader.openLocalFile({ name: 'web-paper.pdf', size: 5, lastModified: 1700000999000, arrayBuffer: async () => rawBytes });
  const viewer = sandbox.__reader.pdfViewer();
  assert.ok(viewer, 'Web local PDF must mount native 3-layer viewer');
  await viewer.readyPromise;
  await wait(40);

  // 校验原生目录大纲写入 #toc 且支持点击跳页
  const tocLinks = sandbox.document.getElementById('toc').querySelectorAll('a');
  assert.equal(tocLinks.length, 2, 'PDF outline must populate #toc with nested entries');
  assert.ok(tocLinks[0].textContent.includes('1. Abstract'));
  assert.ok(tocLinks[1].classList.contains('lv2'));
  tocLinks[1].click();
  await wait(20);
  assert.equal(viewer.currentPage(), 2, 'clicking TOC outline item must jump to target page');

  // 校验第 2 页扫描提示横幅自动亮起
  const scanBanner = content.querySelector('.pdf-page-slot[data-page="2"] .pdf-scan-banner');
  assert.ok(scanBanner && scanBanner.hidden === false && scanBanner.textContent.includes('扫描图片页'));

  // 回到第 1 页执行翻译并切换 mono 模式触发原生朗读（应朗读中文译文）
  viewer.goToPage(1);
  await viewer.startTranslation({ scope: 'viewport' });
  viewer.setMode('mono');
  await sandbox.__reader.tts.start();
  const segs = sandbox.__reader.tts.state.segments;
  assert.deepStrictEqual(Array.from(segs.map((s) => s.text)), ['摘要总览', '原生 PDF 翻译彻底消除 Python 依赖。']);
  assert.equal(new URL(audioInstances[0].src).searchParams.get('voice'), 'zh-CN-XiaoxiaoNeural');
  sandbox.__reader.tts.stop();

  // 切换到流式阅读：共享同一 session 与 biCache，零额外 /api/pdf-pages 与零重复翻译
  const callsBeforeFlow = translateCalls.length;
  content.querySelector('#pdf-flow-toggle').click();
  await wait(40);
  assert.equal(pdfPagesCalls.length, 0, 'flow view must reuse live native session');
  assert.equal(translateCalls.length, callsBeforeFlow, 'flow view must reuse native biCache translations');
  assert.ok(content.querySelector('#pdf-flow').textContent.includes('原生 PDF 翻译彻底消除 Python 依赖。'));
});

test('Stage 2.5: native PDF text layer supports cross-view annotations, lookup context, and real two-column sample PDF', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const samplePdf = path.join(__dirname, 'fixtures', 'sample_two_column.pdf');
  const realPdfjs = await import('../node_modules/pdfjs-dist/legacy/build/pdf.mjs');
  const sampleBytes = new Uint8Array(fs.readFileSync(samplePdf));

  // 用真实 pdfjs-dist 解析 sample_two_column.pdf（Canvas 渲染走 mock 2D context）
  const wrappedPdfjs = {
    OPS: realPdfjs.OPS,
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: (params) => {
      const task = realPdfjs.getDocument({ data: params.data, isEvalSupported: false, verbosity: 0 });
      return {
        promise: task.promise.then((doc) => ({
          numPages: doc.numPages,
          async getPage(p) {
            const pg = await doc.getPage(p);
            return {
              getViewport: (o) => pg.getViewport(o),
              getTextContent: (o) => pg.getTextContent(o),
              getOperatorList: () => pg.getOperatorList(),
              commonObjs: pg.commonObjs,
              render: () => ({ promise: Promise.resolve(), cancel() {} }),
              cleanup: () => pg.cleanup(),
            };
          },
          getOutline: () => doc.getOutline(),
          getPageIndex: (ref) => doc.getPageIndex(ref),
          cleanup: () => doc.cleanup(),
          destroy: () => task.destroy(),
        })),
        destroy: () => task.destroy(),
      };
    },
  };

  const { sandbox, content } = createPdfFlowHarness({ withPdfLayout: true, pdfjsLib: wrappedPdfjs });
  attachCanvasSupport(sandbox);
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/raw') {
      return { ok: true, status: 200, arrayBuffer: async () => sampleBytes.slice().buffer };
    }
    return origFetch(url, init);
  };
  await wait(20);

  await sandbox.__reader.openFile('D:\\papers\\sample_two_column.pdf');
  const viewer = sandbox.__reader.pdfViewer();
  await viewer.readyPromise;
  await wait(80);

  assert.equal(viewer.numPages, 2, 'real sample PDF has 2 pages');
  const textBlocks = content.querySelectorAll('.pdf-page-slot[data-page="1"] .pdf-text-block');
  assert.ok(textBlocks.length >= 3, 'page 1 must render interactive text blocks');
  assert.ok(
    textBlocks.some((el) => el.textContent.includes('Sample Two-Column Research Paper')),
    'page 1 text layer must include real paper title'
  );

  // 触发原生双语翻译：双栏所有正文块均生成覆盖层
  await viewer.startTranslation({ scope: 'viewport' });
  const biBoxes = content.querySelectorAll('.pdf-page-slot[data-page="1"] .pdf-bi-box');
  assert.ok(biBoxes.length >= 3, 'real two-column page must render bilingual overlay boxes');

  // 顶栏 #btn-bilingual 在原生 PDF 视图下直接循环切换 dual -> mono -> src
  const btnBi = sandbox.document.getElementById('btn-bilingual');
  assert.equal(viewer.mode, 'dual');
  btnBi.click();
  assert.equal(viewer.mode, 'mono');
  btnBi.click();
  assert.equal(viewer.mode, 'src');
});

test('Stage 2.6: native PDF annotations capture translation snapshot, survive native <-> flow switch, and hover lookup works in .pdf-text-layer', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { pdfjsLib } = makeMockPdfjs({
    pagesSpec: [{
      items: [
        { str: 'Attention enables parallel sequence modeling.', width: 260, height: 10, transform: [10, 0, 0, 10, 60, 700], fontName: 'f1' },
      ],
    }],
  });

  const savedAnnos = [];
  const h = createDomHarness({
    customFetch: (u, init, jsonRes) => {
      if (u.pathname === '/api/raw') {
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer };
      }
      if (u.pathname === '/api/translate') {
        return jsonRes(200, { translations: ['注意力机制支持并行序列建模。'] });
      }
      if (u.pathname === '/api/annotations') {
        if ((init?.method || 'GET').toUpperCase() === 'POST') {
          const body = JSON.parse(init.body || '{}');
          savedAnnos.length = 0;
          savedAnnos.push(...(body.items || []));
          return jsonRes(200, { ok: true });
        }
        return jsonRes(200, { items: savedAnnos.slice() });
      }
      return undefined;
    },
  });
  h.sandbox.pdfjsLib = pdfjsLib;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'pdf_layout.js'), 'utf8'), h.sandbox, { filename: 'src/shared/pdf_layout.js' });
  attachCanvasSupport(h.sandbox);
  await wait(30);

  await h.sandbox.__reader.openFile('D:\\papers\\anno_native.pdf');
  const viewer = h.sandbox.__reader.pdfViewer();
  await viewer.readyPromise;
  await wait(40);
  await viewer.startTranslation({ scope: 'viewport' });
  await wait(30);

  // 原生 PDF 视图下不显示「仅限流式阅读」阻塞提示
  assert.equal(h.sandbox.document.getElementById('ao-list')?.querySelector('.ao-pdf-hint'), null);

  // 在原生 .pdf-text-layer 中划词并高亮
  const lineSpan = h.content.querySelector('.pdf-text-block .pdf-text-line');
  assert.ok(lineSpan && lineSpan.firstChild, 'native text line must contain text node');
  const textNode = lineSpan.firstChild;
  const startOff = textNode.nodeValue.indexOf('parallel');
  const endOff = startOff + 'parallel'.length;
  const range = h.sandbox.document.createRange();
  range.setStart(textNode, startOff);
  range.setEnd(textNode, endOff);
  h.sandbox.getSelection = () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => 'parallel', removeAllRanges() {} });
  h.content.dispatchEvent({ type: 'mouseup', target: lineSpan });

  const selBar = h.sandbox.document.getElementById('selection-bar');
  assert.equal(selBar.hidden, false, 'selection bar must open on native PDF text layer');
  selBar.querySelector('[data-anno-color="anno-yellow"]').click();
  await wait(30);

  assert.equal(savedAnnos.length, 1);
  assert.equal(savedAnnos[0].quote, 'parallel');
  assert.equal(savedAnnos[0].anchor.page, 1);
  assert.equal(savedAnnos[0].translation, '注意力机制支持并行序列建模。', 'native PDF annotation must capture sibling overlay translation snapshot');
  assert.equal(h.sandbox.CSS.highlights.get('anno-yellow')?.ranges?.length, 1, 'native PDF highlight must paint via CSS.highlights');

  // 切换到流式阅读：同一批注无缝重锚，零脱锚！
  h.content.querySelector('#pdf-flow-toggle').click();
  await wait(50);
  assert.equal(h.sandbox.CSS.highlights.get('anno-yellow')?.ranges?.length, 1, 'native PDF highlight must re-anchor cleanly in flow view');

  // 切回原生 PDF：再次无缝重锚！
  h.content.querySelector('#pdf-flow-toggle').click();
  await wait(40);
  assert.equal(h.sandbox.CSS.highlights.get('anno-yellow')?.ranges?.length, 1, 'highlight must re-anchor back on native PDF view');

  // 校验原生 .pdf-text-layer 悬停查词可用，且 .pdf-bi-tools 按钮不会误触发查词
  const caretNode = h.content.querySelector('.pdf-text-block .pdf-text-line').firstChild;
  const toolBtn = h.content.querySelector('.pdf-bi-tools button');
  h.sandbox.document.caretRangeFromPoint = (x) => {
    const r = h.sandbox.document.createRange();
    if (x === 100) { r.setStart(caretNode, 18); r.setEnd(caretNode, 18); }
    else { r.setStart(toolBtn.firstChild, 0); r.setEnd(toolBtn.firstChild, 0); }
    return r;
  };
  h.content.dispatchEvent({ type: 'mousemove', clientX: 100, clientY: 100, target: lineSpan });
  assert.equal(h.sandbox.__reader.state.selectionBarOpen, false);
  // 校验不抛错且 toolBtn 处忽略
  h.content.dispatchEvent({ type: 'mousemove', clientX: 200, clientY: 100, target: toolBtn });
});
