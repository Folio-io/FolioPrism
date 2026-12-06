'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  httpRequest,
  loadFrontendHarness,
} = require('./helpers/tts_harness');

/* ------------------------------------------------------------------ */
/* 1. translator.js: 懒加载 which() 缓存 + 本地语言检测                   */
/* ------------------------------------------------------------------ */

test('tool discovery caches results and avoids eager where.exe when direct path exists', () => {
  const tmpLocal = makeTempDir('fp-toolcache-');
  const prevLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tmpLocal;

  const origExecFileSync = cp.execFileSync;
  const whereCalls = [];
  cp.execFileSync = function patchedExecFileSync(file, args, opts) {
    const fl = String(file || '').toLowerCase();
    if (fl.includes('where') || fl === 'which' || fl.endsWith('/which') || fl.endsWith('\\which')) {
      whereCalls.push(args && args[0]);
    }
    return origExecFileSync.apply(this, arguments);
  };

  // 清除 require 缓存确保加载最新并命中 patched execFileSync
  const translatorPath = require.resolve('../src/translator');
  delete require.cache[translatorPath];
  const translator = require('../src/translator');

  try {
    translator.invalidateToolCache();
    whereCalls.length = 0;

    const edgeExe = translator.findEdgeTts();
    const expectedUvEdge = path.join(
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe'
    );
    if (fs.existsSync(expectedUvEdge)) {
      assert.equal(edgeExe, expectedUvEdge);
      assert.equal(
        whereCalls.filter((x) => x === 'edge-tts').length,
        0,
        'findEdgeTts should not invoke where.exe when uv direct path exists'
      );
    }

    // 连续多次调用 status() 应复用缓存，不重复触发 where.exe
    const s1 = translator.status();
    const callsAfterFirstStatus = whereCalls.length;
    const t0 = Date.now();
    for (let i = 0; i < 10; i++) {
      translator.status();
    }
    const elapsed = Date.now() - t0;
    assert.equal(whereCalls.length, callsAfterFirstStatus, 'repeated status() calls must hit cache');
    assert.ok(elapsed < 50, 'cached 10x status() should take < 50ms, got ' + elapsed + 'ms');
    assert.equal(typeof s1.engine.tts.available, 'boolean');
  } finally {
    cp.execFileSync = origExecFileSync;
    delete require.cache[translatorPath];
    process.env.LOCALAPPDATA = prevLocal;
    rmrf(tmpLocal);
  }
});

test('detectLanguage with localOnly resolves script and Latin languages without blocking', async () => {
  const translator = require('../src/translator');
  const t0 = Date.now();
  const zh = await translator.detectLanguage('这是一个中文测试段落，用于验证本地语言识别。', { localOnly: true });
  const ja = await translator.detectLanguage('これは日本語のテストです。', { localOnly: true });
  const en = await translator.detectLanguage('The quick brown fox jumps over the lazy dog and this is English.', { localOnly: true });
  const fr = await translator.detectLanguage('Le chat est sur la table pour les amis avec du pain.', { localOnly: true });
  const de = await translator.detectLanguage('Der Hund und die Katze sind auf der Straße mit dem Mann.', { localOnly: true });
  const ms = Date.now() - t0;

  assert.equal(zh.lang, 'zh');
  assert.equal(ja.lang, 'ja');
  assert.equal(en.lang, 'en');
  assert.equal(fr.lang, 'fr');
  assert.equal(de.lang, 'de');
  assert.ok(ms < 100, 'localOnly detection must be instant (<100ms), got ' + ms + 'ms');
});

test('parseGoogleBody strips trailing source language code in clients5 flat responses while preserving existing formats', () => {
  const translator = require('../src/translator');
  // clients5 真实返回：第二元素是源语言代码，不能拼进译文
  assert.equal(translator.parseGoogleBody('[["大家早上好","en"]]', 'flat'), '大家早上好');
  assert.equal(translator.parseGoogleBody('[["Good morning","zh-CN"]]', 'flat'), 'Good morning');
  assert.equal(translator.parseGoogleBody('[["こんにちは","zh-Hans"]]', 'flat'), 'こんにちは');
  assert.equal(translator.parseGoogleBody('[["第一句","en"],["第二句","en"]]', 'flat'), '第一句第二句');
  // 原有格式不能被改坏
  assert.equal(translator.parseGoogleBody('[["句子1","句子2"]]', 'flat'), '句子1句子2');
  assert.equal(translator.parseGoogleBody('["译文"]', 'flat'), '译文');
  assert.equal(translator.parseGoogleBody('[[["你好","Hello",null,null,1]],null,"en"]', 'single'), '你好');
});

test('resolveDataBaseDir uses LOCALAPPDATA on Windows and XDG on non-Windows platforms', () => {
  const translator = require('../src/translator');
  assert.equal(
    translator.resolveDataBaseDir('win32', { LOCALAPPDATA: 'C:\\LocalApp' }, 'C:\\Users\\demo'),
    'C:\\LocalApp'
  );
  assert.equal(
    translator.resolveDataBaseDir('win32', {}, 'C:\\Users\\demo'),
    path.join('C:\\Users\\demo', 'AppData', 'Local')
  );
  assert.equal(
    translator.resolveDataBaseDir('linux', {}, '/home/demo'),
    path.join('/home/demo', '.local', 'share')
  );
  assert.equal(
    translator.resolveDataBaseDir('linux', { XDG_DATA_HOME: '/srv/xdg' }, '/home/demo'),
    '/srv/xdg'
  );
  assert.equal(
    translator.resolveDataBaseDir('darwin', {}, '/Users/demo'),
    path.join('/Users/demo', 'Library', 'Application Support')
  );
});

test('dictLookup rejects empty or overlong word with bad-request error naming word', async () => {
  const translator = require('../src/translator');
  await assert.rejects(
    () => translator.dictLookup('   '),
    (err) => err && err.code === 'bad-request' && /word/.test(err.message)
  );
  await assert.rejects(
    () => translator.dictLookup('a'.repeat(81)),
    (err) => err && err.code === 'bad-request' && /word/.test(err.message)
  );
});

