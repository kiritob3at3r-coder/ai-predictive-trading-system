#!/usr/bin/env node
/**
 * Simulation core: reproducibility, common random numbers, the path sample, and the CPU budget.
 * Uses a synthetic spec (no database), so it runs anywhere and is fast.
 *
 * Run:  node test/sim.test.js
 */
import { DrawTable, simulate, stratifiedPaths } from '../src/sim/core.js';
import { forecastSeed, Rng, seedFromString } from '../src/sim/rng.js';
import { fitDepth, PoolState, DepthPopulation } from '../src/sim/pool.js';
import { decayFromAge, PATH_GRID } from '../src/forecast.js';
import { CONFIG } from '../config.js';

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } return c; };

function spec(over = {}) {
  const holders = [];
  for (let i = 0; i < 24; i++) {
    holders.push({ usd: 40 + i * 7, entryPrice: 1e-6 * (1 + i * 0.01), exitMultMedian: 1.1 + i * 0.01,
      exitSigma: 0.35, holdS: 400 + i * 50, holdSigma: 0.6, neverSellP: 0 });
  }
  return {
    p0: 1e-6, depthQ: 5000, depthSigma: 0.3, flowSigma: 0.4,
    horizonS: 300, targetMult: 1.5, stopMult: 0.5,
    holders,
    arrivals: Array.from({ length: 10 }, (_, i) => ({ p: 0.6, lagS: 5 + i * 3, lagSigma: 0.5, usd: 60 })),
    flow: { buysPerS: 0.18, sellsPerS: 0.12, buyUsd: 45, sellUsd: 45, buySigma: 1.1, sellSigma: 1.1, profile: [1, 0.4, 0.31, 0.27, 0.19] },
    dev: { usdAtP0: 500, pDump: 0.05, lagS: 300 },
    ...over,
  };
}

console.log('== reproducibility');
{
  const seed = forecastSeed('0xtoken', 12345, 'v1.3');
  const a = simulate(spec(), new DrawTable(seed, 500, 4096), 500, {});
  const b = simulate(spec(), new DrawTable(seed, 500, 4096), 500, {});
  ok(a.p_target === b.p_target && a.p_stop === b.p_stop && a.p_timeout === b.p_timeout,
    `same (token, block, model_version) → identical result (${a.p_target})`);
  const c = simulate(spec(), new DrawTable(forecastSeed('0xtoken', 12346, 'v1.3'), 500, 4096), 500, {});
  ok(a.p_target !== c.p_target || a.p_stop !== c.p_stop, 'a different block gives a different draw stream');
  ok(seedFromString('a')[0] !== seedFromString('b')[0], 'different strings seed differently');
  const r1 = new Rng('x'), r2 = new Rng('x');
  ok(r1.u() === r2.u() && r1.norm() === r2.norm(), 'the Rng itself is reproducible');
}

console.log('== common random numbers');
{
  // CRN claim: with the same draw stream on both sides, the estimated EFFECT of a change has
  // far less noise than with independent streams. Measured over 20 seeds, not asserted once.
  const base = spec();
  const tweak = spec({ flow: { ...base.flow, buysPerS: base.flow.buysPerS * 1.05 } });
  const crn = [], ind = [];
  for (let i = 0; i < 20; i++) {
    const seed = forecastSeed('0xtoken', 1000 + i, 'v1.3');
    const shared = new DrawTable(seed, 400, 4096);
    crn.push(simulate(tweak, shared, 400, {}).p_target - simulate(base, shared, 400, {}).p_target);
    ind.push(simulate(tweak, new DrawTable(seed + ':a', 400, 4096), 400, {}).p_target
      - simulate(base, new DrawTable(seed + ':b', 400, 4096), 400, {}).p_target);
  }
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) ** 2))); };
  console.log(`   effect of +5% buy flow: common random numbers ${mean(crn).toFixed(4)} +/- ${sd(crn).toFixed(4)}, independent ${mean(ind).toFixed(4)} +/- ${sd(ind).toFixed(4)}`);
  ok(sd(crn) < sd(ind), `common random numbers cut the noise on the effect estimate (sd ${sd(crn).toFixed(4)} < ${sd(ind).toFixed(4)})`);
  ok(mean(crn) > 0, 'more buy flow raises p_target');
}

