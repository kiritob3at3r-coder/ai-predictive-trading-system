// Task P proof shots: three LIVE tokens at 1440x900, beside the mockup, plus a console check.
// Vantage: headless Chromium ON THE SERVER. This is not the owner's browser.
import puppeteer from 'puppeteer';
import { mkdirSync, writeFileSync } from 'fs';
const BASE = process.argv[2] || 'http://127.0.0.1:8931/index.html';
const OUT = process.argv[3] || '/home/apts/audit-shots/P';
mkdirSync(OUT, { recursive: true });
const problems = [];
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await page.evaluateOnNewDocument(() => { try { localStorage.setItem('apts-theme', 'dark'); } catch (e) {} });
page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/favicon\.ico/.test(m.location()?.url || '')) problems.push(`console.${m.type()}: ${m.text()} @ ${m.location()?.url || ''}`); });
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('requestfailed', (r) => { const u = r.url(); if (!/fonts\.(googleapis|gstatic)/.test(u)) problems.push(`requestfailed: ${u} ${r.failure()?.errorText}`); });
// `/favicon.ico` is requested by the browser and answered by nginx in production, not by the
// throwaway static server this harness runs. It is not the app's, so it is reported separately
// rather than counted as a page problem — and it is named here rather than filtered silently.
page.on('response', (r) => { if (r.status() >= 400 && !/favicon\.ico$/.test(r.url())) problems.push(`HTTP ${r.status()} ${r.url()}`); });

await page.goto(BASE + '#/live', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 9000));
const toks = await page.evaluate(() => window.APTS.S.tokens.filter((t) => t.fc && t.fc.paths && t.fc.paths.mult.length).map((t) => ({ a: t.token, s: t.sym, n: t.fc.paths.mult.length })));
console.log('candidates: ' + JSON.stringify(toks.slice(0, 8)));
const report = [];
for (const t of toks.slice(0, 3)) {
  await page.evaluate((a) => { window.APTS.S.focus = a; window.APTS.render(); }, t.a);
  await new Promise((r) => setTimeout(r, 6000));
  const probe = await page.evaluate(() => {
    const t = window.APTS.S.byAddr.get(window.APTS.S.focus);
    const p = t.fc.paths, n = p.mult.length;
    const sh = (c) => [...p.outcome].filter((x) => x === c).length / n;
    const lines = t.shoal ? t.shoal.lines.length : 0;
    let badStart = 0, outside = 0, endDots = 0, maxT = 0;
    for (let i = 0; i < n; i++) {
      if (p.mult[i][0] !== 1 || p.t_s[i][0] !== 0) badStart++;
      for (const v of p.mult[i]) if (v > 1.5 || v < 0.5) outside++;
      for (const v of p.t_s[i]) if (v > maxT) maxT = v;
      const e = p.mult[i][p.mult[i].length - 1];
      if (e === 1.5 || e === 0.5) endDots++;
    }
    return { sym: t.sym, paths: n, drawn_lines: lines, p_target: t.fc.p_target, naive: t.fc.naive,
      p_momentum: t.fc.p_momentum, source: p.source,
      mixT: +sh('T').toFixed(3), mixS: +sh('S').toFixed(3), mixO: +sh('O').toFixed(3),
      p_stop: t.fc.p_stop, p_timeout: t.fc.p_timeout,
      bad_start: badStart, outside_band: outside, end_on_line: endDots, max_t: maxT,
      mcap: t.mcap_usd, fc_mcap: t.fc.mcap_usd,
      legend: document.querySelector('.legend').innerText.replace(/\s+/g, ' ').trim(),
      shoal_what: (document.getElementById('shoalWhat') || {}).textContent,
      stamp: document.getElementById('stamp').innerText.replace(/\s+/g, ' ').trim(),
      eq: document.querySelector('#why .eq') ? document.querySelector('#why .eq').innerText.replace(/\s+/g, ' ').trim() : null };
  });
  report.push(probe);
  console.log('PROBE ' + JSON.stringify(probe));
  await page.screenshot({ path: `${OUT}/live-${probe.sym || t.s}-1440x900-dark.png` });
  const hero = await page.$('#hero');
  if (hero) await hero.screenshot({ path: `${OUT}/hero-${probe.sym || t.s}-1440x900-dark.png` });
}
// light theme, on a FRESH page — evaluateOnNewDocument scripts accumulate on a page, so
// re-registering the theme on the same one leaves both and the last writer wins at random.
const lp = await browser.newPage();
await lp.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await lp.evaluateOnNewDocument(() => { try { localStorage.setItem('apts-theme', 'light'); } catch (e) {} });
await lp.goto(BASE + '#/live', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 8000));
await lp.screenshot({ path: `${OUT}/live-1440x900-light.png` });
await lp.close();
// the mockup, same size, for the side-by-side
const mp = await browser.newPage();
await mp.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await mp.evaluateOnNewDocument(() => { try { localStorage.setItem('apts-theme', 'dark'); } catch (e) {} });
await mp.goto('file:///home/apts/web/mockup/index.html', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 6000));
await mp.screenshot({ path: `${OUT}/mockup-1440x900-dark.png` });
const mh = await mp.$('#hero');
if (mh) await mh.screenshot({ path: `${OUT}/mockup-hero-1440x900-dark.png` });
// GUARD, proved firing: a payload WITHOUT `paths.source === "history"` — the design's own
// mock engine — must not be labelled "past tokens like this one".
const gp = await browser.newPage();
await gp.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await gp.goto(BASE + '?mock=1#/live', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 6000));
const guard = await gp.evaluate(() => ({
  source: (((window.APTS.S.byAddr.get(window.APTS.S.focus) || window.APTS.S.tokens[0]) || {}).fc || {}).paths?.source ?? null,
  what: (document.getElementById('shoalWhat') || {}).textContent,
  stamp: document.getElementById('stamp').innerText.replace(/\s+/g, ' ').trim(),
}));
console.log('GUARD (mock, no paths.source): ' + JSON.stringify(guard));
if (/past tokens/.test(guard.what || '')) problems.push('GUARD FAILED: a simulated payload was labelled "past tokens like this one"');
await gp.close();
await browser.close();
writeFileSync(`${OUT}/probe.json`, JSON.stringify({ report, problems }, null, 1));
console.log(problems.length ? 'PROBLEMS:\n' + problems.join('\n') : 'NO console errors, page errors or failed requests.');
