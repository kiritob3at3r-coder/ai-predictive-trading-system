'use strict';
/**
 * Task N — the fee guards, and both fee legs.
 *
 * REPORTING_RULES rule 7: a guard counts only when a test proves it FIRES. Every case below
 * makes the guard refuse something and asserts on the refusal:
 *
 *   1. 0x800000 (8388608) is never charged as a rate.
 *   2. any fee above 10% is refused.
 *   3. computeFill() THROWS on an untradeable fee instead of inventing one.
 *   4. the trader places NO order for a token whose fee cannot be read or measured.
 *   5. _exit() charges BOTH fee legs.
 *   6. feeForToken() against the real indexer refuses a real dynamic-fee token.
 *
 * Cases 1-5 need no database. Case 6 is skipped, loudly, if rhintel is not reachable.
 */
const assert = require('assert');

let failures = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn).then(
    () => console.log('  PASS  ' + name),
    (e) => { failures++; console.log('  FAIL  ' + name + '\n        ' + (e && e.message)); });
}

(async () => {
  const fees = require('../src/trader/fees');

  /* ---------------------------------------------------------------- 0: TASK AW, the fee READ.
   * OWNER_RULES 3.30a defect 1. This file used to read `code.slice(o*2, o*2+2)` at
   * 1509/2906/3975/5039 — ONE BYTE — of a value that is a 32-byte PUSH32 immutable. 8.31% of
   * tradeable curve contracts carry a constant above 255, so the read truncated: 300 -> 44.
   *
   * REPORTING_RULES 7 and the owner's instruction in tasks/AW-trader-defects.md: THE TEST USES A
   * REAL CONTRACT WHOSE FEE EXCEEDS 255. `test/fixtures/curve-contracts.json` holds the deployed
   * bytecode and the contracts' own getter values, read from the node with eth_getCode /
   * eth_call; the decode is checked against the getter, so this is not a test of itself. */
  const FIX = require('./fixtures/curve-contracts.json');

  await ok('the fee constant is read WHOLE and equals the contract\'s own getter — on a REAL contract whose fee is 300', () => {
    for (const [name, c] of Object.entries(FIX.contracts)) {
      const d = fees.decodeCurveFeeConstant(c.code);
      assert.ok(!d.error, `${name}: ${d.error}`);
      const getter = Number(c.getters['feeConstant 0xc1bb8901']);
      assert.strictEqual(d.v, getter, `${name}: decoded ${d.v} but the getter says ${getter}`);
      console.log(`        ${c.address}  fee constant ${d.v}  == getter 0xc1bb8901`);
    }
    const over = FIX.contracts.fee_300_V_1_68e18;
    assert.strictEqual(Number(over.getters['feeConstant 0xc1bb8901']), 300,
      'the >255 fixture is supposed to be a >255 fixture');
  });

  await ok('the OLD one-byte read truncates that same contract to 44, and 44 is not a fee class', () => {
    const c = FIX.contracts.fee_300_V_1_68e18;
    const oneByte = [1509, 2906, 3975, 5039].map((o) => parseInt(c.code.slice(o * 2, o * 2 + 2), 16));
    assert.deepStrictEqual(oneByte, [44, 44, 44, 44], 'the old read did not reproduce');
    assert.strictEqual(fees.CURVE_FEE_BY_CONSTANT[44], undefined,
      '44 must map to no class — that is why the defect over-refused rather than mispriced');
    const twoByteLE = parseInt(c.code.slice(1508 * 2 + 2, 1508 * 2 + 4) + c.code.slice(1508 * 2, 1508 * 2 + 2), 16);
    assert.notStrictEqual(twoByteLE, 300, 'little-endian must NOT reproduce the getter');
    console.log(`        one byte -> ${oneByte[0]}   little-endian two bytes -> ${twoByteLE}   whole (big-endian) -> 300   getter -> 300`);
  });

  await ok('GUARD FIRES: a constant of 1000 prices at 11% and is REFUSED by the 10% ceiling', () => {
    const c = FIX.contracts.fee_1000_over_ceiling;
    const d = fees.decodeCurveFeeConstant(c.code);
    assert.strictEqual(d.v, 1000);
    const r = fees.readFee(fees.statedRate(d.v), 'x');
    assert.strictEqual(r.tradeable, false, 'an 11% fee was accepted');
    assert.match(r.fee_reason, /above the 10% ceiling/);
    console.log('        refused: ' + r.fee_source);
  });

  await ok('GUARD FIRES: bytecode that is not the recognised implementation is UNKNOWN, not decoded anyway', () => {
    assert.match(fees.decodeCurveFeeConstant('00'.repeat(500)).error, /unrecognised implementation/);
    // right length, wrong layout: the PUSH32 check refuses rather than reading whatever is there
    assert.match(fees.decodeCurveFeeConstant('00'.repeat(fees.CURVE_CODE_LEN)).error, /not a PUSH32 operand/);
    assert.match(fees.decodeCurveFeeConstant(null).error, /could not be read/);
    console.log('        refused: short code, wrong layout, and no code at all');
  });

  await ok('curveFee() on the REAL 300-constant contract prices it at the measured class rate, through the node', async () => {
    const chainread = require('../src/api/chainread');
    const c = FIX.contracts.fee_300_V_1_68e18;
    const code = await chainread.getCode(c.address);
    if (!code) { console.log('        skipped: the node is not reachable from here'); return; }
    assert.strictEqual(fees.decodeCurveFeeConstant(code).v, 300, 'the live bytecode no longer reads 300');
    const r = await fees.curveFee(c.address);
    assert.strictEqual(r.tradeable, true, 'a contract the old code REFUSED is now priced: ' + JSON.stringify(r));
    assert.strictEqual(r.fee_assumed, false);
    assert.strictEqual(r.fee_frac, fees.CURVE_FEE_BY_CONSTANT[300].frac);
    console.log(`        ${c.address} -> ${(100 * r.fee_frac).toFixed(3)}%   (one byte would have read 44, which is refused)`);
  });

  await ok('a class with no measurement of its own is priced at the contract\'s stated 1% + v/1e4, and says so', () => {
    assert.strictEqual(fees.CURVE_FEE_BY_CONSTANT[600], undefined, 'this case needs an unmeasured class');
    assert.ok(Math.abs(fees.statedRate(600) - 0.07) < 1e-12);
    const r = fees.readFee(fees.statedRate(600), 'bonding curve fee constant 600 ... stated rate 1% + 600/1e4 = 7.000%');
    assert.strictEqual(r.tradeable, true);
    assert.strictEqual(r.fee_assumed, false);
    console.log('        v=600 -> 7.000% stated; task AW measured 7.259% on 15 contracts of that class');
  });

  // ---------------------------------------------------------------- 1 + 2: the ceiling fires
  await ok('0x800000 is refused as a rate (838.86% > 10% ceiling)', () => {
    const r = fees.readFee(fees.DYNAMIC_FLAG / 1e6, 'the old code would have charged this');
    assert.strictEqual(r.tradeable, false, 'the flag was accepted as a fee');
    assert.match(r.fee_reason, /above the 10% ceiling/);
    console.log('        refused: ' + r.fee_source);
  });
  await ok('81% and 90.2% (the two commonest absurd pools.fee values) are refused', () => {
    for (const v of [810000, 902000, 900000]) {
      const r = fees.readFee(v / 1e6, 'x');
      assert.strictEqual(r.tradeable, false, v + ' was accepted');
    }
    console.log('        refused: 810000, 902000, 900000');
  });
  await ok('a believable tier is accepted and carries no assumption', () => {
    const r = fees.readFee(10000 / 1e6, 'pools.fee=10000');
    assert.strictEqual(r.tradeable, true);
    assert.strictEqual(r.fee_assumed, false);
    assert.strictEqual(r.fee_frac, 0.01);
  });

  // ---------------------------------------------------------------- 3: computeFill refuses
  await ok('computeFill() throws APTS_FEE_UNKNOWN rather than pricing an unknown fee', async () => {
    const { computeFill } = require('../src/trader/fills');
    let threw = null;
    try {
      await computeFill({ token: '0x' + '1'.repeat(40), side: 'buy', decisionBlock: 1,
        quoteMcapUsd: 10000, sizeUsd: 5, blocks: 3, supply: 1e9,
        fee: fees.untradeable('v4 dynamic-fee flag 0x800000 and the fee could not be measured'),
        swapSource: { kind: 'test', swapsInBlocks: async () => [] } });
    } catch (e) { threw = e; }
    assert.ok(threw, 'computeFill priced a trade with an unknown fee');
    assert.strictEqual(threw.code, 'APTS_FEE_UNKNOWN');
    console.log('        threw: ' + threw.message);
  });

  // ---------------------------------------------------------------- 4 + 5: the trader itself
  // The fill model and the fee lookup are replaced in the module cache BEFORE trader.js is
  // loaded, so this exercises trader.js's own arithmetic with no database and no node.
  const fillsPath = require.resolve('../src/trader/fills');
  const feesPath = require.resolve('../src/trader/fees');
  require(fillsPath); require(feesPath);
  const feeCalls = [];
  require.cache[feesPath].exports.feeForToken = async (t) => {
    feeCalls.push(t);
    return t === 'UNTRADEABLE_TOKEN'
      ? fees.untradeable('v4 dynamic-fee flag 0x800000 and the fee could not be measured from real swaps')
      : fees.readFee(0.02050, 'bonding curve fee immutable 100, measured 2.050%');
  };
  require.cache[fillsPath].exports.computeFill = async (o) => ({
    token: o.token, sym: o.sym, side: o.side, quote_usd: o.quoteMcapUsd, fill_usd: o.quoteMcapUsd,
    slippage: 0, blocks: o.blocks || 3, fill_price_usd: o.quoteMcapUsd / (o.supply || 1e9),
    quote_price_usd: o.quoteMcapUsd / (o.supply || 1e9), size_usd: o.sizeUsd,
    fee_usd: o.sizeUsd * 0.02050, fee_bps_millionths: 20500, fee_assumed: false,
    fee_source: 'test', replayed_swaps: 0, replayed_usd: 0, swap_source: 'test',
    curve_source: 'test', curve_assumed: false, curve_virtual_quote_usd: 5040, curve_base_mcap_usd: 5040
  });
  delete require.cache[require.resolve('../src/trader/trader')];
  const { Trader } = require('../src/trader/trader');

  await ok('the trader places NO order for a token whose fee cannot be read or measured', async () => {
    const tr = new Trader({ tradingAuthorized: true, calibrationOk: true, rng: () => 0.5 });
    tr.calibrationOk = true;
    assert.strictEqual(tr.observeOnly, false, 'the test book must be out of observe-only to prove the FEE guard, not the mode guard');
    const token = 'UNTRADEABLE_TOKEN';
    tr.tokens.set(token, { token, sym: 'DYN', mcap_usd: 12000, dev_share: 0, crew_exits: 0 });
    tr.episodes.set(token, { state: 'watch', ref_block: 10 });
    const observed = [];
    tr.on('observed', (m) => observed.push(m));
    await tr._considerEntry({ token, sym: 'DYN', ts: 100, block: 10, p_target: 0.90, naive: 0.30, mcap_usd: 12000, id: 'f1' });
    assert.strictEqual(tr.pending.length, 0, 'a fill was queued for an untradeable token');
    assert.strictEqual(tr.orders.length, 0, 'an order exists for an untradeable token');
    assert.strictEqual(tr.feeBlocked, 1, 'the refusal was not counted');
    assert.ok(observed.length && /UNTRADEABLE/.test(observed[0].text), 'no refusal was reported');
    console.log('        refused: ' + observed[0].text);
    tr.stop();
  });

  await ok('_exit() charges BOTH fee legs', async () => {
    const tr = new Trader({ tradingAuthorized: true, calibrationOk: true, rng: () => 0.5 });
    const token = '0x' + 'a'.repeat(40);
    const SIZE = 5, FEE = 0.02050, MULT = 1.5;
    const book = tr.markets.book(token);
    book.mcapUsd = 30000; book.supply = 1e9; book.block = 20;
    tr.positions.set(token, { token, sym: 'X', entry_price_usd: 2e-5, entry_mcap_usd: 20000,
      entry_block: 10, entry_ts: 0, said: 0.7, naive: 0.3, mult: MULT, hi: MULT, lo: 1, status: 'open' });
    tr.orders.unshift({ token, side: 'buy', result: null, fee_usd: SIZE * FEE, fee_bps_millionths: 20500 });
    await tr._exit(token, 'target');
    const sell = tr.orders[0];
    const gross = SIZE * MULT;
    const expectedBoth = Number((gross - sell.fee_usd - SIZE * FEE - SIZE).toFixed(4));
    const oneLegOnly = Number((gross - sell.fee_usd - SIZE).toFixed(4));
    assert.strictEqual(sell.pnl_usd, expectedBoth,
      `P&L ${sell.pnl_usd} is not the both-legs figure ${expectedBoth} (one leg only would be ${oneLegOnly})`);
    assert.notStrictEqual(sell.pnl_usd, oneLegOnly);
    console.log(`        gross $${gross.toFixed(4)}  sell fee $${sell.fee_usd.toFixed(4)}  entry fee $${(SIZE * FEE).toFixed(4)}` +
                `  ->  P&L $${sell.pnl_usd.toFixed(4)}  (one leg only would have been $${oneLegOnly.toFixed(4)})`);
    tr.stop();
  });

  // ---------------------------------------------------------------- 6: a real dynamic-fee token
  delete require.cache[feesPath];
  const realFees = require('../src/trader/fees');
  await ok('a REAL 0x800000 token: the flag is never charged, and at DECISION TIME it is UNTRADEABLE', async () => {
    const token = process.env.APTS_TEST_DYNAMIC_TOKEN;
    const atBlock = Number(process.env.APTS_TEST_DYNAMIC_BLOCK);
    if (!token) { console.log('        skipped: set APTS_TEST_DYNAMIC_TOKEN (and APTS_TEST_DYNAMIC_BLOCK)'); return; }
    // (a) the flag is never charged as 838.86%, whatever else happens
    const whole = await realFees.feeForToken(token);
    assert.ok(whole.tradeable === false || whole.fee_frac <= realFees.FEE_CEILING,
      'the dynamic-fee flag leaked into a rate: ' + JSON.stringify(whole));
    console.log('        with all history: ' + (whole.fee_source));
    // (b) as of the decision block — which is all a live decision can ever see — it is unknown
    if (Number.isFinite(atBlock)) {
      realFees._cache.clear();
      const asOf = await realFees.feeForToken(token, { asOfBlock: atBlock });
      assert.strictEqual(asOf.tradeable, false,
        'a dynamic-fee token was priced from data that did not exist yet: ' + JSON.stringify(asOf));
      console.log('        as of block ' + atBlock + ': ' + asOf.fee_source);
    }
  });

  await ok('in the PRODUCTION configuration the stand-in is INERT — an unknown token is refused', async () => {
    const { config } = require('../src/config');
    assert.strictEqual(config.engine.mode, 'real',
      'this assertion only means something when the config under test is the real one');
    // The suite runner sets APTS_TEST_FEE_STANDIN so the mock-engine suites can reach the order
    // path; the production environment does not. Reproduce the production environment here — this
    // is the case that proves the stand-in cannot reach it.
    const saved = process.env.APTS_TEST_FEE_STANDIN;
    delete process.env.APTS_TEST_FEE_STANDIN;
    try {
      realFees._cache.clear();
      const r = await realFees.feeForToken('0x' + 'b'.repeat(40));   // exists nowhere
      assert.strictEqual(r.tradeable, false, 'an address that exists nowhere was given a fee: ' + JSON.stringify(r));
      console.log('        engine.mode "real", APTS_TEST_FEE_STANDIN unset -> ' + r.fee_source);
    } finally {
      if (saved === undefined) delete process.env.APTS_TEST_FEE_STANDIN; else process.env.APTS_TEST_FEE_STANDIN = saved;
    }
  });

  await ok('...and the stand-in IS reachable once the suite flag is set (so the case above is not vacuous)', async () => {
    const saved = process.env.APTS_TEST_FEE_STANDIN;
    process.env.APTS_TEST_FEE_STANDIN = '1';
    try {
      realFees._cache.clear();
      const r = await realFees.feeForToken('0x' + 'c'.repeat(40));
      assert.strictEqual(r.tradeable, true, 'the suite flag did not reach the stand-in');
      assert.strictEqual(r.fee_assumed, true, 'the stand-in must never claim to be a measurement');
      assert.match(r.fee_source, /MOCK ENGINE ONLY/);
    } finally {
      if (saved === undefined) delete process.env.APTS_TEST_FEE_STANDIN; else process.env.APTS_TEST_FEE_STANDIN = saved;
    }
  });

  console.log(failures ? `\nFAILED (${failures})` : '\nOK');
  process.exit(failures ? 1 : 0);
})();
