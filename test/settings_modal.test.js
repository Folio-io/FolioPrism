'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ROOT_DIR,
  createModalDomHarness,
  waitForCondition,
} = require('./helpers/install_harness');

test('HTML contract: #trans-modal exposes independent #tm-install and #tm-install-tts controls', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  for (const id of [
    'id="trans-modal"',
    'id="tm-engine-status"',
    'id="tm-tts-status"',
    'id="tm-install"',
    'id="tm-install-tts"',
    'id="tm-engine-path"',
    'id="tm-log"',
  ]) {
    assert.ok(html.includes(id), 'index.html missing ' + id);
  }
  assert.ok(html.includes('安装 / 修复 PDF 引擎'), '#tm-install button label must identify PDF engine');
  assert.ok(html.includes('安装 / 修复语音引擎'), '#tm-install-tts button label must identify voice engine');
  assert.ok(html.includes('独立安装/修复'), 'modal hint must describe independent installation');
});

test('Modal UI: clicking #tm-install-tts sends { target: "edge-tts" }, disables both buttons, and leaves #tm-engine-status untouched', async () => {
  let pollCount = 0;
  const h = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-tts-1', status: 'running', meta: { target: 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        pollCount++;
        if (pollCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'inst-tts-1',
                status: 'running',
                log: ['installing edge-tts...'],
                meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: false } } },
              },
            }),
          };
        }
        engineState.tts.available = true;
        engineState.tts.path = 'C:\\tools\\edge-tts.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-tts-1',
              status: 'done',
              log: ['installing edge-tts...', 'edge-tts ready'],
              meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  assert.equal(h.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');

  h.ids['tm-install-tts'].click();
  // Immediately after click: both buttons disabled, only #tm-tts-status shows 安装中…
  assert.equal(h.ids['tm-install'].disabled, true);
  assert.equal(h.ids['tm-install-tts'].disabled, true);
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-engine-status'].textContent, '未安装');

  await waitForCondition(() => !h.ids['tm-install-tts'].disabled && pollCount >= 2);
  assert.equal(h.postCalls.length, 1);
  assert.equal(h.postCalls[0].pathname, '/api/pdf-engine/install');
  assert.deepEqual(h.postCalls[0].body, { target: 'edge-tts' });
  assert.equal(h.ids['tm-install'].disabled, false);
  assert.equal(h.ids['tm-install-tts'].disabled, false);
  assert.equal(h.ids['tm-tts-status'].textContent, '已安装');
  assert.equal(h.ids['tm-engine-status'].textContent, '未安装');
  assert.ok(h.getToasts().some((t) => t.text.includes('语音朗读引擎安装完成')));
});

test('Modal UI: clicking #tm-install sends { target: "pdf2zh" } (no PointerEvent leakage) and updates only #tm-engine-status while running', async () => {
  let pollCount = 0;
  const h = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-pdf-1', status: 'running', meta: { target: 'pdf2zh' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        pollCount++;
        if (pollCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'inst-pdf-1',
                status: 'running',
                log: ['installing pdf2zh...'],
                meta: { target: 'pdf2zh', partial: false, results: { pdf2zh: { requested: true, ok: false }, edgeTts: { requested: false, ok: false } } },
              },
            }),
          };
        }
        engineState.available = true;
        engineState.path = 'C:\\tools\\pdf2zh.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-pdf-1',
              status: 'done',
              log: ['installing pdf2zh...', 'pdf2zh ready'],
              meta: { target: 'pdf2zh', partial: false, results: { pdf2zh: { requested: true, ok: true }, edgeTts: { requested: false, ok: false } } },
            },
          }),
        };
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  h.ids['tm-install'].click();

  assert.equal(h.ids['tm-install'].disabled, true);
  assert.equal(h.ids['tm-install-tts'].disabled, true);
  assert.equal(h.ids['tm-engine-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');

  await waitForCondition(() => !h.ids['tm-install'].disabled && pollCount >= 2);
  assert.equal(h.postCalls.length, 1);
  assert.deepEqual(h.postCalls[0].body, { target: 'pdf2zh' });
  assert.equal(h.ids['tm-engine-status'].textContent, '已安装');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');
  assert.ok(h.getToasts().some((t) => t.text.includes('PDF 翻译引擎安装完成')));
});

