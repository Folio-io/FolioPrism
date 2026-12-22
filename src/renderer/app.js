/* ==========================================================================
   FolioPrism（棱阅）—— 前端主入口（统一文档调度 · 本地编码解码 · 并行启动）
   ========================================================================== */

import { $, $$, escapeHtml, formats, extOf, baseName, dirOf, kindOf, writeStore } from './core/dom.js';
import { state, LS, registerActions, getOpenSeq, nextOpenSeq, cleanupActiveMedia, revokeActiveBlobUrl, saveScroll, restoreScroll } from './core/state.js';
import { api, apiPost } from './core/api.js';
import { hydrateStateFromServer, installStateSyncBridge, flushStateSync, getStateSyncStats, getStateSyncConflicts, clearStateSyncConflicts, setStateConflictResolver, recoverStateSync, destroyStateSync, runWithoutSyncPush } from './core/state-sync.js';
import { lib, ensureLib } from './core/libs.js';
import { basicSanitize, sanitizeHtml } from './core/sanitize.js';
import { buildToc, clearToc, settleImages } from './renderers/prose.js';
import { renderMarkdownFromData, renderHtmlFromData, renderTextFromData, renderMarkdown, renderHtml, renderTextFile } from './renderers/markdown.js';
import { renderDocx, renderSheet, renderDocxBuffer, renderSheetBuffer } from './renderers/office.js';
import { initVideoProgress, renderImageFile, renderVideoFile, renderAudioFile, renderUnsupported, renderTooLarge, renderError } from './renderers/media.js';
import { renderPdf, renderLocalPdfBlob } from './renderers/pdf.js';
import { renderEpub } from './renderers/epub.js';
import { syncRootState, setRoot, touchContinue, renderContinue, applySystemTextScale, stepPdfZoom, stepFont, initPrefs, initNav } from './features/nav.js';
import { updateProgress, onScroll, openLightbox, initLightbox } from './features/lightbox.js';
import { clearFind, initFind } from './features/find.js';
import { initCommandPalette, openCommandPalette } from './features/command-palette.js';
import { hideWordTip, initWordTip, lookupTextAtRect, syncWordTipVocabButton, isWordTipDragging, clearLookupCache } from './features/lookup.js';
import { initVocab, hasVocabWord, toggleVocabWord, touchVocabLookup, onVocabDocChanged, getVocabState, loadVocab } from './features/vocab.js';
import { initWorkspace, onActiveFileChanged, syncCurrentFileStar, toggleFavorite, setOutlineListTab, getWorkspaceState } from './features/workspace.js';
import { bi, resetBilingual, resetBilingualAfterConfigChange, setBilingualMode, localeForText, targetLang, shouldSkipTranslation, guessDocLang, detectDocLanguage, splitSentences, setTranslatedNodeText, translateCurrent } from './features/bilingual.js';
import { openTranslateSettings, initTranslate, setSettingsTab, applyProviderPreset, testTranslateConnection, appendGlossaryTerm } from './features/settings.js';
import { initTabs, loadPersistedTabs, setTabsForBoot, captureActiveTabSnapshot, registerTabForFile, activateTab, closeTab, reopenLastClosedTab, reorderTab, applyTabSnapshot, getTabsState, getCachedText, setCachedText, invalidateCachedText, getCachedDomView, captureCurrentDomView, invalidateCachedDomView } from './features/tabs.js';
import { initAutoReload, recordFileFingerprint, checkCurrentFileForReload, forceReloadCurrentFile, getAutoReloadState, checkTabFreshness } from './features/auto-reload.js';
import { initJumpHistory, pushJumpPoint, applyJumpLocation, jumpBack, jumpForward, getJumpHistoryState, clearJumpHistory } from './features/jump-history.js';
import { initOnboarding, shouldAutoOpenOnboarding, openOnboardingGuide, openOnboardingAudio, notifyOnboardingStep, hideOnboardingBar, getOnboardingState } from './features/onboarding.js';
import { tts, ttsClean, splitLongPiece, splitTtsChunks, readableTranslationText } from './features/tts-audio.js';
import { makeTtsButton, enhanceTts, speakOne, stopTts, startArticle, initTts } from './features/tts.js';
import { initRightPanel, clearRightPanel, toggleRightPanel, toggleVocabPanel } from './features/right-panel.js';
import { initCompanionNote, onMediaOpenedForCompanion, toggleCompanionNote, flushCompanionNote, clearCompanionNoteView } from './features/companion-note.js';
import { initAnnotations, loadAnnotationsForDoc, clearAnnotationsView, onDocContentMutated } from './features/annotations.js';

