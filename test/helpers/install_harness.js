'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const http = require('node:http');
const vm = require('node:vm');
const { loadRendererIntoSandbox } = require('./load_renderer');
const {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  makeFakeChild: baseMakeFakeChild,
  MockElement,
  createLocalStorage,
  createLightbox,
  createQueryInDoc,
} = require('./mock_dom');

const TRANSLATOR_PATH = require.resolve('../../src/translator');
const SERVER_PATH = path.join(ROOT_DIR, 'src', 'server', 'index.js');

function ensureFile(filePath, content = 'stub') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}


const makeFakeChild = () => baseMakeFakeChild(90000);

async function waitForJobDone(translator, jobId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = translator.getJob(jobId);
    if (job && job.status !== 'running') return job;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for install job ' + jobId);
}

function uvToolBin(appData, tool, baseName) {
  const isWin = process.platform === 'win32';
  return path.join(appData, 'uv', 'tools', tool, isWin ? 'Scripts' : 'bin', isWin ? baseName + '.exe' : baseName);
}

function localBin(userProfile, baseName) {
  const isWin = process.platform === 'win32';
  return path.join(userProfile, '.local', 'bin', isWin ? baseName + '.exe' : baseName);
}

function isWhichCmd(file) {
  const fl = String(file || '').toLowerCase();
  return fl.includes('where') || fl === 'which' || fl.endsWith('/which') || fl.endsWith('\\which');
}

function isPythonBin(cmd) {
  const cl = String(cmd || '').toLowerCase();
  return cl.endsWith('python.exe') || cl.endsWith('/python') || cl.endsWith('\\python') || cl.endsWith('/python3') || cl.endsWith('\\python3') || cl === 'python' || cl === 'python3';
}

async function withIsolatedTranslator(options, fn) {
  const opts = typeof options === 'function' ? {} : options || {};
  const callback = typeof options === 'function' ? options : fn;

  const tmpRoot = makeTempDir('fp-install-unit-');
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

  let uvPath = '';
  if (opts.withUv !== false) {
    uvPath = ensureFile(localBin(userProfile, 'uv'), 'fake-uv');
  }

  const origExecFileSync = cp.execFileSync;
  const origSpawn = cp.spawn;

  // 隔离 where.exe / which，避免命中宿主机真实安装的 uv / edge-tts
  cp.execFileSync = function patchedExecFileSync(file, args) {
    if (isWhichCmd(file)) {
      const target = String((args && args[0]) || '').toLowerCase();
      if (target === 'uv' && uvPath && fs.existsSync(uvPath)) return uvPath + '\n';
      const err = new Error('INFO: Could not find files for the given pattern(s).');
      err.status = 1;
      throw err;
    }
    return origExecFileSync.apply(this, arguments);
  };

  const spawned = [];
  const workerSpawns = [];
  cp.spawn = function patchedSpawn(cmd, args, spawnOpts) {
    const cmdLower = String(cmd).toLowerCase();
    if (cmdLower.includes('taskkill')) {
      const tk = makeFakeChild();
      process.nextTick(() => {
        tk.exitCode = 0;
        tk.emit('close', 0);
      });
      return tk;
    }
    if (
      isPythonBin(cmd) &&
      Array.isArray(args) &&
      args[0] === '-u' &&
      args[1] === '-c'
    ) {
      workerSpawns.push({ cmd, args: args.slice() });
      const workerChild = makeFakeChild();
      process.nextTick(() => {
        workerChild.stdout.write(JSON.stringify({ type: 'ready' }) + '\n');
      });
      return workerChild;
    }
    spawned.push({ cmd, args: Array.isArray(args) ? args.slice() : [], opts: spawnOpts });
    if (typeof opts.onSpawn === 'function') {
      return opts.onSpawn(cmd, args || [], {
        tmpRoot,
        localAppData,
        appData,
        userProfile,
        uvPath,
        makeFakeChild,
        ensureFile,
      });
    }
    const child = makeFakeChild();
    process.nextTick(() => {
      child.exitCode = 0;
      child.emit('close', 0);
    });
    return child;
  };

  delete require.cache[TRANSLATOR_PATH];
  const translator = require(TRANSLATOR_PATH);

  try {
    await callback({
      translator,
      tmpRoot,
      localAppData,
      appData,
      userProfile,
      uvPath,
      spawned,
      workerSpawns,
      ensureFile,
      makeFakeChild,
    });
  } finally {
    try {
      translator.killAllChildren();
    } catch (_) {}
    cp.spawn = origSpawn;
    cp.execFileSync = origExecFileSync;
    delete require.cache[TRANSLATOR_PATH];
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmrf(tmpRoot);
  }
}

