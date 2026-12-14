/**
 * ONE DEPLOYER RESOLUTION FOR BOTH SIDES, WITH A CACHE.  (OWNER_RULES 6.6a, 1.13.2)
 *
 * `model/deployer.js` already holds the RULE and already says why it exists. What did not exist
 * was a single place that CALLS it, so the serving path had its own inline version and the
 * training extractors had two more:
 *
 *   `state/hydrate.js:32`   `st.deployer = depAddr(dep.deployer) ?? depAddr(dep.probable_deployer)`
 *   `engine.js:422`         the same two lines again
 *   `AB-v22/r2-tokenpass.mjs:77`  `tokens.probable_deployer` — an UNBOUNDED_FIELD that
 *                                 `resolveDeployer` THROWS on, because it carries no block
 *   `AB-v22/r3-candidates.mjs`    the same field again, for the LP share and the prior
 *
 * Four implementations of "who deployed this token", one of which reads a field the rule forbids.
 * That is the population difference BF measured on the deployer prior (§BF.4d) and it is why
 * `lp_deployer_share` and `dep_buy_share` were comparing different actors' shares.
 *
 * WHAT THIS ADDS BEYOND A CALL: one node round-trip, ON THE ROWS WHERE IT IS THE DIFFERENCE
 * BETWEEN AN ADDRESS AND A NULL. 6.6a step 1b resolves the deployer from
 * `eth_getTransactionByHash(contract_creations.tx_hash).from`, `tx_hash` is present on 100% of
 * rows and `contract_creations.deployer` is `0x0` on 85.23% of them (6.6b), so without the
 * round-trip the deployer is unknown on most tokens and `has_dep`, `dep_buy_share` and
 * `lp_deployer_share` go with it. `readDeployerEvidence`'s own `needTx` decides when to pay:
 * only when the stored row cannot already answer.
 *
 * The result is cached per token because a creation transaction cannot change. The cache is
 * keyed by token ALONE and not by block: `resolveDeployer` is block-bounded on its EVIDENCE, and
 * a creation at block `c` is evidence for every `asOf >= c` — but it would THROW for an `asOf`
 * below `c`, so a cached entry is only handed back for a reference at or above the block the
 * evidence was resolved at, and below that the resolution is redone. A cache that silently
 * answered for an earlier block would be a look-ahead wearing a performance optimisation.
 */
import { readDeployerEvidence, resolveDeployer } from '../model/deployer.js';

export class DeployerResolver {
  /**
   * @param reader   an `IndexerReader`
   * @param fetchTx  `(txHash) => Promise<{hash,from,to,block}|null>`, or null to skip 6.6a step 1b
   * @param max      cache size
   */
  constructor(reader, { fetchTx = null, max = 20000 } = {}) {
    this.reader = reader;
    this.fetchTx = fetchTx;
    this.max = max;
    this.cache = new Map();          // token -> { resolution, atBlock }
    this.stats = { resolved: 0, cached: 0, tx_fetched: 0, threw: 0, by_source: {} };
  }

  async resolve(token, asOf) {
    const hit = this.cache.get(token);
    if (hit && Number.isFinite(asOf?.block) && asOf.block >= hit.atBlock) { this.stats.cached++; return hit.resolution; }
    let resolution;
    try {
      const before = this.stats.tx_fetched;
      const ev = await readDeployerEvidence(this.reader, token, asOf, {
        fetchTx: this.fetchTx ? async (h) => { this.stats.tx_fetched++; return this.fetchTx(h); } : null,
      });
      if (this.stats.tx_fetched > before) { /* counted */ }
      resolution = resolveDeployer(ev, asOf);
    } catch (e) {
      // A THROW here is a real answer — a look-ahead or an unbounded field was offered — and it
      // must not become a quiet null that reads as "this token has no deployer" (6.7a).
      this.stats.threw++;
      return { address: null, source: 'error', confidence: 'unknown', why: String(e && e.message ? e.message : e), refusals: [] };
    }
    this.stats.resolved++;
    this.stats.by_source[resolution.source] = (this.stats.by_source[resolution.source] || 0) + 1;
    if (this.cache.size >= this.max) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(token, { resolution, atBlock: Number(asOf.block) });
    return resolution;
  }
}
