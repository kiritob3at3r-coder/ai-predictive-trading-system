'use strict';
/**
 * TASK AP — OWNER_RULES 6.17 AT THE SERVICE BOUNDARY.
 *
 * *"A lagging node must not be able to read as healthy."*
 *
 * `/api/health` returned the literal `true`. It returned it while the chain data behind this
 * service was 2,228 seconds old — that is not a scenario, it is 2026-09-23T23:22Z through
 * 2026-09-24T00:10Z as the engine's own heartbeats recorded it. Nothing that endpoint reported
 * was measured against a clock, because every lag number on this system is a delta between two
 * stages that can be stale together.
 *
 * REPORTING_RULES 7 — this proves the REFUSAL, on the real service, not on a stub:
 *   §1  a fresh reading: `/api/health.ok` is true and `/api/state.chain.stale` is false,
 *       so the guard is proved not to be simply stuck on
 *   §2  GUARD FIRES: the SAME service, one stale `chain_health` later, refuses to say ok and
 *       names why — with nothing else about it changed
 *   §3  and `/api/state.chain` carries the sentence the page prints
 *   §4  GUARD FIRES ON SILENCE: nothing is sent at all, and a cold service is not a healthy one
 *
 * VANTAGE (REPORTING_RULES 4): **on the server**, in-process, against a real `apts-trader`
 * spawned on EPHEMERAL ports against this run's OWN throwaway database. It never touches the live
 * service on 7812, and it kills only the PID it started (OWNER_RULES 8.2).
 */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

// TASK AR — the run's own database name, and the kernel-assigned ports. Required before anything
// that reads APTS_MONGO_DB.
const { TEST_DB, allocPorts, listen0, wsServer0 } = require('./isolation');

