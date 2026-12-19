/* ==========================================================================
   FolioPrism（棱阅）—— 轻量原生 EPUB 阅读渲染器（完整接入双语 / 查词 / 批注 / TTS）
   ========================================================================== */

import { $, $$, escapeHtml, baseName, writeStore, toast } from '../core/dom.js';
import { state, actions, getOpenSeq } from '../core/state.js';
import { api } from '../core/api.js';
import { sanitizeHtml } from '../core/sanitize.js';
import { clearToc, buildToc, fixLinks, enhanceCode, hasReadableProseBlocks, settleImages, bindZoom } from './prose.js';

const EPUB_CHAPTER_PREFIX = 'media-reader/epubChapter:';

function readSavedChapter(filePath) {
  try {
    const n = parseInt(localStorage.getItem(EPUB_CHAPTER_PREFIX + filePath) || '0', 10);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch (_) { return 0; }
}

export async function renderEpub(filePath, opts = {}) {
  const c = $('#content');
  if (!c) return false;
  const seq = getOpenSeq();
  const meta = await api('/api/epub/meta', { path: filePath });
  if (seq !== getOpenSeq()) return false;
  if (!Array.isArray(meta?.chapters) || !meta.chapters.length) {
    c.innerHTML = '<div class="card err-card"><h3>无法打开 EPUB</h3><p class="muted">未找到可阅读章节。</p></div>';
    clearToc();
    return false;
  }

  let currentIdx = Number.isInteger(opts.chapterIndex) ? opts.chapterIndex : readSavedChapter(filePath);
  if (currentIdx < 0 || currentIdx >= meta.chapters.length) currentIdx = 0;

  c.innerHTML =
    '<div class="epub-bar" id="epub-bar"><button class="btn btn-mini" id="epub-prev" type="button">上一章</button>' +
    `<select class="epub-select" id="epub-select" aria-label="EPUB 章节目录">${meta.chapters.map((ch) => `<option value="${ch.index}">${escapeHtml(ch.title)}</option>`).join('')}</select>` +
    '<button class="btn btn-mini" id="epub-next" type="button">下一章</button>' +
    `<span class="epub-meta muted">${escapeHtml(meta.title)}${meta.author ? ' · ' + escapeHtml(meta.author) : ''}</span></div>` +
    '<article class="prose epub-body" id="epub-body"></article>';

  const prevBtn = $('#epub-prev'), nextBtn = $('#epub-next'), selectEl = $('#epub-select'), bodyEl = $('#epub-body');

  async function loadChapter(idx) {
    const target = Math.max(0, Math.min(meta.chapters.length - 1, idx));
    const ch = await api('/api/epub/chapter', { path: filePath, index: target });
    if (seq !== getOpenSeq() || !bodyEl) return;
    currentIdx = ch.index;
    writeStore(EPUB_CHAPTER_PREFIX + filePath, String(currentIdx));
    state.epubChapterIndex = currentIdx;
    bodyEl.dataset.epubChapter = String(currentIdx);
    bodyEl.dataset.epubHref = ch.href || '';
    bodyEl.innerHTML = sanitizeHtml(ch.html || '');
    if (selectEl) selectEl.value = String(currentIdx);
    if (prevBtn) prevBtn.disabled = currentIdx <= 0;
    if (nextBtn) nextBtn.disabled = currentIdx >= meta.chapters.length - 1;
    state.lightboxItems = [];
    $$('img', bodyEl).forEach((img) => {
      const src = img.getAttribute?.('src') || img.src || '';
      if (!src) return;
      if (/^https?:/i.test(src)) img.referrerPolicy = 'no-referrer';
      bindZoom(img, state.lightboxItems.push({ src, caption: img.getAttribute?.('alt') || '' }) - 1);
    });
    fixLinks('');
    enhanceCode();
    buildToc();
    actions.enhanceTts?.();
    state.translatable = hasReadableProseBlocks();
    const rawText = bodyEl.textContent || '';
    if (rawText) actions.detectDocLanguage?.(rawText, filePath);
    actions.setStatusBar?.({
      path: filePath, name: meta.title || baseName(filePath), format: 'EPUB',
      extra: `第 ${currentIdx + 1}/${meta.chapters.length} 章`,
    });
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    await settleImages();
    actions.onDocContentMutated?.();
  }

  prevBtn?.addEventListener('click', () => loadChapter(currentIdx - 1));
  nextBtn?.addEventListener('click', () => loadChapter(currentIdx + 1));
  selectEl?.addEventListener('change', () => loadChapter(parseInt(selectEl.value, 10) || 0));
  bodyEl?.addEventListener('click', (e) => {
    const a = e.target?.closest?.('a[data-epub-href]');
    if (!a) return;
    e.preventDefault();
    const hit = meta.chapters.find((ch) => ch.href === (a.getAttribute('data-epub-href') || ''));
    if (hit) loadChapter(hit.index);
    else toast('目标章节未在目录中找到');
  });

  await loadChapter(currentIdx);
  return true;
}
