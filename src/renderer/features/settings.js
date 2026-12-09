/* ==========================================================================
   FolioPrism（棱阅）—— 翻译与语音设置弹窗（三标签页 / 预设 / 连接测试 / 术语表）
   ========================================================================== */

import { $, escapeHtml, extOf, dirOf, toast } from '../core/dom.js';
import { state, LANGS, runtimeCfg, actions } from '../core/state.js';
import { api, apiPost } from '../core/api.js';
import {
  isInstallInFlight, setInstallButtonsDisabled, renderEngineStatus,
  startEngineInstall, bindEngineInstallerControls,
} from './engine-installer.js';

export const PROVIDER_PRESETS = {
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  ollama: { label: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
};

const SETTINGS_TABS = ['quick', 'glossary-tts', 'engines'];
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CHANNEL_NOTES = {
  openai: '稳定官方 / 本地模型通道：支持 DeepSeek、OpenAI 及本地 Ollama，译文质量更稳，不依赖第三方免费网页接口。',
  google: '社区免配免费通道：无需 Key，依赖 Google 网页翻译接口，需要当前网络可访问 Google。',
  bing: '社区免配免费通道：无需 Key，依赖 Bing 网页翻译接口，偶发鉴权或限流时可改用 OpenAI 兼容稳定接口。',
};

let translateStatusPromise = null;
let activeSettingsTab = 'quick';
let testConnInFlight = false;
const glossaryDraft = { global: '', byDir: {}, scope: 'global', activeDir: '' };

const byId = (id) => (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(id) : null);
const toggleCls = (el, cls, on) => { if (el && el.classList && typeof el.classList.toggle === 'function') el.classList.toggle(cls, on); };
const onEl = (el, ev, fn) => { if (el && typeof el.addEventListener === 'function') el.addEventListener(ev, fn); };
const valOf = (id) => { const el = byId(id) || $('#' + id); return String((el && el.value) || ''); };
const queryAll = (sel) => {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
  try { return Array.from(document.querySelectorAll(sel) || []); } catch (_) { return []; }
};
const getDataAttr = (el, key, attr) =>
  !el ? '' : (el.dataset && typeof el.dataset[key] === 'string' && el.dataset[key]) || (typeof el.getAttribute === 'function' ? (el.getAttribute(attr) || '') : '');
const setSelectVal = (sel, val, fallback) => {
  const el = $(sel);
  if (!el) return;
  el.value = val || fallback;
  if (!el.value) el.value = fallback;
};

function getGlossaryHelper() {
  if (typeof window !== 'undefined' && window.FolioGlossary) return window.FolioGlossary;
  const normalizeDirKey = (d) => String(d == null ? '' : d).trim().replace(/[\\/]+$/, '');
  const getDirGlossaryText = (g, d) => {
    const k = normalizeDirKey(d);
    return k && !UNSAFE_KEYS.has(k) && g && g.byDir && typeof g.byDir[k] === 'string' ? g.byDir[k] : '';
  };
  const parseGlossary = (raw) => {
    const seen = new Map();
    let invalidCount = 0;
    for (const ln of String(raw == null ? '' : raw).split(/\r?\n/)) {
      const t = ln.trim();
      if (!t || t.startsWith('#') || t.startsWith('//')) continue;
      const eq = t.indexOf('=');
      const source = eq > 0 ? t.slice(0, eq).trim() : '';
      const rawTgt = eq > 0 ? t.slice(eq + 1).trim() : '';
      if (!source || !rawTgt) { invalidCount++; continue; }
      const keepOriginal = rawTgt === '[不翻译]';
      seen.set(source.toLowerCase(), { source, target: keepOriginal ? source : rawTgt, keepOriginal });
    }
    const entries = Array.from(seen.values());
    return { entries, count: entries.length, invalidCount };
  };
  return {
    TRANSLATION_STYLES: { academic: { id: 'academic', label: '学术严谨' }, technical: { id: 'technical', label: '技术精确' }, fluent: { id: 'fluent', label: '自然流畅' } },
    normalizeStyle: (s) => (s === 'technical' || s === 'fluent' ? s : 'academic'),
    normalizeDirKey, getDirGlossaryText, parseGlossary,
    resolveEffectiveGlossary: (g, d) => {
      const m = new Map();
      for (const e of parseGlossary(g && g.global).entries) m.set(e.source.toLowerCase(), e);
      for (const e of parseGlossary(getDirGlossaryText(g, d)).entries) m.set(e.source.toLowerCase(), e);
      return { entries: Array.from(m.values()) };
    },
    glossaryFingerprint: (style, entries) =>
      String(style || 'academic') + ':' + (entries || []).map((e) => e.source + '=' + e.target + ':' + (e.keepOriginal ? 1 : 0)).join('|'),
  };
}

function findDirStorageKey(byDir, normDir) {
  if (!normDir || UNSAFE_KEYS.has(normDir)) return '';
  if (Object.prototype.hasOwnProperty.call(byDir, normDir)) return normDir;
  if (/^[A-Za-z]:/.test(normDir) || /^\\\\/.test(normDir)) {
    const gHelper = getGlossaryHelper();
    const low = normDir.toLowerCase();
    const hit = Object.keys(byDir).find((k) => !UNSAFE_KEYS.has(k) && gHelper.normalizeDirKey(k).toLowerCase() === low);
    if (hit) return hit;
  }
  return normDir;
}

function flushGlossaryEditor() {
  const textEl = byId('tm-glossary-text');
  if (!textEl) return;
  if (glossaryDraft.scope === 'dir' && glossaryDraft.activeDir) {
    const key = findDirStorageKey(glossaryDraft.byDir, glossaryDraft.activeDir);
    if (key) glossaryDraft.byDir[key] = textEl.value || '';
  } else {
    glossaryDraft.global = textEl.value || '';
  }
}

function renderGlossaryCount() {
  const countEl = byId('tm-glossary-count');
  const textEl = byId('tm-glossary-text');
  if (!countEl || !textEl) return;
  const parsed = getGlossaryHelper().parseGlossary(textEl.value || '');
  countEl.textContent = parsed.count + ' 条术语' +
    (parsed.invalidCount ? '（忽略 ' + parsed.invalidCount + ' 行格式错误）' : '') +
    ' · 格式：原词 = 译法 或 原词 = [不翻译]';
}

function renderGlossaryScopeUI() {
  const gHelper = getGlossaryHelper();
  const scopeEl = byId('tm-glossary-scope');
  const dirLabel = byId('tm-glossary-dir-label');
  const textEl = byId('tm-glossary-text');
  if (glossaryDraft.scope === 'dir' && !glossaryDraft.activeDir) glossaryDraft.scope = 'global';
  if (scopeEl) {
    scopeEl.value = glossaryDraft.scope;
    const dirOpt = Array.from(scopeEl.options || []).find((o) => o.value === 'dir');
    if (dirOpt) dirOpt.disabled = !glossaryDraft.activeDir;
  }
  if (dirLabel) {
    dirLabel.hidden = glossaryDraft.scope !== 'dir';
    dirLabel.textContent = glossaryDraft.activeDir ? '目录：' + glossaryDraft.activeDir : '';
  }
  if (textEl) {
    textEl.value = glossaryDraft.scope === 'dir' && glossaryDraft.activeDir
      ? gHelper.getDirGlossaryText(glossaryDraft, glossaryDraft.activeDir) : glossaryDraft.global;
  }
  renderGlossaryCount();
}

function upsertGlossaryLine(rawText, word, meaning) {
  const lines = String(rawText == null ? '' : rawText).split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const targetLow = word.toLowerCase();
  const idx = lines.findIndex((ln) => {
    const t = ln.trim();
    const eq = t && !t.startsWith('#') && !t.startsWith('//') ? t.indexOf('=') : -1;
    return eq > 0 && t.slice(0, eq).trim().toLowerCase() === targetLow;
  });
  if (idx >= 0) lines[idx] = word + ' = ' + meaning;
  else lines.push(word + ' = ' + meaning);
  return lines.join('\n');
}

export async function appendGlossaryTerm(word, meaning, opts) {
  const w = String(word == null ? '' : word).replace(/[\r\n=]+/g, ' ').trim();
  const m = String(meaning == null ? '' : meaning).replace(/[\r\n]+/g, ' ').trim();
  if (!w || !m) throw new Error('术语原词和译法不能为空');
  if (!runtimeCfg.trans) await loadTranslateStatus();
  const prevG = (runtimeCfg.trans && runtimeCfg.trans.glossary && typeof runtimeCfg.trans.glossary === 'object') ? runtimeCfg.trans.glossary : {};
  const nextGlossary = {
    global: typeof prevG.global === 'string' ? prevG.global : '',
    byDir: Object.assign({}, prevG.byDir && typeof prevG.byDir === 'object' ? prevG.byDir : {}),
  };
  const o = opts && typeof opts === 'object' ? opts : {};
  const rawDir = typeof o.dir === 'string' ? o.dir : (!state.isWebLocalFile && state.currentFile ? dirOf(state.currentFile) : '');
  const normDir = getGlossaryHelper().normalizeDirKey(rawDir);
  const useDir = o.scope === 'dir' && normDir && !UNSAFE_KEYS.has(normDir);
  if (useDir) {
    const key = findDirStorageKey(nextGlossary.byDir, normDir);
    if (key) nextGlossary.byDir[key] = upsertGlossaryLine(nextGlossary.byDir[key] || '', w, m);
  } else {
    nextGlossary.global = upsertGlossaryLine(nextGlossary.global, w, m);
  }
  const saved = await apiPost('/api/translate/config', { glossary: nextGlossary });
  runtimeCfg.trans = saved && typeof saved === 'object' ? saved : Object.assign({}, runtimeCfg.trans || {}, { glossary: nextGlossary });
  const effG = (runtimeCfg.trans && runtimeCfg.trans.glossary) || nextGlossary;
  glossaryDraft.global = typeof effG.global === 'string' ? effG.global : '';
  glossaryDraft.byDir = Object.assign({}, effG.byDir && typeof effG.byDir === 'object' ? effG.byDir : {});
  const modal = byId('trans-modal');
  if (modal && !modal.hidden) renderGlossaryScopeUI();
  return { word: w, meaning: m, scope: useDir ? 'dir' : 'global', config: runtimeCfg.trans };
}

export function getSettingsTab() {
  return activeSettingsTab;
}

export function setSettingsTab(tabId) {
  activeSettingsTab = SETTINGS_TABS.includes(tabId) ? tabId : 'quick';
  for (const btn of queryAll('[data-tm-tab]')) {
    const isActive = getDataAttr(btn, 'tmTab', 'data-tm-tab') === activeSettingsTab;
    toggleCls(btn, 'active', isActive);
    if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  }
  for (const id of SETTINGS_TABS) {
    const pane = byId('tm-pane-' + id);
    if (pane) pane.hidden = id !== activeSettingsTab;
  }
  return activeSettingsTab;
}

function clearTestResult() {
  const el = byId('tm-test-result');
  if (!el) return;
  el.textContent = '';
  toggleCls(el, 'ok', false);
  toggleCls(el, 'err', false);
}

function syncPresetActive(activeId) {
  for (const btn of queryAll('[data-tm-preset]')) {
    toggleCls(btn, 'active', Boolean(activeId) && getDataAttr(btn, 'tmPreset', 'data-tm-preset') === activeId);
  }
}

function matchPresetByBaseUrl(baseUrl) {
  const norm = String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  return norm ? (Object.keys(PROVIDER_PRESETS).find((id) => PROVIDER_PRESETS[id].baseUrl.replace(/\/+$/, '').toLowerCase() === norm) || '') : '';
}

function updateStyleNote() {
  const noteEl = byId('tm-style-note');
  if (!noteEl) return;
  const svcEl = byId('tm-service');
  const styleEl = byId('tm-style');
  const svc = svcEl ? svcEl.value : 'bing';
  const gHelper = getGlossaryHelper();
  const styleId = gHelper.normalizeStyle(styleEl ? styleEl.value : '');
  const label = (gHelper.TRANSLATION_STYLES && gHelper.TRANSLATION_STYLES[styleId] && gHelper.TRANSLATION_STYLES[styleId].label) || styleId;
  if (svc === 'openai') {
    noteEl.textContent = '已启用「' + label + '」风格与术语表提示词（作用于 OpenAI 兼容通道的正文、PDF 流式翻译与查词）。';
    toggleCls(noteEl, 'tm-hint-warn', false);
  } else {
    noteEl.textContent = '提示：当前为 ' + (svc === 'google' ? 'Google' : 'Bing') +
      ' 免费通道，译文风格与提示词术语不生效（仅悬停/划词查词优先命中术语表）；切换 OpenAI 兼容接口后生效。';
    toggleCls(noteEl, 'tm-hint-warn', true);
  }
}

function toggleOpenAIBlock() {
  const svcEl = $('#tm-service');
  const svc = svcEl ? svcEl.value : 'bing';
  const box = $('#tm-openai');
  if (box) box.hidden = svc !== 'openai';
  const fbBox = $('#tm-pdf-fallback-box');
  if (fbBox) fbBox.hidden = svc !== 'bing';
  const noteEl = $('#tm-channel-note');
  if (noteEl) noteEl.textContent = CHANNEL_NOTES[svc] || CHANNEL_NOTES.bing;
  syncPresetActive(svc === 'openai' ? matchPresetByBaseUrl(valOf('tm-base')) : '');
  clearTestResult();
  updateStyleNote();
}

export function applyProviderPreset(presetId) {
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, presetId)) return false;
  const preset = PROVIDER_PRESETS[presetId];
  if ($('#tm-service')) $('#tm-service').value = 'openai';
  if ($('#tm-base')) $('#tm-base').value = preset.baseUrl;
  if ($('#tm-model')) $('#tm-model').value = preset.model;
  syncPresetActive(presetId);
  toggleOpenAIBlock();
  clearTestResult();
  toast(presetId === 'ollama' ? '已套用本地 Ollama 预设（无需 API Key）' : '已套用 ' + preset.label + ' 预设');
  return true;
}

