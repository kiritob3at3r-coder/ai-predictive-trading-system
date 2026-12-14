#!/usr/bin/env node
/**
 * Section 4 of the bug ruling (2026-09-30): the Launchpads form must survive.
 *
 *   node tools/launchpads-persist-check.mjs https://ai.reaktor.fun
 *
 * The bug was main.js calling render() twice a second while the page answered by rewriting itself,
 * so the checks below are about SURVIVAL over real time, not about a single paint. One 120 s wait
 * covers every "wait 2 minutes" clause at once.
 *
 * The owner secret is read from its file to unlock the controls. It is never printed.
 */
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';

const base = process.argv[2] || 'https://ai.reaktor.fun';
const SECRET_FILE = process.env.APTS_LAUNCHPADS_SECRET_FILE || '/var/lib/apts/launchpads-owner-secret';
const WAIT_MS = Number(process.env.WAIT_MS || 120000);
const secret = readFileSync(SECRET_FILE, 'utf8').trim();

const TYPED_SEARCH = '0x1cbaf24d53fe930fce8eff149fa797d2611da149';
const TYPED_NAME = 'goon launcher (typed by the check)';
const TYPED_NOTE = 'a note that must survive two minutes';
const PASTE_SEARCH = '0x3194e32622c5d860a0572c74edda99dcfd8fc827';
const PASTE_NAME = 'pasted-name-value';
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
await page.setViewport({ width: 1600, height: 1000 });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });

const cdp = await page.target().createCDPSession();
/** insertText is how a real paste delivers text, so this is the honest paste test */
const pasteInto = async (sel, text) => {
  await page.focus(sel);
  await page.$eval(sel, (el) => el.setSelectionRange(0, el.value.length));  // select all, as a user would
  await cdp.send('Input.insertText', { text });
};
const valueOf = (sel) => page.$eval(sel, (el) => el.value);
const exists = (sel) => page.$(sel).then((h) => !!h);

console.log(`page: ${base}/#/launchpads`);
await page.goto(base + '/#/launchpads', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#lp-table table.lp tbody tr', { timeout: 60000 });
console.log('the table loaded\n');

// ---------- open a detail row and unlock the owner controls ----------
await page.click('#lp-secret');
await page.type('#lp-secret', secret, { delay: 2 });
const secretTypedOk = (await valueOf('#lp-secret')) === secret;
check(secretTypedOk, 'the secret field holds what was typed into it');
await page.click('#lp-unlock');
await page.waitForFunction(() => document.getElementById('lp-lockstate')
  && /unlocked/.test(document.getElementById('lp-lockstate').textContent), { timeout: 10000 });
check(true, 'the secret unlocked the owner controls');

await page.click('#lp-table table.lp tbody tr[data-open]');
await page.waitForSelector('#lp-detailout #lp-name', { timeout: 30000 });
check(true, 'a factory detail opened and the owner form is present');
const openedFactory = await page.$eval('#lp-detailout h3 a', (a) => a.textContent.trim());

// ---------- type into every input ----------
// select the existing value first, exactly as a user does before retyping a field. clickCount:3
// did NOT select it, and typing then landed mid-string - which is what made the first run of this
// check report a failure that was the CHECK's, not the page's.
const typeInto = async (sel, text) => {
  await page.focus(sel);
  await page.$eval(sel, (el) => el.setSelectionRange(0, el.value.length));
  await page.keyboard.press('Backspace');
  await page.type(sel, text, { delay: 1 });
};
await typeInto('#lp-search', TYPED_SEARCH);
await typeInto('#lp-name', TYPED_NAME);
await typeInto('#lp-note', TYPED_NOTE);

// ---------- set every dropdown and the checkbox, and a sort ----------
const effOpts = await page.$eval('#lp-eff', (s) => [...s.options].map((o) => o.value).filter(Boolean));
const autoOpts = await page.$eval('#lp-auto', (s) => [...s.options].map((o) => o.value).filter(Boolean));
const effPick = effOpts.includes('UNCLEAR') ? 'UNCLEAR' : effOpts[0];
const autoPick = autoOpts.includes('OFFICIAL') ? 'OFFICIAL' : autoOpts[0];
await page.select('#lp-eff', effPick);
await page.select('#lp-auto', autoPick);
await page.$eval('#lp-dis', (el) => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); });
await page.click('#lp-table table.lp thead th[data-sort="rug_share"]');
const sortAfterClick = await page.$eval('#lp-table table.lp thead th.on', (th) => th.dataset.sort);
check(sortAfterClick === 'rug_share', 'clicking a column header changed the sort', `sort=${sortAfterClick}`);

// the decisive snapshot: the bar's markup must be IDENTICAL two minutes later
const nodeIdBefore = await page.$eval('#lp-search', (el) => { el.dataset.probe = 'alive'; return el.dataset.probe; });
const barBefore = await page.$eval('.lp-bar', (el) => el.outerHTML);   // AFTER the probe, or it differs by my own attribute

