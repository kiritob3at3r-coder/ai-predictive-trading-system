'use strict';
/**
 * RULING 3.0 SECTION 2 — THE HISTORICAL ODDS, SERVED.
 *
 * Reads ONLY apts.odds_live_v1, which the odds worker writes. It computes nothing: the cohort query
 * runs beside the history pass, in the same module the history was measured with, because a live
 * token measured by different code would not be comparable with its own cohort. This file turns
 * that row into the sentences the page prints, including the sentence for every case where there is
 * no number to show.
 *
 * IT IS NEVER CALLED A PREDICTION. Section 2.5: "Label it everywhere as 'Historical odds for tokens
 * like this', never 'prediction' or 'chance it will'." The label and the caveat travel WITH the
 * payload, so a page cannot render the number without them.
 */
const { col } = require('../db/apts');

const LABEL = 'Historical odds for tokens like this';
const WHAT_IT_IS = 'Not a prediction. Of the past tokens of the same kind that looked like this one '
  + 'at the same age, this is what actually happened to them over the next 24 hours.';

const AGE_WORDS = { 60: '1 minute', 300: '5 minutes', 900: '15 minutes', 3600: '1 hour', 21600: '6 hours', 86400: '24 hours' };
const ageWord = (s) => AGE_WORDS[s] || `${s} seconds`;

const pct = (v) => (v === null || v === undefined ? null : Math.round(v * 1000) / 10);

/**
 * OWNER RULING 3.1 §2.3 — THE GATE, AND IT IS SHUT UNTIL SOMETHING OPENS IT.
 *
 * "In each outcome, the bands with 50+ readings must have their actual rate inside the band or
 * within 5 percentage points of its average. If the new odds pass, serve them. If not, HIDE the
 * numbers on Live and Token check (show 'Odds are being recalibrated' and the safety checks only)
 * until they pass, and keep grading in the background. Never show odds that fail the gate."
 *
 * The verdict is computed by phase2/A9-odds-gate.mjs against the graded readings and stored in
 * `odds_meta_v1` under `_id: 'gate'`. This function is the ONLY place the site asks whether the
 * numbers may be shown, so Live and Token check cannot disagree about it.
 *
 * IT DEFAULTS TO FAIL. No record, an unreadable record, or a database that will not answer all mean
 * the numbers stay hidden. "Never show odds that fail the gate" has to include "never show odds we
 * have not checked", or the default would be the one case the ruling is about.
 */
const GATE_CLOSED_WORDS = 'Odds are being recalibrated';

/**
 * F-7's row, from the newest sell-check answer.  (owner rulings 3.0.12, 3.1 §1.4)
 *
 * It is DISPLAY ONLY — no arm reads it — and "not tested" is kept apart from "passed", because a
 * token on a venue the simulation does not cover has not been cleared of anything.
 */
function f7Check(sc) {
  const name = 'Could the position be sold again';
  if (!sc) {
    return { id: 'F-7', name, state: 'unchecked', value: null,
      detail: 'we have not tried selling this one back out yet' };
  }
  if (sc.testable !== true) {
    return { id: 'F-7', name, state: 'unmeasurable', value: null,
      detail: 'we could not test this one: ' + (sc.why || 'the simulation could not run') };
  }
  if (sc.sell_ok === true) {
    const pct = Number.isFinite(sc.loss_fraction) ? Math.round(sc.loss_fraction * 1000) / 10 : null;
    /*
     * A PASS THAT COSTS 80% IS NOT THE SAME SENTENCE AS A PASS THAT COSTS 0.6%.
     * Both are "yes, it can be sold", and on this chain 16.4% of V4 pools charge 50% or more a
     * swap, so the figure is part of the answer rather than a footnote to it.
     */
    const dear = pct !== null && pct >= 50;
    return { id: 'F-7', name, state: 'pass', value: pct, expensive: dear,
      detail: pct === null ? 'a simulated buy and sell went through'
        : `a simulated $${sc.stake_usd || 20} position was bought and sold straight back out, and`
          + ` ${pct}% of it was lost in the round trip`
          + (dear ? ' — it can be sold, but getting out costs most of the position, and the'
            + ' pool\'s own fee takes the bulk of it' : ''),
      loss_pct: pct, stake_usd: sc.stake_usd || null };
  }
  if (sc.no_tokens_delivered) {
    /* worse than a token you cannot sell: there is nothing to sell because the buy kept the money */
    return { id: 'F-7', name, state: 'fail', value: 100, expensive: true, loss_pct: 100,
      stake_usd: sc.stake_usd || null,
      detail: `a simulated $${sc.stake_usd || 20} buy was taken in full and delivered no tokens at`
        + ' all, so there was never a position to sell — the money goes in and nothing comes back' };
  }
  return { id: 'F-7', name, state: 'fail', value: 100, expensive: true, loss_pct: 100,
    detail: 'a simulated buy went through and the sell was refused'
      + (sc.sell_revert_reason ? ` (${sc.sell_revert_reason})` : '')
      + ', so a position in this token could not be sold back out' };
}