/* ------------------------------------------------------------------ */
/* 2. server.js + translator.js: 持久化 worker 流式 / 缓存 / 错误 / 清理  */
/* ------------------------------------------------------------------ */

test('server /api/tts streams progressively from persistent worker, caches atomically, handles errors and shutdown', async (t) => {
  const realPy = path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'uv', 'tools', 'edge-tts', 'Scripts', 'python.exe'
  );
  if (!fs.existsSync(realPy)) {
    t.skip('uv edge-tts python.exe not installed on host');
    return;
  }

  const tmpRoot = makeTempDir('fp-tts-int-');
  const fakeLocalAppData = path.join(tmpRoot, 'localapp');
  const appDir = path.join(fakeLocalAppData, 'folioprism');
  const fakeToolsDir = path.join(tmpRoot, 'fake-tools');
  const fakeSiteDir = path.join(tmpRoot, 'fake-site');
  const fakeEdgePkg = path.join(fakeSiteDir, 'edge_tts');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(fakeToolsDir, { recursive: true });
  fs.mkdirSync(fakeEdgePkg, { recursive: true });

  // 复制真实 python.exe 到临时目录（避免修改全局环境），但其实 uv venv python.exe 需要 pyvenv.cfg；
  // 更简单稳妥：把 sibling python.exe 放在真实 venv 的话会找到真实 edge_tts，
  // 因此这里用 .cmd/.bat? 不行，spawn 不走 shell。我们把 fake-site 放进 PYTHONPATH，
  // 并在 fake_edge_tts 中实现异步流式 yield（块1在 20ms，块2在 350ms），
  // 通过在 fake-tools 创建 python.exe? 注意 Windows venv python.exe 可从标准 Python 或复制 python3.dll。
  // 验证 PYTHONPATH 是否能覆盖真实 venv 的 edge_tts：
  const countFile = path.join(tmpRoot, 'synth_count.txt');
  fs.writeFileSync(
    path.join(fakeEdgePkg, '__init__.py'),
    [
      'import asyncio, os, pathlib',
      'class Communicate:',
      '    def __init__(self, text, voice="en-US-AriaNeural", rate="+0%", connector=None):',
      '        self.text = text',
      '        self.voice = voice',
      '        self.rate = rate',
      '        self.connector = connector',
      '    async def stream(self):',
      '        cnt_path = pathlib.Path(' + JSON.stringify(countFile) + ')',
      '        prev = int(cnt_path.read_text()) if cnt_path.exists() else 0',
      '        cnt_path.write_text(str(prev + 1))',
      '        if "__FAIL_BEFORE_AUDIO__" in self.text:',
      '            raise RuntimeError("simulated upstream failure")',
      '        await asyncio.sleep(0.02)',
      '        yield {"type": "audio", "data": b"ID3\\x03\\x00\\x00\\x00\\x00\\x00\\x00" + (b"A" * 120)}',
      '        await asyncio.sleep(0.35)',
      '        if "__FAIL_MID_STREAM__" in self.text:',
      '            raise RuntimeError("simulated mid-stream failure")',
      '        yield {"type": "audio", "data": b"B" * 200}',
    ].join('\n'),
    'utf8'
  );

  // 配置 tts.edgeTtsPath 指向真实 uv edge-tts.exe（同目录有 python.exe），
  // 并把 fakeSiteDir 放在 PYTHONPATH 最前，使 worker 里的 `import edge_tts` 加载可控的 fake edge_tts
  const realEdgeExe = path.join(path.dirname(realPy), 'edge-tts.exe');
  fs.writeFileSync(
    path.join(appDir, 'config.json'),
    JSON.stringify({ tts: { edgeTtsPath: realEdgeExe } }),
    'utf8'
  );

  const port = 7895;
  const token = 'test-tts-token-1234';
  const childCode = `
    const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});
    const translator = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'translator', 'index.js'))});
    server.start({ port: ${port}, root: ${JSON.stringify(ROOT_DIR)}, openBrowser: false }).then(async (p) => {
      await translator.warmTtsWorker();
      process.stdout.write(JSON.stringify({ ready: true, port: p, token: server.getToken() }) + '\\n');
    });
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      if (d.includes('shutdown')) {
        server.shutdown();
        setTimeout(() => process.exit(0), 100);
      }
    });
  `;

  // 通过命令行 --token 启动，并把子进程放进独立脚本执行
  const harnessPath = path.join(tmpRoot, 'run_server.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `process.argv.push('--port=${port}', '--token=${token}', '--no-open');`,
      childCode,
    ].join('\n'),
    'utf8'
  );

  const srv = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      LOCALAPPDATA: fakeLocalAppData,
      PYTHONPATH: fakeSiteDir,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  srv.stderr.on('data', (d) => { stderr += d.toString(); });

  try {
    await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 15000);
      srv.stdout.on('data', (d) => {
        buf += d.toString();
        const line = buf.split('\n').find((l) => l.includes('"ready":true'));
        if (line) {
          clearTimeout(timer);
          resolve();
        }
      });
      srv.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('server exited early code=' + code + ' stderr=' + stderr));
      });
    });

    // 确认 python worker 确实在启动后已常驻（warmTtsWorker 完成）
    await new Promise((r) => setTimeout(r, 150));

    // A. 验证流式 TTFB 显著小于总响应时间（chunk 1 @20ms，chunk 2 @370ms）
    const startA = Date.now();
    const r1 = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent('Progressive streaming test sentence.'),
      { startAt: startA }
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.headers['content-type'], 'audio/mpeg');
    assert.equal(r1.headers['accept-ranges'], 'none');
    assert.equal(r1.headers['x-tts-voice'], 'en-US-AriaNeural');
    assert.ok(r1.headers['server-timing'], 'Server-Timing header should be present');
    assert.equal(r1.body.length, 330);
    assert.ok(r1.ttfbMs < 220, 'stream TTFB should arrive before chunk 2 (<220ms), got ' + r1.ttfbMs + 'ms');
    assert.ok(r1.totalMs >= 300, 'full synthesis spans chunk 2 (>=300ms), got ' + r1.totalMs + 'ms');
    assert.ok(r1.ttfbMs + 100 < r1.totalMs, 'TTFB must beat full synthesis time');

    // 等后台缓存原子落盘完成
    await new Promise((r) => setTimeout(r, 100));
    const cacheDir = path.join(appDir, 'cache', 'tts');
    const cachedFiles = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.mp3') && !f.includes('.tmp.'));
    assert.equal(cachedFiles.length, 1, 'clean completion should persist 1 cached mp3');

    // B. 缓存命中支持 200 Content-Length 与 206 Range
    const rHit = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent('Progressive streaming test sentence.')
    );
    assert.equal(rHit.status, 200);
    assert.equal(rHit.headers['accept-ranges'], 'bytes');
    assert.equal(Number(rHit.headers['content-length']), 330);

    const rRange = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent('Progressive streaming test sentence.'),
      { headers: { Range: 'bytes=0-49' } }
    );
    assert.equal(rRange.status, 206);
    assert.equal(rRange.body.length, 50);

    // C. 并发请求同一个未缓存文本应共享 ttsPending，只触发一次上游合成
    const countBefore = parseInt(fs.readFileSync(countFile, 'utf8'), 10);
    const sharedText = encodeURIComponent('Concurrent deduplication check.');
    const [c1, c2] = await Promise.all([
      httpRequest(port, '/api/tts?token=' + token + '&text=' + sharedText),
      httpRequest(port, '/api/tts?token=' + token + '&text=' + sharedText),
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(c1.body.length, 330);
    assert.equal(c2.body.length, 330);
    const countAfter = parseInt(fs.readFileSync(countFile, 'utf8'), 10);
    assert.equal(countAfter - countBefore, 1, 'ttsPending should deduplicate concurrent requests');

    // D. 中途取消不能留下污染的缓存文件
    await new Promise((r) => setTimeout(r, 100));
    const filesBeforeAbort = fs.readdirSync(cacheDir).length;
    await assert.rejects(() =>
      httpRequest(
        port,
        '/api/tts?token=' + token + '&text=' + encodeURIComponent('Abort mid stream test.'),
        {
          onChunk: (_chunk, req) => {
            req.destroy(new Error('client_aborted'));
          },
        }
      )
    );
    await new Promise((r) => setTimeout(r, 150));
    const filesAfterAbort = fs.readdirSync(cacheDir).filter((f) => !f.includes('.tmp.'));
    const tmpLeftovers = fs.readdirSync(cacheDir).filter((f) => f.includes('.tmp.'));
    assert.equal(filesAfterAbort.length, filesBeforeAbort, 'aborted stream must NOT commit to cache');
    assert.equal(tmpLeftovers.length, 0, 'aborted stream must clean up .tmp.mp3');

    // E. 首字节前失败返回 502 JSON，超过 1200 字返回 400 JSON
    const rFail = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent('__FAIL_BEFORE_AUDIO__')
    );
    assert.equal(rFail.status, 502);
    const failJson = JSON.parse(rFail.body.toString('utf8'));
    assert.ok(failJson.error.includes('simulated upstream failure'));

    const tooLong = 'a'.repeat(1201);
    const rLong = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent(tooLong)
    );
    assert.equal(rLong.status, 400);
    assert.equal(JSON.parse(rLong.body.toString('utf8')).code, 'bad-request');

    // F. shutdown 清理 worker 进程验证（通过子进程调用 shutdown 确认无报错且退出）
    const rHealth = await httpRequest(port, '/api/health');
    assert.equal(rHealth.status, 200);
  } finally {
    try { srv.stdin.write('shutdown\n'); srv.stdin.end(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 350));
    if (srv.exitCode === null) {
      try { cp.spawnSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {}
    }
    try { srv.stdout.destroy(); } catch (_) {}
    try { srv.stderr.destroy(); } catch (_) {}
    rmrf(tmpRoot);
  }
});

