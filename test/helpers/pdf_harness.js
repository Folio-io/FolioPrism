'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { loadRendererIntoSandbox } = require('./load_renderer');

const ROOT_DIR = path.resolve(__dirname, '../..');
const TRANSLATOR_MOD_PATH = require.resolve('../../src/translator');
const translator = require('../../src/translator');

function parseAttrMap(raw) {
  const attrs = {};
  const re = /([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] != null ? m[4] : '';
  }
  return attrs;
}

function decodeBasicEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function createPdfDomHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');

  const cssVars = {};
  const postCalls = [];
  const getCalls = [];

  class MockElement {
    constructor(tag, id) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.id = id || '';
      this.parentNode = null;
      this.childNodes = [];
      this._text = '';
      this._classSet = new Set();
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.disabled = false;
      this.options = [];
      this.attributes = {};
      this.src = '';
      this.classList = {
        add: (...cls) => cls.forEach((c) => c && this._classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => c && this._classSet.delete(c)),
        contains: (c) => this._classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (this._classSet.has(c)) this._classSet.delete(c);
            else this._classSet.add(c);
          } else if (f) this._classSet.add(c);
          else this._classSet.delete(c);
        },
      };
    }
    get className() {
      return Array.from(this._classSet).join(' ');
    }
    set className(val) {
      this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    get children() { return this.childNodes; }
    get parentElement() { return this.parentNode; }
    get textContent() {
      if (this.childNodes.length) return this.childNodes.map((c) => c.textContent).join('');
      return this._text;
    }
    set textContent(v) {
      this.childNodes = [];
      this._text = String(v == null ? '' : v);
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => `<${c.tagName.toLowerCase()} class="${c.className}">${c.innerHTML}</${c.tagName.toLowerCase()}>`)
        .join('') || this._text;
    }
    set innerHTML(html) {
      this.childNodes = [];
      this._text = '';
      parseFragmentInto(this, String(html || ''));
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    addEventListener(ev, fn) {
      (this.listeners[ev] = this.listeners[ev] || []).push(fn);
    }
    dispatchEvent(ev) {
      (this.listeners[ev.type] || []).forEach((fn) => fn(ev));
    }
    click() {
      this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes[k] = val;
      if (k === 'id') this.id = val;
      else if (k === 'class') this.className = val;
      else if (k === 'src') this.src = val;
      else if (k === 'hidden') this.hidden = true;
      else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = val;
      }
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      if (k === 'src') return this.src || null;
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    cloneNode(deep) {
      const c = new MockElement(this.tagName, this.id);
      c.className = this.className;
      c._text = this._text;
      if (deep) {
        for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
      }
      return c;
    }
    closest() { return null; }
    querySelectorAll(selList) {
      const out = [];
      const seen = new Set();
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      const walk = (root, fn) => {
        for (const ch of root.childNodes) {
          fn(ch);
          walk(ch, fn);
        }
      };
      const matchSimple = (el, sel) => {
        let rest = sel;
        const attrs = [];
        rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g, (_, k, v) => {
          attrs.push([k, v]);
          return '';
        });
        const idM = /#([A-Za-z0-9_-]+)/.exec(rest);
        if (idM) {
          if (el.id !== idM[1]) return false;
          rest = rest.replace(idM[0], '');
        }
        const classes = [];
        rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
          classes.push(cls);
          return '';
        });
        const tag = rest.trim();
        if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
        if (!classes.every((cls) => el._classSet.has(cls))) return false;
        return attrs.every(([k, v]) => {
          const got = el.getAttribute(k);
          if (got === null && k.startsWith('data-')) {
            const dk = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            return v === undefined ? el.dataset[dk] != null : el.dataset[dk] === v;
          }
          return v === undefined ? got !== null : got === v;
        });
      };
      for (const part of parts) {
        const tokens = part.split(/\s+/).filter(Boolean);
        walk(this, (node) => {
          if (node === this || !matchSimple(node, tokens[tokens.length - 1])) return;
          let ti = tokens.length - 2;
          let cur = node.parentNode;
          while (ti >= 0 && cur) {
            if (matchSimple(cur, tokens[ti])) ti--;
            if (cur === this) break;
            cur = cur.parentNode;
          }
          if (ti < 0 && !seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        });
      }
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  function parseFragmentInto(root, html) {
    const stack = [root];
    const tokenRe = /<\/?([A-Za-z][A-Za-z0-9]*)\b([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      const top = stack[stack.length - 1];
      if (m[3] != null) {
        const txt = decodeBasicEntities(m[3]);
        if (!top.childNodes.length) top._text += txt;
        continue;
      }
      const full = m[0];
      const tag = m[1];
      const rawAttrs = m[2] || '';
      if (full.startsWith('</')) {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tagName === tag.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = new MockElement(tag);
      const attrs = parseAttrMap(rawAttrs);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      top.appendChild(el);
      if (!/\/\s*>$/.test(full) && !/^(br|hr|img|input)$/i.test(tag)) {
        stack.push(el);
      }
    }
  }

  const rootDoc = new MockElement('HTML');
  const body = new MockElement('BODY');
  rootDoc.appendChild(body);
  const fixedIds = {
    content: new MockElement('ARTICLE', 'content'),
    toc: new MockElement('NAV', 'toc'),
    crumb: new MockElement('SPAN', 'crumb'),
    toast: new MockElement('DIV', 'toast'),
    progress: new MockElement('DIV', 'progress'),
    continue: new MockElement('DIV', 'continue'),
    'btn-bilingual': new MockElement('BUTTON', 'btn-bilingual'),
    'tm-service': new MockElement('SELECT', 'tm-service'),
    'tm-base': new MockElement('INPUT', 'tm-base'),
    'tm-key': new MockElement('INPUT', 'tm-key'),
    'tm-model': new MockElement('INPUT', 'tm-model'),
    'tm-src-lang': new MockElement('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockElement('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockElement('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockElement('SELECT', 'tm-voice-zh'),
    'tm-save': new MockElement('BUTTON', 'tm-save'),
    'tm-install': new MockElement('BUTTON', 'tm-install'),
    'trans-modal': new MockElement('DIV', 'trans-modal'),
  };
  fixedIds.progress.appendChild(new MockElement('I'));
  const lightbox = new MockElement('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const ch = new MockElement('DIV');
    ch.className = cls;
    lightbox.appendChild(ch);
  });
  lightbox.appendChild(new MockElement('IMG', 'lb-img'));
  fixedIds.lightbox = lightbox;
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const fallbackBySelector = new Map();
  function queryInDoc(selList) {
    const first = rootDoc.querySelector(selList);
    if (first) return first;
    if (!fallbackBySelector.has(selList)) fallbackBySelector.set(selList, new MockElement('DIV'));
    return fallbackBySelector.get(selList);
  }

  let currentOutput = o.initialOutput || null;
  let jobSeq = 0;

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    TextDecoder,
    Uint8Array,
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: {
        scrollHeight: 1000,
        clientHeight: 800,
        style: {
          setProperty(k, v) { cssVars[k] = v; },
        },
      },
      querySelector: (sel) => queryInDoc(sel),
      querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockElement(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: () => {},
    },
    readerNative: o.systemTextScale != null
      ? { isElectron: true, systemTextScale: async () => o.systemTextScale }
      : undefined,
    fetch: async (url, init) => {
      const u = new URL(String(url));
      const method = (init && init.method) || 'GET';
      const bodyObj = init && init.body ? JSON.parse(init.body) : null;
      if (method === 'POST') postCalls.push({ pathname: u.pathname, body: bodyObj });
      else getCalls.push(u.pathname + u.search);

      if (u.pathname === '/api/config') {
        return { ok: true, status: 200, json: async () => ({ defaultRoot: ROOT_DIR, defaultFile: '' }) };
      }
      if (u.pathname === '/api/translate/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            engine: { available: true, tts: { available: false } },
            config: { service: 'bing', sourceLang: 'auto', targetLang: 'zh-CN', openai: {}, tts: {} },
          }),
        };
      }
      if (u.pathname === '/api/pdf-translate/current') {
        return { ok: true, status: 200, json: async () => ({ job: null, output: currentOutput }) };
      }
      if (u.pathname === '/api/pdf-translate' && method === 'POST') {
        const id = 'job-' + (++jobSeq);
        const out = { dual: '/api/pdf-result?key=abcd1234&kind=dual', mono: '/api/pdf-result?key=abcd1234&kind=mono' };
        currentOutput = out;
        if (!bodyObj.force && o.cachedOnFirst) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ job: { id, status: 'done', progress: 100, log: ['cached'] }, output: out, cached: true }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id, status: 'running', progress: 0, log: [] }, output: out }),
        };
      }
      if (u.pathname === '/api/pdf-translate/status') {
        const id = u.searchParams.get('id');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: { id, status: 'done', progress: 100, log: ['done'] },
            output: currentOutput,
          }),
        };
      }
      if (u.pathname === '/api/read') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ path: u.searchParams.get('path'), text: 'hello', size: 5, encoding: 'utf-8' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.DOMPurify = { sanitize: (html) => html };

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);

  return { sandbox, body, content: fixedIds.content, cssVars, postCalls, getCalls };
}

function createPdfFlowHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');

  const translateCalls = [];
  const pdfPagesCalls = [];
  const pdfTextCalls = [];
  const audioInstances = [];

  function matchSimple(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    let rest = sel;
    const attrs = [];
    rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g, (_, k, v) => {
      attrs.push([k, v]);
      return '';
    });
    const idM = /#([A-Za-z0-9_-]+)/.exec(rest);
    if (idM) {
      if (el.id !== idM[1]) return false;
      rest = rest.replace(idM[0], '');
    }
    const classes = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      classes.push(cls);
      return '';
    });
    const tag = rest.trim();
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    if (!classes.every((cls) => el._classSet.has(cls))) return false;
    return attrs.every(([k, v]) => {
      const got = el.getAttribute(k);
      if (got === null && k.startsWith('data-')) {
        const dk = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return v === undefined ? el.dataset[dk] != null : el.dataset[dk] === v;
      }
      return v === undefined ? got !== null : got === v;
    });
  }

  function parseSelItems(part) {
    const tokens = part.replace(/\s*([>+])\s*/g, ' $1 ').trim().split(/\s+/).filter(Boolean);
    const items = [];
    for (const t of tokens) {
      if (t === '>' || t === '+') items.push(t);
      else {
        if (items.length && items[items.length - 1] !== '>' && items[items.length - 1] !== '+') items.push(' ');
        items.push(t);
      }
    }
    return items;
  }

  function matchItems(node, items, idx, scopeRoot) {
    if (idx < 0) return true;
    const sel = items[idx];
    if (sel === ':scope') return node === scopeRoot && idx === 0;
    if (!matchSimple(node, sel)) return false;
    if (idx === 0) return true;
    const comb = items[idx - 1];
    if (comb === '>') {
      return !!node.parentNode && matchItems(node.parentNode, items, idx - 2, scopeRoot);
    }
    if (comb === '+') {
      const prev = node.previousElementSibling;
      return !!prev && matchItems(prev, items, idx - 2, scopeRoot);
    }
    let cur = node.parentNode;
    while (cur) {
      if (matchItems(cur, items, idx - 2, scopeRoot)) return true;
      if (cur === scopeRoot) break;
      cur = cur.parentNode;
    }
    return false;
  }

  class MockText {
    constructor(val) {
      this.nodeType = 3;
      this.nodeValue = String(val == null ? '' : val);
      this.parentNode = null;
    }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v == null ? '' : v); }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentNode = null;
    }
    cloneNode() { return new MockText(this.nodeValue); }
  }

  class MockEl {
    constructor(tag, id) {
      this.nodeType = 1;
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.id = id || '';
      this.parentNode = null;
      this.childNodes = [];
      this._classSet = new Set();
      this.style = {
        _vars: {},
        setProperty(k, v) { this._vars[k] = String(v); },
      };
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.disabled = false;
      this.options = [];
      this.attributes = {};
      this.src = '';
      this.classList = {
        add: (...cls) => cls.forEach((c) => c && this._classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => c && this._classSet.delete(c)),
        contains: (c) => this._classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (this._classSet.has(c)) this._classSet.delete(c);
            else this._classSet.add(c);
          } else if (f) this._classSet.add(c);
          else this._classSet.delete(c);
        },
      };
    }
    get className() { return Array.from(this._classSet).join(' '); }
    set className(val) { this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean)); }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 && i + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[i + 1] : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i > 0 ? this.parentNode.childNodes[i - 1] : null;
    }
    get nextElementSibling() {
      let c = this.nextSibling;
      while (c && c.nodeType !== 1) c = c.nextSibling;
      return c || null;
    }
    get previousElementSibling() {
      let c = this.previousSibling;
      while (c && c.nodeType !== 1) c = c.previousSibling;
      return c || null;
    }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) {
      this.childNodes = [];
      const s = String(v == null ? '' : v);
      if (s) this.appendChild(new MockText(s));
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => c.nodeType === 3 ? c.nodeValue : `<${c.tagName.toLowerCase()} class="${c.className}">${c.innerHTML}</${c.tagName.toLowerCase()}>`)
        .join('');
    }
    set innerHTML(html) {
      this.childNodes = [];
      parseFragmentInto(this, String(html || ''));
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
        this.options.push(child);
      }
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentNode = null;
    }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatchEvent(ev) { (this.listeners[ev.type] || []).forEach((fn) => fn(ev)); }
    click() { this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} }); }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes[k] = val;
      if (k === 'id') this.id = val;
      else if (k === 'class') this.className = val;
      else if (k === 'src') this.src = val;
      else if (k === 'hidden') this.hidden = true;
      else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = val;
      }
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      if (k === 'src') return this.src || null;
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    cloneNode(deep) {
      const c = new MockEl(this.tagName, this.id);
      c.className = this.className;
      c.dataset = Object.assign({}, this.dataset);
      if (deep) for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
      return c;
    }
    closest(selList) {
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && parts.some((p) => matchSimple(cur, p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selList) {
      const out = [];
      const seen = new Set();
      const walk = (root, fn) => {
        for (const ch of root.childNodes) {
          fn(ch);
          if (ch.nodeType === 1) walk(ch, fn);
        }
      };
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      for (const part of parts) {
        const items = parseSelItems(part);
        walk(this, (node) => {
          if (node === this || node.nodeType !== 1) return;
          if (matchItems(node, items, items.length - 1, this) && !seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        });
      }
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getBoundingClientRect() { return { top: 100, bottom: 150 }; }
    scrollIntoView() {}
  }

  function parseFragmentInto(root, html) {
    const stack = [root];
    const tokenRe = /<\/?([A-Za-z][A-Za-z0-9]*)\b([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      const top = stack[stack.length - 1];
      if (m[3] != null) {
        top.appendChild(new MockText(decodeBasicEntities(m[3])));
        continue;
      }
      const full = m[0];
      const tag = m[1];
      const rawAttrs = m[2] || '';
      if (full.startsWith('</')) {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tagName === tag.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = new MockEl(tag);
      const attrs = parseAttrMap(rawAttrs);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      top.appendChild(el);
      if (!/\/\s*>$/.test(full) && !/^(br|hr|img|input)$/i.test(tag)) stack.push(el);
    }
  }

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.preload = '';
      this.paused = false;
      this.error = null;
      this.playbackRate = 1;
      audioInstances.push(this);
    }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute(k) { if (k === 'src') this.src = ''; }
    load() {}
  }

  const rootDoc = new MockEl('HTML');
  const body = new MockEl('BODY');
  rootDoc.appendChild(body);
  const fixedIds = {
    content: new MockEl('ARTICLE', 'content'),
    toc: new MockEl('NAV', 'toc'),
    crumb: new MockEl('SPAN', 'crumb'),
    toast: new MockEl('DIV', 'toast'),
    progress: new MockEl('DIV', 'progress'),
    continue: new MockEl('DIV', 'continue'),
    'btn-bilingual': new MockEl('BUTTON', 'btn-bilingual'),
    'btn-read': new MockEl('BUTTON', 'btn-read'),
    'tts-bar': new MockEl('DIV', 'tts-bar'),
    'tts-caption': new MockEl('SPAN', 'tts-caption'),
    'tts-count': new MockEl('SPAN', 'tts-count'),
    'tts-play': new MockEl('BUTTON', 'tts-play'),
    'tts-prev': new MockEl('BUTTON', 'tts-prev'),
    'tts-next': new MockEl('BUTTON', 'tts-next'),
    'tts-stop': new MockEl('BUTTON', 'tts-stop'),
    'tts-rate': new MockEl('SELECT', 'tts-rate'),
    'tm-service': new MockEl('SELECT', 'tm-service'),
    'tm-base': new MockEl('INPUT', 'tm-base'),
    'tm-key': new MockEl('INPUT', 'tm-key'),
    'tm-model': new MockEl('INPUT', 'tm-model'),
    'tm-src-lang': new MockEl('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockEl('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockEl('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockEl('SELECT', 'tm-voice-zh'),
    'tm-save': new MockEl('BUTTON', 'tm-save'),
    'tm-install': new MockEl('BUTTON', 'tm-install'),
    'trans-modal': new MockEl('DIV', 'trans-modal'),
  };
  fixedIds['tts-bar'].hidden = true;
  fixedIds['trans-modal'].hidden = true;
  fixedIds.progress.appendChild(new MockEl('I'));
  const lightbox = new MockEl('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const ch = new MockEl('DIV');
    ch.className = cls;
    lightbox.appendChild(ch);
  });
  lightbox.appendChild(new MockEl('IMG', 'lb-img'));
  fixedIds.lightbox = lightbox;
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const fallbackBySel = new Map();
  const queryInDoc = (sel) => {
    const first = rootDoc.querySelector(sel);
    if (first) return first;
    if (!fallbackBySel.has(sel)) fallbackBySel.set(sel, new MockEl('DIV'));
    return fallbackBySel.get(sel);
  };

  const jsonRes = (obj, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });

  const pagesPayload = o.pages || [];
  const translateMap = o.translateMap || {};

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    Uint8Array,
    AbortController,
    performance: { now: () => Date.now() },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    Audio: FakeAudio,
    SpeechSynthesisUtterance: function (text) { this.text = text; this.lang = ''; this.rate = 1; },
    speechSynthesis: { getVoices: () => [], speak() {}, cancel() {}, pause() {}, resume() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: { scrollHeight: 1000, clientHeight: 800, style: { setProperty() {} } },
      querySelector: (s) => queryInDoc(s),
      querySelectorAll: (s) => rootDoc.querySelectorAll(s),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockEl(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: () => {},
    },
    fetch: async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === '/api/config') return jsonRes({ defaultRoot: ROOT_DIR, defaultFile: '' });
      if (u.pathname === '/api/translate/status') {
        return jsonRes({
          engine: { available: true, tts: { available: true } },
          config: {
            service: 'bing',
            sourceLang: 'auto',
            targetLang: 'zh-CN',
            openai: {},
            tts: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
          },
        });
      }
      if (u.pathname === '/api/pdf-translate/current') return jsonRes({ job: null, output: null });
      if (u.pathname === '/api/raw') {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
        };
      }
      if (u.pathname === '/api/pdf-pages') {
        pdfPagesCalls.push(u.searchParams.get('path'));
        if (o.failBackendPdfExtract) {
          return jsonRes({ error: '需要先安装 PDF 引擎', code: 'engine-missing' }, 409);
        }
        return jsonRes({ path: u.searchParams.get('path'), pageCount: pagesPayload.length, pages: pagesPayload, lang: 'en', mtime: 1 });
      }
      if (u.pathname === '/api/pdf-text') {
        pdfTextCalls.push(u.searchParams.get('path'));
        if (o.failBackendPdfExtract) {
          return jsonRes({ error: '需要先安装 PDF 引擎', code: 'engine-missing' }, 409);
        }
        return jsonRes({ path: u.searchParams.get('path'), pages: [], lang: 'en', mtime: 1 });
      }
      if (u.pathname === '/api/translate') {
        const bodyReq = JSON.parse((init && init.body) || '{}');
        const texts = bodyReq.texts || [];
        translateCalls.push(texts.slice());
        const translations = texts.map((t) =>
          Object.prototype.hasOwnProperty.call(translateMap, t) ? translateMap[t] : '译：' + t
        );
        return jsonRes({ translations });
      }
      return jsonRes({});
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.DOMPurify = { sanitize: (h) => h };
  if (o.pdfjsLib) sandbox.pdfjsLib = o.pdfjsLib;

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  if (o.withPdfLayout) {
    const layoutCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'pdf_layout.js'), 'utf8');
    vm.runInNewContext(layoutCode, sandbox, { filename: 'src/shared/pdf_layout.js' });
  }
  loadRendererIntoSandbox(sandbox);
  return { sandbox, content: fixedIds.content, btnBilingual: fixedIds['btn-bilingual'], translateCalls, pdfPagesCalls, pdfTextCalls, audioInstances };
}

