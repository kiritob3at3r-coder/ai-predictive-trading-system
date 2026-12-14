'use strict';
/**
 * THE ONE FUNCTION THAT DECIDES WHETHER A PROBABILITY MAY BE SHOWN.   (task Y §1, §1b)
 *
 * Every public surface that could print a probability asks exactly this function, and none of
 * them decides anything for itself:
 *
 *   - `GET /api/state`          src/index.js  state()
 *   - `GET /api/token/:address` src/api/tokenview.js
 *   - `GET /api/forecast/:token` src/api/rest.js   (the full path set — the same probability,
 *                                                   wearing 220 paths)
 *   - the browser stream        src/index.js  engine.on('forecast') and sweepVisibility()
 *
 * WHY ONE FUNCTION. The same process was caught disagreeing with itself: at one instant
 * `/api/state` shipped `p_target 0.1958` **with** `outside_training_range: true` while
 * `/api/token` answered `forecast: null, forecast_withheld: "outside training range"`. The page
 * suppressed it, so the page obeyed OWNER_RULES 3.1 and the wire did not. With one function
 * there is only one answer to give.
 *
 * WHY IT IS EVALUATED AT SERVE TIME, ON THE TOKEN'S CURRENT AGE.  (task Y §1b)
 * `engine/src/engine.js forecastable()` gates PRODUCTION: `age <= FORECAST_MAX_AGE_S`, checked
 * once, at the moment the forecast is made. Nothing re-evaluated it afterwards, so a forecast
 * computed legitimately at 52 s kept being served — unflagged, `outside_training_range: false` —
 * as the token aged past 120 s. VERIFIED on the live server 2026-09-23 from one /api/state:
 * 道赢 age_now 550 s, forecast made at age 120 s, p_target 0.2379, flag false. That is the
 * owner's screenshot (grokcat, 3m04s old, 55%). The gate stops NEW forecasts; it never withdrew
 * or re-flagged old ones. So this function never reads the flag the engine stamped at production
 * time — it recomputes from `deployTs` and the CURRENT `nowTs` on every call.
 *
 * Task V measured what a stale forecast is actually worth, scored against each band's own base
 * rate, no refitting: AUC 0.6655 at 60 s, 0.5817 at 120 s, 0.4025 at 300 s, 0.3784 at 600 s,
 * 0.3305 at 1800 s. Past five minutes the ranking is INVERTED — a stale forecast is not merely
 * old, it is worse than a coin.
 *
 * THE GLOBAL WITHHOLD (owner, 2026-09-23, after task V).
 * v2 scores -9.8% to -31.8% skill on the watchlist population *even inside 120 s*, so for now
 * NO probability is published on any public surface, in band or out of it. That is ONE switch —
 * `config.forecastDisplay.withhold` — and the v2.1 install flips it back; it is not a scatter of
 * conditions. **The engine keeps producing and grading v2 forecasts**: withholding the display
 * is not withholding the measurement, and live in-band skill must keep being measured because it
 * is condition (a) of OWNER_RULES 1.5. Grading, `calls` and the accuracy panel are untouched.
 *
 * FAIL CLOSED. An unknown deploy time, an unknown training window, a missing forecast — each is
 * "we cannot assert this is inside the validated range", and OWNER_RULES 3.2 is explicit that
 * absent means UNKNOWN and never "inside". Unknown withholds.
 *
 * A HARD ZERO IS NOT A PROBABILITY.  (OWNER_RULES 3.17.1, owner 2026-09-24; task AM §1)
 * v2.2's per-band calibrators are isotonic and every band's first knot has `y = 0`, so any raw
 * score at or below that knot calibrates to EXACTLY zero. Measured on the artifact's own
 * out-of-fold predictions: **4.83% of 0-60 s moments calibrate to exactly 0, and 18.93% of those
 * actually reached +50% first** (VERIFIED independently by task AJ and by the lead). "0%" is not
 * a small number, it is the claim that the thing cannot happen, and it is false about roughly one
 * moment in five it is made about. So an exactly-zero `p_target` is WITHHELD on every public
 * surface, through this one function, exactly like every other reason.
 *
 *   - NOTHING IS CLAMPED OR FLOORED. 3.17.1 forbids it in terms: replacing a false number with an
 *     invented one is not a fix, and it would serve a population different from the one the band
 *     was qualified on (OWNER_RULES 3.10). v2.3 replaces the calibrator instead.
 *   - THE MOMENT IS STILL GRADED. The trader's books see every forecast BEFORE any of this
 *     (src/index.js `engine.on('forecast')` hands it to `books()` first), so live skill goes on
 *     being measured — OWNER_RULES 1.5(a). This withholds the display, not the measurement.
 *   - A `p_target` THAT IS NOT A FINITE NUMBER IS ALSO WITHHELD, for the same reason unknown
 *     withholds everywhere else in this file. It cannot happen today; it is fail-closed, not a
 *     diagnosis, and test/forecastvisibility.test.js makes both branches fire.
 */

