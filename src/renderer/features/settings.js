/* ==========================================================================
   FolioPrism（棱阅）—— 翻译/语音设置弹窗、预设测试、术语表与引擎安装轮询
   ========================================================================== */

import { $, $$, byId, onEl, toggleCls, dataAttr, syncTabGroup, escapeHtml, extOf, dirOf, toast } from '../core/dom.js';
import { state, LANGS, runtimeCfg, actions } from '../core/state.js';
import { api, apiPost } from '../core/api.js';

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
const ENGINES = [
  { key: 'pdf2zh', target: 'pdf2zh', btn: '#tm-install', badge: '#tm-engine-status', doneMsg: 'PDF 翻译引擎安装完成', errMsg: 'PDF 引擎安装失败，详情见日志', read: (e) => ({ ok: Boolean(e?.available), title: '', missCls: 'err', missTxt: '未安装' }) },
  { key: 'edgeTts', target: 'edge-tts', btn: '#tm-install-tts', badge: '#tm-tts-status', doneMsg: '语音朗读引擎安装完成', errMsg: '语音引擎安装失败，详情见日志', read: (e) => ({ ok: Boolean(e?.tts?.available), title: e?.tts?.path || '', missCls: 'err', missTxt: '未安装' }) },
  { key: 'localTts', target: 'local-tts', btn: '#tm-install-local-tts', badge: '#tm-local-tts-status', doneMsg: '离线神经语音引擎安装完成', errMsg: '离线语音引擎安装失败，详情见日志', read: (e) => ({ ok: Boolean(e?.tts?.local?.available), title: e?.tts?.local?.modelDir || '', missCls: '', missTxt: '未安装（可选）' }) },
];

let translateStatusPromise = null, activeSettingsTab = 'quick', testConnInFlight = false;
let installInFlight = false, installPollTimer = null, installTargetInFlight = 'all';
const glossaryDraft = { global: '', byDir: {}, scope: 'global', activeDir: '' };

const valOf = (id) => String((byId(id) || $('#' + id))?.value || '');
const setSelectVal = (sel, val, fb) => { const el = $(sel); if (el) { el.value = val || fb; if (!el.value) el.value = fb; } };
const normTarget = (t) => (t === 'pdf2zh' || t === 'edge-tts' || t === 'local-tts' || t === 'all' ? t : 'all');
const wantsEng = (target, eng) => target === eng.target || (target === 'all' && eng.target !== 'local-tts');
const setInstallBtns = (dis) => { if (typeof document !== 'undefined') ENGINES.forEach((e) => { const b = $(e.btn); if (b) b.disabled = Boolean(dis); }); };
const setInstallBadges = (target, text, cls) => {
  if (typeof document === 'undefined') return;
  ENGINES.forEach((e) => { const el = wantsEng(target, e) ? $(e.badge) : null; if (el) { el.className = cls; el.textContent = text; } });
};

function renderEngineStatus(engine = {}) {
  if (typeof document === 'undefined') return;
  for (const e of ENGINES) {
    const el = $(e.badge);
    if (!el) continue;
    const info = e.read(engine);
    el.className = 'tm-status ' + (info.ok ? 'ok' : info.missCls);
    el.textContent = info.ok ? '已安装' : info.missTxt;
    if (e.target !== 'pdf2zh') el.title = info.title;
  }
  if ($('#tm-engine-path')) $('#tm-engine-path').textContent = engine?.path || '';
  if (installInFlight) setInstallBadges(installTargetInFlight, '安装中…', 'tm-status');
}

const refreshEngineStatus = async () => { try { const s = await api('/api/translate/status'); renderEngineStatus(s?.engine); return s; } catch (_) { return null; } };

