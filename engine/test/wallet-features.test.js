#!/usr/bin/env node
/**
 * TASK AA §1 — the three features v2.1/v2.2 need, and the rule that a missing one means
 * NO FORECAST.
 *
 *   wallet_good_buyers       K1
 *   wallet_hit_rate_first10  K2
 *   token_age_s
 *
 * What is proved here:
 *   1. K1/K2 are computed from `wallet_positions` with the TRAINING rule — `status == 'closed'`
 *      AND `last_block_folded <= ref_block` — in BLOCK space, and the bound really bites: a
 *      position closed one block after the reference block changes the answer when it is
 *      included and is excluded here.
 *   2. `wallet_scores` is NEVER read. The fake reader throws if anything asks for it.
 *   3. REPORTING_RULES 7 — EACH feature is withheld IN TURN and NO forecast is emitted, per
 *      feature, with the feature named. The positive control runs the same code path with every
 *      feature present and asserts a real `forecast` message comes out, so the test can fail.
 *   4. The guard belongs to the ARTIFACT: v2 (no `no_impute`) still imputes, exactly as audited.
 *
 * Run:  node test/wallet-features.test.js
 */
import fs from 'node:fs';
import { V2Model } from '../src/model/v2.js';
import { computeV2Features, tokenAgeS } from '../src/model/v2.js';
import { walletFeatures, preRefBuyers } from '../src/model/walletfeatures.js';
import { makeForecast, featureBlocker, LAYERS } from '../src/forecast.js';
import { TokenState } from '../src/state/tokens.js';
import { Calibration } from '../src/calibration.js';

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } return c; };

const REF_BLOCK = 1000;

/* ------------------------------------------------------------------ fixtures */

/** A reader that only answers grouped wallet_positions reads, and screams about wallet_scores. */
function fakeReader(positions) {
  return {
    calls: [],
    async aggregateBounded(coll, filter, stages, asOf) {
      if (coll === 'wallet_scores') throw new Error('wallet_scores must never be read');
      this.calls.push({ coll, filter, asOf });
      if (coll !== 'wallet_positions') throw new Error(`unexpected collection ${coll}`);
      const want = new Set(filter.wallet.$in);
      const lte = filter.last_block_folded.$lte;
      const by = new Map();
      for (const p of positions) {
        if (!want.has(p.wallet)) continue;
        if (p.status !== filter.status) continue;
        if (!(p.last_block_folded <= lte)) continue;
        const e = by.get(p.wallet) || { _id: p.wallet, k: 0, h: 0 };
        e.k++; if (p.realized_pnl_usd > 0) e.h++;
        by.set(p.wallet, e);
      }
      return [...by.values()];
    },
    async find(coll) {
      if (coll === 'wallet_scores') throw new Error('wallet_scores must never be read');
      return [];
    },
  };
}

/** n closed positions for one wallet: `hits` of them profitable, all closed at `block`. */
function posFor(wallet, n, hits, block) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ wallet, status: 'closed', last_block_folded: block, realized_pnl_usd: i < hits ? 1 : -1 });
  }
  return out;
}

/** A token whose buyers are exactly `wallets`, in that first-buy order. */
function tokenWithBuyers(wallets, { firstBuyBlock = 900 } = {}) {
  const st = new TokenState('0xtok');
  wallets.forEach((w, i) => {
    st.buyers.set(w, { first_buy_block: firstBuyBlock + i, first_buy_ts: 1000 + i,
      usd_in: 100, usd_out: 0, tokens: 10, tokens_in: 10 });
  });
  return st;
}

console.log('== K1 / K2 are computed from wallet_positions, block-bounded');
{
  // A: 12 prior closed, 8 hits  -> k>=10 and 0.667 >= 0.5  -> GOOD
  // B: 12 prior closed, 3 hits  -> k>=10 but 0.25  < 0.5   -> not good
  // C:  4 prior closed, 4 hits  -> k<10                    -> not good
  // D:  0 prior closed                                     -> no history at all
  const positions = [
    ...posFor('A', 12, 8, 500),
    ...posFor('B', 12, 3, 500),
    ...posFor('C', 4, 4, 500),
  ];
  const st = tokenWithBuyers(['A', 'B', 'C', 'D']);
  const r = await walletFeatures(st, { reader: fakeReader(positions) }, { block: REF_BLOCK, ts: 9999 });
  ok(r.wallet_good_buyers === 1, `K1 counts exactly the good buyer (got ${r.wallet_good_buyers})`);
  // K2 averages over the buyers that HAVE a history: (8/12 + 3/12 + 4/4) / 3
  const want = (8 / 12 + 3 / 12 + 1) / 3;
  ok(Math.abs(r.wallet_hit_rate_first10 - want) < 1e-12,
    `K2 averages the first ten that have a history (got ${r.wallet_hit_rate_first10}, want ${want})`);
  ok(r.n_first10_with_history === 3, 'D has no prior closed position and is not averaged in');
}

