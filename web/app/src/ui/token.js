// Token page.
//
// TASK R. What used to be here was a wall of chips — one per token the page had ever heard
// of, which is an unbounded accumulation (measured live on 2026-09-23: 29 chips growing to
// 39 in 40 seconds, and ~140 in the owner's session). It has been replaced by:
//
//   §1  ONE list for the whole app — topTokens(), a slice of the SAME orderedTokens() the
//       Live watchlist renders, max 10, same ordering. Not a second list.
//   §2  search: a symbol, or a pasted 0x address that opens the token even when untracked,
//       through the read-only GET /api/token/:address.
//   §3  a "Recent" tab: tokens passed or graded in the last 30 minutes.
//   §4  deep links: #/token/0x… , which every row and chip points at.
//   §6  a token outside the validated training range shows live market cap and trades,
//       labelled "no forecast: outside training range", with NO probability at all.
//   §7  the crowd is filled from the token's trade history (see canvas/crowd.js).
//   §8  the open page is PINNED: it keeps live data through /api/token/:address once the
//       token has left the list, says "not in watchlist", and never switches.
import { CONFIG } from '../config.js';
import { S, focusTok, probOf, shownProb, naiveOf, mcapOf, refMcap, pointsOf, pointsUnusedOf, evidenceOf, posOf,
  withheldReason, withheldLabel, topTokens, recentTokens, walletsOf, searchTokens, isAddress,
  statusOf, RECENT_WINDOW_S, TOKEN_LIST_MAX } from '../store.js';
import { esc, has, k$, pct, clockStr, asPct, num } from '../util.js';
import { $, AG, AGENT_WHAT, tip, EMPTY, waiting, pcTxt, symOf, symHtml,
  symTextOf, ring, stWordOf, stColOf } from './common.js';
import { OOR_TITLE, OOR_BODY, withheldTip } from './live.js';
import { addrLink, txLink, tokenLinksHtml, short } from '../links.js';
import { oddsHtml, safetyHtml, loadOdds, oddsOf, oddsChip, buyerKindOf, buyersNote } from './odds.js';

export const OOR_LABEL = 'no forecast: outside training range';

function extras(t, id) {
  const out = [];
  const dev = asPct(t.dev_share);
  // Task R §7 / OWNER_RULES 2.6 — the same trade history the trades list below renders.
  const buyers = walletsOf(t).list;
  const share = (cls) => (buyers.length ? Math.round(buyers.filter((w) => w.cls === cls).length / buyers.length * 100) : null);
  if (id === 'scout') {
    if (t.creation_kind === 'mint_to_contract') out.push('Deploy was a mint to a launchpad contract, not to a wallet.');
    else if (t.creation_kind === 'mint_to_eoa') out.push('Deploy was a mint straight to a wallet, not to a launchpad.');
    if (has(dev)) out.push('Dev still holds ' + Math.round(dev) + '% of supply.');
  } else if (id === 'crew') {
    const crews = new Set(buyers.filter((w) => w.crew_id).map((w) => w.crew_id));
    const n = buyers.filter((w) => w.cls === 'crew').length;
    if (n) out.push(n + ' of the buyers seen so far belong to a known crew.');
    if (crews.size) out.push(crews.size === 1 ? 'One crew is in.' : crews.size + ' different crews are in.');
  } else if (id === 'wal') {
    const n = buyers.filter((w) => w.cls === 'tier3').length;
    out.push('Tier-3 means top third by realized results over closed positions.');
    if (n) out.push(n + ' tier-3 ' + (n === 1 ? 'wallet has' : 'wallets have') + ' bought so far.');
  } else if (id === 'flow') {
    const ref = refMcap(t), m = mcapOf(t);
    if (has(ref) && has(m) && ref) out.push('Momentum since the forecast began: ' + pct(m / ref - 1) + '.');
    const fl = share('flipper');
    if (fl !== null) out.push('Flippers are ' + fl + '% of buyers and tend to sell into strength.');
  }
  return out.join(' ');
}

// ---- §1/§3: the chips ------------------------------------------------------
// One chip per token, as a LINK to its deep link (§4). The list is topTokens() — the same
// orderedTokens() the Live watchlist uses, capped at TOKEN_LIST_MAX — or the Recent list.
// §6: a chip for a token outside the training range carries no percentage.
/*
 * OWNER RULING 2026-10-10, ITEMS 1 AND 3 — A CHIP CARRIES THE HISTORICAL ODDS.
 *
 * It used to carry the model's probability in a ring, and "no forecast" underneath where that was
 * withheld. Both are retired. What a chip shows now is the share of past tokens that looked like
 * this one and doubled; a token we have not described yet shows no figure rather than a label
 * standing in for one.
 */
