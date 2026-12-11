'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { makeTempDir, rmrf } = require('./helpers/render_harness');

const { createAuth, redactUrl } = require('../src/server/auth');
const { safeJoin } = require('../src/server/files');
const { resolveFromWorkspaces } = require('../src/server/fingerprint');
const { createFileRoutes } = require('../src/server/routes/files');
const { createStateRoutes } = require('../src/server/routes/state');
const backupMod = require('../src/server/backup');

function httpRequest(port, method, urlPath, headers, rawBody) {
  return new Promise((resolve, reject) => {
    const payload = typeof rawBody === 'string'
      ? rawBody
      : rawBody !== undefined
        ? JSON.stringify(rawBody)
        : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: Object.assign(
          payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
          headers || {}
        ),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function startServer(appDir, opts) {
  const o = opts || {};
  const token = 'test-token-hardening-987654';
  const auth = createAuth(token);
  const handleFiles = createFileRoutes({ auth, getRoot: () => appDir, fallbackImageRoots: [] });
  const handleState = createStateRoutes({
    appDir,
    translator: o.translator || null,
    restoreRateLimit: o.restoreRateLimit,
    backupLimits: o.backupLimits,
    writeJsonOverride: o.writeJsonOverride,
  });

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(parsed.pathname);
    if (!auth.checkRequestAccess(req, res, parsed, pathname)) return;
    if (await handleFiles(req, res, parsed, pathname)) return;
    if (await handleState(req, res, parsed, pathname)) return;
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, token, auth };
}

test('P0-3: per-key optimistic concurrency merges disjoint keys and rejects stale same-key writes with HTTP 409', async () => {
  const tmpDir = makeTempDir('fp-p03-');
  const { server, port, token } = await startServer(tmpDir);
  const h = { 'X-Reader-Token': token };

  try {
    // 初始写入，revision = 1
    const init = await httpRequest(port, 'POST', '/api/state', h, {
      values: { 'media-reader/theme': 'light', 'media-reader/font': '16' },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.revision, 1);

    // 窗口 A 与窗口 B 基于同一 baseRevision=1 修改不同键 -> 均成功且保留双方修改
    const winA = await httpRequest(port, 'POST', '/api/state', h, {
      baseRevision: 1,
      values: { 'media-reader/theme': 'dark' },
    });
    assert.equal(winA.status, 200);
    assert.equal(winA.json.revision, 2);

    const winB = await httpRequest(port, 'POST', '/api/state', h, {
      baseRevision: 1,
      values: { 'media-reader/font': '20' },
    });
    assert.equal(winB.status, 200);
    assert.equal(winB.json.revision, 3);

    const afterDisjoint = await httpRequest(port, 'GET', '/api/state', h);
    assert.equal(afterDisjoint.json.values['media-reader/theme'], 'dark');
    assert.equal(afterDisjoint.json.values['media-reader/font'], '20');

    // 窗口 C 基于旧 baseRevision=1 修改已被窗口 A 改过的 theme -> 返回 409
    const winC = await httpRequest(port, 'POST', '/api/state', h, {
      baseRevision: 1,
      values: { 'media-reader/theme': 'sepia' },
    });
    assert.equal(winC.status, 409);
    assert.equal(winC.json.code, 'state-conflict');
    assert.equal(winC.json.revision, 3);
    assert.deepStrictEqual(winC.json.conflictKeys, ['media-reader/theme']);
    assert.equal(winC.json.serverValues['media-reader/theme'], 'dark');

    // 旧协议客户端（不带 baseRevision）仍向后兼容
    const legacy = await httpRequest(port, 'POST', '/api/state', h, {
      values: { 'media-reader/wide': '1' },
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.revision, 4);

    // 非法 baseRevision 返回 400
    const badRev = await httpRequest(port, 'POST', '/api/state', h, {
      baseRevision: -1,
      values: { 'media-reader/wide': '0' },
    });
    assert.equal(badRev.status, 400);

    // 并发提交多个不同键保持 revision 串行递增一致
    const parallel = await Promise.all([
      httpRequest(port, 'POST', '/api/state', h, { baseRevision: 4, values: { 'media-reader/tocOff': '1' } }),
      httpRequest(port, 'POST', '/api/state', h, { baseRevision: 4, values: { 'media-reader/pdfZoom': '125' } }),
      httpRequest(port, 'POST', '/api/state', h, { baseRevision: 4, values: { 'media-reader/sidebarTab': 'files' } }),
    ]);
    assert.deepStrictEqual(parallel.map((r) => r.status), [200, 200, 200]);
    const finalState = await httpRequest(port, 'GET', '/api/state', h);
    assert.equal(finalState.json.revision, 7);
    assert.equal(finalState.json.values['media-reader/tocOff'], '1');
    assert.equal(finalState.json.values['media-reader/pdfZoom'], '125');
    assert.equal(finalState.json.values['media-reader/sidebarTab'], 'files');
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});

test('P1-3: backup SHA-256 integrity detects tampering/corruption while staying compatible with legacy v1 backups', async () => {
  const tmpDir = makeTempDir('fp-p13-');
  const { server, port, token } = await startServer(tmpDir);
  const h = { 'X-Reader-Token': token };

  try {
    await httpRequest(port, 'POST', '/api/state', h, { values: { 'media-reader/theme': 'dark' } });
    const exported = await httpRequest(port, 'GET', '/api/state/backup', h);
    assert.equal(exported.status, 200);
    assert.equal(exported.json.integrity.algorithm, 'sha256');
    assert.match(exported.json.integrity.digest, /^[0-9a-f]{64}$/);

    // 1) 正常备份校验通过
    const okRestore = await httpRequest(port, 'POST', '/api/state/backup/restore', h, exported.json);
    assert.equal(okRestore.status, 200);
    assert.equal(okRestore.json.integrityVerified, true);
    assert.equal(okRestore.json.legacyFormat, false);

    // 2) 篡改内容后校验失败
    const tampered = JSON.parse(JSON.stringify(exported.json));
    tampered.state.values['media-reader/theme'] = 'tampered';
    const badRestore = await httpRequest(port, 'POST', '/api/state/backup/restore', h, tampered);
    assert.equal(badRestore.status, 400);
    assert.match(badRestore.json.error, /完整性校验失败/);

    // 3) 截断 / 非法 JSON / 空文件被拒绝
    const truncated = await httpRequest(port, 'POST', '/api/state/backup/restore', h, '{"schema":"folioprism-backup-v1"');
    assert.equal(truncated.status, 400);
    const emptyBody = await httpRequest(port, 'POST', '/api/state/backup/restore', h, '');
    assert.equal(emptyBody.status, 400);

    // 4) 旧版 v1（无 integrity 字段）仍可兼容导入
    const legacySnap = JSON.parse(JSON.stringify(exported.json));
    delete legacySnap.integrity;
    const legacyRes = await httpRequest(port, 'POST', '/api/state/backup/restore', h, legacySnap);
    assert.equal(legacyRes.status, 200);
    assert.equal(legacyRes.json.legacyFormat, true);
    assert.equal(legacyRes.json.integrityVerified, false);
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});

test('P1-4: /api/state/backup/preview is read-only and failed restore rolls back all files atomically', async () => {
  const tmpDir = makeTempDir('fp-p14-');
  const annoHash = 'b'.repeat(40);
  const newAnnoHash = 'c'.repeat(40);

  // 准备现有本地数据
  fs.mkdirSync(path.join(tmpDir, 'vocab'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'annotations'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'state.json'), JSON.stringify({ version: 1, revision: 2, updatedAt: 100, values: { 'media-reader/theme': 'original' } }), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'vocab', 'vocab.json'), JSON.stringify({ version: 1, updatedAt: 100, items: [{ word: 'original-word' }] }), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'annotations', annoHash + '.json'), JSON.stringify({ version: 1, items: [{ id: 'orig-a1', quote: 'keep me' }] }), 'utf8');

  let failOnAnno = false;
  const failingWrite = async (targetPath, data) => {
    if (failOnAnno && targetPath.endsWith(newAnnoHash + '.json')) {
      throw new Error('simulated disk full error');
    }
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.promises.writeFile(targetPath, JSON.stringify(data, null, 2), 'utf8');
  };

  let lastConfigPatch = null;
  const { server, port, token } = await startServer(tmpDir, {
    writeJsonOverride: failingWrite,
    translator: { updateConfig(patch) { lastConfigPatch = patch; } },
  });
  const h = { 'X-Reader-Token': token };

  try {
    const incoming = {
      schema: 'folioprism-backup-v1',
      exportedAt: Date.now(),
      state: { values: { 'media-reader/theme': 'restored-theme', 'media-reader/font': '22' } },
      vocab: { items: [{ word: 'new1' }, { word: 'new2' }] },
      annotations: {
        [newAnnoHash + '.json']: { version: 1, items: [{ id: 'n1', quote: 'q1' }, { id: 'n2', quote: 'q2' }] },
      },
      config: { targetLang: 'ja', openai: { apiKey: 'sk-should-be-stripped', model: 'deepseek-chat' } },
    };
    incoming.integrity = backupMod.computeBackupIntegrity(incoming);

    // 1) 预览返回准确计数且绝不修改磁盘文件
    const prev = await httpRequest(port, 'POST', '/api/state/backup/preview', h, incoming);
    assert.equal(prev.status, 200);
    assert.equal(prev.json.valid, true);
    assert.equal(prev.json.integrityVerified, true);
    assert.deepStrictEqual(prev.json.counts, {
      stateKeys: 2,
      vocabItems: 2,
      annotationFiles: 1,
      annotationItems: 2,
    });
    assert.ok(prev.json.preservedLocalSettings.includes('openai.apiKeyEncrypted'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'state.json'), 'utf8')).values['media-reader/theme'], 'original');
    assert.equal(fs.existsSync(path.join(tmpDir, 'annotations', newAnnoHash + '.json')), false);

    // 2) 恢复中途在写批注阶段失败 -> state.json / vocab.json / annotations 全部回滚到原始状态
    failOnAnno = true;
    const failed = await httpRequest(port, 'POST', '/api/state/backup/restore', h, incoming);
    assert.equal(failed.status, 500);
    assert.match(failed.json.error, /已回滚/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'state.json'), 'utf8')).values['media-reader/theme'], 'original');
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'vocab', 'vocab.json'), 'utf8')).items[0].word, 'original-word');
    assert.equal(fs.existsSync(path.join(tmpDir, 'annotations', newAnnoHash + '.json')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'annotations', annoHash + '.json')), true);

    // 3) 故障消除后恢复成功，数据计数与预览一致，且敏感字段被剥离
    failOnAnno = false;
    const ok = await httpRequest(port, 'POST', '/api/state/backup/restore', h, incoming);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.stateKeys, prev.json.counts.stateKeys);
    assert.equal(ok.json.vocabItems, prev.json.counts.vocabItems);
    assert.equal(ok.json.annotationFiles, prev.json.counts.annotationFiles);
    assert.equal(lastConfigPatch.openai.apiKey, undefined);
    assert.equal(lastConfigPatch.targetLang, 'ja');
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});

