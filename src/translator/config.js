'use strict';

/** 翻译模块配置中心：用户数据目录解析、语言元数据、配置持久化与 safeStorage 密钥加密管理 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const glossaryMod = require(path.join(__dirname, '..', 'shared', 'glossary'));

const API_KEY_ENCODING_V1 = 'safeStorage-v1';
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SERVICE_VALUES = new Set(['bing', 'google', 'openai']);
const PDF_SERVICE_VALUES = new Set(['', 'bing', 'google', 'openai']);
const TTS_ENGINE_VALUES = new Set(['auto', 'edge', 'local']);
const VOICE_RE = /^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/;
const SCRIPT_LANGS = [[/[぀-ヿ]/, 'ja'], [/[가-힯]/, 'ko'], [/[一-鿿]/, 'zh'], [/[؀-ۿ]/, 'ar'], [/[ऀ-ॿ]/, 'hi'], [/[฀-๿]/, 'th'], [/[Ѐ-ӿ]/, 'ru']];

function resolveDataBaseDir(platform, env, homeDir) {
  const plat = platform || process.platform, e = env || process.env, home = homeDir || os.homedir();
  if (plat === 'win32') return e.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  if (plat === 'darwin') return e.XDG_DATA_HOME || e.LOCALAPPDATA || path.join(home, 'Library', 'Application Support');
  return e.XDG_DATA_HOME || e.LOCALAPPDATA || path.join(home, '.local', 'share');
}

const DEFAULT_CONFIG = {
  service: 'bing', targetLang: 'zh-CN', sourceLang: 'auto', translationStyle: glossaryMod.DEFAULT_STYLE,
  glossary: { global: '', byDir: {} },
  openai: { baseUrl: 'https://api.deepseek.com/v1', apiKey: '', model: 'deepseek-chat' },
  pdf: { service: '', fallbackToGoogle: true, fallbackTimeoutSec: 15, pdf2zhPath: '', extraArgs: '' },
  install: { uvPath: '', indexUrl: 'https://pypi.tuna.tsinghua.edu.cn/simple' },
  hfEndpoint: 'https://hf-mirror.com',
  tts: { engine: 'auto', voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0, edgeTtsPath: '', localPythonPath: '', localModelDir: '' },
};

const LANGS = Object.fromEntries([
  ['zh-CN', '简体中文', 'zh-CN-XiaoxiaoNeural', 'zh-Hans', 'zh'], ['zh-TW', '繁體中文', 'zh-TW-HsiaoChenNeural', 'zh-Hant', 'zh'],
  ['en', 'English', 'en-US-AriaNeural'], ['ja', '日本語', 'ja-JP-NanamiNeural'], ['ko', '한국어', 'ko-KR-SunHiNeural'],
  ['fr', 'Français', 'fr-FR-DeniseNeural'], ['de', 'Deutsch', 'de-DE-TanjaNeural'], ['es', 'Español', 'es-ES-ElviraNeural'],
  ['pt', 'Português', 'pt-BR-FranciscaNeural'], ['ru', 'Русский', 'ru-RU-SvetlanaNeural'], ['it', 'Italiano', 'it-IT-ElsaNeural'],
  ['ar', 'العربية', 'ar-SA-ZariyahNeural'], ['hi', 'हिन्दी', 'hi-IN-SwaraNeural'], ['th', 'ไทย', 'th-TH-PremwadeeNeural'],
  ['vi', 'Tiếng Việt', 'vi-VN-HoaiMyNeural'], ['id', 'Bahasa Indonesia', 'id-ID-GadisNeural'], ['tr', 'Türkçe', 'tr-TR-EmelNeural'],
  ['nl', 'Nederlands', 'nl-NL-ColetteNeural'], ['pl', 'Polski', 'pl-PL-ZofiaNeural'],
].map(([c, name, voice, bing = c, pdf = c]) => [c, { name, google: c, bing, pdf, voice }]));

const baseLang = (code) => String(code || '').split(/[-_]/)[0].toLowerCase();
const langInfo = (code) => LANGS[code] || LANGS[baseLang(code)] || null;
const pdfLangCode = (code) => langInfo(code)?.pdf || baseLang(code) || 'en';
const detectScriptLang = (text) => { const s = String(text || ''); for (const [re, code] of SCRIPT_LANGS) if (re.test(s)) return code; return ''; };
const ensureDir = (dir) => { try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {} };
const clampInt = (v, lo, hi) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.round(Number(v)))) : undefined);
const trimStr = (v) => (typeof v === 'string' ? v.trim() : undefined);

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!patch || typeof patch !== 'object') return out;
  for (const k of Object.keys(patch)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const v = patch[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = deepMerge(out[k] && typeof out[k] === 'object' ? out[k] : {}, v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

const PATCH_RULES = {
  service: (v) => (SERVICE_VALUES.has(v) ? v : undefined),
  targetLang: (v) => (Object.hasOwn(LANGS, v) ? v : undefined),
  sourceLang: (v) => (v === 'auto' || Object.hasOwn(LANGS, v) ? v : undefined),
  hfEndpoint: (v) => (typeof v === 'string' && /^https?:\/\//i.test(v) ? v : undefined),
  translationStyle: (v) => (glossaryMod.VALID_STYLES.has(v) ? v : undefined),
  openai: { baseUrl: trimStr, apiKey: trimStr, model: trimStr },
  tts: { engine: (v) => (TTS_ENGINE_VALUES.has(v) ? v : undefined), voiceEn: (v) => (typeof v === 'string' && VOICE_RE.test(v) ? v : undefined), voiceZh: (v) => (typeof v === 'string' && VOICE_RE.test(v) ? v : undefined), rate: (v) => clampInt(v, -50, 100) },
  pdf: { service: (v) => (PDF_SERVICE_VALUES.has(v) ? v : undefined), fallbackToGoogle: (v) => (typeof v === 'boolean' ? v : undefined), fallbackTimeoutSec: (v) => clampInt(v, 5, 120) },
  install: { indexUrl: trimStr },
};

function cleanGlossaryDirs(rawByDir, keepEmpty) {
  const dirs = {};
  if (!rawByDir || typeof rawByDir !== 'object' || Array.isArray(rawByDir)) return dirs;
  let nonEmpty = 0;
  for (const k of Object.keys(rawByDir)) {
    if (UNSAFE_KEYS.has(k) || typeof rawByDir[k] !== 'string') continue;
    const normKey = glossaryMod.normalizeDirKey(k);
    if (!normKey || UNSAFE_KEYS.has(normKey)) continue;
    const clamped = glossaryMod.clampUtf8Bytes(rawByDir[k], glossaryMod.GLOSSARY_MAX_BYTES);
    if (keepEmpty) {
      if (!clamped.trim()) { dirs[normKey] = ''; continue; }
      const had = Object.hasOwn(dirs, normKey) && dirs[normKey].trim();
      if (nonEmpty < glossaryMod.BY_DIR_MAX || Object.hasOwn(dirs, normKey)) { if (!had) nonEmpty++; dirs[normKey] = clamped; }
    } else {
      const prev = Object.hasOwn(dirs, normKey) ? normKey : (/^[A-Za-z]:|^\\\\/.test(normKey) ? Object.keys(dirs).find((x) => x.toLowerCase() === normKey.toLowerCase()) : null);
      if (prev) delete dirs[prev];
      if (clamped.trim()) dirs[normKey] = clamped;
    }
  }
  if (!keepEmpty) {
    const keys = Object.keys(dirs);
    if (keys.length > glossaryMod.BY_DIR_MAX) for (const old of keys.slice(0, keys.length - glossaryMod.BY_DIR_MAX)) delete dirs[old];
  }
  return dirs;
}

/** 白名单过滤设置补丁（禁止通过 HTTP 接口修改可执行路径或命令行参数） */
function sanitizePatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  for (const [k, rule] of Object.entries(PATCH_RULES)) {
    const val = patch[k];
    if (typeof rule === 'function') { const c = rule(val); if (c !== undefined) out[k] = c; }
    else if (val && typeof val === 'object') {
      const sub = {};
      for (const [sk, fn] of Object.entries(rule)) { const c = fn(val[sk]); if (c !== undefined) sub[sk] = c; }
      if (Object.keys(sub).length) out[k] = sub;
    }
  }
  const gRaw = patch.glossary;
  if (gRaw && typeof gRaw === 'object' && !Array.isArray(gRaw)) {
    const g = {}, dirs = cleanGlossaryDirs(gRaw.byDir, true);
    if (typeof gRaw.global === 'string') g.global = glossaryMod.clampUtf8Bytes(gRaw.global, glossaryMod.GLOSSARY_MAX_BYTES);
    if (Object.keys(dirs).length) g.byDir = dirs;
    if (Object.keys(g).length) out.glossary = g;
  }
  return out;
}

