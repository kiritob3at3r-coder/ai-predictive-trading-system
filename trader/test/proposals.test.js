'use strict';
/**
 * The live rules can ONLY change through POST /api/proposals/:id/decision with a valid admin
 * token. This test proves it, and proves that locked values cannot be changed at all.
 *
 *   node test/proposals.test.js      (or: npm run test:proposals)
 *
 * The admin token is read from /home/apts/.env and is never printed by this test.
 */
// Must be set BEFORE src/config is required — the config snapshot is taken at require time.
// TASK AR — one throwaway database PER RUN, not the single shared `apts_test` two concurrent
// runs used to fight over. Required before src/config, whose snapshot is taken at require time.
require('./isolation');

const fs = require('fs');
const path = require('path');
const { start, dropTestDb, TEST_DB, ROOT } = require('./harness');
const { adminToken } = require('../src/config');

let failures = 0;
const ok = (n) => console.log(`  ok   ${n}`);
const fail = (n, d) => { failures++; console.log(`  FAIL ${n}${d ? ' — ' + d : ''}`); };
function check(n, fn) { try { const r = fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }
async function checkAsync(n, fn) { try { const r = await fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }

const TOKEN = adminToken();

(async () => {
  console.log('\nproposals: admin-only, one tunable, locked values untouchable\n');

  check('an admin token is configured in /home/apts/.env (value never printed)', () => {
    if (!TOKEN || TOKEN.length < 8) throw new Error('APTS_ADMIN_TOKEN missing or too short');
    return true;
  });

  const { validateTunables, LOCKED, TUNABLE_KEYS } = require('../src/trader/rules');

  console.log('locked values');
  for (const locked of ['size_usd', 'bankroll_start_usd', 'max_entry_mcap_usd', 'target_mult',
    'stop_mult', 'timeout_s', 'paper_only', 'max_open_positions', 'max_dev_share', 'p_cap']) {
    check(`a proposal to change ${locked} is rejected`, () => {
      let threw = null;
      try { validateTunables({ [locked]: 1 }); } catch (e) { threw = e; }
      if (!threw || threw.code !== 'LOCKED_VALUE') throw new Error('it was accepted');
      return true;
    });
  }
  check('only gate_p, edge_min, p_break, follow_through_min, wash_cluster_threshold are tunable', () =>
    JSON.stringify(TUNABLE_KEYS) === JSON.stringify(['gate_p', 'edge_min', 'p_break', 'follow_through_min', 'wash_cluster_threshold']));
  check('LOCKED is frozen at runtime', () => Object.isFrozen(LOCKED));

  console.log('\nsource scan');
  check('only src/proposals.js can activate a version', () => {
    const files = [];
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (['node_modules', '.git', 'data', 'test'].includes(e.name)) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) files.push(p);
      }
    })(ROOT);
    const callers = files.filter((f) => /activateVersion\s*\(/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f))
      .filter((r) => r !== 'src/store.js');          // where it is defined
    const unexpected = callers.filter((r) => r !== 'src/proposals.js');
    if (unexpected.length) throw new Error('activateVersion is reachable from: ' + unexpected.join(', '));
    return true;
  });
  check('the decision route checks isAdmin() before it ever calls proposals.decide()', () => {
    const rest = fs.readFileSync(path.join(ROOT, 'src/api/rest.js'), 'utf8');
    const start = rest.indexOf("p.match(/^\\/api\\/proposals\\/");
    if (start < 0) throw new Error('the decision route was not found in src/api/rest.js');
    const block = rest.slice(start);
    const guard = block.indexOf('isAdmin(req)');
    const call = block.indexOf('proposals.decide');
    if (guard < 0) throw new Error('the route does not call isAdmin()');
    if (call < 0) throw new Error('the route does not call proposals.decide()');
    if (guard > call) throw new Error('decide() is called before the admin check');
    if (!/isAdmin\(req\)\)\s*return json\(res, 403/.test(block)) throw new Error('a failed admin check does not return 403');
    return true;
  });

  await dropTestDb().catch(() => {});
  const h = await start({ speed: 30 });
  try {
    console.log('\nlive service');
    const before = await (await fetch(h.base + '/api/versions')).json();
    const liveTunables = JSON.stringify(before.tunables);

    // create a proposal directly through the module (the weekly job's own path)
    const { Store } = require('../src/store');
    const { Proposals } = require('../src/proposals');
    const store = await new Store().init();
    const proposals = new Proposals({ store, trader: null });
    const created = await proposals.propose({ gate_p: 0.7 }, 'test');
    check('a proposal is created with a 72 h replay attached', () =>
      created.id && created.status === 'open' && created.replay && created.replay.window_s === 72 * 3600);
    await checkAsync('a proposal may NOT change two tunables at once', async () => {
      let threw = null;
      try { await proposals.propose({ gate_p: 0.7, edge_min: 0.2 }, 'test'); } catch (e) { threw = e; }
      if (!threw) throw new Error('a two-change proposal was accepted');
      return true;
    });

    const after = await (await fetch(h.base + '/api/versions')).json();
    check('creating a proposal does NOT change the live rules', () => JSON.stringify(after.tunables) === liveTunables);

    const post = (id, body, headers) => fetch(`${h.base}/api/proposals/${id}/decision`,
      { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: JSON.stringify(body) });

    const noHeader = await post(created.id, { decision: 'approve' });
    check('no token -> 403', () => noHeader.status === 403);
    const wrong = await post(created.id, { decision: 'approve' }, { 'X-APTS-Admin': 'x'.repeat(TOKEN.length) });
    check('wrong token of the same length -> 403', () => wrong.status === 403);
    const short = await post(created.id, { decision: 'approve' }, { 'X-APTS-Admin': 'short' });
    check('wrong token of a different length -> 403', () => short.status === 403);

    const stillLive = await (await fetch(h.base + '/api/versions')).json();
    check('three rejected attempts changed nothing', () => JSON.stringify(stillLive.tunables) === liveTunables);

    const getOnly = await fetch(`${h.base}/api/proposals/${created.id}/decision`, { headers: { 'X-APTS-Admin': TOKEN } });
    check('GET on the decision route -> 405', () => getOnly.status === 405);

    const badDecision = await post(created.id, { decision: 'yolo' }, { 'X-APTS-Admin': TOKEN });
    check('an unknown decision -> 400', () => badDecision.status === 400);

    const missing = await post('prop_does_not_exist', { decision: 'approve' }, { 'X-APTS-Admin': TOKEN });
    check('an unknown proposal -> 404', () => missing.status === 404);

    // shadow first, then approve
    const shadow = await post(created.id, { decision: 'shadow' }, { 'X-APTS-Admin': TOKEN });
    check('shadow with a valid token -> 200', () => shadow.status === 200);
    const afterShadow = await (await fetch(h.base + '/api/versions')).json();
    check('a shadow decision does NOT change the live rules', () => JSON.stringify(afterShadow.tunables) === liveTunables);

    const approve = await post(created.id, { decision: 'approve' }, { 'X-APTS-Admin': TOKEN });
    const approveBody = await approve.json();
    check('approve with a valid token -> 200', () => approve.status === 200);
    await new Promise((r) => setTimeout(r, 500));
    const live2 = await (await fetch(h.base + '/api/versions')).json();
    check('the live tunables now show gate_p 0.7 and nothing else moved', () => {
      if (live2.tunables.gate_p !== 0.7) throw new Error('gate_p is ' + live2.tunables.gate_p);
      const b = JSON.parse(liveTunables);
      for (const k of Object.keys(b)) if (k !== 'gate_p' && live2.tunables[k] !== b[k]) throw new Error(`${k} changed too`);
      return true;
    });
    check('the locked values are identical before and after the approval', () =>
      JSON.stringify(live2.locked) === JSON.stringify(before.locked));

    const again = await post(created.id, { decision: 'approve' }, { 'X-APTS-Admin': TOKEN });
    check('a decided proposal cannot be decided twice -> 409', () => again.status === 409);

    check('no response body ever echoes the admin token', () => {
      const all = JSON.stringify([approveBody, live2, before]);
      if (TOKEN && all.includes(TOKEN)) throw new Error('the admin token appeared in a response');
      return true;
    });

    const apts = require('../src/db/apts');
    await apts.close();
  } finally {
    await h.stop();
  }

  console.log('');
  if (failures) { console.log(`PROPOSALS TEST FAILED — ${failures} problem(s).`); process.exit(1); }
  console.log('PROPOSALS TEST PASSED — live rules move only through an admin-approved proposal.');
  process.exit(0);
})().catch((e) => { console.error('PROPOSALS TEST ERRORED:', e); process.exit(1); });
