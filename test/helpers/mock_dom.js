'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const ROOT_DIR = path.resolve(__dirname, '../..');

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

function makeFakeChild(pidBase = 70000) {
  const child = new EventEmitter();
  child.pid = pidBase + Math.floor(Math.random() * 9000);
  child.killed = false;
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

function decodeBasicEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&colon;/gi, ':')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
}

function parseAttrMap(raw) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const val = m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] != null ? m[4] : '';
    attrs[m[1].toLowerCase()] = decodeBasicEntities(val);
  }
  return attrs;
}

function escapeMockHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeMockAttr(s) {
  return escapeMockHtml(s).replace(/"/g, '&quot;');
}

function dataKeyToCamel(attrName) {
  return attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

class MockTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.nodeValue = String(text == null ? '' : text);
    this.parentNode = null;
  }
  get textContent() { return this.nodeValue; }
  set textContent(v) { this.nodeValue = String(v == null ? '' : v); }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.childNodes;
    const idx = list.indexOf(this);
    return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.childNodes;
    const idx = list.indexOf(this);
    return idx > 0 ? list[idx - 1] : null;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  cloneNode() { return new MockTextNode(this.nodeValue); }
}

class MockFragment {
  constructor() {
    this.nodeType = 11;
    this.childNodes = [];
  }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  appendChild(child) {
    if (!child) return child;
    if (child.nodeType === 11) {
      const moved = child.childNodes.slice();
      child.childNodes.length = 0;
      for (const sub of moved) this.appendChild(sub);
      return child;
    }
    if (child.parentNode) child.remove();
    child.parentNode = null;
    this.childNodes.push(child);
    return child;
  }
}

function walk(root, fn) {
  for (const ch of root.childNodes) {
    fn(ch);
    if (ch.nodeType === 1) walk(ch, fn);
  }
}

function matchSimpleSelector(el, sel) {
  if (!el || el.nodeType !== 1 || !sel) return false;
  let rest = sel;
  const attrs = [];
  rest = rest.replace(/\[([A-Za-z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, name, v1, v2, v3) => {
    const val = v1 != null ? v1 : v2 != null ? v2 : v3 != null ? v3 : null;
    attrs.push({ name: name.toLowerCase(), val });
    return '';
  });
  const idMatch = /#([A-Za-z0-9_-]+)/.exec(rest);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], '');
  }
  const classes = [];
  rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
    classes.push(cls);
    return '';
  });
  const tag = rest.trim();
  if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
  for (const cls of classes) {
    if (!el._classSet.has(cls)) return false;
  }
  for (const a of attrs) {
    if (el.hasAttribute(a.name)) {
      if (a.val !== null && el.getAttribute(a.name) !== a.val) return false;
    } else if (a.name.startsWith('data-')) {
      const dk = dataKeyToCamel(a.name);
      if (el.dataset[dk] == null) return false;
      if (a.val !== null && String(el.dataset[dk]) !== a.val) return false;
    } else {
      return false;
    }
  }
  return true;
}

function parseSelectorItems(part) {
  const tokens = part.replace(/\s*([>+])\s*/g, ' $1 ').trim().split(/\s+/).filter(Boolean);
  const items = [];
  for (const t of tokens) {
    if (t === '>' || t === '+') {
      items.push(t);
    } else {
      if (items.length && items[items.length - 1] !== '>' && items[items.length - 1] !== '+') {
        items.push(' ');
      }
      items.push(t);
    }
  }
  return items;
}

function matchSelectorItems(node, items, idx, scopeRoot) {
  if (idx < 0) return true;
  const sel = items[idx];
  if (sel === ':scope') return node === scopeRoot && idx === 0;
  if (!matchSimpleSelector(node, sel)) return false;
  if (idx === 0) return true;
  const comb = items[idx - 1];
  if (comb === '>') {
    return !!node.parentNode && matchSelectorItems(node.parentNode, items, idx - 2, scopeRoot);
  }
  if (comb === '+') {
    const prev = node.previousElementSibling;
    return !!prev && matchSelectorItems(prev, items, idx - 2, scopeRoot);
  }
  let cur = node.parentNode;
  while (cur) {
    if (matchSelectorItems(cur, items, idx - 2, scopeRoot)) return true;
    if (cur === scopeRoot) break;
    cur = cur.parentNode;
  }
  return false;
}

