'use strict';
/**
 * PG-1 (Wallets) and PG-2 (one wallet) — server side, R4 Section 4.
 *
 * Reads ONLY: apts.r4_wallet_labels, apts.r4_positions, apts.token_state_v4, apts.r4_token_signal,
 * rhintel.tokens through the read-only gateway. Writes ONLY by APPENDING owner verdicts to
 * golden/owner_verdicts.json, through the same secret file as the other owner pages.
 *
 * Nothing is computed in the browser (1.30.1): every value including each "unknown (reason)" string
 * is produced here, and addresses print IN FULL (1.3).
 *
 * PG-2 (b) requires each position to say whether it counted toward the score and, if not, WHY - so
 * the reason travels with the row rather than being inferred from a blank.
 */
const fs = require('fs');
const path = require('path');
const { col } = require('../db/apts');
const ro = require('../db/readonly');
const { secretOk, SECRET_FILE } = require('./launchpads');

const VERDICTS_FILE = path.join('/home/apts', 'golden/owner_verdicts.json');
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const EXPLORER = (a) => `https://robin.etherscan.io/address/${a}`;
const TOKLINK = (a) => `https://robin.etherscan.io/token/${a}`;
const TXLINK = (h) => `https://robin.etherscan.io/tx/${h}`;
const GMGN_T = (a) => `https://gmgn.ai/robinhood/token/${a}`;
const GMGN_W = (a) => `https://gmgn.ai/robinhood/address/${a}`;
const COMPONENTS = [
  ['entry_room', 'entry room (ATH / weighted entry market cap)'],
  ['exit_multiple', 'exit multiple (weighted exit / weighted entry)'],
  ['top_exit_multiple', 'top exit multiple (best exit / weighted entry)'],
  ['stake', 'stake (median invested per position)'],
  ['profit_per_position', 'profit per position (median)'],
  ['total_profit', 'total profit across WINNER positions'],
  ['profit_per_dollar', 'profit per $1 (median)'],
  ['repeat', 'repeat (WINNER positions in profit)'],
];

const unknown = (reason) => ({ unknown: true, text: `unknown (${reason})` });
const known = (text, value) => ({ unknown: false, text, value });
const usd = (v, reason) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? unknown(reason || 'not recorded')
  : known((Number(v) < 0 ? '-$' : '$') + Math.abs(Number(v)).toLocaleString('en-US', { maximumFractionDigits: 2 }), Number(v)));
const numf = (v, reason, digits = 2) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? unknown(reason || 'not recorded')
  : known(Number(v).toLocaleString('en-US', { maximumFractionDigits: digits }), Number(v)));
const pct = (v, reason) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? unknown(reason || 'not recorded')
  : known((Number(v) * 100).toFixed(1) + '%', Number(v)));
const score = (v) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? unknown('no component of the score is defined for this wallet')
  : known(Number(v).toFixed(2), Number(v)));
const when = (ts) => (ts === null || ts === undefined ? unknown('no timestamp')
  : known(new Date(Number(ts) * 1000).toISOString().replace('T', ' ').slice(0, 19) + 'Z', Number(ts)));
const ageText = (s) => {
  if (s === null || s === undefined) return unknown('age not recorded');
  const n = Number(s);
  if (n < 3600) return known(`${Math.round(n / 60)} min old`, n);
  if (n < 86400) return known(`${(n / 3600).toFixed(1)} h old`, n);
  return known(`${(n / 86400).toFixed(1)} days old`, n);
};