const ANNOTATABLE_DISK = new Set(['markdown', 'html', 'docx', 'pdf', 'epub']);
const ANNOTATABLE_LOCAL = new Set(['markdown', 'html', 'docx', 'pdf']);
const MAX_LOCAL_TEXT_BYTES = 32 * 1024 * 1024;
const FORMAT_LABELS = {
  markdown: 'Markdown', html: 'HTML', docx: 'DOCX', sheet: '电子表格',
  pdf: 'PDF', epub: 'EPUB', image: '图片', video: '视频', audio: '音频', text: '纯文本',
};

function formatStatusKind(filePath, explicitFormat) {
  if (explicitFormat) return explicitFormat;
  const k = kindOf(filePath || ''), ext = (extOf(filePath || '') || '').toUpperCase();
  if (k === 'text') return ext || '纯文本';
  if (k === 'sheet' && ext) return ext;
  if ((k === 'image' || k === 'video' || k === 'audio') && ext) return `${FORMAT_LABELS[k]} (${ext})`;
  return FORMAT_LABELS[k] || ext || '';
}

function setStatusBar(info = {}) {
  state.statusInfo = info ? { ...info } : null;
  const fileEl = $('#statusbar-file'), metaEl = $('#statusbar-meta');
  if (!fileEl && !metaEl) return;
  const rawPath = String(info.path || info.name || '').trim();
  const name = String(info.name || (rawPath ? baseName(rawPath) : '') || '').trim();
  if (fileEl) {
    fileEl.textContent = name || '就绪';
    fileEl.title = rawPath || name || '';
  }
  if (metaEl) {
    const parts = [];
    if (typeof info.size === 'number' && Number.isFinite(info.size)) parts.push(`${info.size} 字节`);
    if (info.encoding) parts.push(String(info.encoding));
    const fmt = info.format !== undefined ? String(info.format || '') : (rawPath ? formatStatusKind(rawPath) : '');
    if (fmt) parts.push(fmt);
    if (info.extra) parts.push(String(info.extra));
    if (info.localPreview && !window.readerNative?.isElectron) parts.push('浏览器本地预览');
    metaEl.textContent = parts.join(' · ');
  }
}

async function readLocalFileTextSmart(fileObj) {
  if ((typeof fileObj?.size === 'number' ? fileObj.size : 0) > MAX_LOCAL_TEXT_BYTES) {
    throw Object.assign(new Error('文件过大，暂不支持内联预览（上限 32 MB）'), { status: 413, code: 'too-large' });
  }
  const buf = new Uint8Array(await fileObj.arrayBuffer());
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8-bom', size: buf.length };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le', size: buf.length };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be', size: buf.length };
  for (const [enc, opts, label] of [['utf-8', { fatal: true }, 'utf-8'], ['gbk', undefined, 'gbk'], ['iso-8859-1', undefined, 'latin1']]) {
    try { return { text: new TextDecoder(enc, opts).decode(buf), encoding: label, size: buf.length }; } catch (_) {}
  }
  const parts = [];
  for (let i = 0; i < buf.length; i += 0x8000) parts.push(String.fromCharCode(...buf.subarray(i, i + 0x8000)));
  return { text: parts.join(''), encoding: 'latin1', size: buf.length };
}

function setCrumb(cur, dir, title) {
  const crumb = $('#crumb');
  if (!crumb) return;
  crumb.innerHTML = cur ? `<span class="crumb-cur">${escapeHtml(cur)}</span><span class="crumb-dir"> — ${escapeHtml(dir)}</span>` : '';
  crumb.title = title || '';
}

