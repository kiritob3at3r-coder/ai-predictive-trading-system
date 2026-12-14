'use strict';
/**
 * Grading (task C2.2) — every forecast that crossed the pre-gate, traded or passed, is graded at
 * ref_block + 300 s through task B's outcome endpoint.
 *
 * Task B's spec (tasks/B-indexer-derived.md B1) is the authority for the wire format:
 *
 *     GET http://127.0.0.1:7820/outcome?token=<0x…>&block=<int>&kind=<ref_kind>
 *
 * The horizon is FIXED at 300 s server-side and is NOT a query parameter. `kind` is a
 * CONTRACT §1 `ref_kind` ("pregate|decision|crew_entry|custom"). A 200 carries the
 * `token_outcomes` document; a 202 means the horizon has not passed yet and carries
 * `retry_after_s`. In mock mode dev/mock-engine.js serves the identical shape on the same
 * port, so mock -> real is only `outcome.mode` in config.json.
 *
 * A grade is never invented. A 202 leaves the call ungraded and schedules a retry; `priced:false`
 * excludes the call from accuracy rather than guessing an outcome.
 */
const { EventEmitter } = require('events');
const { config } = require('../config');

const MAX_ATTEMPTS = 40;

class Grader extends EventEmitter {
  constructor(opts) {
    super();
    this.store = opts.store;
    this.trader = opts.trader;
    this.baseUrl = opts.baseUrl || config.outcome.baseUrl;
    this.path = opts.path || config.outcome.path;
    this.timeoutMs = opts.timeoutMs || config.outcome.timeoutMs;
    // same chain clock the trader uses, so grading works against an accelerated mock too
    this.now = opts.now || (this.trader ? () => this.trader.now() : () => Date.now() / 1000);
    this.horizonS = config.grading.horizonS;
    this.timer = null;
    this.stats = { graded: 0, pending: 0, not_ready: 0, unpriced: 0, errors: 0, last_error: null, last_run_ts: null };
  }

  start() {
    this.timer = setInterval(() => this.sweep().catch((e) => { this.stats.errors++; this.stats.last_error = String(e.message || e); }),
      config.grading.sweepMs);
    if (this.timer.unref) this.timer.unref();
    return this;
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  /** @param kind CONTRACT §1 ref_kind — "decision" for anything the trader itself decided on. */
  async fetchOutcome(token, block, kind) {
    const url = `${this.baseUrl}${this.path}` +
      `?token=${encodeURIComponent(token)}` +
      `&block=${encodeURIComponent(block)}` +
      `&kind=${encodeURIComponent(kind || 'decision')}`;
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, { signal: ctl.signal });
      const body = await res.json().catch(() => null);
      return { status: res.status, body };
    } finally { clearTimeout(to); }
  }

  async sweep() {
    this.stats.last_run_ts = Date.now() / 1000;
    const due = await this.store.ungradedCalls(this.now());
    this.stats.pending = due.length;
    for (const call of due) {
      let r;
      try { r = await this.fetchOutcome(call.token, call.ref_block, call.ref_kind || 'decision'); }
      catch (e) { this.stats.errors++; this.stats.last_error = String(e.message || e); await this._retry(call, 'fetch_failed'); continue; }

      // 202 = the 300 s horizon has not passed yet; task B tells us when to come back.
      if (r.status === 202) {
        this.stats.not_ready++;
        const wait = Number(r.body && r.body.retry_after_s);
        await this._retry(call, 'horizon_not_elapsed', Number.isFinite(wait) ? wait : null);
        continue;
      }
      if (r.status !== 200 || !r.body || !r.body.outcome) { this.stats.errors++; await this._retry(call, `http_${r.status}`); continue; }

      const o = r.body;
      const graded = Object.assign({}, call, {
        graded: true,
        graded_ts: Date.now() / 1000,
        would: o.outcome,                       // "T" | "S" | "O"
        hit: o.priced === false ? null : (o.outcome === 'T' ? 1 : 0),
        priced: o.priced !== false,
        excluded_from_accuracy: o.priced === false,
        outcome_ref_price_usd: o.ref_price_usd === undefined ? null : o.ref_price_usd,
        outcome_max_mult: o.max_mult === undefined ? null : o.max_mult,
        outcome_min_mult: o.min_mult === undefined ? null : o.min_mult,
        outcome_end_mult: o.end_mult === undefined ? null : o.end_mult,
        outcome_t_hit_s: o.t_hit_s === undefined ? null : o.t_hit_s,
        outcome_ref_kind: o.ref_kind === undefined ? null : o.ref_kind,
        outcome_horizon_s: o.horizon_s === undefined ? this.horizonS : o.horizon_s,
        outcome_graduated_during: o.graduated_during === undefined ? null : o.graduated_during,
        outcome_source: this.baseUrl
      });
      if (o.priced === false) this.stats.unpriced++; else this.stats.graded++;
      await this.store.saveCall(graded);
      if (this.trader) this.trader.applyGrade(graded);
      this.emit('graded', graded);
    }
  }

  async _retry(call, why, retryAfterS) {
    const attempts = (call.grade_attempts || 0) + 1;
    const patch = Object.assign({}, call, { grade_attempts: attempts, last_grade_note: why });
    if (attempts >= MAX_ATTEMPTS) {
      patch.graded = true;
      patch.hit = null;
      patch.would = null;
      patch.priced = false;
      patch.excluded_from_accuracy = true;
      patch.last_grade_note = `gave up after ${attempts} attempts (${why}) — no outcome available, not guessed`;
    } else {
      patch.grade_after_ts = this.now() + (Number.isFinite(retryAfterS) ? Math.max(1, retryAfterS) : 15);
    }
    await this.store.saveCall(patch);
    if (this.trader && patch.graded) this.trader.applyGrade(patch);
  }
}

module.exports = { Grader };
