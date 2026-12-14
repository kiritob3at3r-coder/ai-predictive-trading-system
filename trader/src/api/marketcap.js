'use strict';
/**
 * OWNER RULING 3.2 §1.2 — THE LIVE MARKET CAP.
 *
 * "Market cap = price from the latest swap × total supply. Do not use the market cap at launch.
 * Never show the same launch market cap ($4,924) for many tokens."
 *
 * ============================================================================================
 * THE ARITHMETIC, AND WHY IT NEEDS NO DECIMALS
 * ============================================================================================
 *   price per token = quote_usd / (token_amount_raw / 10^decimals)
 *   market cap      = price × (total_supply_raw / 10^decimals)
 *                   = quote_usd × total_supply_raw / token_amount_raw
 *
 * The decimals cancel. That matters because `decimals` is missing or wrong on a meaningful share of
 * tokens, and a market cap that depends on it would be wrong by factors of a thousand exactly where
 * the data is weakest. This form needs only two numbers from the swap and one from the token.
 *
 * VALIDATED AGAINST AN INDEPENDENT FIGURE. On ten tokens that also carry the indexer's own
 * `last_mcap_usd`, eight agreed within 4%. Both outliers were the indexer being STALE, not this
 * being wrong: LUCY read $73,435 here against the indexer's $168,997, and its six most recent
 * trades — different sizes, independent of each other — all priced it between $73.4k and $75.4k
 * while the indexer's figure was five minutes old. Being current is the entire point of §1.2.
 *
 * THE LATEST **NON-DUST** SWAP, and that is a deliberate refinement of "the latest swap". A $0.02
 * trade can execute at a price far from the market and would set the headline market cap for every
 * reader until the next trade. The threshold is the project's existing dust line of $1.50 (T-24).
 * When every recent swap is dust the newest one is used anyway, and the row says so.
 *
 * A MISSING PIECE IS A NULL, NEVER A SUBSTITUTE. No launch market cap stands in, because that is
 * the exact defect this replaces.
 */
const { col } = require('../db/apts');
const readonly = require('../db/readonly');

const DUST_USD = 1.50;
/** how far back to look for a priced trade before giving up */
const LOOKBACK_SWAPS = 40;

const lc = (a) => (a ? String(a).toLowerCase() : null);

/**
 * One token's live market cap.
 * @returns {{usd:number|null, at_ts:number|null, from:string, why:string|null,
 *            price_usd:number|null, supply_raw:string|null, dust_only:boolean}}
 */
async function liveMarketCap(token, { facts = null } = {}) {
  const addr = lc(token);
  const none = (why) => ({ usd: null, at_ts: null, from: 'none', why, price_usd: null,
    supply_raw: null, dust_only: false });
  if (!/^0x[0-9a-f]{40}$/.test(addr)) return none('that is not a token address');

  let f = facts;
  if (!f) {
    try {
      const F = await col('token_facts_v1');
      f = await F.findOne({ _id: addr }, { projection: { total_supply_raw: 1, supply_source: 1 } });
    } catch { f = null; }
  }
  const supplyRaw = f && f.total_supply_raw ? String(f.total_supply_raw) : null;
  if (!supplyRaw) return none('we do not know this token’s total supply yet');

  let swaps;
  try {
    const S = await readonly.collection('raw_swaps');
    swaps = await S.findArray({ token: addr, quote_usd: { $gt: 0 } },
      { sort: { ts: -1 }, limit: LOOKBACK_SWAPS,
        projection: { quote_usd: 1, token_amount_raw: 1, ts: 1, pool: 1 } });
  } catch (e) {
    return none('we could not read this token’s trades: ' + (e && e.message ? e.message : 'unknown'));
  }
  if (!swaps || !swaps.length) return none('this token has no priced trade yet');

  /* the newest non-dust trade; the newest of any size only if every one of them is dust */
  let pick = swaps.find((s) => Number(s.quote_usd) >= DUST_USD && Number(s.token_amount_raw));
  let dustOnly = false;
  if (!pick) { pick = swaps.find((s) => Number(s.token_amount_raw)); dustOnly = true; }
  if (!pick) return none('this token’s trades carry no token amount, so no price can be taken');

  let usd = null, price = null;
  try {
    const quote = Number(pick.quote_usd);
    const amt = BigInt(String(pick.token_amount_raw).replace('-', ''));
    if (amt === 0n) return none('the latest trade moved no tokens');
    const supply = BigInt(supplyRaw);
    /* the ratio is taken in BigInt first so a 27-digit supply does not lose precision, then scaled */
    const SCALE = 1000000n;
    const ratio = Number((supply * SCALE) / amt) / Number(SCALE);
    usd = quote * ratio;
    price = quote / Number(amt);
    if (!Number.isFinite(usd) || usd < 0) return none('the market cap did not come out as a number');
  } catch (e) {
    return none('the market cap could not be computed: ' + (e && e.message ? e.message : 'unknown'));
  }

  return {
    usd: Math.round(usd * 100) / 100,
    at_ts: Number(pick.ts) || null,
    from: 'latest trade × total supply',
    why: dustOnly ? 'every recent trade on this token was under $1.50, so the price comes from one of those' : null,
    price_usd: price,
    supply_raw: supplyRaw,
    dust_only: dustOnly,
  };
}

/** Many tokens at once. One supply read and one trade read per token, both indexed. */
async function liveMarketCaps(tokens) {
  const ids = [...new Set((tokens || []).map(lc).filter((t) => /^0x[0-9a-f]{40}$/.test(t)))];
  const out = new Map();
  if (!ids.length) return out;
  let factsById = new Map();
  try {
    const F = await col('token_facts_v1');
    const rows = await F.find({ _id: { $in: ids } },
      { projection: { total_supply_raw: 1, supply_source: 1 } }).toArray();
    factsById = new Map(rows.map((r) => [r._id, r]));
  } catch { /* each token then reports its own missing supply */ }
  await Promise.all(ids.map(async (id) => {
    out.set(id, await liveMarketCap(id, { facts: factsById.get(id) || null }));
  }));
  return out;
}

module.exports = { liveMarketCap, liveMarketCaps, DUST_USD };
