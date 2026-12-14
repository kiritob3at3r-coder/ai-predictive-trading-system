/**
 * RULING 3.0 SECTION 3 — THE ACCURACY PAGE: WHEN IT SAID 30%, DID 30% HAPPEN?
 *
 * WHAT THIS REPLACED. The page graded the retired forecaster: "Does 70% mean 70%?" over its
 * probabilities, "Is it getting better?" over its versions, a "Live race" of three rulebooks on
 * paper money, and a panel for putting a rule proposal into shadow. None of that describes
 * anything the site publishes now, and the ruling removes the council and rulebook sections.
 *
 * What is graded now is the historical odds. Every reading is written down with the moment it was
 * shown and graded 24 hours later against what the token actually did, and this page asks the only
 * question that matters about odds: of the readings that said 30%, did about 30% of those tokens do
 * the thing?
 *
 * NOTHING IS COMPUTED HERE. The bands, the counts, the verdicts and every sentence explaining an
 * absence come from /api/accuracy2 already decided.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const n0 = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-US'));
const when = (v) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 16).replace('T', ' ') : '—';
};

let DATA = null, loading = false;

async function load() {
  if (loading) return;
  loading = true;
  try {
    const r = await fetch('/api/accuracy2?limit=14');
    DATA = r.ok ? await r.json() : { error: `the accuracy endpoint answered ${r.status}` };
  } catch (e) {
    DATA = { error: 'the accuracy endpoint could not be reached' };
  } finally { loading = false; renderAccuracy(); }
}

/** one outcome's bands, as a row per band with the band drawn against what happened */
function bandsFor(cal, outcome) {
  const rows = cal.filter((c) => c.outcome === outcome);
  if (!rows.length) return '';
  const words = rows[0].outcome_words;
  let h = '<h3 class="odhead" style="margin-top:18px">Of the readings that said this share '
    + esc(words) + '…</h3>'
    + '<div class="tblwrap"><table class="sc-tbl"><thead><tr>'
    + '<th>we said</th><th>it happened</th><th class="r">readings</th><th>verdict</th>'
    + '</tr></thead><tbody>';
  for (const c of rows) {
    const inside = c.enough_to_judge && c.verdict === 'inside the band';
    const col = !c.enough_to_judge ? 'var(--ink3)' : inside ? 'var(--up)' : 'var(--down)';
    h += '<tr><td>' + esc(c.band) + '<br><span class="muted">average ' + c.we_said_pct + '%</span></td>'
      + '<td><b style="color:' + col + '">' + c.it_happened_pct + '%</b></td>'
      + '<td class="r">' + n0(c.readings) + '</td>'
      + '<td style="color:' + col + '">' + esc(c.verdict) + '</td></tr>';
  }
  return h + '</tbody></table></div>';
}

export function renderAccuracy() {
  const el = document.getElementById('p-accuracy');
  if (!el) return;
  if (DATA === null) { el.innerHTML = '<h1 class="h1">Accuracy</h1><p class="muted">reading the graded readings…</p>'; load(); return; }
  const d = DATA;
  if (d.error) { el.innerHTML = '<h1 class="h1">Accuracy</h1><p class="warn">' + esc(d.error) + '</p>'; return; }

  let h = '<h1 class="h1">Accuracy</h1>'
    + '<p class="lead">' + esc(d.what_this_is) + '</p>'
    + '<div class="panel" style="margin-top:18px">'
    + '<h2>How many readings this is built on</h2>'
    + '<div class="tblwrap"><table class="sc-kv">'
    + '<tr><th>readings written down</th><td>' + n0(d.readings_recorded) + '</td></tr>'
    + '<tr><th>graded so far</th><td>' + n0(d.readings_graded) + '</td></tr>'
    + '<tr><th>graded, and showed a number</th><td>' + n0(d.graded_with_odds) + '</td></tr>'
    + '<tr><th>graded, where we declined to say</th><td>' + n0(d.graded_where_we_declined) + '</td></tr>'
    + (d.readings_from_the_old_cohort
      ? '<tr><th>shown before the history was corrected</th><td>' + n0(d.readings_from_the_old_cohort) + '</td></tr>'
      : '')
    + '</table></div>'
    + (d.declined_note ? '<p class="sub" style="margin-top:10px">' + esc(d.declined_note) + '</p>' : '')
    + (d.old_cohort_note ? '<p class="sub" style="margin-top:10px">' + esc(d.old_cohort_note) + '</p>' : '')
    + '</div>';

  h += '<div class="panel" style="margin-top:18px"><h2>When it said 30%, did 30% happen?</h2>'
    + '<p class="sub">' + esc(d.how_to_read_it) + '</p>';
  if (d.why_empty) {
    h += '<p class="muted" style="margin-top:12px">' + esc(d.why_empty) + '</p>';
  } else {
    h += ['doubled', 'faded', 'rugged'].map((k) => bandsFor(d.calibration || [], k)).join('');
    h += '<p class="sub" style="margin-top:14px">A band with fewer than ' + n0(d.minimum_for_a_verdict)
      + ' readings gets no verdict. A handful of readings cannot tell you whether 30% means 30%, and'
      + ' pretending otherwise is the mistake this page exists to avoid.</p>';
  }
  h += '</div>';

  h += '<div class="panel" style="margin-top:18px"><h2>The newest graded readings</h2>'
    + '<p class="sub">Newest first. Each row is one moment we showed odds for one token, and what that'
    + ' token went on to do in the 24 hours after it.</p>';
  if (!(d.newest || []).length) {
    h += '<p class="muted">Nothing has been graded yet.</p>';
  } else {
    h += '<div class="tblwrap"><table class="sc-tbl"><thead><tr><th>token</th><th>at</th>'
      + '<th>we said</th><th>what happened</th><th>graded</th></tr></thead><tbody>';
    for (const r of d.newest) {
      const said = r.declined
        ? '<span class="muted">we declined — too little history</span>'
        : (r.we_said
          ? '<span style="color:var(--up)">' + r.we_said.doubled_pct + '%</span> doubled · '
            + '<span style="color:#c2410c">' + r.we_said.rugged_pct + '%</span> rugged'
            + '<br><span class="muted">from ' + n0(r.from_how_many) + ' past tokens</span>'
          : '<span class="muted">—</span>');
      h += '<tr><td class="mono">' + esc(String(r.token).slice(0, 6)) + '…' + esc(String(r.token).slice(-4)) + '</td>'
        + '<td>' + esc(r.age) + ' old</td>'
        + '<td>' + said + '</td>'
        + '<td>' + esc(r.what_happened) + '</td>'
        + '<td class="muted">' + esc(when(r.graded_at)) + '</td></tr>';
    }
    h += '</tbody></table></div>';
  }
  h += '</div>';

  el.innerHTML = h;
}
