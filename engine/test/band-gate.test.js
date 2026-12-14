#!/usr/bin/env node
/**
 * TASK AJ — THE PER-BAND AGE GATE.  OWNER_RULES 3.15.3, 3.15.4, 3.13d.
 *
 * Two gates, two different questions, and conflating them is the error 3.13d names:
 *
 *   PRODUCED  — may a forecast be COMPUTED for a token of this age?
 *               `Engine.forecastable()` -> `V2Model.producesAge()`, read off the artifact's
 *               `calibrator_by_age_band` (the ages the model can calibrate at all).
 *   SERVED    — may the probability be PUBLISHED?
 *               `V2Model.servesAge()` and `trader/src/forecastvisibility.js`, read off the
 *               artifact's `forecast_bands_s` — OWNER_RULES 3.15.4's single source.
 *
 * Production must be WIDER than serving, or OWNER_RULES 3.5 ("withhold the display, not the
 * computation"), 3.13 (60–120 s "is re-tested on forecasts graded after 2026-09-23"), 3.14 (live
 * skill per band) and 3.15.2 (re-score 120–300 s and 300–600 s at the newly measured serve
 * coverage) all become unmeasurable. This file asserts that relationship rather than assuming it.
 *
 * REPORTING_RULES 7 — every assertion below is a REFUSAL made to happen:
 *   - the gate says NO for an age outside every produced band;
 *   - `runDueForecasts` is run with a stubbed `forecastToken` and the stub is shown NOT to be
 *     called for that token, so the gate is proved to stop production and not merely to return
 *     `false` somewhere;
 *   - a token with an unknown deploy time gets no forecast (unknown is never "inside");
 *   - the served set refuses every band the owner held back, including the one the artifact
 *     could most plausibly have been given (1800–7200 s, approved by 3.15.3 but not served here);
 *   - and the whole thing is re-run against an artifact carrying the four-band launch set, to
 *     show the gate serves a band with a HOLE before it correctly and would serve 1800–7200 s the
 *     moment the artifact says so.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { V2Model } from '../src/model/v2.js';
import { Engine } from '../src/engine.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.join(HERE, '..');
const V2 = path.join(ENGINE_ROOT, 'model', 'v2.json');
const V22 = path.join(ENGINE_ROOT, 'model', 'v2.2.json');

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};

/** `forecastable` needs only the model and the deploy-time map. Calling the REAL method on a
 *  minimal receiver exercises the real gate without loading 55 MB of wallet prior. */
function gateFor(model, deploySignalTs) {
  const self = { model, deployTs: new Map(), deployAge: Engine.prototype.deployAge };
  return (ageS) => Engine.prototype.forecastable.call(
    self,
    { token: '0xtest', deploy_signal_ts: deploySignalTs },
    deploySignalTs === null ? 1_000_000 : deploySignalTs + ageS
  );
}

/* ============================ v2 — the model that is live RIGHT NOW ====================== */
console.log('band-gate (OWNER_RULES 3.15.3 / 3.15.4 / 3.13d)');
console.log('  --- v2, the artifact live today: removing the env gate must not move it ---');
{
  const v2 = V2Model.load(V2);
  const w = v2.trainingWindowS;
  ok(w === 120, 'v2 declares training_window_s = 120 — the same number APTS_FORECAST_MAX_AGE_S pinned live', String(w));
  ok(JSON.stringify(v2.producedBands) === JSON.stringify([[0, 120]]),
    'v2 has no per-band calibrator, so it produces over one band [0, training_window_s)',
    JSON.stringify(v2.producedBands));
  ok(JSON.stringify(v2.servedBands) === JSON.stringify([[0, 120]]),
    'v2 declares no forecast_bands_s, so its served set is the same single window — nothing changed for v2',
    JSON.stringify(v2.servedBands));

  const g = gateFor(v2, 1_700_000_000);
  ok(g(0) === true && g(60) === true && g(119) === true, 'v2 FORECASTS inside its window (0 / 60 / 119 s)');
  ok(g(121) === false && g(300) === false && g(7199) === false,
    'GUARD FIRES: v2 REFUSES to forecast outside its window (121 / 300 / 7199 s)');
  ok(gateFor(v2, null)(30) === false,
    'GUARD FIRES: an unknown deploy time gets NO forecast — unknown is never "inside" (OWNER_RULES 3.2)');
  ok(g(-5) === false, 'GUARD FIRES: a negative age gets no forecast');
}

