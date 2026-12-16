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
export const joinPath = (dir, name) => String(dir).replace(/[\\/]+$/, '') + '\\' + name;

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
