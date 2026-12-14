#!/usr/bin/env node
// Task Z — one 1440x900 hero screenshot per token, plus an in-page assertion that
// nothing the Shoal draws falls outside the plot rectangle.
//
//   node tools/shoal-shot.mjs <baseUrl> <outDir> <tag> [0xtoken] [theme] [waitForRings]
//
// `waitForRings` = a number of seconds to wait for a frame in which at least one trade ring is
// actually on screen, so the shot is taken at a moment there IS a ripple to see rather than at
// an arbitrary instant between trades. It never fabricates one: if no trade lands in that time
// the shot is taken anyway and the probe says `ringsAtShot: 0`.
//
// VANTAGE: headless Chrome on whatever box this runs on. That is NOT the owner's browser.
import puppeteer from 'puppeteer';
import { mkdirSync } from 'fs';

const base = process.argv[2] || 'http://127.0.0.1:5199/';
const out = process.argv[3] || 'shots/Z';
const tag = process.argv[4] || 'live';
const addr = (process.argv[5] || '').toLowerCase();
const theme = process.argv[6] || 'dark';
const waitRings = Number(process.argv[7] || 0);
mkdirSync(out, { recursive: true });

const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });
const p = await b.newPage();
await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await p.evaluateOnNewDocument((t) => { try { localStorage.setItem('apts-theme', t); } catch (e) {} }, theme);
const errs = [];
p.on('console', (m) => { if (m.type() === 'error') errs.push('console.error: ' + m.text()); });
p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
await p.goto(base + '#/live', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 6000));
if (addr) {
  const ok = await p.evaluate((a) => { const el = document.querySelector('.wrowb[data-focus="' + a + '"]'); if (!el) return false; el.click(); return true; }, addr);
  if (!ok) { console.log('NOT LISTED: ' + addr); await b.close(); process.exit(2); }
  await new Promise((r) => setTimeout(r, 3500));
}
let ringsAtShot = 0;
if (waitRings > 0) {
  ringsAtShot = await p.evaluate(async (ms) => {
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      await new Promise((r) => requestAnimationFrame(r));
      const g = window.__APTS_SHOAL__;
      if (g && g.rings > 0) return g.rings;
    }
    return 0;
  }, waitRings * 1000);
}
await p.screenshot({ path: `${out}/${tag}-full.png` });
const hero = await p.$('#hero');
if (hero) await hero.screenshot({ path: `${out}/${tag}-hero.png` });
const probe = await p.evaluate(() => {
  const g = window.__APTS_SHOAL__ || null;
  const cv = document.getElementById('shoal');
  return {
    sym: (document.querySelector('#tokhead .sym') || {}).textContent,
    chanceBig: !!document.querySelector('#chance .big'),
    chanceHtml: (document.getElementById('chance') || {}).innerHTML,
    canvas: cv ? { w: cv.getBoundingClientRect().width, h: cv.getBoundingClientRect().height } : null,
    shoal: g
  };
});
console.log(JSON.stringify({ ringsAtShot, ...probe }, null, 1));
console.log('CONSOLE ERRORS: ' + (errs.length ? errs.join(' | ') : 'none'));
await b.close();
