'use strict';
/**
 * Paper trader (task C2.1) — decisions, fills, positions, exits.
 *
 * PAPER ONLY. There is no wallet, no key, no signer and no RPC write anywhere in this tree;
 * `npm run test:paper` greps for them and fails the build if one appears.
 *
 * VARIANTS. The same class runs the live book and any number of shadow books. Every variant sees
 * the same market data, the same fill model, the same fees and the same block delays — only the
 * probability it decides on, or its tunables, differ:
 *
 *   variant "live"          decides on the calibrated model probability (p_target). The only one
 *                           that emits position/order/call/bankroll to the browser.
 *   variant "naive_shadow"  decides on `p_momentum` — the MOMENTUM-ONLY model (OWNER_RULES 3.4,
 *                           labelled "Momentum trader"), the design's dashed "same signals
 *                           traded on naive momentum" line. It is RANK-MATCHED, not
 *                           threshold-matched; see the block below. It ranked on `naive` until
 *                           task P; under v2 `naive` is the constant base rate, so that book
 *                           ranked on nothing at all.
 *   variant "rulebook:<id>" decides on p_target like the live book but with a proposal's tunables,
 *                           so the Accuracy page can race rulebooks against each other.
 *
 * Shadow books never touch the live bankroll's numbers: separate positions, orders, calls and
 * bankroll, tagged with `variant` in every document.
 *
 * RANK-MATCHED SHADOW (owner's decision, 2026-09-23).
 * The momentum book does not use `gate_p` or `edge_min` at all. Applying the model's 0.65 gate to
 * it produced zero trades, and inventing a lower gate would have been a made-up number. The
 * comparison the design's dashed line wants is "the same number of shots, chosen by momentum
 * instead of by the model", so the rule is:
 *
 *   1. Every time the LIVE book's entry gate passes, the shadow book is granted exactly one
 *      entry ("a shot"). It is granted on the live book's DECISION, not on its fill, so both
 *      books then live through the same 3–6 block fill delay from the same instant. It is
 *      granted whether or not observe-only lets that decision become an order — observe-only
 *      suppresses order placement, and the count being matched is the model's decisions.
 *   2. The shadow is never told WHICH token the live book chose. It spends the shot on its own
 *      highest-`p_momentum` candidate at the instant it spends it: latest forecast still in `watch`,
 *      no more than `config.shadow.windowS` chain-seconds old, and passing every entry rule
 *      except the two probability thresholds (mcap, dev share, crew exits, open slots,
 *      follow-through, wash clusters all still apply). Nothing from the future is used: the
 *      ranking only ever looks at forecasts that have already arrived and prices already seen,
 *      which is exactly what the live book could see at that same moment.
 *   3. If no candidate exists when the shot is granted, the shot stays open for at most
 *      `config.shadow.windowS` chain-seconds and is spent the first instant one appears. If it
 *      expires unspent it is recorded as a GAP (with a reason: no_candidate / slots_full) and is
 *      never back-filled. A gap is an honest missing trade, never an invented one.
 *   4. The reverse never happens: without a shot the shadow takes no entry, however good its own
 *      candidates look. So shadow_entries + gaps == live entry decisions, always, cumulatively
 *      since the process started (`matchStats()`, and /api/equity.naive_shadow.match).
 *
 * Everything else is identical to the live book: same $5 size, same fee each way, same 3–6 block
 * fill delay, same own-impact model, same exit rule (applied to the probability this book decided
 * on, i.e. `naive`). The only difference is which candidates get picked.
 *
 * OBSERVE-ONLY, AND THE TWO CONDITIONS BEHIND IT (task O, OWNER_RULES 1.1/1.2).
 * The live book is in observe-only: it forecasts, records calls and grades itself, but places NO
 * paper orders at all. Leaving observe-only requires TWO INDEPENDENT conditions, and it needs
 * BOTH:
 *
 *   AUTHORITY    `config.trading.enabled`, from the `APTS_TRADING_ENABLED` environment variable,
 *                DEFAULT FALSE. *May this system place trades at all right now?* Only the owner
 *                answers it. Read once at process start from process.env and frozen, so no
 *                calibration result, config edit, config reload, reconnect or restart can grant
 *                it, and nothing in this file ever sets it.
 *   CALIBRATION  a calibration map fitted on >= `config.calibration.minSamples` (500) graded
 *                forecasts for the current model_version. *Is the model calibrated enough to be
 *                worth trading?* — a modelling question, answered by the calibrator through
 *                `setCalibration()`. C1's backtest has the raw engine over-confident and worse
 *                than naive (brier 0.3849 vs naive 0.2888), so the p >= 0.65 rule must not be
 *                applied to raw p_target.
 *
 * These used to be one condition: observe-only was gated on the calibration map alone, so when
 * v2's calibrator loaded a map fitted on 90,043 rows after a restart the trader granted itself
 * `mode: "trading"`. The rule did what it said; what it said conflated a modelling threshold with
 * a permission. `observeOnly` is now a DERIVED GETTER — the negation of an AND over two fields
 * that both start false — so there is no single value anyone can assign to turn trading on, and
 * improving the model can never again grant permission.
 *
 * Observe-only suppresses order placement and nothing else: grading, calls, forecasts and the
 * shadow bankroll all keep running.
 */
const { EventEmitter } = require('events');
const { LOCKED, DEFAULT_TUNABLES, entryGate, exitReason, effectiveP } = require('./rules');
const { Markets } = require('./market');
const { makeSwapSource } = require('./swapsource');
const { computeFill } = require('./fills');
const { curveParamsForToken } = require('./curveparams');
const { feeForToken } = require('./fees');
const { makeScamLaunchStore } = require('./scamlaunch');
const { config } = require('../config');

const FEED_KEEP = 30;

/** The capped probability, or null when this book has no probability for that forecast. */
const probOrNull = (p) => (Number.isFinite(p) ? effectiveP(p) : null);

