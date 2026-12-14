#!/usr/bin/env node
'use strict';
/**
 * THE SHARED READER IS ITSELF TESTED.  OWNER_RULES 3.20.
 *
 *   node test/statereader.test.js
 *
 * The rule exists because a measurement tool read `t.forecast.p_target` — a key `/api/state` does
 * not have — and reported "0 probabilities served" as a system failure while the system was
 * working. So the thing this file has to prove is not that the reader can count; it is that the
 * reader **cannot silently return zero**, and that it can tell the difference between "nothing is
 * served" and "I looked in the wrong place".
 *
 * REPORTING_RULES 7: every check below makes the reader REFUSE something.
 */
const R = require('./statereader');

let failures = 0, checks = 0;
const ok = (cond, name, detail) => {
  checks++;
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};
const throws = (fn, needle) => {
  try { fn(); return false; } catch (e) { return e instanceof R.StateReadError && String(e.message).includes(needle); }
};

const TOK = (over) => Object.assign({
  token: '0x' + 'a1'.repeat(20), sym: 'AAA', status: 'watch', block: 100,
  ts: 1000, age_s: 30, deploy_ts: 970, p: 0.42
}, over || {});

/** A snapshot in the shape `/api/state` really answers with. */
const STATE = (over) => Object.assign({
  v: 1, ts: 1000.5, chain_ts: 1000, tokens: [TOK()],
  forecasts: { [TOK().token]: { token: TOK().token, ts: 1000, block: 100, p_target: 0.30 } },
  forecast_display: { withheld: false, served_age_bands_s: [[0, 60], [120, 300], [1800, 7200]] }
}, over || {});

console.log('statereader (OWNER_RULES 3.20) — task AM');

console.log('  --- 1. it reads the CONTRACT field names ---');
{
  const s = STATE();
  ok(R.probabilityOf(s.tokens[0]) === 0.42, '`p` on /api/state.tokens[] is the probability (CONTRACT §3)');
  ok(R.servedTokens(s).length === 1, 'one token is serving');
  ok(R.withheld(s) === false && R.servedBands(s).length === 3, 'the switch and the served band set are read from forecast_display');
  ok(R.chainNow(s) === 1000, 'chain now is `chain_ts` — the clock the DECISIONS were made on, NOT `state.ts` (the wall clock)',
    `chainNow ${R.chainNow(s)} vs state.ts ${s.ts}`);
  ok(R.chainNowSource(s) === 'chain_ts', 'and the reader says which clock it used');
  ok(R.chainNowSource({ tokens: [TOK()] }).startsWith('inferred'),
    'GUARD FIRES: with no `chain_ts` it falls back and SAYS SO — a frozen clock must never pass as the real one',
    R.chainNowSource({ tokens: [TOK()] }));
  ok(R.deployTsOf(s.tokens[0]) === 970, 'the deploy second is READ from `deploy_ts`');
  ok(R.ageNow(s, s.tokens[0]) === 30, 'and the age now follows from it');
}

console.log('  --- 2. GUARD FIRES: a row without `p` is an ERROR, never a quiet zero ---');
{
  // exactly the lead's mistake, in the data: the probability is somewhere else, under another name
  const wrong = STATE({ tokens: [{ token: TOK().token, sym: 'AAA', ts: 1000, age_s: 30,
    forecast: { p_target: 0.30 } }] });
  ok(throws(() => R.servedTokens(wrong), 'no `p`'),
    'GUARD FIRES: a row carrying `forecast.p_target` instead of `p` THROWS');
  ok(throws(() => R.servedTokens(wrong), 'DIFFERENT field'),
    'and the message NAMES the field it found, so the mistake is legible');
  let naive = -1;
  try { naive = wrong.tokens.filter((t) => t.forecast && t.forecast.p_target != null).length; } catch (e) {}
  ok(naive === 1,
    'MUTATION: the WRONG reader finds this row happily — so §1 is not a coincidence of the fixture', String(naive));
  let naiveOnRight = -1;
  try { naiveOnRight = STATE().tokens.filter((t) => t.forecast && t.forecast.p_target != null).length; } catch (e) {}
  ok(naiveOnRight === 0,
    'MUTATION: and on the REAL shape the wrong reader returns 0 — "0 probabilities served", confidently and falsely',
    String(naiveOnRight));
}

