/**
 * THE NODE RATE LIMIT.  (OWNER_RULES 8.11, owner ruling 5, 2026-09-25.)
 *
 * WHY THIS FILE EXISTS, and it is not hypothetical.
 * `mirror-node` accumulated ~47 concurrent connections to this node over three weeks — **468
 * samples per 10 s, five times rh-ingest's rate** — and starved ingest into multi-hour stalls
 * while every lag guard we owned read "0 behind" (DATA_FACTS 2026-09-25, OWNER_RULES 6.13/6.17).
 * A backfill that is polite on a quiet node is still the neighbour that takes the last seat when
 * the node is busy. **We do not get to be the next one that does that.**
 *
 * THE THREE OBLIGATIONS, all enforced here and each proven to fire by a test:
 *
 *   1. **at most 20 requests/second** — a sliding one-second window, not an average. An average
 *      permits a burst that is exactly the thing that hurts.
 *   2. **at most 2 in flight** — concurrency, separately from rate. AF's first launcher census ran
 *      40 in flight at ~1,500 req/s; that is what this replaces.
 *   3. **PAUSE while `data_age_s > 10 s`** — if the chain data is falling behind, the node is the
 *      contended resource and a backfill is **the first thing that should yield**. This is the
 *      obligation with teeth: 1 and 2 bound our cost, but only 3 gets out of the way.
 *
 * **`rh-ingest` has priority, always.** Nothing here may starve it, so the pause is not a
 * courtesy that a long job may skip near the end — it is checked before every single request.
 *
 * FAIL CLOSED, in the same shape as 6.17's freshness guard: a freshness reading that cannot be
 * taken is **stale**, and stale pauses. "We could not measure it" must never mean "it is fine",
 * because the failure that makes the read fail — a node that has stopped answering — is precisely
 * the one we are yielding to.
 */

/** OWNER_RULES 8.11 — the three numbers, written once. */
export const MAX_RPS = 20;
export const MAX_IN_FLIGHT = 2;
export const PAUSE_ABOVE_AGE_S = 10;

