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
/* 2. 原生 Node Edge WSS 引擎 + Mock RFC 6455 服务端测试辅助             */
/* ------------------------------------------------------------------ */

function createMockEdgeWsServer(onConn) {
  const http = require('node:http');
  const crypto = require('node:crypto');
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const records = [];
  let seq = 0;

  const encodeServerFrame = (op, data, fin = true) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ''), 'utf8');
    const len = buf.length;
    const h = len < 126 ? 2 : len < 65536 ? 4 : 10;
    const out = Buffer.allocUnsafe(h + len);
    out[0] = (fin ? 0x80 : 0) | (op & 0x0f);
    if (len < 126) out[1] = len;
    else if (len < 65536) { out[1] = 126; out.writeUInt16BE(len, 2); }
    else { out[1] = 127; out.writeBigUInt64BE(BigInt(len), 2); }
    buf.copy(out, h);
    return out;
  };

  const makeEdgeAudioFrame = (audioBuf) => {
    const hdr = Buffer.from('X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n', 'utf8');
    const out = Buffer.allocUnsafe(2 + hdr.length + audioBuf.length);
    out.writeUInt16BE(hdr.length, 0);
    hdr.copy(out, 2);
    audioBuf.copy(out, 2 + hdr.length);
    return out;
  };

  const srv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  srv.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'] || '';
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const cid = ++seq;
    const rec = {
      cid, url: req.url, headers: req.headers, sock, closed: false, ssmls: [], pongs: [],
      sendText: (s) => { if (!sock.destroyed) sock.write(encodeServerFrame(0x1, s, true)); },
      sendBinary: (b) => { if (!sock.destroyed) sock.write(encodeServerFrame(0x2, b, true)); },
      sendBinaryFragmented: (b, splitAt) => {
        if (sock.destroyed) return;
        sock.write(encodeServerFrame(0x2, b.subarray(0, splitAt), false));
        sock.write(encodeServerFrame(0x0, b.subarray(splitAt), true));
      },
      sendAudio: (audioBuf, fragAt) => {
        const frame = makeEdgeAudioFrame(audioBuf);
        if (fragAt) rec.sendBinaryFragmented(frame, fragAt);
        else rec.sendBinary(frame);
      },
      sendTurnEnd: () => rec.sendText('X-RequestId:abc\r\nContent-Type:application/json; charset=utf-8\r\nPath:turn.end\r\n\r\n{}'),
      sendPing: (payload = 'hi') => { if (!sock.destroyed) sock.write(encodeServerFrame(0x9, payload, true)); },
      close: (code) => {
        if (sock.destroyed) return;
        if (code) { const b = Buffer.alloc(2); b.writeUInt16BE(code, 0); try { sock.write(encodeServerFrame(0x8, b, true)); } catch (_) {} }
        sock.destroy();
      },
    };
    records.push(rec);
    let rbuf = Buffer.alloc(0);
    const handlers = { onSsml: null };
    sock.on('data', (chunk) => {
      rbuf = rbuf.length ? Buffer.concat([rbuf, chunk]) : chunk;
      while (rbuf.length >= 2) {
        const op = rbuf[0] & 0x0f, masked = !!(rbuf[1] & 0x80);
        let len = rbuf[1] & 0x7f, off = 2;
        if (len === 126) { if (rbuf.length < 4) break; len = rbuf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (rbuf.length < 10) break; len = Number(rbuf.readBigUInt64BE(2)); off = 10; }
        const need = off + (masked ? 4 : 0) + len;
        if (rbuf.length < need) break;
        const data = Buffer.from(rbuf.subarray(off + (masked ? 4 : 0), need));
        if (masked) { const mk = rbuf.subarray(off, off + 4); for (let i = 0; i < data.length; i++) data[i] ^= mk[i & 3]; }
        rbuf = rbuf.subarray(need);
        if (op === 0x8) { sock.destroy(); return; }
        if (op === 0xA) { rec.pongs.push(data.toString('utf8')); continue; }
        if (op === 0x1) {
          const txt = data.toString('utf8');
          if (txt.includes('Path:ssml')) {
            const m = /<prosody[^>]*>([\s\S]*?)<\/prosody>/.exec(txt);
            const spoken = m ? m[1] : txt;
            rec.ssmls.push(spoken);
            if (handlers.onSsml) handlers.onSsml(spoken, rec, txt);
          }
        }
      }
    });
    sock.on('close', () => { rec.closed = true; });
    sock.on('error', () => { rec.closed = true; });
    if (onConn) onConn(rec, handlers);
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        url: `ws://127.0.0.1:${port}/ws`,
        records,
        close: () => new Promise((r) => {
          for (const rec of records) { try { rec.sock.destroy(); } catch (_) {} }
          srv.close(() => r());
        }),
      });
    });
  });
}

