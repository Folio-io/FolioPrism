/* ==========================================================================
   FolioPrism（棱阅）—— WebAudio 流式 MP3 解帧与低延迟语音播放器
   ========================================================================== */

let sharedAudioCtx = null;

export function getSharedAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx || typeof fetch !== 'function' || typeof ReadableStream === 'undefined') return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    try { sharedAudioCtx = new Ctx(); } catch (_) { return null; }
  }
  return sharedAudioCtx;
}

const MPEG1_BR = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_BR = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG_SR = { 3: [44100, 48000, 32000, 0], 2: [22050, 24000, 16000, 0], 0: [11025, 12000, 8000, 0] };

export function mp3FrameInfo(bytes, pos) {
  if (pos + 4 > bytes.length || bytes[pos] !== 0xff || (bytes[pos + 1] & 0xe0) !== 0xe0) return null;
  const ver = (bytes[pos + 1] >> 3) & 3, layer = (bytes[pos + 1] >> 1) & 3;
  if (ver === 1 || layer !== 1) return null;
  const brIdx = (bytes[pos + 2] >> 4) & 0x0f, srIdx = (bytes[pos + 2] >> 2) & 3, pad = (bytes[pos + 2] >> 1) & 1;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const bitrate = (ver === 3 ? MPEG1_BR[brIdx] : MPEG2_BR[brIdx]) * 1000, sr = MPEG_SR[ver][srIdx];
  if (!bitrate || !sr) return null;
  const size = Math.floor(((ver === 3 ? 144 : 72) * bitrate) / sr) + pad;
  return size < 4 ? null : { size, durationSec: (ver === 3 ? 1152 : 576) / sr };
}

