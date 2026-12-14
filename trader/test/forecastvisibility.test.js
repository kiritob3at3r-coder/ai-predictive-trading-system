'use strict';
/**
 * TASK Y — ONE FORECAST-VISIBILITY FUNCTION, EVALUATED AT SERVE TIME.
 *
 *   node test/forecastvisibility.test.js
 *
 * REPORTING_RULES 7: a guard counts only when a test proves it FIRES. So every check here shows
 * a probability being REFUSED — not a condition being logged — and the last section proves the
 * checks can tell the difference between the fix and the bug.
 *
 * PART A  the pure function, including the §1b case: the SAME forecast object, unchanged, is
 *         shown at 60 s and refused at 260 s because the token aged, not because anything new
 *         arrived.
 * PART B  the three surfaces, end to end, against a real apts-trader process driven by a
 *         scripted engine. A forecast is produced for a token at ~60 s; the chain clock is then
 *         advanced past 120 s **without the engine saying one word about that token**, and the
 *         probability has to vanish from `/api/state`, `/api/token/:address` and the stream —
 *         asserted per surface, plus `/api/forecast/:token`, which is the same probability
 *         wearing 220 paths.
 * PART C  the mutation. The identical Part B assertions are re-run against a trader whose
 *         visibility function INHERITS the `outside_training_range` the engine stamped at
 *         production time — the bug as it stood. The run is required to FAIL. A rule-7 test
 *         that cannot fail is not evidence.
 * PART D  the global withhold (owner, after task V): with the switch on, NO surface publishes a
 *         probability for an IN-BAND token either — and the trader is still grading, so the
 *         withhold has withheld the display and not the measurement.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const vis = require('../src/forecastvisibility');

// TASK AR — no port is written down here any more. 7971/7972/7973 were fixed numbers, so two
// copies of this suite (or of anything else that happened to want them) could not run at once.
// Every listener below binds 0 and the port the KERNEL assigned is read back off the socket;
// the trader is a child process, so its port is allocated by ./isolation.js and passed to it.
// `TEST_DB` likewise belongs to this run alone — see the header of ./isolation.js for the
// reproduction that made both of these necessary.
const { TEST_DB, allocPorts, listen0, wsServer0 } = require('./isolation');
const PORTS = { engine: 0, outcome: 0, api: 0 };
const TOKEN = '0x' + 'a1'.repeat(20);
const OTHER = '0x' + 'b2'.repeat(20);
/* TASK AT — PART G's hard zero is graded on a token of its own, because under OWNER_RULES 3.22b
 * the premise on TOKEN must be below 0.40 to be served, and the trader closes an episode itself
 * at `p_break` (0.40). Its own address, so no other part of this file can leave a call behind
 * under the same id. See the TASK AT block above PART G. */
const ZERO_TOKEN = '0x' + 'c3'.repeat(20);
const P = 0.3492;                     // the probability that must disappear
/* OWNER_RULES 3.22b — kept BELOW the 0.40 under-review line on purpose. These parts test the
 * training window, the bands and the serve-time gate; if the fixture sat above the line the
 * review gate would decide every case and none of those rules would be exercised at all.
 * under-review.test.js is where the line itself is tested. */
const WINDOW_S = 120;

