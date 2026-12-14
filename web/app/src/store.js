// The view state. Built only from CONTRACT v1 messages — the browser never
// simulates anything. A field the backend has not sent is null, and the UI
// renders an honest empty state for it.
import { CONFIG } from './config.js';
import { has } from './util.js';

export const AGENTS = ['scout', 'crew', 'wal', 'flow'];

export const S = {
  now: Date.now() / 1000,
  skew: null,            // serverTs - localTs, so ages and clocks match the chain
  block: null,
  conn: 'connecting',    // connecting | live | reconnecting | mock | fixture
  connNote: '',
  gotState: false,
  tokens: [],
  byAddr: new Map(),
  trades: [],            // newest first, across tokens
  positions: [],         // open only
  closedPos: new Map(),  // token -> last closed position
  orders: [],
  calls: [],
  feed: [],
  agentStats: {},
  funnel: null,
  bankroll: null,
  accuracy: null,
  // Task L group C: the trader already publishes these on /api/state and on every
  // `bankroll` message. The page simply never read them, so observe-only was invisible.
  // `null` means the backend has not said — which renders as no banner, not as "trading".
  mode: null,            // "observe_only" | "trading" | …, exactly as the trader sends it
  modeInfo: null,        // { mode, variant, reason, trading_since_ts }
  // TASK Y — /api/state.forecast_display. The ONE switch, as the backend states it:
  // { withheld, reason, label, training_window_s, … }. null means the backend has not said,
  // which is not "showing" and not "withheld" — it simply adds no global reason.
  forecastDisplay: null,
  /* TASK AP — OWNER_RULES 6.17. How old the chain data behind this page is, as the BACKEND
   * states it: { stale, unknown, data_age_s, label, … }. `null` means nothing has said yet,
   * which is not "fresh" — renderTop() prints nothing rather than a reassurance it has no
   * evidence for. The page never computes the age or the wording; it is told both, for the
   * same reason the forecast labels work that way (see forecastDisplay above). */
  chainHealth: null,
  equityHist: [],        // [{ts, equity}] the live book, from /api/state.equity + bankroll msgs
  equityNaive: [],       // [{ts, equity}] the naive-momentum shadow book (the dashed line)
  equityStart: null,     // bankroll_start_usd, from /api/versions.locked
  rulebooks: [],         // [{proposal_id, version, change, series:[{ts,equity}]}] — the live race
  rulebooksNote: null,   // the API's own sentence when there is no rulebook racing yet
  versions: null,        // GET /api/versions -> .versions
  activeVersion: null,
  tunables: null,
  crews: null,           // GET /api/crews -> .crews
  crewsNote: null,
  crewLaunches: null,
  launchOutcomes: null,
  wallets: new Map(),    // address -> GET /api/wallet/:address
  proposal: null,
  proposalDecision: null,
  focus: null,
  // Task R §8 — the address the open Token page is holding, and what the read-only
  // GET /api/token/:address last said about it. `pin` is set on entering the page and
  // cleared on leaving it; nothing else may write it.
  pin: null,
  pinView: null,         // the last /api/token/:address body, verbatim
  pinError: null,        // 'not_found' | 'bad_address' | 'unreachable' — never a guess
  tab: 'list',           // 'list' | 'recent'  (task R §3)
  lastMsgTs: null,       // when the stream last said anything at all
  rev: 0                 // bumped on every change, so renderers can skip work
};

const touch = () => { S.rev++; };
export const nowTs = () => Date.now() / 1000 + (S.skew || 0);

function clock(ts) {
  if (!has(ts)) return;
  const skew = ts - Date.now() / 1000;
  // The newest message wins, so back-filled history cannot drag the clock
  // backwards. Server and browser agreeing within 3 s counts as no skew.
  if (S.skew === null || skew > S.skew) S.skew = Math.abs(skew) <= 3 ? 0 : skew;
}

export function newToken(addr) {
  const t = {
    token: addr, sym: '', name: '', chainStatus: 'watch', block: null, ts: null,
    mcap_usd: null, holders: null, age_s: null, dev_share: null, crew_exits: null,
    deployer: null, creation_kind: null, bornTs: null, seenTs: nowTs(),
    fc: null, fcPrev: null, fcHist: [], priceHist: [], trades: [], drops: [], tradeKeys: new Set(),
    // Task R §7 / OWNER_RULES 2.6 — the crowd is FILLED FROM THE TRADE HISTORY, the same
    // source the trades list reads. There is no second array to fall out of step with it;
    // `wallets` below is a memoised projection of `trades`, not a parallel record.
    walletsCache: null, walletsKey: -1,
    // CONTRACT v1.2 `token.outside_training_range` — optional on the TOKEN message, for a
    // token listed under the 2-hour window that carries no forecast at all. Absent = unknown.
    outside_training_range: null,
    // TASK Y — why this token has no probability, as the backend's one visibility function
    // decided it at SERVE time: 'model_update' | 'outside_training_range' |
    // 'training_range_unknown'. null means nothing is being withheld.
    withheld: null,
    // Task R §8 — a token opened by address that the engine is NOT listing. It is held for
    // the reader only: it never enters orderedTokens(), so pinning changes visibility and
    // never eligibility (OWNER_RULES 2.7).
    pinnedOnly: false,
    listed: null,          // null = not told; true/false from /api/state or /api/token
    droppedTs: null,       // when the engine last said `dropped` — task R §3 "Recent"
    // from the engine's `token` message and from GET /api/token/:address — never computed here
    /* owner ruling 2026-10-10: the APTS label is the only source of a token's status */
    aptsStatus: null,
    // TASK AG — the append-only transition list from GET /api/token/:address. `null` means
    // token has no transition that may be published. The page says different things for the two.
    apiTs: null,           // when /api/token/:address last answered for this token
    pulse: { scout: -99, crew: -99, wal: -99, flow: -99 },
    lastD: { scout: 0, crew: 0, wal: 0, flow: 0 },
    shoal: null, shoalKey: '', mini: null, miniKey: '', prevShoal: null, shoalFade: 1
  };
  S.byAddr.set(addr, t);
  S.tokens.push(t);
  return t;
}
export const tokenOf = (addr) => S.byAddr.get(addr) || newToken(addr);