test('Modal UI: openTranslateSettings(true) selects target "all" or "pdf2zh" and partial failure refreshes #tm-tts-status to 已安装', async () => {
  // Case 1: both missing -> autoInstall=true sends target='all', partial failure still refreshes edge-tts
  let statusChecksAfterInstall = 0;
  let installStarted = false;
  const h1 = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        installStarted = true;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-all-partial', status: 'running', meta: { target: 'all' } } }),
        };
      }
      if (pathname === '/api/translate/status' && installStarted) {
        statusChecksAfterInstall++;
      }
      if (pathname === '/api/pdf-translate/status') {
        engineState.available = false;
        engineState.tts.available = true;
        engineState.tts.path = 'C:\\tools\\edge-tts.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-all-partial',
              status: 'error',
              error: 'pdf2zh failed',
              log: ['pdf2zh failed', 'edge-tts succeeded'],
              meta: {
                target: 'all',
                partial: true,
                results: {
                  pdf2zh: { requested: true, ok: false, error: 'boom' },
                  edgeTts: { requested: true, ok: true, path: 'C:\\tools\\edge-tts.exe' },
                },
              },
            },
          }),
        };
      }
      return null;
    },
  });

  await h1.sandbox.__reader.openTranslateSettings(true);
  await waitForCondition(() => statusChecksAfterInstall >= 1 && !h1.ids['tm-install'].disabled);
  assert.deepEqual(h1.postCalls[0].body, { target: 'all' });
  assert.equal(h1.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(h1.ids['tm-tts-status'].textContent, '已安装');
  assert.ok(h1.getToasts().some((t) => t.className.includes('warn') && t.text.includes('语音引擎已安装就绪')));

  // Case 2: tts already available, pdf missing -> openTranslateSettings(true) sends target='pdf2zh'
  const h2 = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: true,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-pdf-only', status: 'running', meta: { target: 'pdf2zh' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        engineState.available = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-pdf-only',
              status: 'done',
              log: ['pdf2zh ok'],
              meta: {
                target: 'pdf2zh',
                partial: false,
                results: { pdf2zh: { requested: true, ok: true }, edgeTts: { requested: false, ok: false } },
              },
            },
          }),
        };
      }
      return null;
    },
  });

  await h2.sandbox.__reader.openTranslateSettings(true);
  await waitForCondition(() => !h2.ids['tm-install'].disabled && h2.ids['tm-engine-status'].textContent === '已安装');
  assert.deepEqual(h2.postCalls[0].body, { target: 'pdf2zh' });
});

