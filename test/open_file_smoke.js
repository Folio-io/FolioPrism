'use strict';

/**
 * 真实 Electron 窗口打开文本 / 代码 / Markdown 文件冒烟测试
 *
 * 用法：
 *   node test/open_file_smoke.js              # 源码版（electron .）
 *   node test/open_file_smoke.js --packaged   # 打包版（dist/FolioPrism-win32-x64/FolioPrism.exe）
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const http = require('node:http');
const assert = require('node:assert/strict');

const ROOT_DIR = path.resolve(__dirname, '..');
const APP_EXE = path.join(ROOT_DIR, 'dist', 'FolioPrism-win32-x64', 'FolioPrism.exe');
const PACKAGED = process.argv.includes('--packaged');
const CDP_PORT = 9800 + (process.pid % 200);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject);
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
        return;
      }
      const fns = this.listeners.get(msg.method);
      if (fns) for (const fn of fns) fn(msg.params);
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  send(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails));
    }
    return r.result && r.result.value;
  }
  close() {
    try {
      this.ws.close();
    } catch (_) {}
  }
}

async function run() {
  let exePath;
  let spawnArgs;
  let spawnCwd;
  if (PACKAGED) {
    if (!fs.existsSync(APP_EXE)) {
      throw new Error('packaged exe not found: ' + APP_EXE);
    }
    exePath = APP_EXE;
    spawnArgs = [];
    spawnCwd = path.dirname(APP_EXE);
  } else {
    exePath = require('electron');
    spawnArgs = [ROOT_DIR];
    spawnCwd = os.tmpdir();
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-open-smoke-'));
  const userDataDir = path.join(tmpDir, 'userdata');
  const isolatedLocalAppData = path.join(tmpDir, 'localappdata');
  const isolatedAppDir = path.join(isolatedLocalAppData, 'folioprism');
  const isolatedConfigFile = path.join(isolatedAppDir, 'config.json');
  const fixturesDir = path.join(tmpDir, 'fixtures');
  fs.mkdirSync(fixturesDir, { recursive: true });
  fs.mkdirSync(isolatedAppDir, { recursive: true });

  // P0-3 预置一份旧版明文 config.json，验证桌面端启动后自动迁移为系统级 safeStorage 密文
  const legacySmokeSecret = 'sk-legacy-smoke-plaintext-98765';
  fs.writeFileSync(
    isolatedConfigFile,
    JSON.stringify({
      service: 'bing',
      openai: {
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: legacySmokeSecret,
        model: 'deepseek-chat',
      },
    }, null, 2),
    'utf8'
  );

  const utf8Txt = path.join(fixturesDir, 'utf8.txt');
  const utf8BomTxt = path.join(fixturesDir, 'utf8_bom.txt');
  const gbkTxt = path.join(fixturesDir, 'gbk.txt');
  const u16leTxt = path.join(fixturesDir, 'utf16le.txt');
  const u16beTxt = path.join(fixturesDir, 'utf16be.txt');
  const samplePy = path.join(fixturesDir, 'sample.py');
  const sampleJson = path.join(fixturesDir, 'sample.json');
  const sampleIni = path.join(fixturesDir, 'sample.ini');
  const sampleMd = path.join(fixturesDir, 'sample.md');
  const sampleMakefile = path.join(fixturesDir, 'Makefile');
  const sampleDockerfile = path.join(fixturesDir, 'Dockerfile');
  const sampleLicense = path.join(fixturesDir, 'LICENSE');
  const sampleGitignore = path.join(fixturesDir, '.gitignore');
  const sampleEnv = path.join(fixturesDir, '.env');
  const sampleWav = path.join(fixturesDir, 'sample.wav');
  const sampleCsv = path.join(fixturesDir, 'sample.csv');
  const sampleXlsx = path.join(fixturesDir, 'sample.xlsx');

  fs.writeFileSync(utf8Txt, 'UTF-8 提交说明：Hello FolioPrism\n第二行正文', 'utf8');
  fs.writeFileSync(
    utf8BomTxt,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('UTF-8 BOM 测试内容', 'utf8')])
  );
  // 0xd6d0 0xcec4 0xb2e2 0xcad4 => "中文测试", 0xc4da 0xc8dd => "内容" (GBK)
  fs.writeFileSync(
    gbkTxt,
    Buffer.concat([
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]),
      Buffer.from(' GBK ', 'ascii'),
      Buffer.from([0xc4, 0xda, 0xc8, 0xdd]),
    ])
  );
  fs.writeFileSync(
    u16leTxt,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF-16 LE 中文内容', 'utf16le')])
  );
  const u16beBuf = Buffer.from('UTF-16 BE 中文内容', 'utf16le');
  u16beBuf.swap16();
  fs.writeFileSync(u16beTxt, Buffer.concat([Buffer.from([0xfe, 0xff]), u16beBuf]));
  fs.writeFileSync(samplePy, 'def hello_prism(name):\n    return f"hi {name}"\n', 'utf8');
  fs.writeFileSync(sampleJson, '{\n  "name": "FolioPrism",\n  "ok": true\n}\n', 'utf8');
  fs.writeFileSync(sampleIni, '[reader]\nport = 7788\nmode = local\n', 'utf8');
  fs.writeFileSync(sampleMakefile, 'build:\n\tnode pack.js\n', 'utf8');
  fs.writeFileSync(sampleDockerfile, 'FROM node:22-alpine\nWORKDIR /app\n', 'utf8');
  fs.writeFileSync(sampleLicense, 'MIT License\nCopyright (c) 2026 YJH\n', 'utf8');
  fs.writeFileSync(sampleGitignore, 'node_modules/\ndist/\nruntime.log\n', 'utf8');
  fs.writeFileSync(sampleEnv, 'READER_PORT=7788\nREADER_MODE=local\n', 'utf8');
  fs.writeFileSync(sampleCsv, 'Item,Value\nAlpha,100\nBeta,200\n', 'utf8');
  {
    const XLSX = require('xlsx');
    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.aoa_to_sheet([
      ['科目', '一季度', '二季度'],
      ['研发', 12, 24],
      ['合计', 36, ''],
    ]);
    ws1['!merges'] = [{ s: { r: 2, c: 1 }, e: { r: 2, c: 2 } }];
    const ws2 = XLSX.utils.aoa_to_sheet([['标签', '状态'], ['xlsx-0.20.3', 'OK']]);
    XLSX.utils.book_append_sheet(wb, ws1, '总览');
    XLSX.utils.book_append_sheet(wb, ws2, '核验');
    fs.writeFileSync(sampleXlsx, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  }

  // 生成一段合法的最小 RIFF WAVE PCM 音频头（8kHz 单声道 8-bit 静音）
  const wavSamples = 400;
  const wavBuf = Buffer.alloc(44 + wavSamples, 0x80);
  wavBuf.write('RIFF', 0);
  wavBuf.writeUInt32LE(36 + wavSamples, 4);
  wavBuf.write('WAVEfmt ', 8);
  wavBuf.writeUInt32LE(16, 16);
  wavBuf.writeUInt16LE(1, 20);
  wavBuf.writeUInt16LE(1, 22);
  wavBuf.writeUInt32LE(8000, 24);
  wavBuf.writeUInt32LE(8000, 28);
  wavBuf.writeUInt16LE(1, 32);
  wavBuf.writeUInt16LE(8, 34);
  wavBuf.write('data', 36);
  wavBuf.writeUInt32LE(wavSamples, 40);
  fs.writeFileSync(sampleWav, wavBuf);
  fs.writeFileSync(
    sampleMd,
    [
      '# Open Smoke Markdown',
      '',
      'Before fenced code block.',
      '',
      '```js',
      'const prism = "ok";',
      '```',
      '',
      'After fenced code block.',
      '',
    ].join('\n'),
    'utf8'
  );

  let appProc = null;
  let cdp = null;
  const consoleErrors = [];
  const pageExceptions = [];

  try {
    appProc = cp.spawn(
      exePath,
      [...spawnArgs, '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + userDataDir],
      {
        cwd: spawnCwd,
        env: Object.assign({}, process.env, {
          LOCALAPPDATA: isolatedLocalAppData,
          XDG_DATA_HOME: isolatedLocalAppData,
        }),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let targets = null;
    for (let i = 0; i < 120; i++) {
      try {
        targets = await httpGetJson('http://127.0.0.1:' + CDP_PORT + '/json/list');
        if (Array.isArray(targets) && targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break;
      } catch (_) {}
      await sleep(250);
    }
    const pageTarget = targets && targets.find((t) => t.type === 'page');
    assert.ok(pageTarget && pageTarget.webSocketDebuggerUrl, 'Electron page target not found');

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Runtime.enable');

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') consoleErrors.push(JSON.stringify(p.args));
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageExceptions.push(JSON.stringify(p.exceptionDetails));
    });

    let ready = false;
    for (let i = 0; i < 100; i++) {
      ready = await cdp.eval('Boolean(window.__reader && window.__reader.ready)');
      if (ready) break;
      await sleep(100);
    }
    assert.equal(ready, true, 'window.__reader must become ready');

    // P0-1: 真实 Electron 沙箱与 preload 通道检查
    const sandboxState = await cdp.eval(`
      (async () => {
        const native = window.readerNative;
        const info = native && typeof native.appInfo === 'function' ? await native.appInfo() : null;
        return {
          isElectron: Boolean(native && native.isElectron),
          hasPathForFile: Boolean(native && typeof native.pathForFile === 'function'),
          hasSystemTextScale: Boolean(native && typeof native.systemTextScale === 'function'),
          hasPopupAppMenu: Boolean(native && typeof native.popupAppMenu === 'function'),
          hasSetTitleBarTheme: Boolean(native && typeof native.setTitleBarTheme === 'function'),
          hasNodeRequire: typeof window.require !== 'undefined',
          hasNodeProcess: typeof window.process !== 'undefined',
          appName: info && info.name,
        };
      })()
    `);
    assert.equal(sandboxState.isElectron, true, 'P0-1: window.readerNative.isElectron must be true under sandbox');
    assert.equal(sandboxState.hasPathForFile, true, 'P0-1: pathForFile must be exposed under sandbox');
    assert.equal(sandboxState.hasSystemTextScale, true, 'P0-1: systemTextScale must be exposed under sandbox');
    assert.equal(sandboxState.hasPopupAppMenu, true, 'P0-1: popupAppMenu must be exposed under sandbox');
    assert.equal(sandboxState.hasSetTitleBarTheme, true, 'P0-1: setTitleBarTheme must be exposed under sandbox');
    assert.equal(sandboxState.hasNodeRequire, false, 'P0-1: renderer must not expose window.require');
    assert.equal(sandboxState.hasNodeProcess, false, 'P0-1: renderer must not expose window.process');
    assert.equal(sandboxState.appName, 'FolioPrism', 'P0-1: appInfo IPC must work under sandbox');
    console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] P0-1 Electron sandbox + preload IPC');

    // P0-3: 真实 Electron safeStorage 加密落盘与旧明文自动迁移检查
    const migratedRaw = fs.readFileSync(isolatedConfigFile, 'utf8');
    assert.equal(
      migratedRaw.includes(legacySmokeSecret),
      false,
      'P0-3: legacy plaintext apiKey must be migrated out of config.json on Electron startup'
    );
    const migratedDisk = JSON.parse(migratedRaw);
    assert.equal(migratedDisk.openai.apiKey, '', 'P0-3: plaintext openai.apiKey on disk must be empty');
    assert.ok(migratedDisk.openai.apiKeyEncrypted, 'P0-3: apiKeyEncrypted must be persisted on disk');
    assert.equal(migratedDisk.openai.apiKeyEncoding, 'safeStorage-v1');

    const cfgAfterBoot = await cdp.eval(`fetch('/api/translate/config').then((r) => r.json())`);
    assert.equal(cfgAfterBoot.openai.hasKey, true, 'P0-3: migrated encrypted key must load into memory');
    assert.equal(cfgAfterBoot.openai.keyStorage, 'encrypted', 'P0-3: keyStorage must be encrypted in Electron');
    assert.equal(cfgAfterBoot.openai.encryptionAvailable, true, 'P0-3: safeStorage must be available in Electron');
    assert.equal(JSON.stringify(cfgAfterBoot).includes(legacySmokeSecret), false, 'P0-3: API must never return plaintext key');

    const updatedSmokeSecret = 'sk-desktop-new-secret-54321';
    const cfgAfterSave = await cdp.eval(`
      fetch('/api/translate/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ openai: { apiKey: ${JSON.stringify(updatedSmokeSecret)} } })
      }).then((r) => r.json())
    `);
    assert.equal(cfgAfterSave.openai.hasKey, true);
    assert.equal(cfgAfterSave.openai.keyStorage, 'encrypted');
    const savedRaw = fs.readFileSync(isolatedConfigFile, 'utf8');
    assert.equal(savedRaw.includes(updatedSmokeSecret), false, 'P0-3: newly saved key must not appear in plaintext in config.json');
    assert.ok(JSON.parse(savedRaw).openai.apiKeyEncrypted);

    const cfgAfterClear = await cdp.eval(`
      fetch('/api/translate/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ openai: { apiKey: '' } })
      }).then((r) => r.json())
    `);
    assert.equal(cfgAfterClear.openai.hasKey, false);
    assert.equal(cfgAfterClear.openai.keyStorage, 'none');
    const clearedDisk = JSON.parse(fs.readFileSync(isolatedConfigFile, 'utf8'));
    assert.equal(clearedDisk.openai.apiKey, '');
    assert.equal(clearedDisk.openai.apiKeyEncrypted, undefined);
    console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] P0-3 Electron safeStorage migration & encrypted persistence');

    // 验证顶部双层融合顶栏、居中 Ctrl+K 胶囊、固定目录开关、左侧调宽分割线与底部状态栏
    const layoutState = await cdp.eval(`
      (() => {
        const removedIds = [
          'btn-open-folder',
          'btn-open-file',
          'root-input',
          'btn-go',
          'btn-translate-settings',
          'btn-font-dec',
          'font-label',
          'btn-font-inc',
          'btn-width',
          'tree',
          'recent',
          'btn-toggle-hidden',
          'btn-toggle-deps',
          'btn-refresh',
          'toc-rail',
          'btn-toc',
          'btn-web-open-file',
          'web-view-menu',
          'titlebar',
        ];
        const removedFound = removedIds.filter((id) => Boolean(document.getElementById(id)));
        const sidebar = document.getElementById('sidebar');
        const btnTocExpand = document.getElementById('btn-toc-expand');
        const cmdCapsule = document.getElementById('btn-cmd-capsule');

        const beforeOff = document.body.classList.contains('toc-off');
        const beforeActive = Boolean(btnTocExpand && btnTocExpand.classList.contains('active'));
        btnTocExpand.click();
        const afterCollapse = document.body.classList.contains('toc-off');
        const afterCollapseActive = Boolean(btnTocExpand && btnTocExpand.classList.contains('active'));
        btnTocExpand.click();
        const afterExpand = document.body.classList.contains('toc-off');
        const afterExpandActive = Boolean(btnTocExpand && btnTocExpand.classList.contains('active'));

        cmdCapsule.click();
        const paletteOpen = Boolean(document.getElementById('cmd-palette-overlay') && !document.getElementById('cmd-palette-overlay').hidden);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const paletteClosed = Boolean(document.getElementById('cmd-palette-overlay') && document.getElementById('cmd-palette-overlay').hidden);

        return {
          removedFound,
          isElectronClass: document.body.classList.contains('is-electron'),
          hasTopbar: Boolean(document.getElementById('topbar')),
          hasPrismLogo: Boolean(document.querySelector('#topbar svg.logo-mark')),
          hasTabbarActions: Boolean(document.querySelector('#tabbar .tabbar-actions #btn-new-tab') && document.querySelector('#tabbar .tabbar-actions #btn-ai-draft')),
          hasAppMenuBtn: Boolean(document.getElementById('btn-app-menu')),
          hasCmdCapsule: Boolean(cmdCapsule),
          hasReadBtn: Boolean(document.getElementById('btn-read')),
          hasBilingualBtn: Boolean(document.getElementById('btn-bilingual')),
          hasSettingsBtn: Boolean(document.getElementById('btn-settings-menu')),
          hasThemeBtn: Boolean(document.getElementById('btn-theme')),
          hasStatusbar: Boolean(document.getElementById('statusbar')),
          sidebarHasContinue: Boolean(sidebar && sidebar.querySelector('#continue')),
          sidebarHasResizer: Boolean(sidebar && sidebar.querySelector('#sb-resizer')),
          sidebarHasToc: Boolean(sidebar && sidebar.querySelector('#toc')),
          beforeOff,
          beforeActive,
          afterCollapse,
          afterCollapseActive,
          afterExpand,
          afterExpandActive,
          paletteOpen,
          paletteClosed,
        };
      })()
    `);
    assert.deepStrictEqual(layoutState.removedFound, [], 'removed controls must not exist in DOM');
    assert.equal(layoutState.isElectronClass, true, 'body must carry .is-electron in Electron');
    assert.equal(layoutState.hasTopbar, true, '#topbar must exist');
    assert.equal(layoutState.hasPrismLogo, true, 'inline prism SVG logo must exist in #topbar');
    assert.equal(layoutState.hasTabbarActions, true, '#tabbar must contain .tabbar-actions');
    assert.equal(layoutState.hasAppMenuBtn, true, '#btn-app-menu must exist');
    assert.equal(layoutState.hasCmdCapsule, true, '#btn-cmd-capsule must exist');
    assert.equal(layoutState.hasReadBtn, true, '#btn-read must remain in topbar');
    assert.equal(layoutState.hasBilingualBtn, true, '#btn-bilingual must remain in topbar');
    assert.equal(layoutState.hasSettingsBtn, true, '#btn-settings-menu must exist in topbar');
    assert.equal(layoutState.hasThemeBtn, true, '#btn-theme must remain in settings menu');
    assert.equal(layoutState.hasStatusbar, true, '#statusbar must exist');
    assert.equal(layoutState.sidebarHasContinue, true, 'left #sidebar must retain #continue');
    assert.equal(layoutState.sidebarHasResizer, true, 'left #sidebar must contain #sb-resizer');
    assert.equal(layoutState.sidebarHasToc, true, 'left #sidebar must contain #toc');
    assert.equal(layoutState.beforeOff, false, 'left TOC sidebar starts expanded');
    assert.equal(layoutState.beforeActive, true, '#btn-toc-expand starts active');
    assert.equal(layoutState.afterCollapse, true, 'clicking #btn-toc-expand collapses sidebar');
    assert.equal(layoutState.afterCollapseActive, false, '#btn-toc-expand clears active when collapsed');
    assert.equal(layoutState.afterExpand, false, 'clicking #btn-toc-expand again restores sidebar');
    assert.equal(layoutState.afterExpandActive, true, '#btn-toc-expand restores active when expanded');
    assert.equal(layoutState.paletteOpen, true, 'clicking #btn-cmd-capsule opens command palette');
    assert.equal(layoutState.paletteClosed, true, 'Escape closes command palette');

    const textCases = [
      { path: utf8Txt, expect: 'UTF-8 提交说明：Hello FolioPrism', expectEnc: 'utf-8', label: 'UTF-8 .txt' },
      { path: utf8BomTxt, expect: 'UTF-8 BOM 测试内容', expectEnc: 'utf-8-bom', label: 'UTF-8 BOM .txt' },
      { path: gbkTxt, expect: '中文测试 GBK 内容', expectEnc: 'gbk', label: 'GBK .txt' },
      { path: u16leTxt, expect: 'UTF-16 LE 中文内容', expectEnc: 'utf-16le', label: 'UTF-16 LE .txt' },
      { path: u16beTxt, expect: 'UTF-16 BE 中文内容', expectEnc: 'utf-16be', label: 'UTF-16 BE .txt' },
      { path: samplePy, expect: 'def hello_prism(name):', expectEnc: 'utf-8', label: 'Python .py' },
      { path: sampleJson, expect: '"name": "FolioPrism"', expectEnc: 'utf-8', label: 'JSON .json' },
      { path: sampleIni, expect: 'port = 7788', expectEnc: 'utf-8', label: 'INI .ini' },
      { path: sampleMakefile, expect: 'node pack.js', expectEnc: 'utf-8', label: 'Extensionless Makefile' },
      { path: sampleDockerfile, expect: 'FROM node:22-alpine', expectEnc: 'utf-8', label: 'Extensionless Dockerfile' },
      { path: sampleLicense, expect: 'MIT License', expectEnc: 'utf-8', label: 'Extensionless LICENSE' },
      { path: sampleGitignore, expect: 'node_modules/', expectEnc: 'utf-8', label: 'Dotfile .gitignore' },
      { path: sampleEnv, expect: 'READER_PORT=7788', expectEnc: 'utf-8', label: 'Dotfile .env' },
    ];

    for (const tc of textCases) {
      const res = await cdp.eval(`
        (async () => {
          const ok = await window.__reader.openFile(${JSON.stringify(tc.path)});
          const c = document.querySelector('#content');
          const docMetaEl = c.querySelector('.doc-meta');
          return {
            ok,
            ready: Boolean(window.__reader.ready),
            errCards: c.querySelectorAll('.err-card').length,
            fileCodeBlocks: c.querySelectorAll('.code-block.file-code').length,
            copyButtons: c.querySelectorAll('button.code-copy').length,
            text: c.textContent || '',
            meta: (docMetaEl || {}).textContent || '',
            metaDisplay: docMetaEl ? getComputedStyle(docMetaEl).display : '',
            statusMeta: (document.getElementById('statusbar-meta') || {}).textContent || '',
          };
        })()
      `);
      assert.equal(res.ok, true, tc.label + ': openFile must return true');
      assert.equal(res.ready, true, tc.label + ': window.__reader.ready must be true');
      assert.equal(res.errCards, 0, tc.label + ': must not render .err-card');
      assert.equal(res.fileCodeBlocks, 1, tc.label + ': must render 1 .code-block.file-code');
      assert.equal(res.copyButtons, 1, tc.label + ': must render 1 copy button');
      assert.ok(res.text.includes(tc.expect), tc.label + ': missing expected text');
      assert.ok(!res.text.includes('\uFEFF'), tc.label + ': BOM char should be stripped');
      assert.ok(res.meta.includes(tc.expectEnc), tc.label + ': doc-meta should show encoding ' + tc.expectEnc);
      assert.equal(res.metaDisplay, 'none', tc.label + ': pure-doc .doc-meta must be visually hidden');
      assert.ok(res.statusMeta.includes(tc.expectEnc), tc.label + ': #statusbar-meta should show encoding ' + tc.expectEnc);
      console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] ' + tc.label);
    }

    // Markdown 围栏代码块回归检查（wrapPre/enhanceCode 拆分后保持原位替换）
    const mdRes = await cdp.eval(`
      (async () => {
        const ok = await window.__reader.openFile(${JSON.stringify(sampleMd)});
        const c = document.querySelector('#content');
        const tags = Array.from(c.children).map((el) => el.tagName + (el.className ? '.' + el.className.split(' ').join('.') : ''));
        const lRect = document.querySelector('#topbar .tb-left').getBoundingClientRect();
        const mRect = document.querySelector('#topbar .tb-mid').getBoundingClientRect();
        const rRect = document.querySelector('#topbar .tb-right').getBoundingClientRect();
        const tbRect = document.getElementById('tabbar').getBoundingClientRect();
        const rightSvgsOk = ['btn-read', 'btn-bilingual', 'btn-star-current', 'btn-right-panel', 'btn-vocab-panel', 'btn-ai-assistant', 'btn-settings-menu']
          .every((id) => Boolean(document.getElementById(id)?.querySelector('svg')));
        return {
          ok,
          ready: Boolean(window.__reader.ready),
          errCards: c.querySelectorAll('.err-card').length,
          headings: c.querySelectorAll('h1').length,
          paras: c.querySelectorAll('p').length,
          codeBlocks: c.querySelectorAll('.code-block').length,
          copyButtons: c.querySelectorAll('button.code-copy').length,
          leftTocItems: document.querySelectorAll('#sidebar #toc a').length,
          tags,
          text: c.textContent || '',
          noOverlap: lRect.right <= mRect.left + 1 && mRect.right <= rRect.left + 1 && rRect.right <= window.innerWidth - 140,
          tabbarBelowTopbar: Math.round(tbRect.top) >= 43 && Math.round(tbRect.height) >= 34,
          rightSvgsOk,
        };
      })()
    `);
    assert.equal(mdRes.ok, true, 'Markdown openFile must return true');
    assert.equal(mdRes.ready, true, 'Markdown ready must be true');
    assert.equal(mdRes.errCards, 0, 'Markdown must not render .err-card');
    assert.equal(mdRes.headings, 1, 'Markdown must render h1');
    assert.equal(mdRes.paras, 2, 'Markdown must render 2 paragraphs');
    assert.equal(mdRes.codeBlocks, 1, 'Markdown must render 1 .code-block');
    assert.equal(mdRes.copyButtons, 1, 'Markdown must render 1 copy button');
    assert.ok(mdRes.leftTocItems >= 1, 'Markdown headings must populate #sidebar #toc');
    assert.ok(mdRes.text.includes('const prism = "ok";'));
    assert.equal(mdRes.noOverlap, true, 'Plan B topbar groups must have zero overlap and stay clear of window controls');
    assert.equal(mdRes.tabbarBelowTopbar, true, 'Plan B #tabbar must sit directly below #topbar');
    assert.equal(mdRes.rightSvgsOk, true, 'all right icon buttons must keep inline SVG after opening doc');
    const codeIdx = mdRes.tags.findIndex((t) => t.includes('code-block'));
    assert.ok(codeIdx > 1 && mdRes.tags[codeIdx - 1] === 'P' && mdRes.tags[codeIdx + 1] === 'P',
      'Markdown fenced block must remain between paragraphs, got ' + JSON.stringify(mdRes.tags));
    console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] Markdown fenced code block');

    // 音频文件（.wav）渲染检查
    const audioRes = await cdp.eval(`
      (async () => {
        const ok = await window.__reader.openFile(${JSON.stringify(sampleWav)});
        const c = document.querySelector('#content');
        const audio = c.querySelector('audio');
        const noteBtn = c.querySelector('#media-note-toggle');
        return {
          ok,
          ready: Boolean(window.__reader.ready),
          errCards: c.querySelectorAll('.err-card').length,
          audioEmbeds: c.querySelectorAll('.audio-embed').length,
          hasAudioSrc: Boolean(audio && audio.getAttribute('src')),
          title: (c.querySelector('.audio-title') || {}).textContent || '',
          noteBtnVisible: Boolean(noteBtn && getComputedStyle(noteBtn).display !== 'none' && getComputedStyle(noteBtn.parentElement).display !== 'none'),
        };
      })()
    `);
    assert.equal(audioRes.ok, true, 'Audio openFile must return true');
    assert.equal(audioRes.ready, true, 'Audio ready must be true');
    assert.equal(audioRes.errCards, 0, 'Audio must not render .err-card');
    assert.equal(audioRes.audioEmbeds, 1, 'Audio must render 1 .audio-embed');
    assert.equal(audioRes.hasAudioSrc, true, 'Audio element must have src');
    assert.equal(audioRes.title, 'sample.wav');
    assert.equal(audioRes.noteBtnVisible, true, '#media-note-toggle must stay visible for audio');
    console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] Audio .wav player card');

    // Web 模式 File API 本地单文件预览检查
    const webLocalRes = await cdp.eval(`
      (async () => {
        const f = new File(['Web File API 本地预览内容\\nLine 2'], 'web_local_preview.txt', { type: 'text/plain' });
        const ok = await window.__reader.openLocalFile(f);
        const c = document.querySelector('#content');
        return {
          ok,
          ready: Boolean(window.__reader.ready),
          errCards: c.querySelectorAll('.err-card').length,
          codeBlocks: c.querySelectorAll('.code-block.file-code').length,
          text: c.textContent || '',
          crumb: (document.querySelector('#crumb') || {}).textContent || '',
          statusMeta: (document.getElementById('statusbar-meta') || {}).textContent || '',
        };
      })()
    `);
    assert.equal(webLocalRes.ok, true, 'Web File API openLocalFile must return true');
    assert.equal(webLocalRes.ready, true, 'Web File API ready must be true');
    assert.equal(webLocalRes.errCards, 0, 'Web File API must not render .err-card');
    assert.equal(webLocalRes.codeBlocks, 1, 'Web File API must render 1 .code-block.file-code');
    assert.ok(webLocalRes.text.includes('Web File API 本地预览内容'));
    assert.ok(webLocalRes.crumb.includes('web_local_preview.txt'));
    assert.equal(webLocalRes.statusMeta.includes('浏览器本地预览'), false, 'Electron statusbar must omit 浏览器本地预览');
    console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] Web File API local preview');

    // P0-2: 真实 Chromium 渲染多 Sheet .xlsx（含合并单元格）与 .csv
    const xlsxRes = await cdp.eval(`
      (async () => {
        const ok = await window.__reader.openFile(${JSON.stringify(sampleXlsx)});
        const c = document.querySelector('#content');
        const tabs = Array.from(c.querySelectorAll('.sheet-tab')).map((b) => b.textContent);
        const hasColSpan = Array.from(c.querySelectorAll('td')).some((td) => td.colSpan === 2);
        const sheet1Text = c.textContent || '';
        const tab2 = c.querySelectorAll('.sheet-tab')[1];
        if (tab2) tab2.click();
        const sheet2Text = c.textContent || '';
        const okCsv = await window.__reader.openFile(${JSON.stringify(sampleCsv)});
        const csvText = c.textContent || '';
        return {
          ok,
          okCsv,
          errCards: c.querySelectorAll('.err-card').length,
          tabs,
          hasColSpan,
          sheet1Text,
          sheet2Text,
          csvText,
        };
      })()
    `);
    assert.equal(xlsxRes.ok, true, 'P0-2: .xlsx openFile must return true');
    assert.equal(xlsxRes.okCsv, true, 'P0-2: .csv openFile must return true');
    assert.equal(xlsxRes.errCards, 0, 'P0-2: spreadsheet rendering must not show .err-card');
    assert.deepStrictEqual(xlsxRes.tabs, ['总览', '核验']);
    assert.equal(xlsxRes.hasColSpan, true, 'P0-2: merged cell colSpan must render');
    assert.ok(xlsxRes.sheet1Text.includes('研发'));
    assert.ok(xlsxRes.sheet2Text.includes('xlsx-0.20.3'));
    assert.ok(xlsxRes.csvText.includes('Alpha') && xlsxRes.csvText.includes('200'));
    console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] P0-2 SheetJS 0.20.3 .xlsx/.csv rendering');

    // P0-4: 真实 Chromium DOMParser 环境下验证 basicSanitize() 防 XSS / mXSS / <form> DOM Clobbering
    const xssRes = await cdp.eval(`
      (async () => {
        window.__xssFired = 0;
        const origDP = window.DOMPurify;
        const origLibDP = window.__reader.lib.dompurify;
        window.DOMPurify = undefined;
        window.__reader.lib.dompurify = null;
        try {
          const payloads = [
            '<svg onload="window.__xssFired++"><script>window.__xssFired++</script></svg><p>ok-svg</p>',
            '<svg/onload=window.__xssFired++></svg><p>ok-svg2</p>',
            '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=window.__xssFired++&gt;">',
            '<a href="JaVaScRiPt:window.__xssFired++">case</a>',
            '<a href="&#106;&#97;vascript:window.__xssFired++">entity</a>',
            '<a href="java&#x09;script:window.__xssFired++">tab</a>',
            '<a href="data:text/html,<script>window.__xssFired++</script>">datahtml</a>',
            '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9d2luZG93Ll9feHNzRmlyZWQrKz4=">',
            '<template><script>window.__xssFired++</script><img src=x onerror="window.__xssFired++"></template>',
            '<style>body{background:url(javascript:window.__xssFired++)}</style>',
            '<xmp><img src=x onerror="window.__xssFired++"></xmp><noembed><script>window.__xssFired++</script></noembed><title><img src=x onerror="window.__xssFired++"></title><p>safe-chromium-prose</p>'
          ];
          const clobberPayload =
            '<form><input name="localName"><input name="nodeType"><input name="childNodes"><input name="attributes"><img src=x onerror="window.__xssFired++">leaked-form</form><p>after-form</p>';

          const host = document.createElement('div');
          host.style.display = 'none';
          document.body.appendChild(host);

          const outputs = [];
          for (const p of payloads) {
            const clean = window.__reader.basicSanitize(p);
            outputs.push(clean);
            const box = document.createElement('div');
            box.innerHTML = clean;
            host.appendChild(box);
          }

          const clobberClean = window.__reader.basicSanitize(clobberPayload);
          const clobberBox = document.createElement('div');
          clobberBox.innerHTML = clobberClean;
          host.appendChild(clobberBox);

          await new Promise((r) => setTimeout(r, 80));
          const forbiddenTags = host.querySelectorAll('script, svg, math, iframe, style, template, form, object, embed, xmp, noembed, title').length;
          let inlineHandlers = 0;
          let badUrls = 0;
          host.querySelectorAll('*').forEach((el) => {
            for (const a of Array.from(el.attributes)) {
              if (/^on/i.test(a.name)) inlineHandlers++;
              if ((a.name === 'href' || a.name === 'src') && /^\\s*(javascript|vbscript|data:text\\/html|data:image\\/svg)/i.test(a.value)) {
                badUrls++;
              }
            }
          });
          const hasLeakedForm = clobberBox.textContent.includes('leaked-form');
          const hasAfterForm = clobberBox.textContent.includes('after-form');
          const hasSafeText = host.textContent.includes('safe-chromium-prose');
          host.remove();
          return {
            xssFired: window.__xssFired,
            forbiddenTags,
            inlineHandlers,
            badUrls,
            hasLeakedForm,
            hasAfterForm,
            hasSafeText,
            clobberClean,
            clean: outputs.join('\\n'),
          };
        } finally {
          window.DOMPurify = origDP;
          window.__reader.lib.dompurify = origLibDP;
          delete window.__xssFired;
        }
      })()
    `);
    assert.equal(xssRes.xssFired, 0, 'P0-4: zero XSS scripts may execute in real Chromium');
    assert.equal(xssRes.forbiddenTags, 0, 'P0-4: zero forbidden tags may survive basicSanitize: ' + xssRes.clean);
    assert.equal(xssRes.inlineHandlers, 0, 'P0-4: zero inline event handlers may survive: ' + xssRes.clean);
    assert.equal(xssRes.badUrls, 0, 'P0-4: zero dangerous URLs may survive: ' + xssRes.clean);
    assert.equal(xssRes.hasLeakedForm, false, 'P0-4: <form> DOM clobbering must be dropped cleanly in Chromium: ' + xssRes.clobberClean);
    assert.equal(xssRes.hasAfterForm, true, 'P0-4: sibling after dropped <form> must survive: ' + xssRes.clobberClean);
    assert.equal(xssRes.hasSafeText, true, 'P0-4: safe prose must be preserved');
    console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] P0-4 Real Chromium basicSanitize XSS & DOM-clobbering guard');

    // 本地 PDF.js 流式阅读验证（无需安装 pdf2zh，验证 worker 加载与零 CSP/控制台报错）
    const samplePdf = path.join(ROOT_DIR, 'test', 'fixtures', 'sample_two_column.pdf');
    if (fs.existsSync(samplePdf)) {
      const openOk = await cdp.eval(`window.__reader.openFile(${JSON.stringify(samplePdf)})`);
      assert.equal(openOk, true, 'Sample PDF openFile must return true');
      await cdp.eval(`document.querySelector('#pdf-flow-toggle').click()`);
      let flowState = null;
      for (let i = 0; i < 80; i++) {
        flowState = await cdp.eval(`
          (() => {
            const pages = document.querySelectorAll('#pdf-flow .pdf-flow-page');
            const root = document.querySelector('#pdf-flow');
            return {
              pageCount: pages.length,
              hidden: root ? root.hidden : true,
              text: root ? (root.textContent || '') : '',
            };
          })()
        `);
        if (flowState && !flowState.hidden && flowState.pageCount === 2) break;
        await sleep(120);
      }
      assert.ok(flowState && !flowState.hidden, 'PDF flow reader must be visible');
      assert.equal(flowState.pageCount, 2, 'Sample PDF flow reader must render 2 pages');
      assert.ok(
        flowState.text.includes('Sample Two-Column Research Paper'),
        'Sample PDF flow reader must contain paper title'
      );
      assert.ok(
        flowState.text.includes('computational layout analysis'),
        'Sample PDF flow reader must rejoin hyphenated words across lines'
      );
      console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] PDF flow reader via local pdf.js');

      // P2-3: Web 本地 File API 打开 PDF 接入本地 PDF.js 流式阅读（真实 Chromium 验证）
      const localPdfFlow = await cdp.eval(`
        (async () => {
          const resp = await fetch('/api/raw?path=' + encodeURIComponent(${JSON.stringify(samplePdf)}));
          const buf = await resp.arrayBuffer();
          const f = new File([buf], 'web-local-sample.pdf', { type: 'application/pdf', lastModified: Date.now() });
          const ok = await window.__reader.openLocalFile(f);
          const toggle = document.querySelector('#pdf-flow-toggle');
          if (!ok || !toggle) return { ok, hasToggle: Boolean(toggle), pageCount: 0, text: '' };
          toggle.click();
          for (let i = 0; i < 80; i++) {
            const root = document.querySelector('#pdf-flow');
            const pages = document.querySelectorAll('#pdf-flow .pdf-flow-page');
            if (root && !root.hidden && pages.length === 2) {
              return { ok, hasToggle: true, pageCount: pages.length, text: root.textContent || '' };
            }
            await new Promise((r) => setTimeout(r, 120));
          }
          const root = document.querySelector('#pdf-flow');
          return {
            ok,
            hasToggle: true,
            pageCount: document.querySelectorAll('#pdf-flow .pdf-flow-page').length,
            text: root ? (root.textContent || '') : '',
          };
        })()
      `);
      assert.equal(localPdfFlow.ok, true, 'P2-3: Web local PDF openLocalFile must return true');
      assert.equal(localPdfFlow.hasToggle, true, 'P2-3: Web local PDF must render #pdf-flow-toggle');
      assert.equal(localPdfFlow.pageCount, 2, 'P2-3: Web local PDF flow reader must render 2 pages');
      assert.ok(
        localPdfFlow.text.includes('Sample Two-Column Research Paper'),
        'P2-3: Web local PDF flow reader must extract paper title'
      );
      console.log('PASS [' + (PACKAGED ? 'packaged' : 'source') + '] P2-3 Web local File API PDF flow reader');
    }

    assert.equal(pageExceptions.length, 0, 'no uncaught page exceptions: ' + pageExceptions.join('; '));
    assert.equal(consoleErrors.length, 0, 'no console errors: ' + consoleErrors.join('; '));
  } finally {
    if (cdp) cdp.close();
    if (appProc && !appProc.killed) {
      try {
        appProc.kill();
      } catch (_) {}
      await sleep(400);
      if (appProc.exitCode === null) {
        try {
          cp.spawnSync('taskkill', ['/pid', String(appProc.pid), '/T', '/F'], { windowsHide: true });
        } catch (_) {}
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

run().catch((e) => {
  console.error('\nOPEN FILE SMOKE FAILED:', (e && e.stack) || e);
  process.exit(1);
});
