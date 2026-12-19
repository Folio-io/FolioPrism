'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const http = require('node:http');
const { analyzeRendererGraph } = require('./helpers/load_renderer');
const {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  createDomHarness,
} = require('./helpers/render_harness');

/* ------------------------------------------------------------------ */
/* 4. P0-1 ~ P0-4 安全加固回归与单元测试                                */
/* ------------------------------------------------------------------ */

test('P0-1: Electron main BrowserWindow enables sandbox: true and preload uses no Node APIs', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'main', 'index.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'preload', 'index.js'), 'utf8');

  assert.match(mainSrc, /contextIsolation:\s*true/, 'main must set contextIsolation: true');
  assert.match(mainSrc, /nodeIntegration:\s*false/, 'main must set nodeIntegration: false');
  assert.match(mainSrc, /sandbox:\s*true/, 'main must explicitly enable sandbox: true');

  const reqMatches = Array.from(preloadSrc.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g), (m) => m[1]);
  assert.deepStrictEqual(reqMatches, ['electron'], 'preload must only require("electron") with no Node modules');

  assert.match(mainSrc, /titleBarStyle\s*[:=]\s*['"]hidden['"]/, 'main must enable hidden titlebar on win/linux');
  assert.match(mainSrc, /titleBarStyle\s*[:=]\s*['"]hiddenInset['"]/, 'main must enable hiddenInset titlebar on macOS');
  assert.match(mainSrc, /titleBarOverlay/, 'main must configure titleBarOverlay');
  assert.match(mainSrc, /autoHideMenuBar\s*[:=]\s*true/, 'main must hide native menu bar on win/linux');
  assert.match(mainSrc, /reader:popup-app-menu/, 'main must register reader:popup-app-menu IPC');
  assert.match(mainSrc, /reader:set-titlebar-theme/, 'main must register reader:set-titlebar-theme IPC');
  assert.match(preloadSrc, /popupAppMenu:/, 'preload must expose popupAppMenu');
  assert.match(preloadSrc, /setTitleBarTheme:/, 'preload must expose setTitleBarTheme');
});

test('P0-3: translator apiKey encrypts via safeStorage adapter, auto-migrates legacy plaintext, and handles Web fallback safely', () => {
  const tmpRoot = makeTempDir('fp-key-sec-');
  const tmpLocal = path.join(tmpRoot, 'localapp');
  const appDir = path.join(tmpLocal, 'folioprism');
  const cfgPath = path.join(appDir, 'config.json');
  fs.mkdirSync(appDir, { recursive: true });

  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  const translatorPath = require.resolve('../src/translator');
  const mainMod = require('../src/main');

  // Verify createElectronSecretStore rejects Linux basic_text fallback and accepts real backends
  const basicStore = mainMod.createElectronSecretStore(
    {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'basic_text',
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    },
    'linux'
  );
  assert.equal(basicStore.isAvailable(), false, 'Linux basic_text fallback must not be treated as real encryption');

  const dpapiStore = mainMod.createElectronSecretStore(
    {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'dpapi',
      encryptString: (s) => Buffer.from('DPAPI::' + s, 'utf8'),
      decryptString: (b) => {
        const str = b.toString('utf8');
        if (!str.startsWith('DPAPI::')) throw new Error('DPAPI decrypt failed');
        return str.slice('DPAPI::'.length);
      },
    },
    'win32'
  );
  assert.equal(dpapiStore.isAvailable(), true);
  assert.equal(dpapiStore.decrypt(dpapiStore.encrypt('sk-roundtrip')), 'sk-roundtrip');

  function loadFreshTranslator() {
    delete require.cache[translatorPath];
    return require('../src/translator');
  }

  try {
    process.env.LOCALAPPDATA = tmpLocal;
    process.env.XDG_DATA_HOME = tmpLocal;

    // 1) Legacy plaintext config.json auto-migrates to encrypted storage on Desktop startup
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ service: 'openai', openai: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-legacy-plain-999', model: 'deepseek-chat' } }, null, 2),
      'utf8'
    );
    let tr = loadFreshTranslator();
    const mig = tr.configureSecretStore(dpapiStore);
    assert.equal(mig.migrated, true, 'legacy plaintext apiKey should auto-migrate');
    assert.equal(mig.keyStorage, 'encrypted');
    assert.equal(tr.publicConfig().openai.hasKey, true);
    assert.equal(tr.publicConfig().openai.keyStorage, 'encrypted');
    assert.equal(tr.publicConfig().openai.encryptionAvailable, true);

    let diskRaw = fs.readFileSync(cfgPath, 'utf8');
    assert.equal(diskRaw.includes('sk-legacy-plain-999'), false, 'plaintext key must never remain on disk after migration');
    let diskJson = JSON.parse(diskRaw);
    assert.equal(diskJson.openai.apiKey, '');
    assert.ok(diskJson.openai.apiKeyEncrypted, 'disk config must store apiKeyEncrypted');
    assert.equal(diskJson.openai.apiKeyEncoding, 'safeStorage-v1');

    // 2) Restart in Desktop mode: decrypts ciphertext and saves a new encrypted key
    tr = loadFreshTranslator();
    tr.configureSecretStore(dpapiStore);
    assert.equal(tr.publicConfig().openai.hasKey, true);
    assert.equal(tr.publicConfig().openai.keyStorage, 'encrypted');

    tr.updateConfig({ openai: { apiKey: 'sk-desktop-updated-777' } });
    diskRaw = fs.readFileSync(cfgPath, 'utf8');
    assert.equal(diskRaw.includes('sk-desktop-updated-777'), false, 'updated desktop key must not be stored in plaintext');
    const savedEnc = JSON.parse(diskRaw).openai.apiKeyEncrypted;
    assert.equal(dpapiStore.decrypt(savedEnc), 'sk-desktop-updated-777');

    // 3) Pure Web mode (no secretStore): reports locked and preserves desktop ciphertext when updating other settings
    tr = loadFreshTranslator();
    assert.equal(tr.publicConfig().openai.hasKey, false);
    assert.equal(tr.publicConfig().openai.keyStorage, 'locked');
    assert.equal(tr.publicConfig().openai.encryptionAvailable, false);
    tr.updateConfig({ targetLang: 'en' });
    diskJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(diskJson.targetLang, 'en');
    assert.equal(diskJson.openai.apiKeyEncrypted, savedEnc, 'pure Web config save must preserve desktop ciphertext');

    // 4) Unreadable ciphertext in Desktop mode (e.g. copied from another user) degrades safely without crashing
    const wrongStore = mainMod.createElectronSecretStore(
      {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from('OTHER::' + s, 'utf8'),
        decryptString: () => { throw new Error('bad key'); },
      },
      'win32'
    );
    tr = loadFreshTranslator();
    tr.configureSecretStore(wrongStore);
    assert.equal(tr.publicConfig().openai.hasKey, false);
    assert.equal(tr.publicConfig().openai.keyStorage, 'unreadable');

    // 5) Pure Web mode explicitly saving a new key falls back to plaintext, and clearing removes both
    tr = loadFreshTranslator();
    tr.updateConfig({ openai: { apiKey: 'sk-web-plain-123' } });
    assert.equal(tr.publicConfig().openai.hasKey, true);
    assert.equal(tr.publicConfig().openai.keyStorage, 'plain');
    diskJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(diskJson.openai.apiKey, 'sk-web-plain-123');
    assert.equal(diskJson.openai.apiKeyEncrypted, undefined);

    tr.updateConfig({ openai: { apiKey: '' } });
    assert.equal(tr.publicConfig().openai.hasKey, false);
    assert.equal(tr.publicConfig().openai.keyStorage, 'none');
    diskJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(diskJson.openai.apiKey, '');
    assert.equal(diskJson.openai.apiKeyEncrypted, undefined);
  } finally {
    delete require.cache[translatorPath];
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmrf(tmpRoot);
  }
});

test('P0-4: basicSanitize blocks XSS bypass vectors, obfuscated URLs, nested templates/styles, and DOM clobbering', async () => {
  const { sandbox } = createDomHarness({ withDomPurify: false });
  await new Promise((r) => setTimeout(r, 20));
  const sanitize = sandbox.__reader.basicSanitize;
  assert.equal(typeof sanitize, 'function', 'basicSanitize must be exposed for testing');

  const cases = [
    {
      name: 'svg onload event & nested script',
      input: '<svg onload="alert(1)"><script>alert(2)</script></svg><p>ok</p>',
      forbid: ['<svg', 'onload', '<script', 'alert('],
      expect: '<p>ok</p>',
    },
    {
      name: 'svg slash attribute bypass',
      input: '<svg/onload=alert(1)></svg>text',
      forbid: ['<svg', 'onload', 'alert('],
      expect: 'text',
    },
    {
      name: 'mathml / mXSS style smuggling',
      input: '<math><mi>x</mi><mtext><table><mglyph><style><!--</style><img src=x onerror=alert(1)></mglyph></table></mtext></math><p>safe</p>',
      forbid: ['<math', '<style', 'onerror', 'alert('],
      expect: '<p>safe</p>',
    },
    {
      name: 'mixed-case & whitespace/control-char obfuscated javascript: URL',
      input: '<a href="  JaVaScRiPt:alert(1)">a</a><a href="java\t\n\rscript:alert(2)">b</a><a href="\u0000javascript:alert(3)">c</a>',
      forbid: ['javascript:', 'href='],
      expect: '<a>a</a><a>b</a><a>c</a>',
    },
    {
      name: 'HTML entity encoded javascript: URL',
      input: '<a href="&#106;&#97;vascript:alert(1)">dec</a><a href="&#x6a;ava&#x09;script:alert(2)">hex</a><a href="java&Tab;script&colon;alert(3)">named</a>',
      forbid: ['javascript:', 'href='],
      expect: '<a>dec</a><a>hex</a><a>named</a>',
    },
    {
      name: 'vbscript:, file:, blob:, and data:text/html URLs',
      input:
        '<a href="vbscript:msgbox(1)">vb</a>' +
        '<a href="file:///C:/Windows/win.ini">f</a>' +
        '<a href="blob:http://127.0.0.1/abc">bl</a>' +
        '<a href="data:text/html,<script>alert(1)</script>">dh</a>' +
        '<img src="data:text/html;base64,PHNjcmlwdD4=" alt="bad">',
      forbid: ['vbscript:', 'file:', 'blob:', 'data:text/html', 'href=', 'src='],
      expect: '<a>vb</a>',
    },
    {
      name: 'data:image/svg+xml blocked on img and data:image/png blocked on a',
      input:
        '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+">' +
        '<a href="data:image/png;base64,iVBORw0KGgo=">pnglink</a>',
      forbid: ['svg+xml', 'href=', 'src='],
      expect: '<a>pnglink</a>',
    },
    {
      name: 'nested template and style blocks dropped entirely',
      input:
        '<template><script>alert(1)</script><img src=x onerror=alert(2)></template>' +
        '<div><template><p>hidden-tpl</p></template><style>body{background:url(javascript:alert(1))}</style><p>visible</p></div>',
      forbid: ['<template', '<style', '<script', 'hidden-tpl', 'javascript:', 'onerror'],
      expect: '<div><p>visible</p></div>',
    },
    {
      name: 'RAWTEXT / RCDATA / legacy dangerous elements dropped',
      input:
        '<xmp><img src=x onerror=alert(1)></xmp>' +
        '<noembed><script>alert(1)</script></noembed>' +
        '<noframes><script>alert(1)</script></noframes>' +
        '<title><img src=x onerror=alert(1)></title>' +
        '<iframe srcdoc="<script>alert(1)</script>"></iframe>' +
        '<object data="javascript:alert(1)"></object>' +
        '<embed src="javascript:alert(1)">' +
        '<base href="https://evil.test/">' +
        '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">' +
        '<link rel="stylesheet" href="https://evil.test/x.css">' +
        '<p>clean</p>',
      forbid: ['<xmp', '<noembed', '<noframes', '<title', '<iframe', '<object', '<embed', '<base', '<meta', '<link', 'onerror', 'alert('],
      expect: '<p>clean</p>',
    },
    {
      name: 'dangerous attributes, cross-tag href/src, and non-whitelisted classes stripped',
      input:
        '<div id="content" name="body" style="position:fixed" class="err-card language-js">' +
        '<a href="https://example.com" src="https://evil.test/a.png" formaction="javascript:alert(1)" xlink:href="javascript:alert(2)" onclick="alert(3)">ok</a>' +
        '<img src="https://example.com/a.png" href="https://evil.test/" srcset="https://evil.test/b.png 2x" onerror="alert(4)" alt="pic">' +
        '</div>',
      forbid: ['id=', 'name=', 'style=', 'err-card', 'formaction', 'xlink:href', 'onclick', 'srcset', 'onerror', 'evil.test'],
      expect: '<div class="language-js"><a href="https://example.com">ok</a><img src="https://example.com/a.png" alt="pic"></div>',
    },
    {
      name: 'safe bitmap data URI, mailto/tel, relative paths, and GFM checkboxes preserved',
      input:
        '<img src="data:image/png;base64,iVBORw0KGgo=" alt="dot">' +
        '<a href="mailto:test@example.com">mail</a>' +
        '<a href="docs/guide.md">rel</a>' +
        '<input type="checkbox" checked><input type="text" value="secret">',
      forbid: ['type="text"', 'secret'],
      expect: 'data:image/png;base64,iVBORw0KGgo=',
    },
  ];

  for (const tc of cases) {
    const out = sanitize(tc.input);
    for (const bad of tc.forbid) {
      assert.equal(
        out.toLowerCase().includes(bad.toLowerCase()),
        false,
        `[${tc.name}] output must not contain ${JSON.stringify(bad)}, got: ${out}`
      );
    }
    if (tc.expect) {
      assert.ok(out.includes(tc.expect), `[${tc.name}] output should preserve ${JSON.stringify(tc.expect)}, got: ${out}`);
    }
  }

  // Non-HTML namespace node & clobbered form element guard
  const nsDoc = new sandbox.DOMParser().parseFromString('<p>keep</p>', 'text/html');
  const foreignEl = sandbox.document.createElement('div');
  foreignEl.namespaceURI = 'http://www.w3.org/2000/svg';
  foreignEl.textContent = 'foreign-payload';
  nsDoc.body.appendChild(foreignEl);
  const origParse = sandbox.DOMParser.prototype.parseFromString;
  sandbox.DOMParser.prototype.parseFromString = () => nsDoc;
  try {
    const nsOut = sanitize('ignored');
    assert.equal(nsOut.includes('foreign-payload'), false, 'non-HTML namespace element must be dropped');
    assert.ok(nsOut.includes('<p>keep</p>'));
  } finally {
    sandbox.DOMParser.prototype.parseFromString = origParse;
  }
});

test('P1-1: all renderer ES modules are acyclic, strictly layered, reachable, and <= 800 lines each', () => {
  const graph = analyzeRendererGraph();
  assert.deepStrictEqual(graph.cycles, [], 'renderer ES module graph must have zero circular dependencies');

  const coreFiles = graph.files.filter((f) => f.startsWith('src/renderer/core/'));
  const rendererFiles = graph.files.filter((f) => f.startsWith('src/renderer/renderers/'));
  const featureFiles = graph.files.filter((f) => f.startsWith('src/renderer/features/'));
  assert.ok(coreFiles.length >= 5, 'expected at least 5 core/ modules, got ' + coreFiles.length);
  assert.ok(rendererFiles.length >= 7, 'expected at least 7 renderers/ modules, got ' + rendererFiles.length);
  assert.ok(featureFiles.length >= 9, 'expected at least 9 features/ modules, got ' + featureFiles.length);
  assert.ok(graph.files.includes('src/renderer/app.js'), 'app.js must be entry point of module graph');

  // Verify no orphaned .js files exist under src/renderer/ (excluding vendor/)
  const walkRendererJs = (dir) => {
    const found = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'vendor') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) found.push(...walkRendererJs(full));
      else if (ent.isFile() && ent.name.endsWith('.js')) {
        found.push(path.relative(ROOT_DIR, full).replace(/\\/g, '/'));
      }
    }
    return found;
  };
  const diskFiles = walkRendererJs(path.join(ROOT_DIR, 'src', 'renderer')).sort();
  const graphFilesSorted = [...graph.files].sort();
  assert.deepStrictEqual(graphFilesSorted, diskFiles, 'every non-vendor JS file under src/renderer/ must be reachable from app.js');

  for (const rel of graph.files) {
    const abs = path.join(ROOT_DIR, rel);
    const lineCount = fs.readFileSync(abs, 'utf8').split(/\r?\n/).length;
    assert.ok(lineCount <= 800, `${rel} must stay <= 800 lines (got ${lineCount})`);

    const deps = graph.edges.get(rel) || [];
    for (const dep of deps) {
      if (rel.startsWith('src/renderer/core/')) {
        assert.ok(
          dep.startsWith('src/renderer/core/'),
          `layer violation: ${rel} must only import core/, found ${dep}`
        );
      } else if (rel.startsWith('src/renderer/renderers/')) {
        assert.ok(
          dep.startsWith('src/renderer/core/') || dep.startsWith('src/renderer/renderers/'),
          `layer violation: ${rel} must not import upper layers, found ${dep}`
        );
      } else if (rel.startsWith('src/renderer/features/')) {
        assert.ok(
          dep.startsWith('src/renderer/core/') ||
            dep.startsWith('src/renderer/renderers/') ||
            dep.startsWith('src/renderer/features/'),
          `layer violation: ${rel} must not import app.js, found ${dep}`
        );
      }
    }
  }
});