test('Modal UI: handles 409 install-busy, 400 uv-missing, reopen mid-install, and poll error recovery', async () => {
  // 1) 409 install-busy keeps live status via refreshEngineStatus and emits warn toast
  const hBusy = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: true,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: false,
          status: 409,
          text: async () => JSON.stringify({ error: '已有安装任务正在运行，请等待完成', code: 'install-busy' }),
        };
      }
      return null;
    },
  });

  await hBusy.sandbox.__reader.openTranslateSettings(false);
  hBusy.ids['tm-install'].click();
  await waitForCondition(() => !hBusy.ids['tm-install'].disabled && hBusy.getToasts().length > 0);
  assert.equal(hBusy.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(hBusy.ids['tm-tts-status'].textContent, '已安装');
  assert.ok(hBusy.getToasts().some((t) => t.className.includes('warn') && t.text.includes('正在运行')));

  // 2) 400 uv-missing marks only targeted badge as 安装失败 and logs error
  const hUv = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: '没有找到 uv。请先安装 uv', code: 'uv-missing' }),
        };
      }
      return null;
    },
  });

  await hUv.sandbox.__reader.openTranslateSettings(false);
  hUv.ids['tm-install-tts'].click();
  await waitForCondition(() => !hUv.ids['tm-install-tts'].disabled && hUv.getToasts().length > 0);
  assert.equal(hUv.ids['tm-tts-status'].textContent, '安装失败');
  assert.equal(hUv.ids['tm-engine-status'].textContent, '未安装');
  assert.ok(hUv.ids['tm-log'].textContent.includes('uv'));
  assert.ok(hUv.getToasts().some((t) => t.className.includes('err')));

  // 3) Reopening modal mid-install preserves #tm-log & disabled buttons; poll fetch error resets lock and refreshes status
  let pollTicks = 0;
  let releaseSecondPoll;
  const secondPollGate = new Promise((r) => { releaseSecondPoll = r; });
  const hMid = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: true,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-mid', status: 'running', meta: { target: 'pdf2zh' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        pollTicks++;
        if (pollTicks === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ job: { id: 'inst-mid', status: 'running', log: ['step 1'], meta: { target: 'pdf2zh' } } }),
          };
        }
        await secondPollGate;
        return { ok: false, status: 500, json: async () => ({ error: 'status boom' }) };
      }
      return null;
    },
  });

  await hMid.sandbox.__reader.openTranslateSettings(false);
  hMid.ids['tm-install'].click();
  await waitForCondition(() => pollTicks >= 1);
  assert.equal(hMid.ids['tm-log'].textContent, 'step 1');

  // Reopen settings while install is still in flight
  await hMid.sandbox.__reader.openTranslateSettings(true);
  assert.equal(hMid.postCalls.length, 1, 'reopening mid-install must not start duplicate install');
  assert.equal(hMid.ids['tm-install'].disabled, true);
  assert.equal(hMid.ids['tm-install-tts'].disabled, true);
  assert.equal(hMid.ids['tm-log'].hidden, false);
  assert.equal(hMid.ids['tm-log'].textContent, 'step 1');
  assert.equal(hMid.ids['tm-engine-status'].textContent, '安装中…');

  releaseSecondPoll();
  await waitForCondition(() => !hMid.ids['tm-install'].disabled && hMid.getToasts().some((t) => t.text.includes('安装状态获取失败')));
  assert.equal(hMid.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(hMid.ids['tm-tts-status'].textContent, '已安装');
});

test('PDF startArticle() 409 hint and TTS fallback hint reference independent engine buttons', async () => {
  const h = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname }) => {
      if (pathname === '/api/pdf-text') {
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: 'PDF 引擎未安装', code: 'engine-missing' }),
        };
      }
      return null;
    },
  });

  h.sandbox.__reader.state.currentFile = 'D:\\papers\\demo.pdf';
  await h.sandbox.__reader.tts.start();
  assert.ok(
    h.getToasts().some((t) => t.text.includes('安装 / 修复 PDF 引擎') && t.text.includes('独立安装语音引擎')),
    'startArticle 409 toast must reference 安装 / 修复 PDF 引擎 and independent voice engine'
  );

  await h.sandbox.__reader.tts.speak('Hello world', null);
  assert.ok(
    h.getToasts().some((t) => t.text.includes('安装 / 修复语音引擎')),
    'TTS fallback toast must reference 安装 / 修复语音引擎'
  );
});

