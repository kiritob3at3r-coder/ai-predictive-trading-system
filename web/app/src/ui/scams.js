/**
 * PG-5, the Scams page (R3 ruling Section 7).
 *
 * Shaped by rule 1.31.1(c) and the bug that produced it: main.js calls render() about twice a
 * second, so a page that answers by rewriting itself destroys the owner's inputs twice a second —
 * typed notes vanish and the secret field empties mid-sentence. So the shell is built ONCE, handlers
 * are attached once by delegation, and only three regions are ever rewritten:
 *   - the list        -> a filter/order change, a reload
 *   - the open row    -> opening it, a verdict completing
 *   - the status line -> an owner action
 * Every scrap of interaction state (secret, typed note, which view, which row is open, filters)
 * lives in module state and survives every data reload.
 *
 * Nothing is computed here (1.30.1): each value including every "unknown (reason)" arrives formatted
 * from the server. Addresses print IN FULL (1.3), so no shortening helper is imported.
 */
import { esc } from '../util.js';
import { $ } from './common.js';
import { isUnlocked, ownerHeaders, onOwnerChange } from './owner.js';

const st = {
  view: 'latest',                  // 'latest' | 'sample'
  data: null, sample: null, err: null, sampleErr: null,
  order: 'launch', fType: '',
  open: null,                      // the token whose evidence is expanded
  note: {},                        // token -> the note the owner is typing (kept per token)
  secret: '',                      // page memory only — never a cookie, never localStorage
  msg: '', busy: false,
  seedInput: '',
};
let mounted = false;

const DASH = '—';
const val = (v) => (v && typeof v === 'object'
  ? (v.unknown ? '<span class="muted">' + esc(v.text) + '</span>'
    : v.link ? '<a href="' + esc(v.link) + '" target="_blank" rel="noopener" class="mono lk">' + esc(v.text) + '</a>'
      : v.links ? v.links.map((x) => '<a href="' + esc(x.link) + '" target="_blank" rel="noopener" class="mono lk">' + esc(x.text) + '</a>').join(' ')
        : esc(String(v.text)))
  : (v === null || v === undefined || v === '' ? '<span class="muted">' + DASH + '</span>' : esc(String(v))));

// ---- the shell, built exactly once -----------------------------------------
function mount() {
  const root = $('sc-root');
  if (!root) return false;
  root.innerHTML = ''
    + '<div class="lp-bar">'
    + '<button id="sc-tab-latest">Latest SCAM tokens</button>'
    + '<button id="sc-tab-sample" class="owner-only">Review sample</button>'
    + '<button id="sc-refresh">Refresh</button>'
    + '<span id="sc-count" class="muted"></span>'
    + '<label>scam type <select id="sc-type"><option value="">all</option></select></label>'
    + '<label>order <select id="sc-order">'
    + '<option value="launch">most recently launched</option>'
    + '<option value="labelled">most recently labelled</option>'
    + '</select></label>'
    + '<span class="owner-only"><input id="sc-seed" placeholder="sample seed" size="12" autocomplete="off"> '
      + '<button id="sc-seed-go">load that seed</button></span>'
    + '</div>'
    + '<p id="sc-msg" class="muted"></p>'
    + '<div id="sc-list"></div>';

  $('sc-tab-latest').onclick = () => { st.view = 'latest'; paintTabs(); renderList(); };
  $('sc-tab-sample').onclick = () => { st.view = 'sample'; paintTabs(); renderList(); if (!st.sample) loadSample(); };
  $('sc-refresh').onclick = () => { if (st.view === 'latest') reload(); else loadSample(st.sample ? st.sample.seed : null); };
  $('sc-type').onchange = (e) => { st.fType = e.target.value; reload(); };
  $('sc-order').onchange = (e) => { st.order = e.target.value; reload(); };
  const sd = $('sc-seed');
  sd.oninput = (e) => { st.seedInput = e.target.value; };            // remembered, never rebuilt
  sd.onkeydown = (e) => { if (e.key === 'Enter') { st.view = 'sample'; paintTabs(); loadSample(st.seedInput.trim()); } };
  $('sc-seed-go').onclick = () => { st.view = 'sample'; paintTabs(); loadSample(st.seedInput.trim()); };

  // delegated: survives every list rewrite, so no handler is ever lost
  const list = $('sc-list');
  list.addEventListener('input', (ev) => {
    const n = ev.target.closest('input[data-note]');
    if (n) st.note[n.dataset.note] = n.value;                        // captured as he types
  });
  list.addEventListener('click', (ev) => {
    if (ev.target.closest('a')) return;                              // links behave normally
    const b = ev.target.closest('button[data-verdict]');
    if (b) { send(b.dataset.token, b.dataset.label, b.dataset.verdict); return; }
    const r = ev.target.closest('[data-openrow]');
    if (r) { st.open = st.open === r.dataset.openrow ? null : r.dataset.openrow; renderList(); }
  });
  return true;
}

