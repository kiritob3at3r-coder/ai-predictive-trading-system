/**
 * PG-1 (/#/wallets) and PG-2 (/#/wallet/<address>) — R4 Section 4.
 *
 * Shaped by rule 1.31.1(c) and the bug behind it: main.js calls render() about twice a second, so a
 * page that answers by rewriting itself destroys the owner's inputs twice a second. The shell is
 * built ONCE, handlers are delegated, and only the list, the open wallet and the status line are
 * ever rewritten. The secret, the typed note, the sort, the filter and which wallet is open all live
 * in module state and survive every reload.
 *
 * Nothing is computed here (1.30.1): every value including each "unknown (reason)" arrives formatted
 * from the server, and addresses print IN FULL (1.3).
 */
import { esc } from '../util.js';
import { $ } from './common.js';
import { isUnlocked, ownerHeaders, onOwnerChange } from './owner.js';

const st = {
  data: null, err: null,
  open: null, detail: null, detailErr: null, detailFilter: 'all',
  sortKey: 'score', sortDir: -1,
  secret: '', note: {}, msg: '', busy: false,
};
let mounted = false;

const DASH = '—';
const val = (v) => (v && typeof v === 'object'
  ? (v.unknown ? '<span class="muted">' + esc(v.text) + '</span>' : esc(String(v.text)))
  : (v === null || v === undefined || v === '' ? '<span class="muted">' + DASH + '</span>' : esc(String(v))));
const link = (href, text, cls) => '<a href="' + esc(href) + '" target="_blank" rel="noopener" class="lk ' + (cls || '') + '">' + esc(text) + '</a>';

function mount() {
  const root = $('wa-root');
  if (!root) return false;
  root.innerHTML = ''
    + '<div class="lp-bar">'
    + '<button id="wa-refresh">Refresh</button>'
    + '<span id="wa-count" class="muted"></span>'
    + '<input id="wa-search" placeholder="open any wallet address in full" size="46" autocomplete="off" spellcheck="false">'
    + '<button id="wa-go">open</button>'
    + '</div>'
    + '<p id="wa-msg" class="muted"></p>'
    + '<div id="wa-list"></div>'
    + '<div id="wa-detail"></div>';

  $('wa-refresh').onclick = () => reload();
  const sb = $('wa-search');
  sb.oninput = (e) => { st.searchText = e.target.value; };
  sb.onkeydown = (e) => { if (e.key === 'Enter') openWallet((st.searchText || '').trim().toLowerCase()); };
  $('wa-go').onclick = () => openWallet((st.searchText || '').trim().toLowerCase());

  $('wa-list').addEventListener('click', (ev) => {
    if (ev.target.closest('a')) return;
    const th = ev.target.closest('th[data-sort]');
    if (th) {
      const k = th.dataset.sort;
      if (st.sortKey === k) st.sortDir = -st.sortDir; else { st.sortKey = k; st.sortDir = -1; }
      renderList(); return;
    }
    const tr = ev.target.closest('tr[data-wallet]');
    if (tr) openWallet(tr.dataset.wallet);
  });
  const d = $('wa-detail');
  d.addEventListener('input', (ev) => {
    const n = ev.target.closest('input[data-note]');
    if (n) st.note[n.dataset.note] = n.value;
  });
  d.addEventListener('click', (ev) => {
    if (ev.target.closest('a')) return;
    const b = ev.target.closest('button[data-verdict]');
    if (b) { send(b.dataset.address, b.dataset.label, b.dataset.verdict, b.dataset.position || null); return; }
    const f = ev.target.closest('button[data-filter]');
    if (f) { st.detailFilter = f.dataset.filter; openWallet(st.open); }
  });
  return true;
}

function paintLock() {
}
function paintMsg() {
  const el = $('wa-msg'); if (!el) return;
  el.textContent = st.msg || '';
  el.className = /rejected|failed|could not/.test(st.msg) ? 'warn' : 'muted';
}

async function reload() {
  const c = $('wa-count'); if (c) c.textContent = 'loading...';
  st.err = null;
  try {
    const r = await fetch('/api/wallets?limit=100');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    st.data = await r.json();
  } catch (e) { st.err = e.message; }
  renderList();
}

async function openWallet(addr) {
  if (!addr || !/^0x[0-9a-f]{40}$/.test(addr)) { st.msg = 'that is not a wallet address'; paintMsg(); return; }
  st.open = addr; st.detail = null; st.detailErr = null;
  renderDetail();
  try {
    const r = await fetch('/api/wallets/' + encodeURIComponent(addr) + '?filter=' + encodeURIComponent(st.detailFilter));
    st.detail = await r.json();
  } catch (e) { st.detailErr = e.message; }
  renderDetail();
}

