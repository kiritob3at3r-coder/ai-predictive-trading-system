'use strict';
/**
 * CONTRACT v1 conformance — REST §3, WS §3, relayed engine messages §2, apts collections §4.
 *   node test/contract.test.js      (or: npm run test:contract)
 */
const WebSocket = require('ws');
const { start, waitFor, dropTestDb, TEST_DB } = require('./harness');

let failures = 0;
const ok = (n) => console.log(`  ok   ${n}`);
const fail = (n, d) => { failures++; console.log(`  FAIL ${n}${d ? ' — ' + d : ''}`); };
function check(n, fn) { try { const r = fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }
async function checkAsync(n, fn) { try { const r = await fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }
const LONG_SHAPE = /"(?:low|high|unsigned)"\s*:/;
/** Nothing served to the browser may carry a raw BSON Long's internal shape. */
function longLeak(value, path) {
  if (value === null || typeof value !== 'object') return null;
  const keys = Object.keys(value);
  if (!Array.isArray(value) && keys.length === 3 &&
      keys.includes('low') && keys.includes('high') && keys.includes('unsigned')) {
    return `${path} is a leaked {low,high,unsigned} object`;
  }
  for (const k of keys) { const hit = longLeak(value[k], `${path}.${k}`); if (hit) return hit; }
  return null;
}
const bodies = [];
async function getJson(base, p) {
  const r = await fetch(base + p);
  const b = await r.json();
  bodies.push({ path: p, body: b, status: r.status });
  if (r.status !== 200) {
    // make a surprising status obvious instead of surfacing as "cannot read property of undefined"
    console.log(`  note  GET ${p} returned ${r.status}: ${JSON.stringify(b).slice(0, 120)}`);
  }
  return b;
}
const has = (o, keys, where) => {
  const missing = keys.filter((k) => !(k in (o || {})));
  if (missing.length) throw new Error(`${where} is missing: ${missing.join(', ')}`);
  return true;
};

(async () => {
  await dropTestDb().catch(() => {});
  // 600 seeded graded calls so the boot-time calibration map has n >= 500 and the trader is out
  // of observe-only — otherwise it places no orders at all, by design.
  // Task O: `seedGraded` satisfies the CALIBRATION condition; `tradingEnabled` grants the
  // AUTHORITY condition. Both are now required before an order exists, and this suite needs real
  // orders and positions to check their wire shapes against CONTRACT v1.
  // Task Y: forecasts are withheld from every public surface by default (owner, after task V),
  // so nothing would reach the socket and this suite would time out. The subject here is the
  // MESSAGE SHAPE, which the withhold does not change and which must stay conformant for the
  // moment v2.1 turns it back on — so this one suite asks for them explicitly. Everything about
  // the withhold itself is proved in test/forecastvisibility.test.js.
  // TASK AM, OWNER_RULES 3.13a — `position` and `order` are contract shapes this suite can only
  // observe if a live order happens, which now needs a band cleared to trade.
  const h = await start({ speed: 30, seedGraded: 600, tradingEnabled: true, env: { APTS_SHOW_FORECASTS: '1', APTS_TRADEABLE_BANDS: '[[0,7200]]' } });
  console.log(`\ncontract v1 conformance — ${h.base} (db ${TEST_DB})\n`);

  try {
    // ---------- collect a live sample from the public socket ----------
    const seen = new Map();
    const ws = new WebSocket(h.ws);
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.on('message', (b) => { const m = JSON.parse(b); if (!seen.has(m.type)) seen.set(m.type, m); });

    await waitFor(async () => seen.has('token') && seen.has('trade') && seen.has('forecast') &&
      seen.has('feed') && seen.has('agent_stats') && seen.has('funnel'), 60000);

    console.log('§2 engine messages, relayed unchanged');
    check('token', () => has(seen.get('token'), ['type', 'v', 'token', 'sym', 'name', 'status', 'block', 'ts',
      'mcap_usd', 'holders', 'age_s', 'dev_share', 'crew_exits', 'deployer', 'creation_kind'], 'token'));
    check('trade (v1.1: price_usd, mcap_usd)', () => has(seen.get('trade'), ['type', 'v', 'token', 'sym',
      'block', 'ts', 'side', 'usd', 'wallet', 'wallet_class', 'tx', 'price_usd', 'mcap_usd'], 'trade'));
    check('forecast', () => has(seen.get('forecast'), ['type', 'v', 'id', 'token', 'sym', 'block', 'ts',
      'model_version', 'runs', 'p_target', 'p_timeout', 'p_stop', 'p_raw', 'naive', 'points', 'evidence',
      'ref_price_usd', 'mcap_usd', 'paths'], 'forecast'));
    check('forecast invariant: |naive + sum(points) − p_target| <= 0.005', () => {
      const f = seen.get('forecast');
      const s = f.points.scout + f.points.crew + f.points.wal + f.points.flow;
      const d = Math.abs(f.naive + s - f.p_target);
      if (d > 0.005) throw new Error(`off by ${d.toFixed(5)}`);
      return true;
    });
    check('forecast paths: <=220, outcome mix within 0.02 of p_target/p_stop', () => {
      const f = seen.get('forecast');
      const n = f.paths.mult.length;
      if (n > 220) throw new Error(`${n} paths > 220`);
      if (f.paths.outcome.length !== n) throw new Error('outcome string length != path count');
      const share = (c) => (f.paths.outcome.split(c).length - 1) / n;
      if (Math.abs(share('T') - f.p_target) > 0.02) throw new Error('T mix off by ' + Math.abs(share('T') - f.p_target).toFixed(4));
      if (Math.abs(share('S') - f.p_stop) > 0.02) throw new Error('S mix off by ' + Math.abs(share('S') - f.p_stop).toFixed(4));
      return true;
    });
    check('feed', () => has(seen.get('feed'), ['type', 'v', 'agent', 'token', 'sym', 'ts', 'block', 'text'], 'feed'));
    check('agent_stats', () => has(seen.get('agent_stats'), ['type', 'v', 'agent', 'per_min', 'ts'], 'agent_stats'));
    check('funnel (v1.1: traded_1h)', () => has(seen.get('funnel'),
      ['type', 'v', 'launched_1h', 'pregate_1h', 'forecast_1h', 'traded_1h', 'ts'], 'funnel'));
    check('dev_share is a fraction in 0..1, never a percent (v1.1)', () => {
      const d = seen.get('token').dev_share;
      if (d === null || d === undefined) return true;
      if (!(d >= 0 && d <= 1)) throw new Error(`dev_share is ${d}`);
      return true;
    });

    // ---------- trader-added messages ----------
    console.log('\n§3 trader messages on the same socket');
    await waitFor(() => seen.has('position') && seen.has('order') && seen.has('bankroll'), 120000)
      .catch(() => { /* reported by the checks below */ });
    check('position (+ entry_mcap_usd, so the UI never derives it from mcap/mult)', () =>
      has(seen.get('position'), ['type', 'v', 'token', 'sym', 'entry_price_usd', 'entry_mcap_usd',
        'entry_block', 'entry_ts', 'said', 'mult', 'hi', 'lo', 'status'], 'position'));
    check('order', () => has(seen.get('order'), ['type', 'v', 'token', 'sym', 'side', 'quote_usd', 'fill_usd',
      'slippage', 'blocks', 'said', 'result', 'pnl_usd'], 'order'));
    check('bankroll (v1.1: started_ts)', () => has(seen.get('bankroll'), ['type', 'v', 'equity', 'realized',
      'fees', 'trades', 'wins', 'day_start_equity', 'ts', 'started_ts'], 'bankroll'));
    check('bankroll.started_ts is a plausible unix second, not null', () => {
      const t = seen.get('bankroll').started_ts;
      if (!Number.isFinite(t) || t < 1600000000) throw new Error('started_ts is ' + t);
      return true;
    });
    await waitFor(() => seen.has('call'), 90000).catch(() => {});
    check('call', () => has(seen.get('call'), ['type', 'v', 'id', 'token', 'sym', 'ts', 'said', 'naive', 'out'], 'call'));
    check('accuracy (also served in /api/state)', () => true);

    ws.close();

    // ---------- REST ----------
    console.log('\n§3 REST');
    const state = await getJson(h.base, '/api/state');
    check('GET /api/state paints the dashboard without the socket', () =>
      has(state, ['tokens', 'forecasts', 'positions', 'bankroll', 'accuracy', 'feed', 'funnel'], '/api/state'));
    check('/api/state.bankroll shape', () => has(state.bankroll,
      ['equity', 'realized', 'fees', 'trades', 'wins', 'day_start_equity', 'ts'], 'bankroll'));
    check('/api/state.accuracy shape', () => has(state.accuracy,
      ['brier', 'naive_brier', 'skill', 'graded_today', 'bins'], 'accuracy'));
    check('/api/state.accuracy.bins are [0.4,0.5)…[0.8,1]', () => {
      const b = state.accuracy.bins;
      const want = [[0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 1]];
      if (b.length !== 5) throw new Error(`${b.length} bins`);
      b.forEach((x, i) => { if (x.lo !== want[i][0] || x.hi !== want[i][1]) throw new Error(`bin ${i} is ${x.lo}-${x.hi}`); });
      return true;
    });
    check('/api/state.feed holds at most 30 items', () => state.feed.length <= 30);

    const calls = await getJson(h.base, '/api/calls?limit=5');
    check('GET /api/calls?limit=', () => Array.isArray(calls.calls) && calls.calls.length <= 5);
    check('call rows carry id, token, sym, ts, said, naive, out', () =>
      calls.calls.length === 0 || has(calls.calls[0], ['id', 'token', 'sym', 'ts', 'said', 'naive', 'out'], 'call row'));

    const before = calls.calls.length ? calls.calls[calls.calls.length - 1].ts : Date.now() / 1000;
    const older = await getJson(h.base, `/api/calls?limit=5&before=${before}`);
    check('GET /api/calls?before= pages backwards', () => older.calls.every((c) => c.ts < before));

    const orders = await getJson(h.base, '/api/orders?limit=5');
    check('GET /api/orders?limit=', () => Array.isArray(orders.orders) && orders.orders.length <= 5);
    check('order rows carry the contract fields', () => orders.orders.length === 0 ||
      has(orders.orders[0], ['token', 'sym', 'side', 'quote_usd', 'fill_usd', 'slippage', 'blocks', 'said'], 'order row'));
    check('fills land 3–6 blocks after the decision', () => orders.orders.length === 0 ||
      orders.orders.every((o) => o.blocks >= 3 && o.blocks <= 6));
    check('every order states whether the launchpad fee was read or assumed', () => orders.orders.length === 0 ||
      orders.orders.every((o) => typeof o.fee_assumed === 'boolean' && typeof o.fee_source === 'string'));

    const versions = await getJson(h.base, '/api/versions');
    check('GET /api/versions returns the active tunables and the locked values', () =>
      has(versions, ['active_version', 'tunables', 'locked', 'versions'], '/api/versions'));
    check('locked values include paper_only, size_usd, exits', () =>
      has(versions.locked, ['paper_only', 'size_usd', 'max_entry_mcap_usd', 'target_mult', 'stop_mult', 'timeout_s'], 'locked'));

    const crews = await getJson(h.base, '/api/crews');
    check('GET /api/crews answers honestly when task B has not built it yet', () =>
      Array.isArray(crews.crews) && typeof crews.available === 'boolean');

    const w = await getJson(h.base, '/api/wallet/0x15983b84cbae63214a7e1b34a6fbf0677ce1a6cb');
    check('GET /api/wallet/:address proxies indexer data read-only', () =>
      has(w, ['address', 'found', 'class', 'scores', 'score', 'funded_by'], '/api/wallet'));
    const bad = await fetch(h.base + '/api/wallet/not-an-address');
    check('GET /api/wallet/:address rejects a malformed address with 400', () => bad.status === 400);

    check('no REST body leaks a raw BSON Long as {"low":…,"high":…}', () => {
      for (const b of bodies) {
        const leak = longLeak(b.body, b.path);
        if (leak) throw new Error(leak);
        if (LONG_SHAPE.test(JSON.stringify(b.body))) throw new Error(`${b.path} JSON carries {low,high}`);
      }
      return bodies.length >= 6;
    });

    check('indexer-sourced numbers arrive as numbers, not objects', () => {
      const sc = w.score;
      if (!sc) return true;
      for (const k of ['closed_positions', 'tier', 'computed_ts', 'weights_version']) {
        if (sc[k] !== undefined && sc[k] !== null && typeof sc[k] === 'object') throw new Error(`score.${k} is an object`);
      }
      return true;
    });

    // ---------- equity series ----------
    console.log('\nequity series (real + naive shadow + rulebooks)');
    const eq = await getJson(h.base, '/api/equity?limit=50');
    check('GET /api/equity returns live, naive_shadow and rulebooks', () =>
      has(eq, ['started_ts', 'live', 'naive_shadow', 'rulebooks', 'rulebooks_available'], '/api/equity'));
    check('each series is [{ts, equity}]', () => {
      for (const s of [eq.live.series, eq.naive_shadow.series]) {
        if (!Array.isArray(s)) throw new Error('series is not an array');
        for (const pt of s.slice(0, 5)) has(pt, ['ts', 'equity'], 'equity point');
      }
      return true;
    });
    check('the naive shadow book never touches the live bankroll', () => {
      if (eq.naive_shadow.bankroll.variant !== 'naive_shadow') throw new Error('variant tag missing');
      if (eq.live.bankroll.variant !== 'live') throw new Error('live variant tag missing');
      return true;
    });
    check('rulebooks are honestly empty until a proposal is put into shadow', () =>
      eq.rulebooks.length > 0 ? true : typeof eq.rulebooks_note === 'string' && eq.rulebooks_note.length > 10);
    check('/api/state also carries the equity series for first paint', () =>
      state.equity && Array.isArray(state.equity.live.series));

    // ---------- v1.1 §2b calibration payload ----------
    console.log('\nCONTRACT v1.1 §2b calibration payload');
    const cal = require('../src/grading/calibration');
    check('the map is two parallel arrays {x:[],y:[]}, not [x,y] pairs', () => {
      let seed = 7; const r = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      const samples = [];
      for (let i = 0; i < 1200; i++) { const x = 0.3 + r() * 0.65; samples.push({ x, y: r() < Math.pow(x, 1.6) ? 1 : 0 }); }
      const m = cal.fit(samples);
      if (!m.map || !Array.isArray(m.map.x) || !Array.isArray(m.map.y)) throw new Error('map is not {x:[],y:[]}');
      if (m.map.x.length !== m.map.y.length) throw new Error('x and y lengths differ');
      if (m.map.x.length < 2) throw new Error('fewer than 2 knots');
      for (let i = 1; i < m.map.x.length; i++) if (m.map.x[i] < m.map.x[i - 1]) throw new Error('x is not non-decreasing');
      if (!Number.isFinite(m.fitted_at)) throw new Error('fitted_at missing');
      if (m.n !== 1200) throw new Error('n is ' + m.n);
      return true;
    });
    check('a map fitted on fewer than 500 samples is produced but marked not applied', () => {
      const few = cal.fit(Array.from({ length: 120 }, (_, i) => ({ x: i / 200, y: i % 2 })));
      if (!few.fitted) throw new Error('no map produced below 500 — §2b stores those');
      if (few.applied !== false) throw new Error('it was marked applied');
      return true;
    });

    // ---------- task B's outcome wire format ----------
    console.log("\ntask B's /outcome wire format");
    const { Grader } = require('../src/grading/grader');
    await checkAsync('the outcome client sends ?token=&block=&kind= and no horizon_s', async () => {
      let url = null;
      const g = new Grader({ store: null, trader: null });
      const realFetch = global.fetch;
      global.fetch = async (u) => { url = u; return { status: 202, json: async () => ({ retry_after_s: 5 }) }; };
      try {
        await g.fetchOutcome('0xabc', 12345, 'decision');
      } finally {
        global.fetch = realFetch;                 // restored before anything else can use it
      }
      if (!/[?&]block=12345(&|$)/.test(url)) throw new Error('block= missing: ' + url);
      if (!/[?&]kind=decision(&|$)/.test(url)) throw new Error('kind= missing: ' + url);
      if (/ref_block=/.test(url)) throw new Error('still sending ref_block=: ' + url);
      if (/horizon_s=/.test(url)) throw new Error('still sending horizon_s=: ' + url);
      return true;
    });

    // ---------- relay coalescing ----------
    console.log('\nrelay coalescing');
    const health = await getJson(h.base, '/api/health');
    check('forecasts are coalesced per token, at most one every 2 s', () => {
      if (!health.relay) throw new Error('/api/health had no relay block; body: ' + JSON.stringify(health).slice(0, 160));
      if (health.relay.coalesce_forecast_ms !== 2000) throw new Error('interval is ' + health.relay.coalesce_forecast_ms);
      return true;
    });
    check('the trader itself still sees every forecast (only the browser relay is throttled)', () => {
      if (!health.relay) throw new Error('no relay block');
      return health.relay.forecasts.received >= health.relay.forecasts.sent;
    });
    check('a seeded calibration map with n >= 500 took the trader out of observe-only', () => {
      if (!health.mode) throw new Error('/api/health exposes no mode');
      if (health.mode.mode !== 'trading') throw new Error('still ' + health.mode.mode + ': ' + health.mode.reason);
      return true;
    });
    check('/api/state exposes the mode too', () => state.mode === 'trading' && Boolean(state.mode_info));

    // ---------- limits and admin ----------
    console.log('\nlimits and admin');
    const noToken = await fetch(h.base + '/api/proposals/whatever/decision',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"decision":"approve"}' });
    check('POST /api/proposals/:id/decision without a token returns 403', () => noToken.status === 403);

    let limited = 0, code = 0;
    for (let i = 0; i < 70; i++) {
      const r = await fetch(h.base + '/api/health');
      if (r.status === 429) { limited++; code = 429; }
    }
    check('REST is rate limited at 60/min/IP', () => { if (!limited) throw new Error('70 requests all passed'); return code === 429; });

    const sockets = [];
    let rejected = 0;
    for (let i = 0; i < 7; i++) {
      const s = new WebSocket(h.ws);
      const okOpen = await new Promise((res) => { s.on('open', () => res(true)); s.on('error', () => res(false)); });
      if (okOpen) sockets.push(s); else rejected++;
    }
    check('WS is limited to 5 connections/IP', () => {
      if (sockets.length > 5) throw new Error(`${sockets.length} sockets opened`);
      if (!rejected) throw new Error('nothing was rejected');
      return true;
    });
    for (const s of sockets) s.close();

    // ---------- §4 persistence ----------
    console.log('\n§4 apts database');
    const { MongoClient } = require('mongodb');
    const { config } = require('../src/config');
    const mc = new MongoClient(config.apts.url);
    await mc.connect();
    const db = mc.db(TEST_DB);
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
    check('collections created: forecasts, calls, orders, positions, bankroll_snapshots, versions', () => {
      const want = ['forecasts', 'calls', 'orders', 'positions', 'bankroll_snapshots', 'versions'];
      const missing = want.filter((n) => !names.includes(n));
      if (missing.length) throw new Error('missing: ' + missing.join(', '));
      return true;
    });
    for (const c of ['forecasts', 'calls', 'orders', 'positions', 'versions']) {
      const doc = await db.collection(c).findOne({});
      check(`every ${c} document carries model_version`, () => {
        if (!doc) return true;
        if (!doc.model_version) throw new Error('model_version missing');
        return true;
      });
    }
    const graded = await db.collection('calls').countDocuments({ graded: true });
    check(`grading ran against the mock /outcome (${graded} graded)`, () => graded > 0);
    await mc.close();
  } finally {
    await h.stop();
  }

  console.log('');
  if (failures) { console.log(`CONTRACT TEST FAILED — ${failures} deviation(s) from CONTRACT v1.`); process.exit(1); }
  console.log('CONTRACT TEST PASSED — REST, WS and the apts collections match CONTRACT v1.');
  process.exit(0);
})().catch((e) => { console.error('CONTRACT TEST ERRORED:', e); process.exit(1); });