console.log('== expected arrivals come from the simulation itself');
{
  const seed = forecastSeed('0xtoken', 42, 'v1.3');
  const withWallets = spec({
    arrivals: [
      { wallet: '0xaaaa000000000000000000000000000000000001', p: 0.8, lagS: 20, lagSigma: 0.3, usd: 50 },
      { wallet: '0xbbbb000000000000000000000000000000000002', p: 0.2, lagS: 100, lagSigma: 0.4, usd: 50 },
      { wallet: '0xcccc000000000000000000000000000000000003', p: 0.5, lagS: 1200, lagSigma: 0.2, usd: 50 },
    ],
  });
  const r = simulate(withWallets, new DrawTable(seed, 2000, 4096), 2000, {});
  const byW = Object.fromEntries(r.arrivals.map((a) => [a.wallet, a]));
  ok(r.arrivals.length >= 2, `the run reports its own arrival draws (${r.arrivals.length})`);
  ok(Math.abs(byW['0xaaaa000000000000000000000000000000000001'].prob - 0.8) < 0.03,
    `prob is the share of runs the wallet arrived in (${byW['0xaaaa000000000000000000000000000000000001'].prob.toFixed(3)} vs follow_rate 0.8)`);
  ok(Math.abs(byW['0xbbbb000000000000000000000000000000000002'].prob - 0.2) < 0.03, 'and it tracks a lower follow_rate too');
  ok(Math.abs(byW['0xaaaa000000000000000000000000000000000001'].eta_s - 20) < 4,
    `eta_s is the mean drawn lag (${byW['0xaaaa000000000000000000000000000000000001'].eta_s.toFixed(1)}s vs lag_p50 20s)`);
  ok((byW['0xcccc000000000000000000000000000000000003']?.prob ?? 0) < 0.02,
    'a wallet whose lag lands past the horizon is not reported as arriving');
  const none = simulate(spec({ arrivals: [] }), new DrawTable(seed, 500, 4096), 500, {});
  ok(Array.isArray(none.arrivals) && none.arrivals.length === 0, 'no arrivals drawn → an empty list, not null');
}

console.log('== outcomes and paths');
{
  const seed = forecastSeed('0xtoken', 1, 'v1.3');
  const r = simulate(spec(), new DrawTable(seed, CONFIG.RUNS_FINAL, 4096), CONFIG.RUNS_FINAL,
    { collectPaths: CONFIG.PATHS_SAMPLED, pathGrid: PATH_GRID });
  ok(Math.abs(r.p_target + r.p_stop + r.p_timeout - 1) < 1e-9, 'the three probabilities sum to 1');
  const p = stratifiedPaths(r, CONFIG.PATHS_SAMPLED, PATH_GRID);
  ok(p.mult.length <= CONFIG.PATHS_SAMPLED, `at most ${CONFIG.PATHS_SAMPLED} paths (${p.mult.length})`);
  ok(p.mult.length === p.outcome.length, 'one outcome letter per path');
  // OWNER_RULES 4.2.2 / CONTRACT v1.1: a path ENDS at the first touch of the band, ON the line,
  // so a row shorter than dt_s is correct and not a truncation bug. It may never be LONGER.
  ok(p.mult.every((x) => x.length > 0 && x.length <= PATH_GRID.length), 'no path is longer than dt_s');
  ok(p.dt_s[0] === 0 && p.dt_s[p.dt_s.length - 1] === CONFIG.HORIZON_S, `the grid runs 0..${CONFIG.HORIZON_S}s`);
  ok(p.mult.every((x) => x[0] === 1), 'every path starts at 1.0×');
  // TASK S §1c — THE GUARD, and the test that makes it fire. Before the truncation the run's
  // whole post-crossing tail was published at the price the crossing event reached, which on a
  // tilted spec is 1e21x. Every published multiple must now sit inside the band, and a path
  // that resolved early must END exactly on the line it touched.
  const inBand = (v) => v >= CONFIG.STOP_MULT - 1e-9 && v <= CONFIG.TARGET_MULT + 1e-9;
  ok(p.mult.every((x) => x.every(inBand)),
    `every published multiple is inside [${CONFIG.STOP_MULT}, ${CONFIG.TARGET_MULT}] (max ${Math.max(...p.mult.map((x) => Math.max(...x)))})`);
  const early = p.mult.filter((x, i) => p.outcome[i] !== 'O');
  ok(early.length > 0, 'the sample contains paths that resolved early (otherwise the rule is untested)');
  ok(early.every((x, i) => {
    const end = x[x.length - 1];
    return Math.abs(end - CONFIG.TARGET_MULT) < 1e-9 || Math.abs(end - CONFIG.STOP_MULT) < 1e-9;
  }), 'a path that resolved early ends exactly on the line it touched');
  // and the explosion itself, shown refused: a spec tilted the way the bisection tilts one
  // must still publish nothing outside the band.
  {
    const wild = spec();
    const blown = simulate({ ...wild, depthQ: wild.depthQ / 1e6, flow: { ...wild.flow, buyUsd: (wild.flow.buyUsd || 0) * 1e6, buysPerS: (wild.flow.buysPerS || 0) * 1e6 } },
      new DrawTable(seed, 300, 4096), 300, { collectPaths: 100, pathGrid: PATH_GRID });
    const wp = stratifiedPaths(blown, 100, PATH_GRID);
    const max = Math.max(...wp.mult.map((x) => Math.max(...x)));
    ok(max <= CONFIG.TARGET_MULT + 1e-9, `a 1e6x-tilted spec still publishes nothing above ${CONFIG.TARGET_MULT} (max ${max})`);
  }
  const n = p.outcome.length;
  const share = (c) => [...p.outcome].filter((x) => x === c).length / n;
  ok(Math.abs(share('T') - r.p_target) <= 0.02, `sampled T share within 0.02 of p_target (${share('T').toFixed(3)} vs ${r.p_target})`);
  ok(Math.abs(share('S') - r.p_stop) <= 0.02, `sampled S share within 0.02 of p_stop (${share('S').toFixed(3)} vs ${r.p_stop})`);
  ok(Math.abs(share('O') - r.p_timeout) <= 0.02, `sampled O share within 0.02 of p_timeout (${share('O').toFixed(3)} vs ${r.p_timeout})`);
}

