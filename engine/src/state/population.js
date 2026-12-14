/**
 * Population defaults, FITTED FROM THE SAME DATA (C1.3), never hand-written constants.
 * Every getter returns null until the fit has enough real rows behind it; a null means the
 * caller must say "unknown", not substitute a number.
 */
import { toNum, rawToFloat, median, quantile } from '../util/num.js';
import { fitDepth } from '../sim/pool.js';
import { CONFIG } from '../../config.js';

const HOUR = 3600e3;

export class Population {
  constructor(reader, asOf = null) {
    this.reader = reader;
    this.wallet = null;     // {hold_s_p50, hold_s_p90, mult_p10..p90, hit_rate, n}
    this.flow = null;       // {tx_per_min_p50, buy_share_p50, usd_per_min_p50, n}
    this._walletAt = 0; this._flowAt = 0;
    // When set (the backtest sets it), every population fit is bounded to that point in the
    // chain as well, so a replayed forecast cannot be fitted on data from after its ref block.
    this.asOf = asOf;
  }

  setAsOf(asOf) {
    this.asOf = asOf;
    this.wallet = null; this.flow = null; this._priors = null; this._bg = null;
    this._walletAt = 0; this._flowAt = 0; this._priorsAt = 0; this._bgAt = 0;
  }

  /** ts upper bound for a state collection, or null when running live. */
  tsBound(field) {
    return this.asOf ? { [field]: { $lte: this.asOf.ts } } : {};
  }

  /** Reflexes of an unscored wallet: the median scored wallet, measured. */
  async walletDefaults(force = false) {
    if (this.wallet && !force && Date.now() - this._walletAt < HOUR) return this.wallet;
    const rows = await this.reader.c('wallet_scores').aggregate([
      { $match: { weights_version: 2, closed_positions: { $gte: 3 }, ...this.tsBound('computed_ts') } },
      { $sample: { size: 20000 } },
      { $project: { avg_hold_seconds: 1, median_multiple: 1, hit_rate: 1, closed_positions: 1, tier: 1 } },
    ]).toArray();
    if (rows.length < 200) { this.wallet = null; return null; }
    const hold = rows.map((r) => toNum(r.avg_hold_seconds)).filter((v) => v > 0);
    const mult = rows.map((r) => toNum(r.median_multiple)).filter((v) => v > 0);
    const hit = rows.map((r) => toNum(r.hit_rate)).filter((v) => v !== null);
    this.wallet = {
      n: rows.length,
      hold_s_p50: median(hold), hold_s_p10: quantile(hold, 0.1), hold_s_p90: quantile(hold, 0.9),
      mult_p50: median(mult), mult_p10: quantile(mult, 0.1), mult_p25: quantile(mult, 0.25),
      mult_p75: quantile(mult, 0.75), mult_p90: quantile(mult, 0.9),
      hit_rate: hit.length ? hit.reduce((a, b) => a + b, 0) / hit.length : null,
    };
    this._walletAt = Date.now();
    return this.wallet;
  }

