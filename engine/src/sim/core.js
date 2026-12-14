/**
 * Simulation core (ARCHITECTURE step 3).
 *
 * Every current holder and every expected arrival is an actor with measured reflexes.
 * The price moves through the pool math (src/sim/pool.js) on every simulated trade.
 * Event-driven: the state only changes when somebody trades, which is what keeps
 * 2,000 runs × 300 s inside the CPU budget.
 *
 * Reproducibility: every draw comes from the seeded Rng, and the attribution variants
 * share one pre-drawn table (common random numbers), so the difference between two
 * variants is evidence and not noise.
 */
import { Rng, seedFromString } from './rng.js';

export const OUTCOME = { T: 'T', S: 'S', O: 'O' };

/**
 * Pre-drawn uniforms, one block per run. Every variant of the same forecast reads the
 * same slot for the same purpose, so differences between variants are not noise.
 */
export class DrawTable {
  constructor(seed, runs, slots) {
    this.runs = runs; this.slots = slots;
    this.seed = typeof seed === 'string' ? (seedFromString(seed)[0] >>> 0) : (seed >>> 0);
  }
  /** Deterministic uniform for (run, slot). No storage, so the table can be as wide as needed. */
  at(run, slot) {
    let n = (Math.imul(run + 1, 0x9E3779B1) ^ Math.imul(slot + 1, 0x85EBCA6B)) >>> 0;
    n = Math.imul(n ^ this.seed, 0xB5297A4D) >>> 0;
    n ^= n >>> 15;
    n = Math.imul(n, 0x1B56C4E9) >>> 0;
    n ^= n >>> 13;
    n = Math.imul(n, 0xC2B2AE35) >>> 0;
    n ^= n >>> 16;
    return (n >>> 0) / 4294967296;
  }
}

