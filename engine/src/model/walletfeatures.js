/**
 * K1 / K2 — the two WALLET features v2.1 needs and the shipped v2 does not have.  (task AA §1)
 *
 *   wallet_good_buyers        K1  how many of this token's PRE-REFERENCE buyers had, at the
 *                                 reference block, >= 10 prior CLOSED positions AND a prior hit
 *                                 rate >= 0.5.
 *   wallet_hit_rate_first10   K2  the mean prior hit rate of the FIRST 10 pre-reference buyers,
 *                                 averaged over those of the ten that have at least one prior
 *                                 closed position. **null when none of them has one** — unknown,
 *                                 never a zero standing in for "we could not look".
 *
 * BLOCK-BOUNDED, EXACTLY AS IN TRAINING (OWNER_RULES 6.5, task K, analysis/extract4-wallets.mjs):
 *
 *     a prior position counts  iff  status == 'closed'  AND  last_block_folded <= ref_block
 *
 * and a hit is `realized_pnl_usd > 0`. There is no timestamp comparison anywhere in the rule.
 * A position that was closed and later re-bought carries a `last_block_folded` in the future and
 * is therefore DROPPED: the reconstruction under-counts and can never see past the reference
 * block, which is the direction an honest as-of reconstruction has to err in.
 *
 * `wallet_scores` IS NEVER READ. It is the whole-history snapshot the corrected audit excluded —
 * it carries one number per wallet computed over all time, so reading it at a reference block
 * imports the future. test/wallet-features.test.js fails the build if this file, or the forecast
 * path that calls it, touches that collection.
 *
 * PRE-REFERENCE BUYERS, IN FIRST-BUY ORDER. `st.buyers` is a Map keyed by wallet in the order the
 * wallets first bought (entries are inserted on a wallet's first buy, and swaps are folded in
 * chain order), so Map order IS first-buy order. It is re-sorted by `first_buy_block` with a
 * stable sort so that order survives, and every buyer whose first buy is after the reference
 * block is dropped.
 *
 * WHY A COUNT AND NOT A SAMPLE. Each wallet's k and h are read with one grouped aggregation over
 * `wallet_positions`, not with a capped `find`: a `find` with a limit would silently truncate a
 * busy wallet's history and turn "1,200 prior positions, 55 % hits" into whatever the first 300
 * rows happened to say. A truncated count is a wrong feature, and a wrong feature is worse than
 * an absent one, because it still produces a number.
 */
import { toNum } from '../util/num.js';

/** How many wallets go into one $in. Keeps the query plan on wallet_1_status_1. */
export const WALLET_CHUNK = 120;

/**
 * The pre-reference buyers of `st`, in first-buy order.
 * @returns {string[]} wallet addresses, oldest first buy first
 */
export function preRefBuyers(st, refBlock) {
  const out = [];
  for (const [w, b] of st.buyers) {
    const fb = toNum(b.first_buy_block);
    if (fb === null || !Number.isFinite(fb)) continue;   // an unknown first buy is not "before"
    if (fb > refBlock) continue;
    out.push({ w, fb });
  }
  // Array.prototype.sort is stable, so equal blocks keep Map (= first-buy) order.
  out.sort((a, b) => a.fb - b.fb);
  return out.map((r) => r.w);
}

/**
 * Prior closed-position counts for a set of wallets, as of `asOf.block`.
 * @returns {Map<string, {k:number, h:number}>} k = prior closed positions, h = of those, hits
 */
