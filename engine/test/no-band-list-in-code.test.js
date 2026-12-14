#!/usr/bin/env node
/**
 * TASK AJ — OWNER_RULES 3.15.4, made enforceable.
 *
 *   "THE SERVED BAND SET LIVES IN THE MODEL ARTIFACT AND NOWHERE ELSE. `forecast_bands_s` in
 *    the artifact is read by the engine. **There is no band list in code.** A band set that
 *    lives in two places will disagree in exactly the way AB's `[60]` and 3.13's set already
 *    disagreed. One source."
 *
 * The rule exists because the disagreement had already happened: `analysis/AB-v22/model-v2.2.json`
 * declares `forecast_bands_s: [60]` (task V's contiguity rule) while OWNER_RULES 3.13 names a
 * non-contiguous four-band launch set. Two places, two answers, and nothing objected.
 *
 * A comment saying "do not put a band list here" is not a guard; REPORTING_RULES 7 says a guard
 * counts only when a test proves it FIRES. So this file SCANS the source and FAILS the suite when
 * a band list appears in it — and then plants one and proves the scan catches it.
 *
 * WHAT COUNTS AS A BAND LIST. Two independent detectors, because a band set can be written either
 * as a literal or under a telling name:
 *
 *   D1  an array-of-pairs literal whose numbers look like SECONDS — at least one number written
 *       as a bare integer greater than 1. This is what `[[0, 60], [120, 300]]` looks like, and it
 *       deliberately does NOT match the probability bins that legitimately live in
 *       `engine/tools/backtest.js` and `trader/src/grading/accuracy.js`, whose numbers are
 *       fractions of 1.
 *   D2  an identifier that names bands — `…BANDS`, `bands`, `forecast_bands_s`, `servedBands`,
 *       `producedBands` — assigned an array LITERAL. `bands = null`, `bands: bands` and
 *       `input.bands` are not assignments of a list and do not match.
 *
 * SCOPE. The source the two processes actually run: `engine/config.js`, `engine/src`,
 * `engine/tools`, `trader/src`, `web/app/src`. Test files are deliberately NOT scanned — a test
 * must be able to write a band set down in order to test one, and a band list hidden in a test is
 * not the failure this rule is about. THERE ARE NO EXEMPTIONS INSIDE THE SCANNED ROOTS: not for
 * a comment, not for a usage example in a help string. An exemption list is the second place.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const ROOTS = [
  'engine/config.js',
  'engine/src',
  'engine/tools',
  'trader/src',
  'web/app/src'
];

/**
 * TASK AR — the planted mutation file is a SHARED MUTABLE RESOURCE. Two copies of this suite
 * running at once both wrote `engine/src/__band_list_mutation__.js`, so run A's clean scan saw
 * run B's plant and failed the rule, and either run's cleanup deleted the other's file. The name
 * is therefore unique per process, and the scan IGNORES any plant that is not this process's own.
 */
const PLANT_PREFIX = '__band_list_mutation__';
const PLANT_BASE = `${PLANT_PREFIX}${process.pid}_${crypto.randomBytes(3).toString('hex')}.js`;

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};

/* --------------------------------------------------------------- the two detectors */