  /**
   * Baseline trade flow of a young token, measured over the last `minutes` of chain data,
   * per token, so the "neutral flow" the naive run uses is a real number from this chain.
   */
  /**
   * The neutral flow the naive run uses, measured at the SAME moment in a token's life as
   * the forecast: the first 60 s after a real pre-gate, over the most recent pre-gate moments
   * task B recorded. Returns null when token_outcomes is not available — the caller then
   * falls back to the young-token measurement below.
   */
  async pregateFlowDefaults(tipBlock, want = 200) {
    const upTs = this.asOf ? this.asOf.ts : Number.MAX_SAFE_INTEGER;
    let refs;
    try {
      refs = await this.reader.c(CONFIG.COLL.token_outcomes)
        .find({ ref_kind: 'pregate', ref_block: { $lte: tipBlock }, ref_ts: { $lte: upTs - 60 } })
        .sort({ ref_block: -1 }).limit(want).toArray();
    } catch { return null; }
    if (!refs || refs.length < 30) return null;
    const byToken = new Map();
    for (const r of refs) if (!byToken.has(r.token)) byToken.set(r.token, toNum(r.ref_ts));
    const tokens = [...byToken.keys()];
    const minTs = Math.min(...byToken.values());
    const maxTs = Math.max(...byToken.values()) + 60;
    const rows = await this.reader.c('raw_swaps')
      .find({ token: { $in: tokens }, ts: { $gte: minTs, $lte: Math.min(maxTs, upTs) } },
        { projection: { token: 1, ts: 1, direction: 1, quote_usd: 1 } })
      .limit(200000).toArray();
    const agg = new Map();
    const sizes = [];
    const NB = Math.max(1, Math.round(CONFIG.HORIZON_S / 60));
    const perTok = new Map();
    for (const d of rows) {
      const ref = byToken.get(d.token);
      const dt = toNum(d.ts) - ref;
      if (dt < 0 || dt >= CONFIG.HORIZON_S) continue;
      const k = Math.min(NB - 1, Math.floor(dt / 60));
      let pt = perTok.get(d.token);
      if (!pt) { pt = new Array(NB).fill(0); perTok.set(d.token, pt); }
      pt[k]++;
      if (dt > 60) continue;
      let a = agg.get(d.token);
      if (!a) { a = { n: 0, buys: 0, usd: 0 }; agg.set(d.token, a); }
      a.n++; if (d.direction === 'buy') a.buys++; a.usd += typeof d.quote_usd === 'number' ? d.quote_usd : 0;
      if (typeof d.quote_usd === 'number' && d.quote_usd > 0) sizes.push(d.quote_usd);
    }
    // How a token's trade rate decays over the horizon, measured as the mean per-token ratio
    // of each minute to its first minute. This is what stops the simulation from assuming the
    // first minute's flow continues for five minutes.
    const profile = new Array(NB).fill(0);
    const ratios = [];
    let profN = 0;
    for (const pt of perTok.values()) {
      if (!pt[0]) continue;
      profN++;
      for (let k = 0; k < NB; k++) profile[k] += pt[k] / pt[0];
      let rest = 0;
      for (let k = 1; k < NB; k++) rest += pt[k];
      ratios.push(rest / pt[0]);
    }
    const decay = profN >= 30 ? profile.map((v) => +(v / profN).toFixed(4)) : null;
    // How reliably does a token's first-minute flow predict the rest of its horizon? That
    // spread — measured across the same sample — is the uncertainty the simulation puts on
    // the flow rate. It is NOT the population's token-to-token spread, which is much wider
    // and would drown out this token's own measurement.
    let decay_sigma = null;
    if (ratios.length >= 30) {
      const pos = ratios.filter((v) => v > 0);
      if (pos.length >= 30) {
        const lo = quantile(pos, 0.25), hi = quantile(pos, 0.75);
        if (lo > 0 && hi > lo) decay_sigma = +Math.min(1.2, Math.log(hi / lo) / 1.349).toFixed(4);
      }
    }
    const vals = [...agg.values()].filter((a) => a.n >= 1);
    if (vals.length < 30) return null;
    const tpm = vals.map((a) => a.n);            // the window is exactly one minute
    const bs = vals.map((a) => a.buys / a.n);
    const upm = vals.map((a) => a.usd);
    return {
      n: vals.length, window_min: 1, basis: 'first 60 s after a recorded pre-gate (token_outcomes)',
      tx_per_min_p50: median(tpm), buy_share_p50: median(bs), usd_per_min_p50: median(upm),
      tx_per_min_p90: quantile(tpm, 0.9),
      decay, decay_n: profN, decay_sigma,
      // the typical size of a single swap in that first minute, and how spread out sizes are
      usd_per_swap_p50: median(sizes), usd_per_swap_p25: quantile(sizes, 0.25), usd_per_swap_p75: quantile(sizes, 0.75),
    };
  }

