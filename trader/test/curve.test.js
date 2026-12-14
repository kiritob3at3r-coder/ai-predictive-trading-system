'use strict';
/**
 * TASK AW / OWNER_RULES 3.30a defect 2 — THE CURVE CONSTANTS ARE READ PER CONTRACT, OR REFUSED.
 *
 * REPORTING_RULES 7: a guard counts only when a test proves it FIRES. Every case here either
 * makes the refusal happen, or is the POSITIVE CONTROL that proves the refusal is caused by the
 * rule and not by a path that is simply broken.
 *
 *   1. The decode, offline, on REAL captured bytecode (test/fixtures/curve-contracts.json):
 *      V read at full PUSH32 width equals the contract's own getter 0xc57eadfc — including on a
 *      contract whose V exceeds 2^64, where the 8-byte read task N used silently truncates.
 *   2. REFUSAL FIRES: curve.params / mcapFor / applySwap / replay throw APTS_CURVE_UNKNOWN when
 *      V is absent — there is no $1,800 default left to fall back to.
 *   3. REFUSAL FIRES: computeFill() throws APTS_CURVE_UNKNOWN rather than pricing a fill.
 *   4. REFUSAL FIRES: the trader places NO order for a token whose curve constants are unknown.
 *   5. REFUSAL FIRES: the market book does not move a market cap it cannot price, and says so.
 *   6. POSITIVE CONTROL, with the number that matters: at the READ constants our own $5 impact
 *      is far smaller than at the shipped V=1800/M0=3200, and M0 = V.
 *   7. POSITIVE CONTROL against the live node, if it is reachable: curveParamsForToken on a real
 *      curve token returns known constants whose raw V matches the contract's getter.
 */
const assert = require('assert');
const path = require('path');

let failures = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn).then(
    () => console.log('  PASS  ' + name),
    (e) => { failures++; console.log('  FAIL  ' + name + '\n        ' + (e && e.stack)); });
}

const FIX = require('./fixtures/curve-contracts.json');