function chip(t, focus, note) {
  const oc = oddsChip(t.token);
  return '<a class="tab" href="#/token/' + esc(t.token) + '" data-focus="' + esc(t.token) + '"'
    + ' aria-current="' + (t === focus) + '"'
    + tip(symTextOf(t) + ' is ' + stWordOf(t), oc
      ? 'Click to open it. ' + oc.doubled + '% of the ' + oc.n.toLocaleString('en-US') + ' past tokens'
        + ' that looked like this one at ' + oc.age + ' old reached +100% within 24 hours. Not a'
        + ' prediction. The four characters after the symbol are the start of the token address,'
        + ' because two live tokens can share a symbol.'
      : 'Click to open it. We have not described this token yet, so there is no figure on it. The'
        + ' four characters after the symbol are the start of the token address, because two live'
        + ' tokens can share a symbol.')
    + '><span>' + symOf(t) + '</span>'
    + (oc ? '<span class="pc" style="color:var(--up)">' + oc.doubled + '%</span>' : '')
    + '<span class="st">' + esc(note || stWordOf(t)) + '</span></a>';
}

function chipsHTML(focus) {
  if (S.tab === 'recent') {
    const rec = recentTokens();
    if (!rec.length) return '<p class="muted" style="margin:0">Nothing has been passed or graded in the last 30 minutes.</p>';
    /* TASK AG — A TOKEN THE FATE REMOVED APPEARS HERE WITH ITS FATE LABEL.
     * The engine ships the fate on the same `dropped` message that puts the token in this tab,
     * so the label is the backend's word and not the page's inference. A token that left for
     * any other reason (the 60 s quiet rule, the 2-hour window) has no fate to print and keeps
     * the time it left — absence of a fate is not a fate. */
    return rec.map((r) => chip(r.t, focus,
      clockStr(r.ts))).join('');   /* owner ruling 2026-10-10: no fate state on a chip */
  }
  const list = topTokens();
  if (!list.length) return '<p class="muted" style="margin:0">' + esc(CONFIG.WAITING) + '.</p>';
  let html = list.map((t) => chip(t, focus)).join('');
  // §8 — the pinned token, when it is not in the list. It is shown so the reader can see
  // what they are looking at; it is NOT part of the list and takes no place in it.
  if (focus && !list.includes(focus)) html += chip(focus, focus, 'not in watchlist');
  return html;
}

function tabsBar() {
  const seg = (id, label) => '<button class="seg1" data-toktab="' + id + '" role="tab" aria-selected="' + (S.tab === id) + '">' + esc(label) + '</button>';
  $('tokTabs').innerHTML = seg('list', 'Watchlist') + seg('recent', 'Recent');
}

// ---- §2: search ------------------------------------------------------------
export function renderSearch(q) {
  const box = $('tokSug'); if (!box) return;
  const s = String(q || '').trim();
  if (!s) { box.innerHTML = ''; return; }
  if (isAddress(s)) {
    const known = S.byAddr.get(s.toLowerCase());
    box.innerHTML = '<a href="#/token/' + esc(s.toLowerCase()) + '" data-openaddr="' + esc(s.toLowerCase()) + '">'
      + '<b>' + esc(short(s, 10, 8)) + '</b><span class="muted">'
      + (known ? 'open ' + esc(known.sym || 'this token') : 'open this address, tracked or not') + '</span></a>';
    return;
  }
  const hits = searchTokens(s);
  if (!hits.length) {
    box.innerHTML = '<div class="msg">No token with that symbol is on this page. Paste the 0x address to open one that is not tracked.</div>';
    return;
  }
  // Task L group F / task R §2: the first four characters of the address follow every
  // symbol, because two live tokens can carry the same one.
  box.innerHTML = hits.map((t) => '<a href="#/token/' + esc(t.token) + '" data-openaddr="' + esc(t.token) + '">'
    + '<b>' + symOf(t) + '</b><span class="muted">' + esc(short(t.token, 8, 6)) + '</span></a>').join('');
}

/**
 * TASK AG / OWNER_RULES 5.6 — THE FATE TIMELINE, AND IT IS A READ.
 *
 * `token_fate_events_<set>` is append-only, one row per transition, so this is a list of what
 * the backend sent and nothing is reconstructed here. The page does not decide which states may
 * be shown either: `/api/token` has already dropped every state OWNER_RULES 5.13 withholds
 * (`stillborn` today, 299,312 of the 1.6 M rows), and a state that is not in the list the page
 * received is simply not in the list — never blanked, never substituted.
 *
 * THREE DIFFERENT ANSWERS, KEPT APART (REPORTING_RULES 6):
 *   null   nobody has told us — the Token page has not fetched, or the fate SET is unknown
 *   []     the set was read and this token has no transition we may publish
 *   [rows] the transitions, oldest first, each with the transaction it was decided on
 *
 * It sits inside the existing Trades panel rather than in a new one, because the approved
 * design is final (OWNER_RULES 8.5) and this is the panel about what has happened to this token.
 */
