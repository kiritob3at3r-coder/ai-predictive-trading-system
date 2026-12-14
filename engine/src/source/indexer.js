/**
 * Every read of the indexer database goes through this file, and every read is
 * BLOCK-BOUNDED: no query may see data from after its `asOf` point. That is what makes
 * the backtest honest (task C1.4) and it is asserted by test/block-bound.test.js.
 *
 * `asOf` is always `{ block, ts }`. `block` is the hard bound; `ts` is the index-friendly
 * companion bound (the indexer's per-token/per-wallet indexes are on ts, not block), and
 * because block and ts are both monotone in this chain the pair is consistent.
 */
import { getIndexerDb } from '../db/readonly.js';
import { CONFIG } from '../../config.js';
import { toNum } from '../util/num.js';

/**
 * How each collection can be bounded.
 *  block  — has a real `block` field: bound on block (+ ts when an index needs it)
 *  ts     — no block field: bound on the named timestamp field
 *  static — identity-only fields that cannot change over time; a strict projection is enforced
 */
export const BOUNDS = {
  raw_swaps:          { kind: 'block', ts: 'ts' },
  raw_transfers:      { kind: 'block', ts: 'ts' },
  signals:            { kind: CONFIG.SIGNALS_HAVE_BLOCK ? 'block' : 'ts', ts: 'ts' },
  contract_creations: { kind: 'block', ts: 'ts' },
  wallet_scores:      { kind: 'ts', ts: 'computed_ts' },
  wallet_positions:   { kind: 'ts', ts: 'first_buy_ts' },
  funding_edges:      { kind: 'ts', ts: 'ts' },
  pool_liquidity:     { kind: 'ts', ts: 'first_ts' },
  tokens:             { kind: 'static', projection: {
    name: 1, symbol: 1, decimals: 1, bytecode_hash: 1, code_len: 1,
    first_seen_block: 1, first_seen_ts: 1, first_seen_initiator: 1, curve_contract: 1, is_stock_token: 1 } },
  ingest_state:       { kind: 'tip' },     // the live tip itself; never used inside a forecast
  quote_registry:     { kind: 'static', projection: { symbol: 1, decimals: 1, kind: 1, active: 1 } },
  // A pool's sides are fixed at creation and cannot change, so this is identity, not history
  // (same class as `tokens`). The projection is enforced for exactly that reason.
  // TASK AQ / OWNER_RULES 6.12 — `fee` joins the projection. It is identity too: a v3 or v4
  // pool's fee is part of the key it is created under and cannot change afterwards. The one
  // exception is a DYNAMIC-fee pool, where the stored value is the `0x800000` FLAG rather than
  // a rate (6.3) — state/pricing.js treats that as UNKNOWN, so the exception never becomes a
  // number that moves. `hooks` comes along because a non-zero hook is what makes a pool capable
  // of charging something other than `fee`, and 6.10 records it being checked.
  pools:              { kind: 'static', projection: { token0: 1, token1: 1, quote_side: 1, quote_asset: 1, venue: 1, fee: 1, hooks: 1 } },
  // TASK AI — v2.2's candidate (a). Real `block` field (VERIFIED on the collection), so it is
  // block-bounded like raw_swaps. Indexes present: pool_1_ts_-1, block_1.
  liquidity_events:   { kind: 'block', ts: 'ts' },
  // task B collections
  crews:              { kind: 'ts', ts: 'updated_ts' },
  crew_launches:      { kind: 'block', ts: null },
  follow_edges:       { kind: 'ts', ts: 'updated_ts' },
  token_outcomes:     { kind: 'block', ts: null, blockField: 'ref_block' },
};

/**
 * TASK AG — the fate event log, whichever SET the display pointer names today.
 *
 * The collection name is not fixed: OWNER_RULES 5.7 rebuilds fate into a NEW set and switches
 * readers atomically, so the name comes from `state/fate-active.json` at read time (`v1` ->
 * `token_fate_events`, `v3` -> `token_fate_events_v3`). A name that arrives from a file cannot
 * be a literal key in BOUNDS, and a collection with no declared bound is REFUSED by `bounded()`
 * — which is the right default and must stay the default.
 *
 * So the bound is declared for the fate family and for nothing else. Every row carries a real
 * `block` (and a `ts` beside it, on the `state_1_ts_-1` index), so it is bounded exactly like
 * `raw_swaps`: `block <= asOf.block`. That is what makes the same query correct at the live
 * head and inside a replay — a backtest asking what was known at block B must not be handed a
 * label computed from what happened after it. The pattern is deliberately tight; anything that
 * is not a fate event log still has no bound and is still refused.
 */
