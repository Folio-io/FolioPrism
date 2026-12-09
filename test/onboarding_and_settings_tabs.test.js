'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const {
  ROOT_DIR,
  withServerHarness,
  httpJsonRequest,
  waitForCondition,
} = require('./helpers/install_harness');
const {
  createDomHarness,
  decodeBasicEntities,
  parseAttrMap,
  escapeMockHtml,
  escapeMockAttr,
} = require('./helpers/render_harness');
const { loadRendererIntoSandbox } = require('./helpers/load_renderer');

const INDEX_HTML_PATH = path.join(ROOT_DIR, 'src', 'renderer', 'index.html');
const MAIN_INDEX_PATH = path.join(ROOT_DIR, 'src', 'main', 'index.js');
const ONBOARDING_DIR = path.join(ROOT_DIR, 'src', 'renderer', 'assets', 'onboarding');

function walkFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function simpleMarkedParse(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    const text = para.join(' ').trim();
    const imgM = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(text);
    if (imgM) {
      html.push(`<p><img src="${escapeMockAttr(imgM[2])}" alt="${escapeMockAttr(imgM[1])}"></p>`);
    } else {
      html.push(`<p>${escapeMockHtml(text)}</p>`);
    }
    para = [];
  };
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      flushPara();
      continue;
    }
    const hm = /^(#{1,4})\s+(.+)$/.exec(t);
    if (hm) {
      flushPara();
      html.push(`<h${hm[1].length}>${escapeMockHtml(hm[2].trim())}</h${hm[1].length}>`);
      continue;
    }
    if (t.startsWith('![') && t.endsWith(')')) {
      flushPara();
      const imgM = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(t);
      if (imgM) {
        html.push(`<p><img src="${escapeMockAttr(imgM[2])}" alt="${escapeMockAttr(imgM[1])}"></p>`);
        continue;
      }
    }
    para.push(t);
  }
  flushPara();
  return html.join('\n');
}

async function startMockOpenAiServer(handler) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch (_) {}
      const rec = {
        method: req.method,
        url: req.url,
        headers: Object.assign({}, req.headers),
        body,
      };
      requests.push(rec);
      const result = handler(rec, requests.length);
      const status = (result && result.status) || 200;
      const payload = result && result.payload !== undefined ? result.payload : result;
      const out = typeof payload === 'string' ? payload : JSON.stringify(payload);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(out);
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

/**
 * 基于真实 index.html body 构建支持属性选择器、预置 localStorage、相对 URL fetch
 * 与 Electron readerNative 钩子的轻量 DOM 沙箱，用于测试 3-tab 设置弹窗与首次启动引导门控。
 */
function createIndexHtmlDomHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const indexHtml = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(indexHtml);
  assert.ok(bodyMatch, 'index.html must contain <body>');
  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);

  class MockText {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text == null ? '' : text);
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

  class MockFragment {
    constructor() {
      this.nodeType = 11;
      this.childNodes = [];
    }
    appendChild(ch) {
      if (!ch) return ch;
      if (ch.nodeType === 11) {
        for (const sub of ch.childNodes.slice()) this.appendChild(sub);
        return ch;
      }
      if (ch.parentNode) ch.remove();
      ch.parentNode = null;
      this.childNodes.push(ch);
      return ch;
    }
  }

  class MockEl {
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
      this.style = { setProperty() {} };
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.disabled = false;
      this.checked = false;
      this.offsetWidth = 160;
      this.offsetHeight = 60;
      const syncClass = () => {
        if (this._classSet.size) this._attrMap.set('class', Array.from(this._classSet).join(' '));
        else this._attrMap.delete('class');
      };
      this.classList = {
        add: (...cls) => { cls.forEach((c) => c && this._classSet.add(c)); syncClass(); },
        remove: (...cls) => { cls.forEach((c) => c && this._classSet.delete(c)); syncClass(); },
        contains: (c) => this._classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (this._classSet.has(c)) this._classSet.delete(c);
            else this._classSet.add(c);
          } else if (f) this._classSet.add(c);
          else this._classSet.delete(c);
          syncClass();
        },
      };
    }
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
    get src() { return this._attrMap.get('src') || ''; }
    set src(v) { this.setAttribute('src', v); }
    get href() { return this._attrMap.get('href') || ''; }
    set href(v) { this.setAttribute('href', v); }
    get alt() { return this._attrMap.get('alt') || ''; }
    set alt(v) { this.setAttribute('alt', v); }
    get options() { return this.querySelectorAll('option'); }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get firstChild() { return this.childNodes[0] || null; }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) {
      const str = String(v == null ? '' : v);
      this.childNodes = [];
      if (str) {
        const tn = new MockText(str);
        tn.parentNode = this;
        this.childNodes.push(tn);
      }
    }
    get innerHTML() {
      return this.childNodes.map((c) => {
        if (c.nodeType === 3) return escapeMockHtml(c.nodeValue);
        if (c.nodeType !== 1) return '';
        const tag = c.tagName.toLowerCase();
        const attrs = [];
        for (const [k, v] of c._attrMap.entries()) attrs.push(`${k}="${escapeMockAttr(v)}"`);
        const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
        return VOID_TAGS.has(tag) ? `<${tag}${attrStr}>` : `<${tag}${attrStr}>${c.innerHTML}</${tag}>`;
      }).join('');
    }
    set innerHTML(html) {
      this.childNodes = [];
      parseInto(this, String(html || ''));
    }
    appendChild(ch) {
      if (!ch) return ch;
      if (ch.nodeType === 11) {
        for (const sub of ch.childNodes.slice()) this.appendChild(sub);
        return ch;
      }
      if (ch.parentNode) ch.remove();
      ch.parentNode = this;
      this.childNodes.push(ch);
      return ch;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.childNodes.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode) newNode.remove();
      newNode.parentNode = this;
      this.childNodes.splice(idx, 0, newNode);
      return newNode;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentNode = null;
    }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatchEvent(ev) { (this.listeners[ev.type] || []).forEach((fn) => fn(ev)); }
    click() {
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }
    focus() {}
    select() {}
    setAttribute(k, v) {
      const key = String(k).toLowerCase();
      const val = String(v);
      this._attrMap.set(key, val);
      if (key === 'id') this._id = val;
      else if (key === 'class') this._classSet = new Set(val.split(/\s+/).filter(Boolean));
      else if (key === 'hidden') this.hidden = true;
      else if (key === 'disabled') this.disabled = true;
      else if (key === 'checked') this.checked = true;
      else if (key === 'value') this.value = val;
      else if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = val;
      }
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
      if (key === 'disabled') this.disabled = false;
    }
    cloneNode(deep) {
      const c = new MockEl(this.tagName, this._id);
      for (const [k, v] of this._attrMap.entries()) c.setAttribute(k, v);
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
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      for (const part of parts) {
        const items = parseSel(part);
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
    getBoundingClientRect() { return { top: 100, bottom: 140, left: 10, right: 160, width: 150, height: 40 }; }
    scrollIntoView() {}
  }

  function walk(root, fn) {
    for (const ch of root.childNodes) {
      fn(ch);
      if (ch.nodeType === 1) walk(ch, fn);
    }
  }

  function matchSimple(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    let rest = sel;
    const attrs = [];
    rest = rest.replace(/\[([A-Za-z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, name, v1, v2, v3) => {
      attrs.push({ name: name.toLowerCase(), val: v1 != null ? v1 : v2 != null ? v2 : v3 != null ? v3 : null });
      return '';
    });
    const idM = /#([A-Za-z0-9_-]+)/.exec(rest);
    if (idM) {
      if (el.id !== idM[1]) return false;
      rest = rest.replace(idM[0], '');
    }
    const classes = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => { classes.push(cls); return ''; });
    const tag = rest.trim();
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    for (const cls of classes) if (!el._classSet.has(cls)) return false;
    for (const a of attrs) {
      if (!el.hasAttribute(a.name)) return false;
      if (a.val !== null && el.getAttribute(a.name) !== a.val) return false;
    }
    return true;
  }

  function parseSel(part) {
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
    if (!matchSimple(node, items[idx])) return false;
    if (idx === 0) return true;
    const comb = items[idx - 1];
    if (comb === '>') return !!node.parentNode && matchItems(node.parentNode, items, idx - 2, scopeRoot);
    let cur = node.parentNode;
    while (cur) {
      if (matchItems(cur, items, idx - 2, scopeRoot)) return true;
      if (cur === scopeRoot) break;
      cur = cur.parentNode;
    }
    return false;
  }

  function parseInto(root, html) {
    const stack = [root];
    const re = /<!--[\s\S]*?-->|<\/?([A-Za-z][A-Za-z0-9:-]*)\b([^>]*)>|([^<]+)/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      const top = stack[stack.length - 1];
      if (m[0].startsWith('<!--')) continue;
      if (m[3] != null) {
        const txt = decodeBasicEntities(m[3]);
        if (txt) top.appendChild(new MockText(txt));
        continue;
      }
      const full = m[0];
      const tag = m[1];
      const rawAttrs = m[2] || '';
      if (full.startsWith('</')) {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; }
        }
        continue;
      }
      const el = new MockEl(tag);
      const attrs = parseAttrMap(rawAttrs);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      top.appendChild(el);
      if (!/\/\s*>$/.test(full) && !VOID_TAGS.has(tag.toLowerCase())) stack.push(el);
    }
  }

  const rootDoc = new MockEl('HTML');
  const body = new MockEl('BODY');
  body.dataset.theme = 'light';
  rootDoc.appendChild(body);
  body.innerHTML = bodyMatch[1];

  const storageMap = new Map(Object.entries(o.initialStorage || {}));
  const postCalls = [];
  const getCalls = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const addL = (map, t, fn) => { if (!map.has(t)) map.set(t, []); map.get(t).push(fn); };
  const fireL = (map, t, ev) => {
    const e = Object.assign({ type: t, preventDefault() {}, stopPropagation() {} }, ev || {});
    for (const fn of (map.get(t) || []).slice()) fn(e);
    return e;
  };

  let viewActionHandler = null;
  const engineState = {
    available: Boolean(o.pdfAvailable),
    path: o.pdfPath || '',
    tts: { available: Boolean(o.ttsAvailable), path: o.ttsPath || '' },
    localTts: { available: Boolean(o.localTtsAvailable), path: '' },
  };
  const files = o.files || {};
  const fallbackSel = new Map();
  const queryInDoc = (sel) => {
    const first = rootDoc.querySelector(sel);
    if (first) return first;
    if (!fallbackSel.has(sel)) fallbackSel.set(sel, new MockEl('DIV'));
    return fallbackSel.get(sel);
  };

  const guideMd = o.guideText !== undefined
    ? o.guideText
    : fs.readFileSync(path.join(ONBOARDING_DIR, 'welcome-guide.md'), 'utf8');
  const guideStatus = o.guideStatus != null ? o.guideStatus : 200;

  const sandbox = {
    console,
    setTimeout: (fn, ms, ...args) => setTimeout(fn, ms === 1500 ? 15 : ms, ...args),
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    URL,
    TextDecoder,
    Uint8Array,
    AbortController,
    performance: { now: () => Date.now() },
    CSS: { highlights: new Map() },
    Highlight: class MockHighlight { constructor(...ranges) { this.ranges = ranges; } },
    localStorage: {
      _m: storageMap,
      getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
      setItem(k, v) { storageMap.set(k, String(v)); },
      removeItem(k) { storageMap.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    history: { replaceState() {} },
    marked: { parse: simpleMarkedParse },
    DOMPurify: { sanitize: (h) => h },
    Audio: class FakeAudio {
      constructor(src) { this.src = src || ''; this.paused = true; }
      play() { this.paused = false; return Promise.resolve(); }
      pause() { this.paused = true; }
    },
    SpeechSynthesisUtterance: class MockUtterance { constructor(t) { this.text = t; } },
    speechSynthesis: { cancel() {}, speak() {}, pause() {}, resume() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: { scrollHeight: 1600, clientHeight: 800, style: { setProperty() {} } },
      querySelector: (s) => queryInDoc(s),
      querySelectorAll: (s) => rootDoc.querySelectorAll(s),
      getElementById: (id) => rootDoc.querySelector('#' + id),
      createElement: (t) => new MockEl(t),
      createTextNode: (t) => new MockText(t),
      createDocumentFragment: () => new MockFragment(),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: (t, fn) => addL(docListeners, t, fn),
      dispatchEvent: (ev) => fireL(docListeners, ev && ev.type, ev),
    },
    fetch: async (url, init) => {
      const u = new URL(String(url), 'http://127.0.0.1:7788');
      const method = (init && init.method) || 'GET';
      const bodyObj = init && init.body ? JSON.parse(init.body) : null;
      if (method === 'POST') postCalls.push({ pathname: u.pathname, body: bodyObj });
      else getCalls.push(u.pathname + u.search);

      if (typeof o.onFetch === 'function') {
        const custom = await o.onFetch({ pathname: u.pathname, searchParams: u.searchParams, method, body: bodyObj, engineState });
        if (custom) return custom;
      }
      if (u.pathname === '/assets/assets/onboarding/welcome-guide.md') {
        return {
          ok: guideStatus >= 200 && guideStatus < 300,
          status: guideStatus,
          text: async () => (guideStatus === 200 ? guideMd : 'Not Found'),
          json: async () => ({}),
        };
      }
      if (u.pathname === '/api/config') {
        return { ok: true, status: 200, json: async () => ({ defaultRoot: ROOT_DIR, defaultFile: o.defaultFile || '' }) };
      }
      if (u.pathname === '/api/translate/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            engine: {
              available: engineState.available,
              path: engineState.path,
              tts: { available: engineState.tts.available, path: engineState.tts.path },
              localTts: { available: engineState.localTts.available, path: engineState.localTts.path },
            },
            config: Object.assign(
              { service: 'bing', sourceLang: 'auto', targetLang: 'zh-CN', openai: {}, tts: {} },
              o.config || {}
            ),
          }),
        };
      }
      if (u.pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-auto-1', status: 'done', log: [], meta: { target: bodyObj && bodyObj.target } } }),
        };
      }
      if (u.pathname === '/api/pdf-translate/status') {
        return { ok: true, status: 200, json: async () => ({ job: { id: 'inst-auto-1', status: 'done', log: [] } }) };
      }
      if (u.pathname === '/api/read') {
        const p = u.searchParams.get('path');
        if (!files[p]) return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ path: p, text: files[p].text, size: Buffer.byteLength(files[p].text, 'utf8'), encoding: 'utf-8' }),
        };
      }
      if (u.pathname === '/api/annotations') {
        return { ok: true, status: 200, json: async () => ({ filePath: u.searchParams.get('path') || '', items: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  if (o.withReaderNative) {
    sandbox.readerNative = {
      isElectron: true,
      initialFile: async () => o.launchFile || '',
      onOpenFile: () => {},
      onViewAction: (fn) => { viewActionHandler = fn; },
    };
  }

  sandbox.window = sandbox;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 800;
  sandbox.scrollY = 0;
  sandbox.window.addEventListener = (t, fn) => addL(winListeners, t, fn);
  sandbox.window.dispatchEvent = (ev) => fireL(winListeners, ev && ev.type, ev);
  sandbox.window.scrollTo = () => {};

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);

  return {
    sandbox,
    doc: sandbox.document,
    byId: (id) => sandbox.document.getElementById(id),
    qAll: (sel) => sandbox.document.querySelectorAll(sel),
    postCalls,
    getCalls,
    getToasts: () => sandbox.document.getElementById('toast').childNodes.map((n) => ({ text: n.textContent, className: n.className })),
    triggerViewAction: (action) => { if (viewActionHandler) viewActionHandler(action); },
  };
}

/* ========================================================================== */
/* 1. HTML & Asset Pack & Electron Menu Contract                              */
/* ========================================================================== */

test('HTML contract: index.html exposes 3-tab #trans-modal, presets, connection test, and #onboarding-bar', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  for (const snippet of [
    'id="trans-modal"',
    'data-tm-tab="quick"',
    'data-tm-tab="glossary-tts"',
    'data-tm-tab="engines"',
    'id="tm-pane-quick"',
    'id="tm-pane-glossary-tts"',
    'id="tm-pane-engines"',
    'data-tm-preset="deepseek"',
    'data-tm-preset="openai"',
    'data-tm-preset="ollama"',
    'id="tm-test-conn"',
    'id="tm-test-result"',
    'id="onboarding-bar"',
    'id="ob-progress"',
    'data-ob-step="bilingual"',
    'data-ob-step="highlight"',
    'data-ob-step="lookup"',
    'data-ob-step="audio"',
    'id="ob-try-audio"',
    'id="ob-back-guide"',
    'id="ob-open-settings"',
    'id="ob-dismiss"',
  ]) {
    assert.ok(html.includes(snippet), 'index.html missing ' + snippet);
  }
});

test('Electron menu & onboarding assets: Help menu triggers open-onboarding, asset pack <= 100KB, valid WAV, safe SVG', () => {
  const mainSrc = fs.readFileSync(MAIN_INDEX_PATH, 'utf8');
  const helpIdx = mainSrc.indexOf("label: '帮助'");
  assert.ok(helpIdx >= 0, 'src/main/index.js missing Help menu');
  const helpSlice = mainSrc.slice(helpIdx, helpIdx + 400);
  assert.ok(helpSlice.includes("'打开交互式上手指南'"), 'Help menu must include 打开交互式上手指南');
  assert.ok(helpSlice.includes("sendViewAction('open-onboarding')"), 'Help menu item must send open-onboarding');

  const files = walkFiles(ONBOARDING_DIR);
  const names = files.map((f) => path.basename(f));
  for (const reqFile of ['welcome-guide.md', 'guide-diagram.svg', 'demo-clip.wav']) {
    assert.ok(names.includes(reqFile), 'missing onboarding asset: ' + reqFile);
  }

  let totalBytes = 0;
  for (const f of files) {
    const st = fs.statSync(f);
    assert.ok(st.size > 0, 'onboarding asset must be non-empty: ' + f);
    totalBytes += st.size;
  }
  assert.ok(totalBytes <= 100 * 1024, `onboarding asset pack too large: ${totalBytes} bytes > 102400`);

  const wavBuf = fs.readFileSync(path.join(ONBOARDING_DIR, 'demo-clip.wav'));
  assert.ok(wavBuf.length >= 44, 'demo-clip.wav must be >= 44 bytes');
  assert.equal(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF', 'demo-clip.wav must start with RIFF');
  assert.equal(wavBuf.subarray(8, 12).toString('ascii'), 'WAVE', 'demo-clip.wav must have WAVE header');
  assert.equal(wavBuf.subarray(12, 16).toString('ascii'), 'fmt ', 'demo-clip.wav must have fmt chunk');

  const svg = fs.readFileSync(path.join(ONBOARDING_DIR, 'guide-diagram.svg'), 'utf8');
  assert.ok(svg.trim().startsWith('<svg') && svg.trim().endsWith('</svg>'), 'guide-diagram.svg must be valid SVG');
  assert.equal(/<script/i.test(svg), false, 'guide-diagram.svg must not contain <script');
  assert.equal(/\son[a-z]+\s*=/i.test(svg), false, 'guide-diagram.svg must not contain inline event handlers');
  const svgWithoutXmlns = svg.replace(/\bxmlns(?::[a-z0-9_-]+)?\s*=\s*["']https?:\/\/www\.w3\.org\/[^"']*["']/gi, '');
  assert.equal(/https?:\/\//i.test(svgWithoutXmlns), false, 'guide-diagram.svg must not contain external http URLs');
});

/* ========================================================================== */
/* 2. Backend POST /api/translate/test & src/translator/engines.js            */
/* ========================================================================== */

test('Translator facade contract: src/translator/index.js still exports exact 41 properties', () => {
  const translator = require('../src/translator');
  const keys = Object.keys(translator);
  assert.equal(keys.length, 41, `expected 41 exports from src/translator/index.js, got ${keys.length}: ${keys.join(', ')}`);
  for (const name of ['translateTexts', 'dictLookup', 'publicConfig', 'updateConfig', 'status', 'startInstall']) {
    assert.equal(typeof translator[name], 'function', 'missing translator export: ' + name);
  }
});

test('Backend HTTP POST /api/translate/test: validates input, supports keyless Ollama loopback, bypasses cache, and rejects keyless non-loopback', async () => {
  const mockOpenAi = await startMockOpenAiServer((req, seq) => {
    const inputs = JSON.parse(req.body.messages[1].content);
    return {
      choices: [
        {
          message: {
            content: JSON.stringify(inputs.map((t) => `译#${seq}:${t}`)),
          },
        },
      ],
    };
  });

  try {
    await withServerHarness({ withUv: false }, async ({ port, token }) => {
      // 1) Invalid JSON -> 400
      const badJson = await httpJsonRequest(port, token, 'POST', '/api/translate/test', '{invalid-json');
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.ok, false);

      // 2) Non-object JSON -> 400
      const arrJson = await httpJsonRequest(port, token, 'POST', '/api/translate/test', [1, 2, 3]);
      assert.equal(arrJson.status, 400);
      assert.equal(arrJson.json.ok, false);

      // 3) Invalid service -> 400
      const badSvc = await httpJsonRequest(port, token, 'POST', '/api/translate/test', {
        service: 'nonexistent-engine',
        target: 'zh-CN',
      });
      assert.equal(badSvc.status, 400);
      assert.equal(badSvc.json.ok, false);

      // 4) Keyless Ollama on 127.0.0.1 succeeds without saved key using Bearer ollama
      const ollamaPayload = {
        service: 'openai',
        target: 'zh-CN',
        openai: { baseUrl: mockOpenAi.baseUrl, model: 'qwen2.5:7b' },
      };
      const ok1 = await httpJsonRequest(port, token, 'POST', '/api/translate/test', ollamaPayload);
      assert.equal(ok1.status, 200, 'keyless loopback Ollama must succeed, got: ' + ok1.text);
      assert.equal(ok1.json.ok, true);
      assert.equal(ok1.json.service, 'openai');
      assert.equal(ok1.json.target, 'zh-CN');
      assert.equal(ok1.json.sample, '译#1:Hello, FolioPrism.');
      assert.equal(typeof ok1.json.ms, 'number');
      assert.ok(ok1.json.ms >= 0);
      assert.equal(mockOpenAi.requests.length, 1);
      assert.equal(mockOpenAi.requests[0].headers.authorization, 'Bearer ollama');
      assert.equal(mockOpenAi.requests[0].body.model, 'qwen2.5:7b');

      // 5) noCache bypass: second /api/translate/test hits upstream again instead of returning cached sample
      const ok2 = await httpJsonRequest(port, token, 'POST', '/api/translate/test', ollamaPayload);
      assert.equal(ok2.status, 200);
      assert.equal(ok2.json.ok, true);
      assert.equal(ok2.json.sample, '译#2:Hello, FolioPrism.');
      assert.equal(mockOpenAi.requests.length, 2);

      // Also verify /api/translate populates cache cleanly, yet /api/translate/test STILL bypasses that cache
      const cfgSave = await httpJsonRequest(port, token, 'POST', '/api/translate/config', {
        service: 'openai',
        openai: { baseUrl: mockOpenAi.baseUrl, model: 'qwen2.5:7b' },
      });
      assert.equal(cfgSave.status, 200);

      const tr1 = await httpJsonRequest(port, token, 'POST', '/api/translate', { texts: ['Hello, FolioPrism.'] });
      assert.equal(tr1.status, 200);
      assert.equal(tr1.json.translations[0], '译#3:Hello, FolioPrism.');
      assert.equal(mockOpenAi.requests.length, 3, 'test endpoint must not pollute regular text cache');

      const tr2 = await httpJsonRequest(port, token, 'POST', '/api/translate', { texts: ['Hello, FolioPrism.'] });
      assert.equal(tr2.status, 200);
      assert.equal(tr2.json.translations[0], '译#3:Hello, FolioPrism.');
      assert.equal(mockOpenAi.requests.length, 3, 'regular /api/translate should hit cache');

      const ok3 = await httpJsonRequest(port, token, 'POST', '/api/translate/test', ollamaPayload);
      assert.equal(ok3.status, 200);
      assert.equal(ok3.json.sample, '译#4:Hello, FolioPrism.');
      assert.equal(mockOpenAi.requests.length, 4, '/api/translate/test must bypass populated cache');

      // 6) Non-loopback URL with empty key returns 502 without calling remote host
      const noKeyRemote = await httpJsonRequest(port, token, 'POST', '/api/translate/test', {
        service: 'openai',
        target: 'zh-CN',
        openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: '' },
      });
      assert.equal(noKeyRemote.status, 502);
      assert.equal(noKeyRemote.json.ok, false);
      assert.ok(String(noKeyRemote.json.error || '').includes('API Key'));
      assert.equal(mockOpenAi.requests.length, 4);
    });
  } finally {
    await mockOpenAi.close();
  }
});

/* ========================================================================== */
/* 3. Frontend Settings 3-Tab Modal, Presets & Connection Test                */
/* ========================================================================== */

test('Settings 3-tab modal: switching tabs updates .active, aria-selected, pane .hidden; auto-switches to engines when missing', async () => {
  const h = createIndexHtmlDomHarness({
    initialStorage: { 'media-reader/onboarded': 'v1' },
    pdfAvailable: false,
    ttsAvailable: false,
  });
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  const tabQuick = h.doc.querySelector('[data-tm-tab="quick"]');
  const tabGlossary = h.doc.querySelector('[data-tm-tab="glossary-tts"]');
  const tabEngines = h.doc.querySelector('[data-tm-tab="engines"]');
  const paneQuick = h.byId('tm-pane-quick');
  const paneGlossary = h.byId('tm-pane-glossary-tts');
  const paneEngines = h.byId('tm-pane-engines');

  // openTranslateSettings(false) -> opens 'quick'
  await h.sandbox.__reader.openTranslateSettings(false);
  assert.equal(h.byId('trans-modal').hidden, false);
  assert.equal(tabQuick.classList.contains('active'), true);
  assert.equal(tabQuick.getAttribute('aria-selected'), 'true');
  assert.equal(tabGlossary.classList.contains('active'), false);
  assert.equal(tabGlossary.getAttribute('aria-selected'), 'false');
  assert.equal(tabEngines.classList.contains('active'), false);
  assert.equal(tabEngines.getAttribute('aria-selected'), 'false');
  assert.equal(paneQuick.hidden, false);
  assert.equal(paneGlossary.hidden, true);
  assert.equal(paneEngines.hidden, true);

  // Switch to 'glossary-tts' via tab click
  tabGlossary.click();
  assert.equal(tabGlossary.classList.contains('active'), true);
  assert.equal(tabGlossary.getAttribute('aria-selected'), 'true');
  assert.equal(tabQuick.classList.contains('active'), false);
  assert.equal(tabQuick.getAttribute('aria-selected'), 'false');
  assert.equal(paneGlossary.hidden, false);
  assert.equal(paneQuick.hidden, true);
  assert.equal(paneEngines.hidden, true);

  // Switch to 'engines' via tab click
  tabEngines.click();
  assert.equal(tabEngines.classList.contains('active'), true);
  assert.equal(tabEngines.getAttribute('aria-selected'), 'true');
  assert.equal(tabGlossary.classList.contains('active'), false);
  assert.equal(paneEngines.hidden, false);
  assert.equal(paneQuick.hidden, true);
  assert.equal(paneGlossary.hidden, true);

  // Switch back to 'quick'
  tabQuick.click();
  assert.equal(paneQuick.hidden, false);
  assert.equal(paneEngines.hidden, true);

  // openTranslateSettings(true) when PDF engine missing -> auto-switches to 'engines'
  await h.sandbox.__reader.openTranslateSettings(true);
  assert.equal(tabEngines.classList.contains('active'), true);
  assert.equal(tabEngines.getAttribute('aria-selected'), 'true');
  assert.equal(paneEngines.hidden, false);
  assert.equal(paneQuick.hidden, true);

  // Fresh harness with PDF installed but edge-tts missing: openTranslateSettings('edge-tts') -> 'engines'
  const hEdge = createIndexHtmlDomHarness({
    initialStorage: { 'media-reader/onboarded': 'v1' },
    pdfAvailable: true,
    ttsAvailable: false,
  });
  await waitForCondition(() => hEdge.sandbox.__reader && hEdge.sandbox.__reader.ready);
  await hEdge.sandbox.__reader.openTranslateSettings('edge-tts');
  assert.equal(hEdge.byId('tm-pane-engines').hidden, false);
  assert.equal(hEdge.byId('tm-pane-quick').hidden, true);
  assert.equal(hEdge.doc.querySelector('[data-tm-tab="engines"]').getAttribute('aria-selected'), 'true');

  // Fresh harness with both engines installed: openTranslateSettings('edge-tts') stays on 'quick'
  const hInstalled = createIndexHtmlDomHarness({
    initialStorage: { 'media-reader/onboarded': 'v1' },
    pdfAvailable: true,
    ttsAvailable: true,
  });
  await waitForCondition(() => hInstalled.sandbox.__reader && hInstalled.sandbox.__reader.ready);
  await hInstalled.sandbox.__reader.openTranslateSettings('edge-tts');
  assert.equal(hInstalled.byId('tm-pane-quick').hidden, false);
  assert.equal(hInstalled.byId('tm-pane-engines').hidden, true);
});

test('Settings presets & connection test: applyProviderPreset fills fields; #tm-test-conn posts to /api/translate/test and renders .ok / .err', async () => {
  let testMode = 'ok';
  const h = createIndexHtmlDomHarness({
    initialStorage: { 'media-reader/onboarded': 'v1' },
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/translate/test' && method === 'POST') {
        if (testMode === 'ok') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, service: 'openai', target: 'zh-CN', sample: '你好，FolioPrism。', ms: 42 }),
          };
        }
        return {
          ok: false,
          status: 502,
          text: async () => JSON.stringify({ ok: false, error: '无效的 API Key' }),
        };
      }
      return null;
    },
  });
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);
  await h.sandbox.__reader.openTranslateSettings(false);

  // 1) Provider presets: deepseek / openai / ollama
  h.doc.querySelector('[data-tm-preset="deepseek"]').click();
  assert.equal(h.byId('tm-service').value, 'openai');
  assert.equal(h.byId('tm-base').value, 'https://api.deepseek.com/v1');
  assert.equal(h.byId('tm-model').value, 'deepseek-chat');
  assert.equal(h.byId('tm-openai').hidden, false);
  assert.equal(h.doc.querySelector('[data-tm-preset="deepseek"]').classList.contains('active'), true);

  assert.equal(h.sandbox.__reader.settings.applyPreset('openai'), true);
  assert.equal(h.byId('tm-service').value, 'openai');
  assert.equal(h.byId('tm-base').value, 'https://api.openai.com/v1');
  assert.equal(h.byId('tm-model').value, 'gpt-4o-mini');

  h.doc.querySelector('[data-tm-preset="ollama"]').click();
  assert.equal(h.byId('tm-service').value, 'openai');
  assert.equal(h.byId('tm-base').value, 'http://127.0.0.1:11434/v1');
  assert.equal(h.byId('tm-model').value, 'qwen2.5:7b');
  assert.ok(h.getToasts().some((t) => t.text.includes('Ollama')));

  // 2) Connection test success -> .ok
  const testBtn = h.byId('tm-test-conn');
  const resEl = h.byId('tm-test-result');
  testMode = 'ok';
  testBtn.click();
  await waitForCondition(() => !testBtn.disabled && resEl.classList.contains('ok'));

  const okPost = h.postCalls.find((c) => c.pathname === '/api/translate/test');
  assert.ok(okPost, 'must POST /api/translate/test');
  assert.equal(okPost.body.service, 'openai');
  assert.equal(okPost.body.target, 'zh-CN');
  assert.deepEqual(okPost.body.openai, {
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
  });
  assert.equal(resEl.classList.contains('ok'), true);
  assert.equal(resEl.classList.contains('err'), false);
  assert.ok(resEl.textContent.includes('连接成功'));
  assert.ok(resEl.textContent.includes('42 ms'));
  assert.ok(resEl.textContent.includes('你好，FolioPrism。'));

  // 3) Connection test failure -> .err
  testMode = 'err';
  h.byId('tm-key').value = 'sk-invalid-key';
  testBtn.click();
  await waitForCondition(() => !testBtn.disabled && resEl.classList.contains('err'));

  const testPosts = h.postCalls.filter((c) => c.pathname === '/api/translate/test');
  assert.equal(testPosts.length, 2);
  assert.equal(testPosts[1].body.openai.apiKey, 'sk-invalid-key');
  assert.equal(resEl.classList.contains('err'), true);
  assert.equal(resEl.classList.contains('ok'), false);
  assert.ok(resEl.textContent.includes('测试失败'));
  assert.ok(resEl.textContent.includes('无效的 API Key'));
});

