/**
 * THE WALL-CLOCK FRESHNESS CHECK — OWNER_RULES 6.17, task AP.
 *
 * WHY THIS FILE EXISTS, in one sentence: every other lag number on this system is a
 * BLOCK DELTA between two things that can be stale together, so all of them read
 * "0 behind" while the data rots.
 *
 * That is not a hypothesis. It is what the heartbeats recorded on 2026-09-23/24
 * (status/AP-freshness.md §1): through a 37-minute backlog,
 *   engine_behind_blocks   0..3      ("the engine is level with the indexer")
 *   enrich_backlog_blocks  0..500    ("enrichment is level with ingest")
 * — both true, both useless, because the indexer itself was 2,228 seconds behind the
 * chain and nothing in the engine compared anything to a clock.
 *
 * So this is the one measure that is anchored OUTSIDE the pipeline:
 *
 *      data_age_s = server wall clock  −  the timestamp of the newest INGESTED block
 *
 * A block timestamp is written by the chain. It cannot be made to look fresh by a stage
 * that has stopped, because a stage that has stopped stops advancing the block.
 *
 * THREE PROPERTIES THIS MODULE IS RESPONSIBLE FOR, and each has a test that makes it fire
 * (test/freshness.test.js, REPORTING_RULES 7):
 *
 *  1. ALERT ABOVE 30 s.                     `ALERT_S`, and `freshness()` stamps `stale`.
 *  2. UNKNOWN IS NOT HEALTHY.               A head timestamp that could not be read makes
 *     `data_age_s` null, and null is stale. Fail-closed: the failure mode we are guarding
 *     against (a node that has stopped answering) is exactly the one that makes this read
 *     fail, so "we could not measure it" must never be allowed to mean "it is fine".
 *  3. NO SET OF BLOCK DELTAS CAN OUTVOTE IT. `guard()` takes the whole lag report and
 *     returns `healthy:false` whenever freshness says stale, whatever the deltas say.
 *
 * The page's wording lives here too (`label()`), and is SENT to the browser rather than
 * recomputed there — the same reason OWNER_RULES 3.1 gives for the forecast labels: a rule
 * that lives in two places disagrees with itself eventually, and the disagreement shows up
 * on the public page.
 */

/** OWNER_RULES 6.17 — "Alert above 30 s." The one place this number is written. */
export const ALERT_S = 30;

/**
 * One freshness reading.
 *
 * @param nowS       server wall clock, seconds (NTP-synced; VERIFIED by the lead 2026-09-24)
 * @param headTs     chain timestamp of the newest INGESTED block, or null if unreadable
 * @param headBlock  that block's number, or null
 * @param source     where `headTs` came from: 'node' | 'swaps' | null — recorded so a reading
 *                   can be cross-checked (REPORTING_RULES 5) rather than trusted
 * @param alertS     threshold override (tests only; production uses ALERT_S)
 */
export function freshness({ nowS, headTs = null, headBlock = null, source = null, alertS = ALERT_S } = {}) {
  const ok = Number.isFinite(nowS) && Number.isFinite(headTs);
  // Negative age = the head timestamp is in the future of the server clock. That is a real
  // condition (clock skew) and it is NOT freshness; it is clamped to 0 for the age and
  // reported separately so it cannot silently cancel out a real lag.
  const raw = ok ? nowS - headTs : null;
  const age = raw === null ? null : +Math.max(0, raw).toFixed(1);
  return {
    head_block: Number.isFinite(headBlock) ? headBlock : null,
    head_ts: ok ? headTs : null,
    head_ts_source: ok ? source : null,
    data_age_s: age,
    ahead_of_clock_s: raw !== null && raw < 0 ? +(-raw).toFixed(1) : 0,
    alert_threshold_s: alertS,
    // THE WHOLE POINT. `null` is stale. See property 2 above.
    stale: age === null ? true : age > alertS,
    unknown: age === null,
    label: age === null ? 'chain data age unknown' : (age > alertS ? label(age) : null),
  };
}

/**
 * OWNER_RULES 6.17 — *the page's chain pill must read "data N min behind"*.
 *
 * Rounded to whole minutes and never to "0 min": anything that got here is already past the
 * 30 s threshold, so "data 0 min behind" would be a reassuring way of saying "behind".
 */
export function label(ageS) {
  if (!Number.isFinite(ageS)) return 'chain data age unknown';
  return `data ${Math.max(1, Math.round(ageS / 60))} min behind`;
}