let failures = 0, checks = 0;
function ok(name, fn) {
  checks++;
  try { fn(); console.log(`  PASS  ${name}`); }
  catch (e) { failures++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}
async function okAsync(name, fn) {
  checks++;
  try { await fn(); console.log(`  PASS  ${name}`); }
  catch (e) { failures++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The call as the TRADER wrote it, read straight from the database rather than from a public
 * surface. OWNER_RULES 3.12 closes the public surfaces to an ungraded call, so "is the
 * measurement still running?" has to be asked where the measurement actually lives.
 */
async function waitForCall(token, ms = 15000, variant = 'live') {
  const { MongoClient } = require('mongodb');
  const url = process.env.APTS_MONGO_URL || 'mongodb://127.0.0.1:28017';
  const c = new MongoClient(url);
  await c.connect();
  try {
    const col = c.db(TEST_DB).collection('calls');
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // the LIVE book's call. The rank-matched shadow book writes its own row for the same
      // token, with its own `said`, and picking that one by accident would prove nothing.
      const r = await col.findOne({ token, variant });
      if (r) return r;
      await sleep(250);
    }
    return null;
  } finally { await c.close(); }
}

/**
 * What the page reads as a LIVE probability, isolated from what it reads as graded bookkeeping.
 *
 * `call` and `accuracy` are deliberately not scanned. The owner's instruction is explicit that
 * grading, `calls` and the accuracy panel keep running while forecasts are withheld — the
 * withhold is on the DISPLAY of a live probability, and a graded record of what was said
 * afterwards is the measurement that OWNER_RULES 1.5(a) depends on. A `hello` frame is a whole
 * /api/state snapshot, so it is reduced to the same three live fields rather than skipped.
 */
function liveProbabilitySurfaces(streamMsgs) {
  const out = [];
  for (const m of streamMsgs || []) {
    if (m.type === 'call' || m.type === 'accuracy') continue;
    if (m.type === 'hello') {
      const st = m.state || {};
      out.push({ type: 'hello.state', tokens: st.tokens, forecasts: st.forecasts, forecast_history: st.forecast_history });
      continue;
    }
    out.push(m);
  }
  return out;
}

// ===========================================================================================
// PART A — the pure function
// ===========================================================================================
function partA() {
  console.log('\nPART A — the one function, on its own\n' + '-'.repeat(78));

  // The forecast exactly as the engine emits it: produced at 60 s, so the flag it CARRIES says
  // "inside the range", and it will go on saying that for ever.
  const produced = { token: TOKEN, p_target: P, ts: 1000, outside_training_range: false };
  const base = { forecast: produced, deployTs: 940, trainingWindowS: WINDOW_S, withhold: false };

  ok('in band at 60 s: the probability is shown', () => {
    const d = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1000 }));
    assert.strictEqual(d.show, true);
    assert.strictEqual(d.reason, null);
    assert.strictEqual(d.outside_training_range, false);
    assert.strictEqual(Math.round(d.age_s), 60);
  });

  ok('GUARD FIRES §1b: the SAME forecast is refused at 260 s, on the current age alone', () => {
    const d = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1200 }));
    assert.strictEqual(d.show, false, 'a forecast made at 60 s was still shown at 260 s');
    assert.strictEqual(d.reason, 'outside_training_range');
    assert.strictEqual(d.label, 'no forecast: outside training range');
    // and it is re-flagged, against the `false` the engine stamped at production time
    assert.strictEqual(d.outside_training_range, true);
    assert.strictEqual(produced.outside_training_range, false, 'the engine\'s own message must not be mutated');
  });

  ok('the boundary is the window itself: 120 s in, 121 s out', () => {
    assert.strictEqual(vis.forecastVisibility(Object.assign({}, base, { nowTs: 1060 })).show, true);
    assert.strictEqual(vis.forecastVisibility(Object.assign({}, base, { nowTs: 1061 })).show, false);
  });

  ok('GUARD FIRES: an unknown deploy time withholds, and stays UNKNOWN (OWNER_RULES 3.2)', () => {
    const d = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1000, deployTs: null }));
    assert.strictEqual(d.show, false);
    assert.strictEqual(d.reason, 'training_range_unknown');
    assert.strictEqual(d.outside_training_range, null, 'unknown was turned into a boolean');
  });

  ok('GUARD FIRES: an unreadable training window withholds rather than defaulting to a number', () => {
    const d = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1000, trainingWindowS: null }));
    assert.strictEqual(d.show, false);
    assert.strictEqual(d.reason, 'training_range_unknown');
    assert.strictEqual(d.outside_training_range, null);
  });

  ok('no forecast is not a withholding and carries no label', () => {
    const d = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1000, forecast: null }));
    assert.strictEqual(d.show, false);
    assert.strictEqual(d.reason, 'no_forecast');
    assert.strictEqual(d.label, null);
  });

  ok('GUARD FIRES: the global withhold refuses an IN-BAND forecast too', () => {
    const d = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1000, withhold: true }));
    assert.strictEqual(d.show, false);
    assert.strictEqual(d.reason, 'model_update');
    assert.strictEqual(d.label, 'no forecast: model update in progress');
    // the age is still reported honestly — the withhold does not erase what is known
    assert.strictEqual(d.outside_training_range, false);
  });

  /* ---------------------------------------------------------------------------------------
   * TASK AI — OWNER_RULES 3.13's launch set is NOT contiguous. `age <= window` cannot express a
   * hole, and the hole is the point: 60–120 s has the HIGHEST measured skill of any band
   * (+8.38 %, AUC 0.6727) and the owner held it back anyway, to be re-tested on forecasts graded
   * after 2026-09-23. A single-window rule would publish it.
   * ------------------------------------------------------------------------------------- */
  const BANDS = [[0, 60], [120, 300], [300, 600], [1800, 7200]];
  const bandBase = { forecast: produced, deployTs: 0, bands: BANDS, withhold: false };
  /* TASK AM (OWNER_RULES 3.19) — the forecast is produced AT the age it is served at unless a
   * case says otherwise. Before this rule the fixture's `ts` did not matter; it does now, because
   * a forecast may only be served in the band it was produced for, and leaving it at a constant
   * would have made every age below a band-crossing. `atAgeMadeAt` is the crossing case. */
  const atAge = (a, over) => vis.forecastVisibility(Object.assign({}, bandBase,
    { nowTs: a, forecast: Object.assign({}, produced, { ts: a }) }, over || {}));
  const atAgeMadeAt = (serveAge, madeAtAge, over) => vis.forecastVisibility(Object.assign({}, bandBase,
    { nowTs: serveAge, forecast: Object.assign({}, produced, { ts: madeAtAge }) }, over || {}));

  ok('bands: every age inside a launch band is shown', () => {
    for (const a of [0, 30, 59, 120, 299, 300, 599, 1800, 7199]) {
      assert.strictEqual(atAge(a).show, true, `age ${a} s should be served`);
      assert.strictEqual(atAge(a).outside_training_range, false, `age ${a} s flagged out of range`);
    }
  });

  ok('GUARD FIRES: the HOLE is respected — 60–119 s is withheld between two served bands', () => {
    for (const a of [60, 90, 119]) {
      const d = atAge(a);
      assert.strictEqual(d.show, false, `age ${a} s is in the withheld 60-120 s band and was SHOWN`);
      assert.strictEqual(d.reason, 'outside_training_range');
      assert.strictEqual(d.outside_training_range, true);
    }
    // and the ages on either side of the hole are served, so this is a hole and not a ceiling
    assert.strictEqual(atAge(59).show, true);
    assert.strictEqual(atAge(120).show, true);
  });

  ok('GUARD FIRES: 600-1200 s and 1200-1800 s are withheld too (they pass only the new rule)', () => {
    for (const a of [600, 900, 1200, 1799]) {
      assert.strictEqual(atAge(a).show, false, `age ${a} s should be withheld`);
      assert.strictEqual(atAge(a).reason, 'outside_training_range');
    }
  });

  ok('GUARD FIRES: past the 2-hour listing window nothing is served', () => {
    assert.strictEqual(atAge(7200).show, false);
    assert.strictEqual(atAge(99999).show, false);
  });

  ok('MUTATION: a single-window rule over the same launch set would publish the withheld band', () => {
    // what the code did before: age <= max(hi) — the top of the launch set is 7200 s
    const singleWindow = (a) => a <= 7200;
    assert.strictEqual(singleWindow(90), true,
      'the single-window rule did not reproduce the fault, so the band test proves nothing');
    assert.strictEqual(atAge(90).show, false);
  });

  ok('bands do NOT change behaviour when the artifact declares none (v2 is untouched)', () => {
    const d = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1200, bands: null }));
    assert.strictEqual(d.show, false);
    assert.strictEqual(d.reason, 'outside_training_range');
    const d2 = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1000, bands: [] }));
    assert.strictEqual(d2.show, true, 'an empty band list must fall back to the window, not withhold everything');
  });

  ok('GUARD FIRES: the global withhold still outranks a served band', () => {
    const d = atAge(30, { withhold: true });
    assert.strictEqual(d.show, false);
    assert.strictEqual(d.reason, 'model_update');
  });

  /* ---------------------------------------------------------------------------------------
   * TASK AM — OWNER_RULES 3.17.1: `p_target == 0` IS WITHHELD ON EVERY PUBLIC SURFACE.
   * v2.2's isotonic calibrators have first knot y = 0, so 4.83 % of 0–60 s moments calibrate to
   * EXACTLY zero — and 18.93 % of those reached +50 % first. "0%" is not a small number, it is
   * the claim that the thing cannot happen. NOTHING IS CLAMPED (3.17.1 forbids it): the number
   * is withheld and the moment goes on being graded.
   * ------------------------------------------------------------------------------------- */
  ok('GUARD FIRES: an in-band, in-window forecast of EXACTLY 0 is refused', () => {
    const zero = { token: TOKEN, p_target: 0, ts: 1000, outside_training_range: false };
    const d = vis.forecastVisibility(Object.assign({}, base, { nowTs: 1000, forecast: zero }));
    assert.strictEqual(d.show, false, 'a p_target of exactly 0 was published');
    assert.strictEqual(d.reason, 'zero_probability');
    assert.strictEqual(d.label, 'no forecast: the model returned 0%');
    // everything else it knows is still reported honestly
    assert.strictEqual(d.outside_training_range, false);
    assert.strictEqual(Math.round(d.age_s), 60);
    assert.strictEqual(zero.p_target, 0, 'the engine\'s own message must not be mutated — nothing is clamped');
  });

  ok('the refusal is EXACTLY zero and nothing else — the smallest non-zero probability is shown', () => {
    const near = (p) => vis.forecastVisibility(Object.assign({}, base,
      { nowTs: 1000, forecast: { token: TOKEN, p_target: p, ts: 1000 } }));
    assert.strictEqual(near(Number.MIN_VALUE).show, true, 'a tiny but real probability was withheld — that is a clamp by another name');
    assert.strictEqual(near(0.0001).show, true);
    /* This assertion has now been round-tripped by two owner rulings, which is worth recording.
     * 3.17.1 named zero only, so p=1 served. 3.22b then withheld everything >= 0.40 while the
     * calibration inversion was investigated, and p=1 fell under it. 3.25 LIFTED that withhold —
     * the inversion was a measurement artefact — so p=1 serves again and the original meaning of
     * this section stands: the refusal here is EXACTLY zero and nothing else. */
    assert.strictEqual(near(1).show, true,
      'p_target === 1 is NOT withheld: 3.17.1 names zero only, and 3.25 lifted the 0.40 gate');
  });

  ok('GUARD FIRES: a p_target that is not a finite number is refused too (fail closed)', () => {
    for (const bad of [null, undefined, NaN, Infinity, -Infinity, '0.5']) {
      const d = vis.forecastVisibility(Object.assign({}, base,
        { nowTs: 1000, forecast: { token: TOKEN, p_target: bad, ts: 1000 } }));
      assert.strictEqual(d.show, false, `p_target ${String(bad)} was published`);
      assert.strictEqual(d.reason, 'probability_unreadable', `p_target ${String(bad)}`);
    }
  });

  ok('a more specific refusal still wins: out of band beats zero, and the withhold beats both', () => {
    const zero = { token: TOKEN, p_target: 0, ts: 1000 };
    assert.strictEqual(vis.forecastVisibility(Object.assign({}, base, { nowTs: 1200, forecast: zero })).reason,
      'outside_training_range', 'a zero outside the range reported the wrong reason');
    assert.strictEqual(vis.forecastVisibility(Object.assign({}, base, { nowTs: 1000, forecast: zero, withhold: true })).reason,
      'model_update');
  });

  ok('MUTATION: without the zero rule this exact input would be published', () => {
    // the rule as it stood before task AM: everything in band and in window is shown
    const beforeAM = (inp) => !inp.withhold && !!inp.forecast && (inp.nowTs - inp.deployTs) <= inp.trainingWindowS;
    const inp = Object.assign({}, base, { nowTs: 1000, forecast: { token: TOKEN, p_target: 0, ts: 1000 } });
    assert.strictEqual(beforeAM(inp), true,
      'the old rule did not reproduce the fault, so the zero checks prove nothing');
    assert.strictEqual(vis.forecastVisibility(inp).show, false);
  });

  /* ---------------------------------------------------------------------------------------
   * TASK AM — OWNER_RULES 3.19: A FORECAST MAY ONLY BE SERVED IN THE BAND IT WAS PRODUCED FOR.
   *
   * The served set is not contiguous, so a token that stops trading at 105 s is correctly
   * withheld through the 60–120 s hole and then RE-ENTERS a served band at 120 s — and started
   * publishing that same stale number again, under a band it was never fitted for. v2.2
   * calibrates per age band, so a probability produced at 105 s is the 60–120 s calibrator's
   * output and is not a 120–300 s probability by any definition.
   *
   * MEASURED on a shadow with the withhold lifted, 150 samples over 5 minutes: 153 of 1,408
   * served rows (10.9 %) were this, 131 of them exactly `60-120s -> 120-300s`.
   * ------------------------------------------------------------------------------------- */
  ok('GUARD FIRES: a forecast made at 105 s is NOT served when the token reaches 130 s', () => {
    const d = atAgeMadeAt(130, 105);
    assert.strictEqual(d.show, false, 'a 60-120 s forecast was published under the 120-300 s band');
    assert.strictEqual(d.reason, 'stale_for_band');
    assert.strictEqual(d.label, 'no forecast: this token has moved to an age the last forecast was not made for');
    // and the token really IS in a served band now — this is not the outside-range rule firing
    assert.strictEqual(d.outside_training_range, false);
    assert.deepStrictEqual(d.band, [120, 300]);
  });

  ok('the whole crossing, second by second: served, withheld, and NOT re-served', () => {
    // produced at 50 s, which is in band
    assert.strictEqual(atAgeMadeAt(50, 50).show, true, '50 s: should be served');
    assert.strictEqual(atAgeMadeAt(59, 50).show, true, '59 s: same band, still served');
    const hole = atAgeMadeAt(90, 50);
    assert.strictEqual(hole.show, false, '90 s: in the hole, must be withheld');
    assert.strictEqual(hole.reason, 'outside_training_range');
    const after = atAgeMadeAt(150, 50);
    assert.strictEqual(after.show, false, '150 s: RE-ENTERED a served band and published the 0-60 s number again');
    assert.strictEqual(after.reason, 'stale_for_band');
  });

  ok('a fresh forecast in the new band IS served — the rule withholds staleness, not the band', () => {
    assert.strictEqual(atAgeMadeAt(150, 150).show, true);
    assert.strictEqual(atAgeMadeAt(150, 125).show, true, 'produced at 125 s, served at 150 s: same band');
    assert.strictEqual(atAgeMadeAt(7100, 1900).show, true, '1800-7200 s is one band and holds a forecast across it');
  });

  ok('GUARD FIRES: an unreadable production time withholds (unknown is never in band)', () => {
    for (const bad of [undefined, null, NaN, 'soon']) {
      const d = vis.forecastVisibility(Object.assign({}, bandBase,
        { nowTs: 30, forecast: Object.assign({}, produced, { ts: bad }) }));
      assert.strictEqual(d.show, false, `forecast.ts ${String(bad)} was served`);
      assert.strictEqual(d.reason, 'stale_for_band');
    }
  });

  ok('v2 is untouched: with no bands declared the produced-band rule does not exist', () => {
    // a single contiguous window from 0 cannot be re-entered, so there is nothing to guard
    const d = vis.forecastVisibility(Object.assign({}, base,
      { nowTs: 1000, forecast: Object.assign({}, produced, { ts: 1 }) }));
    assert.strictEqual(d.show, true, 'v2 changed behaviour, which this rule must never do');
  });

  ok('MUTATION: the rule as it stood before task AM would publish the crossing', () => {
    // rule 3 alone: "is the CURRENT age in a served band"
    const beforeAM = (a) => BANDS.some(([lo, hi]) => a >= lo && a < hi);
    assert.strictEqual(beforeAM(130), true,
      'the old rule did not reproduce the leak, so the checks above prove nothing');
    assert.strictEqual(atAgeMadeAt(130, 105).show, false);
  });

  ok('deployTsOf READS `deploy_ts` and only falls back to the subtraction', () => {
    // TASK AM — the engine now sends the deploy second. The subtraction was only correct when
    // `ts` and `age_s` referred to the same instant, and on every gate broadcast they did not.
    assert.strictEqual(vis.deployTsOf({ deploy_ts: 900, ts: 1000, age_s: 60 }), 900,
      'the sent value must win over the reconstruction');
    assert.strictEqual(vis.deployTsOf({ ts: 1000, age_s: 60 }), 940, 'fallback for an engine that does not send it');
    assert.strictEqual(vis.deployTsOf({ ts: 1000 }), null);
    assert.strictEqual(vis.deployTsOf({ age_s: 60 }), null);
    assert.strictEqual(vis.deployTsOf(null), null);
    // the live defect, as a unit fact: a mixed pair understates the age by the quiet gap
    const mixed = { ts: 1100, age_s: 93 };          // ts = chain head, age_s = age at last trade
    assert.strictEqual(vis.deployTsOf(mixed), 1007, 'the reconstruction places the deploy second late');
    assert.strictEqual(vis.deployTsOf(Object.assign({ deploy_ts: 980 }, mixed)), 980,
      'and the sent value corrects it — 1100-980 = 120 s old, not 93');
  });

  // The discriminating power of the §1b check, stated as a unit fact: the rule the code USED to
  // apply says "show" for exactly the input the new rule refuses.
  ok('MUTATION (unit): inheriting the production-time flag would still show it at 260 s', () => {
    const inherited = (inp) => inp.forecast.outside_training_range === false;
    assert.strictEqual(inherited(Object.assign({}, base, { nowTs: 1200 })), true,
      'the inherited rule did not reproduce the bug, so the §1b check proves nothing');
    assert.strictEqual(vis.forecastVisibility(Object.assign({}, base, { nowTs: 1200 })).show, false);
  });
}

