/**
 * Rebuild a TokenState as of one point in the chain, entirely from block-bounded reads.
 * Used by the backtest (C1.4) and by the one-shot forecast tool. No query in here may see
 * anything after `asOf` — that is what makes a replayed forecast honest.
 *
 * TASK BG / OWNER_RULES 1.13.2 — THREE CHANGES, and each one closes a train/serve gap BF measured:
 *
 *  1. THE DEPLOYER comes from the SHARED `resolveDeployer` (6.6a), not from two inline lines
 *     reading the deploy signal's `probable_deployer`. It is set BEFORE any swap is folded,
 *     because `deployer_buy_share` is a prefix sum.
 *  2. SWAPS ARE FOLDED IN `(block, log_index)` ORDER. `reader.tokenSwaps` now returns newest
 *     first so a binding limit keeps the rows nearest the reference point; they are sorted
 *     ascending here before folding, because `TokenState.buyers` records first buys by arrival.
 *  3. COMPLETENESS IS DECLARED. `st.last_block = asOf.block` used to be set unconditionally,
 *     which asserted the fold knew everything up to `asOf` whatever the read had actually
 *     returned. Now the fold states what it can stand behind and every feature that needs more
 *     returns UNKNOWN.
 *
 * BF §BF.5 is the reason point 3 is not cosmetic: this function is what `tools/backtest.js` and
 * `test/block-bound.test.js` score the engine with, and run at the exact moment the engine served,
 * on the same database, **it reproduced the engine's own published `p_raw` on 52.30% of moments**.
 * A harness that cannot reproduce the thing it measures is not a measurement of it.
 */
import { TokenState } from './tokens.js';
import { toNum, rawToFloat } from '../util/num.js';
import { cmpOrder } from '../features/ordering.js';
import { DeployerResolver } from '../features/deployerof.js';

export async function hydrateToken(reader, token, asOf, { window_s = 900, limit = 25000, deployerResolver = null } = {}) {
  const st = new TokenState(token);

  const ident = await reader.tokenIdentity(token);
  if (ident) {
    st.name = ident.name ?? null;
    st.sym = ident.symbol ?? null;
    st.decimals = toNum(ident.decimals);
    st.curve_contract = ident.curve_contract ?? null;
    st.bytecode_hash = ident.bytecode_hash ?? null;
    st.deploy_block = toNum(ident.first_seen_block);
    st.deploy_ts = toNum(ident.first_seen_ts);
  }

  const sig = await reader.deploySignal(token, asOf);
  if (sig) {
    const dep = sig.state_snapshot?.deploy || {};
    st.deploy_signal = sig;
    st.deploy_ts = toNum(sig.ts) ?? st.deploy_ts;
    st.deploy_block = toNum(dep.creation?.mint_block) ?? st.deploy_block;
    st.creation_kind = dep.creation_kind ?? null;
    st.bytecode_siblings = toNum(dep.bytecode?.history?.siblings);
    st.sym = st.sym ?? sig.state_snapshot?.token?.symbol ?? null;
    const mint = dep.creation?.mint_amount_raw;
    if (mint && st.decimals !== null) st.supply = rawToFloat(mint, st.decimals);
  }

  // OWNER_RULES 6.6a — the SHARED resolution, before anything is folded. No `fetchTx` here by
  // default: a hydrate is a replay read and the node round-trip is the caller's decision, so a
  // caller that wants 6.6a step 1b passes a resolver that has one. What must NOT differ between
  // the two sides is the FUNCTION, and it does not.
  const resolver = deployerResolver ?? new DeployerResolver(reader);
  st.deployer_resolution = await resolver.resolve(token, asOf);
  st.deployer = st.deployer_resolution.address;
  st.deployer_source = st.deployer_resolution.source;
  st.fold.setDeployer(st.deployer);
  st.lpFold.setDeployer(st.deployer).setCurve(st.curve_contract);

  const fresh = st.deploy_ts !== null;
  const sinceTs = fresh ? st.deploy_ts - 1 : asOf.ts - window_s;
  const swaps = await reader.tokenSwaps(token, asOf, { sinceTs, limit: limit + 1 });
  const truncated = swaps.length > limit;
  if (truncated) swaps.length = limit;
  swaps.sort(cmpOrder);
  /* OWNER_RULES 6.12 (task AQ) — the replay prices a token exactly as the live engine does, so
   * it needs the same fee evidence. `pools` is identity-only (BOUNDS.pools), so reading it here
   * is not a look-ahead: a pool's sides and its fee are fixed when the pool is created.
   * A pool id with no document maps to `null` — "looked up, absent" — which `pricingVerdict`
   * refuses, exactly like the live path. */
  const poolIds = [...new Set(swaps.map((d) => d.pool).filter(Boolean))];
  const poolDocs = poolIds.length ? await reader.poolsByIds(poolIds) : [];
  const pools = new Map(poolDocs.map((d) => [d._id, d]));
  for (const d of swaps) {
    if (d.token_decimals === null || d.token_decimals === undefined) d.token_decimals = st.decimals;
    st.applySwap(d, d.pool ? (pools.get(d.pool) ?? null) : null);
  }
  const minBlock = swaps.length ? Math.min(...swaps.map((d) => toNum(d.block)).filter((b) => b !== null)) : null;
  st.fold.claimComplete(fresh ? (st.deploy_block ?? minBlock) : minBlock,
    { genesis: fresh && !truncated, complete: !truncated });
  st.fold_truncated = truncated;
  st.last_block = asOf.block; st.last_ts = asOf.ts;

  const transfers = await reader.tokenTransfers(token, asOf, { sinceTs, limit: 8000 });
  st.applyTransfers(transfers);

  return st;
}
