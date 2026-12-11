'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { ROOT_DIR, createDomHarness } = require('./helpers/render_harness');
const { createPdfFlowHarness } = require('./helpers/pdf_harness');
const { waitForCondition } = require('./helpers/install_harness');

const CONFIG_PATH = require.resolve('../src/translator/config');
const ENGINES_PATH = require.resolve('../src/translator/engines');
const HTTP_PATH = require.resolve('../src/translator/http');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function richMarkedParse(md) {
  return String(md || '')
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter(Boolean)
    .map((ln) => {
      const hm = /^(#{1,3})\s+(.+)$/.exec(ln);
      if (hm) return `<h${hm[1].length}>${hm[2]}</h${hm[1].length}>`;
      const im = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(ln);
      if (im) return `<p><img src="${im[2]}" alt="${im[1]}"></p>`;
      return `<p>${ln}</p>`;
    })
    .join('\n');
}

/* ========================================================================== */
/* 1. 并发翻译取消竞态                                                          */
/* ========================================================================== */

test('Risk-1: closing last tab (showWelcome) aborts bilingual batch and stops stale UI updates', async () => {
  let resolveSlow = null;
  let capturedSignal = null;
  const docA = 'D:\\Docs\\CancelTest.md';
  const h = createDomHarness({
    markedParse: richMarkedParse,
    files: { [docA]: { text: '# Heading\n\nAlpha sentence for translation. Beta sentence for translation.' } },
    customFetch: async (u, init, jsonRes) => {
      if (u.pathname === '/api/translate') {
        capturedSignal = init && init.signal;
        return new Promise((resolve, reject) => {
          if (capturedSignal) {
            capturedSignal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
          resolveSlow = () => resolve(jsonRes(200, { translations: ['甲句', '乙句', '标题'] }));
        });
      }
      return undefined;
    },
  });

  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);
  await h.sandbox.__reader.openFile(docA);
  h.sandbox.__reader.bilingual.setMode('dual');
  await waitForCondition(() => Boolean(capturedSignal));
  assert.equal(capturedSignal.aborted, false);

  // Close the only tab -> showWelcome() must abort in-flight bilingual requests and reset mode
  h.sandbox.__reader.tabs.close();
  assert.equal(capturedSignal.aborted, true, 'closing last tab must abort in-flight bilingual signal');
  assert.equal(h.sandbox.__reader.bilingual.mode(), 'off');
  assert.equal(h.sandbox.document.getElementById('btn-bilingual').textContent, '双语');

  if (resolveSlow) resolveSlow();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.sandbox.__reader.bilingual.mode(), 'off');
  assert.equal(h.sandbox.document.getElementById('btn-bilingual').textContent, '双语');
  assert.equal(h.sandbox.document.getElementById('toast').textContent.includes('逐句双语已生成'), false);
});

