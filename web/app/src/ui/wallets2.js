/**
 * RULING 3.0 SECTION 5 — THE WALLETS PAGE.
 *
 * Ranked by what a wallet made trading tokens it did NOT launch. A wallet that creates a token and
 * sells its own supply into the buyers books that as profit, and a ranking on total profit puts
 * exactly those wallets at the top; the figure here has their own launches taken out, and both
 * numbers are shown, because the gap between them says a lot about a wallet.
 *
 * 5.3 IS THE RULE THIS PAGE IS MOST CAREFUL ABOUT: a missing value is a dash with its reason on
 * hover, never a blank and never a code. Every "we do not know" sentence here is the server's.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const n0 = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-US'));
const money = (v) => (v === null || v === undefined ? '—'
  : (v < 0 ? '-$' : '$') + Math.abs(Math.round(v)).toLocaleString('en-US'));
const short = (a) => (typeof a === 'string' && a.length > 12 ? a.slice(0, 6) + '…' + a.slice(-4) : (a || '—'));
const gmgn = (a) => 'https://gmgn.ai/robinhood/token/' + encodeURIComponent(a);
const ago = (ts) => {
  if (!ts) return '—';
  const s = Math.max(0, Math.floor(Date.now() / 1000 - Number(ts)));
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  return Math.floor(s / 86400) + ' d ago';
};
const hold = (s) => {
  if (s === null || s === undefined) return '—';
  if (s < 3600) return Math.round(s / 60) + ' min';
  if (s < 86400) return (s / 3600).toFixed(1) + ' h';
  return (s / 86400).toFixed(1) + ' d';
};
/** 5.3 — a value, or a dash carrying its reason */
const val = (v, fmt) => {
  if (v === null || v === undefined) return '<span class="muted">—</span>';
  if (v.unknown) return '<span class="muted" title="' + esc(v.why || 'not known') + '">—</span>';
  return esc(fmt ? fmt(v.value) : String(v.value));
};

let DATA = null, loading = false, mounted = false;
const flt = { hideInactive: false, hideBots: false, hideDevLinked: false };

async function load() {
  if (loading) return;
  loading = true;
  try {
    const q = new URLSearchParams({ limit: '100' });
    if (flt.hideInactive) q.set('hide_inactive', '1');
    if (flt.hideBots) q.set('hide_bots', '1');
    if (flt.hideDevLinked) q.set('hide_dev_linked', '1');
    const r = await fetch('/api/wallets2?' + q.toString());
    DATA = r.ok ? await r.json() : { error: `the wallets endpoint answered ${r.status}` };
  } catch { DATA = { error: 'the wallets endpoint could not be reached' }; }
  finally { loading = false; paint(); }
}

/* the shell is built once: the filter checkboxes must not be replaced under the reader's cursor */
function mount(el) {
  el.innerHTML = '<h1 class="h1">Wallets</h1><p class="lead" id="wa2-lead"></p>'
    + '<div class="panel" style="margin-top:18px"><div class="lp-bar">'
    + '<label><input type="checkbox" id="wa2-inactive"> hide wallets quiet for 7 days</label>'
    + '<label><input type="checkbox" id="wa2-bots"> hide bot contracts</label>'
    + '<label><input type="checkbox" id="wa2-dev"> hide dev-linked</label>'
    + '<span id="wa2-count" class="muted"></span>'
    + '</div><div id="wa2-table"></div><div id="wa2-notes"></div></div>';
  const bind = (id, key) => {
    const c = document.getElementById(id);
    c.onchange = () => { flt[key] = c.checked; DATA = null; paint(); };
  };
  bind('wa2-inactive', 'hideInactive'); bind('wa2-bots', 'hideBots'); bind('wa2-dev', 'hideDevLinked');
  mounted = true;
}

function paint() {
  const lead = document.getElementById('wa2-lead');
  const tbl = document.getElementById('wa2-table');
  const notes = document.getElementById('wa2-notes');
  const cnt = document.getElementById('wa2-count');
  if (!tbl) return;
  if (DATA === null) { tbl.innerHTML = '<p class="muted">reading the ranking…</p>'; load(); return; }
  const d = DATA;
  if (d.error) { tbl.innerHTML = '<p class="warn">' + esc(d.error) + '</p>'; return; }
  if (lead) lead.textContent = d.what_this_is || '';

  if (d.why_empty) {
    tbl.innerHTML = '<p class="muted">' + esc(d.why_empty) + '</p>';
    if (notes) notes.innerHTML = '';
    return;
  }
  if (cnt) cnt.textContent = (d.shown || 0) + ' shown';

  let h = '<div class="tblwrap"><table class="sc-tbl"><thead><tr>'
    + '<th>wallet</th><th>type</th><th class="r">made on others’ tokens</th>'
    + '<th class="r">win rate</th><th class="r">tokens</th><th class="r">average hold</th>'
    + '<th>last active</th><th class="r">good score</th><th>links</th>'
    + '</tr></thead><tbody>';
  for (const r of d.rows || []) {
    h += '<tr>'
      + '<td><span class="mono">' + esc(short(r.wallet)) + '</span>'
      + '<button type="button" class="copybtn" data-copy="' + esc(r.wallet) + '">copy</button></td>'
      + '<td title="' + esc(r.type_why || '') + '">' + esc(r.type) + '</td>'
      + '<td class="r"><b style="color:var(--' + (r.profit_usd >= 0 ? 'up' : 'down') + ')">'
        + money(r.profit_usd) + '</b>'
        + (r.own_launch_note ? '<br><span class="muted" title="' + esc(r.own_launch_note) + '">'
          + money(r.total_profit_usd) + ' with its own launches</span>' : '') + '</td>'
      + '<td class="r">' + val(r.win_rate, (v) => v + '%') + '</td>'
      + '<td class="r">' + val(r.tokens_traded, n0) + '</td>'
      + '<td class="r">' + val(r.avg_hold_seconds, hold) + '</td>'
      + '<td class="muted"' + (r.last_active_note ? ' title="' + esc(r.last_active_note) + '"' : '')
        + '>' + esc(ago(r.last_active_ts)) + '</td>'
      + '<td class="r">' + val(r.good_score, n0) + '</td>'
      + '<td><a class="lk" href="' + esc(gmgn(r.wallet)) + '" target="_blank" rel="noopener">gmgn</a></td>'
      + '</tr>';
  }
  tbl.innerHTML = h + '</tbody></table></div>';

  if (notes) {
    notes.innerHTML = [d.dropped_note, d.coverage_note, d.bot_note]
      .filter(Boolean).map((x) => '<p class="sub" style="margin-top:10px">' + esc(x) + '</p>').join('')
      + (d.built_at ? '<p class="sub">The ranking is one pass over '
        + n0(d.positions_read) + ' positions, last built ' + esc(String(d.built_at).slice(0, 16).replace('T', ' ')) + '.</p>' : '');
  }
}

export function renderWallets2() {
  const el = document.getElementById('p-wallets');
  if (!el) return;
  if (!mounted) mount(el);
  paint();
}