async function pollInstall(jobId, target) {
  const fb = normTarget(target), log = typeof document !== 'undefined' ? $('#tm-log') : null;
  try {
    const job = (await api('/api/pdf-translate/status', { id: jobId }))?.job;
    if (!job) throw new Error('无效的安装任务状态');
    const meta = job.meta || {}, eff = normTarget(meta.target || fb), results = meta.results || {};
    installTargetInFlight = eff;
    if (log) { log.hidden = false; log.textContent = (job.log || []).join('\n'); log.scrollTop = log.scrollHeight; }
    if (job.status === 'running') { setInstallBadges(eff, '安装中…', 'tm-status'); installPollTimer = setTimeout(() => pollInstall(jobId, eff), 1500); return; }
    installPollTimer = null; installInFlight = false; setInstallBtns(false);
    if (!(await refreshEngineStatus()) && !installInFlight && typeof document !== 'undefined') {
      for (const e of ENGINES) {
        const el = wantsEng(eff, e) ? $(e.badge) : null;
        if (!el) continue;
        const ok = results[e.key] ? Boolean(results[e.key].ok) : job.status === 'done';
        el.className = 'tm-status ' + (ok ? 'ok' : 'err'); el.textContent = ok ? '已安装' : '安装失败';
      }
    }
    const spec = ENGINES.find((e) => e.target === eff);
    if (job.status === 'done') toast(spec ? spec.doneMsg : 'PDF 翻译引擎与语音引擎安装完成');
    else if (meta.partial) {
      const pdfOk = Boolean(results.pdf2zh?.ok), ttsOk = Boolean(results.edgeTts?.ok);
      toast(!pdfOk && ttsOk ? 'PDF 引擎安装失败，但语音引擎已安装就绪（详情见日志）' : pdfOk && !ttsOk ? '语音引擎安装失败，但 PDF 引擎已安装就绪（详情见日志）' : '部分引擎安装失败，详情见日志', 'warn');
    } else toast(spec ? spec.errMsg : '安装失败，详情见日志', 'err');
  } catch (e) {
    installPollTimer = null; installInFlight = false; setInstallBtns(false);
    if (!(await refreshEngineStatus()) && !installInFlight) setInstallBadges(fb, '安装失败', 'tm-status err');
    toast('安装状态获取失败：' + (e?.message || String(e || '')), 'err');
  }
}

export async function startEngineInstall(target = 'all') {
  const norm = normTarget(target);
  if (installInFlight) { setInstallBtns(true); return; }
  clearTimeout(installPollTimer); installPollTimer = null;
  installInFlight = true; installTargetInFlight = norm; setInstallBtns(true);
  const log = typeof document !== 'undefined' ? $('#tm-log') : null;
  if (log) { log.hidden = false; log.textContent = '正在启动安装…'; }
  setInstallBadges(norm, '安装中…', 'tm-status');
  try {
    const r = await apiPost('/api/pdf-engine/install', { target: norm });
    if (!r?.job?.id) throw new Error('无效的安装任务响应');
    pollInstall(r.job.id, norm);
  } catch (e) {
    installInFlight = false; setInstallBtns(false);
    if (log) { log.hidden = false; log.textContent = e?.message || String(e || '安装失败'); }
    if (e?.status === 409 || e?.data?.code === 'install-busy') { toast(e?.message || '已有安装任务正在运行，请等待完成', 'warn'); await refreshEngineStatus(); return; }
    setInstallBadges(norm, '安装失败', 'tm-status err');
    toast('安装失败：' + (e?.message || String(e || '')), 'err');
  }
}

