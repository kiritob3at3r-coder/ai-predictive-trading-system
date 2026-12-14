/**
 * RULING 3.0 SECTION 2 — HISTORICAL ODDS ON THE PAGE.
 *
 * 2.5: "Label it everywhere as 'Historical odds for tokens like this', never 'prediction' or
 * 'chance it will'." The label and the caveat come down WITH the numbers from /api/odds, and this
 * renderer prints them above the figures, not beside them, so the number cannot appear alone.
 *
 * 2.1: every reading carries how many past tokens it came from, and below 100 the page says
 * "not enough history" instead of a percentage. Both decisions are the server's; nothing here
 * invents a number or hides one.
 *
 * 2.2: the odds line moves. The bars and the line are SVG with CSS transitions on their geometry,
 * so a change arriving on a later poll animates to its new value instead of jumping. There is no
 * easing curve invented between unknown points: the line connects the ages we actually measured.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const CAT = [
  ['doubled', 'Reached +100%', 'var(--up)'],
  ['faded', 'Lost over half', 'var(--down)'],
  ['rugged', 'Rugged or drained', '#c2410c'],
  ['neither', 'Did neither', 'var(--ink3)'],
];

let DATA = new Map();     // token -> payload
let inflight = new Set();

/** fetch one token's odds; re-renders through the callback when it lands */
export async function loadOdds(token, onDone) {
  if (!token || inflight.has(token)) return;
  /* a light entry from loadOddsList() must not block the full fetch - see paintOdds in token.js */
  inflight.add(token);
  try {
    const r = await fetch('/api/odds?token=' + encodeURIComponent(token));
    DATA.set(token, r.ok ? await r.json() : { error: 'the odds service answered ' + r.status });
  } catch (e) {
    DATA.set(token, { error: 'the odds service could not be reached' });
  } finally {
    inflight.delete(token);
    if (typeof onDone === 'function') onDone();
  }
}
export const oddsOf = (token) => DATA.get(token) || null;

function barsHtml(p) {
  /* the gate of ruling 3.1 §2.3 strips `shares_pct` from the payload, so there is nothing to draw */
  if (!p || !p.enough || p.recalibrating || !p.shares_pct) return '';
  const rows = CAT.map(([k, label, col]) => {
    const v = p.shares_pct[k];
    return '<div class="odrow">'
      + '<span class="odlbl">' + esc(label) + '</span>'
      + '<span class="odbar"><i style="width:' + (v || 0) + '%;background:' + col + '"></i></span>'
      + '<b class="odval">' + (v === null ? '—' : v + '%') + '</b>'
      + '</div>';
  }).join('');
  return '<div class="odbars">' + rows + '</div>';
}

/** the line: one point per age we measured, so the reader sees the odds MOVE as the token ages */
function lineHtml(points) {
  /* §3.3 — the odds line is drawn only while the gate is open */
  const usable = (points || []).filter((p) => p && p.enough && !p.recalibrating && p.shares_pct);
  if (usable.length < 2) return '';
  const W = 100, H = 34;
  const xs = usable.map((_, i) => (usable.length === 1 ? 0 : (i / (usable.length - 1)) * W));
  const series = [['doubled', 'var(--up)'], ['rugged', '#c2410c']];
  let svg = '<svg class="odline" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true">';
  for (const [k, col] of series) {
    const pts = usable.map((p, i) => xs[i].toFixed(2) + ',' + (H - (p.shares_pct[k] / 100) * H).toFixed(2)).join(' ');
    svg += '<polyline points="' + pts + '" fill="none" stroke="' + col + '" stroke-width="1.6" '
      + 'stroke-linejoin="round" stroke-linecap="round"/>';
  }
  svg += '</svg>';
  const labels = usable.map((p) => '<span>' + esc(p.age) + '</span>').join('');
  return '<div class="odlinewrap"><h4>How the odds moved</h4>' + svg
    + '<div class="odlineax">' + labels + '</div>'
    + '<p class="muted" style="margin:6px 0 0;font-size:11.5px">'
    + 'The green line is the share that reached +100%; the dark line is the share rugged or drained.'
    + ' Each point is a different age, with its own set of past tokens behind it.</p></div>';
}

/**
 * The whole block for one token. `compact` is the Live watchlist's version: the headline and the
 * sample size only, because a row is not the place for four bars.
 */
