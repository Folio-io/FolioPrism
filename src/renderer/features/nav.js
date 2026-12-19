/* ==========================================================================
   FolioPrism（棱阅）—— 偏好设置、继续阅读、目录同步、拖拽与 Web 顶栏导航
   ========================================================================== */

import { $, byId, onEl, onId, toggleCls, baseName, dirOf, readJsonStore, writeStore, toast } from '../core/dom.js';
import { state, LS, FONT_STEPS, PDF_ZOOM_STEPS, actions } from '../core/state.js';
import { effectivePdfZoom } from '../renderers/pdf.js';

const CONTINUE_MAX = 8, SB_MIN_W = 180, SB_MAX_W = 420, SB_DEFAULT_W = 240;
let currentSidebarWidth = SB_DEFAULT_W;

export function syncRootState(dir) {
  if (!dir) return;
  state.root = dir;
  writeStore(LS.lastRoot, dir);
  try { window.readerNative?.setCurrentRoot?.(dir); } catch (_) {}
}
export const setRoot = (dir) => { syncRootState(dir); return Promise.resolve(); };

const readContinue = () => { const l = readJsonStore(LS.continueFiles, []); return Array.isArray(l) ? l.filter((x) => x?.path) : []; };

export function touchContinue(filePath, ratio) {
  if (!filePath) return;
  const list = readContinue(), i = list.findIndex((x) => x.path === filePath);
  const rec = i >= 0 ? list.splice(i, 1)[0] : { path: filePath, at: 0, ratio: 0 };
  if (typeof ratio === 'number' && Number.isFinite(ratio)) rec.ratio = ratio;
  rec.at = Date.now();
  list.unshift(rec);
  writeStore(LS.continueFiles, JSON.stringify(list.slice(0, CONTINUE_MAX)));
  renderContinue();
}

export function renderContinue() {
  const box = $('#continue');
  if (!box) return;
  box.innerHTML = '';
  const list = readContinue().slice(0, 4);
  if (!list.length) return;
  const label = document.createElement('div');
  label.className = 'side-title side-title-pad'; label.textContent = '继续阅读';
  box.appendChild(label);
  for (const rec of list) {
    const b = document.createElement('button'); b.className = 'continue-item'; b.title = rec.path;
    const name = document.createElement('span'); name.className = 'continue-name'; name.textContent = baseName(rec.path);
    const pct = document.createElement('span'); pct.className = 'continue-pct'; pct.textContent = rec.ratio > 0.005 ? Math.round(rec.ratio * 100) + '%' : '未读';
    b.appendChild(name); b.appendChild(pct);
    b.addEventListener('click', () => { syncRootState(dirOf(rec.path)); actions.openFile?.(rec.path); });
    box.appendChild(b);
  }
}

export function applyTheme(theme, persist = true) {
  const val = String(theme || 'light');
  const isDark = val === 'dark';
  document.body.dataset.theme = val;
  const l = $('#hljs-light'), d = $('#hljs-dark');
  if (l) l.disabled = isDark;
  if (d) d.disabled = !isDark;
  const meta = byId('theme-mode-val');
  if (meta) meta.textContent = isDark ? '深色' : '浅色';
  if (persist) writeStore(LS.theme, val);
  try { window.readerNative?.setTitleBarTheme?.(isDark ? 'dark' : 'light'); } catch (_) {}
}

export function applyFont(size) {
  document.documentElement.style.setProperty('--font-size-base', size + 'px');
  const label = $('#font-label'); if (label) label.textContent = String(size);
  const valEl = byId('font-size-val'); if (valEl) valEl.textContent = size + 'px';
  writeStore(LS.font, String(size));
}

export function applySystemTextScale(scale) {
  const n = Number(scale), clamped = Number.isFinite(n) && n > 0 ? Math.max(0.8, Math.min(2.25, n)) : 1;
  state.systemTextScale = clamped;
  document.documentElement.style.setProperty('--text-scale', String(clamped));
  state.onPdfZoomChanged?.(effectivePdfZoom());
  return clamped;
}

