'use strict';

/**
 * 翻译模块配置中心：用户数据目录解析、语言元数据、配置持久化与 safeStorage 密钥加密管理
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const glossaryMod = require(path.join(__dirname, '..', 'shared', 'glossary'));

function resolveDataBaseDir(platform, env, homeDir) {
  const plat = platform || process.platform;
  const e = env || process.env;
  const home = homeDir || os.homedir();
  if (plat === 'win32') {
    return e.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  }
  if (plat === 'darwin') {
    return e.XDG_DATA_HOME || e.LOCALAPPDATA || path.join(home, 'Library', 'Application Support');
  }
  return e.XDG_DATA_HOME || e.LOCALAPPDATA || path.join(home, '.local', 'share');
}

const DEFAULT_CONFIG = {
  service: 'bing', // bing | google | openai
  targetLang: 'zh-CN',
  sourceLang: 'auto',
  translationStyle: glossaryMod.DEFAULT_STYLE, // academic | technical | fluent
  glossary: {
    global: '',
    byDir: {},
  },
  openai: {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
  },
  pdf: {
    // 留空则跟随 service；可选 bing / google / openai
    service: '',
    // Bing 网页翻译失败时是否自动回退 Google 免费翻译
    fallbackToGoogle: true,
    // Google 回退阶段首进度连接超时（秒），避免国内无法直连时长时间卡住
    fallbackTimeoutSec: 15,
    pdf2zhPath: '',
    extraArgs: '',
  },
  install: {
    uvPath: '',
    // 国内网络建议保留清华镜像；海外可改成 https://pypi.org/simple
    indexUrl: 'https://pypi.tuna.tsinghua.edu.cn/simple',
  },
  hfEndpoint: 'https://hf-mirror.com',
  tts: {
    engine: 'auto', // auto（优先 Edge，断网自动回退本地） | edge | local
    voiceEn: 'en-US-AriaNeural',
    voiceZh: 'zh-CN-XiaoxiaoNeural',
    rate: 0, // -50 ~ 100，百分比
    edgeTtsPath: '',
    localPythonPath: '',
    localModelDir: '',
  },
};

/** 支持的原文/译文语言：google 是 Google 代码，bing 是 Bing 代码，pdf 是 pdf2zh 代码 */
const LANGS = {
  'zh-CN': { name: '简体中文', google: 'zh-CN', bing: 'zh-Hans', pdf: 'zh', voice: 'zh-CN-XiaoxiaoNeural' },
  'zh-TW': { name: '繁體中文', google: 'zh-TW', bing: 'zh-Hant', pdf: 'zh', voice: 'zh-TW-HsiaoChenNeural' },
  en: { name: 'English', google: 'en', bing: 'en', pdf: 'en', voice: 'en-US-AriaNeural' },
  ja: { name: '日本語', google: 'ja', bing: 'ja', pdf: 'ja', voice: 'ja-JP-NanamiNeural' },
  ko: { name: '한국어', google: 'ko', bing: 'ko', pdf: 'ko', voice: 'ko-KR-SunHiNeural' },
  fr: { name: 'Français', google: 'fr', bing: 'fr', pdf: 'fr', voice: 'fr-FR-DeniseNeural' },
  de: { name: 'Deutsch', google: 'de', bing: 'de', pdf: 'de', voice: 'de-DE-TanjaNeural' },
  es: { name: 'Español', google: 'es', bing: 'es', pdf: 'es', voice: 'es-ES-ElviraNeural' },
  pt: { name: 'Português', google: 'pt', bing: 'pt', pdf: 'pt', voice: 'pt-BR-FranciscaNeural' },
  ru: { name: 'Русский', google: 'ru', bing: 'ru', pdf: 'ru', voice: 'ru-RU-SvetlanaNeural' },
  it: { name: 'Italiano', google: 'it', bing: 'it', pdf: 'it', voice: 'it-IT-ElsaNeural' },
  ar: { name: 'العربية', google: 'ar', bing: 'ar', pdf: 'ar', voice: 'ar-SA-ZariyahNeural' },
  hi: { name: 'हिन्दी', google: 'hi', bing: 'hi', pdf: 'hi', voice: 'hi-IN-SwaraNeural' },
  th: { name: 'ไทย', google: 'th', bing: 'th', pdf: 'th', voice: 'th-TH-PremwadeeNeural' },
  vi: { name: 'Tiếng Việt', google: 'vi', bing: 'vi', pdf: 'vi', voice: 'vi-VN-HoaiMyNeural' },
  id: { name: 'Bahasa Indonesia', google: 'id', bing: 'id', pdf: 'id', voice: 'id-ID-GadisNeural' },
  tr: { name: 'Türkçe', google: 'tr', bing: 'tr', pdf: 'tr', voice: 'tr-TR-EmelNeural' },
  nl: { name: 'Nederlands', google: 'nl', bing: 'nl', pdf: 'nl', voice: 'nl-NL-ColetteNeural' },
  pl: { name: 'Polski', google: 'pl', bing: 'pl', pdf: 'pl', voice: 'pl-PL-ZofiaNeural' },
};

