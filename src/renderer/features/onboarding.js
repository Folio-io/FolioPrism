/* ==========================================================================
   FolioPrism（棱阅）—— 离线首次上手交互引导与演示音频控制器（P1.4）
   ========================================================================== */

import { $, $$, toast } from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';

export const ONBOARDING_VERSION = 'v1';
export const ONBOARDING_GUIDE_URL = '/assets/assets/onboarding/welcome-guide.md';
export const ONBOARDING_DIAGRAM_URL = '/assets/assets/onboarding/guide-diagram.svg';
export const ONBOARDING_AUDIO_URL = '/assets/assets/onboarding/demo-clip.wav';
export const ONBOARDING_VIRTUAL_PATH = '__onboarding__/welcome-guide.md';
export const ONBOARDING_AUDIO_VIRTUAL_PATH = '__onboarding__/demo-clip.wav';
export const ONBOARDING_STEPS = ['bilingual', 'highlight', 'lookup', 'audio'];

const FALLBACK_GUIDE_MD =
  '# 欢迎使用 FolioPrism 棱阅 · 30 秒交互上手\n\n' +
  '这是一份内置离线体验指南，不会改动你的本地硬盘文件。\n\n' +
  '![FolioPrism 伴读工作流](guide-diagram.svg)\n\n' +
  '## 1. 一键双语对照与段落朗读\n\n' +
  '点击顶部「双语」按钮开启逐句双语对照，悬停段落可点击右侧朗读按钮试听。\n\n' +
  'FolioPrism combines clean local typography with sentence-level bilingual reading. ' +
  'Its offline-first architecture keeps your papers and notes on your own device.\n\n' +
  '## 2. 划词查词与原位高亮\n\n' +
  '悬停 semantic、architecture 或 workflow 可触发释义浮层；拖选句子可唤出高亮批注条。\n\n' +
  'Effective technical reading turns passive browsing into an active semantic workflow. ' +
  'Pause over an unfamiliar word in a software architecture note or highlight key passages in place.\n\n' +
  '## 3. 音视频时间戳笔记与快捷回跳\n\n' +
  '点击「试听演示音频」体验 demo-clip.wav，按 Alt+T 打点、Alt+S 截帧，按 Alt+Left 回跳。\n\n' +
  '### 下一步\n\n随时按 Ctrl+O 或拖入本地文档开始阅读。\n';

const ob = {
  active: false,
  mode: 'idle',
  completed: new Set(),
  celebrated: false,
  cachedGuide: '',
  initialized: false,
};

const onboardedKey = () => (LS && LS.onboarded) || 'media-reader/onboarded';

function byId(id) {
  if (typeof document === 'undefined') return null;
  if (typeof document.getElementById === 'function') {
    const el = document.getElementById(id);
    if (el) return el;
  }
  try {
    const el = $('#' + id);
    return el && el.id === id ? el : null;
  } catch (_) { return null; }
}

function onClick(id, fn) {
  const el = byId(id);
  if (el && typeof el.addEventListener === 'function') el.addEventListener('click', fn);
}

