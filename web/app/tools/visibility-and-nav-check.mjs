#!/usr/bin/env node
// Task Y acceptance checks, run in a real browser engine against a real apts-trader.
//
//   node tools/visibility-and-nav-check.mjs [--show-forecasts]
//
// VANTAGE: headless Chrome on this server. A pass here is NOT a pass in the owner's browser
// (REPORTING_RULES 4) — it is the closest this box can get, and it is stated as such.
//
// It stands up a complete stack of its own so nothing production is touched and nothing has to
// be restarted (OWNER_RULES 8.1):
//   * a SCRIPTED engine on 7981 — it says exactly what this file tells it to and nothing else,
//     so the page's state is known rather than whatever the chain happened to be doing;
//   * a real `apts-trader` child on 7983, against the throwaway `apts_test` database, with the
//     trading authority variable deliberately deleted from its environment;
//   * a static server on 7984 serving web/app/dist with /api and /ws proxied to that trader —
//     i.e. exactly the shape nginx serves.
// Every process it starts is killed by its exact PID at the end. Nothing is killed by pattern.
//
// WHAT IT PROVES
//   §2  OWNER_RULES 2.8 — a click on a watchlist row FOCUSES and does not navigate; the hero's
//       "Open the token page" link does navigate; a deep link typed into the address bar still
//       opens that token and pins it.
//   §1  Task Y — while forecasts are withheld the page prints no percentage for a listed token
//       anywhere, and says which reason it is.
import puppeteer from 'puppeteer';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import wsPkg from '/home/apts/trader/node_modules/ws/index.js';
const { WebSocketServer } = wsPkg;

const SHOW = process.argv.includes('--show-forecasts');
const PORTS = { engine: 7981, outcome: 7982, api: 7983, web: 7984 };
const DIST = '/home/apts/web/app/dist';
const TRADER_ROOT = '/home/apts/trader';
const T0 = 1_700_000_000;
const WINDOW_S = 120;

// three tokens: one young (in band), one that will age out during the run, one with no forecast
const TOK = {
  young: { addr: '0x' + '11'.repeat(20), sym: 'YOUNG', age: 30, p: 0.6123 },
  aging: { addr: '0x' + '22'.repeat(20), sym: 'AGING', age: 90, p: 0.4411 },
  quiet: { addr: '0x' + '33'.repeat(20), sym: 'QUIET', age: 45, p: null }
};

