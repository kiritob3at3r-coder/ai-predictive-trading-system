'use strict';
/**
 * Measures what ONE browser client receives over the public websocket, with forecast coalescing
 * OFF and ON, under an identical simulated chain (same mock seed, same speed, same duration).
 *
 * The load reproduces what task D reported from the real engine: SIX live tokens, re-forecasting
 * on every trade. The mock's own default (3 tokens, a forecast every 5 s) is far below that and
 * would make coalescing look free, so it is deliberately driven to the engine's real rate.
 *
 *   node dev/measure-relay.js [seconds]
 *
 * Prints bytes/s per client for both cases and the reduction. Starts its own mock engine and
 * trader on spare ports and a throwaway database; touches nothing that is running.
 */
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const SECONDS = Number(process.argv[2] || 30);
const PORTS = { engine: 7931, outcome: 7940, api: 7932 };

function spawnProc(script, env) {
  return spawn(process.execPath, [script], {
    cwd: ROOT, env: Object.assign({}, process.env, env), stdio: ['ignore', 'ignore', 'pipe']
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) { try { if (await fn()) return true; } catch (e) {} await sleep(300); }
  throw new Error('timed out');
}

async function measure(coalesceMs, label) {
  const engine = spawnProc('dev/mock-engine.js', {
    MOCK_SPEED: '1', MOCK_SEED: '20260922',
    MOCK_TOKENS: '6', MOCK_FORECAST_PER_TRADE: '1',
    MOCK_ENGINE_PORT: String(PORTS.engine), MOCK_OUTCOME_PORT: String(PORTS.outcome)
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${PORTS.outcome}/health`)).ok);

  const trader = spawnProc('src/index.js', {
    APTS_PORT: String(PORTS.api), APTS_MONGO_DB: 'apts_measure',
    APTS_ENGINE_URL: `ws://127.0.0.1:${PORTS.engine}`,
    APTS_OUTCOME_URL: `http://127.0.0.1:${PORTS.outcome}`,
    APTS_COALESCE_MS: String(coalesceMs)
  });
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${PORTS.api}/api/health`);
    return r.ok && (await r.json()).engine.connected;
  });
  await sleep(4000);                                    // let the mock chain reach a steady state

  const ws = new WebSocket(`ws://127.0.0.1:${PORTS.api}/ws`);
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

  let bytes = 0, hello = 0;
  const byType = {};
  ws.on('message', (buf) => {
    const n = Buffer.byteLength(buf);
    let t = 'unknown';
    try { t = JSON.parse(buf).type; } catch (e) {}
    if (t === 'hello') { hello = n; return; }           // one-off first-paint payload, not steady state
    bytes += n;
    byType[t] = (byType[t] || 0) + n;
  });

  const t0 = Date.now();
  await sleep(SECONDS * 1000);
  const elapsed = (Date.now() - t0) / 1000;

  const health = await (await fetch(`http://127.0.0.1:${PORTS.api}/api/health`)).json();
  const tokens = (await (await fetch(`http://127.0.0.1:${PORTS.api}/api/state`)).json()).tokens.length;

  ws.close();
  trader.kill('SIGTERM'); engine.kill('SIGTERM');
  await sleep(800);
  trader.kill('SIGKILL'); engine.kill('SIGKILL');
  await sleep(300);

  const perS = bytes / elapsed;
  const fc = health.relay.forecasts;
  console.log(`\n${label}`);
  console.log(`  live tokens              ${tokens}`);
  console.log(`  hello (first paint)      ${(hello / 1024).toFixed(1)} kB  (one-off, excluded below)`);
  console.log(`  steady-state total       ${(bytes / 1024).toFixed(1)} kB over ${elapsed.toFixed(1)} s`);
  console.log(`  BYTES/S PER CLIENT       ${Math.round(perS).toLocaleString('en-US')} B/s  (${(perS / 1024).toFixed(1)} kB/s)`);
  console.log(`  forecast share           ${((byType.forecast || 0) / 1024).toFixed(1)} kB ` +
              `(${Math.round(100 * (byType.forecast || 0) / Math.max(1, bytes))}% of the stream)`);
  console.log(`  forecasts in / out       ${fc.received} received -> ${fc.sent} relayed, ${fc.superseded} superseded`);
  const others = Object.entries(byType).filter(([k]) => k !== 'forecast')
    .sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${(v / 1024).toFixed(1)}kB`).join(', ');
  console.log(`  everything else          ${others}`);
  return { perS, bytes, elapsed, byType, fc, tokens };
}

(async () => {
  console.log(`Relay measurement — one websocket client, ${SECONDS} s per case, same mock seed and speed.`);
  const before = await measure(0, 'BEFORE — coalescing OFF (every forecast relayed)');
  const after = await measure(2000, 'AFTER  — coalescing ON (<=1 forecast per token per 2 s, always the latest)');

  const cut = 100 * (1 - after.perS / before.perS);
  console.log(`\n${'='.repeat(70)}`);
  console.log(`BEFORE  ${Math.round(before.perS).toLocaleString('en-US')} B/s per client  (${(before.perS / 1024).toFixed(1)} kB/s)`);
  console.log(`AFTER   ${Math.round(after.perS).toLocaleString('en-US')} B/s per client  (${(after.perS / 1024).toFixed(1)} kB/s)`);
  console.log(`CUT     ${cut.toFixed(1)}%  ·  forecasts relayed ${before.fc.sent} -> ${after.fc.sent} ` +
              `(${after.fc.superseded} superseded, never queued)`);
  console.log(`${'='.repeat(70)}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
