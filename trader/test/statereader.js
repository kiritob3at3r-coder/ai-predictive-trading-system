'use strict';
/**
 * THE ONE SHARED READER FOR ALL MEASUREMENT OF `/api/state` AND THE STREAM.
 * OWNER_RULES 3.20 (owner, 2026-09-24).
 *
 *   "Every check of `/api/state` and the stream goes through one shared, tested reader that uses
 *    the CONTRACT's field names (e.g. `t.p`, not `t.forecast.p_target`). It is part of the test
 *    suite."
 *
 * WHY THIS EXISTS. The lead read `t.forecast.p_target` — a key `/api/state` does not have — and
 * reported "0 probabilities served" as a system failure while the system was working correctly.
 * A reader that can silently look at the wrong field produces confident false conclusions: it is
 * the fabricated-zero failure one layer up, in the measuring instrument instead of the data.
 *
 * SO THIS READER CANNOT RETURN A SILENT ZERO. Every accessor either finds the CONTRACT field or
 * THROWS with the name it was looking for and the keys that were actually there. A measurement
 * that cannot be made is an error, never an empty result.
 *
 * THE CONTRACT FIELDS IT READS  (docs/CONTRACT.md §3, and the v1.2 additions):
 *   /api/state.tokens[]            token, sym, ts, age_s, deploy_ts?, p, outside_training_range?,
 *                                  forecast_withheld?
 *   /api/state.forecasts{}         keyed by token; .ts is the forecast's ANCHOR second
 *   /api/state.forecast_display    withheld, served_age_bands_s
 *   stream `token` message         the same fields, one token at a time
 *
 * `p` IS THE PROBABILITY ON `/api/state`. Not `p_target` — that is the name inside a `forecast`
 * object, and `tokens[]` carries `p`. Both are read here, by their own names, and the reader
 * refuses to accept one where the other belongs.
 */

const ALL_BANDS = [[0, 60], [60, 120], [120, 300], [300, 600], [600, 1200], [1200, 1800], [1800, 7200]];

class StateReadError extends Error {
  constructor(msg) { super(msg); this.name = 'StateReadError'; }
}
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const keysOf = (o) => (o && typeof o === 'object' ? Object.keys(o).slice(0, 25).join(',') : String(o));

/** Fetch and parse `/api/state`. A non-200 or a non-object body is an ERROR, never an empty state. */
async function fetchState(url) {
  const r = await fetch(url);
  if (!r.ok) throw new StateReadError(`GET ${url} -> HTTP ${r.status}`);
  const body = await r.json();
  if (!body || typeof body !== 'object') throw new StateReadError(`GET ${url} -> body is not an object`);
  return body;
}

/** `/api/state.tokens[]`. Absent is an ERROR: "no tokens key" and "no tokens" are different facts. */
function tokens(state) {
  if (!state || !Array.isArray(state.tokens)) {
    throw new StateReadError(`/api/state has no \`tokens\` array — keys present: ${keysOf(state)}`);
  }
  return state.tokens;
}

/** `/api/state.forecast_display`, with both fields the protocol reads. */
function forecastDisplay(state) {
  const d = state && state.forecast_display;
  if (!d || typeof d !== 'object') {
    throw new StateReadError(`/api/state has no \`forecast_display\` — keys present: ${keysOf(state)}`);
  }
  if (typeof d.withheld !== 'boolean') {
    throw new StateReadError(`forecast_display.withheld is not a boolean (got ${JSON.stringify(d.withheld)})`);
  }
  return d;
}
function withheld(state) { return forecastDisplay(state).withheld; }

/** The SERVED band set, as the server states it. Never a default, never a guess. */
function servedBands(state) {
  const b = forecastDisplay(state).served_age_bands_s;
  if (!Array.isArray(b) || !b.length
      || !b.every((x) => Array.isArray(x) && x.length === 2 && fin(x[0]) && fin(x[1]))) {
    throw new StateReadError(`forecast_display.served_age_bands_s is not a list of [lo,hi] pairs (got ${JSON.stringify(b)})`);
  }
  return b.map(([lo, hi]) => [lo, hi]);
}