const FATE_EVENTS_NAME = /^token_fate_events(_v[0-9]+)?$/;
export function declareFateEventsBound(name) {
  if (!FATE_EVENTS_NAME.test(String(name || ''))) {
    throw new LookaheadError(`'${name}' is not a fate event log; no as-of bound may be declared for it`);
  }
  if (!BOUNDS[name]) BOUNDS[name] = { kind: 'block', ts: 'ts' };
  return BOUNDS[name];
}

export class LookaheadError extends Error {
  constructor(msg) { super(msg); this.name = 'LookaheadError'; }
}

/** Ring buffer of the last queries, so a test can prove every one was bounded. */
export const queryLog = [];
const QUERY_LOG_MAX = 500;
function record(coll, filter, asOf) {
  queryLog.push({ coll, filter, asOf, at: Date.now() });
  if (queryLog.length > QUERY_LOG_MAX) queryLog.shift();
}

export function assertAsOf(asOf, coll) {
  if (!asOf || typeof asOf.block !== 'number' || !Number.isFinite(asOf.block)) {
    throw new LookaheadError(`read of ${coll} without an as-of block`);
  }
  if (typeof asOf.ts !== 'number' || !Number.isFinite(asOf.ts)) {
    throw new LookaheadError(`read of ${coll} without an as-of ts`);
  }
  return asOf;
}

/** Add the as-of bound to a filter. Throws if the collection cannot be bounded. */
export function bounded(coll, filter, asOf, { useTsIndex = true } = {}) {
  const b = BOUNDS[coll];
  if (!b) throw new LookaheadError(`collection ${coll} has no declared as-of bound`);
  if (b.kind === 'static' || b.kind === 'tip') { record(coll, filter, asOf); return { ...filter }; }
  assertAsOf(asOf, coll);
  const out = { ...filter };
  if (b.kind === 'block') {
    const f = b.blockField || 'block';
    out[f] = { ...(out[f] || {}), $lte: asOf.block };
    if (useTsIndex && b.ts) out[b.ts] = { ...(out[b.ts] || {}), $lte: asOf.ts };
  } else {
    out[b.ts] = { ...(out[b.ts] || {}), $lte: asOf.ts };
  }
  record(coll, out, asOf);
  return out;
}

/** True when a filter carries an as-of upper bound for its collection (used by the test). */
export function isBoundedFilter(coll, filter) {
  const b = BOUNDS[coll];
  if (!b) return false;
  if (b.kind === 'static' || b.kind === 'tip') return true;
  const f = b.kind === 'block' ? (b.blockField || 'block') : b.ts;
  return Boolean(filter && filter[f] && Object.prototype.hasOwnProperty.call(filter[f], '$lte'));
}

export class IndexerReader {
  constructor(db) { this.db = db; this.stats = { reads: 0, swaps: 0, checks: 0 }; }

  static async open() { return new IndexerReader(await getIndexerDb()); }

  c(name) { return this.db.collection(name); }

  async find(coll, filter, asOf, opts = {}) {
    const f = bounded(coll, filter, asOf, opts);
    this.stats.reads++;
    let cur = this.c(coll).find(f, { projection: opts.projection, limit: opts.limit });
    if (opts.sort) cur = cur.sort(opts.sort);
    if (opts.limit) cur = cur.limit(opts.limit);
    if (opts.hint) cur = cur.hint(opts.hint);
    return cur.toArray();
  }

  async findOne(coll, filter, asOf, opts = {}) {
    const b = BOUNDS[coll];
    const f = bounded(coll, filter, asOf, opts);
    this.stats.reads++;
    const projection = opts.projection || (b.kind === 'static' ? b.projection : undefined);
    return this.c(coll).findOne(f, { projection, sort: opts.sort });
  }

  /**
   * A grouped read, bounded exactly like `find`.
   *
   * It exists for one reason: counting a wallet's prior closed positions cannot be done with a
   * capped `find` without the cap silently truncating a busy wallet's history into a wrong
   * count (src/model/walletfeatures.js). `$match` is built by the same `bounded()` every other
   * read uses and is placed FIRST, so the as-of bound is applied before anything is grouped;
   * the rest of the pipeline may not write (the read-only wrapper rejects $out / $merge).
   */
  async aggregateBounded(coll, filter, stages, asOf, opts = {}) {
    const f = bounded(coll, filter, asOf, opts);
    this.stats.reads++;
    const pipeline = [{ $match: f }, ...(stages || [])];
    return this.c(coll).aggregate(pipeline, { maxTimeMS: opts.maxTimeMS ?? 15000 }).toArray();
  }

