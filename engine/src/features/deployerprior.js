/**
 * THE DEPLOYER PRIOR, THROUGH THE SHARED DEPLOYER FUNCTION, IDENTICALLY ON BOTH SIDES.
 * (OWNER_RULES 1.13.2, 6.6a, 6.7a)
 *
 * ── THE FAILURE THIS REPLACES ─────────────────────────────────────────────────────────────
 * BF §BF.4d, denominator 5,631 live served moments: live `prior_n == 0` on **5,631 of 5,631**,
 * training `prior_n > 0` on **1,592**. `reader.deployerHistory()` returned **0 earlier tokens on
 * 5,398 of 5,631**. Two different populations wearing one feature name — the v2.1 shape exactly
 * — and BC's model was fitted on the training one.
 *
 * ── WHY, AND IT IS NOT A BUG IN EITHER SIDE ───────────────────────────────────────────────
 * The two sides were asking about DIFFERENT ACTORS.
 *
 *  - Live, `st.deployer` came from the deploy signal's `state_snapshot.deploy.probable_deployer`
 *    — in practice `mint_tx_initiator`, the EOA that sent the MINT transaction. 6.6a records that
 *    this is a different actor from the creation transaction's sender, and that on the 141 tokens
 *    where both exist THEY DIFFER. That address does not appear in `contract_creations.deployer`
 *    at all, so a query by it correctly returns nothing — hence 0 on 5,398 of 5,631.
 *  - Training (`r3-candidates.mjs`) attributed launches using `tokens.probable_deployer`, which
 *    is one of the UNBOUNDED_FIELDS `model/deployer.js` THROWS on: it carries no block, only a
 *    wall-clock `probable_deployer_lookup_ts`, so a training row reading it reads a value that
 *    may not have existed at its own reference block.
 *
 * So one side asked about an actor with no enumerable history and the other asked a field it was
 * forbidden to read. **Recalibration cannot fix a difference of experiment (3.9).**
 *
 * ── THE ONE RULE, AND ITS DECLARED COVERAGE ───────────────────────────────────────────────
 * A prior is a statement about a POPULATION, so the feature exists only where the population can
 * be ENUMERATED as of the reference block. It can, exactly and cheaply, in one case:
 *
 *     the token's own deployer resolved from a `contract_creations` row with
 *     `creation_kind: 'top_level'` (source `creation_tx`, confidence `chain_fact`, 6.6a step 1),
 *     in which case `contract_creations` index `deployer_1_ts_-1` returns that deployer's other
 *     creations exactly, and the read is block-bounded like every other.
 *
 * In every other case — `creation_tx_sender`, `signal_deployer`, `signal_probable_deployer`, or
 * no resolution — the earlier-token set is **NOT ENUMERABLE from stored data**:
 * `contract_creations.deployer` is the zero address on **657,505 of 771,430 rows (85.23%)**
 * (6.6b, VERIFIED), so a query by any other actor returns a systematically incomplete set. An
 * incomplete count is not a smaller prior, it is a wrong one.
 *
 * **THEREFORE: `prior_n` and `prior_T` are `null` — UNKNOWN, never 0 — wherever the population
 * cannot be enumerated** (6.7a: "a zero that means we do not know is a lie the model learns
 * from"). `prior_known` is emitted beside them so the model can learn from the ABSENCE, which is
 * the same treatment 6.7a gives `lp_deployer_share` and the `detected_late` tokens.
 *
 * TRUNCATION IS A REFUSAL. `deployerHistory` took `limit: 50` and `token_outcomes` `limit: 400`,
 * and both silently truncated a prolific deployer into a wrong count. Here the limit is declared,
 * the read asks for one more row than the limit, and hitting it makes the answer UNKNOWN.
 *
 * WHAT IS NOT USED, AND WHY IT IS RECORDED RATHER THAN DONE. 6.6a step 1b resolves a deployer from
 * `eth_getTransactionByHash(contract_creations.tx_hash).from`, and `tx_hash` is present on 100% of
 * rows (6.6b). That would make almost every deployer a CHAIN FACT — but enumerating a deployer's
 * earlier tokens that way needs the sender of EVERY creation transaction, i.e. ~771,000 node
 * calls, which at 8.11's 20 rps is **~10.7 hours**. It is the right way to give this feature real
 * coverage and it is **PROPOSED, not started (8.10)**. The number is there so the proposal can be
 * judged rather than argued.
 */
