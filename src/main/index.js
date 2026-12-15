'use strict';

/**
 * FolioPrism（棱阅）—— Electron 主进程
 * 启动本地 node:http 服务、原生文件/文件夹对话框、单实例与菜单/更新检查。
 */

const path = require('node:path');
const fs = require('node:fs');
const cp = require('node:child_process');
const electron = process.versions.electron ? require('electron') : null;
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, safeStorage } =
  typeof electron === 'object' && electron ? electron : {};

const server = require('../server');
const formats = require('../shared/formats');

const APP_NAME = 'FolioPrism';
const APP_TITLE = 'FolioPrism 棱阅';
const LEGACY_APP_NAME = '媒体阅读器';
const APP_ROOT = path.join(__dirname, '..', '..');
const ICON_PATH = path.join(APP_ROOT, 'build', 'icon.ico');
const START_PORT = 7788;
const GITHUB_REPO = 'Folio-io/FolioPrism';
const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`;
const RELEASES_ALLOWED_PREFIX = `https://github.com/${GITHUB_REPO}/`;
const TEXT_SCALE_TTL = 60_000;
const RELEASE_MAX_BYTES = 256 * 1024;

let mainWindow = null;
let baseUrl = '';
let pendingOpenFile = extractFileArg(process.argv, process.cwd());
let currentRoot = '';
let lastDialogDir = '';
let textScaleCache = { ts: 0, val: 1 };

const hasWin = () => Boolean(mainWindow && !mainWindow.isDestroyed());
function focusWindow() {
  if (!hasWin()) return false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  return true;
}
function showMsgBox(opts, dlg = dialog, win = mainWindow) {
  if (!dlg?.showMessageBox) return Promise.resolve({ response: 1 });
  return win ? dlg.showMessageBox(win, opts) : dlg.showMessageBox(opts);
}

function extractFileArg(argv, cwd) {
  if (!Array.isArray(argv)) return '';
  const baseCwd = typeof cwd === 'string' && cwd ? cwd : process.cwd();
  const skipAbs = new Set([
    path.resolve(APP_ROOT).toLowerCase(),
    path.resolve(__dirname, 'index.js').toLowerCase(),
    path.resolve(APP_ROOT, 'package.json').toLowerCase(),
  ]);
  let afterDoubleDash = false;
  for (let i = 1; i < argv.length; i++) {
    let a = String(argv[i] || '').trim();
    if (!a) continue;
    if (!afterDoubleDash && a === '--') { afterDoubleDash = true; continue; }
    if (a.length >= 2 && a.startsWith('"') && a.endsWith('"')) a = a.slice(1, -1).trim();
    if (!a || (!afterDoubleDash && (a.startsWith('--') || a === '.' || a === '..'))) continue;
    let resolved;
    try { resolved = path.resolve(baseCwd, a); } catch (_) { continue; }
    if (skipAbs.has(resolved.toLowerCase())) continue;
    try { if (fs.statSync(resolved).isFile()) return resolved; } catch (_) {}
  }
  return '';
}

function openFileInRenderer(filePath) {
  if (!filePath) return;
  lastDialogDir = formats.dirOf(filePath) || path.dirname(filePath);
  if (!focusWindow()) { pendingOpenFile = filePath; return; }
  mainWindow.webContents.send('reader:open-file', filePath);
}

/* ------------------------------------------------------------------ */
/* 原生对话框 / IPC                                                     */
/* ------------------------------------------------------------------ */

function resolveDialogStartDir(startDir) {
  for (const c of [startDir, currentRoot, lastDialogDir]) {
    const dir = String(c || '').trim();
    if (!dir || dir === '__DRIVES__') continue;
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch (_) {}
  }
  try { return app ? app.getPath('documents') : process.cwd(); } catch (_) { return process.cwd(); }
}

async function pickDialog(mode, startDir) {
  const isDir = mode === 'dir';
  const opts = {
    title: isDir ? '选择要打开的文件夹' : '选择要打开的文件',
    defaultPath: resolveDialogStartDir(startDir),
    buttonLabel: isDir ? '选择文件夹' : '打开',
    properties: [isDir ? 'openDirectory' : 'openFile'],
    ...(isDir ? {} : { filters: formats.FILE_DIALOG_FILTERS }),
  };
  const r = await (mainWindow ? dialog.showOpenDialog(mainWindow, opts) : dialog.showOpenDialog(opts));
  if (!r || r.canceled || !r.filePaths?.length) return null;
  const chosen = r.filePaths[0];
  if (isDir) currentRoot = chosen;
  lastDialogDir = isDir ? chosen : (formats.dirOf(chosen) || path.dirname(chosen));
  return chosen;
}

