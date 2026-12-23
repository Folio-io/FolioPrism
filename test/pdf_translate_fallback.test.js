'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const translator = require('../src/translator');
const {
  ROOT_DIR,
  withIsolatedPdfTranslator,
  findSystemPython,
  pollPdfTranslateDone,
} = require('./helpers/pdf_harness');

test('PDF2ZH_WRAPPER_SCRIPT splits >1000-char paragraphs without truncation or splitting {v*} placeholders', (t) => {
  const py = translator.findPdf2zhPython();
  if (!py) {
    t.skip('pdf2zh not installed');
    return;
  }

  const longPara =
    'The biggest successes in natural-language-related machine learning have been statistical speech recognition and statistical machine translation. ' +
    'The reason for these successes is not that these tasks are easier than other tasks; they are in fact much harder than tasks such as document classification. ' +
    'The reason is that translation is a natural task routinely done every day for a real human need (think of the European Union or news agencies). ' +
    'In other words, a large training set of the input-output behavior {v10} is available to us. ' +
    'In contrast, traditional natural language processing problems such as document classification, part-of-speech tagging, named-entity recognition, or parsing are not routine tasks, ' +
    'so they have no large corpus available in the wild. Instead, a corpus for these tasks requires skilled human annotation. ' +
    'Such annotation is not only slow and expensive to acquire but also difficult for experts to agree on, being bedeviled by many of the difficulties we discuss later in relation to the Semantic Web. ' +
    'The first lesson of Web-scale learning is to use available large-scale data rather than hoping for annotated data that is not available. ' +
    'For instance, we find that useful semantic relationships can be automatically learned from the statistics of search queries and Web tables {v12} in both cases without needing any manually annotated data.';

  const script =
    'import json, sys\n' +
    'ns = {}\n' +
    'exec(compile(sys.stdin.read(), "wrapper", "exec"), ns)\n' +
    'chunks = ns["_fp_split_chunks"](sys.argv[1], 900)\n' +
    'print("__CHUNKS__:" + json.dumps(chunks))\n';

  const res = cp.spawnSync(py, ['-c', script, longPara], {
    input: translator.PDF2ZH_WRAPPER_SCRIPT,
    encoding: 'utf8',
    windowsHide: true,
    // Windows 上 Python 默认按 GBK 解码 stdin，含非 ASCII 的脚本会直接抛
    // UnicodeEncodeError；强制 UTF-8 才能与生产环境（-u 子进程）一致。
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
  });
  assert.equal(res.status, 0, res.stderr);
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('__CHUNKS__:'));
  assert.ok(line, 'missing __CHUNKS__ output: ' + res.stdout);
  const chunks = JSON.parse(line.slice('__CHUNKS__:'.length));
  assert.ok(chunks.length >= 2, '1200+ char paragraph must split into >=2 chunks');
  for (const ch of chunks) {
    assert.ok(ch.length <= 900, 'each chunk must stay <= 900 chars, got ' + ch.length);
  }
  assert.equal(chunks.join(''), longPara, 'joining chunks must preserve 100% of original text');
  assert.ok(chunks.some((c) => c.includes('{v10}')), '{v10} placeholder must stay intact');
  assert.ok(chunks.some((c) => c.includes('{v12}')), '{v12} placeholder must stay intact');
});

/* ------------------------------------------------------------------ */
/* PDF 流式阅读：后端结构化抽取 + 前端逐页/逐段翻译与朗读联动              */
/* ------------------------------------------------------------------ */

test('translator.extractPdfPages extracts structured reading-order pages from sample PDF', async (t) => {
  const py = translator.findPdf2zhPython();
  if (!py) {
    t.skip('pdf2zh not installed');
    return;
  }
  const samplePdf = path.join(ROOT_DIR, 'test', 'fixtures', 'sample_two_column.pdf');
  assert.ok(fs.existsSync(samplePdf), 'sample PDF fixture must exist');

  const pages = await translator.extractPdfPages(samplePdf);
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
  assert.ok(
    pages[1].blocks.some((b) => b.text.includes('Conclusion and Future Work')),
    'page 2 must contain conclusion heading'
  );
});

