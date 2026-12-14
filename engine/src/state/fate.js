/**
 * TOKEN FATE, AS THE WATCHLIST READS IT.   (task AG; OWNER_RULES 5.x, 2.1, 2.9)
 *
 * The engine owns the watchlist, so the engine is where a fate has to land: a token that has
 * been rugged, dumped by its deployer or dumped by an insider is not a candidate any more, and
 * leaving it on the list for the 60 s quiet rule to collect would keep a dead token in front of
 * a reader with a live-looking row (OWNER_RULES 2.5's complaint, one step earlier).
 *
 * THE READER IS SPLIT (OWNER_RULES 5.12), AND THIS IS THE DISPLAY SIDE.
 * Two pointer files exist and they are deliberately different:
 *
 *   state/fate-active.json        DISPLAY -> v3   the page, task AG (this file), v2.3's shadow
 *   state/fate-model-active.json  MODEL   -> v2   v2.2's rug-derived inputs, until the retrain
 *
 * This file reads the DISPLAY pointer and nothing else. It never reads, writes or falls back to
 * the model pointer: "train on what you serve" applies to labels, so repointing a graded model's
 * label source is a retrain-only action and cannot be a side effect of the page moving.
 *
 * NOTHING HERE WRITES. Fate is produced by `apts-fate` (derived/apts/bin/fate-live.mjs, a 60 s
 * loop) in the indexer database, which APTS may only read (OWNER_RULES 8.6). The engine is a
 * consumer: it asks what the fate set says and acts on it.
 *
 * NEVER INVENT A FATE. A token with no row is **alive by absence**, not by assertion. There is
 * no default state in this file, no `alive` filled in for a missing row, and no state inferred
 * from silence. A read that fails is UNKNOWN and changes nothing (OWNER_RULES 6.7a).
 *
 * IT IS READ AS OF THE CURRENT BLOCK, from the append-only EVENT log rather than from the
 * current-state collection. `token_fate_<set>` holds one row per token with the newest state on
 * it, which is the right answer at the live head and the wrong answer everywhere else: a
 * backtest asking "what did we know at block B" would be handed a label computed from blocks
 * after B. The event log carries `block` on every row, so the same query is correct at the head
 * and in a replay, and `src/source/indexer.js` bounds it like every other read (6.5: bound by
 * BLOCK, never by timestamp alone).
 */
import fs from 'node:fs';
import { CONFIG } from '../../config.js';
import { declareFateEventsBound } from '../source/indexer.js';

/**
 * THE FATES THAT REMOVE A TOKEN FROM THE WATCHLIST, and what each one does to the forecast.
 *
 * This is task AG's table, and it is NOT a copy of the fate set's severity ladder — it is the
 * watchlist's own policy about which findings end a token's candidacy. `lp_trim` (a removal
 * under 50%) and `dev_large_sell` (the >= 1% of supply arm, which is NOT a dump of the
 * deployer's own balance, OWNER_RULES 5.3) are deliberately absent: they are findings worth
 * showing, not grounds for removal. `stale` and `stillborn` are absent because they are rung-0
 * and REVERSIBLE (5.5, 5.13) — a token that goes quiet is the 60 s hype rule's business (2.1),
 * and the two must not be merged.
 *
 *   voids: true   the forecast is WITHDRAWN and the page says why (trader/src/forecastvisibility)
 *   voids: false  `dumped` removes the token with its own label; it is a price fact about a
 *                 market, not a finding about the people behind it, so it does not void.
 *
 * `rank` orders them when two arrive together, worst first, so a token that was dumped and then
 * rugged is removed AS rugged. It is not read from the fate set's SEVERITY map on purpose: a
 * number that means "how bad" over there would silently become "what the watchlist does" here.
 */
export const WATCHLIST_FATES = new Map([
  ['rugged', { voids: true, rank: 4, why: 'its liquidity was pulled' }],
  ['dev_dump', { voids: true, rank: 3, why: 'the deployer sold its own bag' }],
  ['insider_dump', { voids: true, rank: 2, why: 'a wallet linked to the deployer sold out' }],
  ['dumped', { voids: false, rank: 1, why: 'the price fell away from its peak' }],
]);

/** The states this engine acts on, as a plain array for a `$in`. */
export const REMOVING_STATES = [...WATCHLIST_FATES.keys()];

/**
 * THE DISPLAY POINTER — read per pass, never cached across passes and never hardcoded.
 *
 * OWNER_RULES 5.7 rebuilds fate into NEW collections and switches readers atomically; the
 * switch is a `rename(2)` over this file, so a reader either sees the whole old pointer or the
 * whole new one. Re-reading it per pass is what makes the switch take effect without a restart.
 *
 * An unreadable or malformed pointer is UNKNOWN: no collection, no fate, nothing removed. It is
 * NOT a fallback to a name we happen to remember — a stale hardcoded name would keep serving a
 * set the owner has moved off.
 */
