/* ==========================================================================
   FolioPrism（棱阅）—— 文档正文后处理：图片/链接/视频/高亮/目录与统一收尾管线
   ========================================================================== */

import {
  $, $$, escapeHtml, escapeAttr, extOf, VIDEO_EXT, resolveRelative, copyText,
  toast,
} from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { assetUrl } from '../core/api.js';
import { lib, grabLib } from '../core/libs.js';

export const DOM_UI_CHROME_SELECTOR =
  '.trans-block, .bi-zh, .doc-meta, .doc-fallback-notice, .err-card, .card, .welcome, ' +
  '.img-error, .media-error, #selection-bar, #anno-card';

export const DOM_NON_PROSE_BASE =
  DOM_UI_CHROME_SELECTOR + ', pre, .code-block, .video-embed, .audio-embed, .sheet-tabs, .sheet-body';

export const DOM_NON_PROSE_SELECTOR = DOM_NON_PROSE_BASE + ', .pdf-wrap';

const PROSE_BLOCK_SEL = '#content h1, #content h2, #content h3, #content h4, #content p, #content li, #content td, #content th, #content figcaption';
const RE_BILI = /https?:\/\/(?:www\.)?bilibili\.com\/video\/(BV[0-9A-Za-z]+)/i;
const RE_YT = /https?:\/\/(?:www\.)?(?:youtu\.be\/|youtube\.com\/watch\?v=)([0-9A-Za-z_-]+)/i;
const RE_VIDEO_ANY = /https?:\/\/(?:www\.)?bilibili\.com\/video\/BV[0-9A-Za-z]+|https?:\/\/(?:www\.)?youtu\.be\/[0-9A-Za-z_-]+|https?:\/\/(?:www\.)?youtube\.com\/watch\?v=[0-9A-Za-z_-]+/i;
const HLJS_MAX_CHARS = 250000;

export function hasReadableProseBlocks() {
  return $$(PROSE_BLOCK_SEL).some((el) => {
    if (el.closest(DOM_NON_PROSE_SELECTOR) || (el.tagName === 'LI' && el.querySelector('p, ul, ol')) || el.querySelector('img, video, iframe, pre')) return false;
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length >= 2 && (t.match(/\p{L}/gu) || []).length >= 2;
  });
}

export function hasVisibleDocBody(container) {
  if (!container) return false;
  if (container.querySelector('img, pre, table, video, iframe')) return true;
  return Array.from(container.childNodes).some((n) => {
    if (n.nodeType === 3) return Boolean((n.nodeValue || '').trim());
    if (n.nodeType !== 1) return false;
    if (n.classList?.contains('doc-meta') || n.classList?.contains('doc-fallback-notice')) return false;
    return Boolean((n.textContent || '').trim());
  });
}

export function makeDocFallbackNotice(msg) {
  const box = document.createElement('div');
  box.className = 'doc-fallback-notice';
  box.setAttribute('role', 'status');
  box.textContent = String(msg || '');
  return box;
}

export function bindZoom(img, index) {
  img.addEventListener('click', () => actions.openLightbox?.(index));
}

export function createVideoFigure(srcUrl) {
  const fig = document.createElement('figure');
  fig.className = 'video-embed';
  fig.innerHTML = `<div class="video-frame"><video controls preload="metadata" src="${escapeAttr(srcUrl)}"></video></div>`;
  return fig;
}

export function configureLightboxImage(img, src, caption, { eager = false, onError } = {}) {
  img.loading = eager ? 'eager' : 'lazy';
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  if (onError) img.addEventListener('error', onError, { once: true });
  if (src) img.src = src;
  bindZoom(img, state.lightboxItems.push({ src: src || img.src, caption: caption || '' }) - 1);
}