function getGlossaryHelper() {
  if (typeof window !== 'undefined' && window.FolioGlossary) return window.FolioGlossary;
  const normalizeDirKey = (d) => String(d ?? '').trim().replace(/[\\/]+$/, '');
  const getDirGlossaryText = (g, d) => { const k = normalizeDirKey(d); return k && !UNSAFE_KEYS.has(k) && typeof g?.byDir?.[k] === 'string' ? g.byDir[k] : ''; };
  const parseGlossary = (raw) => {
    const seen = new Map(); let invalidCount = 0;
    for (const ln of String(raw ?? '').split(/\r?\n/)) {
      const t = ln.trim(); if (!t || t.startsWith('#') || t.startsWith('//')) continue;
      const eq = t.indexOf('='), s = eq > 0 ? t.slice(0, eq).trim() : '', tgt = eq > 0 ? t.slice(eq + 1).trim() : '';
      if (!s || !tgt) { invalidCount++; continue; }
      seen.set(s.toLowerCase(), { source: s, target: tgt === '[不翻译]' ? s : tgt, keepOriginal: tgt === '[不翻译]' });
    }
    const entries = Array.from(seen.values()); return { entries, count: entries.length, invalidCount };
  };
  return {
    TRANSLATION_STYLES: { academic: { id: 'academic', label: '学术严谨' }, technical: { id: 'technical', label: '技术精确' }, fluent: { id: 'fluent', label: '自然流畅' } },
    normalizeStyle: (s) => (s === 'technical' || s === 'fluent' ? s : 'academic'),
    normalizeDirKey, getDirGlossaryText, parseGlossary,
    resolveEffectiveGlossary: (g, d) => { const m = new Map(); for (const e of [...parseGlossary(g?.global).entries, ...parseGlossary(getDirGlossaryText(g, d)).entries]) m.set(e.source.toLowerCase(), e); return { entries: Array.from(m.values()) }; },
    glossaryFingerprint: (st, es) => `${st || 'academic'}:${(es || []).map((e) => `${e.source}=${e.target}:${e.keepOriginal ? 1 : 0}`).join('|')}`,
  };
}

function findDirStorageKey(byDir, normDir) {
  if (!normDir || UNSAFE_KEYS.has(normDir)) return '';
  if (Object.prototype.hasOwnProperty.call(byDir, normDir)) return normDir;
  if (/^[A-Za-z]:|^\\\\/.test(normDir)) {
    const gh = getGlossaryHelper(), low = normDir.toLowerCase();
    const hit = Object.keys(byDir).find((k) => !UNSAFE_KEYS.has(k) && gh.normalizeDirKey(k).toLowerCase() === low);
    if (hit) return hit;
  }
  return normDir;
}

function flushGlossaryEditor() {
  const el = byId('tm-glossary-text');
  if (!el) return;
  if (glossaryDraft.scope === 'dir' && glossaryDraft.activeDir) {
    const k = findDirStorageKey(glossaryDraft.byDir, glossaryDraft.activeDir);
    if (k) glossaryDraft.byDir[k] = el.value || '';
  } else glossaryDraft.global = el.value || '';
}

function renderGlossaryCount() {
  const cEl = byId('tm-glossary-count'), tEl = byId('tm-glossary-text');
  if (!cEl || !tEl) return;
  const p = getGlossaryHelper().parseGlossary(tEl.value || '');
  cEl.textContent = `${p.count} 条术语${p.invalidCount ? `（忽略 ${p.invalidCount} 行格式错误）` : ''} · 格式：原词 = 译法 或 原词 = [不翻译]`;
}

function renderGlossaryScopeUI() {
  const gh = getGlossaryHelper(), scopeEl = byId('tm-glossary-scope'), dirLabel = byId('tm-glossary-dir-label'), tEl = byId('tm-glossary-text');
  if (glossaryDraft.scope === 'dir' && !glossaryDraft.activeDir) glossaryDraft.scope = 'global';
  if (scopeEl) { scopeEl.value = glossaryDraft.scope; const dOpt = Array.from(scopeEl.options || []).find((o) => o.value === 'dir'); if (dOpt) dOpt.disabled = !glossaryDraft.activeDir; }
  if (dirLabel) { dirLabel.hidden = glossaryDraft.scope !== 'dir'; dirLabel.textContent = glossaryDraft.activeDir ? '目录：' + glossaryDraft.activeDir : ''; }
  if (tEl) tEl.value = glossaryDraft.scope === 'dir' && glossaryDraft.activeDir ? gh.getDirGlossaryText(glossaryDraft, glossaryDraft.activeDir) : glossaryDraft.global;
  renderGlossaryCount();
}