/* ------------------------------------------------------------------ */
/* 3. server.js + translator.js: 原生 Edge WSS 流式 / RAM LRU / 清理    */
/* ------------------------------------------------------------------ */

test('server /api/tts streams progressively from native Edge WSS, serves RAM LRU hits + Range 206, deduplicates, and cleans up', async () => {
  const tmpRoot = makeTempDir('fp-tts-int-');
  const fakeLocalAppData = path.join(tmpRoot, 'localapp');
  const appDir = path.join(fakeLocalAppData, 'folioprism');
  fs.mkdirSync(appDir, { recursive: true });

  let synthCount = 0;
  const mockWs = await createMockEdgeWsServer((_rec, h) => {
    h.onSsml = async (txt, rec) => {
      synthCount++;
      if (txt.includes('__FAIL_BEFORE_AUDIO__')) {
        rec.close(1011);
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
      if (rec.closed) return;
      rec.sendAudio(Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(120, 0x41)]));
      await new Promise((r) => setTimeout(r, 340));
      if (rec.closed) return;
      rec.sendAudio(Buffer.alloc(200, 0x42));
      rec.sendTurnEnd();
    };
  });

  const port = 7895;
  const token = 'test-tts-token-1234';
  const harnessPath = path.join(tmpRoot, 'run_server.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `process.argv.push('--port=${port}', '--token=${token}', '--no-open');`,
      `const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});`,
      `const translator = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'translator', 'index.js'))});`,
      `server.start({ port: ${port}, root: ${JSON.stringify(ROOT_DIR)}, openBrowser: false }).then(async (p) => {`,
      `  await translator.warmTtsWorker();`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p, token: server.getToken() }) + '\\n');`,
      `});`,
      `process.stdin.setEncoding('utf8');`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 100); } });`,
    ].join('\n'),
    'utf8'
  );

  const srv = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      LOCALAPPDATA: fakeLocalAppData,
      XDG_DATA_HOME: fakeLocalAppData,
      FOLIOPRISM_EDGE_WS_URL: mockWs.url,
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
        if (buf.split('\n').some((l) => l.includes('"ready":true'))) { clearTimeout(timer); resolve(); }
      });
      srv.on('exit', (code) => { clearTimeout(timer); reject(new Error('server exited early code=' + code + ' stderr=' + stderr)); });
    });

    await new Promise((r) => setTimeout(r, 80));

    // A. 验证流式 TTFB 显著小于总响应时间（chunk 1 @20ms，chunk 2 @360ms）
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
    const cachedFiles = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.mp3') && !f.includes('.tmp'));
    assert.equal(cachedFiles.length, 1, 'clean completion should persist 1 cached mp3');

    // B. RAM LRU 命中支持 200 Content-Length、X-TTS-Cache: ram-hit 与 206 Range（跳过磁盘）
    const rHit = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent('Progressive streaming test sentence.')
    );
    assert.equal(rHit.status, 200);
    assert.equal(rHit.headers['x-tts-cache'], 'ram-hit');
    assert.equal(rHit.headers['accept-ranges'], 'bytes');
    assert.equal(Number(rHit.headers['content-length']), 330);
    assert.equal(rHit.body.length, 330);

    const rRange = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent('Progressive streaming test sentence.'),
      { headers: { Range: 'bytes=0-49' } }
    );
    assert.equal(rRange.status, 206);
    assert.equal(rRange.headers['x-tts-cache'], 'ram-hit');
    assert.equal(rRange.body.length, 50);

    // C. 并发请求同一个未缓存文本应共享 ttsPending，只触发一次上游合成
    const countBefore = synthCount;
    const sharedText = encodeURIComponent('Concurrent deduplication check.');
    const [c1, c2] = await Promise.all([
      httpRequest(port, '/api/tts?token=' + token + '&text=' + sharedText),
      httpRequest(port, '/api/tts?token=' + token + '&text=' + sharedText),
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(c1.body.length, 330);
    assert.equal(c2.body.length, 330);
    assert.equal(synthCount - countBefore, 1, 'ttsPending should deduplicate concurrent requests');

    // D. 中途取消不能留下污染的缓存文件或 .tmp 残留
    await new Promise((r) => setTimeout(r, 100));
    const filesBeforeAbort = fs.readdirSync(cacheDir).length;
    await assert.rejects(() =>
      httpRequest(
        port,
        '/api/tts?token=' + token + '&text=' + encodeURIComponent('Abort mid stream test.'),
        { onChunk: (_chunk, req) => { req.destroy(new Error('client_aborted')); } }
      )
    );
    await new Promise((r) => setTimeout(r, 150));
    const filesAfterAbort = fs.readdirSync(cacheDir).filter((f) => !f.includes('.tmp'));
    const tmpLeftovers = fs.readdirSync(cacheDir).filter((f) => f.includes('.tmp'));
    assert.equal(filesAfterAbort.length, filesBeforeAbort, 'aborted stream must NOT commit to cache');
    assert.equal(tmpLeftovers.length, 0, 'aborted stream must clean up .tmp');

    // E. 首字节前失败返回 502 JSON，超过 1200 字返回 400 JSON
    const rFail = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent('__FAIL_BEFORE_AUDIO__')
    );
    assert.equal(rFail.status, 502);
    const failJson = JSON.parse(rFail.body.toString('utf8'));
    assert.ok(failJson.error);

    const rLong = await httpRequest(
      port,
      '/api/tts?token=' + token + '&text=' + encodeURIComponent('a'.repeat(1201))
    );
    assert.equal(rLong.status, 400);
    assert.equal(JSON.parse(rLong.body.toString('utf8')).code, 'bad-request');

    const rHealth = await httpRequest(port, '/api/health');
    assert.equal(rHealth.status, 200);
  } finally {
    try { srv.stdin.write('shutdown\n'); srv.stdin.end(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 300));
    if (srv.exitCode === null) {
      try { cp.spawnSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {}
    }
    try { srv.stdout.destroy(); } catch (_) {}
    try { srv.stderr.destroy(); } catch (_) {}
    await mockWs.close();
    rmrf(tmpRoot);
  }
});

