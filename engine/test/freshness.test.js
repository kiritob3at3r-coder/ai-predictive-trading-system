#!/usr/bin/env node
/**
 * TASK AP — THE WALL-CLOCK FRESHNESS GUARD.  OWNER_RULES 6.17, and the 6.13 correction.
 *
 * REPORTING_RULES 3 — THE CAUSE IS REPRODUCED BEFORE ANYTHING IS CLAIMED ABOUT THE FIX.
 * §A replays the exact numbers the production heartbeat printed on 2026-09-23T23:22Z through
 * 2026-09-24T00:10Z, taken from /home/apts/engine/logs: `engine_behind_blocks` 0,
 * `enrich_backlog_blocks` 0, and a chain tip 2,228 seconds old. Every block-delta guard passes.
 * That is the bug, made to happen here, before the new guard is introduced.
 *
 * REPORTING_RULES 7 — A GUARD COUNTS ONLY WHEN A TEST PROVES IT FIRES. Every section below
 * shows a REFUSAL, not a logged condition:
 *   §A  the block deltas alone say healthy while the data is 37 minutes old  (the bug)
 *   §B  GUARD FIRES: the same report with freshness joined returns healthy:false, and names
 *       `data_age_s` as what tripped — with the deltas untouched at 0, so it is proved that
 *       nothing about them changed and that they cannot outvote it.
 *   §C  GUARD FIRES ON UNKNOWN: a head timestamp that cannot be read is stale, not silent.
 *       This is the fail-closed case and it matters most, because a node that has stopped
 *       answering is both the fault we are catching AND the reason the read fails.
 *   §D  GUARD FIRES END TO END: a real `Engine.lagReport()` over a fake indexer and a fake
 *       node whose tip is 27 minutes old — every number the old report published still reads
 *       "0 behind", and the report as a whole refuses to be healthy.
 *   §E  OWNER_RULES 6.13 REPRODUCED AND FIXED: a fake where `enrich_seq` order is NOT block
 *       order. The old metric (`now − ts of the newest row by enrich_seq`) reads 1,505 s; the
 *       block frontier reads 0 blocks and 0 s, which is the truth the lead established.
 *   §F  the page is TOLD, not asked to compute: the broadcast message carries the wording, and
 *       carries `server_ts` rather than `ts` so it cannot corrupt the browser's chain clock.
 *   §G  the threshold is exactly 30 s, tested on both sides of the boundary.
 *   §H  the trader's holder (src/chainhealth.js): a reading that STOPS ARRIVING stops
 *       reporting health, and /api/health's `ok` is a conjunction that freshness can veto.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshness, guard, label, chainHealthMessage, alertLine, ALERT_S } from '../src/util/freshness.js';
import { Engine } from '../src/engine.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};
const section = (s) => console.log(`\n${s}`);

/* The real incident, from engine.out-150.log. `engine_lag_s` peaked at 2228 at
 * 2026-09-24T00:07:16.052Z with `engine_behind_blocks: 0`. */
const INCIDENT = { data_age_s: 2228, engine_behind_blocks: 0, enrich_backlog_blocks: 0, ingest_to_enrich_blocks: 0 };
const NOW = 1790232000;

// ───────────────────────────────────────────────────────────── §A  reproduce the bug
section('§A  THE BUG, REPRODUCED: block deltas alone cannot see a 37-minute backlog');
{
  // The old verdict, written out as the old code would have computed it: every published
  // number compared against its own limit, and nothing compared against a clock.
  const oldVerdict = (lag) =>
    (!Number.isFinite(lag.engine_behind_blocks) || lag.engine_behind_blocks <= 50)
    && (!Number.isFinite(lag.enrich_backlog_blocks) || lag.enrich_backlog_blocks <= 600);
  ok(oldVerdict(INCIDENT) === true,
    'the old block-delta verdict says HEALTHY during the real 2,228 s backlog',
    `engine_behind_blocks=${INCIDENT.engine_behind_blocks}, enrich_backlog_blocks=${INCIDENT.enrich_backlog_blocks}`);
  ok(INCIDENT.data_age_s > ALERT_S,
    'and the data was in fact 2,228 s old — 74x the 30 s limit nobody was measuring');
}

