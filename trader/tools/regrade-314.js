#!/usr/bin/env node
'use strict';
/**
 * TASK AU — RETROACTIVE 3.14 RE-GRADE.  (OWNER_RULES 3.23.1 / 3.23.3)
 *
 *   "v2.2's clock does NOT reset — same model, corrected instrument — and the entire clock period
 *    is re-graded retroactively on the 3.14 basis, with the 24 h evaluation reported on it."
 *
 * WHAT IT DOES
 *   1. Reads every v2.2 forecast this project SERVED in the window (`apts.forecasts`), groups them
 *      by token and thins each token to 3.14's cadence — one per token per 30 s, greedily from the
 *      token's first served forecast. This is the identical rule the live minter applies
 *      (`src/grading/servedgrades.js`), so the retroactive population and the live one are one
 *      population and not two.
 *   2. Grades each surviving moment with `src/grading/outcome.js` — our own computation, gated on
 *      the indexer's OBSERVATION FRONTIER (3.23.3), not on the wall clock. A moment whose horizon
 *      the data has not reached is written UNGRADED and picked up later by the live sweeper.
 *   3. Writes to `apts.served_grades`. Our database, approved (3.23.3).
 *
 * WHAT IT NEVER DOES
 *   - It never writes to `rhintel` (`src/db/readonly.js` throws on every mutating method, 8.6).
 *   - It never touches `/home/rhInteligenceIndexer/derived/apts` — another project (8.3/8.6).
 *   - It makes ZERO requests to the node (8.11): every read is Mongo. It still yields — see
 *     `paused()` — whenever the indexer's own data age exceeds 10 s, because if the chain data is
 *     falling behind, a backfill is the first thing that should get out of the way.
 *
 *   node tools/regrade-314.js --since=<epoch> [--until=<epoch>] [--limit-tokens=N] [--dry]
 *   node tools/regrade-314.js --stale-calls [--apply]     # the 3.23.3 cached-grade re-run
 */
const ro = require('../src/db/readonly');
const apts = require('../src/db/apts');
const { OutcomeEngine, REF_LOOKBACK_S } = require('../src/grading/outcome');
const { config } = require('../src/config');

const ARGS = new Map(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true];
}));
const HORIZON = config.grading.horizonS;
const DELAY = config.grading.delayS;
const THROTTLE = config.grading.servedThrottleS || 30;
const CONCURRENCY = 2;                       // 8.11's "at most 2 in flight", applied to Mongo too
const MAX_DATA_AGE_S = 10;                   // 8.11: pause while the chain data is stale

const log = (s) => console.error(`[regrade-314 ${new Date().toISOString().slice(11, 19)}] ${s}`);

/** 8.11 — is the indexer's data stale right now? Read from its own cursor, no node call. */
async function dataAgeS() {
  const st = await ro.collection('ingest_state');
  const r = await st.findOne({ _id: 'rh-ingest' }, { projection: { updated_ts: 1 } });
  if (!r || !Number.isFinite(r.updated_ts)) return null;
  return Math.floor(Date.now() / 1000) - r.updated_ts;
}
let pausedTotalS = 0;
async function yieldIfStale() {
  for (;;) {
    const age = await dataAgeS();
    if (age === null || age <= MAX_DATA_AGE_S) return;
    log(`PAUSING (8.11): indexer data age ${age}s > ${MAX_DATA_AGE_S}s — rh-ingest has priority`);
    await new Promise((r) => setTimeout(r, 5000));
    pausedTotalS += 5;
  }
}

/** 3.14's cadence, applied to a token's served forecasts. Identical rule to the live minter. */
function thin(rows, throttleS) {
  const out = [];
  let last = null;
  for (const f of rows.slice().sort((a, b) => (a.ts - b.ts) || (a.block - b.block))) {
    if (last === null || (f.ts - last) >= throttleS) { out.push(f); last = f.ts; }
  }
  return out;
}

