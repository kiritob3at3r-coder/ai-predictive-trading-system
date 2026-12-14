#!/usr/bin/env node
// Task L — the two checks that need a message PUSHED through the page, because the
// live data does not happen to exercise them.
//
//   node tools/audit-L-guards.mjs [baseUrl] [accuracyUrl]
//
// B: the real `accuracy` payload from a running trader is pushed through the page's own
//    applyMsg and the rendered calibration labels are read back. `hit` is a FRACTION on
//    the wire; the screen must show it as a percentage.
// C: a token that passes every risk check is pushed through applyMsg while the page is
//    in observe_only, so the observe-only verdict branch is actually made to fire
//    (REPORTING_RULES rule 7) instead of being read as correct-looking code.
//
// VANTAGE: headless Chrome on whatever box this runs on.
import puppeteer from 'puppeteer';

const base = (process.argv[2] || 'http://127.0.0.1:8931').replace(/\/$/, '');
const accUrl = process.argv[3] || 'http://127.0.0.1:7812/api/state';
const acc = await (await fetch(accUrl)).json().then((s) => s.accuracy);
if (!acc || !acc.bins) { console.error('no accuracy on ' + accUrl); process.exit(1); }

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const problems = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`console.${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));

await page.goto(base + '/#/accuracy', { waitUntil: 'networkidle2' });
await page.evaluate(async () => { const t0 = Date.now(); while (!(window.APTS && window.APTS.S.gotState) && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 50)); });

const B = await page.evaluate((acc) => {
  window.APTS.applyMsg({ ...acc, type: 'accuracy' });
  window.APTS.render();
  const calib = document.getElementById('calib');
  const texts = [...calib.querySelectorAll('text')].map((t) => t.textContent);
  const rows = [...document.querySelectorAll('#graded tbody tr')].map((tr) => tr.innerText.split('\t')[0]);
  return {
    sent: acc.bins,
    axis: [...new Set(texts.filter((t) => /^\d+%$/.test(t)))],
    binLabels: texts.filter((t) => / of /.test(t)),
    circleY: [...calib.querySelectorAll('circle')].map((c) => Number(c.getAttribute('cy')).toFixed(1)),
    tail: (calib.querySelector('p.sub') || {}).textContent || '',
    gradedTimes: rows,
    gradedNewestFirst: rows.every((v, i, a) => i === 0 || a[i - 1] >= v)
  };
}, acc);

await page.goto(base + '/#/live', { waitUntil: 'networkidle2' });
await page.evaluate(async () => { const t0 = Date.now(); while (!(window.APTS && window.APTS.S.gotState) && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 50)); });
const C = await page.evaluate(() => {
  const S = window.APTS.S;
  const addr = '0x' + 'ab'.repeat(20);
  const ts = Date.now() / 1000;
  // a token that passes every risk check: dev share 1%, no crew exits, mcap under $30K
  window.APTS.applyMsg({ type: 'token', v: 1, token: addr, sym: 'GUARD', name: 'guard probe', status: 'watch',
    block: S.block || 1, ts, mcap_usd: 12000, holders: 40, age_s: 30, dev_share: 0.01, crew_exits: 0,
    deployer: null, creation_kind: 'mint_to_contract' });
  window.APTS.applyMsg({ type: 'forecast', v: 1, id: addr + ':1', token: addr, sym: 'GUARD', block: S.block || 1, ts,
    model_version: 'probe', runs: 2000, p_target: 0.9, p_timeout: 0.05, p_stop: 0.05, p_raw: 0.9, naive: 0.5,
    points: { scout: 0.1, crew: 0.1, wal: 0.1, flow: 0.1 }, evidence: {}, ref_price_usd: 1, mcap_usd: 12000 });
  const before = { mode: S.mode };
  window.APTS.S.focus = addr;
  window.APTS.render();
  const withObserve = (document.querySelector('#why .verdict') || {}).textContent;
  const bannerOn = !!document.querySelector('#obLive .obanner');
  // now flip the mode the way the backend would and prove the verdict changes back
  window.APTS.applyMsg({ type: 'mode', mode: 'trading', why: 'probe' });
  window.APTS.render();
  const whenTrading = (document.querySelector('#why .verdict') || {}).textContent;
  const bannerOff = !!document.querySelector('#obLive .obanner');
  window.APTS.applyMsg({ type: 'mode', mode: 'observe_only', why: 'probe' });
  return { modeBefore: before.mode, verdictObserveOnly: withObserve, bannerShownWhenObserveOnly: bannerOn,
    verdictWhenTrading: whenTrading, bannerShownWhenTrading: bannerOff };
});

console.log(JSON.stringify({ base, accUrl, B, C, problems }, null, 2));
await browser.close();
