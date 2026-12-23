'use strict';

/** pdf2zh / BabelDOC 命令行参数拼装、环境变量构建、路径校验与错误诊断辅助 */
const fs = require('node:fs');
const BING_TAG_RE = /\[FolioPrism\]\[bing-(?:auth|translate)-failed\]/;
const BING_FAIL_RE = /\[FolioPrism\]\[bing-(?:auth|translate)-failed\]|Bing (?:auth parse|translation) failed|find_sid|\bHTTP(?:\/\d+(?:\.\d+)?)?\s+(?:401|403|429)\b|\bstatus(?:\s*[:=]|\s+)(?:401|403|429)\b|HTTPError.*(?:401|403|429)|\b(?:(?:429\s+)?Too Many Requests|403\s+Forbidden|401\s+Unauthorized)\b/i;
const PY_ERR_RE = /(?:Import|ModuleNotFound|Attribute|Syntax|Name)Error/;

function splitArgs(raw) {
  const out = [], s = String(raw || '');
  let cur = '', quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i], next = s[i + 1];
    if (ch === '\\') {
      if ((quote === '"' && (next === '"' || next === '\\')) || (!quote && (next === '"' || next === "'"))) { cur += next; i++; }
      else cur += '\\';
    } else if (quote) {
      if (ch === quote) quote = ''; else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } }
    else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const hasExplicitBingTag = (text) => BING_TAG_RE.test(String(text || ''));
const isBingPdfFailureText = (text) => BING_FAIL_RE.test(String(text || ''));

function isWrapperFailureText(text, code, spawnErr) {
  if (spawnErr) return true;
  const s = String(text || '');
  if (hasExplicitBingTag(s)) return false;
  if (s.includes('[FolioPrism][wrapper-failed]')) return true;
  if (code === 0 || isBingPdfFailureText(s)) return false;
  return s.includes('[FolioPrism][wrapper-patch-skipped]') || PY_ERR_RE.test(s);
}

function buildGoogleFallbackArgs(baseArgs) {
  const src = Array.isArray(baseArgs) ? baseArgs : [], out = [];
  for (let i = 0; i < src.length; i++) {
    const tok = String(src[i] || '');
    if (tok === '-s' || tok === '--service') { if (i + 1 < src.length) i++; continue; }
    if (tok.startsWith('-s=') || tok.startsWith('--service=')) continue;
    out.push(src[i]);
  }
  return [...out, '-s', 'google'];
}

function validatePdfInputPath(file) {
  const p = String(file || '');
  if (!p) throw Object.assign(new Error('缺少文件路径'), { code: 'bad-request' });
  let st;
  try { st = fs.statSync(p); } catch (_) { throw Object.assign(new Error('文件不存在：' + p), { code: 'bad-request' }); }
  if (!st.isFile() || !/\.pdf$/i.test(p)) throw Object.assign(new Error('只能翻译 PDF 文件'), { code: 'bad-request' });
  return p;
}

function buildPdf2zhArgs({ file, outDir, sourceCode, targetCode, service, force, extraArgs }) {
  const args = [file, '-o', outDir, '-li', sourceCode, '-lo', targetCode, '-s', service];
  if (force) args.push('--ignore-cache');
  if (extraArgs) args.push(...splitArgs(extraArgs).filter(Boolean));
  return args;
}

function buildPdf2zhEnv(cfg, service) {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', HF_ENDPOINT: cfg.hfEndpoint || 'https://hf-mirror.com' };
  if (service === 'openai') Object.assign(env, { OPENAI_BASE_URL: cfg.openai.baseUrl || 'https://api.deepseek.com/v1', OPENAI_API_KEY: cfg.openai.apiKey || '', OPENAI_MODEL: cfg.openai.model || 'deepseek-chat' });
  return env;
}

module.exports = {
  splitArgs, isBingPdfFailureText, hasExplicitBingTag, isWrapperFailureText,
  buildGoogleFallbackArgs, validatePdfInputPath, buildPdf2zhArgs, buildPdf2zhEnv,
};
