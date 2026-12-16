/* ==========================================================================
   FolioPrism（棱阅）—— PDF 流式阅读视图控制器
   ========================================================================== */

import { $, $$, escapeHtml, dirOf, toast } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { loadPdfPagesCached } from './pdf-extract.js';
import { createPdfFlowTranslator } from './pdf-flow-translate.js';

export function attachPdfFlowController({
  filePath, frames, flowRoot, flowToggleBtn, alive,
  localSource = null, isLocal = false, onExitFlow = null,
}) {
  const localMode = Boolean(isLocal || localSource);
  const ctx = {
    docDir: localMode || state.isWebLocalFile ? '' : dirOf(filePath || ''),
    active: false, loaded: false, loadPromise: null, gen: 0,
    view: 'dual', gran: 'para', currentPage: 1, pendingReadPage: null,
    pageRecs: [], observer: null, abortCtrl: null, activePageJobs: 0,
    barEl: null, pageSelectEl: null, prevBtn: null, nextBtn: null, transPageBtn: null,
    isAlive: null, getSignal: null, syncPageNav: null, ensureDualView: null, hydratePage: null, notifyMutated: null,
  };
  let controller = null;

  ctx.isAlive = () => Boolean(alive() && state.pdfFlow === controller);
  const disconnectObserver = () => { ctx.observer?.disconnect(); ctx.observer = null; };
  const abortFlowTasks = () => { try { ctx.abortCtrl?.abort(); } catch (_) {} ctx.abortCtrl = null; };
  ctx.getSignal = () => {
    if (typeof AbortController !== 'function') return undefined;
    if (!ctx.abortCtrl || ctx.abortCtrl.signal.aborted) ctx.abortCtrl = new AbortController();
    return ctx.abortCtrl.signal;
  };
  const splitSents = (t) => (typeof actions.splitSentences === 'function' ? actions.splitSentences(t) : [{ text: t }]);
  const splitLong = (raw, max) => (typeof actions.splitLongPiece === 'function' ? actions.splitLongPiece(raw, max) : [raw]);
  const makeTtsBtn = (getText, el, opts) => (typeof actions.makeTtsButton === 'function' ? actions.makeTtsButton(getText, el, opts) : document.createElement('span'));
  const readTransText = (el) => (typeof actions.readableTranslationText === 'function' ? actions.readableTranslationText(el) : (el ? el.textContent.trim() : ''));
  ctx.notifyMutated = () => actions.onDocContentMutated?.();

  function syncTopBilingual() {
    const topBtn = $('#btn-bilingual');
    if (!topBtn || !ctx.isAlive()) return;
    if (!ctx.active) { topBtn.classList.remove('active'); topBtn.textContent = '双语'; return; }
    topBtn.classList.toggle('active', ctx.view !== 'src');
    topBtn.textContent = ctx.view === 'dual' ? '双语 ✓' : ctx.view === 'zh' ? '仅译文' : '双语';
  }

  function syncViewClass() {
    if (!flowRoot) return;
    flowRoot.classList.remove('flow-mode-src', 'flow-mode-dual', 'flow-mode-zh');
    flowRoot.classList.add('flow-mode-' + ctx.view);
    if (ctx.barEl) $$('.pdf-flow-view button', ctx.barEl).forEach((b) => b.classList.toggle('active', b.dataset.view === ctx.view));
    syncTopBilingual();
  }

  function syncGranButtons() {
    if (ctx.barEl) $$('.pdf-flow-gran button', ctx.barEl).forEach((b) => b.classList.toggle('active', b.dataset.gran === ctx.gran));
  }

  ctx.syncPageNav = () => {
    const i = ctx.pageRecs.findIndex((r) => r.page === ctx.currentPage);
    if (ctx.pageSelectEl) ctx.pageSelectEl.value = String(ctx.currentPage);
    if (ctx.prevBtn) ctx.prevBtn.disabled = i <= 0;
    if (ctx.nextBtn) ctx.nextBtn.disabled = i < 0 || i >= ctx.pageRecs.length - 1;
  };

  ctx.ensureDualView = () => { if (ctx.view === 'src') { ctx.view = 'dual'; syncViewClass(); } };

  const { updatePageStatus, renderBlockTranslation, translateFlowBlock, translateFlowPage } = createPdfFlowTranslator(ctx);

  ctx.hydratePage = (rec) => {
    if (!rec || rec.hydrated) return false;
    rec.hydrated = true;
    ctx.observer?.unobserve(rec.sectionEl);
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : rec.sectionEl;
    for (const b of rec.rawBlocks || []) {
      const text = String(b.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const blockEl = document.createElement('div');
      blockEl.className = 'pdf-flow-block';
      blockEl.dataset.blockId = b.id || '';
      const srcEl = document.createElement(b.kind === 'heading' ? 'h3' : 'p');
      srcEl.className = 'pdf-flow-src';
      const srcTextEl = document.createElement('span');
      srcTextEl.className = 'pdf-flow-src-text';
      srcTextEl.textContent = text;
      const transBtn = document.createElement('button');
      transBtn.type = 'button'; transBtn.className = 'pdf-block-trans-btn';
      transBtn.title = '翻译本段'; transBtn.setAttribute('aria-label', '翻译本段'); transBtn.textContent = '译';
      srcEl.appendChild(srcTextEl);
      srcEl.appendChild(transBtn);
      srcEl.appendChild(makeTtsBtn(() => text, srcEl));
      const transWrap = document.createElement('div');
      transWrap.className = 'pdf-flow-trans';
      blockEl.appendChild(srcEl);
      blockEl.appendChild(transWrap);
      frag.appendChild(blockEl);
      const blk = {
        id: b.id || '', page: rec.page, kind: b.kind || 'paragraph', text,
        blockEl, srcEl, transBtn, transWrap, pageRec: rec,
        translating: false, translated: '', hasTrans: false, sentActive: false, sentMap: new Map(), sentLines: [],
      };
      transBtn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        ctx.currentPage = rec.page; ctx.syncPageNav(); translateFlowBlock(blk);
      });
      rec.blocks.push(blk);
      renderBlockTranslation(blk, { quiet: true });
    }
    if (frag !== rec.sectionEl) rec.sectionEl.appendChild(frag);
    if (rec.sectionEl.style) rec.sectionEl.style.minHeight = '';
    updatePageStatus(rec);
    return true;
  };

  function goToFlowPage(pageNum) {
    const total = ctx.pageRecs.length;
    if (!total) return;
    const parsed = parseInt(pageNum, 10);
    let idx = Number.isFinite(parsed) ? ctx.pageRecs.findIndex((r) => r.page === parsed) : -1;
    if (idx < 0) idx = Math.max(0, Math.min(total - 1, (parsed || 1) - 1));
    const rec = ctx.pageRecs[idx];
    if (!rec) return;
    if (rec.page !== ctx.currentPage) actions.pushJumpPoint?.(`PDF 第 ${ctx.currentPage} 页`);
    ctx.currentPage = rec.page;
    ctx.syncPageNav();
    let hydratedAny = false;
    for (let d = -1; d <= 1; d++) if (ctx.hydratePage(ctx.pageRecs[idx + d])) hydratedAny = true;
    if (hydratedAny) ctx.notifyMutated();
    const hasLazyAbove = ctx.pageRecs.some((r, i) => i < idx && !r.hydrated);
    rec.sectionEl?.scrollIntoView?.({ behavior: hasLazyAbove ? 'instant' : 'smooth', block: 'start' });
  }

  function cancelInFlightFlow() {
    ctx.gen++; abortFlowTasks(); ctx.activePageJobs = 0;
    for (const rec of ctx.pageRecs) {
      rec.translating = false;
      if (rec.transBtn) rec.transBtn.disabled = false;
      for (const blk of rec.blocks) {
        blk.translating = false;
        if (blk.transBtn) { blk.transBtn.disabled = false; blk.transBtn.textContent = blk.hasTrans ? '已译' : '译'; }
      }
      updatePageStatus(rec);
    }
    if (ctx.transPageBtn) { ctx.transPageBtn.disabled = false; ctx.transPageBtn.textContent = '逐页翻译'; }
  }

  function clearFlowTranslations() {
    cancelInFlightFlow();
    for (const rec of ctx.pageRecs) {
      for (const blk of rec.blocks) {
        blk.translated = ''; blk.hasTrans = false; blk.sentActive = false;
        blk.sentMap.clear(); blk.sentLines = [];
        renderBlockTranslation(blk, { quiet: true });
      }
      updatePageStatus(rec);
    }
    ctx.notifyMutated();
  }

  function setFlowView(view) {
    ctx.view = view === 'src' || view === 'zh' ? view : 'dual';
    syncViewClass();
    ctx.notifyMutated();
  }

  function setFlowGran(gran) {
    const next = gran === 'sent' ? 'sent' : 'para';
    if (next !== ctx.gran) cancelInFlightFlow();
    ctx.gran = next;
    syncGranButtons();
    for (const rec of ctx.pageRecs) {
      if (rec.hydrated) rec.blocks.forEach((blk) => renderBlockTranslation(blk, { quiet: true }));
      updatePageStatus(rec);
    }
    ctx.notifyMutated();
  }

  function collectFlowSegments(onlyPage) {
    const segs = [], zhOnly = ctx.view === 'zh';
    const tgtLang = typeof actions.targetLang === 'function' ? actions.targetLang() : 'zh-CN';
    const pushSeg = (raw, extra) => splitLong(raw, segs.length === 0 ? 160 : 800)
      .forEach((p) => { if (/\p{L}/u.test(p)) segs.push(Object.assign({ text: p }, extra || {})); });
    let hydratedAny = false;
    for (const rec of ctx.pageRecs) {
      if (onlyPage != null && rec.page !== onlyPage) continue;
      if (ctx.hydratePage(rec)) hydratedAny = true;
      for (const blk of rec.blocks) {
        if (ctx.gran === 'sent' && blk.sentLines.length) {
          for (const line of blk.sentLines) {
            const zhText = zhOnly ? readTransText(line.zhEl) : '';
            if (zhText) pushSeg(zhText, { el: line.zhEl, lang: tgtLang, page: rec.page });
            else pushSeg(line.text, { el: line.enEl, page: rec.page });
          }
          continue;
        }
        if (zhOnly && blk.hasTrans) {
          const zhEl = blk.transWrap.querySelector('.pdf-flow-zh'), zhText = readTransText(zhEl);
          if (zhText) { splitSents(zhText).forEach((s) => pushSeg(s.text, { el: zhEl, lang: tgtLang, page: rec.page })); continue; }
        }
        splitSents(blk.text).forEach((s) => pushSeg(s.text, { el: blk.srcEl, page: rec.page }));
      }
    }
    if (hydratedAny) ctx.notifyMutated();
    return segs;
  }

  function renderFlowPages(data) {
    if (!flowRoot) return;
    const pages = Array.isArray(data?.pages) ? data.pages : [];
    ctx.pageRecs = []; flowRoot.innerHTML = '';
    if (!pages.length) {
      flowRoot.innerHTML = '<div class="pdf-flow-loading">这篇 PDF 没有可提取的正文文字（可能是纯扫描图片 PDF），请使用原版 PDF 视图阅读。</div>';
      return;
    }

    const bar = document.createElement('div');
    bar.className = 'pdf-flow-bar';
    bar.innerHTML =
      '<div class="pdf-flow-group"><button type="button" class="btn btn-mini" id="pdf-flow-prev">上一页</button>' +
      '<select id="pdf-flow-page" class="pdf-flow-page-select" aria-label="选择 PDF 页码"></select>' +
      '<button type="button" class="btn btn-mini" id="pdf-flow-next">下一页</button>' +
      '<button type="button" class="btn btn-mini btn-primary" id="pdf-flow-trans-page">逐页翻译</button></div>' +
      '<div class="pdf-flow-group"><span class="pdf-flow-seg pdf-flow-gran" role="group" aria-label="翻译粒度">' +
      '<button type="button" data-gran="para" class="active">逐段</button><button type="button" data-gran="sent">逐句</button></span>' +
      '<span class="pdf-flow-seg pdf-flow-view" role="group" aria-label="显示模式">' +
      '<button type="button" data-view="src">原文</button><button type="button" data-view="dual" class="active">双语</button><button type="button" data-view="zh">仅译文</button></span></div>';
    const bodyEl = document.createElement('div'); bodyEl.className = 'pdf-flow-body';
    const innerEl = document.createElement('div'); innerEl.className = 'pdf-flow-inner';
    bodyEl.appendChild(innerEl); flowRoot.appendChild(bar); flowRoot.appendChild(bodyEl);

    ctx.barEl = bar;
    ctx.pageSelectEl = $('#pdf-flow-page', bar);
    ctx.prevBtn = $('#pdf-flow-prev', bar);
    ctx.nextBtn = $('#pdf-flow-next', bar);
    ctx.transPageBtn = $('#pdf-flow-trans-page', bar);

    const useLazy = pages.length > 6 && typeof IntersectionObserver === 'function';
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : innerEl;
    pages.forEach((pg, idx) => {
      const pNum = pg.page || (idx + 1);
      if (ctx.pageSelectEl) {
        const opt = document.createElement('option');
        opt.value = String(pNum); opt.textContent = `第 ${pNum} / ${pages.length} 页`;
        ctx.pageSelectEl.appendChild(opt);
      }
      const sectionEl = document.createElement('section');
      sectionEl.className = 'pdf-flow-page'; sectionEl.dataset.page = String(pNum);
      const headEl = document.createElement('div'); headEl.className = 'pdf-flow-page-head';
      headEl.innerHTML = `<div class="pdf-flow-page-title"><span>第 ${pNum} 页</span><span class="pdf-page-status"></span></div>` +
        '<div class="pdf-flow-page-actions"><button type="button" class="btn btn-mini btn-primary pdf-page-trans-btn">翻译本页</button>' +
        '<button type="button" class="btn btn-mini pdf-page-read-btn">🔊 朗读本页</button></div>';
      sectionEl.appendChild(headEl);
      const statusEl = headEl.querySelector('.pdf-page-status');
      const transBtn = headEl.querySelector('.pdf-page-trans-btn');
      const readBtn = headEl.querySelector('.pdf-page-read-btn');
      const rec = { page: pNum, sectionEl, statusEl, transBtn, translating: false, hydrated: false, rawBlocks: pg.blocks || [], blocks: [] };
      transBtn?.addEventListener('click', () => translateFlowPage(pNum));
      readBtn?.addEventListener('click', () => {
        if (actions.isTtsActive?.()) actions.stopTts?.();
        ctx.pendingReadPage = pNum; actions.startArticle?.();
      });
      if (!useLazy || idx < 3) ctx.hydratePage(rec);
      else {
        if (sectionEl.style) sectionEl.style.minHeight = Math.max(240, (pg.blocks || []).length * 42) + 'px';
        statusEl.textContent = `共 ${(pg.blocks || []).length} 段（滚动加载）`;
      }
      ctx.pageRecs.push(rec);
      frag.appendChild(sectionEl);
    });
    if (frag !== innerEl) innerEl.appendChild(frag);

    disconnectObserver();
    if (useLazy) {
      ctx.observer = new IntersectionObserver((entries) => {
        if (!ctx.isAlive()) return disconnectObserver();
        let any = false;
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          const r = ctx.pageRecs.find((x) => x.page === parseInt(en.target.dataset.page, 10));
          if (r && !r.hydrated) { if (ctx.hydratePage(r)) any = true; }
          else ctx.observer?.unobserve(en.target);
        }
        if (any) ctx.notifyMutated();
      }, { rootMargin: '800px 0px' });
      ctx.pageRecs.forEach((r) => { if (!r.hydrated) ctx.observer.observe(r.sectionEl); });
    }

    ctx.currentPage = ctx.pageRecs[0]?.page || 1;
    ctx.syncPageNav(); syncGranButtons(); syncViewClass();
    const stepPage = (d) => {
      const i = ctx.pageRecs.findIndex((r) => r.page === ctx.currentPage);
      const next = ctx.pageRecs[Math.max(0, Math.min(ctx.pageRecs.length - 1, (i < 0 ? 0 : i) + d))];
      if (next) goToFlowPage(next.page);
    };
    ctx.prevBtn?.addEventListener('click', () => stepPage(-1));
    ctx.nextBtn?.addEventListener('click', () => stepPage(1));
    ctx.pageSelectEl?.addEventListener('change', () => goToFlowPage(ctx.pageSelectEl.value));
    ctx.transPageBtn?.addEventListener('click', () => translateFlowPage(ctx.currentPage));
    $$('.pdf-flow-gran button', bar).forEach((b) => b.addEventListener('click', () => setFlowGran(b.dataset.gran)));
    $$('.pdf-flow-view button', bar).forEach((b) => b.addEventListener('click', () => setFlowView(b.dataset.view)));
    ctx.notifyMutated();
  }

  const fetchFlowPages = () => loadPdfPagesCached(filePath, { localSource, isLocal: localMode });

  function ensureFlowLoaded() {
    if (ctx.loaded) return Promise.resolve();
    if (ctx.loadPromise) return ctx.loadPromise;
    if (flowRoot) flowRoot.innerHTML = '<div class="pdf-flow-loading">正在抽取 PDF 段落结构…</div>';
    ctx.loadPromise = (async () => {
      try {
        const data = await fetchFlowPages();
        if (!ctx.isAlive()) return;
        if (!data) throw new Error('未能提取到 PDF 段落内容');
        if (data.lang) state.docLang = data.lang;
        else if (data.sample) actions.detectDocLanguage?.(data.sample, filePath);
        ctx.loaded = true;
        renderFlowPages(data);
      } catch (e) {
        if (!ctx.isAlive()) return;
        if (!localMode && e?.status === 409) {
          toast('PDF 流式阅读需要先安装 PDF 引擎，正在打开设置…', 'warn');
          actions.openTranslateSettings?.(true);
          toggleFlowMode(false);
        } else {
          if (flowRoot) flowRoot.innerHTML = `<div class="pdf-flow-loading">PDF 段落抽取失败：${escapeHtml(e?.message || '未知错误')}</div>`;
          toast('PDF 段落抽取失败：' + (e?.message || '未知错误'), 'err');
        }
      } finally { ctx.loadPromise = null; }
    })();
    return ctx.loadPromise;
  }

  function toggleFlowMode(forceState) {
    const next = forceState === undefined ? !ctx.active : Boolean(forceState);
    if (next === ctx.active) return ctx.active ? (ctx.loadPromise || Promise.resolve()) : Promise.resolve();
    if (actions.isTtsActive?.()) actions.stopTts?.();
    if (!next) cancelInFlightFlow();
    ctx.active = next;
    if (frames) frames.hidden = ctx.active;
    if (flowRoot) flowRoot.hidden = !ctx.active;
    if (flowToggleBtn) { flowToggleBtn.classList.toggle('active', ctx.active); flowToggleBtn.textContent = ctx.active ? '原版 PDF' : '流式阅读'; }
    if (!ctx.active) onExitFlow?.();
    syncTopBilingual();
    const p = ctx.active ? ensureFlowLoaded() : Promise.resolve();
    ctx.notifyMutated();
    return p;
  }

  flowToggleBtn?.addEventListener('click', () => toggleFlowMode());

  controller = {
    get active() { return ctx.active; },
    get view() { return ctx.view; },
    get gran() { return ctx.gran; },
    isLocal: localMode,
    currentPage: () => ctx.currentPage,
    toggle: toggleFlowMode,
    setView: setFlowView,
    cycleView: () => setFlowView(ctx.view === 'src' ? 'dual' : ctx.view === 'dual' ? 'zh' : 'src'),
    setGran: setFlowGran,
    goToPage: goToFlowPage,
    translatePage: translateFlowPage,
    translateBlock: translateFlowBlock,
    clearTranslations: clearFlowTranslations,
    dispose: () => { cancelInFlightFlow(); disconnectObserver(); },
    extractPages: fetchFlowPages,
    consumePendingPage: () => { const p = ctx.pendingReadPage; ctx.pendingReadPage = null; return p; },
    collectSegments: collectFlowSegments,
  };
  state.pdfFlow = controller;
  return { clearFlowTranslations };
}
