/**
 * OWNER_RULES 8.16 — "DEPLOYED" MEANS RUNNING **AND** OBSERVED PRODUCING.
 *
 * This file is the DECISION only: given the committed expected-services list and a set of
 * observations, which alarms fire. It touches nothing — no pm2, no database, no filesystem — so
 * `test/liveness-check.test.js` can make every alarm fire on synthetic observations, and
 * `tools/liveness-check.mjs` is the thin IO around it.
 *
 * FOUR ALARMS, and the first two are the ones 8.16 names:
 *
 *   ABSENT      the service is not in pm2 AT ALL. This is the alarm the rule was written for:
 *               `apts-af-launch-watch` had never been started, and an absent process emits no
 *               errors, so every other guard on the box read clean while the 7-day precision review
 *               accumulated an empty set.
 *   IDLE        the service is running and has produced nothing inside its expected interval.
 *               Different failure, different alarm: a process that is up and stuck looks perfect to
 *               any check that only counts processes.
 *   NOT_ONLINE  in pm2 but stopped / errored / restarting.
 *   UNREADABLE  its production signal could not be read at all. This FAILS CLOSED and alerts,
 *               because "we could not measure it" never means "it is fine" (6.7a, 6.18) — the same
 *               rule the trader's own health endpoint states in words: *unknown is not healthy*.
 *
 * And one hygiene alarm, so the list cannot rot:
 *
 *   UNLISTED    pm2 is running something that is on neither the expected nor the not_expected list.
 *               A list that silently goes stale is how a dependency stops being checked.
 *
 * `ABSENT` and `IDLE` are independent: a service can raise both (absent AND its signal cold), and
 * that is exactly what `apts-af-launch-watch` would have raised on 2026-09-26.
 */

export const ALARMS = ['ABSENT', 'NOT_ONLINE', 'IDLE', 'UNREADABLE', 'UNLISTED'];

/** pm2 statuses that count as running. Anything else is NOT_ONLINE. */
export const ONLINE = 'online';

/**
 * Seconds for a signal value in a declared unit. Returns null when the value cannot be read as
 * that unit, which becomes UNREADABLE rather than a number.
 *
 * The unit is DECLARED in the committed list and CHECKED here, never sniffed: guessing seconds vs
 * milliseconds from magnitude is how a fresh signal reads as 56,000 years old (measured: the raw
 * `af_launch_scores.scored_ts` is 1790468456226 and its neighbours are 1790468472).
 */
export function toEpochS(value, unit) {
  if (value === null || value === undefined) return null;
  if (unit === 'iso') {
    if (typeof value !== 'string') return null;
    const t = Date.parse(value);
    return Number.isFinite(t) ? Math.floor(t / 1000) : null;
  }
  let n = value;
  if (typeof n === 'bigint') n = Number(n);
  if (typeof n === 'object' && typeof n?.toNumber === 'function') n = n.toNumber();
  if (typeof n === 'string' && /^\d+$/.test(n)) n = Number(n);
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  if (unit === 's') {
    // A plausible UNIX second is ~1e9..2e10. A millisecond value here is a declaration error, and
    // silently dividing it would turn a bug into a healthy-looking number.
    if (n > 1e11) return null;
    return Math.floor(n);
  }
  if (unit === 'ms') {
    if (n < 1e11) return null;
    return Math.floor(n / 1000);
  }
  return null;
}

/**
 * @param {object} expected  the parsed expected-services.json
 * @param {object} observed  { pm2: [{name, status}] | null,
 *                             production: { [name]: {value, unit, unreadable_why} | null } }
 * @param {number} nowS
 */
