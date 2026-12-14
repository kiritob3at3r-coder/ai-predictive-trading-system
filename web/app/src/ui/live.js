// The Live dashboard. Same markup and copy as the approved design.
import { CONFIG } from '../config.js';
import { S, focusTok, statusOf, shownProb, naiveOf, mcapOf, refMcap, pointsOf, pointsUnusedOf, evidenceOf,
  posOf, closedOf, ageOf, nowTs, orderedTokens, tradesLastMin } from '../store.js';
import { esc, has, k$, pct, usd, num, clamp, clockStr, mmss, ageStr, asPct, dateStr } from '../util.js';
import { $, AG, AGENT_WHAT, tip, ring, pcTxt, stWordOf, stColOf, EMPTY, waiting,
  mergedFeed, lastSayOf, entryMcapOf, symOf, symHtml, symText, bannerHtml, observeOnly,
  modeReason, OBSERVE_LINE } from './common.js';
import { tokenLinksHtml } from '../links.js';
import { oddsChip, loadOddsList } from './odds.js';

export function riskChecks(t) {
  // OWNER_RULES 3.1: outside the training range there is no probability on screen, so there
  // is no edge over the base rate to print either — the check reads UNKNOWN, which is a
  // different thing from failing and keeps its neutral colour (task L group E).
  const m = mcapOf(t), p = shownProb(t), nv = naiveOf(t);
  const e = has(p) && has(nv) ? p - nv : null;
  const dev = asPct(t.dev_share);
  const held = S.positions.some((q) => q.token === t.token);
  // Task L group E: a chip that reads "Dev share —" is a promise that never fills. Where
  // the value genuinely cannot be read it says so in words: the check is UNKNOWN, which is
  // a different thing from failing, and it keeps the neutral colour it already had.
  return [
    [has(dev) ? 'Dev holds ' + Math.round(dev) + '%' : 'Dev share unknown', has(dev) ? dev <= 15 : null,
      'Deployer share', 'Share of supply still sitting in the deployer wallet, rebuilt from transfer history. Above 15%, one wallet can crush the curve.', 'raw_transfers: balances by holder'],
    [has(t.crew_exits) ? (t.crew_exits ? 'Crew sold ' + t.crew_exits + (t.crew_exits === 1 ? ' time' : ' times') : 'No crew exits') : 'Crew exits unknown',
      has(t.crew_exits) ? t.crew_exits === 0 : null,
      'Crew exits', 'Sells by the crew that bought in the first blocks. On past launches, early-crew selling came before the stop more often than any other event.', 'Counted from the buyers and the pool behind each launch.'],
    ['Market cap ' + (has(m) ? k$(m) : 'unknown'), has(m) ? m <= 30000 : null,
      'Entry ceiling', 'You set a $30K maximum entry. Above it there is too little room left before graduation for a +50% move.'],
    ['Open trades ' + S.positions.length + ' of 3', S.positions.length < 3 || held,
      'Book limit', 'The paper book holds at most three $5 trades at a time.'],
    [has(e) ? 'Edge ' + Math.round(e * 100) + ' points' : 'Edge unknown', has(e) ? e >= 0.1 : null,
      'Edge over the base rate', 'How far above the plain base rate this reading sits. Under 10 points it is not worth the fees.']
  ];
}
const chkClass = (ok) => (ok === null ? '' : ok ? 'ok' : 'no');

