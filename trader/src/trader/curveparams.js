'use strict';
/**
 * The launchpad bonding curve's constants, READ PER CONTRACT — never assumed.
 * (OWNER_RULES 3.30a defect 2, 6.1, 6.7a, 6.9; task AW.)
 *
 * WHAT WAS WRONG. `trader/config.json` carried `curve.virtualQuoteUsd 1800`,
 * `curve.baseMcapUsd 3200`, `source "config_default"`, and `curve.js` priced EVERY fill on them.
 * Two separate errors:
 *
 *   1. **M0 and V are not independent.** The curve is a constant product with a virtual quote
 *      reserve: `x * y = k`, `x = V + R`, `y` the token reserve, `k = V * T0`. Spot price is
 *      `x / y`, so market cap is `(x/y) * T0 = x^2 / V`, i.e.
 *          mcap(R) = (V + R)^2 / V          and therefore   M0 = mcap(0) = V.
 *      The ratio is 1.0. The config asserted 3200/1800 = 1.778.
 *      VERIFIED on chain (task AW): the contract's graduation getter 0x8b0bc501 is EXACTLY
 *      2.5x its virtual-reserve getter 0xc57eadfc on 468 of 500 sampled contracts, and the
 *      constant-product form is task N's `analysis/n2/xcheck.mjs` / N2.5.
 *      The formula is scale-free, so M0 = V holds in USD as well as in quote units.
 *
 *   2. **V is not one number.** Census of task N's 23,203 tradeable contracts: 1.68e18 on 17,448,
 *      3.236e9 on 2,092 (a 6-decimal quote asset), 1.664e19 on 826, 1.0433e19 on 616, ... — four
 *      orders of magnitude. Pricing all of them on $1,800 overstated our OWN market impact by
 *      1.97x (task N N2.4: 0.3061% against the read constants' 0.1555%).
 *
 * WHERE V COMES FROM, and how the layout was established rather than assumed:
 *   - the curve has no `pools` row at all (6.9), so V is an immutable in its own bytecode;
 *   - it is a Solidity immutable emitted as a PUSH32 operand: the byte at offset-1 is 0x7f on all
 *     four copies on 500 of 500 sampled contracts, so the value is a 32-BYTE BIG-ENDIAN word at
 *     1905 / 2105 / 3815 / 6596;
 *   - the decode equals the contract's own getter `0xc57eadfc` on **500 of 500** sampled
 *     contracts. An 8-byte read of the same sites — the width task N's replay used — truncates on
 *     **7.60%** of them (38 of 500), e.g. 0xad30d97a…'s V of 366,864,880,657,533,205,977 comes
 *     back as 16,376,743,257,051,725,273, its low 64 bits. That is what N's "103 of 120 exact"
 *     was.
 *
 * V is a RAW QUOTE RESERVE, and the fill model works in USD, so it is converted with the USD
 * price of the quote unit taken from the token's OWN swap rows — `quote_usd / (quote_amount_raw /
 * 10^quote_decimals)` — exactly as task N's replay does.
 *
 * **WHERE ANY OF THAT CANNOT BE READ, THIS MODULE REFUSES.** It returns `{ known: false, reason }`
 * and the caller must not price the fill. There is no default here and no fallback constant; that
 * is the whole point of the change (6.7a: unknown is explicit, never a fabricated default).
 */
const readonly = require('../db/readonly');
const chainread = require('../api/chainread');
const { CURVE_CODE_LEN } = require('./fees');

const CURVE_V_OFFSETS = [1905, 2105, 3815, 6596];
const CURVE_WORD_HEX = 64;                  // 32 bytes, big-endian
const PUSH32 = '7f';

const cache = new Map();
const TTL_MS = 10 * 60 * 1000;

/**
 * TEST SEAM, and the only place in this file that yields constants nobody read.
 *
 * It mirrors `mockFee()` in fees.js exactly, condition for condition, and is reachable on the
 * SAME single branch: a token with **no swap indexed anywhere** — which the mock engine invents
 * (random addresses on no chain) and a real forecast never is, because the live engine only
 * forecasts tokens it has seen trading. Without it the in-process suites could not reach the
 * order path at all now that an unreadable curve refuses.
 *
 * Two independent conditions, either of which turns it on:
 *   - `config.engine.mode === 'mock'`, or
 *   - `APTS_TEST_FEE_STANDIN=1` in the environment (test/run.js sets it; the pm2 ecosystem file
 *     does not).
 * With neither, unreadable curve constants stay UNKNOWN. Everything it returns is labelled
 * `curve_assumed: true` and `MOCK ENGINE ONLY`, so it cannot be mistaken for a reading.
 */
function mockCurveParams() {
  const { config } = require('../config');
  if (config.engine.mode !== 'mock' && process.env.APTS_TEST_FEE_STANDIN !== '1') return null;
  return { known: true, V: 5000, M0: 5000, curve_assumed: true,
           curve_contract: null, v_raw: null, quote_decimals: null, quote_usd_per_unit: null,
           source: 'MOCK ENGINE ONLY: V = $5,000 stand-in — this token exists in no indexer at all; ' +
                   'unreachable without engine.mode "mock" or APTS_TEST_FEE_STANDIN=1' };
}

function unknown(reason) {
  return { known: false, V: null, M0: null, source: `UNKNOWN: ${reason}`, reason };
}

