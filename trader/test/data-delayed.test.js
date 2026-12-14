/**
 * OWNER_RULES 6.18 — fail closed on stale chain data.
 *
 * The owner found the defect: 6.17 made staleness VISIBLE but not WITHHOLDING, so across five stall
 * episodes — including one peaking at 329 s — forecasts kept being served on every surface. 310
 * forecasts and 55 calls were published inside that window alone.
 *
 * This test exists to make that impossible, so it must FAIL if the gate is removed. Every case below
 * is a refusal being OBSERVED, not a happy path being confirmed (REPORTING_RULES 7), and each is
 * paired with a positive control so a blanket refusal cannot pass either.
 */
const assert = require('assert');
const vis = require('../src/forecastvisibility');
const ch = require('../src/chainhealth');

let checks = 0, fired = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log('  ok   ' + m); };
const firesOk = (c, m) => { assert.ok(c, m); checks++; fired++; console.log('  FIRES ' + m); };

const base = {
  // produced at 1020 => age 20 s, and served at age 30 s: the SAME band [0,60], so the
  // band rule is satisfied and any refusal below is attributable to staleness alone.
  forecast: { p_target: 0.30, ts: 1020, block: 100 },
  deployTs: 1000, nowTs: 1030, trainingWindowS: 120,
  bands: [[0, 60], [120, 300], [1800, 7200]], withhold: false
};

console.log('\n== A. the premise: this forecast IS served when the data is fresh ==');
const good = vis.forecastVisibility(Object.assign({}, base, { dataDelayed: false }));
ok(good.show === true, 'POSITIVE CONTROL: fresh data serves the probability — ' + JSON.stringify(good));

console.log('\n== B. the guard FIRES on stale data, on the same input ==');
const bad = vis.forecastVisibility(Object.assign({}, base, { dataDelayed: true }));
firesOk(bad.show === false, 'stale data withholds the SAME forecast that just served');
firesOk(bad.reason === 'data_delayed', 'and the reason is data_delayed, not a token-specific excuse — got ' + bad.reason);
ok(typeof bad.label === 'string' && /delay/i.test(bad.label), 'the public label says the data is delayed — "' + bad.label + '"');

console.log('\n== C. it outranks every token-specific test (staleness is not about one token) ==');
const zero = vis.forecastVisibility(Object.assign({}, base, { forecast: { p_target: 0, ts: 1020, block: 1 }, dataDelayed: true }));
firesOk(zero.reason === 'data_delayed', 'a zero-probability forecast still reports data_delayed first — ' + zero.reason);
const none = vis.forecastVisibility(Object.assign({}, base, { forecast: null, dataDelayed: true }));
firesOk(none.show === false, 'no forecast + stale data still withholds');

console.log('\n== D. FAIL CLOSED: unknown is not healthy ==');
firesOk(ch.isDataDelayed(null, 0) === true, 'no chain-health holder at all -> delayed');
firesOk(ch.isDataDelayed({}, 0) === true, 'a holder with no current() -> delayed');
firesOk(ch.isDataDelayed({ current: () => { throw new Error('boom'); } }, 0) === true, 'a holder that throws -> delayed');
firesOk(ch.isDataDelayed({ current: () => ({}) }, 0) === true, 'a verdict with no healthy field -> delayed');
firesOk(ch.isDataDelayed({ current: () => ({ healthy: false }) }, 0) === true, 'an explicitly unhealthy verdict -> delayed');
ok(ch.isDataDelayed({ current: () => ({ healthy: true }) }, 0) === false, 'POSITIVE CONTROL: healthy === true is the only way through');

console.log('\n== E. MUTATION: remove the gate and this test must notice ==');
const src = require('fs').readFileSync(require.resolve('../src/forecastvisibility'), 'utf8');
ok(/inp\.dataDelayed === true/.test(src), 'the gate is present in the shipped source');
ok(/DATA_DELAYED/.test(src) && /data_delayed:/.test(src), 'the reason and its public label are both shipped');

console.log('\n== F. EVERY SURFACE passes the verdict — not just /api/state ==');
const fs = require('fs');
const idx = fs.readFileSync(require.resolve('../src/index'), 'utf8');
const tv  = fs.readFileSync(require.resolve('../src/api/tokenview'), 'utf8');
ok(/dataDelayed:\s*chainHealthMod\.isDataDelayed/.test(idx), '/api/state and the stream pass dataDelayed');
const tvHits = (tv.match(/dataDelayed:\s*chainHealthMod\.isDataDelayed/g) || []).length;
ok(tvHits === 2, 'the token page AND the cache-hit revisit path both pass it — found ' + tvHits + ' of 2');
const calls = (tv.match(/vis\.forecastVisibility\(/g) || []).length;
ok(tvHits === calls, 'every forecastVisibility call in tokenview passes it (' + tvHits + '/' + calls + ')');

console.log('\nDATA DELAYED PASSED — ' + checks + ' checks, ' + fired + ' of them a refusal observed firing.\n');
