#!/usr/bin/env node
/**
 * TASK AI — the four v2.2 features the engine did not compute, and every guard around them.
 *
 *   lp_deployer_share, lp_curve_share   who put this token's v4 liquidity in
 *   on_curve                            is it still on the bonding curve
 *   log_pool_depth_usd                  how deep the quote side is, in USD
 *
 * REPORTING_RULES 7 is the shape of this file: **a guard counts only when a test proves it
 * FIRES.** Every refusal below is made to happen on purpose and asserted, and each one has a
 * positive control running the same code path with good data, so the test can fail.
 *
 * What is proved here:
 *   1. The range assertion (OWNER_RULES 6.7) THROWS, per feature, on a value outside the range
 *      the ARTIFACT declares — and does not throw on null, which is unknown, not a violation.
 *   2. The LP prefix sums REFUSE rather than return a partial or stale share: for a reference
 *      block above what has been folded, for a truncated read, and for out-of-order rows.
 *   3. `on_curve` and `log_pool_depth_usd` return null — never 0 — when the row they need does
 *      not exist or carries no liquidity, which is exactly the curve/v2 case (29.4 % of
 *      training moments).
 *   4. The per-age-band calibrator REFUSES on an unknown age instead of falling back to some
 *      other band's map.
 *   5. OWNER_RULES 3.13's launch set has a HOLE in it and the engine respects the hole: 60–120 s
 *      is `outside_training_range` while 0–60 s and 120–300 s are not.
 *   6. The depth arithmetic reproduces the training extractor's on a hand-checked row.
 *
 * Run:  node test/v22-features.test.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { V2Model, assertFeatureRanges, FeatureRangeError, onCurve, poolDepthUsd, logPoolDepthUsd } from '../src/model/v2.js';
import { TokenState } from '../src/state/tokens.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ART = path.join(HERE, '..', 'model', 'v2.2.json');

let failures = 0, checks = 0, fired = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } else console.log(`  ok    ${w}`); return c; };
const guard = (c, w) => { if (c) fired++; return ok(c, `GUARD FIRES: ${w}`); };
/** run `fn`, return the error it threw, or null */
const threw = (fn) => { try { fn(); return null; } catch (e) { return e; } };

if (!fs.existsSync(ART)) { console.error(`FAIL: ${ART} does not exist — run tools/build-v22-artifact.mjs`); process.exit(1); }
const model = V2Model.load(ART);

console.log('--- 0. the artifact loads and declares what it must ---');
ok(model.version === 'v2.2', `model_version is v2.2 (got ${model.version})`);
ok(model.features.length === 11, `11 features declared (got ${model.features.length})`);
ok(model.features.every((f) => Array.isArray(f.valid_range) && f.valid_range.length === 2),
  'every feature carries a valid_range (OWNER_RULES 6.7 travels with the artifact)');
{
  const LAYERS = new Set(['scout', 'crew', 'wal', 'flow']);
  ok(model.features.every((f) => LAYERS.has(f.agent)),
    'every feature is on one of the CONTRACT\'s four attribution layers — a feature with no layer is never turned on and p_target would silently omit it');
}
ok(model.calibratesByBand && model.a.calibrator_by_age_band.length === 7,
  `7 per-age-band calibrators (got ${model.a.calibrator_by_age_band ? model.a.calibrator_by_age_band.length : 'none'})`);

console.log('\n--- 1. OWNER_RULES 6.7 — the range assertion, per feature, made to fire ---');
{
  const good = {};
  for (const f of model.features) good[f.id] = f.impute;          // every value inside its range
  const e0 = threw(() => assertFeatureRanges(model, good));
  ok(e0 === null, `a fully measured, in-range feature set does NOT throw (positive control; ${assertFeatureRanges(model, good)} values checked)`);

  let firedFor = 0;
  for (const f of model.features) {
    const [lo, hi] = f.valid_range;
    for (const bad of [lo - 1, hi + 1]) {
      const v = { ...good, [f.id]: bad };
      const e = threw(() => assertFeatureRanges(model, v));
      if (e instanceof FeatureRangeError && e.message.includes(f.id)) firedFor++;
      else { failures++; console.error(`  FAIL  ${f.id} = ${bad} did NOT throw (range [${lo}, ${hi}])`); }
    }
  }
  guard(firedFor === model.features.length * 2,
    `every one of the ${model.features.length} features throws on BOTH sides of its declared range (${firedFor} of ${model.features.length * 2})`);

  // the historical bug this rule exists for: w_hit10 reached -388.17 and nothing objected
  const e = threw(() => assertFeatureRanges(model, { ...good, wallet_hit_rate_first10: -388.1666666666667 }));
  guard(e instanceof FeatureRangeError, 'the exact value that got through before (w_hit10 = -388.1666666666667) now throws');

  const e2 = threw(() => assertFeatureRanges(model, { ...good, on_curve: NaN }));
  guard(e2 instanceof FeatureRangeError, 'NaN throws — it is not a number, and it is not "unknown" either');

  const nulls = {};
  for (const f of model.features) nulls[f.id] = null;
  ok(threw(() => assertFeatureRanges(model, nulls)) === null,
    'null does NOT throw — unknown is not a range violation, and what unknown means is missingRequired()\'s decision');
}

