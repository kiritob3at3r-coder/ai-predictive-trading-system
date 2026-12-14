#!/usr/bin/env node
/**
 * TASK AJ — WHAT THE INSTALLED ARTIFACT ACTUALLY SERVES.
 *
 * `forecastvisibility.test.js` proves the visibility FUNCTION handles bands, using a fixture.
 * This file proves the two processes agree about WHICH bands, for the artifact that is really
 * being installed — OWNER_RULES 3.15.4's "one source", checked rather than asserted.
 *
 * THE DEFECT THIS FILE EXISTS FOR, found while installing:
 *   the engine reads its artifact from `APTS_V2_MODEL` (engine/src/model/v2.js MODEL_PATH);
 *   `trader/src/config.js` read `APTS_MODEL_FILE`. Two names for one file. AI's prepared install
 *   line sets only the engine's. The engine would have run v2.2's bands while the trader read
 *   `model/v2.json`, found no `forecast_bands_s`, and published the single 120 s window — the
 *   band set living in two places and disagreeing, arriving through the environment instead of
 *   through the code. Fixed by reading `APTS_V2_MODEL` first; asserted here so it cannot return.
 *
 * REPORTING_RULES 7: every band the owner withheld is shown REFUSING to serve a probability,
 * and the refusal is produced by the real `forecastVisibility` over the real artifact.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const V22 = path.join(ROOT, 'engine', 'model', 'v2.2.json');
const V2 = path.join(ROOT, 'engine', 'model', 'v2.json');
const vis = require('../src/forecastvisibility.js');

let failures = 0;
const ok = (name, fn) => {
  try { fn(); console.log('  ok   ' + name); }
  catch (e) { failures++; console.error('  FAIL ' + name + '\n       ' + (e && e.message)); }
};

/** Read `config.forecastDisplay` out of a CHILD process, so each case gets a clean environment. */
function displayUnder(env) {
  const r = spawnSync(process.execPath, ['-e',
    "const { config: c } = require('/home/apts/trader/src/config.js');"
    + 'process.stdout.write(JSON.stringify({ bands: c.forecastDisplay.bands, bandsSource: c.forecastDisplay.bandsSource,'
    + ' trainingWindowS: c.forecastDisplay.trainingWindowS, windowSource: c.forecastDisplay.windowSource,'
    + ' withhold: c.forecastDisplay.withhold, note: c.forecastDisplay.note }));'],
  { env: Object.assign({}, process.env, env), encoding: 'utf8' });
  if (r.status !== 0) throw new Error('config load failed: ' + (r.stderr || '').slice(0, 400));
  return JSON.parse(r.stdout);
}

const artifact = JSON.parse(fs.readFileSync(V22, 'utf8'));
const SERVED = artifact.forecast_bands_s;
const PRODUCED = artifact.calibrator_by_age_band.map((b) => [b.lo_s, b.hi_s]);
const mid = ([lo, hi]) => lo + Math.floor((hi - lo) / 2);
const key = (b) => `${b[0]}-${b[1]}`;
const servedKeys = new Set(SERVED.map(key));
const WITHHELD = PRODUCED.filter((b) => !servedKeys.has(key(b)));

console.log('installed-bands — the artifact the engine loads is the artifact the trader serves');
console.log(`  artifact ${V22}`);
console.log(`  SERVED   ${JSON.stringify(SERVED)}`);
console.log(`  PRODUCED ${JSON.stringify(PRODUCED)}`);

/* ------------------------------------------------------------------ 1. one artifact, one set */
ok('the trader reads the band set from the SAME variable the engine reads (APTS_V2_MODEL)', () => {
  const d = displayUnder({ APTS_V2_MODEL: V22, APTS_MODEL_FILE: '', APTS_SHOW_FORECASTS: '1', APTS_FORECAST_MAX_AGE_S: '' });
  assert.deepStrictEqual(d.bands, SERVED, 'the trader did not read v2.2 bands from APTS_V2_MODEL');
  assert.ok(d.bandsSource.includes('v2.2.json'), 'bandsSource: ' + d.bandsSource);
});

ok('REGRESSION: setting ONLY the engine variable no longer leaves the trader on v2 (the install-line defect)', () => {
  // the old code read APTS_MODEL_FILE only, so this env produced bands = null and a 120 s window
  const d = displayUnder({ APTS_V2_MODEL: V22, APTS_MODEL_FILE: '', APTS_FORECAST_MAX_AGE_S: '' });
  assert.notStrictEqual(d.bands, null, 'the trader fell back to v2 — the two processes would disagree');
  assert.deepStrictEqual(d.bands, SERVED);
});

ok('APTS_MODEL_FILE still works, for an environment that already sets it', () => {
  const d = displayUnder({ APTS_V2_MODEL: '', APTS_MODEL_FILE: V22, APTS_FORECAST_MAX_AGE_S: '' });
  assert.deepStrictEqual(d.bands, SERVED);
});

ok('GUARD FIRES: a stale APTS_FORECAST_MAX_AGE_S does NOT override the artifact', () => {
  // OWNER_RULES 3.15.3 removed the single-maximum gate from the engine. If the trader still
  // preferred the variable, `=120` left on apts-trader would withhold bands the engine serves.
  const d = displayUnder({ APTS_V2_MODEL: V22, APTS_FORECAST_MAX_AGE_S: '120' });
  assert.deepStrictEqual(d.bands, SERVED, 'the env changed the served set');
  assert.ok(!/env APTS_FORECAST_MAX_AGE_S/.test(d.windowSource), 'windowSource: ' + d.windowSource);
});