/**
 * One point on the token's price line.
 *
 * TASK L GROUP A. This used to be `if (last && ts - last.t < 0.2) { last.m = mcap; return; }`,
 * which is only right while points arrive in order. /api/state now replays the last five
 * minutes of trades, and those are OLDER than the market cap the `token` message just
 * recorded — so `ts - last.t` was negative, every replayed trade took the "too soon" branch,
 * and sixty trades collapsed into the single point that was already there. Measured before
 * the fix: 60 trades on the first token, priceHist length 1.
 *
 * The array is kept in time order and a point is merged only with a point within 0.2 s of
 * it, wherever in the array that is. Nothing is interpolated: a gap in the trades is a gap
 * in the line.
 */
function priceSample(t, ts, mcap) {
  if (!has(mcap) || !has(ts)) return;
  const h = t.priceHist;
  const last = h[h.length - 1];
  if (!last || ts > last.t + 0.2) { h.push({ t: ts, m: mcap }); }
  else if (Math.abs(ts - last.t) <= 0.2) { last.m = mcap; }
  else {
    // out of order — the history replay. Insert where it belongs, or merge with the
    // neighbour it is within 0.2 s of.
    let i = h.length - 1;
    while (i >= 0 && h[i].t > ts) i--;
    if (i >= 0 && Math.abs(h[i].t - ts) <= 0.2) { h[i].m = mcap; return; }
    if (i + 1 < h.length && Math.abs(h[i + 1].t - ts) <= 0.2) { h[i + 1].m = mcap; return; }
    h.splice(i + 1, 0, { t: ts, m: mcap });
  }
  if (h.length > 400) h.shift();
}

