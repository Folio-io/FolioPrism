/* ==========================================================================
   FolioPrism（棱阅）—— 前端主入口（原生 ES Modules · 轻量调度层）
   ========================================================================== */

import {
  $, $$, escapeHtml, formats, extOf, baseName, dirOf, kindOf
} from './core/dom.js';
import {
  state, LS, registerActions, getOpenSeq, nextOpenSeq,
  cleanupActiveMedia, revokeActiveBlobUrl, saveScroll, restoreScroll
} from './core/state.js';
import { api, apiPost } from './core/api.js';
import {
  hydrateStateFromServer, installStateSyncBridge, flushStateSync, getStateSyncStats,
  getStateSyncConflicts, clearStateSyncConflicts, setStateConflictResolver,
  recoverStateSync, destroyStateSync, runWithoutSyncPush
} from './core/state-sync.js';
import { lib, ensureLib } from './core/libs.js';
import { basicSanitize, sanitizeHtml } from './core/sanitize.js';
import { buildToc, clearToc, settleImages } from './renderers/prose.js';
import {
  renderMarkdownFromData, renderMarkdown, renderHtmlFromData, renderHtml,
  renderTextFromData, renderTextFile
} from './renderers/markdown.js';
import {
  renderDocxBuffer, renderDocx, renderSheetBuffer, renderSheet
} from './renderers/office.js';
import {
  initVideoProgress, renderImageFile, renderVideoFile, renderAudioFile,
  renderUnsupported, renderTooLarge, renderError
} from './renderers/media.js';
import { renderPdf, renderLocalPdfBlob } from './renderers/pdf.js';
import {
  syncRootState, setRoot, touchContinue, renderContinue,
  applySystemTextScale, stepPdfZoom, stepFont, initPrefs, initNav
} from './features/nav.js';
import {
  updateProgress, onScroll, openLightbox, initLightbox
} from './features/lightbox.js';
import { clearFind, initFind } from './features/find.js';
import { hideWordTip, initWordTip, lookupTextAtRect, syncWordTipVocabButton, isWordTipDragging, clearLookupCache } from './features/lookup.js';
import { initVocab, hasVocabWord, toggleVocabWord, touchVocabLookup, onVocabDocChanged, getVocabState, loadVocab } from './features/vocab.js';
import { initWorkspace, onActiveFileChanged, syncCurrentFileStar, toggleFavorite, setOutlineListTab, getWorkspaceState } from './features/workspace.js';
import {
  bi, resetBilingual, resetBilingualAfterConfigChange, setBilingualMode,
  localeForText, targetLang, shouldSkipTranslation, guessDocLang,
  detectDocLanguage, splitSentences, setTranslatedNodeText, translateCurrent
} from './features/bilingual.js';
import {
  openTranslateSettings, initTranslate, setSettingsTab, applyProviderPreset,
  testTranslateConnection, appendGlossaryTerm
} from './features/settings.js';
import {
  initTabs, loadPersistedTabs, setTabsForBoot, captureActiveTabSnapshot,
  registerTabForFile, activateTab, closeTab, reopenLastClosedTab, reorderTab,
  applyTabSnapshot, getTabsState, getCachedText, setCachedText, invalidateCachedText,
  getCachedDomView, captureCurrentDomView, invalidateCachedDomView
} from './features/tabs.js';
import {
  initAutoReload, recordFileFingerprint, checkCurrentFileForReload,
  forceReloadCurrentFile, getAutoReloadState, checkTabFreshness
} from './features/auto-reload.js';
import {
  initJumpHistory, pushJumpPoint, applyJumpLocation, jumpBack, jumpForward,
  getJumpHistoryState, clearJumpHistory
} from './features/jump-history.js';
import {
  initOnboarding, shouldAutoOpenOnboarding, openOnboardingGuide,
  openOnboardingAudio, notifyOnboardingStep, hideOnboardingBar, getOnboardingState
} from './features/onboarding.js';
import {
  tts, ttsClean, splitLongPiece, splitTtsChunks, readableTranslationText
} from './features/tts-audio.js';
import {
  makeTtsButton, enhanceTts, speakOne, stopTts, startArticle, initTts
} from './features/tts.js';
import { initRightPanel, clearRightPanel } from './features/right-panel.js';
import {
  initCompanionNote, onMediaOpenedForCompanion, toggleCompanionNote,
  flushCompanionNote, clearCompanionNoteView
} from './features/companion-note.js';
import {
  initAnnotations, loadAnnotationsForDoc, clearAnnotationsView, onDocContentMutated
} from './features/annotations.js';

