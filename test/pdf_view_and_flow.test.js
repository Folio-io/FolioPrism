'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const translator = require('../src/translator');
const pdfLayout = require('../src/shared/pdf_layout');
const { readSystemTextScale } = require('../src/main');
const {
  ROOT_DIR,
  createPdfDomHarness,
  createPdfFlowHarness,
} = require('./helpers/pdf_harness');

test('body.pdf-view toggles on PDF open and clears on non-PDF open; stepFont & systemTextScale drive PDF zoom', async () => {
  const { sandbox, body, content, cssVars } = createPdfDomHarness({ systemTextScale: 1.25 });
  await new Promise((r) => setTimeout(r, 30));

  // 系统文本缩放比例应写入 --text-scale，且 --font-size-base 保持基线字号
  assert.equal(cssVars['--text-scale'], '1.25');
  assert.equal(cssVars['--font-size-base'], '18px');

  const okPdf = await sandbox.__reader.openFile('D:\\papers\\demo.pdf');
  assert.equal(okPdf, true);
  assert.equal(body.classList.contains('pdf-view'), true, 'opening PDF must add body.pdf-view');

  const frame1 = content.querySelector('.pdf-frame.active');
  assert.ok(frame1, 'active PDF iframe must exist');
  assert.ok(frame1.src.includes('#zoom=125'), 'initial PDF iframe must reflect systemTextScale 125%, got ' + frame1.src);

  // 在 PDF 视图下调用「增大字号（stepFont(1)）」应联动放大 PDF 缩放而不是只改无效的 DOM 字号
  sandbox.__reader.stepFont(1);
  const frameAfterInc = content.querySelector('.pdf-frame.active');
  // 115% * 1.25 = 143.75 -> 144%
  assert.ok(frameAfterInc.src.includes('#zoom=144'), 'stepFont(1) in pdf-view must scale PDF to 144%, got ' + frameAfterInc.src);
  assert.equal(content.querySelector('#pdf-zoom-val').textContent, '144%');

  // 切换到非 PDF 文件后必须移除 body.pdf-view，恢复文章阅读流
  const okTxt = await sandbox.__reader.openFile('D:\\papers\\notes.txt');
  assert.equal(okTxt, true);
  assert.equal(body.classList.contains('pdf-view'), false, 'opening non-PDF must remove body.pdf-view');
});

test('clicking 重新翻译 after PDF translation sends force=true and busts iframe version', async () => {
  const { sandbox, content, postCalls } = createPdfDomHarness({ cachedOnFirst: true });
  // 打开文件时 app.js 还会发 /api/vocab/relocate 做生词路径自愈；这里只统计 PDF 翻译请求。
  const translateCalls = () => postCalls.filter((c) => c.pathname === '/api/pdf-translate');
  await new Promise((r) => setTimeout(r, 30));

  await sandbox.__reader.openFile('D:\\papers\\paper.pdf');
  const transBtn = content.querySelector('#pdf-translate');
  assert.ok(transBtn);

  // 首次点击「双语翻译」：force 应为 false，命中缓存后按钮变为「重新翻译」
  transBtn.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(translateCalls().length, 1);
  assert.equal(translateCalls()[0].pathname, '/api/pdf-translate');
  assert.equal(translateCalls()[0].body.force, false);
  assert.equal(transBtn.textContent, '重新翻译');

  const dualBefore = content.querySelector('.pdf-frame[data-frame="dual"]');
  assert.ok(dualBefore && dualBefore.src.includes('kind=dual'));

  // 再次点击「重新翻译」：必须传 force: true 并刷新译文 iframe URL
  transBtn.click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(translateCalls().length, 2);
  assert.equal(translateCalls()[1].pathname, '/api/pdf-translate');
  assert.equal(translateCalls()[1].body.force, true);

  const dualAfter = content.querySelector('.pdf-frame[data-frame="dual"]');
  assert.ok(dualAfter && dualAfter.src.includes('_t='), 're-translated dual iframe must carry cache-busting _t param');
});