import { SOURCES } from '../model/deployer.js';

/** Declared read limits. Hitting one makes the prior UNKNOWN rather than truncating it. */
export const MAX_EARLIER_TOKENS = 2000;
export const MAX_OUTCOME_ROWS = 20000;

/**
 * Blocks after its own reference block at which an earlier token's 300 s outcome has resolved.
 * `BPS_MAX = 10` is the maximum blocks-per-timestamp-second observed on this chain; using the
 * MAXIMUM pushes resolution LATER, i.e. admits FEWER priors, which is the direction an honest
 * as-of reconstruction must err in. Same rule as the audit and as `v2.js resolveBlock`.
 */
export const BPS_MAX = 10;
export function resolveBlock(o) {
  const dur = (o.t_hit_s > 0) ? o.t_hit_s : (o.horizon_s ?? 300);
  return o.ref_block + Math.ceil(dur * BPS_MAX);
}

/** Can this deployer resolution's earlier-token set be enumerated from stored data at all? */
export function priorIsEnumerable(resolution) {
  return Boolean(resolution && resolution.address && resolution.source === SOURCES.CREATION_TX);
}

/**
 * THE PER-DEPLOYER CACHE, AND WHY IT IS NOT AN OPTIMISATION BUT A CORRECTNESS FIX TOO.
 *
 * Without it this feature costs TWO reads per moment, and the second is a `$in` over up to
 * `MAX_EARLIER_TOKENS` token ids against `token_outcomes`. MEASURED, the hard way: a training
 * extraction over 11,182 moments of 304 tokens got through 81 tokens in 13 minutes and then made no
 * visible progress, and the token it was on had only 3,406 swaps — so the swap read was not the
 * cost. **The live engine makes the SAME query, on the same feature, inside a budget of p99 < 50 ms
 * per forecast** (task AI). A prolific deployer would blow it, silently, once its
 * `contract_creations` coverage improved.
 *
 * WHAT IS CACHED AND WHAT IS NOT. The deployer's creations and their pregate outcome rows are read
 * ONCE, at a stated block, and every per-moment answer is then computed IN MEMORY by re-applying
 * both block filters. Nothing about the as-of rule is relaxed: a creation above the moment's block
 * is excluded, and an outcome that had not resolved at the moment's block is excluded, exactly as
 * before.
 *
 * THE ONE DIRECTION IT MAY BE REUSED IN. An entry read at block `R` answers any moment at or BELOW
 * `R` exactly, because everything that existed at the moment also existed at `R` and the in-memory
 * filters remove the rest. It may NOT answer a moment ABOVE `R` — newer creations would be missing —
 * so that case re-reads. A cache that answered upwards would be a look-ahead wearing a performance
 * optimisation, which is the same trap `features/deployerof.js` records.
 *
 * AND A HAZARD THIS DOES NOT FIX, RECORDED RATHER THAN PATCHED (8.10). `token_outcomes` is a CACHE
 * that the outcome service fills ON DEMAND, so a row with a low `ref_block` can be written at any
 * later wall-clock time. The block filter is honest about the row's CONTENT and cannot be honest
 * about its EXISTENCE: whether a given earlier token had an outcome row at the moment being scored
 * depends on when somebody last asked for it. That affects both sides identically now — which is why
 * it cannot break parity — but it means `prior_n` is not strictly reproducible across days, and it is
 * the same shape of defect as `wallet_positions.status`, one layer down. **HYPOTHESIS, UNMEASURED.**
 */
export class PriorCache {
  constructor({ max = 5000 } = {}) {
    this.m = new Map();          // deployer -> { readAtBlock, creations:[{id,block}], outcomes:[row] } | {refuse}
    this.max = max;
    this.stats = { hits: 0, reads: 0, refusals: 0 };
  }