function httpJsonRequest(port, token, method, urlPath, rawBody) {
  return new Promise((resolve, reject) => {
    const headers = {
      'x-reader-token': token,
    };
    let payload = null;
    if (rawBody !== undefined && rawBody !== null) {
      payload = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload, 'utf8');
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, text, json });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function withServerHarness(options, fn) {
  const opts = options || {};
  const tmpRoot = makeTempDir('fp-install-http-');
  const localAppData = path.join(tmpRoot, 'local');
  const appData = path.join(tmpRoot, 'roaming');
  const userProfile = path.join(tmpRoot, 'home');
  const pathDir = path.join(tmpRoot, 'bin');
  const docsDir = path.join(tmpRoot, 'docs');
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(userProfile, { recursive: true });
  fs.mkdirSync(pathDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, 'hello.md'), '# Hello\n', 'utf8');

  let uvPath = '';
  if (opts.withUv !== false) {
    uvPath = ensureFile(localBin(userProfile, 'uv'), 'fake-uv');
  }

  const token = 'test-install-token-2026';
  const scenario = opts.scenario || 'default';
  const harnessPath = path.join(tmpRoot, 'server_harness.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `const cp = require('node:child_process');`,
      `const fs = require('node:fs');`,
      `const path = require('node:path');`,
      `const { EventEmitter } = require('node:events');`,
      `const { PassThrough } = require('node:stream');`,
      `const uvPath = ${JSON.stringify(uvPath)};`,
      `const appData = ${JSON.stringify(appData)};`,
      `const scenario = ${JSON.stringify(scenario)};`,
      `const isWin = process.platform === 'win32';`,
      `function uvBin(tool, name) { return path.join(appData, 'uv', 'tools', tool, isWin ? 'Scripts' : 'bin', isWin ? name + '.exe' : name); }`,
      `function ensureFile(p) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'stub', 'utf8'); return p; }`,
      `function fakeChild() {`,
      `  const c = new EventEmitter();`,
      `  c.pid = 95000 + Math.floor(Math.random() * 4000);`,
      `  c.killed = false;`,
      `  c.exitCode = null;`,
      `  c.stdin = new PassThrough();`,
      `  c.stdout = new PassThrough();`,
      `  c.stderr = new PassThrough();`,
      `  c.kill = () => { c.killed = true; return true; };`,
      `  return c;`,
      `}`,
      `const origExecFileSync = cp.execFileSync;`,
      `cp.execFileSync = function (file, args) {`,
      `  const fl = String(file || '').toLowerCase();`,
      `  if (fl.includes('where') || fl === 'which' || fl.endsWith('/which')) {`,
      `    const t = String((args && args[0]) || '').toLowerCase();`,
      `    if (t === 'uv' && uvPath && fs.existsSync(uvPath)) return uvPath + '\\n';`,
      `    const err = new Error('not found'); err.status = 1; throw err;`,
      `  }`,
      `  return origExecFileSync.apply(this, arguments);`,
      `};`,
      `cp.spawn = function (cmd, args) {`,
      `  const cmdLower = String(cmd).toLowerCase();`,
      `  const a = Array.isArray(args) ? args : [];`,
      `  if (cmdLower.includes('taskkill')) {`,
      `    const tk = fakeChild(); process.nextTick(() => { tk.exitCode = 0; tk.emit('close', 0); }); return tk;`,
      `  }`,
      `  if ((cmdLower.endsWith('python.exe') || cmdLower.endsWith('/python') || cmdLower.endsWith('/python3')) && a[0] === '-u' && a[1] === '-c') {`,
      `    const wc = fakeChild(); process.nextTick(() => wc.stdout.write('{"type":"ready"}\\n')); return wc;`,
      `  }`,
      `  const c = fakeChild();`,
      `  const delay = scenario === 'slow-edge' && a.includes('edge-tts') ? 350 : 20;`,
      `  setTimeout(() => {`,
      `    if (a.includes('edge-tts')) {`,
      `      if (scenario === 'edge-fail') {`,
      `        c.stderr.write('simulated edge-tts failure\\n');`,
      `        c.exitCode = 1; c.emit('close', 1); return;`,
      `      }`,
      `      ensureFile(uvBin('edge-tts', 'edge-tts'));`,
      `      ensureFile(uvBin('edge-tts', 'python'));`,
      `    }`,
      `    c.exitCode = 0; c.emit('close', 0);`,
      `  }, delay);`,
      `  return c;`,
      `};`,
      `process.argv.push('--token=${token}', '--no-open');`,
      `const server = require(${JSON.stringify(SERVER_PATH)});`,
      `server.start({ port: 0, root: ${JSON.stringify(docsDir)}, openBrowser: false }).then((p) => {`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p, token: server.getToken() }) + '\\n');`,
      `});`,
      `process.stdin.setEncoding('utf8');`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 50); } });`,
    ].join('\n'),
    'utf8'
  );

  const srv = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      LOCALAPPDATA: localAppData,
      APPDATA: appData,
      XDG_DATA_HOME: localAppData,
      UV_TOOL_DIR: path.join(appData, 'uv', 'tools'),
      USERPROFILE: userProfile,
      HOME: userProfile,
      PATH: pathDir,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  srv.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  try {
    const info = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 10000);
      srv.stdout.on('data', (d) => {
        buf += d.toString();
        const line = buf.split(/\r?\n/).find((l) => l.includes('"ready":true'));
        if (line) {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        }
      });
      srv.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('server exited early code=' + code + ' stderr=' + stderr));
      });
    });

    assert.ok(Number.isInteger(info.port) && info.port > 0, 'ephemeral port:0 must bind >0 port');
    await fn({ port: info.port, token: info.token });
  } finally {
    try {
      srv.stdin.write('shutdown\n');
    } catch (_) {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          srv.kill();
        } catch (_) {}
        resolve();
      }, 1500);
      srv.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rmrf(tmpRoot);
  }
}

