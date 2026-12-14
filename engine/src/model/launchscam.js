/**
 * THE LAUNCH-TIME SCAM SCORE.  (OWNER_RULES 3.21, 3.21a, 3.21b.)
 *
 * WHAT IT IS FOR, exactly. A token whose launch-time scam score is high **stays VISIBLE**, carries
 * a red "scam launch" label **with its evidence**, gets **NO forecast**, is **NEVER traded**, and
 * gets a "What changed" line at launch (3.21). The "no forecast" here is a **REFUSAL published as
 * the label** — it must never be confused with the withhold (3.5/3.17.1) or with `data_delayed`
 * (6.18). Those hide a number; this one states a finding.
 *
 * WHEN IT RUNS: **at block 0**, from the creation transaction, before any trade exists (3.21a).
 * That is the whole point — a detector that needs the rug to have happened is a historian.
 *
 * THE INPUTS, and which of them are actually knowable at block 0
 * -------------------------------------------------------------
 * 3.21 lists six. Three and a half of them exist at block 0 and the rest do not, and this module
 * says so rather than filling the gap (OWNER_RULES 6.7a — *unknown is explicit, never a fabricated
 * zero*):
 *
 *   1. launcher reputation           — YES, from `apts.af_token_launch` bounded to `< block`
 *   2. wallets ETH-funded in the tx  — YES, decoded from the creation tx input
 *   3. tokens airdropped at birth    — YES, same decode
 *   4. `0xdead` share vs deployer    — YES, same decode, against the read total supply
 *   5. deployer-owned removable LP   — **NO.** goon's pool is created **12 blocks later**. At
 *                                      block 0 it does not exist. Reported `unknown`.
 *   6. early buyers' prior rugs      — **NO.** There are no buyers at block 0. Reported `unknown`,
 *                                      and when it IS computed later it is BASE-RATE NORMALISED.
 *
 * WHY 6 IS NORMALISED, in the owner's own numbers (3.21b)
 * ------------------------------------------------------
 * Wallet `0xe71a69f4…b84a` is early on **87.7% of the 14,155 launches it touches**. It is a
 * high-frequency sniper: being early is its entire strategy, so its presence carries almost no
 * information. Its 1.70× enrichment for hitting +50% is a candidate **pump** signal, not a scam
 * marker. **A wallet that is early on everything is early on the scams too.** So an early-buyer
 * input is only ever used as `observed_rate / that wallet's own base rate`, and
 * `earlyBuyerEnrichment()` below REFUSES to score a wallet whose base rate is unknown rather than
 * defaulting it to the chain average — defaulting is how the whole chain gets flagged.
 *
 * Symmetrically, component 1 is an **enrichment over the chain's rug rate at the same block**, not
 * a raw rate: 13.71% of launches before goon's block already carry a rug label, so a launcher at
 * 20% is unremarkable and only a launcher far above the baseline is evidence.
 */

import { BURN_ADDRESSES } from './creationtx.js';

export const UNKNOWN = null;

/** Evidence that is absent, stated as such. Never 0, never [] (OWNER_RULES 6.7a). */
export function unknown(why) { return { value: UNKNOWN, known: false, why }; }
export function known(value, why) { return { value, known: true, why }; }

export class LaunchScamError extends Error {
  constructor(msg) { super(msg); this.name = 'LaunchScamError'; this.code = 'APTS_LAUNCH_SCAM'; }
}

/* ------------------------------------------------------------- component 1: the launcher */

/**
 * Launcher reputation as an ENRICHMENT over the chain baseline at the same block.
 *
 * @param {{rugged:number, fate_known:number}} launcher  prior tokens through this launcher
 * @param {{rugged:number, fate_known:number}} baseline  ALL prior launches at the same block
 * @param {number} minN  below this the launcher has no track record and the answer is unknown
 */
export function launcherEnrichment(launcher, baseline, { minN = 25 } = {}) {
  if (!launcher || !Number.isFinite(launcher.fate_known) || launcher.fate_known < minN) {
    return unknown(`launcher has ${launcher?.fate_known ?? 0} prior launches with a known fate, below the ${minN} needed for a rate`);
  }
  if (!baseline || !baseline.fate_known) return unknown('no chain baseline available at this block');
  const rate = launcher.rugged / launcher.fate_known;
  const base = baseline.rugged / baseline.fate_known;
  if (!(base > 0)) return unknown('chain baseline rug rate is 0; an enrichment would divide by zero');
  return known({ rate, base, ratio: rate / base, n: launcher.fate_known },
    `${launcher.rugged}/${launcher.fate_known} = ${(100 * rate).toFixed(2)}% of this launcher's prior tokens `
    + `carry a rug label, against a chain baseline of ${(100 * base).toFixed(2)}% at the same block `
    + `(${(rate / base).toFixed(2)}x)`);
}