export function readFatePointer(file = CONFIG.FATE_POINTER) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const name = (s) => (typeof s === 'string' && /^[a-z0-9_]+$/i.test(s) ? s : null);
    const events = name(j && j.events);
    if (!events) return EMPTY_POINTER;
    return {
      set: (j.set && String(j.set)) || null,
      fate: name(j.fate),
      events,
      /* OWNER_RULES 5.13 — states that are BUILT and VERIFIED but must NOT be published yet.
       * The list lives in the pointer file because the processes that must honour it are in
       * three different repos and cannot share a module; a hardcoded copy here would be the
       * worse failure the day the list changes. Default [] — an absent list withholds nothing
       * and must never be guessed at. */
      unpublished: Array.isArray(j.unpublished_states)
        ? j.unpublished_states.filter((x) => typeof x === 'string') : [],
    };
  } catch {
    return EMPTY_POINTER;
  }
}

const EMPTY_POINTER = Object.freeze({ set: null, fate: null, events: null, unpublished: [] });

/**
 * OWNER_RULES 5.13 — the fate this engine may act on and publish, or null.
 *
 * `stillborn` is BUILT and VERIFIED and covers **291,355 of 478,761 tokens (60.9%)**, with
 * **71.0% of its rows carrying no known deployer**. It is withheld by the READER, not missing
 * from the data, so a reader that does not honour `unpublished_states` publishes it.
 *
 * WITHHELD WHOLE, AND WITHHELD FROM THE DECISION TOO. The state, its evidence and its links all
 * go, and the row is invisible to the removal rule as well as to the page. That is deliberate:
 * a removal IS a publication — the reader sees the row vanish and a "What changed" line saying
 * why — so acting on a state we may not name would publish it in the only way that matters.
 * Today it changes nothing measurable (`stillborn` is not in WATCHLIST_FATES), and that is the
 * point of writing it as a rule instead of relying on the coincidence.
 *
 * It never substitutes another state. A withheld label renders as NO FATE, which is what an
 * unreadable pointer already renders as; showing `alive` in its place would be an invented fact
 * rather than a missing one (OWNER_RULES 6.7a, REPORTING_RULES 6).
 */
export function publishableFate(row, ptr) {
  if (!row || !row.state) return null;
  const unpublished = (ptr && Array.isArray(ptr.unpublished)) ? ptr.unpublished : [];
  if (unpublished.includes(row.state)) return null;
  return row;
}

/** The shape the rest of the engine and the page see. Evidence travels WITH the state (3.21). */
function fateView(doc, ptr) {
  const ev = doc.evidence || {};
  const links = doc.links || {};
  return {
    state: doc.state,
    block: Number.isFinite(doc.block) ? doc.block : null,
    ts: Number.isFinite(doc.ts) ? doc.ts : null,
    /* The evidence link the reader can check the claim against. `tx_hash` is the transaction
     * the fate event was decided on — the liquidity removal, or the sell. A fate row without
     * one is published without one; an invented link is worse than a missing link. */
    tx: typeof ev.tx_hash === 'string' ? ev.tx_hash : null,
    tx_link: typeof links.tx === 'string' ? links.tx : null,
    actor: typeof ev.actor === 'string' ? ev.actor : null,
    pool: typeof ev.pool === 'string' ? ev.pool : null,
    venue: typeof ev.venue === 'string' ? ev.venue : null,
    set: ptr.set || null,
  };
}

/**
 * The live fate consumer.
 *
 * One batched read per pass over the tokens the engine is tracking — `{token: {$in: […]}}` on
 * the event log's `token_1_seq_1` index, bounded to the current block — so the cost is one
 * query per pass rather than one per token, and it does not grow with the launch rate. The
 * tracked set is capped at CONFIG.MAX_TRACKED_TOKENS (500).
 *
 * It asks ONLY for the states that remove a token (`REMOVING_STATES`). That is not an
 * optimisation dressed up as a rule: those are the only states this class acts on, and asking
 * for the rest would invite a future reader to treat the answer as "the token's fate", which it
 * is not — it is "the finding that ends it, if there is one".
 */
export class FateWatch {
  constructor(reader, opts = {}) {
    this.reader = reader;
    this.pointerFile = opts.pointerFile || CONFIG.FATE_POINTER;
    this.everyMs = Number.isFinite(opts.everyMs) ? opts.everyMs : CONFIG.FATE_SCAN_MS;
    this._lastMs = 0;
    this._collections = null;        // names PROVED to exist; a "no" is never remembered
    this.stats = { passes: 0, rows: 0, removed: 0, withheld: 0, errors: 0, set: null };
    this.lastError = null;
  }

