'use strict';
/**
 * GET /api/live  —  everything the Live cockpit draws, in one response.
 *
 * Ruling 3.2 §9.1 asks for the site's existing live channel, or failing that one endpoint polled
 * every 2 seconds. The existing channel is the public WebSocket in `ws.js`, and it cannot carry this
 * page: it is deliberately read-only for clients ("the public socket is read-only for clients"), it
 * broadcasts every frame to every connected client, and its message set is fixed by CONTRACT §3 and
 * measured in status/C2.md. Pushing a cockpit frame through it would send this page's payload to
 * everyone reading the current Live. So this is §9.1's fallback, with the name the ruling itself
 * gives it. It adds no other surface: one read-only GET, behind the same rate limiter, reading the
 * same databases, changing no existing route. §9.1 says to check with the owner before adding
 * anything new to the server, so it is called out in the §10.6 report for approval.
 *
 * WHY ONE ENDPOINT MATTERS HERE, beyond tidiness: the REST limiter allows 60 requests a minute per
 * IP. A 2-second poll is 30 a minute, so one endpoint fits with room to spare and two would sit on
 * the limit. The page therefore gets everything in one body, including the analyst sentences for
 * whichever token it currently has in focus (`?focus=<token>`), rather than fetching those
 * separately when the focus changes.
 *
 * WHERE THE NUMBERS COME FROM, and the two choices worth stating:
 *
 *   - New tokens come from `token_facts_v1.first_trade_ts`, not `token_state_v4.launch_block`. The
 *     labeller reaches a token p50 393 seconds after its first trade, so a page built on it cannot
 *     honestly say "first seen in the last 30 minutes" (§5.2) nor show a 60-second check rate
 *     (§3.1). `token_facts_v1` is filled by pool-based discovery within a couple of seconds.
 *
 *   - Checks come from `token_livechecks_v1`, the display-only live evaluation added by the §1.3
 *     amendment, NOT from the 300-second checklist the paper trader reads. The amendment is explicit
 *     that Live shows the live checks and that no paper strategy, filter or label may read them. This
 *     module therefore reads the live checks, and the one thing it writes is its own record of which
 *     tokens have qualified for Worth a look (`apts.wal_history_v1`, added for polish §4). It writes
 *     to nothing else: no check, filter, label, arm, counting period or paper position.
 */
const { col } = require('../db/apts');
const readonly = require('../db/readonly');
const scams = require('./scams2');
const alerts = require('./dangeralerts');
const odds = require('./odds');
const mcap = require('./marketcap');

const lc = (x) => (x == null ? null : String(x).toLowerCase());
const num = (x) => (x == null ? null : Number(x));
const nowS = () => Math.floor(Date.now() / 1000);
const usd = (v) => (Number.isFinite(v) ? Math.round(v) : null);
const DUST_USD = 1.50;

/*
 * DECIMALS, READ SAFELY. `Number(null)` is 0 and `Number.isFinite(0)` is true, so testing the
 * CONVERTED value accepts a missing field as "0 decimals". That is not a harmless slip here: a token
 * amount divided by 10^0 instead of 10^18 made the price of an open position come out at 6.8e-23
 * dollars, its value round to $0.00, and every open position on the page read as down 100% when the
 * one I checked by hand was in fact up. The same mistake had already turned a null depth into
 * "$0 liquidity". The field is checked before it is converted, in one place, so there is one copy of
 * it to get right.
 */
const decOf = (v, fallback = 18) => {
  if (v == null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 36 ? n : fallback;
};
const QUIET_S = 900;
/* §2.2: the indexer's own vocabulary for a token that went bad — `token_fate_v3.state` */
const BAD_FATES = ['rugged', 'dev_dump', 'dumped', 'insider_dump', 'dev_large_sell'];                 /* §1.3 amendment: no non-dust trade for 15 minutes is "quiet" */
const CORE_MAX = 80;                 /* §5.2 */
const WAL_MAX = 7;                   /* §4.1 */
const CORE_WINDOW_S = 1800;          /* §5.2: first seen in the last 30 minutes */

/* a short cache, because a 2-second poll from several tabs should not mean several of every query */
/*
 * A SHORT CACHE, AND A LONGER ONE FOR THE PASS THAT COSTS THE TIME.
 * The page polls every two seconds (§9.1) and the whole assembly measured 1,990 ms, nearly all of it
 * the one pass over fifteen minutes of trades across a couple of hundred pools. A 1.2-second cache
 * therefore expired just before every poll and the page paid full price each time. The heavy pass is
 * given its own 2.5-second life so a two-second poll usually finds it warm; everything else keeps the
 * short one. Nothing here is older than one poll, which is what the page already assumes.
 */
const CACHE_MS = 1200;
const HEAVY_CACHE_MS = 2500;
const cache = new Map();
const actCache = new Map();          /* pool -> its recent-trade picture, cached on its own */
async function cached(key, fn, ttl) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (ttl || CACHE_MS)) return hit.v;
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  /* the map is keyed by the pool list, which changes as tokens arrive, so old keys must not pile up */
  if (cache.size > 64) {
    const cut = Date.now() - 60000;
    for (const [k, h] of cache) if (h.at < cut) cache.delete(k);
  }
  return v;
}

const startOfUtcDay = () => {
  const d = new Date();
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000);
};