// ───────────────────────────────────────────────────────────── §B  the guard fires
section('§B  GUARD FIRES: freshness joins the same report and outranks every delta');
{
  const lag = {
    ...INCIDENT,
    freshness: freshness({ nowS: NOW, headTs: NOW - INCIDENT.data_age_s, headBlock: 71165477, source: 'node' }),
  };
  const g = guard(lag);
  ok(g.healthy === false, 'healthy is FALSE', JSON.stringify({ tripped: g.tripped, value: g.value }));
  ok(g.tripped === 'data_age_s', 'and it names data_age_s as what tripped', g.tripped);
  ok(lag.engine_behind_blocks === 0 && lag.enrich_backlog_blocks === 0,
    'with the block deltas UNCHANGED at 0 — they were not made to fail, they were outranked');
  ok(typeof g.why === 'string' && g.why.includes('37 min behind'),
    'and the reason is stated in the same words the page prints', g.why);

  // The control. Identical deltas, fresh tip: the guard must PASS, or it is not a guard, it
  // is a permanent alarm — and a permanent alarm is ignored within a day.
  const fresh = { ...INCIDENT, freshness: freshness({ nowS: NOW, headTs: NOW - 1, headBlock: 71165477, source: 'node' }) };
  const gf = guard(fresh);
  ok(gf.healthy === true, 'CONTROL: the SAME deltas with a fresh tip are healthy', JSON.stringify(gf));
}

// ───────────────────────────────────────────────────────────── §C  fail-closed
section('§C  GUARD FIRES ON UNKNOWN: an unreadable head timestamp is stale, never silent');
{
  const f = freshness({ nowS: NOW, headTs: null, headBlock: 71165477, source: null });
  ok(f.unknown === true && f.stale === true, 'an unreadable head timestamp is stale AND unknown', JSON.stringify(f));
  ok(f.data_age_s === null, 'and the age is null — it is not filled in with 0 (OWNER_RULES 6.7a)');
  const g = guard({ ...INCIDENT, freshness: f });
  ok(g.healthy === false && g.tripped === 'data_age_s', 'GUARD FIRES on the unknown', g.why);

  // And a report that carries no freshness block at all — the shape a half-applied change or
  // a thrown exception would leave behind.
  const g2 = guard({ ...INCIDENT });
  ok(g2.healthy === false && g2.tripped === 'freshness_missing',
    'GUARD FIRES on a report with NO freshness block at all', g2.why);
}