function teardownView(opts = {}) {
  if (!opts.keepOnboarding) hideOnboardingBar();
  stopTts(); clearFind(true); cleanupActiveMedia();
  if (opts.prevFile && !opts.prevIsWebLocal && opts.prevFile !== opts.nextFile) {
    opts.skipDomCache ? invalidateCachedDomView(opts.prevFile) : captureCurrentDomView(opts.prevFile, { ready: window.__reader.ready, biMode: bi.mode });
  }
  resetBilingual(); state.pdfFlow?.dispose?.(); state.pdfViewer?.dispose?.();
  document.body.classList.remove('pdf-view');
  state.onPdfZoomChanged = state.onPdfConfigChanged = state.pdfFlow = state.pdfViewer = null;
  state.translatable = false; state.docLang = '';
}

async function renderLocalSource(file, fileName, kind, ext, seq) {
  const isWeb = !window.readerNative?.isElectron;
  const size = typeof file?.size === 'number' ? file.size : undefined;
  const meta = `${fileName} · ${size || 0} 字节${isWeb ? ' · 浏览器本地预览' : ''}`;
  if (kind === 'markdown' || kind === 'html' || kind === 'text') {
    const info = await readLocalFileTextSmart(file);
    if (seq !== getOpenSeq()) return;
    const data = { path: fileName, size: info.size, encoding: info.encoding, text: info.text };
    if (kind === 'markdown') renderMarkdownFromData(data, '', true);
    else if (kind === 'html') renderHtmlFromData(data, '', true);
    else renderTextFromData(data, fileName, true);
  } else if (kind === 'docx' || kind === 'sheet') {
    await ensureLib([kind === 'docx' ? 'mammoth' : 'XLSX']);
    const buf = await file.arrayBuffer();
    if (seq !== getOpenSeq()) return;
    if (kind === 'docx') await renderDocxBuffer(buf, fileName, seq, true);
    else renderSheetBuffer(buf, fileName, true);
  } else if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf') {
    const blobUrl = (state.activeBlobUrl = URL.createObjectURL(file));
    if (kind === 'image') renderImageFile(fileName, blobUrl, meta, size);
    else if (kind === 'video') renderVideoFile(fileName, blobUrl, meta, size);
    else if (kind === 'audio') renderAudioFile(fileName, blobUrl, meta, size);
    else renderLocalPdfBlob(fileName, blobUrl, file, seq);
  } else if (kind === 'pptx') {
    setStatusBar({ path: fileName, name: fileName, size, format: 'PPTX', localPreview: true });
    renderUnsupported(fileName, 'PPT 暂不支持内联预览', 'PPTX 是二进制压缩包格式，浏览器端没有可靠且轻量的渲染方案，因此这里不做内联预览。', true);
  } else {
    setStatusBar({ path: fileName, name: fileName, size, format: ext ? ext.toUpperCase() : '', localPreview: true });
    renderUnsupported(fileName, '暂不支持预览此格式', `无法识别的文件类型：${ext ? '.' + ext : (fileName || '(无扩展名)')}。`, true);
  }
}

