/**
 * The engine: tail the chain, keep per-token state, gate, run the agents and the v2 model,
 * and emit CONTRACT §2 messages on the internal WebSocket.
 *
 * Tailing: this deployment is NOT a replica set (checked with hello()), so there are no
 * change streams — swaps are polled by block every 250 ms on index block_1_logidx_1, and
 * signals by ts (they carry no top-level block until task A lands).
 *
 * TWO FAULTS ARE FIXED HERE, and they were different faults.
 *
 * 1. SELECTION WAS BY LAUNCH (task M §1). Intake read only `token_deployed` signals, and
 *    `seenTokens` admitted a token at most once EVER — so a token that died could never come
 *    back however actively it later traded, and a token that never launched during the
 *    process's lifetime (WETH, NOSH, HOOD) could never appear at all. Both are gone. Membership
 *    is now: at least one trade in the last 15 s to enter, 60 s with no trade to leave. The
 *    only per-token memory left is a short de-duplication window for the deploy-signal
 *    re-scan, which expires, so it can never become a ban list.
 *
 * 2. THE LIVE TAIL WAS READING ROWS THAT DID NOT HAVE A TOKEN YET. Reproduced on the server:
 *    over the 600 blocks below `ingest_state.rh-ingest.last_block`, 50.0 % of `raw_swaps` rows
 *    carry `token: null` (3,629 rows, 1,815 null) and 100 % of the rows within ~150 blocks of
 *    that tip do — `rh-enrich` fills `token`, `direction` and `quote_usd` later, in bursts.
 *    The old tail walked its block cursor to the ingest tip, matched none of those rows, and
 *    moved past them permanently. That is why SHROOM could take 335 swaps in five minutes and
 *    show a market cap five minutes old. Swaps are now tailed by `enrich_seq`, which is
 *    assigned at enrichment: every swap arrives exactly once, the moment it is usable.
 */
import { CONFIG } from '../config.js';
import { IndexerReader } from './source/indexer.js';
import { QuoteAssets, PoolCache, resolveSwapFromPool } from './source/quotes.js';
import { DerivedSource } from './source/derived.js';
import { ChainReader } from './source/chain.js';
import { Population } from './state/population.js';
import { TokenState, preGate, ZERO } from './state/tokens.js';
import { FateWatch, WATCHLIST_FATES, removalLine } from './state/fate.js';
import { DepthPopulation } from './sim/pool.js';
import { scoutAgent, crewAgent, walletsAgent, flowAgent, classifyWallet } from './agents/index.js';
import { makeForecast, LAYERS } from './forecast.js';
import { Calibration } from './calibration.js';
import { EngineWs } from './ws/server.js';
import { toNum, rawToFloat } from './util/num.js';
import { freshness, guard } from './util/freshness.js';
import { V2Model, computeV2Features, MODEL_PATH } from './model/v2.js';
import { MomentumModel } from './model/momentum.js';
import { HistoryLibrary } from './history/library.js';
import { WalletPrior } from './model/walletprior.js';
/* TASK BG / OWNER_RULES 1.13.2 — the one feature library, and the one deployer resolution. */
import { DeployerResolver } from './features/deployerof.js';
import { ServedFeaturesSink } from './sink/servedfeatures.js';
import { UnavailableCloseSource } from './features/walletasof.js';
import { PriorCache } from './features/deployerprior.js';
import { makeRpc, fetchCreationTx } from './model/creationtx.js';
import { cmpOrder } from './features/ordering.js';

const AGENT_KEYS = ['scout', 'crew', 'wal', 'flow', 'sim'];

export class Engine {
  constructor(opts = {}) {
    this.opts = opts;
    this.reader = null; this.derived = null; this.population = null;
    this.calibration = new Calibration();
    this.chain = opts.chain ?? new ChainReader();
    this.model = opts.model ?? V2Model.load();
    // OWNER_RULES 3.4 — the momentum-only model the shadow book ranks on. Loaded once.
    this.momentum = opts.momentum ?? MomentumModel.load();
    // OWNER_RULES 4.1 — the real-history path library the Shoal draws from. ~7 MB, loaded
    // once at start-up and read-only thereafter. An absent artifact yields an UNAVAILABLE
    // library and an honest empty Shoal, never a simulated stand-in.
    this.history = opts.history ?? HistoryLibrary.load();
    // TASK AH §11 — the block-stamped per-wallet prior record. K1/K2 come from a binary search
    // over it instead of an aggregation per 120 buyers per forecast (p50 310 ms / max 5.2 s,
    // task AA). v2 does not declare the wallet features, so nothing reads this today; v2.2
    // declares two of them, and this is what makes that affordable inside `runDueForecasts`.
    this.walletPrior = opts.walletPrior ?? WalletPrior.load();
    this.depthPop = new DepthPopulation();
    this.ws = opts.ws ?? new EngineWs();
    this.tokens = new Map();          // token -> TokenState  (CURRENTLY TRACKED, never "ever seen")
    this.watch = new Map();           // token -> ts it entered the watch list
    this.cursors = { enrichSeq: null, block: null, ts: null, signalTs: null, preBlock: null };
    // THE LISTING WINDOW (OWNER_RULES 2.2). token -> ts of its `token_deployed` signal, for
    // every signal inside the last CONFIG.LISTING_MAX_AGE_S seconds of chain time. Seeded once
    // at start-up and topped up by `pullDeploys`; entries EXPIRE with the window, so it is a
    // window, never a ban list, and a token that leaves it simply stops being listable.
    // It also de-duplicates the deploy re-scan, which is why `deployDedupe` is gone.
    this.deployTs = new Map();        // token -> signal ts
    this.quotes = opts.quotes ?? new QuoteAssets();
    this.pools = new PoolCache(CONFIG.POOL_CACHE_MAX);
    this._quotesAt = 0;
    // Identity that does not change, cached so a token that leaves and comes back a minute
    // later is cheap to re-admit. Bounded; it is a cache, never a ban list.
    this.identityCache = new Map();   // token -> { ident, sig }
    this._lastDeployPoll = 0;
    this.lastPoints = new Map();      // token -> {scout,crew,wal,flow}
    this.lastP = new Map();           // token -> the latest calibrated p_target (list ordering)
    this.perMin = { scout: { reads: 0 }, crew: { checks: 0 }, wal: { reads: 0 }, flow: { swaps: 0 }, sim: { runs: 0 } };
    this.rateBuckets = new Map();     // agent -> rolling 60 s buckets for agent_stats (task L group E)
    // THE FUNNEL COUNTS DISTINCT TOKENS, NOT RUNS (task AA §3). Each stage is a
    // Map token -> the newest chain second at which that token reached the stage, so the
    // rolling-window count is `how many distinct tokens`, and a token that is forecast 40
    // times in an hour counts once. See emitFunnel() for the window.
    this.funnel = { launched: new Map(), pregate: new Map(), forecast: new Map() };
    this.timings = [];
    this.running = false;
    this.stats = {
      swaps_seen: 0, forecasts: 0, gated: 0, dropped: 0, errors: 0,
      admitted_deploy: 0, admitted_activity: 0, evicted_quiet: 0, evicted_capacity: 0,
      swaps_unenriched_skipped: 0, list_joins: 0, list_leaves: 0, trades_emitted: 0,
      // task S §1a — the pre-enrichment tail
      preenrich_seen: 0, preenrich_resolved: 0, preenrich_unknown: 0, preenrich_dup: 0,
      // task S §1b / OWNER_RULES 2.2 — the 2-hour listing window
      rejected_outside_listing_window: 0, evicted_aged_out: 0,
      // OWNER_RULES 3.1 — the 30-minute forecast window
      forecast_skipped_outside_window: 0,
      // task AA §1 — a declared feature that could not be measured, so no forecast was emitted
      forecast_blocked_missing_feature: 0,
      // OWNER_RULES 6.12 (task AQ) — pool documents read for the fee, and trade lines whose
      // price was REFUSED because the venue's fee is above 10 % or cannot be read.
      pool_lookups: 0, trade_price_refused: 0,
    };
    // why a pre-enrichment row could not be resolved, by reason. Unknown is reported, not filled.
    this.preenrichUnknown = new Map();
    /* TASK AG — the live fate consumer. Built in init(), because it needs the reader; null in a
     * unit test that never calls init(), and `applyFate` does nothing without it rather than
     * inventing an answer. */
    this.fate = opts.fate ?? null;
    // Removals BY FATE are counted separately from `quiet`, `aged_out` and `capacity`: a token
    // that was rugged did not go quiet, and reporting it as quiet would hide the finding.
    this.stats.evicted_fate = 0;
    this.stats.fate_forecast_voided = 0;
  }

  /** The live chain tip, or the replay/backtest clock when one was supplied. */
  async currentTip() {
    return this.opts.tipFn ? this.opts.tipFn() : this.reader.tip();
  }


  async init() {
    this.reader = await IndexerReader.open();
    /* TASK BG / OWNER_RULES 6.6a, 1.13.2 — ONE deployer resolution, shared with the training
     * extraction. Before this the serving path had its own two inline lines (`admitToken`,
     * `hydrate.js`) reading the deploy signal's `probable_deployer` — the MINT transaction's
     * sender — while the training extractors read `tokens.probable_deployer`, a field
     * `resolveDeployer` throws on because it carries no block. Four implementations; BF measured
     * the consequence on the deployer prior and on both LP shares.
     *
     * The node round-trip (6.6a step 1b) is paid ONLY on tokens whose stored `contract_creations`
     * row cannot answer, which is where `deployer` is `0x0` — 85.23% of rows (6.6b). It is the
     * same class of per-token call the engine already makes for `decimals()`/`totalSupply()`. */
    this.deployerResolver = this.opts.deployerResolver ?? new DeployerResolver(this.reader, {
      fetchTx: (hash) => fetchCreationTx(makeRpc(CONFIG.CHAIN_RPC_URL), hash).catch(() => null),
    });
    /* TASK BG / OWNER_RULES 1.13.3 — the engine writes down what it served. A failure to OPEN the
     * sink is counted and reported, never thrown: an unavailable recorder must not stop the engine,
     * and `report().computed` vs `report().written` is what makes the gap visible on the heartbeat
     * instead of silent. `opts.servedFeatures = null` disables it for a replay or a test. */
    if (this.opts.servedFeatures !== null && CONFIG.SERVED_FEATURES) {
      this.servedFeatures = this.opts.servedFeatures ?? new ServedFeaturesSink();
      await this.servedFeatures.open().catch((e) => {
        this.servedFeatures.stats.last_error = `open failed: ${e && e.message ? e.message : e}`;
        this.lastError = e;
      });
    }
    // TASK AG — the DISPLAY fate set (OWNER_RULES 5.12). The pointer file is re-read per pass,
    // so 5.7's atomic switch takes effect without restarting this process.
    if (!this.fate) this.fate = new FateWatch(this.reader);
    this.derived = new DerivedSource(this.reader);
    this.population = new Population(this.reader);
    await this.derived.refresh(true);
    // The quote-asset SET, read at runtime and never hardcoded (OWNER_RULES 6.2). `withPools`
    // runs the independent `pools.distinct('quote_asset')` cross-check once, at start-up.
    await this.quotes.load(this.reader.db, { withPools: true });
    this._quotesAt = Date.now();
    const tip = await this.currentTip();
    // Seed the 2-hour listing window before the first tick, so the very first `refreshList`
    // already knows which tokens were deployed recently enough to be listed at all.
    await this.refreshDeployWindow(tip, { seed: true });
    // A replay must not fit its population priors on data from after its own clock.
    if (this.opts.tipFn) this.population.setAsOf({ block: tip.block, ts: tip.ts });
    this.cursors.block = this.opts.fromBlock ?? tip.block - Math.round(60 * CONFIG.BLOCKS_PER_SECOND);
    this.cursors.ts = this.opts.fromTs ?? tip.ts;
    this.cursors.signalTs = this.opts.fromTs ?? tip.ts - 180;
    // The swap tail starts one minute of flow behind the newest enriched row, so the first
    // membership decision has real trades to look at instead of an empty window.
    if (!this.opts.tipFn) {
      const head = await this.reader.latestEnrichSeq();
      this.cursors.enrichSeq = this.opts.fromSeq ?? (head ? head.seq - CONFIG.TAIL_WARMUP_ROWS : 0);
    }
    await Promise.all([
      this.population.walletDefaults(true),
      this.population.flowDefaults(tip.block, 10, true),
      this.population.deployPriors(true),
      // Seed the depth population from real pre-gate moments so the first forecast of the
      // process already has a measured depth to fall back on.
      this.population.depthSamples(tip.block).then((ds) => { for (const d of ds) this.depthPop.add(d); }),
    ]);
    return tip;
  }

