/**
 * THE TWO WALLET FEATURES, AS-OF, FROM A SOURCE THAT CANNOT BE UN-WRITTEN.
 * (OWNER_RULES 1.13.2: "Wallet features: as-of history — events at or before the moment. NEVER
 * current-state fields (e.g. `status`) of live collections.")
 *
 * ── WHY THE OLD SOURCE IS NOT ALLOWED HERE ────────────────────────────────────────────────
 * The rule both `walletfeatures.js walletFeatures()` and `analysis/AB-v22/r4-wallets.mjs`
 * implement is
 *
 *     a prior position counts  iff  status == 'closed'  AND  last_block_folded <= ref_block
 *
 * and `status` is a CURRENT-STATE field on a live collection. Task BF measured the consequence
 * (status/BF-parity-flooring-tradeable.md §BF.4h): token
 * `0x66ab90f322e00c434028f4a8544ccd77dc638d37` at the FIXED reference block **73,590,833** was
 * asked three times and answered **0.8289473684210527 / 0.8272222222222222 / 0.8277027027027026**,
 * and the arithmetic pins it on one wallet whose prior closed count read **76 -> 75 -> 74**.
 * Two runs of the same code 13 minutes apart differed on **282 of 5,631** feature vectors, and
 * the ONLY two fields that moved were these two (`wallet_good_buyers` 236,
 * `wallet_hit_rate_first10` 46; every other field 5,631 of 5,631 identical).
 *
 * A position leaves the closed set when it is bought again. So `k` falls monotonically as wallets
 * keep trading, which means the training extraction that ran on 2026-09-23 saw a LARGER `k` than
 * any reading since, and re-extracting today would move the number rather than close the gap.
 * **A feature that changes when you ask it again cannot be replayed, cannot be trained on
 * reproducibly, and cannot be compared to anything — including itself.**
 *
 * ── WHAT AN AS-OF SOURCE WOULD HAVE TO BE, AND WHAT IT COSTS ──────────────────────────────
 * An APPEND-ONLY, BLOCK-STAMPED close log: one immutable row per (wallet, token) close, carrying
 * the close block and whether it realised a profit. `raw_swaps` can produce it — it is
 * append-only and block-stamped, and `raw_swaps` carries the index
 * `attributed_wallet_1_token_1_block_1_log_index_1`, so one wallet's whole history comes back in
 * the total order.
 *
 * MEASURED, on the server, `analysis/bg/probe-wallet.mjs` (the six busiest wallets among the
 * first 300,000 closed positions):
 *
 *   wallet                                      wp_closed   raw_swaps   distinct_tokens    ms
 *   0xe3479b4a…98ec                                 1,792      16,017             6,804   2,935
 *   0xd91abf0e…fb56                                 1,563      80,286            27,311  13,270
 *   0xd657bf12…e3c5                                 1,111      76,545            15,354  11,675
 *   0xe3be78af…60c1                                   853       8,109             2,386     856
 *   0x844b7be5…fefd                                   845      27,888            10,838   5,009
 *   0x87e53f6d…2c34                                   751       6,691             1,743     704
 *
 * **13.3 s for ONE wallet.** A forecast needs up to 120 pre-reference buyers, so deriving this at
 * serve time is not a slow path, it is an impossible one. It needs a pre-built artifact, and the
 * build is a full pass over `raw_swaps` (~80M rows) on the same mongod `rh-ingest` depends on.
 * **That is a data-infrastructure build, it is PROPOSED and not started (8.10), and the cost above
 * is why the proposal carries a number instead of an adjective.**
 *
 * ── SO WHAT THIS FILE DOES TODAY ──────────────────────────────────────────────────────────
 * It refuses. `UnavailableCloseSource` reports every buyer as UNKNOWN, `k1k2FromStats` turns a
 * single unknown buyer into an unknown feature (a count that skipped one is not a smaller count,
 * it is a wrong one), and both features come back **null on BOTH sides** — which is agreement
 * under the parity rule (null on both sides agrees; a number against an unknown is a MISMATCH,
 * 6.7a) and is an honest UNKNOWN under 6.7a rather than a number nobody can reproduce.
 *
 * The consequence is stated rather than hidden: **BC2 is fitted without these two inputs**, and
 * whatever they were worth to BC is worth nothing to anyone who cannot reproduce them.
 *
 * The interface is here so that the artifact, when it is sanctioned and built, is a NEW SOURCE
 * behind this same call and not a second implementation of the feature. The arithmetic stays in
 * `model/walletfeatures.js k1k2FromStats()`, which was already the one place it lived.
 */
