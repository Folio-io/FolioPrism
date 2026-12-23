'use strict';

/** 翻译模块总装入口（严格单向依赖，无状态工厂实例化以保障重载隔离） */

const { createConfig } = require('./config');
const { createRuntime } = require('./runtime');
const { createEngines } = require('./engines');
const { createLocalTts, LOCAL_TTS_WORKER_SCRIPT } = require('./tts_local');
const ttsMod = require('./tts');
const { createPdf, PDF2ZH_WRAPPER_SCRIPT } = require('./pdf');
const { createInstaller } = require('./installer');

const pick = (src, keys) => Object.fromEntries(keys.map((k) => [k, src[k]]));

let runtime = null, pdf = null, tts = null;
const configStore = createConfig({ onConfigChange: () => runtime?.invalidateToolCache() });
runtime = createRuntime({
  configStore,
  getActivePdfJob: () => pdf?.getActivePdfJob() ?? null,
  hasNativeEdgeTts: () => (typeof tts?.isNativeAvailable === 'function' ? tts.isNativeAvailable() : typeof WebSocket === 'function' && process.env.FOLIOPRISM_DISABLE_NATIVE_TTS !== '1'),
});
const engines = createEngines({ configStore });
const localTts = createLocalTts({ runtime });
tts = ttsMod.createTts({ configStore, runtime, localTts });
pdf = createPdf({ configStore, runtime, detectLanguage: engines.detectLanguage });
const installer = createInstaller({ configStore, runtime, tts, localTts });

function killAllChildren() {
  installer.abortActiveInstallJob(); pdf.abortActivePdfJob();
  tts.resetTtsWorker?.(); localTts.resetWorker?.(); runtime.killTrackedChildren();
}
runtime.scheduleCachePrune();

const api = {
  ...pick(configStore, ['APP_DIR', 'PDF_CACHE_DIR', 'TTS_CACHE_DIR', 'LOCAL_TTS_DIR', 'publicConfig', 'updateConfig', 'configureSecretStore', 'resolveDataBaseDir']),
  ...pick(engines, ['translateTexts', 'dictLookup', 'detectLanguage', 'parseGoogleBody']),
  ...pick(tts, ['synthesizeSpeech', 'streamSpeech', 'warmTtsWorker', 'pickVoice']),
  ...pick(pdf, ['extractPdfText', 'extractPdfPages', 'detectPdfLanguage', 'startPdfTranslate', 'cachedPdf', 'currentPdfJob', 'cancelPdfJob', 'outputUrls', 'getPdfFile', 'validatePdfLanguages']),
  ...pick(runtime, ['status', 'getJob', 'engineInfo', 'findUv', 'findPdf2zh', 'findPdf2zhPython', 'findEdgeTts', 'findEdgeTtsPython', 'findLocalTtsPython', 'findLocalTtsModelDir', 'invalidateToolCache']),
  startInstall: installer.startInstall, killAllChildren, PDF2ZH_WRAPPER_SCRIPT, LOCAL_TTS_WORKER_SCRIPT,
};
if (ttsMod.TTS_WORKER_SCRIPT !== undefined) Object.defineProperty(api, 'TTS_WORKER_SCRIPT', { value: ttsMod.TTS_WORKER_SCRIPT, configurable: true });
module.exports = api;
