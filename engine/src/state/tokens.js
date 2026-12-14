/**
 * Per-token state from deploy onward, and the pre-gate (ARCHITECTURE step 1).
 * Everything here is measured. A field that cannot be measured stays null.
 */
import { CONFIG } from '../../config.js';
import { toNum, rawToFloat } from '../util/num.js';
import { fitDepth } from '../sim/pool.js';
import { pricingVerdict, PRICE_REFUSAL } from './pricing.js';
import { FeatureFold } from '../features/fold.js';
import { LpFold } from '../features/lp.js';

export const ZERO = '0x0000000000000000000000000000000000000000';

export class TokenState {
  constructor(token) {
    this.token = token;
    this.sym = null; this.name = null; this.decimals = null;
    this.deploy_block = null; this.deploy_ts = null;
    this.deployer = null; this.deployer_source = null;
    this.creation_kind = null;
    this.bytecode_hash = null; this.bytecode_history = null; this.bytecode_siblings = null;
    this.supply = null;                 // float token units — READ from the chain (task M section 6)
    this.supply_raw = null;             // exact integer as a decimal string, never a float
    this.supply_source = null;          // 'eth_call' | 'mint_amount_raw' | null — never silent
    this.decimals_source = null;        // 'eth_call' | 'tokens' | 'raw_swaps' | null
    this.curve_contract = null;
    this.pools = new Set();

    /* TASK BG / OWNER_RULES 1.13.2 — THE FEATURE FOLD IS THE ONLY THING A FEATURE READS.
     *
     * `src/features/` computes every model input from `this.fold` (swaps, in `(block, log_index)`
     * order, untruncated, with declared completeness) and `this.lpFold` (who put the v4
     * liquidity in). `this.swaps` below is kept for the parts of the engine that are NOT
     * features — the `trade` broadcast, the watchlist tie-break, the depth fit, `gateBuyers` —
     * and it keeps its 600-row cap, because those are display and admission questions with a
     * live-tip answer. **No feature may read `this.swaps`.** That separation is what stops the
     * cap reaching a model input again (BF §BF.4b: `log_pool_depth_usd` out by e^10.89 on 809 of
     * 3,937 comparable moments because of it).
     */
    this.fold = new FeatureFold(token);
    this.lpFold = new LpFold();

    this.swaps = [];                    // {block, ts, side, usd, tokens, price, wallet, priced}
    // `_id` of every swap in `swaps`, so the SAME swap can never be folded in twice. It can now
    // arrive twice for real: once resolved from its pool before enrichment (task S §1a) and
    // again on the `enrich_seq` tail afterwards. Kept exactly in step with `swaps`.
    this.swapIds = new Set();
    this.deploy_signal_ts = null;       // ts of this token's `token_deployed` signal, or null
    this.deploy_signal_checked = false; // true once the signal has been looked for at all
    this.price_usd = null;
    this.first_price_usd = null;
    this.mcap_usd = null;
    this.priced = false;

    /* OWNER_RULES 6.12 (task AQ) — WHERE THE PRICE CAME FROM, and why it is refused when it is.
     * `price_source` is 'curve' or 'pool_fee_le_10' and is null exactly when `price_usd` is
     * null: a token with no swap on a venue anyone could trade in shows NO price and NO market
     * cap, never a stale one and never a zero (6.7a).
     * `last_priced_class` is the bucket the NEWEST priced swap fell in whether or not it was
     * used — it is what the old, feeless code would have priced from, and it is what makes the
     * before/after table in status/AQ-pricing.md comparable. */
    this.price_source = null;           // 'curve' | 'pool_fee_le_10' | null
    this.price_fee = null;              // the pool fee that was accepted, hundredths of a bip
    this.price_block = null;            // block of the swap that set `price_usd`
    this.price_pool = null;             // pool id of that swap, or null on the curve
    this.last_priced_class = null;      // PRICE_CLASS.* of the newest priced swap, used or not
    this.price_refused = 0;             // priced swaps this token was refused a price from
    this.price_refused_why = new Map(); // PRICE_REFUSAL.* -> count

    this.buyers = new Map();            // wallet -> {first_buy_block, first_buy_ts, usd_in, usd_out, tokens}
    this.balances = new Map();          // wallet -> float token balance (from raw_transfers)
    this.holders = null;                // count, null until transfers have been read
    this.dev_share = null;

    this.crew_ids = new Set();
    this.crew_exits = 0;
    this.crew_exit_events = [];

    this.depth = { depth_usd: null, source: 'not_fitted', n: 0, residual: null };
    this.gate = { passed: false, reasons: [], checked_block: null };
    this.status = 'new';                // new | watch | dropped
    this.admitted_by = null;            // 'deploy' | 'activity' — how this token entered
    this.admitted_ms = 0;
    this.last_block = null; this.last_ts = null;
    this.last_forecast_ms = 0;
    this.watch_since_ms = 0;
    this.dirty = false;
    this._gateAt = 0;                   // wall-clock ms of the last pre-gate evaluation
    this.supply_dirty = false;          // a mint/burn transfer was seen: re-read totalSupply()

    /* OWNER_RULES 3.21/3.21c — the launch-time scam finding, computed ONCE from the creation
     * transaction and never recomputed, because its inputs are fixed at block 0.
     *
     * `null` means NOT YET SCORED, and that is a third state, not a synonym for "clean"
     * (OWNER_RULES 6.7a). Everything downstream — the refusal, the trader veto, the page — treats
     * it as unknown and declines to accuse. A `{flagged:false}` object is the positive statement
     * that this launch WAS examined and is not flagged; the two must not be conflated. */
    this.launch_scam = null;

    /* TASK AG / OWNER_RULES 5.6 — the token's fate, as the DISPLAY set reports it, or null.
     *
     * `null` means NO FATE ROW THIS ENGINE MAY ACT ON, and that is **alive by absence** — not a
     * claim that the token is alive, and never a placeholder to be filled in. Nothing writes an
     * `alive` here, because writing one would turn "we have not been told anything" into "we
     * have been told it is fine" (OWNER_RULES 6.7a).
     *
     * A state on the pointer's `unpublished_states` list never reaches this field: it is
     * withheld WHOLE by src/state/fate.js before the engine sees it (5.13). */
    this.fate = null;
  }

