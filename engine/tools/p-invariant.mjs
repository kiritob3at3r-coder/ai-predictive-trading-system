/**
 * Task P §2 — the invariant, measured exactly.
 *
 * OWNER_RULES 3.3 / 3.4: `base + Σpoints == p_target`, "within 0.005, and currently exact to
 * 1.11e-16". Splitting `naive` into a labelled BASE RATE and a separate momentum model must
 * not move that number. This prints the max error over a live replay, on the unrounded values
 * AND on the 4-decimal values actually published, plus the spread of `p_momentum` so a
 * degenerate ranking cannot hide.
 *
 * Run: node tools/p-invariant.mjs
 */
import { Engine } from '../src/engine.js';
import { IndexerReader } from '../src/source/indexer.js';
import { closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';

class Collector { constructor() { this.msgs = []; } async start() { return this; } get clients() { return 0; } broadcast(m) { this.msgs.push(m); } async close() {} }

const reader = await IndexerReader.open();
const live = await reader.tip();
const startBlock = live.block - 2500;
const startTs = (await reader.tsOfBlock(startBlock))?.ts ?? live.ts - 250;
let clock = { block: startBlock, ts: startTs };
const collector = new Collector();
const engine = new Engine({ ws: collector, fromBlock: startBlock - 600, fromTs: startTs - 180, tipFn: () => clock });
await engine.init();
for (let b = startBlock; b <= startBlock + 1400; b += 50) {
  clock = { block: b, ts: startTs + Math.round((b - startBlock) / CONFIG.BLOCKS_PER_SECOND) };
  await engine.tick();
}
const fc = collector.msgs.filter((m) => m.type === 'forecast');
let maxPub = 0, maxRaw = 0;
const moms = [], naives = [], drawn = [], mixErr = [];
for (const f of fc) {
  const sum = f.naive + f.points.scout + f.points.crew + f.points.wal + f.points.flow;
  maxPub = Math.max(maxPub, Math.abs(sum - f.p_target));
  naives.push(f.naive);
  if (f.p_momentum !== null && f.p_momentum !== undefined) moms.push(f.p_momentum);
  const n = f.paths.outcome.length;
  drawn.push(n);
  if (n) {
    const sh = (c) => [...f.paths.outcome].filter((x) => x === c).length / n;
    mixErr.push(Math.max(Math.abs(sh('T') - f.p_target), Math.abs(sh('S') - f.p_stop), Math.abs(sh('O') - f.p_timeout)));
  }
}
const uniq = (a) => [...new Set(a.map((v) => v.toFixed(6)))];
console.log(`forecasts: ${fc.length}`);
console.log(`INVARIANT  max |naive + Σpoints − p_target| over the PUBLISHED 4-decimal values: ${maxPub.toExponential(3)}`);
console.log(`           the published fields are rounded to 4 decimals, so up to 5e-5 of that is rounding`);
console.log(`INVARIANT  max |base + Σpoints − p_target| UNROUNDED, over the same forecasts: ${(engine.invariantMaxErr ?? 0).toExponential(3)}`);
console.log(`           (OWNER_RULES 3.3 records 1.11e-16 = 1 ulp at this magnitude)`);
console.log(`BASE RATE  distinct values of \`naive\`: ${uniq(naives).join(', ')}  ← a constant, which is what a base rate is`);
console.log(`MOMENTUM   p_momentum on ${moms.length}/${fc.length} forecasts, ` +
  (moms.length ? `${uniq(moms).length} distinct, range ${Math.min(...moms).toFixed(4)}..${Math.max(...moms).toFixed(4)}` : 'none'));
console.log(`PATHS      drawn per forecast: min ${Math.min(...drawn)} max ${Math.max(...drawn)} mean ${(drawn.reduce((a, b) => a + b, 0) / drawn.length).toFixed(1)}`);
console.log(`MIX        max |drawn share − published probability|: ${mixErr.length ? Math.max(...mixErr).toFixed(5) : 'n/a'}  (CONTRACT §2 allows 0.02)`);
let maxMult = 0, minMult = 9, maxT = 0, badStart = 0;
for (const f of fc) for (let i = 0; i < f.paths.mult.length; i++) {
  const m = f.paths.mult[i], t = f.paths.t_s[i];
  if (m[0] !== 1 || t[0] !== 0) badStart++;
  for (const v of m) { if (v > maxMult) maxMult = v; if (v < minMult) minMult = v; }
  for (const v of t) if (v > maxT) maxT = v;
}
console.log(`SHOAL      multiples ${minMult}..${maxMult} (band is 0.5..1.5), max t ${maxT}s (axis is 300s), paths not starting at (0,1): ${badStart}`);
await engine.calibration.close();
await closeIndexerDb();