  async count(coll, filter, asOf, opts = {}) {
    const f = bounded(coll, filter, asOf, opts);
    this.stats.reads++;
    return this.c(coll).countDocuments(f, { limit: opts.limit });
  }

  /** The live chain tip, from the indexer's own state. Never used as forecast input. */
  async tip() {
    const [ing, an] = await Promise.all([
      this.c('ingest_state').findOne({ _id: 'rh-ingest' }),
      this.c('ingest_state').findOne({ _id: 'rh-analytics' }),
    ]);
    const block = toNum(ing?.last_block);
    return { block, ts: toNum(ing?.updated_ts), analytics_block: toNum(an?.last_block) };
  }

  /** ts of a block, read from the chain data itself. null when that block has no swap. */
  async tsOfBlock(block) {
    const d = await this.c('raw_swaps').findOne({ block: { $gte: block } }, { projection: { ts: 1, block: 1 }, sort: { block: 1 } });
    return d ? { block: toNum(d.block), ts: toNum(d.ts) } : null;
  }

  // ---------------- live tailing (block-ordered, index-backed) ----------------

  /** New swaps in (fromBlock, toBlock]. Uses index block_1_logidx_1. */
  async swapsInBlocks(fromBlock, toBlock, limit = 5000) {
    this.stats.reads++; this.stats.swaps += 0;
    const f = { block: { $gt: fromBlock, $lte: toBlock } };
    record('raw_swaps', f, { block: toBlock, ts: 0 });
    const rows = await this.c('raw_swaps').find(f).sort({ block: 1, log_index: 1 }).limit(limit).toArray();
    this.stats.swaps += rows.length;
    return rows;
  }

  /**
   * THE LIVE SWAP TAIL. Swaps are tailed by `enrich_seq`, NOT by block.
   *
   * REPRODUCED, on the server, 2026-09-23: over the 600 blocks below `ingest_state.rh-ingest.
   * last_block`, **50.0 % of `raw_swaps` rows carry `token: null`** (3,629 rows, 1,815 null),
   * and **100 % of the rows within ~150 blocks of that tip do**. `token`, `direction`,
   * `quote_usd` and `token_amount_raw` are all written later by `rh-enrich`, which runs in
   * bursts (measured: the newest enriched block sat still for 12 s, then jumped 113 blocks).
   * A tail that walks the block cursor to the ingest tip therefore reads rows that have no
   * token yet, matches none of them, and moves its cursor past them FOREVER — which is why
   * a token could trade 335 times in five minutes and show a market cap five minutes old.
   *
   * `enrich_seq` is assigned when a row is enriched, is dense and monotone (verified: 3,000
   * consecutive rows, all with a token, strictly increasing), and is indexed. Tailing it
   * delivers every swap exactly once, the moment it becomes usable — the fastest complete
   * tail available, and no slower for any row than the block tail was.
   */
  async swapsSinceSeq(cursorSeq, limit = 4000) {
    const f = { enrich_seq: { $gt: cursorSeq } };
    record('raw_swaps', f, { block: Number.MAX_SAFE_INTEGER, ts: 0 });
    this.stats.reads++;
    const rows = await this.c('raw_swaps').find(f).sort({ enrich_seq: 1 }).limit(limit).toArray();
    this.stats.swaps += rows.length;
    return rows;
  }

  /** The newest `enrich_seq` in the collection, i.e. where the live tail starts. */
  async latestEnrichSeq() {
    const d = await this.c('raw_swaps').findOne({ enrich_seq: { $ne: null } },
      { projection: { enrich_seq: 1, block: 1, ts: 1 }, sort: { enrich_seq: -1 } });
    return d ? { seq: toNum(d.enrich_seq), block: toNum(d.block), ts: toNum(d.ts) } : null;
  }

