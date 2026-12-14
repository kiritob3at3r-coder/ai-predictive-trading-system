'use strict';
/**
 * Launchpad bonding-curve maths.
 *
 *     mcap(R) = M0 * ((V + R) / V)^2 ,   M0 = V
 *
 * where R is the pool's REAL quote reserve in USD and V its VIRTUAL quote reserve in USD. The
 * contract is a constant product with a virtual reserve — `x*y = k`, `x = V + R`, `k = V*T0` —
 * so `mcap = (x/y)*T0 = x^2/V`, and `M0 = mcap(0) = V`. There is no second constant to carry:
 * see src/trader/curveparams.js for how V is READ per contract and how that was established.
 *
 * WHAT CHANGED (task AW, OWNER_RULES 3.30a defect 2). This module used to fall back to
 * `config.curve.virtualQuoteUsd 1800` / `config.curve.baseMcapUsd 3200`, described in its own
 * header as "model constants, not measured per pool". Every paper fill in the book was priced on
 * them. They are wrong twice over: M0/V is 1.0 and not 1.778, and V varies across pools by four
 * orders of magnitude, so the assumption overstated our own market impact by 1.97x.
 *
 * **THERE IS NO DEFAULT HERE ANY MORE.** Every entry point takes the per-contract parameters and
 * THROWS `APTS_CURVE_UNKNOWN` when they are absent (OWNER_RULES 6.7a: unknown is explicit, never
 * a fabricated default; 6.1: read, never assume). Callers treat that exactly as they treat an
 * unknown fee: no entry, and an exit RECORDED as unpriced.
 */

class CurveParamsUnknown extends Error {
  constructor(reason) {
    super(`APTS_CURVE_UNKNOWN: ${reason}`);
    this.name = 'CurveParamsUnknown';
    this.code = 'APTS_CURVE_UNKNOWN';
    this.reason = reason;
  }
}

/**
 * Normalise and VALIDATE the per-contract parameters. `p` comes from
 * curveparams.curveParamsForToken(). Anything missing is a refusal, never a default.
 */
function params(p) {
  if (!p) throw new CurveParamsUnknown('no curve parameters were supplied for this token');
  if (p.known === false) throw new CurveParamsUnknown(p.reason || 'the curve constants could not be read');
  const V = Number(p.V);
  if (!(V > 0) || !Number.isFinite(V)) {
    throw new CurveParamsUnknown(`the curve's virtual quote reserve reads as ${p.V}, which is not a reserve`);
  }
  // M0 = V is the contract's own model. A caller may pass M0 only if it agrees.
  if (p.M0 !== undefined && p.M0 !== null && Math.abs(Number(p.M0) - V) > 1e-9 * V) {
    throw new CurveParamsUnknown(`M0 (${p.M0}) disagrees with V (${V}); the contract says M0 = V`);
  }
  return { V, M0: V, source: p.source || null };
}

/** Real quote reserve in USD implied by a market cap. */
function reserveFor(mcap, p) {
  const q = params(p);
  return q.V * (Math.sqrt(Math.max(mcap, 1e-9) / q.M0) - 1);
}

/** Market cap in USD implied by a real quote reserve. */
function mcapFor(R, p) {
  const q = params(p);
  return q.M0 * Math.pow((q.V + Math.max(R, 0)) / q.V, 2);
}

/** Apply one swap of `usd` notional to a market cap. Buys add reserve net of fee, sells remove it. */
function applySwap(mcapUsd, usd, side, feeFrac, p) {
  const q = params(p);
  const R = reserveFor(mcapUsd, q);
  const f = Number.isFinite(feeFrac) ? feeFrac : 0;
  const R2 = side === 'buy' ? R + usd * (1 - f) : Math.max(0, R - usd);
  return mcapFor(R2, q);
}

/** Replay a list of {side, usd} in order, returning the resulting mcap. */
function replay(mcapUsd, swaps, feeFrac, p) {
  const q = params(p);
  let m = mcapUsd;
  for (const s of swaps || []) m = applySwap(m, Number(s.usd) || 0, s.side, feeFrac, q);
  return m;
}

/**
 * The same as applySwap, but for callers that must carry on without a price rather than crash —
 * the v1.0 market-book fallback. Returns null when the constants are unknown; a null is a
 * MISSING price, and the caller must say so rather than reuse the last one as if it were fresh.
 */
function applySwapIfKnown(mcapUsd, usd, side, feeFrac, p) {
  try { return applySwap(mcapUsd, usd, side, feeFrac, p); }
  catch (e) { if (e && e.code === 'APTS_CURVE_UNKNOWN') return null; throw e; }
}

module.exports = { params, reserveFor, mcapFor, applySwap, replay, applySwapIfKnown, CurveParamsUnknown };