export async function testTranslateConnection() {
  if (testConnInFlight) return null;
  const btn = byId('tm-test-conn');
  const resEl = byId('tm-test-result');
  const service = valOf('tm-service') || 'bing';
  const target = valOf('tm-tgt-lang') || 'zh-CN';
  const typedKey = valOf('tm-key').trim();
  const openai = { baseUrl: valOf('tm-base').trim(), model: valOf('tm-model').trim() };
  if (typedKey) openai.apiKey = typedKey;

  testConnInFlight = true;
  if (btn) btn.disabled = true;
  if (resEl) { resEl.textContent = '正在测试连接…'; toggleCls(resEl, 'ok', false); toggleCls(resEl, 'err', false); }
  try {
    const r = await apiPost('/api/translate/test', { service, target, openai });
    const sample = String((r && r.sample) || '').trim();
    const ms = r && Number.isFinite(Number(r.ms)) ? Math.round(Number(r.ms)) : null;
    if (resEl) {
      resEl.textContent = '连接成功' + (ms !== null ? '（' + ms + ' ms）' : '') + (sample ? '：' + sample : '');
      toggleCls(resEl, 'ok', true);
      toggleCls(resEl, 'err', false);
    }
    return r;
  } catch (e) {
    const errMsg = e && e.message ? e.message : String(e || '连接失败');
    if (resEl) { resEl.textContent = '测试失败：' + errMsg; toggleCls(resEl, 'ok', false); toggleCls(resEl, 'err', true); }
    return { ok: false, error: errMsg };
  } finally {
    testConnInFlight = false;
    if (btn) btn.disabled = false;
  }
}

