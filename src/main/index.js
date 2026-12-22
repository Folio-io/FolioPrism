'use strict';

/** FolioPrism（棱阅）Electron 主进程：本地 HTTP 服务、原生对话框、单实例、菜单与更新检查 */
const path = require('node:path');
const fs = require('node:fs');
const cp = require('node:child_process');
const electron = process.versions.electron ? require('electron') : null;
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, safeStorage } = typeof electron === 'object' && electron ? electron : {};
const server = require('../server');
const formats = require('../shared/formats');

const APP_NAME = 'FolioPrism', APP_TITLE = 'FolioPrism 棱阅', LEGACY_APP_NAME = '媒体阅读器', START_PORT = 7788;
const TITLEBAR_THEMES = {
  light: { color: '#ffffff', symbolColor: '#1f2330', height: 43 },
  dark: { color: '#1a1d28', symbolColor: '#e6e8f0', height: 43 },
};
const APP_ROOT = path.join(__dirname, '..', '..'), ICON_PATH = path.join(APP_ROOT, 'build', 'icon.ico');
const GITHUB_REPO = 'Folio-io/FolioPrism', TEXT_SCALE_TTL = 60_000, RELEASE_MAX_BYTES = 256 * 1024;
const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`, RELEASES_ALLOWED_PREFIX = `https://github.com/${GITHUB_REPO}/`;

let mainWindow = null, baseUrl = '', pendingOpenFile = extractFileArg(process.argv, process.cwd()), currentRoot = '', lastDialogDir = '';
let textScaleCache = { ts: 0, val: 1 };

const hasWin = () => Boolean(mainWindow && !mainWindow.isDestroyed());
const focusWindow = () => { if (!hasWin()) return false; if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); return true; };
const showMsgBox = (opts, dlg = dialog, win = mainWindow) => (!dlg?.showMessageBox ? Promise.resolve({ response: 1 }) : win ? dlg.showMessageBox(win, opts) : dlg.showMessageBox(opts));
const sendViewAction = (a) => { if (hasWin()) mainWindow.webContents.send('reader:view-action', String(a || '')); };