export async function priorClosedStats(reader, wallets, asOf) {
  const out = new Map();
  if (!wallets.length) return out;
  for (let i = 0; i < wallets.length; i += WALLET_CHUNK) {
    const chunk = wallets.slice(i, i + WALLET_CHUNK);
    const rows = await reader.aggregateBounded('wallet_positions',
      // status and the block gate are the RULE; `bounded()` adds the collection's own as-of
      // bound on top of it. A position cannot close before it opens, so the two agree.
      { wallet: { $in: chunk }, status: 'closed', last_block_folded: { $lte: asOf.block } },
      [{ $group: {
        _id: '$wallet',
        k: { $sum: 1 },
        h: { $sum: { $cond: [{ $gt: ['$realized_pnl_usd', 0] }, 1, 0] } },
      } }],
      asOf);
    for (const r of rows) {
      const k = toNum(r.k) ?? 0;
      const h = toNum(r.h) ?? 0;
      if (k > 0) out.set(r._id, { k, h });
    }
  }
  return out;
}

/**
 * K1 and K2 for one token, as of one point in the chain.
 *
 * @returns {{wallet_good_buyers:number|null, wallet_hit_rate_first10:number|null,
 *            n_prefix:number, n_first10:number, n_first10_with_history:number,
 *            source:string, reason:string|null}}
 *
 * Both values are **null when they could not be measured**. The forecast path treats a null
 * required feature as NO FORECAST (src/forecast.js); nothing here imputes anything.
 */
/**
 * K1 AND K2 FROM A SET OF PER-WALLET STATS — THE ONE PLACE THE RULE LIVES.
 *
 * Both the full computation (`walletFeatures`, one aggregation per 120 buyers per forecast)
 * and the record (`walletFeaturesFromRecord`, a binary search per buyer, task AH §11) end up
 * holding the same thing: `k` and `h` per buyer, as of the reference block. From there the
 * feature definitions are arithmetic, and that arithmetic is written ONCE, here, so the fast
 * path cannot quietly drift from the audited one. `test/wallet-prior.test.js` asserts the two
 * agree on real wallets; this function is why that assertion is about the DATA and not about
 * two copies of a formula.
 *
 * @param buyers   pre-reference buyers, in first-buy order
 * @param stats    Map<wallet, {k, h}> — absent means a MEASURED zero prior closed positions
 * @param unknown  Set<wallet> the source refuses to answer for. Not the same as absent: absent
 *                 is "we looked and there are none", unknown is "we could not look". A single
 *                 unknown buyer makes K1 unknown, because K1 is a count over ALL buyers and a
 *                 count that skipped one is not a smaller count, it is a wrong one.
 */
export function k1k2FromStats(buyers, stats, unknown, extra = {}) {
  const none = (reason) => ({
    wallet_good_buyers: null, wallet_hit_rate_first10: null,
    n_prefix: buyers.length, n_first10: Math.min(10, buyers.length), n_first10_with_history: 0,
    source: 'wallet_positions', reason, ...extra,
  });
  const unk = unknown || EMPTY_SET;

  let good = 0;
  for (const w of buyers) {
    if (unk.has(w)) return none(`prior history unknown for ${unk.size} of ${buyers.length} buyers`);
    const s = stats.get(w);
    if (!s) continue;                       // no prior closed position -> not a good buyer
    if (s.k >= 10 && s.h / s.k >= 0.5) good++;
  }

  const first10 = buyers.slice(0, 10);
  let sum = 0, n = 0;
  for (const w of first10) {
    const s = stats.get(w);
    if (!s || !(s.k > 0)) continue;
    sum += s.h / s.k; n++;
  }
  const hit10 = n > 0 ? sum / n : null;

  // OWNER_RULES 6.7 — every feature declares a valid range and extraction FAILS LOUDLY outside
  // it. This is the rule that would have caught `w_hit10 = -388.17` at extraction instead of
  // after v2.1 had been fitted on it.
  assertRange('wallet_good_buyers', good, 0, buyers.length);
  if (hit10 !== null) assertRange('wallet_hit_rate_first10', hit10, 0, 1);

  return {
    wallet_good_buyers: good,
    wallet_hit_rate_first10: hit10,
    n_prefix: buyers.length,
    n_first10: first10.length,
    n_first10_with_history: n,
    source: 'wallet_positions',
    reason: n > 0 ? null : 'none of the first ten buyers has a prior closed position',
    ...extra,
  };
}