test('Risk-1: PDF flow cancels in-flight batches on gran switch, flow close, clear+retry, and same-PDF reload', async () => {
  const pages = [
    { page: 1, blocks: [{ id: 'p1-b0', kind: 'paragraph', text: 'First sentence one. Second sentence two.' }] },
    { page: 2, blocks: [{ id: 'p2-b0', kind: 'paragraph', text: 'Page two paragraph text.' }] },
  ];
  const pending = [];
  const signals = [];
  const h = createPdfFlowHarness({ pages });
  const origFetch = h.sandbox.fetch;
  h.sandbox.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/translate') {
      const sig = init && init.signal;
      signals.push(sig);
      const body = JSON.parse(init.body);
      return new Promise((resolve) => {
        pending.push({
          texts: body.texts,
          resolve: () => resolve({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ translations: body.texts.map((t) => '译:' + t) }),
            json: async () => ({ translations: body.texts.map((t) => '译:' + t) }),
          }),
        });
      });
    }
    return origFetch(url, init);
  };

  await new Promise((r) => setTimeout(r, 20));
  await h.sandbox.__reader.openFile('D:\\papers\\race.pdf');
  const flow1 = h.sandbox.__reader.pdfFlow();
  await flow1.toggle(true);

  // 1) Start para translation on page 1 -> switch granularity to 'sent' mid-flight
  const p1Task = flow1.translatePage(1);
  await waitForCondition(() => pending.length === 1);
  assert.equal(signals[0].aborted, false);
  flow1.setGran('sent');
  assert.equal(signals[0].aborted, true, 'switching granularity must abort previous PDF flow batch');
  pending[0].resolve();
  await p1Task;
  assert.equal(h.content.querySelectorAll('.bi-zh').length, 0, 'stale para batch must not mark blocks sentActive');

  // 2) Clear + immediate retry on page 2: stale finally must NOT unlock active run
  flow1.setGran('para');
  const p2RunA = flow1.translatePage(2);
  await waitForCondition(() => pending.length === 2);
  flow1.clearTranslations();
  const p2RunB = flow1.translatePage(2);
  await waitForCondition(() => pending.length === 3);
  pending[1].resolve();
  await p2RunA;
  // Run B is still in flight; calling translatePage(2) again must be blocked by rec.translating === true
  flow1.translatePage(2);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pending.length, 3, 'stale finally must not clear rec.translating of newer run');

  // 3) Exiting flow mode aborts Run B
  await flow1.toggle(false);
  assert.equal(signals[2].aborted, true, 'closing flow mode must abort in-flight batch');
  pending[2].resolve();
  await p2RunB;

  // 4) Reloading the same PDF file isolates old controller via state.pdfFlow === controller
  await flow1.toggle(true);
  const p2RunOld = flow1.translatePage(2);
  await waitForCondition(() => pending.length === 4);
  await h.sandbox.__reader.openFile('D:\\papers\\race.pdf');
  assert.equal(signals[3].aborted, true, 'reloading same PDF must dispose old controller and abort signal');
  pending[3].resolve();
  await p2RunOld;
});

/* ========================================================================== */
/* 2. 查词缓存一致性 & engines.js hedgeTimer 兜底                               */
/* ========================================================================== */

test('Risk-2: lookup cache keys on runtimeCfg.trans + glossary, skips untranslated fallback, and clears on config change', async () => {
  let dictMode = 'youdao';
  let dictFetches = 0;
  const docPath = 'D:\\docs\\cache.md';
  const h = createDomHarness({
    markedParse: richMarkedParse,
    files: { [docPath]: { text: 'Quantum entanglement test.' } },
    customFetch: async (u, init, jsonRes) => {
      if (u.pathname === '/api/translate/status') {
        return jsonRes(200, {
          engine: { tts: { available: false } },
          config: {
            service: 'bing',
            sourceLang: 'auto',
            targetLang: 'zh-CN',
            translationStyle: 'academic',
            glossary: { global: '', byDir: {} },
            openai: { model: 'deepseek-chat' },
            tts: {},
          },
        });
      }
      if (u.pathname === '/api/translate/config' && init && init.method === 'POST') {
        const patch = JSON.parse(init.body || '{}');
        return jsonRes(200, Object.assign({
          service: 'bing',
          sourceLang: 'auto',
          targetLang: 'zh-CN',
          translationStyle: 'academic',
          glossary: { global: '', byDir: {} },
          openai: { model: 'deepseek-chat' },
          tts: {},
        }, patch));
      }
      if (u.pathname === '/api/dict') {
        dictFetches++;
        const w = u.searchParams.get('word') || '';
        if (dictMode === 'untranslated') {
          return jsonRes(200, { word: w, phonetic: '', meanings: [w], source: 'translate', cacheable: false });
        }
        if (dictMode === 'glossary') {
          return jsonRes(200, { word: w, phonetic: '', meanings: ['自定义量子术语'], source: 'glossary' });
        }
        return jsonRes(200, { word: w, phonetic: 'q', meanings: ['有道释义'], source: 'youdao' });
      }
      return undefined;
    },
  });

  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);
  await h.sandbox.__reader.openFile(docPath);

  const p = h.content.querySelector('p');
  const rect = { left: 20, right: 80, top: 100, bottom: 120, width: 60, height: 20 };
  const triggerLookup = async (word) => {
    const tn = p.firstChild;
    const idx = tn.nodeValue.indexOf(word);
    const r = h.sandbox.document.createRange();
    r.setStart(tn, idx);
    r.setEnd(tn, idx + word.length);
    r._rect = rect;
    h.sandbox.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => r,
      toString: () => word,
      removeAllRanges() {},
    });
    h.content.dispatchEvent({ type: 'mouseup', target: p });
    h.sandbox.document.getElementById('sb-lookup').click();
    await new Promise((res) => setTimeout(res, 20));
  };

  // 1) Untranslated fallback must NOT be cached
  dictMode = 'untranslated';
  await triggerLookup('Quantum');
  assert.equal(dictFetches, 1);
  dictMode = 'youdao';
  await triggerLookup('Quantum');
  assert.equal(dictFetches, 2, 'untranslated fallback must not be cached');
  assert.ok(h.wtDefs.textContent.includes('有道释义'));

  // 2) Valid Youdao result IS cached on repeat lookup
  await triggerLookup('Quantum');
  assert.equal(dictFetches, 2, 'valid youdao lookup should hit frontend LRU cache');

  // 3) Adding a glossary term via appendGlossaryTerm must invalidate cached youdao result immediately
  dictMode = 'glossary';
  await h.sandbox.__reader.settings.appendGlossaryTerm('Quantum', '自定义量子术语');
  await triggerLookup('Quantum');
  assert.equal(dictFetches, 3, 'glossary update must bypass old frontend dictCache');
  assert.ok(h.wtDefs.textContent.includes('自定义量子术语'));
});

