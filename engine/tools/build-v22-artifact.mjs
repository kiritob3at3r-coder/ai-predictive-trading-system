/**
 * Convert task AB's measured v2.2 artifact into the shape `src/model/v2.js` loads.  (task AI)
 *
 * NOTHING IS FITTED HERE. Every weight, mu, sd, impute, valid_range, calibrator knot and
 * measured number is copied verbatim from `analysis/AB-v22/model-v2.2.json`; this file only
 * renames fields and adds the three things the loader needs and AB's artifact does not carry.
 * It refuses to write if any copied number changes.
 *
 * THE THREE ADDITIONS, EACH A DECISION, EACH STATED:
 *
 * 1. `agent` per feature. CONTRACT §2 fixes four attribution layers — scout, crew, wal, flow —
 *    and `V2Model.cumulativeRaw` turns features on layer by layer in that order, so a feature
 *    with no layer is NEVER TURNED ON and `p_target` would silently be the model minus that
 *    feature. AB's artifact has no `agent` field, so one had to be chosen. The mapping below is
 *    by what the number is ABOUT, and it is one field per feature: edit it and the attribution
 *    changes, nothing else does. `crew` owns nothing and contributes a true zero, exactly as
 *    under v2.
 *
 * 2. `forecast_bands_s` — THE SERVED BAND SET.
 *    OWNER_RULES 3.15.4: "THE SERVED BAND SET LIVES IN THE MODEL ARTIFACT AND NOWHERE ELSE...
 *    There is no band list in code." So there is no band list in THIS file either: it used to
 *    carry a `const LAUNCH_BANDS` naming OWNER_RULES 3.13's four launch bands as an array of
 *    pairs, and task AJ removed it. The set must be supplied explicitly, as `SERVED_BANDS`, and this tool REFUSES TO WRITE
 *    without one — there is no default and no fallback literal, because a default is the second
 *    place the rule forbids. `engine/test/no-band-list-in-code.test.js` fails the suite if a band
 *    list reappears anywhere under the scanned source roots, including here.
 *
 * 3. `window_blocks` / `blocks_per_second`, which the flow features need at serve time and which
 *    are r2-tokenpass.mjs's own constants (W60 = 594 blocks at 9.8918 blocks/s).
 */
import fs from 'node:fs';

const SRC = process.env.AB_ARTIFACT || '/home/apts/analysis/AB-v22/model-v2.2.json';
const OUT = process.env.OUT || '/home/apts/engine/model/v2.2.json';

/**
 * The SERVED band set, supplied by whoever runs this tool. NO DEFAULT (OWNER_RULES 3.15.4).
 *
 *   SERVED_BANDS='<JSON array of [lo_s, hi_s] pairs>' node tools/build-v22-artifact.mjs
 *
 * `SERVED_BANDS_WHY` records, in the artifact, which owner decision chose this set, so the
 * artifact says why it serves what it serves rather than leaving it to be reconstructed.
 */
const SERVED_BANDS = (() => {
  const raw = process.env.SERVED_BANDS;
  if (raw === undefined || String(raw).trim() === '') {
    console.error('REFUSING TO WRITE — SERVED_BANDS is not set.\n'
      + '  OWNER_RULES 3.15.4 puts the served band set in the artifact and nowhere else, so this\n'
      + '  tool carries no band list and no default. Pass the owner\'s set explicitly, e.g.\n'
      + "    SERVED_BANDS='<JSON array of [lo_s, hi_s] pairs>' SERVED_BANDS_WHY='<the owner decision>' node tools/build-v22-artifact.mjs");
    process.exit(2);
  }
  let v;
  try { v = JSON.parse(raw); } catch (e) { console.error('SERVED_BANDS is not JSON:', e.message); process.exit(2); }
  if (!Array.isArray(v) || !v.length
      || !v.every((b) => Array.isArray(b) && b.length === 2 && Number.isFinite(b[0]) && Number.isFinite(b[1]) && b[1] > b[0])) {
    console.error('SERVED_BANDS must be a non-empty array of [lo_s, hi_s] pairs with hi > lo. Got:', raw);
    process.exit(2);
  }
  const sorted = [...v].sort((x, y) => x[0] - y[0]);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i][0] < sorted[i - 1][1]) { console.error('SERVED_BANDS overlap:', JSON.stringify(sorted)); process.exit(2); }
  }
  return sorted;
})();
const SERVED_BANDS_WHY = process.env.SERVED_BANDS_WHY || null;
if (!SERVED_BANDS_WHY) {
  console.error('REFUSING TO WRITE — SERVED_BANDS_WHY is not set. The artifact must record which owner decision chose this set.');
  process.exit(2);
}

