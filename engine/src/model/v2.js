/**
 * v2 forecaster — the live probability model (task G).
 *
 * WHAT IT IS. A logistic regression over the FOUR pieces of evidence that the corrected,
 * strictly block-bounded audit found are (a) reconstructable as-of the reference block and
 * (b) carry signal out of sample (status/F-signal-test.md, CORRECTED section F.4 PRIMARY):
 *
 *     deployer_prior_t_rate   Scout   shrunk T-rate of the deployer's earlier, ALREADY RESOLVED tokens
 *     deployer_buy_share      Scout   USD share of the pre-reference buying done by the deployer
 *     buy_share_60s           Flow    buy USD / total USD over the last 594 blocks (~60 s)
 *     momentum_ln             Flow    ln( price(now) / price(594 blocks ago) )
 *
 * Measured strictly out of fold on 90,043 rows: AUC 0.6909 +- 0.0019, Brier raw 0.200788,
 * Brier calibrated 0.196249, against a naive 0.218758 — +8.21 % raw / +10.29 % calibrated
 * over a base rate of 0.3227.
 *
 * WHAT IT IS NOT. Crew presence and tier-1 buyer counts are NOT in it: both measured ~0.51 AUC
 * with the direction reversing between folds, and both are built from whole-history inputs that
 * cannot be rebuilt as-of a block. The Crew and Wallets agents therefore contribute exactly
 * ZERO points under v2. That is a measurement, not an oversight.
 *
 * BLOCK WINDOWS, NEVER TIMESTAMP WINDOWS. This chain puts ~10 blocks inside one timestamp
 * second; a ts window was worth about +0.03 AUC of pure illusion in the first run. Every window
 * here is counted in blocks.
 *
 * MISSING FEATURES — TWO REGIMES, DECLARED BY THE ARTIFACT ITSELF.  (task AA §1)
 *
 * v2 imputes a missing feature to the median MEASURED over the whole training set (stored in the
 * artifact), never to a guessed constant, and `coverage` reports which ones were real. That is
 * what v2 was measured under and it stays true of v2.
 *
 * An artifact that carries `"no_impute": true` gets the opposite rule: **a feature that could
 * not be measured means NO FORECAST.** `missingRequired()` names the offenders and
 * src/forecast.js refuses to emit a `forecast` message for that token. This is the single most
 * dangerous failure available in this file — an imputed feature produces a confident-looking
 * probability out of data that does not exist — so the refusal is a hard return, not a warning,
 * and test/wallet-features.test.js withholds each feature IN TURN and asserts nothing is
 * emitted, per feature (REPORTING_RULES 7).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
/* TASK BG / OWNER_RULES 1.13.2 — every definition comes from the ONE library. Nothing below this
 * line computes a feature; the functions in this file adapt the engine's calling convention to
 * the library's and nothing else. */
import {
  flow as libFlow, momentumLn as libMomentumLn, deployerBuyShare as libDeployerBuyShare,
  onCurve as libOnCurve, poolDepthUsd as libPoolDepthUsd, logPoolDepthUsd as libLogPoolDepthUsd,
  tokenAgeS as libTokenAgeS,
} from '../features/inputs.js';
import { deployerPriorAsOf as libDeployerPriorAsOf, priorRate as libPriorRate, resolveBlock } from '../features/deployerprior.js';
import { computeFeatures, assertRanges as assertLibraryRanges } from '../features/vector.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MODEL_PATH = process.env.APTS_V2_MODEL || path.join(HERE, '..', '..', 'model', 'v2.json');

/** Re-export, not a copy: outcome-resolution arithmetic lives in `features/deployerprior.js`. */
export { resolveBlock };

export class V2Model {
  constructor(artifact) {
    this.a = artifact;
    this.features = artifact.features;
    this.byAgent = {};
    for (let i = 0; i < this.features.length; i++) {
      const g = this.features[i].agent;
      (this.byAgent[g] || (this.byAgent[g] = [])).push(i);
    }
  }

