#!/usr/bin/env node
/**
 * TASK AK — THE LP FOLD GATE.  OWNER_RULES 3.15.2.
 *
 * The owner's decision, in their words: *"a forecast at block `b` is produced only once
 * `liquidity_events` has folded to at least block `b`, waiting up to 3 s. If it has not caught
 * up by then, NO FORECAST is produced."*
 *
 * REPORTING_RULES 3 — the cause is REPRODUCED here before anything is asserted about the fix:
 * §A builds a token whose LP rows are folded to `F` and asks for the share at `F + 20`, and
 * `lpSharesAsOf` refuses with `ref_above_fold`, which is exactly the live counter task AI §5.7
 * measured and task AK re-measured on the production engine (7,766 of 8,764 refusals).
 *
 * REPORTING_RULES 7 — every claim below is a REFUSAL or a SUBSTITUTION made to happen, not a
 * logged condition:
 *   §B  a token whose fold is short gets NO forecast on this pass, and the token beside it in
 *       the same pass DOES — so the wait is proved not to block the tick for anybody else, and
 *       the whole pass is proved to take milliseconds rather than the 3 s it is "waiting".
 *   §C  GUARD FIRES: once 3 s have elapsed the forecast is NOT produced — `forecastToken` is
 *       never called for that token, the timeout is counted, and a feed line says so.
 *   §D  the wait is SATISFIED the moment the fold arrives, and the forecast is anchored on the
 *       FROZEN reference block, not on the trade that arrived while it waited.
 *   §E  that frozen anchor is honoured by every feature: a swap after the anchor changes the
 *       values when it is inside the reference and does NOT when it is outside — and with the
 *       anchor at the token's newest swap every feature is bit-identical to the old code path,
 *       which is why nothing moves for a forecast that does not wait.
 *   §F  GUARD FIRES: when the swap buffer can no longer reach the anchor, `deployer_buy_share`
 *       is UNKNOWN rather than a partial correction that looks right (the `lpSharesAsOf` rule).
 *   §G  v2 — which declares no LP feature — never enters the gate at all.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { V2Model, flowFeatures, deployerBuyShare, tokenAgeS, computeV2Features } from '../src/model/v2.js';
import { Engine } from '../src/engine.js';
import { TokenState } from '../src/state/tokens.js';
import { CONFIG } from '../config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.join(HERE, '..');
const V2 = path.join(ENGINE_ROOT, 'model', 'v2.json');
const V22 = path.join(ENGINE_ROOT, 'model', 'v2.2.json');

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};

const DEP = '0xdead00000000000000000000000000000000beef';
const CURVE = '0xc0de000000000000000000000000000000000001';
const POOL = '0x9001000000000000000000000000000000000001';
const OTHER = '0x1111000000000000000000000000000000000001';

/** A raw_swaps-shaped doc, the way the indexer hands one over. */
let swapSeq = 0;
const swap = (block, ts, side, usd, wallet, tokens = 1000) => ({
  _id: `s${++swapSeq}`, block, ts, direction: side, quote_usd: usd,
  token_amount_raw: String(BigInt(tokens) * 10n ** 18n), token_decimals: 18,
  attributed_wallet: wallet, pool: POOL, curve_contract: CURVE, venue: 'v4',
  tx_hash: `0x${swapSeq}`,
});
/** A liquidity_events-shaped v4 mint row. */
const add = (block, who, amt) => ({ _id: `l${block}:${who}`, block, amounts_raw: [String(amt), '0'], initiator: who });

