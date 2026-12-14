#!/usr/bin/env node
/**
 * C1.4 — backtest. Replays real pre-gate moments from `token_outcomes` and scores the engine
 * against the outcome that actually happened.
 *
 * No future data: every query is bounded by `block <= ref_block` (and the matching ts), and
 * the population fits are re-bounded per time bucket to the EARLIEST ref in the bucket, so no
 * fit can see past the forecast it feeds. test/block-bound.test.js proves this over a run.
 *
 *   node tools/backtest.js --days 7 --n 300 --md status-fragment.md
 */
import fs from 'node:fs';
import { IndexerReader, queryLog, isBoundedFilter } from '../src/source/indexer.js';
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
import { fitIsotonic, fitPlatt, applyMap } from '../src/calib-fit.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const days = Number(arg('days', 7));
const want = Number(arg('n', 250));
const mdOut = arg('md', null);
const bucketS = Number(arg('bucket', 3600));

const reader = await IndexerReader.open();
const derived = new DerivedSource(reader);
await derived.refresh(true);
if (!derived.available.token_outcomes) {
  console.log('token_outcomes is not available yet — no backtest is possible, and none is invented.');
  await closeIndexerDb(); process.exit(2);
}
const tip = await reader.tip();
const fromTs = tip.ts - days * 86400;
const refs = await reader.c(CONFIG.COLL.token_outcomes)
  .find({ ref_kind: 'pregate', priced: true, ref_ts: { $gte: fromTs, $lte: tip.ts - CONFIG.HORIZON_S } })
  .sort({ ref_block: -1 }).limit(want * 3).toArray();
console.log(`pre-gate moments available in the last ${days}d: ${refs.length} (using up to ${want})`);

// spread the sample evenly over the window instead of taking only the newest
const step = Math.max(1, Math.floor(refs.length / want));
const sample = refs.filter((_, i) => i % step === 0).slice(0, want);
sample.sort((a, b) => toNum(a.ref_block) - toNum(b.ref_block));

const calibration = new Calibration();
await calibration.refresh();
const population = new Population(reader);
const depthPop = new DepthPopulation();

const model = V2Model.load();
const rows = [];
let bucket = -1;
let skipped = { no_price: 0, no_depth: 0, error: 0 };

for (const ref of sample) {
  const asOf = { block: toNum(ref.ref_block), ts: toNum(ref.ref_ts) };
  const b = Math.floor(asOf.ts / bucketS);
  if (b !== bucket) {
    bucket = b;
    // bound every population fit to the START of the bucket → strictly before every ref in it
    population.setAsOf({ block: asOf.block, ts: asOf.ts });
    await population.walletDefaults(true);
    await population.flowDefaults(asOf.block, 10, true);
    await population.deployPriors(true);
    for (const d of await population.depthSamples(asOf.block)) depthPop.add(d);
  }
  try {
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
    if (out.blocked) { skipped[/depth/.test(out.blocked) ? 'no_depth' : 'no_price']++; continue; }
    rows.push({
      token: ref.token, block: asOf.block, ts: asOf.ts,
      p: out.message.p_target, naive: out.message.naive,
      y: ref.outcome === 'T' ? 1 : 0, outcome: ref.outcome, ms: out.timing.total_ms,
    });
  } catch (e) { skipped.error++; if (skipped.error < 3) console.error('  ', ref.token, e.message); }
}

const unbounded = queryLog.filter((q) => !isBoundedFilter(q.coll, q.filter));
const overshoot = queryLog.filter((q) => q.asOf && q.filter?.block?.$lte > q.asOf.block);

const n = rows.length;
if (!n) { console.log('no scored forecasts', JSON.stringify(skipped)); await closeIndexerDb(); process.exit(3); }
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const brier = (ps) => mean(rows.map((r, i) => (ps[i] - r.y) ** 2));
const base = mean(rows.map((r) => r.y));
const bEngine = brier(rows.map((r) => r.p));
const bNaive = brier(rows.map((r) => r.naive));
const bBase = brier(rows.map(() => base));
const skill = (b) => 1 - b / bBase;

// reliability
const BINS = [[0, 0.1], [0.1, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 0.9], [0.9, 1.01]];
const rel = BINS.map(([lo, hi]) => {
  const inBin = rows.filter((r) => r.p >= lo && r.p < hi);
  return { lo, hi, n: inBin.length, mean_p: inBin.length ? +mean(inBin.map((r) => r.p)).toFixed(3) : null, hit: inBin.length ? +mean(inBin.map((r) => r.y)).toFixed(3) : null };
});

const summary = {
  scored: n, skipped, base_rate: +base.toFixed(4),
  brier_engine: +bEngine.toFixed(4), brier_naive: +bNaive.toFixed(4), brier_baserate: +bBase.toFixed(4),
  skill_engine: +skill(bEngine).toFixed(4), skill_naive: +skill(bNaive).toFixed(4),
  auc: +auc(rows).toFixed(4), auc_naive: +auc(rows.map((r) => ({ p: r.naive, y: r.y }))).toFixed(4),
  cpu_p50_ms: +median(rows.map((r) => r.ms)).toFixed(1), cpu_p90_ms: +quantile(rows.map((r) => r.ms), 0.9).toFixed(1),
  queries: queryLog.length, unbounded_queries: unbounded.length, queries_past_ref_block: overshoot.length,
  calibration: calibration.source,
};
console.log('\n' + JSON.stringify(summary, null, 2));
console.table(rel);