test('P1-2: translator modules are acyclic, strictly layered, <= 800 lines, reload-isolated, and python scripts compile cleanly', () => {
  const translatorDir = path.join(ROOT_DIR, 'src', 'translator');
  const pyDir = path.join(translatorDir, 'python');

  const diskJs = fs
    .readdirSync(translatorDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name)
    .sort();

  const BASE_LAYER = new Set(['http.js', 'config.js', 'runtime.js', 'engines_helpers.js', 'tts_worker.js', 'pdf_args.js']);
  const DOMAIN_LAYER = new Set(['engines.js', 'tts.js', 'tts_local.js', 'pdf.js', 'installer.js']);
  const ENTRY = 'index.js';

  // Parse local CommonJS require('./...') edges
  const edges = new Map();
  for (const file of diskJs) {
    const abs = path.join(translatorDir, file);
    const src = fs.readFileSync(abs, 'utf8');
    const lineCount = src.split(/\r?\n/).length;
    assert.ok(lineCount <= 800, `src/translator/${file} must stay <= 800 lines (got ${lineCount})`);

    const deps = [];
    const reqRe = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reqRe.exec(src)) !== null) {
      let dep = m[1].replace(/^\.\//, '');
      if (!dep.endsWith('.js')) dep += '.js';
      deps.push(dep);
    }
    edges.set(file, deps);

    for (const dep of deps) {
      assert.ok(diskJs.includes(dep), `src/translator/${file} requires missing local module ${dep}`);
      if (BASE_LAYER.has(file)) {
        assert.ok(
          BASE_LAYER.has(dep) && dep !== file,
          `layer violation: base module ${file} must not require ${dep}`
        );
      } else if (DOMAIN_LAYER.has(file)) {
        assert.ok(
          BASE_LAYER.has(dep),
          `layer violation: domain module ${file} must only require base layer, found ${dep}`
        );
      } else if (file === ENTRY) {
        assert.ok(dep !== ENTRY, 'index.js must not require itself');
      }
    }
  }

  // Reachability from index.js + DFS cycle detection
  const visited = new Set();
  const stack = new Set();
  const cycles = [];
  const walk = (node, trail) => {
    if (stack.has(node)) {
      cycles.push([...trail, node].join(' -> '));
      return;
    }
    if (visited.has(node)) return;
    visited.add(node);
    stack.add(node);
    for (const dep of edges.get(node) || []) {
      walk(dep, [...trail, node]);
    }
    stack.delete(node);
  };
  walk(ENTRY, []);
  assert.deepStrictEqual(cycles, [], 'src/translator/ must have zero circular dependencies');
  assert.deepStrictEqual(
    Array.from(visited).sort(),
    diskJs,
    'every .js file under src/translator/ must be reachable from index.js'
  );

  // Verify reload isolation when only index.js is evicted from require.cache (plus no exit-listener leak)
  const translatorPath = require.resolve('../src/translator');
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  const tmpA = makeTempDir('fp-p12-reload-a-');
  const tmpB = makeTempDir('fp-p12-reload-b-');
  const exitCountBefore = process.listenerCount('exit');
  try {
    process.env.LOCALAPPDATA = tmpA;
    process.env.XDG_DATA_HOME = tmpA;
    delete require.cache[translatorPath];
    const modA = require('../src/translator');
    assert.equal(modA.APP_DIR, path.join(tmpA, 'folioprism'));

    process.env.LOCALAPPDATA = tmpB;
    process.env.XDG_DATA_HOME = tmpB;
    delete require.cache[translatorPath];
    const modB = require('../src/translator');
    assert.equal(modB.APP_DIR, path.join(tmpB, 'folioprism'));
    assert.equal(Object.keys(modB).length, 41, 'src/translator must preserve all 41 public exports');
    assert.ok(
      process.listenerCount('exit') <= exitCountBefore + 1,
      'reloading src/translator must not accumulate process exit listeners'
    );
  } finally {
    delete require.cache[translatorPath];
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmrf(tmpA);
    rmrf(tmpB);
  }

  // Verify extracted standalone Python scripts exist and pass py_compile cleanly without polluting src/
  const pyFiles = fs
    .readdirSync(pyDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.py'))
    .map((e) => e.name)
    .sort();
  assert.deepStrictEqual(pyFiles, [
    'local_tts_worker.py',
    'pdf2zh_wrapper.py',
    'pdf_pages_extract.py',
  ]);
  for (const pyf of pyFiles) {
    const content = fs.readFileSync(path.join(pyDir, pyf), 'utf8');
    assert.ok(content.trim().length > 100, `python/${pyf} must not be empty`);
  }

  const pyCandidates = process.platform === 'win32' ? ['python3', 'python'] : ['python3', 'python'];
  let pyBin = '';
  for (const cand of pyCandidates) {
    const probe = cp.spawnSync(cand, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (!probe.error && probe.status === 0) {
      pyBin = cand;
      break;
    }
  }
  if (pyBin) {
    const pyCacheDir = makeTempDir('fp-pycache-');
    try {
      const absPyFiles = pyFiles.map((f) => path.join(pyDir, f));
      const res = cp.spawnSync(pyBin, ['-m', 'py_compile', ...absPyFiles], {
        encoding: 'utf8',
        windowsHide: true,
        env: Object.assign({}, process.env, {
          PYTHONPYCACHEPREFIX: pyCacheDir,
          PYTHONUTF8: '1',
        }),
      });
      assert.equal(res.status, 0, 'py_compile failed: ' + (res.stderr || res.stdout));
      assert.equal(
        fs.existsSync(path.join(pyDir, '__pycache__')),
        false,
        'py_compile must not create __pycache__ inside src/translator/python/'
      );
    } finally {
      rmrf(pyCacheDir);
    }
  }
});

test('P1-3: server modules are acyclic, strictly layered, zero third-party deps, reachable, and <= 800 lines', () => {
  const serverDir = path.join(ROOT_DIR, 'src', 'server');
  const walkJs = (dir, relBase) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = relBase ? relBase + '/' + ent.name : ent.name;
      if (ent.isDirectory()) out.push(...walkJs(full, rel));
      else if (ent.isFile() && ent.name.endsWith('.js')) out.push(rel);
    }
    return out;
  };

  const diskJs = walkJs(serverDir, '').sort();
  assert.deepStrictEqual(diskJs, [
    'auth.js',
    'backup.js',
    'db.js',
    'files.js',
    'fingerprint.js',
    'http_utils.js',
    'index.js',
    'routes/annotations.js',
    'routes/companion.js',
    'routes/files.js',
    'routes/state.js',
    'routes/static.js',
    'routes/translate.js',
    'routes/epub.js',
    'routes/vocab.js',
    'rag_bm25.js',
    'routes/search.js',
    'zip.js',
  ].sort());

  const BASE_LAYER = new Set(['http_utils.js', 'auth.js', 'backup.js', 'db.js', 'files.js', 'fingerprint.js', 'zip.js', 'rag_bm25.js']);
  const ROUTE_LAYER = new Set(['routes/static.js', 'routes/files.js', 'routes/translate.js', 'routes/companion.js', 'routes/annotations.js', 'routes/vocab.js', 'routes/state.js', 'routes/epub.js', 'routes/search.js']);
  const edges = new Map();

  for (const rel of diskJs) {
    const abs = path.join(serverDir, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const lineCount = src.split(/\r?\n/).length;
    assert.ok(lineCount <= 800, `src/server/${rel} must stay <= 800 lines (got ${lineCount})`);

    const localDeps = [];
    const reqRe = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reqRe.exec(src)) !== null) {
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      assert.ok(
        spec.startsWith('.'),
        `src/server/${rel} must stay zero third-party npm dependencies, found require(${JSON.stringify(spec)})`
      );
      const resolvedAbs = path.resolve(path.dirname(abs), spec.endsWith('.js') ? spec : spec + '.js');
      const relToServer = path.relative(serverDir, resolvedAbs).replace(/\\/g, '/');
      if (!relToServer.startsWith('..')) {
        localDeps.push(relToServer);
      }
    }
    edges.set(rel, localDeps);

    for (const dep of localDeps) {
      assert.ok(diskJs.includes(dep), `src/server/${rel} requires missing local module ${dep}`);
      if (rel === 'http_utils.js') {
        assert.fail(`http_utils.js must not require other server modules, found ${dep}`);
      } else if (BASE_LAYER.has(rel)) {
        assert.equal(dep, 'http_utils.js', `base module ${rel} may only require http_utils.js, found ${dep}`);
      } else if (ROUTE_LAYER.has(rel)) {
        assert.ok(
          BASE_LAYER.has(dep),
          `route module ${rel} must only require base server modules, found ${dep}`
        );
      } else if (rel === 'index.js') {
        assert.ok(dep !== 'index.js', 'index.js must not require itself');
      }
    }
  }

  const visited = new Set();
  const stack = new Set();
  const cycles = [];
  const walk = (node, trail) => {
    if (stack.has(node)) {
      cycles.push([...trail, node].join(' -> '));
      return;
    }
    if (visited.has(node)) return;
    visited.add(node);
    stack.add(node);
    for (const dep of edges.get(node) || []) {
      walk(dep, [...trail, node]);
    }
    stack.delete(node);
  };
  walk('index.js', []);
  assert.deepStrictEqual(cycles, [], 'src/server/ must have zero circular dependencies');
  assert.deepStrictEqual(
    Array.from(visited).sort(),
    diskJs,
    'every .js file under src/server/ must be reachable from index.js'
  );
});

