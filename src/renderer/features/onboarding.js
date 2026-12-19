/* ==========================================================================
   FolioPrism（棱阅）—— 离线首次上手交互引导与演示音频控制器（P1.4）
   ========================================================================== */

import { $$, byId, onId, writeStore, toast } from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';

export const ONBOARDING_VERSION = 'v1';
export const ONBOARDING_GUIDE_URL = '/assets/assets/onboarding/welcome-guide.md';
export const ONBOARDING_DIAGRAM_URL = '/assets/assets/onboarding/guide-diagram.svg';
export const ONBOARDING_AUDIO_URL = '/assets/assets/onboarding/demo-clip.wav';
export const ONBOARDING_VIRTUAL_PATH = '__onboarding__/welcome-guide.md';
export const ONBOARDING_AUDIO_VIRTUAL_PATH = '__onboarding__/demo-clip.wav';
export const ONBOARDING_STEPS = ['bilingual', 'highlight', 'lookup', 'audio'];

const FALLBACK_GUIDE_MD =
  '# 欢迎使用 FolioPrism 棱阅 · 30 秒交互上手\n\n这是一份内置离线体验指南，不会改动你的本地硬盘文件。\n\n' +
  '![FolioPrism 伴读工作流](guide-diagram.svg)\n\n## 1. 一键双语对照与段落朗读\n\n' +
  '点击顶部「双语」按钮开启逐句双语对照，悬停段落可点击右侧朗读按钮试听。\n\n' +
  'FolioPrism combines clean local typography with sentence-level bilingual reading. Its offline-first architecture keeps your papers and notes on your own device.\n\n' +
  '## 2. 划词查词与原位高亮\n\n悬停 semantic、architecture 或 workflow 可触发释义浮层；拖选句子可唤出高亮批注条。\n\n' +
  'Effective technical reading turns passive browsing into an active semantic workflow. Pause over an unfamiliar word in a software architecture note or highlight key passages in place.\n\n' +
  '## 3. 音视频时间戳笔记与快捷回跳\n\n点击「试听演示音频」体验 demo-clip.wav，按 Alt+T 打点、Alt+S 截帧，按 Alt+Left 回跳。\n\n' +
  '### 下一步\n\n随时按 Ctrl+O 或拖入本地文档开始阅读。\n';

const ob = { active: false, mode: 'idle', completed: new Set(), celebrated: false, cachedGuide: '', initialized: false };
const onboardedKey = () => LS?.onboarded || 'media-reader/onboarded';
const isOnboardingOpen = () => state?.currentFile === ONBOARDING_VIRTUAL_PATH || state?.currentFile === ONBOARDING_AUDIO_VIRTUAL_PATH;