/* ============================ the environment no longer decides ========================= */
console.log('  --- the single-maximum environment gate is GONE (OWNER_RULES 3.15.3) ---');
{
  const cfgSrc = fs.readFileSync(path.join(ENGINE_ROOT, 'config.js'), 'utf8');
  ok(!/^\s*FORECAST_MAX_AGE_S\s*:/m.test(cfgSrc),
    'engine/config.js declares no FORECAST_MAX_AGE_S constant');
  // comments stripped first: the file EXPLAINS the removed gate in prose, and prose is not a read
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const engSrc = stripComments(fs.readFileSync(path.join(ENGINE_ROOT, 'src', 'engine.js'), 'utf8'));
  ok(!/CONFIG\.FORECAST_MAX_AGE_S/.test(engSrc),
    'engine/src/engine.js never reads CONFIG.FORECAST_MAX_AGE_S (comments stripped)');
  const idxSrc = stripComments(fs.readFileSync(path.join(ENGINE_ROOT, 'src', 'index.js'), 'utf8'));
  ok(!/CONFIG\.FORECAST_MAX_AGE_S/.test(idxSrc), 'engine/src/index.js never reads it either');
  // and the gate really is indifferent to the variable, not merely not reading a constant
  const v2 = V2Model.load(V2);
  const before = gateFor(v2, 1_700_000_000)(300);
  const saved = process.env.APTS_FORECAST_MAX_AGE_S;
  process.env.APTS_FORECAST_MAX_AGE_S = '7200';
  const after = gateFor(V2Model.load(V2), 1_700_000_000)(300);
  if (saved === undefined) delete process.env.APTS_FORECAST_MAX_AGE_S; else process.env.APTS_FORECAST_MAX_AGE_S = saved;
  ok(before === false && after === false,
    'GUARD FIRES: setting APTS_FORECAST_MAX_AGE_S=7200 does NOT widen the gate — the artifact decides',
    `300 s: ${before} -> ${after}`);
}

/* ============================ v2.2 — what is being installed ============================ */
console.log('  --- v2.2, the artifact being installed ---');
const v22 = V2Model.load(V22);
{
  ok(v22.version === 'v2.2', 'the artifact is v2.2', v22.version);
  const produced = v22.producedBands;
  ok(produced.length === 7 && produced[0][0] === 0 && produced[produced.length - 1][1] === 7200,
    'v2.2 PRODUCES across 0–7200 s, one band per calibrator', JSON.stringify(produced));

  const g = gateFor(v22, 1_700_000_000);
  ok(g(0) === true && g(59) === true, 'v2.2 produces in 0–60 s');
  ok(g(90) === true, 'v2.2 still PRODUCES in 60–120 s even though that band is NOT served — '
    + 'OWNER_RULES 3.13 re-tests it on forecasts graded after 2026-09-23, and there are none if it is not produced');
  ok(g(200) === true && g(450) === true, 'v2.2 still produces in 120–300 s and 300–600 s — OWNER_RULES 3.15.2 re-scores them at measured live coverage');
  ok(g(5000) === true, 'v2.2 produces in 1800–7200 s — the ceiling is raised (OWNER_RULES 3.15.3)');
  ok(g(7200) === false && g(9000) === false,
    'GUARD FIRES: past the last produced band there is NO forecast — the correct outcome, not an error',
    `7200 s: ${g(7200)}, 9000 s: ${g(9000)}`);
  ok(gateFor(v22, null)(30) === false, 'GUARD FIRES: unknown deploy time, no forecast, under v2.2 too');
}

