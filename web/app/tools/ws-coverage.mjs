#!/usr/bin/env node
// Acceptance check for tasks/M-watchlist.md §"Proof required":
//   "Over 60 seconds, every listed token has a trade forwarded."
//
// It takes the token list from GET /api/state at t0 (that is what the page lists),
// then listens on the public WebSocket for `trade` messages and reports, per token,
// how many trades arrived. Nothing is inferred: a token with zero trades is printed
// as zero.
//
//   node tools/ws-coverage.mjs [base] [seconds]
//   node tools/ws-coverage.mjs https://ai.reaktor.fun 60
//
// The vantage of this check is wherever it is run. Run on the server it proves the
// server's own view, not the owner's browser (REPORTING_RULES rule 4).

const base = (process.argv[2] || 'https://ai.reaktor.fun').replace(/\/$/, '');
const secs = Number(process.argv[3] || 60);
const wsUrl = base.replace(/^http/, 'ws') + '/ws';

const t0 = Date.now() / 1000;
const st = await (await fetch(base + '/api/state', { headers: { accept: 'application/json' } })).json();
const tokens = Array.isArray(st.tokens) ? st.tokens : Object.values(st.tokens || {});
const listed = new Map();
for (const t of tokens) {
  listed.set(t.token, {
    sym: t.sym, status: t.status, mcap: t.mcap_usd,
    // how old the market cap in /api/state is, by the message's own ts
    mcapAge: typeof t.ts === 'number' ? (st.ts || t0) - t.ts : null,
    trades: 0, lastMcap: null, lastTs: null
  });
}
const extra = new Map();

const sock = new WebSocket(wsUrl);
let frames = 0, tradeMsgs = 0;
sock.onmessage = (ev) => {
  frames++;
  let d; try { d = JSON.parse(ev.data); } catch { return; }
  const msgs = Array.isArray(d) ? d : d && d.type === 'hello' && d.state ? [] : [d];
  for (const m of msgs) {
    if (!m || m.type !== 'trade') continue;
    tradeMsgs++;
    const rec = listed.get(m.token);
    if (rec) { rec.trades++; rec.lastMcap = m.mcap_usd ?? null; rec.lastTs = m.ts ?? null; }
    else extra.set(m.token, (extra.get(m.token) || 0) + 1);
  }
};
sock.onerror = (e) => console.error('ws error', e.message || e);

await new Promise((r) => setTimeout(r, secs * 1000));
try { sock.close(); } catch {}

const rows = [...listed.entries()];
const covered = rows.filter(([, r]) => r.trades > 0);
const byStatus = {};
for (const [, r] of rows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;

console.log('vantage        : wherever this process ran — state ' + base + ', socket ' + wsUrl);
console.log('window         : ' + secs + ' s, ' + frames + ' ws frames, ' + tradeMsgs + ' trade messages ('
  + (tradeMsgs / secs * 60).toFixed(1) + '/min)');
console.log('listed tokens  : ' + rows.length + '  ' + JSON.stringify(byStatus));
console.log('with >=1 trade : ' + covered.length + ' / ' + rows.length
  + '  (' + (rows.length ? Math.round(covered.length / rows.length * 100) : 0) + '%)');
console.log('trades on tokens NOT listed: ' + [...extra.values()].reduce((a, b) => a + b, 0)
  + ' on ' + extra.size + ' tokens');
const ages = rows.map(([, r]) => r.mcapAge).filter((x) => typeof x === 'number').sort((a, b) => a - b);
if (ages.length) console.log('mcap age in /api/state at t0: min ' + ages[0].toFixed(1) + ' s, median '
  + ages[Math.floor(ages.length / 2)].toFixed(1) + ' s, max ' + ages[ages.length - 1].toFixed(1) + ' s');
console.log('');
console.log('sym'.padEnd(12) + 'status'.padEnd(9) + 'trades/' + secs + 's  mcap@t0        mcap age@t0  token');
for (const [addr, r] of rows.sort((a, b) => b[1].trades - a[1].trades)) {
  console.log(String(r.sym || '?').padEnd(12) + String(r.status).padEnd(9)
    + String(r.trades).padStart(7) + '   '
    + (r.mcap == null ? '—' : '$' + Number(r.mcap).toFixed(0)).padEnd(14)
    + (r.mcapAge == null ? '—' : r.mcapAge.toFixed(1) + ' s').padStart(11) + '  ' + addr);
}
process.exit(0);