/** PG-1: the top 100 GOOD wallets by score, with the eight raw components */
async function list(opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
  const WL = await col('r4_wallet_labels');
  const rows = await WL.find({ good: true, score: { $ne: null } })
    .sort({ score: -1 }).limit(limit).toArray();
  const totals = {
    good: await WL.countDocuments({ good: true }),
    scammer: await WL.countDocuments({ scammer: true }),
    sniper: await WL.countDocuments({ sniper: true }),
    normal: await WL.countDocuments({ normal: true }),
    wallets: await WL.estimatedDocumentCount(),
  };
  return {
    totals,
    components: COMPONENTS.map(([k, label]) => ({ key: k, label })),
    as_of: when(rows.length ? rows[0].scored_at ?? rows[0].computed_at : null),
    rows: rows.map((w, i) => ({
      rank: i + 1,
      wallet: w._id,
      explorer: EXPLORER(w._id), gmgn: GMGN_W(w._id),
      score: score(w.score),
      score_components_used: known(`${w.score_components_used ?? 0} of 8`),
      components: Object.fromEntries(COMPONENTS.map(([k]) => [k,
        k === 'stake' || k === 'profit_per_position' || k === 'total_profit'
          ? usd(w.components ? w.components[k] : null, 'this component is not defined for this wallet')
          : numf(w.components ? w.components[k] : null, 'this component is not defined for this wallet', 3)])),
      percentiles: Object.fromEntries(COMPONENTS.map(([k]) => [k,
        numf(w.score_percentiles ? w.score_percentiles[k] : null, 'not scored on this component')])),
      winner_positions: numf(w.winner_positions, 'no WINNER position'),
      scam_share: w.scam_share === null || w.scam_share === undefined
        ? unknown(w.scam_share_reason ?? 'no token with a known SCAM status (R4 3.5)') : pct(w.scam_share),
      labels: w.labels ?? [],
      cluster_size: numf(w.funders ? w.funders.length : null, 'no funding source found for this wallet'),
      tokens_counted: numf(w.tokens_counted, 'no position counts toward the score'),
      total_profit_usd: usd(w.info_total_profit_usd, 'profit unknown: see its positions'),
      profit_percentile: numf(w.info_profit_percentile, 'not ranked'),
    })),
    verdicts: verdictIndex(),
  };
}

