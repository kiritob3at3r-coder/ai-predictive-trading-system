/**
 * Internal WebSocket, ws://127.0.0.1:7811 (CONTRACT §2). Broadcast only.
 * A new client is caught up with the messages it would otherwise have missed:
 * the current watch list, the latest forecast per watched token, and the last 30 feed items.
 * Everything sent is a valid contract message — nothing custom is invented on this socket.
 */
import { WebSocketServer } from 'ws';
import { CONFIG } from '../../config.js';
import { jsonSafe } from '../db/readonly.js';

export class EngineWs {
  constructor({ host = CONFIG.WS_HOST, port = CONFIG.WS_PORT } = {}) {
    this.host = host; this.port = port;
    this.wss = null;
    this.sent = 0;
    this.received = 0;
    this.onMessage = null;      // set by the engine: (msg, socket) => void
    // TASK AP — `health` joins the catch-up buffer for a reason the others do not have: the
    // trader's /api/health `ok` is now vetoed by freshness, and an absent reading is UNKNOWN,
    // which is not healthy (OWNER_RULES 6.17, fail-closed). Without this, every trader restart
    // would read "chain data age unknown" until the engine's next 30 s heartbeat — a self-
    // inflicted alarm on a live page. A reconnecting client is handed the last reading at once.
    this.replay = { tokens: new Map(), forecasts: new Map(), feed: [], funnel: null, health: null };
  }

  start() {
    return new Promise((resolve, reject) => {
      this.wss = new WebSocketServer({ host: this.host, port: this.port }, () => resolve(this));
      this.wss.on('error', reject);
      this.wss.on('connection', (sock) => {
        // CONTRACT v1.1 §2b: the trader sends its calibration map back on this same socket.
        sock.on('message', (raw) => {
          this.received++;
          let msg;
          try { msg = JSON.parse(raw.toString()); } catch { return; }
          if (this.onMessage) { try { this.onMessage(msg, sock); } catch { /* a bad map must not kill the engine */ } }
        });
        for (const m of this.replay.tokens.values()) this.#send(sock, m);
        for (const m of this.replay.forecasts.values()) this.#send(sock, m);
        for (const m of this.replay.feed) this.#send(sock, m);
        if (this.replay.funnel) this.#send(sock, this.replay.funnel);
        if (this.replay.health) this.#send(sock, this.replay.health);
      });
    });
  }

  get clients() { return this.wss ? this.wss.clients.size : 0; }

  // jsonSafe keeps an out-of-range integer exact (decimal string) instead of rounding it.
  #send(sock, msg) { if (sock.readyState === 1) sock.send(JSON.stringify(msg, jsonSafe)); }

  broadcast(msg) {
    // The catch-up buffer is the LIVE list, not a history. A token the engine has released
    // (task M §2) is removed from it with its forecast, so a client that connects later is
    // never caught up with rows that are already gone — which is how a reconnect used to
    // repopulate /api/state with frozen tokens.
    if (msg.type === 'token') {
      if (msg.status === 'dropped') { this.replay.tokens.delete(msg.token); this.replay.forecasts.delete(msg.token); }
      else this.replay.tokens.set(msg.token, msg);
    } else if (msg.type === 'forecast') this.replay.forecasts.set(msg.token, msg);
    else if (msg.type === 'feed') { this.replay.feed.push(msg); if (this.replay.feed.length > 30) this.replay.feed.shift(); }
    else if (msg.type === 'funnel') this.replay.funnel = msg;
    else if (msg.type === 'chain_health') this.replay.health = msg;
    const data = JSON.stringify(msg, jsonSafe);
    this.sent++;
    if (!this.wss) return;
    for (const c of this.wss.clients) if (c.readyState === 1) c.send(data);
  }

  async close() { if (this.wss) await new Promise((r) => this.wss.close(r)); }
}
