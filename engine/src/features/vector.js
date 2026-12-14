/**
 * ONE FEATURE VECTOR, ONE FUNCTION, BOTH SIDES.  (OWNER_RULES 1.13.2, 1.13.3, 3.10)
 *
 * `computeFeatures(ctx, ref)` is what the live serving path calls and what the training
 * extraction calls. There is no second assembler and no second copy of any definition: every
 * value below comes from `inputs.js`, `lp.js`, `walletasof.js` or `deployerprior.js`.
 *
 * IT EMITS THE WHOLE SUPERSET, NOT A MODEL'S SUBSET. The artifact decides which inputs a model
 * SCORES; it must not decide which inputs get RECORDED. BF could compare only 17 of BC's 31
 * inputs because 13 of them had no serving implementation and 3 no live source at all
 * (§BF.1) — a parity table on a subset leaves the rest unmeasured forever. So the vector is
 * complete, the engine persists it whole (1.13.3), and a future model that declares one of these
 * inputs already has a parity history for it.
 *
 * EVERY UNKNOWN IS AN EXPLICIT null WITH A `known` COMPANION (6.7a). Nothing here returns 0 to
 * mean "we could not look". `*_known` flags are emitted for the inputs whose absence is itself
 * informative — the same treatment 6.7a gives `lp_deployer_share`'s zeros and the 14,151
 * `detected_late` tokens.
 *
 * THE REFERENCE POINT IS `(block, log_index, ts)` AND IT IS TAKEN ONCE. Before task AK four
 * features were computed as of `asOf.block` and seven as of the token's newest folded swap, which
 * was the same thing only while the forecast was always made at that swap; the LP fold gate
 * breaks that equality by design. `log_index` joins the reference point because `(block)` alone
 * is not a moment on a chain that puts several swaps in one block — 1.13.2 requires prices and
 * market caps to come only from swaps at or before the moment's block **AND log_index**.
 */
import {
  flow, momentumLn, deployerBuyShare, onCurve, logPoolDepthUsd, poolDepthUsd,
  nBuyers, nSwaps, mcapAsOf, tokenAgeS, W60_DEFAULT,
} from './inputs.js';
import { walletFeaturesAsOf } from './walletasof.js';
import { deployerPriorAsOf, priorRate } from './deployerprior.js';

/** The names this library produces, in a fixed order. The persisted vector's schema. */
export const FEATURE_IDS = Object.freeze([
  // flow
  'n_swaps', 'n_buyers', 'n60', 'buy_share_60s', 'momentum_ln',
  // scout / deployer
  'has_dep', 'deployer_buy_share', 'dep_bought_60s',
  'deployer_prior_n', 'deployer_prior_T', 'deployer_prior_known', 'deployer_prior_t_rate',
  // wallets
  'wallet_good_buyers', 'wallet_hit_rate_first10',
  // venue / liquidity
  'on_curve', 'pool_depth_usd', 'log_pool_depth_usd', 'lp_deployer_share', 'lp_curve_share',
  // price, AS OF the moment
  'ref_price_usd', 'mcap_usd', 'log_mcap_ref_usd',
  // age
  'token_age_s',
]);

/**
 * `dep_bought_60s` — did the deployer buy inside the 60 s window? BC derived it in one line from
 * `deployer_buy_share`; it is computed here so there is one definition of it, and it is UNKNOWN
 * (null) rather than 0 whenever the deployer is unknown.
 */
function depBought60s(fold, ref, windowBlocks) {
  if (!fold || fold.overflow || !fold.deployer || !fold.deployerSetBeforeFirstPush) return null;
  if (!fold.completeBackTo(Number(ref.block) - windowBlocks)) return null;
  const e = fold.countAtOrBefore(ref);
  const s0 = fold.countAtOrBeforeBlock(Number(ref.block) - windowBlocks);
  return (fold.cBuyDep[e] - fold.cBuyDep[s0]) > 0 ? 1 : 0;
}

/**
 * @param ctx.token            token address
 * @param ctx.fold             `FeatureFold` for this token
 * @param ctx.lp               `LpFold` for this token, or null
 * @param ctx.deployer         the `resolveDeployer()` result for this token, or null
 * @param ctx.closeSource      as-of wallet close source (see walletasof.js)
 * @param ctx.supply           float token supply, READ never assumed, or null
 * @param ctx.deployTs         chain second of the deploy, or null
 * @param ctx.reader           `IndexerReader`, for the deployer prior only
 * @param ctx.collection       `token_outcomes` collection name
 * @param ctx.baseRate         the model's fitted base rate, for `priorRate`
 * @param ctx.shrinkM          the model's shrinkage constant
 * @param ctx.windowBlocks     the 60 s window in blocks (default 594)
 * @param ref                  `{block, log_index, ts}` — the moment
 */
