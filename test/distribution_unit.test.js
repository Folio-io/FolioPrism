'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const ROOT_DIR = path.resolve(__dirname, '..');
const mainMod = require('../src/main');
const runtimeMod = require('../src/translator/runtime');
const packMod = require('../scripts/pack');

test('P3-4: compareSemver and sanitizeReleaseUrl handle versions, prereleases, and URL boundaries safely', () => {
  assert.equal(mainMod.compareSemver('1.6.0', '1.6.0'), 0);
  assert.equal(mainMod.compareSemver('v1.7.0', '1.6.0'), 1);
  assert.equal(mainMod.compareSemver('1.6.0', 'v1.6.1'), -1);
  assert.equal(mainMod.compareSemver('1.10.0', '1.2.9'), 1);
  assert.equal(mainMod.compareSemver('2.0.0', '1.99.99'), 1);
  assert.equal(mainMod.compareSemver('1.7.0', '1.7.0-rc.1'), 1);
  assert.equal(mainMod.compareSemver('1.7.0-beta.2', '1.7.0-beta.1'), 1);
  assert.equal(mainMod.compareSemver('1.7.0-rc.1', '1.7.0-beta.9'), 1);
  assert.equal(mainMod.compareSemver('invalid', '1.0.0'), -1);

  assert.equal(
    mainMod.sanitizeReleaseUrl('https://github.com/Folio-io/FolioPrism/releases/tag/v1.7.0'),
    'https://github.com/Folio-io/FolioPrism/releases/tag/v1.7.0'
  );
  assert.equal(
    mainMod.sanitizeReleaseUrl('https://evil.example/FolioPrism/releases'),
    'https://github.com/Folio-io/FolioPrism/releases'
  );
  assert.equal(
    mainMod.sanitizeReleaseUrl('javascript:alert(1)'),
    'https://github.com/Folio-io/FolioPrism/releases'
  );
});

test('P3-4: fetchLatestRelease parses GitHub API JSON, enforces size/status/timeout guards, and sanitizes html_url', async () => {
  function makeMockReq(behavior) {
    return (_url, _opts, cb) => {
      const req = new EventEmitter();
      req.destroy = () => {
        req.destroyed = true;
      };
      const res = new EventEmitter();
      res.destroy = () => {
        res.destroyed = true;
      };
      process.nextTick(() => behavior(req, res, cb));
      return req;
    };
  }

  // 1) Happy path with untrusted html_url downgraded to safe repo releases URL
  const ok = await mainMod.fetchLatestRelease({
    currentVersion: '1.6.0',
    requestFn: makeMockReq((_req, res, cb) => {
      res.statusCode = 200;
      cb(res);
      res.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            tag_name: 'v1.8.0',
            name: 'FolioPrism 1.8.0',
            html_url: 'https://phishing.example/download',
            body: 'Release highlights',
          })
        )
      );
      res.emit('end');
    }),
  });
  assert.equal(ok.tagName, 'v1.8.0');
  assert.equal(ok.version, '1.8.0');
  assert.equal(ok.htmlUrl, 'https://github.com/Folio-io/FolioPrism/releases');

  // 2) HTTP 403 rate limit error
  await assert.rejects(
    () =>
      mainMod.fetchLatestRelease({
        requestFn: makeMockReq((_req, res, cb) => {
          res.statusCode = 403;
          cb(res);
          res.emit('end');
        }),
      }),
    /HTTP 403/
  );

  // 3) Timeout aborts request
  await assert.rejects(
    () =>
      mainMod.fetchLatestRelease({
        requestFn: makeMockReq((req) => {
          req.emit('timeout');
        }),
      }),
    /超时/
  );
});

