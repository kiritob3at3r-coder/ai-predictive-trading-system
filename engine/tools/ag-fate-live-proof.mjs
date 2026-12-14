#!/usr/bin/env node
/**
 * TASK AG — THE LIVE PROOF, ON REAL DATA, AGAINST THE REAL POINTER.
 *
 * `test/fate-watchlist.test.js` proves the rules with rows it makes up, which is what a unit
 * test is for. This asks the other question: **does the guard fire on the data that is actually
 * in the database right now, read through the code that is actually deployed?**
 *
 * Nothing here writes. It reads `token_fate_v<n>` / `token_fate_events_v<n>` through the
 * engine's read-only wrapper and reads the DISPLAY pointer file. No node RPC is made, so the
 * OWNER_RULES 8.11 budget is not touched at all; the only cost is a handful of Mongo reads.
 *
 *   §A  the pointer, as deployed: which set, and what it withholds
 *   §B  the CENSUS: how much of the live fate set `stillborn` is, so the size of what the guard
 *       is holding back is stated rather than asserted
 *   §C  GUARD FIRES on REAL `stillborn` rows — the engine's reader and the page's reader, both
 *   §D  CONTROL on the SAME rows with an empty list: they publish. So §C is the rule
 *   §E  GUARD FIRES on the TIMELINE: real `stillborn` transitions are dropped from a real
 *       token's event list, and the rest of that token's timeline still comes through
 *   §F  the removal set, measured against the live collection
 *
 * Run:  node tools/ag-fate-live-proof.mjs
 */
import { IndexerReader } from '../src/source/indexer.js';
import { closeIndexerDb } from '../src/db/readonly.js';
import { FateWatch, readFatePointer, publishableFate, REMOVING_STATES } from '../src/state/fate.js';

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? '  → ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};
const sec = (s) => console.log(`\n${s}`);
const n = (x) => Number(x).toLocaleString('en-US');

const reader = await IndexerReader.open();
const tip = await reader.tip();

sec('§A  THE DISPLAY POINTER, AS DEPLOYED');
const ptr = readFatePointer();
ok(ptr.events !== null, 'the pointer is readable', `${ptr.set}: ${ptr.fate} / ${ptr.events}`);
ok(ptr.unpublished.includes('stillborn'),
  'and `stillborn` is on its unpublished_states list (OWNER_RULES 5.13)', JSON.stringify(ptr.unpublished));

