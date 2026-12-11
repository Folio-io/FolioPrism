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

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method: 'GET', agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/* 1. 轻量 DOM 沙箱：验证 wrapPre / enhanceCode / renderTextFile       */
/* ------------------------------------------------------------------ */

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

function createDomHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const code = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');
  const hljsCalls = [];
  const dictCalls = [];
  const translateRequests = [];
  const audioInstances = [];
  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);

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
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.options = [];
      this.offsetWidth = 160;
      this.offsetHeight = 60;
      const syncClassAttr = () => {
        if (this._classSet.size) this._attrMap.set('class', Array.from(this._classSet).join(' '));
        else this._attrMap.delete('class');
      };
      this.classList = {
        add: (...cls) => {
          cls.forEach((c) => c && this._classSet.add(c));
          syncClassAttr();
        },
        remove: (...cls) => {
          cls.forEach((c) => this._classSet.delete(c));
          syncClassAttr();
        },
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
    get localName() {
      return this.tagName.toLowerCase();
    }
    get id() {
      return this._id;
    }
    set id(v) {
      this._id = String(v == null ? '' : v);
      if (this._id) this._attrMap.set('id', this._id);
      else this._attrMap.delete('id');
    }
    get className() {
      return Array.from(this._classSet).join(' ');
    }
    set className(val) {
      this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
      if (this._classSet.size) this._attrMap.set('class', Array.from(this._classSet).join(' '));
      else this._attrMap.delete('class');
    }
    get type() {
      return this._attrMap.get('type') || '';
    }
    set type(v) {
      this.setAttribute('type', v);
    }
    get disabled() {
      return this._attrMap.has('disabled');
    }
    set disabled(v) {
      if (v) this._attrMap.set('disabled', '');
      else this._attrMap.delete('disabled');
    }
    get checked() {
      return this._attrMap.has('checked');
    }
    set checked(v) {
      if (v) this._attrMap.set('checked', '');
      else this._attrMap.delete('checked');
    }
    get src() {
      return this._attrMap.get('src') || '';
    }
    set src(v) {
      this.setAttribute('src', v);
    }
    get href() {
      return this._attrMap.get('href') || '';
    }
    set href(v) {
      this.setAttribute('href', v);
    }
    get alt() {
      return this._attrMap.get('alt') || '';
    }
    set alt(v) {
      this.setAttribute('alt', v);
    }
    get attributes() {
      return Array.from(this._attrMap.entries(), ([name, value]) => ({ name, value }));
    }
    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    }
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
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      const str = String(v == null ? '' : v);
      this.childNodes = [];
      if (str) {
        const tn = new MockTextNode(str);
        tn.parentNode = this;
        this.childNodes.push(tn);
      }
    }
    get innerText() {
      return this.textContent;
    }
    set innerText(v) {
      this.textContent = v;
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => {
          if (c.nodeType === 3) return escapeMockHtml(c.nodeValue);
          if (c.nodeType !== 1) return '';
          const tag = c.tagName.toLowerCase();
          const attrs = [];
          for (const [k, v] of c._attrMap.entries()) {
            if ((k === 'disabled' || k === 'checked') && v === '') {
              attrs.push(k);
            } else {
              attrs.push(k + '="' + escapeMockAttr(v) + '"');
            }
          }
          const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
          if (VOID_TAGS.has(tag)) return `<${tag}${attrStr}>`;
          return `<${tag}${attrStr}>${c.innerHTML}</${tag}>`;
        })
        .join('');
    }
    set innerHTML(html) {
      this.childNodes = [];
      parseFragmentInto(this, String(html || ''));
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
      for (const n of nodes) {
        frag.appendChild(typeof n === 'string' ? new MockTextNode(n) : n);
      }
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
      return dispatchElementEvent(this, ev);
    }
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
    }
    getAttribute(k) {
      const key = String(k).toLowerCase();
      if (key === 'id') return this._id || null;
      if (key === 'class') return this.className || null;
      return this._attrMap.has(key) ? this._attrMap.get(key) : null;
    }
    hasAttribute(k) {
      return this._attrMap.has(String(k).toLowerCase());
    }
    removeAttribute(k) {
      const key = String(k).toLowerCase();
      this._attrMap.delete(key);
      if (key === 'id') this._id = '';
      if (key === 'class') this._classSet = new Set();
    }
    cloneNode(deep) {
      const c = new MockElement(this.tagName, this._id);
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
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    getBoundingClientRect() {
      return { top: 100, bottom: 150, left: 10, right: 200, width: 190, height: 50 };
    }
    scrollIntoView() {}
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
      if (!el.hasAttribute(a.name)) return false;
      if (a.val !== null && el.getAttribute(a.name) !== a.val) return false;
    }
    return true;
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

  function parseFragmentInto(root, html) {
    const stack = [root];
    const tokenRe =
      /<!--[\s\S]*?-->|<(script|style|xmp|noembed|noframes|title)\b([^>]*)>([\s\S]*?)<\/\1\s*>|<\/?([A-Za-z][A-Za-z0-9:-]*)\b([^>]*)>|([^<]+)/gi;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      const top = stack[stack.length - 1];
      if (m[0].startsWith('<!--')) continue;
      if (m[1]) {
        const rawEl = new MockElement(m[1]);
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
      const el = new MockElement(tag);
      const attrs = parseAttrMap(rawAttrs);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      top.appendChild(el);
      if (!/\/\s*>$/.test(full) && !VOID_TAGS.has(tag.toLowerCase())) {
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
    'root-input': new MockElement('INPUT', 'root-input'),
    tree: new MockElement('DIV', 'tree'),
    recent: new MockElement('DIV', 'recent'),
    continue: new MockElement('DIV', 'continue'),
    'font-label': new MockElement('SPAN', 'font-label'),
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
    'find-bar': new MockElement('DIV', 'find-bar'),
    'find-input': new MockElement('INPUT', 'find-input'),
    'find-count': new MockElement('SPAN', 'find-count'),
    'find-prev': new MockElement('BUTTON', 'find-prev'),
    'find-next': new MockElement('BUTTON', 'find-next'),
    'find-close': new MockElement('BUTTON', 'find-close'),
    'word-tip': null,
    'wt-word': null,
    'wt-phonetic': null,
    'wt-save-vocab': null,
    'wt-speak': null,
    'wt-close': null,
    'wt-defs': null,
    'wt-foot': null,
    'btn-right-panel': new MockElement('BUTTON', 'btn-right-panel'),
    'btn-vocab-panel': new MockElement('BUTTON', 'btn-vocab-panel'),
    'btn-nav-back': new MockElement('BUTTON', 'btn-nav-back'),
    'btn-nav-forward': new MockElement('BUTTON', 'btn-nav-forward'),
  };
  const wordTip = new MockElement('DIV', 'word-tip');
  wordTip.hidden = true;
  const wtHead = new MockElement('DIV');
  wtHead.className = 'wt-head';
  const wtWord = new MockElement('SPAN', 'wt-word');
  const wtPhonetic = new MockElement('SPAN', 'wt-phonetic');
  const wtSaveVocab = new MockElement('BUTTON', 'wt-save-vocab');
  wtSaveVocab.type = 'button';
  wtSaveVocab.className = 'btn btn-mini wt-vocab-btn';
  wtSaveVocab.textContent = '+ 生词本';
  wtSaveVocab.setAttribute('aria-pressed', 'false');
  const wtSpeak = new MockElement('BUTTON', 'wt-speak');
  wtSpeak.type = 'button';
  const wtClose = new MockElement('BUTTON', 'wt-close');
  wtClose.type = 'button';
  wtHead.appendChild(wtWord);
  wtHead.appendChild(wtPhonetic);
  wtHead.appendChild(wtSaveVocab);
  wtHead.appendChild(wtSpeak);
  wtHead.appendChild(wtClose);
  const wtDefs = new MockElement('DIV', 'wt-defs');
  wtDefs.className = 'wt-defs';
  const wtFoot = new MockElement('DIV', 'wt-foot');
  wtFoot.className = 'wt-foot';
  wordTip.appendChild(wtHead);
  wordTip.appendChild(wtDefs);
  wordTip.appendChild(wtFoot);
  fixedIds['word-tip'] = wordTip;
  fixedIds['wt-word'] = wtWord;
  fixedIds['wt-phonetic'] = wtPhonetic;
  fixedIds['wt-save-vocab'] = wtSaveVocab;
  fixedIds['wt-speak'] = wtSpeak;
  fixedIds['wt-close'] = wtClose;
  fixedIds['wt-defs'] = wtDefs;
  fixedIds['wt-foot'] = wtFoot;
  fixedIds['btn-bilingual'].textContent = '双语';
  fixedIds['btn-right-panel'].hidden = true;
  fixedIds['btn-nav-back'].disabled = true;
  fixedIds['btn-nav-forward'].disabled = true;
  const tabbar = new MockElement('NAV', 'tabbar');
  tabbar.hidden = true;
  const tabbarList = new MockElement('DIV', 'tabbar-list');
  tabbar.appendChild(tabbarList);
  fixedIds['tabbar'] = tabbar;
  fixedIds['tabbar-list'] = tabbarList;
  const onboardingBar = new MockElement('DIV', 'onboarding-bar');
  onboardingBar.hidden = true;
  onboardingBar.innerHTML =
    '<span id="ob-progress">0/4</span>' +
    '<span class="ob-step" data-ob-step="bilingual"><span class="ob-check">○</span>双语</span>' +
    '<span class="ob-step" data-ob-step="highlight"><span class="ob-check">○</span>高亮</span>' +
    '<span class="ob-step" data-ob-step="lookup"><span class="ob-check">○</span>查词</span>' +
    '<span class="ob-step" data-ob-step="audio"><span class="ob-check">○</span>音频</span>' +
    '<button id="ob-try-audio" type="button"></button>' +
    '<button id="ob-back-guide" type="button" hidden></button>' +
    '<button id="ob-open-settings" type="button"></button>' +
    '<button id="ob-dismiss" type="button"></button>';
  fixedIds['onboarding-bar'] = onboardingBar;
  fixedIds['tts-bar'].hidden = true;
  fixedIds['find-bar'].hidden = true;
  const rightPanel = new MockElement('ASIDE', 'right-panel');
  rightPanel.hidden = true;
  rightPanel.innerHTML =
    '<div id="rp-resizer" class="rp-resizer"></div>' +
    '<div id="rp-tabs" class="rp-tabs" hidden></div>' +
    '<div class="rp-head"><span id="rp-title" class="rp-title"></span><div id="rp-actions" class="rp-actions"></div><button id="rp-close" type="button">×</button></div>' +
    '<div id="rp-body" class="rp-body"></div>';
  fixedIds['right-panel'] = rightPanel;
  const selectionBar = new MockElement('DIV', 'selection-bar');
  selectionBar.hidden = true;
  selectionBar.innerHTML =
    '<div class="sb-colors">' +
    '<button type="button" class="sb-dot anno-yellow" data-anno-color="anno-yellow"></button>' +
    '<button type="button" class="sb-dot anno-green" data-anno-color="anno-green"></button>' +
    '<button type="button" class="sb-dot anno-blue" data-anno-color="anno-blue"></button>' +
    '<button type="button" class="sb-dot anno-pink" data-anno-color="anno-pink"></button>' +
    '</div>' +
    '<button id="sb-note" type="button">批注</button>' +
    '<button id="sb-lookup" type="button">查词</button>' +
    '<button id="sb-speak" type="button">朗读</button>' +
    '<button id="sb-copy" type="button">复制</button>';
  fixedIds['selection-bar'] = selectionBar;
  const annoCard = new MockElement('DIV', 'anno-card');
  annoCard.hidden = true;
  annoCard.innerHTML =
    '<div class="ac-head"><div class="ac-colors">' +
    '<button type="button" class="sb-dot anno-yellow" data-ac-color="anno-yellow"></button>' +
    '<button type="button" class="sb-dot anno-green" data-ac-color="anno-green"></button>' +
    '<button type="button" class="sb-dot anno-blue" data-ac-color="anno-blue"></button>' +
    '<button type="button" class="sb-dot anno-pink" data-ac-color="anno-pink"></button>' +
    '</div><button id="ac-close" type="button">×</button></div>' +
    '<blockquote id="ac-quote" class="ac-quote"></blockquote>' +
    '<div id="ac-trans" class="ac-trans" hidden></div>' +
    '<textarea id="ac-note" class="ac-note"></textarea>' +
    '<div class="ac-foot"><button id="ac-delete" type="button">删除</button>' +
    '<button id="ac-cancel" type="button">取消</button><button id="ac-save" type="button">保存</button></div>';
  fixedIds['anno-card'] = annoCard;
  const progBar = new MockElement('I');
  fixedIds.progress.appendChild(progBar);
  const lightbox = new MockElement('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const child = new MockElement('DIV');
    child.className = cls;
    lightbox.appendChild(child);
  });
  lightbox.appendChild(new MockElement('IMG', 'lb-img'));
  fixedIds.lightbox = lightbox;
  Object.values(fixedIds).forEach((el) => {
    if (el && !el.parentNode) body.appendChild(el);
  });

  const fallbackBySelector = new Map();
  function queryInDoc(selList) {
    const first = rootDoc.querySelector(selList);
    if (first) return first;
    if (!fallbackBySelector.has(selList)) fallbackBySelector.set(selList, new MockElement('DIV'));
    return fallbackBySelector.get(selList);
  }

  function collectTextNodes(root) {
    const out = [];
    const rec = (n) => {
      for (const ch of n.childNodes) {
        if (ch.nodeType === 3) out.push(ch);
        else if (ch.nodeType === 1) rec(ch);
      }
    };
    if (root) rec(root);
    return out;
  }

  function cloneRangeBetween(root, startNode, startOff, endNode, endOff) {
    const frag = new MockFragment();
    const textNodes = collectTextNodes(root);
    const i0 = textNodes.indexOf(startNode);
    const i1 = textNodes.indexOf(endNode);
    if (i0 < 0 || i1 < 0 || i0 > i1) return frag;
    for (let i = i0; i <= i1; i++) {
      const tn = textNodes[i];
      const s = i === i0 ? startOff : 0;
      const e = i === i1 ? endOff : tn.nodeValue.length;
      const part = tn.nodeValue.slice(s, e);
      if (part) frag.appendChild(new MockTextNode(part));
    }
    return frag;
  }

  const files = o.files || {};
  const rawFiles = o.rawFiles || {};
  const blobTracker = { n: 0, created: [], revoked: [] };
  class MockURL extends URL {}
  if (o.trackBlobs) {
    MockURL.createObjectURL = (blob) => {
      const u = 'blob:http://127.0.0.1:7788/mock-' + (++blobTracker.n);
      blobTracker.created.push({ url: u, type: blob && blob.type, size: blob && blob.size, blob });
      return u;
    };
    MockURL.revokeObjectURL = (u) => {
      blobTracker.revoked.push(u);
    };
  }

  const translateMap = o.translateMap || {};
  const dictMap = o.dictMap || {};
  const appConfig = Object.assign({ sourceLang: 'auto', targetLang: 'zh-CN', tts: {} }, o.config || {});
  const timersOpt = o.timers && typeof o.timers === 'object' ? o.timers : null;
  const sandboxSetTimeout = timersOpt && typeof timersOpt.setTimeout === 'function'
    ? timersOpt.setTimeout
    : (o.fastTimers ? (fn, ms, ...args) => setTimeout(fn, ms >= 2000 ? 15 : ms, ...args) : setTimeout);
  const sandboxClearTimeout = timersOpt && typeof timersOpt.clearTimeout === 'function'
    ? timersOpt.clearTimeout
    : clearTimeout;
  const nowFn = timersOpt && typeof timersOpt.now === 'function' ? timersOpt.now : null;
  const sandboxRaf = timersOpt && typeof timersOpt.requestAnimationFrame === 'function'
    ? timersOpt.requestAnimationFrame
    : (fn) => sandboxSetTimeout(fn, 0);

  class FakeAudio {
    constructor(src) {
      this.src = src || '';
      this.paused = true;
      this.playbackRate = 1;
      this.error = null;
      this.onended = null;
      this.onerror = null;
      audioInstances.push(this);
    }
    play() {
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }

  const NON_BUBBLING_EVENTS = new Set([
    'scroll', 'mouseenter', 'mouseleave', 'focus', 'blur', 'load', 'error', 'loadedmetadata', 'timeupdate', 'pause', 'ended',
  ]);
  const docListeners = new Map();
  const winListeners = new Map();
  const addListenerMap = (map, type, fn, opts) => {
    if (typeof fn !== 'function') return;
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    const once = Boolean(opts && typeof opts === 'object' && opts.once);
    if (!map.has(type)) map.set(type, []);
    map.get(type).push({ fn, capture, once });
  };
  const removeListenerMap = (map, type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    const list = map.get(type);
    if (!list) return;
    map.set(type, list.filter((item) => item.fn !== fn || item.capture !== capture));
  };
  const invokeListenerList = (list, targetOwner, evType, e, phaseFilter) => {
    if (!list || !list.length) return;
    for (const item of list.slice()) {
      if (phaseFilter === 'capture' && !item.capture) continue;
      if (phaseFilter === 'bubble' && item.capture) continue;
      if (item.once) {
        const idx = list.indexOf(item);
        if (idx >= 0) list.splice(idx, 1);
      }
      e.currentTarget = targetOwner;
      item.fn(e);
    }
  };
  const dispatchListenerMap = (map, type, ev) => {
    const list = map.get(type) || [];
    const origPrevent = ev && ev.preventDefault;
    const origStop = ev && ev.stopPropagation;
    const e = Object.assign({ type, defaultPrevented: false }, ev || {});
    e.preventDefault = () => {
      e.defaultPrevented = true;
      if (typeof origPrevent === 'function') origPrevent.call(e);
    };
    e.stopPropagation = () => {
      e._stopped = true;
      if (typeof origStop === 'function') origStop.call(e);
    };
    invokeListenerList(list, null, type, e, null);
    return e;
  };
  function dispatchElementEvent(targetEl, ev) {
    const evType = ev && ev.type;
    if (!evType) return ev;
    const origPrevent = ev.preventDefault;
    const origStop = ev.stopPropagation;
    const e = Object.assign(
      {
        type: evType,
        target: (ev && ev.target) || targetEl,
        defaultPrevented: false,
        bubbles: !NON_BUBBLING_EVENTS.has(evType),
      },
      ev || {}
    );
    e.preventDefault = () => {
      e.defaultPrevented = true;
      if (typeof origPrevent === 'function') origPrevent.call(e);
    };
    e.stopPropagation = () => {
      e._stopped = true;
      if (typeof origStop === 'function') origStop.call(e);
    };
    const chain = [];
    let cur = targetEl;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    const connectedToDoc = chain[chain.length - 1] === rootDoc;
    if (connectedToDoc) {
      invokeListenerList(docListeners.get(evType), sandbox.document, evType, e, 'capture');
    }
    for (let i = chain.length - 1; i >= 1 && !e._stopped; i--) {
      invokeListenerList(chain[i].listeners[evType], chain[i], evType, e, 'capture');
    }
    if (!e._stopped) {
      invokeListenerList(targetEl.listeners[evType], targetEl, evType, e, null);
    }
    if (e.bubbles && !e._stopped) {
      for (let i = 1; i < chain.length && !e._stopped; i++) {
        invokeListenerList(chain[i].listeners[evType], chain[i], evType, e, 'bubble');
      }
      if (connectedToDoc && !e._stopped) {
        invokeListenerList(docListeners.get(evType), sandbox.document, evType, e, 'bubble');
      }
    }
    return e;
  }

  const sandbox = {
    console,
    setTimeout: sandboxSetTimeout,
    clearTimeout: sandboxClearTimeout,
    requestAnimationFrame: sandboxRaf,
    URL: MockURL,
    TextDecoder,
    Uint8Array,
    Int32Array,
    Uint16Array,
    Uint32Array,
    Float64Array,
    DataView,
    ArrayBuffer,
    AbortController,
    Audio: FakeAudio,
    SpeechSynthesisUtterance: class MockUtterance {
      constructor(t) { this.text = t; this.lang = ''; this.rate = 1; }
    },
    speechSynthesis: {
      cancel() {},
      speak(u) { setTimeout(() => { if (u && u.onend) u.onend(); }, 5); },
      pause() {},
      resume() {},
    },
    CSS: { highlights: new Map() },
    Highlight: class MockHighlight {
      constructor(...ranges) { this.ranges = ranges; }
    },
    performance: { now: () => (nowFn ? nowFn() : Date.now()) },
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
      documentElement: { scrollHeight: 1000, clientHeight: 800, style: { setProperty() {} } },
      querySelector: (sel) => queryInDoc(sel),
      querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
      getElementById: (id) => fixedIds[id] || rootDoc.querySelector('#' + id) || null,
      createElement: (t) => new MockElement(t),
      createTextNode: (t) => new MockTextNode(t),
      createDocumentFragment: () => new MockFragment(),
      createTreeWalker: (root, what) => {
        const list = what === 4 ? collectTextNodes(root) : [];
        let idx = -1;
        return {
          currentNode: null,
          nextNode() {
            idx++;
            if (idx >= list.length) {
              this.currentNode = null;
              return null;
            }
            this.currentNode = list[idx];
            return this.currentNode;
          },
        };
      },
      createRange: () => {
        const r = {
          startContainer: null,
          startOffset: 0,
          endContainer: null,
          endOffset: 0,
          setStart(n, off) { this.startContainer = n; this.startOffset = off; },
          setEnd(n, off) { this.endContainer = n; this.endOffset = off; },
          cloneContents() {
            let root = this.startContainer;
            while (root && root.parentNode) root = root.parentNode;
            return cloneRangeBetween(root, this.startContainer, this.startOffset, this.endContainer, this.endOffset);
          },
          getBoundingClientRect() {
            return this._rect || { top: 100, bottom: 120, left: 10, right: 40, width: 30, height: 20 };
          },
          getClientRects() {
            return [this.getBoundingClientRect()];
          },
        };
        return r;
      },
      caretRangeFromPoint: o.caretRangeFromPoint || null,
      activeElement: null,
      addEventListener: (type, fn, opts) => addListenerMap(docListeners, type, fn, opts),
      removeEventListener: (type, fn, opts) => removeListenerMap(docListeners, type, fn, opts),
      dispatchEvent: (ev) => dispatchListenerMap(docListeners, ev && ev.type, ev),
    },
    fetch: async (url, init) => {
      const jsonRes = (status, data) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => data,
        text: async () => JSON.stringify(data),
      });
      const u = new URL(String(url));
      if (typeof o.customFetch === 'function') {
        const custom = await o.customFetch(u, init, jsonRes);
        if (custom !== undefined) return custom;
      }
      if (u.pathname === '/api/config') {
        return jsonRes(200, { defaultRoot: ROOT_DIR, defaultFile: '' });
      }
      if (u.pathname === '/api/translate/status') {
        return jsonRes(200, { engine: { tts: { available: false } }, config: Object.assign({ service: 'bing' }, appConfig) });
      }
      if (u.pathname === '/api/detect') {
        return jsonRes(200, { lang: o.detectedLang || 'en' });
      }
      if (u.pathname === '/api/translate') {
        const reqBody = init && init.body ? JSON.parse(init.body) : {};
        const texts = Array.isArray(reqBody.texts) ? reqBody.texts : [];
        translateRequests.push(texts);
        return jsonRes(200, {
          translations: texts.map((t) => (t in translateMap ? translateMap[t] : '译:' + t)),
        });
      }
      if (u.pathname === '/api/dict') {
        const w = u.searchParams.get('word') || '';
        dictCalls.push(w);
        const entry = dictMap[w] || { word: w, phonetic: 'w', meanings: ['meaning of ' + w], source: 'youdao' };
        return jsonRes(200, entry);
      }
      if (u.pathname === '/api/browse') {
        return jsonRes(200, { entries: [] });
      }
      if (u.pathname === '/api/raw') {
        const p = u.searchParams.get('path');
        const buf = rawFiles[p];
        if (!buf) {
          return jsonRes(404, { error: 'not found' });
        }
        const ab = buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        return { ok: true, status: 200, arrayBuffer: async () => ab };
      }
      if (u.pathname === '/api/read') {
        const p = u.searchParams.get('path');
        const rec = files[p];
        if (!rec) {
          return jsonRes(404, { error: 'not found' });
        }
        if (rec.tooLarge) {
          return jsonRes(413, {
            error: '文件过大，暂不支持内联预览（上限 32 MB）',
            code: 'too-large',
            path: p,
          });
        }
        return jsonRes(200, {
          path: p,
          text: rec.text,
          size: Buffer.byteLength(rec.text, 'utf8'),
          encoding: rec.encoding || 'utf-8',
        });
      }
      return jsonRes(200, {});
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  if (o.withDomParser !== false) {
    sandbox.DOMParser = class MockDOMParser {
      parseFromString(htmlStr) {
        if (o.domParserThrow) throw new Error('mock DOMParser failure');
        const raw = String(htmlStr || '');
        let titleText = '';
        const titleM = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
        if (titleM) titleText = decodeBasicEntities(titleM[1]).trim();
        let bodyHtml = raw;
        const bodyM = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(raw);
        if (bodyM) {
          bodyHtml = bodyM[1];
        } else {
          bodyHtml = raw
            .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
            .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, '');
        }
        const docRoot = new MockElement('HTML');
        const docBody = new MockElement('BODY');
        docRoot.appendChild(docBody);
        docBody.innerHTML = bodyHtml;
        return {
          body: docBody,
          title: titleText,
          querySelector: (sel) => docRoot.querySelector(sel),
          querySelectorAll: (sel) => docRoot.querySelectorAll(sel),
          createElement: (t) => new MockElement(t),
          createTextNode: (t) => new MockTextNode(t),
          createTreeWalker: (r, what) => sandbox.document.createTreeWalker(r, what),
        };
      }
    };
  }

  if (o.trackBlobs) {
    sandbox.Blob = class MockBlob {
      constructor(parts, opts) {
        this.parts = parts || [];
        this.type = (opts && opts.type) || '';
        this.size = this.parts.reduce((acc, p) => acc + (p ? p.byteLength || p.length || 0 : 0), 0);
      }
    };
  }
  if (o.hljsObj) {
    sandbox.hljs = o.hljsObj;
  } else if (o.withHljs) {
    const supported = new Set(o.supportedLangs || ['python', 'py', 'json', 'javascript', 'js']);
    sandbox.hljs = {
      getLanguage: (lang) => (supported.has(String(lang || '').toLowerCase()) ? { name: lang } : undefined),
      highlightElement: (el) => {
        hljsCalls.push({ className: el.className, text: el.textContent });
        el.classList.add('hljs');
      },
    };
  }
  if (o.markedObj) {
    sandbox.marked = o.markedObj;
  } else if (o.markedParse) {
    sandbox.marked = { parse: o.markedParse };
  }
  if (o.domPurifyObj) {
    sandbox.DOMPurify = o.domPurifyObj;
  } else if (o.withDomPurify !== false) {
    sandbox.DOMPurify = { sanitize: (html) => html };
  }
  if (o.mammothObj) {
    sandbox.mammoth = o.mammothObj;
  } else if (o.mammothConvertToHtml) {
    sandbox.mammoth = { convertToHtml: o.mammothConvertToHtml };
  }
  if (o.withXlsx) {
    const vendorXlsx = path.join(ROOT_DIR, 'src', 'renderer', 'vendor', 'xlsx.full.min.js');
    const xlsxPath = fs.existsSync(vendorXlsx)
      ? vendorXlsx
      : require.resolve('xlsx/dist/xlsx.full.min.js');
    const xlsxCode = fs.readFileSync(xlsxPath, 'utf8');
    sandbox.self = sandbox;
    vm.runInNewContext(xlsxCode, sandbox, { filename: xlsxPath });
  }

  if (nowFn) {
    sandbox.Date = class MockDate extends Date {
      constructor(...args) {
        if (args.length === 0) super(nowFn());
        else super(...args);
      }
      static now() {
        return nowFn();
      }
    };
  }
  sandbox.window = sandbox;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 800;
  sandbox.scrollY = 0;
  sandbox.window.addEventListener = (type, fn, opts) => addListenerMap(winListeners, type, fn, opts);
  sandbox.window.removeEventListener = (type, fn, opts) => removeListenerMap(winListeners, type, fn, opts);
  sandbox.window.dispatchEvent = (ev) => dispatchListenerMap(winListeners, ev && ev.type, ev);
  sandbox.window.scrollTo = () => {};

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);
  return {
    sandbox,
    body,
    rootDoc,
    content: fixedIds.content,
    toc: fixedIds.toc,
    toastBox: fixedIds.toast,
    lightbox: fixedIds.lightbox,
    wordTip: fixedIds['word-tip'],
    wtWord: fixedIds['wt-word'],
    wtPhonetic: fixedIds['wt-phonetic'],
    wtSaveVocab: fixedIds['wt-save-vocab'],
    wtSpeak: fixedIds['wt-speak'],
    wtClose: fixedIds['wt-close'],
    wtDefs: fixedIds['wt-defs'],
    wtFoot: fixedIds['wt-foot'],
    btnBilingual: fixedIds['btn-bilingual'],
    btnRead: fixedIds['btn-read'],
    btnRightPanel: fixedIds['btn-right-panel'],
    btnVocabPanel: fixedIds['btn-vocab-panel'],
    rightPanel: fixedIds['right-panel'],
    selectionBar: fixedIds['selection-bar'],
    annoCard: fixedIds['anno-card'],
    ttsBar: fixedIds['tts-bar'],
    findBar: fixedIds['find-bar'],
    findInput: fixedIds['find-input'],
    findCount: fixedIds['find-count'],
    dispatchDocEvent: (type, ev) => dispatchListenerMap(docListeners, type, ev),
    dispatchWinEvent: (type, ev) => dispatchListenerMap(winListeners, type, ev),
    hljsCalls,
    dictCalls,
    translateRequests,
    audioInstances,
    blobTracker,
  };
}