test('translator.killAllChildren closes native standby & active Edge WebSockets cleanly', async () => {
  const mockWs = await createMockEdgeWsServer();
  const prevUrl = process.env.FOLIOPRISM_EDGE_WS_URL;
  process.env.FOLIOPRISM_EDGE_WS_URL = mockWs.url;
  const translatorPath = require.resolve('../src/translator');
  delete require.cache[translatorPath];
  const translator = require('../src/translator');

  try {
    const w = await translator.warmTtsWorker();
    assert.ok(w && w.ready === true && w.native === true, 'warmTtsWorker should return native WSS pool handle');
    const deadline = Date.now() + 2000;
    while (mockWs.records.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
    assert.ok(mockWs.records.length >= 2, 'standby pool should pre-open 2 WebSockets');

    translator.killAllChildren();
    const closeDeadline = Date.now() + 1500;
    while (mockWs.records.some((r) => !r.closed) && Date.now() < closeDeadline) await new Promise((r) => setTimeout(r, 15));
    assert.equal(mockWs.records.filter((r) => !r.closed).length, 0, 'all standby sockets must close on killAllChildren()');
  } finally {
    translator.killAllChildren();
    delete require.cache[translatorPath];
    if (prevUrl === undefined) delete process.env.FOLIOPRISM_EDGE_WS_URL;
    else process.env.FOLIOPRISM_EDGE_WS_URL = prevUrl;
    await mockWs.close();
  }
});

test('Edge protocol helpers generate deterministic Sec-MS-GEC/SSML and CLI fallback passes --text= safely', async () => {
  const crypto = require('node:crypto');
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { generateSecMsGec, buildEdgeSsml } = require('../src/translator/tts_worker');

  // 1. Verify Sec-MS-GEC exact formula & 5-minute bucketing
  const expected = crypto
    .createHash('sha256')
    .update('1334447340000000006A5AA1D4EAFF4E9FB37E23D68491D6F4', 'ascii')
    .digest('hex')
    .toUpperCase();
  assert.equal(generateSecMsGec(1700000000), expected);
  assert.equal(generateSecMsGec(1700000099), expected);
  assert.match(buildEdgeSsml('A < B & C > D\x00', 'en-US-AriaNeural', '+10%'), /A &lt; B &amp; C &gt; D/);

  // 2. Explicit CLI fallback (FOLIOPRISM_DISABLE_NATIVE_EDGE=1) passes --text=--help safely
  const tmpLocal = makeTempDir('fp-worker-guard-');
  const prevLocal = process.env.LOCALAPPDATA;
  const prevDisable = process.env.FOLIOPRISM_DISABLE_NATIVE_EDGE;
  process.env.LOCALAPPDATA = tmpLocal;
  process.env.FOLIOPRISM_DISABLE_NATIVE_EDGE = '1';

  const fakeExe = path.join(tmpLocal, 'edge-tts.exe');
  fs.writeFileSync(fakeExe, 'stub', 'utf8');
  fs.mkdirSync(path.join(tmpLocal, 'folioprism'), { recursive: true });
  fs.writeFileSync(path.join(tmpLocal, 'folioprism', 'config.json'), JSON.stringify({ tts: { edgeTtsPath: fakeExe } }), 'utf8');

  const origSpawn = cp.spawn;
  const spawnedCmds = [];
  cp.spawn = function patchedSpawn(cmd, args) {
    spawnedCmds.push({ cmd, args: args ? args.slice() : [] });
    const proc = new EventEmitter();
    proc.pid = 90001; proc.killed = false; proc.exitCode = null;
    proc.stdin = new PassThrough(); proc.stdout = new PassThrough(); proc.stderr = new PassThrough();
    proc.kill = () => { proc.killed = true; proc.exitCode = 1; setImmediate(() => proc.emit('close', 1)); };
    setImmediate(() => {
      proc.stdout.write(Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'A'.repeat(120)));
      proc.exitCode = 0; proc.emit('close', 0);
    });
    return proc;
  };

  const translatorPath = require.resolve('../src/translator');
  delete require.cache[translatorPath];
  const translator = require('../src/translator');

  try {
    assert.equal(await translator.warmTtsWorker(), null);
    const stream = await translator.streamSpeech('--help', { voice: 'en-US-AriaNeural', rate: 0 });
    await new Promise((resolve, reject) => {
      const unsub = stream.subscribe({ onChunk: () => {}, onEnd: () => { unsub(); resolve(); }, onError: reject });
    });
    const cliCall = spawnedCmds.find((c) => c.cmd === fakeExe);
    assert.ok(cliCall, 'CLI fallback should be invoked');
    assert.ok(cliCall.args.includes('--text=--help'), 'CLI fallback must pass --text=--help, got: ' + JSON.stringify(cliCall.args));
  } finally {
    translator.killAllChildren();
    cp.spawn = origSpawn;
    delete require.cache[translatorPath];
    process.env.LOCALAPPDATA = prevLocal;
    if (prevDisable === undefined) delete process.env.FOLIOPRISM_DISABLE_NATIVE_EDGE;
    else process.env.FOLIOPRISM_DISABLE_NATIVE_EDGE = prevDisable;
    rmrf(tmpLocal);
  }
});

