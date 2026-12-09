'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  ROOT_DIR,
  createDomHarness,
  escapeMockHtml,
  escapeMockAttr,
} = require('./helpers/render_harness');
const { waitForCondition } = require('./helpers/install_harness');
const { loadRendererIntoSandbox } = require('./helpers/load_renderer');

const INDEX_HTML_PATH = path.join(ROOT_DIR, 'src', 'renderer', 'index.html');
const STYLE_CSS_PATH = path.join(ROOT_DIR, 'src', 'renderer', 'style.css');

function richMarkedParse(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const inline = (s) =>
    escapeMockHtml(s).replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
      return `<a href="${escapeMockAttr(href)}">${label}</a>`;
    });
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const hm = /^(#{1,4})\s+(.+)$/.exec(t);
    if (hm) {
      out.push(`<h${hm[1].length}>${escapeMockHtml(hm[2].trim())}</h${hm[1].length}>`);
    } else {
      out.push(`<p>${inline(t)}</p>`);
    }
  }
  return out.join('\n');
}

function wireScrollTracking(sandbox, scrollHeight = 2800, clientHeight = 800) {
  sandbox.document.documentElement.scrollHeight = scrollHeight;
  sandbox.document.documentElement.clientHeight = clientHeight;
  sandbox.history = { replaceState() {} };
  const scrollCalls = [];
  sandbox.window.scrollTo = (arg, yArg) => {
    const top = typeof arg === 'object' && arg !== null ? Number(arg.top) || 0 : Number(yArg || arg) || 0;
    sandbox.scrollY = Math.max(0, Math.round(top));
    scrollCalls.push(sandbox.scrollY);
  };
  return scrollCalls;
}

/**
 * 轻量重启沙箱：在 boot() 之前预置 localStorage（用于验证 LS.tabs 启动恢复与过滤）。
 */
