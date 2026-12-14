#!/usr/bin/env node
// Task R §8's acceptance test, the one that cannot be faked: open a token that IS currently
// listed, wait for the watchlist to drop it (60 s of quiet, OWNER_RULES 2.1), and prove the
// page still shows THAT token, still updating, now with the "not in watchlist" note.
//
//   node tools/pin-check.mjs [url] [budgetS]
//   node tools/pin-check.mjs http://127.0.0.1:8941 420
//
// The eviction is NOT simulated. `/api/state` is polled from here, straight from the running
// trader, and the moment the token disappears from its `tokens` list is the moment the
// assertions are made. If no token happens to be evicted inside the budget the run reports
// that it could NOT reproduce the eviction and fails loudly, rather than passing on silence.
//
// VANTAGE: headless Chrome on this box + the trader's own REST on 127.0.0.1:7812.
import puppeteer from 'puppeteer';

const base = (process.argv[2] || 'http://127.0.0.1:8941').replace(/\/$/, '');
const budgetS = Number(process.argv[3] || 420);
const api = process.env.API || 'http://127.0.0.1:7812';

const state = async () => (await fetch(api + '/api/state?paths=0')).json();
const listedSet = (st) => new Set((st.tokens || []).map((t) => t.token));

let st = await state();
if (!(st.tokens || []).length) { console.log('FAIL: nothing is listed right now, so there is nothing to pin'); process.exit(1); }

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));

const read = () => page.evaluate(() => {
  const A = window.APTS, S = A.S, f = A.focusTok();
  return {
    pin: S.pin, focus: f ? f.token : null, sym: f ? f.sym : null,
    listedFlag: f ? f.listed : null, pinnedOnly: f ? f.pinnedOnly : null,
    trades: f ? f.trades.length : 0, wallets: f ? A.walletsOf(f).list.length : 0,
    apiTs: f ? f.apiTs : null, mcap: f ? f.mcap_usd : null,
    inList: A.topTokens().some((t) => t.token === S.pin),
    notWl: /not in watchlist/.test(document.getElementById('tokTitle').textContent),
    oor: f ? A.outsideTraining(f) : null, shownP: f ? A.shownProb(f) : null,
    titleHasPct: /\d+% chance/.test(document.getElementById('tokTitle').textContent)
  };
});

// The quietest listed token is the one nearest the 60 s quiet rule. It may start trading
// again — the chain does not take instructions — so if the pinned token is still listed
// after RETARGET_S the tool re-pins the current quietest one and keeps going. Every target
// is PINNED WHILE LISTED, which is the condition the acceptance test requires.
const RETARGET_S = Number(process.env.RETARGET_S || 90);
const quietest = (s) => (s.tokens || []).slice().sort((a, b) => (a.trades_60s || 0) - (b.trades_60s || 0))[0];

let target = null, before = null, pinnedAt = 0, evictedAt = null, atEviction = null, after = null;
async function retarget() {
  st = await state().catch(() => st);
  const c = quietest(st);
  if (!c) return false;
  target = c;
  await page.goto(base + '/#/token/' + target.token, { waitUntil: 'networkidle2' });
  await page.waitForFunction('window.APTS && window.APTS.S.gotState', { timeout: 30000 });
  await new Promise((r) => setTimeout(r, 4000));
  before = await read();
  pinnedAt = Date.now();
  console.log(`pinned ${target.sym} ${target.token} (trades_60s=${target.trades_60s}, listed on the page: ${before.listedFlag}) — ${JSON.stringify(before)}`);
  // The acceptance test is "open a token that is CURRENTLY LISTED, then wait for it to
  // leave". A token can be evicted in the seconds between choosing it and opening it, and
  // that is a different (weaker) test — so it does not count, and another is chosen.
  return before.focus === target.token && before.listedFlag === true && before.inList === true;
}
let tries = 0;
while (!(await retarget())) {
  if (++tries > 12) { console.log('FAIL: could not pin a token while it was still listed'); await browser.close(); process.exit(1); }
  console.log('  it had already left the list before the page opened — choosing another');
  await new Promise((r) => setTimeout(r, 4000));
}

const t0 = Date.now();
while ((Date.now() - t0) / 1000 < budgetS) {
  await new Promise((r) => setTimeout(r, 5000));
  st = await state().catch(() => st);
  const listed = listedSet(st).has(target.token);
  const now = await read();
  if (!listed && evictedAt === null) {
    evictedAt = Math.round((Date.now() - pinnedAt) / 1000);
    atEviction = now;
    console.log(`+${evictedAt}s  the trader no longer lists ${target.sym} —`, JSON.stringify(now));
  }
  if (evictedAt !== null && (Date.now() - pinnedAt) / 1000 > evictedAt + 30) { after = now; break; }
  if (evictedAt === null && (Date.now() - pinnedAt) / 1000 > RETARGET_S) {
    console.log(`  ${target.sym} is still listed after ${RETARGET_S}s (it traded again) — re-pinning the current quietest token`);
    if (!(await retarget())) break;
  }
}

const ok = [];
const check = (c, line) => { ok.push(c); console.log((c ? 'PASS' : 'FAIL') + '  ' + line); };
if (evictedAt === null) {
  console.log(`FAIL: no pinned token was evicted inside the ${budgetS}s budget — the eviction could not be reproduced in this run, so nothing is proven`);
  await browser.close(); process.exit(1);
}
after = after || atEviction;
const heldS = Math.round((Date.now() - pinnedAt) / 1000);
check(after.focus === target.token && after.pin === target.token, `it still shows the SAME token ${after.sym} — never disappeared, never switched (${heldS}s after opening, ${heldS - evictedAt}s after the eviction)`);
check(after.notWl, 'it shows the "not in watchlist" note');
check(after.apiTs !== null && after.apiTs > (before.apiTs || 0), 'it is still being read live — GET /api/token/:address answered after the eviction');
check(after.trades >= before.trades && after.trades > 0, `its trade history is intact and still filling: ${before.trades} -> ${after.trades} trades, ${after.wallets} wallets`);
check(!after.inList, 'it is NOT re-added to the list — pinning changed visibility, not eligibility');
check(after.oor !== true || (after.shownP === null && !after.titleHasPct), `training range: outside=${after.oor}; no probability is shown when it is outside`);
check(problems.length === 0, problems.length ? 'page errors: ' + problems.join(' | ') : 'no page errors');

await browser.close();
const bad = ok.filter((x) => !x).length;
console.log(bad ? `\n${bad} check(s) failed` : '\nall checks passed');
process.exit(bad ? 1 : 0);
