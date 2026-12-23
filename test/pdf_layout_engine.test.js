'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const layout = require('../src/shared/pdf_layout');

const ROOT_DIR = path.join(__dirname, '..');
const VP = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };

// 便捷辅助：在 PDF 坐标系（左下原点）构造 text item，yPdf = 800 - yTop
const mkRun = (str, x, yTop, size = 10, opts = {}) => ({
  str,
  width: opts.width ?? Math.max(4, str.length * size * 0.52),
  height: size,
  transform: opts.transform || [size, 0, 0, size, x, 800 - yTop],
  fontName: opts.fontName || 'f_body',
  bold: Boolean(opts.bold),
  italic: Boolean(opts.italic),
});

test('extractPageGraphics extracts images, vector figures, booktabs tables, lines, colors, and ignores clip endPath', () => {
  const OPS = {
    save: 10, restore: 11, transform: 12, stroke: 20, fill: 22, endPath: 28,
    beginText: 31, endText: 32, setTextMatrix: 42, showText: 44,
    setFillRGBColor: 59, paintFormXObjectBegin: 74, paintFormXObjectEnd: 75,
    paintImageXObject: 85, constructPath: 91,
  };
  const fnArray = [];
  const argsArray = [];
  const push = (fn, args = []) => { fnArray.push(fn); argsArray.push(args); };

  // 1) 位图图像：位于页面 top y=100..260, x=80..320 (PDF y=540..700)
  push(OPS.save);
  push(OPS.transform, [240, 0, 0, 160, 80, 540]);
  push(OPS.paintImageXObject, ['img_1']);
  push(OPS.restore);

  // 2) 裁剪路径 endPath 必须被忽略
  push(OPS.constructPath, [OPS.endPath, [], [0, 0, 600, 800]]);

  // 3) 经典三线表（booktabs）：3 条长水平横线在 top y=320, 345, 430 (PDF y=480, 455, 370)
  for (const yPdf of [480, 455, 370]) {
    push(OPS.constructPath, [OPS.stroke, [], [60, yPdf, 520, yPdf + 1]]);
  }
  // 表格内两条短竖线
  push(OPS.constructPath, [OPS.stroke, [], [220, 370, 221, 480]]);
  push(OPS.constructPath, [OPS.stroke, [], [380, 370, 381, 480]]);

  // 4) 矢量图表簇（20 条小矢量路径聚在 top y=500..620, x=340..540 -> PDF y=180..300）
  push(OPS.paintFormXObjectBegin, [[1, 0, 0, 1, 340, 180]]);
  for (let i = 0; i < 20; i++) {
    const x = (i % 10) * 18, y = Math.floor(i / 10) * 45;
    push(OPS.constructPath, [OPS.stroke, [], [x, y, x + 15, y + 32]]);
  }
  push(OPS.paintFormXObjectEnd);

  // 5) 彩色文本位置记录（蓝色标题）
  push(OPS.setFillRGBColor, ['#1a56db']);
  push(OPS.beginText);
  push(OPS.setTextMatrix, [16, 0, 0, 16, 60, 740]);
  push(OPS.showText, [[]]);
  push(OPS.endText);

  const g = layout.extractPageGraphics({ fnArray, argsArray }, VP, OPS);
  assert.equal(g.images.length, 1);
  assert.ok(Math.abs(g.images[0].x0 - 80) < 1 && Math.abs(g.images[0].y0 - 100) < 1 && Math.abs(g.images[0].y1 - 260) < 1);
  assert.equal(g.figureRegions.length, 2, 'must contain 1 raster image + 1 clustered vector figure');
  assert.equal(g.figureRegions[1].kind, 'vector');
  assert.equal(g.tableRegions.length, 1, 'must detect booktabs table region');
  assert.ok(g.tableRegions[0].y0 >= 318 && g.tableRegions[0].y1 <= 432);
  assert.deepEqual(g.tableRegions[0].colXs, [221, 381]);
  assert.equal(g.textColors.length, 1);
  assert.equal(g.textColors[0].color, '#1a56db');
});

