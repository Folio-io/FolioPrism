'use strict';

/**
 * 本地离线神经语音引擎（sherpa-onnx）：常驻 Python Worker 管理、空闲自动释放与 WAV 合成
 */

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const MAX_PRE_READY_FAILURES = 3;
const IDLE_SHUTDOWN_MS = 5 * 60 * 1000;

const LOCAL_TTS_WORKER_SCRIPT = fs
  .readFileSync(path.join(__dirname, 'python', 'local_tts_worker.py'), 'utf8')
  .replace(/\r\n/g, '\n');

function createLocalTts({ runtime }) {
  const { findLocalTtsPython, findLocalTtsModelDir, trackChild, killChild } = runtime;

  let worker = null;
  const brokenPythons = new Set();
  const preReadyFailures = new Map();

  function isAvailable() {
    return Boolean(findLocalTtsPython() && findLocalTtsModelDir());
  }

  function resetFailures() {
    brokenPythons.clear();
    preReadyFailures.clear();
  }

  function clearIdleTimer(w) {
    if (w && w.idleTimer) {
      clearTimeout(w.idleTimer);
      w.idleTimer = null;
    }
  }

  function scheduleIdleRelease(w) {
    if (!w || w.stopping) return;
    clearIdleTimer(w);
    if (w.jobs.size > 0) return;
    w.idleTimer = setTimeout(() => {
      if (worker === w && w.jobs.size === 0) {
        resetWorker();
      }
    }, IDLE_SHUTDOWN_MS);
    if (w.idleTimer.unref) w.idleTimer.unref();
  }

  function resetWorker() {
    const w = worker;
    worker = null;
    if (!w) return;
    w.stopping = true;
    clearIdleTimer(w);
    if (w.startupTimer) {
      clearTimeout(w.startupTimer);
      w.startupTimer = null;
    }
    if (typeof w.finishStartup === 'function') w.finishStartup(false);
    for (const job of w.jobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      job.onError(new Error('离线语音 worker 已关闭'));
    }
    w.jobs.clear();
    try {
      if (w.proc && w.proc.stdin && !w.proc.stdin.destroyed) {
        w.proc.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n');
        w.proc.stdin.end();
      }
    } catch (_) {}
    if (w.proc && w.proc.exitCode === null) killChild(w.proc);
  }

  function ensureWorker() {
    const modelDir = findLocalTtsModelDir();
    if (
      worker &&
      worker.proc &&
      !worker.proc.killed &&
      worker.proc.exitCode === null &&
      worker.modelDir === modelDir
    ) {
      return worker.readyPromise;
    }
    if (worker && worker.modelDir !== modelDir) resetWorker();

    const py = findLocalTtsPython();
    if (!py || !modelDir || brokenPythons.has(py)) return Promise.resolve(null);

    let proc;
    try {
      proc = trackChild(
        cp.spawn(py, ['-u', '-c', LOCAL_TTS_WORKER_SCRIPT, modelDir], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, {
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
            PYTHONUNBUFFERED: '1',
            FOLIOPRISM_LOCAL_TTS_MODEL_DIR: modelDir,
          }),
        })
      );
    } catch (_) {
      return Promise.resolve(null);
    }

    if (proc.stdin) proc.stdin.on('error', () => {});

    let resolveReady;
    const readyPromise = new Promise((resolve) => {
      resolveReady = resolve;
    });

    const w = {
      py,
      modelDir,
      proc,
      ready: false,
      stopping: false,
      readyPromise,
      finishStartup: null,
      jobs: new Map(),
      seq: 0,
      stdoutBuf: '',
      stderrBuf: '',
      startupTimer: null,
      idleTimer: null,
    };

    const finishStartup = (ok) => {
      if (w.startupTimer) {
        clearTimeout(w.startupTimer);
        w.startupTimer = null;
      }
      if (!resolveReady) return;
      const r = resolveReady;
      resolveReady = null;
      r(ok ? w : null);
    };
    w.finishStartup = finishStartup;
    worker = w;

    const recordPreReadyFailure = () => {
      const count = (preReadyFailures.get(py) || 0) + 1;
      preReadyFailures.set(py, count);
      if (count >= MAX_PRE_READY_FAILURES) brokenPythons.add(py);
    };

    // 首次加载 ONNX 声学模型 + Vocos 声码器可能需要数秒，给予 30 秒冷启动窗口
    w.startupTimer = setTimeout(() => {
      if (!w.ready) {
        if (!w.stopping) recordPreReadyFailure();
        w.stopping = true;
        if (worker === w) worker = null;
        killChild(proc);
        finishStartup(false);
      }
    }, 30000);
    if (w.startupTimer.unref) w.startupTimer.unref();

    if (proc.stderr) {
      proc.stderr.on('data', (d) => {
        w.stderrBuf = (w.stderrBuf + d.toString()).slice(-1000);
      });
    }

    if (proc.stdout) {
      proc.stdout.on('data', (d) => {
        w.stdoutBuf += d.toString('utf8');
        let nl;
        while ((nl = w.stdoutBuf.indexOf('\n')) >= 0) {
          const line = w.stdoutBuf.slice(0, nl).trim();
          w.stdoutBuf = w.stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch (_) {
            continue;
          }
          if (msg.type === 'ready') {
            w.ready = true;
            preReadyFailures.delete(py);
            finishStartup(true);
            scheduleIdleRelease(w);
            continue;
          }
          const job = w.jobs.get(msg.id);
          if (!job) continue;
          if (msg.type === 'chunk') {
            if (msg.data) job.onChunk(Buffer.from(msg.data, 'base64'));
          } else if (msg.type === 'end') {
            w.jobs.delete(msg.id);
            if (job.timer) clearTimeout(job.timer);
            job.onEnd();
            scheduleIdleRelease(w);
          } else if (msg.type === 'error') {
            w.jobs.delete(msg.id);
            if (job.timer) clearTimeout(job.timer);
            job.onError(new Error(msg.error || '离线语音合成失败'));
            scheduleIdleRelease(w);
          }
        }
      });
    }

    const onExit = (code) => {
      clearIdleTimer(w);
      if (worker === w) worker = null;
      if (!w.ready) {
        if (!w.stopping && code !== 0) recordPreReadyFailure();
        finishStartup(false);
      }
      const err = new Error(
        '离线语音 worker 退出' +
          (code != null ? ' (' + code + ')' : '') +
          (w.stderrBuf ? '：' + w.stderrBuf.slice(0, 200) : '')
      );
      for (const job of w.jobs.values()) {
        if (job.timer) clearTimeout(job.timer);
        job.onError(err);
      }
      w.jobs.clear();
    };

    proc.on('error', () => onExit(null));
    proc.on('close', (code) => onExit(code));
    return readyPromise;
  }

  function dispatchJob({ text, rate }, callbacks) {
    let cancelled = false;
    let activeJobId = 0;
    let activeWorker = null;

    const speed = Math.max(0.5, Math.min(2.0, Math.round((1 + (Number(rate) || 0) / 100) * 100) / 100));

    ensureWorker()
      .then((w) => {
        if (cancelled) return;
        if (!w) {
          callbacks.onError(Object.assign(new Error('离线语音引擎不可用'), { code: 'local-tts-unavailable' }));
          return;
        }
        activeWorker = w;
        clearIdleTimer(w);
        const id = ++w.seq;
        activeJobId = id;
        const job = {
          id,
          timer: null,
          onChunk: callbacks.onChunk,
          onEnd: callbacks.onEnd,
          onError: callbacks.onError,
        };
        job.timer = setTimeout(() => {
          if (w.jobs.delete(id)) {
            job.onError(new Error('离线语音合成超时'));
            scheduleIdleRelease(w);
          }
        }, 45000);
        if (job.timer.unref) job.timer.unref();
        w.jobs.set(id, job);
        try {
          w.proc.stdin.write(JSON.stringify({ type: 'synth', id, text, speed, sid: 0 }) + '\n');
        } catch (e) {
          w.jobs.delete(id);
          clearTimeout(job.timer);
          callbacks.onError(e);
          scheduleIdleRelease(w);
        }
      })
      .catch((e) => {
        if (!cancelled) callbacks.onError(e);
      });

    return () => {
      if (cancelled) return;
      cancelled = true;
      if (activeWorker && activeJobId && activeWorker.jobs.has(activeJobId)) {
        const j = activeWorker.jobs.get(activeJobId);
        activeWorker.jobs.delete(activeJobId);
        if (j && j.timer) clearTimeout(j.timer);
        scheduleIdleRelease(activeWorker);
      }
    };
  }

  return {
    isAvailable,
    ensureWorker,
    resetWorker,
    resetFailures,
    dispatchJob,
  };
}

module.exports = {
  createLocalTts,
  LOCAL_TTS_WORKER_SCRIPT,
};
