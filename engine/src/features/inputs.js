/**
 * EVERY MODEL INPUT, ONCE.  (OWNER_RULES 1.13.2)
 *
 * Each function here is a pure function of `(fold, ref)` where `ref` is `{block, log_index?, ts}`
 * and `fold` is the `FeatureFold` of ONE token. Nothing in this file reads a database, a clock,
 * or a field of a live collection. That is what makes the same call produce the same number in
 * the live engine and in the training extraction — and what makes it reproducible a week later,
 * which `wallet_positions.status` was not (BF §BF.4h).
 *
 * WHERE THESE DEFINITIONS CAME FROM. Each one is the definition the model was trained under,
 * carried across rather than re-derived, with the two-implementation disagreements resolved in
 * `fold.js normaliseSwap()` and recorded there. Cross-references:
 *   buy_share_60s, momentum_ln, n60, dep_buy_share, n_buyers, pool_depth_usd, on_curve
 *                                        analysis/AB-v22/r2-tokenpass.mjs
 *   lp_deployer_share, lp_curve_share    analysis/AB-v22/r3-candidates.mjs (see lp.js)
 *   token_age_s                          analysis/extract4-features.mjs
 *
 * THE 60-SECOND WINDOW HAS ONE BOUNDARY AND IT IS `(ref - W, ref]`. Training counted
 * `(ref-594, ref]`; the live `flowFeatures()` counted `[ref-594, ref]`, and a swap sitting
 * exactly on `ref-594` was therefore counted live and not in training. BF attributed **213 of
 * 392** `n60` mismatches to exactly that, with **230 of the 392** having a swap on the boundary
 * block. Training is the incumbent, so training's boundary is the one that survives, and it is
 * written down here instead of being implied by an inequality in two places.
 *
 * UNKNOWN IS NULL AND NULL IS UNKNOWN (6.7a). No feature here returns 0 to mean "we could not
 * measure it". A fold that has overflowed its declared ceiling returns null for everything.
 */

import { depthOfRow } from './fold.js';

/** 60 s in blocks at the measured 9.8918 blocks/s. Same constant as the training harness. */
export const W60_DEFAULT = 594;

/** Every feature is UNKNOWN on a fold that refused to hold the token's history. */
function unusable(fold) { return !fold || fold.overflow; }

/**
 * COMPLETENESS IS PART OF EVERY DEFINITION HERE, and it is checked rather than assumed.
 *
 * A count from genesis computed over whatever window the backfill happened to read is a
 * different quantity wearing the same name — which is the v2.1 failure exactly. So each feature
 * states what it needs:
 *   `fromGenesis`   the token's first swap must be in the fold (n_swaps, n_buyers, dep_buy_share)
 *   `window`        every swap in `(ref-W, ref]` must be in the fold (n60, buy_share_60s, momentum)
 *   `atRef`         every swap in `[?, ref]` back to the row being read (on_curve, depth, price)
 */
function hasGenesis(fold) { return fold.genesis === true; }
function hasWindow(fold, ref, W) { return fold.completeBackTo(Number(ref.block) - W); }

/** Number of swaps at or before the reference point — the ONLY gate. */
export function nSwaps(fold, ref) {
  if (unusable(fold) || !hasGenesis(fold)) return null;
  return fold.countAtOrBefore(ref);
}

/** Distinct wallets whose FIRST BUY is at or before the reference point. */
export function nBuyers(fold, ref) {
  if (unusable(fold) || !hasGenesis(fold)) return null;
  return fold.preRefBuyers(ref).length;
}

/**
 * `n60` and `buy_share_60s` — swaps and buy-USD share inside `(ref - W, ref]`.
 * `buy_share_60s` is null when nothing with a USD figure traded in the window: a share of
 * nothing is unknown, not zero.
 */
