#!/usr/bin/env node
/**
 * OWNER_RULES 8.16 — THE EXPECTED-SERVICES LIVENESS CHECK.
 *
 * Reads the committed list at `deploy/expected-services.json`, asks pm2 what is running, reads each
 * service's declared PRODUCTION SIGNAL, and alerts when a service is ABSENT, NOT_ONLINE, IDLE or
 * UNREADABLE. Absent and idle are different failures and both alert.
 *
 *   node tools/liveness-check.mjs                  # human output, exit 1 if anything alerts
 *   node tools/liveness-check.mjs --json           # machine output
 *   node tools/liveness-check.mjs --list <path>    # check against a different list (used by proofs)
 *   node tools/liveness-check.mjs --now <epoch_s>  # evaluate as of a given time
 *
 * IT IS READ-ONLY IN EVERY DIRECTION. It never starts, stops or restarts anything (8.1: the lead
 * owns process control), and it never matches a pm2 process by pattern to find a PID (8.2/8.2a) —
 * it reads `pm2 jlist` and compares NAMES, which is what pm2 itself keys on. Its whole output is a
 * report and an exit code; the remedy is printed for the lead to run, never run here.
 *
 * The decision logic is `src/ops/liveness.js` and nothing here duplicates it, so
 * `test/liveness-check.test.js` can make every alarm fire without a box to break.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { CONFIG } from '../config.js';
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
import { evaluate, auditList } from '../src/ops/liveness.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const JSON_OUT = argv.includes('--json');
const LIST = arg('--list', path.resolve(HERE, '..', '..', 'deploy', 'expected-services.json'));
const NOW = arg('--now', null) === null ? Math.floor(Date.now() / 1000) : Number(arg('--now'));

let expected;
try { expected = JSON.parse(fs.readFileSync(LIST, 'utf8')); }
catch (e) {
  // A missing or broken list is itself an alarm, and the loudest one: nothing is being checked.
  console.error(`LIVENESS: the expected-services list at ${LIST} could not be read — ${e.message}`);
  console.error('Nothing is being checked. OWNER_RULES 8.16 requires the list to be COMMITTED and present.');
  process.exit(2);
}

const listProblems = auditList(expected);

/** pm2, read by NAME. Never a pattern, never a PID hunt (8.2a). */
function readPm2() {
  const r = spawnSync('pm2', ['jlist'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { pm2: null, pm2_why: `pm2 jlist failed: ${r.error?.message || r.stderr?.slice(0, 200) || `exit ${r.status}`}` };
  let j;
  try { j = JSON.parse(r.stdout); } catch (e) { return { pm2: null, pm2_why: `pm2 jlist did not return JSON: ${e.message}` }; }
  if (!Array.isArray(j)) return { pm2: null, pm2_why: 'pm2 jlist returned a non-array' };
  return { pm2: j.map((p) => ({
    name: p.name,
    status: p.pm2_env?.status ?? 'unknown',
    restarts: p.pm2_env?.restart_time ?? null,
    uptime_s: p.pm2_env?.pm_uptime ? Math.floor((Date.now() - p.pm2_env.pm_uptime) / 1000) : null,
  })) };
}

/** One service's production signal, read from whatever it declares. Never a log-file mtime. */
async function readSignal(produces, ctx) {
  try {
    if (produces.kind === 'json_file_field') {
      const j = JSON.parse(fs.readFileSync(produces.path, 'utf8'));
      const v = j[produces.field];
      return v === undefined || v === null
        ? { value: null, unreadable_why: `${produces.path} has no '${produces.field}'` }
        : { value: v };
    }
    if (produces.kind === 'mongo_doc_field') {
      const db = produces.db === 'apts' ? ctx.apts : await ctx.indexer();
      const d = await db.collection(produces.collection).findOne({ _id: produces.doc_id }, { projection: { [produces.field]: 1 } });
      if (!d) return { value: null, unreadable_why: `${produces.collection}/${produces.doc_id} does not exist` };
      const v = d[produces.field];
      return v === undefined || v === null ? { value: null, unreadable_why: `no '${produces.field}' on ${produces.doc_id}` } : { value: v };
    }
    if (produces.kind === 'mongo_max') {
      const db = produces.db === 'apts' ? ctx.apts : await ctx.indexer();
      const r = await db.collection(produces.collection)
        .find({ [produces.field]: { $ne: null } }, { projection: { [produces.field]: 1 }, sort: { [produces.field]: -1 }, limit: 1 })
        .toArray();
      if (!r.length) return { value: null, unreadable_why: `${produces.collection} has NO row with a '${produces.field}' — the population is EMPTY` };
      return { value: r[0][produces.field] };
    }
    return { value: null, unreadable_why: `unknown produces.kind '${produces.kind}'` };
  } catch (e) {
    return { value: null, unreadable_why: `${produces.kind} read failed: ${e.message.slice(0, 160)}` };
  }
}

const observed = readPm2();
observed.production = {};

/* OWNER RULE O-5 — RESTARTING needs a PREVIOUS reading to compare against, so the check keeps one
 * on disk. The file holds only {service: restart_count} and the time it was written; it is read
 * before the comparison and rewritten after, so two consecutive runs detect a loop that neither run
 * could see alone. A missing or unreadable file means NO history, and the alarm stays SILENT rather
 * than treating "I do not know" as "it is fine" (P-3). */
const HIST = path.join(path.dirname(LIST), 'liveness-restarts.json');
observed.previous_restarts = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(HIST, 'utf8'));
    return (j && typeof j.restarts === 'object') ? j.restarts : undefined;
  } catch { return undefined; }
})();