/** the stored checklist with F-7's placeholder replaced and the counts redone */
function withF7(cl, f7) {
  const checks = (cl.checks || []).map((c) => {
    if (c.id === 'F-7') return f7;
    /* owner ruling 2026-10-10, item 4: the filter's own reason names the exact funder and the
     * threshold by its code. `note` is the field the OLD rows kept it in — 197 of them name both.
     * Neither reaches a page, whatever a stored row looks like. */
    const { internal_note, note, ...rest } = c; void internal_note; void note; return rest;
  });
  if (!checks.some((c) => c.id === 'F-7')) checks.push(f7);
  const red = checks.filter((c) => c.state === 'fail');
  const grey = checks.filter((c) => c.state === 'unmeasurable' || c.state === 'unchecked' || c.state === 'missing');
  return {
    checks,
    passed: red.length === 0,
    failed_count: red.length,
    unresolved_count: grey.length,
    f7_missing: false,
    f7_state: f7.state,
    sell_check: f7,
    headline: red.length
      ? `${red.length} safety check${red.length === 1 ? '' : 's'} failed`
      : (grey.length ? 'no safety check failed, but some could not be measured'
        : 'every safety check we have passed'),
  };
}
let gateCache = { at: 0, value: null };
async function oddsGate() {
  if (gateCache.value && Date.now() - gateCache.at < 30000) return gateCache.value;
  let v;
  try {
    const M = await col('odds_meta_v1');
    const g = await M.findOne({ _id: 'gate' });
    if (g && g.pass === true) {
      v = { pass: true, checked_at: g.built_at || null, bands_judged: g.bands_judged || null };
    } else {
      v = { pass: false, words: GATE_CLOSED_WORDS,
        why: (g && g.why) || 'we have not yet checked these odds against what actually happened,'
          + ' so we are not showing them',
        checked_at: (g && g.built_at) || null,
        worst_band: (g && g.worst_band) || null };
    }
  } catch {
    v = { pass: false, words: GATE_CLOSED_WORDS,
      why: 'we could not read the calibration record, so the numbers stay hidden' };
  }
  gateCache = { at: Date.now(), value: v };
  return v;
}