export function lanesHTML(title, sub) {
  let h = '<h2>' + title + '</h2><p class="sub">' + sub + '</p>';
  // Task L group E: the design's copy said this happens "about once in a hundred
  // launches". Nothing in this build computes that rate, so the claim is gone rather
  // than rounded — an unmeasured frequency printed as a fact is the expensive kind of
  // error. Task L group C: while the trader is in observe-only the reason the book is
  // empty is that it is not trading at all, which is what the line now says.
  if (!S.positions.length) {
    return h + '<p class="muted" style="margin:14px 0 0">' + (observeOnly()
      ? esc(OBSERVE_LINE) + '. No paper order is placed while it is off.'
      : 'No open trades. The Trader buys only when every rule turns green.') + '</p>';
  }
  // RULING 5.0c follow-up -- Funnel A's own bounds: stop at 0.7x stake (-30%), take profit at
  // 2x stake (+100%); the 4h limit is the elapsed-time bound the countdown can show (10 min
  // quiet is an inactivity check, not an elapsed-time one, so it has no fixed countdown here).
  const SL_MULT = 0.7, TP_MULT = 2.0, HOLD_LIMIT_S = 4 * 3600;
  S.positions.forEach((p) => {
    const m = has(p.mult) ? p.mult : 1;
    const x = clamp((m - SL_MULT) / (TP_MULT - SL_MULT), 0, 1) * 100, pn = m - 1;
    const entry = entryMcapOf(p);
    const left = has(p.entry_ts) ? Math.max(0, HOLD_LIMIT_S - (nowTs() - p.entry_ts)) : null;
    h += '<div class="lane"><div class="lanehead"><button class="nodeco" data-focus="' + esc(p.token) + '" style="border:0;background:none;padding:0;font-weight:700">' + symHtml(p.sym, p.token) + '</button>'
      + '<span class="' + (pn >= 0 ? 'up' : 'down') + '" style="font-weight:700">' + pct(pn) + ' <span class="muted" style="font-weight:500">' + usd(40 * pn) + '</span></span></div>'
      + '<div class="track2"><div class="rail"></div><div class="g" style="left:-6px;background:var(--down)"></div><div class="g" style="right:-6px;background:var(--up)"></div><div class="mid"></div>'
      + '<div class="ball" style="left:calc(' + x + '% - 8px)"></div></div>'
      + '<div class="lanefoot"><span>' + (has(entry) ? k$(entry * SL_MULT) : EMPTY) + '</span>'
      + '<span>' + (has(entry) ? 'bought at ' + k$(entry) : 'bought') + (has(left) ? ', ' + mmss(left) + ' left' : '') + '</span>'
      + '<span>' + (has(entry) ? k$(entry * TP_MULT) : EMPTY) + '</span></div></div>';
  });
  return h;
}

let lastFeedId = null;

// "since Sep 19", from bankroll.started_ts (v1.1). Without the field there is no
// date to print, so the heading says only that the book runs since it started.
export function sinceStr() {
  const d = S.bankroll ? dateStr(S.bankroll.started_ts) : null;
  return d ? 'since ' + d : 'since start';
}


/* OWNER_RULES 3.22c (owner, 2026-09-25) — THE ACCURACY CARD SHOWS THE PUBLISHED MODEL ONLY:
 * one version, named on the card, with the skill and the graded count drawn from the SAME
 * population over the SAME period.
 *
 * The backend now filters to the published ENGINE model and sends `model_version` and `n` beside
 * the skill (trader/src/grading/accuracy.js). Two things had to change here to finish the rule:
 *
 *   1. THE CARD SAYS WHOSE ACCURACY IT IS. Without the version the card is a number with no
 *      subject, and the defect 3.22c replaces was invisible for exactly that reason — it pooled
 *      v2.2, v2 and unversioned calls and nothing on the page could have shown that it had.
 *   2. THE COUNT IS THE SKILL'S OWN COUNT. It used to read "Graded today" beside a skill measured
 *      over every graded call ever — two periods in one sentence, which is the other half of what
 *      the owner objected to. It now reads the `n` the skill was computed on.
 */

// Task M §5. The sentence is the same everywhere the label appears.
/* OWNER_RULES 3.17.1 — a hard zero is withheld, not clamped. The sentence says what happened and
 * what it would have meant, and names no model version, no variable and no file (3.8). */
export const ZERO_TITLE = 'The model returned 0%';
export const ZERO_BODY = 'For this moment the forecaster came out at exactly zero, which is not a small chance — '
  + 'it is the claim that this token cannot reach +50% first. Measured on the moments it says that about, '
  + 'about one in five reached +50% anyway. A statement that certain and that wrong is not published. '
  + 'Nothing is rounded up in its place, and the moment is still being recorded and graded like every other.';

export const OOR_TITLE = 'Outside training range';
export const OOR_BODY = 'The forecaster was fitted on tokens at the moment they passed the pre-gate, about their first two minutes. '
  + 'This token is older than that window now, so no probability is published for it — market cap and trades are live and unaffected.';

/**
 * TASK Y — ONE REASON, ONE SENTENCE, WHEREVER A PROBABILITY IS MISSING.
 *
 * The reason comes from the backend's one visibility function (trader/src/forecastvisibility.js)
 * and arrives on `/api/state` and on the `token` message; this table only decides which sentence
 * goes with it. The page never works out for itself why a number is absent.
 */
/* OWNER RULING 2026-10-10, ITEM 3 — the withheld-forecast tooltip and reason tables are deleted,
 * not merely unused. They held eight "no forecast: ..." labels and their long explanations; with no
 * forecast published there is nothing for them to explain, and leaving the strings in the bundle
 * invites them back onto a page. */

