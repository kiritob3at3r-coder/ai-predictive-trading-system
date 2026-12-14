#!/usr/bin/env node
/**
 * THE INCREMENTAL LAUNCH SCORER.  (OWNER_RULES 3.21c, and 8.11 throughout.)
 *
 * One creation-transaction lookup per NEW launch, and nothing else. It keeps
 * `apts.af_launch_scores` filled so the serving path never has to call the node
 * (`trader/src/trader/scamlaunch.js` only ever does an indexed `findOne`).
 *
 * WHY THIS IS THE JOB THAT MUST BE POLITE.
 * Every request it makes goes through the 8.11 budget: **<= 20 req/s, <= 2 in flight, and it
 * PAUSES entirely while `data_age_s > 10 s`.** It is a backfill; when the node is contended a
 * backfill is the first thing that should yield, and **rh-ingest has priority, always**. The
 * pause is checked before every single request, not once per cycle, so a lag that appears
 * mid-cycle stops it mid-cycle.
 *
 *   node engine/tools/af-watch-launches.mjs             # run forever, one pass every 20 s
 *   node engine/tools/af-watch-launches.mjs --once      # a single pass, then exit
 *   node engine/tools/af-watch-launches.mjs --rollup    # rebuild launcher reputation, then exit
 *
 * A launch it cannot decode is written with the parts it COULD establish and explicit unknowns
 * for the rest (OWNER_RULES 6.7a). It is never written as "clean" on the strength of a failure.
 */
import { MongoClient } from 'mongodb';
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';
import { makeRpc, fetchCreationTx, decodeLaunchPayload } from '../src/model/creationtx.js';
import { makeNodeBudget, budgetedRpc, nodeDataAgeReader } from '../src/model/nodebudget.js';
import { creationFacts, scoreLaunch, launcherEnrichment, FLAG_AT } from '../src/model/launchscam.js';
import { familyComponent, FAMILY_MIN_PRIOR_SIBLINGS, FAMILY_MIN_PRIOR_BAD_RATE } from '../src/model/bytecodefamily.js';
import fs from 'node:fs';

const ONCE = process.argv.includes('--once');
const ROLLUP_ONLY = process.argv.includes('--rollup');
/* OWNER_RULES 3.21e — recompute the FAMILY half of the union on rows that already exist, without
 * re-reading a single creation transaction. Pure Mongo, no node traffic: the family component is
 * built from `contract_creations.bytecode_hash` and the fate set, neither of which is on the node.
 * Needed because `af_launch_scores` already holds rows scored before the family component existed,
 * and a token the page can show must be scored under the rule that is in force. */
const REFAMILY_ONLY = process.argv.includes('--refamily');
const EVERY_MS = Number(process.env.AF_EVERY_MS || 20000);
const BATCH = Number(process.env.AF_BATCH || 200);

const rawRpc = makeRpc(process.env.RPC_HTTP || CONFIG.CHAIN_RPC_URL);
const budget = makeNodeBudget({
  dataAgeS: nodeDataAgeReader(rawRpc),
  onPause: (e) => console.log(`[${new Date().toISOString()}] PAUSED (OWNER_RULES 8.11): ${e.reason} — rh-ingest has priority`),
});
const rpc = budgetedRpc(rawRpc, budget);

const idx = await getIndexerDb();
const cl = new MongoClient(CONFIG.APTS_MONGO_URL); await cl.connect();
const apts = cl.db(CONFIG.APTS_MONGO_DB);
const launches = apts.collection('af_token_launch');
const scores = apts.collection('af_launch_scores');
const reps = apts.collection('af_launcher_rep');
const fams = apts.collection('af_bytecode_family');
await scores.createIndex({ flagged: 1 });
await scores.createIndex({ as_of_block: -1 });
/* OWNER_RULES 3.21e — the 7-day live precision review (3.21d) reads exactly these two. */
await scores.createIndex({ scored_ts: -1 });
await scores.createIndex({ 'flagged_by': 1 });

const isRug = (s) => s === 'rugged' || s === 'lp_trim';

