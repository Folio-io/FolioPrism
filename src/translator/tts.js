'use strict';

/**
 * 语音朗读（Edge TTS）：常驻 Python Worker 守护、CLI 流式回退与音频缓存落盘
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createTtsWorkerPool, TTS_WORKER_SCRIPT } = require('./tts_worker');

const TTS_VOICE_RE = /^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/;
const LATIN_LANGS = new Set(['en', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'pl', 'tr', 'vi', 'id']);

function createTts({ configStore, runtime, localTts }) {
  const { TTS_CACHE_DIR, LANGS, baseLang, detectScriptLang, ensureDir } = configStore;
  const { findEdgeTts, findEdgeTtsPython, findLocalTtsModelDir } = runtime;
  const {
    ensureTtsWorker,
    warmTtsWorker,
    resetTtsWorker,
    resetWorkerFailures,
    dispatchWorkerJob,
    spawnCliStreamJob,
  } = createTtsWorkerPool({ runtime });

  const ttsPending = new Map();
  let ttsCacheDirEnsured = false;
  let ttsTmpSeq = 0;

  function ensureTtsCacheDir() {
    if (ttsCacheDirEnsured) return;
    ensureDir(TTS_CACHE_DIR);
    ttsCacheDirEnsured = true;
  }

  function pickVoice(text, voice, langHint) {
    const cfg = configStore.getConfig();
    if (voice && TTS_VOICE_RE.test(voice)) return voice;
    let lang = detectScriptLang(text);
    if (lang === 'zh' && /^zh-TW/i.test(langHint || '')) lang = 'zh-TW';
    if (!lang) {
      const b = baseLang(langHint);
      lang = LATIN_LANGS.has(b) ? b : 'en';
    }
    if (lang === 'en') return cfg.tts.voiceEn || LANGS.en.voice;
    if (lang === 'zh') return cfg.tts.voiceZh || LANGS['zh-CN'].voice;
    const info = LANGS[lang] || LANGS[baseLang(lang)];
    return (info && info.voice) || cfg.tts.voiceEn || LANGS.en.voice;
  }

  function buildLocalCacheTarget(q, rate) {
    const modelDir = (typeof findLocalTtsModelDir === 'function' ? findLocalTtsModelDir() : '') || 'default';
    const localKey =
      'local-' +
      crypto
        .createHash('sha1')
        .update(['local', path.basename(modelDir), rate, q].join('|'))
        .digest('hex')
        .slice(0, 20);
    return {
      key: localKey,
      out: path.join(TTS_CACHE_DIR, localKey + '.wav'),
      voice: 'local-matcha-zh-en',
      contentType: 'audio/wav',
    };
  }

  function parseTtsParams(text, opts) {
    const cfg = configStore.getConfig();
    const q = String(text || '').replace(/\s+/g, ' ').trim();
    if (!q) throw Object.assign(new Error('没有要朗读的文字'), { code: 'bad-request' });
    if (q.length > 1200) {
      throw Object.assign(new Error('一次最多朗读 1200 个字符'), { code: 'bad-request' });
    }
    const o = opts || {};
    const rawMode = o.engine || (cfg.tts && cfg.tts.engine) || 'auto';
    const mode = rawMode === 'edge' || rawMode === 'local' ? rawMode : 'auto';
    const voice = pickVoice(q, o.voice, o.lang);
    let rate = parseInt(o.rate != null ? o.rate : cfg.tts.rate, 10);
    if (!Number.isFinite(rate)) rate = 0;
    rate = Math.max(-50, Math.min(100, rate));
    const rateStr = (rate >= 0 ? '+' : '') + rate + '%';
    const edgeKey = crypto
      .createHash('sha1')
      .update([voice, rate, q].join('|'))
      .digest('hex')
      .slice(0, 24);
    const edgeOut = path.join(TTS_CACHE_DIR, edgeKey + '.mp3');
    const localTarget = buildLocalCacheTarget(q, rate);

    const hasEdge = Boolean(findEdgeTts() || findEdgeTtsPython());
    const hasLocal = Boolean(localTts && typeof localTts.isAvailable === 'function' && localTts.isAvailable());
    const useLocalPrimary = mode === 'local' || (mode === 'auto' && !hasEdge && hasLocal);

    if (useLocalPrimary) {
      return {
        q,
        mode,
        engine: 'local',
        contentType: localTarget.contentType,
        voice: localTarget.voice,
        rate,
        rateStr,
        key: localTarget.key,
        out: localTarget.out,
        localTarget,
        hasEdge,
        hasLocal,
        allowLocalFallback: false,
      };
    }
    return {
      q,
      mode,
      engine: 'edge',
      contentType: 'audio/mpeg',
      voice,
      rate,
      rateStr,
      key: edgeKey,
      out: edgeOut,
      localTarget,
      hasEdge,
      hasLocal,
      allowLocalFallback: mode === 'auto' && hasLocal,
    };
  }

  function createTtsStreamJob(params) {
    const { key, q, voice, rate, rateStr, out, engine, contentType, localTarget, allowLocalFallback } = params;
    ensureTtsCacheDir();
    const mkTmpPath = (k, ext) => path.join(TTS_CACHE_DIR, k + '.' + process.pid + '.' + (++ttsTmpSeq) + '.tmp' + ext);
    let activeOut = out;
    let tmpPath = mkTmpPath(key, engine === 'local' ? '.wav' : '.mp3');

    let resolveFile;
    let rejectFile;
    const filePromise = new Promise((resolve, reject) => {
      resolveFile = resolve;
      rejectFile = reject;
    });
    // 防止流式调用方不直接 await filePromise 时触发 unhandledRejection
    filePromise.catch(() => {});

    let ws = null;
    let cacheWriteFailed = false;
    let wsError = null;
    let localFallbackTried = false;

    const openTmpStream = () => {
      if (ws || cacheWriteFailed) return;
      try {
        ws = fs.createWriteStream(tmpPath);
        ws.on('error', (e) => {
          cacheWriteFailed = true;
          wsError = e;
        });
      } catch (e) {
        cacheWriteFailed = true;
        wsError = e;
      }
    };

    const cleanupTmp = async () => {
      if (ws) {
        const stream = ws;
        ws = null;
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(finish, 500);
          if (t.unref) t.unref();
          stream.once('close', finish);
          stream.once('error', finish);
          try { stream.destroy(); } catch (_) { finish(); }
        });
      }
      try { await fs.promises.unlink(tmpPath); } catch (_) {}
    };

    const commitTmp = async () => {
      if (cacheWriteFailed || !ws) {
        await cleanupTmp();
        if (wsError) throw wsError;
        throw new Error('缓存写入失败');
      }
      await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.end(resolve);
      });
      ws = null;
      try {
        await fs.promises.rename(tmpPath, activeOut);
      } catch (_) {
        // 某些 Windows 环境下 rename 可能报 EXDEV/EPERM，退回 copyFile
        await fs.promises.copyFile(tmpPath, activeOut);
        try { await fs.promises.unlink(tmpPath); } catch (_) {}
      }
      return activeOut;
    };

    const job = {
      key,
      engine: engine || 'edge',
      contentType: contentType || 'audio/mpeg',
      voice,
      rate,
      chunks: [],
      totalBytes: 0,
      done: false,
      error: null,
      cancelled: false,
      subscribers: new Set(),
      waiters: 0,
      cancelUpstream: null,
      filePromise,
    };

    const failJob = (err) => {
      if (job.cancelled || job.done || job.error) return;
      job.error = err;
      ttsPending.delete(key);
      cleanupTmp();
      for (const sub of Array.from(job.subscribers)) {
        try { sub.onError(err); } catch (_) {}
      }
      job.subscribers.clear();
      rejectFile(err);
    };

    const emitChunk = (buf) => {
      if (job.cancelled || job.done || job.error || !buf || !buf.length) return;
      job.chunks.push(buf);
      job.totalBytes += buf.length;
      openTmpStream();
      if (ws && !cacheWriteFailed) {
        try { ws.write(buf); } catch (_) { cacheWriteFailed = true; }
      }
      const meta = { engine: job.engine, contentType: job.contentType, voice: job.voice };
      for (const sub of Array.from(job.subscribers)) {
        try { sub.onChunk(buf, meta); } catch (_) {}
      }
    };

    const finishJob = () => {
      if (job.cancelled || job.done || job.error) return;
      if (job.totalBytes <= 0) {
        handleUpstreamError(new Error('没有生成音频'));
        return;
      }
      job.done = true;
      for (const sub of Array.from(job.subscribers)) {
        try { sub.onEnd(); } catch (_) {}
      }
      job.subscribers.clear();
      if (job.totalBytes > 100) {
        commitTmp()
          .then((savedPath) => {
            ttsPending.delete(key);
            resolveFile(savedPath);
          })
          .catch((e) => {
            ttsPending.delete(key);
            cleanupTmp();
            rejectFile(e);
          });
      } else {
        ttsPending.delete(key);
        cleanupTmp();
        rejectFile(new Error('音频过短'));
      }
    };

    const startLocalFallback = () => {
      localFallbackTried = true;
      job.engine = 'local';
      job.contentType = localTarget.contentType;
      job.voice = localTarget.voice;
      activeOut = localTarget.out;
      tmpPath = mkTmpPath(localTarget.key, '.wav');
      fs.promises
        .readFile(localTarget.out)
        .then((buf) => {
          if (job.cancelled || job.done || job.error) return;
          if (buf && buf.length > 100) {
            emitChunk(buf);
            job.done = true;
            for (const sub of Array.from(job.subscribers)) {
              try { sub.onEnd(); } catch (_) {}
            }
            job.subscribers.clear();
            ttsPending.delete(key);
            cleanupTmp();
            resolveFile(localTarget.out);
            return;
          }
          job.cancelUpstream = localTts.dispatchJob({ text: q, rate }, localCallbacks);
        })
        .catch(() => {
          if (job.cancelled || job.done || job.error) return;
          job.cancelUpstream = localTts.dispatchJob({ text: q, rate }, localCallbacks);
        });
    };

    const handleUpstreamError = (err) => {
      if (job.cancelled || job.done || job.error) return;
      if (
        allowLocalFallback &&
        !localFallbackTried &&
        job.totalBytes === 0 &&
        localTts &&
        localTts.isAvailable()
      ) {
        startLocalFallback();
        return;
      }
      failJob(err);
    };

    const callbacks = {
      onChunk: emitChunk,
      onEnd: finishJob,
      onError: handleUpstreamError,
    };

    const localCallbacks = {
      onChunk: emitChunk,
      onEnd: finishJob,
      onError: failJob,
    };

    job.subscribe = (handlers) => {
      const h = handlers || {};
      const sub = {
        onChunk: typeof h.onChunk === 'function' ? h.onChunk : () => {},
        onEnd: typeof h.onEnd === 'function' ? h.onEnd : () => {},
        onError: typeof h.onError === 'function' ? h.onError : () => {},
      };
      const meta = { engine: job.engine, contentType: job.contentType, voice: job.voice };
      for (const c of job.chunks) sub.onChunk(c, meta);
      if (job.done) {
        sub.onEnd();
        return () => {};
      }
      if (job.error) {
        sub.onError(job.error);
        return () => {};
      }
      job.subscribers.add(sub);
      return () => {
        job.subscribers.delete(sub);
        if (
          job.subscribers.size === 0 &&
          job.waiters === 0 &&
          !job.done &&
          !job.error &&
          !job.cancelled
        ) {
          job.cancelled = true;
          ttsPending.delete(key);
          if (job.cancelUpstream) {
            try { job.cancelUpstream(); } catch (_) {}
          }
          cleanupTmp();
          rejectFile(Object.assign(new Error('已取消'), { code: 'cancelled' }));
        }
      };
    };

    if (job.engine === 'local') {
      if (!localTts || !localTts.isAvailable()) {
        failJob(Object.assign(new Error('离线语音引擎尚未安装'), { code: 'tts-missing' }));
      } else {
        job.cancelUpstream = localTts.dispatchJob({ text: q, rate }, localCallbacks);
      }
      return job;
    }

    // 启动上游合成：优先复用常驻 Python worker，不可用时自动退回 CLI 流式输出；auto 模式下失败则透明切到本地离线引擎
    ensureTtsWorker()
      .then((worker) => {
        if (job.cancelled || job.done || job.error) return;
        if (worker) {
          try {
            job.cancelUpstream = dispatchWorkerJob(worker, { text: q, voice, rateStr }, callbacks);
            return;
          } catch (_) {
            /* worker stdin 不可写时落到 CLI 兜底 */
          }
        }
        const exe = findEdgeTts();
        if (!exe) {
          handleUpstreamError(Object.assign(new Error('语音引擎尚未安装'), { code: 'tts-missing' }));
          return;
        }
        job.cancelUpstream = spawnCliStreamJob(exe, { text: q, voice, rate }, callbacks);
      })
      .catch((e) => handleUpstreamError(e));

    return job;
  }

  async function acquireTtsJob(text, opts) {
    const params = parseTtsParams(text, opts);
    const { key, out, voice, rate, engine, contentType, mode, hasEdge, hasLocal } = params;
    try {
      const st = await fs.promises.stat(out);
      if (st.isFile() && st.size > 100) {
        return { hit: true, file: out, voice, rate, key, engine, contentType };
      }
    } catch (_) {
      /* 还没缓存 */
    }

    let job = ttsPending.get(key);
    if (!job) {
      if (engine === 'local' && !hasLocal) {
        throw Object.assign(
          new Error('离线语音引擎尚未安装，请在「翻译设置」里点击安装离线语音引擎'),
          { code: 'tts-missing' }
        );
      }
      if (engine === 'edge' && !hasEdge && !(mode === 'auto' && hasLocal)) {
        throw Object.assign(new Error('语音引擎尚未安装'), { code: 'tts-missing' });
      }
      job = createTtsStreamJob(params);
      ttsPending.set(key, job);
    }
    return { hit: false, job, rate, key };
  }

  /**
   * 流式语音合成：缓存命中时直接返回文件路径；未命中时返回可订阅的实时流，并在后台落盘缓存。
   */
  async function streamSpeech(text, opts) {
    const res = await acquireTtsJob(text, opts);
    if (res.hit) return res;
    const { job, rate, key } = res;
    return {
      hit: false,
      voice: job.voice,
      rate,
      key,
      engine: job.engine,
      contentType: job.contentType,
      getMeta: () => ({ engine: job.engine, contentType: job.contentType, voice: job.voice }),
      subscribe: (handlers) => job.subscribe(handlers),
      filePromise: job.filePromise,
    };
  }

  /**
   * 合成一段语音，返回本地 mp3 或 wav 路径。相同文字/音色/语速直接命中缓存。
   * @param {string} text
   * @param {{voice?:string, rate?:number|string, engine?:string}} [opts]
   */
  async function synthesizeSpeech(text, opts) {
    const res = await acquireTtsJob(text, opts);
    if (res.hit) return res.file;
    const { job } = res;
    job.waiters++;
    try {
      return await job.filePromise;
    } finally {
      job.waiters--;
    }
  }

  return {
    warmTtsWorker,
    resetTtsWorker,
    resetWorkerFailures,
    pickVoice,
    streamSpeech,
    synthesizeSpeech,
  };
}

module.exports = {
  createTts,
  TTS_WORKER_SCRIPT,
};
