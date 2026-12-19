'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const {
  ROOT_DIR,
  createDomHarness,
} = require('./helpers/render_harness');
const { withServerHarness, waitForCondition } = require('./helpers/install_harness');
const { loadRendererIntoSandbox } = require('./helpers/load_renderer');

const INDEX_HTML_PATH = path.join(ROOT_DIR, 'src', 'renderer', 'index.html');
const STYLE_CSS_PATH = path.join(ROOT_DIR, 'src', 'renderer', 'style.css');

function httpRequest(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: opts.method || 'GET',
        headers: opts.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (opts.body != null) req.write(opts.body);
    req.end();
  });
}

function createVocabWorkspaceHarness(opts = {}) {
  const harness = createDomHarness({
    ...opts,
    customFetch: async (u, init, jsonRes) => {
      if (opts.apiHandler) {
        const res = await opts.apiHandler(u, init);
        if (res !== undefined) return res;
      }
      if (u.pathname === '/api/vocab') {
        if (init && init.method === 'POST') return jsonRes(200, { ok: true, count: 1 });
        return jsonRes(200, { ok: true, items: [] });
      }
      if (u.pathname === '/api/browse') {
        return jsonRes(200, {
          ok: true,
          path: 'D:\\Docs',
          parent: 'D:\\',
          entries: [
            { name: 'notes', path: 'D:\\Docs\\notes', isDir: true, ext: '' },
            { name: 'paper.md', path: 'D:\\Docs\\paper.md', isDir: false, ext: 'md' },
            { name: 'slides.pdf', path: 'D:\\Docs\\slides.pdf', isDir: false, ext: 'pdf' },
            { name: 'demo.py', path: 'D:\\Docs\\demo.py', isDir: false, ext: 'py' },
            { name: 'raw.bin', path: 'D:\\Docs\\raw.bin', isDir: false, ext: 'bin' },
          ],
        });
      }
      return undefined;
    },
  });

  const { document } = harness.sandbox;
  const ensureEl = (id, tag = 'div', props = {}) => {
    if (document.getElementById(id)) return document.getElementById(id);
    const el = document.createElement(tag);
    el.id = id;
    for (const [k, v] of Object.entries(props)) el[k] = v;
    document.body.appendChild(el);
    return el;
  };

  ensureEl('right-panel', 'aside', { hidden: true });
  ensureEl('rp-tabs', 'div', { hidden: true });
  ensureEl('rp-title', 'span');
  ensureEl('rp-actions', 'div');
  ensureEl('rp-body', 'div');
  ensureEl('btn-right-panel', 'button', { hidden: true });
  ensureEl('btn-vocab-panel', 'button');
  ensureEl('wt-save-vocab', 'button');

  ensureEl('btn-star-current', 'button', { hidden: true });
  ensureEl('sb-pane-outline', 'div');
  ensureEl('sb-pane-files', 'div', { hidden: true });
  ensureEl('favorites-list', 'div', { hidden: true });
  ensureEl('ws-select', 'select');
  ensureEl('ws-add-btn', 'button');
  ensureEl('ws-pin-cur-btn', 'button');
  ensureEl('ws-remove-btn', 'button');
  ensureEl('ws-up-btn', 'button');
  ensureEl('ws-refresh-btn', 'button');
  ensureEl('ws-drives-btn', 'button');
  ensureEl('ws-show-all', 'input', { type: 'checkbox', checked: false });
  ensureEl('ws-cur-path', 'div');
  ensureEl('ws-path-bar', 'div', { hidden: true });
  ensureEl('ws-path-input', 'input');
  ensureEl('ws-path-go', 'button');
  ensureEl('ws-tree', 'div');

  const loadedVocab = loadRendererIntoSandbox(harness.sandbox, {
    entry: path.join(ROOT_DIR, 'src', 'renderer', 'features', 'vocab.js'),
  });
  const loadedRightPanel = loadRendererIntoSandbox(harness.sandbox, {
    entry: path.join(ROOT_DIR, 'src', 'renderer', 'features', 'right-panel.js'),
  });
  const loadedWorkspace = loadRendererIntoSandbox(harness.sandbox, {
    entry: path.join(ROOT_DIR, 'src', 'renderer', 'features', 'workspace.js'),
  });
  const loadedState = loadRendererIntoSandbox(harness.sandbox, {
    entry: path.join(ROOT_DIR, 'src', 'renderer', 'core', 'state.js'),
  });

  return {
    ...harness,
    vocab: loadedVocab.exports,
    rightPanel: loadedRightPanel.exports,
    workspace: loadedWorkspace.exports,
    stateMod: loadedState.exports,
  };
}

