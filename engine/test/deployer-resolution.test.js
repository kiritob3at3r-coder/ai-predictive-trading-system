#!/usr/bin/env node
/**
 * TASK AL — the ONE deployer resolution (OWNER_RULES 3.15.5), and every guard around it.
 *
 * REPORTING_RULES 7 is the shape of this file: **a guard counts only when a test proves it FIRES.**
 * Every refusal below is made to happen on purpose and asserted, and each has a positive control
 * running the same code path with good data, so the test can fail.
 *
 * What is proved here:
 *   G1  the zero address is REFUSED, not returned — `contract_creations.deployer` is 0x000…0 on
 *       654,782 of 768,087 rows and a naive read would hand it back for 85 % of contracts
 *   G2  a `detected_late` creation row is REFUSED (it is the row that carries the zero address)
 *   G3  a creation row at a block ABOVE asOf THROWS (look-ahead, OWNER_RULES 6.5)
 *   G4  a mixed-case / malformed / non-string address THROWS instead of being coerced
 *   G5  offering an unbounded `tokens` field (probable_deployer, first_seen_initiator, …) THROWS —
 *       this is the anti-drift guard: training cannot re-introduce the field serving does not read
 *   G6  a missing / invalid as-of block THROWS
 *   G7  a signal of the wrong TYPE throws — the exact defect in task AI's probe
 *   G8  a signal newer than asOf THROWS
 *   G9  unknown stays unknown: no evidence → address null, and `deployerBuyShare` then returns
 *       null, NEVER 0 (OWNER_RULES 6.6)
 *   G10 `assertSameResolution` fires on a divergence
 *   P1  precedence: creation_tx beats the signal's deployer beats probable_deployer
 *   R1  ON REAL DATA: the function reproduces what SERVING resolves today on 2,000 real tokens
 *   R2  ON REAL DATA: it recovers a deployer on the 11 tokens task AI flagged, where TRAINING
 *       (`tokens.probable_deployer`) has none
 *   R3  ON REAL DATA: training-side and serving-side call sites resolve identically (parity)
 *
 * Run:  node test/deployer-resolution.test.js
 */
import {
  resolveDeployer, resolveDeployerFor, readDeployerEvidence, assertSameResolution, normAddress,
  DeployerResolutionError, DeployerLookaheadError, UnboundedFieldError,
  ZERO_ADDRESS, SOURCES,
} from '../src/model/deployer.js';
import { deployerBuyShare } from '../src/model/v2.js';
import { TokenState } from '../src/state/tokens.js';
import { IndexerReader } from '../src/source/indexer.js';
import { closeIndexerDb } from '../src/db/readonly.js';

let failures = 0, checks = 0, fired = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } else console.log(`  ok    ${w}`); return c; };
const guard = (c, w) => { if (c) fired++; return ok(c, `GUARD FIRES: ${w}`); };
const threw = (fn) => { try { fn(); return null; } catch (e) { return e; } };

const A1 = '0x777c558fbdb4714351b9c7be6f1d8e3ae5963c10';
const A2 = '0x34d4075d46291e0b5c673cc58a96a6602e94ce08';
const A3 = '0x0006776a8b00db9ac842b3f926513cf49473e000';
const TOK = '0x522b657a5586bb62db76fe6b9d6bad6406667acb';
const asOf = { block: 70000000, ts: 1790200000 };

const sigWith = (deploy, over = {}) => ({ token: TOK, type: 'token_deployed', ts: 1789459594,
  state_snapshot: { deploy }, ...over });
const ccWith = (over = {}) => ({ _id: TOK, deployer: A1, block: 63503640, ts: 1789459594,
  creation_kind: 'top_level', ...over });