function buildTestXlsxBuffer(opts) {
  const XLSX = require('xlsx');
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0eQAAAAASUVORK5CYII=',
    'base64'
  );
  const cfb = XLSX.CFB.utils.cfb_new();
  const add = (p, body) => {
    XLSX.CFB.utils.cfb_add(cfb, p, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
  };

  add('/[Content_Types].xml', [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Default Extension="png" ContentType="image/png"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '</Types>',
  ].join(''));

  add('/_rels/.rels', [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    '</Relationships>',
  ].join(''));

  if (opts.mode === 'wps') {
    add('/xl/workbook.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      '<sheets>',
      '<sheet name="Sheet1" sheetId="1" r:id="rId1"/>',
      '<sheet name="WpsReserved_CellImgList" sheetId="2" state="veryHidden" r:id="rId2"/>',
      '</sheets>',
      '</workbook>',
    ].join(''));

    add('/xl/_rels/workbook.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>',
      '<Relationship Id="rId3" Type="http://www.wps.cn/officeDocument/2020/cellImage" Target="cellimages.xml"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/worksheets/sheet1.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
      '<dimension ref="A1:B4"/>',
      '<sheetData>',
      '<row r="1"><c r="A1" t="str"><v>图片案例</v></c><c r="B1" t="str"><v>描述词</v></c></row>',
      '<row r="2"><c r="A2" t="str"><f>_xlfn.DISPIMG("ID_VALID_1",1)</f><v>=DISPIMG("ID_VALID_1",1)</v></c><c r="B2" t="str"><v>正常嵌入图片</v></c></row>',
      '<row r="3"><c r="A3" t="str"><f>_xlfn.DISPIMG("ID_EXT_BLOCKED",1)</f><v>=DISPIMG("ID_EXT_BLOCKED",1)</v></c><c r="B3" t="str"><v>外链拦截</v></c></row>',
      '<row r="4"><c r="A4" t="str"><f>_xlfn.DISPIMG("ID_SVG_BLOCKED",1)</f><v>=DISPIMG("ID_SVG_BLOCKED",1)</v></c><c r="B4" t="str"><v>SVG拦截</v></c></row>',
      '</sheetData>',
      '</worksheet>',
    ].join(''));

    add('/xl/worksheets/sheet2.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>');

    add('/xl/cellimages.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<etc:cellImages xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData">',
      '<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="ID_VALID_1" descr="小橘猫测试图"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></etc:cellImage>',
      '<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="3" name="ID_EXT_BLOCKED" descr="外链"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId2"/></xdr:blipFill></xdr:pic></etc:cellImage>',
      '<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="4" name="ID_SVG_BLOCKED" descr="SVG"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId3"/></xdr:blipFill></xdr:pic></etc:cellImage>',
      '</etc:cellImages>',
    ].join(''));

    add('/xl/_rels/cellimages.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>',
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://evil.example/a.png" TargetMode="External"/>',
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/evil.svg"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/media/image1.png', pngBytes);
    add('/xl/media/evil.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  } else {
    add('/xl/workbook.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      '<sheets><sheet name="Photos" sheetId="1" r:id="rId1"/></sheets>',
      '</workbook>',
    ].join(''));

    add('/xl/_rels/workbook.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/worksheets/sheet1.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      '<dimension ref="A1:B2"/>',
      '<sheetData>',
      '<row r="1"><c r="A1" t="str"><v>图片</v></c><c r="B1" t="str"><v>说明</v></c></row>',
      '<row r="2"><c r="B2" t="str"><v>浮动锚点图</v></c></row>',
      '</sheetData>',
      '<drawing r:id="rId1"/>',
      '</worksheet>',
    ].join(''));

    add('/xl/worksheets/_rels/sheet1.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/drawings/drawing1.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">',
      '<xdr:twoCellAnchor>',
      '<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>',
      '<xdr:to><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>',
      '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Picture 1" descr="浮动测试图"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic>',
      '</xdr:twoCellAnchor>',
      '</xdr:wsDr>',
    ].join(''));

    add('/xl/drawings/_rels/drawing1.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image2.png"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/media/image2.png', pngBytes);
  }

  return XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' });
}

module.exports = {
  ROOT_DIR,
  makeTempDir,
  rmrf,
  httpGet,
  decodeBasicEntities,
  parseAttrMap,
  escapeMockHtml,
  escapeMockAttr,
  createDomHarness,
  buildTestXlsxBuffer,
};
