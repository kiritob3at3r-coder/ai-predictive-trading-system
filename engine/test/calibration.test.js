#!/usr/bin/env node
/**
 * CONTRACT v1.1 §2b — the calibration map the trader sends on the internal WebSocket.
 * Checks the interpolation, the n<500 rule, the per-version store, malformed-message safety,
 * and that calibrating the CUMULATIVE probabilities keeps `naive + sum(points) == p_target`.
 *
 * Run:  node test/calibration.test.js
 */
import { Calibration, MIN_N_TO_APPLY } from '../src/calibration.js';
import { EngineWs } from '../src/ws/server.js';
import WebSocket from 'ws';

let failures = 0, checks = 0;
const ok = (c, w) => { checks++; if (!c) { failures++; console.error(`  FAIL  ${w}`); } return c; };
const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;

const MAP = { x: [0, 0.25, 0.5, 0.75, 1], y: [0, 0.05, 0.2, 0.45, 0.9] };
const msg = (over = {}) => ({ type: 'calibration', v: 1, version: 'v1.3', fitted_at: 1790000000, n: 1200, map: MAP, ...over });
// Every accept() in this file now names the forecaster the map claims to be for: the map is
// VERSION-LOCKED (OWNER_RULES 3.7) and `accept()` no longer defaults a missing or foreign
// version to "whatever this engine happens to be". The fixtures are stamped v1.3, so the
// pretend forecaster is v1.3 except where the lock itself is under test.
const FORECASTER = 'v1.3';

console.log('== identity until a usable map arrives');
{
  const c = new Calibration();
  ok(c.apply(0.37) === 0.37, 'no map → identity');
  ok(c.describe() === 'identity', 'and it says so');
}

console.log('== a usable map is applied');
{
  const c = new Calibration();
  const r = c.accept(msg(), FORECASTER);
  ok(r.accepted && r.applied, `n=1200 map is applied (${r.reason})`);
  ok(near(c.apply(0.25), 0.05), 'a knot maps to its own value');
  ok(near(c.apply(0.375), 0.125), 'between knots it interpolates linearly');
  ok(near(c.apply(-1), 0), 'below the grid it clamps to the first knot');
  ok(near(c.apply(2), 0.9), 'above the grid it clamps to the last knot');
  ok(/v1\.3/.test(c.describe()) && /1200/.test(c.describe()), `describe() names the map in use: ${c.describe()}`);
  let mono = true, prev = -1;
  for (let p = 0; p <= 1.0001; p += 0.01) { const v = c.apply(p); if (v < prev - 1e-12) mono = false; prev = v; }
  ok(mono, 'the mapping is monotone across [0,1]');
}

console.log(`== a map with n < ${MIN_N_TO_APPLY} is stored but not applied`);
{
  const c = new Calibration();
  const r = c.accept(msg({ n: 499 }), FORECASTER);
  ok(r.accepted && !r.applied, 'accepted but not applied');
  ok(/499/.test(r.reason) && /500/.test(r.reason), `and it says why: ${r.reason}`);
  ok(c.apply(0.25) === 0.25, 'so the engine is still on identity');
  ok(c.byVersion.has('v1.3'), 'the map is still stored for that version');
  ok(c.describe() === 'identity', 'describe() reports identity, not the stored map');
}

console.log('== the last map per version wins');
{
  const c = new Calibration();
  c.accept(msg({ n: 900 }), FORECASTER);
  c.accept(msg({ n: 2500, map: { x: [0, 1], y: [0.5, 0.5] } }), FORECASTER);
  ok(c.byVersion.size === 1 && c.byVersion.get('v1.3').n === 2500, 'the later map for v1.3 replaced the earlier one');
  ok(near(c.apply(0.3), 0.5), 'and it is the one being applied');
  c.accept(msg({ version: 'v1.4', n: 800 }), FORECASTER);
  ok(c.byVersion.size === 2, 'a different version is kept alongside');
}

