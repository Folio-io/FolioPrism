'use strict';

/**
 * FolioPrism（棱阅）—— Electron 主进程
 *
 * 职责：
 *   1. 在本机起一个 node:http 服务（server.js），窗口指向 http://127.0.0.1:<port>
 *   2. 提供原生文件夹选择对话框（主进程前台调用，不受 Windows 前台锁定影响）
 *   3. 单实例、外链交给系统浏览器、窗口菜单
 */

const path = require('node:path');
const fs = require('node:fs');
const cp = require('node:child_process');
const https = require('node:https');
const electron = process.versions.electron ? require('electron') : null;
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, safeStorage } =
  typeof electron === 'object' && electron ? electron : {};

const server = require('../server');
const formats = require('../shared/formats');

// 产品名用英文，进程名 / exe 名 / 安装目录都用它；界面上再带中文名「棱阅」
const APP_NAME = 'FolioPrism';
const APP_TITLE = 'FolioPrism 棱阅';
const LEGACY_APP_NAME = '媒体阅读器';
// 仓库根目录（开发时是工作区根，打包后是 app.asar 根）
const APP_ROOT = path.join(__dirname, '..', '..');
const ICON_PATH = path.join(APP_ROOT, 'build', 'icon.ico');
const START_PORT = 7788;
const GITHUB_REPO = 'Folio-io/FolioPrism';
const RELEASES_API_URL = 'https://api.github.com/repos/' + GITHUB_REPO + '/releases/latest';
const RELEASES_PAGE_URL = 'https://github.com/' + GITHUB_REPO + '/releases';
const RELEASES_ALLOWED_PREFIX = 'https://github.com/' + GITHUB_REPO + '/';

let mainWindow = null;
let baseUrl = '';

/**
 * 命令行里带的文件路径。
 *
 * Windows 的「双击打开」「打开方式 → FolioPrism」都是把文件路径作为
 * argv 传给 exe 的。以前这里完全不看 argv，所以双击 docx 只会把已经
 * 开着的窗口拉到前台、或者恢复上次读的文件，新文件永远打不开。
 */
let pendingOpenFile = extractFileArg(process.argv, process.cwd());
/** 当前渲染进程正在浏览的根目录，保证对话框起始路径与侧栏同步 */
let currentRoot = '';
/** 最近一次打开文件/文件夹的位置，下次弹框从这里接着选 */
let lastDialogDir = '';

function extractFileArg(argv, cwd) {
  if (!Array.isArray(argv)) return '';
  const baseCwd = cwd && typeof cwd === 'string' ? cwd : process.cwd();
  const appDir = path.resolve(APP_ROOT).toLowerCase();
  const mainScript = path.resolve(__dirname, 'index.js').toLowerCase();
  const pkgJson = path.resolve(APP_ROOT, 'package.json').toLowerCase();
  let afterDoubleDash = false;

  for (let i = 1; i < argv.length; i++) {
    let a = String(argv[i] || '').trim();
    if (!a) continue;
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true;
      continue;
    }
    // 剥离外层多余引号
    if (a.length >= 2 && a.startsWith('"') && a.endsWith('"')) {
      a = a.slice(1, -1).trim();
    }
    if (!a) continue;
    if (!afterDoubleDash) {
      // 跳过明确的双横线开关（如 --remote-debugging-port=...、--user-data-dir=...）
      if (a.startsWith('--')) continue;
      // 开发模式 `electron .`：argv[1] 是应用目录本身，不是用户文件
      if (a === '.' || a === '..') continue;
    }

    let resolved = '';
    try {
      resolved = path.resolve(baseCwd, a);
    } catch (_) {
      continue;
    }
    const lowerResolved = resolved.toLowerCase();
    if (
      lowerResolved === appDir ||
      lowerResolved === mainScript ||
      lowerResolved === pkgJson
    ) {
      continue;
    }
    // 单横线参数若不是实际存在的文件则视为开关跳过；若是真实文件（如 -notes.txt）则放行
    try {
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch (_) {
      /* 不是已存在的文件就跳过 */
    }
  }
  return '';
}

/** 把文件交给渲染进程打开；窗口还没建好时先记下来 */
function openFileInRenderer(filePath) {
  if (!filePath) return;
  lastDialogDir = formats.dirOf(filePath) || path.dirname(filePath);
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingOpenFile = filePath;
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  mainWindow.webContents.send('reader:open-file', filePath);
}

/* ------------------------------------------------------------------ */
/* 原生对话框 / IPC                                                     */
/* ------------------------------------------------------------------ */

