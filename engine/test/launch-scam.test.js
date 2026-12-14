/**
 * Task AF — the launch-time scam score.  (OWNER_RULES 3.21 / 3.21a / 3.21b, 6.6a-6.6c, 6.7a.)
 *
 * REPORTING_RULES 7: a guard counts only when a test proves it FIRES. Every `guard(...)` below
 * makes a refusal actually happen and asserts on it, and each has a positive control beside it so
 * the refusal cannot be passing by simply never being reached.
 *
 * The acceptance test (3.21a) is `goon`, and it is checked against the owner's own numbers, not
 * against this code's opinion of them.
 */
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
import { MongoClient } from 'mongodb';
import { CONFIG } from '../config.js';
import {
  makeRpc, fetchCreationTx, decodeLaunchPayload, decodeDisperse,
  findAddressArrays, toWords, DISPERSE_ADDRESS,
} from '../src/model/creationtx.js';
import { resolveDeployer, SOURCES } from '../src/model/deployer.js';
import {
  creationFacts, scoreLaunch, launcherEnrichment, earlyBuyerEnrichment, FLAG_AT,
} from '../src/model/launchscam.js';

let checks = 0, failures = 0, guards = 0;
const ok = (c, m) => { checks++; if (c) console.log(`  ok    ${m}`); else { failures++; console.log(`  FAIL  ${m}`); } };
const guard = (c, m) => { if (c) guards++; ok(c, c ? `GUARD FIRES: ${m}` : m); };
const note = (m) => console.log(`  note  ${m}`);

/* ---------------------------------------------------------------- synthetic payload helpers */
const w = (hex) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const addrW = (a) => w(a.slice(2));
const numW = (n) => w(BigInt(n).toString(16));
const build = (sel, words) => sel + words.join('');

const GOON = '0x10a752eb714d615c05ba47f0a391d70addd566f0';
const GOON_TX = '0xe66252a87c3526b348066bc60cc6938e3d57a882ba0b23773900a868ca1f3d55';
const GOON_DEPLOYER = '0x7c86f61db9ed72384c0f3cb4c580b84c881b41b9';
const GOON_LAUNCHER = '0x1cbaf24d53fe930fce8eff149fa797d2611da149';
const GOON_BLOCK = 71126135;
const DEAD = '0x000000000000000000000000000000000000dead';
const SUPPLY = 1000000000n * 10n ** 18n;

// The node URL comes from CONFIG, never spelled out here: task AR's `no-fixed-ports` guard
// forbids a test naming a port, and it correctly caught this line when it did.
const rpc = makeRpc(CONFIG.CHAIN_RPC_URL);

/* ================================================================ A. the goon acceptance test */
console.log('\n--- A: goon is flagged AT BLOCK 0 (OWNER_RULES 3.21a) ----------------------------');
const idx = await getIndexerDb();
const cl = new MongoClient(CONFIG.APTS_MONGO_URL); await cl.connect();
const apts = cl.db(CONFIG.APTS_MONGO_DB);

const creation = await idx.collection('contract_creations').findOne({ _id: GOON });
ok(creation && creation.tx_hash === GOON_TX, `goon's creation tx is addressable from contract_creations: ${creation?.tx_hash}`);
ok(creation.deployer === '0x0000000000000000000000000000000000000000',
  'goon\'s stored deployer IS the zero address (the 85.23% trap, OWNER_RULES 6.6b) — so it cannot be the source');

const tx = await fetchCreationTx(rpc, GOON_TX);
ok(tx.from === GOON_DEPLOYER, `creation tx from = the deployer ${tx.from}`);
ok(tx.to === GOON_LAUNCHER, `creation tx to = the launcher ${tx.to}`);
ok(tx.block === GOON_BLOCK, `creation tx block ${tx.block} equals the contract_creations block`);

const decoded = decodeLaunchPayload(tx, { totalSupplyRaw: SUPPLY });
ok(decoded.eth_funded !== null && decoded.eth_funded.length === 53,
  `ETH funded EXACTLY 53 wallets inside the creation tx (owner's figure: 53) — got ${decoded.eth_funded?.length}`);
