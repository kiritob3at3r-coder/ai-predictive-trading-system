/**
 * Turning evidence into a CONTRACT §2 `forecast`. **Model version v2 (task G).**
 *
 * WHERE THE PROBABILITY COMES FROM. Not the simulation. The simulation was measured worse than
 * the base rate (Brier 0.3849 vs 0.2888) and calibration did not rescue it. `p_target` is now
 * the v2 logistic over the four evidences the corrected, strictly block-bounded audit cleared —
 * AUC 0.6909 ± 0.0019, +8.21 % raw / +10.29 % calibrated over a 0.3227 base rate, out of fold
 * on 90,043 rows (status/F-signal-test.md §F.4 PRIMARY).
 *
 * WHERE THE PICTURE COMES FROM — **REAL HISTORY** (OWNER_RULES 4.1, task P §1).
 * The Shoal draws the ~220 most similar PAST pre-gate tokens and their ACTUAL 300 s price
 * paths, reconstructed from their own swaps (`src/history/library.js`). Similarity is measured
 * on the same four block-bounded features v2 scores with, in v2's own standardised space; the
 * outcome mix is matched by HOW MANY of each outcome are drawn. Legend: "past tokens like this
 * one".
 *
 * ~~THE λ TILT IS GONE.~~ The engine used to re-run the simulation under one bisected scalar λ
 * (buy×λ, sell÷λ, holders÷λ, depth÷λ) so the simulated target rate matched the model's, and
 * recorded it as `meta.path_tilt`. It was a labelled distortion of the picture, the owner
 * rejected it, and task S measured what it actually produced: constant-product impact scales as
 * λ², so at λ = 732 SABLE's fitted $5,623 pool became $7.68 and one simulated buy moved the
 * price by 1.06e8. Removed entirely — `tiltSpec`, `tiltToTarget`, `meta.path_tilt` and the
 * bisection runs with it. Real history has no λ.
 *
 * WHAT THE SIMULATION STILL DOES. Exactly one thing: `expected_arrivals` (CONTRACT v1.1 — "the
 * wallets the simulation itself drew as arriving, taken from the simulation's own arrival
 * draws"). It is run UNTILTED, on the spec `buildSpec` builds from measured inputs, and it no
 * longer touches `paths` or any published probability.
 *
 * THE STOP / TIMEOUT SPLIT is the NEIGHBOURHOOD's, not the simulation's: of the past tokens
 * that look like this one and did not reach +50 %, the share that fell to −50 % first. The
 * simulation's own split is the fallback for when no neighbourhood could be drawn at all.
 *
 * ATTRIBUTION (ARCHITECTURE step 4). Evidence is added in the fixed order
 * Scout → Crew → Wallets → Flow. Scout owns both deployer features, Flow owns momentum and the
 * 60-second buy share; Crew and Wallets own none and therefore score an exact zero — measured,
 * not assumed (both ≈0.51 AUC with the direction reversing between folds). Each CUMULATIVE
 * probability is calibrated — first by the model's own out-of-fold isotonic map, then by the
 * trader's live map from CONTRACT §2b — and `points` are the differences of the calibrated
 * values, so `naive + sum(points) === p_target` holds by construction and not by repair.
 *
 * `naive` IS THE BASE RATE (OWNER_RULES 3.4). It is the equation's starting term and nothing
 * else; the page labels it "Base rate". The separate momentum-only model the shadow book ranks
 * on is published as `p_momentum` (src/model/momentum.js) and takes no part in the invariant.
 */
import { CONFIG } from '../config.js';
import { DrawTable, simulate } from './sim/core.js';
import { forecastSeed } from './sim/rng.js';
import { toNum, round } from './util/num.js';

export const LAYERS = ['scout', 'crew', 'wal', 'flow'];

export const PATH_GRID = (() => {
  const g = []; const step = CONFIG.HORIZON_S / (CONFIG.PATH_POINTS - 1);
  for (let i = 0; i < CONFIG.PATH_POINTS; i++) g.push(Math.round(i * step));
  return g;
})();