/* ==========================================================================
   按扩展名分流渲染（含 Web 模式本地 File API 预览）
   ========================================================================== */

function teardownView(opts) {
  const o = opts || {};
  if (!o.keepOnboarding) hideOnboardingBar();
  stopTts();
  clearFind(true);
  cleanupActiveMedia();
  if (o.prevFile && !o.prevIsWebLocal && o.prevFile !== o.nextFile) {
    if (o.skipDomCache) invalidateCachedDomView(o.prevFile);
    else captureCurrentDomView(o.prevFile, { ready: window.__reader.ready, biMode: bi.mode });
  }
  resetBilingual();
  if (state.pdfFlow && typeof state.pdfFlow.dispose === 'function') state.pdfFlow.dispose();
  document.body.classList.remove('pdf-view');
  state.onPdfZoomChanged = null;
  state.onPdfConfigChanged = null;
  state.pdfFlow = null;
  state.translatable = false;
  state.docLang = '';
}

/**
 * 打开一个「外部送进来的」绝对路径：双击关联、菜单「打开文件」、拖拽都是这条。
 * 同步其所在目录供原生对话框续用，再走正常渲染流程。
 */
function openPath(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return Promise.resolve(false);
  const dir = dirOf(p);
  if (dir && dir !== state.root) {
    syncRootState(dir);
  }
  return openFile(p);
}