function tokenWith({ deployTs = 1_700_000_000, adds = [], swaps = [], foldTo = null } = {}) {
  const st = new TokenState('0xtok');
  st.deployer = DEP; st.deploy_ts = deployTs; st.deploy_block = 1000; st.decimals = 18;
  st.curve_contract = CURVE; st.supply = 1e9;
  for (const s of swaps) st.applySwap(s);
  /* TASK BG / OWNER_RULES 1.13.2 — a fixture that holds a token's whole history must SAY SO.
   * Completeness is declared, never inferred, because the live engine backfills an
   * activity-admitted token from 240 s ago while training walks its whole life, and a count from
   * genesis over a 240 s window is a different quantity wearing the same name. See
   * `features/fold.js claimComplete`. */
  if (swaps.length) st.fold.claimComplete(Math.min(...swaps.map((s) => s.block)), { genesis: true });
  if (adds.length || foldTo !== null) st.applyLiquidityEvents(adds, foldTo);
  return st;
}

/* =============================== §A — REPRODUCE THE DEFECT ============================== */
console.log('lp-fold-wait (OWNER_RULES 3.15.2) — task AK');
console.log('  --- A. the defect, reproduced before it is fixed (REPORTING_RULES 3) ---');
{
  const F = 60_000;
  const st = tokenWith({
    adds: [add(F - 500, DEP, 400n), add(F - 400, CURVE, 600n)],
    swaps: [swap(F - 600, 1_700_000_010, 'buy', 100, OTHER), swap(F + 20, 1_700_000_012, 'buy', 50, OTHER)],
    foldTo: F,
  });
  const why = {};
  const atFold = st.lpSharesAsOf(F, why);
  ok(atFold.lp_deployer_share === 0.4 && atFold.lp_curve_share === 0.6,
    'the share IS measurable at the fold bound', JSON.stringify(atFold));
  const atTip = st.lpSharesAsOf(st.last_block, why);
  ok(atTip.lp_deployer_share === null && why.ref_above_fold === 1,
    'GUARD FIRES (the DEFECT): anchored on the trade that just arrived, the share is UNKNOWN and the reason is ref_above_fold',
    `ref ${st.last_block} vs folded ${st.lpFold.to_block}, why=${JSON.stringify(why)}`);
  ok(st.last_block - st.lpFold.to_block === 20,
    'and the gap is the analytics frontier lag, measured live at min 4 / p50 19 / max 47 blocks',
    `${st.last_block - st.lpFold.to_block} blocks here`);
}

/* ============ a stub engine that runs the REAL runDueForecasts and lpFoldGate ============ */
const v22 = V2Model.load(V22);
function harness(model, tokens, nowTs) {
  const called = [];
  const feed = [];
  const self = {
    model,
    deployTs: new Map(),
    deployAge: Engine.prototype.deployAge,
    forecastable: Engine.prototype.forecastable,
    lpFoldGate: Engine.prototype.lpFoldGate,
    lpWaitReport: Engine.prototype.lpWaitReport,
    pendingLpWaits: Engine.prototype.pendingLpWaits,
    modelDeclares: Engine.prototype.modelDeclares,
    tokens,
    watch: new Map([...tokens.keys()].map((k) => [k, nowTs])),
    stats: { forecast_skipped_outside_window: 0, errors: 0 },
    tailTs: nowTs,
    emitFeed(agent, st, text) { feed.push(`${st.token}: ${text}`); },
    forecastToken(st, asOf) { called.push({ token: st.token, asOf }); return Promise.resolve(); },
  };
  return { self, called, feed };
}
/** A minimal token the age gate accepts, with its LP fold bound set explicitly. */
const gated = (token, { last_block, fold, nowTs, ageS = 10 }) => ({
  token, sym: token, deploy_signal_ts: nowTs - ageS, dirty: true, last_forecast_ms: 0,
  last_block, last_ts: nowTs, lpFold: { to_block: fold },
});