function extractFileArg(argv, cwd) {
  if (!Array.isArray(argv)) return '';
  const baseCwd = typeof cwd === 'string' && cwd ? cwd : process.cwd();
  const skipAbs = new Set([path.resolve(APP_ROOT), path.resolve(__dirname, 'index.js'), path.resolve(APP_ROOT, 'package.json')].map((p) => p.toLowerCase()));
  let afterDD = false;
  for (let i = 1; i < argv.length; i++) {
    let a = String(argv[i] || '').trim();
    if (!a) continue;
    if (!afterDD && a === '--') { afterDD = true; continue; }
    if (a.length >= 2 && a.startsWith('"') && a.endsWith('"')) a = a.slice(1, -1).trim();
    if (!a || (!afterDD && (a.startsWith('--') || a === '.' || a === '..'))) continue;
    let resolved; try { resolved = path.resolve(baseCwd, a); } catch (_) { continue; }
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

function resolveDialogStartDir(startDir) {
  for (const c of [startDir, currentRoot, lastDialogDir]) {
    const d = String(c || '').trim();
    if (d && d !== '__DRIVES__') try { if (fs.statSync(d).isDirectory()) return d; } catch (_) {}
  }
  try { return app ? app.getPath('documents') : process.cwd(); } catch (_) { return process.cwd(); }
}

async function pickDialog(mode, startDir) {
  const isDir = mode === 'dir';
  const opts = {
    title: isDir ? '选择要打开的文件夹' : '选择要打开的文件', defaultPath: resolveDialogStartDir(startDir),
    buttonLabel: isDir ? '选择文件夹' : '打开', properties: [isDir ? 'openDirectory' : 'openFile'],
    ...(isDir ? {} : { filters: formats.FILE_DIALOG_FILTERS }),
  };
  const r = await (mainWindow ? dialog.showOpenDialog(mainWindow, opts) : dialog.showOpenDialog(opts));
  if (!r || r.canceled || !r.filePaths?.length) return null;
  const chosen = r.filePaths[0];
  if (isDir) currentRoot = chosen;
  lastDialogDir = isDir ? chosen : (formats.dirOf(chosen) || path.dirname(chosen));
  return chosen;
}

function readSystemTextScale() {
  if (process.platform !== 'win32') return Promise.resolve(1);
  if (textScaleCache.ts && Date.now() - textScaleCache.ts < TEXT_SCALE_TTL) return Promise.resolve(textScaleCache.val);
  return new Promise((resolve) => {
    cp.execFile('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Accessibility', '/v', 'TextScaleFactor'], { encoding: 'utf8', windowsHide: true, timeout: 2000 }, (err, stdout) => {
      let scale = 1;
      const m = !err && stdout && /TextScaleFactor\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(String(stdout));
      if (m) {
        const raw = parseInt(m[1], m[1].toLowerCase().startsWith('0x') ? 16 : 10);
        if (Number.isFinite(raw) && raw > 0) scale = Math.max(0.8, Math.min(2.25, Math.round(raw) / 100));
      }
      textScaleCache = { ts: Date.now(), val: scale };
      resolve(scale);
    });
  });
}

async function exportCurrentWindowPdf(opts = {}, deps = {}) {
  const win = deps.win !== undefined ? deps.win : mainWindow;
  const dlg = deps.dialogApi || dialog;
  const fsp = deps.fsPromises || fs.promises;
  if (!win || win.isDestroyed?.() || !win.webContents || typeof win.webContents.printToPDF !== 'function') {
    return { ok: false, error: '当前窗口不可用于导出 PDF' };
  }
  const rawName = String(opts?.defaultName || 'FolioPrism-双语.pdf').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').trim() || 'FolioPrism-双语.pdf';
  const cleanName = /\.pdf$/i.test(rawName) ? rawName : rawName + '.pdf';
  const startDir = resolveDialogStartDir(opts?.startDir || '');
  const saveOpts = {
    title: '导出双语 PDF',
    defaultPath: path.join(startDir, cleanName),
    buttonLabel: '导出',
    filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
  };
  const chosen = await (dlg.showSaveDialog ? (win ? dlg.showSaveDialog(win, saveOpts) : dlg.showSaveDialog(saveOpts)) : { canceled: true });
  if (!chosen || chosen.canceled || !chosen.filePath) return { ok: false, canceled: true };
  const targetPath = /\.pdf$/i.test(chosen.filePath) ? chosen.filePath : chosen.filePath + '.pdf';
  const pdfBuf = await win.webContents.printToPDF({
    printBackground: true,
    preferCSSPageSize: true,
    landscape: Boolean(opts?.landscape),
    margins: { top: 0, bottom: 0, left: 0, right: 0 },
  });
  if (!pdfBuf || !pdfBuf.length) return { ok: false, error: '生成的 PDF 数据为空' };
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tmpPath, pdfBuf);
    await fsp.rename(tmpPath, targetPath);
  } catch (err) {
    try { await fsp.unlink(tmpPath); } catch (_) {}
    throw err;
  }
  lastDialogDir = path.dirname(targetPath);
  return { ok: true, path: targetPath, bytes: pdfBuf.length };
}

