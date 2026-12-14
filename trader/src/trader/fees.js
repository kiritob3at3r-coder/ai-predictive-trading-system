'use strict';
/**
 * The trading fee, READ from the chain and from the indexer — never defaulted (OWNER_RULES 6.1/6.3).
 *
 * OWNER_RULES 6.3, in full:
 *   - `0x800000` (8388608) is the Uniswap v4 DYNAMIC-FEE FLAG, not a rate. It must never be
 *     divided by 1e6 and charged.
 *   - For a dynamic-fee pool the fee is MEASURED from real swaps. Where it cannot be measured the
 *     token is UNTRADEABLE — not "assume 1%".
 *   - Any fee above 10% is unknown and BLOCKS trading.
 *   - Both fee legs are charged (see trader.js _exit()).
 *
 * WHAT CHANGED (task N). The old version fell back to an assumed 1% for anything it could not
 * read, which covered 68.99% of the candidate tokens in the held-out replay, and divided
 * `pools.fee` by 1e6 whatever its value, so 8,388,608 became a fee of 838.86% and was charged on
 * paper trades. There is no assumed fee here any more: a fee is read, or measured, or the token
 * is untradeable.
 *
 * HOW A FEE IS OBTAINED, in order:
 *
 *  1. `pools.fee` in (0, 100000] millionths  ->  READ. 100000 is the 10% ceiling.
 *  2. venue "curve" (a launchpad bonding curve; 67% of held-out candidates, and the population
 *     that used to take the assumed 1%). These tokens have no `pools` row at all (OWNER_RULES
 *     6.9), so the fee is an immutable in the curve's own 10,229-byte bytecode, READ with
 *     eth_getCode. See CURVE_FEE_OFFSETS below for the width and endianness, and where they
 *     came from. The constant is priced from MEASUREMENT where a class has one, and otherwise
 *     from the contract's own stated rate `1% + v/1e4`.
 *  3. `pools.fee` == 0x800000, or 0, or above the ceiling  ->  MEASURE from real swaps (below).
 *     Measured > 10% or not measurable  ->  UNTRADEABLE.
 *
 * THE MEASUREMENT (documented on real examples in /home/apts/status/I-replay-pnl.md §N.1):
 * for two adjacent opposite-direction priced swaps in the same pool,
 *     d = ln(P_buy) - ln(P_sell) = -2 ln(1-f) + (impact of the first) + (impact of the second),
 * and the two impact terms enter with opposite signs across the two orderings, so they cancel in
 * expectation and  f_hat = median(d) / 2.  Validated against pools whose `pools.fee` is a
 * believable static tier: 0.01% -> 0.010%, 0.05% -> 0.045%, 0.25% -> 0.269%, 0.30% -> 0.308%,
 * 1.00% -> 1.013%.
 *
 * A result of this module is one of:
 *   { tradeable: true,  fee_frac, fee_bps_millionths, fee_assumed: false, fee_source }
 *   { tradeable: false, fee_frac: null, fee_reason }     <- the trader must not enter
 */
const readonly = require('../db/readonly');
const chainread = require('../api/chainread');
const { config } = require('../config');

const DYNAMIC_FLAG = 8388608;                 // 0x800000
const FEE_CEILING = 0.10;                     // OWNER_RULES 6.3
const CURVE_CODE_LEN = 10229;

