#!/usr/bin/env node
/**
 * Rule 1.31.1(b): a frontend change is built into a STAGING directory, VERIFIED THERE, and only
 * then swapped in. Verifying it needs the staged files served with the real API behind them, which
 * `vite preview` cannot do (its proxy config is separate from the dev server's and this project's
 * vite.config.js only configures the dev one).
 *
 * So this serves one directory as static files and proxies /api and /ws to the running trader. It
 * exists only to verify a build before the swap; nothing in production uses it.
 *
 *   node tools/serve-staging.mjs dist.staging 4173
 */
import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { join, normalize, extname } from 'node:path';

const dir = process.argv[2] || 'dist.staging';
const port = Number(process.argv[3] || 4173);
const API = { host: '127.0.0.1', port: Number(process.env.APTS_API_PORT || 7812) };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/')) {
    const up = http.request({ ...API, path: req.url, method: req.method, headers: req.headers }, (ur) => {
      res.writeHead(ur.statusCode, ur.headers); ur.pipe(res);
    });
    up.on('error', (e) => { res.writeHead(502); res.end('upstream: ' + e.message); });
    req.pipe(up);
    return;
  }
  const path = decodeURIComponent(req.url.split('?')[0]);
  let f = join(dir, normalize(path).replace(/^(\.\.(\/|\\|$))+/, ''));
  try { if (statSync(f).isDirectory()) f = join(f, 'index.html'); }
  catch { f = join(dir, 'index.html'); }                      // SPA fallback, as nginx does
  try { statSync(f); } catch { f = join(dir, 'index.html'); }
  res.writeHead(200, { 'content-type': TYPES[extname(f)] || 'application/octet-stream' });
  createReadStream(f).pipe(res);
});
/*
 * The WebSocket upgrade must be proxied too. Without this the page's socket got a 200 from the
 * static handler, every reconnect logged a console.error, and the acceptance check's "no page
 * errors" assertion failed for a defect in THIS tool rather than in the page — exactly the kind of
 * false signal that makes a check worth less than no check.
 */
server.on('upgrade', (req, socket, head) => {
  const up = http.request({ ...API, path: req.url, method: 'GET', headers: req.headers });
  up.on('upgrade', (ur, us, uhead) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\n'
      + Object.entries(ur.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    if (uhead && uhead.length) socket.unshift(uhead);
    us.pipe(socket); socket.pipe(us);
  });
  up.on('error', () => socket.destroy());
  up.end(head);
});

server.listen(port, '127.0.0.1', () => console.log(`serving ${dir} on http://127.0.0.1:${port} (api + ws -> ${API.host}:${API.port})`));