async function openFile(filePath, opts) {
  const o = opts || {};
  await flushCompanionNote();
  // 快速连点两个文件时，只允许最后那次渲染结果落地；否则慢请求会把
  // 新文件的内容/state 覆盖掉，出现正文和面包屑串台
  const seq = nextOpenSeq();
  const prevFile = state.currentFile;
  const prevIsWebLocal = state.isWebLocalFile;
  if (prevFile && prevFile !== filePath) {
    if (!o.fromTab) captureActiveTabSnapshot();
    if (!o.fromTab && !o.restoreJump && !prevIsWebLocal) {
      pushJumpPoint(baseName(prevFile));
    }
    if (!prevIsWebLocal) saveScroll(prevFile);
  }
  teardownView({ prevFile, prevIsWebLocal, nextFile: filePath, skipDomCache: Boolean(o.fromCloseTab) });
  // 前端译文缓存只按原文键控；按目录生效的术语表随目录变化，
  // 切换目录时必须丢弃旧目录的译文，避免 byDir 术语表被旧缓存绕过。
  if (dirOf(prevFile || '') !== dirOf(filePath)) bi.cache.clear();
  state.isWebLocalFile = false;
  state.currentFile = filePath;
  setCrumb(filePath);
  syncRootState(dirOf(filePath));
  touchContinue(filePath);
  document.body.classList.remove('sidebar-open');

  window.__reader.ready = false;
  window.__reader.stats = null;

  const c = $('#content');
  c.innerHTML = '<div class="welcome"><h1>正在载入…</h1></div>';

  const ext = extOf(filePath);
  const kind = kindOf(filePath);
  const prefetched = Boolean(o.usePrefetchedCache);
  let useCache = Boolean(prefetched || (o.fromTab && !o.fromAutoReload));
  if (useCache && !prefetched) {
    const changedOnDisk = await checkTabFreshness(filePath);
    if (seq !== getOpenSeq()) return false;
    if (changedOnDisk) { useCache = false; invalidateCachedText(filePath); }
  }
  if (!useCache || o.fromAutoReload || prefetched) invalidateCachedDomView(filePath);
  const isAnnotatable = kind === 'markdown' || kind === 'html' || kind === 'docx' || kind === 'pdf';
  if (kind !== 'video' && kind !== 'audio') clearCompanionNoteView();
  if (!isAnnotatable) clearAnnotationsView();
  let ok = true;
  const cachedDom = (useCache && !prefetched && (kind === 'markdown' || kind === 'html' || kind === 'text')) ? getCachedDomView(filePath) : null;
  try {
    if (cachedDom) {
      c.innerHTML = '';
      c.appendChild(cachedDom.frag);
      state.translatable = Boolean(cachedDom.translatable);
      state.docLang = cachedDom.docLang || '';
      state.lightboxItems = Array.isArray(cachedDom.lightboxItems) ? cachedDom.lightboxItems.slice() : [];
      if (kind === 'text') clearToc();
      else buildToc();
    } else if (kind === 'markdown') {
      await renderMarkdown(filePath, seq, { useCache });
    } else if (kind === 'html') {
      await renderHtml(filePath, seq, { useCache });
    } else if (kind === 'docx') {
      await renderDocx(filePath, seq);
    } else if (kind === 'sheet') {
      await renderSheet(filePath, seq);
    } else if (kind === 'pptx') {
      renderUnsupported(filePath, 'PPT 暂不支持内联预览', 'PPTX 是二进制压缩包格式，浏览器端没有可靠且轻量的渲染方案，因此这里不做内联预览。');
    } else if (kind === 'pdf') {
      renderPdf(filePath);
    } else if (kind === 'image') {
      renderImageFile(filePath);
    } else if (kind === 'video') {
      renderVideoFile(filePath);
    } else if (kind === 'audio') {
      renderAudioFile(filePath);
    } else if (kind === 'text') {
      await renderTextFile(filePath, seq, { useCache });
    } else {
      renderUnsupported(filePath, '暂不支持预览此格式', '无法识别的文件类型：' + (ext ? '.' + ext : (baseName(filePath) || '(无扩展名)')) + '。你可以下载后使用其他程序打开。');
    }
  } catch (e) {
    if (seq !== getOpenSeq()) return false;
    if (e && (e.status === 413 || e.code === 'too-large')) {
      renderTooLarge(filePath, e);
      ok = false;
    } else {
      renderError(e, filePath);
      ok = false;
    }
  }

  if (seq !== getOpenSeq()) return false;

  if (!o.skipTabRegister) {
    registerTabForFile({ path: filePath, title: baseName(filePath), kind, isWebLocal: false });
  }

  let restoredByExtra = false;
  if (ok && o.restoreJump) {
    await applyJumpLocation(o.restoreJump);
    restoredByExtra = true;
  } else if (ok && o.tabSnapshot) {
    restoredByExtra = await applyTabSnapshot(o.tabSnapshot, () => seq === getOpenSeq());
  }
  if (seq !== getOpenSeq()) return false;

  // 先落回上次的位置（正文已就位）。图片加载会让高度变化，随后再校正一次；
  // 但如果用户已经自己滚走了，就绝不把他拉回原处。
  const restoredY = restoredByExtra ? (window.scrollY || 0) : restoreScroll(filePath);

  await settleImages();
  if (seq !== getOpenSeq()) return false;
  if (!restoredByExtra && Math.abs((window.scrollY || 0) - restoredY) < 2) restoreScroll(filePath);
  updateStats();
  updateProgress();
  window.__reader.ready = true;

  // 记住最后一次成功打开的文件，下次启动直接回到这里
  if (ok) {
    try { localStorage.setItem(LS.lastFile, filePath); } catch (_) { /* ignore */ }
    if (isAnnotatable) loadAnnotationsForDoc({ filePath, docKind: kind, isLocal: false });
    onActiveFileChanged();
    onVocabDocChanged();
    recordFileFingerprint(filePath);
    // 文件被移动/改名后，服务端会按采样哈希把生词来源路径改到当前位置；
    // 成功后必须回读生词本，否则下一次整表保存会把旧路径写回去。
    apiPost('/api/vocab/relocate', { filePath })
      .then((res) => { if (res && res.updated > 0) loadVocab(); })
      .catch(() => {});
  } else if (!o.fromAutoReload) {
    clearAnnotationsView();
  }

  // 记住双语模式：上一份文档是「双语/仅译文」，这份也直接用同样的模式
  if (ok && state.translatable && !(o.tabSnapshot && o.tabSnapshot.bilingualMode)) {
    let pref = 'off';
    try { pref = localStorage.getItem(LS.bilingual) || 'off'; } catch (_) { pref = 'off'; }
    if (pref === 'dual' || pref === 'zh') {
      // 翻译跳过判断依赖语言，检测是异步的，这里先用本地判断兜底
      if (!state.docLang) state.docLang = guessDocLang($('#content').textContent.slice(0, 2000));
      setBilingualMode(pref, { autoResume: true });
    }
  }
  return ok;
}