/* WHICH FATE COLLECTION THE FAMILY COMPONENT READS.  (OWNER_RULES 5.12, 5.7.)
 *
 * The scam label is a DISPLAY surface, and 5.12 puts the page on fate **v3** while a trained
 * model's labels stay pinned to v2. AY §9's measurement — the 99.16% precision the ruling quotes —
 * was made on v3, so reading anything else here would publish a number the ruling did not measure.
 * The collection name is never hardcoded (5.7): the pointer file is the authority.
 *
 * RECORDED, NOT FIXED (8.10): `rebuildRollup()` below — AF's LAUNCHER reputation, which predates
 * the split — reads `token_fate`, the **v1** set, hardcoded. That is a real inconsistency between
 * the two halves of this union and it is the owner's call whether AF's half moves to v3, because
 * moving it would change AF's flag set and therefore the union's measured precision. Reported.  */
const FATE_POINTER = process.env.APTS_FATE_POINTER
  || '/home/rhInteligenceIndexer/derived/apts/state/fate-active.json';
function displayFateEvents() {
  try {
    const j = JSON.parse(fs.readFileSync(FATE_POINTER, 'utf8'));
    if (j && typeof j.events === 'string' && /^[a-z0-9_]+$/i.test(j.events)) return { events: j.events, set: j.set || null };
  } catch { /* unreadable */ }
  return { events: null, set: null };
}

/**
 * Rebuild `af_bytecode_family` — per-bytecode-hash prior-sibling counts, AS OF NOW.
 *
 * As-of-now is the correct bound for scoring a launch happening now: every contract in the rollup
 * was deployed before it, so there is no look-ahead to avoid. (AY §9's historical census bounds
 * per-token instead, because there the launch being scored is in the past.) The token being scored
 * contributes nothing to its own family: it has no fate yet, so it is not in `fate_known`.
 *
 * `bad` is `rugged` U `lp_trim` — **the same definition AF's launcher rollup uses**, so the union's
 * precision is measured against one label and not two.
 */
