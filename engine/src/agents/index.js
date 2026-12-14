/**
 * The four evidence agents (ARCHITECTURE step 2 / task C1.2).
 *
 * Each agent returns:
 *   sim   — the inputs it contributes to the simulation when its layer is switched on
 *   line  — ONE plain sentence, generated from the numbers by template (never free text)
 *   src   — the collections and fields the numbers came from
 *   points-relevant state is never guessed: a number that could not be measured is null and
 *   the sentence says so.
 */
import { toNum, median, quantile, round } from '../util/num.js';
import { CONFIG } from '../../config.js';

/** log-space spread of a measured size distribution (p25..p75). 0 when it cannot be measured. */
function logSpread(vals) {
  const v = vals.filter((x) => x > 0);
  if (v.length < 4) return 0;
  const lo = quantile(v, 0.25), hi = quantile(v, 0.75);
  if (!(lo > 0) || !(hi > lo)) return 0;
  return Math.min(2.0, Math.log(hi / lo) / 1.349);
}

const pct = (v) => (v === null || v === undefined ? null : `${(v * 100).toFixed(0)}%`);
const usd = (v) => (v === null || v === undefined ? null : `$${v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2)}`);

/* ------------------------------------------------------------------ Scout */
/** Deployer history, creation_kind, bytecode siblings, dev share. */
export async function scoutAgent(st, ctx) {
  const { reader, derived, population, asOf } = ctx;
  const sig = st.deploy_signal || null;
  const hist = sig?.state_snapshot?.deploy?.bytecode?.history || null;
  const siblings = hist ? toNum(hist.siblings) : (st.bytecode_siblings ?? null);
  const graduated = hist ? toNum(hist.graduated) : null;
  const rugged = hist ? toNum(hist.rugged) : null;
  const faded = hist ? toNum(hist.faded) : null;
  const labelled = [graduated, rugged, faded].every((v) => v !== null) ? graduated + rugged + faded : null;
  const sib_rug_rate = labelled && labelled > 0 ? rugged / labelled : null;
  const sib_grad_rate = labelled && labelled > 0 ? graduated / labelled : null;

  let earlier = [];
  if (st.deployer) earlier = await reader.deployerHistory(st.deployer, asOf, 50);
  const earlier_n = st.deployer ? earlier.length : null;

  // How earlier tokens ended: taken from the SAME block-strict resolution the v2 model uses,
  // computed once per forecast by the engine (ctx.v2). The old path asked token_outcomes for
  // `<token>:null` and could never match a row.
  const depPriors = ctx.v2 ? ctx.v2.priors : null;
  const ended = (depPriors && depPriors.prior_n) ? { n: depPriors.prior_n, target: depPriors.prior_T / depPriors.prior_n } : null;
  const depShare = ctx.v2 ? ctx.v2.values.deployer_buy_share : null;

  const priors = await population.deployPriors();
  const pDump = sib_rug_rate !== null ? sib_rug_rate : (priors ? priors.rug_rate : null);

  const parts = [];
  if (st.creation_kind) parts.push(st.creation_kind === 'mint_to_contract' ? 'launchpad deploy' : 'direct deploy');
  // TASK L GROUP E — the owner's rule: a token on the curve can never be "rugged".
  // Rugged means post-migration liquidity removal, and nothing in this build measures
  // it yet (token fate is task J). This line used to say "N bytecode siblings, X%
  // graduated and Y% rugged"; the graduated half is measured, the rugged half is a
  // label this chain's data does not support, so only the measured half is stated.
  // `sib_rug_rate` still feeds the simulation's dump probability — that is a model
  // input, not a claim printed on the screen, and it is named `p_dump` there.
  if (siblings !== null && labelled) parts.push(`${siblings.toLocaleString('en-US')} bytecode siblings, ${pct(sib_grad_rate)} graduated`);
  else parts.push('no bytecode sibling history on this deploy');
  if (earlier_n !== null) parts.push(`deployer has ${earlier_n} earlier contract${earlier_n === 1 ? '' : 's'}`);
  else parts.push('deployer unknown in the index');
  if (ended) parts.push(`${pct(ended.target)} of ${ended.n} earlier tokens that had already resolved by this block reached target`);
  else if (!derived.available.token_outcomes) parts.push('how earlier tokens ended is unavailable (token_outcomes not built yet)');
  else if (st.deployer) parts.push('no earlier token of this deployer had resolved by this block');
  if (depShare !== null && depShare !== undefined) parts.push(`the deployer did ${pct(depShare)} of the buying so far`);
  else if (st.deployer) parts.push('the deployer has not bought');
  if (st.dev_share !== null) parts.push(`dev holds ${pct(st.dev_share)} of supply`);
  else parts.push('dev share not measurable yet');

  // Scout's channel into the simulation: how often this bytecode's siblings graduated,
  // relative to the chain's own rate. Both numbers are measured; the ratio scales the
  // buy-side arrival rate. null when either side is missing — then Scout moves nothing.
  const flowMult = (sib_grad_rate !== null && priors && priors.grad_rate > 0)
    ? Math.max(0.25, Math.min(4, (sib_grad_rate + 0.002) / (priors.grad_rate + 0.002)))
    : null;

  return {
    sim: { devPDump: pDump, devPDumpSource: sib_rug_rate !== null ? 'bytecode_siblings' : 'population', flowMult },
    line: `Scout: ${parts.join('; ')}.`,
    src: 'signals.state_snapshot.deploy.{creation_kind,bytecode.history}, contract_creations.deployer, raw_transfers(asset=token) for dev share'
      + (derived.available.token_outcomes ? ', token_outcomes' : ''),
    facts: { siblings, sib_grad_rate, sib_rug_rate, earlier_n, dev_share: st.dev_share, creation_kind: st.creation_kind, p_dump: pDump, flow_mult: flowMult,
      // the two features Scout owns in the v2 model (task G section 2)
      deployer_prior_t_rate: ctx.v2 ? ctx.v2.values.deployer_prior_t_rate : null,
      deployer_buy_share: depShare ?? null, prior_n: depPriors ? depPriors.prior_n : null },
  };
}

