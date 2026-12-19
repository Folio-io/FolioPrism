/* ==========================================================================
   FolioPrism（棱阅）—— 阅读进度条、rAF 目录滚动高亮与图片灯箱
   ========================================================================== */

import { $, onEl } from '../core/dom.js';
import { state } from '../core/state.js';

let scrollRaf = 0;

export function updateProgress() {
  const doc = document.documentElement, max = doc.scrollHeight - doc.clientHeight;
  const pct = Math.min(100, Math.max(0, (max > 0 ? (window.scrollY || doc.scrollTop) / max : 0) * 100));
  $('#progress > i').style.width = pct.toFixed(2) + '%';
}

export function updateSpy() {
  if (!state.tocLinks.length) return;
  let current = state.tocLinks[0];
  for (const item of state.tocLinks) {
    if (item.h.getBoundingClientRect().top - 90 <= 1) current = item;
    else break;
  }
  for (const it of state.tocLinks) it.a.classList.toggle('active', it === current);
}

export function onScroll() {
  if (typeof requestAnimationFrame !== 'function') { updateProgress(); updateSpy(); return; }
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; updateProgress(); updateSpy(); });
}

const applyTransform = (img) => { img.style.transform = `translate(${state.tx}px,${state.ty}px) scale(${state.scale})`; };

export function paintLightbox() {
  const item = state.lightboxItems[state.lightboxIndex];
  if (!item) return;
  const img = $('#lb-img');
  img.src = item.src; img.alt = item.caption || '';
  applyTransform(img);
  $('#lb-caption').textContent = item.caption || '';
  $('#lb-count').textContent = `${state.lightboxIndex + 1} / ${state.lightboxItems.length}`;
}

export function openLightbox(index) {
  if (!state.lightboxItems.length) return;
  state.lightboxIndex = Math.max(0, Math.min(index, state.lightboxItems.length - 1));
  state.scale = 1; state.tx = state.ty = 0;
  paintLightbox();
  $('#lightbox').hidden = false;
  document.body.style.overflow = 'hidden';
}

export function closeLightbox() {
  $('#lightbox').hidden = true;
  $('#lb-img').src = '';
  document.body.style.overflow = '';
}

export function stepLightbox(delta) {
  if (!state.lightboxItems.length) return;
  state.lightboxIndex = (state.lightboxIndex + delta + state.lightboxItems.length) % state.lightboxItems.length;
  state.scale = 1; state.tx = state.ty = 0;
  paintLightbox();
}

export function initLightbox() {
  const lb = $('#lightbox'), img = $('#lb-img');
  onEl($('.lb-backdrop', lb), 'click', closeLightbox);
  onEl($('.lb-close', lb), 'click', closeLightbox);
  onEl($('.lb-prev', lb), 'click', (e) => { e.stopPropagation(); stepLightbox(-1); });
  onEl($('.lb-next', lb), 'click', (e) => { e.stopPropagation(); stepLightbox(1); });
  onEl(lb, 'wheel', (e) => {
    if (lb.hidden) return;
    e.preventDefault();
    state.scale = Math.min(6, Math.max(0.2, state.scale * (e.deltaY < 0 ? 1.12 : 0.89)));
    applyTransform(img);
  }, { passive: false });

  let dragging = false, sx = 0, sy = 0;
  onEl(img, 'mousedown', (e) => { dragging = true; sx = e.clientX - state.tx; sy = e.clientY - state.ty; img.classList.add('dragging'); e.preventDefault(); });
  window.addEventListener('mousemove', (e) => { if (!dragging) return; state.tx = e.clientX - sx; state.ty = e.clientY - sy; applyTransform(img); });
  window.addEventListener('mouseup', () => { dragging = false; img.classList.remove('dragging'); });
  document.addEventListener('keydown', (e) => {
    if (lb.hidden) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') stepLightbox(-1);
    else if (e.key === 'ArrowRight') stepLightbox(1);
  });
}