sec('§B  CENSUS of the live fate set — the denominator, stated');
const byState = await reader.c(ptr.fate).aggregate(
  [{ $group: { _id: '$state', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray();
const total = byState.reduce((a, r) => a + r.n, 0);
const count = (s) => (byState.find((r) => r._id === s)?.n ?? 0);
for (const r of byState) console.log(`      ${String(r._id).padEnd(16)} ${String(n(r.n)).padStart(9)}  ${(100 * r.n / total).toFixed(1)}%`);
console.log(`      ${'TOTAL'.padEnd(16)} ${String(n(total)).padStart(9)}`);
const sb = count('stillborn');
ok(sb > 0, 'the set contains `stillborn` rows — it is withheld by the READER, not absent from the data',
  `${n(sb)} of ${n(total)} tokens = ${(100 * sb / total).toFixed(1)}%`);
ok(REMOVING_STATES.every((s) => byState.some((r) => r._id === s)),
  'and every state the watchlist removes on exists in it', REMOVING_STATES.join(', '));
const removable = REMOVING_STATES.reduce((a, s) => a + count(s), 0);
console.log(`      tokens whose CURRENT state removes them from the watchlist: ${n(removable)}`
  + ` (${(100 * removable / total).toFixed(1)}% of ${n(total)})`);

sec('§C  GUARD FIRES on real rows — `stillborn` is withheld by BOTH readers');
const realSb = await reader.c(ptr.fate).find({ state: 'stillborn' }, { limit: 5 }).toArray();
ok(realSb.length > 0, 'five real `stillborn` rows read from the live collection', `${realSb.length} rows`);
ok(realSb.every((r) => publishableFate(r, ptr) === null),
  'the ENGINE\'s reader withholds every one of them, whole', `${realSb.length} of ${realSb.length} withheld`);
/* The PAGE's reader is a CommonJS module in the trader tree, loaded here through
 * `createRequire` so this proof exercises the DEPLOYED file rather than a copy of its rules. */
const { createRequire } = await import('node:module');
const { publishableFate: pagePublishable, fateCollections } =
  createRequire(import.meta.url)('/home/apts/trader/src/api/tokenview.js');
const fc = fateCollections();
ok(fc.unpublished.includes('stillborn'), 'the PAGE\'s reader reads the same list from the same file',
  JSON.stringify(fc.unpublished));
ok(realSb.every((r) => pagePublishable(r, fc) === null),
  'and the PAGE\'s reader withholds the same rows', `${realSb.length} of ${realSb.length} withheld`);

sec('§D  CONTROL — the same rows, the same code, an empty list');
const openPtr = { ...ptr, unpublished: [] };
const openFc = { ...fc, unpublished: [] };
ok(realSb.every((r) => publishableFate(r, openPtr)?.state === 'stillborn'),
  'with nothing withheld the ENGINE publishes them — so §C is the RULE, not a broken read');
ok(realSb.every((r) => pagePublishable(r, openFc)?.state === 'stillborn'),
  'and so does the PAGE');

sec('§E  GUARD FIRES on the TIMELINE — a real token\'s event list, filtered row by row');
const sbEv = await reader.c(ptr.events).findOne({ state: 'stillborn' });
ok(Boolean(sbEv), 'a real `stillborn` TRANSITION exists in the event log', sbEv && sbEv._id);
if (sbEv) {
  const rows = await reader.c(ptr.events).find({ token: sbEv.token }, { sort: { seq: 1 }, limit: 60 }).toArray();
  const kept = rows.filter((r) => pagePublishable(r, fc) !== null);
  const dropped = rows.length - kept.length;
  ok(dropped > 0, 'its timeline contains rows the guard drops',
    `${dropped} of ${rows.length} rows withheld (${rows.map((r) => r.state).join(' → ')})`);
  ok(!kept.some((r) => r.state === 'stillborn'), 'and no `stillborn` row survives into what the page is sent');
  const keptOpen = rows.filter((r) => pagePublishable(r, openFc) !== null);
  ok(keptOpen.length === rows.length,
    'CONTROL: the same timeline with an empty list keeps every row', `${keptOpen.length} of ${rows.length}`);
}
const sbEvents = await reader.c(ptr.events).countDocuments({ state: 'stillborn' });
const allEvents = await reader.c(ptr.events).estimatedDocumentCount();
console.log(`      stillborn transitions in ${ptr.events}: ${n(sbEvents)} of about ${n(allEvents)}`);

sec('§F  THE REMOVING FATES, read as the engine reads them, as of the live tip');
const sample = (await reader.c(ptr.events)
  .find({ state: { $in: REMOVING_STATES } }, { sort: { block: -1 }, limit: 40 }).toArray())
  .map((r) => r.token);
const watch = new FateWatch(reader);
const found = await watch.scan([...new Set(sample)], { block: tip.block, ts: tip.ts });
ok(found.size > 0, 'the engine\'s reader finds them on the live set',
  `${found.size} of ${new Set(sample).size} tokens carry a removing fate`);
const withTx = [...found.values()].filter((f) => f.tx).length;
ok(withTx > 0, 'and they carry the transaction the finding was made on (the evidence link)',
  `${withTx} of ${found.size} rows have a tx_hash`);
const anySet = [...found.values()].every((f) => f.set === ptr.set);
ok(anySet, 'every one names the set it came from', String(ptr.set));
// the same read, as of a block BEFORE those events: the bound must hide them.
const oldest = Math.min(...[...found.values()].map((f) => f.block));
const past = await watch.scan([...new Set(sample)], { block: oldest - 1, ts: 0 });
ok(past.size < found.size,
  'GUARD FIRES: as of a block before the oldest of them, the same query returns fewer — the read is bounded',
  `${past.size} at block ${n(oldest - 1)} vs ${found.size} at the tip`);

await closeIndexerDb();
console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'}`);
process.exit(failures === 0 ? 0 : 1);