/* OWNER RULING 2026-10-10, ITEM 3: there is no withheld-forecast tooltip, because there is no
 * forecast to withhold. Kept returning null so any remaining caller renders no tooltip. */
export function withheldTip() { return null; }

/**
 * THE SENTENCE THE "WHY IT SAYS" PANEL PRINTS WHERE THE EQUATION WOULD BE.
 *
 * Owner review, 2026-09-23: the panel was printing the tooltip's body, which explains the
 * measurement that caused the withhold — AUC figures and all — where the reader is looking for
 * what the page is showing them right now. OWNER_RULES 3.8 keeps measurements and version names
 * off the public surface; the tooltip is a deliberate second layer and keeps its longer text,
 * the panel says the short true thing.
 */
/* WITHHELD_WHY is deleted with the table it read (owner ruling 2026-10-10, item 3). */
/**
 * OWNER_RULES 3.21d — the page shows the SCORE AND ITS COMPONENTS, so a reader can see which
 * evidence carried the flag instead of trusting one number, and 3.21 requires the label to name
 * its evidence. Anything the score could not determine is listed as an explicit unknown (6.7a):
 * a component that contributed nothing because it could not be measured must not read like a
 * component that contributed nothing because the token was clean.
 */
export function scamEvidenceHTML(t) {
  const ls = t && t.launch_scam;
  if (!ls) return '';
  const rows = [];
  for (const c of (ls.components || [])) {
    const pts = (typeof c.points === 'number') ? (c.points > 0 ? '+' + c.points : String(c.points)) : '—';
    rows.push('<li><b>' + esc(String(pts)) + '</b> · ' + esc(c.name || '') +
              (c.why ? ' <span class="muted">' + esc(c.why) + '</span>' : '') + '</li>');
  }
  for (const u of (ls.unknowns || [])) {
    rows.push('<li><b>unknown</b> · ' + esc(String(u)) +
              ' <span class="muted">not measurable — contributes nothing</span></li>');
  }
  /* OWNER_RULES 3.21e — THE TEMPLATE-FAMILY LINE, in the owner's own words:
   * "template family: N copies, X% rugged before this one".
   *
   * It is printed FIRST when the family is the half that fired, because in that case the score
   * beneath it can legitimately be 0 and a reader who meets "Score 0/100" first has been told the
   * opposite of the finding. `ls.family.display` is built once, server-side
   * (engine/src/model/bytecodefamily.js), so the page and the API cannot word it differently. */
  const fam = ls.family || null;
  const famLine = (fam && fam.known && fam.display)
    ? '<p class="cap" style="margin:10px 0 0;color:var(--bad);font-weight:700">' + esc(String(fam.display)) + '</p>'
      + (fam.family_size ? '<p class="muted" style="margin:2px 0 0">' + esc(String(fam.family_size))
         + ' byte-identical contracts exist in total; the share above counts only the '
         + esc(String(fam.prior_known)) + ' deployed before this one whose fate is known</p>' : '')
    : '';
  const ev = ls.evidence || {};
  const named = [];
  if (ev.launcher) named.push('launcher ' + esc(String(ev.launcher)));
  if (ev.deployer) named.push('deployer ' + esc(String(ev.deployer)));
  if (Array.isArray(ev.funded_buyers)) named.push(ev.funded_buyers.length + ' wallets funded in the launch tx');
  if (Array.isArray(ev.airdropped_holders)) named.push(ev.airdropped_holders.length + ' airdropped at birth');
  if (typeof ev.burn_share === 'number') named.push(Math.round(ev.burn_share * 100) + '% burned');
  if (typeof ev.deployer_kept_share === 'number') named.push(Math.round(ev.deployer_kept_share * 100) + '% kept by the deployer');
  /* WHICH HALF FIRED. A token can be refused by the launch score, by the template family, or by
   * both, and the three are different findings — so the score line says which one carried it
   * rather than leaving the reader to infer it from a number that may be 0. */
  const by = Array.isArray(ls.flagged_by) ? ls.flagged_by : [];
  const byLine = by.length
    ? '<p class="muted" style="margin:2px 0 0">refused by ' + esc(by.map((x) => x === 'launch_score'
        ? 'the launch score' : x === 'template_family' ? 'the template family' : x).join(' and ')) + '</p>'
    : '';
  return famLine +
         '<p class="cap" style="margin:14px 0 4px;color:var(--bad);font-weight:700">Score ' +
         esc(String(ls.score != null ? ls.score : '—')) + '/100</p>' + byLine +
         (rows.length ? '<ul class="muted" style="margin:4px 0 0;padding-left:18px">' + rows.join('') + '</ul>' : '') +
         (named.length ? '<p class="muted" style="margin:8px 0 0">' + named.join(' · ') + '</p>' : '');
}