/* ========================================================================== */
/* 4. Frontend Onboarding Auto-Open Gating & Interactive Flow                 */
/* ========================================================================== */

test('Onboarding auto-open gating: opens ONLY on clean first launch with 200 guide; suppressed by LS.onboarded, lastFile, launchFile, or 404', async () => {
  // Case A: Clean first launch + 200 guide -> auto-opens
  const clean = createIndexHtmlDomHarness({ guideStatus: 200 });
  await waitForCondition(() => clean.sandbox.__reader && clean.sandbox.__reader.ready);
  assert.equal(clean.sandbox.__reader.state.currentFile, '__onboarding__/welcome-guide.md');
  assert.equal(clean.sandbox.__reader.onboarding.state().active, true);
  assert.equal(clean.byId('onboarding-bar').hidden, false);
  assert.ok(clean.getCalls.includes('/assets/assets/onboarding/welcome-guide.md'));
  const diagramImg = clean.byId('content').querySelector('img');
  assert.ok(diagramImg, 'onboarding guide must render diagram image');
  assert.equal(diagramImg.src, 'http://127.0.0.1:7788/assets/assets/onboarding/guide-diagram.svg');

  // Case B: Guide endpoint 404 -> falls back to welcome, does NOT auto-open
  const missingGuide = createIndexHtmlDomHarness({ guideStatus: 404 });
  await waitForCondition(() => missingGuide.sandbox.__reader && missingGuide.sandbox.__reader.ready);
  assert.equal(missingGuide.sandbox.__reader.onboarding.state().active, false);
  assert.equal(missingGuide.byId('onboarding-bar').hidden, true);
  assert.ok(missingGuide.byId('btn-welcome-onboarding'), 'welcome screen must expose onboarding button');

  // Case C: LS.onboarded already set -> does NOT auto-open
  const alreadyOnboarded = createIndexHtmlDomHarness({
    initialStorage: { 'media-reader/onboarded': 'v1' },
    guideStatus: 200,
  });
  await waitForCondition(() => alreadyOnboarded.sandbox.__reader && alreadyOnboarded.sandbox.__reader.ready);
  assert.equal(alreadyOnboarded.sandbox.__reader.onboarding.state().active, false);
  assert.equal(alreadyOnboarded.byId('onboarding-bar').hidden, true);
  assert.equal(alreadyOnboarded.getCalls.includes('/assets/assets/onboarding/welcome-guide.md'), false);

  // Case D: LS.lastFile present -> opens lastFile, does NOT auto-open onboarding
  const withLastFile = createIndexHtmlDomHarness({
    initialStorage: { 'media-reader/lastFile': 'D:\\docs\\existing.md' },
    files: { 'D:\\docs\\existing.md': { text: '# Existing Doc\n\nHello world.' } },
    guideStatus: 200,
  });
  await waitForCondition(() => withLastFile.sandbox.__reader && withLastFile.sandbox.__reader.ready);
  assert.equal(withLastFile.sandbox.__reader.state.currentFile, 'D:\\docs\\existing.md');
  assert.equal(withLastFile.sandbox.__reader.onboarding.state().active, false);
  assert.equal(withLastFile.byId('onboarding-bar').hidden, true);

  // Case E: launchFile provided -> opens launchFile, does NOT auto-open onboarding
  const withLaunch = createIndexHtmlDomHarness({
    withReaderNative: true,
    launchFile: 'D:\\docs\\launch.md',
    files: { 'D:\\docs\\launch.md': { text: '# Launch Doc\n\nOpened via CLI.' } },
    guideStatus: 200,
  });
  await waitForCondition(() => withLaunch.sandbox.__reader && withLaunch.sandbox.__reader.ready);
  assert.equal(withLaunch.sandbox.__reader.state.currentFile, 'D:\\docs\\launch.md');
  assert.equal(withLaunch.sandbox.__reader.onboarding.state().active, false);
  assert.equal(withLaunch.byId('onboarding-bar').hidden, true);
});