function upsertGlossaryLine(rawText, word, meaning) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const low = word.toLowerCase();
  const idx = lines.findIndex((ln) => { const t = ln.trim(), eq = t && !t.startsWith('#') && !t.startsWith('//') ? t.indexOf('=') : -1; return eq > 0 && t.slice(0, eq).trim().toLowerCase() === low; });
  const line = `${word} = ${meaning}`;
  idx >= 0 ? (lines[idx] = line) : lines.push(line);
  return lines.join('\n');
}

export async function appendGlossaryTerm(word, meaning, opts = {}) {
  const w = String(word ?? '').replace(/[\r\n=]+/g, ' ').trim(), m = String(meaning ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!w || !m) throw new Error('术语原词和译法不能为空');
  if (!runtimeCfg.trans) await loadTranslateStatus();
  const prevG = runtimeCfg.trans?.glossary && typeof runtimeCfg.trans.glossary === 'object' ? runtimeCfg.trans.glossary : {};
  const nextG = { global: typeof prevG.global === 'string' ? prevG.global : '', byDir: { ...(prevG.byDir || {}) } };
  const rawDir = typeof opts.dir === 'string' ? opts.dir : (!state.isWebLocalFile && state.currentFile ? dirOf(state.currentFile) : '');
  const normDir = getGlossaryHelper().normalizeDirKey(rawDir), useDir = opts.scope === 'dir' && normDir && !UNSAFE_KEYS.has(normDir);
  if (useDir) { const k = findDirStorageKey(nextG.byDir, normDir); if (k) nextG.byDir[k] = upsertGlossaryLine(nextG.byDir[k] || '', w, m); }
  else nextG.global = upsertGlossaryLine(nextG.global, w, m);
  const saved = await apiPost('/api/translate/config', { glossary: nextG });
  runtimeCfg.trans = saved && typeof saved === 'object' ? saved : { ...(runtimeCfg.trans || {}), glossary: nextG };
  const eff = runtimeCfg.trans.glossary || nextG;
  glossaryDraft.global = typeof eff.global === 'string' ? eff.global : ''; glossaryDraft.byDir = { ...(eff.byDir || {}) };
  if (byId('trans-modal') && !byId('trans-modal').hidden) renderGlossaryScopeUI();
  return { word: w, meaning: m, scope: useDir ? 'dir' : 'global', config: runtimeCfg.trans };
}

export const getSettingsTab = () => activeSettingsTab;
export function setSettingsTab(tabId) {
  activeSettingsTab = SETTINGS_TABS.includes(tabId) ? tabId : 'quick';
  syncTabGroup($$('[data-tm-tab]'), activeSettingsTab, 'data-tm-tab');
  SETTINGS_TABS.forEach((id) => { const p = byId('tm-pane-' + id); if (p) p.hidden = id !== activeSettingsTab; });
  return activeSettingsTab;
}

const clearTestResult = () => { const el = byId('tm-test-result'); if (el) { el.textContent = ''; toggleCls(el, 'ok', false); toggleCls(el, 'err', false); } };
const syncPresetActive = (id) => $$('[data-tm-preset]').forEach((b) => toggleCls(b, 'active', Boolean(id) && dataAttr(b, 'tmPreset', 'data-tm-preset') === id));
const matchPresetByBaseUrl = (u) => { const norm = String(u || '').trim().replace(/\/+$/, '').toLowerCase(); return norm ? (Object.keys(PROVIDER_PRESETS).find((id) => PROVIDER_PRESETS[id].baseUrl.replace(/\/+$/, '').toLowerCase() === norm) || '') : ''; };