async function send(address, label, verdict, position) {
  if (st.busy) return;
  st.busy = true; st.msg = 'sending...'; paintMsg();
  const key = position ? address + ':' + position : address;
  try {
    const r = await fetch('/api/wallets/verdict', { method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ address, label_judged: label, verdict, position, note: st.note[key] || null }) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) st.msg = 'rejected: the owner secret is wrong or missing';
    else if (!r.ok) st.msg = 'rejected: ' + (j.error || r.status);
    else {
      st.msg = 'recorded: ' + verdict + ' on ' + label + (position ? ' for its position in ' + position : '')
        + ' (verdict ' + j.total_verdicts + ' in the append-only file)';
      st.note[key] = '';
      st.busy = false; paintMsg(); await openWallet(address); return;
    }
  } catch (e) { st.msg = 'failed: ' + e.message; }
  st.busy = false; paintMsg(); renderDetail();
}

const COLS = [['rank', '#'], ['score', 'score'], ['entry_room', 'entry room'], ['exit_multiple', 'exit mult'],
  ['top_exit_multiple', 'top exit'], ['stake', 'stake'], ['profit_per_position', 'profit/pos'],
  ['total_profit', 'total profit'], ['profit_per_dollar', 'per $1'], ['repeat', 'repeat'],
  ['winner_positions', 'WINNER pos'], ['scam_share', 'scam share'], ['cluster_size', 'cluster'],
  ['tokens_counted', 'tokens']];

function renderList() {
  const el = $('wa-list'); if (!el) return;
  const c = $('wa-count');
  if (st.err) { el.innerHTML = '<p class="warn">could not load: ' + esc(st.err) + '</p>'; return; }
  if (!st.data) { el.innerHTML = '<p class="muted">loading...</p>'; return; }
  const t = st.data.totals;
  if (c) c.textContent = `${st.data.rows.length} shown · ${t.good.toLocaleString('en-US')} GOOD · `
    + `${t.scammer.toLocaleString('en-US')} SCAMMER · ${t.sniper.toLocaleString('en-US')} SNIPER · `
    + `${t.normal.toLocaleString('en-US')} NORMAL of ${t.wallets.toLocaleString('en-US')} wallets`;

  const rows = st.data.rows.slice().sort((a, b) => {
    const get = (r) => {
      if (st.sortKey === 'rank') return r.rank;
      const direct = r[st.sortKey];
      if (direct && typeof direct === 'object') return direct.value ?? -Infinity;
      const comp = r.components[st.sortKey];
      if (comp && typeof comp === 'object') return comp.value ?? -Infinity;
      return -Infinity;
    };
    return (get(a) - get(b)) * st.sortDir;
  });

  el.innerHTML = '<p class="muted">The top 100 wallets by score, as of ' + val(st.data.as_of)
    + '. Every column sorts; click a row for the wallet. The eight components are the raw values, with their percentiles on the wallet page.</p>'
    + '<table class="sc-tbl"><tr>' + COLS.map(([k, lab]) =>
      '<th data-sort="' + k + '"' + (st.sortKey === k ? ' class="on"' : '') + '>' + esc(lab)
      + (st.sortKey === k ? (st.sortDir < 0 ? ' ▾' : ' ▴') : '') + '</th>').join('')
    + '<th>labels</th><th>address</th><th>links</th></tr>'
    + rows.map((r) => '<tr data-wallet="' + esc(r.wallet) + '">'
      + '<td>' + r.rank + '</td><td>' + val(r.score) + '</td>'
      + ['entry_room', 'exit_multiple', 'top_exit_multiple', 'stake', 'profit_per_position', 'total_profit', 'profit_per_dollar', 'repeat']
        .map((k) => '<td>' + val(r.components[k]) + '</td>').join('')
      + '<td>' + val(r.winner_positions) + '</td><td>' + val(r.scam_share) + '</td>'
      + '<td>' + val(r.cluster_size) + '</td><td>' + val(r.tokens_counted) + '</td>'
      + '<td>' + esc((r.labels || []).join(', ')) + '</td>'
      + '<td class="mono">' + esc(r.wallet) + '</td>'
      + '<td>' + link(r.gmgn, 'gmgn') + ' ' + link(r.explorer, 'explorer') + '</td></tr>').join('')
    + '</table>';
}

function verdictBox(address, label, position) {
  const key = position ? address + ':' + position : address;
  /* ruling 3.0 section 1.4: a locked reader is shown nothing at all here, not an invitation. */
  if (!isUnlocked()) return '';
  return '<div class="lp-owner">'
    + '<input data-note="' + esc(key) + '" placeholder="note (optional)" autocomplete="off" value="' + esc(st.note[key] || '') + '"> '
    + '<button data-verdict="correct" data-address="' + esc(address) + '" data-label="' + esc(label) + '"'
    + (position ? ' data-position="' + esc(position) + '"' : '') + '>correct</button> '
    + '<button data-verdict="wrong" data-address="' + esc(address) + '" data-label="' + esc(label) + '"'
    + (position ? ' data-position="' + esc(position) + '"' : '') + '>wrong</button>'
    + '</div>';
}