  /**
   * Is a pass due? The clock is a PARAMETER, not `Date.now()` assumed.
   *
   * In a replay the caller passes the chain clock, so the scan happens every `everyMs` of CHAIN
   * time rather than of wall-clock time. Left on the wall clock, a backtest that replays an hour
   * in ten seconds would run two passes where the live engine runs 720, and the replayed engine
   * would keep tokens the live one drops — a difference in behaviour between the thing measured
   * and the thing served, which is what OWNER_RULES 3.10 is about.
   */
  due(nowMs = Date.now()) { return nowMs - this._lastMs >= this.everyMs; }

  /**
   * The fates of `tokens`, as of `asOf`, already filtered through OWNER_RULES 5.13.
   *
   * `nowMs` is the same clock `due()` was asked with — see there for why it is a parameter.
   *
   * @returns {Promise<Map<string, object>>} token -> {state, block, ts, tx, …}. A token with no
   *          removing fate is simply ABSENT from the map — never present with a null state, and
   *          never present with an invented `alive`.
   */
  async scan(tokens, asOf, nowMs = Date.now()) {
    this._lastMs = nowMs;
    const out = new Map();
    if (!tokens || !tokens.length) return out;
    const ptr = readFatePointer(this.pointerFile);
    this.stats.set = ptr.set;
    if (!ptr.events) return out;                    // unknown pointer -> unknown fate -> no action
    if (!(await this.hasEvents(ptr.events))) return out;
    let rows;
    try {
      /* The bound is declared for the name the pointer gave, and only for the fate family.
       * `reader.find()` then applies `block <= asOf.block` like every other read; a name that
       * is not a fate event log throws here rather than being read unbounded. */
      declareFateEventsBound(ptr.events);
      rows = await this.reader.find(ptr.events,
        { token: { $in: tokens }, state: { $in: REMOVING_STATES } }, asOf,
        { projection: { token: 1, state: 1, block: 1, ts: 1, evidence: 1, links: 1 } });
    } catch (e) {
      /* A failed read is UNKNOWN, not "no fate". Nothing is removed and nothing is labelled;
       * the next pass asks again. Swallowing this into an empty answer would publish "we looked
       * and this token is fine" on the strength of a query that never ran (OWNER_RULES 6.7a). */
      this.stats.errors++;
      this.lastError = e;
      return out;
    }
    this.stats.passes++;
    for (const doc of rows) {
      if (!doc || typeof doc.token !== 'string' || !WATCHLIST_FATES.has(doc.state)) continue;
      this.stats.rows++;
      const published = publishableFate(doc, ptr);
      if (!published) { this.stats.withheld++; continue; }      // 5.13 — withheld whole
      const view = fateView(published, ptr);
      const prev = out.get(doc.token);
      if (!prev || WATCHLIST_FATES.get(view.state).rank > WATCHLIST_FATES.get(prev.state).rank) {
        out.set(doc.token, view);
      }
    }
    return out;
  }

  /**
   * Does the pointed-at event collection exist? Asked, never assumed.
   *
   * Only a YES is remembered. A "no" is not cached, because a set can be built after this process
   * starts — caching the absence would mean a reader that happened to start first never sees the
   * new set, and the 5.7 switch would silently do nothing for it.
   */
  async hasEvents(name) {
    if (this._collections && this._collections.has(name)) return true;
    const names = new Set();
    try {
      for await (const c of this.reader.db.listCollections({})) names.add(c.name);
    } catch (e) { this.stats.errors++; this.lastError = e; return false; }
    if (!names.has(name)) return false;
    if (!this._collections) this._collections = new Set();
    this._collections.add(name);
    return true;
  }
}

/**
 * The "What changed" line for a removal.   (task AG: the reason AND an evidence link.)
 *
 * One sentence, the reason in words, and the transaction the finding was made on so a reader
 * can check it rather than trust it. A fate row with no transaction says so rather than
 * carrying an empty link.
 */
export function removalLine(sym, token, fate) {
  const what = WATCHLIST_FATES.get(fate.state);
  const name = sym || String(token).slice(0, 8);
  const ev = fate.tx ? ` Evidence: ${fate.tx_link || fate.tx}` : ' No transaction was recorded with this fate row.';
  return `${name} is off the watchlist: fate ${fate.state} — ${what ? what.why : 'a fate the watchlist removes on'}`
    + `${fate.block === null ? '' : ` at block ${fate.block}`}.`
    + (what && what.voids
      ? ' Its forecast is withdrawn.'
      : ' Its forecast is not voided by this label — it stops being shown because the token left the list.')
    + ev;
}