console.log('\n--- 2. the LP prefix sums refuse rather than guess ---');
const LE = (id, block, amt, who) => ({ _id: id, block, amounts_raw: [String(amt)], initiator: who });
const DEP = '0x' + 'd'.repeat(40), CURVE = '0x' + 'c'.repeat(40), OTHER = '0x' + 'e'.repeat(40);
{
  const st = new TokenState('0x' + '1'.repeat(40));
  st.deployer = DEP; st.curve_contract = CURVE;
  st.applyLiquidityEvents([LE('a', 100, 60, DEP), LE('b', 110, 30, CURVE), LE('c', 120, 10, OTHER)], 120);
  const at120 = st.lpSharesAsOf(120);
  ok(Math.abs(at120.lp_deployer_share - 0.6) < 1e-12 && Math.abs(at120.lp_curve_share - 0.3) < 1e-12,
    `positive control: shares at block 120 are 0.6 / 0.3 (got ${at120.lp_deployer_share} / ${at120.lp_curve_share})`);
  const at105 = st.lpSharesAsOf(105);
  ok(at105.lp_deployer_share === 1, 'the as-of bound BITES: at block 105 only the first add exists, share = 1');

  guard(st.lpSharesAsOf(121).lp_deployer_share === null,
    'a reference block ABOVE what has been folded is unknown, not the last value seen');
  guard(st.lpSharesAsOf(99).lp_deployer_share === null,
    'a reference block BELOW the first add is unknown, not zero');

  // the same rows folded twice must not double count
  st.applyLiquidityEvents([LE('a', 100, 60, DEP), LE('b', 110, 30, CURVE), LE('c', 120, 10, OTHER)], 120);
  ok(Math.abs(st.lpSharesAsOf(120).lp_deployer_share - 0.6) < 1e-12,
    'folding the same rows again changes nothing — each _id is folded at most once');

  const st2 = new TokenState('0x' + '2'.repeat(40));
  st2.deployer = DEP;
  st2.applyLiquidityEvents([LE('a', 200, 10, DEP), LE('b', 150, 90, OTHER)], 200);   // out of order
  guard(st2.lpFold.truncated === true && st2.lpSharesAsOf(200).lp_deployer_share === null,
    'rows arriving out of block order make the share unknown — a prefix sum built on unsorted rows is wrong, not approximate');

  const st3 = new TokenState('0x' + '3'.repeat(40));
  st3.deployer = DEP;
  st3.applyLiquidityEvents([LE('a', 100, 50, DEP)], 100);
  st3.lpFold.truncated = true;                        // what engine.refreshLiquidity sets on a capped read
  guard(st3.lpSharesAsOf(100).lp_deployer_share === null,
    'a read that hit the row cap makes the share unknown — a truncated window is not a smaller window');

  const st4 = new TokenState('0x' + '4'.repeat(40));
  st4.deployer = DEP;
  st4.applyLiquidityEvents([LE('a', 100, 0, DEP), LE('b', 101, -5, DEP)], 101);
  guard(st4.lpSharesAsOf(101).lp_deployer_share === null,
    'burns and zero-amount rows add nothing, and a token with no ADD has an unknown share, not 0');
}

console.log('\n--- 3. on_curve and log_pool_depth_usd: null, never zero ---');
const SW = (o) => ({ _id: o.id, block: o.block, ts: o.ts ?? 1000, direction: 'buy',
  token_amount_raw: '1000000000000000000', token_decimals: 18, quote_usd: o.usd ?? 5,
  attributed_wallet: '0x' + 'a'.repeat(40), pool: o.pool ?? '0x' + 'p'.repeat(40),
  venue: o.venue, liquidity: o.L, sqrt_price_x96: o.S,
  quote_amount_raw: o.qa, quote_asset: o.qasset, token0: o.token0 });
{
  const st = new TokenState('0x' + '5'.repeat(40));
  ok(onCurve(st, 100) === null, 'no swap at all -> on_curve is null (unknown), not 0');
  ok(logPoolDepthUsd(st, 100) === null, 'no swap at all -> log_pool_depth_usd is null, not 0');

  st.applySwap(SW({ id: 's1', block: 10, venue: 'curve' }));
  ok(onCurve(st, 10) === 1, 'a curve swap -> on_curve 1');
  guard(logPoolDepthUsd(st, 10) === null,
    'a CURVE row carries no `liquidity`, so the depth is unknown — null, never 0 (29.4% of training moments are this case)');

  const Q96S = '79228162514264337593543950336';   // 2^96 exactly; String(2**96) is "7.92...e+28" and BigInt() refuses it
  st.applySwap(SW({ id: 's2', block: 20, venue: 'v4', L: '1000000000000000000', S: Q96S,
    qa: '1000000000000000000', qasset: '0x' + 'q'.repeat(40), token0: '0x' + 't'.repeat(40) }));
  ok(onCurve(st, 20) === 0, 'a v4 swap after it -> on_curve 0');
  ok(onCurve(st, 15) === 1, 'the as-of bound BITES: at block 15 the last swap is still the curve one');
  const d = poolDepthUsd(st, 20);
  ok(Math.abs(d - 5) < 1e-6, `depth arithmetic: L=1e18, S=2^96, 1e18 raw quote worth $5 -> reserve 1e18 raw -> $5 (got ${d})`);
  ok(Math.abs(logPoolDepthUsd(st, 20) - Math.log(5)) < 1e-12, 'log_pool_depth_usd is ln of that');

  const st2 = new TokenState('0x' + '6'.repeat(40));
  st2.applySwap(SW({ id: 'x', block: 5, venue: 'v2', qa: '1', qasset: 'q', token0: 't' }));   // no L/S
  guard(logPoolDepthUsd(st2, 5) === null, 'a v2 row carries no `liquidity` either -> unknown');
  ok(onCurve(st2, 5) === 0, 'but its venue IS known, so on_curve is a measured 0');

  const st3 = new TokenState('0x' + '7'.repeat(40));
  st3.applySwap({ _id: 'n', block: 5, ts: 5, direction: 'buy', token_amount_raw: '1', token_decimals: 0, quote_usd: 1 });
  guard(onCurve(st3, 5) === null, 'a swap with NO venue field -> on_curve unknown, not 0');
}