console.log('== THE VERSION LOCK: a map for another model is stored and NOT applied (OWNER_RULES 3.7, rule 7)');
{
  // This is the live fault, reproduced: the trader stamps its own version string on a map that
  // was fitted on the FORECASTER's raw probabilities, and the engine used to apply it anyway.
  const c = new Calibration();
  const r = c.accept(msg({ version: 'v1.0-trader', n: 4370 }), 'v2');
  ok(r.accepted, 'a foreign map is still accepted (so it can be inspected)');
  ok(!r.applied, `…and NOT applied: ${r.reason}`);
  ok(/v1\.0-trader/.test(r.reason) && /v2/.test(r.reason), 'the reason names both versions');
  ok(c.apply(0.25) === 0.25, 'THE GUARD FIRED: apply() is still the identity, the map changed nothing');
  ok(c.activeVersion === null, 'and no version is in force');
  ok(c.byVersion.get('v1.0-trader').n === 4370, 'the rejected map is stored, so it can be inspected');
  ok(c.describe() === 'identity', 'describe() says identity, not the stored map');

  // A map that does not say which model it is for is UNKNOWN, and unknown is not v2.
  const c2 = new Calibration();
  const r2 = c2.accept({ type: 'calibration', v: 1, n: 4370, map: MAP }, 'v2');
  ok(!r2.applied && c2.apply(0.25) === 0.25, `an UNSTAMPED map is refused too: ${r2.reason}`);

  // The matching map still applies, so the lock is a lock and not an off switch.
  const c3 = new Calibration();
  const r3 = c3.accept(msg({ version: 'v2', n: 4370 }), 'v2');
  ok(r3.applied && near(c3.apply(0.25), 0.05), 'a map stamped v2 IS applied by a v2 forecaster');
  ok(c3.activeVersion === 'v2', 'and activeVersion names it');
}

console.log('== …and the lock test FAILS if the check is removed');
{
  // REPORTING_RULES 7: a guard is worth nothing until a test is shown to notice its absence.
  // `Unlocked` is src/calibration.js's accept() with the version comparison deleted and
  // nothing else changed. The assertion above is re-run against it and MUST fail.
  class Unlocked extends Calibration {
    accept(m, forecasterVersion) {
      const saw = Calibration.prototype.accept.call(this, m, m && m.version);   // <- the check, defeated
      return saw;
    }
  }
  const c = new Unlocked();
  const r = c.accept(msg({ version: 'v1.0-trader', n: 4370 }), 'v2');
  const stillIdentity = c.apply(0.25) === 0.25;
  ok(r.applied && !stillIdentity,
    'MUTANT CHECK: with the version check defeated the foreign map IS applied — so the assertion above can fail');
}

console.log('== malformed maps are refused, never crash');
{
  const c = new Calibration();
  const bad = [
    [msg({ map: null }), 'no map'],
    [msg({ map: { x: [0, 1] } }), 'no y'],
    [msg({ map: { x: [0, 1], y: [0] } }), 'different lengths'],
    [msg({ map: { x: [0], y: [0] } }), 'a single knot'],
    [msg({ map: { x: [0, 0.5, 0.4, 1], y: [0, 0.1, 0.2, 0.3] } }), 'a decreasing x grid'],
    [msg({ map: { x: [0, 'a'], y: [0, 1] } }), 'a non-number in x'],
    [{ type: 'trade' }, 'a message that is not a calibration'],
    [null, 'null'],
  ];
  for (const [m, what] of bad) {
    const r = c.accept(m, FORECASTER);
    ok(!r.accepted, `refused: ${what} (${r.reason})`);
  }
  ok(c.apply(0.42) === 0.42, 'after all that it is still identity');
}

console.log('== calibrating cumulatives keeps the contract invariant');
{
  const c = new Calibration();
  c.accept(msg(), FORECASTER);
  const rawCum = [0.30, 0.34, 0.51, 0.55, 0.62];
  const cal = rawCum.map((p) => c.apply(p));
  const naive = cal[0];
  const points = [];
  for (let i = 0; i < 4; i++) points.push(cal[i + 1] - cal[i]);
  const pTarget = cal[cal.length - 1];
  const sum = naive + points.reduce((a, b) => a + b, 0);
  ok(Math.abs(sum - pTarget) <= 0.005, `naive + sum(points) == p_target (${sum.toFixed(6)} vs ${pTarget.toFixed(6)})`);
  ok(points.some((p) => p !== 0), 'the points are not all zero');
}

console.log('== the map really arrives over the internal WebSocket');
{
  // TASK AR — port 0 asks the KERNEL for a free port, and the port the kernel actually assigned is
  // read back off the listening socket and used to dial it. Nothing here assumes a number, so two
  // copies of this suite running at once cannot collide, and neither can another session's engine.
  // (This test used to hard-code 7899 and failed with EADDRINUSE when someone else held it.)
  const ws = new EngineWs({ port: 0 });
  const cal = new Calibration();
  const seen = [];
  ws.onMessage = (m) => { seen.push(cal.accept(m, 'v1.3')); };
  await ws.start();
  const bound = ws.wss.address().port;
  ok(Number.isInteger(bound) && bound > 1024, `the kernel assigned an ephemeral port (${bound}); no number is written down here`);
  const client = new WebSocket(`ws://127.0.0.1:${bound}`);
  await new Promise((r) => client.on('open', r));
  client.send(JSON.stringify(msg()));
  client.send('{not json');
  await new Promise((r) => setTimeout(r, 250));
  ok(seen.length === 1 && seen[0].applied, 'the calibration message was received and applied');
  ok(near(cal.apply(0.25), 0.05), 'and the map is live in the engine');
  client.close();
  await ws.close();
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: calibration ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
