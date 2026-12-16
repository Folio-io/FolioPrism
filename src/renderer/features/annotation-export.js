/* ==========================================================================
   FolioPrism（棱阅）—— 批注与高亮的阅读序 Markdown 格式化与导出
   ========================================================================== */

import { baseName, copyText, downloadTextFile, toast } from '../core/dom.js';
import { sortAnnotationsInReadingOrder } from './annotation-anchor.js';

const COLOR_LABELS = { 'anno-yellow': '黄色高亮', 'anno-green': '绿色高亮', 'anno-blue': '蓝色高亮', 'anno-pink': '粉色高亮' };
const DOC_KIND_LABELS = { markdown: 'Markdown', html: 'HTML', docx: 'Word (DOCX)', pdf: 'PDF 流式双语', epub: 'EPUB' };

const hasMappedRange = (rm, id) => (!rm ? null : typeof rm.has === 'function' ? rm.has(id) : Boolean(rm[id]));
const toBlockquote = (text) => String(text || '').replace(/\r\n?/g, '\n').split('\n').map((l) => '> ' + l).join('\n');

function formatLocation(a = {}) {
  const parts = [];
  if (a.page > 0) parts.push('第 ' + a.page + ' 页');
  if (a.headingText) parts.push('章节「' + a.headingText + '」');
  if (!parts.length) parts.push(Number.isFinite(a.blockIndex) ? '第 ' + (a.blockIndex + 1) + ' 段' : '正文');
  return parts.join(' · ');
}

function formatExportTime(ts) {
  const d = ts ? new Date(ts) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString().replace('T', ' ').slice(0, 19);
}

export function buildAnnotationsMarkdown({ filePath = '', docKind = '', items = [], rangeMap = null, exportedAt = null } = {}) {
  const ordered = sortAnnotationsInReadingOrder(items, rangeMap);
  const lines = [
    '# 文档批注与高亮：' + (filePath ? baseName(filePath) : '未命名文档'),
    '',
    '- 来源文件：`' + (filePath || '浏览器本地文件') + '`',
    '- 文档类型：' + (DOC_KIND_LABELS[docKind] || docKind || '文档'),
    '- 导出时间：' + formatExportTime(exportedAt),
    '- 批注数量：' + ordered.length,
    '',
  ];
  if (!ordered.length) return lines.concat('_暂无批注与高亮。_', '').join('\n');

  ordered.forEach((item, idx) => {
    const mapped = hasMappedRange(rangeMap, item.id);
    const marker = (mapped === null ? item.anchored === false : !mapped) ? ' [已脱锚]' : '';
    lines.push(`## ${idx + 1}. ${formatLocation(item.anchor)}（${COLOR_LABELS[item.color] || '高亮'}）${marker}`, '', toBlockquote(item.quote), '');
    const tr = String(item.translation || '').trim();
    if (tr) lines.push('**译文快照：**', '', toBlockquote(tr), '');
    const note = String(item.note || '').trim();
    if (note) lines.push('**我的批注：**', '', note, '');
  });
  return lines.join('\n');
}

export async function copyAnnotationsMarkdown(opts) {
  const markdown = buildAnnotationsMarkdown(opts);
  const ok = await copyText(markdown, '已复制批注 Markdown', '复制失败，请使用导出 .md 文件');
  return { ok, markdown };
}

export function downloadAnnotationsMarkdown(opts) {
  const markdown = buildAnnotationsMarkdown(opts);
  const stem = (opts?.filePath ? baseName(opts.filePath) : 'annotations').replace(/\.[^.]+$/, '') || 'annotations';
  const fileName = stem + '-annotations.md';
  if (downloadTextFile(markdown, fileName)) toast('已导出 ' + fileName);
  return { ok: true, fileName, markdown };
}
