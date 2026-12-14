#!/usr/bin/env node
/**
 * TASK AU — OWNER_RULES 3.23.6: THE CREW LINE READS "not used by this model".
 *
 * VANTAGE: headless Chrome ON THIS SERVER (REPORTING_RULES 4). A pass here is not a pass in the
 * owner's browser; it is the closest this box gets, and it is stated as such.
 *
 * It touches NOTHING production (8.1). It serves a BUILT bundle (default: the real
 * `web/app/dist`; pass --dist=<path> to check a shadow build before the live one is replaced)
 * from an EPHEMERAL port, with `/api/state` answered from a snapshot this file holds in memory.
 * No trader, no engine, no database, no restart.
 *
 * REPORTING_RULES 7 — the guard is made to FIRE and then shown NOT firing:
 *   1. a forecast declaring `points_unused: ["crew"]` must print "not used by this model" for
 *      Crew and must NOT print a Crew points number;
 *   2. the SAME forecast with `points_unused: []` must print the number again, so the test can
 *      tell the rule from its absence;
 *   3. a forecast with NO declaration (an older engine) must behave exactly as before — absent is
 *      UNKNOWN and renders no claim either way (6.7a).
 *
 *   node tools/crew-line-check.mjs [--dist=/path/to/dist]
 */
import puppeteer from 'puppeteer';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const DIST = (process.argv.find((a) => a.startsWith('--dist=')) || '--dist=/home/apts/web/app/dist').slice(7);
const TOKEN = '0x' + 'ab'.repeat(20);
const T0 = Math.floor(Date.now() / 1000);

let failures = 0, checks = 0;
const say = (ok, line) => { checks++; if (!ok) failures++; console.log((ok ? 'PASS  ' : 'FAIL  ') + line); };