function renderApiKeyState(openaiCfg, clearedNotice) {
  const o = openaiCfg || {};
  const hasKey = !!o.hasKey;
  const encAvail = typeof o.encryptionAvailable === 'boolean'
    ? o.encryptionAvailable : Boolean(typeof window !== 'undefined' && window.readerNative && window.readerNative.isElectron);
  const storage = o.keyStorage || (hasKey ? (encAvail ? 'encrypted' : 'plain') : 'none');
  const keyInput = $('#tm-key');
  if (keyInput) {
    keyInput.value = '';
    const ph = { locked: '桌面端已加密保存（留空保留原密文，输入可覆盖）', unreadable: '原加密 Key 无法解密，请重新输入' };
    keyInput.placeholder = hasKey ? '已保存（留空表示保持不变）' : (ph[storage] || 'sk-…（只保存在本机）');
  }
  const stateEl = $('#tm-key-state');
  if (stateEl) {
    const map = {
      encrypted: ['Key 已通过系统级加密保存在本机，接口不会回传明文。', false],
      locked: ['检测到桌面端系统加密保存的 Key，纯浏览器模式无法解密；请改用桌面端，或在此重新输入（纯浏览器模式将以明文保存）。', true],
      unreadable: ['已保存的加密 Key 无法解密（可能更换了系统用户或设备），请重新输入或清除。', true],
      plain: ['当前为明文存储模式（纯浏览器或系统加密不可用），Key 以明文保存在本机 config.json，接口不会回传明文。', true],
    };
    const [msg, warn] = clearedNotice && storage === 'none'
      ? [encAvail ? '已清除保存的 Key。再次保存将通过系统级加密存储。' : '已清除保存的 Key。当前为纯浏览器模式，再次保存将以明文写入本机 config.json。', !encAvail]
      : map[storage] || (encAvail
          ? ['Key 将通过系统级加密保存在本机，不会通过接口返回。', false]
          : ['纯浏览器模式下系统加密不可用，保存的 Key 将以明文写入本机 config.json（建议使用桌面端）。', true]);
    stateEl.textContent = msg;
    toggleCls(stateEl, 'tm-hint-warn', warn);
  }
  if ($('#tm-key-clear')) $('#tm-key-clear').disabled = !(hasKey || storage === 'locked' || storage === 'unreadable');
}