console.log('== CPU budget');
{
  const seed = forecastSeed('0xtoken', 7, 'v1.3');
  const times = [];
  for (let i = 0; i < 12; i++) {
    const t0 = process.hrtime.bigint();
    // v2: the five attribution runs are gone — attribution is now the model's cumulative
    // probabilities, not five simulations. Only the path-drawing run is left.
    simulate(spec(), new DrawTable(seed, CONFIG.RUNS_FINAL, 4096), CONFIG.RUNS_FINAL,
      { collectPaths: CONFIG.PATHS_SAMPLED, pathGrid: PATH_GRID });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  const p50 = times[6], p90 = times[10];
  console.log(`   ${CONFIG.RUNS_FINAL} path-drawing runs: p50 ${p50.toFixed(1)} ms, p90 ${p90.toFixed(1)} ms`);
  ok(p50 <= CONFIG.CPU_BUDGET_MS, `median forecast CPU ${p50.toFixed(1)} ms is inside the ${CONFIG.CPU_BUDGET_MS} ms budget`);
}

console.log('== pool math');
{
  const p = new PoolState(1e-6, 5000);
  const before = p.price;
  p.trade(100, 'buy');
  ok(p.price > before, 'a buy raises the price');
  p.trade(100 * (p.Q / (p.Q)), 'sell');
  const p2 = new PoolState(1e-6, 5000);
  p2.trade(250, 'buy');
  const mid = p2.price;
  p2.trade(250 * mid / mid, 'sell');
  ok(p2.price < mid, 'a sell lowers the price');
  ok(p2.hi >= p2.price && p2.lo <= p2.price, 'the high/low water marks bracket the price');

  const swaps = [];
  const sim = new PoolState(1e-6, 8000);
  for (let i = 0; i < 20; i++) {
    const usd = 30 + (i % 5) * 25;
    const side = i % 3 === 2 ? 'sell' : 'buy';
    const px = sim.trade(usd, side);
    swaps.push({ price: px, usd, side });
  }
  const fit = fitDepth(swaps);
  ok(fit.depth_usd !== null, `depth is recovered from a synthetic pool (${Math.round(fit.depth_usd)} vs 8000 true)`);
  ok(fit.depth_usd > 3000 && fit.depth_usd < 24000, 'the recovered depth is within a factor of ~3 of the truth');
  ok(fitDepth([{ price: 1, usd: 1, side: 'buy' }]).depth_usd === null, 'too few swaps → null, not a guess');
  ok(fitDepth([{ price: 1, usd: 1, side: 'buy' }]).source === 'too_few_swaps', 'and it says why');
  const pop = new DepthPopulation();
  ok(pop.median() === null, 'the depth population refuses to answer before it has enough real fits');
  for (let i = 0; i < 25; i++) pop.add(4000 + i * 100);
  ok(pop.median() !== null && pop.sigma() !== null, 'and answers once it does');
}

console.log('== decay re-basing');
{
  const d = [1, 0.4, 0.31, 0.27, 0.19];
  ok(decayFromAge(d, 0)[0] === 1, 'at age 0 the profile starts at 1');
  const old = decayFromAge(d, 180);
  ok(old[0] === 1 && old[1] < 1, 'an older token restarts the profile from where it already is');
  ok(decayFromAge(null, 0) === null, 'no measured profile → null, not a made-up one');
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: sim ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