function makePdfFakeChild() {
  const child = new EventEmitter();
  child.pid = 80000 + Math.floor(Math.random() * 9000);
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

async function withIsolatedPdfTranslator(opts, fn) {
  const o = opts || {};
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pdf-unit-'));
  const localAppData = path.join(tmpRoot, 'local');
  const appData = path.join(tmpRoot, 'roaming');
  const userProfile = path.join(tmpRoot, 'home');
  const pathDir = path.join(tmpRoot, 'bin');
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(userProfile, { recursive: true });
  fs.mkdirSync(pathDir, { recursive: true });

  const prevEnv = {
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    UV_TOOL_DIR: process.env.UV_TOOL_DIR,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    PATH: process.env.PATH,
  };
  process.env.LOCALAPPDATA = localAppData;
  process.env.APPDATA = appData;
  process.env.XDG_DATA_HOME = localAppData;
  process.env.UV_TOOL_DIR = path.join(appData, 'uv', 'tools');
  process.env.USERPROFILE = userProfile;
  process.env.HOME = userProfile;
  process.env.PATH = pathDir;

  const origExecFileSync = cp.execFileSync;
  const origExecFile = cp.execFile;
  const origSpawn = cp.spawn;

  cp.execFileSync = function (file) {
    const fl = String(file || '').toLowerCase();
    if (fl.includes('where') || fl === 'which' || fl.endsWith('/which') || fl.endsWith('\\which')) {
      const err = new Error('not found');
      err.status = 1;
      throw err;
    }
    return origExecFileSync.apply(this, arguments);
  };

  const execFileCalls = [];
  if (typeof o.onExecFile === 'function') {
    cp.execFile = function (file, args, execOpts, cb) {
      execFileCalls.push({ file, args: Array.isArray(args) ? args.slice() : [] });
      return o.onExecFile(file, args, execOpts, cb);
    };
  }

  const spawnCalls = [];
  if (typeof o.onSpawn === 'function') {
    cp.spawn = function (cmd, args, spawnOpts) {
      const cmdLower = String(cmd).toLowerCase();
      if (cmdLower.includes('taskkill')) {
        const tk = makePdfFakeChild();
        process.nextTick(() => {
          tk.exitCode = 0;
          tk.emit('close', 0);
        });
        return tk;
      }
      spawnCalls.push({ cmd, args: Array.isArray(args) ? args.slice() : [], opts: spawnOpts });
      return o.onSpawn(cmd, args || [], spawnOpts, { tmpRoot, makePdfFakeChild });
    };
  }

  if (o.preConfig) {
    const cfgDir = path.join(localAppData, 'folioprism');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify(o.preConfig(tmpRoot)), 'utf8');
  }

  delete require.cache[TRANSLATOR_MOD_PATH];
  const isolatedTranslator = require(TRANSLATOR_MOD_PATH);

  try {
    await fn({
      translator: isolatedTranslator,
      tmpRoot,
      appData,
      localAppData,
      execFileCalls,
      spawnCalls,
      makePdfFakeChild,
    });
  } finally {
    try {
      isolatedTranslator.killAllChildren();
    } catch (_) {}
    cp.spawn = origSpawn;
    cp.execFile = origExecFile;
    cp.execFileSync = origExecFileSync;
    delete require.cache[TRANSLATOR_MOD_PATH];
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {}
  }
}

function findSystemPython() {
  const candidates = process.platform === 'win32'
    ? [translator.findPdf2zhPython(), translator.findEdgeTtsPython(), 'python', 'python3']
    : [translator.findPdf2zhPython(), translator.findEdgeTtsPython(), 'python3', 'python'];
  for (const cand of candidates) {
    if (!cand) continue;
    const probe = cp.spawnSync(cand, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (!probe.error && probe.status === 0) return cand;
  }
  return '';
}

async function pollPdfTranslateDone(iso, jobId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = iso.getJob(jobId);
    if (job && job.status !== 'running') {
      const output = job.meta && job.meta.key ? iso.outputUrls(job.meta.key) : null;
      return { job, output };
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for PDF job ' + jobId);
}

module.exports = {
  ROOT_DIR,
  TRANSLATOR_MOD_PATH,
  parseAttrMap,
  decodeBasicEntities,
  createPdfDomHarness,
  createPdfFlowHarness,
  makePdfFakeChild,
  withIsolatedPdfTranslator,
  findSystemPython,
  pollPdfTranslateDone,
};