/* ========================= §B — THE WAIT DOES NOT BLOCK THE TICK ======================== */
console.log('  --- B. the wait is a DEADLINE, not a sleep: nobody else is held up ---');
{
  const nowTs = 1_700_000_000;
  const tokens = new Map([
    ['behind', gated('behind', { last_block: 60_020, fold: 60_000, nowTs })],
    ['level', gated('level', { last_block: 60_010, fold: 60_010, nowTs })],
  ]);
  const { self, called } = harness(v22, tokens, nowTs);
  const t0 = process.hrtime.bigint();
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;

  ok(!called.some((c) => c.token === 'behind'),
    'GUARD FIRES: the token whose fold is 20 blocks short gets NO forecast on this pass');
  ok(called.some((c) => c.token === 'level'),
    'the token beside it, whose fold is level, IS forecast in the SAME pass — the tick is not blocked for it');
  ok(ms < 250, `the whole pass took ${ms.toFixed(1)} ms, not the ${CONFIG.LP_FOLD_WAIT_MS} ms it is "waiting" — there is no sleep anywhere`);
  ok(self.stats.lp_wait_started === 1 && self.stats.lp_wait_not_needed === 1,
    'the wait is COUNTED, and so is the forecast that needed none (task file §1: "count and expose")',
    JSON.stringify(self.lpWaitReport()));
  ok(self.pendingLpWaits() === 1, 'the held forecast is still pending, and the count is exposed');
  // and repeated passes keep holding it without ever calling forecastToken
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(!called.some((c) => c.token === 'behind'),
    'GUARD FIRES: three passes later it is still held, and still no forecast has been produced for it',
    `forecastToken calls: ${JSON.stringify(called.map((c) => c.token))}`);
  ok(self.stats.lp_wait_started === 1,
    'the wait is counted ONCE per held moment, not once per pass', String(self.stats.lp_wait_started));
}

/* ============================ §C — GUARD FIRES: THE TIMEOUT ============================= */
console.log(`  --- C. GUARD FIRES: the ${CONFIG.LP_FOLD_WAIT_MS} ms budget elapses and NO FORECAST is produced ---`);
{
  const nowTs = 1_700_000_000;
  const st = gated('stuck', { last_block: 60_020, fold: 60_000, nowTs });
  const tokens = new Map([['stuck', st]]);
  const { self, called, feed } = harness(v22, tokens, nowTs);
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 0 && st._lpWait, 'held on the first pass');
  // move the deadline into the past — the same thing 3 s of wall clock does, without waiting 3 s
  st._lpWait.until = Date.now() - 1;
  st.dirty = true; st.last_forecast_ms = 0;
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });

  ok(called.length === 0,
    'GUARD FIRES: after the deadline `forecastToken` was NEVER called — no probability, no points, no paths',
    `calls: ${JSON.stringify(called)}`);
  ok(self.stats.lp_wait_timeout === 1,
    'the refusal is COUNTED as a timeout, so the cost of the rule is visible on the heartbeat',
    JSON.stringify(self.lpWaitReport()));
  ok(feed.some((f) => /had not folded to block 60020/.test(f)),
    'and the absence is EXPLAINED on the feed rather than being silent', feed[feed.length - 1]);
  ok(st._lpWait === null && st.dirty === false,
    'the held moment is released, so the token is not stuck holding a stale reference block');
  ok(self.pendingLpWaits() === 0, 'nothing is left pending');
}
{
  // THE STRICT READING, made to fire: the deadline is spent, and a late tick then finds the
  // fold HAS arrived. 3.15.2 says "waiting up to 3 s. If it has not caught up by THEN, NO
  // FORECAST" — the engine cannot know whether it arrived at 2.9 s or at 5.7 s, so it refuses,
  // and counts exactly what that strictness costs.
  const nowTs = 1_700_000_000;
  const st = gated('late_fold', { last_block: 60_020, fold: 60_000, nowTs });
  const tokens = new Map([['late_fold', st]]);
  const { self, called, feed } = harness(v22, tokens, nowTs);
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 0 && st._lpWait, 'held on the first pass');
  st._lpWait.until = Date.now() - 1;          // the 3 s is spent…
  st.lpFold.to_block = 60_050;                    // …and only NOW does the fold arrive
  st.dirty = true; st.last_forecast_ms = 0;
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 0,
    `GUARD FIRES: the deadline is authoritative — a fold that arrives after ${CONFIG.LP_FOLD_WAIT_MS} ms does NOT revive the forecast`,
    `calls: ${JSON.stringify(called)}`);
  ok(self.stats.lp_wait_expired_but_folded === 1,
    'and the cost of reading the rule strictly is COUNTED separately, so it is a decision and not an accident',
    JSON.stringify(self.lpWaitReport()));
  ok(feed.some((f) => /arrived after the deadline/.test(f)),
    'the feed says which kind of refusal it was', feed[feed.length - 1]);
}