test('server shutdown closes HTTP socket and HEAD /api/tts synchronous replay unsubscribes cleanly', async () => {
  const tmpRoot = makeTempDir('fp-srv-hard-');
  const fakeLocalAppData = path.join(tmpRoot, 'localapp');
  fs.mkdirSync(path.join(fakeLocalAppData, 'folioprism'), { recursive: true });

  const mockWs = await createMockEdgeWsServer((_rec, h) => {
    h.onSsml = async (_txt, rec) => {
      await new Promise((r) => setTimeout(r, 20));
      if (rec.closed) return;
      rec.sendAudio(Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(120, 0x41)]));
      await new Promise((r) => setTimeout(r, 350));
      if (rec.closed) return;
      rec.sendAudio(Buffer.alloc(200, 0x42));
      rec.sendTurnEnd();
    };
  });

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
    env: Object.assign({}, process.env, {
      LOCALAPPDATA: fakeLocalAppData,
      XDG_DATA_HOME: fakeLocalAppData,
      FOLIOPRISM_EDGE_WS_URL: mockWs.url,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('timeout')), 15000);
      srv.stdout.on('data', (d) => { out += d.toString(); if (out.includes('READY')) { clearTimeout(timer); resolve(); } });
    });

    const txt = encodeURIComponent('Synchronous replay HEAD test.');
    const getPromise = httpRequest(port, '/api/tts?token=' + token + '&text=' + txt);
    await new Promise((r) => setTimeout(r, 120));
    const headRes = await httpRequest(port, '/api/tts?token=' + token + '&text=' + txt, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body.length, 0);
    const getRes = await getPromise;
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.length, 330);

    srv.stdin.write('shutdown\n');
    srv.stdin.end();
    await new Promise((r) => setTimeout(r, 120));
    await assert.rejects(() => httpRequest(port, '/api/health'));
  } finally {
    if (srv.exitCode === null) {
      try { cp.spawnSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {}
    }
    await mockWs.close();
    rmrf(tmpRoot);
  }
});