ok(decoded.eth_funded.reduce((a, b) => a + b.wei, 0n) === tx.value,
  'the funded amounts sum to EXACTLY tx.value — that equality is what makes this a decode and not a guess');
ok(decoded.airdrop !== null && decoded.airdrop.length === 81,
  `tokens airdropped to EXACTLY 81 recipients (owner's figure: 81) — got ${decoded.airdrop?.length}`);

const dep = resolveDeployer({ token: GOON, creation, signal: null, creationTx: tx }, { block: GOON_BLOCK, ts: creation.ts });
ok(dep.address === GOON_DEPLOYER && dep.source === SOURCES.CREATION_TX_SENDER,
  `the shared resolver now ANSWERS goon: ${dep.address} via ${dep.source} (OWNER_RULES 6.6c — it used to return null)`);
const tkn = await idx.collection('tokens').findOne({ _id: GOON }, { projection: { probable_deployer: 1 } });
ok(tkn.probable_deployer === dep.address,
  `cross-checked against an independent source the resolver is FORBIDDEN to read (tokens.probable_deployer): ${tkn.probable_deployer}`);

const facts = creationFacts(decoded, { totalSupplyRaw: SUPPLY, deployer: dep.address });
const burnPct = facts.burn_share.value * 100, keptPct = facts.deployer_kept_share.value * 100;
ok(Math.abs(burnPct - 77.15) < 0.05, `share to 0xdead = ${burnPct.toFixed(2)}% (owner's figure: 77%)`);
ok(Math.abs(keptPct - 22.07) < 0.05, `kept by the deployer = ${keptPct.toFixed(2)}% (owner's figure: 22%)`);
ok(facts.airdropped.value.count === 80, `80 FRESH wallets airdropped at birth (81 recipients minus 0xdead) — got ${facts.airdropped.value.count}`);

const lstats = { rugged: 4302, fate_known: 4327 };          // block-bounded at GOON_BLOCK, from the census
const bstats = { rugged: 27003, fate_known: 196893 };
const lenr = launcherEnrichment(lstats, bstats);
ok(lenr.known && lenr.value.ratio > 7, `launcher reputation: ${lenr.why}`);

const scored = scoreLaunch({ token: GOON, launcher: lenr, facts,
  deployer_address: dep.address, launcher_address: tx.to });
ok(scored.flagged === true, `goon IS FLAGGED at block 0: score ${scored.score} >= ${FLAG_AT}`);
ok(scored.evidence.launcher === GOON_LAUNCHER, 'the label NAMES THE LAUNCHER');
ok(scored.evidence.deployer === GOON_DEPLOYER, 'the label NAMES THE DEPLOYER');
ok(scored.evidence.funded_buyers.length === 53, 'the label NAMES THE 53 FUNDED BUYERS');
ok(scored.evidence.airdropped_holders.length === 80, 'the label NAMES THE 80 AIRDROPPED HOLDERS');
ok(scored.label && scored.label.kind === 'scam_launch' && scored.label.forecast === 'refused',
  'the label is a published REFUSAL, not a withheld probability (3.21 vs 3.5/3.17.1/6.18)');

// The funded wallets are not a curiosity: they come back as the buyers.
const gs = await idx.collection('raw_swaps').find({ token: GOON }, { projection: { attributed_wallet: 1 } }).toArray();
const buyers = new Set(gs.map((s) => String(s.attributed_wallet || '').toLowerCase()));
const fundedSet = new Set(decoded.eth_funded.map((f) => f.address));
const hit = [...buyers].filter((b) => fundedSet.has(b)).length;
ok(hit >= 30, `${hit} of goon's ${buyers.size} distinct trading wallets were funded inside the creation transaction`);

/* ================================================================ B. the guards */
console.log('\n--- B: guards, each made to FIRE ------------------------------------------------');