function toOriginUrl(p) {
  if (!p || /^https?:\/\//i.test(p)) return String(p || '');
  try {
    const origin = (typeof location !== 'undefined' && location?.origin) || window?.location?.origin || '';
    if (/^https?:\/\//i.test(origin)) return origin.replace(/\/+$/, '') + (p.startsWith('/') ? p : '/' + p);
  } catch (_) {}
  return p;
}

function renderOnboardingBar() {
  if (typeof document === 'undefined') return;
  const bar = byId('onboarding-bar');
  if (bar) bar.hidden = !ob.active;
  const progress = byId('ob-progress');
  if (progress) progress.textContent = `${ONBOARDING_STEPS.filter((k) => ob.completed.has(k)).length}/${ONBOARDING_STEPS.length}`;
  if (byId('ob-back-guide')) byId('ob-back-guide').hidden = ob.mode !== 'audio';
  if (byId('ob-try-audio')) byId('ob-try-audio').hidden = ob.mode === 'audio';
  const root = bar || document;
  for (const key of ONBOARDING_STEPS) {
    const done = ob.completed.has(key);
    let nodes = [];
    try { nodes = $$(`[data-ob-step="${key}"]`, root); } catch (_) {}
    for (const el of nodes) {
      el.classList?.toggle('done', done);
      el.setAttribute?.('aria-checked', String(done));
      const chk = el.querySelector?.('.ob-check');
      if (chk) chk.textContent = done ? '✓' : '○';
      else {
        const base = el.dataset?.obLabel || String(el.textContent || '').replace(/^[✓○]\s*/, '').trim();
        if (el.dataset) el.dataset.obLabel = base;
        el.textContent = `${done ? '✓ ' : '○ '}${base}`;
      }
    }
  }
}

async function fetchGuideMarkdown(force, allowFallback) {
  if (!force && ob.cachedGuide) return ob.cachedGuide;
  if (typeof fetch === 'function') {
    try {
      const res = await fetch(ONBOARDING_GUIDE_URL);
      const text = res?.ok && typeof res.text === 'function' ? await res.text() : '';
      if (text.trim()) return (ob.cachedGuide = text);
    } catch (_) {}
  }
  return allowFallback ? FALLBACK_GUIDE_MD : '';
}

export const isOnboarded = () => { try { return Boolean(localStorage?.getItem(onboardedKey())); } catch (_) { return false; } };
export const markOnboarded = () => writeStore(onboardedKey(), ONBOARDING_VERSION);
export const shouldAutoOpenOnboarding = ({ launchFile, lastFile } = {}) => !String(launchFile || '').trim() && !String(lastFile || '').trim() && !isOnboarded();
export function hideOnboardingBar() { ob.active = false; ob.mode = 'idle'; renderOnboardingBar(); }

export function notifyOnboardingStep(stepKey) {
  const key = String(stepKey || '').trim();
  if (!ONBOARDING_STEPS.includes(key) || (!ob.active && !isOnboardingOpen())) return false;
  ob.completed.add(key);
  renderOnboardingBar();
  if (ob.completed.size >= ONBOARDING_STEPS.length) {
    markOnboarded();
    if (!ob.celebrated) { ob.celebrated = true; toast('已完成全部 4 项快速上手体验！现在可以打开或拖入你自己的文档了'); }
  }
  return true;
}

export async function openOnboardingGuide({ force = false, auto = false } = {}) {
  if (auto && byId('onboarding-bar')?.id !== 'onboarding-bar') return false;
  const rawMd = await fetchGuideMarkdown(Boolean(force), !auto);
  if (!rawMd) return false;
  const resolvedDiagramUrl = toOriginUrl(ONBOARDING_DIAGRAM_URL);
  const md = String(rawMd).replace(
    /(!\[[^\]]*\]\()(?:\.?\/)?(?:\/?assets\/assets\/onboarding\/)?guide-diagram\.svg(\s*(?:"[^"]*"|'[^']*')?\))/g,
    (_, pre, post) => pre + resolvedDiagramUrl + post
  );
  ob.active = true; ob.mode = 'guide';
  await Promise.resolve(actions.renderOnboardingGuide?.(md, { virtualPath: ONBOARDING_VIRTUAL_PATH, diagramUrl: ONBOARDING_DIAGRAM_URL, resolvedDiagramUrl }));
  try {
    for (const img of $$('#content img')) {
      const src = String(img.getAttribute?.('src') || img.src || '');
      if (src.includes('guide-diagram.svg') && img.style) Object.assign(img.style, { maxWidth: '100%', height: 'auto', display: 'block', margin: '1.4em auto', borderRadius: '12px' });
    }
  } catch (_) {}
  renderOnboardingBar();
  return true;
}

export async function openOnboardingAudio() {
  ob.active = true; ob.mode = 'audio';
  await Promise.resolve(actions.renderOnboardingAudio?.({
    url: ONBOARDING_AUDIO_URL, virtualPath: ONBOARDING_AUDIO_VIRTUAL_PATH, title: 'FolioPrism 演示音频 (demo-clip.wav)',
  }));
  notifyOnboardingStep('audio');
  renderOnboardingBar();
  return true;
}

export function initOnboarding() {
  if (ob.initialized) return;
  ob.initialized = true;
  onId('ob-dismiss', 'click', () => { markOnboarded(); hideOnboardingBar(); });
  onId('ob-try-audio', 'click', () => { Promise.resolve(openOnboardingAudio()).catch(() => {}); });
  onId('ob-open-settings', 'click', () => actions.openTranslateSettings?.(false));
  onId('ob-back-guide', 'click', () => { Promise.resolve(openOnboardingGuide({ force: true })).catch(() => {}); });
  renderOnboardingBar();
}

export const getOnboardingState = () => ({
  onboarded: isOnboarded(), active: ob.active,
  completedSteps: ONBOARDING_STEPS.filter((k) => ob.completed.has(k)), total: ONBOARDING_STEPS.length,
});