/** The reasons a probability is not shown. One string per reason; the page maps it to a label. */
const REASONS = {
  MODEL_UPDATE: 'model_update',
  NO_FORECAST: 'no_forecast',
  RANGE_UNKNOWN: 'training_range_unknown',
  OUTSIDE_RANGE: 'outside_training_range',
  // OWNER_RULES 3.17.1 — the calibrator said exactly 0, which is a certainty claim.
  ZERO_PROBABILITY: 'zero_probability',
  /* OWNER_RULES 3.19 — this forecast was produced for a DIFFERENT age band than the one the
   * token is in now, so the number on offer came out of another band's calibrator. */
  STALE_FOR_BAND: 'stale_for_band',
  /* OWNER_RULES 6.18 — the CHAIN DATA behind every forecast is older than the freshness
   * threshold. Nothing token-specific is wrong; the whole picture is late, so no probability on
   * any surface is a claim about the market as it stands. Production and grading continue. */
  DATA_DELAYED: 'data_delayed',
  /* OWNER_RULES 3.21/3.21a/3.21c — THE LAUNCH-TIME SCAM SCORE SAID SO.
   *
   * This is a REFUSAL, and it is the odd one out in this table: every other entry here means
   * "we have no number we are willing to stand behind". This one means **we have a finding**.
   * The token stays VISIBLE, carries a red label, and the label NAMES ITS EVIDENCE — the
   * launcher, the deployer, the funded buyers, the airdropped holders — so a reader can check
   * the claim rather than trust it.
   *
   * It must never be collapsed into MODEL_UPDATE (3.5/3.17.1) or DATA_DELAYED (6.18). Three
   * different reasons, three different meanings:
   *   model_update  — we are not publishing probabilities at all right now
   *   data_delayed  — the chain data behind every probability is late
   *   scam_launch   — we looked at this token's birth and we are refusing it, here is why
   * A reader who cannot tell them apart learns the wrong thing from all three. */
  SCAM_LAUNCH: 'scam_launch',
  /* TASK AG / OWNER_RULES 5.6, 2.1 — THE TOKEN'S FATE ENDED IT.
   *
   * A FIFTH distinct reason, and it is distinct on purpose. There are now five refusals and
   * each answers a different question:
   *   model_update  — we are not publishing probabilities at all right now (3.5/3.17.1)
   *   data_delayed  — the chain data behind every probability is late (6.18)
   *   scam_launch   — we looked at this token's BIRTH and refused it (3.21c)
   *   under_review  — this RANGE of the calibration is not trustworthy (3.22b)
   *   token_fate    — this token's LIFE ended: its liquidity was pulled, or the deployer or an
   *                   insider sold out. The forecast is not late, not suppressed and not under
   *                   review — it is void, and it is never coming back.
   * Folding this into any of the other four would tell the reader the wrong thing in the one
   * place the page has to be exact: "model update in progress" over a rugged token promises a
   * forecast that will never arrive, which is 3.21c's complaint about scam_launch, again.
   *
   * THE STATES THAT VOID, AND THE ONES THAT DO NOT. `rugged`, `dev_dump` and `insider_dump`
   * void. `dumped` removes the token from the watchlist with its own label but does NOT void:
   * it is a statement about a price falling away from its peak, not a finding about the people
   * behind the token, and the model is entitled to price a falling market. `lp_trim` and
   * `dev_large_sell` neither remove nor void — they are findings worth showing (5.1, 5.3).
   * `stale` and `stillborn` are rung-0 and REVERSIBLE (5.5, 5.13) and are not fate refusals at
   * all; quiet is the watchlist's 60 s rule (2.1), a different threshold for a different thing. */
  TOKEN_FATE: 'token_fate',
  // fail-closed: a p_target that is not a finite number cannot be published either.
  /* OWNER_RULES 3.22b — the calibration above 0.40 is INVERTED, not merely imprecise: 654 live
   * calls said 43.5% and 2.8% happened, and the inversion survives inside a single age band.
   * Until that is explained, a number in that range is not a probability we can stand behind.
   * A DISTINCT fourth reason: never collapsed into model_update, data_delayed or scam_launch. */
  UNDER_REVIEW: 'under_review',
  UNREADABLE: 'probability_unreadable'
};

