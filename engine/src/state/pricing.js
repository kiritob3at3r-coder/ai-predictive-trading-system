/**
 * OWNER_RULES 6.12 — PRICE AND MARKET CAP COME ONLY FROM VENUES WITH FEE <= 10%.
 * (owner ruling 2, 2026-09-24; task AQ)
 *
 * THE DEFECT THIS FIXES, VERIFIED by the lead before this file existed: **no fee was consulted
 * anywhere in the pricing path.** `TokenState.applySwap` set `price_usd` — and therefore
 * `mcap_usd = price x supply` — from whatever swap arrived, and neither `source/quotes.js` nor
 * `engine.js` ever read `pools.fee`. Measured over 712 tokens priced in ~15 minutes: 44.1 %
 * priced from a fee <= 10 % pool, **4.2 % from a fee > 10 % pool**, 5.8 % from a curve swap and
 * 45.9 % from a pool or fee that was never looked up at all.
 *
 * OWNER_RULES 6.10 settles that those fees are REAL and correctly decoded, not a decoding bug:
 * Muse Firm's four pools carry 990001, 887333, 810000, 808670 — 99.0001 %, 88.73 %, 81.00 %,
 * 80.87 % — with the dynamic-fee bit clear and the `Initialize` words decoding to exactly those
 * integers. OWNER_RULES 6.3 already blocks TRADING on them; 6.12 says they must not set a
 * displayed price either, because a pool charging 81–99 % does not produce a price anyone could
 * transact at.
 *
 * UNITS. `pools.fee` is in HUNDREDTHS OF A BIP: 1e6 == 100 %. So the 10 % ceiling is 100000,
 * and a v3 pool's familiar 3000 is 0.3 %. The field is a uint24 on both v3 and v4.
 *
 * `0x800000` (8388608) IS THE DYNAMIC-FEE FLAG, NOT A FEE (OWNER_RULES 6.3). It does not fit in
 * the fee's own value space — every real fee is <= 1e6 — and bit 23 being set means "this pool's
 * hook decides the rate at swap time". This file therefore treats a dynamic-fee pool as
 * **UNKNOWN**. It does not measure the realised rate from swaps; nothing here establishes an
 * actual rate for such a pool, so nothing here may call it <= 10 %.
 *
 * THE RULE, and it is fail-closed: a swap may set the price if
 *   (a) it is a CURVE swap (`raw_swaps.venue === 'curve'`) — the launchpad curve is not in
 *       `pools` at all (OWNER_RULES 6.9: 0 curve rows in 1,609,456), so it has no `fee` to read
 *       and its cost is the curve's own, not a pool fee; or
 *   (b) its pool document resolved AND carries a KNOWN fee <= 100000.
 * Anything else — no pool id, a pool id that was never looked up, a pool with no document, a
 * pool whose `fee` is absent, a dynamic-fee pool, a fee above the ceiling — is REFUSED.
 * **UNKNOWN IS NOT <= 10 %** (OWNER_RULES 6.7a: unknown is explicit, never a fabricated zero),
 * and a token with no usable swap carries `price_usd === null` and `mcap_usd === null`.
 *
 * `pool === undefined` means "not looked up" and `pool === null` means "looked up, absent" —
 * `PoolCache` already draws that distinction and both refuse, so a caller that FORGETS to pass
 * the pool document cannot accidentally price a swap.
 */

/** hundredths of a bip; 1e6 == 100 %. OWNER_RULES 6.12's ceiling is 10 %. */
export const FEE_ONE = 1000000;
export const MAX_PRICING_FEE = 100000;

/** v4's dynamic-fee marker (OWNER_RULES 6.3). A flag, never a rate. */
export const DYNAMIC_FEE_FLAG = 0x800000;       // 8388608

/** `fee` is a uint24 on v3 and v4; anything wider is not a fee we can read. */
export const FEE_MAX_UINT24 = 0xffffff;         // 16777215

