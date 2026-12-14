#!/usr/bin/env node
// A local stand-in for the deployed app, so task R §2 and §8 can be PROVEN before the lead
// restarts anything (OWNER_RULES 8.1 — agents never restart a service).
//
//   node tools/api-harness.mjs [port] [distDir]
//
// It serves web/app/dist, proxies every /api and /ws request to the RUNNING trader on
// 127.0.0.1:7812 unchanged, and answers ONE route itself: GET /api/token/:address, using
// the very module the trader will serve it with (trader/src/api/tokenview.js), with the
// trader's own /api/state supplying `listed`, `held` and the current forecast.
//
// VANTAGE: this box. A pass here is not a pass in the owner's browser (REPORTING_RULES 4).
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire('/home/apts/trader/src/api/');
const { tokenView } = require('/home/apts/trader/src/api/tokenview.js');

const PORT = Number(process.argv[2] || 8941);
const DIST = process.argv[3] || '/home/apts/web/app/dist';
const UP = { host: '127.0.0.1', port: 7812 };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

// the trader's own view of what is listed, refreshed on a slow timer
let state = { tokens: [], forecasts: {} }, stateAt = 0;
async function fakeTrader() {
  if (Date.now() - stateAt > 4000) {
    try {
      const r = await fetch(`http://${UP.host}:${UP.port}/api/state?paths=0`);
      state = await r.json(); stateAt = Date.now();
    } catch (e) { /* keep the last one */ }
  }
  const tokens = new Map((state.tokens || []).map((t) => [t.token, t]));
  const fl = Array.isArray(state.forecasts) ? state.forecasts : Object.values(state.forecasts || {});
  const forecasts = new Map(fl.map((f) => [f.token, f]));
  return { tokens, forecasts, positions: new Map((state.positions || []).map((p) => [p.token, p])) };
}

const proxy = (req, res) => {
  const up = http.request({ host: UP.host, port: UP.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode, r.headers); r.pipe(res);
  });
  up.on('error', () => { res.writeHead(502); res.end('{"error":"upstream"}'); });
  req.pipe(up);
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/token/')) {
    try {
      const body = await tokenView(decodeURIComponent(u.pathname.slice('/api/token/'.length)), await fakeTrader());
      const s = JSON.stringify(body);
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' });
      return res.end(s);
    } catch (e) {
      const code = e.code === 'BAD_ADDRESS' ? 400 : 500;
      res.writeHead(code, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: e.code || 'internal', detail: String(e.message || e) }));
    }
  }
  if (u.pathname.startsWith('/api/')) return proxy(req, res);
  const rel = u.pathname === '/' ? '/index.html' : u.pathname;
  const file = path.join(DIST, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

// /ws straight through, so the page gets the real live stream
server.on('upgrade', (req, socket, head) => {
  const up = net.connect(UP.port, UP.host, () => {
    up.write(`GET ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});

server.listen(PORT, '127.0.0.1', () => console.log('harness on http://127.0.0.1:' + PORT + ' (dist ' + DIST + ', upstream ' + UP.host + ':' + UP.port + ')'));
