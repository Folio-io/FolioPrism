/* ==========================================================================
   FolioPrism（棱阅）—— 语音朗读核心：分块、音色路由、L1 解码缓存与多槽预取
   ========================================================================== */

import { $$, createLruMap } from '../core/dom.js';
import { state, VOICE_BY_LANG, LATIN_TTS_LANGS, runtimeCfg } from '../core/state.js';
import { buildUrl } from '../core/api.js';
import { getSharedAudioCtx, createWebAudioTtsPlayer } from './tts-webaudio.js';
import {
  hasKana, hasHangul, hasHan, hasArabic, hasDevanagari, hasThai, hasCyrillic, splitSentences,
} from './bilingual.js';

export const tts = {
  segments: [], index: -1, mode: 'idle', playing: false, paused: false, loading: false,
  audio: null, audioBaseRate: 1, utterance: null, seq: 0, rate: 1, lastMetric: null,
};

let activeSpeechSettler = null;
const audioBufCache = createLruMap(24);
const prefetchMap = new Map();
const MAX_PREFETCH_SLOTS = 3;

const SCRIPT_CHECKS = [
  [hasKana, 'ja', 'ja-JP'],
  [hasHangul, 'ko', 'ko-KR'],
  [hasArabic, 'ar', 'ar-SA'],
  [hasDevanagari, 'hi', 'hi-IN'],
  [hasThai, 'th', 'th-TH'],
  [hasCyrillic, 'ru', 'ru-RU'],
];

const BROWSER_LANG_MAP = {
  en: 'en-US', fr: 'fr-FR', de: 'de-DE', es: 'es-ES', pt: 'pt-BR',
  it: 'it-IT', nl: 'nl-NL', pl: 'pl-PL', tr: 'tr-TR', vi: 'vi-VN', id: 'id-ID',
};

export const ttsClean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
export const ttsRatePercent = () => Math.max(-50, Math.min(100, Math.round((tts.rate - 1) * 100)));

const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;

