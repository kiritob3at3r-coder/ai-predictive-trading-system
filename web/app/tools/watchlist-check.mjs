#!/usr/bin/env node
// Acceptance checks for tasks/M-watchlist.md, run in a real browser engine.
//
//   node tools/watchlist-check.mjs [url] [outPng]
//   node tools/watchlist-check.mjs https://ai.reaktor.fun/ /home/apts/audit-shots/live-1440x900-AFTER.png
//
// It checks, at 1440x900, on the Live page:
//   §3  ordering      — held first, then calibrated p descending, ties by trades/min
//   §3b repaint       — one CONTRACT `trade` is pushed through the page's own
//                       applyMsg, and the market cap text on screen is timed
//   §4  scrolling     — the list scrolls, and exactly 8 rows are fully visible
//   §5  label         — how many rows carry the engine's "outside training range"
//   plus console errors, page errors and failed requests.
//
// VANTAGE: headless Chrome wherever this is run. A pass here is not a pass in the
// owner's browser (REPORTING_RULES rule 4) — it is the closest this box can get.
import puppeteer from 'puppeteer';

const url = process.argv[2] || 'https://ai.reaktor.fun/';
const png = process.argv[3] || null;
const W = Number(process.env.W || 1440), H = Number(process.env.H || 900);   // W=1920 H=1080 node tools/watchlist-check.mjs …

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
const problems = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`console.${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('requestfailed', (r) => { const u = r.url(); if (!/fonts\.(googleapis|gstatic)/.test(u)) problems.push('requestfailed: ' + u + ' ' + r.failure()?.errorText); });

await page.goto(url + (url.includes('?') ? '' : '') + '#/live', { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 6000));

const geom = await page.evaluate(() => {
  const wl = document.getElementById('wl'), rows = document.getElementById('wlRows');
  const rs = [...rows.querySelectorAll('.wrowb')];
  const box = rows.getBoundingClientRect();
  const fully = rs.filter((el) => { const r = el.getBoundingClientRect(); return r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5; });
  const partly = rs.filter((el) => { const r = el.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; });
  return {
    tokensInStore: window.APTS.S.tokens.length,
    rowsRendered: rs.length,
    rowsFullyVisible: fully.length,
    rowsTouchingViewport: partly.length,
    rowHeight: rs.length ? Math.round(rs[0].getBoundingClientRect().height) : null,
    wlClientHeight: Math.round(rows.clientHeight),
    wlScrollHeight: Math.round(rows.scrollHeight),
    scrolls: rows.scrollHeight > rows.clientHeight + 1,
    canvasPinned: (() => { const c = wl.querySelector('canvas'); const a = c.getBoundingClientRect(), b = wl.getBoundingClientRect(); return Math.abs(a.top - b.top) < 1.5; })(),
    firstRows: rs.slice(0, 3).map((el) => el.dataset.focus),
    // task Y: the row says `no forecast` and the reason lives in the tooltip and the hero's
    // caption, because there is now more than one reason a probability can be absent.
    labelled: [...rows.querySelectorAll('.wrowb .pv small.oor')].length,
    heroLabel: !!document.querySelector('#chance .cap[style*="--wait"]')
  };
});

// scrolling really scrolls: move to the bottom and check the first row left the box
const scrolled = await page.evaluate(async () => {
  const rows = document.getElementById('wlRows');
  const before = rows.scrollTop;
  rows.scrollTop = rows.scrollHeight;
  await new Promise((r) => requestAnimationFrame(r));
  const after = rows.scrollTop;
  rows.scrollTop = before;
  return { before, after, moved: after > before };
});

// §3 ordering, recomputed from the page's own store and compared with the DOM order
const ordering = await page.evaluate(() => {
  const S = window.APTS.S;
  const byAddr = S.byAddr;
  const rows = [...document.querySelectorAll('#wlRows .wrowb')].map((el) => el.dataset.focus);
  const key = (a) => {
    const t = byAddr.get(a);
    const held = S.positions.some((p) => p.token === a) ? 0 : 1;
    const p = t && t.fc && typeof t.fc.p_target === 'number' ? t.fc.p_target : -1;
    const now = Date.now() / 1000 + (S.skew || 0);
    const tr = t ? t.trades.filter((x) => x.ts >= now - 60).length : 0;
    return [held, -p, -tr, a];
  };
  const keys = rows.map(key);
  let bad = null;
  for (let i = 1; i < keys.length && !bad; i++) {
    const a = keys[i - 1], b = keys[i];
    for (let j = 0; j < 4; j++) {
      if (a[j] < b[j]) break;
      if (a[j] > b[j]) { bad = { at: i, prev: a, next: b }; break; }
    }
  }
  return { n: rows.length, violation: bad, firstFive: keys.slice(0, 5) };
});

// §5 label: the engine does not emit the flag yet, so the RENDERING path is proved
// by pushing one forecast that carries it through the page's own applyMsg. This
// proves the label appears when the flag arrives; it does NOT prove the engine sends
// it. Run last, after the screenshot, so nothing synthetic is ever photographed.
const labelProbe = async () => page.evaluate(async () => {
  const S = window.APTS.S;
  const el = document.querySelector('#wlRows .wrowb');
  if (!el) return { skipped: 'no rows on screen' };
  const token = el.dataset.focus, t = S.byAddr.get(token);
  const base = t.fc;
  if (!base) return { skipped: 'top token has no forecast to copy' };
  const out = {};
  for (const shape of [{ outside_training_range: true }, { training_range: 'outside' }, { training: { outside: true } }]) {
    window.APTS.applyMsg({ ...base, ...shape, type: 'forecast', ts: Date.now() / 1000 + (S.skew || 0) });
    window.APTS.render();
    await new Promise((r) => requestAnimationFrame(r));
    out[Object.keys(shape)[0]] = {
      row: (document.querySelector('#wlRows .wrowb .pv small') || {}).textContent,
      hero: !!document.querySelector('#chance .cap[data-tip^="Outside training range"]')
    };
  }
  // and that it is NOT shown when the engine says nothing (unknown is not "inside")
  window.APTS.applyMsg({ ...base, type: 'forecast', ts: Date.now() / 1000 + (S.skew || 0) });
  window.APTS.render();
  await new Promise((r) => requestAnimationFrame(r));
  out.no_flag = {
    row: (document.querySelector('#wlRows .wrowb .pv small') || {}).textContent,
    hero: !!document.querySelector('#chance .cap[data-tip^="Outside training range"]')
  };
  return out;
});

// what the page shows for the top token right now — for the owner's gmgn comparison.
// Read BEFORE the repaint probe below, so the number quoted to the owner is the
// engine's own and not the probe's.
const top = await page.evaluate(() => {
  const el = document.querySelector('#wlRows .wrowb');
  if (!el) return null;
  const S = window.APTS.S;
  const t = S.byAddr.get(el.dataset.focus);
  const last = t.priceHist[t.priceHist.length - 1] || null;
  const now = Date.now() / 1000 + (S.skew || 0);
  return { token: el.dataset.focus, sym: t.sym, rowText: el.querySelector('.nm span').textContent,
    mcap_usd: t.mcap_usd, mcap_age_s: last ? Math.round((now - last.t) * 10) / 10 : null,
    trades_last_min: t.trades.filter((x) => x.ts >= now - 60).length,
    at: new Date().toISOString() };
});

if (png) { await page.screenshot({ path: png }); }

// §3b repaint: push one real CONTRACT trade and time the text on screen
const repaint = await page.evaluate(async () => {
  const S = window.APTS.S;
  const all = [...document.querySelectorAll('#wlRows [data-sub]')];
  const el = all[all.length - 1];   // the LAST row, so the top row stays the engine's own
  if (!el) return { skipped: 'no rows on screen' };
  const token = el.getAttribute('data-sub');
  const t = S.byAddr.get(token);
  const before = el.textContent;
  const mcap = 123456.789;                       // a value nothing else could produce
  const t0 = performance.now();
  window.APTS.applyMsg({
    type: 'trade', v: 1, token, sym: t.sym, block: (S.block || 0) + 1,
    ts: Date.now() / 1000 + (S.skew || 0), side: 'buy', usd: 12.34,
    wallet: '0x' + '0'.repeat(40), wallet_class: 'unscored',
    tx: '0x' + '0'.repeat(64), price_usd: 0.000123, mcap_usd: mcap
  });
  let ms = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => requestAnimationFrame(r));
    if (el.textContent !== before) { ms = performance.now() - t0; break; }
  }
  return { token, before, after: el.textContent, ms: ms === null ? null : Math.round(ms), storeMcap: S.byAddr.get(token).mcap_usd };
});

const label = await labelProbe();
const scrollbarPx = await page.evaluate(() => { const r = document.getElementById('wlRows'); return r.offsetWidth - r.clientWidth; });
await browser.close();

console.log('url            : ' + url + '   viewport ' + W + 'x' + H + '   vantage: headless Chrome');
console.log('geometry       : ' + JSON.stringify(geom, null, 1));
console.log('scrolled       : ' + JSON.stringify(scrolled) + '   scrollbar ' + scrollbarPx + 'px');
console.log('ordering       : ' + JSON.stringify(ordering));
console.log('repaint (§3b)  : ' + JSON.stringify(repaint));
console.log('top token      : ' + JSON.stringify(top));
console.log('label (\u00a75)   : ' + JSON.stringify(label));
if (png) console.log('screenshot     : ' + png);
console.log(problems.length ? 'PROBLEMS:\n' + problems.join('\n') : 'NO console errors, page errors or failed requests.');
