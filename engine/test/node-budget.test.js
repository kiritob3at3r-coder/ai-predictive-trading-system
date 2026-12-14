/**
 * OWNER_RULES 8.11 — the node rate limit, and its pause.
 *
 * REPORTING_RULES 7: a guard counts only when a test proves it FIRES. The pause is the obligation
 * with teeth — 20 rps and 2 in flight bound our cost, but only the pause gets out of rh-ingest's
 * way — so it is made to fire against a simulated stale reading, and against an UNREADABLE one.
 */
import {
  makeNodeBudget, budgetedRpc, nodeDataAgeReader, NodeBudgetError,
  MAX_RPS, MAX_IN_FLIGHT, PAUSE_ABOVE_AGE_S,
} from '../src/model/nodebudget.js';

let checks = 0, failures = 0, guards = 0;
const ok = (c, m) => { checks++; if (c) console.log(`  ok    ${m}`); else { failures++; console.log(`  FAIL  ${m}`); } };
const guard = (c, m) => { if (c) guards++; ok(c, c ? `GUARD FIRES: ${m}` : m); };

/** A controllable clock, so rate limits are tested deterministically and not by wall-clock luck. */
function fakeClock() {
  let t = 1_000_000;
  const timers = [];
  return {
    now: () => t,
    sleep: (ms) => new Promise((res) => { timers.push({ at: t + ms, res }); }),
    advance: async (ms) => {
      t += ms;
      const due = timers.filter((x) => x.at <= t);
      for (const d of due) { timers.splice(timers.indexOf(d), 1); d.res(); }
      await new Promise((r) => setImmediate(r));
    },
  };
}

console.log('\n--- A: the three numbers are the rule\'s numbers --------------------------------');
ok(MAX_RPS === 20, `MAX_RPS = ${MAX_RPS} (OWNER_RULES 8.11: "at most 20 requests/second")`);
ok(MAX_IN_FLIGHT === 2, `MAX_IN_FLIGHT = ${MAX_IN_FLIGHT} (8.11: "at most 2 in flight")`);
ok(PAUSE_ABOVE_AGE_S === 10, `PAUSE_ABOVE_AGE_S = ${PAUSE_ABOVE_AGE_S} (8.11: "PAUSE while data_age_s > 10 s")`);

console.log('\n--- B: THE PAUSE FIRES against a stale reading ----------------------------------');
{
  const c = fakeClock();
  let age = 45;                       // the chain is 45 s behind: we must yield
  const paused = [];
  const b = makeNodeBudget({ dataAgeS: async () => age, now: c.now, sleepImpl: c.sleep,
    onPause: (e) => paused.push(e) });
  let done = false;
  const p = b.run(async () => { done = true; return 'sent'; });
  await c.advance(0);
  guard(done === false && paused.length >= 1,
    `B1 a request is HELD while data_age_s = 45 > 10: "${paused[0]?.reason}" — the backfill yields, rh-ingest keeps the node`);
  // it must keep yielding, not yield once and barge through
  await c.advance(1000); await c.advance(1000);
  guard(done === false && paused.length >= 2,
    `B2 it keeps yielding while the lag persists (${paused.length} pauses) — the pause is re-checked before EVERY request, not once per job`);
  age = 2;                             // ingest catches up
  await c.advance(1000);
  await p;
  ok(done === true, 'B3 positive control: once data_age_s falls to 2 s the request goes through');
  const r = b.report();
  ok(r.pauses >= 2 && r.paused_ms >= 2000, `B3 the pause is REPORTED, not silent: ${r.pauses} pauses, ${r.paused_ms} ms yielded`);
}

console.log('\n--- C: FAIL CLOSED — an unreadable freshness reading pauses too -----------------');
{
  const c = fakeClock();
  let broken = true;
  const paused = [];
  const b = makeNodeBudget({ dataAgeS: async () => { if (broken) throw new Error('node refused'); return 1; },
    now: c.now, sleepImpl: c.sleep, onPause: (e) => paused.push(e) });
  let done = false;
  const p = b.run(async () => { done = true; });
  await c.advance(0);
  guard(done === false && /fail-closed/.test(paused[0]?.reason || ''),
    `C1 freshness that cannot be READ is treated as stale and PAUSES: "${paused[0]?.reason}" — "we could not measure it" must never mean "it is fine" (6.17 property 2)`);
  broken = false;
  await c.advance(1000); await p;
  ok(done === true, 'C1 positive control: once the reading works again the request proceeds');
}
{
  const c = fakeClock();
  const paused = [];
  const b = makeNodeBudget({ dataAgeS: async () => null, now: c.now, sleepImpl: c.sleep, onPause: (e) => paused.push(e) });
  let done = false;
  b.run(async () => { done = true; });
  await c.advance(0);
  guard(done === false && paused.length >= 1, 'C2 a null data_age_s (unknown) PAUSES, exactly like a stale one');
}

