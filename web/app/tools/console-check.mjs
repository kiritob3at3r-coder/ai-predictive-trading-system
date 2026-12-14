#!/usr/bin/env node
// Console / page / request errors on all five pages, in both themes, for a given source.
//   QUERY='?mock=1' node tools/console-check.mjs http://127.0.0.1:8941/index.html
// VANTAGE: headless Chrome wherever this runs.
import puppeteer from 'puppeteer';
const base = process.argv[2] || 'http://127.0.0.1:8941/index.html';
const query = process.env.QUERY || '';
const pages = (process.env.PAGES || 'live,token,trader,accuracy,crews').split(',');
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const problems = [];
for (const theme of ['light', 'dark']) {
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(90000);
  await page.setViewport({ width: 1440, height: 900 });
  await page.evaluateOnNewDocument((t) => { try { localStorage.setItem('apts-theme', t); } catch (e) {} }, theme);
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`[${theme}] console.${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`[${theme}] pageerror: ${e.message}`));
  page.on('requestfailed', (r) => { const u = r.url(); if (!/fonts\.(googleapis|gstatic)/.test(u)) problems.push(`[${theme}] requestfailed: ${u} ${(r.failure() || {}).errorText}`); });
  for (const p of pages) {
    await page.goto(base + query + '#/' + p, { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, p === 'live' ? 4000 : 2000));
  }
  await page.close();
}
console.log(problems.length ? problems.join('\n') : `NO console errors, page errors or failed requests  (source ${query || 'live'}, 5 pages x 2 themes)`);
await browser.close();
process.exit(problems.length ? 1 : 0);
