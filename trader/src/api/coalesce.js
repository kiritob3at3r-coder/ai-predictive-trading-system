'use strict';
/**
 * Forecast coalescer for the browser relay.
 *
 * A `forecast` carries `paths` — up to 220 rows x 21 points — which serialises to roughly 23 kB.
 * The engine re-forecasts on activity, so relaying every one of them costs each connected browser
 * around 100 kB/s across six live tokens. This is a RELAY-side fix only: the engine is not asked
 * to emit less, the contract does not change, and the frontend is untouched.
 *
 * Per token, at most one forecast every `intervalMs` (default 2000), and always the LATEST one —
 * a newer forecast REPLACES a pending one rather than queueing behind it, so the browser never
 * renders a stale probability.
 *
 * Only `forecast` is coalesced. `trade`, `order`, `call`, `position` and `bankroll` are events:
 * dropping one loses information, so they are relayed untouched.
 */
class ForecastCoalescer {
  /**
   * @param send      function(msg) — the real relay
   * @param intervalMs minimum gap between forecasts for the same token; 0 disables coalescing
   * @param gate      OPTIONAL function(msg) -> boolean, re-asked immediately before a DELAYED
   *                  send. Task Y: a forecast can be visible when it is pushed and out of band
   *                  by the time the coalescer flushes it up to intervalMs later, and a relay
   *                  that fired anyway would put a probability on the wire that the one
   *                  visibility function had already refused. Absent = no gate, as before.
   */
  constructor(send, intervalMs = 2000, gate = null) {
    this.send = send;
    this.intervalMs = intervalMs;
    this.gate = typeof gate === 'function' ? gate : null;
    this.stats_gated = 0;
    this.state = new Map();      // token -> { lastSentAt, pending, timer }
    this.stats = { received: 0, sent: 0, superseded: 0 };
  }

  get enabled() { return this.intervalMs > 0; }

  push(msg) {
    this.stats.received++;
    if (!this.enabled) { this.stats.sent++; return this.send(msg); }

    const key = msg.token || '_';
    let s = this.state.get(key);
    if (!s) { s = { lastSentAt: 0, pending: null, timer: null }; this.state.set(key, s); }

    const now = Date.now();
    const waited = now - s.lastSentAt;

    if (!s.pending && waited >= this.intervalMs) {
      s.lastSentAt = now;
      this.stats.sent++;
      return this.send(msg);
    }

    if (s.pending) this.stats.superseded++;      // the older one is dropped, never queued
    s.pending = msg;
    if (!s.timer) {
      const delay = Math.max(0, this.intervalMs - waited);
      s.timer = setTimeout(() => this._flush(key), delay);
      if (s.timer.unref) s.timer.unref();
    }
  }

  _flush(key) {
    const s = this.state.get(key);
    if (!s) return;
    s.timer = null;
    if (!s.pending) return;
    const msg = s.pending;
    s.pending = null;
    s.lastSentAt = Date.now();
    if (this.gate && !this.gate(msg)) { this.stats_gated++; return; }
    this.stats.sent++;
    this.send(msg);
  }

  /** Forget a token once it is retired, so the map cannot grow without bound. */
  forget(token) {
    const s = this.state.get(token);
    if (s && s.timer) clearTimeout(s.timer);
    this.state.delete(token);
  }

  stop() {
    for (const s of this.state.values()) if (s.timer) clearTimeout(s.timer);
    this.state.clear();
  }
}

module.exports = { ForecastCoalescer };