function fillLangSelects() {
  const src = $('#tm-src-lang');
  const tgt = $('#tm-tgt-lang');
  const optsHtml = LANGS.map((l) => '<option value="' + l.code + '">' + escapeHtml(l.name) + '</option>').join('');
  if (src && !src.options.length) src.innerHTML = '<option value="auto">自动检测</option>' + optsHtml;
  if (tgt && !tgt.options.length) tgt.innerHTML = optsHtml;
}

export async function openTranslateSettings(autoInstallOrOpts) {
  const isOpts = autoInstallOrOpts && typeof autoInstallOrOpts === 'object';
  const autoInstall = isOpts ? autoInstallOrOpts.autoInstall : autoInstallOrOpts;
  const requestedTab = isOpts && typeof autoInstallOrOpts.tab === 'string' ? autoInstallOrOpts.tab : '';
  let st = null;
  try {
    st = await api('/api/translate/status');
  } catch (e) {
    toast('读取翻译设置失败：' + e.message, 'err');
    return;
  }
  runtimeCfg.trans = st.config;
  const transCfg = runtimeCfg.trans;
  $('#tm-service').value = transCfg.service === 'openai' || transCfg.service === 'google' ? transCfg.service : 'bing';
  const fbEl = $('#tm-pdf-fallback-google');
  if (fbEl) fbEl.checked = !(transCfg.pdf && transCfg.pdf.fallbackToGoogle === false);
  $('#tm-base').value = (transCfg.openai && transCfg.openai.baseUrl) || '';
  renderApiKeyState(transCfg.openai, false);
  $('#tm-model').value = (transCfg.openai && transCfg.openai.model) || '';
  fillLangSelects();
  setSelectVal('#tm-src-lang', transCfg.sourceLang, 'auto');
  setSelectVal('#tm-tgt-lang', transCfg.targetLang, 'zh-CN');

  const t = transCfg.tts || {};
  const ttsEngineEl = $('#tm-tts-engine');
  if (ttsEngineEl) ttsEngineEl.value = t.engine === 'edge' || t.engine === 'local' ? t.engine : 'auto';
  setSelectVal('#tm-voice-en', t.voiceEn, 'en-US-AriaNeural');
  setSelectVal('#tm-voice-zh', t.voiceZh, 'zh-CN-XiaoxiaoNeural');
  $('#tm-datadir').textContent = transCfg.dataDir || '';

  const gHelper = getGlossaryHelper();
  const styleEl = byId('tm-style');
  if (styleEl) styleEl.value = gHelper.normalizeStyle(transCfg.translationStyle);
  const cfgG = (transCfg.glossary && typeof transCfg.glossary === 'object') ? transCfg.glossary : {};
  glossaryDraft.global = typeof cfgG.global === 'string' ? cfgG.global : '';
  glossaryDraft.byDir = Object.assign({}, cfgG.byDir && typeof cfgG.byDir === 'object' ? cfgG.byDir : {});
  glossaryDraft.activeDir = !state.isWebLocalFile && state.currentFile ? gHelper.normalizeDirKey(dirOf(state.currentFile)) : '';
  glossaryDraft.scope = 'global';
  renderGlossaryScopeUI();
  toggleOpenAIBlock();
  renderEngineStatus(st.engine);

  const inFlight = isInstallInFlight();
  const logEl = $('#tm-log');
  if (!inFlight && logEl) { logEl.hidden = true; logEl.textContent = ''; }
  setInstallButtonsDisabled(inFlight);

  const needsEdgeInstall = autoInstall === 'edge-tts' && !(st.engine && st.engine.tts && st.engine.tts.available);
  const needsPdfInstall = Boolean(autoInstall) && autoInstall !== 'edge-tts' && !(st.engine && st.engine.available);
  setSettingsTab(needsEdgeInstall || needsPdfInstall ? 'engines' : (requestedTab || 'quick'));

  $('#trans-modal').hidden = false;
  if (!inFlight) {
    if (needsEdgeInstall) startEngineInstall('edge-tts');
    else if (needsPdfInstall) startEngineInstall(st.engine && st.engine.tts && st.engine.tts.available ? 'pdf2zh' : 'all');
  }
}

