/**
 * PG-6, the Launchpads page (apts-v2-rulings-R2b.md, OWNER_RULES 1.30, and the bug ruling of
 * 2026-09-30).
 *
 * THE BUG THIS FILE IS SHAPED BY: main.js calls render() every 0.5 s from its animation frame, and
 * the first version answered by rewriting the whole page with innerHTML. That destroyed the inputs
 * twice a second - typed text vanished, dropdowns snapped back, and a paste landed in an element
 * that no longer existed.
 *
 * So: the shell (filters, search box, secret field, buttons) is built ONCE and never rebuilt.
 * Handlers are attached once, by delegation. Only three regions are ever rewritten, and only when
 * something actually asks for it:
 *   - the table         -> a filter/sort change, a data reload
 *   - the detail        -> opening a row, a reload, the owner's own action completing
 *   - the progress text -> a timer, ONLY while a recompute is running, and it touches nothing else
 * Every scrap of interaction state - secret, typed name, typed note, filters, sort, search text,
 * which row is open - lives in module state and survives every reload of the data.
 *
 * Nothing is computed here (1.30.1); every value including each "unknown (reason)" arrives formatted
 * from the server. Addresses print IN FULL (1.3), so `short()` is deliberately not imported.
 */
import { esc } from '../util.js';
import { $ } from './common.js';
import { isUnlocked, ownerHeaders, onOwnerChange } from './owner.js';

// ---- state: everything the owner has done, kept across every data reload ----
const st = {
  data: null, err: null, loading: false,
  sortKey: 'tokens_created', sortDir: -1,
  fEff: '', fAuto: '', fDisagree: false,
  searchText: '', searchRow: null, searchMsg: '',
  open: null, detail: null, detailBusy: false,
  secret: '',                 // page memory only - never a cookie, never localStorage (3.3)
  formName: null, formNote: '',
  ownerMsg: '', jobs: null,
};
let mounted = false, progressTimer = null;

const SORTS = {
  factory: (r) => r.factory, owner_name: (r) => r.owner_name || '', how_found: (r) => r.how_found.text,
  tokens_created: (r) => r.tokens_created.value ?? -1, tokens_with_pool: (r) => r.tokens_with_pool.value ?? -1,
  sample_size: (r) => r.sample_size.value ?? -1, rug: (r) => r.rug.value ?? -1,
  not_rug: (r) => r.not_rug.value ?? -1, unknown_count: (r) => r.unknown_count.value ?? -1,
  rug_share: (r) => r.rug_share.value ?? -1, unknown_share: (r) => r.unknown_share.value ?? -1,
  automatic_status: (r) => r.automatic_status.text, owner_decision: (r) => r.owner_decision || '',
  effective_status: (r) => (r.effective_status.text ?? ''), last_census: (r) => r.last_census.text,
  disagree: (r) => (r.disagree ? 1 : 0),
};
const COLS = [
  ['factory', 'factory address'], ['owner_name', 'owner name'], ['how_found', 'how found'],
  ['tokens_created', 'tokens'], ['tokens_with_pool', 'with pool'], ['sample_size', 'sample'],
  ['rug', 'RUG'], ['not_rug', 'NOT_RUG'], ['unknown_count', 'UNKNOWN'],
  ['rug_share', 'rug share'], ['unknown_share', 'unknown share'],
  ['automatic_status', 'automatic'], ['owner_decision', 'owner'], ['effective_status', 'effective'],
  ['last_census', 'last checked'], ['disagree', 'disagree'],
];
const ARROW_DOWN = '▾';
const ARROW_UP = '▴';
const DOT = '·';
const DASH = '—';
const TIMES = '×';

const cell = (v) => (v && typeof v === 'object'
  ? (v.unknown ? '<span class="muted">' + esc(v.text) + '</span>' : esc(v.text))
  : (v === null || v === undefined || v === '' ? '<span class="muted">' + DASH + '</span>' : esc(String(v))));
const addrFull = (a, link) => '<a href="' + esc(link) + '" target="_blank" rel="noopener" class="mono">' + esc(a) + '</a>';