async function rebuildFamilyRollup() {
  const t0 = Date.now();
  const { events, set } = displayFateEvents();
  if (!events) { console.log('family rollup: SKIPPED — the fate pointer is unreadable, so the fate set is UNKNOWN and no family rate may be asserted (6.7a)'); return null; }
  // fate, from the DISPLAY set, reduced to the two facts the component needs
  const anyFate = new Set(), badFate = new Set();
  for await (const e of idx.collection(events).find({}, { projection: { token: 1, state: 1 }, batchSize: 50000 })) {
    anyFate.add(e.token); if (isRug(e.state)) badFate.add(e.token);
  }
  const agg = new Map();
  let members = 0;
  for await (const c of idx.collection('contract_creations')
    .find({ bytecode_hash: { $ne: null } }, { projection: { bytecode_hash: 1 }, batchSize: 50000 })) {
    members++;
    let a = agg.get(c.bytecode_hash);
    if (!a) { a = { members: 0, fate_known: 0, bad: 0 }; agg.set(c.bytecode_hash, a); }
    a.members++;
    if (anyFate.has(c._id)) { a.fate_known++; if (badFate.has(c._id)) a.bad++; }
  }
  /* Only families that can ever produce an answer are stored. A family below the scoreable bar
   * yields `unknown` whether a row exists or not, and writing ~230k rows that all mean "unknown"
   * would be a quarter of a million documents asserting nothing. A missing row IS the unknown. */
  const ops = [];
  let kept = 0;
  for (const [h, v] of agg) {
    if (v.fate_known < 25) continue;
    kept++;
    ops.push({ replaceOne: { filter: { _id: h },
      replacement: { _id: h, bytecode_hash: h, ...v, bad_rate: v.bad / v.fate_known,
        fate_set: set, fate_events: events, updated_ts: Date.now() }, upsert: true } });
  }
  for (let i = 0; i < ops.length; i += 2000) await fams.bulkWrite(ops.slice(i, i + 2000), { ordered: false });
  await fams.createIndex({ bad_rate: -1 });
  const flaggable = ops.filter((o) => o.replaceOne.replacement.fate_known >= FAMILY_MIN_PRIOR_SIBLINGS
    && o.replaceOne.replacement.bad_rate >= FAMILY_MIN_PRIOR_BAD_RATE).length;
  console.log(`family rollup: ${agg.size} bytecode families over ${members} contracts (fate set ${set}/${events}); `
    + `${kept} scoreable (>=25 fated copies) stored, ${flaggable} of them above the `
    + `${FAMILY_MIN_PRIOR_SIBLINGS}-copy / ${(100 * FAMILY_MIN_PRIOR_BAD_RATE).toFixed(0)}% bar, `
    + `in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return { families: agg.size, stored: kept, flaggable };
}

/** The family component for one token: its hash, then its family's prior counts. */
async function familyFor(token) {
  const c = await idx.collection('contract_creations').findOne({ _id: token }, { projection: { bytecode_hash: 1 } });
  if (!c || !c.bytecode_hash) return familyComponent(null);
  const f = await fams.findOne({ _id: c.bytecode_hash });
  if (!f) return familyComponent({ prior_known: 0, prior_bad: 0, family_size: null, bytecode_hash: c.bytecode_hash });
  /* SELF-EXCLUSION, done explicitly rather than argued away. A token being scored moments after
   * its launch has no fate row, so it is not in `fate_known` — but a RE-score of an older token
   * would count itself, and a rugged token would then be evidence for its own flag. */
  const { events } = displayFateEvents();
  if (!events) return familyComponent(null);          // fate set UNKNOWN -> no family rate (6.7a)
  const ev = idx.collection(events);
  const selfFated = await ev.countDocuments({ token }, { limit: 1 });
  const selfBad = selfFated ? await ev.countDocuments({ token, state: { $in: ['rugged', 'lp_trim'] } }, { limit: 1 }) : 0;
  return familyComponent({ prior_known: f.fate_known - (selfFated ? 1 : 0), prior_bad: f.bad - (selfBad ? 1 : 0),
    family_size: f.members, bytecode_hash: c.bytecode_hash });
}

/**
 * Rebuild `af_launcher_rep` — per-launcher rug counts, AS OF NOW.
 *
 * As-of-now is the correct bound for scoring a launch happening now: every token in the rollup
 * launched before it, so there is no look-ahead to avoid. (The historical census in
 * `af-census.mjs` bounds per-token instead, because there the launch being scored is in the past.)
 */
async function rebuildRollup() {
  const t0 = Date.now();
  const rows = await launches.find({ launcher: { $ne: null } }, { projection: { token: 1, launcher: 1 } }).toArray();
  const fate = new Map();
  for (const f of await idx.collection('token_fate').find({}, { projection: { token: 1, state: 1 } }).toArray()) fate.set(f.token, f.state);
  const agg = new Map();
  let gKnown = 0, gRug = 0;
  for (const r of rows) {
    if (!agg.has(r.launcher)) agg.set(r.launcher, { tokens: 0, fate_known: 0, rugged: 0 });
    const a = agg.get(r.launcher); a.tokens++;
    const st = fate.get(r.token);
    if (st !== undefined) { a.fate_known++; gKnown++; if (isRug(st)) { a.rugged++; gRug++; } }
  }
  const ops = [...agg.entries()].map(([launcher, v]) => ({
    replaceOne: { filter: { _id: launcher }, replacement: { _id: launcher, launcher, ...v, updated_ts: Date.now() }, upsert: true }
  }));
  for (let i = 0; i < ops.length; i += 2000) await reps.bulkWrite(ops.slice(i, i + 2000), { ordered: false });
  await reps.replaceOne({ _id: '__baseline__' },
    { _id: '__baseline__', launcher: null, tokens: rows.length, fate_known: gKnown, rugged: gRug, updated_ts: Date.now() },
    { upsert: true });
  console.log(`rollup: ${agg.size} launchers, baseline ${gRug}/${gKnown} = ${(100 * gRug / Math.max(1, gKnown)).toFixed(2)}% rugged, in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return { baseline: { rugged: gRug, fate_known: gKnown } };
}

async function readTotalSupply(token) {
  try {
    const r = await rpc('eth_call', [{ to: token, data: '0x18160ddd' }, 'latest']);
    return (r && r !== '0x') ? BigInt(r) : null;
  } catch { return null; }
}

/** Score one launch from its creation transaction. Returns the row to store, or null. */
async function scoreOne(token, creationRow, baseline) {
  const tx = await fetchCreationTx(rpc, creationRow.tx_hash);
  if (!tx) return null;
  const supply = await readTotalSupply(token);
  const decoded = decodeLaunchPayload(tx, { totalSupplyRaw: supply });
  const facts = creationFacts(decoded, { totalSupplyRaw: supply, deployer: tx.from });

  let lenr;
  if (!tx.to) lenr = { known: false, why: 'a bare CREATE: there is no launcher contract to have a reputation' };
  else {
    const rep = await reps.findOne({ _id: tx.to });
    lenr = rep ? launcherEnrichment(rep, baseline)
      : { known: false, why: 'launcher has no rollup row yet (never seen before) — UNKNOWN, not clean' };
  }
  const family = await familyFor(token);
  const out = scoreLaunch({ token, launcher: lenr, facts, family, deployer_address: tx.from, launcher_address: tx.to });
  return {
    _id: token, token,
    score: out.score, flagged: out.flagged, flag_at: out.flag_at, max_possible: out.max_possible,
    // OWNER_RULES 3.21e — the union, and WHICH half fired. One refusal, two possible evidences.
    af_flagged: out.af_flagged, family_flagged: out.family_flagged, flagged_by: out.flagged_by,
    family: out.family,
    components: out.components, unknowns: out.unknowns, evidence: out.evidence, label: out.label,
    as_of_block: tx.block, creation_tx: creationRow.tx_hash,
    launcher: tx.to, deployer: tx.from,
    total_supply_raw: supply === null ? null : String(supply),
    scored_ts: Date.now(),
  };
}

async function pass(baseline) {
  /* "New" is keyed on `af_launch_scores`, NOT on `af_token_launch`.
   *
   * The first version keyed it on `af_token_launch`, and that was wrong in a way that only showed
   * up against the live page: the historical census had already written all 310,339 launches to
   * `af_token_launch`, but SCORED only the ~32k that could possibly reach the flag threshold. So
   * every recent launch looked "already known" and was never scored, and a measurement against
   * the live watchlist found **34 of 36 listed tokens unscored**. The collection that answers
   * "does this token have a finding" is the collection of findings. */
  const sigs = await idx.collection('signals')
    .find({ type: 'token_deployed' }, { projection: { token: 1, 'state_snapshot.deploy.creation': 1 } })
    .sort({ ts: -1 }).limit(5000).toArray();
  const tokens = sigs.map((s) => s.token).filter(Boolean);
  const scoredAlready = new Set((await scores.find({ _id: { $in: tokens } }, { projection: { _id: 1 } }).toArray()).map((r) => r._id));
  const fresh = sigs.filter((s) => s.token && !scoredAlready.has(s.token)).slice(0, BATCH);
  if (!fresh.length) return { seen: 0, scored: 0, flagged: 0 };

  let scored = 0, flagged = 0, failed = 0;
  for (const s of fresh) {
    const c = s.state_snapshot?.deploy?.creation || {};
    if (!c.mint_tx) { failed++; continue; }
    let tx;
    try { tx = await rpc('eth_getTransactionByHash', [c.mint_tx]); } catch { tx = null; }
    if (!tx) { failed++; continue; }
    await launches.replaceOne({ _id: s.token }, {
      _id: s.token, token: s.token,
      launcher: tx.to ? tx.to.toLowerCase() : null,
      deployer: (tx.from || '').toLowerCase() || null,
      selector: (tx.input || '0x').slice(0, 10),
      value_wei: String(BigInt(tx.value || '0x0')),
      input_len: Math.max(0, ((tx.input || '0x').length - 2) / 2),
      block: Number(BigInt(tx.blockNumber ?? 0)),
      tx_hash: c.mint_tx,
      mint_recipient: c.recipient ? String(c.recipient).toLowerCase() : null,
    }, { upsert: true });
    try {
      const row = await scoreOne(s.token, { tx_hash: c.mint_tx }, baseline);
      if (row) { await scores.replaceOne({ _id: s.token }, row, { upsert: true }); scored++; if (row.flagged) flagged++; }
      else failed++;
    } catch { failed++; }
  }
  return { seen: fresh.length, scored, flagged, failed };
}

/* OWNER_RULES 3.21e — apply the FAMILY half of the union to rows scored before it existed.
 * Nothing here touches the node, the launch score, `FLAG_AT` or any weight (3.21d): it recomputes
 * one component and re-derives `flagged` as the OR. Reports every row whose verdict moves.
 *
 * IT IS BLOCK-BOUNDED, AND THE AS-OF-NOW ROLLUP IS DELIBERATELY NOT USED HERE. (OWNER_RULES 6.5, 3.17.3.)
 *
 * `rebuildFamilyRollup()` above counts a family's fated members AS OF NOW, which is exactly right
 * for scoring a launch happening now (proof below) and exactly WRONG for re-scoring a launch that
 * already happened. MEASURED, and the gap is not small: family `0x5fcfacb9...` stands at
 * **95.20% (2,995 of 3,146 fated members)** today — below the 99% bar, so an as-of-now read flags
 * none of its 3,478 members — yet it ran ABOVE 99% for much of its life, so the block-bounded rule
 * flags the members that launched while it was there. It errs in the other direction too: a family
 * that was clean when a token launched and turned bad afterwards would have that token flagged on
 * evidence that did not exist at its birth, which is exactly the 6.5 look-ahead this project has
 * already paid for twice.
 *
 * So the measured condition is the served condition (3.17.3): a sibling counts only if **its fate
 * was decided at a block strictly below this token's creation block**.
 *
 * WHY THE LIVE PATH (`familyFor`) MAY STILL READ THE AS-OF-NOW ROLLUP. For a token scored at the
 * chain head the two rules are IDENTICAL, and that is a proof, not an approximation: `prior_known`
 * counts siblings whose fate was decided before the token's block; every decided fate is before the
 * head; and the one case that could differ — a sibling deployed AFTER the token but decided BEFORE
 * it — cannot exist, because a token cannot carry a fate before it exists. VERIFIED: 0 violations
 * of 223,616 launches carrying both a deploy block and a v3 fate event. Self-exclusion is explicit.
 */
async function refamily() {
  await rebuildFamilyRollup();
  const { events } = displayFateEvents();
  if (!events) { console.log('refamily: SKIPPED — fate pointer unreadable'); return; }
  const famRows = new Map();
  for await (const f of fams.find({}, { batchSize: 20000 })) famRows.set(f._id, f);
  // hash AND creation block: the block is what makes this block-bounded rather than as-of-now.
  const hashOf = new Map(), blockOf = new Map();
  for await (const c of idx.collection('contract_creations').find({ bytecode_hash: { $ne: null } },
    { projection: { bytecode_hash: 1, block: 1 }, batchSize: 50000 })) {
    hashOf.set(c._id, c.bytecode_hash);
    if (typeof c.block === 'number') blockOf.set(c._id, c.block);
  }
  /* The BLOCK at which each token's fate was decided — `anyAt` for "fate known at all", `badAt` for
   * `rugged`/`lp_trim` — taking the EARLIEST such event, because that is when the fact became true. */
  const anyAt = new Map(), badAt = new Map();
  for await (const e of idx.collection(events).find({}, { projection: { token: 1, state: 1, block: 1 }, batchSize: 50000 })) {
    if (typeof e.block !== 'number') continue;
    if (!anyAt.has(e.token) || e.block < anyAt.get(e.token)) anyAt.set(e.token, e.block);
    if (isRug(e.state) && (!badAt.has(e.token) || e.block < badAt.get(e.token))) badAt.set(e.token, e.block);
  }
  /* Per family, the SORTED decision blocks. A token's prior counts are then two binary searches:
   * how many decisions landed strictly before its creation block. */
  const perFam = new Map();
  for (const [tok, h] of hashOf) {
    let a = perFam.get(h);
    if (!a) { a = { known: [], bad: [], members: 0 }; perFam.set(h, a); }
    a.members++;
    const k = anyAt.get(tok); if (k !== undefined) a.known.push(k);
    const b = badAt.get(tok); if (b !== undefined) a.bad.push(b);
  }
  for (const a of perFam.values()) { a.known.sort((x, y) => x - y); a.bad.sort((x, y) => x - y); }
  const countBelow = (arr, B) => {                     // entries strictly < B
    let lo = 0, hi = arr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < B) lo = m + 1; else hi = m; }
    return lo;
  };
  let seen = 0, changed = 0, nowFlagged = 0, unflagged = 0, noHash = 0, noBlock = 0, ops = [];
  let asOfNowWouldFlag = 0;
  for await (const r of scores.find({}, { batchSize: 5000 })) {
    seen++;
    const h = hashOf.get(r._id);
    if (!h) noHash++;
    const B = blockOf.get(r._id);
    const a = h ? perFam.get(h) : null;
    let fam;
    if (!h || B === undefined || !a) {
      if (h && B === undefined) noBlock++;
      /* No hash, or no creation block to bound against: UNKNOWN. A family rate asserted with no
       * block to bound it is the look-ahead this function exists to avoid (6.5 + 6.7a). */
      fam = familyComponent(null);
    } else {
      fam = familyComponent({ prior_known: countBelow(a.known, B), prior_bad: countBelow(a.bad, B),
        family_size: a.members, bytecode_hash: h });
    }
    // for the report only: what the (wrong-for-history) as-of-now read would have said
    const fnow = h ? famRows.get(h) : null;
    if (fnow && fnow.fate_known >= FAMILY_MIN_PRIOR_SIBLINGS && fnow.bad_rate >= FAMILY_MIN_PRIOR_BAD_RATE) asOfNowWouldFlag++;
    const af = (r.score ?? 0) >= (r.flag_at ?? FLAG_AT);
    const famFlag = fam.known && fam.flagged;
    const flagged = af || famFlag;
    const flagged_by = [...(af ? ['launch_score'] : []), ...(famFlag ? ['template_family'] : [])];
    if (flagged !== (r.flagged === true)) { changed++; if (flagged) nowFlagged++; else unflagged++; }
    ops.push({ updateOne: { filter: { _id: r._id }, update: { $set: {
      flagged, af_flagged: af, family_flagged: famFlag, flagged_by,
      family: { known: fam.known, flagged: famFlag, display: fam.display ?? null, why: fam.why, ...(fam.value || {}) },
      label: flagged ? { kind: 'scam_launch', forecast: 'refused',
        reason: af && famFlag ? 'launch_scam_score+template_family' : af ? 'launch_scam_score' : 'template_family',
        family_line: famFlag ? (fam.display ?? null) : null,
        note: 'This is a REFUSAL published as a label, not a withheld probability (3.5/3.17.1) and not data_delayed (6.18).' } : null,
      refamily_ts: Date.now() } } } });
    if (ops.length >= 2000) { await scores.bulkWrite(ops, { ordered: false }); ops = []; }
  }
  if (ops.length) await scores.bulkWrite(ops, { ordered: false });
  const totalFlagged = await scores.countDocuments({ flagged: true });
  const byFam = await scores.countDocuments({ family_flagged: true });
  const byAf = await scores.countDocuments({ af_flagged: true });
  const both = await scores.countDocuments({ af_flagged: true, family_flagged: true });
  console.log(`refamily: ${seen} rows examined BLOCK-BOUNDED (6.5), ${changed} verdicts moved (+${nowFlagged} newly flagged, -${unflagged} unflagged); `
    + `${noHash} with no bytecode_hash, ${noBlock} with a hash but no creation block -> both UNKNOWN, never flagged (6.7a)`);
  console.log(`refamily: an AS-OF-NOW read of the same rollup would instead have flagged ${asOfNowWouldFlag} rows — recorded `
    + `because it is the wrong rule for history in BOTH directions (see the note on this function), not because it is a second answer`);
  console.log(`refamily: af_launch_scores now flags ${totalFlagged} — ${byAf} by the launch score, ${byFam} by the template family, ${both} by both (OVERLAP)`);
}
if (ROLLUP_ONLY) {
  await rebuildRollup();
  await rebuildFamilyRollup();
} else if (REFAMILY_ONLY) {
  await refamily();
} else {
  let { baseline } = await rebuildRollup();
  await rebuildFamilyRollup();
  let cycles = 0;
  for (;;) {
    const t0 = Date.now();
    const r = await pass(baseline);
    const b = budget.report();
    console.log(`[${new Date().toISOString()}] new=${r.seen} scored=${r.scored} FLAGGED=${r.flagged} failed=${r.failed ?? 0} `
      + `| node: ${b.requests} reqs, ${b.measured_rps} rps (cap ${b.max_rps}), ${b.pauses} pauses, data_age_s=${b.last_age_s}`);
    if (ONCE) break;
    // refresh reputation AND the bytecode-family rollup together, ~10 min (OWNER_RULES 3.21e)
    if (++cycles % 30 === 0) { ({ baseline } = await rebuildRollup()); await rebuildFamilyRollup(); }
    const wait = Math.max(0, EVERY_MS - (Date.now() - t0));
    await new Promise((r2) => setTimeout(r2, wait));
  }
}
console.log('node budget (OWNER_RULES 8.11):', JSON.stringify(budget.report()));
await cl.close();
await closeIndexerDb();