/** 读取 Windows「文本大小」缩放比例（60s 缓存，避免每次 IPC 都派生 reg.exe） */
function readSystemTextScale() {
  if (process.platform !== 'win32') return Promise.resolve(1);
  if (textScaleCache.ts && Date.now() - textScaleCache.ts < TEXT_SCALE_TTL) return Promise.resolve(textScaleCache.val);
  return new Promise((resolve) => {
    cp.execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Accessibility', '/v', 'TextScaleFactor'],
      { encoding: 'utf8', windowsHide: true, timeout: 2000 },
      (err, stdout) => {
        let scale = 1;
        const m = !err && stdout && /TextScaleFactor\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(String(stdout));
        if (m) {
          const raw = parseInt(m[1], m[1].toLowerCase().startsWith('0x') ? 16 : 10);
          if (Number.isFinite(raw) && raw > 0) scale = Math.max(0.8, Math.min(2.25, Math.round(raw) / 100));
        }
        textScaleCache = { ts: Date.now(), val: scale };
        resolve(scale);
      }
    );
  });
}

function registerIpc() {
  ipcMain.handle('reader:pick-file', (_e, startDir) => pickDialog('file', startDir));
  ipcMain.handle('reader:pick-dir', (_e, startDir) => pickDialog('dir', startDir));
  ipcMain.handle('reader:system-text-scale', () => readSystemTextScale());
  ipcMain.handle('reader:set-current-root', (_e, dir) => {
    const d = String(dir || '').trim();
    if (d && d !== '__DRIVES__') { currentRoot = d; lastDialogDir = d; }
    return currentRoot;
  });
  ipcMain.handle('reader:initial-file', () => { const f = pendingOpenFile; pendingOpenFile = ''; return f || ''; });
  ipcMain.handle('reader:open-external', (_e, url) => {
    if (/^https?:\/\//i.test(String(url || ''))) shell.openExternal(url);
  });
  ipcMain.handle('reader:app-info', () => ({
    name: APP_NAME, version: app.getVersion(), electron: process.versions.electron, node: process.versions.node,
  }));
}

async function menuOpenFile() {
  if (!hasWin()) return;
  const file = await pickDialog('file', currentRoot || lastDialogDir || null);
  if (file) openFileInRenderer(file);
}

async function menuOpenFolder() {
  if (!hasWin()) return;
  const dir = await pickDialog('dir', currentRoot || lastDialogDir || null);
  if (dir && focusWindow()) mainWindow.webContents.send('reader:open-folder', dir);
}

function sendViewAction(action) {
  if (hasWin()) mainWindow.webContents.send('reader:view-action', String(action || ''));
}

/* ------------------------------------------------------------------ */
/* 轻量级更新检查（GitHub Releases API）                                 */
/* ------------------------------------------------------------------ */

function parseSemver(raw) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(raw || '').trim());
  if (!m) return null;
  return { nums: [parseInt(m[1], 10), parseInt(m[2] || '0', 10), parseInt(m[3] || '0', 10)], pre: m[4] ? m[4].split('.') : [] };
}

function compareSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  if (!pa.pre.length || !pb.pre.length) return pa.pre.length ? -1 : pb.pre.length ? 1 : 0;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const xa = pa.pre[i], xb = pb.pre[i];
    if (xa === xb) continue;
    const na = /^\d+$/.test(xa) ? Number(xa) : NaN, nb = /^\d+$/.test(xb) ? Number(xb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na > nb ? 1 : -1;
    if (!Number.isNaN(na) || !Number.isNaN(nb)) return !Number.isNaN(na) ? -1 : 1;
    return xa > xb ? 1 : -1;
  }
  return 0;
}

function sanitizeReleaseUrl(rawUrl) {
  const u = String(rawUrl || '').trim();
  return u.startsWith(RELEASES_ALLOWED_PREFIX) ? u : RELEASES_PAGE_URL;
}

function parseReleaseJson(raw) {
  let data;
  try { data = JSON.parse(raw); } catch (e) { throw new Error('解析发布信息失败: ' + e.message); }
  const tagName = String(data.tag_name || '').trim();
  if (!tagName) throw new Error('发布信息缺少版本号');
  return {
    tagName,
    version: tagName.replace(/^v/i, ''),
    name: String(data.name || tagName).trim(),
    htmlUrl: sanitizeReleaseUrl(data.html_url),
    notes: String(data.body || '').trim(),
  };
}