// ---- the shell, built exactly once -----------------------------------------
function mount() {
  const root = $('lp-root');
  if (!root) return false;
  root.innerHTML = ''
    + '<div class="lp-bar">'
    + '<button id="lp-refresh">Refresh</button>'
    + '<span id="lp-count" class="muted"></span>'
    + '<label>effective <select id="lp-eff"><option value="">all</option></select></label>'
    + '<label>automatic <select id="lp-auto"><option value="">all</option></select></label>'
    + '<label><input type="checkbox" id="lp-dis"> DISAGREE only</label>'
    + '<input id="lp-search" placeholder="search any factory address" size="46" autocomplete="off" spellcheck="false">'
    + '<button id="lp-go">search</button>'
    + '</div>'
    + '<p id="lp-progress" class="muted"></p>'
    + '<div id="lp-searchout"></div>'
    + '<div id="lp-table"></div>'
    + '<div id="lp-detailout"></div>';

  // handlers attached ONCE; nothing below is ever re-created
  $('lp-refresh').onclick = () => reload();
  $('lp-eff').onchange = (e) => { st.fEff = e.target.value; renderTable(); };
  $('lp-auto').onchange = (e) => { st.fAuto = e.target.value; renderTable(); };
  $('lp-dis').onchange = (e) => { st.fDisagree = e.target.checked; renderTable(); };
  const sb = $('lp-search');
  sb.oninput = (e) => { st.searchText = e.target.value; };            // remembered, never rebuilt
  sb.onkeydown = (e) => { if (e.key === 'Enter') doSearch(st.searchText.trim()); };
  $('lp-go').onclick = () => doSearch(st.searchText.trim());

  // delegated: survives every table and detail rewrite
  $('lp-table').addEventListener('click', (ev) => {
    const th = ev.target.closest('th[data-sort]');
    if (th) {
      const k = th.dataset.sort;
      if (st.sortKey === k) st.sortDir = -st.sortDir; else { st.sortKey = k; st.sortDir = -1; }
      renderTable();
      return;
    }
    const tr = ev.target.closest('tr[data-open]');
    if (tr && !ev.target.closest('a')) openDetail(tr.dataset.open);
  });
  const dout = $('lp-detailout');
  // the owner's typed values are captured as he types, so a detail rewrite can restore them
  dout.addEventListener('input', (ev) => {
    if (ev.target.id === 'lp-name') st.formName = ev.target.value;
    if (ev.target.id === 'lp-note') st.formNote = ev.target.value;
  });
  dout.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-act]');
    if (!b) return;
    const a = b.dataset.act;
    if (a === 'set_name') act(st.open, 'set_name', st.formName ?? '', st.formNote || null);
    else if (a === 'clear') act(st.open, 'clear', null, st.formNote || null);
    else act(st.open, 'set_decision', a, st.formNote || null);
  });
  return true;
}

function paintLockState() {
  /* ruling 3.0 section 1.4: the lock lives in ui/owner.js and there is no box on this page. */
}

// ---- data -------------------------------------------------------------------
async function reload() {
  st.loading = true; st.err = null;
  const c = $('lp-count');
  if (c) c.textContent = 'loading...';
  try {
    const r = await fetch('/api/launchpads');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    st.data = await r.json();
    fillFilterOptions();
  } catch (e) { st.err = e.message; }
  st.loading = false;
  renderTable();
  if (st.open) renderDetail();
  await loadJobs();
}

function fillFilterOptions() {
  if (!st.data) return;
  // rebuilt only when the option SET changes, and the current choice is preserved
  const pairs = [['lp-eff', 'effective_status', st.fEff], ['lp-auto', 'automatic_status', st.fAuto]];
  for (const [id, key, cur] of pairs) {
    const sel = $(id);
    if (!sel) continue;
    const vals = [...new Set(st.data.rows.map((r) => (r[key].text ?? '')).filter(Boolean))].sort();
    const want = ['', ...vals].join(' ');
    if (sel.dataset.opts === want) { sel.value = cur; continue; }
    sel.innerHTML = '<option value="">all</option>' + vals.map((v) => '<option>' + esc(v) + '</option>').join('');
    sel.dataset.opts = want;
    sel.value = cur;                                                  // the owner's choice survives
  }
  const d = $('lp-dis');
  if (d) d.checked = st.fDisagree;
}

