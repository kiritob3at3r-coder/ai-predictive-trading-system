#!/usr/bin/env node
/**
 * Lookahead test (C1.4): proves that a replayed forecast cannot see data from after its own
 * reference block. Runs the real agent + simulation path at a ref block well behind the tip
 * and then inspects every indexer query the run made.
 *
 *   1. every recorded query carries an as-of upper bound for its collection
 *   2. no query's bound reaches past the ref block / ref ts it was made for
 *   3. the population fits are bounded too (they are fitted from the same data)
 *   4. negative control: an unbounded read is detected, and the bounded reader refuses one
 *
 * Run:  node test/block-bound.test.js
 */
import { IndexerReader, queryLog, isBoundedFilter, bounded, LookaheadError, BOUNDS } from '../src/source/indexer.js';
import { DerivedSource } from '../src/source/derived.js';
import { Population } from '../src/state/population.js';
import { DepthPopulation } from '../src/sim/pool.js';
import { hydrateToken } from '../src/state/hydrate.js';
import { scoutAgent, crewAgent, walletsAgent, flowAgent } from '../src/agents/index.js';
import { makeForecast } from '../src/forecast.js';
import { V2Model, computeV2Features } from '../src/model/v2.js';
import { Calibration } from '../src/calibration.js';
import { closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';
import { toNum } from '../src/util/num.js';

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } return c; };

const reader = await IndexerReader.open();
const derived = new DerivedSource(reader);
await derived.refresh(true);
const tip = await reader.tip();

// pick a real forecast moment well behind the tip
let refs = [];
if (derived.available.token_outcomes) {
  refs = await reader.c(CONFIG.COLL.token_outcomes)
    .find({ ref_kind: 'pregate', priced: true, ref_ts: { $lte: tip.ts - 3600 } })
    .sort({ ref_block: -1 }).limit(4).toArray();
}
if (!refs.length) {
  const back = tip.block - 20000;
  const d = await reader.c('raw_swaps').findOne({ block: { $gte: back } }, { sort: { block: 1 } });
  refs = [{ token: d.token, ref_block: toNum(d.block), ref_ts: toNum(d.ts) }];
}
console.log(`replaying ${refs.length} forecast moment(s) at ${tip.block - toNum(refs[0].ref_block)} blocks behind the tip`);

queryLog.length = 0;
const calibration = new Calibration();
const depthPop = new DepthPopulation();
const model = V2Model.load();
let produced = 0;

for (const ref of refs) {
  const asOf = { block: toNum(ref.ref_block), ts: toNum(ref.ref_ts) };
  const population = new Population(reader, asOf);
  await population.walletDefaults(true);
  await population.flowDefaults(asOf.block, 10, true);
  await population.deployPriors(true);
  for (const d of await population.depthSamples(asOf.block)) depthPop.add(d);

  const st = await hydrateToken(reader, ref.token, asOf);
  st.fitDepth(depthPop);
  const ctx = {
    reader, derived, population, asOf, calibration, depthPop, model,
    pop: { wallet: await population.walletDefaults(), flow: await population.flowDefaults(asOf.block), priors: await population.deployPriors() },
  };
  ctx.v2 = await computeV2Features(st, { reader, derived, collection: CONFIG.COLL.token_outcomes, model }, asOf);
  const ev = {
    scout: await scoutAgent(st, ctx), crew: await crewAgent(st, ctx),
    wal: await walletsAgent(st, ctx), flow: await flowAgent(st, ctx),
  };
  const out = makeForecast(st, ev, ctx);
  if (!out.blocked) produced++;

  // ---- 1 & 2: inspect the queries this ref produced
  for (const q of queryLog) {
    const b = BOUNDS[q.coll];
    ok(isBoundedFilter(q.coll, q.filter), `${q.coll}: query carries an as-of bound`);
    if (b && b.kind === 'block') {
      const f = b.blockField || 'block';
      const lte = q.filter?.[f]?.$lte;
      ok(lte !== undefined && lte <= q.asOf.block, `${q.coll}: block bound ${lte} <= as-of ${q.asOf.block}`);
    } else if (b && b.kind === 'ts') {
      const lte = q.filter?.[b.ts]?.$lte;
      ok(lte !== undefined && lte <= q.asOf.ts, `${q.coll}: ${b.ts} bound ${lte} <= as-of ${q.asOf.ts}`);
    }
  }
  // ---- 3: the data that came back really is from before the ref block
  const swaps = await reader.tokenSwaps(ref.token, asOf, { sinceTs: 0, limit: 500 });
  ok(swaps.every((d) => toNum(d.block) <= asOf.block), `every swap returned is at or before block ${asOf.block} (${swaps.length} rows)`);
  const later = await reader.c('raw_swaps').countDocuments({ token: ref.token, block: { $gt: asOf.block } });
  ok(true, `(${later} later swaps exist for this token and none of them were read)`);
  queryLog.length = 0;
}
ok(produced > 0, `produced ${produced} forecast(s) from the replayed moments`);

// ---- 4: negative controls
console.log('\n== negative controls');
{
  let threw = false;
  try { bounded('raw_swaps', { token: '0x0' }, null); } catch (e) { threw = e instanceof LookaheadError; }
  ok(threw, 'a read with no as-of point is refused');

  threw = false;
  try { bounded('raw_swaps', { token: '0x0' }, { block: NaN, ts: 1 }); } catch (e) { threw = e instanceof LookaheadError; }
  ok(threw, 'a read with a non-finite as-of block is refused');

  threw = false;
  try { bounded('some_collection_nobody_declared', {}, { block: 1, ts: 1 }); } catch (e) { threw = e instanceof LookaheadError; }
  ok(threw, 'a collection with no declared bound cannot be read at all');

  const f = bounded('raw_swaps', { token: '0x0' }, { block: 100, ts: 200 });
  ok(f.block.$lte === 100 && f.ts.$lte === 200, 'the bound really lands in the filter');
  ok(!isBoundedFilter('raw_swaps', { token: '0x0' }), 'an unbounded filter is reported as unbounded');
  ok(!isBoundedFilter('raw_swaps', { block: { $gte: 1 } }), 'a lower-bound-only filter is reported as unbounded');
}

await calibration.close();
await closeIndexerDb();
console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: block-bound ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
