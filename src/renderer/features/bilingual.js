/* ==========================================================================
   FolioPrism（棱阅）—— 双语对照翻译引擎、语言探测与逐句切分
   ========================================================================== */

import { $, $$, extOf, dirOf, writeStore, toast } from '../core/dom.js';
import { state, LS, runtimeCfg, actions } from '../core/state.js';
import { apiPost, runConcurrentTranslateBatches } from '../core/api.js';
import { DOM_NON_PROSE_SELECTOR, hasReadableProseBlocks } from '../renderers/prose.js';

let biAbortCtrl = null;
let mutateRaf = 0;

function abortBiRun() {
  if (biAbortCtrl) { try { biAbortCtrl.abort(); } catch (_) {} biAbortCtrl = null; }
}

function notifyMutated(immediate) {
  if (typeof actions.onDocContentMutated !== 'function') return;
  if (immediate || typeof requestAnimationFrame !== 'function') {
    if (mutateRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(mutateRaf); mutateRaf = 0; }
    actions.onDocContentMutated();
    return;
  }
  if (!mutateRaf) mutateRaf = requestAnimationFrame(() => { mutateRaf = 0; actions.onDocContentMutated(); });
}

export const bi = {
  mode: 'off', running: false, gen: 0, file: null,
  cache: new Map(), units: [], originals: new Map(),
};

const RE_KANA = /[぀-ヿ]/, RE_HANGUL = /[가-힯]/, RE_HAN = /[一-鿿]/, RE_ARABIC = /[؀-ۿ]/;
const RE_DEVANAGARI = /[ऀ-ॿ]/, RE_THAI = /[฀-๿]/, RE_CYRILLIC = /[Ѐ-ӿ]/, RE_LATIN = /[A-Za-zÀ-ÿ]/;

export const hasKana = (s) => RE_KANA.test(s);
export const hasHangul = (s) => RE_HANGUL.test(s);
export const hasHan = (s) => RE_HAN.test(s);
export const hasArabic = (s) => RE_ARABIC.test(s);
export const hasDevanagari = (s) => RE_DEVANAGARI.test(s);
export const hasThai = (s) => RE_THAI.test(s);
export const hasCyrillic = (s) => RE_CYRILLIC.test(s);

const SCRIPT_TABLE = [
  [RE_KANA, 'ja', 0.2], [RE_HANGUL, 'ko', 0.5], [RE_ARABIC, 'ar', 0.5],
  [RE_DEVANAGARI, 'hi', 0.5], [RE_THAI, 'th', 0.5], [RE_CYRILLIC, 'ru', 0.5],
];

const DIACRITIC_LANGS = [
  [/[ăâđêôơư]/i, 'vi'], [/[ğışçöü]/i, 'tr'], [/[ąćęłńóśźż]/i, 'pl'],
  [/[äöüß]/, 'de'], [/[ãõ]/i, 'pt'], [/[ñ¿¡]/i, 'es'], [/œ/, 'fr'], [/[àâçéèêëîïôùûüÿ]/, 'fr'],
];

export const targetLang = () => runtimeCfg.trans?.targetLang || 'zh-CN';
export const sourceSetting = () => runtimeCfg.trans?.sourceLang || 'auto';

function charRatio(text, re) {
  const chars = String(text || '').match(/\p{L}/gu);
  if (!chars?.length) return 0;
  let n = 0;
  for (const ch of chars) if (re.test(ch)) n++;
  return n / chars.length;
}

export function localeForText(text) {
  const s = String(text || '');
  if (RE_KANA.test(s)) return 'ja';
  if (RE_HANGUL.test(s)) return 'ko';
  if (RE_HAN.test(s)) return state.docLang && /^zh-TW/i.test(state.docLang) ? 'zh-TW' : 'zh';
  for (const [re, code] of SCRIPT_TABLE.slice(2)) if (re.test(s)) return code;
  return state.docLang || 'en';
}

export function shouldSkipTranslation(text) {
  const t = String(text || ''), target = targetLang();
  const han = charRatio(t, RE_HAN), latin = charRatio(t, RE_LATIN);
  if (/^zh/i.test(target)) return state.docLang !== 'ja' && han >= 0.5 && han > latin && !RE_KANA.test(t) && !RE_HANGUL.test(t);
  for (const [re, code, min] of SCRIPT_TABLE) if (target === code) return charRatio(t, re) >= min;
  if (target === 'en') return state.docLang === 'en' && latin >= 0.5;
  return latin >= 0.5 && Boolean(state.docLang && state.docLang === target);
}