const out = [];
const say = (ok, section, line) => { out.push([ok, section, line]); console.log((ok ? 'PASS' : 'FAIL') + '  ' + section + '  ' + line); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- scripted engine
const wss = new WebSocketServer({ host: '127.0.0.1', port: PORTS.engine });
const clients = new Set();
wss.on('connection', (ws) => { clients.add(ws); ws.on('close', () => clients.delete(ws)); ws.on('message', () => {}); });
const send = (m) => { const s = JSON.stringify({ v: 1, ...m }); for (const c of clients) if (c.readyState === 1) c.send(s); };

const outcomeSrv = http.createServer((req, res) => {
  res.writeHead(req.url.startsWith('/health') ? 200 : 202, { 'content-type': 'application/json' });
  res.end(JSON.stringify(req.url.startsWith('/health') ? { ok: true } : { retry_after_s: 60 }));
});
await new Promise((r) => outcomeSrv.listen(PORTS.outcome, '127.0.0.1', r));

// ---------------------------------------------------------------- the trader under test
const env = { ...process.env,
  APTS_PORT: String(PORTS.api),
  APTS_MONGO_DB: 'apts_test',
  APTS_ENGINE_URL: `ws://127.0.0.1:${PORTS.engine}`,
  APTS_OUTCOME_URL: `http://127.0.0.1:${PORTS.outcome}`,
  APTS_TEST_FEE_STANDIN: '1',
  APTS_VISIBILITY_SWEEP_MS: '400',
  APTS_COALESCE_MS: '0',
  APTS_FORECAST_MAX_AGE_S: String(WINDOW_S) };
delete env.APTS_TRADING_ENABLED;                    // OWNER_RULES 1.1 — never granted here
if (SHOW) env.APTS_SHOW_FORECASTS = '1';
const trader = spawn(process.execPath, ['src/index.js'], { cwd: TRADER_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
trader.stdout.on('data', () => {});
trader.stderr.on('data', (d) => process.stderr.write('  [trader!] ' + d));
console.log(`  started: scripted engine :${PORTS.engine}, trader pid ${trader.pid} :${PORTS.api}, web :${PORTS.web}`);

// ---------------------------------------------------------------- dist + proxy, as nginx serves
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
const web = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    const up = http.request({ host: '127.0.0.1', port: PORTS.api, path: req.url, method: req.method, headers: req.headers },
      (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { res.writeHead(502); res.end('{"error":"upstream"}'); });
    return req.pipe(up);
  }
  const rel = u.pathname === '/' ? '/index.html' : u.pathname;
  const file = path.join(DIST, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});
web.on('upgrade', (req, socket, head) => {
  const up = net.connect(PORTS.api, '127.0.0.1', () => {
    up.write(`GET ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
});
await new Promise((r) => web.listen(PORTS.web, '127.0.0.1', r));

async function waitFor(fn, ms = 30000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { try { if (await fn()) return true; } catch (e) {} await sleep(250); }
  throw new Error('timed out');
}
await waitFor(async () => (await (await fetch(`http://127.0.0.1:${PORTS.api}/api/health`)).json()).engine.connected);

// ---------------------------------------------------------------- the world, said once
function tokenMsg(t, ts, age) {
  return { type: 'token', token: t.addr, sym: t.sym, name: t.sym + ' Token', status: 'watch',
    block: 1000, ts, mcap_usd: 48000 + t.age * 100, holders: 9, age_s: age,
    dev_share: 0.02, crew_exits: 0, deployer: null, creation_kind: 'curve' };
}
function forecastMsg(t, ts) {
  return { type: 'forecast', id: t.addr + ':1000', token: t.addr, sym: t.sym, block: 1000, ts,
    model_version: 'v2-check', runs: 2000, p_target: t.p, p_timeout: 0.2, p_stop: 1 - t.p - 0.2,
    p_raw: t.p, naive: 0.14, p_momentum: 0.3,
    points: { scout: 0.1, crew: 0.1, wal: 0.1, flow: t.p - 0.44 },
    evidence: { scout: { line: 'a' }, crew: { line: 'b' }, wal: { line: 'c' }, flow: { line: 'd' } },
    ref_price_usd: 0.00005, mcap_usd: 48000,
    paths: { dt_s: [0, 150, 300], t_s: [[0, 150, 300]], mult: [[1, 1.1, 1.2]], outcome: 'O', source: 'history' },
    expected_arrivals: [], outside_training_range: false };
}
for (const k of ['young', 'aging', 'quiet']) {
  const t = TOK[k];
  send(tokenMsg(t, T0, t.age));
  send({ type: 'trade', token: t.addr, sym: t.sym, block: 1000, ts: T0, side: 'buy', usd: 40,
    wallet: '0x' + 'ee'.repeat(20), wallet_class: 'fresh', tx: '0x' + 'ff'.repeat(32),
    price_usd: 0.00005, mcap_usd: 48000 });
  if (t.p !== null) send(forecastMsg(t, T0));
}
await sleep(2500);

// ---------------------------------------------------------------- the browser
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') problems.push('console.error: ' + m.text()); });

const base = `http://127.0.0.1:${PORTS.web}`;
try {
  await page.goto(base + '/#/live', { waitUntil: 'networkidle2' });
  await page.waitForFunction('window.APTS && window.APTS.S.gotState', { timeout: 30000 });
  await sleep(3000);

  // ============================== §2 the row click ==============================
  const rows = await page.evaluate(() => [...document.querySelectorAll('#wlRows .wrowb')].map((e) => ({
    tag: e.tagName, href: e.getAttribute('href'), focus: e.dataset.focus, pressed: e.getAttribute('aria-pressed')
  })));
  say(rows.length >= 2, '§2', `the watchlist rendered ${rows.length} rows`);
  say(rows.length > 0 && rows.every((r) => r.tag === 'BUTTON'), '§2',
    `every row is a <button>, not a link — tags seen: ${[...new Set(rows.map((r) => r.tag))].join(', ')}`);
  say(rows.every((r) => r.href === null), '§2', 'no row carries an href at all');
  say(rows.every((r) => r.pressed === 'true' || r.pressed === 'false'), '§2',
    'each row states aria-pressed, as the approved mockup does');

  // click the row that is NOT currently focused, and watch the route and the hero
  const before = await page.evaluate(() => ({ hash: location.hash, hero: window.APTS.focusTok() && window.APTS.focusTok().token }));
  const target = rows.map((r) => r.focus).find((a) => a !== before.hero) || rows[0].focus;
  await page.click(`#wlRows .wrowb[data-focus="${target}"]`);
  await sleep(900);
  const afterClick = await page.evaluate(() => ({
    hash: location.hash, page: window.APTS.page(),
    hero: window.APTS.focusTok() && window.APTS.focusTok().token,
    heroSym: (document.querySelector('#tokhead .sym') || {}).textContent
  }));
  say(afterClick.hash === before.hash && afterClick.page === 'live', '§2',
    `clicking a row did NOT navigate: hash ${before.hash} -> ${afterClick.hash}, page ${afterClick.page}`);
  say(afterClick.hero === target, '§2',
    `and it DID focus that token in the Live hero: ${afterClick.heroSym} (${afterClick.hero.slice(0, 10)}…)`);

  // the hero's link is the one that navigates
  const heroLink = await page.evaluate(() => {
    const a = [...document.querySelectorAll('#tokhead a')].find((x) => /Open the token page/i.test(x.textContent));
    return a ? { href: a.getAttribute('href'), text: a.textContent.trim() } : null;
  });
  say(Boolean(heroLink), '§2', `the hero carries the "${heroLink ? heroLink.text : 'MISSING'}" link (href ${heroLink && heroLink.href})`);
  await page.evaluate(() => [...document.querySelectorAll('#tokhead a')].find((x) => /Open the token page/i.test(x.textContent)).click());
  await sleep(1200);
  const afterLink = await page.evaluate(() => ({ hash: location.hash, page: window.APTS.page(), pin: window.APTS.S.pin }));
  say(afterLink.page === 'token' && /^#\/token/.test(afterLink.hash), '§2',
    `clicking "Open the token page" DID navigate: ${afterLink.hash} (page ${afterLink.page})`);
  say(afterLink.pin === target, '§2', `and it opened the focused token, pinned: ${String(afterLink.pin).slice(0, 10)}…`);

  // a deep link typed into the address bar still works (task Y §2: keep them working)
  const deep = TOK.quiet.addr;
  await page.goto(base + '/#/token/' + deep, { waitUntil: 'networkidle2' });
  await sleep(1800);
  const afterDeep = await page.evaluate(() => ({ hash: location.hash, page: window.APTS.page(),
    pin: window.APTS.S.pin, focus: window.APTS.focusTok() && window.APTS.focusTok().token }));
  say(afterDeep.page === 'token' && afterDeep.pin === deep && afterDeep.focus === deep, '§2',
    `a deep link entered directly still opens and pins that token: ${afterDeep.hash}`);

  // and the Token page's own chips are still links (navigation, by design)
  const chip = await page.evaluate(() => {
    const c = document.querySelector('#tabs2 .tab');
    return c ? { tag: c.tagName, href: c.getAttribute('href') } : null;
  });
  say(Boolean(chip && chip.tag === 'A' && /^#\/token\//.test(chip.href || '')), '§2',
    `the Token page chips are still deep links: <${chip && chip.tag}> ${chip && chip.href}`);

  // ============================== §1 the withheld probability ==============================
  await page.goto(base + '/#/live', { waitUntil: 'networkidle2' });
  await sleep(2500);
  const shown = await page.evaluate(() => {
    const A = window.APTS;
    const rowsEl = [...document.querySelectorAll('#wlRows .wrowb')];
    return {
      globalWithheld: A.S.forecastDisplay && A.S.forecastDisplay.withheld,
      globalLabel: A.S.forecastDisplay && A.S.forecastDisplay.label,
      rowText: rowsEl.map((e) => e.querySelector('.pv').textContent.trim()),
      reasons: rowsEl.map((e) => A.withheldReason(A.S.byAddr.get(e.dataset.focus))),
      shownProbs: rowsEl.map((e) => A.shownProb(A.S.byAddr.get(e.dataset.focus))),
      heroBig: (document.querySelector('#chance .big') || {}).textContent,
      heroCap: (document.querySelector('#chance .cap') || {}).textContent,
      anyPercent: rowsEl.some((e) => /\d+\s*%/.test(e.textContent))
    };
  });
  if (!SHOW) {
    say(shown.globalWithheld === true, '§1', `the page was told forecasts are withheld: label "${shown.globalLabel}"`);
    say(shown.shownProbs.every((p) => p === null), '§1',
      `no row has a printable probability: shownProb = ${JSON.stringify(shown.shownProbs)}`);
    say(!shown.anyPercent, '§1', 'no percentage is printed on any watchlist row');
    say(shown.rowText.every((t) => /no forecast/i.test(t)), '§1',
      `every row says why instead: ${JSON.stringify([...new Set(shown.rowText)])}`);
    say(/model update in progress/i.test(shown.heroCap || ''), '§1',
      `the hero says: "${(shown.heroCap || '').trim()}" (the big number is "${(shown.heroBig || '').trim()}")`);
  } else {
    say(shown.shownProbs.some((p) => p !== null), '§1',
      `with --show-forecasts the band decides again: shownProb = ${JSON.stringify(shown.shownProbs)}`);
  }

  // the banner, §2 of the owner's note: one sentence, no internal names
  const banner = await page.evaluate(() => {
    const b = document.querySelector('#obLive .obanner');
    return b ? b.textContent.trim() : null;
  });
  say(banner === 'Trading is off; forecasts are being graded', '§2b',
    `the public banner is exactly one sentence: "${banner}"`);
  say(banner !== null && !/APTS_TRADING_ENABLED|n=\d+|v[\d.]+-trader|calibration map/i.test(banner), '§2b',
    'and it names no environment variable, sample count or model version');

  say(problems.length === 0, '·', problems.length ? 'console problems: ' + problems.join(' | ') : 'no console errors on the page');
} finally {
  await browser.close();
  trader.kill('SIGTERM');
  await sleep(700);
  try { trader.kill('SIGKILL'); } catch (e) {}
  await new Promise((r) => web.close(r));
  await new Promise((r) => outcomeSrv.close(r));
  await new Promise((r) => wss.close(r));
}

const bad = out.filter(([o]) => o === false).length;
console.log('\nVANTAGE: headless Chrome on this server, against a scripted engine and a real apts-trader.');
console.log('This is NOT the owner\'s browser (REPORTING_RULES 4).');
console.log(bad ? `\nFAILED — ${bad} of ${out.length} checks` : `\nPASSED — ${out.length} checks`);
process.exit(bad ? 1 : 0);