// ---- contract messages ----------------------------------------------------
let bulk = false;        // true while a whole /api/state is being replayed
export function applyMsg(msg) {
  if (!msg || !msg.type) return;
  S.lastMsgTs = Date.now() / 1000 + (S.skew || 0);
  if (has(msg.ts)) clock(msg.ts);
  if (has(msg.block)) S.block = Math.max(S.block || 0, msg.block);
  const m = msg;
  switch (m.type) {
    // A new WS client is greeted with the whole of /api/state (trader src/api/ws.js).
    case 'hello':
      if (m.state) applyState(m.state);
      break;
    case 'token': {
      const t = tokenOf(m.token);
      t.sym = m.sym || t.sym; t.name = m.name || t.name;
      t.chainStatus = m.status || t.chainStatus;
      t.block = has(m.block) ? m.block : t.block;
      t.ts = has(m.ts) ? m.ts : t.ts;
      t.seenTs = nowTs();
      if (has(m.mcap_usd)) { t.mcap_usd = m.mcap_usd; priceSample(t, m.ts || nowTs(), m.mcap_usd); }
      if (has(m.holders)) t.holders = m.holders;
      if (has(m.age_s)) { t.age_s = m.age_s; if (t.bornTs === null) t.bornTs = (m.ts || nowTs()) - m.age_s; }
      if (has(m.dev_share)) t.dev_share = m.dev_share;
      if (has(m.crew_exits)) t.crew_exits = m.crew_exits;
      if (has(m.deployer)) t.deployer = m.deployer;
      if (has(m.creation_kind)) t.creation_kind = m.creation_kind;
      // OWNER_RULES 3.21d — the score AND its components ride along, so a reader can see
      // which evidence carried the flag rather than trusting one number.
      if (has(m.launch_scam)) t.launch_scam = m.launch_scam;
      /* OWNER RULING 2026-10-10: THE OLD FATE SYSTEM IS NOT KEPT ANY MORE.
       *
       * It called ROBIN "rugged" with $41.86K still in its pool, because its rule fires whenever
       * ANY liquidity provider takes its own position back out - on ROBIN a third party that had
       * opened its own pool 3,710 blocks after the token started trading. Across the index it
       * calls 67,912 tokens rugged and APTS disagrees on 14,544 of them.
       *
       * A token's status now comes from `apts_status` and from nothing else. The engine may keep
       * sending `fate`; the page drops it on the floor. */
      // CONTRACT v1.2: the flag may ride on the TOKEN message when there is no forecast to
      // carry it. Boolean only — anything else stays unknown, which renders as no label.
      if (typeof m.outside_training_range === 'boolean') t.outside_training_range = m.outside_training_range;
      // TASK Y §1b — THE WITHDRAWAL. A probability already on screen has to be taken back when
      // the token ages past the validated range, and the only thing that can take it back is the
      // backend saying so: this message is the trader's serve-time re-evaluation arriving. The
      // page still computes no cutoff of its own — it is told, and it obeys.
      if (typeof m.forecast_withheld === 'string' && m.forecast_withheld) t.withheld = m.forecast_withheld;
      else if (m.forecast_withheld === null) t.withheld = null;
      // Membership, straight from the backend. A `dropped` message is the engine saying the
      // token has left the watchlist (OWNER_RULES 2.1's 60 s quiet rule); the moment it says
      // so is what task R §3's "Recent" tab counts from.
      if (m.status === 'dropped') { if (t.listed !== false) t.droppedTs = nowTs(); t.listed = false; }
      else if (m.status === 'watch' || m.status === 'buying') { t.listed = true; t.pinnedOnly = false; }
      break;
    }
    case 'trade': {
      const t = tokenOf(m.token);
      // Task L group A: /api/state now replays the last five minutes of trades, and the
      // socket's `hello` replays the same snapshot again a moment later. A trade already
      // recorded is dropped rather than counted twice — a duplicate would inflate the
      // trades-per-minute tiebreak, the crowd and the price line.
      // The key must identify a SWAP, not a transaction: one transaction routinely carries
      // several swap logs (`raw_swaps._id` is `<tx>:<log_index>`), and the CONTRACT `trade`
      // message has no log index to carry. Keying on `tx` alone collapsed them — measured on
      // 0x665ab4… (FOLD), 60 swaps arrived and 20 trades were kept. Task L's property is
      // unchanged: the /api/state replay and the socket's `hello` replay of the same trade are
      // byte-identical and still de-duplicate.
      const key = (m.tx || '') + ':' + m.ts + ':' + (m.wallet || '') + ':' + (m.side || '') + ':' + (m.usd || '');
      if (t.tradeKeys.has(key)) break;
      t.tradeKeys.add(key);
      if (t.tradeKeys.size > 600) t.tradeKeys = new Set([...t.tradeKeys].slice(-300));
      if (m.sym) t.sym = m.sym;
      t.seenTs = nowTs();
      // v1.1: the trade carries the price and market cap AT that trade, so its ring is
      // placed exactly instead of at the last mcap that happened to be around.
      const mcap = has(m.mcap_usd) ? m.mcap_usd : null;
      if (mcap !== null) { t.mcap_usd = mcap; priceSample(t, m.ts || nowTs(), mcap); }
      const rec = { ts: m.ts, block: m.block, side: m.side, buy: m.side === 'buy', usd: m.usd,
        wallet: m.wallet, cls: m.wallet_class || 'unscored', crew_id: m.crew_id || null, tx: m.tx || null,
        sym: t.sym, token: m.token, m: mcap !== null ? mcap : t.mcap_usd,
        price_usd: has(m.price_usd) ? m.price_usd : null };
      t.trades.unshift(rec); if (t.trades.length > 240) t.trades.length = 240;
      t.drops.push(rec); if (t.drops.length > 120) t.drops.shift();
      S.trades.unshift(rec); if (S.trades.length > 400) S.trades.length = 400;
      t.walletsKey = -1;        // the crowd's projection of `trades` is now stale
      break;
    }
    case 'forecast': {
      const t = tokenOf(m.token);
      if (m.sym) t.sym = m.sym;
      t.seenTs = nowTs();
      const prev = t.fc;
      t.fcPrev = prev; t.fc = m;
      // A forecast only reaches this page when the backend's one visibility function allowed it
      // (trader/src/forecastvisibility.js), so its arrival clears whatever was being withheld.
      t.withheld = null;
      if (has(m.mcap_usd)) { t.mcap_usd = m.mcap_usd; priceSample(t, m.ts || nowTs(), m.mcap_usd); }
      if (has(m.p_target)) {
        t.fcHist.push({ t: m.ts || nowTs(), p: m.p_target });
        if (t.fcHist.length > 400) t.fcHist.shift();
      }
      // an agent's dot flares when its own points changed
      if (prev && prev.points && m.points) {
        for (const a of AGENTS) {
          const d = (m.points[a] || 0) - (prev.points[a] || 0);
          if (Math.abs(d) >= 0.0005) { t.lastD[a] = d; t.pulse[a] = nowTs(); }
        }
      }
      break;
    }
    case 'feed': {
      S.feed.unshift({ ts: m.ts, agent: m.agent, sym: m.sym, token: m.token, text: m.text,
        points: m.points, id: (m.token || '') + ':' + (m.ts || 0) + ':' + (m.agent || '') });
      if (S.feed.length > 60) S.feed.length = 60;
      break;
    }
    case 'agent_stats':
      S.agentStats[m.agent] = { per_min: m.per_min || {}, ts: m.ts };
      break;
    case 'funnel':
      S.funnel = m;
      break;
    case 'position': {
      const open = m.status === 'open';
      S.positions = S.positions.filter((p) => p.token !== m.token);
      if (open) S.positions.push(m); else S.closedPos.set(m.token, m);
      if (m.token) { const t = tokenOf(m.token); t.seenTs = nowTs(); if (m.sym) t.sym = m.sym; }
      break;
    }
    case 'order':
      S.orders.unshift(m); if (S.orders.length > 200) S.orders.length = 200;
      break;
    case 'call':
      S.calls = S.calls.filter((c) => c.id !== m.id);
      S.calls.unshift(m); if (S.calls.length > 200) S.calls.length = 200;
      break;
    case 'bankroll': {
      // Every bankroll document is tagged with its book (`variant`: "live",
      // "naive_shadow", "rulebook:<id>" — status/C2.md §C/§E). Today the trader relays
      // only the live book, but the shadow books' equity must never be shown as the
      // Trader's own bankroll if that ever changes.
      if (m.variant && m.variant !== 'live') break;
      if (m.mode) S.mode = m.mode;
      S.bankroll = m;
      const last = S.equityHist[S.equityHist.length - 1];
      if (!last || Math.abs(last.equity - m.equity) > 1e-9) S.equityHist.push({ ts: m.ts || nowTs(), equity: m.equity });
      if (S.equityHist.length > 600) S.equityHist.shift();
      break;
    }
    case 'accuracy':
      S.accuracy = m;
      break;
    // TASK AP — OWNER_RULES 6.17. The engine's freshness verdict, relayed by the trader.
    // Stored whole; `renderTop()` branches on `stale` and prints `label`, nothing else.
    case 'chain_health':
      S.chainHealth = m;
      break;
    // The trader broadcasts this when it leaves observe-only (src/index.js trader.on('mode')).
    case 'mode':
      if (m.mode) S.mode = m.mode;
      S.modeInfo = Object.assign({}, S.modeInfo, m);
      break;
    default:
      break; // unknown types are ignored, never guessed at
  }
  if (!bulk) retire();
  touch();
}

