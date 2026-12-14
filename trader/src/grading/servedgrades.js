'use strict';
/**
 * OWNER_RULES 3.14 / 3.23.1 — THE GRADED RECORD IS MINTED AT SERVE TIME.
 *
 *   "Grade every SERVED forecast, not only closed episodes. Each token counted equally:
 *    one graded forecast per token per 30 s."   (3.14)
 *   "Mint the graded record at serve time, one per token per 30 s, anchored at its own block,
 *    decoupled from episode closure."           (3.23.1)
 *
 * WHAT THIS REPLACES, AND WHY (3.22d, VERIFIED — do not re-derive):
 * a graded record used to exist only when an EPISODE CLOSED. `trader.js` overwrote
 * `ep.ref_block`/`ep.said` on every arriving forecast, so the one record an episode produced was
 * anchored on the token's LAST forecast. `p_break = 0.40` is the trader's own exit threshold, so
 * an episode whose latest `p` stayed at or above 0.40 could never close on the p_break path — its
 * only remaining exit was the engine dropping the token, i.e. the token going quiet, i.e. `hit = 0`
 * MECHANICALLY. 842 of 870 (96.8%) calls at `said >= 0.40` closed that way, at 2.5% happened,
 * against 46.9-65.0% for the p_break exits in [0.3,0.4). Same forecasts, same outcome function,
 * only the sampling differs: episode-final 2.9%, the 3.14 basis 54.3%, every served forecast 69.5%.
 *
 * SO THE TWO THINGS ARE SEPARATED HERE, PERMANENTLY:
 *   - `mint()` is called from `Trader.onForecast` on EVERY forecast the book serves, whatever the
 *     episode's state — `watch`, `in`, `buying`, `done`, or no episode at all. It never reads the
 *     episode map and never writes to it. A token whose `p` stays >= 0.40 for its whole life now
 *     produces one record every 30 s instead of one record at its death.
 *   - `_closeEpisodeAsPass()` keeps writing `calls` exactly as before. The close reason is
 *     METADATA about a trade decision; it is no longer the sampling rule for measurement.
 *
 * ANCHORING (6.5): each record carries the block of the forecast that produced it, and the record
 * id is `token:block`. Never a timestamp — this chain puts ~10 blocks inside one timestamp second.
 * The 30 s throttle is a CADENCE, measured on the engine's chain clock, and it decides WHETHER a
 * moment is recorded; the anchor of the moment it records is always that forecast's own block.
 *
 * GRADING (3.23.3): a record is graded only once the indexer's observation frontier has passed
 * `ref_ts + horizon + delay + fold wait` — see `src/grading/outcome.js ready()`.
 */
const { EventEmitter } = require('events');
const { config } = require('../config');
const { OutcomeEngine } = require('./outcome');

/** 3.14's cadence: one graded forecast per token per 30 s. */
const DEFAULT_THROTTLE_S = 30;