  async flowDefaults(tipBlock, minutes = 10, force = false) {
    if (this.flow && !force && Date.now() - this._flowAt < 10 * 60e3) return this.flow;
    const pg = await this.pregateFlowDefaults(tipBlock).catch(() => null);
    if (pg) { this.flow = pg; this._flowAt = Date.now(); return this.flow; }
    const blocks = Math.round(minutes * 60 * CONFIG.BLOCKS_PER_SECOND);
    const from = tipBlock - blocks;
    // The neutral flow the naive run uses must be the flow of a token LIKE THIS ONE: young,
    // and with enough distinct buyers to have passed a pre-gate. Both are measured here,
    // never assumed.
    const rows = await this.reader.c('raw_swaps').aggregate([
      { $match: { block: { $gt: from, $lte: tipBlock } } },
      { $group: { _id: '$token', n: { $sum: 1 },
        buys: { $sum: { $cond: [{ $eq: ['$direction', 'buy'] }, 1, 0] } },
        usd: { $sum: { $ifNull: ['$quote_usd', 0] } },
        first_block: { $min: '$block' }, last_block: { $max: '$block' },
        wallets: { $addToSet: '$attributed_wallet' } } },
      { $project: { n: 1, buys: 1, usd: 1, first_block: 1, last_block: 1, buyers: { $size: '$wallets' } } },
      { $match: { first_block: { $gt: from + 10 }, buyers: { $gte: CONFIG.PREGATE_MIN_BUYERS } } },
      { $limit: 20000 },
    ]).toArray();
    if (rows.length < 20) { this.flow = null; return null; }
    const life = (r) => Math.max(0.25, (r.last_block - r.first_block) / CONFIG.BLOCKS_PER_SECOND / 60);
    const tpm = rows.map((r) => r.n / life(r));
    const bs = rows.map((r) => r.buys / r.n);
    const upm = rows.map((r) => r.usd / life(r));
    this.flow = {
      n: rows.length, window_min: minutes, basis: 'young tokens with >= pre-gate buyers',
      tx_per_min_p50: median(tpm), buy_share_p50: median(bs), usd_per_min_p50: median(upm),
      tx_per_min_p90: quantile(tpm, 0.9),
    };
    this._flowAt = Date.now();
    return this.flow;
  }

  /**
   * How launches on this chain end, measured from the bytecode-sibling history the indexer
   * already attaches to each deploy signal. This is the baseline the naive run uses when it
   * has "no deployer knowledge". null until enough deploys carry a history.
   */
  async deployPriors(force = false) {
    if (this._priors && !force && Date.now() - this._priorsAt < HOUR) return this._priors;
    const rows = await this.reader.c('signals').aggregate([
      { $match: { type: 'token_deployed', ...this.tsBound('ts') } },
      { $sort: { ts: -1 } },
      { $limit: 4000 },
      { $project: { h: '$state_snapshot.deploy.bytecode.history' } },
      { $match: { 'h.siblings': { $gt: 0 } } },
      { $group: { _id: null,
        graduated: { $sum: '$h.graduated' }, rugged: { $sum: '$h.rugged' },
        faded: { $sum: '$h.faded' }, n: { $sum: 1 } } },
    ]).toArray();
    const r = rows[0];
    if (!r || r.n < 100) { this._priors = null; return null; }
    const labelled = toNum(r.graduated) + toNum(r.rugged) + toNum(r.faded);
    if (!labelled) { this._priors = null; return null; }
    this._priors = {
      n: r.n, labelled,
      grad_rate: toNum(r.graduated) / labelled,
      rug_rate: toNum(r.rugged) / labelled,
      fade_rate: toNum(r.faded) / labelled,
    };
    this._priorsAt = Date.now();
    return this._priors;
  }

