/* ==========================================================================
   FolioPrism（棱阅）—— Markdown / HTML 阅读模式 / 纯文本与代码文件渲染器
   ========================================================================== */

import { $, $$, escapeHtml, formats, baseName, extOf, toast } from '../core/dom.js';
import { actions, getOpenSeq } from '../core/state.js';
import { api } from '../core/api.js';
import { lib, grabLib, warnOptionalLibsOnce, warnMissingHljsOnce } from '../core/libs.js';
import { sanitizeHtml } from '../core/sanitize.js';
import {
  hasVisibleDocBody, makeDocFallbackNotice, wrapPre, clearToc, finalizeProseDocument,
} from './prose.js';

const CODE_HLJS_MAX_CHARS = 300000;

const isWebLocalTag = (flag) => Boolean(flag && !window.readerNative?.isElectron);
const formatDocMeta = (data, isLocalPreview) =>
  `${escapeHtml(data.path)} · ${data.size} 字节${data.encoding ? ' · ' + escapeHtml(data.encoding) : ''}${isWebLocalTag(isLocalPreview) ? ' · 浏览器本地预览' : ''}`;

async function loadCachedText(filePath, seq, opts) {
  if (seq !== getOpenSeq()) return null;
  let data = opts?.useCache ? actions.getCachedText?.(filePath) : null;
  if (!data) {
    data = await api('/api/read', { path: filePath });
    if (seq !== getOpenSeq()) return null;
    actions.setCachedText?.(filePath, data);
  }
  return data;
}

export function renderMarkdownFallback(text) {
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : document.createElement('div');
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  let para = [], listEl = null, listTag = '', fence = null, codeLines = [];

  const flushPara = () => {
    if (!para.length) return;
    const p = document.createElement('p');
    p.textContent = para.join(' ');
    frag.appendChild(p);
    para = [];
  };
  const closeList = () => { listEl = null; listTag = ''; };
  const flushFence = () => {
    const pre = document.createElement('pre'), code = document.createElement('code');
    if (fence.lang && /^[\w+-]+$/.test(fence.lang)) code.className = 'language-' + fence.lang;
    code.textContent = codeLines.join('\n');
    pre.appendChild(code);
    frag.appendChild(pre);
    fence = null; codeLines = [];
  };
  const pushListItem = (tag, txt) => {
    flushPara();
    if (!listEl || listTag !== tag) { listEl = document.createElement(tag.toLowerCase()); listTag = tag; frag.appendChild(listEl); }
    const li = document.createElement('li');
    li.textContent = txt.trim();
    listEl.appendChild(li);
  };

  for (const line of lines) {
    if (fence) {
      const m = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len) flushFence();
      else codeLines.push(line);
      continue;
    }
    const fm = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fm && !(fm[1][0] === '`' && fm[2].includes('`'))) {
      flushPara(); closeList();
      fence = { ch: fm[1][0], len: fm[1].length, lang: fm[2].trim().split(/\s+/)[0] || '' };
      codeLines = [];
      continue;
    }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    const hm = /^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (hm) {
      flushPara(); closeList();
      const h = document.createElement('h' + Math.min(4, hm[1].length));
      h.textContent = hm[2].trim();
      frag.appendChild(h);
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { flushPara(); closeList(); frag.appendChild(document.createElement('hr')); continue; }
    const ul = /^\s{0,3}[-*+]\s+(.+)$/.exec(line);
    if (ul) { pushListItem('UL', ul[1]); continue; }
    const ol = /^\s{0,3}\d+[.)]\s+(.+)$/.exec(line);
    if (ol) { pushListItem('OL', ol[1]); continue; }
    closeList();
    para.push(line.trim());
  }
  if (fence) flushFence();
  flushPara();
  return frag;
}

export function renderMarkdownFromData(data, filePath, isLocalPreview) {
  warnOptionalLibsOnce();
  const rawText = String(data?.text ?? '');
  const markedLib = lib.marked || (lib.marked = grabLib('marked'));
  let html = null, fallbackReason = '';
  if (markedLib) {
    try {
      const rendered = typeof markedLib.parse === 'function' ? markedLib.parse(rawText, { gfm: true, breaks: false }) : markedLib(rawText, { gfm: true, breaks: false });
      if (typeof rendered !== 'string') throw new Error('marked 返回了非字符串结果');
      html = sanitizeHtml(rendered);
    } catch (_) {
      fallbackReason = 'Markdown 渲染失败，已自动降级为纯文本语义排版';
    }
  } else {
    fallbackReason = 'Markdown 渲染库（marked）未加载或不可用，已自动降级为安全排版';
  }

  const c = $('#content');
  c.innerHTML = `<div class="doc-meta">${formatDocMeta(data, isLocalPreview)}</div>${html ?? ''}`;
  actions.setStatusBar?.({ path: filePath || data.path, name: baseName(filePath || data.path), size: data.size, encoding: data.encoding, format: 'Markdown', localPreview: Boolean(isLocalPreview) });
  if (html == null) {
    c.appendChild(makeDocFallbackNotice(fallbackReason));
    c.appendChild(renderMarkdownFallback(rawText));
    toast(fallbackReason, 'warn');
  } else if (!hasVisibleDocBody(c)) {
    c.appendChild(makeDocFallbackNotice('该 Markdown 文档没有可显示的正文内容'));
  }
  finalizeProseDocument({ filePath: filePath || data.path, rawText, videos: true });
}