export function rewriteImages(filePath) {
  const c = $('#content');
  state.lightboxItems = [];
  let imgIndex = 0;

  $$('img', c).forEach((img) => {
    const raw = img.getAttribute('src') || '', alt = img.getAttribute('alt') || '';
    if (/^(https?:|data:|\/api\/)/i.test(raw)) {
      if (/^https?:/i.test(raw)) img.referrerPolicy = 'no-referrer';
      bindZoom(img, state.lightboxItems.push({ src: raw, caption: alt }) - 1);
      return;
    }
    if (VIDEO_EXT.includes(extOf(raw))) {
      const p = img.closest('p');
      const target = p && p.childNodes.length === 1 ? p : img;
      target.parentNode?.replaceChild(createVideoFigure(assetUrl(filePath, raw)), target);
      return;
    }
    const fig = document.createElement('figure');
    fig.className = 'md-figure';
    const p = img.parentElement;
    const alone = p && p.tagName === 'P' && p.childNodes.length === 1 && p.firstChild === img;
    const anchor = alone ? p : img;
    if (!anchor.parentNode) return;
    anchor.parentNode.insertBefore(fig, anchor);
    fig.appendChild(img);
    if (alone) p.remove();
    if (alt) {
      const cap = document.createElement('figcaption');
      cap.textContent = alt;
      fig.appendChild(cap);
    }
    img.removeAttribute('width');
    img.removeAttribute('height');
    configureLightboxImage(img, assetUrl(filePath, raw), alt, {
      eager: imgIndex++ < 3,
      onError: () => {
        const box = document.createElement('div');
        box.className = 'img-error';
        box.innerHTML = '图片加载失败：<code>' + escapeHtml(raw) + '</code>';
        if (fig.parentNode) fig.replaceWith(box);
      },
    });
  });
}

export function fixLinks(filePath) {
  $$('#content a').forEach((a) => {
    if (a.hasAttribute?.('data-epub-href')) return;
    const href = a.getAttribute('href') || '';
    if (/^(https?:\/\/|mailto:|tel:)/i.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; return; }
    if (/^\s*(javascript|vbscript|data|file|blob):/i.test(href)) {
      a.removeAttribute('href');
      a.classList.add('link-blocked');
      a.title = '已阻止不安全的链接：' + href.slice(0, 80);
      return;
    }
    if (!href) return;
    if (href[0] === '#') {
      a.addEventListener('click', () => actions.pushJumpPoint?.((a.textContent || href).trim()));
      return;
    }
    if (!filePath) return;
    const hashAt = href.indexOf('#');
    const rawPath = hashAt >= 0 ? href.slice(0, hashAt) : href;
    const hash = hashAt >= 0 ? href.slice(hashAt + 1) : '';
    if (!rawPath) return;
    const target = resolveRelative(filePath, rawPath);
    a.removeAttribute('href');
    a.classList.add('internal-link');
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      actions.pushJumpPoint?.((a.textContent || rawPath).trim());
      actions.openFile?.(target).then((ok) => {
        if (!ok) return toast('无法打开：' + target, 'err');
        if (!hash) return;
        try { document.getElementById(decodeURIComponent(hash))?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) {}
      });
    });
  });
}

export function makeVideoFigure(url, label) {
  const bm = RE_BILI.exec(url), ym = RE_YT.exec(url);
  const embed = bm ? `https://player.bilibili.com/player.html?bvid=${bm[1]}&autoplay=0&high_quality=1&danmaku=0`
    : ym ? `https://www.youtube.com/embed/${ym[1]}` : '';
  const fig = document.createElement('figure');
  fig.className = 'video-embed';
  fig.innerHTML =
    `<figcaption class="video-caption">${escapeHtml(label || '视频')}</figcaption>` +
    `<div class="video-frame"><iframe src="${escapeAttr(embed)}" allowfullscreen scrolling="no" frameborder="0"></iframe></div>` +
    `<div class="video-actions"><a href="${escapeAttr(url)}" target="_blank" rel="noopener">在新窗口打开 ↗</a></div>`;
  return fig;
}

export function embedVideos(filePath) {
  const seen = Object.create(null);
  $$('#content p').forEach((p) => {
    if (p.closest('.video-embed')) return;
    const text = p.textContent || '', m = RE_VIDEO_ANY.exec(text);
    if (!m) return;
    if (seen[m[0]]) { p.remove(); return; }
    seen[m[0]] = true;
    p.replaceWith(makeVideoFigure(m[0], text.trim()));
  });
  $$('#content a').forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (!VIDEO_EXT.includes(extOf(href))) return;
    const p = a.closest('p');
    (p && p.textContent.trim() === a.textContent.trim() ? p : a).replaceWith(createVideoFigure(assetUrl(filePath, href)));
  });
}

