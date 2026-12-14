#!/usr/bin/env node
/**
 * TASK AM — THE SERVED CONDITION IS THE MEASURED CONDITION.  OWNER_RULES 3.17.3.
 *
 *   "BEFORE ANY LIFT: the served condition must equal the MEASURED condition. 0–60 s was
 *    qualified at +3.53% with `deployer_prior_t_rate` knocked out. VERIFY that what the engine
 *    actually serves for 0–60 s is that same condition. If it differs, align serving to the
 *    measurement — never the other way round, and never assume they match because they ought to."
 *
 * WHAT WAS MEASURED, AND WHAT WAS FOUND (status/AM-lift.md §2):
 *   - The skill this artifact is served on was measured with `prior_n = 0` on EVERY row — task
 *     AK's DEAD_E3 (+3.53%) and task AM's SERVE_SIDE scoring of THIS artifact (+4.09%).
 *   - Live it is `prior_n = 0` on **1,997 of 2,000** launches censused, not 2,000 of 2,000.
 *     Three moments in two thousand served a condition nobody had measured — and "almost always"
 *     is a rate, not a rule: it moves the day `contract_creations` coverage changes, silently.
 *
 * So the artifact NAMES the feature it was measured with knocked out and serving knocks exactly
 * that out. **This is not a clamp** — 3.17.1 forbids clamping a probability, and nothing here
 * touches one. It holds ONE INPUT at the value the measurement used. 3.17.2 still repairs the
 * feature properly in v2.3.
 *
 * REPORTING_RULES 7 — every check below makes the guard FIRE: a token that HAS a real deployer
 * prior is shown having it taken away, and the same token is shown keeping it under an artifact
 * that names nothing. A guard that has never refused anything is not a guard.
 *
 *   node test/serve-inert.test.js
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { V2Model, computeV2Features, deployerPriors, priorRate, serveInert } from '../src/model/v2.js';
import { TokenState } from '../src/state/tokens.js';
import { SOURCES } from '../src/model/deployer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V22 = path.join(HERE, '..', 'model', 'v2.2.json');

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};

const TOKEN = '0xaa' + '00'.repeat(19);
const DEP = '0xdd' + '00'.repeat(19);
const EARLIER = ['0xe1' + '00'.repeat(19), '0xe2' + '00'.repeat(19), '0xe3' + '00'.repeat(19)];

/**
 * A reader that gives this deployer three earlier tokens, all resolved and all hits.
 *
 * TASK BG — the prior is now read through `features/deployerprior.js`, which asks
 * `contract_creations` by DEPLOYER (index `deployer_1_ts_-1`) and then `token_outcomes` for those
 * tokens. It no longer calls `deployerHistory`, whose `limit: 50` silently truncated a prolific
 * deployer into a wrong count. The fake answers both collections by name, so the test exercises
 * the query the serving path actually makes.
 */
const richReader = {
  async find(coll) {
    if (coll === 'contract_creations') return EARLIER.map((address) => ({ _id: address, block: 1000 }));
    // ref_block + ceil(300*10) resolves well below the as-of block, so all three count.
    return EARLIER.map((token) => ({ token, ref_block: 1000, horizon_s: 300, t_hit_s: 0, outcome: 'T', priced: true }));
  },
};
const derived = { available: { token_outcomes: true } };
const asOf = { block: 60_000, ts: 1_700_000_000 };
/** A REAL TokenState — the same class the engine serves from — with one trade behind it, so the
 *  feature path is the live one and not a stub that could agree with anything. */
const st = () => {
  const t = new TokenState(TOKEN);
  t.deployer = DEP; t.deploy_ts = asOf.ts - 30; t.deploy_block = 1000; t.decimals = 18; t.supply = 1e9;
  /* TASK BG / OWNER_RULES 6.6a — the prior is a statement about an ENUMERABLE population, so it
   * takes the SHARED resolution and not a bare address. `creation_tx` is the one source whose
   * earlier-token set `contract_creations` can return exactly; every other source makes the prior
   * UNKNOWN, because `contract_creations.deployer` is `0x0` on 85.23% of rows. */
  t.deployer_resolution = { address: DEP, source: SOURCES.CREATION_TX, confidence: 'chain_fact' };
  t.applySwap({ _id: 's1', block: asOf.block, ts: asOf.ts, direction: 'buy', quote_usd: 100,
    token_amount_raw: String(1000n * 10n ** 18n), token_decimals: 18,
    attributed_wallet: '0x' + '11'.repeat(20), pool: '0x' + '90'.repeat(20) });
  return t;
};

console.log('serve-inert (OWNER_RULES 3.17.3) — task AM');

const installed = V2Model.load(V22);
const raw = JSON.parse(JSON.stringify(installed.a));

/* ---- 1. the premise: this token really does have a prior, so there is something to take away */
console.log('  --- 1. PREMISE: without the rule this token gets a REAL prior, not the base rate ---');
let live;
{
  live = await deployerPriors(st(), { reader: richReader, derived, collection: 'token_outcomes' }, asOf);
  ok(live.prior_n === 3 && live.prior_T === 3,
    'the deployer has three earlier, already-resolved tokens', JSON.stringify(live));
  const v = priorRate(live, installed.baseRate, installed.shrinkM);
  ok(Math.abs(v - installed.baseRate) > 0.1,
    'and the feature it produces is FAR from the base rate — this is the condition that was never measured',
    `${v} vs baseRate ${installed.baseRate}`);
}