export function closeTranslateSettings() {
  $('#trans-modal').hidden = true;
}

export async function saveTranslateSettings() {
  const gHelper = getGlossaryHelper();
  const prevCfg = runtimeCfg.trans;
  const oldStyle = gHelper.normalizeStyle(prevCfg && prevCfg.translationStyle);
  const curDir = !state.isWebLocalFile && state.currentFile ? dirOf(state.currentFile) : '';
  const oldFp = gHelper.glossaryFingerprint(oldStyle, gHelper.resolveEffectiveGlossary(prevCfg && prevCfg.glossary, curDir).entries);
  const hasKey = !!(prevCfg && prevCfg.openai && prevCfg.openai.hasKey);
  const typedKey = ($('#tm-key').value || '').trim();
  const openaiPatch = { baseUrl: ($('#tm-base').value || '').trim(), model: ($('#tm-model').value || '').trim() };
  if (typedKey) openaiPatch.apiKey = typedKey;

  const fbEl = $('#tm-pdf-fallback-google');
  const ttsEngineEl = $('#tm-tts-engine');
  const styleEl = byId('tm-style');
  const glossaryTextEl = byId('tm-glossary-text');
  flushGlossaryEditor();

  const patch = {
    sourceLang: $('#tm-src-lang').value || 'auto',
    targetLang: $('#tm-tgt-lang').value || 'zh-CN',
    service: $('#tm-service').value,
    openai: openaiPatch,
    tts: { voiceEn: $('#tm-voice-en').value, voiceZh: $('#tm-voice-zh').value },
  };
  if (styleEl) patch.translationStyle = gHelper.normalizeStyle(styleEl.value);
  if (glossaryTextEl) patch.glossary = { global: glossaryDraft.global, byDir: Object.assign({}, glossaryDraft.byDir) };
  if (ttsEngineEl) patch.tts.engine = ttsEngineEl.value || 'auto';
  if (fbEl) patch.pdf = { fallbackToGoogle: !!fbEl.checked };

  try {
    const saved = await apiPost('/api/translate/config', patch);
    runtimeCfg.trans = saved && saved.openai ? saved : Object.assign({}, prevCfg, patch, {
      openai: Object.assign({}, (prevCfg && prevCfg.openai) || {}, {
        baseUrl: openaiPatch.baseUrl, model: openaiPatch.model, hasKey: hasKey || !!typedKey,
      }),
    });
    renderApiKeyState(runtimeCfg.trans.openai, false);
    runtimeCfg.tts = Object.assign({}, runtimeCfg.tts, patch.tts);

    const newStyle = gHelper.normalizeStyle((runtimeCfg.trans && runtimeCfg.trans.translationStyle) || patch.translationStyle || oldStyle);
    const newG = (runtimeCfg.trans && runtimeCfg.trans.glossary) || patch.glossary || (prevCfg && prevCfg.glossary);
    const newFp = gHelper.glossaryFingerprint(newStyle, gHelper.resolveEffectiveGlossary(newG, curDir).entries);
    const changed =
      patch.targetLang !== ((prevCfg && prevCfg.targetLang) || 'zh-CN') ||
      patch.sourceLang !== ((prevCfg && prevCfg.sourceLang) || 'auto') ||
      patch.service !== ((prevCfg && prevCfg.service) || 'bing') ||
      openaiPatch.model !== ((prevCfg && prevCfg.openai && prevCfg.openai.model) || '') ||
      newStyle !== oldStyle || newFp !== oldFp;

    if (changed) {
      if (typeof actions.stopTts === 'function') actions.stopTts();
      if (typeof actions.resetBilingualAfterConfigChange === 'function') actions.resetBilingualAfterConfigChange();
      state.docLang = patch.sourceLang !== 'auto' ? patch.sourceLang : '';
      if (!state.docLang && typeof actions.detectDocLanguage === 'function') {
        actions.detectDocLanguage($('#content').textContent, state.currentFile);
      }
      if (typeof state.onPdfConfigChanged === 'function') {
        state.onPdfConfigChanged();
        toast('翻译设置已保存，请重新点「双语翻译」生成对应译文');
      } else {
        toast('语言设置已保存，重新点「双语」即可生成新译文');
      }
    } else {
      toast('翻译与语音设置已保存');
    }
    closeTranslateSettings();
  } catch (e) {
    toast('保存失败：' + e.message, 'err');
  }
}