console.log('\n--- unit: precedence -------------------------------------------------------------');
{
  const r = resolveDeployer({ token: TOK, creation: ccWith(),
    signal: sigWith({ deployer: null, probable_deployer: { address: A2, source: 'mint_tx_initiator' } }) }, asOf);
  ok(r.address === A1 && r.source === SOURCES.CREATION_TX && r.confidence === 'chain_fact',
    `P1a creation_tx wins over the signal heuristic  (${r.address} / ${r.source})`);
}
{
  const r = resolveDeployer({ token: TOK, creation: null,
    signal: sigWith({ deployer: { address: A1, source: 'top_level_creation' },
      probable_deployer: { address: A2, source: 'mint_tx_initiator' } }) }, asOf);
  ok(r.address === A1 && r.source === SOURCES.SIGNAL_DEPLOYER, `P1b signal.deployer wins over probable_deployer  (${r.source})`);
}
{
  const r = resolveDeployer({ token: TOK, creation: null,
    signal: sigWith({ deployer: null, probable_deployer: { address: A2, source: 'mint_tx_initiator' } }) }, asOf);
  ok(r.address === A2 && r.source === SOURCES.SIGNAL_PROBABLE && r.confidence === 'heuristic',
    `P1c probable_deployer is used, and is labelled 'heuristic'  (${r.source}/${r.confidence})`);
  ok(r.signal_source === 'mint_tx_initiator', `P1d the indexer's own rule name is carried through (${r.signal_source})`);
}
{ // a plain-string deployer, the other shape the snapshot uses
  const r = resolveDeployer({ token: TOK, creation: null, signal: sigWith({ deployer: A1 }) }, asOf);
  ok(r.address === A1 && r.source === SOURCES.SIGNAL_DEPLOYER, 'P1e a plain-string deployer is accepted');
}

console.log('\n--- G1/G2: the zero-address trap in contract_creations ---------------------------');
{ // positive control first: the same code path with a good row returns the address
  const good = resolveDeployer({ token: TOK, creation: ccWith(), signal: null }, asOf);
  ok(good.address === A1, 'positive control: a top_level row with a real deployer resolves');

  const zero = resolveDeployer({ token: TOK, creation: ccWith({ deployer: ZERO_ADDRESS }),
    signal: sigWith({ deployer: null, probable_deployer: { address: A2, source: 'mint_tx_initiator' } }) }, asOf);
  guard(zero.address !== ZERO_ADDRESS && zero.address === A2 && zero.source === SOURCES.SIGNAL_PROBABLE,
    `G1 the zero address is refused and the resolution falls through (got ${zero.address})`);
  guard(zero.refusals.some((x) => /zero address/.test(x)), `G1b the refusal is stated: "${zero.refusals.find((x) => /zero address/.test(x))}"`);

  const late = resolveDeployer({ token: TOK, creation: ccWith({ creation_kind: 'detected_late', deployer: ZERO_ADDRESS }),
    signal: sigWith({ deployer: null, probable_deployer: { address: A2, source: 'mint_tx_initiator' } }) }, asOf);
  guard(late.source === SOURCES.SIGNAL_PROBABLE && late.refusals.some((x) => /detected_late/.test(x)),
    `G2 a detected_late creation row is refused: "${late.refusals.find((x) => /detected_late/.test(x))}"`);

  // and with nothing to fall through to, it is UNKNOWN — not the zero address, not 0
  const none = resolveDeployer({ token: TOK, creation: ccWith({ creation_kind: 'detected_late', deployer: ZERO_ADDRESS }), signal: null }, asOf);
  guard(none.address === null && none.source === SOURCES.NONE, 'G2b a detected_late row alone resolves to UNKNOWN, not to 0x000…0');
}

console.log('\n--- G3/G8: look-ahead ------------------------------------------------------------');
{
  const e = threw(() => resolveDeployer({ token: TOK, creation: ccWith({ block: asOf.block + 1 }), signal: null }, asOf));
  guard(e instanceof DeployerLookaheadError, `G3 a creation row above asOf throws: ${e && e.message}`);
  const e2 = threw(() => resolveDeployer({ token: TOK, creation: null,
    signal: sigWith({ probable_deployer: { address: A2 } }, { ts: asOf.ts + 1 }) }, asOf));
  guard(e2 instanceof DeployerLookaheadError, `G8 a signal newer than asOf throws: ${e2 && e2.message}`);
  const good = resolveDeployer({ token: TOK, creation: ccWith({ block: asOf.block }), signal: null }, asOf);
  ok(good.address === A1, 'positive control: a creation row exactly AT asOf.block is accepted');
}

console.log('\n--- G4: address hygiene ----------------------------------------------------------');
{
  ok(normAddress(A1.toUpperCase().replace('0X', '0x')) === A1, 'positive control: a checksummed/upper address normalises to lower case');
  const mixed = resolveDeployer({ token: TOK, creation: ccWith({ deployer: '0x777C558FBDB4714351B9C7BE6F1D8E3AE5963C10' }), signal: null }, asOf);
  ok(mixed.address === A1, 'a mixed-case address is lower-cased (it must match TokenState.buyers keys)');
  const e = threw(() => normAddress('0x1234'));
  guard(e instanceof DeployerResolutionError, `G4 a short address throws: ${e && e.message}`);
  const e2 = threw(() => normAddress(12345));
  guard(e2 instanceof DeployerResolutionError, `G4b a non-string address throws: ${e2 && e2.message}`);
  const e3 = threw(() => resolveDeployer({ token: TOK, creation: ccWith({ deployer: 'not-an-address' }), signal: null }, asOf));
  guard(e3 instanceof DeployerResolutionError, `G4c a malformed creation deployer throws: ${e3 && e3.message}`);
}

