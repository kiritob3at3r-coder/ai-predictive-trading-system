'use strict';
/**
 * RULING 3.0 SECTION 5 — THE WALLETS PAGE.
 *
 * 5.1 Rank by REALIZED profit from tokens the wallet did not launch. Positions on tokens deployed
 *     by the wallet or its dev group are excluded from the ranking and still visible on its page.
 *     The GOOD score is a secondary column.
 * 5.2 Columns: wallet, type tag, realized profit, win rate, tokens traded, average hold time, last
 *     active, gmgn link.
 * 5.3 A missing value is "—" WITH ITS REASON, never "unknown (this component is not defined…)".
 * 5.4 Filters: hide inactive (no trade in 7 days), hide bots, hide dev-linked.
 *
 * WHY THE EXCLUSION MATTERS, in one sentence: a wallet that launches a token and sells its own
 * supply into the buyers books that as profit, and ranking on total profit puts exactly those
 * wallets at the top. The ranking figure has their own launches taken out; both numbers are served,
 * because the difference between them is itself the interesting thing about a wallet.
 *
 * The ranking is precomputed by phase2/A1-wallet-ranking.mjs over 16.6 million positions. This
 * reads it, attaches the labels and the hold time, and writes every "we do not know" as a sentence.
 */
const { col } = require('../db/apts');
const readonly = require('../db/readonly');

const DAY = 86400;

/** 5.3 — a missing value is a dash and a reason, never a bare blank and never a code */
const unknown = (why) => ({ value: null, unknown: true, why });

/** 5.2 — the type tag, from the labels R4 already wrote plus whether the address has code */
function typeTag(labels, isContract, devLinked) {
  if (isContract) return { tag: 'bot contract', why: 'this address has code: it is a contract, not a person’s wallet' };
  if (devLinked) return { tag: 'dev-linked', why: 'it has traded tokens it or its funder created' };
  if (labels.includes('SNIPER')) return { tag: 'sniper', why: 'it buys within seconds of a launch, over and over' };
  if (labels.includes('GOOD')) return { tag: 'trader', why: 'it has a record of selling above entry' };
  return { tag: 'trader', why: 'nothing in particular is known about how it trades' };
}

