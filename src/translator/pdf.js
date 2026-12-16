'use strict';

/** PDF 文本/结构化抽取与 PDF 翻译（pdf2zh 调度、缓存键与三段自动回退） */
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), cp = require('node:child_process');
const pdfLayout = require(path.join(__dirname, '..', 'shared', 'pdf_layout'));
const { isBingPdfFailureText, isWrapperFailureText, buildGoogleFallbackArgs, validatePdfInputPath, buildPdf2zhArgs, buildPdf2zhEnv } = require('./pdf_args');

const readPy = (name) => fs.readFileSync(path.join(__dirname, 'python', name), 'utf8').replace(/\r\n/g, '\n');
const PDF_PAGES_EXTRACT_SCRIPT = readPy('pdf_pages_extract.py');
const PDF2ZH_WRAPPER_SCRIPT = readPy('pdf2zh_wrapper.py');
const PDF_TEXT_EXTRACT_SCRIPT =
  'import fitz,json,sys;d=fitz.open(sys.argv[1]);n=int(sys.argv[2]) if len(sys.argv)>2 and sys.argv[2].isdigit() else 0;' +
  'print(json.dumps([d[i].get_text() for i in range(min(len(d),n) if n>0 else len(d))],ensure_ascii=False))';

const API_KEY_ERRORS = {
  locked: '当前 API Key 由桌面端系统加密保存，纯浏览器模式无法解密；请改用桌面端或在「翻译设置」中重新填写',
  unreadable: '已保存的加密 API Key 无法解密（可能更换了系统用户或设备），请在「翻译设置」里重新填写',
};
const SERVICE_LABELS = { google: 'Google 免费翻译', bing: 'Bing 免费翻译（长段自动分块）', openai: 'OpenAI 兼容接口' };
const OPENAI_HINT = 'OpenAI 兼容接口（DeepSeek / GPT / 本地 Ollama）';
const DEFAULT_ADVICE = `建议：请打开右上角「翻译设置」将服务切换为稳定的 ${OPENAI_HINT} 或 Google 后重试。`;

function formatBingFailure(kind, sec, tail) {
  const table = {
    timeout: [`Bing 网页翻译失败，自动回退 Google 后在 ${sec} 秒内无响应（可能当前网络无法直连 Google），已快速中止。`, `建议：可在「翻译设置」关闭「Bing 失败时自动回退 Google」省去等待，或切换为 ${OPENAI_HINT}。`],
    skipped: ['Bing 网页翻译鉴权或请求失败；当前已关闭自动回退 Google，已快速中止。', `建议：可在「翻译设置」切换为 ${OPENAI_HINT}，或在可访问 Google 的网络下开启自动回退。`],
    fallback: ['Bing 网页翻译鉴权或请求失败，自动切换 Google 免费翻译重试后仍未生成输出 PDF。', DEFAULT_ADVICE],
    default: ['Bing 网页翻译鉴权或请求失败，PDF 翻译未能生成输出文件。', DEFAULT_ADVICE],
  };
  const [reason, advice] = table[kind] || table.default;
  return `${reason}\n${advice}\n说明：此失败已隔离，正文双语翻译、TTS 朗读与其它文档阅读功能不受影响。${tail ? '\n' + tail : ''}`;
}

