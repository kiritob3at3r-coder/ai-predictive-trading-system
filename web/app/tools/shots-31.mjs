/**
 * OWNER RULING 3.1 §7 — "one screenshot per page (desktop and mobile)".
 *
 * Taken against the LIVE site at the end of the run, so the pictures in the report are the pages as
 * they actually stand rather than a staging build from earlier. It also re-reads each page for the
 * things §3.1 removed and §4 forbids, so a screenshot cannot quietly show something the checker
 * would have failed.
 */
import puppeteer from 'puppeteer';
import { mkdirSync } from 'node:fs';

const BASE = process.env.BASE || 'https://ai.reaktor.fun';
const DIR = process.env.DIR || 'shots-31-final';
mkdirSync(DIR, { recursive: true });

const PAGES = ['live', 'token', 'scams', 'wallets', 'paper', 'accuracy', 'launchpads', 'howitworks'];
const GONE = [/\bScout\b/, /\bVetoed\b/, /Accuracy v2/, /\bAUC\b/, /Paper bankroll/i,
  /never been built/i, /·\s?[0-9a-f]{4}\b/i, /\btp\d+_sl\d+_\d+h\b/, /safety check \d/i];
const UGLY = [/\bNaN\b/, /\bundefined\b/, /\[object Object\]/, /\bInfinity\b/];

const problems = [];
const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
for (const [kind, w, h] of [['desktop', 1280, 1400], ['mobile', 380, 820]]) {
  for (const page of PAGES) {
    const p = await b.newPage();
    await p.setViewport({ width: w, height: h });
    p.on('pageerror', (e) => problems.push(`${page} ${kind} pageerror: ${e.message}`));
    try {
      await p.goto(`${BASE}/#/${page}`, { waitUntil: 'networkidle2' });
      await new Promise((r) => setTimeout(r, page === 'live' ? 13000 : 10000));
      const t = await p.evaluate(() => (document.querySelector('.page.on') || {}).innerText || '');
      for (const re of (page === 'howitworks' ? UGLY : [...GONE, ...UGLY])) {
        const m = t.match(re);
        if (m) problems.push(`${page} ${kind}: "${m[0]}" is on the page`);
      }
      const wide = await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      if (wide) problems.push(`${page} ${kind}: scrolls sideways`);
      await p.screenshot({ path: `${DIR}/${page}-${kind}.png`, fullPage: kind === 'desktop' });
      process.stdout.write(`  ${page}-${kind} `);
    } catch (e) { problems.push(`${page} ${kind}: ${e.message}`); }
    await p.close();
  }
  console.log('');
  /* the request limit is 60 a minute per IP and eight pages spend most of it */
  if (kind === 'desktop') await new Promise((r) => setTimeout(r, 66000));
}
await b.close();
console.log('\n' + (problems.length ? 'PROBLEMS:\n  ' + problems.join('\n  ') : 'PROBLEMS: none'));
process.exit(problems.length ? 1 : 0);