/** one age's odds, as the page needs them. `gate` decides whether the numbers travel at all. */
function point(p, gate) {
  if (!p) return null;
  const out = {
    age_s: p.age_s,
    age: ageWord(p.age_s),
    cohort_n: p.cohort_n || 0,
    from_how_many: p.cohort_n
      ? `${p.cohort_n.toLocaleString('en-US')} past token${p.cohort_n === 1 ? '' : 's'} looked like this at ${ageWord(p.age_s)}`
      : 'no past token looked like this at this age',
    traction: p.measures ? {
      buyers: p.measures.buyers,
      money_in_usd: p.measures.inflow_usd === null || p.measures.inflow_usd === undefined
        ? null : Math.round(p.measures.inflow_usd * 100) / 100,
      change_since_launch: p.measures.mcap_ratio === null || p.measures.mcap_ratio === undefined
        ? null : Math.round(p.measures.mcap_ratio * 1000) / 1000,
    } : null,
  };
  if (!p.enough) {
    out.enough = false;
    out.not_enough = 'not enough history';
    out.why = p.reason || `fewer than 100 past tokens looked like this at ${ageWord(p.age_s)}`;
    return out;
  }
  out.enough = true;
  /*
   * THE NUMBERS DO NOT LEAVE THIS FUNCTION WHEN THE GATE IS SHUT. Withholding them in the page would
   * mean the figures were still on the wire and one forgotten template could print them.
   */
  if (!gate || gate.pass !== true) {
    out.recalibrating = true;
    out.words = (gate && gate.words) || GATE_CLOSED_WORDS;
    out.why = (gate && gate.why) || null;
    return out;
  }
  out.shares_pct = {
    doubled: pct(p.shares.doubled),
    faded: pct(p.shares.faded),
    rugged: pct(p.shares.rugged),
    neither: pct(p.shares.neither),
  };
  out.in_words = {
    doubled: `${pct(p.shares.doubled)}% reached +100% within 24 hours`,
    faded: `${pct(p.shares.faded)}% lost more than half`,
    rugged: `${pct(p.shares.rugged)}% were rugged or drained`,
    neither: `${pct(p.shares.neither)}% did neither`,
  };
  return out;
}

/**
 * GET /api/odds?token=0x...
 * Without a token, the most recently described tokens, so the Live page can show the odds moving
 * for everything on screen in one request instead of one request per row.
 */
