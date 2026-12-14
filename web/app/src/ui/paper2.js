/**
 * RULING 3.0 SECTION 6 — THE STRATEGY LAB (what used to be "Paper").
 *
 * 6.1 a scoreboard, one row per strategy with its plain name, resolved trades, win rate, average
 *     net P&L, and a progress bar to the 50-trade verdict with its status.
 * 6.2 one row per token, not four, with its four results side by side and how it ended in words.
 * 6.3 the filters in one plain sentence each.
 * 6.4 a "What we learned" box with the clear negative results.
 * 6.5 archives, quarantines and period changes collapsed into one "History and corrections".
 *
 * NOTHING IS COMPUTED HERE. The scoreboard's status, the per-token pivot, the plain-word endings and
 * every translated sentence arrive from /api/paper already decided - including the status ladder,
 * which is read off the 95% interval and not off the mean.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const n0 = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-US'));
const money = (v) => (v === null || v === undefined ? '—'
  : (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const pct = (v) => (v === null || v === undefined ? '—' : v + '%');
const short = (a) => (typeof a === 'string' && a.length > 12 ? a.slice(0, 6) + '…' + a.slice(-4) : (a || '—'));
const clock = (t) => (t ? String(t).slice(0, 16).replace('T', ' ') : '—');
const STATUS_COL = { passed: 'up', winning_unproven: 'up', break_even: 'wait', losing: 'down', not_enough: 'ink3', unknown: 'ink3' };

let DATA = null, loading = false;

async function load() {
  if (loading) return;
  loading = true;
  try {
    const r = await fetch('/api/paper?limit=60');
    DATA = r.ok ? await r.json() : { error: `the strategy endpoint answered ${r.status}` };
  } catch { DATA = { error: 'the strategy endpoint could not be reached' }; }
  finally { loading = false; renderPaper2(); }
}

/* 6.1 */
function scoreboardHtml(d) {
  const rows = d.scoreboard || [];
  if (!rows.length) return '';
  let h = '<div class="panel"><h2>Every strategy, and whether it has proved anything</h2>'
    + '<p class="sub">A strategy needs 50 resolved trades at a named configuration before its result'
    + ' means anything, and the verdict is read off the 95% confidence interval rather than the'
    + ' average: an average above zero on an interval that straddles zero is a strategy we cannot'
    + ' call yet, not a winning one.</p>'
    + '<div class="tblwrap"><table class="sc-tbl"><thead><tr>'
    + '<th>strategy</th><th>configuration</th><th class="r">resolved</th><th class="r">win rate</th>'
    + '<th class="r">average per trade</th><th>towards a verdict</th></tr></thead><tbody>';
  for (const s of rows) {
    const cfgs = s.configurations || [];
    if (!cfgs.length) {
      h += '<tr><td><b>' + esc(s.name) + '</b></td><td colspan="5" class="muted">no resolved trades in'
        + ' the current counting period yet</td></tr>';
      continue;
    }
    cfgs.forEach((c, i) => {
      h += '<tr>' + (i === 0
        ? '<td rowspan="' + cfgs.length + '"><b>' + esc(s.name) + '</b>'
          + (s.what ? '<br><span class="muted" style="font-size:11px">' + esc(String(s.what).slice(0, 120)) + '</span>' : '')
          + '</td>' : '')
        + '<td class="mono">' + esc(c.configuration) + '</td>'
        + '<td class="r">' + n0(c.resolved_trades) + '</td>'
        + '<td class="r">' + pct(c.win_rate_pct) + '</td>'
        + '<td class="r"><b style="color:var(--' + ((c.mean_pnl_usd || 0) >= 0 ? 'up' : 'down') + ')">'
          + money(c.mean_pnl_usd) + '</b></td>'
        + '<td><span class="odbar" style="width:88px;vertical-align:middle"><i style="width:'
          + (c.progress_pct || 0) + '%;background:var(--' + (STATUS_COL[c.status] || 'ink3') + ')"></i></span> '
          + '<span style="color:var(--' + (STATUS_COL[c.status] || 'ink3') + ')">' + esc(c.status_words) + '</span></td>'
        + '</tr>';
    });
  }
  return h + '</tbody></table></div></div>';
}