/**
 * THE PROBABILITY ON A TOKEN ROW — `t.p`, CONTRACT §3 `/api/state`.
 *
 * `null` means "not served" and is a legitimate answer. Anything that is neither a finite number
 * nor `null` THROWS, and so does a row that carries `p_target` or a nested `forecast` where `p`
 * belongs — because that is the exact mistake this reader exists to make impossible.
 */
function probabilityOf(row) {
  if (!row || typeof row !== 'object') throw new StateReadError('token row is not an object');
  if (!('p' in row)) {
    const near = ['p_target', 'forecast', 'prob', 'probability'].filter((k) => k in row);
    throw new StateReadError(`token row has no \`p\` — CONTRACT §3 names it \`p\` on /api/state.tokens[]`
      + (near.length ? `; it does carry ${near.join(',')}, which is a DIFFERENT field` : `; keys: ${keysOf(row)}`));
  }
  if (row.p === null) return null;
  if (!fin(row.p)) throw new StateReadError(`token row \`p\` is neither null nor a finite number: ${JSON.stringify(row.p)}`);
  return row.p;
}

/** Every row that is actually publishing a probability right now. */
function servedTokens(state) { return tokens(state).filter((t) => probabilityOf(t) !== null); }

/**
 * The token's DEPLOY SECOND — read, not reconstructed, exactly as
 * `src/forecastvisibility.js deployTsOf()` does it, so a measurement and the decision it is
 * measuring cannot disagree about which second a token was born in.
 */
function deployTsOf(row) {
  if (!row) return null;
  if (fin(row.deploy_ts)) return row.deploy_ts;
  if (!fin(row.ts) || !fin(row.age_s)) return null;
  return row.ts - row.age_s;
}

/**
 * CHAIN NOW — the second every visibility decision in this snapshot was made on.
 *
 * NOT `state.ts`, which is the server's WALL clock: mixing the two puts the ingest lag into every
 * age. The server states the chain clock as `chain_ts` (the trader's own `now()`), and that is
 * what is read.
 *
 * THE FALLBACK IS THE DANGEROUS PART, so it is named rather than hidden. Before `chain_ts`
 * existed this reader inferred the clock from the newest `tokens[].ts` — which FREEZES the moment
 * no listed token trades, and a frozen clock makes every band check pass for ever. It is kept
 * only for a server too old to send `chain_ts`, `chainNowSource()` says which was used, and
 * `scan()` reports it, so a measurement taken on the weak clock can never be mistaken for one
 * taken on the real one.
 */
function chainNowSource(state) {
  if (state && fin(state.chain_ts)) return 'chain_ts';
  return 'inferred:max(tokens[].ts) — WEAK: this clock freezes when no listed token trades';
}
function chainNow(state) {
  if (state && fin(state.chain_ts)) return state.chain_ts;
  const ts = tokens(state).map((t) => t.ts).filter(fin);
  if (!ts.length) throw new StateReadError('no `chain_ts` and no token row carries a `ts`, so there is no chain clock to read');
  return Math.max(...ts);
}

/** The token's age AT THIS SNAPSHOT, the quantity the serve-time rule decides on. */
function ageNow(state, row) {
  const d = deployTsOf(row);
  if (d === null) return null;
  return Math.max(0, chainNow(state) - d);
}

/** The age the row DISPLAYS (`age_s`, the engine's age at the token's last trade). Display only. */
function ageDisplayed(row) { return fin(row && row.age_s) ? row.age_s : null; }

/** The age the token's CURRENT forecast was produced at, or null when there is no forecast. */
function ageAtProduction(state, row) {
  const f = state && state.forecasts ? state.forecasts[row.token] : null;
  const d = deployTsOf(row);
  if (!f || !fin(f.ts) || d === null) return null;
  return f.ts - d;
}

