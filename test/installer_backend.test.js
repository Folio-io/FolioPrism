'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  makeTempDir,
  rmrf,
  ensureFile,
  uvToolBin,
  localBin,
  makeFakeChild,
  waitForJobDone,
  withIsolatedTranslator,
  httpJsonRequest,
  withServerHarness,
  pollHttpJob,
} = require('./helpers/install_harness');

/* ------------------------------------------------------------------ */
/* Part A: src/translator/index.js 直接单元测试                         */
/* ------------------------------------------------------------------ */

test('startInstall throws uv-missing when uv is absent in isolated environment', async () => {
  await withIsolatedTranslator({ withUv: false }, async ({ translator }) => {
    assert.equal(translator.status().engine.uv, '');
    assert.throws(
      () => translator.startInstall(),
      (err) => err && err.code === 'uv-missing'
    );
  });
});

test('startInstall rejects invalid target and malformed opts with invalid-target without leaking active job', async () => {
  await withIsolatedTranslator({}, async ({ translator, appData, ensureFile }) => {
    const badInputs = [
      { target: 'foo' },
      { target: '' },
      { target: null },
      { target: 123 },
      'edge-tts',
      [],
    ];
    for (const bad of badInputs) {
      assert.throws(
        () => translator.startInstall(bad),
        (err) => err && err.code === 'invalid-target',
        'Expected invalid-target for ' + JSON.stringify(bad)
      );
    }

    // 确认未残留运行中的安装任务，随后合法调用可正常启动
    ensureFile(uvToolBin(appData, 'edge-tts', 'edge-tts'));
    const started = translator.startInstall({ target: 'edge-tts' });
    assert.equal(started.job.meta.target, 'edge-tts');
    const finished = await waitForJobDone(translator, started.job.id);
    assert.equal(finished.status, 'done');
  });
});

test('startInstall throws install-busy while running, isolates meta snapshot, and clears on finish', async () => {
  let pendingChild = null;
  await withIsolatedTranslator(
    {
      onSpawn: () => {
        pendingChild = makeFakeChild();
        return pendingChild;
      },
    },
    async ({ translator, appData, ensureFile }) => {
      const started = translator.startInstall({ target: 'edge-tts' });
      assert.equal(started.job.status, 'running');
      assert.equal(started.job.meta.target, 'edge-tts');
      assert.equal(started.job.meta.results.edgeTts.requested, true);
      assert.equal(started.job.meta.results.edgeTts.ok, false);

      assert.throws(
        () => translator.startInstall({ target: 'pdf2zh' }),
        (err) => err && err.code === 'install-busy' && err.job && err.job.id === started.job.id
      );
      assert.throws(
        () => translator.startInstall({ target: 'edge-tts' }),
        (err) => err && err.code === 'install-busy'
      );

      ensureFile(uvToolBin(appData, 'edge-tts', 'edge-tts'));
      pendingChild.exitCode = 0;
      pendingChild.emit('close', 0);

      const finished = await waitForJobDone(translator, started.job.id);
      assert.equal(finished.status, 'done');
      assert.equal(finished.meta.results.edgeTts.ok, true);
      // 初始返回的 job.meta 必须是独立快照，不会被后续 finish() 原地修改
      assert.equal(started.job.meta.results.edgeTts.ok, false);

      // 任务结束后应允许下一次安装
      const second = translator.startInstall({ target: 'edge-tts' });
      assert.equal(second.job.status, 'running');
      pendingChild.exitCode = 0;
      pendingChild.emit('close', 0);
      const secondDone = await waitForJobDone(translator, second.job.id);
      assert.equal(secondDone.status, 'done');
    }
  );
});