function registerIpc() {
  ipcMain.handle('reader:pick-file', (_e, d) => pickDialog('file', d));
  ipcMain.handle('reader:pick-dir', (_e, d) => pickDialog('dir', d));
  ipcMain.handle('reader:export-pdf', (_e, opts) => exportCurrentWindowPdf(opts));
  ipcMain.handle('reader:system-text-scale', () => readSystemTextScale());
  ipcMain.handle('reader:set-current-root', (_e, dir) => { const d = String(dir || '').trim(); if (d && d !== '__DRIVES__') currentRoot = lastDialogDir = d; return currentRoot; });
  ipcMain.handle('reader:initial-file', () => { const f = pendingOpenFile; pendingOpenFile = ''; return f || ''; });
  ipcMain.handle('reader:open-external', (_e, url) => { if (/^https?:\/\//i.test(String(url || ''))) shell.openExternal(url); });
  ipcMain.handle('reader:app-info', () => ({ name: APP_NAME, version: app.getVersion(), electron: process.versions.electron, node: process.versions.node }));
  ipcMain.handle('reader:popup-app-menu', () => {
    if (!hasWin()) return false;
    Menu.getApplicationMenu()?.popup({ window: mainWindow });
    return true;
  });
  ipcMain.handle('reader:set-titlebar-theme', (_e, theme) => {
    if (!hasWin()) return false;
    const key = theme === 'dark' ? 'dark' : 'light';
    if (process.platform !== 'darwin' && typeof mainWindow.setTitleBarOverlay === 'function') {
      try { mainWindow.setTitleBarOverlay({ ...TITLEBAR_THEMES[key] }); } catch (_) {}
    }
    return true;
  });
}

function parseSemver(raw) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(raw || '').trim());
  return m ? { nums: [parseInt(m[1], 10), parseInt(m[2] || '0', 10), parseInt(m[3] || '0', 10)], pre: m[4] ? m[4].split('.') : [] } : null;
}

function compareSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  if (!pa.pre.length || !pb.pre.length) return pa.pre.length ? -1 : pb.pre.length ? 1 : 0;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    if (i >= pa.pre.length) return -1; if (i >= pb.pre.length) return 1;
    const xa = pa.pre[i], xb = pb.pre[i]; if (xa === xb) continue;
    const na = /^\d+$/.test(xa) ? Number(xa) : NaN, nb = /^\d+$/.test(xb) ? Number(xb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na > nb ? 1 : -1;
    if (!Number.isNaN(na) || !Number.isNaN(nb)) return !Number.isNaN(na) ? -1 : 1;
    return xa > xb ? 1 : -1;
  }
  return 0;
}

const sanitizeReleaseUrl = (u) => { const s = String(u || '').trim(); return s.startsWith(RELEASES_ALLOWED_PREFIX) ? s : RELEASES_PAGE_URL; };

function parseReleaseJson(raw) {
  let d; try { d = JSON.parse(raw); } catch (e) { throw new Error('解析发布信息失败: ' + e.message); }
  const tagName = String(d.tag_name || '').trim();
  if (!tagName) throw new Error('发布信息缺少版本号');
  return { tagName, version: tagName.replace(/^v/i, ''), name: String(d.name || tagName).trim(), htmlUrl: sanitizeReleaseUrl(d.html_url), notes: String(d.body || '').trim() };
}

