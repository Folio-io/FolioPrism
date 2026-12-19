/* ==========================================================================
   FolioPrism（棱阅）—— 前端微内核：DOM、事件、路径、存储、剪贴板与通用原语
   ========================================================================== */

export const $ = (sel, root) => (root || document).querySelector(sel);
export const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

export function byId(id) {
  if (typeof document === 'undefined') return null;
  if (typeof document.getElementById === 'function') return document.getElementById(id);
  const node = $('#' + id);
  return node && (!node.id || node.id === id) ? node : null;
}

export const onEl = (node, ev, fn, opts) => { if (node && typeof node.addEventListener === 'function') node.addEventListener(ev, fn, opts); };
export const onId = (id, ev, fn, opts) => { const node = byId(id); onEl(node, ev, fn, opts); return node; };
export const toggleCls = (node, cls, flag) => { if (node && node.classList && typeof node.classList.toggle === 'function') node.classList.toggle(cls, Boolean(flag)); };
export function setButtonLabel(btn, text) {
  if (!btn) return;
  const lbl = btn.querySelector?.('.tb-btn-label');
  if (lbl) lbl.textContent = text;
  else btn.textContent = text;
}
export const stopEv = (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); };
export const preventEv = (e) => { if (e && typeof e.preventDefault === 'function') e.preventDefault(); };

export function dataAttr(node, key, attr) {
  if (!node) return '';
  if (node.dataset && node.dataset[key] !== undefined) return String(node.dataset[key]);
  return typeof node.getAttribute === 'function' ? String(node.getAttribute(attr) || '') : '';
}

export function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class' || k === 'className') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k === 'dataset' && typeof v === 'object') Object.assign(node.dataset || {}, v);
      else if (k === 'style' && typeof v === 'object') Object.assign(node.style || {}, v);
      else if (k.startsWith('on') && typeof v === 'function') onEl(node, k.slice(2).toLowerCase(), v);
      else if (k in node && k !== 'list') node[k] = v;
      else if (typeof node.setAttribute === 'function') node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const ch of children.flat()) {
    if (ch == null || ch === false) continue;
    node.appendChild(typeof ch === 'string' || typeof ch === 'number' ? document.createTextNode(String(ch)) : ch);
  }
  return node;
}

export function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
export const escapeAttr = escapeHtml;

export const formats = window.FolioFormats;
if (!formats) throw new Error('FolioFormats 未加载：请确认 /shared/formats.js 已在 app.js 之前引入');

export const extOf = (p) => formats.extOf(p);
export const baseName = (p) => formats.baseNameOf(p);
export const dirOf = (p) => formats.dirOf(p);
export const kindOf = (p) => formats.kindOf(p);
export const formatStyleOf = (p, fb) => (typeof formats.formatStyleOf === 'function' ? formats.formatStyleOf(p, fb) : { key: 'default', color: '#64748b', darkColor: '#94a3b8', icon: 'file' });
export const joinPath = (dir, name) => String(dir).replace(/[\\/]+$/, '') + '\\' + name;

const FORMAT_ICON_SVGS = {
  pdf: '<svg class="fmt-svg" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.8h5.2L12.8 5.4v8.8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1z"/><path d="M9 1.8v3.6h3.8"/><path d="M5.4 11V7.6H7a1.1 1.1 0 0 1 0 2.2H5.4"/></svg>',
  markdown: '<svg class="fmt-svg" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 11.8V4.2l2.8 3.6 2.8-3.6v7.6"/><path d="M12.2 4.2v7.4m-2.1-2.2 2.1 2.2 2.1-2.2"/></svg>',
  epub: '<svg class="fmt-svg" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3.6A2.2 2.2 0 0 1 4.2 2.5H8v11H4.2A2.2 2.2 0 0 0 2 14.3z"/><path d="M14 3.6A2.2 2.2 0 0 0 11.8 2.5H8v11h3.8a2.2 2.2 0 0 1 2.2.8z"/></svg>',
  video: '<svg class="fmt-svg" viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M5.2 3.2c-.6-.35-1.35.08-1.35.78v8.04c0 .7.75 1.13 1.35.78l7.2-4.02a.9.9 0 0 0 0-1.56z"/></svg>',
  code: '<svg class="fmt-svg" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.2 4.4 1.8 8l3.4 3.6M10.8 4.4 14.2 8l-3.4 3.6M9.1 3.2 6.9 12.8"/></svg>',
  audio: '<svg class="fmt-svg" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><path d="M2.5 6.5v3M5.2 4v8M8 2.5v11M10.8 4.8v6.4M13.5 6.5v3"/></svg>',
  file: '<svg class="fmt-svg" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.8h5.2L12.8 5.4v8.8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1z"/><path d="M9 1.8v3.6h3.8M5.4 8.6h5.2M5.4 11.4h3.6"/></svg>',
};

export function applyFormatStyle(node, fmt) {
  if (!node || !fmt) return node;
  if (node.dataset) { node.dataset.fmt = fmt.key; node.dataset.fmtIcon = fmt.icon; }
  node.setAttribute?.('data-fmt', fmt.key);
  node.setAttribute?.('data-fmt-icon', fmt.icon);
  node.style?.setProperty?.('--fmt-color', fmt.color);
  node.style?.setProperty?.('--fmt-color-dark', fmt.darkColor || fmt.color);
  return node;
}