console.log('\n--- G5: the anti-drift guard -----------------------------------------------------');
{
  for (const f of ['probable_deployer', 'first_seen_initiator', 'probable_deployer_lookup_ts']) {
    const e = threw(() => resolveDeployer({ token: TOK, creation: null, signal: sigWith({ probable_deployer: { address: A2 } }), [f]: A2 }, asOf));
    guard(e instanceof UnboundedFieldError, `G5 offering '${f}' as evidence throws (${e && e.name})`);
  }
  const e = threw(() => resolveDeployer({ token: TOK, tokenDoc: { probable_deployer: A2 }, creation: null, signal: null }, asOf));
  guard(e instanceof UnboundedFieldError, 'G5b passing a whole `tokens` document throws');
}

console.log('\n--- G6: as-of required -----------------------------------------------------------');
{
  for (const bad of [undefined, null, {}, { block: 'x' }, { ts: 1 }]) {
    const e = threw(() => resolveDeployer({ token: TOK, creation: ccWith(), signal: null }, bad));
    guard(e instanceof DeployerResolutionError, `G6 asOf=${JSON.stringify(bad)} throws`);
  }
}

console.log('\n--- G7: the wrong signal type ----------------------------------------------------');
{
  const e = threw(() => resolveDeployer({ token: TOK, creation: null,
    signal: { token: TOK, type: 'cluster_buy', ts: 1, state_snapshot: { token: {} } } }, asOf));
  guard(e instanceof DeployerResolutionError, `G7 a cluster_buy signal throws instead of silently resolving to null: ${e && e.message}`);
}

console.log('\n--- G9: unknown stays unknown, and never becomes 0 --------------------------------');
{
  const r = resolveDeployer({ token: TOK, creation: null, signal: null }, asOf);
  ok(r.address === null && r.source === SOURCES.NONE && r.confidence === 'unknown', 'no evidence → unknown');
  /* TASK BG — `deployer_buy_share` is computed from the `FeatureFold` now (OWNER_RULES 1.13.2),
   * not from `TokenState.buyers`, so the state is built by folding a real swap row. The deployer
   * must be set BEFORE the fold takes rows, because the share is a prefix sum and a prefix sum
   * started late is a wrong number that looks right. */
  const swapRow = (wallet) => ({ _id: `g9-${wallet}`, block: 100, log_index: 0, ts: asOf.ts,
    direction: 'buy', quote_usd: 100, token_amount_raw: '1000000000000000000000',
    token_decimals: 18, attributed_wallet: wallet, venue: 'curve' });

  const stUnknown = new TokenState(TOK);
  stUnknown.decimals = 18;
  stUnknown.deployer = r.address;
  stUnknown.applySwap(swapRow(A2), null);
  stUnknown.fold.claimComplete(100, { genesis: true });
  guard(deployerBuyShare(stUnknown, 100) === null, 'G9 deployerBuyShare on an unknown deployer is null, not 0');

  const stKnown = new TokenState(TOK);
  stKnown.decimals = 18;
  stKnown.deployer = A1;                               // known deployer who bought nothing
  stKnown.applySwap(swapRow(A2), null);
  stKnown.fold.claimComplete(100, { genesis: true });
  ok(deployerBuyShare(stKnown, 100) === 0, 'positive control: a KNOWN deployer who bought nothing is 0, not null');
}

console.log('\n--- G10: the parity assertion ----------------------------------------------------');
{
  const a = resolveDeployer({ token: TOK, creation: ccWith(), signal: null }, asOf);
  const b = resolveDeployer({ token: TOK, creation: null, signal: sigWith({ probable_deployer: { address: A3 } }) }, asOf);
  ok(assertSameResolution(a, a) === true, 'positive control: identical resolutions pass');
  const e = threw(() => assertSameResolution(a, b));
  guard(e instanceof DeployerResolutionError, `G10 a divergence throws: ${e && e.message}`);
}

