/**
 * THE BYTECODE-FAMILY COMPONENT OF THE LAUNCH-TIME SCAM SCORE.
 * (OWNER_RULES 3.21e, owner ruling 1, 2026-09-27. Measured by task AY §9.)
 *
 * WHAT IT ASKS. Not "who launched this" — that is AF's question (`launchscam.js` component 1,
 * keyed on the creation tx's `to`) — but **"how many identical contracts came before this one,
 * and how did they end?"** A token's `bytecode_hash` is the hash of its deployed code, so a
 * family is a set of byte-identical contracts: a template, mass-produced.
 *
 * WHY IT IS A SEPARATE COMPONENT AND NOT A BETTER VERSION OF AF's. Measured on the same labels
 * and the same denominator, the two flags **do not overlap at all** — and it is structural, not
 * luck: **every one of AF's 4,950 flagged tokens is a bytecode SINGLETON** (VERIFIED, 4,950 of
 * 4,950 = 100.00%). AF fires on bespoke one-off contracts; this fires on mass-produced ones.
 * They are disjoint by construction, which is why the ruling unions them instead of replacing one.
 *
 * THE UNION IS AN `OR` OF TWO FLAGS, NOT A RE-WEIGHTING — AND THAT IS DELIBERATE.
 * OWNER_RULES 3.21d approves `FLAG_AT = 75` and the hand-set weights as **unfitted by design**,
 * and forbids retuning before a 7-day live review. Folding a family term into the 0-100 score
 * would BE a retune: it would move the score of every token in a big family and change what 75
 * means. So the score is left exactly as it was, this component carries its own threshold, and
 * `flagged` becomes the union. The two halves stay separately readable on the page, which is also
 * what 3.21d asks for ("the page shows the score AND its components").
 *
 * THE THRESHOLD, AND WHY THIS TIER. `known_prior_siblings >= 100` AND
 * `family_prior_bad_rate >= 0.99` — the tier OWNER_RULES 3.21e quotes: **3.041% flagged, 99.16%
 * precision, 32.92% recall on 337,481 launches** (AY §9; reproduced here at 3.283% / 98.92% /
 * 35.14% on 340,335, the same measurement three days later on a bigger chain).
 *
 * BASE-RATE HONESTY (OWNER_RULES 3.21b, and the ruling records it explicitly).
 * The lift is **3.05x over the MATCHED baseline** — the bad rate inside the population that is
 * scoreable at all, measured **32.40%** — and NOT 8.13x over the chain-wide 12.17%. Quoting the
 * chain figure inflates the ratio 2.66x. A 5-seed permutation control that breaks the
 * token<->family link returns **lift 1.00x**, which is the test the sniper-wallet input of 3.21b
 * failed and this one passes.
 *
 * BLOCK-BOUNDED, STRICTLY (OWNER_RULES 6.5). A sibling counts only if **its fate was decided at a
 * block strictly below this token's creation block**. Two facts make that sufficient rather than
 * merely necessary: a token cannot carry a fate before it exists, so `decided_block >=
 * deploy_block` and "deployed earlier" is implied by "decided earlier" — VERIFIED, 0 violations
 * of 223,616 launches carrying both. Nothing here reads a timestamp; the cached
 * `state_snapshot.deploy.bytecode.history` blob on the signal IS timestamp-bounded and under-reports
 * the same family's rug rate ~12x (AY §9), so it is never read.
 *
 * WHAT IT REFUSES TO ANSWER (OWNER_RULES 6.7a — unknown is explicit, never a fabricated zero).
 * **75.15% of launches have fewer than 25 prior fated siblings and are NOT SCOREABLE.** They
 * report `unknown`, and unknown never flags. A family of one is not evidence of innocence and
 * must not be scored as though it were: a zero here would read as "we checked the family and it
 * is clean" about a token that has no family to check.
 */

/** The tier OWNER_RULES 3.21e quotes. Named constants so the page and the test read the same two. */
export const FAMILY_MIN_PRIOR_SIBLINGS = 100;
export const FAMILY_MIN_PRIOR_BAD_RATE = 0.99;
/** Below this a family has no usable rate at all and the answer is `unknown`, never 0. */
export const FAMILY_MIN_SCOREABLE = 25;

/** Same shape as `launchscam.js`'s, so a caller cannot tell the two components apart by type. */
export function unknown(why) { return { value: null, known: false, flagged: false, why }; }

/**
 * Score one launch's template family.
 *
 * @param {{prior_known:number, prior_bad:number, family_size:number}|null} fam
 *        Prior siblings whose fate was decided BEFORE this token's creation block, and how many
 *        of them are `rugged` or `lp_trim` (the same "bad" definition AF uses, so the union's
 *        precision is measured against one label and not two).
 * @param {{minPriorSiblings:number, minPriorBadRate:number}} [o]
 * @returns {{known:boolean, flagged:boolean, value:object|null, why:string, display:string|null}}
 */
export function familyComponent(fam, o = {}) {
  const minN = Number.isFinite(o.minPriorSiblings) ? o.minPriorSiblings : FAMILY_MIN_PRIOR_SIBLINGS;
  const minR = Number.isFinite(o.minPriorBadRate) ? o.minPriorBadRate : FAMILY_MIN_PRIOR_BAD_RATE;

  if (!fam || !Number.isFinite(fam.prior_known) || !Number.isFinite(fam.prior_bad)) {
    return unknown('no bytecode-family rollup row for this contract — UNKNOWN, not a clean family');
  }
  if (fam.prior_known < FAMILY_MIN_SCOREABLE) {
    return unknown(`this contract's bytecode has only ${fam.prior_known} earlier copy/copies with a known fate, `
      + `below the ${FAMILY_MIN_SCOREABLE} needed for any rate at all — UNKNOWN (6.7a), not scored as clean`);
  }
  const rate = fam.prior_bad / fam.prior_known;
  const flagged = fam.prior_known >= minN && rate >= minR;
  /* THE SENTENCE THE OWNER SPECIFIED, VERBATIM in shape:
   * "template family: N copies, X% rugged before this one". `N` is the number of earlier copies
   * whose fate is KNOWN — not the family's total size — because the percentage is a share of that
   * number and a reader who is shown a different denominator cannot re-divide it by hand. */
  const display = `template family: ${fam.prior_known} copies, ${(100 * rate).toFixed(1)}% rugged before this one`;
  return {
    known: true, flagged,
    value: { prior_known: fam.prior_known, prior_bad: fam.prior_bad, rate,
      family_size: Number.isFinite(fam.family_size) ? fam.family_size : null,
      bytecode_hash: fam.bytecode_hash ?? null,
      threshold_siblings: minN, threshold_bad_rate: minR },
    display,
    why: `${display} (${fam.prior_bad} of ${fam.prior_known} byte-identical contracts deployed before this `
      + `one already carry a rugged/lp_trim label${flagged ? '' : `; below the ${minN}-copy / `
      + `${(100 * minR).toFixed(0)}% bar, so it does not flag`}). `
      + `Measured against the 32.40% bad rate of the population this is scoreable on, not the 12.17% chain-wide rate (3.21b).`,
  };
}