function paintTabs() {
  const a = $('sc-tab-latest'), b = $('sc-tab-sample');
  if (a) a.setAttribute('aria-current', st.view === 'latest' ? 'true' : 'false');
  if (b) b.setAttribute('aria-current', st.view === 'sample' ? 'true' : 'false');
}
/* ruling 3.0 section 1.4: the lock lives in ui/owner.js; this page has no box to paint. */
function paintLockState() {}
function paintMsg() {
  const el = $('sc-msg');
  if (!el) return;
  el.textContent = st.msg || '';
  el.className = /rejected|failed|could not/.test(st.msg) ? 'warn' : 'muted';
}

// ---- data -------------------------------------------------------------------
async function reload() {
  const c = $('sc-count');
  if (c) c.textContent = 'loading...';
  st.err = null;
  try {
    const q = new URLSearchParams({ limit: '100', order: st.order });
    if (st.fType) q.set('type', st.fType);
    const r = await fetch('/api/scams?' + q.toString());
    if (!r.ok) throw new Error('HTTP ' + r.status);
    st.data = await r.json();
    fillTypeOptions();
  } catch (e) { st.err = e.message; }
  renderList();
}

async function loadSample(seed) {
  st.sampleErr = null;
  const c = $('sc-count');
  if (c) c.textContent = 'loading sample...';
  try {
    const q = seed ? '?seed=' + encodeURIComponent(seed) : '';
    const r = await fetch('/api/scams/sample' + q);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    st.sample = await r.json();
  } catch (e) { st.sampleErr = e.message; }
  renderList();
}

function fillTypeOptions() {
  const sel = $('sc-type');
  if (!sel || !st.data) return;
  const vals = Object.keys(st.data.counts_by_type || {});
  const want = ['', ...vals].join(' ');
  if (sel.dataset.opts === want) { sel.value = st.fType; return; }
  sel.innerHTML = '<option value="">all</option>'
    + vals.map((v) => '<option value="' + esc(v) + '">' + esc(v) + ' (' + st.data.counts_by_type[v].toLocaleString('en-US') + ')</option>').join('');
  sel.dataset.opts = want;
  sel.value = st.fType;                                              // the owner's choice survives
}

async function send(token, label, verdict) {
  if (st.busy) return;
  st.busy = true;
  st.msg = 'sending...';
  paintMsg();
  try {
    const r = await fetch('/api/scams/verdict', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ token, label_judged: label, verdict,
        note: st.note[token] || null,
        sample_seed: st.view === 'sample' && st.sample ? st.sample.seed : null }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) st.msg = 'rejected: the owner secret is wrong or missing';
    else if (!r.ok) st.msg = 'rejected: ' + (j.error || r.status);
    else {
      st.msg = 'recorded: ' + verdict + ' on ' + label + ' for ' + token + ' (verdict ' + j.total_verdicts + ' in the append-only file)';
      st.note[token] = '';
      // his own action completing is one of the three things allowed to rewrite a region
      if (st.view === 'latest') await reload(); else await loadSample(st.sample ? st.sample.seed : null);
      st.busy = false; paintMsg();
      return;
    }
  } catch (e) { st.msg = 'failed: ' + e.message; }
  st.busy = false;
  paintMsg();
  renderList();
}

// ---- rendering --------------------------------------------------------------
function verdictBox(row, label, seedNote) {
  const given = ((st.view === 'sample' ? st.sample : st.data) || {}).verdicts || {};
  const prev = (given[row.token] || {})[label] || null;
  let h = '<div class="lp-owner">';
  if (prev) {
    h += '<p class="muted">owner already judged this ' + esc(label) + ' <b>' + esc(prev.verdict) + '</b>'
      + (prev.time_text ? ' at ' + esc(prev.time_text) : '')
      + (prev.note ? ' — note: ' + esc(prev.note) : '')
      + '. A new verdict is APPENDED; the earlier one is kept.</p>';
  }
  if (!isUnlocked()) {
    h += '<p class="muted">enter the owner secret above to record a verdict</p></div>';
    return h;
  }
  h += '<input data-note="' + esc(row.token) + '" placeholder="note (optional)" autocomplete="off" value="'
    + esc(st.note[row.token] || '') + '"> '
    + '<button data-verdict="correct" data-token="' + esc(row.token) + '" data-label="' + esc(label) + '">correct</button> '
    + '<button data-verdict="wrong" data-token="' + esc(row.token) + '" data-label="' + esc(label) + '">wrong</button>';
  if (seedNote) h += ' <span class="muted">' + esc(seedNote) + '</span>';
  return h + '</div>';
}

function evidenceHtml(row) {
  let h = '';
  for (const e of row.evidence || []) {
    h += '<div class="sc-ev"><h4>' + esc(e.scam_type) + (e.rule ? ' <span class="muted">(' + esc(e.rule) + ')</span>' : '') + '</h4><table class="sc-kv">';
    for (const ln of e.lines || []) h += '<tr><td class="muted">' + esc(ln.label) + '</td><td>' + val(ln.value) + '</td></tr>';
    h += '</table>' + verdictBox(row, e.scam_type) + '</div>';
  }
  return h;
}

