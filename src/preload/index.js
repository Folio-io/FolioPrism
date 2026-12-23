'use strict';

/**
 * 渲染进程与主进程之间的唯一通道（沙箱 preload，仅依赖 electron）。
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const onChannel = (ch) => (cb) => {
  const fn = (_e, arg) => cb(arg);
  ipcRenderer.on(ch, fn);
  return () => ipcRenderer.removeListener(ch, fn);
};

contextBridge.exposeInMainWorld('readerNative', {
  isElectron: true,
  pickFile: (startDir) => ipcRenderer.invoke('reader:pick-file', String(startDir || '')),
  pickDirectory: (startDir) => ipcRenderer.invoke('reader:pick-dir', String(startDir || '')),
  setCurrentRoot: (dir) => ipcRenderer.invoke('reader:set-current-root', String(dir || '')),
  openExternal: (url) => ipcRenderer.invoke('reader:open-external', String(url || '')),
  appInfo: () => ipcRenderer.invoke('reader:app-info'),
  systemTextScale: () => ipcRenderer.invoke('reader:system-text-scale'),
  initialFile: () => ipcRenderer.invoke('reader:initial-file'),
  popupAppMenu: () => ipcRenderer.invoke('reader:popup-app-menu'),
  setTitleBarTheme: (theme) => ipcRenderer.invoke('reader:set-titlebar-theme', String(theme || 'light')),
  exportPdf: (opts) => ipcRenderer.invoke('reader:export-pdf', opts && typeof opts === 'object'
    ? { defaultName: String(opts.defaultName || ''), startDir: String(opts.startDir || ''), landscape: Boolean(opts.landscape) }
    : {}),
  onViewAction: onChannel('reader:view-action'),
  onOpenFile: onChannel('reader:open-file'),
  onOpenFolder: onChannel('reader:open-folder'),
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ''; }
    catch (_) { return ''; }
  },
});