function resolveDialogStartDir(startDir) {
  const candidates = [startDir, currentRoot, lastDialogDir];
  for (const c of candidates) {
    const dir = String(c || '').trim();
    if (!dir || dir === '__DRIVES__') continue;
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch (_) {
      /* ignore */
    }
  }
  try {
    return app ? app.getPath('documents') : process.cwd();
  } catch (_) {
    return process.cwd();
  }
}

/** 选单个文件（菜单「打开文件…」）。筛选器与渲染器格式表完全同步 */
async function pickFile(startDir) {
  const defaultPath = resolveDialogStartDir(startDir);

  const opts = {
    title: '选择要打开的文件',
    defaultPath,
    buttonLabel: '打开',
    properties: ['openFile'],
    filters: formats.FILE_DIALOG_FILTERS,
  };
  const r = mainWindow
    ? await dialog.showOpenDialog(mainWindow, opts)
    : await dialog.showOpenDialog(opts);

  if (r.canceled || !r.filePaths.length) return null;
  const chosen = r.filePaths[0];
  lastDialogDir = formats.dirOf(chosen) || path.dirname(chosen);
  return chosen;
}

/** 选单个文件夹（菜单「打开文件夹…」与工作区添加） */
async function pickDirectory(startDir) {
  const defaultPath = resolveDialogStartDir(startDir);
  const opts = {
    title: '选择要打开的文件夹',
    defaultPath,
    buttonLabel: '选择文件夹',
    properties: ['openDirectory'],
  };
  const r = mainWindow
    ? await dialog.showOpenDialog(mainWindow, opts)
    : await dialog.showOpenDialog(opts);

  if (!r || r.canceled || !r.filePaths || !r.filePaths.length) return null;
  const chosen = r.filePaths[0];
  currentRoot = chosen;
  lastDialogDir = chosen;
  return chosen;
}

/** 读取 Windows「文本大小」辅助功能缩放比例（100% -> 1.0），非 Windows 或读取失败回退 1 */
function readSystemTextScale() {
  if (process.platform !== 'win32') return Promise.resolve(1);
  return new Promise((resolve) => {
    cp.execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Accessibility', '/v', 'TextScaleFactor'],
      { encoding: 'utf8', windowsHide: true, timeout: 2000 },
      (err, stdout) => {
        if (err || !stdout) return resolve(1);
        const m = /TextScaleFactor\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(String(stdout));
        if (!m) return resolve(1);
        const raw = m[1].toLowerCase().startsWith('0x')
          ? parseInt(m[1], 16)
          : parseInt(m[1], 10);
        if (!Number.isFinite(raw) || raw <= 0) return resolve(1);
        const scale = Math.max(0.8, Math.min(2.25, Math.round(raw) / 100));
        resolve(scale);
      }
    );
  });
}

function registerIpc() {
  ipcMain.handle('reader:pick-file', (_e, startDir) => pickFile(startDir));
  ipcMain.handle('reader:pick-dir', (_e, startDir) => pickDirectory(startDir));
  ipcMain.handle('reader:system-text-scale', () => readSystemTextScale());
  ipcMain.handle('reader:set-current-root', (_e, dir) => {
    const d = String(dir || '').trim();
    if (d && d !== '__DRIVES__') {
      currentRoot = d;
      lastDialogDir = d;
    }
    return currentRoot;
  });

  // 启动参数里的文件只交付一次：刷新页面时不该又被拉回去
  ipcMain.handle('reader:initial-file', () => {
    const f = pendingOpenFile;
    pendingOpenFile = '';
    return f || '';
  });

  ipcMain.handle('reader:open-external', (_e, url) => {
    if (/^https?:\/\//i.test(String(url || ''))) shell.openExternal(url);
  });

  ipcMain.handle('reader:app-info', () => ({
    name: APP_NAME,
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
  }));
}

/** 菜单里点「打开文件」：选完直接把文件推给渲染进程 */
async function menuOpenFile() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const file = await pickFile(currentRoot || lastDialogDir || null);
  if (!file) return;
  openFileInRenderer(file);
}

/** 菜单里点「打开文件夹…」：选完把目录路径推给渲染进程 */
async function menuOpenFolder() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const dir = await pickDirectory(currentRoot || lastDialogDir || null);
  if (!dir || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  mainWindow.webContents.send('reader:open-folder', dir);
}

/** 把「视图」菜单里的阅读控制动作转发给渲染进程 */
function sendViewAction(action) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('reader:view-action', String(action || ''));
}

