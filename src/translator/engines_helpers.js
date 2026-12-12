'use strict';

/**
 * 翻译引擎纯辅助工具：语言代码映射、分块切分、请求头拼装、响应解析与启发式语种识别
 */

const { LANGS, langInfo, baseLang } = require('./config');

const BING_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

const posInt = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);

function splitLong(text, max) {
  const limit = max || 1800;
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = -1;
    const window = rest.slice(0, limit);
    const m = /[.!?。！？؟۔।॥]\s|[.!?。！？؟۔।॥]$/g;
    let last = null;
    let mm;
    while ((mm = m.exec(window)) !== null) last = mm;
    if (last) cut = last.index + 1;
    else cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}

function googleEndpoints(text, target) {
  const q = encodeURIComponent(text);
  const tl = encodeURIComponent(target);
  return [
    {
      url: 'https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=' + tl + '&dt=t&q=' + q,
      kind: 'single',
    },
    {
      url: 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' + tl + '&dt=t&q=' + q,
      kind: 'single',
    },
    {
      url: 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=' + tl + '&q=' + q,
      kind: 'flat',
    },
  ];
}

function parseGoogleBody(body, kind) {
  const data = JSON.parse(body);
  if (kind === 'flat') {
    // clients5: ["译文"]、[["大家早上好","en"]] 或 [["句子1","句子2"]]
    if (Array.isArray(data)) {
      if (data.every((x) => typeof x === 'string')) return data.join('');
      const LANG_CODE = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;
      if (data.length === 1 && Array.isArray(data[0]) && data[0].every((x) => typeof x === 'string')) {
        const seg = data[0];
        if (seg.length === 2 && LANG_CODE.test(seg[1])) return seg[0];
        return seg.join('');
      }
      if (Array.isArray(data[0])) {
        let s = '';
        for (const row of data) {
          if (!Array.isArray(row)) continue;
          if (row.every((x) => typeof x === 'string')) {
            if (row.length === 2 && LANG_CODE.test(row[1])) s += row[0];
            else s += row.join('');
          } else if (typeof row[0] === 'string') {
            s += row[0];
          }
        }
        return s;
      }
    }
    return '';
  }
  let s = '';
  if (Array.isArray(data) && Array.isArray(data[0])) {
    for (const seg of data[0]) {
      if (seg && typeof seg[0] === 'string') s += seg[0];
    }
  }
  return s;
}

function parseJsonArray(content) {
  let s = String(content || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  const arr = JSON.parse(s);
  if (!Array.isArray(arr)) throw new Error('模型没有返回数组');
  return arr.map((x) => (typeof x === 'string' ? x : String(x == null ? '' : x)));
}

const STOPWORDS = {
  en: ['the', 'and', 'of', 'to', 'is', 'in', 'that', 'for', 'with', 'as', 'on', 'this', 'are', 'be'],
  fr: ['le', 'la', 'les', 'des', 'et', 'une', 'un', 'du', 'est', 'que', 'pour', 'dans', 'avec', 'sur'],
  de: ['der', 'die', 'das', 'und', 'ist', 'ein', 'eine', 'mit', 'für', 'auf', 'den', 'dem', 'des', 'nicht'],
  es: ['el', 'la', 'los', 'las', 'y', 'una', 'un', 'es', 'que', 'para', 'con', 'en', 'por', 'del'],
  pt: ['o', 'a', 'os', 'as', 'e', 'uma', 'um', 'é', 'que', 'para', 'com', 'em', 'por', 'do', 'da'],
  it: ['il', 'la', 'i', 'le', 'e', 'una', 'un', 'è', 'che', 'per', 'con', 'in', 'di', 'del'],
  nl: ['de', 'het', 'een', 'en', 'is', 'van', 'dat', 'voor', 'met', 'op', 'niet', 'zijn'],
  pl: ['i', 'w', 'na', 'z', 'do', 'jest', 'nie', 'że', 'się', 'oraz', 'dla', 'od'],
  tr: ['ve', 'bir', 'bu', 'için', 'ile', 'da', 'de', 'olan', 'gibi', 'çok', 'daha'],
  vi: ['và', 'của', 'là', 'không', 'có', 'được', 'trong', 'cho', 'với', 'một', 'những'],
  id: ['dan', 'yang', 'untuk', 'dengan', 'adalah', 'ini', 'itu', 'dari', 'pada', 'tidak'],
};

function heuristicLang(text) {
  const s = String(text || '').toLowerCase();
  if (/[ăâđêôơư]/i.test(s)) return 'vi';
  if (/[ğışçöü]/i.test(s)) return 'tr';
  if (/[ąćęłńóśźż]/i.test(s)) return 'pl';
  if (/[äöüß]/.test(s)) return 'de';
  if (/[ãõ]/i.test(s)) return 'pt';
  if (/[ñ¿¡]/i.test(s)) return 'es';
  if (/œ/.test(s)) return 'fr';

  const words = s.match(/[a-zà-ÿ']+/g) || [];
  if (!words.length) return '';
  let best = '';
  let bestCount = 0;
  for (const lang of Object.keys(STOPWORDS)) {
    const set = new Set(STOPWORDS[lang]);
    let n = 0;
    for (const w of words) if (set.has(w)) n++;
    if (n > bestCount) {
      bestCount = n;
      best = lang;
    }
  }
  return bestCount >= 2 ? best : 'en';
}

function bingLang(target) {
  const info = langInfo(target);
  if (info) return info.bing;
  const t = String(target || 'zh-CN');
  if (/^zh/i.test(t)) return /TW|Hant/i.test(t) ? 'zh-Hant' : 'zh-Hans';
  return baseLang(t) || 'en';
}

function bingPostHeaders(a, form) {
  const origin = (a && a.host) || 'https://www.bing.com';
  const h = {
    'User-Agent': BING_UA,
    'Content-Type': 'application/x-www-form-urlencoded',
    Referer: origin + '/translator',
    Origin: origin,
    'Content-Length': Buffer.byteLength(form),
  };
  if (a && a.cookie) h.Cookie = a.cookie;
  return h;
}

/** 目标语言的中文名（用于提示词），未支持的语言直接用代码 */
function targetLanguageName(target) {
  const info = langInfo(target);
  if (info) return info.name;
  const b = baseLang(target);
  return (LANGS[b] && LANGS[b].name) || b || '目标语言';
}

module.exports = {
  BING_UA,
  posInt,
  splitLong,
  googleEndpoints,
  parseGoogleBody,
  parseJsonArray,
  STOPWORDS,
  heuristicLang,
  bingLang,
  bingPostHeaders,
  targetLanguageName,
};