function createPdf({ configStore, runtime, detectLanguage }) {
  const { PDF_CACHE_DIR, ensureDir, pdfLangCode, langInfo } = configStore;
  const { findPdf2zh, findPdf2zhPython, toolPythonPath, createJob, pushLog, publicJob, trackChild, killChild } = runtime;
  let activePdfJob = null;

  const pyArgs = (script, file, opts) => (Number(opts?.maxPages) > 0 ? ['-c', script, file, String(Math.floor(opts.maxPages))] : ['-c', script, file]);
  const pdfService = () => { const cfg = configStore.getConfig(), s = cfg.pdf.service || cfg.service; return s === 'openai' || s === 'google' ? s : 'bing'; };
  const abortActivePdfJob = () => { if (activePdfJob?.status === 'running') activePdfJob.cancelled = true; };

  function runPdfPythonJson(args, label) {
    return new Promise((resolve, reject) => {
      const py = findPdf2zhPython() || toolPythonPath();
      if (!py || !fs.existsSync(py)) return reject(Object.assign(new Error('需要先安装 PDF 引擎'), { code: 'engine-missing' }));
      cp.execFile(py, args, {
        encoding: 'utf8', maxBuffer: 40 * 1024 * 1024, timeout: 60000, windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      }, (err, stdout) => {
        if (err) return reject(new Error(`${label}读取失败：${err.message}`));
        try {
          const s = String(stdout || ''), a = s.indexOf('['), b = s.lastIndexOf(']');
          if (a < 0 || b <= a) throw new Error('empty');
          resolve(JSON.parse(s.slice(a, b + 1)));
        } catch (_) { reject(new Error(`${label}解析失败`)); }
      });
    });
  }

  const extractPdfText = (file, opts) => runPdfPythonJson(pyArgs(PDF_TEXT_EXTRACT_SCRIPT, file, opts), 'PDF 文本');
  async function extractPdfPages(file, opts) {
    const rawPages = await runPdfPythonJson(pyArgs(PDF_PAGES_EXTRACT_SCRIPT, file, opts), 'PDF 结构化');
    return rawPages.map((pg, idx) =>
      Array.isArray(pg?.blocks) ? pg : pdfLayout.extractPageBlocks(pg?.items || [], { width: pg?.width || 600, height: pg?.height || 800 }, pg?.page || idx + 1)
    );
  }
  async function detectPdfLanguage(file) {
    try {
      const pages = await extractPdfText(file, { maxPages: 3 });
      return (await detectLanguage(pages.slice(0, 3).join(' ').slice(0, 4000), { localOnly: true })).lang || 'en';
    } catch (_) { return 'en'; }
  }

  function fileKey(file, service) {
    const cfg = configStore.getConfig();
    let st;
    try { st = fs.statSync(file); } catch (_) { return ''; }
    return crypto.createHash('sha1')
      .update([path.resolve(file), st.size, Math.round(st.mtimeMs), service, cfg.sourceLang, cfg.targetLang, 'v2'].join('|'))
      .digest('hex').slice(0, 20);
  }

  function findOutputs(key) {
    const dir = path.join(PDF_CACHE_DIR, key), out = { dual: '', mono: '', dir }, pdfs = [];
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
    for (const f of entries) {
      const full = path.join(dir, f.name);
      if (f.isFile() && /\.pdf$/i.test(f.name)) pdfs.push(full);
      else if (f.isDirectory()) try { for (const g of fs.readdirSync(full)) if (/\.pdf$/i.test(g)) pdfs.push(path.join(full, g)); } catch (_) {}
    }
    for (const p of pdfs) {
      const base = path.basename(p).toLowerCase();
      if (/-dual\.pdf$/.test(base)) out.dual = p; else if (/-mono\.pdf$/.test(base)) out.mono = p;
    }
    return out;
  }

  function outputUrls(key) {
    const o = findOutputs(key), q = encodeURIComponent(key);
    return { key, dual: o.dual ? `/api/pdf-result?key=${q}&kind=dual` : '', mono: o.mono ? `/api/pdf-result?key=${q}&kind=mono` : '' };
  }
  function getPdfFile(key, kind) {
    const k = String(key || '');
    return /^[a-f0-9]{8,40}$/i.test(k) ? (kind === 'mono' ? findOutputs(k).mono : findOutputs(k).dual) : '';
  }
  function cachedPdf(file) {
    const key = fileKey(file, pdfService()), urls = key ? outputUrls(key) : null;
    return urls && (urls.dual || urls.mono) ? urls : null;
  }
  function currentPdfJob(file) {
    const key = fileKey(String(file || ''), pdfService());
    if (!key) return { job: null, output: null };
    const output = outputUrls(key);
    if (activePdfJob?.status === 'running' && activePdfJob.meta.key === key) return { job: publicJob(activePdfJob), output };
    return { job: null, output: output.dual || output.mono ? output : null };
  }
  function cancelPdfJob(id) {
    const job = activePdfJob;
    if (!job || job.status !== 'running' || (id && String(id) !== String(job.id))) return publicJob(job);
    Object.assign(job, { cancelled: true, status: 'error', error: '已取消翻译', endedAt: Date.now() });
    job.log.push('用户取消了翻译，正在终止 pdf2zh');
    if (job.child) killChild(job.child);
    activePdfJob = null;
    return publicJob(job);
  }

  function validatePdfLanguages(configSource, detectedLang, targetLang) {
    const detectedCode = pdfLangCode(detectedLang || 'en'), targetCode = pdfLangCode(targetLang || 'zh-CN');
    const explicitSrc = Boolean(configSource && configSource !== 'auto');
    const sourceCode = explicitSrc ? pdfLangCode(configSource) : detectedCode;
    if (sourceCode === targetCode) {
      return { ok: false, sourceCode, targetCode, detectedCode, error: `原文语言与译文语言相同（均为 ${targetCode}），请在「翻译设置」中调整原文或译文语言。` };
    }
    if (explicitSrc && detectedCode === targetCode && detectedCode !== sourceCode) {
      const dName = (langInfo(detectedLang) || langInfo(detectedCode))?.name || detectedCode;
      const sName = langInfo(configSource)?.name || sourceCode, tName = langInfo(targetLang)?.name || targetCode;
      return { ok: false, sourceCode, targetCode, detectedCode, error: `检测到 PDF 原文为「${dName}」，与当前译文语言相同（当前设置为 ${sName} → ${tName}）。请在「翻译设置」中将原文语言改为「自动检测」并调整译文语言。` };
    }
    return { ok: true, sourceCode, targetCode, detectedCode };
  }

  const clearJobHandles = (job, timer) => { clearTimeout(timer); job.child = null; if (activePdfJob === job) activePdfJob = null; };

  async function startPdfTranslate(file, opts) {
    const cfg = configStore.getConfig(), keyMeta = configStore.getKeyMeta();
    const o = opts || {}, force = Boolean(o.force), p = validatePdfInputPath(file), exe = findPdf2zh();
    if (!exe) throw Object.assign(new Error('PDF 翻译引擎尚未安装'), { code: 'engine-missing' });
    const service = pdfService();
    if (service === 'openai' && !cfg.openai.apiKey && API_KEY_ERRORS[keyMeta.storage]) {
      throw Object.assign(new Error(API_KEY_ERRORS[keyMeta.storage]), { code: 'bad-request' });
    }
    const key = fileKey(p, service), cached = outputUrls(key);
    if (!force && (cached.dual || cached.mono)) {
      const job = Object.assign(createJob('pdf', { file: p, key, service, cached: true }), { status: 'done', progress: 100, endedAt: Date.now() });
      job.log.push('使用已有缓存');
      return { job: publicJob(job), output: cached, cached: true };
    }
    if (activePdfJob?.status === 'running') {
      if (activePdfJob.meta.key === key) return { job: publicJob(activePdfJob), output: outputUrls(key) };
      throw Object.assign(new Error('已有 PDF 正在翻译，请等它完成'), { code: 'busy', job: publicJob(activePdfJob) });
    }

    const outDir = path.join(PDF_CACHE_DIR, key);
    ensureDir(outDir);
    const job = createJob('pdf', { file: p, key, service });
    activePdfJob = job;
    job.log.push('引擎：' + exe);

    const detected = await detectPdfLanguage(p), curCfg = configStore.getConfig();
    const langCheck = validatePdfLanguages(curCfg.sourceLang, detected, curCfg.targetLang);
    if (!langCheck.ok) {
      Object.assign(job, { status: 'error', error: langCheck.error, endedAt: Date.now() });
      activePdfJob = null;
      throw Object.assign(new Error(langCheck.error), { code: 'lang-mismatch' });
    }
    const { sourceCode, targetCode } = langCheck;
    Object.assign(job.meta, { source: sourceCode, target: targetCode });
    job.log.push(`语言：${sourceCode} → ${targetCode}`, '服务：' + (SERVICE_LABELS[service] || SERVICE_LABELS.openai));
    if (job.status !== 'running') return { job: publicJob(job), output: outputUrls(key) };
    if (force) for (const f of Object.values(findOutputs(key)).slice(0, 2)) if (f) try { fs.unlinkSync(f); } catch (_) {}

    const args = buildPdf2zhArgs({ file: p, outDir, sourceCode, targetCode, service, force, extraArgs: curCfg.pdf.extraArgs });
    const env = buildPdf2zhEnv(curCfg, service);
    const fallbackToGoogle = typeof o.fallbackToGoogle === 'boolean' ? o.fallbackToGoogle : curCfg.pdf.fallbackToGoogle !== false;
    const rawSec = Number(curCfg.pdf.fallbackTimeoutSec);
    const fallbackTimeoutSec = Number.isFinite(rawSec) ? Math.max(5, Math.min(120, Math.round(rawSec))) : 15;
    const googleFallbackTimeoutMs = Number(o.googleFallbackTimeoutMs) > 0 ? Math.round(Number(o.googleFallbackTimeoutMs)) : fallbackTimeoutSec * 1000;
    Object.assign(job.meta, { activeService: service, phase: service === 'bing' ? 'bing-wrapper' : 'direct', fallbackEnabled: fallbackToGoogle, fallbackTimeoutSec });

    const timer = setTimeout(() => {
      if (job.status !== 'running') return;
      job.cancelled = true; job.log.push('翻译超时（45 分钟），已终止'); killChild(job.child);
    }, 45 * 60 * 1000);
    timer.unref?.();

    let usedNativeFallback = false, usedGoogleFallback = false;
    const finishError = (msg) => { Object.assign(job, { status: 'error', error: msg, endedAt: Date.now() }); clearJobHandles(job, timer); };
    const tryNativeFallback = (phase) => {
      if (phase !== 'bing-wrapper' || usedNativeFallback || !exe) return false;
      usedNativeFallback = true; job.meta.wrapperFallback = true;
      job.log.push('[FolioPrism] Bing 包装注入不兼容，已回退原生 pdf2zh 执行');
      spawnPdfChild(exe, args, 'bing-native');
      return true;
    };

    function spawnPdfChild(cmd, cArgs, phase) {
      if (job.cancelled || job.status !== 'running') return;
      job.meta.phase = phase;
      job.meta.activeService = phase === 'google-fallback' ? 'google' : service;
      if (phase === 'bing-native' || phase === 'google-fallback') job.progress = 0;
      let child;
      try { child = cp.spawn(cmd, cArgs, { cwd: outDir, env, windowsHide: true }); }
      catch (e) { if (!tryNativeFallback(phase)) finishError('启动 pdf2zh 失败：' + e.message); return; }
      job.child = trackChild(child);

      let phaseSettled = false, phaseTimedOut = false, phaseTimer = null;
      const clearPhaseTimer = () => { if (phaseTimer) { clearTimeout(phaseTimer); phaseTimer = null; } };
      if (phase === 'google-fallback') {
        phaseTimer = setTimeout(() => {
          if (phaseSettled || job.cancelled || job.status !== 'running') return;
          phaseTimedOut = true; job.meta.fallbackTimedOut = true;
          job.log.push(`[FolioPrism] Google 回退超时（${fallbackTimeoutSec} 秒内无进度，可能当前网络无法直连 Google），已快速中止`);
          killChild(child); onPhaseDone(1, null);
        }, googleFallbackTimeoutMs);
        phaseTimer.unref?.();
      }

      const phaseLog = [];
      const onData = (d) => {
        const s = d.toString();
        pushLog(job, s);
        if (phaseTimer && (s.match(/(\d{1,3})%/g) || []).some((tok) => parseInt(tok, 10) > 0)) clearPhaseTimer();
        for (const line of s.split(/\r\n|\n|\r/)) if (line.trim()) phaseLog.push(line.slice(0, 500));
        if (phaseLog.length > 200) phaseLog.splice(0, phaseLog.length - 200);
      };
      child.stdout?.on('data', onData); child.stderr?.on('data', onData);

      const onPhaseDone = (code, spawnErr) => {
        if (phaseSettled) return;
        phaseSettled = true; clearPhaseTimer();
        if (job.cancelled || job.status !== 'running') return clearJobHandles(job, timer);
        const urls = outputUrls(key);
        if (urls.dual || urls.mono) {
          Object.assign(job, { status: 'done', progress: 100, endedAt: Date.now() });
          job.log.push(phase === 'google-fallback' ? '翻译完成（通过 Google 回退通道）' : '翻译完成');
          return clearJobHandles(job, timer);
        }
        const phaseText = phaseLog.join('\n') + (spawnErr ? '\n' + spawnErr.message : '');
        if (isWrapperFailureText(phaseText, code, spawnErr) && tryNativeFallback(phase)) return;
        if (service === 'bing' && (phase === 'bing-wrapper' || phase === 'bing-native') && !usedGoogleFallback && isBingPdfFailureText(phaseText)) {
          if (fallbackToGoogle) {
            usedGoogleFallback = true; job.meta.fallbackService = 'google';
            job.log.push(`[FolioPrism] Bing 网页翻译鉴权或请求失败，已自动切换 Google 免费翻译重试（首进度超时 ${fallbackTimeoutSec} 秒）`);
            return spawnPdfChild(exe, buildGoogleFallbackArgs(args), 'google-fallback');
          }
          job.meta.fallbackSkipped = true;
          job.log.push('[FolioPrism] Bing 网页翻译失败；已关闭自动回退 Google，快速中止');
        }
        const tail = job.log.slice(-8).join('\n');
        if (spawnErr) return finishError('启动 pdf2zh 失败：' + spawnErr.message + (tail ? '\n' + tail : ''));
        if (service === 'bing' && (usedGoogleFallback || isBingPdfFailureText(phaseText))) {
          const kind = phaseTimedOut ? 'timeout' : job.meta.fallbackSkipped ? 'skipped' : usedGoogleFallback ? 'fallback' : 'default';
          return finishError(formatBingFailure(kind, fallbackTimeoutSec, tail));
        }
        finishError(code === 0 ? 'pdf2zh 结束了，但没有找到输出 PDF。\n' + tail : `pdf2zh 退出码 ${code}\n${tail}`);
      };
      child.on('error', (e) => onPhaseDone(null, e));
      child.on('close', (code) => onPhaseDone(code, null));
    }

    const py = service === 'bing' ? findPdf2zhPython() : '';
    if (service === 'bing' && py) spawnPdfChild(py, ['-u', '-c', PDF2ZH_WRAPPER_SCRIPT, ...args], 'bing-wrapper');
    else spawnPdfChild(exe, args, service === 'bing' ? 'bing-native' : 'direct');
    return { job: publicJob(job), output: outputUrls(key) };
  }

  return {
    extractPdfText, extractPdfPages, detectPdfLanguage, startPdfTranslate, cachedPdf, currentPdfJob,
    cancelPdfJob, outputUrls, getPdfFile, validatePdfLanguages, getActivePdfJob: () => activePdfJob, abortActivePdfJob,
  };
}

module.exports = { createPdf, PDF2ZH_WRAPPER_SCRIPT, PDF_PAGES_EXTRACT_SCRIPT };
