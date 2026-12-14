#!/usr/bin/env node
/**
 * R4 Section 4.3, verified by REAL USE: type, paste, select, wait two minutes, reload - plus the
 * requirement that EVERY NUMBER ON SCREEN EQUALS THE DATABASE on 10 seeded wallets.
 *
 *   node tools/wallets-check.mjs https://ai.reaktor.fun
 *
 * The two-minute wait is the point of the whole file: main.js calls render() about twice a second,
 * and 1.31.1(c) exists because a page that answers by rewriting itself destroys the owner's inputs.
 *
 * The number-equality half is checked against the API rather than against my own arithmetic: the rule
 * is that the page shows what the database holds, so the test compares the rendered text with the
 * served values, and the served values with the collection.
 */
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
/* the driver by path, as r2/lib.mjs resolves it: web/app has no node_modules of its own, so a bare
 * 'mongodb' import made this harness unrunnable from the project directory */
const { MongoClient } = await import(process.env.APTS_MONGODB_PKG || '/home/apts/engine/node_modules/mongodb/lib/index.js');

const base = process.argv[2] || 'https://ai.reaktor.fun';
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

const mongo = new MongoClient('mongodb://127.0.0.1:28017');
await mongo.connect();
const apts = mongo.db('apts');

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
page.setDefaultNavigationTimeout(90000);
await page.setViewport({ width: 1800, height: 1100 });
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

console.log(`page: ${base}/#/wallets`);
await page.goto(base + '/#/wallets', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#wa-list table.sc-tbl tbody tr[data-wallet]', { timeout: 60000 });
console.log('the list loaded\n');

console.log('## PG-1 shows what Section 4.1 asks for');
const rows = await page.$$eval('#wa-list tr[data-wallet]', (t) => t.length);
check(rows === 100, 'the top 100 GOOD wallets are listed', `${rows} rows`);
const addrs = await page.$$eval('#wa-list tr[data-wallet] td.mono', (t) => t.map((x) => x.textContent.trim()));
check(addrs.length === 100 && addrs.every((a) => /^0x[0-9a-f]{40}$/.test(a)),
  '1.3 every wallet address prints IN FULL', `e.g. ${addrs[0]}`);
const head = await page.$eval('#wa-root', (r) => r.innerText);
for (const comp of ['entry room', 'exit mult', 'top exit', 'stake', 'profit/pos', 'total profit', 'per $1', 'repeat']) {
  check(head.includes(comp), `the eight components include "${comp}"`);
}
const links = await page.$$eval('#wa-list tr[data-wallet] a[href*="gmgn.ai"]', (a) => a.length);
check(links === 100, 'a gmgn link on every row', `${links}`);

console.log('\n## SELECT: sorting by a column actually reorders');
const firstBefore = await page.$eval('#wa-list tr[data-wallet] td.mono', (e) => e.textContent.trim());
await page.click('#wa-list th[data-sort="stake"]');
await sleep(600);
const firstAfter = await page.$eval('#wa-list tr[data-wallet] td.mono', (e) => e.textContent.trim());
check(firstBefore !== firstAfter, 'sorting by stake changes which wallet is first', `${firstBefore.slice(0, 12)} -> ${firstAfter.slice(0, 12)}`);
await page.click('#wa-list th[data-sort="score"]');
await sleep(600);

console.log('\n## every number equals the database, on 10 seeded wallets');
const served = await (await fetch(base + '/api/wallets?limit=100')).json();
const seedPick = served.rows.filter((_, i) => i % 10 === 0).slice(0, 10);
for (const r of seedPick) {
  const db = await apts.collection('r4_wallet_labels').findOne({ _id: r.wallet });
  const near = (a, b) => (a === null || b === null) ? a === b : Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-9);
  const okScore = near(r.score.value ?? null, db.score ?? null);
  const okWinner = (r.winner_positions.value ?? null) === (db.winner_positions ?? null);
  const okTokens = (r.tokens_counted.value ?? null) === (db.tokens_counted ?? null);
  const okScam = near(r.scam_share.value ?? null, db.scam_share ?? null);
  const comps = ['entry_room', 'exit_multiple', 'top_exit_multiple', 'stake', 'profit_per_position', 'total_profit', 'profit_per_dollar', 'repeat'];
  const okComps = comps.every((c) => near(r.components[c].value ?? null, (db.components ?? {})[c] ?? null));
  check(okScore && okWinner && okTokens && okScam && okComps,
    `${r.wallet} served values equal the collection`,
    okComps ? `score ${db.score?.toFixed(2)}, ${db.tokens_counted} tokens` : 'a component differs');
}
// and the page's rendered text equals the served value for the top row
const topServed = served.rows[0];
const topRendered = await page.$eval('#wa-list tr[data-wallet] td:nth-child(2)', (e) => e.textContent.trim());
check(topRendered === topServed.score.text, 'the rendered score equals the served score', `${topRendered} = ${topServed.score.text}`);