  async start() {
    // CONTRACT v1.1 §2b — the trader sends its calibration map on this socket.
    this.ws.onMessage = (msg) => this.onTraderMessage(msg);
    await this.ws.start();
    this.running = true;
    this.loopTimer = setInterval(() => this.tick().catch((e) => { this.stats.errors++; this.lastError = e; }), CONFIG.POLL_MS);
    this.statsTimer = setInterval(() => this.emitAgentStats(), CONFIG.AGENT_STATS_MS);
    this.funnelTimer = setInterval(() => this.emitFunnel(), CONFIG.AGENT_STATS_MS);
    this.slowTimer = setInterval(() => this.slowRefresh().catch(() => {}), 5 * 60e3);
  }

  /** Inbound on the internal WS. Only `calibration` is defined in the contract (v1.1 §2b). */
  onTraderMessage(msg) {
    if (!msg || msg.type !== 'calibration') return;
    const r = this.calibration.accept(msg, CONFIG.MODEL_VERSION);
    this.stats.calibration_msgs = (this.stats.calibration_msgs || 0) + 1;
    const text = r.accepted
      ? `Calibration: ${r.reason}. Forecasts now use: ${this.calibration.describe()}.`
      : `Calibration message rejected: ${r.reason}. Forecasts keep using: ${this.calibration.describe()}.`;
    this.ws.broadcast({
      type: 'feed', v: 1, agent: 'sim', token: '-', sym: null,
      ts: Math.floor(Date.now() / 1000), block: this.cursors.block, text,
    });
  }

  async stop() {
    this.running = false;
    clearInterval(this.loopTimer); clearInterval(this.statsTimer);
    clearInterval(this.funnelTimer); clearInterval(this.slowTimer);
    await this.ws.close();
    await this.calibration.close();
  }

  async slowRefresh() {
    const tip = await this.currentTip();
    await this.derived.refresh();
    await this.quotes.load(this.reader.db, { withPools: true }).catch(() => {});
    await this.population.flowDefaults(tip.block, 10, true);
    await this.population.walletDefaults();
    for (const d of await this.population.depthSamples(tip.block)) this.depthPop.add(d);
  }

  // ------------------------------------------------------------------ tick
  async tick() {
    if (this._inTick) return;
    this._inTick = true;
    try {
      this.stats.ticks = (this.stats.ticks || 0) + 1;
      const tip = await this.currentTip();
      if (!Number.isFinite(tip.block)) return;
      if (this.opts.tipFn) this.population.asOf = { block: tip.block, ts: tip.ts };
      await this.refreshQuotes();
      await this.pullDeploys(tip);
      await this.pullSwaps(tip);
      await this.refreshWalletPrior(tip);
      await this.refreshLiquidity(tip);
      await this.runDueForecasts(tip);
      /* TASK AG — fate before eviction and before the list is rebuilt, so a token that has been
       * rugged leaves in the SAME tick it is found in, carrying its reason, rather than sitting
       * on the list until the 60 s quiet rule happens to collect it. */
      await this.applyFate(tip);
      this.evict(tip);
      this.refreshList();
    } finally { this._inTick = false; }
  }

  /** The registry's `last_answer` moves; the set itself is re-checked against pools on slowRefresh. */
  async refreshQuotes() {
    if (Date.now() - this._quotesAt < CONFIG.QUOTE_REFRESH_MS) return;
    this._quotesAt = Date.now();
    await this.quotes.load(this.reader.db).catch((e) => { this.stats.errors++; this.lastError = e; });
  }

  // ------------------------------------------------------- the listing window (OWNER_RULES 2.2)
  /**
   * Keep `deployTs` covering the last CONFIG.LISTING_MAX_AGE_S seconds of chain time.
   *
   * At start-up (`seed`) the whole window is read in one query; afterwards `pullDeploys`'
   * sliding re-scan tops it up, which is the same read that already ran. Entries older than the
   * window are deleted, so a token ages OUT of listability exactly when its signal does.
   */
  async refreshDeployWindow(tip, { seed = false } = {}) {
    const cut = tip.ts - CONFIG.LISTING_MAX_AGE_S;
    if (seed) {
      const rows = await this.reader.deploySignalsSince(cut, tip.ts);
      for (const r of rows) {
        const ts = toNum(r.ts);
        if (r.token && ts !== null) {
          this.deployTs.set(r.token, ts);
          // …and seed the funnel from the same read (task AA §3). Without this the launch count
          // starts at zero after every restart and takes a full hour to become true, which is
          // exactly the shape of the `152 vs 686` reading: `emitFunnel` trims to one hour, so
          // seeding the whole 2-hour window here costs nothing and makes the first minute honest.
          this.funnel.launched.set(r.token, ts);
        }
      }
    }
    for (const [t, ts] of this.deployTs) if (ts <= cut) this.deployTs.delete(t);
    return this.deployTs.size;
  }

  /**
   * Age of a token's `token_deployed` signal, in chain seconds, or **null when unknown**.
   * Unknown is never treated as fresh: `listable` and the forecast gate both require a number.
   */
  deployAge(st, nowTs) {
    const ts = st.deploy_signal_ts ?? this.deployTs.get(st.token) ?? null;
    if (ts === null || nowTs === null || !Number.isFinite(nowTs)) return null;
    return nowTs - ts;
  }

  /**
   * OWNER_RULES 2.2: listed only with a `token_deployed` signal inside the last 2 hours.
   * The hype rule (15 s in / 60 s out) is the OTHER half and lives in `pullSwaps` and `evict`;
   * both must hold. A token with no deploy signal at all — WETH, USDG, the tokenized stocks —
   * is excluded here BY DEFINITION, with no classifier anywhere (OWNER_RULES 2.3).
   */
  listable(st, nowTs) {
    const age = this.deployAge(st, nowTs);
    return age !== null && age >= 0 && age <= CONFIG.LISTING_MAX_AGE_S;
  }

  /**
   * OWNER_RULES 3.1/3.15.3 — the NARROWER forecast window, now PER BAND. Never conflated with
   * `listable`.
   *
   * WAS: `age <= CONFIG.FORECAST_MAX_AGE_S`, a single maximum out of the environment, pinned
   * live at 120 s. OWNER_RULES 3.15.3 replaced that: "the gate becomes per-band ... not a
   * single maximum", and 3.15.4 puts the band set in the MODEL ARTIFACT and nowhere else.
   * So the gate now asks the loaded artifact, and there is no band list, no maximum and no
   * default in this file. `V2Model.producedBands` explains why production is the artifact's
   * CALIBRATED range rather than its SERVED subset (OWNER_RULES 3.13d, 3.5, 3.15.2).
   *
   * `producesAge` returns null for an unknown age and null is NOT yes — a token whose deploy
   * time we cannot read gets no forecast, exactly as before.
   *
   * WITH NO MODEL LOADED THERE IS NO GATE TO ASK, so nothing is forecast. Fail closed.
   */
  forecastable(st, nowTs) {
    const age = this.deployAge(st, nowTs);
    if (age === null || !(age >= 0)) return false;
    if (!this.model) return false;
    return this.model.producesAge(age) === true;
  }

  /** The chain clock the list runs on: the newest second the tail has actually reached. */
  get tailTs() { return this.cursors.ts; }

  // ------------------------------------------------------------------ intake
  /**
   * New launches → tracked tokens.
   *
   * Deploy signals are RE-SCANNED over a sliding window rather than consumed with a moving
   * cursor: the indexer's `updated_ts` runs ahead of the newest token_deployed signal, so a
   * cursor pinned to the tip silently skips launches. The re-scan is made idempotent by
   * `deployDedupe`, whose entries EXPIRE with the window — unlike the old `seenTokens`, which
   * was permanent and made activity-based intake impossible.
   */
  async pullDeploys(tip) {
    const now = Date.now();
    if (now - this._lastDeployPoll < CONFIG.SIGNAL_POLL_MS) return;
    this._lastDeployPoll = now;
    const from = (this.opts.fromTs && !this.cursors.signalTs)
      ? this.opts.fromTs
      : tip.ts - CONFIG.SIGNAL_RESCAN_S;
    const rows = await this.reader.signalsSince(from, tip.ts, ['token_deployed']);
    this.cursors.signalTs = tip.ts;
    // expire the LISTING window; `deployTs` also de-duplicates this re-scan
    await this.refreshDeployWindow(tip);
    for (const sig of rows) {
      const token = sig.token;
      if (!token) continue;
      const known = this.deployTs.has(token);
      const sigTs = toNum(sig.ts) ?? tip.ts;
      this.deployTs.set(token, sigTs);
      // FUNNEL STAGE 1 IS THE SIGNAL, NOT THE ADMISSION (task AA §3). It used to be pushed only
      // when `admitToken` returned a state, so every token the engine declined to track — the
      // ones already in `deployTs` from the start-up seed, the ones the tracking cap turned
      // away, the ones whose identity read threw — was a launch that never happened as far as
      // the page was concerned. VERIFIED consequence: `launched_1h 152` against 686 real
      // `token_deployed` signals in the same hour. The launch count is now the signal count.
      this.funnel.launched.set(token, sigTs);
      if (this.tokens.has(token)) continue;
      if (known) continue;
      const st = await this.admitToken(token, tip, { sig, by: 'deploy' }).catch((e) => { this.stats.errors++; this.lastError = e; return null; });
      if (st) {
        this.stats.admitted_deploy++;
        this.perMin.scout.reads++;
      }
    }
  }

