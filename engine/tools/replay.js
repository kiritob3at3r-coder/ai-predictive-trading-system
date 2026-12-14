#!/usr/bin/env node
/**
 * Replay the engine over a past stretch of the chain, with the clock pinned so that no query
 * can see data from after the simulated "now". Prints the contract messages it produced.
 *
 *   node tools/replay.js --back 900 --span 600 --json out.ndjson
 *     --back N   start N blocks behind the live tip
 *     --span N   replay N blocks
 *     --json F   write every message as one JSON object per line
 */
import fs from 'node:fs';
import { Engine } from '../src/engine.js';
import { IndexerReader } from '../src/source/indexer.js';
import { queryLog, isBoundedFilter } from '../src/source/indexer.js';
import { closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const back = Number(arg('back', 1200));
const span = Number(arg('span', 900));
const jsonOut = arg('json', null);

class Collector {
  constructor() { this.msgs = []; }
  async start() { return this; }
  get clients() { return 0; }
  broadcast(m) { this.msgs.push(m); }
  async close() {}
}

const reader = await IndexerReader.open();
const live = await reader.tip();
const startBlock = live.block - back;
const startTs = (await reader.tsOfBlock(startBlock))?.ts ?? live.ts - back / CONFIG.BLOCKS_PER_SECOND;

let clock = { block: startBlock, ts: startTs };
const collector = new Collector();
const engine = new Engine({
  ws: collector,
  fromBlock: startBlock - 600,
  fromTs: startTs - 180,
  tipFn: () => clock,
});
await engine.init();
console.log(`replay: blocks ${startBlock}..${startBlock + span} (live tip ${live.block}), derived=${JSON.stringify(engine.derived.available)}`);

const STEP = 50;                         // blocks per tick (~5 s of chain)
for (let b = startBlock; b <= startBlock + span; b += STEP) {
  clock = { block: b, ts: startTs + Math.round((b - startBlock) / CONFIG.BLOCKS_PER_SECOND) };
  await engine.tick();
}
engine.emitAgentStats();
engine.emitFunnel();

const byType = {};
for (const m of collector.msgs) byType[m.type] = (byType[m.type] || 0) + 1;
console.log('messages:', JSON.stringify(byType));
console.log('stats:', JSON.stringify(engine.stats), 'watched:', engine.watch.size, 'tracked:', engine.tokens.size);
console.log('cpu per forecast (ms):', JSON.stringify(engine.cpuReport()));

const unbounded = queryLog.filter((q) => !isBoundedFilter(q.coll, q.filter));
console.log('queries recorded:', queryLog.length, 'unbounded:', unbounded.length);

const fcs = collector.msgs.filter((m) => m.type === 'forecast');
if (fcs.length) {
  const med = (a) => { const x = [...a].sort((p, q) => p - q); return x[x.length >> 1]; };
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  console.log('forecast summary:', JSON.stringify({
    n: fcs.length,
    p_target: { mean: +mean(fcs.map((f) => f.p_target)).toFixed(3), median: med(fcs.map((f) => f.p_target)) },
    p_stop: { mean: +mean(fcs.map((f) => f.p_stop)).toFixed(3) },
    p_timeout: { mean: +mean(fcs.map((f) => f.p_timeout)).toFixed(3) },
    naive: { mean: +mean(fcs.map((f) => f.naive)).toFixed(3) },
    points_mean: Object.fromEntries(['scout', 'crew', 'wal', 'flow'].map((k) => [k, +mean(fcs.map((f) => f.points[k])).toFixed(3)])),
    invariant_max_err: +Math.max(...fcs.map((f) => Math.abs(f.naive + f.points.scout + f.points.crew + f.points.wal + f.points.flow - f.p_target))).toFixed(5),
    depth_paths: fcs[0].paths.mult.length,
  }));
}
const fc = fcs[0];
if (fc) {
  console.log('\nexample forecast:');
  console.log(JSON.stringify({ ...fc, paths: { dt_s: fc.paths.dt_s, mult: `[${fc.paths.mult.length} paths]`, outcome: fc.paths.outcome.slice(0, 40) + '…' } }, null, 2));
} else {
  console.log('\nno forecast in this window');
}
if (jsonOut) {
  fs.writeFileSync(jsonOut, collector.msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
  console.log(`wrote ${collector.msgs.length} messages to ${jsonOut}`);
}
await engine.calibration.close();
await closeIndexerDb();
process.exit(0);
