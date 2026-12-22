'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  uvToolBin,
  makeFakeChild,
  waitForJobDone,
  withIsolatedTranslator,
  httpJsonRequest,
  withServerHarness,
  pollHttpJob,
} = require('./helpers/install_harness');

/* ------------------------------------------------------------------ */
/* Part A: src/translator/index.js 语音引擎安装器单元测试                */
/* ------------------------------------------------------------------ */

test('engineInfo reports built-in PDF engine ready without uv or external tools', async () => {
  await withIsolatedTranslator({ withUv: false }, async ({ translator }) => {
    const info = translator.engineInfo();
    assert.equal(info.available, true);
    assert.equal(info.builtinPdf, true);
    assert.equal(info.uv, '');
    assert.equal(info.tts.path, '');
    assert.equal(info.tts.local.available, false);
  });
});

test('startInstall throws uv-missing when uv is absent in isolated environment', async () => {
  await withIsolatedTranslator({ withUv: false }, async ({ translator }) => {
    assert.equal(translator.status().engine.uv, '');
    assert.throws(
      () => translator.startInstall(),
      (err) => err && err.code === 'uv-missing'
    );
  });
});

test('startInstall rejects invalid targets (including removed pdf2zh) without leaking active job', async () => {
  await withIsolatedTranslator({}, async ({ translator, appData, ensureFile }) => {
    const badInputs = [
      { target: 'pdf2zh' },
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
        () => translator.startInstall({ target: 'local-tts' }),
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
      assert.equal(started.job.meta.results.edgeTts.ok, false);

      const second = translator.startInstall({ target: 'edge-tts' });
      assert.equal(second.job.status, 'running');
      pendingChild.exitCode = 0;
      pendingChild.emit('close', 0);
      const secondDone = await waitForJobDone(translator, second.job.id);
      assert.equal(secondDone.status, 'done');
    }
  );
});

test('target=edge-tts (and default) installs only edge-tts without spawning Python tts_worker', async () => {
  let expectedEdgePath = '';
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('edge-tts')) {
            expectedEdgePath = ctx.ensureFile(uvToolBin(ctx.appData, 'edge-tts', 'edge-tts'));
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

      assert.equal(spawned.length, 1);
      assert.deepEqual(spawned[0].args, ['tool', 'install', '--python', '3.12', '--force', 'edge-tts']);
      assert.equal(finished.status, 'done');
      assert.equal(finished.progress, 100);
      assert.equal(finished.meta.target, 'edge-tts');
      assert.equal(finished.meta.results.edgeTts.requested, true);
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(finished.meta.results.edgeTts.path, expectedEdgePath);
      assert.equal(finished.meta.results.localTts.requested, false);
      assert.equal(translator.status().engine.tts.available, true);
      assert.equal(translator.status().engine.builtinPdf, true);
      assert.equal(workerSpawns.length, 0);
    }
  );
});

test('edge-tts child error + close double event settles once cleanly as error', async () => {
  await withIsolatedTranslator(
    {
      onSpawn: () => {
        const child = makeFakeChild();
        process.nextTick(() => {
          child.emit('error', new Error('spawn EACCES'));
          child.emit('close', 1);
        });
        return child;
      },
    },
    async ({ translator, spawned }) => {
      const started = translator.startInstall({ target: 'edge-tts' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.length, 1);
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.results.edgeTts.ok, false);
      assert.ok(finished.meta.results.edgeTts.error.includes('EACCES'));
    }
  );
});

test('P2-5: startInstall target=local-tts installs sherpa-onnx venv + model independently without touching edge-tts', async () => {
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
      assert.equal(finished.meta.results.edgeTts.requested, false);
      assert.equal(spawned.length, 3, 'local-tts should run venv, pip install sherpa-onnx, and model download');
      assert.equal(spawned[0].args[0], 'venv');
      assert.ok(spawned[1].args.includes('sherpa-onnx'));
      assert.equal(translator.engineInfo().tts.local.available, true);
    }
  );
});

test('killAllChildren aborts active multi-step local-tts install and prevents subsequent steps', async () => {
  let activeChild = null;
  await withIsolatedTranslator(
    {
      onSpawn: () => {
        activeChild = makeFakeChild();
        return activeChild;
      },
    },
    async ({ translator, spawned }) => {
      const started = translator.startInstall({ target: 'local-tts' });
      assert.equal(spawned.length, 1);

      translator.killAllChildren();
      activeChild.exitCode = 1;
      activeChild.emit('close', 1);

      const finished = await waitForJobDone(translator, started.job.id);
      assert.equal(spawned.length, 1, 'aborted install must not spawn pip or model download');
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.results.localTts.ok, false);
    }
  );
});

