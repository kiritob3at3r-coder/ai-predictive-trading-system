/**
 * THE FOLD. One token's swap history, in `(block, log_index)` order, with every prefix the
 * feature functions need.  (OWNER_RULES 1.13.2, 6.5)
 *
 * This is the object BOTH the live serving path and the training extraction compute features
 * from. There is no second one. `src/features/inputs.js` reads nothing else, and every feature
 * is a pure function of `(fold, ref)`.
 *
 * ── WHAT IT FIXES, EACH ONE MEASURED BY TASK BF ───────────────────────────────────────────
 *
 * 1. ORDER. Rows are INSERTED at their ordered position, never appended in arrival order, so
 *    the fold's answer at a reference point is a function of the SET of swaps it holds and not
 *    of the order they arrived in. Live, `enrich_seq` really does deliver rows out of block
 *    order; in training they are read in block order. Absorbing that here is what makes the two
 *    sides agree by construction instead of by discipline. (BF §BF.4a: `momentum_ln` mismatched
 *    on 2,005 of 5,463.)
 *
 * 2. NO TRUNCATION. `TokenState.swaps` keeps the last 600 swaps (`state/tokens.js:217`); the
 *    training extraction walked the whole history. BF measured the buffer saturated on 695 of
 *    5,631 moments and `log_pool_depth_usd` disagreeing on 809 of 3,937, max |Δln| = 10.89 — a
 *    depth out by a factor of ~53,700. This fold does not drop rows. It carries a DECLARED
 *    ceiling instead (`maxSwaps`), and a token that crosses it makes every feature UNKNOWN
 *    rather than quietly answering from a window (6.7a). A silent cap is a wrong number; a
 *    declared refusal is a fact the model can be told about.
 *
 * 3. NO `ts` ANYWHERE. Every window, gate and prefix here is counted in blocks. `ts` is carried
 *    only because `token_age_s` is a duration and has to be expressed in seconds — and no row
 *    is ever SELECTED by it.
 *
 * 4. AS-OF, AT ANY REFERENCE POINT AT OR BELOW THE FOLD'S TIP. The LP fold gate (3.17.5) makes
 *    the engine publish a forecast about block `b` a second or two after `b`, by which time it
 *    has folded past `b`. Prefixes and binary search — not running scalars — are what let the
 *    fold answer for `b` after that. `ref_price_usd` and `mcap_usd` are answered the same way,
 *    which is BF §BF.4f: on 2,160 of 5,631 forecasts (38.36%) the published price was a swap
 *    STRICTLY AFTER the anchor, median 16 blocks, max 39,905, and `mcap_usd` is the trader's own
 *    entry gate.
 *
 * ── COST ──────────────────────────────────────────────────────────────────────────────────
 * An append is O(1) amortised. A LATE row (one that sorts before the tip) costs O(n - i) to
 * re-run the prefixes from its insertion point. Late rows are counted (`stats.late`), so the
 * cost is observable rather than assumed.
 */
import { cmpOrder } from './ordering.js';

/** Declared ceiling on one token's fold. Crossing it makes the features UNKNOWN, never capped. */
export const MAX_SWAPS_DEFAULT = Number(process.env.APTS_FOLD_MAX_SWAPS || 200000);

/** 2^96, for the v3/v4 virtual-reserve arithmetic. */
const Q96 = 2 ** 96;

export class FoldOverflowError extends Error {
  constructor(msg) { super(msg); this.name = 'FoldOverflowError'; this.code = 'APTS_FOLD_OVERFLOW'; }
}

/** `raw` -> float token units, exactly as `analysis/AB-v22/r2-tokenpass.mjs rawToWhole` did. */
export function rawToWhole(raw, decimals) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim(); let neg = false;
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  if (!/^\d+$/.test(s)) return null;
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 36) return null;
  s = s.replace(/^0+(?=\d)/, '');
  let v;
  if (d === 0) v = Number(s);
  else {
    const pad = s.padStart(d + 1, '0');
    v = Number(`${pad.slice(0, pad.length - d)}.${pad.slice(pad.length - d)}`);
  }
  if (!Number.isFinite(v)) return null;
  return neg ? -v : v;
}