test('Native Edge WSS pool handles RFC 6455 framing/Ping/fragments, 0.35s dual-probe hedging, non-blocking standby eviction, and bad-IP cooldown', async () => {
  const { createTtsWorkerPool } = require('../src/translator/tts_worker');
  let dualGateResolve = null;

  const mockWs = await createMockEdgeWsServer((_rec, h) => {
    h.onSsml = async (txt, rec) => {
      const mp3 = Buffer.concat([Buffer.from([0xff, 0xf3, 0x64, 0xc4]), Buffer.alloc(160, 0x55)]);
      if (txt.trim() === '...') {
        rec.sendTurnEnd();
        return;
      }
      if (txt.includes('FORCE_BAD_IP')) {
        rec.close(1011);
        return;
      }
      if (txt.includes('PING_AND_FRAG')) {
        rec.sendPing('ping-check');
        rec.sendAudio(mp3, 25); // 16-bit (>125B) + fragmented binary frame
        rec.sendTurnEnd();
        return;
      }
      if (txt.includes('DUAL_HEDGE')) {
        if (!dualGateResolve) {
          await new Promise((r) => { dualGateResolve = r; });
        } else {
          dualGateResolve();
        }
        if (!rec.closed) {
          rec.sendAudio(mp3);
          await new Promise((r) => setTimeout(r, 10));
          rec.sendTurnEnd();
        }
        return;
      }
      if (txt.includes('CANCEL_HEDGE')) {
        await new Promise((r) => setTimeout(r, 3000));
        return;
      }
      rec.sendAudio(mp3);
      rec.sendTurnEnd();
    };
  });

  const pool = createTtsWorkerPool({ wsUrl: mockWs.url, standbyTarget: 2, hedgeDelayMs: 120, connectTimeoutMs: 2000 });
  const runSynth = (text) => new Promise((resolve, reject) => {
    const chunks = [];
    pool.dispatchWorkerJob(null, { text, voice: 'en-US-AriaNeural', rateStr: '+0%' }, {
      onChunk: (c) => chunks.push(c),
      onEnd: () => resolve(Buffer.concat(chunks)),
      onError: reject,
    });
  });

  try {
    await pool.warmTtsWorker();
    const waitStandby = async (n) => {
      const dl = Date.now() + 2000;
      while (pool.getPoolState().standby < n && Date.now() < dl) await new Promise((r) => setTimeout(r, 15));
    };
    await waitStandby(2);
    assert.equal(pool.getPoolState().standby, 2, 'standby pool should maintain 2 pre-warmed sockets');
    assert.equal(mockWs.records[0].headers.origin, 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold');
    assert.match(String(mockWs.records[0].headers.cookie || ''), /^muid=[A-F0-9]{32};$/);
    assert.ok(mockWs.records[0].url.includes('Sec-MS-GEC-Version=1-130.0.2849.68'));

    // 1. RFC 6455 Ping->Pong + 16-bit (>125B) + fragmented binary frame
    const fragBuf = await runSynth('PING_AND_FRAG check.');
    assert.equal(fragBuf.length, 164);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(mockWs.records.some((r) => r.pongs.includes('ping-check')), 'client must answer server Ping with Pong');

    // 2. Non-speakable NoAudioReceived must NOT mark IP bad
    await assert.rejects(() => runSynth('...'), (e) => e.code === 'NoAudioReceived');
    assert.equal(pool.getPoolState().ipPenalty.size, 0, 'non-speakable NoAudioReceived must not penalize IP');

    // 3. Dual-completion in dual-probe hedging -> zero WS leak
    const dualBuf = await runSynth('DUAL_HEDGE test sentence.');
    assert.equal(dualBuf.length, 164);
    await new Promise((r) => setTimeout(r, 40));
    const dualRecs = mockWs.records.filter((r) => r.ssmls.some((s) => s.includes('DUAL_HEDGE')));
    assert.equal(dualRecs.length, 2, 'expected 2 hedged WS probes');
    for (const r of dualRecs) assert.equal(r.closed, true, `dual-hedge WS ${r.cid} leaked!`);

    // 4. Cancel mid-hedge -> all probes destroyed immediately, zero WS leak
    const cancelFn = pool.dispatchWorkerJob(null, { text: 'CANCEL_HEDGE test sentence.', voice: 'en-US-AriaNeural', rateStr: '+0%' }, {
      onChunk: () => {}, onEnd: () => {}, onError: () => {},
    });
    await new Promise((r) => setTimeout(r, 200));
    cancelFn();
    await new Promise((r) => setTimeout(r, 50));
    const cancelRecs = mockWs.records.filter((r) => r.ssmls.some((s) => s.includes('CANCEL_HEDGE')));
    assert.ok(cancelRecs.length >= 2, 'expected >=2 cancel-hedge WS probes');
    for (const r of cancelRecs) assert.equal(r.closed, true, `cancelled hedge WS ${r.cid} leaked!`);

    // 5. Stale closed standby eviction + 5-job staggered burst -> atomic checkout, zero double-use
    await waitStandby(2);
    const openRec = mockWs.records.find((r) => !r.closed && r.ssmls.length === 0);
    assert.ok(openRec, 'expected an open standby socket');
    openRec.close();
    await new Promise((r) => setTimeout(r, 30));
    const burst = await Promise.all(Array.from({ length: 5 }, (_, i) => runSynth(`BURST_${i} test.`)));
    assert.equal(burst.every((b) => b.length === 164), true);
    for (const r of mockWs.records) assert.ok(r.ssmls.length <= 1, `WS ${r.cid} double-checked-out`);

    // 6. Real error on speakable text DOES penalize peer IP
    await assert.rejects(() => runSynth('FORCE_BAD_IP test.'));
    assert.ok(pool.getPoolState().ipPenalty.size >= 1, 'real upstream error must penalize peer IP');

    // 7. resetTtsWorker() closes every active and standby socket cleanly
    pool.resetTtsWorker();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mockWs.records.filter((r) => !r.closed).length, 0, 'no WS may remain open after resetTtsWorker()');
  } finally {
    pool.resetTtsWorker();
    await mockWs.close();
  }
});

