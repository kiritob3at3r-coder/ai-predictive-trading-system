#!/usr/bin/env node
// TASK Z — what the RENDERED hero actually did, token by token.
//
//   node tools/shoal-axis-check.mjs <baseUrl> [seconds-per-token] [howManyTokens]
//   QUERY='?mock=1' node tools/shoal-axis-check.mjs http://127.0.0.1:5199/
//
// It focuses each of the first N watchlist rows in turn and samples `window.__APTS_SHOAL__`,
// which drawShoal() writes once per frame, then asserts, per token:
//
//   A  nothing is drawn outside the plot, in either direction — every multiple that was drawn
//      (price history, current price, the shoal's own extremes, the entry marker) falls inside
//      [top, bot]; and the +-50% band is inside it too, so the reference stays readable;
//   B  the real price line is drawn EXACTLY ONCE per frame whenever there is a history to draw
//      (a second "withheld state" renderer would double it);
//   C  a token with trades and NO forecast still lands trade rings on that line.
//
// VANTAGE: headless Chrome on whatever box this runs on. That is NOT the owner's browser — it
// proves the geometry, not the owner's fonts, GPU or theme.
import puppeteer from 'puppeteer';

const base = process.argv[2] || 'http://127.0.0.1:5199/';
const secs = Number(process.argv[3] || 9);
const many = Number(process.argv[4] || 6);
const query = process.env.QUERY || '';

const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const p = await b.newPage();
await p.setViewport({ width: 1440, height: 900 });
const errs = [];
p.on('console', (m) => { if (m.type() === 'error') errs.push('console.error: ' + m.text()); });
p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
await p.goto(base + query + '#/live', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 6000));

const addrs = await p.evaluate((n) => Array.from(document.querySelectorAll('#wlRows .wrowb')).slice(0, n).map((e) => e.dataset.focus), many);
if (!addrs.length) { console.log('NO WATCHLIST ROWS — nothing to check'); await b.close(); process.exit(1); }

let fails = 0;
for (const a of addrs) {
  await p.evaluate((x) => { const e = document.querySelector('.wrowb[data-focus="' + x + '"]'); if (e) e.click(); }, a);
  const r = await p.evaluate(async (ms) => {
    const out = { n: 0, sym: null, withheld: null, worstLow: null, worstHigh: null, outside: 0,
      lineCounts: {}, ringsMax: 0, ringsTotal: 0, nHistMax: 0, nPathLinesMax: 0, dom: null, seen: null,
      tradesFirst: null, tradesLast: null, freshest: Infinity };
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      await new Promise((res) => requestAnimationFrame(res));
      const g = window.__APTS_SHOAL__;
      if (!g) continue;
      out.n++; out.sym = g.sym; out.withheld = g.withheld;
      out.dom = g.dom; out.seen = [g.seenLo, g.seenHi];
      // A: every drawn multiple, and both band lines, inside the plot
      const ys = [g.yOfSeenLo, g.yOfSeenHi];
      for (const y of ys) if (!Number.isFinite(y) || y < g.top - 0.001 || y > g.bot + 0.001) out.outside++;
      out.worstLow = Math.max(out.worstLow === null ? -Infinity : out.worstLow, g.yOfSeenLo - g.bot);
      out.worstHigh = Math.max(out.worstHigh === null ? -Infinity : out.worstHigh, g.top - g.yOfSeenHi);
      if (!(g.dom.lo <= 0.5 && g.dom.hi >= 1.5)) out.outside++;
      // B / C
      if (g.nHist > 1) out.lineCounts[g.priceLineDrawn] = (out.lineCounts[g.priceLineDrawn] || 0) + 1;
      out.ringsMax = Math.max(out.ringsMax, g.rings); out.ringsTotal += g.rings;
      out.nHistMax = Math.max(out.nHistMax, g.nHist);
      out.nPathLinesMax = Math.max(out.nPathLinesMax, g.nPathLines);
      if (out.tradesFirst === null) out.tradesFirst = g.nTrades;
      out.tradesLast = g.nTrades;
      // TASK AJ: `newestDropAge` is null when no ripple has ever been dropped for this token,
      // and `null < Infinity` is true in JS, so this used to store null and the report below
      // then threw `Cannot read properties of null (reading 'toFixed')` — the harness died on
      // the second token of every run. Only a real number can be freshest.
      if (typeof g.newestDropAge === 'number' && Number.isFinite(g.newestDropAge)
          && g.newestDropAge < out.freshest) out.freshest = g.newestDropAge;
    }
    return out;
  }, secs * 1000);

  const counts = Object.keys(r.lineCounts);
  const aOk = r.outside === 0 && r.n > 0;
  const bOk = counts.length === 0 || (counts.length === 1 && counts[0] === '1');
  // C is only a claim about a token on which a trade actually LANDED inside the 1.6 s ring
  // window while we were watching. `t.trades` also grows when /api/state replays the last five
  // minutes, and a replayed trade from four minutes ago has no ripple to draw and should not
  // have one — so the test is the age of the freshest drop, not the count.
  const landed = (r.tradesLast || 0) - (r.tradesFirst || 0);
  if (r.freshest === null || r.freshest === undefined) r.freshest = Infinity;   // JSON turns Infinity into null across the page bridge
  const inWindow = Number.isFinite(r.freshest) && r.freshest <= 1.6;
  const cOk = !inWindow || r.ringsMax >= 1;
  if (!aOk || !bOk || !cOk) fails++;
  console.log(
    `${(r.sym || a.slice(0, 8)).padEnd(14)} frames=${String(r.n).padStart(4)} withheld=${r.withheld} paths=${r.nPathLinesMax} hist=${r.nHistMax}\n`
    + `  A nothing outside the plot : ${aOk ? 'PASS' : 'FAIL'}  range ${r.dom ? r.dom.lo.toFixed(3) + '..' + r.dom.hi.toFixed(3) : '-'}`
    + ` covers drawn ${r.seen ? r.seen[0].toFixed(3) + '..' + r.seen[1].toFixed(3) : '-'};`
    + ` worst overshoot below ${r.worstLow === null ? '-' : r.worstLow.toFixed(2)} px, above ${r.worstHigh === null ? '-' : r.worstHigh.toFixed(2)} px (negative = inside)\n`
    + `  B price line drawn once   : ${bOk ? 'PASS' : 'FAIL'}  counts ${JSON.stringify(r.lineCounts)}\n`
    + `  C trade rings land        : ${!inWindow ? 'n/a ' : cOk ? 'PASS' : 'FAIL'}  +${landed} trades, freshest drop ${Number.isFinite(r.freshest) ? r.freshest.toFixed(2) + ' s' : 'none'} old; max ${r.ringsMax} rings in one frame, ${r.ringsTotal} ring-frames over ${secs}s`
  );
}
console.log(errs.length ? 'CONSOLE ERRORS:\n' + errs.join('\n') : 'no console or page errors');
if (errs.length) fails++;
console.log(fails ? `\n${fails} TOKEN(S) FAILED` : `\nALL ${addrs.length} TOKENS PASSED`);
await b.close();
process.exit(fails ? 1 : 0);