async function openDocument(source, opts = {}) {
  const isLocal = Boolean(opts.isLocal), fileObj = isLocal ? source : null, filePath = isLocal ? source?.name : source;
  if (!filePath || typeof filePath !== 'string') return false;
  await flushCompanionNote();
  const seq = nextOpenSeq(), prevFile = state.currentFile, prevIsWebLocal = state.isWebLocalFile;
  if (prevFile && (isLocal || prevFile !== filePath)) {
    if (!opts.fromTab) captureActiveTabSnapshot();
    if (!isLocal && !opts.fromTab && !opts.restoreJump && !prevIsWebLocal) pushJumpPoint(baseName(prevFile));
    if (!prevIsWebLocal) saveScroll(prevFile);
  }
  teardownView({ prevFile, prevIsWebLocal, nextFile: filePath, skipDomCache: Boolean(opts.fromCloseTab) });
  if (isLocal ? !prevIsWebLocal : dirOf(prevFile || '') !== dirOf(filePath)) bi.cache.clear();
  state.isWebLocalFile = isLocal; state.currentFile = filePath;
  if (isLocal) setCrumb(filePath, window.readerNative?.isElectron ? '本地文件' : '浏览器本地文件预览', filePath);
  else { setCrumb(baseName(filePath), dirOf(filePath), filePath); syncRootState(dirOf(filePath)); touchContinue(filePath); }
  document.body.classList.remove('sidebar-open');
  window.__reader.ready = false; window.__reader.stats = null;

  const c = $('#content'), ext = extOf(filePath), kind = kindOf(filePath), prefetched = Boolean(opts.usePrefetchedCache);
  let useCache = !isLocal && Boolean(prefetched || (opts.fromTab && !opts.fromAutoReload));
  const cachedDomCand = useCache && !prefetched && (kind === 'markdown' || kind === 'html' || kind === 'text');
  if (!cachedDomCand) c.innerHTML = '<div class="welcome"><h1>正在载入…</h1></div>';
  if (useCache && !prefetched) {
    const changed = await checkTabFreshness(filePath);
    if (seq !== getOpenSeq()) return false;
    if (changed) { useCache = false; invalidateCachedText(filePath); }
  }
  if (!useCache || opts.fromAutoReload || prefetched) invalidateCachedDomView(filePath);
  const isAnnotatable = (isLocal ? ANNOTATABLE_LOCAL : ANNOTATABLE_DISK).has(kind);
  if (kind !== 'video' && kind !== 'audio') clearCompanionNoteView();
  if (!isAnnotatable) clearAnnotationsView();

  let ok = true;
  const cachedDom = cachedDomCand && useCache ? getCachedDomView(filePath) : null;
  if (!cachedDom && cachedDomCand) c.innerHTML = '<div class="welcome"><h1>正在载入…</h1></div>';
  try {
    if (isLocal) await renderLocalSource(fileObj, filePath, kind, ext, seq);
    else if (cachedDom) {
      c.innerHTML = ''; c.appendChild(cachedDom.frag);
      state.translatable = Boolean(cachedDom.translatable); state.docLang = cachedDom.docLang || '';
      state.lightboxItems = Array.isArray(cachedDom.lightboxItems) ? cachedDom.lightboxItems.slice() : [];
      setStatusBar(cachedDom.statusInfo || { path: filePath, name: baseName(filePath) });
      kind === 'text' ? clearToc() : buildToc();
    } else if (kind === 'markdown') await renderMarkdown(filePath, seq, { useCache });
    else if (kind === 'html') await renderHtml(filePath, seq, { useCache });
    else if (kind === 'docx') await renderDocx(filePath, seq);
    else if (kind === 'sheet') await renderSheet(filePath, seq);
    else if (kind === 'pptx') renderUnsupported(filePath, 'PPT 暂不支持内联预览', 'PPTX 是二进制压缩包格式，浏览器端没有可靠且轻量的渲染方案，因此这里不做内联预览。');
    else if (kind === 'epub') ok = await renderEpub(filePath, opts);
    else if (kind === 'pdf') renderPdf(filePath);
    else if (kind === 'image') renderImageFile(filePath);
    else if (kind === 'video') renderVideoFile(filePath);
    else if (kind === 'audio') renderAudioFile(filePath);
    else if (kind === 'text') await renderTextFile(filePath, seq, { useCache });
    else renderUnsupported(filePath, '暂不支持预览此格式', `无法识别的文件类型：${ext ? '.' + ext : (baseName(filePath) || '(无扩展名)')}。你可以下载后使用其他程序打开。`);
  } catch (e) {
    if (seq !== getOpenSeq()) return false;
    ok = false;
    (e?.status === 413 || e?.code === 'too-large') ? renderTooLarge(filePath, e, isLocal) : renderError(e, filePath, isLocal ? () => openWebLocalFile(fileObj) : undefined);
  }
  if (seq !== getOpenSeq()) return false;
  if (!opts.skipTabRegister) registerTabForFile(isLocal ? { path: filePath, title: filePath, kind, isWebLocal: true, fileObj } : { path: filePath, title: baseName(filePath), kind, isWebLocal: false });

  let restoredExtra = false;
  if (ok && !isLocal && opts.restoreJump) { await applyJumpLocation(opts.restoreJump); restoredExtra = true; }
  else if (ok && opts.tabSnapshot) restoredExtra = await applyTabSnapshot(opts.tabSnapshot, () => seq === getOpenSeq());
  if (seq !== getOpenSeq()) return false;

  const restoredY = restoredExtra ? (window.scrollY || 0) : (isLocal ? (window.scrollTo({ top: 0, left: 0, behavior: 'instant' }), 0) : restoreScroll(filePath));
  await settleImages();
  if (seq !== getOpenSeq()) return false;
  if (!isLocal && !restoredExtra && Math.abs((window.scrollY || 0) - restoredY) < 2) restoreScroll(filePath);
  updateStats(); updateProgress(); window.__reader.ready = true;

  if (ok) {
    if (!isLocal) writeStore(LS.lastFile, filePath);
    if (isAnnotatable) loadAnnotationsForDoc({ filePath, docKind: kind, isLocal });
    onActiveFileChanged(); onVocabDocChanged();
    if (!isLocal) { recordFileFingerprint(filePath); apiPost('/api/vocab/relocate', { filePath }).then((r) => { if (r?.updated > 0) loadVocab(); }).catch(() => {}); }
  } else if (!opts.fromAutoReload) clearAnnotationsView();

  if (ok && !isLocal && state.translatable && !opts.tabSnapshot?.bilingualMode) {
    let pref = 'off'; try { pref = localStorage.getItem(LS.bilingual) || 'off'; } catch (_) {}
    if (pref === 'dual' || pref === 'zh') {
      if (!state.docLang) state.docLang = guessDocLang($('#content').textContent.slice(0, 2000));
      setBilingualMode(pref, { autoResume: true });
    }
  }
  return ok;
}