export function flow(fold, ref, windowBlocks = W60_DEFAULT) {
  if (unusable(fold) || !hasWindow(fold, ref, windowBlocks)) return { n60: null, buy_share_60s: null };
  const e = fold.countAtOrBefore(ref);
  const s0 = fold.countAtOrBeforeBlock(Number(ref.block) - windowBlocks);
  const buy = fold.cBuy[e] - fold.cBuy[s0];
  const sell = fold.cSell[e] - fold.cSell[s0];
  return {
    n60: e - s0,
    buy_share_60s: (buy + sell) > 0 ? buy / (buy + sell) : null,
  };
}

/** Index of the first priced row in the fold, or -1. */
function firstPricedIndex(fold) {
  const c = fold.cPriced, n = fold.rows.length;
  if (n === 0 || c[n] === 0) return -1;
  let lo = 0, hi = n;                                   // lowest i with c[i+1] >= 1
  while (lo < hi) { const m = (lo + hi) >> 1; if (c[m + 1] >= 1) hi = m; else lo = m + 1; }
  return lo;
}

/**
 * `momentum_ln` — ln( last priced print at or before `ref` / last priced print at or before
 * `ref - W` ). Falls back to the token's FIRST priced print when nothing was priced at or before
 * `ref - W`, which is the training rule verbatim. Needs at least two priced prints at or before
 * `ref`; below that it is unknown, not zero.
 */
export function momentumLn(fold, ref, windowBlocks = W60_DEFAULT) {
  if (unusable(fold) || !hasWindow(fold, ref, windowBlocks)) return null;
  const e = fold.countAtOrBefore(ref);
  if (e === 0 || fold.cPriced[e] < 2) return null;
  const refI = fold.lastPriced[e - 1];
  if (refI < 0) return null;
  const s0 = fold.countAtOrBeforeBlock(Number(ref.block) - windowBlocks);
  let baseI = s0 > 0 ? fold.lastPriced[s0 - 1] : -1;
  // Falling back to the token's FIRST priced print is a statement about the whole history, so it
  // is only available to a fold that HAS the whole history. Without it the base is unknown, and
  // an unknown base is an unknown momentum — never a momentum measured from whichever print the
  // backfill happened to reach first.
  if (baseI < 0) {
    if (!hasGenesis(fold)) return null;
    baseI = firstPricedIndex(fold);
  }
  if (baseI < 0) return null;
  const pRef = fold.rows[refI].price, pBase = fold.rows[baseI].price;
  if (!(pRef > 0) || !(pBase > 0)) return null;
  const v = Math.log(pRef / pBase);
  return Number.isFinite(v) ? v : null;
}

/**
 * `dep_buy_share` — the deployer's share of ALL buy USD at or before `ref`.
 *
 * UNKNOWN, not zero, when the deployer is unknown, when nothing has been bought yet, or when the
 * deployer became known only after rows had already been folded (a prefix sum started late is a
 * wrong number that looks right — `fold.rebuildDeployerPrefix()` is the fix, and a fold that did
 * not take it refuses here).
 */
export function deployerBuyShare(fold, ref) {
  if (unusable(fold) || !hasGenesis(fold)) return null;
  if (!fold.deployer) return null;
  if (!fold.deployerSetBeforeFirstPush) return null;
  const e = fold.countAtOrBefore(ref);
  const all = fold.cBuy[e];
  if (!(all > 0)) return null;
  const v = fold.cBuyDep[e] / all;
  if (!Number.isFinite(v) || v < 0 || v > 1) return null;      // 6.7 — outside range is unknown
  return v;
}

/**
 * `on_curve` — is the token still on the bonding curve at `ref`?
 * The `venue` of the LAST swap at or before `ref`: 1 for `curve`, 0 for anything else, and
 * **null when there is no such swap or its venue is unknown** (r3-candidates.mjs's
 * `venue_at_ref === null ? null : 0`).
 */
export function onCurve(fold, ref) {
  if (unusable(fold) || !fold.completeBackTo(Number(ref.block))) return null;
  const e = fold.countAtOrBefore(ref);
  if (e === 0) return null;
  const v = fold.rows[e - 1].venue;
  return v ? (v === 'curve' ? 1 : 0) : null;
}

