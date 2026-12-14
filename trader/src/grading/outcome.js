'use strict';
/**
 * THE OUTCOME FUNCTION, COMPUTED IN THIS PROJECT — with an OBSERVATION GATE.
 * (OWNER_RULES 3.23.3, task AU.)
 *
 * Why this file exists at all, when `http://127.0.0.1:7820/outcome` already answers the same
 * question: that endpoint computes an outcome as soon as `ref_ts + 300 s` has passed by the WALL
 * CLOCK and then **caches the answer forever** (`derived/apts/lib/server.mjs` — `token_outcomes`
 * is replaced on first computation and returned from cache on every later request). Whatever the
 * indexer had not yet enriched at that instant is missing from the grade permanently, and there
 * is no cache-bypass parameter. Re-running a cached grade is therefore impossible through the
 * endpoint, and 3.23.3 requires exactly that.
 *
 * Measured, not assumed (status/AS-calibration-inversion.md §6 FIX 3, reproduced in
 * status/AU-serve-time-grading.md §4): re-running the same function today moves 266 of 11,656
 * `obs_n` values and flips 20 grades from 0 to 1 and NONE from 1 to 0. The staleness is
 * one-directional, so the cached grades are biased LOW, not merely noisy.
 *
 * So this file is a faithful port of `derived/apts/lib/pricing.mjs outcomeAt()` — same target
 * (1.5x), same stop (0.5x), same 300 s horizon, same 3,600 s reference look-back, same chain-order
 * tie-break, same "strictly after the reference trade" path filter — plus two things the endpoint
 * does not have:
 *
 *   1. `ready()` — the OBSERVATION GATE (3.23.3). A grade is not computed until the indexer's own
 *      frontier has passed `ref_ts + horizon + delay + fold wait`. The endpoint gates on the wall
 *      clock; this gates on how far the DATA has actually reached, which is the thing that was
 *      wrong. It is a guard, and `test/servedgrades.test.js` makes it FIRE (REPORTING_RULES 7).
 *   2. `no_observation` (3.23.4) — `obs_n === 0` with a reference price is an EMPTY path, not a
 *      measured "did not reach +50%". It is marked explicitly here and reported both ways; it is
 *      48.5% of today's graded rows. The `hit` value is NOT changed (3.23.4: do not reclassify
 *      mid-clock).
 *
 * `rhintel` is read through `src/db/readonly.js` and nothing else (OWNER_RULES 8.6), so this file
 * cannot write to the indexer even by mistake. Nothing here touches
 * `/home/rhInteligenceIndexer/derived/apts` — that is another project (8.3).
 */
const ro = require('../db/readonly');

const TARGET_MULT = 1.5;
const STOP_MULT = 0.5;
const REF_LOOKBACK_S = 3600;
const FRONTIER_CACHE_MS = 3000;

/** raw integer string -> whole units as a float, without losing the exponent. Ported verbatim. */
function rawToWhole(raw, decimals) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  let neg = false;
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  if (!/^\d+$/.test(s)) return null;
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 36) return null;
  s = s.replace(/^0+(?=\d)/, '');
  let v;
  if (d === 0) v = Number(s);
  else {
    const pad = s.padStart(d + 1, '0');
    v = Number(`${pad.slice(0, pad.length - d)}.${pad.slice(pad.length - d)}`);
  }
  if (!Number.isFinite(v)) return null;
  return neg ? -v : v;
}

/** One price observation, in the order the chain produced it. Ported verbatim. */
function obsOf(sw, decimals) {
  const q = num(sw.quote_usd);
  if (q === null || !(q > 0)) return null;                 // unpriced leg: no observation
  const dec = (sw.token_decimals !== null && sw.token_decimals !== undefined)
    ? num(sw.token_decimals) : decimals;
  const whole = rawToWhole(sw.token_amount_raw, dec);
  if (whole === null || !(Math.abs(whole) > 0)) return null;
  const price = q / Math.abs(whole);
  if (!Number.isFinite(price) || price <= 0) return null;
  return {
    block: num(sw.block), ts: num(sw.ts), log_index: num(sw.log_index) ?? 0,
    price, venue: sw.venue || null
  };
}

const byChainOrder = (a, b) => (a.block - b.block) || (a.log_index - b.log_index);
const num = (v) => (v === null || v === undefined ? null
  : (typeof v === 'object' && typeof v.toNumber === 'function') ? v.toNumber() : Number(v));

