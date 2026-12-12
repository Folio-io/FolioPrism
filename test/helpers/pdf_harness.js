'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const vm = require('node:vm');
const { loadRendererIntoSandbox } = require('./load_renderer');
const {
  ROOT_DIR,
  parseAttrMap,
  decodeBasicEntities,
  MockElement,
  makeFakeChild,
  createLocalStorage,
  createLightbox,
  createQueryInDoc,
  createFakeAudioClass,
  jsonRes,
} = require('./mock_dom');

const TRANSLATOR_MOD_PATH = require.resolve('../../src/translator');
const translator = require('../../src/translator');

function createPdfDomHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const cssVars = {};
  const postCalls = [];
  const getCalls = [];

  const rootDoc = new MockElement('HTML');
  const body = new MockElement('BODY');
  rootDoc.appendChild(body);
  const fixedIds = {
    content: new MockElement('ARTICLE', 'content'),
    toc: new MockElement('NAV', 'toc'),
    crumb: new MockElement('SPAN', 'crumb'),
    toast: new MockElement('DIV', 'toast'),
    progress: new MockElement('DIV', 'progress'),
    continue: new MockElement('DIV', 'continue'),
    'btn-bilingual': new MockElement('BUTTON', 'btn-bilingual'),
    'tm-service': new MockElement('SELECT', 'tm-service'),
    'tm-base': new MockElement('INPUT', 'tm-base'),
    'tm-key': new MockElement('INPUT', 'tm-key'),
    'tm-model': new MockElement('INPUT', 'tm-model'),
    'tm-src-lang': new MockElement('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockElement('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockElement('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockElement('SELECT', 'tm-voice-zh'),
    'tm-save': new MockElement('BUTTON', 'tm-save'),
    'tm-install': new MockElement('BUTTON', 'tm-install'),
    'trans-modal': new MockElement('DIV', 'trans-modal'),
  };
  fixedIds.progress.appendChild(new MockElement('I'));
  fixedIds.lightbox = createLightbox();
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const queryInDoc = createQueryInDoc(rootDoc);

  let currentOutput = o.initialOutput || null;
  let jobSeq = 0;

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    TextDecoder,
    Uint8Array,
    localStorage: createLocalStorage(),
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: {
        scrollHeight: 1000,
        clientHeight: 800,
        style: {
          setProperty(k, v) { cssVars[k] = v; },
        },
      },
      querySelector: (sel) => queryInDoc(sel),
      querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockElement(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: () => {},
    },
    readerNative: o.systemTextScale != null
      ? { isElectron: true, systemTextScale: async () => o.systemTextScale }
      : undefined,
    fetch: async (url, init) => {
      const u = new URL(String(url));
      const method = (init && init.method) || 'GET';
      const bodyObj = init && init.body ? JSON.parse(init.body) : null;
      if (method === 'POST') postCalls.push({ pathname: u.pathname, body: bodyObj });
      else getCalls.push(u.pathname + u.search);

      if (u.pathname === '/api/config') {
        return { ok: true, status: 200, json: async () => ({ defaultRoot: ROOT_DIR, defaultFile: '' }) };
      }
      if (u.pathname === '/api/translate/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            engine: { available: true, tts: { available: false } },
            config: { service: 'bing', sourceLang: 'auto', targetLang: 'zh-CN', openai: {}, tts: {} },
          }),
        };
      }
      if (u.pathname === '/api/pdf-translate/current') {
        return { ok: true, status: 200, json: async () => ({ job: null, output: currentOutput }) };
      }
      if (u.pathname === '/api/pdf-translate' && method === 'POST') {
        const id = 'job-' + (++jobSeq);
        const out = { dual: '/api/pdf-result?key=abcd1234&kind=dual', mono: '/api/pdf-result?key=abcd1234&kind=mono' };
        currentOutput = out;
        if (!bodyObj.force && o.cachedOnFirst) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ job: { id, status: 'done', progress: 100, log: ['cached'] }, output: out, cached: true }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id, status: 'running', progress: 0, log: [] }, output: out }),
        };
      }
      if (u.pathname === '/api/pdf-translate/status') {
        const id = u.searchParams.get('id');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: { id, status: 'done', progress: 100, log: ['done'] },
            output: currentOutput,
          }),
        };
      }
      if (u.pathname === '/api/read') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ path: u.searchParams.get('path'), text: 'hello', size: 5, encoding: 'utf-8' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.DOMPurify = { sanitize: (html) => html };

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);

  return { sandbox, body, content: fixedIds.content, cssVars, postCalls, getCalls };
}


function createPdfFlowHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const translateCalls = [];
  const pdfPagesCalls = [];
  const pdfTextCalls = [];
  const audioInstances = [];
  const FakeAudio = createFakeAudioClass(audioInstances);

  const rootDoc = new MockElement('HTML');
  const body = new MockElement('BODY');
  rootDoc.appendChild(body);
  const fixedIds = {
    content: new MockElement('ARTICLE', 'content'),
    toc: new MockElement('NAV', 'toc'),
    crumb: new MockElement('SPAN', 'crumb'),
    toast: new MockElement('DIV', 'toast'),
    progress: new MockElement('DIV', 'progress'),
    continue: new MockElement('DIV', 'continue'),
    'btn-bilingual': new MockElement('BUTTON', 'btn-bilingual'),
    'btn-read': new MockElement('BUTTON', 'btn-read'),
    'tts-bar': new MockElement('DIV', 'tts-bar'),
    'tts-caption': new MockElement('SPAN', 'tts-caption'),
    'tts-count': new MockElement('SPAN', 'tts-count'),
    'tts-play': new MockElement('BUTTON', 'tts-play'),
    'tts-prev': new MockElement('BUTTON', 'tts-prev'),
    'tts-next': new MockElement('BUTTON', 'tts-next'),
    'tts-stop': new MockElement('BUTTON', 'tts-stop'),
    'tts-rate': new MockElement('SELECT', 'tts-rate'),
    'tm-service': new MockElement('SELECT', 'tm-service'),
    'tm-base': new MockElement('INPUT', 'tm-base'),
    'tm-key': new MockElement('INPUT', 'tm-key'),
    'tm-model': new MockElement('INPUT', 'tm-model'),
    'tm-src-lang': new MockElement('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockElement('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockElement('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockElement('SELECT', 'tm-voice-zh'),
    'tm-save': new MockElement('BUTTON', 'tm-save'),
    'tm-install': new MockElement('BUTTON', 'tm-install'),
    'trans-modal': new MockElement('DIV', 'trans-modal'),
  };
  fixedIds['tts-bar'].hidden = true;
  fixedIds['trans-modal'].hidden = true;
  fixedIds.progress.appendChild(new MockElement('I'));
  fixedIds.lightbox = createLightbox();
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const queryInDoc = createQueryInDoc(rootDoc);

  const pagesPayload = o.pages || [];
  const translateMap = o.translateMap || {};

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    Uint8Array,
    AbortController,
    performance: { now: () => Date.now() },
    localStorage: createLocalStorage(),
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    Audio: FakeAudio,
    SpeechSynthesisUtterance: function (text) { this.text = text; this.lang = ''; this.rate = 1; },
    speechSynthesis: { getVoices: () => [], speak() {}, cancel() {}, pause() {}, resume() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: { scrollHeight: 1000, clientHeight: 800, style: { setProperty() {} } },
      querySelector: (s) => queryInDoc(s),
      querySelectorAll: (s) => rootDoc.querySelectorAll(s),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockElement(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: () => {},
    },
    fetch: async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === '/api/config') return jsonRes({ defaultRoot: ROOT_DIR, defaultFile: '' });
      if (u.pathname === '/api/translate/status') {
        return jsonRes({
          engine: { available: true, tts: { available: true } },
          config: {
            service: 'bing',
            sourceLang: 'auto',
            targetLang: 'zh-CN',
            openai: {},
            tts: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
          },
        });
      }
      if (u.pathname === '/api/pdf-translate/current') return jsonRes({ job: null, output: null });
      if (u.pathname === '/api/raw') {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
        };
      }
      if (u.pathname === '/api/pdf-pages') {
        pdfPagesCalls.push(u.searchParams.get('path'));
        if (o.failBackendPdfExtract) {
          return jsonRes({ error: '需要先安装 PDF 引擎', code: 'engine-missing' }, 409);
        }
        return jsonRes({ path: u.searchParams.get('path'), pageCount: pagesPayload.length, pages: pagesPayload, lang: 'en', mtime: 1 });
      }
      if (u.pathname === '/api/pdf-text') {
        pdfTextCalls.push(u.searchParams.get('path'));
        if (o.failBackendPdfExtract) {
          return jsonRes({ error: '需要先安装 PDF 引擎', code: 'engine-missing' }, 409);
        }
        return jsonRes({ path: u.searchParams.get('path'), pages: [], lang: 'en', mtime: 1 });
      }
      if (u.pathname === '/api/translate') {
        const bodyReq = JSON.parse((init && init.body) || '{}');
        const texts = bodyReq.texts || [];
        translateCalls.push(texts.slice());
        const translations = texts.map((t) =>
          Object.prototype.hasOwnProperty.call(translateMap, t) ? translateMap[t] : '译：' + t
        );
        return jsonRes({ translations });
      }
      return jsonRes({});
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.DOMPurify = { sanitize: (h) => h };
  if (o.pdfjsLib) sandbox.pdfjsLib = o.pdfjsLib;

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  if (o.withPdfLayout) {
    const layoutCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'pdf_layout.js'), 'utf8');
    vm.runInNewContext(layoutCode, sandbox, { filename: 'src/shared/pdf_layout.js' });
  }
  loadRendererIntoSandbox(sandbox);
  return { sandbox, content: fixedIds.content, btnBilingual: fixedIds['btn-bilingual'], translateCalls, pdfPagesCalls, pdfTextCalls, audioInstances };
}


