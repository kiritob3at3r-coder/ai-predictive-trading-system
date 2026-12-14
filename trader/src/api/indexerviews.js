'use strict';
/**
 * Read-only views over the indexer for /api/crews and /api/wallet/:address (Crews page).
 * Every read goes through src/db/readonly.js. Collections task B has not built yet return an
 * honest `available:false` with an empty list — never a placeholder number.
 */
const readonly = require('../db/readonly');

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * @param limit  how many crews
 * @param crew   optional crew id to expand; defaults to the most active crew, so the Crews
 *               page always has a launch strip to draw. The `background` flag it used to
 *               skip on is dropped (docs/DATA_FACTS.md: across all 1,828 crews the maximum
 *               presence_share_24h is 0.0587 against a 0.5 threshold, so it never fired),
 *               and task L group E removes the wording from the UI as well.
 */
async function crews(limit = 50, crew = null) {
  if (!(await readonly.hasCollection('crews'))) {
    return { available: false, note: 'the derived collection `crews` does not exist yet (task B owns it)',
      crews: [], crew_launches: [], launch_outcomes: '', selected_crew: null };
  }
  const c = await readonly.collection('crews');
  const rows = await c.findArray({}, { sort: { launches_24h: -1 }, limit: Math.min(Number(limit) || 50, 200) });

  // the launch strip for one crew: {crew, token, block, outcome, i} plus the outcome string
  const pick = crew || (rows[0] || {})._id || null;
  const launches = pick ? (await crewLaunches(pick, 60)).launches : [];
  const crew_launches = launches.map((l, i) => ({
    crew: l.crew, token: l.token, block: l.block, outcome: l.outcome, i,
    members_in: l.members_in === undefined ? null : l.members_in,
    usd_in: l.usd_in === undefined ? null : l.usd_in
  }));
  return {
    available: true,
    crews: rows,
    selected_crew: pick,
    crew_launches,
    launch_outcomes: crew_launches.map((l) => l.outcome || 'O').join('')
  };
}

async function crewLaunches(crew, limit = 50) {
  if (!(await readonly.hasCollection('crew_launches'))) return { available: false, launches: [] };
  const c = await readonly.collection('crew_launches');
  return { available: true, launches: await c.findArray({ crew }, { sort: { block: -1 }, limit: Math.min(Number(limit) || 50, 200) }) };
}

async function wallet(address) {
  if (!ADDR.test(address || '')) { const e = new Error('address must be 0x + 40 hex'); e.code = 'BAD_ADDRESS'; throw e; }
  const a = address.toLowerCase();

  const [walletsCol, scoresCol, posCol, fundCol] = await Promise.all([
    readonly.collection('wallets'), readonly.collection('wallet_scores'),
    readonly.collection('wallet_positions'), readonly.collection('funding_edges')
  ]);

  const [doc, scores, positions, fundedBy, funded] = await Promise.all([
    walletsCol.findOneNormalized({ _id: a }),
    scoresCol.findArray({ wallet: a }, { sort: { weights_version: -1 }, limit: 5 }),
    posCol.findArray({ wallet: a }, { limit: 200 }),
    fundCol.findArray({ child: a }, { limit: 20 }),
    fundCol.findArray({ parent: a }, { limit: 20 })
  ]);

  const closed = positions.filter((p) => p.status === 'closed' && !p.excluded_from_scoring);
  const realized = closed.reduce((s, p) => s + (Number(p.realized_pnl_usd) || 0), 0);

  let crew = null;
  if (await readonly.hasCollection('crews')) {
    const c = await readonly.collection('crews');
    crew = await c.findOneNormalized({ members: a }, { projection: { _id: 1, background: 1, outcomes: 1, launches_24h: 1, presence_share_24h: 1 } });
  }

  const score2 = scores.find((s) => s.weights_version === 2) || scores[0] || null;

  return {
    address: a,
    found: Boolean(doc || scores.length || positions.length),
    // Flat summary under `wallet`, with the field names the Crews page reads. Everything below
    // is the same data in full detail; this object exists so the frontend needs no reshaping.
    wallet: {
      address: a,
      class: doc ? doc.class : null,
      tier: score2 ? score2.tier : null,
      tx_count: doc ? (doc.tx_count === undefined ? null : doc.tx_count) : null,
      closed_positions: score2 ? score2.closed_positions : null,
      hit_rate: score2 ? score2.hit_rate : null,
      median_multiple: score2 ? score2.median_multiple : null,
      avg_hold_seconds: score2 ? score2.avg_hold_seconds : null,
      realized_pnl_usd_total: score2 ? score2.realized_pnl_usd_total : null,
      is_contract: doc ? Boolean(doc.is_contract) : null,
      // the first funding hop, as a single object; the full list stays in `funded_by` below
      funded_by: fundedBy.length
        ? { parent: fundedBy[0].parent, hop: fundedBy[0].hop, asset: fundedBy[0].asset,
            ts: fundedBy[0].ts, amount_usd: fundedBy[0].amount_usd === undefined ? null : fundedBy[0].amount_usd }
        : null
    },
    class: doc ? doc.class : null,
    class_evidence: doc ? doc.class_evidence || null : null,
    flags: doc ? doc.flags || [] : [],
    is_contract: doc ? Boolean(doc.is_contract) : null,
    funder: doc ? doc.funder || null : null,
    scores,
    score: score2,
    positions_total: positions.length,
    positions_open: positions.filter((p) => p.status === 'open').length,
    positions_closed: closed.length,
    realized_pnl_usd_total: closed.length ? round(realized, 6) : null,
    funded_by: fundedBy,
    funded: funded.length,
    crew: crew ? { crew: crew._id, background: crew.background, outcomes: crew.outcomes,
      launches_24h: crew.launches_24h, presence_share_24h: crew.presence_share_24h } : null,
    crews_available: Boolean(crew) || await readonly.hasCollection('crews'),
    source: 'indexer (read-only)'
  };
}

const round = (x, d) => Number.isFinite(x) ? Math.round(x * Math.pow(10, d)) / Math.pow(10, d) : null;

module.exports = { crews, crewLaunches, wallet, ADDR };