function createRebootTabsHarness({ initialStorage, files }) {
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const storageMap = new Map(Object.entries(initialStorage || {}));
  const readCalls = [];

  class El {
    constructor(tag, id) {
      this.nodeType = 1;
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.id = id || '';
      this.parentNode = null;
      this.childNodes = [];
      this._classSet = new Set();
      this._attrs = new Map();
      if (this.id) this._attrs.set('id', this.id);
      this.dataset = {};
      this.style = { setProperty() {} };
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.disabled = false;
      this.options = [];
      this._text = '';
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
    get children() { return this.childNodes; }
    get textContent() { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text; }
    set textContent(v) { this.childNodes = []; this._text = String(v == null ? '' : v); }
    get innerHTML() { return this._text; }
    set innerHTML(v) { this.childNodes = []; this._text = String(v == null ? '' : v); }
    appendChild(ch) {
      if (!ch) return ch;
      if (ch.parentNode) ch.remove();
      ch.parentNode = this;
      this.childNodes.push(ch);
      return ch;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentNode = null;
    }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatchEvent(ev) { (this.listeners[ev.type] || []).forEach((fn) => fn(ev)); }
    setAttribute(k, v) {
      this._attrs.set(k, String(v));
      if (k === 'id') this.id = String(v);
      else if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(k) { return this._attrs.has(k); }
    removeAttribute(k) { this._attrs.delete(k); }
    cloneNode(deep) {
      const c = new El(this.tagName, this.id);
      c.className = this.className;
      c.dataset = Object.assign({}, this.dataset);
      if (deep) for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
      else if (this._text) c._text = this._text;
      return c;
    }
    closest() { return null; }
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
      const walk = (n) => {
        for (const ch of n.childNodes) {
          for (const p of parts) {
            if (p.startsWith('#') && ch.id === p.slice(1)) { out.push(ch); break; }
            if (p.startsWith('.') && ch._classSet.has(p.slice(1))) { out.push(ch); break; }
            if (/^[a-z0-9]+$/i.test(p) && ch.tagName === p.toUpperCase()) { out.push(ch); break; }
          }
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const body = new El('BODY');
  const ids = {
    content: new El('ARTICLE', 'content'),
    toc: new El('NAV', 'toc'),
    crumb: new El('SPAN', 'crumb'),
    toast: new El('DIV', 'toast'),
    progress: new El('DIV', 'progress'),
    continue: new El('DIV', 'continue'),
    tabbar: new El('NAV', 'tabbar'),
    'tabbar-list': new El('DIV', 'tabbar-list'),
    'btn-nav-back': new El('BUTTON', 'btn-nav-back'),
    'btn-nav-forward': new El('BUTTON', 'btn-nav-forward'),
    'btn-bilingual': new El('BUTTON', 'btn-bilingual'),
    'btn-read': new El('BUTTON', 'btn-read'),
    'right-panel': new El('ASIDE', 'right-panel'),
    'btn-right-panel': new El('BUTTON', 'btn-right-panel'),
    'onboarding-bar': new El('DIV', 'onboarding-bar'),
    lightbox: new El('DIV', 'lightbox'),
  };
  ids.tabbar.hidden = true;
  ids['onboarding-bar'].hidden = true;
  ids['right-panel'].hidden = true;
  ids.lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const ch = new El('DIV');
    ch.className = cls;
    ids.lightbox.appendChild(ch);
  });
  ids.lightbox.appendChild(new El('IMG', 'lb-img'));
  ids.progress.appendChild(new El('I'));
  ids.tabbar.appendChild(ids['tabbar-list']);
  Object.values(ids).forEach((el) => { if (!el.parentNode) body.appendChild(el); });

  const fallback = new Map();
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    URL,
    TextDecoder,
    Uint8Array,
    AbortController,
    performance: { now: () => Date.now() },
    CSS: { highlights: new Map() },
    Highlight: class MockHighlight { constructor(...r) { this.ranges = r; } },
    localStorage: {
      getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
      setItem(k, v) { storageMap.set(k, String(v)); },
      removeItem(k) { storageMap.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    history: { replaceState() {} },
    marked: { parse: richMarkedParse },
    DOMPurify: { sanitize: (h) => h },
    document: {
      readyState: 'complete',
      body,
      documentElement: { scrollHeight: 2000, clientHeight: 800, style: { setProperty() {} } },
      getElementById: (id) => ids[id] || null,
      querySelector: (sel) => {
        if (sel.startsWith('#') && ids[sel.slice(1)]) return ids[sel.slice(1)];
        const hit = body.querySelector(sel);
        if (hit) return hit;
        if (!fallback.has(sel)) fallback.set(sel, new El('DIV'));
        return fallback.get(sel);
      },
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      createElement: (t) => new El(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener() {},
    },
    fetch: async (url) => {
      const u = new URL(String(url), 'http://127.0.0.1:7788');
      if (u.pathname === '/api/config') {
        return { ok: true, status: 200, json: async () => ({ defaultRoot: ROOT_DIR, defaultFile: '' }) };
      }
      if (u.pathname === '/api/translate/status') {
        return { ok: true, status: 200, json: async () => ({ engine: { tts: { available: false } }, config: { service: 'bing', targetLang: 'zh-CN' } }) };
      }
      if (u.pathname === '/api/read') {
        const p = u.searchParams.get('path');
        readCalls.push(p);
        const rec = (files || {})[p];
        if (!rec) return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ path: p, text: rec.text, size: Buffer.byteLength(rec.text, 'utf8'), encoding: 'utf-8' }),
        };
      }
      if (u.pathname === '/api/annotations') {
        return { ok: true, status: 200, json: async () => ({ filePath: u.searchParams.get('path') || '', items: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  sandbox.window = sandbox;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 800;
  sandbox.scrollY = 0;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);
  return { sandbox, ids, body, readCalls };
}

/* ========================================================================== */
/* 1. HTML & CSS Contract                                                     */
/* ========================================================================== */

test('HTML & CSS contract: index.html exposes #tabbar/#btn-nav-*; style.css defines --chrome-top-h and tab styles', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  for (const snippet of [
    'id="tabbar"',
    'id="tabbar-list"',
    'id="btn-nav-back"',
    'id="btn-nav-forward"',
  ]) {
    assert.ok(html.includes(snippet), 'index.html missing ' + snippet);
  }

  const css = fs.readFileSync(STYLE_CSS_PATH, 'utf8');
  for (const token of ['--chrome-top-h', 'body.has-tabs', '.tab-item', '.tab-close']) {
    assert.ok(css.includes(token), 'style.css missing ' + token);
  }
});

/* ========================================================================== */
/* 2. Multi-Tabs Lifecycle, Snapshots, LRU Cache, Persistence & Interactions  */
/* ========================================================================== */

test('Multi-tabs deduplication: Windows paths D:\\Docs\\A.md and d:/docs/a.md share one tab', async () => {
  const h = createDomHarness({
    markedParse: richMarkedParse,
    files: {
      'D:\\Docs\\A.md': { text: '# Doc A\n\nAlpha paragraph.' },
      'D:\\Docs\\B.md': { text: '# Doc B\n\nBeta paragraph.' },
      'd:/docs/a.md': { text: '# Doc A\n\nAlpha paragraph.' },
    },
  });
  wireScrollTracking(h.sandbox);
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  const doc = h.sandbox.document;
  const tabbar = doc.getElementById('tabbar');
  const tabList = doc.getElementById('tabbar-list');

  assert.equal(tabbar.hidden, true);
  assert.equal(h.body.classList.contains('has-tabs'), false);

  await h.sandbox.__reader.openFile('D:\\Docs\\A.md');
  assert.equal(tabbar.hidden, false);
  assert.equal(h.body.classList.contains('has-tabs'), true);
  assert.equal(h.sandbox.__reader.tabs.state().tabs.length, 1);

  await h.sandbox.__reader.openFile('D:\\Docs\\B.md');
  assert.equal(h.sandbox.__reader.tabs.state().tabs.length, 2);
  assert.equal(h.sandbox.__reader.tabs.state().activeTab.path, 'D:\\Docs\\B.md');

  // Re-opening same Windows file with lowercased drive & forward slashes must reuse tab A
  await h.sandbox.__reader.openFile('d:/docs/a.md');
  const st = h.sandbox.__reader.tabs.state();
  assert.equal(st.tabs.length, 2, 'case-variant Windows path must deduplicate into existing tab');
  assert.equal(st.activeTabId, st.tabs[0].id);

  const tabEls = tabList.querySelectorAll('.tab-item');
  assert.equal(tabEls.length, 2);
  assert.equal(tabEls[0].classList.contains('active'), true);
  assert.equal(tabEls[0].getAttribute('aria-selected'), 'true');
  assert.equal(tabEls[1].classList.contains('active'), false);
  assert.equal(tabEls[1].getAttribute('aria-selected'), 'false');
});

test('Multi-tabs snapshot & LRU cache: captures/restores scrollRatio, bilingualMode, mediaTime; flushes companion note; reload() busts cache', async () => {
  const readCounts = new Map();
  const savedCompanionNotes = [];
  const docA = 'D:\\Docs\\A.md';
  const mediaB = 'D:\\Docs\\clip.mp4';

  const h = createDomHarness({
    markedParse: richMarkedParse,
    files: {
      [docA]: {
        text: '# Paper A\n\nSentence one describes local reading workflows clearly. Sentence two validates snapshot persistence.',
      },
    },
    translateMap: {
      'Sentence one describes local reading workflows clearly.': '第一句清晰描述本地阅读工作流。',
      'Sentence two validates snapshot persistence.': '第二句验证快照持久化。',
      'Paper A': '论文 A',
    },
    customFetch: async (u, init, jsonRes) => {
      if (u.pathname === '/api/read') {
        const p = u.searchParams.get('path');
        readCounts.set(p, (readCounts.get(p) || 0) + 1);
        return undefined; // fall through to default /api/read handler
      }
      if (u.pathname === '/api/companion/note' && (!init || init.method !== 'POST')) {
        return jsonRes(200, { mediaPath: u.searchParams.get('mediaPath'), text: '', mtime: 100 });
      }
      if (u.pathname === '/api/companion/note' && init && init.method === 'POST') {
        const payload = JSON.parse(init.body);
        savedCompanionNotes.push(payload);
        return jsonRes(200, { ok: true, mtime: 200 });
      }
      return undefined;
    },
  });
  wireScrollTracking(h.sandbox, 2800, 800); // maxScroll = 2000
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  // 1) Open Tab A, scroll to 1000 (ratio 0.5), enable bilingual dual mode
  await h.sandbox.__reader.openFile(docA);
  assert.equal(readCounts.get(docA), 1);
  h.sandbox.scrollY = 1000;
  h.sandbox.__reader.bilingual.setMode('dual');
  await waitForCondition(() => h.content.querySelectorAll('.bi-zh.filled').length >= 1);
  assert.equal(h.sandbox.__reader.bilingual.mode(), 'dual');

  // 2) Open Tab B (video), edit companion note (making it dirty), set mediaTime = 42.5
  await h.sandbox.__reader.openFile(mediaB);
  await waitForCondition(() => h.sandbox.document.getElementById('cn-textarea'));
  const noteTa = h.sandbox.document.getElementById('cn-textarea');
  noteTa.value = '[00:42] Important clip timestamp';
  noteTa.dispatchEvent({ type: 'input' });

  const video1 = h.content.querySelector('video');
  assert.ok(video1, 'video element must render for Tab B');
  video1.currentTime = 42.5;

  const tabsBeforeReturn = h.sandbox.__reader.tabs.state().tabs;
  assert.equal(tabsBeforeReturn.length, 2);
  const tabA = tabsBeforeReturn[0];
  const tabB = tabsBeforeReturn[1];
  assert.equal(tabA.scrollRatio, 0.5);
  assert.equal(tabA.bilingualMode, 'dual');

  // 3) Switch back from Tab B to Tab A -> flushes companion note, captures mediaTime, hits text LRU cache, restores scroll & bilingual
  await h.sandbox.__reader.tabs.activate(tabA.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docA && h.sandbox.__reader.ready);

  assert.equal(savedCompanionNotes.length, 1, 'tab switch must flush dirty companion note');
  assert.equal(savedCompanionNotes[0].mediaPath, mediaB);
  assert.equal(savedCompanionNotes[0].text, '[00:42] Important clip timestamp');

  const tabBAfter = h.sandbox.__reader.tabs.state().tabs.find((t) => t.id === tabB.id);
  assert.equal(tabBAfter.mediaTime, 42.5, 'outgoing media tab must snapshot mediaTime');

  assert.equal(readCounts.get(docA), 1, 'tab switch with fromTab:true must reuse text LRU cache');
  assert.equal(h.sandbox.scrollY, 1000, 'returning to Tab A must restore scrollRatio=0.5 -> scrollY=1000');
  assert.equal(h.sandbox.__reader.bilingual.mode(), 'dual', 'returning to Tab A must restore bilingualMode=dual');

  // 4) Switch back to Tab B -> restores video currentTime on loadedmetadata
  await h.sandbox.__reader.tabs.activate(tabB.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === mediaB && h.sandbox.__reader.ready);
  const video2 = h.content.querySelector('video');
  assert.ok(video2);
  video2.dispatchEvent({ type: 'loadedmetadata' });
  assert.equal(video2.currentTime, 42.5, 'returning to media tab must seek to snapshotted mediaTime');

  // 5) Switch to Tab A and call __reader.reload() -> invalidates LRU cache and re-fetches /api/read
  await h.sandbox.__reader.tabs.activate(tabA.id);
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docA && h.sandbox.__reader.ready);
  assert.equal(readCounts.get(docA), 1);

  await h.sandbox.__reader.reload();
  assert.equal(readCounts.get(docA), 2, '__reader.reload() must invalidate text LRU cache and re-fetch /api/read');
});

test('Multi-tabs persistence & boot restore: LS.tabs filters isWebLocal & __onboarding__/, reboot restores saved tabs', async () => {
  const doc1 = 'D:\\Docs\\One.md';
  const doc2 = 'D:\\Docs\\Two.md';
  const h = createDomHarness({
    markedParse: richMarkedParse,
    files: {
      [doc1]: { text: '# One\n\nFirst doc.' },
      [doc2]: { text: '# Two\n\nSecond doc.' },
    },
  });
  wireScrollTracking(h.sandbox);
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  await h.sandbox.__reader.openFile(doc1);
  await h.sandbox.__reader.openFile(doc2);

  // Open a browser local File (isWebLocal: true)
  const localBytes = new TextEncoder().encode('# Local\n\nTemporary local file.');
  await h.sandbox.__reader.openLocalFile({
    name: 'temp-local.md',
    size: localBytes.byteLength,
    arrayBuffer: async () => localBytes.buffer,
  });
  assert.equal(h.sandbox.__reader.tabs.state().tabs.length, 3, 'in-memory tabs include web-local tab');

  // Also open virtual onboarding doc (__onboarding__/welcome-guide.md)
  await h.sandbox.__reader.onboarding.open({ force: true });

  const rawSaved = h.sandbox.localStorage.getItem('media-reader/tabs');
  assert.ok(rawSaved, 'LS.tabs must be persisted');
  const persisted = JSON.parse(rawSaved);
  assert.equal(persisted.version, 1);
  assert.deepEqual(
    persisted.items.map((t) => t.path),
    [doc1, doc2],
    'LS.tabs must persist only disk tabs and filter out isWebLocal and __onboarding__/'
  );

  // Simulate reboot with polluted LS.tabs containing isWebLocal & __onboarding__/ entries
  const pollutedStorage = {
    'media-reader/onboarded': 'v1',
    'media-reader/tabs': JSON.stringify({
      version: 1,
      activePath: doc2,
      items: [
        { path: doc1, title: 'One.md', kind: 'markdown', scrollRatio: 0.25 },
        { path: 'ephemeral.md', title: 'ephemeral.md', kind: 'markdown', isWebLocal: true },
        { path: '__onboarding__/welcome-guide.md', title: 'Guide', kind: 'markdown' },
        { path: doc2, title: 'Two.md', kind: 'markdown', scrollRatio: 0.6 },
      ],
    }),
  };

  const reboot = createRebootTabsHarness({
    initialStorage: pollutedStorage,
    files: {
      [doc1]: { text: '# One\n\nFirst doc.' },
      [doc2]: { text: '# Two\n\nSecond doc.' },
    },
  });
  await waitForCondition(() => reboot.sandbox.__reader && reboot.sandbox.__reader.ready);

  const bootState = reboot.sandbox.__reader.tabs.state();
  assert.deepEqual(Array.from(bootState.tabs, (t) => t.path), [doc1, doc2]);
  assert.equal(bootState.activeTab.path, doc2);
  assert.equal(reboot.sandbox.__reader.state.currentFile, doc2);
  assert.equal(reboot.ids.tabbar.hidden, false);
  assert.equal(reboot.body.classList.contains('has-tabs'), true);
});

test('Multi-tabs shortcuts, drag reorder, middle-click close, reopenLastClosedTab, and closing last tab shows welcome', async () => {
  const f1 = 'D:\\Docs\\1.md';
  const f2 = 'D:\\Docs\\2.md';
  const f3 = 'D:\\Docs\\3.md';
  const h = createDomHarness({
    markedParse: richMarkedParse,
    files: {
      [f1]: { text: '# One\n\nDoc 1.' },
      [f2]: { text: '# Two\n\nDoc 2.' },
      [f3]: { text: '# Three\n\nDoc 3.' },
    },
  });
  wireScrollTracking(h.sandbox);
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  await h.sandbox.__reader.openFile(f1);
  await h.sandbox.__reader.openFile(f2);
  await h.sandbox.__reader.openFile(f3);

  const curPaths = () => Array.from(h.sandbox.__reader.tabs.state().tabs, (t) => t.path);
  const activePath = () => {
    const a = h.sandbox.__reader.tabs.state().activeTab;
    return a ? a.path : '';
  };

  assert.deepEqual(curPaths(), [f1, f2, f3]);
  assert.equal(activePath(), f3);

  // Ctrl+Tab cycles forward (3 -> 1)
  h.dispatchDocEvent('keydown', { key: 'Tab', ctrlKey: true });
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === f1 && h.sandbox.__reader.ready);
  assert.equal(activePath(), f1);

  // Ctrl+Shift+Tab cycles backward (1 -> 3)
  h.dispatchDocEvent('keydown', { key: 'Tab', ctrlKey: true, shiftKey: true });
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === f3 && h.sandbox.__reader.ready);
  assert.equal(activePath(), f3);

  // Ctrl+1, Ctrl+2, Ctrl+9 (last tab)
  h.dispatchDocEvent('keydown', { key: '1', ctrlKey: true });
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === f1 && h.sandbox.__reader.ready);
  assert.equal(activePath(), f1);

  h.dispatchDocEvent('keydown', { key: '2', ctrlKey: true });
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === f2 && h.sandbox.__reader.ready);
  assert.equal(activePath(), f2);

  h.dispatchDocEvent('keydown', { key: '9', ctrlKey: true });
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === f3 && h.sandbox.__reader.ready);
  assert.equal(activePath(), f3);

  // Reorder via API (reorderTab) and via DOM drag events
  const tList1 = h.sandbox.__reader.tabs.state().tabs;
  assert.equal(h.sandbox.__reader.tabs.reorder(tList1[2].id, tList1[0].id), true);
  assert.deepEqual(curPaths(), [f3, f1, f2]);

  const tabListEl = h.sandbox.document.getElementById('tabbar-list');
  const domTabs = tabListEl.querySelectorAll('.tab-item');
  assert.equal(domTabs.length, 3);
  let draggedData = '';
  const dt = {
    setData: (_, v) => { draggedData = v; },
    getData: () => draggedData,
  };
  // Drag index 2 (f2) onto index 0 (f3) -> [f2, f3, f1]
  domTabs[2].dispatchEvent({ type: 'dragstart', dataTransfer: dt, stopPropagation() {} });
  domTabs[0].dispatchEvent({ type: 'dragover', dataTransfer: dt, preventDefault() {}, stopPropagation() {} });
  domTabs[0].dispatchEvent({ type: 'drop', dataTransfer: dt, preventDefault() {}, stopPropagation() {} });
  domTabs[2].dispatchEvent({ type: 'dragend', stopPropagation() {} });
  assert.deepEqual(curPaths(), [f2, f3, f1]);

  // Middle-click close on inactive tab (index 2: f1)
  const domTabsAfterDrag = tabListEl.querySelectorAll('.tab-item');
  let midDownPrevented = false;
  let midAuxPrevented = false;
  domTabsAfterDrag[2].dispatchEvent({
    type: 'mousedown',
    button: 1,
    preventDefault() { midDownPrevented = true; },
    stopPropagation() {},
  });
  domTabsAfterDrag[2].dispatchEvent({
    type: 'auxclick',
    button: 1,
    preventDefault() { midAuxPrevented = true; },
    stopPropagation() {},
  });
  assert.equal(midDownPrevented, true);
  assert.equal(midAuxPrevented, true);
  assert.deepEqual(curPaths(), [f2, f3]);

  // Close active tab (f3) via Ctrl+W -> activates neighbor (f2)
  assert.equal(activePath(), f3);
  h.dispatchDocEvent('keydown', { key: 'w', ctrlKey: true });
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === f2 && h.sandbox.__reader.ready);
  assert.deepEqual(curPaths(), [f2]);
  assert.equal(activePath(), f2);

  // Reopen last closed tab (f3) via Ctrl+Shift+T
  h.dispatchDocEvent('keydown', { key: 'T', ctrlKey: true, shiftKey: true });
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === f3 && h.sandbox.__reader.ready);
  assert.deepEqual(curPaths(), [f2, f3]);
  assert.equal(activePath(), f3);

  // Close remaining tabs down to 0 -> showWelcome() & hides #tabbar
  h.sandbox.__reader.tabs.close();
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === f2 && h.sandbox.__reader.ready);
  h.sandbox.__reader.tabs.close();

  const tabbar = h.sandbox.document.getElementById('tabbar');
  assert.equal(h.sandbox.__reader.tabs.state().tabs.length, 0);
  assert.equal(tabbar.hidden, true, 'closing last tab must hide #tabbar');
  assert.equal(h.body.classList.contains('has-tabs'), false, 'closing last tab must clear body.has-tabs');
  assert.equal(h.sandbox.__reader.state.currentFile, '');
  assert.ok(h.content.querySelector('.welcome'), 'closing last tab must render welcome view');
});

