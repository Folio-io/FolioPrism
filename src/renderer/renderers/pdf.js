/* ==========================================================================
   FolioPrism（棱阅）—— PDF 原生三层工作台、缩放/页码控制与流式视图协同
   ========================================================================== */

import { $, $$, setButtonLabel, escapeHtml, escapeAttr, baseName, toast } from '../core/dom.js';
import { state, actions, getOpenSeq } from '../core/state.js';
import { apiPost, rawUrl } from '../core/api.js';
import { clearToc } from './prose.js';
import { mountNativePdfViewer } from './pdf-viewer.js';
import { attachPdfFlowController } from './pdf-flow.js';

export const effectivePdfZoom = () => Math.max(50, Math.min(300, Math.round((Number(state.pdfZoom) || 100) * (Number(state.systemTextScale) || 1))));

export function buildPdfFrameUrl(baseUrl, zoomPct, bustToken) {
  const raw = String(baseUrl || ''); if (!raw) return '';
  const z = Math.max(50, Math.min(300, Math.round(Number(zoomPct) || 100)));
  if (raw.startsWith('blob:')) return raw.replace(/#.*$/, '') + '#zoom=' + z;
  try {
    const u = new URL(raw, location.origin); u.searchParams.set('_z', String(z));
    bustToken ? u.searchParams.set('_t', String(bustToken)) : u.searchParams.delete('_t');
    u.hash = 'zoom=' + z; return u.toString();
  } catch (_) { return raw.replace(/#.*$/, '') + '#zoom=' + z; }
}

function syncTopBilingualForNative(mode) {
  const topBtn = $('#btn-bilingual');
  if (!topBtn || state.pdfFlow?.active) return;
  const m = mode === 'dual' || mode === 'mono' ? mode : 'src';
  topBtn.classList.toggle('active', m !== 'src');
  const label = m === 'dual' ? '双语 ✓' : m === 'mono' ? '仅译文' : '双语';
  setButtonLabel(topBtn, label);
  if (topBtn.dataset) topBtn.dataset.biMode = m === 'src' ? 'off' : (m === 'mono' ? 'zh' : 'dual');
  topBtn.title = m === 'dual' ? 'PDF 原版双语：并排对照（点击切换原位译文）' : m === 'mono' ? 'PDF 原版双语：原位译文（点击切回原文）' : 'PDF 原版双语：点击开启并排双语翻译';
  topBtn.setAttribute?.('aria-label', label);
}

function mountPdfWorkspace({ titleHtml, initUrl, filePath, alive, localSource = null, isLocal = false }) {
  document.body.classList.add('pdf-view');
  const c = $('#content'), initZoom = effectivePdfZoom(), wrap = document.createElement('div');
  wrap.className = 'pdf-wrap';
  wrap.innerHTML =
    `<div class="pdf-bar"><span class="pdf-name">${titleHtml}</span><div class="pdf-actions">` +
    `<span class="pdf-page-nav" id="pdf-page-nav" hidden><button type="button" class="btn btn-mini" id="pdf-prev-page" aria-label="上一页">‹</button>` +
    `<input type="number" class="pdf-page-input" id="pdf-page-input" min="1" value="1" aria-label="当前页码"><span class="pdf-page-total" id="pdf-page-total">/ 1</span>` +
    `<button type="button" class="btn btn-mini" id="pdf-next-page" aria-label="下一页">›</button></span>` +
    `<span class="pdf-zoom-group" title="缩放 PDF（或使用 视图 → 增大/减小字号）"><button type="button" class="btn btn-mini" id="pdf-zoom-dec" aria-label="缩小 PDF">A-</button>` +
    `<span class="pdf-zoom-val" id="pdf-zoom-val">${initZoom}%</span><button type="button" class="btn btn-mini" id="pdf-zoom-inc" aria-label="放大 PDF">A+</button></span>` +
    `<button type="button" class="btn btn-mini btn-primary" id="pdf-translate">双语翻译</button>` +
    `<button type="button" class="btn btn-mini" id="pdf-translate-all" hidden title="后台按页预译整份 PDF（当前可视页始终最优先）">全书</button>` +
    `<span class="pdf-modes" id="pdf-modes" hidden><button type="button" data-mode="src" class="active">原文</button><button type="button" data-mode="dual">双语</button><button type="button" data-mode="mono">译文</button></span>` +
    `<button type="button" class="btn btn-mini" id="pdf-export" hidden title="导出矢量双语 / 译文 PDF（保留可复制中文与高清原图公式）">导出 PDF</button>` +
    `<button type="button" class="btn btn-mini" id="pdf-read">🔊 朗读</button>` +
    `<button type="button" class="btn btn-mini" id="pdf-flow-toggle" title="切换为可逐页翻译、逐段翻译与逐段朗读的流式阅读视图">流式阅读</button>` +
    `${isLocal ? '' : '<button type="button" class="btn btn-mini" id="pdf-new-window">新窗口打开</button>'}` +
    `</div></div>` +
    `<div class="pdf-progress" id="pdf-progress" hidden><div class="pdf-progress-bar"><i id="pdf-progress-fill"></i></div><span class="pdf-progress-text" id="pdf-progress-text">准备中…</span><button type="button" class="btn btn-mini" id="pdf-cancel">暂停</button></div>` +
    `<div class="pdf-frames" id="pdf-frames"></div><div class="pdf-flow" id="pdf-flow" hidden></div>`;

  c.innerHTML = ''; c.appendChild(wrap); clearToc();
  actions.setStatusBar?.({ path: filePath, name: baseName(filePath), size: localSource?.size, format: 'PDF', localPreview: Boolean(isLocal) });

  const frames = $('#pdf-frames'), flowRoot = $('#pdf-flow'), flowToggleBtn = $('#pdf-flow-toggle');
  const zoomValEl = $('#pdf-zoom-val'), pageNav = $('#pdf-page-nav'), pageInput = $('#pdf-page-input'), pageTotal = $('#pdf-page-total');
  const prevBtn = $('#pdf-prev-page'), nextBtn = $('#pdf-next-page');
  const transBtn = $('#pdf-translate'), transAllBtn = $('#pdf-translate-all'), modes = $('#pdf-modes'), exportBtn = $('#pdf-export');
  const progress = $('#pdf-progress'), fill = $('#pdf-progress-fill'), ptext = $('#pdf-progress-text'), cancelBtn = $('#pdf-cancel');
  flowRoot?.style?.setProperty?.('--pdf-flow-scale', String(initZoom / 100));

  let viewer = null, fallbackFrame = null, hasTranslated = false, running = false;

  function mountFallbackIframe(z) {
    if (!frames || fallbackFrame) return;
    frames.innerHTML = '';
    const f = document.createElement('iframe');
    f.className = 'pdf-frame active';
    f.dataset.frame = 'src';
    f.dataset.zoom = String(z);
    f.src = buildPdfFrameUrl(initUrl, z);
    frames.appendChild(f);
    fallbackFrame = f;
  }

  function updateFallbackZoom(z) {
    if (!fallbackFrame) return;
    if (fallbackFrame.dataset.zoom === String(z)) return;
    if (String(initUrl || '').startsWith('blob:')) {
      fallbackFrame.remove();
      fallbackFrame = null;
      mountFallbackIframe(z);
    } else {
      fallbackFrame.dataset.zoom = String(z);
      fallbackFrame.src = buildPdfFrameUrl(initUrl, z);
    }
  }

  function syncModeButtons(m) {
    if (!modes) return;
    $$('button', modes).forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
    syncTopBilingualForNative(m);
  }

  function syncPageControls(cur, total) {
    if (!pageNav || !total) return;
    pageNav.hidden = false;
    if (pageInput) { pageInput.value = String(cur); pageInput.max = String(total); }
    if (pageTotal) pageTotal.textContent = `/ ${total}`;
    if (prevBtn) prevBtn.disabled = cur <= 1;
    if (nextBtn) nextBtn.disabled = cur >= total;
    if (transAllBtn) transAllBtn.hidden = total <= 1;
  }

  function syncTransStatus(st) {
    if (!alive() || !st) return;
    hasTranslated = Boolean(st.hasTranslated);
    running = Boolean(st.running);
    const total = Math.max(1, st.totalPages || 1), done = Math.min(total, st.donePages || 0);
    if (transBtn) {
      transBtn.disabled = running;
      transBtn.textContent = running ? '翻译中…' : (hasTranslated ? '重新翻译' : '双语翻译');
    }
    if (transAllBtn && total > 1) {
      transAllBtn.hidden = false;
      transAllBtn.disabled = running && st.fullBook;
      transAllBtn.textContent = done >= total ? '全书已译' : (st.fullBook && running ? `全书 ${done}/${total}` : '全书');
    }
    if (progress) {
      progress.hidden = !running;
      if (fill) fill.style.width = Math.round((done / total) * 100) + '%';
      if (ptext) ptext.textContent = st.fullBook
        ? `全书预译中：已译 ${done}/${total} 页（当前第 ${st.currentPage} 页优先）`
        : `流式双语翻译中：已译 ${done}/${total} 页（视口优先）`;
    }
  }

  const canUseNative = typeof window.FolioPdfLayout?.extractPageBlocks === 'function';
  if (canUseNative) {
    viewer = mountNativePdfViewer({
      container: frames, filePath, localSource, isLocal, initialZoom: initZoom, alive,
      onModeChange: syncModeButtons,
      onStatusChange: syncTransStatus,
      onPageChange: syncPageControls,
    });
    state.pdfViewer = viewer;
    viewer.readyPromise.then((res) => {
      if (!alive()) return;
      if (res?.ready) {
        if (modes) modes.hidden = false;
        if (exportBtn) exportBtn.hidden = false;
        syncModeButtons(viewer.mode);
        syncPageControls(viewer.currentPage(), viewer.numPages);
      } else if (res?.fallback) {
        state.pdfViewer = null;
        mountFallbackIframe(effectivePdfZoom());
      }
    });
  } else {
    state.pdfViewer = null;
    mountFallbackIframe(initZoom);
  }

  const { clearFlowTranslations } = attachPdfFlowController({
    filePath, frames, flowRoot, flowToggleBtn, alive, localSource, isLocal,
    getViewer: () => viewer,
    onExitFlow: () => {
      const z = effectivePdfZoom();
      if (viewer?.ready) { viewer.setZoom(z); syncTopBilingualForNative(viewer.mode); }
      else updateFallbackZoom(z);
    },
  });

  $('#pdf-read')?.addEventListener('click', () => actions.startArticle?.());
  $('#pdf-zoom-dec')?.addEventListener('click', () => actions.stepPdfZoom?.(-1));
  $('#pdf-zoom-inc')?.addEventListener('click', () => actions.stepPdfZoom?.(1));
  prevBtn?.addEventListener('click', () => viewer?.goToPage?.((viewer.currentPage?.() || 1) - 1));
  nextBtn?.addEventListener('click', () => viewer?.goToPage?.((viewer.currentPage?.() || 1) + 1));
  pageInput?.addEventListener('change', () => {
    const p = parseInt(pageInput.value, 10);
    if (Number.isFinite(p) && p >= 1) viewer?.goToPage?.(p);
  });
  $$('button', modes).forEach((b) => b.addEventListener('click', () => viewer?.setMode?.(b.dataset.mode)));

  transBtn?.addEventListener('click', async () => {
    if (viewer?.readyPromise) await viewer.readyPromise;
    if (!alive()) return;
    if (viewer?.ready) {
      const force = hasTranslated;
      if (state.pdfFlow?.active) state.pdfFlow.toggle(false);
      await viewer.startTranslation({ force, scope: 'viewport' });
    } else {
      toast('本地 PDF 原版引擎未就绪，已切换至流式阅读视图', 'warn');
      state.pdfFlow?.toggle?.(true);
    }
  });

  transAllBtn?.addEventListener('click', async () => {
    if (!viewer?.ready) return;
    if (state.pdfFlow?.active) state.pdfFlow.toggle(false);
    await viewer.startTranslation({ force: false, scope: 'all' });
  });

  cancelBtn?.addEventListener('click', () => {
    viewer?.pauseTranslation?.();
    toast('已暂停翻译，已完成的译文已保留');
  });

  exportBtn?.addEventListener('click', async () => {
    if (!viewer?.ready) return;
    if (state.pdfFlow?.active) await state.pdfFlow.toggle(false);
    const prevText = exportBtn.textContent;
    exportBtn.disabled = true; exportBtn.textContent = '导出中…';
    try {
      const r = await viewer.exportPdf({
        onProgress: (done, total) => { if (alive() && exportBtn) exportBtn.textContent = `渲染 ${done}/${total}`; },
      });
      if (!alive()) return;
      if (r?.ok) toast(r.path ? '已导出 PDF：' + baseName(r.path) : '已打开浏览器打印导出面板');
      else if (!r?.canceled) toast('导出 PDF 失败：' + (r?.error || '未知错误'), 'err');
    } catch (e) {
      if (alive()) toast('导出 PDF 失败：' + (e?.message || e), 'err');
    } finally {
      if (alive() && exportBtn) { exportBtn.disabled = false; exportBtn.textContent = prevText; }
    }
  });

  $('#pdf-new-window')?.addEventListener('click', async () => {
    try {
      const r = await apiPost('/api/ticket', { path: filePath });
      if (!r?.url) throw new Error('没有拿到打开票据');
      window.readerNative?.openExternal ? window.readerNative.openExternal(r.url) : window.open(r.url, '_blank', 'noopener');
    } catch (e) { toast('打开新窗口失败：' + e.message, 'err'); }
  });

  state.onPdfZoomChanged = (z) => {
    if (!alive()) return;
    if (zoomValEl) zoomValEl.textContent = z + '%';
    flowRoot?.style?.setProperty?.('--pdf-flow-scale', String(z / 100));
    if (!state.pdfFlow?.active) {
      if (viewer?.ready) viewer.setZoom(z);
      else updateFallbackZoom(z);
    }
  };
  state.onPdfConfigChanged = () => {
    if (!alive()) return;
    viewer?.clearTranslations?.();
    clearFlowTranslations();
  };
}

export function renderPdf(filePath) {
  mountPdfWorkspace({
    titleHtml: escapeHtml(baseName(filePath)),
    initUrl: rawUrl(filePath),
    filePath,
    alive: () => state.currentFile === filePath,
    isLocal: false,
  });
}

export function renderLocalPdfBlob(fileName, blobUrl, localSource, openSeq) {
  const isWeb = !window.readerNative?.isElectron;
  mountPdfWorkspace({
    titleHtml: `${escapeHtml(fileName)}${isWeb ? '（本地文件）' : ''}`,
    initUrl: blobUrl,
    filePath: fileName,
    alive: () => (openSeq != null ? getOpenSeq() === openSeq : state.currentFile === fileName),
    localSource: localSource || null,
    isLocal: true,
  });
}