export class NodeBudgetError extends Error {
  constructor(msg) { super(msg); this.name = 'NodeBudgetError'; this.code = 'APTS_NODE_BUDGET'; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A budget shared by every call a job makes to the node.
 *
 * @param {object} o
 * @param {() => Promise<number|null>} o.dataAgeS  reads `data_age_s`. **null means UNKNOWN, and
 *        unknown PAUSES** — see the fail-closed note above.
 * @param {number} o.maxRps, o.maxInFlight, o.pauseAboveS   overridable for tests ONLY
 * @param {(ev:object) => void} o.onPause  called each time the job yields, so a run can report it
 * @param {() => number} o.now             injectable clock, for tests
 */
export function makeNodeBudget({
  dataAgeS = async () => null,
  maxRps = MAX_RPS,
  maxInFlight = MAX_IN_FLIGHT,
  pauseAboveS = PAUSE_ABOVE_AGE_S,
  onPause = null,
  now = () => Date.now(),
  sleepImpl = sleep,
  freshnessEveryMs = 1000,
} = {}) {
  let inFlight = 0;
  let window = [];                 // request start times inside the last 1000 ms
  let lastStart = -Infinity;       // for the minimum spacing below
  let lastFreshCheck = -Infinity;
  let lastAge = null;
  const stats = { requests: 0, pauses: 0, paused_ms: 0, throttled_ms: 0, started_at: now(), last_age_s: null };

  /** OWNER_RULES 8.11 obligation 3. Returns once the chain data is fresh enough to proceed. */
  async function awaitFreshEnough() {
    for (;;) {
      const t = now();
      if (t - lastFreshCheck < freshnessEveryMs) return;          // cached; re-read at most 1/s
      let age;
      try { age = await dataAgeS(); } catch { age = null; }
      lastFreshCheck = now();
      lastAge = age; stats.last_age_s = age;
      // null = could not be read = STALE = pause. Fail closed (6.17 property 2).
      const mustPause = age === null || !(age <= pauseAboveS);
      if (!mustPause) return;
      stats.pauses++;
      const t0 = now();
      if (onPause) onPause({ data_age_s: age, reason: age === null ? 'freshness unreadable (fail-closed)' : `data_age_s ${age} > ${pauseAboveS}` });
      await sleepImpl(1000);
      stats.paused_ms += now() - t0;
      lastFreshCheck = -Infinity;                                  // force a re-read next loop
    }
  }

  /**
   * Obligations 1 and 2.
   *
   * **`inFlight` is incremented HERE, in the same synchronous step as the check that permits it.**
   * That is not a detail. The first version of this file checked `inFlight < maxInFlight` here and
   * incremented in `run()` after the `await` — so ten concurrent callers all read `inFlight === 0`
   * before any of them had incremented, and **ten went out against a cap of two.** The test caught
   * it (`D1 ... only 10 were ever in flight`). A check and the mutation it authorises must not have
   * an `await` between them; there is no lock in this runtime, only the absence of a yield point.
   */
  async function awaitSlot() {
    const minGapMs = 1000 / maxRps;
    for (;;) {
      const t = now();
      // INCLUSIVE (<=), not <. With an exclusive bound the entry made exactly 1,000 ms ago drops
      // out at the same instant a new one is admitted, so a 1,001 ms span can hold 21 requests —
      // measured, 20.34 rps against a cap of 20. Inclusive makes the cap hold over ANY 1,000 ms
      // span, which is what "at most 20 requests/second" says.
      window = window.filter((x) => t - x <= 1000);
      const spaced = t - lastStart >= minGapMs;
      if (inFlight < maxInFlight && window.length < maxRps && spaced) {
        window.push(t); lastStart = t; inFlight++; return;
      }
      const t0 = now();
      const wait = !spaced ? Math.max(1, minGapMs - (t - lastStart))
        : inFlight >= maxInFlight ? 5
          : Math.max(5, 1000 - (t - window[0]));
      await sleepImpl(wait);
      stats.throttled_ms += now() - t0;
    }
  }

  /** Run one node call under the budget. Everything a job sends goes through here. */
  async function run(fn) {
    await awaitFreshEnough();
    await awaitSlot();                 // takes the slot; `inFlight` is already incremented
    stats.requests++;
    try { return await fn(); } finally { inFlight--; }
  }

  function report() {
    const elapsed = Math.max(1, (now() - stats.started_at)) / 1000;
    return { ...stats, elapsed_s: +elapsed.toFixed(1),
      measured_rps: +(stats.requests / elapsed).toFixed(2),
      max_rps: maxRps, max_in_flight: maxInFlight, pause_above_age_s: pauseAboveS };
  }

  return { run, report, get inFlight() { return inFlight; }, get lastAge() { return lastAge; } };
}

/**
 * Wrap an rpc function so every call it makes is budgeted. A job that takes the wrapped function
 * **cannot** exceed the limits, because there is no unwrapped path for it to reach.
 */
export function budgetedRpc(rpc, budget) {
  if (!budget || typeof budget.run !== 'function') throw new NodeBudgetError('budgetedRpc: a node budget is required (OWNER_RULES 8.11)');
  return (method, params) => budget.run(() => rpc(method, params));
}

/**
 * `data_age_s` from the node itself: server wall clock minus the head block's timestamp.
 *
 * This deliberately measures the NODE's head, which is the resource under contention. It is one
 * cheap call per second at most (the budget caches it), and it is exempt from the budget's own
 * counters because a job that could not measure freshness could never decide to yield.
 */
export function nodeDataAgeReader(rpc) {
  return async () => {
    const b = await rpc('eth_getBlockByNumber', ['latest', false]);
    if (!b || !b.timestamp) return null;                      // unreadable = unknown = stale
    return Math.max(0, Math.floor(Date.now() / 1000) - Number(BigInt(b.timestamp)));
  };
}