export function applyPdfZoom(pct, silent) {
  const n = parseInt(pct, 10), val = PDF_ZOOM_STEPS.includes(n) ? n : 100;
  state.pdfZoom = val;
  writeStore(LS.pdfZoom, String(val));
  state.onPdfZoomChanged?.(effectivePdfZoom());
  if (!silent) toast(`PDF 缩放：${effectivePdfZoom()}%`);
  return val;
}

function stepFrom(steps, cur, fallback, delta) {
  const base = steps.includes(cur) ? steps.indexOf(cur) : steps.indexOf(fallback);
  const nextIdx = Math.max(0, Math.min(steps.length - 1, base + delta));
  return { val: steps[nextIdx], clamped: nextIdx === base };
}

export function stepPdfZoom(delta) {
  const { val, clamped } = stepFrom(PDF_ZOOM_STEPS, parseInt(state.pdfZoom || 100, 10), 100, delta);
  applyPdfZoom(val, true);
  toast(clamped ? `${delta > 0 ? '已是最大缩放' : '已是最小缩放'}（${effectivePdfZoom()}%）` : `PDF 缩放：${effectivePdfZoom()}%`);
  return val;
}

export function stepFont(delta) {
  if (document.body.classList.contains('pdf-view')) return stepPdfZoom(delta);
  const { val, clamped } = stepFrom(FONT_STEPS, parseInt(localStorage.getItem(LS.font) || '18', 10), 18, delta);
  applyFont(val);
  toast(clamped ? `${delta > 0 ? '已是最大字号' : '已是最小字号'}（${val}px）` : `字号：${val}px`);
  return val;
}

export function applyWide(wide) {
  const isWide = Boolean(wide);
  document.body.classList.toggle('wide', isWide);
  const meta = byId('width-mode-val');
  if (meta) meta.textContent = isWide ? '全宽' : '舒适';
  writeStore(LS.wide, isWide ? '1' : '0');
}
export function toggleWide() {
  applyWide(!document.body.classList.contains('wide'));
  toast(document.body.classList.contains('wide') ? '已切换为全宽' : '已切换为阅读宽度');
}

export function clampSidebarWidth(w) {
  const vw = (typeof window !== 'undefined' && Number(window.innerWidth)) || 1280;
  const maxAllowed = Math.max(SB_MIN_W, Math.min(SB_MAX_W, Math.floor(vw * 0.35)));
  const n = Number(w);
  return Number.isFinite(n) ? Math.max(SB_MIN_W, Math.min(maxAllowed, Math.round(n))) : SB_DEFAULT_W;
}

export function applySidebarWidth(w, persist) {
  currentSidebarWidth = clampSidebarWidth(w);
  document?.documentElement?.style?.setProperty?.('--sidebar-w', currentSidebarWidth + 'px');
  if (persist) writeStore(LS.sidebarWidth, String(currentSidebarWidth));
  return currentSidebarWidth;
}

function initSidebarResizer(resizer) {
  let dragging = false, pid = null, rafId = 0, pendingW = 0;
  const finish = (e) => {
    if (!dragging) return;
    dragging = false;
    if (rafId && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(rafId); rafId = 0; }
    if (pendingW) { applySidebarWidth(pendingW, true); pendingW = 0; } else applySidebarWidth(currentSidebarWidth, true);
    const id = e?.pointerId ?? pid;
    if (id != null) try { resizer.releasePointerCapture?.(id); } catch (_) {}
    pid = null;
    toggleCls(document?.body, 'sb-resizing', false);
  };
  resizer.addEventListener('pointerdown', (e) => {
    if (e?.button !== undefined && e.button !== 0) return;
    e?.preventDefault?.();
    dragging = true; pid = e?.pointerId ?? null;
    if (pid != null) try { resizer.setPointerCapture?.(pid); } catch (_) {}
    toggleCls(document?.body, 'sb-resizing', true);
  });
  resizer.addEventListener('pointermove', (e) => {
    if (!dragging || typeof e?.clientX !== 'number') return;
    const left = byId('sidebar')?.getBoundingClientRect?.().left || 0;
    pendingW = e.clientX - left;
    if (typeof requestAnimationFrame === 'function') {
      if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; if (pendingW) applySidebarWidth(pendingW, false); });
    } else applySidebarWidth(pendingW, false);
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) resizer.addEventListener(ev, finish);
  resizer.addEventListener('dblclick', (e) => { e?.preventDefault?.(); applySidebarWidth(SB_DEFAULT_W, true); });
}

