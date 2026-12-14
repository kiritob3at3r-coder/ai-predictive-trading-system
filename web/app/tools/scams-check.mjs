#!/usr/bin/env node
/**
 * R3 Section 7.4, verified by REAL USE: type, paste, select, wait two minutes, reload data.
 *
 *   node tools/scams-check.mjs http://127.0.0.1:4173
 *
 * Shaped by the same bug as the Launchpads check: main.js calls render() about twice a second, so
 * these checks are about SURVIVAL over real time, not about one paint. One 120 s wait covers every
 * "wait 2 minutes" clause at once.
 *
 * The verdict POST is driven for real, against the real append-only file, because a write path that
 * has only been checked with a stub has not been checked. Its note says it came from this check so
 * the owner can see why the entry is there.
 *
 * The owner secret is read from its file and never printed.
 */
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';

const base = process.argv[2] || 'http://127.0.0.1:4173';
const SECRET_FILE = process.env.APTS_LAUNCHPADS_SECRET_FILE || '/var/lib/apts/launchpads-owner-secret';
const WAIT_MS = Number(process.env.WAIT_MS || 120000);
const secret = readFileSync(SECRET_FILE, 'utf8').trim();

const TYPED_NOTE = 'typed note that must survive two minutes';
const PASTE_NOTE = 'pasted-note-value';