export function makeCopyButton(getText) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'code-copy';
  btn.textContent = '复制';
  btn.addEventListener('click', async () => {
    const ok = await copyText(getText());
    btn.textContent = ok ? '已复制 ✓' : '复制失败';
    if (ok) btn.classList.add('done');
    setTimeout(() => { btn.textContent = '复制'; btn.classList.remove('done'); }, 1500);
  });
  return btn;
}

export function wrapPre(pre, lang) {
  const wrap = document.createElement('div');
  wrap.className = 'code-block';
  const head = document.createElement('div');
  head.className = 'code-head';
  const label = document.createElement('span');
  label.className = 'code-lang';
  label.textContent = lang || 'text';
  const code = pre.querySelector('code') || pre;
  head.appendChild(label);
  head.appendChild(makeCopyButton(() => code.innerText || code.textContent || ''));
  wrap.appendChild(head);
  wrap.appendChild(pre);
  return wrap;
}

export function enhanceCode() {
  const hljs = lib.hljs || (lib.hljs = grabLib('hljs'));
  $$('#content pre').forEach((pre) => {
    if (pre.closest('.code-block')) return;
    const code = pre.querySelector('code') || pre;
    const lang = (/language-([\w+-]+)/.exec(code.className || '') || [])[1] || 'text';
    if (hljs && (code.textContent || '').length <= HLJS_MAX_CHARS) {
      try { hljs.highlightElement(code); } catch (_) {}
    }
    const parent = pre.parentNode, next = pre.nextSibling;
    const wrap = wrapPre(pre, lang);
    if (parent) parent.insertBefore(wrap, next);
  });
}

export const slugify = (text) => String(text || '').trim().toLowerCase()
  .replace(/[\s\u3000]+/g, '-').replace(/[^\w\u4e00-\u9fa5\-]/g, '').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');

export function clearToc(hint) {
  const toc = $('#toc');
  state.tocLinks = [];
  if (toc) toc.innerHTML = `<div class="toc-empty">${escapeHtml(hint || '当前文档暂无标题目录')}</div>`;
}

export function buildToc() {
  const toc = $('#toc');
  if (!toc) return;
  toc.innerHTML = '';
  state.tocLinks = [];
  const heads = $$('#content h1, #content h2, #content h3');
  if (!heads.length) return clearToc();
  const used = Object.create(null);
  heads.forEach((h, i) => {
    const base = slugify(h.textContent) || `section-${i}`;
    let id = base, n = 1;
    while (used[id]) id = `${base}-${++n}`;
    used[id] = true;
    h.id = id;
    const a = document.createElement('a');
    a.href = '#' + id;
    a.textContent = (h.textContent || '').trim();
    a.className = 'lv' + Math.min(4, Number(h.tagName.slice(1)));
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      actions.pushJumpPoint?.((h.textContent || '').trim());
      h.scrollIntoView({ behavior: 'smooth', block: 'start' });
      history.replaceState(null, '', '#' + id);
    });
    toc.appendChild(a);
    state.tocLinks.push({ a, h });
  });
}

export function finalizeProseDocument({ filePath = '', rawText = '', videos = false } = {}) {
  rewriteImages(filePath);
  fixLinks(filePath);
  if (videos) embedVideos(filePath);
  enhanceCode();
  buildToc();
  actions.enhanceTts?.();
  state.translatable = hasReadableProseBlocks();
  if (rawText) actions.detectDocLanguage?.(rawText, filePath);
}

export function settleImages(timeout = 4000) {
  const near = window.innerHeight * 1.5;
  const imgs = $$('#content img').filter((img) => img.loading !== 'lazy' || img.complete || img.getBoundingClientRect().top < near);
  if (!imgs.length) return Promise.resolve();
  return new Promise((resolve) => {
    let left = imgs.length, done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const timer = setTimeout(finish, timeout);
    const tick = () => { if (--left <= 0) { clearTimeout(timer); finish(); } };
    imgs.forEach((img) => {
      if (img.complete) return tick();
      img.addEventListener('load', tick, { once: true });
      img.addEventListener('error', tick, { once: true });
    });
  });
}