/* ------------------------------------------------------- components 2-4: the creation tx */

/**
 * Turn a decoded creation payload into the three block-0 facts.
 *
 * `decoded.eth_funded === null` means the payload could not be accounted for. That is UNKNOWN and
 * it stays unknown; it does NOT become "0 wallets funded" (the AF rail: *never invent a caller*).
 */
export function creationFacts(decoded, { totalSupplyRaw = null, deployer = null } = {}) {
  if (!decoded || typeof decoded !== 'object') throw new LaunchScamError('creationFacts: a decoded payload is required');
  const dep = deployer ? String(deployer).toLowerCase() : null;
  const burn = new Set(BURN_ADDRESSES);

  const funded = decoded.eth_funded === null
    ? unknown(decoded.eth_funded_why)
    : known({ count: decoded.eth_funded.length,
              total_wei: decoded.eth_funded.reduce((a, b) => a + b.wei, 0n),
              addresses: decoded.eth_funded.map((x) => x.address) },
            decoded.eth_funded_why);

  let air = unknown(decoded.airdrop_why);
  let burnShare = unknown('the airdrop could not be decoded, so no share can be computed');
  let keptShare = unknown('the airdrop could not be decoded, so no share can be computed');

  if (decoded.airdrop !== null) {
    const fresh = decoded.airdrop.filter((x) => !burn.has(x.address) && x.address !== dep);
    air = known({ count: fresh.length, addresses: fresh.map((x) => x.address),
                  total: fresh.reduce((a, b) => a + b.amount, 0n) },
      `${fresh.length} wallets receive tokens inside the creation transaction `
      + `(of ${decoded.airdrop.length} recipients; burn addresses and the deployer excluded)`);

    if (totalSupplyRaw !== null && totalSupplyRaw > 0n) {
      const S = BigInt(totalSupplyRaw);
      const toBurn = decoded.airdrop.filter((x) => burn.has(x.address)).reduce((a, b) => a + b.amount, 0n);
      const handedOut = decoded.airdrop.reduce((a, b) => a + b.amount, 0n);
      const kept = S - handedOut;                       // whatever the creation tx did not distribute
      const pct = (v) => Number((v * 1000000n) / S) / 1e6;
      burnShare = known(pct(toBurn), `${pct(toBurn) * 100}% of total supply sent to a burn address in the creation tx`);
      keptShare = kept < 0n
        ? unknown('distributed more than the read total supply; the supply or the decode is wrong, so the share is unknown')
        : known(pct(kept), `${(pct(kept) * 100).toFixed(2)}% of total supply is not distributed by the creation tx and stays with the deployer`);
    } else {
      burnShare = unknown('total supply was not read, so a share of supply cannot be computed (OWNER_RULES 6.1: never a default)');
      keptShare = unknown('total supply was not read, so a share of supply cannot be computed (OWNER_RULES 6.1: never a default)');
    }
  }
  return { funded, airdropped: air, burn_share: burnShare, deployer_kept_share: keptShare };
}

/* ------------------------------------------------ component 6: early buyers, NORMALISED */

/**
 * One early buyer's contribution, DIVIDED BY ITS OWN BASE RATE.  (OWNER_RULES 3.21b.)
 *
 * @param {{early_tokens:number, tokens_touched:number, rugged_when_early:number}} w
 * @returns enrichment over the chain, or UNKNOWN — never a default
 *
 * The refusal on an unknown base rate is the load-bearing line. Substituting the chain average for
 * a wallet we have not measured is precisely what flags the whole chain: every launch has some
 * early buyer, so a feature that scores an unmeasured wallet at the population mean scores every
 * launch at the population mean and separates nothing.
 */
