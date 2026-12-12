'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { withServerHarness } = require('./helpers/install_harness');

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) {}
        resolve({ status: res.statusCode, body, json });
      });
    });
    req.on('error', reject);
  });
}

function loadSubtitlesModule(mockEnv = {}) {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'features', 'subtitles.js'), 'utf8')
    .replace(/import\s+\{[^}]*\}\s+from\s+['"][^'"]+['"];\s*/g, '')
    .replace(/export\s+(async\s+)?function\s+/g, '$1function ');

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    $: mockEnv.$ || (() => null),
    escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    baseName: (p) => String(p || '').split(/[\\/]/).pop() || '',
    api: mockEnv.api || (async () => ({ tracks: [] })),
    window: mockEnv.window || { getSelection: () => ({ isCollapsed: true, toString: () => '' }) },
    document: mockEnv.document || {},
    navigator: mockEnv.navigator || {},
    MediaMetadata: mockEnv.MediaMetadata || function MediaMetadata(init) { Object.assign(this, init); },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    src + '\n;this.__exports = { parseTimestampToSec, formatCueTime, cleanSubtitleText, parseSubtitles, findActiveCueIndex, mountSubtitlesForMedia, teardownSubtitles };',
    sandbox
  );
  return sandbox.__exports;
}

test('Batch 1: parseSubtitles handles BOM, SRT/VTT, bilingual lines, and neutralizes ASS/HTML XSS', () => {
  const mod = loadSubtitlesModule();
  const srt = '\uFEFF1\r\n00:00:01,500 --> 00:00:04,250\r\n{\\an8}<b>Hello</b> <script>alert(1)</script>world\r\n你好世界\r\n\r\n2\r\n00:01:05,000 --> 00:01:08,500\r\n<img src=x onerror=alert(2)>Second line\r\n';
  const cues = mod.parseSubtitles(srt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.5);
  assert.equal(cues[0].end, 4.25);
  assert.deepEqual(Array.from(cues[0].lines), ['Hello world', '你好世界']);
  assert.equal(cues[0].text.includes('<script>'), false);
  assert.equal(cues[1].start, 65);
  assert.equal(cues[1].text, 'Second line');

  const vtt = 'WEBVTT\n\nNOTE ignore this comment\n\nSTYLE\n::cue { color: red; }\n\n00:02.500 --> 00:05.000 align:start\nLine A\n';
  const vttCues = mod.parseSubtitles(vtt);
  assert.equal(vttCues.length, 1);
  assert.equal(vttCues[0].start, 2.5);
  assert.equal(vttCues[0].end, 5);
  assert.equal(vttCues[0].text, 'Line A');
});

test('Batch 1: findActiveCueIndex binary search handles boundaries and gaps', () => {
  const mod = loadSubtitlesModule();
  const cues = [
    { start: 1, end: 3, text: 'a', lines: ['a'] },
    { start: 5, end: 8, text: 'b', lines: ['b'] },
    { start: 10, end: 12, text: 'c', lines: ['c'] },
  ];
  assert.equal(mod.findActiveCueIndex(cues, 0.5), -1);
  assert.equal(mod.findActiveCueIndex(cues, 1.0), 0);
  assert.equal(mod.findActiveCueIndex(cues, 4.0), -1);
  assert.equal(mod.findActiveCueIndex(cues, 6.5), 1);
  assert.equal(mod.findActiveCueIndex(cues, 12.0), 2);
  assert.equal(mod.findActiveCueIndex(cues, 15.0), -1);
});