/* 6.2 */
function byTokenHtml(d) {
  const groups = d.by_token || {};
  const names = { rule: 'Good-wallet picks', baseline: 'All safe direct tokens' };
  let h = '';
  for (const [arm, rows] of Object.entries(groups)) {
    h += '<div class="panel" style="margin-top:18px"><h2>' + esc(names[arm] || arm) + ': every token it took</h2>'
      + '<p class="sub">One row per token. Each token is traded at two stake sizes and two exit rules,'
      + ' so the four results sit side by side instead of appearing as four separate trades.</p>';
    if (!rows.length) { h += '<p class="muted">Nothing taken in the current counting period yet.</p></div>'; continue; }
    h += '<div class="tblwrap"><table class="sc-tbl"><thead><tr><th>token</th><th>taken</th>'
      + '<th>the four results</th><th>how it ended</th></tr></thead><tbody>';
    for (const r of rows) {
      const cells = (r.results || []).map((c) => '<span class="mono" style="display:inline-block;min-width:150px">'
        + esc(c.configuration) + ' '
        + (c.pnl_usd === null
          ? '<span class="muted">' + esc(c.status === 'open' ? 'still open' : (c.unresolved_reason || 'no result')) + '</span>'
          : '<b style="color:var(--' + (c.pnl_usd >= 0 ? 'up' : 'down') + ')">' + money(c.pnl_usd) + '</b>')
        + '</span>').join('<br>');
      h += '<tr><td><span class="mono">' + esc(short(r.token)) + '</span>'
        + '<button type="button" class="copybtn" data-copy="' + esc(r.token) + '">copy</button>'
        + (r.gmgn ? '<br><a class="lk" href="' + esc(r.gmgn) + '" target="_blank" rel="noopener">gmgn</a>' : '')
        + (r.excluded_from_bar ? '<br><span class="warn" style="font-size:11px" title="'
          + esc(r.excluded_reason || '') + '">held out of the bar</span>' : '')
        + '</td>'
        + '<td class="muted">' + esc(clock(r.entry_time)) + '</td>'
        + '<td>' + cells + '</td>'
        + '<td>' + (r.ended ? esc(r.ended) : '<span class="muted">' + esc(r.resolved ? 'not recorded' : 'still open') + '</span>')
        + (r.ended_detail ? '<br><span class="muted" style="font-size:11px">' + esc(r.ended_detail) + '</span>' : '')
        + '</td></tr>';
    }
    h += '</tbody></table></div></div>';
  }
  return h;
}

/* 6.3 */
function filtersHtml(d) {
  const se = d.safe_entry;
  if (!se || !Array.isArray(se.filters)) return '';
  let h = '<div class="panel" style="margin-top:18px"><h2>What a token must pass before any strategy takes it</h2>'
    + (se.what ? '<p class="sub">' + esc(se.what) + '</p>' : '')
    + '<div class="tblwrap"><table class="sc-tbl"><thead><tr><th>check</th><th>what has to be true</th></tr></thead><tbody>';
  for (const f of se.filters) {
    h += '<tr><th>' + esc(f.name || f.id) + '</th><td>' + esc(f.plain || '') + '</td></tr>';
  }
  h += '</tbody></table></div>';
  /*
   * ruling 3.1 §1.4 — "Remove the duplicate missing-check warnings across the site once it shows."
   * The sell check exists now and the token pages show its answer. What still has to be said here is
   * narrower and it is said once: the check is not part of any strategy's eligibility.
   */
  if (se.f7_note) h += '<p class="sub" style="margin-top:10px">' + esc(se.f7_note) + '</p>';
  return h + '</div>';
}

/* 6.4 */
function learnedHtml(d) {
  const rows = d.what_we_learned || [];
  if (!rows.length) return '';
  let h = '<div class="panel" style="margin-top:18px"><h2>What we learned</h2>'
    + (d.what_we_learned_note ? '<p class="sub">' + esc(d.what_we_learned_note) + '</p>' : '');
  for (const r of rows) {
    h += '<div style="margin-top:12px;padding-left:12px;border-left:3px solid var(--down)">'
      + '<p style="margin:0;font-weight:700">' + esc(r.finding) + '</p>'
      + '<p class="sub" style="margin:4px 0 0">' + esc(r.detail || '') + '</p>'
      + (r.tested_on ? '<p class="muted" style="margin:4px 0 0;font-size:11.5px">Tested on ' + esc(r.tested_on) + '.</p>' : '')
      + '</div>';
  }
  return h + '</div>';
}

