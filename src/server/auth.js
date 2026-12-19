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
  "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https: http:; media-src 'self' blob: https: http:; font-src 'self' data:; " +
  "connect-src 'self'; frame-src 'self' blob: https://player.bilibili.com https://www.youtube.com; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function getCookie(req, name) {
  for (const part of String((req && req.headers && req.headers.cookie) || '').split(';')) {
    const i = part.indexOf('=');
    if (i >= 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function parsePortNumber(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
  const s = String(value).trim();
  if (!/^[1-9]\d{0,4}$/.test(s)) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

const isEncryptedRequest = (req) => Boolean(req && ((req.socket && req.socket.encrypted) || (req.connection && req.connection.encrypted)));

function isValidPortMatch(effectivePort, expectedPort) {
  if (!effectivePort) return false;
  if (expectedPort === undefined || expectedPort === null) return true;
  const exp = parsePortNumber(expectedPort);
  return Boolean(exp && effectivePort === exp);
}

function isLocalHostHeader(req, expectedPort) {
  const m = LOCAL_HOST_HEADER_RE.exec(String((req && req.headers && req.headers.host) || '').toLowerCase());
  if (!m) return false;
  const headerPort = m[2] !== undefined ? parsePortNumber(m[2]) : null;
  if (m[2] !== undefined && !headerPort) return false;
  const effectivePort = headerPort !== null ? headerPort : (isEncryptedRequest(req) ? 443 : 80);
  return isValidPortMatch(effectivePort, expectedPort);
}

function isAllowedLocalUrl(rawUrl, expectedPort) {
  try {
    const u = new URL(String(rawUrl || ''));
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !LOOPBACK_HOST_RE.test(u.hostname)) return false;
    const port = u.port ? parsePortNumber(u.port) : (u.protocol === 'https:' ? 443 : 80);
    return isValidPortMatch(port, expectedPort);
  } catch (_) { return false; }
}

function isCrossSiteRequest(req, expectedPort) {
  const h = (req && req.headers) || {};
  const site = String(h['sec-fetch-site'] || '').trim().toLowerCase();
  if (site === 'cross-site' || site === 'same-site') return true;
  const origin = String(h.origin || '').trim();
  if (origin) return !isAllowedLocalUrl(origin, expectedPort);
  const referer = String(h.referer || '').trim();
  return referer ? !isAllowedLocalUrl(referer, expectedPort) : false;
}

function sendUnauthorized(res) {
  return sendPlain(
    res, 401,
    '需要访问令牌。\n\n请从「FolioPrism 棱阅」快捷方式启动，或在 `npm run web` 的启动输出里\n打开带 ?token=… 的地址；令牌只用于阻止本机其他程序读取你的文件。\n'
  );
}

const redactUrl = (u) => String(u || '').replace(/([?&](?:token|ticket|text|word)=)[^&#]*/gi, '$1***');
const generateToken = () => crypto.randomBytes(16).toString('hex');

function createAuth(initialToken, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const getPort = typeof opts.getPort === 'function' ? opts.getPort : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const parsedTtl = Number(opts.tokenTtlMs);
  const tokenTtlMs = Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : 0;

  let accessToken = (typeof initialToken === 'string' && initialToken.trim()) || generateToken();
  let tokenBuf = Buffer.from(accessToken, 'utf8');
  let tokenIssuedAt = nowFn();
  const tickets = new Map();

  const updateToken = (t) => { accessToken = t; tokenBuf = Buffer.from(t, 'utf8'); tokenIssuedAt = nowFn(); return accessToken; };
  const isTokenExpired = () => !accessToken || (tokenTtlMs > 0 && nowFn() - tokenIssuedAt >= tokenTtlMs);

  function setToken(t) {
    if (typeof t !== 'string' || !t.trim()) throw new Error('access token must be a non-empty string');
    return updateToken(t.trim());
  }

  function rotateToken(nextToken) {
    if (nextToken !== undefined) return setToken(nextToken);
    let next = generateToken();
    while (next === accessToken) next = generateToken();
    return updateToken(next);
  }

  function tokenMatches(value) {
    if (typeof value !== 'string' || !value || !accessToken || isTokenExpired()) return false;
    const a = Buffer.from(value, 'utf8');
    return a.length > 0 && a.length === tokenBuf.length && crypto.timingSafeEqual(a, tokenBuf);
  }

  function isAuthorized(req, parsed) {
    if (isTokenExpired()) return false;
    const q = parsed && parsed.searchParams ? parsed.searchParams.get('token') : null;
    if (q && tokenMatches(q)) return true;
    const hdr = req && req.headers ? req.headers['x-reader-token'] : '';
    return (typeof hdr === 'string' && tokenMatches(hdr)) || tokenMatches(getCookie(req, ACCESS_COOKIE));
  }

  function buildAuthCookie(req) {
    return `${ACCESS_COOKIE}=${accessToken}; Path=/; HttpOnly; SameSite=Strict${isEncryptedRequest(req) ? '; Secure' : ''}`;
  }

  function createTicket(filePath) {
    const t = crypto.randomBytes(24).toString('hex');
    const now = nowFn();
    tickets.set(t, { path: filePath, exp: now + TICKET_TTL });
    if (tickets.size > 100) for (const [k, v] of tickets) if (v.exp <= now) tickets.delete(k);
    return t;
  }

  function consumeTicket(t) {
    if (typeof t !== 'string' || !t) return '';
    const rec = tickets.get(t);
    tickets.delete(t);
    return rec && rec.exp > nowFn() ? rec.path : '';
  }

  function resolveExpectedPort(req) {
    const p = getPort ? getPort() : null;
    if (p != null) return p;
    return req && req.socket && Number.isInteger(req.socket.localPort) && req.socket.localPort > 0 ? req.socket.localPort : undefined;
  }

  function checkRequestAccess(req, res, parsed, pathname) {
    const expectedPort = resolveExpectedPort(req);
    if (!isLocalHostHeader(req, expectedPort) || isCrossSiteRequest(req, expectedPort)) {
      sendJson(res, 403, { error: 'forbidden host or origin' });
      return false;
    }
    const isTicketOnlyRaw = pathname === '/api/raw' && !!parsed.searchParams.get('ticket') && !parsed.searchParams.get('path');
    if (pathname.startsWith('/api/') && pathname !== '/api/health' && !isTicketOnlyRaw && !isAuthorized(req, parsed)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return false;
    }
    return true;
  }

  return {
    ACCESS_COOKIE, CSP, TICKET_TTL,
    getToken: () => accessToken, setToken, rotateToken, isTokenExpired, tokenMatches,
    isAuthorized, buildAuthCookie, createTicket, consumeTicket, checkRequestAccess,
  };
}

module.exports = {
  ACCESS_COOKIE, CSP, TICKET_TTL,
  getCookie, isLocalHostHeader, isCrossSiteRequest, sendUnauthorized, redactUrl, createAuth,
};
