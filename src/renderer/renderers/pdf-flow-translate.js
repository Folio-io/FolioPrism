/* ==========================================================================
   FolioPrism（棱阅）—— PDF 流式阅读翻译调度与按批次增量译文挂载
   ========================================================================== */

import { toast } from '../core/dom.js';
import { actions } from '../core/state.js';
import { runConcurrentTranslateBatches } from '../core/api.js';

export function createPdfFlowTranslator(ctx) {
  const fallbackCache = new Map();
  const getBiCache = () => (typeof actions.getBiCache === 'function' ? actions.getBiCache() : fallbackCache);
  const shouldSkip = (t) => Boolean(actions.shouldSkipTranslation?.(t));
  const splitSents = (t) => { const s = actions.splitSentences?.(t); return s?.length ? s : [{ text: t }]; };
  const setTranslated = (el, zh) => { if (typeof actions.setTranslatedNodeText === 'function') actions.setTranslatedNodeText(el, zh); else el.textContent = zh; };
  const makeTtsBtn = (getText, el, opts) => (typeof actions.makeTtsButton === 'function' ? actions.makeTtsButton(getText, el, opts) : document.createElement('span'));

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

  function syncBlockBtn(blk, hasTrans) {
    if (blk.transBtn && !blk.translating) {
      blk.transBtn.textContent = hasTrans ? '已译' : '译';
      blk.transBtn.classList.toggle('translated', hasTrans);
    }
  }

  function renderBlockTranslation(blk, opts) {
    if (!blk?.transWrap) return;
    const biCache = getBiCache();
    blk.transWrap.innerHTML = '';
    blk.sentLines = [];
    blk.blockEl.classList.remove('has-trans', 'pdf-flow-sent-mode');

    if (ctx.gran === 'sent') {
      const sents = splitSents(blk.text);
      const cachedCount = sents.filter((s) => Boolean(biCache.get(s.text) || blk.sentMap?.get(s.text))).length;
      if (!blk.sentActive && !cachedCount) { blk.hasTrans = false; syncBlockBtn(blk, false); return; }
      const holder = document.createElement('div');
      holder.className = 'bi-lines';
      let any = false;
      for (const s of sents) {
        const en = document.createElement('div'); en.className = 'bi-en';
        const span = document.createElement('span'); span.className = 'pdf-flow-src-text'; span.textContent = s.text;
        en.appendChild(span); en.appendChild(makeTtsBtn(s.text, en));
        const zhEl = document.createElement('div'); zhEl.className = 'bi-zh';
        const zh = blk.sentMap?.get(s.text) || biCache.get(s.text) || '';
        if (zh) { any = true; setTranslated(zhEl, zh); zhEl.classList.add('filled'); en.classList.add('has-trans'); }
        holder.appendChild(en); holder.appendChild(zhEl);
        blk.sentLines.push({ text: s.text, enEl: en, zhEl });
      }
      blk.transWrap.appendChild(holder);
      blk.blockEl.classList.add('pdf-flow-sent-mode');
      blk.hasTrans = any;
      if (any) blk.blockEl.classList.add('has-trans');
      syncBlockBtn(blk, any);
    } else {
      const tr = blk.translated || biCache.get(blk.text) || '';
      if (tr) {
        blk.translated = tr; blk.hasTrans = true;
        const zhEl = document.createElement('div'); zhEl.className = 'pdf-flow-zh trans-block';
        setTranslated(zhEl, tr);
        blk.transWrap.appendChild(zhEl);
        blk.blockEl.classList.add('has-trans');
        syncBlockBtn(blk, true);
      } else { blk.hasTrans = false; syncBlockBtn(blk, false); }
    }
    if (!opts?.quiet) ctx.notifyMutated();
  }

  async function translateFlowBlock(blk) {
    if (!blk || blk.translating) return;
    const biCache = getBiCache(), gran = ctx.gran;
    ctx.ensureDualView();
    const rawItems = gran === 'sent' ? splitSents(blk.text).map((s) => s.text) : [blk.text];
    const unique = [...new Set(rawItems.filter((t) => !shouldSkip(t)))];
    if (!unique.length) { toast('该段已是目标语言，无需翻译'); return; }
    if (gran === 'sent') blk.sentActive = true;
    const missing = unique.filter((t) => !biCache.has(t));
    if (!missing.length) {
      if (gran === 'para') blk.translated = biCache.get(blk.text) || blk.translated;
      renderBlockTranslation(blk); updatePageStatus(blk.pageRec); return;
    }

    const gen = ctx.gen, sig = ctx.getSignal();
    blk.translating = blk.transBtn.disabled = true; blk.transBtn.textContent = '译中…';
    try {
      const { got } = await runConcurrentTranslateBatches({
        texts: missing, dir: ctx.docDir, cache: biCache, concurrency: 2, batchSize: 20, signal: sig,
        isCancelled: () => !ctx.isAlive() || gen !== ctx.gen,
        onBatchDone: ({ filledTexts }) => {
          if (!ctx.isAlive() || gen !== ctx.gen) return;
          for (const t of filledTexts) {
            const zh = biCache.get(t) || '';
            if (!zh) continue;
            if (gran === 'sent') blk.sentMap.set(t, zh);
            else if (t === blk.text) blk.translated = zh;
          }
        },
      });
      if (ctx.isAlive() && gen === ctx.gen && gran === 'para' && !got && !blk.translated) {
        toast('本段翻译失败，请稍后重试', 'warn');
      }
    } catch (e) {
      if (ctx.isAlive() && gen === ctx.gen && e?.name !== 'AbortError') toast('翻译失败：' + e.message, 'err');
    } finally {
      if (ctx.isAlive() && gen === ctx.gen) {
        blk.translating = blk.transBtn.disabled = false;
        renderBlockTranslation(blk);
        updatePageStatus(blk.pageRec);
      }
    }
  }

  async function translateFlowPage(pageNum) {
    const biCache = getBiCache();
    const pNum = parseInt(pageNum, 10) || ctx.currentPage || 1;
    const rec = ctx.pageRecs.find((r) => r.page === pNum);
    if (!rec || rec.translating) return;
    if (ctx.hydratePage(rec)) ctx.notifyMutated();
    ctx.currentPage = pNum; ctx.syncPageNav(); ctx.ensureDualView();

    const gran = ctx.gran;
    const textToBlocks = new Map();
    for (const blk of rec.blocks) {
      const items = gran === 'sent' ? splitSents(blk.text).map((s) => s.text) : [blk.text];
      for (const t of items) {
        if (shouldSkip(t)) continue;
        let set = textToBlocks.get(t);
        if (!set) { set = new Set(); textToBlocks.set(t, set); }
        set.add(blk);
      }
    }
    const unique = Array.from(textToBlocks.keys());
    if (!unique.length) { toast(`第 ${pNum} 页没有需要翻译的段落`); return; }

    const missing = unique.filter((t) => !biCache.has(t));
    const total = unique.length;
    let done = total - missing.length;
    if (!missing.length) {
      for (const blk of rec.blocks) {
        if (gran === 'sent') blk.sentActive = true;
        else blk.translated = biCache.get(blk.text) || blk.translated;
        renderBlockTranslation(blk, { quiet: true });
      }
      updatePageStatus(rec); ctx.notifyMutated();
      toast(`第 ${pNum} 页已全部翻译`);
      return;
    }

    const gen = ctx.gen, sig = ctx.getSignal();
    rec.translating = true; ctx.activePageJobs++;
    if (rec.transBtn) { rec.transBtn.disabled = true; rec.transBtn.textContent = `译 ${done}/${total}`; }
    if (ctx.transPageBtn) { ctx.transPageBtn.disabled = true; ctx.transPageBtn.textContent = `译第 ${pNum} 页 ${done}/${total}`; }

    try {
      const { failed } = await runConcurrentTranslateBatches({
        texts: missing, dir: ctx.docDir, cache: biCache,
        concurrency: 3, priorityCount: Math.min(missing.length, 16), firstBatchSize: 8, batchSize: 20, signal: sig,
        isCancelled: () => !ctx.isAlive() || gen !== ctx.gen || gran !== ctx.gran,
        onBatchDone: ({ filledTexts, got }) => {
          done += got;
          if (!ctx.isAlive() || gen !== ctx.gen || gran !== ctx.gran) return;
          const touched = new Set();
          for (const t of filledTexts) {
            const zh = biCache.get(t) || '';
            for (const blk of textToBlocks.get(t) || []) {
              if (gran === 'sent') { blk.sentActive = true; if (zh) blk.sentMap.set(t, zh); }
              else if (zh) blk.translated = zh;
              touched.add(blk);
            }
          }
          for (const blk of touched) renderBlockTranslation(blk, { quiet: true });
          if (touched.size) ctx.notifyMutated();
          updatePageStatus(rec);
          if (rec.transBtn) rec.transBtn.textContent = `译 ${done}/${total}`;
          if (ctx.transPageBtn) ctx.transPageBtn.textContent = `译第 ${pNum} 页 ${done}/${total}`;
        },
      });
      if (ctx.isAlive() && gen === ctx.gen && gran === ctx.gran) {
        toast(failed ? `第 ${pNum} 页已翻译，但有 ${failed} 处失败，可再次点击重试` : `第 ${pNum} 页翻译完成`, failed ? 'warn' : '');
      }
    } catch (e) {
      if (ctx.isAlive() && gen === ctx.gen && e?.name !== 'AbortError') toast(`第 ${pNum} 页翻译失败：${e.message}`, 'err');
    } finally {
      if (ctx.isAlive() && gen === ctx.gen) {
        rec.translating = false;
        if (rec.transBtn) rec.transBtn.disabled = false;
        ctx.activePageJobs = Math.max(0, ctx.activePageJobs - 1);
        if (ctx.transPageBtn && ctx.activePageJobs === 0) {
          ctx.transPageBtn.disabled = false; ctx.transPageBtn.textContent = '逐页翻译';
        }
        updatePageStatus(rec);
      }
    }
  }

  return { updatePageStatus, renderBlockTranslation, translateFlowBlock, translateFlowPage };
}
