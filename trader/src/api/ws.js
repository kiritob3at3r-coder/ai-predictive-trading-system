'use strict';
/**
 * Public WebSocket hub (CONTRACT §3): relays every engine message unchanged and adds the
 * trader's own `position`, `order`, `call`, `bankroll` and `accuracy` messages.
 * Limited to config.limits.wsPerIp concurrent connections per IP.
 */
const { WebSocketServer } = require('ws');
const { WsLimiter, clientIp } = require('./ratelimit');
const { config } = require('../config');

class Hub {
  constructor(server, opts = {}) {
    this.limiter = new WsLimiter(config.limits.wsPerIp);
    this.wss = new WebSocketServer({ noServer: true });
    this.onHello = opts.onHello || (async () => null);
    this.sent = 0;
    this.rejected = 0;
    this.bytes = 0;                 // total bytes pushed to all clients (measurement)
    this.bytesByType = {};

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/ws') { socket.destroy(); return; }
      const ip = clientIp(req);
      if (!this.limiter.tryAdd(ip)) {
        this.rejected++;
        socket.write('HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        ws._ip = ip;
        this.wss.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', async (ws) => {
      ws.isAlive = true;
      ws.bytesSent = 0;
      ws.connectedAt = Date.now();
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('close', () => this.limiter.remove(ws._ip));
      ws.on('error', () => {});
      ws.on('message', () => {});          // the public socket is read-only for clients
      try {
        const hello = await this.onHello();
        if (hello && ws.readyState === 1) ws.send(JSON.stringify({ type: 'hello', v: 1, ts: Date.now() / 1000, state: hello }));
      } catch (e) { /* a failed hello must not kill the socket */ }
    });

    this.ping = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch (e) {}
      }
    }, 30000);
    if (this.ping.unref) this.ping.unref();
  }

  broadcast(msg) {
    const payload = Object.assign({ v: 1 }, msg);
    const s = JSON.stringify(payload);
    const n = Buffer.byteLength(s);
    this.sent++;
    for (const ws of this.wss.clients) {
      if (ws.readyState !== 1) continue;
      ws.send(s);
      ws.bytesSent += n;
      this.bytes += n;
    }
    if (msg.type) this.bytesByType[msg.type] = (this.bytesByType[msg.type] || 0) + n * this.wss.clients.size;
  }

  /** Per-client throughput, for the relay measurement in status/C2.md. */
  throughput() {
    const now = Date.now();
    const clients = [...this.wss.clients].map((ws) => {
      const s = Math.max(1, (now - ws.connectedAt) / 1000);
      return { seconds: Math.round(s), bytes: ws.bytesSent, bytes_per_s: Math.round(ws.bytesSent / s) };
    });
    return { clients, total_bytes: this.bytes, bytes_by_type: this.bytesByType };
  }

  count() { return this.wss.clients.size; }

  close() {
    clearInterval(this.ping);
    for (const ws of this.wss.clients) try { ws.terminate(); } catch (e) {}
    try { this.wss.close(); } catch (e) {}
  }
}

module.exports = { Hub };