async function loadJobs() {
  try { const r = await fetch('/api/launchpads/recompute'); st.jobs = (await r.json()).jobs || []; }
  catch { st.jobs = null; }
  renderProgress();
  const running = (st.jobs || []).some((j) => j.phase !== 'done' && j.phase !== 'failed');
  if (running && !progressTimer) {
    // the ONLY timer on this page, and it rewrites one text element (rule 2)
    progressTimer = setInterval(async () => {
      try { const r = await fetch('/api/launchpads/recompute'); st.jobs = (await r.json()).jobs || []; }
      catch { /* keep the last figures */ }
      renderProgress();
      if (!(st.jobs || []).some((j) => j.phase !== 'done' && j.phase !== 'failed')) {
        clearInterval(progressTimer); progressTimer = null;
      }
    }, 3000);
  }
  if (!running && progressTimer) { clearInterval(progressTimer); progressTimer = null; }
}

async function doSearch(a) {
  st.searchRow = null;
  st.searchMsg = a ? 'searching...' : '';
  renderSearch();
  if (!a) return;
  try {
    const r = await fetch('/api/launchpads/search?address=' + encodeURIComponent(a));
    const j = await r.json();
    if (j.error === 'not_an_address') st.searchMsg = 'that is not an address';
    else if (j.found === false) st.searchMsg = j.message;
    else { st.searchRow = j.row; st.searchMsg = ''; }
  } catch (e) { st.searchMsg = 'search failed: ' + e.message; }
  renderSearch();
}

async function openDetail(a) {
  st.open = a; st.detail = null; st.detailBusy = true;
  st.formName = null; st.formNote = '';                               // a different factory, a fresh form
  renderDetail();
  try { const r = await fetch('/api/launchpads/' + encodeURIComponent(a)); st.detail = await r.json(); }
  catch (e) { st.detail = { found: false, message: 'could not load: ' + e.message }; }
  st.detailBusy = false;
  renderDetail();
}

async function act(factory, action, value, note) {
  st.ownerMsg = 'sending...';
  renderDetail();
  try {
    const r = await fetch('/api/launchpads/decision', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ factory, action, value, note }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) st.ownerMsg = 'rejected: the owner secret is wrong or missing';
    else if (!r.ok) st.ownerMsg = 'rejected: ' + (j.error || r.status);
    else {
      st.ownerMsg = 'recorded. ' + (j.note || '');
      st.formNote = '';
      await reload();                                                 // his own action completed (rule 1)
      if (st.open) await openDetail(st.open);
      return;
    }
  } catch (e) { st.ownerMsg = 'failed: ' + e.message; }
  renderDetail();
}

// ---- the three regions ------------------------------------------------------
function rowsNow() {
  if (!st.data) return [];
  let rows = st.data.rows.slice();
  if (st.fEff) rows = rows.filter((r) => (r.effective_status.text ?? '') === st.fEff);
  if (st.fAuto) rows = rows.filter((r) => r.automatic_status.text === st.fAuto);
  if (st.fDisagree) rows = rows.filter((r) => r.disagree);
  const f = SORTS[st.sortKey] || SORTS.tokens_created;
  rows.sort((a, b) => {
    const x = f(a), y = f(b);
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * st.sortDir;
    return String(x).localeCompare(String(y)) * st.sortDir;
  });
  return rows;
}

function tableHtml(rows) {
  let h = '<table class="lp"><thead><tr>';
  for (const [k, label] of COLS) {
    const arrow = st.sortKey === k ? ' ' + (st.sortDir < 0 ? ARROW_DOWN : ARROW_UP) : '';
    h += '<th data-sort="' + k + '" class="' + (st.sortKey === k ? 'on' : '') + '">' + esc(label) + arrow + '</th>';
  }
  h += '</tr></thead><tbody>';
  for (const r of rows) {
    h += '<tr data-open="' + esc(r.factory) + '">'
      + '<td>' + addrFull(r.factory, r.explorer) + '</td><td>' + cell(r.owner_name) + '</td><td>' + cell(r.how_found) + '</td>'
      + '<td class="n">' + cell(r.tokens_created) + '</td><td class="n">' + cell(r.tokens_with_pool) + '</td><td class="n">' + cell(r.sample_size) + '</td>'
      + '<td class="n">' + cell(r.rug) + '</td><td class="n">' + cell(r.not_rug) + '</td><td class="n">' + cell(r.unknown_count) + '</td>'
      + '<td class="n">' + cell(r.rug_share) + '</td><td class="n">' + cell(r.unknown_share) + '</td>'
      + '<td>' + cell(r.automatic_status) + '</td><td>' + cell(r.owner_decision) + '</td><td>' + cell(r.effective_status) + '</td>'
      + '<td>' + cell(r.last_census) + '</td><td>' + (r.disagree ? '<b class="warn">DISAGREE</b>' : '') + '</td></tr>';
    if (r.insufficient_reason) {
      h += '<tr class="sub"><td colspan="16"><span class="muted">insufficient: ' + esc(r.insufficient_reason) + '</span></td></tr>';
    }
  }
  return h + '</tbody></table>';
}