export function applyTocOff(off) {
  const isOff = Boolean(off);
  document.body.classList.toggle('toc-off', isOff);
  writeStore(LS.tocOff, isOff ? '1' : '0');
  const btn = byId('btn-toc-expand') || $('#btn-toc-expand');
  if (btn) {
    btn.setAttribute?.('aria-expanded', isOff ? 'false' : 'true');
    toggleCls(btn, 'active', !isOff);
    btn.title = isOff ? '展开目录栏' : '收起目录栏';
  }
}

export function initPrefs() {
  applyTheme(localStorage.getItem(LS.theme) || 'light');
  const size = parseInt(localStorage.getItem(LS.font) || '18', 10);
  applyFont(FONT_STEPS.includes(size) ? size : 18);
  const zoom = parseInt(localStorage.getItem(LS.pdfZoom) || '100', 10);
  state.pdfZoom = PDF_ZOOM_STEPS.includes(zoom) ? zoom : 100;
  if (typeof window.readerNative?.systemTextScale === 'function') {
    Promise.resolve(window.readerNative.systemTextScale()).then(applySystemTextScale, () => {});
  }
  applyWide(localStorage.getItem(LS.wide) === '1');
  try { const savedW = localStorage.getItem(LS.sidebarWidth); if (savedW) applySidebarWidth(savedW, false); } catch (_) {}
  applyTocOff(localStorage.getItem(LS.tocOff) === '1');

  const isNarrow = () => typeof window.innerWidth === 'number' && window.innerWidth <= 780;
  onId('btn-theme', 'click', () => applyTheme(document.body.dataset.theme === 'dark' ? 'light' : 'dark'));
  onId('btn-toc-expand', 'click', () => {
    if (isNarrow()) {
      const open = document.body.classList.toggle('sidebar-open');
      const btn = byId('btn-toc-expand') || $('#btn-toc-expand');
      btn?.setAttribute?.('aria-expanded', open ? 'true' : 'false');
      toggleCls(btn, 'active', open);
    } else {
      applyTocOff(!document.body.classList.contains('toc-off'));
    }
  });
  const sbResizer = byId('sb-resizer');
  if (sbResizer?.addEventListener) initSidebarResizer(sbResizer);
  window?.addEventListener?.('resize', () => {
    const clamped = clampSidebarWidth(currentSidebarWidth);
    if (clamped !== currentSidebarWidth) applySidebarWidth(clamped, false);
  });
  window?.addEventListener?.('folioprism:state-external-sync', (ev) => {
    const k = ev?.detail?.key;
    if (k === LS.sidebarWidth && ev?.detail?.value) applySidebarWidth(ev.detail.value, false);
    else if (k === LS.theme && ev?.detail?.value) applyTheme(ev.detail.value, false);
  });
}