/* ========================================================================== */
/* 3. Jump History Stack: Triggers, Deduplication & Navigation Controls       */
/* ========================================================================== */

test('Jump history triggers & dedup: TOC, #anchor, .internal-link, annotation outline, find large scroll, and PDF flow goToPage', async () => {
  const guidePath = 'D:\\Docs\\Guide.md';
  const otherPath = 'D:\\Docs\\Other.md';
  const pdfPath = 'D:\\Docs\\paper.pdf';

  const h = createDomHarness({
    markedParse: richMarkedParse,
    fastTimers: true,
    files: {
      [guidePath]: {
        text: [
          '# Intro',
          '',
          'Opening paragraph with highlightable key phrase and [Jump to B](#section-b) plus [Open Other](Other.md).',
          '',
          '## Section A',
          '',
          'Middle section discussing architecture details.',
          '',
          '## Section B',
          '',
          'Deep section containing unique targetneedle token for find scroll test.',
        ].join('\n'),
      },
      [otherPath]: {
        text: '# Other Doc\n\nDestination document.',
      },
    },
    customFetch: async (u, init, jsonRes) => {
      if (u.pathname === '/api/annotations' && (!init || init.method !== 'POST')) {
        return jsonRes(200, { filePath: u.searchParams.get('path') || '', items: [] });
      }
      if (u.pathname === '/api/annotations' && init && init.method === 'POST') {
        return jsonRes(200, { ok: true, count: 1 });
      }
      if (u.pathname === '/api/pdf-translate/current') {
        return jsonRes(200, { job: null, output: null });
      }
      if (u.pathname === '/api/pdf-pages') {
        return jsonRes(200, {
          path: u.searchParams.get('path'),
          pageCount: 3,
          lang: 'en',
          mtime: 1,
          pages: [
            { page: 1, blocks: [{ id: 'p1b1', kind: 'p', text: 'Page one introduction text.' }] },
            { page: 2, blocks: [{ id: 'p2b1', kind: 'p', text: 'Page two methodology text.' }] },
            { page: 3, blocks: [{ id: 'p3b1', kind: 'p', text: 'Page three conclusion text.' }] },
          ],
        });
      }
      return undefined;
    },
  });

  wireScrollTracking(h.sandbox, 4000, 800);
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);
  await h.sandbox.__reader.openFile(guidePath);
  h.sandbox.__reader.jumpHistory.clear();

  const jh = h.sandbox.__reader.jumpHistory;
  const doc = h.sandbox.document;

  // 1) TOC link click pushes jump point
  h.sandbox.scrollY = 0;
  const tocLinks = h.toc.querySelectorAll('a');
  assert.ok(tocLinks.length >= 3, 'TOC must contain heading links');
  tocLinks[1].click();
  assert.equal(jh.state().backCount, 1);
  assert.equal(jh.state().backStack[0].scrollY, 0);

  // 2) Nearby scroll deduplication (< 120px within 2000ms is ignored; >= 120px is recorded)
  h.sandbox.scrollY = 60;
  assert.equal(jh.push('nearby-dup'), false, 'nearby scroll within 120px must be deduplicated');
  assert.equal(jh.state().backCount, 1);

  h.sandbox.scrollY = 300;
  assert.equal(jh.push('far-enough'), true, 'scroll >= 120px away must push new jump point');
  assert.equal(jh.state().backCount, 2);

  // 3) #anchor link click pushes jump point
  h.sandbox.scrollY = 520;
  const anchorLink = h.content.querySelector('a[href="#section-b"]');
  assert.ok(anchorLink, 'in-doc #anchor link must exist');
  anchorLink.click();
  assert.equal(jh.state().backCount, 3);
  assert.equal(jh.state().backStack[2].scrollY, 520);

  // 4) Annotation outline jump pushes jump point
  const p1 = h.content.querySelectorAll('p')[0];
  const p1Text = p1.firstChild;
  const sub = 'highlightable key phrase';
  const subIdx = p1Text.nodeValue.indexOf(sub);
  assert.ok(subIdx >= 0);
  const annoRange = doc.createRange();
  annoRange.setStart(p1Text, subIdx);
  annoRange.setEnd(p1Text, subIdx + sub.length);
  annoRange._rect = { left: 20, top: 120, right: 180, bottom: 140, width: 160, height: 20 };
  h.sandbox.getSelection = () => ({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => annoRange,
    toString: () => sub,
    removeAllRanges() {
      h.sandbox.getSelection = () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' });
    },
  });
  h.content.dispatchEvent({ type: 'mouseup', target: p1 });
  h.selectionBar.querySelector('[data-anno-color="anno-yellow"]').click();
  await waitForCondition(() => h.rightPanel.querySelector('.ao-item'));

  h.sandbox.scrollY = 900;
  h.rightPanel.querySelector('.ao-item').click();
  assert.equal(jh.state().backCount, 4);
  assert.equal(jh.state().backStack[3].label, '批注跳转');
  assert.equal(jh.state().backStack[3].scrollY, 900);

  // 5) Find large scroll jump pushes jump point; small scroll jump does not
  const origCreateRange = doc.createRange;
  let mockFindRectTop = 1200;
  doc.createRange = () => {
    const r = origCreateRange();
    r.getBoundingClientRect = () => ({ top: mockFindRectTop, bottom: mockFindRectTop + 20, left: 10, right: 80, width: 70, height: 20 });
    return r;
  };
  try {
    // Large scroll: scrollY=1200, rect.top=1200 -> top=2120, |2120-1200|=920 > 400 (0.5 * 800)
    h.sandbox.scrollY = 1200;
    h.findInput.value = 'targetneedle';
    h.dispatchDocEvent('keydown', { key: 'f', ctrlKey: true });
    assert.equal(jh.state().backCount, 5, 'large find scroll jump must push jump point');
    assert.equal(jh.state().backStack[4].label, '文档查找');

    // Small scroll: rect.top=300 -> |top - scrollY| = 20 <= 400 -> must NOT push
    mockFindRectTop = 300;
    h.sandbox.scrollY = 2120;
    h.dispatchDocEvent('keydown', { key: 'f', ctrlKey: true });
    assert.equal(jh.state().backCount, 5, 'small find scroll must not push jump point');
  } finally {
    doc.createRange = origCreateRange;
  }

  // 6) .internal-link cross-file click pushes ONE jump point (deduped with openFile) and opens target doc
  h.sandbox.scrollY = 1500;
  const internalLink = h.content.querySelector('a.internal-link');
  assert.ok(internalLink, '.internal-link must exist');
  internalLink.click();
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === otherPath && h.sandbox.__reader.ready);
  assert.equal(jh.state().backCount, 6);
  assert.equal(jh.state().backStack[5].filePath, guidePath);
  assert.equal(jh.state().backStack[5].scrollY, 1500);

  // 7) PDF flow goToPage pushes jump points & navigates back/forward across pages
  await h.sandbox.__reader.openFile(pdfPath);
  await waitForCondition(() => h.sandbox.__reader.pdfFlow());
  const flow = h.sandbox.__reader.pdfFlow();
  await flow.toggle(true);
  assert.equal(flow.active, true);
  assert.equal(flow.currentPage(), 1);

  jh.clear();
  flow.goToPage(2);
  assert.equal(flow.currentPage(), 2);
  assert.equal(jh.state().backCount, 1);
  assert.equal(jh.state().backStack[0].pdfFlowActive, true);
  assert.equal(jh.state().backStack[0].pdfFlowPage, 1);

  flow.goToPage(3);
  assert.equal(flow.currentPage(), 3);
  assert.equal(jh.state().backCount, 2);
  assert.equal(jh.state().backStack[1].pdfFlowPage, 2);

  await jh.back();
  assert.equal(flow.currentPage(), 2);
  assert.equal(jh.state().backCount, 1);
  assert.equal(jh.state().forwardCount, 1);

  await jh.back();
  assert.equal(flow.currentPage(), 1);
  assert.equal(jh.state().backCount, 0);
  assert.equal(jh.state().forwardCount, 2);

  await jh.forward();
  assert.equal(flow.currentPage(), 2);
  assert.equal(jh.state().backCount, 1);
  assert.equal(jh.state().forwardCount, 1);
});

