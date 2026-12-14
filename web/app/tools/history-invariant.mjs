#!/usr/bin/env node
// Task L group A, the acceptance test in machine-checkable form.
//
//   node tools/history-invariant.mjs [base] [samples] [everyMs]
//   node tools/history-invariant.mjs http://127.0.0.1:7812 7 30000
//
// "No buyers seen yet must never appear while Flow reports swaps" becomes: no token may
// show trades ARRIVING (`trades_60s > 0`, counted by the trader from the trade messages it
// actually received) while carrying ZERO trades in the `/api/state` replay history. The
// crowd canvas draws that sentence exactly when a token has no buyers, and it has no
// buyers exactly when no trade for it has been replayed.
//
// A token that is genuinely quiet, or that joined the list seconds ago, legitimately has
// none of either — that is printed, not counted as a violation, so the check cannot be
// passed by a token simply going silent.
//
// VANTAGE: wherever this runs. On the server it proves the server's view (rule 4).
const base = (process.argv[2] || 'http://127.0.0.1:7812').replace(/\/$/, '');
const n = Number(process.argv[3] || 6), everyMs = Number(process.argv[4] || 30000);
let worst = 0;
for (let i = 0; i < n; i++) {
  const s = await (await fetch(base + '/api/state')).json();
  const per = {};
  for (const t of s.trades || []) per[t.token] = (per[t.token] || 0) + 1;
  const bad = (s.tokens || []).filter((t) => (t.trades_60s || 0) > 0 && !per[t.token]);
  const zero = (s.tokens || []).filter((t) => !per[t.token]);
  worst = Math.max(worst, bad.length);
  console.log(new Date().toISOString().slice(11, 19),
    `tokens ${(s.tokens || []).length} · history ${s.history ? s.history.trades : '?'} trades ·`,
    `zero-trade ${zero.length} (${zero.map((t) => `${t.sym}/${Math.round(t.age_s)}s/60s=${t.trades_60s}`).join(', ') || '-'}) ·`,
    `VIOLATIONS ${bad.length}${bad.length ? ' -> ' + bad.map((t) => t.sym).join(',') : ''}`);
  if (i < n - 1) await new Promise((r) => setTimeout(r, everyMs));
}
console.log(worst
  ? `FAIL: the invariant broke on ${worst} token(s) — trades were arriving while the history showed none`
  : 'PASS: no token ever had trades arriving while showing none in the history');
process.exit(worst ? 1 : 0);
