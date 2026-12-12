/* ==========================================================================
   FolioPrism（棱阅）—— 音视频外挂字幕（.srt / .vtt）联动与系统媒体键
   ========================================================================== */

import { $, escapeHtml, baseName } from '../core/dom.js';
import { api } from '../core/api.js';

const MAX_SUB_CUES = 10000;

let activeCleanup = null;
let mountSeq = 0;

/**
 * 解析 SRT / WebVTT 时间戳为秒数，支持 HH:MM:SS,mmm / HH:MM:SS.mmm / MM:SS.mmm
 */
export function parseTimestampToSec(raw) {
  const s = String(raw || '').trim().replace(',', '.');
  const m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!m) return NaN;
  const h = m[1] ? parseInt(m[1], 10) : 0;
  const min = parseInt(m[2], 10);
  const sec = parseInt(m[3], 10);
  const ms = m[4] ? parseInt(m[4].padEnd(3, '0'), 10) : 0;
  if (min >= 60 || sec >= 60) return NaN;
  return h * 3600 + min * 60 + sec + ms / 1000;
}

export function formatCueTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

/**
 * 清洗字幕正文中的 ASS 样式标签与任意 HTML 标签（防 XSS 注入，只保留纯文本与换行）
 */
export function cleanSubtitleText(raw) {
  return String(raw || '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/?[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * 解析 .srt / .vtt 字幕为规范化的时间轴数组 [{ start, end, text, lines }]
 */
export function parseSubtitles(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = text.split(/\n{2,}/);
  const cues = [];
  for (const blk of blocks) {
    if (cues.length >= MAX_SUB_CUES) break;
    const lines = blk.split('\n').map((l) => l.trimEnd());
    if (!lines.length) continue;
    const head = lines[0].trim();
    if (!head || /^WEBVTT\b/i.test(head) || /^(NOTE|STYLE|REGION)\b/i.test(head)) continue;

    let timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;
    const timeLine = lines[timeIdx].trim();
    const parts = timeLine.split(/\s*-->\s*/);
    if (parts.length < 2) continue;
    const start = parseTimestampToSec(parts[0].split(/\s+/)[0]);
    const end = parseTimestampToSec(parts[1].split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;

    const body = cleanSubtitleText(lines.slice(timeIdx + 1).join('\n'));
    if (!body) continue;
    cues.push({ start, end, text: body, lines: body.split('\n') });
  }
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

/**
 * O(log N) 二分查找当前播放秒数对应的字幕索引，无匹配返回 -1
 */
export function findActiveCueIndex(cues, currentSec) {
  if (!Array.isArray(cues) || !cues.length || !Number.isFinite(currentSec)) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  let cand = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= currentSec) {
      cand = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (cand >= 0 && currentSec <= cues[cand].end + 0.05) return cand;
  return -1;
}

function clearMediaSession() {
  try {
    const ms = typeof navigator !== 'undefined' && navigator.mediaSession;
    if (!ms || typeof ms.setActionHandler !== 'function') return;
    for (const act of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto']) {
      try { ms.setActionHandler(act, null); } catch (_) { /* ignore */ }
    }
    if ('metadata' in ms) ms.metadata = null;
  } catch (_) { /* ignore */ }
}

function bindMediaSession(mediaEl, title) {
  try {
    const ms = typeof navigator !== 'undefined' && navigator.mediaSession;
    if (!ms || typeof ms.setActionHandler !== 'function') return;
    if (typeof MediaMetadata === 'function') {
      ms.metadata = new MediaMetadata({ title: title || 'FolioPrism Media', artist: 'FolioPrism' });
    }
    ms.setActionHandler('play', () => { try { mediaEl.play(); } catch (_) { /* ignore */ } });
    ms.setActionHandler('pause', () => { try { mediaEl.pause(); } catch (_) { /* ignore */ } });
    ms.setActionHandler('seekbackward', (d) => {
      const offset = (d && Number(d.seekOffset)) || 10;
      mediaEl.currentTime = Math.max(0, (mediaEl.currentTime || 0) - offset);
    });
    ms.setActionHandler('seekforward', (d) => {
      const offset = (d && Number(d.seekOffset)) || 10;
      const dur = Number.isFinite(mediaEl.duration) ? mediaEl.duration : Infinity;
      mediaEl.currentTime = Math.min(dur, (mediaEl.currentTime || 0) + offset);
    });
    ms.setActionHandler('seekto', (d) => {
      if (d && Number.isFinite(d.seekTime)) mediaEl.currentTime = Math.max(0, d.seekTime);
    });
  } catch (_) { /* ignore */ }
}

export function teardownSubtitles() {
  mountSeq++;
  if (typeof activeCleanup === 'function') {
    const fn = activeCleanup;
    activeCleanup = null;
    try { fn(); } catch (_) { /* ignore */ }
  }
  clearMediaSession();
}

function hasNonCollapsedSelection() {
  try {
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    return Boolean(sel && !sel.isCollapsed && String(sel.toString() || '').trim().length > 0);
  } catch (_) {
    return false;
  }
}

export async function mountSubtitlesForMedia(info, opts = {}) {
  teardownSubtitles();
  const seq = ++mountSeq;
  const content = $('#content');
  if (!content) return;
  const mediaEl = content.querySelector('video, audio');
  if (!mediaEl) return;

  const title = baseName((info && info.filePath) || '');
  bindMediaSession(mediaEl, title);

  let tracks = [];
  if (info && info.filePath && !info.isLocal && !String(info.filePath).startsWith('__onboarding__/')) {
    try {
      const data = await api('/api/subtitles?path=' + encodeURIComponent(info.filePath));
      if (seq !== mountSeq) return;
      if (data && Array.isArray(data.tracks)) {
        tracks = data.tracks
          .map((t) => ({ name: t.name || '字幕', lang: t.lang || '', cues: parseSubtitles(t.text || '') }))
          .filter((t) => t.cues.length > 0);
      }
    } catch (_) { /* 字幕非必需，静默降级 */ }
  }
  if (seq !== mountSeq) return;

  const panel = document.createElement('section');
  panel.className = 'sub-panel';
  panel.id = 'sub-panel';
  panel.innerHTML =
    '<div class="sub-head">' +
    '<span class="sub-title">外挂字幕（.srt / .vtt）</span>' +
    '<select class="sub-select" id="sub-track-select" aria-label="选择字幕轨"></select>' +
    '<label class="btn btn-mini sub-load-btn">载入本地字幕<input type="file" id="sub-local-input" accept=".srt,.vtt" hidden></label>' +
    '</div>' +
    '<div class="sub-list" id="sub-list"></div>';
  content.appendChild(panel);

  const selectEl = panel.querySelector('#sub-track-select');
  const listEl = panel.querySelector('#sub-list');
  const localInput = panel.querySelector('#sub-local-input');
  let activeTrackIdx = 0;
  let lastCueIdx = -1;
  let cueNodes = [];

  function renderTrack() {
    if (!listEl || !selectEl) return;
    selectEl.innerHTML = tracks.length
      ? tracks.map((t, i) => '<option value="' + i + '">' + escapeHtml(t.name) + (t.lang ? ' (' + escapeHtml(t.lang) + ')' : '') + '</option>').join('')
      : '<option value="-1">未检测到同目录字幕</option>';
    selectEl.disabled = tracks.length === 0;
    if (tracks.length > 0) selectEl.value = String(activeTrackIdx);

    listEl.innerHTML = '';
    cueNodes = [];
    lastCueIdx = -1;
    const track = tracks[activeTrackIdx];
    if (!track || !track.cues.length) {
      listEl.innerHTML = '<div class="sub-empty muted">将同名 .srt / .vtt 放到视频同目录，或点击右上角手动载入。</div>';
      return;
    }

    const frag = document.createDocumentFragment();
    track.cues.forEach((cue, idx) => {
      const row = document.createElement('div');
      row.className = 'sub-cue';
      row.dataset.idx = String(idx);
      row.dataset.start = String(cue.start);
      row.innerHTML =
        '<span class="sub-time">' + escapeHtml(formatCueTime(cue.start)) + '</span>' +
        '<div class="sub-text">' + cue.lines.map((l) => '<div>' + escapeHtml(l) + '</div>').join('') + '</div>' +
        '<button class="btn btn-mini sub-quote-btn" type="button" title="插入时间戳与字幕到伴读笔记">+ 笔记</button>';
      frag.appendChild(row);
      cueNodes.push(row);
    });
    listEl.appendChild(frag);
  }

  const onListClick = (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const row = target.closest('.sub-cue');
    if (!row) return;
    const idx = parseInt(row.dataset.idx || '-1', 10);
    const track = tracks[activeTrackIdx];
    const cue = track && track.cues[idx];
    if (!cue) return;

    if (target.closest('.sub-quote-btn')) {
      e.stopPropagation();
      if (typeof opts.onQuote === 'function') {
        opts.onQuote(`[${formatCueTime(cue.start)}] ${cue.text.replace(/\n+/g, ' / ')}`);
      }
      return;
    }
    // 划词查词时绝不误触发跳转进度
    if (hasNonCollapsedSelection()) return;
    mediaEl.currentTime = cue.start;
  };

  const onTimeUpdate = () => {
    const track = tracks[activeTrackIdx];
    if (!track || !track.cues.length) return;
    const idx = findActiveCueIndex(track.cues, mediaEl.currentTime);
    if (idx === lastCueIdx) return;
    if (lastCueIdx >= 0 && cueNodes[lastCueIdx]) cueNodes[lastCueIdx].classList.remove('active');
    lastCueIdx = idx;
    if (idx >= 0 && cueNodes[idx]) {
      cueNodes[idx].classList.add('active');
      if (typeof cueNodes[idx].scrollIntoView === 'function') {
        try { cueNodes[idx].scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) { /* ignore */ }
      }
    }
  };

  const onSelectChange = () => {
    activeTrackIdx = Math.max(0, parseInt(selectEl.value, 10) || 0);
    renderTrack();
    onTimeUpdate();
  };

  const onLocalLoad = async () => {
    const file = localInput && localInput.files && localInput.files[0];
    if (!file) return;
    try {
      const raw = await file.text();
      const cues = parseSubtitles(raw);
      if (!cues.length) return;
      tracks.push({ name: file.name, lang: 'local', cues });
      activeTrackIdx = tracks.length - 1;
      renderTrack();
      onTimeUpdate();
    } catch (_) { /* ignore */ }
  };

  if (listEl) listEl.addEventListener('click', onListClick);
  if (selectEl) selectEl.addEventListener('change', onSelectChange);
  if (localInput) localInput.addEventListener('change', onLocalLoad);
  mediaEl.addEventListener('timeupdate', onTimeUpdate);
  renderTrack();

  activeCleanup = () => {
    mediaEl.removeEventListener('timeupdate', onTimeUpdate);
    if (listEl) listEl.removeEventListener('click', onListClick);
    if (selectEl) selectEl.removeEventListener('change', onSelectChange);
    if (localInput) localInput.removeEventListener('change', onLocalLoad);
    if (panel.parentNode) panel.parentNode.removeChild(panel);
  };
}