/**
 * TASK AM, OWNER_RULES 3.17.3 — FEATURES THIS ARTIFACT IS SERVED WITH KNOCKED OUT.
 *
 *   SERVE_INERT_FEATURES='["deployer_prior_t_rate"]' SERVE_INERT_FEATURES_WHY='<why>' …
 *
 * Optional, and empty by default: an artifact that names nothing behaves exactly as before.
 * Naming a feature here is a statement about how the model was MEASURED — "the number this
 * artifact's skill was measured at was produced with this input held inert" — so it belongs in
 * the artifact for the same reason 3.15.4 puts the band set there. Every name must be a feature
 * this artifact actually declares, or this refuses to write: a typo would silently knock out
 * nothing while the artifact claimed otherwise.
 */
const SERVE_INERT = (() => {
  const raw = process.env.SERVE_INERT_FEATURES;
  if (raw === undefined || String(raw).trim() === '') return [];
  let v;
  try { v = JSON.parse(raw); } catch (e) { console.error('SERVE_INERT_FEATURES is not JSON:', e.message); process.exit(2); }
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x)) {
    console.error('SERVE_INERT_FEATURES must be an array of feature id strings. Got:', raw); process.exit(2);
  }
  if (v.length && !process.env.SERVE_INERT_FEATURES_WHY) {
    console.error('REFUSING TO WRITE — SERVE_INERT_FEATURES_WHY is not set. An input held at a fixed value must say which measurement fixed it.');
    process.exit(2);
  }
  return v;
})();

/** decision (1): which attribution layer each feature belongs to. */
const AGENT = {
  deployer_prior_t_rate: 'scout',    // the deployer's earlier tokens
  deployer_buy_share:    'scout',    // the deployer's share of the buying
  lp_deployer_share:     'scout',    // the deployer's share of the liquidity
  lp_curve_share:        'scout',    // the curve's share of the liquidity
  wallet_good_buyers:    'wal',      // who is buying
  wallet_hit_rate_first10: 'wal',    // how good the first ten buyers have been
  buy_share_60s:         'flow',     // the last 60 s of trade
  momentum_ln:           'flow',     // the last 60 s of price
  token_age_s:           'flow',     // where in its life this moment is
  on_curve:              'flow',     // which venue the last trade happened on
  log_pool_depth_usd:    'flow',     // how deep the book is
};

const a = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const bandKeys = Object.keys(a.calibrator_by_age_band).map(Number).sort((x, y) => x - y);

const features = a.features.map((f) => {
  const agent = AGENT[f.id];
  if (!agent) throw new Error(`feature ${f.id} has no attribution layer — refusing to write an artifact whose p_target would silently omit it`);
  return { id: f.id, agent, w: f.weight, mu: f.mu, sd: f.sd, impute: f.impute, valid_range: f.valid_range };
});

