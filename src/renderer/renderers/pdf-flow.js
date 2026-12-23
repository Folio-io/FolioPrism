/* ==========================================================================
   FolioPrism（棱阅）—— PDF 流式阅读视图控制器与并发分批翻译挂载
   ========================================================================== */

import { $, $$, setButtonLabel, escapeHtml, dirOf, toast } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { runConcurrentTranslateBatches } from '../core/api.js';
import { loadPdfPagesCached } from './pdf-extract.js';

export function attachPdfFlowController({ filePath, frames, flowRoot, flowToggleBtn, alive, localSource = null, isLocal = false, getViewer = null, onExitFlow = null }) {
  const localMode = Boolean(isLocal || localSource), fallbackCache = new Map();
  const docDir = localMode || state.isWebLocalFile ? '' : dirOf(filePath || '');
  let controller = null, active = false, loaded = false, loadPromise = null, gen = 0, view = 'dual', gran = 'para';
  let currentPage = 1, pendingReadPage = null, pageRecs = [], observer = null, abortCtrl = null, activePageJobs = 0;
  let barEl = null, pageSelectEl = null, prevBtn = null, nextBtn = null, transPageBtn = null;

  const isAlive = () => Boolean(alive() && state.pdfFlow === controller);
  const disconnectObserver = () => { observer?.disconnect(); observer = null; };
  const abortFlowTasks = () => { try { abortCtrl?.abort(); } catch (_) {} abortCtrl = null; };
  const getSignal = () => { if (typeof AbortController !== 'function') return undefined; if (!abortCtrl || abortCtrl.signal.aborted) abortCtrl = new AbortController(); return abortCtrl.signal; };
  const getBiCache = () => (typeof actions.getBiCache === 'function' ? actions.getBiCache() : fallbackCache);
  const shouldSkip = (t) => Boolean(actions.shouldSkipTranslation?.(t));
  const splitSents = (t) => { const s = actions.splitSentences?.(t); return s?.length ? s : [{ text: t }]; };
  const splitLong = (raw, max) => (typeof actions.splitLongPiece === 'function' ? actions.splitLongPiece(raw, max) : [raw]);
  const makeTtsBtn = (getText, el, opts) => (typeof actions.makeTtsButton === 'function' ? actions.makeTtsButton(getText, el, opts) : document.createElement('span'));
  const readTransText = (el) => (typeof actions.readableTranslationText === 'function' ? actions.readableTranslationText(el) : (el ? el.textContent.trim() : ''));
  const setTranslated = (el, zh) => { typeof actions.setTranslatedNodeText === 'function' ? actions.setTranslatedNodeText(el, zh) : (el.textContent = zh); };
  const notifyMutated = () => actions.onDocContentMutated?.();

  function syncTopBilingual() {
    const topBtn = $('#btn-bilingual'); if (!topBtn || !isAlive()) return;
    if (!active) {
      topBtn.classList.remove('active');
      setButtonLabel(topBtn, '双语');
      if (topBtn.dataset) { topBtn.dataset.biMode = 'off'; topBtn.dataset.badge = ''; }
      topBtn.title = '逐句双语对照：原文 + 译文（点击切换 双语 / 仅译文 / 关闭）';
      topBtn.setAttribute?.('aria-label', '双语');
      return;
    }
    topBtn.classList.toggle('active', view !== 'src');
    const label = view === 'dual' ? '双语 ✓' : view === 'zh' ? '仅译文' : '双语';
    setButtonLabel(topBtn, label);
    if (topBtn.dataset) topBtn.dataset.biMode = view === 'src' ? 'off' : view;
    topBtn.title = view === 'dual' ? '流式双语：已开启（点击切换为仅译文）' : view === 'zh' ? '流式双语：仅译文（点击切换为原文）' : '流式双语：原文（点击开启双语）';
    topBtn.setAttribute?.('aria-label', label);
  }
  function syncViewClass() {
    if (!flowRoot) return;
    flowRoot.classList.remove('flow-mode-src', 'flow-mode-dual', 'flow-mode-zh'); flowRoot.classList.add('flow-mode-' + view);
    if (barEl) $$('.pdf-flow-view button', barEl).forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    syncTopBilingual();
  }
  const syncGranButtons = () => { if (barEl) $$('.pdf-flow-gran button', barEl).forEach((b) => b.classList.toggle('active', b.dataset.gran === gran)); };
  const syncPageNav = () => {
    const i = pageRecs.findIndex((r) => r.page === currentPage);
    if (pageSelectEl) pageSelectEl.value = String(currentPage);
    if (prevBtn) prevBtn.disabled = i <= 0;
    if (nextBtn) nextBtn.disabled = i < 0 || i >= pageRecs.length - 1;
  };
  const ensureDualView = () => { if (view === 'src') { view = 'dual'; syncViewClass(); } };

  function updatePageStatus(rec) {
    if (!rec) return;
    if (!rec.hydrated) {
      if (rec.statusEl) rec.statusEl.textContent = `共 ${(rec.rawBlocks || []).length} 段（滚动加载）`;
      if (rec.transBtn && !rec.translating) rec.transBtn.textContent = '翻译本页';
      return;
    }
    const total = rec.blocks.length, done = rec.blocks.filter((b) => b.hasTrans).length;
    if (rec.statusEl) rec.statusEl.textContent = done > 0 ? `已译 ${done}/${total} 段` : `共 ${total} 段`;
    if (rec.transBtn && !rec.translating) {
      const need = rec.blocks.filter((b) => !shouldSkip(b.text)).length;
      rec.transBtn.textContent = need > 0 && done >= need ? '已译本页' : '翻译本页';
    }
  }
  const syncBlockBtn = (blk, hasTrans) => { if (blk.transBtn && !blk.translating) { blk.transBtn.textContent = hasTrans ? '已译' : '译'; blk.transBtn.classList.toggle('translated', hasTrans); } };

  function renderBlockTranslation(blk, opts) {
    if (!blk?.transWrap) return;
    const biCache = getBiCache();
    blk.transWrap.innerHTML = ''; blk.sentLines = []; blk.blockEl.classList.remove('has-trans', 'pdf-flow-sent-mode');
    if (gran === 'sent') {
      const sents = splitSents(blk.text);
      if (!blk.sentActive && !sents.some((s) => Boolean(biCache.get(s.text) || blk.sentMap?.get(s.text)))) { blk.hasTrans = false; syncBlockBtn(blk, false); return; }
      const holder = document.createElement('div'); holder.className = 'bi-lines'; let any = false;
      for (const s of sents) {
        const en = document.createElement('div'); en.className = 'bi-en';
        const span = document.createElement('span'); span.className = 'pdf-flow-src-text'; span.textContent = s.text;
        en.appendChild(span); en.appendChild(makeTtsBtn(s.text, en));
        const zhEl = document.createElement('div'); zhEl.className = 'bi-zh';
        const zh = blk.sentMap?.get(s.text) || biCache.get(s.text) || '';
        if (zh) { any = true; setTranslated(zhEl, zh); zhEl.classList.add('filled'); en.classList.add('has-trans'); }
        holder.appendChild(en); holder.appendChild(zhEl); blk.sentLines.push({ text: s.text, enEl: en, zhEl });
      }
      blk.transWrap.appendChild(holder); blk.blockEl.classList.add('pdf-flow-sent-mode');
      blk.hasTrans = any; if (any) blk.blockEl.classList.add('has-trans'); syncBlockBtn(blk, any);
    } else {
      let tr = blk.translated || biCache.get(blk.text) || '';
      if (!tr && blk.transText && blk.transText !== blk.text) {
        const hit = biCache.get(blk.transText);
        if (hit) tr = typeof window.FolioPdfLayout?.restoreFormulaPlaceholders === 'function' ? window.FolioPdfLayout.restoreFormulaPlaceholders(hit, blk.formulas, (f) => f.raw || '') : hit;
      }
      if (tr) {
        blk.translated = tr; blk.hasTrans = true;
        const zhEl = document.createElement('div'); zhEl.className = 'pdf-flow-zh trans-block';
        setTranslated(zhEl, tr); blk.transWrap.appendChild(zhEl); blk.blockEl.classList.add('has-trans'); syncBlockBtn(blk, true);
      } else { blk.hasTrans = false; syncBlockBtn(blk, false); }
    }
    if (!opts?.quiet) notifyMutated();
  }

  async function translateFlowBlock(blk) {
    if (!blk || blk.translating) return;
    const biCache = getBiCache(), curGran = gran; ensureDualView();
    const unique = [...new Set((curGran === 'sent' ? splitSents(blk.text).map((s) => s.text) : [blk.text]).filter((t) => !shouldSkip(t)))];
    if (!unique.length) return toast('该段已是目标语言，无需翻译');
    if (curGran === 'sent') blk.sentActive = true;
    const missing = unique.filter((t) => !biCache.has(t));
    if (!missing.length) { if (curGran === 'para') blk.translated = biCache.get(blk.text) || blk.translated; renderBlockTranslation(blk); updatePageStatus(blk.pageRec); return; }
    const myGen = gen; blk.translating = blk.transBtn.disabled = true; blk.transBtn.textContent = '译中…';
    try {
      const { got } = await runConcurrentTranslateBatches({
        texts: missing, dir: docDir, cache: biCache, concurrency: 2, batchSize: 20, signal: getSignal(), isCancelled: () => !isAlive() || myGen !== gen,
        onBatchDone: ({ filledTexts }) => {
          if (!isAlive() || myGen !== gen) return;
          for (const t of filledTexts) { const zh = biCache.get(t); if (zh) curGran === 'sent' ? blk.sentMap.set(t, zh) : (t === blk.text && (blk.translated = zh)); }
        },
      });
      if (isAlive() && myGen === gen && curGran === 'para' && !got && !blk.translated) toast('本段翻译失败，请稍后重试', 'warn');
    } catch (e) { if (isAlive() && myGen === gen && e?.name !== 'AbortError') toast('翻译失败：' + e.message, 'err'); }
    finally { if (isAlive() && myGen === gen) { blk.translating = blk.transBtn.disabled = false; renderBlockTranslation(blk); updatePageStatus(blk.pageRec); } }
  }

  async function translateFlowPage(pageNum) {
    const biCache = getBiCache(), pNum = parseInt(pageNum, 10) || currentPage || 1, rec = pageRecs.find((r) => r.page === pNum);
    if (!rec || rec.translating) return;
    if (hydratePage(rec)) notifyMutated();
    currentPage = pNum; syncPageNav(); ensureDualView();
    const curGran = gran, textToBlocks = new Map();
    for (const blk of rec.blocks) {
      for (const t of curGran === 'sent' ? splitSents(blk.text).map((s) => s.text) : [blk.text]) {
        if (shouldSkip(t)) continue;
        let set = textToBlocks.get(t); if (!set) textToBlocks.set(t, (set = new Set())); set.add(blk);
      }
    }
    const unique = Array.from(textToBlocks.keys());
    if (!unique.length) return toast(`第 ${pNum} 页没有需要翻译的段落`);
    const missing = unique.filter((t) => !biCache.has(t)), total = unique.length; let done = total - missing.length;
    if (!missing.length) {
      for (const blk of rec.blocks) { if (curGran === 'sent') blk.sentActive = true; else blk.translated = biCache.get(blk.text) || blk.translated; renderBlockTranslation(blk, { quiet: true }); }
      updatePageStatus(rec); notifyMutated(); return toast(`第 ${pNum} 页已全部翻译`);
    }
    const myGen = gen; rec.translating = true; activePageJobs++;
    if (rec.transBtn) { rec.transBtn.disabled = true; rec.transBtn.textContent = `译 ${done}/${total}`; }
    if (transPageBtn) { transPageBtn.disabled = true; transPageBtn.textContent = `译第 ${pNum} 页 ${done}/${total}`; }
    try {
      const { failed } = await runConcurrentTranslateBatches({
        texts: missing, dir: docDir, cache: biCache, concurrency: 3, priorityCount: Math.min(missing.length, 16), firstBatchSize: 8, batchSize: 20, signal: getSignal(),
        isCancelled: () => !isAlive() || myGen !== gen || curGran !== gran,
        onBatchDone: ({ filledTexts, got }) => {
          done += got; if (!isAlive() || myGen !== gen || curGran !== gran) return;
          const touched = new Set();
          for (const t of filledTexts) {
            const zh = biCache.get(t) || '';
            for (const blk of textToBlocks.get(t) || []) { if (curGran === 'sent') { blk.sentActive = true; if (zh) blk.sentMap.set(t, zh); } else if (zh) blk.translated = zh; touched.add(blk); }
          }
          for (const blk of touched) renderBlockTranslation(blk, { quiet: true });
          if (touched.size) notifyMutated();
          updatePageStatus(rec);
          if (rec.transBtn) rec.transBtn.textContent = `译 ${done}/${total}`;
          if (transPageBtn) transPageBtn.textContent = `译第 ${pNum} 页 ${done}/${total}`;
        },
      });
      if (isAlive() && myGen === gen && curGran === gran) toast(failed ? `第 ${pNum} 页已翻译，但有 ${failed} 处失败，可再次点击重试` : `第 ${pNum} 页翻译完成`, failed ? 'warn' : '');
    } catch (e) { if (isAlive() && myGen === gen && e?.name !== 'AbortError') toast(`第 ${pNum} 页翻译失败：${e.message}`, 'err'); }
    finally {
      if (isAlive() && myGen === gen) {
        rec.translating = false; if (rec.transBtn) rec.transBtn.disabled = false;
        activePageJobs = Math.max(0, activePageJobs - 1);
        if (transPageBtn && !activePageJobs) { transPageBtn.disabled = false; transPageBtn.textContent = '逐页翻译'; }
        updatePageStatus(rec);
      }
    }
  }

  function hydratePage(rec) {
    if (!rec || rec.hydrated) return false;
    rec.hydrated = true; observer?.unobserve(rec.sectionEl);
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : rec.sectionEl;
    for (const b of rec.rawBlocks || []) {
      const text = String(b.text || '').replace(/\s+/g, ' ').trim(); if (!text) continue;
      const blockEl = document.createElement('div'); blockEl.className = 'pdf-flow-block'; blockEl.dataset.blockId = b.id || '';
      const srcEl = document.createElement(b.kind === 'heading' ? 'h3' : 'p'); srcEl.className = 'pdf-flow-src';
      const srcTextEl = document.createElement('span'); srcTextEl.className = 'pdf-flow-src-text'; srcTextEl.textContent = text;
      const transBtn = document.createElement('button'); transBtn.type = 'button'; transBtn.className = 'pdf-block-trans-btn'; transBtn.title = '翻译本段'; transBtn.setAttribute('aria-label', '翻译本段'); transBtn.textContent = '译';
      srcEl.appendChild(srcTextEl); srcEl.appendChild(transBtn); srcEl.appendChild(makeTtsBtn(() => text, srcEl));
      const transWrap = document.createElement('div'); transWrap.className = 'pdf-flow-trans';
      blockEl.appendChild(srcEl); blockEl.appendChild(transWrap); frag.appendChild(blockEl);
      const blk = { id: b.id || '', page: rec.page, kind: b.kind || 'paragraph', text, transText: b.transText || text, formulas: b.formulas || [], blockEl, srcEl, transBtn, transWrap, pageRec: rec, translating: false, translated: '', hasTrans: false, sentActive: false, sentMap: new Map(), sentLines: [] };
      transBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); currentPage = rec.page; syncPageNav(); translateFlowBlock(blk); });
      rec.blocks.push(blk); renderBlockTranslation(blk, { quiet: true });
    }
    if (frag !== rec.sectionEl) rec.sectionEl.appendChild(frag);
    if (rec.sectionEl.style) rec.sectionEl.style.minHeight = '';
    updatePageStatus(rec); return true;
  }

  function goToFlowPage(pageNum, opts) {
    if (!pageRecs.length) return;
    const parsed = parseInt(pageNum, 10);
    let idx = Number.isFinite(parsed) ? pageRecs.findIndex((r) => r.page === parsed) : -1;
    if (idx < 0) idx = Math.max(0, Math.min(pageRecs.length - 1, (parsed || 1) - 1));
    const rec = pageRecs[idx]; if (!rec) return;
    if (!opts?.silent && rec.page !== currentPage) actions.pushJumpPoint?.(`PDF 第 ${currentPage} 页`);
    currentPage = rec.page; syncPageNav();
    let any = false; for (let d = -1; d <= 1; d++) if (hydratePage(pageRecs[idx + d])) any = true;
    if (any) notifyMutated();
    rec.sectionEl?.scrollIntoView?.({ behavior: opts?.instant || pageRecs.some((r, i) => i < idx && !r.hydrated) ? 'instant' : 'smooth', block: 'start' });
  }

  function cancelInFlightFlow() {
    gen++; abortFlowTasks(); activePageJobs = 0;
    for (const rec of pageRecs) {
      rec.translating = false; if (rec.transBtn) rec.transBtn.disabled = false;
      for (const blk of rec.blocks) { blk.translating = false; if (blk.transBtn) { blk.transBtn.disabled = false; blk.transBtn.textContent = blk.hasTrans ? '已译' : '译'; } }
      updatePageStatus(rec);
    }
    if (transPageBtn) { transPageBtn.disabled = false; transPageBtn.textContent = '逐页翻译'; }
  }

  function clearFlowTranslations() {
    cancelInFlightFlow();
    for (const rec of pageRecs) {
      for (const blk of rec.blocks) { blk.translated = ''; blk.hasTrans = blk.sentActive = false; blk.sentMap.clear(); blk.sentLines = []; renderBlockTranslation(blk, { quiet: true }); }
      updatePageStatus(rec);
    }
    notifyMutated();
  }

  const setFlowView = (v) => { view = v === 'src' || v === 'zh' ? v : 'dual'; syncViewClass(); notifyMutated(); };
  function setFlowGran(g) {
    const next = g === 'sent' ? 'sent' : 'para';
    if (next !== gran) cancelInFlightFlow();
    gran = next; syncGranButtons();
    for (const rec of pageRecs) { if (rec.hydrated) rec.blocks.forEach((b) => renderBlockTranslation(b, { quiet: true })); updatePageStatus(rec); }
    notifyMutated();
  }

  function collectFlowSegments(onlyPage) {
    const segs = [], zhOnly = view === 'zh', tgtLang = typeof actions.targetLang === 'function' ? actions.targetLang() : 'zh-CN';
    const pushSeg = (raw, extra) => splitLong(raw, segs.length === 0 ? 160 : 800).forEach((p) => { if (/\p{L}/u.test(p)) segs.push({ text: p, ...(extra || {}) }); });
    let any = false;
    for (const rec of pageRecs) {
      if (onlyPage != null && rec.page !== onlyPage) continue;
      if (hydratePage(rec)) any = true;
      for (const blk of rec.blocks) {
        if (gran === 'sent' && blk.sentLines.length) {
          for (const line of blk.sentLines) { const zhT = zhOnly ? readTransText(line.zhEl) : ''; zhT ? pushSeg(zhT, { el: line.zhEl, lang: tgtLang, page: rec.page }) : pushSeg(line.text, { el: line.enEl, page: rec.page }); }
          continue;
        }
        if (zhOnly && blk.hasTrans) {
          const zhEl = blk.transWrap.querySelector('.pdf-flow-zh'), zhT = readTransText(zhEl);
          if (zhT) { splitSents(zhT).forEach((s) => pushSeg(s.text, { el: zhEl, lang: tgtLang, page: rec.page })); continue; }
        }
        splitSents(blk.text).forEach((s) => pushSeg(s.text, { el: blk.srcEl, page: rec.page }));
      }
    }
    if (any) notifyMutated();
    return segs;
  }

  function renderFlowPages(data) {
    if (!flowRoot) return;
    const pages = Array.isArray(data?.pages) ? data.pages : [];
    pageRecs = []; flowRoot.innerHTML = '';
    if (!pages.length) { flowRoot.innerHTML = '<div class="pdf-flow-loading">这篇 PDF 没有可提取的正文文字（可能是纯扫描图片 PDF），请使用原版 PDF 视图阅读。</div>'; return; }
    barEl = document.createElement('div'); barEl.className = 'pdf-flow-bar';
    barEl.innerHTML = '<div class="pdf-flow-group"><button type="button" class="btn btn-mini" id="pdf-flow-prev">上一页</button><select id="pdf-flow-page" class="pdf-flow-page-select" aria-label="选择 PDF 页码"></select><button type="button" class="btn btn-mini" id="pdf-flow-next">下一页</button><button type="button" class="btn btn-mini btn-primary" id="pdf-flow-trans-page">逐页翻译</button></div><div class="pdf-flow-group"><span class="pdf-flow-seg pdf-flow-gran" role="group" aria-label="翻译粒度"><button type="button" data-gran="para" class="active">逐段</button><button type="button" data-gran="sent">逐句</button></span><span class="pdf-flow-seg pdf-flow-view" role="group" aria-label="显示模式"><button type="button" data-view="src">原文</button><button type="button" data-view="dual" class="active">双语</button><button type="button" data-view="zh">仅译文</button></span></div>';
    const bodyEl = document.createElement('div'); bodyEl.className = 'pdf-flow-body';
    const innerEl = document.createElement('div'); innerEl.className = 'pdf-flow-inner';
    bodyEl.appendChild(innerEl); flowRoot.appendChild(barEl); flowRoot.appendChild(bodyEl);
    pageSelectEl = $('#pdf-flow-page', barEl); prevBtn = $('#pdf-flow-prev', barEl); nextBtn = $('#pdf-flow-next', barEl); transPageBtn = $('#pdf-flow-trans-page', barEl);

    const useLazy = pages.length > 6 && typeof IntersectionObserver === 'function';
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : innerEl;
    pages.forEach((pg, idx) => {
      const pNum = pg.page || (idx + 1);
      if (pageSelectEl) { const opt = document.createElement('option'); opt.value = String(pNum); opt.textContent = `第 ${pNum} / ${pages.length} 页`; pageSelectEl.appendChild(opt); }
      const sectionEl = document.createElement('section'); sectionEl.className = 'pdf-flow-page'; sectionEl.dataset.page = String(pNum);
      const headEl = document.createElement('div'); headEl.className = 'pdf-flow-page-head';
      headEl.innerHTML = `<div class="pdf-flow-page-title"><span>第 ${pNum} 页</span><span class="pdf-page-status"></span></div><div class="pdf-flow-page-actions"><button type="button" class="btn btn-mini btn-primary pdf-page-trans-btn">翻译本页</button><button type="button" class="btn btn-mini pdf-page-read-btn">🔊 朗读本页</button></div>`;
      sectionEl.appendChild(headEl);
      const statusEl = headEl.querySelector('.pdf-page-status'), transBtn = headEl.querySelector('.pdf-page-trans-btn');
      const rec = { page: pNum, sectionEl, statusEl, transBtn, translating: false, hydrated: false, rawBlocks: pg.blocks || [], blocks: [] };
      transBtn?.addEventListener('click', () => translateFlowPage(pNum));
      headEl.querySelector('.pdf-page-read-btn')?.addEventListener('click', () => { if (actions.isTtsActive?.()) actions.stopTts?.(); pendingReadPage = pNum; actions.startArticle?.(); });
      if (!useLazy || idx < 3) hydratePage(rec);
      else { if (sectionEl.style) sectionEl.style.minHeight = Math.max(240, (pg.blocks || []).length * 42) + 'px'; statusEl.textContent = `共 ${(pg.blocks || []).length} 段（滚动加载）`; }
      pageRecs.push(rec); frag.appendChild(sectionEl);
    });
    if (frag !== innerEl) innerEl.appendChild(frag);
    disconnectObserver();
    if (useLazy) {
      observer = new IntersectionObserver((entries) => {
        if (!isAlive()) return disconnectObserver();
        let any = false;
        for (const en of entries) { if (!en.isIntersecting) continue; const r = pageRecs.find((x) => x.page === parseInt(en.target.dataset.page, 10)); if (r && !r.hydrated) { if (hydratePage(r)) any = true; } else observer?.unobserve(en.target); }
        if (any) notifyMutated();
      }, { rootMargin: '800px 0px' });
      pageRecs.forEach((r) => { if (!r.hydrated) observer.observe(r.sectionEl); });
    }
    currentPage = pageRecs[0]?.page || 1; syncPageNav(); syncGranButtons(); syncViewClass();
    const stepPage = (d) => { const i = pageRecs.findIndex((r) => r.page === currentPage), next = pageRecs[Math.max(0, Math.min(pageRecs.length - 1, (i < 0 ? 0 : i) + d))]; if (next) goToFlowPage(next.page); };
    prevBtn?.addEventListener('click', () => stepPage(-1)); nextBtn?.addEventListener('click', () => stepPage(1));
    pageSelectEl?.addEventListener('change', () => goToFlowPage(pageSelectEl.value));
    transPageBtn?.addEventListener('click', () => translateFlowPage(currentPage));
    $$('.pdf-flow-gran button', barEl).forEach((b) => b.addEventListener('click', () => setFlowGran(b.dataset.gran)));
    $$('.pdf-flow-view button', barEl).forEach((b) => b.addEventListener('click', () => setFlowView(b.dataset.view)));
    notifyMutated();
  }

  async function fetchFlowPages() {
    const v = getViewer?.();
    if (v?.readyPromise) await v.readyPromise;
    const session = v?.getSession?.() || null;
    return loadPdfPagesCached(filePath, { localSource, isLocal: localMode, session, skipLocalPdfJs: Boolean(!session && v?.pdfjsFailed) });
  }
  function refreshFlowFromCache() {
    let any = false;
    for (const rec of pageRecs) {
      if (!rec.hydrated) continue;
      rec.blocks.forEach((b) => renderBlockTranslation(b, { quiet: true }));
      updatePageStatus(rec); any = true;
    }
    if (any) notifyMutated();
  }
  function ensureFlowLoaded(syncPage = 0) {
    if (loaded) {
      refreshFlowFromCache();
      if (syncPage > 1 && syncPage !== currentPage) goToFlowPage(syncPage, { silent: true, instant: true });
      return Promise.resolve();
    }
    if (loadPromise) return loadPromise;
    if (flowRoot) flowRoot.innerHTML = '<div class="pdf-flow-loading">正在抽取 PDF 段落结构…</div>';
    return (loadPromise = (async () => {
      try {
        const data = await fetchFlowPages();
        if (!isAlive()) return;
        if (!data) throw new Error('未能提取到 PDF 段落内容');
        if (data.lang) state.docLang = data.lang; else if (data.sample) actions.detectDocLanguage?.(data.sample, filePath);
        loaded = true; renderFlowPages(data);
        if (syncPage > 1) goToFlowPage(syncPage, { silent: true, instant: true });
      } catch (e) {
        if (!isAlive()) return;
        if (flowRoot) flowRoot.innerHTML = `<div class="pdf-flow-loading">PDF 段落抽取失败：${escapeHtml(e?.message || '未知错误')}</div>`;
        toast('PDF 段落抽取失败：' + (e?.message || '未知错误'), 'err');
      } finally { loadPromise = null; }
    })());
  }

  function toggleFlowMode(forceState) {
    const next = forceState === undefined ? !active : Boolean(forceState);
    if (next === active) return active ? (loadPromise || Promise.resolve()) : Promise.resolve();
    if (actions.isTtsActive?.()) actions.stopTts?.();
    if (!next) cancelInFlightFlow();
    const v = getViewer?.(), startPage = next && v?.ready ? (v.currentPage?.() || 1) : 0;
    active = next; if (frames) frames.hidden = active; if (flowRoot) flowRoot.hidden = !active;
    v?.setHiddenByFlow?.(active);
    if (flowToggleBtn) { flowToggleBtn.classList.toggle('active', active); flowToggleBtn.textContent = active ? '原版 PDF' : '流式阅读'; }
    if (!active) {
      if (v?.ready && currentPage >= 1 && v.currentPage?.() !== currentPage) v.goToPage?.(currentPage, { silent: true, instant: true });
      onExitFlow?.();
    }
    syncTopBilingual();
    const p = active ? ensureFlowLoaded(startPage) : Promise.resolve();
    notifyMutated(); return p;
  }

  flowToggleBtn?.addEventListener('click', () => toggleFlowMode());
  controller = {
    get active() { return active; }, get view() { return view; }, get gran() { return gran; }, isLocal: localMode,
    currentPage: () => currentPage, toggle: toggleFlowMode, setView: setFlowView,
    cycleView: () => setFlowView(view === 'src' ? 'dual' : view === 'dual' ? 'zh' : 'src'),
    setGran: setFlowGran, goToPage: goToFlowPage, translatePage: translateFlowPage, translateBlock: translateFlowBlock,
    clearTranslations: clearFlowTranslations, dispose: () => { cancelInFlightFlow(); disconnectObserver(); },
    extractPages: fetchFlowPages, consumePendingPage: () => { const p = pendingReadPage; pendingReadPage = null; return p; }, collectSegments: collectFlowSegments,
  };
  state.pdfFlow = controller;
  return { clearFlowTranslations };
}