test('R2.2c & R1-C1: extractPdfText, extractPdfPages, and engineInfo resolve custom pdf2zhPath sibling python', async () => {
  await withIsolatedPdfTranslator({}, async ({ translator: iso }) => {
    assert.ok(
      iso.status().engine.hint.includes('安装 / 修复 PDF 引擎'),
      'stale engineInfo hint must reference 安装 / 修复 PDF 引擎'
    );
  });

  let expectedExe = '';
  let expectedPy = '';
  await withIsolatedPdfTranslator(
    {
      preConfig: (tmpRoot) => {
        const customDir = path.join(tmpRoot, 'custom-pdf2zh');
        fs.mkdirSync(customDir, { recursive: true });
        const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
        const pyName = process.platform === 'win32' ? 'python.exe' : 'python';
        expectedExe = path.join(customDir, exeName);
        expectedPy = path.join(customDir, pyName);
        fs.writeFileSync(expectedExe, 'stub-exe', 'utf8');
        fs.writeFileSync(expectedPy, 'stub-py', 'utf8');
        return { pdf: { pdf2zhPath: expectedExe } };
      },
      onExecFile: (_file, args, _opts, cb) => {
        const script = String((args && args[1]) || '');
        if (script.includes('_extract_pages')) {
          cb(null, JSON.stringify([{ page: 1, blocks: [{ id: 'p1-b0', kind: 'paragraph', text: 'Custom py page' }] }]), '');
        } else {
          cb(null, JSON.stringify(['Custom py text']), '');
        }
      },
    },
    async ({ translator: iso, execFileCalls }) => {
      assert.equal(iso.findPdf2zhPython(), expectedPy);
      assert.equal(iso.status().engine.toolPython, expectedPy);

      const texts = await iso.extractPdfText('dummy.pdf');
      assert.deepEqual(texts, ['Custom py text']);
      const pages = await iso.extractPdfPages('dummy.pdf');
      assert.equal(pages.length, 1);
      assert.equal(pages[0].blocks[0].text, 'Custom py page');
      assert.equal(execFileCalls.length, 2);
      assert.equal(execFileCalls[0].file, expectedPy);
      assert.equal(execFileCalls[1].file, expectedPy);
    }
  );
});