function updateStyleNote() {
  const noteEl = byId('tm-style-note');
  if (!noteEl) return;
  const svc = byId('tm-service')?.value || 'bing', gh = getGlossaryHelper(), stId = gh.normalizeStyle(byId('tm-style')?.value || '');
  const label = gh.TRANSLATION_STYLES?.[stId]?.label || stId, isOpenAi = svc === 'openai';
  noteEl.textContent = isOpenAi ? `已启用「${label}」风格与术语表提示词（作用于 OpenAI 兼容通道的正文、PDF 流式翻译与查词）。` : `提示：当前为 ${svc === 'google' ? 'Google' : 'Bing'} 免费通道，译文风格与提示词术语不生效（仅悬停/划词查词优先命中术语表）；切换 OpenAI 兼容接口后生效。`;
  toggleCls(noteEl, 'tm-hint-warn', !isOpenAi);
}

function toggleOpenAIBlock() {
  const svc = $('#tm-service')?.value || 'bing';
  if ($('#tm-openai')) $('#tm-openai').hidden = svc !== 'openai';
  if ($('#tm-pdf-fallback-box')) $('#tm-pdf-fallback-box').hidden = svc !== 'bing';
  if ($('#tm-channel-note')) $('#tm-channel-note').textContent = CHANNEL_NOTES[svc] || CHANNEL_NOTES.bing;
  syncPresetActive(svc === 'openai' ? matchPresetByBaseUrl(valOf('tm-base')) : '');
  clearTestResult(); updateStyleNote();
}

export function applyProviderPreset(presetId) {
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, presetId)) return false;
  const p = PROVIDER_PRESETS[presetId];
  if ($('#tm-service')) $('#tm-service').value = 'openai';
  if ($('#tm-base')) $('#tm-base').value = p.baseUrl;
  if ($('#tm-model')) $('#tm-model').value = p.model;
  syncPresetActive(presetId); toggleOpenAIBlock(); clearTestResult();
  toast(presetId === 'ollama' ? '已套用本地 Ollama 预设（无需 API Key）' : `已套用 ${p.label} 预设`);
  return true;
}

export async function testTranslateConnection() {
  if (testConnInFlight) return null;
  const btn = byId('tm-test-conn'), resEl = byId('tm-test-result');
  const openai = { baseUrl: valOf('tm-base').trim(), model: valOf('tm-model').trim() }, key = valOf('tm-key').trim();
  if (key) openai.apiKey = key;
  testConnInFlight = true; if (btn) btn.disabled = true;
  if (resEl) { resEl.textContent = '正在测试连接…'; toggleCls(resEl, 'ok', false); toggleCls(resEl, 'err', false); }
  try {
    const r = await apiPost('/api/translate/test', { service: valOf('tm-service') || 'bing', target: valOf('tm-tgt-lang') || 'zh-CN', openai });
    const ms = Number.isFinite(Number(r?.ms)) ? Math.round(Number(r.ms)) : null, sample = String(r?.sample || '').trim();
    if (resEl) { resEl.textContent = `连接成功${ms !== null ? `（${ms} ms）` : ''}${sample ? `：${sample}` : ''}`; toggleCls(resEl, 'ok', true); }
    return r;
  } catch (e) {
    const msg = e?.message || String(e || '连接失败');
    if (resEl) { resEl.textContent = '测试失败：' + msg; toggleCls(resEl, 'err', true); }
    return { ok: false, error: msg };
  } finally { testConnInFlight = false; if (btn) btn.disabled = false; }
}