  /**
   * Admit ONE token to the tracked set, from whichever door it arrived at.
   *
   * Everything here is read: identity from `tokens`, the deploy signal from `signals`,
   * and **`decimals()` and `totalSupply()` from the chain by `eth_call`** (task M §6). The
   * mint amount is only a labelled fallback when the node will not answer — it is not the
   * same quantity (Agrippa's real totalSupply() is 100,000,000,000), so it never passes
   * silently for one.
   */
  async admitToken(token, tip, { sig = null, by = 'activity' } = {}) {
    if (typeof token !== 'string' || !token || token === ZERO) return null;
    if (this.tokens.has(token)) return this.tokens.get(token);
    // OWNER_RULES 2.2, checked BEFORE any identity, chain or backfill read: a token with no
    // `token_deployed` signal in the last 2 hours can never be listed, so tracking it would
    // spend an eth_call and a backfill on a row that can never appear. `deployTs` holds the
    // whole window, so this costs nothing and never touches the database.
    const sigTs = sig ? toNum(sig.ts) : (this.deployTs.get(token) ?? null);
    if (sigTs === null || tip.ts - sigTs > CONFIG.LISTING_MAX_AGE_S || tip.ts - sigTs < 0) {
      this.stats.rejected_outside_listing_window++;
      return null;
    }
    if (this.tokens.size >= CONFIG.MAX_TRACKED_TOKENS) this.evictOldestTrade(1, tip);
    const st = new TokenState(token);
    st.deploy_signal_ts = sigTs;
    st.deploy_signal_checked = true;
    st.admitted_by = by;
    st.admitted_ms = Date.now();

    let cached = this.identityCache.get(token);
    if (!cached) {
      cached = { ident: await this.reader.tokenIdentity(token), sig: null };
      this.identityCache.set(token, cached);
      if (this.identityCache.size > 5000) this.identityCache.delete(this.identityCache.keys().next().value);
    }
    const ident = cached.ident;
    if (ident) {
      st.name = ident.name ?? null;
      st.sym = ident.symbol ?? null;
      if (toNum(ident.decimals) !== null) { st.decimals = toNum(ident.decimals); st.decimals_source = 'tokens'; }
      st.curve_contract = ident.curve_contract ?? null;
      st.bytecode_hash = ident.bytecode_hash ?? null;
      st.deploy_block = toNum(ident.first_seen_block);
      st.deploy_ts = toNum(ident.first_seen_ts);
    }

    // The deploy signal carries the deployer, the creation kind and the bytecode history that
    // Scout reads. An activity-admitted token has one too, somewhere in its past — read it.
    const asOf = { block: tip.block, ts: tip.ts };
    const sg = sig || cached.sig || await this.reader.deploySignal(token, asOf).catch(() => null);
    if (sg) {
      cached.sig = sg;
      const snap = sg.state_snapshot || {};
      const dep = snap.deploy || {};
      st.deploy_signal = sg;
      st.deploy_signal_ts = toNum(sg.ts) ?? st.deploy_signal_ts;
      st.deploy_ts = toNum(sg.ts) ?? st.deploy_ts;
      st.deploy_block = toNum(dep.creation?.mint_block) ?? st.deploy_block;
      st.creation_kind = dep.creation_kind ?? null;
      st.bytecode_hash = st.bytecode_hash ?? (dep.bytecode?.hash ?? null);
      st.bytecode_siblings = toNum(dep.bytecode?.history?.siblings);
      st.sym = st.sym ?? snap.token?.symbol ?? null;
      st._mint_amount_raw = dep.creation?.mint_amount_raw ?? null;
    }

    /* TASK BG / OWNER_RULES 6.6a — THE SHARED RESOLUTION, and it happens BEFORE any swap is
     * folded, because `deployer_buy_share` is a prefix sum and a prefix started late is a wrong
     * number that looks right (`features/fold.js`). */
    st.deployer_resolution = await this.deployerResolver.resolve(token, asOf);
    st.deployer = st.deployer_resolution.address;
    st.deployer_source = st.deployer_resolution.source;
    st.fold.setDeployer(st.deployer);
    st.lpFold.setDeployer(st.deployer).setCurve(st.curve_contract);

    await this.readSupply(st);
    st.last_ts = st.last_ts ?? st.deploy_ts;
    st.last_block = st.last_block ?? st.deploy_block;
    this.tokens.set(token, st);
    // The deploy signal is written AFTER the launch (measured lag up to ~40 s), and an
    // activity-admitted token has a whole history behind it. Either way the swaps that already
    // happened are behind the block cursor: backfill them or the gate sees nothing.
    await this.backfillSwaps(st, tip).catch(() => { this.stats.errors++; });
    return st;
  }

  /**
   * `decimals()` and `totalSupply()` from the node, cached (task M §6). Called at intake and
   * again whenever a mint or burn transfer has been seen for the token.
   */
  async readSupply(st, { force = false } = {}) {
    const facts = await this.chain.tokenFacts(st.token, { force }).catch(() => null);
    if (facts && facts.decimals !== null) { st.decimals = facts.decimals; st.decimals_source = 'eth_call'; }
    if (facts && facts.supply !== null) {
      st.supply = facts.supply;
      st.supply_raw = facts.supply_raw;
      st.supply_source = 'eth_call';
    } else if (st.supply === null && st._mint_amount_raw && st.decimals !== null) {
      // Labelled fallback ONLY. The mint amount is not totalSupply(); it matched on the
      // launchpad tokens that were checked and did not on Agrippa.
      st.supply = rawToFloat(st._mint_amount_raw, st.decimals);
      st.supply_raw = String(st._mint_amount_raw);
      st.supply_source = 'mint_amount_raw';
    }
    st.supply_dirty = false;
    if (st.price_usd > 0) st.mcap_usd = st.supply !== null ? st.price_usd * st.supply : null;
    return st.supply;
  }

  /**
   * Fill in the swaps a token already had, from its deploy (or from the activity window when
   * the deploy is long past) up to the block the live tail has already consumed.
   */
  async backfillSwaps(st, tip) {
    const upTo = this.cursors.block ?? tip.block;
    if (!(upTo > 0)) return 0;
    const asOf = { block: upTo, ts: tip.ts };
    // A fresh launch is backfilled from its deploy; an old, actively traded token is backfilled
    // over a bounded recent window — reading its whole life would be an unbounded query and the
    // v2 features only look back 594 blocks anyway.
    /* TASK BG / OWNER_RULES 1.13.2 — BACKFILL FROM THE DEPLOY SECOND FOR **EVERY** TOKEN, NOT ONLY
     * A FRESH ONE.
     *
     * This line used to read `fresh ? st.deploy_ts - 1 : tip.ts - 240`. The comment above it said
     * reading an old token's whole life "would be an unbounded query and the v2 features only look
     * back 594 blocks anyway" — and **the second half of that is false**: `n_swaps`, `n_buyers` and
     * `deployer_buy_share` count from GENESIS. So on an activity-admitted token those three were a
     * count over 240 seconds live and a count over the token's whole life in training, under one
     * name, and nothing said so. MEASURED on the dry run: **3,337 of 11,182 moments (29.85%)** on
     * **38 of 304 tokens** — and after this change they are numbers on both sides instead of
     * unknown on one.
     *
     * AND THE READ IS NOT UNBOUNDED. Rule 2.2 refuses any token whose `token_deployed` signal is
     * more than 2 hours old, so "the whole life" of an admissible token is at most two hours of
     * swaps. MEASURED, `analysis/bg/probe-backfill.mjs`, over the same 304 tokens, reading each
     * one's full life at a 25,000-row limit:
     *
     *     swaps  p50 20   p90 262  p99 2,804  max 9,365
     *     ms     p50 1    p90 11   p99 121    max 277
     *     truncated at the limit: 0 of 304 | no deploy second: 0 of 304
     *
     * 277 ms once per admitted token, at ~15 admissions a minute, against an `eth_call` batch this
     * function already waits for. I measured before changing it because the last read I changed on
     * this path turned a per-token index lookup into a whole-collection reverse scan
     * (`indexer.js tokenSwaps`).
     *
     * A token with NO deploy second keeps the bounded window and does NOT claim genesis — unknown
     * stays unknown rather than being backed into (6.7a). */
    const fresh = st.deploy_ts !== null;
    const sinceTs = fresh ? st.deploy_ts - 1 : tip.ts - 240;
    const LIMIT = 25000;
    const rows = await this.reader.tokenSwaps(st.token, asOf, { sinceTs, limit: LIMIT + 1 });
    const truncated = rows.length > LIMIT;
    if (truncated) rows.length = LIMIT;
    /* `tokenSwaps` returns NEWEST FIRST so a binding limit keeps the rows nearest the reference
     * point. They are folded ASCENDING, because `TokenState.buyers` records a wallet's FIRST buy
     * by first arrival and would otherwise record its LAST one — which `gateBuyers` and the
     * pre-gate read. The fold itself does not care (it inserts in order either way); the rest of
     * the engine does. */
    rows.sort(cmpOrder);
    // OWNER_RULES 6.12 — the backfill prices a token too, so it needs the same fee evidence the
    // live tail needs. Without this the FIRST price a token ever gets would be ungated.
    await this.ensurePools(rows);
    for (const d of rows) {
      if (d.token_decimals === null || d.token_decimals === undefined) d.token_decimals = st.decimals;
      st.applySwap(d, this.poolFor(d));
    }
    /* TASK BG / OWNER_RULES 1.13.2 — DECLARE WHAT THE FOLD IS COMPLETE FOR, and nothing more.
     *
     * This is the divergence nobody had named. A fresh launch is backfilled from its deploy
     * second, so the fold holds the token's whole life and a count from genesis is a real count.
     * An ACTIVITY-admitted token is backfilled from `tip.ts - 240` only — so `n_buyers`,
     * `n_swaps` and `dep_buy_share` were a count from genesis in TRAINING and a count over 240 s
     * LIVE, under one name. They are now UNKNOWN on such a token rather than a smaller number
     * that reads like a measurement (6.7a).
     *
     * `ts` and `block` are both monotone on this chain, so every row at or above the LOWEST
     * returned block also satisfies the `ts` filter and is therefore in the result: the lowest
     * returned block is exactly where completeness begins. A TRUNCATED read claims nothing,
     * because it leaves a hole and a completeness claim over a hole is the one thing the field
     * exists to prevent.
     */
    const minBlock = rows.length ? Math.min(...rows.map((d) => toNum(d.block)).filter((b) => b !== null)) : null;
    st.fold.claimComplete(fresh ? (st.deploy_block ?? minBlock) : minBlock,
      { genesis: fresh, complete: !truncated });
    if (truncated) this.stats.backfill_truncated = (this.stats.backfill_truncated || 0) + 1;
    this.stats.backfilled = (this.stats.backfilled || 0) + rows.length;
    if (rows.length) await this.considerGate(st, { block: st.last_block, ts: st.last_ts }).catch(() => { this.stats.errors++; });
    return rows.length;
  }

