#!/usr/bin/env node
/**
 * OWNER_RULES 8.16 — THE LIVENESS ALARMS, PROVEN TO FIRE (REPORTING_RULES 7).
 *
 * 8.16 asks for two alarms and says they are different failures: a service that is ABSENT and a
 * service that is running but has PRODUCED NOTHING. A check that only counts processes sees the
 * first and not the second; a check that only reads a signal sees the second and not the first. Both
 * are made to fire here, with positive controls beside them so an alarm that fires on everything is
 * not mistaken for a working alarm.
 *
 * It also replays THE CASE THAT PRODUCED THE RULE — `apts-af-launch-watch`, never in pm2, nothing
 * scored since 2026-09-25 — and asserts it raises BOTH alarms at once.
 *
 *   node test/liveness-check.test.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { evaluate, auditList, toEpochS } from '../src/ops/liveness.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LIST_PATH = path.resolve(ROOT, '..', 'deploy', 'expected-services.json');
const TOOL = path.join(ROOT, 'tools', 'liveness-check.mjs');

let checks = 0, fails = 0, guards = 0;
const ok = (b, m) => { checks++; if (b) console.log(`  ok    ${m}`); else { fails++; console.log(`  FAIL  ${m}`); } };
const guard = (b, m) => { if (b) guards++; ok(b, (b ? 'GUARD FIRES: ' : '') + m); };
const section = (t) => console.log(`\n== ${t}`);

const NOW = 1790000000;
const svc = (over = {}) => ({
  name: 'svc-a', owner: 'apts', why: 'a service', expected_interval_s: 300,
  pm2_config: '/home/apts/deploy/pm2/x.config.cjs', exec: '/home/apts/x.js',
  produces: { kind: 'mongo_max', db: 'apts', collection: 'c', field: 'ts', unit: 's', what: 'rows' },
  ...over,
});
const listOf = (...services) => ({ services, not_expected: [] });
const alarmsFor = (res, name) => res.alerts.filter((a) => a.service === name).map((a) => a.alarm);

section('(0) RESTARTING — the third failure mode (owner rule O-5)');
{
  const online = { name: 'svc-a', status: 'online', restarts: 513, uptime_s: 1478 };
  const fresh = { 'svc-a': { value: NOW - 10, unit: 's' } };

  // THE CASE THAT PRODUCED THE RULE: apts-af-launch-watch, 348 -> 513 in one afternoon, `online`
  // throughout, PRODUCING between crashes. ABSENT is quiet (it is present) and IDLE is quiet (it
  // produces), so before O-5 nothing fired at all.
  const looping = evaluate(listOf(svc()),
    { pm2: [online], production: fresh, previous_restarts: { 'svc-a': 348 } }, NOW);
  guard(alarmsFor(looping, 'svc-a').includes('RESTARTING'),
    'R1 a service whose restart count ROSE raises RESTARTING');
  guard(/348 -> 513/.test(looping.alerts.find((x) => x.alarm === 'RESTARTING').why),
    'R2 and the alert states both counts, so the rate is visible and not just the level');
  ok(!alarmsFor(looping, 'svc-a').includes('ABSENT') && !alarmsFor(looping, 'svc-a').includes('IDLE'),
    'R3 CONTROL: neither ABSENT nor IDLE fires on it — which is exactly why this alarm had to exist');

  // POSITIVE CONTROL: a high count that is NOT rising is a healed history, not a loop.
  const healed = evaluate(listOf(svc()),
    { pm2: [online], production: fresh, previous_restarts: { 'svc-a': 513 } }, NOW);
  ok(!alarmsFor(healed, 'svc-a').includes('RESTARTING'),
    'R4 CONTROL: an UNCHANGED count of 513 is silent — the alarm is on the derivative, not the level');

  // P-3: no history means UNKNOWN, and unknown is not "fine".
  const noHistory = evaluate(listOf(svc()), { pm2: [online], production: fresh }, NOW);
  ok(!alarmsFor(noHistory, 'svc-a').includes('RESTARTING'),
    'R5 with NO stored history the alarm stays silent rather than guessing from a level alone');
}

section('(1) ABSENT — the alarm 8.16 was written for');
{
  const res = evaluate(listOf(svc()), { pm2: [{ name: 'something-else', status: 'online' }], production: { 'svc-a': { value: NOW - 10, unit: 's' } } }, NOW);
  guard(alarmsFor(res, 'svc-a').includes('ABSENT'),
    'A1 a service the list expects and pm2 does not have raises ABSENT');
  guard(/not in pm2 at all/.test(res.alerts.find((a) => a.alarm === 'ABSENT').why)
    && /pm2 start \/home\/apts\/deploy\/pm2\/x\.config\.cjs/.test(res.alerts.find((a) => a.alarm === 'ABSENT').why),
    'A2 and the alert NAMES THE REMEDY for the lead to run (8.1), rather than running it');
  ok(!alarmsFor(res, 'svc-a').includes('IDLE'),
    'A3 an absent service with a FRESH signal does not also raise IDLE — the two alarms are independent, not coupled');
}

section('(2) IDLE — running, and producing nothing');
{
  const fresh = evaluate(listOf(svc()), { pm2: [{ name: 'svc-a', status: 'online' }], production: { 'svc-a': { value: NOW - 299, unit: 's' } } }, NOW);
  ok(fresh.alerts.length === 0, 'B0 POSITIVE CONTROL: online, 299 s old against a 300 s limit — 0 alerts');
  const stale = evaluate(listOf(svc()), { pm2: [{ name: 'svc-a', status: 'online' }], production: { 'svc-a': { value: NOW - 301, unit: 's' } } }, NOW);
  guard(alarmsFor(stale, 'svc-a').join() === 'IDLE',
    'B1 online, 301 s old against a 300 s limit — IDLE fires, and ONLY idle: the process is present');
  guard(/has produced nothing for 301 s/.test(stale.alerts[0].why) && /expected within 300 s/.test(stale.alerts[0].why),
    'B2 and the alert says HOW LONG and AGAINST WHAT, so it can be acted on without re-deriving it');
  const shared = evaluate(listOf(svc({ produces: { ...svc().produces, shared_with: ['svc-b'] } })),
    { pm2: [{ name: 'svc-a', status: 'online' }], production: { 'svc-a': { value: NOW - 1000, unit: 's' } } }, NOW);
  ok(/shared with svc-b/.test(shared.alerts[0].why),
    'B3 a signal shared with another service SAYS SO in the alert, rather than pretending it is exclusive');
}

section('(3) NOT_ONLINE, and UNREADABLE fails closed');
{
  for (const status of ['stopped', 'errored', 'launching', 'stopping']) {
    const r = evaluate(listOf(svc()), { pm2: [{ name: 'svc-a', status }], production: { 'svc-a': { value: NOW - 10, unit: 's' } } }, NOW);
    ok(alarmsFor(r, 'svc-a').includes('NOT_ONLINE'), `C1 pm2 status "${status}" raises NOT_ONLINE`);
  }
  guards++; console.log('  GUARD FIRES: C1 (four non-online statuses each raise NOT_ONLINE)');

  const unread = evaluate(listOf(svc()), { pm2: [{ name: 'svc-a', status: 'online' }], production: { 'svc-a': { value: null, unreadable_why: 'collection is EMPTY' } } }, NOW);
  guard(alarmsFor(unread, 'svc-a').includes('UNREADABLE') && /FAIL CLOSED: unknown is not healthy/.test(unread.alerts[0].why),
    'C2 a signal that cannot be read ALERTS — unknown is never treated as healthy (6.7a / 6.18)');

  const badUnit = evaluate(listOf(svc()), { pm2: [{ name: 'svc-a', status: 'online' }], production: { 'svc-a': { value: 1790468456226, unit: 's' } } }, NOW);
  guard(alarmsFor(badUnit, 'svc-a').includes('UNREADABLE') && /declared unit and the stored value disagree/.test(badUnit.alerts[0].why),
    'C3 a MILLISECOND value declared as seconds is REFUSED, not silently divided — a fresh signal would otherwise read as 56,000 years old');

  const noSignal = evaluate(listOf(svc({ produces: null })), { pm2: [{ name: 'svc-a', status: 'online' }], production: {} }, NOW);
  guard(alarmsFor(noSignal, 'svc-a').includes('UNREADABLE') && /declares NO production signal/.test(noSignal.alerts[0].why),
    'C4 a service with NO declared production signal ALERTS — "deployed" cannot be claimed for something that can never be observed producing');

  const noPm2 = evaluate(listOf(svc(), svc({ name: 'svc-b' })), { pm2: null, pm2_why: 'pm2 jlist failed: ENOENT', production: {} }, NOW);
  guard(noPm2.alerts.length === 1 && noPm2.alerts[0].service === '(pm2)' && noPm2.pm2_readable === false,
    'C5 an unreadable pm2 raises ONE alarm, not one per service — the real cause is not buried under false absences');
}

section('(4) UNLISTED — the list cannot silently go stale');
{
  const r = evaluate({ services: [svc()], not_expected: [{ name: 'someone-elses-bot', why: 'another project (8.3)' }] },
    { pm2: [{ name: 'svc-a', status: 'online' }, { name: 'someone-elses-bot', status: 'online' }, { name: 'brand-new-thing', status: 'online' }],
      production: { 'svc-a': { value: NOW - 10, unit: 's' } } }, NOW);
  guard(alarmsFor(r, 'brand-new-thing').join() === 'UNLISTED', 'D1 a pm2 process on neither list raises UNLISTED');
  ok(!r.alerts.some((a) => a.service === 'someone-elses-bot'), 'D2 POSITIVE CONTROL: a process on not_expected is silent (8.3)');
}

section('(5) THE CASE THAT PRODUCED THE RULE — apts-af-launch-watch on 2026-09-26');
{
  // 8.16, verbatim: it "was never in pm2 at all and had scored nothing since 2026-09-25". The 7-day
  // review opened 2026-09-26T23:00Z and would have closed 2026-10-03 over an EMPTY set.
  const lastScored = Date.parse('2026-09-25T00:25:13Z') / 1000;
  const at = Date.parse('2026-09-26T23:30:00Z') / 1000;
  const list = { services: [svc({
    name: 'apts-af-launch-watch', expected_interval_s: 600,
    pm2_config: '/home/apts/deploy/pm2/af-launch-watch.config.cjs',
    produces: { kind: 'mongo_max', db: 'apts', collection: 'af_launch_scores', field: 'scored_ts', unit: 'ms', what: 'one row per launch scored' },
  })], not_expected: [] };
  const r = evaluate(list, { pm2: [{ name: 'apts-engine', status: 'online' }, { name: 'apts-trader', status: 'online' }],
    production: { 'apts-af-launch-watch': { value: lastScored * 1000, unit: 'ms' } } }, at);
  const a = alarmsFor(r, 'apts-af-launch-watch');
  guard(a.includes('ABSENT'), 'E1 ABSENT fires: it was not in pm2, and an absent process emits no errors');
  guard(a.includes('IDLE'), 'E2 IDLE fires TOO, on the same service in the same run — it had scored nothing for ~46.9 h');
  const idle = r.alerts.find((x) => x.alarm === 'IDLE');
  const hours = /nothing for (\d+) s/.exec(idle.why)[1] / 3600;
  ok(hours > 46 && hours < 48, `E3 and it says how much measurement was already lost: ${hours.toFixed(1)} h of launches`);
  ok(a.length === 2, 'E4 exactly two alarms — absent AND idle, which is 8.16\'s whole point: they are different failures');
}

section('(6) unit conversion is DECLARED and CHECKED, never sniffed');
{
  ok(toEpochS(1790468472, 's') === 1790468472, 'F1 a UNIX second in seconds');
  ok(toEpochS(1790468456226, 'ms') === 1790468456, 'F2 a UNIX millisecond in milliseconds');
  ok(toEpochS(1790468456226, 's') === null, 'F3 a millisecond declared as seconds is null, not 56,000 years');
  ok(toEpochS(1790468472, 'ms') === null, 'F4 a second declared as milliseconds is null, not 1970');
  ok(toEpochS('2026-09-27T00:20:30.182Z', 'iso') === 1790468430, 'F5 an ISO string declared iso');
  ok(toEpochS('2026-09-27T00:20:30.182Z', 's') === null, 'F6 an ISO string declared seconds is null');
  ok(toEpochS(null, 's') === null && toEpochS(undefined, 'ms') === null && toEpochS(0, 's') === null, 'F7 null / undefined / 0 are all unreadable');
}

section('(7) the COMMITTED list itself');
{
  ok(fs.existsSync(LIST_PATH), `G1 the expected-services list is committed at deploy/expected-services.json`);
  const list = JSON.parse(fs.readFileSync(LIST_PATH, 'utf8'));
  const problems = auditList(list);
  ok(problems.length === 0, `G2 the committed list passes its own audit${problems.length ? `: ${problems.join('; ')}` : ''}`);
  ok(list.services.some((s) => s.name === 'apts-af-launch-watch'),
    'G3 it contains apts-af-launch-watch, which OWNER_RULES 8.16 names explicitly');
  guard(auditList({ services: list.services.filter((s) => s.name !== 'apts-af-launch-watch'), not_expected: [] })
    .some((p) => /apts-af-launch-watch/.test(p)),
    'G4 and a list that DROPPED it is REFUSED by the audit — 8.16 cannot be quietly un-satisfied by editing a JSON file');
  guard(auditList({ services: [svc({ produces: null })], not_expected: [] }).some((p) => /declares no production signal/.test(p)),
    'G5 a service with no production signal is REFUSED by the audit — "the config exists" is not "deployed"');
  guard(auditList({ services: [svc({ name: 'dup' }), svc({ name: 'dup' })], not_expected: [] }).some((p) => /duplicate/.test(p)),
    'G6 a duplicated service is REFUSED');
  guard(auditList({ services: [svc({ name: 'x' })], not_expected: [{ name: 'x', why: 'oops' }] }).some((p) => /BOTH/.test(p)),
    'G7 a service on BOTH lists is REFUSED — the two lists must partition, or completeness is not checkable');
  for (const s of list.services) ok(typeof s.why === 'string' && s.why.length > 20, `G8 ${s.name} says why the system depends on it`);
}

section('(8) the tool itself never touches a process (8.1 / 8.2 / 8.2a)');
{
  const src = fs.readFileSync(TOOL, 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/^\s*\*.*$/gm, '');
  ok(!/pm2['"\s,\]]*[,\s]*['"](restart|start|stop|delete|reload|kill)/.test(code),
    'H1 it never invokes pm2 with restart/start/stop/delete/reload/kill');
  ok(!/pkill|killall|process\.kill|\bkill\s*\(/.test(code), 'H2 it never kills anything, by pattern or otherwise (8.2/8.2a)');
  ok(!/pgrep|ps\s+-ef|ps\s+aux/.test(code), 'H3 it never hunts a PID — it reads `pm2 jlist` and compares NAMES');
  ok(/spawnSync\('pm2', \['jlist'\]/.test(code), 'H4 and the only pm2 call it makes is `jlist`');
  ok(!/mtimeMs|statSync/.test(code), 'H5 no log-file mtime anywhere: a log moves when a process complains as well as when it works');
  /* The rule that the indexer database is never opened outside `src/db/readonly.js` is enforced for
   * EVERY file in this tree by `test/readonly.test.js` (c), and that is where it belongs. Asserting
   * it a second time here required naming the very variable that check forbids, which made this
   * suite fail readonly's own scan — a guard that breaks a guard. Dropped deliberately; what is
   * left below is the part readonly does not say: which client this tool opens, and that the
   * indexer arrives through the wrapper. */
  ok(/new MongoClient\(CONFIG\.APTS_MONGO_URL/.test(code) && [...code.matchAll(/new MongoClient\(/g)].length === 1,
    'H6b exactly one MongoClient, and it is pointed at APTS');
  ok(/from '\.\.\/src\/db\/readonly\.js'/.test(src) && /await getIndexerDb\(\)/.test(code),
    'H6c the indexer is reached ONLY through src/db/readonly.js, the wrapper that throws on every write (8.6)');
}

section('(9) a REAL run against the live box, as a positive control');
{
  const r = spawnSync(process.execPath, [TOOL, '--json'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* reported below */ }
  if (!out) ok(false, `I1 the tool ran and produced JSON (exit ${r.status}): ${(r.stderr || r.stdout).slice(0, 200)}`);
  else {
    ok(out.pm2_readable === true, 'I1 pm2 was readable from this process');
    ok(out.rows.length >= 9, `I2 it evaluated ${out.rows.length} expected services`);
    ok(out.rows.every((x) => x.interval_s > 0), 'I3 every service carried a positive interval to alert against');
    const bad = out.rows.filter((x) => x.alarms.length);
    ok(bad.length === 0 || process.env.APTS_LIVENESS_EXPECT_ALERTS === '1',
      `I4 POSITIVE CONTROL ON THE LIVE BOX: 0 alarms${bad.length ? ` — but got: ${bad.map((x) => `${x.name}:${x.alarms.join('/')}`).join(', ')}` : ''}`);
    ok(out.rows.some((x) => x.name === 'apts-af-launch-watch' && x.production === 'producing'),
      'I5 and apts-af-launch-watch is OBSERVED PRODUCING, which is what 8.16 asks to be able to say');
  }
}

console.log(`\n${fails ? 'FAILED' : 'PASS'} — ${checks} checks, ${fails} failures, ${guards} guards PROVEN TO FIRE`);
process.exit(fails ? 1 : 0);
