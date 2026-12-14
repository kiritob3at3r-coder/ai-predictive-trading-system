/**
 * RULING 3.0 SECTION 1.1 — THE PAGE THE INTERNAL DETAIL MOVED TO.
 *
 * Every other page now speaks plainly: no ruling numbers, no filter IDs, no collection names. That
 * detail is not deleted, because a research tool that cannot be audited is worth nothing. It lives
 * here, named exactly as it is named in the code, so a reader who wants to check a claim can.
 *
 * The live facts (which filters are on, which counting period each strategy is in, what is held out
 * of the bars) are read from /api/paper rather than typed here, so this page cannot drift away from
 * the thing it describes.
 */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const n = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 }));

let DATA = null, loading = false;

async function load() {
  if (loading) return;
  loading = true;
  try {
    const r = await fetch('/api/paper?limit=1');
    DATA = r.ok ? await r.json() : { error: `the strategy endpoint answered ${r.status}` };
  } catch (e) {
    DATA = { error: 'the strategy endpoint could not be reached: ' + (e && e.message ? e.message : 'unknown') };
  } finally { loading = false; renderHowItWorks(); }
}

/* Ruling 3.0 section 7.2: a wide table scrolls inside its own box. The PAGE never scrolls
 * sideways, which is what a 380 px screen cannot forgive. */
function sect(title, body) {
  const wrapped = body.replace(/<table/g, '<div class="tblwrap"><table').replace(/<\/table>/g, '</table></div>');
  return '<div class="panel" style="margin-top:18px"><h2>' + esc(title) + '</h2>' + wrapped + '</div>';
}

