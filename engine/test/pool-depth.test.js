#!/usr/bin/env node
/**
 * TASK AM — `log_pool_depth_usd` WAS SERVED WITH THE POOL'S SIDES MISSING.  (OWNER_RULES 3.17.3)
 *
 * THE DEFECT, and it was shipping on v2.2 in production when this was written.
 * `resolveSwapFromPool` (src/source/quotes.js) rebuilds a swap row whose `token` the enricher
 * has not filled in yet, from the pool document. It knew the pool's `token0`/`token1` and did
 * not copy them onto the row, so the row reached `TokenState.applySwap` carrying `quote_asset`
 * from the pool and `token0` still unset. `poolDepthUsd` decides which side of the pool the
 * quote is on with `quote_asset === token0`, read that as FALSE on every such row, and took
 *
 *     reserve = L * S / 2^96      instead of      L * 2^96 / S
 *
 * — the depth multiplied by the price squared.
 *
 * WHY IT MATTERED. The pre-enrichment tail runs AHEAD of `rh-enrich` (task S §1a), so the newest
 * rows in `TokenState.swaps` are the pre-enriched ones and `poolDepthUsd` walks back to them
 * first; the enriched copy that arrives later is dropped as a duplicate by `_id`. 69.4 % of
 * recent swap rows have `quote_asset === token0` (measured, 2,083 of 3,000), which is exactly
 * the branch that was got wrong. The feature carries w = -0.2349 on sd = 1.2134, and the served
 * value was ~27.5 against a training mean of 9.71 — **-3.45 on the linear predictor**, which put
 * 49.45 % of live 0–60 s forecasts at a calibrated `p_target` of exactly 0 (4.54 % in the
 * population the band was qualified on).
 *
 * REPORTING_RULES 3 — the defect is REPRODUCED here before the fix is asserted: §A builds the
 * row the way the code built it before, and shows the wrong branch being taken on real numbers.
 * REPORTING_RULES 7 — §C makes the guard fire: with `token0` stripped back off, the assertions
 * in §B fail, so the test can tell the fix from its absence.
 *
 *   node test/pool-depth.test.js
 */
import { resolveSwapFromPool } from '../src/source/quotes.js';
/* TASK BG — the depth definition moved into the ONE feature library (OWNER_RULES 1.13.2) and is
 * computed from the `FeatureFold`, not from `TokenState.swaps`. This test calls it there, which is
 * the point: there is now exactly one implementation for this test to be a test OF. */
import { FeatureFold, poolDepthUsd, logPoolDepthUsd } from '../src/features/index.js';

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};

/* Real numbers, read off raw_swaps for SLOP (0xc1ab5ab0fd428a5757540492f26504944e3dcaba) at
 * block 71097846 — the token the live diagnostic caught serving ln(depth) = 26.3431. */
const NATIVE = '0x0000000000000000000000000000000000000000';
const TOKEN = '0xc1ab5ab0fd428a5757540492f26504944e3dcaba';
const POOL_ID = '0x2144a7f6445762454466a6a0d756d2682e717c099698350cddc7857d3648dead';
const L = '25725498245903809899643';
const S = '336128395383928514244252255247453';
const QUOTE_RAW = '247500000000000000';
const QUOTE_USD = 625.5414;
const BLOCK = 71097846;

/** the unenriched document, exactly as the pre-enrichment tail reads it: no `token`, no sides */
const rawDoc = () => ({
  _id: 's-slop-1', pool: POOL_ID, block: BLOCK, ts: 1790225000, venue: 'v4',
  token: null, amount0_raw: QUOTE_RAW, amount1_raw: '-4595949215448788380184770',
  liquidity: L, sqrt_price_x96: S,
});
const poolDoc = { _id: POOL_ID, token0: NATIVE, token1: TOKEN, venue: 'v4' };
const quotes = {
  has: (a) => a === NATIVE,
  usdOf: (asset, raw) => (asset === NATIVE ? QUOTE_USD : null),
  byId: new Map([[NATIVE, { decimals: 18 }]]),
};
/** the smallest thing `poolDepthUsd` reads: a fold holding one swap. */
const stateFrom = (row) => {
  const f = new FeatureFold(TOKEN);
  f.setDecimals(18);
  f.push({ ...row, _id: row._id ?? 's-depth-1', direction: 'buy' }, { priceUsable: true });
  return f;
};
const REF = { block: BLOCK, log_index: null, ts: 1790225000 };

console.log('pool-depth (OWNER_RULES 3.17.3) — task AM');

