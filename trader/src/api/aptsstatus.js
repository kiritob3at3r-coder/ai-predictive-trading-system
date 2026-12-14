'use strict';
/**
 * OWNER RULING, 2026-10-10 — A TOKEN'S STATUS COMES ONLY FROM THE APTS LABELS.
 *
 * WHY THE OLD SYSTEM HAD TO GO. The page called ROBIN "rugged" while its pool still held $41.86K
 * and 95% of its LP was burned. That verdict was the indexer's own fate system (token_fate_v3),
 * whose rule is "at least 50% of pool liquidity removed within 300 s" - and that fires when ANY
 * liquidity provider takes its OWN position back out. On ROBIN the remover was a third party who
 * had opened its own V4 position 3,710 blocks AFTER the token started trading, on a pool that was
 * not the token's main pair, and then withdrew it in full. Not a rug by any reading.
 *
 * It is not one token. Measured across the whole index: the old system calls 67,912 tokens
 * "rugged"; APTS agrees on 33,594 and does NOT on 14,544 - 21.4% of everything it calls rugged,
 * and 30.2% of those APTS has a verdict for.
 *
 * APTS's own rule (r2/rug.mjs, as fixed by ruling R3b) requires BOTH that the removal is on the
 * MAIN PAIR and that it was made by the deployer, a deployer-linked wallet, or the main pair's
 * first depositor: "Any other provider closing its own position is never evidence." That rule had
 * this exact defect once - "limb (i) accepted ANY liquidity provider closing its own position" -
 * and it was fixed there. The indexer's fate system never was.
 *
 * So this is the one source of a token's status on every user-facing page. It reads
 * apts.token_state_v4 and says what it found in plain words.
 */
const { col } = require('../db/apts');

/**
 * THE REASON IS OURS, AND IT IS WRITTEN FOR US. `rug_result.why` is the most useful sentence we
 * have - on ROBIN it is the whole proof, "the pool still holds $29,737.34 of quote right now, more
 * than the token's last buy of $7.47" - but it carries a 64-character pool hash and a reference to
 * the ruling that set the rule, and ruling 3.0 section 1.1 keeps both off a user page.
 *
 * So the content is kept and the internals are taken out: ruling references are dropped, and a
 * hash or an address is shortened the way every other address on the site is shortened.
 */
function plainReason(why) {
  if (typeof why !== 'string' || !why) return null;
  return why
    .replace(/\s*\((?:owner\s+)?ruling[^)]*\)/gi, '')
    .replace(/0x[0-9a-fA-F]{8}[0-9a-fA-F]+/g, (m) => m.slice(0, 6) + '\u2026' + m.slice(-4))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** the words a reader gets, per label we may hold */
const SAY = {
  RUG: ['Rugged', 'the people behind it pulled the money out of the pool'],
  SCAM: ['Scam', 'we found evidence this token was built to take money'],
  DUMPED: ['Dumped', 'the people behind it sold their supply into the buyers'],
  DEAD_ON_LAUNCH: ['Dead on launch', 'it never traded after its first minutes'],
  WINNER: ['Ran up', 'it reached several times its launch price'],
};

/**
 * @returns {{ state, label, what, why, labels, scam_types, checked }} - `state` is null when we
 * hold no record, which is NOT the same as "nothing happened to it" and is said as such.
 */
async function aptsStatus(token) {
  const addr = String(token || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr)) return null;
  let st = null;
  try {
    const ST = await col('token_state_v4');
    st = await ST.findOne({ _id: addr },
      { projection: { labels: 1, scam_types: 1, rug_result: 1, launch_type: 1, dead_on_launch: 1 } });
  } catch {
    return { state: null, label: null, what: null,
      why: 'our own record of this token could not be read just now', labels: [], scam_types: [], checked: false };
  }
  if (!st) {
    return { state: null, label: null, what: null,
      why: 'we hold no record for this token yet, so we are not saying anything about it',
      labels: [], scam_types: [], checked: false };
  }
  const labels = Array.isArray(st.labels) ? st.labels : [];
  const types = Array.isArray(st.scam_types) ? st.scam_types : [];

  /* the strongest thing we actually hold, in the order a reader needs to hear it */
  const order = ['RUG', 'SCAM', 'DUMPED', 'DEAD_ON_LAUNCH', 'WINNER'];
  const hit = order.find((k) => labels.includes(k) || types.includes(k));
  if (hit) {
    return { state: hit, label: SAY[hit][0], what: SAY[hit][1],
      why: types.length ? `recorded as ${types.join(', ')}` : `recorded as ${hit}`,
      labels, scam_types: types, checked: true };
  }

  /* no label. If the rug rule has actually run and cleared it, say so with its own reason. */
  const rr = st.rug_result || null;
  if (rr && rr.verdict === 'NOT_RUG') {
    return { state: 'no_label', label: 'No scam found', what: 'we checked and found no rug or scam on this token',
      why: plainReason(rr.why), labels, scam_types: types, checked: true };
  }
  return { state: 'no_label', label: 'Nothing recorded against it',
    what: 'we hold no scam or rug label for this token',
    why: rr && rr.why ? plainReason(rr.why)
      : (rr && rr.verdict ? 'our rug check found nothing against it' : 'our rug check has not produced a verdict for it yet'),
    labels, scam_types: types, checked: true };
}

module.exports = { aptsStatus, SAY };
