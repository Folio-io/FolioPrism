'use strict';

/** 纯 Node 原生 PDF 文本/版面结构化抽取与语言校验（pdfjs-dist + shared/pdf_layout，零 Python 依赖） */
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const pdfLayout = require(path.join(__dirname, '..', 'shared', 'pdf_layout'));

let pdfjsModPromise = null;

function resolveVendorDir() { return path.join(__dirname, '..', 'renderer', 'vendor'); }

function resolvePdfjsRoot() {
  const local = path.join(__dirname, '..', '..', 'node_modules', 'pdfjs-dist');
  if (fs.existsSync(path.join(local, 'legacy', 'build', 'pdf.mjs'))) return local;
  try { return path.dirname(require.resolve('pdfjs-dist/package.json')); } catch (_) { return local; }
}

function pickAssetDir(rootDir, rootSub, vendorSub) {
  const fromRoot = path.join(rootDir, rootSub);
  if (fs.existsSync(fromRoot)) return fromRoot;
  const fromVendor = path.join(resolveVendorDir(), vendorSub);
  return fs.existsSync(fromVendor) ? fromVendor : '';
}

async function loadNodePdfjs() {
  if (!pdfjsModPromise) {
    const root = resolvePdfjsRoot();
    const legacyEntry = path.join(root, 'legacy', 'build', 'pdf.mjs');
    const vendorDir = resolveVendorDir();
    const vendorEntry = path.join(vendorDir, 'pdf.min.mjs');
    const useVendor = !fs.existsSync(legacyEntry) && fs.existsSync(vendorEntry);
    const entry = useVendor ? vendorEntry : legacyEntry;
    pdfjsModPromise = import(pathToFileURL(entry).href).then((mod) => {
      if (useVendor && mod?.GlobalWorkerOptions) {
        const worker = path.join(vendorDir, 'pdf.worker.min.mjs');
        if (fs.existsSync(worker)) mod.GlobalWorkerOptions.workerSrc = pathToFileURL(worker).href;
      }
      return mod;
    }).catch((err) => {
      pdfjsModPromise = null;
      throw err;
    });
  }
  return pdfjsModPromise;
}

function validatePdfInputPath(file) {
  const raw = String(file || '').trim();
  if (!raw || raw.includes('\0') || /^[\r\n]|^-/.test(raw)) {
    throw Object.assign(new Error('无效的 PDF 文件路径'), { code: 'bad-request' });
  }
  const resolved = path.resolve(raw);
  let st;
  try { st = fs.statSync(resolved); }
  catch (_) { throw Object.assign(new Error('PDF 文件不存在：' + resolved), { code: 'not-found' }); }
  if (!st.isFile() || path.extname(resolved).toLowerCase() !== '.pdf') {
    throw Object.assign(new Error('目标不是有效的 PDF 文件'), { code: 'bad-request' });
  }
  return resolved;
}

function collectNodePageFonts(page, tc) {
  const fonts = Object.create(null);
  const objs = page?.commonObjs;
  if (!objs || typeof objs.has !== 'function' || typeof objs.get !== 'function') return fonts;
  const seen = new Set();
  if (tc?.styles) for (const k of Object.keys(tc.styles)) seen.add(k);
  for (const it of tc?.items || []) if (it?.fontName) seen.add(it.fontName);
  for (const fk of seen) {
    try {
      if (!objs.has(fk)) continue;
      const f = objs.get(fk);
      if (f && typeof f === 'object') {
        fonts[fk] = {
          name: f.name || '', loadedName: f.loadedName || '',
          bold: Boolean(f.bold), italic: Boolean(f.italic), black: Boolean(f.black),
          fallbackName: f.fallbackName || '', isType3Font: Boolean(f.isType3Font),
        };
      }
    } catch (_) {}
  }
  return fonts;
}