/**
 * 浏览器本地 File API 智能编码读取（与服务端 readTextSmart 对齐 UTF-8 / BOM / UTF-16 LE/BE / GBK）
 */
async function readLocalFileTextSmart(fileObj) {
  const maxBytes = 32 * 1024 * 1024;
  const size = typeof fileObj.size === 'number' ? fileObj.size : 0;
  if (size > maxBytes) {
    const err = new Error('文件过大，暂不支持内联预览（上限 32 MB）');
    err.status = 413;
    err.code = 'too-large';
    throw err;
  }
  const ab = await fileObj.arrayBuffer();
  const buf = new Uint8Array(ab);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8-bom', size: buf.length };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le', size: buf.length };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be', size: buf.length };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8', size: buf.length };
  } catch (_) {
    try {
      return { text: new TextDecoder('gbk').decode(buf), encoding: 'gbk', size: buf.length };
    } catch (_) {
      let s = '';
      for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
      return { text: s, encoding: 'latin1', size: buf.length };
    }
  }
}

/**
 * 纯浏览器模式（Web 模式）下通过 <input type="file"> 或拖入 File 对象直接本地预览
 */
async function openWebLocalFile(file, opts) {
  if (!file || typeof file.name !== 'string') return false;
  const o = opts || {};
  await flushCompanionNote();
  const seq = nextOpenSeq();
  const prevFile = state.currentFile;
  const prevIsWebLocal = state.isWebLocalFile;
  if (prevFile && !o.fromTab) captureActiveTabSnapshot();
  if (prevFile && !prevIsWebLocal) saveScroll(prevFile);
  teardownView({ prevFile, prevIsWebLocal, nextFile: file.name, skipDomCache: Boolean(o.fromCloseTab) });
  // 从磁盘文档切到 Web 本地文件时同样丢弃按目录生效的旧译文；
  // Web 本地文件之间共享同一份无目录上下文的缓存。
  if (!prevIsWebLocal) bi.cache.clear();
  state.isWebLocalFile = true;
  const fileName = file.name;
  state.currentFile = fileName;

  const crumb = $('#crumb');
  if (crumb) {
    crumb.innerHTML =
      '<span class="crumb-cur">' + escapeHtml(fileName) + '</span>' +
      '<span class="crumb-dir"> — 浏览器本地文件预览</span>';
    crumb.title = fileName;
  }
  document.body.classList.remove('sidebar-open');

  window.__reader.ready = false;
  window.__reader.stats = null;

  const c = $('#content');
  c.innerHTML = '<div class="welcome"><h1>正在载入…</h1></div>';

  const ext = extOf(fileName);
  const kind = kindOf(fileName);
  const isAnnotatable = kind === 'markdown' || kind === 'html' || kind === 'docx' || kind === 'pdf';
  if (kind !== 'video' && kind !== 'audio') clearCompanionNoteView();
  if (!isAnnotatable) clearAnnotationsView();
  let ok = true;
  try {
    if (kind === 'markdown') {
      const info = await readLocalFileTextSmart(file);
      if (seq !== getOpenSeq()) return false;
      renderMarkdownFromData({ path: fileName, size: info.size, encoding: info.encoding, text: info.text }, '', true);
    } else if (kind === 'html') {
      const info = await readLocalFileTextSmart(file);
      if (seq !== getOpenSeq()) return false;
      renderHtmlFromData({ path: fileName, size: info.size, encoding: info.encoding, text: info.text }, '', true);
    } else if (kind === 'text') {
      const info = await readLocalFileTextSmart(file);
      if (seq !== getOpenSeq()) return false;
      renderTextFromData({ path: fileName, size: info.size, encoding: info.encoding, text: info.text }, fileName);
    } else if (kind === 'docx') {
      await ensureLib(['mammoth']);
      const buf = await file.arrayBuffer();
      if (seq !== getOpenSeq()) return false;
      await renderDocxBuffer(buf, fileName, seq, true);
    } else if (kind === 'sheet') {
      await ensureLib(['XLSX']);
      const buf = await file.arrayBuffer();
      if (seq !== getOpenSeq()) return false;
      renderSheetBuffer(buf, fileName);
    } else if (kind === 'image') {
      const blobUrl = URL.createObjectURL(file);
      state.activeBlobUrl = blobUrl;
      renderImageFile(fileName, blobUrl, fileName + ' · ' + (file.size || 0) + ' 字节 · 浏览器本地预览');
    } else if (kind === 'video') {
      const blobUrl = URL.createObjectURL(file);
      state.activeBlobUrl = blobUrl;
      renderVideoFile(fileName, blobUrl, fileName + ' · ' + (file.size || 0) + ' 字节 · 浏览器本地预览');
    } else if (kind === 'audio') {
      const blobUrl = URL.createObjectURL(file);
      state.activeBlobUrl = blobUrl;
      renderAudioFile(fileName, blobUrl, fileName + ' · ' + (file.size || 0) + ' 字节 · 浏览器本地预览');
    } else if (kind === 'pdf') {
      const blobUrl = URL.createObjectURL(file);
      state.activeBlobUrl = blobUrl;
      renderLocalPdfBlob(fileName, blobUrl, file, seq);
    } else if (kind === 'pptx') {
      renderUnsupported(fileName, 'PPT 暂不支持内联预览', 'PPTX 是二进制压缩包格式，浏览器端没有可靠且轻量的渲染方案，因此这里不做内联预览。', true);
    } else {
      renderUnsupported(fileName, '暂不支持预览此格式', '无法识别的文件类型：' + (ext ? '.' + ext : (fileName || '(无扩展名)')) + '。', true);
    }
  } catch (e) {
    if (seq !== getOpenSeq()) return false;
    if (e && (e.status === 413 || e.code === 'too-large')) {
      renderTooLarge(fileName, e, true);
      ok = false;
    } else {
      renderError(e, fileName, () => openWebLocalFile(file));
      ok = false;
    }
  }

  if (seq !== getOpenSeq()) return false;
  if (!o.skipTabRegister) {
    registerTabForFile({ path: fileName, title: fileName, kind, isWebLocal: true, fileObj: file });
  }
  let restoredSnap = false;
  if (ok && o.tabSnapshot) restoredSnap = await applyTabSnapshot(o.tabSnapshot, () => seq === getOpenSeq());
  if (seq !== getOpenSeq()) return false;
  if (!restoredSnap) window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  await settleImages();
  if (seq !== getOpenSeq()) return false;
  updateStats();
  updateProgress();
  window.__reader.ready = true;
  if (ok) { onActiveFileChanged(); onVocabDocChanged(); }
  if (ok && isAnnotatable) {
    loadAnnotationsForDoc({ filePath: fileName, docKind: kind, isLocal: true });
  } else if (!ok) {
    clearAnnotationsView();
  }
  return ok;
}