test('P2-1: security hardening covers HTTPS-aware Secure cookie, backup JSON depth/size limits, rate limit, path boundaries, and log redaction', async () => {
  const tmpDir = makeTempDir('fp-p21-');
  const { server, port, token, auth } = await startServer(tmpDir, {
    restoreRateLimit: { windowMs: 60000, max: 2 },
    backupLimits: { maxDepth: 6, maxArrayLength: 5 },
  });
  const h = { 'X-Reader-Token': token };

  try {
    // 1) Cookie Secure 属性按实际传输协议自适应（HTTP 不加，TLS 加）
    const httpCookie = auth.buildAuthCookie({ socket: { encrypted: false } });
    assert.equal(httpCookie.includes('Secure'), false);
    assert.ok(httpCookie.includes('HttpOnly') && httpCookie.includes('SameSite=Strict'));

    const httpsCookie = auth.buildAuthCookie({ socket: { encrypted: true } });
    assert.ok(httpsCookie.includes('; Secure'));

    // 2) JSON 嵌套深度超限与数组长度超限在服务端被拦截
    let deep = { leaf: 'x' };
    for (let i = 0; i < 10; i++) deep = { nested: deep };
    const deepRes = await httpRequest(port, 'POST', '/api/state/backup/preview', h, {
      schema: 'folioprism-backup-v1',
      config: deep,
    });
    assert.equal(deepRes.status, 400);
    assert.match(deepRes.json.error, /嵌套深度/);

    const hugeArrRes = await httpRequest(port, 'POST', '/api/state/backup/preview', h, {
      schema: 'folioprism-backup-v1',
      vocab: { items: [1, 2, 3, 4, 5, 6] },
    });
    assert.equal(hugeArrRes.status, 400);
    assert.match(hugeArrRes.json.error, /数组长度/);

    // 3) 恢复接口速率限制生效返回 429
    const minimal = { schema: 'folioprism-backup-v1', state: { values: {} } };
    const r1 = await httpRequest(port, 'POST', '/api/state/backup/restore', h, minimal);
    const r2 = await httpRequest(port, 'POST', '/api/state/backup/restore', h, minimal);
    const r3 = await httpRequest(port, 'POST', '/api/state/backup/restore', h, minimal);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.ok(r3.headers['retry-after']);

    // 4) 路径穿越、符号链接与 /api/asset 边界校验
    assert.equal(safeJoin(tmpDir, '../escape.txt'), null);
    assert.equal(await resolveFromWorkspaces('../secret.md', [{ path: tmpDir }]), '');

    const docPath = path.join(tmpDir, 'doc.md');
    fs.writeFileSync(docPath, '# doc', 'utf8');
    const absRefRes = await httpRequest(
      port,
      'GET',
      '/api/asset?file=' + encodeURIComponent(docPath) + '&ref=' + encodeURIComponent('/etc/passwd'),
      h
    );
    assert.equal(absRefRes.status, 403);
    const badExtRes = await httpRequest(
      port,
      'GET',
      '/api/asset?file=' + encodeURIComponent(docPath) + '&ref=' + encodeURIComponent('doc.md'),
      h
    );
    assert.equal(badExtRes.status, 403);

    // 5) 日志 URL 脱敏校验
    const redacted = redactUrl('/api/tts?token=secret123&text=private_content&word=secret_word');
    assert.equal(redacted.includes('secret123'), false);
    assert.equal(redacted.includes('private_content'), false);
    assert.equal(redacted.includes('secret_word'), false);
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});