/** D1: an array of numeric pairs in which some number is a bare integer > 1 (i.e. seconds). */
const PAIR_ARRAY = /\[\s*\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/g;
/** D2: a band-ish identifier assigned an array literal. */
const NAMED_BANDS = /\b(?:[A-Za-z_]*BANDS|bands|forecast_bands_s|servedBands|producedBands|served_bands|band_list)\s*[:=]\s*\[/g;

const looksLikeSeconds = (a, b) => [a, b].some((t) => /^-?\d+$/.test(t) && Math.abs(Number(t)) > 1);

/**
 * Scanned over the WHOLE file, not line by line: `const LAUNCH_BANDS = [\n  [0, 60],\n];` is a
 * band list and a per-line scan would only ever see one half of it.
 * @returns {Array<{line:number, detector:string, text:string}>}
 */
function scanText(text) {
  const hits = [];
  const lineAt = (idx) => text.slice(0, idx).split('\n').length;
  const snippet = (idx) => text.slice(idx, idx + 160).split('\n').join(' ').trim();
  let m;
  PAIR_ARRAY.lastIndex = 0;
  while ((m = PAIR_ARRAY.exec(text)) !== null) {
    if (looksLikeSeconds(m[1], m[2])) hits.push({ line: lineAt(m.index), detector: 'D1 pair-array in seconds', text: snippet(m.index) });
  }
  NAMED_BANDS.lastIndex = 0;
  while ((m = NAMED_BANDS.exec(text)) !== null) {
    hits.push({ line: lineAt(m.index), detector: 'D2 band-named identifier assigned a literal array', text: snippet(m.index) });
  }
  return hits;
}

function filesUnder(p) {
  const abs = path.join(ROOT, p);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return [abs];
  const out = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue;
    // Another concurrent run's planted mutation is not our source tree (task AR).
    if (e.name.startsWith(PLANT_PREFIX) && e.name !== PLANT_BASE) continue;
    out.push(...filesUnder(path.join(p, e.name)));
  }
  return out;
}

function scanRoots(extraRoots = []) {
  const found = [];
  for (const r of ROOTS.concat(extraRoots)) {
    for (const f of filesUnder(r)) {
      if (!/\.(js|mjs|cjs)$/.test(f)) continue;
      const hits = scanText(fs.readFileSync(f, 'utf8'));
      for (const h of hits) found.push({ file: path.relative(ROOT, f), ...h });
    }
  }
  return found;
}

/* ------------------------------------------------------------------------ the assertions */

console.log('no-band-list-in-code (OWNER_RULES 3.15.4)');

// 1. THE RULE: nothing under the scanned roots contains a band list.
const found = scanRoots();
if (found.length) {
  for (const f of found) console.error(`      ${f.file}:${f.line}  [${f.detector}]  ${f.text}`);
}
ok(found.length === 0, 'no band list appears anywhere in the scanned source',
  `${ROOTS.length} roots scanned, ${found.length} hit(s)`);

// 2. THE SINGLE SOURCE EXISTS AND IS THE ARTIFACT. A scan that passes because nobody declares a
//    band set anywhere would be a false pass: the rule is ONE place, not NO place.
const artifact = process.env.APTS_V2_MODEL || path.join(ROOT, 'engine', 'model', 'v2.2.json');
let art = null;
try { art = JSON.parse(fs.readFileSync(artifact, 'utf8')); } catch (e) { /* reported below */ }
ok(art !== null, 'the artifact that is supposed to hold the band set is readable', artifact);
ok(!!(art && Array.isArray(art.forecast_bands_s) && art.forecast_bands_s.length
  && Array.isArray(art.forecast_bands_s[0])),
'the served band set IS declared, in the artifact',
art ? JSON.stringify(art.forecast_bands_s) : 'unreadable');
ok(!!(art && typeof art.forecast_bands_source === 'string' && art.forecast_bands_source.length),
  'the artifact records WHICH OWNER DECISION chose that set',
  art && art.forecast_bands_source ? art.forecast_bands_source.slice(0, 90) + '…' : 'absent');

// 3. THE ENGINE READS IT FROM THERE. A rule about where the set lives is worth nothing if the
//    code that gates on it does not read that place.
{
  const v2 = fs.readFileSync(path.join(ROOT, 'engine', 'src', 'model', 'v2.js'), 'utf8');
  ok(/this\.a\.forecast_bands_s/.test(v2), 'V2Model.servedBands reads `forecast_bands_s` off the artifact');
  const cfg = fs.readFileSync(path.join(ROOT, 'trader', 'src', 'config.js'), 'utf8');
  ok(/artifact\.forecast_bands_s/.test(cfg), 'the trader reads `forecast_bands_s` off the same artifact');
}

/* ---------------------------------------------------------------------------------------
 * 4. REPORTING_RULES 7 — THE GUARD MUST BE SEEN TO FIRE.
 *    Plant each shape of band list in a real file under a scanned root and assert the scan
 *    catches it. A scanner that has never caught anything is a regex, not a guard.
 * ------------------------------------------------------------------------------------- */
console.log('  --- MUTATIONS: the scan must catch a band list that is actually there ---');
const planted = path.join(ROOT, 'engine', 'src', PLANT_BASE);
const MUTATIONS = [
  ['a bare array-of-pairs literal in seconds',
    'const x = [[0, 60], [120, 300], [300, 600], [1800, 7200]];\nmodule.exports = x;\n'],
  ['a band set under a SHOUTING name, BROKEN ACROSS LINES so a per-line scan would miss the pairs',
    'const LAUNCH_BANDS = [\n  [0, 60],\n  [1800, 7200],\n];\nmodule.exports = LAUNCH_BANDS;\n'],
  ['a pair array broken across lines under a name that says nothing',
    'const x = [\n  [0, 60],\n  [1800, 7200]\n];\nmodule.exports = x;\n'],
  ['a band set smuggled in as an object field',
    'module.exports = { forecast_bands_s: [[0, 60]] };\n'],
  ['a band set written as a default parameter',
    'function f(bands = [[0, 60], [1800, 7200]]) { return bands; }\nmodule.exports = f;\n'],
  ['a band set hidden in a COMMENT (a comment drifts out of step exactly as a constant does)',
    '// the served set is [[0, 60], [1800, 7200]]\nmodule.exports = null;\n']
];
try {
  for (const [name, body] of MUTATIONS) {
    fs.writeFileSync(planted, body);
    const hits = scanText(body);
    ok(hits.length > 0, `GUARD FIRES: ${name}`, hits.length ? `${hits[0].detector} at line ${hits[0].line}` : 'NOT CAUGHT');
    const whole = scanRoots().filter((h) => h.file.endsWith(PLANT_BASE));
    ok(whole.length > 0, `GUARD FIRES through the full scan: ${name}`, `${whole.length} hit(s)`);
  }
} finally {
  if (fs.existsSync(planted)) fs.unlinkSync(planted);
}
ok(!fs.existsSync(planted), 'the planted file was removed again');

// 5. AND IT MUST NOT FIRE ON THE THINGS THAT ARE NOT BAND LISTS — otherwise the only way to keep
//    the suite green is to add exemptions, and an exemption list is the second place again.
console.log('  --- NON-MUTATIONS: the scan must stay quiet on numbers that are not ages ---');
const QUIET = [
  ['probability bins (engine/tools/backtest.js)',
    'const BINS = [[0, 0.1], [0.1, 0.2], [0.9, 1.01]];\n'],
  ['probability bins (trader/src/grading/accuracy.js)',
    'const BINS = [[0.4, 0.5], [0.5, 0.6], [0.8, 1.0]];\n'],
  ['a null band variable', 'let bands = null;\n'],
  ['reading bands off an input', 'const b = input.bands;\nif (Array.isArray(inp.bands)) {}\n'],
  ['bands passed through, not declared', 'return { bands: bands, bandsSource };\n']
];
for (const [name, body] of QUIET) {
  const hits = scanText(body);
  ok(hits.length === 0, `stays quiet: ${name}`, hits.length ? `FALSE POSITIVE: ${hits[0].detector}` : '');
}

console.log(failures === 0
  ? 'NO BAND LIST IN CODE — the served set exists in exactly one place, the artifact.'
  : `no-band-list-in-code FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