async function view({ token, limit } = {}) {
  const LIVE = await col('odds_live_v1');
  const gate = await oddsGate();
  const base = { label: LABEL, what_it_is: WHAT_IT_IS, never_a_prediction: true, paper_only: true,
    odds_shown: gate.pass === true,
    odds_withheld_words: gate.pass === true ? null : gate.words,
    odds_withheld_why: gate.pass === true ? null : gate.why };

  if (token) {
    const addr = String(token).toLowerCase();
    const row = await LIVE.findOne({ _id: addr });
    /* Section 2.4's checklist. It is computed once per token by the worker and stored, so a token
     * the worker has not reached yet says so rather than showing an empty list of ticks. */
    /* OWNER RULING 2026-10-10, ITEM 5 — the buyer types the trades table labels its rows with.
     * One map from wallet to kind, so the table does not ask per row. */
    const BUY = await col('token_buyers_v1');
    const bq = await BUY.findOne({ _id: addr });
    const buyers = bq
      ? { ready: true, groups: bq.groups || [], kinds: bq.kinds || {}, total: bq.buyers_total || 0,
          coordinated_known: Boolean(bq.coordinated_known), association_known: Boolean(bq.association_known),
          funder_walk: bq.funder_walk || null,
          note: bq.funder_walk && bq.funder_walk.of > bq.funder_walk.checked
            ? `the shared-funder check looked at the ${bq.funder_walk.checked} largest buyers of ${bq.funder_walk.of}`
            : null }
      : { ready: false, why: 'we have not grouped this token\'s buyers yet' };
    const CHK = await col('token_checklist_v1');
    const chk = await CHK.findOne({ _id: addr });
    /*
     * RULING 3.2 §1.3 AMENDMENT, POINT 3: the Token check page shows BOTH evaluations —
     * "Live checks (now)" and "Paper trader checks (at 5 min)". They are the same rules run at two
     * different moments, never two sets of rules. This row is display only; no paper strategy,
     * filter or label reads it, and nothing here writes to it.
     */
    const LIVECHK = await col('token_livechecks_v1');
    const liveChk = await LIVECHK.findOne({ _id: addr });
    /*
     * THE SELL CHECK IS MERGED HERE, NOT IN THE WORKER THAT WROTE THE ROW.  (ruling 3.1 §1.4)
     *
     * F-7 runs on its own cadence in phase2/A7-sellcheck.mjs — a simulation against the CURRENT
     * chain state, which is a different thing from the stored checklist's as-of moment. Merging at
     * serve time means the answer on the page is the newest one we have rather than whatever was
     * true when the checklist was last rebuilt, and the stored row stays a record of its own run.
     */
    const SELL = await col('sellcheck_v1');
    const sc = await SELL.findOne({ _id: addr });
    const f7 = f7Check(sc);
    const safety = !chk
      ? { ready: false, why: 'we are still running the safety checks on this token',
          sell_check: f7 }
      : (chk.available && chk.checklist
        /*
         * F-7 REPLACES THE STORED PLACEHOLDER, AND THE STRIP HAPPENS IN THE SAME PLACE.
         *
         * The first version spread `withF7(...)` and THEN re-mapped `checks` to strip the filters'
         * internal notes — so the later key overwrote the substituted list and the page still
         * printed "this check has never been built" under an `f7_state` of `unmeasurable`. The two
         * operations touch the same array, so they are done once, together, inside `withF7`.
         */
        ? { ready: true, ...chk.checklist, checked_at: chk.evaluated_at, ...withF7(chk.checklist, f7) }
        : { ready: false, why: chk.why || 'the safety checks could not be completed for this token' });
    /*
     * §4.2 of review 2 part 2: the two traction values are shown on Token check as well as in the
     * Chain Core tooltip — the distinct non-dust buyers a token has had since its first trade, and
     * how its selling compares with its buying over the last ten minutes.
     */
    let traction = null;
    try {
      const LIVE = require('./live');
      const one = (await LIVE.tokenSet()).tokens.find((x) => x.token === addr);
      if (one) {
        await LIVE.traction([one]);
        traction = {
          buyers_since_launch: one.buyers_since_launch ?? null,
          sell_buy_ratio_10m: one.sell_buy_ratio_10m == null ? null
            : (Number.isFinite(one.sell_buy_ratio_10m) ? Number(one.sell_buy_ratio_10m.toFixed(2)) : null),
          min_buyers: 20, max_sell_ratio: 2,
        };
      }
    } catch { /* the page still works without it */ }

    const liveSafety = !liveChk
      ? { ready: false, why: 'the live checks have not reached this token yet', traction }
      : (liveChk.available && liveChk.checklist
        ? { ready: true, ...liveChk.checklist, checked_at: liveChk.evaluated_at_ts,
            gone_quiet: liveChk.gone_quiet === true, quiet_for_s: liveChk.quiet_for_s ?? null,
            traction, ...withF7(liveChk.checklist, f7) }
        : { ready: false, why: liveChk.why || 'the live checks could not be completed for this token', traction });

    if (!row) {
      return { ...base, token: addr, found: false, safety, live_safety: liveSafety, buyers,
        why: 'we have not described this token yet. It is described while it is trading, and the '
          + 'description is dropped once it has been quiet for six hours.' };
    }
    return { ...base, token: addr, found: true, launch_type: row.launch_type, safety,
      live_safety: liveSafety, buyers,
      age_s: row.age_s, age: row.bucket_s ? ageWord(row.bucket_s) : null,
      current: point(row.current, gate),
      how_the_odds_moved: (row.line || []).map((x) => point(x, gate)).filter(Boolean),
      why: row.current ? null : (row.reason || null),
      updated_at: row.updated_at };
  }

  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = await LIVE.find({}, { projection: { token: 1, launch_type: 1, age_s: 1, bucket_s: 1, current: 1, updated_at: 1 } })
    .sort({ updated_at: -1 }).limit(n).toArray();
  return { ...base, count: rows.length,
    tokens: rows.map((r) => ({ token: r.token, launch_type: r.launch_type, age_s: r.age_s,
      age: r.bucket_s ? ageWord(r.bucket_s) : null, current: point(r.current, gate) })) };
}

module.exports = { view, LABEL, WHAT_IT_IS, ageWord, oddsGate, point, GATE_CLOSED_WORDS };