// GET /api/state — everything the dashboard needs on first paint.
export function applyState(st) {
  if (!st || typeof st !== 'object') return;
  // The trader sends `forecasts` and `agent_stats` as objects keyed by token/agent
  // (verified against a running apts-trader); accept a list too.
  const list = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
  const each = (v, fn) => list(v).forEach(fn);
  bulk = true;
  each(st.tokens, (t) => applyMsg({ ...t, type: 'token' }));
  each(st.forecasts || st.latest_forecasts, (f) => applyMsg({ ...f, type: 'forecast' }));
  // Task L group A: the last five minutes of trades, oldest first. applyMsg unshifts, so
  // oldest-first in is newest-first out — the order a live socket would have produced.
  const trades = (Array.isArray(st.trades) ? st.trades.slice() : []).sort((a, b) => (a.ts || 0) - (b.ts || 0));
  each(trades, (t) => applyMsg({ ...t, type: 'trade' }));
  each(st.positions, (p) => applyMsg({ ...p, type: 'position' }));
  // `orders` and `calls` arrive NEWEST first (the trader sorts ts:-1) and applyMsg unshifts
  // each one, which reversed them: the Accuracy page's graded table and the Trader page's
  // order log were showing the OLDEST rows at the top (task L group B). Replaying them
  // oldest-first puts them back in the order the socket would have delivered.
  const oldestFirst = (v) => list(v).slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
  each(oldestFirst(st.orders), (o) => applyMsg({ ...o, type: 'order' }));
  each(oldestFirst(st.calls), (c) => applyMsg({ ...c, type: 'call' }));
  // the feed arrives newest-first or oldest-first; normalise to newest-first
  const feed = (Array.isArray(st.feed) ? st.feed.slice() : []).sort((a, b) => (a.ts || 0) - (b.ts || 0));
  each(feed, (f) => applyMsg({ ...f, type: 'feed' }));
  each(st.agent_stats, (a) => applyMsg({ ...a, type: 'agent_stats' }));
  // TASK AP — /api/state.chain, so the pill is right on FIRST PAINT. Without this the page
  // would open reading "block N" beside stale data and only correct itself up to 30 s later,
  // when the engine's next heartbeat arrived — which is the window a reader actually looks in.
  if (st.chain && typeof st.chain === 'object') S.chainHealth = { ...st.chain, type: 'chain_health' };
  if (st.funnel) applyMsg({ ...st.funnel, type: 'funnel' });
  if (st.bankroll) applyMsg({ ...st.bankroll, type: 'bankroll' });
  if (st.accuracy) applyMsg({ ...st.accuracy, type: 'accuracy' });
  // Task L group A: "How the chance moved" had no points until a second forecast arrived.
  // { token: [{ts, p_target}] } oldest first, merged with whatever the socket has already
  // delivered and de-duplicated on ts — nothing is interpolated between the points.
  if (st.forecast_history && typeof st.forecast_history === 'object') {
    for (const [addr, hist] of Object.entries(st.forecast_history)) {
      if (!Array.isArray(hist) || !hist.length) continue;
      const t = S.byAddr.get(addr);
      if (!t) continue;
      const byTs = new Map(t.fcHist.map((q) => [q.t, q]));
      for (const q of hist) if (q && has(q.ts) && has(q.p_target)) byTs.set(q.ts, { t: q.ts, p: q.p_target });
      t.fcHist = [...byTs.values()].sort((a, b) => a.t - b.t).slice(-400);
    }
  }
  // Task L group C. `mode` / `mode_info` are already on /api/state; the page never read them.
  if (st.mode) S.mode = st.mode;
  if (st.mode_info) S.modeInfo = st.mode_info;
  // TASK Y — the one switch, and the per-token reasons that come with the snapshot.
  if (st.forecast_display && typeof st.forecast_display === 'object') S.forecastDisplay = st.forecast_display;
  for (const row of list(st.tokens)) {
    if (!row || !row.token) continue;
    const t = S.byAddr.get(row.token);
    if (!t) continue;
    t.withheld = typeof row.forecast_withheld === 'string' && row.forecast_withheld ? row.forecast_withheld : null;
    // a snapshot that carries no forecast for this token must not leave the last one on screen
    if (t.withheld && st.forecasts && !st.forecasts[row.token]) { t.fc = null; t.fcHist = []; }
  }
  // /api/state.versions is {active, tunables}; the list of versions comes from /api/versions.
  if (Array.isArray(st.versions)) S.versions = st.versions;
  else if (st.versions && typeof st.versions === 'object') {
    if (st.versions.active) S.activeVersion = st.versions.active;
    if (st.versions.tunables) S.tunables = st.versions.tunables;
  }
  if (Array.isArray(st.proposals) && st.proposals.length) S.proposal = pickProposal(st.proposals);
  else if (st.proposal) S.proposal = st.proposal;
  applyEquity(st.equity);
  bulk = false;
  // Task M §2: a token that has left /api/state has left the watchlist, and its
  // forecast must not be shown any more. /api/state is the authority on membership,
  // so anything it no longer carries is dropped here rather than aged out on a
  // client-side timer. Held and buying tokens are never dropped — the trader's own
  // position outranks the engine's list. Only a payload that actually carries a
  // token list may prune, so a malformed or partial answer cannot empty the page.
  const named = list(st.tokens).map((t) => t && t.token).filter(Boolean);
  if (named.length) {
    const live = new Set(named);
    // Membership, from the authority. Task R §8: a PINNED token that has left the list is
    // marked `listed: false` and kept, so the page can say "not in watchlist" — it is not
    // re-added to the list and gains nothing by being held open.
    S.tokens.forEach((t) => { if (!t.pinnedOnly) t.listed = live.has(t.token); });
    const keep = S.tokens.filter((t) => live.has(t.token) || t.token === S.pin || statusOf(t) === 'in' || statusOf(t) === 'buying');
    if (keep.length !== S.tokens.length) {
      S.byAddr.clear();
      keep.forEach((t) => S.byAddr.set(t.token, t));
      S.tokens = keep;
    }
  }
  retire();
  S.gotState = true;
  touch();
}

