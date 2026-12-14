#!/usr/bin/env node
/**
 * Build `apts.af_token_launch` — the LAUNCHER index. (OWNER_RULES 3.21 component 1.)
 *
 * WHY THIS EXISTS. `contract_creations` has no `to` field, so the address a token was launched
 * THROUGH is stored nowhere. Task AF's earlier verification recorded that as "launcher reputation
 * cannot be computed from stored data" — correct about the indexer, and the gap is closed here by
 * resolving `eth_getTransactionByHash(tx_hash).to` per creation and storing the result in OUR OWN
 * database (OWNER_RULES 8.6: rhintel is read-only; `apts` is ours).
 *
 * This is a CENSUS, not a sample. Measured RPC throughput on the local node is ~1,277 tx/s, so
 * every `token_deployed` signal is resolvable in minutes and there is no reason to sample.
 *
 * Each row is block-stamped with the creation block so every read of it can be bounded (6.5).
 */
import { MongoClient } from 'mongodb';
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';
import { makeRpc } from '../src/model/creationtx.js';
import { makeNodeBudget, budgetedRpc, nodeDataAgeReader } from '../src/model/nodebudget.js';

const RPC_URL = process.env.RPC_HTTP || 'http://127.0.0.1:8547';
// OWNER_RULES 8.11: concurrency is the BUDGET's to decide, not this job's. The old value here
// was 40 in flight at ~1,500 req/s — exactly the shape of neighbour the rule was written about.
const CONC = Number(process.env.AF_CONC || 8);   // batch size only; the budget still caps 2 in flight
const LIMIT = process.env.AF_LIMIT ? Number(process.env.AF_LIMIT) : 0;

const rawRpc = makeRpc(RPC_URL);
const budget = makeNodeBudget({
  dataAgeS: nodeDataAgeReader(rawRpc),
  onPause: (e) => console.log(`  PAUSED (OWNER_RULES 8.11): ${e.reason} — rh-ingest has priority`),
});
const rpc = budgetedRpc(rawRpc, budget);
const idx = await getIndexerDb();
const apts = new MongoClient(CONFIG.APTS_MONGO_URL);
await apts.connect();
const out = apts.db(CONFIG.APTS_MONGO_DB).collection('af_token_launch');
await out.createIndex({ launcher: 1, block: 1 });
await out.createIndex({ block: 1 });

const sigs = idx.collection('signals');
const cur = sigs.find({ type: 'token_deployed' },
  { projection: { token: 1, 'state_snapshot.deploy.creation.mint_block': 1,
                  'state_snapshot.deploy.creation.mint_tx': 1,
                  'state_snapshot.deploy.creation.recipient': 1 } });

let seen = 0, wrote = 0, noTx = 0, noHash = 0, bare = 0;
let batch = [];
const t0 = Date.now();

async function flush() {
  if (!batch.length) return;
  const ops = batch.map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } }));
  await out.bulkWrite(ops, { ordered: false });
  wrote += batch.length; batch = [];
}

let pending = [];
async function drain() {
  const rows = pending; pending = [];
  await Promise.all(rows.map(async (r) => {
    const c = r.state_snapshot?.deploy?.creation || {};
    const hash = c.mint_tx;
    if (!hash) { noHash++; return; }
    let tx = null;
    try { tx = await rpc('eth_getTransactionByHash', [hash]); } catch { /* counted below */ }
    if (!tx) { noTx++; return; }
    if (!tx.to) bare++;
    batch.push({
      _id: r.token,
      token: r.token,
      launcher: tx.to ? tx.to.toLowerCase() : null,     // null == a bare CREATE, an honest null
      deployer: (tx.from || '').toLowerCase() || null,  // tx.from IS the deployer (6.6a)
      selector: (tx.input || '0x').slice(0, 10),
      value_wei: String(BigInt(tx.value || '0x0')),
      input_len: Math.max(0, ((tx.input || '0x').length - 2) / 2),
      block: Number(BigInt(tx.blockNumber ?? 0)),
      tx_hash: hash,
      mint_recipient: c.recipient ? String(c.recipient).toLowerCase() : null,
    });
  }));
  if (batch.length >= 2000) await flush();
}

for await (const r of cur) {
  if (!r.token) continue;
  pending.push(r); seen++;
  if (pending.length >= CONC) await drain();
  if (seen % 25000 === 0) {
    await flush();
    const dt = (Date.now() - t0) / 1000;
    console.log(`  ${seen} seen, ${wrote} written, ${(seen / dt).toFixed(0)}/s`);
  }
  if (LIMIT && seen >= LIMIT) break;
}
await drain(); await flush();
console.log(`DONE seen=${seen} written=${wrote} no_tx_hash=${noHash} tx_not_found=${noTx} bare_create=${bare} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log('node budget (OWNER_RULES 8.11):', JSON.stringify(budget.report()));
await apts.close();
await closeIndexerDb();
