/**
 * THE QUOTE-ASSET SET, and resolving a swap from its pool (task S §1a).
 *
 * WHY THIS EXISTS. `rh-enrich` writes `token`, `direction`, `token_amount_raw` and `quote_usd`
 * onto a `raw_swaps` row some time AFTER the row is ingested. Measured on the server
 * (2026-09-23, 1,200 blocks below `ingest_state.rh-ingest.last_block`, 4,471 rows):
 * **703 rows (15.7 %) carry `token: null`**, **703 of 703 carry a `pool`**, and **0 of 703
 * carry an `enrich_seq`** — so they are not merely unresolved, they are invisible to the
 * engine's `enrich_seq` tail until the enricher gets to them. The enricher ran 184 blocks /
 * 19 s behind ingest at that instant, and that lag is the market cap's age.
 *
 * WHAT IS READ, NEVER ASSUMED (OWNER_RULES 6.1, 6.2):
 *  - the SET of known quote assets, at runtime, from `quote_registry._id` UNION
 *    `pools.distinct('quote_asset')`. **The 36 addresses are never hardcoded.** Verified on the
 *    server: both sources return exactly the same 36 addresses, zero either way.
 *  - each quote asset's `decimals`, `feed_decimals`, `last_answer` and `ui_multiplier_raw`,
 *    from `quote_registry` — the same feed `rh-enrich` itself prices with.
 *
 * THE RULE FOR PICKING THE TOKEN SIDE. `pools.quote_asset` / `quote_side` are null on 86 % of
 * pools (1,371,143 of 1,595,528 measured), so they cannot be read per pool. The set is used
 * instead, and the token is the OTHER side:
 *  - exactly one side in the set  → that side is the quote, the other is the token
 *  - NEITHER side in the set      → **unknown. Skipped, never guessed.**
 *  - BOTH sides in the set        → **unknown. Skipped, never guessed.** `pools.quote_side` is
 *    present on some of these and DISAGREES with the enricher — measured: on 172 rows of a
 *    1,200-row sample (SPY/USDG and WETH/USDG pools) the pool doc named SPY/WETH as the quote
 *    while `rh-enrich` named USDG. Trusting it produced 172 wrong tokens; treating both-quote
 *    pools as unknown produced 0. These pairs are two quote assets trading against each other,
 *    and OWNER_RULES 2.2 excludes both sides from the list anyway.
 *
 * CROSS-CHECK (REPORTING_RULES 5), on the server, 1,200 already-enriched rows in the 900 blocks
 * below the tip: this resolver reproduced `rh-enrich` on **908 rows** with **0** token
 * mismatches, **0** direction mismatches, **0** `token_amount_raw` mismatches and a maximum
 * `quote_usd` relative error of **2.0e-14** — when `ui_multiplier_raw` is applied. Without that
 * multiplier every stock-token-quoted row (SPY, META, NVDA, QQQ, TSM, AAPL, MSFT) is wrong by
 * up to 1.7e-3, so it is applied. The remaining rows were 229 both-quote (unknown) and 63 with
 * no `pools` document (curve venue) — reported as unknown, not resolved.
 */

/** Amounts are exact integers on the wire; BigInt keeps them exact through the sign work. */
const big = (v) => (typeof v === 'bigint' ? v : BigInt(String(v)));
const absB = (b) => (b < 0n ? -b : b);

export class QuoteAssets {
  constructor() {
    this.set = new Set();
    this.byId = new Map();      // address -> registry doc
    this.loaded_ts = 0;
    this.stats = { registry: 0, pools: 0, union: 0, only_in_pools: 0, only_in_registry: 0 };
  }

  get size() { return this.set.size; }
  has(addr) { return typeof addr === 'string' && this.set.has(addr); }