// GET /api/equity, and the same block inside /api/state:
//   { started_ts, live:{series}, naive_shadow:{series}, rulebooks:[{…, series}], rulebooks_note }
// A bare array is accepted too. Nothing here is synthesised: a book with no series
// simply has no line.
export function applyEquity(e) {
  if (!e) return;
  const pts = (v) => (Array.isArray(v) ? v : []).filter((p) => p && has(p.equity)).map((p) => ({ ts: p.ts, equity: p.equity }));
  if (Array.isArray(e)) { S.equityHist = pts(e); touch(); return; }
  if (typeof e !== 'object') return;
  // The API series is written every 60 s; `bankroll` messages arrive sooner. Keep the
  // points already observed past the end of the stored series instead of dropping them,
  // so the live line does not snap backwards on each refresh. Both halves are recorded
  // snapshots — nothing here is interpolated.
  const live = pts(e.live && e.live.series);
  if (live.length) {
    const end = live[live.length - 1].ts;
    S.equityHist = live.concat(S.equityHist.filter((p) => has(p.ts) && p.ts > end));
  }
  S.equityNaive = pts(e.naive_shadow && e.naive_shadow.series);
  S.rulebooks = (Array.isArray(e.rulebooks) ? e.rulebooks : [])
    .map((r) => ({ ...r, series: pts(r && r.series) }))
    .filter((r) => r.series.length);
  S.rulebooksNote = e.rulebooks_note || null;
  touch();
}

// The proposal the page asks the owner about: the one still awaiting a decision,
// otherwise the one under shadow, otherwise the newest.
export function pickProposal(list) {
  if (!Array.isArray(list) || !list.length) return null;
  return list.find((p) => p && p.status === 'open')
    || list.find((p) => p && p.status === 'shadow')
    || list[0];
}

// ---- housekeeping ---------------------------------------------------------
function retire() {
  const now = nowTs();
  if (S.tokens.length <= 8) return;
  const keep = S.tokens.filter((t) => {
    const st = statusOf(t);
    const stale = now - t.seenTs;
    // Task R §8 — an open Token page pins its token. It never disappears under the reader,
    // whatever the watchlist does, for as long as the page is open.
    if (t.token === S.pin) return true;
    if (st === 'in' || st === 'buying') return true;
    if ((st === 'closed' || st === 'dropped') && stale > 90) return false;
    return stale < 900;
  });
  if (keep.length !== S.tokens.length) {
    S.byAddr.clear();
    keep.forEach((t) => S.byAddr.set(t.token, t));
    S.tokens = keep;
  }
  // Task M §4: the watchlist scrolls, so there is no longer a fixed ceiling on how
  // many tokens it can hold. The old "keep at most 14" rule threw away tokens the
  // backend still lists; membership now follows /api/state (applyState) and the
  // staleness rules above, and nothing else.
}

// ---- derived readers ------------------------------------------------------
export const posOf = (t) => S.positions.find((p) => p.token === t.token) || null;
export const closedOf = (t) => S.closedPos.get(t.token) || null;

export function statusOf(t) {
  if (posOf(t)) return 'in';
  if (closedOf(t)) return 'closed';
  if (t.chainStatus === 'dropped') return 'dropped';
  if (t.chainStatus === 'buying') return 'buying';
  return 'watch';
}
export const stWord = (t) => ({ watch: 'watching', buying: 'buying now', in: 'holding', closed: 'sold', dropped: 'passed' }[statusOf(t)]);
export const stCol = (t) => ({ watch: '--model', buying: '--model', in: '--up', closed: '--ink3', dropped: '--down' }[statusOf(t)]);

export const probOf = (t) => (t.fc && has(t.fc.p_target) ? t.fc.p_target : null);
export const naiveOf = (t) => (t.fc && has(t.fc.naive) ? t.fc.naive : null);
export const mcapOf = (t) => (has(t.mcap_usd) ? t.mcap_usd : null);
export const ageOf = (t) => (t.bornTs === null ? null : nowTs() - t.bornTs);

// The market cap the ±50% lines are measured from: the entry when a trade is
// open (derived exactly from position.mult), otherwise the latest forecast.
export function refMcap(t) {
  const p = posOf(t) || closedOf(t);
  // v1.1: the trader emits entry_mcap_usd. The mcap/mult derivation is the fallback only.
  if (p && has(p.entry_mcap_usd) && p.entry_mcap_usd > 0) return p.entry_mcap_usd;
  if (p && has(p.mult) && p.mult > 0 && has(t.mcap_usd)) return t.mcap_usd / p.mult;
  if (t.fc && has(t.fc.mcap_usd)) return t.fc.mcap_usd;
  return mcapOf(t);
}

// forecast.expected_arrivals (v1.1): wallets the simulation itself drew as arriving.
// [] is a legitimate answer and renders as nothing, never a guessed ring.
export function expectedArrivals(t) {
  const a = t && t.fc && t.fc.expected_arrivals;
  if (!Array.isArray(a)) return [];
  return a.filter((x) => x && typeof x.wallet === 'string');
}

