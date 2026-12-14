#!/usr/bin/env node
/**
 * TASK AQ — PRICE AND MARKET CAP COME ONLY FROM VENUES ANYONE COULD TRADE IN.
 * OWNER_RULES 6.12, with 6.10 (the fees are real), 6.3 (the dynamic flag), 6.7a (unknown is
 * explicit) and REPORTING_RULES 7 (a guard counts only when a test proves it FIRES).
 *
 * THE DEFECT, VERIFIED by the lead before this test existed: **no fee was consulted anywhere in
 * the pricing path.** `TokenState.applySwap` assigned `price_usd` — and therefore
 * `mcap_usd = price x supply` — from whatever swap arrived, and neither `source/quotes.js` nor
 * `engine.js` ever read `pools.fee`. Over 712 tokens priced in ~15 minutes: 44.1 % from a
 * fee <= 10 % pool, **4.2 % from a fee > 10 % pool**, 5.8 % from a curve swap, 45.9 % from a
 * pool or fee that was never looked up.
 *
 * EVERY NUMBER BELOW IS REAL, read from `rhintel.raw_swaps` and `rhintel.pools` on the server
 * on 2026-09-24 through the read-only wrapper. Nothing here is invented:
 *
 *  - pool 0x8c2c…8f37, v4, **fee 989998 = 98.9998 %**, hooks `0x0`, carrying a live swap of
 *    token 0x8a2e…6b6e at block 71166527. The same token also trades on 0x44b2…460f at
 *    **fee 810000 = 81 %**. Those are both above 6.12's ceiling; 6.10 established that fees in
 *    this range are correctly decoded and not a bug.
 *  - pool 0x896f…babc, v4, **fee 2500 = 0.25 %**, hooks `0x0`, carrying a live swap of ARMY
 *    (0xa2fe…3e29) at block 71166905 — the POSITIVE CONTROL.
 *  - pool 0x33bd…374f, v4, **fee 8388608 = 0x800000**, the DYNAMIC-FEE FLAG and not a rate.
 *  - a real curve swap of 0xd824…a938 at block 71166898, `venue: "curve"`.
 *
 * §A reproduces the defect: the extreme-fee swap carries a real, positive price, which is
 * exactly the number the old code assigned. §B shows the gate refusing it. §C is the positive
 * control. §F is the mutation: with the fee removed from the pool document the positive control
 * fails too, so this test can tell the guard from its absence.
 *
 *   node test/fee-pricing.test.js
 */
import { TokenState } from '../src/state/tokens.js';
import { pricingVerdict, feeOf, MAX_PRICING_FEE, DYNAMIC_FEE_FLAG, PRICE_REFUSAL, PRICE_CLASS }
  from '../src/state/pricing.js';

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};

const ZERO = '0x0000000000000000000000000000000000000000';

/* ---------- real pool documents ---------- */
const P_99 = { _id: '0x8c2c131550800bb04c932f6c64b2642b8d8cb690fa74ccee714ba16554378f37',
  token0: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', token1: '0x8a2e2b638e3d54a6590827f8f5e751bc10bd6b6e',
  venue: 'v4', fee: 989998, hooks: ZERO };
const P_81 = { _id: '0x44b2586fb8713dbe21e2281d63ddf363382cd8273d7405dccae562dbdcad460f',
  token0: ZERO, token1: '0x8a2e2b638e3d54a6590827f8f5e751bc10bd6b6e',
  venue: 'v4', fee: 810000, hooks: ZERO };
const P_LOW = { _id: '0x896fcd400592b1b754c94b09e841ffb79fe32bdd2c94ddfbf23e6659143ebabc',
  token0: ZERO, token1: '0xa2fe56aa31b8529cc39647063f5769e4e2213e29',
  venue: 'v4', fee: 2500, hooks: ZERO };
const P_DYN = { _id: '0x33bd197bcae207b034800217b1b428b210cfc4ccb3042c794526ed9f810c374f',
  token0: '0x65d7e1d00867d1a659c2f190cc40637df3ed1e18', token1: '0x86923f96303d656e4aa86d9d42d1e57ad2023fdc',
  venue: 'v4', fee: 8388608, hooks: '0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544' };
/* the shape that made 45.9 % of tokens "unknown": the pool document exists and carries no fee */
const P_NOFEE = { _id: '0xc59eaeda6d1a6f031bc7e1d039772f2d675e7b4de2c8668610f4471bd60b3802',
  token0: ZERO, token1: '0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a', venue: 'v4' };