test('Risk-2: engines.js hedgeTimer does not double-run fallback when both fail and avoids untranslated _skip winning over Youdao', async () => {
  const tmpRoot = makeTempDir('fp-hedge-');
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  const origHttpModule = require.cache[HTTP_PATH];
  const realHttp = require(HTTP_PATH);
  let bingCalls = 0;
  let scenario = 'both-fail';

  require.cache[HTTP_PATH] = {
    id: HTTP_PATH,
    filename: HTTP_PATH,
    loaded: true,
    exports: Object.assign({}, realHttp, {
      requestRetry: async (urlStr) => {
        const u = String(urlStr);
        if (u.includes('dict.youdao.com')) {
          await new Promise((r) => setTimeout(r, 520));
          if (scenario === 'both-fail') throw new Error('youdao down');
          return JSON.stringify({
            ec: { word: [{ usphone: 'ˈkwɒntəm', trs: [{ tr: [{ l: { i: ['量子'] } }] }] }] },
          });
        }
        throw new Error('google down');
      },
      requestFull: async (urlStr) => {
        const u = String(urlStr);
        if (u.includes('bing.com/translator')) {
          return {
            status: 200,
            url: 'https://www.bing.com/translator',
            cookies: ['c=1'],
            headers: {},
            body: '"ig":"IG1" data-iid="translator.1" params_AbusePreventionHelper = [123,"TOK1",',
          };
        }
        if (u.includes('ttranslatev3')) {
          bingCalls++;
          if (scenario === 'both-fail') throw new Error('bing down');
          return {
            status: 200,
            url: u,
            headers: {},
            body: JSON.stringify([{ translations: [{ text: 'quantum' }] }]),
          };
        }
        return realHttp.requestFull(urlStr);
      },
    }),
  };

  try {
    process.env.LOCALAPPDATA = tmpRoot;
    process.env.XDG_DATA_HOME = tmpRoot;
    const { createConfig } = require(CONFIG_PATH);
    delete require.cache[ENGINES_PATH];
    const { createEngines } = require(ENGINES_PATH);
    const cfgStore = createConfig();
    cfgStore.updateConfig({ service: 'bing', targetLang: 'zh-CN', pdf: { fallbackToGoogle: false } });
    const engines = createEngines({ configStore: cfgStore });

    // 1) Slow Youdao (>450ms) + failing Bing fallback -> must call Bing only ONCE (no double runFallback)
    scenario = 'both-fail';
    bingCalls = 0;
    await assert.rejects(() => engines.dictLookup('quantum'), /翻译服务暂时不可用|bing down/);
    assert.equal(bingCalls, 1, 'hedged failure must not invoke runFallback a second time');

    // 2) Slow Youdao (>450ms) returns real meaning while fast Bing returns untranslated original word -> Youdao wins
    scenario = 'skip-vs-youdao';
    bingCalls = 0;
    const res = await engines.dictLookup('quantum');
    assert.equal(res.source, 'youdao');
    assert.deepEqual(res.meanings, ['量子']);
  } finally {
    if (origHttpModule) require.cache[HTTP_PATH] = origHttpModule;
    else delete require.cache[HTTP_PATH];
    delete require.cache[ENGINES_PATH];
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdg;
    rmrf(tmpRoot);
  }
});