// ───────────────────────────────────────────────────────────── §D  end to end
section('§D  GUARD FIRES END TO END through Engine.lagReport(), on a simulated stale tip');
{
  const STALE_S = 1620;                      // 27 minutes, 6.15's number
  const TIP_BLOCK = 71165477;
  const TIP_TS = Math.floor(Date.now() / 1000) - STALE_S;

  // A fake indexer that answers exactly as the real one did during the incident: the ingest
  // head is 27 minutes old, and EVERY STAGE IS LEVEL WITH IT. Nothing here is broken by the
  // pipeline's own standards, which is the whole difficulty.
  const reader = {
    c(name) {
      if (name === 'ingest_state') {
        return { findOne: async (q) => (q._id === 'rh-ingest'
          ? { _id: 'rh-ingest', last_block: TIP_BLOCK, updated_ts: Math.floor(Date.now() / 1000) }
          : { _id: 'rh-analytics', last_block: TIP_BLOCK, updated_ts: Math.floor(Date.now() / 1000) }) };
      }
      if (name === 'raw_swaps') {
        return { findOne: async (_q, opts) => {
          // block-ordered: the enrichment frontier IS the tip — enrichment lag is 0 blocks
          if (opts && opts.sort && opts.sort.block === -1) return { block: TIP_BLOCK, ts: TIP_TS };
          return { block: TIP_BLOCK, ts: TIP_TS };
        } };
      }
      throw new Error('unexpected collection ' + name);
    },
  };
  // A node that answers truthfully: the block the indexer has reached is 27 minutes old.
  const chain = { blockTs: async (b) => (b === TIP_BLOCK ? TIP_TS : null), stats: {} };

  const e = new Engine({ chain });
  e.reader = reader;
  e.cursors = { ...e.cursors, block: TIP_BLOCK, ts: TIP_TS };   // the engine is level with the indexer

  const lag = await e.lagReport();
  ok(lag.engine_behind_blocks === 0, 'engine_behind_blocks reads 0 — "the engine is fine"', String(lag.engine_behind_blocks));
  ok(lag.enrich_backlog_blocks === 0, 'enrich_backlog_blocks reads 0 — "enrichment is fine"', String(lag.enrich_backlog_blocks));
  ok(lag.ingest_to_enrich_blocks === 0, 'ingest_to_enrich_blocks reads 0 — "the frontier is fine"', String(lag.ingest_to_enrich_blocks));
  ok(lag.chain_to_ingest_s !== null && lag.chain_to_ingest_s < 5,
    'chain_to_ingest_s reads ~0 — "the indexer is writing" (it was: 0.5 s through the real incident)',
    String(lag.chain_to_ingest_s));
  ok(lag.freshness.data_age_s >= STALE_S - 3 && lag.freshness.data_age_s <= STALE_S + 3,
    `…and freshness reads ${lag.freshness.data_age_s}s`, `expected ~${STALE_S}`);
  ok(lag.freshness.head_ts_source === 'node', 'read from the NODE, as OWNER_RULES 6.17 words it', lag.freshness.head_ts_source);
  ok(lag.guard.healthy === false && lag.guard.tripped === 'data_age_s',
    'GUARD FIRES: the whole report refuses to be healthy', lag.guard.why);
  ok(lag.freshness.label === 'data 27 min behind',
    'and the page is given the sentence OWNER_RULES 6.17 specifies', lag.freshness.label);

  // The node unreachable — the failure mode that would otherwise silence the check.
  const e2 = new Engine({ chain: { blockTs: async () => null, stats: {} } });
  e2.reader = reader;
  e2.cursors = { ...e2.cursors, block: TIP_BLOCK, ts: TIP_TS };
  const lag2 = await e2.lagReport();
  ok(lag2.freshness.head_ts_source === 'swaps',
    'with the node silent it FALLS BACK to the newest ingested row, and labels the fallback', lag2.freshness.head_ts_source);
  ok(lag2.guard.healthy === false, 'GUARD STILL FIRES with the node unreachable', lag2.guard.why);

  // Neither source available: unknown, and unknown is not healthy.
  const readerBlind = { c: (n) => ({ findOne: async () => (n === 'ingest_state' ? null : null) }) };
  const e3 = new Engine({ chain: { blockTs: async () => null, stats: {} } });
  e3.reader = readerBlind;
  const lag3 = await e3.lagReport();
  ok(lag3.freshness.unknown === true && lag3.guard.healthy === false,
    'GUARD FIRES when NOTHING can be read — the blindest case is not the healthiest one', lag3.guard.why);
}