const out = {
  model_version: 'v2.2',
  fitted_at: a.created_utc,
  built_from: SRC,
  built_by: 'engine/tools/build-v22-artifact.mjs (task AI) — field renames only, no refit',
  source: {
    task: a.task,
    population: 'analysis/AB-v22/r1-replay.mjs — every moment the live engine would have forecast',
    measurement: 'analysis/AB-v22/r6c-final.mjs; reproduced by analysis/AI-v22/ai-rescore.mjs',
  },
  anchor: a.anchor,
  dataset: { n: a.dataset.n ?? null, base_rate: a.dataset.base_rate ?? a.pooled_out_of_fold?.base_rate ?? null,
    ref_block_lo: a.dataset.ref_block_lo ?? null, ref_block_hi: a.dataset.ref_block_hi ?? null },
  measured_out_of_fold: a.pooled_out_of_fold,
  skill_per_band: a.skill_per_band,
  features,
  intercept: a.intercept,
  shrink_m: a.shrink_m,
  window_blocks: 594,
  blocks_per_second: 9.8918,
  // v2.2 WAS MEASURED WITH IMPUTATION (r7-fit-v22.mjs imputes each missing value to the median
  // of the measured ones, and r6c-final.mjs scored every moment including the imputed ones).
  // Setting `no_impute` here would serve a different population from the one the +3.36% was
  // measured on, which is exactly what OWNER_RULES 3.10 forbids. It is therefore ABSENT, and
  // that is a measured choice rather than an omission. See status/AI-v22-wire-install.md §5.5.
  no_impute: false,
  /* The WIDEST SERVED age, not the widest age the model was fitted at. v2.2 is fitted across
   * 0–7200 s (see `calibrator_by_age_band`), but `training_window_s` is what
   * `V2Model.servedBands` falls back to when `forecast_bands_s` is missing, and a fallback that
   * widens what is published is the wrong way for a fallback to fail. Production is gated
   * separately, off `calibrator_by_age_band` (`V2Model.producedBands`), so keeping this number
   * conservative costs no measurement. */
  training_window_s: SERVED_BANDS[SERVED_BANDS.length - 1][1],
  forecast_bands_s: SERVED_BANDS,
  forecast_bands_source: SERVED_BANDS_WHY,
  /* TASK AM — this used to be AB's `bands_no_forecast` verbatim, under a name that claims
   * something else. AB's field is the list of bands ITS OWN decision rule refused; "measured but
   * withheld" is every band this artifact has a calibrator for and does NOT serve, which is a
   * different set the moment the owner changes the served set (3.17.4 closed 300-600s, and AB's
   * list does not mention it). Both are kept, each under the name of what it is. Neither is read
   * by the engine; they are here so the artifact can be read without a second document. */
  bands_no_forecast_at_fit: a.bands_no_forecast,
  bands_measured_but_withheld: bandKeys
    .map((k) => a.calibrator_by_age_band[String(k)])
    .filter((b) => !SERVED_BANDS.some(([lo, hi]) => lo === b.lo_s && hi === b.hi_s))
    .map((b) => `${b.lo_s}-${b.hi_s}s`),
  /* OWNER_RULES 3.17.3 (task AM). Read by `V2Model.serveInertFeatures`; absent/empty changes
   * nothing. NOT a clamp on any probability — 3.17.1 forbids that — one INPUT held at the value
   * the artifact's skill was measured at. */
  ...(SERVE_INERT.length ? { serve_inert_features: SERVE_INERT,
    serve_inert_features_source: process.env.SERVE_INERT_FEATURES_WHY } : {}),
  calibrator_by_age_band: bandKeys.map((k) => {
    const b = a.calibrator_by_age_band[String(k)];
    return { lo_s: b.lo_s, hi_s: b.hi_s, n: b.n, base_rate: b.base_rate, bx: b.knots_x, by: b.knots_y };
  }),
};

/* ---- refuse to write unless every copied number is byte-identical to AB's ---- */
{
  const bad = [];
  // TASK AM — a SERVE_INERT name that is not a feature of this artifact would knock out nothing
  // while the artifact said it had. That is the class of silent no-op this file exists to refuse.
  const ids = new Set(out.features.map((f) => f.id));
  for (const id of SERVE_INERT) if (!ids.has(id)) bad.push(`serve_inert_features: '${id}' is not a feature of this artifact`);
  for (let i = 0; i < a.features.length; i++) {
    const s = a.features[i], d = out.features[i];
    if (s.id !== d.id) bad.push(`feature ${i} id`);
    for (const [k, v] of [['weight', d.w], ['mu', d.mu], ['sd', d.sd], ['impute', d.impute]]) {
      if (s[k] !== v) bad.push(`${s.id}.${k}`);
    }
    if (JSON.stringify(s.valid_range) !== JSON.stringify(d.valid_range)) bad.push(`${s.id}.valid_range`);
  }
  if (a.intercept !== out.intercept) bad.push('intercept');
  if (a.shrink_m !== out.shrink_m) bad.push('shrink_m');
  for (const c of out.calibrator_by_age_band) {
    const s = a.calibrator_by_age_band[String(c.hi_s)];
    if (JSON.stringify(s.knots_x) !== JSON.stringify(c.bx)) bad.push(`calibrator ${c.hi_s} x`);
    if (JSON.stringify(s.knots_y) !== JSON.stringify(c.by)) bad.push(`calibrator ${c.hi_s} y`);
  }
  if (bad.length) { console.error('REFUSING TO WRITE — these values are not identical to AB\'s artifact:', bad.join(', ')); process.exit(2); }
  console.log(`verified: ${out.features.length} features, ${out.calibrator_by_age_band.length} band calibrators — every copied number identical to ${SRC}`);
}

fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
console.log('wrote', OUT);
console.log('SERVED (published) bands:', JSON.stringify(out.forecast_bands_s), ' because:', SERVED_BANDS_WHY);
console.log('measured but NOT served:', JSON.stringify(out.bands_measured_but_withheld));
console.log('SERVED INERT (input held at the measured value):', JSON.stringify(out.serve_inert_features || []));
console.log('PRODUCED (computed and graded) ages come from calibrator_by_age_band:',
  JSON.stringify(out.calibrator_by_age_band.map((b) => [b.lo_s, b.hi_s])));
console.log('agents:', JSON.stringify(Object.fromEntries(out.features.map((f) => [f.id, f.agent]))));