(async () => {
  const curve = require('../src/trader/curve');
  const cp = require('../src/trader/curveparams');

  // ------------------------------------------------------------------ 1: the decode, offline
  await ok('V decodes at PUSH32 width and equals the contract\'s own getter, on real bytecode', () => {
    for (const [name, c] of Object.entries(FIX.contracts)) {
      const d = cp.decodeVirtualReserve(c.code);
      assert.ok(!d.error, `${name}: ${d.error}`);
      const getter = c.getters['virtualQuoteReserve 0xc57eadfc'];
      assert.strictEqual(d.raw.toString(), getter,
        `${name}: decoded ${d.raw} but the contract's getter says ${getter}`);
      console.log(`        ${c.address} V = ${d.raw}  == getter`);
    }
  });

  await ok('and the 8-byte read the replay used TRUNCATES on a contract whose V exceeds 2^64', () => {
    const c = FIX.contracts.fee_0_V_over_2pow64;
    const getter = BigInt(c.getters['virtualQuoteReserve 0xc57eadfc']);
    const eightBytes = BigInt('0x' + c.code.slice(1929 * 2, 1929 * 2 + 16));   // the old offsets/width
    const thirtyTwo = cp.decodeVirtualReserve(c.code).raw;
    assert.notStrictEqual(eightBytes, getter, 'this fixture is supposed to be a truncating case');
    assert.strictEqual(eightBytes, getter % (2n ** 64n), 'and to truncate to the low 64 bits exactly');
    assert.strictEqual(thirtyTwo, getter);
    console.log(`        8-byte read ${eightBytes}  vs  getter ${getter}  (ratio ${(Number(getter) / Number(eightBytes)).toFixed(3)}x)`);
  });

  // ------------------------------------------------------------------ 2: the refusal fires
  await ok('REFUSAL FIRES: every curve entry point throws APTS_CURVE_UNKNOWN with no V', () => {
    const calls = {
      'params()': () => curve.params(undefined),
      'params({known:false})': () => curve.params({ known: false, reason: 'unrecognised implementation' }),
      'params({V:0})': () => curve.params({ V: 0 }),
      'mcapFor()': () => curve.mcapFor(100),
      'reserveFor()': () => curve.reserveFor(100),
      'applySwap()': () => curve.applySwap(10000, 5, 'buy', 0.02),
      'replay()': () => curve.replay(10000, [{ side: 'buy', usd: 5 }], 0.02)
    };
    for (const [what, fn] of Object.entries(calls)) {
      let threw = null;
      try { fn(); } catch (e) { threw = e; }
      assert.ok(threw, `${what} priced something with no curve constants`);
      assert.strictEqual(threw.code, 'APTS_CURVE_UNKNOWN', `${what} threw ${threw.code}`);
    }
    console.log('        refused: ' + Object.keys(calls).join(', '));
  });

  await ok('REFUSAL FIRES: an M0 that disagrees with V is refused — the contract says M0 = V', () => {
    let threw = null;
    try { curve.mcapFor(0, { V: 1800, M0: 3200 }); } catch (e) { threw = e; }
    assert.ok(threw, 'the shipped 1800/3200 pair was accepted');
    assert.strictEqual(threw.code, 'APTS_CURVE_UNKNOWN');
    console.log('        refused: ' + threw.message);
  });

  // ------------------------------------------------------------------ 3: computeFill refuses
  await ok('REFUSAL FIRES: computeFill() throws APTS_CURVE_UNKNOWN rather than pricing a fill', async () => {
    const { computeFill } = require('../src/trader/fills');
    const fees = require('../src/trader/fees');
    let threw = null;
    try {
      await computeFill({ token: '0x' + '9'.repeat(40), side: 'buy', decisionBlock: 1,
        quoteMcapUsd: 10000, sizeUsd: 5, blocks: 3, supply: 1e9,
        fee: fees.readFee(0.0205, 'test'),
        curveParams: cp.unknown('bonding curve has an unrecognised implementation (1234 bytes)'),
        swapSource: { kind: 'test', swapsInBlocks: async () => [] } });
    } catch (e) { threw = e; }
    assert.ok(threw, 'computeFill priced a fill with unknown curve constants');
    assert.strictEqual(threw.code, 'APTS_CURVE_UNKNOWN');
    console.log('        threw: ' + threw.message);
  });

  // ------------------------------------------------------------------ 6: positive control
  await ok('POSITIVE CONTROL: with V READ, the fill prices — and our own impact is far smaller than at V=1800/M0=3200', async () => {
    const { computeFill } = require('../src/trader/fills');
    const fees = require('../src/trader/fees');
    const swapSource = { kind: 'test', swapsInBlocks: async () => [] };
    const MCAP = 10000, SIZE = 5, FEE = 0.0205;
    const read = { known: true, V: 5040, M0: 5040, source: 'test: V read from the contract', v_raw: '1680000000000000000' };
    const order = await computeFill({ token: '0x' + '8'.repeat(40), side: 'buy', decisionBlock: 1,
      quoteMcapUsd: MCAP, sizeUsd: SIZE, blocks: 3, supply: 1e9, fee: fees.readFee(FEE, 'test'),
      curveParams: read, swapSource });
    assert.strictEqual(order.curve_assumed, false);
    assert.strictEqual(order.curve_virtual_quote_usd, order.curve_base_mcap_usd, 'M0 must equal V');
    assert.ok(order.slippage > 0, 'a buy must move the price up');
    // the shipped constants, priced by hand through the same formula the old curve.js used
    const oldR = 1800 * (Math.sqrt(MCAP / 3200) - 1);
    const oldFill = 3200 * Math.pow((1800 + oldR + SIZE * (1 - FEE)) / 1800, 2);
    const oldSlip = oldFill / MCAP - 1;
    assert.ok(oldSlip > order.slippage * 1.5,
      `the shipped constants should overstate impact substantially: old ${oldSlip} vs read ${order.slippage}`);
    console.log(`        own impact on a $5 buy at mcap $10,000: READ V=$5,040 -> ${(100 * order.slippage).toFixed(4)}%` +
                `   |   shipped V=1800/M0=3200 -> ${(100 * oldSlip).toFixed(4)}%   (${(oldSlip / order.slippage).toFixed(2)}x)`);
  });

  // ------------------------------------------------------------------ 4: the trader refuses
  await ok('REFUSAL FIRES: the trader places NO order for a token whose curve constants are unknown', async () => {
    const cpPath = require.resolve('../src/trader/curveparams');
    const feesPath = require.resolve('../src/trader/fees');
    const fees = require(feesPath); require(cpPath);
    const realCurveParams = require.cache[cpPath].exports.curveParamsForToken;
    const realFee = require.cache[feesPath].exports.feeForToken;
    require.cache[feesPath].exports.feeForToken = async () => fees.readFee(0.0205, 'test');
    require.cache[cpPath].exports.curveParamsForToken = async (t) => (t === 'NOCURVE_TOKEN'
      ? cp.unknown('this token\'s swaps are on venue "v4", not a launchpad bonding curve')
      : { known: true, V: 5040, M0: 5040, source: 'test' });
    delete require.cache[require.resolve('../src/trader/trader')];
    const { Trader } = require('../src/trader/trader');
    try {
      const tr = new Trader({ tradingAuthorized: true, calibrationOk: true, rng: () => 0.5 });
      tr.calibrationOk = true;
      assert.strictEqual(tr.observeOnly, false, 'the test book must be out of observe-only to prove the CURVE guard');
      const token = 'NOCURVE_TOKEN';
      tr.tokens.set(token, { token, sym: 'V4', mcap_usd: 12000, dev_share: 0, crew_exits: 0 });
      tr.episodes.set(token, { state: 'watch', ref_block: 10 });
      const observed = [];
      tr.on('observed', (m) => observed.push(m));
      await tr._considerEntry({ token, sym: 'V4', ts: 100, block: 10, p_target: 0.90, naive: 0.30, mcap_usd: 12000, id: 'f1' });
      assert.strictEqual(tr.pending.length, 0, 'a fill was queued for a token that cannot be priced');
      assert.strictEqual(tr.orders.length, 0, 'an order exists for a token that cannot be priced');
      assert.strictEqual(tr.curveBlocked, 1, 'the refusal was not counted');
      assert.ok(observed.length && /CANNOT BE PRICED/.test(observed[0].text), 'no refusal was reported');
      console.log('        refused: ' + observed[0].text);
      tr.stop();
    } finally {
      require.cache[cpPath].exports.curveParamsForToken = realCurveParams;
      require.cache[feesPath].exports.feeForToken = realFee;
      delete require.cache[require.resolve('../src/trader/trader')];
    }
  });

  // ------------------------------------------------------------------ 5: the market book
  await ok('REFUSAL FIRES: the market book will not move a market cap it cannot price, and names why', () => {
    const { Book } = require('../src/trader/market');
    const b = new Book('0x' + '7'.repeat(40));
    b.mcapUsd = 10000; b.supply = 1e9; b.feeFrac = 0.02;
    b.onTrade({ block: 5, side: 'buy', usd: 500 });          // no price_usd/mcap_usd: the v1.0 path
    assert.strictEqual(b.mcapUsd, 10000, 'the cap was moved by constants nobody read');
    assert.strictEqual(b.priceSource, 'curve_params_unknown');
    assert.strictEqual(b.mcapStale, true, 'and the staleness is explicit, not silent');
    // POSITIVE CONTROL: the same trade with the constants READ does move it.
    const b2 = new Book('0x' + '6'.repeat(40));
    b2.mcapUsd = 10000; b2.supply = 1e9; b2.feeFrac = 0.02;
    b2.curveParams = { known: true, V: 5040, M0: 5040, source: 'test' };
    b2.onTrade({ block: 5, side: 'buy', usd: 500 });
    assert.ok(b2.mcapUsd > 10000, 'the control did not move either — the test would be vacuous');
    assert.strictEqual(b2.priceSource, 'curve_replay');
    assert.strictEqual(b2.mcapStale, false);
    console.log(`        unknown V: cap stays $10,000, priceSource "${b.priceSource}"  |  read V: cap moves to $${b2.mcapUsd.toFixed(2)}`);
  });

  // ------------------------------------------------------------------ 7: against the live node
  await ok('POSITIVE CONTROL on the real chain: a real curve contract\'s V is read and matches its getter', async () => {
    const chainread = require('../src/api/chainread');
    const c = FIX.contracts.fee_300_V_1_68e18;
    const code = await chainread.getCode(c.address);
    if (!code) { console.log('        skipped: the node at ' + require('../src/config').config.chain.url + ' is not reachable from here'); return; }
    const d = cp.decodeVirtualReserve(code);
    assert.ok(!d.error, d.error);
    assert.strictEqual(d.raw.toString(), c.getters['virtualQuoteReserve 0xc57eadfc'],
      'the live bytecode disagrees with the getter recorded when the fixture was captured');
    console.log(`        live eth_getCode(${c.address}) -> V = ${d.raw}`);
  });

  console.log(failures ? `\nFAILED (${failures})` : '\nOK');
  process.exit(failures ? 1 : 0);
})();