  get age_s() {
    if (this.deploy_ts === null || this.last_ts === null) return null;
    return Math.max(0, this.last_ts - this.deploy_ts);
  }

  /**
   * Fold `liquidity_events` rows into the cumulative LP-ownership prefix sums.  (task AI)
   *
   * Rows must arrive in ascending block order and each `_id` is folded at most once, so a
   * re-read of an overlapping window cannot double-count. Only ADDS count — `amounts_raw[0] > 0`
   * — because the question the feature asks is who PUT the liquidity in, which is what
   * r3-candidates.mjs summed.
   *
   * `toBlock` is the block through which the caller can stand behind completeness. It is stored,
   * not assumed: `lpSharesAsOf` refuses for any reference block above it.
   */
  applyLiquidityEvents(docs, toBlock, opts = {}) {
    this.lpFold.setDeployer(this.deployer).setCurve(this.curve_contract);
    this.lpFold.apply(docs, toBlock, opts);
  }

  /**
   * `lp_deployer_share` / `lp_curve_share` as of a reference block.
   *
   * TASK BG — THE ARITHMETIC MOVED TO `src/features/lp.js` AND THIS IS AN ADAPTER, NOT A COPY.
   * OWNER_RULES 1.13.2 forbids a second implementation of any feature, and this was one: the
   * training extraction had its own prefix sum in `r3-candidates.mjs`. Both sides now call
   * `LpFold`. This method exists only so the engine's existing callers keep their signature.
   */
  lpSharesAsOf(ref, why) {
    const r = this.lpFold.sharesAsOf(ref, why);
    return { lp_deployer_share: r.lp_deployer_share, lp_curve_share: r.lp_curve_share };
  }