/* -------- the served set is WHATEVER THE ARTIFACT SAYS, and nothing else ----------------- */
/* TASK AM. This block used to assert `servedBands === [[0, 60]]` — AJ's set under 3.15.1 — which
 * made the test the SECOND place the band set lived, exactly what 3.15.4 forbids of code. It
 * failed the day the owner changed the set (3.17.4), and a test that has to be edited to match
 * a policy change cannot detect a policy change. So it now READS the set off the artifact and
 * asserts the PROPERTIES instead: every served band serves, every band the artifact has a
 * calibrator for and does NOT serve is refused, and every refused band is still produced. Those
 * hold for any set the owner picks, and they still fire — the withheld list below is derived,
 * and it is asserted non-empty so the block cannot pass by refusing nothing. */
console.log('  --- the SERVED set comes from forecast_bands_s and refuses everything else ---');
{
  const served = v22.servedBands;
  const mid = ([lo, hi]) => lo + Math.floor((hi - lo) / 2);
  const withheld = v22.producedBands.filter(([lo, hi]) => !served.some(([a, b]) => a === lo && b === hi));
  ok(Array.isArray(served) && served.length > 0,
    'the artifact declares a served set at all (OWNER_RULES 3.15.4 — the single source)', JSON.stringify(served));
  ok(withheld.length > 0,
    'and it withholds at least one band, so the refusals below are real refusals', JSON.stringify(withheld));
  for (const b of served) {
    ok(v22.servesAge(b[0]) === true && v22.servesAge(mid(b)) === true && v22.servesAge(b[1] - 1) === true,
      `${b[0]}–${b[1]} s IS served, at its bottom, middle and last second`);
    ok(v22.servesAge(b[1]) === false || served.some(([a]) => a === b[1]),
      `and the band is half-open: ${b[1]} s is not served by ${b[0]}–${b[1]} s itself`);
  }
  for (const b of withheld) {
    ok(v22.servesAge(mid(b)) === false, `GUARD FIRES: ${mid(b)} s is NOT served — ${b[0]}–${b[1]} s is withheld`);
  }
  ok(v22.servesAge(null) === null && v22.servesAge(undefined) === null && v22.servesAge(NaN) === null,
    'an unknown age is UNKNOWN, never "inside" (OWNER_RULES 3.2)');
  // PRODUCED is a superset of SERVED. Not an aesthetic: if it were not, the bands the owner is
  // waiting on could never accumulate the grades they are waiting for.
  ok(withheld.every((b) => v22.producesAge(mid(b)) === true && v22.servesAge(mid(b)) === false),
    'GUARD FIRES: every withheld band is still PRODUCED — the withhold is on the display, never the measurement (OWNER_RULES 3.5)');
  // MUTATION: a served set that dropped a band must make the refusal above fire for it, so the
  // loop is shown to be capable of failing rather than merely iterating.
  {
    const a2 = JSON.parse(fs.readFileSync(V22, 'utf8'));
    a2.forecast_bands_s = served.slice(0, 1);
    const m2 = new V2Model(a2);
    ok(served.length > 1 && served.slice(1).every((b) => m2.servesAge(mid(b)) === false),
      'MUTATION: with the artifact naming one band, every other served band is refused — the check can fail');
  }
}

