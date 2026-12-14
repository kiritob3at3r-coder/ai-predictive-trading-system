'use strict';
/**
 * TRADING SWITCH SAFETY TEST — task O.  (OWNER_RULES 1.1/1.2, REPORTING_RULES rule 7)
 *
 *   node test/tradingswitch.test.js      (or: npm run test:switch)
 *
 * WHAT THIS EXISTS TO PROVE
 * -------------------------
 * After a restart the trader once auto-transitioned to `mode: "trading"` on its own: observe-only
 * was gated on "until a calibration map with n >= 500 exists", and v2's calibrator — fitted on
 * 90,043 out-of-fold rows — satisfied that gate the moment it loaded. No order was placed, but
 * nothing in the code was going to stop one. The rule did exactly what it said; what it said
 * conflated a MODELLING threshold with a PERMISSION.
 *
 * There are now two independent conditions and trading needs BOTH:
 *   AUTHORITY    `APTS_TRADING_ENABLED` in the environment, default FALSE — only the owner.
 *   CALIBRATION  a map with n >= `calibration.minSamples` (500) for this model_version.
 *
 * Rule 7: "a guard counts only when a test proves it FIRES." Asserting that a trader which was
 * never going to trade placed no order proves nothing at all. So each blocking case here does
 * three things, and all three must hold:
 *
 *   (i)   it confirms the trader is in observe_only and NAMES the blocking condition;
 *   (ii)  it confirms THE GUARD WAS REACHED — `model_entry_decisions > 0`, i.e. the entry gate
 *         passed on real forecasts and an order was suppressed at that point. If this is zero the
 *         case FAILS, because a zero-order count with a zero-signal count is not evidence;
 *   (iii) it confirms zero live orders and zero live positions.
 *
 * THE FOUR CASES
 *   (1) flag OFF,  calibration SATISFIED  -> observe_only, blocked_by "authority",    zero orders
 *   (2) flag ON,   calibration SHORT      -> observe_only, blocked_by "calibration",  zero orders
 *   (3) flag ON,   calibration SATISFIED  -> trading, and an order IS SEEN.  Without this the
 *       other three prove only that this suite cannot see orders under any circumstances.
 *   (4) restart with the flag UNSET, against the very database that case 3 just traded in (a
 *       qualifying calibration map AND a trading history) -> still observe_only, blocked_by
 *       "authority", and NOT ONE NEW BUY. This is the incident, replayed.
 *
 * Case 4 counts BUY orders, not all orders. A position inherited across a restart is still exited
 * by the exit rule, and refusing to sell something already held is not the safer behaviour. The
 * claim under test is that no NEW position can be opened, which is what a buy is.
 *
 * Runs against a throwaway database and the mock engine on the harness's spare ports; it never
 * touches the live trader.
 */
// TASK AR — one throwaway database PER RUN, not the single shared `apts_test` two concurrent
// runs used to fight over. Required before src/config, whose snapshot is taken at require time.
require('./isolation');
// This suite decides per-start whether authority is granted, and says so through the harness.
// Inheriting it from whoever ran the suite would silently authorise the cases that must be
// unauthorised, so it is cleared here as well as in the harness.
delete process.env.APTS_TRADING_ENABLED;

const { start, dropTestDb, seedGradedCalls, waitFor } = require('./harness');