console.log('  --- 3. GUARD FIRES: a missing section is an error, not an empty answer ---');
{
  ok(throws(() => R.tokens({ v: 1 }), 'no `tokens` array'), 'GUARD FIRES: no `tokens` key');
  ok(throws(() => R.forecastDisplay({ tokens: [] }), 'no `forecast_display`'), 'GUARD FIRES: no `forecast_display`');
  ok(throws(() => R.withheld({ tokens: [], forecast_display: {} }), 'withheld is not a boolean'),
    'GUARD FIRES: `withheld` absent is not `false`');
  ok(throws(() => R.servedBands({ tokens: [], forecast_display: { withheld: false } }), 'served_age_bands_s'),
    'GUARD FIRES: no served band set is not "all bands"');
  ok(throws(() => R.chainNow({ tokens: [{ token: 'x' }] }), 'no chain clock'),
    'GUARD FIRES: no readable chain second');
  ok(throws(() => R.probabilityOf(TOK({ p: 'lots' })), 'neither null nor a finite number'),
    'GUARD FIRES: a non-numeric `p`');
  ok(R.probabilityOf(TOK({ p: null })) === null, 'and an explicit null `p` is a legitimate "not served"');
}

console.log('  --- 4. the three kinds of band violation, each made to fire ---');
{
  ok(R.bandViolations(STATE()).length === 0, 'a healthy snapshot has none');

  // (a) the token's age NOW is in no served band: 90 s, inside the 60–120 hole.
  // `chain_ts` is the clock every age is measured against, so each fixture states its own.
  const a = STATE({ chain_ts: 1060, tokens: [TOK({ ts: 1060, age_s: 90, deploy_ts: 970 })],
    forecasts: { [TOK().token]: { ts: 1060 } } });
  const va = R.bandViolations(a);
  ok(va.length === 1 && va[0].kinds.includes('serve_age_out_of_band'),
    'GUARD FIRES: serve_age_out_of_band — a probability served at 90 s', JSON.stringify(va[0]));

  // (b) in a served band NOW, but the forecast was produced for another one: made at 105 s,
  //     served at 130 s. This is the live defect, 131 of 153 leaks measured on a shadow.
  const b = STATE({ chain_ts: 1100, tokens: [TOK({ ts: 1100, age_s: 130, deploy_ts: 970 })],
    forecasts: { [TOK().token]: { ts: 1075 } } });
  const vb = R.bandViolations(b);
  ok(vb.length === 1 && vb[0].kinds.includes('produced_band_differs'),
    'GUARD FIRES: produced_band_differs — made in 60-120s, served in 120-300s', JSON.stringify(vb[0]));

  // (c) the age the PAGE SHOWS is out of band, which is what a reader of the page sees
  const c = STATE({ chain_ts: 1000, tokens: [TOK({ ts: 1000, age_s: 95, deploy_ts: 870 })],
    forecasts: { [TOK().token]: { ts: 1000 } } });
  const vc = R.bandViolations(c);
  ok(vc.length === 1 && vc[0].kinds.includes('display_age_out_of_band'),
    'GUARD FIRES: display_age_out_of_band — the row shows 95 s beside a probability', JSON.stringify(vc[0]));
}