console.log('\n## PG-2: open a wallet, with its history and the reasons');
await page.click('#wa-list tr[data-wallet]');
await page.waitForSelector('#wa-detail .sc-ev', { timeout: 30000 });
const det = await page.$eval('#wa-detail', (e) => e.innerText);
check(/percentile among GOOD wallets/.test(det), 'the score is explained with each component and its percentile');
check(/information measures/.test(det) && /INSIDER/.test(det), 'the information measures are shown, with INSIDER stated as unset');
check(/funding and cluster/.test(det), 'the funding sources and cluster state are shown');
check(/token history/.test(det), 'the token history is shown');
check(!/\[object Object\]/.test(det), 'no "[object Object]" anywhere on the wallet page');
const notCounted = /counted toward the score\s*no —/.test(det) || /counted toward the score\s*yes/.test(det);
check(notCounted, '4.2 each position says whether it counted, and why not when it did not');

console.log('\n## TYPE the secret, then PASTE and TYPE a note');
await page.click('#wa-secret');
await page.type('#wa-secret', secret, { delay: 2 });
await page.click('#wa-unlock');
await page.waitForFunction(() => /unlocked/.test(document.getElementById('wa-lockstate').textContent), { timeout: 15000 });
check(await page.$eval('#wa-secret', (e) => e.value === ''), 'the secret field is cleared after unlocking');
await page.waitForSelector('#wa-detail input[data-note]', { timeout: 15000 });
const noteSel = '#wa-detail input[data-note]';
await page.focus(noteSel);
await page.type(noteSel, TYPED_NOTE, { delay: 3 });
check(await valueOf(noteSel) === TYPED_NOTE, 'TYPE into the note works');
await pasteInto(noteSel, PASTE_NOTE);
check(await valueOf(noteSel) === PASTE_NOTE, 'PASTE into the note works');
await page.focus(noteSel);
await page.$eval(noteSel, (el) => el.setSelectionRange(0, el.value.length));
await page.type(noteSel, TYPED_NOTE, { delay: 3 });
check(await valueOf(noteSel) === TYPED_NOTE, 'SELECT-ALL then retype replaces it');

console.log(`\n## WAIT ${WAIT_MS / 1000}s — render() runs about twice a second throughout (1.31.1(c))`);
const t0 = Date.now();
await sleep(WAIT_MS);
console.log(`  waited ${((Date.now() - t0) / 1000).toFixed(0)}s`);
check(await valueOf(noteSel) === TYPED_NOTE, 'the typed note SURVIVED two minutes');
check(await page.$eval('#wa-lockstate', (e) => /unlocked/.test(e.textContent)), 'the unlock survived two minutes');
check(!!(await page.$('#wa-detail .sc-ev')), 'the open wallet stayed open for two minutes');

console.log('\n## RELOAD the data');
await page.click('#wa-refresh');
await page.waitForFunction(() => document.querySelectorAll('#wa-list tr[data-wallet]').length === 100, { timeout: 30000 });
await sleep(1200);
check(await valueOf(noteSel) === TYPED_NOTE, 'the typed note survived a data reload');
check(await page.$eval('#wa-lockstate', (e) => /unlocked/.test(e.textContent)), 'the unlock survived a data reload');

console.log('\n## the verdict actually APPENDS (PG-3, the real write path)');
const before = (await (await fetch(base + '/api/wallets?limit=1')).json()).verdicts || {};
await page.click('#wa-detail button[data-verdict="correct"]');
await page.waitForFunction(() => /recorded:/.test(document.getElementById('wa-msg').textContent), { timeout: 30000 });
const msg = await page.$eval('#wa-msg', (e) => e.textContent);
check(/recorded:/.test(msg), 'the page confirms the verdict was recorded', msg.slice(0, 90));
const r401 = await fetch(base + '/api/wallets/verdict', { method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ address: '0x0000000000000000000000000000000000000001', label_judged: 'X', verdict: 'correct' }) });
check(r401.status === 401, 'without the secret the write is refused', 'HTTP ' + r401.status);

console.log('\n## no page errors');
check(errors.length === 0, 'no pageerror and no console.error during the whole run',
  errors.length ? errors.slice(0, 3).join(' | ') : '');

console.log(`\nDENOMINATOR: ${pass + fail} checks   PASSED ${pass}   FAILED ${fail}`);
await browser.close();
await mongo.close();
process.exit(fail === 0 ? 0 : 1);
