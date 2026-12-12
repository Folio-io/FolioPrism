/* ==========================================================================
   FolioPrism（棱阅）—— 音视频同屏时间戳伴读笔记与截帧（P0.2）
   ========================================================================== */

import { $, escapeHtml, baseName, toast } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { api, apiPost, assetUrl, buildUrl } from '../core/api.js';
import { lib, grabLib } from '../core/libs.js';
import { sanitizeHtml } from '../core/sanitize.js';
import {
  setRightPanelMode, openRightPanel, toggleRightPanel,
  getRightPanelMode, isRightPanelOpen, clearRightPanel
} from './right-panel.js';
import { mountSubtitlesForMedia, teardownSubtitles } from './subtitles.js';

const LOCAL_NOTE_PREFIX = 'media-reader/companionNote:';
const AUTOSAVE_MS = 800;
const KEEPALIVE_MAX_BYTES = 60 * 1024;
const TS_RE = /\[(?:(\d{1,2}):)?(\d{2}):(\d{2})\]/g;

const cn = {
  mediaPath: '', kind: 'video', isLocal: false, expectedMtime: 0,
  dirty: false, conflict: false, conflictDiskMtime: 0, pausedByNote: false,
  viewMode: 'edit', loadSeq: 0, saveTimer: null,
  localFrameMap: new Map(), ui: null, initialized: false,
};

function stemOf(filePath) {
  const name = baseName(filePath);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : (name || 'media');
}
function activeMediaEl() { return $('#content video, #content audio'); }
function byId(id) {
  return typeof document !== 'undefined' && typeof document.getElementById === 'function'
    ? document.getElementById(id) : null;
}
function clearSaveTimer() {
  if (cn.saveTimer) { clearTimeout(cn.saveTimer); cn.saveTimer = null; }
}
function setStatus(text, cls) {
  if (!cn.ui) return;
  cn.ui.statusEl.textContent = text || '';
  cn.ui.statusEl.className = 'cn-status' + (cls ? ' ' + cls : '');
}
function scheduleSave() {
  cn.dirty = true;
  setStatus('未保存…');
  clearSaveTimer();
  // beforeunload 的 keepalive 请求上限约 64 KB；大笔记缩短防抖窗口，
  // 尽量缩小「刚输入完就关闭窗口」时最后一段内容来不及落盘的窗口。
  const text = cn.ui && cn.ui.textarea ? String(cn.ui.textarea.value || '') : '';
  const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : text.length * 2;
  const delay = bytes > KEEPALIVE_MAX_BYTES ? 200 : AUTOSAVE_MS;
  cn.saveTimer = setTimeout(() => { flushCompanionNote(); }, delay);
}

export function formatTimestamp(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const hh = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return hh > 0 ? '[' + String(hh).padStart(2, '0') + ':' + mm + ':' + ss + ']' : '[' + mm + ':' + ss + ']';
}
function playMedia(media) {
  if (media && typeof media.play === 'function') {
    try { Promise.resolve(media.play()).catch(() => {}); } catch (_) {}
  }
}
function mkEl(tag, cls, id, text, extra) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (id) el.id = id;
  if (text !== undefined) el.textContent = text;
  if (tag === 'button') el.type = 'button';
  if (extra) Object.assign(el, extra);
  return el;
}
function addAll(parent, children) {
  for (const ch of children) parent.appendChild(ch);
  return parent;
}

