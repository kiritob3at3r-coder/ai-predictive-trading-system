/**
 * THE SHOAL'S PATHS ARE REAL HISTORY (OWNER_RULES 4.1, task P §1).
 *
 * What the Shoal draws is no longer a simulation of any kind, tilted or otherwise. It is the
 * ~220 most similar PAST pre-gate tokens, each one's ACTUAL 300 s price path reconstructed
 * from its own swaps, selected so the outcome mix matches the published probabilities.
 * The legend says exactly that: "past tokens like this one".
 *
 * ── SIMILARITY ────────────────────────────────────────────────────────────────────────────
 * On the SAME four block-bounded features v2 scores with, in the SAME standardised space:
 *
 *     d(a, b)² = Σ_f  |w_f| · ( (a_f − b_f) / sd_f )²
 *
 * `sd_f` and `w_f` are read out of `model/v2.json` — the model's own scale and its own
 * weights, so a feature the model barely uses barely moves the neighbourhood, and nothing
 * here introduces a second, invented notion of "alike". Every library feature was computed
 * with `block <= ref_block` by `analysis/extract2.mjs`; no timestamp comparison exists
 * anywhere in this path (OWNER_RULES 6.5), and a library row is admitted only when its
 * `ref_block` is strictly below the reference block of the forecast being made.
 *
 * A feature the LIVE token could not measure is DROPPED from the distance for that query: it
 * cannot tell two past tokens apart, and standing an imputed median in for it would silently
 * pull the neighbourhood towards the median token. A feature the PAST row is missing takes
 * v2's stored median — the same rule the model itself applies when it scores that row.
 *
 * ── WEIGHTS ───────────────────────────────────────────────────────────────────────────────
 * Every drawn path carries weight 1, and the mix is carried by HOW MANY of each outcome are
 * drawn. That is the only weighting a picture of individual paths can actually express: an
 * opacity is not a probability.
 *
 *   1. the stop/timeout split comes from the neighbourhood's OWN outcomes —
 *        p_stop    = (1 − p_target) · n_S / (n_S + n_O)
 *        p_timeout = (1 − p_target) · n_O / (n_S + n_O)
 *      so the real tokens that look like this one decide the shape of the remainder, and the
 *      split is representable by construction;
 *   2. N is the LARGEST count ≤ 220 for which every quota round(p_c · N) can be filled from
 *      the neighbours actually present. The quota of each outcome is then filled with its
 *      MOST SIMILAR members.
 *
 * So when the neighbourhood's composition already supports the published mix, N = 220 and the
 * drawn set is the 220 most similar tokens. When it does not, N falls and the set is HONESTLY
 * SMALLER — never padded, never a repeat of a shape already drawn. When N reaches 0 (an
 * outcome the model gives real weight to has no example among the neighbours at all) the
 * answer is an honest empty Shoal, and the page says so.
 *
 * ── THE ARTIFACT ──────────────────────────────────────────────────────────────────────────
 * `model/history-paths-v1.bin`, built by `analysis/build-history-paths.mjs` (READ-ONLY on
 * rhintel). Paths are already truncated at the first touch of ±50 % IN THE DATA, with the
 * terminal point exactly on the line (OWNER_RULES 4.2.2), so nothing downstream has to clip.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LIBRARY_PATH = process.env.APTS_HISTORY_PATHS
  || path.join(HERE, '..', '..', 'model', 'history-paths-v1.bin');

const LETTER = ['T', 'S', 'O'];

export class HistoryLibrary {
  constructor(header, cols) { this.h = header; this.c = cols; }

  get available() { return this.h && this.c && this.h.n > 0; }
  get n() { return this.h ? this.h.n : 0; }

  /** Load the artifact. Returns an UNAVAILABLE library (never a fake one) when it is absent. */
  static load(file = LIBRARY_PATH) {
    if (!fs.existsSync(file)) return new HistoryLibrary(null, null);
    const buf = fs.readFileSync(file);
    if (buf.slice(0, 8).toString('ascii') !== 'APTSHP01') throw new Error(`${file}: not a history-paths artifact`);
    const hlen = buf.readUInt32LE(8);
    const header = JSON.parse(buf.slice(12, 12 + hlen).toString('utf8').replace(/\0+$/, ''));
    let o = 12 + hlen;
    const n = header.n, total = header.total_points;
    // Each section is COPIED into its own buffer rather than viewed in place: a Float64Array
    // view needs an 8-aligned byte offset and the sections are not padded to that, so a view
    // throws on the second section. One 7 MB copy at start-up, once, and no alignment rules
    // to get wrong later.
    const take = (Ctor, count) => {
      const bytes = count * Ctor.BYTES_PER_ELEMENT;
      const a = new Ctor(new Uint8Array(buf.subarray(o, o + bytes)).buffer);
      o += bytes;
      return a;
    };
    const cols = {
      feats: take(Float32Array, n * 4),
      outcome: take(Uint8Array, n),
      refBlock: take(Float64Array, n),
      npts: take(Uint16Array, n),
      poff: take(Uint32Array, n),
      ptsT: take(Uint16Array, total),
      ptsM: take(Uint16Array, total),
    };
    return new HistoryLibrary(header, cols);
  }

  /** One stored path as [[t_s, mult], …]. Times are exact to 0.1 s, multiples to 1.5e-5.
   *  The scale is 65534 so that 0.5, 1.0 and 1.5 all come back EXACTLY: the anchor is exactly
   *  the reference price and a terminal point is exactly on its line. */
  pathAt(i) {
    const { ptsT, ptsM, npts, poff } = this.c;
    const o = poff[i], k = npts[i], out = new Array(k);
    for (let j = 0; j < k; j++) out[j] = [ptsT[o + j] / 10, this.h.stop_mult + ptsM[o + j] / 65534];
    return out;
  }

  /**
   * ONE MULTIPLE, PUBLISHED AT 4 DECIMALS, WITHOUT INVENTING A TOUCH.
   *
   * OWNER_RULES 4.2.2 makes "the terminal point is exactly on the line" a DATA claim: a path
   * whose last multiple equals 0.5 or 1.5 is asserting that the token actually reached ±50 %,
   * and the outcome letter is read from the same fact. So the lossy step that turns a stored
   * multiple into a published one is not cosmetic — it is allowed to change the number, and it
   * is NOT allowed to change whether the number is on a line.
   *
   * Plain `toFixed(4)` does change it. The store keeps `(mult − 0.5) · 65534` in a uint16, so
   * the three codes below the target line — 65531, 65532, 65533 — are 1.499954, 1.499969 and
   * 1.499985: all of them round HALF-UP to exactly 1.5. VERIFIED on the shipped artifact
   * (`model/history-paths-v1.bin`, n = 112,554): 3 timeout paths ran the full 300 s within
   * 5e-5 of the target and were published ending ON the target line, and 31 interior points
   * were published on a line the path never touched. That is what made
   * `test/contract-schema.test.js` fail ~3 runs in 5: it drew ~220 neighbours per forecast out
   * of 112,554, so whether a run saw one of the three was chance.
   *
   * The fix is to round TOWARDS THE INSIDE OF THE BAND whenever half-up would land on a line
   * the exact stored value is not on. The cost is at most 1e-4 of a multiple — a hundredth of
   * one percent of price, invisible at any drawing scale. The alternative cost is publishing a
   * ±50 % touch that never happened, which is a false datum, not a rounding error.
   *
   * A path that really did touch is unaffected: a true touch is stored as code 65534 (or 0),
   * which IS exactly 1.5 (or 0.5), so the guard's `exact === line` test lets it through.
   */
  publishMult(exact) {
    const hi = this.h.target_mult, lo = this.h.stop_mult;
    // The band has to be READ, never assumed (OWNER_RULES 6.1). An artifact that does not
    // declare its own band cannot be published against one, and a guard that quietly turns
    // itself off because a field was undefined is the failure this rule exists to prevent.
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) {
      throw new Error('history-paths artifact declares no target_mult/stop_mult: cannot publish a band-safe multiple');
    }
    const r = Number(exact.toFixed(4));
    if (r === hi && exact !== hi) return Number((hi - 1e-4).toFixed(4));   // never claim a target touch
    if (r === lo && exact !== lo) return Number((lo + 1e-4).toFixed(4));   // never claim a stop touch
    return r;
  }

  /**
   * The neighbourhood, and the paths drawn from it.
   *
   * @param values  {featureId: number|null} — the LIVE token's v2 feature values
   * @param model   the loaded V2Model (for sd, |w| and the per-feature median)
   * @param opts    { asOfBlock, k = 220, want = 220, pTarget }
   * @returns {{ paths, meta }} or { paths: null, meta } when the library is unavailable
   */
  draw(values, model, { asOfBlock, k = 220, want = 220, pTarget }) {
    if (!this.available) return { paths: null, meta: { source: 'unavailable', reason: 'history path library not built' } };
    const feats = model.features;
    // dims actually usable for THIS query: a feature the live token could not measure cannot
    // discriminate between past tokens and is dropped rather than imputed.
    const dims = [];
    for (let p = 0; p < feats.length && p < 4; p++) {
      const v = values[feats[p].id];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      dims.push({ p, q: v, inv: 1 / (feats[p].sd || 1), w: Math.abs(feats[p].w), med: feats[p].impute });
    }
    const { feats: F, outcome: OUT, refBlock: RB } = this.c;
    const n = this.h.n;
    // bounded max-heap of the k nearest
    const hd = new Float64Array(k), hi = new Int32Array(k);
    let size = 0;
    const sift = (i0) => {                                  // sift-down on a max-heap
      let i = i0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < size && hd[l] > hd[m]) m = l;
        if (r < size && hd[r] > hd[m]) m = r;
        if (m === i) break;
        const d = hd[i]; hd[i] = hd[m]; hd[m] = d;
        const x = hi[i]; hi[i] = hi[m]; hi[m] = x;
        i = m;
      }
    };
    for (let i = 0; i < n; i++) {
      if (!(RB[i] < asOfBlock)) continue;                   // BLOCK comparison, never a ts one
      let d = 0;
      for (const dm of dims) {
        let v = F[i * 4 + dm.p];
        if (!Number.isFinite(v)) v = dm.med;                // the model's own rule for a gap
        const z = (dm.q - v) * dm.inv;
        d += dm.w * z * z;
        if (size === k && d >= hd[0]) { d = Infinity; break; }
      }
      if (!Number.isFinite(d)) continue;
      if (size < k) {
        hd[size] = d; hi[size] = i; size++;
        let j = size - 1;
        while (j > 0) { const par = (j - 1) >> 1; if (hd[par] >= hd[j]) break;
          const t = hd[par]; hd[par] = hd[j]; hd[j] = t; const x = hi[par]; hi[par] = hi[j]; hi[j] = x; j = par; }
      } else if (d < hd[0]) { hd[0] = d; hi[0] = i; sift(0); }
    }
    const meta = { source: 'history', library_n: n, dims: dims.length, neighbours: size };
    if (size === 0) return { paths: emptyPaths(), meta: { ...meta, drawn: 0, reason: 'no past token is comparable on any measured feature' } };

    const near = Array.from({ length: size }, (_, i) => ({ i: hi[i], d: hd[i] })).sort((a, b) => a.d - b.d);
    meta.d_max = Math.sqrt(near[near.length - 1].d);
    const by = { T: [], S: [], O: [] };
    for (const q of near) by[LETTER[OUT[q.i]] || 'O'].push(q.i);
    meta.counts = { T: by.T.length, S: by.S.length, O: by.O.length };

    // the stop/timeout split comes from the neighbours' OWN outcomes
    const rest = Math.max(0, 1 - pTarget);
    const nSO = by.S.length + by.O.length;
    const pStop = nSO > 0 ? rest * (by.S.length / nSO) : rest / 2;
    const pTimeout = nSO > 0 ? rest * (by.O.length / nSO) : rest / 2;
    const mix = { T: pTarget, S: pStop, O: pTimeout };

    // N = the largest drawable count whose quotas all fit the neighbours present
    const quotaAt = (N) => {
      const q = { T: Math.round(mix.T * N), S: Math.round(mix.S * N), O: Math.round(mix.O * N) };
      let sum = q.T + q.S + q.O;
      // trim the class furthest ABOVE its share, top up the one furthest BELOW it
      while (sum > N) { let w = null, e = -Infinity;
        for (const c of LETTER) { if (!q[c]) continue; const x = q[c] / N - mix[c]; if (x > e) { e = x; w = c; } }
        if (!w) break; q[w]--; sum--; }
      while (sum < N) { let b = null, e = -Infinity;
        for (const c of LETTER) { const x = mix[c] - q[c] / N; if (x > e) { e = x; b = c; } }
        if (!b) break; q[b]++; sum++; }
      return q;
    };
    // N is accepted only when its quotas BOTH fit the neighbours present AND land the drawn
    // mix inside CONTRACT §2's 0.02. Without the second condition the rounding that trims a
    // quota back to a class's real size silently walks the mix out of tolerance — measured:
    // a neighbourhood with 3 T out of 100 against p_target 0.50 accepted N = 7 at a T share
    // of 0.429, which is 0.07 wrong. Rejecting it takes N to 6 and the share to exactly 0.5.
    const MIX_TOL = 0.02;
    let N = 0, quota = { T: 0, S: 0, O: 0 };
    for (let cand = Math.min(want, size); cand >= 1; cand--) {
      const q = quotaAt(cand);
      if (q.T > by.T.length || q.S > by.S.length || q.O > by.O.length) continue;
      if (LETTER.some((c) => Math.abs(q[c] / cand - mix[c]) > MIX_TOL)) continue;
      N = cand; quota = q; break;
    }
    if (N === 0) {
      const short = LETTER.filter((c) => mix[c] > 0 && by[c].length === 0);
      return { paths: emptyPaths(), meta: { ...meta, drawn: 0, p_stop: pStop, p_timeout: pTimeout,
        reason: `no comparable past token ended in ${short.join('/') || 'the published mix'}` } };
    }

    const t_s = [], mult = [], outcome = [];
    for (const c of LETTER) {
      const src = by[c];                                     // already in similarity order
      for (let j = 0; j < quota[c]; j++) {
        const pts = this.pathAt(src[j]);
        t_s.push(pts.map((q) => Number(q[0].toFixed(1))));
        mult.push(pts.map((q) => this.publishMult(q[1])));
        outcome.push(c);
      }
    }
    meta.drawn = mult.length;
    meta.p_stop = pStop; meta.p_timeout = pTimeout;
    meta.mix_drawn = { T: quota.T / N, S: quota.S / N, O: quota.O / N };
    meta.shortfall = N < Math.min(want, size) ? { asked: Math.min(want, size), drawn: N } : null;
    return {
      paths: { dt_s: gridOf(this.h.horizon_s), t_s, mult, outcome: outcome.join(''), source: 'history' },
      meta,
    };
  }
}

/** The axis, unchanged: CONTRACT §2's shared 0…300 s grid. Per-path times live in `t_s`. */
function gridOf(horizonS) {
  const g = []; const step = horizonS / 20;
  for (let i = 0; i <= 20; i++) g.push(Math.round(i * step));
  return g;
}
const emptyPaths = () => ({ dt_s: gridOf(300), t_s: [], mult: [], outcome: '', source: 'history' });
