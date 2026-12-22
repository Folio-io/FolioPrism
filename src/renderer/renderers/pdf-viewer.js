/* ==========================================================================
   FolioPrism（棱阅）—— 原生三层 PDF 视口：虚拟滚动、Canvas 池、目录大纲与视口优先流式翻译
   ========================================================================== */

import { $, $$, escapeHtml, baseName, dirOf, toast } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { api, apiPost, runConcurrentTranslateBatches } from '../core/api.js';
import { clearToc } from './prose.js';
import { openPdfSession } from './pdf-extract.js';
import {
  sampleBlockBgColor, buildPlainRestoredText, buildTextLayer,
  paintOverlayBlock, paintPageBanner, hashBlockText, enterPdfExportLayout,
} from './pdf-overlay.js';

export { sampleBlockBgColor };

const RENDER_RADIUS = 2;
const EVICT_RADIUS = 4;
const PREFETCH_OFFSETS = [0, 1, -1, 2];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 挂载原生三层 PDF 视口控制器 */
export function mountNativePdfViewer({
  container, filePath, localSource = null, isLocal = false, initialZoom = 100, alive,
  onModeChange = null, onStatusChange = null, onPageChange = null, onBlockEdit = null,
}) {
  const fallbackCache = new Map();
  const docDir = isLocal || state.isWebLocalFile ? '' : dirOf(filePath || '');
  const getBiCache = () => (typeof actions.getBiCache === 'function' ? actions.getBiCache() : fallbackCache);
  const shouldSkip = (t) => Boolean(actions.shouldSkipTranslation?.(t));
  const splitSents = (t) => { const s = actions.splitSentences?.(t); return s?.length ? s : [{ text: t }]; };
  const splitLong = (raw, max) => (typeof actions.splitLongPiece === 'function' ? actions.splitLongPiece(raw, max) : [raw]);

  let session = null, disposed = false, ready = false, pdfjsFailed = false, hiddenByFlow = false, exporting = false;
  let mode = 'src', zoomPct = clamp(Math.round(Number(initialZoom) || 100), 50, 300), exportScaleOverride = 0;
  let numPages = 0, currentPage = 1, basePageW = 595, basePageH = 842;
  let translatingActive = false, fullBookQueued = false, hasTranslatedOnce = false, transGen = 0, queueRunning = false, queuePromise = null;
  let abortCtrl = null, io = null, zoomTimer = null, persistTimer = null, tocBuiltFromOutline = false, headingTocTimer = null;
  let hoveredBlockId = '', hydratePromise = Promise.resolve();

  const slots = [], visiblePages = new Set(), blockById = new Map();
  const translations = new Map(), userEdits = new Map(), pageTransState = new Map();
  const persistedMeta = new Map(), dirtyBlocks = new Map();

  const root = document.createElement('div');
  root.className = 'pdf-viewer pdf-mode-src';
  root.id = 'pdf-viewer';
  root.dataset.mode = 'src';
  root.dataset.zoom = String(zoomPct);
  const scroller = document.createElement('div');
  scroller.className = 'pdf-pages-scroller';
  scroller.innerHTML = '<div class="pdf-viewer-loading">正在加载原版 PDF…</div>';
  root.appendChild(scroller);
  if (container) container.appendChild(root);

  const isAlive = () => !disposed && Boolean(alive?.());
  const scaleOf = () => (exportScaleOverride > 0 ? exportScaleOverride : zoomPct / 100);
  const dprOf = () => (exportScaleOverride > 0 ? 2 : clamp((typeof window !== 'undefined' && Number(window.devicePixelRatio)) || 1, 1, 2.5));
  const targetLangOf = () => (typeof actions.targetLang === 'function' ? actions.targetLang() : '') || 'zh-CN';
  const persistIdent = () => (isLocal || state.isWebLocalFile
    ? { docSig: 'local:' + baseName(filePath || 'pdf').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) + ':' + (session?.sig || '0') }
    : { path: filePath });

  function flushPersist({ keepalive = false } = {}) {
    clearTimeout(persistTimer); persistTimer = null;
    if (!dirtyBlocks.size || !session) return Promise.resolve();
    const items = Array.from(dirtyBlocks.values()); dirtyBlocks.clear();
    return apiPost('/api/pdf-blocks', { ...persistIdent(), target: targetLangOf(), items }, keepalive ? { keepalive: true } : undefined).catch(() => {});
  }

  function queuePersistBlock(blk, page, text, manual = false) {
    if (!blk?.id || !text || !session) return;
    dirtyBlocks.set(blk.id, { blockId: blk.id, page: page || blk.page || 1, srcHash: hashBlockText(blk.transText || blk.text), text, manual: Boolean(manual) });
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => { persistTimer = null; flushPersist(); }, manual ? 60 : 350);
  }

  function clearPersisted(includeManual = true) {
    clearTimeout(persistTimer); persistTimer = null; dirtyBlocks.clear(); persistedMeta.clear();
    if (!session) return Promise.resolve();
    return apiPost('/api/pdf-blocks', { ...persistIdent(), target: targetLangOf(), clear: true, includeManual }).catch(() => {});
  }

  function reconcilePersistedForLayout(layout) {
    if (!layout?.blocks?.length || !persistedMeta.size) return;
    const biCache = getBiCache();
    for (const blk of layout.blocks) {
      const meta = persistedMeta.get(blk.id);
      if (!meta) continue;
      const curHash = hashBlockText(blk.transText || blk.text);
      if (meta.srcHash && meta.srcHash !== curHash) {
        persistedMeta.delete(blk.id); translations.delete(blk.id); userEdits.delete(blk.id);
        continue;
      }
      if (!translations.has(blk.id)) translations.set(blk.id, meta.text);
      if (meta.manual) userEdits.set(blk.id, meta.text);
      if (!meta.manual && blk.translatable) biCache.set(blk.transText || blk.text, meta.text);
    }
  }

  async function hydratePersisted() {
    if (!session || !isAlive()) return 0;
    try {
      const res = await api('/api/pdf-blocks', { ...persistIdent(), target: targetLangOf() });
      if (!isAlive() || !res?.blocks || typeof res.blocks !== 'object') return 0;
      const entries = Object.entries(res.blocks);
      if (!entries.length) return 0;
      const pagesWithData = new Set();
      for (const [bid, rec] of entries) {
        if (!rec || typeof rec.text !== 'string' || !rec.text.trim()) continue;
        persistedMeta.set(bid, { text: rec.text, page: Number(rec.page) || 1, srcHash: rec.srcHash || '', manual: Boolean(rec.manual) });
        if (!translations.has(bid)) translations.set(bid, rec.text);
        if (rec.manual && !userEdits.has(bid)) userEdits.set(bid, rec.text);
        if (rec.page > 0) pagesWithData.add(Number(rec.page));
      }
      for (const slot of slots) {
        if (slot.layout) reconcilePersistedForLayout(slot.layout);
        if (mode !== 'src' && slot.layout && pagesWithData.has(slot.page)) paintPageOverlays(slot);
      }
      if (translations.size > 0) { hasTranslatedOnce = true; emitStatus(); }
      return entries.length;
    } catch (_) { return 0; }
  }

  const onBeforeUnload = () => flushPersist({ keepalive: true });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('beforeunload', onBeforeUnload);
  const getSignal = () => {
    if (typeof AbortController !== 'function') return undefined;
    if (!abortCtrl || abortCtrl.signal.aborted) abortCtrl = new AbortController();
    return abortCtrl.signal;
  };
  const abortTranslation = () => { try { abortCtrl?.abort(); } catch (_) {} abortCtrl = null; };

  function emitStatus(extra) {
    let donePages = 0;
    for (const st of pageTransState.values()) if (st === 'done') donePages++;
    onStatusChange?.({
      active: translatingActive || queueRunning, running: queueRunning, fullBook: fullBookQueued,
      hasTranslated: hasTranslatedOnce || translations.size > 0 || userEdits.size > 0,
      donePages, totalPages: numPages, currentPage, mode, ...(extra || {}),
    });
  }

  function setHoverSync(blockId) {
    if (hoveredBlockId === blockId) return;
    if (hoveredBlockId) $$('.pdf-hover-sync', scroller).forEach((el) => el.classList.remove('pdf-hover-sync'));
    hoveredBlockId = blockId || '';
    if (!hoveredBlockId) return;
    const esc = hoveredBlockId.replace(/["\\]/g, '\\$&');
    $$(`[data-block-id="${esc}"]`, scroller).forEach((el) => el.classList.add('pdf-hover-sync'));
  }

  function updateSlotGeometry(slot) {
    const s = scaleOf(), cssW = Math.max(120, Math.round(slot.pageW * s)), cssH = Math.max(160, Math.round(slot.pageH * s));
    slot.cssW = cssW; slot.cssH = cssH;
    for (const pane of [slot.srcPane, slot.trPane]) if (pane?.style) { pane.style.width = cssW + 'px'; pane.style.height = cssH + 'px'; }
    if (slot.slotEl?.style) slot.slotEl.style.minHeight = (cssH + 28) + 'px';
  }

  function blitDualCanvas(slot) {
    if (mode !== 'dual' || !slot?.rendered || !slot.srcCanvas?.width || !slot.trCanvas) return;
    slot.trCanvas.width = slot.srcCanvas.width; slot.trCanvas.height = slot.srcCanvas.height;
    if (slot.trCanvas.style) { slot.trCanvas.style.width = slot.cssW + 'px'; slot.trCanvas.style.height = slot.cssH + 'px'; }
    try { const ctx = slot.trCanvas.getContext?.('2d'); if (ctx && typeof ctx.drawImage === 'function') ctx.drawImage(slot.srcCanvas, 0, 0); } catch (_) {}
  }

  function placeBiLayerForMode(slot) {
    if (!slot?.biLayer) return;
    if (mode === 'dual') {
      if (slot.biLayer.parentNode !== slot.trPane) slot.trPane.appendChild(slot.biLayer);
      slot.biLayer.hidden = false; blitDualCanvas(slot);
    } else if (mode === 'mono') {
      if (slot.biLayer.parentNode !== slot.srcPane) slot.srcPane.appendChild(slot.biLayer);
      slot.biLayer.hidden = false;
    } else slot.biLayer.hidden = true;
  }

  function renderBlockOverlay(slot, blk) {
    if (!slot || !blk?.translatable) return;
    const tr = userEdits.has(blk.id) ? userEdits.get(blk.id) : (translations.get(blk.id) || getBiCache().get(blk.transText || blk.text) || '');
    if (tr && !translations.has(blk.id)) translations.set(blk.id, tr);
    paintOverlayBlock(slot, blk, { text: tr, isEdited: userEdits.has(blk.id), scale: scaleOf() });
  }

  function paintPageOverlays(slot) {
    if (!slot?.layout || mode === 'src') return;
    placeBiLayerForMode(slot);
    for (const blk of slot.layout.blocks || []) if (blk.translatable) renderBlockOverlay(slot, blk);
  }

  function renderTocItems(items) {
    const toc = $('#toc');
    if (!toc || !items.length) return;
    toc.innerHTML = ''; state.tocLinks = [];
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : toc;
    for (const it of items) {
      const a = document.createElement('a');
      a.href = '#pdf-page-' + it.page; a.className = 'lv' + clamp(it.lv || 1, 1, 4);
      a.innerHTML = `<span class="pdf-toc-title">${escapeHtml(it.title)}</span>${it.page > 0 ? `<span class="pdf-toc-pg">p.${it.page}</span>` : ''}`;
      a.addEventListener('click', (ev) => {
        ev.preventDefault(); if (!it.page) return;
        actions.pushJumpPoint?.(it.title);
        state.pdfFlow?.active ? state.pdfFlow.goToPage?.(it.page) : goToPage(it.page);
      });
      frag.appendChild(a);
      state.tocLinks.push({ a, h: slots[it.page - 1]?.slotEl || null });
    }
    if (frag !== toc) toc.appendChild(frag);
  }

  function scheduleHeadingTocFallback() {
    if (tocBuiltFromOutline || headingTocTimer) return;
    headingTocTimer = setTimeout(() => {
      headingTocTimer = null;
      if (!isAlive() || tocBuiltFromOutline) return;
      const heads = [];
      for (const slot of slots) {
        if (!slot.layout) continue;
        for (const b of slot.layout.blocks || []) if (b.kind === 'heading' && b.text.length >= 2 && b.text.length <= 120) heads.push({ title: b.text, page: slot.page, lv: b.fontSize >= 14 ? 1 : 2 });
      }
      if (heads.length) renderTocItems(heads.slice(0, 120));
    }, 180);
  }

  function flattenOutline(nodes, lv = 1, out = []) {
    for (const n of nodes || []) {
      out.push({ title: n.title, page: n.page || 0, lv });
      if (n.items?.length) flattenOutline(n.items, Math.min(4, lv + 1), out);
    }
    return out;
  }

  async function renderSlot(slot, forceCanvas = false) {
    if (!isAlive() || !session || !slot) return;
    if (slot.rendering && !forceCanvas) return slot.renderPromise;
    if (slot.rendered && slot.renderedZoom === zoomPct && !forceCanvas) { placeBiLayerForMode(slot); paintPageOverlays(slot); return; }
    if (slot.renderTask?.cancel) { try { slot.renderTask.cancel(); } catch (_) {} slot.renderTask = null; }
    slot.rendering = true;
    const myZoom = zoomPct;
    const job = (async () => {
      try {
        const page = await session.getPage(slot.page);
        if (!isAlive() || !page) return;
        const baseVp = page.getViewport({ scale: 1 });
        slot.pageW = baseVp.width || basePageW; slot.pageH = baseVp.height || basePageH;
        updateSlotGeometry(slot);

        const s = scaleOf(), dpr = dprOf(), hiVp = page.getViewport({ scale: s * dpr }), canvas = slot.srcCanvas;
        slot.pagePixels = null;
        if (canvas) {
          canvas.width = Math.max(1, Math.ceil(hiVp.width)); canvas.height = Math.max(1, Math.ceil(hiVp.height));
          if (canvas.style) { canvas.style.width = slot.cssW + 'px'; canvas.style.height = slot.cssH + 'px'; }
          const ctx = canvas.getContext?.('2d');
          if (ctx && typeof page.render === 'function') {
            const task = page.render({ canvasContext: ctx, viewport: hiVp });
            slot.renderTask = task; await task.promise;
            if (slot.renderTask === task) slot.renderTask = null;
          }
        }
        if (!isAlive() || myZoom !== zoomPct) return;
        slot.rendered = true; slot.renderedZoom = myZoom;

        const layout = slot.layout || await session.getPageLayout(slot.page, { keepPage: true });
        if (!isAlive()) return;
        if (layout) {
          slot.layout = layout;
          reconcilePersistedForLayout(layout);
          paintPageBanner(slot, layout.meta);
          buildTextLayer(slot, layout, scaleOf(), blockById);
          if (!state.docLang && slot.page <= 2 && layout.blocks?.length) {
            const sample = layout.blocks.map((b) => b.text).join(' ').slice(0, 1500);
            if (sample) actions.detectDocLanguage?.(sample, filePath);
          }
          scheduleHeadingTocFallback();
        }
        placeBiLayerForMode(slot); paintPageOverlays(slot); actions.onDocContentMutated?.();
      } catch (e) { if (e?.name !== 'RenderingCancelledException') {} }
      finally { slot.rendering = false; }
    })();
    return (slot.renderPromise = job);
  }

  function evictDistantCanvases() {
    if (exporting) return;
    for (const slot of slots) {
      if (Math.abs(slot.page - currentPage) <= EVICT_RADIUS) continue;
      if (slot.renderTask?.cancel) { try { slot.renderTask.cancel(); } catch (_) {} slot.renderTask = null; }
      if (slot.rendered) {
        if (slot.srcCanvas) { slot.srcCanvas.width = 0; slot.srcCanvas.height = 0; }
        if (slot.trCanvas) { slot.trCanvas.width = 0; slot.trCanvas.height = 0; }
        slot.pagePixels = null; slot.rendered = false;
      }
    }
  }

  function syncVisibleWindow() {
    if (!isAlive() || !slots.length) return;
    const targets = new Set(), anchors = visiblePages.size ? Array.from(visiblePages) : [currentPage];
    for (const p of anchors) for (let d = -RENDER_RADIUS; d <= RENDER_RADIUS; d++) { const np = p + d; if (np >= 1 && np <= numPages) targets.add(np); }
    for (const p of targets) renderSlot(slots[p - 1]);
    evictDistantCanvases();
    if (translatingActive || (hasTranslatedOnce && mode !== 'src')) pumpTranslationQueue();
  }

  function setCurrentPage(p) {
    const next = clamp(Math.floor(Number(p) || 1), 1, Math.max(1, numPages));
    if (next !== currentPage) { currentPage = next; onPageChange?.(currentPage, numPages); }
  }

  function analyzeLoadedNeighbors(pageNum) {
    const layoutApi = window.FolioPdfLayout, loaded = [];
    for (let p = Math.max(1, pageNum - 1); p <= Math.min(numPages, pageNum + 1); p++) {
      const l = slots[p - 1]?.layout || session?.getCachedPageLayout?.(p);
      if (l) loaded.push(l);
    }
    if (loaded.length >= 2 && typeof layoutApi?.analyzeDocumentLayout === 'function') layoutApi.analyzeDocumentLayout(loaded);
    return loaded;
  }

  /** 翻译指定页（复用跨页单元 + 并发批处理 + 逐批流式渲染） */
  async function translatePage(pageNum, opts = {}) {
    const p = clamp(Math.floor(Number(pageNum) || currentPage), 1, Math.max(1, numPages)), slot = slots[p - 1];
    if (!isAlive() || !session || !slot) return false;
    const curState = pageTransState.get(p);
    if (curState === 'running' && !opts.force) return false;
    if (curState === 'done' && !opts.force) { paintPageOverlays(slot); return true; }

    const layoutApi = window.FolioPdfLayout, layout = slot.layout || await session.getPageLayout(p);
    if (!isAlive() || !layout) return false;
    slot.layout = layout;
    reconcilePersistedForLayout(layout);
    const neighbors = analyzeLoadedNeighbors(p);
    const allUnits = typeof layoutApi?.buildTranslationUnits === 'function'
      ? layoutApi.buildTranslationUnits(neighbors.length ? neighbors : [layout])
      : (layout.blocks || []).filter((b) => b.translatable).map((b) => ({ key: b.id, blocks: [b], text: b.transText || b.text, formulas: b.formulas || [] }));
    const units = allUnits.filter((u) => u.blocks.some((b) => (b.page || p) === p));

    const biCache = getBiCache(), textToUnits = new Map();
    for (const u of units) {
      if (!u.text || shouldSkip(u.text) || u.blocks.every((b) => userEdits.has(b.id))) continue;
      if (!opts.force && u.blocks.every((b) => translations.has(b.id))) continue;
      if (opts.force) { biCache.delete(u.text); u.blocks.forEach((b) => translations.delete(b.id)); }
      let arr = textToUnits.get(u.text);
      if (!arr) textToUnits.set(u.text, (arr = []));
      arr.push(u);
    }

    const applyUnit = (u, zh, persist = true) => {
      const pieces = u.blocks.length > 1 && typeof layoutApi?.distributeMergedTranslation === 'function'
        ? layoutApi.distributeMergedTranslation(zh, u.blocks) : [zh];
      u.blocks.forEach((b, idx) => {
        const piece = pieces[idx] || ''; if (!piece) return;
        translations.set(b.id, piece);
        if (persist) queuePersistBlock(b, b.page || p, piece, false);
        if (mode !== 'src') renderBlockOverlay(slots[(b.page || p) - 1] || slot, b);
      });
    };

    const missing = [];
    for (const t of textToUnits.keys()) {
      const hit = biCache.get(t);
      if (hit && !opts.force) textToUnits.get(t).forEach((u) => applyUnit(u, hit));
      else missing.push(t);
    }
    if (!missing.length) {
      pageTransState.set(p, 'done'); hasTranslatedOnce = true;
      if (mode !== 'src') paintPageOverlays(slot);
      emitStatus(); return true;
    }

    const myGen = transGen; pageTransState.set(p, 'running'); emitStatus();
    try {
      const { failed } = await runConcurrentTranslateBatches({
        texts: missing, dir: docDir, cache: biCache, concurrency: 3,
        priorityCount: Math.min(missing.length, 8), firstBatchSize: 6, batchSize: 16,
        signal: getSignal(), isCancelled: () => !isAlive() || myGen !== transGen,
        onBatchDone: ({ filledTexts }) => {
          if (!isAlive() || myGen !== transGen) return;
          for (const t of filledTexts) { const zh = biCache.get(t); if (zh) (textToUnits.get(t) || []).forEach((u) => applyUnit(u, zh)); }
          hasTranslatedOnce = true; actions.onDocContentMutated?.(); emitStatus();
        },
      });
      if (!isAlive() || myGen !== transGen) return false;
      pageTransState.set(p, failed ? 'error' : 'done'); hasTranslatedOnce = true; emitStatus();
      return !failed;
    } catch (e) {
      if (isAlive() && myGen === transGen && e?.name !== 'AbortError') {
        pageTransState.set(p, 'error'); emitStatus({ error: e.message });
        toast(`第 ${p} 页翻译失败：${e.message}`, 'err');
      } else if (pageTransState.get(p) === 'running') pageTransState.set(p, 'idle');
      return false;
    }
  }

  function pickNextPageToTranslate() {
    const canRun = (p) => p >= 1 && p <= numPages && !['done', 'running', 'error'].includes(pageTransState.get(p));
    for (const p of Array.from(visiblePages).sort((a, b) => Math.abs(a - currentPage) - Math.abs(b - currentPage))) if (canRun(p)) return p;
    for (const off of PREFETCH_OFFSETS) if (canRun(currentPage + off)) return currentPage + off;
    if (fullBookQueued) for (let p = 1; p <= numPages; p++) if (canRun(p)) return p;
    return 0;
  }

  function pumpTranslationQueue() {
    if (queueRunning && queuePromise) return queuePromise;
    if (!isAlive() || !ready) return Promise.resolve();
    const myGen = transGen; queueRunning = true; emitStatus();
    const p = (async () => {
      try {
        while (isAlive() && myGen === transGen && (translatingActive || fullBookQueued)) {
          const nextP = pickNextPageToTranslate();
          if (!nextP) break;
          await translatePage(nextP);
        }
        if (isAlive() && myGen === transGen && fullBookQueued && !pickNextPageToTranslate()) {
          fullBookQueued = false; toast('全书双语翻译已完成');
        }
      } finally {
        if (myGen === transGen) { queueRunning = false; queuePromise = null; emitStatus(); }
      }
    })();
    queuePromise = p;
    return p;
  }

  function startTranslation({ force = false, scope = 'viewport' } = {}) {
    if (!isAlive() || !ready) return Promise.resolve();
    if (force) {
      transGen++; abortTranslation(); queueRunning = false; queuePromise = null;
      const biCache = getBiCache();
      for (const { blk } of blockById.values()) biCache.delete(blk.transText || blk.text);
      translations.clear(); userEdits.clear(); pageTransState.clear();
      clearPersisted(true);
      $$('.pdf-bi-box', scroller).forEach((el) => el.remove());
    } else for (const [p, st] of pageTransState.entries()) if (st === 'error') pageTransState.delete(p);
    translatingActive = true;
    if (scope === 'all') fullBookQueued = true;
    if (mode === 'src') setMode('dual', { skipAutoTranslate: true });
    return pumpTranslationQueue();
  }

  function pauseTranslation() {
    transGen++; abortTranslation(); translatingActive = fullBookQueued = queueRunning = false; queuePromise = null;
    for (const [p, st] of pageTransState.entries()) if (st === 'running') pageTransState.set(p, 'idle');
    emitStatus();
  }

  function clearTranslations() {
    pauseTranslation(); translations.clear(); userEdits.clear(); pageTransState.clear(); hasTranslatedOnce = false;
    clearPersisted(true);
    $$('.pdf-bi-box', scroller).forEach((el) => el.remove());
    emitStatus();
  }

  async function retranslateBlock(blockId) {
    const rec = blockById.get(blockId);
    if (!rec || !isAlive()) return false;
    const { blk, slot } = rec, srcText = blk.transText || blk.text;
    if (!srcText) return false;
    const biCache = getBiCache();
    biCache.delete(srcText); userEdits.delete(blockId); translations.delete(blockId); persistedMeta.delete(blockId);
    try {
      await runConcurrentTranslateBatches({ texts: [srcText], dir: docDir, cache: biCache, concurrency: 1, batchSize: 1, signal: getSignal(), isCancelled: () => !isAlive() });
      const zh = biCache.get(srcText);
      if (zh && isAlive()) {
        translations.set(blockId, zh); queuePersistBlock(blk, slot.page, zh, false);
        if (mode === 'src') setMode('dual');
        renderBlockOverlay(slot, blk); actions.onDocContentMutated?.(); return true;
      }
    } catch (e) { if (e?.name !== 'AbortError') toast('单段重译失败：' + e.message, 'err'); }
    return false;
  }

  function setBlockTranslation(blockId, text, { manual = true } = {}) {
    const rec = blockById.get(blockId), val = String(text || '').trim();
    if (!val) return false;
    if (manual) userEdits.set(blockId, val);
    translations.set(blockId, val);
    if (rec) {
      queuePersistBlock(rec.blk, rec.slot.page, val, manual);
      renderBlockOverlay(rec.slot, rec.blk);
      if (manual) onBlockEdit?.({ blockId, page: rec.slot.page, text: val, manual: true });
    }
    return true;
  }

  function openInlineEditor(box, blockId) {
    const rec = blockById.get(blockId);
    if (!rec || box.querySelector('.pdf-bi-editor')) return;
    const cur = userEdits.get(blockId) || translations.get(blockId) || '', contentEl = box.querySelector('.pdf-bi-content');
    const ta = document.createElement('textarea'); ta.className = 'pdf-bi-editor'; ta.value = cur;
    if (contentEl) contentEl.hidden = true;
    box.classList.add('pdf-bi-editing'); box.appendChild(ta); ta.focus?.(); ta.select?.();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true;
      const next = ta.value.trim(); ta.remove(); box.classList.remove('pdf-bi-editing');
      if (contentEl) contentEl.hidden = false;
      if (save && next && next !== cur) setBlockTranslation(blockId, next, { manual: true });
    };
    ta.addEventListener('blur', () => finish(true));
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      else if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); finish(true); }
    });
  }

  function setMode(nextMode, opts) {
    mode = nextMode === 'dual' || nextMode === 'mono' ? nextMode : 'src';
    root.dataset.mode = mode;
    root.classList.remove('pdf-mode-src', 'pdf-mode-dual', 'pdf-mode-mono'); root.classList.add('pdf-mode-' + mode);
    for (const slot of slots) { placeBiLayerForMode(slot); if (mode !== 'src' && slot.layout) paintPageOverlays(slot); }
    onModeChange?.(mode); emitStatus();
    if (opts?.skipAutoTranslate) return;
    if (mode !== 'src' && ready && !translations.size && !translatingActive) startTranslation({ scope: 'viewport' });
    else if (mode !== 'src' && translatingActive) pumpTranslationQueue();
  }

  function setZoom(pct) {
    const next = clamp(Math.round(Number(pct) || 100), 50, 300);
    if (next === zoomPct) return;
    const scrollRatio = scroller.scrollHeight > 0 ? (scroller.scrollTop || 0) / scroller.scrollHeight : 0;
    zoomPct = next; root.dataset.zoom = String(next);
    for (const slot of slots) updateSlotGeometry(slot);
    if (scroller.scrollHeight > 0) scroller.scrollTop = Math.round(scrollRatio * scroller.scrollHeight);
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => { zoomTimer = null; if (!isAlive()) return; for (const slot of slots) if (slot.rendered) renderSlot(slot, true); syncVisibleWindow(); }, 60);
  }

  function goToPage(pageNum, opts = {}) {
    if (!slots.length) return;
    const p = clamp(Math.floor(Number(pageNum) || 1), 1, numPages);
    if (!opts.silent && p !== currentPage) actions.pushJumpPoint?.(`PDF 第 ${currentPage} 页`);
    setCurrentPage(p); visiblePages.clear(); visiblePages.add(p);
    slots[p - 1]?.slotEl?.scrollIntoView?.({ behavior: opts.instant ? 'instant' : 'smooth', block: 'start' });
    syncVisibleWindow();
  }

  async function exportPdf({ exportMode, onProgress } = {}) {
    if (!isAlive() || !ready || exporting) return { ok: false, busy: exporting };
    await hydratePromise;
    await flushPersist();
    const targetMode = exportMode === 'mono' || exportMode === 'dual' ? exportMode : (mode === 'mono' ? 'mono' : 'dual');
    if (translations.size === 0) await startTranslation({ scope: numPages <= 8 ? 'all' : 'viewport' });
    if (!isAlive()) return { ok: false, canceled: true };

    const prevMode = mode, prevZoom = zoomPct, prevPage = currentPage;
    exporting = true; exportScaleOverride = 96 / 72;
    let exitLayout = null;
    try {
      setMode(targetMode, { skipAutoTranslate: true });
      for (let i = 0; i < slots.length; i++) {
        if (!isAlive()) return { ok: false, canceled: true };
        updateSlotGeometry(slots[i]);
        await renderSlot(slots[i], true);
        onProgress?.(i + 1, slots.length);
      }
      exitLayout = enterPdfExportLayout({ pageW: basePageW, pageH: basePageH, mode: targetMode });
      await new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 0)));

      const stem = baseName(filePath || 'document').replace(/\.pdf$/i, '') || 'document';
      const defaultName = `${stem}-${targetMode === 'mono' ? '译文' : '双语'}.pdf`;
      if (typeof window.readerNative?.exportPdf === 'function') {
        return await window.readerNative.exportPdf({ defaultName, startDir: docDir, landscape: targetMode === 'dual' });
      }
      if (typeof window !== 'undefined' && typeof window.print === 'function') {
        window.print();
        return { ok: true, mode: 'web-print', defaultName };
      }
      return { ok: false, error: '当前运行环境不支持导出打印' };
    } finally {
      exitLayout?.();
      exportScaleOverride = 0; exporting = false;
      zoomPct = prevZoom; root.dataset.zoom = String(prevZoom);
      for (const slot of slots) updateSlotGeometry(slot);
      setMode(prevMode, { skipAutoTranslate: true });
      goToPage(prevPage, { silent: true, instant: true });
      for (const slot of slots) if (slot.rendered) renderSlot(slot, true);
    }
  }
  async function collectSegments(onlyPage = null) {
    if (!session || !ready) return [];
    const segs = [], zhOnly = mode === 'mono', tgtLang = typeof actions.targetLang === 'function' ? actions.targetLang() : 'zh-CN';
    const pushSeg = (raw, extra) => splitLong(raw, segs.length === 0 ? 160 : 800).forEach((p) => { if (/\p{L}/u.test(p)) segs.push({ text: p, ...(extra || {}) }); });
    const startP = onlyPage != null ? clamp(onlyPage, 1, numPages) : 1, endP = onlyPage != null ? startP : numPages;
    for (let p = startP; p <= endP; p++) {
      const slot = slots[p - 1], layout = slot?.layout || await session.getPageLayout(p);
      if (!layout) continue;
      if (slot && !slot.layout) slot.layout = layout;
      for (const blk of layout.blocks || []) {
        if (!blk.translatable && blk.kind !== 'heading' && blk.kind !== 'paragraph') continue;
        const esc = blk.id.replace(/["\\]/g, '\\$&');
        if (zhOnly) {
          const tr = userEdits.get(blk.id) || translations.get(blk.id) || '';
          if (tr) {
            const el = slot?.biLayer?.querySelector(`.pdf-bi-box[data-block-id="${esc}"]`) || null;
            splitSents(buildPlainRestoredText(tr, blk.formulas)).forEach((s) => pushSeg(s.text, { el, lang: tgtLang, page: p }));
            continue;
          }
        }
        const el = slot?.textLayer?.querySelector(`.pdf-text-block[data-block-id="${esc}"]`) || null;
        splitSents(blk.text).forEach((s) => pushSeg(s.text, { el, page: p }));
      }
    }
    return segs;
  }

  scroller.addEventListener('mouseover', (e) => setHoverSync(e?.target?.closest?.('.pdf-text-block, .pdf-bi-box')?.dataset?.blockId || ''));
  scroller.addEventListener('mouseleave', () => setHoverSync(''));
  scroller.addEventListener('click', (e) => {
    const btn = e?.target?.closest?.('.pdf-bi-tools button[data-act]');
    if (!btn) return;
    e.preventDefault?.(); e.stopPropagation?.();
    const box = btn.closest('.pdf-bi-box'), bid = box?.dataset?.blockId || '', act = btn.dataset.act, rec = blockById.get(bid);
    if (!bid || !rec) return;
    if (act === 'speak') {
      const plain = buildPlainRestoredText(userEdits.get(bid) || translations.get(bid) || '', rec.blk.formulas);
      if (plain) actions.speakOne?.(plain, box, { lang: actions.targetLang?.() || 'zh-CN' });
    } else if (act === 'retrans') retranslateBlock(bid);
    else if (act === 'edit') openInlineEditor(box, bid);
    else if (act === 'peek') box.classList.toggle('pdf-peek-src');
  });

  function setupPageSlots() {
    scroller.innerHTML = '';
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : scroller;
    for (let p = 1; p <= numPages; p++) {
      const slotEl = document.createElement('section'); slotEl.className = 'pdf-page-slot'; slotEl.dataset.page = String(p); slotEl.id = 'pdf-page-' + p;
      const badge = document.createElement('div'); badge.className = 'pdf-page-badge'; badge.textContent = `第 ${p} / ${numPages} 页`;
      const bannerEl = document.createElement('div'); bannerEl.className = 'pdf-scan-banner'; bannerEl.hidden = true;
      const pair = document.createElement('div'); pair.className = 'pdf-page-pair';
      const srcPane = document.createElement('div'); srcPane.className = 'pdf-page-pane pdf-pane-src';
      const srcCanvas = document.createElement('canvas'); srcCanvas.className = 'pdf-canvas';
      const textLayer = document.createElement('div'); textLayer.className = 'pdf-text-layer';
      srcPane.appendChild(srcCanvas); srcPane.appendChild(textLayer);
      const trPane = document.createElement('div'); trPane.className = 'pdf-page-pane pdf-pane-tr';
      const trCanvas = document.createElement('canvas'); trCanvas.className = 'pdf-canvas';
      const biLayer = document.createElement('div'); biLayer.className = 'pdf-bi-layer'; biLayer.hidden = true;
      trPane.appendChild(trCanvas); trPane.appendChild(biLayer);
      pair.appendChild(srcPane); pair.appendChild(trPane);
      slotEl.appendChild(badge); slotEl.appendChild(bannerEl); slotEl.appendChild(pair);

      const slot = {
        page: p, slotEl, bannerEl, pair, srcPane, trPane, srcCanvas, trCanvas, textLayer, biLayer,
        pageW: basePageW, pageH: basePageH, cssW: 0, cssH: 0,
        rendered: false, rendering: false, renderedZoom: 0, renderTask: null, renderPromise: null, layout: null, pagePixels: null,
      };
      updateSlotGeometry(slot); slots.push(slot); frag.appendChild(slotEl);
    }
    if (frag !== scroller) scroller.appendChild(frag);
    if (typeof IntersectionObserver === 'function') {
      io = new IntersectionObserver((entries) => {
        if (!isAlive()) return;
        for (const en of entries) {
          const p = parseInt(en.target?.dataset?.page || '0', 10);
          if (p) en.isIntersecting ? visiblePages.add(p) : visiblePages.delete(p);
        }
        if (visiblePages.size) setCurrentPage(Math.min(...visiblePages));
        syncVisibleWindow();
      }, { root: scroller, rootMargin: '420px 0px', threshold: 0.01 });
      for (const slot of slots) io.observe(slot.slotEl);
    }
    visiblePages.add(1); onPageChange?.(1, numPages);
  }

  const readyPromise = (async () => {
    try {
      const opened = await openPdfSession(isLocal ? localSource : filePath, { path: filePath });
      if (!isAlive()) { await opened?.dispose?.(); return { ready: false, fallback: false }; }
      if (!opened || !opened.numPages) { pdfjsFailed = true; root.remove(); return { ready: false, fallback: true }; }
      session = opened; numPages = opened.numPages;
      const p1 = await session.getPage(1), vp1 = p1?.getViewport?.({ scale: 1 });
      if (vp1?.width > 0 && vp1?.height > 0) { basePageW = vp1.width; basePageH = vp1.height; }
      if (!isAlive()) { await session.dispose(); return { ready: false, fallback: false }; }
      ready = true; setupPageSlots(); syncVisibleWindow();
      hydratePromise = hydratePersisted();
      session.getOutline().then((nodes) => {
        if (!isAlive() || !nodes?.length) return;
        const flat = flattenOutline(nodes);
        if (flat.length) { tocBuiltFromOutline = true; renderTocItems(flat); }
      }).catch(() => {});
      emitStatus();
      return { ready: true, fallback: false, numPages };
    } catch (_) { pdfjsFailed = true; root.remove(); return { ready: false, fallback: true }; }
  })();

  function dispose() {
    if (disposed) return;
    flushPersist({ keepalive: true });
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('beforeunload', onBeforeUnload);
    disposed = true; clearTimeout(zoomTimer); clearTimeout(headingTocTimer); clearTimeout(persistTimer); zoomTimer = headingTocTimer = persistTimer = null;
    pauseTranslation(); io?.disconnect?.(); io = null;
    for (const slot of slots) {
      if (slot.renderTask?.cancel) try { slot.renderTask.cancel(); } catch (_) {}
      if (slot.srcCanvas) { slot.srcCanvas.width = 0; slot.srcCanvas.height = 0; }
      if (slot.trCanvas) { slot.trCanvas.width = 0; slot.trCanvas.height = 0; }
      slot.pagePixels = null;
    }
    slots.length = 0; blockById.clear();
    const s = session; session = null; if (s) s.dispose().catch(() => {});
    clearToc();
  }

  return {
    root, readyPromise,
    get hydratePromise() { return hydratePromise; },
    get active() { return !disposed && ready && !hiddenByFlow; },
    get ready() { return ready; },
    get pdfjsFailed() { return pdfjsFailed; },
    get mode() { return mode; },
    get numPages() { return numPages; },
    setHiddenByFlow(v) {
      hiddenByFlow = Boolean(v); root.hidden = hiddenByFlow;
      if (!hiddenByFlow && ready) { for (const slot of slots) if (slot.layout && mode !== 'src') paintPageOverlays(slot); syncVisibleWindow(); }
    },
    getSession: () => (disposed ? null : session),
    currentPage: () => currentPage,
    setMode, cycleMode: () => setMode(mode === 'src' ? 'dual' : mode === 'dual' ? 'mono' : 'src'),
    setZoom, goToPage, translatePage, startTranslation, pauseTranslation, clearTranslations,
    retranslateBlock, setBlockTranslation, flushPersist, exportPdf, collectSegments,
    getTranslationsSnapshot: () => ({ translations: Object.fromEntries(translations), userEdits: Object.fromEntries(userEdits), mode, numPages, currentPage }),
    dispose,
  };
}