function renderTsChips() {
  if (!cn.ui || !cn.ui.tsChipsEl) return;
  const raw = cn.ui.textarea.value || '';
  const seen = new Map();
  let m;
  TS_RE.lastIndex = 0;
  while ((m = TS_RE.exec(raw)) !== null) {
    const sec = (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
    if (!seen.has(sec)) seen.set(sec, m[0]);
  }
  const el = cn.ui.tsChipsEl;
  el.innerHTML = '';
  if (!seen.size) { el.hidden = true; return; }
  el.hidden = false;
  const entries = Array.from(seen.entries()).sort((a, b) => a[0] - b[0]);
  for (const [sec, label] of entries) {
    const btn = mkEl('button', 'cn-ts-link cn-ts-chip', '', label);
    btn.setAttribute('data-sec', String(sec));
    btn.title = '跳转到 ' + label;
    el.appendChild(btn);
  }
}

function ensureUi() {
  if (cn.ui || typeof document === 'undefined' || typeof document.createElement !== 'function') return cn.ui;
  const statusEl = mkEl('span', 'cn-status', 'cn-status');
  const wrap = mkEl('div', 'cn-wrap');
  const tabEdit = mkEl('button', 'btn btn-mini active', 'cn-tab-edit', '编辑');
  const tabPreview = mkEl('button', 'btn btn-mini', 'cn-tab-preview', '预览');
  const btnTs = mkEl('button', 'btn btn-mini', 'cn-btn-ts', '⏱ 时间戳', { title: '插入时间戳 (Alt+T)' });
  const btnFrame = mkEl('button', 'btn btn-mini', 'cn-btn-frame', '📷 截帧', { title: '截取视频帧 (Alt+S)' });
  const autoPause = mkEl('input', '', 'cn-auto-pause', undefined, { type: 'checkbox' });
  const btnExport = mkEl('button', 'btn btn-mini', 'cn-btn-export', '导出 .md', { title: '导出 Markdown 笔记' });
  const bar = addAll(mkEl('div', 'cn-toolbar'), [
    addAll(mkEl('div', 'cn-tabs'), [tabEdit, tabPreview]), btnTs, btnFrame,
    addAll(mkEl('label', 'cn-auto-pause'), [autoPause, mkEl('span', '', '', '打点暂停')]), btnExport,
  ]);
  const tsChipsEl = mkEl('div', 'cn-ts-chips', 'cn-ts-chips', undefined, { hidden: true });
  const btnReload = mkEl('button', 'btn btn-mini', 'cn-conflict-reload', '重新加载');
  const btnOverwrite = mkEl('button', 'btn btn-mini btn-primary', 'cn-conflict-overwrite', '覆盖保存');
  const conflictBar = addAll(mkEl('div', 'cn-conflict-bar', 'cn-conflict-bar', undefined, { hidden: true }), [
    mkEl('span', '', '', '磁盘上的笔记已被外部修改'), addAll(mkEl('div', 'cn-conflict-actions'), [btnReload, btnOverwrite]),
  ]);
  const textarea = mkEl('textarea', 'cn-textarea', 'cn-textarea', undefined, {
    spellcheck: false, placeholder: '在此记录音视频笔记…\nAlt+T 插入时间戳 · Alt+S 视频截帧 · Ctrl+Enter 保存并续播',
  });
  const preview = mkEl('div', 'cn-preview md-body', 'cn-preview', undefined, { hidden: true });
  addAll(wrap, [bar, tsChipsEl, conflictBar, textarea, preview]);
  const on = (el, fn) => el.addEventListener('click', fn);
  on(tabEdit, () => switchView('edit')); on(tabPreview, () => switchView('preview'));
  on(btnTs, insertTimestampAtCursor); on(btnFrame, captureFrame);
  on(btnExport, exportMarkdown); on(btnReload, reloadFromDisk); on(btnOverwrite, overwriteDisk);
  textarea.addEventListener('input', () => { renderTsChips(); scheduleSave(); });
  tsChipsEl.addEventListener('click', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('.cn-ts-link') : null;
    if (t) seekAndPlay(Number(t.getAttribute('data-sec')));
  });
  preview.addEventListener('click', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('.cn-ts-link') : null;
    if (t) seekAndPlay(Number(t.getAttribute('data-sec')));
  });
  return (cn.ui = {
    statusEl, wrap, tabEdit, tabPreview, btnTs, btnFrame, autoPause,
    btnExport, tsChipsEl, conflictBar, btnReload, btnOverwrite, textarea, preview,
  });
}

function seekAndPlay(sec) {
  if (!Number.isFinite(sec) || sec < 0) return;
  const media = activeMediaEl();
  if (!media) return;
  if (media.dataset) media.dataset.userSeeked = '1';
  try { media.currentTime = sec; } catch (_) {}
  playMedia(media);
}