/** log-space sigma implied by a p10/p90 pair around a median */
function sigmaFrom(p10, p90) {
  if (!(p10 > 0) || !(p90 > 0) || p90 <= p10) return 0.5;
  return Math.min(1.6, Math.log(p90 / p10) / 2.5631);
}

/**
 * Build the simulation spec for a given set of enabled evidence layers.
 * Anything an enabled layer could not measure falls back to the population value —
 * which is itself measured — and never to an invented constant.
 */
export function buildSpec(st, ev, layers, ctx) {
  const on = (k) => layers.has(k);
  const pop = ctx.pop.wallet;
  const popFlow = ctx.pop.flow;
  const price = st.price_usd;

  const holdSigma = pop ? sigmaFrom(pop.hold_s_p10, pop.hold_s_p90) : 0.6;
  const multSigma = pop ? sigmaFrom(pop.mult_p10, pop.mult_p90) : 0.5;

  const holders = [];
  for (const [w, b] of st.buyers) {
    if (!(b.tokens > 0) || !(b.tokens_in > 0) || !(b.usd_in > 0)) continue;
    const entryPrice = b.usd_in / b.tokens_in;
    if (!(entryPrice > 0)) continue;
    let holdS = pop ? pop.hold_s_p50 : null;
    let mult = pop ? pop.mult_p50 : null;
    const crewDoc = on('crew') ? ev.crew.sim.crewMembers.get(w) : null;
    if (crewDoc && Number.isFinite(crewDoc.median_exit_multiple) && crewDoc.median_exit_multiple > 0) {
      mult = crewDoc.median_exit_multiple;                 // crew evidence is the more specific one
    } else if (on('wal')) {
      const sc = ev.wal.sim.scores.get(w);
      if (sc) {
        const h = toNum(sc.avg_hold_seconds), m = toNum(sc.median_multiple);
        if (h > 0) holdS = h;
        if (m > 0) mult = m;
      }
    }
    if (!(holdS > 0) || !(mult > 0)) continue;             // no measured reflex, no actor
    holders.push({
      usd: b.tokens * (price || entryPrice), entryPrice,
      exitMultMedian: mult, exitSigma: multSigma,
      holdS, holdSigma, neverSellP: 0,
    });
  }

  // expected arrivals come only from follow_edges (Wallets layer)
  const arrivals = [];
  if (on('wal') && ev.wal.sim.expected.length) {
    const avgBuyUsd = popFlow && popFlow.tx_per_min_p50 > 0 ? popFlow.usd_per_min_p50 / popFlow.tx_per_min_p50 : null;
    for (const e of ev.wal.sim.expected) {
      const p50 = toNum(e.lag_blocks_p50), p90 = toNum(e.lag_blocks_p90);
      const rate = toNum(e.follow_rate);
      if (!(p50 > 0) || !(rate > 0) || avgBuyUsd === null) continue;
      arrivals.push({
        wallet: e.follower ?? null,
        p: Math.min(1, rate),
        lagS: p50 / CONFIG.BLOCKS_PER_SECOND,
        lagSigma: p90 > p50 ? Math.min(1.5, Math.log(p90 / p50) / 1.2816) : 0.4,
        usd: avgBuyUsd,
      });
    }
  }

  // flow: this token's measured flow when the layer is on, the chain's median young token otherwise
  // How flow decays after a launch is a property of the chain, not of any one agent, so the
  // same measured profile is used in every layer including the baseline. It is indexed by the
  // token's AGE: a token that is already four minutes old is on the flat tail of the curve, not
  // at the top of it, and re-applying the whole decay to it would over-predict.
  const profile = decayFromAge(popFlow && popFlow.decay ? popFlow.decay : null, st.age_s);
  const popSize = popFlow && popFlow.usd_per_swap_p50 > 0 ? popFlow.usd_per_swap_p50 : null;
  const popSizeSigma = popFlow && popFlow.usd_per_swap_p25 > 0 && popFlow.usd_per_swap_p75 > popFlow.usd_per_swap_p25
    ? Math.min(2.0, Math.log(popFlow.usd_per_swap_p75 / popFlow.usd_per_swap_p25) / 1.349) : 0;
  let flow;
  if (on('flow') && ev.flow.sim.buyUsd !== null) {
    flow = { buysPerS: ev.flow.sim.buysPerS, sellsPerS: ev.flow.sim.sellsPerS,
      buyUsd: ev.flow.sim.buyUsd, sellUsd: ev.flow.sim.sellUsd ?? ev.flow.sim.buyUsd,
      buySigma: ev.flow.sim.buySigma, sellSigma: ev.flow.sim.sellSigma || ev.flow.sim.buySigma };
  } else if (popFlow && popFlow.tx_per_min_p50 > 0 && popSize !== null) {
    const perS = popFlow.tx_per_min_p50 / 60;
    flow = { buysPerS: perS * popFlow.buy_share_p50, sellsPerS: perS * (1 - popFlow.buy_share_p50),
      buyUsd: popSize, sellUsd: popSize, buySigma: popSizeSigma, sellSigma: popSizeSigma };
  } else {
    flow = { buysPerS: 0, sellsPerS: 0, buyUsd: 0, sellUsd: 0 };
  }
  flow = { ...flow, profile };
  // Scout scales the buy-side arrival rate by this bytecode's graduation rate against the
  // chain's. Off when Scout's layer is off, or when either rate could not be measured.
  if (on('scout') && ev.scout.sim.flowMult !== null && ev.scout.sim.flowMult !== undefined) {
    flow = { ...flow, buysPerS: flow.buysPerS * ev.scout.sim.flowMult };
  }

  // dev: position size is token state; the dump probability is Scout's evidence
  let dev = null;
  const devUsd = st.dev_share !== null && st.mcap_usd !== null ? st.dev_share * st.mcap_usd : null;
  const pDump = on('scout') ? ev.scout.sim.devPDump : ctx.pop.priors?.rug_rate ?? null;
  if (devUsd !== null && devUsd > 0 && pDump !== null) {
    dev = { usdAtP0: devUsd, pDump, lagS: CONFIG.HORIZON_S };
  }

  // Both fitted inputs carry their own measured uncertainty into every run.
  //  depth: the fit's own log-space residual when this token constrained it; the spread of the
  //         measured population when the depth had to be borrowed from it.
  //  flow:  how reliably a first minute predicts the rest of the horizon, measured on the same
  //         pre-gate sample. Not the token-to-token spread, which is a different question.
  const depthSigma = st.depth.source === 'fitted_from_token_swaps' && st.depth.residual !== null
    ? Math.min(0.8, st.depth.residual)
    : (ctx.depthPop ? (ctx.depthPop.sigma() ?? 0) : 0);
  const flowSigma = popFlow && popFlow.decay_sigma ? popFlow.decay_sigma : 0;

  return {
    p0: price, depthQ: st.depth.depth_usd, depthSigma, flowSigma,
    horizonS: CONFIG.HORIZON_S, targetMult: CONFIG.TARGET_MULT, stopMult: CONFIG.STOP_MULT,
    holders, arrivals, flow, dev,
  };
}

