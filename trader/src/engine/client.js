'use strict';
/**
 * WebSocket client for the engine (CONTRACT v1 §2).
 * Mock vs real is a URL chosen by `engine.mode` in config.json — no other difference.
 */
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { config } = require('../config');

// `chain_health` — task AP, OWNER_RULES 6.17. Additive: the engine broadcasts one on every
// heartbeat and it carries the freshness verdict, its wording, and the block deltas' verdict
// beside it. It is listed here so it arrives as its own event; an engine that does not send
// one is handled by the consumer treating silence as UNKNOWN, never as healthy.
const KNOWN = new Set(['token', 'trade', 'forecast', 'feed', 'agent_stats', 'funnel', 'chain_health']);

class EngineClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.url = opts.url || config.engine.url;
    this.mode = opts.mode || config.engine.mode;
    this.reconnectMs = opts.reconnectMs || config.engine.reconnectMs;
    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.stats = { messages: 0, byType: {}, connects: 0, lastMsgTs: null, lastError: null };
  }

  start() {
    this.stopped = false;
    this._open();
    return this;
  }

  _open() {
    if (this.stopped) return;
    let ws;
    try { ws = new WebSocket(this.url); } catch (e) { return this._retry(e); }
    this.ws = ws;
    ws.on('open', () => {
      this.connected = true;
      this.stats.connects++;
      this.emit('open', { url: this.url, mode: this.mode });
    });
    ws.on('message', (buf) => {
      let m;
      try { m = JSON.parse(buf.toString()); } catch (e) { return; }
      if (!m || typeof m.type !== 'string') return;
      this.stats.messages++;
      this.stats.lastMsgTs = Date.now() / 1000;
      this.stats.byType[m.type] = (this.stats.byType[m.type] || 0) + 1;
      if (KNOWN.has(m.type)) this.emit(m.type, m);
      this.emit('message', m);
    });
    ws.on('close', () => { this.connected = false; this.emit('close'); this._retry(); });
    ws.on('error', (e) => { this.stats.lastError = String(e && e.message || e); });
  }

  _retry(err) {
    if (err) this.stats.lastError = String(err && err.message || err);
    if (this.stopped) return;
    setTimeout(() => this._open(), this.reconnectMs).unref?.();
  }

  /** Trader -> engine. Currently only the calibration map (see status/C2.md, contract request #1). */
  send(msg) {
    if (!this.connected || !this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(Object.assign({ v: 1 }, msg)));
    return true;
  }

  stop() {
    this.stopped = true;
    this.connected = false;
    if (this.ws) { try { this.ws.close(); } catch (e) {} this.ws = null; }
  }
}

module.exports = { EngineClient, KNOWN };