function renderApiKeyState(o = {}, cleared) {
  const hasKey = Boolean(o.hasKey), enc = typeof o.encryptionAvailable === 'boolean' ? o.encryptionAvailable : Boolean(window?.readerNative?.isElectron);
  const st = o.keyStorage || (hasKey ? (enc ? 'encrypted' : 'plain') : 'none'), keyInput = $('#tm-key'), stateEl = $('#tm-key-state');
  if (keyInput) {
    keyInput.value = '';
    keyInput.placeholder = hasKey ? '已保存（留空表示保持不变）' : ({ locked: '桌面端已加密保存（留空保留原密文，输入可覆盖）', unreadable: '原加密 Key 无法解密，请重新输入' }[st] || 'sk-…（只保存在本机）');
  }
  if (stateEl) {
    const map = {
      encrypted: ['Key 已通过系统级加密保存在本机，接口不会回传明文。', false],
      locked: ['检测到桌面端系统加密保存的 Key，纯浏览器模式无法解密；请改用桌面端，或在此重新输入（纯浏览器模式将以明文保存）。', true],
      unreadable: ['已保存的加密 Key 无法解密（可能更换了系统用户或设备），请重新输入或清除。', true],
      plain: ['当前为明文存储模式（纯浏览器或系统加密不可用），Key 以明文保存在本机 config.json，接口不会回传明文。', true],
    };
    const [msg, warn] = cleared && st === 'none'
      ? [enc ? '已清除保存的 Key。再次保存将通过系统级加密存储。' : '已清除保存的 Key。当前为纯浏览器模式，再次保存将以明文写入本机 config.json。', !enc]
      : map[st] || [enc ? 'Key 将通过系统级加密保存在本机，不会通过接口返回。' : '纯浏览器模式下系统加密不可用，保存的 Key 将以明文写入本机 config.json（建议使用桌面端）。', !enc];
    stateEl.textContent = msg; toggleCls(stateEl, 'tm-hint-warn', warn);
  }
  if ($('#tm-key-clear')) $('#tm-key-clear').disabled = !(hasKey || st === 'locked' || st === 'unreadable');
}

function fillLangSelects() {
  const src = $('#tm-src-lang'), tgt = $('#tm-tgt-lang'), html = LANGS.map((l) => `<option value="${l.code}">${escapeHtml(l.name)}</option>`).join('');
  if (src && !src.options.length) src.innerHTML = '<option value="auto">自动检测</option>' + html;
  if (tgt && !tgt.options.length) tgt.innerHTML = html;
}

export async function openTranslateSettings(arg) {
  const isOpts = arg && typeof arg === 'object', autoInstall = isOpts ? arg.autoInstall : arg, reqTab = isOpts && typeof arg.tab === 'string' ? arg.tab : '';
  let st;
  try { st = await api('/api/translate/status'); } catch (e) { toast('读取翻译设置失败：' + e.message, 'err'); return; }
  const cfg = (runtimeCfg.trans = st.config), t = cfg.tts || {}, gh = getGlossaryHelper();
  $('#tm-service').value = cfg.service === 'openai' || cfg.service === 'google' ? cfg.service : 'bing';
  if ($('#tm-pdf-fallback-google')) $('#tm-pdf-fallback-google').checked = cfg.pdf?.fallbackToGoogle !== false;
  $('#tm-base').value = cfg.openai?.baseUrl || ''; $('#tm-model').value = cfg.openai?.model || '';
  renderApiKeyState(cfg.openai, false); fillLangSelects();
  setSelectVal('#tm-src-lang', cfg.sourceLang, 'auto'); setSelectVal('#tm-tgt-lang', cfg.targetLang, 'zh-CN');
  if ($('#tm-tts-engine')) $('#tm-tts-engine').value = t.engine === 'edge' || t.engine === 'local' ? t.engine : 'auto';
  setSelectVal('#tm-voice-en', t.voiceEn, 'en-US-AriaNeural'); setSelectVal('#tm-voice-zh', t.voiceZh, 'zh-CN-XiaoxiaoNeural');
  $('#tm-datadir').textContent = cfg.dataDir || '';
  if (byId('tm-style')) byId('tm-style').value = gh.normalizeStyle(cfg.translationStyle);
  const cfgG = cfg.glossary && typeof cfg.glossary === 'object' ? cfg.glossary : {};
  Object.assign(glossaryDraft, { global: typeof cfgG.global === 'string' ? cfgG.global : '', byDir: { ...(cfgG.byDir || {}) }, activeDir: !state.isWebLocalFile && state.currentFile ? gh.normalizeDirKey(dirOf(state.currentFile)) : '', scope: 'global' });
  renderGlossaryScopeUI(); toggleOpenAIBlock(); renderEngineStatus(st.engine);
  const logEl = $('#tm-log');
  if (!installInFlight && logEl) { logEl.hidden = true; logEl.textContent = ''; }
  setInstallBtns(installInFlight);
  const needsEdge = autoInstall === 'edge-tts' && !st.engine?.tts?.available, needsPdf = Boolean(autoInstall) && autoInstall !== 'edge-tts' && !st.engine?.available;
  setSettingsTab(needsEdge || needsPdf ? 'engines' : (reqTab || 'quick'));
  $('#trans-modal').hidden = false;
  if (!installInFlight) { if (needsEdge) startEngineInstall('edge-tts'); else if (needsPdf) startEngineInstall(st.engine?.tts?.available ? 'pdf2zh' : 'all'); }
}