/**
 * Decode the virtual quote reserve from deployed bytecode. Pure — no I/O — so the decode is
 * testable offline against real captured bytecode (test/fixtures/curve-contracts.json).
 * @returns { raw: BigInt } or { error }
 */
function decodeVirtualReserve(code) {
  if (!code) return { error: 'bonding curve bytecode could not be read from the node' };
  if (code.length / 2 !== CURVE_CODE_LEN) {
    return { error: `bonding curve has an unrecognised implementation (${code.length / 2} bytes, expected ${CURVE_CODE_LEN})` };
  }
  const notPushed = CURVE_V_OFFSETS.filter((o) => code.slice((o - 1) * 2, o * 2).toLowerCase() !== PUSH32);
  if (notPushed.length) {
    return { error: `virtual-reserve immutable is not a PUSH32 operand at offset(s) ${notPushed.join('/')} — layout unrecognised, V UNKNOWN` };
  }
  let vals;
  try {
    vals = CURVE_V_OFFSETS.map((o) => BigInt('0x' + code.slice(o * 2, o * 2 + CURVE_WORD_HEX)));
  } catch (e) {
    return { error: 'virtual-reserve immutable could not be decoded from the bytecode' };
  }
  if (!vals.every((x) => x === vals[0])) {
    return { error: `virtual-reserve immutable disagrees across its four copies (${vals.join('/')}) — V UNKNOWN` };
  }
  if (vals[0] <= 0n) return { error: 'virtual-reserve immutable reads as 0 — V UNKNOWN' };
  return { raw: vals[0] };
}

/** USD per WHOLE quote unit, from the token's own priced swaps. null when it cannot be read. */
function quoteUsdPerUnit(row) {
  if (!row) return null;
  const usd = Number(row.quote_usd);
  const dec = Number(row.quote_decimals);
  if (!(usd > 0) || !Number.isInteger(dec) || dec < 0 || dec > 36) return null;
  const raw = String(row.quote_amount_raw == null ? '' : row.quote_amount_raw).trim();
  if (!/^\d+$/.test(raw)) return null;
  const whole = Number(raw) / Math.pow(10, dec);
  if (!(whole > 0) || !Number.isFinite(whole)) return null;
  const q = usd / whole;
  return Number.isFinite(q) && q > 0 ? { q, dec } : null;
}

/**
 * Per-token curve constants in USD.
 * @returns { known: true, V, M0, source, curve_contract, v_raw, quote_decimals, quote_usd_per_unit }
 *       or { known: false, reason, source }
 */
async function curveParamsForToken(token, opts) {
  if (!token) return unknown('no token');
  const maxBlock = opts && Number.isFinite(opts.asOfBlock) ? opts.asOfBlock : null;
  const key = token + '@' + (maxBlock === null ? 'latest' : maxBlock);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value;
  try {
    const swaps = await readonly.collection('raw_swaps');
    const q = { token };
    if (maxBlock !== null) q.block = { $lte: maxBlock };
    const one = await swaps.findOne(q, { projection: { venue: 1, curve_contract: 1, pool: 1 } });
    if (!one) {
      value = mockCurveParams() ||
        unknown('no swap indexed for this token, so its venue and its curve contract are both unknown');
    } else if (one.venue !== 'curve') {
      value = unknown(`this token's swaps are on venue "${one.venue}", not a launchpad bonding curve — the curve model does not apply and its constants cannot be read`);
    } else {
      const contract = String(one.curve_contract || one.pool || '');
      const code = await chainread.getCode(contract);
      const d = decodeVirtualReserve(code);
      if (d.error) {
        value = unknown(d.error);
      } else {
        // the USD price of the quote unit, from the token's own priced swaps
        const priced = await swaps.findArray(
          Object.assign({ quote_usd: { $gt: 0 } }, q),
          { projection: { block: 1, quote_usd: 1, quote_amount_raw: 1, quote_decimals: 1 }, limit: 40 }
        );
        priced.sort((a, b) => Number(b.block) - Number(a.block));
        let qu = null;
        for (const r of priced) { qu = quoteUsdPerUnit(r); if (qu) break; }
        if (!qu) {
          value = unknown('the USD price of this pool\'s quote unit could not be read from its own swaps, so V cannot be expressed in USD');
        } else {
          const V = (Number(d.raw) / Math.pow(10, qu.dec)) * qu.q;
          if (!(V > 0) || !Number.isFinite(V)) {
            value = unknown(`virtual reserve ${d.raw} converted to a non-finite USD value`);
          } else {
            value = {
              known: true, V, M0: V,
              source: `curve virtual reserve ${d.raw} READ from the contract's bytecode ` +
                      `(32-byte PUSH32 immutable at ${CURVE_V_OFFSETS.join('/')}, four copies agree), ` +
                      `converted at $${qu.q.toPrecision(6)} per quote unit from this token's own swaps; ` +
                      `M0 = V (the contract's mcap(R) = (V+R)^2/V)`,
              curve_contract: contract, v_raw: d.raw.toString(),
              quote_decimals: qu.dec, quote_usd_per_unit: qu.q
            };
          }
        }
      }
    }
  } catch (e) {
    value = unknown('indexer/node read failed: ' + (e && e.message));
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

module.exports = { curveParamsForToken, decodeVirtualReserve, quoteUsdPerUnit, unknown, mockCurveParams,
                   CURVE_V_OFFSETS, _cache: cache };