test('Modal UI: openTranslateSettings("edge-tts") installs only edge-tts when missing and is a no-op when tts is already available', async () => {
  // Case 1: tts already available, pdf missing -> zero POST /api/pdf-engine/install requests
  const hNoop = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: true,
  });

  await hNoop.sandbox.__reader.openTranslateSettings('edge-tts');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(hNoop.postCalls.length, 0, 'openTranslateSettings("edge-tts") must not fall through to pdf2zh when tts is already available');
  assert.equal(hNoop.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(hNoop.ids['tm-tts-status'].textContent, '已安装');
  assert.equal(hNoop.ids['tm-install'].disabled, false);
  assert.equal(hNoop.ids['tm-install-tts'].disabled, false);

  // Case 2: tts missing, pdf missing -> sends { target: "edge-tts" }
  const hInstall = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-edge-only', status: 'running', meta: { target: 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        engineState.tts.available = true;
        engineState.tts.path = 'C:\\tools\\edge-tts.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-edge-only',
              status: 'done',
              log: ['edge-tts ok'],
              meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      return null;
    },
  });

  await hInstall.sandbox.__reader.openTranslateSettings('edge-tts');
  await waitForCondition(() => !hInstall.ids['tm-install-tts'].disabled && hInstall.ids['tm-tts-status'].textContent === '已安装');
  assert.equal(hInstall.postCalls.length, 1);
  assert.deepEqual(hInstall.postCalls[0].body, { target: 'edge-tts' });
  assert.equal(hInstall.ids['tm-engine-status'].textContent, '未安装');
});

test('Modal UI: starting #tm-install-tts while previous poll refreshEngineStatus() is in flight preserves #tm-tts-status as 安装中…', async () => {
  // Case 1: stale GET /api/translate/status resolves with tts.available = false while #tm-install-tts is in flight
  let pdfPollDone = false;
  let staleStatusStarted = false;
  let releaseStaleStatus;
  const staleStatusGate = new Promise((r) => { releaseStaleStatus = r; });
  let releaseTtsPoll;
  const ttsPollGate = new Promise((r) => { releaseTtsPoll = r; });

  const h = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, searchParams, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        const jobId = h.postCalls.length === 1 ? 'job-pdf-1' : 'job-tts-2';
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: jobId, status: 'running', meta: { target: h.postCalls.length === 1 ? 'pdf2zh' : 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        const id = searchParams.get('id');
        if (id === 'job-pdf-1') {
          pdfPollDone = true;
          engineState.available = true;
          engineState.path = 'C:\\tools\\pdf2zh.exe';
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'job-pdf-1',
                status: 'done',
                log: ['pdf2zh done'],
                meta: { target: 'pdf2zh', partial: false, results: { pdf2zh: { requested: true, ok: true }, edgeTts: { requested: false, ok: false } } },
              },
            }),
          };
        }
        await ttsPollGate;
        engineState.tts.available = true;
        engineState.tts.path = 'C:\\tools\\edge-tts.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'job-tts-2',
              status: 'done',
              log: ['edge-tts done'],
              meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      if (pathname === '/api/translate/status' && pdfPollDone && !staleStatusStarted) {
        staleStatusStarted = true;
        await staleStatusGate;
        // Return default snapshot where engineState.available=true and tts.available=false
        return null;
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  h.ids['tm-install'].click();
  await waitForCondition(() => staleStatusStarted && !h.ids['tm-install-tts'].disabled);

  // User starts #tm-install-tts while pollInstall's refreshEngineStatus() is still in flight
  h.ids['tm-install-tts'].click();
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-install'].disabled, true);
  assert.equal(h.ids['tm-install-tts'].disabled, true);

  // Stale refreshEngineStatus() now resolves
  releaseStaleStatus();
  await waitForCondition(() => h.ids['tm-engine-status'].textContent === '已安装');
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…', 'stale refreshEngineStatus must not clobber active 安装中… badge');
  assert.equal(h.ids['tm-install'].disabled, true);
  assert.equal(h.ids['tm-install-tts'].disabled, true);

  // Finish the edge-tts poll cleanly
  releaseTtsPoll();
  await waitForCondition(() => !h.ids['tm-install-tts'].disabled && h.ids['tm-tts-status'].textContent === '已安装');
  assert.equal(h.ids['tm-engine-status'].textContent, '已安装');

  // Case 2: stale refreshEngineStatus() fails (returns 500 -> null) after target='all' failure while #tm-install-tts is in flight
  let pdfFailPollDone = false;
  let staleFailStarted = false;
  let releaseStaleFail;
  const staleFailGate = new Promise((r) => { releaseStaleFail = r; });
  let releaseTtsFailPoll;
  const ttsFailPollGate = new Promise((r) => { releaseTtsFailPoll = r; });

  const hFail = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, searchParams, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        const isFirst = hFail.postCalls.length === 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: isFirst ? 'job-all-fail' : 'job-tts-next', status: 'running', meta: { target: isFirst ? 'all' : 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        const id = searchParams.get('id');
        if (id === 'job-all-fail') {
          pdfFailPollDone = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'job-all-fail',
                status: 'error',
                log: ['all failed'],
                meta: { target: 'all', partial: false, results: { pdf2zh: { requested: true, ok: false }, edgeTts: { requested: true, ok: false } } },
              },
            }),
          };
        }
        await ttsFailPollGate;
        engineState.tts.available = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'job-tts-next',
              status: 'done',
              log: ['edge-tts ok'],
              meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      if (pathname === '/api/translate/status' && pdfFailPollDone && !staleFailStarted) {
        staleFailStarted = true;
        await staleFailGate;
        return { ok: false, status: 500, json: async () => ({ error: 'status error' }) };
      }
      return null;
    },
  });

  await hFail.sandbox.__reader.openTranslateSettings(true);
  await waitForCondition(() => staleFailStarted && !hFail.ids['tm-install-tts'].disabled);

  hFail.ids['tm-install-tts'].click();
  assert.equal(hFail.ids['tm-tts-status'].textContent, '安装中…');

  releaseStaleFail();
  await waitForCondition(() => hFail.getToasts().some((t) => t.text.includes('安装失败，详情见日志')));
  assert.equal(hFail.ids['tm-tts-status'].textContent, '安装中…', 'failed stale refreshEngineStatus must not clobber active 安装中… badge');

  releaseTtsFailPoll();
  await waitForCondition(() => !hFail.ids['tm-install-tts'].disabled && hFail.ids['tm-tts-status'].textContent === '已安装');
});

