/**
 * RULING 3.0 SECTION 4 — THE SCAMS PAGE, as amended by owner ruling 3.0.14.
 *
 * A search box first, because the question a reader arrives with is about ONE token: paste an
 * address, get scam or not, the type in plain words, when, how much was taken, who created it and
 * who funded them, and the transaction that proves it.
 *
 * Then the recent scams, the wallets behind two or more rugs, and the small stats.
 *
 * THERE ARE THREE ANSWERS AND THE PAGE KEEPS THEM APART. The owner checked a token four minutes
 * after it was rugged and this page said "we found no scam on this token". It had no label yet, and
 * the page turned that absence into a clearance. So:
 *
 *   Scam found         red. It carries the type, the moment, the amount and the transaction.
 *   No scam found      green, and shown ONLY when the check is newer than the token's latest trade.
 *   Not analysed yet   amber, with the sentence saying which it is — not reached, or reached too
 *                      early. It is not a verdict about the token. It is a verdict about us.
 *
 * NOTHING IS DECIDED HERE. Every verdict, every plain-word type and every sentence explaining an
 * absence comes from /api/scams2 and /api/scamcheck already written. "No record" is never rendered
 * as "clean": the API says so in words and this page prints those words.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const n0 = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-US'));
const usd0 = (v) => (v === null || v === undefined ? '—' : '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 }));
const short = (a) => (typeof a === 'string' && a.length > 12 ? a.slice(0, 6) + '…' + a.slice(-4) : (a || '—'));
const when = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—';
};
const hhmm = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(11, 19) + ' UTC' : '—';
};
const gap = (s) => {
  if (!Number.isFinite(s) || s <= 0) return null;
  if (s < 90) return s + ' seconds';
  if (s < 5400) return Math.round(s / 60) + ' minutes';
  if (s < 172800) return Math.round(s / 3600) + ' hours';
  return Math.round(s / 86400) + ' days';
};
const gmgn = (a) => 'https://gmgn.ai/robinhood/token/' + encodeURIComponent(a);
const wlink = (a) => '<a class="lk mono" href="' + esc(gmgn(a)) + '" target="_blank" rel="noopener">' + esc(short(a)) + '</a>';

/** the colour and the word for each of the three answers */
const LOOK = {
  scam_found: { colour: 'var(--down)', word: 'Scam found' },
  no_scam_found: { colour: 'var(--up)', word: 'No scam found' },
  not_analysed_yet: { colour: 'var(--wait)', word: 'Not analysed yet' },
};

let DATA = null, loading = false, found = null, searching = false, typed = '', mounted = false;

async function load() {
  if (loading) return;
  loading = true;
  try {
    const r = await fetch('/api/scams2?limit=25');
    DATA = r.ok ? await r.json() : { error: `the scams endpoint answered ${r.status}` };
  } catch { DATA = { error: 'the scams endpoint could not be reached' }; }
  finally { loading = false; renderScams2(); }
}

async function doSearch(addr) {
  if (searching) return;
  searching = true; found = { pending: true, token: addr }; paintFound();
  try {
    const r = await fetch('/api/scamcheck?token=' + encodeURIComponent(addr));
    found = r.ok ? await r.json() : { ok: false, why: `the check answered ${r.status}` };
  } catch { found = { ok: false, why: 'the check could not be reached' }; }
  finally { searching = false; paintFound(); }
}

/** who created it and who funded them (item 3) */
function whoRows(f) {
  const rows = [];
  const w = f.who || {};
  const rugsNote = (n) => (n ? ' <b style="color:var(--down)">— a wallet linked to ' + n0(n)
    + ' rug' + (n === 1 ? '' : 's') + '</b>' : '');
  rows.push(['who created it', w.creator
    ? wlink(w.creator) + rugsNote(w.creator_linked_to_rugs)
      + (w.creator_note ? ' <span class="muted">— ' + esc(w.creator_note) + '</span>' : '')
    : '<span class="muted">' + esc(w.creator_note || 'creator not found') + '</span>']);
  if (w.creator) {
    rows.push(['who funded them', w.funder
      ? wlink(w.funder) + rugsNote(w.funder_linked_to_rugs)
        + ' <span class="muted">— ' + esc(w.funder_note || '') + '</span>'
      : '<span class="muted">' + esc(w.funder_note || 'unknown') + '</span>']);
  }
  if (f.remover && f.remover !== w.creator) {
    rows.push(['who took the money out', wlink(f.remover)
      + ' <span class="muted">— ' + esc(f.remover_note || '') + '</span>']);
  } else if (f.remover) {
    rows.push(['who took the money out', '<span class="muted">the same wallet that created it</span>']);
  }
  return rows;
}

