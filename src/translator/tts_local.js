'use strict';

/** 本地离线神经语音引擎（sherpa-onnx）：常驻 Python Worker、流式 WAV 与空闲释放 */

const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');

const MAX_PRE_READY_FAILURES = 3;
const IDLE_SHUTDOWN_MS = 15 * 60 * 1000;
const LOCAL_TTS_WORKER_SCRIPT = fs.readFileSync(path.join(__dirname, 'python', 'local_tts_worker.py'), 'utf8').replace(/\r\n/g, '\n');

function createLocalTts({ runtime }) {
  const { findLocalTtsPython, findLocalTtsModelDir, trackChild, killChild } = runtime;
  let worker = null;
  const brokenPythons = new Set(), preReadyFailures = new Map();

  const isAvailable = () => Boolean(findLocalTtsPython() && findLocalTtsModelDir());
  const resetFailures = () => { brokenPythons.clear(); preReadyFailures.clear(); };
  const clearIdle = (w) => { if (w?.idleTimer) { clearTimeout(w.idleTimer); w.idleTimer = null; } };
  const sendLine = (w, obj) => { try { if (!w.proc.killed && w.proc.stdin?.writable) w.proc.stdin.write(JSON.stringify(obj) + '\n'); } catch (_) {} };
  const scheduleIdle = (w) => {
    if (!w || w.stopping || w.jobs.size > 0) return;
    clearIdle(w);
    w.idleTimer = setTimeout(() => { if (worker === w && w.jobs.size === 0) resetWorker(); }, IDLE_SHUTDOWN_MS);
    w.idleTimer.unref?.();
  };

  function resetWorker() {
    const w = worker; worker = null;
    if (!w) return;
    w.stopping = true; clearIdle(w); clearTimeout(w.startupTimer); w.finishStartup?.(false);
    for (const j of w.jobs.values()) { clearTimeout(j.timer); j.onError(new Error('离线语音 worker 已关闭')); }
    w.jobs.clear();
    try { if (w.proc?.stdin && !w.proc.stdin.destroyed) { w.proc.stdin.write('{"type":"shutdown"}\n'); w.proc.stdin.end(); } } catch (_) {}
    if (w.proc?.exitCode === null) killChild(w.proc);
  }

  function ensureWorker() {
    const modelDir = findLocalTtsModelDir();
    if (worker?.proc && !worker.proc.killed && worker.proc.exitCode === null && worker.modelDir === modelDir) return worker.readyPromise;
    if (worker && worker.modelDir !== modelDir) resetWorker();
    const py = findLocalTtsPython();
    if (!py || !modelDir || brokenPythons.has(py)) return Promise.resolve(null);

    let proc;
    try {
      proc = trackChild(cp.spawn(py, ['-u', '-c', LOCAL_TTS_WORKER_SCRIPT, modelDir], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', FOLIOPRISM_LOCAL_TTS_MODEL_DIR: modelDir },
      }));
    } catch (_) { return Promise.resolve(null); }
    proc.stdin?.on('error', () => {});

    let resolveReady;
    const readyPromise = new Promise((r) => { resolveReady = r; });
    const finishStartup = (ok) => { clearTimeout(w.startupTimer); w.startupTimer = null; if (resolveReady) { const r = resolveReady; resolveReady = null; r(ok ? w : null); } };
    const recordFail = () => { const n = (preReadyFailures.get(py) || 0) + 1; preReadyFailures.set(py, n); if (n >= MAX_PRE_READY_FAILURES) brokenPythons.add(py); };
    const w = { py, modelDir, proc, ready: false, stopping: false, readyPromise, finishStartup, jobs: new Map(), seq: 0, stdoutParts: [], stderrBuf: '', startupTimer: null, idleTimer: null };
    worker = w;

    w.startupTimer = setTimeout(() => {
      if (w.ready) return;
      if (!w.stopping) recordFail();
      w.stopping = true; if (worker === w) worker = null; killChild(proc); finishStartup(false);
    }, 30000);
    w.startupTimer.unref?.();

    w.bumpTimer = (job) => {
      clearTimeout(job.timer);
      job.timer = setTimeout(() => { if (w.jobs.delete(job.id)) { sendLine(w, { type: 'cancel', id: job.id }); job.onError(new Error('离线语音合成超时')); scheduleIdle(w); } }, 45000);
      job.timer.unref?.();
    };

    const handleLine = (line) => {
      let msg; try { msg = JSON.parse(line); } catch (_) { return; }
      if (msg.type === 'ready') { w.ready = true; preReadyFailures.delete(py); finishStartup(true); scheduleIdle(w); return; }
      const job = w.jobs.get(msg.id);
      if (!job) return;
      if (msg.type === 'chunk') { if (msg.data) { w.bumpTimer(job); job.onChunk(Buffer.from(msg.data, 'base64')); } }
      else if (msg.type === 'end' || msg.type === 'error') {
        w.jobs.delete(msg.id); clearTimeout(job.timer);
        msg.type === 'end' ? job.onEnd() : job.onError(new Error(msg.error || '离线语音合成失败'));
        scheduleIdle(w);
      }
    };

    proc.stderr?.on('data', (d) => { w.stderrBuf = (w.stderrBuf + d.toString()).slice(-1000); });
    proc.stdout?.on('data', (d) => {
      const s = d.toString('utf8');
      let start = 0, nl;
      while ((nl = s.indexOf('\n', start)) >= 0) {
        w.stdoutParts.push(s.slice(start, nl));
        const line = w.stdoutParts.join('').trim();
        w.stdoutParts.length = 0; start = nl + 1;
        if (line) handleLine(line);
      }
      if (start < s.length) w.stdoutParts.push(s.slice(start));
    });

    const onExit = (code) => {
      clearIdle(w); if (worker === w) worker = null;
      if (!w.ready) { if (!w.stopping && code !== 0) recordFail(); finishStartup(false); }
      const err = new Error(`离线语音 worker 退出${code != null ? ` (${code})` : ''}${w.stderrBuf ? '：' + w.stderrBuf.slice(0, 200) : ''}`);
      for (const j of w.jobs.values()) { clearTimeout(j.timer); j.onError(err); }
      w.jobs.clear();
    };
    proc.on('error', () => onExit(null)); proc.on('close', onExit);
    return readyPromise;
  }

  function dispatchJob({ text, rate }, callbacks) {
    let cancelled = false, activeId = 0, activeW = null;
    const speed = Math.max(0.5, Math.min(2.0, Math.round((1 + (Number(rate) || 0) / 100) * 100) / 100));
    ensureWorker().then((w) => {
      if (cancelled) return;
      if (!w) return callbacks.onError(Object.assign(new Error('离线语音引擎不可用'), { code: 'local-tts-unavailable' }));
      activeW = w; clearIdle(w);
      const id = ++w.seq; activeId = id;
      const job = { id, timer: null, onChunk: callbacks.onChunk, onEnd: callbacks.onEnd, onError: callbacks.onError };
      w.jobs.set(id, job); w.bumpTimer(job);
      try { w.proc.stdin.write(JSON.stringify({ type: 'synth', id, text, speed, sid: 0 }) + '\n'); }
      catch (e) { w.jobs.delete(id); clearTimeout(job.timer); callbacks.onError(e); scheduleIdle(w); }
    }).catch((e) => { if (!cancelled) callbacks.onError(e); });

    return () => {
      if (cancelled) return;
      cancelled = true;
      const j = activeW?.jobs.get(activeId);
      if (!j) return;
      activeW.jobs.delete(activeId); clearTimeout(j.timer);
      sendLine(activeW, { type: 'cancel', id: activeId }); scheduleIdle(activeW);
    };
  }

  return { isAvailable, ensureWorker, resetWorker, resetFailures, dispatchJob };
}

module.exports = { createLocalTts, LOCAL_TTS_WORKER_SCRIPT };