/* THE FEE IMMUTABLE — WIDTH AND ENDIANNESS DETERMINED FROM THE CONTRACT, NOT ASSUMED.
 * (OWNER_RULES 3.30a defect 1, task AW.)
 *
 * WHAT WAS WRONG. This file used to read `code.slice(o*2, o*2+2)` at 1509/2906/3975/5039 —
 * two hex characters, ONE BYTE — of a value that is not one byte. 8.31% of the tradeable curve
 * contracts (1,929 of 23,203, task N) carry a constant above 255, so the read truncated: 300
 * came back as 44, 400 as 144, 500 as 244, 1000 as 232. Those numbers matched no measured class
 * and the token was refused, so the live blast radius was OVER-REFUSAL — but a constant of
 * exactly 256 truncates onto 0 and would have been priced at 1.048% where the contract says
 * 3.56%, with nothing to object.
 *
 * HOW THE TRUE ENCODING WAS ESTABLISHED, on the chain rather than by assumption:
 *   - the four sites are Solidity immutables emitted as PUSH32 operands: the byte at offset-1 is
 *     0x7f (PUSH32) on all four, on 500 of 500 sampled curve contracts. So the value is a
 *     32-BYTE BIG-ENDIAN word starting at 1478 / 2875 / 3944 / 5008 — the old offsets pointed
 *     at the last two bytes of that word, and the old read took only the last one.
 *   - the decode is checked against the contract's OWN getter `feeConstant()` 0xc1bb8901:
 *     500 of 500 sampled contracts agree EXACTLY. A little-endian read of the same bytes gives
 *     11265 where the getter says 300, so the endianness is settled by the chain too.
 *   - worked example, contract 0x1ad7dcf4170b8f508093ea8bbe19eccefae61f2f (kept as a test
 *     fixture): 1-byte read 44, 2-byte BE 300, 2-byte LE 11265, getter 300.
 *
 * THE RATE. Re-measured in task AW with the constant read whole, using the same swap-pair
 * estimator as measureFromSwaps() below, over 97 measurable contracts in 23 classes drawn from
 * the 23,418 distinct curve contracts of task N's candidate set. A weighted fit gives
 *     measured = 1.0495% + 1.04083 * v/1e4      against the contract's stated 1% + v/1e4,
 * i.e. THE `1% + v/1e4` RULE HOLDS. The earlier conclusion that it "fails by 2.7-8.7 points on
 * classes 44/144/244" was this read defect and nothing else: those were 300/400/500. The small
 * positive bias is the estimator's own residual impact, and is why a class with its own
 * measurement is priced at that measurement in preference to the formula.
 */
const CURVE_FEE_OFFSETS = [1478, 2875, 3944, 5008];
const CURVE_FEE_WORD_HEX = 64;                // 32 bytes, big-endian — a PUSH32 operand
const PUSH32 = '7f';
const CURVE_FEE_MAX = 1000000;                // beyond this the word is not a fee constant at all

/* Class medians measured on pre-holdout contracts (analysis/n/curve-fee2.mjs, re-keyed onto the
 * WHOLE constant), identical to the table task N's replay priced on
 * (analysis/n2/meta2.mjs CURVE_CLASS) so the paper book and the replay charge the same fee. */
const CURVE_FEE_BY_CONSTANT = Object.freeze({
  0:   { frac: 0.01048, contracts: 898 },
  50:  { frac: 0.01515, contracts: 7 },
  100: { frac: 0.02050, contracts: 130 },
  150: { frac: 0.02547, contracts: 7 },
  200: { frac: 0.03056, contracts: 79 },
  300: { frac: 0.04149, contracts: 10 },
  400: { frac: 0.05129, contracts: 5 },
  500: { frac: 0.06158, contracts: 10 }
});
/** The contract's own stated rate, for a class with no swap measurement of its own. */
const statedRate = (v) => 0.01 + v / 1e4;
const MIN_PAIRS = 12;                         // fewest swap pairs a measurement may rest on
const ZERO = '0x' + '0'.repeat(40);

const cache = new Map();
const TTL_MS = 10 * 60 * 1000;

