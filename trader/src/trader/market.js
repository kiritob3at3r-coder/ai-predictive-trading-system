'use strict';
/**
 * Per-token market book.
 *
 * CONTRACT v1.1 §2 puts `price_usd` and `mcap_usd` on every `trade`, so the book takes those as
 * the exact truth when they are present. When they are absent (an engine still on v1.0, or a
 * message that omits them) it falls back to anchoring on the last `forecast`/`token` mcap and
 * replaying subsequent trades through the curve. The same per-block buffer feeds the fill
 * model's "replay the real swaps in blocks b+1..b+k".
 */
const curve = require('./curve');

const MAX_BLOCKS_KEPT = 4000;

class Book {
  constructor(token) {
    this.token = token;
    this.sym = null;
    this.mcapUsd = null;
    this.priceUsd = null;
    this.supply = null;        // implied by mcap/price when the engine gives both
    this.block = null;
    this.ts = null;
    this.swapsByBlock = new Map();   // block -> [{side, usd, wallet_class, ts}]
    this.lastAnchorBlock = null;
    this.feeFrac = 0;
    this.priceSource = null;
    /* Per-contract curve constants (src/trader/curveparams.js), or null when they have not been
     * read. NEVER a default: task AW removed `config.curve`'s assumed V=1800 / M0=3200. */
    this.curveParams = null;
    this.mcapStale = false;
  }

  anchor(msg) {
    if (Number.isFinite(msg.mcap_usd) && msg.mcap_usd > 0) this.mcapUsd = msg.mcap_usd;
    if (Number.isFinite(msg.ref_price_usd) && msg.ref_price_usd > 0) {
      this.priceUsd = msg.ref_price_usd;
      if (this.mcapUsd) this.supply = this.mcapUsd / this.priceUsd;
    }
    if (Number.isFinite(msg.block)) { this.block = msg.block; this.lastAnchorBlock = msg.block; }
    if (Number.isFinite(msg.ts)) this.ts = msg.ts;
    if (msg.sym) this.sym = msg.sym;
  }

  onTrade(msg) {
    if (Number.isFinite(msg.block)) {
      this.block = Math.max(this.block || 0, msg.block);
      const list = this.swapsByBlock.get(msg.block) || [];
      list.push({ side: msg.side, usd: Number(msg.usd) || 0, wallet_class: msg.wallet_class, ts: msg.ts, wallet: msg.wallet });
      this.swapsByBlock.set(msg.block, list);
      if (this.swapsByBlock.size > MAX_BLOCKS_KEPT) {
        const oldest = Math.min(...this.swapsByBlock.keys());
        this.swapsByBlock.delete(oldest);
      }
    }
    if (Number.isFinite(msg.ts)) this.ts = msg.ts;
    if (msg.sym) this.sym = msg.sym;

    // v1.1: the engine states the price and market cap at the trade — believe it.
    const exactMcap = Number.isFinite(msg.mcap_usd) && msg.mcap_usd > 0;
    const exactPrice = Number.isFinite(msg.price_usd) && msg.price_usd > 0;
    if (exactMcap || exactPrice) {
      if (exactMcap) this.mcapUsd = msg.mcap_usd;
      if (exactPrice) this.priceUsd = msg.price_usd;
      if (exactMcap && exactPrice) this.supply = this.mcapUsd / this.priceUsd;
      else if (exactMcap && this.supply) this.priceUsd = this.mcapUsd / this.supply;
      else if (exactPrice && this.supply) this.mcapUsd = this.priceUsd * this.supply;
      this.priceSource = 'engine';
      this.mcapStale = false;
      return;
    }
    /* v1.0 fallback: move the anchored market cap through the curve.
     *
     * TASK AW. This used to call `curve.applySwap(...)` with no parameters, which took
     * `config.curve.virtualQuoteUsd 1800` / `baseMcapUsd 3200` — constants the contracts
     * contradict (see curveparams.js). Those are gone. With the real per-contract constants the
     * cap moves as the contract says; WITHOUT them the price is UNKNOWN, and the book says so
     * instead of inventing a move (OWNER_RULES 6.7a). It does not keep serving the last cap as
     * if it were current: `mcapStale` marks it, and `priceSource` names why.
     *
     * VERIFIED reachable in production, so this is not a dead branch: 30 of 366 trades on
     * /api/state carried no `price_usd`/`mcap_usd` (8.2%) at the time of writing. */
    if (this.mcapUsd) {
      const next = curve.applySwapIfKnown(this.mcapUsd, Number(msg.usd) || 0, msg.side, this.feeFrac, this.curveParams);
      if (next === null) {
        this.mcapStale = true;
        this.priceSource = 'curve_params_unknown';
        return;
      }
      this.mcapUsd = next;
      if (this.supply) this.priceUsd = this.mcapUsd / this.supply;
      this.priceSource = 'curve_replay';
      this.mcapStale = false;
    }
  }

  /** Swaps observed in [from, to] inclusive, in block order — the mock-mode fill source. */
  swapsInBlocks(from, to) {
    const out = [];
    for (let b = from; b <= to; b++) {
      const l = this.swapsByBlock.get(b);
      if (l) for (const s of l) out.push(Object.assign({ block: b }, s));
    }
    return out;
  }
}

class Markets {
  constructor() { this.books = new Map(); this.headBlock = null; }
  book(token) {
    if (!this.books.has(token)) this.books.set(token, new Book(token));
    return this.books.get(token);
  }
  has(token) { return this.books.has(token); }
  anchor(msg) { const b = this.book(msg.token); b.anchor(msg); this._head(msg.block); return b; }
  onTrade(msg) { const b = this.book(msg.token); b.onTrade(msg); this._head(msg.block); return b; }
  _head(block) { if (Number.isFinite(block)) this.headBlock = Math.max(this.headBlock || 0, block); }
  forget(token) { this.books.delete(token); }
  size() { return this.books.size; }
}

module.exports = { Markets, Book };
