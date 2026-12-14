// Crews page. Reads GET /api/crews and GET /api/wallet/:address.
import { S } from '../store.js';
import { esc, has, num } from '../util.js';
import { $, tip, EMPTY, waiting, crewName } from './common.js';
import { loadWallet } from '../net/source.js';
import { addrLink, short } from '../links.js';

export let crewSel = null;
export function setCrew(id) { crewSel = id; S.rev++; }

const nameOf = (c) => c.name || crewName(c._id || c.id) || 'Crew';
const hitOf = (c) => (c.outcomes && has(c.outcomes.target_first) ? Math.round(c.outcomes.target_first * 100) : null);

// ---- task L group D -------------------------------------------------------
// CONTRACT §1: "cap components at 12 members and split by strongest pairs". A crew
// showing exactly 12 wallets is therefore at the cap, not a crew that happens to have
// twelve members, and the page must not present the capped number as a discovered one.
//
// MEASURED (2026-09-23, uncapped connected components of the same co-buy graph, from
// the builder's own scan of 218,370 launches — status/L-owner-audit.md group D):
//   566 components, 13,072 wallets. Median component 4 wallets, p90 21, MAX 8,810.
//   464 of 566 (82%) are already at or under 12 and the cap never touches them;
//   102 are above it, and one of those holds 8,810 wallets — 84% of every wallet in a
//   component. The 12-wallet crews at the top of this list are fragments of that one
//   blob, which is also why they dominate a sort by launches.
const CREW_CAP = 12;
const CAP_TIP = ['Twelve is the cap, not a measurement',
  'Crews are the connected components of the co-buy graph, capped at 12 members (CONTRACT section 1). '
  + 'Measured on 2026-09-23 without the cap, the same graph gives 566 components over 13,072 wallets: '
  + 'the median component is 4 wallets and 82% are already 12 or fewer, but the largest single component '
  + 'holds 8,810 wallets. A crew shown at exactly 12 is a fragment of a component that was larger.',
  'derived crews.members, capped at 12'];

// The launch count. The panel is headed "seen in the last 24 hours", so the number
// beside every crew is `launches_24h` — the SAME measure the detail panel and the
// matrix use. It used to print `launches_seen`, which is all-time: the list said
// "12,251 launches" under a 24-hour heading while the detail panel said 484.
const launches24 = (c) => (has(c.launches_24h) ? c.launches_24h : null);
const launchesAll = (c) => (has(c.launches_seen) ? c.launches_seen : null);

function matrixHTML() {
  const launches = S.crewLaunches, outs = S.launchOutcomes;
  if (!Array.isArray(launches) || !launches.length || !Array.isArray(outs) || !outs.length) return '';
  const order = (S.crews || []).map((c) => c._id || c.id);
  const crews = Array.from(new Set(launches.map((l) => l.crew)))
    .sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  const cw = 23, lw = 70, W = lw + outs.length * cw, H = (crews.length + 1) * 26 + 30;
  const present = (crew, i) => launches.some((l) => l.crew === crew && l.i === i);
  let s = '<div style="margin-top:22px;padding-top:18px;border-top:1px solid var(--line)"><h2>The last ' + outs.length + ' launches</h2>'
    + '<p class="sub">A dot means the crew bought in the first seconds. The bottom row is how the launch ended. A crew that is everywhere, win or lose, tells you nothing.</p>'
    + '<div style="overflow-x:auto;margin-top:12px"><svg viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" role="img" aria-label="Crew presence at the last launches and their outcomes">';
  crews.forEach((r, j) => {
    const y = 14 + j * 26;
    const bg = (S.crews || []).find((c) => (c._id || c.id) === r);
    s += '<text x="0" y="' + (y + 4) + '" font-size="12" font-weight="600" fill="var(--ink)">' + esc(bg ? nameOf(bg) : crewName(r)) + '</text>';
    outs.forEach((_, i) => {
      const x = lw + i * cw + 8;
      s += present(r, i)
        ? '<circle cx="' + x + '" cy="' + y + '" r="5.5" fill="var(--crew)" fill-opacity="0.95"/>'
        : '<circle cx="' + x + '" cy="' + y + '" r="2" fill="var(--line2)"/>';
    });
  });
  const y = 14 + crews.length * 26 + 6;
  s += '<text x="0" y="' + (y + 4) + '" font-size="12" font-weight="600" fill="var(--ink2)">Outcome</text>';
  outs.forEach((o, i) => {
    const x = lw + i * cw + 8, col = o === 'T' ? 'var(--up)' : o === 'S' ? 'var(--down)' : 'var(--wait)';
    s += '<rect x="' + (x - 6) + '" y="' + (y - 7) + '" width="12" height="14" rx="3" fill="' + col + '"><title>'
      + (o === 'T' ? 'Reached +50% first' : o === 'S' ? 'Fell to −50% first' : 'Neither in 5 minutes') + '</title></rect>';
  });
  s += '<text x="' + lw + '" y="' + (H - 2) + '" font-size="11" fill="var(--ink3)">older</text>'
    + '<text x="' + W + '" y="' + (H - 2) + '" font-size="11" fill="var(--ink3)" text-anchor="end">newest</text></svg></div>'
    + '<div class="legend" style="position:static;margin-top:8px;display:flex;gap:14px;font-size:12px;color:var(--ink2)">'
    + '<span><i class="sw" style="background:var(--up);height:8px;width:12px"></i> reached +50% first</span>'
    + '<span><i class="sw" style="background:var(--down);height:8px;width:12px"></i> fell to −50% first</span>'
    + '<span><i class="sw" style="background:var(--wait);height:8px;width:12px"></i> neither</span></div></div>';
  return s;
}