export function guessDocLang(text) {
  const s = String(text || '');
  if (RE_KANA.test(s)) return 'ja';
  if (RE_HANGUL.test(s)) return 'ko';
  if (RE_HAN.test(s)) return 'zh';
  for (const [re, code] of SCRIPT_TABLE.slice(2)) if (re.test(s)) return code;
  for (const [re, code] of DIACRITIC_LANGS) if (re.test(s)) return code;
  return '';
}

export async function detectDocLanguage(text, fileFor) {
  const targetFile = fileFor || state.currentFile || '';
  const still = () => !targetFile || state.currentFile === targetFile;
  const src = sourceSetting();
  if (src && src !== 'auto') { if (still()) state.docLang = src; return src; }
  const sample = String(text || '').replace(/\s+/g, ' ').slice(0, 2000);
  if (!sample) return '';
  const guess = guessDocLang(sample);
  if (guess && still()) state.docLang = guess;
  try {
    const r = await apiPost('/api/detect', { text: sample });
    if (r?.lang && still()) state.docLang = r.lang;
  } catch (_) {}
  return state.docLang;
}

export function updateBilingualButton(done, total) {
  const btn = $('#btn-bilingual');
  if (!btn) return;
  btn.classList.toggle('active', bi.mode !== 'off');
  btn.textContent = bi.running && total ? `译 ${done}/${total}`
    : bi.mode === 'dual' ? '双语 ✓' : bi.mode === 'zh' ? '仅译文' : '双语';
}

function resetBiState(clearCache) {
  if (clearCache) { bi.cache.clear(); actions.clearLookupCache?.(); }
  else actions.hideWordTip?.();
  clearBilingualDom();
  bi.mode = 'off';
  document.body.classList.remove('trans-dual', 'trans-zh');
  document.body.classList.add('trans-off');
  updateBilingualButton();
}

export const resetBilingual = () => resetBiState(false);
export const resetBilingualAfterConfigChange = () => resetBiState(true);

export function setBilingualMode(mode, opts) {
  if (mode !== 'off' && !state.translatable) {
    toast('当前文件不支持正文双语；PDF 请用页面上的「双语翻译」', 'warn');
    return;
  }
  if (actions.isTtsActive?.()) actions.stopTts?.();
  bi.mode = mode;
  writeStore(LS.bilingual, mode);
  document.body.classList.remove('trans-off', 'trans-dual', 'trans-zh');
  document.body.classList.add('trans-' + mode);
  updateBilingualButton();
  if (mode === 'off') { clearBilingualDom(); toast('已关闭双语对照'); return; }
  actions.notifyOnboardingStep?.('bilingual');
  translateCurrent(opts);
}

export function clearBilingualDom() {
  abortBiRun();
  bi.gen++;
  bi.running = false;
  $$('#content .bi-lines-host').forEach((el) => {
    const html = bi.originals.get(el);
    if (html != null) el.innerHTML = html;
    el.classList.remove('bi-lines-host');
  });
  bi.originals.clear();
  $$('#content .trans-block').forEach((n) => n.remove());
  $$('#content .trans-src-text').forEach((span) => span.replaceWith(...Array.from(span.childNodes)));
  $$('#content .trans-src, #content .trans-host').forEach((el) => el.classList.remove('trans-src', 'trans-host', 'has-trans'));
  bi.units = [];
  bi.file = null;
  actions.enhanceTts?.();
  notifyMutated(true);
}