function baseLang(code) {
  return String(code || '').split(/[-_]/)[0].toLowerCase();
}

function langInfo(code) {
  return LANGS[code] || LANGS[baseLang(code)] || null;
}

function pdfLangCode(code) {
  const info = langInfo(code);
  if (info) return info.pdf;
  const b = baseLang(code);
  return b || 'en';
}

/** 按文字本身判断语言；拉丁字母返回空串，交给调用方给的语言提示 */
function detectScriptLang(text) {
  const s = String(text || '');
  if (/[぀-ヿ]/.test(s)) return 'ja';
  if (/[가-힯]/.test(s)) return 'ko';
  if (/[一-鿿]/.test(s)) return 'zh';
  if (/[؀-ۿ]/.test(s)) return 'ar';
  if (/[ऀ-ॿ]/.test(s)) return 'hi';
  if (/[฀-๿]/.test(s)) return 'th';
  if (/[Ѐ-ӿ]/.test(s)) return 'ru';
  return '';
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {
    /* ignore */
  }
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  if (!patch || typeof patch !== 'object') return out;
  for (const k of Object.keys(patch)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const v = patch[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = deepMerge(out[k] && typeof out[k] === 'object' ? out[k] : {}, v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

const API_KEY_ENCODING_V1 = 'safeStorage-v1';

/**
 * 只接受设置面板真正用得到的字段。
 *
 * 以前 updateConfig 会原样合并任意补丁，而接口只要有令牌就能调：
 * 补丁里塞 pdf.pdf2zhPath / pdf.extraArgs 等于让阅读器替你启动任意程序。
 * 这两个字段（以及 install.uvPath / tts.edgeTtsPath）只允许手工改 config.json。
 */
const SERVICE_VALUES = new Set(['bing', 'google', 'openai']);
const PDF_SERVICE_VALUES = new Set(['', 'bing', 'google', 'openai']);
const TTS_ENGINE_VALUES = new Set(['auto', 'edge', 'local']);
const VOICE_RE = /^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/;

function sanitizePatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;

  if (SERVICE_VALUES.has(patch.service)) out.service = patch.service;
  if (Object.prototype.hasOwnProperty.call(LANGS, patch.targetLang)) {
    out.targetLang = patch.targetLang;
  }
  if (patch.sourceLang === 'auto' || Object.prototype.hasOwnProperty.call(LANGS, patch.sourceLang)) {
    out.sourceLang = patch.sourceLang;
  }
  if (typeof patch.hfEndpoint === 'string' && /^https?:\/\//i.test(patch.hfEndpoint)) {
    out.hfEndpoint = patch.hfEndpoint;
  }

  const openai = patch.openai;
  if (openai && typeof openai === 'object') {
    const o = {};
    if (typeof openai.baseUrl === 'string') o.baseUrl = openai.baseUrl.trim();
    if (typeof openai.apiKey === 'string') o.apiKey = openai.apiKey.trim();
    if (typeof openai.model === 'string') o.model = openai.model.trim();
    if (Object.keys(o).length) out.openai = o;
  }

  const tts = patch.tts;
  if (tts && typeof tts === 'object') {
    const t = {};
    if (TTS_ENGINE_VALUES.has(tts.engine)) t.engine = tts.engine;
    if (VOICE_RE.test(String(tts.voiceEn || ''))) t.voiceEn = tts.voiceEn;
    if (VOICE_RE.test(String(tts.voiceZh || ''))) t.voiceZh = tts.voiceZh;
    const rate = Number(tts.rate);
    if (Number.isFinite(rate)) t.rate = Math.max(-50, Math.min(100, Math.round(rate)));
    if (Object.keys(t).length) out.tts = t;
  }

  const pdf = patch.pdf;
  if (pdf && typeof pdf === 'object') {
    const p = {};
    if (PDF_SERVICE_VALUES.has(pdf.service)) p.service = pdf.service;
    if (typeof pdf.fallbackToGoogle === 'boolean') p.fallbackToGoogle = pdf.fallbackToGoogle;
    if (
      pdf.fallbackTimeoutSec !== undefined &&
      pdf.fallbackTimeoutSec !== null &&
      pdf.fallbackTimeoutSec !== ''
    ) {
      const sec = Number(pdf.fallbackTimeoutSec);
      if (Number.isFinite(sec)) p.fallbackTimeoutSec = Math.max(5, Math.min(120, Math.round(sec)));
    }
    if (Object.keys(p).length) out.pdf = p;
  }

  const install = patch.install;
  if (install && typeof install === 'object' && typeof install.indexUrl === 'string') {
    out.install = { indexUrl: install.indexUrl.trim() };
  }

  if (glossaryMod.VALID_STYLES.has(patch.translationStyle)) {
    out.translationStyle = patch.translationStyle;
  }

  const glossary = patch.glossary;
  if (glossary && typeof glossary === 'object' && !Array.isArray(glossary)) {
    const g = {};
    if (typeof glossary.global === 'string') {
      g.global = glossaryMod.clampUtf8Bytes(glossary.global, glossaryMod.GLOSSARY_MAX_BYTES);
    }
    if (glossary.byDir && typeof glossary.byDir === 'object' && !Array.isArray(glossary.byDir)) {
      const dirs = {};
      let nonEmptyCount = 0;
      for (const k of Object.keys(glossary.byDir)) {
        if (UNSAFE_KEYS.has(k)) continue;
        const normKey = glossaryMod.normalizeDirKey(k);
        if (!normKey || UNSAFE_KEYS.has(normKey)) continue;
        const val = glossary.byDir[k];
        if (typeof val !== 'string') continue;
        const clamped = glossaryMod.clampUtf8Bytes(val, glossaryMod.GLOSSARY_MAX_BYTES);
        if (!clamped.trim()) {
          dirs[normKey] = '';
        } else if (nonEmptyCount < glossaryMod.BY_DIR_MAX || Object.prototype.hasOwnProperty.call(dirs, normKey)) {
          if (!Object.prototype.hasOwnProperty.call(dirs, normKey) || !dirs[normKey].trim()) nonEmptyCount++;
          dirs[normKey] = clamped;
        }
      }
      if (Object.keys(dirs).length) g.byDir = dirs;
    }
    if (Object.keys(g).length) out.glossary = g;
  }

  return out;
}

function normalizeGlossaryState(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  cfg.translationStyle = glossaryMod.normalizeStyle(cfg.translationStyle);
  const rawG = cfg.glossary && typeof cfg.glossary === 'object' && !Array.isArray(cfg.glossary) ? cfg.glossary : {};
  const globalText = typeof rawG.global === 'string'
    ? glossaryMod.clampUtf8Bytes(rawG.global, glossaryMod.GLOSSARY_MAX_BYTES)
    : '';
  const cleanByDir = {};
  const rawByDir = rawG.byDir && typeof rawG.byDir === 'object' && !Array.isArray(rawG.byDir) ? rawG.byDir : {};
  const findCaseMatch = (obj, normKey) => {
    if (!(/^[A-Za-z]:/.test(normKey) || /^\\\\/.test(normKey))) return null;
    const low = normKey.toLowerCase();
    return Object.keys(obj).find((k) => k.toLowerCase() === low) || null;
  };
  for (const k of Object.keys(rawByDir)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const normKey = glossaryMod.normalizeDirKey(k);
    if (!normKey || UNSAFE_KEYS.has(normKey)) continue;
    const val = rawByDir[k];
    if (typeof val !== 'string') continue;
    const clamped = glossaryMod.clampUtf8Bytes(val, glossaryMod.GLOSSARY_MAX_BYTES);
    const prevKey = Object.prototype.hasOwnProperty.call(cleanByDir, normKey)
      ? normKey
      : findCaseMatch(cleanByDir, normKey);
    if (prevKey) delete cleanByDir[prevKey];
    if (!clamped.trim()) continue;
    cleanByDir[normKey] = clamped;
  }
  const keys = Object.keys(cleanByDir);
  if (keys.length > glossaryMod.BY_DIR_MAX) {
    for (const oldKey of keys.slice(0, keys.length - glossaryMod.BY_DIR_MAX)) {
      delete cleanByDir[oldKey];
    }
  }
  cfg.glossary = { global: globalText, byDir: cleanByDir };
  return cfg;
}

function createConfig(opts) {
  const o = opts || {};
  const onConfigChange = typeof o.onConfigChange === 'function' ? o.onConfigChange : null;

  const envPortable = String(process.env.FOLIOPRISM_PORTABLE_DIR || '').trim();
  const repoRoot = path.resolve(__dirname, '..', '..');
  const flagPortable = !envPortable && fs.existsSync(path.join(repoRoot, 'portable.flag'))
    ? path.join(repoRoot, 'data')
    : '';
  const portableDir = envPortable || flagPortable;
  const LOCAL_DIR = resolveDataBaseDir();
  const APP_DIR = portableDir ? path.resolve(portableDir) : path.join(LOCAL_DIR, 'folioprism');
  const LEGACY_APP_DIR = portableDir ? '' : path.join(LOCAL_DIR, 'media-reader');

  /**
   * 改名迁移：老用户的翻译设置、词典/文本缓存、PDF 与 TTS 缓存都在
   * media-reader 目录下。首次以新名字启动时整份复制过来，旧目录保留。
   * 迁移失败不阻塞启动，最坏情况是让用户重新配一次翻译服务。
   */
  try {
    if (LEGACY_APP_DIR && !fs.existsSync(APP_DIR) && fs.existsSync(LEGACY_APP_DIR)) {
      fs.cpSync(LEGACY_APP_DIR, APP_DIR, { recursive: true });
    }
  } catch (_) {
    /* ignore */
  }

  const CONFIG_FILE = path.join(APP_DIR, 'config.json');
  const CACHE_DIR = path.join(APP_DIR, 'cache');
  const PDF_CACHE_DIR = path.join(CACHE_DIR, 'pdf');
  const TTS_CACHE_DIR = path.join(CACHE_DIR, 'tts');
  const LOCAL_TTS_DIR = path.join(APP_DIR, 'local-tts');
  const LOCAL_TTS_VENV_DIR = path.join(LOCAL_TTS_DIR, 'venv');
  const LOCAL_TTS_MODEL_DIR = path.join(LOCAL_TTS_DIR, 'models', 'matcha-icefall-zh-en');
  const TEXT_CACHE_FILE = path.join(APP_DIR, 'text-cache.json');

  let secretStore = null;
  let keyMeta = { storage: 'none', encryptedBlob: '', encoding: '' };

  function canEncryptSecret() {
    try {
      return Boolean(
        secretStore &&
          typeof secretStore.isAvailable === 'function' &&
          typeof secretStore.encrypt === 'function' &&
          typeof secretStore.decrypt === 'function' &&
          secretStore.isAvailable()
      );
    } catch (_) {
      return false;
    }
  }

  function loadConfigFromDisk() {
    let parsed = {};
    try {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') parsed = obj;
    } catch (_) {
      parsed = {};
    }

    const merged = deepMerge(DEFAULT_CONFIG, parsed);
    const rawOpenai = parsed.openai && typeof parsed.openai === 'object' ? parsed.openai : {};
    const plainKey = typeof rawOpenai.apiKey === 'string' ? rawOpenai.apiKey.trim() : '';
    const encBlob = typeof rawOpenai.apiKeyEncrypted === 'string' ? rawOpenai.apiKeyEncrypted.trim() : '';
    const encVer = typeof rawOpenai.apiKeyEncoding === 'string' ? rawOpenai.apiKeyEncoding.trim() : '';

    // 内存中只保留运行时必需字段，密文由 keyMeta 单独维护
    delete merged.openai.apiKeyEncrypted;
    delete merged.openai.apiKeyEncoding;

    let nextMeta = { storage: 'none', encryptedBlob: '', encoding: '' };
    let migrated = false;

    if (plainKey) {
      if (canEncryptSecret()) {
        try {
          const blob = String(secretStore.encrypt(plainKey) || '').trim();
          if (blob) {
            merged.openai.apiKey = plainKey;
            nextMeta = { storage: 'encrypted', encryptedBlob: blob, encoding: API_KEY_ENCODING_V1 };
            migrated = true;
          } else {
            merged.openai.apiKey = plainKey;
            nextMeta = { storage: 'plain', encryptedBlob: '', encoding: '' };
          }
        } catch (_) {
          merged.openai.apiKey = plainKey;
          nextMeta = { storage: 'plain', encryptedBlob: '', encoding: '' };
        }
      } else {
        merged.openai.apiKey = plainKey;
        nextMeta = { storage: 'plain', encryptedBlob: '', encoding: '' };
      }
    } else if (encBlob) {
      if (canEncryptSecret()) {
        try {
          const dec = String(secretStore.decrypt(encBlob) || '').trim();
          if (dec) {
            merged.openai.apiKey = dec;
            nextMeta = { storage: 'encrypted', encryptedBlob: encBlob, encoding: encVer || API_KEY_ENCODING_V1 };
          } else {
            merged.openai.apiKey = '';
            nextMeta = { storage: 'unreadable', encryptedBlob: encBlob, encoding: encVer || API_KEY_ENCODING_V1 };
          }
        } catch (_) {
          merged.openai.apiKey = '';
          nextMeta = { storage: 'unreadable', encryptedBlob: encBlob, encoding: encVer || API_KEY_ENCODING_V1 };
        }
      } else {
        merged.openai.apiKey = '';
        nextMeta = { storage: 'locked', encryptedBlob: encBlob, encoding: encVer || API_KEY_ENCODING_V1 };
      }
    } else {
      merged.openai.apiKey = '';
    }

    keyMeta = nextMeta;
    normalizeGlossaryState(merged);
    return { config: merged, migrated };
  }

  function loadConfig() {
    return loadConfigFromDisk().config;
  }

  let config = loadConfig();

  function serializeConfigForDisk() {
    const disk = deepMerge({}, config);
    if (!disk.openai || typeof disk.openai !== 'object') disk.openai = {};

    if (keyMeta.storage === 'encrypted' && keyMeta.encryptedBlob) {
      disk.openai.apiKey = '';
      disk.openai.apiKeyEncrypted = keyMeta.encryptedBlob;
      disk.openai.apiKeyEncoding = keyMeta.encoding || API_KEY_ENCODING_V1;
    } else if ((keyMeta.storage === 'locked' || keyMeta.storage === 'unreadable') && keyMeta.encryptedBlob) {
      // 纯浏览器模式或无法解密状态下修改其他配置时，保留原有桌面端密文不覆盖
      disk.openai.apiKey = '';
      disk.openai.apiKeyEncrypted = keyMeta.encryptedBlob;
      disk.openai.apiKeyEncoding = keyMeta.encoding || API_KEY_ENCODING_V1;
    } else if (keyMeta.storage === 'plain') {
      disk.openai.apiKey = config.openai.apiKey || '';
      delete disk.openai.apiKeyEncrypted;
      delete disk.openai.apiKeyEncoding;
    } else {
      disk.openai.apiKey = '';
      delete disk.openai.apiKeyEncrypted;
      delete disk.openai.apiKeyEncoding;
    }
    return JSON.stringify(disk, null, 2);
  }

  function saveConfig() {
    ensureDir(APP_DIR);
    const content = serializeConfigForDisk();
    const tmpFile = CONFIG_FILE + '.tmp.' + process.pid + '.' + Date.now();
    try {
      fs.writeFileSync(tmpFile, content, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, CONFIG_FILE);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(CONFIG_FILE, 0o600);
        } catch (_) {
          /* ignore */
        }
      }
    } catch (_) {
      try {
        fs.unlinkSync(tmpFile);
      } catch (_) {
        /* ignore */
      }
      try {
        fs.writeFileSync(CONFIG_FILE, content, { encoding: 'utf8', mode: 0o600 });
      } catch (_) {
        /* 配置写不进去时不影响本次翻译 */
      }
    }
  }

  /**
   * 注入系统级密钥存储（由 Electron 主进程在 app.whenReady() 之后传入）。
   * 重新读取 config.json：自动解密已有密文，并将旧版明文 apiKey 自动迁移为密文落盘。
   */
  function configureSecretStore(store) {
    secretStore = store || null;
    const res = loadConfigFromDisk();
    config = res.config;
    if (res.migrated) {
      saveConfig();
    }
    return {
      migrated: res.migrated,
      keyStorage: keyMeta.storage,
      encryptionAvailable: canEncryptSecret(),
    };
  }

  function updateConfig(patch) {
    const clean = sanitizePatch(patch);
    const keyProvided = Boolean(
      clean.openai && Object.prototype.hasOwnProperty.call(clean.openai, 'apiKey')
    );
    config = deepMerge(config, clean);
    normalizeGlossaryState(config);

    if (keyProvided) {
      const newKey = String(config.openai.apiKey || '').trim();
      config.openai.apiKey = newKey;
      if (!newKey) {
        keyMeta = { storage: 'none', encryptedBlob: '', encoding: '' };
      } else if (canEncryptSecret()) {
        try {
          const blob = String(secretStore.encrypt(newKey) || '').trim();
          if (blob) {
            keyMeta = { storage: 'encrypted', encryptedBlob: blob, encoding: API_KEY_ENCODING_V1 };
          } else {
            keyMeta = { storage: 'plain', encryptedBlob: '', encoding: '' };
          }
        } catch (_) {
          keyMeta = { storage: 'plain', encryptedBlob: '', encoding: '' };
        }
      } else {
        keyMeta = { storage: 'plain', encryptedBlob: '', encoding: '' };
      }
    }

    saveConfig();
    if (onConfigChange) onConfigChange();
    return config;
  }

  function publicConfig() {
    return {
      service: config.service,
      targetLang: config.targetLang,
      sourceLang: config.sourceLang,
      translationStyle: glossaryMod.normalizeStyle(config.translationStyle),
      glossary: {
        global: (config.glossary && config.glossary.global) || '',
        byDir: Object.assign({}, (config.glossary && config.glossary.byDir) || {}),
      },
      // API Key 只在服务端使用：接口只告诉前端“有没有配”及存储方式，不回传明文
      openai: {
        baseUrl: config.openai.baseUrl,
        model: config.openai.model,
        hasKey: !!config.openai.apiKey,
        keyStorage: keyMeta.storage,
        encryptionAvailable: canEncryptSecret(),
      },
      pdf: {
        service: config.pdf.service,
        fallbackToGoogle: config.pdf.fallbackToGoogle !== false,
        fallbackTimeoutSec: Number.isFinite(Number(config.pdf.fallbackTimeoutSec))
          ? Math.max(5, Math.min(120, Math.round(Number(config.pdf.fallbackTimeoutSec))))
          : 15,
      },
      tts: {
        engine: TTS_ENGINE_VALUES.has(config.tts.engine) ? config.tts.engine : 'auto',
        voiceEn: config.tts.voiceEn,
        voiceZh: config.tts.voiceZh,
        rate: config.tts.rate,
      },
      dataDir: APP_DIR,
    };
  }

  return {
    APP_DIR,
    CONFIG_FILE,
    CACHE_DIR,
    PDF_CACHE_DIR,
    TTS_CACHE_DIR,
    LOCAL_TTS_DIR,
    LOCAL_TTS_VENV_DIR,
    LOCAL_TTS_MODEL_DIR,
    TEXT_CACHE_FILE,
    DEFAULT_CONFIG,
    LANGS,
    baseLang,
    langInfo,
    pdfLangCode,
    detectScriptLang,
    ensureDir,
    resolveDataBaseDir,
    getConfig: () => config,
    getKeyMeta: () => keyMeta,
    canEncryptSecret,
    configureSecretStore,
    updateConfig,
    publicConfig,
  };
}

module.exports = {
  createConfig,
  resolveDataBaseDir,
  DEFAULT_CONFIG,
  LANGS,
  baseLang,
  langInfo,
  pdfLangCode,
  detectScriptLang,
  ensureDir,
  deepMerge,
  sanitizePatch,
  API_KEY_ENCODING_V1,
};