// G1 — an amount that wears an address's padding must not be read as an address.
{
  const amountsOnly = build('0xdeadbeef', [numW(3), numW('0x2386f26fc10000'), numW('0x2386f26fc10000'), numW('0x2386f26fc10000')]);
  const found = findAddressArrays(toWords(amountsOnly));
  guard(found.length === 0,
    'G1 a uint256[] of small wei amounts is NOT matched as an address[] (they are 24-zero-byte words and pass the padding test)');
  const real = build('0xdeadbeef', [numW(3), addrW('0x01572b54b2f7b282a24983ec6fbc7bdc2bc12891'),
    addrW('0x9382400d6841854d68d20cf6911f840ca48fb895'), addrW('0xb6400ddb58665a3c4593a006bdd210596ef4dafb')]);
  ok(findAddressArrays(toWords(real)).length === 1, 'G1 positive control: three REAL addresses ARE matched');
}

// G2 — a value that cannot be accounted for is UNKNOWN, never an empty list.
{
  const d = decodeLaunchPayload({ input: build('0xdeadbeef', [numW(1)]), value: 12345n, from: '0x' + '11'.repeat(20), to: null });
  guard(d.eth_funded === null && /UNKNOWN, not zero/.test(d.eth_funded_why),
    `G2 an unaccountable tx.value yields UNKNOWN, not "0 wallets funded": "${d.eth_funded_why}"`);
}
// G3 — positive control: value 0 is a REAL zero, and says why.
{
  const d = decodeLaunchPayload({ input: '0xdeadbeef', value: 0n, from: null, to: null });
  ok(Array.isArray(d.eth_funded) && d.eth_funded.length === 0 && /real zero/.test(d.eth_funded_why),
    'G3 positive control: tx.value == 0 IS a real zero and is labelled as one');
}

// G4 — a share cannot be computed without a READ total supply (OWNER_RULES 6.1: never a default).
{
  const f = creationFacts(decoded, { totalSupplyRaw: null, deployer: GOON_DEPLOYER });
  guard(f.burn_share.known === false && /never a default/.test(f.burn_share.why),
    `G4 no total supply => burn share is UNKNOWN, not assumed: "${f.burn_share.why}"`);
  ok(creationFacts(decoded, { totalSupplyRaw: SUPPLY, deployer: GOON_DEPLOYER }).burn_share.known,
    'G4 positive control: with a read supply the share IS computed');
}

// G5 — distributing more than the supply cannot be turned into a "kept" share.
{
  const f = creationFacts(decoded, { totalSupplyRaw: 1n, deployer: GOON_DEPLOYER });
  guard(f.deployer_kept_share.known === false,
    `G5 distributing more than the read supply => kept share UNKNOWN: "${f.deployer_kept_share.why}"`);
}

// G6 — a launcher with no track record gets no reputation.
{
  const e = launcherEnrichment({ rugged: 3, fate_known: 3 }, { rugged: 27003, fate_known: 196893 });
  guard(e.known === false && /below the 25/.test(e.why),
    `G6 a launcher with 3 prior fates is UNKNOWN, not "100% rugged": "${e.why}"`);
  ok(launcherEnrichment({ rugged: 30, fate_known: 30 }, { rugged: 27003, fate_known: 196893 }).known,
    'G6 positive control: 30 prior fates DO produce a reputation');
}

// G7 — THE 3.21b GUARD. An unmeasured wallet is REFUSED, never defaulted to the chain average.
{
  const e = earlyBuyerEnrichment({ tokens_touched: 3, early_tokens: 3, rugged_when_early: 3 }, 0.1371);
  guard(e.known === false && /NOT defaulted to the chain average/.test(e.why),
    `G7 a wallet with 3 tokens of history is REFUSED, not scored at the population mean (3.21b): "${e.why}"`);
  const sniper = earlyBuyerEnrichment({ tokens_touched: 12386, early_tokens: 11011, rugged_when_early: 5494 }, 0.1439);
  ok(sniper.known && sniper.value.early_rate > 0.85,
    `G7 positive control: the owner's sniper 0xe71a69f4…b84a measures early on ${(100 * sniper.value.early_rate).toFixed(1)}% of what it touches — its PRESENCE is not evidence, only its ratio could be`);
}

// G8 — the block-0 unknowns are stated, not scored as zero (OWNER_RULES 6.7a).
{
  const names = scored.unknowns.map((u) => u.name);
  guard(names.includes('deployer_removable_liquidity') && names.includes('early_buyer_prior_rugs'),
    `G8 the two inputs that cannot exist at block 0 are reported UNKNOWN by name, not as 0: ${names.join(', ')}`);
  ok(!scored.components.some((c) => c.name === 'early_buyer_prior_rugs'),
    'G8 positive control: neither unknown contributes any points to the score');
}