  /**
   * Read the set at runtime. `withPools` also runs `pools.distinct('quote_asset')` (measured:
   * 2.9 s) — done once at start-up as the independent cross-check, and skipped on the periodic
   * refresh, which only needs the registry's fresh `last_answer`.
   */
  async load(db, { withPools = false } = {}) {
    const reg = await db.collection('quote_registry').find({}).toArray();
    const regIds = new Set();
    this.byId.clear();
    for (const r of reg) {
      if (r.active === false) continue;
      regIds.add(r._id);
      this.byId.set(r._id, r);
    }
    let poolIds = null;
    if (withPools) {
      poolIds = new Set(await db.collection('pools').distinct('quote_asset', { quote_asset: { $ne: null } }));
    }
    const union = new Set(regIds);
    if (poolIds) for (const a of poolIds) union.add(a);
    this.set = union;
    this.loaded_ts = Date.now() / 1000;
    this.stats = {
      registry: regIds.size,
      pools: poolIds ? poolIds.size : this.stats.pools,
      union: union.size,
      only_in_pools: poolIds ? [...poolIds].filter((a) => !regIds.has(a)).length : this.stats.only_in_pools,
      only_in_registry: poolIds ? [...regIds].filter((a) => !poolIds.has(a)).length : this.stats.only_in_registry,
    };
    return this.stats;
  }

  /**
   * USD value of `rawAmount` of one quote asset, from the registry's own Chainlink answer.
   * null when the asset is not in the registry or the answer is missing — never a default,
   * never a fallback asset (OWNER_RULES 6.2).
   */
  usdOf(asset, rawAmount) {
    const q = this.byId.get(asset);
    if (!q) return null;
    const dec = Number(q.decimals), fdec = Number(q.feed_decimals);
    const ans = q.last_answer === null || q.last_answer === undefined ? null : Number(String(q.last_answer));
    if (!Number.isFinite(dec) || !Number.isFinite(fdec) || !Number.isFinite(ans)) return null;
    const amt = Number(absB(big(rawAmount))) / 10 ** dec;
    // `ui_multiplier_raw` is an 18-decimal fixed-point factor the enricher applies to stock
    // tokens. Verified: applying it matches rh-enrich to 2.0e-14; omitting it is wrong on
    // every SPY/META/NVDA/QQQ/TSM/AAPL/MSFT-quoted row.
    const mul = q.ui_multiplier_raw ? Number(String(q.ui_multiplier_raw)) / 1e18 : 1;
    const usd = amt * (ans / 10 ** fdec) * mul;
    return Number.isFinite(usd) ? usd : null;
  }
}

/** Bounded cache of `pools` documents, keyed by pool id. A cache, never a ban list. */
export class PoolCache {
  constructor(max = 20000) { this.max = max; this.m = new Map(); this.stats = { hits: 0, misses: 0, absent: 0 }; }
  get(id) {
    if (!this.m.has(id)) { this.stats.misses++; return undefined; }
    this.stats.hits++;
    return this.m.get(id);          // may be null: "looked up, no such pool document"
  }
  set(id, doc) {
    if (doc === null) this.stats.absent++;
    this.m.set(id, doc);
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value);
  }
  /** The ids in `ids` that are not cached yet. */
  missing(ids) { return ids.filter((id) => id && !this.m.has(id)); }
}

export const RESOLVE_UNKNOWN = {
  no_pool_field: 'no_pool_field',
  no_pool_doc: 'no_pool_doc',
  no_sides: 'no_sides',
  neither_side_is_quote: 'neither_side_is_quote',
  both_sides_are_quote: 'both_sides_are_quote',
  no_amounts: 'no_amounts',
  no_quote_price: 'no_quote_price',
};

/**
 * Resolve one pre-enrichment `raw_swaps` row from its pool.
 *
 * @returns {{ok:true, row:object} | {ok:false, why:string}}
 * `row` is a SHALLOW COPY carrying the resolved fields, so the stored document is untouched and
 * the read stays read-only. `quote_usd` is computed the same way `rh-enrich` computes it, and
 * `resolved_from_pool: true` marks every row that came this way so nothing downstream can
 * mistake it for an enriched row.
 */
