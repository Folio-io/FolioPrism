/* ==========================================================================
   FolioPrism（棱阅）—— PDF 原版预览、缩放同步、pdf2zh 任务轮询与本地 Blob 预览
   ========================================================================== */

import { $, $$, escapeHtml, escapeAttr, baseName, toast } from '../core/dom.js';
import { state, actions, getOpenSeq } from '../core/state.js';
import { api, apiPost, rawUrl } from '../core/api.js';
import { clearToc } from './prose.js';
import { attachPdfFlowController } from './pdf-flow.js';

export function effectivePdfZoom() {
  return Math.max(50, Math.min(300, Math.round((Number(state.pdfZoom) || 100) * (Number(state.systemTextScale) || 1))));
}

export function buildPdfFrameUrl(baseUrl, zoomPct, bustToken) {
  const raw = String(baseUrl || '');
  if (!raw) return '';
  const z = Math.max(50, Math.min(300, Math.round(Number(zoomPct) || 100)));
  if (raw.startsWith('blob:')) return raw.replace(/#.*$/, '') + '#zoom=' + z;
  try {
    const u = new URL(raw, location.origin);
    u.searchParams.set('_z', String(z));
    if (bustToken) u.searchParams.set('_t', String(bustToken));
    else u.searchParams.delete('_t');
    u.hash = 'zoom=' + z;
    return u.toString();
  } catch (_) {
    return raw.replace(/#.*$/, '') + '#zoom=' + z;
  }
}

function mountPdfShell({ titleHtml, extraActionsHtml, extraHeaderHtml, initUrl, filePath, alive, localSource, isLocal, onExitFlow }) {
  document.body.classList.add('pdf-view');
  const c = $('#content'), initZoom = effectivePdfZoom();
  const wrap = document.createElement('div');
  wrap.className = 'pdf-wrap';
  wrap.innerHTML =
    `<div class="pdf-bar"><span class="pdf-name">${titleHtml}</span><div class="pdf-actions">` +
    `<span class="pdf-zoom-group" title="缩放 PDF（或使用 视图 → 增大/减小字号）">` +
    `<button type="button" class="btn btn-mini" id="pdf-zoom-dec" aria-label="缩小 PDF">A-</button>` +
    `<span class="pdf-zoom-val" id="pdf-zoom-val">${initZoom}%</span>` +
    `<button type="button" class="btn btn-mini" id="pdf-zoom-inc" aria-label="放大 PDF">A+</button></span>` +
    `<button class="btn btn-mini" id="pdf-read">🔊 朗读</button>` +
    `<button class="btn btn-mini" id="pdf-flow-toggle" title="切换为可逐页翻译、逐段翻译与逐段朗读的流式阅读视图">流式阅读</button>` +
    `${extraActionsHtml}</div></div>${extraHeaderHtml || ''}` +
    `<div class="pdf-frames" id="pdf-frames">` +
    `<iframe class="pdf-frame active" data-frame="src" data-zoom="${initZoom}" data-version="0" src="${escapeAttr(buildPdfFrameUrl(initUrl, initZoom))}"></iframe>` +
    `</div><div class="pdf-flow" id="pdf-flow" hidden></div>`;
  c.innerHTML = '';
  c.appendChild(wrap);
  clearToc();

  const frames = $('#pdf-frames'), flowRoot = $('#pdf-flow'), flowToggleBtn = $('#pdf-flow-toggle');
  const zoomValEl = $('#pdf-zoom-val');
  flowRoot?.style?.setProperty?.('--pdf-flow-scale', String(initZoom / 100));
  $('#pdf-read')?.addEventListener('click', () => actions.startArticle?.());
  $('#pdf-zoom-dec')?.addEventListener('click', () => actions.stepPdfZoom?.(-1));
  $('#pdf-zoom-inc')?.addEventListener('click', () => actions.stepPdfZoom?.(1));

  const { clearFlowTranslations } = attachPdfFlowController({
    filePath, frames, flowRoot, flowToggleBtn, alive, localSource, isLocal, onExitFlow,
  });
  return { frames, flowRoot, zoomValEl, clearFlowTranslations };
}

export function renderPdf(filePath) {
  const url = rawUrl(filePath);
  const alive = () => state.currentFile === filePath;
  let current = { src: url, dual: '', mono: '' };
  let currentMode = 'src', hasTranslated = false, renderVersion = 0, cancelled = false, currentJobId = '';

  const extraActionsHtml =
    '<button class="btn btn-mini btn-primary" id="pdf-translate">双语翻译</button>' +
    '<span class="pdf-modes" id="pdf-modes" hidden><button type="button" data-mode="src">原文</button><button type="button" data-mode="dual" class="active">双语</button><button type="button" data-mode="mono">译文</button></span>' +
    '<button type="button" class="btn btn-mini" id="pdf-new-window">新窗口打开</button>';
  const extraHeaderHtml =
    '<div class="pdf-progress" id="pdf-progress" hidden><div class="pdf-progress-bar"><i id="pdf-progress-fill"></i></div>' +
    '<span class="pdf-progress-text" id="pdf-progress-text">准备中…</span>' +
    '<button type="button" class="btn btn-mini" id="pdf-cancel" hidden>取消</button>' +
    '<button type="button" class="btn btn-mini" id="pdf-log-toggle">日志</button></div>' +
    '<pre class="pdf-log" id="pdf-log" hidden></pre>';

  let setModeRef = null;
  const { frames, flowRoot, zoomValEl, clearFlowTranslations } = mountPdfShell({
    titleHtml: escapeHtml(baseName(filePath)),
    extraActionsHtml, extraHeaderHtml, initUrl: url, filePath, alive, isLocal: false,
    onExitFlow: () => setModeRef?.(currentMode),
  });

  const btn = $('#pdf-translate'), modes = $('#pdf-modes'), progress = $('#pdf-progress');
  const fill = $('#pdf-progress-fill'), ptext = $('#pdf-progress-text'), log = $('#pdf-log');
  const cancelBtn = $('#pdf-cancel');

  function frameFor(name) {
    const z = effectivePdfZoom();
    const targetUrl = buildPdfFrameUrl(current[name] || url, z, name === 'src' ? '' : renderVersion);
    let f = $$('.pdf-frame', frames).find((x) => x.dataset.frame === name) || null;
    if (!f) {
      f = document.createElement('iframe');
      f.className = 'pdf-frame';
      Object.assign(f.dataset, { frame: name, zoom: String(z), version: String(renderVersion) });
      f.src = targetUrl;
      frames.appendChild(f);
    } else if (f.dataset.zoom !== String(z) || (name !== 'src' && f.dataset.version !== String(renderVersion)) || !(f.src || f.getAttribute?.('src'))) {
      f.dataset.zoom = String(z);
      f.dataset.version = String(renderVersion);
      f.src = targetUrl;
    }
    return f;
  }

  function setMode(name) {
    if (name !== 'src' && !current[name]) name = 'src';
    currentMode = name;
    const active = frameFor(name);
    $$('.pdf-frame', frames).forEach((x) => x.classList.toggle('active', x === active));
    $$('button', modes).forEach((b) => b.classList.toggle('active', b.dataset.mode === name));
  }
  setModeRef = setMode;

  state.onPdfZoomChanged = (z) => {
    if (!alive()) return;
    if (zoomValEl) zoomValEl.textContent = z + '%';
    flowRoot?.style?.setProperty?.('--pdf-flow-scale', String(z / 100));
    if (!state.pdfFlow?.active) setMode(currentMode);
  };

  $$('button', modes).forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('#pdf-log-toggle')?.addEventListener('click', () => { log.hidden = !log.hidden; });

  function paintJob(job) {
    const j = job || {}, meta = j.meta || {}, pct = j.status === 'done' ? 100 : j.progress || 0;
    fill.style.width = pct + '%';
    ptext.textContent = j.status === 'done' ? (meta.fallbackService === 'google' ? '翻译完成（Google 回退通道）' : '翻译完成')
      : j.status === 'error' ? (meta.fallbackTimedOut ? 'Google 回退超时已中止' : meta.fallbackSkipped ? 'Bing 翻译失败（未回退 Google）' : '翻译失败')
        : meta.phase === 'google-fallback' ? (pct > 0 ? `Bing 失败，Google 回退翻译中 ${pct}%` : 'Bing 失败，正尝试 Google 回退通道…')
          : meta.phase === 'bing-native' && meta.wrapperFallback ? (pct > 0 ? `已回退原生引擎翻译中 ${pct}%` : 'Bing 包装不兼容，已回退原生 pdf2zh…')
            : pct > 0 ? `翻译中 ${pct}%` : '解析 PDF…（首次会下载字体，请稍候）';
    log.textContent = (j.log || []).join('\n');
    if (!log.hidden) log.scrollTop = log.scrollHeight;
  }

  function resetBtn(retryLabel = '双语翻译') {
    progress.hidden = cancelBtn.hidden = true;
    btn.disabled = false;
    btn.textContent = hasTranslated ? '重新翻译' : retryLabel;
  }

  function finish(output, forced, job) {
    hasTranslated = true;
    resetBtn();
    if (forced) renderVersion++;
    if (output) { current.dual = output.dual || current.dual; current.mono = output.mono || current.mono; }
    if (current.dual || current.mono) {
      modes.hidden = false;
      setMode(current.dual ? 'dual' : 'mono');
      toast(job?.meta?.fallbackService === 'google'
        ? '双语 PDF 已通过 Google 回退通道生成，可在上方切换 原文 / 双语 / 译文'
        : '双语 PDF 已生成，可在上方切换 原文 / 双语 / 译文');
    } else toast('没有拿到译文文件', 'err');
  }

  function poll(jobId, forced) {
    currentJobId = jobId || '';
    let errors = 0;
    const tick = async () => {
      if (cancelled || !alive()) return;
      try {
        const r = await api('/api/pdf-translate/status', { id: jobId });
        if (cancelled || !alive()) return;
        paintJob(r.job);
        if (r.output) { current.dual = r.output.dual || current.dual; current.mono = r.output.mono || current.mono; }
        if (r.job.status === 'running') { setTimeout(tick, 1500); return; }
        if (r.job.status === 'done') return finish(r.output, forced, r.job);
        btn.disabled = false; btn.textContent = hasTranslated ? '重新翻译' : '重试翻译';
        ptext.textContent = '翻译失败'; cancelBtn.hidden = true; log.hidden = false;
        toast('翻译失败：' + String(r.job.error || '未知错误').split('\n')[0], 'err');
      } catch (e) {
        if (cancelled || !alive()) return;
        if (++errors > 3) { resetBtn('重试翻译'); toast('翻译状态获取失败：' + e.message, 'err'); return; }
        setTimeout(tick, 2000);
      }
    };
    tick();
  }

  btn.addEventListener('click', async () => {
    const force = hasTranslated;
    cancelled = false; btn.disabled = true; btn.textContent = '翻译中…';
    progress.hidden = cancelBtn.hidden = cancelBtn.disabled = false;
    fill.style.width = '0%'; ptext.textContent = '准备中…'; log.textContent = '';
    try {
      const r = await apiPost('/api/pdf-translate', { path: filePath, force });
      if (!alive()) return;
      if (r.job?.id) currentJobId = r.job.id;
      if (r.output) { current.dual = r.output.dual || ''; current.mono = r.output.mono || ''; }
      if (r.cached && !force) { paintJob(r.job); return finish(r.output, false, r.job); }
      poll(r.job.id, force);
    } catch (e) {
      if (!alive()) return;
      const code = e.data?.code || '';
      if (code === 'engine-missing') { resetBtn(); toast('还没安装 PDF 翻译引擎，正在打开设置…', 'warn'); actions.openTranslateSettings?.(true); }
      else if (code === 'lang-mismatch') { resetBtn(); toast(e.message, 'warn'); actions.openTranslateSettings?.(false); }
      else if (code === 'busy') { resetBtn(); toast('已有另一个 PDF 正在翻译，请等它完成后再试', 'warn'); }
      else { resetBtn('重试翻译'); toast('翻译启动失败：' + e.message, 'err'); }
    }
  });

  $('#pdf-new-window')?.addEventListener('click', async () => {
    try {
      const r = await apiPost('/api/ticket', { path: filePath });
      if (!r?.url) throw new Error('没有拿到打开票据');
      if (window.readerNative?.openExternal) window.readerNative.openExternal(r.url);
      else window.open(r.url, '_blank', 'noopener');
    } catch (e) { toast('打开新窗口失败：' + e.message, 'err'); }
  });

  cancelBtn.addEventListener('click', async () => {
    cancelled = cancelBtn.disabled = true;
    try {
      const r = await apiPost('/api/pdf-translate/cancel', { id: currentJobId });
      if (r?.job?.status === 'running') {
        cancelled = cancelBtn.disabled = false;
        toast('当前翻译任务仍在进行，没有取消其他窗口的任务', 'warn');
        return;
      }
    } catch (_) {}
    if (!alive()) return;
    resetBtn(); ptext.textContent = '已取消'; toast('已取消翻译');
  });

  function refreshPdfState() {
    current.dual = current.mono = ''; hasTranslated = false; renderVersion++;
    $$('.pdf-frame', frames).forEach((x) => { if (x.dataset.frame !== 'src') x.remove(); });
    modes.hidden = true; resetBtn(); setMode('src');
    api('/api/pdf-translate/current', { path: filePath }).then((r) => {
      if (!alive() || !r) return;
      if (r.output?.dual || r.output?.mono) {
        current.dual = r.output.dual || ''; current.mono = r.output.mono || '';
        hasTranslated = true; modes.hidden = false; btn.textContent = '重新翻译';
        setMode(current.dual ? 'dual' : 'mono');
      }
      if (r.job?.status === 'running') {
        if (r.job.id) currentJobId = r.job.id;
        btn.disabled = true; btn.textContent = '翻译中…'; progress.hidden = cancelBtn.hidden = false;
        paintJob(r.job); poll(r.job.id, false);
      }
    }).catch(() => {});
  }

  state.onPdfConfigChanged = () => { refreshPdfState(); clearFlowTranslations(); };
  refreshPdfState();
}

export function renderLocalPdfBlob(fileName, blobUrl, localSource, openSeq) {
  const alive = () => (openSeq != null ? getOpenSeq() === openSeq : state.currentFile === fileName);
  let lastFrameZoom = effectivePdfZoom();
  let framesRef = null;
  const syncBlobFrame = (z) => {
    if (!framesRef || lastFrameZoom === z) return;
    lastFrameZoom = z;
    const nf = document.createElement('iframe');
    nf.className = 'pdf-frame active';
    nf.dataset.frame = 'src'; nf.dataset.zoom = String(z);
    nf.src = buildPdfFrameUrl(blobUrl, z);
    framesRef.innerHTML = '';
    framesRef.appendChild(nf);
  };

  const { frames, flowRoot, zoomValEl, clearFlowTranslations } = mountPdfShell({
    titleHtml: `${escapeHtml(fileName)}（浏览器本地预览）`,
    extraActionsHtml: '<span class="muted">本地预览（整份原版双语 PDF 需桌面版）</span>',
    initUrl: blobUrl, filePath: fileName, alive, localSource: localSource || null, isLocal: true,
    onExitFlow: () => syncBlobFrame(effectivePdfZoom()),
  });
  framesRef = frames;

  state.onPdfConfigChanged = () => { if (alive()) clearFlowTranslations(); };
  state.onPdfZoomChanged = (z) => {
    if (!alive()) return;
    if (zoomValEl) zoomValEl.textContent = z + '%';
    flowRoot?.style?.setProperty?.('--pdf-flow-scale', String(z / 100));
    if (!state.pdfFlow?.active) syncBlobFrame(z);
  };
}