/** the bot's own report, shown whether or not our checks had reached the token (item 2) */
function botBlock(f) {
  const b = f.bot_alert;
  if (!b) return '';
  const ahead = gap(b.ahead_by_s);
  return '<div class="sc-ev"><h4>What the danger-alert bot reported</h4>'
    + '<p class="odwhat"><b>' + esc(b.name) + '</b>'
    + (b.rule ? ' <span class="muted">— ' + esc(b.rule) + '</span>' : '') + '</p>'
    + (b.lines && b.lines.length
      ? '<ul class="sc-lines">' + b.lines.map((l) => '<li>' + esc(l) + '</li>').join('') + '</ul>' : '')
    + '<p class="sub">It reported this at ' + esc(hhmm(b.reported_at_ts || b.ts)) + '.'
    + (ahead ? ' Our own checks reached the token ' + esc(ahead) + ' later.' : '')
    + (b.estimated ? ' Figures marked "about" are the bot\'s estimates.' : '') + '</p>'
    + (f.bot_only_note ? '<p class="warn">' + esc(f.bot_only_note) + '</p>' : '')
    + '</div>';
}

function preRugBlock(f) {
  const p = f.pre_rug_warning;
  if (!p) return '';
  return '<div class="sc-ev"><h4>It was warned about before anything happened</h4>'
    + '<p class="odwhat">' + esc(p.reason || p.what) + '</p>'
    + '<p class="sub">' + esc(p.what) + (p.ts ? ', at ' + esc(hhmm(p.ts)) : '') + '.</p></div>';
}

function foundHtml() {
  if (!found) return '';
  const f = found;
  if (f.pending) return '<p class="muted">checking ' + esc(short(f.token)) + '…</p>';
  if (!f.ok) return '<p class="warn">' + esc(f.why) + '</p>';

  const name = [f.name, f.symbol].filter(Boolean).join(' · ');
  const look = LOOK[f.verdict] || LOOK.not_analysed_yet;
  let h = '<div class="sfblock" style="margin-top:0;border-top:0;padding-top:0">'
    + '<h3 class="odhead">' + (name ? esc(name) + ' — ' : '')
    + '<span class="mono">' + esc(short(f.token)) + '</span></h3>'
    + '<p class="odwhat"><b style="color:' + look.colour + ';font-size:15px">'
    + esc(f.headline || look.word) + '</b>'
    + (f.type_words ? ' — ' + esc(f.type_words) : '') + '</p>';

  /* the sentence that makes the verdict honest, on every one of the three */
  if (f.why) h += '<p class="sub">' + esc(f.why) + '</p>';
  if (f.found_by && f.found_by.length) {
    h += '<p class="sub">Found by ' + esc(f.found_by.join(' and ')) + '.</p>';
  }

  const rows = [];
  if (f.when) {
    rows.push(['when it happened', when(f.when.ts)
      + (f.when.block ? ' <span class="muted">(block ' + n0(f.when.block) + ')</span>' : '')
      + (f.when.from ? ' <span class="muted">— seen by ' + esc(f.when.from) + '</span>' : '')]);
  }
  const d = f.drained;
  if (d) {
    rows.push(['how much was taken', usd0(d.taken_usd)
      + ' <span class="muted">— the pool held ' + usd0(d.pool_held_before_usd)
      + ' and was left with ' + usd0(d.pool_left_usd) + (d.estimated ? ', estimated' : '') + '</span>']);
  }
  for (const r of whoRows(f)) rows.push(r);
  if (f.matched_because) rows.push(['why it counts', esc(f.matched_because)]);
  if (f.evidence_tx) {
    rows.push(['the transaction that proves it', '<span class="mono">' + esc(short(f.evidence_tx)) + '</span>'
      + ' <button type="button" class="copybtn" data-copy="' + esc(f.evidence_tx) + '">copy</button>']);
  }

  /* WHAT WE CHECKED AND WHEN — the evidence behind the verdict itself, on every answer, because
   * the owner's rule is about the freshness of the check and a reader must be able to see it. */
  if (f.checked) {
    const c = f.checked;
    rows.push(['when we last checked it', c.evaluated_at ? when(c.evaluated_at)
      : '<span class="muted">we have not checked it yet</span>']);
    rows.push(['its most recent trade', c.newest_trade_ts ? when(c.newest_trade_ts)
      : '<span class="muted">' + (c.never_traded ? 'it has never traded on a pool we watch' : 'unknown') + '</span>']);
    if (c.behind_by_s) {
      rows.push(['how far behind our check is', '<b style="color:var(--wait)">' + esc(gap(c.behind_by_s) || '—')
        + '</b> <span class="muted">— that is why we will not call it clean</span>']);
    }
  }
  rows.push(['on gmgn', '<a class="lk" href="' + esc(gmgn(f.token)) + '" target="_blank" rel="noopener">open the token</a>']);

  h += '<div class="tblwrap"><table class="sc-kv">'
    + rows.map((r) => '<tr><th>' + esc(r[0]) + '</th><td>' + r[1] + '</td></tr>').join('')
    + '</table></div>';

  if (f.verdict === 'no_scam_found' && f.also_found && f.also_found.length) {
    /* "no scam" is not "this one is fine" — what else we found goes next to the verdict */
    h += '<p class="odwhat" style="margin-top:6px">We did find, though: <b>'
      + esc(f.also_found.map((x) => x.words).join('; ')) + '</b>.</p>';
  }
  if (f.verdict === 'no_scam_found' && f.what_we_looked_for) {
    h += '<p class="sub" style="margin-top:8px">What we looked for: '
      + esc(f.what_we_looked_for.join(', ')) + '.</p>';
  }
  if (f.not_scam_note) h += '<p class="sub">' + esc(f.not_scam_note) + '</p>';
  if (f.honeypot_unchecked) h += '<p class="warn" style="margin-top:8px">' + esc(f.honeypot_unchecked) + '.</p>';
  if (f.when_note) h += '<p class="sub" style="margin-top:8px">' + esc(f.when_note) + '.</p>';
  h += preRugBlock(f);
  h += botBlock(f);
  if (!f.bot_alert && f.bot_note) h += '<p class="sub">' + esc(f.bot_note) + '.</p>';
  return h + '</div>';
}