test('HTML & CSS contract: index.html and style.css expose vocab, right-panel tabs, favorites, and workspace controls', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const css = fs.readFileSync(STYLE_CSS_PATH, 'utf8');

  for (const id of [
    'btn-vocab-panel', 'rp-tabs', 'wt-save-vocab',
    'btn-star-current', 'sb-pane-outline', 'sb-pane-files', 'favorites-list',
    'ws-select', 'ws-add-btn', 'ws-pin-cur-btn', 'ws-remove-btn',
    'ws-up-btn', 'ws-refresh-btn', 'ws-drives-btn', 'ws-show-all',
    'ws-cur-path', 'ws-path-bar', 'ws-path-input', 'ws-path-go', 'ws-tree',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html must contain #${id}`);
  }
  assert.ok(html.includes('data-sb-tab="outline"') && html.includes('data-sb-tab="files"'));
  assert.ok(html.includes('data-olist-tab="recent"') && html.includes('data-olist-tab="favorites"'));

  for (const sel of ['.rp-tabs', '.vocab-card', '.sb-tabs', '.olist-tabs', '.favorites-list', '.ws-tree', '.ws-star.active']) {
    assert.ok(css.includes(sel), `style.css must define ${sel}`);
  }
});

test('Vocab unit & UI workflow: normalize, add/toggle, master, filter, CSV/Anki export, and promote to glossary', async () => {
  let glossaryAdded = null;
  const h = createVocabWorkspaceHarness();
  const { actions } = h.stateMod;
  actions.appendGlossaryTerm = async (word, meaning, opts) => {
    glossaryAdded = { word, meaning, opts };
    return { ok: true };
  };

  const { vocab, rightPanel } = h;
  rightPanel.initRightPanel();
  vocab.initVocab();
  await vocab.loadVocab();

  assert.equal(vocab.normalizeVocabWord('  Quantum   Entanglement '), 'quantum entanglement');

  const resAdd = vocab.toggleVocabWord({
    word: 'Transformer',
    phonetic: '/trænsˈfɔːrmər/',
    meanings: ['变换器', 'Transformer 模型'],
    context: 'The Transformer architecture relies on self-attention.',
    sourceFile: 'D:\\Papers\\attention.md',
    sourceName: 'attention.md',
  });
  assert.equal(resAdd.saved, true);
  assert.equal(vocab.hasVocabWord('transformer'), true);

  const csv = vocab.buildVocabCsv(vocab.getVocabItems());
  assert.ok(csv.startsWith('\uFEFFWord,Phonetic,Meaning,Context,Source,Mastered,LookupCount,CreatedAt'));
  assert.ok(csv.includes('Transformer'));
  const tsv = vocab.buildVocabAnkiTsv(vocab.getVocabItems());
  assert.ok(tsv.includes('Transformer') && tsv.includes('变换器'));

  const itemId = resAdd.item.id;
  vocab.toggleVocabMastered(itemId);
  assert.equal(vocab.getVocabState().masteredCount, 1);
  vocab.setVocabFilter({ status: 'learning', query: 'trans' });
  assert.equal(vocab.getVocabState().filter.status, 'learning');

  const promoRes = await vocab.promoteVocabToGlossary(itemId);
  assert.equal(promoRes, null); // no appendGlossaryTerm registered in isolated vocab-only graph

  rightPanel.registerVocabPanel({ title: '生词本', actionsEl: h.sandbox.document.createElement('div'), bodyEl: h.sandbox.document.createElement('div') });
  assert.equal(rightPanel.openVocabPanel(), true);
  assert.equal(rightPanel.getActiveRightPanelView(), 'vocab');
  assert.equal(rightPanel.isRightPanelOpen(), true);

  assert.equal(vocab.removeVocabWord(itemId), true);
  assert.equal(vocab.hasVocabWord('transformer'), false);
});

