'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const { loadRendererIntoSandbox } = require('./load_renderer');

const ROOT_DIR = path.resolve(__dirname, '../..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

function httpRequest(port, urlPath, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: o.method || 'GET',
        headers: o.headers || {},
        agent: false,
      },
      (res) => {
        const chunks = [];
        let firstByteAt = 0;
        const startAt = o.startAt || Date.now();
        res.on('data', (c) => {
          if (!firstByteAt) firstByteAt = Date.now();
          chunks.push(c);
          if (typeof o.onChunk === 'function') o.onChunk(c, req, res);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            ttfbMs: (firstByteAt || Date.now()) - startAt,
            totalMs: Date.now() - startAt,
          });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (o.body) req.write(o.body);
    req.end();
  });
}

function loadFrontendHarness() {
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const code = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');
  const fetchCalls = [];
  const audioInstances = [];
  const speechCalls = [];
  let audioPlayBehavior = 'resolve'; // 'resolve' | 'abort-on-pause'

  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        contains: (c) => this.classList._set.has(c),
        toggle: (c, f) => (f === undefined ? (this.classList._set.has(c) ? this.classList._set.delete(c) : this.classList._set.add(c)) : f ? this.classList._set.add(c) : this.classList._set.delete(c)),
      };
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.children = [];
      this.hidden = false;
      this.value = '';
      this.textContent = '';
      this.innerHTML = '';
      this.options = [];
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
    appendChild(c) { this.children.push(c); return c; }
    remove() {}
    querySelector(s) { return getEl(s); }
    querySelectorAll() { return []; }
    closest() { return null; }
    setAttribute() {}
    getAttribute() { return ''; }
    getBoundingClientRect() { return { top: 100, bottom: 150 }; }
    scrollIntoView() {}
    cloneNode() { return new FakeElement(this.tagName); }
  }

  const elementsBySelector = new Map();
  const getEl = (sel) => {
    if (!elementsBySelector.has(sel)) elementsBySelector.set(sel, new FakeElement('div'));
    return elementsBySelector.get(sel);
  };

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.preload = '';
      this.paused = false;
      this.error = null;
      this.playbackRate = 1;
      this._rejectPlay = null;
      audioInstances.push(this);
    }
    play() {
      this.paused = false;
      if (audioPlayBehavior === 'abort-on-pause') {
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
  }

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    performance: { now: () => Date.now() },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    document: {
      readyState: 'complete',
      body: new FakeElement('body'),
      documentElement: { scrollHeight: 1000, clientHeight: 800, style: { setProperty() {} } },
      querySelector: (s) => getEl(s),
      querySelectorAll: () => [],
      createElement: (t) => new FakeElement(t),
      addEventListener: () => {},
    },
    Audio: FakeAudio,
    SpeechSynthesisUtterance: function (text) {
      this.text = text;
      this.lang = '';
      this.rate = 1;
    },
    speechSynthesis: {
      getVoices: () => [],
      speak: (u) => { speechCalls.push(u.text); },
      cancel: () => {},
      pause: () => {},
      resume: () => {},
    },
    fetch: async (url) => {
      const u = String(url);
      fetchCalls.push(u);
      if (u.includes('/api/translate/status')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            engine: { tts: { available: true } },
            config: { service: 'bing', tts: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 } },
          }),
        };
      }
      if (u.includes('/api/config')) {
        return { ok: true, status: 200, json: async () => ({ defaultRoot: ROOT_DIR, defaultFile: '' }) };
      }
      if (u.includes('/api/browse')) {
        return { ok: true, status: 200, json: async () => ({ entries: [] }) };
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
  sandbox.setPlayBehavior = (b) => { audioPlayBehavior = b; };

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);
  return { sandbox, fetchCalls, audioInstances, speechCalls, getEl };
}

function createBilingualTtsHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const code = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');
  const audioInstances = [];
  const translateRequests = [];
  const ttsPrefetchCalls = [];

  class MockTextNode {
    constructor(val) {
      this.nodeType = 3;
      this.nodeValue = String(val == null ? '' : val);
      this.parentNode = null;
    }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v == null ? '' : v); }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1] : null;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    cloneNode() { return new MockTextNode(this.nodeValue); }
  }

  function escapeMockHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
        for (const sub of child.childNodes.slice()) this.appendChild(sub);
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = null;
      this.childNodes.push(child);
      return child;
    }
  }

  function matchSimpleSel(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    let rest = sel;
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
    for (const c of classes) {
      if (!el._classSet.has(c)) return false;
    }
    return true;
  }

  function matchSelectorItems(node, items, idx, scopeRoot) {
    if (idx < 0) return true;
    const sel = items[idx];
    if (sel === ':scope') return node === scopeRoot && idx === 0;
    if (!matchSimpleSel(node, sel)) return false;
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

  function parseSelectorItems(part) {
    const tokens = part.replace(/\s*([>+])\s*/g, ' $1 ').trim().split(/\s+/).filter(Boolean);
    const items = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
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

  function walkTree(root, fn) {
    for (const ch of root.childNodes) {
      fn(ch);
      if (ch.nodeType === 1) walkTree(ch, fn);
    }
  }

  function parseHtmlInto(root, html) {
    const stack = [root];
    const re = /<\/?([A-Za-z][A-Za-z0-9]*)\b([^>]*)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const top = stack[stack.length - 1];
      if (m[3] != null) {
        const txt = m[3]
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&amp;/g, '&');
        top.appendChild(new MockTextNode(txt));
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
      const attrRe = /([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        el.setAttribute(am[1].toLowerCase(), am[2] != null ? am[2] : am[3] != null ? am[3] : am[4] != null ? am[4] : '');
      }
      top.appendChild(el);
      if (!/\/\s*>$/.test(full) && !/^(br|hr|img|input)$/i.test(tag)) stack.push(el);
    }
  }

  class MockElement {
    constructor(tag, id) {
      this.nodeType = 1;
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.id = id || '';
      this.parentNode = null;
      this.childNodes = [];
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
      this.classList = {
        add: (...cls) => cls.forEach((c) => c && this._classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => this._classSet.delete(c)),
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
    get firstChild() { return this.childNodes[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1] : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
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
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) {
      this.childNodes = [];
      const s = String(v == null ? '' : v);
      if (s) this.appendChild(new MockTextNode(s));
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => {
          if (c.nodeType === 3) return escapeMockHtml(c.nodeValue);
          const tag = c.tagName.toLowerCase();
          const cls = c.className ? ` class="${c.className}"` : '';
          return `<${tag}${cls}>${c.innerHTML}</${tag}>`;
        })
        .join('');
    }
    set innerHTML(html) {
      this.childNodes = [];
      parseHtmlInto(this, String(html || ''));
    }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        for (const sub of child.childNodes.slice()) this.appendChild(sub);
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      if (newNode.nodeType === 11) {
        for (const sub of newNode.childNodes.slice()) this.insertBefore(sub, refNode);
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
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatchEvent(ev) { (this.listeners[ev.type] || []).forEach((fn) => fn(ev)); }
    click() { this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} }); }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    cloneNode(deep) {
      const c = new MockElement(this.tagName, this.id);
      c.className = this.className;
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
        if (cur.nodeType === 1 && parts.some((p) => matchSimpleSel(cur, p))) return cur;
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
        walkTree(this, (node) => {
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
    getBoundingClientRect() { return { top: 100, bottom: 150 }; }
    scrollIntoView() {}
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
    play() {
      this.paused = false;
      return Promise.resolve();
    }
    pause() { this.paused = true; }
    removeAttribute(k) { if (k === 'src') this.src = ''; }
    load() {}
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
    'btn-bilingual': new MockElement('BUTTON', 'btn-bilingual'),
    'btn-read': new MockElement('BUTTON', 'btn-read'),
    'tts-bar': new MockElement('DIV', 'tts-bar'),
    'tts-caption': new MockElement('SPAN', 'tts-caption'),
    'tts-count': new MockElement('SPAN', 'tts-count'),
    'tts-play': new MockElement('BUTTON', 'tts-play'),
    'tts-prev': new MockElement('BUTTON', 'tts-prev'),
    'tts-next': new MockElement('BUTTON', 'tts-next'),
    'tts-stop': new MockElement('BUTTON', 'tts-stop'),
    'tts-rate': new MockElement('SELECT', 'tts-rate'),
    'trans-modal': new MockElement('DIV', 'trans-modal'),
    'tm-service': new MockElement('SELECT', 'tm-service'),
    'tm-src-lang': new MockElement('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockElement('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockElement('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockElement('SELECT', 'tm-voice-zh'),
    'tm-base': new MockElement('INPUT', 'tm-base'),
    'tm-key': new MockElement('INPUT', 'tm-key'),
    'tm-model': new MockElement('INPUT', 'tm-model'),
    'tm-save': new MockElement('BUTTON', 'tm-save'),
  };
  fixedIds['tts-bar'].hidden = true;
  fixedIds['trans-modal'].hidden = true;
  fixedIds.progress.appendChild(new MockElement('I'));
  const lightbox = new MockElement('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const child = new MockElement('DIV');
    child.className = cls;
    lightbox.appendChild(child);
  });
  lightbox.appendChild(new MockElement('IMG', 'lb-img'));
  fixedIds.lightbox = lightbox;
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const fallbackBySelector = new Map();
  const queryInDoc = (sel) => {
    const found = rootDoc.querySelector(sel);
    if (found) return found;
    if (!fallbackBySelector.has(sel)) fallbackBySelector.set(sel, new MockElement('DIV'));
    return fallbackBySelector.get(sel);
  };

  let currentConfig = Object.assign(
    {
      service: 'bing',
      sourceLang: 'auto',
      targetLang: 'zh-CN',
      tts: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
    },
    o.config || {}
  );
  const files = o.files || {};
  const translateMap = o.translateMap || {};
  const jsonRes = (obj, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    performance: { now: () => Date.now() },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    marked: { parse: (md) => md },
    DOMPurify: { sanitize: (h) => h },
    hljs: { getLanguage: () => null, highlightElement: () => {} },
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
      createElement: (t) => new MockElement(t),
      createDocumentFragment: () => new MockFragment(),
      createTextNode: (t) => new MockTextNode(t),
      createTreeWalker: (root, whatToShow) => {
        const list = [];
        walkTree(root, (n) => {
          if (whatToShow === 4 && n.nodeType === 3) list.push(n);
        });
        let idx = -1;
        return {
          currentNode: null,
          nextNode() {
            idx++;
            if (idx >= list.length) return false;
            this.currentNode = list[idx];
            return true;
          },
        };
      },
      createRange: () => {
        const r = {
          sc: null,
          so: 0,
          ec: null,
          eo: 0,
          setStart(n, o0) { this.sc = n; this.so = o0; },
          setEnd(n, o1) { this.ec = n; this.eo = o1; },
          cloneContents() {
            const frag = new MockFragment();
            if (!r.sc || !r.ec) return frag;
            if (r.sc === r.ec && r.sc.nodeType === 3) {
              frag.appendChild(new MockTextNode(r.sc.nodeValue.slice(r.so, r.eo)));
              return frag;
            }
            frag.appendChild(new MockTextNode(r.sc.nodeValue.slice(r.so) + r.ec.nodeValue.slice(0, r.eo)));
            return frag;
          },
        };
        return r;
      },
      addEventListener: () => {},
    },
    fetch: async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === '/api/translate/status') {
        return jsonRes({ engine: { available: false, tts: { available: true } }, config: currentConfig });
      }
      if (u.pathname === '/api/translate/config' && init && init.method === 'POST') {
        const patch = JSON.parse(init.body || '{}');
        currentConfig = Object.assign({}, currentConfig, patch, {
          tts: Object.assign({}, currentConfig.tts, patch.tts || {}),
        });
        return jsonRes(currentConfig);
      }
      if (u.pathname === '/api/config') {
        return jsonRes({ defaultRoot: ROOT_DIR, defaultFile: '' });
      }
      if (u.pathname === '/api/browse') {
        return jsonRes({ entries: [] });
      }
      if (u.pathname === '/api/read') {
        const p = u.searchParams.get('path');
        const txt = files[p];
        if (txt == null) return jsonRes({ error: 'not found' }, 404);
        return jsonRes({ path: p, text: txt, size: txt.length, encoding: 'utf-8' });
      }
      if (u.pathname === '/api/detect') {
        return jsonRes({ lang: o.detectedLang || 'en' });
      }
      if (u.pathname === '/api/translate') {
        const bodyReq = JSON.parse((init && init.body) || '{}');
        const texts = bodyReq.texts || [];
        translateRequests.push(texts.slice());
        const translations = texts.map((t) =>
          Object.prototype.hasOwnProperty.call(translateMap, t) ? translateMap[t] : '译文：' + t
        );
        return jsonRes({ translations });
      }
      if (u.pathname === '/api/tts') {
        ttsPrefetchCalls.push(u.searchParams);
        return jsonRes({});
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

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);
  return { sandbox, rootDoc, content: fixedIds.content, audioInstances, translateRequests, ttsPrefetchCalls };
}

module.exports = {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  httpRequest,
  loadFrontendHarness,
  createBilingualTtsHarness,
};