export function splitSentences(raw) {
  const text = String(raw || '');
  if (!text.trim()) return [];
  const prot = text
    .replace(/(\d)\.(\d)/g, '$1\u0001$2')
    .replace(/\b([A-Z])\./g, '$1\u0001')
    .replace(/\b(e\.g|i\.e|a\.k\.a|Ph\.D)\./gi, (m) => m.replace(/\./g, '\u0001'))
    .replace(/\b(et al|Fig|Figs|Eq|Eqs|Sec|Secs|Dr|Mr|Mrs|Ms|vs|cf|approx|No|Ref|Refs|Tab|Alg|etc|Inc|Ltd|Corp)\./gi, (m) => m.slice(0, -1) + '\u0001');
  const re = /[^.!?。！？؟۔।॥]+[.!?。！？؟۔।॥]+["'”’)\]]*\s*/g;
  const spans = [];
  let m, last = 0;
  while ((m = re.exec(prot)) !== null) { spans.push([m.index, m.index + m[0].length]); last = m.index + m[0].length; }
  if (last < text.length) spans.push([last, text.length]);

  const out = [];
  for (let [a, b] of spans) {
    while (a < b && /\s/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    if (b > a) out.push({ start: a, end: b, text: text.slice(a, b) });
  }
  const merged = [];
  for (const s of out) {
    if (merged.length && (s.text.length < 15 || !/[A-Za-z0-9]/.test(s.text))) {
      const p = merged[merged.length - 1];
      p.end = s.end;
      p.text = text.slice(p.start, p.end).trim();
    } else merged.push(s);
  }
  return merged;
}

function buildSentenceLines(el, sentences) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let pos = 0;
  while (walker.nextNode()) {
    const n = walker.currentNode, len = (n.nodeValue || '').length;
    if (len) { nodes.push({ node: n, start: pos, end: pos + len }); pos += len; }
  }
  const locate = (offset, isEnd) => {
    for (let i = 0; i < nodes.length; i++) {
      const it = nodes[i];
      if (offset < it.end) return { node: it.node, offset: offset - it.start };
      if (offset === it.end) {
        if (isEnd || i + 1 >= nodes.length) return { node: it.node, offset: it.node.nodeValue.length };
        return { node: nodes[i + 1].node, offset: 0 };
      }
    }
    const last = nodes[nodes.length - 1];
    return last ? { node: last.node, offset: last.node.nodeValue.length } : null;
  };

  const frags = sentences.map((s) => {
    const a = locate(s.start, false), b = locate(s.end, true);
    if (!a || !b) return document.createDocumentFragment();
    try { const r = document.createRange(); r.setStart(a.node, a.offset); r.setEnd(b.node, b.offset); return r.cloneContents(); }
    catch (_) { return document.createDocumentFragment(); }
  });

  const holder = document.createElement('div');
  holder.className = 'bi-lines';
  const lines = sentences.map((s, i) => {
    const en = document.createElement('div');
    en.className = 'bi-en';
    en.appendChild(frags[i]);
    if (typeof actions.makeTtsButton === 'function') en.appendChild(actions.makeTtsButton(s.text, en));
    const zh = document.createElement('div');
    zh.className = 'bi-zh';
    holder.appendChild(en);
    holder.appendChild(zh);
    return { text: s.text, zhEl: zh, enEl: en };
  });
  el.innerHTML = '';
  el.appendChild(holder);
  return lines;
}

export function setTranslatedNodeText(el, zh) {
  const text = String(zh || '');
  const clean = actions.ttsClean ? actions.ttsClean(text) : text.replace(/\s+/g, ' ').trim();
  if (el.dataset.transText === text && (!clean || el.querySelector(':scope > .tts-block-btn'))) return;
  el.dataset.transText = text;
  el.textContent = text;
  if (clean && typeof actions.makeTtsButton === 'function') {
    const read = () => (actions.readableTranslationText ? actions.readableTranslationText(el) : text);
    el.appendChild(actions.makeTtsButton(read, el, { title: '朗读这一段译文', lang: () => targetLang() }));
  }
}

function collectUnits() {
  const units = [];
  const sel = '#content p, #content h1, #content h2, #content h3, #content h4, #content li, #content td, #content th, #content figcaption';
  $$(sel).forEach((el) => {
    if (el.closest(DOM_NON_PROSE_SELECTOR) || (el.tagName === 'LI' && el.querySelector('p, ul, ol')) || el.querySelector('img, video, iframe, pre')) return;
    const raw = el.textContent || '', text = raw.replace(/\s+/g, ' ').trim();
    if (text.length < 2 || (text.match(/\p{L}/gu) || []).length < 2 || shouldSkipTranslation(text)) return;

    if (!/^H[1-4]$/.test(el.tagName)) {
      const sents = splitSentences(raw);
      if (sents.length > 1) {
        const clean = el.cloneNode(true);
        $$('.tts-block-btn', clean).forEach((n) => n.remove());
        bi.originals.set(el, clean.innerHTML);
        const lines = buildSentenceLines(el, sents);
        el.classList.add('bi-lines-host');
        for (const line of lines) {
          units.push({
            el: line.enEl, text: line.text, zh: '',
            fill: (zh) => {
              setTranslatedNodeText(line.zhEl, zh);
              line.zhEl.classList.add('filled');
              if (zh) line.enEl.classList.add('has-trans');
            },
          });
        }
        return;
      }
    }

    const host = el.tagName === 'LI' || el.tagName === 'TD' || el.tagName === 'TH';
    if (host) {
      el.classList.add('trans-src', 'trans-host');
      if (!el.querySelector(':scope > .trans-src-text')) {
        const span = document.createElement('span');
        span.className = 'trans-src-text';
        while (el.firstChild) span.appendChild(el.firstChild);
        el.appendChild(span);
      }
    } else el.classList.add('trans-src');

    let node = null;
    units.push({
      el, text, zh: '',
      fill: (zh) => {
        if (!node) {
          node = document.createElement('span');
          node.className = 'trans-block' + (host ? ' in-host' : '') + (el.tagName === 'TD' || el.tagName === 'TH' ? ' in-cell' : '');
          host ? el.appendChild(node) : el.parentNode?.insertBefore(node, el.nextSibling);
          el.classList.add('has-trans');
        }
        setTranslatedNodeText(node, zh);
      },
    });
  });
  return units;
}

function prioritizeByViewport(units, missing) {
  if (!missing || missing.length <= 1) return { ordered: missing || [], priorityCount: (missing || []).length };
  const firstEl = new Map();
  for (const u of units) if (u?.el && !firstEl.has(u.text)) firstEl.set(u.text, u.el);
  const vh = (typeof window !== 'undefined' && Number(window.innerHeight) > 0) ? window.innerHeight : 900, vc = vh / 2;
  let hasGeom = false;
  const entries = missing.map((text, idx) => {
    let dist = Infinity, inView = false;
    const el = firstEl.get(text);
    if (typeof el?.getBoundingClientRect === 'function') {
      try {
        const r = el.getBoundingClientRect();
        if (r && (r.top || r.bottom || r.height)) {
          hasGeom = true;
          dist = Math.abs((r.top + r.bottom) / 2 - vc);
          inView = r.bottom >= -vh && r.top <= vh * 2;
        }
      } catch (_) {}
    }
    return { text, idx, dist, inView };
  });
  if (!hasGeom) return { ordered: missing, priorityCount: 0 };
  const cmp = (a, b) => (a.dist - b.dist) || (a.idx - b.idx);
  const near = entries.filter((e) => e.inView).sort(cmp);
  const far = entries.filter((e) => !e.inView).sort(cmp);
  return { ordered: near.concat(far).map((e) => e.text), priorityCount: near.length };
}

export async function translateCurrent(opts) {
  if (bi.running || !state.currentFile || !state.translatable) return false;
  const file = state.currentFile;
  if (bi.file !== file || !bi.units.length) { bi.file = file; bi.units = collectUnits(); }
  const units = bi.units;
  if (!units.length) {
    const hasProse = extOf(file) !== 'pdf' && hasReadableProseBlocks();
    bi.mode = 'off'; bi.file = null; bi.units = [];
    document.body.classList.remove('trans-dual', 'trans-zh');
    document.body.classList.add('trans-off');
    updateBilingualButton();
    if (!opts?.autoResume) writeStore(LS.bilingual, 'off');
    if (!hasProse) { state.translatable = false; toast('当前文档没有可翻译的正文段落', 'warn'); }
    else toast('当前文档已是目标语言，无需翻译');
    return false;
  }

  if (bi.mode === 'zh') toast('只显示译文（未翻译的句子仍保留原文）');
  const unitsByText = new Map();
  for (const u of units) {
    if (!u.zh) u.zh = bi.cache.get(u.text) || '';
    if (u.zh) u.fill(u.zh);
    const list = unitsByText.get(u.text) || [];
    list.push(u);
    unitsByText.set(u.text, list);
  }

  const unique = Array.from(unitsByText.keys());
  const missing = unique.filter((t) => !bi.cache.has(t));
  const total = unique.length;
  let done = total - missing.length;
  if (!missing.length) { updateBilingualButton(total, total); notifyMutated(true); return; }

  const gen = ++bi.gen;
  bi.running = true;
  updateBilingualButton(done, total);
  notifyMutated(false);

  const { ordered, priorityCount } = prioritizeByViewport(units, missing);
  abortBiRun();
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  biAbortCtrl = ctrl;
  try {
    const { failed } = await runConcurrentTranslateBatches({
      texts: ordered, dir: state.isWebLocalFile ? '' : dirOf(file), cache: bi.cache,
      concurrency: 3, priorityCount: ordered.length > 40 ? priorityCount : 0,
      firstBatchSize: 8, batchSize: 20, signal: ctrl?.signal,
      isCancelled: () => gen !== bi.gen,
      onBatchDone: ({ filledTexts, got }) => {
        done += got;
        if (gen !== bi.gen) return;
        for (const t of filledTexts) {
          const zh = bi.cache.get(t) || '';
          if (!zh) continue;
          for (const u of unitsByText.get(t) || []) { if (!u.zh) { u.zh = zh; u.fill(zh); } }
        }
        updateBilingualButton(done, total);
        notifyMutated(false);
      },
    });
    if (gen === bi.gen) {
      notifyMutated(true);
      toast(failed ? `双语已生成，但有 ${failed} 句翻译失败，可再次点击「双语」重试` : `逐句双语已生成，共 ${total} 句`, failed ? 'warn' : '');
    }
  } catch (e) {
    if (gen === bi.gen && e?.name !== 'AbortError') toast('翻译失败：' + e.message, 'err');
  } finally {
    if (biAbortCtrl === ctrl) biAbortCtrl = null;
    if (gen === bi.gen) { bi.running = false; updateBilingualButton(done, total); }
  }
}
