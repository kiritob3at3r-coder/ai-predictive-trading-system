'use strict';
/**
 * apts-trader — entry point.
 *
 *   node src/index.js            (task E runs it under pm2 as `apts-trader`)
 *
 * HTTP + WebSocket on 127.0.0.1:7812 (nginx proxies /api/ and /ws to it).
 * Engine input: ws://127.0.0.1:7811 — mock or real, chosen by `engine.mode` in config.json.
 *
 * PAPER ONLY: no keys, no signing, no RPC writes anywhere in this tree.
 */
const http = require('http');
const { config, redacted } = require('./config');
const { Store } = require('./store');
const { EngineClient } = require('./engine/client');
const { Trader, positionView } = require('./trader/trader');
const { Markets } = require('./trader/market');
const { Grader } = require('./grading/grader');
const { Calibrator } = require('./grading/calibrator');
const { Proposals } = require('./proposals');
const accuracy = require('./grading/accuracy');
const { ServedGrades } = require('./grading/servedgrades');
const { createRouter } = require('./api/rest');
const { Hub } = require('./api/ws');
const { RestLimiter } = require('./api/ratelimit');
const { ForecastCoalescer } = require('./api/coalesce');
const vis = require('./forecastvisibility');
const readonly = require('./db/readonly');
const apts = require('./db/apts');
const { makeScamLaunchStore } = require('./trader/scamlaunch');
const chainHealthMod = require('./chainhealth');
const { ChainHealth } = chainHealthMod;

const nowS = () => Date.now() / 1000;

