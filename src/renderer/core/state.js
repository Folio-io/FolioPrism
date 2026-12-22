/* ==========================================================================
   FolioPrism（棱阅）—— 全局状态、语言表、跨层动作桥接与滚动位置记忆
   ========================================================================== */

import { $$, readJsonStore, writeStore } from './dom.js';

export const state = {
  config: null, root: null, currentFile: null, tocLinks: [], lightboxItems: [], lightboxIndex: 0,
  scale: 1, tx: 0, ty: 0, translatable: false, docLang: '', activeBlobUrl: '', activeBlobUrls: [],
  isWebLocalFile: false, systemTextScale: 1, pdfZoom: 100, onPdfZoomChanged: null, onPdfConfigChanged: null,
  pdfFlow: null, pdfViewer: null, selectionBarOpen: false, statusInfo: null,
};

export const LS = {
  theme: 'media-reader/theme', font: 'media-reader/font', pdfZoom: 'media-reader/pdfZoom',
  wide: 'media-reader/wide', tocOff: 'media-reader/tocOff', sidebarWidth: 'media-reader/sidebarWidth',
  lastRoot: 'media-reader/lastRoot',
  lastFile: 'media-reader/lastFile', scroll: 'media-reader/scroll', bilingual: 'media-reader/bilingualMode',
  continueFiles: 'media-reader/continueFiles', video: 'media-reader/videoProgress',
  rightPanelWidth: 'media-reader/rightPanelWidth', annotations: 'media-reader/annotations',
  tabs: 'media-reader/tabs', onboarded: 'media-reader/onboarded', vocab: 'media-reader/vocab',
  favorites: 'media-reader/favorites', workspaces: 'media-reader/workspaces',
  activeWorkspace: 'media-reader/activeWorkspace', sidebarTab: 'media-reader/sidebarTab',
  outlineListTab: 'media-reader/outlineListTab',
};

export const FONT_STEPS = [16, 17, 18, 20, 22];
export const PDF_ZOOM_STEPS = [75, 90, 100, 115, 130, 150, 175, 200];

const LANG_ROWS = [
  ['zh-CN', '简体中文', 'zh-CN-XiaoxiaoNeural'], ['zh-TW', '繁體中文', 'zh-TW-HsiaoChenNeural'],
  ['en', 'English', 'en-US-AriaNeural'], ['ja', '日本語', 'ja-JP-NanamiNeural'],
  ['ko', '한국어', 'ko-KR-SunHiNeural'], ['fr', 'Français', 'fr-FR-DeniseNeural'],
  ['de', 'Deutsch', 'de-DE-TanjaNeural'], ['es', 'Español', 'es-ES-ElviraNeural'],
  ['pt', 'Português', 'pt-BR-FranciscaNeural'], ['ru', 'Русский', 'ru-RU-SvetlanaNeural'],
  ['it', 'Italiano', 'it-IT-ElsaNeural'], ['ar', 'العربية', 'ar-SA-ZariyahNeural'],
  ['hi', 'हिन्दी', 'hi-IN-SwaraNeural'], ['th', 'ไทย', 'th-TH-PremwadeeNeural'],
  ['vi', 'Tiếng Việt', 'vi-VN-HoaiMyNeural'], ['id', 'Bahasa Indonesia', 'id-ID-GadisNeural'],
  ['tr', 'Türkçe', 'tr-TR-EmelNeural'], ['nl', 'Nederlands', 'nl-NL-ColetteNeural'],
  ['pl', 'Polski', 'pl-PL-ZofiaNeural'],
];

export const LANGS = LANG_ROWS.map(([code, name]) => ({ code, name }));
export const VOICE_BY_LANG = Object.fromEntries(LANG_ROWS.map(([code, , voice]) => [code, voice]));
export const LATIN_TTS_LANGS = new Set(['en', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'pl', 'tr', 'vi', 'id']);

export const pdfTextCache = new Map();
export const pdfPagesCache = new Map();
export const PDF_TEXT_TTL = 30 * 60 * 1000;

export const runtimeCfg = {
  trans: null,
  tts: { engine: 'auto', voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
};

export const actions = Object.create(null);
export const registerActions = (map) => Object.assign(actions, map || {});

let openSeq = 0;
export const getOpenSeq = () => openSeq;
export const nextOpenSeq = () => ++openSeq;

export function registerBlobUrl(url) {
  if (url) state.activeBlobUrls.push(url);
  return url;
}

export function revokeActiveBlobUrl() {
  const revoke = typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function' ? URL.revokeObjectURL.bind(URL) : null;
  if (state.activeBlobUrl) { try { revoke?.(state.activeBlobUrl); } catch (_) {} state.activeBlobUrl = ''; }
  for (const u of state.activeBlobUrls) try { revoke?.(u); } catch (_) {}
  state.activeBlobUrls.length = 0;
}

export function cleanupActiveMedia() {
  $$('#content video, #content audio').forEach((m) => {
    try { m.pause?.(); m.removeAttribute('src'); m.load?.(); } catch (_) {}
  });
  revokeActiveBlobUrl();
}

const SCROLL_MAX_FILES = 200;
export function readScrollMap() {
  const m = readJsonStore(LS.scroll, {});
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}

export function saveScroll(filePath) {
  if (!filePath) return;
  const doc = document.documentElement;
  const max = doc.scrollHeight - doc.clientHeight;
  const ratio = max > 0 ? Math.min(1, Math.max(0, (window.scrollY || 0) / max)) : 0;
  const map = readScrollMap();
  map[filePath] = Math.round(ratio * 1000) / 1000;
  const keys = Object.keys(map);
  if (keys.length > SCROLL_MAX_FILES) keys.slice(0, keys.length - SCROLL_MAX_FILES).forEach((k) => { delete map[k]; });
  writeStore(LS.scroll, map);
  actions.touchContinue?.(filePath, map[filePath]);
}

export function restoreScroll(filePath) {
  const v = filePath ? readScrollMap()[filePath] : null;
  const ratio = typeof v === 'number' && v > 0 ? v : null;
  const doc = document.documentElement;
  const top = ratio == null ? 0 : Math.round(ratio * Math.max(0, doc.scrollHeight - doc.clientHeight));
  window.scrollTo({ top, left: 0, behavior: 'instant' });
  actions.updateProgress?.();
  return top;
}