/**
 * The crew's display name. Identical to web/app/src/ui/common.js `crewName`, so a crew
 * named in a feed line and the same crew on the Crews page read the same (task L group E:
 * no raw crew ids in feed text).
 */
export const crewLabel = (id) => (!id ? 'a crew' : 'Crew ' + String(id).replace(/^crew_/, '').slice(0, 4).toUpperCase());

/* ------------------------------------------------------------------- Crew */
/**
 * Crews present among this token's buyers, and crew exits.
 *
 * The `background` flag and its zero-weighting are GONE (task G section 4). Measured: across
 * all 1,828 crews the maximum `presence_share_24h` is 0.0587 against a 0.5 threshold, so the
 * flag never fired — it was dead code encoding a false belief about this chain.
 *
 * Crew evidence also contributes ZERO to the v2 probability: measured alone out of sample it
 * scored AUC 0.514 +- 0.002 with the direction reversing between folds, and its membership is
 * a whole-history clustering that cannot be rebuilt as-of a block at all. The crews are still
 * shown, because they are real and the Crews page needs them.
 */
export async function crewAgent(st, ctx) {
  const { derived, asOf } = ctx;
  const buyers = [...st.buyers.keys()];
  const crews = await derived.crewsForWallets(buyers, asOf);
  const live = crews;

  const members = new Map();          // wallet -> crew doc
  for (const c of live) for (const m of c.members) if (st.buyers.has(m)) members.set(m, c);

  // an exit = a crew member that has sold out again inside the watch window
  let exits = 0;
  for (const [w] of members) {
    const b = st.buyers.get(w);
    if (b && b.usd_in > 0 && b.tokens <= 1e-9) exits++;
  }
  st.crew_exits = exits;
  st.crew_ids = new Set(live.map((c) => c._id));
  st.crew_wallets = new Set(members.keys());

  let line;
  if (!derived.available.crews) {
    line = 'Crew: crew membership is unavailable (the crews collection has not been built yet), '
      + 'so no crew is counted for this token.';
  } else {
    // Task L group E: no raw crew ids in anything the browser prints. The label is the
    // same one the Crews page uses (web/app/src/ui/common.js crewName), so the name in
    // the feed and the name on the Crews page are the same string.
    const names = live.map((c) => `${crewLabel(c._id)} (${pct(c.outcomes?.target_first)} target, median exit ${round(c.median_exit_multiple, 2)}×)`);
    line = live.length
      ? `Crew: ${live.length} crew${live.length === 1 ? '' : 's'} present — ${names.join(', ')}; `
        + `${members.size} member wallet${members.size === 1 ? '' : 's'} holding, ${exits} exited. `
        + 'Crew evidence carries no weight in the probability: measured alone it scored AUC 0.514 out of sample and reversed direction between folds.'
      : `Crew: no crew present among ${buyers.length} buyer${buyers.length === 1 ? '' : 's'}.`;
  }

  return {
    sim: { crewMembers: members, crewExits: exits },
    line,
    src: derived.available.crews
      ? `${CONFIG.COLL.crews}.{members,outcomes,median_exit_multiple}, raw_swaps for exits`
      : `${CONFIG.COLL.crews} not available`,
    facts: { crews_present: live.length, member_wallets: members.size, exits },
  };
}