// ───────────────────────────────────────────────── §E  OWNER_RULES 6.13, reproduced and fixed
section('§E  OWNER_RULES 6.13: enrich_seq order is NOT block order — reproduced, then fixed');
{
  const NOWS = Math.floor(Date.now() / 1000);
  const TIP_BLOCK = 71165477;
  const TIP_TS = NOWS;                     // the chain is current; this is NOT a backlog
  const SKEW_ROW = { block: 71100000, ts: NOWS - 1505, enrich_seq: 9_999_999 };  // newest by enrich_seq, OLD by block
  const FRONTIER = { block: TIP_BLOCK, ts: TIP_TS, enrich_seq: 12 };             // newest by BLOCK, low enrich_seq

  const reader = {
    c(name) {
      if (name === 'ingest_state') {
        return { findOne: async (q) => ({ _id: q._id, last_block: TIP_BLOCK, updated_ts: NOWS }) };
      }
      if (name === 'raw_swaps') {
        return { findOne: async (_q, opts) => {
          if (opts && opts.sort && opts.sort.enrich_seq === -1) return SKEW_ROW;   // what the OLD metric read
          if (opts && opts.sort && opts.sort.block === -1) return FRONTIER;        // what the NEW metric reads
          return FRONTIER;
        } };
      }
      throw new Error('unexpected collection ' + name);
    },
  };

  // The old computation, written out, so the 1,505 s is produced here and not merely quoted.
  const oldMetric = +(NOWS - SKEW_ROW.ts).toFixed(1);
  ok(oldMetric === 1505, 'the OLD ingest_to_enrich_s reads 1,505 s on this data', String(oldMetric));

  const e = new Engine({ chain: { blockTs: async () => TIP_TS, stats: {} } });
  e.reader = reader;
  e.cursors = { ...e.cursors, block: TIP_BLOCK, ts: TIP_TS };
  const lag = await e.lagReport();
  ok(lag.ingest_to_enrich_blocks === 0,
    'the NEW metric reads 0 BLOCKS behind — the highest-block enriched row IS the tip', String(lag.ingest_to_enrich_blocks));
  ok(lag.ingest_to_enrich_s === 0,
    'and 0 s, because both sides of the subtraction are now CHAIN seconds, not a wall clock', String(lag.ingest_to_enrich_s));
  ok(lag.enrich_head_block === TIP_BLOCK, 'the enrichment frontier is reported as a BLOCK', String(lag.enrich_head_block));
  ok(lag.guard.healthy === true,
    'and the report is HEALTHY — the metric that blocked a re-lift can no longer gate anything falsely',
    JSON.stringify(lag.guard));

  /* AND THE DELTAS DO NOT GATE. Measured over 1,039 live heartbeats, engine_behind_blocks
   * exceeds 50 on 1.7% of healthy samples (p99 75, max 1250) — almost all of them during a
   * CATCH-UP BURST, i.e. while recovering. A guard that fires on recovery is one that gets
   * ignored, so the deltas are reported beside the verdict and not folded into it. */
  const noisy = { engine_behind_blocks: 1250, enrich_backlog_blocks: 6410, ingest_to_enrich_blocks: 6410,
    freshness: freshness({ nowS: NOW, headTs: NOW - 1, headBlock: 1, source: 'node' }) };
  ok(guard(noisy).healthy === true,
    'a catch-up burst (1,250 blocks behind, the measured live maximum) with FRESH data is healthy '
    + '— the deltas are evidence, not the trigger', JSON.stringify(guard(noisy)));
}

// ───────────────────────────────────────────────────────── §F  what the page is told
section('§F  the page is TOLD the verdict and the wording; it computes neither');
{
  const stale = { ...INCIDENT, freshness: freshness({ nowS: NOW, headTs: NOW - 1620, headBlock: 71165477, source: 'node' }) };
  const m = chainHealthMessage(stale, NOW);
  ok(m.type === 'chain_health' && m.stale === true, 'a stale reading broadcasts stale:true');
  ok(m.label === 'data 27 min behind', 'carrying the exact sentence the pill prints', m.label);
  ok(m.ts === undefined && Number.isFinite(m.server_ts),
    'and `server_ts`, NOT `ts` — a wall second in `ts` would snap the browser clock skew to 0 '
    + 'and inflate every displayed token age by the whole backlog',
    JSON.stringify({ ts: m.ts, server_ts: m.server_ts }));
  ok(m.block === 71165477, 'the newest INGESTED block travels with it', String(m.block));

  const fine = { ...INCIDENT, freshness: freshness({ nowS: NOW, headTs: NOW, headBlock: 71165477, source: 'node' }) };
  const mf = chainHealthMessage(fine, NOW);
  ok(mf.stale === false && mf.label === null, 'a fresh reading carries no label at all — nothing to print');
}