async function main() {
  const startedTs = nowS();
  const store = await new Store().init();

  const engine = new EngineClient();

  // One shared market book: every trading variant sees exactly the same prices, fills and fees.
  const markets = new Markets();

  /* OWNER_RULES 3.21c — ONE launch-scam store, shared by every book, exactly like `markets`.
   * Two books with two stores could disagree about whether a launch is refused, and the book that
   * said no would be the one nobody was looking at. It reads `apts.af_launch_scores`, which
   * `engine/tools/af-watch-launches.mjs` fills under the 8.11 node budget; no node call is made
   * from any serving path. */
  const scamLaunch = makeScamLaunchStore({
    col: apts.col,
    onError: (e) => log(`scam-launch store read failed (treated as UNKNOWN, not clean): ${e.message}`)
  });

  /* OWNER_RULES 3.14 / 3.23.1 — THE SERVE-TIME GRADING RECORDER.
   *
   * Built BEFORE the live book and handed to it, because it is the thing that mints the graded
   * record and the trader must never be able to serve a forecast without it being offered one.
   * The LIVE book only: a shadow book is scored on P&L, not graded against an outcome.
   *
   * It is not the Grader. The Grader still grades `calls` — the trade log — against the /outcome
   * endpoint, and nothing about that changes. This grades the 3.14 MEASUREMENT population, in
   * this project, through `src/grading/outcome.js`, which is where the 3.23.3 observation gate
   * lives (the endpoint computes at `ref_ts + 300 s` by the wall clock and caches forever, so it
   * cannot be asked to wait for the data and cannot be re-run). */
  const servedGrades = new ServedGrades({ store });
  const trader = await new Trader({ store, markets, variant: 'live', scamLaunch, servedGrades }).init();
  servedGrades.trader = trader;

  // The design's dashed line: the same NUMBER of shots as the model, chosen by momentum instead
  // of by the model. Same fees, same fill model, same block delays. Paper-only, and it never
  // touches the live bankroll's numbers. See "RANK-MATCHED SHADOW" in src/trader/trader.js.
  const shadow = await new Trader({ store, markets, variant: 'naive_shadow', scamLaunch }).init();

  // One book per rulebook under shadow evaluation (a proposal set to "shadow" by the owner).
  const rulebooks = new Map();     // proposal id -> Trader
  async function startRulebook(proposal) {
    if (!proposal || rulebooks.has(proposal.id)) return null;
    const t = await new Trader({
      store, markets, scamLaunch,
      variant: `rulebook:${proposal.id}`,
      tunables: Object.assign({}, trader.tunables, proposal.change),
      label: `rulebook ${proposal.id}`
    }).init();
    t.on('error', onErr);
    t.on('equity', () => {});
    rulebooks.set(proposal.id, { trader: t, proposal });
    log(`rulebook book started for proposal ${proposal.id}: ${JSON.stringify(proposal.change)}`);
    return t;
  }
  function stopRulebook(id) {
    const r = rulebooks.get(id);
    if (!r) return;
    r.trader.stop();
    rulebooks.delete(id);
  }
  const books = () => [trader, shadow, ...[...rulebooks.values()].map((r) => r.trader)];
  const grader = new Grader({ store, trader });
  const calibrator = new Calibrator({ store, engine, trader });
  const proposals = new Proposals({ store, trader });

  let accuracyState = accuracy.compute([]);
  let lastFeed = [];
  /* TASK AP — OWNER_RULES 6.17. The engine's chain-freshness reading, as this process holds it.
   * It is not recomputed here; see src/chainhealth.js for why, and for the one thing this side
   * IS responsible for: a reading that has stopped arriving must stop reporting health. */
  const chainHealth = new ChainHealth();
    /* OWNER_RULES 6.18 - the token-view surfaces reach the freshness verdict through `trader`,
     * which they already receive, so there is still exactly ONE holder and one definition. */
    trader.chainHealth = chainHealth;

  const server = http.createServer((req, res) => router(req, res));
  // The socket's `hello` is the same snapshot, WITHOUT the forecast paths. The browser
  // fetches GET /api/state before it opens the socket (web/app/src/net/source.js), so the
  // paths are already in hand; repeating them here would send the measured 862 kB twice on
  // every connect and on every reconnect. Every live forecast on the socket carries its own
  // paths, so a socket-only client gets them within seconds of connecting. (task L group A)
  const hub = new Hub(server, { onHello: () => state({ paths: false }) });
  const restLimiter = new RestLimiter();

  // Only `forecast` is coalesced (see src/api/coalesce.js). The trader itself always sees every
  // forecast — coalescing is purely what the BROWSER is sent.
  // The gate is the third argument: a forecast that was visible when it was pushed can be out
  // of band by the time the coalescer flushes it up to coalesceForecastMs later, and the one
  // visibility function has the last word on the wire (task Y).
  const forecastRelay = new ForecastCoalescer((m) => hub.broadcast(m), config.relay.coalesceForecastMs,
    (m) => visibilityOf(m.token, m).show);

  // ---------------------------------------------------------------- forecast visibility
  /**
   * TASK Y — ONE FUNCTION, ASKED AT SERVE TIME, BY EVERY SURFACE.
   *
   * `/api/state`, `/api/token`, `/api/forecast/:token` and the browser stream all route through
   * `visibilityOf()` into `src/forecastvisibility.js`. They cannot disagree because there is
   * only one answer to give — and it is recomputed from the token's CURRENT age on every call,
   * never inherited from the `outside_training_range` the engine stamped when the forecast was
   * produced. See the header of src/forecastvisibility.js for why both of those matter.
   *
   * `vis.forecastVisibility` is called through the module object deliberately: the rule-7 test
   * swaps it for an implementation that INHERITS the production-time flag and asserts the
   * surfaces then fail, which is how the test proves it can see the bug at all.
   */
  const visibilityOf = (token, forecast) => {
    const tok = trader.tokens.get(token);
    const f = forecast !== undefined ? forecast : (trader.forecasts.get(token) || null);
    return vis.forecastVisibility({
      forecast: f,
      deployTs: vis.deployTsOf(tok),
      nowTs: trader.now(),
      trainingWindowS: config.forecastDisplay.trainingWindowS,
      bands: config.forecastDisplay.bands,
      withhold: config.forecastDisplay.withhold,
      dataDelayed: chainHealthMod.isDataDelayed(chainHealth, Math.floor(Date.now() / 1000)),
      /* OWNER_RULES 3.21c. The engine computes this once at admission and ships it on the `token`
       * message; `Trader.onToken` shallow-merges the whole message, so it is simply here. Absent =
       * not yet scored = unknown, and unknown does not refuse. */
      scamLaunch: (tok && tok.launch_scam) || null,
      /* TASK AG / OWNER_RULES 5.6. Same route as `launch_scam`: the ENGINE reads the display
       * fate set (5.12) and ships the fate on the `token` message, `Trader.onToken` merges it,
       * and it is simply here. Absent = NO FATE ROW = alive by absence, and absence does not
       * refuse. The engine has already withheld any state 5.13 says may not be published, so a
       * label the page may not name can never reach this function. */
      tokenFate: (tok && tok.fate) || null
    });
  };

  /**
   * TASK Y §1b — THE STREAM HAS TO WITHDRAW, NOT JUST STOP SENDING.
   *
   * A browser that was sent a probability at 60 s keeps it on screen for as long as the page is
   * open: nothing re-pushes a forecast, so "stop relaying new ones" is not a withdrawal. The
   * crossing itself has to be an event on the wire.
   *
   * It is sent as a CONTRACT `token` message, which is where `outside_training_range` is already
   * allowed to live (CONTRACT v1.2: "a token listed under the 2-hour window carries NO forecast,
   * so the flag has nowhere else to live"). It is the engine's own last row for that token,
   * RESTATED — same `ts`, same `mcap_usd`, same `age_s`, so it is a fully conformant §2 `token`
   * payload and not a partial one, and re-stating the identical (ts, mcap) pair merges in the
   * page's price line rather than adding a point. Nothing here is recomputed except the two
   * visibility fields; `forecast_withheld` names the reason so the page prints the right label.
   *
   * One message per CHANGE, not per sweep: `lastVis` holds what each token was last told.
   */
  const lastVis = new Map();
  const visKey = (d) => (d.show ? 'show' : d.reason) + '/' + String(d.outside_training_range);
  function broadcastVisibility(token, d) {
    const tok = trader.tokens.get(token);
    if (!tok || tok.status !== 'watch') { lastVis.delete(token); return false; }
    const k = visKey(d);
    if (lastVis.get(token) === k) return false;
    lastVis.set(token, k);
    const { held, trades_60s, ...row } = tok;
    const msg = Object.assign({ type: 'token', v: 1 }, row, { token, status: 'watch' });
    if (d.outside_training_range === null) delete msg.outside_training_range;
    else msg.outside_training_range = d.outside_training_range;
    if (d.reason && d.reason !== 'no_forecast') msg.forecast_withheld = d.reason;
    else msg.forecast_withheld = null;
    hub.broadcast(msg);
    return true;
  }

  /**
   * Re-ask the one function for every listed token, on the CURRENT chain second. This is what
   * makes the gate a SERVE-TIME gate on the stream: a token that was in band when its forecast
   * was produced crosses out of band here, with nothing new arriving from the engine.
   */
  function sweepVisibility() {
    let changed = 0;
    for (const tok of trader.tokens.values()) {
      if (tok.status !== 'watch') continue;
      const d = visibilityOf(tok.token);
      if (!broadcastVisibility(tok.token, d)) continue;
      changed++;
      // drop anything the coalescer is still holding for it: it carries a probability.
      if (!d.show) forecastRelay.forget(tok.token);
    }
    return changed;
  }

  // ---------------------------------------------------------------- /api/state

  /**
   * Task L group A. `/api/state` used to carry no history at all: a token object had only its
   * identity fields and a forecast object had no `paths`, so on first paint the hero, the minis,
   * the crowd, the trades list and "How the chance moved" had nothing to draw and stayed empty
   * until new events happened to arrive. It now carries, per LIVE token, the last
   * `config.state.historyS` chain-seconds of trades and forecast points, and the latest
   * forecast's `paths`.
   *
   * `withPaths` is false for `GET /api/state?paths=0`. That exists to MEASURE the payload both
   * ways, which is what the before/after sizes in status/L-owner-audit.md are; it is not a
   * feature the browser uses. The 2 s forecast coalescing on the socket is untouched — this is
   * the first-paint snapshot, not the stream.
   */
  async function state(opts) {
    const withPaths = !(opts && opts.paths === false) && config.state.includePaths !== false;
    // TASK AJ — OWNER_RULES 3.8: internal names (file paths, env var names) go to the ADMIN view
    // only. Default false, so every path that does not prove it is admin gets the public answer.
    const isAdminReq = !!(opts && opts.admin === true);
    // `type`/`v` are websocket envelope fields — strip them from the REST snapshot
    const strip = (m) => { const { type, v, ...rest } = m; return rest; };
    // Everything the watch list needs to order itself (task M section 3): held first, then by
    // calibrated `p` descending, ties broken by trades in the last minute. `held` and
    // `trades_60s` are additive operational fields — the contract's `token` payload is intact.
    // Only what the engine currently LISTS. A token it has released is gone from state the
    // moment its `dropped` message lands (task M section 2 / task H-A 2b) — no dead rows, and
    // no forecast for a token that has left.
    const live = [...trader.tokens.values()].filter((t) => t.status === 'watch');
    // TASK Y — the ONE function, once per token, and every field below is derived from it.
    const seen = new Map(live.map((t) => [t.token, visibilityOf(t.token)]));
    const tokens = live.map((t) => {
      const d = seen.get(t.token);
      return Object.assign(strip(t), {
        held: trader.positions.has(t.token),
        trades_60s: trader.tradesInLast(t.token, 60),
        // OWNER_RULES 3.1 — the probability is on the wire ONLY when the one function says it
        // may be shown. It is not shipped with a flag beside it saying not to look at it; that
        // is the exact state the owner objected to (p_target 0.1958 with the flag true).
        p: d.show ? trader.forecasts.get(t.token).p_target : null,
        // CONTRACT v1.2, RECOMPUTED on the current age. Absent when unknown — never guessed.
        ...(d.outside_training_range === null ? {} : { outside_training_range: d.outside_training_range }),
        // why there is no probability, when there would otherwise have been one. The page maps
        // the reason to its label, so the label text lives in one place too.
        ...(d.reason && d.reason !== 'no_forecast' ? { forecast_withheld: d.reason } : {})
      });
    });
    const listed = new Set(live.map((t) => t.token));
    const forecasts = {};
    for (const [token, f] of trader.forecasts) {
      if (!listed.has(token)) continue;      // never show a forecast for a token that has left
      // The whole forecast goes, not just `p_target`: `points`, `evidence` and `paths` are the
      // same probability wearing a why-equation and a Shoal.
      if (!seen.get(token).show) continue;
      const { paths, ...rest } = f;
      // The LATEST paths, so the shoal and the watchlist minis can draw on first paint instead
      // of waiting for the next forecast to arrive on the socket.
      //
      // Task S §3: a LISTED token carries `config.state.pathsPerToken` of the engine's 220 —
      // enough for the minis — and the FULL set is one read-only request away at
      // GET /api/forecast/:token, for whichever token the page is focused on. The subsample is
      // STRATIFIED BY OUTCOME so the displayed mix still matches p_target/p_timeout/p_stop
      // within CONTRACT §2's 0.02; nothing is re-shaped, re-timed or interpolated — each kept
      // row is the engine's own row, unchanged.
      /* TASK AJ — THE FOURTH SURFACE WAS STILL SHIPPING THE ENGINE'S PRODUCTION-TIME FLAG.
       * `rest` is the engine's own `forecast` message, and it carries the
       * `outside_training_range` the ENGINE stamped when the forecast was made. The token row a
       * few lines above carries the one function's SERVE-TIME answer. Those are different
       * numbers whenever the token has aged since — and OWNER_RULES 3.1 is explicit that they
       * must never disagree ("at one instant /api/state shipped p_target 0.1958 with
       * outside_training_range: true while /api/token returned forecast: null").
       * OBSERVED, once in 62 served forecasts on a shadow trader (status/AJ-install-v22.md §6):
       * `tokens[].outside_training_range false` with `forecasts[].outside_training_range true`
       * on the same token in the same snapshot. Harmless while everything is withheld, which is
       * why it had never been seen; it would have shipped with the lift. The flag is now taken
       * from the same decision as the probability beside it. */
      const d = seen.get(token);
      forecasts[token] = Object.assign(strip(rest),
        d.outside_training_range === null ? { outside_training_range: undefined } : { outside_training_range: d.outside_training_range },
        withPaths && paths ? { paths: slimPaths(paths, config.state.pathsPerToken) } : {});
      if (forecasts[token].outside_training_range === undefined) delete forecasts[token].outside_training_range;
    }
    // Trades, OLDEST FIRST. The browser's store unshifts each message, so oldest-first in is
    // newest-first out — exactly the order a live socket would have produced.
    const trades = [];
    for (const t of live) for (const tr of trader.recentTradesOf(t.token)) trades.push(tr);
    trades.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    // "How the chance moved": [{ts, p_target, naive, p_raw}] oldest first, per token.
    // This is the CHANCE CHART, so it is a probability too and obeys the same one function —
    // a withheld forecast whose history was still shipped would put the number back on the page
    // as a curve instead of a percentage.
    const forecast_history = {};
    for (const t of live) {
      if (!seen.get(t.token).show) continue;
      const h = trader.forecastHistoryOf(t.token);
      if (h.length) forecast_history[t.token] = h;
    }
    return {
      v: 1,
      ts: nowS(),
      /* TASK AM — OWNER_RULES 3.19/3.20: THE CLOCK THE DECISIONS WERE MADE ON.
       *
       * `ts` above is this server's WALL second. Every visibility decision in this snapshot was
       * made on the trader's CHAIN second (`trader.now()`), and the two differ by the ingest lag.
       * Nothing published the chain one, so a measurement tool had to infer it from the newest
       * `tokens[].ts` — which FREEZES the moment no listed token trades, and a frozen clock makes
       * every "is this age in a served band" check pass for ever. That is the owner's crux in
       * 3.19, one layer up: the instrument, not the data.
       *
       * So the clock is stated. Additive; `null` when the trader has not yet heard a chain second
       * from the engine, because an unknown clock must not read as "now". */
      chain_ts: Number.isFinite(trader.now()) && trader.engineTs !== null ? trader.now() : null,
      /* TASK AP — OWNER_RULES 6.17. HOW OLD THE DATA ON THIS PAGE IS, SAID OUT LOUD.
       *
       * `ts` is the server clock and `chain_ts` is the chain second the decisions were made
       * on; neither of them says how far the chain second is BEHIND the server second, and
       * that gap is the whole of 6.15's complaint — "a token the page calls 'age 30 s' is
       * really ~28 min old. Ages are internally consistent, so the model is not wrong; the
       * display's claim about freshness is."
       *
       * So the page is handed the gap and the sentence to print. `stale` is the only thing it
       * branches on, `label` is the only thing it prints, and both come from the engine. */
      chain: chainHealth.current(nowS()),
      model_version: config.modelVersion,
      engine: { mode: config.engine.mode, connected: engine.connected },
      // `observe_only` unless BOTH conditions hold: the owner's authority (APTS_TRADING_ENABLED,
      // default false) AND a calibration map with n >= 500. `mode_info.blocked_by` names which of
      // the two is blocking — 'authority', 'calibration', 'both' or null — and `mode_info.reason`
      // says it in a sentence, so "why is it not trading" is answerable from the page without
      // reading logs. See src/trader/trader.js and task O.
      mode: trader.modeInfo().mode,
      mode_info: trader.modeInfo(),
      tokens,
      forecasts,
      // task L group A — the last config.state.historyS chain-seconds, per live token
      trades,
      forecast_history,
      history: { window_s: config.state.historyS, trades: trades.length,
        forecast_points: Object.values(forecast_history).reduce((a, h) => a + h.length, 0),
        paths: withPaths ? Object.values(forecasts).filter((f) => f.paths).length : 0,
        paths_per_token: withPaths ? config.state.pathsPerToken : 0,
        paths_full_url: '/api/forecast/{token}',
        trades_per_token_cap: config.state.tradesPerToken,
        note: 'Trades and forecast points are oldest first and cover at most window_s chain-seconds, capped per token. A token with no trades in the window simply has none — nothing here is back-filled or interpolated.' },
      positions: trader.snapshotPositions(),
      bankroll: trader.bankroll,
      /* TASK AW / OWNER_RULES 3.29 + 3.28a. THREE DIFFERENT FACTS, REPORTED SEPARATELY and never
       * merged: a rug is a LOSS that moved the bankroll; an exit that could not be priced is a
       * measurement GAP that did not; a refusal at the decision means no position ever existed. */
      exit_accounting: {
        rug_total_losses: trader.rugTotalLosses || 0,
        unpriced_exits: trader.unpricedExits || 0,
        refused_fee_unknown: trader.feeBlocked || 0,
        refused_curve_unknown: trader.curveBlocked || 0,
        note: 'rug_total_losses are VALUED exits booked at a total loss (OWNER_RULES 3.29, the same '
            + 'value task N\'s replay gives a rug). unpriced_exits are exits RECORDED with pnl_usd '
            + 'null because the fee or the curve constants could not be read (3.28a) — the bankroll '
            + 'did not move for those. The two are different facts and are never added together.'
      },
      accuracy: accuracyState,
      // TASK Y — the ONE switch, said out loud on the snapshot every client reads first, so the
      // page never has to infer why there is no probability anywhere and never invents a reason.
      // `withheld: false` is the v2.1 state: the per-token `forecast_withheld` reasons then do
      // the deciding again, on the CURRENT age.
      forecast_display: {
        withheld: config.forecastDisplay.withhold,
        reason: config.forecastDisplay.withhold ? config.forecastDisplay.reason : null,
        label: config.forecastDisplay.withhold ? config.forecastDisplay.label : null,
        training_window_s: config.forecastDisplay.trainingWindowS,
        /* OWNER_RULES 3.8, task AJ. This used to publish "/home/apts/engine/model/v2.json
         * training_window_s" or "env APTS_FORECAST_MAX_AGE_S" to anyone who loaded the page.
         * The PUBLIC answer says what kind of thing decided the range and nothing that names a
         * file, a variable, a model version or a sample count. The exact source is served only
         * to a request carrying a valid X-APTS-Admin header. */
        training_window_source: isAdminReq
          ? config.forecastDisplay.windowSource
          : (config.forecastDisplay.trainingWindowS === null
            ? 'unknown — nothing readable states the range, so nothing is asserted'
            : 'measured: the range comes from the model being served, not from a setting'),
        served_age_bands_s: config.forecastDisplay.bands,
        ...(isAdminReq ? { served_age_bands_source: config.forecastDisplay.bandsSource,
          withhold_source: config.forecastDisplay.withholdSource } : {}),
        evaluated: 'at serve time, on each token\'s current age — never inherited from the age the forecast was produced at',
        grading: 'unchanged: the engine keeps producing forecasts and the trader keeps grading them, so live skill goes on being measured (OWNER_RULES 1.5a). This withholds the display, not the measurement.',
        note: config.forecastDisplay.note
      },
      // what the probability beside every token actually is, and where it was measured
      /* TASK AJ. `training_window_note` asserted "v2 was fitted on pre-gate reference moments —
       * about the first 2 minutes of a token". Under v2.2 every clause of that is false: v2.2 is
       * anchored at the ENGINE FORECAST MOMENT (OWNER_RULES 3.10, the artifact's own `anchor`),
       * not pre-gate, and it is fitted per age band. A hardcoded sentence about the model is a
       * second place the model is described, and it went stale the moment the model changed —
       * so the range is stated from the bands the page is actually being served, and the rest is
       * the invariant that is true of every model. OWNER_RULES 3.8: no version name here. */
      model: {
        version: trader.forecasts.size ? [...trader.forecasts.values()][0].model_version : null,
        training_window_note: 'A probability is published only at the token ages where the model being served has measured, out-of-sample skill'
          + (Array.isArray(config.forecastDisplay.bands) && config.forecastDisplay.bands.length
            ? ': ' + config.forecastDisplay.bands.map(([lo, hi]) => `${lo}\u2013${hi}s`).join(', ')
            : (Number.isFinite(config.forecastDisplay.trainingWindowS) ? `: the first ${config.forecastDisplay.trainingWindowS}s of a token` : ''))
          + '. `outside_training_range` is recomputed at SERVE time from the token\'s current age, so a forecast that was in band when it was produced goes out of band as the token ages; the field is ABSENT when the age is unknown, and absent means unknown.'
      },
      feed: lastFeed.slice(0, 30).map(strip),
      funnel: trader.funnel ? { launched_1h: trader.funnel.launched_1h, pregate_1h: trader.funnel.pregate_1h, forecast_1h: trader.funnel.forecast_1h, traded_1h: trader.funnel.traded_1h, ts: trader.funnel.ts } : null,
      orders: trader.orders.slice(0, 30).map(require('./api/rest').orderView),
      // OWNER_RULES 3.12 — resolved calls only while the withhold is on, each labelled
      // "internal model (not published)". An ungraded call carries `said`.
      calls: require('./api/rest').publicCalls(trader.calls.slice(0, 240)).slice(0, 30),
      agent_stats: trader.agentStats,
      versions: { active: trader.activeVersion ? trader.activeVersion.version : null, tunables: trader.tunables },
      equity: await equity(600)
    };
  }

  /**
   * Equity series for every book. `live` and `naive_shadow` always exist; `rulebooks` is empty
   * until the owner puts a proposal into shadow — the Accuracy page's "Live race" panel shows an
   * honest empty message until then rather than an invented series.
   */
  async function equity(limit, since) {
    const [live, naive] = await Promise.all([
      store.equitySeries('live', since, limit),
      store.equitySeries('naive_shadow', since, limit)
    ]);
    const rbs = [];
    for (const { trader: t, proposal } of rulebooks.values()) {
      rbs.push({
        proposal_id: proposal.id, version: proposal.version, change: proposal.change,
        tunables: t.tunables, started_ts: t.bankroll.started_ts,
        series: await store.equitySeries(t.variant, since, limit)
      });
    }
    return {
      started_ts: trader.bankroll.started_ts,
      live: { label: 'Trader', variant: 'live', bankroll: trader.bankroll, series: live },
      naive_shadow: {
        label: 'Momentum trader', variant: 'naive_shadow',
        bankroll: shadow.bankroll, series: naive,
        match: Object.assign({
          model_entry_decisions: trader.entryIntents,
          model_orders_placed: trader.entriesQueued,
          model_mode: trader.modeInfo().mode
        }, shadow.matchStats()),
        note: 'Ranks on the MOMENTUM-ONLY model (v2 fitted on the momentum feature alone, `forecast.p_momentum`; OWNER_RULES 3.4). Same fees, fill model, block delays, sizing and exit rule as the live book. It is RANK-matched, not threshold-matched: every entry decision the live book makes grants this book exactly one entry, which it spends on its own highest-`p_momentum` candidate at that instant (it is never told which token the live book chose). `gate_p` and `edge_min` do not apply to it — applying the model gate 0.65 produced zero trades. An entry with no candidate inside ' + shadow.matchWindowS + 's is recorded as a gap and never back-filled, so model_entry_decisions == entries + gaps. While the live book is in observe-only the matched count is its decisions, which place no order.'
      },
      rulebooks: rbs,
      rulebooks_available: rbs.length > 0,
      rulebooks_note: rbs.length ? null : 'No rulebook is under shadow evaluation yet. A proposal becomes a racing rulebook when the owner sets it to "shadow"; until then there is no series to show.'
    };
  }

  const router = createRouter({ trader, shadow, rulebooks, equity, store, hub, engine, grader, calibrator, proposals, restLimiter, startedTs, state, forecastRelay, visibilityOf, chainHealth });

  // ---------------------------------------------------------------- engine -> trader -> browser
  const relay = (m) => hub.broadcast(m);
  engine.on('token', (m) => {
    for (const b of books()) b.onToken(m);
    relay(m);
    if (m.status === 'dropped') { forecastRelay.forget(m.token); lastVis.delete(m.token); }
    // A fresh row may already be outside the range, or the global withhold may be on: say so
    // on the same tick rather than waiting up to one sweep for the page to learn it.
    else broadcastVisibility(m.token, visibilityOf(m.token));
  });
  engine.on('trade', (m) => { for (const b of books()) b.onTrade(m); relay(m); });
  engine.on('forecast', (m) => {
    // THE BOOKS ALWAYS SEE IT. Grading, `calls`, the calibration refit and the accuracy panel
    // run on every forecast the engine makes, withheld or not — OWNER_RULES 1.5(a) needs live
    // in-band skill to keep being measured, and a withhold that stopped the measurement would
    // be the wrong fix. What is withheld is the DISPLAY.
    for (const b of books()) b.onForecast(m).catch(onErr);
    // task AA §2 — the calibration map is stamped with the FORECASTER's version, which is only
    // knowable once a forecast has arrived. Refit once, here, rather than waiting up to an hour
    // for the next scheduled one after a restart.
    if (calibrator && !calibrator.stats.forecaster_version && trader.engineModelVersion) {
      calibrator.refit().catch(onErr);
    }
    // THE BROWSER SEES IT ONLY WHEN THE ONE FUNCTION SAYS SO. It used to be relayed untouched.
    const d = visibilityOf(m.token, m);
    if (d.show) { forecastRelay.push(m); return; }
    // Nothing goes out carrying a probability. The token row is told why instead, so the page
    // can print the reason where the percentage was.
    forecastRelay.forget(m.token);
    broadcastVisibility(m.token, d);
  });
  engine.on('feed', (m) => { trader.onFeed(m); lastFeed.unshift(m); if (lastFeed.length > 60) lastFeed.length = 60; relay(m); });
  /* TASK AP — OWNER_RULES 6.17. Held, and relayed to the browser untouched. The page prints
   * `label` when `stale`; it does no arithmetic of its own, so the 30 s threshold and the
   * "data N min behind" wording exist in exactly one place (engine/src/util/freshness.js). */
  engine.on('chain_health', (m) => { chainHealth.onMessage(m, nowS()); relay(m); });
  engine.on('agent_stats', (m) => { trader.onAgentStats(m); relay(m); });
  // C1's engine cannot observe paper trades and sends traded_1h as null. It is the trader's
  // number, so it is filled here on relay; the rest of the message passes through untouched.
  engine.on('funnel', (m) => {
    const filled = Object.assign({}, m, { traded_1h: trader.traded1h() });
    trader.onFunnel(filled);
    relay(filled);
  });
  engine.on('open', (i) => {
    // A reconnect means the engine's list is authoritative again from scratch: anything the
    // trader still holds was listed by an engine that is no longer running, and its `dropped`
    // message can never arrive. Books with an open position keep their token.
    for (const b of books()) b.forgetUnheldTokens();
    log(`engine connected (${i.mode}) ${i.url} — dropped every token the old engine listed`);
  });
  engine.on('close', () => log('engine socket closed — retrying'));

  // trader -> browser
  const traderFeed = (agent, token, sym, text) => {
    const m = { type: 'feed', agent, token, sym, ts: nowS(), block: trader.markets.headBlock, text };
    trader.onFeed(m); lastFeed.unshift(m); if (lastFeed.length > 60) lastFeed.length = 60;
    relay(m);
  };
  trader.on('decision', (d) => traderFeed('trader', d.token, d.sym, d.text));
  trader.on('observed', (d) => traderFeed('trader', d.token, d.sym, d.text));
  // Emitted ONLY when the mode really changes, i.e. when the last of the two conditions falls.
  // A calibration map qualifying while authority is withheld emits nothing and changes nothing.
  trader.on('mode', (m) => {
    log(`MODE: observe-only -> trading — authority granted (${config.trading.env}) AND calibration satisfied (${m.why})`);
    traderFeed('trader', null, null,
      `Both conditions now hold — the owner's ${config.trading.env} switch is on and calibration is ready (${m.why}). ` +
      'Leaving observe-only: paper orders start now.');
    relay(Object.assign({ type: 'mode' }, m));
  });
  trader.on('trader_note', (d) => traderFeed('trader', d.token, d.sym, d.text));
  trader.on('position', (p) => relay(Object.assign({ type: 'position' }, positionView(p))));
  trader.on('order', (o) => relay(Object.assign({ type: 'order' }, require('./api/rest').orderView(o))));
  // OWNER_RULES 3.12 — THE STREAM OBEYS THE SAME RULE AS THE SNAPSHOT. A call is emitted twice:
  // once when it is recorded (ungraded, carrying `said`) and again when `applyGrade` resolves it.
  // While the withhold is on only the second one goes out, so the browser never sees the
  // probability before there is an outcome beside it. `publicCalls` is the same function
  // /api/calls and /api/state use — one rule, three surfaces.
  trader.on('call', (c) => {
    const [view] = require('./api/rest').publicCalls([c]);
    if (view) relay(Object.assign({ type: 'call' }, view));
  });
  trader.on('bankroll', (b) => relay(Object.assign({ type: 'bankroll', mode: trader.modeInfo().mode }, b)));
  shadow.on('error', onErr);
  trader.on('error', onErr);
  // Rank-matched shadow book: one entry per live entry DECISION, spent on the shadow's own
  // top-ranked candidate. The shadow is not told which token the live book picked, and this
  // path can never create a live order — the shadow book is bookkeeping.
  trader.on('entry_intent', (e) => shadow.grantShot(e));
  shadow.on('gap', (g) => log(`shadow gap: an entry granted at ${Math.round(g.granted_ts)} expired unspent after ${g.window_s}s (${g.reason}) — recorded as a gap, not a trade`));
  /* The card is recomputed on a timer AND whenever something is graded. The second path used to
   * be free; against the 3.14 population it is a database aggregation, and grading arrives in
   * bursts. One pass per 10 s at most — the card is a minute-granularity number and nothing
   * downstream of it is time-critical. */
  let lastAccuracyAt = 0, accuracyQueued = false;
  const recomputeAccuracySoon = () => {
    if (accuracyQueued) return;
    const since = Date.now() - lastAccuracyAt;
    if (since >= 10000) { lastAccuracyAt = Date.now(); recomputeAccuracy().catch(onErr); return; }
    accuracyQueued = true;
    setTimeout(() => { accuracyQueued = false; lastAccuracyAt = Date.now(); recomputeAccuracy().catch(onErr); }, 10000 - since).unref?.();
  };
  grader.on('graded', recomputeAccuracySoon);
  servedGrades.on('graded', recomputeAccuracySoon);

  // ---------------------------------------------------------------- periodic
  async function recomputeAccuracy() {
    /* OWNER_RULES 3.22c — the card is about the PUBLISHED ENGINE model, so it is told which one
     * that is rather than inferring it from whatever happens to be in the call log.
     * NOT `config.modelVersion` — that is the TRADER's version ("v1.0-trader"); the engine model
     * is what rides on a live forecast and what `calls.engine_model_version` records. Unknown
     * stays unknown: compute() then reports nothing rather than silently pooling versions again. */
    /* `trader.forecasts` is a PRUNED map, so picking an arbitrary entry blanks the card for the
     * ~75 s after a restart and again any time the watchlist empties — VERIFIED live on the
     * 2026-09-25 deploy: model_version null, n 0, 19,217 excluded, then v2.2/11,794 once forecasts
     * arrived. `trader.engineModelVersion` (trader.js:406) is set from any forecast and PERSISTS,
     * which is the question being asked: which model is being published, not which is in the map. */
    /* Live value first; the newest forecast ON DISK when the process has not seen one yet (a
     * restart), so the card is never blank while the answer is knowable. Both name the same
     * thing — the model the engine is publishing — and neither invents one when it is not. */
    const publishedModel = trader.engineModelVersion || await store.newestForecastVersion();
    /* OWNER_RULES 3.23.2 — THE CARD READS THE 3.14 POPULATION, not the episode-final `calls`.
     * `calls` is the trade log; `served_grades` is the measurement population (one per token per
     * 30 s, minted at serve time, anchored on its own block). They are different questions, and
     * reading the first while calling it the second is what produced 3.22's inversion. The read
     * is filtered to the published model IN THE QUERY so the card's count and its skill come off
     * one population in one period (3.22c). */
    /* Binned IN THE DATABASE (store.servedGradeBuckets): at one day old the population is 68,000
     * rows and growing, and pulling it into this process to bin it in JavaScript cost 1.6 s of
     * read, 0.6 s of compute and 229 MB of heap per pass — on a timer AND on every `graded` event.
     * The measurement must not become the thing that slows the product it measures (3.18.4). */
    const buckets = await store.servedGradeBuckets(publishedModel, accuracy.utcMidnight());
    accuracyState = accuracy.fromBuckets(buckets, publishedModel);
    relay(Object.assign({ type: 'accuracy' }, accuracyState));
  }
  const accTimer = setInterval(() => recomputeAccuracy().catch(onErr), config.grading.accuracyMs);
  // TASK Y §1b — the serve-time gate, on the stream. See sweepVisibility().
  const visTimer = setInterval(() => { try { sweepVisibility(); } catch (e) { onErr(e); } }, config.forecastDisplay.sweepMs);
  const bankTimer = setInterval(() => {
    for (const b of books()) store.saveBankroll(b.bankroll).catch(onErr);
    relay(Object.assign({ type: 'bankroll', mode: trader.modeInfo().mode }, trader.bankroll));
  }, config.persist.bankrollSnapshotMs);
  accTimer.unref?.(); bankTimer.unref?.(); visTimer.unref?.();

  // ---------------------------------------------------------------- start
  await recomputeAccuracy().catch(onErr);
  engine.start();
  grader.start();
  servedGrades.start();          // OWNER_RULES 3.23.3 — grades only what the indexer has observed
  await calibrator.start();
  proposals.onShadow = (p) => startRulebook(p).catch(onErr);
  proposals.onDecided = (p) => stopRulebook(p.id);
  proposals.start();
  // restore any rulebook that was already under shadow evaluation before a restart
  for (const p of await store.listProposals(50)) if (p.status === 'shadow') await startRulebook(p).catch(onErr);

  await new Promise((resolve) => server.listen(config.http.port, config.http.host, resolve));
  log(`apts-trader listening on http://${config.http.host}:${config.http.port} (REST /api, WS /ws)`);
  log(`engine.mode=${config.engine.mode} outcome.mode=${config.outcome.mode} model_version=${config.modelVersion} paper_only=true`);
  // Task O — say the authority state out loud on EVERY start, whichever way it is set, so a
  // restart that was meant to be observe-only can be checked against one log line.
  const mi = trader.modeInfo();
  log(`AUTHORITY: ${config.trading.env}=${config.trading.enabled ? 'ON' : 'OFF (default)'} — ${config.trading.detail}`);
  log(`CALIBRATION: ${mi.conditions.calibration.satisfied ? 'satisfied' : 'not satisfied'} — ${mi.conditions.calibration.detail}`);
  log(`trading mode: ${mi.mode}` +
      (trader.observeOnly ? ` (blocked_by=${mi.blocked_by}) — ${mi.reason} No paper orders will be placed.` : ''));

  async function shutdown(sig) {
    log(`${sig} — shutting down`);
    clearInterval(accTimer); clearInterval(bankTimer); clearInterval(visTimer);
    for (const b of books()) b.stop();
    grader.stop(); calibrator.stop(); proposals.stop(); engine.stop();
    forecastRelay.stop(); hub.close();
    server.close();
    await Promise.allSettled([readonly.close(), apts.close()]);
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { server, hub, trader, shadow, rulebooks, engine, grader, calibrator, proposals, store, state, equity, shutdown };
}

/**
 * Task S §3 — keep `want` of a forecast's paths, stratified by outcome.
 *
 * CONTRACT §2 fixes the displayed paths' outcome mix to within 0.02 of the published
 * probabilities, so a subsample cannot just take the first N: the engine emits its paths
 * grouped T, then S, then O. Each outcome keeps its own share of `want`, rounded, with the
 * remainder given to whichever outcome is furthest below its share — the same rule the engine
 * uses when it draws the 220 in the first place. Rows are copied by reference and never
 * altered, so a kept path is byte-for-byte the engine's.
 *
 * `sampled_from` says how many the engine actually sent, so a client can tell a subsample from
 * a short draw and knows there is a full set to fetch.
 */
function slimPaths(paths, want) {
  if (!paths || !Array.isArray(paths.mult) || typeof paths.outcome !== 'string') return paths;
  const n = paths.mult.length;
  if (!(want > 0) || n <= want) return paths;
  const order = ['T', 'S', 'O'];
  const idx = { T: [], S: [], O: [] };
  for (let i = 0; i < n && i < paths.outcome.length; i++) {
    const c = paths.outcome[i];
    if (idx[c]) idx[c].push(i);
  }
  const share = (k) => idx[k].length / n;
  const take = {};
  let assigned = 0;
  for (const k of order) { take[k] = Math.round(share(k) * want); assigned += take[k]; }
  while (assigned > want) {
    let worst = null, worstErr = -Infinity;
    for (const k of order) { if (!take[k]) continue; const e = take[k] / want - share(k); if (e > worstErr) { worstErr = e; worst = k; } }
    if (worst === null) break;
    take[worst]--; assigned--;
  }
  while (assigned < want) {
    let best = null, bestErr = -Infinity;
    for (const k of order) { if (take[k] >= idx[k].length) continue; const e = share(k) - take[k] / want; if (e > bestErr) { bestErr = e; best = k; } }
    if (best === null) break;
    take[best]++; assigned++;
  }
  const mult = [], outcome = [], t_s = [];
  const hasT = Array.isArray(paths.t_s) && paths.t_s.length === n;
  for (const k of order) {
    const src = idx[k], m = take[k];
    for (let i = 0; i < m; i++) {
      const pick = src[Math.floor((i * src.length) / Math.max(1, m))];
      if (pick === undefined) continue;
      mult.push(paths.mult[pick]); outcome.push(k);
      // task P: each path carries its OWN trade times. Dropping them here would put the
      // subsample back on the shared 15 s grid and invent the curvature between trades.
      if (hasT) t_s.push(paths.t_s[pick]);
    }
  }
  const out = { dt_s: paths.dt_s, mult, outcome: outcome.join(''), sampled_from: n };
  if (hasT) out.t_s = t_s;
  if (paths.source) out.source = paths.source;
  return out;
}

function onErr(e) { console.error('[apts-trader] error:', e && e.stack || e); }
function log(s) { console.log(`[apts-trader ${new Date().toISOString().slice(11, 19)}] ${s}`); }

if (require.main === module) {
  main().catch((e) => { console.error('[apts-trader] fatal:', e); process.exit(1); });
}

module.exports = { main, redacted };