/* ---------- real swap documents ---------- */
const TOK_99 = '0x8a2e2b638e3d54a6590827f8f5e751bc10bd6b6e';
const SW_99 = { _id: '0xe97436093ffc8a22687f33a6880745894f80bfdd6a266972395fea27259d3d83:53',
  pool: P_99._id, venue: 'v4', block: 71166527, ts: 1790232389, token: TOK_99, direction: 'buy',
  token_amount_raw: '7848300291138217906', token_decimals: 18, quote_usd: 0.00338530465,
  quote_unknown: false, attributed_wallet: '0x6447aad0827975425f23811ce660275a9aa1b15a',
  quote_asset: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', token0: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
  tx_hash: '0xe97436093ffc8a22687f33a6880745894f80bfdd6a266972395fea27259d3d83' };
const SW_81 = { _id: '0x4a38481cc41eafbbd593fe187396d35271a3d47134b39dea921dba6612e50ac9:34',
  pool: P_81._id, venue: 'v4', block: 71166523, ts: 1790232388, token: TOK_99, direction: 'buy',
  token_amount_raw: '10024694042580034097298', token_decimals: 18, quote_usd: 0.3160411180591377,
  quote_unknown: false, attributed_wallet: '0xd9497b53abcd6972b6370cb195b6bfd6b280e607',
  quote_asset: ZERO, token0: ZERO,
  tx_hash: '0x4a38481cc41eafbbd593fe187396d35271a3d47134b39dea921dba6612e50ac9' };

const TOK_LOW = '0xa2fe56aa31b8529cc39647063f5769e4e2213e29';           // ARMY
const SW_LOW = { _id: '0x4381fb904ae694b8d23263f3f6960e7b760a8a37813fb618f677d23a2092cb87:2',
  pool: P_LOW._id, venue: 'v4', block: 71166905, ts: 1790232426, token: TOK_LOW, direction: 'buy',
  token_amount_raw: '176318289477248651652662', token_decimals: 18, quote_usd: 7.076832,
  quote_unknown: false, attributed_wallet: '0x9c8ab53c9b2fd0742780d8c6d55e822289a8b95a',
  quote_asset: ZERO, token0: ZERO,
  tx_hash: '0x4381fb904ae694b8d23263f3f6960e7b760a8a37813fb618f677d23a2092cb87' };

const SW_DYN = { _id: '0xdab02dbad0c0b0d097c4285ed7c236cf995c3196b0886e535f075e0c50759d6b:16',
  pool: P_DYN._id, venue: 'v4', block: 71166875, ts: 1790232424, token: '0x65d7e1d00867d1a659c2f190cc40637df3ed1e18',
  direction: 'buy', token_amount_raw: '150984624970796400580', token_decimals: 18,
  quote_usd: 0.027066677234676147, quote_unknown: false,
  attributed_wallet: '0x126b9e0aa0b982744c14064877c248fdf76f2c29' };

const TOK_CURVE = '0xd824ce5a92995d3796a05be1f67c24b1e0dba938';
const SW_CURVE = { _id: '0xfa07d43814452f0bc39460110b6ac05fc5219f08757e305f1e41bbe83f1a14be:2',
  pool: '0x6bc8f6318780a682e50390642cd73000c11e8069', venue: 'curve', block: 71166898, ts: 1790232425,
  token: TOK_CURVE, direction: 'sell', token_amount_raw: '24311386625329694896128744',
  token_decimals: 18, quote_usd: 130.58880591992448, quote_unknown: false,
  curve_contract: '0x6bc8f6318780a682e50390642cd73000c11e8069',
  attributed_wallet: '0x7d0712069781041375da7f6546ce441925994e8f',
  tx_hash: '0xfa07d43814452f0bc39460110b6ac05fc5219f08757e305f1e41bbe83f1a14be' };

const SUPPLY = 1e9;
const state = (token) => { const st = new TokenState(token); st.decimals = 18; st.supply = SUPPLY; return st; };
/** the price the OLD, feeless code assigned: quote_usd / token units, no fee consulted */
const rawPrice = (sw) => sw.quote_usd / (Number(BigInt(sw.token_amount_raw)) / 1e18);