export function pointsOf(t) {
  const p = t.fc && t.fc.points ? t.fc.points : null;
  if (!p) return null;
  return { scout: p.scout || 0, crew: p.crew || 0, wal: p.wal || 0, flow: p.flow || 0 };
}
/**
 * OWNER_RULES 3.23.6 — WHICH AGENTS THE PUBLISHED MODEL DOES NOT USE.
 *
 * The engine declares it per forecast from the artifact's own feature list
 * (`forecast.points_unused`, engine/src/forecast.js). ABSENT MEANS UNKNOWN, and unknown renders
 * as nothing special — never as "used" and never as a guessed list. The page must not carry a
 * hardcoded fact about any model version; if a later model declares a crew feature, this goes
 * empty by itself.
 *
 * What it fixes: `points.crew` was an arithmetic zero on 247,795 of 247,795 v2.2 forecasts — a
 * layer that owns no feature repeats the previous cumulative probability exactly — and the page
 * printed it as "+0.0 points", which reads as a measurement that came to nothing. v2.2 declares
 * 11 features and none is crew. An absent input must not render as a zero one (6.7a).
 */
export function pointsUnusedOf(t) {
  const u = t && t.fc && t.fc.points_unused;
  return Array.isArray(u) ? new Set(u.filter((x) => typeof x === 'string')) : new Set();
}
export function evidenceOf(t, agent) {
  const e = t.fc && t.fc.evidence ? t.fc.evidence[agent] : null;
  return e && (e.line || e.src) ? e : null;
}

// Trades on this token in the last minute. `t.trades` is newest first, so the scan
// stops at the first one that is older. Only trades that actually arrived are
// counted — there is no estimate here.
export function tradesLastMin(t, now) {
  const cut = (now === undefined ? nowTs() : now) - 60;
  let n = 0;
  for (const tr of t.trades) {
    if (!has(tr.ts)) continue;
    if (tr.ts < cut) break;
    n++;
  }
  return n;
}

