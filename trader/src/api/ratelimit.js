'use strict';
/** Fixed-window limiters: REST 60/min/IP, WS 5 concurrent connections/IP (config.limits). */
const { config } = require('../config');

class RestLimiter {
  constructor(perMin) {
    this.perMin = perMin || config.limits.restPerMin;
    this.windows = new Map();   // ip -> { start, count }
  }
  check(ip) {
    const now = Date.now();
    let w = this.windows.get(ip);
    if (!w || now - w.start >= 60000) { w = { start: now, count: 0 }; this.windows.set(ip, w); }
    w.count++;
    if (this.windows.size > 5000) this._sweep(now);
    const remaining = Math.max(0, this.perMin - w.count);
    return { allowed: w.count <= this.perMin, remaining, resetS: Math.ceil((w.start + 60000 - now) / 1000), limit: this.perMin };
  }
  _sweep(now) { for (const [k, v] of this.windows) if (now - v.start >= 60000) this.windows.delete(k); }
}

class WsLimiter {
  constructor(perIp) { this.perIp = perIp || config.limits.wsPerIp; this.counts = new Map(); }
  tryAdd(ip) {
    const n = this.counts.get(ip) || 0;
    if (n >= this.perIp) return false;
    this.counts.set(ip, n + 1);
    return true;
  }
  remove(ip) {
    const n = (this.counts.get(ip) || 1) - 1;
    if (n <= 0) this.counts.delete(ip); else this.counts.set(ip, n);
  }
  total() { let t = 0; for (const v of this.counts.values()) t += v; return t; }
}

/** Real client IP: trust X-Forwarded-For only from the local nginx. */
function clientIp(req) {
  const remote = (req.socket && (req.socket.remoteAddress || '')) || '';
  const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (local) {
    const xff = req.headers && req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
  }
  return remote.replace(/^::ffff:/, '') || 'unknown';
}

module.exports = { RestLimiter, WsLimiter, clientIp };