/* 6.5 */
function historyHtml(d) {
  const hc = d.history_and_corrections;
  if (!hc) return '';
  let h = '<details class="panel" style="margin-top:18px"><summary style="cursor:pointer;font:700 17px/1.3 '
    + "'Bricolage Grotesque',sans-serif" + '">History and corrections</summary>'
    + '<p class="sub" style="margin-top:10px">' + esc(hc.what) + '</p>'
    /* ruling 3.1 §4.4 — the first rule's failure belongs here, not in the banner at the top */
    + (d.old_rule_failure
      ? '<h4 style="margin-top:14px">The rule this page started with</h4>'
        + '<p class="sub">' + esc(d.old_rule_failure) + '</p>'
      : '');

  const p = hc.periods || {};
  h += '<h4 style="margin-top:14px">Why the counting restarts</h4>'
    + '<p class="sub">' + esc(p.why_it_restarts || '') + '</p>'
    + (p.moved_because ? '<p class="sub">' + esc(p.moved_because) + '</p>' : '');
  if ((p.archived || []).length) {
    h += '<div class="tblwrap"><table class="sc-kv"><tr><th>archived run</th><th>counted in the bar</th>'
      + '<th>configurations recorded</th></tr>'
      + p.archived.map((a) => '<tr><td>' + esc(a.label || a.period) + '</td><td>'
        + (a.counted_in_the_bar ? 'yes' : 'no') + '</td><td>' + n0(a.configurations_recorded) + '</td></tr>').join('')
      + '</table></div>';
  }

  const ho = hc.held_out_of_the_bars;
  if (ho) {
    h += '<h4 style="margin-top:16px">Trades held out of the bars</h4>'
      + '<p class="sub">' + esc(ho.why || '') + '</p>'
      + '<div class="tblwrap"><table class="sc-tbl"><thead><tr><th>what happened</th>'
      + '<th class="r">positions</th><th class="r">net</th><th>why it is held out</th></tr></thead><tbody>'
      + (ho.flags || []).map((f) => '<tr><td><b>' + esc(f.label || f.flag) + '</b></td>'
        + '<td class="r">' + n0(f.positions) + '</td><td class="r">' + money(f.net_usd) + '</td>'
        + '<td>' + esc(f.what_went_wrong || '') + '</td></tr>').join('')
      + '</tbody></table></div>';
  }

  for (const c of hc.corrections || []) {
    h += '<h4 style="margin-top:16px">A correction applied to results already recorded</h4>'
      + '<p class="sub">' + esc(c.what || '') + '</p>'
      + (c.and_the_stop ? '<p class="sub">' + esc(c.and_the_stop) + '</p>' : '');
    if (c.per_strategy) {
      h += '<div class="tblwrap"><table class="sc-kv">'
        + Object.entries(c.per_strategy).map(([k, v]) => '<tr><th>' + esc(k) + '</th><td>'
          + esc(typeof v === 'string' ? v : JSON.stringify(v)) + '</td></tr>').join('')
        + '</table></div>';
    }
  }
  return h + '</details>';
}

export function renderPaper2() {
  const el = document.getElementById('p-paper');
  if (!el) return;
  if (DATA === null) { el.innerHTML = '<h1 class="h1">Strategy lab</h1><p class="muted">reading the results…</p>'; load(); return; }
  const d = DATA;
  if (d.error) { el.innerHTML = '<h1 class="h1">Strategy lab</h1><p class="warn">' + esc(d.error) + '</p>'; return; }

  el.innerHTML = '<h1 class="h1">Strategy lab</h1>'
    + '<p class="lead">Strategies traded on paper, with real prices and real costs, to find out'
    + ' whether any of them makes money. None of this spends money, and nothing here is advice.</p>'
    + (d.disclaimer ? '<div class="paper-banner"><b>Paper only</b><p>' + esc(d.disclaimer) + '</p></div>' : '')
    + scoreboardHtml(d) + learnedHtml(d) + byTokenHtml(d) + filtersHtml(d) + historyHtml(d);
}