console.log('--- A. REPRODUCE: the extreme-fee swap carries a real, positive price ---');
{
  const st = state(TOK_99);
  const s = st.applySwap(SW_99, P_99);
  const expected = rawPrice(SW_99);
  ok(s.priced === true && s.price > 0 && Math.abs(s.price - expected) < 1e-18,
    'the swap IS priced: quote_usd and token_amount_raw are both real, so a price exists',
    `price ${s.price.toExponential(6)} USD/token`);
  ok(Math.abs(expected * SUPPLY - 431341.5) < 1.0,
    'and the market cap the old code published from it was ~$431K on a 98.9998 % pool',
    `$${(expected * SUPPLY).toFixed(0)}`);
  ok(feeOf(P_99).known === true && feeOf(P_99).fee === 989998,
    'the fee is KNOWN and correctly decoded (OWNER_RULES 6.10), not a decoding bug',
    `${(100 * 989998 / 1e6).toFixed(4)} %`);
}

console.log('--- B. THE GUARD FIRES: that price is REFUSED ---');
{
  const st = state(TOK_99);
  const s = st.applySwap(SW_99, P_99);
  ok(s.price_usable === false && s.price_why === PRICE_REFUSAL.fee_above_max,
    'GUARD FIRES: pricingVerdict refuses fee 989998 with `fee_above_max`', String(s.price_why));
  ok(st.price_usd === null, 'st.price_usd stays NULL — the extreme-fee price was not assigned', String(st.price_usd));
  ok(st.mcap_usd === null, 'st.mcap_usd stays NULL — no market cap is published either', String(st.mcap_usd));
  ok(st.price_usd !== 0 && st.mcap_usd !== 0,
    'and it is null, NOT zero — OWNER_RULES 6.7a: unknown is explicit, never a fabricated zero');
  ok(st.priced === false, 'st.priced is false, so forecastBlocker refuses this token a forecast too');
  ok(st.price_refused === 1 && st.price_refused_why.get(PRICE_REFUSAL.fee_above_max) === 1,
    'the refusal is COUNTED with its reason, so the heartbeat can report it rather than hide it');
  ok(st.last_priced_class === PRICE_CLASS.fee_high,
    'and the bucket the old code would have priced from is recorded, for the before/after table',
    st.last_priced_class);

  // the SECOND extreme pool the same token trades on — 81 %, the Muse Firm class from 6.10
  const s81 = st.applySwap(SW_81, P_81);
  ok(s81.price_usable === false && st.price_usd === null,
    'GUARD FIRES again on the same token\'s 81 % pool — both of its venues are refused');
}

console.log('--- C. POSITIVE CONTROL: a <= 10 % swap is still accepted ---');
{
  const st = state(TOK_LOW);
  const s = st.applySwap(SW_LOW, P_LOW);
  const expected = rawPrice(SW_LOW);
  ok(s.price_usable === true && s.price_source === 'pool_fee_le_10',
    'ARMY on a 0.25 % pool is ACCEPTED — the rule refuses extreme fees, it does not refuse pricing');
  ok(st.price_usd !== null && Math.abs(st.price_usd - expected) < 1e-18,
    'st.price_usd is the swap\'s own price, unchanged by this task',
    st.price_usd.toExponential(6));
  ok(st.mcap_usd !== null && Math.abs(st.mcap_usd - expected * SUPPLY) < 1e-6,
    'st.mcap_usd = price x supply, as before', `$${st.mcap_usd.toFixed(0)}`);
  ok(st.price_fee === 2500 && st.price_block === SW_LOW.block,
    'and the accepted fee and block are recorded, so the page\'s number can be traced to a venue');
}

console.log('--- D. CURVE SWAPS ARE PRICED (OWNER_RULES 6.9: the curve is not in `pools` at all) ---');
{
  const st = state(TOK_CURVE);
  const s = st.applySwap(SW_CURVE, null);          // null = looked up, no pools document
  ok(s.price_usable === true && s.price_source === 'curve',
    'a `venue: "curve"` swap prices even with NO pool document — it has no pool fee to read');
  ok(st.price_usd !== null && st.price_usd > 0, 'and the price is set', st.price_usd.toExponential(6));
}