function bandOf(ageS, bands) {
  if (!fin(ageS)) return null;
  const b = (bands || ALL_BANDS).find(([lo, hi]) => ageS >= lo && ageS < hi);
  return b ? `${b[0]}-${b[1]}s` : null;
}

/**
 * OWNER_RULES 3.19 — EVERY BAND VIOLATION IN ONE SNAPSHOT.
 *
 * Three independent ways a served probability can be out of band, each reported separately
 * because they have different causes and different fixes:
 *   serve_age_out_of_band  the token's age NOW is in no served band
 *   produced_band_differs  it is in a served band, but the forecast was produced for another one
 *   display_age_out_of_band  the age the PAGE SHOWS is in no served band (what a reader sees)
 */
function bandViolations(state) {
  const bands = servedBands(state);
  const out = [];
  for (const t of servedTokens(state)) {
    const aNow = ageNow(state, t);
    const aProd = ageAtProduction(state, t);
    const aShown = ageDisplayed(t);
    const bNow = bandOf(aNow, bands);
    const bProd = bandOf(aProd, bands);
    const kinds = [];
    if (bNow === null) kinds.push('serve_age_out_of_band');
    else if (aProd === null || bProd === null || bProd !== bNow) kinds.push('produced_band_differs');
    if (bandOf(aShown, bands) === null) kinds.push('display_age_out_of_band');
    if (kinds.length) {
      out.push({ token: t.token, sym: t.sym, p: probabilityOf(t), kinds,
        age_now: aNow === null ? null : Math.round(aNow),
        age_produced: aProd === null ? null : Math.round(aProd),
        age_displayed: aShown, band_now: bNow, band_produced: bProd });
    }
  }
  return out;
}

/**
 * THE PROTOCOL'S MEASUREMENT (OWNER_RULES 3.19): N seconds of `/api/state`, reporting band
 * violations AND whether every served token's age ADVANCES with the wall clock.
 *
 * The advance check is the owner's crux and it is why this is not just a band check: an age that
 * does not move will satisfy "is it in a served band" for ever. A token is only counted as
 * stalled once it has been seen serving across at least `minGapS` of wall clock, so a token that
 * simply appears twice in two seconds is not accused of being frozen.
 */