const openFile = (filePath, opts) => openDocument(filePath, opts);
const openWebLocalFile = (file, opts) => openDocument(file, { ...opts, isLocal: true });
function openPath(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return Promise.resolve(false);
  const dir = dirOf(p); if (dir && dir !== state.root) syncRootState(dir);
  return openFile(p);
}

async function resetViewForVirtual(vPath, crumbTitle) {
  await flushCompanionNote();
  const seq = nextOpenSeq();
  teardownView({ prevFile: state.currentFile, prevIsWebLocal: state.isWebLocalFile, nextFile: vPath, skipDomCache: true, keepOnboarding: true });
  state.isWebLocalFile = true; state.currentFile = vPath;
  setCrumb(crumbTitle, '内置离线演示', vPath);
  return seq;
}

async function renderOnboardingGuide(md, info = {}) {
  const vPath = info.virtualPath || '__onboarding__/welcome-guide.md', seq = await resetViewForVirtual(vPath, 'FolioPrism 交互式上手指南');
  clearCompanionNoteView();
  renderMarkdownFromData({ path: 'FolioPrism 上手指南.md', size: String(md || '').length, encoding: 'utf-8', text: md || '' }, '', false);
  setStatusBar({ path: 'FolioPrism 上手指南.md', name: 'FolioPrism 上手指南.md', size: String(md || '').length, encoding: 'utf-8', format: 'Markdown' });
  if (info.resolvedDiagramUrl) $$('#content img').forEach((img) => { if (/guide-diagram\.svg/i.test(img.getAttribute('src') || '')) img.src = info.resolvedDiagramUrl; });
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  await settleImages();
  if (seq !== getOpenSeq()) return false;
  updateStats(); updateProgress(); window.__reader.ready = true;
  loadAnnotationsForDoc({ filePath: vPath, docKind: 'markdown', isLocal: true });
  return true;
}

async function renderOnboardingAudio(info = {}) {
  const vPath = info.virtualPath || '__onboarding__/demo-clip.wav';
  await resetViewForVirtual(vPath, info.title || '演示音频');
  clearAnnotationsView();
  renderAudioFile(vPath, info.url || '/assets/assets/onboarding/demo-clip.wav', info.title || 'FolioPrism 演示音频 · 支持 Alt+T 打点笔记');
  setStatusBar({ path: vPath, name: info.title || 'demo-clip.wav', format: '音频 (WAV)' });
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  updateStats(); updateProgress(); window.__reader.ready = true;
  return true;
}

function updateStats() {
  const c = $('#content'), imgs = $$('img', c);
  return (window.__reader.stats = {
    file: state.currentFile, imgs: imgs.length, broken: imgs.filter((i) => i.complete && i.naturalWidth === 0).length,
    pending: imgs.filter((i) => !i.complete).length, imgErrors: $$('.img-error', c).length, tocItems: $$('#toc a').length,
    codeBlocks: $$('pre', c).length, copyButtons: $$('button.code-copy', c).length,
    videoEmbeds: $$('iframe[src*="player.bilibili.com"], iframe[src*="youtube.com/embed"]', c).length,
    treeFiles: 0, mdFiles: 0, translations: $$('.trans-block', c).length, bilingualMode: bi.mode,
    progress: $('#progress > i').style.width, theme: document.body.dataset.theme,
    rects: {
      imgs: imgs.length,
      first: imgs.length ? { complete: imgs[0].complete, nw: imgs[0].naturalWidth, src: imgs[0].currentSrc || imgs[0].src } : null,
      last: imgs.length ? { complete: imgs[imgs.length - 1].complete, nw: imgs[imgs.length - 1].naturalWidth } : null,
    },
  });
}