function rowHtml(row) {
  const open = st.open === row.token;
  const types = (row.scam_types || []).join(', ') || 'NOT SCAM';
  let h = '<tr data-openrow="' + esc(row.token) + '" class="' + (open ? 'on' : '') + '">'
    + '<td>' + (open ? '▾' : '▸') + '</td>'
    + '<td>' + val(row.symbol) + '</td>'
    + '<td>' + val(row.name) + '</td>'
    + '<td>' + esc(types) + '</td>'
    + '<td>' + val(row.launch_type) + '</td>'
    + '<td>' + val(row.launch_block) + '</td>'
    + '<td>' + val(row.labelled_at) + '</td>'
    + '<td>' + val(row.trades) + '</td>'
    + '<td class="mono"><a href="' + esc(row.explorer) + '" target="_blank" rel="noopener" class="lk">' + esc(row.token) + '</a></td>'
    + '<td><a href="' + esc(row.gmgn) + '" target="_blank" rel="noopener" class="lk">gmgn</a></td>'
    + '</tr>';
  if (!open) return h;
  h += '<tr class="sc-detail"><td colspan="10">';
  if (row.history_truncated) h += '<p class="warn">' + esc(row.history_note) + '</p>';
  if ((row.contradictions || []).length) {
    h += '<p class="warn">contradiction: this is a LAUNCHPAD token and ' + esc(row.contradictions.join(', '))
      + ' fired, but the evidence disagrees with itself, so it is NOT recorded as a scam. It is held back for a person to look at.</p>';
  }
  h += '<table class="sc-kv">'
    + '<tr><td class="muted">deployer</td><td>' + val(row.deployer) + '</td></tr>'
    + '<tr><td class="muted">factory</td><td>' + val(row.factory) + '</td></tr>'
    + '<tr><td class="muted">launch type reason</td><td>' + val(row.launch_type_reason) + '</td></tr>'
    + '<tr><td class="muted">launch market cap</td><td>' + val(row.launch_mcap) + '</td></tr>'
    + '<tr><td class="muted">all-time-high market cap</td><td>' + val(row.ath_mcap) + '</td></tr>'
    + '</table>'
    + evidenceHtml(row)
    + '</td></tr>';
  return h;
}

const HEAD = '<tr><th></th><th>symbol</th><th>name</th><th>labels</th><th>launch type</th>'
  + '<th>launch block</th><th>labelled</th><th>trades</th><th>token address</th><th>chart</th></tr>';

function renderList() {
  const el = $('sc-list');
  if (!el) return;
  const c = $('sc-count');

  if (st.view === 'sample') {
    if (st.sampleErr) { el.innerHTML = '<p class="warn">could not load the review sample: ' + esc(st.sampleErr) + '</p>'; return; }
    if (!st.sample) { el.innerHTML = '<p class="muted">loading the review sample...</p>'; return; }
    if (st.sample.found === false) { el.innerHTML = '<p class="warn">' + esc(st.sample.message) + '</p>'; return; }
    if (c) c.textContent = st.sample.per_stratum + ' per group';
    let h = '<p><b>Review sample</b> — ' + esc(st.sample.seed_text) + '. Drawn ' + val(st.sample.built_at) + '.</p>';
    for (const g of st.sample.groups || []) {
      h += '<h3>' + esc(g.title) + ' <span class="muted">' + g.drawn + ' of ' + g.population.toLocaleString('en-US') + '</span></h3>';
      if (g.missing) h += '<p class="warn">' + g.missing + ' of the drawn tokens no longer have a state row and are not shown.</p>';
      h += '<table class="sc-tbl">' + HEAD + (g.rows || []).map(rowHtml).join('') + '</table>';
    }
    el.innerHTML = h;
    return;
  }

  if (st.err) { el.innerHTML = '<p class="warn">could not load: ' + esc(st.err) + '</p>'; return; }
  if (!st.data) { el.innerHTML = '<p class="muted">loading...</p>'; return; }
  if (c) {
    c.textContent = st.data.rows.length + ' shown of ' + st.data.scam_total.toLocaleString('en-US')
      + ' SCAM tokens (' + st.data.not_scam_total.toLocaleString('en-US') + ' NOT SCAM), run ' + st.data.run;
  }
  el.innerHTML = '<p class="muted">' + esc(st.data.order_text)
    + (st.data.filter_type ? ', scam type ' + esc(st.data.filter_type) : '')
    + '. Click a row for its evidence and the verdict buttons.</p>'
    + '<table class="sc-tbl">' + HEAD + st.data.rows.map(rowHtml).join('') + '</table>';
}

/**
 * main.js calls render() about twice a second, so this is IDEMPOTENT: it mounts on the first call
 * and does nothing on every call after it. That is what keeps the owner's secret and notes alive.
 */
export function renderScams() {
  if (mounted) return;
  if (!mount()) return;
  mounted = true;
  paintTabs(); paintLockState(); renderList();
  reload();
}

// the acceptance check drives the page through this handle — the page's OWN functions, so a tool
// cannot pass a check the page fails
if (typeof window !== 'undefined') window.APTS_SC = { st, reload, loadSample, renderList, send };