class Trader extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.store = opts.store;                 // src/store.js (apts DB persistence)
    this.variant = opts.variant || 'live';
    this.isLive = this.variant === 'live';
    this.decidesOn = opts.decidesOn || (this.variant === 'naive_shadow' ? 'p_momentum' : 'p_target');
    this.label = opts.label || (this.isLive ? 'live' : this.variant);
    // shadow books share the live book's market data so every variant sees the same prices
    this.markets = opts.markets || new Markets();
    this.swapSource = opts.swapSource || makeSwapSource(this.markets, opts.mode);
    this.modelVersion = config.modelVersion;
    this.tunables = Object.assign({}, DEFAULT_TUNABLES, opts.tunables || {});
    this.tunableOverride = opts.tunables || null;
    this.activeVersion = null;
    // Rank-matched books skip gate_p and edge_min and ONLY those (see the header block). Their
    // entry count comes from the live book instead; every other rule still applies.
    this.rankMatched = opts.rankMatched !== undefined ? Boolean(opts.rankMatched) : this.decidesOn === 'p_momentum';
    this.gateOpts = this.rankMatched ? { ignoreProbabilityRules: true } : {};
    /* OWNER_RULES 3.21c — the launch-time scam findings, read from `apts.af_launch_scores`.
     *
     * Injected rather than constructed here so tests can supply a stub, and so a deployment that
     * has not run the scorer yet simply has `null` and behaves exactly as before: every token
     * unknown, nothing refused, nothing vetoed. Shadow books share the live book's store for the
     * same reason they share its market data — a veto that applied to one book and not another
     * would have the shadow trading, on paper, the launches we published a refusal about. */
    this.scamLaunch = opts.scamLaunch !== undefined ? opts.scamLaunch : null;
    this.matchWindowS = Number.isFinite(opts.matchWindowS) ? opts.matchWindowS : config.shadow.windowS;
    this.shots = [];                 // entries granted by the live book and not yet spent
    this.entryIntents = 0;           // times this book's entry gate passed (orders or not)
    this.entriesQueued = 0;          // times this book actually queued a buy
    this.match = {
      rule: 'rank-matched: one entry per live-book entry decision, spent on this book\'s own highest-ranked candidate',
      window_s: this.matchWindowS, since_ts: null,
      shots_granted: 0, entries: 0, gaps: 0, gap_reasons: { no_candidate: 0, slots_full: 0 }
    };

    this.tokens = new Map();      // token -> { token, sym, name, status, block, ts, mcap_usd, holders, age_s, dev_share, crew_exits, deployer, creation_kind }
    // Rolling count of `trade` messages per token, kept in CHAIN time. It is the watch list's
    // tie-break when two tokens carry the same calibrated probability (task M section 3), and
    // the engine cannot supply it inside CONTRACT section 2 without a new field — but the
    // trader already sees every trade, so it is counted here and published as an additive
    // field on /api/state.
    this.tradeTimes = new Map();  // token -> number[] of chain ts, ascending
    // Task L group A: /api/state carried no history at all, so the hero, the minis, the crowd,
    // the trades list and "How the chance moved" had nothing to draw on first paint and stayed
    // empty until new events happened to arrive. Only the LIVE book keeps this — it is the one
    // that answers /api/state, and a shadow book keeping a second copy would double the memory
    // for nothing. Both windows are CHAIN time and both are bounded twice: by age and by count,
    // so a token doing 480 swaps a minute cannot make the payload unbounded.
    this.recentTrades = new Map();     // token -> trade messages, oldest first
    this.forecastHist = new Map();     // token -> [{ts, p_target, naive, p_raw}] oldest first
    // MEASURED, and the reason the two maps above OUTLIVE the token's listing: the engine
    // churns its watch list hard — 46 distinct tokens were dropped in 70 s on
    // ws://127.0.0.1:7811, several of them re-admitted inside the same window. Deleting the
    // history the moment a `dropped` arrives wiped five minutes of trades off a token that
    // came straight back, which is exactly the empty-widget fault task L group A exists to
    // fix: NVDA, FOMOBAG, UBIK and STRATTON were all trading (5-8 trades per 30 s on the
    // engine socket) and all showed zero in /api/state. The history now survives the drop
    // and is swept once the token has been gone for longer than the window itself.
    this.historyGoneAt = new Map();    // token -> chain ts it left the list (absent = listed)
    this.historyS = config.state.historyS;
    this.tradesPerToken = config.state.tradesPerToken;
    this.forecastPointsPerToken = config.state.forecastPointsPerToken;
    this.forecasts = new Map();   // token -> latest forecast message
    this.episodes = new Map();    // token -> { state, ref_block, said, naive, opened_ts }
    /* OWNER_RULES 3.14 / 3.23.1 — the serve-time grading recorder, set by src/index.js on the LIVE
     * book only. Null in a shadow book and in any test that does not install one, and every call
     * site is guarded, so the trader behaves exactly as before when it is absent. */
    this.servedGrades = opts.servedGrades || null;
    this.pending = [];            // queued fills
    this.positions = new Map();   // token -> position
    this.orders = [];             // newest first (in-memory mirror of the apts collection)
    this.calls = [];              // newest first
    // The FORECASTER's version, read from the engine's forecast messages. null until one
    // arrives — it is never defaulted to this.modelVersion, which is the trader's own string.
    this.engineModelVersion = null;
    this.feed = [];               // newest first, FEED_KEEP
    this.agentStats = {};
    this.funnel = null;

    this.bankroll = {
      equity: LOCKED.bankroll_start_usd, realized: 0, fees: 0, trades: 0, wins: 0,
      day_start_equity: LOCKED.bankroll_start_usd, ts: nowS(), started_ts: null, variant: this.variant
    };
    this.rng = opts.rng || Math.random;
    this.timer = null;

    // ------------------------------------------------------------------ may this book trade?
    // Two independent conditions; trading needs BOTH (see the header block and OWNER_RULES 1.2).
    // `observeOnly` below is derived from them and has NO setter, so neither this constructor nor
    // any later code path can flip the mode by assigning a single boolean.
    //
    // Shadow books always trade: they exist precisely to show what would have happened, they touch
    // no real bankroll and they reach no live order path. Both conditions are therefore vacuously
    // true for them, and the authority switch governs the LIVE book only.
    //
    // AUTHORITY — the owner's. Default FALSE, from process.env via src/config.js, resolved once at
    // process start. `opts.tradingAuthorized` exists so a unit test can construct an authorised
    // book in-process; src/index.js never passes it, so the running service takes the env value
    // and nothing else.
    this.tradingAuthorized = this.isLive
      ? (opts.tradingAuthorized !== undefined ? Boolean(opts.tradingAuthorized) : Boolean(config.trading.enabled))
      : true;
    // What to SAY about the authority half. In the running service this is always the environment's
    // own sentence; it differs only when a unit test constructed the book directly, and then it
    // says so rather than quoting an environment the book is not actually using.
    this.authorityDetail = !this.isLive
      ? 'shadow book — the authority switch governs the live book only; this book places no live order'
      : (opts.tradingAuthorized === undefined
        ? config.trading.detail
        : `authority set to ${Boolean(opts.tradingAuthorized)} by a constructor argument (unit-test construction only; ` +
          `the running service reads ${config.trading.env}, which here says: ${config.trading.detail})`);
    // CALIBRATION — the model's. Starts FALSE on every cold start and every restart; only
    // setCalibration(), called by the calibrator, can raise it.
    this.calibrationOk = this.isLive ? Boolean(opts.calibrationOk) : true;
    this.calibrationStatus = {
      n: null,
      min_samples: config.calibration.minSamples,
      model_version: config.modelVersion,
      detail: 'no calibration map has been seen yet in this process'
    };
    this.tradedRecently = [];        // [{ts, token}] for funnel.traded_1h

    // Chain clock. Everything with a horizon (exits, grading, episode age) is measured on the
    // timestamps the engine sends, not on the wall clock, so the trader behaves identically
    // against the real engine and against an accelerated mock replay.
    this.engineTs = null;
    this.now = () => (this.engineTs === null ? nowS() : this.engineTs);
  }

  _clock(msg) { if (msg && Number.isFinite(msg.ts)) this.engineTs = Math.max(this.engineTs || 0, msg.ts); }

  async init() {
    if (this.store) {
      const v = await this.store.activeVersion();
      // a rulebook variant keeps the tunables it was created with; the others follow the active version
      if (v) {
        this.activeVersion = v;
        if (!this.tunableOverride) this.tunables = Object.assign({}, DEFAULT_TUNABLES, v.tunables || {});
      }
      const b = await this.store.latestBankroll(this.variant);
      if (b) this.bankroll = Object.assign(this.bankroll, b);
      // started_ts is the unix second of this book's FIRST run, kept across restarts
      this.bankroll.started_ts = await this.store.firstRunTs(this.variant, nowS());
      this.bankroll.variant = this.variant;
      this.orders = await this.store.recentOrders(200, this.variant);
      this.calls = await this.store.recentCalls(200, null, this.variant);
      const open = await this.store.openPositions(this.variant);
      for (const p of open) this.positions.set(p.token, p);
      await this.store.saveBankroll(this.bankroll);
    }
    this.timer = setInterval(() => this.tick().catch((e) => this.emit('error', e)), LOCKED.exit_check_ms);
    if (this.timer.unref) this.timer.unref();
    return this;
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  // ------------------------------------------------------------------ engine input
  onToken(msg) {
    this._clock(msg);
    this.tokens.set(msg.token, Object.assign({}, this.tokens.get(msg.token), msg));
    /* OWNER_RULES 3.21c — attach the launch-time scam finding, if one has been computed.
     *
     * The shallow merge above is engine-message-over-row, and the engine does not send this field
     * today, so a finding already attached SURVIVES the merge (an absent key does not overwrite).
     * `get()` is synchronous and returns null until the row is loaded; `prime()` loads it once in
     * the background. Nothing here blocks, and nothing here talks to the node (8.11). */
    if (this.scamLaunch) {
      const found = this.scamLaunch.get(msg.token);
      if (found) this.tokens.get(msg.token).launch_scam = found;
      else this.scamLaunch.prime(msg.token).then((f) => {
        const row = this.tokens.get(msg.token);
        if (f && row) {
          row.launch_scam = f;
          /* 3.21: "a 'What changed' line at launch". The finding usually lands a beat after the
           * token does, so it is announced when it ARRIVES rather than only at admission —
           * otherwise the one launch the reader most needs told about is the one that scrolled
           * past before the score was ready. */
          if (f.flagged) this.emit('scam_launch', {
            token: msg.token, sym: msg.sym, ts: this.now(), block: msg.block,
            score: f.score, flag_at: f.flag_at, evidence: f.evidence, components: f.components
          });
        }
      }).catch(() => {});
    }
    /* OWNER_RULES 2.9 — A RUG ON A HELD TOKEN TRIGGERS AN IMMEDIATE EXIT ATTEMPT.
     *
     * 2.9 exempts a held token from removal: it stays listed at the top, fully live, until its
     * position closes. The exemption is NOT "ignore the fate" — the same rule says a rug on a
     * held token is acted on at once, and the two halves are the same sentence. The removal half
     * is below (`busy` keeps the token); this is the other half.
     *
     * IT IS A RUG, AND ONLY A RUG. 2.9 names `rugged` and nothing else, so `dev_dump`,
     * `insider_dump` and `dumped` do not force an exit here — they void or label the forecast
     * (task AG's table) and the book's own exit rules keep running. Widening this to "anything
     * that voids" would be inventing a trading rule the owner did not write (8.10).
     *
     * IT CANNOT PLACE A LIVE ORDER. This whole tree is paper (no keys, no signing, no RPC
     * writes), the live book holds 0 positions while trading is OFF, and `_exit` closes a paper
     * position and records a paper sell. With no position this is a no-op: `_exit` returns
     * immediately when `positions.get(token)` is empty. Trading stays OFF (OWNER_RULES 1.1).
     *
     * `exit_reason` is `fate_rugged` — its own reason, never folded into `stop` or `timeout`,
     * which are price and clock rules and would misreport why the book sold. */
    /* THE ORDER IS DELIBERATE. `_exit` deletes the position SYNCHRONOUSLY before its first
     * await, so by the time the `dropped` branch below computes `busy` the position is already
     * closed and the token is released normally. That is the outcome 2.9 asks for — exit first,
     * then leave — and it is written down here because relying on it silently would make a
     * sequencing detail load-bearing without saying so. */
    if (msg.fate && msg.fate.state === 'rugged' && this.positions.has(msg.token)) {
      this.emit('trader_note', { token: msg.token, sym: msg.sym,
        text: `Fate says rugged${msg.fate.tx ? ` (${msg.fate.tx})` : ''}. This book holds it, so it stays listed `
          + 'and an exit is attempted now rather than removed quietly (OWNER_RULES 2.9).' });
      this._exit(msg.token, 'fate_rugged').catch((e) => this.emit('error', e));
    }
    if (msg.status !== 'dropped') this.historyGoneAt.delete(msg.token);   // it is listed again
    this.markets.anchor(msg);
    if (msg.status === 'dropped') {
      this._closeEpisodeAsPass(msg.token, 'engine dropped the token');
      // task M section 2 / task H-A 2b: a token the engine has released must leave /api/state
      // too, and no forecast may be shown for it. A token this book still has money in is
      // kept until that position is closed — dropping it would lose the position's own book.
      const busy = this.positions.has(msg.token) || this.pending.some((p) => p.token === msg.token);
      if (!busy) {
        this.tokens.delete(msg.token);
        this.forecasts.delete(msg.token);
        this.tradeTimes.delete(msg.token);
        // the replay history is KEPT (see the constructor) and swept by age instead
        this.historyGoneAt.set(msg.token, this.now());
      }
    }
  }

  /**
   * Forget every token this book is not financially committed to. Called when the engine
   * socket (re)connects: the engine is the authority on what is listed, and a token it listed
   * before a restart will never get its `dropped` message, so keeping it would leave a frozen
   * row in /api/state forever.
   */
  forgetUnheldTokens() {
    for (const token of [...this.tokens.keys()]) {
      if (this.positions.has(token) || this.pending.some((p) => p.token === token)) continue;
      this.tokens.delete(token);
      this.forecasts.delete(token);
      this.tradeTimes.delete(token);
      this.historyGoneAt.set(token, this.now());
    }
  }

  /**
   * Drop the replay history of tokens that have been off the list for longer than the
   * window itself, and hold the map to `maxTokens` even if the engine churns faster than
   * that. Called once a second from tick(), so a token that leaves and comes back inside
   * five minutes keeps its trades and a token that is really gone cannot leak.
   */
  sweepHistory(maxTokens = 400) {
    const cut = this.now() - this.historyS;
    for (const [token, goneAt] of this.historyGoneAt) {
      if (goneAt > cut) continue;
      this.recentTrades.delete(token);
      this.forecastHist.delete(token);
      this.historyGoneAt.delete(token);
    }
    if (this.recentTrades.size > maxTokens) {
      // oldest-departed first; a LISTED token is never evicted
      const gone = [...this.historyGoneAt.entries()].sort((a, b) => a[1] - b[1]);
      for (const [token] of gone) {
        if (this.recentTrades.size <= maxTokens) break;
        this.recentTrades.delete(token);
        this.forecastHist.delete(token);
        this.historyGoneAt.delete(token);
      }
    }
  }

  /** Drop everything in `a` older than `windowS` chain-seconds, then cap it at `max` newest. */
  _prune(a, windowS, max) {
    const cut = this.now() - windowS;
    let drop = 0;
    while (drop < a.length && Number.isFinite(a[drop].ts) && a[drop].ts < cut) drop++;
    if (drop) a.splice(0, drop);
    if (a.length > max) a.splice(0, a.length - max);
    return a;
  }

  /**
   * The last `historyS` chain-seconds of trades on one token, oldest first. The browser's store
   * unshifts each message, so oldest-first in makes newest-first out — the same order a live
   * socket would have produced. Live book only; a shadow book returns nothing rather than a
   * second copy of the same trades.
   */
  recentTradesOf(token) { return this.recentTrades.get(token) || []; }

  /** [{ts, p_target, naive, p_raw}] oldest first — the "How the chance moved" line. */
  forecastHistoryOf(token) { return this.forecastHist.get(token) || []; }

  /** Trades on one token inside the last `windowS` seconds of CHAIN time. */
  tradesInLast(token, windowS = 60) {
    const a = this.tradeTimes.get(token);
    if (!a || !a.length) return 0;
    const cut = this.now() - windowS;
    let n = 0;
    for (let i = a.length - 1; i >= 0; i--) { if (a[i] < cut) break; n++; }
    return n;
  }

  onTrade(msg) {
    this._clock(msg);
    this.markets.onTrade(msg);
    if (Number.isFinite(msg.ts)) {
      let a = this.tradeTimes.get(msg.token);
      if (!a) { a = []; this.tradeTimes.set(msg.token, a); }
      a.push(msg.ts);
      const cut = this.now() - 120;              // twice the published window, then discard
      let drop = 0; while (drop < a.length && a[drop] < cut) drop++;
      if (drop) a.splice(0, drop);
    }
    // Task L group A. Only the live book keeps the replay copy (see the constructor).
    if (this.isLive && Number.isFinite(msg.ts) && (this.tokens.has(msg.token) || this.recentTrades.has(msg.token))) {
      let r = this.recentTrades.get(msg.token);
      if (!r) { r = []; this.recentTrades.set(msg.token, r); }
      const { type, v, ...rest } = msg;
      r.push(rest);
      this._prune(r, this.historyS, this.tradesPerToken);
    }
    const t = this.tokens.get(msg.token);
    if (t && msg.wallet_class === 'crew' && msg.side === 'sell') t.crew_exits = (t.crew_exits || 0) + 1;
    // exits are checked on every trade of the token, as well as every second
    if (this.positions.has(msg.token)) this._checkExit(msg.token).catch((e) => this.emit('error', e));
  }

  onFeed(msg) { this._clock(msg); this.feed.unshift(msg); if (this.feed.length > FEED_KEEP) this.feed.length = FEED_KEEP; }
  onAgentStats(msg) { this.agentStats[msg.agent] = msg; }
  onFunnel(msg) { this._clock(msg); this.funnel = msg; }

  async onForecast(msg) {
    this._clock(msg);
    // WHICH MODEL PRODUCED THIS NUMBER (task AA §2). READ from the engine's own message, never
    // assumed and never `config.modelVersion` — that string is the TRADER's version, and
    // confusing the two is the fault OWNER_RULES 3.7 exists about. Null until a forecast has
    // actually arrived; null stays null.
    if (typeof msg.model_version === 'string' && msg.model_version) this.engineModelVersion = msg.model_version;
    this.forecasts.set(msg.token, msg);
    this.markets.anchor(msg);
    // Task L group A: "How the chance moved" had no points to draw on first paint. Only the four
    // numbers the chart needs are kept — never the 220 paths, which would be a megabyte a minute.
    if (this.isLive && Number.isFinite(msg.ts) && Number.isFinite(msg.p_target)) {
      let h = this.forecastHist.get(msg.token);
      if (!h) { h = []; this.forecastHist.set(msg.token, h); }
      const last = h[h.length - 1];
      if (!last || last.ts !== msg.ts || last.p_target !== msg.p_target) {
        h.push({ ts: msg.ts, p_target: msg.p_target,
          naive: Number.isFinite(msg.naive) ? msg.naive : null,
          p_raw: Number.isFinite(msg.p_raw) ? msg.p_raw : null });
        this._prune(h, this.historyS, this.forecastPointsPerToken);
      }
    }
    // Only fill in a symbol on a token the engine still lists. Creating a row here would put
    // a token the engine has already released back into /api/state (task M section 2) — a
    // forecast can still be in flight through the relay's coalescer when the drop arrives.
    const tok = this.tokens.get(msg.token);
    if (tok && msg.sym && !tok.sym) { tok.sym = msg.sym; this.tokens.set(msg.token, Object.assign({ token: msg.token }, tok)); }

    if (this.store) await this.store.saveForecast(msg, this.modelVersion);

    /* OWNER_RULES 3.14 / 3.23.1 — THE GRADED RECORD IS MINTED HERE, AT SERVE TIME.
     *
     * Above this line, and before anything below it reads or writes an episode. That placement is
     * the rule: the record is minted because a forecast was SERVED, never because an episode
     * closed. It is not inside the `ep.state === 'watch'` branch, it is not in
     * `_closeEpisodeAsPass()`, and it does not look at `this.episodes` at all — so a token whose
     * `p` stays at or above `p_break` for its whole life, which under the old sampling produced
     * exactly ONE graded record anchored on its final forecast, now produces one every 30 s
     * anchored on its own block (3.22d).
     *
     * `said` is the probability THIS BOOK SERVED at this moment — the same quantity the episode
     * used to carry, taken here instead of at the episode's death. Failures are swallowed on
     * purpose: measurement must never be able to break serving. */
    if (this.servedGrades && this.isLive) {
      this.servedGrades.mint(msg, probOrNull(this.decisionProbability(msg)))
        .catch((e) => this.emit('error', e));
    }

    let ep = this.episodes.get(msg.token);
    if (!ep) {
      ep = { token: msg.token, sym: msg.sym, state: 'watch', opened_ts: msg.ts, ref_block: msg.block,
             said: probOrNull(this.decisionProbability(msg)), naive: msg.naive, p_raw: msg.p_raw, forecast_id: msg.id,
             engine_model_version: msg.model_version || null };
      this.episodes.set(msg.token, ep);
    }
    if (ep.state === 'watch') {
      ep.ref_block = msg.block; ep.said = probOrNull(this.decisionProbability(msg)); ep.naive = msg.naive;
      ep.p_raw = msg.p_raw; ep.forecast_id = msg.id; ep.engine_model_version = msg.model_version || null;
      // A rank-matched book never enters on a forecast arriving; it enters when the live book
      // grants it an entry, on whichever candidate ranks highest at that instant.
      if (this.rankMatched) await this._spendShots();
      else await this._considerEntry(msg);
    }
  }

  // ------------------------------------------------------------------ may this book trade?
  /**
   * TRUE unless the owner has granted authority AND the model is calibrated.
   *
   * DERIVED, with no setter on purpose: `trader.observeOnly = false` throws in strict mode rather
   * than silently arming the book, and there is no single field anyone can flip. Both inputs
   * start false, so every path that constructs or re-constructs a live book — cold start,
   * restart, reconnect, a future config reload — begins in observe-only by construction rather
   * than by anyone remembering to set a default.
   */
  get observeOnly() { return !(this.tradingAuthorized && this.calibrationOk); }

  /** Which of the two conditions is blocking: 'authority', 'calibration', 'both', or null. */
  get blockedBy() {
    const missing = [];
    if (!this.tradingAuthorized) missing.push('authority');
    if (!this.calibrationOk) missing.push('calibration');
    if (!missing.length) return null;
    return missing.length === 2 ? 'both' : missing[0];
  }

  /**
   * One sentence naming the condition that is blocking, so "why is it not trading" is answerable
   * from the page without reading logs. Null while trading.
   */
  get observeReason() {
    const cal = this.calibrationStatus || {};
    const calSaid = cal.detail || 'the calibration gate is not satisfied';
    const authSaid = this.authorityDetail;
    switch (this.blockedBy) {
      case null: return null;
      case 'both':
        return `Trading is OFF, and BOTH conditions are blocking. Authority: ${authSaid}. Calibration: ${calSaid}. ` +
               'Both must hold before any order can be placed.';
      case 'authority':
        return `Trading is OFF because the owner has not granted authority: ${authSaid}. ` +
               `Calibration is NOT what is blocking — ${calSaid}.`;
      case 'calibration':
        return `Trading is OFF because the model is not calibrated: ${calSaid}. ` +
               `Authority is NOT what is blocking — ${authSaid}.`;
      default: return 'Trading is OFF.';
    }
  }

  /** Current mode, exposed on /api/state.mode_info, /api/health.mode and the websocket. */
  modeInfo() {
    const authority = Boolean(this.tradingAuthorized);
    const calibration = Boolean(this.calibrationOk);
    return {
      mode: this.observeOnly ? 'observe_only' : 'trading',
      variant: this.variant,
      reason: this.observeReason,
      // task O §4 — which condition is blocking, by name.
      blocked_by: this.blockedBy,
      conditions: {
        authority: {
          granted: authority,
          env: config.trading.env,
          source: config.trading.source,
          detail: this.authorityDetail,
          note: 'Only the owner grants this. It is read once at process start from the environment and frozen; ' +
                'no calibration result, config edit, config reload, reconnect or restart can set it.'
        },
        calibration: Object.assign({ satisfied: calibration }, this.calibrationStatus)
      },
      both_required: true,
      trading_since_ts: this.tradingSinceTs || null
    };
  }

  /**
   * The CALIBRATION half of the decision, and nothing else. Called only by the calibrator.
   *
   * Satisfying it does NOT grant permission to trade: without `APTS_TRADING_ENABLED` the book
   * stays in observe-only however good the map is. That separation is the whole of task O — the
   * incident was exactly this call arming the trader on its own.
   *
   * `satisfied` latches once true (a later short refit does not un-calibrate a model that has
   * been shown to be calibrated); the numbers behind it are refreshed on every report so the page
   * always shows the current n.
   */
  setCalibration(s) {
    const st = s || {};
    this.calibrationStatus = {
      n: Number.isFinite(st.n) ? st.n : null,
      min_samples: Number.isFinite(st.minSamples) ? st.minSamples : config.calibration.minSamples,
      model_version: st.modelVersion || config.modelVersion,
      detail: st.detail || null
    };
    if (!st.satisfied || this.calibrationOk) return false;
    const wasObserving = this.observeOnly;
    this.calibrationOk = true;
    // The mode only actually changes if authority was already granted. When it was not, this is
    // a silent, correct no-op: the model is calibrated and the book still may not trade.
    if (wasObserving && !this.observeOnly) {
      this.tradingSinceTs = this.now();
      this.emit('mode', Object.assign({ why: this.calibrationStatus.detail }, this.modeInfo()));
    }
    return true;
  }

  /** Distinct tokens this book bought in the last hour — the design's fourth funnel cell. */
  traded1h() {
    const cutoff = this.now() - 3600;
    this.tradedRecently = this.tradedRecently.filter((t) => t.ts >= cutoff);
    return new Set(this.tradedRecently.map((t) => t.token)).size;
  }

  /**
   * The probability THIS book decides on: the model's `p_target`, or — for the shadow book —
   * the MOMENTUM-ONLY model's `p_momentum` (OWNER_RULES 3.4, "Momentum trader").
   *
   * It used to be `naive`, and under v2 `naive` is the BASE RATE: a constant 0.2507 on every
   * token. Ranking on a constant is not ranking. Every candidate tied, `candidates()` sorted
   * on equal keys, and "its own top-ranked candidate" was whichever forecast the Map happened
   * to yield first — a degenerate book dressed as a benchmark.
   *
   * A forecast with no `p_momentum` (momentum unmeasurable, or an engine that predates the
   * field) returns null and is dropped from `candidates()` — this book has no opinion about
   * that token rather than a median standing in for one. It NEVER falls back to `naive`,
   * because that would silently restore the constant this change exists to remove.
   */
  decisionProbability(f) {
    if (this.decidesOn !== 'p_momentum') return f.p_target;
    const v = f.p_momentum;
    return (v === null || v === undefined || !Number.isFinite(v)) ? null : v;
  }

  /**
   * TASK AM — the token's age AT THIS MOMENT, in chain seconds, or **null when unknown**.
   *
   * Exactly the quantity `trader/src/forecastvisibility.js deployTsOf()` uses, computed the same
   * way from the engine's own two numbers (`token.ts` and `token.age_s`, whose difference is the
   * deploy second) against the CURRENT chain clock — so the age that decides whether a band may
   * be traded is the same age that decides whether it may be shown. An age that cannot be read
   * is null, and null is never inside a band (OWNER_RULES 3.2's rule, applied to trading).
   */
  _ageOf(token) {
    const t = this.tokens.get(token);
    const fin = (x) => typeof x === 'number' && Number.isFinite(x);
    if (!t || !fin(t.ts) || !fin(t.age_s)) return null;
    const now = this.now();
    if (!fin(now)) return null;
    return Math.max(0, now - (t.ts - t.age_s));
  }

  /** Everything the entry gate needs about a forecast, as of right now. */
  _entryCtx(f) {
    const tok = this.tokens.get(f.token) || {};
    return {
      p_target: this.decisionProbability(f),
      naive: f.naive,
      dev_share: tok.dev_share === undefined ? null : tok.dev_share,
      crew_exits: tok.crew_exits || 0,
      mcap_usd: Number.isFinite(f.mcap_usd) ? f.mcap_usd : (tok.mcap_usd || 0),
      open_positions: this.positions.size + this.pending.length
    };
  }

  /**
   * OWNER_RULES 3.21 / 3.21c — a scam-flagged launch is **NEVER TRADED**.
   *
   * Returns the flag when the token is refused, or null when it is not.
   *
   * This is a SEPARATE condition from `observeOnly`, and that separation is the whole point.
   * `trader.js` already warns (see `_considerEntry`'s band check) that today nothing but
   * `observeOnly` stops an order, and that "it disappears the moment `APTS_TRADING_ENABLED` is
   * set". A veto that only holds while trading is off is not a veto. This one is evaluated
   * regardless of authority, calibration, or mode.
   *
   * UNKNOWN DOES NOT VETO. `null`/`undefined` means the launch has not been scored yet, and an
   * unscored token is not an accused one (OWNER_RULES 6.7a). Only `flagged === true` refuses.
   */
  _scamVeto(token) {
    const tok = this.tokens.get(token);
    const sl = tok && tok.launch_scam;
    return (sl && sl.flagged === true) ? sl : null;
  }

  async _considerEntry(f) {
    /* The veto sits ABOVE the gate and above `entry_intent`, not merely above the order.
     * If it sat lower, a refused token would still be announced as a gate-pass and would still be
     * handed to the rank-matched shadow book as an entry — the book would be trading, on paper,
     * exactly the launches we have published a refusal about. "Never traded" has to mean the
     * decision is never taken, not that the order is suppressed at the end. */
    const veto = this._scamVeto(f.token);
    if (veto) {
      this.scamVetoes = (this.scamVetoes || 0) + 1;
      this.emit('scam_veto', {
        token: f.token, sym: f.sym, ts: f.ts, block: f.block,
        score: veto.score ?? null, flag_at: veto.flag_at ?? null, evidence: veto.evidence ?? null,
        text: 'No order, and no entry intent: this launch carries a scam label from its creation transaction.'
      });
      return;
    }
    const ctx = this._entryCtx(f);
    const gate = entryGate(ctx, this.tunables, this.gateOpts);
    if (!gate.pass) return;
    // One entry decision per episode, ever. When an order IS placed the episode leaves `watch`
    // immediately and this can never fire twice anyway; in observe-only nothing moves the
    // episode, so without this the same token would be counted again on every re-forecast and
    // the shadow book would be handed entries the model never actually took.
    const ep = this.episodes.get(f.token);
    if (ep && ep.intent_ts !== undefined) return;
    if (ep) ep.intent_ts = this.now();
    this.entryIntents += 1;

    // Every gate-pass is announced, whether or not it becomes an order. This is what grants the
    // rank-matched shadow book one entry (wired in src/index.js); it carries no instruction to
    // trade anything and reaches no live order path.
    this.emit('entry_intent', {
      token: f.token, sym: f.sym, ts: f.ts, block: f.block,
      said: gate.p, naive: f.naive, variant: this.variant, placed: !this.observeOnly
    });

    // Observe-only: the gate is evaluated and reported, but no order is placed. The message names
    // the condition that is blocking (authority / calibration / both), never just "calibration".
    if (this.observeOnly) {
      this.emit('observed', {
        token: f.token, sym: f.sym, said: gate.p, naive: f.naive,
        text: `Every rule is green at ${Math.round(gate.p * 100)}% against a naive ${Math.round(f.naive * 100)}%, ` +
              `but no order is placed. ${this.observeReason}`
      });
      return;
    }

    // OWNER_RULES 6.3: a token whose fee cannot be READ or MEASURED is UNTRADEABLE. The fee is
    // resolved here, before anything is queued, so the refusal happens at the decision and not
    // after an order exists. There is no assumed fee to fall back on any more.
    const feeInfo = await feeForToken(f.token);
    if (!feeInfo.tradeable) {
      this.emit('observed', {
        token: f.token, sym: f.sym, said: gate.p, naive: f.naive,
        text: `Every rule is green at ${Math.round(gate.p * 100)}%, but this token is UNTRADEABLE: ${feeInfo.fee_reason}.`
      });
      this.feeBlocked = (this.feeBlocked || 0) + 1;
      return;
    }

    /* OWNER_RULES 3.30a defect 2 / 6.7a (task AW): THE CURVE CONSTANTS ARE READ OR THE TOKEN IS
     * REFUSED. The fill model prices our own market impact through the launchpad curve, and it
     * used to do that for EVERY token on an assumed V=1800/M0=3200 — including tokens that are
     * not on a bonding curve at all. V is now read per contract and there is no default, so a
     * token whose curve constants cannot be read is refused here, at the decision, exactly as
     * an unreadable fee is. This is the same exclusion task N's replay applies. */
    const curveInfo = await curveParamsForToken(f.token);
    if (!curveInfo.known) {
      this.emit('observed', {
        token: f.token, sym: f.sym, said: gate.p, naive: f.naive,
        text: `Every rule is green at ${Math.round(gate.p * 100)}%, but this token CANNOT BE PRICED: ${curveInfo.reason}.`
      });
      this.curveBlocked = (this.curveBlocked || 0) + 1;
      return;
    }
    this.markets.book(f.token).curveParams = curveInfo;

    /* TASK AM — OWNER_RULES 3.13a / 3.17.4: A DISPLAY BAND IS NOT A TRADING BAND.
     *
     * 3.17.4 serves 1800–7200 s and says in terms that it is DISPLAY ONLY; 3.13a says no band
     * trades on 3.13 alone, because statistical significance is not economic significance — at
     * +1.04 % against a measured fee of 1.445 % per leg, that band is the obvious candidate to
     * be right in the measurement and wrong at the till.
     *
     * VERIFIED before this was written: `entryGate` had NO age condition of any kind, and
     * `_considerEntry` runs on every forecast in every PRODUCED band (0–7200 s). Nothing placed
     * an order only because `observeOnly` returns above and authority is off — which is a
     * different guarantee from the one 3.13a asks for, and it disappears the moment
     * APTS_TRADING_ENABLED is set.
     *
     * `config.trading.bands` is NULL until the replay clears a band (task N, rerun on v2.2), and
     * null refuses. This is the last gate before a decision becomes a pending fill, so it covers
     * every variant. It is inert today and that is the point: a fail-closed default is installed
     * while it costs nothing, not after it is load-bearing. */
    /* THE LIVE BOOK ONLY. OWNER_RULES 1.4: "The shadow book's paper orders are ALLOWED... that
     * is bookkeeping, not trading", conditional on staying labelled and out of the bankroll —
     * which they do. Gating them would stop a measurement, which is the mistake this project
     * keeps making in the other direction; 3.13a is about what the LIVE book may buy. */
    const tradeable = config.trading.bands;
    const ageNow = this._ageOf(f.token);
    const inTradeableBand = !this.isLive
      || (Array.isArray(tradeable) && tradeable.length && ageNow !== null
        && tradeable.some(([lo, hi]) => ageNow >= lo && ageNow < hi));
    if (!inTradeableBand) {
      this.bandBlocked = (this.bandBlocked || 0) + 1;
      this.emit('observed', {
        token: f.token, sym: f.sym, said: gate.p, naive: f.naive,
        text: `Every rule is green at ${Math.round(gate.p * 100)}%, but no order is placed: `
          + (ageNow === null ? 'this token\'s age could not be read, and an unknown age is never inside a tradeable band. '
            : `at ${Math.round(ageNow)}s this token is not inside a band that has been cleared to trade. `)
          + 'A band may be shown long before its edge survives fees and fills.'
      });
      return;
    }

    this._queueEntry(f, gate.p, ctx,
      `Every rule is green: ${Math.round(gate.p * 100)}% against a naive ${Math.round(f.naive * 100)}%, ` +
      `dev holds ${ctx.dev_share === null ? 'unknown' : (ctx.dev_share * 100).toFixed(0) + '%'}, ` +
      `${ctx.crew_exits ? ctx.crew_exits + ' crew exits' : 'no crew exits'}. Sending a $${LOCKED.size_usd.toFixed(2)} paper buy.`);
  }

  /** Queue a paper buy: the one place a decision becomes a pending fill, for every variant. */
  _queueEntry(f, said, ctx, text) {
    /* Belt and braces (OWNER_RULES 3.21c). `_considerEntry` already refused, but this is "the one
     * place a decision becomes a pending fill, for every variant", so the refusal is restated at
     * the point of no return. A veto that exists on only one of two paths into the order book is
     * one refactor away from not existing. */
    if (this._scamVeto(f.token)) return;
    const ep = this.episodes.get(f.token);
    if (ep) ep.state = 'buying';
    const book = this.markets.book(f.token);
    const k = config.fill.minBlocks + Math.floor(this.rng() * (config.fill.maxBlocks - config.fill.minBlocks + 1));
    this.pending.push({
      token: f.token, sym: f.sym, decisionBlock: f.block, blocks: k,
      quoteMcapUsd: Number.isFinite(f.mcap_usd) ? f.mcap_usd : book.mcapUsd,
      supply: book.supply, said, naive: f.naive, p_raw: f.p_raw,
      forecast_id: f.id, decided_ts: f.ts
    });
    this.entriesQueued += 1;
    this.emit('decision', { token: f.token, sym: f.sym, said, naive: f.naive, blocks: k, text });
  }

  // ------------------------------------------------------------ rank-matched shadow book
  /**
   * The live book's entry gate just passed, so this book gets exactly one entry. It is NOT told
   * which token the live book picked — it ranks its own candidates. Returns false for any book
   * that is not rank-matched, so nothing else in the tree can be pushed into a trade this way.
   */
  grantShot(intent) {
    if (!this.rankMatched) return false;
    if (this.match.since_ts === null) this.match.since_ts = this.now();
    this.shots.push({ granted_ts: this.now(), granted_block: intent && intent.block, model_placed: Boolean(intent && intent.placed) });
    this.match.shots_granted += 1;
    this._spendShots().catch((e) => this.emit('error', e));
    return true;
  }

  _slotsFull() { return this.positions.size + this.pending.length >= LOCKED.max_open_positions; }

  /** An entry that waited out the window without a candidate is a gap, and stays a gap. */
  _expireShots() {
    if (!this.shots.length) return;
    const t = this.now();
    const kept = [];
    for (const shot of this.shots) {
      if (t - shot.granted_ts <= this.matchWindowS) { kept.push(shot); continue; }
      const reason = this._slotsFull() ? 'slots_full' : 'no_candidate';
      this.match.gaps += 1;
      this.match.gap_reasons[reason] += 1;
      this.emit('gap', { variant: this.variant, granted_ts: shot.granted_ts, expired_ts: t, reason, window_s: this.matchWindowS });
    }
    this.shots = kept;
  }

  /**
   * This book's candidate set at this instant, best first. Only forecasts that have already
   * arrived and prices already seen are used — nothing here can see further ahead than the live
   * book could at the same moment.
   */
  candidates() {
    const t = this.now();
    const out = [];
    for (const [token, f] of this.forecasts) {
      const ep = this.episodes.get(token);
      if (!ep || ep.state !== 'watch') continue;
      if (this.positions.has(token) || this.pending.some((p) => p.token === token)) continue;
      if (!Number.isFinite(f.ts) || t - f.ts > this.matchWindowS) continue;      // stale forecast
      const rank = this.decisionProbability(f);
      if (!Number.isFinite(rank)) continue;
      const ctx = this._entryCtx(f);
      if (!entryGate(ctx, this.tunables, { ignoreProbabilityRules: true }).pass) continue;
      out.push({ token, f, ctx, rank });
    }
    out.sort((a, b) => (b.rank - a.rank) || (b.f.ts - a.f.ts));
    return out;
  }

  /** Spend whatever entries are open on the best candidates available right now. */
  async _spendShots() {
    if (!this.rankMatched) return;
    this._expireShots();
    while (this.shots.length) {
      const pool = this.candidates();
      if (!pool.length) break;
      const c = pool[0];
      const shot = this.shots.shift();
      this.match.entries += 1;
      const waited = Math.max(0, Math.round(this.now() - shot.granted_ts));
      this._queueEntry(c.f, effectiveP(c.rank), c.ctx,
        `Shadow book: the trader took an entry${waited ? ` ${waited}s ago` : ''}, so this book takes one too — ` +
        `its own top-ranked candidate out of ${pool.length}, ${c.f.sym || c.token.slice(0, 10)} at a momentum-model ` +
        `${Math.round(c.rank * 100)}%. Same $${LOCKED.size_usd.toFixed(2)}, same fees, same 3–6 block delay.`);
    }
  }

  /** How the count matching is going — surfaced on /api/equity and /api/health. */
  matchStats() {
    if (!this.rankMatched) return null;
    return Object.assign({}, this.match, {
      gap_reasons: Object.assign({}, this.match.gap_reasons),
      shots_open: this.shots.length,
      candidates_now: this.candidates().length
    });
  }

  // ------------------------------------------------------------------ periodic work
  async tick() {
    if (this.isLive) this.sweepHistory();
    await this._settleFills();
    for (const token of [...this.positions.keys()]) await this._checkExit(token);
    await this._ageOutEpisodes();
    // an open entry may become spendable when a slot frees, and expires if it never does
    if (this.rankMatched) await this._spendShots();
  }

  async _settleFills() {
    // Defence in depth: observe-only is enforced at the gate AND here, at the last point before
    // an order exists. Anything queued before the mode was known is dropped, loudly.
    if (this.observeOnly && this.pending.length) {
      this.emit('observed', { token: null, sym: null,
        text: `Observe-only: ${this.pending.length} queued decision(s) discarded before any order was created.` });
      this.pending = [];
      return;
    }
    const head = this.markets.headBlock;
    if (!Number.isFinite(head)) return;
    const still = [];
    for (const p of this.pending) {
      if (head < p.decisionBlock + p.blocks) { still.push(p); continue; }
      await this._fill(p);
    }
    this.pending = still;
  }

  async _fill(p) {
    if (this.observeOnly) return;          // no order may be created while observing
    // Defence in depth: the fee is checked at the decision and again here, at the last point
    // before an order exists (OWNER_RULES 6.3).
    const fee = await feeForToken(p.token);
    if (!fee.tradeable) {
      this.feeBlocked = (this.feeBlocked || 0) + 1;
      if (this.isLive) this.emit('trader_note', { token: p.token, sym: p.sym,
        text: `No order: ${fee.fee_reason}.` });
      return;
    }
    const book = this.markets.book(p.token);
    // Defence in depth, as for the fee: the curve constants are checked again here, at the last
    // point before an order exists (task AW, OWNER_RULES 6.7a).
    const curveInfo = book.curveParams && book.curveParams.known ? book.curveParams : await curveParamsForToken(p.token);
    if (!curveInfo.known) {
      this.curveBlocked = (this.curveBlocked || 0) + 1;
      if (this.isLive) this.emit('trader_note', { token: p.token, sym: p.sym,
        text: `No order: ${curveInfo.reason}.` });
      return;
    }
    book.curveParams = curveInfo;
    const order = await computeFill({
      fee, curveParams: curveInfo,
      token: p.token, sym: p.sym, side: 'buy',
      decisionBlock: p.decisionBlock,
      quoteMcapUsd: p.quoteMcapUsd || book.mcapUsd,
      sizeUsd: LOCKED.size_usd,
      swapSource: this.swapSource,
      blocks: p.blocks,
      supply: p.supply || book.supply,
      rng: this.rng
    });
    book.feeFrac = order.fee_bps_millionths / config.fill.feeBpsDenominator;

    const ts = this.now();
    const pos = {
      token: p.token, sym: p.sym,
      entry_price_usd: order.fill_price_usd,
      entry_mcap_usd: order.fill_usd,
      entry_block: p.decisionBlock + p.blocks,
      entry_ts: ts,
      said: p.said, naive: p.naive, p_raw: p.p_raw,
      mult: 1, hi: 1, lo: 1, status: 'open',
      forecast_id: p.forecast_id,
      model_version: this.modelVersion
    };
    this.positions.set(p.token, pos);
    this.tradedRecently.push({ ts: ts, token: p.token });
    const ep = this.episodes.get(p.token);
    if (ep) { ep.state = 'in'; ep.ref_block = pos.entry_block; ep.said = p.said; ep.naive = p.naive; ep.entry_ts = ts; }

    order.said = p.said;
    order.ts = ts;
    order.result = null;
    order.model_version = this.modelVersion;
    order.variant = this.variant;
    pos.variant = this.variant;
    this.bankroll.fees += order.fee_usd;
    this.orders.unshift(order);
    if (this.orders.length > 400) this.orders.length = 400;

    if (this.store) { await this.store.saveOrder(order); await this.store.savePosition(pos); await this.store.saveBankroll(this.bankroll); }
    if (this.isLive) { this.emit('order', order); this.emit('position', pos); }
    this.emit('equity', this.equityPoint());
    if (this.isLive) this.emit('trader_note', {
      token: p.token, sym: p.sym,
      text: `Bought $${LOCKED.size_usd.toFixed(2)} paper. Quoted $${fmt(order.quote_usd)}, filled at $${fmt(order.fill_usd)} ` +
            `${order.blocks} blocks later (${pct(order.slippage)})${order.fee_assumed ? ', fee assumed 1%' : `, fee ${(order.fee_bps_millionths / 10000).toFixed(2)}%`}. ` +
            `Sells at +50%, −50%, 5 minutes, or if the chance drops under ${Math.round(this.tunables.p_break * 100)}%.`
    });
  }

  async _checkExit(token) {
    const pos = this.positions.get(token);
    if (!pos) return;
    const book = this.markets.book(token);
    const mcap = book.mcapUsd;
    if (!Number.isFinite(mcap) || !Number.isFinite(pos.entry_mcap_usd) || pos.entry_mcap_usd <= 0) {
      // No live price for this token — typically a position restored from the database whose
      // token the engine no longer streams. Time it out at its last known multiple rather than
      // holding a slot open forever, and say so on the position.
      if (this.now() - pos.entry_ts >= LOCKED.timeout_s) {
        pos.stale_restore = true;
        await this._exit(token, 'timeout');
      }
      return;
    }
    const mult = mcap / pos.entry_mcap_usd;
    pos.mult = round(mult, 6);
    pos.hi = Math.max(pos.hi, pos.mult);
    pos.lo = Math.min(pos.lo, pos.mult);

    const f = this.forecasts.get(token);
    const reason = exitReason(pos, {
      mult, held_s: this.now() - pos.entry_ts,
      p: f ? effectiveP(this.decisionProbability(f)) : null
    }, this.tunables);
    if (!reason) { if (this.isLive) this.emit('position', pos); return; }
    await this._exit(token, reason);
  }

  async _exit(token, reason) {
    const pos = this.positions.get(token);
    if (!pos) return;
    this.positions.delete(token);
    const book = this.markets.book(token);

    const lastMcap = Number.isFinite(book.mcapUsd) ? book.mcapUsd : pos.entry_mcap_usd * (pos.mult || 1);

    /* TASK AV — OWNER_RULES 2.9: AN EXIT ATTEMPT IS RECORDED EVEN WHEN IT CANNOT BE PRICED.
     *
     * THE DEFECT THIS REPLACES, reproduced: this method mutated FIRST and priced SECOND. The
     * position was deleted synchronously on the line above, and `computeFill` was then awaited —
     * and `computeFill` THROWS `APTS_FEE_UNKNOWN` whenever OWNER_RULES 6.3 cannot read or measure
     * a fee. When it threw, every line below it was skipped: no sell order, no call, no bankroll,
     * no store write, no `order` event, no note. Meanwhile `onToken`'s `dropped` branch had
     * already computed `busy === false` (the position was gone) and deleted the token from the
     * book. Net effect on a RUG — the one fate 2.9 names — was that the held position and the
     * token both DISAPPEARED with an `error` event as their only trace. That is the silent
     * removal 2.9 forbids, and a rugged token is the likeliest kind of unpriceable one.
     *
     * So: the fill is attempted, and when it cannot be computed the exit is still RECORDED, with
     * the P&L left EXPLICITLY UNKNOWN. No fabricated zero (OWNER_RULES 6.7a) — a $0.00 P&L would
     * assert that the position closed flat, which is a claim we cannot make — and the bankroll is
     * not moved by a number we do not have. `priced: false` and `unpriced_reason` travel with the
     * order, the position and the note, the way 3.26 already treats "traded but unpriceable".
     *
     * A fee refusal is a RULED-ON condition (6.3), not a fault, so it does not raise `error`; it
     * is counted in `unpricedExits` and named in the record. Anything else still raises `error`
     * AFTER the exit has been recorded, so a real fault is still loud but no longer costs the
     * position. THIS PLACES NO LIVE ORDER: it is the same paper book, and it writes strictly less
     * than the priced path. */
    /* ------------------------------------------------------------------ OWNER_RULES 3.29
     * A RUG IS VALUED, NOT LEFT UNPRICED — AND IT IS VALUED THE WAY THE REPLAY VALUES IT.
     * (Task AW; OWNER_RULES 3.30a defect 3.)
     *
     * THE DEFECT THIS REPLACES: `_exit` valued a rug at `lastMcap`, the book's last market cap,
     * and then priced a sell into it — so a rugged position either booked a P&L computed from a
     * price that no longer exists, or (when the fee could not be read, which a rugged token
     * usually cannot) fell into the unpriced branch below and moved the bankroll not at all.
     * 3.29 calls that "its own lie": the money is gone and a book that does not say so
     * overstates equity.
     *
     * WHAT IT IS WORTH. 3.29: "value a rug exit at what the pool can ACTUALLY return at the fill
     * block — usually near zero. If that cannot be computed, book a TOTAL LOSS of the position."
     * A rug is the liquidity leaving: what the pool can return at the fill block is ZERO, and
     * the two limbs of the rule give the same number.
     *
     * MATCHED TO THE REPLAY DELIBERATELY, not re-invented. Task N's replay is
     * `analysis/n2/replay3.mjs`, and its rug rule is three lines:
     *
     *     const ruggedInHold = ft.s==='rugged' && ft.rug!=null && ft.rug>=entryBlock && ft.rug<=fillBlock;
     *     if (ruggedInHold) proceeds = 0;                                        // line 158-160
     *     ... pnl_usd: proceeds - SIZE - entryFee                                // line 177
     *
     * So the replay books `-(size + entry fee)`: the whole position plus the fee already paid to
     * get into it, and NO sell-leg fee, because a fee on zero proceeds is zero. This branch books
     * exactly that number. `fate_rugged` is reached from `onToken` only while the position is
     * open, which is the live equivalent of the replay's `rug` block lying inside the hold.
     *
     * It does NOT go through `computeFill`: a rug whose fee cannot be read is still a LOSS, not
     * an unknown, and routing it through the fee check is precisely how it became an unknown.
     * Unpriced exits from an unreadable fee (3.28a) keep their own separate branch and their own
     * separate counter below — two different facts, never merged. */
    let sell = null;
    let unpricedReason = null;
    let rugTotalLoss = false;
    if (reason === 'fate_rugged') {
      rugTotalLoss = true;
      this.rugTotalLosses = (this.rugTotalLosses || 0) + 1;
      sell = {
        token, sym: pos.sym, side: 'sell',
        quote_usd: round(lastMcap, 2),
        fill_usd: 0, slippage: null, blocks: null,
        fill_price_usd: 0, quote_price_usd: null,
        size_usd: LOCKED.size_usd * (pos.mult || 1),
        proceeds_usd: 0,
        fee_usd: 0, fee_bps_millionths: null, fee_assumed: false, fee_source: null,
        replayed_swaps: null, replayed_usd: null,
        swap_source: this.swapSource ? this.swapSource.kind : null,
        curve_source: null, curve_virtual_quote_usd: null, curve_base_mcap_usd: null,
        priced: true,
        exit_valuation: 'rug_total_loss',
        exit_valuation_note: 'OWNER_RULES 3.29: valued at what the pool can return at the fill block, ' +
          'which for a rug is ZERO — a TOTAL LOSS of the position plus the entry fee already paid. ' +
          'Identical to task N\'s replay (analysis/n2/replay3.mjs: `if (ruggedInHold) proceeds = 0`), ' +
          'so the paper book and the replay value a rug the same way.'
      };
    } else try {
      sell = await computeFill({
        token, sym: pos.sym, side: 'sell',
        decisionBlock: book.block || pos.entry_block,
        quoteMcapUsd: lastMcap,
        sizeUsd: LOCKED.size_usd * (pos.mult || 1),
        swapSource: this.swapSource,
        curveParams: book.curveParams && book.curveParams.known ? book.curveParams : undefined,
        supply: book.supply || (pos.entry_price_usd ? pos.entry_mcap_usd / pos.entry_price_usd : null),
        rng: this.rng
      });
      sell.priced = true;
    } catch (e) {
      unpricedReason = (e && e.message) || String(e);
      this.unpricedExits = (this.unpricedExits || 0) + 1;
      // A fee refusal (6.3) and a curve-constants refusal (6.7a, task AW) are both RULED-ON
      // conditions, not faults, so neither raises `error`; both are counted in `unpricedExits`
      // and named in the record. Anything else still raises `error`, AFTER the exit is recorded.
      if (!e || (e.code !== 'APTS_FEE_UNKNOWN' && e.code !== 'APTS_CURVE_UNKNOWN')) this.emit('error', e);
      sell = {
        token, sym: pos.sym, side: 'sell',
        quote_usd: round(lastMcap, 2),
        fill_usd: null, slippage: null, blocks: null,
        fill_price_usd: null, quote_price_usd: null,
        size_usd: LOCKED.size_usd * (pos.mult || 1),
        fee_usd: null, fee_bps_millionths: null, fee_assumed: null, fee_source: null,
        replayed_swaps: null, replayed_usd: null,
        swap_source: this.swapSource ? this.swapSource.kind : null,
        curve_source: null, curve_virtual_quote_usd: null, curve_base_mcap_usd: null,
        priced: false, unpriced_reason: unpricedReason
      };
    }

    // A rug returns nothing (3.29); every other exit's gross is the position at its last multiple.
    const gross = rugTotalLoss ? 0 : LOCKED.size_usd * (pos.mult || 1);
    const entryOrder = this.orders.find((o) => o.token === token && o.side === 'buy' && o.result === null);
    // BOTH FEE LEGS (OWNER_RULES 6.3, task N). This line used to compute `entryFee` and then drop
    // it from the P&L, so only the sell leg was ever charged — about $0.05 a trade at 1%, and
    // more on the 2-3% bonding curves, which is a large share of a $5 trade's edge. The entry fee
    // is taken from the entry order when there is one; a position restored from the database
    // whose entry order is no longer in memory charges the same fee rate as the sell leg rather
    // than an assumed 1%, and never zero.
    const entryFee = entryOrder && Number.isFinite(entryOrder.fee_usd)
      ? entryOrder.fee_usd
      : LOCKED.size_usd * (Number.isFinite(sell.fee_bps_millionths) ? sell.fee_bps_millionths / config.fill.feeBpsDenominator : 0);
    // UNKNOWN, not zero (6.7a): with no fill and no fee there is no P&L to state.
    // A RUG IS NOT THAT CASE: gross and both fees are known (0, 0 and the entry leg), so the
    // expression below is exactly the replay's `proceeds - SIZE - entryFee` with proceeds = 0.
    const pnl = unpricedReason === null ? round(gross - sell.fee_usd - entryFee - LOCKED.size_usd, 4) : null;

    pos.status = 'closed';
    pos.exit_ts = this.now();
    pos.exit_reason = reason;
    pos.pnl_usd = pnl;
    pos.priced = unpricedReason === null;
    if (unpricedReason !== null) pos.unpriced_reason = unpricedReason;
    if (rugTotalLoss) {
      pos.exit_valuation = 'rug_total_loss';
      pos.exit_valuation_note = sell.exit_valuation_note;
    }

    // The bankroll moves only on numbers we actually have. An unpriced exit is counted in
    // `unpricedExits` and reported as a measurement gap (3.26), never as a $0.00 trade.
    if (unpricedReason === null) {
      this.bankroll.trades += 1;
      if (pnl > 0) this.bankroll.wins += 1;
      this.bankroll.realized = round(this.bankroll.realized + pnl, 6);
      this.bankroll.fees = round(this.bankroll.fees + sell.fee_usd, 6);   // the entry leg was added at _fill()
      this.bankroll.equity = round(LOCKED.bankroll_start_usd + this.bankroll.realized, 6);
      this.bankroll.ts = this.now();
    }

    sell.said = pos.said; sell.ts = this.now(); sell.result = reason; sell.pnl_usd = pnl;
    sell.model_version = this.modelVersion;
    sell.variant = this.variant;
    this.orders.unshift(sell);
    if (entryOrder) entryOrder.result = reason;

    const ep = this.episodes.get(token);
    const call = {
      id: `${this.isLive ? '' : this.variant + '|'}${token}:${ep ? ep.ref_block : pos.entry_block}`,
      token, sym: pos.sym, ts: this.now(),
      said: pos.said, naive: pos.naive, p_raw: pos.p_raw === undefined ? (ep && ep.p_raw) : pos.p_raw,
      out: reason, pnl_usd: pnl,
      ref_block: ep ? ep.ref_block : pos.entry_block,
      ref_kind: 'decision',            // CONTRACT §1 ref_kind, sent to task B's /outcome as ?kind=
      variant: this.variant,
      traded: true, graded: false, hit: null, would: null,
      // OWNER_RULES 3.11 — `model_version` below is the TRADER's string. This is the
      // FORECASTER's, so a call can be grouped by the model that actually made the claim.
      engine_model_version: (ep && ep.engine_model_version) || null,
      grade_after_ts: this.isLive
        ? (ep && ep.entry_ts ? ep.entry_ts : pos.entry_ts) + config.grading.horizonS + config.grading.delayS
        : null,          // shadow books are scored on P&L, not graded again against /outcome
      graded: this.isLive ? false : true,
      model_version: this.modelVersion
    };
    this._recordCall(call);
    if (ep) ep.state = 'done';

    if (this.store) {
      await this.store.saveOrder(sell);
      if (entryOrder) await this.store.updateOrderResult(entryOrder, reason);
      await this.store.savePosition(pos);
      await this.store.saveBankroll(this.bankroll);
    }
    if (this.isLive) {
      this.emit('order', sell);
      this.emit('position', pos);
      this.emit('bankroll', this.bankroll);
    }
    this.emit('equity', this.equityPoint());
    if (!this.isLive) return;
    /* TASK AG — `fate_rugged` joins the table rather than falling through it. Without an entry
     * here the sentence read "The trade undefined after 1:39", which is what an unlisted enum
     * value does to a page: it does not throw, it just prints nonsense. The fallback names the
     * reason instead of guessing at one. */
    const word = { target: 'hit +50% first', stop: 'hit −50% first', timeout: 'reached the 5 minute limit',
      fate_rugged: 'was exited because the token was rugged (OWNER_RULES 2.9)',
      broke: `lost its edge (chance fell under ${Math.round(this.tunables.p_break * 100)}%)` }[reason]
      || `was exited: ${reason}`;
    if (unpricedReason !== null) {
      this.emit('trader_note', { token, sym: pos.sym,
        text: `Exit ATTEMPTED and recorded: the trade ${word} after ${mmss(pos.exit_ts - pos.entry_ts)}. `
          + `It could not be priced — ${unpricedReason} — so the P&L is UNKNOWN rather than $0.00, `
          + `and the bankroll is unchanged. It had said ${Math.round(pos.said * 100)}%.` });
      return;
    }
    if (rugTotalLoss) {
      this.emit('trader_note', { token, sym: pos.sym,
        text: `TOTAL LOSS. The trade ${word} after ${mmss(pos.exit_ts - pos.entry_ts)}. A rugged pool returns `
          + `nothing at the fill block, so the position is valued at $0.00 and the book takes ${usd(pnl)} `
          + `— the $${LOCKED.size_usd.toFixed(2)} position plus the $${entryFee.toFixed(4)} entry fee (OWNER_RULES 3.29). `
          + `It had said ${Math.round(pos.said * 100)}%.` });
      return;
    }
    this.emit('trader_note', { token, sym: pos.sym,
      text: `Sold. The trade ${word} after ${mmss(pos.exit_ts - pos.entry_ts)}, ${usd(pnl)} after fees. It had said ${Math.round(pos.said * 100)}%.` });
  }

  /** A token that never traded still gets a call, so passes are graded too. */
  _closeEpisodeAsPass(token, why) {
    const ep = this.episodes.get(token);
    if (!ep || ep.state === 'in' || ep.state === 'done' || ep.state === 'buying') return;
    ep.state = 'done';
    const f = this.forecasts.get(token);
    const call = {
      id: `${this.isLive ? '' : this.variant + '|'}${token}:${ep.ref_block}`,
      token, sym: ep.sym || (f && f.sym) || null, ts: this.now(),
      said: ep.said, naive: ep.naive, p_raw: ep.p_raw,
      out: 'passed', pnl_usd: null,
      ref_block: ep.ref_block, ref_kind: 'decision', traded: false, variant: this.variant, graded: false, hit: null, would: null,
      engine_model_version: ep.engine_model_version || (f && f.model_version) || null,
      grade_after_ts: (f ? f.ts : this.now()) + config.grading.horizonS + config.grading.delayS,
      reason: why, model_version: this.modelVersion
    };
    this._recordCall(call);
  }

  async _ageOutEpisodes() {
    const t = this.now();
    for (const [token, ep] of this.episodes) {
      if (ep.state !== 'watch') continue;
      const f = this.forecasts.get(token);
      const age = t - (ep.opened_ts || (ep.opened_ts = t));
      // A book with no opinion on this token (the momentum book when momentum could not be
      // measured) does not "break" — it simply never had a probability. Unknown is unknown.
      const dp = f ? this.decisionProbability(f) : null;
      const pBroke = Number.isFinite(dp) && effectiveP(dp) < this.tunables.p_break;
      if (pBroke || age > 150) {
        this._closeEpisodeAsPass(token, pBroke ? `chance fell to ${Math.round(effectiveP(dp) * 100)}%` : 'no follow-through in 2:30');
      }
    }
    // forget tokens we no longer need a book for
    for (const [token] of this.markets.books) {
      const ep = this.episodes.get(token);
      if (ep && ep.state === 'done' && !this.positions.has(token) &&
          !this.pending.some((p) => p.token === token) && this.now() - (ep.done_ts || (ep.done_ts = this.now())) > 900) {
        this.markets.forget(token);
        this.episodes.delete(token);
        this.forecasts.delete(token);
        this.tokens.delete(token);
      }
    }
  }

  _recordCall(call) {
    this.calls.unshift(call);
    if (this.calls.length > 400) this.calls.length = 400;
    if (this.store) this.store.saveCall(call).catch((e) => this.emit('error', e));
    if (this.isLive) this.emit('call', call);
  }

  /** Called by the grader once /outcome answered. */
  applyGrade(call) {
    const i = this.calls.findIndex((c) => c.id === call.id);
    if (i >= 0) this.calls[i] = call;
    this.emit('call', call);
  }

  snapshotPositions() {
    return [...this.positions.values()].map(positionView);
  }

  equityPoint() {
    return { ts: this.bankroll.ts || nowS(), equity: this.bankroll.equity, variant: this.variant };
  }
}

/** CONTRACT §3 `position`, plus entry_mcap_usd so the UI never has to derive it from mcap/mult. */
function positionView(p) {
  return {
    token: p.token, sym: p.sym, entry_price_usd: p.entry_price_usd,
    entry_mcap_usd: p.entry_mcap_usd === undefined ? null : p.entry_mcap_usd,
    entry_block: p.entry_block, entry_ts: p.entry_ts, said: p.said,
    mult: p.mult, hi: p.hi, lo: p.lo, status: p.status
  };
}

const nowS = () => Date.now() / 1000;
const round = (x, n) => Number.isFinite(x) ? Math.round(x * Math.pow(10, n)) / Math.pow(10, n) : null;
const fmt = (x) => x >= 1000 ? (x / 1000).toFixed(1) + 'K' : Number(x).toFixed(0);
const pct = (x) => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(2) + '%';
const usd = (x) => (x >= 0 ? '+$' : '−$') + Math.abs(x).toFixed(2);
const mmss = (t) => { t = Math.max(0, Math.floor(t)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };

module.exports = { Trader, positionView };