export async function renderMarkdown(filePath, seq, opts) {
  const data = await loadCachedText(filePath, seq, opts);
  if (data) renderMarkdownFromData(data, filePath, false);
}

export function renderHtmlFromData(data, filePath, isLocalPreview) {
  warnOptionalLibsOnce();
  if (typeof DOMParser === 'undefined') throw new Error('DOMParser 不可用');
  const doc = new DOMParser().parseFromString(data.text, 'text/html');
  $$('script, style, link, meta, iframe, object, embed, form, input, button, textarea, select, noscript', doc).forEach((n) => n.remove());
  const body = doc.body;
  if (!body) throw new Error('这个 HTML 没有正文');

  $$('span, font, center', body).forEach((el) => {
    if (el.querySelector('h1, h2, h3, h4, h5, h6, p, div, ul, ol, table, blockquote')) el.replaceWith(...Array.from(el.childNodes));
  });
  const texts = [], walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const t = walker.currentNode;
    if (t.textContent.trim().length < 30) continue;
    if (t.parentElement?.closest('p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, figcaption, pre, code')) continue;
    texts.push(t);
  }
  for (const t of texts) {
    const p = doc.createElement('p');
    p.textContent = t.textContent.trim();
    t.parentNode?.replaceChild(p, t);
  }

  const title = (doc.title || '').trim(), c = $('#content');
  c.innerHTML = `<div class="doc-meta">${formatDocMeta(data, isLocalPreview)}</div>` +
    (title && !body.querySelector('h1') ? `<h1 class="html-title">${escapeHtml(title)}</h1>` : '') +
    sanitizeHtml(body.innerHTML);
  actions.setStatusBar?.({ path: filePath || data.path, name: baseName(filePath || data.path), size: data.size, encoding: data.encoding, format: 'HTML', localPreview: Boolean(isLocalPreview) });
  if (!hasVisibleDocBody(c)) {
    c.appendChild(makeDocFallbackNotice('该 HTML 文档没有可显示的正文内容（原始内容可能为空或仅包含被过滤的脚本/样式）'));
  }
  finalizeProseDocument({ filePath: filePath || data.path, rawText: body.textContent || '' });
}

export async function renderHtml(filePath, seq, opts) {
  const data = await loadCachedText(filePath, seq, opts);
  if (data) renderHtmlFromData(data, filePath, false);
}

export function renderTextFromData(data, filePath, isLocalPreview) {
  const lang = extOf(filePath) || 'text', hljsLang = formats.hljsLangFor(filePath);
  const c = $('#content');
  c.innerHTML = `<div class="doc-meta">${formatDocMeta(data, Boolean(isLocalPreview))}</div>`;
  actions.setStatusBar?.({ path: filePath || data.path, name: baseName(filePath || data.path), size: data.size, encoding: data.encoding, format: extOf(filePath) ? extOf(filePath).toUpperCase() : '纯文本', localPreview: Boolean(isLocalPreview) });
  const pre = document.createElement('pre'), code = document.createElement('code');
  code.textContent = data.text;
  pre.appendChild(code);

  const hljs = lib.hljs || (lib.hljs = grabLib('hljs'));
  if (hljsLang && hljs && (data.text || '').length <= CODE_HLJS_MAX_CHARS) {
    if (!hljs.getLanguage || hljs.getLanguage(hljsLang)) {
      code.className = 'language-' + hljsLang;
      try { hljs.highlightElement(code); } catch (_) {}
    } else code.className = 'language-plaintext';
  } else {
    code.className = 'language-plaintext';
    if (hljsLang && !hljs) warnMissingHljsOnce();
  }
  const wrap = wrapPre(pre, lang);
  wrap.classList.add('file-code');
  c.appendChild(wrap);
  clearToc();
}

export async function renderTextFile(filePath, seq, opts) {
  const data = await loadCachedText(filePath, seq, opts);
  if (data) renderTextFromData(data, filePath);
}
