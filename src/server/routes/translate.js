'use strict';

/** 翻译、查词、语音合成（RAM LRU + 流式）、PDF 抽取/翻译与引擎安装路由 */
const fs = require('node:fs');
const { sendJson, readJsonOr400, requirePathParam, isValidPathStr, clampStr, clampInt } = require('../http_utils');
const { sendFile } = require('../files');
const { pathHashOf, computeFileSampleHash } = require('../fingerprint');
const { openAppDb, attachServerClose } = require('../db');

const VALID_INSTALL_TARGETS = new Set(['all', 'edge-tts', 'local-tts']);
const VALID_SERVICES = new Set(['bing', 'google', 'openai']);
const TTS_CACHE_HDR = 'public, max-age=604800';
const PDF_BLOCKS_MAX_BODY = 2 * 1024 * 1024;
const PDF_BLOCKS_MAX_ITEMS = 2000;

function sanitizeDocSig(raw) {
  const s = String(raw || '').trim();
  return s && /^[A-Za-z0-9._:@-]{1,160}$/.test(s) && !s.includes('..') ? s : '';
}

async function resolvePdfDocSig(filePath, explicitSig) {
  if (isValidPathStr(filePath)) {
    const { sampleHash, size } = await computeFileSampleHash(filePath);
    if (size > 0 && sampleHash) return 'sha256:' + sampleHash;
    return 'path:' + pathHashOf(filePath);
  }
  return sanitizeDocSig(explicitSig);
}

function sanitizePdfBlockItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const blockId = clampStr(raw.blockId, 80).trim();
  const text = clampStr(raw.text, 65536).trim();
  if (!blockId || !text) return null;
  return {
    blockId,
    page: Math.max(1, clampInt(raw.page, 1)),
    srcHash: clampStr(raw.srcHash, 64).trim(),
    text,
    manual: raw.manual ? 1 : 0,
  };
}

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

function createTranslateRoutes({ translator, appDir }) {
  const getDb = () => (appDir ? openAppDb(appDir) : null);
  return async function handleTranslateRoutes(req, res, parsed, pathname) {
    if (pathname === '/api/pdf-blocks') {
      const appDb = getDb();
      if (!appDb) return sendJson(res, 503, { error: '持久化数据库未初始化' }), true;
      attachServerClose(req, appDir);
      const defaultLang = String(translator.publicConfig?.().targetLang || 'zh-CN').trim() || 'zh-CN';

      if (req.method === 'GET' || req.method === 'HEAD') {
        const docSig = await resolvePdfDocSig(parsed.searchParams.get('path'), parsed.searchParams.get('docSig'));
        if (!docSig) return sendJson(res, 400, { error: '缺少有效参数 path 或 docSig' }), true;
        const targetLang = clampStr(parsed.searchParams.get('target') || defaultLang, 32).trim() || defaultLang;
        const rows = appDb.stmts.getPdfTrDoc.all(docSig, targetLang);
        const blocks = Object.create(null);
        for (const r of rows) {
          blocks[r.block_id] = {
            text: r.translated_text, page: r.page, srcHash: r.src_hash || '',
            manual: Boolean(r.is_manual), updatedAt: r.updated_at || 0,
          };
        }
        return sendJson(res, 200, { ok: true, docSig, targetLang, count: rows.length, blocks }), true;
      }

      if (req.method === 'DELETE') {
        const docSig = await resolvePdfDocSig(parsed.searchParams.get('path'), parsed.searchParams.get('docSig'));
        if (!docSig) return sendJson(res, 400, { error: '缺少有效参数 path 或 docSig' }), true;
        const targetLang = clampStr(parsed.searchParams.get('target') || defaultLang, 32).trim() || defaultLang;
        const includeManual = parsed.searchParams.get('includeManual') !== '0';
        appDb.tx(() => (includeManual ? appDb.stmts.delPdfTrDoc : appDb.stmts.delPdfTrAuto).run(docSig, targetLang));
        return sendJson(res, 200, { ok: true, docSig, targetLang, cleared: true }), true;
      }

      if (req.method === 'POST') {
        const body = await readJsonOr400(req, res, PDF_BLOCKS_MAX_BODY, { requireObject: true });
        if (!body) return true;
        const docSig = await resolvePdfDocSig(body.path, body.docSig);
        if (!docSig) return sendJson(res, 400, { error: '缺少有效参数 path 或 docSig' }), true;
        const targetLang = clampStr(body.target || defaultLang, 32).trim() || defaultLang;
        const items = Array.isArray(body.items) ? body.items.slice(0, PDF_BLOCKS_MAX_ITEMS).map(sanitizePdfBlockItem).filter(Boolean) : [];
        const doClear = Boolean(body.clear), includeManual = body.includeManual !== false;
        const now = Date.now();
        appDb.tx(() => {
          if (doClear) (includeManual ? appDb.stmts.delPdfTrDoc : appDb.stmts.delPdfTrAuto).run(docSig, targetLang);
          for (const it of items) {
            appDb.stmts.putPdfTr.run(docSig, targetLang, it.blockId, it.page, it.srcHash, it.text, it.manual, now);
          }
        });
        return sendJson(res, 200, { ok: true, docSig, targetLang, saved: items.length, cleared: doClear }), true;
      }

      return sendJson(res, 405, { error: 'method not allowed' }), true;
    }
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
      } catch (e) { sendJson(res, e?.code === 'not-found' ? 404 : e?.code === 'bad-request' ? 400 : 500, { error: e?.message || String(e), code: e?.code || '' }); }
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

    if (pathname === '/api/engine/status') {
      const job = translator.getJob(parsed.searchParams.get('id'));
      return job ? (sendJson(res, 200, { job }), true) : (sendJson(res, 404, { error: '任务不存在' }), true);
    }
    if (pathname === '/api/engine/install' && req.method === 'POST') {
      const body = await readJsonOr400(req, res, undefined, { requireObject: true, extraError: { code: 'invalid-json' } }); if (!body) return true;
      const target = body.target !== undefined ? body.target : 'edge-tts';
      if (typeof target !== 'string' || !VALID_INSTALL_TARGETS.has(target)) return sendJson(res, 400, { error: '无效的安装目标：' + String(target), code: 'invalid-target' }), true;
      try { sendJson(res, 200, { ok: true, ...translator.startInstall({ target }) }); }
      catch (e) { sendJson(res, e?.code === 'install-busy' ? 409 : 400, { error: e?.message || String(e), code: e?.code || '' }); }
      return true;
    }
    return false;
  };
}

module.exports = { createTranslateRoutes };