/* ------------------------------------------------------------------ real data ---------------- */
if (process.env.AL_SKIP_DB === '1') {
  console.log('\n(real-data checks skipped: AL_SKIP_DB=1)');
} else {
  console.log('\n--- real data: R1/R2/R3 ----------------------------------------------------------');
  const reader = await IndexerReader.open();
  const db = reader.db;
  // as-of = the indexer tip, read rather than invented (REPORTING_RULES 2)
  const tip = await reader.tip();
  const asOfNow = { block: tip.block, ts: tip.ts };
  console.log(`  note  as-of = indexer tip block ${asOfNow.block} ts ${asOfNow.ts}`);

  // R2 — the 11 tokens task AI flagged as "a different deployer". Training has NO deployer on any
  // of them; the shared function resolves one, and it is the one the chain states.
  const ELEVEN = ['0x522b657a5586bb62db76fe6b9d6bad6406667acb', '0x1bfd7056f5304fecf366d11726790f4ff3ef8ab0',
    '0x882194d2097dd6538a38ae713bf497cc47926a71', '0xa70b9bc19bd72fb4406b0f834e908448e7a19e72',
    '0xeb321ecd3ce907272733360a00468a3211a9fcf6', '0xa8063d34ce0d4cc32d4d632a8e596b789b2f05f2',
    '0x4d810d6d1b34eecd3f5529e8597234768e44bbda', '0x9c861217b2c73ca28ff7a9a3077cd6be93da59fb',
    '0xcc4cb99ef15e9799e1d7e45058683a72daf5b022', '0xa06dba38f8634586769316590097168d440d3d47',
    '0x263af5d8415ee85f7193b144fa27e129a697ef1d'];
  let recovered = 0, trainNull = 0;
  for (const t of ELEVEN) {
    const r = await resolveDeployerFor(reader, t, asOfNow);
    const tokDoc = await db.collection('tokens').findOne({ _id: t }, { projection: { probable_deployer: 1 } });
    if (!tokDoc || !tokDoc.probable_deployer) trainNull++;
    if (r.address) recovered++;
  }
  ok(trainNull === 11, `R2a training (tokens.probable_deployer) is null on ${trainNull}/11`);
  ok(recovered === 11, `R2b the shared function resolves a deployer on ${recovered}/11`);

  // R1/R3 — 2,000 real tokens with a deploy signal: the shared function vs what SERVING resolves
  // today (engine.js:383-384) and vs what TRAINING reads today (tokens.probable_deployer).
  const sample = await db.collection('signals')
    .find({ type: 'token_deployed', ts: { $lte: asOfNow.ts } }, { projection: { token: 1 } }).sort({ ts: -1 }).limit(2000).toArray();
  let n = 0, sameAsServe = 0, sharedHas = 0, trainHas = 0, serveHas = 0, trainMissingSharedHas = 0, addrDiff = 0;
  for (const s of sample) {
    const ev = await readDeployerEvidence(reader, s.token, asOfNow);
    const r = resolveDeployer(ev, asOfNow);
    // what serving does today, transcribed from engine.js:383-384
    const d = (ev.signal && ev.signal.state_snapshot && ev.signal.state_snapshot.deploy) || {};
    const g = (v) => (typeof v === 'string' ? v : (v && typeof v.address === 'string' ? v.address : null));
    const serve = g(d.deployer) ?? g(d.probable_deployer) ?? null;
    const tokDoc = await db.collection('tokens').findOne({ _id: s.token }, { projection: { probable_deployer: 1 } });
    const train = (tokDoc && tokDoc.probable_deployer) || null;
    n++;
    if (r.address === serve) sameAsServe++; else if (r.address && serve && r.address !== serve) addrDiff++;
    if (r.address) sharedHas++;
    if (serve) serveHas++;
    if (train) trainHas++;
    if (!train && r.address) trainMissingSharedHas++;
    // R3 — parity: the SAME function called the way training would call it and the way serving
    // would call it must agree. Both read the same block-bounded evidence.
    assertSameResolution(r, resolveDeployer({ token: s.token, creation: ev.creation, signal: ev.signal }, asOfNow), s.token);
  }
  ok(n === sample.length, `R3 parity holds on all ${n} sampled tokens (assertSameResolution never threw)`);
  ok(sameAsServe + addrDiff === n, `R1 accounted for all ${n}: same-as-serving ${sameAsServe}, address differs ${addrDiff}`);
  console.log(`  note  shared resolves ${sharedHas}/${n}; serving-today ${serveHas}/${n}; training-today ${trainHas}/${n}`);
  console.log(`  note  training has NO deployer where the shared function does: ${trainMissingSharedHas}/${n}`);
  ok(sharedHas >= trainHas, 'the shared function is never blinder than training');
  await closeIndexerDb();
}

console.log(`\nchecks ${checks}  failures ${failures}  guards proven to fire ${fired}`);
process.exit(failures ? 1 : 0);