async function scan(url, seconds, opts) {
  const o = Object.assign({ everyMs: 2000, minGapS: 20 }, opts || {});
  const t0 = Date.now();
  const first = new Map();   // token -> { wall, ageNow, ageDisplayed }
  const last = new Map();
  const violations = [];
  let samples = 0, badSamples = 0, servedRows = 0, readErrors = 0;
  let bands = null, withheldSeen = null, clockSource = null;
  while (Date.now() - t0 < seconds * 1000) {
    let s;
    try { s = await fetchState(url); } catch (e) { readErrors++; await new Promise((r) => setTimeout(r, o.everyMs)); continue; }
    samples++;
    bands = servedBands(s);
    withheldSeen = withheld(s);
    clockSource = chainNowSource(s);
    const wall = Date.now() / 1000;
    const v = bandViolations(s);
    if (v.length) { badSamples++; for (const x of v) violations.push(Object.assign({ wall: Math.round(wall) }, x)); }
    for (const t of servedTokens(s)) {
      servedRows++;
      const a = ageNow(s, t), d = ageDisplayed(t);
      if (!first.has(t.token)) first.set(t.token, { wall, ageNow: a, ageDisplayed: d });
      last.set(t.token, { wall, ageNow: a, ageDisplayed: d });
    }
    await new Promise((r) => setTimeout(r, o.everyMs));
  }
  const stalled = [];
  for (const [token, f] of first) {
    const l = last.get(token);
    const dWall = l.wall - f.wall;
    if (dWall < o.minGapS) continue;                    // not watched long enough to accuse
    const dAge = (fin(l.ageNow) && fin(f.ageNow)) ? l.ageNow - f.ageNow : null;
    if (dAge === null || dAge < dWall * 0.5) {
      stalled.push({ token, watched_s: Math.round(dWall), age_moved_s: dAge === null ? null : Math.round(dAge),
        age_first: fin(f.ageNow) ? Math.round(f.ageNow) : null, age_last: fin(l.ageNow) ? Math.round(l.ageNow) : null });
    }
  }
  /* THE VERDICT, AND WHY IT CAN BE "INCONCLUSIVE".
   *
   * A run that saw NOTHING must not report PASS. Observed while building this: against a
   * re-withheld production surface the scan found 0 served rows, 0 violations and printed
   * "PROTOCOL 3.19: PASS" — a confident conclusion drawn from no evidence, which is the exact
   * failure 3.20 exists to prevent, one layer up from the data. Zero violations is only a pass
   * if there was something that COULD have violated. */
  const why = [];
  if (readErrors) why.push(`${readErrors} read error(s)`);
  if (!samples) why.push('no samples were read');
  if (withheldSeen !== false) why.push('the global withhold was ON, so no probability could be served at all');
  if (!servedRows) why.push('no token was serving a probability at any sample');
  if (!stalled.length && !first.size) why.push('no token was watched long enough to check that its age advances');
  const failed = violations.length > 0 || stalled.length > 0;
  const verdict = failed ? 'FAIL' : (why.length ? 'INCONCLUSIVE' : 'PASS');
  return { url, seconds, samples, read_errors: readErrors, clock: clockSource, withheld: withheldSeen,
    served_bands: bands, served_rows: servedRows, samples_with_a_violation: badSamples,
    violations, stalled_tokens: stalled, tokens_watched: first.size,
    verdict, verdict_why: failed
      ? `${violations.length} band violation(s), ${stalled.length} token(s) whose age did not advance`
      : (why.length ? why.join('; ') : `${servedRows} served rows over ${samples} samples, ${first.size} tokens watched`) };
}

module.exports = { StateReadError, ALL_BANDS, fetchState, tokens, forecastDisplay, withheld,
  servedBands, probabilityOf, servedTokens, deployTsOf, chainNow, chainNowSource, ageNow, ageDisplayed,
  ageAtProduction, bandOf, bandViolations, scan };

/* CLI:  node test/statereader.js <url> <seconds>   — the 3.19 protocol measurement, as JSON.
 * TASK AR — the url is REQUIRED. It used to default to the live trader on 7812, which is both a
 * hard-coded port inside the test tree and the exact hazard OWNER_RULES 3.20 was written about: a
 * measurement tool that silently reads something other than what the caller meant produces a
 * confident false conclusion. Say which service you are measuring. */
if (require.main === module) {
  const url = process.argv[2] || process.env.APTS_STATE_URL;
  if (!url) {
    console.error('usage: node test/statereader.js <state-url> [seconds]   (or set APTS_STATE_URL)');
    process.exit(2);
  }
  const secs = Number(process.argv[3] || 600);
  scan(url, secs).then((r) => {
    const { violations, stalled_tokens, ...head } = r;
    console.log(JSON.stringify(head, null, 1));
    console.log('BAND VIOLATIONS:', violations.length);
    for (const v of violations.slice(0, 15)) console.log('  ', JSON.stringify(v));
    console.log('SERVED TOKENS WHOSE AGE DID NOT ADVANCE:', stalled_tokens.length);
    for (const v of stalled_tokens.slice(0, 15)) console.log('  ', JSON.stringify(v));
    console.log(`PROTOCOL 3.19: ${r.verdict} — ${r.verdict_why}`);
    // 0 = pass, 1 = fail, 3 = inconclusive. An inconclusive run is NOT a pass and must not
    // be scripted as one; it means the measurement has to be taken again when there is
    // something to measure.
    process.exit(r.verdict === 'PASS' ? 0 : (r.verdict === 'FAIL' ? 1 : 3));
  }).catch((e) => { console.error('READ ERROR:', e.message); process.exit(2); });
}
