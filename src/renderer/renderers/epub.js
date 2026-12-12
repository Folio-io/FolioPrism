/* ==========================================================================
   FolioPrism（棱阅）—— 轻量原生 EPUB 阅读渲染器（复用双语 / 查词 / 批注 / TTS）
   ========================================================================== */

import { $, escapeHtml, toast } from '../core/dom.js';
import { state, actions, getOpenSeq } from '../core/state.js';
import { api } from '../core/api.js';
import { sanitizeHtml } from '../core/sanitize.js';
import { buildToc, clearToc, settleImages } from './prose.js';

const EPUB_CHAPTER_PREFIX = 'media-reader/epubChapter:';

function readSavedChapter(filePath) {
  try {
    const raw = localStorage.getItem(EPUB_CHAPTER_PREFIX + filePath);
    const n = parseInt(raw || '0', 10);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch (_) {
    return 0;
  }
}

function saveChapter(filePath, index) {
  try { localStorage.setItem(EPUB_CHAPTER_PREFIX + filePath, String(index)); } catch (_) { /* ignore */ }
}

export async function renderEpub(filePath, opts = {}) {
  const c = $('#content');
  if (!c) return false;
  const seq = getOpenSeq();
  const meta = await api('/api/epub/meta?path=' + encodeURIComponent(filePath));
  if (seq !== getOpenSeq()) return false;
  if (!meta || !Array.isArray(meta.chapters) || !meta.chapters.length) {
    c.innerHTML = '<div class="card err-card"><h3>无法打开 EPUB</h3><p class="muted">未找到可阅读章节。</p></div>';
    clearToc();
    return false;
  }

  let currentIdx = Number.isInteger(opts.chapterIndex) ? opts.chapterIndex : readSavedChapter(filePath);
  if (currentIdx < 0 || currentIdx >= meta.chapters.length) currentIdx = 0;

  c.innerHTML =
    '<div class="epub-bar" id="epub-bar">' +
    '<button class="btn btn-mini" id="epub-prev" type="button">上一章</button>' +
    '<select class="epub-select" id="epub-select" aria-label="EPUB 章节目录">' +
    meta.chapters.map((ch) => '<option value="' + ch.index + '">' + escapeHtml(ch.title) + '</option>').join('') +
    '</select>' +
    '<button class="btn btn-mini" id="epub-next" type="button">下一章</button>' +
    '<span class="epub-meta muted">' + escapeHtml(meta.title) + (meta.author ? ' · ' + escapeHtml(meta.author) : '') + '</span>' +
    '</div>' +
    '<article class="prose epub-body" id="epub-body"></article>';

  const prevBtn = $('#epub-prev');
  const nextBtn = $('#epub-next');
  const selectEl = $('#epub-select');
  const bodyEl = $('#epub-body');

  async function loadChapter(idx) {
    const target = Math.max(0, Math.min(meta.chapters.length - 1, idx));
    const ch = await api('/api/epub/chapter?path=' + encodeURIComponent(filePath) + '&index=' + target);
    if (seq !== getOpenSeq() || !bodyEl) return;
    currentIdx = ch.index;
    saveChapter(filePath, currentIdx);
    state.epubChapterIndex = currentIdx;
    bodyEl.dataset.epubChapter = String(currentIdx);
    bodyEl.dataset.epubHref = ch.href || '';
    bodyEl.innerHTML = sanitizeHtml(ch.html || '');
    if (selectEl) selectEl.value = String(currentIdx);
    if (prevBtn) prevBtn.disabled = currentIdx <= 0;
    if (nextBtn) nextBtn.disabled = currentIdx >= meta.chapters.length - 1;
    buildToc();
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    await settleImages();
    if (typeof actions.onDocContentMutated === 'function') actions.onDocContentMutated();
  }

  if (prevBtn) prevBtn.addEventListener('click', () => loadChapter(currentIdx - 1));
  if (nextBtn) nextBtn.addEventListener('click', () => loadChapter(currentIdx + 1));
  if (selectEl) selectEl.addEventListener('change', () => loadChapter(parseInt(selectEl.value, 10) || 0));
  if (bodyEl) {
    bodyEl.addEventListener('click', (e) => {
      const a = e.target && typeof e.target.closest === 'function' ? e.target.closest('a[data-epub-href]') : null;
      if (!a) return;
      e.preventDefault();
      const targetHref = a.getAttribute('data-epub-href') || '';
      const hit = meta.chapters.find((ch) => ch.href === targetHref);
      if (hit) loadChapter(hit.index);
      else toast('目标章节未在目录中找到');
    });
  }

  await loadChapter(currentIdx);
  return true;
}