/* ========================================================================== */
/* 3. PDF 懒渲染完整性                                                          */
/* ========================================================================== */

test('Risk-3: PDF lazy rendering handles sparse page numbers, preserves unhydrated status on gran/clear, and disconnects observer', async () => {
  const sparsePages = [1, 2, 3, 5, 7, 9, 11, 13, 15, 17].map((pNum) => ({
    page: pNum,
    blocks: [{ id: `p${pNum}-b0`, kind: 'paragraph', text: `Sparse page ${pNum} english content.` }],
  }));
  const observers = [];
  const h = createPdfFlowHarness({
    pages: sparsePages,
    translateMap: { 'Sparse page 17 english content.': '稀疏第17页译文。' },
  });
  h.sandbox.IntersectionObserver = class MockIO {
    constructor(cb, opts) {
      this.cb = cb;
      this.opts = opts;
      this.observed = new Set();
      this.disconnected = false;
      observers.push(this);
    }
    observe(el) { this.observed.add(el); }
    unobserve(el) { this.observed.delete(el); }
    disconnect() { this.disconnected = true; this.observed.clear(); }
  };

  await new Promise((r) => setTimeout(r, 20));
  await h.sandbox.__reader.openFile('D:\\papers\\sparse.pdf');
  const flow = h.sandbox.__reader.pdfFlow();
  await flow.toggle(true);

  assert.equal(observers.length, 1);
  assert.equal(observers[0].observed.size, 7, 'pages 4..10 should be observed lazily');

  const pageEls = h.content.querySelectorAll('.pdf-flow-page');
  assert.equal(pageEls[9].querySelector('.pdf-page-status').textContent, '共 1 段（滚动加载）');

  // setGran and clearTranslations must NOT overwrite unhydrated status to 共 0 段
  flow.setGran('sent');
  flow.clearTranslations();
  assert.equal(pageEls[9].querySelector('.pdf-page-status').textContent, '共 1 段（滚动加载）');
  flow.setGran('para');

  // IntersectionObserver hitting sparse page 15 (dataset.page="15") must hydrate page 15
  observers[0].cb([{ isIntersecting: true, target: pageEls[8] }]);
  assert.equal(pageEls[8].querySelectorAll('.pdf-flow-block').length, 1, 'sparse page 15 must hydrate via observer');
  assert.equal(observers[0].observed.has(pageEls[8]), false);

  // goToPage(11) hydrates page 11 and neighbors (9 and 13) with instant scroll
  const scrollOpts = [];
  pageEls[6].scrollIntoView = (opts) => scrollOpts.push(opts);
  flow.goToPage(11);
  assert.equal(pageEls[5].querySelectorAll('.pdf-flow-block').length, 1);
  assert.equal(pageEls[6].querySelectorAll('.pdf-flow-block').length, 1);
  assert.equal(pageEls[7].querySelectorAll('.pdf-flow-block').length, 1);
  assert.equal(scrollOpts[0] && scrollOpts[0].behavior, 'instant');

  // translatePage(17) hydrates unhydrated page 17 and renders translation
  await flow.translatePage(17);
  assert.ok(pageEls[9].textContent.includes('稀疏第17页译文。'));

  // collectSegments(5) hydrates page 5
  const segs = flow.collectSegments(5);
  assert.equal(segs.length, 1);
  assert.equal(pageEls[3].querySelectorAll('.pdf-flow-block').length, 1);

  // Opening another file disconnects the old IntersectionObserver
  await h.sandbox.__reader.openFile('D:\\papers\\other.txt');
  assert.equal(observers[0].disconnected, true, 'leaving PDF must disconnect IntersectionObserver');
});

/* ========================================================================== */
/* 4. 多标签 DOM 保活与热重载冲突                                               */
/* ========================================================================== */