// GET /api/wallet/:address is flat, with the wallet_scores document under `score`
// and funded_by as a list of funding edges (verified against a running apts-trader).
// Task D assumed one flat object; these readers accept both.
function wv(w) {
  const sc = (w && w.score) || {};
  const ev = (w && w.class_evidence) || {};
  const pick = (...vals) => { for (const v of vals) if (has(v)) return v; return null; };
  const edge = Array.isArray(w && w.funded_by) ? w.funded_by[0] : (w && w.funded_by) || null;
  return {
    cls: w.class || null,
    tier: pick(sc.tier, w.tier),
    tx_count: pick(ev.tx_count, w.tx_count),
    closed_positions: pick(sc.closed_positions, w.closed_positions, w.positions_closed),
    hit_rate: pick(sc.hit_rate, w.hit_rate),
    median_multiple: pick(sc.median_multiple, w.median_multiple),
    avg_hold_seconds: pick(sc.avg_hold_seconds, w.avg_hold_seconds),
    realized: pick(w.realized_pnl_usd_total, sc.realized_pnl_usd_total),
    funded_by: edge && edge.parent ? edge : null
  };
}

export function renderCrews() {
  const crews = Array.isArray(S.crews) ? S.crews : null;
  if (!crews || !crews.length) {
    $('crewList').innerHTML = '<h2>Crews seen in the last 24 hours</h2>'
      + waiting(S.crewsNote ? 'Waiting for the crew table: ' + S.crewsNote + '.'
        : 'Waiting for the crew table. It is built by the indexer from co-buying, not from funding.');
    $('walletCard').innerHTML = '<h2>Wallet</h2>' + waiting('Pick a crew once the table arrives.');
    return;
  }
  if (!crewSel || !crews.some((c) => (c._id || c.id) === crewSel)) crewSel = crews[0]._id || crews[0].id;
  $('crewList').innerHTML = '<h2>Crews seen in the last 24 hours</h2>'
    + '<p class="sub">Grouped by co-buying, not by funding. Wallets in one crew are often funded by different addresses, so funding links alone would miss them.</p><div style="margin-top:12px">'
    + crews.map((c) => {
      const id = c._id || c.id, hit = hitOf(c), n = (c.members || []).length, h24 = launches24(c);
      // The fifth column used to hold `weight_points`. No crew document has ever carried
      // that field — the collection's keys are members, funders, launches_seen,
      // launches_24h, presence_share_24h, background, outcomes, median_exit_multiple,
      // first/last_seen_block, updated_ts — so every row printed "—" in a 72px column
      // that could never fill. It is gone (task L groups D and E), along with the
      // `background` branch: the flag is dropped and no crew on this chain ever set it.
      return '<button class="rowbtn" data-crew="' + esc(id) + '" aria-pressed="' + (id === crewSel) + '" style="grid-template-columns:112px minmax(0,1fr) 70px 100px;gap:10px">'
        + '<b class="disp" style="font-size:16px;white-space:nowrap">' + esc(nameOf(c)) + '</b>'
        + '<span class="muted" style="font-size:13px">'
        + '<span' + tip(CAP_TIP[0], CAP_TIP[1], CAP_TIP[2]) + '>' + n + ' wallets' + (n >= CREW_CAP ? ' (at the cap)' : '') + '</span>'
        + ', ' + (h24 === null ? EMPTY : num(h24)) + ' launches in the last 24 h</span>'
        + '<span' + tip('Hit rate', 'Share of launches where this crew bought early and the token reached +50% before −50%. Measured over every launch the crew was seen in, all time'
          + (has(launchesAll(c)) ? ' (' + num(launchesAll(c)) + ')' : '') + ' — not over the last 24 hours.', 'From the closed trades of this crew’s wallets, and what each of those tokens did.')
        + '>' + (hit === null ? EMPTY : hit + '% hit') + '</span>'
        // Task L group E: a crew with no priced exit in the sample has no median exit
        // multiple. It says so rather than printing a dash.
        + '<span class="' + (has(c.median_exit_multiple) ? '' : 'muted') + '" style="font-size:'
        + (has(c.median_exit_multiple) ? '14px' : '12px') + '">'
        + (has(c.median_exit_multiple) ? c.median_exit_multiple.toFixed(2) + '× exit' : 'exit unpriced') + '</span></button>';
    }).join('') + '</div>' + matrixHTML();

  const c = crews.find((x) => (x._id || x.id) === crewSel);
  // Task L group D: the list and this panel now quote the SAME measure (launches_24h).
  // The all-time count is still shown, said to be all-time. Task L group E: the
  // "background crew" sentence is gone — the flag and its zero-weighting are dropped
  // (docs/DATA_FACTS.md) and no crew on this chain ever set it.
  const h24 = launches24(c), all = launchesAll(c), n = (c.members || []).length;
  let h = '<h2>' + esc(nameOf(c)) + '</h2><p class="sub">' + esc(c.note
    || 'Seen on ' + (h24 === null ? EMPTY : num(h24)) + ' launches in the last 24 hours'
       + (all === null ? '' : ', and ' + num(all) + ' since it was first seen') + '.') + '</p>'
    + '<p class="sub"' + tip(CAP_TIP[0], CAP_TIP[1], CAP_TIP[2]) + '>' + n + ' wallets'
    + (n >= CREW_CAP ? ' — the 12-member cap. Uncapped, the same co-buy graph has 566 components over 13,072 wallets: median 4, largest 8,810.' : '') + '</p>';
  (c.members || []).forEach((m) => {
    const raw = S.wallets.get(m);
    if (raw === undefined) loadWallet(m);
    const w = raw ? wv(raw) : null;
    if (w) {
      const hold = has(w.avg_hold_seconds) ? (w.avg_hold_seconds >= 3600 ? Math.floor(w.avg_hold_seconds / 3600) + ' h ' + Math.round(w.avg_hold_seconds % 3600 / 60) + ' m' : Math.round(w.avg_hold_seconds) + ' s') : EMPTY;
      h += '<div style="margin-top:14px;padding:14px 16px;border-radius:12px;background:var(--bg3)">'
        + '<div style="display:flex;justify-content:space-between;align-items:baseline"><b>' + addrLink(m) + '</b>'
        + '<span class="tag"' + tip('Live from your indexer', 'These numbers come from this wallet\u2019s own record on the chain, refreshed as it trades.') + '>live record</span></div>'
        + '<div class="kv">'
        + '<span' + tip('Class', "The indexer's behaviour class, from counterparty count, share of transactions it initiated, and whether it holds overnight.", 'From this wallet\u2019s counterparties, how often it starts its own transactions, and whether it holds overnight.') + '>Class</span>'
        + '<span>' + esc(w.cls || EMPTY) + (has(w.tier) ? ', tier ' + w.tier : '') + '</span>'
        + '<span>Transactions</span><span>' + (has(w.tx_count) ? num(w.tx_count) : EMPTY) + '</span>'
        + '<span>Closed positions scored</span><span>' + (has(w.closed_positions) ? num(w.closed_positions) : EMPTY) + '</span>'
        + '<span' + tip('Hit rate', 'Share of closed positions sold above entry.', 'From every trade this wallet has already closed.') + '>Hit rate</span>'
        + '<span>' + (has(w.hit_rate) ? (w.hit_rate * 100).toFixed(1) + '%' : EMPTY) + '</span>'
        + '<span' + tip('Median multiple', 'Middle exit price divided by entry price. Under 1 means the typical trade loses.', 'From every trade this wallet has already closed.') + '>Median multiple</span>'
        + '<span>' + (has(w.median_multiple) ? w.median_multiple.toFixed(2) + '×' : EMPTY) + '</span>'
        + '<span>Average hold</span><span>' + hold + '</span>'
        + '<span>Realized profit</span><span class="' + ((w.realized || 0) >= 0 ? 'up' : 'down') + '">' + (has(w.realized) ? (w.realized >= 0 ? '+$' : '−$') + Math.abs(w.realized).toFixed(2) : EMPTY) + '</span>'
        + '<span' + tip('Funded by', 'The first wallet that sent this one money, walked one hop back.', 'From the first incoming transfer this wallet ever received.') + '>Funded by</span>'
        + '<span>' + (w.funded_by && w.funded_by.parent
          ? addrLink(w.funded_by.parent) + (has(w.funded_by.hop) ? ', hop ' + w.funded_by.hop : '')
            + (w.funded_by.asset ? ', paid in ' + (/^0x0{40}$/.test(w.funded_by.asset) ? 'ETH' : 'a token') : '')
          : EMPTY) + '</span></div></div>';
    } else {
      const isFunder = (c.funders || []).includes(m);
      h += '<div style="display:flex;justify-content:space-between;padding:10px 2px;border-top:1px solid var(--line)">'
        + '<span>' + addrLink(m) + '</span><span class="muted">' + (isFunder ? 'funder of the crew' : 'record not loaded') + '</span></div>';
    }
  });
  $('walletCard').innerHTML = h;
}
