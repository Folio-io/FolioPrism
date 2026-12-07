'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const http = require('node:http');
const {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  createDomHarness,
} = require('./helpers/render_harness');

const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0eQAAAAASUVORK5CYII=',
  'base64'
);
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x12, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
  Buffer.from([0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
]);

function httpReq(port, { method = 'GET', urlPath, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(buf.toString('utf8')); } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function withLiveServer(rootDir, fn) {
  const tmpApp = makeTempDir('fp-cn-srv-');
  const harnessPath = path.join(tmpApp, 'run_server.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});`,
      `server.start({ port: 0, root: ${JSON.stringify(rootDir)}, openBrowser: false }).then((p) => {`,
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
    env: Object.assign({}, process.env, { LOCALAPPDATA: tmpApp, XDG_DATA_HOME: tmpApp }),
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

    await fn(info);
  } finally {
    try { child.stdin.write('shutdown\n'); } catch (_) {}
    await new Promise((r) => {
      const t = setTimeout(() => { try { child.kill(); } catch (_) {} r(); }, 1500);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
    rmrf(tmpApp);
  }
}

async function waitFor(pred, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

/* ------------------------------------------------------------------ */
/* 1. 服务端路由边界、并发冲突、魔数校验与符号链接逃逸拦截                 */
/* ------------------------------------------------------------------ */

test('P0.2 server: /api/companion/note validates auth, mediaPath, atomic write, 2MB cap, and 409 conflict', async () => {
  const workDir = makeTempDir('fp-cn-work-');
  const videoPath = path.join(workDir, 'Lecture 01.mp4');
  const audioPath = path.join(workDir, 'podcast.mp3');
  const txtPath = path.join(workDir, 'notes.txt');
  const expectedMd = path.join(workDir, 'Lecture 01.md');
  fs.writeFileSync(videoPath, Buffer.from('fake-mp4-bytes'));
  fs.writeFileSync(audioPath, Buffer.from('fake-mp3-bytes'));
  fs.writeFileSync(txtPath, 'not a media file', 'utf8');

  try {
    await withLiveServer(workDir, async ({ port, token }) => {
      const authHdr = { 'x-reader-token': token };
      const postHdr = Object.assign({ 'Content-Type': 'application/json' }, authHdr);

      // 未鉴权拦截 401
      const rUnauth = await httpReq(port, {
        urlPath: '/api/companion/note?mediaPath=' + encodeURIComponent(videoPath),
      });
      assert.equal(rUnauth.status, 401);

      // 非音视频路径 403、不存在 404、空参数/NUL 400
      const rTxt = await httpReq(port, {
        urlPath: '/api/companion/note?mediaPath=' + encodeURIComponent(txtPath),
        headers: authHdr,
      });
      assert.equal(rTxt.status, 403);

      const rMissing = await httpReq(port, {
        urlPath: '/api/companion/note?mediaPath=' + encodeURIComponent(path.join(workDir, 'missing.mp4')),
        headers: authHdr,
      });
      assert.equal(rMissing.status, 404);

      const rBad = await httpReq(port, {
        urlPath: '/api/companion/note?mediaPath=' + encodeURIComponent('bad\0.mp4'),
        headers: authHdr,
      });
      assert.equal(rBad.status, 400);

      // 首次读取：尚不存在
      const rInit = await httpReq(port, {
        urlPath: '/api/companion/note?mediaPath=' + encodeURIComponent(videoPath),
        headers: authHdr,
      });
      assert.equal(rInit.status, 200);
      assert.equal(rInit.json.exists, false);
      // 与路由使用同一个异步 realpath：Windows CI 的 TEMP 含 8.3 短名（RUNNER~1），
      // fs.realpathSync 不一定展开，而 fs.promises.realpath 会返回长名规范路径。
      assert.equal(rInit.json.notePath, (await fs.promises.realpath(workDir)) + path.sep + 'Lecture 01.md');
      assert.equal(rInit.json.text, '');
      assert.equal(rInit.json.mtime, 0);

      // 首次保存：即使请求体混入非法 notePath/targetPath，服务端也只写派生路径
      const firstText = '# Lecture 01\n[00:12] 开场介绍\n';
      const rSave1 = await httpReq(port, {
        method: 'POST',
        urlPath: '/api/companion/note',
        headers: postHdr,
        body: JSON.stringify({
          mediaPath: videoPath,
          notePath: path.join(workDir, 'evil.txt'),
          text: firstText,
          expectedMtime: 0,
        }),
      });
      assert.equal(rSave1.status, 200);
      assert.equal(rSave1.json.ok, true);
      assert.ok(rSave1.json.mtime > 0);
      assert.equal(fs.existsSync(path.join(workDir, 'evil.txt')), false);
      assert.equal(fs.readFileSync(expectedMd, 'utf8'), firstText);

      // 外部修改文件，模拟 Obsidian 编辑并推进 mtime
      const externalText = firstText + '[01:30] 外部编辑器追加内容\n';
      fs.writeFileSync(expectedMd, externalText, 'utf8');
      const bumpedSec = Math.floor(Date.now() / 1000) + 10;
      fs.utimesSync(expectedMd, bumpedSec, bumpedSec);

      // 用旧 expectedMtime 保存触发 409 Conflict 且不覆盖外部内容
      const rConflict = await httpReq(port, {
        method: 'POST',
        urlPath: '/api/companion/note',
        headers: postHdr,
        body: JSON.stringify({
          mediaPath: videoPath,
          text: 'stale client overwrite attempt',
          expectedMtime: rSave1.json.mtime,
        }),
      });
      assert.equal(rConflict.status, 409);
      assert.equal(rConflict.json.code, 'conflict');
      assert.equal(rConflict.json.diskText, externalText);
      assert.ok(rConflict.json.diskMtime > rSave1.json.mtime);
      assert.equal(fs.readFileSync(expectedMd, 'utf8'), externalText);

      // 使用最新 diskMtime 覆盖保存成功
      const mergedText = externalText + '[02:00] 合并保存\n';
      const rOverwrite = await httpReq(port, {
        method: 'POST',
        urlPath: '/api/companion/note',
        headers: postHdr,
        body: JSON.stringify({
          mediaPath: videoPath,
          text: mergedText,
          expectedMtime: rConflict.json.diskMtime,
        }),
      });
      assert.equal(rOverwrite.status, 200);
      assert.equal(fs.readFileSync(expectedMd, 'utf8'), mergedText);

      // 超过 2 MB 拒绝 413
      const rTooBig = await httpReq(port, {
        method: 'POST',
        urlPath: '/api/companion/note',
        headers: postHdr,
        body: JSON.stringify({
          mediaPath: audioPath,
          text: 'a'.repeat(2 * 1024 * 1024 + 100),
          expectedMtime: 0,
        }),
      });
      assert.equal(rTooBig.status, 413);
    });
  } finally {
    rmrf(workDir);
  }
});

test('P0.2 server: /api/companion/frame validates video kind, image magic bytes, spaced stems, and blocks symlink escape', async () => {
  const workDir = makeTempDir('fp-cn-frame-');
  const outsideDir = makeTempDir('fp-cn-outside-');
  const videoPath = path.join(workDir, 'Course 01.mp4');
  const audioPath = path.join(workDir, 'voice.mp3');
  const escapeVideo = path.join(workDir, 'escape.mp4');
  fs.writeFileSync(videoPath, Buffer.from('mp4'));
  fs.writeFileSync(audioPath, Buffer.from('mp3'));
  fs.writeFileSync(escapeVideo, Buffer.from('mp4'));

  // 为 escape.assets 创建指向目录外的符号链接/联接点（Windows 目录 junction 无需管理员权限）
  const escapeAssets = path.join(workDir, 'escape.assets');
  let junctionCreated = false;
  try {
    fs.symlinkSync(outsideDir, escapeAssets, process.platform === 'win32' ? 'junction' : 'dir');
    junctionCreated = true;
  } catch (_) {
    junctionCreated = false;
  }

  try {
    await withLiveServer(workDir, async ({ port, token }) => {
      const authHdr = { 'x-reader-token': token };
      const postHdr = Object.assign({ 'Content-Type': 'application/json' }, authHdr);

      // 音频拒绝截帧 400
      const rAudio = await httpReq(port, {
        method: 'POST',
        urlPath: '/api/companion/frame',
        headers: postHdr,
        body: JSON.stringify({
          mediaPath: audioPath,
          timeSec: 5,
          dataBase64: 'data:image/jpeg;base64,' + JPEG_BYTES.toString('base64'),
        }),
      });
      assert.equal(rAudio.status, 400);

      // 伪造非图片魔数（如 SVG/脚本冒充 JPEG base64）拒绝 400
      const rSvg = await httpReq(port, {
        method: 'POST',
        urlPath: '/api/companion/frame',
        headers: postHdr,
        body: JSON.stringify({
          mediaPath: videoPath,
          timeSec: 10,
          dataBase64: 'data:image/jpeg;base64,' + Buffer.from('<svg onload=alert(1)>').toString('base64'),
        }),
      });
      assert.equal(rSvg.status, 400);
      assert.equal(rSvg.json.code, 'invalid-image');

      // 合法 JPEG / PNG / WebP 均成功落盘并可通过 /api/asset 读回
      const samples = [
        { buf: JPEG_BYTES, ext: 'jpg', timeSec: 65.25, expectName: 'frame-01m05s-250.jpg' },
        { buf: PNG_BYTES, ext: 'png', timeSec: 12.5, expectName: 'frame-00m12s-500.png' },
        { buf: WEBP_BYTES, ext: 'webp', timeSec: 0, expectName: 'frame-00m00s-000.webp' },
      ];
      for (const s of samples) {
        const rOk = await httpReq(port, {
          method: 'POST',
          urlPath: '/api/companion/frame',
          headers: postHdr,
          body: JSON.stringify({
            mediaPath: videoPath,
            timeSec: s.timeSec,
            dataBase64: s.buf.toString('base64'),
          }),
        });
        assert.equal(rOk.status, 200);
        assert.equal(rOk.json.fileName, s.expectName);
        assert.equal(rOk.json.relPath, './Course 01.assets/' + s.expectName);

        const rAsset = await httpReq(port, {
          urlPath:
            '/api/asset?file=' +
            encodeURIComponent(rOk.json.notePath) +
            '&ref=' +
            encodeURIComponent(rOk.json.relPath),
          headers: authHdr,
        });
        assert.equal(rAsset.status, 200);
        assert.deepStrictEqual(rAsset.body, s.buf);
      }

      // 目录联接点/符号链接逃逸必须被拦截 403 且不向外部目录写任何文件
      if (junctionCreated) {
        const rEsc = await httpReq(port, {
          method: 'POST',
          urlPath: '/api/companion/frame',
          headers: postHdr,
          body: JSON.stringify({
            mediaPath: escapeVideo,
            timeSec: 3,
            dataBase64: JPEG_BYTES.toString('base64'),
          }),
        });
        assert.equal(rEsc.status, 403);
        assert.equal(rEsc.json.code, 'symlink-escape');
        assert.deepStrictEqual(fs.readdirSync(outsideDir), []);
      }
    });
  } finally {
    rmrf(workDir);
    rmrf(outsideDir);
  }
});

/* ------------------------------------------------------------------ */
/* 2. 前端伴读笔记交互、快捷时间戳条、截帧、预览、冲突、音频续播与本地模式 */
/* ------------------------------------------------------------------ */

test('P0.2 frontend: video/audio companion UI, shortcuts, timestamp chips, preview linkify, frame capture, conflict, and AUDIO resume', async () => {
  const vendorMarked = path.join(ROOT_DIR, 'src', 'renderer', 'vendor', 'marked.min.js');
  const markedMod = require(vendorMarked);
  const markedObj = markedMod.marked || markedMod;

  const notePosts = [];
  const framePosts = [];
  let serverNoteText = '[00:15] 初始笔记\n';
  let serverMtime = 1000;
  let forceConflict = false;

  const h = createDomHarness({
    markedObj,
    trackBlobs: true,
    customFetch: async (u, init, jsonRes) => {
      if (u.pathname === '/api/companion/note' && (!init || init.method !== 'POST')) {
        return jsonRes(200, {
          exists: true,
          notePath: 'D:\\Videos\\Course 01.md',
          text: serverNoteText,
          mtime: serverMtime,
        });
      }
      if (u.pathname === '/api/companion/note' && init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        notePosts.push(body);
        if (forceConflict) {
          forceConflict = false;
          return jsonRes(409, {
            error: 'conflict',
            code: 'conflict',
            diskMtime: 2000,
            diskText: '[00:15] 外部版本\n',
          });
        }
        serverNoteText = body.text;
        serverMtime += 100;
        return jsonRes(200, { ok: true, notePath: 'D:\\Videos\\Course 01.md', mtime: serverMtime });
      }
      if (u.pathname === '/api/companion/frame' && init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        framePosts.push(body);
        return jsonRes(200, {
          ok: true,
          relPath: './Course 01.assets/frame-01m05s-000.jpg',
          fileName: 'frame-01m05s-000.jpg',
          notePath: 'D:\\Videos\\Course 01.md',
        });
      }
      return undefined;
    },
  });

  // 为 Mock canvas 提供绘制与导出
  const origCreateEl = h.sandbox.document.createElement;
  const canvasDims = [];
  h.sandbox.document.createElement = (tag) => {
    const el = origCreateEl(tag);
    if (String(tag).toLowerCase() === 'canvas') {
      el.getContext = () => ({
        drawImage(_v, _x, _y, w, ht) { canvasDims.push({ w, h: ht }); },
      });
      el.toDataURL = () => 'data:image/jpeg;base64,' + JPEG_BYTES.toString('base64');
    }
    return el;
  };

  await waitFor(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  // 1) 打开本地视频
  await h.sandbox.__reader.openFile('D:\\Videos\\Course 01.mp4');
  await waitFor(() => {
    const ta = h.sandbox.document.getElementById('cn-textarea');
    return ta && ta.value === '[00:15] 初始笔记\n';
  });

  const videoEl = h.content.querySelector('video');
  assert.ok(videoEl, 'video element should be rendered');
  videoEl.currentTime = 65;
  videoEl.duration = 600;
  videoEl.paused = false;
  let playCount = 0;
  let pauseCount = 0;
  videoEl.play = () => { videoEl.paused = false; playCount++; return Promise.resolve(); };
  videoEl.pause = () => { videoEl.paused = true; pauseCount++; };

  // 点击顶部伴读笔记按钮展开右侧面板，检查快捷时间戳条已有 [00:15]
  const toggleBtn = h.content.querySelector('#media-note-toggle');
  assert.ok(toggleBtn);
  toggleBtn.click();
  assert.equal(h.rightPanel.hidden, false);
  const chipsEl = h.sandbox.document.getElementById('cn-ts-chips');
  assert.equal(chipsEl.hidden, false);
  assert.equal(chipsEl.querySelectorAll('.cn-ts-chip').length, 1);

  // 勾选「打点暂停」并触发 Alt+T
  const autoPause = h.sandbox.document.getElementById('cn-auto-pause');
  autoPause.checked = true;
  const ta = h.sandbox.document.getElementById('cn-textarea');
  ta.selectionStart = ta.selectionEnd = ta.value.length;
  h.dispatchDocEvent('keydown', { altKey: true, key: 't' });
  assert.ok(ta.value.includes('[01:05] '), 'Alt+T should insert formatted timestamp');
  assert.equal(pauseCount, 1, 'auto-pause should pause video');
  assert.equal(chipsEl.querySelectorAll('.cn-ts-chip').length, 2, 'timestamp chips should update immediately');

  // 点击快捷时间戳芯片直接跳转播放
  const firstChip = chipsEl.querySelector('.cn-ts-chip');
  chipsEl.dispatchEvent({ type: 'click', target: firstChip });
  assert.equal(videoEl.currentTime, 15);
  assert.equal(videoEl.dataset.userSeeked, '1');
  assert.ok(playCount >= 1);

  // 触发 Ctrl+Enter 立即保存并续播
  const postsBefore = notePosts.length;
  h.dispatchDocEvent('keydown', { ctrlKey: true, key: 'Enter' });
  await waitFor(() => notePosts.length > postsBefore);
  assert.ok(notePosts[notePosts.length - 1].text.includes('[01:05]'));

  // 2) 视频未就绪时 Alt+S 警告且不发请求；4K 就绪时等比限幅至 1920px 并插入 Markdown 图片语法
  videoEl.readyState = 1;
  videoEl.videoWidth = 0;
  videoEl.videoHeight = 0;
  h.dispatchDocEvent('keydown', { altKey: true, key: 's' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(framePosts.length, 0);

  videoEl.readyState = 4;
  videoEl.videoWidth = 3840;
  videoEl.videoHeight = 2160;
  videoEl.currentTime = 65;
  h.dispatchDocEvent('keydown', { altKey: true, key: 's' });
  await waitFor(() => framePosts.length === 1 && ta.value.includes('![frame-01m05s]'));
  assert.deepStrictEqual(canvasDims[0], { w: 1920, h: 1080 });
  assert.ok(ta.value.includes('![frame-01m05s](<./Course 01.assets/frame-01m05s-000.jpg>)'));

  // 3) 切换预览态：验证含空格截帧图通过 assetUrl 重写，且时间戳转为可点击按钮，代码块内时间戳不转
  ta.value = '[01:02:03] 章节跳转\n\n`[00:59]` 代码内不转换\n\n![frame-01m05s](<./Course 01.assets/frame-01m05s-000.jpg>)\n';
  h.sandbox.document.getElementById('cn-tab-preview').click();
  const preview = h.sandbox.document.getElementById('cn-preview');
  assert.equal(preview.hidden, false);
  const tsBtns = preview.querySelectorAll('.cn-ts-link');
  assert.equal(tsBtns.length, 1);
  assert.equal(tsBtns[0].getAttribute('data-sec'), '3723');
  const prevImg = preview.querySelector('img');
  assert.ok(prevImg, 'preview should render captured frame image');
  const parsedImgUrl = new URL(prevImg.src, 'http://127.0.0.1:7788');
  assert.equal(parsedImgUrl.pathname, '/api/asset');
  assert.equal(parsedImgUrl.searchParams.get('ref'), './Course 01.assets/frame-01m05s-000.jpg');
  assert.equal(h.sandbox.__reader.state.lightboxItems.length, 1);

  // 点击预览态时间戳跳转
  preview.dispatchEvent({ type: 'click', target: tsBtns[0] });
  assert.equal(videoEl.currentTime, 3723);

  // 4) 触发 409 冲突并验证「覆盖保存」恢复
  h.sandbox.document.getElementById('cn-tab-edit').click();
  forceConflict = true;
  ta.value += '新增一行\n';
  ta.dispatchEvent({ type: 'input' });
  h.dispatchDocEvent('keydown', { ctrlKey: true, key: 's' });
  const conflictBar = h.sandbox.document.getElementById('cn-conflict-bar');
  await waitFor(() => conflictBar.hidden === false);
  h.sandbox.document.getElementById('cn-conflict-overwrite').click();
  await waitFor(() => conflictBar.hidden === true);
  assert.equal(notePosts[notePosts.length - 1].expectedMtime, 2000);

  // 5) 打开音频文件：隐藏截帧按钮并验证 AUDIO 断点续播
  await h.sandbox.__reader.openFile('D:\\Videos\\podcast.mp3');
  await waitFor(() => h.sandbox.document.getElementById('cn-btn-frame').hidden === true);
  const audioEl = h.content.querySelector('audio');
  assert.ok(audioEl, 'audio element should be rendered');
  audioEl.currentTime = 42;
  audioEl.duration = 300;
  h.dispatchDocEvent('pause', { target: audioEl });

  const audio2 = h.sandbox.document.createElement('audio');
  audio2.src = audioEl.src;
  audio2.duration = 300;
  audio2.currentTime = 0;
  h.dispatchDocEvent('loadedmetadata', { target: audio2 });
  assert.equal(audio2.currentTime, 42, 'AUDIO element must restore saved progress on loadedmetadata');

  // 6) Web 本地预览模式降级到 localStorage + 导出 .md
  await h.sandbox.__reader.openLocalFile({ name: 'local-clip.mp4', size: 100 });
  const localTa = h.sandbox.document.getElementById('cn-textarea');
  localTa.value = '[00:08] 本地预览笔记';
  localTa.dispatchEvent({ type: 'input' });
  h.dispatchDocEvent('keydown', { ctrlKey: true, key: 's' });
  assert.equal(h.sandbox.localStorage.getItem('media-reader/companionNote:local-clip.mp4'), '[00:08] 本地预览笔记');

  // Web 本地模式截帧：会话内可预览，导出 .md 时内联为 data URL（不引用不存在的 assets 文件）
  const localVideo = h.content.querySelector('video');
  assert.ok(localVideo, 'web-local video element should render');
  localVideo.readyState = 4;
  localVideo.videoWidth = 1280;
  localVideo.videoHeight = 720;
  localVideo.currentTime = 8;
  h.dispatchDocEvent('keydown', { altKey: true, key: 's' });
  await waitFor(() => localTa.value.includes('![frame-00m08s](<./local-clip.assets/'));
  h.dispatchDocEvent('keydown', { ctrlKey: true, key: 's' });

  const blobsBefore = h.blobTracker.created.length;
  h.sandbox.document.getElementById('cn-btn-export').click();
  assert.equal(h.blobTracker.created.length, blobsBefore + 1);
  const exportBlob = h.blobTracker.created[h.blobTracker.created.length - 1].blob;
  const exported = exportBlob.parts.join('');
  assert.ok(exported.includes('data:image/jpeg;base64,'), 'exported markdown must inline web-local frames');
  assert.ok(!exported.includes('./local-clip.assets/'), 'exported markdown must not reference nonexistent web-local assets');

  // 重开同一本地视频后帧数据已不在内存，预览用占位文案替代破图
  await h.sandbox.__reader.openLocalFile({ name: 'local-clip.mp4', size: 100 });
  await new Promise((r) => setTimeout(r, 20));
  h.sandbox.document.getElementById('cn-tab-preview').click();
  const localPreview = h.sandbox.document.getElementById('cn-preview');
  assert.equal(localPreview.querySelectorAll('.cn-frame-missing').length, 1);
});