test('Risk-4: DOM keep-alive consumes DocumentFragment, restores TOC & lightboxItems, avoids blank screen after bilingual, and skips closed tabs', async () => {
  const docA = 'D:\\Docs\\KeepA.md';
  const docB = 'D:\\Docs\\KeepB.md';
  let docAVersion = 1;
  let readACount = 0;

  const h = createDomHarness({
    markedParse: richMarkedParse,
    files: {
      [docA]: { text: '# Alpha Heading\n\n![PicA](https://example.test/a.png)\n\nAlpha body sentence.' },
      [docB]: { text: '# Beta Heading\n\n![PicB](https://example.test/b.png)\n\nBeta body sentence.' },
    },
    translateMap: { 'Alpha Heading': '甲标题', 'Alpha body sentence.': '甲正文。' },
    customFetch: async (u, _init, jsonRes) => {
      if (u.pathname === '/api/read' && u.searchParams.get('path') === docA) {
        readACount++;
        const txt = docAVersion === 1
          ? '# Alpha Heading\n\n![PicA](https://example.test/a.png)\n\nAlpha body sentence.'
          : '# Alpha Updated\n\nFresh content from external editor.';
        return jsonRes(200, { path: docA, text: txt, size: txt.length, encoding: 'utf-8' });
      }
      if (u.pathname === '/api/file/stat') {
        const p = u.searchParams.get('path');
        return jsonRes(200, { exists: true, fingerprint: p === docA ? `fp-a-${docAVersion}` : 'fp-b-1' });
      }
      return undefined;
    },
  });

  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);
  await h.sandbox.__reader.openFile(docA);
  assert.equal(readACount, 1);
  const tabA = h.sandbox.__reader.tabs.state().activeTab;

  await h.sandbox.__reader.openFile(docB);
  const tabB = h.sandbox.__reader.tabs.state().activeTab;
  assert.equal(h.sandbox.__reader.tabs.state().domViewCacheSize, 1);

  // 1) Switch back to Tab A -> hits DOM keep-alive (no extra /api/read), restores TOC and lightboxItems
  await h.sandbox.__reader.tabs.activate(tabA.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docA && h.sandbox.__reader.ready);
  assert.equal(readACount, 1, 'cached DOM restore must skip /api/read');
  assert.ok(h.toc.textContent.includes('Alpha Heading'), 'TOC must be rebuilt for restored tab A');
  assert.equal(h.toc.textContent.includes('Beta Heading'), false);
  assert.equal(h.sandbox.__reader.state.lightboxItems[0].src, 'https://example.test/a.png', 'lightboxItems must match tab A');

  // 2) Turn ON bilingual on Tab A -> switch to Tab B -> switch back to Tab A: must NOT render blank screen!
  h.sandbox.__reader.bilingual.setMode('dual');
  await waitForCondition(() => h.content.textContent.includes('甲正文。'));
  await h.sandbox.__reader.tabs.activate(tabB.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docB && h.sandbox.__reader.ready);
  await h.sandbox.__reader.tabs.activate(tabA.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docA && h.sandbox.__reader.ready);
  assert.ok(h.content.textContent.includes('Alpha body sentence.'), 'returning to bilingual tab must not render empty fragment');

  // 3) Closing active Tab B must NOT re-cache Tab B into domViewCache
  await h.sandbox.__reader.tabs.activate(tabB.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docB && h.sandbox.__reader.ready);
  h.sandbox.__reader.tabs.close(tabB.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docA && h.sandbox.__reader.ready);
  assert.equal(h.sandbox.__reader.tabs.state().domViewCacheSize, 0, 'closing active tab must not re-save it into domViewCache');

  // 4) External modification while Tab A is inactive busts DOM & text cache on tab switch
  await h.sandbox.__reader.openFile(docB);
  const tabA2 = h.sandbox.__reader.tabs.state().tabs.find((t) => t.path === docA);
  docAVersion = 2;
  await h.sandbox.__reader.tabs.activate(tabA2.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docA && h.sandbox.__reader.ready);
  assert.ok(h.content.textContent.includes('Fresh content from external editor.'), 'external edit must bust DOM & text cache');
});