async function resetViewForVirtual(vPath, crumbTitle) {
  await flushCompanionNote();
  const seq = nextOpenSeq();
  teardownView({ prevFile: state.currentFile, prevIsWebLocal: state.isWebLocalFile, nextFile: vPath, skipDomCache: true, keepOnboarding: true });
  state.isWebLocalFile = true;
  state.currentFile = vPath;
  const crumb = $('#crumb');
  if (crumb) {
    crumb.innerHTML = '<span class="crumb-cur">' + escapeHtml(crumbTitle) + '</span><span class="crumb-dir"> — 内置离线演示</span>';
    crumb.title = vPath;
  }
  return seq;
}

async function renderOnboardingGuide(markdownText, info) {
  const meta = info || {};
  const vPath = meta.virtualPath || '__onboarding__/welcome-guide.md';
  const seq = await resetViewForVirtual(vPath, 'FolioPrism 交互式上手指南');
  clearCompanionNoteView();
  renderMarkdownFromData({ path: 'FolioPrism 上手指南.md', size: String(markdownText || '').length, encoding: 'utf-8', text: markdownText || '' }, '', true);
  if (meta.resolvedDiagramUrl) {
    $$('#content img').forEach((img) => {
      if (/guide-diagram\.svg/i.test(img.getAttribute('src') || '')) img.src = meta.resolvedDiagramUrl;
    });
  }
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  await settleImages();
  if (seq !== getOpenSeq()) return false;
  updateStats();
  updateProgress();
  window.__reader.ready = true;
  loadAnnotationsForDoc({ filePath: vPath, docKind: 'markdown', isLocal: true });
  return true;
}