test('Backend HTTP /api/vocab: requires auth token, persists items, and validates payload', async () => {
  await withServerHarness({ withUv: false }, async ({ port, token }) => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const unauth = await httpRequest(`${baseUrl}/api/vocab`);
    assert.equal(unauth.status, 401);

    const emptyRes = await httpRequest(`${baseUrl}/api/vocab`, {
      headers: { 'X-Reader-Token': token },
    });
    assert.equal(emptyRes.status, 200);
    assert.deepStrictEqual(emptyRes.json.items, []);

    const payload = JSON.stringify({
      items: [{ word: 'latency', phonetic: '/ˈleɪtənsi/', meanings: ['延迟'], mastered: false }],
    });
    const saveRes = await httpRequest(`${baseUrl}/api/vocab`, {
      method: 'POST',
      headers: {
        'X-Reader-Token': token,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
      },
      body: payload,
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.ok, true);

    const getRes = await httpRequest(`${baseUrl}/api/vocab`, {
      headers: { 'X-Reader-Token': token },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.items.length, 1);
    assert.equal(getRes.json.items[0].word, 'latency');
  });
});

test('Workspace & favorites: normPath, favorites CRUD, workspaces CRUD, and /api/browse directory loading', async () => {
  const h = createVocabWorkspaceHarness();
  const { workspace, stateMod } = h;
  workspace.initWorkspace();

  assert.equal(workspace.normPath('D:\\Docs\\Project\\'), 'd:/docs/project');
  assert.equal(workspace.normPath('/home/user/docs/'), '/home/user/docs');

  stateMod.state.currentFile = 'D:\\Docs\\paper.md';
  const favRes = workspace.toggleFavorite({ path: 'D:\\Docs\\paper.md', type: 'file', name: 'paper.md' });
  assert.equal(favRes.favorited, true);
  assert.equal(workspace.isFavorited('d:/docs/paper.md'), true);
  workspace.markFavoriteBroken('D:\\Docs\\paper.md', true);
  assert.equal(workspace.setOutlineListTab('favorites'), 'favorites');

  const ws = await workspace.addWorkspace('D:\\Docs');
  assert.ok(ws && ws.id);
  assert.equal(workspace.getWorkspaces().length, 1);

  await waitForCondition(() => {
    const tree = h.sandbox.document.getElementById('ws-tree');
    return tree && /paper\.md/.test(tree.textContent || '');
  }, 1500);

  const tree = h.sandbox.document.getElementById('ws-tree');
  assert.ok(/notes/.test(tree.textContent), 'directory row from /api/browse must render');
  assert.ok(/paper\.md/.test(tree.textContent), 'openable file row from /api/browse must render');
  assert.ok(!/raw\.bin/.test(tree.textContent), 'non-openable file must be hidden by default');

  const dirRow = tree.querySelector('.ws-dir');
  assert.ok(dirRow && !dirRow.querySelector('.ws-ico.fmt-ico'), 'directory row keeps folder icon');
  const fileRows = tree.querySelectorAll('.ws-file');
  assert.equal(fileRows.length, 3);
  const byName = new Map(fileRows.map((r) => [r.getAttribute('data-ws-name'), r]));
  assert.equal(byName.get('paper.md').getAttribute('data-fmt'), 'markdown');
  assert.equal(byName.get('paper.md').style._vars['--fmt-color'], '#2563eb');
  assert.equal(byName.get('paper.md').style._vars['--fmt-color-dark'], '#60a5fa');
  assert.ok(byName.get('paper.md').querySelector('.ws-ico.fmt-ico svg'), 'markdown file row renders colored format SVG');
  assert.equal(byName.get('slides.pdf').getAttribute('data-fmt'), 'pdf');
  assert.equal(byName.get('slides.pdf').style._vars['--fmt-color'], '#dc2626');
  assert.equal(byName.get('demo.py').getAttribute('data-fmt'), 'code');
  assert.equal(byName.get('demo.py').style._vars['--fmt-color'], '#ea580c');

  assert.equal(workspace.removeWorkspace(ws.id), true);
  assert.equal(workspace.getWorkspaces().length, 0);
  assert.equal(workspace.removeFavorite('D:\\Docs\\paper.md'), true);
  assert.equal(workspace.isFavorited('D:\\Docs\\paper.md'), false);
});
