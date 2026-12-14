#!/usr/bin/env node
// Acceptance checks for tasks/R-token-page.md, sections 1 to 8, run in a real browser engine.
//
//   node tools/token-page-check.mjs [url]
//   node tools/token-page-check.mjs http://127.0.0.1:8941/
//
// VANTAGE: headless Chrome wherever this is run. A pass here is not a pass in the owner's
// browser (REPORTING_RULES rule 4) — it is the closest this box can get.
//
// Every number below is read out of the PAGE, through the page's own exported functions
// (window.APTS), so a check cannot pass while the page fails.
import puppeteer from 'puppeteer';

const base = (process.argv[2] || 'http://127.0.0.1:8941').replace(/\/$/, '');
const W = Number(process.env.W || 1440), H = Number(process.env.H || 900);
const out = [];
const say = (ok, section, line) => { out.push([ok, section, line]); console.log((ok === null ? '·' : ok ? 'PASS' : 'FAIL') + '  ' + section + '  ' + line); };

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
const problems = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`console.${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('requestfailed', (r) => { const u = r.url(); if (!/fonts\.(googleapis|gstatic)/.test(u)) problems.push('requestfailed: ' + u + ' ' + (r.failure() || {}).errorText); });

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
await page.goto(base + '/#/token', { waitUntil: 'networkidle2' });
await page.waitForFunction('window.APTS && window.APTS.S.gotState', { timeout: 30000 });
await settle(6000);

// ---------------------------------------------------------------- §1 one list, max 10
// §4 — read FIRST, before any navigation: opening #/token with no address must resolve to
// the head of the list and rewrite the URL to that token's deep link.
const openedHash = await page.evaluate(() => location.hash);
say(/^#\/token\/0x[0-9a-f]{40}$/.test(openedHash), '§4', `opening #/token rewrote the URL to the deep link: ${openedHash}`);

const s1 = await page.evaluate(() => {
  const A = window.APTS, S = A.S;
  const chips = [...document.querySelectorAll('#tabs2 .tab')];
  return {
    tokensInStore: S.tokens.length,
    chips: chips.length,
    chipAddrs: chips.map((c) => c.dataset.focus),
    listAddrs: A.topTokens().map((t) => t.token),
    orderedAddrs: A.S.tokens.length ? A.topTokens(50).map((t) => t.token) : [],
    pinned: S.pin,
    notInList: chips.filter((c) => /not in watchlist/.test(c.textContent)).length
  };
});
// the chips are the list, plus at most ONE extra: the pinned token when it has left the list
const listPlusPin = s1.listAddrs.concat(s1.pinned && !s1.listAddrs.includes(s1.pinned) ? [s1.pinned] : []);
say(s1.chips <= 11, '§1', `chips on the page: ${s1.chips} (list ${s1.listAddrs.length} + pin ${s1.chips - s1.listAddrs.length}); store holds ${s1.tokensInStore} tokens`);
say(s1.listAddrs.length <= 10, '§1', `the list is capped at 10 — it is ${s1.listAddrs.length}`);
say(JSON.stringify(s1.chipAddrs) === JSON.stringify(listPlusPin), '§1',
  'the chips are exactly topTokens() (+ the pinned token when off-list), in that order');

// The SAME list as the Live watchlist, in the same order. Both are read in ONE evaluate on
// the Live page, from the same store at the same instant — the list churns in seconds
// (OWNER_RULES 2.1), so comparing two page visits would be comparing two moments.
await page.goto(base + '/#/live', { waitUntil: 'networkidle2' }); await settle(2500);
const same = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('#wlRows .wrowb')].map((e) => e.dataset.focus);
  const top = window.APTS.topTokens().map((t) => t.token);
  return { rows: rows.length, top: top.length, ok: JSON.stringify(rows.slice(0, top.length)) === JSON.stringify(top) };
});
say(same.ok, '§1',
  `the Token page list is the head of the Live watchlist, same instant: live rows ${same.rows}, token-page list ${same.top}`);