export async function computeFeatures(ctx, ref) {
  const W = Number.isFinite(ctx.windowBlocks) ? ctx.windowBlocks : W60_DEFAULT;
  const fold = ctx.fold;
  const f = flow(fold, ref, W);

  /* `ctx.priorCache` is a `PriorCache` shared by both sides. Without it this feature costs two
   * database reads PER MOMENT, the second a `$in` over up to 2,000 token ids — which is what stalled
   * a training extraction and would blow the live p99 < 50 ms feature budget on a prolific deployer.
   * Omitting it is still CORRECT, just slow; see `deployerprior.js PriorCache`. */
  const prior = ctx.reader
    ? await deployerPriorAsOf(ctx.reader, ctx.deployer, ctx.token,
      { block: ref.block, ts: ref.ts }, ctx.collection, ctx.priorCache || null)
      .catch((e) => ({ prior_n: null, prior_T: null, prior_known: 0, why: `read failed: ${e && e.message}` }))
    : { prior_n: null, prior_T: null, prior_known: 0, why: 'no reader' };

  const wal = walletFeaturesAsOf(fold, ref, ctx.closeSource);
  const lpWhy = {};
  const lp = ctx.lp ? ctx.lp.sharesAsOf(ref.block, lpWhy) : { lp_deployer_share: null, lp_curve_share: null, why: 'no lp fold' };
  const price = mcapAsOf(fold, ref, ctx.supply);
  const depth = poolDepthUsd(fold, ref);

  const values = {
    n_swaps: nSwaps(fold, ref),
    n_buyers: nBuyers(fold, ref),
    n60: f.n60,
    buy_share_60s: f.buy_share_60s,
    momentum_ln: momentumLn(fold, ref, W),

    has_dep: (ctx.deployer && ctx.deployer.address) ? 1 : 0,
    deployer_buy_share: deployerBuyShare(fold, ref),
    dep_bought_60s: depBought60s(fold, ref, W),
    deployer_prior_n: prior.prior_n,
    deployer_prior_T: prior.prior_T,
    deployer_prior_known: prior.prior_known,
    deployer_prior_t_rate: priorRate(prior, ctx.baseRate, ctx.shrinkM),

    wallet_good_buyers: wal.wallet_good_buyers,
    wallet_hit_rate_first10: wal.wallet_hit_rate_first10,

    on_curve: onCurve(fold, ref),
    pool_depth_usd: depth,
    log_pool_depth_usd: logPoolDepthUsd(fold, ref),
    lp_deployer_share: lp.lp_deployer_share,
    lp_curve_share: lp.lp_curve_share,

    ref_price_usd: price.ref_price_usd,
    mcap_usd: price.mcap_usd,
    log_mcap_ref_usd: (price.mcap_usd !== null && price.mcap_usd > 0) ? Math.log(price.mcap_usd) : null,

    token_age_s: tokenAgeS(ref.ts, ctx.deployTs),
  };

  return {
    values,
    ref: { block: ref.block, log_index: ref.log_index ?? null, ts: ref.ts },
    /* The DIAGNOSTICS are part of the record, not decoration: a parity run that cannot say WHY a
     * value is unknown cannot tell "we looked and there is none" from "we could not look", and
     * 6.7a turns on exactly that distinction. */
    diag: {
      deployer: ctx.deployer ? { address: ctx.deployer.address, source: ctx.deployer.source, confidence: ctx.deployer.confidence } : null,
      prior_why: prior.why,
      wallets: { reason: wal.reason, n_prefix: wal.n_prefix, n_first10: wal.n_first10,
        n_first10_with_history: wal.n_first10_with_history, source: wal.source },
      lp_why: lp.why,
      price_block: price.price_block, price_source: price.price_source,
      supply: ctx.supply ?? null, supply_source: ctx.supplySource ?? null,
      fold: { n: fold ? fold.n : 0, overflow: fold ? fold.overflow : null,
        late: fold ? fold.stats.late : null, dup: fold ? fold.stats.dup : null,
        no_wallet: fold ? fold.stats.no_wallet : null,
        tip_block: fold && fold.tip ? fold.tip.block : null },
      window_blocks: W,
    },
  };
}

/**
 * OWNER_RULES 6.7 — a value outside its declared range is a FAULT, not a number.
 *
 * The ranges live here, beside the definitions, and they are checked on BOTH sides. A count is
 * `>= 0`, a share is in `[0,1]`, a hit rate is in `[0,1]`, a log is finite. `null` is not a
 * violation: it is unknown, and what unknown means is the artifact's decision, not this one's.
 */
export const RANGES = Object.freeze({
  n_swaps: [0, Infinity], n_buyers: [0, Infinity], n60: [0, Infinity],
  buy_share_60s: [0, 1], momentum_ln: [-50, 50],
  has_dep: [0, 1], deployer_buy_share: [0, 1], dep_bought_60s: [0, 1],
  deployer_prior_n: [0, Infinity], deployer_prior_T: [0, Infinity],
  deployer_prior_known: [0, 1], deployer_prior_t_rate: [0, 1],
  wallet_good_buyers: [0, Infinity], wallet_hit_rate_first10: [0, 1],
  on_curve: [0, 1], pool_depth_usd: [0, Infinity], log_pool_depth_usd: [-Infinity, Infinity],
  lp_deployer_share: [0, 1], lp_curve_share: [0, 1],
  ref_price_usd: [0, Infinity], mcap_usd: [0, Infinity], log_mcap_ref_usd: [-Infinity, Infinity],
  token_age_s: [0, Infinity],
});

export class FeatureRangeError extends Error {
  constructor(msg) { super(msg); this.name = 'FeatureRangeError'; this.code = 'APTS_FEATURE_RANGE'; }
}

/** Throws on the first violation. Returns how many values were checked. */
export function assertRanges(values) {
  let checked = 0;
  for (const id of Object.keys(RANGES)) {
    const v = values[id];
    if (v === null || v === undefined) continue;
    const [lo, hi] = RANGES[id];
    if (!Number.isFinite(v)) throw new FeatureRangeError(`${id} = ${v} is not a finite number`);
    checked++;
    if (v < lo || v > hi) throw new FeatureRangeError(`${id} = ${v} is outside [${lo}, ${hi}]`);
  }
  return checked;
}
