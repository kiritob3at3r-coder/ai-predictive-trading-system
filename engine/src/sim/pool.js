/**
 * Pool / bonding-curve math for the simulation.
 *
 * RH curve swaps carry no reserves and no sqrt_price (checked on the live DB: venue "curve"
 * documents have token_amount_raw, quote_amount_raw, quote_usd and nothing else about the pool),
 * so depth cannot be read. It is MEASURED instead, from the token's own swaps:
 *
 *   constant product with virtual reserves  →  a trade of q USD moves the pool price by
 *   Δln P = 2·ln(1 + q/Q)   (buy)   /   −2·ln(1 − q/Q)  (sell)
 *   and its own execution price sits at half of that move.
 *
 * Q ("effective quote depth", USD) is fitted by 1-D search against the observed sequence of
 * execution prices. If the fit fails, `depth_usd` is null, `source` says why, and the caller
 * must NOT produce a forecast — there is no invented default here.
 *
 * No fee is applied to the simulated price path: the launchpad fee is the trader's fill model
 * (ARCHITECTURE "How the Trader decides"), and DATA_FACTS forbids assuming a rate.
 */
import { median, quantile } from '../util/num.js';

const MIN_SWAPS_FOR_FIT = 4;
const Q_GRID = (() => { const g = []; for (let e = 1.5; e <= 8.0; e += 0.125) g.push(10 ** e); return g; })();

/**
 * @param {{price:number, usd:number, side:'buy'|'sell'}[]} swaps in time order
 * @returns {{depth_usd:number|null, source:string, n:number, residual:number|null}}
 */
export function fitDepth(swaps) {
  const s = swaps.filter((x) => Number.isFinite(x.price) && x.price > 0 && Number.isFinite(x.usd) && x.usd > 0);
  if (s.length < MIN_SWAPS_FOR_FIT) return { depth_usd: null, source: 'too_few_swaps', n: s.length, residual: null };

  const dln = [];
  for (let i = 1; i < s.length; i++) {
    const d = Math.log(s[i].price / s[i - 1].price);
    if (Number.isFinite(d)) dln.push({ d, a: s[i - 1], b: s[i] });
  }
  if (!dln.length) return { depth_usd: null, source: 'no_price_moves', n: s.length, residual: null };
  if (dln.every((x) => x.d === 0)) return { depth_usd: null, source: 'flat_price', n: s.length, residual: null };

  // Pool move of one trade: Δln P = 2·ln(1+r) for a buy, 2·ln(1−r) for a sell, r = usd/Q.
  // The execution price sits half-way through its own move, so between two consecutive
  // executions:  Δln p_exec = (Δ_i + Δ_{i+1}) / 2 = ln(1±r_i) + ln(1±r_{i+1}).
  let best = null;
  for (const Q of Q_GRID) {
    const imp = (x) => {
      const r = x.usd / Q;
      return x.side === 'buy' ? Math.log(1 + r) : Math.log(1 - Math.min(r, 0.9));
    };
    let err = 0;
    for (const { d, a, b } of dln) {
      const pred = imp(a) + imp(b);
      err += (d - pred) ** 2;
    }
    if (best === null || err < best.err) best = { Q, err };
  }
  // Reject a fit that sits on the edge of the grid: it means the data did not constrain Q.
  if (best.Q <= Q_GRID[1] || best.Q >= Q_GRID[Q_GRID.length - 2]) {
    return { depth_usd: null, source: 'fit_unconstrained', n: s.length, residual: null };
  }
  const rms = Math.sqrt(best.err / dln.length);
  return { depth_usd: best.Q, source: 'fitted_from_token_swaps', n: s.length, residual: rms };
}

/**
 * Population depth, measured across tokens that DID fit. Used only when a token's own
 * swaps do not constrain Q. Returns null until enough real fits exist — never a constant.
 */
export class DepthPopulation {
  constructor(maxKeep = 400) { this.fits = []; this.maxKeep = maxKeep; }
  add(depthUsd) {
    if (!Number.isFinite(depthUsd) || depthUsd <= 0) return;
    this.fits.push(depthUsd);
    if (this.fits.length > this.maxKeep) this.fits.shift();
  }
  get n() { return this.fits.length; }
  /** null until at least 20 real fits have been observed. */
  median() { return this.fits.length >= 20 ? median(this.fits) : null; }
  /** log-space spread of the measured fits, used as the depth's own uncertainty. null when unmeasured. */
  sigma() {
    if (this.fits.length < 20) return null;
    const lo = quantile(this.fits, 0.1), hi = quantile(this.fits, 0.9);
    if (!(lo > 0) || !(hi > lo)) return null;
    return Math.min(1.6, Math.log(hi / lo) / 2.5631);
  }
}

/** A live pool state the simulation trades against. */
export class PoolState {
  /** @param {number} price starting price in USD, @param {number} depthUsd effective quote depth */
  constructor(price, depthUsd) {
    if (!(price > 0)) throw new Error('PoolState: price must be > 0');
    if (!(depthUsd > 0)) throw new Error('PoolState: depth must be > 0');
    this.p0 = price;
    this.price = price;
    this.Q = depthUsd;     // virtual quote reserve, USD
    this.hi = price;
    this.lo = price;
  }
  reset() { this.price = this.p0; this.hi = this.p0; this.lo = this.p0; }
  /**
   * Trade `usd` of quote. side 'buy' pushes the price up, 'sell' down.
   * Returns the execution price (the average price the actor gets).
   */
  trade(usd, side) {
    if (!(usd > 0)) return this.price;
    const before = this.price;
    if (side === 'buy') {
      const r = usd / this.Q;
      this.price = before * (1 + r) ** 2;
      this.Q += usd;
    } else {
      const r = Math.min(usd / this.Q, 0.5);          // a sell cannot drain more than half the virtual depth
      this.price = before * (1 - r) ** 2;
      this.Q -= r * this.Q;
    }
    if (this.price > this.hi) this.hi = this.price;
    if (this.price < this.lo) this.lo = this.price;
    return Math.sqrt(before * this.price);            // geometric mean ≈ average fill
  }
  get mult() { return this.price / this.p0; }
}