function toOriginUrl(assetPath) {
  const p = String(assetPath || '');
  if (!p || /^https?:\/\//i.test(p)) return p;
  try {
    const origin =
      (typeof location !== 'undefined' && location && location.origin) ||
      (typeof window !== 'undefined' && window.location && window.location.origin) || '';
    if (/^https?:\/\//i.test(origin)) {
      return origin.replace(/\/+$/, '') + (p.startsWith('/') ? p : '/' + p);
    }
  } catch (_) { /* ignore */ }
  return p;
}

function rewriteGuideMarkdown(rawMd, resolvedDiagramUrl) {
  const target = resolvedDiagramUrl || toOriginUrl(ONBOARDING_DIAGRAM_URL);
  return String(rawMd || '').replace(
    /(!\[[^\]]*\]\()(?:\.?\/)?(?:\/?assets\/assets\/onboarding\/)?guide-diagram\.svg(\s*(?:"[^"]*"|'[^']*')?\))/g,
    (_, pre, post) => pre + target + post
  );
}

function isOnboardingDocOpen() {
  const cur = String((state && state.currentFile) || '');
  return cur === ONBOARDING_VIRTUAL_PATH || cur === ONBOARDING_AUDIO_VIRTUAL_PATH;
}

function settleOnboardingImages(resolvedDiagramUrl) {
  if (typeof document === 'undefined') return;
  let imgs = [];
  try { imgs = $$('#content img'); } catch (_) { imgs = []; }
  for (const img of imgs) {
    const src = String((img.getAttribute && img.getAttribute('src')) || img.src || '');
    if (!src.includes('guide-diagram.svg')) continue;
    if (!/^https?:\/\//i.test(src) || src.includes('/api/asset')) img.src = resolvedDiagramUrl;
    if (img.style) {
      Object.assign(img.style, {
        maxWidth: '100%', height: 'auto', display: 'block', margin: '1.4em auto', borderRadius: '12px',
      });
    }
  }
}

function renderOnboardingBar() {
  if (typeof document === 'undefined') return;
  const bar = byId('onboarding-bar');
  if (bar) bar.hidden = !ob.active;

  const doneCount = ONBOARDING_STEPS.filter((k) => ob.completed.has(k)).length;
  const progress = byId('ob-progress');
  if (progress) progress.textContent = doneCount + '/' + ONBOARDING_STEPS.length;

  const backBtn = byId('ob-back-guide');
  if (backBtn) backBtn.hidden = ob.mode !== 'audio';
  const audioBtn = byId('ob-try-audio');
  if (audioBtn) audioBtn.hidden = ob.mode === 'audio';

  const root = bar || document;
  for (const key of ONBOARDING_STEPS) {
    let nodes = [];
    try { nodes = $$('[data-ob-step="' + key + '"]', root); } catch (_) { nodes = []; }
    const done = ob.completed.has(key);
    for (const el of nodes) {
      if (el.classList && typeof el.classList.toggle === 'function') el.classList.toggle('done', done);
      if (typeof el.setAttribute === 'function') el.setAttribute('aria-checked', done ? 'true' : 'false');
      const chk = typeof el.querySelector === 'function' ? el.querySelector('.ob-check') : null;
      if (chk) {
        chk.textContent = done ? '✓' : '○';
      } else {
        let base = el.dataset && el.dataset.obLabel;
        if (!base) {
          base = String(el.textContent || '').replace(/^[✓○]\s*/, '').trim();
          if (el.dataset) el.dataset.obLabel = base;
        }
        el.textContent = (done ? '✓ ' : '○ ') + base;
      }
    }
  }
}

async function fetchGuideMarkdown(force, allowFallback) {
  if (!force && ob.cachedGuide) return ob.cachedGuide;
  if (typeof fetch === 'function') {
    try {
      const res = await fetch(ONBOARDING_GUIDE_URL);
      if (res && res.ok && typeof res.text === 'function') {
        const text = await res.text();
        if (text && text.trim()) {
          ob.cachedGuide = text;
          return text;
        }
      }
    } catch (_) { /* 沙箱或离线测试回退至内置指南 */ }
  }
  return allowFallback ? FALLBACK_GUIDE_MD : '';
}

export function isOnboarded() {
  try {
    if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return false;
    return Boolean(localStorage.getItem(onboardedKey()));
  } catch (_) { return false; }
}

export function markOnboarded() {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(onboardedKey(), ONBOARDING_VERSION);
    }
  } catch (_) { /* ignore */ }
}

export function shouldAutoOpenOnboarding(opts) {
  const { launchFile, lastFile } = opts || {};
  return !String(launchFile || '').trim() && !String(lastFile || '').trim() && !isOnboarded();
}

export function hideOnboardingBar() {
  ob.active = false;
  ob.mode = 'idle';
  renderOnboardingBar();
}

export function notifyOnboardingStep(stepKey) {
  const key = String(stepKey || '').trim();
  if (!ONBOARDING_STEPS.includes(key)) return false;
  if (!ob.active && !isOnboardingDocOpen()) return false;

  ob.completed.add(key);
  renderOnboardingBar();

  if (ob.completed.size >= ONBOARDING_STEPS.length) {
    markOnboarded();
    if (!ob.celebrated) {
      ob.celebrated = true;
      toast('已完成全部 4 项快速上手体验！现在可以打开或拖入你自己的文档了');
    }
  }
  return true;
}

export async function openOnboardingGuide({ force = false, auto = false } = {}) {
  if (auto && !byId('onboarding-bar')) return false;
  const rawMd = await fetchGuideMarkdown(Boolean(force), !auto);
  if (!rawMd) return false;
  const resolvedDiagramUrl = toOriginUrl(ONBOARDING_DIAGRAM_URL);
  const markdownText = rewriteGuideMarkdown(rawMd, resolvedDiagramUrl);

  ob.active = true;
  ob.mode = 'guide';
  if (typeof actions.renderOnboardingGuide === 'function') {
    await Promise.resolve(actions.renderOnboardingGuide(markdownText, {
      virtualPath: ONBOARDING_VIRTUAL_PATH,
      diagramUrl: ONBOARDING_DIAGRAM_URL,
      resolvedDiagramUrl,
    }));
  }
  settleOnboardingImages(resolvedDiagramUrl);
  renderOnboardingBar();
  return true;
}

export async function openOnboardingAudio() {
  ob.active = true;
  ob.mode = 'audio';
  if (typeof actions.renderOnboardingAudio === 'function') {
    await Promise.resolve(actions.renderOnboardingAudio({
      url: ONBOARDING_AUDIO_URL,
      virtualPath: ONBOARDING_AUDIO_VIRTUAL_PATH,
      title: 'FolioPrism 演示音频 (demo-clip.wav)',
    }));
  }
  notifyOnboardingStep('audio');
  renderOnboardingBar();
  return true;
}

export function initOnboarding() {
  if (ob.initialized) return;
  ob.initialized = true;
  onClick('ob-dismiss', () => { markOnboarded(); hideOnboardingBar(); });
  onClick('ob-try-audio', () => { Promise.resolve(openOnboardingAudio()).catch(() => {}); });
  onClick('ob-open-settings', () => {
    if (typeof actions.openTranslateSettings === 'function') actions.openTranslateSettings(false);
  });
  onClick('ob-back-guide', () => { Promise.resolve(openOnboardingGuide({ force: true })).catch(() => {}); });
  renderOnboardingBar();
}

export function getOnboardingState() {
  return {
    onboarded: isOnboarded(),
    active: ob.active,
    completedSteps: ONBOARDING_STEPS.filter((k) => ob.completed.has(k)),
    total: ONBOARDING_STEPS.length,
  };
}