/* ---------------------------------------------------------------- Wallets */
/** Every buyer's wallet_scores v2 record, and expected followers from follow_edges. */
export async function walletsAgent(st, ctx) {
  const { reader, derived, asOf, population } = ctx;
  const buyers = [...st.buyers.keys()];
  const scores = await reader.walletScores(buyers, asOf);
  const scored = buyers.filter((w) => scores.has(w));
  const tiers = scored.map((w) => toNum(scores.get(w).tier)).filter((v) => v !== null);
  const hits = scored.map((w) => toNum(scores.get(w).hit_rate)).filter((v) => v !== null);
  const holds = scored.map((w) => toNum(scores.get(w).avg_hold_seconds)).filter((v) => v > 0);
  const mults = scored.map((w) => toNum(scores.get(w).median_multiple)).filter((v) => v > 0);
  const tier3 = tiers.filter((t) => t >= 3).length;

  const edges = await derived.followersOf(buyers, asOf);
  const expected = edges.filter((e) => !st.buyers.has(e.follower));
  const followerScores = await reader.walletScores(expected.map((e) => e.follower), asOf);

  const pop = await population.walletDefaults();
  const parts = [];
  parts.push(`${scored.length} of ${buyers.length} buyers are scored (v2)`);
  if (tiers.length) parts.push(`${tier3} at tier 3+`);
  if (hits.length) parts.push(`median hit rate ${pct(median(hits))}`);
  if (holds.length) parts.push(`median hold ${Math.round(median(holds))}s`);
  if (mults.length) parts.push(`median exit ${round(median(mults), 2)}×`);
  if (!scored.length && pop) parts.push(`all buyers unscored, so population reflexes are used (hold ${Math.round(pop.hold_s_p50)}s, exit ${round(pop.mult_p50, 2)}×, n=${pop.n})`);
  parts.push(derived.available.follow_edges
    ? `${expected.length} follower${expected.length === 1 ? '' : 's'} expected from follow_edges`
    : 'expected followers unavailable (follow_edges not built yet)');

  return {
    sim: { scores, expected, followerScores },
    line: `Wallets: ${parts.join(', ')}.`,
    src: `wallet_scores.{tier,hit_rate,avg_hold_seconds,median_multiple,closed_positions}`
      + (derived.available.follow_edges ? `, ${CONFIG.COLL.follow_edges}.{follower,lag_blocks_p50,lag_blocks_p90,follow_rate}` : ''),
    facts: { buyers: buyers.length, scored: scored.length, tier3, hit_p50: median(hits), hold_p50: median(holds), mult_p50: median(mults), expected: expected.length },
  };
}