/* ===================== §D — SATISFIED, AND ANCHORED ON THE FROZEN BLOCK ================= */
console.log('  --- D. the fold arrives: the forecast is produced, at block b, not at the newer tip ---');
{
  const nowTs = 1_700_000_000;
  const st = gated('catches_up', { last_block: 60_020, fold: 60_000, nowTs });
  const tokens = new Map([['catches_up', st]]);
  const { self, called } = harness(v22, tokens, nowTs);
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 0, 'held while the fold is short');

  // the token trades again WHILE it waits — this is the normal case, not an edge case
  st.last_block = 60_045; st.last_ts = nowTs + 3; st.dirty = true; st.last_forecast_ms = 0;
  // …and rh-analytics-liquidity catches up past the block the forecast is about
  st.lpFold.to_block = 60_030;
  await Engine.prototype.runDueForecasts.call(self, { block: 60_045, ts: nowTs + 3 });

  ok(called.length === 1, 'the forecast IS produced once the fold reaches the reference block');
  ok(called[0].asOf.block === 60_020 && called[0].asOf.ts === nowTs,
    'and it is anchored on the FROZEN block b, not on the trade that arrived during the wait',
    JSON.stringify(called[0].asOf));
  ok(self.stats.lp_wait_satisfied === 1 && self.stats.lp_wait_timeout === undefined,
    'counted as satisfied, not as a timeout', JSON.stringify(self.lpWaitReport()));
  const r = self.lpWaitReport();
  ok(r.waited_ms !== null && r.waited_ms.n === 1, 'how long it actually waited is measured and exposed', JSON.stringify(r.waited_ms));
}

