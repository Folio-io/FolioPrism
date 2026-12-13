'use strict';

/**
 * 服务端安全与鉴权中间件：本机访问令牌、HttpOnly Cookie、一次性票据、DNS 重绑定与 CSRF 防护
 */

const crypto = require('node:crypto');
const { sendJson, sendPlain } = require('./http_utils');

const ACCESS_COOKIE = 'mr_token';
const TICKET_TTL = 60 * 1000;
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])$/i;
const LOCAL_HOST_HEADER_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/;

const CSP =
  "default-src 'self'; " +
  // 只为本地 src/renderer/vendor 里的库放行，不再允许 CDN 脚本
  "script-src 'self'; " +
  "worker-src 'self'; " +
  // 进度条宽度、取词浮层定位、字号变量都用 element.style 动态设置，
  // 去掉 unsafe-inline 会让这些交互全部失效；文档侧的 style 属性已在
  // Markdown/DOCX/HTML/XLSX 四条渲染路径里统一剥离。
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https: http:; " +
  "media-src 'self' blob: https: http:; " +
  "font-src 'self' data:; " +
  "connect-src 'self'; " +
  "frame-src 'self' blob: https://player.bilibili.com https://www.youtube.com; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function getCookie(req, name) {
  const raw = String((req && req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function parsePortNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
  }
  const s = String(value).trim();
  if (!/^[1-9]\d{0,4}$/.test(s)) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function isEncryptedRequest(req) {
  return Boolean(
    req &&
    ((req.socket && req.socket.encrypted) || (req.connection && req.connection.encrypted))
  );
}

/**
 * 只接受本机回环 Host（端口范围 1..65535），当传入 expectedPort 时要求与实际监听端口精确一致。
 *
 * 服务虽然只监听 127.0.0.1，但 DNS rebinding 可以让任意网站用 attacker.com
 * 指向本机端口；带 Origin / Referer 的跨站或同机跨端口请求也能借 Cookie 发起 CSRF。
 */
function isLocalHostHeader(req, expectedPort) {
  const host = String((req && req.headers && req.headers.host) || '').toLowerCase();
  const m = LOCAL_HOST_HEADER_RE.exec(host);
  if (!m) return false;

  let headerPort = null;
  if (m[2] !== undefined) {
    headerPort = parsePortNumber(m[2]);
    if (!headerPort) return false;
  }

  if (expectedPort !== undefined && expectedPort !== null) {
    const exp = parsePortNumber(expectedPort);
    if (!exp) return false;
    const effectivePort = headerPort !== null ? headerPort : (isEncryptedRequest(req) ? 443 : 80);
    if (effectivePort !== exp) return false;
  }

  return true;
}

function isAllowedLocalUrl(rawUrl, expectedPort) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (!LOOPBACK_HOST_RE.test(u.hostname)) return false;

    const port = u.port
      ? parsePortNumber(u.port)
      : (u.protocol === 'https:' ? 443 : 80);
    if (!port) return false;

    if (expectedPort !== undefined && expectedPort !== null) {
      const exp = parsePortNumber(expectedPort);
      if (!exp || port !== exp) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function isCrossSiteRequest(req, expectedPort) {
  const headers = (req && req.headers) || {};
  const site = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site === 'cross-site' || site === 'same-site') return true;

  const origin = String(headers.origin || '').trim();
  if (origin) {
    return !isAllowedLocalUrl(origin, expectedPort);
  }

  const referer = String(headers.referer || '').trim();
  if (referer) {
    return !isAllowedLocalUrl(referer, expectedPort);
  }

  return false;
}

function sendUnauthorized(res) {
  return sendPlain(
    res,
    401,
    '需要访问令牌。\n\n' +
      '请从「FolioPrism 棱阅」快捷方式启动，或在 `npm run web` 的启动输出里\n' +
      '打开带 ?token=… 的地址；令牌只用于阻止本机其他程序读取你的文件。\n'
  );
}

/**
 * 日志脱敏：
 *   token / ticket —— 访问凭据与一次性票据不能落盘
 *   text/word —— 朗读原文和查词内容也算阅读隐私
 */
function redactUrl(u) {
  return String(u || '')
    .replace(/([?&](?:token|ticket)=)[^&#]*/gi, '$1***')
    .replace(/([?&](?:text|word)=)[^&#]*/gi, '$1***');
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

function createAuth(initialToken, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const getPort = typeof opts.getPort === 'function' ? opts.getPort : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const parsedTtl = Number(opts.tokenTtlMs);
  const tokenTtlMs = Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : 0;

  const init = typeof initialToken === 'string' ? initialToken.trim() : '';
  let accessToken = init || generateToken();
  let tokenIssuedAt = nowFn();

  /**
   * 一次性打开票据：
   * 「新窗口打开」会把 URL 交给系统浏览器，而系统浏览器没有本应用的 Cookie。
   * 直接把 access token 拼进 URL 会把它留在浏览器历史和日志里，所以改用
   * 60 秒有效、绑定单个文件、用后即焚的随机票据。
   */
  const tickets = new Map();

  function getToken() {
    return accessToken;
  }

  function isTokenExpired() {
    if (!accessToken) return true;
    if (tokenTtlMs <= 0) return false;
    return nowFn() - tokenIssuedAt >= tokenTtlMs;
  }

  function setToken(t) {
    if (typeof t !== 'string' || !t.trim()) {
      throw new Error('access token must be a non-empty string');
    }
    accessToken = t.trim();
    tokenIssuedAt = nowFn();
    return accessToken;
  }

  function rotateToken(nextToken) {
    if (nextToken !== undefined) {
      return setToken(nextToken);
    }
    let next = generateToken();
    while (next === accessToken) next = generateToken();
    accessToken = next;
    tokenIssuedAt = nowFn();
    return accessToken;
  }

  function tokenMatches(value) {
    if (typeof value !== 'string' || !value || !accessToken || isTokenExpired()) {
      return false;
    }
    const a = Buffer.from(value, 'utf8');
    const b = Buffer.from(accessToken, 'utf8');
    if (a.length === 0 || b.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  /** 令牌可以放 query（首次加载 / 自动化）、请求头或 Cookie（页面子资源） */
  function isAuthorized(req, parsed) {
    if (isTokenExpired()) return false;
    const q = parsed && parsed.searchParams ? parsed.searchParams.get('token') : null;
    if (q && tokenMatches(q)) return true;
    const hdr = req && req.headers ? req.headers['x-reader-token'] : '';
    if (typeof hdr === 'string' && tokenMatches(hdr)) return true;
    return tokenMatches(getCookie(req, ACCESS_COOKIE));
  }

  function buildAuthCookie(req) {
    return (
      ACCESS_COOKIE +
      '=' +
      accessToken +
      '; Path=/; HttpOnly; SameSite=Strict' +
      (isEncryptedRequest(req) ? '; Secure' : '')
    );
  }

  function createTicket(filePath) {
    const t = crypto.randomBytes(24).toString('hex');
    const now = nowFn();
    tickets.set(t, { path: filePath, exp: now + TICKET_TTL });
    if (tickets.size > 100) {
      for (const [k, v] of tickets) {
        if (v.exp <= now) tickets.delete(k);
      }
    }
    return t;
  }

  function consumeTicket(t) {
    if (typeof t !== 'string' || !t) return '';
    const rec = tickets.get(t);
    tickets.delete(t);
    if (!rec || rec.exp <= nowFn()) return '';
    return rec.path;
  }

  function resolveExpectedPort(req) {
    if (getPort) {
      const p = getPort();
      if (p !== undefined && p !== null) return p;
    }
    if (req && req.socket && Number.isInteger(req.socket.localPort) && req.socket.localPort > 0) {
      return req.socket.localPort;
    }
    return undefined;
  }

  /**
   * 统一入口鉴权校验：返回 true 表示放行，false 表示已写入 403/401 响应。
   */
  function checkRequestAccess(req, res, parsed, pathname) {
    const expectedPort = resolveExpectedPort(req);
    // 防 DNS rebinding / 跨站及同机跨端口 CSRF：Host 须匹配本机回环与实际监听端口，跨站/跨端口 Origin/Referer 直接拒绝
    if (!isLocalHostHeader(req, expectedPort) || isCrossSiteRequest(req, expectedPort)) {
      sendJson(res, 403, { error: 'forbidden host or origin' });
      return false;
    }

    // /api/health 保持开放，方便启动探测；/api/raw 仅在无 path 参数且携带一次性票据时
    // 免令牌放行（避免同时拼 ?path=...&ticket=fake 绕过鉴权）；其余 /api/* 一律要令牌。
    const isTicketOnlyRaw =
      pathname === '/api/raw' &&
      !!parsed.searchParams.get('ticket') &&
      !parsed.searchParams.get('path');
    if (
      pathname.startsWith('/api/') &&
      pathname !== '/api/health' &&
      !isTicketOnlyRaw &&
      !isAuthorized(req, parsed)
    ) {
      sendJson(res, 401, { error: 'unauthorized' });
      return false;
    }

    return true;
  }

  return {
    ACCESS_COOKIE,
    CSP,
    TICKET_TTL,
    getToken,
    setToken,
    rotateToken,
    isTokenExpired,
    tokenMatches,
    isAuthorized,
    buildAuthCookie,
    createTicket,
    consumeTicket,
    checkRequestAccess,
  };
}

module.exports = {
  ACCESS_COOKIE,
  CSP,
  TICKET_TTL,
  getCookie,
  isLocalHostHeader,
  isCrossSiteRequest,
  sendUnauthorized,
  redactUrl,
  createAuth,
};