// ONE ORDERING FOR THE WHOLE APP (OWNER_RULES 2.4 and 2.4a).
//
// Held first, then the published probability descending, then trades in the last minute,
// then NEWEST LAUNCH FIRST.
//
// OWNER_RULES 2.4a, owner ruling 2026-09-23: while probabilities are withheld there is no `p`
// to sort on, and the last tiebreak used to be the token ADDRESS. An address is arbitrary: it
// gave the list a stable, confident order that meant nothing at all, which is the same class of
// error as a number the page does not have. Newest launch first is the honest secondary signal
// when the model's ranking is unavailable, so it replaces the address outright — it is a total
// order on its own (no two launches share a birth second and an address), and when `p` is
// published again the `p` key still comes first and this only breaks its ties.
//
// The key is `shownProb`, not `probOf`: "no p to sort on" has to mean the same thing here as
// it does on the page, or the list would claim to be ranked by a number nobody can see. While
// the withhold is on, every token's key is null and the order is exactly 2.4a's.
//
// bornTs is `ts - age_s` from the engine's own token message. A token whose launch time has
// never been read sorts LAST among its equals rather than being given a birthday it does not
// have — unknown is not "just now".
export function orderedTokens() {
  const now = nowTs();
  const held = (t) => (statusOf(t) === 'in' ? 0 : 1);
  const p = (t) => { const v = shownProb(t); return has(v) ? v : -1; };
  const born = (t) => (t.bornTs === null ? -Infinity : t.bornTs);
  // Task R §8: a token held open for the reader is NOT a list member. Pinning changes
  // visibility, never eligibility (OWNER_RULES 2.7), so it is filtered out here — the one
  // place the whole app derives its list from.
  //
  // And a token the ENGINE has released is not a member either. applyState() has always
  // pruned on that rule ("a token that has left /api/state has left the watchlist"), but the
  // socket path never did: a `token` message with status `dropped` left the row in place,
  // frozen, with its last forecast still on it. Measured on the live page, that is how the
  // Token page came to focus SUMP — p = 0.5523, zero trades, forty seconds without moving —
  // while the crowd beside it said "No buyers seen yet" (OWNER_RULES 2.5: a visible, frozen
  // row is worse than an absent one, because it reads as data). The trader's own book still
  // outranks the engine's list, so a held, buying or sold token is never dropped here.
  const member = (t) => !t.pinnedOnly
    && (t.listed !== false || statusOf(t) === 'in' || statusOf(t) === 'buying' || statusOf(t) === 'closed');
  return S.tokens.filter(member).sort((a, b) =>
    held(a) - held(b) ||
    p(b) - p(a) ||
    tradesLastMin(b, now) - tradesLastMin(a, now) ||
    born(b) - born(a) ||
    (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
}

// Task M §5: v2 was fitted on pre-gate moments and has no demonstrated accuracy on
// older tokens, so a forecast made outside its training window must be labelled
// "outside training range" rather than rendered as an ordinary probability.
//
// The flag is the ENGINE's. This reader never computes the cutoff itself: with no
// flag on the wire there is no label, because whether the forecast is inside the
// window is then unknown, and unknown is not "inside".
//
// CONTRACT v1.2 names exactly one field, `forecast.outside_training_range` (boolean).
// The two aliases this used to accept were removed on the owner's instruction: a
// client that guesses at spellings hides an engine that is emitting the wrong one.
export function outsideTraining(t) {
  // TASK Y §1b — A `true` FROM EITHER PLACE WINS, and the token message is the fresher of the
  // two. The forecast carries the flag the engine stamped when it was PRODUCED, and that flag
  // never changes again: a forecast made at 52 s says `false` for ever, so reading it first is
  // exactly how a 3m04s-old token went on showing 55%. The trader re-evaluates the age on every
  // serve and states the result on the `token` message (CONTRACT v1.2 allows the flag there),
  // so that is the one this reader must not let a stale `false` override.
  // This is still not a cutoff computed here: the page is TOLD, in both cases.
  if (t && t.outside_training_range === true) return true;
  const f = t && t.fc;
  if (f && typeof f.outside_training_range === 'boolean') return f.outside_training_range;
  if (t && typeof t.outside_training_range === 'boolean') return t.outside_training_range;
  return false;   // absent = unknown = no label
}

/**
 * WHY THERE IS NO PROBABILITY — one reason, one label, for every place that prints it.
 *
 * The backend decides; this only chooses which sentence to print. The global switch outranks
 * the per-token reason, because while it is on the reason is the same for every token on the
 * page and saying "outside training range" beside it would be answering a different question.
 */
/* OWNER RULING 2026-10-10, ITEM 3 — the "no forecast" label table is deleted. Eight strings, one
 * per reason the old model had for publishing nothing, none of which belongs on a page that offers
 * no forecast at all. `withheldReason` survives below because the canvases still ask it whether a
 * probability exists before drawing a path; `withheldLabel` now returns an empty string, so any
 * caller that still prints it prints nothing. */

export function withheldReason(t) {
  /* OWNER_RULES 3.21c — the per-token scam refusal OUTRANKS the global withhold, matching
   * trader/src/forecastvisibility.js, which decides this for real. Everything else keeps the
   * old order. The backend is the authority; this must never re-derive a different answer —
   * a rule that lives in two places disagrees with itself eventually, on the public page. */
  if (t && t.withheld === 'scam_launch') return 'scam_launch';
  /* TASK AG — and the fate refusal outranks the global withhold for the same reason, in the
   * same order the backend decides it in (src/forecastvisibility.js: scam first, fate second,
   * the withhold after both). The backend is the authority; this must never derive a different
   * answer, so the ORDER is copied and nothing else is. */
  if (t && t.withheld === 'token_fate') return 'token_fate';
  const g = S.forecastDisplay;
  if (g && g.withheld) return g.reason || 'model_update';
  if (t && typeof t.withheld === 'string' && t.withheld) return t.withheld;
  if (outsideTraining(t)) return 'outside_training_range';
  return null;
}
export function withheldLabel() { return ''; }
/* the retired label reader is deleted with its table (owner ruling 2026-10-10, item 3). */

/**
 * THE PROBABILITY THE PAGE IS ALLOWED TO PRINT.
 *
 * OWNER_RULES 3.1, task R §6: a token outside the validated training range shows live market
 * cap and trades, labelled "no forecast: outside training range", with **no probability at
 * all** — not greyed out, not stale. So there is exactly one reader for a displayed
 * probability, and it returns null in that case. `probOf()` stays as it is, because the
 * ORDERING still uses the calibrated p (OWNER_RULES 2.4); it is the rendering that stops.
 */
export function shownProb(t) {
  if (!t || withheldReason(t)) return null;
  return probOf(t);
}

/**
 * The token on screen.
 *
 * Task R §8: a PINNED token wins outright and never switches — that is what the pin is.
 * Otherwise the page shows the head of the ONE list (§1), which is the same ordering the
 * Live watchlist uses. It used to fall back to "the highest p_target anywhere in S.tokens",
 * and S.tokens is an accumulation, so the page reliably landed on a token the engine had
 * released minutes earlier.
 */
export function focusTok() {
  if (S.pin) { const p = S.byAddr.get(S.pin); if (p) return p; }
  const t = S.focus ? S.byAddr.get(S.focus) : null;
  const list = orderedTokens();
  if (t && list.includes(t)) return t;
  return list[0] || (t || null);
}

export function setConn(state, note = '') { S.conn = state; S.connNote = note; touch(); }
export function setFocus(addr) { S.focus = addr; touch(); }

// ---- task R §1: ONE list for the whole app --------------------------------
// The Token page shows the SAME list the Live watchlist shows — orderedTokens(), in the
// same order (OWNER_RULES 2.4: held first, then calibrated p descending, ties by trades in
// the last minute) — capped at 10. It is not a second list and it cannot diverge: there is
// one ordering function and this is a slice of it.
export const TOKEN_LIST_MAX = 10;
export const topTokens = (n = TOKEN_LIST_MAX) => orderedTokens().slice(0, n);

// ---- task R §7: the crowd is filled from the token's TRADE HISTORY --------
/**
 * Every wallet that has traded this token, from `t.trades` — the same array the trades list
 * renders. OWNER_RULES 2.6: no widget may show zero buyers while trades exist, and the way
 * to guarantee that is to give the widget the same source, not a parallel copy of it.
 *
 * Each wallet keeps its EARLIEST trade time (the replay scrub runs on it) and the class the
 * indexer gave that trade. `buy` is true when any of its trades on this token was a buy.
 * Memoised on the trade count, because the canvas redraws every frame.
 */
export function walletsOf(t) {
  if (!t) return { list: [], set: new Set(), buyers: 0 };
  if (t.walletsCache && t.walletsKey === t.trades.length) return t.walletsCache;
  const by = new Map();
  // t.trades is newest first; walk it backwards so the first write is the earliest trade.
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i];
    if (!tr || !tr.wallet) continue;
    const prev = by.get(tr.wallet);
    if (!prev) by.set(tr.wallet, { a: tr.wallet, cls: tr.cls || 'unscored', t: tr.ts, crew_id: tr.crew_id || null, buy: !!tr.buy });
    else { if (tr.buy) prev.buy = true; if (has(tr.ts) && (!has(prev.t) || tr.ts < prev.t)) prev.t = tr.ts;
      if (tr.crew_id && !prev.crew_id) prev.crew_id = tr.crew_id;
      if (prev.cls === 'unscored' && tr.cls) prev.cls = tr.cls; }
  }
  const list = [...by.values()];
  const out = { list, set: new Set(by.keys()), buyers: list.filter((w) => w.buy).length };
  t.walletsCache = out; t.walletsKey = t.trades.length;
  return out;
}
/** The invariant, as a function, so the page and the tools ask the same question. */
export const crowdViolation = (t) => Boolean(t && t.trades.length > 0 && walletsOf(t).list.length === 0);

