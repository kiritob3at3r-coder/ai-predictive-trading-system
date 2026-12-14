#!/usr/bin/env node
/**
 * RULING 3.0 SECTION 8 — the browser check, on desktop and on mobile, with a screenshot per page.
 *
 * It is a checker, not a screenshot script: every rule in the ruling that a browser can decide is
 * decided here, so "verified" means something that can be re-run.
 *
 *   node tools/v3-check.mjs http://127.0.0.1:4173 shots-v3
 */
import puppeteer from 'puppeteer';
import { mkdirSync, writeFileSync } from 'node:fs';

const base = process.argv[2] || 'http://127.0.0.1:4173';
const out = process.argv[3] || 'shots-v3';
mkdirSync(out, { recursive: true });

const PAGES = (process.env.PAGES || 'live,token,scams,wallets,paper,accuracy,launchpads,howitworks').split(',');
const VIEWS = [{ k: 'desktop', w: 1280, h: 900 }, { k: 'mobile', w: 380, h: 780 }];

/* Section 1.1's banned vocabulary, as it would appear to a reader. Matched on the page's VISIBLE
 * text only - a code comment or an attribute is not something a test user reads. */
const BANNED = [
  [/\bcensus\b/i, 'the word "census"'],
  [/\bowner verdicts?\b/i, '"owner verdict"'],
  [/nothing is computed in the browser/i, '"nothing is computed in the browser"'],
  [/\bT-\d{1,3}\b/, 'a T-number'],
  [/\bW-\d/, 'a W rule id'],
  /* F-numbers are rule ids too, and the checker missed them: the Strategy lab shipped "every
   * launchpad token that passes F-1, F-3, F-4, F-5 and F-6" past a green check. */
  [/\bF-\d\b/, 'an F filter id'],
  [/\bR\d[a-z]?\b(?!\s*(?:pool|$))/, 'an R rule id'],
  [/\bSC-\d/, 'an SC rule id'],
  [/\bD-\d\b/, 'a D rule id'],
  [/\bOWNER_RULES\b/, 'OWNER_RULES'],
  [/\bruling \d/i, 'a ruling number'],
  [/\/home\/[a-z]/i, 'a file path'],
  [/\braw_swaps\b|\braw_transfers\b|\bwallet_scores\b|\bwallet_positions\b|\btoken_outcomes\b|\btoken_state_v\d\b|\btoken_fate\b/i, 'a database collection name'],
  /* ---- owner ruling 3.1 §4, added to the checker so §4.5 can actually be answered ---------- */
  /* §4.1: "Tokens are always shown with name and symbol plus the short address (0x1234…abcd),
   * never a bare '·167a'." The old watchlist printed the last four characters after a middle dot. */
  [/·\s?[0-9a-f]{4}\b/i, 'a bare address fragment like "·167a" instead of the short address'],
  /* §4.2: the exit rules by their internal names */
  [/\btp\d+_sl\d+_\d+h\b/i, 'an internal exit name like "tp100_sl50_24h"'],
  [/\bhold_\d+h\b/i, 'an internal exit name like "hold_1h"'],
  /* §4.3: "Arm descriptions name the checks, not 'safety check 1, 3, 4'." */
  [/safety check \d/i, '"safety check N" instead of what the check looks for'],
  /* carried from ruling 3.0's item 4: plain words, so no funding-graph shorthand */
  [/\bhop-1\b/i, '"hop-1"'],
  [/\bquintile\b/i, 'the word "quintile"'],
];
/* Section 7.3: no raw error text, and no placeholder that reads like a bug. */
const UGLY = [
  [/\bNaN\b/, '"NaN"'],
  [/\bundefined\b/, '"undefined"'],
  [/\bn\/a\b/i, '"n/a"'],
  [/\[object Object\]/, '"[object Object]"'],
  [/\bInfinity\b/, '"Infinity"'],
];

const problems = [];
const notes = [];
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });

for (const v of VIEWS) {
  const page = await browser.newPage();
  await page.setViewport({ width: v.w, height: v.h, deviceScaleFactor: 1 });
  const seen = [];
  page.on('console', (m) => { if (m.type() === 'error') seen.push(`console.error: ${m.text()}`); });
  page.on('pageerror', (e) => seen.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => { if (!/fonts\.(googleapis|gstatic)/.test(r.url())) seen.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`); });
  page.on('response', (r) => {
    const u = r.url();
    if (u.includes('/api/') && r.status() >= 400) seen.push(`api ${r.status()}: ${u.replace(base, '')}`);
  });

  for (const p of PAGES) {
    seen.length = 0;
    /*
     * 7.2 ASKS FOR FIRST CONTENT, AND I WAS MEASURING SETTLE TIME. The old number was the wait for
     * networkidle2 plus a fixed sleep, which is when the page STOPS changing - a different and much
     * later thing than when a reader first sees something. Live "took 5.4 s" by that measure while
     * painting in well under a second. This reads the browser's own first-contentful-paint entry.
     */
    await page.goto(`${base}/#/${p}`, { waitUntil: 'domcontentloaded' });
    const firstPaint = await page.evaluate(() => new Promise((resolve) => {
      const seen = performance.getEntriesByName('first-contentful-paint')[0];
      if (seen) return resolve(Math.round(seen.startTime));
      const obs = new PerformanceObserver((list) => {
        const e = list.getEntriesByName('first-contentful-paint')[0];
        if (e) { obs.disconnect(); resolve(Math.round(e.startTime)); }
      });
      obs.observe({ type: 'paint', buffered: true });
      setTimeout(() => { obs.disconnect(); resolve(null); }, 8000);
    }));
    /* then let it settle, so the content checks below see the finished page */
    await new Promise((r) => setTimeout(r, p === 'live' ? 4500 : 2600));

    const info = await page.evaluate(() => {
      const root = document.documentElement;
      const sec = document.querySelector('.page.on');
      const txt = (sec ? sec.innerText : '') + '\n' + (document.querySelector('header.top')?.innerText || '');
      const navs = [...document.querySelectorAll('.nav a')].map((a) => a.textContent.trim());
      const vis = (el) => !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      return {
        pageAttr: root.getAttribute('data-page'),
        ownerAttr: root.getAttribute('data-owner'),
        navs,
        text: txt,
        bannerCount: document.querySelectorAll('.rbanner').length,
        bannerText: document.querySelector('.rbanner')?.textContent.trim() || '',
        headerText: document.querySelector('header.top')?.innerText || '',
        docScrollW: document.documentElement.scrollWidth,
        docClientW: document.documentElement.clientWidth,
        ownerVisible: [...document.querySelectorAll('.owner-only, [data-verdict], input[type=password]')].filter(vis).length,
        /*
         * 7.3: "no empty table without a sentence saying why it is empty". So an empty table is
         * only a fault when nothing near it explains it - the panel it sits in is searched for a
         * sentence, which is where every one of these pages puts its explanation.
         */
        emptyTablesUnexplained: [...document.querySelectorAll('table')]
          .filter((t) => t.rows.length <= 1 && vis(t))
          .filter((t) => {
            const box = t.closest('.panel, details, section') || t.parentElement;
            const words = box ? (box.innerText || '').replace(/\s+/g, ' ') : '';
            return !/\b(no |none|nothing|not enough|yet|empty|waiting|has not|have not)\b/i.test(words);
          }).length,
        sectionEmpty: !!sec && sec.innerText.trim().length < 20,
        copyButtons: document.querySelectorAll('button[data-copy]').length,
      };
    });

    const tag = `${p} [${v.k}]`;
    // 1.5 - the banner, exactly once, on every page
    if (info.bannerCount !== 1) problems.push(`${tag}: the research banner appears ${info.bannerCount} times, expected once`);
    else if (!/Research tool, not financial advice\. Paper trading only\./.test(info.bannerText))
      problems.push(`${tag}: the banner reads "${info.bannerText}"`);
    // 1.3 - the header pills that had to go
    if (/6 agents/i.test(info.headerText)) problems.push(`${tag}: the header still says "6 agents"`);
    if (/\$\d/.test(info.headerText)) problems.push(`${tag}: the header still shows a dollar figure: ${info.headerText.replace(/\n/g, ' / ')}`);
    if (!/block|connect|reconnect/i.test(info.headerText)) problems.push(`${tag}: the header shows neither a block number nor a connection state`);
    // 1.2 - navigation, in the ruling's order, without Trader or Crews
    const want = ['Live', 'Token check', 'Scams', 'Wallets', 'Strategy lab', 'Accuracy', 'Launchpads', 'How it works'];
    if (info.navs.join('|') !== want.join('|')) problems.push(`${tag}: navigation is [${info.navs.join(', ')}], expected [${want.join(', ')}]`);
    // 1.4 - nothing owner-only on screen while locked
    if (info.ownerAttr !== '0') problems.push(`${tag}: the owner gate attribute is "${info.ownerAttr}", expected "0" while locked`);
    if (info.ownerVisible > 0) problems.push(`${tag}: ${info.ownerVisible} owner-only control(s) are visible while locked`);
    /* 1.1 - the vocabulary. "How it works" is exempt: the ruling moves the internal detail THERE,
     * so finding a filter id or a collection name on that page is the rule working, not failing. */
    for (const [re, what] of (p === 'howitworks' ? [] : BANNED)) {
      const m = info.text.match(re);
      if (m) problems.push(`${tag}: ${what} is on the page - "${info.text.slice(Math.max(0, m.index - 50), m.index + 60).replace(/\s+/g, ' ')}"`);
    }
    // 7.3 - no raw error text
    for (const [re, what] of UGLY) {
      const m = info.text.match(re);
      if (m) problems.push(`${tag}: ${what} is on the page - "${info.text.slice(Math.max(0, m.index - 50), m.index + 60).replace(/\s+/g, ' ')}"`);
    }
    if (info.sectionEmpty) problems.push(`${tag}: the page rendered almost nothing (${info.text.trim().length} characters)`);
    if (info.emptyTablesUnexplained) {
      problems.push(`${tag}: ${info.emptyTablesUnexplained} empty table(s) with nothing near them saying why (7.3)`);
    }
    // 7.2 - mobile must not scroll sideways, and must paint inside 3 s
    if (v.k === 'mobile' && info.docScrollW > info.docClientW + 1)
      problems.push(`${tag}: the page scrolls sideways - ${info.docScrollW}px of content in a ${info.docClientW}px viewport`);
    /* 7.2: first content within three seconds, measured as the browser reports it */
    if (firstPaint === null) problems.push(`${tag}: the browser never reported a first paint`);
    else if (firstPaint > 3000) problems.push(`${tag}: first content took ${(firstPaint / 1000).toFixed(2)} s, over the 3 s of 7.2`);
    else notes.push(`${tag}: first content at ${(firstPaint / 1000).toFixed(2)} s`);
    for (const s of seen) problems.push(`${tag}: ${s}`);

    await page.screenshot({ path: `${out}/${p}-${v.k}.png`, fullPage: v.k === 'desktop' });
  }
  await page.close();
}
await browser.close();

const report = [
  `ruling 3.0 browser check - ${PAGES.length} pages x ${VIEWS.length} viewports`,
  `base ${base}`,
  '',
  problems.length ? `PROBLEMS (${problems.length}):` : 'PROBLEMS: none',
  ...problems.map((p) => '  ' + p),
  '',
  notes.length ? `NOTES (${notes.length}):` : 'NOTES: none',
  ...notes.map((p) => '  ' + p),
].join('\n');
writeFileSync(`${out}/report.txt`, report + '\n');
console.log(report);
process.exit(problems.length ? 1 : 0);