test('extractPageBlocks protects display formulas, fractions, eq numbers, inline formulas, and coalesces kerning italic prose', () => {
  const fonts = {
    f_body: { name: 'NimbusRomNo9L-Regu', bold: false, italic: false },
    f_ital: { name: 'NimbusRomNo9L-ReguItal', bold: false, italic: true },
    f_cmmi: { name: 'ABCDEF+CMMI10', bold: false, italic: true },
    f_cmsy: { name: 'GHIJKL+CMSY10', bold: false, italic: false },
  };
  const graphics = {
    images: [], vLines: [], rects: [], figureRegions: [], tableRegions: [], textColors: [], maxImageCoverage: 0,
    // 分数横线在 y=250, x=240..310
    hLines: [{ x0: 240, y0: 249.5, x1: 310, y1: 250.5, cy: 250, len: 70 }],
  };

  const items = [
    // 段落 1：含行内公式 x_i 和 α ≥ 0.01，以及文献上标引用 systems^12（不应误杀为复杂公式）
    mkRun('We evaluate', 60, 100, 10, { width: 52 }),
    mkRun('x', 118, 100, 10, { width: 6, fontName: 'f_cmmi' }),
    mkRun('i', 124.5, 103.5, 6.5, { width: 3.5, fontName: 'f_cmmi' }), // 下标
    mkRun('with', 134, 100, 10, { width: 20 }),
    mkRun('α ≥', 160, 100, 10, { width: 18, fontName: 'f_cmsy' }),
    mkRun('0.01', 180, 100, 10, { width: 20 }),
    mkRun('in modern systems', 206, 100, 10, { width: 85 }),
    mkRun('12', 292, 96, 6.5, { width: 8 }), // 文献上标
    mkRun('.', 300, 100, 10, { width: 3 }),

    // 段落 2：逐字符 kerning 拆分的斜体普通英文短语，不能误判为公式！
    ...['I', 'n', ' ', 'c', 'o', 'n', 't', 'r', 'a', 's', 't'].map((ch, idx) =>
      mkRun(ch, 60 + idx * 4.8, 150, 10, { width: 4.5, fontName: 'f_ital' })
    ),
    mkRun('regular prose continues cleanly here.', 122, 150, 10, { width: 180 }),

    // 独立分数公式 + 右侧公式编号 (1)
    mkRun('a + b', 252, 242, 10, { width: 30, fontName: 'f_cmmi' }),
    mkRun('c + d', 252, 260, 10, { width: 30, fontName: 'f_cmmi' }),
    mkRun('(1)', 510, 252, 10, { width: 16 }),
  ];

  const page = layout.extractPageBlocks(items, VP, 1, { fonts, graphics });
  const p1 = page.blocks.find((b) => b.text.includes('We evaluate'));
  assert.ok(p1, 'inline formula paragraph must exist');
  assert.equal(p1.kind, 'paragraph');
  assert.equal(p1.translatable, true);
  assert.ok(p1.formulas.length >= 2, 'must extract both x_i and α ≥ 0.01 inline formulas');
  assert.ok(p1.transText.includes('{m0}') && p1.transText.includes('{m1}'), 'transText must protect inline formulas with placeholders: ' + p1.transText);
  assert.ok(p1.formulas.some((f) => f.raw.includes('0.01')), 'binary operator must absorb numeric RHS 0.01');
  assert.ok(p1.transText.includes('systems12') || p1.transText.includes('systems 12'), 'citation superscript must stay readable without breaking prose: ' + p1.transText);

  const restored = layout.restoreFormulaPlaceholders('我们在现代系统中以 {m1} 评估 {m0}。', p1.formulas, (f) => f.html);
  assert.ok(restored.includes('<sub>') && restored.includes('0.01'), 'restoreFormulaPlaceholders must rebuild HTML formulas');

  const p2 = page.blocks.find((b) => b.text.includes('contrast'));
  assert.ok(p2, 'kerning-split italic prose must be coalesced into intact word "contrast"');
  assert.equal(p2.kind, 'paragraph');
  assert.equal(p2.formulas.length, 0, 'italic English word must NOT trigger false formula detection');

  const eq = page.blocks.find((b) => b.kind === 'formula');
  assert.ok(eq, 'fraction display equation must be classified as formula');
  assert.equal(eq.translatable, false);
  assert.equal(eq.eqNum, '(1)', 'right-aligned equation number (1) must be absorbed into formula host');
  assert.equal(page.blocks.filter((b) => b.text === '(1)').length, 0, 'equation number must not remain standalone');
});