const makePdfFakeChild = () => makeFakeChild(80000);

async function withIsolatedPdfTranslator(opts, fn) {
  const o = opts || {};
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pdf-unit-'));
  const localAppData = path.join(tmpRoot, 'local');
  const appData = path.join(tmpRoot, 'roaming');
  const userProfile = path.join(tmpRoot, 'home');
  const pathDir = path.join(tmpRoot, 'bin');
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(userProfile, { recursive: true });
  fs.mkdirSync(pathDir, { recursive: true });

  const prevEnv = {
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    UV_TOOL_DIR: process.env.UV_TOOL_DIR,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    PATH: process.env.PATH,
  };
  process.env.LOCALAPPDATA = localAppData;
  process.env.APPDATA = appData;
  process.env.XDG_DATA_HOME = localAppData;
  process.env.UV_TOOL_DIR = path.join(appData, 'uv', 'tools');
  process.env.USERPROFILE = userProfile;
  process.env.HOME = userProfile;
  process.env.PATH = pathDir;

  const origExecFileSync = cp.execFileSync;
  const origExecFile = cp.execFile;
  const origSpawn = cp.spawn;

  cp.execFileSync = function (file) {
    const fl = String(file || '').toLowerCase();
    if (fl.includes('where') || fl === 'which' || fl.endsWith('/which') || fl.endsWith('\\which')) {
      const err = new Error('not found');
      err.status = 1;
      throw err;
    }
    return origExecFileSync.apply(this, arguments);
  };

  const execFileCalls = [];
  if (typeof o.onExecFile === 'function') {
    cp.execFile = function (file, args, execOpts, cb) {
      execFileCalls.push({ file, args: Array.isArray(args) ? args.slice() : [] });
      return o.onExecFile(file, args, execOpts, cb);
    };
  }

  const spawnCalls = [];
  if (typeof o.onSpawn === 'function') {
    cp.spawn = function (cmd, args, spawnOpts) {
      const cmdLower = String(cmd).toLowerCase();
      if (cmdLower.includes('taskkill')) {
        const tk = makePdfFakeChild();
        process.nextTick(() => {
          tk.exitCode = 0;
          tk.emit('close', 0);
        });
        return tk;
      }
      spawnCalls.push({ cmd, args: Array.isArray(args) ? args.slice() : [], opts: spawnOpts });
      return o.onSpawn(cmd, args || [], spawnOpts, { tmpRoot, makePdfFakeChild });
    };
  }

  if (o.preConfig) {
    const cfgDir = path.join(localAppData, 'folioprism');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify(o.preConfig(tmpRoot)), 'utf8');
  }

  delete require.cache[TRANSLATOR_MOD_PATH];
  const isolatedTranslator = require(TRANSLATOR_MOD_PATH);

  try {
    await fn({
      translator: isolatedTranslator,
      tmpRoot,
      appData,
      localAppData,
      execFileCalls,
      spawnCalls,
      makePdfFakeChild,
    });
  } finally {
    try {
      isolatedTranslator.killAllChildren();
    } catch (_) {}
    cp.spawn = origSpawn;
    cp.execFile = origExecFile;
    cp.execFileSync = origExecFileSync;
    delete require.cache[TRANSLATOR_MOD_PATH];
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {}
  }
}

function findSystemPython() {
  const candidates = process.platform === 'win32'
    ? [translator.findPdf2zhPython(), translator.findEdgeTtsPython(), 'python', 'python3']
    : [translator.findPdf2zhPython(), translator.findEdgeTtsPython(), 'python3', 'python'];
  for (const cand of candidates) {
    if (!cand) continue;
    const probe = cp.spawnSync(cand, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (!probe.error && probe.status === 0) return cand;
  }
  return '';
}

async function pollPdfTranslateDone(iso, jobId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = iso.getJob(jobId);
    if (job && job.status !== 'running') {
      const output = job.meta && job.meta.key ? iso.outputUrls(job.meta.key) : null;
      return { job, output };
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for PDF job ' + jobId);
}

module.exports = {
  ROOT_DIR,
  TRANSLATOR_MOD_PATH,
  parseAttrMap,
  decodeBasicEntities,
  createPdfDomHarness,
  createPdfFlowHarness,
  makePdfFakeChild,
  withIsolatedPdfTranslator,
  findSystemPython,
  pollPdfTranslateDone,
};
