#!/usr/bin/env node
/**
 * TASK AR — NO TEST MAY NAME A PORT.
 *
 * WHY THIS IS A TEST AND NOT A NOTE. The suites have been fixed three times for collisions that
 * were not defects, and each time somebody put a port number back:
 *
 *   - task AP: `engine/test/calibration.test.js` died on EADDRINUSE 127.0.0.1 port 7899, held by
 *     ANOTHER SESSION's engine;
 *   - task AQ: `tradingswitch` errored on ECONNREFUSED to the harness's fixed api port and passed
 *     standalone, which is exactly the signature that trains people to re-run instead of read;
 *   - task AR: two `node test/run.js` runs at once, both bound to 7951/7960/7952.
 *
 * The cost is not the failed run. It is that **the trading-switch safety test** — the one that
 * proves no order is placed without authority — is the test that fails this way, and the lead
 * once read that as a regression and stopped a deploy. A safety test that cries wolf is worse
 * than no safety test. So the prohibition is enforced by a scan, and the scan is proved to fire.
 *
 * WHAT COUNTS AS NAMING A PORT (in `engine/test/` and `trader/test/`, comments excluded — a
 * comment recording where a past measurement was taken is history, not a binding):
 *
 *   D1  a URL literal carrying a numeric port — `http://127.0.0.1:7952`, `ws://127.0.0.1:7899`.
 *       `http://127.0.0.1:${apiPort}` does NOT match: there is no number there.
 *   D2  `port: <number>` in an options object, where the number is not 0. Port 0 is the whole
 *       point — it is how you ask the kernel instead of telling it.
 *   D3  `.listen(<number>` where the number is not 0.
 *   D4  a port-named constant given a numeric default — `process.env.TEST_ENGINE_PORT || 7951`.
 *
 * Run:  node test/no-fixed-ports.test.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const ROOTS = ['engine/test', 'trader/test'];

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};

/* ------------------------------------------------------------------ comments are not bindings */

/**
 * Block comments go entirely. A line comment goes only when its `//` is NOT preceded by a colon,
 * because `'ws://127.0.0.1:' + port` is a string, not a comment — and that string is precisely
 * what this file exists to read.
 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/* ------------------------------------------------------------------------------ the detectors */

const D = [
  ['D1 url literal with a numeric port', /(?:https?|wss?):\/\/[A-Za-z0-9_.\-[\]]*:(\d{2,5})\b/g],
  ['D2 `port:` given a number', /\bport\s*:\s*(\d+)/gi],
  ['D3 `.listen(` given a number', /\.listen\s*\(\s*(\d+)/g],
  ['D4 a PORT constant with a numeric default', /PORT\w*\s*(?:\|\||,)\s*(\d{2,5})\b/gi]
];

/** @returns {Array<{line:number, detector:string, port:number, text:string}>} */
function scanText(raw) {
  const text = stripComments(raw);
  const hits = [];
  const lineAt = (i) => text.slice(0, i).split('\n').length;
  for (const [name, re] of D) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const port = Number(m[1]);
      if (port === 0) continue;                       // port 0 IS the fix
      hits.push({ line: lineAt(m.index), detector: name, port, text: text.slice(m.index, m.index + 90).split('\n')[0].trim() });
    }
  }
  return hits;
}

function filesUnder(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return [abs];
  const out = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    out.push(...filesUnder(path.join(rel, e.name)));
  }
  return out;
}

console.log('no-fixed-ports (task AR): no test names a port');

/* 1. THE RULE. */
const found = [];
let scanned = 0;
for (const r of ROOTS) {
  for (const f of filesUnder(r)) {
    if (!/\.(js|mjs|cjs)$/.test(f)) continue;
    scanned++;
    for (const h of scanText(fs.readFileSync(f, 'utf8'))) found.push({ file: path.relative(ROOT, f), ...h });
  }
}
if (found.length) for (const f of found) console.error(`      ${f.file}:${f.line}  [${f.detector}]  ${f.text}`);
ok(found.length === 0, 'no file under engine/test or trader/test binds or dials a hard-coded port',
  `${scanned} file(s) scanned, ${found.length} hit(s)`);
ok(scanned >= 25, 'the scan actually reached the test trees (a scan of nothing passes trivially)', `${scanned} files`);

/* 2. REPORTING_RULES 7 — THE GUARD MUST BE SEEN TO FIRE, on the real historical lines.
 *
 * The fixtures are ASSEMBLED, never written out — `${P(7899)}` is not `:7899` — so this file can
 * carry the very lines it forbids without exempting itself from its own scan. An exemption list is
 * how a scanner stops scanning. */
const P = (n) => String(n);
console.log('  --- MUTATIONS: the real lines this task removed must all be caught ---');
const MUTATIONS = [
  ['engine/test/calibration.test.js, as it was', `  const ws = new EngineWs({ port: ${P(7899)} });`],
  ['…and the client it dialled', `  const client = new WebSocket('ws://127.0.0.1:${P(7899)}');`],
  ['trader/test/harness.js, as it was', `  engine: Number(process.env.TEST_ENGINE_PORT || ${P(7951)}),`],
  ["forecastvisibility's outcome stub, as it was", `  return new Promise((r) => srv.listen(${P(7972)}, '127.0.0.1', () => r(srv)));`],
  ['a plain http base url', `const base = 'http://127.0.0.1:${P(7902)}/api/state';`],
  ['a wss url', `const s = new WebSocket('wss://127.0.0.1:${P(7846)}/ws');`],
  ['a port constant with a numeric fallback', `const PORT = process.env.TEST_API_PORT || ${P(7883)};`]
];
for (const [what, line] of MUTATIONS) {
  const hits = scanText(line);
  ok(hits.length > 0, `GUARD FIRES: ${what}`, hits.length ? `${hits[0].detector} → port ${hits[0].port}` : 'NOT CAUGHT');
}

/* 3. AND IT MUST STAY QUIET ON THE FIX — otherwise the only way to pass is to stop testing. */
console.log('  --- NON-MUTATIONS: the ephemeral idiom must not be flagged ---');
const QUIET = [
  ['an interpolated port', 'const base = `http://127.0.0.1:${apiPort}/api/health`;'],
  ['an interpolated ws url', 'const ws = new WebSocket(`ws://127.0.0.1:${PORTS.api}/ws`);'],
  ['asking the kernel', "const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });"],
  ['listening on 0', "server.listen(0, '127.0.0.1', () => resolve(server.address().port));"],
  ['reading the assignment back', 'const bound = ws.wss.address().port;'],
  ['a BLOCK comment recalling where a measurement was taken',
    `/**\n * REPRODUCED first (vantage: on the server, ws://127.0.0.1:${P(7811)}, 22 s)\n */`],
  ['a LINE comment recalling the old number',
    `  // this test used to dial port ${P(7899)} and collided with another session`],
  ['a diagnostic string that is not a url', `throw new Error('EADDRINUSE 127.0.0.1:${P(7899)} — someone else holds it');`]
];
for (const [what, line] of QUIET) {
  const hits = scanText(line);
  ok(hits.length === 0, `stays quiet: ${what}`, hits.length ? `WRONGLY CAUGHT by ${hits[0].detector}` : '');
}

console.log(`\n${failures === 0 ? 'NO FIXED PORTS' : 'FAILED'} — ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
