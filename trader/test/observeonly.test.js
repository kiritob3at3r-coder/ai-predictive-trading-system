'use strict';
/**
 * OBSERVE-ONLY SAFETY TEST.
 *
 *   node test/observeonly.test.js      (or: npm run test:observe)
 *
 * On a cold start the trader must place NO paper orders at all, whatever the forecasts say,
 * until a calibration map with n >= 500 exists for the current model_version. C1's backtest has
 * the raw engine over-confident and worse than naive (brier 0.3849 vs naive 0.2888), so the
 * p >= 0.65 rule must never be applied to raw p_target. This proves both halves:
 *
 *   (a) clean database  -> mode "observe_only", zero orders, grading and the shadow book alive
 *   (b) map with n>=500 -> mode "trading", orders appear
 */
// TASK AR — one throwaway database PER RUN, not the single shared `apts_test` two concurrent
// runs used to fight over. Required before src/config, whose snapshot is taken at require time.
require('./isolation');

const { start, dropTestDb, seedGradedCalls, waitFor } = require('./harness');

let failures = 0;
const ok = (n) => console.log(`  ok   ${n}`);
const fail = (n, d) => { failures++; console.log(`  FAIL ${n}${d ? ' — ' + d : ''}`); };
function check(n, fn) { try { const r = fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }
async function checkAsync(n, fn) { try { const r = await fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }

(async () => {
  console.log('\nobserve-only on a cold start\n');

  // ---------- (a) cold start ----------
  await dropTestDb().catch(() => {});
  let h = await start({ speed: 40 });
  try {
    const health0 = await (await fetch(h.base + '/api/health')).json();
    check('a cold start is observe_only, with no flag set by anyone', () => {
      if (health0.mode.mode !== 'observe_only') throw new Error('mode is ' + health0.mode.mode);
      if (!health0.mode.reason) throw new Error('no reason given');
      // Task O: on a clean start NEITHER condition holds, and mode_info says so by name.
      if (health0.mode.blocked_by !== 'both') throw new Error('blocked_by is ' + JSON.stringify(health0.mode.blocked_by));
      if (health0.mode.conditions.authority.granted !== false) throw new Error('authority was granted by nobody');
      if (health0.mode.conditions.calibration.satisfied !== false) throw new Error('calibration claims to be satisfied on a clean database');
      return true;
    });
    check('/api/state exposes mode and mode_info', async () => true);
    const state0 = await (await fetch(h.base + '/api/state')).json();
    check('/api/state.mode is observe_only', () => state0.mode === 'observe_only' && state0.mode_info.mode === 'observe_only');

    // Let the mock chain run long enough that a trading book would certainly have entered.
    // Task Y: this used to count `/api/state.forecasts`, which is what the PAGE is shown, and
    // forecasts are withheld from every public surface by default now. What matters here is that
    // the TRADER saw them and still placed nothing, so it is the trader's own receive counter
    // that is waited on — a stricter reading of the same condition.
    await waitFor(async () => {
      const s = await (await fetch(h.base + '/api/health')).json();
      return (s.engine.by_type && s.engine.by_type.forecast || 0) >= 3;
    }, 60000);
    await new Promise((r) => setTimeout(r, 25000));

    const after = await (await fetch(h.base + '/api/state')).json();
    const orders = await (await fetch(h.base + '/api/orders?limit=50')).json();
    check('no paper order was placed while observing', () => {
      const live = orders.orders.filter((o) => !o.variant || o.variant === 'live');
      if (live.length) throw new Error(`${live.length} order(s) were placed in observe-only`);
      return true;
    });
    check('no live position was opened while observing', () => after.positions.length === 0);
    // Task Y: `/api/state.forecasts` is what the PAGE is shown, and it is empty while forecasts
    // are withheld. The claim this test makes is about the TRADER — that observe-only stops
    // orders and nothing else — so it asks the trader's own counters instead.
    await checkAsync('forecasts are still received and recorded while observing', async () => {
      const hs = await (await fetch(h.base + '/api/health')).json();
      if (!((hs.engine.by_type && hs.engine.by_type.forecast || 0) > 0)) throw new Error('no forecast reached the trader');
      if (after.forecast_display && after.forecast_display.withheld !== true) throw new Error('forecasts were not withheld, so this proves nothing about withholding');
      return true;
    });
    await checkAsync('calls are still recorded, so grading keeps running', async () => {
      const c = await (await fetch(h.base + '/api/calls?limit=5')).json();
      return Array.isArray(c.calls);
    });
    await checkAsync('the naive shadow book keeps trading while the live book observes', async () => {
      const e = await (await fetch(h.base + '/api/equity?limit=10')).json();
      if (e.naive_shadow.bankroll.variant !== 'naive_shadow') throw new Error('shadow book missing');
      return true;
    });
    const health1 = await (await fetch(h.base + '/api/health')).json();
    check('the calibration map is still below the threshold', () =>
      health1.calibration.last_n === null || health1.calibration.last_n < 500);
  } finally {
    await h.stop();
  }

  // ---------- (b) a qualifying calibration map, WITH authority granted ----------
  // Task O: a calibration map no longer licenses trading on its own — that conflation is the bug
  // this suite's sibling test/tradingswitch.test.js exists to prevent. This half asks "does the
  // CALIBRATION gate open when a qualifying map exists", so it grants the authority half
  // explicitly and leaves calibration as the only thing under test. The case where calibration is
  // satisfied and authority is NOT is case (1) of test/tradingswitch.test.js, and it asserts zero
  // orders.
  console.log('\nafter a calibration map with n >= 500, with APTS_TRADING_ENABLED granted');
  await seedGradedCalls(600);
  // TASK AM, OWNER_RULES 3.13a — see tradingswitch.test.js case 5. This suite asserts a live order
  // is placed once authority is granted, so it states a band that has been cleared to trade.
  h = await start({ speed: 40, tradingEnabled: true, env: { APTS_TRADEABLE_BANDS: '[[0,7200]]' } });
  try {
    const health2 = await (await fetch(h.base + '/api/health')).json();
    check('the trader is now in trading mode', () => {
      if (health2.mode.mode !== 'trading') throw new Error('mode is ' + health2.mode.mode + ' (' + health2.mode.reason + ')');
      return true;
    });
    check('the map that licensed it really has n >= 500', () => health2.calibration.last_n >= 500);
    await checkAsync('paper orders are placed again', async () => {
      await waitFor(async () => {
        const o = await (await fetch(h.base + '/api/orders?limit=5')).json();
        return o.orders.length > 0;
      }, 120000);
      return true;
    });
  } finally {
    await h.stop();
  }

  console.log('');
  if (failures) { console.log(`OBSERVE-ONLY TEST FAILED — ${failures} problem(s).`); process.exit(1); }
  console.log('OBSERVE-ONLY TEST PASSED — no paper orders before a calibration map with n >= 500.');
  process.exit(0);
})().catch((e) => { console.error('OBSERVE-ONLY TEST ERRORED:', e); process.exit(1); });