  /**
   * THE LIVE SWAP TAIL, by `enrich_seq`.
   *
   * Every enriched swap is folded into its token's state — which is what keeps a listed
   * token's price and market cap current — and the swaps of LISTED tokens become `trade`
   * messages. A token that is not listed is still tracked and still updated; it just does not
   * spend the browser's bandwidth. See `refreshList` for what "listed" means.
   */
  async pullSwaps(tip) {
    // A REPLAY drives its own clock and must not read past it, so it keeps the block tail —
    // historical rows are all enriched already, which is exactly why the block tail looked
    // correct in the backtest while it was losing half the live rows.
    let rows;
    if (this.opts.tipFn) {
      const from = this.cursors.block;
      const to = Math.min(tip.block, from + 4000);
      if (!(to > from)) return;
      rows = await this.reader.swapsInBlocks(from, to);
      this.cursors.block = to;
    } else {
      rows = await this.reader.swapsSinceSeq(this.cursors.enrichSeq, CONFIG.TAIL_BATCH_MAX);
      if (rows.length) this.cursors.enrichSeq = toNum(rows[rows.length - 1].enrich_seq);
      // task S §1a — the rows rh-enrich has not reached yet, resolved from their pool. These
      // are AHEAD of the enrich_seq tail by the enricher's lag (measured: 184 blocks / 19 s),
      // which is exactly the age the market cap used to carry.
      const pre = await this.pullPreEnriched(tip);
      if (pre.length) {
        rows = rows.concat(pre);
        rows.sort((a, b) => (toNum(a.block) - toNum(b.block)) || (toNum(a.log_index) - toNum(b.log_index)));
      }
    }
    if (!rows.length) return;
    this.stats.swaps_seen += rows.length;
    this.perMin.flow.swaps += rows.length;

    // OWNER_RULES 6.12 — every swap's pool, before anything is priced from it. One batched read
    // per tick; the cache means a hot pool is read once, not once per swap.
    await this.ensurePools(rows);

    // the newest chain second this batch carries: the clock the membership rule runs on
    let headTs = this.cursors.ts ?? tip.ts;
    let headBlock = this.cursors.block ?? tip.block;
    for (const d of rows) {
      const t = toNum(d.ts); const b = toNum(d.block);
      if (t !== null && t > headTs) headTs = t;
      if (b !== null && b > headBlock) headBlock = b;
    }
    this.cursors.ts = headTs; this.cursors.block = headBlock;

    // TASK AH §11 — a position can only close, or re-open, when its wallet trades, so the
    // wallets in this batch are exactly the ones whose prior record may have moved. It is taken
    // over EVERY row, not only the rows of tracked tokens: a buyer of a token we do not follow
    // still closes positions, and it may be a buyer of one we do follow a minute later.
    // Until `refreshWalletPrior` reaches them the record REFUSES for them — unknown, never the
    // stale number.
    if (this.walletPrior.available) {
      const traded = [];
      for (const d of rows) if (d.attributed_wallet) traded.push(d.attributed_wallet);
      this.walletPrior.noteTrades(traded, headBlock);
      this.walletPrior.setObservedTo(headBlock);
    }

    const touched = new Set();
    const mine = [];
    const fresh = new Map();            // untracked token -> newest swap ts in this batch
    for (const d of rows) {
      if (!d.token) { this.stats.swaps_unenriched_skipped++; continue; }
      // the native asset shows up in `token` on some rows; it is not a token to watch
      if (d.token === ZERO) continue;
      const st = this.tokens.get(d.token);
      if (st) { mine.push({ d, st }); touched.add(st); continue; }
      const t = toNum(d.ts);
      if (t === null || headTs - t > CONFIG.ENTER_WINDOW_S) continue;   // outside the entry window
      const prev = fresh.get(d.token);
      if (prev === undefined || t > prev) fresh.set(d.token, t);
    }

    // ---- ENTRY: at least one trade in the last ENTER_WINDOW_S seconds (task M §2).
    // Newest first, so the tokens trading right now get in first when the budget binds.
    const ready = [...fresh.entries()].sort((a, b) => b[1] - a[1]).slice(0, CONFIG.MAX_ADMITS_PER_TICK);
    for (const [token] of ready) {
      const st = await this.admitToken(token, { block: headBlock, ts: headTs }, { by: 'activity' })
        .catch((e) => { this.stats.errors++; this.lastError = e; return null; });
      if (st) this.stats.admitted_activity++;
    }

    if (!mine.length) return;

    const wallets = [...new Set(mine.map(({ d }) => d.attributed_wallet).filter(Boolean))];
    const asOf = { block: headBlock, ts: headTs };
    const scores = await this.reader.walletScores(wallets, asOf);
    this.perMin.wal.reads++;

    for (const { d, st } of mine) {
      const s = st.applySwap(d, this.poolFor(d));
      // null = this exact swap was already folded in, which now happens for real: it was
      // resolved from its pool before enrichment and has come round again on the enrich tail.
      if (s === null) { this.stats.preenrich_dup++; continue; }
      // Only a LISTED token spends the browser's bandwidth. The state above is updated for
      // every tracked token either way, so a token that is listed is never stale.
      if (!this.watch.has(st.token)) continue;
      const w = s.wallet;
      // v1.1: the price and market cap AT this trade, so the UI can place the ring exactly and
      // repaint the row. Null when this swap was not priced, or when totalSupply() could not be
      // read — an honest null, never the last value that happened to be around.
      /* OWNER_RULES 6.12 (task AQ) — `s.price_usable` and not `s.priced`. A swap on a pool
       * charging 81–99 %, or on a pool whose fee we cannot read, carries a real `quote_usd` and
       * a real price and must still not put a number on the page: it is not a price anyone
       * could transact at. The trade line is still broadcast — the trade happened — with
       * `price_usd` and `mcap_usd` explicitly null, which the browser prints as "—". */
      const price_usd = s.price_usable && s.price > 0 ? s.price : null;
      const mcap_usd = price_usd !== null && st.supply !== null ? price_usd * st.supply : null;
      if (s.priced && s.price > 0 && !s.price_usable) this.stats.trade_price_refused++;
      this.stats.trades_emitted++;
      this.ws.broadcast({
        type: 'trade', v: 1, token: st.token, sym: st.sym, block: s.block, ts: s.ts,
        side: s.side, usd: s.usd, wallet: w,
        wallet_class: classifyWallet(w, scores.get(w), st.crew_ids.size > 0 && Boolean(st.crew_wallets && st.crew_wallets.has(w))),
        tx: s.tx, price_usd, mcap_usd,
      });
    }

    this.refreshList();
    for (const st of this.listCandidates(touched)) {
      await this.considerGate(st, asOf).catch(() => { this.stats.errors++; });
    }
  }

  /**
   * Make sure every pool named by `rows` is in the cache, in one batched read.
   *
   * TASK AQ / OWNER_RULES 6.12. This used to run for the PRE-ENRICHMENT tail only, because the
   * pool was needed there to work out which side was the token. Now every swap needs its pool,
   * because the pool's `fee` decides whether the swap may set a price at all — and a pool that
   * was never looked up is UNKNOWN, which `pricingVerdict` refuses. So the same batched read
   * covers the enriched tail, the pre-enrichment tail and the per-token backfill.
   *
   * A pool id with no document is cached as `null` — "looked up, absent" — so the same missing
   * pool is not re-queried on every tick, and `PoolCache.get` keeps `null` (absent) distinct
   * from `undefined` (never looked up). `pools` is identity-only (BOUNDS.pools), so the read is
   * not a look-ahead: a pool's sides and its fee are fixed when it is created.
   */
  async ensurePools(rows) {
    const need = this.pools.missing([...new Set(rows.map((r) => r.pool).filter(Boolean))]);
    if (!need.length) return 0;
    const docs = await this.reader.poolsByIds(need);
    const got = new Map(docs.map((d) => [d._id, d]));
    for (const id of need) this.pools.set(id, got.get(id) ?? null);
    this.stats.pool_lookups = (this.stats.pool_lookups || 0) + need.length;
    return need.length;
  }

  /** The `pools` document for a swap row: `null` when it has no pool id at all. */
  poolFor(row) { return row && row.pool ? this.pools.get(row.pool) : null; }

  /**
   * THE PRE-ENRICHMENT TAIL (task S §1a). Read the `token: null` rows by block and resolve each
   * one from its pool, instead of waiting for `rh-enrich` to fill it in.
   *
   * Nothing here is guessed. The token side comes from the runtime quote-asset SET, the amounts
   * and the direction come from the row's own `amount0_raw`/`amount1_raw` signs, and the dollar
   * value comes from the same `quote_registry` feed the enricher prices with. Where NEITHER
   * side of the pool is a known quote asset — or where BOTH are — the token is **unknown**, the
   * row is skipped, and the reason is counted (`preenrichUnknown`) rather than filled in.
   *
   * Double counting is impossible: the same row arrives again later on the `enrich_seq` tail and
   * `TokenState.applySwap` drops it by `_id`.
   */
  async pullPreEnriched(tip) {
    if (!CONFIG.PREENRICH_TAIL || this.opts.tipFn) return [];
    const from = this.cursors.preBlock ?? (this.cursors.block ?? tip.block) ;
    const to = Math.min(tip.block, from + CONFIG.PREENRICH_MAX_BLOCKS);
    if (!(to > from)) return [];
    const raw = await this.reader.preEnrichedSwaps(from, to, CONFIG.PREENRICH_BATCH_MAX);
    this.cursors.preBlock = to;
    if (!raw.length) return [];
    this.stats.preenrich_seen += raw.length;

    await this.ensurePools(raw);

    const out = [];
    for (const r of raw) {
      const res = resolveSwapFromPool(r, r.pool ? this.pools.get(r.pool) : null, this.quotes);
      if (!res.ok) {
        this.stats.preenrich_unknown++;
        this.preenrichUnknown.set(res.why, (this.preenrichUnknown.get(res.why) || 0) + 1);
        continue;
      }
      this.stats.preenrich_resolved++;
      out.push(res.row);
    }
    return out;
  }

  /** A gate costs two indexed reads, so it runs for the listed tokens only. */
  listCandidates(touched) {
    return [...touched].filter((st) => this.watch.has(st.token));
  }

  get minuteBlocks() { return Math.round(60 * CONFIG.BLOCKS_PER_SECOND); }

  // ------------------------------------------------------------------ gate
  /**
   * Apply the gate once a token has enough of a picture, and emit `token`.
   * Throttled: at 80 actively traded tokens and four ticks a second, an unthrottled gate would
   * be several hundred funder and holder queries per second.
   */
  async considerGate(st, asOf) {
    if (st.deploy_ts === null || st.last_ts === null) return;
    const now = Date.now();
    if (now - st._gateAt < CONFIG.GATE_MIN_INTERVAL_MS) return;

    const age = st.last_ts - st.deploy_ts;
    if (st.buyers.size < CONFIG.PREGATE_MIN_BUYERS && age < CONFIG.PREGATE_WINDOW_S) return;
    if (st.gate.checked_block === st.last_block) return;
    st._gateAt = now;

    const buyers = [...st.buyers.keys()];
    const funders = await this.reader.fundersOf(buyers, asOf);
    this.perMin.crew.checks++;
    await this.hydrateHolders(st, asOf);
    const wasPassed = st.gate.passed;
    const gate = preGate(st, { funders, nowTs: asOf.ts });
    // `status` belongs to the LIST, not to the gate (task M §2): a token the owner can see
    // trading must not read as `dropped` because it failed a launch-quality check two minutes
    // into its life. preGate still records its verdict in st.gate for the evidence lines.
    st.status = this.watch.has(st.token) ? 'watch' : 'dropped';
    if (gate.passed) {
      this.stats.gated++;
      if (!wasPassed) {
        this.funnel.pregate.set(st.token, asOf.ts);
        const how = gate.buyers_kind === 'first_window'
          ? `${gate.fresh_buyers} buyers in the first ${CONFIG.PREGATE_WINDOW_S}s`
          : `${gate.fresh_buyers} distinct buyers and ${st.tradesInBlocks(this.minuteBlocks)} swaps in the last minute`;
        this.emitFeed('sim', st, `${st.sym || st.token.slice(0, 8)} passed the gate: ${how}, priced, no wash cluster.`);
      }
    } else if (age > CONFIG.PREGATE_WINDOW_S) {
      this.stats.dropped++;
    }
    /* TASK AM — `st.last_ts`, not `asOf.ts`. This was the ONE call site of four that broadcast a
     * `ts` from a different instant than `age_s` (which is anchored at `last_ts`), so the pair a
     * consumer subtracts to get the deploy second disagreed with itself by the token's quiet gap.
     * `deploy_ts` is now on the message and is what decides anything, but the pair is made
     * self-consistent as well: a field that is only right by luck is a field that will be wrong. */
    this.ws.broadcast(st.toMessage(st.last_ts));
  }

  /** Net balances and holder count from raw_transfers of THIS token (index asset_1_ts_-1). */
  async hydrateHolders(st, asOf, minIntervalMs = 5000) {
    const now = Date.now();
    if (st._holdersAt && now - st._holdersAt < minIntervalMs) return;
    st._holdersAt = now;
    const since = st.deploy_ts !== null ? st.deploy_ts - 1 : asOf.ts - 600;
    const docs = await this.reader.tokenTransfers(st.token, asOf, { sinceTs: since, limit: 8000 });
    st.balances.clear();
    st.applyTransfers(docs);
    // a mint or a burn changed totalSupply(): go back to the node rather than keep a stale read
    if (st.supply_dirty) await this.readSupply(st, { force: true }).catch(() => {});
  }