function showWelcome() {
  nextOpenSeq();
  teardownView({ prevFile: state.currentFile, prevIsWebLocal: state.isWebLocalFile, nextFile: '', skipDomCache: true });
  clearCompanionNoteView(); clearAnnotationsView(); clearRightPanel(); syncCurrentFileStar(); onVocabDocChanged();
  state.isWebLocalFile = false; state.currentFile = ''; setCrumb('', '', ''); setStatusBar({ name: '就绪', path: '', format: '' }); clearToc('打开文档后显示目录');
  $('#content').innerHTML = '<div class="welcome"><h1>FolioPrism <span class="brand-zh">棱阅</span></h1><p class="muted">请通过顶部菜单「文件 → 打开文件…」（Ctrl+O）、拖拽文件到窗口，或从左侧「继续阅读」打开文档。</p><div class="welcome-actions"><button id="btn-welcome-onboarding" type="button" class="btn btn-primary">打开交互式上手指南</button></div></div>';
  $('#btn-welcome-onboarding')?.addEventListener?.('click', () => openOnboardingGuide({ force: true }));
  window.__reader.ready = true; updateStats();
}

async function fetchConfigWithRetry() {
  let err = null;
  for (let i = 0; i < 3; i++) {
    try { return await api('/api/config'); }
    catch (e) { err = e; if (i < 2) await new Promise((r) => setTimeout(r, 600 * (i + 1))); }
  }
  throw err;
}

async function boot() {
  installStateSyncBridge();
  const cfgPromise = fetchConfigWithRetry().then((cfg) => ({ cfg }), (err) => ({ err }));
  const launchPromise = window.readerNative?.initialFile?.().then((f) => f || '', () => '') ?? Promise.resolve('');
  const bootHydrate = await hydrateStateFromServer();

  runWithoutSyncPush(() => {
    initPrefs(); initLightbox(); initNav(); initTranslate(); initRightPanel();
    initCompanionNote(); initAnnotations(); initWordTip(); initTts(); initFind();
    initCommandPalette({
      openFile,
      commands: [
        { title: '切换双语对照模式', keywords: 'bilingual translate 翻译', hint: '双语/原文切换', run: () => setBilingualMode(bi.mode === 'off' ? 'dual' : 'off') },
        { title: '打开翻译与引擎设置', keywords: 'settings config 设置', hint: '模型/术语表/引擎', run: () => openTranslateSettings() },
        { title: '打开批注/生词右侧面板', keywords: 'vocab annotations 批注 生词', hint: '右侧栏', run: () => (toggleRightPanel() || toggleVocabPanel() || toggleCompanionNote()) },
      ],
    });
    initTabs(); initJumpHistory(); initOnboarding(); initVocab(); initWorkspace(); initVideoProgress(); initAutoReload(); renderContinue();
  });

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  window.addEventListener('beforeunload', () => {
    captureActiveTabSnapshot(); flushCompanionNote({ keepalive: true });
    if (state.currentFile && !state.isWebLocalFile) saveScroll(state.currentFile);
    flushStateSync({ keepalive: true }); destroyStateSync(); revokeActiveBlobUrl();
  });

  const bootSeq = getOpenSeq(), [cfgRes, launchFile] = await Promise.all([cfgPromise, launchPromise]);
  if (cfgRes.err) return renderError(cfgRes.err, '(无法连接本地服务 /api/config)', () => location.reload());
  state.config = cfgRes.cfg;
  if (!bootHydrate.available) await recoverStateSync();

  let lastRoot = '', lastFile = '';
  try { lastRoot = localStorage.getItem(LS.lastRoot) || ''; lastFile = localStorage.getItem(LS.lastFile) || ''; } catch (_) {}
  syncRootState(launchFile ? dirOf(launchFile) : (lastRoot || (lastFile ? dirOf(lastFile) : '') || state.config.defaultRoot));
  if (!state.currentFile) state.currentFile = launchFile || lastFile || '';
  const persistedTabs = loadPersistedTabs();
  if (persistedTabs.items.length) setTabsForBoot(persistedTabs.items, launchFile || persistedTabs.activePath || lastFile);
  if (getOpenSeq() !== bootSeq) return;

  const fallback = state.config.defaultFile, target = launchFile || persistedTabs.activePath || lastFile || '';
  if (target) {
    let opened = await openFile(target);
    if (!opened) {
      try { localStorage.removeItem(LS.lastFile); } catch (_) {}
      if (fallback && target !== fallback) opened = await openFile(fallback);
      if (!opened) showWelcome();
    }
  } else if (shouldAutoOpenOnboarding({ launchFile, lastFile })) {
    if (!(await openOnboardingGuide({ auto: true })) && !(fallback && await openFile(fallback))) showWelcome();
  } else if (!(fallback && await openFile(fallback))) showWelcome();
}