class OutcomeEngine {
  /**
   * @param opts.horizonS  the outcome horizon (300, CONTRACT §1 — fixed, not a parameter of the call)
   * @param opts.delayS    the settle delay added on top of the horizon before a grade may be taken
   * @param opts.collection  injection point for the tests; defaults to the read-only indexer wrapper
   */
  constructor(opts = {}) {
    this.horizonS = Number.isFinite(opts.horizonS) ? opts.horizonS : 300;
    this.delayS = Number.isFinite(opts.delayS) ? opts.delayS : 30;
    this.col = opts.collection || ro.collection;
    this.decimals = new Map();
    this.blockTs = new Map();
    this._frontier = null;
    this._frontierAt = 0;
    this.stats = { computed: 0, not_ready: 0, unpriced: 0, no_observation: 0 };
  }

  /** Token decimals. Read, never defaulted to 18 (REPORTING_RULES 2). */
  async decimalsOf(token) {
    if (this.decimals.has(token)) return this.decimals.get(token);
    const c = await this.col('tokens');
    const t = await c.findOne({ _id: token }, { projection: { decimals: 1 } });
    const d = t ? num(t.decimals) : null;
    if (this.decimals.size > 50000) this.decimals.clear();
    this.decimals.set(token, d);
    return d;
  }

  /** block -> unix ts, from the chain data itself, never from a blocks-per-second formula (6.5). */
  async tsOfBlock(block) {
    const b = Number(block);
    if (this.blockTs.has(b)) return this.blockTs.get(b);
    const c = await this.col('raw_swaps');
    let row = await c.findOne({ block: b }, { projection: { ts: 1 } });
    if (!row) {
      const near = await c.find({ block: { $lte: b, $gt: b - 500 } }, { projection: { ts: 1, block: 1 } })
        .sort({ block: -1 }).limit(1).toArray();
      row = near[0] || null;
    }
    const ts = row ? num(row.ts) : null;
    if (this.blockTs.size > 200000) this.blockTs.clear();
    this.blockTs.set(b, ts);
    return ts;
  }

  /**
   * HOW FAR THE OBSERVATION HAS ACTUALLY REACHED — the quantity 3.23.3 is about.
   *
   * Not the wall clock, and not `rh-ingest` alone: a launchpad token's price comes from the CURVE
   * rows, which `rh-enrich-curve` writes behind ingest on its own cursor. The frontier is the
   * lower of the two, so a block is only called "observed" when BOTH writers have passed it, and
   * the frontier's TIMESTAMP is read from the newest swap at or below that block rather than
   * computed from a block rate.
   */
  async frontier() {
    const now = Date.now();
    if (this._frontier && (now - this._frontierAt) < FRONTIER_CACHE_MS) return this._frontier;
    const st = await this.col('ingest_state');
    const rows = await st.find({ _id: { $in: ['rh-ingest', 'rh-enrich-curve'] } },
      { projection: { last_block: 1 } }).toArray();
    const by = new Map(rows.map((r) => [r._id, num(r.last_block)]));
    const ingest = by.get('rh-ingest');
    const curve = by.get('rh-enrich-curve');
    const blocks = [ingest, curve].filter((b) => Number.isFinite(b));
    if (!blocks.length) {
      // UNKNOWN is explicit (6.7a): with no cursor to read, nothing is called observed.
      this._frontier = { block: null, ts: null, ingest_block: ingest ?? null, curve_block: curve ?? null };
      this._frontierAt = now;
      return this._frontier;
    }
    const block = Math.min(...blocks);
    const swaps = await this.col('raw_swaps');
    const r = await swaps.find({ block: { $lte: block } }, { projection: { ts: 1, block: 1 } })
      .sort({ block: -1 }).limit(1).toArray();
    this._frontier = {
      block, ts: r.length ? num(r[0].ts) : null,
      ingest_block: ingest ?? null, curve_block: curve ?? null
    };
    this._frontierAt = now;
    return this._frontier;
  }

  /**
   * THE GATE (3.23.3). May this reference moment be graded yet?
   *
   * @returns {{ready:boolean, reason:string|null, need_ts:number|null, frontier_ts:number|null}}
   *
   * `ready:false` is a REFUSAL, not a grade of 0 — the caller leaves the record ungraded and comes
   * back. The three ways it refuses, each with its own reason string so a log line says which:
   *   `ref_ts_unknown`   — no block clock for that block yet, so there is no horizon to wait for
   *   `frontier_unknown` — the indexer cursors could not be read; unknown is not "ready"
   *   `horizon_not_observed` — the frontier has not reached ref_ts + horizon + delay + fold wait
   */
  async ready(refTs, foldWaitS) {
    if (!Number.isFinite(refTs)) return { ready: false, reason: 'ref_ts_unknown', need_ts: null, frontier_ts: null };
    const f = await this.frontier();
    const wait = Number.isFinite(foldWaitS) ? Math.max(0, foldWaitS) : 0;
    const need = refTs + this.horizonS + this.delayS + wait;
    if (!Number.isFinite(f.ts)) return { ready: false, reason: 'frontier_unknown', need_ts: need, frontier_ts: null };
    if (f.ts < need) return { ready: false, reason: 'horizon_not_observed', need_ts: need, frontier_ts: f.ts };
    return { ready: true, reason: null, need_ts: need, frontier_ts: f.ts };
  }

