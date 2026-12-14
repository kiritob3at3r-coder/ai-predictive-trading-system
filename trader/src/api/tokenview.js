'use strict';
/**
 * GET /api/token/:address — task R §2 and §8.
 *
 * A READ-ONLY view of ONE token, for any address, **whether or not the engine is listing it**.
 * It exists for two things the watchlist cannot do:
 *
 *   §2  search — a pasted address opens that token even when it is untracked;
 *   §8  the pin — an open Token page keeps live data after the 60 s quiet rule has evicted the
 *       token from the list, so the page never goes blank or switches under the reader.
 *
 * WHAT IT IS NOT. It never lists, admits or revives a token, and it never produces a forecast.
 * Pinning changes VISIBILITY, never ELIGIBILITY (OWNER_RULES 2.7): `listed` is reported exactly
 * as the trader's own map has it, and `forecast` is non-null ONLY when the ONE visibility
 * function in src/forecastvisibility.js says so — the same function `/api/state` and the stream
 * ask, evaluated at SERVE time on the token's CURRENT age (task Y §1, §1b). When it refuses,
 * `forecast` is null and `forecast_withheld` names the reason — the UI then shows live market
 * cap and trades with NO probability at all.
 *
 * READ-ONLY, twice over:
 *   - every Mongo read goes through src/db/readonly.js (`rhintel` is never written);
 *   - the only chain access is src/api/chainread.js, which can only ever `eth_call` the two
 *     constant selectors totalSupply() and decimals().
 *
 * NOTHING IS DEFAULTED. decimals and supply are read (OWNER_RULES 6.1); a value that cannot be
 * read is `null`, and anything derived from it is `null` too. BSON Longs arrive already
 * normalised by the read-only wrapper (`.toNumber()`/`.toBigInt()`, OWNER_RULES 6.4).
 */
const readonly = require('../db/readonly');
const chain = require('./chainread');
const { config } = require('../config');
const { aptsStatus } = require('./aptsstatus');
const vis = require('../forecastvisibility');
const chainHealthMod = require('../chainhealth');
const fs = require('fs');


/**
 * OWNER_RULES 3.21c — the scam-launch finding for a token, or null when it has not been scored.
 *
 * One reader, used by both `tokenView()` and `revisit()`, for the same reason OWNER_RULES 3.20
 * gives for the state reader: a field read two ways is read two DIFFERENT ways eventually, and
 * the disagreement shows up on the public page. Absent is UNKNOWN, never "clean".
 */
