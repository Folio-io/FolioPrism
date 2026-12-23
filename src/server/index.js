'use strict';

/**
 * FolioPrism（棱阅）—— 服务端入口（零第三方依赖，严格单向依赖 DAG）
 *   底座层：http_utils / auth / backup / db / files / fingerprint / zip / rag_bm25
 *   路由层：routes/{static, files, translate, companion, annotations, vocab, state, epub, search}
 *   入口层：index.js（CLI 参数、O(1) 路由分发、HTTP 服务生命周期与总装配）
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const os = require('node:os');
const translator = require('../translator');
const { sendJson, decodeSafe, createLogger } = require('./http_utils');
const { createAuth, redactUrl } = require('./auth');
const { openAppDb, closeAppDb } = require('./db');
const { createStaticRoutes } = require('./routes/static');
const { createFileRoutes } = require('./routes/files');
const { createTranslateRoutes } = require('./routes/translate');
const { createCompanionRoutes } = require('./routes/companion');
const { createAnnotationRoutes } = require('./routes/annotations');
const { createVocabRoutes } = require('./routes/vocab');
const { createStateRoutes } = require('./routes/state');
const { createEpubRoutes } = require('./routes/epub');
const { createSearchRoutes } = require('./routes/search');

const APP_ROOT = path.join(__dirname, '..', '..');
const PUBLIC_DIR = path.join(__dirname, '..', 'renderer');
const SHARED_DIR = path.join(__dirname, '..', 'shared');
const VENDOR_DIR = path.join(PUBLIC_DIR, 'vendor');
const LOG_FILE = __dirname.includes('app.asar') ? path.join(os.tmpdir(), 'folioprism.log') : path.join(APP_ROOT, 'runtime.log');
const FALLBACK_IMAGE_ROOTS = [
  path.join(os.homedir(), 'Pictures', 'FolioPrism-images'),
  path.join(os.homedir(), 'Pictures', 'media-reader-images'),
];

let PORT = 7788;
let ROOT = path.join(os.homedir(), 'Documents');
let NO_OPEN = false;
let INITIAL_TOKEN = '';

for (const a of process.argv.slice(2)) {
  if (a.startsWith('--port=')) { const p = parseInt(a.slice(7), 10); if (Number.isFinite(p) && p > 0) PORT = p; }
  else if (a.startsWith('--root=')) { const r = a.slice(7); if (r) ROOT = r; }
  else if (a === '--no-open') NO_OPEN = true;
  else if (a.startsWith('--token=')) { const t = a.slice(8).trim(); if (/^[A-Za-z0-9_-]{8,128}$/.test(t)) INITIAL_TOKEN = t; }
}

function pickDefaultFile(dir) {
  try {
    const mds = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.(md|markdown)$/i.test(d.name))
      .map((d) => d.name)
      .sort();
    return mds.length ? path.join(dir, mds[0]) : null;
  } catch (_) { return null; }
}

let DEFAULT_FILE = pickDefaultFile(ROOT);
let VERSION = '1.0.0';
try { const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')); if (pkg?.version) VERSION = pkg.version; } catch (_) {}
let ACTUAL_PORT = PORT;

const logger = createLogger(LOG_FILE);
const auth = createAuth(INITIAL_TOKEN, { getPort: () => ACTUAL_PORT });
const appDir = translator.APP_DIR;
openAppDb(appDir);

const handleStatic = createStaticRoutes({
  publicDir: PUBLIC_DIR, sharedDir: SHARED_DIR, vendorDir: VENDOR_DIR, auth, logger, version: VERSION,
  getPort: () => ACTUAL_PORT, getRoot: () => ROOT, getDefaultFile: () => DEFAULT_FILE,
});
const handleFileRoutes = createFileRoutes({ auth, getRoot: () => ROOT, fallbackImageRoots: FALLBACK_IMAGE_ROOTS });
const handleTranslateRoutes = createTranslateRoutes({ translator, appDir });
const handleCompanionRoutes = createCompanionRoutes();
const handleAnnotationRoutes = createAnnotationRoutes({ appDir });
const handleVocabRoutes = createVocabRoutes({ appDir });
const handleStateRoutes = createStateRoutes({ appDir, translator });
const handleEpubRoutes = createEpubRoutes();
const handleSearchRoutes = createSearchRoutes({ appDir });

const EXACT_ROUTES = new Map([
  ['/', handleStatic], ['/index.html', handleStatic],
  ['/api/config', handleStatic], ['/api/health', handleStatic], ['/api/logs', handleStatic], ['/api/ticket', handleStatic],
  ['/api/browse', handleFileRoutes], ['/api/read', handleFileRoutes], ['/api/raw', handleFileRoutes],
  ['/api/asset', handleFileRoutes], ['/api/file/stat', handleFileRoutes], ['/api/subtitles', handleFileRoutes],
  ['/api/translate', handleTranslateRoutes], ['/api/tts', handleTranslateRoutes],
  ['/api/detect', handleTranslateRoutes], ['/api/dict', handleTranslateRoutes],
  ['/api/annotations', handleAnnotationRoutes],
  ['/api/vocab', handleVocabRoutes], ['/api/state', handleStateRoutes],
]);

const PREFIX_ROUTES = [
  ['/assets/', handleStatic], ['/shared/', handleStatic], ['/vendor/', handleStatic],
  ['/api/translate/', handleTranslateRoutes], ['/api/pdf-', handleTranslateRoutes], ['/api/engine/', handleTranslateRoutes],
  ['/api/companion/', handleCompanionRoutes], ['/api/vocab/', handleVocabRoutes],
  ['/api/state/', handleStateRoutes], ['/api/epub/', handleEpubRoutes], ['/api/search/', handleSearchRoutes],
];

function resolveRoute(pathname) {
  const exact = EXACT_ROUTES.get(pathname);
  if (exact) return exact;
  for (const [prefix, fn] of PREFIX_ROUTES) if (pathname.startsWith(prefix)) return fn;
  return null;
}

async function handleRequest(req, res) {
  const parsed = new URL(req.url, 'http://localhost');
  const pathname = decodeSafe(parsed.pathname);
  if (!auth.checkRequestAccess(req, res, parsed, pathname)) return;
  const handler = resolveRoute(pathname);
  if (handler && await handler(req, res, parsed, pathname)) return;
  return sendJson(res, 404, { error: 'not found', url: req.url });
}

const server = http.createServer((req, res) => {
  const t0 = Date.now();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.on('finish', () => logger.logEntry({
    time: new Date().toISOString(), method: req.method, url: redactUrl(req.url), status: res.statusCode, ms: Date.now() - t0,
  }));
  Promise.resolve().then(() => handleRequest(req, res)).catch((e) => {
    logger.logEntry({
      time: new Date().toISOString(), method: req.method, url: redactUrl(req.url),
      status: 500, ms: Date.now() - t0, error: (e && e.stack) || String(e),
    });
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error', message: String((e && e.message) || e) });
    else try { res.end(); } catch (_) {}
  });
});

process.on('uncaughtException', (e) => {
  try { logger.logEntry({ time: new Date().toISOString(), method: 'UNCAUGHT', url: '', status: 0, ms: 0, error: (e && e.stack) || String(e) }); } catch (_) {}
  console.error('[uncaughtException]', (e && e.stack) || e);
  process.exit(1);
});

process.on('unhandledRejection', (e) => {
  try { logger.logEntry({ time: new Date().toISOString(), method: 'UNHANDLED_REJECTION', url: '', status: 0, ms: 0, error: (e && e.stack) || String(e) }); } catch (_) {}
});

function onReady(port, openBrowser) {
  ACTUAL_PORT = port;
  handleStateRoutes.createAutoBackupIfDue?.().catch(() => {});
  const localUrl = 'http://localhost:' + port + '/?token=' + auth.getToken();
  console.log('阅读器已启动: ' + localUrl);
  console.log('默认目录:', ROOT);
  console.log('默认文件:', DEFAULT_FILE || '(无)');
  if (!openBrowser) return;
  try {
    if (process.platform === 'win32') cp.execFile('cmd', ['/c', 'start', '', localUrl], { windowsHide: true }, () => {});
    else cp.execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [localUrl], () => {});
  } catch (e) { console.error('打开浏览器失败:', e.message); }
}

function tryListen(idx, candidates, onOk, onFail) {
  if (idx >= candidates.length) return onFail(new Error(`端口 ${PORT}~${Math.max(PORT, 7795)} 均被占用，无法启动`));
  const p = candidates[idx];
  const onError = (err) => {
    server.removeListener('error', onError);
    if (err && err.code === 'EADDRINUSE') tryListen(idx + 1, candidates, onOk, onFail);
    else onFail(err);
  };
  server.on('error', onError);
  server.listen(p, '127.0.0.1', () => {
    server.removeListener('error', onError);
    server.on('error', (e) => console.error('server error:', (e && e.stack) || e));
    const addr = server.address();
    onOk(addr && typeof addr.port === 'number' && addr.port > 0 ? addr.port : p);
  });
}

function start(opts = {}) {
  if (Object.prototype.hasOwnProperty.call(opts, 'secretStore') && typeof translator.configureSecretStore === 'function') {
    translator.configureSecretStore(opts.secretStore);
  }
  const useEphemeral = opts.port === 0;
  if (Number.isFinite(opts.port) && opts.port > 0) PORT = opts.port;
  if (opts.root) { ROOT = opts.root; DEFAULT_FILE = pickDefaultFile(ROOT); }
  const openBrowser = opts.openBrowser === undefined ? !NO_OPEN : !!opts.openBrowser;
  const candidates = useEphemeral ? [0] : Array.from({ length: Math.max(1, Math.max(PORT, 7795) - PORT + 1) }, (_, i) => PORT + i);

  return new Promise((resolve, reject) => {
    tryListen(0, candidates, (port) => {
      onReady(port, openBrowser);
      translator.warmTtsWorker();
      resolve(port);
    }, reject);
  });
}

module.exports = {
  start,
  getPort: () => ACTUAL_PORT,
  getToken: () => auth.getToken(),
  shutdown: () => {
    try { server.close(); } catch (_) {}
    closeAppDb(appDir);
    translator.killAllChildren();
  },
};

if (require.main === module) {
  start().catch((e) => { console.error('启动失败:', (e && e.stack) || e); process.exit(1); });
}
