/* ==========================================================================
   FolioPrism（棱阅）—— 纯 Web 模式本地 File API 读取与预览
   ========================================================================== */

import { $, escapeHtml, extOf, kindOf } from '../core/dom.js';
import { state, getOpenSeq, nextOpenSeq, saveScroll } from '../core/state.js';
import { ensureLib } from '../core/libs.js';
import { settleImages } from '../renderers/prose.js';
import {
  renderMarkdownFromData, renderHtmlFromData, renderTextFromData
} from '../renderers/markdown.js';
import { renderDocxBuffer, renderSheetBuffer } from '../renderers/office.js';
import {
  renderImageFile, renderVideoFile, renderAudioFile,
  renderUnsupported, renderTooLarge, renderError
} from '../renderers/media.js';
import { renderLocalPdfBlob } from '../renderers/pdf.js';
import { updateProgress } from './lightbox.js';
import { onVocabDocChanged } from './vocab.js';
import { onActiveFileChanged } from './workspace.js';
import { bi } from './bilingual.js';
import {
  captureActiveTabSnapshot, registerTabForFile, applyTabSnapshot
} from './tabs.js';
import { flushCompanionNote, clearCompanionNoteView } from './companion-note.js';
import { loadAnnotationsForDoc, clearAnnotationsView } from './annotations.js';

/**
 * 浏览器本地 File API 智能编码读取（与服务端 readTextSmart 对齐 UTF-8 / BOM / UTF-16 LE/BE / GBK）
 */
export async function readLocalFileTextSmart(fileObj) {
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

export function createWebLocal({ teardownView, updateStats }) {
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

  return { openWebLocalFile };
}
