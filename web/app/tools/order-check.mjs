#!/usr/bin/env node
// OWNER_RULES 2.4 / 2.4a — the watchlist's order, checked against the RENDERED rows.
//
//   node tools/order-check.mjs <baseUrl>
//
// Reads `window.__APTS_ORDER__` (the keys orderedTokens() sorted on, in the order it returned)
// and the DOM row order, and asserts:
//   1. the rendered rows are exactly that list, in that order — the sort and the paint agree;
//   2. every adjacent pair obeys held -> published p desc -> trades in the last minute desc ->
//      NEWEST LAUNCH FIRST;
//   3. while probabilities are withheld, no pair is separated by p (there is no p), and the
//      order is NOT the address order — which is what 2.4a replaced, and the one wrong answer
//      that would still look stable and sorted.
//
// VANTAGE: headless Chrome on whatever box this runs on. The ordering is computed in the page,
// so the owner's browser can run the same read from its console.
import puppeteer from 'puppeteer';
const base = process.argv[2] || 'http://127.0.0.1:5199/';
const query = process.env.QUERY || '';

const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const p = await b.newPage();
await p.setViewport({ width: 1440, height: 900 });
await p.goto(base + query + '#/live', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 7000));
const r = await p.evaluate(() => ({
  order: window.__APTS_ORDER__ || [],
  rows: Array.from(document.querySelectorAll('#wlRows .wrowb')).map((e) => e.dataset.focus),
  nav: Array.from(document.querySelectorAll('#wlRows a')).length
}));
await b.close();

let fails = 0;
const ok = (name, cond, detail) => { if (!cond) fails++; console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (detail ? '   ' + detail : '')); };

ok('the watchlist rendered rows at all', r.order.length > 0 && r.rows.length > 0, `${r.order.length} sorted, ${r.rows.length} rows`);
ok('the rendered rows are the sorted list, in order',
  JSON.stringify(r.rows) === JSON.stringify(r.order.map((x) => x.token)));
// OWNER_RULES 2.8 — task Y's rows must stay buttons. A link here is a regression, not an order.
ok('rows are buttons, not links (OWNER_RULES 2.8 — click focuses, never navigates)', r.nav === 0, `${r.nav} <a> inside #wlRows`);

const key = (x) => [x.held ? 0 : 1, x.p === null || x.p === undefined ? -1 : x.p, x.trades60, x.bornTs === null ? -Infinity : x.bornTs];
let badPair = null, sepBy = { held: 0, p: 0, trades: 0, born: 0, tie: 0 };
for (let i = 1; i < r.order.length; i++) {
  const a = key(r.order[i - 1]), c = key(r.order[i]);
  if (a[0] !== c[0]) { if (a[0] > c[0]) badPair = badPair || [i, 'held']; sepBy.held++; continue; }
  if (a[1] !== c[1]) { if (a[1] < c[1]) badPair = badPair || [i, 'p']; sepBy.p++; continue; }
  if (a[2] !== c[2]) { if (a[2] < c[2]) badPair = badPair || [i, 'trades']; sepBy.trades++; continue; }
  if (a[3] !== c[3]) { if (a[3] < c[3]) badPair = badPair || [i, 'newest']; sepBy.born++; continue; }
  sepBy.tie++;
}
ok('held -> p desc -> trades in the last minute desc -> newest launch first',
  !badPair, badPair ? `first violation at row ${badPair[0]} on ${badPair[1]}` : JSON.stringify(sepBy));

const withheldAll = r.order.every((x) => x.p === null || x.p === undefined);
if (withheldAll) {
  const byAddr = r.order.map((x) => x.token).slice().sort();
  const isAddrOrder = JSON.stringify(byAddr) === JSON.stringify(r.order.map((x) => x.token));
  ok('with every probability withheld, no pair is separated by p', sepBy.p === 0);
  ok('the order is NOT the address order (2.4a: address is arbitrary)', !isAddrOrder || r.order.length < 3,
    r.order.slice(0, 5).map((x) => `${x.sym}(t60=${x.trades60},born=${x.bornTs === null ? '?' : Math.round(Date.now() / 1000 - x.bornTs) + 's'})`).join(' '));
} else {
  console.log('NOTE  some probabilities are published, so 2.4 (p desc) is doing the work, not 2.4a');
}

console.log(fails ? `\n${fails} CHECK(S) FAILED` : '\nORDERING OK');
process.exit(fails ? 1 : 0);