/**
 * `pool_depth_usd` — the quote-side depth of the pool, read off ONE swap row's own numbers:
 * the newest row at or before `ref` that carries `liquidity`, `sqrt_price_x96`, a positive
 * `quote_usd` and a `quote_amount_raw`. **null, never zero**, on curve and v2 rows, which carry
 * no `liquidity` at all.
 */
export function poolDepthUsd(fold, ref) {
  if (unusable(fold) || !fold.completeBackTo(Number(ref.block))) return null;
  const e = fold.countAtOrBefore(ref);
  if (e === 0) return null;
  const i = fold.lastDepth[e - 1];
  if (i < 0) return null;
  // The row found must itself lie inside the complete range. If it does not, every row the fold
  // holds in the complete range carries no depth and the NEWEST such row may simply be missing —
  // in which case the honest answer is unknown, not the older row that happened to be read.
  if (!fold.completeBackTo(fold.rows[i].block)) return null;
  return depthOfRow(fold.rows[i]);
}

/** `log_pool_depth_usd` — what the model takes. */
export function logPoolDepthUsd(fold, ref) {
  const d = poolDepthUsd(fold, ref);
  return (d !== null && d > 0) ? Math.log(d) : null;
}

/**
 * `ref_price_usd` and `mcap_usd`, AS OF THE REFERENCE POINT.
 *
 * This is BF §BF.4f. `forecast.js` published `st.price_usd` / `st.mcap_usd` — running values that
 * `applySwap` overwrote on every usable swap with no reference bound — while stamping the message
 * with the anchor block. On **2,160 of 5,631 forecasts (38.36%)** the published price was a swap
 * STRICTLY AFTER the anchor: median 16 blocks later, p90 161, max **39,905**, and zero
 * unexplained. `mcap_usd` is the trader's own entry gate (`mcap <= $30,000`), so the gate read
 * the future on 38% of moments.
 *
 * Only a row that passes OWNER_RULES 6.12 may set a price (curve, or a pool with a KNOWN fee
 * <= 10%): a price on a pool charging 81–99%, or one whose fee cannot be read, is not a price
 * anyone could transact at, and `null` is the honest answer.
 *
 * `supply` is READ by the caller (`eth_call` totalSupply, or the deploy signal's
 * `mint_amount_raw`) and is never assumed (REPORTING_RULES 2). No supply means no market cap.
 */
export function priceAsOf(fold, ref) {
  const none = { ref_price_usd: null, price_block: null, price_source: null };
  if (unusable(fold) || !fold.completeBackTo(Number(ref.block))) return none;
  const r = fold.usableRowAt(ref);
  if (!r) return none;
  if (!fold.completeBackTo(r.block)) return none;     // same argument as poolDepthUsd
  return { ref_price_usd: r.price, price_block: r.block, price_source: r.venue === 'curve' ? 'curve' : 'pool_fee_le_10' };
}

export function mcapAsOf(fold, ref, supply) {
  const p = priceAsOf(fold, ref);
  const s = (typeof supply === 'number' && Number.isFinite(supply) && supply > 0) ? supply : null;
  return {
    ...p,
    mcap_usd: (p.ref_price_usd !== null && s !== null) ? p.ref_price_usd * s : null,
  };
}

/**
 * `token_age_s` — `ref_ts - deploy_ts`, the one feature that is a DURATION.
 *
 * The block rule (6.5) governs which ROWS may be read and no row is selected by this number.
 * Null when the deploy second is unknown — under `no_impute` that is no forecast, which is the
 * right answer for a token whose age nobody can state.
 */
export function tokenAgeS(refTs, deployTs) {
  if (!Number.isFinite(refTs) || !Number.isFinite(deployTs)) return null;
  return Math.max(0, refTs - deployTs);
}
