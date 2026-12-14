/**
 * THE LAUNCH-TIME SCAM FINDING, as the serving side reads it.  (OWNER_RULES 3.21, 3.21c.)
 *
 * WHERE THE NUMBER COMES FROM, and why not from here.
 * Scoring a launch needs the creation transaction from the node (`eth_getTransactionByHash` plus
 * one `eth_call` for total supply). **That work does not belong on a serving path**, for two
 * reasons and the second is a rule:
 *   1. it would put a node round-trip between a token's admission and its first forecast; and
 *   2. OWNER_RULES 8.11 caps us at 20 req/s and 2 in flight and requires us to **pause while
 *      `data_age_s > 10 s`** — a serving path cannot pause, so a serving path must not be the
 *      thing that owes the node politeness.
 *
 * So `engine/tools/af-watch-launches.mjs` does the node work under the 8.11 budget and writes
 * `apts.af_launch_scores`. **This file only reads it** — one indexed `findOne` per token, cached.
 *
 * THREE STATES, AND THE THIRD ONE IS THE POINT (OWNER_RULES 6.7a)
 *   {flagged:true, ...}  a finding. Refuse the forecast, publish the evidence, never trade.
 *   {flagged:false}      examined, and clean. Serve normally.
 *   null                 **NOT YET SCORED.** Unknown. We do not refuse, and we do not accuse.
 *
 * A miss is cached only BRIEFLY and deliberately: a token admitted seconds after its launch may
 * be scored a moment later, and a permanent negative cache would mean the first token of every
 * launch is served as unscored forever. A hit is cached permanently, because the score is
 * computed from block 0 and cannot change.
 */

const MISS_TTL_MS = 30_000;

function makeScamLaunchStore({ col, now = () => Date.now(), missTtlMs = MISS_TTL_MS, onError = null } = {}) {
  const hits = new Map();          // token -> finding (permanent: block-0 inputs cannot change)
  const misses = new Map();        // token -> wall-clock ms of the miss (expires)
  const inflight = new Map();
  const stats = { hits: 0, misses: 0, lookups: 0, errors: 0, flagged: 0 };

  /** Synchronous read for the hot path. Never blocks; returns null (unknown) if not yet loaded. */
  function get(token) {
    return hits.get(token) || null;
  }

  /** Ask the database once, and remember. Safe to call on every sighting of a token. */
  async function prime(token) {
    if (!token) return null;
    if (hits.has(token)) return hits.get(token);
    const m = misses.get(token);
    if (m !== undefined && now() - m < missTtlMs) return null;
    if (inflight.has(token)) return inflight.get(token);

    const p = (async () => {
      stats.lookups++;
      try {
        const c = await col('af_launch_scores');
        const row = await c.findOne({ _id: token });
        if (!row) { misses.set(token, now()); stats.misses++; return null; }
        // Only the fields a public surface needs. The row also carries working columns.
        const finding = {
          flagged: row.flagged === true,
          score: row.score ?? null,
          flag_at: row.flag_at ?? null,
          /* OWNER_RULES 3.21e — THE UNION. `flagged` above is `launch score >= FLAG_AT` OR `the
           * template family flagged`, so a reader needs to know WHICH half fired: a token flagged
           * by its family may carry a score of 0, and printing "Score 0/100" beside a red refusal
           * with no further explanation would read as a bug. `family` is the evidence for that
           * half — absent means the component was unknown, which is not a clean family (6.7a). */
          af_flagged: row.af_flagged === true,
          family_flagged: row.family_flagged === true,
          flagged_by: Array.isArray(row.flagged_by) ? row.flagged_by : null,
          family: row.family ?? null,
          components: row.components ?? null,
          unknowns: row.unknowns ?? null,
          evidence: row.evidence ?? null,
          as_of_block: row.as_of_block ?? null,
          creation_tx: row.creation_tx ?? null
        };
        hits.set(token, finding); stats.hits++;
        if (finding.flagged) stats.flagged++;
        return finding;
      } catch (e) {
        /* A database error is NOT a clean token. It is an unknown, and it is not cached, so the
         * next sighting tries again. Swallowing it into `{flagged:false}` would publish "we
         * checked and it is fine" on the strength of a failed read. */
        stats.errors++;
        if (onError) onError(e);
        return null;
      } finally { inflight.delete(token); }
    })();
    inflight.set(token, p);
    return p;
  }

  return { get, prime, stats: () => ({ ...stats, cached: hits.size }), _hits: hits };
}

module.exports = { makeScamLaunchStore, MISS_TTL_MS };
