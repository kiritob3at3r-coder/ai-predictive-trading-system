'use strict';
/** Spawns a mock engine + an apts-trader on throwaway ports and a throwaway database. */
const { spawn } = require('child_process');
// (fs is no longer needed: task AR removed the /proc-based port-reclaim path)
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// TASK AR — required FIRST: it pins this run's database name into the environment before
// src/config.js can be required by anything below, and it owns every port this harness hands out.
const { TEST_DB, allocPorts } = require('./isolation');

/**
 * TASK AR — EVERY CHILD THIS FILE STARTS IS REAPED, EVEN ON AN ABNORMAL EXIT.
 *
 * `stop()` kills the pair it returned, but a suite that throws before reaching its `finally` used
 * to leave a `dev/mock-engine.js` orphaned, holding its sockets until the box was tidied by hand
 * (four such orphans were found and killed during this task). With fixed ports that orphan blocked
 * the next run; with ephemeral ports it blocks nothing, but a leak is still a leak.
 *
 * OWNER_RULES 8.2/8.2a: the set holds PIDs CAPTURED AT SPAWN. Nothing is matched by pattern and
 * nothing this file did not start is ever signalled.
 */
const SPAWNED = new Set();
let reaperInstalled = false;
function installReaper() {
  if (reaperInstalled) return;
  reaperInstalled = true;
  const reap = () => { for (const pid of SPAWNED) { try { process.kill(pid, 'SIGKILL'); } catch (e) { /* already gone */ } } };
  process.on('exit', reap);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { reap(); process.exit(1); });
}

