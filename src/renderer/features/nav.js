/* ==========================================================================
   FolioPrism（棱阅）—— 偏好设置、继续阅读、目录同步、拖拽与 Web 顶栏导航
   ========================================================================== */

import { $, onEl, onId, baseName, dirOf, readJsonStore, writeStore, toast } from '../core/dom.js';
import { state, LS, FONT_STEPS, PDF_ZOOM_STEPS, actions } from '../core/state.js';
import { effectivePdfZoom } from '../renderers/pdf.js';

const CONTINUE_MAX = 8;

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

export function applyTheme(theme) {
  document.body.dataset.theme = theme;
  const l = $('#hljs-light'), d = $('#hljs-dark');
  if (l) l.disabled = theme === 'dark';
  if (d) d.disabled = theme !== 'dark';
  writeStore(LS.theme, theme);
}

export function applyFont(size) {
  document.documentElement.style.setProperty('--font-size-base', size + 'px');
  const label = $('#font-label'); if (label) label.textContent = String(size);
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

export function applyWide(wide) { document.body.classList.toggle('wide', Boolean(wide)); writeStore(LS.wide, wide ? '1' : '0'); }
export function toggleWide() {
  applyWide(!document.body.classList.contains('wide'));
  toast(document.body.classList.contains('wide') ? '已切换为全宽' : '已切换为阅读宽度');
}

export function applyTocOff(off) {
  const isOff = Boolean(off);
  document.body.classList.toggle('toc-off', isOff);
  writeStore(LS.tocOff, isOff ? '1' : '0');
  for (const sel of ['#btn-toc', '#btn-toc-expand']) $(sel)?.setAttribute?.('aria-expanded', isOff ? 'false' : 'true');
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
  applyTocOff(localStorage.getItem(LS.tocOff) === '1');

  const isNarrow = () => typeof window.innerWidth === 'number' && window.innerWidth <= 780;
  onId('btn-theme', 'click', () => applyTheme(document.body.dataset.theme === 'dark' ? 'light' : 'dark'));
  onId('btn-toc', 'click', () => (isNarrow() ? document.body.classList.remove('sidebar-open') : applyTocOff(true)));
  onId('btn-toc-expand', 'click', () => (isNarrow() ? document.body.classList.toggle('sidebar-open') : applyTocOff(false)));
}

export function initNav() {
  const native = window.readerNative;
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

  const isElectron = Boolean(native?.isElectron);
  const btnOpen = $('#btn-web-open-file'), menu = $('#web-view-menu'), btnMenu = $('#web-view-menu') ? $('#btn-web-view-menu') : null;
  const dropdown = $('#web-view-dropdown'), fileInput = $('#web-file-input');
  const closeMenu = () => { if (dropdown) dropdown.hidden = true; btnMenu?.setAttribute?.('aria-expanded', 'false'); };
  if (btnOpen) btnOpen.hidden = isElectron;
  if (menu) menu.hidden = isElectron;

  if (!isElectron) {
    onEl(btnOpen, 'click', () => { closeMenu(); if (fileInput) { fileInput.value = ''; fileInput.click(); } });
    if (menu && btnMenu && dropdown) {
      onEl(btnMenu, 'click', (e) => {
        e.stopPropagation();
        const open = Boolean(dropdown.hidden);
        dropdown.hidden = !open;
        btnMenu.setAttribute?.('aria-expanded', String(open));
      });
      for (const [id, fn] of [
        ['btn-web-font-inc', () => stepFont(1)], ['btn-web-font-dec', () => stepFont(-1)],
        ['btn-web-width', toggleWide], ['btn-web-translate-settings', () => actions.openTranslateSettings?.(false)],
      ]) onId(id, 'click', () => { closeMenu(); fn(); });
      document.addEventListener('click', (e) => { if (!dropdown.hidden && !menu.contains?.(e.target)) closeMenu(); });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !dropdown.hidden) closeMenu(); });
    }
  }
  onEl(fileInput, 'change', () => { const f = fileInput.files?.[0]; if (f) actions.openWebLocalFile?.(f); });
}
