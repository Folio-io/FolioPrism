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

test('HTML contract: #trans-modal shows built-in PDF engine ready and independent voice engine controls', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  for (const id of [
    'id="trans-modal"',
    'id="tm-engine-status"',
    'id="tm-tts-status"',
    'id="tm-local-tts-status"',
    'id="tm-install-tts"',
    'id="tm-install-local-tts"',
    'id="tm-engine-path"',
    'id="tm-log"',
  ]) {
    assert.ok(html.includes(id), 'index.html missing ' + id);
  }
  assert.equal(html.includes('id="tm-install"'), false, 'legacy pdf2zh #tm-install button must be removed');
  assert.ok(html.includes('内置就绪'), '#tm-engine-status must indicate built-in PDF engine is ready');
  assert.ok(html.includes('安装 / 修复语音引擎'), '#tm-install-tts button label must identify voice engine');
  assert.ok(html.includes('安装离线语音（可选）'), '#tm-install-local-tts button label must identify local TTS engine');
  assert.ok(html.includes('独立安装/修复'), 'modal hint must describe independent voice engine installation');
});

test('Modal UI: clicking #tm-install-tts sends { target: "edge-tts" }, disables voice buttons, and keeps PDF 内置就绪', async () => {
  let pollCount = 0;
  const h = createModalDomHarness({
    ttsAvailable: false,
    localTtsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-tts-1', status: 'running', meta: { target: 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/engine/status') {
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
                meta: { target: 'edge-tts', results: { edgeTts: { requested: true, ok: false }, localTts: { requested: false, ok: false } } },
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
              meta: { target: 'edge-tts', results: { edgeTts: { requested: true, ok: true }, localTts: { requested: false, ok: false } } },
            },
          }),
        };
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  assert.equal(h.ids['tm-engine-status'].textContent, '内置就绪');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');
  assert.equal(h.ids['tm-local-tts-status'].textContent, '未安装（可选）');

  h.ids['tm-install-tts'].click();
  assert.equal(h.ids['tm-install-tts'].disabled, true);
  assert.equal(h.ids['tm-install-local-tts'].disabled, true);
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-engine-status'].textContent, '内置就绪');
  assert.equal(h.ids['tm-local-tts-status'].textContent, '未安装（可选）');

  await waitForCondition(() => !h.ids['tm-install-tts'].disabled && pollCount >= 2);
  assert.equal(h.postCalls.length, 1);
  assert.equal(h.postCalls[0].pathname, '/api/engine/install');
  assert.deepEqual(h.postCalls[0].body, { target: 'edge-tts' });
  assert.equal(h.ids['tm-install-tts'].disabled, false);
  assert.equal(h.ids['tm-install-local-tts'].disabled, false);
  assert.equal(h.ids['tm-tts-status'].textContent, '已安装');
  assert.equal(h.ids['tm-engine-status'].textContent, '内置就绪');
  assert.ok(h.getToasts().some((t) => t.text.includes('语音朗读引擎安装完成')));
});