/* -------- the gate really stops production, proved by running the loop ------------------- */
console.log('  --- the gate STOPS production: runDueForecasts is run and the stub is not called ---');
{
  const called = [];
  const now = 1_700_000_000;
  // `lp.to_block` is present because task AK's fold gate (OWNER_RULES 3.15.2) asks for it on
  // every artifact that declares the LP features, and v2.2 does. Set level with `last_block`, so
  // the fold gate is satisfied immediately and this test goes on measuring the AGE gate alone.
  const mk = (token, ageS) => ({ token, sym: token, deploy_signal_ts: now - ageS, dirty: true, last_forecast_ms: 0, last_block: 1, last_ts: now, lpFold: { to_block: 1 } });
  const tokens = new Map();
  for (const [t, a] of [['in60', 10], ['in_produced_unserved', 90], ['past_top', 9000], ['unknown', null]]) {
    const st = a === null ? { token: t, sym: t, dirty: true, last_forecast_ms: 0, last_block: 1, last_ts: now, lpFold: { to_block: 1 } } : mk(t, a);
    tokens.set(t, st);
  }
  const self = {
    model: v22,
    deployTs: new Map(),
    deployAge: Engine.prototype.deployAge,
    forecastable: Engine.prototype.forecastable,
    lpFoldGate: Engine.prototype.lpFoldGate,
    modelDeclares: Engine.prototype.modelDeclares,
    tokens,
    watch: new Map([...tokens.keys()].map((k) => [k, now])),
    stats: { forecast_skipped_outside_window: 0, errors: 0 },
    tailTs: now,
    emitFeed() {},
    forecastToken(st) { called.push(st.token); return Promise.resolve(); }
  };
  await Engine.prototype.runDueForecasts.call(self, { block: 1, ts: now });
  ok(called.includes('in60'), 'a 10 s token IS forecast', JSON.stringify(called));
  ok(called.includes('in_produced_unserved'), 'a 90 s token IS forecast (produced, not served)');
  ok(!called.includes('past_top'), 'GUARD FIRES: a 9000 s token is NOT forecast — forecastToken was never called for it');
  ok(!called.includes('unknown'), 'GUARD FIRES: a token with no deploy signal is NOT forecast');
  ok(self.stats.forecast_skipped_outside_window === 2,
    'both refusals are COUNTED on the heartbeat rather than being silent', String(self.stats.forecast_skipped_outside_window));
}

/* -------- MUTATION: the same gate, against the four-band launch set ---------------------- */
console.log('  --- MUTATION: give the artifact the four-band launch set and the gate follows it ---');
{
  const a = JSON.parse(fs.readFileSync(V22, 'utf8'));
  // OWNER_RULES 3.13's launch set, built from the artifact's OWN calibrator bands rather than
  // written down here, so this test does not become the second place the band set lives.
  const wanted = new Set(['0-60', '120-300', '300-600', '1800-7200']);
  a.forecast_bands_s = a.calibrator_by_age_band
    .filter((b) => wanted.has(`${b.lo_s}-${b.hi_s}`))
    .map((b) => [b.lo_s, b.hi_s]);
  const m = new V2Model(a);
  ok(m.servedBands.length === 4, 'the mutated artifact serves four bands', JSON.stringify(m.servedBands));
  ok(m.servesAge(30) === true && m.servesAge(200) === true && m.servesAge(450) === true && m.servesAge(5000) === true,
    'GUARD FIRES: 1800–7200 s IS served the moment the artifact says so — the per-band gate works for it');
  ok(m.servesAge(90) === false,
    'GUARD FIRES: the HOLE is respected — 60–120 s stays withheld between two served bands, which a single maximum could not express');
  ok(m.servesAge(900) === false && m.servesAge(1500) === false, 'GUARD FIRES: 600–1200 s and 1200–1800 s stay withheld');
  ok(JSON.stringify(m.producedBands) === JSON.stringify(v22.producedBands),
    'changing the SERVED set does not change the PRODUCED set — they are separate gates (OWNER_RULES 3.13d)');
  // and the shipped artifact on disk is untouched by any of this
  ok(JSON.stringify(V2Model.load(V22).servedBands) === JSON.stringify(v22.servedBands),
    'the artifact on disk still serves what it served before this block — the mutation was in memory',
    JSON.stringify(V2Model.load(V22).servedBands));
}

console.log(failures === 0
  ? `BAND GATE PASSED — every refusal above was made to happen.`
  : `BAND GATE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