function packPieces(parts, maxLen, sepRe) {
  const out = [];
  let buf = '';
  for (const part of parts) {
    if (!buf) { buf = part; continue; }
    const sep = sepRe.test(buf) && /^[A-Za-z0-9"'(\[]/.test(part) ? ' ' : '';
    if (buf.length + sep.length + part.length <= maxLen) buf += sep + part;
    else { out.push(buf); buf = part; }
  }
  if (buf) out.push(buf);
  return out;
}

export function splitLongPiece(text, maxLen) {
  const s = ttsClean(text);
  if (!s) return [];
  if (s.length <= maxLen) return [s];

  const clauses = [];
  s.split(/([,;，；：:、—]+\s*)/).forEach((p, idx) => {
    if (idx % 2 === 0) { if (p) clauses.push(p); }
    else if (clauses.length) clauses[clauses.length - 1] += p;
    else clauses.push(p);
  });

  const hardSplit = (seg) => {
    const res = [];
    let rest = seg.trim();
    while (rest.length > maxLen) {
      let cut = -1;
      for (let i = maxLen, minCut = Math.floor(maxLen * 0.4); i >= minCut; i--) {
        if (/\s/.test(rest[i])) { cut = i; break; }
      }
      if (cut <= 0) cut = maxLen;
      if (cut > 1 && cut < rest.length && isHighSurrogate(rest.charCodeAt(cut - 1)) && isLowSurrogate(rest.charCodeAt(cut))) cut--;
      if (cut === 1 && rest.length >= 2 && isHighSurrogate(rest.charCodeAt(0)) && isLowSurrogate(rest.charCodeAt(1))) cut = 2;
      const head = rest.slice(0, cut).trim();
      if (head) res.push(head);
      rest = rest.slice(cut).trim();
    }
    if (rest) res.push(rest);
    return res;
  };

  const pieces = [];
  let pending = [];
  for (const raw of clauses) {
    const cp = raw.trim();
    if (!cp) continue;
    if (cp.length > maxLen) {
      if (pending.length) { pieces.push(...packPieces(pending, maxLen, /[A-Za-z0-9,;:\-]$/)); pending = []; }
      pieces.push(...hardSplit(cp));
    } else pending.push(cp);
  }
  if (pending.length) pieces.push(...packPieces(pending, maxLen, /[A-Za-z0-9,;:\-]$/));
  return pieces;
}

export function splitTtsChunks(raw, firstMax, restMax) {
  const q = ttsClean(raw);
  if (!q) return [];
  const fMax = Math.max(40, Math.min(1000, firstMax || 160));
  const rMax = Math.max(80, Math.min(1000, restMax || 800));
  const sents = splitSentences(q).map((s) => ttsClean(s.text)).filter(Boolean);
  if (!sents.length) {
    const first = splitLongPiece(q, fMax);
    return first.length <= 1 ? first : [first[0], ...splitLongPiece(first.slice(1).join(' '), rMax)];
  }
  if (sents.length > 1 && sents[0].length < 25 && sents[0].length + 1 + sents[1].length <= fMax) {
    sents.splice(0, 2, sents[0] + ' ' + sents[1]);
  }
  const firstPieces = splitLongPiece(sents[0], fMax);
  const flat = [...firstPieces.slice(1), ...sents.slice(1)].flatMap((p) => splitLongPiece(p, rMax));
  return [firstPieces[0], ...packPieces(flat, rMax, /[A-Za-z0-9.,!?;:'")\]\-]$/)];
}

export function ttsVoiceFor(text, langHint) {
  const s = String(text || ''), hint = langHint || state.docLang || '', cfg = runtimeCfg.tts || {};
  for (const [fn, key] of SCRIPT_CHECKS) if (fn(s)) return VOICE_BY_LANG[key];
  if (hasHan(s)) {
    if (/^ja\b/i.test(hint)) return VOICE_BY_LANG.ja;
    if (/^zh-TW/i.test(hint)) return VOICE_BY_LANG['zh-TW'];
    return cfg.voiceZh || VOICE_BY_LANG['zh-CN'];
  }
  const rawBase = hint.toLowerCase().split('-')[0];
  const lang = LATIN_TTS_LANGS.has(rawBase) ? rawBase : 'en';
  return lang === 'en' ? (cfg.voiceEn || VOICE_BY_LANG.en) : (VOICE_BY_LANG[lang] || cfg.voiceEn || VOICE_BY_LANG.en);
}

export function browserLangFor(text, langHint) {
  const s = String(text || ''), hint = langHint || state.docLang || '';
  for (const [fn, , bcp] of SCRIPT_CHECKS) if (fn(s)) return bcp;
  if (hasHan(s)) return /^ja\b/i.test(hint) ? 'ja-JP' : (/^zh-TW/i.test(hint) ? 'zh-TW' : 'zh-CN');
  return BROWSER_LANG_MAP[hint.toLowerCase().split('-')[0]] || 'en-US';
}

function buildTtsUrl(text, voice, rate, lang) {
  return buildUrl('/api/tts', { text, voice, rate, lang }).toString();
}

function abortPrefetches() {
  for (const entry of prefetchMap.values()) { try { entry.ctrl?.abort(); } catch (_) {} }
  prefetchMap.clear();
}

export function prefetchTtsUrl(text, langHint) {
  const q = ttsClean(text);
  if (!q || q.length > 1200 || typeof fetch !== 'function') return;
  try {
    const lang = langHint || state.docLang || '';
    const u = buildTtsUrl(q, ttsVoiceFor(q, lang), ttsRatePercent(), lang);
    if (audioBufCache.has(u) || prefetchMap.has(u)) return;
    while (prefetchMap.size >= MAX_PREFETCH_SLOTS) {
      const oldestKey = prefetchMap.keys().next().value;
      const oldest = prefetchMap.get(oldestKey);
      prefetchMap.delete(oldestKey);
      try { oldest?.ctrl?.abort(); } catch (_) {}
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const entry = { ctrl };
    prefetchMap.set(u, entry);
    fetch(u, ctrl ? { signal: ctrl.signal } : undefined)
      .then((res) => (res?.ok && typeof res.arrayBuffer === 'function' ? res.arrayBuffer() : null))
      .then((ab) => {
        if (!ab?.byteLength) return;
        const ctx = getSharedAudioCtx();
        if (!ctx || typeof ctx.decodeAudioData !== 'function') return;
        return ctx.decodeAudioData(ab).then((buf) => { if (buf?.duration > 0) audioBufCache.set(u, buf); });
      })
      .catch(() => {})
      .finally(() => { if (prefetchMap.get(u) === entry) prefetchMap.delete(u); });
  } catch (_) {}
}

export function stopPlayback(opts) {
  tts.seq++;
  if (activeSpeechSettler) {
    const settle = activeSpeechSettler;
    activeSpeechSettler = null;
    settle('cancelled');
  }
  if (!opts?.keepPrefetch) abortPrefetches();
  if (tts.audio) {
    try { tts.audio.pause(); tts.audio.removeAttribute('src'); tts.audio.load(); } catch (_) {}
    tts.audio = null;
  }
  if (typeof window !== 'undefined' && window.speechSynthesis) {
    try { window.speechSynthesis.cancel(); } catch (_) {}
  }
  tts.utterance = null;
  return tts.seq;
}

export function clearTtsCurrent() {
  $$('.tts-current').forEach((el) => el.classList.remove('tts-current'));
}

export function setTtsCurrent(el) {
  clearTtsCurrent();
  if (!el) return;
  el.classList.add('tts-current');
  const r = el.getBoundingClientRect();
  if (r.top < 80 || r.bottom > window.innerHeight - 150) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

export function readableText(el) {
  const clone = el.cloneNode(true);
  $$('.trans-block, .bi-zh, .tts-block-btn', clone).forEach((n) => n.remove());
  return ttsClean(clone.textContent);
}

export function readableTranslationText(el) {
  if (!el) return '';
  if (el.dataset?.transText) return ttsClean(el.dataset.transText);
  const clone = el.cloneNode(true);
  $$('.tts-block-btn', clone).forEach((n) => n.remove());
  return ttsClean(clone.textContent);
}

export function speakWithBrowser(text, opts) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') return resolve({ how: 'none' });
    const u = new SpeechSynthesisUtterance(text);
    u.lang = browserLangFor(text, opts?.lang);
    u.rate = opts?.rateMultiplier || tts.rate;
    const base = u.lang.split('-')[0].toLowerCase();
    const v = (window.speechSynthesis.getVoices() || []).find((x) => String(x.lang || '').toLowerCase().startsWith(base));
    if (v) u.voice = v;
    tts.utterance = u;
    let settled = false;
    const done = (how) => { if (!settled) { settled = true; resolve({ how }); } };
    u.onstart = () => { if (typeof opts?.onStart === 'function') opts.onStart('speech'); };
    u.onend = () => done('speech');
    u.onerror = () => done('none');
    try { window.speechSynthesis.speak(u); } catch (_) { done('none'); }
  });
}

export function playSpeech(text, opts = {}) {
  const { seq, onStart } = opts;
  const langHint = opts.lang || state.docLang || '';
  const voice = opts.voice || ttsVoiceFor(text, langHint);
  const rate = opts.rate != null ? opts.rate : ttsRatePercent();

  return new Promise((resolve) => {
    let settled = false, started = false, fallbackStarted = false;
    const done = (how) => {
      if (settled) return;
      settled = true;
      if (activeSpeechSettler === done) activeSpeechSettler = null;
      resolve({ how });
    };
    activeSpeechSettler = done;

    const fireStart = (how) => {
      if (started || settled || seq !== tts.seq || tts.paused) return;
      started = true;
      try { onStart?.(how); } catch (_) {}
    };

    const fallback = () => {
      if (fallbackStarted) return;
      fallbackStarted = true;
      if (seq !== tts.seq) return done('cancelled');
      tts.audio = null;
      speakWithBrowser(text, { rateMultiplier: tts.rate, lang: langHint, onStart: fireStart }).then((r) => done(r.how));
    };

    let url;
    try { url = buildTtsUrl(text, voice, rate, langHint); } catch (_) { return fallback(); }

    const startHtmlAudio = () => {
      if (settled || seq !== tts.seq) return done('cancelled');
      const audio = new Audio(url);
      audio.preload = 'auto';
      tts.audio = audio;
      tts.audioBaseRate = tts.rate;
      const onFail = () => { if (seq !== tts.seq) done('cancelled'); else if (!tts.paused) fallback(); };
      audio.onplaying = () => fireStart('audio');
      audio.onended = () => done('audio');
      audio.onerror = onFail;
      audio.play().catch(onFail);
    };

    const ctx = getSharedAudioCtx();
    if (ctx) {
      tts.audioBaseRate = tts.rate;
      const cachedBuf = audioBufCache.get(url) || null;
      tts.audio = createWebAudioTtsPlayer(ctx, url, {
        buffer: cachedBuf,
        onDecoded: (buf) => { if (buf?.duration > 0) audioBufCache.set(url, buf); },
        onPlaying: () => fireStart('audio'),
        onEnded: () => done('audio'),
        onFallback: () => {
          if (seq !== tts.seq) return done('cancelled');
          if (tts.paused) return;
          if (started) return fallback();
          startHtmlAudio();
        },
        onFatal: () => {
          if (seq !== tts.seq) return done('cancelled');
          if (!tts.paused) fallback();
        },
      });
      return;
    }
    startHtmlAudio();
  });
}