function untradeable(reason) {
  return { tradeable: false, fee_frac: null, fee_bps_millionths: null, fee_assumed: false,
           fee_unknown: true, fee_source: `UNTRADEABLE: ${reason}`, fee_reason: reason };
}
function readFee(frac, source) {
  if (!(frac > 0)) return untradeable(`fee resolved to ${frac}, which is not a rate`);
  if (frac > FEE_CEILING) return untradeable(`fee ${(100 * frac).toFixed(2)}% is above the ${100 * FEE_CEILING}% ceiling — unknown (OWNER_RULES 6.3)`);
  return { tradeable: true, fee_frac: frac, fee_bps_millionths: Math.round(frac * config.fill.feeBpsDenominator),
           fee_assumed: false, fee_unknown: false, fee_source: source };
}

/**
 * TEST SEAM, and the only place in this file that yields a fee nobody read.
 *
 * It is reachable on ONE branch only: a token with **no pool and no swap indexed anywhere** — a
 * token that does not exist in rhintel at all. The mock engine (dev/mock-engine.js) invents exactly
 * that: random addresses on no chain. Without it every mock order is refused by the fee rule and
 * the harness cannot exercise the order path at all.
 *
 * Its blast radius is nil even if the flag leaked into production, because a token the live engine
 * forecasts has always been seen trading, so it never reaches this branch — it resolves through
 * `pools.fee`, a measurement, or the curve's fee immutable, and is refused there if unknown.
 *
 * Two independent conditions, either of which turns it on:
 *   - `config.engine.mode === 'mock'`, or
 *   - `APTS_TEST_FEE_STANDIN=1` in the environment (test/harness.js sets it; the pm2 ecosystem
 *     file does not).
 * With neither, an unreadable fee stays UNTRADEABLE — test/fees.test.js proves that for a real
 * token and for an address that exists nowhere. The rate it yields is labelled `MOCK ENGINE ONLY`
 * and `fee_assumed: true` on every order it touches, so it cannot be mistaken for a measurement.
 */
function mockFee() {
  if (config.engine.mode !== 'mock' && process.env.APTS_TEST_FEE_STANDIN !== '1') return null;
  return { tradeable: true, fee_frac: 0.01, fee_bps_millionths: 10000, fee_assumed: true,
           fee_unknown: false,
           fee_source: 'MOCK ENGINE ONLY: 1.00% stand-in — this token exists in no indexer at all; ' +
                       'unreachable without engine.mode "mock" or APTS_TEST_FEE_STANDIN=1' };
}

function rawToWhole(raw, decimals) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim(); let neg = false;
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  if (!/^\d+$/.test(s)) return null;
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 36) return null;
  s = s.replace(/^0+(?=\d)/, '');
  let v;
  if (d === 0) v = Number(s);
  else { const pad = s.padStart(d + 1, '0'); v = Number(pad.slice(0, pad.length - d) + '.' + pad.slice(pad.length - d)); }
  if (!Number.isFinite(v)) return null;
  return neg ? -v : v;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };

/** f_hat from a pool's own real swaps. Returns { frac, pairs } or null. */
async function measureFromSwaps(pool, maxBlock) {
  if (!pool) return null;
  const swaps = await readonly.collection('raw_swaps');
  const q = { pool };
  if (Number.isFinite(maxBlock)) q.block = { $lt: maxBlock };
  const docs = await swaps.find(q, { projection: { block: 1, log_index: 1, direction: 1, quote_usd: 1,
    token_amount_raw: 1, token_decimals: 1 }, limit: 2000 }).toArray();
  const sw = docs.map((x) => {
    const whole = rawToWhole(x.token_amount_raw, x.token_decimals);
    return { b: Number(x.block), li: Number(x.log_index) || 0, dir: x.direction,
             p: (x.quote_usd > 0 && whole) ? x.quote_usd / Math.abs(whole) : null };
  }).filter((s) => s.p > 0 && (s.dir === 'buy' || s.dir === 'sell'))
    .sort((a, b) => (a.b - b.b) || (a.li - b.li));
  const d = [];
  for (let i = 0; i + 1 < sw.length; i++) {
    const a = sw[i], c = sw[i + 1];
    if (a.dir === c.dir) continue;
    if (c.b - a.b > 50) continue;                 // too far apart to bracket the same price
    const buy = a.dir === 'buy' ? a : c, sell = a.dir === 'sell' ? a : c;
    d.push(Math.log(buy.p / sell.p));
  }
  if (d.length < MIN_PAIRS) return null;
  return { frac: median(d) / 2, pairs: d.length };
}