/** PG-2: one wallet, with its full token history */
async function detail(addr, opts = {}) {
  const a = String(addr || '').toLowerCase();
  if (!ADDR_RE.test(a)) return { error: 'not_an_address' };
  const WL = await col('r4_wallet_labels'), P = await col('r4_positions');
  const ST = await col('token_state_v4'), TS = await col('r4_token_signal');
  const w = await WL.findOne({ _id: a });
  if (!w) {
    return { found: false, wallet: a, explorer: EXPLORER(a), gmgn: GMGN_W(a),
      message: 'this address has no wallet-label row: it made no non-dust trade of a token in the universe, or it is infrastructure excluded under R4 3.1' };
  }

  const filter = opts.filter === 'winner' ? { token_is_winner: true }
    : opts.filter === 'scam' ? { token_is_scam: true } : {};
  const positions = await P.find({ wallet: a, ...filter }).sort({ entry_ts: -1 }).limit(500).toArray();
  const tokIds = positions.map((p) => p.token);
  const T = await ro.collection('tokens');
  const [metas, states, sigs] = await Promise.all([
    tokIds.length ? T.find({ _id: { $in: tokIds } }, { projection: { symbol: 1, name: 1 } }).toArray() : [],
    tokIds.length ? ST.find({ _id: { $in: tokIds } }, { projection: { labels: 1, scam_types: 1, band: 1,
      winner: 1, winner_percentile: 1, launch_type: 1, launch_mcap: 1, ath_mcap: 1 } }).toArray() : [],
    tokIds.length ? TS.find({ _id: { $in: tokIds } }, { projection: { max_good_score: 1, good_buyers: 1 } }).toArray() : [],
  ]);
  const mOf = new Map(metas.map((m) => [String(m._id), m]));
  const sOf = new Map(states.map((s) => [String(s._id), s]));
  const gOf = new Map(sigs.map((s) => [String(s._id), s]));

  return {
    found: true,
    wallet: a, explorer: EXPLORER(a), gmgn: GMGN_W(a),
    header: {
      score: score(w.score),
      score_components_used: known(`${w.score_components_used ?? 0} of 8`),
      score_reason: w.score_reason ?? null,
      components: COMPONENTS.map(([k, label]) => ({
        key: k, label,
        raw: (k === 'stake' || k === 'profit_per_position' || k === 'total_profit')
          ? usd(w.components ? w.components[k] : null, 'not defined for this wallet')
          : numf(w.components ? w.components[k] : null, 'not defined for this wallet', 3),
        percentile: numf(w.score_percentiles ? w.score_percentiles[k] : null, 'not scored on this component'),
      })),
      labels: (w.labels ?? []).map((l) => ({ label: l, rule_id: (w.rule_ids ?? {})[l] ?? null,
        as_of_block: w.as_of_block ?? null })),
      scammer_limbs: w.scammer_limbs ?? [],
      good_reasons_against: w.good_reasons_against ?? [],
      scam_share: w.scam_share === null || w.scam_share === undefined
        ? unknown(w.scam_share_reason ?? 'no token with a known SCAM status (R4 3.5)') : pct(w.scam_share),
      sniper_share: w.sniper_share === null || w.sniper_share === undefined
        ? unknown('no first buy of this wallet could be timed against a launch') : pct(w.sniper_share),
      tokens_traded: numf(w.tokens_traded), tokens_counted: numf(w.tokens_counted),
      tokens_partial: numf(w.tokens_partial),
      no_positions: !!w.no_positions,
      funding_sources: (w.funders ?? []).map((f) => ({ address: f, explorer: EXPLORER(f) })),
      cluster_checked: !!w.cluster_checked, cluster_tainted: !!w.cluster_tainted,
      information: {
        profit_percentile: numf(w.info_profit_percentile, 'not ranked'),
        profit_share_max: pct(w.info_profit_share_max, 'no profitable position on a token with a profit total'),
        profit_share_median: pct(w.info_profit_share_median, 'no profitable position'),
        top3_count: numf(w.info_top3_count, 'never in a token top 3'),
        insider_flag: 'not set — the owner sets the INSIDER rule after seeing these distributions (R4 3.6)',
      },
      computed_at: when(w.computed_at),
    },
    positions: positions.map((p) => {
      const m = mOf.get(p.token) ?? {}, st = sOf.get(p.token) ?? {}, g = gOf.get(p.token);
      return {
        token: p.token, symbol: m.symbol ?? null, name: m.name ?? null,
        token_page: `/#/token/${p.token}`, explorer: TOKLINK(p.token), gmgn: GMGN_T(p.token),
        token_labels: st.labels ?? [], scam_types: st.scam_types ?? [],
        band: st.band ?? null, winner: !!st.winner,
        winner_percentile: numf(st.winner_percentile, 'too few earlier tokens in band'),
        launch_type: st.launch_type ?? null,
        entry_mcap: usd(p.entry_mcap, 'no priced buy'),
        entry_time: when(p.entry_ts),
        weighted_entry_mcap: usd(p.weighted_entry_mcap, 'no priced buy'),
        weighted_exit_mcap: usd(p.weighted_exit_mcap, 'never sold, or no sell could be priced'),
        top_exit_mcap: usd(p.top_exit_mcap, 'never sold'),
        invested_usd: usd(p.invested_usd), received_usd: usd(p.received_usd),
        remaining_value_usd: p.remaining_value_usd === null || p.remaining_value_usd === undefined
          ? unknown(p.remaining_value_reason ?? 'no current price') : usd(p.remaining_value_usd),
        remaining_value_note: p.remaining_value_reason ?? null,
        priced_at_block: numf(p.remaining_value_priced_at_block, 'not priced from a trade'),
        price_age: ageText(p.remaining_value_price_age_s),
        /* profit_reason first: under ruling 1.45 a position can have no cost basis at all - every
         * trade on it was a fee slice, a push, dust or unpriced - and then the honest answer is
         * "no counted buy", not "no current price" */
        profit_usd: usd(p.profit_usd, p.profit_reason ?? p.remaining_value_reason ?? 'profit unknown'),
        profit_note: p.profit_reason ?? null,
        profit_per_dollar: numf(p.profit_per_dollar, 'nothing invested, or value unknown'),
        buys: numf(p.buys), sells: numf(p.sells),
        pushed_in_tokens: numf(p.tokens_pushed_in, 'nothing was pushed into this wallet'),
        pushes: numf(p.pushes),
        fee_or_dust_note: (p.dust_trades || p.unpriced_trades)
          ? `${p.dust_trades ?? 0} trade(s) below the $1.50 dust floor, ${p.unpriced_trades ?? 0} that could not be priced` : null,
        exits: (p.exits ?? []).slice(0, 40).map((e) => ({
          block: e.block, time: when(e.ts), tx: e.tx, tx_link: e.tx ? TXLINK(e.tx) : null,
          usd: usd(e.usd), mcap: usd(e.mcap, 'market cap at this sell unknown'),
          share_of_position: pct(e.share_of_position, 'nothing bought to compare against'),
        })),
        counted_toward_score: !!p.counts_toward_score,
        not_counted_reason: p.not_counted_reason ?? null,
        partial: !!p.partial,
        partial_reason: p.partial_reason ?? null,
        good_wallet_signal: g ? known(`${g.max_good_score.toFixed(2)} best of ${g.good_buyers} GOOD buyers`) : unknown('no GOOD wallet has bought this token'),
      };
    }),
    position_count_shown: positions.length,
    filter: opts.filter ?? 'all',
    verdicts: verdictIndex()[a] ?? {},
  };
}