export function evaluate(expected, observed, nowS) {
  const alerts = [];
  const rows = [];
  const services = expected?.services ?? [];
  const notExpected = new Set((expected?.not_expected ?? []).map((s) => s.name));

  // pm2 itself unreadable is a single, loud alarm — NOT "every service is absent", which would bury
  // the real cause under nine false ones.
  if (!Array.isArray(observed.pm2)) {
    alerts.push({ alarm: 'UNREADABLE', service: '(pm2)', why: observed.pm2_why || 'pm2 process list could not be read — presence is UNKNOWN for every service, not clean' });
    return { alerts, rows, pm2_readable: false };
  }
  const byName = new Map(observed.pm2.map((p) => [p.name, p]));

  for (const svc of services) {
    const proc = byName.get(svc.name);
    const row = { name: svc.name, owner: svc.owner ?? 'unknown', alarms: [] };

    if (!proc) {
      row.pm2 = 'ABSENT';
      alerts.push({ alarm: 'ABSENT', service: svc.name, why: `not in pm2 at all — nothing is running it (${svc.exec ?? 'no exec declared'}); start it with: pm2 start ${svc.pm2_config ?? '<config>'}` });
      row.alarms.push('ABSENT');
    } else if (proc.status !== ONLINE) {
      row.pm2 = proc.status;
      alerts.push({ alarm: 'NOT_ONLINE', service: svc.name, why: `pm2 status is "${proc.status}", not "${ONLINE}"` });
      row.alarms.push('NOT_ONLINE');
    } else {
      row.pm2 = ONLINE;
      row.restarts = proc.restarts ?? null;
      row.uptime_s = proc.uptime_s ?? null;

      /* OWNER RULE O-5 — RESTARTING. A climbing restart count is a failure the other alarms
       * cannot see: a crash-looping service is PRESENT, so ABSENT is quiet, and it produces
       * BETWEEN crashes, so IDLE is quiet too. `previous_restarts` is the count observed last
       * time; a service with no history yet stays silent rather than guessing, because absence
       * of history is not evidence of stability. `uptime_s` rides along because a high count
       * with a LONG uptime is a healed history, while a high count with a SHORT uptime is a
       * live loop. */
      const prevRestarts = observed.previous_restarts?.[svc.name];
      if (Number.isFinite(prevRestarts) && Number.isFinite(row.restarts) && row.restarts > prevRestarts) {
        alerts.push({ alarm: 'RESTARTING', service: svc.name,
          why: `restart count rose ${prevRestarts} -> ${row.restarts} (+${row.restarts - prevRestarts}) since the last check; uptime ${row.uptime_s}s — present and producing between crashes, so ABSENT and IDLE stay quiet` });
        row.alarms.push('RESTARTING');
      }
    }

    // PRODUCTION is checked WHETHER OR NOT the process is present. An absent service whose signal
    // is also cold must raise BOTH — they are different facts, and the second is the one that says
    // how much measurement has already been lost.
    const p = observed.production?.[svc.name];
    const interval = Number(svc.expected_interval_s);
    row.signal = svc.produces?.what ?? null;
    row.interval_s = Number.isFinite(interval) ? interval : null;

    if (!svc.produces || !svc.produces.kind) {
      alerts.push({ alarm: 'UNREADABLE', service: svc.name, why: 'the expected-services list declares NO production signal for this service — it can never be shown to be producing (8.16)' });
      row.alarms.push('UNREADABLE'); row.production = 'undeclared';
    } else if (!Number.isFinite(interval) || interval <= 0) {
      alerts.push({ alarm: 'UNREADABLE', service: svc.name, why: `expected_interval_s is not a positive number (${svc.expected_interval_s}) — there is no threshold to alert on` });
      row.alarms.push('UNREADABLE'); row.production = 'no interval';
    } else if (!p || p.value === null || p.value === undefined) {
      alerts.push({ alarm: 'UNREADABLE', service: svc.name, why: `production signal unreadable (${p?.unreadable_why || 'no value'}) — FAIL CLOSED: unknown is not healthy` });
      row.alarms.push('UNREADABLE'); row.production = 'unreadable';
    } else {
      const at = toEpochS(p.value, svc.produces.unit);
      if (at === null) {
        alerts.push({ alarm: 'UNREADABLE', service: svc.name, why: `production signal ${JSON.stringify(p.value)} is not a valid "${svc.produces.unit}" timestamp — the declared unit and the stored value disagree` });
        row.alarms.push('UNREADABLE'); row.production = 'bad unit';
      } else {
        const age = nowS - at;
        row.age_s = age;
        row.at = new Date(at * 1000).toISOString();
        if (age > interval) {
          alerts.push({ alarm: 'IDLE', service: svc.name,
            why: `has produced nothing for ${age} s (last ${row.at}), expected within ${interval} s — ${svc.produces.what ?? 'its output'}`
              + (svc.produces.shared_with?.length ? `; this signal is shared with ${svc.produces.shared_with.join(', ')}` : '') });
          row.alarms.push('IDLE');
          row.production = 'IDLE';
        } else row.production = 'producing';
      }
    }
    rows.push(row);
  }

  const expectedNames = new Set(services.map((s) => s.name));
  for (const p of observed.pm2) {
    if (expectedNames.has(p.name) || notExpected.has(p.name)) continue;
    alerts.push({ alarm: 'UNLISTED', service: p.name, why: 'running in pm2 but on neither the expected nor the not_expected list — the committed list has gone stale' });
  }

  return { alerts, rows, pm2_readable: true };
}

/** Structural checks on the list itself, so a bad list cannot pass silently. */
export function auditList(expected) {
  const problems = [];
  const names = (expected?.services ?? []).map((s) => s.name);
  if (!names.length) problems.push('the expected-services list has no services at all');
  if (!names.includes('apts-af-launch-watch')) problems.push('OWNER_RULES 8.16 names `apts-af-launch-watch` explicitly and it is NOT on the list');
  const seen = new Set();
  for (const n of names) { if (seen.has(n)) problems.push(`duplicate service '${n}'`); seen.add(n); }
  const notExp = new Set((expected?.not_expected ?? []).map((s) => s.name));
  for (const n of names) if (notExp.has(n)) problems.push(`'${n}' is on BOTH the expected and not_expected lists`);
  for (const s of expected?.services ?? []) {
    if (!s.produces?.kind) problems.push(`'${s.name}' declares no production signal`);
    if (!(Number(s.expected_interval_s) > 0)) problems.push(`'${s.name}' declares no positive expected_interval_s`);
    if (!s.why) problems.push(`'${s.name}' does not say WHY the system depends on it`);
    if (s.produces?.kind && !['s', 'ms', 'iso'].includes(s.produces.unit)) problems.push(`'${s.name}' declares unit '${s.produces.unit}', which is not s|ms|iso`);
  }
  return problems;
}