  /**
   * THE PRE-ENRICHMENT TAIL (task S §1a). Rows that `rh-enrich` has not reached yet, in
   * (fromBlock, toBlock]. They carry no `enrich_seq` at all (verified: 0 of 703 near the tip),
   * so `swapsSinceSeq` cannot see them; they are read by block on index `block_1` and the token
   * is resolved from the pool instead of waited for. Uses the same `record()` ledger as every
   * other read, and a live tail is never used inside a block-bounded forecast read.
   */
  async preEnrichedSwaps(fromBlock, toBlock, limit = 4000) {
    const f = { block: { $gt: fromBlock, $lte: toBlock }, token: null };
    record('raw_swaps', f, { block: toBlock, ts: 0 });
    this.stats.reads++;
    const rows = await this.c('raw_swaps').find(f).sort({ block: 1, log_index: 1 }).limit(limit).toArray();
    this.stats.swaps += rows.length;
    return rows;
  }

  /**
   * v4 liquidity mint/burn rows for a set of pools, in (fromBlock, toBlock], ascending.  (task AI)
   *
   * Block-bounded through `bounded()` like every other read. Returns rows in ascending
   * (block, log_index) order so `TokenState.applyLiquidityEvents` can fold them into a prefix
   * sum, and reports `complete: false` when the limit was hit — a truncated window must make the
   * feature UNKNOWN, not a partial sum.
   */
  async liquidityAdds(pools, fromBlock, asOf, limit = 4000) {
    if (!pools.length) return { rows: [], complete: true };
    const f = bounded('liquidity_events',
      { pool: { $in: pools }, venue: 'v4', kind: { $in: ['mint', 'burn'] }, block: { $gt: fromBlock } },
      asOf);
    this.stats.reads++;
    const rows = await this.c('liquidity_events')
      .find(f, { projection: { block: 1, log_index: 1, amounts_raw: 1, initiator: 1, sender: 1 } })
      .sort({ block: 1, log_index: 1 }).limit(limit + 1).toArray();
    const complete = rows.length <= limit;
    return { rows: complete ? rows : rows.slice(0, limit), complete };
  }