test('P0-3 UI: translation settings modal surfaces encrypted, pure-Web plaintext, and locked key storage hints', async () => {
  const cases = [
    {
      label: 'desktop encrypted',
      openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true, keyStorage: 'encrypted', encryptionAvailable: true },
      expectHint: '系统级加密',
      expectClearDisabled: false,
    },
    {
      label: 'pure web empty key warns plaintext',
      openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: false, keyStorage: 'none', encryptionAvailable: false },
      expectHint: '明文写入本机 config.json',
      expectClearDisabled: true,
    },
    {
      label: 'pure web reading desktop ciphertext shows locked & allows clear',
      openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: false, keyStorage: 'locked', encryptionAvailable: false },
      expectHint: '桌面端系统加密保存的 Key',
      expectClearDisabled: false,
    },
  ];

  for (const tc of cases) {
    const h = createModalDomHarness({
      pdfAvailable: true,
      ttsAvailable: true,
      onFetch: async ({ pathname }) => {
        if (pathname === '/api/translate/status') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              config: {
                service: 'openai',
                sourceLang: 'auto',
                targetLang: 'zh-CN',
                openai: tc.openai,
                tts: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
                dataDir: 'C:\\Users\\test\\AppData\\Local\\folioprism',
              },
              engine: { available: true, path: 'pdf2zh.exe', tts: { available: true, path: 'edge-tts.exe' } },
            }),
          };
        }
        return null;
      },
    });
    await h.sandbox.__reader.openTranslateSettings(false);
    assert.ok(
      h.ids['tm-key-state'].textContent.includes(tc.expectHint),
      `[${tc.label}] expected #tm-key-state to include ${JSON.stringify(tc.expectHint)}, got ${JSON.stringify(h.ids['tm-key-state'].textContent)}`
    );
    assert.equal(h.ids['tm-key-clear'].disabled, tc.expectClearDisabled, `[${tc.label}] #tm-key-clear disabled mismatch`);
  }
});