  /**
   * The CONTRACT §1 `token_outcomes` shape for one (token, ref_block), computed now.
   *
   * Returns `{ pending: true, gate }` when the observation gate refuses, and `{ doc }` otherwise.
   * `doc.no_observation` is the 3.23.4 marker: TRUE when a reference price existed and the path
   * after it was empty. `hit` is unchanged by it.
   */
  async outcomeAt(token, refBlock, opts = {}) {
    const horizonS = Number.isFinite(opts.horizonS) ? opts.horizonS : this.horizonS;
    const refKind = opts.refKind || 'decision';
    const decimals = await this.decimalsOf(token);
    const refTs = await this.tsOfBlock(refBlock);

    const base = {
      token, ref_block: Number(refBlock), ref_kind: refKind, horizon_s: horizonS,
      ref_price_usd: 0, outcome: 'O', t_hit_s: 0,
      max_mult: 0, min_mult: 0, end_mult: 0,
      priced: false, graduated_during: false, ref_ts: refTs, obs_n: 0,
      no_observation: false, ref_venue: null, computed_ts: Math.floor(Date.now() / 1000)
    };

    if (decimals === null || refTs === null) {
      this.stats.unpriced++;
      return { doc: Object.assign({}, base, {
        unpriced_reason: decimals === null ? 'decimals_unknown' : 'block_ts_unknown' }) };
    }

    const gate = opts.skipGate ? { ready: true, reason: null } : await this.ready(refTs, opts.foldWaitS);
    if (!gate.ready) { this.stats.not_ready++; return { pending: true, gate, ref_ts: refTs }; }

    const endTs = refTs + horizonS;
    const swaps = await this.col('raw_swaps');
    const rows = await swaps.find(
      { token, ts: { $gte: refTs - REF_LOOKBACK_S, $lte: endTs } },
      { projection: { block: 1, ts: 1, log_index: 1, quote_usd: 1, token_amount_raw: 1,
                      token_decimals: 1, venue: 1 } }
    ).sort({ ts: 1 }).toArray();

    const obs = [];
    for (const r of rows) { const o = obsOf(r, decimals); if (o) obs.push(o); }
    obs.sort(byChainOrder);

    // the reference trade: the last priced observation at or before ref_block (block-bounded, 6.5)
    let ref = null;
    for (const o of obs) { if (o.block <= refBlock && o.ts >= refTs - REF_LOOKBACK_S && o.ts <= refTs) ref = o; }
    if (!ref) {
      this.stats.unpriced++;
      return { doc: Object.assign({}, base, { unpriced_reason: 'no_priced_swap_at_or_before_ref_block' }) };
    }

    const path = obs.filter((o) => o.ts >= refTs && o.ts <= endTs && byChainOrder(o, ref) > 0);
    const preCurve = ref.venue === 'curve';
    let sawPool = false, max = 1, min = 1, end = 1, hit = 0, outcome = 'O';
    for (const o of path) {
      if (o.venue && o.venue !== 'curve') sawPool = true;
      const mult = o.price / ref.price;
      if (mult > max) max = mult;
      if (mult < min) min = mult;
      end = mult;
      if (!hit) {
        if (mult >= TARGET_MULT) { outcome = 'T'; hit = o.ts - refTs; }
        else if (mult <= STOP_MULT) { outcome = 'S'; hit = o.ts - refTs; }
      }
    }
    this.stats.computed++;
    if (!path.length) this.stats.no_observation++;
    return { doc: Object.assign({}, base, {
      ref_price_usd: ref.price, outcome, t_hit_s: outcome === 'O' ? 0 : hit,
      max_mult: max, min_mult: min, end_mult: end, priced: true,
      graduated_during: preCurve && sawPool, obs_n: path.length,
      /* 3.23.4 — an EMPTY path is not a measured "did not reach +50%". The marker is explicit and
       * the grade is reported both ways; `hit` is deliberately NOT changed (the rug-vs-quiet
       * distinction is a later owner decision and must not move mid-clock). */
      no_observation: path.length === 0,
      ref_venue: ref.venue
    }) };
  }
}

module.exports = { OutcomeEngine, rawToWhole, obsOf, byChainOrder, TARGET_MULT, STOP_MULT, REF_LOOKBACK_S };