/* ---- 2. the artifact declares it, and the guard FIRES ------------------------------------ */
console.log('  --- 2. GUARD FIRES: the installed artifact declares it inert, and serving knocks it out ---');
{
  ok(installed.serveInertFeatures.has('deployer_prior_t_rate'),
    'the INSTALLED artifact names `deployer_prior_t_rate` inert (OWNER_RULES 3.17.3)',
    JSON.stringify([...installed.serveInertFeatures]));
  ok(typeof raw.serve_inert_features_source === 'string' && raw.serve_inert_features_source.length > 40,
    'and it records WHICH measurement fixed the value, in the artifact, not in code');

  const before = JSON.parse(JSON.stringify(serveInert.deployer_prior_t_rate || { seen: 0, forced: 0 }));
  const r = await computeV2Features(st(),
    { reader: richReader, derived, collection: 'token_outcomes', model: installed, walletPrior: null }, asOf);
  /* TASK BG — THE MECHANISM CHANGED AND THE RULE DID NOT.
   *
   * 3.17.3 holds ONE INPUT at the value the measurement used. This used to be implemented by
   * overwriting `prior_n`/`prior_T` with zeros, which made `priorRate` return the base rate as a
   * side effect — and destroyed the record of what was actually measured. The library now records
   * the measured prior (n=3, T=3) and holds the INPUT at the base rate explicitly. The served
   * number is identical; what changed is that the persisted vector (1.13.3) now says both what was
   * measured AND what was served, which is what a parity run needs to tell them apart.
   * The record is also why the zeros could not stay: 6.7a distinguishes a measured 0 from an
   * unknown, and a fabricated 0 standing in for "held inert" is neither. */
  ok(r.priors.prior_n === 3 && r.priors.prior_T === 3,
    'the MEASURED prior is still on the record (n=3, T=3) rather than overwritten with zeros',
    JSON.stringify(r.priors));
  ok(r.values.deployer_prior_t_rate === installed.baseRate,
    'so the SERVED value is the base rate — the same number for every token, which is what "inert" means',
    String(r.values.deployer_prior_t_rate));
  const after = serveInert.deployer_prior_t_rate;
  ok(after.seen === before.seen + 1 && after.forced === before.forced + 1,
    'and it is COUNTED on the heartbeat (`serve_inert`), so a feature coming back to life is visible rather than silent',
    JSON.stringify(after));
}

/* ---- 3. the counter distinguishes "already agreed" from "had to be forced" ---------------- */
console.log('  --- 3. a token that already had no prior is SEEN but not FORCED ---');
{
  const emptyReader = { async find() { return []; } };
  const before = JSON.parse(JSON.stringify(serveInert.deployer_prior_t_rate));
  const r = await computeV2Features(st(),
    { reader: emptyReader, derived, collection: 'token_outcomes', model: installed, walletPrior: null }, asOf);
  ok(r.values.deployer_prior_t_rate === installed.baseRate, 'it serves the base rate either way');
  const after = serveInert.deployer_prior_t_rate;
  ok(after.seen === before.seen + 1 && after.forced === before.forced,
    '`seen` moves and `forced` does not — the counter measures the gap between live and measured, not the rule firing',
    JSON.stringify(after));
}

/* ---- 4. MUTATION: without the declaration the real prior survives ------------------------- */
console.log('  --- 4. MUTATION: an artifact that names nothing behaves exactly as before ---');
{
  const plain = JSON.parse(JSON.stringify(raw));
  delete plain.serve_inert_features;
  const m = new V2Model(plain);
  ok(m.serveInertFeatures.size === 0, 'the mutated artifact declares no inert feature');
  const r = await computeV2Features(st(),
    { reader: richReader, derived, collection: 'token_outcomes', model: m, walletPrior: null }, asOf);
  ok(r.priors.prior_n === 3 && r.priors.prior_T === 3,
    'MUTATION: the real prior SURVIVES — so §2 was a refusal and not a coincidence',
    JSON.stringify(r.priors));
  ok(r.values.deployer_prior_t_rate !== m.baseRate,
    'and the served feature is NOT the base rate, which is the condition nobody measured',
    String(r.values.deployer_prior_t_rate));
}

/* ---- 5. the declaration cannot name a feature the artifact does not have ------------------ */
console.log('  --- 5. the artifact builder refuses a name that knocks out nothing ---');
{
  const typo = JSON.parse(JSON.stringify(raw));
  typo.serve_inert_features = ['deployer_prior_t_rat'];       // one character short
  const m = new V2Model(typo);
  ok(!m.serveInertFeatures.has('deployer_prior_t_rate'),
    'a mistyped name knocks out NOTHING — which is why build-v22-artifact.mjs refuses to write one',
    JSON.stringify([...m.serveInertFeatures]));
  const r = await computeV2Features(st(),
    { reader: richReader, derived, collection: 'token_outcomes', model: m, walletPrior: null }, asOf);
  ok(r.priors.prior_n === 3,
    'and the prior survives it, silently — the failure the builder\'s check exists to make loud',
    JSON.stringify(r.priors));
}

console.log(failures === 0
  ? 'SERVE INERT PASSED — the served condition is the measured condition, and the guard was made to fire.'
  : `SERVE INERT FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