test('P2-5: offline local TTS worker synthesizes WAV, trips 60s circuit breaker on offline Edge, caches in RAM LRU, and WebAudio decodes WAV cleanly', async () => {
  // 1) WebAudio player handles audio/wav without MP3 frame mis-slicing
  const { sandbox } = loadFrontendHarness();
  await new Promise((r) => setTimeout(r, 20));
  const decodedSizes = [];
  const fakeWav = new Uint8Array(128);
  fakeWav.set([0x52, 0x49, 0x46, 0x46, 0x78, 0, 0, 0, 0x57, 0x41, 0x56, 0x45], 0);
  fakeWav[44] = 0xff; fakeWav[45] = 0xf3; fakeWav[46] = 0x64; fakeWav[47] = 0xc4;

  sandbox.AudioContext = function MockWavAudioContext() {
    return {
      state: 'running', currentTime: 0, destination: {},
      resume: async () => {}, suspend: async () => {},
      decodeAudioData: async (ab) => { decodedSizes.push(ab.byteLength); return { duration: 0.4 }; },
      createBufferSource: () => {
        const src = {
          buffer: null, playbackRate: { value: 1 }, onended: null,
          connect() {}, disconnect() {}, stop() {},
          start() { setTimeout(() => { if (src.onended) src.onended(); }, 5); },
        };
        return src;
      },
    };
  };
  sandbox.ReadableStream = function () {};
  sandbox.fetch = async () => ({
    ok: true, status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'audio/wav' : null) },
    body: {
      getReader: () => {
        let i = 0;
        const parts = [fakeWav.slice(0, 64), fakeWav.slice(64)];
        return { read: async () => (i < parts.length ? { done: false, value: parts[i++] } : { done: true }) };
      },
    },
  });
  sandbox.__reader.tts.speak('Offline neural voice check.', null);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepStrictEqual(decodedSizes, [128], 'WebAudio must buffer full WAV and decode once instead of MP3 slicing');

  // 2) Backend translator: offline Edge WS -> local WAV fallback + 60s circuit breaker + RAM LRU hit
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-local-tts-'));
  const tmpLocal = path.join(tmpRoot, 'localapp');
  const appDir = path.join(tmpLocal, 'folioprism');
  const venvScripts = path.join(appDir, 'local-tts', 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  const modelDir = path.join(appDir, 'local-tts', 'models', 'matcha-icefall-zh-en');
  fs.mkdirSync(venvScripts, { recursive: true });
  fs.mkdirSync(modelDir, { recursive: true });
  const fakePy = path.join(venvScripts, process.platform === 'win32' ? 'python.exe' : 'python');
  fs.writeFileSync(fakePy, 'stub', 'utf8');
  fs.writeFileSync(path.join(modelDir, 'model-steps-3.onnx'), 'onnx', 'utf8');
  fs.writeFileSync(path.join(modelDir, 'vocos-16khz-univ.onnx'), 'vocos', 'utf8');
  fs.writeFileSync(path.join(modelDir, 'tokens.txt'), 'a 0\n', 'utf8');
  fs.writeFileSync(path.join(modelDir, 'lexicon.txt'), 'a a\n', 'utf8');

  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  const prevWsUrl = process.env.FOLIOPRISM_EDGE_WS_URL;
  const origSpawn = cp.spawn;
  const trPath = require.resolve('../src/translator');

  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const wavHdr = Buffer.alloc(44);
  wavHdr.write('RIFF', 0, 'ascii'); wavHdr.writeUInt32LE(0xffffffff, 4); wavHdr.write('WAVE', 8, 'ascii');
  wavHdr.write('fmt ', 12, 'ascii'); wavHdr.writeUInt32LE(16, 16); wavHdr.writeUInt16LE(1, 20);
  wavHdr.writeUInt16LE(1, 22); wavHdr.writeUInt32LE(16000, 24); wavHdr.writeUInt32LE(32000, 28);
  wavHdr.writeUInt16LE(2, 32); wavHdr.writeUInt16LE(16, 34); wavHdr.write('data', 36, 'ascii');
  wavHdr.writeUInt32LE(0xffffffff, 40);
  const wavChunk1 = Buffer.concat([wavHdr, Buffer.alloc(80, 0x22)]);
  const wavChunk2 = Buffer.alloc(80, 0x33);
  const sentCancelIds = [];

  try {
    process.env.LOCALAPPDATA = tmpLocal;
    process.env.XDG_DATA_HOME = tmpLocal;
    process.env.FOLIOPRISM_EDGE_WS_URL = 'ws://127.0.0.1:1/offline';
    cp.spawn = (cmd) => {
      const ch = new EventEmitter();
      ch.pid = 70001; ch.killed = false; ch.exitCode = null;
      ch.stdin = new PassThrough(); ch.stdout = new PassThrough(); ch.stderr = new PassThrough();
      ch.kill = () => { ch.killed = true; ch.exitCode = 0; process.nextTick(() => ch.emit('close', 0)); return true; };
      if (String(cmd) === fakePy) {
        process.nextTick(() => ch.stdout.write(JSON.stringify({ type: 'ready', kind: 'matcha', sampleRate: 16000 }) + '\n'));
        ch.stdin.on('data', (d) => {
          for (const line of d.toString('utf8').split('\n')) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.type === 'cancel') { sentCancelIds.push(msg.id); continue; }
            if (msg.type === 'synth') {
              if (String(msg.text).includes('SLOW_CANCEL')) continue;
              ch.stdout.write(JSON.stringify({ type: 'chunk', id: msg.id, data: wavChunk1.toString('base64') }) + '\n');
              ch.stdout.write(JSON.stringify({ type: 'chunk', id: msg.id, data: wavChunk2.toString('base64') }) + '\n');
              ch.stdout.write(JSON.stringify({ type: 'end', id: msg.id }) + '\n');
            }
          }
        });
      }
      return ch;
    };

    delete require.cache[trPath];
    const tr = require('../src/translator');
    tr.updateConfig({ tts: { engine: 'auto' } });
    assert.equal(tr.engineInfo().tts.local.available, true, 'local TTS should be detected as available');

    // Auto mode: Edge fails offline -> falls back to local WAV and patches streaming RIFF header lengths
    const streamRes = await tr.streamSpeech('Offline fallback test.', { lang: 'en' });
    assert.equal(streamRes.hit, false);
    const received = [];
    let finalMeta = null;
    await new Promise((resolve, reject) => {
      streamRes.subscribe({ onChunk: (buf, meta) => { received.push(buf); finalMeta = meta; }, onEnd: resolve, onError: reject });
    });
    assert.ok(finalMeta && finalMeta.engine === 'local' && finalMeta.contentType === 'audio/wav');
    assert.equal(Buffer.concat(received).subarray(0, 4).toString('ascii'), 'RIFF');
    const savedWav = await streamRes.filePromise;
    assert.ok(savedWav.endsWith('.wav') && fs.existsSync(savedWav), 'offline fallback must cache .wav file');
    const diskWav = fs.readFileSync(savedWav);
    assert.equal(diskWav.readUInt32LE(4), diskWav.length - 8, 'cached WAV must have exact RIFF size');
    assert.equal(diskWav.readUInt32LE(40), diskWav.length - 44, 'cached WAV must have exact data size');

    // Explicit local mode hits RAM LRU directly with buffer
    const hitRes = await tr.streamSpeech('Offline fallback test.', { lang: 'en', engine: 'local' });
    assert.equal(hitRes.hit, true);
    assert.equal(hitRes.engine, 'local');
    assert.equal(hitRes.contentType, 'audio/wav');
    assert.ok(Buffer.isBuffer(hitRes.buffer) && hitRes.buffer.length === diskWav.length);

    // 60s offline circuit breaker: next auto request routes directly to local without attempting Edge
    const res2 = await tr.streamSpeech('Second offline sentence.', { lang: 'en' });
    assert.equal(res2.engine, 'local', 'circuit breaker must route directly to local within 60s cooldown');
    await new Promise((resolve, reject) => {
      res2.subscribe({ onChunk: () => {}, onEnd: resolve, onError: reject });
    });

    // Cancelling an in-flight local TTS job sends {"type":"cancel","id":...} to local_tts_worker
    const slowRes = await tr.streamSpeech('SLOW_CANCEL check.', { lang: 'en', engine: 'local' });
    const unsubSlow = slowRes.subscribe({ onChunk: () => {}, onEnd: () => {}, onError: () => {} });
    await new Promise((r) => setTimeout(r, 30));
    unsubSlow();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(sentCancelIds.length >= 1, 'local TTS cancel must send cancel command to Python worker');
    tr.killAllChildren();
  } finally {
    cp.spawn = origSpawn;
    delete require.cache[trPath];
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdg;
    if (prevWsUrl === undefined) delete process.env.FOLIOPRISM_EDGE_WS_URL; else process.env.FOLIOPRISM_EDGE_WS_URL = prevWsUrl;
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }

  // 3) Real local_tts_worker.py streaming callback + cancel + single-shot fallback (if host Python exists)
  const pyBin = ['python', 'python3'].find((c) => cp.spawnSync(c, ['--version'], { windowsHide: true }).status === 0) ||
    [path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'uv', 'tools', 'edge-tts', 'Scripts', 'python.exe')].find((p) => fs.existsSync(p));
  if (pyBin) {
    const pyTmp = makeTempDir('fp-local-py-');
    try {
      const mDir = path.join(pyTmp, 'model');
      fs.mkdirSync(mDir, { recursive: true });
      fs.writeFileSync(path.join(mDir, 'tokens.txt'), 'a 0\n');
      fs.writeFileSync(path.join(mDir, 'model-steps-3.onnx'), 'x');
      fs.writeFileSync(path.join(mDir, 'vocos-16khz-univ.onnx'), 'x');
      fs.writeFileSync(path.join(mDir, 'lexicon.txt'), 'a a\n');
      fs.writeFileSync(
        path.join(pyTmp, 'sherpa_onnx.py'),
        [
          'import time',
          'class _Obj:',
          '    def __init__(self, **kw): self.__dict__.update(kw)',
          '    def validate(self): return True',
          'OfflineTtsMatchaModelConfig = OfflineTtsVitsModelConfig = OfflineTtsModelConfig = OfflineTtsConfig = _Obj',
          'class OfflineTts:',
          '    sample_rate = 16000',
          '    def __init__(self, cfg): self.cfg = cfg',
          '    def generate(self, text, sid=0, speed=1.0, callback=None):',
          '        if "CANCEL_ME" in text and callback:',
          '            for i in range(20):',
          '                if callback([0.1] * 80, i / 20.0) == 0: return _Obj(samples=[], sample_rate=16000)',
          '                time.sleep(0.02)',
          '        if "NO_CB" in text and callback is not None:',
          '            raise TypeError("unexpected keyword argument callback")',
          '        if callback:',
          '            callback([0.25] * 60, 0.5)',
          '            callback([-0.25] * 60, 1.0)',
          '        return _Obj(samples=[0.25] * 60, sample_rate=16000)',
        ].join('\n'),
        'utf8'
      );
      const workerPath = path.join(ROOT_DIR, 'src', 'translator', 'python', 'local_tts_worker.py');
      const proc = cp.spawn(pyBin, ['-u', workerPath, mDir], {
        windowsHide: true,
        env: { ...process.env, PYTHONPATH: pyTmp, PYTHONUTF8: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const events = [];
      await new Promise((resolve, reject) => {
        let buf = '';
        const t = setTimeout(() => { proc.kill(); reject(new Error('local_tts_worker timeout')); }, 10000);
        proc.stdout.on('data', (d) => {
          buf += d.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const ln = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!ln) continue;
            const msg = JSON.parse(ln);
            events.push(msg);
            if (msg.type === 'ready') {
              proc.stdin.write(JSON.stringify({ type: 'synth', id: 1, text: 'stream two chunks', speed: 1.0 }) + '\n');
              proc.stdin.write(JSON.stringify({ type: 'synth', id: 2, text: 'NO_CB fallback', speed: 1.0 }) + '\n');
              proc.stdin.write(JSON.stringify({ type: 'synth', id: 3, text: 'CANCEL_ME job', speed: 1.0 }) + '\n');
            } else if (msg.type === 'chunk' && msg.id === 3) {
              proc.stdin.write(JSON.stringify({ type: 'cancel', id: 3 }) + '\n');
              proc.stdin.write(JSON.stringify({ type: 'ping', id: 9 }) + '\n');
            } else if (msg.type === 'pong' && msg.id === 9) {
              proc.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n');
            }
          }
        });
        proc.on('close', () => { clearTimeout(t); resolve(); });
      });
      const c1 = events.filter((e) => e.id === 1 && e.type === 'chunk').map((e) => Buffer.from(e.data, 'base64'));
      assert.equal(c1.length, 2, 'callback streaming should emit 2 progressive chunks');
      assert.equal(c1[0].subarray(0, 4).toString('ascii'), 'RIFF');
      assert.ok(events.some((e) => e.id === 1 && e.type === 'end'));
      const c2 = events.filter((e) => e.id === 2 && e.type === 'chunk').map((e) => Buffer.from(e.data, 'base64'));
      assert.equal(c2.length, 1, 'single-shot TypeError fallback should emit 1 complete WAV chunk');
      assert.equal(c2[0].subarray(0, 4).toString('ascii'), 'RIFF');
      assert.ok(events.some((e) => e.id === 2 && e.type === 'end'));
      assert.equal(events.some((e) => e.id === 3 && e.type === 'end'), false, 'cancelled local TTS job must not emit end');
    } finally {
      rmrf(pyTmp);
    }
  }
});