/** Exactly what the page prints. Kept here so every surface names the same thing. */
/* OWNER_RULES 3.25 — the p >= 0.40 withhold is LIFTED. 3.22b is discharged: the inversion was a
 * measurement artefact (3.22d/3.24), and the residual miscalibration exists at EVERY level, so
 * suppressing one band would misrepresent the scale rather than protect anyone. The Accuracy page
 * now discloses the whole 3.14 reliability table instead.
 * The MECHANISM stays, off by default, so it can be re-armed without being rebuilt — set
 * `forecastDisplay.underReviewFrom` to a number to arm it. `null` means no threshold. */


/**
 * TASK AG — the fates that VOID a forecast. The display side of the split (OWNER_RULES 5.12).
 *
 * The engine's `engine/src/state/fate.js WATCHLIST_FATES` decides which fates REMOVE a token
 * from the watchlist; this decides which of them void a PROBABILITY. They are two questions and
 * they live with the thing that owns each — the watchlist is the engine's, the display is this
 * one function's — and `test/fatevisibility.test.js` imports the engine's table and asserts the
 * two agree, so they cannot drift apart silently.
 *
 * Nothing else in this file may test a fate state by name.
 */
const FATE_VOIDS = new Set(['rugged', 'dev_dump', 'insider_dump']);

/** Does this fate state void a forecast? An unknown or absent state does NOT (6.7a). */
function fateVoids(fate) {
  return Boolean(fate && typeof fate.state === 'string' && FATE_VOIDS.has(fate.state));
}

const LABELS = {
  model_update: 'no forecast: model update in progress',
  no_forecast: null,
  training_range_unknown: 'no forecast: training range unknown',
  outside_training_range: 'no forecast: outside training range',
  zero_probability: 'no forecast: the model returned 0%',
  stale_for_band: 'no forecast: this token has moved to an age the last forecast was not made for',
  data_delayed: 'no forecast: chain data is delayed',
  scam_launch: 'scam launch: no forecast',
  under_review: 'no forecast: this range is under review',
  // TASK AG — the state itself is carried beside the reason (`token_fate.state`) and the page
  // prints it, so this sentence says what happened without pretending to know which fate it was.
  token_fate: 'no forecast: this token’s fate ended it',
  probability_unreadable: 'no forecast: the probability could not be read'
};

const fin = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * The launch moment of a token the trader is holding, from the ENGINE's own numbers.
 *
 * The CONTRACT `token` message carries `ts` (the chain second the row is as of) and `age_s`
 * (`last_ts - deploy_ts`, engine/src/state/tokens.js:60), so the deploy second is their
 * difference — read, not assumed, and the same quantity the engine's own gate uses.
 * Returns null when either is missing, and null means UNKNOWN.
 */