  /**
   * THE LIST — what `/api/state` carries, what gets a forecast, and whose trades are forwarded.
   *
   * MEMBERSHIP is task M §2's rule and nothing else: a token is in while it has traded inside
   * the last QUIET_EVICT_S = 60 seconds (`evict` removes it the moment it has not), and it
   * gets in on a single trade inside the last ENTER_WINDOW_S = 15 seconds, at any age. The
   * pre-gate is NOT a condition of membership any more — it is evidence, and it is reported
   * as evidence. A token the owner can see trading has to be on the list.
   *
   * THE CAP is the one place the bandwidth trade-off lives. With the 15-second entry rule
   * 250-360 distinct tokens qualify in any minute (measured on three live windows) and they
   * carry ~4,400 swaps/min between them; streaming all of that to every browser is not a watch
   * list. The cap keeps the **most actively trading** tokens — measured: the top 25 tokens
   * carry 1,728-2,096 swaps/min, about 65-77 % of all chain flow, at roughly 30 messages a
   * second. So the list is never full of quiet tokens while an active one waits outside, and
   * **when the cap binds it is the token with the oldest last trade that goes, never an
   * active one** (§1). Knob: APTS_MAX_WATCHED.
   *
   * ORDER on the page is a different question and belongs to the page: held first, then
   * calibrated `p` descending, ties by trades in the last minute (§3). The trader publishes
   * `held`, `p` and `trades_60s` on every /api/state row for exactly that.
   */
  refreshList() {
    const now = this.tailTs;
    const ranked = [];
    for (const [token, st] of this.tokens) {
      // OWNER_RULES 2.2 — BOTH conditions. The hype rule got it this far; the 2-hour deploy
      // window is the other half, and an unknown deploy age is not listable.
      if (!this.listable(st, now)) continue;
      ranked.push({ token, st, n: st.tradesInBlocks(this.minuteBlocks), last: st.last_ts ?? -Infinity });
    }
    // most trades in the last minute first; a tie goes to the more recent trade
    ranked.sort((a, b) => (b.n - a.n) || (b.last - a.last));
    const keep = new Set(ranked.slice(0, CONFIG.MAX_WATCHED_TOKENS).map((r) => r.token));

    for (const token of [...this.watch.keys()]) {
      if (keep.has(token)) continue;
      const st = this.tokens.get(token);
      this.watch.delete(token);
      this.stats.list_leaves++;
      if (st) { st.status = 'dropped'; this.ws.broadcast(st.toMessage(st.last_ts)); }
    }
    for (const token of keep) {
      const st = this.tokens.get(token);
      if (!st) continue;
      if (this.watch.has(token)) { st.status = 'watch'; continue; }
      this.watch.set(token, Date.now());
      st.watch_since_ms = Date.now();
      st.status = 'watch';
      this.stats.list_joins++;
      this.ws.broadcast(st.toMessage(st.last_ts));
    }
  }

  /**
   * A forecast runs for the LISTED tokens only — and only inside the model's validated range.
   *
   * OWNER_RULES 3.1/3.15.3: the forecast gate is NARROWER than the listing window (2 hours) and
   * must not be conflated with it. It is PER BAND and it is READ FROM THE ARTIFACT
   * (`forecastable()` -> `V2Model.producesAge`); there is no maximum and no band list in this
   * file (3.15.4). For v2 the artifact declares `training_window_s: 120`, i.e. about two
   * MINUTES, which is the same number `APTS_FORECAST_MAX_AGE_S=120` pinned live, so removing
   * the environment gate did not move v2. (This comment said "30 minutes" until 2026-09-23.
   * That was the engine's shipped 1800 s default, never a measured range, and it is what live
   * skill of -0.12 to -0.14 was measured against.) A listed token outside the gate keeps its live
   * market cap and its trades and gets **no probability at all** — so no `forecast` message is
   * emitted for it, rather than a stale or greyed-out one. The reason is said once, on the feed,
   * so the absence is explained rather than silent.
   *
   * THIS GATE IS PRODUCTION-TIME ONLY, AND THAT IS NOT SUFFICIENT (task Y §1b). It is checked
   * once, here, when the forecast is made, and nothing re-evaluates it afterwards: a forecast
   * computed legitimately at 52 s kept being SERVED, carrying `outside_training_range: false`,
   * long after the token passed 120 s. Whether a probability may be SHOWN is decided at serve
   * time, on the token's current age, by trader/src/forecastvisibility.js — the one function
   * /api/state, /api/token, /api/forecast/:token and the stream all ask.
   */
  async runDueForecasts(tip) {
    const now = Date.now();
    const chainNow = this.tailTs;
    for (const token of [...this.watch.keys()]) {
      const st = this.tokens.get(token);
      if (!st) { this.watch.delete(token); continue; }
      if (!this.forecastable(st, chainNow)) {
        st._lpWait = null;            // a held moment dies with the age gate, not after it
        this.stats.forecast_skipped_outside_window++;
        if (!st._otrNoted) {
          st._otrNoted = true;
          const age = this.deployAge(st, chainNow);
          const maxAge = this.model ? this.model.maxProducedAgeS : null;
          this.emitFeed('sim', st, `No forecast for ${st.sym || st.token.slice(0, 8)}: outside training range`
            + (age === null ? ' (deploy time unknown).'
              : ` — deployed ${Math.round(age)}s ago, and ${maxAge === null ? 'the model declares no age it is fitted on' : `the model is fitted out to ${maxAge}s`}. Market cap and trades stay live.`));
        }
        continue;
      }
      if (!st.dirty && !st._lpWait) continue;
      if (now - st.last_forecast_ms < CONFIG.FORECAST_MIN_INTERVAL_MS) continue;
      const asOf = this.lpFoldGate(st, now);
      if (asOf === null) continue;                 // still waiting — the tick does NOT block
      if (asOf === false) {                        // 3 s elapsed: NO FORECAST, and it is counted
        st.last_forecast_ms = now;
        st.dirty = false;
        continue;
      }
      st.last_forecast_ms = now;
      st.dirty = false;
      await this.forecastToken(st, asOf).catch((e) => { this.stats.errors++; this.lastError = e; });
    }
  }

  /**
   * OWNER_RULES 3.15.2 — the LP fold gate. **THE FIX THIS TASK EXISTS FOR.**
   *
   * The owner's words: *"a forecast at block `b` is produced only once `liquidity_events` has
   * folded to at least block `b`, waiting up to 3 s. If it has not caught up by then, NO
   * FORECAST is produced."*
   *
   * WHY IT IS NEEDED (task AI §5.7, reproduced by task AK on the LIVE engine):
   * `liquidity_events` is written by `rh-analytics-liquidity`, whose frontier trails
   * `rh-ingest`; the fold bound is `frontier − 1` because only blocks strictly below a frontier
   * are complete. A forecast fires BECAUSE the token just traded and is anchored on that trade,
   * so its reference block sits above the fold bound almost every time and
   * `TokenState.lpSharesAsOf` correctly refuses. Live, that made `lp_*_share` measurable on
   * 14.2 % of forecasts against 67.1 % in training — the model served was not the model fitted.
   *
   * WHAT THIS DOES, AND WHAT IT DELIBERATELY DOES NOT DO.
   * - It is a **DEADLINE, never a sleep.** There is no `await` on a timer anywhere: a token
   *   whose fold has not arrived is left pending and the loop moves straight to the next token.
   *   The tick is not blocked for anybody (task file §1, first bullet).
   * - **The reference block is FROZEN** at the moment the forecast became due, because that is
   *   what "a forecast at block `b`" means. The token may well trade again during the wait;
   *   those newer trades must not leak into a forecast that is about `b`. Every feature is
   *   therefore computed strictly as of `b` — see `computeV2Features`, which now takes the
   *   reference block for the flow features, the deployer buy share and the age, not just for
   *   the four task-AI features. With `b === st.last_block` that bounding is a no-op, which is
   *   why it changes nothing about the forecasts that do not wait (proved in
   *   test/lp-fold-wait.test.js).
   *
   * Returns `{ block, ts }` to forecast at, `null` to keep waiting, `false` for NO FORECAST.
   */
  lpFoldGate(st, now) {
    // The gate exists only for an artifact that actually declares the LP features. v2 does not,
    // so v2 behaves exactly as it did before this code existed.
    if (!this.model || !this.modelDeclares('lp_deployer_share')) {
      // TASK AM (OWNER_RULES 3.17.5) — `wait_ms` is on EVERY return, including this one. A
      // forecast that never waited waited 0 ms, and 0 is a measurement; absent would be unknown.
      return { block: st.last_block, ts: st.last_ts, wait_ms: 0 };
    }
    if (!st._lpWait) {
      st._lpWait = { ref: st.last_block, ts: st.last_ts, until: now + CONFIG.LP_FOLD_WAIT_MS, counted: false };
    }
    const w = st._lpWait;
    const folded = st.lpFold.to_block;
    const arrived = !Number.isFinite(w.ref) || (folded !== null && folded >= w.ref);
    if (!arrived && !w.counted) { w.counted = true; this.stats.lp_wait_started = (this.stats.lp_wait_started || 0) + 1; }
    // THE DEADLINE IS AUTHORITATIVE, and it is checked BEFORE the fold. 3.15.2 says "waiting up
    // to 3 s. If it has not caught up by THEN, NO FORECAST" — so once the 3 s is spent the
    // answer is no, even if a late tick finds the fold has since arrived. The engine cannot know
    // whether the fold arrived at 2.9 s or at 5.7 s, and guessing in its own favour is the shape
    // of error this whole task exists to remove. `expired_but_folded` counts exactly what the
    // strict reading costs, so the lead can see the price of it rather than infer it. Measured
    // on a shadow engine: ticks are seconds apart under the per-tick LP read, so this is not a
    // rare case.
    if (now >= w.until && w.counted) {
      const late = arrived ? (this.stats.lp_wait_expired_but_folded = (this.stats.lp_wait_expired_but_folded || 0) + 1) : 0;
      this.stats.lp_wait_timeout = (this.stats.lp_wait_timeout || 0) + 1;
      st._lpWait = null;
      this.emitFeed('sim', st, `No forecast for ${st.sym || st.token.slice(0, 8)}: liquidity_events had not folded to block ${w.ref} within ${CONFIG.LP_FOLD_WAIT_MS} ms`
        + `${folded === null ? ' (nothing folded yet)' : ` (folded to ${folded}, ${Math.max(0, w.ref - folded)} blocks short${late ? '; it arrived after the deadline' : ''})`}`
        + '. A missing forecast is an honest answer; one built on a silently absent feature is not.');
      return false;
    }
    if (!arrived) { this.stats.lp_wait_ticks = (this.stats.lp_wait_ticks || 0) + 1; return null; }
    /* TASK AM — OWNER_RULES 3.17.5: "EVERY forecast records its wait time, and task N's replay
     * CHARGES THE TRADER THAT DELAY." So the wait is not merely counted into a histogram here,
     * it travels with the forecast: `wait_ms` -> `ctx.asOf.wait_ms` -> the `forecast` message's
     * `lp_fold_wait_ms` and `available_ts` -> `apts.forecasts`. A forecast that took 4 s to
     * produce was not available 4 s earlier, and a replay that buys at `ts` is buying at a price
     * nobody could have acted on. */
    let waited = 0;
    if (w.counted) {
      this.stats.lp_wait_satisfied = (this.stats.lp_wait_satisfied || 0) + 1;
      waited = CONFIG.LP_FOLD_WAIT_MS - (w.until - now);
      (this._lpWaitMs || (this._lpWaitMs = [])).push(waited);
      if (this._lpWaitMs.length > 2000) this._lpWaitMs.shift();
    } else {
      this.stats.lp_wait_not_needed = (this.stats.lp_wait_not_needed || 0) + 1;
    }
    st._lpWait = null;
    return { block: w.ref, ts: w.ts, wait_ms: Math.max(0, Math.round(waited)) };
  }