const EMPTY_SET = new Set();

/** A feature outside its declared range is a fault, not a number. OWNER_RULES 6.7. */
export function assertRange(id, v, lo, hi) {
  if (!Number.isFinite(v) || v < lo || v > hi) {
    throw new RangeError(`${id} = ${v} is outside its declared range [${lo}, ${hi}]`);
  }
  return v;
}

/**
 * K1 and K2 for one token, as of one point in the chain — THE FULL COMPUTATION.
 *
 * @returns {{wallet_good_buyers:number|null, wallet_hit_rate_first10:number|null,
 *            n_prefix:number, n_first10:number, n_first10_with_history:number,
 *            source:string, reason:string|null}}
 *
 * Both values are **null when they could not be measured**. The forecast path treats a null
 * required feature as NO FORECAST (src/forecast.js); nothing here imputes anything.
 */
export async function walletFeatures(st, { reader }, asOf) {
  const ref = asOf && Number.isFinite(asOf.block) ? asOf.block : null;
  const none = (reason) => ({
    wallet_good_buyers: null, wallet_hit_rate_first10: null,
    n_prefix: 0, n_first10: 0, n_first10_with_history: 0,
    source: 'wallet_positions', reason,
  });
  if (ref === null) return none('no as-of block');
  if (!reader || typeof reader.aggregateBounded !== 'function') return none('no indexer reader');

  const buyers = preRefBuyers(st, ref);
  // No pre-reference buyer at all is a MEASURED zero for K1 (nobody bought, so nobody good
  // bought) and an UNKNOWN for K2 (there is no first-ten to average). Training says the same:
  // `w_good_buyers` is 0 and `w_hit10` is null on a moment with an empty buyer prefix.
  if (!buyers.length) {
    return { wallet_good_buyers: 0, wallet_hit_rate_first10: null,
      n_prefix: 0, n_first10: 0, n_first10_with_history: 0,
      source: 'wallet_positions', reason: 'no pre-reference buyer' };
  }

  const stats = await priorClosedStats(reader, buyers, asOf);
  return k1k2FromStats(buyers, stats, EMPTY_SET, { path: 'full' });
}

/**
 * K1 and K2 for one token, as of one point in the chain — FROM THE RECORD (task AH §11).
 *
 * Identical inputs, identical arithmetic (`k1k2FromStats`), identical output shape. The only
 * difference is where `k` and `h` come from: a binary search over each wallet's block-stamped
 * close history instead of an aggregation over `wallet_positions`. A wallet the record refuses
 * to answer for is UNKNOWN and takes the whole feature with it — it is never quietly treated
 * as a wallet with no history, because those are different facts.
 *
 * Synchronous on purpose: there is no I/O on this path, which is the entire point.
 */
export function walletFeaturesFromRecord(st, prior, asOf) {
  const ref = asOf && Number.isFinite(asOf.block) ? asOf.block : null;
  const none = (reason) => ({
    wallet_good_buyers: null, wallet_hit_rate_first10: null,
    n_prefix: 0, n_first10: 0, n_first10_with_history: 0,
    source: 'wallet_positions', reason, path: 'record',
  });
  if (ref === null) return none('no as-of block');
  if (!prior || !prior.available) return none('wallet prior record is not built');

  const buyers = preRefBuyers(st, ref);
  if (!buyers.length) {
    return { wallet_good_buyers: 0, wallet_hit_rate_first10: null,
      n_prefix: 0, n_first10: 0, n_first10_with_history: 0,
      source: 'wallet_positions', reason: 'no pre-reference buyer', path: 'record' };
  }

  const { stats, unknown } = prior.statsAsOf(buyers, asOf);
  return k1k2FromStats(buyers, stats, unknown, { path: 'record' });
}
