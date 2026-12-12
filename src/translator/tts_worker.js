'use strict';

/**
 * Edge TTS Python 常驻 Worker 进程池与 CLI 流式回退调度
 */

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const MAX_PRE_READY_FAILURES = 3;

const TTS_WORKER_SCRIPT = fs
  .readFileSync(path.join(__dirname, 'python', 'tts_worker.py'), 'utf8')
  .replace(/\r\n/g, '\n');

function createTtsWorkerPool({ runtime }) {
  const { findEdgeTtsPython, trackChild, killChild } = runtime;

  let ttsWorker = null;
  const brokenWorkerPythons = new Set();
  const workerPreReadyFailures = new Map();

  function resetWorkerFailures() {
    brokenWorkerPythons.clear();
    workerPreReadyFailures.clear();
  }

  function resetTtsWorker() {
    const w = ttsWorker;
    ttsWorker = null;
    if (!w) return;
    w.stopping = true;
    if (w.startupTimer) clearTimeout(w.startupTimer);
    if (typeof w.finishStartup === 'function') w.finishStartup(false);
    for (const job of w.jobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      job.onError(new Error('TTS worker 已关闭'));
    }
    w.jobs.clear();
    try {
      if (w.proc && w.proc.stdin && !w.proc.stdin.destroyed) w.proc.stdin.end();
    } catch (_) {}
  }

  function ensureTtsWorker() {
    if (ttsWorker && ttsWorker.proc && !ttsWorker.proc.killed && ttsWorker.proc.exitCode === null) {
      return ttsWorker.readyPromise;
    }
    const py = findEdgeTtsPython();
    if (!py || brokenWorkerPythons.has(py)) return Promise.resolve(null);

    let proc;
    try {
      proc = trackChild(
        cp.spawn(py, ['-u', '-c', TTS_WORKER_SCRIPT], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, {
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
            PYTHONUNBUFFERED: '1',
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

    const finishStartup = (ok) => {
      if (worker.startupTimer) {
        clearTimeout(worker.startupTimer);
        worker.startupTimer = null;
      }
      if (!resolveReady) return;
      const r = resolveReady;
      resolveReady = null;
      r(ok ? worker : null);
    };

    const worker = {
      py,
      proc,
      ready: false,
      stopping: false,
      readyPromise,
      finishStartup,
      jobs: new Map(),
      seq: 0,
      stdoutBuf: '',
      stderrBuf: '',
      startupTimer: null,
    };
    ttsWorker = worker;

    const recordPreReadyFailure = () => {
      const count = (workerPreReadyFailures.get(py) || 0) + 1;
      workerPreReadyFailures.set(py, count);
      if (count >= MAX_PRE_READY_FAILURES) {
        brokenWorkerPythons.add(py);
      }
    };

    worker.startupTimer = setTimeout(() => {
      if (!worker.ready) {
        if (!worker.stopping) recordPreReadyFailure();
        worker.stopping = true;
        if (ttsWorker === worker) ttsWorker = null;
        killChild(proc);
        finishStartup(false);
      }
    }, 15000);
    if (worker.startupTimer.unref) worker.startupTimer.unref();

    proc.stderr.on('data', (d) => {
      worker.stderrBuf = (worker.stderrBuf + d.toString()).slice(-1000);
    });

    proc.stdout.on('data', (d) => {
      worker.stdoutBuf += d.toString('utf8');
      let nl;
      while ((nl = worker.stdoutBuf.indexOf('\n')) >= 0) {
        const line = worker.stdoutBuf.slice(0, nl).trim();
        worker.stdoutBuf = worker.stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (_) {
          continue;
        }
        if (msg.type === 'ready') {
          worker.ready = true;
          workerPreReadyFailures.delete(py);
          finishStartup(true);
          continue;
        }
        const job = worker.jobs.get(msg.id);
        if (!job) continue;
        if (msg.type === 'chunk') {
          if (msg.data) {
            refreshJobTimer(job);
            job.onChunk(Buffer.from(msg.data, 'base64'));
          }
        } else if (msg.type === 'end') {
          worker.jobs.delete(msg.id);
          if (job.timer) clearTimeout(job.timer);
          job.onEnd();
        } else if (msg.type === 'error') {
          worker.jobs.delete(msg.id);
          if (job.timer) clearTimeout(job.timer);
          job.onError(new Error(msg.error || '语音合成失败'));
        }
      }
    });

    function refreshJobTimer(job) {
      if (job.timer) clearTimeout(job.timer);
      job.timer = setTimeout(() => {
        worker.jobs.delete(job.id);
        try {
          if (!proc.killed && proc.stdin.writable) {
            proc.stdin.write(JSON.stringify({ type: 'cancel', id: job.id }) + '\n');
          }
        } catch (_) {}
        job.onError(new Error('语音合成超时'));
      }, 30000);
      if (job.timer.unref) job.timer.unref();
    }

    worker.refreshJobTimer = refreshJobTimer;

    const onExit = (code) => {
      if (ttsWorker === worker) ttsWorker = null;
      if (!worker.ready) {
        if (!worker.stopping && code !== 0) recordPreReadyFailure();
        finishStartup(false);
      }
      const err = new Error(
        'edge-tts worker 退出' + (code != null ? ' (' + code + ')' : '') +
          (worker.stderrBuf ? '：' + worker.stderrBuf.slice(0, 200) : '')
      );
      for (const job of worker.jobs.values()) {
        if (job.timer) clearTimeout(job.timer);
        job.onError(err);
      }
      worker.jobs.clear();
    };

    proc.on('error', () => onExit(null));
    proc.on('close', (code) => onExit(code));

    return readyPromise;
  }

  function warmTtsWorker() {
    return ensureTtsWorker().catch(() => null);
  }

  function dispatchWorkerJob(worker, { text, voice, rateStr }, callbacks) {
    const id = ++worker.seq;
    let cancelled = false;
    const job = {
      id,
      timer: null,
      onChunk: callbacks.onChunk,
      onEnd: callbacks.onEnd,
      onError: callbacks.onError,
    };
    worker.jobs.set(id, job);
    worker.refreshJobTimer(job);

    try {
      worker.proc.stdin.write(
        JSON.stringify({ type: 'synth', id, text, voice, rate: rateStr }) + '\n'
      );
    } catch (e) {
      worker.jobs.delete(id);
      if (job.timer) clearTimeout(job.timer);
      throw e;
    }

    return () => {
      if (cancelled) return;
      cancelled = true;
      if (worker.jobs.delete(id)) {
        if (job.timer) clearTimeout(job.timer);
        try {
          if (!worker.proc.killed && worker.proc.stdin.writable) {
            worker.proc.stdin.write(JSON.stringify({ type: 'cancel', id }) + '\n');
          }
        } catch (_) {}
      }
    };
  }

  function spawnCliStreamJob(exe, { text, voice, rate }, callbacks) {
    const args = ['--voice', voice, '--text=' + text, '--write-media', '-', '--no-progress'];
    if (rate !== 0) args.push('--rate=' + (rate > 0 ? '+' : '') + rate + '%');

    const child = trackChild(
      cp.spawn(exe, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, {
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          PYTHONUNBUFFERED: '1',
        }),
      })
    );

    let errText = '';
    let gotAudio = false;
    let finished = false;
    let cancelled = false;

    let timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killChild(child);
      callbacks.onError(new Error('语音合成超时'));
    }, 30000);
    if (timer.unref) timer.unref();

    const bumpTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        killChild(child);
        callbacks.onError(new Error('语音合成超时'));
      }, 30000);
      if (timer.unref) timer.unref();
    };

    child.stderr.on('data', (d) => {
      errText = (errText + d.toString()).slice(-1000);
    });

    child.stdout.on('data', (chunk) => {
      if (finished || cancelled || !chunk || !chunk.length) return;
      gotAudio = true;
      bumpTimer();
      callbacks.onChunk(chunk);
    });

    child.on('error', (e) => {
      if (finished || cancelled) return;
      finished = true;
      clearTimeout(timer);
      callbacks.onError(e);
    });

    child.on('close', (code) => {
      if (finished || cancelled) return;
      finished = true;
      clearTimeout(timer);
      if (code !== 0) {
        callbacks.onError(
          new Error('edge-tts 退出码 ' + code + (errText ? '：' + errText.slice(0, 200) : ''))
        );
        return;
      }
      if (!gotAudio) {
        callbacks.onError(new Error('没有生成音频'));
        return;
      }
      callbacks.onEnd();
    });

    return () => {
      if (cancelled || finished) return;
      cancelled = true;
      finished = true;
      clearTimeout(timer);
      killChild(child);
    };
  }

  return {
    ensureTtsWorker,
    warmTtsWorker,
    resetTtsWorker,
    resetWorkerFailures,
    dispatchWorkerJob,
    spawnCliStreamJob,
  };
}

module.exports = {
  createTtsWorkerPool,
  TTS_WORKER_SCRIPT,
};
