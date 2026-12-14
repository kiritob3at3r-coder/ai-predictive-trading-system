'use strict';
/**
 * THE CHAIN-FRESHNESS READING, AS THE TRADER HOLDS IT — task AP, OWNER_RULES 6.17.
 *
 * The measurement itself is NOT repeated here. The engine makes it (engine/src/util/freshness.js)
 * and broadcasts a `chain_health` message; this file only remembers the last one and decides
 * when it has gone out of date. That split is deliberate and it is OWNER_RULES 3.20's rule
 * applied to freshness: one definition of the threshold, one definition of the wording, one
 * place to change either. A second implementation of "is 30 s exceeded" is a second answer
 * waiting to disagree with the first on the public page.
 *
 * WHAT THIS FILE IS RESPONSIBLE FOR — one thing, and it is the fail-closed edge:
 *
 *   A MESSAGE THAT HAS STOPPED ARRIVING IS NOT A HEALTHY ONE.
 *
 * The engine sends `chain_health` on its heartbeat. If the engine has died, or the socket has
 * dropped, or the engine is wedged, the last message we hold keeps saying `stale: false` for
 * ever — and that is the exact failure shape 6.17 exists to forbid, one layer up: a frozen
 * instrument reading "fine". So a reading older than `MAX_AGE_S` is reported as UNKNOWN, and
 * unknown is not healthy.
 */

// The engine heartbeats every 30 s. Three missed heartbeats is a dead feed, not jitter.
const MAX_AGE_S = 100;

class ChainHealth {
  constructor({ maxAgeS = MAX_AGE_S } = {}) {
    this.maxAgeS = maxAgeS;
    this.last = null;         // the engine's own `chain_health` message, untouched
    this.receivedAt = null;   // OUR wall second when it arrived — never the message's own ts
    this.received = 0;
  }

  /** One `chain_health` message from the engine. */
  onMessage(m, nowS) {
    if (!m || m.type !== 'chain_health') return false;
    this.last = m;
    this.receivedAt = Number.isFinite(nowS) ? nowS : Math.floor(Date.now() / 1000);
    this.received++;
    return true;
  }

  /**
   * The current verdict. Never null, never optimistic.
   *
   * `reading_age_s` is how old the ENGINE'S MESSAGE is by our clock — a separate thing from
   * `data_age_s`, which is how old the CHAIN DATA is by the engine's. Both are published,
   * because "the chain is 40 minutes behind" and "we have not heard from the engine in 40
   * minutes" are different incidents with different fixes and must not share one number.
   */
  current(nowS) {
    const now = Number.isFinite(nowS) ? nowS : Math.floor(Date.now() / 1000);
    if (!this.last) {
      return {
        stale: true, unknown: true, healthy: false,
        data_age_s: null, alert_threshold_s: null, block: null,
        label: 'chain data age unknown',
        reading_age_s: null, readings: this.received,
        why: 'the engine has not reported chain freshness yet — unknown is not healthy (OWNER_RULES 6.17)',
      };
    }
    const readingAge = +(now - this.receivedAt).toFixed(1);
    if (readingAge > this.maxAgeS) {
      return {
        stale: true, unknown: true, healthy: false,
        data_age_s: null, alert_threshold_s: this.last.alert_threshold_s ?? null,
        block: this.last.block ?? null,
        label: 'chain data age unknown',
        reading_age_s: readingAge, readings: this.received,
        why: `the last chain-freshness reading is ${readingAge}s old (limit ${this.maxAgeS}s) — a reading that has stopped arriving must not keep reporting health`,
      };
    }
    const m = this.last;
    return {
      stale: m.stale === true,
      unknown: m.unknown === true,
      healthy: m.healthy === true,
      data_age_s: m.data_age_s ?? null,
      alert_threshold_s: m.alert_threshold_s ?? null,
      block: m.block ?? null,
      head_ts_source: m.head_ts_source ?? null,
      // The wording the page prints, straight from the engine. Null when there is nothing to say.
      label: m.stale === true ? (m.label || 'chain data age unknown') : null,
      reading_age_s: readingAge, readings: this.received,
      why: m.healthy === true ? null : (m.why || null),
    };
  }
}


/**
 * OWNER_RULES 6.18 — the one definition of "the data is too old to publish a forecast against".
 * FAIL CLOSED: no holder, no reading, an aged-out reading, or an explicitly stale one all return
 * true. `healthy === true` is the ONLY way to get false, so an unknown verdict withholds exactly
 * like a known-stale one.
 */
function isDataDelayed(chainHealth, nowS) {
  if (!chainHealth || typeof chainHealth.current !== 'function') return true;
  let v;
  try { v = chainHealth.current(nowS); } catch { return true; }
  return !(v && v.healthy === true);
}

module.exports = { ChainHealth, MAX_AGE_S, isDataDelayed };