function renderDetail() {
  const el = $('wa-detail'); if (!el) return;
  if (!st.open) { el.innerHTML = ''; return; }
  if (st.detailErr) { el.innerHTML = '<p class="warn">could not load the wallet: ' + esc(st.detailErr) + '</p>'; return; }
  if (!st.detail) { el.innerHTML = '<p class="muted">loading ' + esc(st.open) + '...</p>'; return; }
  const d = st.detail;
  if (d.error) { el.innerHTML = '<p class="warn">' + esc(d.error) + '</p>'; return; }
  if (d.found === false) {
    el.innerHTML = '<div class="sc-ev"><h3>' + esc(d.wallet) + '</h3><p class="warn">' + esc(d.message) + '</p>'
      + '<p>' + link(d.gmgn, 'gmgn') + ' ' + link(d.explorer, 'explorer') + '</p></div>';
    return;
  }
  const h = d.header;
  let out = '<div class="sc-ev"><h3>Wallet <span class="mono">' + esc(d.wallet) + '</span></h3>'
    + '<p>' + link(d.gmgn, 'gmgn') + ' &middot; ' + link(d.explorer, 'explorer') + '</p>'
    + '<p><b>score ' + val(h.score) + '</b> from ' + val(h.score_components_used) + ' components'
    + (h.score_reason ? ' <span class="muted">(' + esc(h.score_reason) + ')</span>' : '') + '</p>'
    + '<table class="sc-kv"><tr><td class="muted">component</td><td class="muted">raw</td><td class="muted">percentile among GOOD wallets</td></tr>'
    + h.components.map((c) => '<tr><td>' + esc(c.label) + '</td><td>' + val(c.raw) + '</td><td>' + val(c.percentile) + '</td></tr>').join('')
    + '</table>';

  out += '<h4>labels</h4>';
  if (!h.labels.length) out += '<p class="muted">no wallet label</p>';
  for (const l of h.labels) {
    out += '<p><b>' + esc(l.label) + '</b>' + (l.rule_id ? ' <span class="muted">(' + esc(l.rule_id) + ')</span>' : '')
      + (l.as_of_block ? ' <span class="muted">as of block ' + esc(String(l.as_of_block)) + '</span>' : '') + '</p>';
    if (l.label === 'SCAMMER' && h.scammer_limbs.length) {
      out += '<ul>' + h.scammer_limbs.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>';
    }
    out += verdictBox(d.wallet, l.label, null);
  }
  if (h.good_reasons_against.length) {
    out += '<h4>why it is not GOOD</h4><ul>' + h.good_reasons_against.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>';
  }
  out += '<h4>how much each measure tells us</h4><table class="sc-kv">'
    + '<tr><td class="muted">profit percentile among all wallets</td><td>' + val(h.information.profit_percentile) + '</td></tr>'
    + '<tr><td class="muted">largest share of one token\'s winnings</td><td>' + val(h.information.profit_share_max) + '</td></tr>'
    + '<tr><td class="muted">median share</td><td>' + val(h.information.profit_share_median) + '</td></tr>'
    + '<tr><td class="muted">tokens where it took a top-3 share</td><td>' + val(h.information.top3_count) + '</td></tr>'
    + '<tr><td class="muted">INSIDER</td><td><span class="muted">' + esc(h.information.insider_flag) + '</span></td></tr>'
    + '</table>';
  out += '<h4>funding and cluster</h4><table class="sc-kv">'
    + '<tr><td class="muted">funding sources</td><td>' + (h.funding_sources.length
      ? h.funding_sources.map((f) => link(f.explorer, f.address, 'mono')).join(' ') : '<span class="muted">none found</span>') + '</td></tr>'
    + '<tr><td class="muted">cluster checked for a scam deployer</td><td>' + (h.cluster_checked ? 'yes' : '<span class="muted">not applicable (no non-hub funding source, or not a GOOD candidate)</span>') + '</td></tr>'
    + '<tr><td class="muted">cluster contains a scam-token deployer</td><td>' + (h.cluster_tainted ? '<b class="warn">yes</b>' : 'no') + '</td></tr>'
    + '<tr><td class="muted">scam share</td><td>' + val(h.scam_share) + '</td></tr>'
    + '<tr><td class="muted">sniper share of first buys</td><td>' + val(h.sniper_share) + '</td></tr>'
    + '<tr><td class="muted">tokens traded / counted / partial</td><td>' + val(h.tokens_traded) + ' / ' + val(h.tokens_counted) + ' / ' + val(h.tokens_partial) + '</td></tr>'
    + '</table>';
  if (h.no_positions) out += '<p class="warn">This wallet holds no position: it is listed for launching a scam token, not for trading.</p>';

  out += '<h4>token history</h4>'
    + '<div class="lp-bar">'
    + ['all', 'winner', 'scam'].map((f) => '<button data-filter="' + f + '"' + (d.filter === f ? ' aria-current="true"' : '') + '>'
      + (f === 'all' ? 'all' : f === 'winner' ? 'only WINNER tokens' : 'only SCAM tokens') + '</button>').join(' ')
    + '<span class="muted">' + d.position_count_shown + ' shown</span></div>';
  if (!d.positions.length) out += '<p class="muted">no position matches this filter</p>';
  for (const p of d.positions) {
    out += '<div class="sc-ev"><h4>' + esc(p.symbol || '?') + ' <span class="muted">' + esc(p.name || '') + '</span></h4>'
      + '<p class="mono">' + esc(p.token) + ' &middot; ' + link(p.gmgn, 'gmgn') + ' ' + link(p.explorer, 'explorer')
      + ' <a class="lk" href="' + esc(p.token_page) + '">token page</a></p>'
      + '<table class="sc-kv">'
      + '<tr><td class="muted">token labels</td><td>' + esc((p.token_labels || []).join(', ') || '—')
        + ((p.scam_types || []).length ? ' <span class="warn">' + esc(p.scam_types.join(', ')) + '</span>' : '') + '</td></tr>'
      + '<tr><td class="muted">band / WINNER / launch type</td><td>' + esc(p.band || '—') + ' / ' + (p.winner ? 'WINNER' : 'not a winner')
        + ' (percentile ' + val(p.winner_percentile) + ') / ' + esc(p.launch_type || '—') + '</td></tr>'
      + '<tr><td class="muted">entry market cap / time</td><td>' + val(p.entry_mcap) + ' at ' + val(p.entry_time) + '</td></tr>'
      + '<tr><td class="muted">weighted entry / weighted exit / top exit</td><td>' + val(p.weighted_entry_mcap) + ' / ' + val(p.weighted_exit_mcap) + ' / ' + val(p.top_exit_mcap) + '</td></tr>'
      + '<tr><td class="muted">invested / received / still held</td><td>' + val(p.invested_usd) + ' / ' + val(p.received_usd) + ' / ' + val(p.remaining_value_usd) + '</td></tr>'
      + (p.remaining_value_note ? '<tr><td class="muted">on the held value</td><td><span class="muted">' + esc(p.remaining_value_note) + '</span></td></tr>' : '')
      + '<tr><td class="muted">priced at block / trade age</td><td>' + val(p.priced_at_block) + ' / ' + val(p.price_age) + '</td></tr>'
      + '<tr><td class="muted">profit / per $1</td><td><b>' + val(p.profit_usd) + '</b> / ' + val(p.profit_per_dollar) + '</td></tr>'
      + '<tr><td class="muted">buys / sells</td><td>' + val(p.buys) + ' / ' + val(p.sells) + '</td></tr>'
      + '<tr><td class="muted">counted toward the score</td><td>' + (p.counted_toward_score ? 'yes'
        : '<span class="muted">no — ' + esc(p.not_counted_reason || 'reason not recorded') + '</span>') + '</td></tr>'
      + '<tr><td class="muted">good-wallet signal on this token</td><td>' + val(p.good_wallet_signal) + '</td></tr>'
      + '</table>';
    if (p.exits && p.exits.length) {
      out += '<table class="sc-tbl"><tr><th>sell block</th><th>time</th><th>USD</th><th>market cap</th><th>share of position</th><th>tx</th></tr>'
        + p.exits.map((e) => '<tr><td>' + esc(String(e.block)) + '</td><td>' + val(e.time) + '</td><td>' + val(e.usd)
          + '</td><td>' + val(e.mcap) + '</td><td>' + val(e.share_of_position) + '</td><td>'
          + (e.tx_link ? link(e.tx_link, 'tx') : '<span class="muted">—</span>') + '</td></tr>').join('')
        + '</table>';
    }
    out += verdictBox(d.wallet, 'position', p.token) + '</div>';
  }
  out += '</div>';
  el.innerHTML = out;
}

/** idempotent: main.js calls render() about twice a second */
export function renderWallets() {
  if (mounted) return;
  if (!mount()) return;
  mounted = true;
  paintLock(); renderList();
  reload();
  // a deep link /#/wallet/<address> opens that wallet directly
  const m = location.hash.match(/^#\/wallet\/(0x[0-9a-fA-F]{40})/);
  if (m) openWallet(m[1].toLowerCase());
}

if (typeof window !== 'undefined') window.APTS_WA = { st, reload, openWallet, renderList, renderDetail };