/* ------------------------------------------------------------------------------
 * HELD-OUT CALIBRATION TEST
 *
 * Question: does calibrating the engine's probability make it beat the naive baseline on
 * forecasts the map has never seen?
 *
 * Declared BEFORE looking at any result, and not changed afterwards:
 *   PRIMARY = chronological split (fit on the earlier half, score the later half) with an
 *   isotonic map. Chronological because that is the only split a live system could actually
 *   do — a map is always fitted on the past. Isotonic because it is parameter-free and it
 *   produces exactly the piecewise-linear knots CONTRACT §2b defines.
 * Everything else below is a labelled VARIANT, reported whether it helps or hurts.
 *
 * The base rate used as the reference is taken from the FIT half only, so nothing the score
 * half contains leaks into any of the three numbers.
 * ---------------------------------------------------------------------------- */
const splits = {
  chronological: (() => {
    const r = [...rows].sort((a, b) => a.block - b.block);
    const h = Math.floor(r.length / 2);
    return { fit: r.slice(0, h), score: r.slice(h) };
  })(),
  random: (() => {
    // deterministic shuffle, so this variant is reproducible and cannot be re-rolled
    const r = [...rows];
    let seed = 20260922;
    const nextU = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    for (let i = r.length - 1; i > 0; i--) { const j = Math.floor(nextU() * (i + 1)); [r[i], r[j]] = [r[j], r[i]]; }
    const h = Math.floor(r.length / 2);
    return { fit: r.slice(0, h), score: r.slice(h) };
  })(),
};
const families = { isotonic: fitIsotonic, platt: fitPlatt };

const held = [];
for (const [splitName, sp] of Object.entries(splits)) {
  const baseFit = mean(sp.fit.map((r) => r.y));
  for (const [famName, fitFn] of Object.entries(families)) {
    const mapEngine = fitFn(sp.fit.map((r) => ({ p: r.p, y: r.y })));
    const mapNaive = fitFn(sp.fit.map((r) => ({ p: r.naive, y: r.y })));
    const bs = (ps) => mean(sp.score.map((r, i) => (ps[i] - r.y) ** 2));
    held.push({
      split: splitName, family: famName,
      n_fit: sp.fit.length, n_score: sp.score.length,
      base_rate_fit: +baseFit.toFixed(4), base_rate_score: +mean(sp.score.map((r) => r.y)).toFixed(4),
      brier_engine_calibrated: +bs(sp.score.map((r) => applyMap(mapEngine, r.p))).toFixed(4),
      brier_engine_raw: +bs(sp.score.map((r) => r.p)).toFixed(4),
      brier_naive_raw: +bs(sp.score.map((r) => r.naive)).toFixed(4),
      brier_naive_calibrated: +bs(sp.score.map((r) => applyMap(mapNaive, r.naive))).toFixed(4),
      brier_baserate_from_fit_half: +bs(sp.score.map(() => baseFit)).toFixed(4),
      auc_engine: +auc(sp.score.map((r) => ({ p: r.p, y: r.y }))).toFixed(4),
      knots: mapEngine ? mapEngine.knots : null,
      // what the map actually does to the ranking: how many distinct values it can output,
      // and the spread between the lowest and highest calibrated probability on the score half
      out_distinct: mapEngine ? new Set(sp.score.map((r) => +applyMap(mapEngine, r.p).toFixed(4))).size : null,
      out_lo: mapEngine ? +Math.min(...sp.score.map((r) => applyMap(mapEngine, r.p))).toFixed(4) : null,
      out_hi: mapEngine ? +Math.max(...sp.score.map((r) => applyMap(mapEngine, r.p))).toFixed(4) : null,
      primary: splitName === 'chronological' && famName === 'isotonic',
    });
  }
}
console.log('\n--- HELD-OUT CALIBRATION TEST (map fitted on one half, scored on the other) ---');
console.table(held.map((h) => ({
  split: h.split, family: h.family, primary: h.primary ? 'PRIMARY' : 'variant',
  n_fit: h.n_fit, n_score: h.n_score,
  engine_cal: h.brier_engine_calibrated, engine_raw: h.brier_engine_raw,
  naive_raw: h.brier_naive_raw, naive_cal: h.brier_naive_calibrated,
  base_rate: h.brier_baserate_from_fit_half,
  out_range: `${h.out_lo}..${h.out_hi}`, out_distinct: h.out_distinct,
})));
const P = held.find((h) => h.primary);
// The comparison the owner asked for, and the two that stop it being read as a win it is not.
const beatsNaive = P.brier_engine_calibrated < P.brier_naive_raw;
const beatsBase = P.brier_engine_calibrated < P.brier_baserate_from_fit_half - 0.005;
const beatsNaiveCal = P.brier_engine_calibrated < P.brier_naive_calibrated - 0.005;
console.log(`VERDICT (primary, ${P.split}/${P.family}, n_fit=${P.n_fit} n_score=${P.n_score}):`);
console.log(`  calibrated engine ${P.brier_engine_calibrated} vs naive (raw) ${P.brier_naive_raw}  -> ${beatsNaive ? 'BEATS naive' : 'DOES NOT BEAT naive'}`);
console.log(`  calibrated engine ${P.brier_engine_calibrated} vs base rate  ${P.brier_baserate_from_fit_half}  -> ${beatsBase ? 'beats the base rate' : 'NO BETTER than just predicting the base rate'}`);
console.log(`  calibrated engine ${P.brier_engine_calibrated} vs naive calibrated the same way ${P.brier_naive_calibrated} -> ${beatsNaiveCal ? 'beats calibrated naive' : 'NO BETTER than calibrated naive'}`);