export function renderHowItWorks() {
  const el = document.getElementById('p-howitworks');
  if (!el) return;
  if (DATA === null) { el.innerHTML = '<p class="muted">loading the live configuration…</p>'; load(); return; }
  const d = DATA;

  let h = '<h1>How it works</h1>'
    + '<p class="lead">This page is the audit trail. Everywhere else on the site is written for a'
    + ' trader who has never read our documents; here the parts are called what they are called in'
    + ' the code, so any number on any page can be traced back to the thing that produced it.</p>';

  h += sect('What the system is', ''
    + '<p>A node of Robinhood Chain (chain id 4663) runs on this server. An indexer called'
    + ' <code>rhintel</code> reads every block from it and writes swaps, pools, token facts, wallet'
    + ' positions and wallet scores into MongoDB. This application reads that index — it never writes'
    + ' to it — and adds its own database, <code>apts</code>, holding labels, launch profiles, paper'
    + ' positions and the records this site shows.</p>'
    + '<p>Nothing here is a language model. Every forecast on the site is a count of what happened to'
    + ' past tokens; every label is a rule applied to chain evidence. There is no API bill and no'
    + ' model weights.</p>'
    /*
     * ruling 3.1 §1.4 — this paragraph was both out of date and wrong about which check it meant.
     * It called F-7 "the scam-history check against an outside source", which is a different check
     * entirely; F-7 is the sell check, and it is built now. Real money being off is a standing rule
     * of its own (3.1 §0.3), not a consequence of a missing check.
     */
    + '<p><b>Real money is off.</b> Every trade on this site is paper, and that does not depend on'
    + ' any one check. The newest check asks whether a position could be sold back out again: it'
    + ' simulates buying a $20 position and selling it straight back, on the real chain, without'
    + ' sending anything. Its answer is shown on each token and it is deliberately not part of any'
    + ' strategy\'s eligibility.</p>');

  h += sect('Where the odds come from', ''
    + '<p>There is no validated prediction model, so the site never shows a prediction. It shows'
    + ' <b>historical odds</b>: of the past tokens that looked like this one at this age, how many'
    + ' reached +100% within 24 hours, how many faded by more than half, and how many were rugged or'
    + ' drained.</p>'
    + '<p>"Looked like this one" means: the same launch type (direct pool or launchpad curve), the'
    + ' same age bucket — 1 minute, 5 minutes, 15 minutes, 1 hour, 6 hours, 24 hours — and traction'
    + ' within one quintile on each of three measures: distinct non-dust buyers, curve fill or pool'
    + ' liquidity, and market-cap change since launch. The quintile boundaries are computed separately'
    + ' for each launch type and each age bucket, from <b>tokens that launched before the one being'
    + ' shown</b>, using only the data that existed at that age. No number on the page can have been'
    + ' computed from the future.</p>'
    + '<p>Below 100 matching past tokens the page says "not enough history" instead of a percentage.'
    + ' The count of matches is always shown beside the odds.</p>');

  const se = d.safe_entry || null;
  let f = '<p>A token must pass every one of these before any strategy that uses them will enter.'
    + ' They are applied at the decision block, on the evidence that existed then. The thresholds are'
    + ' named here by their internal codes, which is what this page is for.</p>';
  if (se && Array.isArray(se.filters) && se.filters.length) {
    f += '<table class="sc-kv"><tr><th>filter</th><th>what has to be true</th><th>exactly how it is measured</th></tr>';
    for (const x of se.filters) {
      f += '<tr><td><code>' + esc(x.id) + '</code><br><span class="muted">' + esc(x.name || '') + '</span></td><td>'
        + esc(x.plain || '') + '</td><td>' + esc(x.internal || x.threshold || '') + '</td></tr>';
    }
    f += '</table>';
  } else {
    f += '<p class="muted">The live filter list was not in the answer from the server, so it is not'
      + ' printed here rather than typed from memory.</p>';
  }
  /* one note, not a warning: the check exists and is shown; what it is not is armed */
  if (se && se.f7_note) f += '<p class="sub">' + esc(se.f7_note) + '</p>';
  h += sect('The safety filters, by their real names', f);

  h += sect('How a paper trade is priced', ''
    + '<p>An entry is the first real swap at or after the decision time plus the latency we measured,'
    + ' at that swap’s own price, plus the cost of buying the stake: constant-product slippage on'
    + ' the pool’s depth at that block, or the bonding curve’s own price for that size, plus the'
    + ' venue fee. Inside a launchpad’s snipe-tax window the cost is <b>refused</b>, not estimated,'
    + ' because the tax is not linear in time.</p>'
    + '<p>An exit is priced the same way, with one rule that matters: <b>a take profit fills at its'
    + ' threshold</b> — the effective entry price times one plus the target — not at the spike that'
    + ' crossed it, because a limit order would have filled at the limit. A stop fills at the first'
    + ' trade at or below the stop, <b>at that trade’s price</b>: a gap below the stop is a real'
    + ' loss and is booked as one. A rug ends the trade at what the pool actually returns, which is'
    + ' usually nothing.</p>'
    + '<p>Every resolved position re-graded under that exit rule keeps its earlier value in'
    + ' <code>pnl_before_exit_fill_fix</code>, and the Strategy lab shows how much each strategy’s'
    + ' results moved.</p>');

  const arch = Array.isArray(d.archived_periods) ? d.archived_periods : [];
  let per = '<p>When a change to the filters changes which tokens a strategy would have entered, its'
    + ' old results stop being comparable to its new ones. Rather than quietly mixing them, the old'
    + ' run is archived and counting starts again from the change. Every number on the site says'
    + ' which period it belongs to.</p>';
  const moved = d.why_the_period_moved || null;
  if (moved) per += '<p>' + esc(typeof moved === 'string' ? moved : (moved.why || moved.what || '')) + '</p>';
  if (arch.length) {
    per += '<table class="sc-kv"><tr><th>archived period</th><th>counted in the bar</th><th>configurations recorded</th></tr>';
    for (const a of arch) {
      const rows = (Array.isArray(a.rule_results) ? a.rule_results.length : 0)
        + (Array.isArray(a.baseline_results) ? a.baseline_results.length : 0);
      per += '<tr><td><code>' + esc(a.period) + '</code> &middot; ' + esc(a.label || '') + '</td><td>'
        + (a.counted_in_the_bar ? 'yes' : 'no') + '</td><td>' + n(rows) + '</td></tr>';
    }
    per += '</table>';
  }
  h += sect('Counting periods, and why results restart', per);

  const ex = d.excluded_from_the_bars || null;
  let q = '';
  if (ex && ex.why) q += '<p>' + esc(ex.why) + '</p>';
  else q += '<p>Trades produced by a defect in our own code are held out of every bar and still'
    + ' shown, because deleting them would flatter the record.</p>';
  const flags = ex ? Object.keys(ex).filter((k) => k !== 'why' && ex[k] && typeof ex[k] === 'object') : [];
  if (flags.length) {
    q += '<table class="sc-kv"><tr><th>flag</th><th>positions</th><th>net</th><th>what went wrong</th></tr>';
    for (const k of flags) {
      const x = ex[k];
      q += '<tr><td><code>' + esc(k) + '</code><br><span class="muted">' + esc(x.label || '') + '</span></td><td>'
        + n(x.positions) + '</td><td>' + n(x.total_pnl_usd) + '</td><td>' + esc(x.what || '') + '</td></tr>';
    }
    q += '</table>';
  }
  h += sect('Defects we found in our own work', q);

  h += sect('What the numbers on each page are read from', ''
    + '<table class="sc-kv">'
    + '<tr><th>page</th><th>served by</th></tr>'
    + '<tr><td>Live, Token check</td><td><code>/api/state</code>, <code>/api/token</code>, <code>/api/odds</code></td></tr>'
    + '<tr><td>Accuracy</td><td><code>/api/accuracy</code></td></tr>'
    + '<tr><td>Scams</td><td><code>/api/scams</code>, <code>/api/scams/search</code></td></tr>'
    + '<tr><td>Wallets</td><td><code>/api/wallets</code>, <code>/api/wallet</code></td></tr>'
    + '<tr><td>Strategy lab</td><td><code>/api/paper</code></td></tr>'
    + '<tr><td>Launchpads</td><td><code>/api/launchpads</code></td></tr>'
    + '</table>'
    + '<p class="muted" style="margin-top:10px">Nothing on the site is computed in the browser. Every'
    + ' figure, and every sentence explaining why a figure is missing, is produced on the server and'
    + ' rendered as given.</p>');

  if (d.error) h += '<p class="warn" style="margin-top:14px">' + esc(d.error) + '</p>';
  el.innerHTML = h;
}