/* ------------------------------------------------------------------ */
/* Part B: HTTP POST /api/engine/install & GET /api/engine/status       */
/* ------------------------------------------------------------------ */

test('HTTP POST /api/engine/install validates JSON, targets, empty body default, and uv-missing', async () => {
  await withServerHarness({ withUv: false }, async ({ port, token }) => {
    const badJson = await httpJsonRequest(port, token, 'POST', '/api/engine/install', '{bad');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, 'invalid-json');

    for (const nonObj of ['[]', 'null', '123']) {
      const r = await httpJsonRequest(port, token, 'POST', '/api/engine/install', nonObj);
      assert.equal(r.status, 400, 'Expected 400 for body ' + nonObj);
      assert.equal(r.json.code, 'invalid-json');
    }

    for (const badTarget of [
      { target: 'pdf2zh' },
      { target: 'bogus' },
      { target: '' },
      { target: null },
      { target: 123 },
    ]) {
      const r = await httpJsonRequest(port, token, 'POST', '/api/engine/install', badTarget);
      assert.equal(r.status, 400, 'Expected 400 for ' + JSON.stringify(badTarget));
      assert.equal(r.json.code, 'invalid-target');
    }

    const noUv = await httpJsonRequest(port, token, 'POST', '/api/engine/install', null);
    assert.equal(noUv.status, 400);
    assert.equal(noUv.json.code, 'uv-missing');
  });
});

test('HTTP POST /api/engine/install supports empty body default=edge-tts, 409 install-busy, and status polling', async () => {
  await withServerHarness({ scenario: 'slow-edge' }, async ({ port, token }) => {
    const startEdge = await httpJsonRequest(port, token, 'POST', '/api/engine/install', {
      target: 'edge-tts',
    });
    assert.equal(startEdge.status, 200);
    assert.equal(startEdge.json.ok, true);
    assert.equal(startEdge.json.job.meta.target, 'edge-tts');

    const busy = await httpJsonRequest(port, token, 'POST', '/api/engine/install', {
      target: 'local-tts',
    });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, 'install-busy');

    const edgeDone = await pollHttpJob(port, token, startEdge.json.job.id);
    assert.equal(edgeDone.status, 'done');
    assert.equal(edgeDone.meta.target, 'edge-tts');
    assert.equal(edgeDone.meta.results.edgeTts.ok, true);

    const st = await httpJsonRequest(port, token, 'GET', '/api/translate/status');
    assert.equal(st.status, 200);
    assert.equal(st.json.engine.available, true);
    assert.equal(st.json.engine.builtinPdf, true);
    assert.equal(st.json.engine.tts.available, true);

    const startDefault = await httpJsonRequest(port, token, 'POST', '/api/engine/install', null);
    assert.equal(startDefault.status, 200);
    assert.equal(startDefault.json.ok, true);
    assert.equal(startDefault.json.job.meta.target, 'edge-tts');
    const defDone = await pollHttpJob(port, token, startDefault.json.job.id);
    assert.equal(defDone.status, 'done');
  });
});

test('HTTP POST /api/engine/install reports failure cleanly when edge-tts install fails', async () => {
  await withServerHarness({ scenario: 'edge-fail' }, async ({ port, token }) => {
    const started = await httpJsonRequest(port, token, 'POST', '/api/engine/install', {});
    assert.equal(started.status, 200);
    assert.equal(started.json.ok, true);
    assert.equal(started.json.job.meta.target, 'edge-tts');

    const doneJob = await pollHttpJob(port, token, started.json.job.id);
    assert.equal(doneJob.status, 'error');
    assert.equal(doneJob.meta.results.edgeTts.requested, true);
    assert.equal(doneJob.meta.results.edgeTts.ok, false);

    const st = await httpJsonRequest(port, token, 'GET', '/api/translate/status');
    assert.equal(st.status, 200);
    assert.equal(st.json.engine.available, true);
    assert.equal(st.json.engine.builtinPdf, true);
    assert.equal(st.json.engine.tts.path, '');
  });
});
