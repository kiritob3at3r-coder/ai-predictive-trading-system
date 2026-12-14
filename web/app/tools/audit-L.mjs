#!/usr/bin/env node
// Reproduction + acceptance checks for tasks/L-owner-audit.md, groups A-F.
//
//   node tools/audit-L.mjs [baseUrl] [outDir]
//
// VANTAGE: headless Chrome wherever this is run. A pass here is not a pass in the
// owner's browser (REPORTING_RULES rule 4).
import puppeteer from 'puppeteer';
import fs from 'fs';

const base = (process.argv[2] || 'https://ai.reaktor.fun').replace(/\/$/, '');
const outDir = process.argv[3] || '/home/apts/audit-shots/L';
const W = Number(process.env.W || 1440), H = Number(process.env.H || 900);
const WAIT = Number(process.env.WAIT || 8000);
fs.mkdirSync(outDir, { recursive: true });

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
const problems = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`console.${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('requestfailed', (r) => { const u = r.url(); if (!/fonts\.(googleapis|gstatic)/.test(u)) problems.push('requestfailed: ' + u + ' ' + (r.failure() || {}).errorText); });

const go = async (hash) => { await page.goto(base + '/#/' + hash, { waitUntil: 'networkidle2' }); await new Promise((r) => setTimeout(r, 1200)); };

// ---------- first paint: everything below is read BEFORE any live message can fill it in
await page.goto(base + '/#/live', { waitUntil: 'domcontentloaded' });
const firstPaint = await page.evaluate(async () => {
  // wait only for /api/state to have been applied, not for the socket to deliver events
  const t0 = Date.now();
  while (!(window.APTS && window.APTS.S.gotState) && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 50));
  const S = window.APTS.S;
  // task R: the crowd's wallets are a projection of the trade history, not a stored array
  const W = (t) => (window.APTS.walletsOf ? window.APTS.walletsOf(t).list : (t.wallets || []));
  const tok = S.tokens.map((t) => ({
    sym: t.sym, trades: t.trades.length, priceHist: t.priceHist.length, fcHist: t.fcHist.length,
    wallets: W(t).length, paths: !!(t.fc && t.fc.paths), drops: t.drops.length
  }));
  return {
    gotState: S.gotState, tokens: tok.length,
    withTrades: tok.filter((t) => t.trades > 0).length,
    withPriceHist: tok.filter((t) => t.priceHist > 1).length,
    withFcHist: tok.filter((t) => t.fcHist > 1).length,
    withPaths: tok.filter((t) => t.paths).length,
    withWallets: tok.filter((t) => t.wallets > 0).length,
    flowPerMin: (S.agentStats.flow && S.agentStats.flow.per_min) || null,
    agentPerMin: Object.fromEntries(Object.entries(S.agentStats).map(([k, v]) => [k, v.per_min])),
    mode: S.mode, modeInfo: S.modeInfo || null,
    sample: tok.slice(0, 5)
  };
});

await new Promise((r) => setTimeout(r, WAIT));

// ---------- A: "No buyers seen yet" on the token page while Flow reports swaps
await go('token');
await new Promise((r) => setTimeout(r, 1500));
const groupA = await page.evaluate(() => {
  const S = window.APTS.S;
  const W = (t) => (window.APTS.walletsOf ? window.APTS.walletsOf(t).list : (t.wallets || []));
  const t = S.tokens.find((x) => x.token === S.focus) || S.tokens[0];
  const focus = [...S.tokens].sort((a, b) => ((b.fc && b.fc.p_target) || 0) - ((a.fc && a.fc.p_target) || 0))[0];
  const f = S.focus ? S.byAddr.get(S.focus) : focus;
  const flow = (S.agentStats.flow && S.agentStats.flow.per_min) || {};
  return {
    focusSym: f ? f.sym : null, wallets: f ? W(f).length : null,
    noBuyersDrawn: !!(f && W(f).length === 0),
    flowSwapsPerMin: flow.swaps === undefined ? null : flow.swaps,
    tradesInStore: S.trades.length,
    tokenTrades: f ? f.trades.length : null,
    ttape: (document.getElementById('ttape') || {}).innerText || ''
  };
});
await page.screenshot({ path: outDir + '/token.png' });

// ---------- B: accuracy
await go('accuracy');
await new Promise((r) => setTimeout(r, 1500));
const groupB = await page.evaluate(() => {
  const S = window.APTS.S;
  const calib = document.getElementById('calib');
  const labels = [...calib.querySelectorAll('text')].map((t) => t.textContent);
  const rows = [...document.querySelectorAll('#graded tbody tr')].map((tr) => tr.innerText.replace(/\t/g, ' | '));
  return {
    bins: (S.accuracy && S.accuracy.bins) || null,
    n: S.accuracy && S.accuracy.n, graded_today: S.accuracy && S.accuracy.graded_today,
    axisLabels: labels.filter((t) => /%$/.test(t)),
    binLabels: labels.filter((t) => / of /.test(t)),
    tailNote: (calib.querySelector('p.sub') || {}).textContent || '',
    callTimes: S.calls.slice(0, 12).map((c) => c.ts),
    callsNewestFirst: S.calls.every((c, i, a) => i === 0 || (a[i - 1].ts || 0) >= (c.ts || 0)),
    gradedRows: rows.slice(0, 4)
  };
});
await page.screenshot({ path: outDir + '/accuracy.png' });

// ---------- C: observe-only
const groupC = await page.evaluate(() => {
  const S = window.APTS.S;
  const txt = (id) => { const e = document.getElementById(id); return e ? e.innerText : ''; };
  return {
    mode: S.mode || null, modeInfo: S.modeInfo || null,
    bannerOnLive: /Trading is off/i.test(document.body.innerText),
    verdictLive: null, tradePageText: txt('tradeStats').slice(0, 200)
  };
});
await go('live');
await new Promise((r) => setTimeout(r, 1500));
const groupC2 = await page.evaluate(() => ({
  verdict: (document.querySelector('#why .verdict') || {}).textContent || null,
  banner: /Trading is off/i.test(document.body.innerText),
  lanes: (document.getElementById('lanes') || {}).innerText || ''
}));
await page.screenshot({ path: outDir + '/live.png' });

// ---------- D: crews
await go('crews');
await new Promise((r) => setTimeout(r, 2500));
const groupD = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('#crewList .rowbtn')];
  const cells = rows.map((r) => [...r.children].map((c) => ({ text: c.innerText, w: Math.round(c.getBoundingClientRect().width), h: Math.round(c.getBoundingClientRect().height) })));
  const nameH = rows.length ? Math.round(rows[0].children[0].getBoundingClientRect().height) : null;
  return {
    heading: (document.querySelector('#crewList h2') || {}).textContent,
    rows: cells.slice(0, 4),
    emptyColumns: cells.length ? cells[0].map((c, i) => (cells.every((r) => !r[i].text.trim() || r[i].text.trim() === '—') ? i : -1)).filter((i) => i >= 0) : [],
    nameWraps: nameH !== null && nameH > 24,
    detail: (document.getElementById('walletCard') || {}).innerText.slice(0, 220),
    crewsRaw: (window.APTS.S.crews || []).map((c) => ({ id: c._id, members: (c.members || []).length, seen: c.launches_seen, h24: c.launches_24h }))
  };
});
await page.screenshot({ path: outDir + '/crews.png' });

// ---------- E + F: copy and symbols
await go('live');
await new Promise((r) => setTimeout(r, 1500));
const groupEF = await page.evaluate(() => {
  const S = window.APTS.S;
  const body = document.body.innerText;
  const rates = [...document.querySelectorAll('#agents .arow')].map((r) => r.innerText.split('\n').join(' | '));
  const feedText = [...document.querySelectorAll('#feedp .feed li')].map((li) => li.innerText.replace(/\n/g, ' '));
  const syms = [...document.querySelectorAll('#wlRows .wrowb .nm b')].map((b) => b.textContent);
  const dupSyms = syms.filter((s, i) => syms.indexOf(s) !== i);
  return {
    hundredLaunches: /once in a hundred launches/.test(body),
    ruggedInFeed: feedText.filter((t) => /rug/i.test(t)),
    crewIdRaw: feedText.filter((t) => /crew_[0-9a-f]{6}/i.test(t)).concat(/crew_[0-9a-f]{6}/i.test(body) ? ['<somewhere on the page>'] : []),
    nonBackground: /non-background|background crew/i.test(body),
    dashes: (body.match(/—/g) || []).length,
    agentRates: rates,
    agentStats: Object.fromEntries(Object.entries(S.agentStats).map(([k, v]) => [k, v.per_min])),
    watchlistSymbols: syms, duplicateSymbols: [...new Set(dupSyms)],
    heroSym: (document.querySelector('#tokhead .sym') || {}).textContent || null,
    tabSyms: [...document.querySelectorAll('#tabs2 .tab span')].map((s) => s.textContent).slice(0, 8)
  };
});

console.log(JSON.stringify({ base, viewport: [W, H], firstPaint, groupA, groupB, groupC: { ...groupC, ...groupC2 }, groupD, groupEF, problems }, null, 2));
await browser.close();