// ===========================================================================================
// A scripted engine: it says exactly what the test tells it to, and nothing else.
// ===========================================================================================
async function startScriptedEngine() {
  const { wss, port } = await wsServer0(WebSocketServer);
  PORTS.engine = port;
  const clients = new Set();
  const send = (m) => { const s = JSON.stringify(Object.assign({ v: 1 }, m)); for (const c of clients) if (c.readyState === 1) c.send(s); };
  /* OWNER_RULES 6.18 — the REAL engine sends `chain_health` on its heartbeat, and the trader now
   * withholds everything when that reading is absent or unhealthy (fail closed). A stub that never
   * sent it was quietly less faithful than production: every surface would withhold for a reason
   * this suite is not testing. So the stub says what the engine says — DATA IS FRESH — and any
   * refusal these parts observe is attributable to the rule under test, not to missing freshness. */
  const sendHealth = (ws) => {
    const nowS = Math.floor(Date.now() / 1000);
    const m = JSON.stringify({ v: 1, type: 'chain_health', server_ts: nowS, block: 1, head_ts: nowS,
      head_ts_source: 'test-stub', data_age_s: 0, alert_threshold_s: 30,
      stale: false, unknown: false, label: null, healthy: true, tripped: null, why: null });
    if (ws.readyState === 1) ws.send(m);
  };
  wss.on('connection', (ws) => {
    clients.add(ws); ws.on('close', () => clients.delete(ws)); ws.on('message', () => {});
    sendHealth(ws);
  });
  const healthTimer = setInterval(() => { for (const c of clients) sendHealth(c); }, 2000);
  healthTimer.unref && healthTimer.unref();
  return {
    send,
    get clients() { return clients.size; },
    sendHealth: () => { for (const c of clients) sendHealth(c); },
    close: () => { clearInterval(healthTimer); return new Promise((r) => wss.close(r)); }
  };
}

/** The trader's grading endpoint. 202 for ever: nothing is graded during this suite. */
async function startOutcomeStub() {
  const srv = http.createServer((req, res) => {
    res.writeHead(req.url.startsWith('/health') ? 200 : 202, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/health') ? { ok: true } : { retry_after_s: 60 }));
  });
  PORTS.outcome = await listen0(srv);
  return srv;
}

async function spawnTrader(extraEnv) {
  // A fresh kernel-assigned port per trader: a port released by the previous one is not assumed
  // to still be ours by the time the next one starts.
  [PORTS.api] = await allocPorts(1);
  const env = Object.assign({}, process.env, {
    APTS_PORT: String(PORTS.api),
    APTS_MONGO_DB: TEST_DB,
    APTS_ENGINE_URL: `ws://127.0.0.1:${PORTS.engine}`,
    APTS_OUTCOME_URL: `http://127.0.0.1:${PORTS.outcome}`,
    APTS_TEST_FEE_STANDIN: '1',
    APTS_VISIBILITY_SWEEP_MS: '250',
    APTS_COALESCE_MS: '0',
    APTS_FORECAST_MAX_AGE_S: String(WINDOW_S)
  }, extraEnv || {});
  delete env.APTS_TRADING_ENABLED;              // OWNER_RULES 1.1 — never granted by a test
  const p = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', () => {});
  p.stderr.on('data', (d) => process.stderr.write('    [trader!] ' + d));
  return p;
}

async function waitFor(fn, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    try { const r = await fn(); if (r) return r; } catch (e) { last = e; }
    await sleep(200);
  }
  throw new Error('timed out' + (last ? ': ' + last.message : ''));
}