function switchView(mode) {
  const ui = ensureUi();
  if (!ui) return;
  cn.viewMode = mode === 'preview' ? 'preview' : 'edit';
  const isPrev = cn.viewMode === 'preview';
  ui.tabEdit.classList.toggle('active', !isPrev);
  ui.tabPreview.classList.toggle('active', isPrev);
  ui.textarea.hidden = isPrev;
  ui.preview.hidden = !isPrev;
  if (isPrev) renderPreview();
}

function lookupLocalFrame(rawSrc, decodedSrc) {
  if (cn.localFrameMap.has(decodedSrc)) return cn.localFrameMap.get(decodedSrc);
  if (cn.localFrameMap.has(rawSrc)) return cn.localFrameMap.get(rawSrc);
  const norm = decodedSrc.replace(/^\.\//, '');
  for (const [k, v] of cn.localFrameMap.entries()) {
    if (k === decodedSrc || k.replace(/^\.\//, '') === norm) return v;
  }
  return '';
}

function linkifyTimestampsInPreview(root) {
  if (!root || typeof document.createTreeWalker !== 'function') return;
  const walker = document.createTreeWalker(root, typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4);
  const nodes = [];
  for (let cur; (cur = walker.nextNode()); ) {
    const pe = cur.parentElement;
    if (pe && pe.closest && pe.closest('code, pre, a, button')) continue;
    if (cur.nodeValue && TS_RE.test(cur.nodeValue)) nodes.push(cur);
    TS_RE.lastIndex = 0;
  }
  for (const textNode of nodes) {
    const text = textNode.nodeValue || '', frag = document.createDocumentFragment();
    let last = 0, m;
    TS_RE.lastIndex = 0;
    while ((m = TS_RE.exec(text)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cn-ts-link';
      btn.setAttribute('data-sec', String((m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3])));
      btn.textContent = m[0];
      frag.appendChild(btn);
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    if (textNode.parentNode) textNode.parentNode.replaceChild(frag, textNode);
  }
}

function renderPreview() {
  const ui = ensureUi();
  if (!ui) return;
  const raw = ui.textarea.value || '';
  if (!raw.trim()) {
    ui.preview.innerHTML = '<p class="muted">暂无笔记内容，切回「编辑」或按 Alt+T 插入时间戳开始记录。</p>';
    return;
  }
  const markedLib = lib.marked || (lib.marked = grabLib('marked'));
  let html = '';
  if (markedLib) {
    try {
      const out = typeof markedLib.parse === 'function'
        ? markedLib.parse(raw, { gfm: true, breaks: true }) : markedLib(raw, { gfm: true, breaks: true });
      if (typeof out === 'string') html = out;
    } catch (_) { html = ''; }
  }
  ui.preview.innerHTML = sanitizeHtml(html || ('<pre>' + escapeHtml(raw) + '</pre>'));
  state.lightboxItems = [];
  const imgs = ui.preview.querySelectorAll ? ui.preview.querySelectorAll('img') : [];
  Array.prototype.forEach.call(imgs, (img) => {
    const rawSrc = img.getAttribute('src') || '';
    let decodedSrc = rawSrc;
    try { decodedSrc = decodeURIComponent(rawSrc); } catch (_) {}
    if (!/^(https?:|data:|blob:)/i.test(rawSrc)) {
      if (cn.isLocal) {
        const m = lookupLocalFrame(rawSrc, decodedSrc);
        if (m) img.src = m;
        else {
          // Web 本地模式的截帧只存在于本次会话内存中；重开后原文引用
          // 无法再解析，用占位文案替代破图，导出 .md 时会内联 data URL。
          const placeholder = document.createElement('span');
          placeholder.className = 'cn-frame-missing';
          placeholder.textContent = (img.getAttribute('alt') || '截帧') + '（仅本次会话可见，导出 .md 时会内联）';
          if (img.parentNode && typeof img.parentNode.insertBefore === 'function') {
            img.parentNode.insertBefore(placeholder, img.nextSibling || null);
          }
          img.hidden = true;
        }
      } else if (cn.mediaPath) img.src = assetUrl(cn.mediaPath, decodedSrc);
    }
    const idx = state.lightboxItems.push({ src: img.src, caption: img.getAttribute('alt') || '' }) - 1;
    img.addEventListener('click', () => { if (typeof actions.openLightbox === 'function') actions.openLightbox(idx); });
  });
  linkifyTimestampsInPreview(ui.preview);
}

function insertIntoTextarea(snippet) {
  const ui = ensureUi();
  if (!ui) return;
  const ta = ui.textarea;
  const val = ta.value || '';
  const start = typeof ta.selectionStart === 'number' ? ta.selectionStart : val.length;
  const end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : start;
  ta.value = val.slice(0, start) + snippet + val.slice(end);
  ta.selectionStart = ta.selectionEnd = start + snippet.length;
  if (typeof ta.focus === 'function') ta.focus();
  renderTsChips();
  scheduleSave();
}

function insertTimestampAtCursor() {
  mountSubtitlesForMedia({ filePath: cn.mediaPath, kind: cn.kind, isLocal: cn.isLocal }, { onQuote: appendCompanionQuote });
  if (!cn.mediaPath) return;
  if (cn.viewMode !== 'edit') switchView('edit');
  const media = activeMediaEl();
  const t = media && Number.isFinite(media.currentTime) ? media.currentTime : 0;
  insertIntoTextarea(formatTimestamp(t) + ' ');
  if (cn.ui && cn.ui.autoPause && cn.ui.autoPause.checked && media && !media.paused && typeof media.pause === 'function') {
    try { media.pause(); cn.pausedByNote = true; } catch (_) {}
  }
}

async function captureFrame() {
  if (!cn.mediaPath || cn.kind === 'audio') return;
  const video = $('#content video');
  if (!video || !(video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0)) {
    return toast('视频画面尚未就绪，无法截帧', 'warn');
  }
  const vw = video.videoWidth, vh = video.videoHeight;
  const scale = Math.max(vw, vh) > 1920 ? 1920 / Math.max(vw, vh) : 1;
  const cw = Math.max(1, Math.round(vw * scale)), ch = Math.max(1, Math.round(vh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) return toast('截帧失败：无法创建画布上下文', 'err');
  ctx.drawImage(video, 0, 0, cw, ch);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
  const timeSec = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const totalMs = Math.max(0, Math.round(Math.max(0, timeSec) * 1000));
  const totalSec = Math.floor(totalMs / 1000);
  const ms = String(totalMs % 1000).padStart(3, '0');
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  const label = 'frame-' + mm + 'm' + ss + 's';
  let relPath = '';
  if (cn.isLocal) {
    relPath = './' + stemOf(cn.mediaPath) + '.assets/' + label + '-' + ms + '.jpg';
    cn.localFrameMap.set(relPath, dataUrl);
  } else {
    try {
      const res = await apiPost('/api/companion/frame', { mediaPath: cn.mediaPath, timeSec, dataBase64: dataUrl });
      relPath = res && res.relPath ? res.relPath : '';
    } catch (e) { return toast('截帧上传失败：' + ((e && e.message) || '未知错误'), 'err'); }
  }
  if (!relPath) return;
  if (cn.viewMode !== 'edit') switchView('edit');
  insertIntoTextarea('\n![' + label + '](<' + relPath + '>)\n');
}

function saveLocalSnapshot(snap) {
  try { localStorage.setItem(LOCAL_NOTE_PREFIX + baseName(snap.mediaPath), snap.text); } catch (_) {}
  if (cn.mediaPath === snap.mediaPath && cn.ui && cn.ui.textarea.value === snap.text) {
    cn.dirty = false; setStatus('已暂存');
  }
  return true;
}

async function saveDiskSnapshot(snap, opts) {
  const payloadObj = { mediaPath: snap.mediaPath, text: snap.text, expectedMtime: snap.expectedMtime };
  if (opts && opts.keepalive) {
    const body = JSON.stringify(payloadObj);
    const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(body).length : body.length;
    if (bytes <= KEEPALIVE_MAX_BYTES && typeof fetch === 'function') {
      try {
        fetch(buildUrl('/api/companion/note').toString(), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true,
        }).catch(() => {});
        cn.dirty = false;
      } catch (_) {}
    }
    return true;
  }
  try {
    const res = await apiPost('/api/companion/note', payloadObj);
    if (cn.mediaPath === snap.mediaPath) {
      if (res && typeof res.mtime === 'number') cn.expectedMtime = res.mtime;
      if (cn.ui && cn.ui.textarea.value === snap.text) { cn.dirty = false; setStatus('已保存'); }
      cn.conflict = false;
      if (cn.ui) cn.ui.conflictBar.hidden = true;
    }
    return true;
  } catch (e) {
    if (cn.mediaPath === snap.mediaPath && e && e.status === 409) {
      cn.conflict = true;
      cn.conflictDiskMtime = e.data && typeof e.data.diskMtime === 'number' ? e.data.diskMtime : 0;
      setStatus('发现外部修改冲突', 'err');
      if (cn.ui) cn.ui.conflictBar.hidden = false;
    } else if (cn.mediaPath === snap.mediaPath) setStatus('保存失败', 'err');
    return false;
  }
}
export function flushCompanionNote(opts) {
  clearSaveTimer();
  const snap = {
    mediaPath: cn.mediaPath, text: cn.ui ? cn.ui.textarea.value : '',
    expectedMtime: cn.expectedMtime, isLocal: cn.isLocal, dirty: cn.dirty, conflict: cn.conflict,
  };
  if (!snap.mediaPath || !snap.dirty || snap.conflict) return Promise.resolve(false);
  return snap.isLocal ? Promise.resolve(saveLocalSnapshot(snap)) : saveDiskSnapshot(snap, opts);
}
async function reloadFromDisk() {
  if (!cn.mediaPath || cn.isLocal || !cn.ui) return;
  try {
    const data = await api('/api/companion/note', { mediaPath: cn.mediaPath });
    cn.ui.textarea.value = (data && data.text) || '';
    cn.expectedMtime = (data && Number(data.mtime)) || 0;
    cn.dirty = false; cn.conflict = false; cn.ui.conflictBar.hidden = true;
    setStatus('已重新加载');
    renderTsChips();
    if (cn.viewMode === 'preview') renderPreview();
  } catch (e) { toast('重新加载失败：' + ((e && e.message) || '未知错误'), 'err'); }
}
async function overwriteDisk() {
  if (!cn.mediaPath || cn.isLocal || !cn.ui) return;
  cn.expectedMtime = cn.conflictDiskMtime; cn.conflict = false; cn.dirty = true;
  cn.ui.conflictBar.hidden = true;
  await flushCompanionNote();
}
function exportMarkdown() {
  if (!cn.ui) return;
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return toast('当前环境不支持导出文件', 'err');
  }
  let text = cn.ui.textarea.value || '';
  // Web 本地模式没有可写的 <stem>.assets 目录；导出时把本次会话截到的帧
  // 直接内联为 data URL，避免导出的 .md 引用不存在的图片。
  if (cn.isLocal && cn.localFrameMap.size) {
    for (const [rel, dataUrl] of cn.localFrameMap.entries()) {
      const candidates = [rel, rel.replace(/^\.\//, '')];
      for (const c of candidates) {
        text = text.split('](<' + c + '>)').join('](' + dataUrl + ')');
        text = text.split('](' + c + ')').join('](' + dataUrl + ')');
      }
    }
  }
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = stemOf(cn.mediaPath) + '.md';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
}
export function appendCompanionQuote(line) {
  const ui = ensureUi();
  if (!ui || !line) return;
  openRightPanel();
  const cur = ui.textarea.value || '';
  const sep = cur && !cur.endsWith('\n') ? '\n' : '';
  ui.textarea.value = cur + sep + '- ' + String(line).trim() + '\n';
  cn.dirty = true;
  renderTsChips();
  scheduleSave();
}

export async function onMediaOpenedForCompanion(info) {
  const o = info || {};
  const ui = ensureUi();
  if (!ui) return;
  clearSaveTimer();
  const prevOpen = getRightPanelMode() === 'companion' && isRightPanelOpen();
  cn.mediaPath = o.filePath || ''; cn.kind = o.kind === 'audio' ? 'audio' : 'video';
  cn.isLocal = Boolean(o.isLocal); cn.expectedMtime = 0; cn.dirty = false;
  cn.conflict = false; cn.conflictDiskMtime = 0; cn.pausedByNote = false;
  cn.localFrameMap.clear(); ui.textarea.value = ''; ui.conflictBar.hidden = true;
  renderTsChips();
  ui.btnFrame.hidden = cn.kind === 'audio';
  switchView('edit');
  setRightPanelMode('companion', {
    title: '伴读笔记 · ' + baseName(cn.mediaPath), buttonLabel: '笔记',
    actionsEl: ui.statusEl, bodyEl: ui.wrap, open: prevOpen,
  });
  if (!cn.mediaPath) return;
  if (cn.isLocal) {
    let saved = '';
    try { saved = localStorage.getItem(LOCAL_NOTE_PREFIX + baseName(cn.mediaPath)) || ''; } catch (_) {}
    ui.textarea.value = saved; renderTsChips(); setStatus('浏览器本地暂存');
    return;
  }
  const seq = ++cn.loadSeq;
  setStatus('载入中…');
  try {
    const data = await api('/api/companion/note', { mediaPath: cn.mediaPath });
    if (seq !== cn.loadSeq || cn.mediaPath !== o.filePath) return;
    ui.textarea.value = (data && data.text) || '';
    cn.expectedMtime = (data && Number(data.mtime)) || 0;
    cn.dirty = false; renderTsChips(); setStatus(data && data.exists ? '已加载' : '新笔记');
  } catch (_) {
    if (seq === cn.loadSeq && cn.mediaPath === o.filePath) setStatus('载入失败', 'err');
  }
}

export function toggleCompanionNote() {
  if (getRightPanelMode() !== 'companion') return false;
  const opened = toggleRightPanel();
  if (opened && cn.ui && cn.viewMode === 'edit' && typeof cn.ui.textarea.focus === 'function') cn.ui.textarea.focus();
  return opened;
}
export function clearCompanionNoteView() {
  teardownSubtitles();
  clearSaveTimer();
  cn.loadSeq += 1; cn.mediaPath = ''; cn.dirty = false; cn.conflict = false;
  cn.localFrameMap.clear();
  clearRightPanel('companion');
}
export function initCompanionNote() {
  if (cn.initialized) return;
  cn.initialized = true;
  ensureUi();
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  document.addEventListener('keydown', (e) => {
    if (!e || getRightPanelMode() !== 'companion' || !cn.mediaPath) return;
    const tm = byId('trans-modal');
    if (tm && !tm.hidden) return;
    const active = document.activeElement;
    if (active && (active.id === 'find-input' || (active.closest && active.closest('#trans-modal, #find-bar')))) return;
    const k = String(e.key || '').toLowerCase();
    if (e.altKey && !e.ctrlKey && !e.metaKey && k === 't') { e.preventDefault(); openRightPanel(); insertTimestampAtCursor(); return; }
    if (e.altKey && !e.ctrlKey && !e.metaKey && k === 's' && cn.kind !== 'audio') { e.preventDefault(); openRightPanel(); captureFrame(); return; }
    if ((e.ctrlKey || e.metaKey) && k === 's' && (isRightPanelOpen() || (cn.ui && active === cn.ui.textarea))) {
      e.preventDefault(); flushCompanionNote(); return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && (isRightPanelOpen() || (cn.ui && active === cn.ui.textarea))) {
      e.preventDefault(); flushCompanionNote(); playMedia(activeMediaEl()); cn.pausedByNote = false;
    }
  });
}
