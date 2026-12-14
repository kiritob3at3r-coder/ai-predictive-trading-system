/**
 * THE TOTAL ORDER ON CHAIN EVENTS.  (OWNER_RULES 6.5, 1.13.2)
 *
 * `(block, log_index)` and nothing else. This file exists so that there is exactly ONE
 * comparator in the system and no caller can invent a second one.
 *
 * WHY IT IS A FILE AND NOT A ONE-LINER
 * ------------------------------------
 * `{ts: 1}` is not a total order on this chain: ~10 blocks share one timestamp second, so a
 * `ts` sort leaves the order inside a second to whatever Mongo happens to return. Task BF
 * reproduced the consequence to the digit (status/BF-parity-flooring-tradeable.md §BF.4a): the
 * training extraction folded a token's swaps in `(block, log_index)` order, the live engine
 * folded them in `ts` order (`indexer.js:321`) and then in `enrich_seq` ARRIVAL order for the
 * live tail (`engine.js:585`), the two orderings picked different base prints, and
 * `ln(p1/p0) = 0.033559890738705` was exactly the `momentum_ln` gap observed at three separate
 * moments of one token. `momentum_ln` mismatched on 2,005 of 5,463 comparable moments.
 *
 * ARRIVAL ORDER IS NOT A BUG WE CAN FORBID, IT IS A FACT WE MUST ABSORB.
 * The live swap tail is `enrich_seq` (arrival), because a block-ordered tail reads rows that
 * `rh-enrich` has not written a token onto yet and moves its cursor past them forever
 * (`indexer.js swapsSinceSeq`). So rows genuinely arrive out of block order live, and they
 * never do in training. A fold that merely *refused* late rows would therefore be a fold that
 * works in training and not in production — the exact asymmetry 1.13.2 exists to remove.
 * `FeatureFold` instead INSERTS each row at its ordered position, so the fold's answer at any
 * reference point is a function of the SET of swaps it holds and not of the order they arrived
 * in. That is the property that makes training and serving agree by construction.
 */

/** Sort key of one normalised swap. `log_index` is 0 when the row does not carry one. */
export function orderKey(s) {
  return [Number(s.block), Number(s.log_index) || 0];
}

/** The ONE comparator. Ascending `(block, log_index)`. */
export function cmpOrder(a, b) {
  const ab = Number(a.block), bb = Number(b.block);
  if (ab !== bb) return ab - bb;
  return (Number(a.log_index) || 0) - (Number(b.log_index) || 0);
}

/** True when `(block, log_index)` of `s` is at or before the reference point. */
export function atOrBefore(s, ref) {
  const sb = Number(s.block), rb = Number(ref.block);
  if (sb !== rb) return sb < rb;
  // A reference point with no log_index means "the whole block": every row in it is at or
  // before it. That is the moment the engine publishes today (the anchor is a block), and it is
  // stated here rather than left to a `|| 0` that would silently mean "log_index 0".
  if (ref.log_index === null || ref.log_index === undefined) return true;
  return (Number(s.log_index) || 0) <= Number(ref.log_index);
}

/** The Mongo sort document for every read of a block-stamped event log. */
export const SORT_BLOCK_ORDER = Object.freeze({ block: 1, log_index: 1 });
