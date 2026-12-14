#!/usr/bin/env node
/**
 * CONTRACT v1 §2 schema test. Every message the engine can emit is validated field by field,
 * against messages produced from REAL indexer data (a short replay), not hand-written examples.
 *
 * Run:  node test/contract-schema.test.js
 */
import { Engine } from '../src/engine.js';
import { IndexerReader } from '../src/source/indexer.js';
import { closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } return c; };

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const numOrNull = (v) => v === null || num(v);
const str = (v) => typeof v === 'string' && v.length > 0;
const strOrNull = (v) => v === null || typeof v === 'string';
const oneOf = (...opts) => (v) => opts.includes(v);
const arrOf = (f) => (v) => Array.isArray(v) && v.every(f);

const SCHEMA = {
  token: {
    token: str, sym: strOrNull, name: strOrNull, status: oneOf('watch', 'dropped'),
    block: numOrNull, ts: numOrNull, mcap_usd: numOrNull, holders: numOrNull, age_s: numOrNull,
    dev_share: numOrNull, crew_exits: num, deployer: strOrNull, creation_kind: strOrNull,
    /* TASK AM / OWNER_RULES 3.19 — CONTRACT REQUEST PENDING (status/AM-lift.md "Contract
     * requests"). The token's launch second, sent rather than reconstructed. `age_s` is the age
     * at the token's last TRADE and `ts` is the second the row is as of; subtracting them for the
     * deploy second is only right when the two refer to the same instant, and on every gate
     * broadcast they did not. Additive; null when the launch second is unknown, and unknown
     * must never read as "now". */
    deploy_ts: numOrNull,
    /* TASK AG / OWNER_RULES 5.6 — the token's fate, additive and OMITTED when there is none.
     * Absent is the normal case and means "no fate row this engine may act on", which is alive
     * by absence, not a fate of `null`. When present it carries the state and the transaction
     * the finding was made on, because a label with no evidence is an assertion (3.21). */
    fate: (v) => v === undefined || (v !== null && typeof v === 'object'
      && str(v.state) && numOrNull(v.block) && numOrNull(v.ts)
      && strOrNull(v.tx) && strOrNull(v.set)),
  },
  trade: {
    token: str, sym: strOrNull, block: numOrNull, ts: numOrNull,
    side: oneOf('buy', 'sell'), usd: numOrNull, wallet: strOrNull,
    wallet_class: oneOf('crew', 'tier3', 'fresh', 'flipper', 'unscored'), tx: strOrNull,
    price_usd: numOrNull, mcap_usd: numOrNull,                      // v1.1
  },
  feed: {
    agent: oneOf('scout', 'crew', 'wal', 'flow', 'sim'), token: str, sym: strOrNull,
    ts: numOrNull, block: numOrNull, text: str,
  },
  agent_stats: { agent: oneOf('scout', 'crew', 'wal', 'flow', 'sim'), per_min: (v) => v && typeof v === 'object', ts: num },
  funnel: { launched_1h: num, pregate_1h: num, forecast_1h: num, traded_1h: numOrNull, ts: num },  // traded_1h v1.1
  forecast: {
    id: str, token: str, sym: strOrNull, block: num, ts: num, model_version: str, runs: num,
    p_target: num, p_timeout: num, p_stop: num, p_raw: num, naive: num,
    // TASK P / OWNER_RULES 3.4 — CONTRACT REQUEST PENDING (see status/P-paths-and-naive.md).
    // `naive` is the BASE RATE and stays in the invariant; `p_momentum` is the separate
    // momentum-only model the shadow book ranks on. null when momentum was not measurable.
    p_momentum: numOrNull,
    points: (v) => v && ['scout', 'crew', 'wal', 'flow'].every((k) => num(v[k])),
    /* TASK AU / OWNER_RULES 3.23.6 — CONTRACT REQUEST PENDING (see status/AU-serve-time-grading.md).
     * The agent LAYERS this artifact declares no feature for. A layer that owns no feature repeats
     * the previous cumulative probability exactly, so its `points` entry comes out as an
     * arithmetic zero — and "+0.0" on the page states that the evidence was weighed and came to
     * nothing, which is not what happened. VERIFIED: v2.2 declares 11 features and none is crew.
     * Additive; an array of layer ids, EMPTY when the model uses every layer. Absent (an older
     * producer) means UNKNOWN and must render as no claim either way (6.7a). */
    points_unused: (v) => v === undefined || (Array.isArray(v) && v.every((k) => ['scout', 'crew', 'wal', 'flow'].includes(k))),
    evidence: (v) => v && ['scout', 'crew', 'wal', 'flow'].every((k) => v[k] && str(v[k].line) && str(v[k].src)),
    ref_price_usd: numOrNull, mcap_usd: numOrNull,
    // v1.1: never null, never invented — an empty array when the simulation drew no arrivals
    expected_arrivals: (v) => Array.isArray(v) && v.every((a) => str(a.wallet) && num(a.eta_s) && num(a.prob) && a.prob >= 0 && a.prob <= 1),
    // TASK P / OWNER_RULES 4.1 — CONTRACT REQUEST PENDING: `paths.t_s`, one array of seconds
    // per path, because a real path's points are its own trade times and a shared 15 s grid
    // cannot place either the start or the ±50 % touch where they actually happened.
    paths: (v) => v && arrOf(num)(v.dt_s) && Array.isArray(v.mult) && typeof v.outcome === 'string'
      && (v.t_s === undefined || (Array.isArray(v.t_s) && v.t_s.length === v.mult.length)),
    // v1.2: a boolean when the token's age is known, and ABSENT when it is not — absent means
    // unknown and must render as no label, so an optional field is the correct shape here.
    outside_training_range: (v) => v === undefined || typeof v === 'boolean',
    /* TASK AM / OWNER_RULES 3.17.5 — CONTRACT REQUEST PENDING (see status/AM-lift.md
     * "Contract requests"). `block`/`ts` are the moment the forecast is ABOUT; these two say
     * when it EXISTED, so task N's replay can charge the trader the production delay instead of
     * acting at a moment nobody could have acted at. Additive, and NULL MEANS UNKNOWN
     * (OWNER_RULES 6.7a): a producer that does not go through the LP fold gate has no wait to
     * report, and an unknown delay must never be recorded as no delay. */
    lp_fold_wait_ms: (v) => v === null || (num(v) && v >= 0),
    available_ts: (v) => v === null || num(v),
  },
};

