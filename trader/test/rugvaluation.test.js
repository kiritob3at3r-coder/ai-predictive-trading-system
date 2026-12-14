'use strict';
/**
 * TASK AW / OWNER_RULES 3.29 + 3.30a defect 3 — A RUG EXIT IS VALUED, AND VALUED THE WAY THE
 * REPLAY VALUES IT.
 *
 * REPORTING_RULES 7: every case below makes the rule FIRE and asserts on what it did.
 *
 *   1. A rug books a TOTAL LOSS: proceeds 0, P&L = -(size + entry fee), bankroll moved.
 *   2. The number is IDENTICAL to task N's replay. `analysis/n2/replay3.mjs` is the reference:
 *          if (ruggedInHold) proceeds = 0;                        (lines 158-160)
 *          pnl_usd: proceeds - SIZE - entryFee                    (line 177)
 *      The expected value here is computed with that same expression, in this file, so the two
 *      books cannot drift apart without this test failing.
 *   3. It fires EVEN WHEN THE FEE CANNOT BE READ. This is the case that matters: a rugged token
 *      is the likeliest kind of unpriceable one, and routing it through `computeFill` is exactly
 *      how a rug used to become an "unknown". A rug that cannot be valued is a LOSS.
 *   4. It is NOT the book's last market cap. The defect being fixed valued a rug at `lastMcap`,
 *      so this test sets a large last market cap and asserts the loss ignores it.
 *   5. THE OTHER UNPRICED EXITS STAY SEPARATE (3.28a): a timeout on the same unreadable fee is
 *      still recorded unpriced, with pnl null and the bankroll untouched, and the two counters
 *      are never added together.
 */
const assert = require('assert');
const { LOCKED } = require('../src/trader/rules');

let failures = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn).then(
    () => console.log('  PASS  ' + name),
    (e) => { failures++; console.log('  FAIL  ' + name + '\n        ' + (e && e.stack)); });
}
function once(em, ev, ms) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('timed out waiting for ' + ev)), ms || 20000);
    em.once(ev, (x) => { clearTimeout(t); res(x); });
  });
}

/** The replay's own arithmetic, transcribed from analysis/n2/replay3.mjs. */
function replayRugPnl(sizeUsd, entryFeeUsd) {
  const proceeds = 0;                       // replay3.mjs:158-160  if (ruggedInHold) proceeds = 0
  return proceeds - sizeUsd - entryFeeUsd;  // replay3.mjs:177      pnl_usd: proceeds - SIZE - entryFee
}

