/* ==========================================================================
   FolioPrism（棱阅）—— HTML 消毒器（DOMPurify 优先 + 防 Clobbering 白名单兜底）
   ========================================================================== */

import { escapeHtml } from './dom.js';
import { lib, grabLib, warnOptionalLibsOnce } from './libs.js';

export const SAFE_TAGS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'cite', 'code', 'dd', 'del', 'details',
  'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'small',
  'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr',
]);

export const SAFE_ATTR = [
  'href', 'src', 'alt', 'title', 'class', 'colspan', 'rowspan', 'start', 'reversed',
  'type', 'checked', 'disabled', 'align', 'lang', 'dir', 'scope', 'data-epub-href',
];
const SAFE_ATTR_SET = new Set(SAFE_ATTR);

export const DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'textarea', 'select', 'button',
  'link', 'meta', 'base', 'svg', 'math', 'template', 'noscript', 'video', 'audio', 'source',
  'track', 'canvas', 'frame', 'frameset', 'applet', 'marquee',
  'title', 'xmp', 'noembed', 'noframes', 'plaintext', 'listing', 'head', 'portal', 'fencedframe',
]);

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SAFE_CLASS_RE = /^(language-[\w+#.-]+|task-list-item|contains-task-list|footnotes?|footnote-ref|footnote-backref|hljs|hljs-[\w-]+)$/;

function makeSafeGetter(ctor, prop, fallback) {
  let getter = null;
  try { const d = ctor && ctor.prototype && Object.getOwnPropertyDescriptor(ctor.prototype, prop); if (d && typeof d.get === 'function') getter = d.get; } catch (_) {}
  return (node) => {
    if (getter) try { return getter.call(node); } catch (_) {}
    return fallback(node);
  };
}

function makeSafeMethod(ctor, name, fallback) {
  const fn = ctor && ctor.prototype && typeof ctor.prototype[name] === 'function' ? ctor.prototype[name] : null;
  return (node, arg) => {
    if (fn) try { return fn.call(node, arg); } catch (_) {}
    return node && typeof node[name] === 'function' ? node[name](arg) : fallback;
  };
}

const NodeC = typeof Node !== 'undefined' ? Node : null;
const ElemC = typeof Element !== 'undefined' ? Element : null;
const safeNodeType = makeSafeGetter(NodeC, 'nodeType', (n) => (n && typeof n.nodeType === 'number' ? n.nodeType : 0));
const safeNodeValue = makeSafeGetter(NodeC, 'nodeValue', (n) => (n ? n.nodeValue : ''));
const safeChildNodes = makeSafeGetter(NodeC, 'childNodes', (n) => (n && n.childNodes) || []);
const safeLocalRaw = makeSafeGetter(ElemC, 'localName', (n) => (n && (n.localName || n.tagName)) || '');
const safeTagRaw = makeSafeGetter(ElemC, 'tagName', (n) => (n && n.tagName) || '');
const safeNsUri = makeSafeGetter(ElemC, 'namespaceURI', (n) => (n && typeof n.namespaceURI === 'string' ? n.namespaceURI : HTML_NS));
const safeAttrs = makeSafeGetter(ElemC, 'attributes', (n) => (n && n.attributes) || []);
const safeGetAttr = makeSafeMethod(ElemC, 'getAttribute', null);
const safeHasAttr = makeSafeMethod(ElemC, 'hasAttribute', false);
const safeLocalName = (n) => (typeof HTMLFormElement !== 'undefined' && n instanceof HTMLFormElement ? 'form' : String(safeLocalRaw(n) || safeTagRaw(n) || '').toLowerCase());

export const PURIFY_CFG = {
  ALLOWED_TAGS: Array.from(SAFE_TAGS).concat(['input']),
  ALLOWED_ATTR: SAFE_ATTR,
  FORBID_ATTR: ['style', 'srcset', 'formaction', 'xlink:href'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  KEEP_CONTENT: true,
};

export function sanitizeUrl(value, isImage) {
  const raw = String(value || '');
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  const compact = raw.replace(/[\u0000- \u007f]+/g, '');
  if (!compact) return '';
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
  if (!m) return cleaned;
  const scheme = m[1].toLowerCase();
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel') return cleaned;
  if (isImage && /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(compact)) return compact;
  return '';
}

function copyClean(src, dst) {
  for (const node of Array.from(safeChildNodes(src))) {
    const t = safeNodeType(node);
    if (t === 3) { dst.appendChild(document.createTextNode(safeNodeValue(node))); continue; }
    if (t !== 1) continue;
    const ns = safeNsUri(node);
    if (ns && ns !== HTML_NS) continue;
    const tag = safeLocalName(node);
    if (!tag || DROP_TAGS.has(tag)) continue;

    if (tag === 'input') {
      if (String(safeGetAttr(node, 'type') || '').toLowerCase() !== 'checkbox') continue;
      const box = document.createElement('input');
      box.type = 'checkbox'; box.disabled = true;
      if (safeHasAttr(node, 'checked')) box.checked = true;
      dst.appendChild(box);
      continue;
    }
    if (!SAFE_TAGS.has(tag)) { copyClean(node, dst); continue; }

    const el = document.createElement(tag);
    for (const attr of Array.from(safeAttrs(node))) {
      const name = String(attr.name || '').toLowerCase();
      if (!SAFE_ATTR_SET.has(name)) continue;
      const val = String(attr.value || '');
      if (name === 'href') { if (tag === 'a') { const s = sanitizeUrl(val, false); if (s) el.setAttribute(name, s); } }
      else if (name === 'src') { if (tag === 'img') { const s = sanitizeUrl(val, true); if (s) el.setAttribute(name, s); } }
      else if (name === 'class') { const cls = val.split(/\s+/).filter((c) => SAFE_CLASS_RE.test(c)).join(' '); if (cls) el.className = cls; }
      else el.setAttribute(name, val);
    }
    copyClean(node, el);
    dst.appendChild(el);
  }
}

export function basicSanitize(html) {
  const raw = String(html || '');
  if (typeof DOMParser === 'undefined') return raw ? '<p>' + escapeHtml(raw) + '</p>' : '';
  try {
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    const out = document.createElement('div');
    if (doc && doc.body) copyClean(doc.body, out);
    return out.innerHTML;
  } catch (_) { return raw ? '<p>' + escapeHtml(raw) + '</p>' : ''; }
}

export function sanitizeHtml(html) {
  const dp = lib.dompurify || (lib.dompurify = grabLib('dompurify'));
  if (!dp) warnOptionalLibsOnce();
  if (dp) {
    try { const clean = dp.sanitize(String(html || ''), PURIFY_CFG); if (typeof clean === 'string') return clean; }
    catch (_) {}
  }
  return basicSanitize(html);
}
