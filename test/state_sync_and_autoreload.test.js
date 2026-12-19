'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { makeTempDir, rmrf, createDomHarness } = require('./helpers/render_harness');

const fingerprint = require('../src/server/fingerprint');
const { createAuth } = require('../src/server/auth');
const { createFileRoutes } = require('../src/server/routes/files');
const { createVocabRoutes } = require('../src/server/routes/vocab');
const { createStateRoutes, stripConfigSecrets } = require('../src/server/routes/state');

function httpRequest(port, method, urlPath, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: Object.assign(
          payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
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
    if (payload) req.write(payload);
    req.end();
  });
}

async function startTestServer(appDir, fakeTranslator) {
  const token = 'test-token-state-sync-123456';
  const auth = createAuth(token);
  const handleFiles = createFileRoutes({ auth, getRoot: () => appDir, fallbackImageRoots: [] });
  const handleVocab = createVocabRoutes({ appDir });
  const handleState = createStateRoutes({ appDir, translator: fakeTranslator || null });

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(parsed.pathname);
    if (!auth.checkRequestAccess(req, res, parsed, pathname)) return;
    if (await handleFiles(req, res, parsed, pathname)) return;
    if (await handleVocab(req, res, parsed, pathname)) return;
    if (await handleState(req, res, parsed, pathname)) return;
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, port, token, handleState };
}

test('Server /api/state: requires auth, persists whitelisted keys atomically, ignores unsafe keys, and supports removal', async () => {
  const tmpDir = makeTempDir('fp-state-api-');
  const { server, port, token } = await startTestServer(tmpDir);
  const authHeaders = { 'X-Reader-Token': token };

  try {
    // 1) 未带令牌拒绝访问
    const unauth = await httpRequest(port, 'GET', '/api/state');
    assert.equal(unauth.status, 401);

    // 2) 初始为空
    const empty = await httpRequest(port, 'GET', '/api/state', authHeaders);
    assert.equal(empty.status, 200);
    assert.equal(empty.json.revision, 0);
    assert.deepStrictEqual(empty.json.values, {});

    // 3) 写入白名单键 + 尝试注入非法键
    const post1 = await httpRequest(port, 'POST', '/api/state', authHeaders, {
      values: {
        'media-reader/theme': 'dark',
        'media-reader/sidebarWidth': '312',
        'media-reader/workspaces': JSON.stringify({ version: 1, items: [{ id: 'w1', path: 'D:/Notes' }] }),
        'evil/key': 'should-be-dropped',
        '__proto__': 'polluted',
      },
    });
    assert.equal(post1.status, 200);
    assert.equal(post1.json.ok, true);
    assert.equal(post1.json.revision, 1);
    assert.equal(post1.json.count, 3);

    // 4) 再次读取确认落盘且过滤非法键
    const get1 = await httpRequest(port, 'GET', '/api/state', authHeaders);
    assert.equal(get1.status, 200);
    assert.equal(get1.json.values['media-reader/theme'], 'dark');
    assert.equal(get1.json.values['media-reader/sidebarWidth'], '312');
    assert.equal(get1.json.values['evil/key'], undefined);
    assert.equal(fs.existsSync(path.join(tmpDir, 'state.json')), true);

    // 5) 删除键并递增 revision
    const post2 = await httpRequest(port, 'POST', '/api/state', authHeaders, {
      remove: ['media-reader/theme'],
    });
    assert.equal(post2.status, 200);
    assert.equal(post2.json.revision, 2);
    const get2 = await httpRequest(port, 'GET', '/api/state', authHeaders);
    assert.equal(get2.json.values['media-reader/theme'], undefined);
    assert.ok(get2.json.values['media-reader/workspaces']);
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});

test('Server /api/state/backup & restore: strips secrets, preserves local credentials, and rotates auto-backups', async () => {
  const tmpDir = makeTempDir('fp-backup-api-');
  let restoredConfigPatch = null;
  const fakeTranslator = {
    updateConfig(patch) {
      restoredConfigPatch = patch;
    },
  };

  // 预先写入含敏感密文的 config.json、vocab.json 与批注文件
  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({
      service: 'openai',
      targetLang: 'zh-CN',
      glossary: { global: 'Transformer = 变换器', byDir: {} },
      openai: {
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-plain-never-export',
        apiKeyEncrypted: 'DPAPI-SECRET-BLOB',
        apiKeyEncoding: 'safeStorage-v1',
        model: 'deepseek-chat',
      },
      pdf: { service: 'openai', pdf2zhPath: 'C:/secret/pdf2zh.exe', extraArgs: '--debug' },
      tts: { engine: 'auto', localPythonPath: 'C:/secret/python.exe' },
    }),
    'utf8'
  );
  fs.mkdirSync(path.join(tmpDir, 'annotations'), { recursive: true });
  const fakeHash = 'a'.repeat(40);
  fs.writeFileSync(
    path.join(tmpDir, 'annotations', fakeHash + '.json'),
    JSON.stringify({ version: 1, items: [{ id: 'a1', quote: 'hello' }] }),
    'utf8'
  );

  const { server, port, token, handleState } = await startTestServer(tmpDir, fakeTranslator);
  const authHeaders = { 'X-Reader-Token': token };

  try {
    await httpRequest(port, 'POST', '/api/state', authHeaders, {
      values: { 'media-reader/font': '18' },
    });

    // 1) 导出备份：不得包含任何敏感凭据或本机程序绝对路径
    const exported = await httpRequest(port, 'GET', '/api/state/backup', authHeaders);
    assert.equal(exported.status, 200);
    const snap = exported.json;
    assert.equal(snap.schema, 'folioprism-backup-v1');
    assert.equal(snap.state.values['media-reader/font'], '18');
    assert.equal(snap.config.openai.apiKey, undefined);
    assert.equal(snap.config.openai.apiKeyEncrypted, undefined);
    assert.equal(snap.config.openai.apiKeyEncoding, undefined);
    assert.equal(snap.config.pdf.pdf2zhPath, undefined);
    assert.equal(snap.config.tts.localPythonPath, undefined);
    assert.equal(snap.config.glossary.global, 'Transformer = 变换器');
    assert.ok(snap.annotations[fakeHash + '.json']);

    // 2) 恢复旧版无摘要备份：即使恶意塞入 apiKey 字段也会被剥离
    delete snap.integrity;
    snap.config.openai.apiKey = 'sk-injected';
    const restored = await httpRequest(port, 'POST', '/api/state/backup/restore', authHeaders, snap);
    assert.equal(restored.status, 200);
    assert.equal(restored.json.ok, true);
    assert.equal(restored.json.stateKeys, 1);
    assert.equal(restored.json.annotationFiles, 1);
    assert.equal(restored.json.configRestored, true);
    assert.equal(restoredConfigPatch.openai.apiKey, undefined);
    assert.equal(restoredConfigPatch.glossary.global, 'Transformer = 变换器');

    // 3) 自动轮转快照：最多保留 5 份
    const backupsDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']) {
      fs.writeFileSync(path.join(backupsDir, `auto-${d}.json`), '{}', 'utf8');
    }
    const autoRes = await handleState.createAutoBackupIfDue();
    assert.equal(autoRes.created, true);
    const remaining = fs.readdirSync(backupsDir).filter((f) => /^auto-\d{4}-\d{2}-\d{2}\.json$/.test(f));
    assert.equal(remaining.length, 5);
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});

