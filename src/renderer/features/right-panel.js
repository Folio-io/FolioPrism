/* ==========================================================================
   FolioPrism（棱阅）—— 共享右侧工作区槽位（批注大纲 / 音视频伴读笔记共用）
   ========================================================================== */

import { $ } from '../core/dom.js';
import { LS } from '../core/state.js';

const MIN_WIDTH = 260;
const MAX_WIDTH = 560;
const DEFAULT_WIDTH = 340;

let currentMode = 'none';
let panelOpen = false;
let initialized = false;

function widthStorageKey() {
  return LS.rightPanelWidth || 'media-reader/rightPanelWidth';
}

function byId(id) {
  if (typeof document === 'undefined') return null;
  if (typeof document.getElementById === 'function') {
    return document.getElementById(id);
  }
  const el = $('#' + id);
  return el && el.id === id ? el : null;
}

function clampWidth(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_WIDTH;
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(n)));
}

function applyPanelWidth(width, persist) {
  const w = clampWidth(width);
  const rootEl = typeof document !== 'undefined' ? document.documentElement : null;
  if (rootEl && rootEl.style && typeof rootEl.style.setProperty === 'function') {
    rootEl.style.setProperty('--right-panel-width', w + 'px');
  }
  if (persist) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(widthStorageKey(), String(w));
      }
    } catch (_) {
      /* ignore */
    }
  }
  return w;
}

function syncPanelDom() {
  const show = panelOpen && currentMode !== 'none';
  const panel = byId('right-panel');
  if (panel) panel.hidden = !show;

  const body = typeof document !== 'undefined' ? document.body : null;
  if (body && body.classList && typeof body.classList.toggle === 'function') {
    body.classList.toggle('right-panel-open', show);
  }

  const btn = byId('btn-right-panel');
  if (btn) {
    btn.hidden = currentMode === 'none';
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('aria-expanded', show ? 'true' : 'false');
    }
  }
}

function mountContent(container, nodeOrList) {
  if (!container) return;
  container.innerHTML = '';
  if (!nodeOrList) return;
  const list = Array.isArray(nodeOrList) ? nodeOrList : [nodeOrList];
  for (const item of list) {
    if (item && typeof container.appendChild === 'function') {
      container.appendChild(item);
    }
  }
}

export function initRightPanel() {
  if (initialized) return;
  initialized = true;

  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(widthStorageKey());
      if (saved) applyPanelWidth(saved, false);
    }
  } catch (_) {
    /* ignore */
  }

  const btnToggle = byId('btn-right-panel');
  if (btnToggle && typeof btnToggle.addEventListener === 'function') {
    btnToggle.addEventListener('click', () => toggleRightPanel());
  }

  const btnClose = byId('rp-close');
  if (btnClose && typeof btnClose.addEventListener === 'function') {
    btnClose.addEventListener('click', () => closeRightPanel());
  }

  const resizer = byId('rp-resizer');
  if (resizer && typeof resizer.addEventListener === 'function') {
    let dragging = false;
    let activePointerId = null;

    const finishDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      const pid = e && e.pointerId !== undefined ? e.pointerId : activePointerId;
      if (pid !== null && pid !== undefined && typeof resizer.releasePointerCapture === 'function') {
        try {
          resizer.releasePointerCapture(pid);
        } catch (_) {
          /* ignore */
        }
      }
      activePointerId = null;
      const body = typeof document !== 'undefined' ? document.body : null;
      if (body && body.classList && typeof body.classList.remove === 'function') {
        body.classList.remove('rp-resizing');
      }
    };

    resizer.addEventListener('pointerdown', (e) => {
      if (e && e.button !== undefined && e.button !== 0) return;
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      dragging = true;
      activePointerId = e && e.pointerId !== undefined ? e.pointerId : null;
      if (activePointerId !== null && typeof resizer.setPointerCapture === 'function') {
        try {
          resizer.setPointerCapture(activePointerId);
        } catch (_) {
          /* ignore */
        }
      }
      const body = typeof document !== 'undefined' ? document.body : null;
      if (body && body.classList && typeof body.classList.add === 'function') {
        body.classList.add('rp-resizing');
      }
    });

    resizer.addEventListener('pointermove', (e) => {
      if (!dragging || !e || typeof e.clientX !== 'number') return;
      const vw =
        (typeof window !== 'undefined' && window.innerWidth) ||
        (typeof document !== 'undefined' && document.documentElement && document.documentElement.clientWidth) ||
        1200;
      applyPanelWidth(vw - e.clientX, true);
    });

    resizer.addEventListener('pointerup', finishDrag);
    resizer.addEventListener('pointercancel', finishDrag);
    resizer.addEventListener('lostpointercapture', finishDrag);
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', (e) => {
      if (!e || e.key !== 'Escape' || e.defaultPrevented) return;
      if (!isRightPanelOpen()) return;
      const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200;
      if (vw > 960) return;
      const lb = byId('lightbox');
      const tm = byId('trans-modal');
      if ((lb && !lb.hidden) || (tm && !tm.hidden)) return;
      closeRightPanel();
    });
  }

  syncPanelDom();
}

export function setRightPanelMode(mode, opts) {
  const o = opts || {};
  const nextMode = mode === 'annotations' || mode === 'companion' ? mode : 'none';
  currentMode = nextMode;

  const titleEl = byId('rp-title');
  if (titleEl) titleEl.textContent = o.title || '';

  mountContent(byId('rp-actions'), o.actionsEl);
  mountContent(byId('rp-body'), o.bodyEl);

  const btn = byId('btn-right-panel');
  if (btn) {
    btn.hidden = nextMode === 'none';
    if (nextMode !== 'none') {
      btn.textContent = o.buttonLabel || '侧栏';
    }
  }

  if (nextMode === 'none') {
    panelOpen = false;
  } else if (typeof o.open === 'boolean') {
    panelOpen = o.open;
  }

  syncPanelDom();
}

export function openRightPanel() {
  if (currentMode === 'none') return false;
  panelOpen = true;
  syncPanelDom();
  return true;
}

export function closeRightPanel() {
  panelOpen = false;
  syncPanelDom();
}

export function toggleRightPanel() {
  if (currentMode === 'none') return false;
  panelOpen = !panelOpen;
  syncPanelDom();
  return panelOpen;
}

export function isRightPanelOpen() {
  return panelOpen && currentMode !== 'none';
}

export function getRightPanelMode() {
  return currentMode;
}

export function clearRightPanel(modeFilter) {
  if (modeFilter && currentMode !== modeFilter) return;
  setRightPanelMode('none', { open: false, title: '' });
}