function deployTsOf(tok) {
  if (!tok) return null;
  /* TASK AM — READ IT, DO NOT RECONSTRUCT IT.  (OWNER_RULES 3.19, and rule 2 of REPORTING_RULES:
   * never assume a value that can be read.)
   *
   * The subtraction below is only correct when `ts` and `age_s` refer to the SAME instant. They
   * did not: `age_s` is `last_ts - deploy_ts`, the age at the token's last TRADE, while `ts` was
   * whatever the engine's caller passed — and `Engine.considerGate` passed the chain HEAD. On
   * every gate broadcast the reconstructed deploy second was LATE by the token's quiet gap, so
   * the serve-time age was UNDERSTATED by that gap. MEASURED on a shadow, 1,408 served rows:
   * 22 of them produced a NEGATIVE age-at-production, which is only possible if the deploy
   * second is wrong.
   *
   * The engine knows `deploy_ts` exactly and now sends it (CONTRACT `token.deploy_ts`,
   * additive). The difference stays as a fallback for an engine that does not, and it is a
   * fallback, not the rule. */
  if (fin(tok.deploy_ts)) return tok.deploy_ts;
  if (!fin(tok.ts) || !fin(tok.age_s)) return null;
  return tok.ts - tok.age_s;
}

/**
 * @param {object}  input
 * @param {object|null} input.forecast   the forecast the trader currently holds, or null
 * @param {number|null} input.deployTs   the token's `token_deployed` second (unknown = null)
 * @param {number|null} input.nowTs      chain NOW — the clock the age is measured against
 * @param {number|null} input.trainingWindowS  the validated range, READ from the model
 * @param {Array<[number,number]>|null} input.bands  the age bands the model is SERVED on, READ
 *        from the artifact's `forecast_bands_s`. When present these govern and
 *        `trainingWindowS` is not consulted; when absent the single window governs.
 * @param {boolean} input.withhold       the global withhold switch
 * @returns {{show:boolean, reason:string|null, label:string|null,
 *            outside_training_range:boolean|null, age_s:number|null}}
 */