window.__reader = {
  ready: false, stats: null, state, formats, lib, sanitizeHtml, basicSanitize,
  stateSync: { stats: getStateSyncStats, conflicts: getStateSyncConflicts, clearConflicts: clearStateSyncConflicts, setConflictResolver: setStateConflictResolver, flush: flushStateSync, hydrate: hydrateStateFromServer, recover: recoverStateSync, destroy: destroyStateSync },
  autoReload: { check: checkCurrentFileForReload, forceReload: forceReloadCurrentFile, state: getAutoReloadState },
  openCommandPalette, openFile, openLocalFile: openWebLocalFile, setRoot, refreshStats: updateStats,
  reload: () => (state.currentFile && !state.isWebLocalFile ? (invalidateCachedText(state.currentFile), openFile(state.currentFile)) : Promise.resolve()),
  tabs: { state: getTabsState, activate: activateTab, close: closeTab, reopen: reopenLastClosedTab, reorder: reorderTab },
  jumpHistory: { state: getJumpHistoryState, push: pushJumpPoint, back: jumpBack, forward: jumpForward, clear: clearJumpHistory },
  vocab: { state: getVocabState, toggle: toggleVocabWord, has: hasVocabWord },
  workspace: { state: getWorkspaceState, toggleFavorite, setOutlineListTab },
  onboarding: { state: getOnboardingState, open: openOnboardingGuide, openAudio: openOnboardingAudio, notifyStep: notifyOnboardingStep },
  settings: { setTab: setSettingsTab, applyPreset: applyProviderPreset, testConnection: testTranslateConnection, appendGlossaryTerm },
  bilingual: { mode: () => bi.mode, setMode: setBilingualMode, translate: translateCurrent },
  pdfFlow: () => state.pdfFlow, pdfViewer: () => state.pdfViewer, openTranslateSettings, stepFont, stepPdfZoom, applySystemTextScale,
  tts: { state: tts, get lastMetric() { return tts.lastMetric; }, splitChunks: splitTtsChunks, start: startArticle, stop: stopTts, speak: speakOne },
};

registerActions({
  openFile, openPath, openWebLocalFile, openLightbox, openTranslateSettings, stepPdfZoom, touchContinue, updateProgress,
  hideWordTip, isWordTipDragging, clearLookupCache, enhanceTts, makeTtsButton, isTtsActive: () => tts.mode !== 'idle',
  stopTts, startArticle, ttsClean, splitLongPiece, readableTranslationText, detectDocLanguage, guessDocLang, localeForText,
  targetLang, shouldSkipTranslation, splitSentences, setTranslatedNodeText, getBiCache: () => bi.cache, getBiMode: () => bi.mode,
  setBilingualMode, resetBilingualAfterConfigChange, onMediaOpened: onMediaOpenedForCompanion, toggleCompanionNote,
  lookupSelection: lookupTextAtRect, speakOne, onDocContentMutated, showWelcome, pushJumpPoint, getCachedText, setCachedText,
  openOnboardingGuide, renderOnboardingGuide, renderOnboardingAudio, notifyOnboardingStep, hasVocabWord, toggleVocabWord,
  touchVocabLookup, syncWordTipVocabButton, appendGlossaryTerm, setStatusBar,
});

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