/* ------------------------------------------------------------------ */
/* 轻量级更新检查（GitHub Releases API）                                 */
/* ------------------------------------------------------------------ */

function parseSemver(raw) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(
    String(raw || '').trim()
  );
  if (!m) return null;
  return {
    major: parseInt(m[1], 10),
    minor: parseInt(m[2] || '0', 10),
    patch: parseInt(m[3] || '0', 10),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** 比较两个语义版本号，返回 -1 / 0 / 1 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const xa = pa.pre[i];
    const xb = pb.pre[i];
    if (xa === xb) continue;
    const na = /^\d+$/.test(xa) ? Number(xa) : NaN;
    const nb = /^\d+$/.test(xb) ? Number(xb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na > nb ? 1 : -1;
    if (!Number.isNaN(na)) return -1;
    if (!Number.isNaN(nb)) return 1;
    return xa > xb ? 1 : -1;
  }
  return 0;
}

/** 只放行本仓库 GitHub 页面链接，防止外部响应注入任意跳转地址 */
function sanitizeReleaseUrl(rawUrl) {
  const u = String(rawUrl || '').trim();
  if (u.startsWith(RELEASES_ALLOWED_PREFIX)) return u;
  return RELEASES_PAGE_URL;
}

/** 请求 GitHub Releases API 获取最新正式版本元数据 */
function fetchLatestRelease(opts) {
  const o = opts || {};
  const targetUrl = o.url || RELEASES_API_URL;
  const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : 8000;
  const reqFn = typeof o.requestFn === 'function' ? o.requestFn : https.get;
  const ver = String(o.currentVersion || (app && typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0'));

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    let req;
    try {
      req = reqFn(
        targetUrl,
        {
          headers: {
            'User-Agent': APP_NAME + '/' + ver,
            Accept: 'application/vnd.github+json',
          },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode || 0;
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > 256 * 1024) {
              res.destroy();
              done(new Error('响应体过大'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (status < 200 || status >= 300) {
              done(new Error('HTTP ' + status));
              return;
            }
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const tagName = String(data.tag_name || '').trim();
              if (!tagName) {
                done(new Error('发布信息缺少版本号'));
                return;
              }
              resolve &&
                done(null, {
                  tagName,
                  version: tagName.replace(/^v/i, ''),
                  name: String(data.name || tagName).trim(),
                  htmlUrl: sanitizeReleaseUrl(data.html_url),
                  notes: String(data.body || '').trim(),
                });
            } catch (e) {
              done(new Error('解析发布信息失败: ' + e.message));
            }
          });
          res.on('error', (err) => done(err));
        }
      );
    } catch (e) {
      done(e);
      return;
    }

    if (req && typeof req.on === 'function') {
      req.on('timeout', () => {
        if (typeof req.destroy === 'function') req.destroy();
        done(new Error('连接超时'));
      });
      req.on('error', (err) => done(err));
    }
  });
}