export function extractMp3Frames(bytes, isFinal, checkId3) {
  let pos = 0;
  if (checkId3 && bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    pos = 10 + (((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f));
    if (pos > bytes.length) return { frames: [], consumedEnd: 0, skippedId3: false };
  }
  const startAfterId3 = pos, frames = [];
  while (pos + 4 <= bytes.length) {
    const info = mp3FrameInfo(bytes, pos);
    if (!info) { pos++; continue; }
    const end = pos + info.size;
    if (end > bytes.length) break;
    if (!isFinal) {
      if (end + 4 > bytes.length) break;
      if (!mp3FrameInfo(bytes, end)) { pos++; continue; }
    }
    frames.push({ start: pos, end, durationSec: info.durationSec });
    pos = end;
  }
  return { frames, consumedEnd: pos, skippedId3: checkId3 && startAfterId3 > 0 };
}

export function appendUint8(a, b) {
  if (!a?.length) return b;
  if (!b?.length) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function concatChunks(chunks, totalLen) {
  if (chunks.length <= 1) return chunks[0] || new Uint8Array(0);
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

const isRiffWave = (b) => b.length >= 12 &&
  b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
  b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45;

export function createWebAudioTtsPlayer(ctx, url, handlers = {}) {
  const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let stopped = false, paused = false, startedPlaying = false, streamDone = false;
  let decodingCount = 0, hasDecodedAny = false, currentRate = 1, nextStartTime = 0;
  let activeError = null, decodeChain = Promise.resolve();
  const scheduled = [], pendingSegments = [];

  const removeEntry = (e) => { const i = scheduled.indexOf(e); if (i >= 0) scheduled.splice(i, 1); };
  const stopNode = (src) => { for (const fn of [() => { src.onended = null; }, () => src.stop(), () => src.disconnect()]) try { fn(); } catch (_) {} };
  const cleanupSources = () => { while (scheduled.length) stopNode(scheduled.pop().src); pendingSegments.length = 0; };
  const resumeCtx = () => (ctx.state === 'suspended' ? Promise.resolve(ctx.resume()).catch(() => {}) : Promise.resolve());
  const failWith = (e, fatal) => {
    activeError = e; stopped = true;
    try { abortCtrl?.abort(); } catch (_) {}
    cleanupSources();
    (fatal ? handlers.onFatal : handlers.onFallback)?.(e);
  };
  const checkFinished = () => {
    if (!stopped && !paused && streamDone && !decodingCount && !pendingSegments.length && !scheduled.length && hasDecodedAny) {
      stopped = true;
      handlers.onEnded?.();
    }
  };
  const startSource = (buffer, offset, dur, when, onErr) => {
    const src = ctx.createBufferSource();
    src.buffer = buffer; src.playbackRate.value = currentRate; src.connect(ctx.destination);
    const entry = { src, when, rateChangedAt: when, playedBuf: 0, offset, dur, buffer, rate: currentRate };
    scheduled.push(entry);
    src.onended = () => { removeEntry(entry); checkFinished(); };
    try { src.start(when, offset, dur); return true; }
    catch (e) { removeEntry(entry); onErr?.(e); return false; }
  };
  const scheduleSegment = async (seg) => {
    if (stopped) return;
    if (paused) { pendingSegments.push(seg); return; }
    await resumeCtx();
    if (stopped || paused) { if (!stopped && paused) pendingSegments.push(seg); return; }
    const when = Math.max(ctx.currentTime + 0.005, nextStartTime);
    nextStartTime = when + seg.playDurSec / currentRate;
    const ok = startSource(seg.buffer, seg.skipSec, seg.playDurSec, when, (e) => { if (!startedPlaying && !stopped) failWith(e, false); });
    if (ok && !startedPlaying) { startedPlaying = true; handlers.onPlaying?.(); }
  };
  const enqueueDecode = (input, skipSec, isWhole) => {
    decodingCount++;
    decodeChain = decodeChain.then(async () => {
      if (stopped) return;
      try {
        const ab = input instanceof ArrayBuffer ? input : input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
        const audioBuf = await ctx.decodeAudioData(ab);
        if (stopped) return;
        if (isWhole && audioBuf?.duration > 0) handlers.onDecoded?.(audioBuf);
        const playDurSec = Math.max(0, audioBuf.duration - skipSec);
        if (playDurSec > 0) { hasDecodedAny = true; await scheduleSegment({ buffer: audioBuf, skipSec, playDurSec }); }
      } catch (e) {
        if (!stopped && !startedPlaying) failWith(e, false);
      } finally { decodingCount--; checkFinished(); }
    });
  };
  const applyRate = (newRate) => {
    const clamped = Math.min(4, Math.max(0.25, Number(newRate) || 1));
    if (clamped === currentRate) return;
    currentRate = clamped;
    if (stopped || !scheduled.length) return;
    const now = ctx.currentTime, future = [];
    let cursor = now + 0.005;
    for (const it of scheduled) {
      if (it.when <= now) {
        if (now > it.rateChangedAt) { it.playedBuf += (now - it.rateChangedAt) * it.rate; it.rateChangedAt = now; }
        try { it.src.playbackRate.value = clamped; } catch (_) {}
        it.rate = clamped;
        cursor = Math.max(cursor, now + Math.max(0, it.dur - it.playedBuf) / clamped);
      } else future.push(it);
    }
    for (const it of future) { removeEntry(it); stopNode(it.src); }
    nextStartTime = cursor;
    for (const it of future) { const when = nextStartTime; nextStartTime = when + it.dur / clamped; startSource(it.buffer, it.offset, it.dur, when); }
  };

  const player = {
    src: url, currentSrc: url,
    get paused() { return paused; },
    get error() { return activeError; },
    get playbackRate() { return currentRate; },
    set playbackRate(v) { applyRate(v); },
    play: async () => {
      if (stopped) return;
      paused = false; await resumeCtx();
      while (pendingSegments.length && !stopped && !paused) await scheduleSegment(pendingSegments.shift());
      checkFinished();
    },
    pause: () => { if (!stopped) { paused = true; if (ctx.state === 'running') try { ctx.suspend(); } catch (_) {} } },
    removeAttribute: (attr) => {
      if (attr !== 'src') return;
      stopped = paused = true;
      try { abortCtrl?.abort(); } catch (_) {}
      cleanupSources(); resumeCtx();
    },
    load: () => {},
  };

  if (handlers.buffer) {
    streamDone = hasDecodedAny = true;
    Promise.resolve().then(() => {
      if (stopped) return;
      const dur = handlers.buffer.duration || 0;
      if (dur > 0) scheduleSegment({ buffer: handlers.buffer, skipSec: 0, playDurSec: dur });
      else failWith(new Error('Empty decoded audio'), false);
    });
    return player;
  }

  (async () => {
    let resp;
    try { resp = await fetch(url, abortCtrl ? { signal: abortCtrl.signal } : undefined); }
    catch (e) { if (!stopped && e?.name !== 'AbortError') failWith(e, false); return; }
    if (stopped) return;
    if (!resp.ok || (!resp.body && typeof resp.arrayBuffer !== 'function')) return failWith(new Error('HTTP ' + resp.status), true);

    const getHdr = (k) => resp.headers?.get?.(k) || '';
    let isWav = /audio\/(x-)?wav/i.test(getHdr('content-type'));
    const isWhole = isWav || Boolean(getHdr('x-tts-cache')) || getHdr('server-timing').includes('cache-hit');

    try {
      if (isWhole && typeof resp.arrayBuffer === 'function') {
        const ab = await resp.arrayBuffer();
        if (!stopped && ab?.byteLength) enqueueDecode(ab, 0, true);
      } else if (resp.body) {
        const reader = resp.body.getReader();
        let chunks = [], pendingLen = 0, sinceScan = 0;
        let overlapBytes = new Uint8Array(0), overlapSec = 0, firstBatch = true, checkId3 = true;
        while (!stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          chunks.push(value); pendingLen += value.byteLength; sinceScan += value.byteLength;
          if (isWhole || isWav) continue;
          if (firstBatch && pendingLen >= 12) {
            const head = concatChunks(chunks, pendingLen);
            chunks = [head];
            if (isRiffWave(head)) { isWav = true; continue; }
          }
          if (!firstBatch && (pendingLen < 1536 || sinceScan < 512)) continue;
          const pending = concatChunks(chunks, pendingLen); sinceScan = 0;
          const parsed = extractMp3Frames(pending, false, checkId3);
          if (parsed.skippedId3) checkId3 = false;
          const frames = parsed.frames;
          if (frames.length < (firstBatch ? 2 : 20)) { chunks = [pending]; continue; }
          const tailStart = frames[frames.length - Math.min(2, frames.length)].start;
          const nextOverlap = pending.slice(tailStart, parsed.consumedEnd);
          const nextOverlapSec = frames.slice(-2).reduce((s, f) => s + f.durationSec, 0);
          enqueueDecode(appendUint8(overlapBytes, pending.slice(frames[0].start, parsed.consumedEnd)), overlapSec, false);
          overlapBytes = nextOverlap; overlapSec = nextOverlapSec;
          const rem = pending.slice(parsed.consumedEnd);
          chunks = rem.length ? [rem] : []; pendingLen = rem.length;
          checkId3 = firstBatch = false;
        }
        if (!stopped && pendingLen) {
          const pending = concatChunks(chunks, pendingLen);
          if (isWhole || isWav) enqueueDecode(pending, 0, true);
          else {
            const parsed = extractMp3Frames(pending, true, checkId3);
            if (parsed.frames.length) {
              const slice = pending.slice(parsed.frames[0].start, parsed.consumedEnd);
              enqueueDecode(appendUint8(overlapBytes, slice), overlapSec, firstBatch && !overlapBytes.length);
            } else if (!hasDecodedAny) enqueueDecode(pending, 0, firstBatch && !overlapBytes.length);
          }
        }
      }
    } catch (e) {
      if (!stopped && e?.name !== 'AbortError') failWith(e, startedPlaying);
      return;
    }

    streamDone = true;
    await decodeChain;
    if (!stopped && !hasDecodedAny) return failWith(new Error('Empty decoded audio'), false);
    checkFinished();
  })();

  return player;
}
