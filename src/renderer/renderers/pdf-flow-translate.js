/* ==========================================================================
   FolioPrism（棱阅）—— PDF 流式阅读翻译调度与译文挂载
   ========================================================================== */

import { toast } from '../core/dom.js';
import { actions } from '../core/state.js';
import { apiPost, runConcurrentTranslateBatches } from '../core/api.js';

export function createPdfFlowTranslator({
  docDir,
  isAlive,
  getFlowSignal,
  getFlowGran,
  getFlowGen,
  getPageRecs,
  getFlowCurrentPage,
  setFlowCurrentPage,
  getFlowTransPageBtn,
  getActivePageJobs,
  setActivePageJobs,
  syncFlowPageNav,
  ensureDualView,
  hydratePage,
  notifyMutated,
}) {
  const fallbackCache = new Map();
  const getBiCache = () => (typeof actions.getBiCache === 'function' ? actions.getBiCache() : fallbackCache);
  const shouldSkip = (t) => (typeof actions.shouldSkipTranslation === 'function' ? actions.shouldSkipTranslation(t) : false);
  const splitSents = (t) => (typeof actions.splitSentences === 'function' ? actions.splitSentences(t) : [{ text: t }]);
  const setTranslated = (el, zh) => { if (typeof actions.setTranslatedNodeText === 'function') actions.setTranslatedNodeText(el, zh); else el.textContent = zh; };
  const makeTtsBtn = (getText, el, opts) => (typeof actions.makeTtsButton === 'function' ? actions.makeTtsButton(getText, el, opts) : document.createElement('span'));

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
    const flowGran = getFlowGran();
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
    ensureDualView();
    if (getFlowGran() === 'para') {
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
      const gen = getFlowGen();
      const sig = getFlowSignal();
      blk.translating = true;
      blk.transBtn.disabled = true;
      blk.transBtn.textContent = '译中…';
      try {
        const r = await apiPost('/api/translate', { texts: [blk.text], dir: docDir }, sig ? { signal: sig } : undefined);
        if (!isAlive() || gen !== getFlowGen()) return;
        const tr = r && r.translations && r.translations[0] ? String(r.translations[0]).trim() : '';
        if (!tr) {
          toast('本段翻译失败，请稍后重试', 'warn');
          return;
        }
        if (tr !== blk.text) biCache.set(blk.text, tr);
        blk.translated = tr;
      } catch (e) {
        if (isAlive() && gen === getFlowGen() && !(e && e.name === 'AbortError')) toast('翻译失败：' + e.message, 'err');
      } finally {
        if (isAlive() && gen === getFlowGen()) {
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
    const gen = getFlowGen();
    const sig = getFlowSignal();
    blk.translating = true;
    blk.transBtn.disabled = true;
    blk.transBtn.textContent = '译中…';
    try {
      for (let i = 0; i < missing.length; i += 20) {
        if (!isAlive() || gen !== getFlowGen()) return;
        const part = missing.slice(i, i + 20);
        const r = await apiPost('/api/translate', { texts: part, dir: docDir }, sig ? { signal: sig } : undefined);
        if (!isAlive() || gen !== getFlowGen()) return;
        const trs = (r && r.translations) || [];
        part.forEach((t, j) => {
          const zh = trs[j] ? String(trs[j]).trim() : '';
          if (zh && zh !== t) biCache.set(t, zh);
          if (zh) blk.sentMap.set(t, zh);
        });
      }
    } catch (e) {
      if (isAlive() && gen === getFlowGen() && !(e && e.name === 'AbortError')) toast('翻译失败：' + e.message, 'err');
    } finally {
      if (isAlive() && gen === getFlowGen()) {
        blk.translating = false;
        blk.transBtn.disabled = false;
        renderBlockTranslation(blk);
        updatePageStatus(blk.pageRec);
      }
    }
  }

  async function translateFlowPage(pageNum) {
    const biCache = getBiCache();
    const pNum = parseInt(pageNum, 10) || getFlowCurrentPage() || 1;
    const rec = getPageRecs().find((r) => r.page === pNum);
    if (!rec || rec.translating) return;
    if (hydratePage(rec)) notifyMutated();
    setFlowCurrentPage(pNum);
    syncFlowPageNav();
    ensureDualView();

    const granAtStart = getFlowGran();
    const unique = [];
    const seen = Object.create(null);
    rec.blocks.forEach((blk) => {
      if (granAtStart === 'sent') {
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
        if (granAtStart === 'sent') blk.sentActive = true;
        else blk.translated = biCache.get(blk.text) || blk.translated;
        renderBlockTranslation(blk);
      });
      updatePageStatus(rec);
      toast('第 ' + pNum + ' 页已全部翻译');
      return;
    }

    const gen = getFlowGen();
    const sig = getFlowSignal();
    rec.translating = true;
    setActivePageJobs(getActivePageJobs() + 1);
    if (rec.transBtn) {
      rec.transBtn.disabled = true;
      rec.transBtn.textContent = '译 ' + done + '/' + total;
    }
    const transBtn = getFlowTransPageBtn();
    if (transBtn) {
      transBtn.disabled = true;
      transBtn.textContent = '译第 ' + pNum + ' 页 ' + done + '/' + total;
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
        isCancelled: () => !isAlive() || gen !== getFlowGen() || granAtStart !== getFlowGran(),
        onBatchDone: ({ got }) => {
          done += got;
          if (!isAlive() || gen !== getFlowGen() || granAtStart !== getFlowGran()) return;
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
          const curTransBtn = getFlowTransPageBtn();
          if (curTransBtn) curTransBtn.textContent = '译第 ' + pNum + ' 页 ' + done + '/' + total;
        },
      });
      failed = res.failed;
      if (isAlive() && gen === getFlowGen() && granAtStart === getFlowGran()) {
        if (failed) toast('第 ' + pNum + ' 页已翻译，但有 ' + failed + ' 处失败，可再次点击重试', 'warn');
        else toast('第 ' + pNum + ' 页翻译完成');
      }
    } catch (e) {
      if (isAlive() && gen === getFlowGen() && !(e && e.name === 'AbortError')) toast('第 ' + pNum + ' 页翻译失败：' + e.message, 'err');
    } finally {
      if (isAlive() && gen === getFlowGen()) {
        rec.translating = false;
        if (rec.transBtn) rec.transBtn.disabled = false;
        const nextJobs = Math.max(0, getActivePageJobs() - 1);
        setActivePageJobs(nextJobs);
        const curTransBtn = getFlowTransPageBtn();
        if (curTransBtn && nextJobs === 0) {
          curTransBtn.disabled = false;
          curTransBtn.textContent = '逐页翻译';
        }
        updatePageStatus(rec);
      }
    }
  }

  return {
    updatePageStatus,
    renderBlockTranslation,
    translateFlowBlock,
    translateFlowPage,
  };
}