/** Why a forecast could not be produced from the TOKEN's state. null means it can. */
export function forecastBlocker(st) {
  /* OWNER_RULES 6.12 (task AQ) — the two ways a token can have no price are different things
   * and the feed line says which. "No priced swap" means nothing valued this token at all;
   * "no swap on a tradeable venue" means swaps exist and were PRICED, and every one of them was
   * on a pool charging more than 10 % or on a pool whose fee cannot be read. The second is a
   * REFUSAL and reads as one, so it is never mistaken for a quiet token or a cold model. */
  if (!(st.price_usd > 0)) {
    return st.price_refused > 0
      ? `no swap on a venue anyone could trade in: ${st.price_refused} priced swap(s) refused `
        + `(${[...st.price_refused_why].map(([w, n]) => `${w} x${n}`).join(', ')})`
      : 'no priced swap for this token';
  }
  if (!(st.depth.depth_usd > 0)) return `pool depth could not be measured (${st.depth.source})`;
  return null;
}

/**
 * Why a forecast could not be produced from the MODEL's inputs. null means it can.  (task AA §1)
 *
 * A MISSING FEATURE MEANS NO FORECAST — for any artifact that declares `no_impute: true`.
 * This is the guard, not a log line: it returns a string, `makeForecast` returns `{ blocked }`
 * on it, and the engine emits a feed line and broadcasts NOTHING. No `forecast` message, no
 * `p_target`, no points, no paths.
 *
 * It exists because the alternative is the worst failure mode this system has. v2.1 and v2.2
 * carry seven features; four of them come from the token's own swap buffer and three from reads
 * that can fail (`wallet_positions`, the deploy anchor). Imputing any of them to its training
 * median produces a fully formed, confident-looking probability computed from data that does not
 * exist for this token — and it is indistinguishable, on the wire and on the page, from one that
 * was measured. An absent forecast is legible; a fabricated one is not.
 *
 * v2 declares no `no_impute`, so v2 keeps imputing to measured medians exactly as it was
 * audited, and this returns null for it. The rule belongs to the artifact.
 */