console.log('\n--- D: the rate and concurrency caps FIRE ---------------------------------------');
{
  const c = fakeClock();
  const b = makeNodeBudget({ dataAgeS: async () => 1, now: c.now, sleepImpl: c.sleep, maxInFlight: 2, maxRps: 20 });
  let running = 0, peak = 0;
  const hold = [];
  const mk = () => b.run(() => new Promise((res) => { running++; peak = Math.max(peak, running); hold.push(() => { running--; res(); }); }));
  const all = Array.from({ length: 10 }, mk);
  // Advance past the 50 ms minimum spacing a few times so the budget is free to fill BOTH slots;
  // nothing is ever released, so whatever it reaches here is its true concurrency ceiling.
  for (let i = 0; i < 10; i++) await c.advance(60);
  guard(peak === 2, `D1 with 10 requests offered and none ever completing, only ${peak} were ever in flight — the cap is 2, and 40-in-flight is what this replaces`);
  // drain: release whatever is in flight, advancing past the spacing so the queue can refill
  for (let i = 0; i < 200 && (hold.length || running); i++) { while (hold.length) hold.shift()(); await c.advance(60); }
  await Promise.all(all).catch(() => {});
}
{
  // The per-second cap. With the minimum spacing in place these go out evenly rather than as one
  // burst of 20 at t=0, which is the point: the cap is on the RATE.
  const c = fakeClock();
  const b = makeNodeBudget({ dataAgeS: async () => 1, now: c.now, sleepImpl: c.sleep, maxInFlight: 100, maxRps: 20 });
  const at = [];
  const all = Array.from({ length: 30 }, () => b.run(async () => { at.push(c.now()); }));
  const t0 = c.now();
  for (let i = 0; i < 100; i++) await c.advance(10);          // exactly 1,000 ms of clock
  const inFirstSecond = at.filter((x) => x - t0 < 1000).length;
  guard(inFirstSecond <= 20,
    `D2 30 requests offered, ${inFirstSecond} went out in the first second — the rest wait (a sliding window, not an average: an average permits the burst)`);
  for (let i = 0; i < 300; i++) await c.advance(10);
  await Promise.all(all);
  ok(at.length === 30, 'D2 positive control: all 30 do eventually go out — this throttles, it never drops');
}

{
  // REGRESSION: the sliding window ALONE permitted 20 at t=0 and 20 more at t=1000 — 40 requests
  // inside 1,001 ms, which measured 22.77 rps live against a cap of 20. The minimum 50 ms gap
  // between starts is what makes the cap true of the RATE and not merely of a counting window.
  const c = fakeClock();
  const b = makeNodeBudget({ dataAgeS: async () => 1, now: c.now, sleepImpl: c.sleep, maxInFlight: 100, maxRps: 20 });
  const starts = [];
  const all = Array.from({ length: 60 }, () => b.run(async () => { starts.push(c.now()); }));
  for (let i = 0; i < 400; i++) await c.advance(10);
  await Promise.all(all);
  let worst = 0;
  for (let i = 0; i < starts.length; i++) {
    const n = starts.filter((x) => x >= starts[i] && x - starts[i] <= 1000).length;
    worst = Math.max(worst, n);
  }
  guard(worst <= 20,
    `D3 worst-case burst over ANY 1,001 ms span is ${worst} requests, not 40 — the window-boundary burst that measured 22.77 rps live is gone`);
  // `n / (last - first)` overstates: n starts span only n-1 gaps. Throughput is (n-1)/span.
  // The binding compliance check is the worst-case sliding window above; this is the average.
  const span = (starts[starts.length - 1] - starts[0]) / 1000;
  const rps = (starts.length - 1) / span;
  ok(rps <= 20.01, `D3 average throughput ${rps.toFixed(2)} rps <= 20 over ${starts.length} requests`);
}

console.log('\n--- E: there is no unbudgeted path ----------------------------------------------');
{
  let threw = null;
  try { budgetedRpc(() => {}, null); } catch (e) { threw = e; }
  guard(threw instanceof NodeBudgetError, `E1 wrapping an rpc WITHOUT a budget throws: "${threw?.message}"`);
  const c = fakeClock();
  const b = makeNodeBudget({ dataAgeS: async () => 1, now: c.now, sleepImpl: c.sleep });
  const rpc = budgetedRpc(async (m) => `ok:${m}`, b);
  const pr = rpc('eth_getTransactionByHash', ['0x0']);
  await c.advance(0);
  ok((await pr) === 'ok:eth_getTransactionByHash', 'E1 positive control: a budgeted rpc still returns the node\'s answer unchanged');
}

console.log('\n--- F: the freshness reader is fail-closed on a malformed block -----------------');
{
  const r = nodeDataAgeReader(async () => null);
  ok((await r()) === null, 'F1 a node that returns no block yields null (unknown) — which section C proves pauses');
  const r2 = nodeDataAgeReader(async () => ({ timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) }));
  const age = await r2();
  ok(age !== null && age >= 0 && age < 5, `F2 positive control: a current head reads as ${age} s old`);
}

console.log(`\nchecks ${checks}  failures ${failures}  guards proven to fire ${guards}`);
process.exit(failures ? 1 : 0);
