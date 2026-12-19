'use strict';

/** 语音朗读（原生 Edge TTS + 本地离线回退）：20MB RAM LRU、原子落盘与 60s 离线熔断 */

const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createTtsWorkerPool, TTS_WORKER_SCRIPT } = require('./tts_worker');

const TTS_VOICE_RE = /^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/;
const LATIN_LANGS = new Set(['en', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'pl', 'tr', 'vi', 'id']);
const RAM_CACHE_MAX_BYTES = 20 * 1024 * 1024;
const OFFLINE_COOLDOWN_MS = 60_000;
const NET_ERR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'WS_TIMEOUT', 'WS_CLOSED', 'tts-missing']);
const sha1Hex = (parts, len) => crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, len);
const isEdgeNetErr = (err) => Boolean(err && err.code !== 'NoAudioReceived' && (
  NET_ERR_CODES.has(String(err.code || '')) || /connect|timeout|network|unreachable|socket|refused|dns|enotfound|econn|ws http|exit|退出/i.test(String(err.message || ''))
));

function fixWavHeader(buf) {
  if (buf.length >= 44 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.readUInt32LE(4) === 0xffffffff) {
    buf.writeUInt32LE(buf.length - 8, 4); buf.writeUInt32LE(buf.length - 44, 40);
  }
  return buf;
}