/** The one thing under test, injected into an otherwise ordinary snapshot. */
function state(pointsUnused) {
  const fc = {
    id: `${TOKEN}:100`, token: TOKEN, sym: 'CREWTEST', block: 100, ts: T0,
    model_version: 'v2.2', runs: 2000,
    p_target: 0.38, p_timeout: 0.3, p_stop: 0.32, p_raw: 0.37, naive: 0.25, p_momentum: null,
    points: { scout: 0.02, crew: 0, wal: 0.04, flow: 0.07 },
    evidence: {
      scout: { line: 'Scout: direct deploy.', src: 'contract_creations' },
      crew: { line: 'Crew: 3 crews present among 12 buyers.', src: 'crews' },
      wal: { line: 'Wallets: 2 good buyers.', src: 'wallet_scores' },
      flow: { line: 'Flow: 19 swaps in 60 s.', src: 'raw_swaps' }
    },
    ref_price_usd: 0.001, mcap_usd: 12000, expected_arrivals: [], outside_training_range: false
  };
  if (pointsUnused !== undefined) fc.points_unused = pointsUnused;
  return {
    v: 1, ts: T0, block: 100, chain_ts: T0,
    mode: 'observe_only', mode_info: { mode: 'observe_only', paper_only: true },
    tokens: [{ token: TOKEN, sym: 'CREWTEST', name: 'Crew Test', status: 'watch', block: 100, ts: T0,
      mcap_usd: 12000, holders: 40, age_s: 30, dev_share: 0.02, crew_exits: 0, deployer: null,
      creation_kind: 'curve', p: 0.38, held: false, trades_60s: 3, outside_training_range: false }],
    forecasts: { [TOKEN]: fc },
    trades: [], forecast_history: {}, history: { window_s: 120, trades: 0, forecast_points: 0 },
    positions: [], bankroll: { equity: 1000, realized: 0, fees: 0, trades: 0, wins: 0, ts: T0 },
    accuracy: { basis: '3.14', population: 'apts.served_grades', model_version: 'v2.2',
      brier: 0.1458, naive_brier: 0.1612, skill: 0.0954, n: 67925, graded_today: 0, bins: [] },
    forecast_display: { withheld: false, reason: null, label: null, training_window_s: 7200 },
    calls: [], orders: [], feed: [], funnel: null, versions: [], crews: []
  };
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
let current = state(['crew']);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/state') {
    const b = JSON.stringify(current);
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
    return res.end(b);
  }
  if (url.pathname.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
  let f = path.join(DIST, url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, ''));
  if (!f.startsWith(DIST) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;          // ephemeral: task AR — this file names no port
console.log(`# serving ${DIST} on http://127.0.0.1:${PORT} (ephemeral)`);

const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
const page = await browser.newPage();

async function tokenPage() {
  await page.goto(`http://127.0.0.1:${PORT}/#/token/${TOKEN}`, { waitUntil: 'networkidle0' });
  await page.reload({ waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 900));
  return page.evaluate(() => {
    const box = [...document.querySelectorAll('#reason > div')].find((d) => /Crew/.test(d.textContent));
    const eq = document.querySelector('#why .eq');
    return {
      crewBox: box ? box.textContent.replace(/\s+/g, ' ').trim() : null,
      eqText: eq ? eq.textContent.replace(/\s+/g, ' ').trim() : null,
      allText: document.body.innerText
    };
  });
}

console.log('\n== 1. the declaration is present: points_unused ["crew"]');
current = state(['crew']);
let r = await tokenPage();
console.log(`   crew box: ${JSON.stringify(r.crewBox)}`);
say(/not used by this model/.test(r.crewBox || ''), 'GUARD FIRES: the Crew line reads "not used by this model"');
say(!/[+−-]\s*0\.0 points/.test(r.crewBox || ''), 'and it prints NO points number for Crew (no "+0.0 points")');
say(/3 crews present/.test(r.crewBox || ''), 'the Crew agent`s own evidence line is still shown — it looked, it just casts no vote');

console.log('\n== 2. the SAME page with points_unused [] — the rule is off, the number is back');
current = state([]);
r = await tokenPage();
console.log(`   crew box: ${JSON.stringify(r.crewBox)}`);
say(!/not used by this model/.test(r.crewBox || ''), 'no "not used by this model" when the model declares every layer used');
say(/points/.test(r.crewBox || ''), 'and the points number is printed again — so the check can tell the rule from its absence');

console.log('\n== 3. NO declaration at all (an older engine) — absent is UNKNOWN, nothing changes');
current = state(undefined);
r = await tokenPage();
console.log(`   crew box: ${JSON.stringify(r.crewBox)}`);
say(!/not used by this model/.test(r.crewBox || ''), 'absent means unknown: no claim is made either way (6.7a)');
say(/points/.test(r.crewBox || ''), 'the page renders exactly as it did before the field existed');

console.log('\n== 4. the LIVE page equation drops an unused term');
current = state(['crew']);
await page.goto(`http://127.0.0.1:${PORT}/#/live`, { waitUntil: 'networkidle0' });
await page.reload({ waitUntil: 'networkidle0' });
await new Promise((r2) => setTimeout(r2, 900));
const eq1 = await page.evaluate(() => { const e = document.querySelector('#why .eq'); return e ? e.textContent.replace(/\s+/g, ' ').trim() : null; });
console.log(`   equation: ${JSON.stringify(eq1)}`);
say(eq1 !== null && !/Crew/.test(eq1), 'the equation carries no Crew term when the model declares no crew feature');
say(eq1 !== null && /Scout/.test(eq1) && /Flow/.test(eq1), 'and every layer the model DOES use is still a term');
current = state([]);
await page.reload({ waitUntil: 'networkidle0' });
await new Promise((r2) => setTimeout(r2, 900));
const eq2 = await page.evaluate(() => { const e = document.querySelector('#why .eq'); return e ? e.textContent.replace(/\s+/g, ' ').trim() : null; });
console.log(`   equation: ${JSON.stringify(eq2)}`);
say(eq2 !== null && /Crew/.test(eq2), 'with the declaration empty the Crew term is back — the guard is a rule, not a deletion');

await browser.close();
server.close();
console.log(`\n${failures ? 'CREW LINE CHECK FAILED' : 'CREW LINE CHECK PASSED'} — ${checks - failures} of ${checks} checks passed. Vantage: headless Chrome on this server.`);
process.exit(failures ? 1 : 0);