function renderTable() {
  const el = $('lp-table');
  if (!el) return;
  if (st.err) { el.innerHTML = '<p class="warn">could not load the launchpads: ' + esc(st.err) + '</p>'; return; }
  if (!st.data) { el.innerHTML = '<p class="muted">loading the launchpad checks…</p>'; return; }
  const rows = rowsNow();
  const c = $('lp-count');
  if (c) c.textContent = st.data.default_list_rule + ' ' + DOT + ' showing ' + rows.length + ' of ' + st.data.rows.length;
  el.innerHTML = tableHtml(rows);
}

function renderSearch() {
  const el = $('lp-searchout');
  if (!el) return;
  let h = '';
  if (st.searchMsg) h += '<p class="muted">' + esc(st.searchMsg) + '</p>';
  if (st.searchRow) h += '<h4>search result</h4>' + tableHtml([st.searchRow]);
  el.innerHTML = h;
}

function renderProgress() {
  const el = $('lp-progress');
  if (!el) return;                                                    // rule 2: this text and nothing else
  const live = (st.jobs || []).filter((j) => j.phase !== 'done' && j.phase !== 'failed');
  el.textContent = live.length
    ? 'recompute: ' + live.map((j) => j.factory + ' ' + DASH + ' ' + j.progress_text).join(' ' + DOT + ' ')
    : '';
}