  /**
   * Fold one raw_swaps document into the state.
   * Returns null when this exact swap has already been folded in — see `swapIds`.
   *
   * `pool` is the `pools` document for `doc.pool` and it decides whether this swap may set the
   * price at all (OWNER_RULES 6.12; see state/pricing.js). It is FAIL-CLOSED: `undefined`
   * means "the caller did not look the pool up", which is unknown, and unknown is not <= 10 %.
   * The swap is still folded into every OTHER part of the state — buyers, balances, depth,
   * trade counts, the v2.2 feature fields — because the rule is about what may be PRICED, not
   * about what happened.
   */
  applySwap(doc, pool) {
    const id = doc._id ?? null;
    if (id !== null) {
      if (this.swapIds.has(id)) return null;
      this.swapIds.add(id);
    }
    const block = toNum(doc.block); const ts = toNum(doc.ts);
    const dec = toNum(doc.token_decimals) ?? this.decimals;
    // a chain read (decimals_source 'eth_call') is never overwritten by an indexer field
    if (this.decimals === null && dec !== null) { this.decimals = dec; this.decimals_source = 'raw_swaps'; }
    const tokens = rawToFloat(doc.token_amount_raw, dec);
    const usd = typeof doc.quote_usd === 'number' ? doc.quote_usd : null;
    const priced = usd !== null && doc.quote_unknown !== true;
    const price = priced && tokens ? usd / tokens : null;
    const side = doc.direction === 'buy' ? 'buy' : 'sell';
    const wallet = doc.attributed_wallet || doc.initiator || null;
    if (doc.pool) this.pools.add(doc.pool);
    if (doc.curve_contract && !this.curve_contract) this.curve_contract = doc.curve_contract;

    // TASK AI — v2.2 declares `on_curve` and `log_pool_depth_usd`, and both are read off the
    // token's own last swap at or before the reference block. The engine was dropping every
    // field they need. They are carried verbatim (no parsing here) so the feature functions in
    // src/model/v2.js read exactly what analysis/AB-v22/r2-tokenpass.mjs read when v2.2 was
    // trained: `venue` for on_curve, and (liquidity, sqrt_price_x96, quote_amount_raw,
    // quote_asset, token0) for the depth, which is computed from the swap row's own numbers.
    // OWNER_RULES 6.12 — may this swap set the price? Computed once, carried on the swap, so
    // the trade message the browser sees and the token state can never disagree about it.
    const verdict = pricingVerdict(doc, pool);

    const s = { block, ts, side, usd, tokens, price, wallet, priced, tx: doc.tx_hash, id,
      price_usable: verdict.usable, price_source: verdict.source,
      price_class: verdict.klass, price_fee: verdict.fee, price_why: verdict.why,
      resolved_from_pool: doc.resolved_from_pool === true,
      venue: doc.venue ?? null,
      liquidity: doc.liquidity ?? null,
      sqrt_price_x96: doc.sqrt_price_x96 ?? null,
      quote_amount_raw: doc.quote_amount_raw ?? null,
      quote_asset: doc.quote_asset ?? null,
      token0: doc.token0 ?? null };
    /* TASK BG / OWNER_RULES 1.13.2 — THE SAME SWAP GOES INTO THE FEATURE FOLD, and the fold is
     * what every model input is computed from. It orders by `(block, log_index)` rather than by
     * arrival, it drops nothing, and `pricingVerdict`'s 6.12 answer is carried across so the
     * fold's notion of a usable price is the engine's own and not a second one. */
    this.fold.setDecimals(this.decimals);
    if (this.deployer && this.fold.deployer !== String(this.deployer).toLowerCase()) {
      const first = this.fold.n === 0;
      this.fold.setDeployer(this.deployer);
      if (!first) this.fold.rebuildDeployerPrefix();
    }
    this.fold.push(doc, { priceUsable: verdict.usable });

    this.swaps.push(s);
    if (this.swaps.length > 600) { const gone = this.swaps.shift(); if (gone.id !== null) this.swapIds.delete(gone.id); }

    /* OWNER_RULES 6.12 — THE PRICE GATE. A price arrives only from a curve swap or from a pool
     * with a KNOWN fee <= 10 %. A refused swap leaves `price_usd`/`mcap_usd` exactly as they
     * were — which for a token that has never had a usable swap is null, and that null is what
     * the page prints as "—". It is never overwritten with the extreme-fee price, and it is
     * never a zero (6.7a). */
    if (price !== null && price > 0) {
      this.last_priced_class = verdict.klass;
      if (verdict.usable) {
        this.price_usd = price;
        if (this.first_price_usd === null) this.first_price_usd = price;
        this.priced = true;
        this.price_source = verdict.source;
        this.price_fee = verdict.fee;
        this.price_block = block;
        this.price_pool = verdict.source === 'curve' ? null : (doc.pool ?? null);
        this.mcap_usd = this.supply !== null ? price * this.supply : null;
      } else {
        this.price_refused++;
        const w = verdict.why || PRICE_REFUSAL.not_priced;
        this.price_refused_why.set(w, (this.price_refused_why.get(w) || 0) + 1);
      }
    }
    if (wallet) {
      if (!this.buyers.has(wallet) && side === 'buy') {
        this.buyers.set(wallet, { first_buy_block: block, first_buy_ts: ts, usd_in: 0, usd_out: 0, tokens: 0, tokens_in: 0 });
      }
      const b = this.buyers.get(wallet);
      if (b) {
        if (side === 'buy') { b.usd_in += usd || 0; b.tokens += tokens || 0; b.tokens_in += tokens || 0; }
        else { b.usd_out += usd || 0; b.tokens -= tokens || 0; }
      }
    }
    this.last_block = block; this.last_ts = ts;
    this.dirty = true;
    return s;
  }