/* ------------------------------------------------------------------- Flow */
/** raw_swaps over the last 60 s: tx count, buy share, net USD, momentum. */
export async function flowAgent(st, ctx) {
  const { population } = ctx;
  const nowTs = st.last_ts;
  const win = 60;
  const recent = st.swaps.filter((s) => nowTs - s.ts <= win);
  const prev = st.swaps.filter((s) => nowTs - s.ts > win && nowTs - s.ts <= 2 * win);
  const n = recent.length;
  const buys = recent.filter((s) => s.side === 'buy');
  const sells = recent.filter((s) => s.side === 'sell');
  const buy_usd = buys.reduce((a, s) => a + (s.usd || 0), 0);
  const sell_usd = sells.reduce((a, s) => a + (s.usd || 0), 0);
  const buy_share = n ? buys.length / n : null;
  const net_usd = buy_usd - sell_usd;
  const span = n ? Math.max(1, nowTs - Math.min(...recent.map((s) => s.ts))) : null;
  const tx_per_min = span ? (n * 60) / Math.min(win, span) : null;
  const momentum = prev.length ? (n / Math.max(1, prev.length)) : null;

  const pop = await population.flowDefaults(st.last_block).catch(() => null);
  const parts = [`${n} swap${n === 1 ? '' : 's'} in the last ${win}s`];
  if (buy_share !== null) parts.push(`${pct(buy_share)} buys`);
  parts.push(`net ${usd(net_usd)}`);
  if (momentum !== null) parts.push(`${momentum >= 1 ? 'up' : 'down'} ${round(momentum, 2)}× on the previous minute`);
  if (pop) parts.push(`the median young token on this chain does ${round(pop.tx_per_min_p50, 1)} swaps/min`);
  else parts.push('no population flow baseline yet');
  // the two features Flow owns in the v2 model, counted in BLOCKS, not seconds
  const v2 = ctx.v2 ? ctx.v2.values : null;
  if (v2 && v2.buy_share_60s !== null) parts.push(`${pct(v2.buy_share_60s)} of the last ${ctx.model ? ctx.model.windowBlocks : 594} blocks' dollar volume was buying`);
  if (v2 && v2.momentum_ln !== null) parts.push(`price ${v2.momentum_ln >= 0 ? 'up' : 'down'} ${round(Math.exp(v2.momentum_ln), 3)}× over that window`);

  return {
    sim: {
      buysPerS: n ? buys.length / Math.min(win, span || win) : 0,
      sellsPerS: n ? sells.length / Math.min(win, span || win) : 0,
      buyUsd: buys.length ? median(buys.map((s) => s.usd || 0).filter((v) => v > 0)) : null,
      sellUsd: sells.length ? median(sells.map((s) => s.usd || 0).filter((v) => v > 0)) : null,
      buySigma: logSpread(buys.map((s) => s.usd || 0)),
      sellSigma: logSpread(sells.map((s) => s.usd || 0)),
    },
    line: `Flow: ${parts.join(', ')}.`,
    src: 'raw_swaps.{direction,quote_usd,ts,block} for this token over the last 60s (index token_1_ts_-1)',
    facts: { n, buy_share, net_usd, tx_per_min, momentum,
      buy_share_60s: v2 ? v2.buy_share_60s : null, momentum_ln: v2 ? v2.momentum_ln : null },
  };
}

/** wallet_class for the `trade` message (CONTRACT §2). The `background` class is gone. */
export function classifyWallet(wallet, score, inCrew) {
  if (inCrew) return 'crew';
  if (!score) return 'unscored';
  const tier = toNum(score.tier);
  const hold = toNum(score.avg_hold_seconds);
  const closed = toNum(score.closed_positions);
  if (tier !== null && tier >= 3) return 'tier3';
  if (hold !== null && hold > 0 && hold < 120 && closed >= 5) return 'flipper';
  if (closed !== null && closed <= 1) return 'fresh';
  return 'unscored';
}