export const PRICE_REFUSAL = {
  not_priced: 'not_priced',                     // the swap carries no usable quote_usd at all
  no_pool_field: 'no_pool_field',               // non-curve swap with no `pool`
  pool_not_looked_up: 'pool_not_looked_up',     // caller passed nothing — fail closed
  no_pool_doc: 'no_pool_doc',                   // looked up, absent from `pools`
  fee_absent: 'fee_absent',                     // pool document carries no `fee`
  fee_dynamic: 'fee_dynamic',                   // 0x800000 set: a flag, not a rate
  fee_not_a_uint24: 'fee_not_a_uint24',         // unparseable / out of the field's range
  fee_above_max: 'fee_above_max',               // KNOWN and > 10 % — 6.12's refusal
};

/** The four buckets the before/after table is reported in. */
export const PRICE_CLASS = {
  curve: 'curve',
  fee_ok: 'fee_le_10',
  fee_high: 'fee_gt_10',
  unknown: 'unknown',
};

/**
 * The pool's fee as an integer, or UNKNOWN with the reason.
 * BSON Longs arrive through `toNumber()` upstream; a Long that reached here is converted the
 * same way and never through `.low` (OWNER_RULES 6.4).
 */
export function feeOf(pool) {
  if (pool === undefined) return { fee: null, known: false, why: PRICE_REFUSAL.pool_not_looked_up };
  if (pool === null) return { fee: null, known: false, why: PRICE_REFUSAL.no_pool_doc };
  const raw = pool.fee;
  if (raw === null || raw === undefined) return { fee: null, known: false, why: PRICE_REFUSAL.fee_absent };
  let n;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'bigint') n = raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : NaN;
  else if (raw && typeof raw.toNumber === 'function') { try { n = raw.toNumber(); } catch { n = NaN; } }
  else n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > FEE_MAX_UINT24) {
    return { fee: null, known: false, why: PRICE_REFUSAL.fee_not_a_uint24 };
  }
  // Checked AFTER the uint24 range test so the bitwise AND can never see a value that would
  // wrap through int32 coercion.
  if ((n & DYNAMIC_FEE_FLAG) !== 0) return { fee: null, known: false, why: PRICE_REFUSAL.fee_dynamic };
  return { fee: n, known: true, why: null };
}

/**
 * May this swap set the token's price and market cap?
 *
 * @param row   the `raw_swaps` document (enriched or resolved from its pool)
 * @param pool  the `pools` document for `row.pool`; `null` = looked up and absent,
 *              `undefined` = not looked up. Both REFUSE.
 * @returns {{usable:boolean, source:string|null, klass:string, fee:number|null, why:string|null}}
 */
export function pricingVerdict(row, pool) {
  if (row && row.venue === 'curve') {
    return { usable: true, source: 'curve', klass: PRICE_CLASS.curve, fee: null, why: null };
  }
  if (!row || !row.pool) {
    return { usable: false, source: null, klass: PRICE_CLASS.unknown, fee: null, why: PRICE_REFUSAL.no_pool_field };
  }
  const f = feeOf(pool);
  if (!f.known) {
    return { usable: false, source: null, klass: PRICE_CLASS.unknown, fee: null, why: f.why };
  }
  if (f.fee > MAX_PRICING_FEE) {
    return { usable: false, source: null, klass: PRICE_CLASS.fee_high, fee: f.fee, why: PRICE_REFUSAL.fee_above_max };
  }
  return { usable: true, source: 'pool_fee_le_10', klass: PRICE_CLASS.fee_ok, fee: f.fee, why: null };
}

/**
 * Human-readable, for the feed line and the status report.
 * The dynamic-fee FLAG is never rendered as a rate: printing `0x800000` as "838.8608 %" would
 * be inventing a number out of a bit that is not one (OWNER_RULES 6.3).
 */
export function feePct(fee) {
  if (fee === null || fee === undefined) return 'unknown';
  const n = Number(fee);
  if (!Number.isFinite(n)) return 'unknown';
  if (Number.isInteger(n) && n >= 0 && n <= FEE_MAX_UINT24 && (n & DYNAMIC_FEE_FLAG) !== 0) return 'dynamic (unknown rate)';
  return (100 * n / FEE_ONE).toFixed(4).replace(/\.?0+$/, '') + '%';
}