test('Jump history navigation: Alt+Left/Right, mouse buttons 3/4, and #btn-nav-back/#btn-nav-forward work within & across docs without duplicate pushes', async () => {
  const docA = 'D:\\Docs\\Alpha.md';
  const docB = 'D:\\Docs\\Beta.md';

  const h = createDomHarness({
    markedParse: richMarkedParse,
    files: {
      [docA]: { text: '# Alpha\n\nGo to [Beta](Beta.md).' },
      [docB]: { text: '# Beta\n\nSecond document.' },
    },
  });
  wireScrollTracking(h.sandbox, 3200, 800); // maxScroll = 2400
  await waitForCondition(() => h.sandbox.__reader && h.sandbox.__reader.ready);

  const doc = h.sandbox.document;
  const backBtn = doc.getElementById('btn-nav-back');
  const fwdBtn = doc.getElementById('btn-nav-forward');
  const jh = h.sandbox.__reader.jumpHistory;

  await h.sandbox.__reader.openFile(docA);
  jh.clear();
  assert.equal(backBtn.disabled, true);
  assert.equal(fwdBtn.disabled, true);
  assert.equal(backBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(fwdBtn.getAttribute('aria-disabled'), 'true');

  // Seed two in-document jump points in Alpha.md: 480 (0.2) -> 1200 (0.5) -> current 1920 (0.8)
  h.sandbox.scrollY = 480;
  assert.equal(jh.push('Alpha-480'), true);
  h.sandbox.scrollY = 1200;
  assert.equal(jh.push('Alpha-1200'), true);
  h.sandbox.scrollY = 1920;

  assert.equal(backBtn.disabled, false);
  assert.equal(backBtn.getAttribute('aria-disabled'), 'false');
  assert.equal(fwdBtn.disabled, true);
  assert.equal(jh.state().backCount, 2);
  assert.equal(jh.state().forwardCount, 0);

  // 1) #btn-nav-back click -> 1200
  backBtn.click();
  await waitForCondition(() => h.sandbox.scrollY === 1200);
  assert.equal(jh.state().backCount, 1);
  assert.equal(jh.state().forwardCount, 1);
  assert.equal(fwdBtn.disabled, false);
  assert.equal(fwdBtn.getAttribute('aria-disabled'), 'false');

  // 2) Alt+ArrowLeft -> 480
  h.dispatchDocEvent('keydown', { key: 'ArrowLeft', altKey: true });
  await waitForCondition(() => h.sandbox.scrollY === 480);
  assert.equal(jh.state().backCount, 0);
  assert.equal(jh.state().forwardCount, 2);
  assert.equal(backBtn.disabled, true);

  // 3) Alt+ArrowRight -> 1200
  h.dispatchDocEvent('keydown', { key: 'ArrowRight', altKey: true });
  await waitForCondition(() => h.sandbox.scrollY === 1200);
  assert.equal(jh.state().backCount, 1);
  assert.equal(jh.state().forwardCount, 1);

  // 4) Mouse side button 4 (forward) -> 1920
  h.dispatchWinEvent('mouseup', { button: 4 });
  await waitForCondition(() => h.sandbox.scrollY === 1920);
  assert.equal(jh.state().backCount, 2);
  assert.equal(jh.state().forwardCount, 0);

  // 5) Mouse side button 3 (back) -> 1200
  h.dispatchWinEvent('mouseup', { button: 3 });
  await waitForCondition(() => h.sandbox.scrollY === 1200);
  assert.equal(jh.state().backCount, 1);
  assert.equal(jh.state().forwardCount, 1);

  // 6) Cross-document jump via .internal-link from Alpha@1200 -> Beta
  const linkToBeta = h.content.querySelector('a.internal-link');
  assert.ok(linkToBeta);
  linkToBeta.click();
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docB && h.sandbox.__reader.ready);
  assert.equal(jh.state().backCount, 2, 'backStack holds Alpha-480 and Alpha@1200');
  assert.equal(jh.state().forwardCount, 0, 'new jump clears forwardStack');

  // Scroll inside Beta to 960 (ratio 0.4), then navigate back across docs via Alt+ArrowLeft
  h.sandbox.scrollY = 960;
  h.dispatchDocEvent('keydown', { key: 'ArrowLeft', altKey: true });
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docA && h.sandbox.__reader.ready);

  assert.equal(h.sandbox.scrollY, 1200, 'cross-doc back must restore Alpha scroll position');
  assert.equal(jh.state().backCount, 1, 'cross-doc back must NOT push duplicate entry during navigation');
  assert.equal(jh.state().forwardCount, 1);
  assert.equal(jh.state().forwardStack[0].filePath, docB);
  assert.equal(jh.state().forwardStack[0].scrollY, 960);

  // Navigate forward across docs via #btn-nav-forward click -> back to Beta@960 with zero duplicates
  fwdBtn.click();
  await waitForCondition(() => h.sandbox.__reader.state.currentFile === docB && h.sandbox.__reader.ready);
  assert.equal(h.sandbox.scrollY, 960, 'cross-doc forward must restore Beta scroll position');
  assert.equal(jh.state().backCount, 2, 'cross-doc forward must NOT push duplicate entry during navigation');
  assert.equal(jh.state().forwardCount, 0);
  assert.equal(fwdBtn.disabled, true);
});