async function view({ limit, hideInactive, hideBots, hideDevLinked } = {}) {
  const RANK = await col('wallet_ranking_v1');
  const META = await col('wallet_ranking_meta_v1');
  const meta = await META.findOne({ _id: 'meta' });

  const base = {
    what_this_is: 'Wallets ranked by the money they actually made trading tokens they did not launch.'
      + ' A wallet that creates a token and sells its own supply into the buyers books that as'
      + ' profit, so those positions are taken out of the ranking figure — and still shown, because'
      + ' the gap between the two numbers says a lot about a wallet.',
    built_at: meta ? meta.built_at : null,
    positions_read: meta ? meta.positions_read : null,
    own_launch_positions: meta ? meta.own_launch_positions : null,
    dropped_from_top_100: meta ? meta.dropped_from_top_100 : null,
    dropped_note: meta && typeof meta.dropped_from_top_100 === 'number'
      ? `${meta.dropped_from_top_100} of the top 100 by total profit fall out of the top 100 once `
        + 'their own launches are excluded.'
      : null,
    coverage_note: meta
      ? `${(meta.tokens_with_creator || 0).toLocaleString('en-US')} tokens have a creator on record, `
        + 'so the exclusion is applied wherever we know who made the token. Where we do not, the '
        + 'position is counted — we do not guess a creator.'
      : null,
    paper_only: true,
  };

  if (!meta) {
    return { ...base, rows: [],
      why_empty: 'The ranking has not been built yet. It is one pass over every position we hold, '
        + 'and it runs as a batch rather than on a page load.' };
  }

  const n = Math.max(1, Math.min(200, Number(limit) || 100));
  /* read more than we need, because the filters below remove rows */
  const raw = await RANK.find({}, { projection: {
    wallet: 1, ranked_profit_usd: 1, total_profit_usd: 1, own_launch_profit_usd: 1,
    own_launch_positions: 1, positions: 1, priced_positions: 1, unpriced_positions: 1,
    wins: 1, win_rate: 1, last_entry_ts: 1, is_contract: 1 } })
    .sort({ ranked_profit_usd: -1 }).limit(n * 4).toArray();
  const ids = raw.map((r) => r.wallet);

  /* the labels, and the hold time and token count from the indexer's own wallet record */
  const LAB = await col('r4_wallet_labels');
  const labRows = ids.length ? await LAB.find({ _id: { $in: ids } },
    { projection: { labels: 1, good: 1, tokens_traded: 1 } }).toArray() : [];
  const byLab = new Map(labRows.map((r) => [r._id, r]));

  let byScore = new Map();
  try {
    const WS = await readonly.collection('wallet_scores');
    const rows = ids.length ? await WS.findArray({ wallet: { $in: ids } },
      { projection: { wallet: 1, avg_hold_seconds: 1, closed_positions: 1, hit_rate: 1, tier: 1 } }) : [];
    byScore = new Map(rows.map((r) => [String(r.wallet).toLowerCase(), r]));
  } catch { /* no scores available: the hold time is reported as unknown, with its reason */ }

  const nowS = Math.floor(Date.now() / 1000);
  const out = [];
  for (const r of raw) {
    const lab = byLab.get(r.wallet) || {};
    const labels = Array.isArray(lab.labels) ? lab.labels : [];
    const sc = byScore.get(r.wallet) || null;
    const devLinked = (r.own_launch_positions || 0) > 0;
    /* a FACT from the chain (phase2/A2-wallet-contracts.mjs asks eth_getCode), not an inference
     * from a label - our labels say nothing about having code. `null` means not yet checked. */
    const isContract = r.is_contract === true;
    const t = typeTag(labels, isContract, devLinked);

    const row = {
      wallet: r.wallet,
      type: t.tag, type_why: t.why,
      contract_checked: r.is_contract === true || r.is_contract === false,
      profit_usd: r.ranked_profit_usd,
      total_profit_usd: r.total_profit_usd,
      own_launch_profit_usd: r.own_launch_profit_usd,
      own_launch_positions: r.own_launch_positions || 0,
      own_launch_note: devLinked
        ? `${r.own_launch_positions} of its positions are on tokens it or its funder created, worth `
          + `$${Math.round(r.own_launch_profit_usd).toLocaleString('en-US')}. They are not in the figure above.`
        : null,
      win_rate: r.win_rate === null || r.win_rate === undefined
        ? unknown('none of its positions could be priced, so there is no win rate to give')
        : { value: Math.round(r.win_rate * 1000) / 10 },
      tokens_traded: Number.isFinite(lab.tokens_traded) ? { value: lab.tokens_traded }
        : unknown('we hold no token count for this wallet'),
      avg_hold_seconds: sc && Number.isFinite(sc.avg_hold_seconds) ? { value: Math.round(sc.avg_hold_seconds) }
        : unknown('we have no closed-position record for this wallet, so there is no hold time'),
      last_active_ts: r.last_entry_ts || null,
      last_active_note: r.last_entry_ts ? null : 'we have no dated position for this wallet',
      good_score: sc && Number.isFinite(sc.tier) ? { value: sc.tier }
        : (labels.includes('GOOD') ? { value: null, unknown: true, why: 'labelled a good trader, but its score is not on record' }
          : unknown('this wallet has no good-trader score')),
      is_good: labels.includes('GOOD'),
      positions: r.positions, priced_positions: r.priced_positions,
      unpriced_positions: r.unpriced_positions,
      inactive: r.last_entry_ts ? (nowS - Number(r.last_entry_ts)) > 7 * DAY : null,
    };
    if (hideInactive && row.inactive === true) continue;
    if (hideBots && row.type === 'bot contract') continue;
    if (hideDevLinked && devLinked) continue;
    out.push(row);
    if (out.length >= n) break;
  }

  return { ...base, rows: out, shown: out.length,
    filters_applied: {
      hide_inactive: Boolean(hideInactive), hide_bots: Boolean(hideBots), hide_dev_linked: Boolean(hideDevLinked),
    },
    bot_note: 'A wallet is called a bot contract when the chain says the address has code. Each '
      + 'ranked wallet is checked once, directly; a wallet we could not check is shown as a trader '
      + 'rather than guessed at.' };
}

module.exports = { view };
