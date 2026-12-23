'use strict';

/** 翻译、查词、语音合成（RAM LRU + 流式）、PDF 抽取/翻译与引擎安装路由 */
const fs = require('node:fs');
const { sendJson, readJsonBody, readJsonOr400, requirePathParam } = require('../http_utils');
const { sendFile } = require('../files');

const VALID_INSTALL_TARGETS = new Set(['all', 'pdf2zh', 'edge-tts', 'local-tts']);
const VALID_SERVICES = new Set(['bing', 'google', 'openai']);
const TTS_CACHE_HDR = 'public, max-age=604800';

function withAbort(req, res, fn) {
  const ac = new AbortController();
  const onRes = () => { if (!res.writableEnded) ac.abort(); }, onReq = () => { if (req.complete === false) ac.abort(); };
  res.on('close', onRes); req.on('close', onReq);
  return Promise.resolve().then(() => fn(ac.signal)).finally(() => { res.removeListener('close', onRes); req.removeListener('close', onReq); });
}

const sendTtsErr = (res, e) => { const c = e?.code || ''; sendJson(res, c === 'tts-missing' ? 409 : c === 'bad-request' ? 400 : 502, { error: e?.message || String(e), code: c }); };

function serveTtsRamHit(req, res, result, tStart) {
  const buf = result.buffer, total = buf.length;
  const hdrs = {
    'Content-Type': result.contentType || 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': TTS_CACHE_HDR,
    'X-TTS-Voice': result.voice, 'X-TTS-Engine': result.engine || 'edge', 'X-TTS-Cache': 'ram-hit',
    'Server-Timing': `tts;desc="ram-hit";dur=${Date.now() - tStart}`,
  };
  if (req.headers.range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range).trim());
    let s = m && m[1] !== '' ? parseInt(m[1], 10) : null, e = m && m[2] !== '' ? parseInt(m[2], 10) : null;
    if (s === null && e === null) { s = 0; e = total - 1; }
    else if (s === null) { s = Math.max(0, total - e); e = total - 1; }
    else if (e === null || e >= total) e = total - 1;
    if (!m || s > e || s >= total) { res.writeHead(416, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Range': `bytes */${total}` }); res.end('{"error":"range not satisfiable"}'); return; }
    hdrs['Content-Length'] = e - s + 1; hdrs['Content-Range'] = `bytes ${s}-${e}/${total}`;
    res.writeHead(206, hdrs); res.end(req.method === 'HEAD' ? undefined : buf.subarray(s, e + 1));
    return;
  }
  hdrs['Content-Length'] = total; res.writeHead(200, hdrs); res.end(req.method === 'HEAD' ? undefined : buf);
}