  /** Fold raw_transfers of THIS token into net balances (index asset_1_ts_-1). */
  applyTransfers(docs) {
    for (const d of docs) {
      // A transfer from or to the zero address changes totalSupply(); the cached chain read
      // has to go back to the node (task M section 6).
      if (d.from === ZERO || d.to === ZERO) this.supply_dirty = true;
      const amt = rawToFloat(d.amount_raw, toNum(d.decimals) ?? this.decimals);
      if (amt === null) continue;
      const from = d.from, to = d.to;
      if (from && from !== ZERO) this.balances.set(from, (this.balances.get(from) || 0) - amt);
      if (to && to !== ZERO) this.balances.set(to, (this.balances.get(to) || 0) + amt);
    }
    const dust = this.supply !== null ? this.supply * 1e-9 : 0;
    let n = 0;
    for (const [addr, bal] of this.balances) {
      if (addr === this.curve_contract || this.pools.has(addr)) continue;
      if (bal > dust) n++;
    }
    this.holders = n;
    if (this.deployer && this.supply) {
      const devBal = this.balances.get(this.deployer) || 0;
      this.dev_share = Math.max(0, Math.min(1, devBal / this.supply));
    }
    return this.holders;
  }

  /**
   * Trades on this token inside the last `blocks` blocks of its own swap buffer.
   * Counted in BLOCKS, not seconds: this chain runs ~10 blocks per timestamp second, so a
   * second is not a unit of chain time. Used for the watchlist's tie-break (task M section 3)
   * and for the activity rule (section 1).
   */
  tradesInBlocks(blocks) {
    if (!Number.isFinite(this.last_block)) return 0;
    const lo = this.last_block - blocks;
    let n = 0;
    for (const s of this.swaps) if (s.block >= lo) n++;
    return n;
  }

  /** Fit the effective depth from this token's own swaps. */
  fitDepth(population) {
    const usable = this.swaps.filter((s) => s.priced && s.price > 0 && s.usd > 0)
      .map((s) => ({ price: s.price, usd: s.usd, side: s.side }));
    this.depth = fitDepth(usable);
    if (this.depth.depth_usd === null && population) {
      const pop = population.median();
      if (pop !== null) this.depth = { depth_usd: pop, source: 'population_median_of_fitted_tokens', n: population.n, residual: null };
    } else if (this.depth.depth_usd !== null && population) {
      population.add(this.depth.depth_usd);
    }
    return this.depth;
  }

  /**
   * The distinct buyers the gate counts.
   *
   * For a FRESH launch (still inside its own pre-gate window) this is exactly what it always
   * was: wallets whose first buy landed in the first PREGATE_WINDOW_S seconds of the token's
   * life. That is the population v2 was fitted on and it is left untouched.
   *
   * For a token admitted by ACTIVITY (task M section 1), "the first two minutes" is long past
   * and the old question has no answer, so the gate asks the answerable one instead: distinct
   * wallets that BOUGHT within the last PREGATE_WINDOW_S seconds. `kind` says which was used,
   * so the feed line can say it too rather than implying a freshness that was not measured.
   */
  gateBuyers(nowTs) {
    const fresh = this.deploy_ts !== null && this.last_ts !== null
      && (this.last_ts - this.deploy_ts) <= CONFIG.PREGATE_WINDOW_S;
    const out = [];
    if (fresh) {
      for (const [w, b] of this.buyers) {
        if (b.first_buy_ts - this.deploy_ts > CONFIG.PREGATE_WINDOW_S) continue;
        out.push(w);
      }
      return { buyers: out, kind: 'first_window' };
    }
    const cut = (nowTs ?? this.last_ts ?? 0) - CONFIG.PREGATE_WINDOW_S;
    const seen = new Set();
    for (const s of this.swaps) {
      if (s.side !== 'buy' || !s.wallet || s.ts < cut) continue;
      seen.add(s.wallet);
    }
    return { buyers: [...seen], kind: 'recent_window' };
  }

