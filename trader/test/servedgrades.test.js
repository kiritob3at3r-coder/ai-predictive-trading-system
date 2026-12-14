#!/usr/bin/env node
'use strict';
/**
 * OWNER_RULES 3.14 / 3.23.1 / 3.23.3 / 3.23.4 — GRADE WHAT WE SERVE.  (task AU)
 *
 * REPORTING_RULES 7: every guard below is made to FIRE, and then shown letting the same input
 * through once the condition it guards is satisfied, so the test can tell the guard from its
 * absence. Nothing here touches a database, a port or a process: the store and the indexer
 * collections are injected, so this suite is isolated by construction (task AR).
 *
 * PART A is the proof the owner asked for: **a token whose `p` stays at or above 0.40 for its
 * whole life must produce MULTIPLE graded records, where today it produces exactly one, anchored
 * on its final forecast.** Both samplings run over the SAME forecast stream in one pass.
 *
 * Run:  node test/servedgrades.test.js
 */
const { Trader } = require('../src/trader/trader');
const { ServedGrades } = require('../src/grading/servedgrades');
const { OutcomeEngine } = require('../src/grading/outcome');
const accuracy = require('../src/grading/accuracy');

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } else console.log(`  ok    ${w}`); return c; };

/** A store that keeps everything in memory. Same method names src/store.js exposes. */
function memStore() {
  const calls = new Map(), served = new Map(), forecasts = [];
  return {
    calls, served, forecasts,
    async activeVersion() { return null; },
    async latestBankroll() { return null; },
    async firstRunTs(v, fb) { return fb; },
    async recentOrders() { return []; },
    async recentCalls() { return []; },
    async openPositions() { return []; },
    async saveBankroll() {},
    async saveForecast(m) { forecasts.push(m); return m; },
    async saveCall(c) { calls.set(c.id, c); return c; },
    async saveServedGrade(r) { served.set(r.id, Object.assign({}, served.get(r.id), r)); return r; },
    async ungradedServedGrades(limit) {
      return [...served.values()].filter((r) => r.graded !== true).sort((a, b) => a.ts - b.ts).slice(0, limit || 50);
    },
    async gradedServedGrades(v, limit) {
      return [...served.values()].filter((r) => r.graded === true && (!v || r.engine_model_version === v)).slice(0, limit || 1000);
    }
  };
}

/** The engine's `forecast` message. p is what the model says at that block. */
const FC = (token, block, ts, p) => ({
  type: 'forecast', v: 1, id: `${token}:${block}`, token, sym: 'HOLD', block, ts,
  model_version: 'v2.2', p_target: p, p_raw: p, naive: 0.25, p_timeout: 0.1, p_stop: 0.2,
  points: { scout: 0, crew: 0, wal: 0.05, flow: 0.1 }, evidence: {},
  ref_price_usd: 1, mcap_usd: 12000, lp_fold_wait_ms: 0
});