/* OWNER RULING 2026-10-10, ITEM 3: nothing on a user page explains why a forecast is absent,
 * because no forecast is offered in the first place. Kept as an empty string so any caller that
 * still asks renders nothing rather than a sentence about a retired model. */
export function whySentence() { return ''; }

// The second line of a watchlist row. Task M §3b: a listed token always shows its
// market cap, including one the engine has passed on — a token that is visible but
// frozen is the fault being fixed, so the number it is frozen at must be on screen.
export function rowSub(x) {
  const st = statusOf(x), pos = posOf(x), cl = closedOf(x), age = ageOf(x), m = mcapOf(x);
  // Task L group E: a token whose market cap could not be priced used to read "—, passed"
  // and "—, 2m 13s". The dash was standing in for a number that is genuinely unknown, so
  // the part that is unknown is simply left out and the part that is known still shows.
  const cap = has(m) ? k$(m) : null;
  if (pos) return 'held' + (has(pos.mult) ? ', ' + pct(pos.mult * 0.98 - 1) : '');
  if (st === 'closed') return 'sold' + (cl && has(cl.mult) ? ', ' + pct(cl.mult * 0.98 - 1) : '');
  if (st === 'buying') return 'buying now';
  if (st === 'dropped') return (cap ? cap + ', ' : '') + 'passed';
  return [cap, has(age) ? ageStr(age) : null].filter(Boolean).join(', ') || 'watching';
}

// Task M §4: the list scrolls, with 8 rows visible. The panel's height is whatever
// the dashboard grid gives it, so the row height is fitted to it rather than the
// other way round — at 1440×900 the design's 66 px row fits six. Rows are never made
// taller than the design's 66 px, and never shorter than 40 px; below eight tokens
// the rows keep the size they would have had, so a short list still looks like the
// design. Measured, never assumed: the height and the row gap are both read back
// from the live layout.
export const ROWS_VISIBLE = 8;
export function fitWatchlistRows(count) {
  const wl = $('wl'); if (!wl) return;
  const h = wl.clientHeight; if (!h) return;
  const probe = wl.querySelector('.wrowb');
  const gap = probe ? parseFloat(getComputedStyle(probe).marginBottom) || 0 : 4;
  const design = 66;
  const natural = Math.max(1, Math.floor((h + gap) / (design + gap)));   // rows that fit at design height
  const fit = clamp(count || 0, natural, ROWS_VISIBLE);
  const row = clamp(Math.floor((h - fit * gap) / fit), 40, design);
  if (wl.style.getPropertyValue('--wlrow') !== row + 'px') wl.style.setProperty('--wlrow', row + 'px');
}

// Task M §3b: every `trade` carries mcap_usd and price_usd, and the screen must
// follow it immediately. This is the fast path — it rewrites only the numbers that a
// trade moves, so main.js can call it on the very next animation frame after a
// message instead of waiting for the half-second full render.
export function paintTicks() {
  const rows = $('wlRows');
  if (rows) {
    rows.querySelectorAll('[data-sub]').forEach((el) => {
      const x = S.byAddr.get(el.getAttribute('data-sub'));
      if (!x) return;
      const s = rowSub(x);
      if (el.textContent !== s) el.textContent = s;
    });
  }
  const f = focusTok();
  if (!f) return;
  const hero = $('mcapHero');
  if (hero) { const s = k$(mcapOf(f)) + ' market cap'; if (hero.textContent !== s) hero.textContent = s; }
  const tok = $('mcapTok');
  if (tok) { const s = k$(mcapOf(f)) + ' market cap'; if (tok.textContent !== s) tok.textContent = s; }
}

/*
 * `renderLive()` IS GONE, WITH THE PAGE IT DREW.  (owner ruling 3.1 §3.1)
 *
 * It rendered the Agents panel (Scout, Crew, Wallets, Flow, Simulation, Trader), the paper bankroll,
 * the "Accuracy v2.2" mini, the Edge and Vetoed lines, the crew point breakdown and the AUC note —
 * every one of which belonged to the forecaster ruling 3.0 retired. Live is now drawn by
 * ui/livefeed.js from /api/livefeed.
 *
 * What stays in this file is what other pages still use: `lanesHTML` and `sinceStr` for the Trader
 * page, and `OOR_TITLE` / `OOR_BODY` / `withheldTip` for the Token page.
 */