function parseFragmentInto(root, html, ElCtor = MockElement) {
  const stack = [root];
  const tokenRe =
    /<!--[\s\S]*?-->|<(script|style|xmp|noembed|noframes|title)\b([^>]*)>([\s\S]*?)<\/\1\s*>|<\/?([A-Za-z][A-Za-z0-9:-]*)\b([^>]*)>|([^<]+)/gi;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    const top = stack[stack.length - 1];
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const rawEl = new ElCtor(m[1]);
      const attrs = parseAttrMap(m[2] || '');
      for (const [k, v] of Object.entries(attrs)) rawEl.setAttribute(k, v);
      if (m[3]) rawEl.appendChild(new MockTextNode(m[3]));
      top.appendChild(rawEl);
      continue;
    }
    if (m[6] != null) {
      const txt = decodeBasicEntities(m[6]);
      if (txt) top.appendChild(new MockTextNode(txt));
      continue;
    }
    const full = m[0];
    const tag = m[4];
    const rawAttrs = m[5] || '';
    if (full.startsWith('</')) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = new ElCtor(tag);
    const attrs = parseAttrMap(rawAttrs);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    top.appendChild(el);
    if (!/\/\s*>$/.test(full) && !VOID_TAGS.has(tag.toLowerCase())) {
      stack.push(el);
    }
  }
}

