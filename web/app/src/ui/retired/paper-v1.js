/**
 * PHASE 2 SECTION 8.1 / RULING 2.3 — the candidate rule's live paper page.
 *
 * It renders ONLY what /api/paper serves (1.30.1: nothing is computed in the browser, every
 * "unknown (reason)" string arrives already written). Addresses print IN FULL (1.3).
 *
 * The label and the disclaimer are rendered FIRST and are not collapsible, so the numbers cannot
 * appear without them - and the label now has to carry a harder fact than before: this rule DID NOT
 * PASS the final test once the label dates were corrected (ruling 2.2). It is running to be judged
 * against a bar fixed in advance (ruling 2.3), and that bar is rendered next, before any result, so
 * nobody reading a good week can mistake it for having cleared anything.
 *
 * Every mean is printed beside its own sample size and, where the server computed one, its 95%
 * interval - because the bar is about an interval and a bare mean invites reading a win streak as a
 * result.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = (v) => (v === null || v === undefined ? '<span class="unk">unknown</span>' : (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 3 }));
const n = (v) => (v === null || v === undefined ? '<span class="unk">unknown</span>' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const ci = (a) => (!a || a[0] === null || a[0] === undefined ? '<span class="unk">unknown</span>' : `${money(a[0])} to ${money(a[1])}`);
const yn = (v) => (v === true ? 'yes' : v === false ? '<span class="warn">no</span>' : '<span class="unk">unknown</span>');

let DATA = null, loading = false;

/** fetched here, as every other page fetches its own, so one slow page never blocks another */
async function load() {
  if (loading) return;
  loading = true;
  try {
    const r = await fetch('/api/paper?limit=100');
    DATA = r.ok ? await r.json() : { error: `the paper endpoint answered ${r.status}` };
  } catch (e) {
    DATA = { error: 'the paper endpoint could not be reached: ' + (e && e.message ? e.message : 'unknown') };
  } finally {
    loading = false;
    renderPaper();
  }
}