console.log('  --- 5. THE CRUX: a FROZEN age must FAIL, not pass ---');
{
  /* The owner's wording: "the test must FAIL WHEN THE AGE IS STALE, not pass because the age
   * never moved". A band check alone cannot see this — a frozen age sits inside a served band for
   * ever and every band assertion passes. So the reader compares the age's movement against the
   * WALL CLOCK, and that is what `scan()` reports as `stalled_tokens`. Proved here on a stub
   * server so it is the real code path and not a hand-built object. */
  const http = require('http');
  const mk = (freeze) => {
    const t0 = Math.floor(Date.now() / 1000);
    return http.createServer((req, res) => {
      const moved = Math.floor(Date.now() / 1000) - t0;
      const chain = t0 + moved;
      const body = {
        v: 1, ts: Date.now() / 1000, chain_ts: chain,
        // FROZEN: deploy_ts marches forward with the clock, so the age never advances.
        tokens: [TOK({ ts: chain, age_s: 30, deploy_ts: freeze ? chain - 30 : t0 - 30, p: 0.42 })],
        forecasts: { [TOK().token]: { ts: chain } },
        forecast_display: { withheld: false, served_age_bands_s: [[0, 60], [120, 300], [1800, 7200]] }
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  };
  return (async () => {
    for (const [freeze, label] of [[true, 'FROZEN'], [false, 'advancing']]) {
      const srv = mk(freeze);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${srv.address().port}/api/state`;
      const r = await R.scan(url, 12, { everyMs: 500, minGapS: 8 });
      await new Promise((r2) => srv.close(r2));
      if (freeze) {
        ok(r.verdict === 'FAIL', 'a frozen age is a FAILED protocol run, by verdict', r.verdict_why);
        ok(r.violations.length === 0,
          'a FROZEN age produces ZERO band violations — which is exactly why a band check alone is not enough',
          `violations ${r.violations.length}`);
        ok(r.stalled_tokens.length === 1,
          'GUARD FIRES: and the reader FAILS it on the age not advancing',
          JSON.stringify(r.stalled_tokens[0]));
      } else {
        ok(r.stalled_tokens.length === 0 && r.violations.length === 0,
          'a token whose age really is advancing passes both checks',
          `watched ${r.tokens_watched}, samples ${r.samples}`);
        ok(r.verdict === 'PASS', 'and the verdict is PASS, because there WAS something to violate', r.verdict_why);
      }
    }
    /* THE READER'S OWN VERSION OF THE SAME FAULT, which is how it was found: before `chain_ts`
     * the clock was inferred from the newest `tokens[].ts`, so a listed token that simply stopped
     * trading froze the CLOCK and every age with it. This proves the fallback is detectable. */
    {
      const t0 = Math.floor(Date.now() / 1000);
      const srv = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ v: 1, ts: Date.now() / 1000,          // NO chain_ts
          tokens: [TOK({ ts: t0, age_s: 30, deploy_ts: t0 - 30, p: 0.42 })],   // and ts never moves
          forecasts: { [TOK().token]: { ts: t0 } },
          forecast_display: { withheld: false, served_age_bands_s: [[0, 60], [120, 300], [1800, 7200]] } }));
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const r = await R.scan(`http://127.0.0.1:${srv.address().port}/api/state`, 12, { everyMs: 500, minGapS: 8 });
      await new Promise((r2) => srv.close(r2));
      ok(r.clock.startsWith('inferred'),
        'GUARD FIRES: a server that states no `chain_ts` is reported as measured on the WEAK clock', r.clock);
      ok(r.stalled_tokens.length === 1,
        'and the stall is still caught, because the age is compared to the WALL clock and not to itself',
        JSON.stringify(r.stalled_tokens[0]));
    }
    /* GUARD FIRES: A RUN THAT SAW NOTHING IS NOT A PASS.
     * Observed for real against a re-withheld production surface: 0 served rows, 0 violations,
     * and the scan printed PASS — a confident conclusion from no evidence, which is 3.20's
     * failure one layer up. Both empty shapes are made to happen here. */
    for (const [body, label] of [
      [{ v: 1, chain_ts: 1000, tokens: [TOK({ p: null })], forecasts: {},
         forecast_display: { withheld: true, served_age_bands_s: [[0, 60]] } }, 'the withhold is ON'],
      [{ v: 1, chain_ts: 1000, tokens: [TOK({ p: null })], forecasts: {},
         forecast_display: { withheld: false, served_age_bands_s: [[0, 60]] } }, 'nothing is serving'],
    ]) {
      const srv = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const r = await R.scan(`http://127.0.0.1:${srv.address().port}/api/state`, 4, { everyMs: 500, minGapS: 2 });
      await new Promise((r2) => srv.close(r2));
      ok(r.verdict === 'INCONCLUSIVE' && r.violations.length === 0,
        `GUARD FIRES: ${label} -> INCONCLUSIVE, never PASS`, r.verdict_why);
    }

    console.log('');
    if (failures) { console.log(`STATE READER TEST FAILED — ${failures} of ${checks} checks failed.`); process.exit(1); }
    console.log(`STATE READER TEST PASSED — ${checks} checks; the reader refuses rather than returning a quiet zero, and a frozen age fails.`);
    process.exit(0);
  })();
}