console.log('\n--- 4. the per-age-band calibrator refuses on an unknown age ---');
{
  const e = threw(() => model.calibrate(0.3, null));
  guard(e !== null && /no calibrator for age/.test(e.message),
    'an unknown age throws instead of quietly using some other band\'s map');
  const e2 = threw(() => model.calibrate(0.3, NaN));
  guard(e2 !== null, 'NaN age throws too');
  const p0 = model.calibrate(0.3, 30), p1 = model.calibrate(0.3, 3000);
  ok(Number.isFinite(p0) && Number.isFinite(p1), `a known age calibrates (age 30 -> ${p0.toFixed(4)}, age 3000 -> ${p1.toFixed(4)})`);
  ok(p0 !== p1, 'the bands are actually different maps — the same raw score calibrates differently at 30 s and 3000 s');
}

console.log('\n--- 5. OWNER_RULES 3.15.4: the served set comes from the ARTIFACT, and only from there ---');
{
  /* TASK AJ. This block used to name the served ages itself — `const served = [30, 200, 400,
   * 3000]` — which made the test the SECOND PLACE the band set lived, the exact thing
   * OWNER_RULES 3.15.4 forbids: when the owner changed the set to 0–60 s only (3.15.1) the
   * artifact and this list disagreed and the suite failed on the test rather than on the code.
   * The ages are now DERIVED from the artifact's own `forecast_bands_s` and
   * `calibrator_by_age_band`, so this file asserts the RELATIONSHIP (served ⊂ produced, and
   * every produced band outside the served set is refused) and declares no band of its own. */
  const mid = ([lo, hi]) => lo + Math.floor((hi - lo) / 2);
  const served = model.servedBands.map(mid);
  const key = (b) => `${b[0]}-${b[1]}`;
  const servedKeys = new Set(model.servedBands.map(key));
  const withheldBands = model.producedBands.filter((b) => !servedKeys.has(key(b)));
  const withheld = withheldBands.map(mid).concat([model.maxProducedAgeS, model.maxProducedAgeS + 1800]);
  let sOk = 0, wOk = 0;
  for (const a of served) if (model.servesAge(a) === true) sOk++; else { failures++; console.error(`  FAIL  age ${a} should be SERVED`); }
  for (const a of withheld) if (model.servesAge(a) === false) wOk++; else { failures++; console.error(`  FAIL  age ${a} should be WITHHELD`); }
  ok(sOk === served.length && served.length > 0,
    `ages ${served.join(', ')} s are inside a served band — the artifact serves ${JSON.stringify(model.servedBands)}`);
  guard(wOk === withheld.length && withheld.length > 0,
    `ages ${withheld.join(', ')} s are OUTSIDE every served band — every band the model is fitted on but the owner withholds, plus past the top of the fitted range`);
  guard(withheldBands.length > 0,
    `the model is FITTED on ${model.producedBands.length} bands and SERVES ${model.servedBands.length}; the other ${withheldBands.length} are produced and graded but never published (OWNER_RULES 3.5)`);
  ok(model.servedBands.every((b) => model.producedBands.some((p) => p[0] <= b[0] && p[1] >= b[1])),
    'every served band is inside a band the model can actually calibrate');
  ok(model.servesAge(null) === null, 'an unknown age is unknown — never "inside"');
}

console.log(`\n${failures ? 'FAIL' : 'PASS'}: v2.2 features ${checks - failures}/${checks} checks passed, ${fired} guards proven to fire`);
process.exit(failures ? 1 : 0);