function createPdf({ configStore, detectLanguage }) {
  const { pdfLangCode, langInfo } = configStore;

  async function extractPdfPages(file, opts) {
    const resolved = validatePdfInputPath(file);
    const pdfjs = await loadNodePdfjs();
    const pdfjsRoot = resolvePdfjsRoot();
    const cmapDir = pickAssetDir(pdfjsRoot, 'cmaps', 'pdfjs-cmaps');
    const stdFontDir = pickAssetDir(pdfjsRoot, 'standard_fonts', 'pdfjs-standard-fonts');
    const wasmDir = pickAssetDir(pdfjsRoot, 'wasm', 'pdfjs-wasm');
    const data = new Uint8Array(await fs.promises.readFile(resolved));

    const docOpts = {
      data,
      fontExtraProperties: true,
      isEvalSupported: false,
      useSystemFonts: true,
      verbosity: 0,
    };
    if (cmapDir) { docOpts.cMapUrl = pathToFileURL(cmapDir).href + '/'; docOpts.cMapPacked = true; }
    if (stdFontDir) docOpts.standardFontDataUrl = pathToFileURL(stdFontDir).href + '/';
    if (wasmDir) docOpts.wasmUrl = pathToFileURL(wasmDir).href + '/';

    const task = pdfjs.getDocument(docOpts);
    const doc = await task.promise;
    const maxPages = Number(opts?.maxPages) > 0 ? Math.min(doc.numPages, Math.floor(Number(opts.maxPages))) : doc.numPages;
    const pages = [];
    try {
      for (let p = 1; p <= maxPages; p++) {
        const page = await doc.getPage(p);
        try {
          const vp = page.getViewport({ scale: 1 });
          const [tc, opList] = await Promise.all([
            page.getTextContent({ includeMarkedContent: true }),
            typeof page.getOperatorList === 'function' ? page.getOperatorList().catch(() => null) : Promise.resolve(null),
          ]);
          const fonts = collectNodePageFonts(page, tc);
          const graphics = opList ? pdfLayout.extractPageGraphics(opList, vp, pdfjs.OPS) : undefined;
          pages.push(pdfLayout.extractPageBlocks(tc?.items || [], vp, p, { styles: tc?.styles || null, fonts, graphics }));
        } finally {
          try { page.cleanup(); } catch (_) {}
        }
      }
      if (pages.length >= 2) pdfLayout.analyzeDocumentLayout(pages);
      return pages;
    } finally {
      try { await task.destroy(); } catch (_) {}
    }
  }

  async function extractPdfText(file, opts) {
    const pages = await extractPdfPages(file, opts);
    return pages.map((pg) => (pg.blocks || []).map((b) => b.text).join('\n\n'));
  }

  async function detectPdfLanguage(file) {
    try {
      const texts = await extractPdfText(file, { maxPages: 3 });
      const sample = texts.slice(0, 3).join(' ').slice(0, 4000);
      return (await detectLanguage(sample, { localOnly: true })).lang || 'en';
    } catch (_) {
      return 'en';
    }
  }

  function validatePdfLanguages(configSource, detectedLang, targetLang) {
    const detectedCode = pdfLangCode(detectedLang || 'en'), targetCode = pdfLangCode(targetLang || 'zh-CN');
    const explicitSrc = Boolean(configSource && configSource !== 'auto'), sourceCode = explicitSrc ? pdfLangCode(configSource) : detectedCode;
    if (sourceCode === targetCode) {
      return { ok: false, sourceCode, targetCode, detectedCode, error: `原文语言与译文语言相同（均为 ${targetCode}），请在「翻译设置」中调整原文或译文语言。` };
    }
    if (explicitSrc && detectedCode === targetCode && detectedCode !== sourceCode) {
      const dName = (langInfo(detectedLang) || langInfo(detectedCode))?.name || detectedCode;
      const sName = langInfo(configSource)?.name || sourceCode, tName = langInfo(targetLang)?.name || targetCode;
      return {
        ok: false, sourceCode, targetCode, detectedCode,
        error: `检测到 PDF 原文为「${dName}」，与当前译文语言相同（当前设置为 ${sName} → ${tName}）。请在「翻译设置」中将原文语言改为「自动检测」并调整译文语言。`,
      };
    }
    return { ok: true, sourceCode, targetCode, detectedCode };
  }

  return { extractPdfText, extractPdfPages, detectPdfLanguage, validatePdfLanguages };
}

module.exports = { createPdf };
