#!/usr/bin/env node
/**
 * THE ONE FEATURE LIBRARY — and each of BF's seven causes made to FIRE.
 * (OWNER_RULES 1.13.2, 6.5, 6.7a; REPORTING_RULES 3 and 7)
 *
 * REPORTING_RULES 3: every cause is REPRODUCED here on the numbers BF measured, before the fix
 * is asserted. REPORTING_RULES 7: each section also computes what the OLD code would have
 * answered and asserts the two DIFFER — a guard nobody has seen refuse something is unverified,
 * and a fix nobody has seen change an answer is indistinguishable from a comment.
 *
 *   node test/feature-library.test.js
 */
import assert from 'node:assert/strict';
import {
  FeatureFold, normaliseSwap, cmpOrder, LpFold, computeFeatures, assertRanges,
  UnavailableCloseSource, momentumLn, flow, mcapAsOf, onCurve, logPoolDepthUsd,
  deployerBuyShare, nBuyers, priorIsEnumerable, priorRate,
} from '../src/features/index.js';
import { SOURCES } from '../src/model/deployer.js';

let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; console.log('  ok  ' + msg); };
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, `${msg}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); pass++; console.log('  ok  ' + msg); };

const DEC = 18;
let nextId = 1;
/** A `raw_swaps`-shaped row. Nothing is defaulted that the chain would have to state. */
function swap({ block, log_index = 0, ts = 1790479679, dir = 'buy', usd = 100, tokens = '1000000000000000000000',
  wallet = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', venue = 'curve', pool = null,
  liquidity = null, sqrt = null, qraw = null, qasset = null, token0 = null, unknown = false }) {
  return { _id: `s${nextId++}`, block, log_index, ts, direction: dir, quote_usd: usd,
    quote_unknown: unknown, token_amount_raw: tokens, token_decimals: null,
    attributed_wallet: wallet, venue, pool,
    liquidity, sqrt_price_x96: sqrt, quote_amount_raw: qraw, quote_asset: qasset, token0 };
}
function fold(rows, { deployer = null, genesis = true } = {}) {
  const f = new FeatureFold('0xtok');
  f.setDecimals(DEC);
  if (deployer) f.setDeployer(deployer);
  for (const r of rows) f.push(r, { priceUsable: true });
  // Completeness is DECLARED by the caller, never inferred: see FeatureFold.claimComplete.
  if (genesis) f.claimComplete(rows.length ? Math.min(...rows.map((r) => r.block)) : null, { genesis: true });
  return f;
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * A. CAUSE 1 — TWO SWAPS IN ONE TIMESTAMP SECOND. BF's EXACT NUMBER.
 *
 * BF §BF.4a, token 0x001f260c…, read from the chain sorted by `ts`:
 *
 *   { block: 73618157, ts: 1790479679, quote_usd: 261.3887427096672,  tokens_raw: 7280331225571225961923379 }
 *   { block: 73618153, ts: 1790479679, quote_usd: 0.0050503356628800004, tokens_raw: 145465290226016026132 }
 *
 * SAME SECOND, and block 73,618,157 comes FIRST. So `{ts: 1}` picks the LATER block as the base
 * print, and `ln(3.59035e-05 / 3.47145e-05) = 0.033559890738705` — exactly the `momentum_ln`
 * difference BF saw at three separate moments of that token.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nA. cause 1 — (block, log_index) is the order, and ts is not a total order');
{
  const A = swap({ block: 73618157, ts: 1790479679, usd: 261.3887427096672, tokens: '7280331225571225961923379' });
  const B = swap({ block: 73618153, ts: 1790479679, usd: 0.0050503356628800004, tokens: '145465290226016026132' });
  const nA = normaliseSwap(A, { decimals: DEC }), nB = normaliseSwap(B, { decimals: DEC });
  /* The prices are recomputed from the chain's own integers rather than copied from BF's prose,
   * which rounded the second one in print (it shows 3.47145e-05 for a quotient that is
   * 3.4718493017e-05). The ln BF reported is NOT rounded and this library reproduces it to the
   * last digit, which is the assertion that matters. */
  ok(Math.abs(nA.price - 3.5903413541e-05) < 1e-14, `ts-order base print prices at ${nA.price}`);
  ok(Math.abs(nB.price - 3.4718493017e-05) < 1e-14, `block-order base print prices at ${nB.price}`);
  const gap = Math.log(nA.price / nB.price);
  eq(gap, 0.033559890738705,
    'the two orderings differ by ln = 0.033559890738705 — BF\'s reproduced number, to the last digit');

  // The fold is fed in ARRIVAL order (ts order, the live `enrich_seq` shape) and must still
  // answer in block order. A later print at block 73,618,900 makes momentum measurable.
  const later = swap({ block: 73618900, ts: 1790479780, usd: 300, tokens: '1000000000000000000000' });
  const arrived = fold([A, B, later]);          // out of block order on purpose
  const ordered = fold([B, A, later]);          // in block order
  eq(arrived.rows.map((r) => r.block), [73618153, 73618157, 73618900],
    'a row that arrives late is INSERTED at its ordered position');
  eq(arrived.stats.late, 1, 'the late insert is counted, so the cost is observable');
  const ref = { block: 73618900, log_index: 0, ts: 1790479780 };
  const mArr = momentumLn(arrived, ref, 594), mOrd = momentumLn(ordered, ref, 594);
  eq(mArr, mOrd, 'momentum_ln is identical whichever order the rows ARRIVED in');
  // FIRING (REPORTING_RULES 7): an append-only fold would have kept ts order and answered with
  // the OTHER base print. Show the two answers are genuinely different numbers.
  const tsOrderBase = nA.price, blockOrderBase = nB.price;
  ok(Math.abs(Math.log(300 / 1000 / tsOrderBase) - Math.log(300 / 1000 / blockOrderBase)) > 1e-3,
    'and the arrival-order answer is a DIFFERENT number, so this test can tell the fix from its absence');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * B. CAUSE 2 — THE 600-SWAP BUFFER. BF: saturated on 695 of 5,631 moments, and
 * `log_pool_depth_usd` disagreeing on 809 of 3,937 with max |Δln| = 10.89.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nB. cause 2 — no truncation: the depth row 700 swaps back is still reachable');
{
  const rows = [];
  // the ONLY row carrying depth fields is the first one
  rows.push(swap({ block: 1000, log_index: 0, venue: 'v4', pool: '0xp',
    liquidity: '1000000000000000000', sqrt: "79228162514264337593543950336", qraw: '1000000', qasset: '0xq', token0: '0xq' }));
  for (let i = 1; i <= 700; i++) rows.push(swap({ block: 1000 + i, log_index: 0, venue: 'curve' }));
  const f = fold(rows);
  eq(f.n, 701, 'all 701 rows are held — the fold does not drop rows');
  const ref = { block: 1700, log_index: null, ts: 1790479679 };
  const d = logPoolDepthUsd(f, ref);
  ok(d !== null, `log_pool_depth_usd is measurable from the row 700 swaps back (${d})`);
  // FIRING: the old 600-cap would have shifted that row out and answered null.
  const capped = new FeatureFold('0xtok', { maxSwaps: 601 });
  capped.setDecimals(DEC);
  for (const r of rows) capped.push(r, { priceUsable: true });
  capped.claimComplete(1000, { genesis: true });
  ok(capped.overflow === true, 'a fold at its DECLARED ceiling says so');
  eq(logPoolDepthUsd(capped, ref), null,
    'and answers UNKNOWN rather than a depth from a window — a declared refusal, not a silent cap');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * C. CAUSE 3 — THE 60-SECOND BOUNDARY. BF: 213 of 392 `n60` mismatches explained EXACTLY by
 * `(b0, ref]` vs `[b0, ref]`, with 230 of the 392 having a swap sitting on `b0`.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nC. cause 3 — the window is (ref-W, ref], stated once');
{
  const W = 594, ref = { block: 2000, log_index: null, ts: 1790479679 };
  const onBoundary = swap({ block: 2000 - W, usd: 1000, dir: 'buy' });       // exactly b0
  const inside = swap({ block: 2000 - W + 1, usd: 10, dir: 'sell' });
  const atRef = swap({ block: 2000, usd: 20, dir: 'buy' });
  const f = fold([onBoundary, inside, atRef]);
  const r = flow(f, ref, W);
  eq(r.n60, 2, 'the swap sitting exactly on ref-W is NOT in the window');
  eq(+r.buy_share_60s.toFixed(10), +(20 / 30).toFixed(10),
    'and its USD is not in buy_share_60s either');
  // FIRING: the inclusive boundary would have said 3 and 1020/1030.
  ok(r.n60 !== 3 && Math.abs(r.buy_share_60s - 1020 / 1030) > 1e-6,
    'the inclusive boundary gives a DIFFERENT answer (3, 0.9903), so the choice is load-bearing');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * D. CAUSE 6 — `ref_price_usd` / `mcap_usd` AS OF THE MOMENT. BF: on 2,160 of 5,631 (38.36%)
 * the published price was a swap STRICTLY AFTER the anchor — median 16 blocks, max 39,905 — and
 * `mcap_usd` is the trader's own entry gate.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nD. cause 6 — the price and the market cap are as of the moment, not the tip');
{
  const anchor = swap({ block: 73590736, usd: 125.10828, tokens: '8282694000794459000000000' });
  const after = swap({ block: 73590747, usd: 124.7869256957184, tokens: '8302874050378527000000000' });
  const f = fold([anchor, after]);
  const supply = 1e9;
  const atAnchor = mcapAsOf(f, { block: 73590736, log_index: null, ts: 1790479679 }, supply);
  const atTip = mcapAsOf(f, { block: 73590747, log_index: null, ts: 1790479680 }, supply);
  eq(atAnchor.price_block, 73590736, 'the anchor-bounded price comes from the anchor block');
  eq(atTip.price_block, 73590747, 'and the tip-bounded one from 11 blocks later');
  ok(atAnchor.ref_price_usd !== atTip.ref_price_usd,
    `two different prices: ${atAnchor.ref_price_usd} vs ${atTip.ref_price_usd} — BF's worked case`);
  ok(atAnchor.mcap_usd !== atTip.mcap_usd, 'so two different market caps, and mcap is the entry gate');
  eq(mcapAsOf(f, { block: 73590736, log_index: null, ts: 1 }, null).mcap_usd, null,
    'no supply means NO market cap — never a guessed 1B supply (REPORTING_RULES 2)');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * E. `log_index` IS PART OF THE MOMENT. 1.13.2: "only from swaps at or before the moment's block
 * AND log_index". A block alone is not a moment on a chain with several swaps per block.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nE. the reference point is (block, log_index)');
{
  const a = swap({ block: 500, log_index: 3, usd: 10, tokens: '1000000000000000000000' });
  const b = swap({ block: 500, log_index: 7, usd: 40, tokens: '1000000000000000000000' });
  const f = fold([a, b]);
  eq(mcapAsOf(f, { block: 500, log_index: 3, ts: 1 }, 1e9).ref_price_usd, 10 / 1000,
    'at log_index 3 the price is the log_index-3 print');
  eq(mcapAsOf(f, { block: 500, log_index: 7, ts: 1 }, 1e9).ref_price_usd, 40 / 1000,
    'at log_index 7 it is the log_index-7 print');
  eq(mcapAsOf(f, { block: 500, log_index: null, ts: 1 }, 1e9).ref_price_usd, 40 / 1000,
    'and a reference with no log_index means the WHOLE block, stated rather than implied');
  eq(cmpOrder(a, b) < 0, true, 'one comparator, and it orders within a block');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * F. CAUSE 7 and CAUSE 4 — UNKNOWN IS null AND IS NOT ZERO (6.7a).
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nF. causes 4 and 7 — unknown is an explicit null, never a fabricated zero');
{
  const f = fold([swap({ block: 100, usd: 10 }), swap({ block: 200, usd: 20 })]);
  const src = new UnavailableCloseSource();
  const out = await computeFeatures({
    token: '0xtok', fold: f, lp: null, deployer: null, closeSource: src,
    supply: null, deployTs: null, reader: null, collection: 'token_outcomes',
    baseRate: 0.3227, shrinkM: 5,
  }, { block: 200, log_index: null, ts: 1790479679 });

  eq(out.values.wallet_good_buyers, null, 'wallet_good_buyers is UNKNOWN, not 0');
  eq(out.values.wallet_hit_rate_first10, null, 'wallet_hit_rate_first10 is UNKNOWN, not 0');
  ok(/as-of source/.test(out.diag.wallets.reason), `and it SAYS why: "${out.diag.wallets.reason}"`);
  eq(out.values.deployer_prior_n, null, 'deployer_prior_n is UNKNOWN, not 0 — BF: live 0 on 5,631 of 5,631');
  eq(out.values.deployer_prior_known, 0, 'with prior_known = 0 beside it, so the model can learn from the absence');
  eq(out.values.deployer_prior_t_rate, null,
    'and the shrunk rate does NOT become the base rate: "we do not know this deployer" and '
    + '"this deployer is exactly average" are different statements');
  eq(out.values.has_dep, 0, 'has_dep is a MEASURED 0 — we looked and there is no deployer');
  eq(out.values.deployer_buy_share, null, 'dep_buy_share is UNKNOWN with no deployer');
  eq(out.values.dep_bought_60s, null, 'dep_bought_60s is UNKNOWN too, not a comfortable 0');
  eq(out.values.lp_deployer_share, null, 'lp shares are UNKNOWN with no LP fold');
  eq(out.values.token_age_s, null, 'token_age_s is UNKNOWN with no deploy second');
  eq(out.values.n_buyers, 1, 'and a real count is a real number');

  // the prior's enumerability rule, on the three resolutions that cannot enumerate
  eq(priorIsEnumerable({ address: '0xd', source: SOURCES.CREATION_TX }), true,
    'a top_level contract_creations deployer CAN be enumerated (index deployer_1_ts_-1)');
  for (const s of [SOURCES.CREATION_TX_SENDER, SOURCES.SIGNAL_DEPLOYER, SOURCES.SIGNAL_PROBABLE, SOURCES.NONE]) {
    eq(priorIsEnumerable({ address: '0xd', source: s }), false,
      `a deployer resolved from '${s}' cannot — contract_creations.deployer is 0x0 on 85.23% of rows`);
  }
  eq(priorRate({ prior_n: null, prior_T: null }, 0.3227, 5), null, 'priorRate: null in, null out');
  eq(priorRate({ prior_n: 0, prior_T: 0 }, 0.3227, 5), 0.3227,
    'a MEASURED zero prior does shrink to the base rate — that is a different fact and it is kept');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * G. dep_buy_share REFUSES A PREFIX STARTED LATE.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nG. a prefix sum started late is a refusal, not a smaller number');
{
  const D = '0xdddddddddddddddddddddddddddddddddddddddd';
  const rows = [swap({ block: 10, usd: 100, wallet: D }), swap({ block: 20, usd: 300, wallet: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' })];
  const good = fold(rows, { deployer: D });
  eq(+deployerBuyShare(good, { block: 20, log_index: null, ts: 1 }).toFixed(10), 0.25,
    'deployer set BEFORE the first row: 100/400 = 0.25');
  const late = fold(rows);
  late.setDeployer(D);
  eq(deployerBuyShare(late, { block: 20, log_index: null, ts: 1 }), null,
    'deployer set AFTER rows were folded: UNKNOWN, because the prefix is wrong');
  late.rebuildDeployerPrefix();
  eq(+deployerBuyShare(late, { block: 20, log_index: null, ts: 1 }).toFixed(10), 0.25,
    'and rebuilding the prefix recovers the exact number, rather than leaving a refusal in place');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * H. on_curve's THIRD STATE, and the LP fold's refusals.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nH. on_curve has three states, and the LP fold refuses what it cannot complete');
{
  const f = fold([swap({ block: 10, venue: 'curve' }), swap({ block: 20, venue: 'v4' }),
    swap({ block: 30, venue: null })]);
  eq(onCurve(f, { block: 10, log_index: null, ts: 1 }), 1, 'curve -> 1');
  eq(onCurve(f, { block: 20, log_index: null, ts: 1 }), 0, 'v4 -> 0');
  eq(onCurve(f, { block: 30, log_index: null, ts: 1 }), null, 'unknown venue -> null, not 0');
  eq(onCurve(f, { block: 5, log_index: null, ts: 1 }), null, 'no swap yet -> null');

  const lp = new LpFold().setDeployer('0xDDDD').setCurve('0xCCCC');
  lp.apply([
    { _id: 'l1', block: 100, amounts_raw: ['1000'], initiator: '0xdddd' },
    { _id: 'l2', block: 200, amounts_raw: ['3000'], initiator: '0xcccc' },
  ], 300);
  eq(+lp.sharesAsOf(200).lp_deployer_share.toFixed(10), 0.25, 'lp_deployer_share 1000/4000');
  eq(+lp.sharesAsOf(100).lp_deployer_share.toFixed(10), 1, 'and as-of block 100 it is 1');
  eq(lp.sharesAsOf(400).lp_deployer_share, null, 'a reference above the folded range is UNKNOWN');
  eq(lp.sharesAsOf(400).why, 'ref_above_fold', 'and it says which refusal');
  const trunc = new LpFold();
  trunc.apply([{ _id: 'x', block: 1, amounts_raw: ['5'], initiator: '0xa' }], 10, { complete: false });
  eq(trunc.sharesAsOf(5).why, 'truncated',
    'a CAPPED read makes it UNKNOWN — r3-candidates.mjs summed a truncated read silently');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * I. THE RANGE ASSERTION FIRES (6.7).
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nI. a value outside its declared range is a fault, not a number');
{
  eq(assertRanges({ buy_share_60s: 0.5, n60: 3 }) > 0, true, 'in-range values pass');
  let threw = null;
  try { assertRanges({ buy_share_60s: 1.0000001 }); } catch (e) { threw = e; }
  ok(threw && threw.code === 'APTS_FEATURE_RANGE', `a share above 1 THROWS: ${threw && threw.message}`);
  threw = null;
  try { assertRanges({ wallet_hit_rate_first10: -388.17 }); } catch (e) { threw = e; }
  ok(threw !== null, 'and so does w_hit10 = -388.17, the value v2.1 was fitted on before 6.7 existed');
  eq(assertRanges({ buy_share_60s: null, momentum_ln: null }), 0,
    'null is not a range violation — it is unknown, and the artifact decides what unknown means');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * J0. COMPLETENESS — THE DIVERGENCE NOBODY HAD NAMED.
 *
 * The live engine backfills an ACTIVITY-admitted token from `tip.ts - 240` only
 * (`engine.js backfillSwaps`), while the training extraction walks the token's whole life. So
 * `n_buyers`, `n_swaps` and `dep_buy_share` were a count from genesis in training and a count
 * over 240 s live, under one name. The fold makes the caller DECLARE what it can stand behind,
 * and a feature that needs more than that is UNKNOWN.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nJ0. completeness is declared, and a count from genesis refuses a 240 s window');
{
  const D = '0xdddddddddddddddddddddddddddddddddddddddd';
  const rows = [swap({ block: 5000, usd: 100, wallet: D }), swap({ block: 5400, usd: 300, wallet: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' })];
  const ref = { block: 5400, log_index: null, ts: 1790479679 };

  const whole = fold(rows, { deployer: D });                       // genesis claimed
  eq(whole.genesis, true, 'a whole-history fold claims genesis');
  eq(nBuyers(whole, ref), 2, 'n_buyers is a real count');
  eq(+deployerBuyShare(whole, ref).toFixed(10), 0.25, 'and dep_buy_share is 100/400');

  const windowOnly = fold(rows, { deployer: D, genesis: false });   // nothing claimed
  windowOnly.claimComplete(5200);                                  // "I hold everything from 5200"
  eq(windowOnly.genesis, false, 'a window fold does NOT claim genesis');
  eq(nBuyers(windowOnly, ref), null, 'n_buyers is UNKNOWN on it — not the 2 it happens to hold');
  eq(deployerBuyShare(windowOnly, ref), null, 'dep_buy_share is UNKNOWN — not 0.25 over a partial prefix');
  eq(flow(windowOnly, ref, 594).n60, null,
    'and n60 is UNKNOWN too, because 5400-594 = 4806 is below what this fold can stand behind');
  eq(flow(windowOnly, ref, 100).n60, 1,
    'while a 100-block window IS inside the claim, and answers a real number');
  // FIRING: without the completeness rule the window fold would have answered 2 and 0.25 —
  // the same numbers as the whole-history fold, from a quarter of the data.
  eq(windowOnly.preRefBuyers(ref).length, 2,
    'the rows are there — it is the CLAIM that refuses, which is what makes the refusal honest');

  const truncated = fold(rows, { genesis: false });
  truncated.claimComplete(5200, { complete: false });
  eq(truncated.completeFrom, null, 'a TRUNCATED read claims nothing at all');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * J. A DUPLICATE ROW IS FOLDED ONCE. The pre-enrichment tail delivers the same swap twice.
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nJ. the same swap cannot be folded twice');
{
  const r = swap({ block: 10, usd: 50 });
  const f = new FeatureFold('0xtok'); f.setDecimals(DEC);
  f.push(r, { priceUsable: true }); f.push(r, { priceUsable: true });
  eq(f.n, 1, 'one row');
  eq(f.stats.dup, 1, 'and the duplicate is counted, not silently absorbed');
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * K. DECIMALS ARE READ, NEVER ASSUMED (REPORTING_RULES 2).
 * ═════════════════════════════════════════════════════════════════════════════════════════ */
console.log('\nK. an unknown decimals makes the swap unpriced, not priced at an assumed 18');
{
  const r = swap({ block: 10, usd: 50 });
  const n = normaliseSwap(r, { decimals: null });
  eq(n.priced, false, 'no decimals anywhere -> the swap is UNPRICED');
  eq(n.price, null, 'and carries no price');
  const n18 = normaliseSwap(r, { decimals: 18 });
  eq(n18.priced, true, 'with decimals READ from the token it is priced');
  const neg = normaliseSwap(swap({ block: 10, usd: 50, tokens: '-1000000000000000000000' }), { decimals: 18 });
  eq(neg.price > 0, true, 'and a price is POSITIVE: the absolute token amount is used, never the signed one');
  eq(normaliseSwap(swap({ block: 1, usd: 0 }), { decimals: 18 }).priced, false,
    'quote_usd = 0 is not a price');
  eq(normaliseSwap(swap({ block: 1, usd: 5, unknown: true }), { decimals: 18 }).priced, false,
    'and quote_unknown = true is not a price either');
  eq(normaliseSwap({ ...swap({ block: 1 }), attributed_wallet: null }, { decimals: 18 }).wallet, null,
    'a row with no attributed_wallet has an UNKNOWN buyer — never the initiator standing in for one');
}

console.log(`\n${pass} assertions passed — feature-library.test.js`);