test('target=all: pdf2zh step-0 exit 1 skips dep-patch and still installs edge-tts and warms worker', async () => {
  let expectedEdgePath = '';
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            child.stderr.write('pdf2zh build failed\n');
            child.exitCode = 1;
            child.emit('close', 1);
            return;
          }
          if (args.includes('edge-tts')) {
            expectedEdgePath = ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'edge-tts'));
            ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'python'));
            child.exitCode = 0;
            child.emit('close', 0);
            return;
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned, workerSpawns }) => {
      const started = translator.startInstall({ target: 'all' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(
        spawned.some((s) => s.args[0] === 'pip'),
        false,
        'dep-patch (uv pip install) must be skipped when pdf2zh install fails'
      );
      assert.equal(
        spawned.some((s) => s.args.includes('edge-tts')),
        true,
        'edge-tts install must still run when pdf2zh fails'
      );
      assert.equal(finished.status, 'error');
      assert.ok(finished.error.length > 0);
      assert.equal(finished.meta.target, 'all');
      assert.equal(finished.meta.partial, true);
      assert.deepEqual(finished.meta.results.pdf2zh.requested, true);
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.equal(finished.meta.results.pdf2zh.path, '');
      assert.ok(finished.meta.results.pdf2zh.error.length > 0);
      assert.equal(finished.meta.results.edgeTts.requested, true);
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(finished.meta.results.edgeTts.path, expectedEdgePath);
      assert.equal(finished.meta.results.edgeTts.error, '');
      assert.equal(translator.status().engine.tts.available, true);
      assert.equal(translator.status().engine.available, false);
      assert.equal(workerSpawns.length, 0, 'native Node Edge TTS must not spawn Python tts_worker');
    }
  );
});

test('target=all: pdf2zh child error event skips dep-patch, settles once, and still installs edge-tts', async () => {
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            // 先触发 error 再触发 close，验证 stepSettled 防重入
            child.emit('error', new Error('spawn EACCES'));
            child.emit('close', 1);
            return;
          }
          if (args.includes('edge-tts')) {
            ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'edge-tts'));
            ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'python'));
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned, workerSpawns }) => {
      const started = translator.startInstall();
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.filter((s) => s.args.includes('edge-tts')).length, 1);
      assert.equal(spawned.some((s) => s.args[0] === 'pip'), false);
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.target, 'all');
      assert.equal(finished.meta.partial, true);
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.ok(finished.meta.results.pdf2zh.error.includes('EACCES'));
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(translator.status().engine.tts.available, true);
      assert.equal(workerSpawns.length, 0);
    }
  );
});

test('target=all: pdf2zh ok + dep-patch fail still installs edge-tts and marks results.pdf2zh.ok=false', async () => {
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            ctx.ensureFile(uvToolBin(ctx.appData, 'pdf2zh', 'pdf2zh'));
            ctx.ensureFile(uvToolBin(ctx.appData, 'pdf2zh', 'python'));
            child.exitCode = 0;
            child.emit('close', 0);
            return;
          }
          if (args[0] === 'pip') {
            child.stderr.write('bitstring conflict\n');
            child.exitCode = 1;
            child.emit('close', 1);
            return;
          }
          if (args.includes('edge-tts')) {
            ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'edge-tts'));
            ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'python'));
            child.exitCode = 0;
            child.emit('close', 0);
            return;
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned, workerSpawns }) => {
      const started = translator.startInstall({ target: 'all' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.some((s) => s.args[0] === 'pip'), true);
      assert.equal(spawned.some((s) => s.args.includes('edge-tts')), true);
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.partial, true);
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.ok(finished.meta.results.pdf2zh.error.includes('修正依赖版本'));
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(translator.status().engine.tts.available, true);
      assert.equal(workerSpawns.length, 0);
    }
  );
});

test('target=edge-tts installs only edge-tts, never invokes pdf2zh or pip, and warms worker', async () => {
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('edge-tts')) {
            ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'edge-tts'));
            ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'python'));
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned, workerSpawns }) => {
      const started = translator.startInstall({ target: 'edge-tts' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.length, 1);
      assert.deepEqual(spawned[0].args, ['tool', 'install', '--python', '3.12', '--force', 'edge-tts']);
      assert.equal(finished.status, 'done');
      assert.equal(finished.progress, 100);
      assert.equal(finished.meta.target, 'edge-tts');
      assert.equal(finished.meta.partial, false);
      assert.equal(finished.meta.results.pdf2zh.requested, false);
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.equal(finished.meta.results.edgeTts.requested, true);
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(translator.status().engine.tts.available, true);
      assert.equal(workerSpawns.length, 0);
    }
  );
});