async function renderOnboardingAudio(info) {
  const meta = info || {};
  const vPath = meta.virtualPath || '__onboarding__/demo-clip.wav';
  await resetViewForVirtual(vPath, meta.title || '演示音频');
  clearAnnotationsView();
  renderAudioFile(vPath, meta.url || '/assets/assets/onboarding/demo-clip.wav', meta.title || 'FolioPrism 演示音频 · 支持 Alt+T 打点笔记');
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  updateStats();
  updateProgress();
  window.__reader.ready = true;
  return true;
}

function setCrumb(filePath) {
  const crumb = $('#crumb');
  crumb.innerHTML = '<span class="crumb-cur">' + escapeHtml(baseName(filePath)) + '</span>' +
    '<span class="crumb-dir"> — ' + escapeHtml(dirOf(filePath)) + '</span>';
  crumb.title = filePath;
}

function updateStats() {
  const c = $('#content');
  const imgs = $$('img', c);
  window.__reader.stats = {
    file: state.currentFile,
    imgs: imgs.length,
    // 只把“已加载完但解码失败”算坏图；懒加载还没开始的不算
    broken: imgs.filter((i) => i.complete && i.naturalWidth === 0).length,
    pending: imgs.filter((i) => !i.complete).length,
    imgErrors: $$('.img-error', c).length,
    tocItems: $$('#toc a').length,
    codeBlocks: $$('pre', c).length,
    copyButtons: $$('button.code-copy', c).length,
    videoEmbeds: $$('iframe[src*="player.bilibili.com"], iframe[src*="youtube.com/embed"]', c).length,
    treeFiles: 0,
    mdFiles: 0,
    translations: $$('.trans-block', c).length,
    bilingualMode: bi.mode,
    progress: $('#progress > i').style.width,
    theme: document.body.dataset.theme,
    rects: {
      imgs: imgs.length,
      first: imgs.length ? { complete: imgs[0].complete, nw: imgs[0].naturalWidth, src: imgs[0].currentSrc || imgs[0].src } : null,
      last: imgs.length ? { complete: imgs[imgs.length - 1].complete, nw: imgs[imgs.length - 1].naturalWidth } : null
    }
  };
  return window.__reader.stats;
}

/* ==========================================================================
   启动
   ========================================================================== */