/*
 * THE SHELL IS BUILT ONCE, AND THE SEARCH BOX IS NEVER REBUILT.
 *
 * This page re-renders on every state tick. The first version rebuilt the whole panel each time,
 * which replaced the input element mid-sentence: the address being typed vanished and the search
 * answered "that is not a token address" about an empty string. The file this replaced had already
 * learned the lesson and said so in its own header - the shell is built once, handlers are attached
 * once, and only the parts that carry data are repainted.
 */
function mount(el) {
  el.innerHTML = '<h1 class="h1">Scams</h1>'
    + '<p class="lead">Every token we have found evidence against, with the transaction that proves'
    + ' it. Paste an address to check one yourself — and if we have not checked it yet, the answer'
    + ' says so rather than calling it clean.</p>'
    + '<div class="panel" style="margin-top:18px"><h2>Check a token</h2>'
    + '<div class="lp-bar"><input id="sc2-q" placeholder="Paste a token address (0x…)" size="46"'
    + ' autocomplete="off" spellcheck="false">'
    + '<button id="sc2-go">check it</button></div>'
    + '<div id="sc2-found"></div></div>'
    + '<div id="sc2-stats"></div><div id="sc2-recent"></div><div id="sc2-ops"></div>';

  const q = document.getElementById('sc2-q');
  const go = document.getElementById('sc2-go');
  q.oninput = (e) => { typed = e.target.value; };
  q.onkeydown = (e) => { if (e.key === 'Enter') go.click(); };
  go.onclick = () => {
    const a = (typed || q.value || '').trim().toLowerCase();
    if (a) doSearch(a);
  };
  mounted = true;
}

function paintFound() {
  const el = document.getElementById('sc2-found');
  if (el) el.innerHTML = foundHtml();
}