/**
 * Decode the curve's fee immutable from deployed bytecode. Pure — no I/O — so the decode itself
 * is testable offline against a real contract's captured code (test/fixtures/curve-contracts.json).
 * @returns { v } on success, or { error } — never a default.
 */
function decodeCurveFeeConstant(code) {
  if (!code) return { error: 'bonding curve bytecode could not be read from the node' };
  if (code.length / 2 !== CURVE_CODE_LEN) {
    return { error: `bonding curve has an unrecognised implementation (${code.length / 2} bytes, expected ${CURVE_CODE_LEN})` };
  }
  // The four sites must each be a PUSH32 operand; if they are not, this is not the layout the
  // offsets were established on, and the value is UNKNOWN rather than whatever the bytes say.
  const notPushed = CURVE_FEE_OFFSETS.filter((o) => code.slice((o - 1) * 2, o * 2).toLowerCase() !== PUSH32);
  if (notPushed.length) {
    return { error: `bonding curve fee immutable is not a PUSH32 operand at offset(s) ${notPushed.join('/')} — layout unrecognised, fee UNKNOWN` };
  }
  let vals;
  try {
    vals = CURVE_FEE_OFFSETS.map((o) => BigInt('0x' + code.slice(o * 2, o * 2 + CURVE_FEE_WORD_HEX)));
  } catch (e) {
    return { error: 'bonding curve fee immutable could not be decoded from the bytecode' };
  }
  if (!vals.every((x) => x === vals[0])) {
    return { error: `bonding curve fee immutable disagrees across its four copies (${vals.join('/')})` };
  }
  if (vals[0] > BigInt(CURVE_FEE_MAX)) {
    return { error: `bonding curve fee immutable is ${vals[0]}, far beyond any rate — unknown` };
  }
  return { v: Number(vals[0]) };
}

/** The curve's fee immutable, READ from the deployed bytecode. */
async function curveFee(curveContract) {
  const code = await chainread.getCode(curveContract);
  const d = decodeCurveFeeConstant(code);
  if (d.error) return untradeable(d.error);
  const hit = CURVE_FEE_BY_CONSTANT[d.v];
  if (hit) {
    return readFee(hit.frac, `bonding curve fee constant ${d.v} read whole (32-byte PUSH32 immutable, four copies agree) ` +
      `with eth_getCode; that class measures ${(100 * hit.frac).toFixed(3)}% on ${hit.contracts} pre-holdout curve contracts`);
  }
  return readFee(statedRate(d.v), `bonding curve fee constant ${d.v} read whole (32-byte PUSH32 immutable, four copies agree) ` +
    `with eth_getCode; no swap measurement for this class, priced at the contract's own stated rate ` +
    `1% + ${d.v}/1e4 = ${(100 * statedRate(d.v)).toFixed(3)}%`);
}

