/* ==========================================================================
   FolioPrism（棱阅）—— 图片 / 视频 / 音频 / 错误卡片渲染器与音视频续播
   ========================================================================== */

import {
  $, escapeHtml, escapeAttr, baseName, extOf, readJsonStore, writeStore, copyText, toast,
} from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';
import { rawUrl } from '../core/api.js';
import { createVideoFigure, configureLightboxImage, clearToc } from './prose.js';

const videoSavedAt = new WeakMap();
const isMediaEl = (el) => el?.tagName === 'VIDEO' || el?.tagName === 'AUDIO';

function videoKey(el) {
  const raw = String(el.currentSrc || el.src || '');
  try { const u = new URL(raw); return u.pathname + u.search; } catch (_) { return raw; }
}

function saveVideoTime(video) {
  const key = videoKey(video), t = video.currentTime;
  if (!key || !Number.isFinite(t) || t < 1) return;
  const map = readJsonStore(LS.video, {});
  map[key] = { t: Math.round(t), at: Date.now() };
  const keys = Object.keys(map);
  if (keys.length > 300) {
    keys.sort((a, b) => (map[a].at || 0) - (map[b].at || 0)).slice(0, keys.length - 300).forEach((k) => delete map[k]);
  }
  writeStore(LS.video, JSON.stringify(map));
}

export function initVideoProgress() {
  document.addEventListener('loadedmetadata', (e) => {
    const v = e.target;
    if (!isMediaEl(v) || v.dataset?.userSeeked) return;
    const rec = readJsonStore(LS.video, {})[videoKey(v)];
    if (rec && typeof rec.t === 'number' && rec.t > 2 && Number.isFinite(v.duration) && rec.t < v.duration - 3) {
      try { v.currentTime = rec.t; } catch (_) {}
    }
  }, true);

  document.addEventListener('timeupdate', (e) => {
    const v = e.target, now = Date.now();
    if (!isMediaEl(v) || now - (videoSavedAt.get(v) || 0) < 5000) return;
    videoSavedAt.set(v, now);
    saveVideoTime(v);
  }, true);

  const flush = (e) => { if (isMediaEl(e.target)) saveVideoTime(e.target); };
  document.addEventListener('pause', flush, true);
  document.addEventListener('ended', flush, true);

  document.addEventListener('error', (e) => {
    const v = e.target;
    if (!isMediaEl(v)) return;
    const isVid = v.tagName === 'VIDEO';
    const frame = v.closest(isVid ? '.video-frame' : '.audio-frame');
    if (!frame || frame.querySelector('.media-error')) return;
    const box = document.createElement('div');
    box.className = 'media-error';
    box.textContent = isVid
      ? '视频无法播放：文件可能损坏，或编码不受支持（可尝试转码为 H.264 MP4）。'
      : '音频无法播放：文件可能损坏，或编码不受当前浏览器支持。';
    frame.appendChild(box);
  }, true);
}

export function renderImageFile(filePath, customUrl, displayMeta, sizeBytes) {
  const c = $('#content'), url = customUrl || rawUrl(filePath), name = baseName(filePath), ext = extOf(filePath);
  c.innerHTML = `<div class="doc-meta">${escapeHtml(displayMeta || filePath)}</div>`;
  actions.setStatusBar?.({ path: filePath, name, size: sizeBytes, format: ext ? `图片 (${ext.toUpperCase()})` : '图片', localPreview: Boolean(state.isWebLocalFile) });
  const fig = document.createElement('figure'); fig.className = 'md-figure';
  const img = document.createElement('img'); img.alt = name;
  state.lightboxItems = [];
  configureLightboxImage(img, url, name, {
    eager: true,
    onError: () => {
      const box = document.createElement('div');
      box.className = 'img-error';
      box.textContent = '图片加载失败：' + filePath;
      if (fig.parentNode) fig.replaceWith(box);
    },
  });
  fig.appendChild(img);
  c.appendChild(fig);
  clearToc();
}