class Collector { constructor() { this.msgs = []; } async start() { return this; } get clients() { return 0; } broadcast(m) { this.msgs.push(m); } async close() {} }

const reader = await IndexerReader.open();
const live = await reader.tip();
const startBlock = live.block - 2500;
const startTs = (await reader.tsOfBlock(startBlock))?.ts ?? live.ts - 250;
let clock = { block: startBlock, ts: startTs };
const collector = new Collector();
const engine = new Engine({ ws: collector, fromBlock: startBlock - 600, fromTs: startTs - 180, tipFn: () => clock });
await engine.init();
for (let b = startBlock; b <= startBlock + 900; b += 50) {
  clock = { block: b, ts: startTs + Math.round((b - startBlock) / CONFIG.BLOCKS_PER_SECOND) };
  await engine.tick();
}
engine.emitAgentStats();
engine.emitFunnel();

const seen = {};
for (const m of collector.msgs) seen[m.type] = (seen[m.type] || 0) + 1;
console.log('messages produced from live data:', JSON.stringify(seen));

for (const t of Object.keys(SCHEMA)) ok(seen[t] > 0, `produced at least one \`${t}\` message`);

for (const m of collector.msgs.filter((x) => x.type === 'token' && x.dev_share !== null)) {
  ok(m.dev_share >= 0 && m.dev_share <= 1, `token.dev_share is a fraction in 0..1 (${m.dev_share})`);
}