async function boot() {
  installStateSyncBridge();
  const bootHydrate = await hydrateStateFromServer();
  runWithoutSyncPush(() => {
    initPrefs();
    initLightbox();
    initNav();
    initTranslate();
    initRightPanel();
    initCompanionNote();
    initAnnotations();
    initWordTip();
    initTts();
    initFind();
    initTabs();
    initJumpHistory();
    initOnboarding();
    initVocab();
    initWorkspace();
    initVideoProgress();
    initAutoReload();
    renderContinue();
  });

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  window.addEventListener('beforeunload', () => {
    captureActiveTabSnapshot();
    flushCompanionNote({ keepalive: true });
    if (state.currentFile && !state.isWebLocalFile) saveScroll(state.currentFile);
    flushStateSync({ keepalive: true });
    destroyStateSync();
    revokeActiveBlobUrl();
  });

  const bootSeq = getOpenSeq();

  // 启动时服务可能还在监听端口：失败自动重试 3 次，再给出可点击的重试按钮，
  // 而不是把页面永久停在“载入失败”。
  let configErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      state.config = await api('/api/config');
      configErr = null;
      break;
    } catch (e) {
      configErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  if (configErr) {
    renderError(configErr, '(无法连接本地服务 /api/config)', () => location.reload());
    return;
  }
  if (!bootHydrate.available) await recoverStateSync();

  let lastRoot = '';
  let lastFile = '';
  try {
    lastRoot = localStorage.getItem(LS.lastRoot) || '';
    lastFile = localStorage.getItem(LS.lastFile) || '';
  } catch (_) {
    /* 隐私模式下 localStorage 可能不可用 */
  }
  // 双击关联文件 / 右键「打开方式」/ 命令行启动带的文件，优先级最高
  let launchFile = '';
  const native = window.readerNative;
  if (native && native.initialFile) {
    try {
      launchFile = (await native.initialFile()) || '';
    } catch (_) {
      launchFile = '';
    }
  }

  if (!lastRoot && lastFile) lastRoot = dirOf(lastFile);
  if (launchFile) lastRoot = dirOf(launchFile);

  syncRootState(lastRoot || state.config.defaultRoot);
  if (!state.currentFile) state.currentFile = launchFile || lastFile || '';

  const persistedTabs = loadPersistedTabs();
  if (persistedTabs.items.length) {
    setTabsForBoot(persistedTabs.items, launchFile || persistedTabs.activePath || lastFile);
  }
  if (getOpenSeq() !== bootSeq) return;

  // 优先打开启动参数里的文件，否则若为首次启动自动打开内置交互式上手指南，再回到上次读的文件或默认文件
  const fallback = state.config.defaultFile;
  const target = launchFile || persistedTabs.activePath || lastFile || '';
  if (target) {
    let opened = await openFile(target);
    if (!opened && fallback && target !== fallback) {
      try { localStorage.removeItem(LS.lastFile); } catch (_) { /* ignore */ }
      opened = await openFile(fallback);
    } else if (!opened) {
      // 上次读的文件被移走/删掉了：别再停在「载入失败」，回到欢迎页
      try { localStorage.removeItem(LS.lastFile); } catch (_) { /* ignore */ }
      showWelcome();
    }
  } else if (shouldAutoOpenOnboarding({ launchFile, lastFile })) {
    const openedOb = await openOnboardingGuide({ auto: true });
    if (!openedOb) {
      if (fallback) {
        const opened = await openFile(fallback);
        if (!opened) showWelcome();
      } else {
        showWelcome();
      }
    }
  } else if (fallback) {
    const opened = await openFile(fallback);
    if (!opened) showWelcome();
  } else {
    showWelcome();
  }
}

/** 没有可打开的文件时的首页；也用于清理失效的「上次阅读」 */
function showWelcome() {
  nextOpenSeq();
  teardownView({ prevFile: state.currentFile, prevIsWebLocal: state.isWebLocalFile, nextFile: '', skipDomCache: true });
  clearCompanionNoteView();
  clearAnnotationsView();
  clearRightPanel();
  syncCurrentFileStar();
  onVocabDocChanged();
  state.isWebLocalFile = false;
  state.currentFile = '';
  const crumb = $('#crumb');
  if (crumb) {
    crumb.innerHTML = '';
    crumb.title = '';
  }
  clearToc('打开文档后显示目录');
  $('#content').innerHTML = '<div class="welcome"><h1>FolioPrism <span class="brand-zh">棱阅</span></h1>' +
    '<p class="muted">请通过顶部菜单「文件 → 打开文件…」（Ctrl+O）、拖拽文件到窗口，或从左侧「继续阅读」打开文档。</p>' +
    '<div class="welcome-actions"><button id="btn-welcome-onboarding" type="button" class="btn btn-primary">打开交互式上手指南</button></div></div>';
  const obBtn = $('#btn-welcome-onboarding');
  if (obBtn && typeof obBtn.addEventListener === 'function') {
    obBtn.addEventListener('click', () => openOnboardingGuide({ force: true }));
  }
  window.__reader.ready = true;
  updateStats();
}

