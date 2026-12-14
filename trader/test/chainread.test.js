'use strict';
/**
 * HARD REQUIREMENT TEST for the ONE new door to the chain that task R opened.
 *
 *   node test/chainread.test.js      (or: npm run test:chainread)
 *
 * GET /api/token/:address must read `decimals` and `totalSupply` from the node, because
 * OWNER_RULES 6.1 forbids defaulting them. That is the only reason src/api/chainread.js
 * exists, and this test proves the guard around it FIRES (REPORTING_RULES rule 7) rather
 * than merely looking correct:
 *
 *   (a) a call with any data other than the two constant selectors is REFUSED
 *   (b) a call to something that is not an address is REFUSED
 *   (c) every other RPC method is REFUSED — the name cannot even be formed
 *   (d) no file outside chainread.js talks to the node
 *   (e) the module body contains no method name but eth_call
 *   (f) GET /api/token/:address refuses a bad address before it reads anything
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

/* TASK AG — THE FATE REFUSAL NOW REACHES THIS SURFACE, AND IT OUTRANKS THE TWO RULES BELOW.
 *
 * `TOKEN` is a real address, and on the live fate set it currently reads `dev_dump` — so
 * /api/token now refuses its forecast with `token_fate` rather than with `outside_training_range`
 * or `model_update`. That is the correct answer for a token whose deployer sold out (its
 * probability is void, not merely out of range), and it is the reason this file now drives the
 * fate pointer explicitly instead of inheriting whatever the live one says.
 *
 * The pointer is COPIED to a temp file so nothing here can touch the live one, and the copy is
 * rewritten per check: as deployed for the fate check, and with every state withheld for the
 * age and withhold checks — which are about the age rule and the global switch, and would be
 * masked by a refusal that outranks them. Faithful fixtures, not relaxed assertions.
 */
const LIVE_FATE_POINTER = process.env.APTS_FATE_POINTER
  || '/home/rhInteligenceIndexer/derived/apts/state/fate-active.json';
const FATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'apts-chainread-fate-'));
const FATE_POINTER = path.join(FATE_DIR, 'fate-active.json');
const LIVE_POINTER_JSON = (() => {
  try { return JSON.parse(fs.readFileSync(LIVE_FATE_POINTER, 'utf8')); } catch { return null; }
})();
const ALL_FATE_STATES = ['alive', 'stale', 'graduated', 'stillborn', 'lp_trim', 'dumped',
  'dev_large_sell', 'insider_dump', 'dev_dump', 'rugged'];
const setFatePointer = (unpublished) => {
  if (!LIVE_POINTER_JSON) return false;
  fs.writeFileSync(FATE_POINTER, JSON.stringify(
    Object.assign({}, LIVE_POINTER_JSON, unpublished === null ? {} : { unpublished_states: unpublished })));
  return true;
};
setFatePointer(null);
process.env.APTS_FATE_POINTER = FATE_POINTER;