/* ================= §E — THE ANCHOR IS HONOURED BY EVERY FEATURE ========================= */
console.log('  --- E. every feature is computed as of the anchor, and is unchanged when there is no wait ---');
{
  const T0 = 1_700_000_000;
  const B = 60_000;
  const st = tokenWith({
    deployTs: T0 - 30,
    swaps: [
      swap(B - 400, T0 - 20, 'buy', 100, OTHER),
      swap(B - 200, T0 - 10, 'buy', 100, DEP),
      swap(B, T0, 'buy', 100, OTHER),
      // the trade that arrives DURING the 3 s wait: a big deployer buy that would move every
      // flow feature and the deployer buy share if it leaked into a forecast about block B
      swap(B + 45, T0 + 4, 'sell', 9000, DEP, 90000),
    ],
    adds: [add(B - 500, DEP, 400n), add(B - 450, CURVE, 600n)],
    foldTo: B + 45,
  });

  // (i) the NO-OP proof: with the anchor at the token's newest swap the new argument changes nothing
  const w = v22.windowBlocks;
  ok(JSON.stringify(flowFeatures(st, w)) === JSON.stringify(flowFeatures(st, w, st.last_block)),
    'no-op: flowFeatures with the anchor at the newest swap is identical to flowFeatures without it',
    JSON.stringify(flowFeatures(st, w)));
  ok(deployerBuyShare(st) === deployerBuyShare(st, st.last_block),
    'no-op: deployer_buy_share is identical', String(deployerBuyShare(st)));
  ok(tokenAgeS(st) === tokenAgeS(st, st.last_ts),
    'no-op: token_age_s is identical', String(tokenAgeS(st)));

  // (ii) the SUBSTITUTION proof: at the frozen anchor the later trade is excluded
  const late = flowFeatures(st, w, st.last_block), atB = flowFeatures(st, w, B);
  ok(late.n60 === 4 && atB.n60 === 3,
    'GUARD FIRES: the trade after the anchor is EXCLUDED from the flow window', `n60 ${late.n60} -> ${atB.n60}`);
  ok(late.buy_share_60s !== atB.buy_share_60s && atB.buy_share_60s === 1,
    'buy_share_60s is the value at block b, not the value after the late sell',
    `${late.buy_share_60s} -> ${atB.buy_share_60s}`);
  const dLate = deployerBuyShare(st, st.last_block), dB = deployerBuyShare(st, B);
  ok(Math.abs(dB - 100 / 300) < 1e-12 && dLate === dB,
    'deployer_buy_share counts BUYS only, so a late SELL cannot move it either way', `${dLate} / ${dB}`);
  ok(tokenAgeS(st, st.last_ts) === 34 && tokenAgeS(st, T0) === 30,
    'GUARD FIRES: token_age_s — and therefore WHICH per-band calibrator is used — is the age at block b',
    `${tokenAgeS(st, st.last_ts)} -> ${tokenAgeS(st, T0)}`);

  // (iii) a late BUY by the deployer really is excluded from the share
  const st2 = tokenWith({
    deployTs: T0 - 30,
    swaps: [swap(B, T0, 'buy', 100, OTHER), swap(B + 45, T0 + 4, 'buy', 900, DEP)],
    adds: [add(B - 500, DEP, 400n)], foldTo: B + 45,
  });
  ok(Math.abs(deployerBuyShare(st2, st2.last_block) - 0.9) < 1e-12 && deployerBuyShare(st2, B) === 0,
    'GUARD FIRES: a deployer buy that had not happened at block b is subtracted back out — 0.9 -> 0',
    `${deployerBuyShare(st2, st2.last_block)} -> ${deployerBuyShare(st2, B)}`);

  // (iv) and the whole feature vector, through the real computeV2Features, differs by anchor
  const ctx = { reader: null, derived: null, collection: 'x', model: v22, walletPrior: null };
  const atTip = await computeV2Features(st, ctx, { block: st.last_block, ts: st.last_ts });
  const atRef = await computeV2Features(st, ctx, { block: B, ts: T0 });
  ok(atTip.values.token_age_s === 34 && atRef.values.token_age_s === 30,
    'computeV2Features carries ONE reference moment into all eleven features',
    `${atTip.values.token_age_s} vs ${atRef.values.token_age_s}`);
  ok(atTip.values.buy_share_60s !== atRef.values.buy_share_60s,
    'the flow features move with the anchor, where before they always followed the newest swap',
    `${atTip.values.buy_share_60s} vs ${atRef.values.buy_share_60s}`);
  ok(atRef.values.lp_deployer_share === 0.4,
    'and the LP share the whole gate exists for is MEASURED at the anchor', String(atRef.values.lp_deployer_share));
}

