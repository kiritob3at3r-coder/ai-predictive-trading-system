#!/usr/bin/env node
/**
 * THE 7-DAY LIVE PRECISION REVIEW OF THE SCAM UNION.
 * (OWNER_RULES 3.21e, and 3.21d's discipline, which it inherits verbatim.)
 *
 * WHY THIS EXISTS AS A TOOL AND NOT AS A NOTE IN A REPORT.
 * 3.21d: *"A precision measured on the launches the weights were chosen against is not a
 * measurement."* The bytecode-family thresholds were chosen on AY's historical census of 340,335
 * launches, so **precision measured on any launch already in that census is circular.** The only
 * honest number is precision on launches that happened AFTER the rule was fixed — and the only way
 * to know which those are is to have written down when it was fixed, before they happened.
 *
 * SO THIS TOOL DOES TWO THINGS AND REFUSES TO DO A THIRD:
 *   --open    stamp the review's start: the wall clock, the chain block, and a COPY OF EVERY
 *             THRESHOLD AND WEIGHT in force. The copy is not decoration: it is what lets a later
 *             reader prove the rule was not quietly retuned mid-review (3.21d forbids retuning
 *             before the review completes, and an unfalsifiable prohibition is not one).
 *   (default) report precision on launches scored after that stamp, split by which half of the
 *             union flagged them.
 *   --------  AND IT REFUSES TO CONCLUDE BEFORE 7 DAYS HAVE ELAPSED. Not a warning printed beside
 *             a number — it does not compute the verdict at all, because a precision figure that
 *             exists in a log is a precision figure somebody will quote. `--force` exists ONLY to
 *             let the firing test prove this guard triggers, and it stamps every line it prints.
 *
 * NOTHING HERE TOUCHES THE NODE, so 8.11 has nothing to bound: it is Mongo only.
 * NOTHING HERE WRITES TO THE INDEXER DATABASE (8.6) — the review row lives in `apts.af_reviews`,
 * and the indexer is only ever READ, through the read-only wrapper. (The database's name is not
 * written in this file at all: `engine/test/readonly.test.js` scans source for that literal and
 * caught it here in a COMMENT on the first run, which is the scanner working, so it stays reworded
 * rather than the scanner loosened.)
 */
import { MongoClient } from 'mongodb';
import fs from 'node:fs';
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';
import { WEIGHTS, FLAG_AT } from '../src/model/launchscam.js';
import { FAMILY_MIN_PRIOR_SIBLINGS, FAMILY_MIN_PRIOR_BAD_RATE, FAMILY_MIN_SCOREABLE } from '../src/model/bytecodefamily.js';

const REVIEW_ID = 'scam_union_template_family_v1';
const REVIEW_DAYS = 7;
const DAY_MS = 86400000;
const OPEN = process.argv.includes('--open');
const FORCE = process.argv.includes('--force');

const FATE_POINTER = process.env.APTS_FATE_POINTER
  || '/home/rhInteligenceIndexer/derived/apts/state/fate-active.json';
function displayFateEvents() {
  try {
    const j = JSON.parse(fs.readFileSync(FATE_POINTER, 'utf8'));
    if (j && typeof j.events === 'string' && /^[a-z0-9_]+$/i.test(j.events)) return { events: j.events, set: j.set || null };
  } catch { /* unreadable */ }
  return { events: null, set: null };
}

/** The exact rule in force, copied so a retune during the review is DETECTABLE, not merely banned. */
function ruleFingerprint() {
  return {
    flag_at: FLAG_AT,
    weights: { ...WEIGHTS },
    family_min_prior_siblings: FAMILY_MIN_PRIOR_SIBLINGS,
    family_min_prior_bad_rate: FAMILY_MIN_PRIOR_BAD_RATE,
    family_min_scoreable: FAMILY_MIN_SCOREABLE,
    bad_label: ['rugged', 'lp_trim'],
    fate_set: displayFateEvents().set,
  };
}

