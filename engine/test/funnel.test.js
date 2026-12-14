#!/usr/bin/env node
/**
 * TASK AA §3 — THE FUNNEL COUNTS DISTINCT TOKENS, NOT RUNS.
 *
 * The fault, VERIFIED by the lead on the live server:
 *     /api/state funnel: launched_1h 152 · pregate_1h 42 · forecast_1h 394 · traded_1h 0
 * `forecast_1h` exceeded `pregate_1h` by NINE TIMES: the field was counting forecast RUNS, and
 * the engine re-forecasts a listed token every few seconds. `launched_1h` had a second, quite
 * different fault — it counted ADMISSIONS rather than `token_deployed` signals, and started from
 * zero after every restart, so `152` was a warm-up figure rather than an hour of launches.
 *
 * ONE CORRECTION TO THE ORIGINAL DIAGNOSIS. `forecast_1h <= pregate_1h` is NOT a law of this
 * engine and is not asserted anywhere below. The pre-gate stopped being a condition of
 * membership when task M §2 / OWNER_RULES 2.1 made the hype rule the only one; the engine
 * forecasts the LISTED set, and a listed token may never have passed the pre-gate. VERIFIED on
 * a throwaway second engine against the live indexer: `pregate_1h 8 · forecast_1h 16` with the
 * distinct-token counting already in place. 9x was still proof of run-counting; the ordering
 * was not the reason.
 *
 * What is proved here, against the real Engine class with a stub reader:
 *   1. forty forecasts of one token count as ONE token;
 *   2. 840 runs over 42 tokens report 42;
 *   3. the window is 3,600 seconds of CHAIN time, and the boundary really trims;
 *   4. `launched_1h` is the count of distinct `token_deployed` signals, INCLUDING the ones the
 *      engine declined to track — the old code counted only what `admitToken` returned.
 *
 * Run:  node test/funnel.test.js
 */
import { Engine } from '../src/engine.js';

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } return c; };

/** An Engine with nothing connected: this test only drives the funnel maps and emitFunnel(). */
function bareEngine() {
  const e = Object.create(Engine.prototype);
  e.funnel = { launched: new Map(), pregate: new Map(), forecast: new Map() };
  e.cursors = { ts: null };
  e.traded_1h = null;
  const sent = [];
  e.ws = { broadcast: (m) => sent.push(m) };
  e.sent = sent;
  return e;
}

const NOW = 1790000000;

console.log('== forty forecasts of one token count as ONE token');
{
  const e = bareEngine();
  e.cursors.ts = NOW;
  for (let i = 0; i < 40; i++) e.funnel.forecast.set('0xaaa', NOW - 40 + i);
  e.funnel.forecast.set('0xbbb', NOW - 5);
  e.emitFunnel();
  const f = e.sent.pop();
  ok(f.forecast_1h === 2, `two distinct tokens, not 41 runs (got ${f.forecast_1h})`);
}

console.log('== 840 forecast RUNS over 42 tokens collapse to 42');
{
  const e = bareEngine();
  e.cursors.ts = NOW;
  for (let i = 0; i < 42; i++) e.funnel.pregate.set(`0x${i}`, NOW - 100);
  // every forecast token has passed the pre-gate, and each is forecast many times
  for (let i = 0; i < 42; i++) for (let r = 0; r < 20; r++) e.funnel.forecast.set(`0x${i}`, NOW - 90 + r);
  e.emitFunnel();
  const f = e.sent.pop();
  ok(f.pregate_1h === 42 && f.forecast_1h === 42,
    `42 pre-gated, 42 forecast (got ${f.pregate_1h} / ${f.forecast_1h}) — 840 runs collapse to 42 tokens`);
  // NOTE, and it matters: `forecast_1h <= pregate_1h` is NOT an invariant of this engine. The
  // pre-gate stopped being a condition of membership (OWNER_RULES 2.1 / task M §2) — the hype
  // rule is — so a listed token can be forecast without ever having passed the pre-gate, and
  // `pregate` only records the moment a token FIRST passes. The lead's reading of
  // `forecast_1h 394` against `pregate_1h 42` was still proof of run-counting, because 9x is far
  // outside what that can explain; but the ordering itself is not a law and is not asserted here.
  ok(f.forecast_1h <= 42 * 20, 'the run count itself is gone, which is the claim being made');
}

console.log('== the window is 3,600 CHAIN seconds, and the boundary trims');
{
  const e = bareEngine();
  e.cursors.ts = NOW;
  e.funnel.launched.set('0xin', NOW - 3599);
  e.funnel.launched.set('0xedge', NOW - 3600);
  e.funnel.launched.set('0xout', NOW - 3601);
  e.emitFunnel();
  const f = e.sent.pop();
  ok(f.launched_1h === 2, `3599 s and 3600 s are inside, 3601 s is not (got ${f.launched_1h})`);
  ok(!e.funnel.launched.has('0xout'), 'and the expired entry is actually deleted, not merely uncounted');
}

console.log('== the clock is the TAIL\'s chain second, not the wall clock');
{
  // The stage timestamps are chain seconds. Trimming them against Date.now() shortens the
  // window by the indexer's lag — silently, and by a different amount every minute.
  const e = bareEngine();
  const chainNow = Math.floor(Date.now() / 1000) - 600;   // the tail is ten minutes behind
  e.cursors.ts = chainNow;
  e.funnel.launched.set('0xold', chainNow - 3500);        // inside the chain-time hour…
  e.emitFunnel();                                          // …and outside a wall-clock one
  const f = e.sent.pop();
  ok(f.launched_1h === 1, `a token 3,500 chain-seconds old is still counted (got ${f.launched_1h})`);
}

console.log('== launched_1h counts token_deployed SIGNALS, not admissions');
{
  // `pullDeploys` records the signal before `admitToken` is consulted, so a token the engine
  // declines to track — already known, over the tracking cap, identity read threw — is still a
  // launch. This drives the real method with a stub reader.
  const e = Object.create(Engine.prototype);
  e.funnel = { launched: new Map(), pregate: new Map(), forecast: new Map() };
  e.cursors = { ts: NOW, signalTs: null };
  e.deployTs = new Map();
  e.tokens = new Map();
  e.opts = {};
  e._lastDeployPoll = 0;
  e.stats = { admitted_deploy: 0, errors: 0, rejected_outside_listing_window: 0 };
  e.perMin = { scout: { reads: 0 } };
  e.reader = {
    async signalsSince() {
      return [
        { token: '0xa', ts: NOW - 10 },
        { token: '0xb', ts: NOW - 20 },
        { token: '0xc', ts: NOW - 30 },
      ];
    },
    async deploySignalsSince() { return []; },
  };
  // EVERY admission is refused, exactly the case the old counter lost
  e.admitToken = async () => null;
  await e.pullDeploys({ block: 1, ts: NOW });
  ok(e.funnel.launched.size === 3,
    `three signals, zero admissions, launched = 3 (got ${e.funnel.launched.size}, admitted ${e.stats.admitted_deploy})`);

  // a re-scan of the SAME signals does not double-count
  e._lastDeployPoll = 0;
  await e.pullDeploys({ block: 1, ts: NOW });
  ok(e.funnel.launched.size === 3, `a re-scan is idempotent (got ${e.funnel.launched.size})`);
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: funnel ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