export function initNav() {
  const native = window.readerNative;
  const isElectron = Boolean(native?.isElectron);
  const isMac = isElectron && /mac/i.test(String(typeof navigator !== 'undefined' ? (navigator.platform || navigator.userAgent || '') : ''));
  toggleCls(document.body, 'is-electron', isElectron);
  toggleCls(document.body, 'is-mac', isMac);

  native?.onOpenFile?.((p) => { if (p) actions.openPath?.(p); });
  native?.onViewAction?.((act) => {
    const map = {
      'font-inc': () => stepFont(1), 'font-dec': () => stepFont(-1), 'toggle-width': toggleWide,
      'translate-settings': () => actions.openTranslateSettings?.(false),
      'open-onboarding': () => actions.openOnboardingGuide?.({ force: true }),
    };
    map[act]?.();
  });

  window.addEventListener('dragover', (e) => { if (e.dataTransfer) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  window.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    e.preventDefault();
    let p = '';
    try { p = native?.pathForFile?.(file) || ''; } catch (_) {}
    if (p && actions.openPath) return actions.openPath(p);
    if (actions.openWebLocalFile) return actions.openWebLocalFile(file);
    toast('无法读取拖入文件的路径，请改用「文件 → 打开文件…」', 'err');
  });

  const fileInput = byId('web-file-input');
  const openLocalPicker = () => { if (fileInput) { fileInput.value = ''; fileInput.click(); } };
  const openDocPicker = async () => {
    if (isElectron && typeof native?.pickFile === 'function') {
      const chosen = await native.pickFile(state.root || '');
      if (chosen) actions.openPath?.(chosen);
    } else openLocalPicker();
  };

  const appWrap = byId('app-menu-wrap'), appBtn = byId('btn-app-menu'), appDrop = byId('app-menu-dropdown');
  const setWrap = byId('settings-menu'), setBtn = byId('btn-settings-menu'), setDrop = byId('settings-dropdown');
  const closeMenu = (drop, btn) => { if (drop) drop.hidden = true; btn?.setAttribute?.('aria-expanded', 'false'); };
  const closeAllMenus = () => { closeMenu(appDrop, appBtn); closeMenu(setDrop, setBtn); };

  onEl(appBtn, 'click', (e) => {
    e?.stopPropagation?.();
    closeMenu(setDrop, setBtn);
    if (isElectron && typeof native?.popupAppMenu === 'function') { native.popupAppMenu(); return; }
    if (!appDrop) return;
    const open = Boolean(appDrop.hidden);
    appDrop.hidden = !open;
    appBtn.setAttribute?.('aria-expanded', String(open));
  });

  onEl(setBtn, 'click', (e) => {
    e?.stopPropagation?.();
    closeMenu(appDrop, appBtn);
    if (!setDrop) return;
    const open = Boolean(setDrop.hidden);
    setDrop.hidden = !open;
    setBtn.setAttribute?.('aria-expanded', String(open));
  });

  for (const [id, fn, keepOpen] of [
    ['btn-menu-open-file', openLocalPicker, false],
    ['btn-web-font-inc', () => stepFont(1), false],
    ['btn-web-font-dec', () => stepFont(-1), false],
    ['btn-web-width', toggleWide, false],
    ['btn-web-translate-settings', () => actions.openTranslateSettings?.(false), false],
    ['btn-menu-onboarding', () => actions.openOnboardingGuide?.({ force: true }), false],
    ['btn-set-font-dec', () => stepFont(-1), true],
    ['btn-set-font-inc', () => stepFont(1), true],
    ['btn-set-width', toggleWide, true],
    ['btn-set-translate', () => actions.openTranslateSettings?.(false), false],
    ['btn-set-onboarding', () => actions.openOnboardingGuide?.({ force: true }), false],
  ]) onId(id, 'click', (e) => { if (keepOpen) e?.stopPropagation?.(); else closeAllMenus(); fn(); });

  onId('btn-new-tab', 'click', () => { Promise.resolve(openDocPicker()).catch(() => {}); });
  onId('btn-ai-draft', 'click', () => toast('✨ AI 起草功能即将推出，敬请期待'));
  onId('btn-ai-assistant', 'click', () => toast('✨ AI 助手功能即将推出，敬请期待'));

  document.addEventListener('click', (e) => {
    if (appDrop && !appDrop.hidden && !appWrap?.contains?.(e.target)) closeMenu(appDrop, appBtn);
    if (setDrop && !setDrop.hidden && !setWrap?.contains?.(e.target)) closeMenu(setDrop, setBtn);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ((appDrop && !appDrop.hidden) || (setDrop && !setDrop.hidden))) closeAllMenus();
    if (!isElectron && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'o') {
      e.preventDefault?.();
      openLocalPicker();
    }
  });
  onEl(fileInput, 'change', () => { const f = fileInput.files?.[0]; if (f) actions.openWebLocalFile?.(f); });
}