/**
 * THE VERDICT. One function, and the engine's whole `lagReport()` goes into it.
 *
 * FRESHNESS IS THE ONLY THING THAT DECIDES, AND THAT IS DELIBERATE.
 *
 * The obvious-looking version of this function also gated on the block deltas, borrowing
 * OWNER_RULES 8.7's limits (M1 > 50, M2 > 600). That was measured before it was shipped, and
 * it was wrong twice over:
 *
 *  1. THE QUANTITIES ARE NOT 8.7's. 8.7's M1 is *chain head − ingest*; `engine_behind_blocks`
 *     is *ingest − the engine's fold*. Different pair, different shape. Borrowing a limit
 *     across that gap is how `lib/lag.mjs` got it wrong twice, and its own header says so.
 *  2. THE LIMITS WOULD HAVE FIRED ON HEALTHY BEHAVIOUR. Measured over 1,039 heartbeats
 *     (2026-09-23T21:57Z → 2026-09-24T06:38Z, the engine's own logs):
 *         engine_behind_blocks    p50 2    p90 15   p95 25   p99 75    max 1250
 *         enrich_backlog_blocks   p50 179  p90 359  p95 400  p99 1206  max 6410
 *     A 50-block limit trips on 18 of 1,039 samples (1.7%) and a 600-block limit trips more
 *     often than that — most of them during the CATCH-UP BURSTS, i.e. while recovering. An
 *     alarm that fires on recovery is an alarm that gets ignored.
 *
 * So the deltas are REPORTED, not gated. They are carried into the alert line beside the
 * verdict precisely because the point of 6.17 is that they look fine while the data rots —
 * printing them next to a freshness failure is the evidence, not the trigger. Setting limits
 * for them is a separate decision, needs the owner, and needs the distribution above.
 *
 * `data_age_s` gates because it is the one limit the owner has actually set: 30 s, 6.17.
 */
export function guard(lag) {
  const f = lag && lag.freshness;
  // Fail-closed, three ways. An absent freshness block is itself a failure to measure, and a
  // report that cannot say how old its data is must not be readable as healthy.
  if (!f) return { healthy: false, tripped: 'freshness_missing', value: null, limit: null, why: 'the lag report carries no freshness reading; a report that cannot say how old the data is must not be read as healthy' };
  if (f.unknown) return { healthy: false, tripped: 'data_age_s', value: null, limit: f.alert_threshold_s, why: 'the newest ingested block\'s timestamp could not be read — unknown is not healthy (OWNER_RULES 6.17)' };
  if (f.stale) return { healthy: false, tripped: 'data_age_s', value: f.data_age_s, limit: f.alert_threshold_s, why: `${f.label} — the newest ingested block's timestamp is ${f.data_age_s}s behind the server clock (OWNER_RULES 6.17)` };
  return { healthy: true, tripped: null, value: f.data_age_s, limit: f.alert_threshold_s, why: null };
}

/**
 * THE ALERT — OWNER_RULES 6.17, "Alert above 30 s."
 *
 * Returns the line to log, or **null** when there is nothing to say. It lives here rather than
 * inline in the heartbeat for one reason: REPORTING_RULES 7. An alert that cannot be called
 * from a test is an alert nobody has ever seen fire.
 *
 * The block deltas ride along in the line deliberately. They are not what tripped it — they
 * cannot trip it (see `guard()`) — they are the EVIDENCE, because the whole finding behind
 * 6.17 is that they read "0 behind" while the data rots. Printing them beside the failure is
 * what makes the log line self-explaining a month from now.
 */
export function alertLine(lag, health) {
  const h = health || chainHealthMessage(lag, Date.now() / 1000);
  if (h.healthy) return null;
  return 'ALERT chain freshness ' + JSON.stringify({
    tripped: h.tripped,
    data_age_s: h.data_age_s,
    limit: h.alert_threshold_s,
    head_block: h.block,
    head_ts_source: h.head_ts_source,
    label: h.label,
    why: h.why,
    // these are the numbers that said "fine" through a 37-minute backlog
    block_deltas: {
      engine_behind_blocks: (lag && lag.engine_behind_blocks) ?? null,
      enrich_backlog_blocks: (lag && lag.enrich_backlog_blocks) ?? null,
      ingest_to_enrich_blocks: (lag && lag.ingest_to_enrich_blocks) ?? null,
    },
  });
}

/**
 * The CONTRACT-additive message the engine broadcasts and the trader relays, so the browser
 * is TOLD the verdict and the wording instead of recomputing either.
 */
export function chainHealthMessage(lag, nowS) {
  const f = (lag && lag.freshness) || freshness({ nowS });
  const g = guard(lag);
  return {
    type: 'chain_health',
    v: 1,
    /* DELIBERATELY `server_ts`, NOT `ts`.
     *
     * Every other message on this wire carries a CHAIN second in `ts`, and the browser feeds
     * `ts` into its clock-skew estimate, which takes the NEWEST value it is offered
     * (web/app/src/store.js clock()). This message's second is the SERVER's. Putting it in
     * `ts` would hand the page a wall second during exactly the incident where the chain
     * second is behind it — the skew would snap to 0, and every token's displayed age would
     * jump forward by the whole backlog. The message that exists to report the lag would have
     * created a second, larger, invisible one. It is named so it cannot be read as a chain
     * second by anything that assumes `ts` is one. */
    server_ts: Math.round(nowS),
    block: f.head_block,
    head_ts: f.head_ts,
    head_ts_source: f.head_ts_source,
    data_age_s: f.data_age_s,
    alert_threshold_s: f.alert_threshold_s,
    stale: f.stale,
    unknown: f.unknown,
    label: f.label,
    healthy: g.healthy,
    tripped: g.tripped,
    why: g.why,
  };
}