function createTts({ configStore, runtime, localTts }) {
  const { TTS_CACHE_DIR, LANGS, baseLang, detectScriptLang, ensureDir } = configStore;
  const { findEdgeTts, findLocalTtsModelDir } = runtime;
  const pool = createTtsWorkerPool({ runtime });
  const ttsPending = new Map(), ramCache = new Map();
  let ramBytes = 0, cacheDirReady = false, tmpSeq = 0, edgeOfflineUntil = 0;

  const ramGet = (k) => { const h = ramCache.get(k); if (!h) return null; ramCache.delete(k); ramCache.set(k, h); return h; };
  function ramSet(k, entry) {
    if (!entry?.buffer || entry.buffer.length <= 100 || entry.buffer.length > RAM_CACHE_MAX_BYTES) return;
    const prev = ramCache.get(k);
    if (prev) { ramBytes -= prev.buffer.length; ramCache.delete(k); }
    while (ramBytes + entry.buffer.length > RAM_CACHE_MAX_BYTES && ramCache.size) {
      const [ok, ov] = ramCache.entries().next().value;
      ramCache.delete(ok); ramBytes -= ov.buffer.length;
    }
    ramCache.set(k, entry); ramBytes += entry.buffer.length;
  }

  async function writeCacheAtomic(outPath, buf) {
    if (!cacheDirReady) { ensureDir(TTS_CACHE_DIR); cacheDirReady = true; }
    const tmp = `${outPath}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      await fs.promises.writeFile(tmp, buf);
      try { await fs.promises.rename(tmp, outPath); }
      catch (_) { await fs.promises.copyFile(tmp, outPath); await fs.promises.unlink(tmp).catch(() => {}); }
      return outPath;
    } catch (e) { await fs.promises.unlink(tmp).catch(() => {}); throw e; }
  }

  function pickVoice(text, voice, langHint) {
    const cfg = configStore.getConfig();
    if (voice && TTS_VOICE_RE.test(voice)) return voice;
    let lang = detectScriptLang(text);
    if (lang === 'zh' && /^zh-TW/i.test(langHint || '')) lang = 'zh-TW';
    if (!lang) { const b = baseLang(langHint); lang = LATIN_LANGS.has(b) ? b : 'en'; }
    if (lang === 'en') return cfg.tts.voiceEn || LANGS.en.voice;
    if (lang === 'zh') return cfg.tts.voiceZh || LANGS['zh-CN'].voice;
    return (LANGS[lang] || LANGS[baseLang(lang)])?.voice || cfg.tts.voiceEn || LANGS.en.voice;
  }

  function parseTtsParams(text, opts = {}) {
    const cfg = configStore.getConfig(), q = String(text || '').replace(/\s+/g, ' ').trim();
    if (!q) throw Object.assign(new Error('没有要朗读的文字'), { code: 'bad-request' });
    if (q.length > 1200) throw Object.assign(new Error('一次最多朗读 1200 个字符'), { code: 'bad-request' });
    const raw = opts.engine || cfg.tts?.engine || 'auto', mode = raw === 'edge' || raw === 'local' ? raw : 'auto';
    const voice = pickVoice(q, opts.voice, opts.lang);
    const pr = parseInt(opts.rate != null ? opts.rate : cfg.tts.rate, 10);
    const rate = Number.isFinite(pr) ? Math.max(-50, Math.min(100, pr)) : 0;
    const edgeKey = sha1Hex([voice, rate, q], 24);
    const modelDir = (typeof findLocalTtsModelDir === 'function' && findLocalTtsModelDir()) || 'default';
    const localKey = 'local-' + sha1Hex(['local', path.basename(modelDir), rate, q], 20);
    const localTarget = { key: localKey, out: path.join(TTS_CACHE_DIR, localKey + '.wav'), voice: 'local-matcha-zh-en', contentType: 'audio/wav' };
    const nativeOk = process.env.FOLIOPRISM_DISABLE_NATIVE_EDGE !== '1' && process.env.FOLIOPRISM_DISABLE_NATIVE_TTS !== '1';
    const hasEdge = nativeOk || Boolean(findEdgeTts());
    const hasLocal = Boolean(localTts?.isAvailable?.());
    const useLocal = mode === 'local' || (mode === 'auto' && hasLocal && (!hasEdge || edgeOfflineUntil > Date.now()));
    return {
      q, mode, rate, rateStr: `${rate >= 0 ? '+' : ''}${rate}%`, localTarget, hasEdge, hasLocal,
      engine: useLocal ? 'local' : 'edge', contentType: useLocal ? localTarget.contentType : 'audio/mpeg',
      voice: useLocal ? localTarget.voice : voice, key: useLocal ? localTarget.key : edgeKey,
      out: useLocal ? localTarget.out : path.join(TTS_CACHE_DIR, edgeKey + '.mp3'),
      allowLocalFallback: !useLocal && mode === 'auto' && hasLocal,
    };
  }

  function createTtsStreamJob(params) {
    const { key, q, voice, rate, rateStr, out, engine, contentType, localTarget, allowLocalFallback } = params;
    let activeKey = key, activeOut = out, localTried = false, resolveFile, rejectFile;
    const filePromise = new Promise((res, rej) => { resolveFile = res; rejectFile = rej; });
    filePromise.catch(() => {});
    const job = { key, engine, contentType, voice, rate, chunks: [], totalBytes: 0, done: false, error: null, cancelled: false, subscribers: new Set(), cancelUpstream: null, filePromise };
    const isActive = () => !job.cancelled && !job.done && !job.error;
    const metaOf = () => ({ engine: job.engine, contentType: job.contentType, voice: job.voice });
    const entryOf = (buffer) => ({ buffer, file: activeOut, voice: job.voice, rate, key: activeKey, engine: job.engine, contentType: job.contentType });
    const notify = (fn) => { for (const s of [...job.subscribers]) { try { fn(s); } catch (_) {} } };

    const failJob = (err) => {
      if (!isActive()) return;
      job.error = err; ttsPending.delete(key);
      notify((s) => s.onError(err)); job.subscribers.clear(); rejectFile(err);
    };
    const emitChunk = (buf) => {
      if (!isActive() || !buf?.length) return;
      if (job.engine === 'edge' && job.totalBytes === 0) edgeOfflineUntil = 0;
      job.chunks.push(buf); job.totalBytes += buf.length;
      const m = metaOf(); notify((s) => s.onChunk(buf, m));
    };
    const completeCached = (buf) => {
      job.chunks.push(buf); job.totalBytes += buf.length; job.done = true; ttsPending.delete(key);
      const m = metaOf(); notify((s) => { s.onChunk(buf, m); s.onEnd(); }); job.subscribers.clear(); resolveFile(activeOut);
    };
    const finishJob = () => {
      if (!isActive()) return;
      if (job.totalBytes <= 0) return onEdgeError(new Error('没有生成音频'));
      job.done = true;
      const fullBuf = job.chunks.length === 1 ? job.chunks[0] : Buffer.concat(job.chunks, job.totalBytes);
      if (job.contentType === 'audio/wav') fixWavHeader(fullBuf);
      if (fullBuf.length > 100) ramSet(activeKey, entryOf(fullBuf));
      ttsPending.delete(key); notify((s) => s.onEnd()); job.subscribers.clear();
      if (fullBuf.length > 100) writeCacheAtomic(activeOut, fullBuf).then(resolveFile, rejectFile);
      else rejectFile(new Error('音频过短'));
    };

    const localCb = { onChunk: emitChunk, onEnd: finishJob, onError: failJob };
    const startLocal = () => { job.cancelUpstream = localTts.dispatchJob({ text: q, rate }, localCb); };
    const startLocalFallback = () => {
      localTried = true;
      Object.assign(job, { engine: 'local', contentType: localTarget.contentType, voice: localTarget.voice });
      activeKey = localTarget.key; activeOut = localTarget.out;
      const ramHit = ramGet(localTarget.key);
      if (ramHit) return completeCached(ramHit.buffer);
      fs.promises.readFile(localTarget.out).then((buf) => {
        if (!isActive()) return;
        if (buf?.length > 100) { ramSet(localTarget.key, entryOf(buf)); return completeCached(buf); }
        startLocal();
      }).catch(() => { if (isActive()) startLocal(); });
    };
    const onEdgeError = (err) => {
      if (!isActive()) return;
      if (allowLocalFallback && !localTried && job.totalBytes === 0 && localTts?.isAvailable?.()) {
        if (isEdgeNetErr(err)) edgeOfflineUntil = Date.now() + OFFLINE_COOLDOWN_MS;
        return startLocalFallback();
      }
      failJob(err);
    };
    const edgeCb = { onChunk: emitChunk, onEnd: finishJob, onError: onEdgeError };

    job.subscribe = (h = {}) => {
      const sub = { onChunk: h.onChunk || (() => {}), onEnd: h.onEnd || (() => {}), onError: h.onError || (() => {}) };
      const m = metaOf();
      for (const c of job.chunks) sub.onChunk(c, m);
      if (job.done) { sub.onEnd(); return () => {}; }
      if (job.error) { sub.onError(job.error); return () => {}; }
      job.subscribers.add(sub);
      return () => {
        job.subscribers.delete(sub);
        if (job.subscribers.size === 0 && isActive()) {
          job.cancelled = true; ttsPending.delete(key);
          try { job.cancelUpstream?.(); } catch (_) {}
          rejectFile(Object.assign(new Error('已取消'), { code: 'cancelled' }));
        }
      };
    };

    if (job.engine === 'local') {
      if (!localTts?.isAvailable?.()) failJob(Object.assign(new Error('离线语音引擎尚未安装'), { code: 'tts-missing' }));
      else startLocal();
      return job;
    }
    pool.ensureTtsWorker().then((worker) => {
      if (!isActive()) return;
      if (worker) { job.cancelUpstream = pool.dispatchWorkerJob(worker, { text: q, voice, rateStr }, edgeCb); return; }
      const exe = findEdgeTts();
      if (!exe) return onEdgeError(Object.assign(new Error('语音引擎尚未安装'), { code: 'tts-missing' }));
      job.cancelUpstream = pool.spawnCliStreamJob(exe, { text: q, voice, rate }, edgeCb);
    }).catch(onEdgeError);
    return job;
  }

  async function streamSpeech(text, opts) {
    const params = parseTtsParams(text, opts), { key, out, voice, rate, engine, contentType, mode, hasEdge, hasLocal } = params;
    const ramHit = ramGet(key);
    if (ramHit) return { hit: true, ...ramHit };
    try {
      const buf = await fs.promises.readFile(out);
      if (buf.length > 100) {
        const entry = { buffer: buf, file: out, voice, rate, key, engine, contentType };
        if (buf.length <= RAM_CACHE_MAX_BYTES) ramSet(key, entry);
        return { hit: true, ...entry };
      }
    } catch (_) {}
    let job = ttsPending.get(key);
    if (!job) {
      if (engine === 'local' && !hasLocal) throw Object.assign(new Error('离线语音引擎尚未安装，请在「翻译设置」里点击安装离线语音引擎'), { code: 'tts-missing' });
      if (engine === 'edge' && !hasEdge && !(mode === 'auto' && hasLocal)) throw Object.assign(new Error('语音引擎尚未安装'), { code: 'tts-missing' });
      job = createTtsStreamJob(params); ttsPending.set(key, job);
    }
    return { hit: false, voice: job.voice, rate, key, engine: job.engine, contentType: job.contentType, getMeta: () => ({ engine: job.engine, contentType: job.contentType, voice: job.voice }), subscribe: (h) => job.subscribe(h), filePromise: job.filePromise };
  }

  async function synthesizeSpeech(text, opts) { const r = await streamSpeech(text, opts); return r.hit ? r.file : r.filePromise; }

  return {
    warmTtsWorker: pool.warmTtsWorker, resetTtsWorker: pool.resetTtsWorker,
    resetWorkerFailures: () => { edgeOfflineUntil = 0; pool.resetWorkerFailures(); },
    isNativeAvailable: () => process.env.FOLIOPRISM_DISABLE_NATIVE_EDGE !== '1' && process.env.FOLIOPRISM_DISABLE_NATIVE_TTS !== '1',
    pickVoice, streamSpeech, synthesizeSpeech,
  };
}

module.exports = { createTts, TTS_WORKER_SCRIPT };