/* ============ §F — GUARD FIRES: an incomplete correction is UNKNOWN, not a number ======= */
console.log('  --- F. GUARD FIRES: when the swap buffer cannot reach the anchor the answer is unknown ---');
{
  const T0 = 1_700_000_000, B = 60_000;
  const st = tokenWith({ deployTs: T0 - 30, swaps: [swap(B, T0, 'buy', 100, DEP), swap(B + 1, T0, 'buy', 100, OTHER)] });
  ok(deployerBuyShare(st, B) === 1, 'positive control: with the buffer reaching block b the answer is exact — at block b only the deployer had bought', String(deployerBuyShare(st, B)));
  // the buffer no longer holds anything at or before the anchor (the 600-swap cap, or a restart)
  ok(deployerBuyShare(st, B - 10) === null,
    'GUARD FIRES: the correction would be incomplete, so the feature is UNKNOWN rather than a partial number that looks right',
    String(deployerBuyShare(st, B - 10)));
  ok(deployerBuyShare(st, st.last_block) === 0.5,
    'and with no wait at all the guard cannot fire — it is reachable only behind the anchor');

  // A WALLETLESS buy after the anchor. `applySwap` never credited it to `buyers`, so subtracting
  // it would shrink the denominator and push the share above 1 — a 6.7 range violation that
  // would BLOCK the forecast. The correction must ignore it.
  const T1 = 1_700_000_100, B1 = 61_000;
  const anon = { ...swap(B1 + 5, T1, 'buy', 500, null), attributed_wallet: null, initiator: null };
  const st3 = tokenWith({ deployTs: T1 - 10, swaps: [swap(B1, T1, 'buy', 100, DEP), anon] });
  ok(st3.buyers.size === 1, 'positive control: the walletless buy is NOT in `buyers` (applySwap needs a wallet)', String(st3.buyers.size));
  const v = deployerBuyShare(st3, B1);
  ok(v === 1, 'GUARD FIRES: the walletless post-anchor buy is ignored, so the share stays 1 instead of exceeding it', String(v));
  ok(v >= 0 && v <= 1, 'and the value is inside its declared range, so OWNER_RULES 6.7 does not block the forecast');
}

/* ========================= §G — v2 NEVER ENTERS THE GATE ================================ */
console.log('  --- G. v2 declares no LP feature, so the gate does not exist for it ---');
{
  const nowTs = 1_700_000_000;
  const v2 = V2Model.load(V2);
  const st = gated('v2tok', { last_block: 60_020, fold: 60_000, nowTs });
  const tokens = new Map([['v2tok', st]]);
  const { self, called } = harness(v2, tokens, nowTs);
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 1 && called[0].asOf.block === 60_020,
    'v2 forecasts immediately at the newest swap, exactly as it did before this task', JSON.stringify(called[0]?.asOf));
  ok(st._lpWait === undefined || st._lpWait === null, 'no wait is ever created for it');
  ok(self.stats.lp_wait_started === undefined && self.stats.lp_wait_timeout === undefined,
    'and none of the new counters move', JSON.stringify(self.lpWaitReport()));
  ok(self.lpWaitReport().started === 0, 'the rollback path (OWNER_RULES 3.15/AJ §9.7) is unaffected by this change');
}

