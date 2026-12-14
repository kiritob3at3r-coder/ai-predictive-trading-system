/**
 * THE PER-WALLET PRIOR RECORD, READ AS-OF A REFERENCE BLOCK  (task AH §11)
 *
 * `walletFeatures()` in walletfeatures.js computes K1/K2 by asking `wallet_positions` directly,
 * once per 120 buyers, per forecast. Measured by task AA over 40 real tokens: p50 310 ms,
 * p90 3.4 s, max 5.2 s. v2 declares four features and never calls it. v2.2 declares eleven, two
 * of which are K1/K2, so `runDueForecasts` would pay that on every listed token on every tick.
 *
 * This file answers the same question from a pre-built record instead — see
 * `tools/build-wallet-prior.mjs` for the artifact and the rule it encodes. The short version:
 * per wallet, the ASCENDING BLOCKS AT WHICH ITS POSITIONS CLOSED, with hits accumulated along
 * them, so that
 *
 *     k = |{ i : blk[i] <= ref_block }|          h = k > 0 ? hcum[k-1] : 0
 *
 * is a binary search and is EXACTLY the aggregation's answer, not an approximation of it.
 *
 * ── WHY THE STAMP IS THE WHOLE POINT ──────────────────────────────────────────────────────
 * A per-wallet record holding a running (k, h) would be a strictly faster way to get a WRONG
 * answer: it would report what is known NOW, so a forecast at `ref_block` would be scored with
 * positions that closed after it. That is the lookahead the corrected audit removed when it
 * excluded `wallet_scores` — a whole-history snapshot read at a reference block — and nothing
 * in the arithmetic would have complained. The block on every entry is what makes this record
 * a history rather than a snapshot, and it is the reason this optimisation is allowed at all.
 *
 * ── STALENESS, AND WHY IT IS A REFUSAL RATHER THAN A SMALL ERROR ──────────────────────────
 * The artifact is `wallet_positions` as it stood at `built_to_block`. It can drift in exactly
 * two ways, and both require the wallet to TRADE:
 *
 *   1. a position closes after the build          — the record lacks an entry;
 *   2. a closed position is bought again          — `status` flips to 'open' and the full
 *                                                   computation stops counting it, while the
 *                                                   record still carries it.
 *
 * Neither can happen without a swap by that wallet, because `last_block_folded` and `status`
 * only move when one of that wallet's swaps is folded. So:
 *
 *     a wallet with no swap in (built_to_block, observed_to] has an EXACT record for every
 *     reference block at or below observed_to.
 *
 * That is the correctness argument, and it is the only one used. Every wallet the engine sees
 * trade is marked dirty and re-read (`refresh`), and until it is re-read its answer is
 * **unknown** — never the stale number. A missing feature means no forecast (OWNER_RULES); a
 * wrong feature is worse than an absent one, because it still produces a number.
 *
 * The argument leans on the engine's swap tail being complete over (built_to_block, observed_to].
 * `observedTo` is therefore set from the engine's own folded-tail cursor and never from the
 * chain tip, so a tail that falls behind makes the record refuse rather than guess.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toNum } from '../util/num.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WALLET_PRIOR_PATH = process.env.APTS_WALLET_PRIOR
  || path.join(HERE, '..', '..', 'model', 'wallet-prior-v1.bin');

/** How many wallets go into one refresh `$in`. Same shape as the query it replaces. */
export const REFRESH_CHUNK = 120;

/** 20 raw bytes of an 0x-prefixed address, or null when it is not one. */
function addrBytes(w) {
  if (typeof w !== 'string') return null;
  const s = w.startsWith('0x') || w.startsWith('0X') ? w.slice(2) : w;
  if (s.length !== 40) return null;
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i++) {
    const b = parseInt(s.substr(i * 2, 2), 16);
    if (!Number.isFinite(b)) return null;
    out[i] = b;
  }
  return out;
}

/** Number of entries in an ascending Uint32 slice that are <= v. */
function countLE(arr, lo, hi, v) {
  let a = lo, b = hi;                       // [a, b) search for the first index > v
  while (a < b) { const m = (a + b) >> 1; if (arr[m] <= v) a = m + 1; else b = m; }
  return a - lo;
}

export class WalletPrior {
  constructor(header, cols) {
    this.h = header; this.c = cols;
    /** wallet -> { blk:Uint32Array, hcum:Uint32Array, fbmax:Uint32Array } re-read since the build */
    this.overlay = new Map();
    /** wallet -> block of the swap that made it stale; cleared by `refresh` */
    this.dirty = new Map();
    /**
     * Wallets whose overlay entry was evicted to bound memory. The artifact's copy of them is
     * KNOWN to be out of date — they traded — so they must not quietly fall back to it. They
     * are refused instead, which is the same answer as `dirty` and costs 1 address rather than
     * the ~400 bytes an overlay entry costs. A rebuild of the artifact clears this.
     */
    this.staleInArtifact = new Set();
    this.overlayMax = Number(process.env.APTS_WALLET_PRIOR_OVERLAY_MAX || 200000);
    /** the block up to which the engine claims to have folded EVERY swap */
    this.observedTo = header ? header.built_to_block : null;
    this.stats = { reads: 0, wallets_read: 0, refreshed: 0, refresh_reads: 0,
      unknown_dirty: 0, unknown_stale: 0, unknown_ts_bound: 0, unknown_evicted: 0, evicted: 0 };
  }