function num(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * ONE NORMALISATION of a `raw_swaps` document. Both sides call this and nothing else.
 *
 * THE THREE PLACES THE OLD TWO IMPLEMENTATIONS DISAGREED, and the rule adopted here:
 *
 *  - WHICH WALLET. `TokenState.applySwap` used `attributed_wallet || initiator`;
 *    `r2-tokenpass.mjs` used `attributed_wallet` alone. **`attributed_wallet` alone**, because
 *    `initiator` is frequently a router or the launchpad contract and attributing a buy to it
 *    would put a contract in the buyer set. A row with no `attributed_wallet` has an UNKNOWN
 *    buyer: it still counts as a swap and still carries USD, and it is attributed to nobody.
 *
 *  - SIGNED OR ABSOLUTE TOKEN AMOUNT. `applySwap` computed `usd / tokens` (signed);
 *    `r2` computed `q / Math.abs(whole)`. **Absolute**, because a price is positive. BF's census
 *    found negatives only on rows that are unpriced anyway (`buy` 9,917 all positive, `sell`
 *    9,019 all positive, negatives only on 961 unpriced rows over 20,000 recent rows), so this
 *    changes no value measured so far — it removes the possibility.
 *
 *  - WHAT COUNTS AS PRICED. **`quote_usd` a finite number > 0, `quote_unknown !== true`, and a
 *    readable non-zero token amount.** `applySwap` accepted `usd` of 0 and a signed price;
 *    `r2` required `q > 0`. The stricter rule is the one v2.2 and BC were trained under.
 *
 *  - DECIMALS ARE READ, NEVER ASSUMED (REPORTING_RULES 2). `token_decimals` on the row when it
 *    is present, else the token's own `decimals`. On this chain `raw_swaps.token_decimals` is
 *    NULL on v4 rows, so the token-level read is load-bearing, and when BOTH are unknown the
 *    swap is UNPRICED rather than priced at an assumed 18.
 *
 * @param doc   a `raw_swaps` document
 * @param opts  `{ decimals, priceUsable }` — `priceUsable` is OWNER_RULES 6.12's verdict for
 *              this row (curve, or a pool with a KNOWN fee <= 10%), computed by the caller from
 *              the `pools` document because the fold does not read the database.
 */
export function normaliseSwap(doc, { decimals = null, priceUsable = false } = {}) {
  const block = num(doc.block);
  const ts = num(doc.ts);
  const log_index = num(doc.log_index) ?? 0;
  const dec = num(doc.token_decimals) ?? (decimals === null ? null : num(decimals));
  const whole = dec === null ? null : rawToWhole(doc.token_amount_raw, dec);
  const abs = whole === null ? null : Math.abs(whole);
  const usd = typeof doc.quote_usd === 'number' && Number.isFinite(doc.quote_usd) ? doc.quote_usd : null;
  const priced = usd !== null && usd > 0 && doc.quote_unknown !== true && abs !== null && abs > 0;
  const price = priced ? usd / abs : null;
  const w = doc.attributed_wallet;
  return {
    id: doc._id ?? null,
    block, ts, log_index,
    side: doc.direction === 'buy' ? 'buy' : 'sell',
    wallet: typeof w === 'string' && w ? w.toLowerCase() : null,
    usd, tokens: abs, priced,
    price: priced && Number.isFinite(price) && price > 0 ? price : null,
    price_usable: priceUsable === true,
    venue: doc.venue ?? null,
    pool: doc.pool ?? null,
    liquidity: doc.liquidity ?? null,
    sqrt_price_x96: doc.sqrt_price_x96 ?? null,
    quote_amount_raw: doc.quote_amount_raw ?? null,
    quote_asset: doc.quote_asset ?? null,
    token0: doc.token0 ?? null,
    tx: doc.tx_hash ?? null,
  };
}

/** Depth in USD off ONE row's own numbers. null — never zero — when the row cannot say. */
export function depthOfRow(r) {
  if (!r) return null;
  const L = r.liquidity, S = r.sqrt_price_x96, qa = r.quote_amount_raw;
  const q = typeof r.usd === 'number' ? r.usd : null;
  if (L === null || L === undefined || S === null || S === undefined) return null;
  if (q === null || !(q > 0) || qa === null || qa === undefined) return null;
  let Lb, Sb, qb;
  try { Lb = BigInt(String(L)); Sb = BigInt(String(S)); qb = BigInt(String(qa).replace('-', '')); } catch { return null; }
  if (Lb <= 0n || Sb <= 0n || qb <= 0n) return null;
  const quoteIsToken0 = r.quote_asset !== null && r.quote_asset !== undefined
    && r.token0 !== null && r.token0 !== undefined && r.quote_asset === r.token0;
  const Lf = Number(Lb), Sf = Number(Sb);
  const reserve = quoteIsToken0 ? (Lf * Q96) / Sf : (Lf * Sf) / Q96;
  const d = reserve * (q / Number(qb));
  return (Number.isFinite(d) && d > 0) ? d : null;
}

/** Does this row carry the four fields the depth is read from at all? */
function carriesDepth(r) {
  return r.liquidity !== null && r.liquidity !== undefined
    && r.sqrt_price_x96 !== null && r.sqrt_price_x96 !== undefined
    && typeof r.usd === 'number' && r.usd > 0
    && r.quote_amount_raw !== null && r.quote_amount_raw !== undefined;
}

export class FeatureFold {
  /**
   * @param token   the token address
   * @param opts.maxSwaps  declared ceiling; above it every feature is UNKNOWN
   */
  constructor(token, { maxSwaps = MAX_SWAPS_DEFAULT } = {}) {
    this.token = token;
    this.maxSwaps = maxSwaps;
    this.overflow = false;

    /** sorted rows, ascending `(block, log_index)` */
    this.rows = [];
    /** `_id` of every folded row, so the same swap cannot be folded twice */
    this.ids = new Set();

    /* prefix arrays, length rows.length + 1 for the sums and rows.length for the indexes */
    this.cBuy = [0];        // cumulative buy USD
    this.cSell = [0];       // cumulative sell USD
    this.cBuyDep = [0];     // cumulative buy USD attributed to the deployer
    this.cPriced = [0];     // cumulative count of priced rows
    this.lastPriced = [];   // i -> index of the newest priced row in [0, i], else -1
    this.lastUsable = [];   // i -> index of the newest priced AND 6.12-usable row in [0, i]
    this.lastDepth = [];    // i -> index of the newest row in [0, i] carrying the depth fields

    /** wallet -> {b, l} of its FIRST BUY, as a total order (never arrival order) */
    this.buyers = new Map();
    this._buyerList = null;   // lazily sorted [{w, b, l}], invalidated on change

    /** identity, set before folding; `dep_buy_share` is UNKNOWN when the deployer is not */
    this.deployer = null;
    this.deployerSetBeforeFirstPush = true;
    this.decimals = null;

    /* ── COMPLETENESS, DECLARED BY THE CALLER, BECAUSE THE FOLD CANNOT KNOW IT ──────────────
     * The live engine does NOT read a token's whole history. `backfillSwaps` reads from the
     * deploy second for a fresh launch but only `tip.ts - 240` for an activity-admitted one
     * (`engine.js`), while the training extraction walks the token's whole life. So a feature
     * that counts from genesis — `n_swaps`, `n_buyers`, `dep_buy_share` — was being computed
     * over 240 s live and over the whole history in training, and nothing said so.
     *
     * `completeFrom` is the lowest block at or above which the fold holds EVERY swap of this
     * token; `genesis` means it holds the token's first swap too. Features that need more than
     * the fold can stand behind return UNKNOWN (6.7a) instead of a number computed over a window
     * that happens to be whatever the backfill asked for. Both sides declare it the same way. */
    this.completeFrom = null;
    this.genesis = false;
    /* A read that was TRUNCATED leaves a hole, and a hole cannot be un-holed by folding more rows
     * on top of it. `revoked` makes that permanent until a caller explicitly claims completeness
     * again, so a later append cannot quietly restore a claim the data does not support. */
    this.revoked = false;

    this.stats = { pushed: 0, late: 0, dup: 0, no_wallet: 0, reprefix_rows: 0 };
  }

  get n() { return this.rows.length; }
  get tip() { return this.rows.length ? this.rows[this.rows.length - 1] : null; }

  /**
   * The deployer, for `dep_buy_share`. It MUST be set before the first row is folded: the
   * deployer's share of pre-reference buying is a prefix sum, and a prefix sum started late is a
   * wrong number that looks right. Setting it late is recorded and makes the feature UNKNOWN.
   */
  setDeployer(addr) {
    const a = typeof addr === 'string' && addr ? addr.toLowerCase() : null;
    if (this.rows.length && a !== this.deployer) this.deployerSetBeforeFirstPush = false;
    this.deployer = a;
    return this;
  }

  setDecimals(d) { const v = num(d); if (v !== null) this.decimals = v; return this; }

  /**
   * Declare what this fold is COMPLETE for. `fromBlock` is the lowest block at or above which
   * every swap of this token is held; `genesis` says the token's first swap is held too.
   *
   * Claims only ever tighten downwards: a second read that reaches further back lowers
   * `completeFrom`, and one that reaches less far does not raise it, because the rows from the
   * first read are still in the fold. A read that was TRUNCATED must not claim anything —
   * `complete: false` clears the claim, because a truncated read leaves an unknown hole and a
   * completeness claim over a hole is the one thing this field exists to prevent.
   */
  claimComplete(fromBlock, { genesis = false, complete = true } = {}) {
    if (complete === false) { this.completeFrom = null; this.genesis = false; this.revoked = true; return this; }
    this.revoked = false;
    const b = num(fromBlock);
    if (b !== null && (this.completeFrom === null || b < this.completeFrom)) this.completeFrom = b;
    if (genesis) { this.genesis = true; if (this.completeFrom === null) this.completeFrom = b; }
    return this;
  }

  /**
   * WHY AN AUTOMATIC CLAIM IS SOUND FOR THE LOWEST BLOCK HELD, and only for that.
   *
   * Every read of a token's swaps on this chain is of the form `{token, ts >= X}` plus the as-of
   * bound. `ts` and `block` are both monotone here, so any row at or above the LOWEST block the
   * read returned also satisfies `ts >= X` — and is therefore in the result. So "the fold holds
   * every swap at or above the lowest block it holds" is TRUE of any untruncated read, and the
   * only way it can be false is TRUNCATION, which the fold cannot see and the caller must revoke.
   *
   * GENESIS IS NEVER CLAIMED AUTOMATICALLY. "The fold holds the token's FIRST swap" is a claim
   * about what is NOT in the fold, and no amount of folding can establish it. It stays the
   * caller's word, which is exactly the claim `n_buyers` and `deployer_buy_share` need.
   */
  _autoClaimLowest() {
    if (this.revoked) return;
    const b = this.rows.length ? this.rows[0].block : null;
    if (b !== null && (this.completeFrom === null || b < this.completeFrom)) this.completeFrom = b;
  }

  /** Does the fold hold every swap in `[from, ref.block]`? */
  completeBackTo(fromBlock) {
    if (this.genesis) return true;
    return this.completeFrom !== null && this.completeFrom <= Number(fromBlock);
  }

  /**
   * Fold one already-normalised row in at its ordered position.
   * @returns the stored row, or null when it was a duplicate or unusable
   */
  insert(r) {
    if (r === null || r.block === null || !Number.isFinite(r.block)) return null;
    if (r.id !== null && this.ids.has(r.id)) { this.stats.dup++; return null; }
    if (this.rows.length + 1 > this.maxSwaps) {
      this.overflow = true;
      return null;
    }
    if (r.id !== null) this.ids.add(r.id);
    if (!r.wallet) this.stats.no_wallet++;

    // Find the insertion point from the TIP backwards: an append is the common case and costs
    // one comparison. A late row costs a binary search and a re-prefix from that point.
    let i = this.rows.length;
    if (i > 0 && cmpOrder(r, this.rows[i - 1]) < 0) {
      this.stats.late++;
      let lo = 0, hi = i;
      while (lo < hi) { const m = (lo + hi) >> 1; if (cmpOrder(this.rows[m], r) <= 0) lo = m + 1; else hi = m; }
      i = lo;
    }
    this.rows.splice(i, 0, r);
    this._buyerList = null;

    // first-buy record, as a total order and as a MINIMUM, so a late row can only move it EARLIER
    if (r.side === 'buy' && r.wallet) {
      const cur = this.buyers.get(r.wallet);
      if (!cur || r.block < cur.b || (r.block === cur.b && r.log_index < cur.l)) {
        this.buyers.set(r.wallet, { b: r.block, l: r.log_index });
      }
    }
    this._reprefix(i);
    this._autoClaimLowest();
    this.stats.pushed++;
    return r;
  }

  /** Normalise and fold. `pool` decides 6.12 usability and is looked up by the CALLER. */
  push(doc, { priceUsable = false } = {}) {
    return this.insert(normaliseSwap(doc, { decimals: this.decimals, priceUsable }));
  }

  /** Re-run every prefix from index `from`. O(n - from). */
  _reprefix(from) {
    const R = this.rows, n = R.length;
    this.stats.reprefix_rows += (n - from);
    this.cBuy.length = n + 1; this.cSell.length = n + 1;
    this.cBuyDep.length = n + 1; this.cPriced.length = n + 1;
    this.lastPriced.length = n; this.lastUsable.length = n; this.lastDepth.length = n;
    for (let i = from; i < n; i++) {
      const r = R[i];
      const u = Number.isFinite(r.usd) ? r.usd : 0;
      const isBuy = r.side === 'buy';
      this.cBuy[i + 1] = this.cBuy[i] + (isBuy ? u : 0);
      this.cSell[i + 1] = this.cSell[i] + (isBuy ? 0 : u);
      this.cBuyDep[i + 1] = this.cBuyDep[i]
        + ((isBuy && this.deployer && r.wallet === this.deployer) ? u : 0);
      const isPriced = r.priced && r.price !== null && r.price > 0;
      this.cPriced[i + 1] = this.cPriced[i] + (isPriced ? 1 : 0);
      const prevP = i === 0 ? -1 : this.lastPriced[i - 1];
      this.lastPriced[i] = isPriced ? i : prevP;
      const prevU = i === 0 ? -1 : this.lastUsable[i - 1];
      this.lastUsable[i] = (isPriced && r.price_usable) ? i : prevU;
      const prevD = i === 0 ? -1 : this.lastDepth[i - 1];
      this.lastDepth[i] = carriesDepth(r) ? i : prevD;
    }
  }

  /**
   * The deployer's buy prefix has to be rebuilt whole if the deployer becomes known after rows
   * were folded. Callers should not need this — it exists so that the alternative to a wrong
   * number is a correct one rather than a refusal, when the refusal can be avoided.
   */
  rebuildDeployerPrefix() { this._reprefix(0); this.deployerSetBeforeFirstPush = true; return this; }

  /* ------------------------------------------------------------------ as-of queries */

  /**
   * How many rows are at or before the reference point. THE ONLY GATE.
   * `ref` is `{block, log_index?}`; a missing `log_index` means the whole block.
   */
  countAtOrBefore(ref) {
    const rb = Number(ref.block);
    if (!Number.isFinite(rb)) return 0;
    const rl = (ref.log_index === null || ref.log_index === undefined)
      ? Number.POSITIVE_INFINITY : Number(ref.log_index);
    const R = this.rows;
    let lo = 0, hi = R.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      const r = R[m];
      const before = r.block < rb || (r.block === rb && (r.log_index || 0) <= rl);
      if (before) lo = m + 1; else hi = m;
    }
    return lo;
  }

  /** Count of rows at or before the END of block `b` (log_index unbounded). */
  countAtOrBeforeBlock(b) { return this.countAtOrBefore({ block: b, log_index: null }); }

  /** Pre-reference buyers, in first-buy order under the TOTAL order. */
  preRefBuyers(ref) {
    if (this._buyerList === null) {
      this._buyerList = [...this.buyers.entries()].map(([w, v]) => ({ w, b: v.b, l: v.l }));
      this._buyerList.sort((x, y) => (x.b - y.b) || (x.l - y.l) || (x.w < y.w ? -1 : x.w > y.w ? 1 : 0));
    }
    const rb = Number(ref.block);
    const rl = (ref.log_index === null || ref.log_index === undefined)
      ? Number.POSITIVE_INFINITY : Number(ref.log_index);
    const out = [];
    for (const e of this._buyerList) {
      if (e.b > rb || (e.b === rb && e.l > rl)) break;
      out.push(e.w);
    }
    return out;
  }

  /** The newest priced AND 6.12-usable row at or before `ref`, or null. */
  usableRowAt(ref) {
    const e = this.countAtOrBefore(ref);
    if (e === 0) return null;
    const i = this.lastUsable[e - 1];
    return i >= 0 ? this.rows[i] : null;
  }
}