test('extractPageBlocks isolates figure-text, captions, table cells, code blocks, and rotated arXiv margin stamps', () => {
  const fonts = {
    f_body: { name: 'Times-Roman' },
    f_mono: { name: 'CMTT10', fallbackName: 'monospace' },
  };
  const graphics = {
    images: [{ x0: 60, y0: 80, x1: 280, y1: 220, kind: 'image' }],
    figureRegions: [{ x0: 60, y0: 80, x1: 280, y1: 220, kind: 'image' }],
    tableRegions: [{ x0: 60, y0: 300, x1: 520, y1: 410, hLines: [300, 325, 410], colXs: [240, 380] }],
    hLines: [
      { x0: 60, y0: 300, x1: 520, y1: 301, cy: 300.5, len: 460 },
      { x0: 60, y0: 325, x1: 520, y1: 326, cy: 325.5, len: 460 },
      { x0: 60, y0: 410, x1: 520, y1: 411, cy: 410.5, len: 460 },
    ],
    vLines: [
      { x0: 240, y0: 300, x1: 241, y1: 410, cx: 240.5, len: 110 },
      { x0: 380, y0: 300, x1: 381, y1: 410, cx: 380.5, len: 110 },
    ],
    rects: [], textColors: [], maxImageCoverage: 0.08,
  };

  const items = [
    // arXiv 左侧 90 度旋转水印
    { str: 'arXiv:2501.12345v1 [cs.CL]', width: 180, height: 10, transform: [0, 10, -10, 0, 22, 500], fontName: 'f_body' },
    // 图内坐标轴标注
    mkRun('Accuracy (%)', 110, 150, 9, { width: 65 }),
    // 图注
    mkRun('Figure 1: Overview of native PDF layout preservation.', 60, 236, 9.5, { width: 230 }),
    // 表格行：文字单元格 + 纯数值单元格
    mkRun('Baseline Model', 70, 315, 10, { width: 90 }),
    mkRun('91.4 ± 0.2', 260, 315, 10, { width: 65 }),
    mkRun('12.5M', 400, 315, 10, { width: 40 }),
    // 等宽代码块
    mkRun('def attention(q, k, v):', 60, 460, 9.5, { width: 150, fontName: 'f_mono' }),
    mkRun('return softmax(q @ k.T) @ v', 74, 474, 9.5, { width: 175, fontName: 'f_mono' }),
  ];

  const page = layout.extractPageBlocks(items, VP, 1, { fonts, graphics });
  assert.ok(page.meta.artifacts.some((a) => a.text.includes('arXiv:2501') && a.reason === 'rotated-margin'));
  assert.equal(page.blocks.find((b) => b.text === 'Accuracy (%)')?.kind, 'figure-text');
  assert.equal(page.blocks.find((b) => b.text === 'Accuracy (%)')?.translatable, false);
  const cap = page.blocks.find((b) => b.text.startsWith('Figure 1:'));
  assert.equal(cap?.kind, 'caption');
  assert.equal(cap?.translatable, true);
  const tblName = page.blocks.find((b) => b.text === 'Baseline Model');
  const tblNum = page.blocks.find((b) => b.text.includes('91.4'));
  assert.equal(tblName?.kind, 'table-cell');
  assert.equal(tblName?.translatable, true);
  assert.equal(tblNum?.kind, 'table-cell');
  assert.equal(tblNum?.translatable, false, 'pure metric cell must not be sent for translation');
  const code = page.blocks.find((b) => b.text.includes('def attention'));
  assert.equal(code?.kind, 'code');
  assert.equal(code?.translatable, false);
});

