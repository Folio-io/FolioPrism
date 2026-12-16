'use strict';

/** 原生 Node Edge TTS WebSocket 引擎（零第三方依赖）与 CLI 流式回退 */

const http = require('node:http'), https = require('node:https'), crypto = require('node:crypto'), cp = require('node:child_process');

const TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_WSS_URL = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_TOKEN}`;
const SEC_MS_GEC_VERSION = '1-130.0.2849.68';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SPEECH_CFG = '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}';
const EDGE_HDRS = {
  Pragma: 'no-cache', 'Cache-Control': 'no-cache', Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  'Accept-Language': 'en-US,en;q=0.9',
};
const hex16 = () => crypto.randomBytes(16).toString('hex');

function generateSecMsGec(nowSec = Date.now() / 1000) {
  const ticks = String(Math.floor((nowSec + 11644473600) / 300) * 300) + '0000000';
  return crypto.createHash('sha256').update(ticks + TRUSTED_TOKEN, 'ascii').digest('hex').toUpperCase();
}

function buildEdgeSsml(text, voice = 'en-US-AriaNeural', rateStr = '+0%') {
  const esc = String(text || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${voice}'><prosody pitch='+0Hz' rate='${rateStr}' volume='+0%'>${esc}</prosody></voice></speak>`;
}

function encodeClientFrame(op, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ''), 'utf8');
  const len = buf.length, h = len < 126 ? 2 : len < 65536 ? 4 : 10, out = Buffer.allocUnsafe(h + 4 + len), mask = crypto.randomBytes(4);
  out[0] = 0x80 | (op & 0x0f);
  if (len < 126) out[1] = 0x80 | len;
  else if (len < 65536) { out[1] = 0x80 | 126; out.writeUInt16BE(len, 2); }
  else { out[1] = 0x80 | 127; out.writeBigUInt64BE(BigInt(len), 2); }
  mask.copy(out, h);
  for (let i = 0; i < len; i++) out[h + 4 + i] = buf[i] ^ mask[i & 3];
  return out;
}

function openRawWebSocket(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr), isTls = u.protocol === 'wss:', wsKey = crypto.randomBytes(16).toString('base64');
    const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    let settled = false;
    const req = (isTls ? https : http).request({
      protocol: isTls ? 'https:' : 'http:', hostname: u.hostname, port: u.port || (isTls ? 443 : 80),
      path: u.pathname + u.search, method: 'GET', agent: false, family: opts.family || undefined,
      headers: { ...opts.headers, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': wsKey },
    });
    const fail = (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } };
    const timer = setTimeout(() => { req.destroy(); fail(Object.assign(new Error('Edge WS connect timeout'), { code: 'ETIMEDOUT' })); }, opts.timeoutMs || 3500);
    timer.unref?.();
    req.on('error', fail);
    req.on('response', (res) => { res.resume(); fail(Object.assign(new Error('WS HTTP ' + res.statusCode), { status: res.statusCode, headers: res.headers })); });
    req.on('upgrade', (res, sock, head) => {
      if (settled || res.headers['sec-websocket-accept'] !== accept) { sock.destroy(); return fail(new Error('Invalid Sec-WebSocket-Accept')); }
      settled = true; clearTimeout(timer); sock.setNoDelay?.(true);
      const queue = [];
      let waiter = null, recvBuf = Buffer.alloc(0), fragOp = 0, fragParts = [];
      const push = (m) => { if (waiter) { const w = waiter; waiter = null; clearTimeout(w.t); w.res(m); } else queue.push(m); };
      const send = (op, d) => { if (!ws.closed && !sock.destroyed && sock.writable) sock.write(encodeClientFrame(op, d)); };
      const ws = {
        socket: sock, peerIp: sock.remoteAddress || '', closed: false, onClose: null, sendText: (s) => send(0x1, s),
        close: (code = 1000) => {
          if (ws.closed) return;
          ws.closed = true;
          try {
            if (!sock.destroyed && sock.writable) {
              sock.end(encodeClientFrame(0x8, Buffer.alloc(0))); sock.unref?.();
              const kt = setTimeout(() => sock.destroy(), 100); kt.unref?.(); sock.once('close', () => clearTimeout(kt));
            } else sock.destroy();
          } catch (_) {}
          push({ type: 'close', code }); ws.onClose?.();
        },
        recv: (ms = 3500) => queue.length ? Promise.resolve(queue.shift()) : ws.closed ? Promise.resolve({ type: 'close', code: 1000 }) : new Promise((resFn, rejFn) => {
          const t = setTimeout(() => { if (waiter?.res === resFn) waiter = null; rejFn(Object.assign(new Error('Edge WS timeout'), { code: 'WS_TIMEOUT' })); }, ms);
          t.unref?.(); waiter = { res: resFn, t };
        }),
      };
      const feed = (chunk) => {
        if (!chunk?.length || ws.closed) return;
        recvBuf = recvBuf.length ? Buffer.concat([recvBuf, chunk]) : chunk;
        while (recvBuf.length >= 2) {
          const b0 = recvBuf[0], b1 = recvBuf[1], fin = !!(b0 & 0x80), op = b0 & 0x0f, masked = !!(b1 & 0x80);
          let len = b1 & 0x7f, off = 2;
          if (len === 126) { if (recvBuf.length < 4) break; len = recvBuf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (recvBuf.length < 10) break; len = Number(recvBuf.readBigUInt64BE(2)); off = 10; }
          const need = off + (masked ? 4 : 0) + len;
          if (len > 32 * 1024 * 1024) return ws.close(1009);
          if (recvBuf.length < need) break;
          const payload = Buffer.from(recvBuf.subarray(off + (masked ? 4 : 0), need));
          if (masked) { const mk = recvBuf.subarray(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= mk[i & 3]; }
          recvBuf = recvBuf.subarray(need);
          if (op === 0x9) { send(0xA, payload); continue; }
          if (op === 0xA) continue;
          if (op === 0x8) return ws.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
          if (op) { fragOp = op; fragParts = [payload]; } else if (fragOp) fragParts.push(payload);
          if (fin && fragOp) {
            const full = fragParts.length === 1 ? fragParts[0] : Buffer.concat(fragParts), type = fragOp === 1 ? 'text' : 'binary';
            fragOp = 0; fragParts = [];
            push({ type, data: type === 'text' ? full.toString('utf8') : full });
          }
        }
      };
      sock.on('data', feed);
      for (const ev of ['close', 'end', 'error']) sock.on(ev, () => ws.close());
      if (head?.length) feed(head);
      resolve(ws);
    });
    req.end();
  });
}