async function fetchLatestRelease(opts) {
  const o = opts || {};
  const targetUrl = o.url || RELEASES_API_URL;
  const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : 8000;
  const ver = String(o.currentVersion || app?.getVersion?.() || '0.0.0');
  const headers = { 'User-Agent': `${APP_NAME}/${ver}`, Accept: 'application/vnd.github+json' };

  if (typeof o.requestFn === 'function') {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => { if (!settled) { settled = true; err ? reject(err) : resolve(val); } };
      let req;
      try {
        req = o.requestFn(targetUrl, { headers, timeout: timeoutMs }, (res) => {
          const status = res.statusCode || 0, chunks = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total > RELEASE_MAX_BYTES) { res.destroy?.(); return done(new Error('响应体过大')); }
            chunks.push(c);
          });
          res.on('end', () => {
            if (status < 200 || status >= 300) return done(new Error('HTTP ' + status));
            try { done(null, parseReleaseJson(Buffer.concat(chunks).toString('utf8'))); }
            catch (e) { done(e); }
          });
          res.on('error', (err) => done(err));
        });
      } catch (e) { return done(e); }
      req?.on?.('timeout', () => { req.destroy?.(); done(new Error('连接超时')); });
      req?.on?.('error', (err) => done(err));
    });
  }

  let res;
  try { res = await fetch(targetUrl, { headers, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw e?.name === 'TimeoutError' || e?.name === 'AbortError' ? new Error('连接超时') : e; }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > RELEASE_MAX_BYTES) throw new Error('响应体过大');
  return parseReleaseJson(buf.toString('utf8'));
}

async function checkForUpdates(opts) {
  const o = opts || {};
  const currentVersion = String(o.currentVersion || app?.getVersion?.() || '0.0.0');
  const fetcher = typeof o.fetcher === 'function' ? o.fetcher : () => fetchLatestRelease({ currentVersion });
  const dlg = o.dialogApi || dialog;
  const shellApi = o.shellApi || shell;
  const win = o.win !== undefined ? o.win : mainWindow;

  try {
    const latest = await fetcher();
    const latestVersion = String(latest?.version || latest?.tagName || '').replace(/^v/i, '');
    const url = sanitizeReleaseUrl(latest?.htmlUrl);
    if (compareSemver(latestVersion, currentVersion) > 0) {
      const res = await showMsgBox({
        type: 'info', title: '检查更新', message: '发现新版本 v' + latestVersion,
        detail: `当前版本：v${currentVersion}\n最新版本：v${latestVersion}\n\n点击「前往下载」将在浏览器打开 GitHub Releases 页面。`,
        buttons: ['前往下载', '稍后'], defaultId: 0, cancelId: 1,
      }, dlg, win);
      if (res?.response === 0) shellApi?.openExternal?.(url);
      return { status: 'update-available', currentVersion, latestVersion, url };
    }
    await showMsgBox({
      type: 'info', title: '检查更新', message: '当前已是最新版本',
      detail: `当前版本：v${currentVersion}` + (latestVersion ? `\n最新发布：v${latestVersion}` : ''),
      buttons: ['好'],
    }, dlg, win);
    return { status: 'up-to-date', currentVersion, latestVersion, url };
  } catch (e) {
    const errMsg = String(e?.message || e || '网络请求失败');
    const res = await showMsgBox({
      type: 'warning', title: '检查更新', message: '暂时无法检查更新',
      detail: `原因：${errMsg}\n\n你也可以直接打开 GitHub Releases 页面手动查看最新版本。`,
      buttons: ['打开发布页', '关闭'], defaultId: 0, cancelId: 1,
    }, dlg, win);
    if (res?.response === 0) shellApi?.openExternal?.(RELEASES_PAGE_URL);
    return { status: 'error', currentVersion, error: errMsg, url: RELEASES_PAGE_URL };
  }
}

/* ------------------------------------------------------------------ */
/* 菜单与窗口                                                           */
/* ------------------------------------------------------------------ */

function buildMenu() {
  const allowDevtools = !app.isPackaged || process.env.READER_DEVTOOLS === '1';
  return Menu.buildFromTemplate([
    {
      label: '文件',
      submenu: [
        { label: '打开文件…', accelerator: 'CmdOrCtrl+O', click: menuOpenFile },
        { label: '打开文件夹…', accelerator: 'CmdOrCtrl+Shift+O', click: menuOpenFolder },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '增大字号（A+）', click: () => sendViewAction('font-inc') },
        { label: '减小字号（A-）', click: () => sendViewAction('font-dec') },
        { label: '切换阅读宽度', click: () => sendViewAction('toggle-width') },
        { label: '翻译设置…', click: () => sendViewAction('translate-settings') },
        { type: 'separator' },
        { label: '重新加载', accelerator: 'CmdOrCtrl+R', click: () => mainWindow?.reload() },
        { type: 'separator' },
        { label: '放大页面', role: 'zoomIn' },
        { label: '缩小页面', role: 'zoomOut' },
        { label: '实际大小', role: 'resetZoom' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
        ...(allowDevtools
          ? [{ type: 'separator' }, { label: '开发者工具', accelerator: 'F12', click: () => mainWindow?.webContents.toggleDevTools() }]
          : []),
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '打开交互式上手指南', click: () => sendViewAction('open-onboarding') },
        { type: 'separator' },
        { label: '检查更新…', click: () => { checkForUpdates(); } },
        { type: 'separator' },
        {
          label: '关于 ' + APP_TITLE,
          click: () => showMsgBox({
            type: 'info', title: '关于 ' + APP_TITLE, message: `${APP_TITLE} ${app.getVersion()}`,
            detail: '本地优先的多媒体文档与双语阅读工作台：Markdown / 代码 / PDF / Office 渲染，图片与视频真实显示。\n\n' +
              `Electron ${process.versions.electron} · Node ${process.versions.node}`,
            buttons: ['好'],
          }),
        },
      ],
    },
  ]);
}