export function loadTranslateStatus() {
  if (!translateStatusPromise) {
    translateStatusPromise = api('/api/translate/status').then((s) => {
      if (s && s.config) {
        runtimeCfg.trans = s.config;
        if (s.config.tts) runtimeCfg.tts = s.config.tts;
      }
      return s;
    }).catch(() => null);
  }
  return translateStatusPromise;
}

export function initTranslate() {
  document.body.classList.add('trans-off');
  fillLangSelects();
  loadTranslateStatus();

  onEl($('#btn-bilingual'), 'click', () => {
    if (!state.translatable) {
      if (extOf(state.currentFile || '') === 'pdf') {
        if (state.pdfFlow && state.pdfFlow.active) state.pdfFlow.cycleView();
        else if (state.isWebLocalFile) toast('本地预览 PDF 请点击「流式阅读」进行逐页/逐段双语翻译');
        else toast('PDF 可点击「流式阅读」进行逐页/逐段翻译，或点「双语翻译」生成原版双语 PDF');
      } else {
        toast('当前文件不支持正文双语');
      }
      return;
    }
    const mode = typeof actions.getBiMode === 'function' ? actions.getBiMode() : 'off';
    const next = mode === 'off' ? 'dual' : mode === 'dual' ? 'zh' : 'off';
    if (typeof actions.setBilingualMode === 'function') actions.setBilingualMode(next);
  });

  onEl($('#btn-translate-settings'), 'click', () => openTranslateSettings(false));
  onEl($('.tm-close'), 'click', closeTranslateSettings);
  onEl($('.tm-backdrop'), 'click', closeTranslateSettings);
  onEl($('#tm-service'), 'change', toggleOpenAIBlock);
  onEl(byId('tm-base'), 'input', () => { syncPresetActive(matchPresetByBaseUrl(valOf('tm-base'))); clearTestResult(); });
  onEl(byId('tm-model'), 'input', clearTestResult);
  for (const btn of queryAll('[data-tm-tab]')) onEl(btn, 'click', () => setSettingsTab(getDataAttr(btn, 'tmTab', 'data-tm-tab')));
  for (const btn of queryAll('[data-tm-preset]')) onEl(btn, 'click', () => applyProviderPreset(getDataAttr(btn, 'tmPreset', 'data-tm-preset')));
  onEl(byId('tm-test-conn'), 'click', () => testTranslateConnection());
  onEl(byId('tm-style'), 'change', updateStyleNote);
  onEl(byId('tm-glossary-scope'), 'change', () => {
    const scopeEl = byId('tm-glossary-scope');
    flushGlossaryEditor();
    glossaryDraft.scope = scopeEl && scopeEl.value === 'dir' && glossaryDraft.activeDir ? 'dir' : 'global';
    renderGlossaryScopeUI();
  });
  onEl(byId('tm-glossary-text'), 'input', () => { flushGlossaryEditor(); renderGlossaryCount(); });
  onEl($('#tm-save'), 'click', saveTranslateSettings);
  bindEngineInstallerControls();

  const clearKeyBtn = $('#tm-key-clear');
  onEl(clearKeyBtn, 'click', async () => {
    if (clearKeyBtn.disabled) return;
    try {
      const cleared = await apiPost('/api/translate/config', { openai: { apiKey: '' } });
      if (cleared && cleared.openai) runtimeCfg.trans = cleared;
      else if (runtimeCfg.trans && runtimeCfg.trans.openai) {
        runtimeCfg.trans.openai.hasKey = false;
        runtimeCfg.trans.openai.keyStorage = 'none';
      }
      renderApiKeyState((runtimeCfg.trans && runtimeCfg.trans.openai) || { hasKey: false, keyStorage: 'none' }, true);
      toast('已清除保存的 API Key');
    } catch (e) {
      toast('清除失败：' + e.message, 'err');
    }
  });

  onEl(document, 'keydown', (e) => {
    if (e.key === 'Escape' && !$('#trans-modal').hidden) closeTranslateSettings();
    if (e.key === 'Escape' && typeof actions.hideWordTip === 'function') actions.hideWordTip();
  });
}

export { startEngineInstall };