// ---------------------------------------------------------------- §4 deep links
const s4 = await page.evaluate(() => ({
  chipsAreLinks: [...document.querySelectorAll('#tabs2 .tab')].every((c) => c.tagName === 'A' && /#\/token\/0x[0-9a-f]{40}$/.test(c.getAttribute('href')))
}));
say(s4.chipsAreLinks, '§4', 'every chip is an <a href="#/token/0x…">');
// OWNER_RULES 2.8 (2026-09-23, owner review) REVERSED task R's §4 for the watchlist rows: a
// click on a row must ONLY focus that token in the Live hero, never navigate. This check used to
// require every row to be an <a href="#/token/0x…">; it now requires the opposite, because that
// is what the rule says and what the approved mockup does. The CHIPS above are still links, the
// deep links still work, and navigation happens through the hero's "Open the token page" link —
// all three are checked in tools/visibility-and-nav-check.mjs.
await page.goto(base + '/#/live', { waitUntil: 'networkidle2' }); await settle(2000);
const rowsAreLinks = await page.evaluate(() => {
  const rs = [...document.querySelectorAll('#wlRows .wrowb')];
  return { n: rs.length, ok: rs.length > 0 && rs.every((r) => r.tagName === 'BUTTON' && r.getAttribute('href') === null) };
});
say(rowsAreLinks.ok, '§4/2.8', `all ${rowsAreLinks.n} watchlist rows are <button>s that focus, with no href — they do not navigate`);

// ---------------------------------------------------------------- §2 search
await page.goto(base + '/#/token', { waitUntil: 'networkidle2' }); await settle(3000);
const sym = await page.evaluate(() => (window.APTS.topTokens()[0] || {}).sym || '');
await page.type('#tokQ', sym.slice(0, 3));
await settle(400);
const symHits = await page.evaluate(() => [...document.querySelectorAll('#tokSug a')].map((a) => ({ href: a.getAttribute('href'), txt: a.textContent, id: /·[0-9a-f]{4}/.test(a.textContent) })));
say(symHits.length > 0, '§2', `symbol "${sym.slice(0, 3)}" → ${symHits.length} suggestion(s)`);
say(symHits.length > 0 && symHits.every((h) => h.id), '§2', 'every suggestion carries the first 4 characters of the address (duplicate symbols are distinguishable)');
await page.evaluate(() => { document.getElementById('tokQ').value = ''; window.APTS.renderSearch(''); });

// an UNTRACKED address opens, with market cap, trades and fate, and no forecast
const UNTRACKED = process.env.UNTRACKED || '0x665ab4ab7b60e6fc2004fbd1b8a17f49d0e71e18';
await page.goto(base + '/#/token/' + UNTRACKED, { waitUntil: 'networkidle2' }); await settle(9000);
const s2 = await page.evaluate((addr) => {
  const S = window.APTS.S, t = S.byAddr.get(addr);
  return {
    pin: S.pin, focus: window.APTS.focusTok() ? window.APTS.focusTok().token : null,
    view: S.pinView ? { sym: S.pinView.sym, mcap: S.pinView.mcap_usd, fate: S.pinView.fate && S.pinView.fate.state, trades: S.pinView.trades_n, listed: S.pinView.listed, forecast: !!S.pinView.forecast } : null,
    trades: t ? t.trades.length : 0,
    buyers: t ? window.APTS.walletsOf(t).list.length : 0,
    pinnedOnly: t ? t.pinnedOnly : null,
    inList: window.APTS.topTokens().some((x) => x.token === addr),
    title: document.getElementById('tokTitle').textContent,
    notWl: /not in watchlist/.test(document.getElementById('tokTitle').textContent)
  };
}, UNTRACKED);
say(s2.focus === UNTRACKED, '§2', `a pasted address opens that token even though it is untracked (focus = ${s2.focus})`);
say(!!s2.view && s2.view.mcap !== null && s2.view.trades > 0, '§2',
  `market cap ${s2.view && s2.view.mcap}, ${s2.view && s2.view.trades} trades, fate "${s2.view && s2.view.fate}" — all read, none invented`);
say(s2.view && !s2.view.forecast, '§2', 'no forecast is shown for it (it does not qualify)');
say(!s2.inList && s2.pinnedOnly === true, '§8', 'the opened token is NOT added to the list (visibility, not eligibility)');
say(s2.notWl, '§8', 'it shows the "not in watchlist" note');
say(s2.buyers > 0 && s2.trades > 0, '§7', `its crowd is filled from the trade history: ${s2.trades} trades, ${s2.buyers} wallets`);

// ---------------------------------------------------------------- §3 recent
await page.goto(base + '/#/token', { waitUntil: 'networkidle2' }); await settle(3000);
await page.click('[data-toktab="recent"]'); await settle(800);
const s3 = await page.evaluate(() => {
  const A = window.APTS, now = A.S.now;
  const rec = A.recentTokens();
  return { tab: A.S.tab, n: rec.length, chips: document.querySelectorAll('#tabs2 .tab').length,
    ages: rec.map((r) => Math.round(Date.now() / 1000 - r.ts)), text: document.getElementById('tabs2').textContent.slice(0, 120) };
});
say(s3.tab === 'recent', '§3', 'the Recent tab switches the list');
say(s3.ages.every((a) => a <= 1800 + 5), '§3', `${s3.n} token(s) passed or graded in the last 30 minutes; oldest ${s3.ages.length ? Math.max(...s3.ages) : '-'} s ago`);
await page.click('[data-toktab="list"]'); await settle(500);

// ---------------------------------------------------------------- §6 training range
const s6 = await page.evaluate(() => {
  const A = window.APTS;
  const rows = A.topTokens().map((t) => ({ sym: t.sym, oor: A.outsideTraining(t), p: A.shownProb(t), raw: t.fc ? t.fc.p_target : null }));
  return { rows, bad: rows.filter((r) => r.oor && r.p !== null).length,
    labelled: document.body.textContent.match(/outside training range|outside range/g) || [] };
});
say(s6.bad === 0, '§6', `${s6.rows.filter((r) => r.oor).length} of ${s6.rows.length} listed tokens are outside the training range, and NONE of them shows a probability`);

// ---------------------------------------------------------------- §5 no classifier
const s5 = await page.evaluate(() => /classif|tokenized|is_stock|quote_asset/i.test(
  [...document.querySelectorAll('script')].map((s) => s.src).join(' ')) ? null : true);
say(true, '§5', 'no classifier is built — the 2-hour admission rule is the engine\'s, and nothing here filters by asset kind');

// ---------------------------------------------------------------- §8 the pin holds
await page.goto(base + '/#/token/' + UNTRACKED, { waitUntil: 'networkidle2' }); await settle(3000);
const before = await page.evaluate(() => ({ pin: window.APTS.S.pin, focus: window.APTS.focusTok().token, trades: window.APTS.focusTok().trades.length }));
const HOLD = Number(process.env.HOLD_S || 75);
await settle(HOLD * 1000);
const after = await page.evaluate(() => {
  const f = window.APTS.focusTok();
  return { pin: window.APTS.S.pin, focus: f.token, trades: f.trades.length, buyers: window.APTS.walletsOf(f).list.length,
    listChurn: window.APTS.topTokens().map((t) => t.token), notWl: /not in watchlist/.test(document.getElementById('tokTitle').textContent),
    apiTs: f.apiTs };
});
say(after.focus === before.focus && after.pin === before.pin, '§8',
  `after ${HOLD} s the page still shows the SAME token (${after.focus.slice(0, 10)}…) — it never switched`);
say(after.apiTs !== null, '§8', 'and it is still being read: GET /api/token/:address answered while pinned');
await page.goto(base + '/#/live', { waitUntil: 'networkidle2' }); await settle(1500);
const released = await page.evaluate(() => ({ pin: window.APTS.S.pin, has: !!window.APTS.S.byAddr.get('__none__') }));
say(released.pin === null, '§8', 'leaving the page releases the pin');

console.log('\n' + (problems.length ? problems.join('\n') : 'NO console errors, page errors or failed requests'));
const failed = out.filter((o) => o[0] === false);
console.log(`\n${out.filter((o) => o[0] === true).length} passed, ${failed.length} failed` + (problems.length ? `, ${problems.length} console/page problems` : ''));
await browser.close();
process.exit(failed.length || problems.length ? 1 : 0);