export function oddsHtml(token, { compact = false } = {}) {
  const d = DATA.get(token);
  if (!d) return '<p class="muted">reading the history…</p>';
  if (d.error) return '<p class="warn">' + esc(d.error) + '</p>';
  if (!d.found) return '<p class="muted">' + esc(d.why || 'this token has not been described yet') + '</p>';

  const cur = d.current;
  let h = '<div class="oddsblock">'
    + '<h3 class="odhead">' + esc(d.label) + '</h3>'
    + '<p class="odwhat">' + esc(d.what_it_is) + '</p>';

  if (!cur) {
    h += '<p class="muted">' + esc(d.why || 'there is nothing to show for this token yet') + '</p></div>';
    return h;
  }
  h += '<p class="odage">At ' + esc(cur.age) + ' old · <span class="muted">' + esc(cur.from_how_many) + '</span></p>';

  if (!cur.enough) {
    h += '<p class="odnot"><b>' + esc(cur.not_enough) + '</b> — ' + esc(cur.why) + '</p>';
  } else if (cur.recalibrating) {
    /*
     * OWNER RULING 3.1 §2.3 — "HIDE the numbers on Live and Token check (show 'Odds are being
     * recalibrated' and the safety checks only) until they pass."
     *
     * The figures are not in the payload at all when the gate is shut, so there is nothing to hide
     * here — what this does is SAY SO, instead of leaving a blank where four bars used to be. The
     * safety checks below are unaffected and the sentence says that too, because a reader who sees
     * one number withdrawn reasonably wonders what else is being held back.
     */
    h += '<p class="odnot"><b>' + esc(cur.words || 'Odds are being recalibrated') + '</b>'
      + (cur.why ? ' — ' + esc(cur.why) : '') + '</p>'
      + '<p class="muted" style="margin-top:6px;font-size:12px">The safety checks are not affected:'
      + ' they are measurements of this token, not comparisons with past ones.</p>';
    if (cur.traction) {
      const t = cur.traction;
      h += '<p class="muted" style="margin-top:8px;font-size:12px">This token at '
        + esc(cur.age) + ' old: ' + esc(String(t.buyers)) + ' buyer' + (t.buyers === 1 ? '' : 's') + ', '
        + (t.money_in_usd === null ? 'money in unknown' : '$' + t.money_in_usd.toLocaleString('en-US') + ' put in')
        + (t.change_since_launch === null ? '' : ', ' + t.change_since_launch.toFixed(2) + '\u00d7 its launch price')
        + '.</p>';
    }
  } else if (compact) {
    h += '<p class="odcompact">'
      + '<b style="color:var(--up)">' + cur.shares_pct.doubled + '%</b> reached +100% · '
      + '<b style="color:#c2410c">' + cur.shares_pct.rugged + '%</b> rugged'
      + '</p>';
  } else {
    h += barsHtml(cur);
    if (cur.traction) {
      const t = cur.traction;
      h += '<p class="muted" style="margin-top:10px;font-size:12px">This token at that age: '
        + esc(String(t.buyers)) + ' buyer' + (t.buyers === 1 ? '' : 's') + ', '
        + (t.money_in_usd === null ? 'money in unknown' : '$' + t.money_in_usd.toLocaleString('en-US') + ' put in')
        + (t.change_since_launch === null ? '' : ', ' + t.change_since_launch.toFixed(2) + '× its launch price')
        + '.</p>';
    }
    h += lineHtml(d.how_the_odds_moved);
  }
  return h + '</div>';
}

/**
 * RULING 3.0 SECTION 2.4 — THE SAFETY CHECKLIST, EACH CHECK WITH ITS MARK AND ITS VALUE.
 *
 * It resolves progressively: the server computes a token's checks once and stores them, so until
 * that has happened the block says so rather than drawing seven empty ticks. The states are kept
 * distinct on purpose - a check that could NOT BE MEASURED is not a check that FAILED, and the
 * missing one is shown as missing rather than left out, because a checklist that silently omits it
 * reads as complete.
 */
const MARK = {
  pass: ['✓', 'ok', 'passed'],
  fail: ['✗', 'no', 'failed'],
  unmeasurable: ['–', 'unk', 'could not be measured'],
  unchecked: ['·', 'unk', 'not checked yet'],
  not_applicable: ['–', 'unk', 'does not apply to this token'],
  missing: ['!', 'warn', 'this check does not exist'],
};

/**
 * RULING 3.2 §1.3 AMENDMENT, POINT 3 — the Token check page shows BOTH evaluations.
 *
 * "Live checks (now)" and "Paper trader checks (at 5 min)" are the same rules run at two different
 * moments, not two sets of rules. The paper trader, the Strategy lab, the history and the counting
 * periods read ONLY the 5-minute one; the live one is display here and nowhere else.
 *
 * @param which  'live' for the live checks, anything else for the 300-second checklist
 */