export function featureBlocker(model, values) {
  const missing = model && typeof model.missingRequired === 'function' ? model.missingRequired(values) : [];
  if (!missing.length) return null;
  return `${missing.length === 1 ? 'feature' : 'features'} ${missing.join(', ')} could not be measured `
    + `— ${model.version} never imputes, so there is no forecast`;
}

/**
 * @returns {{message:object, timing:object}|{blocked:string}}
 */
export function makeForecast(st, ev, ctx) {
  const blocked = forecastBlocker(st);
  if (blocked) return { blocked };

  const t0 = process.hrtime.bigint();
  const seed = forecastSeed(st.token, st.last_block, CONFIG.MODEL_VERSION);

  // ---------------------------------------------------------- the probability (v2)
  const model = ctx.model;
  const values = ctx.v2.values;
  // TASK BG — the as-of price/market cap the library computed for THIS moment. Falls back to
  // nulls rather than to `st.price_usd`, because the fallback IS the defect (see below).
  const refPrice = (ctx.v2 && ctx.v2.price) ? ctx.v2.price
    : { ref_price_usd: null, mcap_usd: null, price_block: null, price_source: null };
  // A missing feature means NO FORECAST (task AA §1). Checked BEFORE anything is computed, so
  // no half-built probability, no paths and no simulation run exist to leak onto the wire.
  const featBlocked = featureBlocker(model, values);
  if (featBlocked) return { blocked: featBlocked, missing_features: model.missingRequired(values) };
  const rawCum = model.cumulativeRaw(values, LAYERS);          // baseline, +Scout, +Crew, +Wallets, +Flow
  const rawFinal = rawCum[rawCum.length - 1];
  /* TASK AM — a per-feature DIAGNOSTIC, off unless `APTS_DEBUG_FEATURES=1`, in the same shape as
   * the `APTS_DEBUG_PATHS` block above. It exists because the served `p_raw` distribution turned
   * out not to match the one the model's skill was measured on (status/AM-lift.md §2), and
   * "which feature" is not answerable from `p_raw` alone: the message carries calibrated LAYER
   * points, and a layer holds several features. `z * w` is the contribution of each feature to
   * the linear predictor, which is the quantity that actually moved. Nothing here changes the
   * forecast; it prints what was already computed. */
  if (process.env.APTS_DEBUG_FEATURES) {
    const parts = model.features.map((f) => {
      const v = values[f.id];
      const imputed = (v === null || v === undefined || !Number.isFinite(v));
      const x = imputed ? f.impute : v;
      return { id: f.id, v: imputed ? null : v, x, z: (x - f.mu) / f.sd, zw: f.w * ((x - f.mu) / f.sd) };
    });
    console.error('[features]', JSON.stringify({
      sym: st.sym, token: st.token, block: ctx.asOf?.block ?? st.last_block,
      age_s: values.token_age_s ?? null, p_raw: +rawFinal.toFixed(6),
      intercept: model.a.intercept,
      logit: +(model.a.intercept + parts.reduce((a, b) => a + b.zw, 0)).toFixed(4),
      parts: parts.map((q) => [q.id, q.v === null ? 'IMPUTED' : +Number(q.v).toFixed(4), +q.zw.toFixed(4)]),
    }));
  }
  // the model's own calibrator first, then the trader's live map (CONTRACT §2b). Applying both
  // to every CUMULATIVE keeps the invariant exact.
  // TASK AI — v2.2 calibrates PER AGE BAND, so the calibrator needs the token's age. `ageForCal`
  // is the model's own `token_age_s` when it declares it (the identical quantity it was trained
  // on) and `TokenState.age_s` otherwise; v2 declares no bands and ignores the argument.
  const ageForCal = Number.isFinite(values.token_age_s) ? values.token_age_s : st.age_s;
  const calCum = rawCum.map((p) => ctx.calibration.apply(model.calibrate(p, ageForCal)));
  // OWNER_RULES 3.4 — `naive` IS THE BASE RATE: the calibrated probability with every feature
  // at its measured median, before any of THIS token's evidence is added. It is the equation's
  // first term and nothing else. Splitting it from the momentum model changed its name on the
  // page, not its value or its place in the invariant.
  const naive = calCum[0];
  const points = {};
  for (let i = 0; i < LAYERS.length; i++) points[LAYERS[i]] = calCum[i + 1] - calCum[i];
  const p_target = calCum[calCum.length - 1];
  // OWNER_RULES 3.3, measured rather than asserted: the UNROUNDED identity. It holds by
  // construction (the points are consecutive differences of the same calibrated array), so
  // this is floating-point residue and nothing else — reported so a regression cannot hide
  // behind the 4-decimal rounding of the published fields.
  const invariantErr = Math.abs(naive + LAYERS.reduce((a, k) => a + points[k], 0) - p_target);

  // ---------------------------------------------------------- the momentum-only model
  // OWNER_RULES 3.4. Not part of the equation, not part of the invariant, not a probability
  // this engine believes: it is the straw man the shadow book ranks on, published so the
  // trader does not have to reconstruct a feature it cannot see. null when this token's
  // momentum could not be measured — unknown, never a median wearing a token's name.
  const p_momentum = ctx.momentum && ctx.momentum.available
    ? ctx.momentum.p(values.momentum_ln) : null;

  // ---------------------------------------------------------- the picture (REAL HISTORY)
  // OWNER_RULES 4.1. The ~220 most similar past pre-gate tokens and their ACTUAL 300 s paths.
  // No simulation, no tilt, no λ. See src/history/library.js for similarity and weighting.
  const spec = buildSpec(st, ev, new Set(LAYERS), ctx);
  const hist = ctx.history
    ? ctx.history.draw(values, model, { asOfBlock: Number.isFinite(ctx.asOf?.block) ? ctx.asOf.block : st.last_block, k: CONFIG.PATHS_SAMPLED, want: CONFIG.PATHS_SAMPLED, pTarget: p_target })
    : { paths: null, meta: { source: 'unavailable', reason: 'no history library in this context' } };

  // The simulation is still run — untilted — for `expected_arrivals` ALONE (CONTRACT v1.1
  // requires them to come from the simulation's own arrival draws) and as the fallback source
  // of the stop/timeout split when no neighbourhood could be drawn.
  const finalDraws = new DrawTable(seed, CONFIG.RUNS_FINAL, 4096);
  const finalRes = simulate(spec, finalDraws, CONFIG.RUNS_FINAL, {});

  // The three outcome probabilities stay on the simplex. The split of whatever v2 leaves over
  // is the NEIGHBOURHOOD's: of the past tokens like this one that did not reach +50 %, the
  // share that fell to −50 % first.
  const rest = 1 - p_target;
  let p_stop, p_timeout;
  if (hist.meta && Number.isFinite(hist.meta.p_stop) && Number.isFinite(hist.meta.p_timeout)) {
    p_stop = hist.meta.p_stop; p_timeout = hist.meta.p_timeout;
  } else {
    const rawRest = finalRes.p_stop + finalRes.p_timeout;
    p_stop = rawRest > 0 ? rest * (finalRes.p_stop / rawRest) : rest / 2;
    p_timeout = rawRest > 0 ? rest * (finalRes.p_timeout / rawRest) : rest / 2;
  }

  // An unavailable library draws NOTHING. An empty Shoal that says so is the honest answer;
  // a simulated stand-in wearing the legend "past tokens like this one" would not be.
  const paths = hist.paths || { dt_s: PATH_GRID, t_s: [], mult: [], outcome: '', source: 'unavailable' };

  if (process.env.APTS_DEBUG_PATHS) {
    let mx = 0;
    for (const row of paths.mult) for (const v of row) if (v > mx) mx = v;
    const n = paths.outcome.length;
    const sh = (c) => (n ? [...paths.outcome].filter((x) => x === c).length / n : 0);
    console.error('[paths]', JSON.stringify({
      sym: st.sym, token: st.token, p_target: +p_target.toFixed(4), max_mult: mx,
      drawn: n, mix_T: +sh('T').toFixed(4), mix_S: +sh('S').toFixed(4), mix_O: +sh('O').toFixed(4),
      p_stop: +p_stop.toFixed(4), p_timeout: +p_timeout.toFixed(4), history: hist.meta,
    }));
  }
  const t1 = process.hrtime.bigint();

  const evidenceNote = ctx.derived.missingNote();
  const evidence = {};
  for (const k of LAYERS) {
    const already = lineMentions(ev[k].line, 'not built yet') || lineMentions(ev[k].line, 'unavailable');
    evidence[k] = {
      line: evidenceNote && !already ? `${ev[k].line} (${evidenceNote})` : ev[k].line,
      src: ev[k].src,
    };
  }

  // TASK AK (OWNER_RULES 3.15.2) — the moment this forecast IS ABOUT. Under the LP fold gate a
  // forecast can be published up to 3 s after the block it was anchored on, so the message
  // carries the ANCHOR, not the token's newest swap. With no wait the two are the same value.
  const refBlock = Number.isFinite(ctx.asOf?.block) ? ctx.asOf.block : st.last_block;
  const refTs = Number.isFinite(ctx.asOf?.ts) ? ctx.asOf.ts : st.last_ts;
  /* TASK AM — OWNER_RULES 3.17.5: "Every forecast records its wait time, and task N's replay
   * CHARGES THE TRADER THAT DELAY." `block`/`ts` above are the moment the forecast is ABOUT;
   * these two say when it actually EXISTED.
   *   lp_fold_wait_ms — ms the LP fold gate held this moment before producing it. 0 means it did
   *                     not wait. **null means UNKNOWN** (OWNER_RULES 6.7a) — a caller that did
   *                     not come through `Engine.lpFoldGate` (a backtest, a replay harness) has
   *                     no wait to report, and an unknown delay must not be recorded as no delay.
   *   available_ts    — `ts + lp_fold_wait_ms/1000`: the earliest chain second at which this
   *                     forecast existed. null whenever the wait is unknown. A replay that acts
   *                     at `ts` is acting on a number nobody could have had yet; it acts here. */
  const waitMs = Number.isFinite(ctx.asOf?.wait_ms) ? Math.max(0, Math.round(ctx.asOf.wait_ms)) : null;
  const message = {
    type: 'forecast', v: 1,
    id: `${st.token}:${refBlock}`,
    token: st.token, sym: st.sym, block: refBlock, ts: refTs,
    lp_fold_wait_ms: waitMs,
    available_ts: waitMs === null || !Number.isFinite(refTs) ? null : refTs + waitMs / 1000,
    model_version: CONFIG.MODEL_VERSION, runs: CONFIG.RUNS_FINAL,
    p_target: round(p_target, 4), p_timeout: round(p_timeout, 4), p_stop: round(p_stop, 4),
    p_raw: round(rawFinal, 4), naive: round(naive, 4),
    // OWNER_RULES 3.4 — the momentum-only model the shadow book ranks on ("Momentum trader").
    // `null` when this token's momentum could not be measured, or when the artifact is absent.
    // It is NOT in the invariant: `naive + Σpoints == p_target` is about the base rate alone.
    p_momentum: p_momentum === null ? null : round(p_momentum, 4),
    points: Object.fromEntries(LAYERS.map((k) => [k, round(points[k], 4)])),
    /* OWNER_RULES 3.23.6 / 6.7a — WHICH AGENTS THIS MODEL ACTUALLY USES, DECLARED BY THE MODEL.
     *
     * `cumulativeRaw()` adds one layer at a time and a layer that owns NO declared feature repeats
     * the previous cumulative EXACTLY, so its `points` entry comes out as an arithmetic zero. That
     * zero is indistinguishable on the wire and on the page from "this agent looked and found
     * nothing", and it is not the same statement at all.
     *
     * VERIFIED 2026-09-25 (3.23.6): v2.2 declares 11 features — deployer_prior_t_rate,
     * deployer_buy_share, buy_share_60s, momentum_ln, wallet_good_buyers,
     * wallet_hit_rate_first10, token_age_s, lp_deployer_share, lp_curve_share, on_curve,
     * log_pool_depth_usd — and NONE of them is crew; the crew input was dropped after K3. So a
     * permanent +0.0 on 247,795 of 247,795 forecasts was reporting "measured, contributed nothing"
     * for something never measured at all.
     *
     * This is read from the ARTIFACT's own feature list, never from a version string, so a future
     * model that brings crew back says so by declaring a crew feature and nothing here changes.
     * The agents' EVIDENCE LINES are unaffected: an agent with no model feature still reads the
     * chain and still reports what it saw — it simply casts no vote in this equation. */
    points_unused: LAYERS.filter((k) => !((model.byAgent && model.byAgent[k]) || []).length),
    evidence,
    /* TASK BG / OWNER_RULES 1.13.2 — AS OF THE MOMENT, NOT THE TIP.
     *
     * These two were `st.price_usd` and `st.mcap_usd`: RUNNING values that `applySwap` overwrote
     * on every usable swap, with no reference bound, published on a message stamped with the
     * ANCHOR block. BF §BF.4f measured it — on **2,160 of 5,631 forecasts (38.36%)** the
     * published price was a swap STRICTLY AFTER the anchor, median 16 blocks later, p90 161, max
     * **39,905**, with zero unexplained. `mcap_usd` is the TRADER'S OWN ENTRY GATE
     * (`mcap <= $30,000`), so on 38% of moments the gate was reading the future.
     *
     * They now come from the feature vector, which reads the newest 6.12-usable swap at or before
     * the moment's `(block, log_index)` by binary search over the fold. `null` where no such swap
     * exists, and `null` for the market cap where the supply could not be READ (6.7a).
     *
     * The BLOCK the price came from is NOT added to the wire message: CONTRACT v1 is a closed
     * schema and `test/contract-schema.test.js` fails on an undeclared field. It rides `meta`
     * instead, and from there into the persisted served vector (1.13.3), which is where a parity
     * run needs it. */
    ref_price_usd: refPrice.ref_price_usd, mcap_usd: refPrice.mcap_usd,
    // v1.1 — straight from the final run's own arrival draws. `prob` is the share of the
    // 2,000 runs in which that wallet arrived inside the horizon; `eta_s` is its mean arrival
    // lag over those runs, in seconds from this forecast's `ts`. Empty array when the
    // simulation drew no arrivals (which is the case while follow_edges is unbuilt).
    expected_arrivals: finalRes.arrivals
      .filter((a) => a.wallet)
      .sort((a, b) => b.prob - a.prob)
      .slice(0, CONFIG.MAX_EXPECTED_ARRIVALS)
      .map((a) => ({ wallet: a.wallet, eta_s: round(a.eta_s, 1), prob: round(a.prob, 4) })),
    paths,
  };

  // CONTRACT v1.2 — `outside_training_range`, a BOOLEAN. v2 was fitted on pre-gate reference
  // moments: about the first 2 minutes of a token's life, a median of three swaps in. Task M
  // lets any actively trading token onto the list, so most of the list is older than that and
  // v2 has no demonstrated accuracy there. The field is emitted only when the token's age is
  // actually KNOWN; **absent means unknown, and unknown must render as no label** — an older
  // token silently carrying "inside the range" would be exactly the extrapolation this flag
  // exists to prevent.
  // TASK AI — a single maximum age cannot express OWNER_RULES 3.13's launch set, which has a
  // HOLE in it (60–120 s is deliberately withheld while 0–60 and 120–300 are served). The flag
  // is now "this age is in no band this artifact is served on". For v2, whose artifact declares
  // no bands, `servedBands` is `[[0, training_window_s]]` and the answer is byte-identical to
  // the old `age > trainingWindowS`.
  const age = st.age_s;
  if (age !== null && Number.isFinite(age)) {
    message.outside_training_range = model.servesAge(age) === false;
  }

  // The contract invariant, enforced here rather than hoped for. Under v2 the only source of
  // drift is the 4-decimal rounding of the published numbers.
  const sum = message.naive + LAYERS.reduce((a, k) => a + message.points[k], 0);
  if (Math.abs(sum - message.p_target) > 0.005) {
    const fix = message.p_target - sum;
    message.points.flow = round(message.points.flow + fix, 4);
  }

  return {
    message,
    timing: {
      total_ms: Number(t1 - t0) / 1e6,
      actors: spec.holders.length, arrivals: spec.arrivals.length,
      runs: CONFIG.RUNS_FINAL,
    },
    // not published on the wire; the engine uses it for the "outside training range" flag
    meta: {
      coverage: model.coverage(values),
      values,
      training_window_s: model.trainingWindowS,
      invariant_err: invariantErr,
      // ~~path_tilt~~ REMOVED with the λ tilt itself (OWNER_RULES 4.1). What replaced it is
      // `history`: how many past tokens were comparable, how similar the furthest one was,
      // their outcome counts, how many paths were drawn and why not more.
      history: hist.meta,
      p_momentum,
    },
  };
}

/**
 * Re-base the measured decay curve on the token's current age, so the simulated future starts
 * where the token actually is. Returns null when the curve was not measured.
 */
export function decayFromAge(decay, ageS) {
  if (!decay || !decay.length) return null;
  const k = Math.max(0, Math.min(decay.length - 1, Math.floor((ageS ?? 0) / 60)));
  const base = decay[k];
  if (!(base > 0)) return decay.map(() => 0);
  const out = [];
  for (let i = 0; i < decay.length; i++) {
    const j = k + i;
    out.push(j < decay.length ? decay[j] / base : decay[decay.length - 1] / base);
  }
  return out;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lineMentions = (line, s) => typeof line === 'string' && line.includes(s);