export function createFormatIcon(fmt, extraClass = '') {
  const st = fmt || formatStyleOf('');
  const span = document.createElement('span');
  span.className = extraClass ? `fmt-ico ${extraClass}` : 'fmt-ico';
  span.setAttribute?.('aria-hidden', 'true');
  applyFormatStyle(span, st);
  span.innerHTML = FORMAT_ICON_SVGS[st.icon] || FORMAT_ICON_SVGS.file;
  return span;
}

export const IMAGE_EXT = formats.IMAGE_EXT;
export const VIDEO_EXT = formats.VIDEO_EXT;
export const AUDIO_EXT = formats.AUDIO_EXT;
export const DOCX_EXT = formats.DOCX_EXT;
export const SHEET_EXT = formats.SHEET_EXT;
export const TEXT_EXT = formats.TEXT_EXT;

export function normPath(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (/^[A-Za-z]:/.test(s)) {
    const out = s.replace(/\\/g, '/').replace(/\/+/g, '/');
    return (out.length > 3 ? out.replace(/\/+$/, '') : out).toLowerCase();
  }
  if (/^(?:\\\\|\/\/)/.test(s)) return ('//' + s.slice(2).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '')).toLowerCase();
  const clean = s.replace(/\/+/g, '/');
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

export function resolveRelative(baseFile, ref) {
  let p = String(ref || '').replace(/\\/g, '/');
  try { p = decodeURIComponent(p); } catch (_) {}
  const base = dirOf(baseFile).replace(/\\/g, '/');
  const abs = p.charAt(0) === '/' ? p : base + '/' + p;
  const out = [];
  for (const seg of abs.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (out.length > 1) out.pop(); continue; }
    out.push(seg);
  }
  return out.join('\\');
}

export function readJsonStore(key, fallback) {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) { return fallback; }
}

export function writeStore(key, val) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(key, typeof val === 'string' ? val : JSON.stringify(val));
    return true;
  } catch (_) { return false; }
}

function isEditableNode(el) {
  const n = el?.nodeType === 3 ? el.parentElement : el;
  if (!n) return false;
  const tag = String(n.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(n.isContentEditable) || n.getAttribute?.('contenteditable') === 'true';
}

export function isEditableTarget(evOrNode) {
  const t = evOrNode && 'target' in evOrNode ? evOrNode.target : evOrNode;
  return isEditableNode(t) || isEditableNode(typeof document !== 'undefined' ? document.activeElement : null);
}

export function isModalOpen() {
  for (const id of ['trans-modal', 'lightbox', 'cmd-palette']) {
    const m = byId(id);
    if (m && !m.hidden) return true;
  }
  return false;
}

export function syncTabGroup(buttons, activeVal, attrName, panes) {
  const key = attrName.replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  for (const btn of buttons || []) {
    const match = dataAttr(btn, key, attrName) === activeVal;
    toggleCls(btn, 'active', match);
    if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-selected', match ? 'true' : 'false');
  }
  if (panes) {
    for (const [k, pane] of Object.entries(panes)) if (pane) pane.hidden = k !== activeVal;
  }
}

export function createLruMap(maxSize, onEvict) {
  const map = new Map();
  return {
    get(k) {
      if (!map.has(k)) return undefined;
      const v = map.get(k);
      map.delete(k); map.set(k, v);
      return v;
    },
    set(k, v) {
      if (map.has(k)) map.delete(k);
      map.set(k, v);
      while (map.size > maxSize) {
        const oldK = map.keys().next().value;
        const oldV = map.get(oldK);
        map.delete(oldK);
        if (onEvict) onEvict(oldV, oldK);
      }
    },
    has: (k) => map.has(k),
    delete: (k) => map.delete(k),
    clear: () => map.clear(),
    get size() { return map.size; },
    entries: () => map.entries(),
  };
}

export async function copyText(text, okMsg, failMsg) {
  const s = String(text || '');
  if (!s) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(s);
    } else if (typeof document !== 'undefined' && document.body) {
      const ta = el('textarea', { value: s, style: { position: 'fixed', opacity: '0' } });
      document.body.appendChild(ta); ta.select();
      document.execCommand && document.execCommand('copy');
      ta.remove();
    } else return false;
    if (okMsg) toast(okMsg);
    return true;
  } catch (_) {
    if (failMsg) toast(failMsg, 'warn');
    return false;
  }
}

export function downloadTextFile(text, filename, mime = 'text/markdown;charset=utf-8') {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  try {
    const url = URL.createObjectURL(new Blob([String(text || '')], { type: mime }));
    const a = el('a', { href: url, download: filename || 'export.txt' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
    return true;
  } catch (_) { return false; }
}

export function toast(msg, kind) {
  const box = $('#toast');
  if (!box) return;
  const t = el('div', { className: 'toast-item' + (kind ? ' ' + kind : ''), text: msg });
  box.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 2400);
  setTimeout(() => t.remove(), 2800);
}
