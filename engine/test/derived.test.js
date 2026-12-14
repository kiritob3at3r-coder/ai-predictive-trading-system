#!/usr/bin/env node
/**
 * The derived-collection switch (rule 5). Proves that:
 *   - while task B's collections are empty, the engine says so and invents nothing
 *   - with the same code and a config flag, the crew and follow_edge paths light up
 *
 * Run:  node test/derived.test.js
 */
import { DerivedSource } from '../src/source/derived.js';
import { crewAgent, walletsAgent } from '../src/agents/index.js';
import { TokenState } from '../src/state/tokens.js';
import { CONFIG } from '../config.js';

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } return c; };

const CREW_A = '0x1111111111111111111111111111111111111111';
const CREW_B = '0x2222222222222222222222222222222222222222';
const BG = '0x4444444444444444444444444444444444444444';
const PLAIN = '0x7777777777777777777777777777777777777777';

function tokenWithBuyers() {
  const st = new TokenState('0xfixturetoken0000000000000000000000000001');
  st.sym = 'FIX'; st.decimals = 18; st.deploy_ts = 1000; st.last_ts = 1060; st.last_block = 69900000;
  for (const w of [CREW_A, CREW_B, BG, PLAIN]) {
    st.buyers.set(w, { first_buy_block: 69900000, first_buy_ts: 1005, usd_in: 100, usd_out: 0, tokens: 1e6, tokens_in: 1e6 });
  }
  return st;
}

const stubReader = {
  walletScores: async () => new Map(),
  find: async () => [],
  findOne: async () => null,
  c: () => ({ estimatedDocumentCount: async () => 0 }),
  db: { listCollections: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
};
const ctxBase = {
  reader: stubReader, asOf: { block: 69900000, ts: 1060 },
  population: { walletDefaults: async () => null, flowDefaults: async () => null, deployPriors: async () => null },
};

console.log('== before task B fills the collections');
{
  CONFIG.DERIVED_FIXTURES = false;
  const d = new DerivedSource(stubReader);
  d.mode = 'auto';
  await d.refresh(true);
  ok(Object.values(d.available).every((v) => v === false), 'nothing is reported as available');
  const st = tokenWithBuyers();
  const crew = await crewAgent(st, { ...ctxBase, derived: d });
  ok(/not been built yet/.test(crew.line), 'the crew line says the collection has not been built yet');
  ok(crew.sim.crewMembers.size === 0, 'no crew members are invented');
  ok(crew.facts.crews_present === 0 && crew.facts.exits === 0, 'no crew numbers are invented');
  const wal = await walletsAgent(st, { ...ctxBase, derived: d });
  ok(/follow_edges not built yet/.test(wal.line), 'the wallets line says follow_edges is missing');
  ok(wal.sim.expected.length === 0, 'no expected followers are invented');
  ok(d.missingNote() !== null && /crews/.test(d.missingNote()), 'missingNote() names the missing collections');
}

console.log('== with the fixtures switched on (same code, a config flag)');
{
  CONFIG.DERIVED_FIXTURES = true;
  const d = new DerivedSource(stubReader);
  await d.refresh(true);
  ok(d.available.crews && d.available.follow_edges, 'crews and follow_edges are available');
  const st = tokenWithBuyers();
  const crew = await crewAgent(st, { ...ctxBase, derived: d });
  // task G section 4: the `background` flag and its zero-weighting are gone. Both fixture crews
  // now count, INCLUDING the one flagged background — the flag is no longer read at all.
  // Measured justification: across 1,828 real crews the maximum presence_share_24h is 0.0587
  // against a 0.5 threshold, so the flag never fired on this chain.
  ok(crew.facts.crews_present === 2, `both crews are present, the background flag is not read (got ${crew.facts.crews_present})`);
  ok(crew.facts.background_crews === undefined, 'the agent no longer reports a background-crew count at all');
  // Task L group E: no raw crew ids in anything the browser prints. The line names the crew
  // the way the Crews page does ("Crew FIXT" from crew_fixture_live01), and the raw id must
  // NOT appear — this assertion is the guard for that rule, so it checks both halves.
  ok(/Crew FIXT/.test(crew.line) && /1\.62/.test(crew.line) && /47%/.test(crew.line), `the crew line names the crew and quotes the real numbers (got: ${crew.line})`);
  ok(!/crew_fixture/.test(crew.line), `no raw crew id in the crew line (got: ${crew.line})`);
  ok(/AUC 0\.514/.test(crew.line), 'the crew line says crew evidence carries no weight in the probability, and why');
  ok(crew.sim.crewMembers.size === 3, `the crew members that bought are actors (got ${crew.sim.crewMembers.size})`);
  ok(crew.sim.crewMembers.get(CREW_A)._id === 'crew_fixture_live01', 'the member maps to its crew');

  const wal = await walletsAgent(st, { ...ctxBase, derived: d });
  ok(wal.sim.expected.length === 3, `three followers are expected from follow_edges (got ${wal.sim.expected.length})`);
  ok(/3 followers expected/.test(wal.line), 'the wallets line reports them');
  ok(wal.sim.expected.every((e) => e.lag_blocks_p50 > 0 && e.follow_rate > 0), 'each edge carries a lag and a follow rate');
  ok(d.missingNote() === 'derived collections not available yet: token_outcomes',
    'missingNote() names only what is genuinely missing (token_outcomes has no fixture on purpose)');
  CONFIG.DERIVED_FIXTURES = false;
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: derived ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