export function renderScams2() {
  const el = document.getElementById('p-scams');
  if (!el) return;
  if (!mounted) mount(el);
  if (DATA === null) {
    const st = document.getElementById('sc2-stats');
    if (st) st.innerHTML = '<p class="muted">reading the scam record…</p>';
    load();
    paintFound();
    return;
  }
  const d = DATA;
  paintFound();
  if (d.error) {
    document.getElementById('sc2-stats').innerHTML = '<p class="warn">' + esc(d.error) + '</p>';
    return;
  }

  /* 4.4 the small stats */
  const s = d.stats || {};
  document.getElementById('sc2-stats').innerHTML =
    '<div class="panel" style="margin-top:18px"><h2>How much of this there is</h2>'
    + '<div class="tblwrap"><table class="sc-kv">'
    + '<tr><th>scams in the last day</th><td>' + (s.scams_in_the_last_day === null ? '<span class="muted">unknown</span>' : n0(s.scams_in_the_last_day)) + '</td></tr>'
    + '<tr><th>scams in the last week</th><td>' + (s.scams_in_the_last_week === null ? '<span class="muted">unknown</span>' : n0(s.scams_in_the_last_week)) + '</td></tr>'
    + '<tr><th>most common kind</th><td>' + esc(s.most_common_type || '—')
    + (s.most_common_type_count ? ' <span class="muted">(' + n0(s.most_common_type_count) + ' tokens)</span>' : '') + '</td></tr>'
    + (s.by_type || []).map((t) => '<tr><th>' + esc(t.words) + '</th><td>' + n0(t.tokens) + ' tokens</td></tr>').join('')
    + '</table></div>'
    + (s.window_unknown ? '<p class="warn" style="margin-top:8px">' + esc(s.window_unknown) + '.</p>' : '')
    + (s.found_by_the_bot_only_note ? '<p class="sub" style="margin-top:8px">' + esc(s.found_by_the_bot_only_note) + '</p>' : '')
    + (s.no_moment_note ? '<p class="sub">' + esc(s.no_moment_note) + '</p>' : '')
    + (s.note ? '<p class="sub">' + esc(s.note) + '</p>' : '')
    + '</div>';

  /* 4.2 the recent list — newest first BY THE TIME OF THE SCAM (3.0.14 item 4) */
  let r = '<div class="panel" style="margin-top:18px"><h2>The most recent</h2>'
    + '<p class="sub">' + esc(d.recent_note || '') + ' "Taken" is what left the pool when the'
    + ' liquidity went.</p>';
  if (!(d.recent || []).length) r += '<p class="muted">Nothing to show.</p>';
  else {
    r += '<div class="tblwrap"><table class="sc-tbl"><thead><tr><th>token</th><th>what happened</th>'
      + '<th class="r">taken</th><th>when it happened</th><th>found by</th><th>links</th></tr></thead><tbody>';
    for (const x of d.recent) {
      r += '<tr><td>' + (x.symbol || x.name ? '<b>' + esc(x.symbol || x.name) + '</b><br>' : '')
        + '<span class="mono muted">' + esc(short(x.token)) + '</span></td>'
        + '<td>' + esc(x.type_words || '—')
        + (x.minutes_after_launch !== null && x.minutes_after_launch !== undefined
          ? '<br><span class="muted">' + n0(x.minutes_after_launch) + ' min after it launched</span>' : '')
        + '</td>'
        + '<td class="r">' + usd0(x.drained ? x.drained.taken_usd : null) + '</td>'
        + '<td class="muted">' + esc(when(x.scam_ts)) + '</td>'
        + '<td class="muted">' + esc((x.found_by || []).join(' and ') || '—')
        + (x.bot_only ? '<br><span style="color:var(--wait)">we have not labelled it yet</span>' : '')
        + '</td>'
        + '<td><a class="lk" href="' + esc(gmgn(x.token)) + '" target="_blank" rel="noopener">gmgn</a></td></tr>';
    }
    r += '</tbody></table></div>';
  }
  document.getElementById('sc2-recent').innerHTML = r + '</div>';

  /* 4.3 the operators */
  let o = '<div class="panel" style="margin-top:18px"><h2>Wallets behind more than one rug</h2>'
    + '<p class="sub">' + esc(d.rug_operators_note || '') + '</p>';
  if (!(d.rug_operators || []).length) o += '<p class="muted">None on record.</p>';
  else {
    o += '<div class="tblwrap"><table class="sc-tbl"><thead><tr><th>wallet</th><th class="r">rugs</th>'
      + '<th>counted by</th><th>recent tokens</th></tr></thead><tbody>';
    for (const x of d.rug_operators) {
      o += '<tr><td>' + wlink(x.wallet) + '</td><td class="r"><b>' + n0(x.rugs) + '</b></td>'
        + '<td class="muted">' + esc((x.counted_by || []).join(' and ') || '—') + '</td>'
        + '<td>' + (x.recent_tokens || []).map((t) => '<a class="lk mono" href="' + esc(gmgn(t))
          + '" target="_blank" rel="noopener">' + esc(short(t)) + '</a>').join(' ') + '</td></tr>';
    }
    o += '</tbody></table></div>';
  }
  document.getElementById('sc2-ops').innerHTML = o + '</div>';
}