function forecastVisibility(input) {
  const inp = input || {};
  const deployTs = fin(inp.deployTs) ? inp.deployTs : null;
  const nowTs = fin(inp.nowTs) ? inp.nowTs : null;
  const win = fin(inp.trainingWindowS) && inp.trainingWindowS >= 0 ? inp.trainingWindowS : null;
  /* TASK AI — OWNER_RULES 3.13's launch set is NOT contiguous: 0–60, 120–300, 300–600,
   * 1800–7200 s, with 60–120 s deliberately withheld between two served bands. `age <= window`
   * cannot express a hole, and used on this set it would publish exactly the band the owner held
   * back. When the artifact declares bands they decide; otherwise nothing changes for v2. */
  const bands = Array.isArray(inp.bands) && inp.bands.length
    && inp.bands.every((b) => Array.isArray(b) && b.length === 2 && fin(b[0]) && fin(b[1]))
    ? inp.bands : null;

  // The token's age AT SERVE TIME. Never the age the forecast was made at.
  const age = deployTs !== null && nowTs !== null ? Math.max(0, nowTs - deployTs) : null;
  // The CONTRACT v1.2 flag, recomputed. null = unknown, and unknown is never "inside".
  const oor = age === null ? null
    : (bands ? !bands.some(([lo, hi]) => age >= lo && age < hi)
             : (win === null ? null : age > win));

  const out = (show, reason) => ({
    show,
    reason: reason || null,
    label: reason ? LABELS[reason] : null,
    /* 3.21: "the label must name its evidence". The reason alone is an assertion; the evidence is
     * what makes it checkable, so it travels WITH the reason and cannot be separated from it. */
    scam_launch: reason === REASONS.SCAM_LAUNCH && inp.scamLaunch ? {
      score: inp.scamLaunch.score ?? null,
      flag_at: inp.scamLaunch.flag_at ?? null,
      components: inp.scamLaunch.components ?? null,
      unknowns: inp.scamLaunch.unknowns ?? null,
      evidence: inp.scamLaunch.evidence ?? null,
      /* OWNER_RULES 3.21e — the union's second half, and WHICH half fired. It travels here for
       * exactly the reason the rest of this object does: the reason alone is an assertion, and the
       * evidence is what makes it checkable. A family flag whose "N copies, X% rugged" line did
       * not reach the page would be a refusal the reader cannot check — which is 3.21's whole
       * complaint. STILL ONE REASON: `scam_launch`, not a second one (3.21e). */
      af_flagged: inp.scamLaunch.af_flagged ?? null,
      family_flagged: inp.scamLaunch.family_flagged ?? null,
      flagged_by: inp.scamLaunch.flagged_by ?? null,
      family: inp.scamLaunch.family ?? null
    } : null,
    /* TASK AG — the same discipline as `scam_launch` above: the reason alone is an assertion,
     * and the evidence is what makes it checkable. The fate's state, the block it was decided
     * at and THE TRANSACTION travel with the refusal and cannot be separated from it. `set`
     * names which fate set said so, because there is more than one and the reader is split
     * (5.12) — a label with no set is a claim with no provenance. */
    token_fate: reason === REASONS.TOKEN_FATE && inp.tokenFate ? {
      state: inp.tokenFate.state ?? null,
      block: inp.tokenFate.block ?? null,
      ts: inp.tokenFate.ts ?? null,
      tx: inp.tokenFate.tx ?? null,
      tx_link: inp.tokenFate.tx_link ?? null,
      actor: inp.tokenFate.actor ?? null,
      set: inp.tokenFate.set ?? null
    } : null,
    outside_training_range: oor,
    age_s: age,
    band: (bands && age !== null) ? (bands.find(([lo, hi]) => age >= lo && age < hi) || null) : null
  });

  /* 0. OWNER_RULES 3.21c — THE SCAM REFUSAL OUTRANKS EVERY OTHER REASON, INCLUDING THE WITHHOLD.
   *
   * It is placed first deliberately. Every reason below it is a TRANSIENT property of the system:
   * the withhold lifts, the data catches up, the token ages into a served band. This one is a
   * PERMANENT property of the token, fixed at block 0 and computed from its creation transaction
   * — it will never resolve into a probability. Showing "model update in progress" over a scam
   * launch would promise a forecast that is never coming, and would hide the one thing on the
   * page actually worth reading.
   *
   * `scamLaunch` is a three-state input and the third state is load-bearing (OWNER_RULES 6.7a):
   *   {flagged:true,...}   -> refuse, and publish the evidence
   *   {flagged:false}      -> scored, and it is clean. Serve normally.
   *   null / undefined     -> NOT YET SCORED. **Unknown, and unknown is not a finding.**
   * We do NOT refuse on an unknown. A refusal is an accusation, and this one names a deployer by
   * address on a public page; making it without evidence is worse than making it late. Note this
   * is the opposite direction from the fail-closed rules below — and deliberately so: those
   * withhold a NUMBER when unsure, this withholds an ACCUSATION when unsure. */
  const scam = inp.scamLaunch;
  if (scam && scam.flagged === true) return out(false, REASONS.SCAM_LAUNCH);

  /* 0b. TASK AG / OWNER_RULES 5.6 — THE TOKEN'S FATE, second only to the scam refusal.
   *
   * It sits above the withhold for the same reason scam_launch does: every reason below is a
   * TRANSIENT property of the system — the withhold lifts, the data catches up, the token ages
   * into a served band — while a rug is a permanent property of the token. A probability for a
   * token whose liquidity has been pulled is not late, it is void, and saying "model update in
   * progress" over it would promise a number that is never coming.
   *
   * It is below the scam refusal because the scam finding is about the token's BIRTH and is
   * fixed at block 0, so it is the earlier and stronger statement; when both apply, the reader
   * is better served by "we refused this at launch" than by "and then it rugged".
   *
   * `tokenFate` is three-state, and the third state is load-bearing (OWNER_RULES 6.7a):
   *   {state:'rugged'|…}   a fate that voids -> refuse, and publish the evidence
   *   {state:'dumped'|…}   a fate that does NOT void -> serve normally
   *   null / undefined     NO FATE ROW. **Alive by absence, not alive by assertion.** We do not
   *                        refuse, and we do not invent an `alive` to justify serving either.
   * A state on the pointer's `unpublished_states` list never reaches here: it is withheld whole
   * by the reader (5.13), so this function is never asked to refuse on a label the page may not
   * even name. */
  if (fateVoids(inp.tokenFate)) return out(false, REASONS.TOKEN_FATE);

  // 1. The global withhold outranks everything else: no probability anywhere, in band or out.
  if (inp.withhold) return out(false, REASONS.MODEL_UPDATE);
  /* OWNER_RULES 6.18: fail closed on stale data. `dataDelayed` is the engine's freshness verdict as
   * held by src/chainhealth.js, which reports an absent or aged-out reading as NOT healthy. It sits
   * here — above every token-specific test — because staleness is a property of the whole picture,
   * not of one token, and an UNKNOWN verdict must withhold exactly like a stale one. */
  if (inp.dataDelayed === true) return out(false, REASONS.DATA_DELAYED);
  // 2. Nothing to show is not a withholding — it is simply no forecast, and carries no label.
  if (!inp.forecast) return out(false, REASONS.NO_FORECAST);
  // 3. Fail closed on unknown: an age or a window we cannot read cannot be asserted in range.
  if (oor === null) return out(false, REASONS.RANGE_UNKNOWN);
  // 4. OWNER_RULES 3.1, on the CURRENT age.
  if (oor) return out(false, REASONS.OUTSIDE_RANGE);
  /* 4b. OWNER_RULES 3.19 — A FORECAST MAY ONLY BE SERVED IN THE BAND IT WAS PRODUCED FOR.
   *
   * Rule 3 above asks "is the token's age in a served band NOW". With a contiguous window that
   * was the whole question: age only ever leaves the window, and leaving withholds. **The served
   * set is not contiguous** (0–60, 120–300, 1800–7200), and that turns "leaving" into
   * "crossing" — a token that stops trading at 105 s keeps its last forecast, is correctly
   * withheld through the 60–120 s hole, and then RE-ENTERS a served band at 120 s and starts
   * publishing that same stale number again, under a band it was never fitted for. v2.2
   * calibrates PER AGE BAND, so a probability produced at 105 s is the 60–120 s calibrator's
   * output and is not a 120–300 s probability by any definition.
   *
   * MEASURED on a shadow with the withhold lifted, 150 samples over 5 minutes: 153 of 1,408
   * served rows (10.9%) were this, and 131 of those 153 were exactly `60-120s -> 120-300s`.
   *
   * The produced age is the forecast's OWN anchor second against the deploy second — the same
   * two numbers rule 3 uses, so the two cannot drift apart. It applies ONLY when the artifact
   * declares bands: v2 has one contiguous window from 0, re-entry is impossible there, and its
   * behaviour must not change. Unknown withholds, as everywhere else in this file. */
  if (bands) {
    const prodTs = fin(inp.forecast.ts) ? inp.forecast.ts : null;
    const prodAge = prodTs === null || deployTs === null ? null : prodTs - deployTs;
    const bandAt = (a) => bands.find(([lo, hi]) => a >= lo && a < hi) || null;
    const bServe = age === null ? null : bandAt(age);
    const bProd = prodAge === null || prodAge < 0 ? null : bandAt(prodAge);
    if (bProd === null || bServe === null || bProd[0] !== bServe[0] || bProd[1] !== bServe[1]) {
      return out(false, REASONS.STALE_FOR_BAND);
    }
  }
  /* 5. OWNER_RULES 3.17.1 — the number itself. Everything above asks WHETHER this token may
   *    carry a probability; this asks whether what the model produced IS one. `p_target` is the
   *    only quantity any public surface prints, and `points`, `evidence`, `paths` and the chance
   *    chart are the same number wearing other clothes — so the refusal is here, in the one
   *    function, and every surface inherits it rather than each testing for zero itself.
   *    NOT CLAMPED, NOT FLOORED (3.17.1): withheld, and still graded. */
  const p = inp.forecast.p_target;
  if (typeof p !== 'number' || !Number.isFinite(p)) return out(false, REASONS.UNREADABLE);
  if (p === 0) return out(false, REASONS.ZERO_PROBABILITY);
  /* OWNER_RULES 3.22b — withheld pending the calibration-inversion investigation. This sits at the
   * END of the chain deliberately: every other refusal is about WHETHER this token may carry a
   * number, and this one is about the number itself, so the more specific reasons still win. */
  /* An INPUT, not a constant and not a config read: this function is deliberately dependency-free
   * (task Y), so arming the gate is the caller's decision and the test can arm it without a config.
   * Absent or non-numeric means OFF, which is the lifted state 3.25 put us in. */
  const reviewFrom = typeof inp.underReviewFrom === 'number' ? inp.underReviewFrom : null;
  if (reviewFrom !== null && p >= reviewFrom) return out(false, REASONS.UNDER_REVIEW);
  return out(true, null);
}

