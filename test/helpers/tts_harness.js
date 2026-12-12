'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { loadRendererIntoSandbox } = require('./load_renderer');
const {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  MockTextNode,
  MockFragment,
  MockElement,
  walk: walkTree,
  createLocalStorage,
  createLightbox,
  createQueryInDoc,
  createFakeAudioClass,
  jsonRes,
} = require('./mock_dom');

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

  const FakeAudio = createFakeAudioClass(audioInstances, { getPlayBehavior: () => audioPlayBehavior });

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    performance: { now: () => Date.now() },
    localStorage: createLocalStorage(),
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
  const audioInstances = [];
  const translateRequests = [];
  const ttsPrefetchCalls = [];
  const FakeAudio = createFakeAudioClass(audioInstances);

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
  fixedIds.lightbox = createLightbox();
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const queryInDoc = createQueryInDoc(rootDoc);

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

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    performance: { now: () => Date.now() },
    localStorage: createLocalStorage(),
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