  /** How long the LP fold gate actually waited, in ms, over the forecasts that waited. */
  lpWaitReport() {
    const a = this._lpWaitMs || [];
    const s = [...a].sort((x, y) => x - y);
    const q = (p) => (s.length ? +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(0) : null);
    return {
      started: this.stats.lp_wait_started || 0,
      satisfied: this.stats.lp_wait_satisfied || 0,
      timeout: this.stats.lp_wait_timeout || 0,
      // of those timeouts, the ones where the fold HAD arrived by the time a tick looked:
      // the price of reading "waiting up to 3 s" strictly rather than in the engine's favour.
      expired_but_folded: this.stats.lp_wait_expired_but_folded || 0,
      not_needed: this.stats.lp_wait_not_needed || 0,
      pending_now: this.pendingLpWaits(),
      waited_ms: s.length ? { n: s.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), max: +s[s.length - 1].toFixed(0) } : null,
    };
  }

  /**
   * OWNER_RULES 6.12 (task AQ) — WHERE THE PRICE ON THE PAGE CAME FROM, for the LIVE list.
   *
   * The four rows are the same four the defect was measured in, so before and after are
   * directly comparable:
   *   fee_le_10  — priced from a pool with a KNOWN fee <= 100000 (10 %)
   *   fee_gt_10  — priced from a pool with a KNOWN fee above it. **This must be 0.** It is the
   *                number the rule exists to drive to zero, and it is reported rather than
   *                asserted so a regression shows up in the heartbeat instead of in a review.
   *   curve      — priced from a curve swap (`raw_swaps.venue === 'curve'`; OWNER_RULES 6.9
   *                puts the launchpad curve outside `pools` entirely, so it has no fee to read)
   *   unknown    — NO price and NO market cap, because no usable swap has been seen. `why`
   *                breaks that down by refusal reason (6.7a: the gap is named, not filled).
   *
   * `last_priced_class` records the bucket the newest priced swap fell in whether or not it was
   * used, so `would_have_priced_from` is what the old, feeless code would have put on the page
   * for exactly these tokens.
   */
  pricingReport() {
    const tally = (tokens) => {
      const now = { fee_le_10: 0, fee_gt_10: 0, curve: 0, unknown: 0 };
      const then = { fee_le_10: 0, fee_gt_10: 0, curve: 0, unknown: 0, no_priced_swap: 0 };
      const why = {};
      let n = 0, mcapShown = 0;
      for (const st of tokens) {
        if (!st) continue;
        n++;
        if (st.price_usd !== null && st.price_usd > 0) {
          if (st.price_source === 'curve') now.curve++;
          else if (st.price_source === 'pool_fee_le_10') now.fee_le_10++;
          else now.unknown++;           // unreachable: a price with no source is a defect
          if (st.mcap_usd !== null) mcapShown++;
        } else {
          now.unknown++;
          for (const [w, c] of st.price_refused_why) why[w] = (why[w] || 0) + c;
        }
        const k = st.last_priced_class;
        if (k === 'curve') then.curve++;
        else if (k === 'fee_le_10') then.fee_le_10++;
        else if (k === 'fee_gt_10') then.fee_gt_10++;
        else if (k === 'unknown') then.unknown++;
        else then.no_priced_swap++;
      }
      return { n, priced_from: now, would_have_priced_from: then, refused_why: why, mcap_shown: mcapShown };
    };
    const listed = [];
    for (const token of this.watch.keys()) { const st = this.tokens.get(token); if (st) listed.push(st); }
    return {
      // what the page shows: the watchlist
      listed: tally(listed),
      // the whole population the engine holds state for — the same shape of population the
      // defect was measured over, so the before/after table is not comparing two different sets
      tracked: tally(this.tokens.values()),
      trade_price_refused: this.stats.trade_price_refused || 0,
      pool_lookups: this.stats.pool_lookups || 0,
    };
  }

  pendingLpWaits() {
    let n = 0;
    for (const t of this.watch.keys()) { const st = this.tokens.get(t); if (st && st._lpWait) n++; }
    return n;
  }

  // ------------------------------------------------------------------ v2 evidence
  /** The four v2 feature values for one token, as of one point in the chain. */
  /**
   * Timing and coverage of the feature computation, published on the heartbeat.  (task AI)
   *
   * v2 computed four values from data already in memory. v2.2 computes eleven, two of them from
   * AH's wallet record and two from the LP prefix sums, and the task's budget is **p99 < 50 ms
   * total**. A budget nobody measures is a hope, so it is measured here, on the live path, and
   * the numbers appear beside the lag decomposition on every heartbeat. `coverage` counts how
   * often each feature was MEASURED rather than imputed — the thing that decides whether the
   * model being served is the model that was fitted.
   */
  featureTimingReport() {
    const a = this._featMs || [];
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    const q = (p) => +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2);
    return { n: s.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), max: +s[s.length - 1].toFixed(2),
      coverage: this._featCov || {} };
  }

  async v2Features(st, asOf) {
    const t0 = process.hrtime.bigint();
    const out = await computeV2Features(st, {
      reader: this.reader, derived: this.derived,
      collection: CONFIG.COLL.token_outcomes, model: this.model,
      /* TASK BG / OWNER_RULES 1.13.2 — `walletPrior` IS NO LONGER PASSED, and that is deliberate.
       * The block-stamped record is built from `wallet_positions` and REFRESHED from it, so it
       * inherits the mutability BF measured: one wallet's prior closed count read 76, then 75,
       * then 74 at a FIXED reference block, because the rule reads `status`, a current-state
       * field. Two runs of the same code 13 minutes apart disagreed on 282 of 5,631 vectors and
       * the ONLY fields that moved were these two.
       * `closeSource` is the replacement. Until an append-only block-stamped close log exists it
       * REFUSES, and both wallet features are UNKNOWN on both sides — which is agreement under
       * the parity rule and an honest unknown under 6.7a. `features/walletasof.js` carries the
       * measured cost of building the log (13.3 s for ONE busy wallet) and proposes it. */
      closeSource: this.closeSource || (this.closeSource = new UnavailableCloseSource()),
      /* Shared per-deployer cache. Without it the prior costs two reads PER FORECAST, the second a
       * `$in` over up to 2,000 token ids, which does not fit task AI's p99 < 50 ms feature budget on
       * a prolific deployer. It is correctness-neutral: the as-of filters are re-applied in memory
       * and an entry is never used for a moment ABOVE the block it was read at. */
      priorCache: this.priorCache || (this.priorCache = new PriorCache()),
    }, asOf);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    (this._featMs || (this._featMs = [])).push(ms);
    if (this._featMs.length > 4000) this._featMs.shift();
    const cov = this._featCov || (this._featCov = {});
    for (const f of this.model.features) {
      const v = out.values[f.id];
      const c = cov[f.id] || (cov[f.id] = { measured: 0, imputed: 0 });
      if (v === null || v === undefined || !Number.isFinite(v)) c.imputed++; else c.measured++;
    }
    return out;
  }

  /** Run the four agents and the v2 model for one token, as of one point in the chain. */
  async forecastToken(st, asOf) {
    await this.hydrateHolders(st, asOf);
    st.fitDepth(this.depthPop);
    const ctx = {
      reader: this.reader, derived: this.derived, population: this.population,
      asOf, calibration: this.calibration, depthPop: this.depthPop,
      model: this.model,
      momentum: this.momentum,
      history: this.history,
      walletPrior: this.walletPrior,
      pop: {
        wallet: await this.population.walletDefaults(),
        flow: await this.population.flowDefaults(asOf.block),
        priors: await this.population.deployPriors(),
      },
    };
    ctx.v2 = await this.v2Features(st, asOf);
    const ev = {
      scout: await scoutAgent(st, ctx),
      crew: await crewAgent(st, ctx),
      wal: await walletsAgent(st, ctx),
      flow: await flowAgent(st, ctx),
    };
    this.perMin.scout.reads++; this.perMin.crew.checks++; this.perMin.wal.reads++;

    const out = makeForecast(st, ev, ctx);
    /* TASK BG / OWNER_RULES 1.13.3 — PERSIST THE EXACT VECTOR THAT WAS SERVED, FOR EVERY MOMENT,
     * INCLUDING THE BLOCKED ONES. A blocked moment is the most informative kind for an audit — it
     * says which input was unknown and why — and it is exactly the kind that has no row in
     * `apts.forecasts`, so a record keyed off the forecast alone would be blind to it.
     * Written BEFORE the early return so a blocked moment cannot slip past. Fail-open and counted:
     * see `src/sink/servedfeatures.js` for why a recorder must not be able to break what it
     * records. */
    if (this.servedFeatures && ctx.v2 && ctx.v2.vector) {
      this.servedFeatures.record({
        token: st.token, sym: st.sym,
        ref: ctx.v2.vector.ref,
        values: ctx.v2.vector.values,
        served: ctx.v2.values,
        diag: ctx.v2.vector.diag,
        model_version: this.model.version,
        artifact_path: MODEL_PATH,
        forecast_id: out.blocked ? null : (out.message ? out.message.id : null),
        p_raw: out.blocked ? null : (out.message ? out.message.p_raw : null),
        blocked: out.blocked || null,
        lp_fold_wait_ms: out.blocked ? null : (out.message ? out.message.lp_fold_wait_ms : null),
      });
    }
    if (out.blocked) {
      // task AA §1 — a declared feature that could not be measured lands here, and NOTHING is
      // broadcast: the page gets a feed line saying which feature is missing, and no number.
      if (out.missing_features && out.missing_features.length) this.stats.forecast_blocked_missing_feature++;
      this.emitFeed('sim', st, `No forecast for ${st.sym || st.token.slice(0, 8)}: ${out.blocked}.`);
      return null;
    }
    this.stats.forecasts++;
    this.perMin.sim.runs += out.timing.runs;
    this.timings.push(out.timing.total_ms);
    if (this.timings.length > 400) this.timings.shift();
    this.funnel.forecast.set(st.token, asOf.ts);
    this.ws.broadcast(out.message);

    // feed: only when an agent's points move by ≥0.02, or something happened
    const prev = this.lastPoints.get(st.token);
    for (const k of LAYERS) {
      const p = out.message.points[k];
      const changed = !prev || Math.abs(p - (prev[k] ?? 0)) >= CONFIG.FEED_POINT_DELTA;
      if (changed) this.emitFeed(k, st, ev[k].line, p);
    }
    // OWNER_RULES 3.3 — the invariant, watched live rather than trusted. This is the
    // UNROUNDED residue; the published fields carry up to 5e-5 more from 4-decimal rounding.
    if (out.meta && Number.isFinite(out.meta.invariant_err)) {
      this.invariantMaxErr = Math.max(this.invariantMaxErr || 0, out.meta.invariant_err);
    }
    this.lastPoints.set(st.token, out.message.points);
    this.lastP.set(st.token, out.message.p_target);
    return out;
  }

  emitFeed(agent, st, text, points) {
    const msg = { type: 'feed', v: 1, agent, token: st.token, sym: st.sym, ts: st.last_ts, block: st.last_block, text };
    if (points !== undefined) msg.points = points;
    this.ws.broadcast(msg);
  }

  /**
   * `agent_stats` — what each agent did in the LAST MINUTE (task L group E).
   *
   * REPRODUCED before it was changed (vantage: on the server, listening on
   * ws://127.0.0.1:7811 for 22 s): five consecutive emissions read
   *   scout 24  / crew 192 / wal 24  / flow 0    / sim 48,000
   *   scout 144 / crew 144 / wal 144 / flow 0    / sim 288,000
   *   scout 132 / crew 120 / wal 120 / flow 0    / sim 240,000
   *   scout 0   / crew 168 / wal 12  / flow 2640 / sim 0
   *   scout 108 / crew 168 / wal 108 / flow 0    / sim 216,000
   * while the same socket carried 1,724 `trade` messages in 60 s. So Flow was not
   * idle: it was reading thousands of swaps a minute and reporting 0 in four samples
   * out of five.
   *
   * The cause is the measurement, not the agents. Each counter was a 5-second
   * accumulator multiplied by 12 and then ZEROED, so every emission published one
   * 5-second sample dressed up as a per-minute rate. The swap tail arrives in bursts
   * (`pullSwaps` returns early when the enriched tail has nothing new), and the
   * forecast loop blocks the event loop for seconds at a time, so which counter is
   * non-zero in any one sample is close to arbitrary — and the screen only ever shows
   * the newest sample.
   *
   * It now reports a real rolling window: the counters are still drained every
   * AGENT_STATS_MS, but into a ring of buckets covering the last 60 s, and what goes
   * on the wire is the SUM over that window, scaled by how much of the minute the
   * buckets actually cover. The label on screen says "last minute" and now it is one.
   * In the first minute after a start the window is short and the figure is scaled up
   * from what it covers. How much was covered is kept on `this.rateWindowS` and is NOT
   * published: CONTRACT section 2 fixes the fields on an `agent_stats` message, and
   * test/contract-schema.test.js rejects anything outside them. See "Contract requests"
   * in status/L-owner-audit.md.
   */
  emitAgentStats(atMs) {
    // `atMs` exists only so test/agent-stats.test.js can drive a minute of ticks without
    // sleeping a minute. Production always passes nothing and uses the wall clock.
    const nowMs = Number.isFinite(atMs) ? atMs : Date.now();
    const ts = Math.floor(nowMs / 1000);
    const WINDOW_MS = 60000;
    if (!this.rateBuckets) this.rateBuckets = new Map();
    for (const a of AGENT_KEYS) {
      const src = this.perMin[a];
      const counts = {};
      for (const [k, v] of Object.entries(src)) { counts[k] = v; src[k] = 0; }
      let buckets = this.rateBuckets.get(a);
      if (!buckets) { buckets = []; this.rateBuckets.set(a, buckets); }
      const from = buckets.length ? buckets[buckets.length - 1].to : nowMs - CONFIG.AGENT_STATS_MS;
      buckets.push({ from, to: nowMs, counts });
      while (buckets.length > 1 && buckets[0].to <= nowMs - WINDOW_MS) buckets.shift();
      const coveredMs = Math.max(1, nowMs - Math.max(buckets[0].from, nowMs - WINDOW_MS));
      const scale = WINDOW_MS / coveredMs;
      const per_min = {};
      for (const k of Object.keys(counts)) {
        let sum = 0;
        for (const b of buckets) sum += b.counts[k] || 0;
        per_min[k] = Math.round(sum * scale);
      }
      // CONTRACT section 2 fixes `agent_stats` at `agent, per_min, ts`, and
      // test/contract-schema.test.js fails any field outside it — correctly, since a client
      // cannot be asked to read a field the contract does not name. `coveredMs` therefore
      // stays internal and is not published; a request to add `window_s` is in
      // status/L-owner-audit.md under "Contract requests", for the lead to decide.
      this.ws.broadcast({ type: 'agent_stats', v: 1, agent: a, per_min, ts });
      this.rateWindowS = Math.round(coveredMs / 1000);
    }
  }

  /**
   * THE FUNNEL — DISTINCT TOKENS, IN ONE HOUR OF CHAIN TIME.  (task AA §3)
   *
   * WHAT IT COUNTS. Each stage is a Map `token -> the newest chain second at which that token
   * reached the stage`, so each `_1h` field is **how many distinct tokens** reached that stage
   * inside the window. It used to be three arrays of timestamps, one entry PER EVENT, so
   * `forecast_1h` counted forecast RUNS: VERIFIED by the lead at `forecast_1h 394` against
   * `pregate_1h 42`, a ratio no set of distinct tokens can produce, because a token cannot be
   * forecast without having passed the pre-gate. A token forecast forty times now counts once.
   *
   * WHAT THE WINDOW IS. 3,600 seconds of **chain** time, ending at the newest second the tail
   * has actually reached (`tailTs`) — the same clock every value in these maps is stamped with.
   * It was `Date.now()` compared against chain seconds, which silently shortened the window by
   * the indexer's lag; the fields are named `_1h` and the window is now exactly an hour.
   * `ts` stays wall-clock because CONTRACT §2 fixes the funnel's fields and
   * test/contract-schema.test.js rejects anything outside them — there is nowhere to publish
   * `window_s`, so it is stated here and in status/AA-install-v21.md instead.
   */
  emitFunnel() {
    const ts = Math.floor(Date.now() / 1000);
    const chainNow = Number.isFinite(this.tailTs) ? this.tailTs : ts;
    const cut = chainNow - 3600;
    for (const k of Object.keys(this.funnel)) {
      for (const [token, t] of this.funnel[k]) if (!(t >= cut)) this.funnel[k].delete(token);
    }
    this.ws.broadcast({
      type: 'funnel', v: 1,
      launched_1h: this.funnel.launched.size,
      pregate_1h: this.funnel.pregate.size,
      forecast_1h: this.funnel.forecast.size,
      // v1.1: the engine does not place paper trades and cannot observe them, so it reports an
      // honest null rather than a plausible-looking count. See "Contract requests" in status.
      traded_1h: this.traded_1h ?? null,
      ts,
    });
  }

  // ------------------------------------------------------------------ eviction
  /**
   * THE FIVE-MINUTE RULE (task M §2), plus the tracked-set capacity valve.
   *
   * A token with no trade in QUIET_EVICT_S = 60 seconds of chain time leaves the tracked set,
   * the list and — because the `dropped` message is what the trader prunes on — `/api/state`,
   * so no forecast is shown for it any more. This is the ONLY membership rule: it REPLACES the
   * 15-minute age rule (which kept dead tokens for a quarter of an hour), the earlier
   * five-minute rule and task H-A's 90-second quiet rule. It is NOT task J's fate `stale` =
   * 30 minutes: different purpose, different threshold, deliberately not merged.
   */
  evict(tip) {
    // the clock is the newest chain second the TAIL has actually reached, not the ingest tip:
    // the tail runs behind enrichment, and judging "no trade in 60 s" against a clock the tail
    // has not caught up to would evict tokens for the indexer's lag rather than for silence.
    const now = this.cursors.ts ?? tip.ts;
    for (const [token, st] of this.tokens) {
      // OWNER_RULES 2.2 — the listing window is a moving edge, so a token crosses OUT of it
      // while it is being tracked. It leaves then, however actively it is trading.
      if (!this.listable(st, now)) { this.release(token, st, 'aged_out'); continue; }
      const last = st.last_ts !== null ? st.last_ts : st.deploy_ts;
      if (last === null) continue;
      if (now - last > CONFIG.QUIET_EVICT_S) this.release(token, st, 'quiet');
    }
    if (this.tokens.size > CONFIG.MAX_TRACKED_TOKENS) {
      this.evictOldestTrade(this.tokens.size - CONFIG.MAX_TRACKED_TOKENS, tip);
    }
  }

  // ------------------------------------------------------------------ fate (task AG)
  /**
   * WHAT FATE DOES TO THE WATCHLIST.   (task AG; OWNER_RULES 5.6, 2.1, 2.9)
   *
   *   rugged / dev_dump / insider_dump  -> removed at once, and the forecast is VOIDED
   *   dumped                            -> removed at once, with its own label
   *   anything else                     -> nothing. `lp_trim` and `dev_large_sell` are findings,
   *                                        not grounds for removal; `stale`/`stillborn` are
   *                                        rung-0 and reversible and belong to the 60 s hype
   *                                        rule (2.1), which is a different threshold for a
   *                                        different purpose (5.5).
   *
   * WHAT "VOID THE FORECAST" MEANS HERE. The engine does not suppress probabilities — task Y
   * put that in ONE function, `trader/src/forecastvisibility.js`, and a second place to
   * suppress a forecast is exactly what that function exists to prevent. So the engine does the
   * one thing it owns: it removes the token and SAYS WHY, on the `token` message, and the
   * trader's one function turns that into a refusal on every public surface.
   *
   * THE TWO RACES ARE BOTH NORMAL, and neither is an error:
   *   - a token can be evicted by the 60 s quiet rule BEFORE its fate lands. The fate then
   *     arrives for a token this engine is not tracking, `this.tokens.get()` returns nothing,
   *     and nothing happens. The token is already gone; there is nothing to remove and no
   *     second removal line to write.
   *   - a fate can land for a token that is tracked but was never listed. It is removed from
   *     the tracked set all the same, and the "What changed" line is written only when the
   *     reader could actually have seen the token (it was on the watchlist) — a line about a
   *     row nobody was shown is noise, not news.
   *
   * A HELD TOKEN IS NOT EXEMPTED HERE, BECAUSE THE ENGINE CANNOT SEE POSITIONS (2.9). The
   * engine has no book; `Trader.onToken` already keeps any token it is financially committed to
   * when the engine drops it, and the immediate-exit-attempt half of 2.9 is implemented there,
   * where the position is. The engine's `dropped` message is an input to that decision, not the
   * decision.
   */
  async applyFate(tip) {
    /* The throttle runs on the REPLAY clock when there is one, and on the wall clock otherwise.
     * A backtest that replays an hour in ten seconds must still apply fate as often, relative to
     * the chain, as the live engine does — or the thing measured stops behaving like the thing
     * served (OWNER_RULES 3.10). */
    const clockMs = this.opts.tipFn && Number.isFinite(tip.ts) ? tip.ts * 1000 : Date.now();
    if (!this.fate || !this.fate.due(clockMs)) return;
    const tokens = [...this.tokens.keys()];
    if (!tokens.length) return;
    const asOf = { block: tip.block, ts: tip.ts };
    const found = await this.fate.scan(tokens, asOf, clockMs);
    for (const [token, f] of found) {
      const st = this.tokens.get(token);
      if (!st) continue;                       // evicted between the query and its answer
      const rule = WATCHLIST_FATES.get(f.state);
      if (!rule) continue;                     // never act on a state this table does not name
      const wasListed = this.watch.has(token);
      /* The fate is attached BEFORE the release, so the `dropped` message carries it. That is
       * what puts the label on the token in the Recent tab: the page keeps the last `token`
       * message it saw, and for a removed token that message is this one. */
      st.fate = f;
      if (wasListed) {
        // OWNER_RULES 3.21's shape, reused: the line carries the reason AND the evidence link,
        // so the claim can be checked rather than trusted.
        this.emitFeed('scout', st, removalLine(st.sym, token, f));
      }
      if (rule.voids) this.stats.fate_forecast_voided++;
      this.release(token, st, 'fate');
    }
  }

  /** Drop the n tokens with the oldest last trade. Never an active one. */
  evictOldestTrade(n, _tip) {
    if (n <= 0) return;
    const rank = [...this.tokens.entries()]
      .map(([token, st]) => ({ token, st, last: st.last_ts !== null ? st.last_ts : -Infinity }))
      .sort((a, b) => a.last - b.last);
    for (let i = 0; i < Math.min(n, rank.length); i++) {
      this.release(rank[i].token, rank[i].st, 'capacity');
    }
  }

  /** Remove one token from everything the engine holds, and tell the trader it is gone. */
  release(token, st, why) {
    this.tokens.delete(token);
    this.watch.delete(token);
    this.lastPoints.delete(token);
    this.lastP.delete(token);
    if (why === 'quiet') this.stats.evicted_quiet++;
    else if (why === 'aged_out') this.stats.evicted_aged_out++;
    // TASK AG — a fate removal is counted as itself. A rugged token did not go quiet, and
    // folding it into `evicted_quiet` would bury the finding in the wrong number.
    else if (why === 'fate') this.stats.evicted_fate++;
    else this.stats.evicted_capacity++;
    st.status = 'dropped';
    this.ws.broadcast(st.toMessage(st.last_ts));
  }

  /**
   * Re-read the prior record for wallets the tail has seen trade (task AH §11).
   *
   * OFF the forecast path and bounded per tick, so the cost is paid once per wallet that
   * trades rather than once per buyer per forecast — which is the whole point of the record.
   */
  async refreshWalletPrior(tip) {
    if (!this.walletPrior.available || !this.walletPrior.dirty.size) return;
    await this.walletPrior.refresh(this.reader, { block: tip.block, ts: tip.ts },
      CONFIG.WALLET_PRIOR_REFRESH_MAX)
      .catch((e) => { this.stats.errors++; this.lastError = e; });
  }

  /**
   * Keep every WATCHED token's v4 LP-ownership prefix sums current (task AI).
   *
   * v2.2's candidate (a) — `lp_deployer_share` / `lp_curve_share` — is a cumulative sum over
   * `liquidity_events`. Measured on the 25 tokens live at the time: p50 1 event, p90 58,
   * **max 3,578 events and 112 ms for the single query that fetches them**. Paying that inside
   * `makeForecast`, on every listed token, on every tick, is the shape task AH §11 removed for
   * the wallet features; it is not reintroduced here. The rows are folded ONCE, incrementally,
   * OFF the forecast path, and the forecast does a binary search.
   *
   * THE COMPLETENESS BOUND IS READ, NOT ASSUMED. `liquidity_events` is written by
   * `rh-analytics-liquidity`, which has its own frontier, and only blocks STRICTLY BELOW that
   * frontier are complete (task AH §11 found the same thing for rh-analytics: the frontier is a
   * `(block, log_index)` pair, so the frontier block itself may be half-folded). The fold bound
   * is therefore `min(the engine's own folded tail, that frontier − 1)`, and
   * `TokenState.lpSharesAsOf` REFUSES — unknown, never a partial sum — for any reference block
   * above it.
   */
  async refreshLiquidity(tip) {
    if (!this.model || !this.modelDeclares('lp_deployer_share')) return;
    const fr = await this.reader.c('ingest_state').findOne({ _id: 'rh-analytics-liquidity' })
      .catch(() => null);
    const frontier = toNum(fr?.last_block);
    if (frontier === null || !Number.isFinite(frontier)) return;   // unknown: fold nothing
    const to = Math.min(tip.block, frontier - 1);
    if (!Number.isFinite(to) || to <= 0) return;
    const asOf = { block: to, ts: tip.ts };
    let budget = CONFIG.LP_REFRESH_MAX_TOKENS;
    // TASK AK — a token whose forecast is HELD on the fold (OWNER_RULES 3.15.2) is folded
    // first. The budget is 25 and the list can be 25, so insertion order alone could spend the
    // whole budget on tokens nobody is waiting for and let a held forecast time out for want of
    // a read that was affordable. Order only; no token is skipped that would not have been.
    const order = [...this.watch.keys()].sort((a, b) => {
      const A = this.tokens.get(a), B = this.tokens.get(b);
      return ((B && B._lpWait) ? 1 : 0) - ((A && A._lpWait) ? 1 : 0);
    });
    for (const token of order) {
      if (budget-- <= 0) break;
      const st = this.tokens.get(token);
      if (!st) continue;
      if (st.lpFold.to_block !== null && st.lpFold.to_block >= to) continue;
      const pools = [...st.pools];
      if (!pools.length) { st.lpFold.to_block = to; continue; }
      const from = st.lpFold.to_block === null ? -1 : st.lpFold.to_block;
      try {
        const { rows, complete } = await this.reader.liquidityAdds(pools, from, asOf, CONFIG.LP_BATCH_MAX);
        if (!complete) {
          // A truncated window cannot be folded into a prefix sum without silently skipping the
          // rows past the cap. Mark it and refuse, rather than publish a partial share.
          st.lp.truncated = true;
          this.stats.lp_truncated = (this.stats.lp_truncated || 0) + 1;
          continue;
        }
        st.applyLiquidityEvents(rows, to);
        this.stats.lp_rows = (this.stats.lp_rows || 0) + rows.length;
      } catch (e) { this.stats.errors++; this.lastError = e; }
    }
  }

  /** Does the LOADED artifact declare this feature id? */
  modelDeclares(id) {
    return !!(this.model && this.model.features && this.model.features.some((f) => f.id === id));
  }

  /**
   * WHERE THE LAG ACTUALLY IS (task AH §12).
   *
   * The heartbeat used to publish one number, `tail_lag_s` = wall clock − the newest chain
   * second the engine's tail had reached. That number cannot tell "the engine is behind" from
   * "the engine is exactly level with an indexer that is behind", and because it could not,
   * it became the standing explanation for anything that looked stale — including task AA's
   * SPARK hypothesis, which could not be tested while the number meant two different things.
   *
   * These four say where the time goes, and they are measured against the same wall clock:
   *
   *   chain_to_ingest_s  now − ingest_state['rh-ingest'].updated_ts — is the indexer reading
   *                      the chain at all? Measured over 180 samples: p50 0.8 s, max 1.2 s.
   *   ingest_to_enrich_s rh-enrich's own delay. SEE THE CORRECTION BELOW — this used to be
   *                      `now − ts of the newest row by enrich_seq` and did not measure that.
   *   engine_lag_s       now − the engine's folded tail (the old `tail_lag_s`, kept).
   *   engine_behind_blocks  the indexer's head − the engine's folded head. THIS is the one
   *                      that is the engine's own fault, and it is the one nothing reported.
   *
   * ─────────────────────────────────────────────────────────────────────────────────────
   * TASK AP — TWO CORRECTIONS, AND THEY ARE THE SAME CORRECTION TWICE.
   *
   * (a) OWNER_RULES 6.13. `ingest_to_enrich_s` was `now − (newest row by enrich_seq).ts`.
   *     `enrich_seq` order IS NOT BLOCK ORDER (task AH open item 2), so "the newest row by
   *     enrich_seq" is not the newest row, and `now − its ts` measured the gap between the
   *     server clock and an arbitrary row's chain second. It read **1,505 s** while the true
   *     enrichment lag was **0 blocks**, and task AM blocked a re-lift on it.
   *     It is now the BLOCK FRONTIER, and both sides of the subtraction are CHAIN seconds:
   *         ingest_to_enrich_blocks = ingest head block − highest ENRICHED block
   *         ingest_to_enrich_s      = ts(ingest head) − ts(that enriched row)
   *     No wall clock appears in it, so no clock skew can appear in it either.
   *
   * (b) OWNER_RULES 6.17. Every number above except `engine_lag_s` is a delta between two
   *     stages of the same pipeline. When the pipeline falls behind the CHAIN, they all stay
   *     small and every one of them reads "fine". That is not a theory — it is what these
   *     heartbeats recorded through a 37-minute backlog on 2026-09-23/24:
   *         engine_behind_blocks  0..3
   *         enrich_backlog_blocks 0..500
   *     while the data on the page was 2,228 seconds old.
   *     `freshness` is the one reading anchored outside the pipeline: the SERVER CLOCK
   *     against the TIMESTAMP OF THE NEWEST INGESTED BLOCK. `guard()` makes it decisive —
   *     no combination of block deltas can return `healthy` while it says stale, and an
   *     unreadable head timestamp is stale, not silent.
   */
  async lagReport() {
    const now = Date.now() / 1000;
    const out = {
      engine_lag_s: this.cursors.ts ? +(now - this.cursors.ts).toFixed(1) : null,
      chain_to_ingest_s: null, ingest_to_enrich_s: null, ingest_to_enrich_blocks: null,
      engine_behind_blocks: null, enrich_backlog_blocks: null,
      ingest_head_block: null, enrich_head_block: null,
    };
    let headBlock = null, headTs = null, headSrc = null;
    try {
      const [ing, ne] = await Promise.all([
        this.reader.c('ingest_state').findOne({ _id: 'rh-ingest' }),
        this.reader.c('ingest_state').findOne({ _id: 'rh-analytics' }),
      ]);
      const ib = toNum(ing?.last_block), iu = toNum(ing?.updated_ts), ab = toNum(ne?.last_block);
      if (Number.isFinite(iu)) out.chain_to_ingest_s = +(now - iu).toFixed(1);
      if (Number.isFinite(ib)) out.ingest_head_block = ib;
      if (Number.isFinite(ib) && Number.isFinite(this.cursors.block)) out.engine_behind_blocks = ib - this.cursors.block;
      if (Number.isFinite(ib) && Number.isFinite(ab)) out.enrich_backlog_blocks = ib - ab;

      /* (a) THE ENRICHMENT FRONTIER, BY BLOCK.
       * Walked backwards from the ingest head on the `block_1` index in widening windows, so
       * the common case (enrichment level with ingest — measured 7 blocks off on 2026-09-24)
       * costs one indexed lookup. Measured: 1–2 ms per window on the live collection.
       * If even the widest window finds nothing enriched, the frontier is reported as UNKNOWN
       * rather than as a number: "we could not find it" is not "it is fine". */
      if (Number.isFinite(ib)) {
        for (const w of [256, 4096, 65536]) {
          const row = await this.reader.c('raw_swaps').findOne(
            { block: { $gte: ib - w, $lte: ib }, enrich_seq: { $ne: null } },
            { projection: { block: 1, ts: 1 }, sort: { block: -1 } });
          const eb = toNum(row?.block);
          if (!Number.isFinite(eb)) continue;
          out.enrich_head_block = eb;
          out.ingest_to_enrich_blocks = ib - eb;
          const ets = toNum(row?.ts);
          if (Number.isFinite(ets)) out._enrich_head_ts = ets;
          break;
        }
      }

      /* (b) THE NEWEST INGESTED BLOCK'S TIMESTAMP.
       * PRIMARY: asked of the node, which is what OWNER_RULES 6.17 names — the timestamp of
       * the block the indexer says it has reached. A node that has stopped answering returns
       * null here, and null is stale (src/util/freshness.js, property 2).
       * FALLBACK: the newest ingested row's own chain second. Used only when the node cannot
       * be reached, and labelled as such so the two are never confused (REPORTING_RULES 5). */
      if (Number.isFinite(ib)) {
        headBlock = ib;
        headTs = await this.chain.blockTs(ib).catch(() => null);
        if (Number.isFinite(headTs)) headSrc = 'node';
        else {
          const newest = await this.reader.c('raw_swaps').findOne({},
            { projection: { block: 1, ts: 1 }, sort: { block: -1 } }).catch(() => null);
          const nts = toNum(newest?.ts);
          if (Number.isFinite(nts)) { headTs = nts; headBlock = toNum(newest?.block); headSrc = 'swaps'; }
          else headTs = null;
        }
      }
      if (Number.isFinite(headTs) && Number.isFinite(out._enrich_head_ts)) {
        out.ingest_to_enrich_s = +Math.max(0, headTs - out._enrich_head_ts).toFixed(1);
      }
      delete out._enrich_head_ts;
    } catch (e) { out.error = e && e.message ? e.message : String(e); }
    // Built LAST and unconditionally: a `catch` above must not be able to leave the report
    // without a freshness block, because `guard()` reads a missing one as unhealthy and a
    // silently-absent one would look like a bug rather than the refusal it is.
    out.freshness = freshness({ nowS: now, headTs, headBlock, source: headSrc });
    out.guard = guard(out);
    return out;
  }

  cpuReport() {
    const t = [...this.timings].sort((a, b) => a - b);
    if (!t.length) return null;
    const q = (p) => t[Math.min(t.length - 1, Math.floor(p * t.length))];
    return { n: t.length, p50_ms: q(0.5), p90_ms: q(0.9), p99_ms: q(0.99), max_ms: t[t.length - 1] };
  }
}