  /**
   * Effective pool depth of a token AT A PRE-GATE, measured on the recent pre-gate moments
   * task B recorded. Used to seed the depth population so the very first forecast has a
   * measured depth instead of nothing. Returns [] when it cannot be measured.
   */
  async depthSamples(tipBlock, want = 150) {
    const upTs = this.asOf ? this.asOf.ts : Number.MAX_SAFE_INTEGER;
    let refs;
    try {
      refs = await this.reader.c(CONFIG.COLL.token_outcomes)
        .find({ ref_kind: 'pregate', ref_block: { $lte: tipBlock }, ref_ts: { $lte: upTs - 120 } })
        .sort({ ref_block: -1 }).limit(want).toArray();
    } catch { return []; }
    if (!refs || !refs.length) return [];
    const byToken = new Map();
    for (const r of refs) if (!byToken.has(r.token)) byToken.set(r.token, toNum(r.ref_ts));
    const tokens = [...byToken.keys()];
    const decs = new Map();
    for (const d of await this.reader.c('tokens').find({ _id: { $in: tokens } }, { projection: { decimals: 1 } }).toArray()) {
      decs.set(d._id, toNum(d.decimals));
    }
    const rows = await this.reader.c('raw_swaps')
      .find({ token: { $in: tokens }, ts: { $gte: Math.min(...byToken.values()), $lte: Math.min(Math.max(...byToken.values()) + 120, upTs) } },
        { projection: { token: 1, ts: 1, direction: 1, quote_usd: 1, token_amount_raw: 1, token_decimals: 1 } })
      .limit(80000).toArray();
    const per = new Map();
    for (const d of rows) {
      const ref = byToken.get(d.token);
      const dt = toNum(d.ts) - ref;
      if (dt < -60 || dt > 120) continue;
      const dec = toNum(d.token_decimals) ?? decs.get(d.token);
      const amt = rawToFloat(d.token_amount_raw, dec);
      const usd = typeof d.quote_usd === 'number' ? d.quote_usd : null;
      if (!(amt > 0) || !(usd > 0)) continue;
      if (!per.has(d.token)) per.set(d.token, []);
      per.get(d.token).push({ ts: toNum(d.ts), price: usd / amt, usd, side: d.direction === 'buy' ? 'buy' : 'sell' });
    }
    const out = [];
    for (const arr of per.values()) {
      arr.sort((a, b) => a.ts - b.ts);
      const f = fitDepth(arr);
      if (f.depth_usd !== null) out.push(f.depth_usd);
    }
    return out;
  }

  /** Wallets that appear in almost every launch — the background crew (DATA_FACTS). */
  async backgroundWallets(tipBlock, minutes = 30, shareThreshold = 0.5, force = false) {
    if (this._bg && !force && Date.now() - this._bgAt < 15 * 60e3) return this._bg;
    const blocks = Math.round(minutes * 60 * CONFIG.BLOCKS_PER_SECOND);
    const rows = await this.reader.c('raw_swaps').aggregate([
      { $match: { block: { $gt: tipBlock - blocks, $lte: tipBlock }, direction: 'buy' } },
      { $group: { _id: { w: '$attributed_wallet', t: '$token' } } },
      { $group: { _id: '$_id.w', tokens: { $sum: 1 } } },
      { $sort: { tokens: -1 } }, { $limit: 200 },
    ]).toArray();
    const totalTokens = await this.reader.c('raw_swaps').aggregate([
      { $match: { block: { $gt: tipBlock - blocks, $lte: tipBlock }, direction: 'buy' } },
      { $group: { _id: '$token' } }, { $count: 'n' },
    ]).toArray();
    const tot = totalTokens[0]?.n || 0;
    const set = new Set();
    const detail = [];
    if (tot >= 20) {
      for (const r of rows) {
        const share = r.tokens / tot;
        if (share >= shareThreshold && r._id) { set.add(r._id); detail.push({ wallet: r._id, share }); }
      }
    }
    this._bg = { wallets: set, detail, tokens_in_window: tot, window_min: minutes, threshold: shareThreshold };
    this._bgAt = Date.now();
    return this._bg;
  }
}
