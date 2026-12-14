#!/usr/bin/env node
// OWNER_RULES 2.6, task R §7, as a REPEATED check — the shape tools/history-invariant.mjs
// established for task L, moved up to the widget.
//
//   node tools/crowd-invariant.mjs [url] [samples] [everyMs]
//   node tools/crowd-invariant.mjs http://127.0.0.1:8941 10 20000
//
// The invariant: NO WIDGET MAY SHOW ZERO BUYERS WHILE TRADES EXIST. The crowd canvas prints
// "No buyers seen yet" exactly when walletsOf(t).list is empty, so the violation is
// `t.trades.length > 0 && walletsOf(t).list.length === 0` — asked of the page's own function,
// not of a copy of it, and asked of EVERY token the page holds, not just the one on screen.
//
// It is repeated because a single snapshot cannot tell a broken widget from a quiet token: a
// token that goes silent would otherwise fake a pass. Tokens with no trades are PRINTED, so a
// run where nothing traded at all cannot be mistaken for a run where everything was checked.
//
// VANTAGE: headless Chrome wherever this runs.
import puppeteer from 'puppeteer';

const base = (process.argv[2] || 'http://127.0.0.1:8941').replace(/\/$/, '');
const n = Number(process.argv[3] || 8), everyMs = Number(process.argv[4] || 20000);

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
await page.goto(base + '/#/token', { waitUntil: 'networkidle2' });
await page.waitForFunction('window.APTS && window.APTS.S.gotState', { timeout: 30000 });
await new Promise((r) => setTimeout(r, 4000));

let violations = 0, checked = 0, drawnEmpty = 0;
for (let i = 0; i < n; i++) {
  // walk the focus across the whole list, so the CANVAS is exercised on a different token
  // each pass rather than the same one being re-checked n times.
  const s = await page.evaluate((k) => {
    const A = window.APTS, S = A.S;
    const list = A.topTokens();
    if (list.length) location.hash = '#/token/' + list[k % list.length].token;
    const rows = S.tokens.map((t) => ({
      sym: t.sym, addr: t.token, trades: t.trades.length,
      wallets: A.walletsOf(t).list.length, buyers: A.walletsOf(t).buyers,
      bad: A.crowdViolation(t), listed: t.listed, pinned: t.token === S.pin
    }));
    const f = A.focusTok();
    return {
      rows, focus: f ? { sym: f.sym, trades: f.trades.length, wallets: A.walletsOf(f).list.length } : null,
      // the exact branch the canvas takes: crowd.js prints "No buyers seen yet" iff this is 0
      canvasEmpty: f ? A.walletsOf(f).list.length === 0 : null,
      globalTrades: S.trades.length
    };
  }, i);
  const bad = s.rows.filter((r) => r.bad);
  const quiet = s.rows.filter((r) => r.trades === 0);
  violations += bad.length;
  checked += s.rows.length;
  if (s.canvasEmpty) drawnEmpty++;
  console.log(new Date().toISOString().slice(11, 19),
    `tokens ${s.rows.length} · focus ${s.focus ? s.focus.sym + ' ' + s.focus.trades + ' trades / ' + s.focus.wallets + ' wallets' : '-'} ·`,
    `no-trade tokens ${quiet.length} (${quiet.map((r) => r.sym).join(',') || '-'}) ·`,
    `crowd drawn empty: ${s.canvasEmpty ? 'YES' : 'no'} ·`,
    `VIOLATIONS ${bad.length}${bad.length ? ' -> ' + bad.map((r) => r.sym + '/' + r.trades + ' trades') : ''}`);
  if (i < n - 1) await new Promise((r) => setTimeout(r, everyMs));
}
console.log(problems.length ? problems.join('\n') : 'no page errors');
console.log(violations
  ? `FAIL: the invariant broke ${violations} time(s) — a widget showed zero buyers while that token had trades`
  : `PASS: ${checked} token-observations, no widget ever showed zero buyers while trades existed`
    + ` (the focused crowd drew its empty state ${drawnEmpty} of ${n} passes, each time on a token with no trades at all)`);
await browser.close();
process.exit(violations || problems.length ? 1 : 0);
