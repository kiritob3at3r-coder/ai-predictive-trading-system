'use strict';
/** Runs every apts-trader test in order. Exits non-zero if any of them fails. */
const { spawnSync } = require('child_process');
const path = require('path');

// TASK AR — required FIRST. It fixes ONE throwaway database name for this whole run and exports it
// through the environment, so the suites below share a database with each other (as they always
// have) and with no other run. Two concurrent `node test/run.js` invocations used to share the
// single name `apts_test`, and on 2026-09-24 that made `tradingswitch` report
// "1 order(s) placed with APTS_TRADING_ENABLED unset" for an order the OTHER run had written.
const { TEST_DB } = require('./isolation');

const SUITES = [
  ['read-only indexer access', 'readonly.test.js'],
  ['fail closed on stale chain data (OWNER_RULES 6.18)', 'data-delayed.test.js'],
  ['withhold p >= 0.40 pending the calibration review (OWNER_RULES 3.22b)', 'under-review.test.js'],
  ['read-only chain access (task R)', 'chainread.test.js'],
  ['paper only', 'paperonly.test.js'],
  ['observe-only on a cold start', 'observeonly.test.js'],
  ['the trading switch (task O)', 'tradingswitch.test.js'],
  ['fee ceiling, dynamic-fee flag, both fee legs, the WHOLE fee constant (tasks N/AW)', 'fees.test.js'],
  ['the curve constants are READ per contract or REFUSED (task AW, OWNER_RULES 3.30a)', 'curve.test.js'],
  ['a rug is VALUED at a total loss, the way the replay values it (task AW, OWNER_RULES 3.29)', 'rugvaluation.test.js'],
  ['rank-matched naive shadow book', 'shadow.test.js'],
  ['the ONE shared reader for all measurement (OWNER_RULES 3.20)', 'statereader.test.js'],
  ['one forecast-visibility function, at serve time (task Y)', 'forecastvisibility.test.js'],
  ['the installed artifact\'s served bands, end to end (task AJ)', 'installed-bands.test.js'],
  ['publish a call only once it is graded (task AA)', 'publishgraded.test.js'],
  ['grade what we serve: one per token per 30 s, block-anchored (OWNER_RULES 3.14/3.23)', 'servedgrades.test.js'],
  ['chain freshness gates health (task AP, OWNER_RULES 6.17)', 'freshness.test.js'],
  ['unpublished fate states are withheld (OWNER_RULES 5.13)', 'unpublishedfate.test.js'],
  ['the fate refusal, its own reason and its own firing test (task AG)', 'fatevisibility.test.js'],
  ['the scam-launch label, served (OWNER_RULES 3.21/3.21c)', 'scam-launch.test.js'],
  ['the bytecode-family half of the scam union, served (OWNER_RULES 3.21e)', 'scam-launch-family.test.js'],
  ['CONTRACT v1.1 conformance', 'contract.test.js'],
  ['proposals / admin token', 'proposals.test.js']
];

let failed = [];
for (const [name, file] of SUITES) {
  console.log(`\n${'='.repeat(72)}\n${name}  (test/${file})\n${'='.repeat(72)}`);
  // Task N: OWNER_RULES 6.3 makes a token with no readable or measurable fee UNTRADEABLE, and the
  // mock engine's tokens are random addresses that exist in no indexer. Without this stand-in the
  // in-process suites could not reach the order path at all. It only ever applies to a token with
  // no pool and no swap indexed anywhere — see mockFee() in src/trader/fees.js — and the pm2
  // ecosystem file does not set it.
  const env = Object.assign({ APTS_TEST_FEE_STANDIN: '1' }, process.env);
  const r = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit', env, cwd: path.resolve(__dirname, '..') });
  if (r.status !== 0) failed.push(name);
}

console.log(`\n${'='.repeat(72)}`);

/** The run's own database is dropped on the way out, so a unique name does not mean a leak. */
async function cleanup() {
  try {
    const { MongoClient } = require('mongodb');
    const { config } = require('../src/config');
    const c = new MongoClient(config.apts.url);
    await c.connect();
    await c.db(TEST_DB).dropDatabase();
    await c.close();
    console.log(`dropped this run's throwaway database: ${TEST_DB}`);
  } catch (e) {
    console.log(`could not drop ${TEST_DB}: ${e.message}`);
  }
}

cleanup().then(() => {
  if (failed.length) { console.log(`FAILED: ${failed.join(', ')}`); process.exit(1); }
  console.log(`ALL ${SUITES.length} SUITES PASSED`);
  process.exit(0);
});