function renderDetail() {
  const el = $('lp-detailout');
  if (!el) return;
  if (!st.open) { el.innerHTML = ''; return; }
  if (st.detailBusy) { el.innerHTML = '<p class="muted">loading the factory...</p>'; return; }
  const d = st.detail;
  if (!d) { el.innerHTML = ''; return; }
  if (d.found === false) { el.innerHTML = '<p class="muted">' + esc(d.message) + '</p>'; return; }
  const r = d.row;
  let h = '<div class="lp-detail"><h3>' + addrFull(r.factory, r.explorer) + '</h3>';
  h += '<p>' + cell(r.owner_name) + ' ' + DOT + ' automatic ' + cell(r.automatic_status)
     + ' ' + DOT + ' owner ' + cell(r.owner_decision)
     + ' ' + DOT + ' effective ' + cell(r.effective_status)
     + ' ' + DOT + ' last checked ' + cell(r.last_census)
     + (r.disagree ? ' ' + DOT + ' <b class="warn">DISAGREE</b>' : '') + '</p>';
  if (Object.keys(r.unknown_reasons || {}).length) {
    const parts = Object.entries(r.unknown_reasons).map(([k, v]) => k + ' ' + TIMES + ' ' + v);
    h += '<p class="muted">unknown reasons: ' + esc(parts.join('; ')) + '</p>';
  }
  h += '<h4>Tokens sampled in the latest check</h4>';
  if (d.sample_note) h += '<p class="muted">' + esc(d.sample_note) + '</p>';
  if (!d.sampled.length) h += '<p class="muted">no sampled tokens were stored for this check</p>';
  else {
    h += '<table class="lp"><thead><tr><th>token</th><th>launch type</th><th>result</th><th>reason / evidence</th></tr></thead><tbody>';
    for (const s of d.sampled) {
      h += '<tr><td>' + addrFull(s.token, s.explorer) + ' <a href="' + esc(s.gmgn) + '" target="_blank" rel="noopener">gmgn</a></td>'
        + '<td>' + cell(s.launch_type) + '</td>'
        + '<td>' + (s.result === 'RUG' ? '<b class="warn">RUG</b>' : esc(s.result)) + '</td><td>';
      if (s.evidence) {
        const e = s.evidence;
        h += 'limb ' + esc(String(e.limb))
          + '<br>removal ' + (e.removal_tx ? '<a href="' + esc(e.removal_tx_link) + '" target="_blank" rel="noopener" class="mono">' + esc(e.removal_tx) + '</a>' : '<span class="muted">' + DASH + '</span>')
          + '<br>remover ' + (e.remover ? addrFull(e.remover, e.remover_explorer) : '<span class="muted">' + DASH + '</span>')
          + '<br>main pool <span class="mono">' + esc(String(e.main_pool)) + '</span> (' + esc(String(e.venue)) + ')'
          + '<br>reserve ' + (e.reserve_usd === null ? '<span class="muted">unknown</span>' : '$' + esc(Number(e.reserve_usd).toFixed(2)))
          + ' via ' + esc(String(e.reserve_source)) + ', read at block ' + esc(String(e.reserve_read_at_block))
          + '<br>last buy ' + (e.last_buy_usd === null ? '<span class="muted">unknown</span>' : '$' + esc(Number(e.last_buy_usd).toFixed(2)))
          + ' at block ' + esc(String(e.last_buy_block))
          + '<br>as_of_block ' + esc(String(e.as_of_block));
      } else {
        h += '<span class="muted">' + esc(String(s.reason ?? DASH)) + '</span>';
      }
      h += '</td></tr>';
    }
    h += '</tbody></table>';
  }
  h += '<h4>Status history</h4><table class="lp"><thead><tr><th>kind</th><th>when</th><th>what</th></tr></thead><tbody>';
  for (const e of d.history) {
    if (e.kind === 'census') {
      h += '<tr><td>daily check</td><td>' + esc(e.date) + '</td><td>' + esc(String(e.automatic_status))
        + ' ' + DASH + ' RUG ' + e.rug + ' / NOT_RUG ' + e.not_rug + ' / UNKNOWN ' + e.unknown
        + ', tokens ' + e.tokens_created + '</td></tr>';
    } else {
      h += '<tr><td>owner</td><td>' + esc(e.time ? new Date(e.time * 1000).toISOString() : DASH) + '</td><td>'
        + esc(String(e.action)) + ': ' + esc(String(e.new_value))
        + (e.previous_value !== null && e.previous_value !== undefined ? ' (was ' + esc(String(e.previous_value)) + ')' : '')
        + (e.note ? ' ' + DASH + ' ' + esc(e.note) : '') + '</td></tr>';
    }
  }
  h += '</tbody></table><h4>Owner</h4>';
  if (!isUnlocked()) {
    h += '<p class="muted">Enter the owner secret above to show the controls.</p>';
  } else {
    const nameVal = st.formName === null ? (r.owner_name || '') : st.formName;   // his typing wins
    h += '<div class="lp-owner">'
      + '<input id="lp-name" placeholder="name" autocomplete="off" value="' + esc(nameVal) + '">'
      + '<button data-act="set_name">set name</button> '
      + '<button data-act="OFFICIAL">OFFICIAL</button> <button data-act="SCAM">SCAM</button> '
      + '<button data-act="INFRASTRUCTURE">INFRASTRUCTURE</button> <button data-act="clear">clear decision</button><br>'
      + '<input id="lp-note" placeholder="note (optional)" autocomplete="off" value="' + esc(st.formNote || '') + '">'
      + '</div>';
  }
  if (st.ownerMsg) {
    h += '<p class="' + (/rejected|failed/.test(st.ownerMsg) ? 'warn' : 'muted') + '">' + esc(st.ownerMsg) + '</p>';
  }
  el.innerHTML = h + '</div>';
}

/**
 * main.js calls render() about twice a second. This must therefore be IDEMPOTENT: it mounts the
 * shell on the first call and does nothing at all on every call after it. That is what keeps the
 * owner's inputs alive.
 */
export function renderLaunchpads() {
  if (mounted) return;
  if (!mount()) return;
  mounted = true;
  paintLockState();
  renderTable();
  reload();
}

// the acceptance check drives the page through this handle
if (typeof window !== 'undefined') window.APTS_LP = { st, reload, renderTable, renderDetail, renderProgress };
