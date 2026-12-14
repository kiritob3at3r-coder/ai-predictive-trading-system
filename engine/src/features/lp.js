/**
 * `lp_deployer_share` / `lp_curve_share` — WHO PUT THE TOKEN'S v4 LIQUIDITY IN, as of a block.
 * One implementation, shared by serving and training.  (OWNER_RULES 1.13.2)
 *
 * Cumulative prefix sums over `liquidity_events` v4 mint/burn rows whose `amounts_raw[0] > 0`
 * (ADDS only — the question is who put the liquidity IN), in ascending block order, so the share
 * as of ANY reference block is a binary search and never a whole-history snapshot.
 *
 * Carried across from `analysis/AB-v22/r3-candidates.mjs` (lines 235-268), which is what v2.2 was
 * trained on, with two differences that are corrections rather than drift and are stated here
 * because a difference nobody writes down becomes the next parity failure:
 *
 *  1. **TRUNCATION IS A REFUSAL.** r3 read with `.limit(20000)` and summed whatever came back;
 *     a token with more v4 mint rows than that got a SILENT partial sum. Here, `to_block` is the
 *     block through which the rows are known COMPLETE, and any reference above it — or any
 *     out-of-order arrival — is UNKNOWN (6.7a). A partial sum is a wrong share that looks right.
 *  2. **THE DEPLOYER IS THE SHARED RESOLUTION** (6.6a). r3 compared `initiator` against
 *     `tokens.probable_deployer`, a field that carries no block and that `model/deployer.js`
 *     refuses to read for exactly that reason. The caller passes the resolved deployer.
 *
 * `who` is `initiator || sender`, and both sides lower-case before comparing: a checksummed
 * address would compare unequal to every candidate and publish a share of 0 — a number, not a
 * null — for a deployer who had in fact added the liquidity. That is the same trap
 * `normAddress()` exists for on the deployer side.
 */

function num(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber();
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const lc = (a) => (typeof a === 'string' && a ? a.toLowerCase() : null);

export class LpFold {
  constructor() {
    this.blk = []; this.tot = []; this.dep = []; this.curve = [];
    this.ids = new Set();
    this.to_block = null;        // complete through this block; above it the answer is UNKNOWN
    this.truncated = false;      // a row arrived out of order, or a read was cut short
    this.deployer = null;
    this.curve_contract = null;
  }

  setDeployer(a) { this.deployer = lc(a); return this; }
  setCurve(a) { this.curve_contract = lc(a); return this; }

  /**
   * Fold rows in ascending block order. `toBlock` is the block through which the CALLER can stand
   * behind completeness; `complete: false` from a capped read means the fold is truncated and
   * every answer becomes unknown.
   */
  apply(docs, toBlock, { complete = true } = {}) {
    if (complete === false) this.truncated = true;
    for (const d of docs) {
      const id = d._id ?? null;
      if (id !== null) { if (this.ids.has(id)) continue; this.ids.add(id); }
      const b = num(d.block);
      if (b === null) continue;
      let amt = 0;
      try { amt = Number(BigInt(String(d.amounts_raw?.[0] ?? '0'))); } catch { amt = 0; }
      if (!(amt > 0)) continue;
      const n = this.blk.length;
      if (n && b < this.blk[n - 1]) { this.truncated = true; continue; }
      const who = lc(d.initiator) || lc(d.sender) || null;
      this.blk.push(b);
      this.tot.push((n ? this.tot[n - 1] : 0) + amt);
      this.dep.push((n ? this.dep[n - 1] : 0) + ((this.deployer && who === this.deployer) ? amt : 0));
      this.curve.push((n ? this.curve[n - 1] : 0) + ((this.curve_contract && who === this.curve_contract) ? amt : 0));
    }
    const t = num(toBlock);
    if (t !== null && (this.to_block === null || t > this.to_block)) this.to_block = t;
    return this;
  }

  /**
   * The two shares as of `refBlock`, or `{null, null}` with a reason.
   * `tot === 0` and "we could not look" are BOTH null here, and `why` says which.
   */
  sharesAsOf(refBlock, why) {
    const no = (r) => { if (why) why[r] = (why[r] || 0) + 1; return { lp_deployer_share: null, lp_curve_share: null, why: r }; };
    if (this.truncated) return no('truncated');
    const ref = num(refBlock);
    if (ref === null) return no('no_ref_block');
    if (this.to_block === null) return no('never_folded');
    if (ref > this.to_block) return no('ref_above_fold');
    let lo = 0, hi = this.blk.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.blk[m] <= ref) lo = m + 1; else hi = m; }
    if (lo === 0) return no(this.blk.length ? 'no_add_yet_at_ref' : 'token_has_no_v4_add');
    const tot = this.tot[lo - 1];
    if (!(tot > 0)) return no('adds_sum_to_zero');
    if (why) why.measured = (why.measured || 0) + 1;
    return { lp_deployer_share: this.dep[lo - 1] / tot, lp_curve_share: this.curve[lo - 1] / tot, why: null };
  }
}