test('Portable mode: FOLIOPRISM_PORTABLE_DIR redirects translator APP_DIR cleanly', () => {
  const tmpPortable = makeTempDir('fp-portable-');
  const prev = process.env.FOLIOPRISM_PORTABLE_DIR;
  const translatorPath = require.resolve('../src/translator');
  try {
    process.env.FOLIOPRISM_PORTABLE_DIR = tmpPortable;
    delete require.cache[translatorPath];
    const tr = require('../src/translator');
    assert.equal(tr.APP_DIR, path.resolve(tmpPortable));
  } finally {
    if (prev === undefined) delete process.env.FOLIOPRISM_PORTABLE_DIR;
    else process.env.FOLIOPRISM_PORTABLE_DIR = prev;
    delete require.cache[translatorPath];
    rmrf(tmpPortable);
  }
});

test('Fingerprint, /api/file/stat, and /api/vocab/relocate: self-heals vocab source path after file move/rename', async () => {
  const tmpDir = makeTempDir('fp-relocate-');
  const docsA = path.join(tmpDir, 'folderA');
  const docsB = path.join(tmpDir, 'folderB');
  fs.mkdirSync(docsA, { recursive: true });
  fs.mkdirSync(docsB, { recursive: true });

  const oldFile = path.join(docsA, 'paper.md');
  const newFile = path.join(docsB, 'paper-renamed.md');
  fs.writeFileSync(oldFile, '# Attention Is All You Need\nScaled Dot-Product Attention.\n', 'utf8');

  const { server, port, token } = await startTestServer(tmpDir);
  const authHeaders = { 'X-Reader-Token': token };

  try {
    // 1) /api/file/stat 返回 mtime:size 指纹
    const stat1 = await httpRequest(port, 'GET', '/api/file/stat?path=' + encodeURIComponent(oldFile), authHeaders);
    assert.equal(stat1.status, 200);
    assert.equal(stat1.json.exists, true);
    assert.ok(stat1.json.fingerprint.includes(':'));

    // 2) 保存生词：服务端自动补齐 sourceSampleHash
    const saveRes = await httpRequest(port, 'POST', '/api/vocab', authHeaders, {
      items: [{
        word: 'attention',
        meanings: ['注意力'],
        sourceFile: oldFile,
        sourceName: 'paper.md',
        sourceDir: docsA,
      }],
    });
    assert.equal(saveRes.status, 200);
    assert.ok(saveRes.json.items[0].sourceSampleHash, 'vocab item should receive sourceSampleHash automatically');

    // 3) 移动并重命名原文件后调用 /api/vocab/relocate 自动自愈路径
    fs.renameSync(oldFile, newFile);
    const reloc = await httpRequest(port, 'POST', '/api/vocab/relocate', authHeaders, { filePath: newFile });
    assert.equal(reloc.status, 200);
    assert.equal(reloc.json.updated, 1);

    const vocabAfter = await httpRequest(port, 'GET', '/api/vocab', authHeaders);
    assert.equal(vocabAfter.json.items[0].sourceFile, newFile);
    assert.equal(vocabAfter.json.items[0].sourceName, 'paper-renamed.md');
    assert.equal(vocabAfter.json.items[0].sourceDir, docsB);

    // 4) 磁盘修改文件后 /api/file/stat 指纹立即可见变化
    fs.writeFileSync(newFile, '# Attention Is All You Need\nUpdated paragraph with extra content.\n', 'utf8');
    const stat2 = await httpRequest(port, 'GET', '/api/file/stat?path=' + encodeURIComponent(newFile), authHeaders);
    assert.notEqual(stat2.json.fingerprint, stat1.json.fingerprint);

    // 5) 工作区相对路径工具验证
    const rel = fingerprint.toWorkspaceRelative(newFile, [{ path: tmpDir }]);
    assert.equal(rel, 'folderB/paper-renamed.md');
    const resolved = await fingerprint.resolveFromWorkspaces(rel, [{ path: tmpDir }]);
    assert.equal(path.resolve(resolved), path.resolve(newFile));
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});

test('Frontend state-sync & auto-reload: hydrates, migrates, syncs localStorage, and reloads on external edit', async () => {
  const remoteState = { 'media-reader/theme': 'dark' };
  const postedPayloads = [];
  let currentStatFp = '1000:120';
  let fileBody = '# Auto Reload Doc\n\nVersion 1 content.';
  const docPath = 'D:/Research/note.md';

  const h = createDomHarness({
    files: {
      [docPath]: { text: fileBody },
    },
    customFetch(u, init, jsonRes) {
      if (u.pathname === '/api/state' && (!init || !init.method || init.method === 'GET')) {
        return jsonRes(200, { version: 1, revision: 1, values: Object.assign({}, remoteState) });
      }
      if (u.pathname === '/api/state' && init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        postedPayloads.push(body);
        Object.assign(remoteState, body.values || {});
        return jsonRes(200, { ok: true, revision: 2 });
      }
      if (u.pathname === '/api/file/stat') {
        return jsonRes(200, { exists: true, isFile: true, fingerprint: currentStatFp });
      }
      if (u.pathname === '/api/vocab/relocate') {
        return jsonRes(200, { ok: true, updated: 0 });
      }
      if (u.pathname === '/api/read') {
        return jsonRes(200, { text: fileBody, name: 'note.md', path: docPath });
      }
      return undefined;
    },
  });

  // 等待 boot() 完成水合与初始化
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !(h.sandbox.__reader && h.sandbox.__reader.ready)) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(h.sandbox.__reader.ready, true);

  // 1) 启动期已将服务端 theme=dark 水合到 localStorage
  assert.equal(h.sandbox.localStorage.getItem('media-reader/theme'), 'dark');
  assert.equal(h.sandbox.__reader.stateSync.stats().available, true);
  assert.equal(h.sandbox.__reader.stateSync.stats().bridgeInstalled, true);

  // 2) 写入 LS 键后 flush 应同步到服务端
  h.sandbox.localStorage.setItem('media-reader/wide', '1');
  await h.sandbox.__reader.stateSync.flush();
  assert.equal(remoteState['media-reader/wide'], '1');

  // 3) 打开文档 -> 模拟磁盘外部修改 -> 触发 autoReload.check() 自动刷新正文
  await h.sandbox.__reader.openFile(docPath);
  await new Promise((r) => setTimeout(r, 30));
  assert.match(h.sandbox.document.getElementById('content').textContent, /Version 1 content/);

  const unchanged = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(unchanged.reloaded, false);
  assert.equal(unchanged.reason, 'unchanged');

  fileBody = '# Auto Reload Doc\n\nVersion 2 updated from VS Code.';
  currentStatFp = '2000:250';
  const reloaded = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(reloaded.reloaded, true);
  assert.match(h.sandbox.document.getElementById('content').textContent, /Version 2 updated from VS Code/);

  assert.equal(stripConfigSecrets({ openai: { apiKey: 'x', apiKeyEncrypted: 'y', model: 'm' } }).openai.apiKey, undefined);
});