function createTranslateRoutes({ translator }) {
  return async function handleTranslateRoutes(req, res, parsed, pathname) {
    if (pathname === '/api/translate/config') {
      if (req.method === 'POST') { const body = await readJsonOr400(req, res); if (!body) return true; translator.updateConfig(body); }
      return sendJson(res, 200, translator.publicConfig()), true;
    }
    if (pathname === '/api/translate/status') return sendJson(res, 200, translator.status()), true;

    if (pathname === '/api/translate' && req.method === 'POST') {
      const body = await readJsonOr400(req, res); if (!body) return true;
      const texts = Array.isArray(body.texts) ? body.texts.slice(0, 200) : null;
      if (!texts) return sendJson(res, 400, { error: 'texts 必须是数组' }), true;
      try {
        const translations = await withAbort(req, res, (signal) => translator.translateTexts(texts, { service: body.service, target: body.target, dir: typeof body.dir === 'string' ? body.dir : '', signal }));
        if (!res.headersSent && !res.destroyed) sendJson(res, 200, { translations });
      } catch (e) { if (!res.headersSent && !res.destroyed) sendJson(res, 502, { error: e?.message || String(e) }); }
      return true;
    }

    if (pathname === '/api/translate/test' && req.method === 'POST') {
      const body = await readJsonOr400(req, res, undefined, { requireObject: true, extraError: { ok: false } }); if (!body) return true;
      const service = body.service !== undefined && body.service !== '' ? body.service : (translator.publicConfig?.().service || 'bing');
      if (typeof service !== 'string' || !VALID_SERVICES.has(service)) return sendJson(res, 400, { ok: false, error: '无效的翻译服务：' + String(service) }), true;
      const target = typeof body.target === 'string' && body.target.trim() ? body.target.trim().slice(0, 32) : 'zh-CN';
      let openaiOverride;
      if (body.openai && typeof body.openai === 'object' && !Array.isArray(body.openai)) {
        const o = {};
        for (const k of ['baseUrl', 'model', 'apiKey']) if (typeof body.openai[k] === 'string') o[k] = body.openai[k].trim();
        if (Object.keys(o).length) openaiOverride = o;
      }
      const t0 = Date.now();
      try {
        const tr = await translator.translateTexts(['Hello, FolioPrism.'], { service, target, noCache: true, openaiOverride });
        sendJson(res, 200, { ok: true, service, target, sample: (Array.isArray(tr) && tr[0]) || '', ms: Math.max(0, Date.now() - t0) });
      } catch (e) { sendJson(res, 502, { ok: false, error: e?.message || String(e) }); }
      return true;
    }

    if (pathname === '/api/tts') {
      const tStart = Date.now(), sp = parsed.searchParams;
      try {
        const result = await translator.streamSpeech(sp.get('text') || '', { voice: sp.get('voice') || '', rate: sp.get('rate'), lang: sp.get('lang') || '', engine: sp.get('engine') || undefined });
        if (result.hit) {
          if (Buffer.isBuffer(result.buffer)) return serveTtsRamHit(req, res, result, tStart), true;
          res.setHeader('Cache-Control', TTS_CACHE_HDR); res.setHeader('X-TTS-Voice', result.voice); res.setHeader('X-TTS-Engine', result.engine || 'edge');
          res.setHeader('Server-Timing', `tts;desc="cache-hit";dur=${Date.now() - tStart}`);
          await sendFile(req, res, result.file); return true;
        }
        await new Promise((resolve) => {
          let settled = false, headSent = false, unsub = null;
          const finish = () => { if (settled) return; settled = true; res.removeListener('close', finish); if (unsub) { const fn = unsub; unsub = null; fn(); } resolve(); };
          const ensureHead = (meta) => {
            if (headSent) return true; if (res.destroyed || res.writableEnded) return false;
            headSent = true; const live = meta || result.getMeta?.() || {};
            res.writeHead(200, { 'Content-Type': live.contentType || result.contentType || 'audio/mpeg', 'Accept-Ranges': 'none', 'Cache-Control': TTS_CACHE_HDR, 'X-TTS-Voice': live.voice || result.voice, 'X-TTS-Engine': live.engine || result.engine || 'edge', 'Server-Timing': `tts;desc="stream";dur=${Date.now() - tStart}` });
            return true;
          };
          res.on('close', finish);
          unsub = result.subscribe({
            onChunk: (chunk, meta) => { if (settled || !ensureHead(meta)) return finish(); if (req.method === 'HEAD') { try { res.end(); } catch (_) {} return finish(); } if (!res.writableEnded && !res.destroyed) try { res.write(chunk); } catch (_) { finish(); } },
            onEnd: () => { if (settled) return; if (headSent && !res.writableEnded && !res.destroyed) try { res.end(); } catch (_) {} else if (!headSent && !res.headersSent) sendJson(res, 502, { error: '没有生成音频', code: 'tts-empty' }); finish(); },
            onError: (err) => { if (settled) return; if (!headSent && !res.headersSent) sendTtsErr(res, err); else try { res.destroy(); } catch (_) {} finish(); },
          });
          if (settled && unsub) { const fn = unsub; unsub = null; fn(); }
        });
      } catch (e) { sendTtsErr(res, e); }
      return true;
    }

    if (pathname === '/api/pdf-text' || pathname === '/api/pdf-pages') {
      const p = requirePathParam(parsed, res); if (!p) return true;
      const structured = pathname === '/api/pdf-pages';
      try {
        const pages = structured ? await translator.extractPdfPages(p) : await translator.extractPdfText(p);
        const sample = (structured ? pages.slice(0, 2).map((pg) => (pg.blocks || []).map((b) => b.text).join(' ')) : pages.slice(0, 2)).join(' ').slice(0, 4000);
        const lang = await translator.detectLanguage(sample, { localOnly: true }).then((d) => d.lang || '', () => '');
        const st = await fs.promises.stat(p).catch(() => null);
        const payload = { path: p, pages, lang, mtime: st ? Math.round(st.mtimeMs) : 0, size: st ? st.size : 0 };
        sendJson(res, 200, structured ? { pageCount: pages.length, ...payload } : payload);
      } catch (e) { sendJson(res, e?.code === 'engine-missing' ? 409 : 500, { error: e?.message || String(e), code: e?.code || '' }); }
      return true;
    }

    if (pathname === '/api/detect' && req.method === 'POST') {
      const body = await readJsonOr400(req, res); if (!body) return true;
      try { sendJson(res, 200, await translator.detectLanguage(body.text || '')); } catch (e) { sendJson(res, 500, { error: e?.message || String(e) }); }
      return true;
    }

    if (pathname === '/api/dict') {
      const word = parsed.searchParams.get('word') || '';
      if (!String(word).trim()) return sendJson(res, 400, { error: '缺少查询参数 word', code: 'bad-request' }), true;
      try {
        const resObj = await withAbort(req, res, (signal) => translator.dictLookup(word, { dir: parsed.searchParams.get('dir') || '', signal }));
        if (!res.headersSent && !res.destroyed) sendJson(res, 200, resObj);
      } catch (e) { if (!res.headersSent && !res.destroyed) sendJson(res, e?.code === 'bad-request' ? 400 : 502, { error: e?.message || String(e), code: e?.code || '' }); }
      return true;
    }

    if (pathname === '/api/pdf-translate/cache') { const p = requirePathParam(parsed, res); if (p) sendJson(res, 200, { output: translator.cachedPdf(p) }); return true; }
    if (pathname === '/api/pdf-translate/current') { const p = requirePathParam(parsed, res); if (p) sendJson(res, 200, translator.currentPdfJob(p)); return true; }
    if (pathname === '/api/pdf-translate/cancel' && req.method === 'POST') { const body = await readJsonBody(req).catch(() => ({})); return sendJson(res, 200, { job: translator.cancelPdfJob(body?.id) }), true; }
    if (pathname === '/api/pdf-translate' && req.method === 'POST') {
      const body = await readJsonOr400(req, res); if (!body) return true;
      try { sendJson(res, 200, await translator.startPdfTranslate(body.path, { force: Boolean(body.force) })); }
      catch (e) { sendJson(res, e?.code === 'engine-missing' ? 409 : e?.code === 'busy' ? 429 : 400, { error: e?.message || String(e), code: e?.code || '', job: e?.job || null }); }
      return true;
    }
    if (pathname === '/api/pdf-translate/status') {
      const job = translator.getJob(parsed.searchParams.get('id'));
      return job ? (sendJson(res, 200, { job, output: job.meta?.key ? translator.outputUrls(job.meta.key) : null }), true) : (sendJson(res, 404, { error: '任务不存在' }), true);
    }
    if (pathname === '/api/pdf-result') {
      const file = translator.getPdfFile(parsed.searchParams.get('key'), parsed.searchParams.get('kind') === 'mono' ? 'mono' : 'dual');
      if (!file) return sendJson(res, 404, { error: '译文文件不存在' }), true;
      res.setHeader('Cache-Control', 'no-cache'); await sendFile(req, res, file); return true;
    }
    if (pathname === '/api/pdf-engine/install' && req.method === 'POST') {
      const body = await readJsonOr400(req, res, undefined, { requireObject: true, extraError: { code: 'invalid-json' } }); if (!body) return true;
      const target = body.target !== undefined ? body.target : 'all';
      if (typeof target !== 'string' || !VALID_INSTALL_TARGETS.has(target)) return sendJson(res, 400, { error: '无效的安装目标：' + String(target), code: 'invalid-target' }), true;
      try { sendJson(res, 200, { ok: true, ...translator.startInstall({ target }) }); }
      catch (e) { sendJson(res, e?.code === 'install-busy' ? 409 : 400, { error: e?.message || String(e), code: e?.code || '' }); }
      return true;
    }
    return false;
  };
}

module.exports = { createTranslateRoutes };
