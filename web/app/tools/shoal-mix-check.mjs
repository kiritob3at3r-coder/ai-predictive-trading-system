#!/usr/bin/env node
// TASK Z — "three tokens whose visible colour mix matches p_target".
//
//   node tools/shoal-mix-check.mjs <baseUrl> <outDir> [howMany] [query]
//
// This is the point of the non-linear future axis: on a linear 0-300 s axis the fan collapses
// into a wall at "now" and the mix stops being readable, however correct the numbers are. So
// the check reads the mix of the lines the hero ACTUALLY DREW (`window.__APTS_SHOAL__.mix`,
// counted from the drawn subset) against the token's own `p_target`, and screenshots each one.
//
// WHILE PROBABILITIES ARE WITHHELD (OWNER_RULES 3.5) THERE IS NO SHOAL AND NO p_target ON ANY
// LIVE TOKEN, so this cannot be run against live data — it says so and exits 2 rather than
// substituting anything. Run it with `?mock=1`, which replays the approved design's own engine
// through the same contract messages; the vantage is then "the design's engine in headless
// Chrome", which is what it is and is not the live model.
import puppeteer from 'puppeteer';
import { mkdirSync } from 'fs';

const base = process.argv[2] || 'http://127.0.0.1:5199/';
const out = process.argv[3] || 'shots/Z';
const many = Number(process.argv[4] || 3);
const query = process.argv[5] || process.env.QUERY || '';
mkdirSync(out, { recursive: true });

const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });
const p = await b.newPage();
await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await p.evaluateOnNewDocument(() => { try { localStorage.setItem('apts-theme', 'dark'); } catch (e) {} });
await p.goto(base + query + '#/live', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 7000));

const addrs = await p.evaluate((n) => Array.from(document.querySelectorAll('#wlRows .wrowb')).slice(0, n + 4).map((e) => e.dataset.focus), many);
let done = 0, fails = 0, withheldSeen = 0;
for (const a of addrs) {
  if (done >= many) break;
  await p.evaluate((x) => { const e = document.querySelector('.wrowb[data-focus="' + x + '"]'); if (e) e.click(); }, a);
  await new Promise((r) => setTimeout(r, 2500));
  const g = await p.evaluate(() => window.__APTS_SHOAL__ || null);
  if (!g) continue;
  if (g.withheld || !g.mix || g.pTarget === null) { withheldSeen++; continue; }
  const drawn = g.mix.T + g.mix.S + g.mix.O;
  if (!drawn) continue;
  const mixP = g.mix.T / drawn;
  const d = Math.abs(mixP - g.pTarget);
  done++;
  const tag = `mix-${done}-${(g.sym || '').replace(/[^A-Za-z0-9]/g, '')}`;
  await p.screenshot({ path: `${out}/${tag}-full.png` });
  const hero = await p.$('#hero'); if (hero) await hero.screenshot({ path: `${out}/${tag}-hero.png` });
  const ok = d <= 0.02;
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${(g.sym || a).padEnd(14)} drawn ${drawn} lines  green ${g.mix.T} / grey ${g.mix.O} / red ${g.mix.S}`
    + `  visible mix ${(mixP * 100).toFixed(1)}%  p_target ${(g.pTarget * 100).toFixed(1)}%  |diff| ${(d * 100).toFixed(2)} pts (CONTRACT §2 allows 2.0)`
    + `  -> ${out}/${tag}-hero.png`);
}
await b.close();
if (!done) {
  console.log(`NO TOKEN WITH A PUBLISHED PROBABILITY AND A DRAWN SHOAL (${withheldSeen} withheld). `
    + 'That is the expected answer against live data while OWNER_RULES 3.5 holds. Re-run with ?mock=1.');
  process.exit(2);
}
console.log(fails ? `\n${fails} of ${done} OUTSIDE THE 0.02 TOLERANCE` : `\nALL ${done} MATCH p_target WITHIN 0.02`);
process.exit(fails ? 1 : 0);