class ServedGrades extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.store = opts.store;
    this.trader = opts.trader || null;
    this.throttleS = Number.isFinite(opts.throttleS) ? opts.throttleS
      : (Number.isFinite(config.grading.servedThrottleS) ? config.grading.servedThrottleS : DEFAULT_THROTTLE_S);
    this.horizonS = config.grading.horizonS;
    this.delayS = config.grading.delayS;
    this.outcome = opts.outcome || new OutcomeEngine({ horizonS: this.horizonS, delayS: this.delayS });
    this.batch = Number.isFinite(opts.batch) ? opts.batch : 40;
    this.timer = null;
    /** token -> chain ts of the last minted record. The whole of the throttle's state. */
    this.lastMinted = new Map();
    this.stats = {
      served: 0, minted: 0, throttled: 0, skipped_no_prob: 0, skipped_no_block: 0,
      graded: 0, not_ready: 0, unpriced: 0, no_observation: 0, errors: 0, last_error: null,
      last_sweep_ts: null
    };
  }

  /**
   * MINT ONE GRADED RECORD FOR A SERVED FORECAST — the whole of 3.23.1.
   *
   * Called from `Trader.onForecast`, for the LIVE book only. Returns the record when one was
   * written and null when the throttle or a missing input refused, so a test can assert on the
   * refusal as well as on the mint.
   *
   * It does not read `this.trader.episodes`, it does not care what state an episode is in, and it
   * is not called from any close path. That is the decoupling, and `test/servedgrades.test.js`
   * proves it by keeping one token's `p` above 0.40 for its whole life and counting the records.
   *
   * @param msg  the engine's `forecast` message
   * @param said the probability THIS BOOK SERVED at that moment (trader.decisionProbability, capped)
   */
  async mint(msg, said) {
    if (!msg || !this.store) return null;
    this.stats.served++;
    if (!Number.isFinite(msg.block)) { this.stats.skipped_no_block++; return null; }
    if (!Number.isFinite(said)) { this.stats.skipped_no_prob++; return null; }
    const ts = Number.isFinite(msg.ts) ? msg.ts : null;
    if (ts === null) { this.stats.skipped_no_block++; return null; }

    const last = this.lastMinted.get(msg.token);
    if (last !== undefined && (ts - last) < this.throttleS) { this.stats.throttled++; return null; }
    this.lastMinted.set(msg.token, ts);
    if (this.lastMinted.size > 20000) {
      // bounded: forget tokens whose last record is older than an hour of chain time
      for (const [k, v] of this.lastMinted) if (ts - v > 3600) this.lastMinted.delete(k);
    }

    /* The fold wait (3.17.5 / task AM): a forecast produced under the LP fold gate is ABOUT a
     * block that existed `lp_fold_wait_ms` earlier than the moment it could be served. It is added
     * to the grading gate so the horizon is measured from data that had actually landed.
     * null = UNKNOWN, never silently 0 (6.7a) — recorded as such and treated as 0 wait. */
    const foldKnown = Number.isFinite(msg.lp_fold_wait_ms);
    const rec = {
      id: `${msg.token}:${msg.block}`,
      token: msg.token,
      sym: msg.sym || null,
      ref_block: msg.block,                 // 6.5 — the record's own block, not the episode's last
      ref_kind: 'decision',
      ts,                                   // the engine's chain clock at that forecast
      said,                                 // what this book SERVED at that moment
      p_target: Number.isFinite(msg.p_target) ? msg.p_target : null,
      p_raw: Number.isFinite(msg.p_raw) ? msg.p_raw : null,
      naive: Number.isFinite(msg.naive) ? msg.naive : null,
      forecast_id: msg.id || null,
      engine_model_version: msg.model_version || null,
      model_version: config.modelVersion,
      variant: 'live',
      source: 'serve',                      // 3.14 basis. Never an episode close.
      lp_fold_wait_ms: foldKnown ? msg.lp_fold_wait_ms : null,
      fold_wait_known: foldKnown,
      graded: false, hit: null, would: null, priced: null,
      obs_n: null, no_observation: null,
      grade_attempts: 0, last_grade_note: null
    };
    await this.store.saveServedGrade(rec);
    this.stats.minted++;
    this.emit('minted', rec);
    return rec;
  }

  start() {
    this.timer = setInterval(() => this.sweep().catch((e) => {
      this.stats.errors++; this.stats.last_error = String(e && e.message || e);
    }), config.grading.sweepMs);
    if (this.timer.unref) this.timer.unref();
    return this;
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  /** Grade the records whose horizon the DATA has actually reached (3.23.3). */
  async sweep() {
    this.stats.last_sweep_ts = Date.now() / 1000;
    const due = await this.store.ungradedServedGrades(this.batch,
      Math.floor(Date.now() / 1000) - this.horizonS - this.delayS);
    for (const rec of due) await this.gradeOne(rec);
    return due.length;
  }

  async gradeOne(rec) {
    const foldWaitS = Number.isFinite(rec.lp_fold_wait_ms) ? rec.lp_fold_wait_ms / 1000 : 0;
    let r;
    try {
      r = await this.outcome.outcomeAt(rec.token, rec.ref_block, { refKind: rec.ref_kind || 'decision', foldWaitS });
    } catch (e) {
      this.stats.errors++; this.stats.last_error = String(e && e.message || e);
      await this.store.saveServedGrade(Object.assign({}, rec, {
        grade_attempts: (rec.grade_attempts || 0) + 1, last_grade_note: `error: ${this.stats.last_error}` }));
      return null;
    }
    if (r.pending) {
      /* THE GATE REFUSING. Not a grade, not a zero, not a guess — the record stays ungraded and
       * is picked up again on a later sweep (REPORTING_RULES 7: a guard counts when it fires). */
      this.stats.not_ready++;
      /* The refusal is RECORDED ONCE PER REASON, not once per sweep. A record waits for the data
       * for a few minutes and the sweeper revisits it every `sweepMs`; writing the same sentence
       * back 50 times would be 50 writes that say nothing new. The note is the evidence that the
       * gate fired, and one is evidence. */
      const note = `${r.gate.reason}: frontier ${r.gate.frontier_ts === null ? 'unknown' : r.gate.frontier_ts}` +
                   ` < needed ${r.gate.need_ts === null ? 'unknown' : r.gate.need_ts}`;
      const sameReason = typeof rec.last_grade_note === 'string' && rec.last_grade_note.startsWith(r.gate.reason);
      if (!sameReason) {
        await this.store.saveServedGrade(Object.assign({}, rec, {
          grade_attempts: (rec.grade_attempts || 0) + 1,
          last_grade_note: note,
          ref_ts: r.ref_ts === undefined ? (rec.ref_ts ?? null) : r.ref_ts
        }));
      }
      return null;
    }
    const o = r.doc;
    const graded = Object.assign({}, rec, {
      graded: true,
      graded_ts: Date.now() / 1000,
      would: o.outcome,
      hit: o.priced === false ? null : (o.outcome === 'T' ? 1 : 0),
      priced: o.priced !== false,
      excluded_from_accuracy: o.priced === false,
      /* 3.23.4 — explicit, and reported both ways. `hit` is untouched by it. */
      no_observation: o.priced === false ? null : o.no_observation === true,
      obs_n: o.obs_n,
      ref_ts: o.ref_ts,
      ref_venue: o.ref_venue || null,
      outcome_ref_price_usd: o.ref_price_usd,
      outcome_max_mult: o.max_mult, outcome_min_mult: o.min_mult, outcome_end_mult: o.end_mult,
      outcome_t_hit_s: o.t_hit_s, outcome_horizon_s: o.horizon_s,
      outcome_graduated_during: o.graduated_during,
      unpriced_reason: o.unpriced_reason || null,
      outcome_source: 'apts-trader/src/grading/outcome.js (3.23.3 observation-gated)',
      last_grade_note: null
    });
    if (o.priced === false) this.stats.unpriced++; else this.stats.graded++;
    if (graded.no_observation === true) this.stats.no_observation++;
    await this.store.saveServedGrade(graded);
    this.emit('graded', graded);
    return graded;
  }
}

module.exports = { ServedGrades, DEFAULT_THROTTLE_S };