test('Onboarding force-open via welcome button & Help menu, 4-step tracking (0/4 -> 4/4), LS.onboarded, and openOnboardingAudio()', async () => {
  // Part 1: Force-open via welcome button and Help menu ('open-onboarding') even when LS.onboarded is set
  const hMenu = createIndexHtmlDomHarness({
    initialStorage: { 'media-reader/onboarded': 'v1' },
    withReaderNative: true,
    guideStatus: 200,
  });
  await waitForCondition(() => hMenu.sandbox.__reader && hMenu.sandbox.__reader.ready);
  assert.equal(hMenu.byId('onboarding-bar').hidden, true);

  // Click welcome screen button
  const welcomeBtn = hMenu.byId('btn-welcome-onboarding');
  assert.ok(welcomeBtn, 'welcome button must exist');
  welcomeBtn.click();
  await waitForCondition(() => hMenu.sandbox.__reader.state.currentFile === '__onboarding__/welcome-guide.md' && !hMenu.byId('onboarding-bar').hidden);

  // Dismiss then re-open via Help menu IPC action 'open-onboarding'
  hMenu.byId('ob-dismiss').click();
  assert.equal(hMenu.byId('onboarding-bar').hidden, true);
  hMenu.triggerViewAction('open-onboarding');
  await waitForCondition(() => !hMenu.byId('onboarding-bar').hidden && hMenu.sandbox.__reader.onboarding.state().active);
  const menuImg = hMenu.byId('content').querySelector('img');
  assert.ok(menuImg && menuImg.src.endsWith('/assets/assets/onboarding/guide-diagram.svg'));

  // Part 2: End-to-end 4-step progression (0/4 -> 4/4) & openOnboardingAudio() in render_harness
  const h = createDomHarness({
    markedParse: simpleMarkedParse,
    fastTimers: true,
    translateMap: {
      'FolioPrism combines clean local typography with sentence-level bilingual reading.': 'FolioPrism 将本地排版与逐句双语阅读结合。',
      'Its offline-first architecture keeps your papers and notes on your own device.': '它的本地优先架构让论文与笔记保留在本机。',
    },
    dictMap: {
      semantic: { word: 'semantic', phonetic: 'sɪˈmæntɪk', meanings: ['adj. 语义的'], source: 'youdao' },
    },
  });
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  const opened = await h.sandbox.__reader.onboarding.open({ force: true });
  assert.equal(opened, true);
  assert.equal(h.sandbox.__reader.state.currentFile, '__onboarding__/welcome-guide.md');

  const doc = h.sandbox.document;
  const bar = doc.getElementById('onboarding-bar');
  const progressEl = doc.getElementById('ob-progress');
  const backGuideBtn = doc.getElementById('ob-back-guide');
  const tryAudioBtn = doc.getElementById('ob-try-audio');
  const chip = (k) => bar.querySelector(`[data-ob-step="${k}"]`);

  assert.equal(bar.hidden, false);
  assert.equal(progressEl.textContent, '0/4');
  assert.equal(backGuideBtn.hidden, true);
  assert.equal(tryAudioBtn.hidden, false);
  assert.equal(h.sandbox.localStorage.getItem('media-reader/onboarded'), null);

  const guideImg = h.content.querySelector('img');
  assert.ok(guideImg, 'rendered onboarding guide must include diagram image');
  assert.equal(guideImg.src, 'http://127.0.0.1:7788/assets/assets/onboarding/guide-diagram.svg');

  // Step 1: bilingual
  h.sandbox.__reader.bilingual.setMode('dual');
  await waitForCondition(() => progressEl.textContent === '1/4');
  assert.equal(chip('bilingual').classList.contains('done'), true);
  assert.equal(chip('bilingual').getAttribute('aria-checked'), 'true');
  assert.equal(chip('bilingual').querySelector('.ob-check').textContent, '✓');

  // Helper to select a substring inside #content for real highlight & lookup flows
  function selectWordInParagraph(sub) {
    const walker = doc.createTreeWalker(h.content, 4);
    let targetNode = null;
    while (walker.nextNode()) {
      const tn = walker.currentNode;
      if (tn.parentElement && tn.parentElement.closest('.doc-meta, .bi-zh, .trans-block')) continue;
      if (tn.nodeValue && tn.nodeValue.includes(sub)) {
        targetNode = tn;
        break;
      }
    }
    assert.ok(targetNode, 'text node containing substring must exist: ' + sub);
    const idx = targetNode.nodeValue.indexOf(sub);
    const range = doc.createRange();
    range.setStart(targetNode, idx);
    range.setEnd(targetNode, idx + sub.length);
    range._rect = { left: 20, top: 140, right: 120, bottom: 160, width: 100, height: 20 };
    h.sandbox.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      toString: () => sub,
      removeAllRanges() {
        h.sandbox.getSelection = () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' });
      },
    });
    h.content.dispatchEvent({ type: 'mouseup', target: targetNode.parentElement });
  }

  // Step 2: highlight via selection bar
  selectWordInParagraph('active semantic workflow');
  assert.equal(h.selectionBar.hidden, false);
  h.selectionBar.querySelector('[data-anno-color="anno-yellow"]').click();
  await waitForCondition(() => progressEl.textContent === '2/4');
  assert.equal(chip('highlight').classList.contains('done'), true);
  assert.equal(chip('highlight').getAttribute('aria-checked'), 'true');

  // Step 3: lookup via selection bar -> #sb-lookup
  selectWordInParagraph('semantic');
  assert.equal(h.selectionBar.hidden, false);
  doc.getElementById('sb-lookup').click();
  await waitForCondition(() => progressEl.textContent === '3/4');
  assert.equal(chip('lookup').classList.contains('done'), true);
  assert.equal(chip('lookup').getAttribute('aria-checked'), 'true');
  assert.equal(h.sandbox.localStorage.getItem('media-reader/onboarded'), null, 'onboarded must only set after all 4 steps');

  // Step 4: openOnboardingAudio() renders audio, shows #ob-back-guide, reaches 4/4, and marks LS.onboarded
  const audioOk = await h.sandbox.__reader.onboarding.openAudio();
  assert.equal(audioOk, true);
  assert.equal(h.sandbox.__reader.state.currentFile, '__onboarding__/demo-clip.wav');
  const audioEl = h.content.querySelector('audio');
  assert.ok(audioEl, 'openOnboardingAudio() must render <audio> element');
  assert.ok(audioEl.src.includes('/assets/assets/onboarding/demo-clip.wav'));
  assert.equal(backGuideBtn.hidden, false, '#ob-back-guide must be visible in audio demo mode');
  assert.equal(tryAudioBtn.hidden, true, '#ob-try-audio must be hidden in audio demo mode');
  assert.equal(progressEl.textContent, '4/4');
  assert.equal(chip('audio').classList.contains('done'), true);
  assert.equal(chip('audio').getAttribute('aria-checked'), 'true');
  assert.equal(h.sandbox.localStorage.getItem('media-reader/onboarded'), 'v1');
  assert.equal(h.sandbox.__reader.onboarding.state().onboarded, true);
  assert.deepEqual(
    Array.from(h.sandbox.__reader.onboarding.state().completedSteps),
    ['bilingual', 'highlight', 'lookup', 'audio']
  );
  assert.ok(
    h.toastBox.childNodes.some((n) => n.textContent.includes('已完成全部 4 项快速上手体验')),
    'completing all 4 steps must show celebration toast'
  );

  // Clicking #ob-back-guide switches back to guide and hides #ob-back-guide
  backGuideBtn.click();
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === '__onboarding__/welcome-guide.md');
  assert.equal(backGuideBtn.hidden, true);
  assert.equal(tryAudioBtn.hidden, false);
});
