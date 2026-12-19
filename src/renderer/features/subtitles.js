/* ==========================================================================
   FolioPrism（棱阅）—— 音视频外挂字幕（.srt / .vtt）联动与系统媒体键
   ========================================================================== */

import { $, escapeHtml, baseName } from '../core/dom.js';
import { api } from '../core/api.js';

const MAX_SUB_CUES = 10000;
const ENTITY_MAP = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const MS_ACTIONS = ['play', 'pause', 'seekbackward', 'seekforward', 'seekto'];
let activeCleanup = null, mountSeq = 0;

export function parseTimestampToSec(raw) {
  const m = String(raw || '').trim().replace(',', '.').match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!m) return NaN;
  const min = parseInt(m[2], 10), sec = parseInt(m[3], 10);
  if (min >= 60 || sec >= 60) return NaN;
  return (m[1] ? parseInt(m[1], 10) : 0) * 3600 + min * 60 + sec + (m[4] ? parseInt(m[4].padEnd(3, '0'), 10) : 0) / 1000;
}

export function formatCueTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return h > 0 ? `${h}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
}

export function cleanSubtitleText(raw) {
  return String(raw || '')
    .replace(/\{\\[^}]*\}/g, '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<\/?[^>]+>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/gi, (m) => ENTITY_MAP[m.toLowerCase()] || m)
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

export function parseSubtitles(rawText) {
  const cues = [];
  for (const blk of String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    if (cues.length >= MAX_SUB_CUES) break;
    const lines = blk.split('\n').map((l) => l.trimEnd());
    const head = lines[0]?.trim();
    if (!head || /^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(head)) continue;
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx < 0) continue;
    const parts = lines[tIdx].trim().split(/\s*-->\s*/);
    if (parts.length < 2) continue;
    const start = parseTimestampToSec(parts[0].split(/\s+/)[0]), end = parseTimestampToSec(parts[1].split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const body = cleanSubtitleText(lines.slice(tIdx + 1).join('\n'));
    if (body) cues.push({ start, end, text: body, lines: body.split('\n') });
  }
  return cues.sort((a, b) => a.start - b.start);
}

export function findActiveCueIndex(cues, currentSec) {
  if (!Array.isArray(cues) || !cues.length || !Number.isFinite(currentSec)) return -1;
  let lo = 0, hi = cues.length - 1, cand = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= currentSec) { cand = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return cand >= 0 && currentSec <= cues[cand].end + 0.05 ? cand : -1;
}

function setMediaSession(mediaEl, title) {
  try {
    const ms = typeof navigator !== 'undefined' && navigator.mediaSession;
    if (typeof ms?.setActionHandler !== 'function') return;
    if (!mediaEl) {
      for (const a of MS_ACTIONS) try { ms.setActionHandler(a, null); } catch (_) {}
      if ('metadata' in ms) ms.metadata = null;
      return;
    }
    if (typeof MediaMetadata === 'function') ms.metadata = new MediaMetadata({ title: title || 'FolioPrism Media', artist: 'FolioPrism' });
    const handlers = {
      play: () => { try { mediaEl.play(); } catch (_) {} },
      pause: () => { try { mediaEl.pause(); } catch (_) {} },
      seekbackward: (d) => { mediaEl.currentTime = Math.max(0, (mediaEl.currentTime || 0) - (Number(d?.seekOffset) || 10)); },
      seekforward: (d) => { mediaEl.currentTime = Math.min(Number.isFinite(mediaEl.duration) ? mediaEl.duration : Infinity, (mediaEl.currentTime || 0) + (Number(d?.seekOffset) || 10)); },
      seekto: (d) => { if (Number.isFinite(d?.seekTime)) mediaEl.currentTime = Math.max(0, d.seekTime); },
    };
    for (const [k, fn] of Object.entries(handlers)) ms.setActionHandler(k, fn);
  } catch (_) {}
}

export function teardownSubtitles() {
  mountSeq++;
  const fn = activeCleanup; activeCleanup = null;
  if (typeof fn === 'function') try { fn(); } catch (_) {}
  setMediaSession(null);
}

export async function mountSubtitlesForMedia(info, opts = {}) {
  teardownSubtitles();
  const seq = ++mountSeq, content = $('#content'), mediaEl = content?.querySelector?.('video, audio');
  if (!mediaEl) return;
  setMediaSession(mediaEl, baseName(info?.filePath || ''));

  let tracks = [];
  if (info?.filePath && !info.isLocal && !String(info.filePath).startsWith('__onboarding__/')) {
    try {
      const data = await api('/api/subtitles?path=' + encodeURIComponent(info.filePath));
      if (seq !== mountSeq) return;
      if (Array.isArray(data?.tracks)) {
        tracks = data.tracks.map((t) => ({ name: t.name || '字幕', lang: t.lang || '', cues: parseSubtitles(t.text || '') })).filter((t) => t.cues.length);
      }
    } catch (_) {}
  }
  if (seq !== mountSeq) return;

  const panel = document.createElement('section');
  panel.className = 'sub-panel'; panel.id = 'sub-panel';
  panel.innerHTML =
    '<div class="sub-head"><span class="sub-title">外挂字幕（.srt / .vtt）</span>' +
    '<select class="sub-select" id="sub-track-select" aria-label="选择字幕轨"></select>' +
    '<label class="btn btn-mini sub-load-btn">载入本地字幕<input type="file" id="sub-local-input" accept=".srt,.vtt" hidden></label></div>' +
    '<div class="sub-list" id="sub-list"></div>';
  content.appendChild(panel);

  const selectEl = panel.querySelector('#sub-track-select'), listEl = panel.querySelector('#sub-list'), localInput = panel.querySelector('#sub-local-input');
  let activeTrackIdx = 0, lastCueIdx = -1, cueNodes = [];

  function renderTrack() {
    if (!listEl || !selectEl) return;
    selectEl.innerHTML = tracks.length
      ? tracks.map((t, i) => `<option value="${i}">${escapeHtml(t.name)}${t.lang ? ` (${escapeHtml(t.lang)})` : ''}</option>`).join('')
      : '<option value="-1">未检测到同目录字幕</option>';
    selectEl.disabled = !tracks.length;
    if (tracks.length) selectEl.value = String(activeTrackIdx);
    listEl.innerHTML = ''; cueNodes = []; lastCueIdx = -1;
    const track = tracks[activeTrackIdx];
    if (!track?.cues.length) {
      listEl.innerHTML = '<div class="sub-empty muted">将同名 .srt / .vtt 放到视频同目录，或点击右上角手动载入。</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    track.cues.forEach((cue, idx) => {
      const row = document.createElement('div');
      row.className = 'sub-cue'; row.dataset.idx = String(idx); row.dataset.start = String(cue.start);
      row.innerHTML = `<span class="sub-time">${escapeHtml(formatCueTime(cue.start))}</span>` +
        `<div class="sub-text">${cue.lines.map((l) => `<div>${escapeHtml(l)}</div>`).join('')}</div>` +
        '<button class="btn btn-mini sub-quote-btn" type="button" title="插入时间戳与字幕到伴读笔记">+ 笔记</button>';
      frag.appendChild(row); cueNodes.push(row);
    });
    listEl.appendChild(frag);
  }

  const onListClick = (e) => {
    const row = e.target?.closest?.('.sub-cue'), cue = row ? tracks[activeTrackIdx]?.cues[parseInt(row.dataset.idx || '-1', 10)] : null;
    if (!cue) return;
    if (e.target.closest('.sub-quote-btn')) {
      e.stopPropagation();
      opts.onQuote?.(`[${formatCueTime(cue.start)}] ${cue.text.replace(/\n+/g, ' / ')}`);
      return;
    }
    try { const sel = window?.getSelection?.(); if (sel && !sel.isCollapsed && String(sel.toString() || '').trim()) return; } catch (_) {}
    mediaEl.currentTime = cue.start;
  };

  const onTimeUpdate = () => {
    const track = tracks[activeTrackIdx];
    if (!track?.cues.length) return;
    const idx = findActiveCueIndex(track.cues, mediaEl.currentTime);
    if (idx === lastCueIdx) return;
    if (lastCueIdx >= 0) cueNodes[lastCueIdx]?.classList.remove('active');
    lastCueIdx = idx;
    if (idx >= 0 && cueNodes[idx]) {
      cueNodes[idx].classList.add('active');
      try { cueNodes[idx].scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); } catch (_) {}
    }
  };

  const onSelectChange = () => { activeTrackIdx = Math.max(0, parseInt(selectEl.value, 10) || 0); renderTrack(); onTimeUpdate(); };
  const onLocalLoad = async () => {
    const file = localInput?.files?.[0]; if (!file) return;
    try {
      const cues = parseSubtitles(await file.text());
      if (!cues.length) return;
      tracks.push({ name: file.name, lang: 'local', cues });
      activeTrackIdx = tracks.length - 1; renderTrack(); onTimeUpdate();
    } catch (_) {}
  };

  listEl?.addEventListener('click', onListClick);
  selectEl?.addEventListener('change', onSelectChange);
  localInput?.addEventListener('change', onLocalLoad);
  mediaEl.addEventListener('timeupdate', onTimeUpdate);
  renderTrack();

  activeCleanup = () => {
    mediaEl.removeEventListener('timeupdate', onTimeUpdate);
    listEl?.removeEventListener('click', onListClick);
    selectEl?.removeEventListener('change', onSelectChange);
    localInput?.removeEventListener('change', onLocalLoad);
    panel.parentNode?.removeChild(panel);
  };
}
