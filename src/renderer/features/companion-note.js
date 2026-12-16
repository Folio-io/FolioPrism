/* ==========================================================================
   FolioPrism（棱阅）—— 音视频同屏时间戳伴读笔记与截帧（P0.2）
   ========================================================================== */

import { $, byId, el, escapeHtml, baseName, writeStore, downloadTextFile, toast } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { api, apiPost, assetUrl } from '../core/api.js';
import { lib, grabLib } from '../core/libs.js';
import { sanitizeHtml } from '../core/sanitize.js';
import {
  setRightPanelMode, openRightPanel, toggleRightPanel,
  getRightPanelMode, isRightPanelOpen, clearRightPanel,
} from './right-panel.js';
import { mountSubtitlesForMedia, teardownSubtitles } from './subtitles.js';

const LOCAL_NOTE_PREFIX = 'media-reader/companionNote:';
const AUTOSAVE_MS = 800, KEEPALIVE_MAX_BYTES = 60 * 1024;
const TS_RE = /\[(?:(\d{1,2}):)?(\d{2}):(\d{2})\]/g;

const cn = {
  mediaPath: '', kind: 'video', isLocal: false, expectedMtime: 0,
  dirty: false, conflict: false, conflictDiskMtime: 0, pausedByNote: false,
  viewMode: 'edit', loadSeq: 0, saveTimer: null, lastChipKey: '',
  localFrameMap: new Map(), ui: null, initialized: false,
};

const stemOf = (p) => { const n = baseName(p), d = n.lastIndexOf('.'); return d > 0 ? n.slice(0, d) : (n || 'media'); };
const activeMediaEl = () => $('#content video, #content audio');
const clearSaveTimer = () => { clearTimeout(cn.saveTimer); cn.saveTimer = null; };
const playMedia = (m) => { if (typeof m?.play === 'function') try { Promise.resolve(m.play()).catch(() => {}); } catch (_) {} };
const setStatus = (t, cls) => { if (cn.ui) { cn.ui.statusEl.textContent = t || ''; cn.ui.statusEl.className = 'cn-status' + (cls ? ' ' + cls : ''); } };

export function formatTimestamp(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const hh = Math.floor(s / 3600), mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0'), ss = String(s % 60).padStart(2, '0');
  return hh > 0 ? `[${String(hh).padStart(2, '0')}:${mm}:${ss}]` : `[${mm}:${ss}]`;
}

function scheduleSave() {
  cn.dirty = true; setStatus('未保存…'); clearSaveTimer();
  const text = String(cn.ui?.textarea?.value || '');
  const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : text.length * 2;
  cn.saveTimer = setTimeout(() => { flushCompanionNote(); }, bytes > KEEPALIVE_MAX_BYTES ? 200 : AUTOSAVE_MS);
}