console.log('  --- A. the defect, reproduced on real numbers (REPORTING_RULES 3) ---');
{
  const res = resolveSwapFromPool(rawDoc(), poolDoc, quotes);
  ok(res.ok, 'the pre-enrichment tail resolves this row at all', res.ok ? '' : res.why);
  ok(res.row.quote_asset === NATIVE, 'and it sets `quote_asset` from the pool');
  // the row as it was BEFORE the fix: identical, minus the two sides
  const before = { ...res.row }; delete before.token0; delete before.token1;
  const dBefore = poolDepthUsd(stateFrom(before), REF);
  const lnBefore = logPoolDepthUsd(stateFrom(before), REF);
  ok(dBefore > 1e11,
    'GUARD FIRES (the DEFECT): with the sides missing the depth is over $100 BILLION for one memecoin pool',
    `$${dBefore.toExponential(3)}  ln ${lnBefore.toFixed(4)}`);
  ok(Math.abs(lnBefore - 26.3431) < 0.001,
    'and it reproduces the value the LIVE engine actually served for this token, to 3 decimals',
    `${lnBefore.toFixed(4)} vs 26.3431 observed live`);
  ok(lnBefore > -50 && lnBefore < 50,
    'it is INSIDE the declared valid range, which is why OWNER_RULES 6.7 had nothing to fire on',
    'valid_range [-50, 50]');
}

console.log('  --- B. with the fix, the row carries the pool\'s sides and the depth is sane ---');
{
  const res = resolveSwapFromPool(rawDoc(), poolDoc, quotes);
  ok(res.row.token0 === NATIVE && res.row.token1 === TOKEN,
    'the resolved row carries token0 and token1, taken from the pool document',
    `${res.row.token0} / ${res.row.token1}`);
  const d = poolDepthUsd(stateFrom(res.row), REF);
  const ln = logPoolDepthUsd(stateFrom(res.row), REF);
  ok(Math.abs(d - 15325.65) < 1, 'the depth is $15,325 — a plausible pool', `$${d.toFixed(2)}`);
  ok(Math.abs(ln - 9.6373) < 0.001,
    'ln(depth) = 9.6373, against the artifact\'s training mean of 9.709 — the model is fed what it was fitted on',
    ln.toFixed(4));
  ok(Math.abs(ln - 9.71) < 1.3,
    'i.e. inside ONE standard deviation of the training mean, where the served value was ~14 of them out',
    `sd 1.2134: |${ln.toFixed(4)} - 9.709| = ${Math.abs(ln - 9.709).toFixed(3)}`);
}

console.log('  --- C. the OTHER branch is still right: a pool whose quote is token1 ---');
{
  // same pool, sides swapped, so the quote really is token1 and the token1 branch is correct
  const flipped = { _id: POOL_ID, token0: TOKEN, token1: NATIVE, venue: 'v4' };
  const doc = rawDoc(); doc.amount0_raw = '-4595949215448788380184770'; doc.amount1_raw = QUOTE_RAW;
  const res = resolveSwapFromPool(doc, flipped, quotes);
  ok(res.ok && res.row.token0 === TOKEN && res.row.token1 === NATIVE,
    'the sides are copied as they are, not normalised into an order this code prefers');
  const d = poolDepthUsd(stateFrom(res.row), REF);
  ok(d > 1e11,
    'and when the quote IS token1 the big number is the CORRECT answer for these inputs — the fix picks the branch, it does not cap the value',
    `$${d.toExponential(3)}`);
}

console.log('  --- D. MUTATION: strip the sides back off and §B fails ---');
{
  const res = resolveSwapFromPool(rawDoc(), poolDoc, quotes);
  const stripped = { ...res.row }; delete stripped.token0; delete stripped.token1;
  const ln = logPoolDepthUsd(stateFrom(stripped), REF);
  ok(Math.abs(ln - 9.6373) > 10,
    'MUTATION: without the two copied fields the answer is wrong again — §B is a fix and not a coincidence',
    `ln ${ln.toFixed(4)}`);
  const nullSides = { ...res.row, token0: null, token1: null };
  ok(Math.abs(logPoolDepthUsd(stateFrom(nullSides), REF) - ln) < 1e-9,
    'and an explicit null behaves identically to an absent field — there is no third state to get right');
}

console.log(failures === 0
  ? 'POOL DEPTH PASSED — the defect was reproduced, the fix was shown to remove it, and stripping it back brought it back.'
  : `POOL DEPTH FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