  toMessage(ts) {
    return {
      type: 'token', v: 1,
      token: this.token, sym: this.sym, name: this.name,
      status: this.status === 'watch' ? 'watch' : 'dropped',
      block: this.last_block, ts: ts ?? this.last_ts,
      mcap_usd: this.mcap_usd, holders: this.holders, age_s: this.age_s,
      /* TASK AM — THE DEPLOY SECOND IS SENT, NOT RECONSTRUCTED.  (OWNER_RULES 3.1, 6.x "never
       * assume a value that can be read")
       *
       * `trader/src/forecastvisibility.js deployTsOf()` took the deploy second as `ts - age_s`,
       * which is only right when those two refer to the SAME instant. They did not: `age_s` is
       * `last_ts - deploy_ts` — the age at the token's last TRADE — while `ts` is whatever the
       * caller passed, and `Engine.considerGate` passed the chain HEAD. So on every gate
       * broadcast the reconstructed deploy second was late by the token's quiet gap, and the
       * trader's serve-time age was UNDERSTATED by exactly that gap. Measured live on 2026-09-24:
       * a token displaying `age_s 93` was served a probability because the one function computed
       * an age under 60 s for it.
       *
       * The engine knows this number exactly. It is sent, and the subtraction becomes a fallback
       * for an engine that does not send it. `age_s` keeps its meaning (the age at the last
       * trade — what the row displays) and is no longer load-bearing for any decision. */
      deploy_ts: this.deploy_ts,
      dev_share: this.dev_share, crew_exits: this.crew_exits,
      deployer: this.deployer, creation_kind: this.creation_kind,
      /* OWNER_RULES 3.21c. Additive, and it rides the existing `token` message rather than a new
       * one: `Trader.onToken` shallow-merges the whole message, so this reaches `/api/state`, the
       * stream and `/api/token` with no trader plumbing. Omitted entirely when unscored, so an
       * absent field reads as unknown on every surface instead of as `false`. */
      ...(this.launch_scam ? { launch_scam: this.launch_scam } : {}),
      /* TASK AG — the fate, additive, and OMITTED when there is none.
       *
       * It rides the existing `token` message for the same reason `launch_scam` does: the
       * trader shallow-merges the whole message, so this reaches `/api/state`, the browser
       * stream and the Recent tab with no extra plumbing and no second source of truth. The
       * REMOVAL message (`status: "dropped"`) carries it too, which is what puts the fate label
       * on the token where the reader last saw it.
       *
       * Omitted rather than sent as null, so an absent field reads as "nothing to say" on every
       * surface instead of as a fate that is known to be nothing. */
      ...(this.fate ? { fate: this.fate } : {}),
    };
  }
}

/**
 * The gate. Returns {passed, reasons[]}.
 *  1. >= PREGATE_MIN_BUYERS distinct buyers (see TokenState.gateBuyers for which window)
 *  2. a priced pool
 *  3. no wash cluster (>= WASH_MIN_SHARED_FUNDER buyers sharing one funder via funding_edges)
 *
 * The "background crew" down-weighting that used to sit in rule 1 is GONE (task G section 4).
 * It was built on a claim the data does not support: across 215,140 launches the top co-buyer
 * touched 7.3%, and across all 1,828 crews the maximum presence_share_24h is 0.0587 against a
 * 0.5 threshold — the flag never fired once, so the rule was dead code encoding a false belief.
 */
export function preGate(st, { funders, nowTs = null }) {
  const reasons = [];
  const { buyers: gateB, kind } = st.gateBuyers(nowTs);
  if (gateB.length < CONFIG.PREGATE_MIN_BUYERS) {
    reasons.push(kind === 'first_window'
      ? `only ${gateB.length} buyer(s) in the first ${CONFIG.PREGATE_WINDOW_S}s, need ${CONFIG.PREGATE_MIN_BUYERS}`
      : `only ${gateB.length} distinct buyer(s) in the last ${CONFIG.PREGATE_WINDOW_S}s, need ${CONFIG.PREGATE_MIN_BUYERS}`);
  }
  if (!st.priced) reasons.push('no priced swap yet');

  const byFunder = new Map();
  for (const w of st.buyers.keys()) {
    for (const p of (funders.get(w) || [])) {
      if (!byFunder.has(p)) byFunder.set(p, new Set());
      byFunder.get(p).add(w);
    }
  }
  let washFunder = null, washN = 0;
  for (const [p, set] of byFunder) {
    if (set.size >= CONFIG.WASH_MIN_SHARED_FUNDER && set.size > washN) { washFunder = p; washN = set.size; }
  }
  if (washFunder) reasons.push(`wash cluster: ${washN} buyers share funder ${washFunder.slice(0, 10)}…`);

  const passed = reasons.length === 0;
  st.gate = { passed, reasons, checked_block: st.last_block, fresh_buyers: gateB.length, buyers_kind: kind, wash_n: washN };
  // The gate no longer decides membership (task M §2): `status` is set by the engine's list.
  return st.gate;
}