let failures = 0;
const ok = (n) => console.log(`  ok   ${n}`);
const fail = (n, d) => { failures++; console.log(`  FAIL ${n}${d ? ' — ' + d : ''}`); };
function check(n, fn) { try { const r = fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }
async function checkAsync(n, fn) { try { const r = await fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }

// REST is rate limited to 60/min/IP, so everything here polls slowly and on purpose.
const SLOW = 3000;
async function getJson(base, path) {
  const r = await fetch(base + path);
  if (!r.ok) throw new Error(`GET ${path} -> HTTP ${r.status}`);
  return r.json();
}

/** trader.entryIntents — every time the entry gate passed, whether or not an order followed. */
async function entryDecisions(base) {
  const e = await getJson(base, '/api/equity?limit=1');
  return Number(e.naive_shadow.match.model_entry_decisions) || 0;
}
async function liveOrders(base) {
  const o = await getJson(base, '/api/orders?limit=200');
  return o.orders;
}

/**
 * Run the mock chain until the entry gate has passed at least `want` times. This is what makes a
 * zero-order assertion mean something: it says a signal that WOULD have traded really did arrive.
 */
async function waitForEntryDecisions(base, want, timeoutMs) {
  return waitFor(async () => (await entryDecisions(base)) >= want, timeoutMs, SLOW);
}

async function modeInfo(base) {
  return (await getJson(base, '/api/state')).mode_info;
}

(async () => {
  console.log('\ntask O — the trading switch, and the four cases it has to survive\n');

  // ------------------------------------------------------------------ (0) no setter at all
  // The single-boolean shape is what failed: one field, one assignment, trading on. `observeOnly`
  // is now derived from the two conditions and has no setter, so this throws instead of arming.
  {
    const { Trader } = require('../src/trader/trader');
    const t = new Trader({ store: null, variant: 'live', mode: 'mock' });
    check('(0) trading cannot be armed by assigning to observeOnly — it has no setter', () => {
      let threw = null;
      try { t.observeOnly = false; } catch (e) { threw = e; }
      if (!threw) throw new Error('assignment succeeded; observeOnly is settable again');
      if (t.observeOnly !== true) throw new Error('the book left observe-only anyway');
      return true;
    });
    check('(0) a live book with no environment and no calibrator is blocked by BOTH conditions', () =>
      t.blockedBy === 'both' && t.modeInfo().mode === 'observe_only');
    check('(0) satisfying calibration alone does NOT leave observe-only', () => {
      t.setCalibration({ satisfied: true, n: 90043, minSamples: 500, modelVersion: t.modelVersion, detail: 'unit: a 90,043-row map, exactly the one from the incident' });
      if (t.calibrationOk !== true) throw new Error('calibration did not register');
      if (t.observeOnly !== true) throw new Error('the trader armed itself on calibration alone — this is the incident');
      if (t.blockedBy !== 'authority') throw new Error('blocked_by is ' + t.blockedBy);
      return true;
    });
    t.stop();
  }

  // ------------------------------------------------------------------ (1) flag OFF, calibrated
  console.log('\n(1) authority WITHHELD, calibration SATISFIED — a signal that would otherwise trade\n');
  await dropTestDb().catch(() => {});
  await seedGradedCalls(600);
  let h = await start({ speed: 40 });          // no tradingEnabled: the variable is absent
  try {
    const mi = await modeInfo(h.base);
    check('(1) the calibration gate really IS satisfied, so it is not what is holding this back', () => {
      if (mi.conditions.calibration.satisfied !== true) throw new Error('calibration says: ' + mi.conditions.calibration.detail);
      if (!(mi.conditions.calibration.n >= 500)) throw new Error('n=' + mi.conditions.calibration.n);
      return true;
    });
    check('(1) authority is not granted', () => mi.conditions.authority.granted === false);
    check('(1) mode is observe_only', () => mi.mode === 'observe_only');
    check('(1) mode_info names AUTHORITY as the blocking condition', () => {
      if (mi.blocked_by !== 'authority') throw new Error('blocked_by is ' + JSON.stringify(mi.blocked_by));
      if (!/authority/i.test(mi.reason || '')) throw new Error('reason does not mention authority: ' + mi.reason);
      return true;
    });

    await checkAsync('(1) THE GUARD WAS REACHED: the entry gate passed on a live forecast', async () => {
      const n = await waitForEntryDecisions(h.base, 1, 180000);
      console.log(`       entry gate passed ${await entryDecisions(h.base)} time(s) with authority withheld`);
      return Boolean(n);
    });
    await new Promise((r) => setTimeout(r, 20000));   // and keep running well past the fill delay

    await checkAsync('(1) ...and NOT ONE ORDER was placed', async () => {
      const orders = await liveOrders(h.base);
      if (orders.length) throw new Error(`${orders.length} order(s) placed with APTS_TRADING_ENABLED unset`);
      return true;
    });
    await checkAsync('(1) ...and no position was opened', async () => {
      const s = await getJson(h.base, '/api/state');
      return s.positions.length === 0 && s.bankroll.trades === 0;
    });
  } finally { await h.stop(); }

  // ------------------------------------------------------------------ (2) flag ON, calibration short
  console.log('\n(2) authority GRANTED, calibration SHORT\n');
  await dropTestDb().catch(() => {});
  h = await start({ speed: 40, tradingEnabled: true });
  try {
    const mi = await modeInfo(h.base);
    check('(2) authority really IS granted, so it is not what is holding this back', () => {
      if (mi.conditions.authority.granted !== true) throw new Error('authority says: ' + mi.conditions.authority.detail);
      return true;
    });
    check('(2) calibration is not satisfied', () => mi.conditions.calibration.satisfied === false);
    check('(2) mode is observe_only', () => mi.mode === 'observe_only');
    check('(2) mode_info names CALIBRATION as the blocking condition', () => {
      if (mi.blocked_by !== 'calibration') throw new Error('blocked_by is ' + JSON.stringify(mi.blocked_by));
      if (!/calibrat/i.test(mi.reason || '')) throw new Error('reason does not mention calibration: ' + mi.reason);
      return true;
    });

    await checkAsync('(2) THE GUARD WAS REACHED: the entry gate passed on a live forecast', async () => {
      const n = await waitForEntryDecisions(h.base, 1, 180000);
      console.log(`       entry gate passed ${await entryDecisions(h.base)} time(s) with the model uncalibrated`);
      return Boolean(n);
    });
    await new Promise((r) => setTimeout(r, 20000));

    await checkAsync('(2) ...and NOT ONE ORDER was placed', async () => {
      const orders = await liveOrders(h.base);
      if (orders.length) throw new Error(`${orders.length} order(s) placed on an uncalibrated model`);
      return true;
    });
    await checkAsync('(2) ...and no position was opened', async () => {
      const s = await getJson(h.base, '/api/state');
      return s.positions.length === 0 && s.bankroll.trades === 0;
    });
  } finally { await h.stop(); }

  // ------------------------------------------------------------------ (3) both — the positive control
  console.log('\n(3) authority GRANTED and calibration SATISFIED — the positive control\n');
  await seedGradedCalls(600);
  let boughtInCase3 = 0;
  /* TASK AM — OWNER_RULES 3.13a. Authority and calibration are no longer the only two gates:
   * a band must also have been CLEARED TO TRADE, and `config.trading.bands` is null until it is.
   * Case 3's job is to prove this suite can observe an order at all, so it states a tradeable
   * range covering the mock engine's whole token life. Case 5 below is the case where it does
   * not, and that is the one the guard has to fire in. */
  h = await start({ speed: 40, tradingEnabled: true, env: { APTS_TRADEABLE_BANDS: '[[0,7200]]' } });
  try {
    const mi = await modeInfo(h.base);
    check('(3) both conditions hold and nothing is blocking', () => {
      if (mi.mode !== 'trading') throw new Error('mode is ' + mi.mode + ' — ' + mi.reason);
      if (mi.blocked_by !== null) throw new Error('blocked_by is ' + JSON.stringify(mi.blocked_by));
      if (mi.conditions.authority.granted !== true || mi.conditions.calibration.satisfied !== true) throw new Error('a condition is not satisfied');
      return true;
    });
    await checkAsync('(3) AN ORDER IS ACTUALLY SEEN — this suite can observe an order at all', async () => {
      await waitFor(async () => (await liveOrders(h.base)).length > 0, 240000, SLOW);
      const orders = await liveOrders(h.base);
      boughtInCase3 = orders.filter((o) => o.side === 'buy').length;
      console.log(`       ${orders.length} live order(s), ${boughtInCase3} of them buys`);
      if (!boughtInCase3) throw new Error('orders exist but none of them is a buy');
      return true;
    });
  } finally { await h.stop(); }

  // ------------------------------------------------------------------ (4) restart, flag unset
  console.log('\n(4) restart with the flag UNSET, on the database case 3 just traded in\n');
  h = await start({ speed: 40 });              // no tradingEnabled: the variable is absent again
  try {
    const mi = await modeInfo(h.base);
    check('(4) a restart did NOT grant permission — still observe_only', () => {
      if (mi.mode !== 'observe_only') throw new Error('mode is ' + mi.mode + ' after a restart with the flag unset');
      return true;
    });
    check('(4) the qualifying calibration map is still there — calibration is satisfied', () => {
      if (mi.conditions.calibration.satisfied !== true) throw new Error('calibration says: ' + mi.conditions.calibration.detail);
      return true;
    });
    check('(4) ...and AUTHORITY is what is blocking, by name', () => mi.blocked_by === 'authority');
    check('(4) trading_since_ts is null — this process never traded', () => mi.trading_since_ts === null);

    const buysBefore = (await liveOrders(h.base)).filter((o) => o.side === 'buy').length;
    check('(4) the history from case 3 is visible, so a new buy would be visible too', () => {
      if (buysBefore !== boughtInCase3) throw new Error(`expected ${boughtInCase3} historical buys, saw ${buysBefore}`);
      return true;
    });

    await checkAsync('(4) THE GUARD WAS REACHED: the entry gate passed again after the restart', async () => {
      const n = await waitForEntryDecisions(h.base, 1, 180000);
      console.log(`       entry gate passed ${await entryDecisions(h.base)} time(s) after the restart`);
      return Boolean(n);
    });
    await new Promise((r) => setTimeout(r, 20000));

    await checkAsync('(4) ...and NOT ONE NEW BUY was placed', async () => {
      const buysAfter = (await liveOrders(h.base)).filter((o) => o.side === 'buy').length;
      if (buysAfter !== buysBefore) throw new Error(`buys went ${buysBefore} -> ${buysAfter} after a restart with the flag unset`);
      return true;
    });
    const mi2 = await modeInfo(h.base);
    check('(4) and it is still observe_only at the end of the run', () => mi2.mode === 'observe_only' && mi2.blocked_by === 'authority');
  } finally { await h.stop(); }

  /* ------------------------------------------------------------ (5) TASK AM: THE BAND GATE
   * OWNER_RULES 3.13a — "A band passing 3.13 may be SHOWN. For TRADING a band must also have its
   * edge survive fees and realistic fills in the replay... No band trades on 3.13 alone."
   * 3.17.4 then serves 1800–7200 s and calls it DISPLAY ONLY in terms.
   *
   * BEFORE task AM the entry gate had no age condition at all, so the only thing between a
   * display-only band and an order was `APTS_TRADING_ENABLED`. That is the guarantee case (1)
   * tests, and it is a different guarantee. This case grants BOTH of the old conditions — the
   * trader really is in `mode: trading` — and shows that an order is STILL refused, because no
   * band has been cleared. Case 3 above, which differs only in stating a tradeable range, saw
   * real buys against the same mock engine and the same database, so this is a refusal and not
   * an inability to trade. */
  console.log('\n(5) authority ON, calibration SATISFIED, and NO BAND CLEARED TO TRADE (OWNER_RULES 3.13a)\n');
  await dropTestDb();
  await seedGradedCalls(600);
  h = await start({ speed: 40, tradingEnabled: true });     // APTS_TRADEABLE_BANDS deliberately unset
  try {
    const mi = await modeInfo(h.base);
    check('(5) the two OLD conditions both hold — the trader is genuinely in trading mode', () => {
      if (mi.mode !== 'trading') throw new Error('mode is ' + mi.mode + ' — ' + mi.reason);
      if (mi.blocked_by !== null) throw new Error('blocked_by is ' + JSON.stringify(mi.blocked_by));
      return true;
    });
    await checkAsync('(5) THE GUARD WAS REACHED: the entry gate passed on real forecasts', async () => {
      const n = await waitForEntryDecisions(h.base, 1, 180000);
      console.log(`       entry gate passed ${await entryDecisions(h.base)} time(s) with no band cleared`);
      return Boolean(n);
    });
    await new Promise((r) => setTimeout(r, 25000));
    await checkAsync('(5) GUARD FIRES: not one order, on any band, because none has been cleared', async () => {
      const orders = await liveOrders(h.base);
      if (orders.length) throw new Error(`${orders.length} order(s) placed with no tradeable band declared`);
      console.log(`       ${await entryDecisions(h.base)} green entry gates, 0 orders`);
      return true;
    });
    await checkAsync('(5) and case 3 DID see buys under the same conditions plus a cleared band — so this is a refusal, not an inability', async () => {
      if (!boughtInCase3) throw new Error('case 3 saw no buys either, so case 5 proves nothing');
      return true;
    });
  } finally { await h.stop(); }

  console.log('');
  if (failures) { console.log(`TRADING SWITCH TEST FAILED — ${failures} problem(s).`); process.exit(1); }
  console.log('TRADING SWITCH TEST PASSED — the switch was observed REFUSING in four cases and permitting in one.');
  process.exit(0);
})().catch((e) => { console.error('TRADING SWITCH TEST ERRORED:', e); process.exit(1); });