console.log('== the block bound BITES: a position closed after the reference block is invisible');
{
  // A's history is split: 9 closed at block 500, 3 closed at block 1001 (one block too late).
  const positions = [...posFor('A', 9, 9, 500), ...posFor('A', 3, 3, REF_BLOCK + 1)];
  const st = tokenWithBuyers(['A']);
  const asOf = { block: REF_BLOCK, ts: 9999 };
  const r = await walletFeatures(st, { reader: fakeReader(positions) }, asOf);
  ok(r.wallet_good_buyers === 0,
    `only 9 of A's 12 positions had closed by the reference block, so A is NOT a good buyer (got ${r.wallet_good_buyers})`);
  const later = await walletFeatures(st, { reader: fakeReader(positions) }, { block: REF_BLOCK + 10, ts: 9999 });
  ok(later.wallet_good_buyers === 1,
    'MUTATION CHECK: ten blocks later the same three positions have closed and A IS a good buyer — so the bound is doing the work');
}

console.log('== a buyer whose FIRST BUY is after the reference block is not a pre-reference buyer');
{
  const st = tokenWithBuyers(['A', 'B']);
  st.buyers.get('B').first_buy_block = REF_BLOCK + 1;
  ok(preRefBuyers(st, REF_BLOCK).join(',') === 'A', 'B is excluded from the buyer prefix');
}