(async () => {
  const { Trader } = require('../src/trader/trader');
  const { Markets } = require('../src/trader/market');

  const SIZE = LOCKED.size_usd;
  const FEE = 0.02050;                       // the measured rate of curve fee class 100

  // ------------------------------------------------------------------ 1, 2 and 4
  await ok('a rug books a TOTAL LOSS equal to the replay\'s, not the book\'s last market cap', async () => {
    const token = '0x' + '1'.repeat(40);
    const tr = new Trader({ markets: new Markets(), variant: 'live' });
    const errs = []; tr.on('error', (e) => errs.push(e));
    const notes = []; tr.on('trader_note', (d) => notes.push(d.text));
    // A LARGE last market cap and a position up 3x: the defect valued the rug at exactly this,
    // which would have booked a PROFIT on a token whose liquidity has left.
    const book = tr.markets.book(token);
    book.mcapUsd = 90000; book.supply = 1e9; book.block = 20;
    tr.tokens.set(token, { token, sym: 'RUG', status: 'watch' });
    tr.positions.set(token, { token, sym: 'RUG', entry_ts: 1, entry_mcap_usd: 30000, entry_price_usd: 3e-5,
      entry_block: 10, mult: 3, hi: 3, lo: 1, said: 0.7, status: 'open' });
    tr.orders.unshift({ token, side: 'buy', result: null, fee_usd: SIZE * FEE, fee_bps_millionths: 20500 });
    const equityBefore = tr.bankroll.equity;

    const sold = once(tr, 'order', 20000);
    tr.onToken({ type: 'token', v: 1, token, sym: 'RUG', status: 'dropped', ts: 100,
      fate: { state: 'rugged', block: 5, tx: '0xbeef' } });
    const sell = await sold;

    const expected = Number(replayRugPnl(SIZE, SIZE * FEE).toFixed(4));
    const whatTheDefectWouldHaveBooked = Number((SIZE * 3 - SIZE - SIZE * FEE).toFixed(4));

    assert.strictEqual(sell.result, 'fate_rugged');
    assert.strictEqual(sell.priced, true, 'a rug is VALUED (3.29), not left unpriced');
    assert.strictEqual(sell.exit_valuation, 'rug_total_loss');
    assert.strictEqual(sell.fill_usd, 0, 'the pool returns nothing at the fill block');
    assert.strictEqual(sell.proceeds_usd, 0);
    assert.strictEqual(sell.pnl_usd, expected,
      `P&L ${sell.pnl_usd} is not the replay's ${expected}`);
    assert.notStrictEqual(sell.pnl_usd, whatTheDefectWouldHaveBooked);
    assert.ok(whatTheDefectWouldHaveBooked > 0,
      'the control is only meaningful because the old rule would have booked a PROFIT here');
    assert.strictEqual(tr.bankroll.trades, 1, 'a valued exit is a trade');
    assert.strictEqual(tr.bankroll.equity, Number((equityBefore + expected).toFixed(6)),
      'and the bankroll takes the loss — the money is gone');
    assert.strictEqual(tr.rugTotalLosses, 1);
    assert.strictEqual(tr.unpricedExits || 0, 0);
    assert.strictEqual(errs.length, 0);
    assert.ok(notes.some((x) => /TOTAL LOSS/.test(x) && /3\.29/.test(x)), 'and the reader is told');
    console.log(`        last mcap $90,000, position up 3x -> the OLD rule books +$${whatTheDefectWouldHaveBooked.toFixed(4)};`);
    console.log(`        3.29 books $${sell.pnl_usd.toFixed(4)} = 0 - $${SIZE.toFixed(2)} - $${(SIZE * FEE).toFixed(4)}, identical to replay3.mjs`);
    tr.stop();
  });

  // ------------------------------------------------------------------ 3: the firing case
  await ok('it fires even when the fee CANNOT be read — a rug that cannot be priced is a LOSS, not an unknown', async () => {
    const standin = process.env.APTS_TEST_FEE_STANDIN;
    delete process.env.APTS_TEST_FEE_STANDIN;            // production's own configuration
    try {
      const token = '0x' + '2'.repeat(40);               // exists in no indexer at all
      const tr = new Trader({ markets: new Markets(), variant: 'live' });
      const errs = []; tr.on('error', (e) => errs.push(e));
      const book = tr.markets.book(token);
      book.mcapUsd = 1000; book.block = 20;
      tr.tokens.set(token, { token, sym: 'NOFEE', status: 'watch' });
      tr.positions.set(token, { token, sym: 'NOFEE', entry_ts: 1, entry_mcap_usd: 1000, entry_block: 10,
        mult: 1, hi: 1, lo: 1, said: 0.3, status: 'open' });
      tr.orders.unshift({ token, side: 'buy', result: null, fee_usd: SIZE * FEE, fee_bps_millionths: 20500 });
      const equityBefore = tr.bankroll.equity;
      const sold = once(tr, 'order', 20000);
      tr.onToken({ type: 'token', v: 1, token, sym: 'NOFEE', status: 'dropped', ts: 100,
        fate: { state: 'rugged', block: 5, tx: '0xbeef' } });
      const sell = await sold;
      const expected = Number(replayRugPnl(SIZE, SIZE * FEE).toFixed(4));
      assert.strictEqual(sell.priced, true,
        'an unreadable fee must NOT turn a rug back into an unknown (OWNER_RULES 3.29)');
      assert.strictEqual(sell.pnl_usd, expected);
      assert.strictEqual(tr.rugTotalLosses, 1);
      assert.strictEqual(tr.unpricedExits || 0, 0, 'a rug is never counted as a measurement gap');
      assert.ok(tr.bankroll.equity < equityBefore);
      assert.strictEqual(errs.length, 0);
      console.log(`        fee UNREADABLE, rug still valued: $${sell.pnl_usd.toFixed(4)}`);
      tr.stop();
    } finally {
      if (standin !== undefined) process.env.APTS_TEST_FEE_STANDIN = standin;
    }
  });

  // ------------------------------------------------------------------ 5: the two facts stay apart
  await ok('the OTHER unpriced exits stay unpriced and stay separate (3.28a) — two facts, never merged', async () => {
    const standin = process.env.APTS_TEST_FEE_STANDIN;
    delete process.env.APTS_TEST_FEE_STANDIN;
    try {
      const token = '0x' + '3'.repeat(40);
      const tr = new Trader({ markets: new Markets(), variant: 'live' });
      const errs = []; tr.on('error', (e) => errs.push(e));
      const book = tr.markets.book(token);
      book.mcapUsd = 1000; book.block = 20;
      tr.positions.set(token, { token, sym: 'NOFEE', entry_ts: 1, entry_mcap_usd: 1000, entry_block: 10,
        mult: 1, hi: 1, lo: 1, said: 0.3, status: 'open' });
      const equityBefore = tr.bankroll.equity, tradesBefore = tr.bankroll.trades;
      const sold = once(tr, 'order', 20000);
      await tr._exit(token, 'timeout');
      const sell = await sold;
      assert.strictEqual(sell.priced, false, 'a timeout with no readable fee is UNPRICED');
      assert.strictEqual(sell.pnl_usd, null, 'its P&L is unknown, not a fabricated zero (6.7a)');
      assert.strictEqual(sell.exit_valuation, undefined, 'and it carries no rug valuation');
      assert.strictEqual(tr.unpricedExits, 1);
      assert.strictEqual(tr.rugTotalLosses || 0, 0, 'the rug counter did not move');
      assert.strictEqual(tr.bankroll.equity, equityBefore, 'and neither did the bankroll');
      assert.strictEqual(tr.bankroll.trades, tradesBefore);
      assert.strictEqual(errs.length, 0, 'a ruled-on refusal is not a fault');
      console.log(`        unpriced_exits=${tr.unpricedExits}  rug_total_losses=${tr.rugTotalLosses || 0}  equity unchanged at $${tr.bankroll.equity}`);
      tr.stop();
    } finally {
      if (standin !== undefined) process.env.APTS_TEST_FEE_STANDIN = standin;
    }
  });

  console.log(failures ? `\nFAILED (${failures})` : '\nOK');
  process.exit(failures ? 1 : 0);
})();