async function pollHttpJob(port, token, jobId, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await httpJsonRequest(
      port,
      token,
      'GET',
      '/api/engine/status?id=' + encodeURIComponent(jobId)
    );
    assert.equal(res.status, 200);
    if (res.json && res.json.job && res.json.job.status !== 'running') {
      return res.json.job;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('HTTP job poll timeout for ' + jobId);
}

function createModalDomHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');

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
    'tts-rate': new MockElement('SELECT', 'tts-rate'),
    'trans-modal': new MockElement('DIV', 'trans-modal'),
    'tm-service': new MockElement('SELECT', 'tm-service'),
    'tm-base': new MockElement('INPUT', 'tm-base'),
    'tm-key': new MockElement('INPUT', 'tm-key'),
    'tm-key-state': new MockElement('SPAN', 'tm-key-state'),
    'tm-key-clear': new MockElement('BUTTON', 'tm-key-clear'),
    'tm-model': new MockElement('INPUT', 'tm-model'),
    'tm-src-lang': new MockElement('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockElement('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockElement('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockElement('SELECT', 'tm-voice-zh'),
    'tm-datadir': new MockElement('CODE', 'tm-datadir'),
    'tm-engine-status': new MockElement('SPAN', 'tm-engine-status'),
    'tm-tts-status': new MockElement('SPAN', 'tm-tts-status'),
    'tm-local-tts-status': new MockElement('SPAN', 'tm-local-tts-status'),
    'tm-engine-path': new MockElement('SPAN', 'tm-engine-path'),
    'tm-log': new MockElement('PRE', 'tm-log'),
    'tm-install-tts': new MockElement('BUTTON', 'tm-install-tts'),
    'tm-install-local-tts': new MockElement('BUTTON', 'tm-install-local-tts'),
    'tm-save': new MockElement('BUTTON', 'tm-save'),
  };
  fixedIds['trans-modal'].hidden = true;
  fixedIds['tm-log'].hidden = true;
  fixedIds.progress.appendChild(new MockElement('I'));
  fixedIds.lightbox = createLightbox();
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const queryInDoc = createQueryInDoc(rootDoc);

  const postCalls = [];
  const getCalls = [];
  const engineState = {
    available: true,
    builtinPdf: true,
    path: '',
    tts: {
      available: !!o.ttsAvailable,
      path: o.ttsPath || '',
      local: {
        available: !!o.localTtsAvailable,
        modelDir: o.localTtsModelDir || '',
      },
    },
  };

  const sandbox = {
    console,
    // Compress only the 1500ms install poll timer so toast() 2400/2800ms timers stay intact
    setTimeout: (fn, ms, ...args) => setTimeout(fn, ms === 1500 ? 15 : ms, ...args),
    clearTimeout,
    URL,
    TextDecoder,
    Uint8Array,
    performance: { now: () => Date.now() },
    localStorage: createLocalStorage(),
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: {
        scrollHeight: 1000,
        clientHeight: 800,
        style: { setProperty() {} },
      },
      querySelector: (sel) => queryInDoc(sel),
      querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockElement(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: () => {},
    },
    fetch: async (url, init) => {
      const u = new URL(String(url));
      const method = (init && init.method) || 'GET';
      const bodyObj = init && init.body ? JSON.parse(init.body) : null;
      if (method === 'POST') postCalls.push({ pathname: u.pathname, body: bodyObj });
      else getCalls.push(u.pathname + u.search);

      if (typeof o.onFetch === 'function') {
        const custom = await o.onFetch({ pathname: u.pathname, searchParams: u.searchParams, method, body: bodyObj, engineState });
        if (custom) return custom;
      }

      if (u.pathname === '/api/config') {
        return { ok: true, status: 200, json: async () => ({ defaultRoot: ROOT_DIR, defaultFile: '' }) };
      }
      if (u.pathname === '/api/translate/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            engine: {
              available: true,
              builtinPdf: true,
              path: '',
              tts: {
                available: engineState.tts.available,
                path: engineState.tts.path,
                local: {
                  available: engineState.tts.local.available,
                  modelDir: engineState.tts.local.modelDir,
                },
              },
            },
            config: { service: 'bing', sourceLang: 'auto', targetLang: 'zh-CN', openai: {}, tts: {} },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    Audio: function MockAudio() {
      return {
        preload: '',
        play: () => Promise.reject(new Error('no audio')),
        pause: () => {},
      };
    },
  };

  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.DOMPurify = { sanitize: (html) => html };

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);

  function getToasts() {
    return fixedIds.toast.childNodes.map((n) => ({
      text: n.textContent,
      className: n.className,
    }));
  }

  return { sandbox, ids: fixedIds, postCalls, getCalls, engineState, getToasts };
}

async function waitForCondition(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

module.exports = {
  ROOT_DIR,
  TRANSLATOR_PATH,
  SERVER_PATH,
  makeTempDir,
  rmrf,
  ensureFile,
  uvToolBin,
  localBin,
  makeFakeChild,
  waitForJobDone,
  withIsolatedTranslator,
  httpJsonRequest,
  withServerHarness,
  pollHttpJob,
  createModalDomHarness,
  waitForCondition,
};
