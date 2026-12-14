'use strict';
/**
 * Fill model (task C2.1).
 *
 * A decision is taken at block b. The fill lands k blocks later, k uniform in [minBlocks,maxBlocks],
 * at the price after replaying the real swaps in blocks b+1..b+k, plus this order's own impact
 * through the curve, plus the launchpad fee each way.
 *
 * Paper only: this computes a number. It signs nothing and sends nothing anywhere.
 */
const curve = require('./curve');
const { config } = require('../config');
const { feeForToken } = require('./fees');
const { curveParamsForToken } = require('./curveparams');

function chooseBlocks(rng) {
  const lo = config.fill.minBlocks, hi = config.fill.maxBlocks;
  return lo + Math.floor((rng ? rng() : Math.random()) * (hi - lo + 1));
}

/**
 * @returns order-shaped object (CONTRACT §3 `order` plus honest provenance fields)
 */
async function computeFill(opts) {
  const { token, sym, side, decisionBlock, quoteMcapUsd, sizeUsd, swapSource, blocks, supply } = opts;
  const fee = opts.fee || await feeForToken(token);
  // OWNER_RULES 6.3. A fill cannot be computed for a token whose fee is unknown; there is no
  // assumed rate to fall back on. Callers check this first — this throw is the backstop that
  // makes a missed check a loud crash rather than a silently mispriced paper order.
  if (!fee || fee.tradeable !== true || !(fee.fee_frac > 0)) {
    const e = new Error(`UNTRADEABLE: ${token} — ${(fee && fee.fee_reason) || 'no readable or measurable fee'}`);
    e.code = 'APTS_FEE_UNKNOWN';
    throw e;
  }
  /* OWNER_RULES 3.30a defect 2 / 6.1 / 6.7a (task AW). The curve's virtual quote reserve V is
   * READ PER CONTRACT and M0 = V; there is no `config.curve` default any more. A token whose
   * curve constants cannot be read cannot have a fill priced, exactly as a token whose fee
   * cannot be read cannot. `curve.params()` below throws APTS_CURVE_UNKNOWN on anything
   * missing, so a missed check is a loud crash, never a silently assumed $1,800 reserve. */
  const cpRead = opts.curveParams || await curveParamsForToken(token, { asOfBlock: opts.asOfBlock });
  if (!cpRead || cpRead.known !== true) {
    const e = new Error(`UNPRICEABLE: ${token} — curve constants unknown: ${(cpRead && cpRead.reason) || 'not read'}`);
    e.code = 'APTS_CURVE_UNKNOWN';
    throw e;
  }
  const cp = curve.params(cpRead);

  const k = Number.isFinite(blocks) ? blocks : chooseBlocks(opts.rng);

  const swaps = await swapSource.swapsInBlocks(token, decisionBlock + 1, decisionBlock + k);
  const afterOthers = curve.replay(quoteMcapUsd, swaps, fee.fee_frac, cp);

  // our own impact through the same curve, net of the launchpad fee on the way in / out
  const notional = side === 'buy' ? sizeUsd : sizeUsd;   // paper size in USD either way
  const fillMcapUsd = curve.applySwap(afterOthers, notional, side, fee.fee_frac, cp);
  const feeUsd = notional * fee.fee_frac;

  const slippage = quoteMcapUsd > 0 ? (fillMcapUsd / quoteMcapUsd) - 1 : 0;

  return {
    token, sym, side,
    quote_usd: round(quoteMcapUsd, 2),
    fill_usd: round(fillMcapUsd, 2),
    slippage: round(slippage, 6),
    blocks: k,
    fill_price_usd: supply ? fillMcapUsd / supply : null,
    quote_price_usd: supply ? quoteMcapUsd / supply : null,
    size_usd: sizeUsd,
    fee_usd: round(feeUsd, 6),
    fee_bps_millionths: fee.fee_bps_millionths,
    fee_assumed: fee.fee_assumed,
    fee_source: fee.fee_source,
    replayed_swaps: swaps.length,
    replayed_usd: round(swaps.reduce((a, s) => a + (s.side === 'buy' ? s.usd : -s.usd), 0), 2),
    swap_source: swapSource.kind,
    curve_source: cpRead.source,
    curve_assumed: false,
    curve_contract: cpRead.curve_contract || null,
    curve_virtual_quote_raw: cpRead.v_raw || null,
    curve_virtual_quote_usd: cp.V,
    curve_base_mcap_usd: cp.M0
  };
}

function round(x, n) {
  if (!Number.isFinite(x)) return null;
  const f = Math.pow(10, n);
  return Math.round(x * f) / f;
}

module.exports = { computeFill, chooseBlocks };
