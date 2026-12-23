'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const cp = require('node:child_process');

const { ROOT_DIR, makeTempDir, rmrf } = require('./helpers/render_harness');
const authMod = require('../src/server/auth');
const { createStaticRoutes } = require('../src/server/routes/static');
const { createFileRoutes } = require('../src/server/routes/files');

const SERVER_ENTRY = path.join(ROOT_DIR, 'src', 'server', 'index.js');
const PUBLIC_DIR = path.join(ROOT_DIR, 'src', 'renderer');
const SHARED_DIR = path.join(ROOT_DIR, 'src', 'shared');
const VENDOR_DIR = path.join(PUBLIC_DIR, 'vendor');

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpReq({ hostname = '127.0.0.1', family = 4, port, method = 'GET', urlPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined || body === null
        ? null
        : typeof body === 'string' || Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body);
    const reqHeaders = Object.assign(
      payload !== null && !headers['Content-Type'] && !headers['content-type']
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : payload !== null
          ? { 'Content-Length': Buffer.byteLength(payload) }
          : {},
      headers
    );
    const req = http.request(
      { hostname, family, port, method, path: urlPath, headers: reqHeaders, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, body: buf, text, json });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('HTTP timeout: ' + method + ' ' + urlPath)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function getSetCookieList(headers) {
  const raw = headers && headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

async function spawnWebModeServer(tmpRoot) {
  const desiredPort = await pickFreePort();
  const child = cp.spawn(
    process.execPath,
    [SERVER_ENTRY, '--no-open', '--port=' + desiredPort, '--root=' + tmpRoot],
    {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: Object.assign({}, process.env, {
        LOCALAPPDATA: tmpRoot,
        XDG_DATA_HOME: tmpRoot,
        READER_DEBUG: '1',
      }),
    }
  );

  const info = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(
      () => reject(new Error('web server start timeout; stdout=' + stdout + ' stderr=' + stderr)),
      12000
    );
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      const m = /http:\/\/localhost:(\d+)\/\?token=([A-Za-z0-9_-]+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolve({ port: Number(m[1]), token: m[2] });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('web server exited early code=' + code + ' stderr=' + stderr));
    });
  });

  return {
    mode: 'web',
    connectHost: 'localhost',
    port: info.port,
    token: info.token,
    stop: async () => {
      try { child.kill(); } catch (_) {}
      await new Promise((r) => setTimeout(r, 80));
    },
  };
}