test('Modal UI: clicking #tm-install-local-tts sends { target: "local-tts" } and updates only #tm-local-tts-status', async () => {
  let pollCount = 0;
  const h = createModalDomHarness({
    ttsAvailable: false,
    localTtsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-local-1', status: 'running', meta: { target: 'local-tts' } } }),
        };
      }
      if (pathname === '/api/engine/status') {
        pollCount++;
        if (pollCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'inst-local-1',
                status: 'running',
                log: ['installing sherpa-onnx...'],
                meta: { target: 'local-tts', results: { edgeTts: { requested: false, ok: false }, localTts: { requested: true, ok: false } } },
              },
            }),
          };
        }
        engineState.tts.local.available = true;
        engineState.tts.local.modelDir = 'C:\\data\\local-tts\\models\\matcha-icefall-zh-en';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-local-1',
              status: 'done',
              log: ['installing sherpa-onnx...', 'model ready'],
              meta: { target: 'local-tts', results: { edgeTts: { requested: false, ok: false }, localTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  h.ids['tm-install-local-tts'].click();

  assert.equal(h.ids['tm-install-tts'].disabled, true);
  assert.equal(h.ids['tm-install-local-tts'].disabled, true);
  assert.equal(h.ids['tm-local-tts-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');

  await waitForCondition(() => !h.ids['tm-install-local-tts'].disabled && pollCount >= 2);
  assert.equal(h.postCalls.length, 1);
  assert.deepEqual(h.postCalls[0].body, { target: 'local-tts' });
  assert.equal(h.ids['tm-local-tts-status'].textContent, '已安装');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');
  assert.ok(h.getToasts().some((t) => t.text.includes('离线神经语音引擎安装完成')));
});

test('Modal UI: openTranslateSettings("edge-tts") installs only when missing and is a no-op when already installed', async () => {
  const hNoop = createModalDomHarness({ ttsAvailable: true, localTtsAvailable: false });
  await hNoop.sandbox.__reader.openTranslateSettings('edge-tts');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(hNoop.postCalls.length, 0);
  assert.equal(hNoop.ids['tm-engine-status'].textContent, '内置就绪');
  assert.equal(hNoop.ids['tm-tts-status'].textContent, '已安装');
  assert.equal(hNoop.ids['tm-install-tts'].disabled, false);

  const hInstall = createModalDomHarness({
    ttsAvailable: false,
    localTtsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-edge-only', status: 'running', meta: { target: 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/engine/status') {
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
              meta: { target: 'edge-tts', results: { edgeTts: { requested: true, ok: true }, localTts: { requested: false, ok: false } } },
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
  assert.equal(hInstall.ids['tm-engine-status'].textContent, '内置就绪');
});

test('Modal UI: handles 409 install-busy, 400 uv-missing, reopen mid-install, and poll error recovery', async () => {
  const hBusy = createModalDomHarness({
    ttsAvailable: true,
    localTtsAvailable: false,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/engine/install' && method === 'POST') {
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
  hBusy.ids['tm-install-local-tts'].click();
  await waitForCondition(() => !hBusy.ids['tm-install-local-tts'].disabled && hBusy.getToasts().length > 0);
  assert.equal(hBusy.ids['tm-tts-status'].textContent, '已安装');
  assert.equal(hBusy.ids['tm-local-tts-status'].textContent, '未安装（可选）');
  assert.ok(hBusy.getToasts().some((t) => t.className.includes('warn') && t.text.includes('正在运行')));

  const hUv = createModalDomHarness({
    ttsAvailable: false,
    localTtsAvailable: false,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/engine/install' && method === 'POST') {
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
  assert.equal(hUv.ids['tm-engine-status'].textContent, '内置就绪');
  assert.ok(hUv.ids['tm-log'].textContent.includes('uv'));
  assert.ok(hUv.getToasts().some((t) => t.className.includes('err')));

  let pollTicks = 0;
  let releaseSecondPoll;
  const secondPollGate = new Promise((r) => { releaseSecondPoll = r; });
  const hMid = createModalDomHarness({
    ttsAvailable: false,
    localTtsAvailable: false,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-mid', status: 'running', meta: { target: 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/engine/status') {
        pollTicks++;
        if (pollTicks === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ job: { id: 'inst-mid', status: 'running', log: ['step 1'], meta: { target: 'edge-tts' } } }),
          };
        }
        await secondPollGate;
        return { ok: false, status: 500, json: async () => ({ error: 'status boom' }) };
      }
      return null;
    },
  });

  await hMid.sandbox.__reader.openTranslateSettings(false);
  hMid.ids['tm-install-tts'].click();
  await waitForCondition(() => pollTicks >= 1);
  assert.equal(hMid.ids['tm-log'].textContent, 'step 1');

  await hMid.sandbox.__reader.openTranslateSettings('edge-tts');
  assert.equal(hMid.postCalls.length, 1, 'reopening mid-install must not start duplicate install');
  assert.equal(hMid.ids['tm-install-tts'].disabled, true);
  assert.equal(hMid.ids['tm-install-local-tts'].disabled, true);
  assert.equal(hMid.ids['tm-log'].hidden, false);
  assert.equal(hMid.ids['tm-log'].textContent, 'step 1');
  assert.equal(hMid.ids['tm-tts-status'].textContent, '安装中…');

  releaseSecondPoll();
  await waitForCondition(() => !hMid.ids['tm-install-tts'].disabled && hMid.getToasts().some((t) => t.text.includes('安装状态获取失败')));
  assert.equal(hMid.ids['tm-tts-status'].textContent, '未安装');
  assert.equal(hMid.ids['tm-engine-status'].textContent, '内置就绪');
});

test('TTS fallback hint references independent voice engine button', async () => {
  const h = createModalDomHarness({ ttsAvailable: false });
  await h.sandbox.__reader.tts.speak('Hello world', null);
  assert.ok(
    h.getToasts().some((t) => t.text.includes('安装 / 修复语音引擎')),
    'TTS fallback toast must reference 安装 / 修复语音引擎'
  );
});

test('Modal UI: starting #tm-install-tts while previous poll refreshEngineStatus() is in flight preserves #tm-tts-status as 安装中…', async () => {
  let localPollDone = false;
  let staleStatusStarted = false;
  let releaseStaleStatus;
  const staleStatusGate = new Promise((r) => { releaseStaleStatus = r; });
  let releaseTtsPoll;
  const ttsPollGate = new Promise((r) => { releaseTtsPoll = r; });

  const h = createModalDomHarness({
    ttsAvailable: false,
    localTtsAvailable: false,
    onFetch: async ({ pathname, searchParams, method, engineState }) => {
      if (pathname === '/api/engine/install' && method === 'POST') {
        const isFirst = h.postCalls.length === 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: isFirst ? 'job-local-1' : 'job-tts-2', status: 'running', meta: { target: isFirst ? 'local-tts' : 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/engine/status') {
        const id = searchParams.get('id');
        if (id === 'job-local-1') {
          localPollDone = true;
          engineState.tts.local.available = true;
          engineState.tts.local.modelDir = 'C:\\models\\local-tts';
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'job-local-1',
                status: 'done',
                log: ['local-tts done'],
                meta: { target: 'local-tts', results: { edgeTts: { requested: false, ok: false }, localTts: { requested: true, ok: true } } },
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
              meta: { target: 'edge-tts', results: { edgeTts: { requested: true, ok: true }, localTts: { requested: false, ok: false } } },
            },
          }),
        };
      }
      if (pathname === '/api/translate/status' && localPollDone && !staleStatusStarted) {
        staleStatusStarted = true;
        await staleStatusGate;
        return null;
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  h.ids['tm-install-local-tts'].click();
  await waitForCondition(() => staleStatusStarted && !h.ids['tm-install-tts'].disabled);

  h.ids['tm-install-tts'].click();
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-install-tts'].disabled, true);
  assert.equal(h.ids['tm-install-local-tts'].disabled, true);

  releaseStaleStatus();
  await waitForCondition(() => h.ids['tm-local-tts-status'].textContent === '已安装');
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…', 'stale refreshEngineStatus must not clobber active 安装中… badge');

  releaseTtsPoll();
  await waitForCondition(() => !h.ids['tm-install-tts'].disabled && h.ids['tm-tts-status'].textContent === '已安装');
  assert.equal(h.ids['tm-local-tts-status'].textContent, '已安装');

  // Case 2: stale refreshEngineStatus() returns 500 after failure while #tm-install-tts is in flight
  let failPollDone = false;
  let staleFailStarted = false;
  let releaseStaleFail;
  const staleFailGate = new Promise((r) => { releaseStaleFail = r; });
  let releaseNextPoll;
  const nextPollGate = new Promise((r) => { releaseNextPoll = r; });

  const hFail = createModalDomHarness({
    ttsAvailable: false,
    localTtsAvailable: false,
    onFetch: async ({ pathname, searchParams, method, engineState }) => {
      if (pathname === '/api/engine/install' && method === 'POST') {
        const isFirst = hFail.postCalls.length === 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: isFirst ? 'job-local-fail' : 'job-tts-next', status: 'running', meta: { target: isFirst ? 'local-tts' : 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/engine/status') {
        const id = searchParams.get('id');
        if (id === 'job-local-fail') {
          failPollDone = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'job-local-fail',
                status: 'error',
                log: ['local failed'],
                meta: { target: 'local-tts', results: { edgeTts: { requested: false, ok: false }, localTts: { requested: true, ok: false } } },
              },
            }),
          };
        }
        await nextPollGate;
        engineState.tts.available = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'job-tts-next',
              status: 'done',
              log: ['edge-tts ok'],
              meta: { target: 'edge-tts', results: { edgeTts: { requested: true, ok: true }, localTts: { requested: false, ok: false } } },
            },
          }),
        };
      }
      if (pathname === '/api/translate/status' && failPollDone && !staleFailStarted) {
        staleFailStarted = true;
        await staleFailGate;
        return { ok: false, status: 500, json: async () => ({ error: 'status error' }) };
      }
      return null;
    },
  });

  await hFail.sandbox.__reader.openTranslateSettings('local-tts');
  await waitForCondition(() => staleFailStarted && !hFail.ids['tm-install-tts'].disabled);

  hFail.ids['tm-install-tts'].click();
  assert.equal(hFail.ids['tm-tts-status'].textContent, '安装中…');

  releaseStaleFail();
  await waitForCondition(() => hFail.getToasts().some((t) => t.text.includes('离线语音引擎安装失败')));
  assert.equal(hFail.ids['tm-tts-status'].textContent, '安装中…', 'failed stale refreshEngineStatus must not clobber active 安装中… badge');

  releaseNextPoll();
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
              engine: { available: true, builtinPdf: true, path: '', tts: { available: true, path: 'edge-tts.exe' } },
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