async function feeForToken(token, opts) {
  if (!token) return untradeable('no token');
  const maxBlock = opts && Number.isFinite(opts.asOfBlock) ? opts.asOfBlock : null;
  const key = token + '@' + (maxBlock === null ? 'latest' : maxBlock);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value;
  try {
    const tokens = await readonly.collection('tokens');
    const doc = await tokens.findOneNormalized({ _id: token }, { projection: { pools: 1, first_liquidity: 1 } });
    const poolId = doc && ((Array.isArray(doc.pools) && doc.pools[0]) || (doc.first_liquidity && doc.first_liquidity.pool));
    let pool = null;
    if (poolId) {
      const pools = await readonly.collection('pools');
      pool = await pools.findOneNormalized({ _id: poolId }, { projection: { fee: 1, hooks: 1, venue: 1 } });
    }

    if (pool && Number.isFinite(Number(pool.fee))) {
      const fee = Number(pool.fee);
      const hooked = pool.hooks && String(pool.hooks).toLowerCase() !== ZERO;
      if (fee === DYNAMIC_FLAG) {
        // THE FLAG IS NOT A RATE. Measure, or refuse.
        const m = await measureFromSwaps(poolId, maxBlock);
        value = m
          ? readFee(m.frac, `v4 dynamic-fee flag 0x800000: MEASURED ${(100 * m.frac).toFixed(3)}% from ${m.pairs} real swap pairs`)
          : untradeable('v4 dynamic-fee flag 0x800000 and the fee could not be measured from real swaps');
      } else if (fee > 0 && fee / config.fill.feeBpsDenominator <= FEE_CEILING) {
        value = readFee(fee / config.fill.feeBpsDenominator, `pools.fee=${fee} read (${(fee / 1e4).toFixed(2)}%${hooked ? ', hooked' : ''})`);
      } else if (fee > 0) {
        const m = await measureFromSwaps(poolId, maxBlock);
        value = m && m.frac > 0 && m.frac <= FEE_CEILING
          ? readFee(m.frac, `pools.fee=${fee} is above the ceiling and is not a rate; MEASURED ${(100 * m.frac).toFixed(3)}% from ${m.pairs} real swap pairs`)
          : untradeable(`pools.fee=${fee} resolves to ${(fee / 1e4).toFixed(1)}%, above the 10% ceiling, and the real fee could not be measured`);
      } else {
        const m = await measureFromSwaps(poolId, maxBlock);
        value = m && m.frac > 0
          ? readFee(m.frac, `pools.fee is 0${hooked ? ' behind a hook' : ''}; MEASURED ${(100 * m.frac).toFixed(3)}% from ${m.pairs} real swap pairs`)
          : untradeable(`pools.fee is 0${hooked ? ' behind a hook' : ''} and the real fee could not be measured`);
      }
    } else {
      // no pools row: read the venue off the token's own swaps
      const swaps = await readonly.collection('raw_swaps');
      const one = await swaps.findOne({ token }, { projection: { pool: 1, venue: 1, curve_contract: 1 } });
      if (!one) value = mockFee() || untradeable('no pool and no swap indexed for this token');
      else if (one.venue === 'curve') value = await curveFee(String(one.curve_contract || one.pool));
      else {
        const pools = await readonly.collection('pools');
        const p2 = await pools.findOneNormalized({ _id: one.pool }, { projection: { fee: 1, venue: 1 } });
        const f2 = p2 && Number(p2.fee);
        if (Number.isFinite(f2) && f2 > 0 && f2 / config.fill.feeBpsDenominator <= FEE_CEILING) {
          value = readFee(f2 / config.fill.feeBpsDenominator, `pools.fee=${f2} read from the pool this token's swaps use`);
        } else {
          const m = await measureFromSwaps(one.pool, maxBlock);
          value = m && m.frac > 0 && m.frac <= FEE_CEILING
            ? readFee(m.frac, `no readable pool fee; MEASURED ${(100 * m.frac).toFixed(3)}% from ${m.pairs} real swap pairs`)
            : untradeable('no readable pool fee and the real fee could not be measured');
        }
      }
    }
  } catch (e) {
    value = untradeable('indexer/node read failed: ' + (e && e.message));
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

module.exports = { feeForToken, measureFromSwaps, curveFee, decodeCurveFeeConstant, readFee, untradeable,
                   statedRate, DYNAMIC_FLAG, FEE_CEILING, CURVE_CODE_LEN, CURVE_FEE_OFFSETS,
                   CURVE_FEE_BY_CONSTANT, _cache: cache };
