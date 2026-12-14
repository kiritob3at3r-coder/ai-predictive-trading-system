'use strict';
/**
 * RULING 3.0 SECTION 3 — DOES "30%" MEAN 30%?
 *
 * "Every odds shown is recorded with its moment, and graded when its outcome is known (24 h later).
 * The page answers 'when it said 30%, did 30% happen?' with a calibration chart, sample sizes, and
 * the newest graded items."
 *
 * WHAT IS BEING GRADED, EXACTLY. A reading said three things about one token at one age: the share
 * of similar past tokens that doubled, faded, or were rugged. A single token cannot make 30% right
 * or wrong. So the question is asked over MANY readings: of every reading that put the chance of
 * doubling between 20% and 30%, how many of those tokens actually doubled? If the odds are honest
 * that answer lands inside the band.
 *
 * ONE ROW PER BAND PER OUTCOME, and the sample size always travels with the figure. A band with
 * few readings in it is reported with its count and no verdict - a band of nine readings cannot
 * tell you whether 30% means 30%, and saying so is the whole point of this page.
 *
 * Reads apts.odds_readings_v1 and nothing else. Writes nothing.
 */
const { col } = require('../db/apts');

const BANDS = [[0, 0.02], [0.02, 0.05], [0.05, 0.10], [0.10, 0.20], [0.20, 0.30],
  [0.30, 0.50], [0.50, 0.75], [0.75, 1.01]];
const OUTCOMES = [
  ['doubled', 'up100', 'reached +100% within 24 hours'],
  ['faded', 'faded', 'lost more than half'],
  ['rugged', 'rugged', 'were rugged or drained'],
];
const MIN_FOR_VERDICT = 50;
const AGE_WORDS = { 60: '1 minute', 300: '5 minutes', 900: '15 minutes', 3600: '1 hour', 21600: '6 hours', 86400: '24 hours' };

const pct = (v) => Math.round(v * 1000) / 10;
const bandLabel = (lo, hi) => `${pct(lo)}% to ${pct(Math.min(hi, 1))}%`;

/** the newest graded readings, declined ones included */
async function newestRows(R, limit) {
  const n = Math.max(1, Math.min(50, Number(limit) || 12));
  const rows = await R.find({ graded: true },
    { projection: { token: 1, age_s: 1, launch_type: 1, shares: 1, outcome: 1, enough: 1, cohort_n: 1, recorded_at: 1, graded_at: 1 } })
    .sort({ graded_at: -1 }).limit(n).toArray();
  return rows.map((r) => ({
    token: r.token,
    age: AGE_WORDS[r.age_s] || `${r.age_s} s`,
    launch_type: r.launch_type,
    shown_at: r.recorded_at, graded_at: r.graded_at,
    we_said: r.enough && r.shares ? {
      doubled_pct: pct(r.shares.doubled), faded_pct: pct(r.shares.faded), rugged_pct: pct(r.shares.rugged),
    } : null,
    from_how_many: r.cohort_n,
    declined: !r.enough,
    what_happened: r.outcome === 'up100' ? 'it reached +100%'
      : r.outcome === 'faded' ? 'it lost more than half'
      : r.outcome === 'rugged' ? 'it was rugged or drained'
      : r.outcome === 'neither' ? 'it did neither'
      : 'we could not establish what happened',
  }));
}

/*
 * CACHED FOR A MINUTE.  (owner ruling 3.1 §2)
 *
 * This page aggregates every graded reading, and grading went from 9,717 readings to over 20,000
 * during this run — so the endpoint went from under a second to 2.7, and the page stopped settling
 * inside a 30-second navigation. A calibration table does not change in a second: the whole point
 * of it is that one token cannot move it. The figures are at most a minute old and the page loads.
 */
let cache = { at: 0, key: null, body: null };
const CACHE_MS = 60000;