async function fetchLatestRelease(opts = {}) {
  const targetUrl = opts.url || RELEASES_API_URL, timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 8000;
  const headers = { 'User-Agent': `${APP_NAME}/${String(opts.currentVersion || app?.getVersion?.() || '0.0.0')}`, Accept: 'application/vnd.github+json' };
  if (typeof opts.requestFn === 'function') {
    return new Promise((resolve, reject) => {
      let settled = false, req;
      const done = (err, val) => { if (!settled) { settled = true; err ? reject(err) : resolve(val); } };
      try {
        req = opts.requestFn(targetUrl, { headers, timeout: timeoutMs }, (res) => {
          const status = res.statusCode || 0, chunks = []; let total = 0;
          res.on('data', (c) => { total += c.length; if (total > RELEASE_MAX_BYTES) { res.destroy?.(); return done(new Error('响应体过大')); } chunks.push(c); });
          res.on('end', () => {
            if (status < 200 || status >= 300) return done(new Error('HTTP ' + status));
            try { done(null, parseReleaseJson(Buffer.concat(chunks).toString('utf8'))); } catch (e) { done(e); }
          });
          res.on('error', done);
        });
      } catch (e) { return done(e); }
      req?.on?.('timeout', () => { req.destroy?.(); done(new Error('连接超时')); });
      req?.on?.('error', done);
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

async function checkForUpdates(opts = {}) {
  const currentVersion = String(opts.currentVersion || app?.getVersion?.() || '0.0.0');
  const fetcher = typeof opts.fetcher === 'function' ? opts.fetcher : () => fetchLatestRelease({ currentVersion });
  const dlg = opts.dialogApi || dialog, shellApi = opts.shellApi || shell, win = opts.win !== undefined ? opts.win : mainWindow;
  try {
    const latest = await fetcher(), latestVersion = String(latest?.version || latest?.tagName || '').replace(/^v/i, ''), url = sanitizeReleaseUrl(latest?.htmlUrl);
    if (compareSemver(latestVersion, currentVersion) > 0) {
      const res = await showMsgBox({ type: 'info', title: '检查更新', message: '发现新版本 v' + latestVersion, detail: `当前版本：v${currentVersion}\n最新版本：v${latestVersion}\n\n点击「前往下载」将在浏览器打开 GitHub Releases 页面。`, buttons: ['前往下载', '稍后'], defaultId: 0, cancelId: 1 }, dlg, win);
      if (res?.response === 0) shellApi?.openExternal?.(url);
      return { status: 'update-available', currentVersion, latestVersion, url };
    }
    await showMsgBox({ type: 'info', title: '检查更新', message: '当前已是最新版本', detail: `当前版本：v${currentVersion}${latestVersion ? `\n最新发布：v${latestVersion}` : ''}`, buttons: ['好'] }, dlg, win);
    return { status: 'up-to-date', currentVersion, latestVersion, url };
  } catch (e) {
    const errMsg = String(e?.message || e || '网络请求失败');
    const res = await showMsgBox({ type: 'warning', title: '检查更新', message: '暂时无法检查更新', detail: `原因：${errMsg}\n\n你也可以直接打开 GitHub Releases 页面手动查看最新版本。`, buttons: ['打开发布页', '关闭'], defaultId: 0, cancelId: 1 }, dlg, win);
    if (res?.response === 0) shellApi?.openExternal?.(RELEASES_PAGE_URL);
    return { status: 'error', currentVersion, error: errMsg, url: RELEASES_PAGE_URL };
  }
}

function buildMenu() {
  const allowDevtools = !app.isPackaged || process.env.READER_DEVTOOLS === '1';
  const menuOpenFile = async () => { if (!hasWin()) return; const f = await pickDialog('file', currentRoot || lastDialogDir || null); if (f) openFileInRenderer(f); };
  const menuOpenFolder = async () => { if (!hasWin()) return; const d = await pickDialog('dir', currentRoot || lastDialogDir || null); if (d && focusWindow()) mainWindow.webContents.send('reader:open-folder', d); };
  return Menu.buildFromTemplate([
    { label: '文件', submenu: [{ label: '打开文件…', accelerator: 'CmdOrCtrl+O', click: menuOpenFile }, { label: '打开文件夹…', accelerator: 'CmdOrCtrl+Shift+O', click: menuOpenFolder }, { type: 'separator' }, { label: '退出', role: 'quit' }] },
    { label: '视图', submenu: [
      { label: '增大字号（A+）', click: () => sendViewAction('font-inc') }, { label: '减小字号（A-）', click: () => sendViewAction('font-dec') },
      { label: '切换阅读宽度', click: () => sendViewAction('toggle-width') }, { label: '翻译设置…', click: () => sendViewAction('translate-settings') },
      { type: 'separator' }, { label: '重新加载', accelerator: 'CmdOrCtrl+R', click: () => mainWindow?.reload() },
      { type: 'separator' }, { label: '放大页面', role: 'zoomIn' }, { label: '缩小页面', role: 'zoomOut' }, { label: '实际大小', role: 'resetZoom' },
      { type: 'separator' }, { label: '全屏', role: 'togglefullscreen' },
      ...(allowDevtools ? [{ type: 'separator' }, { label: '开发者工具', accelerator: 'F12', click: () => mainWindow?.webContents.toggleDevTools() }] : []),
    ] },
    { label: '帮助', submenu: [
      { label: '打开交互式上手指南', click: () => sendViewAction('open-onboarding') }, { type: 'separator' },
      { label: '检查更新…', click: () => { checkForUpdates(); } }, { type: 'separator' },
      { label: '关于 ' + APP_TITLE, click: () => showMsgBox({ type: 'info', title: '关于 ' + APP_TITLE, message: `${APP_TITLE} ${app.getVersion()}`, detail: `本地优先的多媒体文档与双语阅读工作台：Markdown / 代码 / PDF / Office 渲染，图片与视频真实显示。\n\nElectron ${process.versions.electron} · Node ${process.versions.node}`, buttons: ['好'] }) },
    ] },
  ]);
}

function createWindow() {
  const winOpts = {
    width: 1440, height: 920, minWidth: 1040, minHeight: 640, title: APP_TITLE, backgroundColor: '#f6f7f9', show: false,
    webPreferences: { preload: path.join(__dirname, '..', 'preload', 'index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  };
  if (process.platform === 'darwin') {
    winOpts.titleBarStyle = 'hiddenInset';
  } else {
    winOpts.titleBarStyle = 'hidden';
    winOpts.titleBarOverlay = { ...TITLEBAR_THEMES.light };
    winOpts.autoHideMenuBar = true;
    if (fs.existsSync(ICON_PATH)) winOpts.icon = ICON_PATH;
  }
  mainWindow = new BrowserWindow(winOpts);
  if (process.platform !== 'darwin') mainWindow.setMenuBarVisibility?.(false);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.on('did-start-loading', () => mainWindow?.setProgressBar(2, { mode: 'indeterminate' }));
  mainWindow.webContents.on('did-stop-loading', () => mainWindow?.setProgressBar(-1));
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    showMsgBox({ type: 'error', title: APP_TITLE, message: '页面加载失败', detail: `${desc || '未知错误'}（${code}）\n${url}`, buttons: ['重试', '退出'], defaultId: 0, cancelId: 1 })
      .then((r) => (r.response === 0 ? mainWindow?.reload() : app.quit()));
  });
  const token = typeof server.getToken === 'function' ? server.getToken() : '';
  mainWindow.loadURL(baseUrl + (token ? '?token=' + encodeURIComponent(token) : ''));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  mainWindow.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(baseUrl)) { e.preventDefault(); if (/^https?:\/\//i.test(url)) shell.openExternal(url); } });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function createElectronSecretStore(storageApi, platform) {
  const api = storageApi !== undefined ? storageApi : safeStorage, plat = platform || process.platform;
  if (!api || typeof api.isEncryptionAvailable !== 'function') return null;
  const backend = () => {
    try { if (typeof api.getSelectedStorageBackend === 'function') return String(api.getSelectedStorageBackend() || ''); } catch (_) {}
    return plat === 'win32' ? 'dpapi' : plat === 'darwin' ? 'keychain' : '';
  };
  return {
    isAvailable: () => { try { return Boolean(api.isEncryptionAvailable()) && backend() !== 'basic_text'; } catch (_) { return false; } },
    backend,
    encrypt: (plain) => api.encryptString(String(plain)).toString('base64'),
    decrypt: (b64) => api.decryptString(Buffer.from(String(b64), 'base64')),
  };
}

async function bootstrap() {
  try { const nDir = app.getPath('userData'), oDir = path.join(app.getPath('appData'), LEGACY_APP_NAME); if (!fs.existsSync(nDir) && fs.existsSync(oDir)) fs.cpSync(oDir, nDir, { recursive: true }); } catch (_) {}
  Menu.setApplicationMenu(buildMenu()); registerIpc();
  let port;
  try { port = await server.start({ port: START_PORT, openBrowser: false, secretStore: createElectronSecretStore() }); }
  catch (e) { dialog.showErrorBox(APP_TITLE, '本地服务启动失败：\n' + (e?.message || e)); return app.quit(); }
  baseUrl = `http://127.0.0.1:${port}/`;
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
}

if (app && typeof app.setName === 'function') {
  app.setName(APP_NAME);
  if (process.platform === 'win32') app.setAppUserModelId('com.folioprism.app');
  let childrenKilled = false;
  app.on('before-quit', () => { if (!childrenKilled) { childrenKilled = true; try { server.shutdown(); } catch (_) {} } });
  if (!app.requestSingleInstanceLock()) app.quit();
  else {
    app.on('second-instance', (_e, argv, cwd) => { const f = extractFileArg(argv, cwd); f ? openFileInRenderer(f) : focusWindow(); });
    app.on('open-file', (e, fp) => { e.preventDefault(); if (fp) openFileInRenderer(fp); });
    app.whenReady().then(bootstrap);
    app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  }
}

module.exports = { extractFileArg, readSystemTextScale, createElectronSecretStore, compareSemver, sanitizeReleaseUrl, fetchLatestRelease, checkForUpdates, exportCurrentWindowPdf };