function parseEdgeFrame(f) {
  if (f.type === 'close') return { kind: 'close', code: f.code };
  if (f.type === 'text') {
    const p = /^Path:\s*([^\r\n]+)/im.exec(f.data.split('\r\n\r\n')[0] || '')?.[1].trim() || '';
    if (p === 'turn.end') return { kind: 'end' };
    if (p === 'response' || p === 'turn.start' || p === 'audio.metadata') return { kind: 'meta' };
    throw new Error('Unknown Edge WS path: ' + p);
  }
  const buf = f.data, hdrLen = buf.length >= 2 ? buf.readUInt16BE(0) : -1;
  if (hdrLen < 0 || 2 + hdrLen > buf.length) throw new Error('Malformed Edge binary frame');
  const hdr = buf.subarray(2, 2 + hdrLen).toString('utf8'), data = buf.subarray(2 + hdrLen);
  if (!/^Path:\s*audio\b/im.test(hdr)) throw new Error('Non-audio Edge binary frame');
  const ct = /^Content-Type:\s*([^\r\n]+)/im.exec(hdr)?.[1].trim();
  if (!ct) { if (!data.length) return { kind: 'meta' }; throw new Error('Missing Content-Type'); }
  if (ct !== 'audio/mpeg' || !data.length) throw new Error('Invalid Edge audio frame');
  return { kind: 'audio', data };
}