function normalizeGlossaryState(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  cfg.translationStyle = glossaryMod.normalizeStyle(cfg.translationStyle);
  const rawG = cfg.glossary && typeof cfg.glossary === 'object' && !Array.isArray(cfg.glossary) ? cfg.glossary : {};
  cfg.glossary = {
    global: typeof rawG.global === 'string' ? glossaryMod.clampUtf8Bytes(rawG.global, glossaryMod.GLOSSARY_MAX_BYTES) : '',
    byDir: cleanGlossaryDirs(rawG.byDir, false),
  };
  return cfg;
}

function createConfig(opts = {}) {
  const onConfigChange = typeof opts.onConfigChange === 'function' ? opts.onConfigChange : null;
  const envPortable = String(process.env.FOLIOPRISM_PORTABLE_DIR || '').trim(), repoRoot = path.resolve(__dirname, '..', '..');
  const portableDir = envPortable || (fs.existsSync(path.join(repoRoot, 'portable.flag')) ? path.join(repoRoot, 'data') : '');
  const LOCAL_DIR = resolveDataBaseDir(), APP_DIR = portableDir ? path.resolve(portableDir) : path.join(LOCAL_DIR, 'folioprism');
  const LEGACY_APP_DIR = portableDir ? '' : path.join(LOCAL_DIR, 'media-reader');
  try { if (LEGACY_APP_DIR && !fs.existsSync(APP_DIR) && fs.existsSync(LEGACY_APP_DIR)) fs.cpSync(LEGACY_APP_DIR, APP_DIR, { recursive: true }); } catch (_) {}

  const CONFIG_FILE = path.join(APP_DIR, 'config.json'), CACHE_DIR = path.join(APP_DIR, 'cache');
  const PDF_CACHE_DIR = path.join(CACHE_DIR, 'pdf'), TTS_CACHE_DIR = path.join(CACHE_DIR, 'tts');
  const LOCAL_TTS_DIR = path.join(APP_DIR, 'local-tts'), LOCAL_TTS_VENV_DIR = path.join(LOCAL_TTS_DIR, 'venv');
  const LOCAL_TTS_MODEL_DIR = path.join(LOCAL_TTS_DIR, 'models', 'matcha-icefall-zh-en'), TEXT_CACHE_FILE = path.join(APP_DIR, 'text-cache.json');

  let secretStore = null, keyMeta = { storage: 'none', encryptedBlob: '', encoding: '' };
  const canEncryptSecret = () => { try { return Boolean(secretStore?.isAvailable?.() && typeof secretStore.encrypt === 'function' && typeof secretStore.decrypt === 'function'); } catch (_) { return false; } };

  function resolveKeyState(plainKey, encBlob = '', encVer = '') {
    if (plainKey) {
      if (canEncryptSecret()) {
        try { const blob = String(secretStore.encrypt(plainKey) || '').trim(); if (blob) return { apiKey: plainKey, migrated: true, meta: { storage: 'encrypted', encryptedBlob: blob, encoding: API_KEY_ENCODING_V1 } }; } catch (_) {}
      }
      return { apiKey: plainKey, migrated: false, meta: { storage: 'plain', encryptedBlob: '', encoding: '' } };
    }
    if (!encBlob) return { apiKey: '', migrated: false, meta: { storage: 'none', encryptedBlob: '', encoding: '' } };
    const encoding = encVer || API_KEY_ENCODING_V1;
    if (!canEncryptSecret()) return { apiKey: '', migrated: false, meta: { storage: 'locked', encryptedBlob: encBlob, encoding } };
    try {
      const dec = String(secretStore.decrypt(encBlob) || '').trim();
      return { apiKey: dec, migrated: false, meta: { storage: dec ? 'encrypted' : 'unreadable', encryptedBlob: encBlob, encoding } };
    } catch (_) { return { apiKey: '', migrated: false, meta: { storage: 'unreadable', encryptedBlob: encBlob, encoding } }; }
  }

  function loadConfigFromDisk() {
    let parsed = {};
    try { const obj = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); if (obj && typeof obj === 'object') parsed = obj; } catch (_) {}
    const merged = deepMerge(DEFAULT_CONFIG, parsed), rawOai = parsed.openai && typeof parsed.openai === 'object' ? parsed.openai : {};
    delete merged.openai.apiKeyEncrypted; delete merged.openai.apiKeyEncoding;
    const st = resolveKeyState(trimStr(rawOai.apiKey) || '', trimStr(rawOai.apiKeyEncrypted) || '', trimStr(rawOai.apiKeyEncoding) || '');
    merged.openai.apiKey = st.apiKey; keyMeta = st.meta;
    normalizeGlossaryState(merged);
    return { config: merged, migrated: st.migrated };
  }

  let config = loadConfigFromDisk().config;

  function saveConfig() {
    ensureDir(APP_DIR);
    const disk = deepMerge({}, config);
    if (!disk.openai || typeof disk.openai !== 'object') disk.openai = {};
    if (keyMeta.encryptedBlob && (keyMeta.storage === 'encrypted' || keyMeta.storage === 'locked' || keyMeta.storage === 'unreadable')) {
      disk.openai.apiKey = ''; disk.openai.apiKeyEncrypted = keyMeta.encryptedBlob; disk.openai.apiKeyEncoding = keyMeta.encoding || API_KEY_ENCODING_V1;
    } else {
      disk.openai.apiKey = keyMeta.storage === 'plain' ? (config.openai.apiKey || '') : '';
      delete disk.openai.apiKeyEncrypted; delete disk.openai.apiKeyEncoding;
    }
    const content = JSON.stringify(disk, null, 2), tmpFile = `${CONFIG_FILE}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tmpFile, content, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, CONFIG_FILE);
      if (process.platform !== 'win32') try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
    } catch (_) {
      try { fs.unlinkSync(tmpFile); } catch (_) {}
      try { fs.writeFileSync(CONFIG_FILE, content, { encoding: 'utf8', mode: 0o600 }); } catch (_) {}
    }
  }

  function configureSecretStore(store) {
    secretStore = store || null;
    const res = loadConfigFromDisk();
    config = res.config;
    if (res.migrated) saveConfig();
    return { migrated: res.migrated, keyStorage: keyMeta.storage, encryptionAvailable: canEncryptSecret() };
  }

  function updateConfig(patch) {
    const clean = sanitizePatch(patch), keyProvided = Boolean(clean.openai && Object.hasOwn(clean.openai, 'apiKey'));
    config = deepMerge(config, clean);
    normalizeGlossaryState(config);
    if (keyProvided) { const st = resolveKeyState(String(config.openai.apiKey || '').trim()); config.openai.apiKey = st.apiKey; keyMeta = st.meta; }
    saveConfig();
    onConfigChange?.();
    return config;
  }

  function publicConfig() {
    return {
      service: config.service, targetLang: config.targetLang, sourceLang: config.sourceLang,
      translationStyle: glossaryMod.normalizeStyle(config.translationStyle),
      glossary: { global: config.glossary?.global || '', byDir: { ...(config.glossary?.byDir || {}) } },
      openai: { baseUrl: config.openai.baseUrl, model: config.openai.model, hasKey: !!config.openai.apiKey, keyStorage: keyMeta.storage, encryptionAvailable: canEncryptSecret() },
      pdf: { service: config.pdf.service, fallbackToGoogle: config.pdf.fallbackToGoogle !== false, fallbackTimeoutSec: clampInt(config.pdf.fallbackTimeoutSec, 5, 120) ?? 15 },
      tts: { engine: TTS_ENGINE_VALUES.has(config.tts.engine) ? config.tts.engine : 'auto', voiceEn: config.tts.voiceEn, voiceZh: config.tts.voiceZh, rate: config.tts.rate },
      dataDir: APP_DIR,
    };
  }

  return {
    APP_DIR, CONFIG_FILE, CACHE_DIR, PDF_CACHE_DIR, TTS_CACHE_DIR, LOCAL_TTS_DIR, LOCAL_TTS_VENV_DIR, LOCAL_TTS_MODEL_DIR, TEXT_CACHE_FILE,
    DEFAULT_CONFIG, LANGS, baseLang, langInfo, pdfLangCode, detectScriptLang, ensureDir, resolveDataBaseDir,
    getConfig: () => config, getKeyMeta: () => keyMeta, canEncryptSecret, configureSecretStore, updateConfig, publicConfig,
  };
}

module.exports = {
  createConfig, resolveDataBaseDir, DEFAULT_CONFIG, LANGS, baseLang, langInfo,
  pdfLangCode, detectScriptLang, ensureDir, deepMerge, sanitizePatch, API_KEY_ENCODING_V1,
};