  /** `pools` documents for a set of pool ids. Identity only — see BOUNDS.pools. */
  async poolsByIds(ids) {
    if (!ids.length) return [];
    const out = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const f = bounded('pools', { _id: { $in: chunk } }, null);
      this.stats.reads++;
      out.push(...await this.c('pools').find(f, { projection: BOUNDS.pools.projection }).limit(chunk.length).toArray());
    }
    return out;
  }

  /**
   * Every `token_deployed` signal in (fromTs, upToTs], for the listing window (OWNER_RULES 2.2).
   * Measured on the server: 342 rows in the last 1,800 s, 1,237 in the last 7,200 s, both in
   * under 5 ms on index `type_1_ts_-1`.
   */
  async deploySignalsSince(fromTs, upToTs, limit = 20000) {
    const f = { type: 'token_deployed', ts: { $gt: fromTs, $lte: upToTs } };
    record('signals', f, { block: upToTs, ts: upToTs });
    this.stats.reads++;
    return this.c('signals').find(f, { projection: { token: 1, ts: 1, symbol: 1 } }).sort({ ts: 1 }).limit(limit).toArray();
  }

  /**
   * New signals. Tails by ts today because signals carry no top-level `block`
   * (DATA_FACTS gap 2, task A). Flip CONFIG.SIGNALS_HAVE_BLOCK once A lands.
   */
  async signalsSince(cursor, upTo, types, limit = 2000) {
    const field = CONFIG.SIGNALS_HAVE_BLOCK ? 'block' : 'ts';
    const f = { type: { $in: types }, [field]: { $gt: cursor, $lte: upTo } };
    record('signals', f, { block: upTo, ts: upTo });
    this.stats.reads++;
    return this.c('signals').find(f).sort({ [field]: 1 }).limit(limit).toArray();
  }

  // ---------------- as-of reads used by the agents ----------------

  async tokenIdentity(token) {
    return this.findOne('tokens', { _id: token }, null, { projection: BOUNDS.tokens.projection });
  }

  async deploySignal(token, asOf) {
    return this.findOne('signals', { token, type: 'token_deployed' }, asOf, { sort: { ts: 1 } });
  }

  /**
   * One token's swaps, NEWEST FIRST. **The ORDER the features use is imposed by the FOLD, not by
   * this read**, and that separation is deliberate and measured.
   *
   * TASK BG / OWNER_RULES 6.5, 1.13.2. This line used to be `sort: { ts: 1 }`, and BF §BF.4a
   * reproduced what that cost: `{ts: 1}` is not a total order on a chain that puts ~10 blocks inside
   * one timestamp second, so two candidate base prints came back in whatever order Mongo happened to
   * return and `momentum_ln` differed from training by `ln = 0.033559890738705` — the largest single
   * cause of the parity failure, on 2,005 of 5,463 comparable moments.
   *
   * THE OBVIOUS FIX WAS TO ASK THE DATABASE FOR `(block, log_index)`. **I DID THAT AND IT IS A
   * PRODUCTION HAZARD.** REPRODUCED, on the server, with `explain("queryPlanner")` on one real token
   * (`0xf30fb4d4…aacb`, 10,583 swaps), same filter, three sorts:
   *
   *     sort {block:-1, log_index:-1}  ->  index block_1_logidx_1      <-- NOT the per-token index
   *     sort {ts:-1}                   ->  index token_1_ts_-1
   *     sort {ts:1}                    ->  index token_1_ts_-1
   *
   * Asking for the block sort makes the planner ABANDON `token_1_ts_-1` and walk
   * `block_1_logidx_1` backwards across the whole collection looking for one token. The single read
   * did not finish in **five minutes**, and a training extraction over 11,182 moments got through 81
   * of 304 tokens in 13 minutes and then stopped making visible progress. On the live path this is
   * `admitToken` -> `backfillSwaps`, i.e. **every token the engine admits**, ~15 launches a minute.
   * It would not have looked like a feature bug; it would have looked like the engine falling behind.
   *
   * SO THE READ AND THE ORDER ARE SEPARATE CONCERNS, AND EACH IS DONE WHERE IT IS CHEAP:
   *  - the READ keeps the sort the per-token index provides (`ts`), DESCENDING, so that a `limit`
   *    which binds keeps the rows NEAREST the reference point rather than a token's first N swaps —
   *    ascending-with-a-limit left the 594-block window the features actually read empty;
   *  - the ORDER is imposed by `FeatureFold`, which inserts every row at its `(block, log_index)`
   *    position. It has to do that anyway, because the live `enrich_seq` tail genuinely delivers rows
   *    out of block order and no read can fix that.
   *
   * The consequence is exactly what 1.13.2 wants: **the fold's answer is a function of the SET of
   * rows it holds, not of the order they arrived in**, so an untruncated read is deterministic
   * whatever the database returns. Truncation is the only case where the sort decides the SET, and
   * truncation revokes the fold's completeness claim, so nothing downstream trusts it.
   *
   * The `ts` predicate is an index selector, not the gate. The gate is `bounded()`'s
   * `block <= asOf.block`.
   */
  async tokenSwaps(token, asOf, { sinceTs = 0, limit = 4000 } = {}) {
    const f = { token, ts: { $gte: sinceTs } };
    return this.find('raw_swaps', f, asOf, { sort: { ts: -1 }, limit });
  }

  /** Transfers of ONE token only — index asset_1_ts_-1. Never an unindexed scan. */
  async tokenTransfers(token, asOf, { sinceTs = 0, limit = 8000 } = {}) {
    const f = { asset: token, ts: { $gte: sinceTs } };
    return this.find('raw_transfers', f, asOf, { sort: { ts: 1 }, limit });
  }

  /** wallet_scores v2 for a set of wallets, as of a point in time. */
  async walletScores(wallets, asOf) {
    if (!wallets.length) return new Map();
    const ids = wallets.map((w) => `${w}:2`);
    const rows = await this.find('wallet_scores', { _id: { $in: ids } }, asOf, { limit: wallets.length });
    const m = new Map();
    for (const r of rows) m.set(r.wallet, r);
    return m;
  }

  async walletPositions(wallet, asOf, limit = 300) {
    return this.find('wallet_positions', { wallet }, asOf, { limit });
  }

  /** funded_by parents for a set of wallets (wash-cluster check). */
  async fundersOf(wallets, asOf) {
    if (!wallets.length) return new Map();
    const rows = await this.find('funding_edges', { child: { $in: wallets } }, asOf, { limit: 2000 });
    const m = new Map();
    for (const r of rows) {
      if (!m.has(r.child)) m.set(r.child, []);
      m.get(r.child).push(r.parent);
    }
    return m;
  }

  /** Earlier tokens by the same deployer, strictly before the as-of block. */
  async deployerHistory(deployer, asOf, limit = 200) {
    if (!deployer) return [];
    return this.find('contract_creations', { deployer }, asOf, { sort: { ts: -1 }, limit });
  }
}