(async () => {

console.log('\n== PART A — THE PROOF (3.22d -> 3.23.1): a token held above p_break for its whole life');
{
  const store = memStore();
  const sg = new ServedGrades({ store, outcome: null, throttleS: 30 });
  sg.outcome = new OutcomeEngine({});                      // never swept here; minting only
  const trader = await new Trader({ store, variant: 'live', servedGrades: sg }).init();
  trader.stop();                                           // no timers: this test drives time itself

  /* 300 chain seconds of a token whose p NEVER dips below p_break = 0.40. One forecast every
   * 5 s, which is roughly what the engine produces for a listed token. Block-anchored: ~10
   * blocks per timestamp second on this chain (6.5). */
  const TOKEN = '0x' + 'a1'.repeat(20);
  const t0 = 1790300000, b0 = 72000000;
  let n = 0;
  for (let i = 0; i <= 60; i++) {
    const ts = t0 + i * 5, block = b0 + i * 50;
    await trader.onForecast(FC(TOKEN, block, ts, 0.44));
    n++;
  }
  // the engine finally drops the token — the ONLY exit an episode above p_break has (3.22d)
  trader.onToken({ type: 'token', token: TOKEN, sym: 'HOLD', status: 'dropped', ts: t0 + 305, block: b0 + 3050 });

  const recs = [...store.served.values()];
  const callRows = [...store.calls.values()];

  ok(n === 61, `the book served ${n} forecasts for this token, every one of them at p = 0.44 (>= p_break 0.40)`);
  ok(callRows.length === 1, `the EPISODE produced exactly ${callRows.length} graded call — the old basis`);
  ok(callRows[0].reason === 'engine dropped the token',
    `and it closed on "${callRows[0].reason}", which is the only exit a p >= 0.40 episode has`);
  ok(callRows[0].ref_block === b0 + 60 * 50,
    `the call is anchored on the token's LAST forecast (block ${callRows[0].ref_block}), not its first`);

  ok(recs.length > 1, `THE SERVE-TIME BASIS PRODUCED ${recs.length} GRADED RECORDS FOR THE SAME TOKEN — multiple, not one`);
  ok(recs.length === 11, `and it produced exactly 11: 300 s of life at one record per 30 s, plus the first (got ${recs.length})`);
  const blocks = recs.map((r) => r.ref_block).sort((a, b) => a - b);
  ok(new Set(blocks).size === recs.length, 'every record is anchored on a DIFFERENT block (6.5) — none reuses the episode anchor');
  ok(blocks[0] === b0, `the first record is anchored at the token's FIRST forecast block (${blocks[0]}), which the episode basis never grades`);
  ok(recs.every((r) => r.source === 'serve'), 'every record is marked source "serve" — none came from an episode close');
  ok(recs.every((r) => r.said === 0.44), 'each record carries the probability as served AT THAT MOMENT');
  ok(recs.every((r) => r.id === `${r.token}:${r.ref_block}`), 'the record id is token:block — block-anchored, never a timestamp (6.5)');

  /* THE DECOUPLING, stated as the ratio the owner asked about. */
  console.log(`        episode basis: 1 record   ·   3.14 basis: ${recs.length} records   ·   same 61 served forecasts`);
}

console.log('\n== PART B — the 30 s cadence GUARD FIRES (3.14: one per token per 30 s)');
{
  const store = memStore();
  const sg = new ServedGrades({ store, throttleS: 30 });
  const TOKEN = '0x' + 'b2'.repeat(20);
  const t0 = 1790300000, b0 = 72100000;
  const a = await sg.mint(FC(TOKEN, b0, t0, 0.5), 0.5);
  const b = await sg.mint(FC(TOKEN, b0 + 10, t0 + 1, 0.5), 0.5);
  const c = await sg.mint(FC(TOKEN, b0 + 290, t0 + 29, 0.5), 0.5);
  const d = await sg.mint(FC(TOKEN, b0 + 300, t0 + 30, 0.5), 0.5);
  ok(a !== null, 'the first forecast for a token is always recorded');
  ok(b === null && c === null, 'GUARD FIRES: forecasts 1 s and 29 s later are REFUSED — one per token per 30 s');
  ok(d !== null, 'and the forecast at exactly 30 s is recorded, so the guard is a cadence and not a mute');
  ok(sg.stats.throttled === 2 && sg.stats.minted === 2, `counted: ${sg.stats.minted} minted, ${sg.stats.throttled} throttled`);

  // a DIFFERENT token is never throttled by the first one's cadence — each token counted equally (3.18.2)
  const OTHER = '0x' + 'c3'.repeat(20);
  ok((await sg.mint(FC(OTHER, b0 + 11, t0 + 1, 0.5), 0.5)) !== null,
    'a different token is unaffected: the cadence is per token, so a busy token gets no extra votes');
}

console.log('\n== PART C — decoupled from episode closure (3.23.1)');
{
  const store = memStore();
  const sg = new ServedGrades({ store, throttleS: 30 });
  const trader = await new Trader({ store, variant: 'live', servedGrades: sg }).init();
  trader.stop();
  const TOKEN = '0x' + 'd4'.repeat(20);
  const t0 = 1790300000, b0 = 72200000;
  await trader.onForecast(FC(TOKEN, b0, t0, 0.44));
  // close the episode the way a low forecast would: p under p_break
  await trader.onForecast(FC(TOKEN, b0 + 10, t0 + 1, 0.20));
  await trader._ageOutEpisodes();
  const ep = trader.episodes.get(TOKEN);
  ok(ep && ep.state === 'done', `the episode is closed (state "${ep && ep.state}")`);
  ok([...store.calls.values()].length === 1, 'and it wrote its one call, exactly as before — nothing about the trade log changed');
  const before = store.served.size;
  await trader.onForecast(FC(TOKEN, b0 + 400, t0 + 40, 0.55));
  ok(store.served.size === before + 1,
    'a forecast served AFTER the episode closed still mints a graded record — closure is no longer the sampling rule');
  ok(trader.episodes.get(TOKEN).state === 'done', 'and minting did not reopen or touch the episode');
}

console.log('\n== PART D — the OBSERVATION GATE fires (3.23.3): no grade until the data has reached the horizon');
{
  /* The indexer, faked at exactly the two reads outcome.js makes of it. `frontierBlock` is how far
   * rh-ingest / rh-enrich-curve have written; `swaps` are the token's priced rows. */
  let frontierBlock = 72300100;
  const REF_BLOCK = 72300000, REF_TS = 1790310000;
  const swaps = [
    { block: REF_BLOCK, ts: REF_TS, log_index: 1, quote_usd: 100, token_amount_raw: '1000000000000000000', venue: 'v4' },
    { block: REF_BLOCK + 1000, ts: REF_TS + 100, log_index: 1, quote_usd: 200, token_amount_raw: '1000000000000000000', venue: 'v4' }
  ];
  const cursor = (rows) => {
    const st = { rows: rows.slice() };
    const api = {
      sort(spec) { const k = Object.keys(spec)[0]; st.rows.sort((a, b) => (a[k] - b[k]) * spec[k]); return api; },
      limit(n) { st.rows = st.rows.slice(0, n); return api; },
      async toArray() { return st.rows; }
    };
    return api;
  };
  const collection = async (name) => ({
    async findOne(q) {
      if (name === 'tokens') return { _id: q._id, decimals: 18 };
      if (name === 'raw_swaps' && Number.isFinite(q.block)) return swaps.find((s) => s.block === q.block) || null;
      return null;
    },
    find(q) {
      if (name === 'ingest_state') return cursor([{ _id: 'rh-ingest', last_block: frontierBlock },
        { _id: 'rh-enrich-curve', last_block: frontierBlock }]);
      if (name === 'raw_swaps') {
        if (q.block && q.block.$lte !== undefined) return cursor(swaps.filter((s) => s.block <= q.block.$lte));
        if (q.ts) return cursor(swaps.filter((s) => s.ts >= q.ts.$gte && s.ts <= q.ts.$lte));
      }
      return cursor([]);
    }
  });

  const oe = new OutcomeEngine({ horizonS: 300, delayS: 30, collection });
  const early = await oe.outcomeAt('0xtok', REF_BLOCK, { foldWaitS: 0 });
  ok(early.pending === true, 'GUARD FIRES: with the indexer only 100 s past the reference, the grade is REFUSED');
  ok(early.gate.reason === 'horizon_not_observed', `and it says why: ${early.gate.reason}`);
  ok(early.gate.need_ts === REF_TS + 330, `it needed frontier ts ${early.gate.need_ts} (ref + 300 s horizon + 30 s delay) and had ${early.gate.frontier_ts}`);

  // the fold wait is part of the wait (3.17.5 / 3.23.3), so a forecast that waited is gated later
  const withFold = await oe.ready(REF_TS, 5);
  ok(withFold.need_ts === REF_TS + 335, `a 5 s fold wait moves the gate to ${withFold.need_ts}, not ${REF_TS + 330}`);

  // now let the data reach past the horizon and the SAME call goes through. The frontier's ts is
  // read from the newest swap at or below the frontier BLOCK, so a row past the horizon is what
  // makes the frontier late enough — exactly how it works against the real indexer.
  swaps.push({ block: REF_BLOCK + 10000, ts: REF_TS + 1000, log_index: 1, quote_usd: 5, token_amount_raw: '1000000000000000000', venue: 'v4' });
  frontierBlock = REF_BLOCK + 10000;
  oe._frontierAt = 0;                                  // the 3 s frontier cache, expired by hand
  const late = await oe.outcomeAt('0xtok', REF_BLOCK, { foldWaitS: 0 });
  ok(late.pending === undefined && late.doc, 'the SAME reference grades once the frontier passes it — a gate, not a mute');
  ok(late.doc.priced === true && late.doc.obs_n === 1, `priced, obs_n ${late.doc.obs_n}`);
  ok(late.doc.outcome === 'T' && late.doc.max_mult === 2, 'and it read the outcome: 2.0x is a T at the 1.5x target');
  ok(late.doc.no_observation === false, 'no_observation is false when the path is non-empty');

  // an EMPTY path (3.23.4)
  const EMPTY_TS = REF_TS + 100;
  swaps.push({ block: REF_BLOCK + 1000, ts: EMPTY_TS, log_index: 2, quote_usd: 200, token_amount_raw: '1000000000000000000', venue: 'v4' });
  frontierBlock = REF_BLOCK + 10000;
  oe._frontierAt = 0;
  const quiet = await oe.outcomeAt('0xtok', REF_BLOCK + 1000, { foldWaitS: 0 });
  ok(quiet.doc && quiet.doc.priced === true, 'a reference with a price but nothing after it is still `priced`');
  ok(quiet.doc.obs_n === 0, 'obs_n is 0 — the price path after the reference trade is EMPTY');
  ok(quiet.doc.no_observation === true, '3.23.4: it is marked `no_observation`, explicitly');
  ok(quiet.doc.outcome === 'O', 'and `hit` would be 0 — the marker does NOT reclassify it mid-clock (3.23.4)');
}

console.log('\n== PART E — the Accuracy card reads the 3.14 population and reports no_observation BOTH ways (3.23.2/3.23.4)');
{
  const R = (said, hit, noObs, ver) => ({ graded: true, said, naive: 0.25, hit, no_observation: noObs,
    engine_model_version: ver || 'v2.2', ts: 1790300000 });
  const rows = [R(0.45, 1, false), R(0.45, 0, true), R(0.45, 1, false), R(0.45, 0, true),
    R(0.35, 1, false), R(0.35, 0, false), R(0.55, 0, true), R(0.62, 1, false), R(0.75, 0, false)];
  const a = accuracy.compute(rows.concat([R(0.9, 1, false, 'v2')]), 'v2.2');
  ok(a.basis === '3.14', `the card names its basis: ${a.basis}`);
  ok(a.population === 'apts.served_grades', `and its population: ${a.population}`);
  ok(a.n === 9 && a.pooled_versions_excluded === 1, 'one model only: 9 rows in, 1 other-version row excluded (3.22c)');
  ok(a.no_observation.n === 3, `no_observation rows counted: ${a.no_observation.n} of ${a.n} (${Math.round(a.no_observation.share * 100)}%)`);
  ok(a.no_observation.with.n === 9 && a.no_observation.without.n === 6,
    `skill BOTH WAYS: with ${a.no_observation.with.n} rows, without ${a.no_observation.without.n}`);
  ok(a.no_observation.with.skill !== a.no_observation.without.skill,
    `and the two differ (${a.no_observation.with.skill} vs ${a.no_observation.without.skill}) — which is the point of reporting both`);
  ok(a.reliability.length === 10, 'the full decile reliability table is published (3.23.5 reads it)');
  const hi = a.reliability.find((b) => b.lo === 0.4);
  ok(Array.isArray(hi.ci95) && hi.n === 4, `every bin carries n and a Wilson 95% interval: [0.4,0.5) n=${hi.n} ci=${JSON.stringify(hi.ci95)}`);
  ok(a.bins[0].hit !== null, 'the card`s own bins keep the shape the page already reads (lo, hi, n, hit)');

  /* TWO CODE PATHS FOR ONE NUMBER — the live process bins in the database (store.servedGradeBuckets)
   * because the row-based path costs 1.6 s and 229 MB a pass at 68,000 rows. That is only
   * acceptable if the two agree, so this builds the buckets the aggregation would produce and
   * checks every published field against the row-based computation. */
  const edges = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  const key = new Map();
  for (const r of rows) {
    if (r.engine_model_version !== 'v2.2') continue;
    let bin = 9;
    for (let i = 0; i < edges.length; i++) if (r.said < edges[i]) { bin = i; break; }
    const k = `${bin}|${r.no_observation === true}`;
    if (!key.has(k)) key.set(k, { _id: { bin, no_obs: r.no_observation === true },
      n: 0, hits: 0, said_sum: 0, sq_model: 0, sq_naive: 0, today: 0 });
    const b = key.get(k);
    b.n++; b.hits += r.hit; b.said_sum += r.said;
    b.sq_model += Math.pow(r.said - r.hit, 2); b.sq_naive += Math.pow(r.naive - r.hit, 2);
  }
  const fb = accuracy.fromBuckets([...key.values()], 'v2.2');
  const same = (k, x, y) => ok(JSON.stringify(x) === JSON.stringify(y), `fromBuckets agrees with compute on ${k} (${JSON.stringify(x)})`);
  same('n', fb.n, a.n);
  same('skill', fb.skill, a.skill);
  same('brier', fb.brier, a.brier);
  same('bins', fb.bins, a.bins);
  same('reliability', fb.reliability, a.reliability);
  same('no_observation.with', fb.no_observation.with, a.no_observation.with);
  same('no_observation.without', fb.no_observation.without, a.no_observation.without);
}

console.log(`\n${failures ? 'TASK AU SERVE-TIME GRADING TEST FAILED' : 'TASK AU SERVE-TIME GRADING TEST PASSED'} — ${checks - failures} of ${checks} checks passed.`);
process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('fatal:', e && e.stack || e); process.exit(1); });