export function earlyBuyerEnrichment(w, chainRugRate, { minTouched = 20 } = {}) {
  if (!w || !Number.isFinite(w.tokens_touched) || w.tokens_touched < minTouched) {
    return unknown(`wallet has ${w?.tokens_touched ?? 0} tokens of history, below the ${minTouched} needed for a base rate — NOT defaulted to the chain average (3.21b)`);
  }
  if (!Number.isFinite(chainRugRate) || !(chainRugRate > 0)) return unknown('no chain rug baseline');
  const earlyRate = w.early_tokens / w.tokens_touched;
  if (!(w.early_tokens > 0)) return unknown('wallet is never early; nothing to normalise');
  const rugWhenEarly = w.rugged_when_early / w.early_tokens;
  return known({ early_rate: earlyRate, rug_when_early: rugWhenEarly, ratio: rugWhenEarly / chainRugRate,
                 n_early: w.early_tokens },
    `wallet is early on ${(100 * earlyRate).toFixed(1)}% of the ${w.tokens_touched} tokens it touches; `
    + `of those, ${(100 * rugWhenEarly).toFixed(1)}% carry a rug label against a chain baseline of `
    + `${(100 * chainRugRate).toFixed(2)}% (${(rugWhenEarly / chainRugRate).toFixed(2)}x). `
    + `A wallet early on nearly everything is early on the scams too — the ratio, not the presence, is the evidence.`);
}

/* ------------------------------------------------------------------- the score */

/**
 * The weights. Deliberately small, integer, and readable — this number is PUBLISHED beside its
 * evidence, so a reader must be able to re-add it by hand. No fitted coefficients: there is no
 * labelled "scam launch" training set, and inventing one from the rug label would bake in the very
 * contamination OWNER_RULES 6.8 recorded.
 */
export const WEIGHTS = Object.freeze({
  launcher_enrichment_3x: 50,     // launcher rugs >= 3x the chain baseline, on >= 25 prior launches
  launcher_enrichment_2x: 25,
  eth_funded_cluster: 25,         // >= 10 wallets handed gas inside the creation transaction
  airdrop_fresh: 15,              // >= 10 wallets handed tokens at birth
  burn_share_high: 10,            // >= 50% of supply to 0xdead in the creation tx
});
export const FLAG_AT = 75;

/**
 * THE UNION WITH THE BYTECODE-FAMILY COMPONENT.  (OWNER_RULES 3.21e, owner ruling 1, 2026-09-27.)
 *
 * `flagged` is now `launch score >= FLAG_AT` **OR** `the template family flagged`. Two things
 * about that are deliberate and load-bearing:
 *
 *  1. **THE SCORE IS NOT TOUCHED.** 3.21d approves `FLAG_AT = 75` and the weights above as
 *     *unfitted by design* and forbids retuning before a 7-day live review. Adding a family term
 *     to the 0-100 score would move every big-family token's score and silently redefine what 75
 *     means — that is a retune wearing a union's name. So the score stays AF's, the family carries
 *     its own threshold (`bytecodefamily.js`), and the two are OR'd.
 *  2. **ONE REFUSAL, NOT TWO.** `scam_launch` already exists as a reason in
 *     `trader/src/forecastvisibility.js` and it already means "we looked at this token's birth and
 *     we are refusing it, here is why". A family hit is that same statement with different
 *     evidence, so it reuses that reason and does NOT create a second one — and it is not folded
 *     into `model_update`, `data_delayed`, `under_review` or `token_fate`, each of which means
 *     something else. `flagged_by` says WHICH half fired, which is what the page needs to print
 *     the right evidence; the REASON the reader is given is the same one either way.
 *
 * The two halves are disjoint in the measurement — all 4,950 AF hits are bytecode singletons,
 * overlap 0 — so the union's recall is very nearly the sum: **99.23% precision at 51.27% recall**
 * against AF's 15.5% alone (VERIFIED on 340,335 launches; the ruling quotes 99.41% / 49.31% from
 * AY's measurement of 337,481 three days earlier).
 *
 * @param {object} input
 * @param {{known:boolean, flagged:boolean, value:object|null, why:string, display:string|null}}
 *        [input.family]  from `bytecodefamily.js familyComponent()`. ABSENT means UNKNOWN, and
 *        unknown never flags (6.7a) — it must not be passed as a clean family.
 * @returns {{score:number, flagged:boolean, flagged_by:Array<string>, af_flagged:boolean,
 *            family:object|null, max_possible:number, components:Array, unknowns:Array,
 *            evidence:object}}
 */
