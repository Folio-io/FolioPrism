/* ==========================================================================
   FolioPrism（棱阅）—— 语音朗读交互：悬停预热、整篇播放栏与 PDF 朗读编排
   ========================================================================== */

import { $, $$, onId, extOf, toast } from '../core/dom.js';
import { state, pdfPagesCache, actions } from '../core/state.js';
import { DOM_NON_PROSE_SELECTOR, hasReadableProseBlocks } from '../renderers/prose.js';
import { loadPdfPagesCached, loadPdfTextCached } from '../renderers/pdf-extract.js';
import {
  tts, ttsClean, splitLongPiece, splitTtsChunks, prefetchTtsUrl, ttsVoiceFor,
  ttsRatePercent, stopPlayback, clearTtsCurrent, setTtsCurrent,
  readableText, readableTranslationText, playSpeech,
} from './tts-audio.js';
import { bi, targetLang, detectDocLanguage, splitSentences } from './bilingual.js';
import { loadTranslateStatus } from './settings.js';
import { wordTip, resetWordTipKeepalive } from './lookup.js';

const TTS_ERR_MSG = '语音引擎不可用，请检查网络或在「翻译设置…」里点击「安装 / 修复语音引擎」';
const PROSE_SEL = '#content h1, #content h2, #content h3, #content h4, #content p, #content li, #content figcaption';
let ttsLoadToken = 0;

function recordMetricStart(how) {
  if (!tts.lastMetric || tts.lastMetric.playingAt) return;
  const now = performance.now();
  tts.lastMetric.playingAt = now;
  tts.lastMetric.latencyMs = Math.round((now - tts.lastMetric.triggerAt) * 100) / 100;
  tts.lastMetric.how = how;
}

export function makeTtsButton(getText, el, opts) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tts-block-btn';
  const label = opts?.title || '朗读这一段';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  const readInputs = () => ({
    text: typeof getText === 'function' ? getText() : getText,
    lang: typeof opts?.lang === 'function' ? opts.lang() : (opts?.lang || ''),
  });
  let hoverTimer = null;
  btn.addEventListener('mouseenter', () => {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      const { text, lang } = readInputs();
      const first = splitTtsChunks(text)[0];
      if (first) prefetchTtsUrl(first, lang);
    }, 220);
  });
  btn.addEventListener('mouseleave', () => { clearTimeout(hoverTimer); hoverTimer = null; });
  btn.addEventListener('click', (e) => {
    clearTimeout(hoverTimer); hoverTimer = null;
    e.preventDefault();
    e.stopPropagation();
    const { text, lang } = readInputs();
    if (text) speakOne(text, el, lang ? { lang } : undefined);
  });
  return btn;
}

export function enhanceTts() {
  $$(PROSE_SEL).forEach((el) => {
    if (el.closest(DOM_NON_PROSE_SELECTOR) || el.querySelector(':scope > .tts-block-btn') || el.querySelector('p, ul, ol, img, video, iframe, pre')) return;
    if (readableText(el)) el.appendChild(makeTtsButton(() => readableText(el), el));
  });
}

export async function speakOne(text, el, opts) {
  const q = ttsClean(text);
  if (!q) return;
  actions.notifyOnboardingStep?.('audio');
  const langHint = opts?.lang || '';
  const triggerAt = performance.now();
  const chunks = splitTtsChunks(q);
  if (!chunks.length) return;

  const seq = stopPlayback({ keepPrefetch: true });
  ttsLoadToken++;
  Object.assign(tts, {
    loading: false, mode: 'single', playing: true, paused: false, index: -1, segments: [],
    lastMetric: {
      mode: 'single', textLength: q.length, chunks: chunks.length, firstChunkLength: chunks[0].length,
      voice: ttsVoiceFor(chunks[0], langHint), triggerAt, playingAt: 0, latencyMs: null, how: 'pending',
    },
  });
  setTtsCurrent(el || null);
  const bar = $('#tts-bar');
  if (bar) bar.hidden = true;
  $('#btn-read')?.classList.remove('active');

  for (let k = 0; k < chunks.length; k++) {
    if (seq !== tts.seq) return;
    const r = await playSpeech(chunks[k], {
      seq, lang: langHint,
      onStart: (how) => {
        if (seq !== tts.seq) return;
        if (k === 0) recordMetricStart(how);
        if (chunks[k + 1]) prefetchTtsUrl(chunks[k + 1], langHint);
        if (chunks[k + 2]) prefetchTtsUrl(chunks[k + 2], langHint);
      },
    });
    if (seq !== tts.seq || r.how === 'cancelled') return;
    if (r.how === 'none') {
      if (tts.lastMetric?.how === 'pending') tts.lastMetric.how = 'none';
      tts.playing = false;
      clearTtsCurrent();
      toast(TTS_ERR_MSG, 'err');
      return;
    }
    if (k === 0 && tts.lastMetric?.how === 'pending') tts.lastMetric.how = r.how;
  }

  if (seq === tts.seq) { tts.playing = false; clearTtsCurrent(); }
}