/** 菜单「帮助 → 检查更新…」：比对当前版本与 GitHub 最新 Release 并提示用户 */
async function checkForUpdates(opts) {
  const o = opts || {};
  const currentVersion = String(
    o.currentVersion || (app && typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0')
  );
  const fetcher = typeof o.fetcher === 'function' ? o.fetcher : () => fetchLatestRelease({ currentVersion });
  const dialogApi = o.dialogApi || dialog;
  const shellApi = o.shellApi || shell;
  const win = o.win !== undefined ? o.win : mainWindow;

  const showBox = (boxOpts) => {
    if (!dialogApi || typeof dialogApi.showMessageBox !== 'function') {
      return Promise.resolve({ response: 1 });
    }
    return win ? dialogApi.showMessageBox(win, boxOpts) : dialogApi.showMessageBox(boxOpts);
  };

  try {
    const latest = await fetcher();
    const latestVersion = String((latest && (latest.version || latest.tagName)) || '').replace(/^v/i, '');
    const url = sanitizeReleaseUrl(latest && latest.htmlUrl);
    if (compareSemver(latestVersion, currentVersion) > 0) {
      const res = await showBox({
        type: 'info',
        title: '检查更新',
        message: '发现新版本 v' + latestVersion,
        detail:
          '当前版本：v' +
          currentVersion +
          '\n最新版本：v' +
          latestVersion +
          '\n\n点击「前往下载」将在浏览器打开 GitHub Releases 页面。',
        buttons: ['前往下载', '稍后'],
        defaultId: 0,
        cancelId: 1,
      });
      if (res && res.response === 0 && shellApi && typeof shellApi.openExternal === 'function') {
        shellApi.openExternal(url);
      }
      return { status: 'update-available', currentVersion, latestVersion, url };
    }

    await showBox({
      type: 'info',
      title: '检查更新',
      message: '当前已是最新版本',
      detail: '当前版本：v' + currentVersion + (latestVersion ? '\n最新发布：v' + latestVersion : ''),
      buttons: ['好'],
    });
    return { status: 'up-to-date', currentVersion, latestVersion, url };
  } catch (e) {
    const errMsg = String((e && e.message) || e || '网络请求失败');
    const res = await showBox({
      type: 'warning',
      title: '检查更新',
      message: '暂时无法检查更新',
      detail: '原因：' + errMsg + '\n\n你也可以直接打开 GitHub Releases 页面手动查看最新版本。',
      buttons: ['打开发布页', '关闭'],
      defaultId: 0,
      cancelId: 1,
    });
    if (res && res.response === 0 && shellApi && typeof shellApi.openExternal === 'function') {
      shellApi.openExternal(RELEASES_PAGE_URL);
    }
    return { status: 'error', currentVersion, error: errMsg, url: RELEASES_PAGE_URL };
  }
}

/* ------------------------------------------------------------------ */
/* 菜单                                                                */
/* ------------------------------------------------------------------ */

function buildMenu() {
  const devtools = [
    { label: '开发者工具', accelerator: 'F12', click: () => mainWindow && mainWindow.webContents.toggleDevTools() },
  ];
  // 打包后的正式版不给用户留调试入口；排查问题时可用 READER_DEVTOOLS=1 打开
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
        { label: '重新加载', accelerator: 'CmdOrCtrl+R', click: () => mainWindow && mainWindow.reload() },
        { type: 'separator' },
        { label: '放大页面', role: 'zoomIn' },
        { label: '缩小页面', role: 'zoomOut' },
        { label: '实际大小', role: 'resetZoom' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
        ...(allowDevtools ? [{ type: 'separator' }, ...devtools] : []),
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '打开交互式上手指南',
          click: () => sendViewAction('open-onboarding'),
        },
        { type: 'separator' },
        {
          label: '检查更新…',
          click: () => {
            checkForUpdates();
          },
        },
        { type: 'separator' },
        {
          label: '关于 ' + APP_TITLE,
          click: () => {
            const opts = {
              type: 'info',
              title: '关于 ' + APP_TITLE,
              message: APP_TITLE + ' ' + app.getVersion(),
              detail:
                '本地优先的多媒体文档与双语阅读工作台：Markdown / 代码 / PDF / Office 渲染，图片与视频真实显示。\n\n' +
                'Electron ' + process.versions.electron + ' · Node ' + process.versions.node,
              buttons: ['好'],
            };
            if (mainWindow) dialog.showMessageBox(mainWindow, opts);
            else dialog.showMessageBox(opts);
          },
        },
      ],
    },
  ]);
}

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

function createWindow() {
  const winOpts = {
    width: 1440,
    height: 920,
    minWidth: 1040,
    minHeight: 640,
    title: APP_TITLE,
    backgroundColor: '#f6f7f9',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  };
  if (process.platform !== 'darwin' && fs.existsSync(ICON_PATH)) {
    winOpts.icon = ICON_PATH;
  }
  mainWindow = new BrowserWindow(winOpts);

  mainWindow.once('ready-to-show', () => mainWindow.show());

  // 进度条：页面加载期间在任务栏显示，加载完清掉
  mainWindow.webContents.on('did-start-loading', () => {
    if (mainWindow) mainWindow.setProgressBar(2, { mode: 'indeterminate' });
  });
  mainWindow.webContents.on('did-stop-loading', () => {
    if (mainWindow) mainWindow.setProgressBar(-1);
  });

  // 本地服务没起来 / 页面被导航到坏地址时，不要只留一个空白窗口
  mainWindow.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ERR_ABORTED */) return;
    const opts = {
      type: 'error',
      title: APP_TITLE,
      message: '页面加载失败',
      detail: (desc || '未知错误') + '（' + code + '）\n' + url,
      buttons: ['重试', '退出'],
      defaultId: 0,
      cancelId: 1,
    };
    const p = mainWindow
      ? dialog.showMessageBox(mainWindow, opts)
      : dialog.showMessageBox(opts);
    p.then((r) => {
      if (r.response === 0) {
        if (mainWindow) mainWindow.reload();
      } else {
        app.quit();
      }
    });
  });

  // 首次加载带上本机访问令牌；服务端会把它换成 HttpOnly Cookie，
  // 之后页面内的 fetch / 图片 / 音频 / PDF 子资源都不用再拼令牌
  const token = typeof server.getToken === 'function' ? server.getToken() : '';
  mainWindow.loadURL(baseUrl + (token ? '?token=' + encodeURIComponent(token) : ''));

  // 外链（含文中的 B 站 / YouTube 链接）交给系统浏览器，别在阅读器窗口里乱跳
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

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

