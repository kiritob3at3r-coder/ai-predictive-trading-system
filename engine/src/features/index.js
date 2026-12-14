/**
 * THE FEATURE LIBRARY — the one entry point.  (OWNER_RULES 1.13.2)
 *
 * Import from here. Nothing outside `src/features/` may implement a model input, and the parity
 * test `test/one-implementation.test.js` fails the build if a second implementation appears.
 *
 *   ordering.js      the total order on chain events: `(block, log_index)`, never `ts`
 *   fold.js          one token's swap history in that order, with every prefix; no truncation
 *   inputs.js        every input, as a pure function of `(fold, ref)`
 *   lp.js            who put the v4 liquidity in, as of a block
 *   walletasof.js    the two wallet features, from a source that cannot be un-written
 *   deployerprior.js the deployer prior, through the shared 6.6a resolution
 *   vector.js        the assembled vector, its ranges, and the assertion that fires on them
 */
export { cmpOrder, orderKey, atOrBefore, SORT_BLOCK_ORDER } from './ordering.js';
export { FeatureFold, normaliseSwap, rawToWhole, depthOfRow, MAX_SWAPS_DEFAULT, FoldOverflowError } from './fold.js';
export {
  flow, momentumLn, deployerBuyShare, onCurve, poolDepthUsd, logPoolDepthUsd,
  nBuyers, nSwaps, priceAsOf, mcapAsOf, tokenAgeS, W60_DEFAULT,
} from './inputs.js';
export { LpFold } from './lp.js';
export { walletFeaturesAsOf, UnavailableCloseSource, UNAVAILABLE_REASON } from './walletasof.js';
export { deployerPriorAsOf, priorIsEnumerable, priorRate, resolveBlock, BPS_MAX, PriorCache } from './deployerprior.js';
export { computeFeatures, FEATURE_IDS, RANGES, assertRanges, FeatureRangeError } from './vector.js';