class MockElement {
  constructor(tag, id) {
    this.nodeType = 1;
    this.tagName = String(tag || 'DIV').toUpperCase();
    if (this.tagName === 'IMG') this.complete = true;
    this._id = id || '';
    this.parentNode = null;
    this.childNodes = [];
    this._classSet = new Set();
    this._attrMap = new Map();
    if (this._id) this._attrMap.set('id', this._id);
    this.style = {
      _vars: {},
      setProperty(k, v) { this._vars[k] = String(v); },
    };
    this.dataset = {};
    this.listeners = {};
    this.hidden = false;
    this.value = '';
    this.title = '';
    this.offsetWidth = 160;
    this.offsetHeight = 60;
    this.scrollTop = 0;
    this.scrollHeight = 100;
    const syncClassAttr = () => {
      if (this._classSet.size) this._attrMap.set('class', Array.from(this._classSet).join(' '));
      else this._attrMap.delete('class');
    };
    this.classList = {
      add: (...cls) => { cls.forEach((c) => c && this._classSet.add(c)); syncClassAttr(); },
      remove: (...cls) => { cls.forEach((c) => c && this._classSet.delete(c)); syncClassAttr(); },
      contains: (c) => this._classSet.has(c),
      toggle: (c, f) => {
        if (f === undefined) {
          if (this._classSet.has(c)) this._classSet.delete(c);
          else this._classSet.add(c);
        } else if (f) this._classSet.add(c);
        else this._classSet.delete(c);
        syncClassAttr();
      },
    };
  }
  get localName() { return this.tagName.toLowerCase(); }
  get id() { return this._id; }
  set id(v) {
    this._id = String(v == null ? '' : v);
    if (this._id) this._attrMap.set('id', this._id);
    else this._attrMap.delete('id');
  }
  get className() { return Array.from(this._classSet).join(' '); }
  set className(val) {
    this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
    if (this._classSet.size) this._attrMap.set('class', Array.from(this._classSet).join(' '));
    else this._attrMap.delete('class');
  }
  get type() { return this._attrMap.get('type') || ''; }
  set type(v) { this.setAttribute('type', v); }
  get disabled() { return this._attrMap.has('disabled'); }
  set disabled(v) {
    if (v) this._attrMap.set('disabled', '');
    else this._attrMap.delete('disabled');
  }
  get checked() { return this._attrMap.has('checked'); }
  set checked(v) {
    if (v) this._attrMap.set('checked', '');
    else this._attrMap.delete('checked');
  }
  get src() { return this._attrMap.get('src') || ''; }
  set src(v) { this.setAttribute('src', v); }
  get href() { return this._attrMap.get('href') || ''; }
  set href(v) { this.setAttribute('href', v); }
  get alt() { return this._attrMap.get('alt') || ''; }
  set alt(v) { this.setAttribute('alt', v); }
  get attributes() {
    return Array.from(this._attrMap.entries(), ([name, value]) => ({ name, value }));
  }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get options() { return this.tagName === 'SELECT' ? this.querySelectorAll('option') : []; }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.childNodes;
    const idx = list.indexOf(this);
    return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.childNodes;
    const idx = list.indexOf(this);
    return idx > 0 ? list[idx - 1] : null;
  }
  get nextElementSibling() {
    let cur = this.nextSibling;
    while (cur && cur.nodeType !== 1) cur = cur.nextSibling;
    return cur || null;
  }
  get previousElementSibling() {
    let cur = this.previousSibling;
    while (cur && cur.nodeType !== 1) cur = cur.previousSibling;
    return cur || null;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) {
    const str = String(v == null ? '' : v);
    this.childNodes = [];
    if (str) {
      const tn = new MockTextNode(str);
      tn.parentNode = this;
      this.childNodes.push(tn);
    }
  }
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
  get innerHTML() {
    return this.childNodes
      .map((c) => {
        if (c.nodeType === 3) return escapeMockHtml(c.nodeValue);
        if (c.nodeType !== 1) return '';
        const tag = c.tagName.toLowerCase();
        const attrs = [];
        for (const [k, v] of c._attrMap.entries()) {
          if ((k === 'disabled' || k === 'checked') && v === '') attrs.push(k);
          else attrs.push(k + '="' + escapeMockAttr(v) + '"');
        }
        const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
        if (VOID_TAGS.has(tag)) return `<${tag}${attrStr}>`;
        return `<${tag}${attrStr}>${c.innerHTML}</${tag}>`;
      })
      .join('');
  }
  set innerHTML(html) {
    this.childNodes = [];
    parseFragmentInto(this, String(html || ''), this.constructor);
  }
  appendChild(child) {
    if (!child) return child;
    if (child.nodeType === 11) {
      const moved = child.childNodes.slice();
      child.childNodes.length = 0;
      for (const sub of moved) this.appendChild(sub);
      return child;
    }
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newNode, refNode) {
    if (!refNode) return this.appendChild(newNode);
    if (newNode && newNode.nodeType === 11) {
      const moved = newNode.childNodes.slice();
      newNode.childNodes.length = 0;
      for (const sub of moved) this.insertBefore(sub, refNode);
      return newNode;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(newNode);
    if (newNode.parentNode) newNode.remove();
    newNode.parentNode = this;
    const nextIdx = this.childNodes.indexOf(refNode);
    this.childNodes.splice(nextIdx >= 0 ? nextIdx : this.childNodes.length, 0, newNode);
    return newNode;
  }
  replaceChild(newChild, oldChild) {
    if (!oldChild || oldChild.parentNode !== this) return newChild;
    this.insertBefore(newChild, oldChild);
    oldChild.remove();
    return oldChild;
  }
  replaceWith(...nodes) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const frag = new MockFragment();
    for (const n of nodes) frag.appendChild(typeof n === 'string' ? new MockTextNode(n) : n);
    parent.insertBefore(frag, this);
    this.remove();
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(ev, fn, opts) {
    if (typeof fn !== 'function') return;
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    const once = Boolean(opts && typeof opts === 'object' && opts.once);
    (this.listeners[ev] = this.listeners[ev] || []).push({ fn, capture, once });
  }
  removeEventListener(ev, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    const list = this.listeners[ev];
    if (!list) return;
    this.listeners[ev] = list.filter((item) => item.fn !== fn || item.capture !== capture);
  }
  contains(other) {
    let cur = other || null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  dispatchEvent(ev) {
    if (typeof this.constructor._dispatch === 'function') {
      return this.constructor._dispatch(this, ev);
    }
    const evType = ev && ev.type;
    if (!evType) return ev;
    const list = this.listeners[evType];
    if (!list || !list.length) return ev;
    const e = Object.assign({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} }, ev);
    for (const item of list.slice()) {
      if (item.once) {
        const idx = list.indexOf(item);
        if (idx >= 0) list.splice(idx, 1);
      }
      item.fn(e);
    }
    return e;
  }
  click() {
    this.dispatchEvent({ type: 'click', pointerType: 'mouse', target: this, preventDefault() {}, stopPropagation() {} });
  }
  focus() {}
  select() {}
  setAttribute(k, v) {
    const key = String(k).toLowerCase();
    const val = String(v);
    this._attrMap.set(key, val);
    if (key === 'id') this._id = val;
    else if (key === 'class') this._classSet = new Set(val.split(/\s+/).filter(Boolean));
    else if (key === 'value') this.value = val;
    else if (key === 'hidden') this.hidden = true;
    else if (key.startsWith('data-')) this.dataset[dataKeyToCamel(key)] = val;
  }
  getAttribute(k) {
    const key = String(k).toLowerCase();
    if (key === 'id') return this._id || null;
    if (key === 'class') return this.className || null;
    return this._attrMap.has(key) ? this._attrMap.get(key) : null;
  }
  hasAttribute(k) { return this._attrMap.has(String(k).toLowerCase()); }
  removeAttribute(k) {
    const key = String(k).toLowerCase();
    this._attrMap.delete(key);
    if (key === 'id') this._id = '';
    if (key === 'class') this._classSet = new Set();
    if (key === 'hidden') this.hidden = false;
    if (key.startsWith('data-')) delete this.dataset[dataKeyToCamel(key)];
  }
  cloneNode(deep) {
    const c = new this.constructor(this.tagName, this._id);
    for (const [k, v] of this._attrMap.entries()) c.setAttribute(k, v);
    c.dataset = Object.assign({}, this.dataset);
    if (deep) {
      for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
    }
    return c;
  }
  closest(selList) {
    const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
    let cur = this;
    while (cur) {
      if (cur.nodeType === 1 && parts.some((p) => matchSimpleSelector(cur, p))) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selList) {
    const out = [];
    const seen = new Set();
    const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      const items = parseSelectorItems(part);
      walk(this, (node) => {
        if (node === this || node.nodeType !== 1) return;
        if (matchSelectorItems(node, items, items.length - 1, this) && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      });
    }
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getBoundingClientRect() {
    return { top: 100, bottom: 150, left: 10, right: 200, width: 190, height: 50 };
  }
  scrollIntoView() {}
}

function createLocalStorage() {
  return {
    _m: new Map(),
    getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
    setItem(k, v) { this._m.set(k, String(v)); },
    removeItem(k) { this._m.delete(k); },
  };
}

function createLightbox(ElCtor = MockElement) {
  const lightbox = new ElCtor('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const ch = new ElCtor('DIV');
    ch.className = cls;
    lightbox.appendChild(ch);
  });
  lightbox.appendChild(new ElCtor('IMG', 'lb-img'));
  return lightbox;
}

function createQueryInDoc(rootDoc, ElCtor = MockElement) {
  const fallbackBySelector = new Map();
  return function queryInDoc(selList) {
    const first = rootDoc.querySelector(selList);
    if (first) return first;
    if (!fallbackBySelector.has(selList)) fallbackBySelector.set(selList, new ElCtor('DIV'));
    return fallbackBySelector.get(selList);
  };
}

function createFakeAudioClass(audioInstances, opts) {
  const o = opts || {};
  return class FakeAudio {
    constructor(src) {
      this.src = src || '';
      this.preload = '';
      this.paused = o.initialPaused != null ? o.initialPaused : false;
      this.playbackRate = 1;
      this.error = null;
      this.onended = null;
      this.onerror = null;
      this._rejectPlay = null;
      if (audioInstances) audioInstances.push(this);
    }
    play() {
      this.paused = false;
      if (typeof o.getPlayBehavior === 'function' && o.getPlayBehavior() === 'abort-on-pause') {
        return new Promise((resolve, reject) => {
          this._resolvePlay = resolve;
          this._rejectPlay = reject;
        });
      }
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      if (this._rejectPlay) {
        const rej = this._rejectPlay;
        this._rejectPlay = null;
        const err = new Error('The play() request was interrupted by a call to pause().');
        err.name = 'AbortError';
        rej(err);
      }
    }
    removeAttribute(k) { if (k === 'src') this.src = ''; }
    load() {}
  };
}

function jsonRes(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  };
}

module.exports = {
  ROOT_DIR,
  VOID_TAGS,
  makeTempDir,
  rmrf,
  makeFakeChild,
  decodeBasicEntities,
  parseAttrMap,
  escapeMockHtml,
  escapeMockAttr,
  MockTextNode,
  MockFragment,
  MockElement,
  walk,
  matchSimpleSelector,
  parseSelectorItems,
  matchSelectorItems,
  parseFragmentInto,
  createLocalStorage,
  createLightbox,
  createQueryInDoc,
  createFakeAudioClass,
  jsonRes,
};