test('validatePdfLanguages blocks same-language and mismatched source/target pairs', () => {
  const same = translator.validatePdfLanguages('zh-CN', 'en', 'zh-CN');
  assert.equal(same.ok, false);

  const mismatch = translator.validatePdfLanguages('zh-CN', 'en', 'en');
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.error.includes('自动检测'));

  const autoSame = translator.validatePdfLanguages('auto', 'zh-CN', 'zh-CN');
  assert.equal(autoSame.ok, false);

  const valid = translator.validatePdfLanguages('auto', 'en', 'zh-CN');
  assert.equal(valid.ok, true);
  assert.equal(valid.sourceCode, 'en');
  assert.equal(valid.targetCode, 'zh');
});

test('readSystemTextScale resolves to a bounded positive number', async () => {
  const s = await readSystemTextScale();
  assert.equal(typeof s, 'number');
  assert.ok(s >= 0.8 && s <= 2.25, 'unexpected systemTextScale: ' + s);
});

test('PDF flow reader supports toggle, paragraph translation, page translation, sentence granularity, and zh TTS', async () => {
  const pages = [
    {
      page: 1,
      blocks: [
        { id: 'p1-b0', kind: 'heading', text: 'Introduction to Data' },
        { id: 'p1-b1', kind: 'paragraph', text: 'Data drives modern machine learning systems effectively.' },
      ],
    },
    {
      page: 2,
      blocks: [
        { id: 'p2-b0', kind: 'paragraph', text: 'First page two sentence. Second page two sentence.' },
      ],
    },
  ];
  const translateMap = {
    'Introduction to Data': '数据导论',
    'Data drives modern machine learning systems effectively.': '数据有效驱动现代机器学习系统。',
    'First page two sentence.': '第二页第一句。',
    'Second page two sentence.': '第二页第二句。',
  };

  const { sandbox, content, btnBilingual, translateCalls, pdfPagesCalls, audioInstances } = createPdfFlowHarness({
    pages,
    translateMap,
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\papers\\flow.pdf');
  const frames = content.querySelector('#pdf-frames');
  const flowRoot = content.querySelector('#pdf-flow');
  const flowToggle = content.querySelector('#pdf-flow-toggle');
  assert.ok(frames && flowRoot && flowToggle);
  assert.equal(frames.hidden, false);
  assert.equal(flowRoot.hidden, true);
  assert.equal(pdfPagesCalls.length, 0);

  // 1. 切换到流式阅读
  flowToggle.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(frames.hidden, true);
  assert.equal(flowRoot.hidden, false);
  assert.equal(flowToggle.textContent, '原版 PDF');
  assert.equal(pdfPagesCalls.length, 1);

  const pageEls = content.querySelectorAll('.pdf-flow-page');
  assert.equal(pageEls.length, 2);

  // 2. 逐段翻译：只翻译第 1 页第 1 段，第 1 页第 2 段与第 2 页不触发翻译
  const p1Blk0Btn = pageEls[0].querySelectorAll('.pdf-block-trans-btn')[0];
  p1Blk0Btn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(translateCalls.length, 1);
  assert.deepStrictEqual(Array.from(translateCalls[0]), ['Introduction to Data']);
  const p1Blk0Zh = pageEls[0].querySelectorAll('.pdf-flow-block')[0].querySelector('.pdf-flow-zh');
  assert.ok(p1Blk0Zh && p1Blk0Zh.textContent === '数据导论');
  assert.equal(p1Blk0Zh.querySelectorAll(':scope > .tts-block-btn').length, 1);
  assert.equal(pageEls[0].querySelector('.pdf-page-status').textContent, '已译 1/2 段');
  assert.equal(pageEls[1].querySelector('.pdf-page-status').textContent, '共 1 段');

  // 点击译文朗读按钮
  p1Blk0Zh.querySelector(':scope > .tts-block-btn').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(p1Blk0Zh.classList.contains('tts-current'), true);
  const u0 = new URL(audioInstances[0].src);
  assert.equal(u0.searchParams.get('text'), '数据导论');
  assert.equal(u0.searchParams.get('voice'), 'zh-CN-XiaoxiaoNeural');
  sandbox.__reader.tts.stop();

  // 3. 逐页翻译：只翻译第 1 页剩余未译段落，第 2 页仍未翻译
  pageEls[0].querySelector('.pdf-page-trans-btn').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(translateCalls.length, 2);
  assert.deepStrictEqual(Array.from(translateCalls[1]), ['Data drives modern machine learning systems effectively.']);
  assert.equal(pageEls[0].querySelector('.pdf-page-status').textContent, '已译 2/2 段');
  assert.equal(pageEls[0].querySelector('.pdf-page-trans-btn').textContent, '已译本页');
  assert.equal(pageEls[1].querySelector('.pdf-page-status').textContent, '共 1 段');

  // 4. 切换为「逐句」粒度，逐段翻译第 2 页多句段落
  content.querySelector('.pdf-flow-gran button[data-gran="sent"]').click();
  pageEls[1].querySelector('.pdf-block-trans-btn').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(translateCalls.length, 3);
  assert.deepStrictEqual(Array.from(translateCalls[2]), ['First page two sentence.', 'Second page two sentence.']);
  const p2ZhLines = pageEls[1].querySelectorAll('.bi-zh');
  assert.equal(p2ZhLines.length, 2);
  assert.equal(p2ZhLines[0].querySelectorAll(':scope > .tts-block-btn').length, 1);
  assert.equal(p2ZhLines[1].querySelectorAll(':scope > .tts-block-btn').length, 1);

  // 5. 顶部 #btn-bilingual 切到「仅译文」并触发全文朗读
  btnBilingual.click();
  assert.equal(flowRoot.classList.contains('flow-mode-zh'), true);
  assert.equal(btnBilingual.textContent, '仅译文');

  const beforeStart = audioInstances.length;
  await sandbox.__reader.tts.start();
  const segs = sandbox.__reader.tts.state.segments;
  assert.deepStrictEqual(
    Array.from(segs.map((s) => s.text)),
    ['数据导论', '数据有效驱动现代机器学习系统。', '第二页第一句。', '第二页第二句。']
  );
  assert.equal(new URL(audioInstances[beforeStart].src).searchParams.get('voice'), 'zh-CN-XiaoxiaoNeural');
  sandbox.__reader.tts.stop();

  // 6. 切回原版 PDF 并验证原有缩放仍可用
  flowToggle.click();
  assert.equal(frames.hidden, false);
  assert.equal(flowRoot.hidden, true);
  assert.equal(flowToggle.textContent, '流式阅读');
  assert.equal(btnBilingual.textContent, '双语');
  sandbox.__reader.stepPdfZoom(1);
  assert.ok(content.querySelector('.pdf-frame.active').src.includes('#zoom=115'));
});

test('FolioPdfLayout reconstructs real sample PDF pages via pdfjs-dist without pdf2zh', async () => {
  const samplePdf = path.join(ROOT_DIR, 'test', 'fixtures', 'sample_two_column.pdf');
  assert.ok(fs.existsSync(samplePdf), 'sample PDF must exist for local pdf.js test');

  const pdfjs = await import('../node_modules/pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(fs.readFileSync(samplePdf));
  const task = pdfjs.getDocument({ data, isEvalSupported: false, verbosity: 0 });
  const doc = await task.promise;
  const pages = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      pages.push(pdfLayout.extractPageBlocks(tc.items, vp, p));
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }

  assert.equal(pages.length, 2, 'sample PDF should have 2 pages');
  for (let i = 0; i < pages.length; i++) {
    assert.equal(pages[i].page, i + 1);
    assert.ok(Array.isArray(pages[i].blocks) && pages[i].blocks.length > 0, `page ${i + 1} must have blocks`);
    for (const blk of pages[i].blocks) {
      assert.ok(blk.id && blk.text.trim().length > 0);
      assert.ok(blk.kind === 'heading' || blk.kind === 'paragraph');
    }
  }

  const p1Texts = pages[0].blocks.map((b) => b.text);
  const titleIdx = p1Texts.findIndex((txt) => txt.includes('Sample Two-Column Research Paper'));
  const leftIdx = p1Texts.findIndex((txt) => txt.includes('computational layout analysis'));
  const rightIdx = p1Texts.findIndex((txt) => txt.includes('Evaluation at Scale'));
  assert.ok(titleIdx >= 0, 'page 1 must contain paper title');
  assert.equal(pages[0].blocks[titleIdx].kind, 'heading');
  assert.ok(leftIdx > titleIdx, 'left-column paragraph must come after title');
  assert.ok(rightIdx > leftIdx, 'right-column heading must come after left-column paragraph');
  assert.equal(
    p1Texts[leftIdx].includes('Evaluation at Scale'),
    false,
    'left-column block must not merge with right-column heading'
  );
  assert.ok(
    pages[1].blocks.some((b) => b.text.includes('Conclusion and Future Work')),
    'page 2 must contain conclusion heading'
  );
});

test('FolioPdfLayout handles CJK joining, English hyphenation, footer noise, and two-column order', () => {
  const viewport = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };
  const items = [
    // 左栏：英文断词 + 第二段
    { str: 'First column discusses compu-', width: 180, height: 10, transform: [10, 0, 0, 10, 50, 700], fontName: 'f1' },
    { str: 'ting in modern systems.', width: 150, height: 10, transform: [10, 0, 0, 10, 50, 686], fontName: 'f1' },
    // 右栏：中文无空格拼接
    { str: '右栏第一行中文', width: 90, height: 10, transform: [10, 0, 0, 10, 340, 700], fontName: 'f2' },
    { str: '接续第二行内容。', width: 90, height: 10, transform: [10, 0, 0, 10, 340, 686], fontName: 'f2' },
    // 底部纯页码噪声（cy < 3% 或 > 97%）
    { str: '9', width: 6, height: 8, transform: [8, 0, 0, 8, 297, 12], fontName: 'f1' },
  ];

  const res = pdfLayout.extractPageBlocks(items, viewport, 2);
  assert.equal(res.page, 2);
  assert.equal(res.blocks.length, 2, 'footer page number should be dropped and 2 columns preserved');
  assert.equal(res.blocks[0].text, 'First column discusses computing in modern systems.');
  assert.equal(res.blocks[1].text, '右栏第一行中文接续第二行内容。');
});

test('PDF flow reader and PDF TTS work locally via pdf.js when backend pdf2zh returns 409', async () => {
  const mockPdfjsLib = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
          getTextContent: async () => ({
            items: [
              { str: 'Local PDF Heading', width: 160, height: 18, transform: [18, 0, 0, 18, 60, 720], fontName: 'f1' },
              { str: 'Local extraction works without python engine.', width: 240, height: 10, transform: [10, 0, 0, 10, 60, 690], fontName: 'f2' },
            ],
          }),
          cleanup() {},
        }),
        async cleanup() {},
      }),
      async destroy() {},
    }),
  };

  const { sandbox, content, translateCalls, pdfPagesCalls, pdfTextCalls } = createPdfFlowHarness({
    withPdfLayout: true,
    pdfjsLib: mockPdfjsLib,
    failBackendPdfExtract: true,
    translateMap: {
      'Local PDF Heading': '本地 PDF 标题',
      'Local extraction works without python engine.': '无需 Python 引擎即可完成本地抽取。',
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\papers\\local_only.pdf');
  const flowToggle = content.querySelector('#pdf-flow-toggle');
  flowToggle.click();
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(pdfPagesCalls.length, 0, 'must not call /api/pdf-pages when local pdf.js succeeds');
  assert.ok(
    mockPdfjsLib.GlobalWorkerOptions.workerSrc.endsWith('/vendor/pdf.worker.min.mjs'),
    'must configure local workerSrc'
  );
  const pageEls = content.querySelectorAll('.pdf-flow-page');
  assert.equal(pageEls.length, 1);

  pageEls[0].querySelector('.pdf-page-trans-btn').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(translateCalls.length, 1);
  assert.deepStrictEqual(Array.from(translateCalls[0]), [
    'Local PDF Heading',
    'Local extraction works without python engine.',
  ]);

  // 切回原版 PDF 视图并触发 PDF 全文朗读，也不应调用 /api/pdf-text
  flowToggle.click();
  await sandbox.__reader.tts.start();
  assert.equal(pdfTextCalls.length, 0, 'must not call /api/pdf-text when local pdfPagesCache/pdf.js succeeds');
  assert.ok(sandbox.__reader.tts.state.segments.length >= 2);
  sandbox.__reader.tts.stop();
});

test('R1-C3a: loadPdfJs resets cached promise on transient import failure or empty module and retries cleanly', () => {
  const driver = `
    'use strict';
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');

    const rootDir = ${JSON.stringify(ROOT_DIR)};
    const { loadRendererIntoSandbox } = require(path.join(rootDir, 'test', 'helpers', 'load_renderer'));
    const formatsCode = fs.readFileSync(path.join(rootDir, 'src', 'shared', 'formats.js'), 'utf8');
    const layoutCode = fs.readFileSync(path.join(rootDir, 'src', 'shared', 'pdf_layout.js'), 'utf8');

    class MockEl {
      constructor(tag, id) {
        this.tagName = String(tag || 'DIV').toUpperCase();
        this.id = id || '';
        this.parentNode = null;
        this.childNodes = [];
        this._text = '';
        this._classSet = new Set();
        this.style = {};
        this.dataset = {};
        this.listeners = {};
        this.hidden = false;
        this.value = '';
        this.title = '';
        this.disabled = false;
        this.options = [];
        this.attributes = {};
        this.src = '';
        this.nodeType = 1;
        this.classList = {
          add: (...cls) => cls.forEach((c) => c && this._classSet.add(c)),
          remove: (...cls) => cls.forEach((c) => c && this._classSet.delete(c)),
          contains: (c) => this._classSet.has(c),
          toggle: (c, f) => {
            if (f === undefined) {
              if (this._classSet.has(c)) this._classSet.delete(c);
              else this._classSet.add(c);
            } else if (f) this._classSet.add(c);
            else this._classSet.delete(c);
          },
        };
      }
      get className() { return Array.from(this._classSet).join(' '); }
      set className(v) { this._classSet = new Set(String(v || '').split(/\\s+/).filter(Boolean)); }
      get children() { return this.childNodes; }
      get parentElement() { return this.parentNode; }
      get textContent() { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text; }
      set textContent(v) { this.childNodes = []; this._text = String(v == null ? '' : v); }
      get innerHTML() { return this._text; }
      set innerHTML(html) {
        this.childNodes = [];
        this._text = String(html || '');
        const stack = [this];
        const re = /<\\/?([A-Za-z][A-Za-z0-9]*)\\b([^>]*)>|([^<]+)/g;
        let m;
        while ((m = re.exec(this._text)) !== null) {
          const top = stack[stack.length - 1];
          if (m[3] != null) { if (!top.childNodes.length) top._text += m[3]; continue; }
          const full = m[0], tag = m[1], raw = m[2] || '';
          if (full.startsWith('</')) {
            for (let i = stack.length - 1; i >= 1; i--) if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; }
            continue;
          }
          const el = new MockEl(tag);
          const are = /([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\\s>]+)))?/g;
          let am;
          while ((am = are.exec(raw)) !== null) el.setAttribute(am[1], am[2] != null ? am[2] : am[3] != null ? am[3] : am[4] != null ? am[4] : '');
          top.appendChild(el);
          if (!/\\/\\s*>$/.test(full) && !/^(br|hr|img|input)$/i.test(tag)) stack.push(el);
        }
      }
      appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = this; this.childNodes.push(c); return c; }
      remove() { if (!this.parentNode) return; const i = this.parentNode.childNodes.indexOf(this); if (i >= 0) this.parentNode.childNodes.splice(i, 1); this.parentNode = null; }
      addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
      click() { (this.listeners.click || []).forEach((fn) => fn({ type: 'click', preventDefault() {}, stopPropagation() {} })); }
      setAttribute(k, v) {
        const val = String(v);
        this.attributes[k] = val;
        if (k === 'id') this.id = val;
        else if (k === 'class') this.className = val;
        else if (k === 'src') this.src = val;
        else if (k === 'hidden') this.hidden = true;
      }
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
      closest() { return null; }
      querySelectorAll(sel) {
        const out = [];
        const walk = (root) => {
          for (const ch of root.childNodes) {
            if (sel.startsWith('#') && ch.id === sel.slice(1)) out.push(ch);
            else if (sel.startsWith('.') && ch._classSet.has(sel.slice(1))) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    }

    const rootDoc = new MockEl('HTML');
    const body = new MockEl('BODY');
    rootDoc.appendChild(body);
    const ids = {};
    for (const [tag, id] of [['ARTICLE','content'],['NAV','toc'],['SPAN','crumb'],['DIV','toast'],['DIV','progress'],['DIV','continue'],['BUTTON','btn-bilingual'],['DIV','trans-modal'],['DIV','lightbox']]) {
      ids[id] = new MockEl(tag, id);
      body.appendChild(ids[id]);
    }
    ids.lightbox.hidden = true;
    ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
      const ch = new MockEl('DIV');
      ch.className = cls;
      ids.lightbox.appendChild(ch);
    });
    ids.lightbox.appendChild(new MockEl('IMG', 'lb-img'));
    ids.progress.appendChild(new MockEl('I'));
    const fallback = new Map();
    const pdfPagesCalls = [];
    const sandbox = {
      console, setTimeout, clearTimeout, URL, Uint8Array, AbortController,
      performance: { now: () => Date.now() },
      localStorage: { _m: new Map(), getItem(k){return this._m.get(k)||null;}, setItem(k,v){this._m.set(k,String(v));}, removeItem(k){this._m.delete(k);} },
      location: { origin: 'http://127.0.0.1:7788', reload() {} },
      document: {
        readyState: 'complete',
        body,
        documentElement: { scrollHeight: 1000, clientHeight: 800, style: { setProperty() {} } },
        querySelector: (s) => rootDoc.querySelector(s) || (fallback.has(s) ? fallback.get(s) : fallback.set(s, new MockEl('DIV')).get(s)),
        querySelectorAll: (s) => rootDoc.querySelectorAll(s),
        getElementById: (id) => ids[id] || null,
        createElement: (t) => new MockEl(t),
        createTreeWalker: () => ({ nextNode: () => null }),
        addEventListener: () => {},
      },
      fetch: async (url) => {
        const u = new URL(String(url));
        const okJson = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
        if (u.pathname === '/api/config') return okJson({ defaultRoot: rootDir, defaultFile: '' });
        if (u.pathname === '/api/translate/status') return okJson({ engine: { available: false, tts: { available: false } }, config: { service: 'bing', sourceLang: 'auto', targetLang: 'zh-CN', openai: {}, tts: {} } });
        if (u.pathname === '/api/pdf-translate/current') return okJson({ job: null, output: null });
        if (u.pathname === '/api/raw') return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0x25,0x50,0x44,0x46]).buffer };
        if (u.pathname === '/api/pdf-pages') {
          pdfPagesCalls.push(u.searchParams.get('path'));
          return okJson({ path: u.searchParams.get('path'), pageCount: 1, pages: [{ page: 1, blocks: [{ id: 'b0', kind: 'paragraph', text: 'Backend fallback page' }] }], lang: 'en', mtime: 1 });
        }
        return okJson({});
      },
      NodeFilter: { SHOW_TEXT: 4 },
      getSelection: () => null,
      matchMedia: () => ({ matches: false, addEventListener() {} }),
    };
    sandbox.window = sandbox;
    sandbox.window.addEventListener = () => {};
    sandbox.window.scrollTo = () => {};
    sandbox.DOMPurify = { sanitize: (h) => h };
    sandbox.pdfjsLib = { malformed: true };

    const ctx = vm.createContext(sandbox);
    vm.runInContext(formatsCode, ctx, { filename: 'src/shared/formats.js' });
    vm.runInContext(layoutCode, ctx, { filename: 'src/shared/pdf_layout.js' });

    let importAttempts = 0;
    const workerCfg = { workerSrc: '' };
    loadRendererIntoSandbox(ctx, {
      importModuleDynamically: async (spec) => {
        assert.equal(spec, '/vendor/pdf.min.mjs');
        importAttempts++;
        if (importAttempts === 1) throw new Error('transient network/import glitch');
        if (importAttempts === 2) {
          const emptyMod = new vm.SyntheticModule([], function () {}, { context: ctx });
          await emptyMod.link(() => {});
          await emptyMod.evaluate();
          return emptyMod;
        }
        if (importAttempts === 3) {
          const badDefaultMod = new vm.SyntheticModule(['default'], function () {
            this.setExport('default', {});
          }, { context: ctx });
          await badDefaultMod.link(() => {});
          await badDefaultMod.evaluate();
          return badDefaultMod;
        }
        const okMod = new vm.SyntheticModule(['GlobalWorkerOptions', 'getDocument'], function () {
          this.setExport('GlobalWorkerOptions', workerCfg);
          this.setExport('getDocument', () => ({
            promise: Promise.resolve({
              numPages: 1,
              getPage: async () => ({
                getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
                getTextContent: async () => ({
                  items: [{ str: 'Recovered local PDF text.', width: 160, height: 12, transform: [12, 0, 0, 12, 60, 700], fontName: 'f1' }],
                }),
                cleanup() {},
              }),
              async cleanup() {},
            }),
            async destroy() {},
          }));
        }, { context: ctx });
        await okMod.link(() => {});
        await okMod.evaluate();
        return okMod;
      },
    });

    (async () => {
      await new Promise((r) => setTimeout(r, 20));

      await sandbox.__reader.openFile('D:\\\\papers\\\\retry1.pdf');
      ids.content.querySelector('#pdf-flow-toggle').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(importAttempts, 1);
      assert.equal(pdfPagesCalls.length, 1);

      await sandbox.__reader.openFile('D:\\\\papers\\\\retry2.pdf');
      ids.content.querySelector('#pdf-flow-toggle').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(importAttempts, 2);
      assert.equal(pdfPagesCalls.length, 2);

      await sandbox.__reader.openFile('D:\\\\papers\\\\retry3.pdf');
      ids.content.querySelector('#pdf-flow-toggle').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(importAttempts, 3);
      assert.equal(pdfPagesCalls.length, 3);

      await sandbox.__reader.openFile('D:\\\\papers\\\\retry4.pdf');
      ids.content.querySelector('#pdf-flow-toggle').click();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(importAttempts, 4, 'loadPdfJs must retry after previous failed/empty/invalid-shape attempts');
      assert.equal(pdfPagesCalls.length, 3, 'recovered local pdf.js must not call /api/pdf-pages');
      assert.ok(workerCfg.workerSrc.endsWith('/vendor/pdf.worker.min.mjs'));
      assert.ok(ids.content.textContent.includes('Recovered local PDF text.'));
    })().catch((e) => {
      console.error(e);
      process.exit(1);
    });
  `;

  const res = cp.spawnSync(process.execPath, ['--experimental-vm-modules', '-e', driver], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

test('P2-1: pdfPagesCache reuses unchanged file and invalidates immediately when X-File-Mtime or X-File-Size changes', async () => {
  let version = 1;
  let rawGetCount = 0;
  let rawHeadCount = 0;
  const mockPdfjsLib = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: ({ data }) => {
      const marker = data && data.length ? data[data.length - 1] : 1;
      return {
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
            getTextContent: async () => ({
              items: [
                {
                  str: marker === 1 ? 'Original PDF version one.' : 'Updated PDF version two.',
                  width: 220,
                  height: 12,
                  transform: [12, 0, 0, 12, 60, 700],
                  fontName: 'f1',
                },
              ],
            }),
            cleanup() {},
          }),
          async cleanup() {},
        }),
        async destroy() {},
      };
    },
  };

  const { sandbox, content } = createPdfFlowHarness({
    withPdfLayout: true,
    pdfjsLib: mockPdfjsLib,
    failBackendPdfExtract: true,
  });
  await new Promise((r) => setTimeout(r, 20));

  const origFetch = sandbox.fetch;
  sandbox.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/raw') {
      const method = String((init && init.method) || 'GET').toUpperCase();
      if (method === 'HEAD') rawHeadCount++;
      else rawGetCount++;
      const mtime = version === 1 ? '1700000001000' : '1700000002500';
      const size = version === 1 ? '5' : '6';
      const bytes = version === 1 ? new Uint8Array([0x25, 0x50, 0x44, 0x46, 1]) : new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x0a, 2]);
      return {
        ok: true,
        status: 200,
        headers: {
          get: (k) => {
            const lk = String(k).toLowerCase();
            if (lk === 'x-file-mtime') return mtime;
            if (lk === 'x-file-size' || lk === 'content-length') return size;
            return null;
          },
        },
        arrayBuffer: async () => bytes.buffer,
      };
    }
    return origFetch(url, init);
  };

  const pdfPath = 'D:\\papers\\mutable.pdf';
  await sandbox.__reader.openFile(pdfPath);
  content.querySelector('#pdf-flow-toggle').click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(rawGetCount, 1);
  assert.ok(content.textContent.includes('Original PDF version one.'));

  // Reopen same unchanged PDF: HEAD probe matches mtime+size -> reuses cache without re-fetching GET
  await sandbox.__reader.openFile(pdfPath);
  content.querySelector('#pdf-flow-toggle').click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(rawHeadCount, 1, 'reopening cached PDF must probe HEAD /api/raw');
  assert.equal(rawGetCount, 1, 'unchanged mtime+size must hit pdfPagesCache without GET');
  assert.ok(content.textContent.includes('Original PDF version one.'));

  // Overwrite PDF externally -> mtime & size change -> cache invalidates and displays new content
  version = 2;
  await sandbox.__reader.openFile(pdfPath);
  content.querySelector('#pdf-flow-toggle').click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(rawHeadCount, 2);
  assert.equal(rawGetCount, 2, 'changed mtime+size must invalidate cache and re-extract');
  assert.ok(content.textContent.includes('Updated PDF version two.'));
});