function createTtsWorkerPool({ runtime, wsUrl, standbyTarget = 2, maxStandbyAgeMs = 18000, hedgeDelayMs = 350, connectTimeoutMs = 3500 } = {}) {
  const { trackChild, killChild } = runtime || {};
  let standby = [], refillRunning = false, stopped = false, keeperTimer = null, clockSkewSec = 0;
  const activeSockets = new Set(), activeJobs = new Set(), ipPenalty = new Map(), ipLatency = new Map();
  const closeBg = (ws) => { try { ws?.close(); } catch (_) {} };
  const ipScore = (ip) => ((ipPenalty.get(ip) || 0) > Date.now() ? 1e5 : (ipLatency.get(ip) ?? 500));

  async function openEdgeWs(timeoutMs = connectTimeoutMs) {
    const base = wsUrl || process.env.FOLIOPRISM_EDGE_WS_URL || EDGE_WSS_URL, sep = base.includes('?') ? '&' : '?';
    const headers = { ...EDGE_HDRS, Cookie: `muid=${hex16().toUpperCase()};` };
    const dial = (family) => openRawWebSocket(`${base}${sep}ConnectionId=${hex16()}&Sec-MS-GEC=${generateSecMsGec(Date.now() / 1000 + clockSkewSec)}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`, { headers, family, timeoutMs });
    let ws;
    try { ws = await dial(4); } catch (e) {
      if (e.status === 403 && e.headers?.date) { const s = Date.parse(e.headers.date); if (Number.isFinite(s)) clockSkewSec = s / 1000 - Date.now() / 1000; ws = await dial(4); }
      else if (!e.status && e.code !== 'ECONNREFUSED' && e.code !== 'ETIMEDOUT') ws = await dial(0);
      else throw e;
    }
    if (stopped) { closeBg(ws); throw new Error('TTS worker 已关闭'); }
    activeSockets.add(ws); ws.onClose = () => activeSockets.delete(ws);
    return ws;
  }

  const pruneStandby = () => { const now = Date.now(); standby = standby.filter((it) => (!it.ws.closed && now - it.openedAt < maxStandbyAgeMs) || (closeBg(it.ws), false)); };
  function scheduleRefill() {
    if (stopped || refillRunning || standby.length >= standbyTarget) return;
    refillRunning = true;
    Promise.allSettled(Array.from({ length: standbyTarget - standby.length }, () => openEdgeWs().then((ws) => {
      if (stopped || standby.length >= standbyTarget || ws.closed) return closeBg(ws);
      ws.socket.unref?.(); standby.push({ ws, openedAt: Date.now() });
    }))).finally(() => { refillRunning = false; });
  }

  function checkoutWs(avoidIp) {
    pruneStandby();
    let best = -1, bestScore = 1e12;
    standby.forEach((it, i) => { const ip = it.ws.peerIp, sc = ipScore(ip); if ((!avoidIp || ip !== avoidIp) && sc < bestScore) { bestScore = sc; best = i; } });
    if (best < 0 && standby.length) best = standby.length - 1;
    const picked = best >= 0 ? standby.splice(best, 1)[0].ws : null;
    picked?.socket.ref?.(); scheduleRefill();
    return picked;
  }

  function ensureTtsWorker() {
    if (process.env.FOLIOPRISM_DISABLE_NATIVE_EDGE === '1' || process.env.FOLIOPRISM_DISABLE_NATIVE_TTS === '1') return Promise.resolve(null);
    stopped = false;
    if (!keeperTimer) { keeperTimer = setInterval(() => { pruneStandby(); scheduleRefill(); }, 10000); keeperTimer.unref?.(); }
    scheduleRefill();
    return Promise.resolve({ ready: true, native: true });
  }

  function resetTtsWorker() {
    stopped = true; clearInterval(keeperTimer); keeperTimer = null;
    standby.splice(0).forEach((it) => closeBg(it.ws));
    for (const ws of [...activeSockets]) closeBg(ws);
    activeSockets.clear();
    for (const j of [...activeJobs]) j.abort(new Error('TTS worker 已关闭'));
    activeJobs.clear();
  }

  function dispatchWorkerJob(_worker, { text, voice, rateStr }, callbacks) {
    let aborted = false, winWs = null;
    const probes = new Set(), speakable = /[\p{L}\p{N}]/u.test(text);
    const dropProbes = (keep) => { for (const s of probes) if (s !== keep) { probes.delete(s); closeBg(s); } };
    const job = { abort: (err) => { if (aborted) return; aborted = true; activeJobs.delete(job); dropProbes(null); closeBg(winWs); winWs = null; err && callbacks.onError(err); } };
    activeJobs.add(job);

    const runProbe = async (avoidIp, ipBox) => {
      if (aborted || winWs) throw new Error('aborted');
      const ws = checkoutWs(avoidIp) || await openEdgeWs();
      if (aborted || winWs) { closeBg(ws); throw new Error('aborted'); }
      probes.add(ws); if (ipBox) ipBox.ip = ws.peerIp;
      const t0 = Date.now(), ts = new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)');
      try {
        ws.sendText(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${SPEECH_CFG}\r\n`);
        ws.sendText(`X-RequestId:${hex16()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n${buildEdgeSsml(text, voice, rateStr)}`);
        while (true) {
          const parsed = parseEdgeFrame(await ws.recv(connectTimeoutMs));
          if (parsed.kind === 'audio') {
            if (aborted || winWs) { closeBg(ws); throw new Error('aborted'); }
            if (ws.peerIp) { ipPenalty.delete(ws.peerIp); ipLatency.set(ws.peerIp, ipLatency.has(ws.peerIp) ? (ipLatency.get(ws.peerIp) + Date.now() - t0) * 0.5 : Date.now() - t0); }
            return { ws, firstChunk: parsed.data };
          }
          if (parsed.kind === 'end') throw Object.assign(new Error('No audio was received.'), { code: 'NoAudioReceived' });
          if (parsed.kind === 'close') throw Object.assign(new Error('WebSocket closed before audio'), { code: 'WS_CLOSED' });
        }
      } catch (e) {
        if (!aborted && !winWs && ws.peerIp && (speakable || e.code !== 'NoAudioReceived')) ipPenalty.set(ws.peerIp, Date.now() + 30000);
        probes.delete(ws); closeBg(ws); throw e;
      }
    };

    (async () => {
      const ip1 = { ip: null }, p1 = runProbe(null, ip1); p1.catch(() => {});
      let p2 = null, winner = null;
      try {
        if (!speakable) winner = await p1;
        else {
          let ht;
          const first = await Promise.race([p1.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e })), new Promise((r) => { ht = setTimeout(() => r({ hedge: true }), hedgeDelayMs); ht.unref?.(); })]);
          clearTimeout(ht);
          if (first.ok) winner = first.v;
          else if (!aborted) { p2 = runProbe(ip1.ip); p2.catch(() => {}); winner = first.hedge ? await Promise.any([p1, p2]) : await p2; }
        }
        if (aborted || !winner) return closeBg(winner?.ws);
        winWs = winner.ws; dropProbes(winWs);
        p1.then((r) => r.ws !== winWs && closeBg(r.ws), () => {}); p2?.then((r) => r.ws !== winWs && closeBg(r.ws), () => {});
        callbacks.onChunk(winner.firstChunk);
        while (!aborted) {
          const p = parseEdgeFrame(await winWs.recv(30000));
          if (p.kind === 'audio') callbacks.onChunk(p.data);
          else if (p.kind === 'end') break;
          else if (p.kind === 'close') { if (p.code && p.code !== 1000) throw Object.assign(new Error('WS closed ' + p.code), { code: 'WS_CLOSED' }); break; }
        }
        if (!aborted) { activeJobs.delete(job); callbacks.onEnd(); }
      } catch (e) {
        p1.then((r) => closeBg(r.ws), () => {}); p2?.then((r) => closeBg(r.ws), () => {});
        if (!aborted) { activeJobs.delete(job); callbacks.onError(e instanceof AggregateError ? (e.errors.at(-1) || e) : e); }
      } finally { dropProbes(null); closeBg(winWs); winWs = null; }
    })();

    return () => job.abort(null);
  }

  function spawnCliStreamJob(exe, { text, voice, rate }, callbacks) {
    const args = ['--voice', voice, '--text=' + text, '--write-media', '-', '--no-progress', ...(rate ? [`--rate=${rate > 0 ? '+' : ''}${rate}%`] : [])];
    const child = trackChild(cp.spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' } }));
    let errText = '', gotAudio = false, done = false, timer = null;
    const stop = (fn) => { if (!done) { done = true; clearTimeout(timer); fn(); } };
    const bump = () => { clearTimeout(timer); timer = setTimeout(() => stop(() => { killChild(child); callbacks.onError(new Error('语音合成超时')); }), 30000); timer.unref?.(); };
    bump();
    child.stderr.on('data', (d) => { errText = (errText + d.toString()).slice(-1000); });
    child.stdout.on('data', (c) => { if (!done && c?.length) { gotAudio = true; bump(); callbacks.onChunk(c); } });
    child.on('error', (e) => stop(() => callbacks.onError(e)));
    child.on('close', (code) => stop(() => callbacks[code ? 'onError' : !gotAudio ? 'onError' : 'onEnd'](code ? new Error(`edge-tts 退出码 ${code}${errText ? '：' + errText.slice(0, 200) : ''}`) : !gotAudio ? new Error('没有生成音频') : undefined)));
    return () => stop(() => killChild(child));
  }

  return {
    ensureTtsWorker, warmTtsWorker: () => ensureTtsWorker().catch(() => null), resetTtsWorker,
    resetWorkerFailures: () => { ipPenalty.clear(); ipLatency.clear(); },
    dispatchWorkerJob, spawnCliStreamJob,
    getPoolState: () => ({ standby: standby.length, active: activeSockets.size, ipPenalty }),
  };
}

module.exports = { createTtsWorkerPool, TTS_WORKER_SCRIPT: '', generateSecMsGec, buildEdgeSsml, openRawWebSocket };