const api = (p) => fetch(`http://127.0.0.1:${PORTS.api}${p}`).then(async (r) => ({ status: r.status, body: await r.json() }));

/** Every message the browser stream sent us, in order. */
function openStream() {
  const got = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORTS.api}/ws`);
  ws.on('message', (b) => { try { got.push(JSON.parse(b.toString())); } catch (e) {} });
  return { got, ws, close: () => { try { ws.close(); } catch (e) {} } };
}

/**
 * The scenario both Part B and Part C run. Returns the evidence; the CALLER decides whether the
 * evidence is a pass or a failure, which is what lets Part C require a failure.
 */
async function runServeTimeScenario(extraEnv) {
  const engine = await startScriptedEngine();
  const outcome = await startOutcomeStub();
  const trader = await spawnTrader(extraEnv);
  try {
    await waitFor(async () => (await api('/api/health')).body.engine.connected);
    const stream = openStream();
    await waitFor(async () => stream.got.some((m) => m.type === 'hello'));

    // t0: a token 60 seconds old, listed, with a forecast made right now — legitimately in band.
    const T0 = 1_700_000_000;
    engine.send({ type: 'token', token: TOKEN, sym: 'AGED', name: 'Aged Out', status: 'watch',
      block: 1000, ts: T0, mcap_usd: 50000, holders: 12, age_s: 60, dev_share: 0.01,
      crew_exits: 0, deployer: null, creation_kind: 'curve' });
    engine.send({ type: 'forecast', id: TOKEN + ':1000', token: TOKEN, sym: 'AGED', block: 1000, ts: T0,
      model_version: 'v2-test', runs: 2000, p_target: P, p_timeout: 0.2, p_stop: 0.2508,
      p_raw: P, naive: 0.14, p_momentum: 0.3,
      points: { scout: 0.1, crew: 0.1, wal: 0.1, flow: 0.1092 },
      evidence: { scout: { line: 'x' }, crew: { line: 'x' }, wal: { line: 'x' }, flow: { line: 'x' } },
      ref_price_usd: 0.00005, mcap_usd: 50000,
      paths: { dt_s: [0, 150, 300], t_s: [[0, 150, 300]], mult: [[1, 1.1, 1.2]], outcome: 'O', source: 'history' },
      expected_arrivals: [],
      outside_training_range: false });

    await sleep(1200);
    const before = {
      state: (await api('/api/state')).body,
      token: (await api('/api/token/' + TOKEN)).body,
      paths: await api('/api/forecast/' + TOKEN),
      streamForecasts: stream.got.filter((m) => m.type === 'forecast' && m.token === TOKEN).length
    };

    // ------ the clock moves, and the ENGINE SAYS NOTHING ABOUT THIS TOKEN ------
    // The only thing that changes is chain time, carried by an unrelated message. If the
    // probability disappears now, it disappeared because the token aged.
    const mark = stream.got.length;
    engine.send({ type: 'feed', agent: 'sim', token: OTHER, sym: 'OTHER', ts: T0 + 200, block: 1400, text: 'clock' });
    await sleep(1500);

    const after = {
      state: (await api('/api/state')).body,
      token: (await api('/api/token/' + TOKEN)).body,
      paths: await api('/api/forecast/' + TOKEN),
      // messages that arrived AFTER the clock moved
      since: stream.got.slice(mark)
    };
    stream.close();
    return { before, after, T0 };
  } finally {
    trader.kill('SIGTERM');
    await sleep(700);
    try { trader.kill('SIGKILL'); } catch (e) {}
    await engine.close();
    await new Promise((r) => outcome.close(r));
    await sleep(400);
  }
}

/**
 * The assertions, per surface. Throws on the first violation, so Part C can catch the throw and
 * report "the test would indeed have failed".
 */
function assertProbabilityGone(ev) {
  const { before, after } = ev;

  // The premise. Without this the whole thing is vacuous: a token that was never in band cannot
  // catch this bug, so the test insists the probability WAS being served a moment ago.
  assert.strictEqual(before.state.forecasts[TOKEN] && before.state.forecasts[TOKEN].p_target, P,
    'PREMISE: /api/state was not serving the probability at 60 s, so nothing was withdrawn');
  assert.strictEqual(before.token.forecast && before.token.forecast.p_target, P,
    'PREMISE: /api/token was not serving the probability at 60 s');
  assert.ok(before.streamForecasts >= 1, 'PREMISE: the stream never carried the forecast at 60 s');
  assert.strictEqual(before.paths.status, 200, 'PREMISE: /api/forecast was not serving the paths at 60 s');

  // ---- SURFACE 1: GET /api/state
  const row = after.state.tokens.find((t) => t.token === TOKEN);
  assert.ok(row, '/api/state stopped listing the token entirely — that is eviction, not a withdrawal');
  assert.strictEqual(after.state.forecasts[TOKEN], undefined, '/api/state still carries the forecast object');
  assert.strictEqual(row.p, null, '/api/state still carries the probability on the token row: ' + row.p);
  assert.strictEqual(row.outside_training_range, true, '/api/state did not re-flag the row at serve time');
  assert.strictEqual(row.forecast_withheld, 'outside_training_range', '/api/state did not say why');
  assert.strictEqual(after.state.forecast_history[TOKEN], undefined, '/api/state still carries the chance chart');

  // ---- SURFACE 2: GET /api/token/:address
  assert.strictEqual(after.token.forecast, null, '/api/token still carries a forecast');
  assert.strictEqual(after.token.forecast_withheld, 'outside_training_range', '/api/token did not say why');
  assert.strictEqual(after.token.outside_training_range, true, '/api/token did not re-flag at serve time');

  // ---- SURFACE 3: the stream
  const lateForecast = after.since.find((m) => m.type === 'forecast' && m.token === TOKEN);
  assert.strictEqual(lateForecast, undefined, 'the stream relayed a forecast after the token aged out');
  const withdrawal = after.since.filter((m) => m.type === 'token' && m.token === TOKEN).pop();
  assert.ok(withdrawal, 'the stream never withdrew it: a page opened at 60 s would still show the percentage');
  assert.strictEqual(withdrawal.outside_training_range, true, 'the withdrawal did not carry the flag');
  assert.strictEqual(withdrawal.forecast_withheld, 'outside_training_range', 'the withdrawal did not say why');
  assert.strictEqual(withdrawal.p_target, undefined, 'the withdrawal carried a probability');

  // ---- the fourth door: the same probability, drawn as 220 paths
  assert.strictEqual(after.paths.status, 409, 'GET /api/forecast/:token still serves the path set');

  // ---- and the number itself is nowhere on the wire for this token
  const surfaces = { state_row: row, state_forecast: after.state.forecasts[TOKEN],
    state_history: after.state.forecast_history[TOKEN], token_view: after.token,
    stream: liveProbabilitySurfaces(after.since) };
  for (const [k, v] of Object.entries(surfaces)) {
    if (!JSON.stringify(v === undefined ? null : v).includes(String(P))) continue;
    throw new Error('the probability ' + P + ' is still on the live surface `' + k + '`');
  }
}

// ===========================================================================================
async function main() {
  partA();

  console.log('\nPART B — the three surfaces, serve time, with the age band deciding\n' + '-'.repeat(78));
  // APTS_SHOW_FORECASTS=1 is the v2.1 state: the global withhold is off, so the SERVE-TIME AGE
  // is what decides — which is the only way to test §1b at all.
  let evB = null;
  await okAsync('a forecast produced at ~60 s disappears from all three surfaces past 120 s', async () => {
    evB = await runServeTimeScenario({ APTS_SHOW_FORECASTS: '1' });
    assertProbabilityGone(evB);
  });

  console.log('\nPART C — the mutation: would the Part B checks fail on the old behaviour?\n' + '-'.repeat(78));
  await okAsync('MUTATION: a trader that inherits the production-time flag FAILS the Part B checks', async () => {
    const ev = await runServeTimeScenario({
      APTS_SHOW_FORECASTS: '1',
      NODE_OPTIONS: ((process.env.NODE_OPTIONS || '') + ' --require ' + path.join(__dirname, 'inherited-visibility-shim.js')).trim()
    });
    let threw = null;
    try { assertProbabilityGone(ev); } catch (e) { threw = e; }
    assert.ok(threw, 'the Part B checks PASSED against the bug — they cannot see it, so they prove nothing');
    console.log('        (it failed on: ' + threw.message.split('\n')[0] + ')');
    // and name the bug precisely: the probability survived the crossing on every surface
    const row = ev.after.state.tokens.find((t) => t.token === TOKEN);
    assert.strictEqual(row && row.p, P, 'the mutant did not reproduce the live bug on /api/state');
    assert.strictEqual(ev.after.token.forecast && ev.after.token.forecast.p_target, P,
      'the mutant did not reproduce the live bug on /api/token');
  });

  console.log('\nPART D — the global withhold, in band\n' + '-'.repeat(78));
  await okAsync('GUARD FIRES: with the switch on, an IN-BAND token gets no probability anywhere', async () => {
    const engine = await startScriptedEngine();
    const outcome = await startOutcomeStub();
    const trader = await spawnTrader({});            // default: withheld
    try {
      await waitFor(async () => (await api('/api/health')).body.engine.connected);
      const stream = openStream();
      await waitFor(async () => stream.got.some((m) => m.type === 'hello'));
      const T0 = 1_700_000_000;
      engine.send({ type: 'token', token: TOKEN, sym: 'INBAND', name: 'In Band', status: 'watch',
        block: 1000, ts: T0, mcap_usd: 50000, holders: 12, age_s: 30, dev_share: 0.01,
        crew_exits: 0, deployer: null, creation_kind: 'curve' });
      engine.send({ type: 'forecast', id: TOKEN + ':1000', token: TOKEN, sym: 'INBAND', block: 1000, ts: T0,
        model_version: 'v2-test', runs: 2000, p_target: P, p_timeout: 0.2, p_stop: 0.2508,
        p_raw: P, naive: 0.14, points: { scout: 0.1, crew: 0.1, wal: 0.1, flow: 0.1092 },
        evidence: {}, ref_price_usd: 0.00005, mcap_usd: 50000,
        paths: { dt_s: [0, 300], t_s: [[0, 300]], mult: [[1, 1.2]], outcome: 'O', source: 'history' },
        expected_arrivals: [], outside_training_range: false });
      await sleep(1500);

      const st = (await api('/api/state')).body;
      const tv = (await api('/api/token/' + TOKEN)).body;
      const pathsRes = await api('/api/forecast/' + TOKEN);
      const row = st.tokens.find((t) => t.token === TOKEN);

      // the switch is visible, and it says the same thing on every surface
      assert.strictEqual(st.forecast_display.withheld, true);
      assert.strictEqual(st.forecast_display.label, 'no forecast: model update in progress');
      assert.strictEqual(st.forecast_display.training_window_s, WINDOW_S);

      assert.ok(row, 'the token is still listed — the withhold hides the probability, not the token');
      // IN BAND: the age rule alone would have shown this one
      assert.strictEqual(row.outside_training_range, false, 'the token was not in band, so this proves nothing');
      assert.strictEqual(row.p, null, '/api/state published a probability while withheld');
      assert.strictEqual(row.forecast_withheld, 'model_update');
      assert.strictEqual(st.forecasts[TOKEN], undefined, '/api/state published the forecast object while withheld');
      assert.strictEqual(st.forecast_history[TOKEN], undefined, '/api/state published the chance chart while withheld');
      assert.strictEqual(tv.forecast, null, '/api/token published a forecast while withheld');
      assert.strictEqual(tv.forecast_withheld, 'model_update');
      assert.strictEqual(tv.forecast_withheld_label, 'no forecast: model update in progress');
      assert.strictEqual(pathsRes.status, 409, '/api/forecast published the path set while withheld');
      const relayed = stream.got.filter((m) => m.type === 'forecast');
      assert.strictEqual(relayed.length, 0, 'the stream relayed ' + relayed.length + ' forecast(s) while withheld');
      // Everything the PAGE reads as a live probability. `calls` and `accuracy` are the graded
      // bookkeeping the owner kept running, so they are deliberately not in this scan.
      const surfaces = { tokens: st.tokens, forecasts: st.forecasts, forecast_history: st.forecast_history,
        token_view: tv, stream: liveProbabilitySurfaces(stream.got) };
      for (const [k, v] of Object.entries(surfaces)) {
        if (!JSON.stringify(v === undefined ? null : v).includes(String(P))) continue;
        throw new Error('the probability ' + P + ' reached the live surface `' + k + '` while withheld');
      }

      // ---- AND THE MEASUREMENT KEPT RUNNING. A pass earned by the engine going quiet, or by the
      // trader dropping the forecast on the floor, would be the wrong pass.
      const health = (await api('/api/health')).body;
      assert.ok(health.engine.by_type && health.engine.by_type.forecast >= 1,
        'the trader received no forecast at all, so nothing was withheld and nothing was graded');
      // the graded record of what the model said is still being written and still reaches the
      // Accuracy page — that is the measurement OWNER_RULES 1.5(a) needs, and it is deliberately
      // outside the withhold. Move the clock on so the episode closes and the record is emitted.
      engine.send({ type: 'feed', agent: 'sim', token: OTHER, sym: 'OTHER', ts: T0 + 400, block: 1400, text: 'clock' });
      // UPDATED FOR OWNER_RULES 3.12 (owner, 2026-09-23, AFTER task Y — see status/AA-install-v21.md).
      // This block used to assert the call arrived ON THE STREAM carrying `said === P`. The owner
      // has since ruled that an UNGRADED call must not appear on a public surface at all, because
      // `said` is exactly the probability the withhold exists to keep off the page — so the old
      // assertion now asserts the bug. What it was really testing is that the MEASUREMENT kept
      // running, and that is still tested here, one layer lower: the call is written to the
      // database, and the stream stays silent until it is graded.
      const recorded = await waitForCall(TOKEN, 15000);
      assert.ok(recorded && recorded.said === P,
        'no call was RECORDED for the withheld forecast, so grading stopped with the display');
      assert.strictEqual(recorded.graded, false, 'the call under test is the ungraded one');
      const relayedCalls = stream.got.filter((m) => m.type === 'call' && m.token === TOKEN);
      assert.strictEqual(relayedCalls.length, 0,
        'OWNER_RULES 3.12: an UNGRADED call reached the public stream carrying `said`');
      assert.ok(st.accuracy, 'the accuracy bookkeeping is gone');
      assert.strictEqual(st.mode, 'observe_only');
      assert.strictEqual(st.mode_info.conditions.authority.granted, false, 'trading authority was granted in a test');
      stream.close();
    } finally {
      trader.kill('SIGTERM');
      await sleep(700);
      try { trader.kill('SIGKILL'); } catch (e) {}
      await engine.close();
      await new Promise((r) => outcome.close(r));
    }
  });

  /* -------------------------------------------------------------------------------------
   * PART F (task AJ) — THE FOURTH SURFACE MUST NOT SHIP THE ENGINE'S PRODUCTION-TIME FLAG.
   *
   * `/api/state.tokens[]` carries the one function's SERVE-TIME answer. `/api/state.forecasts[]`
   * is the engine's own message passed through, and it carried the `outside_training_range` the
   * ENGINE stamped when the forecast was produced. Whenever the token has aged since, those two
   * disagree inside ONE snapshot — which is precisely the state OWNER_RULES 3.1 objected to.
   * OBSERVED once in 62 served forecasts on a shadow trader before this was fixed; invisible
   * until then only because everything was withheld.
   *
   * The engine below stamps the flag TRUE on a token that is IN band at serve time, which is the
   * stale value, and the test asserts the served snapshot reports the serve-time answer instead.
   * ----------------------------------------------------------------------------------- */
  console.log('\nPART F — the forecast object carries the SERVE-TIME flag, not the engine\'s\n' + '-'.repeat(78));
  await okAsync('GUARD FIRES: a stale production-time `outside_training_range` does not reach /api/state.forecasts', async () => {
    const engine = await startScriptedEngine();
    const outcome = await startOutcomeStub();
    const trader = await spawnTrader({ APTS_SHOW_FORECASTS: '1' });
    try {
      await waitFor(async () => (await api('/api/health')).body.engine.connected);
      const T0 = 1_700_000_000;
      engine.send({ type: 'token', token: TOKEN, sym: 'INBAND', name: 'In Band', status: 'watch',
        block: 1000, ts: T0, mcap_usd: 50000, holders: 12, age_s: 30, dev_share: 0.01,
        crew_exits: 0, deployer: null, creation_kind: 'curve' });
      engine.send({ type: 'forecast', id: TOKEN + ':1000', token: TOKEN, sym: 'INBAND', block: 1000, ts: T0,
        model_version: 'v2-test', runs: 2000, p_target: P, p_timeout: 0.2, p_stop: 0.2508,
        p_raw: P, naive: 0.14, points: { scout: 0.1, crew: 0.1, wal: 0.1, flow: 0.1092 },
        evidence: {}, ref_price_usd: 0.00005, mcap_usd: 50000,
        paths: { dt_s: [0, 300], t_s: [[0, 300]], mult: [[1, 1.2]], outcome: 'O', source: 'history' },
        expected_arrivals: [],
        outside_training_range: true });          // <- the STALE production-time value
      await sleep(1500);
      const st = (await api('/api/state')).body;
      const row = st.tokens.find((t) => t.token === TOKEN);
      assert.ok(row, 'the token is not listed, so this proves nothing');
      assert.strictEqual(row.outside_training_range, false,
        'the token row is not in band at serve time, so the disagreement cannot be observed');
      assert.strictEqual(row.p, P, 'the probability was not served, so this proves nothing');
      const f = st.forecasts[TOKEN];
      assert.ok(f, 'the forecast object is missing, so this proves nothing');
      assert.strictEqual(f.outside_training_range, false,
        '/api/state.forecasts shipped the ENGINE\'s production-time flag (' + f.outside_training_range
        + ') beside a probability the serve-time rule said to publish — the two surfaces disagree inside one snapshot');
      assert.strictEqual(f.outside_training_range, row.outside_training_range,
        'the token row and the forecast object disagree about the same token in the same snapshot');
    } finally {
      trader.kill('SIGTERM');
      await sleep(700);
      try { trader.kill('SIGKILL'); } catch (e) {}
      await engine.close();
      await new Promise((r) => outcome.close(r));
    }
  });

  /* -------------------------------------------------------------------------------------
   * PART G (task AM) — OWNER_RULES 3.17.1: A HARD ZERO REACHES NO PUBLIC SURFACE.
   *
   * The withhold is OFF here — this is the state after the lift — and the token is IN BAND, so
   * nothing else in this file would stop the number. The engine emits `p_target: 0`, which is
   * what v2.2's calibrator really does on 4.83 % of 0–60 s moments, 18.93 % of which reached
   * +50 % first. Every surface is checked, INCLUDING the `/api/token` CACHE-HIT path, because
   * the cache holds a body that was built while the decision was made elsewhere.
   *
   * And the last assertion is the one that keeps this a display rule: the call is STILL WRITTEN
   * AND STILL GRADED. Withholding the measurement would break OWNER_RULES 1.5(a).
   *
   * -----------------------------------------------------------------------------------
   * TASK AT — WHY THE ZERO IS GRADED ON A TOKEN OF ITS OWN, AND WHY THE PREMISE COULD NOT
   * SIMPLY BE RE-NUMBERED.  (OWNER_RULES 3.22b; the trader's thresholds READ, not guessed.)
   *
   * This part used to prove "the zero is still graded" on the SAME token as the premise: the
   * premise was `0.4211`, the episode stayed in `watch` because 0.4211 is NOT below `p_break`,
   * the zero then arrived, `ep.said` became 0, and the call the trader wrote carried 0.
   *
   * 3.22b withholds every p >= 0.40, so the premise had to come below 0.40 to go on being
   * SERVED — and that is exactly the range in which the trader closes the episode itself.
   * The thresholds, READ from `trader/src/trader/rules.js` and from the live active
   * `apts.versions` document (both `{gate_p: 0.65, edge_min: 0.10, p_break: 0.40}`):
   *
   *   trader.js `_ageOutEpisodes()`  ->  pBroke = effectiveP(p) < tunables.p_break  (0.40)
   *     fires on EVERY p BELOW 0.40 and writes the episode's one call, carrying the premise's
   *     own number. `_closeEpisodeAsPass()` then refuses to fire twice (`state === 'done'`),
   *     and `onForecast()` only updates `ep.said` while the state is `watch` — so the zero
   *     that arrives afterwards never reaches a call at all.
   *
   * So the feasible set for the premise is EMPTY, and it is empty by arithmetic, not by luck:
   *   to be SERVED it must satisfy   p <  0.40   (3.22b)
   *   to not write the call first it must satisfy   p >= 0.40   (p_break)
   * There is no number in between, at any precision. `gate_p` (0.65) and `edge_min` (0.10,
   * i.e. p >= naive + 0.10 = 0.4642 on this fixture) are both above 0.40 and are not what
   * closes the episode here; `p_cap` (0.80, LOCKED) never binds below it.
   *
   * THE ASSERTION IS THEREFORE NOT WEAKENED — IT IS MOVED TO WHERE IT CAN STILL BE MADE.
   * `ZERO_TOKEN` is a token whose FIRST AND ONLY forecast is the hard zero, which is the shape
   * 3.17.1 actually describes, and it keeps `said === 0` at full strength. The premise token
   * keeps every display assertion it had, plus a sharper grading assertion: the call it wrote
   * carries the number the live book decided on (`0.3211`), which pins the behaviour above
   * rather than leaving it to be rediscovered.
   * ----------------------------------------------------------------------------------- */
  console.log('\nPART G — a p_target of exactly 0 reaches no surface, and is still graded\n' + '-'.repeat(78));
  await okAsync('GUARD FIRES: p_target === 0 is withheld everywhere, and the call is still recorded', async () => {
    const engine = await startScriptedEngine();
    const outcome = await startOutcomeStub();
    const trader = await spawnTrader({ APTS_SHOW_FORECASTS: '1' });   // withhold OFF — the post-lift state
    try {
      await waitFor(async () => (await api('/api/health')).body.engine.connected);
      const stream = openStream();
      await waitFor(async () => stream.got.some((m) => m.type === 'hello'));
      const T0 = 1_700_000_000;
      const fc = (p) => ({ type: 'forecast', id: TOKEN + ':1000', token: TOKEN, sym: 'ZERO', block: 1000, ts: T0,
        model_version: 'v2.2-test', runs: 2000, p_target: p, p_timeout: 0.2, p_stop: 0.8 - p,
        p_raw: 0.01, naive: 0.3642, p_momentum: 0.1,
        points: { scout: -0.1, crew: 0, wal: -0.1, flow: -0.1642 },
        evidence: { scout: { line: 'x', src: 'x' }, crew: { line: 'x', src: 'x' },
          wal: { line: 'x', src: 'x' }, flow: { line: 'x', src: 'x' } },
        ref_price_usd: 0.00005, mcap_usd: 50000,
        paths: { dt_s: [0, 300], t_s: [[0, 300]], mult: [[1, 0.9]], outcome: 'O', source: 'history' },
        expected_arrivals: [], outside_training_range: false });

      engine.send({ type: 'token', token: TOKEN, sym: 'ZERO', name: 'Hard Zero', status: 'watch',
        block: 1000, ts: T0, mcap_usd: 50000, holders: 12, age_s: 30, dev_share: 0.01,
        crew_exits: 0, deployer: null, creation_kind: 'curve' });

      // PREMISE FIRST. A non-zero probability on the same token, in the same process, IS served —
      // otherwise a withheld zero proves nothing about the zero.
      engine.send(fc(0.3211));
      await sleep(1500);
      const pre = (await api('/api/state')).body;
      const preRow = pre.tokens.find((t) => t.token === TOKEN);
      assert.ok(preRow, 'PREMISE: the token is not listed');
      assert.strictEqual(preRow.p, 0.3211, 'PREMISE: a NON-zero probability was not served, so nothing is being withheld below');
      assert.ok(pre.forecasts[TOKEN], 'PREMISE: the forecast object was not served');
      assert.strictEqual((await api('/api/token/' + TOKEN)).body.forecast.p_target, 0.3211,
        'PREMISE: /api/token did not serve the non-zero probability');
      assert.strictEqual((await api('/api/forecast/' + TOKEN)).status, 200, 'PREMISE: /api/forecast did not serve it');
      // warm the /api/token cache while a REAL probability is being served, so the cache-hit
      // path below is answering from a body that was built when the answer was "show it".
      const cachedBody = (await api('/api/token/' + TOKEN)).body;
      assert.strictEqual(cachedBody.forecast.p_target, 0.3211, 'PREMISE: the cache was not warmed with a served probability');

      // ---- and now the calibrator returns exactly zero for the same token ----
      const mark = stream.got.length;
      engine.send(fc(0));
      await sleep(1800);

      const st = (await api('/api/state')).body;
      const row = st.tokens.find((t) => t.token === TOKEN);
      assert.ok(row, '/api/state stopped listing the token — that is eviction, not a withholding');
      assert.strictEqual(row.p, null, '/api/state published p_target 0 on the token row');
      assert.strictEqual(row.forecast_withheld, 'zero_probability', '/api/state did not say WHY');
      assert.strictEqual(row.outside_training_range, false, 'the token is in band — that is not the reason');
      assert.strictEqual(st.forecasts[TOKEN], undefined,
        '/api/state still carries the forecast object — points and evidence are the same zero, itemised');
      assert.strictEqual(st.forecast_history[TOKEN], undefined,
        '/api/state still carries the chance chart — a withheld number drawn as a curve is still published');

      const tv = (await api('/api/token/' + TOKEN)).body;
      // PROVE it is the CACHE-HIT path and not a fresh build: the body is the one cached above,
      // identified by the second it was built at. `revisit()` re-asks the one function on that
      // cached body, and this is the assertion that the re-ask actually happens.
      assert.strictEqual(tv.ts, cachedBody.ts,
        '/api/token rebuilt the body, so the CACHE-HIT path was never exercised and this proves nothing');
      assert.strictEqual(tv.forecast, null, '/api/token (CACHE HIT) published the zero');
      assert.strictEqual(tv.forecast_withheld, 'zero_probability', '/api/token did not say why');
      assert.strictEqual(tv.forecast_withheld_label, 'no forecast: the model returned 0%');

      const paths = await api('/api/forecast/' + TOKEN);
      assert.strictEqual(paths.status, 409, '/api/forecast/:token served the paths — the same zero, drawn');
      assert.strictEqual(paths.body.reason, 'zero_probability');

      const since = stream.got.slice(mark);
      const relayed = since.filter((m) => m.type === 'forecast' && m.token === TOKEN);
      assert.strictEqual(relayed.length, 0, 'the stream relayed a forecast carrying p_target 0');
      const told = since.filter((m) => m.type === 'token' && m.token === TOKEN && m.forecast_withheld === 'zero_probability');
      assert.ok(told.length >= 1, 'the stream never told the page WHY the number vanished');

      // ---- THE MEASUREMENT CONTINUES. This is a display rule, not a grading rule. ----
      // On THIS token the episode was already closed by the trader's own `p_break` (0.40) when
      // the premise arrived — see the TASK AT block above. The call is still written, and it
      // carries the number the live book decided on. Asserted exactly, so that a change to the
      // episode machinery shows up here instead of passing quietly.
      const recorded = await waitForCall(TOKEN, 15000);
      assert.ok(recorded, 'no call was RECORDED at all — the withhold reached the measurement');
      assert.strictEqual(recorded.said, 0.3211,
        'the call does not carry the probability the live book decided on when the episode closed');
      assert.strictEqual(typeof recorded.ref_block, 'number', 'the graded record has no reference block to grade against');

      /* ---- AND THE HARD ZERO ITSELF IS GRADED, on a token whose only forecast IS the zero.
       * This is the shape OWNER_RULES 3.17.1 describes: v2.2's calibrator returns exactly 0 for
       * the moment, nothing is published for it anywhere, and the call is written all the same.
       * `said === 0` is asserted at full strength — `probOrNull(0)` is 0, not null, so a zero
       * that had been dropped on the floor would fail here rather than read as "no call". */
      engine.send({ type: 'token', token: ZERO_TOKEN, sym: 'ZONLY', name: 'Zero Only', status: 'watch',
        block: 1000, ts: T0, mcap_usd: 50000, holders: 12, age_s: 30, dev_share: 0.01,
        crew_exits: 0, deployer: null, creation_kind: 'curve' });
      engine.send(Object.assign({}, fc(0), { id: ZERO_TOKEN + ':1000', token: ZERO_TOKEN, sym: 'ZONLY' }));
      await sleep(1500);
      const zSt = (await api('/api/state')).body;
      const zRow = zSt.tokens.find((t) => t.token === ZERO_TOKEN);
      assert.ok(zRow, '/api/state is not listing the zero-only token, so nothing is being withheld');
      assert.strictEqual(zRow.p, null, '/api/state published p_target 0 on the zero-only token');
      assert.strictEqual(zRow.forecast_withheld, 'zero_probability', '/api/state did not say WHY for the zero-only token');
      assert.strictEqual(zSt.forecasts[ZERO_TOKEN], undefined, '/api/state carried the zero forecast object');
      const zCall = await waitForCall(ZERO_TOKEN, 15000);
      assert.ok(zCall, 'no call was RECORDED for the withheld zero — the withhold reached the measurement');
      assert.strictEqual(zCall.said, 0, 'the recorded call does not carry the zero the model actually said');
      assert.strictEqual(typeof zCall.ref_block, 'number', 'the graded record has no reference block to grade against');
      stream.close();
    } finally {
      trader.kill('SIGTERM');
      await sleep(700);
      try { trader.kill('SIGKILL'); } catch (e) {}
      await engine.close();
      await new Promise((r) => outcome.close(r));
      await sleep(400);
    }
  });

  /* -------------------------------------------------------------------------------------
   * PART H (task AM) — OWNER_RULES 3.19: THE BAND CROSSING, ON EVERY SURFACE, END TO END.
   *
   * The live defect, reproduced against a real `apts-trader` process carrying the REAL served
   * band set, READ FROM THE INSTALLED ARTIFACT:
   *
   *   1. a token at 40 s gets a forecast, and it IS served — the premise;
   *   2. the chain clock advances to 90 s — a DIFFERENT band from the one the forecast was made
   *      in — and that same number must not be published under it;
   *   3. the clock advances to 150 s, a third band: the old rule started publishing that same
   *      0–60 s number again. It must be withheld `stale_for_band`.
   *
   * TASK AV — OWNER_RULES 3.27 changed the served set to 0–60, 60–120, 120–300, which is
   * CONTIGUOUS. This part was written against the earlier non-contiguous set and read 90 s as
   * `outside_training_range` because 60–120 s was then a hole. The hole is gone; the rule this
   * part exists for is NOT about holes. 3.19 says a forecast may only be served in the band it
   * was PRODUCED for, because v2.2 calibrates per age band — so a 0–60 s number is still not a
   * 60–120 s number, and the refusal at 90 s is now `stale_for_band` rather than
   * `outside_training_range`. The guard is not relaxed by this: it fires at 90 s where it used
   * to be pre-empted by the age rule, and every assertion at 150 s is unchanged. The band set
   * is read from the artifact (3.15.4) rather than written down a second time here, so the next
   * owner ruling cannot silently make this part test a crossing that does not exist.
   *
   * Every surface is checked at step 3 — `/api/state`, `/api/token` fresh AND cache-hit, the
   * stream, `/api/forecast/:token` — and the `/api/state` assertions go through the SHARED
   * READER (OWNER_RULES 3.20), which also proves the age ADVANCED rather than merely sitting in
   * a served band.
   * ----------------------------------------------------------------------------------- */
  console.log('\nPART H — a forecast is not re-served when the token crosses into another band\n' + '-'.repeat(78));
  await okAsync('GUARD FIRES: a 0-60 s forecast is NOT republished when the token reaches 150 s', async () => {
    const R = require('./statereader');
    const engine = await startScriptedEngine();
    const outcome = await startOutcomeStub();
    const trader = await spawnTrader({
      APTS_SHOW_FORECASTS: '1',
      APTS_V2_MODEL: path.resolve(__dirname, '..', '..', 'engine', 'model', 'v2.2.json')
    });
    try {
      await waitFor(async () => (await api('/api/health')).body.engine.connected);
      const stream = openStream();
      await waitFor(async () => stream.got.some((m) => m.type === 'hello'));
      const T0 = 1_700_000_000, DEPLOY = T0 - 40;

      const bands = R.servedBands((await api('/api/state')).body);
      const artifactBands = JSON.parse(fs.readFileSync(
        path.resolve(__dirname, '..', '..', 'engine', 'model', 'v2.2.json'), 'utf8')).forecast_bands_s;
      assert.deepStrictEqual(bands, artifactBands,
        'this process is not serving the INSTALLED band set, so the crossing under test does not exist');
      // and the three ages this part drives really are three DIFFERENT served bands, or it proves nothing
      const bandAt = (a) => bands.find(([lo, hi]) => a >= lo && a < hi) || null;
      const [B40, B90, B150] = [40, 90, 150].map(bandAt);
      assert.ok(B40 && B90 && B150, `40/90/150 s are not all inside served bands: ${JSON.stringify(bands)}`);
      assert.ok(B40[0] !== B90[0] && B90[0] !== B150[0] && B40[0] !== B150[0],
        `40/90/150 s do not fall in three different bands (${JSON.stringify([B40, B90, B150])}) — no crossing to test`);

      const row = (ts, ageS) => ({ type: 'token', token: TOKEN, sym: 'CROSS', name: 'Crossing',
        status: 'watch', block: 1000, ts, mcap_usd: 50000, holders: 12, age_s: ageS,
        deploy_ts: DEPLOY, dev_share: 0.01, crew_exits: 0, deployer: null, creation_kind: 'curve' });

      engine.send(row(T0, 40));
      engine.send({ type: 'forecast', id: TOKEN + ':1000', token: TOKEN, sym: 'CROSS', block: 1000, ts: T0,
        model_version: 'v2.2-test', runs: 2000, p_target: P, p_timeout: 0.2, p_stop: 0.2508,
        p_raw: P, naive: 0.3642, p_momentum: 0.3,
        points: { scout: 0.1, crew: 0.1, wal: 0.1, flow: -0.0658 },
        evidence: { scout: { line: 'x', src: 'x' }, crew: { line: 'x', src: 'x' },
          wal: { line: 'x', src: 'x' }, flow: { line: 'x', src: 'x' } },
        ref_price_usd: 0.00005, mcap_usd: 50000,
        paths: { dt_s: [0, 300], t_s: [[0, 300]], mult: [[1, 1.2]], outcome: 'O', source: 'history' },
        expected_arrivals: [], outside_training_range: false });
      await sleep(1500);

      // ---- 1. THE PREMISE, read through the shared reader
      const s40 = (await api('/api/state')).body;
      const served40 = R.servedTokens(s40);
      assert.strictEqual(served40.length, 1, 'PREMISE: the token is not serving at 40 s, so nothing is withdrawn below');
      assert.strictEqual(R.probabilityOf(served40[0]), P, 'PREMISE: `p` is not the probability the engine sent');
      const age40 = R.ageNow(s40, served40[0]);
      assert.ok(age40 >= 39 && age40 <= 41, `PREMISE: the reader computes ${age40} s, not ~40`);
      assert.strictEqual(R.bandViolations(s40).length, 0, 'PREMISE: a legitimate 0-60 s serve already reads as a violation');
      assert.strictEqual((await api('/api/forecast/' + TOKEN)).status, 200, 'PREMISE: /api/forecast withheld already');
      const cached = (await api('/api/token/' + TOKEN)).body;   // warm the cache WHILE it is served
      assert.strictEqual(cached.forecast.p_target, P, 'PREMISE: /api/token was not serving it');

      const markVanish = stream.got.length;
      // ---- 2. the clock reaches 90 s: the SECOND band. The engine says nothing about this token,
      // so the only number available is the one produced in 0-60 s, which is not a 60-120 s number.
      engine.send({ type: 'feed', agent: 'sim', token: OTHER, sym: 'OTHER', ts: T0 + 50, block: 1400, text: 'clock' });
      await sleep(1200);
      const s90 = (await api('/api/state')).body;
      const r90 = R.tokens(s90).find((t) => t.token === TOKEN);
      assert.ok(r90, 'the token stopped being listed — that is eviction, not a withholding');
      assert.strictEqual(R.probabilityOf(r90), null,
        `a ${B40[0]}-${B40[1]} s probability was served under the ${B90[0]}-${B90[1]} s band`);
      assert.strictEqual(r90.forecast_withheld, 'stale_for_band', 'the crossing did not give its own reason');
      assert.strictEqual(R.bandViolations(s90).length, 0,
        'the shared reader sees a band violation at 90 s: ' + JSON.stringify(R.bandViolations(s90)));

      // ---- 3. the clock reaches 150 s: a THIRD served band. This is the leak.
      const mark = stream.got.length;
      engine.send({ type: 'feed', agent: 'sim', token: OTHER, sym: 'OTHER', ts: T0 + 110, block: 1500, text: 'clock' });
      await sleep(1500);

      const s150 = (await api('/api/state')).body;
      const r150 = R.tokens(s150).find((t) => t.token === TOKEN);
      assert.ok(r150, 'the token stopped being listed at 150 s');
      const age150 = R.ageNow(s150, r150);
      // THE CRUX (owner's wording): the age must have ADVANCED, or this check proves nothing
      assert.ok(age150 - age40 >= 100,
        `THE AGE DID NOT ADVANCE: ${Math.round(age40)} s -> ${Math.round(age150)} s. A band check on a frozen age always passes.`);
      assert.ok(age150 >= B150[0] && age150 < B150[1],
        `the token is not inside the ${B150[0]}-${B150[1]} s band at ${Math.round(age150)} s, so the re-entry under test did not happen`);

      assert.strictEqual(R.probabilityOf(r150), null,
        `/api/state REPUBLISHED the ${B40[0]}-${B40[1]} s probability under the ${B150[0]}-${B150[1]} s band`);
      assert.strictEqual(r150.forecast_withheld, 'stale_for_band', '/api/state did not say why');
      assert.strictEqual(r150.outside_training_range, false, 'the token IS in a served band — that is not the reason');
      assert.strictEqual(s150.forecasts[TOKEN], undefined, '/api/state still carries the forecast object');
      assert.strictEqual(s150.forecast_history[TOKEN], undefined, '/api/state still carries the chance chart');
      assert.strictEqual(R.bandViolations(s150).length, 0,
        'the shared reader still sees a band violation: ' + JSON.stringify(R.bandViolations(s150)));

      const tvCache = (await api('/api/token/' + TOKEN)).body;
      assert.strictEqual(tvCache.ts, cached.ts, '/api/token rebuilt the body, so the CACHE-HIT path was not exercised');
      assert.strictEqual(tvCache.forecast, null, '/api/token (CACHE HIT) republished it');
      assert.strictEqual(tvCache.forecast_withheld, 'stale_for_band', '/api/token did not say why');

      const paths = await api('/api/forecast/' + TOKEN);
      assert.strictEqual(paths.status, 409, '/api/forecast/:token served the paths — the same number, drawn');
      assert.strictEqual(paths.body.reason, 'stale_for_band');

      const since = stream.got.slice(mark);
      assert.strictEqual(since.filter((m) => m.type === 'forecast' && m.token === TOKEN).length, 0,
        'the stream relayed the stale forecast');
      /* TASK AV — the reason is asserted from the moment the number VANISHED, not from 150 s.
       * Under the contiguous 3.27 set the refusal begins at 90 s and does not change at 150 s, so
       * a stream that repeated itself at 150 s would be saying nothing new; what matters is that
       * the page was told `stale_for_band` when the probability disappeared and was never told
       * anything else afterwards. Both halves are asserted, so this is stricter than the single
       * check it replaces, not looser. */
      const sinceVanish = stream.got.slice(markVanish);
      const reasons = sinceVanish.filter((m) => m.type === 'token' && m.token === TOKEN)
        .map((m) => m.forecast_withheld);
      assert.ok(reasons.includes('stale_for_band'),
        'the stream never told the page why the number vanished: ' + JSON.stringify(reasons));
      assert.deepStrictEqual([...new Set(reasons)], ['stale_for_band'],
        'the stream gave the page some OTHER reason after the number vanished: ' + JSON.stringify(reasons));
      assert.strictEqual(sinceVanish.filter((m) => m.type === 'forecast' && m.token === TOKEN).length, 0,
        'the stream relayed the stale forecast after it should have vanished');
      stream.close();
    } finally {
      trader.kill('SIGTERM');
      await sleep(700);
      try { trader.kill('SIGKILL'); } catch (e) {}
      await engine.close();
      await new Promise((r) => outcome.close(r));
      await sleep(400);
    }
  });

  console.log('\n' + '='.repeat(78));
  if (failures) { console.log(`TASK Y VISIBILITY TEST FAILED — ${failures} of ${checks} checks failed.`); process.exit(1); }
  console.log(`TASK Y VISIBILITY TEST PASSED — ${checks} checks, every one of them a refusal that fired.`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
