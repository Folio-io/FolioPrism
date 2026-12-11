'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { makeTempDir, rmrf, createDomHarness } = require('./helpers/render_harness');

const { createAuth } = require('../src/server/auth');
const { createAnnotationRoutes } = require('../src/server/routes/annotations');
const fingerprint = require('../src/server/fingerprint');

function createFakeClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const tasks = new Map();
  const scheduled = [];

  async function flushMicrotasks(rounds = 3) {
    for (let i = 0; i < rounds; i++) {
      await new Promise((r) => setImmediate(r));
    }
  }

  return {
    timers: {
      now: () => nowMs,
      setTimeout: (fn, ms, ...args) => {
        const delay = Math.max(0, Number(ms) || 0);
        const id = nextId++;
        tasks.set(id, { id, fn, args, delay, runAt: nowMs + delay });
        scheduled.push({ id, delay, at: nowMs });
        return id;
      },
      clearTimeout: (id) => {
        tasks.delete(id);
      },
      requestAnimationFrame: (fn) => {
        const id = nextId++;
        tasks.set(id, { id, fn, args: [], delay: 0, runAt: nowMs });
        return id;
      },
    },
    scheduled,
    now: () => nowMs,
    pendingCount: () => tasks.size,
    flushMicrotasks,
    async advance(ms) {
      const target = nowMs + ms;
      await flushMicrotasks();
      while (true) {
        let next = null;
        for (const t of tasks.values()) {
          if (t.runAt <= target && (!next || t.runAt < next.runAt || (t.runAt === next.runAt && t.id < next.id))) {
            next = t;
          }
        }
        if (!next) break;
        tasks.delete(next.id);
        nowMs = next.runAt;
        next.fn(...next.args);
        await flushMicrotasks();
      }
      nowMs = target;
      await flushMicrotasks();
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

async function waitBootReady(h, clock) {
  for (let i = 0; i < 40; i++) {
    if (h.sandbox.__reader && h.sandbox.__reader.ready) return;
    if (clock) await clock.flushMicrotasks();
    else await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(h.sandbox.__reader.ready, true, 'reader should finish boot');
}

/* ========================================================================== */
/* 任务 1：P0-1 状态同步失败自动重试 + P0-2 启动水合失败恢复                     */
/* ========================================================================== */

test('P0-1: POST /api/state failure retries with capped exponential backoff, recovers without new write, and stops on 400/413', async () => {
  const clock = createFakeClock();
  const remoteState = {};
  let postMode = 'fail-503';
  let postCount = 0;
  const postTimes = [];

  const h = createDomHarness({
    timers: clock.timers,
    customFetch(u, init, jsonRes) {
      if (u.pathname === '/api/state' && (!init || !init.method || init.method === 'GET')) {
        return jsonRes(200, { version: 1, revision: 0, values: Object.assign({}, remoteState) });
      }
      if (u.pathname === '/api/state' && init && init.method === 'POST') {
        postCount += 1;
        postTimes.push(clock.now());
        if (postMode === 'fail-503') {
          return jsonRes(503, { error: 'service temporarily unavailable' });
        }
        if (postMode === 'fail-400') {
          return jsonRes(400, { error: 'invalid state payload' });
        }
        if (postMode === 'fail-401') {
          return jsonRes(401, { error: 'unauthorized token=secret123' });
        }
        if (postMode === 'fail-403') {
          return jsonRes(403, { error: 'forbidden origin' });
        }
        if (postMode === 'fail-413') {
          return jsonRes(413, { error: 'state payload too large' });
        }
        const body = JSON.parse(init.body);
        Object.assign(remoteState, body.values || {});
        return jsonRes(200, { ok: true, revision: postCount });
      }
      return undefined;
    },
  });

  await waitBootReady(h, clock);
  assert.equal(h.sandbox.__reader.stateSync.stats().available, true);

  // 1) 写入一次，后续不再写入；连续失败 7 次验证指数退避（500 -> 1000 -> 2000 -> 4000 -> 8000 -> 16000 -> 16000）
  h.sandbox.localStorage.setItem('media-reader/wide', '1');
  await clock.advance(400); // debounce 触发第 1 次 POST（失败）
  assert.equal(postCount, 1);
  assert.equal(h.sandbox.__reader.stateSync.stats().nextRetryDelayMs, 500);

  const expectedDelays = [500, 1000, 2000, 4000, 8000, 16000, 16000];
  for (let i = 0; i < expectedDelays.length; i++) {
    const prevCount = postCount;
    const waitMs = expectedDelays[i];
    // 提前 1ms 不应提前触发
    await clock.advance(waitMs - 1);
    assert.equal(postCount, prevCount, `retry #${i + 1} should not fire before ${waitMs}ms`);
    await clock.advance(1);
    assert.equal(postCount, prevCount + 1, `retry #${i + 1} should fire at ${waitMs}ms`);
  }

  // 验证相邻失败间隔递增且不超过 16000ms 上限
  const gaps = [];
  for (let i = 1; i < postTimes.length; i++) gaps.push(postTimes[i] - postTimes[i - 1]);
  assert.deepStrictEqual(gaps, [500, 1000, 2000, 4000, 8000, 16000, 16000]);

  // 2) 服务端恢复后，无需再次写入即可由自动退避重试提交成功，并归零重试计数
  postMode = 'ok';
  await clock.advance(16000);
  assert.equal(remoteState['media-reader/wide'], '1');
  assert.equal(h.sandbox.__reader.stateSync.stats().retryCount, 0);
  assert.equal(h.sandbox.__reader.stateSync.stats().nextRetryDelayMs, 0);
  assert.equal(h.sandbox.__reader.stateSync.stats().pendingSetCount, 0);

  // 3) 遇到永久性错误 400：停止自动重试并记录脱敏诊断状态
  postMode = 'fail-400';
  const before400 = postCount;
  h.sandbox.localStorage.setItem('media-reader/theme', 'dark');
  await clock.advance(400);
  assert.equal(postCount, before400 + 1);
  const stats400 = h.sandbox.__reader.stateSync.stats();
  assert.equal(stats400.permanentError.status, 400);
  assert.equal(stats400.permanentError.permanent, true);
  assert.deepStrictEqual(Object.keys(stats400.permanentError).sort(), ['at', 'permanent', 'status']);
  await clock.advance(120000);
  assert.equal(postCount, before400 + 1, '400 permanent error must stop automatic retries');

  // 4) 遇到永久性错误 413 / 401 / 403：同样停止无限重试并记录脱敏诊断状态（不泄漏错误文本或 token）
  postMode = 'fail-413';
  const before413 = postCount;
  h.sandbox.localStorage.setItem('media-reader/font', '20');
  await clock.advance(400);
  assert.equal(postCount, before413 + 1);
  const stats413 = h.sandbox.__reader.stateSync.stats();
  assert.equal(stats413.permanentError.status, 413);
  assert.equal(stats413.permanentError.permanent, true);
  await clock.advance(120000);
  assert.equal(postCount, before413 + 1, '413 permanent error must stop automatic retries');

  postMode = 'fail-401';
  const before401 = postCount;
  await h.sandbox.__reader.stateSync.flush();
  assert.equal(postCount, before401 + 1);
  const stats401 = h.sandbox.__reader.stateSync.stats();
  assert.equal(stats401.permanentError.status, 401);
  assert.equal(JSON.stringify(stats401).includes('secret123'), false, 'diagnostic state must be sanitized');
  await clock.advance(120000);
  assert.equal(postCount, before401 + 1, '401 permanent error must stop automatic retries');

  postMode = 'fail-403';
  const before403 = postCount;
  await h.sandbox.__reader.stateSync.flush();
  assert.equal(postCount, before403 + 1);
  assert.equal(h.sandbox.__reader.stateSync.stats().permanentError.status, 403);
  await clock.advance(120000);
  assert.equal(postCount, before403 + 1, '403 permanent error must stop automatic retries');

  h.sandbox.__reader.stateSync.destroy();
});

test('P0-1: in-flight lock and backoff-window writes commit latest value without overlap, and destroy stops all requests', async () => {
  const clock = createFakeClock();
  const remoteState = {};
  const sentPayloads = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let heldPost = null;
  let failNextPost = false;

  const h = createDomHarness({
    timers: clock.timers,
    customFetch(u, init, jsonRes) {
      if (u.pathname === '/api/state' && (!init || !init.method || init.method === 'GET')) {
        return jsonRes(200, { version: 1, revision: 0, values: Object.assign({}, remoteState) });
      }
      if (u.pathname === '/api/state' && init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        sentPayloads.push(body);
        if (failNextPost) {
          failNextPost = false;
          return jsonRes(503, { error: 'busy' });
        }
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        if (heldPost) {
          const gate = heldPost;
          heldPost = null;
          return gate.promise.then(() => {
            inFlight -= 1;
            Object.assign(remoteState, body.values || {});
            return jsonRes(200, { ok: true, revision: sentPayloads.length });
          });
        }
        inFlight -= 1;
        Object.assign(remoteState, body.values || {});
        return jsonRes(200, { ok: true, revision: sentPayloads.length });
      }
      return undefined;
    },
  });

  await waitBootReady(h, clock);

  // 1) 请求在途时连续写入新值：不得并发发出第二个请求，结束后自动提交最新值
  const firstGate = deferred();
  heldPost = firstGate;
  h.sandbox.localStorage.setItem('media-reader/font', '18');
  const firstFlush = h.sandbox.__reader.stateSync.flush();
  await clock.flushMicrotasks();
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].values['media-reader/font'], '18');
  assert.equal(h.sandbox.__reader.stateSync.stats().flushing, true);

  // 在途期间写入新值并重入调用 flush()
  h.sandbox.localStorage.setItem('media-reader/font', '20');
  h.sandbox.localStorage.setItem('media-reader/font', '22');
  const reentrantFlush = h.sandbox.__reader.stateSync.flush();
  await clock.flushMicrotasks();
  assert.equal(sentPayloads.length, 1, 'must not overlap POST while request is in-flight');
  assert.equal(maxConcurrent, 1);

  firstGate.resolve();
  await Promise.all([firstFlush, reentrantFlush]);
  assert.equal(maxConcurrent, 1);
  assert.equal(sentPayloads.length, 2, 'queued writes during in-flight must trigger follow-up flush');
  assert.equal(sentPayloads[1].values['media-reader/font'], '22');
  assert.equal(remoteState['media-reader/font'], '22');

  // 2) 退避等待期间产生新写入：合并最新值且不启动并行重试循环
  failNextPost = true;
  h.sandbox.localStorage.setItem('media-reader/theme', 'dark');
  await clock.advance(400);
  const afterFailCount = sentPayloads.length;
  assert.equal(h.sandbox.__reader.stateSync.stats().nextRetryDelayMs, 500);

  await clock.advance(100);
  h.sandbox.localStorage.setItem('media-reader/theme', 'sepia');
  // 退避倒计时剩余 400ms，期间不应额外触发第二套防抖请求
  await clock.advance(399);
  assert.equal(sentPayloads.length, afterFailCount);
  await clock.advance(1);
  assert.equal(sentPayloads.length, afterFailCount + 1);
  assert.equal(remoteState['media-reader/theme'], 'sepia');

  // 3) beforeunload 触发清理：释放重试定时器，销毁后不再发任何请求
  failNextPost = true;
  h.sandbox.localStorage.setItem('media-reader/wide', '1');
  await clock.advance(400);
  assert.equal(h.sandbox.__reader.stateSync.stats().nextRetryDelayMs, 500);

  // 触发 beforeunload（执行 keepalive flush + destroyStateSync）
  failNextPost = true;
  h.dispatchWinEvent('beforeunload', {});
  await clock.flushMicrotasks();
  const countAfterUnload = sentPayloads.length;
  assert.equal(h.sandbox.__reader.stateSync.stats().destroyed, true);
  assert.equal(h.sandbox.__reader.stateSync.stats().nextRetryDelayMs, 0);

  h.sandbox.localStorage.setItem('media-reader/wide', '0');
  const flushAfterDestroy = await h.sandbox.__reader.stateSync.flush();
  assert.equal(flushAfterDestroy, false);
  await clock.advance(60000);
  assert.equal(sentPayloads.length, countAfterUnload, 'beforeunload destroy must cancel timers and prevent further requests');
});

test('P0-2: distinguishes empty remote state from outage, recovers after startup failure, and protects dirty local keys', async () => {
  // 1) 区分合法空 { values: {} } 与服务端不可用
  {
    const clock = createFakeClock();
    const hEmpty = createDomHarness({
      timers: clock.timers,
      customFetch(u, init, jsonRes) {
        if (u.pathname === '/api/state' && (!init || !init.method || init.method === 'GET')) {
          return jsonRes(200, { version: 1, revision: 0, values: {} });
        }
        if (u.pathname === '/api/state' && init && init.method === 'POST') {
          return jsonRes(200, { ok: true, revision: 1 });
        }
        return undefined;
      },
    });
    await waitBootReady(hEmpty, clock);
    assert.equal(hEmpty.sandbox.__reader.stateSync.stats().available, true);
    assert.equal(hEmpty.sandbox.__reader.stateSync.stats().hydrated, true);
    hEmpty.sandbox.__reader.stateSync.destroy();
  }

  // 2) 启动时 /api/state 前两次失败（首次 boot + /api/config 后补水合），随后进入退避并在第 3 次恢复；
  //    水合成功前用户的本地写入与删除不被迟到的服务端响应覆盖，且未脏键正常回填。
  const clock = createFakeClock();
  const remoteState = {
    'media-reader/theme': 'dark',
    'media-reader/font': '22',
    'media-reader/wide': '1',
  };
  let getStateCalls = 0;
  let configCalls = 0;
  const postedBatches = [];

  const h = createDomHarness({
    timers: clock.timers,
    customFetch(u, init, jsonRes) {
      if (u.pathname === '/api/config') {
        configCalls += 1;
        if (configCalls === 1) return jsonRes(503, { error: 'booting' });
        return jsonRes(200, { defaultRoot: 'D:/Notes', defaultFile: '' });
      }
      if (u.pathname === '/api/state' && (!init || !init.method || init.method === 'GET')) {
        getStateCalls += 1;
        if (getStateCalls <= 3) {
          return jsonRes(503, { error: 'state service booting' });
        }
        return jsonRes(200, { version: 1, revision: 5, values: Object.assign({}, remoteState) });
      }
      if (u.pathname === '/api/state' && init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        postedBatches.push(body);
        Object.assign(remoteState, body.values || {});
        for (const k of body.remove || []) delete remoteState[k];
        return jsonRes(200, { ok: true, revision: 6 });
      }
      return undefined;
    },
  });

  // 推进虚拟时钟让 /api/config 重试一次（600ms）后成功并触发补水合（第 2 次仍 503，进入 500ms 退避）
  await clock.advance(600);
  await waitBootReady(h, clock);
  assert.equal(getStateCalls, 2);
  assert.equal(h.sandbox.__reader.stateSync.stats().available, false);
  assert.equal(h.sandbox.__reader.stateSync.stats().nextHydrateDelayMs, 500);

  // 在首次水合成功前，用户修改 theme 并删除 wide，并验证 !serverAvailable 时 flush 不会粗暴清空队列
  h.sandbox.localStorage.setItem('media-reader/theme', 'sepia');
  h.sandbox.localStorage.removeItem('media-reader/wide');
  const offlineFlush = await h.sandbox.__reader.stateSync.flush();
  assert.equal(offlineFlush, false);
  assert.ok(h.sandbox.__reader.stateSync.stats().pendingSetCount >= 1, 'offline flush must not clear pendingSet');
  assert.ok(h.sandbox.__reader.stateSync.stats().pendingRemoveCount >= 1, 'offline flush must not clear pendingRemove');
  assert.ok(h.sandbox.__reader.stateSync.stats().dirtyKeyCount >= 2);

  // 推进 500ms 触发第 3 次（仍 503，退避翻倍至 1000ms），再推进 1000ms 触发第 4 次恢复成功
  await clock.advance(500);
  assert.equal(getStateCalls, 3);
  assert.equal(h.sandbox.__reader.stateSync.stats().available, false);
  assert.equal(h.sandbox.__reader.stateSync.stats().nextHydrateDelayMs, 1000);

  await clock.advance(1000);
  assert.equal(getStateCalls, 4);
  assert.equal(h.sandbox.__reader.stateSync.stats().available, true);
  assert.equal(h.sandbox.__reader.stateSync.stats().hydrated, true);
  assert.equal(h.sandbox.__reader.stateSync.stats().hydrateRetryCount, 0);

  // 已脏键以本地新值为准且已上传服务端，绝不被远端 dark / '1' 覆盖；未脏键 font 回填为远端 '22'
  assert.equal(h.sandbox.localStorage.getItem('media-reader/theme'), 'sepia');
  assert.equal(h.sandbox.localStorage.getItem('media-reader/wide'), null);
  assert.equal(h.sandbox.localStorage.getItem('media-reader/font'), '22');
  assert.equal(remoteState['media-reader/theme'], 'sepia');
  assert.equal(remoteState['media-reader/wide'], undefined);
  assert.ok(postedBatches.length >= 1);

  // 恢复后继续写入可正常同步
  h.sandbox.localStorage.setItem('media-reader/tocOff', '1');
  await clock.advance(400);
  assert.equal(remoteState['media-reader/tocOff'], '1');

  h.sandbox.__reader.stateSync.destroy();
});

test('P0-2: slow initial hydration never overwrites keys modified before response, and repeated recover() stays idempotent', async () => {
  const clock = createFakeClock();
  const remoteState = {
    'media-reader/theme': 'dark',
    'media-reader/font': '20',
  };
  const firstGetGate = deferred();
  let getCalls = 0;

  const h = createDomHarness({
    timers: clock.timers,
    customFetch(u, init, jsonRes) {
      if (u.pathname === '/api/state' && (!init || !init.method || init.method === 'GET')) {
        getCalls += 1;
        if (getCalls === 1) {
          return firstGetGate.promise.then(() =>
            jsonRes(200, { version: 1, revision: 1, values: Object.assign({}, remoteState) })
          );
        }
        return jsonRes(200, { version: 1, revision: 1, values: Object.assign({}, remoteState) });
      }
      if (u.pathname === '/api/state' && init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        Object.assign(remoteState, body.values || {});
        return jsonRes(200, { ok: true, revision: 2 });
      }
      return undefined;
    },
  });

  await clock.flushMicrotasks();
  assert.equal(getCalls, 1);

  // 记录已安装的 localStorage 包装引用，用于断言不会重复包装
  const wrappedSetItem = h.sandbox.localStorage.setItem;
  const wrappedRemoveItem = h.sandbox.localStorage.removeItem;

  // 水合仍在途时：用户抢先修改 theme，同时多次并发调用 recover()
  h.sandbox.localStorage.setItem('media-reader/theme', 'light');
  const r1 = h.sandbox.__reader.stateSync.recover();
  const r2 = h.sandbox.__reader.stateSync.recover();
  const r3 = h.sandbox.__reader.stateSync.recover();
  await clock.flushMicrotasks();
  assert.equal(getCalls, 1, 'concurrent recover() calls must deduplicate into single GET /api/state');
  assert.equal(h.sandbox.localStorage.setItem, wrappedSetItem, 'must not double-wrap localStorage.setItem');
  assert.equal(h.sandbox.localStorage.removeItem, wrappedRemoveItem, 'must not double-wrap localStorage.removeItem');

  // 迟到的服务端水合响应返回
  firstGetGate.resolve();
  await Promise.all([r1, r2, r3]);
  await waitBootReady(h, clock);

  assert.equal(h.sandbox.localStorage.getItem('media-reader/theme'), 'light', 'dirty key must not be overwritten by late response');
  assert.equal(h.sandbox.localStorage.getItem('media-reader/font'), '20', 'non-dirty key must be hydrated from server');
  assert.equal(remoteState['media-reader/theme'], 'light', 'dirty key must be uploaded after hydration');

  // 已水合完成后多次调用 recover() 保持幂等，不发多余请求也不重复包装
  const after1 = await h.sandbox.__reader.stateSync.recover();
  const after2 = await h.sandbox.__reader.stateSync.recover();
  assert.equal(after1.alreadyHydrated, true);
  assert.equal(after2.alreadyHydrated, true);
  assert.equal(getCalls, 1, 'recover() after hydration must not issue redundant GET /api/state');
  assert.equal(h.sandbox.localStorage.setItem, wrappedSetItem);

  h.sandbox.__reader.stateSync.destroy();
});

/* ========================================================================== */
/* 任务 2：P1-1 文件变化检测增强 + P1-2 文件生命周期与批注自愈守卫               */
/* ========================================================================== */

test('P1-1: reloads on mtime/size change and supports forceReload bypassing identical metadata fingerprint', async () => {
  const docPath = 'D:/Research/p1-reload.md';
  let fileBody = '# Title\n\nInitial version.';
  let currentStat = { exists: true, isFile: true, mtimeMs: 1000, size: 100, fingerprint: '1000:100' };
  let readCalls = 0;

  const h = createDomHarness({
    files: { [docPath]: { text: fileBody } },
    customFetch(u, init, jsonRes) {
      if (u.pathname === '/api/file/stat') return jsonRes(200, Object.assign({ path: docPath }, currentStat));
      if (u.pathname === '/api/read') {
        readCalls += 1;
        return jsonRes(200, { path: docPath, text: fileBody, size: fileBody.length, encoding: 'utf-8' });
      }
      if (u.pathname === '/api/vocab/relocate') return jsonRes(200, { ok: true, updated: 0 });
      return undefined;
    },
  });

  await waitBootReady(h);
  await h.sandbox.__reader.openFile(docPath);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(readCalls, 1);
  assert.match(h.content.textContent, /Initial version/);

  // 1) 内容变化但 mtimeMs:size 元数据保持不变：普通 force: true（仅跳节流）仍返回 unchanged
  fileBody = '# Title\n\nSame metadata new body.';
  const skipped = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(skipped.reloaded, false);
  assert.equal(skipped.reason, 'unchanged');
  assert.equal(readCalls, 1);

  // 2) 绕过指纹的强制重载（forceReload: true 与 forceReloadCurrentFile）都能拉取最新内容
  const forced1 = await h.sandbox.__reader.autoReload.check({ forceReload: true });
  assert.equal(forced1.reloaded, true);
  assert.equal(forced1.forced, true);
  assert.equal(readCalls, 2);
  assert.match(h.content.textContent, /Same metadata new body/);

  fileBody = '# Title\n\nForced via helper method.';
  const forced2 = await h.sandbox.__reader.autoReload.forceReload();
  assert.equal(forced2.reloaded, true);
  assert.equal(forced2.forced, true);
  assert.equal(readCalls, 3);
  assert.match(h.content.textContent, /Forced via helper method/);

  // 3) mtimeMs/size 变化时普通探测触发热重载（且仅请求一次 /api/read）
  fileBody = '# Title\n\nUpdated with new mtime and size.';
  currentStat = { exists: true, isFile: true, mtimeMs: 2500, size: 160, fingerprint: '2500:160' };
  const autoRes = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(autoRes.reloaded, true);
  assert.equal(autoRes.forced, false);
  assert.equal(readCalls, 4);
  assert.match(h.content.textContent, /Updated with new mtime and size/);

  // 4) 校验真实磁盘上的 computeFileStatFingerprint 返回轻量 mtimeMs:size 指纹
  const tmpDir = makeTempDir('fp-stat-fp-');
  try {
    const f = path.join(tmpDir, 'sample.md');
    fs.writeFileSync(f, 'hello', 'utf8');
    const st1 = await fingerprint.computeFileStatFingerprint(f);
    assert.equal(st1.exists, true);
    assert.equal(st1.fingerprint, st1.mtimeMs + ':' + st1.size);
    fs.writeFileSync(f, 'hello world updated', 'utf8');
    const st2 = await fingerprint.computeFileStatFingerprint(f);
    assert.notEqual(st2.fingerprint, st1.fingerprint);
  } finally {
    rmrf(tmpDir);
  }
});

test('P1-2: preserves tab/scene/annotations on delete & reload failure, recovers on recreate, defers on unsaved edit, and dedups focus/visibility bursts', async () => {
  const clock = createFakeClock();
  const docPath = 'D:/Research/lifecycle.md';
  let fileBody = '# Lifecycle\n\nOriginal reading scene paragraph.';
  let currentStat = { exists: true, isFile: true, mtimeMs: 1000, size: 100, fingerprint: '1000:100' };
  let failRead = false;
  let readCalls = 0;

  const savedAnnotations = [
    {
      id: 'anno-keep-1',
      color: 'anno-yellow',
      quote: 'Original reading scene',
      note: '关键批注不可丢失',
      docKind: 'markdown',
      anchor: { mode: 'prose', blockIndex: 1, startOffset: 0, endOffset: 22, prefix: '', suffix: '' },
      createdAt: 1700000000000,
    },
  ];

  const h = createDomHarness({
    timers: clock.timers,
    files: { [docPath]: { text: fileBody } },
    customFetch(u, init, jsonRes) {
      if (u.pathname === '/api/file/stat') return jsonRes(200, Object.assign({ path: docPath }, currentStat));
      if (u.pathname === '/api/read') {
        readCalls += 1;
        if (failRead) return jsonRes(500, { error: 'EBUSY locked by external editor' });
        return jsonRes(200, { path: docPath, text: fileBody, size: fileBody.length, encoding: 'utf-8' });
      }
      if (u.pathname === '/api/annotations' && (!init || init.method !== 'POST')) {
        return jsonRes(200, { filePath: docPath, items: savedAnnotations });
      }
      if (u.pathname === '/api/vocab/relocate') return jsonRes(200, { ok: true, updated: 0 });
      return undefined;
    },
  });

  await waitBootReady(h, clock);
  await h.sandbox.__reader.openFile(docPath);
  await clock.flushMicrotasks();
  assert.match(h.content.textContent, /Original reading scene paragraph/);
  assert.equal(h.sandbox.__reader.tabs.state().tabs.length, 1);
  assert.equal(h.btnRightPanel.hidden, false, 'annotations view should be active');

  // 1) 文件被删除：保留标签、阅读现场与批注视图，并弹出非破坏性 warn toast
  currentStat = { exists: false, isFile: false, mtimeMs: 0, size: 0, fingerprint: '' };
  h.toastBox.innerHTML = '';
  const missingRes = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(missingRes.reloaded, false);
  assert.equal(missingRes.reason, 'missing');
  assert.equal(missingRes.preserved, true);
  assert.equal(h.sandbox.__reader.tabs.state().tabs.length, 1, 'tab must be preserved when file is deleted');
  assert.match(h.content.textContent, /Original reading scene paragraph/, 'reading content must be preserved');
  assert.equal(h.btnRightPanel.hidden, false, 'annotations button/view must not be cleared');
  assert.match(h.toastBox.textContent, /不存在|已被删除/, 'must display non-destructive missing-file toast');

  // 2) 文件在原路径重建：检测到新指纹后恢复重载
  fileBody = '# Lifecycle\n\nRecreated content at original path.';
  currentStat = { exists: true, isFile: true, mtimeMs: 2000, size: 140, fingerprint: '2000:140' };
  const readsBeforeRecreate = readCalls;
  const recoveredRes = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(recoveredRes.reloaded, true);
  assert.equal(recoveredRes.recovered, true);
  assert.equal(readCalls, readsBeforeRecreate + 1);
  assert.match(h.content.textContent, /Recreated content at original path/);

  // 3) 自动重载失败（例如 /api/read 500 锁文件）：保留原阅读现场、标签与批注视图并提示用户
  currentStat = { exists: true, isFile: true, mtimeMs: 3000, size: 180, fingerprint: '3000:180' };
  failRead = true;
  h.toastBox.innerHTML = '';
  const failedRes = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(failedRes.reloaded, false);
  assert.equal(failedRes.reason, 'reload-failed');
  assert.equal(failedRes.preserved, true);
  assert.match(h.content.textContent, /Recreated content at original path/, 'content must remain intact after reload failure');
  assert.equal(h.sandbox.__reader.tabs.state().tabs.length, 1);
  assert.equal(h.btnRightPanel.hidden, false, 'annotations view must remain intact after reload failure');
  assert.match(h.toastBox.textContent, /刷新失败|保留当前阅读现场/);
  failRead = false;

  // 4) 检测到未保存编辑状态（批注卡片打开 / 聚焦输入框）时暂缓自动重载
  fileBody = '# Lifecycle\n\nEdited externally while user edits annotation.';
  h.annoCard.hidden = false;
  const deferredAnno = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(deferredAnno.reloaded, false);
  assert.equal(deferredAnno.reason, 'editing');
  assert.equal(deferredAnno.deferred, true);
  assert.match(h.content.textContent, /Recreated content at original path/);
  h.annoCard.hidden = true;

  const inputEl = h.sandbox.document.createElement('textarea');
  h.sandbox.document.activeElement = inputEl;
  const deferredInput = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(deferredInput.reloaded, false);
  assert.equal(deferredInput.reason, 'editing');
  h.sandbox.document.activeElement = null;

  // 伴读笔记未保存状态同样暂缓自动重载
  const cnStatus = h.sandbox.document.createElement('span');
  cnStatus.id = 'cn-status';
  cnStatus.textContent = '未保存…';
  h.body.appendChild(cnStatus);
  const deferredNote = await h.sandbox.__reader.autoReload.check({ force: true });
  assert.equal(deferredNote.reloaded, false);
  assert.equal(deferredNote.reason, 'editing');
  cnStatus.textContent = '已保存';
  cnStatus.remove();

  // 5) 离开编辑态后，连续触发 focus / visibilitychange 仅重载一次，不重复重载
  await clock.advance(2000); // 越过 1200ms 节流窗口
  const readsBeforeBurst = readCalls;
  h.sandbox.document.visibilityState = 'visible';
  h.dispatchWinEvent('focus', {});
  h.dispatchDocEvent('visibilitychange', {});
  h.dispatchWinEvent('focus', {});
  h.dispatchDocEvent('visibilitychange', {});
  await clock.flushMicrotasks(20);

  assert.equal(readCalls, readsBeforeBurst + 1, 'consecutive focus/visibilitychange events must only reload once');
  assert.match(h.content.textContent, /Edited externally while user edits annotation/);

  // 即使 100ms 后再触发也不会重复重载
  await clock.advance(100);
  h.dispatchWinEvent('focus', {});
  await clock.flushMicrotasks();
  assert.equal(readCalls, readsBeforeBurst + 1);
});

test('P1-2 server /api/annotations: skips sampleHash migration while original file still exists, and migrates after move/delete', async () => {
  const tmpDir = makeTempDir('fp-anno-guard-');
  const docsDir = path.join(tmpDir, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });

  const origFile = path.join(docsDir, 'paper.md');
  const copyFile = path.join(docsDir, 'paper-copy.md');
  const movedFile = path.join(docsDir, 'paper-moved.md');
  const content = '# Guard Test\n\nSame content across copy and move.\n'.repeat(16);
  fs.writeFileSync(origFile, content, 'utf8');

  const token = 'test-token-anno-guard-123456';
  const auth = createAuth(token);
  const handleAnnotations = createAnnotationRoutes({ appDir: tmpDir });
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(parsed.pathname);
    if (!auth.checkRequestAccess(req, res, parsed, pathname)) return;
    if (await handleAnnotations(req, res, parsed, pathname)) return;
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const authHeaders = { 'X-Reader-Token': token };

  try {
    // 1) 为原文件写入批注
    const saved = await httpRequest(port, 'POST', '/api/annotations', authHeaders, {
      path: origFile,
      items: [
        {
          id: 'anno-orig-1',
          color: 'anno-green',
          quote: 'Same content across copy and move.',
          note: '原文件批注',
          docKind: 'markdown',
          anchor: { mode: 'prose', blockIndex: 1, startOffset: 0, endOffset: 34 },
        },
      ],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.count, 1);
    const origPathHash = saved.json.pathHash;

    // 2) 复制同内容副本，原文件仍在磁盘上：GET /api/annotations 不得误迁移
    fs.copyFileSync(origFile, copyFile);
    const copyRes = await httpRequest(
      port,
      'GET',
      '/api/annotations?path=' + encodeURIComponent(copyFile),
      authHeaders
    );
    assert.equal(copyRes.status, 200);
    assert.equal(copyRes.json.migratedFrom, undefined, 'must not migrate when original file still exists on disk');
    assert.deepStrictEqual(copyRes.json.items, [], 'copy must start with empty annotations');

    // 3) 原文件被移动/重命名后打开新路径：正常触发按 sampleHash 迁移批注
    fs.renameSync(origFile, movedFile);
    const movedRes = await httpRequest(
      port,
      'GET',
      '/api/annotations?path=' + encodeURIComponent(movedFile),
      authHeaders
    );
    assert.equal(movedRes.status, 200);
    assert.equal(movedRes.json.migratedFrom, origPathHash);
    assert.equal(movedRes.json.items.length, 1);
    assert.equal(movedRes.json.items[0].note, '原文件批注');

    // 4) 再将已迁移路径删除后打开之前未迁过的副本路径：此时已无旧文件在磁盘上，正常找回迁移
    fs.unlinkSync(movedFile);
    const afterDeleteRes = await httpRequest(
      port,
      'GET',
      '/api/annotations?path=' + encodeURIComponent(copyFile),
      authHeaders
    );
    assert.equal(afterDeleteRes.status, 200);
    assert.ok(afterDeleteRes.json.migratedFrom, 'should migrate once previous source files no longer exist');
    assert.equal(afterDeleteRes.json.items.length, 1);
    assert.equal(afterDeleteRes.json.items[0].note, '原文件批注');
  } finally {
    server.close();
    rmrf(tmpDir);
  }
});