function scamLaunchOf(trader, token) {
  const tok = trader && trader.tokens && trader.tokens.get(token);
  return (tok && tok.launch_scam) || null;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * Which fate collection is current. OWNER_RULES 5.7 rebuilds into NEW collections and switches
 * readers atomically, so the name is never hardcoded: the pointer file is the authority and is
 * re-read per query, exactly as derived/apts/ops/README-fate-sets.md tells readers to do.
 * An unreadable pointer means the fate set is UNKNOWN, and unknown renders as no fate.
 */
const FATE_POINTER = process.env.APTS_FATE_POINTER
  || '/home/rhInteligenceIndexer/derived/apts/state/fate-active.json';
function fateCollections() {
  try {
    const j = JSON.parse(fs.readFileSync(FATE_POINTER, 'utf8'));
    if (j && typeof j.fate === 'string' && /^[a-z0-9_]+$/i.test(j.fate)) {
      return {
        fate: j.fate,
        events: typeof j.events === 'string' && /^[a-z0-9_]+$/i.test(j.events) ? j.events : null,
        set: j.set || null,
        // OWNER_RULES 5.13 — states that are BUILT and VERIFIED but must NOT be
        // published yet. The list travels IN THE POINTER FILE because this is a
        // different process in a different repo from the job that writes fate,
        // so it cannot import derived/apts/lib/fatenames.mjs. Default [] rather
        // than a hardcoded name: the policy belongs to whoever writes the
        // pointer, and a stale copy here would be the worse failure.
        unpublished: Array.isArray(j.unpublished_states)
          ? j.unpublished_states.filter((x) => typeof x === 'string') : [],
      };
    }
  } catch (e) { /* unknown */ }
  return { fate: null, events: null, set: null, unpublished: [] };
}

/**
 * OWNER_RULES 5.13 — the fate row this endpoint may publish, or null.
 *
 * An UNPUBLISHED state is withheld WHOLE, evidence and all. `stillborn` covers
 * 60.9% of tokens and 71.0% of its rows have no known deployer, so publishing it
 * would put a number on the page that is about to change once task AF's deployer
 * resolver lands.
 *
 * Withholding renders as NO FATE — the same thing this endpoint already does for
 * an unreadable pointer. It never substitutes a different state: showing `alive`
 * for a withheld label would be an invented fact rather than a missing one, and
 * that is the failure REPORTING_RULES 6 and OWNER_RULES 6.7a exist to prevent.
 *
 * Exported so the guard can be tested by making it FIRE (REPORTING_RULES 7)
 * rather than by reading the code.
 */
function publishableFate(f, fc) {
  if (!f) return null;
  const unpublished = (fc && Array.isArray(fc.unpublished)) ? fc.unpublished : [];
  if (f.state && unpublished.includes(f.state)) return null;      // withheld
  return { state: f.state || null, block: f.block === undefined ? null : f.block,
    ts: f.ts === undefined ? null : f.ts, severity: f.severity === undefined ? null : f.severity,
    transitions: f.transitions === undefined ? null : f.transitions,
    evidence: f.evidence || null,
    /* TASK AG — the fate writer's own explorer links, carried through unchanged. They are part
     * of the evidence, not decoration: a label that names a transaction the reader can open is
     * checkable, and one that does not is an assertion. Withheld with everything else when the
     * state is unpublished — this line is inside the guard, not beside it. */
    links: f.links || null,
    set: fc ? fc.set : null };
}

/**
 * TASK AG — the fate, in the shape `forecastVisibility` takes.
 *
 * The state and its EVIDENCE travel together: the reason alone is an assertion, and the
 * transaction is what lets a reader check it (the same discipline OWNER_RULES 3.21 sets for the
 * scam label). `evidence.tx_hash` is the transaction the fate was decided on — the liquidity
 * removal, or the sell.
 *
 * It is built from THIS endpoint's own fate read, which has already been through
 * `publishableFate()`, so a state 5.13 withholds can never become a refusal here: a label the
 * page may not name may not be the reason for anything the page shows either.
 *
 * `null` in means `null` out. A token with no fate row is **alive by absence** and this returns
 * nothing to assert about it.
 */
function fateInput(fate) {
  if (!fate || !fate.state) return null;
  const ev = fate.evidence || {};
  const links = fate.links || {};
  return {
    state: fate.state,
    block: Number.isFinite(fate.block) ? fate.block : null,
    ts: Number.isFinite(fate.ts) ? fate.ts : null,
    tx: typeof ev.tx_hash === 'string' ? ev.tx_hash : null,
    tx_link: typeof links.tx === 'string' ? links.tx : null,
    actor: typeof ev.actor === 'string' ? ev.actor : null,
    set: fate.set || null
  };
}

/**
 * The engine's own wallet classification, mirrored so the crowd on an UNLISTED token is
 * coloured by the same rule as on a listed one (engine/src/agents/index.js classifyWallet).
 * No score means `unscored` — never a guessed tier.
 */
function classifyWallet(score, inCrew) {
  if (inCrew) return 'crew';
  if (!score) return 'unscored';
  if (Number(score.tier) >= 3) return 'tier3';
  if (Number(score.avg_hold_seconds) < 120 && Number(score.closed_positions) >= 5) return 'flipper';
  if (Number(score.closed_positions) <= 1) return 'fresh';
  return 'unscored';
}

const rawToFloat = (raw, dec) => {
  if (raw === null || raw === undefined || dec === null || dec === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const v = n / Math.pow(10, dec);
  return Number.isFinite(v) ? v : null;
};

/** The launch moment: the `token_deployed` signal, which is what the engine's 2-hour rule uses. */
async function deployTs(token) {
  const sig = await readonly.collection('signals');
  const d = await sig.findOneNormalized({ token, type: 'token_deployed' }, { sort: { ts: 1 }, projection: { ts: 1, symbol: 1 } });
  return d && Number.isFinite(d.ts) ? { ts: d.ts, sym: d.symbol || null, source: 'signals.token_deployed' } : null;
}

/**
 * HOLDERS ARE NOT COUNTED HERE, AND THAT IS THE POINT.
 *
 * A holder count needs balances, and OWNER_RULES 5.4 is explicit that balances come from
 * `raw_transfers` **plus** curve buys and sells in `raw_swaps`, because a bonding-curve buy
 * emits no ERC-20 `Transfer` — neither source is complete alone. Measured on ICETEA
 * (0x823ac9…): 3,769 `raw_transfers` rows, and a net-balance count over them alone returns
 * **0 holders** on a token with 58 distinct buyers in its last 60 swaps. A number produced
 * that way would be a plausible sentence covering an unmeasured thing, which is the most
 * expensive kind of error here (REPORTING_RULES 6).
 *
 * So: the engine's own count is used when the token is LISTED (it computes it from transfers
 * bounded to the reference block, and the trader already holds it), and otherwise `holders`
 * is **unknown** — null, with the reason attached.
 */
const HOLDERS_UNKNOWN = 'not counted here: a bonding-curve buy emits no ERC-20 Transfer '
  + '(OWNER_RULES 5.4), so raw_transfers alone cannot count holders for an unlisted token';

const cache = new Map();   // address -> { at, body }

/**
 * Re-decide the visibility of a CACHED body, on the current second. Everything else in the body
 * is a read and may be reused; the probability is a decision and may not.
 */
function revisit(token, body, trader) {
  const live = trader && trader.tokens ? trader.tokens.get(token) : null;
  const f = trader && trader.forecasts ? trader.forecasts.get(token) : null;
  const deployTs = vis.deployTsOf(live) !== null ? vis.deployTsOf(live)
    : (Number.isFinite(body.deploy_ts) ? body.deploy_ts : null);
  const nowChain = trader && typeof trader.now === 'function' ? trader.now() : Date.now() / 1000;
  const d = vis.forecastVisibility({
    forecast: f || null, deployTs, nowTs: nowChain,
    trainingWindowS: config.forecastDisplay.trainingWindowS,
    bands: config.forecastDisplay.bands,
    withhold: config.forecastDisplay.withhold,
    // OWNER_RULES 6.18 - stale chain data withholds here too, or this
    // surface keeps publishing after the others have stopped.
    dataDelayed: chainHealthMod.isDataDelayed(trader && trader.chainHealth, Math.floor(Date.now() / 1000)),
    // OWNER_RULES 3.21c — same three-state input as every other surface, from the same place.
    scamLaunch: scamLaunchOf(trader, token),
    /* TASK AG — the fate is a READ and lives in the cached body; only the DECISION is retaken
     * here. A fate does not change on the visibility clock, and re-querying it on every cache
     * hit would put a database read back on the serving path this cache exists to keep off it. */
    tokenFate: fateInput(body.fate)
  });
  const out = Object.assign({}, body);
  if (d.show) { const { type, v, paths, ...rest } = f; out.forecast = rest; out.forecast_withheld = null; }
  else { out.forecast = null; out.forecast_withheld = f ? d.reason : null; }
  out.forecast_withheld_label = out.forecast_withheld ? (vis.LABELS[out.forecast_withheld] || null) : null;
  if (d.outside_training_range === null) delete out.outside_training_range;
  else out.outside_training_range = d.outside_training_range;
  return out;
}

/**
 * @param {string} address
 * @param {object} trader   the live trader, for `listed` and for the forecast it already holds
 */
async function tokenView(address, trader, opts) {
  const raw = String(address || '').trim();
  if (!ADDR.test(raw)) { const e = new Error('address must be 0x + 40 hex'); e.code = 'BAD_ADDRESS'; throw e; }
  const token = raw.toLowerCase();

  // The cache holds the READS (identity, swaps, supply, fate). It must never hold a visibility
  // DECISION: the cache is `config.tokenView.cacheMs` old, and a token crosses out of the
  // training range on a clock the cache knows nothing about. On a hit the one function is asked
  // again, on the current second, and the four fields it owns are rewritten. (task Y §1b)
  const hit = opts && opts.fresh ? null : cache.get(token);
  if (hit && Date.now() - hit.at < config.tokenView.cacheMs) return revisit(token, hit.body, trader);

  // Read the trader's own view FIRST: `listed`, `held` and the engine-computed `holders`
  // all come from it, and it is the only authority on membership.
  const live = trader && trader.tokens ? trader.tokens.get(token) : null;

  const [tokensCol, swapsCol] = await Promise.all([readonly.collection('tokens'), readonly.collection('raw_swaps')]);
  const [ident, sig, facts] = await Promise.all([
    tokensCol.findOneNormalized({ _id: token },
      { projection: { name: 1, symbol: 1, decimals: 1, pools: 1, first_liquidity: 1, first_seen_ts: 1, first_seen_block: 1, curve_contract: 1 } }),
    deployTs(token),
    chain.tokenFacts(token)
  ]);

  // The last `trades` swaps, newest first, straight from the indexer.
  const swaps = await swapsCol.findArray({ token }, {
    sort: { block: -1, log_index: -1 },
    limit: config.tokenView.trades,
    projection: { tx_hash: 1, block: 1, ts: 1, direction: 1, quote_usd: 1, quote_unknown: 1,
      token_amount_raw: 1, token_decimals: 1, attributed_wallet: 1, initiator: 1, pool: 1 }
  });

  const decimals = facts.decimals !== null ? facts.decimals
    : (ident && Number.isFinite(ident.decimals) ? ident.decimals : null);

  // price_usd = quote_usd / (token_amount_raw / 10^decimals), from the LATEST PRICED swap —
  // the engine's formula (engine/src/state/tokens.js), not an oracle and not a stored field.
  let price_usd = null, price_ts = null, price_block = null;
  for (const s of swaps) {
    const dec = Number.isFinite(s.token_decimals) ? s.token_decimals : decimals;
    const amt = rawToFloat(s.token_amount_raw, dec);
    const usd = typeof s.quote_usd === 'number' ? s.quote_usd : null;
    if (usd === null || s.quote_unknown === true || !amt) continue;
    price_usd = usd / amt; price_ts = s.ts; price_block = s.block;
    break;
  }
  const mcap_usd = price_usd !== null && facts.supply !== null ? price_usd * facts.supply : null;

  const pools = (ident && Array.isArray(ident.pools) ? ident.pools : [])
    .concat(ident && ident.first_liquidity && ident.first_liquidity.pool ? [ident.first_liquidity.pool] : [])
    .concat(ident && ident.curve_contract ? [ident.curve_contract] : []);
  const launchTs = sig ? sig.ts : (ident && Number.isFinite(ident.first_seen_ts) ? ident.first_seen_ts : null);

  // wallet_class for every wallet in the trade list, in two batched reads.
  const wallets = [...new Set(swaps.map((s) => s.attributed_wallet || s.initiator).filter(Boolean))];
  let scores = new Map(), crewOf = new Map();
  if (wallets.length) {
    const scoreCol = await readonly.collection('wallet_scores');
    const rows = await scoreCol.findArray({ _id: { $in: wallets.map((w) => w + ':2') } },
      { projection: { wallet: 1, tier: 1, avg_hold_seconds: 1, closed_positions: 1 } });
    for (const r of rows) if (r.wallet) scores.set(r.wallet, r);
    if (await readonly.hasCollection('crews')) {
      const crewCol = await readonly.collection('crews');
      const cr = await crewCol.findArray({ members: { $in: wallets } }, { projection: { _id: 1, members: 1 }, limit: 50 });
      for (const c of cr) for (const m of c.members || []) if (wallets.includes(m)) crewOf.set(m, c._id);
    }
  }

  const trades = swaps.map((s) => {
    const w = s.attributed_wallet || s.initiator || null;
    const dec = Number.isFinite(s.token_decimals) ? s.token_decimals : decimals;
    const amt = rawToFloat(s.token_amount_raw, dec);
    const usd = typeof s.quote_usd === 'number' && s.quote_unknown !== true ? s.quote_usd : null;
    const p = usd !== null && amt ? usd / amt : null;
    return {
      token, sym: (ident && ident.symbol) || (sig && sig.sym) || null,
      block: s.block, ts: s.ts,
      side: s.direction === 'buy' ? 'buy' : 'sell',
      usd, wallet: w,
      wallet_class: classifyWallet(scores.get(w), crewOf.has(w)),
      crew_id: crewOf.get(w) || null,
      tx: s.tx_hash || null,
      price_usd: p,
      mcap_usd: p !== null && facts.supply !== null ? p * facts.supply : null
    };
  }).sort((a, b) => (a.ts || 0) - (b.ts || 0));      // oldest first, like /api/state.trades

  // Fate — the CURRENT collection, named by the pointer file, never hardcoded.
  const fc = fateCollections();
  let fate = null;
  if (fc.fate && await readonly.hasCollection(fc.fate)) {
    const f = await (await readonly.collection(fc.fate)).findOneNormalized({ _id: token });
    // OWNER_RULES 5.13 — an UNPUBLISHED state is withheld whole, evidence and all.
    // `stillborn` covers 60.9% of tokens and 71.0% of its rows have no known
    // deployer, so publishing it would put a number on the page that is about to
    // change. Withholding renders as NO FATE, which is the same thing this
    // endpoint already does for an unreadable pointer — it never renders a
    // substitute state, because showing `alive` for a withheld label would be an
    // invented fact rather than a missing one.
    fate = publishableFate(f, fc);
  }

  /* TASK AG — THE FATE TIMELINE IS A READ, NOT A RECONSTRUCTION.
   *
   * OWNER_RULES 5.6 makes `token_fate_events_<set>` append-only, one row per transition, so the
   * Token page's timeline is `find({token}).sort({seq:1})` on the `token_1_seq_1` index and
   * nothing is re-derived here. Reconstructing a history the database already holds is how two
   * answers to the same question get onto one page.
   *
   * EVERY ROW GOES THROUGH THE SAME 5.13 GUARD as the current state. `stillborn` is a
   * TRANSITION as well as a state — 299,312 of the 1,618,755 rows in `token_fate_events_v3` are
   * `stillborn` — so a timeline that did not filter would publish, row by row, exactly the
   * label the current-state guard withholds. The rows are dropped, not blanked and not
   * substituted; the timeline then reads as the transitions we may show, which is what the
   * current state already reads as.
   *
   * Bounded by `config.tokenView.fateEvents`, newest last. A token with no events carries an
   * EMPTY LIST, which says "no transition has been recorded" — and `null` when the set itself
   * is unknown, which says "we could not look". Those are different answers and are kept apart.
   */
  let fate_timeline = null;
  if (fc.events && await readonly.hasCollection(fc.events)) {
    const rows = await (await readonly.collection(fc.events))
      .findArray({ token }, { sort: { seq: 1 }, limit: config.tokenView.fateEvents,
        projection: { state: 1, block: 1, ts: 1, seq: 1, evidence: 1, links: 1 } });
    fate_timeline = rows
      // The SAME guard the current state goes through, used as the predicate it is. The row is
      // then projected from the original document, so this can never drift from the guard's
      // own field list.
      .filter((r) => publishableFate(r, fc) !== null)
      .map((r) => ({
        state: r.state, block: r.block, ts: r.ts,
        seq: r.seq === undefined ? null : r.seq,
        tx: r.evidence && typeof r.evidence.tx_hash === 'string' ? r.evidence.tx_hash : null,
        actor: r.evidence && typeof r.evidence.actor === 'string' ? r.evidence.actor : null,
        venue: r.evidence && typeof r.evidence.venue === 'string' ? r.evidence.venue : null,
        set: fc.set || null
      }));
  }

  // What the trader itself knows. `listed` is its own map — this endpoint never changes it.
  const listed = Boolean(live && live.status === 'watch');
  const f = trader && trader.forecasts ? trader.forecasts.get(token) : null;

  // TASK Y — THE SAME ONE FUNCTION `/api/state` AND THE STREAM ASK, asked here too.
  //
  // This endpoint used to read the `outside_training_range` the ENGINE stamped when the forecast
  // was produced. That is the §1b bug: a forecast made legitimately at 52 s carries `false` for
  // ever, so this surface would have served it at 262 s just as `/api/state` did. The age is now
  // recomputed from the token's CURRENT second on every request.
  //
  // The deploy second comes from the trader's own row when the token is listed — byte-identical
  // to what `/api/state` uses, so the two surfaces cannot disagree about the same token — and
  // from the `token_deployed` signal read above when it is not (the pin, §8, and search, §2).
  // Unknown stays unknown, and unknown withholds.
  const deployTsForGate = vis.deployTsOf(live) !== null ? vis.deployTsOf(live)
    : (sig && Number.isFinite(sig.ts) ? sig.ts : null);
  const nowChain = trader && typeof trader.now === 'function' ? trader.now() : Date.now() / 1000;
  const decision = vis.forecastVisibility({
    forecast: f || null,
    deployTs: deployTsForGate,
    nowTs: nowChain,
    trainingWindowS: config.forecastDisplay.trainingWindowS,
    bands: config.forecastDisplay.bands,
    withhold: config.forecastDisplay.withhold,
    // OWNER_RULES 6.18 - stale chain data withholds here too, or this
    // surface keeps publishing after the others have stopped.
    dataDelayed: chainHealthMod.isDataDelayed(trader && trader.chainHealth, Math.floor(Date.now() / 1000)),
    // OWNER_RULES 3.21c — same three-state input as every other surface, from the same place.
    scamLaunch: scamLaunchOf(trader, token),
    /* TASK AG — the fate this endpoint just read, already past the 5.13 guard. The engine's own
     * copy (`live.fate`) says the same thing for a LISTED token; this surface uses its own read
     * because it must answer for UNLISTED and PINNED tokens too (OWNER_RULES 2.7), which the
     * engine is not tracking and has nothing to say about. */
    tokenFate: fateInput(fate)
  });
  const oor = decision.outside_training_range;
  let forecast = null, withheld = null;
  if (decision.show) { const { type, v, paths, ...rest } = f; forecast = rest; }
  else if (f) withheld = decision.reason;

  const nowS = Date.now() / 1000;
  const body = {
    v: 1, ts: nowS, token,
    found: Boolean(ident || swaps.length || sig),
    sym: (ident && ident.symbol) || (sig && sig.sym) || null,
    name: (ident && ident.name) || null,
    decimals, supply: facts.supply, supply_raw: facts.supply_raw, supply_source: facts.source,
    listed,
    status: live ? live.status || null : null,
    held: Boolean(trader && trader.positions && trader.positions.has(token)),
    price_usd, price_ts, price_block,
    mcap_usd,
    holders: live && Number.isFinite(live.holders) ? live.holders : null,
    holders_note: live && Number.isFinite(live.holders) ? null : HOLDERS_UNKNOWN,
    deploy_ts: sig ? sig.ts : null,
    deploy_ts_source: sig ? sig.source : null,
    first_seen_ts: ident && Number.isFinite(ident.first_seen_ts) ? ident.first_seen_ts : null,
    age_s: launchTs === null ? null : Math.max(0, nowS - launchTs),
    pools: pools.length ? [...new Set(pools)] : [],
    /*
     * OWNER RULING 2026-10-10: THE OLD FATE SYSTEM NO LONGER REACHES A USER PAGE.
     *
     * `fate` and `fate_timeline` are still COMPUTED above - they are the indexer's own record and
     * other readers of this endpoint may want them - but they are published under a name that says
     * what they are, and nothing on a user page reads them. The status a reader sees is
     * `apts_status` and only that.
     *
     * The reason is measured, not stylistic: the old rule fires when any liquidity provider takes
     * its own position back out, so it called 67,912 tokens rugged, of which APTS does not agree on
     * 14,544. ROBIN was one of them, with $41.86K still in its pool.
     */
    indexer_fate_not_used_on_pages: fate,
    indexer_fate_timeline_not_used_on_pages: fate_timeline,
    apts_status: await aptsStatus(token),
    trades,
    trades_n: trades.length,
    // the honest window: these are the last N swaps, not "all trades"
    trades_window: { limit: config.tokenView.trades, oldest_ts: trades.length ? trades[0].ts : null },
    buyers_n: new Set(trades.filter((t) => t.side === 'buy').map((t) => t.wallet).filter(Boolean)).size,
    forecast,
    // the reason key, the same one /api/state and the stream use, so one label table serves all
    // three: 'model_update' | 'outside_training_range' | 'training_range_unknown'.
    forecast_withheld: withheld,
    forecast_withheld_label: withheld ? (vis.LABELS[withheld] || null) : null,
    ...(oor === null ? {} : { outside_training_range: oor }),
    source: 'indexer (read-only) + eth_call totalSupply/decimals'
  };
  cache.set(token, { at: Date.now(), body });
  if (cache.size > 200) for (const k of [...cache.keys()].slice(0, 100)) cache.delete(k);
  return body;
}

module.exports = { tokenView, classifyWallet, fateCollections, publishableFate, ADDR };