let pass = 0, fail = 0;
const check = (ok, label, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${label}${extra ? '  ' + extra : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${extra ? '  ' + extra : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
page.setDefaultNavigationTimeout(90000);
await page.setViewport({ width: 1700, height: 1100 });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });

const cdp = await page.target().createCDPSession();
const pasteInto = async (sel, text) => {
  await page.focus(sel);
  await page.$eval(sel, (el) => el.setSelectionRange(0, el.value.length));
  await cdp.send('Input.insertText', { text });
};
const valueOf = (sel) => page.$eval(sel, (el) => el.value);

console.log(`page: ${base}/#/scams`);
await page.goto(base + '/#/scams', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#sc-list table.sc-tbl tbody tr', { timeout: 60000 });
console.log('the list loaded\n');

console.log('## the page renders what Section 7.1 asks for');
const head = await page.$eval('#sc-root', (r) => r.innerText);
const rows = await page.$$eval('#sc-list table.sc-tbl tr[data-openrow]', (t) => t.length);
check(rows === 100, '7.1 the latest 100 SCAM tokens are listed', `${rows} rows`);
const addrs = await page.$$eval('#sc-list tr[data-openrow] td.mono a', (a) => a.map((x) => x.textContent.trim()));
check(addrs.length === 100 && addrs.every((a) => /^0x[0-9a-f]{40}$/.test(a)),
  '1.3 every token address prints IN FULL', `${addrs.length} full addresses, e.g. ${addrs[0]}`);
const gmgns = await page.$$eval('#sc-list tr[data-openrow] a[href*="gmgn.ai"]', (a) => a.length);
const expl = await page.$$eval('#sc-list tr[data-openrow] a[href*="etherscan"]', (a) => a.length);
check(gmgns === 100 && expl === 100, '7.1 a gmgn link and an explorer link on every row', `${gmgns} gmgn, ${expl} explorer`);
check(/SCAM tokens/.test(head) && /NOT SCAM/.test(head), 'the totals are stated', '');

console.log('\n## SELECT: the scam-type filter and the order (a real select, and it reloads)');
await page.select('#sc-type', 'CLUSTER_DUMP');
await page.waitForFunction(() => document.querySelector('#sc-list p') && /CLUSTER_DUMP/.test(document.querySelector('#sc-list p').textContent), { timeout: 30000 });
const cdRows = await page.$$eval('#sc-list tr[data-openrow]', (t) => t.length);
const cdTypes = await page.$$eval('#sc-list tr[data-openrow] td:nth-child(4)', (t) => t.map((x) => x.textContent));
check(cdRows > 0 && cdTypes.every((x) => /CLUSTER_DUMP/.test(x)),
  'selecting a scam type filters to exactly that type', `${cdRows} rows, all CLUSTER_DUMP`);
await page.select('#sc-order', 'labelled');
await page.waitForFunction(() => /most recently labelled/.test(document.querySelector('#sc-list p').textContent), { timeout: 30000 });
check(true, 'selecting the order reloads and the page SAYS which order it is showing');
await page.select('#sc-type', '');
await page.select('#sc-order', 'launch');
await page.waitForFunction(() => document.querySelectorAll('#sc-list tr[data-openrow]').length === 100, { timeout: 30000 });

console.log('\n## evidence opens, and 7.2 puts verdict buttons on every row');
await page.click('#sc-list tr[data-openrow]');
await page.waitForSelector('#sc-list tr.sc-detail', { timeout: 15000 });
const det = await page.$eval('#sc-list tr.sc-detail', (d) => d.innerText);
check(/removal transaction|created by a factory|cluster|minted/i.test(det), 'the open row shows its rule evidence',
  det.split('\n').slice(0, 2).join(' / ').slice(0, 90));
check(/enter the owner secret/.test(det), 'before unlocking, the row says the secret is needed (no silent buttons)');

console.log('\n## TYPE the owner secret, then PASTE and TYPE into the note');
await page.click('#sc-secret');
await page.type('#sc-secret', secret, { delay: 2 });
await page.click('#sc-unlock');
await page.waitForFunction(() => /unlocked/.test(document.getElementById('sc-lockstate').textContent), { timeout: 15000 });
check(await page.$eval('#sc-secret', (e) => e.value === ''), 'the secret field is cleared after unlocking (never left on screen)');
await page.waitForSelector('#sc-list button[data-verdict="correct"]', { timeout: 15000 });
const nbuttons = await page.$$eval('#sc-list button[data-verdict]', (b) => b.length);
check(nbuttons >= 2, '7.2 correct / wrong buttons appear on the open row', `${nbuttons} buttons`);

const noteSel = '#sc-list input[data-note]';
await page.focus(noteSel);
await page.type(noteSel, TYPED_NOTE, { delay: 3 });
check(await valueOf(noteSel) === TYPED_NOTE, 'TYPE into the note works');
await pasteInto(noteSel, PASTE_NOTE);
check(await valueOf(noteSel) === PASTE_NOTE, 'PASTE into the note works (select-all then insert, as a real paste does)');
await page.focus(noteSel);
await page.$eval(noteSel, (el) => el.setSelectionRange(0, el.value.length));
await page.type(noteSel, TYPED_NOTE, { delay: 3 });
check(await valueOf(noteSel) === TYPED_NOTE, 'SELECT-ALL then retype replaces it');

console.log(`\n## WAIT ${WAIT_MS / 1000}s — render() runs about twice a second through all of it (1.31.1(c))`);
const t0 = Date.now();
await sleep(WAIT_MS);
console.log(`  waited ${((Date.now() - t0) / 1000).toFixed(0)}s`);
check(await valueOf(noteSel) === TYPED_NOTE, 'the typed note SURVIVED two minutes', '');
check(await page.$eval('#sc-lockstate', (e) => /unlocked/.test(e.textContent)), 'the unlock survived two minutes');
check(await page.$$eval('#sc-list button[data-verdict]', (b) => b.length) >= 2, 'the verdict buttons survived two minutes');
check(await page.$eval('#sc-type', (e) => e.value) === '' && await page.$eval('#sc-order', (e) => e.value) === 'launch',
  'the filter and order selections survived two minutes');
check(!!(await page.$('#sc-list tr.sc-detail')), 'the open row stayed open for two minutes');

console.log('\n## RELOAD the data — the owner state must survive that too');
const openTok = await page.$eval('#sc-list tr.sc-detail', (d) => d.previousElementSibling.dataset.openrow);
await page.click('#sc-refresh');
await page.waitForFunction(() => document.querySelectorAll('#sc-list tr[data-openrow]').length === 100, { timeout: 30000 });
await sleep(1500);
check(await page.$eval('#sc-lockstate', (e) => /unlocked/.test(e.textContent)), 'the unlock survived a data reload');
check(await valueOf(noteSel) === TYPED_NOTE, 'the typed note survived a data reload');
check(await page.$eval('#sc-list tr.sc-detail', (d) => d.previousElementSibling.dataset.openrow) === openTok,
  'the same row is still open after a reload', openTok);

console.log('\n## 7.3 the review sample');
await page.click('#sc-tab-sample');
await page.waitForFunction(() => /Review sample/.test(document.getElementById('sc-list').innerText), { timeout: 30000 });
await page.waitForSelector('#sc-list table.sc-tbl tbody tr', { timeout: 30000 });
const sTxt = await page.$eval('#sc-list', (e) => e.innerText);
check(/seed \d+/.test(sTxt), '7.3 the seed is SHOWN on the page', (sTxt.match(/seed \d+[^.]*/) || [''])[0].slice(0, 70));
const groups = await page.$$eval('#sc-list h3', (h) => h.map((x) => x.innerText));
check(groups.length === 3, '7.3 three groups', groups.join(' | '));
const perGroup = await page.$$eval('#sc-list table.sc-tbl', (t) => t.map((x) => x.querySelectorAll('tr[data-openrow]').length));
check(perGroup.length === 3 && perGroup.every((n) => n === 20), '7.3 twenty tokens in each group', perGroup.join(' / '));
check(/labelled RUG/.test(sTxt) && /another scam type/.test(sTxt) && /labelled NOT SCAM/.test(sTxt),
  '7.3 the three groups are RUG, other scam types, and NOT SCAM');
// a NOT SCAM row must still show WHY it is not a scam, or the sample cannot be judged
await page.click('#sc-list table.sc-tbl:nth-of-type(3) tr[data-openrow]');
await page.waitForSelector('#sc-list tr.sc-detail', { timeout: 15000 });
const nsDet = await page.$eval('#sc-list tr.sc-detail', (d) => d.innerText);
check(/R-3 rug/.test(nsDet) && /SC-4 cluster/.test(nsDet), 'a NOT SCAM row shows each rule\'s own result, not just an absence',
  (nsDet.match(/R-3 rug[^\n]*/) || [''])[0].slice(0, 80));
check(!/\[object Object\]/.test(nsDet), 'no "[object Object]" anywhere in the evidence');
check(await page.$$eval('#sc-list tr.sc-detail button[data-verdict]', (b) => b.length) >= 2,
  '7.3 the sample rows carry verdict buttons too');

console.log('\n## the verdict actually APPENDS (the real write path, against the real file)');
const before = await (await fetch(base + '/api/scams/sample')).json();
const tok = await page.$eval('#sc-list tr.sc-detail', (d) => d.previousElementSibling.dataset.openrow);
const nsel = '#sc-list tr.sc-detail input[data-note]';
await page.focus(nsel);
await page.type(nsel, 'recorded by tools/scams-check.mjs (acceptance check, real use)', { delay: 1 });
await page.click('#sc-list tr.sc-detail button[data-verdict="correct"]');
await page.waitForFunction(() => /recorded:/.test(document.getElementById('sc-msg').textContent), { timeout: 30000 });
const msg = await page.$eval('#sc-msg', (e) => e.textContent);
check(/recorded:/.test(msg), 'the page confirms the verdict was recorded', msg.slice(0, 95));
const after = await (await fetch(base + '/api/scams/sample')).json();
const had = Object.keys(before.verdicts || {}).length, has = Object.keys(after.verdicts || {}).length;
check((after.verdicts || {})[tok], 'the verdict is readable back from the append-only file', `tokens with verdicts ${had} -> ${has}`);
// append, never overwrite: a second verdict on the same token must not replace the first
const r2 = await fetch(base + '/api/scams/verdict', { method: 'POST',
  headers: { 'content-type': 'application/json', 'x-owner-secret': secret },
  body: JSON.stringify({ token: tok, label_judged: 'NOT SCAM', verdict: 'wrong', note: 'second verdict, appended (7.2)' }) });
const j2 = await r2.json();
check(r2.ok && j2.total_verdicts >= 2, '7.2 a second verdict APPENDS rather than overwriting', `${j2.total_verdicts} entries in the file`);
const r3 = await fetch(base + '/api/scams/verdict', { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: tok, label_judged: 'X', verdict: 'correct' }) });
check(r3.status === 401, 'without the secret the write is refused', 'HTTP ' + r3.status);

console.log('\n## no page errors');
check(errors.length === 0, 'no pageerror and no console.error during the whole run',
  errors.length ? errors.slice(0, 3).join(' | ') : '');

console.log(`\nDENOMINATOR: ${pass + fail} checks   PASSED ${pass}   FAILED ${fail}`);
await browser.close();
process.exit(fail === 0 ? 0 : 1);