test('analyzeDocumentLayout removes running headers/footers and merges cross-page paragraphs with placeholder-safe distribution', () => {
  const makePage = (pNum, bodyBlocks) => {
    const items = [
      mkRun('Journal of Layout Systems, Vol. 12', 180, 38, 9, { width: 180 }), // 跨页重复页眉
      ...bodyBlocks,
      mkRun(`Copyright 2026 Page ${pNum}`, 210, 770, 9, { width: 140 }), // 跨页重复页脚
    ];
    return layout.extractPageBlocks(items, VP, pNum);
  };

  const p1 = makePage(1, [
    mkRun('First paragraph starts on page one and continues across the boundary with compu-', 60, 680, 10, { width: 420 }),
  ]);
  const p2 = makePage(2, [
    mkRun('tational precision and preserves', 60, 120, 10, { width: 180 }),
    mkRun('α = 0.5', 246, 120, 10, { width: 38 }),
    mkRun('without breaking sentences.', 290, 120, 10, { width: 130 }),
  ]);
  const p3 = makePage(3, [mkRun('Standalone paragraph on page three ends cleanly.', 60, 120, 10, { width: 260 })]);
  const p4 = makePage(4, [mkRun('Final summary paragraph on page four.', 60, 120, 10, { width: 220 })]);

  const pages = [p1, p2, p3, p4];
  layout.analyzeDocumentLayout(pages);

  for (const pg of pages) {
    assert.equal(pg.blocks.some((b) => b.text.includes('Journal of Layout Systems')), false, `page ${pg.page} running header must be stripped`);
    assert.equal(pg.blocks.some((b) => b.text.includes('Copyright 2026')), false, `page ${pg.page} running footer must be stripped`);
  }

  assert.equal(p1.blocks[0].continuesToNext, true);
  assert.equal(p2.blocks[0].continuedFromPrev, true);
  assert.equal(p1.blocks[0].mergeGroupId, p2.blocks[0].mergeGroupId);

  const units = layout.buildTranslationUnits(pages);
  const mergedUnit = units.find((u) => u.blocks.length === 2);
  assert.ok(mergedUnit, 'cross-page blocks must form one merged translation unit');
  assert.ok(mergedUnit.text.includes('computational precision'), 'hyphen across pages must join cleanly');
  assert.ok(mergedUnit.text.includes('{m0}'), 'merged unit must preserve formula placeholder');

  const split = layout.distributeMergedTranslation(
    '第一段始于第一页并跨越页界保持计算精度。它同时完整保留了 {m0} 且不会打断语义。',
    mergedUnit.blocks
  );
  assert.equal(split.length, 2);
  assert.ok(split[0].length > 0 && split[1].length > 0);
  assert.ok(split[0].includes('{m0}') || split[1].includes('{m0}'), 'placeholder {m0} must remain intact after distribution');
  assert.equal(split.join('').includes('{m0}'), true);
});

test('extractPageBlocks flags scanned image pages and garbled ToUnicode text accurately', () => {
  const scanned = layout.extractPageBlocks([], VP, 1, {
    graphics: { images: [], hLines: [], vLines: [], rects: [], figureRegions: [], tableRegions: [], textColors: [], maxImageCoverage: 0.94 },
  });
  assert.equal(scanned.meta.isScanned, true);

  const garbled = layout.extractPageBlocks([
    mkRun('\uFFFD\uFFFD\uE001\uE002\uE003\uFFFDab', 60, 120, 10, { width: 80 }),
  ], VP, 1);
  assert.ok(garbled.meta.garbledRatio >= 0.7);
});