console.log('== wallet_scores is never read');
{
  const reader = fakeReader(posFor('A', 12, 8, 500));
  const st = tokenWithBuyers(['A']);
  await walletFeatures(st, { reader }, { block: REF_BLOCK, ts: 9999 });
  ok(reader.calls.length > 0 && reader.calls.every((c) => c.coll === 'wallet_positions'),
    `the only collection touched was wallet_positions (${[...new Set(reader.calls.map((c) => c.coll))].join(', ')})`);
  // and the source file says so too — a grep, because a future edit is what this protects against
  const src = fs.readFileSync(new URL('../src/model/walletfeatures.js', import.meta.url), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  ok(!/wallet_scores/.test(code), 'and src/model/walletfeatures.js does not mention wallet_scores outside its comments');
}

console.log('== token_age_s is the token\'s age at the forecast moment, and unknown stays unknown');
{
  const st = new TokenState('0xtok');
  st.deploy_ts = 1000; st.last_ts = 1180;
  ok(tokenAgeS(st) === 180, `age 180 s (got ${tokenAgeS(st)})`);
  const st2 = new TokenState('0xtok');
  st2.last_ts = 1180;                       // no deploy second
  ok(tokenAgeS(st2) === null, 'an unknown deploy second gives null, never a zero');
}

/* ------------------------------------------------------------------ the no-forecast rule */

/** The real v2.1 artifact, with the no-impute rule turned on. NOT installed anywhere. */
function sevenFeatureModel() {
  const a = JSON.parse(fs.readFileSync('/home/apts/analysis/model-v2.1.json', 'utf8'));
  a.no_impute = true;
  // the model's own calibrator is a big isotonic table; the identity keeps this test about the guard
  a.calibrator = { bx: [0, 1], by: [0, 1] };
  return new V2Model(a);
}

const FEATURE_IDS = ['deployer_prior_t_rate', 'deployer_buy_share', 'buy_share_60s',
  'momentum_ln', 'wallet_good_buyers', 'wallet_hit_rate_first10', 'token_age_s'];

const FULL_VALUES = () => ({
  deployer_prior_t_rate: 0.05, deployer_buy_share: 0.1, buy_share_60s: 0.9,
  momentum_ln: 0.02, wallet_good_buyers: 2, wallet_hit_rate_first10: 0.4, token_age_s: 90,
});

/** A token and a context complete enough for makeForecast to run end to end. */
function fullForecastInput(values) {
  const st = new TokenState('0xtok');
  st.sym = 'TEST';
  st.deploy_ts = 1000; st.last_ts = 1090; st.last_block = REF_BLOCK;
  st.price_usd = 0.001; st.mcap_usd = 10000; st.dev_share = 0.01;
  st.depth = { depth_usd: 5000, source: 'fitted_from_token_swaps', residual: 0.2 };
  st.buyers.set('A', { first_buy_block: 900, first_buy_ts: 1000, usd_in: 100, usd_out: 0, tokens: 10, tokens_in: 10 });
  const line = (k) => ({ line: `${k}: test`, src: 'test' });
  const ev = {
    scout: { ...line('scout'), sim: { flowMult: null, devPDump: 0.1 } },
    crew: { ...line('crew'), sim: { crewMembers: new Map() } },
    wal: { ...line('wal'), sim: { scores: new Map(), expected: [] } },
    flow: { ...line('flow'), sim: { buysPerS: 0.2, sellsPerS: 0.1, buyUsd: 50, sellUsd: 50, buySigma: 0.5, sellSigma: 0.5 } },
  };
  const ctx = {
    model: sevenFeatureModel(),
    v2: { values },
    calibration: new Calibration(),                    // identity
    momentum: null,
    history: null,
    depthPop: null,
    derived: { missingNote: () => null },
    pop: { wallet: null, flow: null, priors: { rug_rate: 0.3 } },
  };
  return { st, ev, ctx };
}

console.log('== POSITIVE CONTROL: with all seven features present a forecast IS produced');
{
  const { st, ev, ctx } = fullForecastInput(FULL_VALUES());
  ok(featureBlocker(ctx.model, ctx.v2.values) === null, 'featureBlocker passes a complete value set');
  const out = makeForecast(st, ev, ctx);
  ok(!out.blocked, `makeForecast produced a forecast${out.blocked ? ` — blocked: ${out.blocked}` : ''}`);
  ok(out.message && out.message.type === 'forecast' && Number.isFinite(out.message.p_target),
    `and it carries a p_target (${out.message && out.message.p_target})`);
}

console.log('== RULE 7: each feature withheld IN TURN produces NO forecast, and names itself');
for (const id of FEATURE_IDS) {
  const values = FULL_VALUES();
  values[id] = null;
  const { st, ev, ctx } = fullForecastInput(values);
  const out = makeForecast(st, ev, ctx);
  ok(out.blocked && !out.message, `${id} withheld -> NO forecast message at all`);
  ok(out.blocked && out.blocked.includes(id), `${id} withheld -> the reason names it: ${out.blocked}`);
  ok(out.missing_features && out.missing_features.length === 1 && out.missing_features[0] === id,
    `${id} withheld -> missing_features is exactly [${id}]`);
  // undefined and NaN are the same kind of nothing as null
  const v2 = FULL_VALUES(); delete v2[id];
  const i2 = fullForecastInput(v2);
  ok(makeForecast(i2.st, i2.ev, i2.ctx).blocked, `${id} ABSENT (not merely null) -> still no forecast`);
  const v3 = FULL_VALUES(); v3[id] = NaN;
  const i3 = fullForecastInput(v3);
  ok(makeForecast(i3.st, i3.ev, i3.ctx).blocked, `${id} = NaN -> still no forecast`);
}

console.log('== all seven missing at once names all seven');
{
  const values = {};
  const { st, ev, ctx } = fullForecastInput(values);
  const out = makeForecast(st, ev, ctx);
  ok(out.blocked && out.missing_features.length === 7, `seven named (${out.missing_features.length})`);
}

console.log('== the rule belongs to the ARTIFACT: v2 still imputes, exactly as it was audited');
{
  const v2 = V2Model.load('/home/apts/engine/model/v2.json');
  ok(v2.noImpute === false, 'model/v2.json does not declare no_impute');
  ok(v2.missingRequired({}).length === 0, 'so v2 requires nothing and keeps imputing to measured medians');
  ok(featureBlocker(v2, {}) === null, 'and featureBlocker never blocks a v2 forecast');
}

console.log('== computeV2Features only pays for the features the loaded artifact declares');
{
  const v2 = V2Model.load('/home/apts/engine/model/v2.json');
  const st = tokenWithBuyers(['A']);
  st.deploy_ts = 1000; st.last_ts = 1090; st.last_block = REF_BLOCK;
  const reader = fakeReader(posFor('A', 12, 8, 500));
  const r = await computeV2Features(st, { reader, derived: null, collection: 'token_outcomes', model: v2 },
    { block: REF_BLOCK, ts: 9999 });
  ok(!('wallet_good_buyers' in r.values) && !('token_age_s' in r.values),
    'v2 declares four features, so no wallet feature is computed and no wallet read is made');
  ok(reader.calls.length === 0, 'and wallet_positions was not touched at all');

  const m21 = sevenFeatureModel();
  const st2 = tokenWithBuyers(['A']);
  st2.deploy_ts = 1000; st2.last_ts = 1090; st2.last_block = REF_BLOCK;
  const reader2 = fakeReader(posFor('A', 12, 8, 500));
  // TASK AK — `asOf.ts` is the chain second OF `asOf.block`, and since OWNER_RULES 3.15.2 it is
  // what `token_age_s` is measured from (the forecast can now be produced a second or two after
  // the block it is about, so the age has to be the age AT that block). It used to be an
  // arbitrary filler here because nothing read it; `1090` is `st2.last_ts`, i.e. consistent.
  const r2 = await computeV2Features(st2, { reader: reader2, derived: null, collection: 'token_outcomes', model: m21 },
    { block: REF_BLOCK, ts: 1090 });
  /* TASK BG / OWNER_RULES 1.13.2 — THIS ASSERTION IS INVERTED ON PURPOSE, AND IT IS THE RULING.
   *
   * It used to assert that the seven-feature artifact received real K1/K2 from `wallet_positions`.
   * It no longer does, and it must not: `wallet_positions.status` is a CURRENT-STATE field, and BF
   * measured what that means — one wallet's prior closed count read 76, then 75, then 74 at a
   * FIXED reference block, and two runs of the same code 13 minutes apart disagreed on 282 of
   * 5,631 vectors with those two features the only ones that moved. A feature that changes when
   * you ask it again cannot be replayed, cannot be trained on reproducibly, and cannot be
   * compared to anything, including itself.
   *
   * So the serving path now asks an AS-OF close source, and until an append-only block-stamped
   * close log exists that source REFUSES. The value is an explicit UNKNOWN with a reason, on both
   * sides, and the forecast is blocked rather than published from a number nobody can reproduce.
   * `features/walletasof.js` carries the measured cost of building the log and proposes it (8.10).
   *
   * The `k1k2FromStats` arithmetic is untouched and is still exercised above, against the same
   * fake positions, so this change removes a SOURCE and not a definition. */
  ok(r2.values.wallet_good_buyers === null && r2.values.wallet_hit_rate_first10 === null,
    `K1/K2 are an explicit UNKNOWN, not a number from a mutable field (${r2.values.wallet_good_buyers}, ${r2.values.wallet_hit_rate_first10})`);
  /* TWO refusals can reach this point and BOTH are correct, so the assertion names both rather
   * than pinning the one this fixture happens to hit: the close source has no as-of answer, or the
   * fold cannot stand behind "the first ten buyers" because it does not hold the token's first
   * swap. What must never happen is a number, or an unknown with no reason attached. */
  ok(/as-of source|first swap/.test(String(r2.vector.diag.wallets.reason)),
    `and the vector SAYS why, on the record: "${r2.vector.diag.wallets.reason}"`);
  ok(reader2.calls.length === 0,
    'and `wallet_positions` is not read at all on the serving path any more — a current-state '
    + 'collection cannot answer an as-of question, so it is not asked');
  ok(r2.values.token_age_s === 90, `and a real token_age_s (${r2.values.token_age_s})`);
}

console.log('== a failed wallet_positions read is UNKNOWN, not zero — and blocks the forecast');
{
  const m21 = sevenFeatureModel();
  const st = tokenWithBuyers(['A']);
  st.deploy_ts = 1000; st.last_ts = 1090; st.last_block = REF_BLOCK;
  const broken = { async aggregateBounded() { throw new Error('mongo is down'); } };
  const r = await computeV2Features(st, { reader: broken, derived: null, collection: 'token_outcomes', model: m21 },
    { block: REF_BLOCK, ts: 9999 });
  ok(r.values.wallet_good_buyers === null && r.values.wallet_hit_rate_first10 === null,
    'a read failure gives null, never 0');
  ok(featureBlocker(m21, r.values) !== null, 'and the forecast is blocked rather than computed from a stand-in');
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: wallet features ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