export function safetyHtml(token, which) {
  const d = DATA.get(token);
  if (!d || d.error) return '';
  const live = which === 'live';
  const sf = live ? d.live_safety : d.safety;
  if (!sf) return '';
  const title = live ? 'Live checks (now)' : 'Paper trader checks (at 5 min)';
  const note = live
    ? 'The same checks, run again on the token as it is right now. Shown here only — no paper strategy, filter or label reads them.'
    : 'The checks exactly as the paper trader saw them, five minutes after the token first traded. These are the ones its strategies act on.';
  let h = '<div class="sfblock"><h3 class="odhead">' + title + '</h3>'
    + '<p class="muted" style="margin:-4px 0 8px">' + esc(note) + '</p>';
  if (!sf.ready) {
    return h + '<p class="muted">' + esc(sf.why || 'the safety checks have not finished for this token') + '</p></div>';
  }
  if (live && sf.checked_at) {
    const ago = Math.max(0, Math.round(Date.now() / 1000 - Number(sf.checked_at)));
    h += '<p class="muted" style="margin:0 0 6px">Checked '
      + esc(ago < 60 ? ago + 's ago' : Math.round(ago / 60) + ' min ago')
      + (sf.gone_quiet ? ' · this token has gone quiet' : '') + '.</p>';
  }
  h += '<p class="odwhat">' + esc(sf.headline) + '</p><ul class="sflist">';
  for (const c of sf.checks || []) {
    const m = MARK[c.state] || MARK.unchecked;
    h += '<li class="sf-' + esc(m[1]) + '">'
      + '<span class="sfmark" aria-hidden="true">' + m[0] + '</span>'
      + '<span class="sfname">' + esc(c.name) + '</span>'
      /* `detail` is the plain sentence written by lib-safety-checklist.mjs. Rows stored before
       * that existed carry `value_words`, which was already free of thresholds and addresses
       * (verified: 0 of 456 rows contain a T-number, "hop-1" or an address in that field), so it
       * is a safe fallback. `note` is NEVER rendered - 197 of those rows name the exact funder and
       * the threshold by its code, which is the thing item 4 removes. */
      + '<span class="sfval">' + esc(c.detail || c.value_words || m[2]) + '</span>'
      + '</li>';
  }
  h += '</ul>';
  if (sf.danger_bot) h += '<p class="warn" style="margin:10px 0 0">' + esc(sf.danger_bot) + '</p>';
  return h + '</div>';
}

/**
 * OWNER RULING, 2026-10-10, ITEM 3 — THE WATCHLIST SHOWS HISTORICAL ODDS, NOT A FORECAST.
 *
 * One request fills every row. The per-token fetch above is for the Token page, which needs the
 * moved-odds line as well; a watchlist row needs two numbers and the sample size behind them, and
 * asking per row would be a request per visible token on every tick.
 *
 * A row the server has not described yet renders nothing rather than a placeholder - "we have not
 * looked at this one yet" is not a number, and the old page's habit of printing a label where a
 * figure belonged is what this ruling is removing.
 */
let listAt = 0, listBusy = false;
export async function loadOddsList(onDone) {
  if (listBusy || Date.now() - listAt < 15000) return;
  listBusy = true;
  try {
    const r = await fetch('/api/odds?limit=200');
    if (r.ok) {
      const d = await r.json();
      for (const t of d.tokens || []) {
        if (!t || !t.token) continue;
        const prev = DATA.get(t.token);
        /* a per-token fetch carries the moved-odds line too, so it is never overwritten by the
         * lighter list payload */
        if (prev && prev.how_the_odds_moved) { prev.current = t.current; continue; }
        DATA.set(t.token, { label: d.label, what_it_is: d.what_it_is, token: t.token,
          found: true, launch_type: t.launch_type, age_s: t.age_s, age: t.age, current: t.current });
      }
      listAt = Date.now();
    }
  } catch { /* the watchlist simply shows no odds this tick */ }
  finally { listBusy = false; if (typeof onDone === 'function') onDone(); }
}

/** the two figures a watchlist row has room for, or null when we have nothing to say */
export function oddsChip(token) {
  const d = DATA.get(token);
  const c = d && d.current;
  /* no chip while the gate of §2.3 is shut: a chip IS the number, in a smaller box */
  if (!c || !c.enough || c.recalibrating || !c.shares_pct) return null;
  return { doubled: c.shares_pct.doubled, rugged: c.shares_pct.rugged, n: c.cohort_n, age: c.age };
}

/**
 * OWNER RULING 2026-10-10, ITEM 5 — THE BUYER TYPE A TRADES ROW CARRIES.
 *
 * The table printed the indexer's five old classes, and almost every row came out "Unscored",
 * which tells a reader nothing. These are the kinds of section 2.3, from the same grouping the
 * rings are drawn from, so a row and a ring can never disagree.
 *
 * A wallet we have not placed yet returns null, and the table prints a dash. "We have not looked
 * at this wallet" is not a type, and the old page's habit of giving it a name is what made
 * "Unscored" look like a finding.
 */
const KIND_WORDS = {
  known_scammer: ['Known scammer', 'down'],
  shared_scam_funder: ['Shared funder with a scam launcher', 'down'],
  dev_group: ['Dev group', 'down'],
  coordinated: ['Coordinated group', 'down'],
  bot_contract: ['Bot contract', 'flow'],
  sniper: ['Sniper', 'wait'],
  good_trader: ['Good trader', 'up'],
  new_wallet: ['New wallet', 'ink3'],
  other: ['Ordinary wallet', 'ink2'],
};
export function buyerKindOf(token, wallet) {
  const d = DATA.get(token);
  const b = d && d.buyers;
  if (!b || !b.ready || !wallet) return null;
  const k = b.kinds[String(wallet).toLowerCase()];
  if (!k) return null;
  const w = KIND_WORDS[k] || [k, 'ink2'];
  return { kind: k, name: w[0], col: w[1] };
}
/** the caveat the rings and the table both have to carry when the funder check was capped */
export function buyersNote(token) {
  const d = DATA.get(token);
  const b = d && d.buyers;
  return b && b.ready ? (b.note || null) : null;
}