export function resolveSwapFromPool(row, pool, quotes) {
  if (!row.pool) return { ok: false, why: RESOLVE_UNKNOWN.no_pool_field };
  if (!pool) return { ok: false, why: RESOLVE_UNKNOWN.no_pool_doc };
  const t0 = pool.token0, t1 = pool.token1;
  if (typeof t0 !== 'string' || typeof t1 !== 'string') return { ok: false, why: RESOLVE_UNKNOWN.no_sides };
  const q0 = quotes.has(t0), q1 = quotes.has(t1);
  if (q0 && q1) return { ok: false, why: RESOLVE_UNKNOWN.both_sides_are_quote };
  if (!q0 && !q1) return { ok: false, why: RESOLVE_UNKNOWN.neither_side_is_quote };
  const qi = q0 ? 0 : 1;
  const quote = qi === 0 ? t0 : t1;
  const token = qi === 0 ? t1 : t0;
  const a0 = row.amount0_raw, a1 = row.amount1_raw;
  if (a0 === null || a0 === undefined || a1 === null || a1 === undefined) {
    return { ok: false, why: RESOLVE_UNKNOWN.no_amounts };
  }
  let qAmt, tAmt;
  try {
    qAmt = qi === 0 ? big(a0) : big(a1);
    tAmt = qi === 0 ? big(a1) : big(a0);
  } catch { return { ok: false, why: RESOLVE_UNKNOWN.no_amounts }; }
  // Signs are the POOL's: a positive quote amount is quote flowing in, i.e. the taker bought
  // the token. Verified against rh-enrich's own `direction` on 908 rows: 0 mismatches.
  const direction = qAmt > 0n ? 'buy' : 'sell';
  const quote_amount_raw = absB(qAmt).toString();
  const token_amount_raw = absB(tAmt).toString();
  const quote_usd = quotes.usdOf(quote, quote_amount_raw);
  if (quote_usd === null) return { ok: false, why: RESOLVE_UNKNOWN.no_quote_price };
  const q = quotes.byId.get(quote);
  return {
    ok: true,
    row: {
      ...row,
      token,
      direction,
      token_amount_raw,
      quote_asset: quote,
      quote_amount_raw,
      quote_decimals: q ? Number(q.decimals) : null,
      quote_usd,
      quote_unknown: false,
      /* TASK AM — THE POOL'S SIDES TRAVEL WITH THE ROW.  (OWNER_RULES 3.17.3)
       *
       * This function knew `t0`/`t1` and did not copy them, so a pre-enriched row reached
       * `TokenState.applySwap` with `quote_asset` set from the pool and `token0` still whatever
       * the unenriched document held — which is nothing. `poolDepthUsd` then read
       * `quote_asset === token0` as FALSE on every such row and took the token1 branch:
       *
       *     reserve = L * S / 2^96      instead of      L * 2^96 / S
       *
       * i.e. the depth multiplied by (S / 2^96)^2, the price squared. VERIFIED on SLOP
       * (0xc1ab…caba) at block 71097846, whose row says `quote_asset === token0 === 0x00…0`:
       * the correct branch gives $15,325 (ln 9.6373, the training median is 9.71) and the engine
       * served ln 26.3431 — a "pool depth" of $2.76e11. `log_pool_depth_usd` carries w = -0.235
       * on a sd of 1.213, so that is -3.45 on the linear predictor, and it is what put
       * **49.45 % of live 0–60 s forecasts at a calibrated p_target of exactly 0** against 4.54 %
       * in the population the band was qualified on (status/AM-lift.md §2).
       *
       * It hid because the pre-enrichment tail runs AHEAD of `rh-enrich` (task S §1a), so the
       * newest rows in `TokenState.swaps` — the ones `poolDepthUsd` walks back to first — are
       * exactly the pre-enriched ones, and the enriched copy that arrives later is dropped as a
       * duplicate by `_id`. The value stayed inside its declared range [-50, 50], so
       * OWNER_RULES 6.7's assertion had nothing to fire on.
       *
       * The sides are the POOL's, fixed at creation, and this is the same document `rh-enrich`
       * copies them from. Cross-checked on 3,000 recent enriched rows: `raw_swaps.token0/token1`
       * equals `pools.token0/token1` on 3,000, differs on 0. */
      token0: t0,
      token1: t1,
      resolved_from_pool: true,
    },
  };
}