function readVerdicts() {
  try { return JSON.parse(fs.readFileSync(VERDICTS_FILE, 'utf8')); } catch { return { entries: [] }; }
}
function verdictIndex() {
  const out = {};
  for (const e of readVerdicts().entries ?? []) {
    const t = String(e.token ?? e.address ?? '').toLowerCase();
    if (!ADDR_RE.test(t)) continue;
    out[t] = out[t] ?? {};
    out[t][String(e.label_judged ?? '')] = { verdict: e.verdict ?? null, note: e.note ?? null,
      time_text: e.time ? new Date(Number(e.time) * 1000).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : null };
  }
  return out;
}

/** PG-3 on a wallet or one of its positions. Appended, never overwritten. */
async function verdict(body, opts = {}) {
  const file = opts.verdictsFile ?? VERDICTS_FILE;
  const a = String(body.address || '').toLowerCase();
  if (!ADDR_RE.test(a)) return { status: 400, body: { error: 'not_an_address' } };
  const v = String(body.verdict || '');
  if (!['correct', 'wrong'].includes(v)) return { status: 400, body: { error: 'verdict must be correct or wrong' } };
  const judged = String(body.label_judged || '').slice(0, 96);
  if (!judged) return { status: 400, body: { error: 'label_judged is required' } };
  const position = body.position ? String(body.position).toLowerCase() : null;
  if (position && !ADDR_RE.test(position)) return { status: 400, body: { error: 'position must be a token address' } };

  const f = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { entries: [] }; } })();
  f.entries = f.entries ?? [];
  const entry = { time: Math.floor(Date.now() / 1000), token: a, address: a,
    position_token: position, label_judged: judged, verdict: v,
    note: body.note ? String(body.note).slice(0, 2000) : null,
    page: position ? 'wallet position' : 'wallet', explorer: EXPLORER(a), gmgn: GMGN_W(a) };
  f.entries.push(entry);                                      // APPEND ONLY
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(f, null, 2) + '\n');
  const D = await col('owner_verdicts_v4');
  await D.insertOne({ ...entry, source: 'wallets page' });
  return { status: 200, body: { ok: true, appended: entry, total_verdicts: f.entries.length } };
}

module.exports = { list, detail, verdict, verdictIndex, secretOk, SECRET_FILE, VERDICTS_FILE };
