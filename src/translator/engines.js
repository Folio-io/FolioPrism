'use strict';

/** 文本翻译引擎（Bing / Google / OpenAI 兼容）、文本缓存、查词与语言检测 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { requestRetry, requestFull, mapLimit } = require('./http');
const {
  BING_UA, posInt, splitLong, googleEndpoints, parseGoogleBody, parseJsonArray,
  heuristicLang, bingLang, bingPostHeaders, targetLanguageName, lemmatizeEnglish, offlineDictLookup,
} = require('./engines_helpers');
const glossaryMod = require(path.join(__dirname, '..', 'shared', 'glossary'));

const PACK_SEP = '\n<<<FP>>>\n', PACK_SPLIT_RE = /\s*<<<\s*FP\s*>>>\s*/i, SINGLE_ASCII_RE = /^[A-Za-z][A-Za-z'-]{1,30}$/;
const parseJson = (raw, msg) => { try { return JSON.parse(raw); } catch (_) { throw new Error(msg); } };
const abortErr = (sig) => sig?.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });

function chunkItems(items, maxChars, maxCount, sepLen = 0, solo = null) {
  const groups = [];
  let cur = [], size = 0;
  for (const p of items) {
    if (solo?.(p)) { if (cur.length) { groups.push(cur); cur = []; size = 0; } groups.push([p]); continue; }
    const add = p.text.length + (cur.length ? sepLen : 0);
    if (cur.length && (cur.length >= maxCount || size + add > maxChars)) { groups.push(cur); cur = []; size = 0; }
    cur.push(p); size += cur.length === 1 ? p.text.length : add;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

async function joinInflight(map, key, signal, fn) {
  let e = map.get(key);
  if (!e) {
    const ac = new AbortController();
    e = { ac, refs: 0, promise: fn(ac.signal).finally(() => { if (map.get(key) === e) map.delete(key); }) };
    map.set(key, e);
  }
  e.refs++;
  if (!signal) return e.promise.finally(() => { e.refs--; });
  let aborted = false, onAbort;
  try {
    return await Promise.race([e.promise, new Promise((_, rej) => {
      onAbort = () => { aborted = true; if (--e.refs <= 0) e.ac.abort(); rej(abortErr(signal)); };
      signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally { if (!aborted) { signal.removeEventListener('abort', onAbort); e.refs--; } }
}

function createEngines({ configStore }) {
  const { LANGS, baseLang, detectScriptLang, APP_DIR, TEXT_CACHE_FILE } = configStore;
  const textCache = new Map(), glossaryMemo = new Map(), inflightDict = new Map();
  let cacheDirty = false, cacheSaving = false, cacheTimer = null, lastCfgRef = null, googleHostIdx = 0;
  try {
    const raw = JSON.parse(fs.readFileSync(TEXT_CACHE_FILE, 'utf8'));
    if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' || (v && typeof v === 'object')) textCache.set(k, v);
  } catch (_) {}

  function effectiveGlossary(dir) {
    const cfg = configStore.getConfig(), key = String(dir || '');
    if (cfg !== lastCfgRef) { lastCfgRef = cfg; glossaryMemo.clear(); }
    let hit = glossaryMemo.get(key);
    if (!hit) {
      const style = glossaryMod.normalizeStyle(cfg.translationStyle), eff = glossaryMod.resolveEffectiveGlossary(cfg.glossary, key);
      hit = { style, eff, glossaryHash: glossaryMod.glossaryFingerprint(style, eff.entries) };
      if (glossaryMemo.size > 64) glossaryMemo.clear();
      glossaryMemo.set(key, hit);
    }
    return hit;
  }

  const cacheKey = (svc, target, text, o = {}) => crypto.createHash('sha1').update(
    svc === 'openai' ? ['openai', target, o.model || '', o.style || '', o.glossaryHash || '', text].join('\u0000') : `${svc}\u0000${target}\u0000${text}`
  ).digest('hex');

  async function flushCache() {
    if (cacheSaving || !cacheDirty) return;
    cacheSaving = true; cacheDirty = false;
    const tmp = `${TEXT_CACHE_FILE}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.promises.mkdir(APP_DIR, { recursive: true });
      if (textCache.size > 4000) { let d = textCache.size - 4000; for (const k of textCache.keys()) { if (d-- <= 0) break; textCache.delete(k); } }
      await fs.promises.writeFile(tmp, JSON.stringify(Object.fromEntries(textCache)), 'utf8');
      await fs.promises.rename(tmp, TEXT_CACHE_FILE).catch(async () => { await fs.promises.copyFile(tmp, TEXT_CACHE_FILE); await fs.promises.unlink(tmp).catch(() => {}); });
    } catch (_) { await fs.promises.unlink(tmp).catch(() => {}); }
    finally { cacheSaving = false; if (cacheDirty) scheduleCacheSave(); }
  }
  function scheduleCacheSave() { cacheDirty = true; if (!cacheTimer) { cacheTimer = setTimeout(() => { cacheTimer = null; void flushCache(); }, 1500); cacheTimer.unref?.(); } }

  async function googleTranslate(text, target, opts = {}) {
    const timeout = posInt(opts.timeout, 30000), retries = posInt(opts.retries, 2), out = [];
    for (const chunk of splitLong(text, 1800)) {
      const eps = googleEndpoints(chunk, target);
      let translated = '', lastErr = null;
      for (let i = 0; i < eps.length; i++) {
        const ep = eps[(googleHostIdx + i) % eps.length];
        try {
          const s = parseGoogleBody(await requestRetry(ep.url, { timeout, signal: opts.signal }, retries), ep.kind);
          if (!s) throw new Error('Google 返回空译文');
          translated = s; googleHostIdx = (googleHostIdx + i + 1) % eps.length; break;
        } catch (e) { lastErr = e; if (opts.signal?.aborted) throw e; }
      }
      if (!translated) throw lastErr || new Error('Google 翻译不可用');
      out.push(translated);
    }
    return out.join('');
  }

  const bing = { cookie: '', ig: '', iid: '', key: '', token: '', expires: 0, host: 'https://www.bing.com', pending: null };
  async function bingAuth(force, opts) {
    const now = Date.now();
    if (!force && bing.token && now < bing.expires) return bing;
    if (bing.pending) return bing.pending;
    bing.pending = (async () => {
      const r = await requestFull('https://www.bing.com/translator', {
        timeout: posInt(opts?.timeout, 30000), signal: opts?.signal,
        headers: { 'User-Agent': BING_UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
      });
      if (r.status !== 200) throw new Error(`Bing 翻译页面打开失败（HTTP ${r.status}）`);
      const cookie = (r.cookies?.length ? r.cookies : (r.headers['set-cookie'] || []).map((c) => String(c).split(';')[0])).join('; ');
      const ig = (r.body.match(/"ig":"(.*?)"/) || r.body.match(/IG:"(.*?)"/) || [])[1] || '';
      const iids = r.body.match(/data-iid="translator\.[0-9]+"/g) || [], iid = iids.length ? iids[iids.length - 1].slice(10, -1) : '';
      const m = r.body.match(/params_AbusePreventionHelper\s*=\s*\[(.*?),"(.*?)",/);
      if (!ig || !iid || !m) throw new Error('Bing 翻译鉴权参数解析失败');
      let host = 'https://www.bing.com'; try { host = new URL(r.url).origin; } catch (_) {}
      return Object.assign(bing, { cookie, ig, iid, key: m[1], token: m[2], host, expires: now + 600000 });
    })();
    try { return await bing.pending; } finally { bing.pending = null; }
  }

  async function bingTranslate(text, target, opts) {
    const maxAttempts = posInt(opts?.retries, 2), timeout = posInt(opts?.timeout, 30000), out = [];
    for (const chunk of splitLong(text, 900)) {
      let tr = '', lastErr = null;
      for (let i = 0; i < maxAttempts; i++) {
        try {
          const a = await bingAuth(i > 0, opts);
          const form = new URLSearchParams({ fromLang: 'auto-detect', to: bingLang(target), text: chunk, token: a.token, key: a.key }).toString();
          const r = await requestFull(`${a.host || 'https://www.bing.com'}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(a.ig)}&IID=${encodeURIComponent(a.iid)}`, {
            method: 'POST', headers: bingPostHeaders(a, form), body: form, timeout, signal: opts?.signal,
          });
          if (r.status !== 200) throw new Error(`Bing 翻译请求失败（HTTP ${r.status}）`);
          const data = parseJson(r.body, 'Bing 翻译返回了无法解析的内容');
          tr = Array.isArray(data) ? data[0]?.translations?.[0]?.text || '' : '';
          if (!tr) throw new Error('Bing 翻译没有返回译文（可能需要刷新会话）');
          break;
        } catch (e) { lastErr = e; bing.expires = 0; if (opts?.signal?.aborted) throw e; }
      }
      if (!tr) throw lastErr || new Error('Bing 翻译不可用');
      out.push(tr);
    }
    return out.join('');
  }

  async function openaiTranslateBatch(texts, target, ctx, ov, opts) {
    const saved = configStore.getConfig().openai || {};
    const base = String(ov?.baseUrl?.trim() || saved.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
    const model = ov?.model?.trim() || saved.model || 'deepseek-chat';
    let apiKey = (typeof ov?.apiKey === 'string' ? ov.apiKey.trim() : '') || saved.apiKey || '';
    if (!apiKey) {
      if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(base)) apiKey = 'ollama';
      else {
        const st = configStore.getKeyMeta().storage;
        throw new Error(st === 'locked' ? '当前 API Key 由桌面端系统加密保存，纯浏览器模式无法解密；请改用桌面端或在「翻译设置」中重新填写'
          : st === 'unreadable' ? '已保存的加密 API Key 无法解密（可能更换了系统用户或设备），请在「翻译设置」里重新填写'
          : '还没有填写 API Key，请在「翻译设置」里配置');
      }
    }
    const tname = targetLanguageName(target), styleSpec = glossaryMod.TRANSLATION_STYLES[glossaryMod.normalizeStyle(ctx?.style)];
    const matched = ctx?.eff ? glossaryMod.filterRelevantTerms(ctx.eff.entries, texts, 40) : [];
    const sys = `你是专业的学术论文翻译助手。把用户给出的 JSON 字符串数组逐条翻译成${tname}。要求：1) 只输出 JSON 字符串数组，长度、顺序与输入完全一致；2) 不要输出任何解释或 Markdown 代码块；3) 保留公式、变量名、代码、参考文献编号、专有名词的原文，必要时在括号里补充${tname}释义；4) ${styleSpec.prompt}${glossaryMod.buildPromptAppendix(matched)}`;
    const raw = await requestRetry(`${base}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, temperature: 0.2, messages: [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify(texts) }] }),
      timeout: posInt(opts?.timeout, 120000), signal: opts?.signal,
    }, posInt(opts?.retries, 2));
    const data = parseJson(raw, '翻译接口返回了无法解析的内容');
    if (data?.error) throw new Error(data.error.message || '翻译接口报错');
    const arr = parseJsonArray(data?.choices?.[0]?.message?.content || '');
    if (arr.length !== texts.length) throw new Error(`模型返回的条数不对（${arr.length}/${texts.length}）`);
    return arr;
  }

  async function translateTexts(texts, opts = {}) {
    const cfg = configStore.getConfig(), list = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : [];
    const noCache = Boolean(opts.noCache), netOpts = {};
    if (Number.isFinite(opts.timeout) && opts.timeout > 0) netOpts.timeout = opts.timeout;
    if (Number.isFinite(opts.retries) && opts.retries > 0) netOpts.retries = opts.retries;
    if (opts.signal) netOpts.signal = opts.signal;
    const passNet = Object.keys(netOpts).length ? netOpts : undefined;
    const ov = opts.openaiOverride && typeof opts.openaiOverride === 'object' ? opts.openaiOverride : null;
    const wanted = opts.service || cfg.service, service = wanted === 'openai' || wanted === 'google' || wanted === 'bing' ? wanted : 'bing';
    const target = opts.target || cfg.targetLang || 'zh-CN', ctx = effectiveGlossary(opts.dir);
    const model = (typeof ov?.model === 'string' && ov.model.trim()) || cfg.openai?.model || '';
    const out = new Array(list.length), pending = [];
    list.forEach((t, i) => {
      const text = t.trim();
      if (!text || !/\p{L}/u.test(text)) { out[i] = t; return; }
      const k = noCache ? '' : cacheKey(service, target, text, { model, style: ctx.style, glossaryHash: ctx.glossaryHash });
      if (!noCache && typeof textCache.get(k) === 'string') out[i] = textCache.get(k);
      else pending.push({ i, text, k });
    });
    if (!pending.length) return out;
    if (service === 'openai') {
      const runGroup = async (g, isRoot) => {
        try { return await openaiTranslateBatch(g.map((p) => p.text), target, ctx, ov, passNet); }
        catch (e) {
          if (opts.signal?.aborted || (g.length === 1 && isRoot)) throw e;
          if (g.length === 1) return [''];
          const mid = g.length >> 1;
          return (await Promise.all([runGroup(g.slice(0, mid), false), runGroup(g.slice(mid), false)])).flat();
        }
      };
      const groups = chunkItems(pending, 4000, 8), results = await mapLimit(groups, 3, (g) => runGroup(g, true));
      groups.forEach((g, gi) => g.forEach((p, j) => { const tr = results[gi][j] || ''; out[p.i] = tr || p.text; if (tr && !noCache) textCache.set(p.k, tr); }));
    } else {
      const allowG = cfg.pdf?.fallbackToGoogle !== false, gFbTimeout = netOpts.timeout ? Math.min(6000, netOpts.timeout) : 6000;
      const primary = service === 'bing' ? (t) => bingTranslate(t, target, passNet) : (t) => googleTranslate(t, target, passNet);
      const secondary = service === 'bing' ? (allowG ? (t) => googleTranslate(t, target, { timeout: gFbTimeout, retries: 1, signal: netOpts.signal }) : null) : (t) => bingTranslate(t, target, passNet);
      const translateOne = async (txt) => {
        try { return await primary(txt); }
        catch (e) { if (!secondary || opts.signal?.aborted) return { error: e, primary: e }; try { return await secondary(txt); } catch (e2) { return { error: e2, primary: e }; } }
      };
      const maxPack = service === 'bing' ? 800 : 1500;
      const packs = pending.length === 1 ? [pending] : chunkItems(pending, maxPack, 20, PACK_SEP.length, (p) => p.text.length > maxPack || PACK_SPLIT_RE.test(p.text));
      const flat = (await mapLimit(packs, 3, async (pack) => {
        if (pack.length === 1) return [await translateOne(pack[0].text)];
        const joined = await translateOne(pack.map((p) => p.text).join(PACK_SEP));
        if (typeof joined === 'string') {
          const parts = joined.split(PACK_SPLIT_RE);
          if (parts.length === pack.length && parts.every((s) => s.trim())) return parts.map((s) => s.trim());
        }
        return opts.signal?.aborted ? pack.map(() => joined) : mapLimit(pack, 3, (p) => translateOne(p.text));
      })).flat();
      let failed = 0, sample = null;
      flat.forEach((tr, j) => {
        const p = pending[j];
        if (tr && typeof tr === 'object' && tr.error) { out[p.i] = p.text; failed++; if (!sample) sample = tr; return; }
        out[p.i] = tr || p.text; if (tr && !noCache) textCache.set(p.k, tr);
      });
      if (failed && failed === pending.length) {
        const detail = [sample?.primary?.message && `Bing: ${sample.primary.message}`, sample?.error?.message && `Google: ${sample.error.message}`].filter(Boolean).join(' / ');
        throw new Error(`翻译服务暂时不可用${detail ? `（${detail}）` : '（Bing / Google 都被限流了）'}，请稍后重试或改用 API Key`);
      }
    }
    if (!noCache) scheduleCacheSave();
    return out;
  }

  async function youdaoLookup(word, signal) {
    const body = await requestRetry(`https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}`, { timeout: 3000, signal, headers: { 'User-Agent': BING_UA, Accept: 'application/json,text/plain,*/*' } }, 1);
    const w = JSON.parse(body)?.ec?.word?.[0];
    if (!w) return null;
    const meanings = [];
    for (const tr of w.trs || []) for (const t of tr.tr || []) for (const it of t.l?.i || []) if (typeof it === 'string' && it.trim()) meanings.push(it.trim());
    return meanings.length ? { phonetic: w.usphone || w.ukphone || '', meanings } : null;
  }

  const readCachedDict = (key) => {
    const v = textCache.get(key);
    if (!v) return null;
    if (typeof v === 'object') return v;
    try { const obj = JSON.parse(v); if (obj && typeof obj === 'object') { textCache.set(key, obj); return obj; } } catch (_) { textCache.delete(key); }
    return null;
  };

  async function dictLookup(text, opts = {}) {
    const cfg = configStore.getConfig(), q = String(text || '').replace(/\s+/g, ' ').trim();
    if (!q) throw Object.assign(new Error('缺少查询参数 word（没有要查询的内容）'), { code: 'bad-request' });
    if (q.length > 80) throw Object.assign(new Error('参数 word 一次最多查询 80 个字符'), { code: 'bad-request' });
    const ctx = effectiveGlossary(opts.dir), low = q.toLowerCase();
    const glossHit = ctx.eff.byLower.get(low) || (SINGLE_ASCII_RE.test(q) ? ctx.eff.byLower.get(lemmatizeEnglish(low, (c) => ctx.eff.byLower.has(c))) : null);
    if (glossHit) return { word: q, phonetic: '', meanings: [glossHit.keepOriginal ? `${glossHit.source}（术语表：保持原文）` : glossHit.target], source: 'glossary' };

    const svc = cfg.service || 'bing', model = cfg.openai?.model || '';
    const svcKey = svc === 'openai' ? `${svc}|${model}|${ctx.style}|${ctx.glossaryHash}` : svc;
    const sharedKey = `dict|${cfg.targetLang}|${low}`, fallbackKey = `dict|${cfg.targetLang}|${svcKey}|${low}`;
    const cached = readCachedDict(sharedKey) || readCachedDict(fallbackKey);
    if (cached) return cached;
    const isZh = /^zh/i.test(cfg.targetLang);
    if (isZh && SINGLE_ASCII_RE.test(q)) { const local = offlineDictLookup(q); if (local) return local; }
    if (opts.signal?.aborted) throw abortErr(opts.signal);

    return joinInflight(inflightDict, fallbackKey, opts.signal, async (sig) => {
      const canYoudao = isZh && q.length <= 32 && q.split(' ').length <= 2 && /^[A-Za-z][A-Za-z'’\- ]*$/.test(q);
      const trKey = cacheKey(svc, cfg.targetLang, q, { model, style: ctx.style, glossaryHash: ctx.glossaryHash });
      const runFallback = () => {
        const hitTr = textCache.get(trKey);
        if (typeof hitTr === 'string' && hitTr.trim() && hitTr.trim().toLowerCase() !== low) return Promise.resolve({ word: q, phonetic: '', meanings: [hitTr], source: 'translate', _skip: false });
        return translateTexts([q], { dir: opts.dir, timeout: svc === 'openai' ? 10000 : 5000, retries: 1, noCache: true, signal: sig }).then((tr) => {
          const rawTr = String(tr[0] || '').trim();
          return { word: q, phonetic: '', meanings: [tr[0] || q], source: 'translate', _skip: !rawTr || rawTr.toLowerCase() === low };
        });
      };
      let result = null, fallbackRan = false, fallbackErr = null;
      if (canYoudao) {
        const yTask = youdaoLookup(q, sig).then((y) => (y ? { word: q, phonetic: y.phonetic, meanings: y.meanings, source: 'youdao' } : null)).catch(() => null);
        let hedgeTimer = null, fastY;
        try { fastY = await Promise.race([yTask, new Promise((r) => { hedgeTimer = setTimeout(() => r(undefined), 250); hedgeTimer.unref?.(); })]); }
        finally { if (hedgeTimer) clearTimeout(hedgeTimer); }
        if (fastY) result = fastY;
        else if (fastY === undefined) {
          fallbackRan = true;
          const tTask = runFallback().catch((e) => { fallbackErr = e; return null; });
          const usableT = tTask.then((v) => (v && !v._skip ? v : null));
          result = (await Promise.race([yTask.then((v) => v || usableT), usableT.then((v) => v || yTask)])) || (await yTask) || (await tTask);
        }
      }
      if (!result) { if (fallbackRan && fallbackErr) throw fallbackErr; result = await runFallback(); }
      if (result._skip) { delete result._skip; result.cacheable = false; }
      else { textCache.set(result.source === 'youdao' ? sharedKey : fallbackKey, result); scheduleCacheSave(); }
      return result;
    });
  }

  async function detectLanguage(text, opts = {}) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return { lang: '', source: 'none' };
    const script = detectScriptLang(s);
    if (script) return { lang: script, source: 'script' };
    if (!opts.localOnly) {
      try {
        const url = `https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(s.slice(0, 1200))}`;
        const data = JSON.parse(await requestRetry(url, { timeout: Math.min(posInt(opts.timeout, 1500), 1500), signal: opts.signal }, Number.isFinite(opts.retries) ? opts.retries : 1));
        const full = String((Array.isArray(data) && typeof data[2] === 'string' ? data[2] : '')).replace('_', '-');
        if (/^[a-z]{2,3}(-[A-Za-z]{2,8})?$/i.test(full)) { const b = baseLang(full); return { lang: LANGS[full] ? full : LANGS[b] ? b : full, source: 'google' }; }
      } catch (_) {}
    }
    return { lang: heuristicLang(s) || 'en', source: 'heuristic' };
  }

  return { translateTexts, dictLookup, detectLanguage, parseGoogleBody };
}

module.exports = { createEngines, parseGoogleBody };
