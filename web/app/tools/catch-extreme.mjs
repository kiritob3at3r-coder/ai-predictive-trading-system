#!/usr/bin/env node
// TASK Z — wait for a REAL token whose price two minutes ago sat outside the old fixed
// 0.38-1.72 price range, then photograph the same token on BOTH builds, back to back:
// the old axes on `oldUrl` and the new axes on `newUrl`.
//
//   node tools/catch-extreme.mjs <oldUrl> <newUrl> <outDir> [minutes]
//
// It never substitutes a calm token. If nothing qualifies inside the time limit it says so and
// exits 3, which is the honest answer — those two cases are the whole test for the price axis.
// VANTAGE: headless Chrome on whatever box this runs on.
import puppeteer from 'puppeteer';
import { mkdirSync, writeFileSync } from 'fs';

const oldUrl = process.argv[2], newUrl = process.argv[3];
const out = process.argv[4] || 'shots/Z';
const mins = Number(process.argv[5] || 25);
mkdirSync(out, { recursive: true });
const API = 'http://127.0.0.1:7812/api/state?paths=0';

// The owner's two proof cases, stated as multiples of the CURRENT price over the last 2 minutes:
//   pump  — the price is now more than 2x what it was, so the low sits at or below 0.50;
//   dump  — the price is now less than half what it was, so the high sits at or above 2.00.
// Both are well outside the old fixed 0.38 .. 1.72 range, so both were being drawn off the plot.
const PUMP_LO = 0.50, DUMP_HI = 2.00;

async function candidates() {
  const d = await (await fetch(API)).json();
  const toks = new Map(d.tokens.map((t) => [t.token, t]));
  const by = new Map();
  for (const tr of d.trades) {
    // 95 s, not 120: by the time a browser has loaded, focused the row and settled, ~20 s of
    // the page's own 120 s window have rolled off the left. A candidate measured over the full
    // window is routinely gone from the picture before it can be photographed — which is why
    // the pair is confirmed against the drawn frame below rather than against this.
    if (tr.ts < d.ts - 95 || !toks.has(tr.token) || !tr.mcap_usd) continue;
    if (!by.has(tr.token)) by.set(tr.token, []);
    by.get(tr.token).push(tr.mcap_usd);
  }
  const rows = [];
  for (const [a, ms] of by) {
    if (ms.length < 3) continue;
    const cur = toks.get(a).mcap_usd || ms[ms.length - 1];
    if (!cur) continue;
    const mults = ms.map((m) => m / cur);
    const lo = Math.min(...mults), hi = Math.max(...mults);
    rows.push({ a, sym: toks.get(a).sym, lo, hi, n: ms.length, first: mults[0],
      offBottom: lo <= PUMP_LO, offTop: hi >= DUMP_HI });
  }
  return rows;
}

async function shoot(browser, url, token, tag) {
  const p = await browser.newPage();
  await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await p.evaluateOnNewDocument(() => { try { localStorage.setItem('apts-theme', 'dark'); } catch (e) {} });
  await p.goto(url + '#/live', { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 3500));
  const found = await p.evaluate((x) => { const e = document.querySelector('.wrowb[data-focus="' + x + '"]'); if (!e) return false; e.click(); return true; }, token);
  if (!found) { await p.close(); return null; }
  await new Promise((r) => setTimeout(r, 1500));
  await p.screenshot({ path: `${out}/${tag}-full.png` });
  const hero = await p.$('#hero'); if (hero) await hero.screenshot({ path: `${out}/${tag}-hero.png` });
  const g = await p.evaluate(() => window.__APTS_SHOAL__ || null);
  await p.close();
  return g;
}

const want = {};
for (const w of (process.env.WANT || 'offBottom,offTop').split(',')) want[w] = w === 'offBottom' ? 'pump' : 'dump';
const got = {};
const t0 = Date.now();
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });
while (Date.now() - t0 < mins * 60000 && Object.keys(got).length < Object.keys(want).length) {
  let rows = [];
  try { rows = await candidates(); } catch (e) { console.log('api: ' + e.message); }
  for (const k of Object.keys(want)) {
    if (got[k]) continue;
    const hits = rows.filter((r) => r[k]).sort((x, y) => (k === 'offBottom' ? x.lo - y.lo : y.hi - x.hi));
    if (!hits.length) continue;
    const r = hits[0];
    const kind = want[k];
    console.log(`[${new Date().toISOString().slice(11, 19)}] ${kind.toUpperCase()} candidate ${r.sym} ${r.a}  2-min mult range ${r.lo.toFixed(3)}..${r.hi.toFixed(3)} over ${r.n} trades`
      + `  (${kind === 'pump' ? 'pumped x' + (1 / r.lo).toFixed(2) : 'dumped ' + (100 * (1 - 1 / r.hi)).toFixed(0) + '%'} inside 2 min)`);
    const before = await shoot(browser, oldUrl, r.a, `${kind}-BEFORE-${r.sym.replace(/[^A-Za-z0-9]/g, '')}`);
    const after = await shoot(browser, newUrl, r.a, `${kind}-AFTER-${r.sym.replace(/[^A-Za-z0-9]/g, '')}`);
    if (!after) { console.log('  row vanished before the shot; waiting for another'); continue; }
    // CONFIRM ON THE PICTURE, not on the API. The API's 2-minute trade window and the page's own
    // priceHist are not always the same set, so a candidate can qualify on the wire and draw a
    // flat line. The pair is kept only when the frame that was photographed really does carry
    // the case: a pump line reaching at or below 0.50x, a dump line at or above 2.00x.
    const shown = k === 'offBottom' ? after.seenLo <= PUMP_LO : after.seenHi >= DUMP_HI;
    if (!shown) {
      console.log(`  DISCARDED: the drawn line was only ${after.seenLo.toFixed(3)}..${after.seenHi.toFixed(3)} — not the case. Waiting for another.`);
      continue;
    }
    got[k] = { kind, sym: r.sym, token: r.a, lo: r.lo, hi: r.hi, n: r.n, before, after };
    console.log(`  shot both. OLD range 0.380..1.720 (fixed)   NEW range ${after.dom.lo.toFixed(3)}..${after.dom.hi.toFixed(3)} covering drawn ${after.seenLo.toFixed(3)}..${after.seenHi.toFixed(3)}`);
  }
  if (Object.keys(got).length < Object.keys(want).length) await new Promise((r) => setTimeout(r, 8000));
}
await browser.close();
writeFileSync(`${out}/extreme-cases.json`, JSON.stringify(got, null, 1));
const missing = Object.keys(want).filter((k) => !got[k]).map((k) => want[k]);
console.log(missing.length
  ? `NO ${missing.join(' or ').toUpperCase()} CASE APPEARED IN ${mins} MIN — not substituting a calm token.`
  : 'BOTH CASES CAPTURED.');
process.exit(missing.length ? 3 : 0);