export async function buildArticleSegments() {
  const file = state.currentFile;
  if (!file) return [];
  const segs = [];
  const pushSentence = (raw, extra) => {
    splitLongPiece(raw, segs.length === 0 ? 160 : 800).forEach((piece) => {
      if (/\p{L}/u.test(piece)) segs.push(Object.assign({ text: piece }, extra || {}));
    });
  };
  const pushText = (raw, extra) => splitSentences(raw).forEach((s) => pushSentence(s.text, extra));

  if (extOf(file) === 'pdf') {
    if (state.pdfFlow?.active) {
      return state.pdfFlow.collectSegments(state.pdfFlow.consumePendingPage?.() ?? null);
    }
    let pagesData = null;
    if (state.pdfFlow?.isLocal && typeof state.pdfFlow.extractPages === 'function') {
      pagesData = await state.pdfFlow.extractPages();
    } else if (pdfPagesCache.has(file) || typeof window.FolioPdfLayout?.extractPageBlocks === 'function') {
      try { pagesData = await loadPdfPagesCached(file, { localOnly: true }); } catch (_) {}
    }
    if (Array.isArray(pagesData?.pages)) {
      if (pagesData.lang) state.docLang = pagesData.lang;
      else if (pagesData.sample) detectDocLanguage(pagesData.sample, file);
      pagesData.pages.forEach((pg, i) => {
        const page = pg.page || (i + 1);
        (pg.blocks || []).forEach((b) => {
          const text = ttsClean(b.text);
          if (text) pushText(text, { page });
        });
      });
      return segs;
    }
    if (state.isWebLocalFile) return segs;
    const data = await loadPdfTextCached(file);
    if (data.lang) state.docLang = data.lang;
    (data.pages || []).forEach((pageText, i) => {
      const text = ttsClean(String(pageText || '').replace(/-\s*\n\s*/g, ''));
      if (text) pushText(text, { page: i + 1 });
    });
    return segs;
  }

  const zhOnly = bi.mode === 'zh', tgtLang = targetLang();
  $$(PROSE_SEL).forEach((el) => {
    if (el.closest(DOM_NON_PROSE_SELECTOR) || (el.tagName === 'LI' && el.querySelector('p, ul, ol')) || el.querySelector('img, video, iframe, pre')) return;
    if (el.classList.contains('bi-lines-host')) {
      $$('.bi-en', el).forEach((en) => {
        if (zhOnly) {
          const sib = en.nextElementSibling || en.nextSibling;
          const zhEl = sib?.classList?.contains('bi-zh') ? sib : null;
          const zhText = readableTranslationText(zhEl);
          if (zhText) { pushSentence(zhText, { el: zhEl, lang: tgtLang }); return; }
        }
        const t = readableText(en);
        if (t) pushSentence(t, { el: en });
      });
      return;
    }
    if (zhOnly && el.classList.contains('has-trans')) {
      const transEl = el.classList.contains('trans-host')
        ? el.querySelector(':scope > .trans-block')
        : ((el.nextElementSibling || el.nextSibling)?.classList?.contains('trans-block') ? (el.nextElementSibling || el.nextSibling) : null);
      const transText = readableTranslationText(transEl);
      if (transText) { pushText(transText, { el: transEl, lang: tgtLang }); return; }
    }
    const text = readableText(el);
    if (text) pushText(text, { el });
  });
  return segs;
}

export function updateTtsBar(seg) {
  const bar = $('#tts-bar');
  if (!bar) return;
  bar.hidden = false;
  $('#tts-caption').textContent = seg?.text ? seg.text.slice(0, 200) : '';
  $('#tts-count').textContent = tts.index >= 0
    ? `第 ${tts.index + 1} / ${tts.segments.length} 句${seg?.page ? ` · 第 ${seg.page} 页` : ''}` : '';
  $('#tts-play').textContent = tts.paused ? '▶' : '⏸';
  $('#btn-read').classList.add('active');
}