test('P1-3 security boundaries: host/CSRF/token guards, safeJoin, Range 206/416, raw policy, and ticket isolation', async () => {
  const authMod = require('../src/server/auth');
  const filesMod = require('../src/server/files');

  // 1) Pure auth & URL redaction checks
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1:7788' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost:7788' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '[::1]:7788' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'attacker.com:7788' } }), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1.evil.test' } }), false);

  assert.equal(authMod.isCrossSiteRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'https://evil.test' } }), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'not-a-url' } }), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://127.0.0.1:7788' } }), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: {} }), false);

  assert.equal(
    authMod.redactUrl('/api/tts?token=secret123&text=hello%20world&word=secret'),
    '/api/tts?token=***&text=***&word=***'
  );

  // 2) safeJoin path traversal & sibling-prefix defense
  const baseDir = path.join(ROOT_DIR, 'src', 'renderer');
  assert.ok(filesMod.safeJoin(baseDir, 'core/state.js'));
  assert.equal(filesMod.safeJoin(baseDir, '../server/index.js'), null);
  assert.equal(filesMod.safeJoin(baseDir, '../renderer-evil/app.js'), null);

  // 3) Live HTTP boundary verification against real server
  const tmpRoot = makeTempDir('fp-p13-sec-');
  const sampleHtml = path.join(tmpRoot, 'untrusted.html');
  const samplePng = path.join(tmpRoot, 'pixel.png');
  const sampleTxt = path.join(tmpRoot, 'secret.txt');
  fs.writeFileSync(sampleHtml, '<script>alert(1)</script>', 'utf8');
  fs.writeFileSync(samplePng, Buffer.from('0123456789ABCDEF', 'ascii'));
  fs.writeFileSync(sampleTxt, 'top-secret-text', 'utf8');

  const harnessPath = path.join(tmpRoot, 'run_sec_server.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});`,
      `server.start({ port: 0, root: ${JSON.stringify(tmpRoot)}, openBrowser: false }).then((p) => {`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p, token: server.getToken() }) + '\\n');`,
      `});`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 50); } });`,
    ].join('\n'),
    'utf8'
  );

  const child = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: Object.assign({}, process.env, { LOCALAPPDATA: tmpRoot, XDG_DATA_HOME: tmpRoot }),
  });

  const httpReq = (port, { method = 'GET', urlPath, headers = {}, body = '' }) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: urlPath, method, headers, agent: false },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
          );
        }
      );
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });

  try {
    const info = await new Promise((resolve, reject) => {
      let buf = '';
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 10000);
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.stdout.on('data', (d) => {
        buf += d.toString();
        for (const line of buf.split('\n')) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            if (j.ready) {
              clearTimeout(timer);
              resolve(j);
              return;
            }
          } catch (_) {}
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('server exited early code=' + code + ' stderr=' + stderr));
      });
    });

    const { port, token } = info;
    const authHdr = { 'x-reader-token': token };

    // DNS rebinding Host rejection
    const rHost = await httpReq(port, {
      urlPath: '/api/health',
      headers: { Host: 'attacker.example:7788' },
    });
    assert.equal(rHost.status, 403);

    // Cross-site Origin rejection
    const rOrigin = await httpReq(port, {
      urlPath: '/api/health',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(rOrigin.status, 403);

    // Unauthorized /api/read rejected with 401
    const rUnauth = await httpReq(port, {
      urlPath: '/api/read?path=' + encodeURIComponent(sampleTxt),
    });
    assert.equal(rUnauth.status, 401);

    // Regression: /api/raw?path=...&ticket=fake without token MUST NOT bypass auth
    const rBypass = await httpReq(port, {
      urlPath: '/api/raw?path=' + encodeURIComponent(sampleTxt) + '&ticket=fake-ticket',
    });
    assert.equal(rBypass.status, 401, '/api/raw with both path and ticket must require auth');

    // One-time ticket: disallows .txt (403), allows .png (200), and expires immediately after first use (403)
    const rTicketTxt = await httpReq(port, {
      method: 'POST',
      urlPath: '/api/ticket',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHdr),
      body: JSON.stringify({ path: sampleTxt }),
    });
    assert.equal(rTicketTxt.status, 403);

    const rTicketPng = await httpReq(port, {
      method: 'POST',
      urlPath: '/api/ticket',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHdr),
      body: JSON.stringify({ path: samplePng }),
    });
    assert.equal(rTicketPng.status, 200);
    const ticketUrl = new URL(JSON.parse(rTicketPng.body.toString('utf8')).url);
    const rUse1 = await httpReq(port, { urlPath: ticketUrl.pathname + ticketUrl.search });
    assert.equal(rUse1.status, 200);
    assert.equal(rUse1.body.toString('ascii'), '0123456789ABCDEF');
    const rUse2 = await httpReq(port, { urlPath: ticketUrl.pathname + ticketUrl.search });
    assert.equal(rUse2.status, 403, 'ticket must be single-use');

    // /api/raw HTML forces attachment + sandbox CSP
    const rRawHtml = await httpReq(port, {
      urlPath: '/api/raw?path=' + encodeURIComponent(sampleHtml),
      headers: authHdr,
    });
    assert.equal(rRawHtml.status, 200);
    assert.equal(rRawHtml.headers['content-disposition'], 'attachment');
    assert.ok(String(rRawHtml.headers['content-security-policy'] || '').includes('sandbox'));

    // /api/raw emits X-File-Mtime, X-File-Size, Last-Modified, and Cache-Control: no-cache (P2-1)
    const rHead = await httpReq(port, {
      method: 'HEAD',
      urlPath: '/api/raw?path=' + encodeURIComponent(samplePng),
      headers: authHdr,
    });
    assert.equal(rHead.status, 200);
    assert.equal(rHead.headers['x-file-size'], '16');
    assert.ok(Number(rHead.headers['x-file-mtime']) > 0, 'HEAD /api/raw must expose X-File-Mtime');
    assert.ok(rHead.headers['last-modified'], 'HEAD /api/raw must expose Last-Modified');
    assert.equal(rHead.headers['cache-control'], 'no-cache');

    // Range 206 partial content and Range 416 out-of-bounds rejection
    const rRangeOk = await httpReq(port, {
      urlPath: '/api/raw?path=' + encodeURIComponent(samplePng),
      headers: Object.assign({ Range: 'bytes=2-5' }, authHdr),
    });
    assert.equal(rRangeOk.status, 206);
    assert.equal(rRangeOk.body.toString('ascii'), '2345');
    assert.equal(rRangeOk.headers['content-range'], 'bytes 2-5/16');

    const rRangeBad = await httpReq(port, {
      urlPath: '/api/raw?path=' + encodeURIComponent(samplePng),
      headers: Object.assign({ Range: 'bytes=99-120' }, authHdr),
    });
    assert.equal(rRangeBad.status, 416);

    // /assets traversal & /api/asset extension / absolute ref blocks
    const rTrav = await httpReq(port, { urlPath: '/assets/..%2F..%2Fpackage.json', headers: authHdr });
    assert.equal(rTrav.status, 403);

    const rAssetAbs = await httpReq(port, {
      urlPath: '/api/asset?file=' + encodeURIComponent(sampleTxt) + '&ref=' + encodeURIComponent('C:\\Windows\\win.ini'),
      headers: authHdr,
    });
    assert.equal(rAssetAbs.status, 403);

    const rAssetExt = await httpReq(port, {
      urlPath: '/api/asset?file=' + encodeURIComponent(sampleTxt) + '&ref=secret.txt',
      headers: authHdr,
    });
    assert.equal(rAssetExt.status, 403);
  } finally {
    try { child.stdin.write('shutdown\n'); } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
    try { child.kill(); } catch (_) {}
    rmrf(tmpRoot);
  }
});