/**
 * OWNER RULING 2026-10-10, ITEM 1 — THE STATUS PANEL, FROM THE APTS LABELS AND NOTHING ELSE.
 *
 * This was the "Fate timeline", read from the indexer's own append-only fate log. That log called
 * ROBIN rugged while $41.86K sat in its pool, because its rule fires whenever ANY liquidity
 * provider takes its own position back out - and on ROBIN that was a third party who had opened
 * its own pool 3,710 blocks after the token began trading and then closed it. Across the index the
 * old log calls 67,912 tokens rugged and APTS does not agree on 14,544 of them.
 *
 * So the panel no longer reads that log at all. It prints the APTS label, which requires a removal
 * on the token's MAIN pair by the deployer, a deployer-linked wallet, or that pair's first
 * depositor - "any other provider closing its own position is never evidence" - and it prints the
 * reason the label came with, so a reader can see what was checked rather than take a word for it.
 */
function statusPanelHTML(t) {
  const a = t.aptsStatus;
  const head = '<h2' + tip('What we found on this token',
    'Our own check, not the indexer\'s. A token counts as rugged only when the money was pulled'
    + ' out of its main pool by the people behind it - the creator, a wallet linked to the creator,'
    + ' or whoever put the liquidity in first. Somebody else withdrawing their own liquidity is not'
    + ' a rug, and is not counted as one.',
    'From our own labels for this token.') + '>What we found on this token</h2>';
  if (!a) return head + '<p class="sub">Still reading our record for this token.</p>';
  if (!a.checked) {
    return head + '<p class="sub">' + esc(a.why || 'We hold no record for this token yet.') + '</p>';
  }
  const bad = a.state && a.state !== 'no_label';
  return head
    + '<p class="lead" style="margin:6px 0 0"><b style="color:' + (bad ? 'var(--down)' : 'var(--up)') + '">'
    + esc(a.label) + '</b> &mdash; ' + esc(a.what || '') + '</p>'
    + (a.why ? '<p class="sub" style="margin-top:8px">' + esc(a.why) + '</p>' : '')
    + (a.scam_types && a.scam_types.length
      ? '<p class="sub">Recorded as: ' + a.scam_types.map((x) => esc(x)).join(', ') + '.</p>' : '')
    + '<div style="margin-bottom:18px"></div>';
}
// ---- the page --------------------------------------------------------------
/* Ruling 3.0 section 2: the odds block, fetched per token and re-rendered when it lands. */
/* the safety checks, in the slot the retired agent panel used to hold */
function safetyPanelHTML(t) {
  if (!t) return '<h2>Safety checks</h2>' + waiting();
  /* ruling 3.2 §1.3 amendment, point 3: both evaluations, the live one first because it describes
   * the token as it is now, the 5-minute one second because it is what the paper trader acted on */
  const liveH = safetyHtml(t.token, 'live');
  const paperH = safetyHtml(t.token);
  const both = (liveH || '') + (paperH || '');
  return both || ('<h2>Safety checks</h2>' + waiting('Still running the safety checks on this token.'));
}

function paintOdds(t) {
  const el = document.getElementById('oddsPanel');
  if (!el) return;
  if (!t) { el.innerHTML = '<p class="muted">Open a token to see what happened to tokens like it.</p>'; return; }
  el.innerHTML = oddsHtml(t.token);
  /* THE LIST PAYLOAD IS NOT THE WHOLE PAYLOAD. loadOddsList() fills a light entry for every row in
   * the watchlist - the current odds and nothing else. A token opened after being seen there would
   * therefore look "already loaded" and never fetch its buyers, its safety checks or its
   * moved-odds line. The presence of the line is what distinguishes a full fetch from a light one. */
  const have = oddsOf(t.token);
  if (!have || !have.how_the_odds_moved) loadOdds(t.token, () => {
    const e2 = document.getElementById('oddsPanel');
    const cur = focusTok();
    if (e2 && cur && cur.token === t.token) {
      e2.innerHTML = oddsHtml(t.token);
      const rs = document.getElementById('reason');
      if (rs) rs.innerHTML = safetyPanelHTML(cur);
    }
  });
}