const ROOT = path.resolve(__dirname, '..');

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'}   ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(b) }); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function main() {
  // TASK AR — this used to bind 0, close, and hope the port was still free when the server
  // re-bound it. The two listeners below now KEEP the socket the kernel gave them (listen0 /
  // wsServer0), and only the trader's port — which a child process has to bind — is allocated.
  const [apiPort] = await allocPorts(1);

  // ---------------------------------------------------------------- a scripted engine
  // It sends exactly what this test wants it to send, and nothing else. The real engine's
  // message shape is reproduced field for field (engine/src/util/freshness.js).
  const { WebSocketServer } = WebSocket;
  const { wss, port: enginePort } = await wsServer0(WebSocketServer);
  const clients = new Set();
  wss.on('connection', (ws) => { clients.add(ws); ws.on('close', () => clients.delete(ws)); ws.on('message', () => {}); });
  const send = (m) => { const s = JSON.stringify({ v: 1, ...m }); for (const c of clients) if (c.readyState === 1) c.send(s); };

  const outcomeSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const outcomePort = await listen0(outcomeSrv);

  // ---------------------------------------------------------------- the trader under test
  const env = Object.assign({}, process.env, {
    APTS_PORT: String(apiPort),
    APTS_MONGO_DB: TEST_DB,
    APTS_ENGINE_URL: `ws://127.0.0.1:${enginePort}`,
    APTS_OUTCOME_URL: `http://127.0.0.1:${outcomePort}`,
    APTS_TEST_FEE_STANDIN: '1',
  });
  delete env.APTS_TRADING_ENABLED;                      // OWNER_RULES 1.1 — never granted here

  // OWNER_RULES 8.2: the PID is captured HERE, at launch, and only this PID is ever signalled.
  const trader = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const MYPID = trader.pid;
  trader.stdout.on('data', () => {});
  trader.stderr.on('data', (d) => process.stderr.write('  [trader!] ' + d));

  const base = `http://127.0.0.1:${apiPort}`;
  const stop = async () => {
    wss.close(); outcomeSrv.close();
    try { process.kill(MYPID, 'SIGTERM'); } catch (e) { /* already gone */ }
    await sleep(500);
    try { process.kill(MYPID, 'SIGKILL'); } catch (e) { /* already gone */ }
  };

  try {
    // wait for the service to answer at all — NOT for `ok`, which is the thing under test
    for (let i = 0; i < 200; i++) {
      try { await getJson(`${base}/api/health`); break; } catch (e) { await sleep(100); }
      if (i === 199) throw new Error('trader never answered on ' + base);
    }
    // …and for it to have connected to the scripted engine
    for (let i = 0; i < 200 && clients.size === 0; i++) await sleep(100);

    // ────────────────────────────────────────────────────── §4 silence first
    console.log('\n§4  a service that has heard NOTHING about freshness');
    {
      const h = await getJson(`${base}/api/health`);
      ok(h.body.ok === false, 'GUARD FIRES: `ok` is FALSE before any reading has arrived', JSON.stringify(h.body.ok));
      ok(typeof h.body.not_ok_because === 'string' && /has not reported/.test(h.body.not_ok_because),
        'and it NAMES why, so "why is it not ok" is answerable from the response', h.body.not_ok_because);
      ok(h.body.chain && h.body.chain.unknown === true,
        'the chain block says unknown rather than reporting an age it does not have');
    }

    // ────────────────────────────────────────────────────── §1 fresh
    console.log('\n§1  a FRESH reading — the guard must let go, or it is not a guard');
    {
      const t = Math.floor(Date.now() / 1000);
      send({ type: 'chain_health', server_ts: t, block: 71165477, head_ts: t, head_ts_source: 'node',
        data_age_s: 0.7, alert_threshold_s: 30, stale: false, unknown: false, label: null,
        healthy: true, tripped: null, why: null });
      await sleep(400);
      const h = await getJson(`${base}/api/health`);
      ok(h.body.ok === true, '`ok` is true', JSON.stringify(h.body.ok));
      ok(h.body.not_ok_because === null, 'and there is nothing to explain');
      const s = await getJson(`${base}/api/state`);
      ok(s.body.chain && s.body.chain.stale === false, '/api/state.chain.stale is false');
      ok(s.body.chain.label === null, 'and there is no label for the page to print');
      ok(s.body.chain.data_age_s === 0.7, 'the age is carried through unaltered', String(s.body.chain.data_age_s));
    }

    // ────────────────────────────────────────────────────── §2/§3 stale
    console.log('\n§2  the SAME service, one stale reading later');
    {
      const t = Math.floor(Date.now() / 1000);
      send({ type: 'chain_health', server_ts: t, block: 71165477, head_ts: t - 1620, head_ts_source: 'node',
        data_age_s: 1620, alert_threshold_s: 30, stale: true, unknown: false,
        label: 'data 27 min behind', healthy: false, tripped: 'data_age_s',
        why: 'data 27 min behind — the newest ingested block\'s timestamp is 1620s behind the server clock (OWNER_RULES 6.17)' });
      await sleep(400);
      const h = await getJson(`${base}/api/health`);
      ok(h.body.ok === false, 'GUARD FIRES: `ok` is FALSE on a 27-minute-old chain', JSON.stringify(h.body.ok));
      ok(/6\.17/.test(h.body.not_ok_because || ''), 'and it cites the rule it is enforcing', h.body.not_ok_because);
      ok(h.body.engine && h.body.engine.connected === true,
        'while EVERYTHING ELSE about the service is fine — the engine is connected, the process '
        + 'is up. That is the whole point: nothing but freshness could have caught this');

      console.log('\n§3  and the page is given the sentence to print');
      const s = await getJson(`${base}/api/state`);
      ok(s.body.chain.stale === true, '/api/state.chain.stale is true');
      ok(s.body.chain.label === 'data 27 min behind', 'carrying the exact wording', s.body.chain.label);
      ok(s.body.chain.data_age_s === 1620, 'and the age it was computed from', String(s.body.chain.data_age_s));
    }
  } finally {
    await stop();
  }

  console.log(`\n${failures === 0 ? 'FRESHNESS TEST PASSED — the service was observed REFUSING to call a stale chain healthy.' : failures + ' FAILURE(S)'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