for (const m of collector.msgs) {
  const spec = SCHEMA[m.type];
  if (!ok(spec, `message type \`${m.type}\` is in CONTRACT §2`)) continue;
  ok(m.v === 1, `${m.type}.v === 1`);
  for (const [field, test] of Object.entries(spec)) {
    if (!test(m[field])) { ok(false, `${m.type}.${field} invalid: ${JSON.stringify(m[field])?.slice(0, 80)}`); }
  }
  ok(!Object.keys(m).some((k) => k !== 'type' && k !== 'v' && k !== 'points' && !(k in spec)),
    `${m.type} carries no field outside the contract (${Object.keys(m).filter((k) => k !== 'type' && k !== 'v' && k !== 'points' && !(k in spec)).join(',')})`);
}

// forecast-specific invariants from CONTRACT §2
for (const f of collector.msgs.filter((m) => m.type === 'forecast')) {
  const sum = f.naive + f.points.scout + f.points.crew + f.points.wal + f.points.flow;
  ok(Math.abs(sum - f.p_target) <= 0.005, `naive + sum(points) === p_target within 0.005 (${sum} vs ${f.p_target})`);
  ok(Math.abs(f.p_target + f.p_timeout + f.p_stop - 1) <= 0.005, 'p_target + p_timeout + p_stop === 1');
  ok(f.paths.mult.length <= 220, `at most 220 paths (${f.paths.mult.length})`);
  ok(f.paths.mult.length === f.paths.outcome.length, 'one outcome letter per sampled path');
  // TASK P — the five Shoal drawing rules (OWNER_RULES 4.2), checked on the DATA the engine
  // actually published, from live indexer rows. Rules 1, 2 and 3 are data rules.
  const T = f.paths.t_s;
  ok(Array.isArray(T) && T.length === f.paths.mult.length, 'every path carries its own trade times (paths.t_s)');
  if (Array.isArray(T)) {
    ok(f.paths.mult.every((p, i) => Array.isArray(T[i]) && T[i].length === p.length && p.length >= 2),
      'each path has >= 2 points and one time per multiple');
    ok(f.paths.mult.every((p) => p[0] === 1) && T.every((r) => r[0] === 0),
      'RULE 1: every path starts at exactly the reference price at t = 0');
    ok(f.paths.mult.every((p) => p.every((v) => v >= 0.5 && v <= 1.5)),
      'RULE 2: no multiple is outside [0.5, 1.5] — the path is truncated in the DATA');
    ok(f.paths.mult.every((p, i) => { const e = p[p.length - 1];
      return (e === 1.5 || e === 0.5) ? (f.paths.outcome[i] !== 'O') : (T[i][T[i].length - 1] === 300); }),
      'RULE 2/3: a path either ends ON a line, or runs to exactly 300 s');
    ok(T.every((r) => r.every((v) => v >= 0 && v <= 300)) && T.every((r) => r.every((v, j) => j === 0 || v >= r[j - 1])),
      'RULE 3: times span 0..300 s and never go backwards');
    // (Padding is checked where it can be: two DIFFERENT past tokens legitimately share the
    //  path [[0,1],[300,1]] when neither traded, so identical shapes are not evidence of a
    //  repeat. `test/history.test.js` proves no past token is drawn twice, by index.)
  }
  ok(f.expected_arrivals.length <= CONFIG.MAX_EXPECTED_ARRIVALS, `expected_arrivals is capped at ${CONFIG.MAX_EXPECTED_ARRIVALS}`);
  ok(f.runs === CONFIG.RUNS_FINAL, `runs === ${CONFIG.RUNS_FINAL}`);
  const n = f.paths.outcome.length;
  if (n > 0) {
    const share = (c) => [...f.paths.outcome].filter((x) => x === c).length / n;
    ok(Math.abs(share('T') - f.p_target) <= 0.02, `sampled T share matches p_target within 0.02 (${share('T').toFixed(3)} vs ${f.p_target})`);
    ok(Math.abs(share('S') - f.p_stop) <= 0.02, `sampled S share matches p_stop within 0.02 (${share('S').toFixed(3)} vs ${f.p_stop})`);
    ok(Math.abs(share('O') - f.p_timeout) <= 0.02, `sampled O share matches p_timeout within 0.02 (${share('O').toFixed(3)} vs ${f.p_timeout})`);
  }
}

await engine.calibration.close();
await closeIndexerDb();
console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: contract-schema ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