/** inverse normal CDF (Acklam), for turning a uniform draw into a lognormal reflex */
function probit(p) {
  if (p <= 0) p = 1e-12; if (p >= 1) p = 1 - 1e-12;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const pl = 0.02425;
  let q, r;
  if (p < pl) { q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) { q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  q = p - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

const ONE = [1];
const EV_BUY = 0, EV_SELL = 1, EV_HOLDER_DEADLINE = 2, EV_DEV = 3;

/**
 * @param {object} spec
 *   p0            starting price (USD)
 *   depthQ        effective quote depth (USD) — from the fitted pool model
 *   horizonS, targetMult, stopMult
 *   holders[]     {usd, entryPrice, exitMultMedian, exitSigma, holdS, holdSigma, neverSellP}
 *   arrivals[]    {p, lagS, lagSigma, usd}
 *   flow          {buysPerS, sellsPerS, buyUsd, sellUsd}
 *   dev           null | {usdAtP0, pDump, lagS}
 * @param {DrawTable} draws
 * @param {number} runs
 * @param {object} opts {collectPaths, pathGrid}
 */
export function simulate(spec, draws, runs, opts = {}) {
  const { p0, depthQ, horizonS, targetMult, stopMult } = spec;
  const targetPrice = p0 * targetMult;
  const stopPrice = p0 * stopMult;
  const H = spec.holders, A = spec.arrivals;
  // Trade sizes on this chain are heavy-tailed, so a mean size is not a typical size. The
  // simulation draws each size from the MEASURED distribution: its median and its log-spread.
  const F = { buySigma: 0, sellSigma: 0, ...spec.flow };
  const nH = H.length, nA = A.length;
  const collect = opts.collectPaths || 0;
  const grid = opts.pathGrid || [];
  const gN = grid.length;

  const counts = { T: 0, S: 0, O: 0 };
  let tHitSum = 0, tHitN = 0;
  // CONTRACT v1.1: what the simulation ITSELF drew for each expected arrival — the same runs
  // that produce p_target and the paths, not a separate ranking.
  const arrN = new Int32Array(nA);
  const arrLagSum = new Float64Array(nA);
  const paths = { T: [], S: [], O: [] };
  const perOutcomeCap = collect ? Math.ceil(collect * 1.6) : 0;

  // reusable buffers (no allocation inside the run loop)
  const nTimed = nH + nA + 2;
  const tT = new Float64Array(nTimed);      // holder deadlines + expected arrivals + dev
  const tKind = new Int32Array(nTimed);
  const tArg = new Float64Array(nTimed);
  const tIdx = new Int32Array(nTimed);
  const tOrder = new Int32Array(nTimed);
  const MAXFLOW = 600;
  const fbT = new Float64Array(MAXFLOW), fbU = new Float64Array(MAXFLOW);
  const fsT = new Float64Array(MAXFLOW), fsU = new Float64Array(MAXFLOW);
  const hTarget = new Float64Array(nH);   // upside exit level (Infinity when the actor exits on the way down)
  const hStop = new Float64Array(nH);     // downside exit level (0 when the actor exits on the way up)
  const hTokens = new Float64Array(nH);
  const hAlive = new Uint8Array(nH);
  const hOrder = new Int32Array(nH);
  const hOrderD = new Int32Array(nH);
  const hNegStop = new Float64Array(nH);
  const pathBuf = new Float64Array(gN);

  // slot layout in the draw table (stable across variants = common random numbers)
  const S_H = 0, S_A = 4 * nH + 8, S_F = S_A + 4 * nA + 8, S_DEV = S_F + 2400, S_PAR = S_DEV + 8;

  const sigD = spec.depthSigma > 0 ? spec.depthSigma : 0;
  const sigF = spec.flowSigma > 0 ? spec.flowSigma : 0;

  // Flow trade sizes are the hot path: a busy token draws thousands of them per run. The
  // lognormal size multiplier is therefore tabulated once over 4096 quantiles instead of
  // calling probit() per event — same distribution, a fraction of the CPU.
  const QT = 4096;
  const buyMul = sizeTable(F.buySigma, QT);
  const sellMul = sizeTable(F.sellSigma, QT);

  for (let run = 0; run < runs; run++) {
    // Parameter uncertainty: the depth and the flow rate are FITTED numbers, not known ones.
    // Each run draws them from the spread that was measured for them, so the spread of the
    // outcome distribution reflects how well the inputs are actually known.
    const Q0 = sigD ? depthQ * Math.exp(sigD * probit(draws.at(run, S_PAR))) : depthQ;
    const fMul = sigF ? Math.exp(sigF * probit(draws.at(run, S_PAR + 1))) : 1;
    let price = p0, Q = Q0;
    let nT = 0;

    // --- holders ---
    for (let i = 0; i < nH; i++) {
      const h = H[i];
      const never = draws.at(run, S_H + 4 * i + 2) < h.neverSellP;
      const mult = h.exitMultMedian * Math.exp(h.exitSigma * probit(draws.at(run, S_H + 4 * i)));
      // An exit multiple above 1 is an upside exit; below 1 it is an exit on the way down.
      // Without this split an actor whose measured exit multiple is ~1 would sell at the
      // instant of its own entry, which is not what the measurement means.
      // A measured exit multiple is realised AT the moment of exit, so it is used as an
      // upside target only. An actor whose typical exit is at or below its entry simply
      // leaves on its hold deadline, and the multiple it gets is whatever the path gives it.
      const lvl = h.entryPrice * mult;
      hTarget[i] = never || mult <= 1 ? Infinity : lvl;
      hStop[i] = 0;
      hNegStop[i] = 0;
      hTokens[i] = h.entryPrice > 0 ? h.usd / h.entryPrice : 0;
      hAlive[i] = 1;
      if (!never) {
        const hold = h.holdS * Math.exp(h.holdSigma * probit(draws.at(run, S_H + 4 * i + 1)));
        if (hold < horizonS) { tT[nT] = hold; tKind[nT] = EV_HOLDER_DEADLINE; tArg[nT] = 0; tIdx[nT] = i; nT++; }
      }
    }
    for (let i = 0; i < nH; i++) { hOrder[i] = i; hOrderD[i] = i; }
    sortIdxByFloat(hOrder, hTarget, nH);      // ascending target  → walked as the high-water mark rises
    sortIdxByFloat(hOrderD, hNegStop, nH);    // descending stop   → walked as the low-water mark falls
    let hPtr = 0, hPtrD = 0;
    let pMax = p0, pMin = p0;

    // --- expected arrivals (follow_edges) ---
    for (let j = 0; j < nA; j++) {
      const a = A[j];
      if (draws.at(run, S_A + 4 * j) >= a.p) continue;
      const lag = a.lagS * Math.exp(a.lagSigma * probit(draws.at(run, S_A + 4 * j + 1)));
      if (lag >= horizonS) continue;
      arrN[j]++; arrLagSum[j] += lag;
      tT[nT] = lag; tKind[nT] = EV_BUY; tArg[nT] = a.usd; tIdx[nT] = -1; nT++;
    }

    // --- dev dump ---
    if (spec.dev && spec.dev.usdAtP0 > 0 && draws.at(run, S_DEV) < spec.dev.pDump) {
      const lag = spec.dev.lagS * draws.at(run, S_DEV + 1); // uniform over the horizon: no measured dev-dump lag exists
      if (lag < horizonS) { tT[nT] = lag; tKind[nT] = EV_DEV; tArg[nT] = spec.dev.usdAtP0; tIdx[nT] = -1; nT++; }
    }

    for (let i = 0; i < nT; i++) tOrder[i] = i;
    sortIdxByFloat(tOrder, tT, nT);

    // --- background flow (Poisson from the measured rate, decaying on the measured profile) ---
    // Trade flow on this chain collapses after the first minute of a launch (measured: a token
    // does ~0.45 / 0.31 / 0.22 / 0.15 of its first-minute swaps in the minutes that follow), so
    // the arrival rate follows that profile instead of staying flat across the horizon.
    let nfb = 0, nfs = 0, slot = 0;
    const prof = F.profile && F.profile.length ? F.profile : ONE;
    const nB = prof.length;
    const bucketS = horizonS / nB;
    if (F.buysPerS > 0) {
      for (let k = 0; k < nB; k++) {
        const rate = F.buysPerS * prof[k] * fMul;
        if (!(rate > 0)) continue;
        let tt = k * bucketS;
        const end = (k + 1) * bucketS;
        while (nfb < MAXFLOW) {
          tt += -Math.log(1 - draws.at(run, S_F + slot++)) / rate;
          if (tt >= end) break;
          fbT[nfb] = tt; fbU[nfb] = F.buyUsd * buyMul[(draws.at(run, S_F + slot++) * QT) | 0]; nfb++;
        }
      }
    }
    slot = 1200;
    if (F.sellsPerS > 0) {
      for (let k = 0; k < nB; k++) {
        const rate = F.sellsPerS * prof[k] * fMul;
        if (!(rate > 0)) continue;
        let tt = k * bucketS;
        const end = (k + 1) * bucketS;
        while (nfs < MAXFLOW) {
          tt += -Math.log(1 - draws.at(run, S_F + slot++)) / rate;
          if (tt >= end) break;
          fsT[nfs] = tt; fsU[nfs] = F.sellUsd * sellMul[(draws.at(run, S_F + slot++) * QT) | 0]; nfs++;
        }
      }
    }

    // --- run the clock: 3-way merge of (timed, flow buys, flow sells) ---
    let outcome = OUTCOME.O, tHit = null, gi = 0, pathLen = 0;
    const rec = collect > 0 && (paths.T.length + paths.S.length + paths.O.length) < perOutcomeCap * 3;
    if (rec) for (let k = 0; k < gN; k++) pathBuf[k] = 1;
    let pt = 0, pb = 0, ps = 0;

    for (;;) {
      const t1 = pt < nT ? tT[tOrder[pt]] : Infinity;
      const t2 = pb < nfb ? fbT[pb] : Infinity;
      const t3 = ps < nfs ? fsT[ps] : Infinity;
      const now = t1 < t2 ? (t1 < t3 ? t1 : t3) : (t2 < t3 ? t2 : t3);
      if (now === Infinity) break;
      if (rec) { while (gi < gN && grid[gi] <= now) { pathBuf[gi] = price / p0; gi++; } }

      let kind, usd, hi = -1;
      if (now === t1) { const k = tOrder[pt++]; kind = tKind[k]; usd = tArg[k]; hi = tIdx[k]; }
      else if (now === t2) { kind = EV_BUY; usd = fbU[pb++]; }
      else { kind = EV_SELL; usd = fsU[ps++]; }

      if (kind === EV_BUY) {
        const r = usd / Q; price = price * (1 + r) * (1 + r); Q += usd;
      } else if (kind === EV_SELL) {
        const r = usd / Q < 0.5 ? usd / Q : 0.5; price = price * (1 - r) * (1 - r); Q -= r * Q;
      } else if (kind === EV_HOLDER_DEADLINE) {
        if (hAlive[hi]) {
          hAlive[hi] = 0;
          const u = hTokens[hi] * price;
          const r = u / Q < 0.5 ? u / Q : 0.5; price = price * (1 - r) * (1 - r); Q -= r * Q;
        }
      } else if (kind === EV_DEV) {
        const u = usd * (price / p0);
        const r = u / Q < 0.7 ? u / Q : 0.7; price = price * (1 - r) * (1 - r); Q -= r * Q;
      }

      if (price > pMax) pMax = price;
      if (price < pMin) pMin = price;
      while (hPtr < nH && hTarget[hOrder[hPtr]] <= pMax) {
        const i = hOrder[hPtr]; hPtr++;
        if (!hAlive[i]) continue;
        hAlive[i] = 0;
        const u = hTokens[i] * price;
        const r = u / Q < 0.5 ? u / Q : 0.5; price = price * (1 - r) * (1 - r); Q -= r * Q;
        if (price < pMin) pMin = price;
      }
      while (hPtrD < nH && hStop[hOrderD[hPtrD]] >= pMin && hStop[hOrderD[hPtrD]] > 0) {
        const i = hOrderD[hPtrD]; hPtrD++;
        if (!hAlive[i]) continue;
        hAlive[i] = 0;
        const u = hTokens[i] * price;
        const r = u / Q < 0.5 ? u / Q : 0.5; price = price * (1 - r) * (1 - r); Q -= r * Q;
        if (price < pMin) pMin = price;
      }

      if (price >= targetPrice) { outcome = OUTCOME.T; tHit = now; break; }
      if (price <= stopPrice) { outcome = OUTCOME.S; tHit = now; break; }
    }
    /* A PATH ENDS AT THE FIRST TOUCH OF THE BAND, ON THE LINE (OWNER_RULES 4.2.2).
     *
     * This used to fill every remaining grid point with the price AFTER the event that crossed
     * the line, and that is where the 1.78e21 multiples in `paths.mult` came from (task S §1c,
     * reproduced). The crossing event is not clipped by anything: one simulated buy of `usd`
     * into a quote depth of `Q` moves the price by exactly (1 + usd/Q)^2, and the tilt search
     * in forecast.js scales `usd` UP by λ while scaling `Q` DOWN by λ, so the impact ratio
     * grows as λ². At the λ the bisection needs for a token with a large fitted depth, one
     * buy carries the price twenty orders of magnitude past the +50 % line, and every grid
     * point after it was published at that value.
     *
     * Truncating at the touch removes the artifact BY CONSTRUCTION, not by clamping: every
     * point before the touch was recorded while the run was still inside the band, so it lies
     * between stopMult and targetMult, and the terminal point is exactly the line that was
     * touched. The λ tilt itself is still wrong and is removed by task P, which replaces the
     * simulated Shoal with real history (OWNER_RULES 4.1). A shorter row is contract-legal:
     * CONTRACT v1.1 says a `mult` row shorter than `dt_s` means that path resolved early.
     */
    if (rec) {
      if (tHit !== null) {
        const lvl = outcome === OUTCOME.T ? targetMult : stopMult;
        if (gi < gN) { pathBuf[gi] = lvl; gi++; } else if (gN > 0) { pathBuf[gN - 1] = lvl; }
        pathLen = gi;
      } else {
        while (gi < gN) { pathBuf[gi] = price / p0; gi++; }
        pathLen = gN;
      }
    }

    counts[outcome]++;
    if (tHit !== null) { tHitSum += tHit; tHitN++; }
    if (rec && paths[outcome].length < perOutcomeCap) paths[outcome].push(Array.from(pathBuf.subarray(0, pathLen)));
  }

  const n = runs;
  const arrivals = [];
  for (let j = 0; j < nA; j++) {
    if (!arrN[j]) continue;
    arrivals.push({ i: j, wallet: A[j].wallet ?? null, runs_arrived: arrN[j], prob: arrN[j] / n, eta_s: arrLagSum[j] / arrN[j] });
  }

  return {
    runs: n,
    p_target: counts.T / n, p_stop: counts.S / n, p_timeout: counts.O / n,
    t_hit_mean_s: tHitN ? tHitSum / tHitN : null,
    paths, arrivals,
  };
}

/** exp(sigma * probit(u)) tabulated over `n` quantiles. All ones when sigma is 0. */
function sizeTable(sigma, n) {
  const t = new Float64Array(n);
  if (!(sigma > 0)) { t.fill(1); return t; }
  for (let i = 0; i < n; i++) t[i] = Math.exp(sigma * probit((i + 0.5) / n));
  return t;
}

/** insertion/quick hybrid sort of an index array by a Float64Array key */
function sortIdxByFloat(idx, key, n) {
  for (let i = 1; i < n; i++) {
    const v = idx[i]; const kv = key[v];
    let j = i - 1;
    while (j >= 0 && key[idx[j]] > kv) { idx[j + 1] = idx[j]; j--; }
    idx[j + 1] = v;
  }
}

/**
 * Stratified sample of paths so the sampled outcome mix matches the simulated one
 * within the contract's 0.02 (CONTRACT §2).
 */
export function stratifiedPaths(result, want, grid, share = null) {
  // CONTRACT §2: the displayed paths' outcome mix must match the PUBLISHED probabilities
  // within 0.02. Under v2 those are the model's, not the simulation's — so the caller passes
  // them in. Falling back to the simulation's own mix keeps old callers (tests, tools) honest.
  const target = share || { T: result.p_target, S: result.p_stop, O: result.p_timeout };
  const order = ['T', 'S', 'O'];
  const take = {};
  let assigned = 0;
  for (const k of order) {
    // NOT capped by how many paths this run happened to collect: a bucket with few paths is
    // resampled, a bucket with none cannot be drawn at all and is reported as a shortfall.
    const n = result.paths[k].length ? Math.round((target[k] ?? 0) * want) : 0;
    take[k] = n; assigned += n;
  }
  // the rounding can overshoot: trim from the bucket that is furthest ABOVE its target share,
  // so trimming never pushes a bucket out of tolerance
  while (assigned > want) {
    let worst = null, worstErr = -Infinity;
    for (const k of order) {
      if (take[k] === 0) continue;
      const err = take[k] / want - (target[k] ?? 0);
      if (err > worstErr) { worstErr = err; worst = k; }
    }
    if (worst === null) break;
    take[worst]--; assigned--;
  }
  // and give any remainder to whichever outcome is furthest BELOW its target share and still
  // has spare paths, so the mix converges on the published numbers rather than on whatever
  // bucket happens to be listed first
  let spare = want - assigned;
  while (spare > 0) {
    let best = null, bestErr = -Infinity;
    for (const k of order) {
      if (!result.paths[k].length) continue;
      const err = (target[k] ?? 0) - take[k] / want;
      if (err > bestErr) { bestErr = err; best = k; }
    }
    if (best === null) break;
    take[best]++; assigned++; spare--;
  }
  const mult = [], outcome = [];
  for (const k of order) {
    const src = result.paths[k];
    const n = take[k];
    // Spread the picks evenly across the collected paths of this outcome. When the run
    // collected FEWER paths than the published mix asks for, the same shapes repeat —
    // the displayed sample is a draw from the simulated distribution CONDITIONAL on the
    // outcome, not a list of distinct runs, and the mix is what the contract fixes.
    for (let i = 0; i < n; i++) {
      const pick = src.length ? src[Math.floor((i * src.length) / Math.max(1, n)) % src.length] : null;
      if (pick) { mult.push(pick.map((v) => Number(v.toFixed(4)))); outcome.push(k); }
    }
  }
  return { dt_s: grid, mult, outcome: outcome.join('') };
}