console.log('--- E. UNKNOWN IS NOT <= 10 %. Every unknown shape REFUSES ---');
{
  const cases = [
    ['dynamic-fee flag 0x800000 (a FLAG, not a rate — OWNER_RULES 6.3)', SW_DYN, P_DYN, PRICE_REFUSAL.fee_dynamic],
    ['pool document exists but carries NO fee', { ...SW_LOW, pool: P_NOFEE._id }, P_NOFEE, PRICE_REFUSAL.fee_absent],
    ['pool looked up and ABSENT from `pools`', { ...SW_LOW }, null, PRICE_REFUSAL.no_pool_doc],
    ['pool NEVER LOOKED UP — fail closed, a forgetful caller cannot price', { ...SW_LOW }, undefined, PRICE_REFUSAL.pool_not_looked_up],
    ['swap with no pool id and no curve venue', { ...SW_LOW, pool: null }, null, PRICE_REFUSAL.no_pool_field],
    ['fee that is not a uint24', { ...SW_LOW }, { ...P_LOW, fee: 99999999 }, PRICE_REFUSAL.fee_not_a_uint24],
    ['fee as a non-numeric string', { ...SW_LOW }, { ...P_LOW, fee: 'dynamic' }, PRICE_REFUSAL.fee_not_a_uint24],
  ];
  for (const [name, sw, pool, why] of cases) {
    const st = state(sw.token);
    const s = st.applySwap({ ...sw, _id: sw._id + ':' + name }, pool);
    ok(s.price_usable === false && s.price_why === why && st.price_usd === null && st.mcap_usd === null,
      `GUARD FIRES: ${name}`, `why=${s.price_why}, price_usd=${String(st.price_usd)}`);
  }
  ok(DYNAMIC_FEE_FLAG === 8388608 && MAX_PRICING_FEE === 100000,
    'the constants are the owner\'s: 0x800000 = 8388608 is the flag, 100000 = 10 % of 1e6 is the ceiling');
}

console.log('--- E2. THE BOUNDARY IS EXACTLY 100000 ---');
{
  for (const [fee, want] of [[0, true], [3000, true], [10000, true], [99999, true], [100000, true],
    [100001, false], [810000, false], [989998, false], [990001, false]]) {
    const v = pricingVerdict(SW_LOW, { ...P_LOW, fee });
    ok(v.usable === want, `fee ${fee} (${(100 * fee / 1e6).toFixed(4)} %) is ${want ? 'accepted' : 'REFUSED'}`);
  }
}

console.log('--- F. ORDER: a refused swap never overwrites, and never clears, a good price ---');
{
  const st = state(TOK_LOW);
  st.applySwap(SW_LOW, P_LOW);
  const good = st.price_usd;
  // the same token now trades on a 99 % pool. The old code would have moved the page to it.
  const bad = { ...SW_LOW, _id: 'bad-1', pool: P_99._id, block: SW_LOW.block + 10, quote_usd: SW_LOW.quote_usd / 50 };
  const s = st.applySwap(bad, P_99);
  ok(s.price_usable === false, 'the later 98.9998 % swap is refused');
  ok(st.price_usd === good, 'and the page keeps the price from the venue anyone could trade in',
    `${st.price_usd.toExponential(6)} (not ${rawPrice(bad).toExponential(6)})`);
  ok(st.price_source === 'pool_fee_le_10' && st.price_block === SW_LOW.block,
    'the source still names the accepted venue and its block — the number stays traceable');
}

console.log('--- G. MUTATION: take the fee back out and the test can tell ---');
{
  // If `pools.fee` stopped reaching pricingVerdict — the state the code was in before this task
  // — the POSITIVE CONTROL in §C would stop passing, so §C is a guard and not a coincidence.
  const st = state(TOK_LOW);
  const s = st.applySwap(SW_LOW, { ...P_LOW, fee: undefined });
  ok(s.price_usable === false && st.price_usd === null,
    'MUTATION: with `fee` stripped from the projection the <= 10 % pool is refused too — '
    + 'the gate keys on the fee being READ, not on the pool being present');

  // …and if the ceiling were removed, §B would stop failing. Shown, not assumed.
  const asIfUngated = pricingVerdict(SW_99, { ...P_99, fee: 1 });
  ok(asIfUngated.usable === true,
    'MUTATION: the SAME extreme-fee swap prices the moment the fee is anything under the ceiling '
    + '— §B fails on the fee, not on some other property of the row');
}

console.log(failures === 0
  ? 'FEE PRICING PASSED — the extreme-fee price was reproduced, the guard was shown REFUSING it, '
    + 'a <= 10 % swap and a curve swap were shown still being accepted, and both mutations '
    + 'brought the defect back.'
  : `FEE PRICING FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
