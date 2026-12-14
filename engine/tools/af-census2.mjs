#!/usr/bin/env node
/**
 * Stage 2 of the census: decode every candidate's creation transaction and apply the full score.
 * Only launches whose launcher component already scores >= 25 can reach the flag threshold of 75,
 * so stage 1 (af-census.mjs) narrowed 310,339 launches to the candidates this reads.
 * The denominator printed at the end is still the FULL 310,339.
 */
import { MongoClient } from 'mongodb';
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';
import { makeRpc, decodeLaunchPayload } from '../src/model/creationtx.js';
import { makeNodeBudget, budgetedRpc, nodeDataAgeReader } from '../src/model/nodebudget.js';
import { creationFacts, scoreLaunch, launcherEnrichment } from '../src/model/launchscam.js';

const rawRpc = makeRpc(process.env.RPC_HTTP || CONFIG.CHAIN_RPC_URL);
const budget = makeNodeBudget({
  dataAgeS: nodeDataAgeReader(rawRpc),
  onPause: (e) => console.log(`  PAUSED (OWNER_RULES 8.11): ${e.reason} — rh-ingest has priority`),
});
const rpc = budgetedRpc(rawRpc, budget);
const idx = await getIndexerDb();
const cl = new MongoClient(CONFIG.APTS_MONGO_URL); await cl.connect();
const apts = cl.db(CONFIG.APTS_MONGO_DB);
const TOTAL_LAUNCHES = await apts.collection('af_token_launch').countDocuments({});

const cands = await apts.collection('af_launch_candidates').find({}).toArray();
console.log(`candidates ${cands.length} of ${TOTAL_LAUNCHES} launches`);

const fateBy = new Map();
for (const f of await idx.collection('token_fate').find({}, { projection: { token: 1, state: 1 } }).toArray()) fateBy.set(f.token, f.state);
const isRug = (s) => s === 'rugged' || s === 'lp_trim';

const CONC = 8;   // batch size only; the budget caps 2 in flight and 20 rps (OWNER_RULES 8.11)
const results = [];
let done = 0, txMiss = 0, supplyMiss = 0;
const t0 = Date.now();
for (let i = 0; i < cands.length; i += CONC) {
  await Promise.all(cands.slice(i, i + CONC).map(async (c) => {
    let tx, supply = null;
    try { tx = await rpc('eth_getTransactionByHash', [c.tx_hash]); } catch { tx = null; }
    if (!tx) { txMiss++; return; }
    try { const r = await rpc('eth_call', [{ to: c.token, data: '0x18160ddd' }, 'latest']); supply = (r && r !== '0x') ? BigInt(r) : null; } catch { supply = null; }
    if (supply === null) supplyMiss++;
    const norm = { hash: tx.hash, from: (tx.from || '').toLowerCase(), to: tx.to ? tx.to.toLowerCase() : null, input: tx.input || '0x', value: BigInt(tx.value || '0x0') };
    let decoded;
    try { decoded = decodeLaunchPayload(norm, { totalSupplyRaw: supply }); } catch { return; }
    const facts = creationFacts(decoded, { totalSupplyRaw: supply, deployer: norm.from });
    const lenr = launcherEnrichment({ rugged: c.s?.rugged ?? c.rugged, fate_known: c.s?.fate_known ?? c.fate_known },
      { rugged: 1, fate_known: 1 });
    // stage 1 already computed the ratio under a correct block bound; reuse it verbatim
    const l = { known: true, value: { ratio: c.ratio, rate: 0, base: c.base, n: 0 },
      why: `launcher rug rate is ${c.ratio.toFixed(2)}x the chain baseline at the launch block` };
    const out = scoreLaunch({ token: c.token, launcher: l, facts, deployer_address: norm.from, launcher_address: norm.to });
    results.push({ token: c.token, score: out.score, flagged: out.flagged,
      funded: facts.funded.known ? facts.funded.value.count : null,
      air: facts.airdropped.known ? facts.airdropped.value.count : null,
      burn: facts.burn_share.known ? facts.burn_share.value : null,
      tier: c.tier, fate: fateBy.get(c.token) ?? null });
  }));
  done += CONC;
  if (done % 8000 === 0) console.log(`  ${Math.min(done, cands.length)}/${cands.length} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
console.log(`decoded ${results.length}; tx not found ${txMiss}; total supply unreadable ${supplyMiss}`);

const flagged = results.filter((r) => r.flagged);
const notFlagged = results.filter((r) => !r.flagged);
function rate(rows) { let r = 0, k = 0; for (const x of rows) if (x.fate) { k++; if (isRug(x.fate)) r++; } return { r, k, p: k ? r / k : null }; }
const a = rate(flagged), b = rate(notFlagged);

// everything the candidate set excluded
const candSet = new Set(cands.map((c) => c.token));
const others = (await apts.collection('af_token_launch').find({}, { projection: { token: 1 } }).toArray())
  .filter((x) => !candSet.has(x.token)).map((x) => ({ fate: fateBy.get(x.token) ?? null }));
const c3 = rate(others);

console.log(`\n=== CENSUS RESULT — denominator ${TOTAL_LAUNCHES} launches ===`);
console.log(`FLAGGED (score >= 75)       ${flagged.length}  = ${(100 * flagged.length / TOTAL_LAUNCHES).toFixed(3)}% of all launches`);
console.log(`  of those with a known fate: ${a.r}/${a.k} rugged = ${a.p === null ? 'n/a' : (100 * a.p).toFixed(2) + '%'}   <- PRECISION`);
console.log(`candidate but NOT flagged   ${notFlagged.length}`);
console.log(`  rugged: ${b.r}/${b.k} = ${b.p === null ? 'n/a' : (100 * b.p).toFixed(2) + '%'}`);
console.log(`never a candidate           ${others.length}`);
console.log(`  rugged: ${c3.r}/${c3.k} = ${c3.p === null ? 'n/a' : (100 * c3.p).toFixed(2) + '%'}   <- the population the score does NOT touch`);
const allRug = a.r + b.r + c3.r, allKnown = a.k + b.k + c3.k;
console.log(`\nchain-wide rug rate          ${allRug}/${allKnown} = ${(100 * allRug / allKnown).toFixed(2)}%`);
console.log(`RECALL of the flag           ${a.r}/${allRug} = ${(100 * a.r / allRug).toFixed(2)}% of all rugged tokens are caught AT BLOCK 0`);
const fundedKnown = results.filter((r) => r.funded !== null).length;
console.log(`\ndecode coverage: ETH-funding array decoded on ${fundedKnown}/${results.length} = ${(100 * fundedKnown / results.length).toFixed(2)}% of candidates; the rest report UNKNOWN, not zero`);
await apts.collection('af_launch_scores').deleteMany({});
for (let i = 0; i < results.length; i += 5000) await apts.collection('af_launch_scores').insertMany(results.slice(i, i + 5000).map((r) => ({ _id: r.token, ...r })), { ordered: false });
console.log('node budget (OWNER_RULES 8.11):', JSON.stringify(budget.report()));
await cl.close(); await closeIndexerDb();