function spawnProc(script, env, tag, quiet) {
  // A key given as `null` is REMOVED from the child's environment rather than set to the string
  // "null". Task O needs "the variable is genuinely absent" to be expressible: if the process
  // running the suite happened to have APTS_TRADING_ENABLED set, a plain inherit would hand
  // authority to a child the test believes is unauthorised, and the guard test would pass without
  // the guard ever being reached.
  const merged = Object.assign({}, process.env, env);
  for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
  const p = spawn(process.execPath, [script], {
    cwd: ROOT,
    env: merged,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  p.stdout.on('data', (d) => { if (!quiet) process.stdout.write(`    [${tag}] ${d}`); });
  p.stderr.on('data', (d) => process.stderr.write(`    [${tag}!] ${d}`));
  installReaper();
  SPAWNED.add(p.pid);                                  // captured at launch, never matched later
  p.on('exit', () => SPAWNED.delete(p.pid));
  return p;
}

async function waitFor(fn, timeoutMs = 30000, everyMs = 300) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    try { const r = await fn(); if (r) return r; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error('timed out waiting for condition' + (last ? ': ' + last.message : ''));
}

/**
 * Insert N synthetic graded calls so the boot-time calibration refit produces a map with
 * n >= 500 and the trader leaves observe-only. Used by the suites that need real orders.
 */
async function seedGradedCalls(n) {
  const { MongoClient } = require('mongodb');
  const { config } = require('../src/config');
  const c = new MongoClient(config.apts.url);
  await c.connect();
  const col = c.db(TEST_DB).collection('calls');
  let seed = 99;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const docs = [];
  const now = Date.now() / 1000;
  for (let i = 0; i < n; i++) {
    const praw = 0.3 + rnd() * 0.65;
    const hit = rnd() < Math.pow(praw, 1.6) ? 1 : 0;
    docs.push({
      id: `seed:${i}`, token: '0x' + String(i).padStart(40, '0'), sym: 'SEED', ts: now - (n - i),
      said: Math.min(praw, 0.8), naive: 0.5, p_raw: praw, out: 'passed', variant: 'live',
      graded: true, graded_ts: now - (n - i), hit, would: hit ? 'T' : 'S', priced: true,
      ref_block: 1000 + i, ref_kind: 'decision', model_version: 'v1.0-trader',
      // task AA §2 — real calls now carry the FORECASTER's version beside the trader's, and the
      // calibration refit groups by it. The mock engine's forecasts are stamped `v1.3-mock`, so
      // these fixtures are too; without it the refit would attribute them to no model at all.
      engine_model_version: 'v1.3-mock', seeded: true
    });
  }
  await col.insertMany(docs);
  await c.close();
  return n;
}

/**
 * TASK AR — THERE IS NOTHING LEFT TO RECLAIM.
 *
 * This file used to hard-code 7951/7960/7952 and, when it found one of them busy, kill the owning
 * process if `/proc/<pid>/cwd` and `/proc/<pid>/cmdline` proved it was one of ours. That guard was
 * correct as far as it went, but it is the wrong shape: a test that has to decide whether it may
 * kill something has already lost. Every port is now handed out by the kernel (see
 * `./isolation.js`), so no run can be sitting on the port another run wants, and the only process
 * this harness ever kills is one whose PID it captured itself at spawn (OWNER_RULES 8.2).
 *
 * `pidOnPort` survives for one narrow job: after `stop()` has killed its own children, it waits
 * until the ports those children held are actually free, so the assertion "our children are gone"
 * is observed rather than assumed.
 */

function pidOnPort(port) {
  const { execSync } = require('child_process');
  let out = '';
  try { out = execSync(`ss -ltnp 2>/dev/null | grep ':${port} ' || true`).toString(); } catch (e) { return null; }
  if (!out.trim()) return null;
  const m = out.match(/pid=(\d+)/);
  return { pid: m ? Number(m[1]) : null, line: out.trim() };
}

async function start(opts = {}) {
  const speed = String(opts.speed || 30);
  // TASK AR — the kernel decides, per start(), and the numbers it decided are what the children
  // are told to bind and what this process dials. Nothing is assumed and nothing is shared.
  const [enginePort, outcomePort, apiPort] = await allocPorts(3);
  const PORTS = { engine: enginePort, outcome: outcomePort, api: apiPort };
  if (opts.seedGraded) await seedGradedCalls(opts.seedGraded);
  const engine = spawnProc('dev/mock-engine.js', {
    MOCK_SPEED: speed, MOCK_ENGINE_PORT: String(PORTS.engine), MOCK_OUTCOME_PORT: String(PORTS.outcome),
    MOCK_SEED: '4242'
  }, 'engine', true);

  await waitFor(async () => (await fetch(`http://127.0.0.1:${PORTS.outcome}/health`)).ok);

  // Task O — the trading AUTHORITY switch, `APTS_TRADING_ENABLED`, default false.
  //
  // `opts.tradingEnabled` is how a suite grants authority to the trader it spawns. It is passed
  // ONLY when a test explicitly asks for it: when it is absent the variable is not set at all, so
  // every start through this harness is observe-only unless the test said otherwise. That is what
  // makes the "flag off" and "restart with the flag unset" cases real rather than assumed —
  // nothing in this file, and nothing in src/index.js, can grant authority on its own.
  const traderEnv = {
    APTS_PORT: String(PORTS.api),
    APTS_MONGO_DB: TEST_DB,
    APTS_ENGINE_URL: `ws://127.0.0.1:${PORTS.engine}`,
    APTS_OUTCOME_URL: `http://127.0.0.1:${PORTS.outcome}`,
    // Task N. The mock engine invents tokens at random addresses that exist in no indexer, and
    // OWNER_RULES 6.3 makes a token with no readable or measurable fee UNTRADEABLE — so without
    // this the harness's trader would refuse every entry and no suite could reach the order path
    // at all. It only ever applies to a token with no pool and no swap indexed anywhere; see the
    // mockFee() block in src/trader/fees.js. The pm2 ecosystem file does not set it.
    APTS_TEST_FEE_STANDIN: '1'
  };
  traderEnv.APTS_TRADING_ENABLED = opts.tradingEnabled === undefined ? null : String(opts.tradingEnabled);
  // Task Y: `opts.env` lets a suite state the forecast-DISPLAY switch it needs
  // (APTS_SHOW_FORECASTS). It cannot reach APTS_TRADING_ENABLED, which is set on the line above
  // and only from `opts.tradingEnabled`, so no suite can grant trading authority through here.
  for (const [k, v] of Object.entries(opts.env || {})) {
    if (k === 'APTS_TRADING_ENABLED') throw new Error('trading authority is granted only through opts.tradingEnabled');
    traderEnv[k] = v;
  }
  const trader = spawnProc('src/index.js', traderEnv, 'trader', true);

  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${PORTS.api}/api/health`);
    if (!r.ok) return false;
    const b = await r.json();
    return b.ok && b.engine.connected;
  });

  return {
    base: `http://127.0.0.1:${PORTS.api}`,
    ws: `ws://127.0.0.1:${PORTS.api}/ws`,
    db: TEST_DB,
    ports: PORTS,
    async stop() {
      for (const p of [trader, engine]) { try { p.kill('SIGTERM'); } catch (e) {} }
      await new Promise((r) => setTimeout(r, 600));
      for (const p of [trader, engine]) { try { p.kill('SIGKILL'); } catch (e) {} }
      // wait until the ports are actually released, so the next suite starts clean
      const until = Date.now() + 8000;
      while (Date.now() < until) {
        if (![PORTS.engine, PORTS.outcome, PORTS.api].some((p) => pidOnPort(p))) return;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  };
}

async function dropTestDb() {
  const { MongoClient } = require('mongodb');
  const { config } = require('../src/config');
  const c = new MongoClient(config.apts.url);
  await c.connect();
  await c.db(TEST_DB).dropDatabase();
  await c.close();
}

module.exports = { start, waitFor, TEST_DB, dropTestDb, seedGradedCalls, ROOT };