function createWindow() {
  const winOpts = {
    width: 1440, height: 920, minWidth: 1040, minHeight: 640,
    title: APP_TITLE, backgroundColor: '#f6f7f9', show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  };
  if (process.platform !== 'darwin' && fs.existsSync(ICON_PATH)) winOpts.icon = ICON_PATH;
  mainWindow = new BrowserWindow(winOpts);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.on('did-start-loading', () => mainWindow?.setProgressBar(2, { mode: 'indeterminate' }));
  mainWindow.webContents.on('did-stop-loading', () => mainWindow?.setProgressBar(-1));
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    showMsgBox({
      type: 'error', title: APP_TITLE, message: '页面加载失败',
      detail: `${desc || '未知错误'}（${code}）\n${url}`,
      buttons: ['重试', '退出'], defaultId: 0, cancelId: 1,
    }).then((r) => (r.response === 0 ? mainWindow?.reload() : app.quit()));
  });

  const token = typeof server.getToken === 'function' ? server.getToken() : '';
  mainWindow.loadURL(baseUrl + (token ? '?token=' + encodeURIComponent(token) : ''));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(baseUrl)) {
      e.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

/* ------------------------------------------------------------------ */
/* 启动与密钥存储                                                        */
/* ------------------------------------------------------------------ */

function createElectronSecretStore(storageApi, platform) {
  const api = storageApi !== undefined ? storageApi : safeStorage;
  const plat = platform || process.platform;
  if (!api || typeof api.isEncryptionAvailable !== 'function') return null;
  const getBackend = () => {
    try { if (typeof api.getSelectedStorageBackend === 'function') return String(api.getSelectedStorageBackend() || ''); }
    catch (_) {}
    return plat === 'win32' ? 'dpapi' : plat === 'darwin' ? 'keychain' : '';
  };
  const isAvailable = () => {
    try { return Boolean(api.isEncryptionAvailable()) && getBackend() !== 'basic_text'; }
    catch (_) { return false; }
  };
  return {
    isAvailable,
    backend: getBackend,
    encrypt: (plain) => api.encryptString(String(plain)).toString('base64'),
    decrypt: (b64) => api.decryptString(Buffer.from(String(b64), 'base64')),
  };
}

function migrateUserData() {
  try {
    const newDir = app.getPath('userData');
    const oldDir = path.join(app.getPath('appData'), LEGACY_APP_NAME);
    if (!fs.existsSync(newDir) && fs.existsSync(oldDir)) fs.cpSync(oldDir, newDir, { recursive: true });
  } catch (_) {}
}

async function bootstrap() {
  migrateUserData();
  Menu.setApplicationMenu(buildMenu());
  registerIpc();
  let port;
  try {
    port = await server.start({ port: START_PORT, openBrowser: false, secretStore: createElectronSecretStore() });
  } catch (e) {
    dialog.showErrorBox(APP_TITLE, '本地服务启动失败：\n' + (e?.message || e));
    return app.quit();
  }
  baseUrl = `http://127.0.0.1:${port}/`;
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
}

if (app && typeof app.setName === 'function') {
  app.setName(APP_NAME);
  if (process.platform === 'win32') app.setAppUserModelId('com.folioprism.app');
  let childrenKilled = false;
  app.on('before-quit', () => {
    if (childrenKilled) return;
    childrenKilled = true;
    try { server.shutdown(); } catch (_) {}
  });
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    app.on('second-instance', (_e, argv, workingDirectory) => {
      const file = extractFileArg(argv, workingDirectory);
      if (file) return openFileInRenderer(file);
      focusWindow();
    });
    app.on('open-file', (e, filePath) => {
      e.preventDefault();
      if (filePath) openFileInRenderer(filePath);
    });
    app.whenReady().then(bootstrap);
    app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  }
}

module.exports = {
  extractFileArg,
  readSystemTextScale,
  createElectronSecretStore,
  compareSemver,
  sanitizeReleaseUrl,
  fetchLatestRelease,
  checkForUpdates,
};