  static load(file = MODEL_PATH) {
    return new V2Model(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  get version() { return this.a.model_version; }
  get trainingWindowS() { return this.a.training_window_s; }

  /**
   * The age bands this artifact is served on, as `[lo_s, hi_s)` pairs.  (task AI)
   *
   * v2 has a single maximum age and `forecast_bands_s` is absent, so this reports
   * `[[0, training_window_s]]` and nothing changes for it. v2.2's launch set under
   * OWNER_RULES 3.13 is NOT contiguous — 0–60, 120–300, 300–600, 1800–7200 — so a single
   * maximum cannot express it, and 60–120 s (the band with the HIGHEST measured skill, held
   * back deliberately) would be served by accident if one were used.
   */
  get servedBands() {
    const b = this.a.forecast_bands_s;
    if (Array.isArray(b) && b.length && Array.isArray(b[0])) return b;
    const w = this.a.training_window_s;
    return Number.isFinite(w) ? [[0, w]] : [];
  }

  /**
   * FEATURES THE ARTIFACT DECLARES INERT AT SERVE TIME.  (OWNER_RULES 3.17.3, task AM §2)
   *
   * "The served condition must equal the MEASURED condition... If it differs, align serving to
   * the measurement — never the other way round."
   *
   * `deployer_prior_t_rate` is the case this exists for. It was fitted on a population where
   * 28.1% of moments carried a real deployer prior, and it is INERT live (OWNER_RULES 3.16.3):
   * serving links priors through `contract_creations` (creators) while training grouped by
   * minters, so `prior_n = 0` and the feature is the base rate, the same number for every token.
   * Task AK priced that condition; task AM measured the installed artifact under it. But "inert"
   * was measured as a RATE, not guaranteed as a rule — AM's census of 2,000 launches found
   * **1,997 with `prior_n = 0` and 3 with a real prior**. Three moments in two thousand served a
   * condition nobody has measured, and a rate is not a guarantee: it can drift the day
   * `contract_creations` coverage improves, silently, with nothing objecting.
   *
   * So the artifact NAMES the features it was measured with knocked out, and serving knocks
   * exactly those out. This is not a clamp and not a repair — the value served is the one the
   * measurement used, and 3.17.2 still repairs the feature properly in v2.3. An artifact that
   * names nothing (v2, and v2.2 before this) behaves exactly as it did.
   *
   * IT LIVES IN THE ARTIFACT, NOT IN CODE, for the reason 3.15.4 gives about the band set: a
   * property of how a model was FITTED belongs with the model, and a copy of it in code is a
   * second source that will disagree with the first.
   */
  get serveInertFeatures() {
    const v = this.a.serve_inert_features;
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  }

  /** Is this token's age inside a band this artifact is served on? null when the age is unknown. */
  servesAge(ageS) {
    if (ageS === null || ageS === undefined || !Number.isFinite(ageS)) return null;
    for (const [lo, hi] of this.servedBands) if (ageS >= lo && ageS < hi) return true;
    return false;
  }

  /**
   * PRODUCTION bands — the ages at which this artifact can compute a probability at all.
   * (task AJ, OWNER_RULES 3.15.3)
   *
   * THIS IS NOT THE SERVED SET AND MUST NOT BE CONFUSED WITH IT. OWNER_RULES 3.13d says it in
   * one line: "Producing a band is a separate gate from qualifying it." `servedBands` is the
   * DISPLAY set (`forecast_bands_s`, the single source under 3.15.4); this is the set of ages
   * the model has a calibrator for, i.e. the ages at which `calibrate()` can return a number
   * instead of throwing.
   *
   * IT IS NOT A SECOND BAND LIST. It is read off `calibrator_by_age_band`, which has to exist
   * for the arithmetic to work at all and is not a policy choice; nothing here declares any
   * band. For v2, which has no per-band calibrator, this is `[[0, training_window_s]]` — the
   * same 120 s that `APTS_FORECAST_MAX_AGE_S` pins live today, so v2's behaviour is unchanged.
   *
   * WHY PRODUCTION IS WIDER THAN DISPLAY, and why it has to be:
   *   - OWNER_RULES 3.5  — "The engine keeps producing and grading forecasts internally...
   *     Withhold the display, not the computation."
   *   - OWNER_RULES 3.13 — 60–120 s "is re-tested on forecasts graded after 2026-09-23 and
   *     joins when it passes there". There are no such forecasts if the band is not produced.
   *   - OWNER_RULES 3.15.2 — 120–300 s and 300–600 s must be "re-scored at the newly measured
   *     serve coverage". That coverage is measured on live forecasts in those bands.
   *   - OWNER_RULES 3.14  — live skill per band is what 1.5(a) is read from.
   * Gating production on the served set would make every one of those unmeasurable.
   */
  get producedBands() {
    const byBand = this.a.calibrator_by_age_band;
    if (Array.isArray(byBand) && byBand.length) {
      return byBand
        .filter((b) => Number.isFinite(b.lo_s) && Number.isFinite(b.hi_s))
        .map((b) => [b.lo_s, b.hi_s]);
    }
    const w = this.a.training_window_s;
    return Number.isFinite(w) ? [[0, w]] : [];
  }

  /**
   * May a forecast be PRODUCED for a token of this age? `null` when the age is unknown, and
   * unknown never means yes (OWNER_RULES 3.2's rule, applied to production).
   * A token whose age falls in no produced band gets NO forecast — the correct outcome, not
   * an error (task AJ §3).
   */
  producesAge(ageS) {
    if (ageS === null || ageS === undefined || !Number.isFinite(ageS)) return null;
    for (const [lo, hi] of this.producedBands) if (ageS >= lo && ageS < hi) return true;
    return false;
  }

  /** The oldest age this artifact produces at, for logs and the heartbeat. null when unknown. */
  get maxProducedAgeS() {
    const b = this.producedBands;
    return b.length ? Math.max(...b.map(([, hi]) => hi)) : null;
  }
  get windowBlocks() { return this.a.window_blocks; }
  get shrinkM() { return this.a.shrink_m; }
  get baseRate() { return this.a.dataset.base_rate; }

  /** Raw logistic probability from a {id: value|null} map. Nulls take the stored median. */
  raw(values) {
    let s = this.a.intercept;
    for (const f of this.features) {
      const v = values[f.id];
      const x = (v === null || v === undefined || !Number.isFinite(v)) ? f.impute : v;
      s += f.w * ((x - f.mu) / f.sd);
    }
    return 1 / (1 + Math.exp(-s));
  }

  /**
   * The model's own calibrator: isotonic (PAV) knots fitted on the audit's OUT-OF-FOLD
   * predictions, read with LINEAR interpolation between knots — the same rule CONTRACT
   * section 2b already fixes for the trader's map.
   *
   * Measured on the 90,043 out-of-fold rows: linear Brier 0.194184 vs step 0.194171 (a
   * difference of 1.3e-5), but linear preserves the ranking exactly (AUC 0.6909, identical to
   * the raw score) where the step form collapses every row onto 42 distinct values and reports
   * an inflated 0.6944 purely from tie handling. The watchlist is ORDERED by this number, so
   * the form that does not manufacture ties is the right one.
   */
  /**
   * The calibrator that applies at a given token age.  (task AI, for v2.2)
   *
   * v2 carries ONE calibrator fitted on all its out-of-fold rows. v2.2 carries one PER AGE BAND,
   * fitted on the same replayed population it was trained on, because its bands have base rates
   * from 0.3644 (0–60 s) to 0.1994 (1800–7200 s) and a single map across that range is a map for
   * a population that does not exist. Returns null when the age is unknown or falls in no band —
   * and null is a REFUSAL, not a fallback to the global map, because a probability calibrated on
   * the wrong band is a wrong number that looks right.
   */
  calibratorFor(ageS) {
    const byBand = this.a.calibrator_by_age_band;
    if (!byBand) return this.a.calibrator || null;
    if (ageS === null || ageS === undefined || !Number.isFinite(ageS)) return null;
    for (const b of byBand) {
      if (ageS >= b.lo_s && ageS < b.hi_s) return b;
      if (ageS >= b.hi_s && b.hi_s === byBand[byBand.length - 1].hi_s) return b;   // >= the top band's hi
    }
    return null;
  }

  /** True when this artifact calibrates per age band (and therefore needs an age). */
  get calibratesByBand() { return Array.isArray(this.a.calibrator_by_age_band); }

  calibrate(p, ageS) {
    const cal = this.calibratesByBand ? this.calibratorFor(ageS) : this.a.calibrator;
    if (!cal) {
      if (this.calibratesByBand) {
        throw new Error(`${this.version}: no calibrator for age ${ageS} — refusing to publish an uncalibrated probability`);
      }
      return p;
    }
    const bx = cal.bx || cal.knots_x, by = cal.by || cal.knots_y;
    if (!bx || !bx.length) return p;
    if (p <= bx[0]) return by[0];
    for (let i = 1; i < bx.length; i++) {
      if (p <= bx[i]) {
        const span = bx[i] - bx[i - 1];
        if (!(span > 0)) return by[i];
        return by[i - 1] + ((p - bx[i - 1]) / span) * (by[i] - by[i - 1]);
      }
    }
    return by[by.length - 1];
  }

  /**
   * Cumulative RAW probabilities in the CONTRACT's fixed attribution order
   * (baseline, +Scout, +Crew, +Wallets, +Flow). A layer that owns no feature repeats the
   * previous value exactly, so its `points` entry comes out as a true zero.
   */
  cumulativeRaw(values, layers) {
    const on = new Set();
    const out = [this.raw({})];                       // baseline: every feature at its median
    for (const layer of layers) {
      for (const i of (this.byAgent[layer] || [])) on.add(this.features[i].id);
      const sub = {};
      for (const id of on) sub[id] = values[id];
      out.push(this.raw(sub));
    }
    return out;
  }

  /**
   * Does this artifact forbid imputation? Declared BY THE ARTIFACT, not by the caller, so an
   * artifact can never be loaded into a code path that quietly relaxes its own rule. Absent is
   * `false`, which keeps v2 behaving exactly as it was measured.
   */
  get noImpute() { return this.a.no_impute === true; }

  /**
   * The ids of the declared features this token has no measured value for.
   * Always `[]` for an artifact that permits imputation — the caller does not decide.
   */
  missingRequired(values) {
    if (!this.noImpute) return [];
    const out = [];
    for (const f of this.features) {
      const v = values ? values[f.id] : undefined;
      if (v === null || v === undefined || !Number.isFinite(v)) out.push(f.id);
    }
    return out;
  }

  /** Which features were actually measured for this token, and which took the stored median. */
  coverage(values) {
    const out = {};
    for (const f of this.features) {
      const v = values[f.id];
      out[f.id] = (v === null || v === undefined || !Number.isFinite(v)) ? 'imputed' : 'measured';
    }
    return out;
  }
}

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * FEATURES — ADAPTERS ONLY. THE DEFINITIONS LIVE IN `src/features/`.
 *
 * TASK BG / OWNER_RULES 1.13.2: "No second implementation of any feature may exist anywhere."
 * Every function below used to CONTAIN a definition, and the training extraction contained
 * another copy of the same definition, and task BF measured 11 of 17 comparable inputs
 * disagreeing between them. The bodies are gone. What is left adapts the engine's `(st, refBlock)`
 * calling convention to the library's `(fold, ref)` one and contains NO ARITHMETIC — a shim that
 * only renames its arguments cannot drift from the thing it calls.
 *
 * `st.fold` is the `FeatureFold`; `src/state/tokens.js applySwap` feeds it every swap it feeds
 * `st.swaps`. **No feature reads `st.swaps`**, which is what keeps the 600-row display cap out of
 * a model input (BF §BF.4b).
 * ═══════════════════════════════════════════════════════════════════════════════════════ */

/** The reference point as the library wants it. `log_index` null means the whole block. */
function refOf(st, refBlock, refLogIndex, refTs) {
  const b = Number.isFinite(refBlock) ? refBlock : st.last_block;
  const t = Number.isFinite(refTs) ? refTs : st.last_ts;
  return { block: b, log_index: Number.isFinite(refLogIndex) ? refLogIndex : null, ts: t };
}

/** ADAPTER — `buy_share_60s`, `momentum_ln`, `n60`. Definition: `features/inputs.js`. */
export function flowFeatures(st, windowBlocks, refBlock, refLogIndex) {
  const ref = refOf(st, refBlock, refLogIndex);
  if (!Number.isFinite(ref.block)) return { buy_share_60s: null, momentum_ln: null, n60: null };
  const f = libFlow(st.fold, ref, windowBlocks);
  return { buy_share_60s: f.buy_share_60s, momentum_ln: libMomentumLn(st.fold, ref, windowBlocks), n60: f.n60 };
}

/** ADAPTER — `deployer_buy_share`. Definition: `features/inputs.js`. */
export function deployerBuyShare(st, refBlock, refLogIndex) {
  const ref = refOf(st, refBlock, refLogIndex);
  if (!Number.isFinite(ref.block)) return null;
  return libDeployerBuyShare(st.fold, ref);
}

/** ADAPTER — `on_curve`. Definition: `features/inputs.js`. */
export function onCurve(st, refBlock, refLogIndex) {
  const ref = refOf(st, refBlock, refLogIndex);
  if (!Number.isFinite(ref.block)) return null;
  return libOnCurve(st.fold, ref);
}

/** ADAPTER — `pool_depth_usd`. Definition: `features/inputs.js`. */
export function poolDepthUsd(st, refBlock, refLogIndex) {
  const ref = refOf(st, refBlock, refLogIndex);
  if (!Number.isFinite(ref.block)) return null;
  return libPoolDepthUsd(st.fold, ref);
}

/** ADAPTER — `log_pool_depth_usd`. Definition: `features/inputs.js`. */
export function logPoolDepthUsd(st, refBlock, refLogIndex) {
  const ref = refOf(st, refBlock, refLogIndex);
  if (!Number.isFinite(ref.block)) return null;
  return libLogPoolDepthUsd(st.fold, ref);
}

/** ADAPTER — `token_age_s`. Definition: `features/inputs.js`. */
export function tokenAgeS(st, refTs) {
  const t = Number.isFinite(refTs) ? refTs : st.last_ts;
  return libTokenAgeS(t, st.deploy_ts);
}

/**
 * ADAPTER — the deployer prior. Definition: `features/deployerprior.js`.
 *
 * THE SHAPE OF THIS ONE CHANGED AND THAT IS THE POINT. It used to ask
 * `reader.deployerHistory(st.deployer, …)` where `st.deployer` came from the deploy signal's
 * `probable_deployer` — the MINT transaction's sender, which is a different actor from the
 * creation transaction's sender (6.6a) and does not appear in `contract_creations.deployer` at
 * all. BF measured the result: live `prior_n == 0` on 5,631 of 5,631 moments, with
 * `deployerHistory` returning 0 earlier tokens on 5,398 of them, against a training side that
 * had `prior_n > 0` on 1,592 because it attributed launches through `tokens.probable_deployer` —
 * an UNBOUNDED field `model/deployer.js` throws on.
 *
 * Now both sides pass the SHARED `resolveDeployer` result (6.6a) and get UNKNOWN — null, never 0
 * — wherever the earlier-token set cannot be enumerated as of the block.
 */
export async function deployerPriors(st, { reader, derived, collection }, asOf) {
  if (!derived || !derived.available.token_outcomes) {
    return { prior_n: null, prior_T: null, prior_known: 0, candidates: 0, why: 'token_outcomes unavailable' };
  }
  const r = await libDeployerPriorAsOf(reader, st.deployer_resolution || null, st.token, asOf, collection);
  return { ...r, candidates: 0 };
}

/** Re-export, not a copy: shrinkage is the model's business and it lives in one place. */
export { libPriorRate as priorRate };

/**
 * OWNER_RULES 6.7 — every feature declares a valid range and extraction FAILS LOUDLY outside it.
 *
 * The range travels with the ARTIFACT (`valid_range` on each feature), not with this file, so an
 * artifact cannot be loaded into a code path that quietly relaxes its own rule. A value outside
 * its declared range THROWS: it is a bug in the feature, and a bug in a feature must not be able
 * to reach a published probability. `null` is not a range violation — it is unknown, and
 * `missingRequired()` decides what unknown means.
 */
export class FeatureRangeError extends Error {
  constructor(msg) { super(msg); this.name = 'FeatureRangeError'; this.code = 'APTS_FEATURE_RANGE'; }
}
export function assertFeatureRanges(model, values) {
  let checked = 0;
  for (const f of model.features) {
    const r = f.valid_range;
    if (!Array.isArray(r) || r.length !== 2) continue;
    const v = values[f.id];
    if (v === null || v === undefined) continue;
    if (!Number.isFinite(v)) {
      throw new FeatureRangeError(`${f.id} = ${v} is not a finite number (declared range [${r[0]}, ${r[1]}])`);
    }
    checked++;
    if (v < r[0] || v > r[1]) {
      throw new FeatureRangeError(`${f.id} = ${v} is outside its declared valid range [${r[0]}, ${r[1]}]`);
    }
  }
  return checked;
}

/**
 * Every feature value the LOADED artifact declares, for one token, as of one point in the chain.
 *
 * The wallet features cost one grouped read of `wallet_positions` per forecast, so they are
 * computed only when the loaded artifact actually declares them: v2 declares four features and
 * pays for four. Nothing is imputed here — a feature that could not be measured comes back
 * `null`, and what happens next is `model.missingRequired()`'s decision, not this function's.
 */
/** Why the LP share was refused, counted across every forecast — see engine heartbeat `lp.why`. */
export const lpWhy = {};
/**
 * OWNER_RULES 3.17.3 — how often serving had to be pulled back onto the measured condition.
 * `{ <feature>: { forced, seen } }`: `seen` is every forecast the artifact declared the feature
 * inert for, `forced` the subset where the live value was NOT already the measured one. A
 * `forced` that stays at 0 means live and measured already agreed; a `forced` that climbs is the
 * feature coming back to life, which is a thing the lead should see rather than infer.
 * Reported on the engine heartbeat as `serve_inert`.
 */
export const serveInert = {};
/**
 * EVERY MODEL INPUT FOR ONE TOKEN AS OF ONE MOMENT — THROUGH THE SHARED LIBRARY.
 *
 * TASK BG / OWNER_RULES 1.13.2, 1.13.3. This function no longer computes anything. It builds the
 * library's context from the engine's `TokenState`, calls `features/vector.js computeFeatures()`
 * — the SAME call the training extraction makes — and hands back:
 *
 *   `values`   the artifact's declared features, under the artifact's own names
 *   `vector`   THE WHOLE SUPERSET the library produces, plus its diagnostics. **This is what the
 *              engine persists (1.13.3).** BF could compare only 17 of BC's 31 inputs because the
 *              rest had no serving implementation; recording the superset is what stops a future
 *              model declaring an input that has never once been compared.
 *
 * WHAT IS DELIBERATELY NOT HERE ANY MORE: `walletPrior`. The block-stamped wallet-prior record is
 * built from `wallet_positions` and REFRESHED from it, so it inherits the mutability BF measured
 * (§BF.4h: one wallet's prior closed count read 76, 75, 74 at a FIXED reference block). The
 * library's `closeSource` is the replacement, and until an append-only close log exists it
 * REFUSES — see `features/walletasof.js` for the measured cost of building one. The argument is
 * still accepted so no caller breaks, and it is ignored; that is recorded here rather than left
 * to be discovered.
 */
export async function computeV2Features(st, { reader, derived, collection, model, closeSource, priorCache }, asOf) {
  // TASK AK (OWNER_RULES 3.15.2) — ONE reference moment for every feature, taken once. TASK BG
  // adds `log_index` to it: on a chain with several swaps in a block, a block is not a moment,
  // and 1.13.2 requires prices and market caps to come only from swaps at or before the moment's
  // block AND log_index.
  const ref = {
    block: asOf && Number.isFinite(asOf.block) ? asOf.block : st.last_block,
    log_index: asOf && Number.isFinite(asOf.log_index) ? asOf.log_index : null,
    ts: asOf && Number.isFinite(asOf.ts) ? asOf.ts : st.last_ts,
  };
  const haveOutcomes = Boolean(derived && derived.available && derived.available.token_outcomes);
  const out = await computeFeatures({
    token: st.token,
    fold: st.fold,
    lp: st.lpFold,
    deployer: st.deployer_resolution || null,
    closeSource: closeSource || null,
    supply: st.supply,
    supplySource: st.supply_source,
    deployTs: st.deploy_ts,
    reader: haveOutcomes ? reader : null,
    collection,
    priorCache: priorCache || null,
    baseRate: model.baseRate,
    shrinkM: model.shrinkM,
    windowBlocks: model.windowBlocks,
  }, ref);

  // the LP refusal counters the heartbeat publishes, kept where the engine already reads them
  const w = out.diag.lp_why;
  if (w) lpWhy[w] = (lpWhy[w] || 0) + 1; else lpWhy.measured = (lpWhy.measured || 0) + 1;

  /* OWNER_RULES 3.17.3 — SERVE THE CONDITION THAT WAS MEASURED. An artifact that declares a
   * feature inert was scored with that feature held at its measured value, so serving it live
   * would be serving a different model. It is ONE INPUT held at the value it was measured at, not
   * a clamp on a probability (3.17.1 forbids that).
   *
   * TASK BG NOTE, and it is a change of meaning: the measured condition for
   * `deployer_prior_t_rate` was `prior_n = prior_T = 0`, which made `priorRate` return the base
   * rate. The library now returns null there, because a prior nobody could enumerate is UNKNOWN
   * and not "exactly average" (6.7a). Holding it inert therefore means holding it at the BASE
   * RATE explicitly, and the counter says how often that had to override a real value. */
  const values = {};
  for (const f of model.features) {
    values[f.id] = Object.prototype.hasOwnProperty.call(out.values, f.id) ? out.values[f.id] : null;
  }
  for (const id of model.serveInertFeatures) {
    if (!Object.prototype.hasOwnProperty.call(values, id)) continue;
    const c = serveInert[id] || (serveInert[id] = { seen: 0, forced: 0 });
    c.seen++;
    const inertValue = id === 'deployer_prior_t_rate' ? model.baseRate : values[id];
    if (values[id] !== inertValue) { c.forced++; values[id] = inertValue; }
  }

  // OWNER_RULES 6.7 — a value outside its declared range stops here and does not become a
  // probability. Both the ARTIFACT's ranges and the LIBRARY's are checked: the artifact's travel
  // with the model, the library's travel with the definition, and neither is allowed to be the
  // only one.
  assertLibraryRanges(out.values);
  assertFeatureRanges(model, values);

  return {
    values,
    vector: out,
    priors: { prior_n: out.values.deployer_prior_n, prior_T: out.values.deployer_prior_T,
      prior_known: out.values.deployer_prior_known },
    flow: { n60: out.values.n60, buy_share_60s: out.values.buy_share_60s, momentum_ln: out.values.momentum_ln },
    wallets: out.diag.wallets,
    lp: { lp_deployer_share: out.values.lp_deployer_share, lp_curve_share: out.values.lp_curve_share },
    price: { ref_price_usd: out.values.ref_price_usd, mcap_usd: out.values.mcap_usd,
      price_block: out.diag.price_block, price_source: out.diag.price_source },
  };
}
