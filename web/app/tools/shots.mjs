// Screenshot + console-error harness. Usage: node tools/shots.mjs <baseUrl> [outDir]
import puppeteer from 'puppeteer';
import { mkdirSync } from 'fs';

const base = process.argv[2] || 'http://127.0.0.1:8899/index.html';
const out = process.argv[3] || 'shots';
mkdirSync(out, { recursive: true });
const sizes = [[1280, 800], [1440, 900], [1920, 1080]];
const themes = ['light', 'dark'];
const pages = (process.env.PAGES || 'live,token,trader,accuracy,crews').split(',');
const query = process.env.QUERY || '?mock=1';

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });
let problems = [];
for (const [w, h] of sizes) {
  for (const theme of themes) {
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
    await page.evaluateOnNewDocument((t) => { try { localStorage.setItem('apts-theme', t); } catch (e) {} }, theme);
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`[${w}x${h} ${theme}] console.${m.type()}: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`[${w}x${h} ${theme}] pageerror: ${e.message}`));
    page.on('requestfailed', (r) => { const u = r.url(); if (!/fonts\.(googleapis|gstatic)/.test(u)) problems.push(`[${w}x${h} ${theme}] requestfailed: ${u} ${r.failure()?.errorText}`); });
    for (const p of pages) {
      await page.goto(base + query + '#/' + p, { waitUntil: 'networkidle2' });
      await new Promise((r) => setTimeout(r, p === 'live' ? 4000 : 2500));
      await page.screenshot({ path: `${out}/${p}-${w}x${h}-${theme}.png` });
    }
    // sanity: the dashboard must have drawn real numbers, not placeholders everywhere
    if (w === 1440 && theme === 'dark') {
      await page.goto(base + query + '#/live', { waitUntil: 'networkidle2' });
      await new Promise((r) => setTimeout(r, 3500));
      const probe = await page.evaluate(() => ({
        block: document.getElementById('blk').textContent,
        equity: document.getElementById('eqTop').textContent,
        chance: (document.querySelector('#chance .big') || {}).textContent,
        rows: document.querySelectorAll('#wlRows .wrowb').length,
        feed: document.querySelectorAll('#feedp .feed li').length,
        agents: document.querySelectorAll('#agents .arow').length,
        eq: document.querySelectorAll('#why .eq .term').length,
        chips: document.querySelectorAll('#why .chk').length,
        links: Array.from(document.querySelectorAll('a.lk')).slice(0, 4).map((a) => a.href)
      }));
      console.log('PROBE ' + JSON.stringify(probe, null, 1));
    }
    await page.close();
  }
}
await browser.close();
console.log(problems.length ? 'PROBLEMS:\n' + problems.join('\n') : 'NO console errors, page errors or failed requests.');