/**
 * 封装 Electron safeStorage 为与主进程解耦的密钥存储适配器。
 *
 * 必须在 app.whenReady() 之后调用；Linux 无系统密钥环回退到 basic_text 时
 * 不视为真实加密后端（其底层为硬编码口令），自动降级。
 */
function createElectronSecretStore(storageApi, platform) {
  const api = storageApi !== undefined ? storageApi : safeStorage;
  const plat = platform || process.platform;
  if (!api || typeof api.isEncryptionAvailable !== 'function') return null;

  const getBackend = () => {
    try {
      if (typeof api.getSelectedStorageBackend === 'function') {
        return String(api.getSelectedStorageBackend() || '');
      }
    } catch (_) {
      /* ignore */
    }
    if (plat === 'win32') return 'dpapi';
    if (plat === 'darwin') return 'keychain';
    return '';
  };

  const isAvailable = () => {
    try {
      if (!api.isEncryptionAvailable()) return false;
      if (getBackend() === 'basic_text') return false;
      return true;
    } catch (_) {
      return false;
    }
  };

  return {
    isAvailable,
    backend: getBackend,
    encrypt: (plain) => api.encryptString(String(plain)).toString('base64'),
    decrypt: (b64) => api.decryptString(Buffer.from(String(b64), 'base64')),
  };
}

async function bootstrap() {
  migrateUserData();
  Menu.setApplicationMenu(buildMenu());
  registerIpc();

  let port;
  try {
    port = await server.start({
      port: START_PORT,
      openBrowser: false,
      secretStore: createElectronSecretStore(),
    });
  } catch (e) {
    dialog.showErrorBox(APP_TITLE, '本地服务启动失败：\n' + ((e && e.message) || e));
    app.quit();
    return;
  }

  baseUrl = 'http://127.0.0.1:' + port + '/';
  createWindow();

  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow();
  });
}

/**
 * 改名后的数据目录迁移。
 *
 * Electron 的 userData（含 localStorage 里的阅读进度、主题、最近文件）
 * 目录名跟随 app.setName。直接改名会让老用户「阅读记录全没了」，
 * 所以首次以新名字启动时，把旧的整个目录复制过来；旧目录保持不动，
 * 万一要回退旧版本还能用。
 */
function migrateUserData() {
  try {
    const newDir = app.getPath('userData');
    const oldDir = path.join(app.getPath('appData'), LEGACY_APP_NAME);
    if (!fs.existsSync(newDir) && fs.existsSync(oldDir)) {
      fs.cpSync(oldDir, newDir, { recursive: true });
    }
  } catch (_) {
    /* 迁移失败不阻塞启动：大不了用户重新选一次文件夹 */
  }
}

if (app && typeof app.setName === 'function') {
  app.setName(APP_NAME);
  if (process.platform === 'win32') app.setAppUserModelId('com.folioprism.app');

  // 退出时结束所有子进程（pdf2zh / Edge TTS / 引擎安装），否则它们会变成孤儿进程
  // 继续在后台跑。只做一次，避免 before-quit 被多次触发。
  let childrenKilled = false;
  app.on('before-quit', () => {
    if (childrenKilled) return;
    childrenKilled = true;
    try {
      server.shutdown();
    } catch (_) {
      /* ignore */
    }
  });

  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    // 已经在运行时再双击一个文件：argv 里带着新文件，结合 workingDirectory 解析后
    // 交给现有窗口打开（若窗口尚未建好也通过 openFileInRenderer 写入 pendingOpenFile）
    app.on('second-instance', (_e, argv, workingDirectory) => {
      const file = extractFileArg(argv, workingDirectory);
      if (file) {
        openFileInRenderer(file);
        return;
      }
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    });

    // macOS：从 Finder 双击关联文件或拖到 Dock 图标时触发 open-file
    app.on('open-file', (e, filePath) => {
      e.preventDefault();
      if (filePath) openFileInRenderer(filePath);
    });

    app.whenReady().then(bootstrap);

    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });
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