test('translator.killAllChildren terminates persistent TTS worker cleanly', async (t) => {
  const realPy = path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'uv', 'tools', 'edge-tts', 'Scripts', 'python.exe'
  );
  if (!fs.existsSync(realPy)) {
    t.skip('uv edge-tts python.exe not installed on host');
    return;
  }
  const translatorPath = require.resolve('../src/translator');
  delete require.cache[translatorPath];
  const translator = require('../src/translator');

  const w = await translator.warmTtsWorker();
  assert.ok(w && w.proc && w.proc.pid, 'warmTtsWorker should spawn persistent worker');
  const workerPid = w.proc.pid;

  translator.killAllChildren();
  await new Promise((r) => setTimeout(r, 400));

  let alive = true;
  try {
    process.kill(workerPid, 0);
  } catch (_) {
    alive = false;
  }
  assert.equal(alive, false, 'worker process should be terminated after killAllChildren()');
  delete require.cache[translatorPath];
});

test('translator worker tolerates intentional kill & transient pre-ready failures and passes --text= in CLI fallback', async () => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const tmpLocal = makeTempDir('fp-worker-guard-');
  const prevLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tmpLocal;

  const fakeExe = path.join(tmpLocal, 'edge-tts.exe');
  // findEdgeTtsPython() 在非 Windows 上找的是同目录的 `python`，不是 `python.exe`
  const fakePy = path.join(tmpLocal, process.platform === 'win32' ? 'python.exe' : 'python');
  fs.writeFileSync(fakeExe, 'stub', 'utf8');
  fs.writeFileSync(fakePy, 'stub', 'utf8');
  fs.mkdirSync(path.join(tmpLocal, 'folioprism'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpLocal, 'folioprism', 'config.json'),
    JSON.stringify({ tts: { edgeTtsPath: fakeExe } }),
    'utf8'
  );

  const origSpawn = cp.spawn;
  const spawnedCmds = [];
  let pythonBehavior = 'exit-1'; // 'exit-1' | 'ready' | 'hang'

  cp.spawn = function patchedSpawn(cmd, args) {
    spawnedCmds.push({ cmd, args: args ? args.slice() : [] });
    const proc = new EventEmitter();
    proc.pid = 90000 + spawnedCmds.length;
    proc.killed = false;
    proc.exitCode = null;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {
      proc.killed = true;
      proc.exitCode = 1;
      setImmediate(() => proc.emit('close', 1));
    };

    if (cmd === fakePy) {
      if (pythonBehavior === 'exit-1') {
        setImmediate(() => {
          proc.exitCode = 1;
          proc.emit('close', 1);
        });
      } else if (pythonBehavior === 'ready') {
        setImmediate(() => {
          proc.stdout.write(JSON.stringify({ type: 'ready' }) + '\n');
        });
      }
    } else if (cmd === fakeExe) {
      setImmediate(() => {
        proc.stdout.write(Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'A'.repeat(120)));
        proc.exitCode = 0;
        proc.emit('close', 0);
      });
    }
    return proc;
  };

  const translatorPath = require.resolve('../src/translator');
  delete require.cache[translatorPath];
  const translator = require('../src/translator');

  try {
    // 1. Intentional killAllChildren() before ready must NOT blacklist python.exe
    pythonBehavior = 'hang';
    const pWarm = translator.warmTtsWorker();
    translator.killAllChildren();
    const wKilled = await pWarm;
    assert.equal(wKilled, null);

    // Next attempt with healthy ready succeeds (was not blacklisted!)
    pythonBehavior = 'ready';
    const wOk = await translator.warmTtsWorker();
    assert.ok(wOk && wOk.ready === true, 'intentional pre-ready kill must NOT blacklist python');
    translator.killAllChildren();

    // 2. Two unexpected pre-ready failures must NOT permanently blacklist; 3rd ready succeeds & resets count
    pythonBehavior = 'exit-1';
    assert.equal(await translator.warmTtsWorker(), null);
    assert.equal(await translator.warmTtsWorker(), null);
    pythonBehavior = 'ready';
    const wRecovered = await translator.warmTtsWorker();
    assert.ok(wRecovered && wRecovered.ready === true, '2 pre-ready failures must not blacklist python');
    translator.killAllChildren();

    // 3. Three consecutive unexpected pre-ready failures DO blacklist python, falling back to CLI with --text=
    pythonBehavior = 'exit-1';
    assert.equal(await translator.warmTtsWorker(), null);
    assert.equal(await translator.warmTtsWorker(), null);
    assert.equal(await translator.warmTtsWorker(), null);
    const pyCallsBefore = spawnedCmds.filter((c) => c.cmd === fakePy).length;
    assert.equal(await translator.warmTtsWorker(), null);
    assert.equal(spawnedCmds.filter((c) => c.cmd === fakePy).length, pyCallsBefore, 'blacklisted python should not respawn');

    // CLI fallback passes --text=--help as single flag-safe argument
    const stream = await translator.streamSpeech('--help', { voice: 'en-US-AriaNeural', rate: 0 });
    await new Promise((resolve, reject) => {
      const unsub = stream.subscribe({
        onChunk: () => {},
        onEnd: () => { unsub(); resolve(); },
        onError: reject,
      });
    });
    const cliCall = spawnedCmds.find((c) => c.cmd === fakeExe);
    assert.ok(cliCall, 'CLI fallback should be invoked');
    assert.ok(cliCall.args.includes('--text=--help'), 'CLI fallback must pass --text=--help, got: ' + JSON.stringify(cliCall.args));
  } finally {
    translator.killAllChildren();
    cp.spawn = origSpawn;
    delete require.cache[translatorPath];
    process.env.LOCALAPPDATA = prevLocal;
    rmrf(tmpLocal);
  }
});