test('target=pdf2zh runs only pdf2zh + dynamic findPdf2zhPython() dep-patch despite prior empty toolCache', async () => {
  let customPythonPath = '';
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            // 安装到非默认目录（~/.local/bin），且在 step 0 之前不存在
            ctx.ensureFile(localBin(ctx.userProfile, 'pdf2zh'));
            customPythonPath = ctx.ensureFile(localBin(ctx.userProfile, 'python'));
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned }) => {
      // 安装前先探测一次，让 toolCache.pdf2zh 写入空值缓存（10s TTL）
      const before = translator.status();
      assert.equal(before.engine.available, false);

      const started = translator.startInstall({ target: 'pdf2zh' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.length, 2);
      assert.equal(spawned.some((s) => s.args.includes('edge-tts')), false);
      const pipCall = spawned.find((s) => s.args[0] === 'pip');
      assert.ok(pipCall, 'dep-patch pip call should run');
      const pyIdx = pipCall.args.indexOf('--python');
      assert.ok(pyIdx >= 0);
      assert.equal(
        pipCall.args[pyIdx + 1],
        customPythonPath,
        'dep-patch must use dynamically resolved findPdf2zhPython() after step 0'
      );

      assert.equal(finished.status, 'done');
      assert.equal(finished.meta.target, 'pdf2zh');
      assert.equal(finished.meta.partial, false);
      assert.equal(finished.meta.results.pdf2zh.requested, true);
      assert.equal(finished.meta.results.pdf2zh.ok, true);
      assert.equal(finished.meta.results.edgeTts.requested, false);
    }
  );
});

test('killAllChildren aborts active install job and prevents subsequent edge-tts launch', async () => {
  let activeChild = null;
  await withIsolatedTranslator(
    {
      onSpawn: () => {
        activeChild = makeFakeChild();
        return activeChild;
      },
    },
    async ({ translator, spawned }) => {
      const started = translator.startInstall({ target: 'all' });
      assert.equal(spawned.length, 1);

      translator.killAllChildren();
      activeChild.exitCode = 1;
      activeChild.emit('close', 1);

      const finished = await waitForJobDone(translator, started.job.id);
      assert.equal(spawned.length, 1, 'aborted install must not spawn dep-patch or edge-tts');
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.equal(finished.meta.results.edgeTts.ok, false);
    }
  );
});

test('R1-C5: target=all preserves results.pdf2zh.ok=true when group 1 completes before group 2 is aborted', async () => {
  let edgeChild = null;
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        if (args.includes('edge-tts')) {
          edgeChild = child;
          return child;
        }
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            ctx.ensureFile(uvToolBin(ctx.appData, 'pdf2zh', 'pdf2zh'));
            ctx.ensureFile(uvToolBin(ctx.appData, 'pdf2zh', 'python'));
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator }) => {
      const started = translator.startInstall({ target: 'all' });
      const deadline = Date.now() + 3000;
      while (!edgeChild && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(edgeChild, 'edge-tts step should have started after pdf2zh group completed');

      translator.killAllChildren();
      edgeChild.exitCode = 1;
      edgeChild.emit('close', 1);

      const finished = await waitForJobDone(translator, started.job.id);
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.partial, true);
      assert.equal(finished.meta.results.pdf2zh.ok, true);
      assert.equal(finished.meta.results.pdf2zh.error, '');
      assert.equal(finished.meta.results.edgeTts.ok, false);
      assert.ok(finished.meta.results.edgeTts.error.length > 0);
    }
  );
});