const cl = new MongoClient(CONFIG.APTS_MONGO_URL); await cl.connect();
const apts = cl.db(CONFIG.APTS_MONGO_DB);
const reviews = apts.collection('af_reviews');
const scores = apts.collection('af_launch_scores');
const idx = await getIndexerDb();

if (OPEN) {
  const existing = await reviews.findOne({ _id: REVIEW_ID });
  if (existing && !FORCE) {
    console.log(`review ${REVIEW_ID} is ALREADY OPEN, stamped ${new Date(existing.opened_ts).toISOString()} at block ${existing.opened_block}.`);
    console.log('Re-opening would reset the 7-day clock and discard the launches already accumulated, which is exactly');
    console.log('the "re-run it until it passes" failure 3.17.4 closed a band over. Refusing. (Use --open --force only to correct a mis-stamp.)');
  } else {
    // the chain block the review opens at, read not assumed (REPORTING_RULES 2)
    const head = await idx.collection('signals').find({}, { projection: { block: 1 }, sort: { block: -1 }, limit: 1 }).toArray();
    const openedBlock = head.length ? head[0].block : null;
    const scoredBefore = await scores.countDocuments({});
    const flaggedBefore = await scores.countDocuments({ flagged: true });
    const row = {
      _id: REVIEW_ID, rule: 'OWNER_RULES 3.21e — the bytecode-family component, in union with AF',
      opened_ts: Date.now(), opened_block: openedBlock, review_days: REVIEW_DAYS,
      closes_ts: Date.now() + REVIEW_DAYS * DAY_MS,
      rule_fingerprint: ruleFingerprint(),
      baseline_at_open: { rows_scored: scoredBefore, rows_flagged: flaggedBefore },
      note: 'Precision is reported on launches SCORED AFTER opened_ts ONLY (3.21d). No retuning before this review closes.',
    };
    await reviews.replaceOne({ _id: REVIEW_ID }, row, { upsert: true });
    console.log(`review ${REVIEW_ID} OPENED at ${new Date(row.opened_ts).toISOString()}, block ${openedBlock}.`);
    console.log(`  closes ${new Date(row.closes_ts).toISOString()} (${REVIEW_DAYS} days). NO RETUNING before then (3.21d).`);
    console.log(`  rule fingerprint: ${JSON.stringify(row.rule_fingerprint)}`);
    console.log(`  rows already in af_launch_scores at open (EXCLUDED from the review): ${scoredBefore}, of which flagged ${flaggedBefore}`);
  }
} else {
  const r = await reviews.findOne({ _id: REVIEW_ID });
  if (!r) {
    console.log(`NO REVIEW IS OPEN. Run \`node engine/tools/af-family-review.mjs --open\` first.`);
    console.log('Without a stamped start there is no way to tell a NEW launch from one the thresholds were chosen on,');
    console.log('and precision on the latter is not a measurement (3.21d). Refusing to report a number.');
  } else {
    const now = Date.now();
    const elapsedDays = (now - r.opened_ts) / DAY_MS;
    const nowFp = JSON.stringify(ruleFingerprint()), openFp = JSON.stringify(r.rule_fingerprint);
    console.log(`review ${REVIEW_ID}: opened ${new Date(r.opened_ts).toISOString()} at block ${r.opened_block}`);
    console.log(`  elapsed ${elapsedDays.toFixed(2)} of ${r.review_days} days`);
    if (nowFp !== openFp) {
      console.log('  *** THE RULE HAS CHANGED SINCE THE REVIEW OPENED — 3.21d forbids retuning before it closes. ***');
      console.log(`      at open: ${openFp}`);
      console.log(`      now    : ${nowFp}`);
      console.log('      This review is INVALID and must be re-opened after the owner rules on the change.');
    } else {
      console.log('  rule fingerprint UNCHANGED since open — no retuning has happened (3.21d)');
    }
    // The population: launches SCORED AFTER the stamp. Nothing else.
    const newRows = await scores.find({ scored_ts: { $gte: r.opened_ts } },
      { projection: { flagged: 1, af_flagged: 1, family_flagged: 1, flagged_by: 1, score: 1, family: 1, scored_ts: 1 } }).toArray();
    console.log(`  NEW launches scored since open: ${newRows.length}  <- the ONLY population this review reports on`);
    if (!newRows.length) { console.log('  nothing to report yet.'); }
    else if (elapsedDays < r.review_days && !FORCE) {
      /* THE GUARD. It does not compute the verdict. A precision figure printed with a caveat is a
       * precision figure that gets quoted without the caveat — that is how 3.13's backtest headline
       * outlived its own qualification twice on this project. */
      const remaining = r.review_days - elapsedDays;
      console.log(`\n  REFUSING TO REPORT PRECISION: ${remaining.toFixed(2)} days remain of the ${r.review_days}-day review (3.21e).`);
      console.log('  The number is NOT computed, deliberately. A partial precision in a log is a partial precision');
      console.log('  somebody quotes as the result, and 3.21d exists because a figure measured too early was already');
      console.log('  taken for a measurement once. Come back after the clock runs out.');
      console.log(`  (counts only, which commit to nothing: flagged ${newRows.filter((x) => x.flagged).length} of ${newRows.length})`);
    } else {
      if (FORCE && elapsedDays < r.review_days) {
        console.log('\n  *** --force: THE 7-DAY GUARD WAS OVERRIDDEN. EVERY NUMBER BELOW IS PRE-EMPTIVE AND IS NOT THE REVIEW. ***');
      }
      const { events } = displayFateEvents();
      if (!events) { console.log('  fate set UNKNOWN (pointer unreadable) — no precision can be computed (6.7a).'); }
      else {
        const ids = newRows.map((x) => x._id);
        const anyFate = new Set(), badFate = new Set();
        for (let i = 0; i < ids.length; i += 5000) {
          for (const e of await idx.collection(events)
            .find({ token: { $in: ids.slice(i, i + 5000) } }, { projection: { token: 1, state: 1 } }).toArray()) {
            anyFate.add(e.token); if (e.state === 'rugged' || e.state === 'lp_trim') badFate.add(e.token);
          }
        }
        const bucket = (rows, name) => {
          const lab = rows.filter((x) => anyFate.has(x._id));
          const bad = lab.filter((x) => badFate.has(x._id));
          const unk = rows.length - lab.length;
          console.log(`    ${name.padEnd(22)} flagged ${String(rows.length).padStart(6)}  labelled ${String(lab.length).padStart(6)}  `
            + `rugged/lp_trim ${String(bad.length).padStart(6)}  precision ${lab.length ? (100 * bad.length / lab.length).toFixed(2) + '%' : 'UNKNOWN (no labels yet)'}  `
            + `UNLABELLED ${unk}`);
        };
        console.log('\n  PRECISION ON NEW LAUNCHES ONLY (3.21d). Denominator is the LABELLED subset; unlabelled is stated, never folded in:');
        bucket(newRows.filter((x) => x.flagged), 'union (either half)');
        bucket(newRows.filter((x) => x.af_flagged), 'AF launch score');
        bucket(newRows.filter((x) => x.family_flagged), 'template family');
        bucket(newRows.filter((x) => x.af_flagged && x.family_flagged), 'BOTH (overlap)');
        // the matched base rate on the same population — 3.21b: a precision without its baseline says nothing
        const scoreableUnflagged = newRows.filter((x) => !x.flagged && x.family && x.family.known);
        const lab = scoreableUnflagged.filter((x) => anyFate.has(x._id));
        console.log(`\n  BASELINE on the same population (3.21b — a precision without its base rate says nothing):`);
        console.log(`    unflagged but SCOREABLE  n ${scoreableUnflagged.length}  labelled ${lab.length}  `
          + `rugged/lp_trim ${lab.filter((x) => badFate.has(x._id)).length}  `
          + `rate ${lab.length ? (100 * lab.filter((x) => badFate.has(x._id)).length / lab.length).toFixed(2) + '%' : 'UNKNOWN'}`);
      }
    }
  }
}
await cl.close(); await closeIndexerDb();