export const closeTranslateSettings = () => { $('#trans-modal').hidden = true; };

export async function saveTranslateSettings() {
  const gh = getGlossaryHelper(), prev = runtimeCfg.trans, oldStyle = gh.normalizeStyle(prev?.translationStyle);
  const curDir = !state.isWebLocalFile && state.currentFile ? dirOf(state.currentFile) : '';
  const oldFp = gh.glossaryFingerprint(oldStyle, gh.resolveEffectiveGlossary(prev?.glossary, curDir).entries);
  const typedKey = ($('#tm-key').value || '').trim(), openaiPatch = { baseUrl: ($('#tm-base').value || '').trim(), model: ($('#tm-model').value || '').trim() };
  if (typedKey) openaiPatch.apiKey = typedKey;
  flushGlossaryEditor();
  const patch = { sourceLang: $('#tm-src-lang').value || 'auto', targetLang: $('#tm-tgt-lang').value || 'zh-CN', service: $('#tm-service').value, openai: openaiPatch, tts: { voiceEn: $('#tm-voice-en').value, voiceZh: $('#tm-voice-zh').value } };
  if (byId('tm-style')) patch.translationStyle = gh.normalizeStyle(byId('tm-style').value);
  if (byId('tm-glossary-text')) patch.glossary = { global: glossaryDraft.global, byDir: { ...glossaryDraft.byDir } };
  if ($('#tm-tts-engine')) patch.tts.engine = $('#tm-tts-engine').value || 'auto';
  if ($('#tm-pdf-fallback-google')) patch.pdf = { fallbackToGoogle: Boolean($('#tm-pdf-fallback-google').checked) };
  try {
    const saved = await apiPost('/api/translate/config', patch);
    runtimeCfg.trans = saved?.openai ? saved : { ...prev, ...patch, openai: { ...(prev?.openai || {}), baseUrl: openaiPatch.baseUrl, model: openaiPatch.model, hasKey: Boolean(prev?.openai?.hasKey) || Boolean(typedKey) } };
    renderApiKeyState(runtimeCfg.trans.openai, false); runtimeCfg.tts = { ...runtimeCfg.tts, ...patch.tts };
    const newStyle = gh.normalizeStyle(runtimeCfg.trans.translationStyle || patch.translationStyle || oldStyle);
    const newFp = gh.glossaryFingerprint(newStyle, gh.resolveEffectiveGlossary(runtimeCfg.trans.glossary || patch.glossary || prev?.glossary, curDir).entries);
    const changed = patch.targetLang !== (prev?.targetLang || 'zh-CN') || patch.sourceLang !== (prev?.sourceLang || 'auto') || patch.service !== (prev?.service || 'bing') || openaiPatch.model !== (prev?.openai?.model || '') || newStyle !== oldStyle || newFp !== oldFp;
    if (changed) {
      actions.stopTts?.(); actions.resetBilingualAfterConfigChange?.();
      state.docLang = patch.sourceLang !== 'auto' ? patch.sourceLang : '';
      if (!state.docLang) actions.detectDocLanguage?.($('#content').textContent, state.currentFile);
      if (state.onPdfConfigChanged) { state.onPdfConfigChanged(); toast('翻译设置已保存，请重新点「双语翻译」生成对应译文'); }
      else toast('语言设置已保存，重新点「双语」即可生成新译文');
    } else toast('翻译与语音设置已保存');
    closeTranslateSettings();
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

export function loadTranslateStatus() {
  return (translateStatusPromise ||= api('/api/translate/status').then((s) => { if (s?.config) { runtimeCfg.trans = s.config; if (s.config.tts) runtimeCfg.tts = s.config.tts; } return s; }).catch(() => null));
}

export function initTranslate() {
  document.body.classList.add('trans-off'); fillLangSelects(); loadTranslateStatus();
  onEl($('#btn-bilingual'), 'click', () => {
    if (!state.translatable) {
      if (extOf(state.currentFile || '') === 'pdf') state.pdfFlow?.active ? state.pdfFlow.cycleView() : toast(state.isWebLocalFile ? '本地预览 PDF 请点击「流式阅读」进行逐页/逐段双语翻译' : 'PDF 可点击「流式阅读」进行逐页/逐段翻译，或点「双语翻译」生成原版双语 PDF');
      else toast('当前文件不支持正文双语');
      return;
    }
    const mode = actions.getBiMode?.() || 'off';
    actions.setBilingualMode?.(mode === 'off' ? 'dual' : mode === 'dual' ? 'zh' : 'off');
  });
  onEl($('#btn-translate-settings'), 'click', () => openTranslateSettings(false));
  onEl($('.tm-close'), 'click', closeTranslateSettings);
  onEl($('.tm-backdrop'), 'click', closeTranslateSettings);
  onEl($('#tm-service'), 'change', toggleOpenAIBlock);
  onEl(byId('tm-base'), 'input', () => { syncPresetActive(matchPresetByBaseUrl(valOf('tm-base'))); clearTestResult(); });
  onEl(byId('tm-model'), 'input', clearTestResult);
  $$('[data-tm-tab]').forEach((b) => onEl(b, 'click', () => setSettingsTab(dataAttr(b, 'tmTab', 'data-tm-tab'))));
  $$('[data-tm-preset]').forEach((b) => onEl(b, 'click', () => applyProviderPreset(dataAttr(b, 'tmPreset', 'data-tm-preset'))));
  onEl(byId('tm-test-conn'), 'click', () => testTranslateConnection());
  onEl(byId('tm-style'), 'change', updateStyleNote);
  onEl(byId('tm-glossary-scope'), 'change', () => { flushGlossaryEditor(); glossaryDraft.scope = byId('tm-glossary-scope')?.value === 'dir' && glossaryDraft.activeDir ? 'dir' : 'global'; renderGlossaryScopeUI(); });
  onEl(byId('tm-glossary-text'), 'input', () => { flushGlossaryEditor(); renderGlossaryCount(); });
  onEl($('#tm-save'), 'click', saveTranslateSettings);
  ENGINES.forEach((e) => onEl($(e.btn), 'click', () => startEngineInstall(e.target)));
  const clearKeyBtn = $('#tm-key-clear');
  onEl(clearKeyBtn, 'click', async () => {
    if (clearKeyBtn.disabled) return;
    try {
      const cleared = await apiPost('/api/translate/config', { openai: { apiKey: '' } });
      if (cleared?.openai) runtimeCfg.trans = cleared;
      else if (runtimeCfg.trans?.openai) Object.assign(runtimeCfg.trans.openai, { hasKey: false, keyStorage: 'none' });
      renderApiKeyState(runtimeCfg.trans?.openai || { hasKey: false, keyStorage: 'none' }, true);
      toast('已清除保存的 API Key');
    } catch (e) { toast('清除失败：' + e.message, 'err'); }
  });
  onEl(document, 'keydown', (e) => {
    if (e.key === 'Escape' && !$('#trans-modal').hidden) closeTranslateSettings();
    if (e.key === 'Escape') actions.hideWordTip?.();
  });
}