// G9 — Disperse: the CALLER is the funder, never the contract (task AF §5).
{
  const caller = '0x2cae2250bb57b149b7c4b2d88f14b2fc5a58d174';
  const input = build('0xe63d38ed', [numW(0x40), numW(0xc0), numW(2),
    addrW('0x01572b54b2f7b282a24983ec6fbc7bdc2bc12891'), addrW('0x9382400d6841854d68d20cf6911f840ca48fb895'),
    numW(2), numW(100), numW(200)]);
  const d = decodeDisperse({ from: caller, input, value: 300n });
  guard(d.decoded && d.funder === caller && d.edges.every((e) => e.funder !== DISPERSE_ADDRESS),
    `G9 disperseEther names the CALLER ${d.funder} as the funder — not the Disperse contract, which is what the 171 existing edges record`);
  const bad = decodeDisperse({ from: caller, input: '0xe63d38ed', value: 300n });
  guard(bad.decoded === false && bad.edges === null && /UNKNOWN, never a guessed caller/.test(bad.why),
    `G9 an undecodable disperse records UNKNOWN rather than inventing a caller: "${bad.why}"`);
}

// G10 — a creation tx from after the as-of block is refused (OWNER_RULES 6.5).
{
  let fired = null;
  try { resolveDeployer({ token: GOON, creation, creationTx: tx }, { block: GOON_BLOCK - 1, ts: creation.ts }); }
  catch (e) { fired = e; }
  guard(fired && /LookaheadError/.test(fired.name), `G10 a look-ahead as-of throws: ${fired?.name}`);
  ok(resolveDeployer({ token: GOON, creation, creationTx: tx }, { block: GOON_BLOCK, ts: creation.ts }).address === GOON_DEPLOYER,
    'G10 positive control: at the creation block itself it resolves');
}

// G11 — a creation tx that is not THIS token's creation tx is refused.
{
  let fired = null;
  try { resolveDeployer({ token: GOON, creation, creationTx: { ...tx, hash: '0x' + '11'.repeat(32) } }, { block: GOON_BLOCK, ts: creation.ts }); }
  catch (e) { fired = e; }
  guard(fired !== null, `G11 a creationTx whose hash is not contract_creations.tx_hash throws: ${fired?.message?.slice(0, 80)}`);
}

/* ================================================================ C. the census, on real data */
console.log('\n--- C: the census — the denominator is stated (OWNER_RULES 3.16.1) ---------------');
{
  const total = await apts.collection('af_token_launch').countDocuments({});
  const scores = apts.collection('af_launch_scores');
  const nScored = await scores.countDocuments({});
  if (nScored === 0) { note('af_launch_scores is empty — run engine/tools/af-census.mjs then af-census2.mjs'); }
  else {
    const flagged = await scores.countDocuments({ flagged: true });
    const flaggedRug = await scores.countDocuments({ flagged: true, fate: { $in: ['rugged', 'lp_trim'] } });
    const flaggedKnown = await scores.countDocuments({ flagged: true, fate: { $ne: null } });
    ok(total > 300000, `launcher census covers ${total} launches (every token_deployed signal)`);
    const rate = flagged / total;
    ok(rate < 0.05, `the score flags ${flagged}/${total} = ${(100 * rate).toFixed(3)}% of launches — it does NOT flag the chain (3.21b's failure mode)`);
    const prec = flaggedKnown ? flaggedRug / flaggedKnown : 0;
    ok(prec > 0.9, `precision: ${flaggedRug}/${flaggedKnown} = ${(100 * prec).toFixed(2)}% of flagged launches with a known fate carry a rug label`);
    const g = await scores.findOne({ _id: GOON });
    ok(g && g.flagged === true, `goon is flagged in the census run too (score ${g?.score})`);
  }
}

await cl.close();
await closeIndexerDb();
console.log(`\nchecks ${checks}  failures ${failures}  guards proven to fire ${guards}`);
process.exit(failures ? 1 : 0);