// ---- task R §3: "Recent" — passed or graded in the last 30 minutes --------
export const RECENT_WINDOW_S = 1800;
/**
 * A token counts as RECENT when the engine passed on it (a `token` message with
 * status `dropped`, whose moment is recorded in `droppedTs`) or when one of its forecasts
 * was graded (`call.out` other than "passed", from /api/calls and the socket) inside the
 * window. Nothing is inferred from age: a token with neither event is simply not recent.
 */
export function recentTokens(n = TOKEN_LIST_MAX) {
  const cut = nowTs() - RECENT_WINDOW_S;
  const when = new Map();
  const mark = (addr, ts) => { if (!addr || !has(ts) || ts < cut) return; if (!when.has(addr) || when.get(addr) < ts) when.set(addr, ts); };
  S.tokens.forEach((t) => mark(t.token, t.droppedTs));
  S.calls.forEach((c) => { if (c && c.out && c.out !== 'passed') mark(c.token, c.ts); });
  return [...when.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([addr, ts]) => ({ t: S.byAddr.get(addr) || null, addr, ts }))
    .filter((x) => x.t)
    .slice(0, n);
}

// ---- task R §2: search ----------------------------------------------------
export const isAddress = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v.trim());
/**
 * Symbol search, over the tokens this page knows about. There is no symbol -> address index
 * anywhere in the system, so a symbol the page has never seen cannot be resolved and the UI
 * says so and asks for the address — it does not guess.
 */
export function searchTokens(q, n = 8) {
  const s = String(q || '').trim().toLowerCase();
  if (!s) return [];
  return S.tokens
    .filter((t) => (t.sym || '').toLowerCase().includes(s) || t.token.toLowerCase().startsWith(s))
    .sort((a, b) => ((b.sym || '').toLowerCase().indexOf(s) === 0) - ((a.sym || '').toLowerCase().indexOf(s) === 0)
      || (probOf(b) || 0) - (probOf(a) || 0))
    .slice(0, n);
}

// ---- task R §8: the pin ---------------------------------------------------
/**
 * Hold ONE token open for as long as the Token page is showing it. Setting the pin creates
 * the token record when the page has never heard of it, marked `pinnedOnly` so that it is
 * invisible to orderedTokens() and therefore to the list, the ordering and the forecast
 * rules (OWNER_RULES 2.7: visibility, never eligibility).
 */
export function setPin(addr) {
  const a = addr ? String(addr).toLowerCase() : null;
  if (S.pin === a) return;
  S.pin = a;
  S.pinView = null; S.pinError = null;
  if (a) {
    const known = S.byAddr.get(a);
    const t = known || newToken(a);
    if (!known) { t.pinnedOnly = true; t.listed = null; }
    S.focus = a;
  }
  touch();
}
export function clearPin() {
  if (S.pin === null) return;
  // A token that only ever existed because it was pinned goes with the pin. One that the
  // engine lists stays exactly where it was.
  const t = S.byAddr.get(S.pin);
  if (t && t.pinnedOnly) {
    S.byAddr.delete(t.token);
    S.tokens = S.tokens.filter((x) => x !== t);
  }
  S.pin = null; S.pinView = null; S.pinError = null;
  touch();
}

/**
 * Merge one GET /api/token/:address answer. It fills identity, market cap, fate and the
 * token's own trade history; it NEVER makes the token a list member and it never invents a
 * forecast — the endpoint serves one only from inside the validated training range, and
 * anything it does not know arrives as null and is left alone rather than overwritten.
 */
export function applyTokenView(view) {
  if (!view || typeof view !== 'object' || !view.token) return;
  const addr = String(view.token).toLowerCase();
  const t = S.byAddr.get(addr);
  if (!t) return;                       // the pin moved on while the request was in flight
  S.pinView = view;
  S.pinError = null;
  t.apiTs = nowTs();
  if (view.sym) t.sym = view.sym;
  if (view.name) t.name = view.name;
  if (has(view.holders)) t.holders = view.holders;
  if (has(view.age_s) && t.bornTs === null) t.bornTs = nowTs() - view.age_s;
  /* owner ruling 2026-10-10: the status is the APTS label, and the old fate is not read at all.
   * The endpoint still carries it under `indexer_fate_not_used_on_pages` for other readers. */
  if (view.apts_status) t.aptsStatus = view.apts_status;
  /* The endpoint decides the refusal with the ONE function (src/forecastvisibility.js), and a
   * FATE refusal is the one reason that can arrive here for a token with no forecast at all —
   * a rugged token's probability is void, not merely absent. The page is told; it does not
   * re-derive it. Anything else is left to the socket path above, exactly as before. */
  if (view.forecast_withheld === 'token_fate') t.withheld = 'token_fate';
  if (typeof view.listed === 'boolean') { t.listed = view.listed; if (view.listed) t.pinnedOnly = false; }
  if (typeof view.outside_training_range === 'boolean') t.outside_training_range = view.outside_training_range;
  bulk = true;
  // Task R §7 — the crowd and the trades list are filled from the SAME trade history. These
  // go through applyMsg, so the de-duplication, the price line and the market cap all follow
  // exactly as they do for a socket trade.
  const trades = Array.isArray(view.trades) ? view.trades.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0)) : [];
  for (const tr of trades) applyMsg(Object.assign({}, tr, { type: 'trade' }));
  if (view.forecast && view.forecast.token) applyMsg(Object.assign({}, view.forecast, { type: 'forecast' }));
  bulk = false;
  if (has(view.mcap_usd)) { t.mcap_usd = view.mcap_usd; }
  touch();
}