test('P2-3: Web local File API PDF supports flow reading, paragraph/page bilingual, TTS, and cache refresh without server PDF APIs', async () => {
  const mockPdfjsLib = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: ({ data }) => {
      const marker = data && data.length ? data[data.length - 1] : 1;
      return {
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
            getTextContent: async () => ({
              items: [
                { str: 'Web Local Paper Title ' + marker, width: 180, height: 18, transform: [18, 0, 0, 18, 60, 720], fontName: 'f1' },
                { str: 'Local browser PDF streaming works cleanly.', width: 250, height: 10, transform: [10, 0, 0, 10, 60, 690], fontName: 'f2' },
              ],
            }),
            cleanup() {},
          }),
          async cleanup() {},
        }),
        async destroy() {},
      };
    },
  };

  const { sandbox, content, translateCalls, pdfPagesCalls, pdfTextCalls } = createPdfFlowHarness({
    withPdfLayout: true,
    pdfjsLib: mockPdfjsLib,
    failBackendPdfExtract: true,
    translateMap: {
      'Web Local Paper Title 1': '浏览器本地论文标题 1',
      'Local browser PDF streaming works cleanly.': '浏览器本地 PDF 流式阅读运行顺畅。',
    },
  });
  sandbox.URL = Object.assign(URL, {
    createObjectURL: () => 'blob:http://127.0.0.1:7788/local-pdf-1',
    revokeObjectURL: () => {},
  });
  await new Promise((r) => setTimeout(r, 20));

  const buf1 = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1]).buffer;
  const fakeLocalPdf1 = {
    name: 'local-paper.pdf',
    size: buf1.byteLength,
    lastModified: 1700000100000,
    arrayBuffer: async () => buf1,
  };

  const opened = await sandbox.__reader.openLocalFile(fakeLocalPdf1);
  assert.equal(opened, true);
  const flowToggle = content.querySelector('#pdf-flow-toggle');
  const readBtn = content.querySelector('#pdf-read');
  assert.ok(flowToggle && readBtn, 'Web local PDF bar must expose #pdf-flow-toggle and #pdf-read');

  // Direct TTS before switching to flow mode must extract locally without touching /api/pdf-text
  await sandbox.__reader.tts.start();
  assert.equal(pdfTextCalls.length, 0);
  assert.equal(pdfPagesCalls.length, 0);
  assert.ok(sandbox.__reader.tts.state.segments.length >= 2);
  sandbox.__reader.tts.stop();

  // Switch to flow reading and translate page
  flowToggle.click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(pdfPagesCalls.length, 0, 'Web local PDF must never call /api/pdf-pages');
  assert.ok(content.textContent.includes('Web Local Paper Title 1'));

  content.querySelector('.pdf-page-trans-btn').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(translateCalls.length, 1);
  assert.ok(content.textContent.includes('浏览器本地论文标题 1'));

  // Open a newer local File with the same filename -> must not serve stale version 1
  const buf2 = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x0a, 2]).buffer;
  const fakeLocalPdf2 = {
    name: 'local-paper.pdf',
    size: buf2.byteLength,
    lastModified: 1700000200000,
    arrayBuffer: async () => buf2,
  };
  await sandbox.__reader.openLocalFile(fakeLocalPdf2);
  content.querySelector('#pdf-flow-toggle').click();
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(content.textContent.includes('Web Local Paper Title 2'));
});