function renderTsChips() {
  const box = cn.ui?.tsChipsEl;
  if (!box) return;
  const raw = cn.ui.textarea.value || '', seen = new Map();
  TS_RE.lastIndex = 0;
  let m;
  while ((m = TS_RE.exec(raw)) !== null) {
    const sec = (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
    if (!seen.has(sec)) seen.set(sec, m[0]);
  }
  const entries = Array.from(seen.entries()).sort((a, b) => a[0] - b[0]);
  const key = entries.map(([s]) => s).join(',');
  if (key === cn.lastChipKey && box.hidden === !entries.length) return;
  cn.lastChipKey = key;
  box.innerHTML = '';
  box.hidden = !entries.length;
  for (const [sec, label] of entries) {
    box.appendChild(el('button', { type: 'button', class: 'cn-ts-link cn-ts-chip', 'data-sec': String(sec), title: '跳转到 ' + label, text: label }));
  }
}

function seekAndPlay(sec) {
  const media = activeMediaEl();
  if (!Number.isFinite(sec) || sec < 0 || !media) return;
  if (media.dataset) media.dataset.userSeeked = '1';
  try { media.currentTime = sec; } catch (_) {}
  playMedia(media);
}

function ensureUi() {
  if (cn.ui || typeof document?.createElement !== 'function') return cn.ui;
  const statusEl = el('span', { class: 'cn-status', id: 'cn-status' });
  const tabEdit = el('button', { type: 'button', class: 'btn btn-mini active', id: 'cn-tab-edit', text: '编辑', onClick: () => switchView('edit') });
  const tabPreview = el('button', { type: 'button', class: 'btn btn-mini', id: 'cn-tab-preview', text: '预览', onClick: () => switchView('preview') });
  const btnTs = el('button', { type: 'button', class: 'btn btn-mini', id: 'cn-btn-ts', text: '⏱ 时间戳', title: '插入时间戳 (Alt+T)', onClick: insertTimestampAtCursor });
  const btnFrame = el('button', { type: 'button', class: 'btn btn-mini', id: 'cn-btn-frame', text: '📷 截帧', title: '截取视频帧 (Alt+S)', onClick: captureFrame });
  const autoPause = el('input', { id: 'cn-auto-pause', type: 'checkbox' });
  const btnExport = el('button', { type: 'button', class: 'btn btn-mini', id: 'cn-btn-export', text: '导出 .md', title: '导出 Markdown 笔记', onClick: exportMarkdown });
  const tsChipsEl = el('div', { class: 'cn-ts-chips', id: 'cn-ts-chips', hidden: true });
  const btnReload = el('button', { type: 'button', class: 'btn btn-mini', id: 'cn-conflict-reload', text: '重新加载', onClick: reloadFromDisk });
  const btnOverwrite = el('button', { type: 'button', class: 'btn btn-mini btn-primary', id: 'cn-conflict-overwrite', text: '覆盖保存', onClick: overwriteDisk });
  const conflictBar = el('div', { class: 'cn-conflict-bar', id: 'cn-conflict-bar', hidden: true },
    el('span', { text: '磁盘上的笔记已被外部修改' }), el('div', { class: 'cn-conflict-actions' }, btnReload, btnOverwrite));
  const textarea = el('textarea', {
    class: 'cn-textarea', id: 'cn-textarea', spellcheck: false,
    placeholder: '在此记录音视频笔记…\nAlt+T 插入时间戳 · Alt+S 视频截帧 · Ctrl+Enter 保存并续播',
  });
  const preview = el('div', { class: 'cn-preview md-body', id: 'cn-preview', hidden: true });
  const wrap = el('div', { class: 'cn-wrap' },
    el('div', { class: 'cn-toolbar' },
      el('div', { class: 'cn-tabs' }, tabEdit, tabPreview), btnTs, btnFrame,
      el('label', { class: 'cn-auto-pause' }, autoPause, el('span', { text: '打点暂停' })), btnExport),
    tsChipsEl, conflictBar, textarea, preview);

  textarea.addEventListener('input', () => { renderTsChips(); scheduleSave(); });
  const onTsClick = (e) => { const t = e.target?.closest?.('.cn-ts-link'); if (t) seekAndPlay(Number(t.getAttribute('data-sec'))); };
  tsChipsEl.addEventListener('click', onTsClick);
  preview.addEventListener('click', onTsClick);
  return (cn.ui = { statusEl, wrap, tabEdit, tabPreview, btnTs, btnFrame, autoPause, btnExport, tsChipsEl, conflictBar, btnReload, btnOverwrite, textarea, preview });
}

function switchView(mode) {
  const ui = ensureUi(); if (!ui) return;
  cn.viewMode = mode === 'preview' ? 'preview' : 'edit';
  const prev = cn.viewMode === 'preview';
  ui.tabEdit.classList.toggle('active', !prev); ui.tabPreview.classList.toggle('active', prev);
  ui.textarea.hidden = prev; ui.preview.hidden = !prev;
  if (prev) renderPreview();
}

function lookupLocalFrame(rawSrc, decSrc) {
  if (cn.localFrameMap.has(decSrc)) return cn.localFrameMap.get(decSrc);
  if (cn.localFrameMap.has(rawSrc)) return cn.localFrameMap.get(rawSrc);
  const norm = decSrc.replace(/^\.\//, '');
  for (const [k, v] of cn.localFrameMap.entries()) if (k === decSrc || k.replace(/^\.\//, '') === norm) return v;
  return '';
}

function linkifyTimestamps(root) {
  if (!root || typeof document.createTreeWalker !== 'function') return;
  const walker = document.createTreeWalker(root, typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4);
  const nodes = [];
  for (let cur; (cur = walker.nextNode()); ) {
    if (cur.parentElement?.closest?.('code, pre, a, button')) continue;
    TS_RE.lastIndex = 0;
    if (cur.nodeValue && TS_RE.test(cur.nodeValue)) nodes.push(cur);
  }
  for (const tn of nodes) {
    const text = tn.nodeValue || '', frag = document.createDocumentFragment();
    let last = 0, m; TS_RE.lastIndex = 0;
    while ((m = TS_RE.exec(text)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const sec = (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
      frag.appendChild(el('button', { type: 'button', class: 'cn-ts-link', 'data-sec': String(sec), text: m[0] }));
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    tn.parentNode?.replaceChild(frag, tn);
  }
}

function renderPreview() {
  const ui = ensureUi(); if (!ui) return;
  const raw = ui.textarea.value || '';
  if (!raw.trim()) { ui.preview.innerHTML = '<p class="muted">暂无笔记内容，切回「编辑」或按 Alt+T 插入时间戳开始记录。</p>'; return; }
  const markedLib = lib.marked || (lib.marked = grabLib('marked'));
  let html = '';
  if (markedLib) {
    try { const out = typeof markedLib.parse === 'function' ? markedLib.parse(raw, { gfm: true, breaks: true }) : markedLib(raw, { gfm: true, breaks: true }); if (typeof out === 'string') html = out; } catch (_) {}
  }
  ui.preview.innerHTML = sanitizeHtml(html || `<pre>${escapeHtml(raw)}</pre>`);
  state.lightboxItems = [];
  Array.from(ui.preview.querySelectorAll?.('img') || []).forEach((img) => {
    const rawSrc = img.getAttribute('src') || '';
    let dec = rawSrc; try { dec = decodeURIComponent(rawSrc); } catch (_) {}
    if (!/^(https?:|data:|blob:)/i.test(rawSrc)) {
      if (cn.isLocal) {
        const hit = lookupLocalFrame(rawSrc, dec);
        if (hit) img.src = hit;
        else {
          const ph = el('span', { class: 'cn-frame-missing', text: `${img.getAttribute('alt') || '截帧'}（仅本次会话可见，导出 .md 时会内联）` });
          img.parentNode?.insertBefore?.(ph, img.nextSibling || null);
          img.hidden = true;
        }
      } else if (cn.mediaPath) img.src = assetUrl(cn.mediaPath, dec);
    }
    const idx = state.lightboxItems.push({ src: img.src, caption: img.getAttribute('alt') || '' }) - 1;
    img.addEventListener('click', () => actions.openLightbox?.(idx));
  });
  linkifyTimestamps(ui.preview);
}

function insertIntoTextarea(snippet) {
  const ta = ensureUi()?.textarea; if (!ta) return;
  const val = ta.value || '', s = typeof ta.selectionStart === 'number' ? ta.selectionStart : val.length, e = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : s;
  ta.value = val.slice(0, s) + snippet + val.slice(e);
  ta.selectionStart = ta.selectionEnd = s + snippet.length;
  ta.focus?.(); renderTsChips(); scheduleSave();
}

function insertTimestampAtCursor() {
  if (!cn.mediaPath) return;
  if (cn.viewMode !== 'edit') switchView('edit');
  const media = activeMediaEl();
  insertIntoTextarea(formatTimestamp(Number.isFinite(media?.currentTime) ? media.currentTime : 0) + ' ');
  if (cn.ui?.autoPause?.checked && media && !media.paused) { try { media.pause?.(); cn.pausedByNote = true; } catch (_) {} }
}

async function captureFrame() {
  if (!cn.mediaPath || cn.kind === 'audio') return;
  const video = $('#content video');
  if (!video || !(video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0)) return toast('视频画面尚未就绪，无法截帧', 'warn');
  const scale = Math.max(video.videoWidth, video.videoHeight) > 1920 ? 1920 / Math.max(video.videoWidth, video.videoHeight) : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return toast('截帧失败：无法创建画布上下文', 'err');
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
  const timeSec = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const totalMs = Math.max(0, Math.round(Math.max(0, timeSec) * 1000)), sec = Math.floor(totalMs / 1000);
  const label = `frame-${String(Math.floor(sec / 60)).padStart(2, '0')}m${String(sec % 60).padStart(2, '0')}s`;
  let relPath = '';
  if (cn.isLocal) {
    relPath = `./${stemOf(cn.mediaPath)}.assets/${label}-${String(totalMs % 1000).padStart(3, '0')}.jpg`;
    cn.localFrameMap.set(relPath, dataUrl);
  } else {
    try { relPath = (await apiPost('/api/companion/frame', { mediaPath: cn.mediaPath, timeSec, dataBase64: dataUrl }))?.relPath || ''; }
    catch (e) { return toast('截帧上传失败：' + (e?.message || '未知错误'), 'err'); }
  }
  if (!relPath) return;
  if (cn.viewMode !== 'edit') switchView('edit');
  insertIntoTextarea(`\n![${label}](<${relPath}>)\n`);
}

async function saveDiskSnapshot(snap, opts) {
  const payload = { mediaPath: snap.mediaPath, text: snap.text, expectedMtime: snap.expectedMtime };
  if (opts?.keepalive) {
    const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(JSON.stringify(payload)).length : JSON.stringify(payload).length;
    if (bytes <= KEEPALIVE_MAX_BYTES) { apiPost('/api/companion/note', payload, { keepalive: true }).catch(() => {}); cn.dirty = false; }
    return true;
  }
  try {
    const res = await apiPost('/api/companion/note', payload);
    if (cn.mediaPath === snap.mediaPath) {
      if (typeof res?.mtime === 'number') cn.expectedMtime = res.mtime;
      if (cn.ui?.textarea.value === snap.text) { cn.dirty = false; setStatus('已保存'); }
      cn.conflict = false; if (cn.ui) cn.ui.conflictBar.hidden = true;
    }
    return true;
  } catch (e) {
    if (cn.mediaPath === snap.mediaPath && e?.status === 409) {
      cn.conflict = true; cn.conflictDiskMtime = typeof e.data?.diskMtime === 'number' ? e.data.diskMtime : 0;
      setStatus('发现外部修改冲突', 'err'); if (cn.ui) cn.ui.conflictBar.hidden = false;
    } else if (cn.mediaPath === snap.mediaPath) setStatus('保存失败', 'err');
    return false;
  }
}

export function flushCompanionNote(opts) {
  clearSaveTimer();
  const snap = { mediaPath: cn.mediaPath, text: cn.ui ? cn.ui.textarea.value : '', expectedMtime: cn.expectedMtime, isLocal: cn.isLocal, dirty: cn.dirty, conflict: cn.conflict };
  if (!snap.mediaPath || !snap.dirty || snap.conflict) return Promise.resolve(false);
  if (snap.isLocal) {
    writeStore(LOCAL_NOTE_PREFIX + baseName(snap.mediaPath), snap.text);
    if (cn.mediaPath === snap.mediaPath && cn.ui?.textarea.value === snap.text) { cn.dirty = false; setStatus('已暂存'); }
    return Promise.resolve(true);
  }
  return saveDiskSnapshot(snap, opts);
}

async function reloadFromDisk() {
  if (!cn.mediaPath || cn.isLocal || !cn.ui) return;
  try {
    const data = await api('/api/companion/note', { mediaPath: cn.mediaPath });
    cn.ui.textarea.value = data?.text || ''; cn.expectedMtime = Number(data?.mtime) || 0;
    cn.dirty = cn.conflict = false; cn.ui.conflictBar.hidden = true;
    setStatus('已重新加载'); renderTsChips();
    if (cn.viewMode === 'preview') renderPreview();
  } catch (e) { toast('重新加载失败：' + (e?.message || '未知错误'), 'err'); }
}

async function overwriteDisk() {
  if (!cn.mediaPath || cn.isLocal || !cn.ui) return;
  cn.expectedMtime = cn.conflictDiskMtime; cn.conflict = false; cn.dirty = true;
  cn.ui.conflictBar.hidden = true;
  await flushCompanionNote();
}

function exportMarkdown() {
  if (!cn.ui) return;
  let text = cn.ui.textarea.value || '';
  if (cn.isLocal && cn.localFrameMap.size) {
    for (const [rel, dataUrl] of cn.localFrameMap.entries()) {
      for (const c of [rel, rel.replace(/^\.\//, '')]) {
        text = text.split(`](<${c}>)`).join(`](${dataUrl})`).split(`](${c})`).join(`](${dataUrl})`);
      }
    }
  }
  if (!downloadTextFile(text, stemOf(cn.mediaPath) + '.md', 'text/markdown;charset=utf-8')) toast('当前环境不支持导出文件', 'err');
}

export function appendCompanionQuote(line) {
  const ui = ensureUi(); if (!ui || !line) return;
  openRightPanel();
  const cur = ui.textarea.value || '';
  ui.textarea.value = cur + (cur && !cur.endsWith('\n') ? '\n' : '') + '- ' + String(line).trim() + '\n';
  cn.dirty = true; renderTsChips(); scheduleSave();
}

export async function onMediaOpenedForCompanion(info = {}) {
  const ui = ensureUi(); if (!ui) return;
  clearSaveTimer();
  const prevOpen = getRightPanelMode() === 'companion' && isRightPanelOpen();
  Object.assign(cn, {
    mediaPath: info.filePath || '', kind: info.kind === 'audio' ? 'audio' : 'video',
    isLocal: Boolean(info.isLocal), expectedMtime: 0, dirty: false, conflict: false, conflictDiskMtime: 0, pausedByNote: false, lastChipKey: '',
  });
  cn.localFrameMap.clear(); ui.textarea.value = ''; ui.conflictBar.hidden = true;
  renderTsChips(); ui.btnFrame.hidden = cn.kind === 'audio'; switchView('edit');
  setRightPanelMode('companion', { title: '伴读笔记 · ' + baseName(cn.mediaPath), buttonLabel: '笔记', actionsEl: ui.statusEl, bodyEl: ui.wrap, open: prevOpen });
  if (!cn.mediaPath) return;
  mountSubtitlesForMedia({ filePath: cn.mediaPath, kind: cn.kind, isLocal: cn.isLocal }, { onQuote: appendCompanionQuote });
  if (cn.isLocal) {
    try { ui.textarea.value = localStorage.getItem(LOCAL_NOTE_PREFIX + baseName(cn.mediaPath)) || ''; } catch (_) {}
    renderTsChips(); setStatus('浏览器本地暂存'); return;
  }
  const seq = ++cn.loadSeq; setStatus('载入中…');
  try {
    const data = await api('/api/companion/note', { mediaPath: cn.mediaPath });
    if (seq !== cn.loadSeq || cn.mediaPath !== info.filePath) return;
    ui.textarea.value = data?.text || ''; cn.expectedMtime = Number(data?.mtime) || 0; cn.dirty = false;
    renderTsChips(); setStatus(data?.exists ? '已加载' : '新笔记');
  } catch (_) { if (seq === cn.loadSeq && cn.mediaPath === info.filePath) setStatus('载入失败', 'err'); }
}

export function toggleCompanionNote() {
  if (getRightPanelMode() !== 'companion') return false;
  const opened = toggleRightPanel();
  if (opened && cn.viewMode === 'edit') cn.ui?.textarea.focus?.();
  return opened;
}

export function clearCompanionNoteView() {
  teardownSubtitles(); clearSaveTimer();
  cn.loadSeq++; cn.mediaPath = ''; cn.dirty = cn.conflict = false; cn.lastChipKey = '';
  cn.localFrameMap.clear(); clearRightPanel('companion');
}

export function initCompanionNote() {
  if (cn.initialized) return;
  cn.initialized = true; ensureUi();
  document?.addEventListener?.('keydown', (e) => {
    if (!e || getRightPanelMode() !== 'companion' || !cn.mediaPath || (byId('trans-modal') && !byId('trans-modal').hidden)) return;
    const active = document.activeElement;
    if (active && (active.id === 'find-input' || active.closest?.('#trans-modal, #find-bar'))) return;
    const k = String(e.key || '').toLowerCase();
    if (e.altKey && !e.ctrlKey && !e.metaKey && k === 't') { e.preventDefault(); openRightPanel(); insertTimestampAtCursor(); return; }
    if (e.altKey && !e.ctrlKey && !e.metaKey && k === 's' && cn.kind !== 'audio') { e.preventDefault(); openRightPanel(); captureFrame(); return; }
    if ((e.ctrlKey || e.metaKey) && (isRightPanelOpen() || active === cn.ui?.textarea)) {
      if (k === 's') { e.preventDefault(); flushCompanionNote(); }
      else if (e.key === 'Enter') { e.preventDefault(); flushCompanionNote(); playMedia(activeMediaEl()); cn.pausedByNote = false; }
    }
  });
}