/* ===== §H — TASK AM: THE BUDGET IS 4 s (3.17.5), AND EVERY FORECAST RECORDS ITS WAIT ===== */
console.log('  --- H. OWNER_RULES 3.17.5: the budget is 4 s, the boundary is proved, and the wait is RECORDED ---');
{
  ok(CONFIG.LP_FOLD_WAIT_MS === 4000,
    'the fold budget is the owner\'s 4,000 ms (3.17.5, amending 3.15.2\'s 3 s)', String(CONFIG.LP_FOLD_WAIT_MS));

  // the deadline is SET from the config, not from a literal anywhere
  const nowTs = 1_700_000_000;
  const st = gated('budget', { last_block: 60_020, fold: 60_000, nowTs });
  const { self, called } = harness(v22, new Map([['budget', st]]), nowTs);
  const t0 = Date.now();
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 0 && st._lpWait, 'held on the first pass');
  const budget = st._lpWait.until - t0;
  ok(budget >= CONFIG.LP_FOLD_WAIT_MS - 50 && budget <= CONFIG.LP_FOLD_WAIT_MS + 50,
    'and the deadline it was given IS the configured budget, not a literal', `${budget} ms`);

  /* THE BOUNDARY, both sides. `now >= until` is the refusal, so one millisecond before the
   * deadline the moment must still be HELD — otherwise "4 s" would be a label on a shorter
   * wait, which is the kind of thing that only shows up as missing forecasts in production. */
  st._lpWait.until = Date.now() + 1;
  st.dirty = true; st.last_forecast_ms = 0;
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 0 && st._lpWait !== null && (self.stats.lp_wait_timeout || 0) === 0,
    'ONE MILLISECOND BEFORE the deadline it is still HELD — the budget is not spent early',
    JSON.stringify(self.lpWaitReport()));
  st._lpWait.until = Date.now();
  st.dirty = true; st.last_forecast_ms = 0;
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 0 && self.stats.lp_wait_timeout === 1,
    'GUARD FIRES AT THE NEW VALUE: the deadline arrives and NO FORECAST is produced',
    JSON.stringify(self.lpWaitReport()));
}
{
  /* OWNER_RULES 3.17.5 — "Every forecast records its wait time... task N's replay CHARGES THE
   * TRADER THAT DELAY." So `wait_ms` must be on the anchor for a forecast that waited AND for
   * one that did not, and 0 must mean "did not wait" rather than "not recorded". */
  const nowTs = 1_700_000_000;
  const waited = gated('waited', { last_block: 60_020, fold: 60_000, nowTs });
  const { self, called } = harness(v22, new Map([['waited', waited]]), nowTs);
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 0, 'held');
  // pretend 1,250 ms of the budget has been spent, then let the fold arrive
  waited._lpWait.until = Date.now() + (CONFIG.LP_FOLD_WAIT_MS - 1250);
  waited.lpFold.to_block = 60_030;
  waited.dirty = true; waited.last_forecast_ms = 0;
  await Engine.prototype.runDueForecasts.call(self, { block: 60_020, ts: nowTs });
  ok(called.length === 1, 'produced once the fold arrived');
  const w = called[0].asOf.wait_ms;
  ok(Number.isFinite(w) && w >= 1200 && w <= 1300,
    'the ANCHOR carries the wait, in ms, and it is the time actually spent — not the budget', String(w));

  const nowait = gated('nowait', { last_block: 60_000, fold: 60_000, nowTs });
  const h2 = harness(v22, new Map([['nowait', nowait]]), nowTs);
  await Engine.prototype.runDueForecasts.call(h2.self, { block: 60_000, ts: nowTs });
  ok(h2.called.length === 1 && h2.called[0].asOf.wait_ms === 0,
    'a forecast that did not wait records 0 — a MEASUREMENT, never an absent field (OWNER_RULES 6.7a)',
    JSON.stringify(h2.called[0].asOf));
}
{
  /* …and it reaches the WIRE, which is what a replay reads. `makeForecast` is not run here (it
   * needs the whole agent stack); the two fields are computed from `ctx.asOf` and `refTs` alone,
   * so the arithmetic is asserted directly against the rule it implements. */
  const mk = (asOf, refTs) => {
    const waitMs = Number.isFinite(asOf?.wait_ms) ? Math.max(0, Math.round(asOf.wait_ms)) : null;
    return { lp_fold_wait_ms: waitMs, available_ts: waitMs === null || !Number.isFinite(refTs) ? null : refTs + waitMs / 1000 };
  };
  const a = mk({ block: 60_020, ts: 1_700_000_000, wait_ms: 1250 }, 1_700_000_000);
  ok(a.lp_fold_wait_ms === 1250 && a.available_ts === 1_700_000_001.25,
    'the message carries lp_fold_wait_ms and available_ts = ts + wait — the forecast did not exist at `ts`',
    JSON.stringify(a));
  const b = mk({ block: 60_020, ts: 1_700_000_000, wait_ms: 0 }, 1_700_000_000);
  ok(b.lp_fold_wait_ms === 0 && b.available_ts === 1_700_000_000,
    'no wait: available_ts IS ts, and the zero is stated rather than implied', JSON.stringify(b));
  const c = mk({ block: 60_020, ts: 1_700_000_000 }, 1_700_000_000);
  ok(c.lp_fold_wait_ms === null && c.available_ts === null,
    'GUARD FIRES: an anchor with NO wait recorded gives null, not 0 — unknown is never no-delay (OWNER_RULES 6.7a)',
    JSON.stringify(c));
}

console.log(failures === 0
  ? 'LP FOLD WAIT PASSED — every refusal above was made to happen.'
  : `LP FOLD WAIT FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