  async load(reader, deployer, asOf, collection) {
    const hit = this.m.get(deployer);
    if (hit && Number(asOf.block) <= hit.readAtBlock) { this.stats.hits++; return hit; }
    this.stats.reads++;
    const earlier = await reader.find('contract_creations', { deployer }, asOf,
      { sort: { ts: -1 }, limit: MAX_EARLIER_TOKENS + 1, projection: { _id: 1, block: 1 } });
    let entry;
    if (earlier.length > MAX_EARLIER_TOKENS) {
      this.stats.refusals++;
      entry = { readAtBlock: Number(asOf.block), refuse:
        `deployer has more than ${MAX_EARLIER_TOKENS} earlier creations; an exact count is not `
        + 'available and a truncated one is a wrong prior' };
    } else {
      const ids = earlier.map((e) => e._id).filter(Boolean);
      let outcomes = [];
      if (ids.length) {
        outcomes = await reader.find(collection, { token: { $in: ids }, ref_kind: 'pregate' }, asOf,
          { limit: MAX_OUTCOME_ROWS + 1 });
        if (outcomes.length > MAX_OUTCOME_ROWS) {
          this.stats.refusals++;
          entry = { readAtBlock: Number(asOf.block), refuse:
            `more than ${MAX_OUTCOME_ROWS} pregate outcome rows for this deployer's tokens` };
        }
      }
      if (!entry) {
        entry = {
          readAtBlock: Number(asOf.block),
          creations: earlier.map((e) => ({ id: e._id, block: Number(e.block) })),
          outcomes,
        };
      }
    }
    if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value);
    this.m.set(deployer, entry);
    return entry;
  }
}

/**
 * `{ prior_n, prior_T, prior_known, why }` as of `asOf`.
 *
 * `prior_n` / `prior_T` are null exactly when `prior_known` is 0. Nothing here shrinks anything:
 * shrinkage is the MODEL's business (`priorRate`) and mixing the two is how `dep_prior_t_rate`
 * came to mean two different quantities on the two sides (BF §BF.1).
 *
 * @param reader     an `IndexerReader`
 * @param resolution the output of `resolveDeployer` for THIS token
 * @param token      the token itself, excluded from its own prior
 * @param asOf       `{block, ts}`
 * @param collection the `token_outcomes` collection name
 * @param cache      a `PriorCache`, shared by both sides. Omitting it is correct and slow.
 */
export async function deployerPriorAsOf(reader, resolution, token, asOf, collection, cache = null) {
  const none = (why) => ({ prior_n: null, prior_T: null, prior_known: 0, why });
  if (!resolution || !resolution.address) return none('deployer unknown');
  if (!priorIsEnumerable(resolution)) {
    return none(`deployer resolved from '${resolution.source}', whose earlier-token set is not `
      + 'enumerable from stored data (contract_creations.deployer is 0x0 on 85.23% of rows)');
  }
  if (!reader || typeof reader.find !== 'function') return none('no indexer reader');

  const c = cache || new PriorCache();
  const entry = await c.load(reader, resolution.address, asOf, collection);
  if (entry.refuse) return none(entry.refuse);

  // THE AS-OF FILTERS, RE-APPLIED IN MEMORY. A creation above this moment's block did not exist yet;
  // the token itself is never its own prior.
  const ids = new Set();
  for (const e of entry.creations) {
    if (Number.isFinite(e.block) && e.block > Number(asOf.block)) continue;
    if (e.id && e.id !== token) ids.add(e.id);
  }
  if (!ids.size) return { prior_n: 0, prior_T: 0, prior_known: 1, why: null };

  let n = 0, t = 0;
  for (const o of entry.outcomes) {
    if (!ids.has(o.token)) continue;
    if (o.priced === false) continue;                       // CONTRACT §1 — unpriced rows excluded
    if (Number(o.ref_block) > Number(asOf.block)) continue; // the row's own moment is in the future
    if (resolveBlock(o) > asOf.block) continue;             // not resolved yet at this moment
    n++;
    if (o.outcome === 'T') t++;
  }
  return { prior_n: n, prior_T: t, prior_known: 1, why: null };
}

/**
 * The shrunk rate the model takes. `null` in, `null` out — a prior nobody could enumerate does
 * NOT become the base rate here, because "we do not know this deployer" and "this deployer is
 * exactly average" are different statements and only one of them is true.
 */
export function priorRate({ prior_n, prior_T }, baseRate, m) {
  if (prior_n === null || prior_n === undefined) return null;
  return (prior_T + m * baseRate) / (prior_n + m);
}