async function spawnElectronModeServer(tmpRoot) {
  const harnessPath = path.join(tmpRoot, 'electron_mode_harness.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `const server = require(${JSON.stringify(SERVER_ENTRY)});`,
      `server.start({ port: 0, root: ${JSON.stringify(tmpRoot)}, openBrowser: false }).then((p) => {`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p, token: server.getToken() }) + '\\n');`,
      `});`,
      `process.stdin.on('data', (d) => {`,
      `  if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 50); }`,
      `});`,
    ].join('\n'),
    'utf8'
  );

  const child = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: Object.assign({}, process.env, {
      LOCALAPPDATA: tmpRoot,
      XDG_DATA_HOME: tmpRoot,
      READER_DEBUG: '1',
    }),
  });

  const info = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(
      () => reject(new Error('electron server start timeout; stderr=' + stderr)),
      12000
    );
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line);
          if (j.ready) {
            clearTimeout(timer);
            resolve({ port: j.port, token: j.token });
            return;
          }
        } catch (_) {}
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('electron server exited early code=' + code + ' stderr=' + stderr));
    });
  });

  return {
    mode: 'electron',
    connectHost: '127.0.0.1',
    port: info.port,
    token: info.token,
    stop: async () => {
      try { child.stdin.write('shutdown\n'); } catch (_) {}
      await new Promise((r) => setTimeout(r, 120));
      try { child.kill(); } catch (_) {}
    },
  };
}

/* ========================================================================== */
/* 1. 单元测试：防空 Token / TTL 过期与轮换 / Host 端口 / 跨端口 CSRF / 脱敏        */
/* ========================================================================== */

test('P0 unit: empty token guard, TTL expiry, token rotation, exact Host port, cross-port CSRF, and ticket redaction', () => {
  // 1) setToken 禁止空字符串与空白字符串，不破坏原有令牌；tokenMatches 对空值始终返回 false
  let now = 1_000_000;
  const longSessionAuth = authMod.createAuth('initial-valid-token', { now: () => now });
  assert.equal(longSessionAuth.getToken(), 'initial-valid-token');
  assert.equal(longSessionAuth.isTokenExpired(), false);
  assert.throws(() => longSessionAuth.setToken(''), /non-empty/);
  assert.throws(() => longSessionAuth.setToken('   '), /non-empty/);
  assert.throws(() => longSessionAuth.setToken(null), /non-empty/);
  assert.throws(() => longSessionAuth.setToken(undefined), /non-empty/);
  assert.throws(() => longSessionAuth.rotateToken(''), /non-empty/);
  assert.equal(longSessionAuth.getToken(), 'initial-valid-token');
  assert.equal(longSessionAuth.tokenMatches(''), false);
  assert.equal(longSessionAuth.tokenMatches(null), false);
  assert.equal(longSessionAuth.tokenMatches(undefined), false);
  assert.equal(longSessionAuth.tokenMatches('initial-valid-token'), true);

  // 默认 tokenTtlMs = 0：长会话不过期（桌面端不被误踢）
  now += 30 * 24 * 60 * 60 * 1000;
  assert.equal(longSessionAuth.isTokenExpired(), false);
  assert.equal(longSessionAuth.tokenMatches('initial-valid-token'), true);

  // 2) 可选 tokenTtlMs + 时钟注入 + rotateToken()
  let t = 5_000;
  const ttlAuth = authMod.createAuth('tok-v1', { tokenTtlMs: 10_000, now: () => t });
  assert.equal(ttlAuth.isTokenExpired(), false);
  assert.equal(ttlAuth.tokenMatches('tok-v1'), true);

  t = 14_999;
  assert.equal(ttlAuth.isTokenExpired(), false);
  assert.equal(ttlAuth.tokenMatches('tok-v1'), true);

  t = 15_000;
  assert.equal(ttlAuth.isTokenExpired(), true);
  assert.equal(ttlAuth.tokenMatches('tok-v1'), false);
  assert.equal(
    ttlAuth.isAuthorized(
      { headers: { 'x-reader-token': 'tok-v1', cookie: 'mr_token=tok-v1' } },
      new URL('http://127.0.0.1:7788/api/config?token=tok-v1')
    ),
    false
  );

  // 轮换后旧令牌永久失效，新令牌重获完整 TTL
  const rotated = ttlAuth.rotateToken();
  assert.notEqual(rotated, 'tok-v1');
  assert.ok(rotated.length >= 32);
  assert.equal(ttlAuth.isTokenExpired(), false);
  assert.equal(ttlAuth.tokenMatches('tok-v1'), false);
  assert.equal(ttlAuth.tokenMatches(rotated), true);

  t = 24_999;
  assert.equal(ttlAuth.isTokenExpired(), false);
  assert.equal(ttlAuth.tokenMatches(rotated), true);
  t = 25_000;
  assert.equal(ttlAuth.isTokenExpired(), true);
  assert.equal(ttlAuth.tokenMatches(rotated), false);

  // setToken 也刷新签发时间并使旧令牌失效
  ttlAuth.setToken('tok-v3');
  assert.equal(ttlAuth.isTokenExpired(), false);
  assert.equal(ttlAuth.tokenMatches(rotated), false);
  assert.equal(ttlAuth.tokenMatches('tok-v3'), true);

  // 3) isLocalHostHeader：端口范围 1..65535 + expectedPort 精确校验 + 兼容单参调用
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1:7788' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost:65535' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '[::1]:1' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1:0' } }), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1:65536' } }), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1:07788' } }), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1:999999' } }), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost:' } }), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'attacker.com:7788' } }), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost.evil.com:7788' } }), false);

  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost:7788' } }, 7788), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1:7788' } }, 7788), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '[::1]:7788' } }, 7788), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost:3000' } }, 7788), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost' } }, 7788), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost' } }, 80), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost' }, socket: { encrypted: true } }, 443), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost:7788' } }, 0), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost:7788' } }, 70000), false);

  // 4) isCrossSiteRequest：协议 + 回环主机 + 精确端口 + Referer 兜底 + Sec-Fetch-Site
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://localhost:7788' } }, 7788), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://127.0.0.1:7788' } }, 7788), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://[::1]:7788' } }, 7788), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'https://localhost:7788' } }, 7788), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://localhost:3000' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://127.0.0.1:3000' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://localhost' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'https://localhost' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'file://localhost/tmp' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'ftp://127.0.0.1:7788' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'javascript://127.0.0.1:7788/%0a1' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'null' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'https://evil.test:7788' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://user@localhost:7788' } }, 7788), true);

  assert.equal(authMod.isCrossSiteRequest({ headers: { 'sec-fetch-site': 'cross-site' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { 'sec-fetch-site': 'same-site' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { 'sec-fetch-site': 'same-origin' } }, 7788), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: { 'sec-fetch-site': 'none' } }, 7788), false);

  // Origin 缺失时兜底校验 Referer
  assert.equal(authMod.isCrossSiteRequest({ headers: { referer: 'http://localhost:7788/index.html' } }, 7788), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: { referer: 'http://127.0.0.1:7788/' } }, 7788), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: { referer: 'http://localhost:3000/csrf.html' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { referer: 'https://evil.test/csrf.html' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { referer: 'file:///C:/evil.html' } }, 7788), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { referer: 'not-a-url' } }, 7788), true);

  // 5) redactUrl 同时脱敏 token=、ticket=、text=、word=
  assert.equal(
    authMod.redactUrl('/api/raw?ticket=one-time-secret-999'),
    '/api/raw?ticket=***'
  );
  assert.equal(
    authMod.redactUrl('/api/raw?foo=1&ticket=abc123&token=tok456&text=hello&word=world&keep=ok'),
    '/api/raw?foo=1&ticket=***&token=***&text=***&word=***&keep=ok'
  );
});

/* ========================================================================== */
/* 2. HTTP 集成：Token TTL 过期、轮换失效与重复 ?token= 强制 302 清洗             */
/* ========================================================================== */

test('P0 HTTP: token TTL expiration and rotation invalidate header/query/cookie credentials live', async () => {
  const tmpDir = makeTempDir('fp-p0-ttl-');
  const sampleTxt = path.join(tmpDir, 'note.md');
  fs.writeFileSync(sampleTxt, '# Hello TTL\n', 'utf8');

  let fakeNow = 100_000;
  let boundPort = 0;
  const auth = authMod.createAuth('initial-ttl-token-abc', {
    getPort: () => boundPort,
    tokenTtlMs: 30_000,
    now: () => fakeNow,
  });

  const handleStatic = createStaticRoutes({
    publicDir: PUBLIC_DIR,
    sharedDir: SHARED_DIR,
    vendorDir: VENDOR_DIR,
    auth,
    logger: { getRecentLogs: () => [] },
    version: 'test',
    getPort: () => boundPort,
    getRoot: () => tmpDir,
    getDefaultFile: () => sampleTxt,
  });
  const handleFiles = createFileRoutes({ auth, getRoot: () => tmpDir, fallbackImageRoots: [] });

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(parsed.pathname);
    if (!auth.checkRequestAccess(req, res, parsed, pathname)) return;
    if (await handleStatic(req, res, parsed, pathname)) return;
    if (await handleFiles(req, res, parsed, pathname)) return;
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  boundPort = server.address().port;

  try {
    const t1 = auth.getToken();

    // 有效期内：query / header / Cookie 均放行
    const rInit = await httpReq({ port: boundPort, urlPath: '/?token=' + encodeURIComponent(t1) });
    assert.equal(rInit.status, 302);
    assert.equal(rInit.headers.location, '/');
    assert.equal(rInit.headers['cache-control'], 'no-store');
    const setCookies1 = getSetCookieList(rInit.headers);
    assert.ok(setCookies1.some((c) => c.includes('mr_token=' + t1) && c.includes('HttpOnly') && c.includes('SameSite=Strict')));

    const rCfgCookie = await httpReq({ port: boundPort, urlPath: '/api/config', headers: { Cookie: 'mr_token=' + t1 } });
    assert.equal(rCfgCookie.status, 200);
    const rCfgHdr = await httpReq({ port: boundPort, urlPath: '/api/config', headers: { 'X-Reader-Token': t1 } });
    assert.equal(rCfgHdr.status, 200);

    // 推进时钟触发 TTL 过期：三种凭据全部被 401 拒绝
    fakeNow += 30_000;
    assert.equal(auth.isTokenExpired(), true);
    const rExpHdr = await httpReq({ port: boundPort, urlPath: '/api/config', headers: { 'X-Reader-Token': t1 } });
    const rExpQuery = await httpReq({ port: boundPort, urlPath: '/api/config?token=' + encodeURIComponent(t1) });
    const rExpCookie = await httpReq({ port: boundPort, urlPath: '/api/config', headers: { Cookie: 'mr_token=' + t1 } });
    const rExpHome = await httpReq({ port: boundPort, urlPath: '/?token=' + encodeURIComponent(t1), headers: { Cookie: 'mr_token=' + t1 } });
    assert.equal(rExpHdr.status, 401);
    assert.equal(rExpQuery.status, 401);
    assert.equal(rExpCookie.status, 401);
    assert.equal(rExpHome.status, 401);

    // 轮换令牌：旧令牌仍全部 401，新令牌恢复放行且再次携带 ?token= 强制 302 清洗
    const t2 = auth.rotateToken();
    assert.notEqual(t2, t1);
    assert.equal(
      (await httpReq({ port: boundPort, urlPath: '/api/config', headers: { 'X-Reader-Token': t1 } })).status,
      401
    );
    assert.equal(
      (await httpReq({ port: boundPort, urlPath: '/api/config', headers: { Cookie: 'mr_token=' + t1 } })).status,
      401
    );
    assert.equal(
      (await httpReq({ port: boundPort, urlPath: '/api/config', headers: { 'X-Reader-Token': t2 } })).status,
      200
    );

    const rReopen = await httpReq({
      port: boundPort,
      urlPath: '/?token=' + encodeURIComponent(t2),
      headers: { Cookie: 'mr_token=' + t2 },
    });
    assert.equal(rReopen.status, 302, 'repeated /?token= with existing valid cookie must unconditionally 302');
    assert.equal(rReopen.headers.location, '/');
    assert.equal(rReopen.headers['cache-control'], 'no-store');
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});

/* ========================================================================== */
/* 3. 全量鉴权矩阵：同时拉起 Web 模式 (localhost) 与 Electron 模式 (127.0.0.1)     */
/* ========================================================================== */

test('P0 dual-mode matrix: Web (localhost) and Electron (127.0.0.1) enforce identical access control across all 7 boundaries', async () => {
  const tmpRoot = makeTempDir('fp-p0-dual-');
  const sampleMd = path.join(tmpRoot, 'doc.md');
  const samplePng = path.join(tmpRoot, 'pixel.png');
  const sampleTxt = path.join(tmpRoot, 'secret.txt');
  const pngPayload = Buffer.from('89504E470D0A1A0A_TICKET_TEST_PAYLOAD', 'ascii');
  fs.writeFileSync(sampleMd, '# P0 Security Test\n\n![img](pixel.png)\n', 'utf8');
  fs.writeFileSync(samplePng, pngPayload);
  fs.writeFileSync(sampleTxt, 'confidential-local-file', 'utf8');

  const webTmp = path.join(tmpRoot, 'web_data');
  const electronTmp = path.join(tmpRoot, 'electron_data');
  fs.mkdirSync(webTmp, { recursive: true });
  fs.mkdirSync(electronTmp, { recursive: true });
  fs.copyFileSync(sampleMd, path.join(webTmp, 'doc.md'));
  fs.copyFileSync(samplePng, path.join(webTmp, 'pixel.png'));
  fs.copyFileSync(sampleTxt, path.join(webTmp, 'secret.txt'));
  fs.copyFileSync(sampleMd, path.join(electronTmp, 'doc.md'));
  fs.copyFileSync(samplePng, path.join(electronTmp, 'pixel.png'));
  fs.copyFileSync(sampleTxt, path.join(electronTmp, 'secret.txt'));

  // 同时拉起 Web 模式（CLI 入口，localhost）与 Electron 模式（start() 入口，127.0.0.1）
  const [webSrv, electronSrv] = await Promise.all([
    spawnWebModeServer(webTmp),
    spawnElectronModeServer(electronTmp),
  ]);

  try {
    assert.notEqual(webSrv.port, electronSrv.port, 'Web and Electron servers must listen on distinct ports simultaneously');

    async function runSecurityMatrix(srv, otherPort, dataDir) {
      const host = srv.connectHost;
      const port = srv.port;
      const token = srv.token;
      const cookieHdr = { Cookie: 'mr_token=' + token };
      const tokenHdr = { 'X-Reader-Token': token };
      const docPath = path.join(dataDir, 'doc.md');
      const pngPath = path.join(dataDir, 'pixel.png');
      const txtPath = path.join(dataDir, 'secret.txt');

      const send = (opts) => httpReq(Object.assign({ hostname: host, family: 4, port }, opts));

      // --- 边界 1 & 2：/api/health 开放，全部敏感 /api/* 与首页无令牌返回 401 ---
      const health = await send({ urlPath: '/api/health' });
      assert.equal(health.status, 200, `[${srv.mode}] /api/health must be open`);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.port, port);

      const unauthHome = await send({ urlPath: '/' });
      const unauthIndex = await send({ urlPath: '/index.html' });
      assert.equal(unauthHome.status, 401, `[${srv.mode}] / without token must be 401`);
      assert.equal(unauthIndex.status, 401, `[${srv.mode}] /index.html without token must be 401`);

      const sensitiveEndpoints = [
        { method: 'GET', urlPath: '/api/config' },
        { method: 'GET', urlPath: '/api/logs' },
        { method: 'POST', urlPath: '/api/ticket', body: { path: pngPath } },
        { method: 'GET', urlPath: '/api/browse?path=' + encodeURIComponent(dataDir) },
        { method: 'GET', urlPath: '/api/read?path=' + encodeURIComponent(docPath) },
        { method: 'GET', urlPath: '/api/raw?path=' + encodeURIComponent(txtPath) },
        { method: 'GET', urlPath: '/api/raw?path=' + encodeURIComponent(txtPath) + '&ticket=fake-ticket' },
        { method: 'GET', urlPath: '/api/asset?file=' + encodeURIComponent(docPath) + '&ref=pixel.png' },
        { method: 'GET', urlPath: '/api/file/stat?path=' + encodeURIComponent(docPath) },
        { method: 'GET', urlPath: '/api/subtitles?path=' + encodeURIComponent(docPath) },
        { method: 'GET', urlPath: '/api/annotations?path=' + encodeURIComponent(docPath) },
        { method: 'POST', urlPath: '/api/annotations', body: { path: docPath, items: [] } },
        { method: 'GET', urlPath: '/api/companion/note?path=' + encodeURIComponent(docPath) },
        { method: 'POST', urlPath: '/api/companion/note', body: { path: docPath, text: 'x' } },
        { method: 'POST', urlPath: '/api/companion/frame', body: { path: docPath } },
        { method: 'GET', urlPath: '/api/epub/meta?path=' + encodeURIComponent(docPath) },
        { method: 'GET', urlPath: '/api/epub/chapter?path=' + encodeURIComponent(docPath) + '&href=a.xhtml' },
        { method: 'GET', urlPath: '/api/epub/resource?path=' + encodeURIComponent(docPath) + '&href=a.png' },
        { method: 'POST', urlPath: '/api/search/index', body: { roots: [dataDir] } },
        { method: 'GET', urlPath: '/api/search/query?q=hello' },
        { method: 'GET', urlPath: '/api/state' },
        { method: 'POST', urlPath: '/api/state', body: { values: {} } },
        { method: 'GET', urlPath: '/api/state/backup' },
        { method: 'POST', urlPath: '/api/state/backup/preview', body: {} },
        { method: 'POST', urlPath: '/api/state/backup/restore', body: {} },
        { method: 'GET', urlPath: '/api/translate/config' },
        { method: 'POST', urlPath: '/api/translate/config', body: {} },
        { method: 'GET', urlPath: '/api/translate/status' },
        { method: 'POST', urlPath: '/api/translate', body: { texts: ['hi'] } },
        { method: 'POST', urlPath: '/api/translate/test', body: {} },
        { method: 'GET', urlPath: '/api/tts?text=hello' },
        { method: 'GET', urlPath: '/api/pdf-text?path=' + encodeURIComponent(docPath) },
        { method: 'GET', urlPath: '/api/pdf-pages?path=' + encodeURIComponent(docPath) },
        { method: 'POST', urlPath: '/api/detect', body: { text: 'hello' } },
        { method: 'GET', urlPath: '/api/dict?word=hello' },
        { method: 'GET', urlPath: '/api/pdf-translate/cache?path=' + encodeURIComponent(docPath) },
        { method: 'GET', urlPath: '/api/pdf-translate/current' },
        { method: 'POST', urlPath: '/api/pdf-translate/cancel', body: {} },
        { method: 'POST', urlPath: '/api/pdf-translate', body: {} },
        { method: 'GET', urlPath: '/api/pdf-translate/status?id=1' },
        { method: 'GET', urlPath: '/api/pdf-result?path=' + encodeURIComponent(docPath) },
        { method: 'POST', urlPath: '/api/pdf-engine/install', body: {} },
        { method: 'GET', urlPath: '/api/vocab' },
        { method: 'POST', urlPath: '/api/vocab', body: { items: [] } },
        { method: 'POST', urlPath: '/api/vocab/relocate', body: {} },
      ];

      const unauthStatuses = {};
      for (const ep of sensitiveEndpoints) {
        const r = await send(ep);
        assert.equal(r.status, 401, `[${srv.mode}] unauthenticated ${ep.method} ${ep.urlPath} must return 401, got ${r.status}`);
        unauthStatuses[ep.method + ' ' + ep.urlPath.split('?')[0]] = r.status;
      }

      // 错误令牌同样拒绝
      const badTok = await send({ urlPath: '/api/config', headers: { 'X-Reader-Token': 'wrong-token' } });
      assert.equal(badTok.status, 401);

      // --- 边界 3：Cookie 安全属性 + 首次与重复打开 ?token= 均强制 302 清洗 ---
      const firstOpen = await send({ urlPath: '/?token=' + encodeURIComponent(token) });
      assert.equal(firstOpen.status, 302, `[${srv.mode}] first /?token= must 302`);
      assert.equal(firstOpen.headers.location, '/');
      assert.equal(firstOpen.headers['cache-control'], 'no-store');
      assert.equal(firstOpen.headers['referrer-policy'], 'no-referrer');
      assert.equal(firstOpen.headers['x-content-type-options'], 'nosniff');

      const cookieStr = getSetCookieList(firstOpen.headers).find((c) => c.startsWith('mr_token=')) || '';
      assert.ok(cookieStr.includes('mr_token=' + token), `[${srv.mode}] Set-Cookie must set mr_token`);
      assert.ok(cookieStr.includes('Path=/'), `[${srv.mode}] Cookie must set Path=/`);
      assert.ok(cookieStr.includes('HttpOnly'), `[${srv.mode}] Cookie must set HttpOnly`);
      assert.ok(cookieStr.includes('SameSite=Strict'), `[${srv.mode}] Cookie must set SameSite=Strict`);
      assert.equal(cookieStr.includes('Secure'), false, `[${srv.mode}] HTTP Cookie must not set Secure`);

      // 带有效 Cookie 访问干净首页返回 200 + CSP
      const cleanHome = await send({ urlPath: '/', headers: cookieHdr });
      assert.equal(cleanHome.status, 200);
      assert.ok(String(cleanHome.headers['content-security-policy'] || '').includes("frame-ancestors 'none'"));

      // 重复携带 ?token=（即使已带有效 Cookie）仍无条件 302 到 / 且带 Set-Cookie + Cache-Control: no-store
      const repeatOpenRoot = await send({ urlPath: '/?token=' + encodeURIComponent(token), headers: cookieHdr });
      assert.equal(repeatOpenRoot.status, 302, `[${srv.mode}] repeated /?token= with Cookie must still 302`);
      assert.equal(repeatOpenRoot.headers.location, '/');
      assert.equal(repeatOpenRoot.headers['cache-control'], 'no-store');
      assert.ok(getSetCookieList(repeatOpenRoot.headers).some((c) => c.includes('mr_token=' + token)));

      const repeatOpenIndex = await send({ urlPath: '/index.html?token=' + encodeURIComponent(token), headers: cookieHdr });
      assert.equal(repeatOpenIndex.status, 302, `[${srv.mode}] repeated /index.html?token= with Cookie must still 302`);
      assert.equal(repeatOpenIndex.headers.location, '/');
      assert.equal(repeatOpenIndex.headers['cache-control'], 'no-store');

      // --- 边界 4：10 并发抢占同一一次性 Ticket 严格仅 1 个 200 / 9 个 403 ---
      const badTicketExt = await send({
        method: 'POST',
        urlPath: '/api/ticket',
        headers: tokenHdr,
        body: { path: txtPath },
      });
      assert.equal(badTicketExt.status, 403, `[${srv.mode}] .txt ticket must be forbidden`);

      const ticketRes = await send({
        method: 'POST',
        urlPath: '/api/ticket',
        headers: tokenHdr,
        body: { path: pngPath },
      });
      assert.equal(ticketRes.status, 200, `[${srv.mode}] .png ticket creation must succeed`);
      const ticketUrl = new URL(ticketRes.json.url);
      const rawTicketValue = ticketUrl.searchParams.get('ticket');
      assert.ok(rawTicketValue && rawTicketValue.length >= 32);

      // 10 个并发请求不带 Token / Cookie 同时抢占同一票据
      const raceResults = await Promise.all(
        Array.from({ length: 10 }, () => send({ urlPath: ticketUrl.pathname + ticketUrl.search }))
      );
      const okHits = raceResults.filter((r) => r.status === 200);
      const deniedHits = raceResults.filter((r) => r.status === 403);
      assert.equal(okHits.length, 1, `[${srv.mode}] 10-way ticket race must have strictly 1x 200, got ${okHits.length}`);
      assert.equal(deniedHits.length, 9, `[${srv.mode}] 10-way ticket race must have strictly 9x 403, got ${deniedHits.length}`);
      assert.deepStrictEqual(okHits[0].body, pngPayload);

      // 二次复用继续 403
      const replayTicket = await send({ urlPath: ticketUrl.pathname + ticketUrl.search });
      assert.equal(replayTicket.status, 403);

      // --- 边界 5：跨站与同机跨端口 CSRF 拒绝（即便携带合法 Cookie） ---
      const csrfBlockedCases = [
        ['origin-external', { Origin: 'https://evil.example' }],
        ['origin-null', { Origin: 'null' }],
        ['origin-file-proto', { Origin: 'file://localhost/tmp/x.html' }],
        ['origin-ftp-proto', { Origin: 'ftp://127.0.0.1:' + port }],
        ['origin-cross-port-3000', { Origin: 'http://localhost:3000' }],
        ['origin-cross-port-peer', { Origin: 'http://' + host + ':' + otherPort }],
        ['origin-default-port-80', { Origin: 'http://localhost' }],
        ['referer-cross-port-3000', { Referer: 'http://localhost:3000/attack.html' }],
        ['referer-cross-port-peer', { Referer: 'http://' + host + ':' + otherPort + '/attack.html' }],
        ['referer-external', { Referer: 'https://evil.example/csrf.html' }],
        ['referer-file-proto', { Referer: 'file:///C:/Users/victim/evil.html' }],
        ['sec-fetch-cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
        ['sec-fetch-same-site', { 'Sec-Fetch-Site': 'same-site' }],
      ];
      const csrfSummary = {};
      for (const [label, extraHdr] of csrfBlockedCases) {
        const r = await send({
          urlPath: '/api/config',
          headers: Object.assign({}, cookieHdr, extraHdr),
        });
        assert.equal(r.status, 403, `[${srv.mode}] CSRF vector ${label} must be 403, got ${r.status}`);
        csrfSummary[label] = r.status;
      }

      // 合法同源 Origin 与 Referer 放行
      const sameOriginOk = await send({
        urlPath: '/api/config',
        headers: Object.assign({}, cookieHdr, {
          Origin: 'http://' + host + ':' + port,
          'Sec-Fetch-Site': 'same-origin',
        }),
      });
      assert.equal(sameOriginOk.status, 200, `[${srv.mode}] exact same-origin Origin must pass`);

      const sameRefererOk = await send({
        urlPath: '/api/config',
        headers: Object.assign({}, cookieHdr, {
          Referer: 'http://' + host + ':' + port + '/index.html',
        }),
      });
      assert.equal(sameRefererOk.status, 200, `[${srv.mode}] exact same-origin Referer must pass`);

      // --- 边界 6：恶意 Host / 错误端口 / 越界端口拒绝（防 DNS Rebinding） ---
      const hostBlockedCases = [
        ['host-attacker', 'attacker.example:' + port],
        ['host-suffix-spoof', '127.0.0.1.evil.test:' + port],
        ['host-sub-localhost', 'evil.localhost:' + port],
        ['host-wrong-port-peer', host + ':' + otherPort],
        ['host-wrong-port-3000', 'localhost:3000'],
        ['host-missing-port', host],
        ['host-port-0', '127.0.0.1:0'],
        ['host-port-65536', '127.0.0.1:65536'],
      ];
      const hostSummary = {};
      for (const [label, badHost] of hostBlockedCases) {
        const r = await send({
          urlPath: '/api/health',
          headers: { Host: badHost },
        });
        assert.equal(r.status, 403, `[${srv.mode}] bad Host ${label} (${badHost}) must be 403, got ${r.status}`);
        hostSummary[label] = r.status;
      }

      // --- 边界 7：日志脱敏确认 token 与 ticket 均不落盘/不出现在 /api/logs ---
      const logsRes = await send({ urlPath: '/api/logs', headers: tokenHdr });
      assert.equal(logsRes.status, 200);
      const joinedLogs = (logsRes.json.logs || []).join('\n');
      assert.ok(joinedLogs.includes('token=***'), `[${srv.mode}] logs must contain redacted token=***`);
      assert.ok(joinedLogs.includes('ticket=***'), `[${srv.mode}] logs must contain redacted ticket=***`);
      assert.equal(joinedLogs.includes(token), false, `[${srv.mode}] logs must never leak raw access token`);
      assert.equal(joinedLogs.includes(rawTicketValue), false, `[${srv.mode}] logs must never leak raw ticket`);

      return {
        healthStatus: health.status,
        unauthHome: unauthHome.status,
        unauthIndex: unauthIndex.status,
        unauthStatuses,
        firstOpenStatus: firstOpen.status,
        repeatOpenRootStatus: repeatOpenRoot.status,
        repeatOpenIndexStatus: repeatOpenIndex.status,
        cleanHomeStatus: cleanHome.status,
        ticketRace200: okHits.length,
        ticketRace403: deniedHits.length,
        ticketReplay: replayTicket.status,
        csrfSummary,
        sameOriginOk: sameOriginOk.status,
        sameRefererOk: sameRefererOk.status,
        hostSummary,
        logsRedacted: !joinedLogs.includes(token) && !joinedLogs.includes(rawTicketValue),
      };
    }

    const [webResult, electronResult] = await Promise.all([
      runSecurityMatrix(webSrv, electronSrv.port, webTmp),
      runSecurityMatrix(electronSrv, webSrv.port, electronTmp),
    ]);

    assert.deepStrictEqual(
      webResult,
      electronResult,
      'Web (localhost) and Electron (127.0.0.1) must exhibit identical access control verdicts'
    );
  } finally {
    await Promise.all([webSrv.stop(), electronSrv.stop()]);
    rmrf(tmpRoot);
  }
});