export function playSegment(i) {
  if (!tts.segments.length) return;
  if (i < 0 || i >= tts.segments.length) return finishArticle();
  const triggerAt = performance.now();
  const seq = stopPlayback({ keepPrefetch: true });
  Object.assign(tts, { mode: 'article', index: i, playing: true, paused: false });

  const seg = tts.segments[i];
  tts.lastMetric = {
    mode: 'article', index: i, textLength: seg.text.length, chunks: tts.segments.length,
    firstChunkLength: seg.text.length, voice: ttsVoiceFor(seg.text, seg.lang),
    triggerAt, playingAt: 0, latencyMs: null, how: 'pending',
  };
  setTtsCurrent(seg.el || null);
  updateTtsBar(seg);

  playSpeech(seg.text, {
    seq, rate: ttsRatePercent(), lang: seg.lang || '',
    onStart: (how) => {
      if (seq !== tts.seq) return;
      recordMetricStart(how);
      for (const offset of [1, 2]) {
        const upcoming = tts.segments[i + offset];
        if (upcoming) prefetchTtsUrl(upcoming.text, upcoming.lang);
      }
    },
  }).then((r) => {
    if (seq !== tts.seq) return;
    if (r.how === 'none') {
      if (tts.lastMetric?.how === 'pending') tts.lastMetric.how = 'none';
      toast(TTS_ERR_MSG, 'err');
      stopTts();
      return;
    }
    if (tts.mode === 'article' && tts.playing && !tts.paused) playSegment(i + 1);
  });
}

export function toggleTtsPause() {
  if (tts.mode !== 'article' || !tts.segments.length) return startArticle();
  if (tts.audio) {
    if (tts.paused) {
      tts.paused = false; tts.playing = true;
      if (tts.audio.error) return playSegment(tts.index);
      tts.audio.play().catch((err) => {
        if (!tts.paused && err?.name !== 'AbortError' && tts.index >= 0 && tts.mode === 'article') playSegment(tts.index);
      });
    } else {
      tts.paused = true; tts.playing = false;
      try { tts.audio.pause(); } catch (_) {}
    }
  } else if (tts.utterance && window.speechSynthesis) {
    tts.paused ? window.speechSynthesis.resume() : window.speechSynthesis.pause();
    tts.paused = !tts.paused;
    tts.playing = !tts.paused;
  } else if (tts.index >= 0) {
    return playSegment(tts.index);
  }
  updateTtsBar(tts.segments[tts.index] || null);
}

export function nextTts(delta) {
  if (!tts.segments.length) return;
  playSegment(Math.max(0, Math.min(tts.segments.length - 1, tts.index + delta)));
}

export function stopTts() {
  ttsLoadToken++;
  stopPlayback();
  Object.assign(tts, { mode: 'idle', segments: [], index: -1, playing: false, paused: false, loading: false, lastMetric: null });
  clearTtsCurrent();
  const bar = $('#tts-bar');
  if (bar) bar.hidden = true;
  $('#btn-read')?.classList.remove('active');
}

export function finishArticle() {
  stopTts();
  toast('朗读完成');
}

export async function startArticle() {
  if (tts.loading) return;
  if (tts.mode === 'article' && (tts.playing || tts.paused)) return toggleTtsPause();
  if (!state.currentFile || (extOf(state.currentFile) !== 'pdf' && !hasReadableProseBlocks())) {
    stopTts();
    toast('当前文档没有可朗读的正文段落', 'warn');
    return;
  }
  const token = stopPlayback(), loadToken = ++ttsLoadToken;
  Object.assign(tts, { loading: true, lastMetric: null, mode: 'article', segments: [], index: -1, playing: false, paused: false });
  clearTtsCurrent();
  const bar = $('#tts-bar');
  if (bar) bar.hidden = false;
  $('#tts-caption').textContent = '正在准备语音…';
  $('#tts-count').textContent = '';
  $('#btn-read').classList.add('active');

  try {
    const segs = await buildArticleSegments();
    if (token !== tts.seq) return;
    if (!segs.length) { stopTts(); toast('这一页没有可朗读的文字'); return; }
    tts.segments = segs;
    playSegment(0);
  } catch (e) {
    if (token !== tts.seq) return;
    stopTts();
    toast(e.status === 409
      ? 'PDF 朗读需要先安装 PDF 引擎（普通文档可独立安装语音引擎）：顶部菜单「视图 → 翻译设置…」→ 安装 / 修复 PDF 引擎'
      : '朗读失败：' + e.message, 'err');
  } finally {
    if (loadToken === ttsLoadToken) tts.loading = false;
  }
}

export function initTts() {
  loadTranslateStatus();
  onId('btn-read', 'click', startArticle);
  onId('tts-play', 'click', toggleTtsPause);
  onId('tts-prev', 'click', () => nextTts(-1));
  onId('tts-next', 'click', () => nextTts(1));
  onId('tts-stop', 'click', stopTts);
  onId('tts-rate', 'change', () => {
    const v = parseFloat($('#tts-rate').value) || 1;
    tts.rate = v;
    if (tts.audio && tts.audioBaseRate > 0) {
      try { tts.audio.playbackRate = Math.min(4, Math.max(0.25, v / tts.audioBaseRate)); } catch (_) {}
    }
  });
  onId('wt-speak', 'click', () => {
    resetWordTipKeepalive();
    const word = wordTip.data?.word || $('#wt-word').textContent;
    if (word) speakOne(word, null);
  });
  window.addEventListener('beforeunload', () => stopPlayback());
}