test('R2.2a: PDF2ZH_WRAPPER_SCRIPT isolates missing/incompatible pdf2zh and tags Bing auth failures', (t) => {
  const py = findSystemPython();
  if (!py) {
    t.skip('python3/python not installed on host');
    return;
  }
  const runPy = (driverCode) =>
    cp.spawnSync(py, ['-c', driverCode], {
      input: translator.PDF2ZH_WRAPPER_SCRIPT,
      encoding: 'utf8',
      windowsHide: true,
      env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
    });

  // 1) Missing pdf2zh import in __main__ -> emits [FolioPrism][wrapper-failed] and exits non-zero
  const resImportFail = runPy(
    [
      'import sys',
      'sys.modules["pdf2zh"] = None',
      'sys.modules["pdf2zh.translator"] = None',
      'sys.modules["pdf2zh.pdf2zh"] = None',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.notEqual(resImportFail.status, 0);
  assert.ok(
    resImportFail.stderr.includes('[FolioPrism][wrapper-failed]'),
    'missing pdf2zh must emit [FolioPrism][wrapper-failed], got: ' + resImportFail.stderr
  );

  // 2) Incompatible BingTranslator API -> skips patch cleanly and runs unpatched _pdf2zh_main
  const resIncompat = runPy(
    [
      'import sys, types',
      'pkg = types.ModuleType("pdf2zh")',
      'pt = types.ModuleType("pdf2zh.translator")',
      'pt.BingTranslator = object()',
      'pm = types.ModuleType("pdf2zh.pdf2zh")',
      'def _fake_main():',
      '    print("NATIVE_MAIN_RAN")',
      '    return 0',
      'pm.main = _fake_main',
      'sys.modules["pdf2zh"] = pkg',
      'sys.modules["pdf2zh.translator"] = pt',
      'sys.modules["pdf2zh.pdf2zh"] = pm',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.equal(resIncompat.status, 0, resIncompat.stderr);
  assert.ok(resIncompat.stderr.includes('[FolioPrism][wrapper-patch-skipped]'));
  assert.ok(resIncompat.stdout.includes('NATIVE_MAIN_RAN'));

  // 3) Bing auth parse failure emits [FolioPrism][bing-auth-failed]
  const resBingAuth = runPy(
    [
      'import sys, types',
      'pkg = types.ModuleType("pdf2zh")',
      'pt = types.ModuleType("pdf2zh.translator")',
      'class FakeBing:',
      '    def __init__(self, lang_in, lang_out, model, ignore_cache=False, **kw):',
      '        self.endpoint = "https://www.bing.com/translator"',
      '        self.headers = {"User-Agent": "test"}',
      '        self.lang_in = lang_in',
      '        self.lang_out = lang_out',
      '    def add_cache_impact_parameters(self, k, v): pass',
      '    def do_translate(self, text): return "orig"',
      'pt.BingTranslator = FakeBing',
      'pm = types.ModuleType("pdf2zh.pdf2zh")',
      'def _fake_main():',
      '    tr = pt.BingTranslator("en", "zh", "bing")',
      '    tr.do_translate("Hello world")',
      '    return 0',
      'pm.main = _fake_main',
      'sys.modules["pdf2zh"] = pkg',
      'sys.modules["pdf2zh.translator"] = pt',
      'sys.modules["pdf2zh.pdf2zh"] = pm',
      'req = types.ModuleType("requests")',
      'class FakeResp:',
      '    url = "https://www.bing.com/translator"',
      '    text = "<html>blocked</html>"',
      '    def raise_for_status(self): pass',
      'class FakeSess:',
      '    cookies = type("C", (), {"get_dict": lambda self: {}})()',
      '    def get(self, *a, **k): return FakeResp()',
      'req.Session = FakeSess',
      'sys.modules["requests"] = req',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.notEqual(resBingAuth.status, 0);
  assert.ok(
    resBingAuth.stderr.includes('[FolioPrism][bing-auth-failed]'),
    'Bing auth parse error must emit [FolioPrism][bing-auth-failed], got: ' + resBingAuth.stderr
  );
  assert.ok(
    !resBingAuth.stderr.includes('[FolioPrism][wrapper-failed]'),
    'Bing auth parse error must NOT emit [FolioPrism][wrapper-failed], got: ' + resBingAuth.stderr
  );

  // 4) Happy path: full mocked Bing auth + chunked translation succeeds cleanly
  const resHappy = runPy(
    [
      'import sys, types',
      'pkg = types.ModuleType("pdf2zh")',
      'pt = types.ModuleType("pdf2zh.translator")',
      'class FakeBing:',
      '    def __init__(self, lang_in, lang_out, model, ignore_cache=False, **kw):',
      '        self.endpoint = "https://www.bing.com/translator"',
      '        self.headers = {"User-Agent": "test"}',
      '        self.lang_in = lang_in',
      '        self.lang_out = lang_out',
      '    def add_cache_impact_parameters(self, k, v): pass',
      '    def do_translate(self, text): return "orig"',
      'pt.BingTranslator = FakeBing',
      'pm = types.ModuleType("pdf2zh.pdf2zh")',
      'def _fake_main():',
      '    tr = pt.BingTranslator("en", "zh", "bing")',
      '    print("TR=" + tr.do_translate("Hello world."))',
      '    return 0',
      'pm.main = _fake_main',
      'sys.modules["pdf2zh"] = pkg',
      'sys.modules["pdf2zh.translator"] = pt',
      'sys.modules["pdf2zh.pdf2zh"] = pm',
      'req = types.ModuleType("requests")',
      'class FakeGetResp:',
      '    url = "https://www.bing.com/translator"',
      '    text = \'"ig":"IG1" data-iid="translator.1" params_AbusePreventionHelper = [123,"TOK",1];\'',
      '    def raise_for_status(self): pass',
      'class FakePostResp:',
      '    def raise_for_status(self): pass',
      '    def json(self): return [{"translations": [{"text": "你好世界。"}]}]',
      'class FakeSess:',
      '    cookies = type("C", (), {"get_dict": lambda self: {"MUID": "1"}, "update": lambda self, d: None})()',
      '    def get(self, *a, **k): return FakeGetResp()',
      '    def post(self, *a, **k): return FakePostResp()',
      'req.Session = FakeSess',
      'sys.modules["requests"] = req',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.equal(resHappy.status, 0, resHappy.stderr);
  assert.ok(resHappy.stdout.includes('TR=你好世界。'));

  // 5) Missing requests library -> skips patch cleanly and runs unpatched _pdf2zh_main without bing-auth-failed
  const resMissingReq = runPy(
    [
      'import sys, types',
      'pkg = types.ModuleType("pdf2zh")',
      'pt = types.ModuleType("pdf2zh.translator")',
      'class FakeBing:',
      '    def __init__(self, lang_in, lang_out, model, ignore_cache=False, **kw): pass',
      '    def do_translate(self, text): return "orig"',
      'pt.BingTranslator = FakeBing',
      'pm = types.ModuleType("pdf2zh.pdf2zh")',
      'def _fake_main():',
      '    print("NATIVE_MAIN_RAN")',
      '    return 0',
      'pm.main = _fake_main',
      'sys.modules["pdf2zh"] = pkg',
      'sys.modules["pdf2zh.translator"] = pt',
      'sys.modules["pdf2zh.pdf2zh"] = pm',
      'sys.modules["requests"] = None',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.equal(resMissingReq.status, 0, resMissingReq.stderr);
  assert.ok(resMissingReq.stderr.includes('[FolioPrism][wrapper-patch-skipped]'));
  assert.ok(!resMissingReq.stderr.includes('[FolioPrism][bing-auth-failed]'));
  assert.ok(resMissingReq.stdout.includes('NATIVE_MAIN_RAN'));
});

test('R2.2a: real wrapper Bing-auth stderr (and dual-tag defense) routes directly to -s google without wasting bing-native retry', async (t) => {
  const py = findSystemPython();
  if (!py) {
    t.skip('python3/python not installed on host');
    return;
  }
  const driver = [
    'import sys, types',
    'pkg = types.ModuleType("pdf2zh")',
    'pt = types.ModuleType("pdf2zh.translator")',
    'class FakeBing:',
    '    def __init__(self, lang_in, lang_out, model, ignore_cache=False, **kw):',
    '        self.endpoint = "https://www.bing.com/translator"',
    '        self.headers = {"User-Agent": "test"}',
    '        self.lang_in = lang_in',
    '        self.lang_out = lang_out',
    '    def add_cache_impact_parameters(self, k, v): pass',
    '    def do_translate(self, text): return "orig"',
    'pt.BingTranslator = FakeBing',
    'pm = types.ModuleType("pdf2zh.pdf2zh")',
    'def _fake_main():',
    '    tr = pt.BingTranslator("en", "zh", "bing")',
    '    tr.do_translate("Hello world")',
    '    return 0',
    'pm.main = _fake_main',
    'sys.modules["pdf2zh"] = pkg',
    'sys.modules["pdf2zh.translator"] = pt',
    'sys.modules["pdf2zh.pdf2zh"] = pm',
    'req = types.ModuleType("requests")',
    'class FakeResp:',
    '    url = "https://www.bing.com/translator"',
    '    text = "<html>blocked</html>"',
    '    def raise_for_status(self): pass',
    'class FakeSess:',
    '    cookies = type("C", (), {"get_dict": lambda self: {}})()',
    '    def get(self, *a, **k): return FakeResp()',
    'req.Session = FakeSess',
    'sys.modules["requests"] = req',
    'exec(compile(sys.stdin.read(), "wrapper.py", "exec"), {"__name__": "__main__", "__file__": "wrapper.py"})',
  ].join('\n');
  const realWrapRes = cp.spawnSync(py, ['-c', driver], {
    input: translator.PDF2ZH_WRAPPER_SCRIPT,
    encoding: 'utf8',
    windowsHide: true,
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
  });
  assert.notEqual(realWrapRes.status, 0);
  assert.ok(realWrapRes.stderr.includes('[FolioPrism][bing-auth-failed]'));
  assert.ok(!realWrapRes.stderr.includes('[FolioPrism][wrapper-failed]'));

  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';

  for (const stderrSample of [
    realWrapRes.stderr,
    '[FolioPrism][bing-auth-failed] Bing auth parse failed\n[FolioPrism][wrapper-failed] [FolioPrism][bing-auth-failed] Bing auth parse failed\n',
  ]) {
    await withIsolatedPdfTranslator(
      {
        preConfig: (tmpRoot) => {
          const customDir = path.join(tmpRoot, 'tools-bing-direct');
          fs.mkdirSync(customDir, { recursive: true });
          const exePath = path.join(customDir, exeName);
          const pyPath = path.join(customDir, pyName);
          fs.writeFileSync(exePath, 'stub', 'utf8');
          fs.writeFileSync(pyPath, 'stub', 'utf8');
          return { service: 'bing', pdf: { pdf2zhPath: exePath, service: 'bing' } };
        },
        onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English sample paper content']), ''),
        onSpawn: (_cmd, args, spawnOpts, ctx) => {
          const ch = ctx.makePdfFakeChild();
          process.nextTick(() => {
            if (args.includes('-c')) {
              ch.stderr.write(stderrSample);
              ch.exitCode = 1;
              ch.emit('close', 1);
              return;
            }
            const sIdx = args.indexOf('-s');
            if (sIdx >= 0 && args[sIdx + 1] === 'google') {
              fs.writeFileSync(path.join(spawnOpts.cwd, 'paper-dual.pdf'), '%PDF-1.4\n', 'utf8');
              ch.exitCode = 0;
              ch.emit('close', 0);
              return;
            }
            ch.exitCode = 1;
            ch.emit('close', 1);
          });
          return ch;
        },
      },
      async ({ translator: iso, tmpRoot, spawnCalls }) => {
        const exePath = path.join(tmpRoot, 'tools-bing-direct', exeName);
        const pdfFile = path.join(tmpRoot, 'paper.pdf');
        fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

        const started = await iso.startPdfTranslate(pdfFile, { force: true });
        const res = await pollPdfTranslateDone(iso, started.job.id);

        assert.equal(spawnCalls.length, 2);
        assert.equal(spawnCalls[1].cmd, exePath);
        const sIdx = spawnCalls[1].args.indexOf('-s');
        assert.equal(spawnCalls[1].args[sIdx + 1], 'google');
        assert.equal(res.job.status, 'done');
        assert.equal(res.job.meta.fallbackService, 'google');
        assert.equal(res.job.meta.wrapperFallback, undefined);
      }
    );
  }
});

test('R2.2a: startPdfTranslate falls back from wrapper failure to native exe and from Bing auth failure to -s google without breaking other features', async () => {
  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';
  const mkToolsConfig = (dirName) => (tmpRoot) => {
    const customDir = path.join(tmpRoot, dirName);
    fs.mkdirSync(customDir, { recursive: true });
    const exePath = path.join(customDir, exeName);
    const pyPath = path.join(customDir, pyName);
    fs.writeFileSync(exePath, 'stub', 'utf8');
    fs.writeFileSync(pyPath, 'stub', 'utf8');
    return { service: 'bing', pdf: { pdf2zhPath: exePath, service: 'bing' } };
  };

  // Case 1: Wrapper failure -> native exe fallback
  await withIsolatedPdfTranslator(
    {
      preConfig: mkToolsConfig('tools1'),
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English sample paper content']), ''),
      onSpawn: (_cmd, args, spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          if (args.includes('-c')) {
            ch.stderr.write('[FolioPrism][wrapper-failed] BingTranslator missing\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
            return;
          }
          fs.writeFileSync(path.join(spawnOpts.cwd, 'paper-dual.pdf'), '%PDF-1.4\n', 'utf8');
          ch.exitCode = 0;
          ch.emit('close', 0);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const exePath = path.join(tmpRoot, 'tools1', exeName);
      const pyPath = path.join(tmpRoot, 'tools1', pyName);
      const pdfFile = path.join(tmpRoot, 'paper.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[0].cmd, pyPath);
      assert.equal(spawnCalls[1].cmd, exePath);
      assert.equal(res.job.status, 'done');
      assert.equal(res.job.meta.wrapperFallback, true);
      assert.ok(res.output && res.output.dual);
      assert.ok(res.job.log.some((l) => l.includes('已回退原生 pdf2zh 执行')));
    }
  );

  // Case 2: Bing auth failure -> -s google fallback
  await withIsolatedPdfTranslator(
    {
      preConfig: mkToolsConfig('tools2'),
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English sample paper content']), ''),
      onSpawn: (_cmd, args, spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          if (args.includes('-c')) {
            ch.stderr.write('[FolioPrism][bing-auth-failed] Bing auth parse failed\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
            return;
          }
          const sIdx = args.indexOf('-s');
          if (sIdx >= 0 && args[sIdx + 1] === 'google') {
            fs.writeFileSync(path.join(spawnOpts.cwd, 'paper2-dual.pdf'), '%PDF-1.4\n', 'utf8');
            ch.exitCode = 0;
            ch.emit('close', 0);
            return;
          }
          ch.exitCode = 1;
          ch.emit('close', 1);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const exePath = path.join(tmpRoot, 'tools2', exeName);
      const pdfFile = path.join(tmpRoot, 'paper2.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[1].cmd, exePath);
      const sIdx = spawnCalls[1].args.indexOf('-s');
      assert.equal(spawnCalls[1].args[sIdx + 1], 'google');
      assert.equal(res.job.status, 'done');
      assert.equal(res.job.meta.fallbackService, 'google');
      assert.ok(res.output && res.output.dual);
    }
  );

  // Case 3: Both Bing and Google fallback fail -> structured actionable error + cancel stops retries
  let activeChild = null;
  let phase = 'fail-both';
  await withIsolatedPdfTranslator(
    {
      preConfig: mkToolsConfig('tools3'),
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English sample paper content']), ''),
      onSpawn: (_cmd, args, _spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        activeChild = ch;
        if (phase === 'fail-both') {
          process.nextTick(() => {
            ch.stderr.write(args.includes('-c') ? '[FolioPrism][bing-auth-failed] 403\n' : 'google blocked\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
          });
        }
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const pdfFile = path.join(tmpRoot, 'paper3.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);
      assert.equal(res.job.status, 'error');
      assert.ok(res.job.error.includes('Google'));
      assert.ok(res.job.error.includes('OpenAI'));
      assert.ok(res.job.error.includes('不受影响'));

      // Verify other features/functions remain isolated & working
      assert.equal(iso.currentPdfJob(pdfFile).job, null, 'activePdfJob must be cleared after failure');
      const langCheck = iso.validatePdfLanguages('auto', 'en', 'zh-CN');
      assert.equal(langCheck.ok, true);
      const det = await iso.detectLanguage('This is an English paragraph for testing.', { localOnly: true });
      assert.equal(det.lang, 'en');

      // Verify cancel prevents fallback spawn
      phase = 'cancel-test';
      const callsBefore = spawnCalls.length;
      const started2 = await iso.startPdfTranslate(pdfFile, { force: true });
      iso.cancelPdfJob(started2.job.id);
      activeChild.stderr.write('[FolioPrism][bing-auth-failed] terminated\n');
      activeChild.exitCode = 1;
      activeChild.emit('close', 1);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(spawnCalls.length - callsBefore, 1, 'cancelled job must not trigger fallback spawn');
    }
  );
});

test('R2.2a: wrapper failure on path containing 403 falls back to bing-native first, not -s google', async () => {
  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';

  await withIsolatedPdfTranslator(
    {
      preConfig: (tmpRoot) => {
        const customDir = path.join(tmpRoot, 'tools-403');
        fs.mkdirSync(customDir, { recursive: true });
        const exePath = path.join(customDir, exeName);
        const pyPath = path.join(customDir, pyName);
        fs.writeFileSync(exePath, 'stub', 'utf8');
        fs.writeFileSync(pyPath, 'stub', 'utf8');
        return { service: 'bing', pdf: { pdf2zhPath: exePath, service: 'bing' } };
      },
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English paper content']), ''),
      onSpawn: (_cmd, args, spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          if (args.includes('-c')) {
            ch.stderr.write('[FolioPrism][wrapper-failed] import error\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
            return;
          }
          const sIdx = args.indexOf('-s');
          if (sIdx >= 0 && args[sIdx + 1] === 'bing') {
            fs.writeFileSync(path.join(spawnOpts.cwd, 'paper-dual.pdf'), '%PDF-1.4\n', 'utf8');
            ch.exitCode = 0;
            ch.emit('close', 0);
            return;
          }
          ch.exitCode = 1;
          ch.emit('close', 1);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const exePath = path.join(tmpRoot, 'tools-403', exeName);
      const pyPath = path.join(tmpRoot, 'tools-403', pyName);
      const subDir = path.join(tmpRoot, 'report 403');
      fs.mkdirSync(subDir, { recursive: true });
      const pdfFile = path.join(subDir, 'paper.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[0].cmd, pyPath);
      assert.equal(spawnCalls[1].cmd, exePath);
      const sIdx = spawnCalls[1].args.indexOf('-s');
      assert.equal(spawnCalls[1].args[sIdx + 1], 'bing', 'must fall back to bing-native before google');
      assert.equal(res.job.status, 'done');
      assert.equal(res.job.meta.wrapperFallback, true);
      assert.equal(res.job.meta.fallbackService, undefined);
      assert.ok(res.output && res.output.dual);
    }
  );
});

test('R2.2a: buildGoogleFallbackArgs strips duplicate -s/--service flags from extraArgs and appends -s google', async () => {
  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';

  await withIsolatedPdfTranslator(
    {
      preConfig: (tmpRoot) => {
        const customDir = path.join(tmpRoot, 'tools-extra');
        fs.mkdirSync(customDir, { recursive: true });
        const exePath = path.join(customDir, exeName);
        const pyPath = path.join(customDir, pyName);
        fs.writeFileSync(exePath, 'stub', 'utf8');
        fs.writeFileSync(pyPath, 'stub', 'utf8');
        return {
          service: 'bing',
          pdf: { pdf2zhPath: exePath, service: 'bing', extraArgs: '-s bing -t 2 --service=openai -s' },
        };
      },
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English paper content']), ''),
      onSpawn: (_cmd, args, spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          if (args.includes('-c')) {
            ch.stderr.write('[FolioPrism][bing-auth-failed] Bing auth parse failed\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
            return;
          }
          fs.writeFileSync(path.join(spawnOpts.cwd, 'paper-dual.pdf'), '%PDF-1.4\n', 'utf8');
          ch.exitCode = 0;
          ch.emit('close', 0);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const exePath = path.join(tmpRoot, 'tools-extra', exeName);
      const pdfFile = path.join(tmpRoot, 'paper.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[1].cmd, exePath);
      const fbArgs = spawnCalls[1].args;
      assert.equal(res.job.status, 'done');
      assert.equal(res.job.meta.fallbackService, 'google');
      assert.equal(fbArgs.filter((t) => t === '-s' || t === '--service' || t.startsWith('-s=') || t.startsWith('--service=')).length, 1);
      assert.deepStrictEqual(fbArgs.slice(-2), ['-s', 'google']);
      assert.ok(fbArgs.includes('-t') && fbArgs[fbArgs.indexOf('-t') + 1] === '2', 'unrelated extraArgs (-t 2) must be preserved');
    }
  );
});

test('P2-4: PDF fallbackToGoogle toggle disables Google fallback, watchdog aborts stalled Google fast, and HTML groups channels', async () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.includes('稳定官方 / 本地模型通道'), 'settings select must label stable official/local channel');
  assert.ok(html.includes('社区免配免费通道'), 'settings select must label community free channel');
  assert.ok(html.includes('id="tm-pdf-fallback-google"'), 'settings modal must expose Google fallback checkbox');

  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';

  // Case 1: fallbackToGoogle=false aborts immediately after Bing failure without spawning -s google
  await withIsolatedPdfTranslator(
    {
      preConfig: (tmpRoot) => {
        const dir = path.join(tmpRoot, 'tools-nofb');
        fs.mkdirSync(dir, { recursive: true });
        const exePath = path.join(dir, exeName);
        const pyPath = path.join(dir, pyName);
        fs.writeFileSync(exePath, 'stub', 'utf8');
        fs.writeFileSync(pyPath, 'stub', 'utf8');
        return { service: 'bing', pdf: { pdf2zhPath: exePath, service: 'bing', fallbackToGoogle: false, fallbackTimeoutSec: 12 } };
      },
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English academic abstract']), ''),
      onSpawn: (_cmd, _args, _spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          ch.stderr.write('[FolioPrism][bing-auth-failed] Bing auth parse failed\n');
          ch.exitCode = 1;
          ch.emit('close', 1);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      assert.equal(iso.publicConfig().pdf.fallbackToGoogle, false);
      assert.equal(iso.publicConfig().pdf.fallbackTimeoutSec, 12);
      const pdfFile = path.join(tmpRoot, 'nofb.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');
      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);
      assert.equal(spawnCalls.length, 1, 'must NOT spawn google-fallback when fallbackToGoogle is false');
      assert.equal(res.job.status, 'error');
      assert.equal(res.job.meta.fallbackSkipped, true);
      assert.ok(res.job.error.includes('已关闭自动回退 Google'));
    }
  );

  // Case 2: fallbackToGoogle=true with stalled google-fallback triggers fast watchdog abort
  await withIsolatedPdfTranslator(
    {
      preConfig: (tmpRoot) => {
        const dir = path.join(tmpRoot, 'tools-timeout');
        fs.mkdirSync(dir, { recursive: true });
        const exePath = path.join(dir, exeName);
        const pyPath = path.join(dir, pyName);
        fs.writeFileSync(exePath, 'stub', 'utf8');
        fs.writeFileSync(pyPath, 'stub', 'utf8');
        return { service: 'bing', pdf: { pdf2zhPath: exePath, service: 'bing', fallbackToGoogle: true, fallbackTimeoutSec: 5 } };
      },
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English academic abstract']), ''),
      onSpawn: (_cmd, args, _spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        if (args.includes('-c')) {
          process.nextTick(() => {
            ch.stderr.write('[FolioPrism][bing-auth-failed] 403\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
          });
        } else {
          // Stalled google-fallback: never outputs progress until killed
          ch.kill = () => {
            ch.killed = true;
            ch.exitCode = 1;
            process.nextTick(() => ch.emit('close', 1));
            return true;
          };
        }
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const pdfFile = path.join(tmpRoot, 'stall.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');
      const started = await iso.startPdfTranslate(pdfFile, { force: true, googleFallbackTimeoutMs: 60 });
      const res = await pollPdfTranslateDone(iso, started.job.id);
      assert.equal(spawnCalls.length, 2);
      assert.equal(res.job.status, 'error');
      assert.equal(res.job.meta.fallbackTimedOut, true);
      assert.ok(res.job.error.includes('无法直连 Google') || res.job.error.includes('快速中止'));
    }
  );
});