/**
 * WHETHER A CALL MAY APPEAR ON A PUBLIC SURFACE.  (OWNER_RULES 3.12, owner ruling 2026-09-23)
 *
 * A `call` is the trader's record of a claim: `said` is the probability the model gave, and
 * `hit` is what happened. **`said` is exactly the number the withhold exists to keep off the
 * page.** So while the withhold is on:
 *
 *   - an UNRESOLVED call is not published anywhere — not on the stream, not in `/api/calls`,
 *     not in `/api/state.calls`, not on the Accuracy page. It carries a probability and no
 *     outcome, which is a published forecast wearing a different type name.
 *   - a RESOLVED call stays public, labelled **"internal model (not published)"**. The outcome
 *     is real and worth showing; the claim that produced it was never published, and the label
 *     is what stops the page reading as though it had been.
 *
 * With the withhold off, every call is publishable and the label is absent — this is one switch
 * (`config.forecastDisplay.withhold`), the same one `forecastVisibility` reads, and not a second
 * scatter of conditions that could drift away from it.
 *
 * NOTHING HERE TOUCHES GRADING. The trader goes on recording and grading every call, withheld or
 * not, because live in-band skill is condition (a) of OWNER_RULES 1.5. This withholds the
 * DISPLAY of an unresolved claim, never the measurement.
 */
const CALL_LABEL = 'internal model (not published)';

/**
 * @param {object} input
 * @param {object|null} input.call      the call record
 * @param {boolean} input.withhold      the global withhold switch
 * @returns {{show:boolean, reason:string|null, label:string|null}}
 */
function callVisibility(input) {
  const inp = input || {};
  const c = inp.call;
  if (!c) return { show: false, reason: 'no_call', label: null };
  if (!inp.withhold) return { show: true, reason: null, label: null };
  // Graded is the ONLY thing that resolves a call. `hit` alone is not enough — a row can carry a
  // stale `hit` from an earlier partial write — and an absent `graded` is not `true`.
  if (c.graded !== true) return { show: false, reason: 'ungraded_while_withheld', label: null };
  return { show: true, reason: null, label: CALL_LABEL };
}

module.exports = { forecastVisibility, deployTsOf, callVisibility, REASONS, LABELS, CALL_LABEL,
  // TASK AG — exported so the drift test can compare it with the engine's own table, and so no
  // other file needs a second copy of the list.
  FATE_VOIDS, fateVoids };