ok('v2 is untouched: no bands declared, the single 120 s window governs', () => {
  const d = displayUnder({ APTS_V2_MODEL: V2, APTS_MODEL_FILE: '', APTS_FORECAST_MAX_AGE_S: '' });
  assert.strictEqual(d.bands, null);
  assert.strictEqual(d.trainingWindowS, 120);
});

/* --------------------------------------------- 2. what each band actually serves, per band */
const produced = { id: 'x', p_target: 0.30, p_stop: 0.2, p_timeout: 0.38 };
/* TASK AM (OWNER_RULES 3.19) — a forecast may only be served in the band it was PRODUCED for, so
 * the fixture has to say when it was produced. `at()` produces it at the moment it is served,
 * which is the ordinary case; `atMadeAt()` is the band crossing that OWNER_RULES 3.19 exists for
 * and it is exercised against the REAL installed band set at the bottom of this section. */
const at = (ageS, over) => vis.forecastVisibility(Object.assign(
  { forecast: Object.assign({}, produced, { ts: ageS }), deployTs: 0, nowTs: ageS,
    bands: SERVED, trainingWindowS: null, withhold: false },
  over || {}));
const atMadeAt = (serveAge, madeAtAge, over) => vis.forecastVisibility(Object.assign(
  { forecast: Object.assign({}, produced, { ts: madeAtAge }), deployTs: 0, nowTs: serveAge,
    bands: SERVED, trainingWindowS: null, withhold: false },
  over || {}));

for (const b of SERVED) {
  for (const a of [b[0], mid(b), b[1] - 1]) {
    ok(`SERVED ${key(b)}s: age ${a} s serves a probability`, () => {
      const d = at(a);
      assert.strictEqual(d.show, true, `age ${a}: show=${d.show} reason=${d.reason}`);
      assert.strictEqual(d.outside_training_range, false);
    });
  }
}

for (const b of WITHHELD) {
  for (const a of [b[0], mid(b), b[1] - 1]) {
    ok(`GUARD FIRES: WITHHELD ${key(b)}s: age ${a} s serves NO probability`, () => {
      const d = at(a);
      assert.strictEqual(d.show, false, `age ${a} in a withheld band was SHOWN`);
      assert.strictEqual(d.reason, 'outside_training_range');
      assert.strictEqual(d.outside_training_range, true);
      assert.strictEqual(d.label, 'no forecast: outside training range');
    });
  }
}

/* OWNER_RULES 3.19, against the REAL served set on disk: a token that goes quiet in one served
 * band and drifts into the NEXT one must not have its old number republished there. The ages are
 * taken from the artifact's own band list, so this test cannot become a second band list. */
for (let i = 1; i < SERVED.length; i++) {
  const from = SERVED[i - 1], to = SERVED[i];
  ok(`GUARD FIRES: a forecast made in ${key(from)}s is NOT republished when the token reaches ${key(to)}s`, () => {
    const d = atMadeAt(mid(to), mid(from));
    assert.strictEqual(d.show, false, `a ${key(from)}s forecast was published under ${key(to)}s`);
    assert.strictEqual(d.reason, 'stale_for_band');
    // the token IS in a served band now, so this is not the outside-range rule doing the work
    assert.strictEqual(d.outside_training_range, false);
    // and a forecast actually made in the new band is served, so the band itself is not broken
    assert.strictEqual(atMadeAt(mid(to), mid(to)).show, true);
  });
}

ok('GUARD FIRES: past the top of the fitted range nothing is served', () => {
  const top = Math.max(...PRODUCED.map(([, hi]) => hi));
  for (const a of [top, top + 1, top * 2]) assert.strictEqual(at(a).show, false, `age ${a} was shown`);
});

ok('GUARD FIRES: the global withhold still outranks a served band', () => {
  const d = at(mid(SERVED[0]), { withhold: true });
  assert.strictEqual(d.show, false);
  assert.strictEqual(d.reason, 'model_update');
});

ok('GUARD FIRES: an unknown deploy time serves nothing (unknown is never "inside")', () => {
  const d = vis.forecastVisibility({ forecast: produced, deployTs: null, nowTs: 30, bands: SERVED, withhold: false });
  assert.strictEqual(d.show, false);
  assert.strictEqual(d.reason, 'training_range_unknown');
});

/* ----------------------------------------------- 3. the public string (OWNER_RULES 3.8, 3.13a) */
ok('the public note names no model version, no environment variable and no file path', () => {
  const d = displayUnder({ APTS_V2_MODEL: V22, APTS_SHOW_FORECASTS: '1' });
  const banned = [/v2\.1/, /v2\.2/i, /\bv1\.0-trader\b/, /APTS_[A-Z_]+/, /\/home\//, /n\s*=\s*\d/];
  for (const re of banned) assert.ok(!re.test(d.note), `the public note matches ${re}: "${d.note}"`);
  assert.ok(/[Tt]rading is off/.test(d.note), 'the note must still say trading is off (OWNER_RULES 3.8)');
});

console.log(failures === 0
  ? `INSTALLED BANDS PASSED — ${SERVED.length} served band(s), ${WITHHELD.length} produced-but-withheld band(s), every refusal made to happen.`
  : `INSTALLED BANDS FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