if (mdOut) {
  const lines = [];
  lines.push(`### Backtest — ${days} days of real pre-gate moments (${new Date().toISOString().slice(0, 10)})`, '');
  lines.push('| metric | engine | naive | base rate |', '|---|---|---|---|');
  lines.push(`| Brier | **${summary.brier_engine}** | ${summary.brier_naive} | ${summary.brier_baserate} |`);
  lines.push(`| skill vs base rate | ${summary.skill_engine} | ${summary.skill_naive} | 0 |`);
  lines.push(`| AUC | ${summary.auc} | ${summary.auc_naive} | 0.5 |`, '');
  lines.push(`Scored ${n} forecasts, observed target rate ${summary.base_rate}. Calibration map: \`${summary.calibration}\`.`, '');
  lines.push('| p bin | n | mean p | observed hit rate |', '|---|---|---|---|');
  for (const r of rel) lines.push(`| ${r.lo.toFixed(1)}–${r.hi > 1 ? '1.0' : r.hi.toFixed(1)} | ${r.n} | ${r.mean_p ?? '—'} | ${r.hit ?? '—'} |`);
  lines.push('', '#### Held-out calibration test', '',
    'Map fitted on one half of these forecasts, scored on the other half. Primary split and map',
    'family were declared before any result was seen: chronological (fit the earlier half, score',
    'the later half) with an isotonic map. The base-rate column uses the fit half\'s rate only.', '');
  lines.push('| split | map | | n fit | n score | engine calibrated | engine raw | naive raw | naive calibrated | base rate | calibrated output range (distinct values) |',
    '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const h of held) {
    lines.push(`| ${h.split} | ${h.family} | ${h.primary ? '**primary**' : 'variant'} | ${h.n_fit} | ${h.n_score} `
      + `| **${h.brier_engine_calibrated}** | ${h.brier_engine_raw} | ${h.brier_naive_raw} | ${h.brier_naive_calibrated} | ${h.brier_baserate_from_fit_half} | ${h.out_lo}–${h.out_hi} (${h.out_distinct}) |`);
  }
  lines.push('', `**Verdict (primary, ${P.n_fit} fitted / ${P.n_score} held out):**`,
    `- vs naive raw: ${P.brier_engine_calibrated} against ${P.brier_naive_raw} — ${P.brier_engine_calibrated < P.brier_naive_raw ? 'the calibrated engine beats naive' : 'calibration does not rescue it'}.`,
    `- vs the base rate: ${P.brier_engine_calibrated} against ${P.brier_baserate_from_fit_half} — ${P.brier_engine_calibrated < P.brier_baserate_from_fit_half - 0.005 ? 'better than predicting the base rate' : '**no better than just predicting the base rate**'}.`,
    `- vs naive calibrated the same way: ${P.brier_engine_calibrated} against ${P.brier_naive_calibrated} — ${P.brier_engine_calibrated < P.brier_naive_calibrated - 0.005 ? 'better' : '**no better**'}.`);
  lines.push('', `Lookahead check over this run: ${queryLog.length} indexer queries recorded, ${unbounded.length} unbounded, ${overshoot.length} reaching past their ref block.`);
  fs.writeFileSync(mdOut, lines.join('\n') + '\n');
  console.log('wrote', mdOut);
}

function auc(rs) {
  const pos = rs.filter((r) => r.y === 1).map((r) => r.p);
  const neg = rs.filter((r) => r.y === 0).map((r) => r.p);
  if (!pos.length || !neg.length) return 0.5;
  let c = 0;
  for (const a of pos) for (const b of neg) c += a > b ? 1 : a === b ? 0.5 : 0;
  return c / (pos.length * neg.length);
}
function median(a) { const x = [...a].sort((p, q) => p - q); return x[x.length >> 1]; }
function quantile(a, p) { const x = [...a].sort((q, r) => q - r); return x[Math.min(x.length - 1, Math.floor(p * x.length))]; }

await calibration.close();
await closeIndexerDb();
process.exit(0);