async function view({ limit } = {}) {
  const key = String(limit || '');
  if (cache.body && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.body;
  const body = await build({ limit });
  cache = { at: Date.now(), key, body };
  return body;
}

async function build({ limit } = {}) {
  const R = await col('odds_readings_v1');

  /*
   * ONE PASS FOR THE COUNTS. Four separate countDocuments() calls are four different moments, and
   * while the grader is running they disagree: the page showed "graded so far 1,776" above
   * "graded, where we declined 1,777", which reads as an arithmetic error rather than as two
   * readings of a moving number. One aggregation answers all of them at the same instant.
   */
  const agg = await R.aggregate([
    { $group: {
      _id: null,
      total: { $sum: 1 },
      graded: { $sum: { $cond: ['$graded', 1, 0] } },
      withShares: { $sum: { $cond: [{ $and: ['$graded', '$enough', { $ne: ['$cohort_pre_rug_fix', true] }] }, 1, 0] } },
      preFix: { $sum: { $cond: [{ $eq: ['$cohort_pre_rug_fix', true] }, 1, 0] } },
      declined: { $sum: { $cond: [{ $and: ['$graded', { $not: '$enough' }] }, 1, 0] } },
    } },
  ]).next();
  const total = agg ? agg.total : 0;
  const graded = agg ? agg.graded : 0;
  const withShares = agg ? agg.withShares : 0;
  const declined = agg ? agg.declined : 0;
  const preFix = agg ? agg.preFix : 0;

  const base = {
    what_this_is: 'Every reading this site has shown is written down with the moment it was shown, '
      + 'and graded 24 hours later against what the token actually did. This page asks the only '
      + 'question that matters about odds: when it said 30%, did 30% happen?',
    how_to_read_it: 'One token cannot make 30% right or wrong. So each row gathers every reading '
      + 'that fell in a band and asks how many of THOSE tokens did the thing. If the odds are '
      + 'honest, the share that happened lands inside the band.',
    readings_recorded: total,
    readings_graded: graded,
    graded_with_odds: withShares,
    graded_where_we_declined: declined,
    declined_note: declined
      ? `${declined.toLocaleString('en-US')} graded readings showed no number at all, because fewer `
        + 'than 100 past tokens looked like that one. They are counted here and excluded from the '
        + 'bands: a refusal cannot be miscalibrated.'
      : null,
    readings_from_the_old_cohort: preFix,
    old_cohort_note: preFix
      ? `${preFix.toLocaleString('en-US')} readings were shown before 10 October, when the history `
        + 'they were drawn from was missing some rugs: it took a token\'s first liquidity removal '
        + 'and tested it against each age, so a rug that followed an earlier removal never counted. '
        + 'Those readings are kept, because they are the record of what this page showed, and they '
        + 'are left out of the bands below, because grading them would measure a fault we have '
        + 'since fixed rather than the odds we serve now.'
      : null,
    minimum_for_a_verdict: MIN_FOR_VERDICT,
    paper_only: true,
  };

  /* THE NEWEST LIST IS NOT CONDITIONAL ON THE BANDS. It used to be built after the early return
   * below, so a page with 1,776 graded readings and no band yet said "Nothing has been graded yet"
   * directly under a count of 1,776. A reading we declined to put a number on is still a graded
   * reading, and showing it is how a reader sees that the refusals are real. */
  const newest = await newestRows(R, limit);

  if (!withShares) {
    return { ...base, calibration: [], newest,
      why_empty: preFix
        ? 'Every reading graded so far was drawn from the older history described above, so none of '
          + 'them can tell you whether the odds we serve now are honest. The bands fill as readings '
          + 'taken since the fix come of age, 24 hours at a time.'
        : 'No reading has been both shown with a number and graded yet. Readings are graded 24 hours '
          + 'after the moment they were shown, so the first rows appear a day after the odds went live.' };
  }

  /* one pass: every graded reading that carried shares, bucketed per outcome */
  /*
   * READINGS DRAWN FROM THE PRE-FIX COHORT ARE COUNTED AND EXCLUDED FROM THE BANDS.
   *
   * Every reading taken before 10 October carried shares computed from a cohort that was missing
   * rugs: the history pass took a token's first liquidity removal and tested it against each age
   * window, so a rug that followed an earlier removal never counted. Those readings are NOT
   * deleted - they are the record of what the page actually showed, and this project does not
   * delete evidence. But putting them in the bands would make the calibration a permanent
   * measurement of a defect we have fixed, so they are reported with their count and kept out. It
   * is the same treatment the paper arms give a position taken by a broken filter.
   */
  const rows = await R.find({ graded: true, enough: true, cohort_pre_rug_fix: { $ne: true } },
    { projection: { shares: 1, outcome: 1, age_s: 1, launch_type: 1 } }).toArray();

  const calibration = [];
  for (const [key, outcomeKey, words] of OUTCOMES) {
    for (const [lo, hi] of BANDS) {
      const inBand = rows.filter((r) => r.shares && typeof r.shares[key] === 'number'
        && r.shares[key] >= lo && r.shares[key] < hi);
      if (!inBand.length) continue;
      const happened = inBand.filter((r) => r.outcome === outcomeKey).length;
      const said = inBand.reduce((a, r) => a + r.shares[key], 0) / inBand.length;
      const actual = happened / inBand.length;
      const enough = inBand.length >= MIN_FOR_VERDICT;
      calibration.push({
        outcome: key, outcome_words: words,
        band: bandLabel(lo, hi), band_lo_pct: pct(lo), band_hi_pct: pct(Math.min(hi, 1)),
        readings: inBand.length,
        we_said_pct: pct(said),
        it_happened_pct: pct(actual),
        enough_to_judge: enough,
        verdict: !enough
          ? `only ${inBand.length} reading${inBand.length === 1 ? '' : 's'} in this band, too few to judge`
          : (actual >= lo && actual < hi
            ? 'inside the band'
            : actual < lo ? 'it happened LESS often than we said' : 'it happened MORE often than we said'),
      });
    }
  }

  return { ...base, calibration, newest };
}

module.exports = { view, BANDS, MIN_FOR_VERDICT };