  get available() { return !!(this.h && this.c && this.h.n_wallets > 0); }
  get builtToBlock() { return this.h ? this.h.built_to_block : null; }

  static load(file = WALLET_PRIOR_PATH) {
    if (!fs.existsSync(file)) return new WalletPrior(null, null);
    const buf = fs.readFileSync(file);
    if (buf.slice(0, 8).toString('ascii') !== 'APTSWP01') throw new Error(`${file}: not a wallet-prior artifact`);
    const hlen = buf.readUInt32LE(8);
    const header = JSON.parse(buf.slice(12, 12 + hlen).toString('utf8'));
    let o = 12 + hlen;
    // Each section is copied into its own buffer: a Uint32Array view needs a 4-aligned byte
    // offset and the sections are not padded to one. Same reason as src/history/library.js.
    const take = (Ctor, count) => {
      const bytes = count * Ctor.BYTES_PER_ELEMENT;
      const a = new Ctor(new Uint8Array(buf.subarray(o, o + bytes)).buffer);
      o += bytes;
      return a;
    };
    const nw = header.n_wallets, n = header.n_entries;
    const cols = {
      addr: take(Uint8Array, nw * 20),
      off: take(Uint32Array, nw + 1),
      blk: take(Uint32Array, n),
      hcum: take(Uint32Array, n),
      fbmax: take(Uint32Array, n),
    };
    return new WalletPrior(header, cols);
  }

  /** Index of a wallet in the sorted address table, or -1. */
  indexOf(wallet) {
    if (!this.available) return -1;
    const key = addrBytes(wallet);
    if (!key) return -1;
    const { addr } = this.c;
    let lo = 0, hi = this.h.n_wallets - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, base = mid * 20;
      let cmp = 0;
      for (let i = 0; i < 20; i++) { const d = addr[base + i] - key[i]; if (d) { cmp = d; break; } }
      if (cmp === 0) return mid;
      if (cmp < 0) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  }

  /**
   * One wallet's prior closed-position count and hit count AS OF a reference point.
   *
   * @returns {{k:number,h:number}}  measured — k may legitimately be 0
   *          | null                 UNKNOWN: this wallet's record cannot be stood behind
   */
  statsFor(wallet, asOf) {
    const ref = asOf.block, refTs = asOf.ts;
    // A wallet the engine has seen trade since its record was built may have gained a close or
    // re-opened one. Until `refresh` re-reads it, its answer is unknown, not stale.
    if (this.dirty.has(wallet)) { this.stats.unknown_dirty++; return null; }

    const ov = this.overlay.get(wallet);
    if (!ov && this.staleInArtifact.has(wallet)) { this.stats.unknown_evicted++; return null; }
    let blk, hcum, fbmax, lo, hi, validTo;
    if (ov) {
      blk = ov.blk; hcum = ov.hcum; fbmax = ov.fbmax; lo = 0; hi = ov.blk.length; validTo = ov.toBlock;
    } else {
      const i = this.indexOf(wallet);
      validTo = this.builtToBlock;
      if (i < 0) {
        // Not in the record at all. That is a MEASURED zero only if the record was complete at
        // `built_to_block` — which it was, it is a full scan of the collection — and only for a
        // reference at or below what the engine has actually observed. `k = 0` here is the same
        // answer the aggregation gives for a wallet with no closed position.
        if (!this._fresh(validTo, ref)) { this.stats.unknown_stale++; return null; }
        return { k: 0, h: 0 };
      }
      blk = this.c.blk; hcum = this.c.hcum; fbmax = this.c.fbmax;
      lo = this.c.off[i]; hi = this.c.off[i + 1];
    }
    if (!this._fresh(validTo, ref)) { this.stats.unknown_stale++; return null; }

    const k = countLE(blk, lo, hi, ref);
    if (k === 0) return { k: 0, h: 0 };
    // The full computation also carries `first_buy_ts <= asOf.ts` (BOUNDS.wallet_positions is
    // a `ts` bound). It is implied by the block bound on a chain whose ts never goes backwards,
    // and this record does not take that on trust: if any counted position opened after the
    // reference second, the implication did not hold here and the answer is unknown.
    if (Number.isFinite(refTs) && fbmax[lo + k - 1] > refTs) { this.stats.unknown_ts_bound++; return null; }
    return { k, h: hcum[lo + k - 1] };
  }

