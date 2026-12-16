/* ==========================================================================
   FolioPrism（棱阅）—— 本地渲染库探测与按需懒加载（零 CDN 依赖）
   ========================================================================== */

import { toast } from './dom.js';

export const lib = { marked: null, hljs: null, mammoth: null, XLSX: null, dompurify: null, pdfjs: null };

const SPECS = {
  marked: { label: 'Markdown 渲染', get: () => window.marked, ok: (v) => typeof v.parse === 'function' || typeof v === 'function' },
  hljs: { label: '代码高亮', get: () => window.hljs, ok: (v) => typeof v.highlightElement === 'function', src: '/vendor/highlight.min.js' },
  mammoth: { label: 'Word 解析', get: () => window.mammoth, ok: (v) => typeof v.convertToHtml === 'function', src: '/vendor/mammoth.browser.min.js' },
  XLSX: { label: 'Excel 解析', get: () => window.XLSX, ok: (v) => typeof v.read === 'function', src: '/vendor/xlsx.full.min.js' },
  dompurify: { label: 'HTML 消毒', get: () => window.DOMPurify, ok: (v) => typeof v.sanitize === 'function' },
  pdfjs: { label: 'PDF 解析', get: () => window.pdfjsLib, ok: (v) => typeof v.getDocument === 'function' },
};

export const LIB_LABEL = Object.fromEntries(Object.entries(SPECS).map(([k, v]) => [k, v.label]));
const loadingScripts = new Map();

export function grabLib(name) {
  const sp = SPECS[name];
  if (!sp) return null;
  const v = sp.get();
  return v && sp.ok(v) ? v : null;
}

function loadLocalScript(src) {
  if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') return Promise.resolve(false);
  if (typeof location === 'undefined' || !/^https?:$/i.test(location.protocol || '')) return Promise.resolve(false);
  if (loadingScripts.has(src)) return loadingScripts.get(src);
  const p = new Promise((resolve) => {
    const s = document.createElement('script');
    if (typeof s.addEventListener !== 'function') return resolve(false);
    s.src = src;
    s.async = true;
    s.addEventListener('load', () => resolve(true));
    s.addEventListener('error', () => resolve(false));
    document.head.appendChild(s);
  });
  loadingScripts.set(src, p);
  return p;
}

export async function ensureLib(names) {
  const missing = [];
  for (const n of names) {
    if (!lib[n]) lib[n] = grabLib(n);
    if (!lib[n] && SPECS[n] && SPECS[n].src) {
      await loadLocalScript(SPECS[n].src);
      lib[n] = grabLib(n);
    }
    if (!lib[n]) missing.push(LIB_LABEL[n] || n);
  }
  if (missing.length) {
    throw new Error(`本地渲染库缺失（${missing.join('、')}）。请运行 npm run setup 后重启，不要从 CDN 加载脚本。`);
  }
}

let optionalLibWarned = false;
export function warnOptionalLibsOnce() {
  if (optionalLibWarned) return;
  const missing = [];
  if (!(lib.hljs || (lib.hljs = grabLib('hljs')))) missing.push('highlight.js');
  if (!(lib.dompurify || (lib.dompurify = grabLib('dompurify')))) missing.push('DOMPurify');
  if (!missing.length) return;
  optionalLibWarned = true;
  toast(`本地增强库缺失（${missing.join('、')}），已自动降级显示；运行 npm run setup 可恢复`, 'warn');
}

export function warnMissingHljsOnce() {
  if (optionalLibWarned) return;
  optionalLibWarned = true;
  toast('代码高亮库未加载，已按纯文本显示', 'warn');
}