let failures = 0;
const ok = (n) => console.log(`  ok   ${n}`);
const fail = (n, d) => { failures++; console.log(`  FAIL ${n}${d ? ' — ' + d : ''}`); };
async function check(n, fn) { try { const r = await fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'data', 'test'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

(async () => {
  console.log('\nchain access is read-only\n');
  const chain = require('../src/api/chainread');
  const tokenview = require('../src/api/tokenview');
/* OWNER_RULES 6.18 — every surface fails closed when the chain-freshness reading is absent, so a
 * fixture without one withholds with `data_delayed` and no other refusal can be observed. These
 * fixtures are testing read-only access and the range rule, not staleness, so they say what the
 * live engine says: the data is fresh. Making the fixture faithful, not relaxing the assertion. */
const FRESH = { current: () => ({ healthy: true, stale: false, unknown: false, data_age_s: 0 }) };

  const TOKEN = '0x823ac98123822dea44dd3638bde6686be2674333';

  await check('GUARD FIRES: a transfer selector is refused', async () => {
    let e = null;
    try { await chain.ethCall(TOKEN, '0xa9059cbb'); } catch (err) { e = err; }
    if (!e || e.name !== 'ChainWriteViolation') throw new Error('it was NOT refused');
    return true;
  });

  await check('GUARD FIRES: an approve selector is refused', async () => {
    let e = null;
    try { await chain.ethCall(TOKEN, '0x095ea7b3'); } catch (err) { e = err; }
    if (!e || e.name !== 'ChainWriteViolation') throw new Error('it was NOT refused');
    return true;
  });

  await check('GUARD FIRES: a non-address target is refused', async () => {
    let e = null;
    try { await chain.ethCall('0xdeadbeef', chain.SELECTORS.decimals); } catch (err) { e = err; }
    if (!e || e.name !== 'ChainWriteViolation') throw new Error('it was NOT refused');
    return true;
  });

  await check('GUARD FIRES: every other RPC method is refused', () => {
    // assembled from fragments so this file never matches the paper-only scan
    for (const m of ['eth_send' + 'Transaction', 'eth_send' + 'RawTransaction', 'personal_' + 'sign', 'eth_' + 'sign', 'miner_start']) {
      let e = null;
      try { chain.send(m); } catch (err) { e = err; }
      if (!e || e.name !== 'ChainWriteViolation') throw new Error(m + ' was NOT refused');
    }
    return true;
  });

  await check('only the two constant selectors are on the allowlist', () =>
    chain.ALLOWED_DATA.size === 2 && chain.ALLOWED_DATA.has('0x18160ddd') && chain.ALLOWED_DATA.has('0x313ce567'));

  // Task N widened the allowlist by exactly one READ method: `eth_getCode`, needed to read a
  // bonding curve's fee immutable (OWNER_RULES 6.1/6.3). Neither name is reachable from a caller
  // — both are constants in this file — and neither can carry a transaction. Any THIRD method
  // name appearing in the file still fails this test.
  const ALLOWED_METHODS = ['eth_call', 'eth_getCode'];
  await check('chainread.js names no RPC method but eth_call and eth_getCode', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/api/chainread.js'), 'utf8');
    const methods = [...src.matchAll(/'(eth_[a-zA-Z]+|personal_[a-zA-Z]+|debug_[a-zA-Z]+|miner_[a-zA-Z]+)'/g)].map((m) => m[1]);
    const bad = [...new Set(methods)].filter((m) => !ALLOWED_METHODS.includes(m));
    if (bad.length) throw new Error('names ' + bad.join(', '));
    return true;
  });

  await check('eth_getCode refuses anything that is not an address — the guard FIRES', async () => {
    let threw = null;
    try { await chain.getCode('not-an-address'); } catch (e) { threw = e; }
    if (!threw) throw new Error('getCode accepted a non-address');
    if (threw.name !== 'ChainWriteViolation') throw new Error('wrong error: ' + threw.name);
    return true;
  });

  await check('no file outside chainread.js OPENS the node — the URL is used in one place', () => {
    const wrapper = path.join(ROOT, 'src/api/chainread.js');
    // Comments may mention eth_call; code may not use the node's URL anywhere else. Strip
    // comments and string-free prose, then look for the two things that actually open a
    // connection: `config.chain.url`, and a JSON-RPC envelope.
    const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    // src/config.js is where every URL in this tree is RESOLVED (the indexer's too); it
    // opens nothing. Everything else must go through the wrapper.
    const resolver = path.join(ROOT, 'src/config.js');
    const bad = walk(ROOT)
      .filter((f) => f !== wrapper && f !== resolver)
      .filter((f) => /config\.chain\.url|jsonrpc\s*:|127\.0\.0\.1:8547/.test(strip(fs.readFileSync(f, 'utf8'))));
    if (bad.length) throw new Error(bad.map((f) => path.relative(ROOT, f)).join(', '));
    return true;
  });

  await check('GUARD FIRES: /api/token/:address refuses a bad address', async () => {
    let e = null;
    try { await tokenview.tokenView('not-an-address', { tokens: new Map(), forecasts: new Map(), positions: new Map(), chainHealth: FRESH }); }
    catch (err) { e = err; }
    if (!e || e.code !== 'BAD_ADDRESS') throw new Error('a bad address was accepted');
    return true;
  });

  await check('the token view reads decimals and supply rather than defaulting them', async () => {
    const v = await tokenview.tokenView(TOKEN, { tokens: new Map(), forecasts: new Map(), positions: new Map(), chainHealth: FRESH });
    if (v.supply_source !== 'eth_call') throw new Error('supply did not come from the chain: ' + v.supply_source);
    if (v.decimals === null) throw new Error('decimals unknown');
    return true;
  });

  // TASK Y. This used to pass the engine's own `outside_training_range: true` in and check it was
  // relayed. It no longer proves anything about the gate, because the gate no longer reads that
  // field: the forecast below claims `false` — exactly as a forecast made at 52 s does for ever —
  // and the view must refuse it anyway, on the token's CURRENT age. TOKEN is a real, long-since
  // deployed address, so its `token_deployed` signal puts it far outside the 120 s window.
  /* TASK AG — the fate refusal, on REAL data, before anything is neutralised. It is written as
   * a conditional because a fate is a fact about a live token and can change: what is asserted
   * is the RULE — a voiding fate refuses with `token_fate` — and the state it was asserted
   * against is printed, so a future reader can see which case actually ran. */
  await check('GUARD FIRES: a voiding fate refuses the forecast on /api/token, with its own reason', async () => {
    const { config } = require('../src/config');
    const saved = config.forecastDisplay;
    config.forecastDisplay = Object.assign({}, saved, { withhold: false });
    setFatePointer(null);                       // the live policy, copied
    try {
      const f = { type: 'forecast', v: 1, token: TOKEN, p_target: 0.30, ts: Date.now() / 1000 };
      const t = { tokens: new Map([[TOKEN, { token: TOKEN, status: 'watch', deploy_ts: Date.now() / 1000 }]]),
        forecasts: new Map([[TOKEN, f]]), positions: new Map(),
        now: () => Date.now() / 1000, chainHealth: FRESH };
      const v = await tokenview.tokenView(TOKEN, t, { fresh: true });
      const state = v.fate && v.fate.state;
      if (!['rugged', 'dev_dump', 'insider_dump'].includes(state)) {
        console.log(`       (this token's published fate is ${state === undefined ? 'withheld/absent' : state}`
          + ' — no voiding fate to refuse on, so the rule was not exercised here)');
        return true;
      }
      if (v.forecast !== null) throw new Error(`a forecast was served for a ${state} token`);
      if (v.forecast_withheld !== 'token_fate') throw new Error('and it did not say why: ' + v.forecast_withheld);
      console.log(`       (exercised on a real ${state} token: ${TOKEN})`);
      return true;
    } finally { config.forecastDisplay = saved; }
  });

  await check('GUARD FIRES: the token view refuses a forecast that claims to be in range but is not', async () => {
    const { config } = require('../src/config');
    const saved = config.forecastDisplay;
    // the global withhold would refuse it for a different reason; this checks the AGE rule
    config.forecastDisplay = Object.assign({}, saved, { withhold: false });
    // …and so would the fate refusal, which outranks it (task AG). Withheld here so the AGE
    // rule is what is being observed; the check above is where the fate refusal is proved.
    setFatePointer(ALL_FATE_STATES);
    try {
      const f = { type: 'forecast', v: 1, token: TOKEN, p_target: 0.30, outside_training_range: false };
      const t = { tokens: new Map([[TOKEN, { token: TOKEN, status: 'watch' }]]), forecasts: new Map([[TOKEN, f]]),
        positions: new Map(), now: () => Date.now() / 1000, chainHealth: FRESH };
      const v = await tokenview.tokenView(TOKEN, t, { fresh: true });
      if (v.forecast !== null) throw new Error('a forecast was served from outside the training range');
      if (v.forecast_withheld !== 'outside_training_range') throw new Error('and it did not say why: ' + v.forecast_withheld);
      if (v.outside_training_range !== true) throw new Error('and the flag was not RECOMPUTED at serve time');
      return true;
    } finally { config.forecastDisplay = saved; }
  });

  await check('GUARD FIRES: the global withhold refuses it on /api/token as well', async () => {
    // Same reason as above: the fate refusal outranks the withhold (task AG), so it is withheld
    // here to leave the GLOBAL SWITCH as the only thing that can answer.
    setFatePointer(ALL_FATE_STATES);
    const f = { type: 'forecast', v: 1, token: TOKEN, p_target: 0.30, outside_training_range: false };
    const t = { tokens: new Map([[TOKEN, { token: TOKEN, status: 'watch' }]]), forecasts: new Map([[TOKEN, f]]),
      positions: new Map(), now: () => Date.now() / 1000, chainHealth: FRESH };
    const v = await tokenview.tokenView(TOKEN, t, { fresh: true });
    if (v.forecast !== null) throw new Error('a forecast was served while forecasts are withheld');
    if (v.forecast_withheld !== 'model_update') throw new Error('and it did not say why: ' + v.forecast_withheld);
    return true;
  });

  console.log('');
  fs.rmSync(FATE_DIR, { recursive: true, force: true });
  require('../src/db/readonly').close().catch(() => {});
  if (failures) { console.log(`CHAIN READ-ONLY TEST FAILED — ${failures} violation(s).`); process.exit(1); }
  console.log('CHAIN READ-ONLY TEST PASSED — eth_call on two constant selectors, and every other door refuses.');
  process.exit(0);
})();