let cl = null, indexerDb = null;
const ctx = {
  get apts() { return cl.db(CONFIG.APTS_MONGO_DB); },
  indexer: async () => (indexerDb ??= await getIndexerDb()),
};
const needsMongo = (expected.services ?? []).some((s) => String(s.produces?.kind ?? '').startsWith('mongo'));
if (needsMongo) {
  /* The APTS database gets its own client, as every other tool here does; the INDEXER is reached
   * only through `src/db/readonly.js`, which is the one file allowed to open it and which throws on
   * every mutating call. This tool writes nowhere at all. */
  cl = new MongoClient(CONFIG.APTS_MONGO_URL, { maxPoolSize: 2, appName: 'apts-liveness-check' });
  await cl.connect();
}
for (const s of expected.services ?? []) {
  observed.production[s.name] = s.produces ? { ...(await readSignal(s.produces, ctx)), unit: s.produces.unit } : null;
}

const result = evaluate(expected, observed, NOW);

/* Written AFTER evaluate(), so this run compares against the PREVIOUS run's counts, not its own. */
try {
  const restarts = {};
  for (const p of observed.pm2 ?? []) if (Number.isFinite(p.restarts)) restarts[p.name] = p.restarts;
  fs.writeFileSync(HIST, JSON.stringify({ at: new Date(NOW * 1000).toISOString(), restarts }, null, 2));
} catch (e) {
  console.error(`liveness: could not write the restart history to ${HIST} — the RESTARTING alarm will stay silent next run (${e.message})`);
}
const alerts = [
  ...listProblems.map((p) => ({ alarm: 'UNREADABLE', service: '(the list)', why: p })),
  ...result.alerts,
];

if (JSON_OUT) {
  console.log(JSON.stringify({ at: new Date(NOW * 1000).toISOString(), list: LIST, alerts, rows: result.rows, pm2_readable: result.pm2_readable }, null, 2));
} else {
  console.log(`# OWNER_RULES 8.16 liveness — ${new Date(NOW * 1000).toISOString()}`);
  console.log(`# list: ${LIST}\n`);
  console.log(`${'service'.padEnd(24)} ${'owner'.padEnd(8)} ${'pm2'.padEnd(10)} ${'production'.padEnd(11)} ${'age_s'.padStart(9)} ${'limit'.padStart(7)}  last output`);
  for (const r of result.rows) {
    console.log(`${r.name.padEnd(24)} ${String(r.owner).padEnd(8)} ${String(r.pm2).padEnd(10)} ${String(r.production).padEnd(11)} `
      + `${String(r.age_s ?? '?').padStart(9)} ${String(r.interval_s ?? '?').padStart(7)}  ${r.at ?? '(unreadable)'}`
      + (r.alarms.length ? `   <<< ${r.alarms.join(',')}` : ''));
  }
  console.log('');
  if (!alerts.length) console.log(`OK — ${result.rows.length} expected services are RUNNING and OBSERVED PRODUCING. 0 alerts.`);
  else {
    console.log(`ALERTS: ${alerts.length}`);
    for (const a of alerts) console.log(`  ${a.alarm.padEnd(11)} ${String(a.service).padEnd(24)} ${a.why}`);
    console.log('\nOWNER_RULES 8.1: the lead owns process control. Nothing was started, stopped or restarted by this check.');
  }
}

if (cl) await cl.close();
if (indexerDb) await closeIndexerDb();
process.exit(alerts.length ? 1 : 0);
