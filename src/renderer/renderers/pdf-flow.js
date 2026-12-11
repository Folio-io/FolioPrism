/* ==========================================================================
   FolioPrism（棱阅）—— PDF 流式阅读视图控制器
   ========================================================================== */

import { $, $$, escapeHtml, dirOf, toast } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { apiPost, runConcurrentTranslateBatches } from '../core/api.js';
import { loadPdfPagesCached } from './pdf-extract.js';

/**
 * 为当前打开的 PDF 视图挂载流式阅读控制器（逐页/逐段/逐句翻译与朗读分段），
 * 并把控制句柄写入 state.pdfFlow。
 */
export function attachPdfFlowController({
  filePath,
  frames,
  flowRoot,
  flowToggleBtn,
  alive,
  localSource = null,
  isLocal = false
}) {
  const localMode = Boolean(isLocal || localSource);
  const docDir = localMode || state.isWebLocalFile ? '' : dirOf(filePath || '');
  let flowActive = false, flowLoaded = false, flowLoadPromise = null, flowGen = 0;
  let flowView = 'dual', flowGran = 'para', flowCurrentPage = 1, flowPendingReadPage = null;
  let pageRecs = [], flowObserver = null, flowAbortCtrl = null, activePageJobs = 0, controller = null;
  let flowBarEl = null, flowBodyEl = null, flowPageSelectEl = null, flowPrevBtn = null, flowNextBtn = null, flowTransPageBtn = null;

  const isAlive = () => Boolean(alive() && state.pdfFlow === controller);
  const disconnectObserver = () => { if (flowObserver) { flowObserver.disconnect(); flowObserver = null; } };
  const abortFlowTasks = () => {
    if (flowAbortCtrl) { try { flowAbortCtrl.abort(); } catch (_) { /* ignore */ } flowAbortCtrl = null; }
  };
  const getFlowSignal = () => {
    if (typeof AbortController !== 'function') return undefined;
    if (!flowAbortCtrl || flowAbortCtrl.signal.aborted) flowAbortCtrl = new AbortController();
    return flowAbortCtrl.signal;
  };
  const fallbackCache = new Map();
  const getBiCache = () => (typeof actions.getBiCache === 'function' ? actions.getBiCache() : fallbackCache);
  const shouldSkip = (t) => (typeof actions.shouldSkipTranslation === 'function' ? actions.shouldSkipTranslation(t) : false);
  const splitSents = (t) => (typeof actions.splitSentences === 'function' ? actions.splitSentences(t) : [{ text: t }]);
  const splitLong = (raw, maxLen) => (typeof actions.splitLongPiece === 'function' ? actions.splitLongPiece(raw, maxLen) : [raw]);
  const setTranslated = (el, zh) => { if (typeof actions.setTranslatedNodeText === 'function') actions.setTranslatedNodeText(el, zh); else el.textContent = zh; };
  const makeTtsBtn = (getText, el, opts) => (typeof actions.makeTtsButton === 'function' ? actions.makeTtsButton(getText, el, opts) : document.createElement('span'));
  const readTransText = (el) => (typeof actions.readableTranslationText === 'function' ? actions.readableTranslationText(el) : (el ? el.textContent.trim() : ''));
  const notifyMutated = () => { if (typeof actions.onDocContentMutated === 'function') actions.onDocContentMutated(); };

  function syncTopBilingualButton() {
    const topBtn = $('#btn-bilingual');
    if (!topBtn || !isAlive()) return;
    if (!flowActive) {
      topBtn.classList.remove('active');
      topBtn.textContent = '双语';
      return;
    }
    topBtn.classList.toggle('active', flowView !== 'src');
    topBtn.textContent = flowView === 'dual' ? '双语 ✓' : flowView === 'zh' ? '仅译文' : '双语';
  }

  function syncFlowViewClass() {
    if (!flowRoot) return;
    flowRoot.classList.remove('flow-mode-src', 'flow-mode-dual', 'flow-mode-zh');
    flowRoot.classList.add('flow-mode-' + flowView);
    if (flowBarEl) {
      $$('.pdf-flow-view button', flowBarEl).forEach((b) => {
        b.classList.toggle('active', b.dataset.view === flowView);
      });
    }
    syncTopBilingualButton();
  }

  function syncFlowGranButtons() {
    if (!flowBarEl) return;
    $$('.pdf-flow-gran button', flowBarEl).forEach((b) => {
      b.classList.toggle('active', b.dataset.gran === flowGran);
    });
  }

  function syncFlowPageNav() {
    const curIdx = pageRecs.findIndex((r) => r.page === flowCurrentPage);
    if (flowPageSelectEl) flowPageSelectEl.value = String(flowCurrentPage);
    if (flowPrevBtn) flowPrevBtn.disabled = curIdx <= 0;
    if (flowNextBtn) flowNextBtn.disabled = curIdx < 0 || curIdx >= pageRecs.length - 1;
  }

  function hydratePage(rec) {
    if (!rec || rec.hydrated) return false;
    rec.hydrated = true;
    if (flowObserver && rec.sectionEl) flowObserver.unobserve(rec.sectionEl);
    (rec.rawBlocks || []).forEach((b) => {
      const text = String(b.text || '').replace(/\s+/g, ' ').trim();
      if (!text) return;
      const blockEl = document.createElement('div');
      blockEl.className = 'pdf-flow-block';
      blockEl.dataset.blockId = b.id || '';
      const srcEl = document.createElement(b.kind === 'heading' ? 'h3' : 'p');
      srcEl.className = 'pdf-flow-src';
      const srcTextEl = document.createElement('span');
      srcTextEl.className = 'pdf-flow-src-text';
      srcTextEl.textContent = text;
      const blkTransBtn = document.createElement('button');
      blkTransBtn.type = 'button';
      blkTransBtn.className = 'pdf-block-trans-btn';
      blkTransBtn.title = '翻译本段';
      blkTransBtn.setAttribute('aria-label', '翻译本段');
      blkTransBtn.textContent = '译';
      srcEl.appendChild(srcTextEl);
      srcEl.appendChild(blkTransBtn);
      srcEl.appendChild(makeTtsBtn(() => text, srcEl));
      const transWrap = document.createElement('div');
      transWrap.className = 'pdf-flow-trans';
      blockEl.appendChild(srcEl);
      blockEl.appendChild(transWrap);
      rec.sectionEl.appendChild(blockEl);
      const blkRec = {
        id: b.id || '', page: rec.page, kind: b.kind || 'paragraph', text,
        blockEl, srcEl, transBtn: blkTransBtn, transWrap, pageRec: rec,
        translating: false, translated: '', hasTrans: false,
        sentActive: false, sentMap: new Map(), sentLines: []
      };
      blkTransBtn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        flowCurrentPage = rec.page; syncFlowPageNav(); translateFlowBlock(blkRec);
      });
      rec.blocks.push(blkRec);
      renderBlockTranslation(blkRec, { quiet: true });
    });
    if (rec.sectionEl.style) rec.sectionEl.style.minHeight = '';
    updatePageStatus(rec);
    return true;
  }

  function goToFlowPage(pageNum) {
    const total = pageRecs.length;
    if (!total) return;
    const parsed = parseInt(pageNum, 10);
    let idx = Number.isFinite(parsed) ? pageRecs.findIndex((r) => r.page === parsed) : -1;
    if (idx < 0) idx = Math.max(0, Math.min(total - 1, (parsed || 1) - 1));
    const rec = pageRecs[idx];
    if (!rec) return;
    const p = rec.page;
    if (p !== flowCurrentPage && typeof actions.pushJumpPoint === 'function') actions.pushJumpPoint('PDF 第 ' + flowCurrentPage + ' 页');
    flowCurrentPage = p;
    syncFlowPageNav();
    let hydratedAny = false;
    for (let d = -1; d <= 1; d++) {
      if (hydratePage(pageRecs[idx + d])) hydratedAny = true;
    }
    if (hydratedAny) notifyMutated();
    const hasLazyAbove = pageRecs.some((r, i) => i < idx && !r.hydrated);
    if (rec.sectionEl && typeof rec.sectionEl.scrollIntoView === 'function') {
      rec.sectionEl.scrollIntoView({ behavior: hasLazyAbove ? 'instant' : 'smooth', block: 'start' });
    }
  }

  function updatePageStatus(rec) {
    if (!rec) return;
    if (!rec.hydrated) {
      if (rec.statusEl) rec.statusEl.textContent = '共 ' + (rec.rawBlocks || []).length + ' 段（滚动加载）';
      if (rec.transBtn && !rec.translating) rec.transBtn.textContent = '翻译本页';
      return;
    }
    const total = rec.blocks.length;
    const done = rec.blocks.filter((b) => b.hasTrans).length;
    if (rec.statusEl) {
      rec.statusEl.textContent = done > 0 ? '已译 ' + done + '/' + total + ' 段' : '共 ' + total + ' 段';
    }
    if (rec.transBtn && !rec.translating) {
      const translatableTotal = rec.blocks.filter((b) => !shouldSkip(b.text)).length;
      rec.transBtn.textContent = translatableTotal > 0 && done >= translatableTotal ? '已译本页' : '翻译本页';
    }
  }

  function renderBlockTranslation(blk, opts) {
    if (!blk || !blk.transWrap) return;
    const biCache = getBiCache();
    blk.transWrap.innerHTML = '';
    blk.sentLines = [];
    blk.blockEl.classList.remove('has-trans', 'pdf-flow-sent-mode');

    if (flowGran === 'sent') {
      const rawSents = splitSents(blk.text);
      const sents = rawSents.length ? rawSents : [{ text: blk.text }];
      const cachedCount = sents.filter((s) => !!(biCache.get(s.text) || (blk.sentMap && blk.sentMap.get(s.text)))).length;
      if (!blk.sentActive && cachedCount === 0) {
        blk.hasTrans = false;
        if (blk.transBtn && !blk.translating) {
          blk.transBtn.textContent = '译';
          blk.transBtn.classList.remove('translated');
        }
        return;
      }
      const holder = document.createElement('div');
      holder.className = 'bi-lines';
      let anyTrans = false;
      sents.forEach((s) => {
        const en = document.createElement('div');
        en.className = 'bi-en';
        const enSpan = document.createElement('span');
        enSpan.className = 'pdf-flow-src-text';
        enSpan.textContent = s.text;
        en.appendChild(enSpan);
        en.appendChild(makeTtsBtn(s.text, en));

        const zhEl = document.createElement('div');
        zhEl.className = 'bi-zh';
        const zh = (blk.sentMap && blk.sentMap.get(s.text)) || biCache.get(s.text) || '';
        if (zh) {
          anyTrans = true;
          setTranslated(zhEl, zh);
          zhEl.classList.add('filled');
          en.classList.add('has-trans');
        }
        holder.appendChild(en);
        holder.appendChild(zhEl);
        blk.sentLines.push({ text: s.text, enEl: en, zhEl: zhEl });
      });
      blk.transWrap.appendChild(holder);
      blk.blockEl.classList.add('pdf-flow-sent-mode');
      blk.hasTrans = anyTrans;
      if (anyTrans) blk.blockEl.classList.add('has-trans');
      if (blk.transBtn && !blk.translating) {
        blk.transBtn.textContent = anyTrans ? '已译' : '译';
        blk.transBtn.classList.toggle('translated', anyTrans);
      }
      if (!opts || !opts.quiet) notifyMutated();
      return;
    }

    const tr = blk.translated || biCache.get(blk.text) || '';
    if (tr) {
      blk.translated = tr;
      blk.hasTrans = true;
      const zhEl = document.createElement('div');
      zhEl.className = 'pdf-flow-zh trans-block';
      setTranslated(zhEl, tr);
      blk.transWrap.appendChild(zhEl);
      blk.blockEl.classList.add('has-trans');
      if (blk.transBtn && !blk.translating) {
        blk.transBtn.textContent = '已译';
        blk.transBtn.classList.add('translated');
      }
    } else {
      blk.hasTrans = false;
      if (blk.transBtn && !blk.translating) {
        blk.transBtn.textContent = '译';
        blk.transBtn.classList.remove('translated');
      }
    }
    if (!opts || !opts.quiet) notifyMutated();
  }

  async function translateFlowBlock(blk) {
    if (!blk || blk.translating) return;
    const biCache = getBiCache();
    if (flowView === 'src') {
      flowView = 'dual';
      syncFlowViewClass();
    }
    if (flowGran === 'para') {
      if (shouldSkip(blk.text)) {
        toast('该段已是目标语言，无需翻译');
        return;
      }
      const cached = biCache.get(blk.text);
      if (cached) {
        blk.translated = cached;
        renderBlockTranslation(blk);
        updatePageStatus(blk.pageRec);
        return;
      }
      const gen = flowGen;
      const sig = getFlowSignal();
      blk.translating = true;
      blk.transBtn.disabled = true;
      blk.transBtn.textContent = '译中…';
      try {
        const r = await apiPost('/api/translate', { texts: [blk.text], dir: docDir }, sig ? { signal: sig } : undefined);
        if (!isAlive() || gen !== flowGen) return;
        const tr = r && r.translations && r.translations[0] ? String(r.translations[0]).trim() : '';
        if (!tr) {
          toast('本段翻译失败，请稍后重试', 'warn');
          return;
        }
        if (tr !== blk.text) biCache.set(blk.text, tr);
        blk.translated = tr;
      } catch (e) {
        if (isAlive() && gen === flowGen && !(e && e.name === 'AbortError')) toast('翻译失败：' + e.message, 'err');
      } finally {
        if (isAlive() && gen === flowGen) {
          blk.translating = false;
          blk.transBtn.disabled = false;
          renderBlockTranslation(blk);
          updatePageStatus(blk.pageRec);
        }
      }
      return;
    }

    const rawSents = splitSents(blk.text);
    const sents = rawSents.length ? rawSents : [{ text: blk.text }];
    const unique = [];
    const seen = Object.create(null);
    sents.forEach((s) => {
      if (shouldSkip(s.text)) return;
      if (!seen[s.text]) {
        seen[s.text] = true;
        unique.push(s.text);
      }
    });
    if (!unique.length) {
      toast('该段已是目标语言，无需翻译');
      return;
    }
    const missing = unique.filter((t) => !biCache.has(t));
    blk.sentActive = true;
    if (!missing.length) {
      renderBlockTranslation(blk);
      updatePageStatus(blk.pageRec);
      return;
    }
    const gen = flowGen;
    const sig = getFlowSignal();
    blk.translating = true;
    blk.transBtn.disabled = true;
    blk.transBtn.textContent = '译中…';
    try {
      for (let i = 0; i < missing.length; i += 20) {
        if (!isAlive() || gen !== flowGen) return;
        const part = missing.slice(i, i + 20);
        const r = await apiPost('/api/translate', { texts: part, dir: docDir }, sig ? { signal: sig } : undefined);
        if (!isAlive() || gen !== flowGen) return;
        const trs = (r && r.translations) || [];
        part.forEach((t, j) => {
          const zh = trs[j] ? String(trs[j]).trim() : '';
          if (zh && zh !== t) biCache.set(t, zh);
          if (zh) blk.sentMap.set(t, zh);
        });
      }
    } catch (e) {
      if (isAlive() && gen === flowGen && !(e && e.name === 'AbortError')) toast('翻译失败：' + e.message, 'err');
    } finally {
      if (isAlive() && gen === flowGen) {
        blk.translating = false;
        blk.transBtn.disabled = false;
        renderBlockTranslation(blk);
        updatePageStatus(blk.pageRec);
      }
    }
  }

  async function translateFlowPage(pageNum) {
    const biCache = getBiCache();
    const pNum = parseInt(pageNum, 10) || flowCurrentPage || 1;
    const rec = pageRecs.find((r) => r.page === pNum);
    if (!rec || rec.translating) return;
    if (hydratePage(rec)) notifyMutated();
    flowCurrentPage = pNum;
    syncFlowPageNav();
    if (flowView === 'src') {
      flowView = 'dual';
      syncFlowViewClass();
    }

    const unique = [];
    const seen = Object.create(null);
    rec.blocks.forEach((blk) => {
      if (flowGran === 'sent') {
        const rawSents = splitSents(blk.text);
        const sents = rawSents.length ? rawSents : [{ text: blk.text }];
        sents.forEach((s) => {
          if (shouldSkip(s.text)) return;
          if (!seen[s.text]) {
            seen[s.text] = true;
            unique.push(s.text);
          }
        });
      } else {
        if (shouldSkip(blk.text)) return;
        if (!seen[blk.text]) {
          seen[blk.text] = true;
          unique.push(blk.text);
        }
      }
    });

    if (!unique.length) {
      toast('第 ' + pNum + ' 页没有需要翻译的段落');
      return;
    }

    const missing = unique.filter((t) => !biCache.has(t));
    const total = unique.length;
    let done = total - missing.length;

    if (!missing.length) {
      rec.blocks.forEach((blk) => {
        if (flowGran === 'sent') blk.sentActive = true;
        else blk.translated = biCache.get(blk.text) || blk.translated;
        renderBlockTranslation(blk);
      });
      updatePageStatus(rec);
      toast('第 ' + pNum + ' 页已全部翻译');
      return;
    }

    const gen = flowGen;
    const granAtStart = flowGran;
    const sig = getFlowSignal();
    rec.translating = true;
    activePageJobs++;
    if (rec.transBtn) {
      rec.transBtn.disabled = true;
      rec.transBtn.textContent = '译 ' + done + '/' + total;
    }
    if (flowTransPageBtn) {
      flowTransPageBtn.disabled = true;
      flowTransPageBtn.textContent = '译第 ' + pNum + ' 页 ' + done + '/' + total;
    }

    let failed = 0;
    try {
      const res = await runConcurrentTranslateBatches({
        texts: missing,
        dir: docDir,
        cache: biCache,
        concurrency: 3,
        priorityCount: Math.min(missing.length, 16),
        firstBatchSize: 8,
        batchSize: 20,
        signal: sig,
        isCancelled: () => !isAlive() || gen !== flowGen || granAtStart !== flowGran,
        onBatchDone: ({ got }) => {
          done += got;
          if (!isAlive() || gen !== flowGen || granAtStart !== flowGran) return;
          rec.blocks.forEach((blk) => {
            if (granAtStart === 'sent') {
              blk.sentActive = true;
            } else {
              const cached = biCache.get(blk.text);
              if (cached) blk.translated = cached;
            }
            renderBlockTranslation(blk);
          });
          updatePageStatus(rec);
          if (rec.transBtn) rec.transBtn.textContent = '译 ' + done + '/' + total;
          if (flowTransPageBtn) flowTransPageBtn.textContent = '译第 ' + pNum + ' 页 ' + done + '/' + total;
        },
      });
      failed = res.failed;
      if (isAlive() && gen === flowGen && granAtStart === flowGran) {
        if (failed) toast('第 ' + pNum + ' 页已翻译，但有 ' + failed + ' 处失败，可再次点击重试', 'warn');
        else toast('第 ' + pNum + ' 页翻译完成');
      }
    } catch (e) {
      if (isAlive() && gen === flowGen && !(e && e.name === 'AbortError')) toast('第 ' + pNum + ' 页翻译失败：' + e.message, 'err');
    } finally {
      if (isAlive() && gen === flowGen) {
        rec.translating = false;
        if (rec.transBtn) rec.transBtn.disabled = false;
        activePageJobs = Math.max(0, activePageJobs - 1);
        if (flowTransPageBtn && activePageJobs === 0) {
          flowTransPageBtn.disabled = false;
          flowTransPageBtn.textContent = '逐页翻译';
        }
        updatePageStatus(rec);
      }
    }
  }

  function cancelInFlightFlow() {
    flowGen++;
    abortFlowTasks();
    activePageJobs = 0;
    pageRecs.forEach((rec) => {
      rec.translating = false;
      if (rec.transBtn) rec.transBtn.disabled = false;
      rec.blocks.forEach((blk) => {
        blk.translating = false;
        if (blk.transBtn) { blk.transBtn.disabled = false; blk.transBtn.textContent = blk.hasTrans ? '已译' : '译'; }
      });
      updatePageStatus(rec);
    });
    if (flowTransPageBtn) { flowTransPageBtn.disabled = false; flowTransPageBtn.textContent = '逐页翻译'; }
  }

  function clearFlowTranslations() {
    cancelInFlightFlow();
    pageRecs.forEach((rec) => {
      rec.blocks.forEach((blk) => {
        blk.translated = ''; blk.hasTrans = false; blk.sentActive = false;
        blk.sentMap.clear(); blk.sentLines = [];
        renderBlockTranslation(blk);
      });
      updatePageStatus(rec);
    });
  }

  function setFlowView(view) {
    flowView = view === 'src' || view === 'zh' ? view : 'dual';
    syncFlowViewClass();
    notifyMutated();
  }

  function setFlowGran(gran) {
    const next = gran === 'sent' ? 'sent' : 'para';
    if (next !== flowGran) cancelInFlightFlow();
    flowGran = next;
    syncFlowGranButtons();
    pageRecs.forEach((rec) => {
      if (rec.hydrated) rec.blocks.forEach((blk) => renderBlockTranslation(blk, { quiet: true }));
      updatePageStatus(rec);
    });
    notifyMutated();
  }

  function collectFlowSegments(onlyPage) {
    const segs = [];
    const zhOnly = flowView === 'zh';
    const tgtLang = typeof actions.targetLang === 'function' ? actions.targetLang() : 'zh-CN';
    const pushSeg = (raw, extra) => {
      const maxLen = segs.length === 0 ? 160 : 800;
      splitLong(raw, maxLen).forEach((piece) => {
        if (/\p{L}/u.test(piece)) segs.push(Object.assign({ text: piece }, extra || {}));
      });
    };

    let hydratedAny = false;
    pageRecs.forEach((rec) => {
      if (onlyPage != null && rec.page !== onlyPage) return;
      if (hydratePage(rec)) hydratedAny = true;
      rec.blocks.forEach((blk) => {
        if (flowGran === 'sent' && blk.sentLines && blk.sentLines.length) {
          blk.sentLines.forEach((line) => {
            if (zhOnly) {
              const zhText = readTransText(line.zhEl);
              if (zhText) {
                pushSeg(zhText, { el: line.zhEl, lang: tgtLang, page: rec.page });
                return;
              }
            }
            pushSeg(line.text, { el: line.enEl, page: rec.page });
          });
          return;
        }
        if (zhOnly && blk.hasTrans) {
          const zhEl = blk.transWrap.querySelector('.pdf-flow-zh');
          const zhText = readTransText(zhEl);
          if (zhText) {
            splitSents(zhText).forEach((s) => {
              pushSeg(s.text, { el: zhEl, lang: tgtLang, page: rec.page });
            });
            return;
          }
        }
        splitSents(blk.text).forEach((s) => {
          pushSeg(s.text, { el: blk.srcEl, page: rec.page });
        });
      });
    });
    if (hydratedAny) notifyMutated();
    return segs;
  }

  function readFlowPage(pageNum) {
    if (typeof actions.isTtsActive === 'function' && actions.isTtsActive() && typeof actions.stopTts === 'function') {
      actions.stopTts();
    }
    flowPendingReadPage = pageNum;
    if (typeof actions.startArticle === 'function') actions.startArticle();
  }

  function renderFlowPages(data) {
    if (!flowRoot) return;
    const pages = (data && Array.isArray(data.pages)) ? data.pages : [];
    pageRecs = [];
    flowRoot.innerHTML = '';

    if (!pages.length) {
      flowRoot.innerHTML = '<div class="pdf-flow-loading">这篇 PDF 没有可提取的正文文字（可能是纯扫描图片 PDF），请使用原版 PDF 视图阅读。</div>';
      return;
    }

    const bar = document.createElement('div');
    bar.className = 'pdf-flow-bar';
    bar.innerHTML =
      '<div class="pdf-flow-group">' +
      '<button type="button" class="btn btn-mini" id="pdf-flow-prev">上一页</button>' +
      '<select id="pdf-flow-page" class="pdf-flow-page-select" aria-label="选择 PDF 页码"></select>' +
      '<button type="button" class="btn btn-mini" id="pdf-flow-next">下一页</button>' +
      '<button type="button" class="btn btn-mini btn-primary" id="pdf-flow-trans-page">逐页翻译</button>' +
      '</div>' +
      '<div class="pdf-flow-group">' +
      '<span class="pdf-flow-seg pdf-flow-gran" role="group" aria-label="翻译粒度">' +
      '<button type="button" data-gran="para" class="active">逐段</button>' +
      '<button type="button" data-gran="sent">逐句</button>' +
      '</span>' +
      '<span class="pdf-flow-seg pdf-flow-view" role="group" aria-label="显示模式">' +
      '<button type="button" data-view="src">原文</button>' +
      '<button type="button" data-view="dual" class="active">双语</button>' +
      '<button type="button" data-view="zh">仅译文</button>' +
      '</span>' +
      '</div>';

    const bodyEl = document.createElement('div');
    bodyEl.className = 'pdf-flow-body';
    const innerEl = document.createElement('div');
    innerEl.className = 'pdf-flow-inner';
    bodyEl.appendChild(innerEl);

    flowRoot.appendChild(bar);
    flowRoot.appendChild(bodyEl);

    flowBarEl = bar;
    flowBodyEl = bodyEl;
    flowPageSelectEl = $('#pdf-flow-page', bar);
    flowPrevBtn = $('#pdf-flow-prev', bar);
    flowNextBtn = $('#pdf-flow-next', bar);
    flowTransPageBtn = $('#pdf-flow-trans-page', bar);

    pages.forEach((pg, idx) => {
      const pNum = pg.page || (idx + 1);
      if (flowPageSelectEl) {
        const opt = document.createElement('option');
        opt.value = String(pNum);
        opt.textContent = '第 ' + pNum + ' / ' + pages.length + ' 页';
        flowPageSelectEl.appendChild(opt);
      }

      const sectionEl = document.createElement('section');
      sectionEl.className = 'pdf-flow-page';
      sectionEl.dataset.page = String(pNum);

      const headEl = document.createElement('div');
      headEl.className = 'pdf-flow-page-head';

      const titleEl = document.createElement('div');
      titleEl.className = 'pdf-flow-page-title';
      const labelSpan = document.createElement('span');
      labelSpan.textContent = '第 ' + pNum + ' 页';
      const statusEl = document.createElement('span');
      statusEl.className = 'pdf-page-status';
      titleEl.appendChild(labelSpan);
      titleEl.appendChild(statusEl);

      const actionsEl = document.createElement('div');
      actionsEl.className = 'pdf-flow-page-actions';
      const pageTransBtn = document.createElement('button');
      pageTransBtn.type = 'button';
      pageTransBtn.className = 'btn btn-mini btn-primary pdf-page-trans-btn';
      pageTransBtn.textContent = '翻译本页';
      const pageReadBtn = document.createElement('button');
      pageReadBtn.type = 'button';
      pageReadBtn.className = 'btn btn-mini pdf-page-read-btn';
      pageReadBtn.textContent = '🔊 朗读本页';
      actionsEl.appendChild(pageTransBtn);
      actionsEl.appendChild(pageReadBtn);

      headEl.appendChild(titleEl);
      headEl.appendChild(actionsEl);
      sectionEl.appendChild(headEl);

      const rec = {
        page: pNum, sectionEl, statusEl, transBtn: pageTransBtn,
        translating: false, hydrated: false, rawBlocks: pg.blocks || [], blocks: []
      };
      pageTransBtn.addEventListener('click', () => translateFlowPage(pNum));
      pageReadBtn.addEventListener('click', () => readFlowPage(pNum));
      const useLazy = pages.length > 6 && typeof IntersectionObserver === 'function';
      if (!useLazy || idx < 3) {
        hydratePage(rec);
      } else {
        if (sectionEl.style) sectionEl.style.minHeight = Math.max(240, (pg.blocks || []).length * 42) + 'px';
        statusEl.textContent = '共 ' + (pg.blocks || []).length + ' 段（滚动加载）';
      }
      pageRecs.push(rec);
      innerEl.appendChild(sectionEl);
    });

    disconnectObserver();
    if (pages.length > 6 && typeof IntersectionObserver === 'function') {
      flowObserver = new IntersectionObserver((entries) => {
        if (!isAlive()) { disconnectObserver(); return; }
        let hydratedAny = false;
        entries.forEach((en) => {
          if (!en.isIntersecting) return;
          const pNum = parseInt(en.target.dataset.page, 10);
          const r = pageRecs.find((x) => x.page === pNum);
          if (r && !r.hydrated) {
            if (hydratePage(r)) hydratedAny = true;
          } else if (flowObserver) {
            flowObserver.unobserve(en.target);
          }
        });
        if (hydratedAny) notifyMutated();
      }, { rootMargin: '800px 0px' });
      pageRecs.forEach((r) => { if (!r.hydrated) flowObserver.observe(r.sectionEl); });
    }

    flowCurrentPage = pageRecs[0] ? pageRecs[0].page : 1;
    syncFlowPageNav();
    syncFlowGranButtons();
    syncFlowViewClass();

    const stepFlowPage = (delta) => {
      const i = pageRecs.findIndex((r) => r.page === flowCurrentPage);
      const nextRec = pageRecs[Math.max(0, Math.min(pageRecs.length - 1, (i < 0 ? 0 : i) + delta))];
      if (nextRec) goToFlowPage(nextRec.page);
    };
    if (flowPrevBtn) flowPrevBtn.addEventListener('click', () => stepFlowPage(-1));
    if (flowNextBtn) flowNextBtn.addEventListener('click', () => stepFlowPage(1));
    if (flowPageSelectEl) flowPageSelectEl.addEventListener('change', () => goToFlowPage(flowPageSelectEl.value));
    if (flowTransPageBtn) flowTransPageBtn.addEventListener('click', () => translateFlowPage(flowCurrentPage));
    $$('.pdf-flow-gran button', bar).forEach((b) => b.addEventListener('click', () => setFlowGran(b.dataset.gran)));
    $$('.pdf-flow-view button', bar).forEach((b) => b.addEventListener('click', () => setFlowView(b.dataset.view)));
    notifyMutated();
  }

  function fetchFlowPages() {
    return loadPdfPagesCached(filePath, { localSource, isLocal: localMode });
  }

  function ensureFlowLoaded() {
    if (flowLoaded) return Promise.resolve();
    if (flowLoadPromise) return flowLoadPromise;
    if (flowRoot) flowRoot.innerHTML = '<div class="pdf-flow-loading">正在抽取 PDF 段落结构…</div>';
    flowLoadPromise = (async () => {
      try {
        const data = await fetchFlowPages();
        if (!isAlive()) return;
        if (!data) throw new Error('未能提取到 PDF 段落内容');
        if (data.lang) state.docLang = data.lang;
        else if (data.sample && typeof actions.detectDocLanguage === 'function') actions.detectDocLanguage(data.sample, filePath);
        flowLoaded = true;
        renderFlowPages(data);
      } catch (e) {
        if (!isAlive()) return;
        if (!localMode && e && e.status === 409) {
          toast('PDF 流式阅读需要先安装 PDF 引擎，正在打开设置…', 'warn');
          if (typeof actions.openTranslateSettings === 'function') actions.openTranslateSettings(true);
          toggleFlowMode(false);
        } else {
          if (flowRoot) flowRoot.innerHTML = '<div class="pdf-flow-loading">PDF 段落抽取失败：' + escapeHtml((e && e.message) || '未知错误') + '</div>';
          toast('PDF 段落抽取失败：' + ((e && e.message) || '未知错误'), 'err');
        }
      } finally {
        flowLoadPromise = null;
      }
    })();
    return flowLoadPromise;
  }

  function toggleFlowMode(forceState) {
    const next = forceState === undefined ? !flowActive : !!forceState;
    if (next === flowActive) return flowActive ? (flowLoadPromise || Promise.resolve()) : Promise.resolve();
    if (typeof actions.isTtsActive === 'function' && actions.isTtsActive() && typeof actions.stopTts === 'function') actions.stopTts();
    if (!next) cancelInFlightFlow();
    flowActive = next;
    if (frames) frames.hidden = flowActive;
    if (flowRoot) flowRoot.hidden = !flowActive;
    if (flowToggleBtn) { flowToggleBtn.classList.toggle('active', flowActive); flowToggleBtn.textContent = flowActive ? '原版 PDF' : '流式阅读'; }
    syncTopBilingualButton();
    const p = flowActive ? ensureFlowLoaded() : Promise.resolve();
    notifyMutated();
    return p;
  }

  if (flowToggleBtn) flowToggleBtn.addEventListener('click', () => toggleFlowMode());

  controller = {
    get active() { return flowActive; },
    get view() { return flowView; },
    get gran() { return flowGran; },
    isLocal: localMode,
    currentPage: () => flowCurrentPage,
    toggle: toggleFlowMode,
    setView: setFlowView,
    cycleView: () => setFlowView(flowView === 'src' ? 'dual' : flowView === 'dual' ? 'zh' : 'src'),
    setGran: setFlowGran,
    goToPage: goToFlowPage,
    translatePage: translateFlowPage,
    translateBlock: translateFlowBlock,
    clearTranslations: clearFlowTranslations,
    dispose: () => { cancelInFlightFlow(); disconnectObserver(); },
    extractPages: fetchFlowPages,
    consumePendingPage: () => { const p = flowPendingReadPage; flowPendingReadPage = null; return p; },
    collectSegments: collectFlowSegments
  };
  state.pdfFlow = controller;

  return { clearFlowTranslations };
}