test('Batch 1: GET /api/subtitles requires auth, discovers sibling tracks, and ignores unrelated files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-sub-'));
  const mediaPath = path.join(tmpDir, 'lecture01.mp4');
  fs.writeFileSync(mediaPath, 'fake-mp4');
  fs.writeFileSync(path.join(tmpDir, 'lecture01.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHello\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'lecture01.zh-CN.vtt'), 'WEBVTT\n\n00:01.000 --> 00:02.000\n你好\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'other.srt'), '1\n00:00:01,000 --> 00:00:02,000\nOther\n', 'utf8');

  try {
    await withServerHarness({}, async ({ port, token }) => {
      const unauth = await httpGet(`http://127.0.0.1:${port}/api/subtitles?path=${encodeURIComponent(mediaPath)}`);
      assert.equal(unauth.status, 401);

      const ok = await httpGet(
        `http://127.0.0.1:${port}/api/subtitles?path=${encodeURIComponent(mediaPath)}`,
        { 'X-Reader-Token': token }
      );
      assert.equal(ok.status, 200);
      assert.equal(ok.json.tracks.length, 2);
      assert.deepEqual(ok.json.tracks.map((tr) => tr.name), ['lecture01.srt', 'lecture01.zh-CN.vtt']);
      assert.equal(ok.json.tracks[1].lang, 'zh-CN');

      const bad = await httpGet(`http://127.0.0.1:${port}/api/subtitles`, { 'X-Reader-Token': token });
      assert.equal(bad.status, 400);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Batch 1: mountSubtitlesForMedia guards selection-vs-seek, quotes to note, and cleans up MediaSession on teardown', async () => {
  const listeners = new Map();
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      id: '',
      dataset: {},
      children: [],
      parentNode: null,
      _html: '',
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      set innerHTML(v) { this._html = String(v); },
      get innerHTML() { return this._html; },
      appendChild(child) {
        if (child && child._frag) {
          for (const c of child.children) this.appendChild(c);
          return child;
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const i = this.children.indexOf(child);
        if (i >= 0) this.children.splice(i, 1);
        child.parentNode = null;
      },
      addEventListener(ev, fn) {
        if (!listeners.has(this)) listeners.set(this, new Map());
        const m = listeners.get(this);
        if (!m.has(ev)) m.set(ev, new Set());
        m.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        const m = listeners.get(this);
        if (m && m.has(ev)) m.get(ev).delete(fn);
      },
      querySelector(sel) {
        if (sel === 'video, audio') return videoEl;
        if (sel === '#sub-track-select') return selectEl;
        if (sel === '#sub-list') return listEl;
        if (sel === '#sub-local-input') return localInput;
        return null;
      },
      closest(sel) {
        if (sel === '.sub-cue' && this.className.includes('sub-cue')) return this;
        if (sel === '.sub-quote-btn' && this.className.includes('sub-quote-btn')) return this;
        return this.parentNode && typeof this.parentNode.closest === 'function' ? this.parentNode.closest(sel) : null;
      },
    };
    return el;
  };

  const videoEl = Object.assign(makeEl('video'), { currentTime: 0, duration: 120, play() {}, pause() {} });
  const selectEl = makeEl('select');
  const listEl = makeEl('div');
  const localInput = makeEl('input');
  const contentEl = makeEl('div');

  const msActions = new Map();
  let selectionCollapsed = true;
  const quotes = [];

  const mod = loadSubtitlesModule({
    $: (s) => (s === '#content' ? contentEl : null),
    api: async () => ({
      tracks: [{ name: 'demo.srt', lang: 'en', ext: 'srt', text: '1\n00:00:05,000 --> 00:00:10,000\nQuantum physics\n' }],
    }),
    window: {
      getSelection: () => ({ isCollapsed: selectionCollapsed, toString: () => (selectionCollapsed ? '' : 'Quantum') }),
    },
    document: {
      createElement: (tag) => makeEl(tag),
      createDocumentFragment: () => ({ _frag: true, children: [], appendChild(c) { this.children.push(c); } }),
    },
    navigator: {
      mediaSession: {
        metadata: null,
        setActionHandler(name, fn) { msActions.set(name, fn); },
      },
    },
  });

  await mod.mountSubtitlesForMedia({ filePath: '/tmp/demo.mp4', kind: 'video', isLocal: false }, {
    onQuote: (line) => quotes.push(line),
  });

  assert.equal(listEl.children.length, 1);
  assert.equal(typeof msActions.get('play'), 'function');

  // Non-collapsed selection must NOT seek
  const row = listEl.children[0];
  selectionCollapsed = false;
  for (const fn of listeners.get(listEl).get('click')) fn({ target: row, stopPropagation() {} });
  assert.equal(videoEl.currentTime, 0);

  // Collapsed click DOES seek to cue.start (5s)
  selectionCollapsed = true;
  for (const fn of listeners.get(listEl).get('click')) fn({ target: row, stopPropagation() {} });
  assert.equal(videoEl.currentTime, 5);

  // Quote button inserts formatted timestamp + text
  const qBtn = Object.assign(makeEl('button'), { className: 'sub-quote-btn', parentNode: row });
  for (const fn of listeners.get(listEl).get('click')) fn({ target: qBtn, stopPropagation() {} });
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0], '[00:05] Quantum physics');

  // Teardown clears listeners and MediaSession handlers
  mod.teardownSubtitles();
  assert.equal(listeners.get(videoEl).get('timeupdate').size, 0);
  assert.equal(msActions.get('play'), null);
});
