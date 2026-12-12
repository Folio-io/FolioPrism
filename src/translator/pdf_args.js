'use strict';

/**
 * pdf2zh / BabelDOC 命令行参数拼装、环境变量构建、路径校验与错误诊断辅助
 */

const fs = require('node:fs');

/**
 * 按命令行规则切分 pdf.extraArgs：支持单/双引号、反斜杠转义。
 * 以前用 split(/\s+/) 会把 “D:\My Papers\font.ttf” 断成三个参数。
 */
function splitArgs(raw) {
  const out = [];
  let cur = '';
  let quote = '';
  const s = String(raw || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    // Windows 路径里的反斜杠是普通字符，只有 \" 和 \\ 才是转义
    if (ch === '\\') {
      const next = s[i + 1];
      if (quote === '"' && (next === '"' || next === '\\')) {
        cur += next;
        i++;
        continue;
      }
      if (!quote && (next === '"' || next === "'")) {
        cur += next;
        i++;
        continue;
      }
      cur += '\\';
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function isBingPdfFailureText(text) {
  const s = String(text || '');
  return (
    s.includes('[FolioPrism][bing-auth-failed]') ||
    s.includes('[FolioPrism][bing-translate-failed]') ||
    s.includes('Bing auth parse failed') ||
    s.includes('Bing translation failed') ||
    s.includes('find_sid') ||
    /\bHTTP(?:\/\d+(?:\.\d+)?)?\s+(?:401|403|429)\b/i.test(s) ||
    /\bstatus(?:\s*[:=]|\s+)(?:401|403|429)\b/i.test(s) ||
    /HTTPError.*(?:401|403|429)/i.test(s) ||
    /\bToo Many Requests\b/i.test(s) ||
    /\b403\s+Forbidden\b/i.test(s) ||
    /\b401\s+Unauthorized\b/i.test(s) ||
    /\b429\s+Too Many Requests\b/i.test(s)
  );
}

function hasExplicitBingTag(text) {
  const s = String(text || '');
  return (
    s.includes('[FolioPrism][bing-auth-failed]') ||
    s.includes('[FolioPrism][bing-translate-failed]')
  );
}

function isWrapperFailureText(text, code, spawnErr) {
  if (spawnErr) return true;
  const s = String(text || '');
  if (hasExplicitBingTag(s)) return false;
  if (s.includes('[FolioPrism][wrapper-failed]')) return true;
  if (s.includes('[FolioPrism][wrapper-patch-skipped]') && code !== 0 && !isBingPdfFailureText(s)) {
    return true;
  }
  if (
    code !== 0 &&
    !isBingPdfFailureText(s) &&
    /(?:ImportError|ModuleNotFoundError|AttributeError|SyntaxError|NameError)/.test(s)
  ) {
    return true;
  }
  return false;
}

function buildGoogleFallbackArgs(baseArgs) {
  const src = Array.isArray(baseArgs) ? baseArgs : [];
  const nextArgs = [];
  for (let i = 0; i < src.length; i++) {
    const tok = String(src[i] || '');
    if (tok === '-s' || tok === '--service') {
      if (i + 1 < src.length) i++;
      continue;
    }
    if (tok.startsWith('-s=') || tok.startsWith('--service=')) {
      continue;
    }
    nextArgs.push(src[i]);
  }
  nextArgs.push('-s', 'google');
  return nextArgs;
}

function validatePdfInputPath(file) {
  const p = String(file || '');
  if (!p) throw Object.assign(new Error('缺少文件路径'), { code: 'bad-request' });
  let st;
  try {
    st = fs.statSync(p);
  } catch (_) {
    throw Object.assign(new Error('文件不存在：' + p), { code: 'bad-request' });
  }
  if (!st.isFile() || !/\.pdf$/i.test(p)) {
    throw Object.assign(new Error('只能翻译 PDF 文件'), { code: 'bad-request' });
  }
  return p;
}

function buildPdf2zhArgs({ file, outDir, sourceCode, targetCode, service, force, extraArgs }) {
  const args = [
    file,
    '-o',
    outDir,
    '-li',
    sourceCode,
    '-lo',
    targetCode,
    '-s',
    service,
  ];
  if (force) args.push('--ignore-cache');
  if (extraArgs) {
    for (const a of splitArgs(extraArgs)) {
      if (a) args.push(a);
    }
  }
  return args;
}

function buildPdf2zhEnv(cfg, service) {
  const env = Object.assign({}, process.env, {
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    HF_ENDPOINT: cfg.hfEndpoint || 'https://hf-mirror.com',
  });
  if (service === 'openai') {
    env.OPENAI_BASE_URL = cfg.openai.baseUrl || 'https://api.deepseek.com/v1';
    env.OPENAI_API_KEY = cfg.openai.apiKey || '';
    env.OPENAI_MODEL = cfg.openai.model || 'deepseek-chat';
  }
  return env;
}

module.exports = {
  splitArgs,
  isBingPdfFailureText,
  hasExplicitBingTag,
  isWrapperFailureText,
  buildGoogleFallbackArgs,
  validatePdfInputPath,
  buildPdf2zhArgs,
  buildPdf2zhEnv,
};