test('openPdfSession performs lazy single-page parsing, deduplicates concurrent calls, resolves outlines, and reuses cache on extractAllPages', async () => {
  const driver = `
    'use strict';
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');

    const rootDir = ${JSON.stringify(ROOT_DIR)};
    const layoutCode = fs.readFileSync(path.join(rootDir, 'src', 'shared', 'pdf_layout.js'), 'utf8');
    const extractCode = fs.readFileSync(path.join(rootDir, 'src', 'renderer', 'renderers', 'pdf-extract.js'), 'utf8');

    const getPageCounts = new Map();
    const mockPdfjs = {
      GlobalWorkerOptions: { workerSrc: '' },
      OPS: { save: 10, restore: 11, transform: 12, stroke: 20, endPath: 28, paintImageXObject: 85, constructPath: 91 },
      getDocument: (opts) => {
        assert.equal(opts.fontExtraProperties, true, 'must enable fontExtraProperties');
        assert.ok(opts.standardFontDataUrl.includes('/vendor/pdfjs-standard-fonts/'));
        assert.ok(opts.wasmUrl.includes('/vendor/pdfjs-wasm/'));
        return {
          promise: Promise.resolve({
            numPages: 6,
            getOutline: async () => [
              { title: '1 Introduction', dest: [{ num: 1 }], items: [{ title: '1.1 Scope', dest: 'sec_1_1', items: [] }] },
              { title: '2 Methods', dest: [{ num: 4 }], items: [] },
            ],
            getDestination: async (name) => (name === 'sec_1_1' ? [{ num: 2 }] : null),
            getPageIndex: async (ref) => ref.num - 1,
            getPage: async (p) => {
              getPageCounts.set(p, (getPageCounts.get(p) || 0) + 1);
              return {
                getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
                getTextContent: async () => ({
                  styles: { g_f1: { fontFamily: 'sans-serif', ascent: 0.8, descent: -0.2 } },
                  items: [{ str: 'Page ' + p + ' academic content.', width: 180, height: 10, transform: [10, 0, 0, 10, 60, 700], fontName: 'g_f1' }],
                }),
                getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
                commonObjs: { has: (k) => k === 'g_f1', get: () => ({ name: 'Helvetica', loadedName: 'Helvetica', bold: false, italic: false }) },
                cleanup() {},
              };
            },
            async cleanup() {},
          }),
          async destroy() {},
        };
      },
    };

    const sandbox = {
      console, URL, Uint8Array, ArrayBuffer, Map, Set, Promise, Math, Number, String, Object, Array,
      location: { origin: 'http://127.0.0.1:7788' },
      pdfjsLib: mockPdfjs,
      window: null,
    };
    sandbox.window = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(layoutCode, ctx, { filename: 'src/shared/pdf_layout.js' });

    const mod = new vm.SourceTextModule(extractCode, { context: ctx, identifier: 'pdf-extract.js' });
    (async () => {
      await mod.link(async (spec) => {
        if (spec === '../core/state.js') {
          const m = new vm.SyntheticModule(['actions', 'pdfPagesCache', 'pdfTextCache', 'PDF_TEXT_TTL'], function () {
            this.setExport('actions', { guessDocLang: () => 'en' });
            this.setExport('pdfPagesCache', new Map());
            this.setExport('pdfTextCache', new Map());
            this.setExport('PDF_TEXT_TTL', 60000);
          }, { context: ctx });
          await m.link(() => {}); await m.evaluate(); return m;
        }
        if (spec === '../core/api.js') {
          const m = new vm.SyntheticModule(['api', 'rawUrl'], function () {
            this.setExport('api', async () => null);
            this.setExport('rawUrl', (p) => '/api/raw?path=' + encodeURIComponent(p));
          }, { context: ctx });
          await m.link(() => {}); await m.evaluate(); return m;
        }
        if (spec === '../core/libs.js') {
          const m = new vm.SyntheticModule(['lib', 'grabLib'], function () {
            this.setExport('lib', { pdfjs: null });
            this.setExport('grabLib', () => mockPdfjs);
          }, { context: ctx });
          await m.link(() => {}); await m.evaluate(); return m;
        }
        throw new Error('Unexpected import: ' + spec);
      });
      await mod.evaluate();

      const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
      const session = await mod.namespace.openPdfSession(bytes, { path: 'paper.pdf' });
      assert.equal(session.numPages, 6);
      assert.equal(getPageCounts.size, 0, 'opening session must be lazy and parse 0 pages upfront');

      // 并发请求同一页必须去重
      const [a, b] = await Promise.all([session.getPageLayout(1), session.getPageLayout(1)]);
      assert.equal(a, b);
      assert.equal(getPageCounts.get(1), 1, 'concurrent getPageLayout(1) must call getPage(1) once');
      assert.equal(getPageCounts.size, 1, 'lazy parse must NOT touch pages 2..6');

      // 解析书签目录
      const outline = await session.getOutline();
      assert.equal(outline.length, 2);
      assert.equal(outline[0].page, 1);
      assert.equal(outline[0].items[0].page, 2);
      assert.equal(outline[1].page, 4);

      // extractAllPages 复用第 1 页缓存，只补齐 2..6 页
      const all = await session.extractAllPages({ concurrency: 3 });
      assert.equal(all.pageCount, 6);
      assert.equal(getPageCounts.get(1), 1, 'extractAllPages must reuse cached page 1 without reparsing');
      for (let p = 2; p <= 6; p++) assert.equal(getPageCounts.get(p), 1);

      await session.dispose();
      assert.equal(session.disposed, true);
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  const res = cp.spawnSync(process.execPath, ['--experimental-vm-modules', '-e', driver], { encoding: 'utf8', windowsHide: true });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});

test('performance benchmark: dense academic two-column pages stay well below 15ms/page (O(N log N))', () => {
  const fonts = { f_body: { name: 'Times-Roman' }, f_cmmi: { name: 'CMMI10', italic: true } };
  const fnArray = [], argsArray = [];
  for (let i = 0; i < 300; i++) {
    fnArray.push(91);
    argsArray.push([20, [], [350 + (i % 15) * 12, 500 + Math.floor(i / 15) * 8, 360 + (i % 15) * 12, 507 + Math.floor(i / 15) * 8]]);
  }
  const items = [];
  for (let col = 0; col < 2; col++) {
    const baseX = col === 0 ? 50 : 320;
    for (let ln = 0; ln < 50; ln++) {
      const y = 70 + ln * 13.5;
      for (let w = 0; w < 10; w++) {
        const isMath = w === 5 && ln % 4 === 0;
        items.push(mkRun(isMath ? 'α' : 'word' + w, baseX + w * 23, y, 9.5, { width: 20, fontName: isMath ? 'f_cmmi' : 'f_body' }));
      }
    }
  }
  // Warm up V8 JIT so parallel test suite cold compilation does not skew steady-state measurement
  for (let w = 0; w < 3; w++) {
    const gw = layout.extractPageGraphics({ fnArray, argsArray }, VP);
    layout.extractPageBlocks(items, VP, w + 1, { fonts, graphics: gw });
  }
  const pages = [];
  const sampleMs = [];
  for (let p = 1; p <= 30; p++) {
    const t0 = performance.now();
    const g = layout.extractPageGraphics({ fnArray, argsArray }, VP);
    pages.push(layout.extractPageBlocks(items, VP, p, { fonts, graphics: g }));
    sampleMs.push(performance.now() - t0);
  }
  layout.analyzeDocumentLayout(pages);
  sampleMs.sort((a, b) => a - b);
  const medianMs = sampleMs[Math.floor(sampleMs.length / 2)];
  assert.ok(medianMs < 15, `expected <15ms median/page on dense 1000-run academic page, got ${medianMs.toFixed(2)}ms/page`);
});
