'use strict';

/**
 * 静态资源与基础状态路由：首页、/assets、/shared、/vendor、/api/config、/api/health、/api/logs、/api/ticket
 */

const path = require('node:path');
const { sendJson, readJsonOr400 } = require('../http_utils');
const { CSP, TICKET_TTL, sendUnauthorized } = require('../auth');
const { INLINE_RAW_EXT, safeJoin, sendFile } = require('../files');

function createStaticRoutes({ publicDir, sharedDir, vendorDir, auth, logger, version, getPort, getRoot, getDefaultFile }) {
  const mounts = [
    ['/assets/', publicDir, true],
    ['/shared/', sharedDir, true],
    ['/vendor/', vendorDir, false],
  ];

  return async function handleStatic(req, res, parsed, pathname) {
    if (pathname === '/' || pathname === '/index.html') {
      if (!auth.isAuthorized(req, parsed)) return sendUnauthorized(res), true;
      const cookie = auth.buildAuthCookie(req);
      const q = parsed.searchParams.get('token');
      if (q && auth.tokenMatches(q)) {
        res.writeHead(302, { Location: '/', 'Set-Cookie': cookie, 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      res.setHeader('Set-Cookie', cookie);
      res.setHeader('Content-Security-Policy', CSP);
      res.setHeader('Cache-Control', 'no-cache');
      await sendFile(req, res, path.join(publicDir, 'index.html'));
      return true;
    }

    for (const [prefix, dir, noCache] of mounts) {
      if (!pathname.startsWith(prefix)) continue;
      const target = safeJoin(dir, pathname.slice(prefix.length));
      if (!target) return sendJson(res, 403, { error: 'forbidden' }), true;
      if (noCache) res.setHeader('Cache-Control', 'no-cache');
      await sendFile(req, res, target);
      return true;
    }

    if (pathname === '/api/config') {
      return sendJson(res, 200, { defaultRoot: getRoot(), defaultFile: getDefaultFile(), port: getPort(), version }), true;
    }
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, uptime: Math.round(process.uptime()), port: getPort() }), true;
    }
    if (pathname === '/api/logs') {
      if (process.env.READER_DEBUG !== '1') return sendJson(res, 404, { error: 'not enabled' }), true;
      return sendJson(res, 200, { logs: logger.getRecentLogs() }), true;
    }
    if (pathname === '/api/ticket' && req.method === 'POST') {
      const body = await readJsonOr400(req, res);
      if (!body) return true;
      const p = String(body.path || '');
      if (!p) return sendJson(res, 400, { error: 'missing path' }), true;
      if (!INLINE_RAW_EXT.has(path.extname(p).slice(1).toLowerCase())) {
        return sendJson(res, 403, { error: '该类型不允许通过外部浏览器打开' }), true;
      }
      const t = auth.createTicket(p);
      sendJson(res, 200, {
        url: `http://127.0.0.1:${getPort()}/api/raw?ticket=${encodeURIComponent(t)}`,
        expiresIn: Math.round(TICKET_TTL / 1000),
      });
      return true;
    }

    return false;
  };
}

module.exports = { createStaticRoutes };