window.__reader = {
  ready: false,
  stateSync: { stats: getStateSyncStats, conflicts: getStateSyncConflicts, clearConflicts: clearStateSyncConflicts, setConflictResolver: setStateConflictResolver, flush: flushStateSync, hydrate: hydrateStateFromServer, recover: recoverStateSync, destroy: destroyStateSync },
  autoReload: { check: checkCurrentFileForReload, forceReload: forceReloadCurrentFile, state: getAutoReloadState },
  stats: null,
  state: state,
  formats: formats,
  openFile: function (p, opts) { return openFile(p, opts); },
  openLocalFile: function (file, opts) { return openWebLocalFile(file, opts); },
  reload: function () {
    if (state.currentFile && !state.isWebLocalFile) {
      invalidateCachedText(state.currentFile);
      return openFile(state.currentFile);
    }
    return Promise.resolve();
  },
  tabs: {
    state: getTabsState,
    activate: activateTab,
    close: closeTab,
    reopen: reopenLastClosedTab,
    reorder: reorderTab
  },
  jumpHistory: {
    state: getJumpHistoryState,
    push: pushJumpPoint,
    back: jumpBack,
    forward: jumpForward,
    clear: clearJumpHistory
  },
  vocab: { state: getVocabState, toggle: toggleVocabWord, has: hasVocabWord },
  workspace: { state: getWorkspaceState, toggleFavorite, setOutlineListTab },
  onboarding: {
    state: getOnboardingState,
    open: openOnboardingGuide,
    openAudio: openOnboardingAudio,
    notifyStep: notifyOnboardingStep
  },
  settings: {
    setTab: setSettingsTab,
    applyPreset: applyProviderPreset,
    testConnection: testTranslateConnection,
    appendGlossaryTerm
  },
  setRoot: function (p) { return setRoot(p); },
  refreshStats: updateStats,
  bilingual: {
    mode: function () { return bi.mode; },
    setMode: function (m, opts) { setBilingualMode(m, opts); },
    translate: function (opts) { return translateCurrent(opts); }
  },
  pdfFlow: function () { return state.pdfFlow; },
  openTranslateSettings: openTranslateSettings,
  stepFont: stepFont,
  stepPdfZoom: stepPdfZoom,
  applySystemTextScale: applySystemTextScale,
  tts: {
    state: tts,
    get lastMetric() { return tts.lastMetric; },
    splitChunks: splitTtsChunks,
    start: startArticle,
    stop: stopTts,
    speak: speakOne
  },
  lib: lib,
  sanitizeHtml: sanitizeHtml,
  basicSanitize: basicSanitize
};

registerActions({
  openFile,
  openPath,
  openWebLocalFile,
  openLightbox,
  openTranslateSettings,
  stepPdfZoom,
  touchContinue,
  updateProgress,
  hideWordTip,
  isWordTipDragging,
  clearLookupCache,
  enhanceTts,
  makeTtsButton,
  isTtsActive: () => tts.mode !== 'idle',
  stopTts,
  startArticle,
  ttsClean,
  splitLongPiece,
  readableTranslationText,
  detectDocLanguage,
  guessDocLang,
  localeForText,
  targetLang,
  shouldSkipTranslation,
  splitSentences,
  setTranslatedNodeText,
  getBiCache: () => bi.cache,
  getBiMode: () => bi.mode,
  setBilingualMode,
  resetBilingualAfterConfigChange,
  onMediaOpened: onMediaOpenedForCompanion,
  toggleCompanionNote,
  lookupSelection: lookupTextAtRect,
  speakOne,
  onDocContentMutated,
  showWelcome,
  pushJumpPoint,
  getCachedText,
  setCachedText,
  openOnboardingGuide,
  renderOnboardingGuide,
  renderOnboardingAudio,
  notifyOnboardingStep,
  hasVocabWord,
  toggleVocabWord,
  touchVocabLookup,
  syncWordTipVocabButton,
  appendGlossaryTerm
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
