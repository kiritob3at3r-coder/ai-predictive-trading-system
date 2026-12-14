/**
 * OWNER_RULES 3.22b — every public forecast with p >= 0.40 is withheld as `under_review`.
 *
 * The owner found this on the Accuracy card: v2.2's live reliability INVERTS above the base rate.
 * 654 graded calls said 43.5% and 2.8% happened; 212 said 53.0% and 5.2% happened; and the
 * inversion survives inside a single age band (said 35.5% -> 44.0% happened, then said 42.5% ->
 * 0 hits of 52). Those are the bins trading would act on, so 1.5's precondition is not met.
 *
 * This test must FAIL if the gate is removed. Every case is a refusal OBSERVED (REPORTING_RULES 7),
 * each paired with a positive control so a blanket refusal cannot pass either.
 */
const assert = require('assert');
const vis = require('../src/forecastvisibility');

let checks = 0, fired = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log('  ok    ' + m); };
const fires = (c, m) => { assert.ok(c, m); checks++; fired++; console.log('  FIRES ' + m); };

const base = {
  forecast: { p_target: 0.10, ts: 1020, block: 100 },
  deployTs: 1000, nowTs: 1030, trainingWindowS: 120,
  bands: [[0, 60], [120, 300], [1800, 7200]], withhold: false, dataDelayed: false
};
/* OWNER_RULES 3.25 — the gate is LIFTED in production, so the test ARMS it explicitly. That is
 * what keeps this test meaningful after the lift: it proves the mechanism still refuses when armed,
 * and the `off` case below proves production is genuinely not arming it. */
const at = (p) => vis.forecastVisibility(Object.assign({}, base,
  { forecast: { p_target: p, ts: 1020, block: 100 }, underReviewFrom: 0.40 }));
const unarmed = (p) => vis.forecastVisibility(Object.assign({}, base,
  { forecast: { p_target: p, ts: 1020, block: 100 } }));

console.log('\n== A. the premise: below the line a probability still serves ==');
ok(at(0.10).show === true, 'POSITIVE CONTROL: p=0.10 serves');
ok(at(0.399).show === true, 'POSITIVE CONTROL: p=0.399 serves — the gate is not a blanket refusal');

console.log('\n== B. the guard FIRES at and above 0.40 ==');
fires(at(0.40).show === false, 'p=0.40 exactly is withheld (>=, not >)');
fires(at(0.40).reason === 'under_review', 'and the reason is under_review — got ' + at(0.40).reason);
fires(at(0.435).show === false, 'p=0.435 — the measured 2.8%-happened bin — is withheld');
fires(at(0.53).show === false, 'p=0.53 — the measured 5.2%-happened bin — is withheld');
fires(at(0.99).show === false, 'p=0.99 is withheld');
ok(typeof at(0.40).label === 'string' && /review/i.test(at(0.40).label), 'the public label names a review — "' + at(0.40).label + '"');

console.log('\n== C. it is a DISTINCT fourth reason, never collapsed into the other three ==');
const g = vis.forecastVisibility(Object.assign({}, base, { forecast: { p_target: 0.5, ts: 1020, block: 100 }, withhold: true }));
fires(g.reason === 'model_update', 'the GLOBAL withhold still outranks it (more general, decided earlier) — ' + g.reason);
const d = vis.forecastVisibility(Object.assign({}, base, { forecast: { p_target: 0.5, ts: 1020, block: 100 }, dataDelayed: true }));
fires(d.reason === 'data_delayed', 'stale data still outranks it — ' + d.reason);
const z = vis.forecastVisibility(Object.assign({}, base, { forecast: { p_target: 0, ts: 1020, block: 100 } }));
fires(z.reason === 'zero_probability', 'a hard zero is still zero_probability, not under_review — ' + z.reason);
ok(at(0.5).reason !== 'model_update' && at(0.5).reason !== 'data_delayed' && at(0.5).reason !== 'scam_launch',
   'and on its own it is none of the other three');

console.log('\n== D. the threshold is the one the owner set, in the shipped source ==');
ok(unarmed(0.99).show === true, 'LIFTED (OWNER_RULES 3.25): with no threshold supplied, p=0.99 SERVES — production does not arm it');
ok(unarmed(0.99).reason === null, 'and no reason is given, because nothing refused it');
const src = require('fs').readFileSync(require.resolve('../src/forecastvisibility'), 'utf8');
ok(/inp\.underReviewFrom/.test(src), 'the threshold is an INPUT, so production controls it and the test can arm it');
ok(/reviewFrom !== null && p >= reviewFrom/.test(src), 'the gate is present and off when no threshold is given');

console.log('\n== E. grading is NOT affected — the call is still written and scored ==');
ok(typeof vis.callVisibility === 'function', 'call visibility is a separate decision from forecast visibility');
const c1 = vis.callVisibility({ call: { said: 0.9, graded: true, hit: 1 }, withhold: false });
ok(c1.show === true, 'a graded call at p=0.9 is still PUBLISHABLE as a call — the withhold is on the live forecast, not the record');

console.log('\nUNDER REVIEW PASSED — ' + checks + ' checks, ' + fired + ' of them a refusal observed firing.\n');