function shortAddr(a) {
  const s = String(a || '');
  return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

function ageWords(s) {
  if (s == null || !Number.isFinite(s)) return 'age not known yet';
  if (s < 60) return `${Math.round(s)}s old`;
  if (s < 3600) return `${Math.round(s / 60)} min old`;
  if (s < 86400) return `${(s / 3600).toFixed(1)} h old`;
  return `${Math.round(s / 86400)} days old`;
}

module.exports = { shortAddr, ageWords, lc, nowS, usd, DUST_USD, QUIET_S, CORE_MAX, WAL_MAX,
  CORE_WINDOW_S, startOfUtcDay, cached, col, readonly, scams, alerts, odds, mcap, num };

/* ============================================================================================== *
 * POOL-SIDE ACTIVITY, BECAUSE THE PAGE IS ABOUT TOKENS THAT ARE SECONDS OLD
 * ==============================================================================================
 * The §1.3 amendment's quiet rule, §4.1's "at least one non-dust trade in the last 15 minutes",
 * §5.5's distinct non-dust buyers and §6.1(c)'s first thirty buyers all need the recent trades of a
 * very new token. Asking `raw_swaps` for `{token: ...}` cannot answer that: `token` is written by
 * `rh-enrich` about fourteen seconds after the trade, so the newest tokens look as if they have never
 * traded. Measured on eight tokens with no recorded trade: the four younger than about 130 seconds
 * had trades that only a pool query could see.
 *
 * What a swap carries AT INGEST, however, is enough:
 *     pool · ts · block · direction · attributed_wallet · amount0_raw · amount1_raw · liquidity
 * and only `token`, `token_amount_raw`, `quote_asset` and `quote_usd` wait for enrichment. There is
 * an index on `{pool: 1, ts: -1}`. So every one of those questions is answerable immediately, by
 * pool, and this module asks by pool.
 *
 * DUST WITHOUT A PRICE. Dust is a dollar test and `quote_usd` is enriched, so for the freshest trades
 * it is absent. Rather than treat an unpriced trade as dust (which would wrongly quieten live
 * tokens) or as non-dust (which would wrongly promote them), the quote amount is taken from
 * `amount0_raw`/`amount1_raw` — present at ingest — and converted with the newest price this quote
 * asset has been seen at. If no price for that quote is available at all, the trade is counted as
 * "not known", and a token whose only trades are unpriced is never asserted to be quiet.
 */

/** the newest USD price per unit of each quote asset, from the newest priced swaps */
async function quotePrices() {
  return cached('quote_prices', async () => {
    const S = await readonly.collection('raw_swaps');
    const tip = await chainTipBlock();
    if (tip == null) return new Map();
    /* 20 minutes of blocks is plenty to find a price for every quote asset in real use */
    const rows = await S.findArray(
      { block: { $gte: tip - 12000 }, quote_usd: { $gt: 0 } },
      { projection: { quote_asset: 1, quote_amount_raw: 1, quote_decimals: 1, quote_usd: 1, ts: 1 },
        sort: { ts: -1 }, limit: 4000 });
    const out = new Map();
    for (const r of rows) {
      const q = lc(r.quote_asset);
      if (!q || out.has(q)) continue;                 /* rows arrive newest first */
      const dec = Number(r.quote_decimals);
      const raw = String(r.quote_amount_raw || '0').replace('-', '');
      if (!Number.isFinite(dec) || raw === '0') continue;
      const units = Number(raw) / Math.pow(10, dec);
      const price = Number(r.quote_usd) / units;
      if (Number.isFinite(price) && price > 0) out.set(q, { price, decimals: dec, ts: Number(r.ts) });
    }
    return out;
  });
}

async function chainTipBlock() {
  return cached('tip', async () => {
    try {
      const S = await readonly.collection('raw_swaps');
      const r = await S.findArray({}, { projection: { block: 1 }, sort: { block: -1 }, limit: 1 });
      return r && r[0] ? Number(r[0].block) : null;
    } catch { return null; }
  });
}

/**
 * For a set of pools, the recent trade picture, in ONE pass over the last 15 minutes of blocks.
 * Returns pool -> { last_ts, last_nondust_ts, unpriced_recent, buyers (Set), buys, sells,
 *                   buy_usd, sell_usd, biggest_sell_usd, liquidity_raw, first_buyers (ordered) }
 */
async function poolActivity(pools, { windowS = QUIET_S } = {}) {
  const want = new Set(pools.filter(Boolean).map(lc));
  const out = new Map();
  if (!want.size) return out;
  /*
   * CACHED PER POOL, NOT PER POOL LIST.
   * Keying this on the whole list looked like caching and was not: a single new token changes the
   * list, so the key changed on nearly every poll and the page paid the full 1.7 s every two
   * seconds. Each pool's own picture is cached instead, and a poll queries only the pools whose
   * picture has gone stale — which, once the page is warm, is the handful that have just traded.
   */
  const fresh = new Set();
  const now0 = Date.now();
  for (const p of want) {
    const h = actCache.get(p);
    if (h && now0 - h.at < HEAVY_CACHE_MS && h.windowS === windowS) { out.set(p, h.entry); fresh.add(p); }
  }
  const need = [...want].filter((p) => !fresh.has(p));
  if (!need.length) return out;
  return (async () => {
    const S = await readonly.collection('raw_swaps');
    const prices = await quotePrices();
    const poolsCol = await readonly.collection('pools');
    const poolRows = await poolsCol.findArray({ _id: { $in: need } },
      { projection: { token0: 1, token1: 1, quote_asset: 1 } });
    const quoteOf = new Map(poolRows.map((p) => [lc(p._id), lc(p.quote_asset)]));
    const since = nowS() - windowS;
    const tenMinAgo = nowS() - 600;
    const rows = await S.findArray(
      { pool: { $in: need }, ts: { $gte: since } },
      { projection: { pool: 1, ts: 1, direction: 1, attributed_wallet: 1, initiator: 1,
        amount0_raw: 1, amount1_raw: 1, quote_usd: 1, quote_asset: 1, token0: 1, token1: 1 },
        sort: { ts: 1 } });
    for (const r of rows) {
      const p = lc(r.pool);
      let e = out.get(p);
      if (!e) {
        e = { last_ts: null, last_nondust_ts: null, unpriced_recent: 0, buyers: new Set(),
          buys: 0, sells: 0, buy_usd: 0, sell_usd: 0, biggest_sell_usd: 0, first_buyers: [], _buyerFirst: new Map(),
          /* §7.1 asks Flow for the LAST TEN MINUTES, which is a different window from the fifteen
           * the quiet rule uses, so both are accumulated in the one pass rather than querying twice */
          buys_10m: 0, sells_10m: 0, buy_usd_10m: 0, sell_usd_10m: 0, biggest_sell_usd_10m: 0,
          dust_10m: 0,
          /* the newest non-dust trade's two legs, kept so the live market cap can be computed from
           * the same pass: the dollars paid and the raw token amount they bought. `token_amount_raw`
           * is enriched and so absent on a fresh trade, but the token leg is `amount0_raw` or
           * `amount1_raw` — whichever is not the quote — and both are there at ingest. */
          px_usd: null, px_token_raw: null, px_ts: null, liquidity_raw: null };
        out.set(p, e);
      }
      const ts = Number(r.ts);
      if (e.last_ts == null || ts > e.last_ts) e.last_ts = ts;
      /*
       * WHICH SIDE THE TRADE IS, WITHOUT WAITING FOR THE ENRICHER.
       * `direction` reads "unpriced" at the tip and only becomes buy/sell once `rh-enrich` has been
       * through — measured at the chain tip, 113 of 113 swaps said "unpriced" — so it is useless for
       * the tokens this page is about. The sign of the quote leg answers it at ingest: quote flowing
       * INTO the pool is a buy of the token. Checked against the enricher's own `direction` on 1,151
       * enriched swaps, the sign rule agreed on 1,151 of them, so this is the same answer earlier,
       * not a different one.
       */
      const pr0 = poolRows.find((x) => lc(x._id) === p);
      const qAsset = lc(r.quote_asset) || quoteOf.get(p);
      let isBuy = false, isSell = false;
      if (pr0 && qAsset) {
        const qIsToken0 = lc(pr0.token0) === qAsset;
        const rawSigned = String((qIsToken0 ? r.amount0_raw : r.amount1_raw) ?? '');
        if (rawSigned !== '' && rawSigned !== 'null') {
          const neg = rawSigned.trim().startsWith('-');
          const zero = /^-?0*$/.test(rawSigned.trim());
          if (!zero) { isBuy = !neg; isSell = neg; }
        }
      }
      if (!isBuy && !isSell) {
        const d = String(r.direction || '').toLowerCase();   /* the enriched answer, where it exists */
        isBuy = d === 'buy'; isSell = d === 'sell';
      }
      /* the dollar size: the enriched figure when it is there, else from the raw amounts */
      let dollars = Number(r.quote_usd);
      if (!Number.isFinite(dollars)) {
        const q = lc(r.quote_asset) || quoteOf.get(p);
        const px = q ? prices.get(q) : null;
        const pr = poolRows.find((x) => lc(x._id) === p);
        if (px && pr && Number.isFinite(px.decimals)) {
          /* which side is the quote decides which raw amount is the dollar leg; the decimals come
           * from the enriched rows the price itself was read from, not from an assumption, because a
           * six-decimal stablecoin quote read as eighteen would under-read a trade by a trillion */
          const qIsToken0 = lc(pr.token0) === q;
          const raw = String((qIsToken0 ? r.amount0_raw : r.amount1_raw) ?? '0').replace('-', '');
          const units = Number(raw) / Math.pow(10, px.decimals);
          const v = units * px.price;
          if (Number.isFinite(v)) dollars = v;
        }
      }
      if (!Number.isFinite(dollars)) {
        e.unpriced_recent++;
        if (ts >= tenMinAgo) e.dust_10m++;
        continue;
      }
      if (dollars < DUST_USD && ts >= tenMinAgo) e.dust_10m++;
      if (dollars >= DUST_USD) {
        if (e.last_nondust_ts == null || ts > e.last_nondust_ts) e.last_nondust_ts = ts;
        if (e.px_ts == null || ts >= e.px_ts) {
          const prx = poolRows.find((x) => lc(x._id) === p);
          const qa = lc(r.quote_asset) || quoteOf.get(p);
          if (prx && qa) {
            const qIs0 = lc(prx.token0) === qa;
            const tokRaw = String((qIs0 ? r.amount1_raw : r.amount0_raw) ?? '').replace('-', '');
            if (tokRaw && /^[0-9]+$/.test(tokRaw) && tokRaw !== '0') {
              e.px_usd = dollars; e.px_token_raw = tokRaw; e.px_ts = ts;
            }
          }
        }
        const w = lc(r.attributed_wallet) || lc(r.initiator);
        if (isBuy && w) {
          e.buyers.add(w);
          const seen = e._buyerFirst.get(w);
          if (seen == null || ts < seen) e._buyerFirst.set(w, ts);
        }
      }
      if (r.liquidity != null) e.liquidity_raw = String(r.liquidity);
      /*
       * §3.4 — THE COUNTS AND THE MONEY MUST BE THE SAME TRADES.
       * Flow read "9 buys against 3 sells, $0 in and $0 out": the counts included every trade while
       * the dollars came only from trades big enough to matter, so a token traded entirely in dust
       * showed nine buys and no money. Only NON-DUST trades are counted here, and their dollars are
       * what is summed. Trades too small to price are counted separately as `dust_10m`, which is what
       * the sentence says when there is nothing else to say.
       */
      if (dollars < DUST_USD) continue;
      const in10m = ts >= tenMinAgo;
      if (isBuy) {
        e.buys++; e.buy_usd += dollars;
        if (in10m) { e.buys_10m++; e.buy_usd_10m += dollars; }
      }
      if (isSell) {
        e.sells++; e.sell_usd += dollars;
        if (dollars > e.biggest_sell_usd) e.biggest_sell_usd = dollars;
        if (in10m) {
          e.sells_10m++; e.sell_usd_10m += dollars;
          if (dollars > e.biggest_sell_usd_10m) e.biggest_sell_usd_10m = dollars;
        }
      }
    }
    /* the first thirty non-dust buyers, in the order they actually bought */
    for (const e of out.values()) {
      if (!e._buyerFirst) continue;
      e.first_buyers = [...e._buyerFirst.entries()].sort((a, b) => a[1] - b[1]).slice(0, 30).map((x) => x[0]);
      delete e._buyerFirst;
    }
    /* a pool with no trade in the window still gets an entry, so it is not re-queried every poll */
    for (const p of need) {
      if (!out.has(p)) {
        out.set(p, { last_ts: null, last_nondust_ts: null, unpriced_recent: 0, buyers: new Set(),
          buys: 0, sells: 0, buy_usd: 0, sell_usd: 0, biggest_sell_usd: 0, first_buyers: [],
          buys_10m: 0, sells_10m: 0, buy_usd_10m: 0, sell_usd_10m: 0, biggest_sell_usd_10m: 0,
          px_usd: null, px_token_raw: null, px_ts: null, liquidity_raw: null });
      }
      actCache.set(p, { at: Date.now(), windowS, entry: out.get(p) });
    }
    if (actCache.size > 4000) {
      const cut = Date.now() - 120000;
      for (const [k, h] of actCache) if (h.at < cut) actCache.delete(k);
    }
    return out;
  })();
}

module.exports.quotePrices = quotePrices;
module.exports.chainTipBlock = chainTipBlock;
module.exports.poolActivity = poolActivity;

/* ============================================================================================== *
 * THE TOKEN SET THE PAGE DRAWS, AND EVERYTHING KNOWN ABOUT EACH ONE
 * ============================================================================================== */

/** every pool either side of these tokens, in one read */
async function poolsOf(tokens) {
  const P = await readonly.collection('pools');
  const rows = await P.findArray({ $or: [{ token0: { $in: tokens } }, { token1: { $in: tokens } }] },
    { projection: { token0: 1, token1: 1, quote_asset: 1, created_ts: 1, venue: 1 } });
  const byToken = new Map();
  for (const p of rows) {
    const q = lc(p.quote_asset);
    for (const side of [lc(p.token0), lc(p.token1)]) {
      if (!side || side === q) continue;
      if (!byToken.has(side)) byToken.set(side, []);
      byToken.get(side).push(lc(p._id));
    }
  }
  return { byToken, rows };
}

/** the live market cap from the newest non-dust trade in any of a token's pools */
function mcapFrom({ supplyRaw, act, pools }) {
  if (!supplyRaw) return { usd: null, why: 'its total supply is not known yet' };
  let best = null;
  for (const p of pools || []) {
    const e = act.get(p);
    if (e && e.px_ts != null && (!best || e.px_ts > best.px_ts)) best = e;
  }
  if (!best) return { usd: null, why: 'no trade big enough to price it yet' };
  try {
    const SCALE = 1000000n;
    const amt = BigInt(best.px_token_raw);
    if (amt === 0n) return { usd: null, why: 'its priced trade bought no tokens' };
    const ratio = Number((BigInt(String(supplyRaw)) * SCALE) / amt) / Number(SCALE);
    const v = best.px_usd * ratio;
    return Number.isFinite(v) ? { usd: v, why: null, at: best.px_ts }
      : { usd: null, why: 'its price worked out to no number' };
  } catch (e) { return { usd: null, why: 'its supply or amount could not be read as a number' }; }
}

/** the §1.3-amendment live checks, folded into what the page needs to say */
function checksOf(row) {
  if (!row) return { state: 'scanning', passed: null, total: null, failed: null, refused_by: null,
    headline: 'checks have not finished', reason: 'its checks have not finished yet', evaluated_at: null,
    f7_state: null, available: null };
  if (row.available !== true || !row.checklist) {
    return { state: 'scanning', passed: null, total: null, failed: null, unresolved: null, refused_by: null,
      headline: 'checks could not run', reason: row.why || row.refused_by || 'its checks could not run',
      evaluated_at: row.evaluated_at_ts || null, f7_state: null, available: false };
  }
  const ck = row.checklist;
  const checks = Array.isArray(ck.checks) ? ck.checks : [];
  const total = checks.length;
  /*
   * `ck.passed` IS A BOOLEAN — `passed: red.length === 0` in lib-safety-checklist.mjs, meaning
   * "nothing failed". Reading it as a count made `Number(true)` into 1, so every token with no
   * failures displayed "1 of 8 checks passed". The count is counted.
   */
  const passed = checks.filter((c) => c.state === 'pass').length;
  const failed = checks.filter((c) => c.state === 'fail').length;
  /*
   * A CHECK THAT COULD NOT BE MEASURED HAS NOT PASSED.
   * F-1 reports "unmeasurable" when there are too few non-dust buys to read a depth — it is neither a
   * pass nor a fail, and the checklist counts it separately for that reason. Counting only failures
   * put tokens whose depth could not be measured under a panel headed "passed every check", which is
   * a claim the data does not support. §4.1 admits a token that "passes every safe-entry check", so
   * an unresolved check keeps it out, and the page says the checks are incomplete rather than clean.
   */
  /*
   * WHICH UNRESOLVED CHECKS ACTUALLY BLOCK. The checklist's own `unresolved_count` is
   * "unmeasurable or unchecked", and neither of the two things it sweeps together belongs here:
   *   - F-9 reports `not_applicable` for a token that is not on a launchpad curve, and §4.1 asks for
   *     F-9 "for launchpad tokens" — a check that does not apply has not gone unanswered;
   *   - F-7 is `unchecked` by design. The owner's standing rule is that the sell check is display
   *     only and must not enter any arm's eligibility until they say so, so it cannot gate this
   *     either.
   * What does block is a check that applies and could not be answered — F-1, F-3 or F-4 reporting
   * `unmeasurable`. Those are the ones that make "passes every safe-entry check" untrue.
   */
  let unresolved = checks.filter((c) => c.state === 'unmeasurable' && c.id !== 'F-7').length;
  /*
   * SECOND REVIEW §1.1 — A CHECK THAT COULD NOT HAVE BEEN MEASURED IS NOT A PASS.
   *
   * F-3 ("the deployer group holds under 20%"), F-5 ("the deployer did not create N other tokens")
   * and F-6 ("no scam history for the deployer or its funder") are all questions about the CREATOR.
   * Read in `lib-safe-entry.mjs`: F-3 builds its group with `if (deployer) group.add(deployer)`, F-6
   * loops `for (const w of [deployer, funder].filter(Boolean))`, and F-5 returns `pass: true`
   * outright when there is no deployer. So with no creator there is nothing to find, nothing is
   * found, and all three report "pass" — a vacuous pass, exactly what the owner suspected.
   *
   * The filters are not changed: they are the paper trader's, and changing them is forbidden. What
   * changes is what the PAGE is willing to call a pass. Where the creator could not be resolved,
   * these three are reported as not measured, and §4.1 will not admit the token.
   */
  const creatorChecks = ['F-3', 'F-5', 'F-6'];
  const creatorUnknown = row.creator == null;
  const vacuous = creatorUnknown
    ? checks.filter((c) => creatorChecks.includes(c.id) && c.state === 'pass').map((c) => c.id)
    : [];
  unresolved += vacuous.length;
  const firstFail = checks.find((c) => c.state === 'fail');
  const firstUnres = checks.find((c) => c.state === 'unmeasurable' && c.id !== 'F-7');
  return {
    state: failed > 0 ? 'failed' : (unresolved > 0 ? 'unresolved' : 'passed'),
    passed: passed - vacuous.length, total, failed, unresolved,
    creator: row.creator || null, creator_how: row.creator_how || null,
    funder: row.funder || null,
    vacuous,
    creator_unknown: creatorUnknown,
    refused_by: row.refused_by || (firstFail ? firstFail.id : null),
    headline: ck.headline || null,
    reason: failed > 0 && firstFail ? (firstFail.detail || firstFail.name)
      : vacuous.length ? `${vacuous.join(', ')} could not be measured: the creator is not resolved`
        : unresolved > 0 && firstUnres ? (firstUnres.detail || `${firstUnres.id} could not be measured`)
          : `All ${total} checks passed`,
    evaluated_at: row.evaluated_at_ts || null,
    f7_state: ck.f7_state || null,
    f7_missing: Boolean(ck.f7_missing),
    checks,
    available: true,
  };
}

/** the dollar depth F-1 measured, which is the liquidity the page shows */
function depthUsdOf(row) {
  if (!row) return null;
  /*
   * `Number(null)` is 0 and `Number.isFinite(0)` is true, so testing the converted value let a depth
   * that was never measured reach the page as "$0 liquidity" — a measured zero and an unmeasured
   * nothing are different claims, and F-1 reports "unmeasurable" precisely to keep them apart. The
   * field is tested before it is converted.
   */
  if (row.liquidity_usd != null && Number.isFinite(Number(row.liquidity_usd))) return Number(row.liquidity_usd);
  if (!row.checklist || !Array.isArray(row.checklist.checks)) return null;
  const f1 = row.checklist.checks.find((c) => c.id === 'F-1');
  if (!f1) return null;
  if (Number.isFinite(f1.depth_usd)) return Number(f1.depth_usd);
  /* F-1's own words carry the depth when the field is not stored: "on a <method> depth of $X" */
  const m = /depth of \$([0-9][0-9,]*(?:\.[0-9]+)?)/.exec(String(f1.detail || f1.internal_note || ''));
  return m ? Number(m[1].replace(/,/g, '')) : null;
}

module.exports.poolsOf = poolsOf;
module.exports.mcapFrom = mcapFrom;
module.exports.checksOf = checksOf;
module.exports.depthUsdOf = depthUsdOf;

/**
 * The tokens the page draws, with everything §4, §5 and §7 need about each.
 *
 * §5.2 is "every token first seen in the last 30 minutes, plus whatever is in Worth a look, at most
 * 80, dropping the oldest that are not in Worth a look". Worth a look reaches back 24 hours (§4.1),
 * so the candidate set is the half-hour window plus the day's tokens that still have a live check,
 * and the qualifying test decides which of the latter stay.
 */
async function tokenSet() {
  /*
   * The whole assembly is cached for one poll interval. Its parts were each cached already, but the
   * assembly around them — the facts query, the live-check query, the pools lookup and the stitching
   * — ran in full on every request, and with several tabs open that is the same work several times
   * over for an answer that cannot differ. Two seconds is the page's own refresh rate, so nothing
   * here is ever staler than one tick.
   */
  return cached('tokenSet', () => tokenSetNow(), 2000);
}

async function tokenSetNow() {
  const now = nowS();
  const FACTS = await col('token_facts_v1');
  const CHK = await col('token_livechecks_v1');

  const FACTS_PROJ = { projection: { first_trade_ts: 1, name: 1, symbol: 1, total_supply_raw: 1, decimals: 1 } };

  /* the core: everything first seen in the last half hour (§5.2) */
  const fresh = await FACTS.find({ first_trade_ts: { $gte: now - CORE_WINDOW_S } }, FACTS_PROJ)
    .sort({ first_trade_ts: -1 }).limit(400).toArray();

  /*
   * The older half of the candidate set is NOT "every token of the last 24 hours". §5.2 puts only the
   * half-hour window and Worth a look on the core, and §4.1 admits a token to Worth a look only if it
   * passes every check and has traded in the last fifteen minutes. So the older candidates are asked
   * for by those conditions rather than by age alone. Sweeping all 24 hours and filtering afterwards
   * cost 596 tokens and 4.9 seconds an assembly, which a two-second poll cannot afford; asking the
   * question properly leaves the tokens that can actually appear.
   */
  const passing = await CHK.find(
    { available: true, refused_by: null, gone_quiet: false, first_trade_ts: { $gte: now - 86400 } },
    { projection: { _id: 1 } }).limit(400).toArray();
  const olderIds = passing.map((r) => lc(r._id));
  const dayOld = olderIds.length
    ? await FACTS.find({ _id: { $in: olderIds } }, FACTS_PROJ).toArray()
    : [];

  const facts = new Map();
  for (const f of [...fresh, ...dayOld]) facts.set(lc(f._id), f);
  const ids = [...facts.keys()];
  if (!ids.length) return { tokens: [], now };

  /* the live checks — the display-only evaluation of §1.3, never the 300-second checklist */
  const chkRows = [];
  for (let i = 0; i < ids.length; i += 500) {
    chkRows.push(...await CHK.find({ _id: { $in: ids.slice(i, i + 500) } }).toArray());
  }
  const checks = new Map(chkRows.map((r) => [lc(r._id), r]));

  /* pools, then one pass over their recent trades */
  const { byToken } = await poolsOf(ids);
  const allPools = [...new Set([...byToken.values()].flat())];
  const act = await poolActivity(allPools);

  /* the bot's alerts and warnings, and what APTS has labelled */
  const bot = await botState(ids);
  /*
   * THE CREATOR, from the same table the shared resolver reaches for first. §4.4 wants "the creator
   * from the shared resolver", and `whoMade` in scams2.js reads `deployer_v1` before falling back to
   * the state row. Taking it only from `token_state_v4` left every card on the page saying "creator
   * not known", because the labeller has not reached a token that is eight minutes old.
   */
  const DEP0 = await col('deployer_v1');
  const depRows0 = await DEP0.find({ _id: { $in: ids } }, { projection: { deployer: 1 } }).toArray();
  const creators = new Map(depRows0.map((r) => [lc(r._id), lc(r.deployer)]));

  const ST = await col('token_state_v4');
  /*
   * NO PROJECTION. `verdictFor` reads `labels`, `scam_types` and whatever `evaluatedAt` needs, and a
   * projection that named only the fields I happened to think of starved it: every one of 132 tokens
   * came back "Not analysed yet", 0 as "No scam found", and Worth a look could never have shown
   * anything. A shared rule has to be given the whole row, not the fields its caller guesses at.
   */
  const stRows = await ST.find({ _id: { $in: ids } }).toArray();
  const states = new Map(stRows.map((r) => [lc(r._id), r]));

  const tokens = ids.map((id) => {
    const f = facts.get(id) || {};
    const pools = byToken.get(id) || [];
    const row = checks.get(id) || null;
    const ck = checksOf(row);
    const st = states.get(id) || null;
    const b = bot.get(id) || {};

    /* the activity picture, taken across all this token's pools */
    let last_ts = null, last_nondust_ts = null, unpriced = 0, buys = 0, sells = 0,
      buy_usd = 0, sell_usd = 0, biggest_sell_usd = 0, liquidity_raw = null;
    let buys10 = 0, sells10 = 0, buyUsd10 = 0, sellUsd10 = 0, bigSell10 = 0, dust10 = 0;
    const buyers = new Set(); const firstBuyers = [];
    for (const p of pools) {
      const e = act.get(p);
      if (!e) continue;
      if (e.last_ts != null && (last_ts == null || e.last_ts > last_ts)) last_ts = e.last_ts;
      if (e.last_nondust_ts != null && (last_nondust_ts == null || e.last_nondust_ts > last_nondust_ts)) last_nondust_ts = e.last_nondust_ts;
      unpriced += e.unpriced_recent; buys += e.buys; sells += e.sells;
      buy_usd += e.buy_usd; sell_usd += e.sell_usd;
      if (e.biggest_sell_usd > biggest_sell_usd) biggest_sell_usd = e.biggest_sell_usd;
      buys10 += e.buys_10m; sells10 += e.sells_10m; buyUsd10 += e.buy_usd_10m; sellUsd10 += e.sell_usd_10m;
      dust10 += e.dust_10m;
      if (e.biggest_sell_usd_10m > bigSell10) bigSell10 = e.biggest_sell_usd_10m;
      if (e.liquidity_raw != null) liquidity_raw = e.liquidity_raw;
      for (const w of e.buyers) buyers.add(w);
      for (const w of e.first_buyers) if (firstBuyers.length < 30 && !firstBuyers.includes(w)) firstBuyers.push(w);
    }

    /*
     * THE QUIET RULE of the §1.3 amendment, and the one case it must refuse to answer.
     * A token with no non-dust trade in the last 15 minutes is faded, out of Worth a look, and says
     * so. But a trade whose dollar value is not yet known is not evidence of silence: if the only
     * recent trades are unpriced, the honest answer is "not known", and the token is neither faded
     * nor promoted on the strength of it.
     */
    const quietFor = last_nondust_ts != null ? now - last_nondust_ts : null;
    let gone_quiet;
    if (quietFor != null) gone_quiet = quietFor > QUIET_S;
    else if (unpriced > 0) gone_quiet = null;
    else gone_quiet = true;

    const first_trade_ts = num(f.first_trade_ts);
    const age_s = first_trade_ts != null ? now - first_trade_ts : null;
    const m = mcapFrom({ supplyRaw: f.total_supply_raw, act, pools });

    /* the verdict, from the shared resolver, so Live and the Scams page never disagree */
    const verdict = scams.verdictFor({ st, botFired: b.fired || null, newestTradeTs: last_ts });

    return {
      token: id,
      name: f.name || b.name || null,
      symbol: f.symbol || b.symbol || null,
      short: shortAddr(id),
      name_note: (f.name || b.name) ? null : 'this token has not told us a name yet',
      first_trade_ts, age_s, age_words: ageWords(age_s),
      launch_type: st && st.launch_type ? st.launch_type : null,
      market_cap_usd: usd(m.usd), market_cap_why: m.why, market_cap_at: m.at || null,
      checks: ck,
      liquidity_usd: depthUsdOf(row),
      last_trade_ts: last_ts, last_nondust_ts, quiet_for_s: quietFor, gone_quiet,
      buyers: buyers.size, first_buyers: firstBuyers, buyers_list: [...buyers],
      buys_10m: buys10, sells_10m: sells10, buy_usd_10m: buyUsd10, sell_usd_10m: sellUsd10,
      dust_10m: dust10,
      biggest_sell_usd_10m: bigSell10,
      buys, sells, buy_usd, sell_usd, biggest_sell_usd,
      good_wallets: null, good_wallets_sold: null,     /* filled in for the tokens actually shown */
      pools, liquidity_raw,
      verdict: verdict.verdict, verdict_headline: verdict.headline, is_scam: verdict.is_scam,
      bot_alert: b.fired || null, pre_rug: b.pre_rug || null,
      /* §1.2: the live checks store what the shared resolver found, which is the only source that
       * has an answer for a token minutes old — `deployer_v1` is a batch table whose newest row was
       * a day old, with 0 of 143 tokens under 30 minutes and 1 of 400 at 1.5 to 3 hours. */
      deployer: (row && row.creator ? lc(row.creator) : null)
        || creators.get(id) || (st && st.deployer ? lc(st.deployer) : null),
      deployer_how: row && row.creator_how ? row.creator_how : null,
      funder: row && row.funder ? lc(row.funder) : null,
      checked_within_s: row ? (row.first_within_s != null ? row.first_within_s : row.within_s) : null,
    };
  });

  return { tokens, now, act };
}

/** the danger bot's alerts and pre-rug warnings for these tokens, read-only */
async function botState(tokens) {
  const out = new Map();
  if (!(await readonly.alertsAvailable())) return out;
  const put = (k) => { if (!out.has(k)) out.set(k, {}); return out.get(k); };
  try {
    const F = await readonly.alertsCollection('fired');
    const rows = await F.findArray({ token: { $in: tokens } },
      { projection: { token: 1, type: 1, ts: 1, tx: 1 } });
    for (const r of rows) {
      const e = put(lc(r.token));
      const ts = Number(r.ts);
      if (!e.fired || ts > e.fired.ts) e.fired = { ts, types: [r.type], tx: r.tx };
      else if (ts === e.fired.ts && !e.fired.types.includes(r.type)) e.fired.types.push(r.type);
    }
  } catch { /* an unreadable bot DB must leave the page silent, never say "clean" */ }
  try {
    const W = await readonly.alertsCollection('prerug_watch');
    const rows = await W.findArray({ _id: { $in: tokens } },
      { projection: { status: 1, reason: 1, warnedTs: 1, operator: 1, operatorRugs: 1, name: 1, symbol: 1, buyers: 1, volumeUsd: 1 } });
    for (const r of rows) {
      const e = put(lc(r._id));
      e.name = e.name || r.name || null;
      e.symbol = e.symbol || r.symbol || null;
      e.operator = r.operator ? lc(r.operator) : null;
      e.operator_rugs = r.operatorRugs ?? null;
      if (r.status === 'warned') {
        e.pre_rug = { reason: r.reason || null, ts: Number(r.warnedTs) || null,
          operator_rugs: r.operatorRugs ?? null, buyers: r.buyers ?? null, volume_usd: r.volumeUsd ?? null };
      }
    }
  } catch { /* same */ }
  return out;
}

module.exports.tokenSet = tokenSet;
module.exports.botState = botState;

/* ============================================================================================== *
 * §6  TRACER — the link graph. Display only; it changes no check, filter, arm or label.
 * ============================================================================================== */

/**
 * §6.1's three relations, computed between the tokens on the core.
 *
 * (a) same funder: both creators funded by the same wallet that is not exchange-like. "Exchange-like"
 *     is F-4's own test — a wallet that funds 1,000 or more wallets — and it is read from
 *     `funder_fanout_v1`, the table F-4 uses, rather than re-counted here.
 * (b) same creator group: APTS's deployer group is the deployer together with its funder (that is how
 *     F-3 measures "the dev group holds under 20%"), so the group relation between two tokens is the
 *     same creator, or one token's creator having funded the other's. There is no separate dev-group
 *     table to read, and inventing one would be a fact not computed from data.
 * (c) shared early buyers: 5 or more wallets in common among the first 30 non-dust buyers of both.
 */
async function tracerLinks(tokens) {
  const onCore = tokens.filter((t) => t.pools && t.pools.length);
  const creators = new Map();
  const ids = onCore.map((t) => t.token);
  const DEP = await col('deployer_v1');
  const depRows = await DEP.find({ _id: { $in: ids } },
    { projection: { deployer: 1, funder: 1, funder_is_hub: 1 } }).toArray();
  for (const r of depRows) creators.set(lc(r._id), { deployer: lc(r.deployer), funder: lc(r.funder), hub: Boolean(r.funder_is_hub) });
  /* a token whose creator is not in the table still has one on its state row */
  for (const t of onCore) if (!creators.has(t.token) && t.deployer) creators.set(t.token, { deployer: t.deployer, funder: null, hub: false });

  /* the exchange-like test, from the table F-4 uses */
  const funders = [...new Set([...creators.values()].map((c) => c.funder).filter(Boolean))];
  const FAN = await col('funder_fanout_v1');
  const fanRows = funders.length ? await FAN.find({ _id: { $in: funders } },
    { projection: { wallets: 1, exchange_like: 1 } }).toArray() : [];
  const fan = new Map(fanRows.map((r) => [lc(r._id), r]));
  const exchangeLike = (f) => {
    if (!f) return true;
    const r = fan.get(f);
    if (!r) return false;                       /* unknown fan-out is not evidence of an exchange */
    if (r.exchange_like === true) return true;
    return Number(r.wallets) >= 1000;           /* F-4's threshold, stated rather than implied */
  };

  /* which creators are known rug operators, for §6.3's colour and §6.4's flag */
  const rugOps = new Map();
  try {
    const RO = await readonly.alertsCollection('rug_operators');
    const wallets = [...new Set([...creators.values()].flatMap((c) => [c.deployer, c.funder]).filter(Boolean))];
    if (wallets.length) {
      const rows = await RO.findArray({ _id: { $in: wallets } }, { projection: { rugs: 1 } });
      for (const r of rows) rugOps.set(lc(r._id), Number(r.rugs) || 0);
    }
  } catch { /* the bot's table is another project's; unreadable means no colour claim, not "clean" */ }

  const byId = new Map(onCore.map((t) => [t.token, t]));
  /*
   * Symbols are not identifiers and on this chain they collide constantly — five of the tokens on the
   * core at the time of writing all called themselves HIRE. A Tracer line reading "$HIRE and $HIRE
   * were funded by the same wallet" names nothing, so where a symbol is shared the short address is
   * added to it.
   */
  const symCount = new Map();
  for (const t of onCore) {
    const k = (t.symbol || '').toLowerCase();
    if (k) symCount.set(k, (symCount.get(k) || 0) + 1);
  }
  const label = (t) => {
    if (!t) return 'a token';
    const k = (t.symbol || '').toLowerCase();
    if (!t.symbol) return t.name || t.short || 'a token';
    return symCount.get(k) > 1 ? `$${t.symbol} (${t.short})` : `$${t.symbol}`;
  };
  const links = [];
  for (let i = 0; i < onCore.length; i++) {
    for (let j = i + 1; j < onCore.length; j++) {
      const A = onCore[i], B = onCore[j];
      const ca = creators.get(A.token), cb = creators.get(B.token);
      let kind = null, words = null;
      if (ca && cb) {
        if (ca.funder && cb.funder && ca.funder === cb.funder && !exchangeLike(ca.funder)) {
          kind = 'same_funder';
          words = `${label(A)} and ${label(B)} were funded by the same wallet.`;
        } else if (ca.deployer && cb.deployer && ca.deployer === cb.deployer) {
          kind = 'same_creator';
          words = `${label(A)} and ${label(B)} were made by the same wallet.`;
        } else if ((ca.funder && cb.deployer && ca.funder === cb.deployer)
                || (cb.funder && ca.deployer && cb.funder === ca.deployer)) {
          kind = 'creator_group';
          words = `${label(A)} and ${label(B)} have one creator funding the other.`;
        }
      }
      if (!kind && A.first_buyers.length && B.first_buyers.length) {
        const setB = new Set(B.first_buyers);
        const shared = A.first_buyers.filter((w) => setB.has(w));
        if (shared.length >= 5) {
          kind = 'shared_buyers';
          words = `${shared.length} of the first buyers of ${label(A)} also bought ${label(B)}.`;
        }
      }
      if (!kind) continue;
      const rugged = (t) => t.verdict === 'scam_found' || Boolean(t.bot_alert);
      const opRugs = Math.max(rugOps.get(ca?.funder) || 0, rugOps.get(cb?.funder) || 0,
        rugOps.get(ca?.deployer) || 0, rugOps.get(cb?.deployer) || 0);
      const red = rugged(A) || rugged(B) || opRugs >= 2;
      /*
       * §3.3: EVERY LINE NAMES BOTH TOKENS. The log read "Normal trading group, not a scam pattern."
       * on its own, which says nothing about which two tokens were being talked about. The relation
       * sentence and the verdict are now one line, as the owner wrote it.
       */
      links.push({ a: A.token, b: B.token, kind, words, red,
        log: red ? words : `${words} Normal trading group, not a scam pattern.`,
        a_rugged: rugged(A), b_rugged: rugged(B), operator_rugs: opRugs || null });
      if (links.length >= 60) break;
    }
    if (links.length >= 60) break;
  }

  /* §6.4: a red link to a rugged token flags the other one, for display */
  const flags = new Map();
  for (const l of links) {
    if (!l.red) continue;
    if (l.a_rugged && !l.b_rugged) flags.set(l.b, `Linked to ${label(byId.get(l.a))} (rugged). Tracer found it.`);
    if (l.b_rugged && !l.a_rugged) flags.set(l.a, `Linked to ${label(byId.get(l.b))} (rugged). Tracer found it.`);
  }
  return { links, flags };
}

function label(t) {
  if (!t) return 'a token';
  return t.symbol ? `$${t.symbol}` : (t.name || t.short || 'a token');
}

module.exports.tracerLinks = tracerLinks;
module.exports.label = label;

/* ============================================================================================== *
 * §3  THE PULSE BAR — six tiles, "today" meaning since 00:00 UTC
 * ============================================================================================== */

async function pulse() {
  /*
   * Ten seconds. Every tile here is a count or a sum SINCE 00:00 UTC — new tokens today, rugs today,
   * warnings today, paper P&L today — and none of them can move meaningfully inside ten seconds on a
   * day that is already thousands of tokens long. Recomputing it on every two-second poll cost 3.3 s
   * of a 5.9 s response, which is a real delay in exchange for a difference nobody could see.
   */
  return cached('pulse', () => pulseNow(), 10000);
}

async function pulseNow() {
  const t0 = startOfUtcDay();
  const now = nowS();
  const FACTS = await col('token_facts_v1');
  const CHK = await col('token_livechecks_v1');

  /* 3.1 new tokens today, and the share whose live checks finished inside 60 seconds */
  const newToday = await FACTS.countDocuments({ first_trade_ts: { $gte: t0 } });
  /*
   * §3.8: the SHARE is counted only over tokens first seen after the live-check lane came up. Counting
   * the whole day mixed in the hours before the lane existed, or while it was being fixed, and
   * reported the day's history rather than how the system behaves. The count of new tokens is still
   * the whole day — that is a fact about the chain, not about us.
   */
  let laneSince = t0;
  try {
    const LANE = await col('livecheck_lane_v1');
    const lane = await LANE.findOne({ _id: 'lane' });
    if (lane && Number.isFinite(Number(lane.started_ts))) laneSince = Math.max(t0, Number(lane.started_ts));
  } catch { /* no marker yet: fall back to the start of the day */ }
  const todayIds = await FACTS.find({ first_trade_ts: { $gte: laneSince } }, { projection: { _id: 1 } }).toArray();
  const ids = todayIds.map((r) => lc(r._id));
  let checked = 0, inTime = 0;
  for (let i = 0; i < ids.length; i += 1000) {
    const rows = await CHK.find({ _id: { $in: ids.slice(i, i + 1000) } },
      { projection: { first_within_s: 1, within_s: 1 } }).toArray();
    for (const r of rows) {
      const w = r.first_within_s != null ? r.first_within_s : r.within_s;
      if (w == null) continue;
      checked++;
      if (w <= 60) inTime++;
    }
  }

  /* 3.2 rugs caught today, merged one per rug and priced from the chain — see rugsToday() */
  const rt = await rugsToday();
  let rugTokens = rt.tokens, drained = rt.drained_usd, drainedKnown = rt.from_chain + rt.from_alert,
    drainedUnknown = rt.unknown, lastRugTs = rt.rugs.length ? Math.max(...rt.rugs.map((x) => x.ts)) : null;
  /*
   * 3.3 WARNINGS TODAY, AND THE REAL HIT RATE — §2.2 OF THE REVIEW.
   *
   * §3.3 asks for "the share of warnings from the last 30 days whose token was rugged, dumped or
   * drained within 24 hours". I had been counting only one kind of evidence — the danger bot firing
   * on the token a second time — and that gave 41%, against the bot's own claim of about 97%. The
   * bot firing again is not the same question as the token going bad: the bot warns on the DEPLOYER
   * ("linked to N rugs", its only rule), and whether it later fires a drain alert depends on the
   * pool's shape, not on whether the token rugged.
   *
   * The token's actual fate is tracked by the indexer in `token_fate_v3`, whose vocabulary is exactly
   * the one the ruling names: `rugged`, `dev_dump`, `dumped`, `insider_dump`, `dev_large_sell`. Any of
   * those, OR a danger-bot alert, OR APTS's own SCAM/DUMPED label, counts as the bad outcome.
   *
   * Measured over 1,182 warnings in the last 30 days: **1,177 went bad within 24 hours — 99.6%**, and
   * 1,176 of them were "rugged" by the indexer's reckoning, usually within minutes. The bot's warnings
   * are almost always right; it was my measure that was looking at the wrong evidence.
   */
  let warnedToday = 0, hitRate = null, hitN = 0, hitOf = 0;
  try {
    const W = await readonly.alertsCollection('prerug_watch');
    warnedToday = (await W.findArray({ status: 'warned', warnedTs: { $gte: t0 } }, { projection: { _id: 1 } })).length;
    const since30 = now - 30 * 86400;
    const warns = await cached('warns30', () => W.findArray({ status: 'warned', warnedTs: { $gte: since30 } },
      { projection: { warnedTs: 1 } }), 600000);
    if (warns.length) {
      const wIds = warns.map((w) => lc(w._id));
      const ev = await cached('warnsOutcome30', async () => {
        const firedAt = new Map(), fate = new Map(), labelled = new Set();
        const F = await readonly.alertsCollection('fired');
        const FATE = await readonly.collection('token_fate_v3');
        const ST = await col('token_state_v4');
        for (let i = 0; i < wIds.length; i += 1000) {
          const chunk = wIds.slice(i, i + 1000);
          const [fr, ft, st] = await Promise.all([
            F.findArray({ token: { $in: chunk } }, { projection: { token: 1, ts: 1 } }),
            FATE.findArray({ _id: { $in: chunk } }, { projection: { state: 1, ts: 1 } }),
            ST.find({ _id: { $in: chunk } }, { projection: { labels: 1, scam_types: 1 } }).toArray(),
          ]);
          for (const r of fr) {
            const k = lc(r.token), t = num(r.ts);
            if (!firedAt.has(k) || t < firedAt.get(k)) firedAt.set(k, t);
          }
          for (const r of ft) fate.set(lc(r._id), { state: r.state, ts: num(r.ts) });
          for (const r of st) {
            const bad = (r.labels || []).includes('SCAM') || (r.labels || []).includes('DUMPED')
              || (r.scam_types || []).length > 0;
            if (bad) labelled.add(lc(r._id));
          }
        }
        return { firedAt, fate, labelled };
      }, 600000);

      hitOf = warns.length;
      for (const w of warns) {
        const k = lc(w._id), wt = num(w.warnedTs);
        const f = ev.firedAt.get(k);
        if (f != null && f >= wt - 60 && f <= wt + 86400) { hitN++; continue; }
        const ft = ev.fate.get(k);
        if (ft && BAD_FATES.includes(ft.state)
          && (!Number.isFinite(ft.ts) || (ft.ts >= wt - 60 && ft.ts <= wt + 86400))) { hitN++; continue; }
        if (ev.labelled.has(k)) { hitN++; continue; }
      }
      hitRate = hitOf > 0 ? hitN / hitOf : null;
    }
  } catch { /* another project's database */ }

  /*
   * 3.4 PASSED EVERY CHECK TODAY — over the whole day, because the tile says "of N today".
   * It had been counted over the lane window of §3.8 while being labelled with the day's total, which
   * is two different populations in one tile. And "passed every check" uses the page's own definition:
   * nothing failed AND nothing that applies went unmeasured — `refused_by: null` alone would count a
   * token whose F-1 could not be read as having passed it.
   */
  const dayIds = (await FACTS.find({ first_trade_ts: { $gte: t0 } }, { projection: { _id: 1 } }).toArray())
    .map((r) => lc(r._id));
  let passedToday = 0;
  for (let i = 0; i < dayIds.length; i += 1000) {
    const rows = await CHK.find({ _id: { $in: dayIds.slice(i, i + 1000) }, available: true },
      { projection: { checklist: 1 } }).toArray();
    for (const r of rows) {
      const cs = (r.checklist && r.checklist.checks) || [];
      if (!cs.length) continue;
      if (cs.some((c) => c.state === 'fail')) continue;
      if (cs.some((c) => c.state === 'unmeasurable' && c.id !== 'F-7')) continue;
      passedToday++;
    }
  }

  /* 3.5 and 3.6 the paper trader — §2.3: today is realized today plus the CHANGE in unrealized */
  const paperToday = await paperDay();

  return {
    new_tokens: { n: newToday, checked, checked_within_60s: inTime,
      pct_within_60s: checked > 0 ? inTime / checked : null,
      /* §3.8: say the window, until a full UTC day has passed under this lane */
      since_ts: laneSince,
      since_words: laneSince > t0
        ? 'since ' + new Date(laneSince * 1000).toISOString().slice(11, 16)
        : null,
      note: checked > 0 ? null : 'no token has a live check yet in this window' },
    rugs: { n: rugTokens, rugs_merged: rt.rugs.length,
      drained_usd: drainedKnown > 0 ? Math.round(drained) : null,
      drained_from: drainedKnown, from_chain: rt.from_chain, from_alert: rt.from_alert,
      amount_unknown: drainedUnknown, last_ts: lastRugTs,
      note: drainedKnown > 0
        ? (drainedUnknown > 0 ? `${drainedUnknown} more alerts did not state an amount` : null)
        : 'no alert today stated an amount' },
    warned: { n: warnedToday, hit_rate: hitRate, hit_n: hitN, hit_of: hitOf,
      note: hitOf > 0 ? null : 'no warning in the last 30 days to judge' },
    passed: { n: passedToday, of: newToday },
    paper: paperToday.today,
    win_rate: paperToday.win_rate,
    today_started_ts: t0,
  };
}

/* ============================================================================================== *
 * §8  PAPER TRADING — read-only. No arm, bar, filter, label or counting period is touched.
 * ============================================================================================== */

const ARMS = [
  { arm: 'rule', name: 'Good-wallet picks' },
  { arm: 'baseline', name: 'All safe direct tokens' },
  { arm: 'launchpad_safe', name: 'Launchpad filtered' },
  { arm: 'launchpad_unfiltered', name: 'Launchpad everything' },
];

/** today's paper P&L across every arm, and the win rate over the last 50 closed trades */
async function paperPulse(t0) {
  const POS = await col('phase2_paper_positions');
  /*
   * §2.6: "unresolved" IS NOT "closed". The paper trader marks a position `unresolved` when "no trade
   * on the venue reached any exit condition within 24 h of entry, so the result is UNKNOWN rather than
   * assumed" — it refuses to invent a result, which is right. Asking for `status != open` swept those
   * in as closed trades with a missing P&L, which is how the Good-wallet tab came to show "4 closed
   * trades, result not recorded". They are neither open nor closed and are counted on their own.
   */
  const closedToday = await POS.find({ status: 'closed', exit_ts: { $gte: t0 } },
    { projection: { pnl: 1, arm: 1 } }).toArray();
  const realized = closedToday.reduce((a, p) => a + (Number(p.pnl) || 0), 0);

  const open = await POS.find({ status: 'open' },
    { projection: { arm: 1, token: 1, tokens: 1, stake: 1, entry_ts: 1, venue: 1, symbol: 1 } }).toArray();
  const { unrealized, priced, unpriced } = await openValue(open);

  const last50 = await POS.find({ status: { $ne: 'open' } }, { projection: { pnl: 1 } })
    .sort({ exit_ts: -1 }).limit(50).toArray();
  const wins = last50.filter((p) => Number(p.pnl) > 0).length;

  return {
    today: { realized_usd: realized, unrealized_usd: unrealized, pnl_usd: realized + unrealized,
      open: open.length, closed_today: closedToday.length,
      open_priced: priced, open_unpriced: unpriced, fake_money: true },
    win_rate: last50.length >= 50
      ? { pct: wins / last50.length, n: last50.length, wins }
      : { pct: null, n: last50.length, wins, words: `${last50.length} of 50 trades so far` },
  };
}

/**
 * What the open positions are worth now, from the last price each one actually traded at.
 *
 * The first version priced them from the same fifteen-minute pass the page uses for its quiet rule,
 * and priced 8 of 2,222 positions — because most open positions are in tokens that have not traded in
 * the last quarter of an hour, which is a statement about their liquidity, not about their value. A
 * position's current value is its last traded price however old that trade is, so this asks for the
 * newest priced trade in each venue with no time limit, and reports how many it still could not
 * price rather than quietly totalling the ones it could.
 */
async function openValue(open) {
  if (!open.length) return { unrealized: 0, priced: 0, unpriced: 0 };
  const venues = [...new Set(open.map((p) => lc(p.venue)).filter(Boolean))];
  const S = await readonly.collection('raw_swaps');
  /*
   * PRICED FROM THE TRADE'S OWN LEGS, not from the pool's token layout. 2,192 of the 2,214 open
   * positions sit on CURVE venues, which have no row in `rhintel.pools` — 8 of 1,000 were found —
   * so working out which side is the quote from a pool row priced 22 of them and silently dropped
   * the rest. These rows are enriched by definition (the query asks for `quote_usd`), and an
   * enriched swap already states both legs in `quote_usd` and `token_amount_raw`, which works the
   * same way for a curve and for a pool.
   */
  const price = new Map();
  await Promise.all(venues.map(async (v) => {
    try {
      const r = await S.findArray({ pool: v, quote_usd: { $gte: DUST_USD } },
        { projection: { quote_usd: 1, token_amount_raw: 1, token_decimals: 1, ts: 1 },
          sort: { ts: -1 }, limit: 1 });
      if (!r || !r[0]) return;
      const raw = String(r[0].token_amount_raw ?? '').replace('-', '');
      if (!/^[0-9]+$/.test(raw) || raw === '0') return;
      const dec = decOf(r[0].token_decimals);
      const perToken = Number(r[0].quote_usd) / (Number(raw) / Math.pow(10, dec));
      if (Number.isFinite(perToken) && perToken > 0) price.set(v, { perToken, ts: Number(r[0].ts) });
    } catch { /* one unreadable venue must not cost the whole figure */ }
  }));

  let unrealized = 0, priced = 0, unpriced = 0;
  for (const p of open) {
    const px = price.get(lc(p.venue));
    const toks = Number(p.tokens);
    const stake = Number(p.stake) || 0;
    if (!px || !Number.isFinite(toks) || toks <= 0) { unpriced++; continue; }
    const value = toks * px.perToken;
    if (!Number.isFinite(value)) { unpriced++; continue; }
    unrealized += value - stake;
    priced++;
  }
  return { unrealized, priced, unpriced };
}

module.exports.pulse = pulse;
module.exports.paperPulse = paperPulse;
module.exports.openValue = openValue;
module.exports.ARMS = ARMS;

/* ============================================================================================== *
 * §7  THE ANALYSTS — six fixed templates filled with real values. No language model.
 * ============================================================================================== */

/* a sum under a dollar is not zero, and rounding it to "$0" states something false */
const money = (v) => {
  if (v == null) return null;
  const a = Math.abs(v);
  if (a === 0) return '$0';
  if (a < 1) return 'under $1';
  return '$' + Math.round(v).toLocaleString('en-US');
};
const pct = (v) => (v == null ? null : (100 * v).toFixed(v < 0.1 ? 1 : 0) + '%');

/**
 * §7.1's six sentences for the focused token. Each is a template; where a value is missing the
 * analyst says what is missing in plain words, because "0" and "not known" are different claims.
 */
async function analysts(t, { links, flags }) {
  if (!t) return [];
  const out = [];
  const say = (who, text) => out.push({ who, text });

  /*
   * §3.3 — SCOUT ALWAYS STATES THE LAUNCH TYPE.
   * Where it is not known, it says so AND says why, because "not known yet" without a reason is not
   * an answer. The reason, measured: `token_state_v4` — the only place the label lives — had reached
   * 1 of 60 tokens under thirty minutes old. The second-best signal is the venue of the token's own
   * trades (`venue: "curve"` means a launchpad bonding curve, a pool venue means a direct launch),
   * and that agreed with the labeller on 47 of the 51 labelled tokens it could judge — but it is read
   * from `raw_swaps.token`, which `rh-enrich` fills about fourteen seconds late, so for the very
   * youngest tokens even that is silent.
   */
  const lt = t.launch_type === 'launchpad' ? 'launched through a launchpad'
    : t.launch_type === 'direct' ? 'launched straight into a pool'
      : t.launch_type_guess === 'launchpad' ? 'launched through a launchpad, by the look of its trades'
        : t.launch_type_guess === 'direct' ? 'launched straight into a pool, by the look of its trades'
          : null;
  const age = t.age_s != null ? ageWords(t.age_s) : null;
  /*
   * §5 OF REVIEW 2 PART 2 — EACH FACT ONCE, AND NO EXPLANATION NOBODY ASKED FOR.
   * Scout used to append why the launch type was unknown, which made the sentence about our
   * machinery rather than about the token. The ruling is exact: "How it launched is not known yet."
   * and nothing more.
   */
  const head = age && lt ? `It is ${age}, ${lt}.`
    : age ? `It is ${age}. How it launched is not known yet.`
      : lt ? `It ${lt}, and its age is not known yet.`
        : 'Neither its age nor how it launched is known yet.';
  const tail = t.buyers > 0
    ? ` ${t.buyers} distinct ${t.buyers === 1 ? 'buyer has' : 'buyers have'} traded it big enough to count in the last 15 minutes.`
    : ' No trade big enough to count has arrived in the last 15 minutes.';
  say('Scout', head + tail);

  /* Crew — the creator group's share, and whether other wallets are tied to the creator */
  const ck = (id) => ((t.checks && t.checks.checks) || []).find((c) => c.id === id);
  const f3 = ck('F-3'), f4 = ck('F-4');
  const share = f3 && f3.value != null && f3.state !== 'unmeasurable'
    ? pct(Number(f3.value)) : null;
  const tied = f4 && f4.value != null && f4.state !== 'unmeasurable' ? Math.round(Number(f4.value)) : null;
  say('Crew', share == null && tied == null
    ? 'How much the creator holds has not been measured yet, and nor has whether its buyers share a funder.'
    : [
      share != null ? `The creator and the wallets around it hold ${share} of the supply`
        : 'How much the creator holds could not be measured',
      tied == null ? 'and whether its buyers share a funder is not measured yet.'
        : tied > 0 ? `and ${tied} of its buyers ${tied === 1 ? 'shares' : 'share'} a funder.`
          : 'and none of its buyers share a funder.',
    ].join(', ').replace(', and', ' and'));

  /* Wallets — good wallets that bought, and whether any sold */
  say('Wallets', t.good_wallets == null
    ? 'The wallet scores for its buyers have not been read yet.'
    : t.no_buyers_to_score
      ? 'No trade big enough to count has arrived yet, so there is no buyer to score.'
      : t.good_wallets === 0
        ? `None of its ${t.buyers} counted ${t.buyers === 1 ? 'buyer is a wallet' : 'buyers are wallets'} we score as good.`
        : `${t.good_wallets} ${t.good_wallets === 1 ? 'wallet we score as good has' : 'wallets we score as good have'} bought it`
          + (t.good_wallets_sold == null ? ', and whether any has sold is not known yet.'
            : t.good_wallets_sold > 0 ? `, and ${t.good_wallets_sold} of them has since sold.`
              : ', and none of them has sold.'));

  /*
   * §3.4 — FLOW MUST NOT CONTRADICT ITSELF.
   * It read "9 buys against 3 sells, $0 in and $0 out, with no sell yet" — three contradictions in one
   * sentence. Two causes: the counts came from every trade while the dollars came only from trades big
   * enough to price, so a token traded entirely in dust showed buys with no money; and the "no sell
   * yet" clause was appended from a different variable than the sell count. The counts and the money
   * now come from the SAME non-dust trades, and the sentence is built from one set of facts.
   */
  const b = t.buys_10m || 0, sl = t.sells_10m || 0;
  const bu = t.buy_usd_10m || 0, su = t.sell_usd_10m || 0;
  if (b + sl === 0) {
    say('Flow', t.dust_10m > 0
      ? `Nothing big enough to count has traded in the last 10 minutes, though ${t.dust_10m} ${t.dust_10m === 1 ? 'trade was' : 'trades were'} too small to price.`
      : 'Nothing has traded it in the last 10 minutes.');
  } else {
    const parts = [`${b} ${b === 1 ? 'buy' : 'buys'} against ${sl} ${sl === 1 ? 'sell' : 'sells'} in the last 10 minutes`];
    parts.push(`${money(bu)} in and ${money(su)} out`);
    if (sl > 0 && t.biggest_sell_usd_10m > 0) parts.push(`the biggest single sell ${money(t.biggest_sell_usd_10m)}`);
    say('Flow', parts.join(', ') + '.');
  }

  /*
   * §3.4 — SAFETY MUST NOT REPEAT ITSELF.
   * It read "its live checks have not finished: its checks have not finished yet", because the
   * sentence pasted a reason that was already a whole sentence of the same thing. The unfinished case
   * now says it once.
   */
  const f7 = t.checks.f7_state;
  const f8 = (t.checks.checks || []).find((c) => c.id === 'F-8' || /tax/i.test(c.name || ''));
  if (t.checks.available !== true) {
    say('Safety', t.checks.state === 'scanning' && !t.checks.reason
      ? 'Its live checks have not finished yet.'
      : `Its live checks have not finished: ${stripLead(t.checks.reason)}`);
  } else {
    const refused = t.checks.refused_by;
    const rc = refused ? (t.checks.checks || []).find((c) => c.id === refused) : null;
    const refusedWords = !refused ? ''
      : rc && rc.state === 'fail' ? `, and ${refused} is the one that failed`
        : rc && rc.state !== 'pass' ? `, and ${refused} could not be measured`
          : `, and ${refused} is the one that stopped it`;
    const sell = f7 === 'pass' ? '. Selling works'
      : f7 === 'fail' ? '. Selling does NOT work'
        : f7 ? `. The sell check says ${f7}`
          : '. The sell check has no answer for it yet';
    const tax = f8 && f8.value != null && f8.state !== 'not_applicable'
      ? `, and its tax is ${pct(Number(f8.value))}.`
      : f8 && f8.state === 'not_applicable' ? ', and it has no creator tax to take.' : '.';
    /*
     * §3.2 OF THE SECOND REVIEW — COUNT ONLY THE CHECKS THAT APPLY AND ARE REQUIRED.
     * "6 of 8 passed" on a token that qualified read like two failures. The other two were F-9,
     * which does not apply off a launchpad, and F-7, the sell check, which is display-only by the
     * owner's standing rule and never gates anything. Neither is a check this token failed, so
     * neither belongs in the denominator.
     */
    const required = (t.checks.checks || []).filter((c) => c.id !== 'F-7' && c.state !== 'not_applicable');
    const reqPassed = required.filter((c) => c.state === 'pass').length;
    const allReq = required.length > 0 && reqPassed === required.length;
    const head2 = allReq
      ? `All ${required.length} required checks passed`
      : `${reqPassed} of ${required.length} required checks passed${refusedWords}`;
    const sellWords = f7 === 'pass' ? 'selling works'
      : f7 === 'fail' ? 'selling does NOT work'
        : f7 === 'unchecked' || !f7 ? 'sell check not run yet' : `sell check: ${f7}`;
    const taxWords = f8 && f8.state === 'not_applicable' ? 'no creator tax (not a launchpad token)'
      : f8 && f8.value != null ? `tax ${pct(Number(f8.value))}`
        : null;
    say('Safety', [head2, sellWords, taxWords].filter(Boolean).join(' · ') + '.');
  }

  /* Tracer — §6.5 */
  const mine = (links || []).filter((l) => l.a === t.token || l.b === t.token);
  const red = mine.filter((l) => l.red);
  say('Tracer', mine.length === 0
    ? 'No links to rugged tokens or known scam wallets.'
    : red.length
      ? `${red.length} of its ${mine.length} ${mine.length === 1 ? 'link' : 'links'} ${red.length === 1 ? 'reaches' : 'reach'} a rugged token or a wallet behind rugs. ${red[0].words}`
      : `${mine.length} ${mine.length === 1 ? 'link' : 'links'} to other tokens, none of them rugged. ${mine[0].words}`);

  if (flags && flags.get(t.token)) out.push({ who: 'Tracer', text: flags.get(t.token), extra: true });
  return out;
}

/* a reason that is already a sentence must not be pasted after a colon that says the same thing */
function stripLead(reason) {
  const r = String(reason || '').trim();
  if (!r) return 'no reason was recorded.';
  const cleaned = r.replace(/^its checks have not finished yet\.?$/i, 'we have not reached it yet.');
  return cleaned.endsWith('.') ? cleaned : cleaned + '.';
}

/* ============================================================================================== *
 * §2.2  THE TICKER — the latest 12 real events, newest first
 * ============================================================================================== */

async function ticker(tokens) {
  const now = nowS();
  const events = [];
  const byId = new Map(tokens.map((t) => [t.token, t]));

  /*
   * §3.2 / §3.6 — real names, and never the same event twice.
   * The ticker had been showing "0x9bed…aa75" with a dollar sign in front of it, and one rug twice
   * because the bot fires a drained alert and a liquidity-pulled alert on the same transaction. Names
   * come from the shared resolver and rugs are merged on (token, transaction) exactly as the Rug wall
   * merges them.
   */
  const need = new Set();
  let firedRows = [], warnRows = [];
  try {
    const F = await readonly.alertsCollection('fired');
    firedRows = await F.findArray({ ts: { $gte: now - 7200 } },
      { projection: { token: 1, type: 1, ts: 1, tx: 1 }, sort: { ts: -1 }, limit: 60 });
    const W = await readonly.alertsCollection('prerug_watch');
    warnRows = await W.findArray({ status: 'warned', warnedTs: { $gte: now - 7200 } },
      { projection: { warnedTs: 1, reason: 1 }, sort: { warnedTs: -1 }, limit: 20 });
  } catch { /* another project's database */ }
  for (const r of firedRows) need.add(lc(r.token));
  for (const r of warnRows) need.add(lc(r._id));

  const POS = await col('phase2_paper_positions');
  const closed = await POS.find({ status: 'closed', exit_ts: { $gte: now - 7200 } },
    { projection: { pnl: 1, exit_ts: 1, token: 1, arm: 1, exit_label: 1, exit_why: 1, exit_rule: 1 } })
    .sort({ exit_ts: -1 }).limit(40).toArray();
  for (const p of closed) need.add(lc(p.token));
  for (const t of tokens.slice(0, 40)) need.add(t.token);

  const names = await namesFor([...need]);
  const label = (id) => {
    const t = byId.get(lc(id));
    if (t && t.symbol) return `$${t.symbol}`;
    return labelFor(lc(id), names.get(lc(id)));
  };

  /* RUG — merged on (token, transaction), so one rug is one line */
  const byRug = new Map();
  for (const r of firedRows) {
    const k = `${lc(r.token)}|${r.tx}`;
    let e = byRug.get(k);
    if (!e) { e = { token: lc(r.token), ts: num(r.ts), types: [] }; byRug.set(k, e); }
    if (!e.types.includes(r.type)) e.types.push(r.type);
    if (num(r.ts) < e.ts) e.ts = num(r.ts);
  }
  for (const e of byRug.values()) {
    const ordered = alerts.ALERT_ORDER.filter((t) => e.types.includes(t));
    const words = [...new Set(ordered.map((t) => alerts.alertName(t)).filter(Boolean))];
    events.push({ tag: 'RUG', ts: e.ts, token: e.token,
      text: `${label(e.token)} ${(words.join(' · ') || 'rug alert').toLowerCase()}` });
  }

  /* WARN */
  for (const r of warnRows) {
    events.push({ tag: 'WARN', ts: num(r.warnedTs), token: lc(r._id),
      text: `${label(r._id)} ${String(r.reason || 'warned').slice(0, 60)}` });
  }

  /* PASS — a token that just passed every live check */
  for (const t of tokens) {
    if (t.checks.state !== 'passed' || !t.checks.evaluated_at) continue;
    events.push({ tag: 'PASS', ts: t.checks.evaluated_at, token: t.token,
      text: `${label(t.token)} passed all ${t.checks.total} checks` });
  }

  /* PAPER — §3.2's format: "PAPER  $casino closed +$39.88 · Launchpad everything" */
  const seenClose = new Set();
  for (const p of closed) {
    const k = `${lc(p.token)}|${p.arm}|${Math.round(Number(p.exit_ts) / 60)}`;
    if (seenClose.has(k)) continue;           /* §3.6: the four variants of one token close together */
    seenClose.add(k);
    const v = typeof p.pnl === 'number' && Number.isFinite(p.pnl) ? p.pnl : null;
    events.push({ tag: 'PAPER', ts: num(p.exit_ts), token: lc(p.token),
      /* §3.2's format, with the cents the owner's example shows: "$casino closed +$39.88 · …" */
      text: `${label(p.token)} closed ${v == null ? 'with no result recorded' : (v >= 0 ? '+' : '−') + '$' + Math.abs(v).toFixed(2)} · ${armName(p.arm)}` });
  }

  /* NEW — today's launch count, as one standing line */
  const FACTS = await col('token_facts_v1');
  const newToday = await FACTS.countDocuments({ first_trade_ts: { $gte: startOfUtcDay() } });
  const newest = await FACTS.find({}, { projection: { first_trade_ts: 1 } })
    .sort({ first_trade_ts: -1 }).limit(1).toArray();
  if (newest.length) {
    events.push({ tag: 'NEW', ts: Number(newest[0].first_trade_ts),
      text: `${newToday.toLocaleString('en-US')} new tokens today` });
  }

  /* and one last guard against two identical lines reaching the page */
  const out = [], seen = new Set();
  for (const e of events.sort((a, b) => b.ts - a.ts)) {
    const k = `${e.tag}|${e.text}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length >= 12) break;
  }
  return out;
}

function armName(arm) {
  const a = ARMS.find((x) => x.arm === arm);
  return a ? a.name : String(arm || 'a paper strategy');
}

module.exports.analysts = analysts;
module.exports.ticker = ticker;
module.exports.armName = armName;
module.exports.money = money;
module.exports.pct = pct;

/**
 * §4.3's "N good wallets bought", for the handful of tokens actually shown.
 *
 * "Good" is the label APTS itself keeps in `r4_wallet_labels`, so the card repeats a judgement the
 * system has already made rather than inventing a new one here. It is asked only for the tokens on
 * the cards and in focus, because it means reading the labels of every buyer.
 */
async function goodWallets(tokens) {
  const all = [...new Set(tokens.flatMap((t) => [...(t.buyers_list || t.first_buyers || [])]))];
  if (!all.length) {
    for (const t of tokens) { t.good_wallets = 0; t.no_buyers_to_score = true; }
    return;
  }
  const LAB = await col('r4_wallet_labels');
  const rows = await LAB.find({ _id: { $in: all }, good: true }, { projection: { _id: 1 } }).toArray();
  const good = new Set(rows.map((r) => lc(r._id)));
  for (const t of tokens) {
    const buyers = t.buyers_list || t.first_buyers || [];
    if (!buyers.length) { t.good_wallets = 0; t.no_buyers_to_score = true; continue; }
    t.good_wallets = buyers.filter((w) => good.has(w)).length;
  }
}

module.exports.goodWallets = goodWallets;

/* ============================================================================================== *
 * §4 and §5  WHO APPEARS WHERE
 * ============================================================================================== */

/**
 * §4.1's qualifying test, applied exactly as written:
 *   24 hours old or younger; passes every safe-entry check (F-9 included for launchpad tokens);
 *   status "No scam found"; at least one non-dust trade in the last 15 minutes; no danger-bot alert
 *   and no pre-rug warning.
 * Sorted by when it qualified — the time its live checks last said so — newest first, at most 7.
 */
/* §4.1's two traction tests, applied after the rest of §4.1 has already been met */
const TRACTION_MIN_BUYERS = 20;
const TRACTION_MAX_SELL_RATIO = 2;
function hasTraction(t) {
  if (t.buyers_since_launch == null) return false;
  if (t.buyers_since_launch < TRACTION_MIN_BUYERS) return false;
  if (t.sell_buy_ratio_10m == null) return false;
  return t.sell_buy_ratio_10m <= TRACTION_MAX_SELL_RATIO;
}

/**
 * POLISH §4: WHAT QUALIFIED IN THE LAST 24 HOURS, FOR WHEN NOTHING QUALIFIES NOW.
 *
 * Worth a look is empty most of the time, and the sentence alone leaves the panel with nothing in
 * it. So every token that qualifies is stamped as it qualifies, and when the panel is empty the last
 * five are listed with the reason each one no longer qualifies.
 *
 * THE REASON IS MEASURED NOW, NOT REMEMBERED. Storing "why it dropped out" at the moment it dropped
 * out would need this endpoint to watch for the transition, which a 2-second poll from an arbitrary
 * number of browsers cannot be trusted to see. Instead the token is re-checked against §4.1's
 * clauses when the list is drawn, and the first clause that fails is what the page says.
 */
const WAL_RECENT_MAX = 5;

/** the stamp. One write per 15 seconds per qualifying set, not one per poll per viewer. */
async function stampQualified(wal, now) {
  if (!wal.length) return;
  const ids = wal.map((t) => lc(t.token)).sort();
  await cached('wal_hist|' + ids.join(','), async () => {
    const H = await col('wal_history_v1');
    await H.bulkWrite(ids.map((id) => ({
      updateOne: {
        filter: { _id: id },
        /* first_qualified_ts is written once and never moved, so "it qualified at" stays true */
        update: { $set: { last_ts: now }, $setOnInsert: { first_ts: now } },
        upsert: true,
      },
    })), { ordered: false });
    return now;
  }, 15000);
}

/** which clause of §4.1 it fails now. The order is the order the page would have refused it in. */
function noLongerWhy(t) {
  const fired = t.bot_alert;
  if (fired) {
    /* the bot fires combined types, which arrive as ["B+D"]; every letter in them counts */
    const ty = (fired.types || []).join('+').toUpperCase();
    if (ty.includes('D')) return 'liquidity removed';
    if (ty.includes('B')) return 'the pool was drained';
    if (ty.includes('C')) return 'a holder dumped a large part of the supply';
    if (ty.includes('A')) return 'money taken out of the pool with no trade behind it';
    return 'the danger bot fired on it';
  }
  if (t.verdict === 'scam_found') return 'marked a scam';
  if (t.pre_rug) return 'warned before a rug';
  if (t.age_s != null && t.age_s > 86400) return 'now older than 24 hours';
  if (t.gone_quiet === true) return 'gone quiet';
  const ck = t.checks || {};
  if (ck.available !== true) return 'its checks can no longer be measured';
  if (ck.failed > 0) return 'a check now fails' + (ck.refused_by ? ': ' + ck.refused_by : '');
  if (ck.unresolved > 0) return 'a check can no longer be measured';
  /* §4.1's two traction tests, in the words §4.2 already uses for them */
  const r = t.sell_buy_ratio_10m;
  if (r == null || t.buyers_since_launch == null) return 'its trades could not be read just now';
  if (r > TRACTION_MAX_SELL_RATIO) {
    const n = !Number.isFinite(r) ? 'all' : (r >= 10 ? String(Math.round(r)) : r.toFixed(1).replace(/\.0$/, ''));
    return `sells now ${n}\u00d7 buys`;
  }
  if (t.buyers_since_launch < TRACTION_MIN_BUYERS) {
    return `only ${t.buyers_since_launch} distinct buyers, ${TRACTION_MIN_BUYERS} needed`;
  }
  /* it meets every clause we can measure and still is not on the panel: say exactly that */
  return 'it is no longer on the list';
}

/**
 * The last five, newest first. A token that qualified twenty hours ago has usually dropped out of
 * the live token set — that set's older half is asked for by `gone_quiet: false, refused_by: null`,
 * which is precisely what these tokens no longer are — so the parts of the picture the reason needs
 * are rebuilt for the ones that are missing. Five tokens, and only when the panel is empty.
 */
async function walRecent(now, have) {
  const H = await col('wal_history_v1');
  const rows = await H.find({ last_ts: { $gte: now - 86400 } },
    { projection: { last_ts: 1, first_ts: 1 } }).sort({ last_ts: -1 }).limit(WAL_RECENT_MAX).toArray();
  if (!rows.length) return [];
  const stamps = new Map(rows.map((r) => [lc(r._id), r]));
  const ids = [...stamps.keys()];
  const byId = new Map(have.filter((t) => stamps.has(t.token)).map((t) => [t.token, t]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) {
    const FACTS = await col('token_facts_v1');
    const CHK = await col('token_livechecks_v1');
    const ST = await col('token_state_v4');
    const [facts, chks, states, bot, { byToken }] = await Promise.all([
      FACTS.find({ _id: { $in: missing } },
        { projection: { first_trade_ts: 1, name: 1, symbol: 1 } }).toArray(),
      CHK.find({ _id: { $in: missing } }).toArray(),
      ST.find({ _id: { $in: missing } }).toArray(),
      botState(missing),
      poolsOf(missing),
    ]);
    const fm = new Map(facts.map((f) => [lc(f._id), f]));
    const cm = new Map(chks.map((c) => [lc(c._id), c]));
    const sm = new Map(states.map((x) => [lc(x._id), x]));
    const act = await poolActivity([...new Set([...byToken.values()].flat())]);
    for (const id of missing) {
      const f = fm.get(id) || {};
      const row = cm.get(id) || null;
      const b = bot.get(id) || {};
      const pools = byToken.get(id) || [];
      let lastTs = null, lastNd = null, unpriced = 0, buyUsd10 = 0, sellUsd10 = 0;
      for (const pl of pools) {
        const e = act.get(pl);
        if (!e) continue;
        if (e.last_ts != null && (lastTs == null || e.last_ts > lastTs)) lastTs = e.last_ts;
        if (e.last_nondust_ts != null && (lastNd == null || e.last_nondust_ts > lastNd)) lastNd = e.last_nondust_ts;
        unpriced += e.unpriced_recent; buyUsd10 += e.buy_usd_10m; sellUsd10 += e.sell_usd_10m;
      }
      /* the quiet rule exactly as the token set applies it, unpriced-trade refusal included */
      const quietFor = lastNd != null ? now - lastNd : null;
      const gone_quiet = quietFor != null ? quietFor > QUIET_S : (unpriced > 0 ? null : true);
      const first_trade_ts = num(f.first_trade_ts);
      const v = scams.verdictFor({ st: sm.get(id) || null, botFired: b.fired || null, newestTradeTs: lastTs });
      byId.set(id, {
        token: id, name: f.name || b.name || null, symbol: f.symbol || b.symbol || null,
        short: shortAddr(id), pools,
        first_trade_ts, age_s: first_trade_ts != null ? now - first_trade_ts : null,
        checks: checksOf(row), gone_quiet,
        buy_usd_10m: buyUsd10, sell_usd_10m: sellUsd10,
        verdict: v.verdict, bot_alert: b.fired || null, pre_rug: b.pre_rug || null,
        deployer: row && row.creator ? lc(row.creator) : null,
      });
    }
  }
  const out = ids.map((id) => byId.get(id)).filter(Boolean);
  await traction(out);
  return out.map((t) => ({
    token: t.token, symbol: t.symbol, name: t.name, short: t.short,
    deployer: t.deployer || null,
    qualified_ts: stamps.get(t.token).last_ts,
    qualified_words: agoWords(now - stamps.get(t.token).last_ts),
    why: noLongerWhy(t),
  }));
}

/** "14 minutes ago" — the one place this file turns an age into the words the panel prints */
function agoWords(s) {
  if (!Number.isFinite(s) || s < 0) return 'earlier today';
  if (s < 90) return 'a moment ago';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(s / 3600);
  return `${h} hour${h === 1 ? '' : 's'} ago`;
}

function worthALook(tokens) {
  const q = tokens.filter((t) => {
    if (t.age_s == null || t.age_s > 86400) return false;
    if (t.checks.state !== 'passed') return false;
    /*
     * RULING 3.2 REVIEW §1.1: the status clause reads as "status is NOT Scam found". Both "No scam
     * found" and "Not analysed yet" qualify, provided every other clause holds. As written before,
     * §4.1 admitted nothing: the shared verdict rule grants "No scam found" only when the label is
     * newer than the token's newest trade, so an actively trading token could never hold it — all 32
     * tokens that held it had gone quiet, and none of the 42 trading ones did.
     */
    if (t.verdict === 'scam_found') return false;
    if (t.gone_quiet !== false) return false;          /* null means not known, which is not a yes */
    if (t.bot_alert || t.pre_rug) return false;
    return true;
  });
  q.sort((a, b) => (b.checks.evaluated_at || 0) - (a.checks.evaluated_at || 0));
  return q.slice(0, WAL_MAX);
}

/**
 * §5.2: every token first seen in the last 30 minutes, plus whatever is in Worth a look, at most 80,
 * dropping the oldest that are not in Worth a look.
 */
function coreTokens(tokens, wal) {
  const walIds = new Set(wal.map((t) => t.token));
  const recent = tokens.filter((t) => t.age_s != null && t.age_s <= CORE_WINDOW_S);
  const merged = [...recent];
  for (const t of wal) if (!merged.some((x) => x.token === t.token)) merged.push(t);
  if (merged.length <= CORE_MAX) return merged;
  /* over the cap: keep every Worth a look token and the youngest of the rest */
  const keep = merged.filter((t) => walIds.has(t.token));
  const rest = merged.filter((t) => !walIds.has(t.token)).sort((a, b) => (a.age_s ?? 1e9) - (b.age_s ?? 1e9));
  return keep.concat(rest.slice(0, Math.max(0, CORE_MAX - keep.length)));
}

/* ============================================================================================== *
 * RULING 3.3 §3  WHAT KIND OF PLANET A TOKEN IS, from real data, tested in the ruling's order.
 * Display only: none of this touches a check, a filter, a strategy or a label.
 * ============================================================================================== */

/* ---------------------------------------------------------------------------------------------- *
 * "LIQUIDITY BURNED OR LOCKED" — the owner's decision on ruling 3.3 §1, applied as written.
 *
 *   (a) the token GRADUATED from an OFFICIAL launchpad, whatever the pool version. The owner's
 *       standing rule is that official launchpads lock or burn liquidity at graduation, which is why
 *       a graduated launchpad token cannot be rugged. Both halves come from data that already
 *       exists: `apts.launch_type_v2` says LAUNCHPAD and names the factory and whether it is
 *       OFFICIAL, and `rhintel.token_fate_v3.graduated_block` says it graduated. The launchpad's
 *       name is the owner's own, out of `owner_factory_decisions_v2`.
 *   (b) a DIRECT-POOL token qualifies only on on-chain proof: its pool's LP token sent to a dead or
 *       zero address. UniswapV2 always mints 1000 wei to address(0), so a burn has to be more.
 *   (c) anything else is NOT KNOWN, which is not the same as "not burned" and leaves the token out
 *       of top tier.
 *
 * This is why the earlier report could only answer for v2 pools: it was reading the chain for an LP
 * token that v3 and v4 pools do not have. Rule (a) does not need one.
 * ---------------------------------------------------------------------------------------------- */
const LP_DEAD = ['0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000001'];
const LOCK_TTL_TRUE_MS = 600000;   /* a burn or a graduation is permanent */
const LOCK_TTL_NULL_MS = 60000;    /* "not known" can become known the moment a token graduates */
const lockCache = new Map();

/** the owner's names for the factories they have ruled on */
async function factoryNames() {
  return cached('factory_names', async () => {
    const D = await col('owner_factory_decisions_v2');
    const rows = await D.find({}, { projection: { name: 1, decision: 1 } }).toArray();
    return new Map(rows.map((r) => [lc(r._id), { name: r.name || null, decision: r.decision || null }]));
  }, 300000);
}

/**
 * Fills `lp_secured` and `lp_lock_words` on every token given. Batched: one query per source for the
 * whole core, not one per token, and the answers are remembered so a page polling every two seconds
 * is not asking the chain the same permanent question over and over.
 */
async function lockState(tokens) {
  const now = Date.now();
  const todo = [];
  for (const t of tokens) {
    const hit = lockCache.get(t.token);
    if (hit && now - hit.at < (hit.v.secured === true ? LOCK_TTL_TRUE_MS : LOCK_TTL_NULL_MS)) {
      t.lp_secured = hit.v.secured; t.lp_lock_words = hit.v.words; t.lp_lock_case = hit.v.which;
    } else todo.push(t);
  }
  if (lockCache.size > 4000) for (const [k, h] of lockCache) if (now - h.at > LOCK_TTL_TRUE_MS) lockCache.delete(k);
  if (!todo.length) return;

  const ids = todo.map((t) => t.token);
  const LT = await col('launch_type_v2');
  const FATE = await readonly.collection('token_fate_v3');
  const [ltRows, fateRows, names] = await Promise.all([
    LT.find({ _id: { $in: ids } }, { projection: { launch_type: 1, factories: 1 } }).toArray(),
    FATE.findArray({ token: { $in: ids } }, { projection: { token: 1, graduated_block: 1 } }),
    factoryNames(),
  ]);
  const lt = new Map(ltRows.map((r) => [lc(r._id), r]));
  const grad = new Map(fateRows.map((r) => [lc(r.token), r.graduated_block]));

  /* (b) needs the chain, and only for the direct-pool tokens — one query for all of their pools */
  const directPools = [];
  for (const t of todo) {
    const row = lt.get(t.token);
    const isPad = row ? row.launch_type === 'LAUNCHPAD' : (t.launch_type === 'launchpad');
    if (!isPad) for (const p of (t.pools || [])) directPools.push(lc(p));
  }
  const burns = new Map();
  if (directPools.length) {
    try {
      const T = await readonly.collection('raw_transfers');
      const rows = await T.findArray({ asset: { $in: directPools }, to: { $in: LP_DEAD } },
        { projection: { asset: 1, from: 1, amount_raw: 1, tx_hash: 1 }, limit: 1000 });
      for (const r of rows) {
        if (!isRealLpBurn(r)) continue;
        if (!burns.has(lc(r.asset))) burns.set(lc(r.asset), r.tx_hash || null);
      }
    } catch { /* an unreadable chain leaves the answer "not known", never "burned" */ }
  }

  for (const t of todo) {
    const row = lt.get(t.token);
    const isPad = row ? row.launch_type === 'LAUNCHPAD' : (t.launch_type === 'launchpad');
    const official = (row && Array.isArray(row.factories) ? row.factories : [])
      .find((f) => String(f.s || '').toUpperCase() === 'OFFICIAL');
    const graduated = grad.get(t.token) != null;
    let v;
    if (isPad && official && graduated) {
      const named = names.get(lc(official.f));
      const who = (named && named.name) || shortAddr(official.f);
      v = { secured: true, which: 'graduated', words: `Liquidity locked (graduated from ${who})` };
    } else if (!isPad) {
      const pool = (t.pools || []).map(lc).find((p) => burns.has(p));
      v = pool
        ? { secured: true, which: 'burned', words: `Liquidity burned (tx ${shortTx(burns.get(pool))})` }
        : { secured: null, which: 'unknown', words: 'Liquidity lock not known' };
    } else {
      v = { secured: null, which: 'unknown', words: 'Liquidity lock not known' };
    }
    lockCache.set(t.token, { at: now, v });
    t.lp_secured = v.secured; t.lp_lock_words = v.words; t.lp_lock_case = v.which;
  }
}

/**
 * NOT EVERY LP TRANSFER TO A DEAD ADDRESS IS A LOCK. TWO OF THEM ARE THE OPPOSITE.
 *
 * UniswapV2's `burn()` — which is how liquidity is REMOVED, and how a V2 rug is done — runs
 * `_burn(address(this), liquidity)`, and that emits `Transfer(pair, address(0), liquidity)`. Read
 * naively, "LP sent to the zero address" therefore matches every withdrawal ever made, and the first
 * run of this rule called 15 tokens "Liquidity burned" when all 15 had had their liquidity PULLED:
 * every row was `from` the pool itself. A badge saying the liquidity is locked, on a token whose
 * liquidity has just left, is the worst thing this panel could say.
 *
 * What is a real lock:
 *   - `from` the zero address to a dead address: LP minted straight into the burn address, which is
 *     what an official launchpad does at graduation. It can never be redeemed.
 *   - `from` a holder to a dead address: somebody deliberately threw their LP away.
 * What is not:
 *   - `from` the pool itself: that is `_burn`, and the underlying tokens went back to somebody.
 *   - exactly 1000 wei: UniswapV2 mints that to address(0) on every pair it ever creates.
 */
function isRealLpBurn(r) {
  const from = lc(r.from), asset = lc(r.asset);
  if (!from || from === asset) return false;
  let amt;
  try { amt = BigInt(String(r.amount_raw || '0')); } catch { return false; }
  return amt > 1000n;
}

function shortTx(tx) {
  const s = String(tx || '');
  return s.length > 14 ? s.slice(0, 10) + '…' + s.slice(-6) : (s || 'not recorded');
}

/**
 * §3's five kinds, in the order the ruling sets them out. The first test that matches wins.
 *   rug     — "Scam found", or any danger-bot alert (A/B/C/D)
 *   prerug  — a pre-rug warning, or any required live check failed, with no rug yet
 *   silver  — the live checks have not finished (including a required check that could not be measured)
 *   gold    — passed every required check, market cap >= $100,000, LP burned or locked, >= 1 good wallet
 *   green   — passed every required check, and not gold
 * Tracer's flag does NOT colour a planet. It used to force the warning colour; §3 lists what makes a
 * token pre-rug and Tracer is not in the list, and Tracer is display only by standing rule.
 */
const GOLD_MIN_MCAP = 100000;
function coreType(t) {
  if (t.verdict === 'scam_found' || t.bot_alert) return 'rug';
  if (t.pre_rug || (t.checks && t.checks.failed > 0)) return 'prerug';
  if (!t.checks || t.checks.state !== 'passed') return 'silver';
  if (Number(t.market_cap_usd) >= GOLD_MIN_MCAP && (t.good_wallets || 0) >= 1 && t.lp_secured === true) return 'gold';
  return 'green';
}

/* §2 of the decision shows the lock state in the tooltip for EVERY token, not only the ones that
 * could be gold, so it is worked out for the whole core — batched, and remembered between polls. */
async function markGold(core) {
  await lockState(core);
}

/** §5.3's status, from the live checks, the verdict and Tracer's flag */
function coreStatus(t, flagged) {
  if (t.verdict === 'scam_found' || t.bot_alert) return 'rug';
  if (t.checks.available !== true) return 'scanning';
  if (t.checks.failed > 0 || t.pre_rug || flagged) return 'warning';
  /* a check that could not be measured is not a pass, so the token keeps scanning on the core */
  if (t.checks.unresolved > 0) return 'scanning';
  return 'passed';
}

/* ============================================================================================== *
 * GET /api/live
 * ============================================================================================== */

async function view({ focus, arm } = {}) {
  const started = Date.now();
  const { tokens, now } = await tokenSet();
  const { links, flags } = await tracerLinks(tokens);

  /*
   * §4: the traction tests need every trade a token has ever had, so they are asked only of the
   * tokens that have already passed every other clause of §4.1 — a handful, never the whole core.
   */
  const candidates = worthALook(tokens);
  await traction(candidates);
  const wal = candidates.filter(hasTraction);
  /* polish §4: stamped as it qualifies, so the empty panel has the last 24 hours to show */
  await stampQualified(wal, now);
  const walRecentList = wal.length ? [] : await walRecent(now, tokens);
  for (const t of candidates) {
    if (hasTraction(t)) continue;
    t.traction_failed = t.buyers_since_launch != null && t.buyers_since_launch < TRACTION_MIN_BUYERS
      ? `${t.buyers_since_launch} distinct buyers so far, ${TRACTION_MIN_BUYERS} needed`
      : `selling is ${Number.isFinite(t.sell_buy_ratio_10m) ? t.sell_buy_ratio_10m.toFixed(1) : 'all'}x buying over the last 10 minutes`;
  }
  const core = coreTokens(tokens, wal);
  /*
   * §3's types need the good-wallet count for every token on the core, not just the ones in Worth a
   * look — it is one query over the buyer lists, the same one `goodWallets` already runs below.
   */
  await goodWallets(core);
  await markGold(core);

  /* the good-wallet counts, for the cards and whatever is in focus */
  const focusId = focus ? lc(focus) : null;
  const shown = [...wal];
  /*
   * §3.3 — THE DEFAULT FOCUS, in the order the review sets, and NEVER a token with no trades counted.
   * The page had been focusing the newest token on the core, which is routinely a few seconds old with
   * nothing traded yet, so all six analysts could only say what they did not know.
   *   (1) the top Worth a look card;
   *   (2) the token with the most distinct buyers in the last 15 min, among those whose live checks
   *       are all done;
   *   (3) the newest token with 5 or more distinct buyers.
   * A token the reader has clicked always wins over all three.
   */
  const traded = (t) => t.buyers > 0;
  const byBuyers = core.filter((t) => traded(t) && t.checks.available === true)
    .sort((a, b) => b.buyers - a.buyers);
  const newestBusy = core.filter((t) => t.buyers >= 5)
    .sort((a, b) => (a.age_s ?? 1e9) - (b.age_s ?? 1e9));
  const focused = (focusId && tokens.find((t) => t.token === focusId))
    || wal[0]
    || byBuyers[0]
    || newestBusy[0]
    || core.filter(traded).sort((a, b) => b.buyers - a.buyers)[0]
    || null;
  const focusRule = (focusId && tokens.find((t) => t.token === focusId)) ? 'you clicked it'
    : wal[0] ? 'the top Worth a look card'
      : byBuyers[0] ? 'the most buyers in the last 15 minutes, of those fully checked'
        : newestBusy[0] ? 'the newest token with 5 or more buyers'
          : focused ? 'the most-traded token on the core' : null;
  if (focused && !shown.includes(focused)) shown.push(focused);
  await goodWallets(shown);
  await launchTypes(shown);
  await priceSeries(shown);
  await paperChips(shown);

  /*
   * EVERY CARD GETS ITS OWN ANALYST LINES, not just the token in focus. §4.5 makes a click change
   * who the analysts talk about and §7.2 restarts the typing when the focus changes; if the lines
   * arrived with the next poll the panel would sit empty for up to two seconds after every click.
   * There are at most seven cards, and their evidence is already assembled by this point.
   */
  const say = await analysts(focused, { links, flags });
  const perCard = new Map();
  for (const t of shown) perCard.set(t.token, await analysts(t, { links, flags }));
  const tick = await ticker(tokens);
  const pls = await pulse();
  const pap = await paperTables(arm);
  const wall = await rugWall(tokens);
  const gate = await oddsFor(focused);

  /* §5.4's HUD */
  const hud = {
    in_orbit: core.length,
    scanning: core.filter((t) => coreStatus(t, flags.get(t.token)) === 'scanning').length,
    critical: core.filter((t) => wal.some((w) => w.token === t.token)).length,
    stability: pls.rugs.last_ts != null && now - pls.rugs.last_ts <= 4 ? 'rug detected' : 'nominal',
  };

  const strip = (t) => {
    const o = { ...t };
    delete o.buyers_list;       /* server-side only; the page never needs every buyer */
    delete o.pools;
    delete o.liquidity_raw;
    if (o.checks) o.checks = { ...o.checks, checks: undefined };
    return o;
  };

  return {
    what_this_is: 'Every new token on this chain, checked as it arrives, with what the checks found. '
      + 'Research tool, not financial advice. Paper trading only.',
    now, block: await chainTipBlock(),
    ticker: tick,
    pulse: pls,
    worth_a_look: wal.map((t) => ({ ...strip(t), facts: factsFor(t), analysts: perCard.get(t.token) || [] })),
    worth_a_look_empty_words: wal.length ? null
      : 'Nothing passes every check right now. New tokens are checked within a minute of launch.',
    /* polish §4: the last five that qualified in 24 h, each with the clause it fails now */
    worth_a_look_recent: walRecentList,
    core: core.map((t) => ({
      token: t.token, symbol: t.symbol, name: t.name, short: t.short,
      age_s: t.age_s, age_words: t.age_words,
      market_cap_usd: t.market_cap_usd, market_cap_why: t.market_cap_why,
      status: coreStatus(t, flags.get(t.token)),
      /* ruling 3.3 §3: the planet kind, and every value the test used, so the page never re-derives it */
      type: coreType(t),
      scam_found: t.verdict === 'scam_found',
      bot_alert: t.bot_alert ? (t.bot_alert.types || []).join('+') : null,
      pre_rug: Boolean(t.pre_rug),
      checks_state: t.checks ? t.checks.state : null,
      checks_failed: t.checks ? t.checks.failed : null,
      good_wallets: t.good_wallets ?? null,
      lp_secured: t.lp_secured ?? null,
      /* §2: which of the three cases applied, in the words the tooltip prints */
      lp_lock_words: t.lp_lock_words || 'Liquidity lock not known',
      lp_lock_case: t.lp_lock_case || 'unknown',
      worth_a_look: wal.some((w) => w.token === t.token),
      gone_quiet: t.gone_quiet, quiet_for_s: t.quiet_for_s,
      buyers: t.buyers, liquidity_usd: usd(t.liquidity_usd),
      /* §4.2: both traction values travel with the token so the tooltip can show them */
      buyers_since_launch: t.buyers_since_launch ?? null,
      sell_buy_ratio_10m: t.sell_buy_ratio_10m == null ? null
        : (Number.isFinite(t.sell_buy_ratio_10m) ? Number(t.sell_buy_ratio_10m.toFixed(2)) : null),
      launch_type: t.launch_type, verdict: t.verdict_headline,
      checks_passed: t.checks.passed, checks_total: t.checks.total,
      reason: t.gone_quiet === true && t.quiet_for_s != null
        ? `Gone quiet: no trades for ${Math.round(t.quiet_for_s / 60)} min`
        : (flags.get(t.token) || t.checks.reason),
      tracer_flag: flags.get(t.token) || null,
    })),
    hud,
    tracer: { links: links.slice(0, 24), log: links.slice(0, 3).map((l) => l.log) },
    focus: focused ? { token: focused.token, symbol: focused.symbol, name: focused.name,
      short: focused.short, label: labelFor(focused.token, focused), why: focusRule,
      buyers: focused.buyers } : null,
    analysts: focused && perCard.get(focused.token) ? perCard.get(focused.token) : say,
    odds: gate,
    paper: pap,
    rug_wall: wall,
    checks_are: 'live checks',
    took_ms: Date.now() - started,
  };
}

module.exports.view = view;
module.exports.worthALook = worthALook;
module.exports.stampQualified = stampQualified;
module.exports.walRecent = walRecent;
module.exports.defaultArm = defaultArm;
module.exports.lockState = lockState;
module.exports.coreType = coreType;
module.exports.coreTokens = coreTokens;
module.exports.coreStatus = coreStatus;

/* ============================================================================================== *
 * §8.2 / §8.3  THE PAPER TABLES, per strategy. Read-only.
 * ============================================================================================== */

/**
 * POLISH §3: THE TAB THAT OPENS IS THE ONE WITH THE MOST CLOSED TRADES IN ITS COUNTING PERIOD.
 * It had opened on the first strategy in §8.1's order that had any result at all, which is
 * "Good-wallet picks" and its four trades — the smallest record on the page presented as the default
 * view of the paper trader. An arm's current counting period is the one its newest entry belongs to,
 * the same definition §2.4 uses below, so what is counted is the period the panel will actually show.
 * Cached for a minute: these counts move slowly, and the tab must not change under somebody reading
 * it. Nothing here writes: the arms, their filters and their counting periods are read only.
 */
async function defaultArm() {
  return cached('paper|default_arm', async () => {
    const POS = await col('phase2_paper_positions');
    let best = null;
    for (const a of ARMS) {
      const newest = await POS.find({ arm: a.arm }, { projection: { period: 1, entry_ts: 1 } })
        .sort({ entry_ts: -1 }).limit(1).toArray();
      const period = newest.length ? newest[0].period : null;
      const n = await POS.countDocuments(period
        ? { arm: a.arm, period, status: 'closed' }
        : { arm: a.arm, status: 'closed' });
      if (!best || n > best.n) best = { arm: a.arm, n };
    }
    /* with no closed trade anywhere, §8.1's first tab is as good an answer as there is */
    return best && best.n > 0 ? best.arm : ARMS[0].arm;
  }, 60000);
}

async function paperTables(armWanted) {
  const POS = await col('phase2_paper_positions');
  /*
   * The tabs keep §8.1's order. The one SELECTED when nobody has chosen is the strategy with the
   * most closed trades in its current counting period — see `defaultArm` below.
   */
  let arm = ARMS.some((a) => a.arm === armWanted) ? armWanted : null;
  if (!arm) arm = await defaultArm();

  /*
   * §2.4: NET SINCE START MEANS THIS COUNTING PERIOD, NOT EVERY PERIOD EVER.
   * Each arm has been through several — `v0_before_safe_entry` ("entered before the safe-entry
   * filters existed, shown separately and never counted in the bar"), `v1_safe_entry`, and now
   * `v2_f4_share_cap`. Summing all of them put trades made under rules that no longer exist into a
   * figure headed "since start". The current period is the one the newest entry belongs to, and the
   * page says which date it began.
   */
  const newest = await POS.find({ arm }, { projection: { period: 1, entry_ts: 1 } })
    .sort({ entry_ts: -1 }).limit(1).toArray();
  const period = newest.length ? newest[0].period : null;
  const periodStart = period
    ? (await POS.find({ arm, period }, { projection: { entry_ts: 1 } }).sort({ entry_ts: 1 }).limit(1).toArray())[0]
    : null;
  const inPeriod = period ? { arm, period } : { arm };

  const closed = await POS.find({ ...inPeriod, status: 'closed' },
    { projection: { pnl: 1, exit_ts: 1, entry_ts: 1, token: 1, stake: 1, exit_label: 1,
      exit_why: 1, period: 1, held_s: 1, proceeds: 1, exit_rule: 1 } })
    .sort({ exit_ts: 1 }).toArray();
  /* §2.6: positions the trader could not resolve, counted and said out loud rather than hidden */
  const unresolved = await POS.find({ ...inPeriod, status: 'unresolved' },
    { projection: { unresolved_reason: 1 } }).toArray();
  const open = await POS.find({ ...inPeriod, status: 'open' },
    { projection: { token: 1, tokens: 1, stake: 1, entry_ts: 1, venue: 1, exit_rule: 1 } })
    .sort({ entry_ts: -1 }).limit(400).toArray();
  const earlier = await POS.countDocuments({ arm, status: 'closed', period: { $ne: period } });

  /* the counting period is read, never set: §8.2's "since its counting period started" */
  /*
   * ONLY TRADES WITH A RESULT ARE SUMMED, and the rest are counted and said out loud.
   * The "Good-wallet picks" arm has 4 closed trades and not one of them carries a `pnl`, so treating
   * a missing result as zero made the panel report "Net since start +$0.00, Best trade +$0.00" —
   * four unknowns presented as four zeroes. Across the arms: rule 0 of 4 have a result, baseline
   * 2,844 of 3,050, launchpad_safe 2,772 of 2,772, launchpad_unfiltered 6,798 of 6,798.
   */
  const scored = closed.filter((c) => typeof c.pnl === 'number' && Number.isFinite(c.pnl));
  const net = scored.reduce((a, c) => a + c.pnl, 0);
  const best = scored.reduce((b, c) => (b == null || c.pnl > b.pnl ? c : b), null);

  /* §8.2's equity curve: cumulative net P&L per closed trade, over the trades that have one */
  let run = 0;
  const curve = scored.map((c) => { run += c.pnl; return { ts: Number(c.exit_ts), y: run }; });

  /* the live last point includes what the open positions are worth now */
  const { unrealized, priced, unpriced } = await openValue(open);
  const names = await namesFor([...closed.slice(-8).map((c) => lc(c.token)), ...open.map((o) => lc(o.token)),
    ...(best ? [lc(best.token)] : [])]);

  /*
   * §8.3 and §3.1 — ONE ROW PER TOKEN, WITH ITS VARIANTS INSIDE IT.
   * A position's key is (arm, token, stake, exit rule), so one token in one strategy has up to four
   * of them. Listing positions put $AUTOMIC on the page four times. The rows are grouped by token and
   * each carries its variants, with the money summed across them and a percentage per variant.
   */
  const openRows = [];
  if (open.length) {
    const act = await lastPrices(open.map((o) => lc(o.venue)));
    /* the price each venue actually traded at when the position was entered, for the cross-check */
    const entryPx = new Map();
    await Promise.all([...new Set(open.map((o) => lc(o.venue) + '|' + o.entry_ts))].map(async (k) => {
      const [v, ts] = k.split('|');
      const m = await lastPricesAt([v], Number(ts) + 120);
      if (m.get(v)) entryPx.set(k, m.get(v));
    }));
    const byToken = new Map();
    for (const o of open) {
      const tok = lc(o.token);
      let row = byToken.get(tok);
      if (!row) {
        row = { token: tok, held_s: nowS() - Number(o.entry_ts), variants: [],
          stake: 0, pnl_usd: 0, priced: 0, unpriced: 0, venue: lc(o.venue) };
        byToken.set(tok, row);
      }
      const px = act.get(lc(o.venue));
      const toks = Number(o.tokens), stake = Number(o.stake) || 0;
      /*
       * SECOND REVIEW §2.1 — A P&L THAT CANNOT BE TRUSTED IS NOT PRINTED.
       *
       * $GEM showed −100.0% on a position that is really about break-even. Its row carries two
       * prices: `entry_price` $2.5526e-6, which matches what the token actually traded at that
       * instant, and `effective_entry_price` $1.3169, which does not — a factor of 516,000 — and the
       * token count was derived from the wrong one (40 ÷ 1.3169 = 30.38 tokens instead of ~15.7
       * million). Valuing 30 tokens at today's price gives $0.0001 against a $40 stake, hence −100%.
       *
       * The paper trader is not mine to change, so the page cross-checks instead: the price the
       * position implies (stake ÷ tokens) against what the token actually traded at around entry.
       * Where those disagree by more than fivefold the row shows no percentage and says why. Of the
       * open positions carrying both prices, 10 of 12 agree within 1.5× — ordinary slippage — and the
       * 2 that do not are both $GEM.
       */
      const implied = Number.isFinite(toks) && toks > 0 && stake > 0 ? stake / toks : null;
      const atEntry = entryPx.get(lc(o.venue) + '|' + o.entry_ts) || entryPx.get(lc(o.venue));
      let suspect = null;
      if (implied != null && atEntry && atEntry.perToken > 0) {
        const r = implied / atEntry.perToken;
        if (r > 5 || r < 0.2) {
          suspect = `its entry price (${implied.toExponential(3)}) disagrees with what it traded at`
            + ` that moment (${atEntry.perToken.toExponential(3)}) by ${r > 1 ? r.toFixed(0) : (1 / r).toFixed(0)}x,`
            + ' so its result cannot be trusted';
        }
      }
      const value = !suspect && px && Number.isFinite(toks) && toks > 0 ? toks * px.perToken : null;
      const pnl = value != null ? value - stake : null;
      row.stake += stake;
      row.held_s = Math.max(row.held_s, nowS() - Number(o.entry_ts));
      if (pnl != null) { row.pnl_usd += pnl; row.priced++; } else row.unpriced++;
      if (suspect && !row.why) row.why = suspect;
      row.variants.push({
        words: variantWords(o.stake, o.exit_rule), stake,
        pnl_usd: pnl, pnl_pct: pnl != null && stake > 0 ? pnl / stake : null,
        why: suspect || null,
      });
    }
    /* §2.1: a position at −99% that is still open should say WHY, and the indexer knows */
    /*
     * SECOND REVIEW §2.1 — A RUGGED TOKEN IS WORTH NOTHING, WHATEVER THE LAST TRADE SAYS.
     *
     * Four open positions were showing +23.7%, +2.7%, +8.3% and −35.7% on tokens the indexer records
     * as RUGGED. The page was valuing them at the newest non-dust trade — and measured on all four,
     * there were ZERO non-dust trades after the rug, so that "live price" was from 1 to 35 seconds
     * BEFORE the pool was emptied. The page was quoting a pre-rug price as a current one and calling
     * a worthless position a gain.
     *
     * Rule 3.29 says a rug ends the trade at zero. The paper trader is not mine to close, so the page
     * applies 3.29 to what it DISPLAYS: a position on a rugged token, with no real trade since the
     * rug, is shown at zero — and the row says both that it is rugged and that the trader has not
     * closed it.
     */
    let fates = new Map();
    try {
      const FATE = await readonly.collection('token_fate_v3');
      const rows = await FATE.findArray({ _id: { $in: [...byToken.keys()] } },
        { projection: { state: 1, ts: 1 } });
      fates = new Map(rows.map((r) => [lc(r._id), { state: r.state, ts: num(r.ts) }]));
    } catch { /* the indexer is read-only to us */ }
    for (const row of byToken.values()) {
      const f = fates.get(row.token);
      const st = f && f.state;
      if (BAD_FATES.includes(st)) {
        row.fate = st;
        const px = act.get(lc(row.venue));
        const priceIsPreRug = !px || (f.ts != null && px.ts != null && px.ts <= f.ts);
        if (st === 'rugged' && priceIsPreRug) {
          row.rugged_zero = true;
          row.pnl_usd = -row.stake;
          row.priced = row.variants.length;
          for (const v of row.variants) { v.pnl_usd = -v.stake; v.pnl_pct = -1; }
          row.fate_note = 'the indexer records this token as rugged and nothing has traded since, so it is '
            + 'valued at zero (rule 3.29); the paper trader has not closed it because no trade has crossed its stop';
        } else {
          row.fate_note = `the indexer records this token as ${st}`;
        }
      }
      const nm = names.get(row.token) || {};
      row.symbol = nm.symbol || null;
      row.name = nm.name || null;
      row.label = labelFor(row.token, nm);
      row.short = shortAddr(row.token);
      row.pnl_pct = row.priced && row.stake > 0 ? row.pnl_usd / row.stake : null;
      if (!row.priced) { row.pnl_usd = null; row.why = row.why || 'it has no trade we can price yet'; }
      row.variants.sort((a, b) => b.stake - a.stake);
      openRows.push(row);
    }
    openRows.sort((a, b) => b.held_s - a.held_s);
  }

  return {
    arms: ARMS.map((a) => ({ ...a, selected: a.arm === arm })),
    arm, arm_name: armName(arm),
    net_usd: scored.length ? net : null,
    net_note: scored.length ? null : 'none of its closed trades has a result recorded',
    closed: closed.length, closed_with_result: scored.length,
    unscored: closed.length - scored.length,
    to_judge: Math.max(0, 50 - closed.length), judged_of: 50,
    judge_words: closed.length >= 50 ? null : `${closed.length} / 50 trades to judge it`,
    period, period_started_ts: periodStart ? Number(periodStart.entry_ts) : null,
    period_words: periodStart
      ? 'since ' + new Date(Number(periodStart.entry_ts) * 1000).toISOString().slice(0, 10)
      : null,
    earlier_periods_excluded: earlier,
    unresolved: unresolved.length,
    unresolved_reason: unresolved.length ? (unresolved[0].unresolved_reason || null) : null,
    best: best ? { token: lc(best.token), symbol: (names.get(lc(best.token)) || {}).symbol || null,
      label: labelFor(lc(best.token), names.get(lc(best.token))),
      pnl_usd: best.pnl, exit: best.exit_label || best.exit_why || null } : null,
    /*
     * §2.5: THE CURVE IS DOWNSAMPLED, NOT TRUNCATED.
     * Plotting only the last 200 closed trades meant plotting 200 points that all sit within a few
     * dollars of the final figure — so the line was flat, pinned to the bottom of a scale whose top
     * was zero, while the number beside it read minus sixteen thousand. The whole period is plotted
     * now, thinned to about 300 points, with the first, the last, the lowest and the highest always
     * kept so the shape and both extremes survive the thinning.
     */
    curve: thin(curve, 300),
    curve_live_y: curve.length ? curve[curve.length - 1].y + unrealized : unrealized,
    curve_min: curve.length ? Math.min(...curve.map((x) => x.y)) : null,
    curve_max: curve.length ? Math.max(...curve.map((x) => x.y)) : null,
    curve_points: curve.length,
    open: openRows.slice(0, 8), open_count: open.length, open_tokens: openRows.length,
    open_priced: priced, open_unpriced: unpriced,
    /* §3.6: one line per token here too — the four variants of one token closing together had been
     * four identical-looking lines */
    just_closed: (() => {
      const byTok = new Map();
      for (const c of closed.slice(-24).reverse()) {
        const tok = lc(c.token);
        let row = byTok.get(tok);
        if (!row) {
          row = { token: tok, symbol: (names.get(tok) || {}).symbol || null,
            label: labelFor(tok, names.get(tok)), short: shortAddr(tok),
            exit: exitWords(c), held_s: Number(c.held_s) || null, pnl_usd: 0, priced: 0,
            stake: 0, variants: [] };
          byTok.set(tok, row);
        }
        const v = typeof c.pnl === 'number' && Number.isFinite(c.pnl) ? c.pnl : null;
        if (v != null) { row.pnl_usd += v; row.priced++; }
        /*
         * §2.2: THE ROW MUST SAY WHAT STAKE STANDS BEHIND IT.
         * "$WOLVES −$118.21" looked impossible against a $40 + $20 stake. It is the sum of FOUR
         * positions — $40 and $20 on each of two exit rules, $120 in total — because a position's key
         * is (arm, token, stake, exit rule). The arithmetic was right and the row was silent about it:
         * −$118.21 of $120 staked is −98.5%, which is a total loss and reads like one.
         */
        row.stake += Number(c.stake) || 0;
        row.variants.push({ words: variantWords(c.stake, c.exit_rule), pnl_usd: v, exit: exitWords(c) });
        if (byTok.size >= 5 && !byTok.has(tok)) break;
      }
      const rows = [...byTok.values()].slice(0, 4);
      for (const r of rows) {
        if (!r.priced) r.pnl_usd = null;
        r.pnl_pct = r.priced && r.stake > 0 ? r.pnl_usd / r.stake : null;
      }
      return rows;
    })(),
    fake_money: true,
  };
}

/**
 * Thin a series to about `n` points, always keeping the first, the last, the lowest and the highest,
 * so a curve of several thousand trades can be drawn without losing its shape or either extreme.
 */
function thin(series, n) {
  if (!series.length) return [];
  if (series.length <= n) return series;
  const keep = new Set([0, series.length - 1]);
  let lo = 0, hi = 0;
  for (let i = 1; i < series.length; i++) {
    if (series[i].y < series[lo].y) lo = i;
    if (series[i].y > series[hi].y) hi = i;
  }
  keep.add(lo); keep.add(hi);
  const step = series.length / n;
  for (let i = 0; i < n; i++) keep.add(Math.min(series.length - 1, Math.floor(i * step)));
  return [...keep].sort((a, b) => a - b).map((i) => series[i]);
}

/**
 * §3.1: a variant in the owner's own words — "$40 · +100/−50 24h" from `tp100_sl50_24h`.
 * The exit rules in use are `tp100_sl50_24h` and `tp50_sl30_4h`; anything unrecognised is shown as
 * it is stored rather than silently dropped.
 */
function variantWords(stake, rule) {
  const m = /^tp(\d+)_sl(\d+)_(\d+h)$/.exec(String(rule || ''));
  const r = m ? `+${m[1]}/−${m[2]} ${m[3]}` : String(rule || 'rule not recorded');
  return `$${Math.round(Number(stake) || 0)} · ${r}`;
}

/** §8.3's exits in plain words, as the ruling lists them */
/*
 * §8.3's exits in the words the ruling lists: Take profit, Stop loss, Rugged, 24h timeout / 4h
 * timeout. The stored vocabulary is `exit_why` — "time limit", "take profit", "stop loss", "rugged
 * (…)", "drained (…)", "total loss, cause not established" — and "time limit" alone does not say
 * WHICH limit, so the exit rule supplies it.
 */
function exitWords(c) {
  if (!c.exit_label && !c.exit_why) return 'result not recorded';
  const raw = String(c.exit_label || c.exit_why || '').toLowerCase();
  if (/rug/.test(raw)) return 'Rugged';
  if (/drain/.test(raw)) return 'Drained';
  if (/total loss/.test(raw)) return 'Total loss';
  if (/scam/.test(raw)) return 'Scam';
  if (/take.?profit/.test(raw)) return 'Take profit';
  if (/stop.?loss/.test(raw)) return 'Stop loss';
  if (/time limit/.test(raw)) {
    const m = /_(\d+h)$/.exec(String(c.exit_rule || ''));
    return m ? `${m[1]} timeout` : 'Time limit';
  }
  return c.exit_label || c.exit_why || 'closed';
}

/** the newest priced trade per venue, as a price per token */
async function lastPrices(venues) {
  const out = new Map();
  const list = [...new Set(venues.filter(Boolean))];
  if (!list.length) return out;
  const S = await readonly.collection('raw_swaps');
  await Promise.all(list.map(async (v) => {
    try {
      const r = await S.findArray({ pool: v, quote_usd: { $gte: DUST_USD } },
        { projection: { quote_usd: 1, token_amount_raw: 1, token_decimals: 1, ts: 1 }, sort: { ts: -1 }, limit: 1 });
      if (!r || !r[0]) return;
      const raw = String(r[0].token_amount_raw ?? '').replace('-', '');
      if (!/^[0-9]+$/.test(raw) || raw === '0') return;
      const dec = decOf(r[0].token_decimals);
      const perToken = Number(r[0].quote_usd) / (Number(raw) / Math.pow(10, dec));
      if (Number.isFinite(perToken) && perToken > 0) out.set(v, { perToken, ts: Number(r[0].ts) });
    } catch { /* one venue must not cost the table */ }
  }));
  return out;
}

/**
 * §3.2 OF THE REVIEW — ONE NAME RESOLVER, USED EVERYWHERE.
 *
 * Open now, Just closed and the ticker were showing "$0x4210…98aa" — an address with a dollar sign in
 * front of it — because they looked a token up in one place and gave up when it was not there. This is
 * the resolver §1.1 uses: `rhintel.tokens` first, which is the indexer's own record of what a token
 * calls itself, then `token_facts_v1`, which is what the name worker read from the chain. A token that
 * genuinely has no symbol is shown as its short address, with NO dollar sign.
 */
async function namesFor(tokens) {
  const list = [...new Set(tokens.filter(Boolean).map(lc))];
  const out = new Map();
  if (!list.length) return out;
  try {
    const T = await readonly.collection('tokens');
    const rows = await T.findArray({ _id: { $in: list } }, { projection: { name: 1, symbol: 1 } });
    for (const r of rows) {
      const nm = { name: r.name || null, symbol: r.symbol || null };
      if (nm.name || nm.symbol) out.set(lc(r._id), nm);
    }
  } catch { /* the indexer is read-only to us; an unreadable read falls through to the facts table */ }
  const missing = list.filter((t) => !out.has(t) || !(out.get(t).symbol || out.get(t).name));
  if (missing.length) {
    const FACTS = await col('token_facts_v1');
    const rows = await FACTS.find({ _id: { $in: missing } }, { projection: { symbol: 1, name: 1 } }).toArray();
    for (const r of rows) {
      if (!r.symbol && !r.name) continue;
      const prev = out.get(lc(r._id)) || {};
      out.set(lc(r._id), { name: prev.name || r.name || null, symbol: prev.symbol || r.symbol || null });
    }
  }
  return out;
}

/** a label that never puts a dollar sign in front of an address (§3.2) */
function labelFor(token, nm) {
  if (nm && nm.symbol) return '$' + nm.symbol;
  return shortAddr(token);
}

async function symbolsFor(tokens) {
  const m = await namesFor(tokens);
  const out = new Map();
  for (const [k, v] of m) out.set(k, v.symbol || v.name || null);
  return out;
}

/* ============================================================================================== *
 * §8.4  THE RUG WALL — the last 6 alerts and warnings, newest first, read-only
 * ============================================================================================== */

async function rugWall(tokens) {
  const items = [];
  try {
    const F = await readonly.alertsCollection('fired');
    const fired = await F.findArray({}, { projection: { token: 1, type: 1, ts: 1, tx: 1, block: 1 },
      sort: { ts: -1 }, limit: 40 });
    /*
     * §3.6 / §2.1: ONE LINE PER RUG. The bot fires a B and a D alert on the same transaction for the
     * same rug, so listing `fired` rows put BIDEN, HOPE and FOMC on the wall twice with the same
     * amount. Rugs are keyed on (token, transaction) and their types merged into one line.
     */
    const byRug = new Map();
    for (const f of fired) {
      const key = `${lc(f.token)}|${f.tx}`;
      let r = byRug.get(key);
      if (!r) { r = { token: lc(f.token), tx: f.tx, ts: num(f.ts), block: num(f.block), types: [] }; byRug.set(key, r); }
      if (!r.types.includes(f.type)) r.types.push(f.type);
      if (num(f.ts) < r.ts) r.ts = num(f.ts);
    }
    const merged = [...byRug.values()].sort((a, b) => b.ts - a.ts).slice(0, 8);
    const ids = [...new Set(merged.map((r) => r.token))];

    const O = await readonly.alertsCollection('outbox');
    const W = await readonly.alertsCollection('prerug_watch');
    const msgs = ids.length ? await O.findArray({ _id: { $regex: `^(${ids.join('|')})` } },
      { projection: { text: 1, createdTs: 1 } }) : [];
    const msgFor = new Map();
    for (const m of msgs) {
      const parts = String(m._id).split(':');
      const k = `${lc(parts[0])}|${parts[2] || ''}`;
      msgFor.set(k, m);
      if (!msgFor.has(lc(parts[0]))) msgFor.set(lc(parts[0]), m);
    }
    const warns = ids.length ? await W.findArray({ _id: { $in: ids } },
      { projection: { warnedTs: 1, status: 1, symbol: 1, name: 1, buyers: 1, reason: 1 } }) : [];
    const warnFor = new Map(warns.map((w) => [lc(w._id), w]));
    const names = await namesFor(ids);
    /* the chain-priced figures, where today's computation already has them */
    const rt = await rugsToday().catch(() => ({ rugs: [] }));
    const drainedFor = new Map((rt.rugs || []).map((x) => [`${x.token}|${x.tx}`, x]));

    for (const r of merged) {
      const key = `${r.token}|${r.tx}`;
      const computed = drainedFor.get(key);
      let drained = computed && computed.drained_usd != null ? computed.drained_usd : null;
      let how = computed ? computed.how : null;
      if (drained == null) {
        const m = msgFor.get(key) || msgFor.get(r.token);
        const a = m ? alerts.amountsFrom(String(m.text || '')) : {};
        if (a.pool_held_before_usd != null && a.pool_left_usd != null) {
          const v = a.pool_held_before_usd - a.pool_left_usd;
          if (Number.isFinite(v) && v > 0) { drained = v; how = 'alert'; }
        }
      }
      const w = warnFor.get(r.token);
      const nm = names.get(r.token) || {};
      const sym = nm.symbol || (w && w.symbol) || null;
      /* §2.1: the merged types become one plain phrase, strongest first */
      const ordered = alerts.ALERT_ORDER.filter((t) => r.types.includes(t))
        .concat(r.types.filter((t) => !alerts.ALERT_ORDER.includes(t)));
      const words = ordered.map((t) => alerts.alertName(t)).filter(Boolean);
      items.push({
        kind: 'alert', ts: r.ts, token: r.token, tx: r.tx,
        symbol: sym, name: nm.name || null, short: shortAddr(r.token),
        /* §3.2: never a "$" in front of an address — a token with no symbol shows its short address */
        label: sym ? `$${sym}` : shortAddr(r.token),
        types: ordered,
        words: (words.length ? [...new Set(words)].join(' · ') : 'Rug alert'),
        amount_usd: drained != null ? Math.round(drained) : null,
        amount_how: how,
        amount_note: drained == null ? 'the alert stated no amount we can price' : null,
        buyers_hit: w && w.buyers != null ? Number(w.buyers) : null,
        warned_before_min: w && w.status === 'warned' && w.warnedTs
          ? Math.max(0, Math.round((r.ts - Number(w.warnedTs)) / 60)) : null,
      });
    }

    /* and the warnings that have not become alerts */
    const recent = await W.findArray({ status: 'warned' },
      { projection: { warnedTs: 1, reason: 1, symbol: 1, name: 1 }, sort: { warnedTs: -1 }, limit: 10 });
    const wIds = recent.map((x) => lc(x._id));
    const wNames = await namesFor(wIds);
    for (const r of recent) {
      const tok = lc(r._id);
      if (items.some((x) => x.token === tok)) continue;
      const nm = wNames.get(tok) || {};
      const sym = nm.symbol || r.symbol || null;
      items.push({ kind: 'warning', ts: Number(r.warnedTs), token: tok,
        symbol: sym, name: nm.name || r.name || null, short: shortAddr(tok),
        label: sym ? `$${sym}` : shortAddr(tok),
        words: 'Warning', reason: r.reason || null, amount_usd: null });
    }
  } catch {
    return { items: [], note: 'the danger-bot database could not be read just now',
      telegram: TELEGRAM_WORDS, telegram_link: TELEGRAM_LINK };
  }
  return { items: items.sort((a, b) => b.ts - a.ts).slice(0, 6), note: null,
    telegram: TELEGRAM_WORDS, telegram_link: TELEGRAM_LINK };
}

/* §4 of the second review: the owner gave the invite link, so the line carries it. */
const TELEGRAM_WORDS = 'Every alert is posted in the Telegram group as it fires.';
const TELEGRAM_LINK = 'https://t.me/reaktor_rh_multi_tools';

/** §7.3: the three bars only while the odds pass ruling 3.1 §2.3's gate */
async function oddsFor(t) {
  try {
    const gate = await odds.oddsGate();
    if (!gate || gate.pass !== true) {
      return { shown: false, words: (gate && gate.words) || odds.GATE_CLOSED_WORDS,
        why: (gate && gate.why) || null };
    }
    if (!t) return { shown: false, words: 'No token in focus', why: null };
    const p = await odds.point({ token: t.token });
    return { shown: true, doubled: p?.doubled ?? null, halved: p?.halved ?? null,
      rugged: p?.rugged ?? null, cohort: p?.cohort ?? null };
  } catch (e) {
    return { shown: false, words: 'Odds are being recalibrated', why: 'the odds could not be read just now' };
  }
}

module.exports.namesFor = namesFor;
module.exports.labelFor = labelFor;
module.exports.paperTables = paperTables;
module.exports.rugWall = rugWall;
module.exports.oddsFor = oddsFor;
module.exports.lastPrices = lastPrices;

/* ============================================================================================== *
 * §4.2  THE CARD'S SPARKLINE, ITS CHANGE SINCE LAUNCH, AND ITS PAPER CHIP
 * ============================================================================================== */

/**
 * The last 60 minutes of price for the few tokens on the cards, one point a minute, plus the change
 * since the token's first priced trade.
 *
 * Prices come from the trades themselves — dollars paid over tokens received — which is the same
 * arithmetic the live market cap uses, so a card's sparkline and its market cap can never tell
 * different stories. Asked by pool, for the reason given at the top of this file. Minutes with no
 * trade carry the previous price forward rather than dropping to zero, because no trade means no
 * change, not a collapse.
 */
async function priceSeries(tokens) {
  if (!tokens.length) return;
  const S = await readonly.collection('raw_swaps');
  const P = await readonly.collection('pools');
  const now = nowS();
  const since = now - 3600;
  const prices = await quotePrices();

  await Promise.all(tokens.map(async (t) => {
    const pools = t.pools && t.pools.length ? t.pools : [];
    if (!pools.length) { t.spark = null; t.spark_why = 'it has no pool we can read'; return; }
    const poolRows = await P.findArray({ _id: { $in: pools } },
      { projection: { token0: 1, token1: 1, quote_asset: 1 } });
    const pm = new Map(poolRows.map((x) => [lc(x._id), x]));
    const rows = await S.findArray({ pool: { $in: pools }, ts: { $gte: since } },
      { projection: { pool: 1, ts: 1, quote_usd: 1, quote_asset: 1, amount0_raw: 1, amount1_raw: 1,
        token_amount_raw: 1, token_decimals: 1 } });
    const pts = [];
    for (const r of rows) {
      let dollars = Number(r.quote_usd);
      let tokRaw = String(r.token_amount_raw ?? '').replace('-', '');
      let dec = r.token_decimals == null ? NaN : Number(r.token_decimals);
      if (!/^[0-9]+$/.test(tokRaw) || tokRaw === '0' || !Number.isFinite(dollars)) {
        /* the unenriched case: both legs are in the raw amounts, the quote side decided by the pool */
        const pr = pm.get(lc(r.pool));
        const q = lc(r.quote_asset) || (pr ? lc(pr.quote_asset) : null);
        const px = q ? prices.get(q) : null;
        if (!pr || !q || !px || !Number.isFinite(px.decimals)) continue;
        const qIs0 = lc(pr.token0) === q;
        const qRaw = String((qIs0 ? r.amount0_raw : r.amount1_raw) ?? '').replace('-', '');
        tokRaw = String((qIs0 ? r.amount1_raw : r.amount0_raw) ?? '').replace('-', '');
        if (!/^[0-9]+$/.test(qRaw) || !/^[0-9]+$/.test(tokRaw) || tokRaw === '0') continue;
        dollars = (Number(qRaw) / Math.pow(10, px.decimals)) * px.price;
        dec = 18;                                 /* unenriched rows carry no token decimals */
      }
      if (!Number.isFinite(dec)) dec = 18;
      if (dollars < DUST_USD) continue;           /* a dust trade's price is noise, not a price */
      const per = dollars / (Number(tokRaw) / Math.pow(10, dec));
      if (!Number.isFinite(per) || per <= 0) continue;
      pts.push({ ts: Number(r.ts), per });
    }
    if (!pts.length) { t.spark = null; t.spark_why = 'no trade big enough to price in the last hour'; return; }
    pts.sort((a, b) => a.ts - b.ts);
    /* one point a minute, carrying the last price forward through quiet minutes */
    const series = [];
    let i = 0, last = null;
    for (let m = 0; m < 60; m++) {
      const edge = since + (m + 1) * 60;
      while (i < pts.length && pts[i].ts < edge) { last = pts[i].per; i++; }
      if (last != null) series.push(last);
    }
    t.spark = series.length >= 2 ? series : null;
    t.spark_why = series.length >= 2 ? null : 'it has traded only once in the last hour';

    /* the change since launch, from its first priced trade to its latest */
    const firstRows = await S.findArray({ pool: { $in: pools }, quote_usd: { $gte: DUST_USD } },
      { projection: { quote_usd: 1, token_amount_raw: 1, token_decimals: 1 }, sort: { ts: 1 }, limit: 1 });
    if (firstRows && firstRows[0]) {
      const f = firstRows[0];
      const fRaw = String(f.token_amount_raw ?? '').replace('-', '');
      const fDec = decOf(f.token_decimals);
      if (/^[0-9]+$/.test(fRaw) && fRaw !== '0') {
        const firstPer = Number(f.quote_usd) / (Number(fRaw) / Math.pow(10, fDec));
        const nowPer = pts[pts.length - 1].per;
        if (Number.isFinite(firstPer) && firstPer > 0) {
          t.change_since_launch = (nowPer - firstPer) / firstPer;
        }
      }
    }
    if (t.change_since_launch == null) t.change_why = 'its first trade was too small to price';
  }));
}

/** §4.2's PAPER chip: the open position's percentage, if any paper strategy holds this token */
async function paperChips(tokens) {
  if (!tokens.length) return;
  const POS = await col('phase2_paper_positions');
  const ids = tokens.map((t) => t.token);
  const open = await POS.find({ status: 'open', token: { $in: ids } },
    { projection: { token: 1, tokens: 1, stake: 1, arm: 1, venue: 1 } }).toArray();
  if (!open.length) return;
  const px = await lastPrices(open.map((o) => lc(o.venue)));
  const byToken = new Map();
  for (const o of open) {
    const p = px.get(lc(o.venue));
    const stake = Number(o.stake) || 0;
    const toks = Number(o.tokens);
    const pctv = p && Number.isFinite(toks) && stake > 0 ? (toks * p.perToken - stake) / stake : null;
    const prev = byToken.get(lc(o.token));
    if (!prev || (pctv != null && (prev.pct == null || Math.abs(pctv) > Math.abs(prev.pct)))) {
      byToken.set(lc(o.token), { pct: pctv, arm: o.arm });
    }
  }
  for (const t of tokens) {
    const p = byToken.get(t.token);
    if (!p) continue;
    t.in_paper = true;
    t.paper_pct = p.pct;
    t.paper_arm = armName(p.arm);
  }
}

/**
 * §4.3's two strongest real facts, in the ruling's order of preference. Computed here, where the
 * checks actually are: the page is sent a trimmed row without the full checklist, so a client-side
 * version of this read an array that had already been removed and every card showed no facts at all.
 * "Never use a fact that is not computed from data" — so a fact is omitted rather than guessed.
 */
function factsFor(t) {
  const out = [];
  const ck = (id) => ((t.checks && t.checks.checks) || []).find((c) => c.id === id);
  if (t.good_wallets > 0) out.push(`${t.good_wallets} good wallet${t.good_wallets === 1 ? '' : 's'} bought`);
  const f2 = ck('F-2');
  /* a depth under a dollar is not a reason to look at a token, and "$0 liquidity" as a selling point
   * is worse than saying nothing — so the fact is stated only where there is a figure worth stating */
  const liq = t.liquidity_usd == null ? null : Number(t.liquidity_usd);
  if (f2 && f2.state === 'pass' && Number.isFinite(liq) && liq >= 1) out.push('Liquidity not removed · ' + usdWords(liq));
  else if (Number.isFinite(liq) && liq >= 1) out.push(usdWords(liq) + ' liquidity');
  else if (f2 && f2.state === 'pass') out.push('No liquidity removed');
  const f4 = ck('F-4');
  if (f4 && f4.state === 'pass') out.push('No coordinated funding');
  const f3 = ck('F-3');
  if (f3 && f3.value != null) {
    const v = 100 * Number(f3.value);
    out.push('Creator holds ' + (v < 0.01 ? '<0.01' : v.toFixed(v < 1 ? 2 : 1)) + '%');
  }
  return out.slice(0, 2);
}

function usdWords(v) {
  if (v == null) return null;
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(1) + 'bn';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'm';
  if (v >= 1000) return '$' + (v / 1000).toFixed(1) + 'k';
  return '$' + Math.round(v);
}

module.exports.factsFor = factsFor;
module.exports.priceSeries = priceSeries;
module.exports.paperChips = paperChips;

/* ============================================================================================== *
 * §2.1 OF THE REVIEW — ONE RUG PER RUG, AND A DRAINED FIGURE COMPUTED FROM THE CHAIN
 * ==============================================================================================
 * Three things were wrong with the old figures.
 *
 * ONE RUG, NOT TWO. The danger bot fires a B and a D alert on the SAME transaction for the same rug.
 * Today that is 1,363 `fired` rows for 695 distinct tokens and 696 distinct (token, transaction)
 * pairs — 666 of them B+D on one transaction. The Rug wall listed the rows, so BIDEN, HOPE and FOMC
 * each appeared twice with the same amount. A rug is now keyed on (token, transaction) and its alert
 * types are merged into one line.
 *
 * THE DRAINED FIGURE IS COMPUTED, NOT PARSED. "The value that actually left the pool, priced in USD
 * with the same ETH/WETH price the indexer uses." For a V2 pool that is exact: `liquidity_events`
 * records a `sync` with both reserves at every change, so the quote that left is the quote reserve
 * before the rug block minus the quote reserve after it, and the price is the one the indexer itself
 * puts on that quote asset in `raw_swaps.quote_usd`. Only the QUOTE side is counted, never the
 * token side, so no pool asset is counted twice.
 *
 * I CHECKED THE BOT BEFORE REPLACING IT, rather than assuming it was wrong. On four V2 rugs the quote
 * that actually left, priced at the indexer's $2,528, came to $139,985 / $135,183 / $158,468 /
 * $97,869 against the bot's $139,040 / $134,244 / $157,375 / $97,109 — agreement to within 0.7%,
 * which is the gap between two ETH prices and nothing more. **The bot was not double-counting the two
 * pool assets.** So where its figure is all we have — a v4 pool quoted in native ETH leaves no ERC20
 * transfer and its burn event carries a liquidity delta rather than amounts — the bot's figure is
 * used, and the row says so.
 */
async function rugsToday() {
  return cached('rugsToday', () => rugsTodayNow(), 20000);
}

async function rugsTodayNow() {
  const t0 = startOfUtcDay();
  const out = { rugs: [], tokens: 0, drained_usd: 0, from_chain: 0, from_alert: 0, unknown: 0 };
  let fired;
  try {
    const F = await readonly.alertsCollection('fired');
    fired = await F.findArray({ ts: { $gte: t0 } },
      { projection: { token: 1, type: 1, ts: 1, tx: 1, block: 1 } });
  } catch { return { ...out, unreadable: true }; }
  if (!fired || !fired.length) return out;

  /* one rug per (token, transaction), with its alert types merged */
  const byRug = new Map();
  for (const f of fired) {
    const token = lc(f.token);
    const key = `${token}|${f.tx}`;
    let r = byRug.get(key);
    if (!r) { r = { token, tx: f.tx, block: num(f.block), ts: num(f.ts), types: [] }; byRug.set(key, r); }
    if (!r.types.includes(f.type)) r.types.push(f.type);
    if (num(f.ts) < r.ts) r.ts = num(f.ts);
  }
  const rugs = [...byRug.values()].sort((a, b) => b.ts - a.ts);
  out.tokens = new Set(rugs.map((r) => r.token)).size;

  /* the bot's own words, for the fallback and for the plain line */
  const msgByToken = new Map();
  try {
    const O = await readonly.alertsCollection('outbox');
    const msgs = await O.findArray({ createdTs: { $gte: t0 - 3600 } }, { projection: { text: 1 } });
    for (const m of msgs) {
      const parts = String(m._id || '').split(':');
      const tok = lc(parts[0]);
      const tx = parts[2] || null;
      msgByToken.set(`${tok}|${tx}`, m);
      if (!msgByToken.has(tok)) msgByToken.set(tok, m);
    }
  } catch { /* another project's database */ }

  const prices = await quotePrices();
  const LE = await readonly.collection('liquidity_events');
  const P = await readonly.collection('pools');

  for (const r of rugs) {
    const pools = await P.findArray({ $or: [{ token0: r.token }, { token1: r.token }] },
      { projection: { token0: 1, token1: 1, quote_asset: 1, venue: 1 } });
    let best = null;
    for (const p of pools.filter((x) => x.venue === 'v2')) {
      const q = lc(p.quote_asset);
      const px = q ? prices.get(q) : null;
      if (!q || !px || !Number.isFinite(px.decimals) || r.block == null) continue;
      const qIsToken0 = lc(p.token0) === q;
      const [before, after] = await Promise.all([
        LE.findArray({ pool: lc(p._id), kind: 'sync', block: { $lt: r.block } },
          { projection: { amounts_raw: 1 }, sort: { block: -1 }, limit: 1 }),
        LE.findArray({ pool: lc(p._id), kind: 'sync', block: { $gte: r.block } },
          { projection: { amounts_raw: 1 }, sort: { block: 1 }, limit: 1 }),
      ]);
      if (!before.length) continue;
      const pick = (row) => {
        const a = row && row.amounts_raw;
        if (!Array.isArray(a) || a.length < 2) return null;
        try { return BigInt(String(a[qIsToken0 ? 0 : 1])); } catch { return null; }
      };
      const b = pick(before[0]);
      const a = after.length ? pick(after[0]) : 0n;
      if (b == null || a == null) continue;
      const leftRaw = b - a;
      if (leftRaw <= 0n) continue;
      const units = Number(leftRaw) / Math.pow(10, px.decimals);
      const usd = units * px.price;
      if (!Number.isFinite(usd) || usd <= 0) continue;
      if (!best || usd > best.usd) {
        best = { usd, how: 'chain', pool: lc(p._id), quote: q, units,
          price: px.price, before: b.toString(), after: a.toString() };
      }
    }
    if (best) { r.drained_usd = best.usd; r.how = 'chain'; r.detail = best; out.from_chain++; }
    else {
      const m = msgByToken.get(`${r.token}|${r.tx}`) || msgByToken.get(r.token);
      const amt = m ? alerts.amountsFrom(String(m.text || '')) : {};
      const v = amt.pool_held_before_usd != null && amt.pool_left_usd != null
        ? amt.pool_held_before_usd - amt.pool_left_usd
        : null;
      if (v != null && Number.isFinite(v) && v > 0) {
        r.drained_usd = v; r.how = 'alert'; out.from_alert++;
      } else { r.drained_usd = null; r.how = 'unknown'; out.unknown++; }
    }
    if (r.drained_usd) out.drained_usd += r.drained_usd;
  }
  out.rugs = rugs;
  return out;
}

module.exports.rugsToday = rugsToday;

/* ============================================================================================== *
 * §2.3 OF THE REVIEW — WHAT "TODAY" MEANS, AND WHAT "OPEN" COUNTS
 * ==============================================================================================
 * The three figures could not all be true at once: "Paper trader today +$4,341.82" beside "Net since
 * start −$16,635.63" and "Win rate, last 50: 0%".
 *
 * TODAY was wrong. It added the FULL unrealized P&L of every open position to the realized P&L of
 * trades closed today — so a position opened a week ago contributed a week of movement to "today".
 * Today is now **realized P&L of trades closed today, plus the CHANGE in unrealized P&L since
 * 00:00 UTC**, which needs each venue's price at 00:00 as well as now.
 *
 * OPEN was counting the wrong thing. A position's key is (arm, token, stake, exit rule), so one token
 * in one strategy carries up to four of them — two stakes by two exit rules. "2,415 open" was
 * positions; the number a reader means is 815 (strategy, token) pairs over 589 distinct tokens.
 * Both are reported, each said plainly.
 *
 * THE WIN RATE was right. All 50 of the last 50 closed trades carry a recorded result and all 50 lost
 * money — small losses of $2 to $8. 0% is the measurement, not a bug. It is still computed only over
 * trades that HAVE a result, and says "x of 50 trades so far" when fewer than 50 do.
 */

/** the newest priced trade in each venue at or before a moment */
async function lastPricesAt(venues, atTs) {
  const out = new Map();
  const list = [...new Set(venues.filter(Boolean).map(lc))];
  if (!list.length) return out;
  const S = await readonly.collection('raw_swaps');
  const q = atTs ? { quote_usd: { $gte: DUST_USD }, ts: { $lte: atTs } } : { quote_usd: { $gte: DUST_USD } };
  await Promise.all(list.map(async (v) => {
    try {
      const r = await S.findArray({ pool: v, ...q },
        { projection: { quote_usd: 1, token_amount_raw: 1, token_decimals: 1, ts: 1 }, sort: { ts: -1 }, limit: 1 });
      if (!r || !r[0]) return;
      const raw = String(r[0].token_amount_raw ?? '').replace('-', '');
      if (!/^[0-9]+$/.test(raw) || raw === '0') return;
      const per = Number(r[0].quote_usd) / (Number(raw) / Math.pow(10, decOf(r[0].token_decimals)));
      if (Number.isFinite(per) && per > 0) out.set(v, { perToken: per, ts: Number(r[0].ts) });
    } catch { /* one venue must not cost the figure */ }
  }));
  return out;
}

async function paperDay() {
  return cached('paperDay', () => paperDayNow(), 10000);
}

async function paperDayNow() {
  const t0 = startOfUtcDay();
  const POS = await col('phase2_paper_positions');

  const closedToday = await POS.find({ status: { $ne: 'open' }, exit_ts: { $gte: t0 } },
    { projection: { pnl: 1, arm: 1 } }).toArray();
  const scoredToday = closedToday.filter((p) => typeof p.pnl === 'number' && Number.isFinite(p.pnl));
  const realized = scoredToday.reduce((a, p) => a + p.pnl, 0);

  const openNow = await POS.find({ status: 'open' },
    { projection: { arm: 1, token: 1, tokens: 1, stake: 1, entry_ts: 1, venue: 1, exit_rule: 1 } }).toArray();
  /* everything that was open at 00:00: entered before it, and either still open or closed since */
  const openAt00 = await POS.find({ entry_ts: { $lt: t0 }, $or: [{ status: 'open' }, { exit_ts: { $gte: t0 } }] },
    { projection: { tokens: 1, stake: 1, venue: 1, token: 1 } }).toArray();

  const venues = [...new Set([...openNow, ...openAt00].map((p) => lc(p.venue)).filter(Boolean))];
  const [pxNow, px00] = await Promise.all([lastPricesAt(venues, null), lastPricesAt(venues, t0)]);

  /*
   * §2.1: a rugged token is worth nothing here too. Without this the day's unrealized P&L counts
   * pre-rug prices as live ones — the same error that showed four rugged positions as gains.
   */
  let rugged = new Map();
  try {
    const FATE = await readonly.collection('token_fate_v3');
    const ids = [...new Set([...openNow, ...openAt00].map((p) => lc(p.token)).filter(Boolean))];
    for (let i = 0; i < ids.length; i += 1000) {
      const rows = await FATE.findArray({ _id: { $in: ids.slice(i, i + 1000) }, state: 'rugged' },
        { projection: { ts: 1 } });
      for (const r of rows) rugged.set(lc(r._id), num(r.ts));
    }
  } catch { /* the indexer is read-only to us */ }

  const value = (rows, px) => {
    let sum = 0, priced = 0, unpriced = 0, zeroed = 0;
    for (const p of rows) {
      const stake = Number(p.stake) || 0;
      const q = px.get(lc(p.venue));
      const rugTs = rugged.get(lc(p.token));
      if (rugTs != null && (!q || q.ts == null || q.ts <= rugTs)) {
        sum += 0 - stake; priced++; zeroed++; continue;     /* rule 3.29, applied to the display */
      }
      const toks = Number(p.tokens);
      if (!q || !Number.isFinite(toks) || toks <= 0) { unpriced++; continue; }
      const v = toks * q.perToken;
      if (!Number.isFinite(v)) { unpriced++; continue; }
      sum += v - stake; priced++;
    }
    return { sum, priced, unpriced, zeroed };
  };
  const now = value(openNow, pxNow);
  const at00 = value(openAt00, px00);
  const change = now.sum - at00.sum;

  /* what "open" actually is */
  const pairs = new Set(openNow.map((p) => `${p.arm}|${lc(p.token)}`));
  const tokens = new Set(openNow.map((p) => lc(p.token)));
  const byArmVariant = {};
  for (const p of openNow) {
    const k = `${p.arm}|$${p.stake}|${p.exit_rule}`;
    byArmVariant[k] = (byArmVariant[k] || 0) + 1;
  }

  /* the win rate, over trades that have a result */
  /*
   * SECOND REVIEW §2.3 — THE WIN RATE IS RIGHT, AND IT NEEDS ITS CONTEXT.
   *
   * §3.6 asks for "the share of the last 50 closed paper trades, across all strategies, that ended
   * with net P&L above 0", and that is what this counts. All 50 carry a recorded result and all 50
   * lost, so 0% is the arithmetic and not a bug. But listing them shows what the bare number hides:
   * they span 29 MINUTES, 46 of them are four-hour timeouts firing together as one batch, and because
   * a position's key is (arm, token, stake, exit rule) the 50 trades are far fewer distinct tokens.
   * The number is reported as the ruling defines it, with those three facts beside it so nobody reads
   * it as the strategies' record.
   */
  const last = await POS.find({ status: 'closed', pnl: { $type: 'number' } },
    { projection: { pnl: 1, exit_ts: 1, token: 1, exit_why: 1, exit_rule: 1 } })
    .sort({ exit_ts: -1 }).limit(50).toArray();
  const wins = last.filter((p) => p.pnl > 0).length;
  const spanMin = last.length > 1
    ? Math.round((Number(last[0].exit_ts) - Number(last[last.length - 1].exit_ts)) / 60) : 0;
  const distinctTok = new Set(last.map((p) => lc(p.token))).size;
  const timeouts = last.filter((p) => /time limit/i.test(String(p.exit_why || ''))).length;

  return {
    today: {
      realized_usd: realized,
      unrealized_change_usd: change,
      unrealized_now_usd: now.sum, unrealized_at_0000_usd: at00.sum,
      pnl_usd: realized + change,
      closed_today: closedToday.length, closed_today_with_result: scoredToday.length,
      open_positions: openNow.length, open_pairs: pairs.size, open_tokens: tokens.size,
      open_priced: now.priced, open_unpriced: now.unpriced,
      open_rugged_zeroed: now.zeroed,
      by_arm_variant: byArmVariant,
      fake_money: true,
    },
    win_rate: last.length >= 50
      ? { pct: wins / last.length, n: last.length, wins,
          span_min: spanMin, distinct_tokens: distinctTok, timeouts,
          context: `${distinctTok} tokens over ${spanMin} min · ${timeouts} of 50 were timeouts` }
      : { pct: null, n: last.length, wins, words: `${last.length} of 50 trades so far` },
  };
}

module.exports.paperDay = paperDay;
module.exports.lastPricesAt = lastPricesAt;

/**
 * §3.3 — the launch type for the handful of tokens actually shown, and WHY it is not known when it is
 * not. `token_state_v4` is the only place the label lives and the labeller had reached 1 of 60 tokens
 * under thirty minutes old. The venue of the token's own trades is the next best thing — `venue:
 * "curve"` is a launchpad bonding curve, a pool venue is a direct launch — and it agreed with the
 * labeller on 47 of the 51 labelled tokens it could judge. It reads `raw_swaps.token`, which the
 * enricher fills about fourteen seconds late, so for the very youngest tokens it is silent too, and
 * then the page says exactly that rather than guessing.
 */
async function launchTypes(tokens) {
  const todo = tokens.filter((t) => !t.launch_type);
  if (!todo.length) return;
  const S = await readonly.collection('raw_swaps');
  await Promise.all(todo.map(async (t) => {
    try {
      const sw = await S.findArray({ token: t.token },
        { projection: { venue: 1 }, sort: { ts: 1 }, limit: 6 });
      if (!sw.length) {
        t.launch_type_why = 'none of its trades have been enriched yet, and the labeller reaches a token minutes after its first trade';
        return;
      }
      const curve = sw.some((x) => String(x.venue || '').toLowerCase().includes('curve'));
      t.launch_type_guess = curve ? 'launchpad' : 'direct';
    } catch {
      t.launch_type_why = 'its trades could not be read just now';
    }
  }));
}

module.exports.launchTypes = launchTypes;

/**
 * §4 OF REVIEW 2 PART 2 — THE TRACTION RULE. Display only; it touches no strategy.
 *
 * Worth a look now also needs, of a token:
 *   · at least 20 distinct non-dust buyers SINCE ITS FIRST TRADE — not since the last fifteen
 *     minutes, which is what the page already counted, so this is its own question and its own query;
 *   · over the last 10 minutes, dollar sells no more than twice dollar buys.
 *
 * Asked only of the tokens that have passed every other test, because it means reading every trade a
 * token has ever had.
 */
async function traction(tokens) {
  if (!tokens.length) return;
  const S = await readonly.collection('raw_swaps');
  const prices = await quotePrices();
  const P = await readonly.collection('pools');
  await Promise.all(tokens.map(async (t) => {
    t.buyers_since_launch = null;
    t.sell_buy_ratio_10m = null;
    try {
      const pools = t.pools && t.pools.length ? t.pools : [];
      if (!pools.length) { t.traction_why = 'it has no pool we can read'; return; }
      const poolRows = await P.findArray({ _id: { $in: pools } },
        { projection: { token0: 1, token1: 1, quote_asset: 1 } });
      const pm = new Map(poolRows.map((x) => [lc(x._id), x]));
      const rows = await S.findArray({ pool: { $in: pools } },
        { projection: { pool: 1, quote_usd: 1, quote_asset: 1, amount0_raw: 1, amount1_raw: 1,
          attributed_wallet: 1, initiator: 1 } });
      const buyers = new Set();
      for (const r of rows) {
        let dollars = Number(r.quote_usd);
        const pr = pm.get(lc(r.pool));
        const qa = lc(r.quote_asset) || (pr ? lc(pr.quote_asset) : null);
        if (!pr || !qa) continue;
        const qIs0 = lc(pr.token0) === qa;
        const rawSigned = String((qIs0 ? r.amount0_raw : r.amount1_raw) ?? '');
        if (!Number.isFinite(dollars)) {
          const px = prices.get(qa);
          if (!px || !Number.isFinite(px.decimals)) continue;
          const v = (Number(rawSigned.replace('-', '')) / Math.pow(10, px.decimals)) * px.price;
          if (!Number.isFinite(v)) continue;
          dollars = v;
        }
        if (dollars < DUST_USD) continue;
        /* a buy is the quote flowing INTO the pool — the sign rule checked against the enricher */
        if (rawSigned.trim().startsWith('-')) continue;
        const w = lc(r.attributed_wallet) || lc(r.initiator);
        if (w) buyers.add(w);
      }
      t.buyers_since_launch = buyers.size;
      const b = Number(t.buy_usd_10m) || 0, s = Number(t.sell_usd_10m) || 0;
      /* with no buys at all the ratio is not a number; the page says so rather than dividing by zero */
      t.sell_buy_ratio_10m = b > 0 ? s / b : (s > 0 ? Infinity : 0);
    } catch (e) { t.traction_why = 'its trades could not be read just now'; }
  }));
}

module.exports.traction = traction;