test('P3-4: checkForUpdates prompts user on update-available, up-to-date, and network failure', async () => {
  const opened = [];
  const boxes = [];
  const shellApi = { openExternal: (u) => opened.push(u) };

  // 1) Update available -> user clicks 前往下载 (0)
  const resNew = await mainMod.checkForUpdates({
    currentVersion: '1.6.0',
    fetcher: async () => ({
      tagName: 'v1.7.0',
      version: '1.7.0',
      htmlUrl: 'https://github.com/Folio-io/FolioPrism/releases/tag/v1.7.0',
    }),
    dialogApi: {
      showMessageBox: async (opts) => {
        boxes.push(opts);
        return { response: 0 };
      },
    },
    shellApi,
    win: null,
  });
  assert.equal(resNew.status, 'update-available');
  assert.equal(resNew.latestVersion, '1.7.0');
  assert.equal(opened.length, 1);
  assert.equal(opened[0], 'https://github.com/Folio-io/FolioPrism/releases/tag/v1.7.0');
  assert.ok(boxes[0].message.includes('v1.7.0'));

  // 2) Up to date -> does not open browser
  const resSame = await mainMod.checkForUpdates({
    currentVersion: '1.7.0',
    fetcher: async () => ({
      tagName: 'v1.7.0',
      version: '1.7.0',
      htmlUrl: 'https://github.com/Folio-io/FolioPrism/releases/tag/v1.7.0',
    }),
    dialogApi: { showMessageBox: async () => ({ response: 0 }) },
    shellApi,
    win: null,
  });
  assert.equal(resSame.status, 'up-to-date');
  assert.equal(opened.length, 1);

  // 3) Network error -> clicking 打开发布页 opens official releases page
  const resErr = await mainMod.checkForUpdates({
    currentVersion: '1.6.0',
    fetcher: async () => {
      throw new Error('ENOTFOUND api.github.com');
    },
    dialogApi: { showMessageBox: async () => ({ response: 0 }) },
    shellApi,
    win: null,
  });
  assert.equal(resErr.status, 'error');
  assert.equal(opened.length, 2);
  assert.equal(opened[1], 'https://github.com/Folio-io/FolioPrism/releases');

  // 4) Main menu wires 检查更新… and macOS open-file
  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'main', 'index.js'), 'utf8');
  assert.ok(mainSrc.includes("label: '检查更新…'"), 'Help menu must include 检查更新…');
  assert.ok(mainSrc.includes('checkForUpdates()'), 'Menu item must invoke checkForUpdates()');
  assert.ok(mainSrc.includes("app.on('open-file'"), 'Main process should support macOS open-file');
});

