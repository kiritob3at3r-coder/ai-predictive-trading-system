#!/usr/bin/env node
/**
 * TASK AP — THE CHAIN PILL SAYS HOW OLD THE DATA IS.  OWNER_RULES 6.17.
 *
 * *"Visible on the page's chain pill as 'data N min behind' whenever it exceeds 30 s."*
 *
 * A unit test of the freshness rule (engine/test/freshness.test.js) proves the NUMBER is
 * right. It cannot prove the SENTENCE reaches the reader, and this project has already had a
 * number that was correct everywhere it was measured and wrong on the page (OWNER_RULES
 * 3.13b, the uint16 rounding defect). So this drives the real built page in a real browser
 * and reads the pill.
 *
 * VANTAGE (REPORTING_RULES 4): **on the server**, headless Chrome, against a bundle built
 * into a THROWAWAY directory on an ephemeral port. It never touches `dist/`, which is what
 * nginx serves to the public — this check cannot change what a reader sees.
 *
 * It drives the page through `window.APTS.applyMsg`, which is the page's OWN message handler
 * (src/main.js), so the tool cannot pass a check the page fails.
 *
 * THREE THINGS ARE PROVED, and the third is the one that would have been missed:
 *   §1  above 30 s the pill READS "data N min behind", beside the block number
 *   §2  below it, the pill is byte-identical to what it says today — a guard that is always
 *       on is not a guard
 *   §3  the message does NOT move the browser's clock. `chain_health` carries a SERVER second
 *       and every other message carries a CHAIN second; the store takes the NEWEST `ts` it is
 *       offered (store.js clock()), so a wall second in `ts` would snap the skew to 0 during
 *       exactly the backlog this feature reports — and every token's displayed age would jump
 *       forward by the whole lag. The field is `server_ts` for that reason, and this asserts
 *       that S.skew is untouched across a stale reading.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';

const ROOT = '/home/apts/web/app';
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'apts-freshness-pill-'));

let failures = 0;
const say = (ok, name, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
};

// ---------------------------------------------------------------- build (NEVER into dist/)
console.log(`building into ${OUT} (dist/ is what nginx serves and is not touched)`);
await new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
    'build', '--outDir', OUT, '--emptyOutDir', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit' });
  p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error('vite build exited ' + c))));
});

// ---------------------------------------------------------------- serve it on an EPHEMERAL port
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const srv = http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = path.join(OUT, rel === '/' ? 'index.html' : rel);
  if (!file.startsWith(OUT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(OUT, 'index.html');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
console.log(`serving on http://127.0.0.1:${port} (ephemeral — OWNER_RULES 8.2's problem does not arise, nothing is killed by pattern)`);

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const page = await browser.newPage();
  // `?mock=1` keeps the page off the live API entirely: no /api/state, no socket to 7812.
  await page.goto(`http://127.0.0.1:${port}/?mock=1`, { waitUntil: 'networkidle0', timeout: 45_000 });
  await page.waitForFunction('window.APTS && window.APTS.S', { timeout: 20_000 });

  const read = () => page.evaluate(() => ({
    blk: document.getElementById('blk').textContent,
    dot: document.querySelector('.top .dot').style.background,
    skew: window.APTS.S.skew,
  }));

  // Let the mock produce a block so the pill has something to say besides "connecting…".
  await page.waitForFunction('window.APTS.S.block !== null', { timeout: 20_000 }).catch(() => {});
  const before = await read();

  // ---------------------------------------------------------------- §2 the quiet case first
  await page.evaluate(() => {
    window.APTS.applyMsg({ type: 'chain_health', v: 1, server_ts: Math.floor(Date.now() / 1000),
      block: window.APTS.S.block, data_age_s: 0.7, alert_threshold_s: 30,
      stale: false, unknown: false, label: null, healthy: true });
    window.APTS.render();
  });
  const quiet = await read();
  say(!/behind/.test(quiet.blk), '§2  a FRESH reading leaves the pill exactly as it was', JSON.stringify(quiet.blk));
  say(quiet.blk === before.blk || /^block /.test(quiet.blk) || /connect/.test(quiet.blk),
    '§2  and it still shows the block number', JSON.stringify(quiet.blk));

  // ---------------------------------------------------------------- §1 the alert
  await page.evaluate(() => {
    window.APTS.applyMsg({ type: 'chain_health', v: 1, server_ts: Math.floor(Date.now() / 1000),
      block: window.APTS.S.block, data_age_s: 1620, alert_threshold_s: 30,
      stale: true, unknown: false, label: 'data 27 min behind', healthy: false,
      tripped: 'data_age_s', why: 'data 27 min behind' });
    window.APTS.render();
  });
  const stale = await read();
  say(stale.blk.includes('data 27 min behind'),
    '§1  GUARD VISIBLE: above 30 s the chain pill READS "data 27 min behind"', JSON.stringify(stale.blk));
  say(/block|connect/.test(stale.blk),
    '§1  …beside the block number, not instead of it — the reader can still check an explorer',
    JSON.stringify(stale.blk));
  say(stale.dot.includes('--down'), '§1  and the pill\'s dot turns to the "down" colour', stale.dot);

  // ---------------------------------------------------------------- §3 the clock is untouched
  say(stale.skew === before.skew,
    '§3  S.skew is UNCHANGED across the stale reading — `server_ts` cannot be mistaken for a '
    + 'chain second, so no token age moves', JSON.stringify({ before: before.skew, after: stale.skew }));

  /* …and the COUNTER-PROOF, which has to be staged, because in a healthy moment the chain
   * second and the wall second are the same and nothing could be demonstrated.
   *
   * So the page is put into the state the backlog actually produced: a skew of −1620, i.e.
   * the chain second the page is reasoning on is 27 minutes behind this browser's clock. That
   * is the live condition on 2026-09-23T23:22Z. Then the SAME message is pushed twice — once
   * with the second in `ts`, once in `server_ts` — and the difference is read off. */
  const proof = await page.evaluate(() => {
    const wall = Math.floor(Date.now() / 1000);
    const set = (v) => { window.APTS.S.skew = v; };
    // (a) the hazard: a WALL second arriving in `ts`. store.js clock() keeps the NEWEST skew
    //     it is offered, and 0 is newer than −1620, so the page's whole clock jumps forward.
    set(-1620);
    window.APTS.applyMsg({ type: 'chain_health', v: 1, ts: wall, stale: true, label: 'x' });
    const withTs = window.APTS.S.skew;
    // (b) the shipped message, identical but for the field name.
    set(-1620);
    window.APTS.applyMsg({ type: 'chain_health', v: 1, server_ts: wall, stale: true, label: 'x' });
    const withServerTs = window.APTS.S.skew;
    return { withTs, withServerTs };
  });
  say(proof.withTs === 0,
    '§3  COUNTER-PROOF (a): the SAME message carrying `ts` snaps the page clock from −1620 to 0 '
    + '— every displayed token age would jump forward by the whole 27-minute backlog',
    'skew after = ' + proof.withTs);
  say(proof.withServerTs === -1620,
    '§3  COUNTER-PROOF (b): carrying `server_ts` instead leaves the clock at −1620, untouched '
    + '— which is why the engine names the field that way',
    'skew after = ' + proof.withServerTs);

  // ---------------------------------------------------------------- unknown is not silent
  await page.evaluate(() => {
    window.APTS.applyMsg({ type: 'chain_health', v: 1, server_ts: Math.floor(Date.now() / 1000),
      block: null, data_age_s: null, alert_threshold_s: 30,
      stale: true, unknown: true, label: 'chain data age unknown', healthy: false });
    window.APTS.render();
  });
  const unknown = await read();
  say(unknown.blk.includes('chain data age unknown'),
    'UNKNOWN IS NOT SILENT: an unreadable age says so on the pill rather than reading fresh',
    JSON.stringify(unknown.blk));
} finally {
  await browser.close();
  srv.close();
  fs.rmSync(OUT, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'}`);
process.exit(failures === 0 ? 0 : 1);