export function scoreLaunch(input) {
  const { launcher, facts, token, deployer_address, launcher_address, family } = input;
  const components = [];
  const unknowns = [];
  const add = (name, points, why) => components.push({ name, points, why });

  // 1. launcher reputation
  if (launcher && launcher.known) {
    const { ratio } = launcher.value;
    if (ratio >= 3) add('launcher_reputation', WEIGHTS.launcher_enrichment_3x, launcher.why);
    else if (ratio >= 2) add('launcher_reputation', WEIGHTS.launcher_enrichment_2x, launcher.why);
    else add('launcher_reputation', 0, launcher.why);
  } else unknowns.push({ name: 'launcher_reputation', why: launcher?.why ?? 'not supplied' });

  // 2. wallets funded with ETH inside the creation transaction
  if (facts.funded.known) {
    const n = facts.funded.value.count;
    add('eth_funded_wallets', n >= 10 ? WEIGHTS.eth_funded_cluster : 0,
      `${n} wallets were handed ETH inside the creation transaction. ${facts.funded.why}`);
  } else unknowns.push({ name: 'eth_funded_wallets', why: facts.funded.why });

  // 3. tokens airdropped to wallets at birth
  if (facts.airdropped.known) {
    const n = facts.airdropped.value.count;
    add('airdropped_holders', n >= 10 ? WEIGHTS.airdrop_fresh : 0, facts.airdropped.why);
  } else unknowns.push({ name: 'airdropped_holders', why: facts.airdropped.why });

  // 4. the burn share
  if (facts.burn_share.known) {
    add('burn_share', facts.burn_share.value >= 0.5 ? WEIGHTS.burn_share_high : 0, facts.burn_share.why);
  } else unknowns.push({ name: 'burn_share', why: facts.burn_share.why });

  // 5 & 6 — not knowable at block 0, and said so rather than scored as 0 (OWNER_RULES 6.7a)
  unknowns.push({ name: 'deployer_removable_liquidity',
    why: 'no pool exists at block 0 — goon\'s is created 12 blocks later. UNKNOWN at launch, not zero.' });
  unknowns.push({ name: 'early_buyer_prior_rugs',
    why: 'no buyers exist at block 0. UNKNOWN at launch; when computed later it is base-rate normalised (3.21b).' });

  /* 7. THE TEMPLATE FAMILY (OWNER_RULES 3.21e). It is recorded as a component with **0 points**
   *    — it is not part of the score by design (see the note above) — so the page lists it as
   *    evidence beside the scored components while the score itself is unmoved. An unknown family
   *    goes on the `unknowns` list exactly like components 5 and 6, and never flags. */
  const fam = family && typeof family === 'object' ? family : null;
  if (fam && fam.known) add('template_family', 0, fam.why);
  else unknowns.push({ name: 'template_family',
    why: fam?.why ?? 'no bytecode-family rollup row for this contract — UNKNOWN, not a clean family (6.7a)' });

  const score = components.reduce((a, c) => a + c.points, 0);
  const max_possible = WEIGHTS.launcher_enrichment_3x + WEIGHTS.eth_funded_cluster
    + WEIGHTS.airdrop_fresh + WEIGHTS.burn_share_high;

  /* THE UNION. `af_flagged` is the score's own verdict, unchanged; `family_flagged` is the
   * template family's; `flagged` is the OR, and `flagged_by` names which half fired so the label
   * can show the evidence that actually carried it. */
  const af_flagged = score >= FLAG_AT;
  const family_flagged = Boolean(fam && fam.known && fam.flagged);
  const flagged_by = [];
  if (af_flagged) flagged_by.push('launch_score');
  if (family_flagged) flagged_by.push('template_family');

  return {
    token, score, max_possible, flagged: af_flagged || family_flagged, flag_at: FLAG_AT,
    af_flagged, family_flagged, flagged_by,
    family: fam ? { known: fam.known, flagged: family_flagged, display: fam.display ?? null,
      why: fam.why, ...(fam.value || {}) } : null,
    components, unknowns,
    evidence: {
      launcher: launcher_address ?? null,
      deployer: deployer_address ?? null,
      funded_buyers: facts.funded.known ? facts.funded.value.addresses : UNKNOWN,
      airdropped_holders: facts.airdropped.known ? facts.airdropped.value.addresses : UNKNOWN,
      burn_share: facts.burn_share.known ? facts.burn_share.value : UNKNOWN,
      deployer_kept_share: facts.deployer_kept_share.known ? facts.deployer_kept_share.value : UNKNOWN,
    },
    /* What the page shows. 3.21: visible, red, WITH its evidence, and no forecast.
     * ONE `kind`, because there is ONE refusal (3.21e): `reason` distinguishes which half fired
     * for a reader and for the 7-day precision review, and it never becomes a second refusal. */
    label: (af_flagged || family_flagged)
      ? { kind: 'scam_launch', forecast: 'refused',
          reason: af_flagged && family_flagged ? 'launch_scam_score+template_family'
            : af_flagged ? 'launch_scam_score' : 'template_family',
          family_line: family_flagged ? (fam.display ?? null) : null,
          note: 'This is a REFUSAL published as a label, not a withheld probability (3.5/3.17.1) and not data_delayed (6.18).' }
      : null,
  };
}