function mountMediaView(kind, filePath, displayMeta, fig, sizeBytes) {
  const c = $('#content'), ext = extOf(filePath);
  c.innerHTML =
    `<div class="doc-meta media-meta-bar"><span class="doc-meta-path">${escapeHtml(displayMeta || filePath)}</span>` +
    '<button type="button" class="btn btn-mini media-note-btn" id="media-note-toggle">📝 伴读笔记</button></div>';
  c.querySelector('#media-note-toggle')?.addEventListener?.('click', () => actions.toggleCompanionNote?.());
  c.appendChild(fig);
  clearToc();
  actions.setStatusBar?.({
    path: filePath, name: baseName(filePath), size: sizeBytes,
    format: `${kind === 'video' ? '视频' : '音频'}${ext ? ' (' + ext.toUpperCase() + ')' : ''}`,
    localPreview: Boolean(state.isWebLocalFile),
  });
  actions.onMediaOpened?.({ filePath, kind, isLocal: Boolean(state.isWebLocalFile) });
}

export function renderVideoFile(filePath, customUrl, displayMeta, sizeBytes) {
  mountMediaView('video', filePath, displayMeta, createVideoFigure(customUrl || rawUrl(filePath)), sizeBytes);
}

export function renderAudioFile(filePath, customUrl, displayMeta, sizeBytes) {
  const url = customUrl || rawUrl(filePath), name = baseName(filePath), ext = (extOf(filePath) || 'audio').toUpperCase();
  const fig = document.createElement('figure');
  fig.className = 'audio-embed';
  fig.innerHTML =
    `<div class="audio-card"><div class="audio-head"><span class="audio-ico" aria-hidden="true">🎵</span>` +
    `<div class="audio-meta"><div class="audio-title">${escapeHtml(name)}</div><div class="audio-sub">${escapeHtml(ext)} 音频文件</div></div></div>` +
    `<div class="audio-frame"><audio controls preload="metadata" src="${escapeAttr(url)}"></audio></div></div>`;
  mountMediaView('audio', filePath, displayMeta, fig, sizeBytes);
}

export function renderUnsupported(filePath, title, desc, isLocalPreview) {
  const c = $('#content');
  const btns = isLocalPreview
    ? '<button class="btn" id="btn-copy-path">复制文件名</button>'
    : `<a class="btn btn-primary" href="${escapeAttr(rawUrl(filePath))}" download>下载文件</a><button class="btn" id="btn-copy-path">复制文件路径</button>`;
  c.innerHTML = `<div class="card"><h3>${escapeHtml(title)}</h3><p class="muted">${escapeHtml(desc)}</p><p class="muted path-mono">${escapeHtml(filePath)}</p><div class="actions">${btns}</div></div>`;
  clearToc();
  $('#btn-copy-path')?.addEventListener('click', async () => { const ok = await copyText(filePath); toast(ok ? '路径已复制' : '复制失败', ok ? '' : 'err'); });
}

export function renderTooLarge(filePath, err, isLocalPreview) {
  const msg = err?.data?.error || err?.message || '文件超过 32 MB 内联预览上限';
  renderUnsupported(filePath, '文件过大，暂不支持内联预览', msg + '。为避免大文件阻塞页面渲染，超过 32 MB 的文本文件请下载或复制路径后用本地编辑器打开。', isLocalPreview);
}

export function renderError(err, filePath, onRetry) {
  const lines = ['文件：' + filePath];
  if (err?.requestUrl) lines.push('请求：' + err.requestUrl);
  if (err?.message) lines.push('原因：' + err.message);
  $('#content').innerHTML = `<div class="card err-card"><h3>载入失败</h3><pre>${escapeHtml(lines.join('\n'))}</pre><div class="actions"><button class="btn" id="btn-retry">重试</button></div></div>`;
  clearToc();
  $('#btn-retry')?.addEventListener('click', () => (onRetry ? onRetry() : actions.openFile?.(filePath)));
  toast('载入失败：' + (err?.message || '未知错误'), 'err');
}
