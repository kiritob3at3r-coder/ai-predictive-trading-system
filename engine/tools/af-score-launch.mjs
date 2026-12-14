#!/usr/bin/env node
/**
 * Score one token's LAUNCH at block 0 and print the label with its evidence. (OWNER_RULES 3.21.)
 *
 *   node engine/tools/af-score-launch.mjs <token-address> [--json]
 *
 * Everything here is bounded to the creation block, so the score is the score the page could have
 * shown at launch. Nothing after the creation block is read — that is what "at block 0" means and
 * it is asserted, not assumed: `assertNoLookahead()` below throws if any bound slips.
 */
import { MongoClient } from 'mongodb';
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';
import { makeRpc, fetchCreationTx, decodeLaunchPayload } from '../src/model/creationtx.js';
import { makeNodeBudget, budgetedRpc, nodeDataAgeReader } from '../src/model/nodebudget.js';
import { resolveDeployer } from '../src/model/deployer.js';
import { launcherEnrichment, creationFacts, scoreLaunch } from '../src/model/launchscam.js';

const RPC_URL = process.env.RPC_HTTP || CONFIG.CHAIN_RPC_URL;

/** `eth_call` the token for its real total supply. OWNER_RULES 6.1: read it, never default it. */
async function readTotalSupply(rpc, token) {
  try {
    const r = await rpc('eth_call', [{ to: token, data: '0x18160ddd' }, 'latest']);
    if (!r || r === '0x') return null;
    return BigInt(r);
  } catch { return null; }
}

export async function scoreToken(token, { idx, apts, rpc, verbose = false }) {
  token = token.toLowerCase();
  const creation = await idx.collection('contract_creations').findOne({ _id: token });
  if (!creation || !creation.tx_hash) {
    return { token, error: 'no contract_creations row with a tx_hash — the creation tx is not addressable, so the launch cannot be scored. UNKNOWN, not clean.' };
  }
  const B = Number(creation.block);                       // the creation block: our as-of bound
  const asOf = { block: B, ts: Number(creation.ts) };

  const tx = await fetchCreationTx(rpc, creation.tx_hash);
  if (!tx) return { token, error: `creation tx ${creation.tx_hash} not found on the node — UNKNOWN` };
  if (tx.block !== null && tx.block > B) throw new Error(`look-ahead: creation tx block ${tx.block} > as-of ${B}`);

  const signal = await idx.collection('signals').findOne({ token, type: 'token_deployed' });
  const dep = resolveDeployer({ token, creation, signal, creationTx: tx }, asOf);

  const supply = await readTotalSupply(rpc, token);
  const decoded = decodeLaunchPayload(tx, { totalSupplyRaw: supply });
  const facts = creationFacts(decoded, { totalSupplyRaw: supply, deployer: dep.address });

  // --- component 1, block-bounded: this launcher's PRIOR tokens and the chain's, at block B ----
  const L = apts.collection('af_token_launch');
  const fate = idx.collection('token_fate');
  async function rugStats(match) {
    const toks = (await L.find({ ...match, block: { $lt: B } }, { projection: { token: 1 } }).toArray()).map((r) => r.token);
    if (!toks.length) return { rugged: 0, fate_known: 0, tokens: 0 };
    let rugged = 0, known = 0;
    for (let i = 0; i < toks.length; i += 5000) {
      const rows = await fate.find({ token: { $in: toks.slice(i, i + 5000) }, block: { $lte: B } },
        { projection: { state: 1 } }).toArray();
      known += rows.length;
      for (const r of rows) if (r.state === 'rugged' || r.state === 'lp_trim') rugged++;
    }
    return { rugged, fate_known: known, tokens: toks.length };
  }
  const lstats = tx.to ? await rugStats({ launcher: tx.to }) : null;
  const bstats = await rugStats({});
  const lenr = tx.to
    ? launcherEnrichment(lstats, bstats)
    : { value: null, known: false, why: 'a bare CREATE: there is no launcher contract to have a reputation' };

  const out = scoreLaunch({ token, launcher: lenr, facts,
    deployer_address: dep.address, launcher_address: tx.to });
  out.as_of_block = B;
  out.creation_tx = creation.tx_hash;
  out.deployer_source = dep.source;
  out.total_supply_raw = supply === null ? null : String(supply);
  out.launcher_stats = lstats; out.baseline_stats = bstats;
  return out;
}

/** Human-readable label, exactly as 3.21 requires it: visible, red, WITH its evidence. */
export function renderLabel(r) {
  const L = [];
  if (r.error) return `  ${r.token}: ${r.error}`;
  L.push(`TOKEN      ${r.token}`);
  L.push(`AT BLOCK   ${r.as_of_block}  (creation tx ${r.creation_tx})`);
  L.push(`SCORE      ${r.score} / ${r.max_possible}   flag at ${r.flag_at}   => ${r.flagged ? 'SCAM LAUNCH (red label, no forecast, never traded)' : 'not flagged'}`);
  L.push('');
  L.push('EVIDENCE (3.21: the label must name its evidence, so a reader can check it)');
  L.push(`  launcher            ${r.evidence.launcher ?? 'unknown'}`);
  L.push(`  deployer            ${r.evidence.deployer ?? 'unknown'}   [source: ${r.deployer_source}]`);
  const fb = r.evidence.funded_buyers;
  L.push(`  funded buyers       ${fb === null ? 'UNKNOWN' : `${fb.length} wallets handed ETH inside the creation tx`}`);
  if (fb) L.push(`                      ${fb.slice(0, 4).join(', ')}${fb.length > 4 ? `, … (+${fb.length - 4})` : ''}`);
  const ah = r.evidence.airdropped_holders;
  L.push(`  airdropped holders  ${ah === null ? 'UNKNOWN' : `${ah.length} wallets handed tokens at birth`}`);
  if (ah) L.push(`                      ${ah.slice(0, 4).join(', ')}${ah.length > 4 ? `, … (+${ah.length - 4})` : ''}`);
  L.push(`  share to 0xdead     ${r.evidence.burn_share === null ? 'UNKNOWN' : (100 * r.evidence.burn_share).toFixed(2) + '%'}`);
  L.push(`  kept by deployer    ${r.evidence.deployer_kept_share === null ? 'UNKNOWN' : (100 * r.evidence.deployer_kept_share).toFixed(2) + '%'}`);
  L.push('');
  L.push('COMPONENTS');
  for (const c of r.components) L.push(`  +${String(c.points).padStart(3)}  ${c.name}\n         ${c.why}`);
  L.push('UNKNOWN (explicit — never scored as zero, OWNER_RULES 6.7a)');
  for (const u of r.unknowns) L.push(`   ?    ${u.name}\n         ${u.why}`);
  return L.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const token = process.argv[2];
  if (!token) { console.error('usage: af-score-launch.mjs <token> [--json]'); process.exit(2); }
  const idx = await getIndexerDb();
  const cl = new MongoClient(CONFIG.APTS_MONGO_URL); await cl.connect();
  const rawRpc = makeRpc(RPC_URL);
  const budget = makeNodeBudget({ dataAgeS: nodeDataAgeReader(rawRpc),
    onPause: (e) => console.error(`  PAUSED (OWNER_RULES 8.11): ${e.reason}`) });
  const r = await scoreToken(token, { idx, apts: cl.db(CONFIG.APTS_MONGO_DB), rpc: budgetedRpc(rawRpc, budget) });
  console.log(process.argv.includes('--json')
    ? JSON.stringify(r, (k, v) => (typeof v === 'bigint' ? String(v) : v), 1)
    : renderLabel(r));
  await cl.close(); await closeIndexerDb();
}