async function backfill() {
  const since = Number(ARGS.get('since'));
  const until = ARGS.get('until') ? Number(ARGS.get('until')) : Math.floor(Date.now() / 1000);
  if (!Number.isFinite(since)) throw new Error('--since=<epoch> is required');
  const version = String(ARGS.get('version') || 'v2.2');
  const dry = Boolean(ARGS.get('dry'));

  const fcol = await apts.col('forecasts');
  const q = { engine_model_version: version, ts: { $gte: since, $lte: until } };
  const total = await fcol.countDocuments(q);
  log(`census: ${total} served ${version} forecasts in [${since}, ${until}]`);

  const byTok = new Map();
  const cur = fcol.find(q, { projection: { id: 1, token: 1, sym: 1, block: 1, ts: 1, p_target: 1,
    p_raw: 1, naive: 1, lp_fold_wait_ms: 1, engine_model_version: 1 } });
  for await (const f of cur) {
    if (!byTok.has(f.token)) byTok.set(f.token, []);
    byTok.get(f.token).push(f);
  }
  log(`tokens: ${byTok.size}`);

  let kept = 0;
  const work = [];
  for (const [token, rows] of byTok) {
    const t = thin(rows, THROTTLE);
    kept += t.length;
    work.push([token, t]);
  }
  log(`3.14 basis: ${kept} of ${total} served forecasts survive the one-per-token-per-30s cadence (${(100 * kept / total).toFixed(1)}%)`);
  if (dry) { log('--dry: nothing written'); return { total, tokens: byTok.size, kept }; }

  const oe = new OutcomeEngine({ horizonS: HORIZON, delayS: DELAY });
  const frontier = await oe.frontier();
  log(`observation frontier: block ${frontier.block} ts ${frontier.ts} (ingest ${frontier.ingest_block}, curve ${frontier.curve_block})`);

  const sg = await apts.col('served_grades');
  const stats = { minted: 0, graded: 0, hit: 0, unpriced: 0, no_observation: 0, not_ready: 0, errors: 0, tokens: 0 };
  const queue = work.slice();

  async function worker() {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      const [token, rows] = item;
      try { await doToken(token, rows); } catch (e) { stats.errors++; log(`token ${token}: ${e.message}`); }
      stats.tokens++;
      if (stats.tokens % 250 === 0) {
        await yieldIfStale();
        log(`tokens ${stats.tokens}/${work.length} · minted ${stats.minted} · graded ${stats.graded} · not_ready ${stats.not_ready}`);
      }
    }
  }

  /**
   * One token, one window read. The per-record work is then pure arithmetic over that window,
   * which is what keeps a 50,000-record backfill inside a couple of minutes of Mongo time instead
   * of 150,000 separate queries.
   */
  async function doToken(token, rows) {
    const swaps = await ro.collection('raw_swaps');
    const loTs = Math.min(...rows.map((r) => r.ts)) - REF_LOOKBACK_S - 120;
    const hiTs = Math.max(...rows.map((r) => r.ts)) + HORIZON + 120;
    const raw = await swaps.find({ token, ts: { $gte: loTs, $lte: hiTs } },
      { projection: { block: 1, ts: 1, log_index: 1, quote_usd: 1, token_amount_raw: 1,
        token_decimals: 1, venue: 1 } }).sort({ ts: 1 }).toArray();
    const decimals = await oe.decimalsOf(token);
    const { obsOf, byChainOrder } = require('../src/grading/outcome');
    const obs = [];
    for (const r of raw) { const o = obsOf(r, decimals); if (o) obs.push(o); }
    obs.sort(byChainOrder);

    const ops = [];
    for (const f of rows) {
      // the block clock: this token's own row at that block when it has one, else the shared clock
      let refTs = null;
      for (const o of obs) if (o.block === f.block) { refTs = o.ts; break; }
      if (refTs === null) refTs = await oe.tsOfBlock(f.block);

      const foldWaitS = Number.isFinite(f.lp_fold_wait_ms) ? f.lp_fold_wait_ms / 1000 : 0;
      const rec = {
        id: `${token}:${f.block}`, token, sym: f.sym || null,
        ref_block: f.block, ref_kind: 'decision', ts: f.ts, ref_ts: refTs,
        said: capped(f.p_target), p_target: numOrNull(f.p_target), p_raw: numOrNull(f.p_raw),
        naive: numOrNull(f.naive), forecast_id: f.id || null,
        engine_model_version: f.engine_model_version || null,
        model_version: config.modelVersion, variant: 'live', source: 'serve',
        lp_fold_wait_ms: Number.isFinite(f.lp_fold_wait_ms) ? f.lp_fold_wait_ms : null,
        fold_wait_known: Number.isFinite(f.lp_fold_wait_ms),
        backfilled: true,
        graded: false, hit: null, would: null, priced: null, obs_n: null, no_observation: null
      };
      stats.minted++;

      // THE GATE (3.23.3), read off the frontier this run started with.
      if (refTs === null) { rec.last_grade_note = 'ref_ts_unknown'; ops.push(rec); stats.not_ready++; continue; }
      if (!Number.isFinite(frontier.ts) || frontier.ts < refTs + HORIZON + DELAY + foldWaitS) {
        rec.last_grade_note = `horizon_not_observed: frontier ${frontier.ts} < needed ${refTs + HORIZON + DELAY + foldWaitS}`;
        ops.push(rec); stats.not_ready++; continue;
      }

      const endTs = refTs + HORIZON;
      let ref = null;
      for (const o of obs) if (o.block <= f.block && o.ts >= refTs - REF_LOOKBACK_S && o.ts <= refTs) ref = o;
      if (decimals === null || !ref) {
        Object.assign(rec, { graded: true, graded_ts: Date.now() / 1000, priced: false, hit: null,
          would: null, excluded_from_accuracy: true, obs_n: 0, no_observation: null,
          unpriced_reason: decimals === null ? 'decimals_unknown' : 'no_priced_swap_at_or_before_ref_block',
          outcome_source: 'apts-trader/tools/regrade-314.js' });
        stats.unpriced++; ops.push(rec); continue;
      }
      const path = obs.filter((o) => o.ts >= refTs && o.ts <= endTs && byChainOrder(o, ref) > 0);
      let max = 1, min = 1, end = 1, tHit = 0, outcome = 'O', sawPool = false;
      for (const o of path) {
        if (o.venue && o.venue !== 'curve') sawPool = true;
        const m = o.price / ref.price;
        if (m > max) max = m;
        if (m < min) min = m;
        end = m;
        if (!tHit) {
          if (m >= 1.5) { outcome = 'T'; tHit = o.ts - refTs; }
          else if (m <= 0.5) { outcome = 'S'; tHit = o.ts - refTs; }
        }
      }
      Object.assign(rec, {
        graded: true, graded_ts: Date.now() / 1000, priced: true, excluded_from_accuracy: false,
        would: outcome, hit: outcome === 'T' ? 1 : 0,
        obs_n: path.length, no_observation: path.length === 0,
        ref_venue: ref.venue || null,
        outcome_ref_price_usd: ref.price, outcome_max_mult: max, outcome_min_mult: min,
        outcome_end_mult: end, outcome_t_hit_s: outcome === 'O' ? 0 : tHit,
        outcome_horizon_s: HORIZON, outcome_graduated_during: ref.venue === 'curve' && sawPool,
        outcome_source: 'apts-trader/tools/regrade-314.js (3.23.3 observation-gated)'
      });
      stats.graded++;
      if (rec.hit === 1) stats.hit++;
      if (rec.no_observation) stats.no_observation++;
      ops.push(rec);
    }
    if (ops.length) {
      await sg.bulkWrite(ops.map((r) => ({
        updateOne: { filter: { id: r.id }, update: { $set: Object.assign({ model_version: config.modelVersion }, r) }, upsert: true }
      })), { ordered: false });
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  log(`DONE  ${JSON.stringify(stats)}  paused_total_s=${pausedTotalS}`);
  return stats;
}

/**
 * OWNER_RULES 3.23.3 — RE-RUN THE CACHED STALE GRADES, and MEASURE the movement first.
 *
 * `token_outcomes` is computed once at `ref_ts + horizon` and cached forever, so whatever the
 * indexer had not enriched at that instant is missing from that grade permanently. This compares
 * every graded v2.2 call's CACHED outcome with the same function run today, reports the movement,
 * and (with --apply) writes the corrected values into `apts.calls` — our data — keeping the old
 * values beside them in a `regrade_314` audit sub-document so nothing is silently rewritten.
 */
async function staleCalls() {
  const apply = Boolean(ARGS.get('apply'));
  const version = String(ARGS.get('version') || 'v2.2');
  const until = ARGS.get('until') ? Number(ARGS.get('until')) : null;
  const ccol = await apts.col('calls');
  const q = { engine_model_version: version, graded: true, priced: true, variant: { $in: ['live', null] } };
  if (until) q.ts = { $lte: until };
  const calls = await ccol.find(q, { projection: { id: 1, token: 1, ref_block: 1, said: 1, naive: 1,
    hit: 1, would: 1, ts: 1, ref_kind: 1 } }).toArray();
  console.log(`# census: ${calls.length} graded+priced ${version} calls`);

  const to = await ro.collection('token_outcomes');
  const oe = new OutcomeEngine({ horizonS: HORIZON, delayS: DELAY });
  const frontier = await oe.frontier();
  console.log(`# observation frontier: block ${frontier.block} ts ${frontier.ts}`);

  const moved = { obs_n: 0, hit_0_to_1: 0, hit_1_to_0: 0, no_cached: 0, not_ready: 0, unpriced: 0, same: 0 };
  const changes = [];
  const queue = calls.slice();
  async function worker() {
    for (;;) {
      const c = queue.shift();
      if (!c) return;
      const cached = await to.findOne({ _id: `${c.token}:${c.ref_block}` });
      const r = await oe.outcomeAt(c.token, c.ref_block, { refKind: c.ref_kind || 'decision' });
      if (r.pending) { moved.not_ready++; continue; }
      const d = r.doc;
      if (d.priced === false) { moved.unpriced++; continue; }
      const newHit = d.outcome === 'T' ? 1 : 0;
      if (!cached) moved.no_cached++;
      const oldObs = cached ? cached.obs_n : null;
      if (oldObs !== null && oldObs !== d.obs_n) moved.obs_n++;
      if (c.hit === 0 && newHit === 1) moved.hit_0_to_1++;
      else if (c.hit === 1 && newHit === 0) moved.hit_1_to_0++;
      else moved.same++;
      if ((oldObs !== null && oldObs !== d.obs_n) || c.hit !== newHit) {
        changes.push({ id: c.id, token: c.token, ref_block: c.ref_block, said: c.said,
          old_hit: c.hit, new_hit: newHit, old_obs_n: oldObs, new_obs_n: d.obs_n,
          old_would: c.would, new_would: d.outcome, max_mult: d.max_mult, no_observation: d.no_observation });
      }
      if (moved.same + moved.obs_n > 0 && (moved.same % 2000 === 0)) await yieldIfStale();
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(JSON.stringify(moved, null, 1));
  console.log(`# rows whose obs_n or hit moved: ${changes.length}`);
  if (ARGS.get('out')) {
    require('fs').writeFileSync(String(ARGS.get('out')), JSON.stringify(changes, null, 1));
    console.log(`# every changed row, before and after, written to ${ARGS.get('out')} (nothing is rewritten unrecorded)`);
  }
  console.log(`# hit 0 -> 1: ${moved.hit_0_to_1}   hit 1 -> 0: ${moved.hit_1_to_0}`);
  if (apply) {
    let n = 0;
    for (const ch of changes) {
      await ccol.updateOne({ id: ch.id }, { $set: {
        hit: ch.new_hit, would: ch.new_would, obs_n: ch.new_obs_n, no_observation: ch.no_observation,
        regrade_314: { at: Math.floor(Date.now() / 1000), prev_hit: ch.old_hit, prev_obs_n: ch.old_obs_n,
          prev_would: ch.old_would, reason: 'OWNER_RULES 3.23.3 — cached grade re-run after the full horizon was observed',
          source: 'apts-trader/tools/regrade-314.js' } } });
      n++;
    }
    console.log(`# applied ${n} corrections to apts.calls (each carries its own regrade_314 audit)`);
  } else {
    console.log('# measurement only — pass --apply to write the corrections');
  }
  return { moved, changes };
}

const numOrNull = (v) => (Number.isFinite(v) ? v : null);
/** the same cap the live book applies (rules.js LOCKED.p_cap), so `said` means one thing everywhere */
const { effectiveP } = require('../src/trader/rules');
const capped = (p) => (Number.isFinite(p) ? effectiveP(p) : null);

(async () => {
  const out = ARGS.get('stale-calls') ? await staleCalls() : await backfill();
  if (ARGS.get('json')) console.log(JSON.stringify(out));
  await apts.close().catch(() => {});
  await ro.close().catch(() => {});
  process.exit(0);
})().catch((e) => { console.error('fatal:', e && e.stack || e); process.exit(1); });