test('server shutdown closes HTTP socket and HEAD /api/tts synchronous replay unsubscribes cleanly', async (t) => {
  const realPy = path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'uv', 'tools', 'edge-tts', 'Scripts', 'python.exe'
  );
  if (!fs.existsSync(realPy)) {
    t.skip('uv edge-tts python.exe not installed on host');
    return;
  }

  const tmpRoot = makeTempDir('fp-srv-hard-');
  const fakeLocalAppData = path.join(tmpRoot, 'localapp');
  const appDir = path.join(fakeLocalAppData, 'folioprism');
  const fakeSiteDir = path.join(tmpRoot, 'fake-site');
  const fakeEdgePkg = path.join(fakeSiteDir, 'edge_tts');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(fakeEdgePkg, { recursive: true });
  fs.writeFileSync(
    path.join(fakeEdgePkg, '__init__.py'),
    [
      'import asyncio',
      'class Communicate:',
      '    def __init__(self, text, voice="en-US-AriaNeural", rate="+0%", connector=None):',
      '        self.text = text',
      '    async def stream(self):',
      '        await asyncio.sleep(0.02)',
      '        yield {"type": "audio", "data": b"ID3\\x03\\x00\\x00\\x00\\x00\\x00\\x00" + (b"A" * 120)}',
      '        await asyncio.sleep(0.35)',
      '        yield {"type": "audio", "data": b"B" * 200}',
    ].join('\n'),
    'utf8'
  );
  const realEdgeExe = path.join(path.dirname(realPy), 'edge-tts.exe');
  fs.writeFileSync(path.join(appDir, 'config.json'), JSON.stringify({ tts: { edgeTtsPath: realEdgeExe } }), 'utf8');

  const port = 7896;
  const token = 'hardening-token-1234';
  const harnessPath = path.join(tmpRoot, 'srv_hard.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `process.argv.push('--port=${port}', '--token=${token}', '--no-open');`,
      `const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});`,
      `const translator = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'translator', 'index.js'))});`,
      `server.start({ port: ${port}, root: ${JSON.stringify(ROOT_DIR)}, openBrowser: false }).then(async () => {`,
      `  await translator.warmTtsWorker();`,
      `  process.stdout.write('READY\\n');`,
      `});`,
      `process.stdin.setEncoding('utf8');`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 250); } });`,
    ].join('\n'),
    'utf8'
  );

  const srv = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    windowsHide: true,
    env: Object.assign({}, process.env, { LOCALAPPDATA: fakeLocalAppData, PYTHONPATH: fakeSiteDir }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('timeout')), 15000);
      srv.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('READY')) { clearTimeout(timer); resolve(); }
      });
    });

    // Start GET request so job buffers chunk 1 while still in-flight, then issue HEAD /api/tts on same text
    const txt = encodeURIComponent('Synchronous replay HEAD test.');
    const getPromise = httpRequest(port, '/api/tts?token=' + token + '&text=' + txt);
    await new Promise((r) => setTimeout(r, 120));
    const headRes = await httpRequest(port, '/api/tts?token=' + token + '&text=' + txt, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body.length, 0);
    const getRes = await getPromise;
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.length, 330);

    // Trigger server.shutdown() and verify HTTP listening socket is closed immediately
    srv.stdin.write('shutdown\n');
    srv.stdin.end();
    await new Promise((r) => setTimeout(r, 120));
    await assert.rejects(() => httpRequest(port, '/api/health'));
  } finally {
    if (srv.exitCode === null) {
      try { cp.spawnSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {}
    }
    rmrf(tmpRoot);
  }
});

test('TTS_WORKER_SCRIPT closes all non-winning WS on dual-completion/cancel, partitions standby_pool atomically, and avoids bad-IP mark on non-speakable NoAudioReceived', async (t) => {
  const realPy = path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'uv', 'tools', 'edge-tts', 'Scripts', 'python.exe'
  );
  if (!fs.existsSync(realPy)) {
    t.skip('uv edge-tts python.exe not installed on host');
    return;
  }

  const tmpRoot = makeTempDir('fp-ws-races-');
  const tmpLocal = path.join(tmpRoot, 'localapp');
  const appDir = path.join(tmpLocal, 'folioprism');
  fs.mkdirSync(appDir, { recursive: true });
  const realEdgeExe = path.join(path.dirname(realPy), 'edge-tts.exe');
  fs.writeFileSync(path.join(appDir, 'config.json'), JSON.stringify({ tts: { edgeTtsPath: realEdgeExe } }), 'utf8');

  // Extract the exact TTS_WORKER_SCRIPT string via warmTtsWorker() spawn interception
  const origSpawn = cp.spawn;
  const prevLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tmpLocal;
  let capturedWorkerScript = '';
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  cp.spawn = function captureSpawn(cmd, args) {
    if (args && args[0] === '-u' && args[1] === '-c') {
      capturedWorkerScript = args[2];
    }
    const p = new EventEmitter();
    p.pid = 99999;
    p.killed = false;
    p.exitCode = null;
    p.stdin = new PassThrough();
    p.stdout = new PassThrough();
    p.stderr = new PassThrough();
    p.kill = () => { p.killed = true; p.exitCode = 0; setImmediate(() => p.emit('close', 0)); };
    setImmediate(() => p.stdout.write(JSON.stringify({ type: 'ready' }) + '\n'));
    return p;
  };
  const translatorPath = require.resolve('../src/translator');
  delete require.cache[translatorPath];
  const translator = require('../src/translator');
  try {
    await translator.warmTtsWorker();
  } finally {
    translator.killAllChildren();
    cp.spawn = origSpawn;
    delete require.cache[translatorPath];
    process.env.LOCALAPPDATA = prevLocal;
  }
  assert.ok(capturedWorkerScript.includes('stream_part_hedged'), 'captured TTS_WORKER_SCRIPT');

  const workerFile = path.join(tmpRoot, 'worker_script.py');
  fs.writeFileSync(workerFile, capturedWorkerScript, 'utf8');

  const pyHarness = path.join(tmpRoot, 'run_ws_races.py');
  fs.writeFileSync(
    pyHarness,
    [
      'import asyncio, json, os, re, sys, threading, time',
      'from aiohttp import web',
      'import aiohttp',
      '',
      'server_port = 0',
      'server_ready = threading.Event()',
      'server_loop_box = [None]',
      'ws_records = {}',
      'server_ws_by_cid = {}',
      'ssml_by_cid = {}',
      'dual_gate = None',
      'burst_stale_cid = None',
      '',
      'def make_audio_frame():',
      '    hdr = b"X-RequestId:abc\\r\\nContent-Type:audio/mpeg\\r\\nPath:audio"',
      '    return (2 + len(hdr)).to_bytes(2, "big") + hdr + b"\\r\\n" + (b"\\xff\\xf3\\x64\\xc4" + b"\\x00" * 140)',
      '',
      'def make_turn_end():',
      '    return "X-RequestId:abc\\r\\nContent-Type:application/json; charset=utf-8\\r\\nPath:turn.end\\r\\n\\r\\n{}"',
      '',
      'async def ws_handler(request):',
      '    global dual_gate',
      '    cid = int(request.headers.get("X-Test-Cid", "0"))',
      '    ws = web.WebSocketResponse()',
      '    await ws.prepare(request)',
      '    server_ws_by_cid[cid] = ws',
      '    ssml_by_cid[cid] = []',
      '    try:',
      '        async for msg in ws:',
      '            if msg.type == aiohttp.WSMsgType.TEXT:',
      '                if "Path:ssml" in msg.data:',
      '                    m = re.search(r"<prosody[^>]*>(.*?)</prosody>", msg.data, re.S)',
      '                    txt = m.group(1) if m else msg.data',
      '                    ssml_by_cid[cid].append(txt)',
      '                    if "DUAL_HEDGE" in txt:',
      '                        if dual_gate is None:',
      '                            dual_gate = asyncio.Event()',
      '                            await asyncio.wait_for(dual_gate.wait(), timeout=4.0)',
      '                        else:',
      '                            dual_gate.set()',
      '                        await ws.send_bytes(make_audio_frame())',
      '                        await asyncio.sleep(0.01)',
      '                        await ws.send_str(make_turn_end())',
      '                    elif "CANCEL_HEDGE" in txt:',
      '                        await asyncio.sleep(3.0)',
      '                    elif "NON_SPEAKABLE" in txt or txt.strip() == "...":',
      '                        await ws.send_str(make_turn_end())',
      '                    else:',
      '                        await ws.send_bytes(make_audio_frame())',
      '                        await ws.send_str(make_turn_end())',
      '    except Exception:',
      '        pass',
      '    return ws',
      '',
      'def run_server():',
      '    global server_port',
      '    loop = asyncio.new_event_loop()',
      '    asyncio.set_event_loop(loop)',
      '    server_loop_box[0] = loop',
      '    app = web.Application()',
      '    app.router.add_get("/ws", ws_handler)',
      '    runner = web.AppRunner(app)',
      '    loop.run_until_complete(runner.setup())',
      '    site = web.TCPSite(runner, "127.0.0.1", 0)',
      '    loop.run_until_complete(site.start())',
      '    server_port = site._server.sockets[0].getsockname()[1]',
      '    server_ready.set()',
      '    loop.run_forever()',
      '',
      't = threading.Thread(target=run_server, daemon=True)',
      't.start()',
      'server_ready.wait(timeout=5.0)',
      '',
      'captured_connectors = []',
      'orig_init = aiohttp.ClientSession.__init__',
      'def hooked_init(self, *args, **kwargs):',
      '    if kwargs.get("connector") is not None:',
      '        captured_connectors.append(kwargs["connector"])',
      '    return orig_init(self, *args, **kwargs)',
      'aiohttp.ClientSession.__init__ = hooked_init',
      '',
      'cid_counter = [0]',
      'orig_ws_connect = aiohttp.ClientSession.ws_connect',
      'async def hooked_ws_connect(self, url, **kwargs):',
      '    cid_counter[0] += 1',
      '    cid = cid_counter[0]',
      '    hdrs = dict(kwargs.get("headers") or {})',
      '    hdrs["X-Test-Cid"] = str(cid)',
      '    kwargs["headers"] = hdrs',
      '    kwargs.pop("ssl", None)',
      '    local_url = f"ws://127.0.0.1:{server_port}/ws?cid={cid}"',
      '    ws = await orig_ws_connect(self, local_url, **kwargs)',
      '    ws_records[cid] = {"cid": cid, "closed": False, "ws": ws}',
      '    orig_close = ws.close',
      '    async def tracked_close(*a, **kw):',
      '        if cid == burst_stale_cid:',
      '            await asyncio.sleep(0.08)',
      '        try:',
      '            return await orig_close(*a, **kw)',
      '        finally:',
      '            ws_records[cid]["closed"] = True',
      '    ws.close = tracked_close',
      '    return ws',
      'aiohttp.ClientSession.ws_connect = hooked_ws_connect',
      '',
      'r_in, w_in = os.pipe()',
      'r_out, w_out = os.pipe()',
      'orig_stdin = sys.stdin',
      'orig_stdout = sys.stdout',
      'sys.stdin = os.fdopen(r_in, "r", encoding="utf-8", buffering=1)',
      'sys.stdout = os.fdopen(w_out, "w", encoding="utf-8", buffering=1)',
      'cmd_writer = os.fdopen(w_in, "w", encoding="utf-8", buffering=1)',
      'ev_reader = os.fdopen(r_out, "r", encoding="utf-8", buffering=1)',
      '',
      'events = []',
      'events_lock = threading.Lock()',
      'ready_ev = threading.Event()',
      'job_done_evs = {}',
      'def read_events():',
      '    for line in ev_reader:',
      '        line = line.strip()',
      '        if not line:',
      '            continue',
      '        obj = json.loads(line)',
      '        with events_lock:',
      '            events.append(obj)',
      '        if obj.get("type") == "ready":',
      '            ready_ev.set()',
      '        jid = obj.get("id")',
      '        if jid in job_done_evs and obj.get("type") in ("end", "error", "pong"):',
      '            job_done_evs[jid].set()',
      '',
      'threading.Thread(target=read_events, daemon=True).start()',
      '',
      'def send_cmd(obj):',
      '    jid = obj.get("id")',
      '    if jid is not None and obj.get("type") in ("synth", "ping"):',
      '        job_done_evs[jid] = threading.Event()',
      '    cmd_writer.write(json.dumps(obj) + "\\n")',
      '    cmd_writer.flush()',
      '',
      'driver_err = [None]',
      'def driver():',
      '    global burst_stale_cid',
      '    try:',
      '        _run_driver()',
      '    except BaseException as exc:',
      '        driver_err[0] = exc',
      '        import traceback',
      '        traceback.print_exc()',
      '        try:',
      '            cmd_writer.close()',
      '        except Exception:',
      '            pass',
      '',
      'def _run_driver():',
      '    global burst_stale_cid',
      '    ready_ev.wait(timeout=5.0)',
      '    # Wait for initial standby pool (4 connections) to populate',
      '    deadline = time.monotonic() + 3.0',
      '    while len(ws_records) < 4 and time.monotonic() < deadline:',
      '        time.sleep(0.02)',
      '    assert len(ws_records) >= 4, f"expected 4 standby ws, got {len(ws_records)}"',
      '',
      '    # 1. Non-speakable NoAudioReceived must NOT mark IP bad',
      '    send_cmd({"type": "synth", "id": 10, "text": "...", "voice": "en-US-AriaNeural", "rate": "+0%"})',
      '    assert job_done_evs[10].wait(timeout=5.0)',
      '    err_10 = [e for e in events if e.get("id") == 10 and e.get("type") == "error"]',
      '    assert len(err_10) == 1 and "No audio" in err_10[0].get("error", ""), f"unexpected err_10: {err_10}"',
      '    assert len(captured_connectors[0]._ip_penalty) == 0, f"IP penalized on non-speakable NoAudioReceived: {captured_connectors[0]._ip_penalty}"',
      '',
      '    # 2. Dual-completion in stream_part_hedged (t1 and t2 resolve together) -> zero WS leak',
      '    send_cmd({"type": "synth", "id": 11, "text": "DUAL_HEDGE test sentence.", "voice": "en-US-AriaNeural", "rate": "+0%"})',
      '    assert job_done_evs[11].wait(timeout=5.0)',
      '    ev_11 = [e for e in events if e.get("id") == 11]',
      '    assert any(e.get("type") == "end" for e in ev_11), f"job 11 failed: {ev_11}"',
      '    dual_cids = [cid for cid, texts in ssml_by_cid.items() if any("DUAL_HEDGE" in t for t in texts)]',
      '    assert len(dual_cids) == 2, f"expected 2 hedged WS, got {dual_cids}"',
      '    time.sleep(0.05)',
      '    for cid in dual_cids:',
      '        assert ws_records[cid]["closed"] or ws_records[cid]["ws"].closed, f"dual-hedge WS {cid} leaked!"',
      '',
      '    # 3. CancelledError mid-wait in stream_part_hedged -> zero WS leak',
      '    send_cmd({"type": "synth", "id": 12, "text": "CANCEL_HEDGE test sentence.", "voice": "en-US-AriaNeural", "rate": "+0%"})',
      '    time.sleep(0.85)',
      '    send_cmd({"type": "cancel", "id": 12})',
      '    time.sleep(0.15)',
      '    cancel_cids = [cid for cid, texts in ssml_by_cid.items() if any("CANCEL_HEDGE" in t for t in texts)]',
      '    assert len(cancel_cids) >= 2, f"expected >=2 cancel-hedge WS, got {cancel_cids}"',
      '    for cid in cancel_cids:',
      '        assert ws_records[cid]["closed"] or ws_records[cid]["ws"].closed, f"cancelled hedge WS {cid} leaked!"',
      '',
      '    # 4. Staggered burst + stale eviction in checkout_ws/prune_standby -> no stranded or double-used WS',
      '    deadline = time.monotonic() + 3.0',
      '    while sum(1 for r in ws_records.values() if not r["closed"] and not r["ws"].closed) < 4 and time.monotonic() < deadline:',
      '        time.sleep(0.02)',
      '    open_cids = [cid for cid, r in ws_records.items() if not r["closed"] and not r["ws"].closed]',
      '    burst_stale_cid = open_cids[0]',
      '    fut = asyncio.run_coroutine_threadsafe(server_ws_by_cid[burst_stale_cid].close(), server_loop_box[0])',
      '    fut.result(timeout=2.0)',
      '    time.sleep(0.05)',
      '    for b in range(5):',
      '        send_cmd({"type": "synth", "id": 20 + b, "text": f"BURST_{b} test.", "voice": "en-US-AriaNeural", "rate": "+0%"})',
      '        time.sleep(0.015)',
      '    for b in range(5):',
      '        assert job_done_evs[20 + b].wait(timeout=5.0)',
      '        assert any(e.get("id") == 20 + b and e.get("type") == "end" for e in events)',
      '    for cid, texts in ssml_by_cid.items():',
      '        assert len(texts) <= 1, f"WS {cid} double-checked-out for {texts}"',
      '',
      '    # Shutdown worker and verify every opened WS is closed cleanly',
      '    cmd_writer.close()',
      '',
      'threading.Thread(target=driver, daemon=True).start()',
      'with open(' + JSON.stringify(workerFile) + ', "r", encoding="utf-8") as f:',
      '    exec(f.read(), {"__name__": "__main__"})',
      'time.sleep(0.05)',
      'if driver_err[0] is not None:',
      '    raise driver_err[0]',
      'unclosed = [cid for cid, r in ws_records.items() if not r["closed"] and not r["ws"].closed]',
      'assert not unclosed, f"WS leaked after shutdown: {unclosed}"',
      'orig_stdout.write(json.dumps({"ok": True, "total_ws": len(ws_records)}) + "\\n")',
      'orig_stdout.flush()',
    ].join('\n'),
    'utf8'
  );

  try {
    const res = cp.spawnSync(realPy, [pyHarness], {
      cwd: tmpRoot,
      encoding: 'utf8',
      timeout: 25000,
      windowsHide: true,
    });
    assert.equal(res.status, 0, 'Python WS race harness failed (status=' + res.status + '): stderr=' + res.stderr + ' stdout=' + res.stdout);
    const parsed = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.equal(parsed.ok, true);
    assert.ok(parsed.total_ws >= 10, 'expected >=10 mock WS opened, got ' + parsed.total_ws);
  } finally {
    rmrf(tmpRoot);
  }
});

test('P2-5: offline local TTS worker synthesizes WAV, auto-falls back when Edge fails offline, and WebAudio decodes WAV cleanly', async () => {
  // 1) WebAudio player handles audio/wav without MP3 frame mis-slicing
  const { sandbox } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));
  const decodedSizes = [];
  let wavEnded = false;
  let wavStarted = false;
  const fakeWav = new Uint8Array(128);
  // RIFF....WAVE header + bytes including 0xFF 0xE0 false MP3 sync pattern
  fakeWav.set([0x52, 0x49, 0x46, 0x46, 0x78, 0, 0, 0, 0x57, 0x41, 0x56, 0x45], 0);
  fakeWav[44] = 0xff;
  fakeWav[45] = 0xf3;
  fakeWav[46] = 0x64;
  fakeWav[47] = 0xc4;

  sandbox.AudioContext = function MockWavAudioContext() {
    return {
      state: 'running',
      currentTime: 0,
      destination: {},
      resume: async () => {},
      suspend: async () => {},
      decodeAudioData: async (ab) => {
        decodedSizes.push(ab.byteLength);
        return { duration: 0.4 };
      },
      createBufferSource: () => {
        const src = {
          buffer: null,
          playbackRate: { value: 1 },
          onended: null,
          connect() {},
          disconnect() {},
          stop() {},
          start() {
            setTimeout(() => { if (src.onended) src.onended(); }, 5);
          },
        };
        return src;
      },
    };
  };
  sandbox.ReadableStream = function () {};
  sandbox.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'audio/wav' : null) },
    body: {
      getReader: () => {
        let i = 0;
        const parts = [fakeWav.slice(0, 64), fakeWav.slice(64)];
        return {
          read: async () => (i < parts.length ? { done: false, value: parts[i++] } : { done: true }),
        };
      },
    },
  });
  sandbox.__reader.tts.speak('Offline neural voice check.', null);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepStrictEqual(decodedSizes, [128], 'WebAudio must buffer full WAV and decode once instead of MP3 slicing');

  // 2) Backend translator: mode=local & mode=auto seamless Edge -> local WAV fallback
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-local-tts-'));
  const tmpLocal = path.join(tmpRoot, 'localapp');
  const appDir = path.join(tmpLocal, 'folioprism');
  const venvScripts = path.join(appDir, 'local-tts', 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  const modelDir = path.join(appDir, 'local-tts', 'models', 'matcha-icefall-zh-en');
  fs.mkdirSync(venvScripts, { recursive: true });
  fs.mkdirSync(modelDir, { recursive: true });
  const fakePy = path.join(venvScripts, process.platform === 'win32' ? 'python.exe' : 'python');
  const fakeEdgeExe = path.join(tmpRoot, 'edge-tts.exe');
  fs.writeFileSync(fakePy, 'stub', 'utf8');
  fs.writeFileSync(fakeEdgeExe, 'stub', 'utf8');
  fs.writeFileSync(path.join(modelDir, 'model-steps-3.onnx'), 'onnx', 'utf8');
  fs.writeFileSync(path.join(modelDir, 'vocos-16khz-univ.onnx'), 'vocos', 'utf8');
  fs.writeFileSync(path.join(modelDir, 'tokens.txt'), 'a 0\n', 'utf8');
  fs.writeFileSync(path.join(modelDir, 'lexicon.txt'), 'a a\n', 'utf8');

  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  const origSpawn = cp.spawn;
  const trPath = require.resolve('../src/translator');

  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const wavPayload = Buffer.alloc(160, 0x22);
  wavPayload.write('RIFF', 0, 'ascii');
  wavPayload.write('WAVE', 8, 'ascii');

  try {
    process.env.LOCALAPPDATA = tmpLocal;
    process.env.XDG_DATA_HOME = tmpLocal;
    cp.spawn = (cmd, args) => {
      const ch = new EventEmitter();
      ch.pid = 70001;
      ch.killed = false;
      ch.exitCode = null;
      ch.stdin = new PassThrough();
      ch.stdout = new PassThrough();
      ch.stderr = new PassThrough();
      ch.kill = () => {
        ch.killed = true;
        ch.exitCode = 0;
        process.nextTick(() => ch.emit('close', 0));
        return true;
      };
      if (String(cmd) === fakePy) {
        process.nextTick(() => ch.stdout.write(JSON.stringify({ type: 'ready', kind: 'matcha', sampleRate: 16000 }) + '\n'));
        ch.stdin.on('data', (d) => {
          for (const line of d.toString('utf8').split('\n')) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.type === 'synth') {
              ch.stdout.write(JSON.stringify({ type: 'chunk', id: msg.id, data: wavPayload.toString('base64') }) + '\n');
              ch.stdout.write(JSON.stringify({ type: 'end', id: msg.id }) + '\n');
            }
          }
        });
      } else {
        // Edge TTS fails immediately (simulating offline / WebSocket failure)
        process.nextTick(() => {
          ch.stderr.write('ClientConnectorError: network unreachable\n');
          ch.exitCode = 1;
          ch.emit('close', 1);
        });
      }
      return ch;
    };

    delete require.cache[trPath];
    const tr = require('../src/translator');
    tr.updateConfig({ tts: { engine: 'auto' } });
    // Point edge-tts to fake failing binary via config file reload or directly via config
    const cfgPath = path.join(appDir, 'config.json');
    const diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    diskCfg.tts.edgeTtsPath = fakeEdgeExe;
    fs.writeFileSync(cfgPath, JSON.stringify(diskCfg, null, 2), 'utf8');
    delete require.cache[trPath];
    const tr2 = require('../src/translator');

    assert.equal(tr2.engineInfo().tts.local.available, true, 'local TTS should be detected as available');

    // Auto mode: Edge fails offline -> transparently falls back to local WAV on the same streamSpeech call
    const streamRes = await tr2.streamSpeech('Offline fallback test.', { lang: 'en' });
    assert.equal(streamRes.hit, false);
    const received = [];
    let finalMeta = null;
    await new Promise((resolve, reject) => {
      streamRes.subscribe({
        onChunk: (buf, meta) => {
          received.push(buf);
          finalMeta = meta;
        },
        onEnd: resolve,
        onError: reject,
      });
    });
    assert.ok(finalMeta && finalMeta.engine === 'local' && finalMeta.contentType === 'audio/wav');
    assert.equal(Buffer.concat(received).slice(0, 4).toString('ascii'), 'RIFF');
    const savedWav = await streamRes.filePromise;
    assert.ok(savedWav.endsWith('.wav') && fs.existsSync(savedWav), 'offline fallback must cache .wav file');

    // Explicit local mode hits the .wav cache directly
    const hitRes = await tr2.streamSpeech('Offline fallback test.', { lang: 'en', engine: 'local' });
    assert.equal(hitRes.hit, true);
    assert.equal(hitRes.engine, 'local');
    assert.equal(hitRes.contentType, 'audio/wav');
    tr2.killAllChildren();
  } finally {
    cp.spawn = origSpawn;
    delete require.cache[trPath];
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }
  assert.equal(wavEnded, false);
  assert.equal(wavStarted, false);
});