  /**
   * May the record answer for `ref`?
   *
   * A wallet's record was read at `validTo` — the artifact's fold frontier, or the block at
   * which `refresh` re-read that wallet — so it contains every close at or below `validTo`, and
   * any reference at or below `validTo` is answerable outright.
   *
   * Above `validTo` the answer rests on the engine: the wallet is not in `dirty`, so the engine
   * has not seen it trade, so nothing can have closed or re-opened for it — but that is only
   * worth anything as far as the engine has actually folded, which is `observedTo`. Beyond
   * `observedTo` nothing is observed and nothing is claimed.
   */
  _fresh(validTo, ref) {
    if (!Number.isFinite(ref)) return false;
    const a = Number.isFinite(validTo) ? validTo : -Infinity;
    const b = Number.isFinite(this.observedTo) ? this.observedTo : -Infinity;
    return ref <= Math.max(a, b);
  }

  /**
   * Prior closed-position stats for a set of wallets, as of one point in the chain.
   * Mirrors `priorClosedStats()`'s return, plus the set of wallets it refuses to answer for.
   */
  statsAsOf(wallets, asOf) {
    const stats = new Map(), unknown = new Set();
    this.stats.reads++;
    for (const w of wallets) {
      this.stats.wallets_read++;
      const s = this.statsFor(w, asOf);
      if (s === null) { unknown.add(w); continue; }
      if (s.k > 0) stats.set(w, s);
    }
    return { stats, unknown };
  }

  // ------------------------------------------------------------------ maintenance
  /**
   * Every wallet in `wallets` traded at `block`. A trade is the only thing that can close a
   * position or re-open a closed one, so these — and only these — need re-reading.
   */
  noteTrades(wallets, block) {
    if (!this.available || !Number.isFinite(block)) return;
    for (const w of wallets) {
      if (!w) continue;
      const prev = this.dirty.get(w);
      if (prev === undefined || block > prev) this.dirty.set(w, block);
    }
  }

  /** The engine has folded every swap up to `block`. */
  setObservedTo(block) {
    if (Number.isFinite(block) && (!Number.isFinite(this.observedTo) || block > this.observedTo)) {
      this.observedTo = block;
    }
  }

  /**
   * Re-read up to `max` dirty wallets and replace their records. Runs OFF the forecast path.
   *
   * The read is the same indexed shape the old per-forecast query used
   * (`wallet_1_status_1`), so its cost is known — the difference is that it is paid once per
   * wallet that trades instead of once per buyer per forecast, and never inside `makeForecast`.
   * It deliberately reads a wallet's WHOLE closed history, unbounded by the forecast's
   * reference block: what makes this leak-free is that the block lives on every entry and the
   * as-of filter is applied at READ time by `statsFor`, exactly as in the artifact.
   */
  async refresh(reader, tipAsOf, max = REFRESH_CHUNK * 4) {
    if (!this.available || !this.dirty.size) return 0;
    const take = [];
    for (const w of this.dirty.keys()) { take.push(w); if (take.length >= max) break; }
    let done = 0;
    for (let i = 0; i < take.length; i += REFRESH_CHUNK) {
      const chunk = take.slice(i, i + REFRESH_CHUNK);
      const rows = await reader.aggregateBounded('wallet_positions',
        { wallet: { $in: chunk }, status: 'closed' },
        [{ $project: { _id: 0, wallet: 1, last_block_folded: 1, realized_pnl_usd: 1, first_buy_ts: 1 } }],
        tipAsOf);
      this.stats.refresh_reads++;
      const by = new Map(chunk.map((w) => [w, []]));
      for (const r of rows) {
        const list = by.get(r.wallet);
        if (!list) continue;
        const b = toNum(r.last_block_folded), ts = toNum(r.first_buy_ts);
        if (b === null || !Number.isFinite(b) || ts === null || !Number.isFinite(ts)) continue;
        list.push([b, (typeof r.realized_pnl_usd === 'number' && r.realized_pnl_usd > 0) ? 1 : 0, ts]);
      }
      for (const [w, list] of by) {
        list.sort((a, b) => a[0] - b[0]);
        const n = list.length;
        const blk = new Uint32Array(n), hcum = new Uint32Array(n), fbmax = new Uint32Array(n);
        let run = 0, runFb = 0;
        for (let j = 0; j < n; j++) {
          run += list[j][1];
          if (list[j][2] > runFb) runFb = list[j][2];
          blk[j] = list[j][0]; hcum[j] = run; fbmax[j] = runFb;
        }
        this.overlay.set(w, { blk, hcum, fbmax, toBlock: tipAsOf.block });
        this.staleInArtifact.delete(w);
        this.dirty.delete(w);
        done++;
        // Bound the overlay. A Map iterates in insertion order, so the first key is the oldest
        // refresh. Evicting it does NOT restore the artifact's answer for that wallet — the
        // artifact is known stale for it — so the wallet is remembered as stale and refused.
        while (this.overlay.size > this.overlayMax) {
          const oldest = this.overlay.keys().next().value;
          if (oldest === undefined) break;
          this.overlay.delete(oldest);
          this.staleInArtifact.add(oldest);
          this.stats.evicted++;
        }
      }
    }
    this.stats.refreshed += done;
    return done;
  }
}