test('P3-4: runtime cross-platform helpers resolve which/where, uv tool dirs, and POSIX process-group kills', () => {
  // 1) whichBinary picks where.exe on win32 and which on darwin/linux
  const calls = [];
  const winHit = runtimeMod.whichBinary('uv', {
    platform: 'win32',
    execFileSync: (cmd, args) => {
      calls.push([cmd, args]);
      return 'C:\\tools\\uv.exe\r\n';
    },
    existsSync: (p) => p === 'C:\\tools\\uv.exe',
  });
  assert.equal(winHit, 'C:\\tools\\uv.exe');
  assert.deepEqual(calls[0], ['where.exe', ['uv']]);

  const macHit = runtimeMod.whichBinary('uv', {
    platform: 'darwin',
    execFileSync: (cmd, args) => {
      calls.push([cmd, args]);
      return '/opt/homebrew/bin/uv\n';
    },
    existsSync: (p) => p === '/opt/homebrew/bin/uv',
  });
  assert.equal(macHit, '/opt/homebrew/bin/uv');
  assert.deepEqual(calls[1], ['which', ['uv']]);

  // 2) uvToolDirs and uvToolBinCandidates cover win32, darwin, and linux
  const macBins = runtimeMod.uvToolBinCandidates('edge-tts', ['edge-tts'], {
    platform: 'darwin',
    env: {},
    home: '/Users/demo',
  });
  assert.ok(macBins.includes('/Users/demo/.local/share/uv/tools/edge-tts/bin/edge-tts'));
  assert.ok(macBins.includes('/Users/demo/Library/Application Support/uv/tools/edge-tts/bin/edge-tts'));

  const linuxBins = runtimeMod.uvToolBinCandidates('edge-tts', ['python', 'python3'], {
    platform: 'linux',
    env: { XDG_DATA_HOME: '/srv/xdg' },
    home: '/home/demo',
  });
  assert.equal(linuxBins[0], '/srv/xdg/uv/tools/edge-tts/bin/python');
  assert.ok(linuxBins.includes('/home/demo/.local/share/uv/tools/edge-tts/bin/python3'));

  const winBins = runtimeMod.uvToolBinCandidates('edge-tts', ['edge-tts.exe'], {
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' },
    home: 'C:\\Users\\demo',
  });
  assert.equal(winBins[0], 'C:\\Users\\demo\\AppData\\Roaming\\uv\\tools\\edge-tts\\Scripts\\edge-tts.exe');

  // 3) killProcessTree uses taskkill on win32 and process-group SIGTERM with fallback on POSIX
  const spawnCalls = [];
  runtimeMod.killProcessTree(
    { pid: 4321, exitCode: null, kill: () => assert.fail('should use taskkill on win32') },
    {
      platform: 'win32',
      spawn: (cmd, args) => {
        spawnCalls.push([cmd, args]);
        return { unref: () => {} };
      },
    }
  );
  assert.deepEqual(spawnCalls, [['taskkill', ['/pid', '4321', '/T', '/F']]]);

  const posixKills = [];
  runtimeMod.killProcessTree(
    { pid: 9876, exitCode: null, kill: () => assert.fail('group kill succeeded') },
    {
      platform: 'darwin',
      kill: (pid, sig) => posixKills.push([pid, sig]),
    }
  );
  assert.deepEqual(posixKills, [[-9876, 'SIGTERM']]);

  let fallbackKilled = '';
  runtimeMod.killProcessTree(
    {
      pid: 9877,
      exitCode: null,
      kill: (sig) => {
        fallbackKilled = sig;
      },
    },
    {
      platform: 'linux',
      kill: () => {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      },
    }
  );
  assert.equal(fallbackKilled, 'SIGTERM');
});

test('P3-4: scripts/pack.js supports win32/darwin/linux options and release.yml wires Inno Setup + macOS dmg', () => {
  assert.deepEqual(packMod.parsePackArgs([]), { platform: 'win32', arch: 'x64' });
  assert.deepEqual(packMod.parsePackArgs(['--platform=darwin', '--arch=arm64']), {
    platform: 'darwin',
    arch: 'arm64',
  });
  assert.deepEqual(packMod.parsePackArgs(['--platform', 'linux', '--arch', 'x64']), {
    platform: 'linux',
    arch: 'x64',
  });
  assert.throws(() => packMod.parsePackArgs(['--platform=solaris']), /Unsupported platform/);
  assert.throws(() => packMod.parsePackArgs(['--arch=ia32']), /Unsupported arch/);

  const macOpts = packMod.buildPackOptions({ platform: 'darwin', arch: 'arm64' });
  assert.equal(macOpts.platform, 'darwin');
  assert.equal(macOpts.arch, 'arm64');
  assert.equal(macOpts.appBundleId, 'com.folioprism.app');
  assert.equal(macOpts.win32metadata, undefined);

  assert.equal(packMod.shouldIgnore('/src/main/index.js'), false);
  assert.equal(packMod.shouldIgnore('/src/translator/python/__pycache__/tts.pyc'), true);
  assert.equal(packMod.shouldIgnore('/docs/CHANGELOG.md'), true);
  assert.equal(packMod.shouldIgnore('/test/fixtures/sample_two_column.pdf'), true);

  const releaseYml = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(releaseYml.includes('FolioPrism.iss'), 'release.yml must auto-compile Inno Setup installer');
  assert.ok(releaseYml.includes('SHA256SUMS.txt'), 'release.yml must generate SHA256SUMS.txt');
  assert.ok(releaseYml.includes('WIN_CERT_PFX_BASE64'), 'release.yml must provide optional code signing hook');
  assert.ok(releaseYml.includes('macos-latest') && releaseYml.includes('.dmg'), 'release.yml must build macOS dmg');
});