export function renderPaper() {
  const el = document.getElementById('p-paper');
  if (!el) return;
  if (DATA === null) { el.innerHTML = '<p class="muted">loading the paper evaluation…</p>'; load(); return; }
  const d = DATA;
  if (d.error) { el.innerHTML = `<p class="warn">${esc(d.error)}</p>`; return; }

  const ft = d.final_test_on_corrected_data || {};
  const bar = d.live_bar || {};
  const st = d.live_bar_standing || {};
  const bl = d.live_all_eligible_baseline || {};
  const se = d.safe_entry || null;
  const v0 = d.period_v0_archive || null;
  const pct = (v) => (v === null || v === undefined ? '<span class="unk">unknown</span>' : n(v) + '%');
  const lp = d.launchpad || null;
  const ex = d.excluded_from_the_bars || null;
  const arch = d.archived_periods || null;
  const res = d.research || null;
  const efc = d.exit_fill_correction || null;
  const moved = d.why_the_period_moved || null;

  const rows = (list, closed) => (list || []).map((p) => `
    <tr>
      <td class="mono"><a href="${esc(p.token_link)}" target="_blank" rel="noopener">${esc(p.token)}</a></td>
      <td>$${esc(p.stake_usd)}</td>
      <td>${esc(p.exit_rule)}</td>
      <td>${p.why_picked ? `score ${n(p.why_picked.best_good_wallet_score)} · rise ${n(p.why_picked.market_cap_rise_in_window)}x · ${n(p.why_picked.buys_in_window)} buys` : '<span class="unk">not recorded</span>'}</td>
      <td>${esc(p.entry_time || '')}</td>
      <td>${closed ? esc(p.exit_reason || '') : '<em>open</em>'}</td>
      <td>${closed ? money(p.pnl_usd) : ''}</td>
      <td title="${esc(p.live_baseline_at_pick_note || '')}">${p.live_baseline_at_pick
        ? Object.entries(p.live_baseline_at_pick).map(([k, v]) => `${esc(k)}: ${money(v.mean_pnl_usd)} (n ${n(v.trades)})`).join('<br>')
        : '<span class="unk">none resolved yet</span>'}</td>
      <td>${p.snapshot_note ? `<span class="warn" title="${esc(p.snapshot_note)}">${esc(p.snapshot_staleness_days)}d stale</span>` : 'current'}</td>
    </tr>`).join('');

  const resultTbl = (list) => (list || []).length ? `<table class="sc-tbl"><thead><tr>
      <th>configuration</th><th>resolved trades</th><th>win rate</th><th>mean net P&amp;L</th>
      <th>95% CI of the mean</th><th>median</th><th>total</th><th>note</th></tr></thead><tbody>
      ${list.map((r) => `<tr><td>${esc(r.configuration)}</td><td>${n(r.trades)}</td>
        <td>${r.win_rate === null ? '<span class="unk">unknown</span>' : n(r.win_rate) + '%'}</td>
        <td>${money(r.mean_pnl_usd)}</td><td>${ci(r.mean_95_ci_usd)}</td>
        <td>${money(r.median_pnl_usd)}</td><td>${money(r.total_pnl_usd)}</td>
        <td class="warn">${esc(r.note || '')}</td></tr>`).join('')}
      </tbody></table>` : null;

  el.innerHTML = `
    <div class="paper-banner">
      <b>${esc(d.label)}</b>
      <p>${esc(d.disclaimer)}</p>
    </div>

    <h3>The rule being run</h3>
    <p class="muted">${esc(d.rule)}</p>
    <p class="muted">Stakes: ${(d.stakes_usd || []).map((s) => '$' + s).join(' and ')}.
      Exits: ${(d.exit_rules || []).map(esc).join('; ')}.</p>

    ${se ? `
    <div class="paper-banner" style="border-color:#8a2d2d;background:#2a0d0d">
      <b>F-7 is missing: real money can never be considered</b>
      <p>${esc(se.f7_statement)}</p>
    </div>

    <h3>Safe entry — the filters both arms must pass</h3>
    <p class="muted">${esc(se.what)}${se.live_since ? ` Live since ${esc(se.live_since)}.` : ''}</p>
    <table class="sc-tbl"><thead><tr><th>check</th><th>what has to be true</th></tr></thead><tbody>
      ${(se.filters || []).map((f) => `<tr${f.id === 'F-7' ? ' class="warn"' : ''}>
        <th>${esc(f.name || f.id)}</th><td>${esc(f.plain || f.what || '')}</td></tr>`).join('')}
    </tbody></table>

    <h4>Refusals in the last 24 hours</h4>
    <p class="muted">${n((se.last_24h || {}).decisions)} decisions; ${n((se.last_24h || {}).checked_by_the_filters)}
      reached the filters; <b>${n((se.last_24h || {}).kept)}</b> kept, ${n((se.last_24h || {}).refused)} refused.
      ${(se.last_24h || {}).note ? esc(se.last_24h.note) : ''}</p>
    ${((se.last_24h || {}).refusals_per_filter || []).length ? `<table class="sc-tbl"><thead><tr>
      <th>refused by</th><th>tokens</th></tr></thead><tbody>
      ${se.last_24h.refusals_per_filter.map((r) => `<tr><th>${esc(r.filter)}</th><td>${n(r.refused)}</td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">No token has been refused by a filter in the last 24 hours.</p>'}
    ` : ''}

    <h3>It did not pass the final test on corrected data</h3>
    <p class="muted">${esc(ft.what_changed || '')}</p>
    <table class="sc-tbl"><tbody>
      <tr><th>split</th><td>${esc(ft.split || '')}</td></tr>
      <tr><th>configuration</th><td>${esc(ft.best_configuration || '')}</td></tr>
      <tr><th>tokens it selected</th><td>${n(ft.tokens_selected_before)} before the correction, <b>${n(ft.tokens_selected_after)}</b> after
        <span class="muted">(${n(ft.dropped)} dropped, ${n(ft.added)} added)</span></td></tr>
      <tr><th>before: mean net P&amp;L</th><td>${money((ft.before || {}).mean_pnl_usd)} over ${n((ft.before || {}).trades)} trades
        <span class="muted">95% CI ${ci((ft.before || {}).mean_95_ci_usd)}</span></td></tr>
      <tr><th>after: mean net P&amp;L</th><td>${money((ft.after || {}).mean_pnl_usd)} over ${n((ft.after || {}).trades)} trades
        <span class="muted">95% CI ${ci((ft.after || {}).mean_95_ci_usd)}</span></td></tr>
      <tr><th>verdict</th><td class="warn">${esc(ft.verdict || '')}</td></tr>
      <tr><th>why it still runs</th><td>${esc(ft.why_it_still_runs || '')}</td></tr>
    </tbody></table>

    <h3>The bar, fixed before any live result existed</h3>
    ${bar.note ? `<p class="muted">${esc(bar.note)}</p>` : `
    <table class="sc-tbl"><tbody>
      <tr><th>fixed at</th><td>${esc(bar.fixed_at || '')}</td></tr>
      <tr><th>set by</th><td>${esc(bar.set_by || '')}</td></tr>
      <tr><th>resolved trades needed</th><td>${n(bar.min_resolved_trades)} <span class="muted">${esc(bar.counted || '')}</span></td></tr>
      <tr><th>configurations judged</th><td>${(bar.configurations || []).map(esc).join(' and ')}</td></tr>
      <tr><th>requirement</th><td>${esc(bar.requires || '')}</td></tr>
      <tr><th>the baseline it must beat</th><td>${esc(bar.baseline || '')}</td></tr>
      ${bar.eligibility ? `
      <tr><th>eligibility (amended)</th><td>${esc(bar.eligibility)}</td></tr>
      <tr><th>amended at</th><td>${esc(bar.eligibility_amended_at || '')} <span class="muted">${esc(bar.eligibility_amended_by || '')}</span></td></tr>
      <tr><th>why it was amended</th><td>${esc(bar.eligibility_amendment_reason || '')}</td></tr>
      <tr><th>the rule book when it was amended</th><td><b>${n(bar.rule_trades_resolved_when_amended)}</b> resolved rule trades
        <span class="muted">(${n(bar.rule_trades_open_when_amended)} open, which the bar does not count), so no live result
        of the rule could have influenced the change</span></td></tr>
      <tr><th>what the bar counts</th><td>${esc(bar.counts_only_period_note || bar.counts_only_period || '')}</td></tr>` : ''}
      <tr><th>what passing it means</th><td class="warn">${esc(bar.eligible_for_what || '')}</td></tr>
    </tbody></table>`}

    <h3>Where it stands against that bar</h3>
    ${st.note ? `<p class="muted">${esc(st.note)}</p>` : `
    <p class="${st.passes_bar ? '' : 'warn'}">${esc(st.verdict || '')}
      <span class="muted">measured ${esc(st.measured_at || '')}</span></p>
    ${(st.per_configuration || []).length ? `<table class="sc-tbl"><thead><tr>
      <th>configuration</th><th>trades</th><th>needed</th><th>mean net P&amp;L</th><th>95% CI</th>
      <th>live baseline mean</th><th>CI above zero</th><th>CI above baseline</th><th>passes</th></tr></thead><tbody>
      ${st.per_configuration.map((c) => `<tr><td>${esc(c.configuration)}</td><td>${n(c.trades)}</td>
        <td>${n(c.trades_needed)}</td><td>${money(c.mean_pnl_usd)}</td><td>${ci(c.mean_95_ci_usd)}</td>
        <td>${money(c.live_all_eligible_baseline_mean_usd)} <span class="muted">(n ${n(c.live_all_eligible_baseline_trades)})</span></td>
        <td>${yn(c.ci_above_zero)}</td><td>${yn(c.ci_above_live_baseline)}</td>
        <td>${c.passes ? '<b>yes</b>' : '<span class="warn">no</span>'}</td></tr>`).join('')}
      </tbody></table>` : ''}`}

    ${efc ? `
    <h3>Exit fills were corrected <span class="muted">— every resolved position re-graded</span></h3>
    <p class="muted">${esc(efc.what)}</p>
    <p class="muted">${esc(efc.and_the_stop)}</p>
    <p class="muted">${esc(efc.scope)}</p>
    <table class="sc-tbl"><thead><tr><th>arm</th><th>resolved</th><th>take profits re-graded</th>
      <th>mean net P&amp;L before</th><th>after</th><th>change</th></tr></thead><tbody>
      ${(efc.per_arm || []).map((a) => `<tr><th>${esc(a.arm.replace(/_/g, ' '))}</th>
        <td>${n(a.resolved)}</td><td>${n(a.take_profits_regraded)}</td>
        <td>${money(a.mean_pnl_before_usd)}</td><td>${money(a.mean_pnl_after_usd)}</td>
        <td class="${a.change_usd < 0 ? 'warn' : ''}">${money(a.change_usd)}</td></tr>`).join('')}
    </tbody></table>` : ''}

    ${res ? `
    <h3>Research that produced no arm</h3>
    <table class="sc-tbl"><tbody>
      <tr><th>the exit grid</th><td>${esc(res.exit_grid.what)}</td></tr>
      <tr><th>candidates tried</th><td><b>${n(res.exit_grid.candidates_tried)}</b>, of which ${n(res.exit_grid.with_enough_trades)} had enough trades in both halves</td></tr>
      <tr><th>how a candidate had to qualify</th><td>${esc(res.exit_grid.method)}</td></tr>
      <tr><th>how many qualified</th><td><b>${n(res.exit_grid.qualified)}</b></td></tr>
      <tr><th>verdict</th><td class="warn">${esc(res.exit_grid.verdict)}</td></tr>
      <tr><th>on reading a survivor</th><td>${esc(res.exit_grid.multiplicity_note)}</td></tr>
    </tbody></table>
    <h4>Buying a launchpad token at minute five</h4>
    <table class="sc-tbl"><tbody>
      <tr><th>what was tested</th><td>${esc(res.launchpad_minute_five.what)} (${n(res.launchpad_minute_five.tokens)} tokens)</td></tr>
      <tr><th>verdict</th><td class="warn">${esc(res.launchpad_minute_five.verdict)}</td></tr>
      <tr><th>traction</th><td>${esc(res.launchpad_minute_five.traction)}</td></tr>
      <tr><th>the existing arms</th><td>${esc(res.launchpad_minute_five.existing_arms)}</td></tr>
    </tbody></table>` : ''}

    ${ex ? `
    <h3>Excluded from the bars <span class="muted">— shown, never counted</span></h3>
    <p class="muted">${esc(ex.why)}</p>
    ${[ex.f5_cache_bug, ex.grader_decimals_bug, ex.cost_model_error].filter((b) => b && b.positions).map((b) => `
      <h4>${esc(b.label)}</h4>
      <p class="muted">${esc(b.what)}</p>
      <table class="sc-tbl"><tbody>
        <tr><th>positions</th><td>${n(b.positions)} over ${n(b.tokens)} token(s), ${n(b.closed)} closed
          <span class="muted">(${(b.arms || []).map(esc).join(', ')})</span></td></tr>
        <tr><th>their P&amp;L</th><td>${money(b.total_pnl_usd)} in total, ${money(b.mean_pnl_usd)} a trade</td></tr>
        <tr><th>returned under 5% of stake</th><td>${n(b.returned_under_5_percent)} of ${n(b.closed)}</td></tr>
        <tr><th>counted in any bar</th><td><b>no</b></td></tr>
      </tbody></table>
      ${(b.examples || []).length ? `<table class="sc-tbl"><thead><tr><th>token</th><th>arm</th><th>stake</th>
        <th>exit rule</th><th>depth at entry</th><th>what happened</th><th>net P&amp;L</th></tr></thead><tbody>
        ${b.examples.map((e) => `<tr><td class="mono"><a href="${esc(e.gmgn)}" target="_blank" rel="noopener">${esc(e.token)}</a></td>
          <td>${esc(e.arm)}</td><td>$${esc(e.stake_usd)}</td><td>${esc(e.exit_rule)}</td>
          <td>${money(e.depth_usd_at_entry)}</td><td>${esc(e.exit_label || e.status)}</td>
          <td>${e.pnl_usd === null ? '' : money(e.pnl_usd)}</td></tr>`).join('')}
        </tbody></table>` : ''}
    `).join('')}
    ` : ''}

    <h3>Live results so far — the rule</h3>
    ${resultTbl(d.results) || '<p class="muted">No position of the rule has resolved yet, so there is nothing to report. A mean over no trades would be a made-up number.</p>'}

    <h3>Live results so far — the all-eligible baseline</h3>
    <p class="muted">${esc(bl.what || '')}</p>
    ${resultTbl(bl.results) || '<p class="muted">No baseline position has resolved yet.</p>'}
    <p class="muted">Baseline positions open: ${n(bl.open_positions)}; unresolved: ${n(bl.unresolved_positions)}.</p>

    <h4>Baseline positions it has entered <span class="muted">(${(bl.open || []).length} open, ${(bl.closed || []).length} resolved shown)</span></h4>
    ${((bl.open || []).length || (bl.closed || []).length) ? `<table class="sc-tbl"><thead><tr><th>token</th><th>stake</th><th>exit rule</th>
      <th>entered</th><th>status / exit reason</th><th>net P&amp;L</th><th>depth at entry</th>
      <th>price impact</th><th>deployer group</th><th>coordinated funding (F-4)</th><th>decision latency</th></tr></thead><tbody>
      ${[...(bl.open || []).map((p) => ({ p, closed: false })), ...(bl.closed || []).map((p) => ({ p, closed: true }))].map(({ p, closed }) => `
        <tr><td class="mono"><a href="${esc(p.token_link)}" target="_blank" rel="noopener">${esc(p.token)}</a></td>
        <td>$${esc(p.stake_usd)}</td><td>${esc(p.exit_rule)}</td><td>${esc(p.entry_time || '')}</td>
        <td>${closed ? `${esc(p.exit_label || p.exit_reason || '')}${p.exit_label_reason ? `<br><span class="muted" title="${esc(p.exit_label_reason)}">why</span>` : ''}` : '<em>open</em>'}</td><td>${closed ? money(p.pnl_usd) : ''}</td>
        <td>${money(p.depth_usd_at_entry)}${p.safe_entry && p.safe_entry.depth_method
          ? ` <span class="muted">${esc(p.safe_entry.depth_method)}</span>` : ''}</td>
        <td>${p.safe_entry ? pct(p.safe_entry.price_impact_at_entry_percent) : '<span class="unk">not measured</span>'}</td>
        <td>${p.safe_entry ? pct(p.safe_entry.deployer_group_supply_share_percent) : '<span class="unk">not measured</span>'}</td>
        <td>${p.safe_entry
          ? (p.safe_entry.coordinated_wallets === null || p.safe_entry.coordinated_wallets === undefined
            ? `${pct(p.safe_entry.largest_cluster_supply_share_percent)} <span class="muted">(supply share — entered before F-4 was amended)</span>`
            : `${n(p.safe_entry.coordinated_wallets)} wallet(s)${p.safe_entry.largest_cluster_supply_share_percent !== null ? ` <span class="muted">holding ${n(p.safe_entry.largest_cluster_supply_share_percent)}%</span>` : ''}`)
          : '<span class="unk">not measured</span>'}</td>
        <td>${p.decision_latency_s === null || p.decision_latency_s === undefined ? '<span class="unk">unknown</span>' : esc(p.decision_latency_s) + 's'}</td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">The baseline has entered nothing yet.</p>'}

    ${d.service && d.service.refusing_reason ? `<div class="paper-banner" style="border-color:#8a2d2d;background:#2a0d0d">
      <b>the service is not picking right now</b><p>${esc(d.service.refusing_reason)}</p></div>` : ''}

    <h3>Which arms are picking</h3>
    <p class="muted">${esc(d.arms_note || '')}</p>
    ${(d.arms || []).length ? `<table class="sc-tbl"><thead><tr><th>arm</th><th>picking</th>
      <th>reads wallet scores</th><th>if held back, why</th></tr></thead><tbody>
      ${d.arms.map((a) => `<tr><th>${esc(a.arm.replace(/_/g, ' '))}</th>
        <td>${a.picking ? 'yes' : '<span class="warn">no</span>'}</td>
        <td>${a.uses_wallet_scores ? 'yes' : 'no'}</td>
        <td>${a.refusing_reason ? `<span class="warn">${esc(a.refusing_reason)}</span>` : '—'}</td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">The trader has not reported per-arm state yet.</p>'}

    <h3>Service</h3>
    <table class="sc-tbl"><tbody>
      ${Object.entries(d.service || {})
        /* a null refusing reason is not "unknown", it is "not refusing" - and the banner above
         * already says so when there IS one, so the row is pure noise while it is picking */
        .filter(([k, v]) => !(k === 'refusing_reason' && (v === null || v === undefined)))
        .map(([k, v]) => `<tr><th>${esc(k.replace(/_/g, ' '))}</th><td>${v === null ? '<span class="unk">unknown</span>' : esc(String(v))}</td></tr>`).join('')}
    </tbody></table>

    <h3>Open picks <span class="muted">(${(d.open || []).length})</span></h3>
    ${(d.open || []).length ? `<table class="sc-tbl"><thead><tr><th>token</th><th>stake</th><th>exit rule</th>
      <th>why it was picked</th><th>entered</th><th>status</th><th>net P&amp;L</th>
      <th>live baseline at the pick</th><th>snapshot</th></tr></thead>
      <tbody>${rows(d.open, false)}</tbody></table>`
      : '<p class="muted">Nothing open. The rule is selective: it needs a DIRECT launch with more than 24 buys in its 300-second window, a market cap up more than 1.75x inside it, and a buyer whose point-in-time GOOD score is above 77.16.</p>'}

    ${moved ? `
    <h3>Why the counting period moved</h3>
    <table class="sc-tbl"><tbody>
      <tr><th>set by</th><td>${esc(moved.set_by || '')}</td></tr>
      <tr><th>reason</th><td>${esc(moved.reason || '')}</td></tr>
      <tr><th>arms affected</th><td>${(moved.arms_affected || []).map((a) => esc(a.replace(/_/g, ' '))).join(', ')}</td></tr>
      <tr><th>arms untouched</th><td>${(moved.arms_untouched || []).map((a) => esc(a.replace(/_/g, ' '))).join(', ')}
        <span class="muted">— F-4 never applied to them</span></td></tr>
      <tr><th>resolved trades when it was made</th><td>${Object.entries(moved.resolved_trades_when_made || {})
        .map(([k, v]) => `${esc(k.replace(/_/g, ' '))}: ${n(v)}`).join('; ')}</td></tr>
    </tbody></table>` : ''}

    ${(arch || []).length ? `
    <h3>Earlier periods <span class="muted">— shown, never counted in the bar</span></h3>
    ${arch.map((p) => `
      <h4>${esc(p.label)}</h4>
      <p class="muted">Rule positions: ${n(p.rule_positions)}; baseline positions: ${n(p.baseline_positions)}${p.still_open ? `; ${n(p.still_open)} still open` : ''}.</p>
      ${resultTbl(p.baseline_results) || '<p class="muted">No baseline position of this period resolved.</p>'}
    `).join('')}` : ''}

    ${v0 ? `
    <h3>${esc(v0.label)} <span class="muted">— not counted in the bar</span></h3>
    <p class="muted">${esc(v0.what)}</p>
    <p class="muted">Rule positions archived: ${n(v0.rule_positions)}; baseline positions archived: ${n(v0.baseline_positions)}.
      ${v0.still_open ? `${n(v0.still_open)} of them are still open — ${esc(v0.still_open_note)}.` : ''}</p>
    <h4>its rule results</h4>
    ${resultTbl(v0.rule_results) || '<p class="muted">No rule position of period v0 resolved.</p>'}
    <h4>its baseline results</h4>
    ${resultTbl(v0.baseline_results) || '<p class="muted">No baseline position of period v0 resolved.</p>'}
    ` : ''}

    ${lp ? `
    <h2>Launchpad</h2>
    <p class="muted"><b>The universe:</b> ${esc(lp.universe)}</p>
    <p class="muted"><b>Why:</b> ${esc(lp.why)}</p>
    <p class="muted"><b>Costs:</b> ${esc(lp.costs)}</p>
    <p class="muted"><b>Filters:</b> ${esc(lp.filters)}</p>
    <p class="muted">${esc(lp.f2_f7)}</p>

    <h3>The launchpad bar, fixed before any launchpad trade existed</h3>
    <table class="sc-tbl"><tbody>
      <tr><th>fixed at</th><td>${esc(lp.bar.fixed_at || '')} <span class="muted">${esc(lp.bar.set_by || '')}</span></td></tr>
      <tr><th>resolved trades needed</th><td>${n(lp.bar.min_resolved_trades)} <span class="muted">${esc(lp.bar.counted || '')}</span></td></tr>
      <tr><th>configurations judged</th><td>${(lp.bar.configurations || []).map(esc).join(' and ')}</td></tr>
      <tr><th>requirement</th><td>${esc(lp.bar.requires || '')}</td></tr>
      <tr><th>comparison</th><td>${esc(lp.bar.comparison || '')}</td></tr>
      <tr><th>books when it was fixed</th><td>${lp.bar.fixed_with_empty_books
        ? '<b>both launchpad books were empty</b> — no launchpad position existed when the bar was set'
        : '<span class="warn">not recorded as empty</span>'}</td></tr>
      <tr><th>what passing it means</th><td class="warn">${esc(lp.bar.eligible_for_what || '')}</td></tr>
    </tbody></table>

    <h3>Decisions in the last 24 hours</h3>
    <p class="muted">${n((lp.last_24h || {}).decisions)} launchpad tokens reached a decision.</p>
    ${((lp.last_24h || {}).refusals_per_filter || []).length ? `<table class="sc-tbl"><thead><tr>
      <th>refused by</th><th>tokens</th></tr></thead><tbody>
      ${lp.last_24h.refusals_per_filter.map((r) => `<tr><th>${esc(r.filter)}</th><td>${n(r.refused)}</td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">No launchpad token has been refused by a filter in the last 24 hours.</p>'}
    ${((lp.last_24h || {}).not_decided || []).length ? `<h4>and the ones that could not be decided</h4>
      <table class="sc-tbl"><thead><tr><th>reason</th><th>tokens</th></tr></thead><tbody>
      ${lp.last_24h.not_decided.map((r) => `<tr><td>${esc(r.reason)}</td><td>${n(r.tokens)}</td></tr>`).join('')}
      </tbody></table>` : ''}

    ${(lp.arms || []).map((a) => `
      <h3>Arm: ${esc(a.arm.replace(/_/g, ' '))}</h3>
      <p class="muted">${esc(a.what)}</p>
      ${a.standing ? `<p class="${a.standing.passes_bar ? '' : 'warn'}">${esc(a.standing.verdict || '')}</p>
        <table class="sc-tbl"><thead><tr><th>configuration</th><th>trades</th><th>needed</th>
          <th>win rate</th><th>mean net P&amp;L</th><th>95% CI</th><th>CI above zero</th><th>passes</th></tr></thead><tbody>
        ${(a.standing.configs || []).map((c) => `<tr><td>$${esc(c.stake)} ${esc(c.exit_rule)}</td>
          <td>${n(c.trades)}</td><td>${n(c.trades_needed)}</td>
          <td>${c.win_rate_percent === null ? '<span class="unk">unknown</span>' : n(c.win_rate_percent) + '%'}</td>
          <td>${money(c.mean_pnl_usd)}</td><td>${ci(c.ci95_usd)}</td>
          <td>${yn(c.ci_above_zero)}</td>
          <td>${c.passes ? '<b>yes</b>' : '<span class="warn">no</span>'}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">The bar service has not reported on this arm yet.</p>'}
      ${resultTbl(a.results) || '<p class="muted">No position of this arm has resolved yet.</p>'}
      <p class="muted">Open: ${n(a.open_positions)}; unresolved: ${n(a.unresolved_positions)}.</p>
      ${((a.open || []).length || (a.closed || []).length) ? `<table class="sc-tbl"><thead><tr>
        <th>token</th><th>stake</th><th>exit rule</th><th>venue</th><th>fees paid</th>
        <th>depth at entry</th><th>impact at entry</th><th>entered</th><th>status / exit</th><th>net P&amp;L</th></tr></thead><tbody>
        ${[...(a.open || []).map((p) => ({ p, closed: false })), ...(a.closed || []).map((p) => ({ p, closed: true }))].map(({ p, closed }) => `
          <tr><td class="mono"><a href="${esc(p.gmgn)}" target="_blank" rel="noopener">${esc(p.token)}</a></td>
          <td>$${esc(p.stake_usd)}</td><td>${esc(p.exit_rule)}</td>
          <td>${esc(p.venue_is || '')}${p.exit_venue_is ? `<br><span class="muted">exited on a ${esc(p.exit_venue_is)}</span>` : ''}</td>
          <td>${p.fees_paid ? `${n(p.fees_paid.total_percent)}% <span class="muted">(platform ${n(p.fees_paid.platform_percent)}% + creator ${n(p.fees_paid.creator_tax_percent)}% + snipe ${n(p.fees_paid.snipe_tax_percent)}%)</span>` : '<span class="unk">unknown</span>'}</td>
          <td>${money(p.depth_usd_at_entry)}</td>
          <td>${p.safe_entry ? pct(p.safe_entry.price_impact_at_entry_percent) : '<span class="unk">unknown</span>'}</td>
          <td>${esc(p.entry_time || '')}</td>
          <td>${closed ? esc(p.exit_reason || '') : '<em>open</em>'}</td>
          <td>${closed ? money(p.pnl_usd) : ''}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">This arm has entered nothing yet.</p>'}
    `).join('')}
    ` : ''}

    <h3>Resolved picks <span class="muted">(${(d.closed || []).length} shown)</span></h3>
    ${(d.closed || []).length ? `<table class="sc-tbl"><thead><tr><th>token</th><th>stake</th><th>exit rule</th>
      <th>why it was picked</th><th>entered</th><th>exit reason</th><th>net P&amp;L</th>
      <th>live baseline at the pick</th><th>snapshot</th></tr></thead>
      <tbody>${rows(d.closed, true)}</tbody></table>`
      : '<p class="muted">Nothing resolved yet.</p>'}
  `;
}
