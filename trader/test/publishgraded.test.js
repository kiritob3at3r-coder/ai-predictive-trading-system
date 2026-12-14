#!/usr/bin/env node
'use strict';
/**
 * OWNER_RULES 3.12 — PUBLISH A CALL ONLY ONCE IT IS GRADED.  (task AA §5)
 *
 * While the withhold is on (3.5), an UNRESOLVED call must not appear on any public surface. A
 * call carries `said` — the probability the model gave — so an ungraded call on the stream, in
 * `/api/calls`, in `/api/state.calls` or on the Accuracy page is a published forecast wearing a
 * different type name. A RESOLVED call stays public, labelled "internal model (not published)":
 * the outcome is real, the claim was never published, and the label is what keeps those two
 * facts apart on the page.
 *
 * REPORTING_RULES 7 — every check here makes the guard FIRE and then shows the same call
 * appearing once it is graded, so the test can tell the guard from its absence.
 *
 * Run:  node test/publishgraded.test.js
 */
const vis = require('../src/forecastvisibility');
const accuracy = require('../src/grading/accuracy');

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } return c; };

const CALL = (over) => Object.assign({
  id: '0xtok:12345', token: '0xtok', sym: 'TEST', ts: 1790000000,
  said: 0.61, naive: 0.25, p_raw: 0.58, out: 'passed', variant: 'live',
  graded: false, hit: null, would: null, pnl_usd: null, ref_block: 12345,
  model_version: 'v1.0-trader', engine_model_version: 'v2'
}, over || {});

console.log('== the one function: ungraded is withheld, graded is published and labelled');
{
  const un = vis.callVisibility({ call: CALL(), withhold: true });
  ok(!un.show, `an ungraded call is not published while the withhold is on (${un.reason})`);
  const gr = vis.callVisibility({ call: CALL({ graded: true, hit: 1 }), withhold: true });
  ok(gr.show, 'the SAME call is published once it is graded');
  ok(gr.label === 'internal model (not published)', `and it is labelled: ${JSON.stringify(gr.label)}`);
  const off = vis.callVisibility({ call: CALL(), withhold: false });
  ok(off.show && off.label === null, 'with the withhold off every call is publishable and unlabelled');
  ok(!vis.callVisibility({ call: CALL({ graded: undefined }), withhold: true }).show,
    'an ABSENT graded flag is not `true` — unknown is withheld');
  ok(!vis.callVisibility({ call: CALL({ graded: 'yes' }), withhold: true }).show,
    'and only the boolean true counts, so a truthy string cannot publish a claim');
}

console.log('== the REST projection: /api/calls and /api/state share one filter');
{
  // rest.js reads config.forecastDisplay.withhold, which is ON by default (owner, after task V).
  const rest = require('../src/api/rest');
  const { config } = require('../src/config');
  ok(config.forecastDisplay.withhold === true,
    `the withhold is ON in this process, which is the state under test (${config.forecastDisplay.withhold})`);

  const rows = [CALL({ id: 'a', graded: false }), CALL({ id: 'b', graded: true, hit: 1 }),
    CALL({ id: 'c', graded: false }), CALL({ id: 'd', graded: true, hit: 0 })];
  const pub = rest.publicCalls(rows);
  ok(pub.length === 2, `two of four rows are publishable (got ${pub.length})`);
  ok(pub.every((c) => c.graded === true), 'and every published row is graded');
  ok(pub.every((c) => c.model_note === 'internal model (not published)'),
    'each carries the label the owner asked for');
  ok(!pub.some((c) => c.id === 'a' || c.id === 'c'), 'THE GUARD FIRED: neither ungraded call is present');
  // the ungraded call is exactly what the withhold is about
  ok(rows.filter((r) => !r.graded).every((r) => Number.isFinite(r.said)),
    'the calls that were suppressed were carrying a probability (that is why)');

  // MUTANT CHECK: publicCalls without the filter would publish all four.
  const unfiltered = rows.map((c) => rest.callView(c, { show: true, label: null }));
  ok(unfiltered.length === 4 && unfiltered.some((c) => c.graded === false && Number.isFinite(c.said)),
    'MUTANT CHECK: with the filter removed an ungraded `said` reaches the projection — so the assertion above can fail');

  // the forecaster's version travels with the call (OWNER_RULES 3.11)
  ok(pub.every((c) => c.engine_model_version === 'v2'),
    'and each published call names the FORECASTER that made it, not only the trader');
}

console.log('== the same call appears once graded — one row, two states');
{
  const rest = require('../src/api/rest');
  const call = CALL({ id: 'same' });
  ok(rest.publicCalls([call]).length === 0, 'before grading: absent');
  const graded = Object.assign({}, call, { graded: true, hit: 1, graded_ts: 1790000300 });
  const after = rest.publicCalls([graded]);
  ok(after.length === 1 && after[0].id === 'same', 'after grading: present, and it is the same id');
  ok(after[0].said === call.said && after[0].hit === 1,
    'carrying both what it said and what happened — which is the whole point of publishing it');
}

console.log('== the Accuracy page never sees an ungraded call');
{
  const mixed = [
    CALL({ id: '1', graded: true, hit: 1, said: 0.6, naive: 0.25 }),
    CALL({ id: '2', graded: false, hit: null, said: 0.9, naive: 0.25 }),
    CALL({ id: '3', graded: true, hit: 0, said: 0.5, naive: 0.25 })
  ];
  const a = accuracy.compute(mixed, 'v2') /* OWNER_RULES 3.22c: the card is per published version, so the test names one */;
  ok(a.n === 2, `two graded calls scored, the ungraded one dropped (n=${a.n})`);
  // an ungraded 0.9 that leaked in would move the Brier; prove it would
  const leaked = accuracy.compute(mixed.map((c) => Object.assign({}, c, { graded: true, hit: c.hit === null ? 1 : c.hit })), 'v2');
  ok(leaked.n === 3 && Math.abs(leaked.brier - a.brier) > 1e-9,
    'MUTANT CHECK: including it changes the headline, so the drop is doing work');
}

console.log('== grading is NOT withheld — only the display is (OWNER_RULES 1.5a)');
{
  // The trader records and grades every call regardless. This asserts the suppression lives in
  // the projection and nowhere near the store or the grader.
  const store = require('fs').readFileSync(require.resolve('../src/store.js'), 'utf8');
  ok(!/withhold/.test(store), 'src/store.js does not know about the withhold — every call is still persisted');
  const grader = require('fs').readFileSync(require.resolve('../src/grading/grader.js'), 'utf8');
  ok(!/withhold/.test(grader), 'src/grading/grader.js does not know about it either — every call is still graded');
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: publish-only-graded ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
