/* ==========================================================================
   FolioPrism（棱阅）—— 批注与高亮的阅读序 Markdown 格式化与导出
   ========================================================================== */

import { baseName, toast } from '../core/dom.js';
import { sortAnnotationsInReadingOrder } from './annotation-anchor.js';

const COLOR_LABELS = {
  'anno-yellow': '黄色高亮',
  'anno-green': '绿色高亮',
  'anno-blue': '蓝色高亮',
  'anno-pink': '粉色高亮',
};

const DOC_KIND_LABELS = {
  markdown: 'Markdown',
  html: 'HTML',
  docx: 'Word (DOCX)',
  pdf: 'PDF 流式双语',
};

function hasMappedRange(rangeMap, id) {
  if (!rangeMap) return null;
  if (typeof rangeMap.has === 'function') return rangeMap.has(id);
  return Object.prototype.hasOwnProperty.call(rangeMap, id) && Boolean(rangeMap[id]);
}

function formatLocation(anchor) {
  const a = anchor || {};
  const parts = [];
  if (a.page && a.page > 0) parts.push('第 ' + a.page + ' 页');
  if (a.headingText) parts.push('章节「' + a.headingText + '」');
  if (!parts.length) {
    if (Number.isFinite(a.blockIndex)) parts.push('第 ' + (a.blockIndex + 1) + ' 段');
    else parts.push('正文');
  }
  return parts.join(' · ');
}

function toBlockquote(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => '> ' + line)
    .join('\n');
}

function formatExportTime(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (Number.isNaN(d.getTime())) return new Date().toISOString();
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

export function buildAnnotationsMarkdown({ filePath = '', docKind = '', items = [], rangeMap = null, exportedAt = null } = {}) {
  const ordered = sortAnnotationsInReadingOrder(items, rangeMap);
  const name = filePath ? baseName(filePath) : '未命名文档';
  const kindLabel = DOC_KIND_LABELS[docKind] || (docKind || '文档');
  const lines = [
    '# 文档批注与高亮：' + name,
    '',
    '- 来源文件：`' + (filePath || '浏览器本地文件') + '`',
    '- 文档类型：' + kindLabel,
    '- 导出时间：' + formatExportTime(exportedAt),
    '- 批注数量：' + ordered.length,
    '',
  ];

  if (!ordered.length) {
    lines.push('_暂无批注与高亮。_', '');
    return lines.join('\n');
  }

  ordered.forEach((item, idx) => {
    const mapped = hasMappedRange(rangeMap, item.id);
    const isUnanchored = mapped === null ? item.anchored === false : !mapped;
    const loc = formatLocation(item.anchor);
    const colorLabel = COLOR_LABELS[item.color] || '高亮';
    const marker = isUnanchored ? ' [已脱锚]' : '';

    lines.push('## ' + (idx + 1) + '. ' + loc + '（' + colorLabel + '）' + marker);
    lines.push('');
    lines.push(toBlockquote(item.quote || ''));
    lines.push('');

    const tr = String(item.translation || '').trim();
    if (tr) {
      lines.push('**译文快照：**');
      lines.push('');
      lines.push(toBlockquote(tr));
      lines.push('');
    }

    const note = String(item.note || '').trim();
    if (note) {
      lines.push('**我的批注：**');
      lines.push('');
      lines.push(note);
      lines.push('');
    }
  });

  return lines.join('\n');
}

export async function copyAnnotationsMarkdown(opts) {
  const markdown = buildAnnotationsMarkdown(opts);
  let ok = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(markdown);
      ok = true;
    } else if (typeof document !== 'undefined' && document.body) {
      const ta = document.createElement('textarea');
      ta.value = markdown;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = Boolean(document.execCommand && document.execCommand('copy'));
      ta.remove();
    }
  } catch (_) {
    ok = false;
  }
  if (ok) toast('已复制批注 Markdown');
  else toast('复制失败，请使用导出 .md 文件', 'warn');
  return { ok, markdown };
}

export function downloadAnnotationsMarkdown(opts) {
  const markdown = buildAnnotationsMarkdown(opts);
  const rawName = opts && opts.filePath ? baseName(opts.filePath) : 'annotations';
  const stem = rawName.replace(/\.[^.]+$/, '') || 'annotations';
  const fileName = stem + '-annotations.md';

  if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof document !== 'undefined') {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    if (document.body) document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
      try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
    }, 1000);
    toast('已导出 ' + fileName);
  }
  return { ok: true, fileName, markdown };
}