// ───────────────────────────────────────────────────────────── §G  the threshold
section('§G  the threshold is 30 s, on both sides of the boundary (OWNER_RULES 6.17)');
{
  ok(ALERT_S === 30, 'ALERT_S is 30', String(ALERT_S));
  ok(freshness({ nowS: NOW, headTs: NOW - 30 }).stale === false, 'exactly 30 s is NOT an alert');
  ok(freshness({ nowS: NOW, headTs: NOW - 31 }).stale === true, '31 s IS an alert');
  ok(label(31) === 'data 1 min behind', '31 s rounds UP to 1 min, never to "0 min behind"', label(31));
  ok(label(1620) === 'data 27 min behind', '1,620 s reads "data 27 min behind"', label(1620));
  const ahead = freshness({ nowS: NOW, headTs: NOW + 12 });
  ok(ahead.data_age_s === 0 && ahead.ahead_of_clock_s === 12,
    'a head timestamp AHEAD of the clock reports 0 age and the skew separately — it never '
    + 'nets off against a real lag', JSON.stringify(ahead));
}

// ─────────────────────────────────────────────────── §I  the alert itself, made to fire
section('§I  THE ALERT FIRES, and carries the numbers that said "fine" beside it');
{
  const stale = { ...INCIDENT, freshness: freshness({ nowS: NOW, headTs: NOW - 2228, headBlock: 71165477, source: 'node' }) };
  const line = alertLine(stale);
  ok(typeof line === 'string' && line.startsWith('ALERT chain freshness'),
    'ALERT FIRES: a stale reading produces its own log line, not a field inside a 4 kB heartbeat blob',
    String(line).slice(0, 80) + '…');
  ok(line.includes('"data_age_s":2228') && line.includes('"limit":30'),
    'it states the age and the limit it broke');
  ok(line.includes('"engine_behind_blocks":0') && line.includes('"enrich_backlog_blocks":0'),
    'and it prints the block deltas that read 0 THROUGH THE WHOLE BACKLOG — the evidence, '
    + 'beside the failure, so the log line explains itself a month from now');

  const fine = { ...INCIDENT, freshness: freshness({ nowS: NOW, headTs: NOW - 1, headBlock: 71165477, source: 'node' }) };
  ok(alertLine(fine) === null,
    'and it is SILENT when the data is fresh — an alert that is always on is noise, not an alert');
}

// ─────────────────────────────────────── §H  the trader side: silence is not health
section('§H  the trader\'s holder: a reading that STOPS ARRIVING stops reporting health');
{
  const { ChainHealth } = require_(path.join(HERE, '..', '..', 'trader', 'src', 'chainhealth.js'));
  const ch = new ChainHealth();

  const cold = ch.current(NOW);
  ok(cold.healthy === false && cold.unknown === true,
    'GUARD FIRES before any reading has arrived — a cold start is not a healthy one', cold.why);

  const fresh = chainHealthMessage({ ...INCIDENT, freshness: freshness({ nowS: NOW, headTs: NOW, headBlock: 1 }) }, NOW);
  ch.onMessage(fresh, NOW);
  ok(ch.current(NOW).healthy === true, 'a fresh reading just received is healthy');

  ok(ch.current(NOW + 99).healthy === true, 'still healthy 99 s later (the engine heartbeats every 30 s)');
  const aged = ch.current(NOW + 101);
  ok(aged.healthy === false && aged.unknown === true,
    'GUARD FIRES at 101 s: three missed heartbeats is a dead feed, and a frozen instrument '
    + 'reading "fine" is the same fault as 6.17, one layer up', aged.why);
  ok(aged.data_age_s === null, 'and it reports the age as UNKNOWN rather than repeating the last good one');

  const staleMsg = chainHealthMessage({ ...INCIDENT, freshness: freshness({ nowS: NOW, headTs: NOW - 1620, headBlock: 1 }) }, NOW);
  ch.onMessage(staleMsg, NOW);
  const s = ch.current(NOW);
  ok(s.healthy === false && s.stale === true && s.label === 'data 27 min behind',
    'a stale reading passes straight through with its wording intact', s.label);
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'}`);
process.exit(failures === 0 ? 0 : 1);