test('HTTP POST /api/pdf-engine/install validates JSON, targets, empty body default, and uv-missing', async () => {
  await withServerHarness({ withUv: false }, async ({ port, token }) => {
    const badJson = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', '{bad');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, 'invalid-json');

    for (const nonObj of ['[]', 'null', '123']) {
      const r = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', nonObj);
      assert.equal(r.status, 400, 'Expected 400 for body ' + nonObj);
      assert.equal(r.json.code, 'invalid-json');
    }

    for (const badTarget of [
      { target: 'bogus' },
      { target: '' },
      { target: null },
      { target: 123 },
    ]) {
      const r = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', badTarget);
      assert.equal(r.status, 400, 'Expected 400 for ' + JSON.stringify(badTarget));
      assert.equal(r.json.code, 'invalid-target');
    }

    // 空请求体应默认 target='all' 并触发 uv-missing（而非 invalid-target / invalid-json）
    const noUv = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', null);
    assert.equal(noUv.status, 400);
    assert.equal(noUv.json.code, 'uv-missing');
  });
});

test('HTTP POST /api/pdf-engine/install supports empty body default=all, edge-tts target, and 409 install-busy', async () => {
  await withServerHarness({ scenario: 'slow-edge' }, async ({ port, token }) => {
    const startEdge = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', {
      target: 'edge-tts',
    });
    assert.equal(startEdge.status, 200);
    assert.equal(startEdge.json.ok, true);
    assert.equal(startEdge.json.job.meta.target, 'edge-tts');

    // 并发安装返回 409 install-busy
    const busy = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', {
      target: 'pdf2zh',
    });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, 'install-busy');

    const edgeDone = await pollHttpJob(port, token, startEdge.json.job.id);
    assert.equal(edgeDone.status, 'done');
    assert.equal(edgeDone.meta.target, 'edge-tts');
    assert.equal(edgeDone.meta.results.edgeTts.ok, true);
    assert.equal(edgeDone.meta.results.pdf2zh.requested, false);

    const st = await httpJsonRequest(port, token, 'GET', '/api/translate/status');
    assert.equal(st.status, 200);
    assert.equal(st.json.engine.tts.available, true);
    assert.equal(st.json.engine.available, false);

    // 空 HTTP body（Content-Length: 0）默认 target='all'
    const startDefault = await httpJsonRequest(
      port,
      token,
      'POST',
      '/api/pdf-engine/install',
      null
    );
    assert.equal(startDefault.status, 200);
    assert.equal(startDefault.json.ok, true);
    assert.equal(startDefault.json.job.meta.target, 'all');
    const allDone = await pollHttpJob(port, token, startDefault.json.job.id);
    assert.equal(allDone.status, 'done');
  });
});

test('HTTP POST /api/pdf-engine/install with {} reports partial success when pdf2zh fails and edge-tts succeeds', async () => {
  await withServerHarness({ scenario: 'pdf2zh-fail-edge-ok' }, async ({ port, token }) => {
    const started = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', {});
    assert.equal(started.status, 200);
    assert.equal(started.json.ok, true);
    assert.equal(started.json.job.meta.target, 'all');

    const doneJob = await pollHttpJob(port, token, started.json.job.id);
    assert.equal(doneJob.status, 'error');
    assert.equal(doneJob.meta.partial, true);
    assert.equal(doneJob.meta.results.pdf2zh.requested, true);
    assert.equal(doneJob.meta.results.pdf2zh.ok, false);
    assert.equal(doneJob.meta.results.edgeTts.requested, true);
    assert.equal(doneJob.meta.results.edgeTts.ok, true);

    const st = await httpJsonRequest(port, token, 'GET', '/api/translate/status');
    assert.equal(st.status, 200);
    assert.equal(st.json.engine.available, false);
    assert.equal(st.json.engine.tts.available, true);
  });
});

test('P2-5: startInstall target=local-tts installs sherpa-onnx venv + model independently without touching pdf2zh or edge-tts', async () => {
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const ch = ctx.makeFakeChild();
        process.nextTick(() => {
          if (args[0] === 'venv') {
            const pyDir = path.join(ctx.localAppData, 'folioprism', 'local-tts', 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
            ctx.ensureFile(path.join(pyDir, process.platform === 'win32' ? 'python.exe' : 'python'));
          } else if (args[0] === '-c' && args[2]) {
            const modelDir = args[2];
            ctx.ensureFile(path.join(modelDir, 'model-steps-3.onnx'));
            ctx.ensureFile(path.join(modelDir, 'vocos-16khz-univ.onnx'));
            ctx.ensureFile(path.join(modelDir, 'tokens.txt'));
            ctx.ensureFile(path.join(modelDir, 'lexicon.txt'));
          }
          ch.exitCode = 0;
          ch.emit('close', 0);
        });
        return ch;
      },
    },
    async ({ translator, spawned }) => {
      const started = translator.startInstall({ target: 'local-tts' });
      assert.equal(started.job.meta.target, 'local-tts');
      const finished = await waitForJobDone(translator, started.job.id);
      assert.equal(finished.status, 'done');
      assert.equal(finished.meta.results.localTts.requested, true);
      assert.equal(finished.meta.results.localTts.ok, true);
      assert.equal(finished.meta.results.pdf2zh.requested, false);
      assert.equal(finished.meta.results.edgeTts.requested, false);
      assert.equal(spawned.length, 3, 'local-tts should run venv, pip install sherpa-onnx, and model download');
      assert.equal(spawned[0].args[0], 'venv');
      assert.ok(spawned[1].args.includes('sherpa-onnx'));
      assert.equal(translator.engineInfo().tts.local.available, true);
    }
  );
});