console.log(`\n  waiting ${WAIT_MS / 1000}s with the page open (main.js calls render() about every 0.5s)...`);
await sleep(WAIT_MS);

// ---------- everything must still be there ----------
check((await valueOf('#lp-search')) === TYPED_SEARCH, `the search box kept its text after ${WAIT_MS / 1000}s`, `"${await valueOf('#lp-search')}"`);
check((await valueOf('#lp-name')) === TYPED_NAME, `the name field kept its text after ${WAIT_MS / 1000}s`, `observed "${await valueOf('#lp-name')}"`);
check((await valueOf('#lp-note')) === TYPED_NOTE, `the note field kept its text after ${WAIT_MS / 1000}s`, `observed "${await valueOf('#lp-note')}"`);
check((await valueOf('#lp-eff')) === effPick, `the effective-status dropdown kept its choice`, `= ${await valueOf('#lp-eff')}`);
check((await valueOf('#lp-auto')) === autoPick, `the automatic-status dropdown kept its choice`, `= ${await valueOf('#lp-auto')}`);
check(await page.$eval('#lp-dis', (el) => el.checked), 'the DISAGREE checkbox stayed ticked');
check((await page.$eval('#lp-table table.lp thead th.on', (th) => th.dataset.sort)) === 'rug_share', 'the sort order survived');
check(await exists('#lp-detailout #lp-name'), 'the open detail row is still open, with the owner form visible');
check(/unlocked/.test(await page.$eval('#lp-lockstate', (el) => el.textContent)), 'the owner controls are still unlocked');
const barAfter = await page.$eval('.lp-bar', (el) => el.outerHTML);
check(barBefore === barAfter, 'the whole filter/search/secret bar is byte-identical - it was never rebuilt',
  barBefore === barAfter ? '' : 'first difference at char ' + [...barBefore].findIndex((c, i) => c !== barAfter[i]));
const nodeIdAfter = await page.$eval('#lp-search', (el) => el.dataset.probe || 'GONE');
check(nodeIdAfter === nodeIdBefore, 'the search input is the SAME DOM node as two minutes ago', `probe=${nodeIdAfter}`);

// ---------- paste into every input ----------
await pasteInto('#lp-search', PASTE_SEARCH);
check((await valueOf('#lp-search')) === PASTE_SEARCH, 'pasting into the search box works', `"${await valueOf('#lp-search')}"`);
await pasteInto('#lp-name', PASTE_NAME);
check((await valueOf('#lp-name')) === PASTE_NAME, 'pasting into the name field works', `observed "${await valueOf('#lp-name')}"`);
await pasteInto('#lp-note', PASTE_NOTE);
check((await valueOf('#lp-note')) === PASTE_NOTE, 'pasting into the note field works', `observed "${await valueOf('#lp-note')}"`);
await pasteInto('#lp-secret', 'a-pasted-secret-value');
check((await valueOf('#lp-secret')) === 'a-pasted-secret-value', 'pasting into the secret field works');
await page.$eval('#lp-secret', (el) => { el.value = ''; });

// ---------- a data reload must not disturb any of it ----------
await page.click('#lp-refresh');
await page.waitForFunction(() => { const c = document.getElementById('lp-count'); return c && !/loading/.test(c.textContent); }, { timeout: 60000 });
await sleep(1500);
check((await valueOf('#lp-search')) === PASTE_SEARCH, 'a Refresh left the search text alone');
check((await valueOf('#lp-eff')) === effPick, 'a Refresh left the effective-status dropdown alone');
check((await valueOf('#lp-auto')) === autoPick, 'a Refresh left the automatic-status dropdown alone');
check(await page.$eval('#lp-dis', (el) => el.checked), 'a Refresh left the DISAGREE checkbox ticked');
check(/unlocked/.test(await page.$eval('#lp-lockstate', (el) => el.textContent)), 'a Refresh left the owner controls unlocked');
check(await exists('#lp-detailout #lp-name'), 'a Refresh left the detail open with the owner form');
check((await page.$eval('#lp-detailout h3 a', (a) => a.textContent.trim())) === openedFactory, 'a Refresh kept the SAME factory open', openedFactory);
check((await valueOf('#lp-note')) === PASTE_NOTE, 'a Refresh left the typed note alone', `observed "${await valueOf('#lp-note')}"`);

check(errors.length === 0, 'no page errors or console errors throughout', errors.slice(0, 3).join(' | '));

console.log(`\nDENOMINATOR: ${pass + fail} checks   PASSED ${pass}   FAILED ${fail}`);
console.log(fail === 0 ? 'SECTION 4 PASSES.' : 'SECTION 4 FAILED.');
await browser.close();
process.exit(fail === 0 ? 0 : 1);