import { k1k2FromStats } from '../model/walletfeatures.js';

/** The reason the feature is unknown, in one string, so every surface says the same thing. */
export const UNAVAILABLE_REASON =
  'prior closed positions have no as-of source: wallet_positions.status is current state '
  + '(OWNER_RULES 1.13.2, BF §BF.4h) and the append-only close log is not built';

/**
 * The source contract. `statsAsOf(buyers, refBlock)` returns
 *   `{ stats: Map<wallet,{k,h}>, unknown: Set<wallet> }`
 * where ABSENT from `stats` and not in `unknown` means a MEASURED zero prior closed positions,
 * and `unknown` means "we could not look". Those are different facts and must not be merged.
 */
export class UnavailableCloseSource {
  constructor(reason = UNAVAILABLE_REASON) { this.reason = reason; this.available = false; }
  statsAsOf(buyers) { return { stats: new Map(), unknown: new Set(buyers) }; }
}

/**
 * K1 and K2 for one token as of one reference point, from the fold's own buyer prefix and a
 * close source. Synchronous: there is no I/O on this path, and there must not be — an I/O here
 * is what made the feature 1,092 ms and what let a database hiccup decide a probability.
 */
export function walletFeaturesAsOf(fold, ref, source) {
  /* THE BUYER PREFIX IS A STATEMENT ABOUT THE WHOLE HISTORY. "The first ten pre-reference
   * buyers" is not answerable from a fold that starts 240 s ago: the first ten of a window are
   * not the first ten of a token. So a fold that cannot stand behind genesis refuses, rather
   * than averaging over whichever ten the backfill happened to reach. */
  const usable = fold && !fold.overflow && fold.genesis === true;
  const buyers = usable ? fold.preRefBuyers(ref) : null;
  if (buyers === null) {
    return {
      wallet_good_buyers: null, wallet_hit_rate_first10: null,
      n_prefix: 0, n_first10: 0, n_first10_with_history: 0,
      source: 'as_of_close_log', path: 'asof',
      reason: (fold && fold.overflow) ? 'fold overflowed its declared ceiling'
        : 'the fold does not hold the token\'s first swap, so "the first ten buyers" is unknown',
    };
  }
  // No pre-reference buyer at all is a MEASURED zero for K1 (nobody bought, so nobody good
  // bought) and an UNKNOWN for K2 (there is no first-ten to average). Training says the same.
  if (!buyers.length) {
    return {
      wallet_good_buyers: 0, wallet_hit_rate_first10: null,
      n_prefix: 0, n_first10: 0, n_first10_with_history: 0,
      source: 'as_of_close_log', reason: 'no pre-reference buyer', path: 'asof',
    };
  }
  if (!source || source.available === false) {
    return {
      wallet_good_buyers: null, wallet_hit_rate_first10: null,
      n_prefix: buyers.length, n_first10: Math.min(10, buyers.length), n_first10_with_history: 0,
      source: 'as_of_close_log', reason: (source && source.reason) || UNAVAILABLE_REASON, path: 'asof',
    };
  }
  const { stats, unknown } = source.statsAsOf(buyers, Number(ref.block));
  return k1k2FromStats(buyers, stats, unknown, { path: 'asof', source: 'as_of_close_log' });
}