export function renderToken() {
  const t = focusTok();
  tabsBar();
  $('tabs2').innerHTML = chipsHTML(t);
  if (!t) {
    paintOdds(null);
    $('tokTitle').innerHTML = '<h1 class="h1">' + EMPTY + '</h1><p class="lead">' + esc(CONFIG.WAITING) + '.</p>';
    $('reason').innerHTML = '<h2>What each agent found</h2>' + waiting();
    $('ttape').innerHTML = '<h2>Trades</h2>' + waiting('No trades yet.');
    return;
  }
  paintOdds(t);
  const oor = Boolean(withheldReason(t));
  const wtip = withheldTip(t) || [OOR_TITLE, OOR_BODY];
  const p = shownProb(t), m = mcapOf(t), links = tokenLinksHtml(t.token, ' · ');
  // §8 — the note, and only when the backend has actually said the token is not listed.
  // `listed === null` means nobody has said, and nobody-has-said is not "not in watchlist".
  const offList = t.listed === false || t.pinnedOnly === true;
  const note = offList
    ? '<span class="tag notwl"' + tip('Not in the watchlist', 'The watchlist admits a token with a trade in the last 15 seconds and drops it after 60 seconds of quiet. This one is not on it right now. The page keeps it open and keeps reading it, because you opened it — being pinned changes what you can see, never what the engine will trade or forecast.') + '>not in watchlist</span> '
    : '';
  /* OWNER RULING 2026-10-10, ITEM 3: no model probability and no "no forecast" label. The
   * historical odds block below the header is what the page has to say about what may happen. */
  const lead = '';
  /* owner ruling 2026-10-10: the header says what OUR labels found, never the indexer's fate */
  const a = t.aptsStatus;
  const statusChip = a && a.checked && a.state && a.state !== 'no_label'
    ? '<span style="color:var(--down);font-weight:700"' + tip('What we found on this token',
      (a.what || '') + '. A withdrawal by somebody who provided liquidity themselves is never'
      + ' counted as a rug.', 'From our own labels for this token.') + '>' + esc(a.label) + '</span>, '
    : '';
  $('tokTitle').innerHTML = '<h1 class="h1">' + symOf(t) + ' <span class="muted" style="font-weight:600">' + esc(t.name || '') + '</span></h1>'
    + '<p class="lead">' + note + lead
    + '<span id="mcapTok">' + k$(m) + ' market cap</span>, ' + statusChip
    + (has(t.holders) ? t.holders + ' holders, ' : '') + 'contract ' + addrLink(t.token, 'token')
    + (links ? ' · ' + links : '') + '.</p>';

  /*
   * OWNER RULING 2026-10-10, ITEM 3 — "WHAT EACH AGENT FOUND" IS GONE.
   *
   * It printed six agents, their evidence lines and their points in the old model's equation. There
   * is no published model and no equation, so a panel that totals votes toward a probability we do
   * not publish describes machinery rather than the token. Its slot now carries the safety checks,
   * which are findings about the token itself and stand without a model behind them.
   */
  $('reason').innerHTML = safetyPanelHTML(t);

  const tr = t.trades.slice(0, 11);

  $('ttape').innerHTML = statusPanelHTML(t) + '<h2>Trades on ' + symOf(t) + '</h2><p class="sub">Only this token. The wallet type is the group we put that buyer in; a dash means we have not placed that wallet yet.'
    + (offList ? ' Read from the indexer while this token is off the watchlist.' : '') + '</p>'
    + (!tr.length ? waiting('No trades on this token yet.')
      /* ruling 3.0 section 7.2: the buyer-type column made this table 4 px wider than a 380 px
       * screen, so the PAGE scrolled sideways. It scrolls inside its own box instead. */
      : '<div class="tblwrap"><table style="margin-top:10px"><thead><tr><th>Time</th><th>Wallet</th><th>Type</th><th class="r">Amount</th></tr></thead><tbody>'
      + tr.map((x) => '<tr><td class="muted">' + (x.tx ? txLink(x.tx, clockStr(x.ts)) : clockStr(x.ts)) + '</td>'
        + '<td>' + addrLink(x.wallet) + '</td>'
        + (() => { const bk = buyerKindOf(t.token, x.wallet);
            return bk
              ? '<td style="color:var(--' + bk.col + ')">' + esc(bk.name) + '</td>'
              : '<td class="muted">\u2014</td>'; })()
        + '<td class="r ' + (x.buy ? 'up' : 'down') + '">' + (x.buy ? 'bought ' : 'sold ') + (has(x.usd) ? '$' + Math.round(x.usd) : EMPTY) + '</td></tr>').join('')
      + '</tbody></table></div>'
      + (buyersNote(t.token) ? '<p class="sub" style="margin-top:8px">' + esc(buyersNote(t.token)) + '.</p>' : ''));
}
