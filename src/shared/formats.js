'use strict';

/**
 * FolioPrism（棱阅）—— 统一格式注册表（Node 与浏览器共享 UMD）
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FolioFormats = factory();
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function () {
  const uniq = (list) => [...new Set(list.map((v) => String(v || '').toLowerCase().trim()).filter(Boolean))];
  const GROUPS = {
    image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'],
    video: ['mp4', 'webm', 'ogv', 'mov', 'm4v', 'mkv'],
    audio: ['mp3', 'wav', 'm4a', 'flac', 'ogg'],
    docx: ['docx'],
    sheet: ['xlsx', 'xls', 'csv'],
    markdown: ['md', 'markdown'],
    html: ['html', 'htm'],
    pdf: ['pdf'],
    epub: ['epub'],
    pptx: ['pptx'],
    plainText: ['txt', 'log', 'text', 'plaintext', 'tsv'],
    code: [
      'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs',
      'go', 'rs', 'php', 'rb', 'sh', 'bat', 'ps1', 'css', 'scss', 'less', 'json', 'yaml', 'yml',
      'toml', 'ini', 'conf', 'xml', 'sql', 'vue', 'svelte', 'swift', 'kt', 'm', 'mm', 'gradle',
      'properties', 'r', 'lua', 'dart', 'pl', 'makefile', 'dockerfile',
    ],
    dotfile: [
      'env', 'gitignore', 'gitattributes', 'gitmodules', 'editorconfig',
      'npmrc', 'nvmrc', 'prettierrc', 'eslintrc', 'dockerignore', 'bashrc', 'zshrc', 'profile', 'clang-format',
    ],
  };

  const FORMAT_STYLES = {
    pdf: { key: 'pdf', color: '#dc2626', darkColor: '#f87171', icon: 'pdf' },
    markdown: { key: 'markdown', color: '#2563eb', darkColor: '#60a5fa', icon: 'markdown' },
    epub: { key: 'epub', color: '#16a34a', darkColor: '#4ade80', icon: 'epub' },
    video: { key: 'video', color: '#7c3aed', darkColor: '#a78bfa', icon: 'video' },
    code: { key: 'code', color: '#ea580c', darkColor: '#fb923c', icon: 'code' },
    audio: { key: 'audio', color: '#0891b2', darkColor: '#22d3ee', icon: 'audio' },
    default: { key: 'default', color: '#64748b', darkColor: '#94a3b8', icon: 'file' },
  };

  const TEXT_GROUPS = new Set(['plainText', 'code', 'dotfile']);
  const EXT_TO_GROUP = new Map();
  const EXT_TO_KIND = new Map();
  const FORMAT_META = {};
  for (const [grp, exts] of Object.entries(GROUPS)) {
    const kind = TEXT_GROUPS.has(grp) ? 'text' : grp;
    const st = FORMAT_STYLES[grp] || FORMAT_STYLES.default;
    FORMAT_META[grp] = { group: grp, kind, extensions: exts.slice(), color: st.color, darkColor: st.darkColor, icon: st.icon };
    for (const e of exts) { EXT_TO_GROUP.set(e, grp); EXT_TO_KIND.set(e, kind); }
  }
  FORMAT_META.unsupported = {
    group: 'unsupported', kind: 'unsupported', extensions: [],
    color: FORMAT_STYLES.default.color, darkColor: FORMAT_STYLES.default.darkColor, icon: FORMAT_STYLES.default.icon,
  };

  const EXTENSIONLESS_TEXT_MAP = {
    makefile: 'makefile', gnumakefile: 'makefile', dockerfile: 'dockerfile',
    license: 'text', licence: 'text', readme: 'text', changelog: 'text', procfile: 'text',
    gemfile: 'rb', rakefile: 'rb', vagrantfile: 'rb', authors: 'text', contributors: 'text', notice: 'text', todo: 'text',
  };
  const EXTENSIONLESS_TEXT_NAMES = Object.keys(EXTENSIONLESS_TEXT_MAP);
  const DOTFILE_TEXT_NAMES = GROUPS.dotfile.map((e) => '.' + e);
  const TEXT_EXT = uniq([...GROUPS.markdown, ...GROUPS.plainText, ...GROUPS.code, ...GROUPS.dotfile]);
  const INLINE_RAW_EXT = new Set(uniq([
    ...GROUPS.image.filter((e) => e !== 'svg'), ...GROUPS.video, ...GROUPS.audio,
    ...GROUPS.pdf, ...GROUPS.docx, 'xlsx', 'xls', ...GROUPS.pptx,
  ]));
  const ASSET_EXT = new Set(uniq([...GROUPS.image, ...GROUPS.video, ...GROUPS.audio]));
  const OPENABLE_EXT = uniq([
    ...GROUPS.markdown, ...GROUPS.html, ...GROUPS.pdf, ...GROUPS.epub, ...GROUPS.docx, ...GROUPS.sheet,
    ...GROUPS.pptx, ...GROUPS.plainText, ...GROUPS.code, ...GROUPS.dotfile, ...GROUPS.image, ...GROUPS.video, ...GROUPS.audio,
  ]);
  const FILE_DIALOG_FILTERS = [
    { name: '可以阅读的文件', extensions: OPENABLE_EXT.slice() },
    { name: '文档与网页', extensions: uniq([...GROUPS.markdown, ...GROUPS.pdf, ...GROUPS.epub, ...GROUPS.docx, ...GROUPS.sheet, ...GROUPS.pptx, ...GROUPS.html, ...GROUPS.plainText]) },
    { name: '代码与配置文件', extensions: uniq([...GROUPS.code, ...GROUPS.dotfile]) },
    { name: '图片与音视频', extensions: uniq([...GROUPS.image, ...GROUPS.video, ...GROUPS.audio]) },
    { name: '所有文件', extensions: ['*'] },
  ];
  const ASSOC_SKIP = new Set(['m', 'mm', 'gradle', 'properties', 'makefile', 'dockerfile']);
  const FILE_ASSOCIATION_EXTS = uniq([
    ...GROUPS.markdown, ...GROUPS.plainText, ...GROUPS.pdf, ...GROUPS.epub, ...GROUPS.docx, ...GROUPS.sheet,
    ...GROUPS.html, ...GROUPS.code.filter((e) => !ASSOC_SKIP.has(e)), ...GROUPS.image, ...GROUPS.video, ...GROUPS.audio,
  ]);

  function baseNameOf(filePath) {
    const raw = String(filePath || '').trim();
    if (!raw) return '';
    if (/^[A-Za-z]:[\\/]*$/.test(raw)) return raw[0] + ':';
    const parts = raw.replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || '';
  }

  function dirOf(filePath) {
    const raw = String(filePath || '').trim();
    if (!raw) return '';
    if (/^[A-Za-z]:[\\/]*$/.test(raw)) return raw[0] + ':\\';
    const s = raw.replace(/[\\/]+$/, '');
    if (/^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+$/.test(s)) return s.replace(/\//g, '\\');
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    if (i < 0) return s;
    if (i === 0) return s[0] === '/' ? '/' : s[0] + '\\';
    const head = s.slice(0, i);
    return /^[A-Za-z]:$/.test(head) ? head + '\\' : head;
  }

  function extOf(filePath) {
    const lower = baseNameOf(filePath).toLowerCase();
    if (!lower) return '';
    if (lower === '.env' || lower.startsWith('.env.')) return 'env';
    for (const rc of ['eslintrc', 'prettierrc']) {
      if (lower === '.' + rc || lower.startsWith('.' + rc + '.')) {
        const tail = lower.slice(rc.length + 2);
        return tail && EXT_TO_GROUP.get(tail) === 'code' ? tail : rc;
      }
    }
    if (lower.startsWith('.') && EXT_TO_GROUP.get(lower.slice(1)) === 'dotfile') return lower.slice(1);
    if (Object.prototype.hasOwnProperty.call(EXTENSIONLESS_TEXT_MAP, lower)) return EXTENSIONLESS_TEXT_MAP[lower];
    if (lower.startsWith('dockerfile.')) return 'dockerfile';
    const dot = lower.lastIndexOf('.');
    const ext = dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : '';
    return /^[a-z0-9_-]+$/.test(ext) ? ext : '';
  }

  const kindOf = (filePath) => EXT_TO_KIND.get(extOf(filePath)) || 'unsupported';
  const isTextFile = (filePath) => kindOf(filePath) === 'text';
  const hljsLangFor = (filePath) => { const e = extOf(filePath); return !e || EXT_TO_GROUP.get(e) === 'plainText' ? '' : e; };

  function serverKindFor(filePathOrExt) {
    const raw = String(filePathOrExt || '').trim();
    const ext = /[.\\/]/.test(raw) ? extOf(raw) : (EXTENSIONLESS_TEXT_MAP[raw.toLowerCase()] || raw.toLowerCase());
    const grp = EXT_TO_GROUP.get(ext);
    return grp === 'markdown' ? 'markdown' : (grp === 'code' || grp === 'html' || grp === 'dotfile' ? 'code' : 'text');
  }

  function formatStyleOf(filePathOrGroup, fallbackKind) {
    const raw = String(filePathOrGroup || '').trim();
    if (raw) {
      if (!/[.\\/]/.test(raw)) {
        const lower = raw.toLowerCase();
        if (Object.prototype.hasOwnProperty.call(FORMAT_STYLES, lower)) return FORMAT_STYLES[lower];
        if (Object.prototype.hasOwnProperty.call(FORMAT_META, lower)) return FORMAT_STYLES[lower] || FORMAT_STYLES.default;
      }
      const grp = EXT_TO_GROUP.get(extOf(raw));
      if (grp) return FORMAT_STYLES[grp] || FORMAT_STYLES.default;
    }
    const fb = String(fallbackKind || '').trim().toLowerCase();
    if (fb && Object.prototype.hasOwnProperty.call(FORMAT_STYLES, fb)) return FORMAT_STYLES[fb];
    return FORMAT_STYLES.default;
  }

  return {
    IMAGE_EXT: GROUPS.image, VIDEO_EXT: GROUPS.video, AUDIO_EXT: GROUPS.audio, DOCX_EXT: GROUPS.docx,
    SHEET_EXT: GROUPS.sheet, MARKDOWN_EXT: GROUPS.markdown, HTML_EXT: GROUPS.html, PDF_EXT: GROUPS.pdf,
    EPUB_EXT: GROUPS.epub, PPTX_EXT: GROUPS.pptx, PLAIN_TEXT_EXT: GROUPS.plainText, CODE_EXT: GROUPS.code,
    DOTFILE_EXT: GROUPS.dotfile, TEXT_EXT, EXTENSIONLESS_TEXT_NAMES, DOTFILE_TEXT_NAMES,
    INLINE_RAW_EXT, ASSET_EXT, OPENABLE_EXT, FILE_DIALOG_FILTERS, FILE_ASSOCIATION_EXTS,
    FORMAT_STYLES, FORMAT_META,
    baseNameOf, dirOf, extOf, kindOf, isTextFile, serverKindFor, hljsLangFor, formatStyleOf,
  };
});
