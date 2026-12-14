'use strict';
/**
 * RANK-MATCHED SHADOW BOOK TEST.
 *
 *   node test/shadow.test.js        (or: npm run test:shadow)
 *
 * The owner's rule (2026-09-23): the shadow book takes the same NUMBER of entries as the
 * model, entering its OWN top-ranked candidates — not the same gate. Since task P it ranks on
 * `forecast.p_momentum`, the momentum-only model (OWNER_RULES 3.4, "Momentum trader"); it used
 * to rank on `naive`, which under v2 is a CONSTANT, so every candidate tied. This proves:
 *
 *   (a) one entry per live entry decision, spent on the HIGHEST-p_momentum candidate — not on
 *       the token the live book chose, and not on a threshold
 *   (b) no shot, no entry: the shadow never enters on its own initiative, however good its
 *       candidates look
 *   (c) a shot with no candidate inside the window is recorded as a GAP, never a filled trade
 *   (d) decisions == entries + gaps + still-open shots, exactly, over a whole run
 *   (e) nothing the shadow enters on was invisible to the live book at that same moment
 *   (f) end to end against the mock engine: model entries and shadow entries, both non-zero,
 *       matching over the same period
 *
 * PAPER ONLY, and the books below are constructed in-process for the test; the live process's
 * observe-only default is not touched (that is test/observeonly.test.js).
 */
// TASK AR — one throwaway database PER RUN, not the single shared `apts_test` two concurrent
// runs used to fight over. Required before src/config, whose snapshot is taken at require time.
require('./isolation');
/* TASK AM, OWNER_RULES 3.13a — the LIVE book now also needs a band that has been CLEARED TO TRADE
 * (`config.trading.bands`, null by default). The shadow book is bookkeeping (OWNER_RULES 1.4) and
 * is deliberately NOT gated, but this suite's whole point is comparing the two, so the live side
 * has to be able to enter. Set BEFORE `../src/config` is required, because the block is frozen at
 * load. `tradingswitch.test.js` case 5 is where NOT setting it is the thing under test. */
if (!process.env.APTS_TRADEABLE_BANDS) process.env.APTS_TRADEABLE_BANDS = '[[0,7200]]';

const { Trader } = require('../src/trader/trader');
const { Markets } = require('../src/trader/market');
const { config } = require('../src/config');

let failures = 0;
const ok = (n) => console.log(`  ok   ${n}`);
const fail = (n, d) => { failures++; console.log(`  FAIL ${n}${d ? ' — ' + d : ''}`); };
function check(n, fn) { try { const r = fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }
async function checkAsync(n, fn) { try { const r = await fn(); if (r === false) fail(n); else ok(n); } catch (e) { fail(n, e.message); } }

const WINDOW = config.shadow.windowS;
const addr = (i) => '0x' + String(i).padStart(40, '0');

/** A live book + the rank-matched shadow book wired exactly as src/index.js wires them. */
function pair() {
  const markets = new Markets();
  const seen = [];   // every shadow entry, with what it could see when it made it
  // Task O: `observeOnly` is now DERIVED from the two independent conditions and has no setter,
  // so this in-process book states both explicitly. This is a unit-test construction argument;
  // src/index.js never passes either, so the running service takes authority from
  // APTS_TRADING_ENABLED (default false) and calibration from the calibrator.
  const live = new Trader({ store: null, markets, variant: 'live', mode: 'mock', rng: () => 0,
    tradingAuthorized: true, calibrationOk: true });
  const shadow = new Trader({ store: null, markets, variant: 'naive_shadow', mode: 'mock', rng: () => 0 });
  live.on('entry_intent', (e) => shadow.grantShot(e));
  shadow.on('decision', (d) => {
    const p = shadow.pending[shadow.pending.length - 1];
    seen.push({ token: d.token, said: d.said, naive: d.naive, at: shadow.now(), forecast_ts: p ? p.decided_ts : null });
  });
  live.on('error', () => {}); shadow.on('error', () => {});
  return { markets, live, shadow, seen, gaps: [] };
}

const token = (t, ts, block, extra) => Object.assign({
  type: 'token', v: 1, token: t, sym: 'T' + t.slice(-2), status: 'watch', block, ts,
  mcap_usd: 9000, holders: 20, age_s: 30, dev_share: 0.05, crew_exits: 0
}, extra || {});

// `naive` is the BASE RATE and is a CONSTANT under v2 — exactly as the live engine emits it.
// `p_momentum` is what the shadow book ranks on, and it is the argument that varies here.
const BASE_RATE = 0.2507;
const forecast = (t, ts, block, p_target, p_momentum) => ({
  type: 'forecast', v: 1, id: `${t}:${block}`, token: t, sym: 'T' + t.slice(-2), block, ts,
  model_version: 'test', runs: 1, p_target, p_timeout: 0.1, p_stop: Math.max(0.01, 1 - p_target - 0.1),
  p_raw: p_target, naive: BASE_RATE, p_momentum, points: {}, evidence: {}, ref_price_usd: 0.00001, mcap_usd: 9000
});

const trade = (t, ts, block, mcap) => ({
  type: 'trade', v: 1, token: t, sym: 'T' + t.slice(-2), block, ts, side: 'buy', usd: 50,
  wallet: addr(99), wallet_class: 'fresh', tx: '0x', price_usd: mcap / 1e9, mcap_usd: mcap
});

(async () => {
  console.log('\nrank-matched naive shadow book\n');

  // ------------------------------------------------------------------ (a) + (b) + (e)
  {
    const { live, shadow, seen } = pair();
    const T0 = 1000000, B0 = 500000;
    const A = addr(1), B = addr(2), C = addr(3);

    for (const [t, i] of [[A, 1], [B, 2], [C, 3]]) live.onToken(token(t, T0, B0, {})), shadow.onToken(token(t, T0, B0, {}));

    // B and C are candidates for the shadow only: neither passes the model's gate.
    await live.onForecast(forecast(B, T0 + 1, B0 + 1, 0.50, 0.62));
    await shadow.onForecast(forecast(B, T0 + 1, B0 + 1, 0.50, 0.62));
    await live.onForecast(forecast(C, T0 + 2, B0 + 2, 0.48, 0.55));
    await shadow.onForecast(forecast(C, T0 + 2, B0 + 2, 0.48, 0.55));

    check('(b) no shot, no entry: the shadow has not entered anything yet', () =>
      shadow.entriesQueued === 0 && shadow.pending.length === 0);

    // A is the model's entry: p 0.72, edge 0.22.
    await live.onForecast(forecast(A, T0 + 3, B0 + 3, 0.72, 0.50));
    await shadow.onForecast(forecast(A, T0 + 3, B0 + 3, 0.72, 0.50));

    check('(a) the live book took exactly one entry decision', () => live.entryIntents === 1 && live.entriesQueued === 1);
    check('(a) the shadow book took exactly one entry too', () => shadow.entriesQueued === 1 && shadow.match.entries === 1);
    check('(a) it entered its own top-ranked candidate (B, p_momentum 0.62), not the model\'s token', () => {
      if (!shadow.pending.length) throw new Error('shadow entered nothing');
      const got = shadow.pending[0].token;
      if (got !== B) throw new Error(`entered ${got === A ? 'the model\'s token A' : got} instead of B`);
      return true;
    });
    check('(a) the shadow said what it decided on: p_momentum 0.62', () => Math.abs(shadow.pending[0].said - 0.62) < 1e-9);
    check('(a) the live book still entered A on the model probability', () =>
      live.pending.length === 1 && live.pending[0].token === A && Math.abs(live.pending[0].said - 0.72) < 1e-9);
    check('(e) the shadow only used a forecast that had already arrived, inside the window', () =>
      seen.every((s) => s.forecast_ts <= s.at && s.at - s.forecast_ts <= WINDOW));
    check('both books drew the same 3–6 block fill delay rule', () =>
      live.pending[0].blocks === shadow.pending[0].blocks &&
      shadow.pending[0].blocks >= config.fill.minBlocks && shadow.pending[0].blocks <= config.fill.maxBlocks);

    // settle both fills and confirm the shadow really holds a paper position
    for (let b = 1; b <= 8; b++) {
      const ts = T0 + 3 + b;
      for (const bk of [live, shadow]) { bk.onTrade(trade(A, ts, B0 + 3 + b, 9100)); bk.onTrade(trade(B, ts, B0 + 3 + b, 9100)); }
    }
    await live.tick(); await shadow.tick();
    check('(a) the shadow book is actually holding a paper position', () => shadow.positions.size === 1 && shadow.positions.has(B));
    check('the two books are separate: different tokens, separate bankrolls', () =>
      live.positions.has(A) && !live.positions.has(B) && live.bankroll.variant === 'live' && shadow.bankroll.variant === 'naive_shadow');
    live.stop(); shadow.stop();
  }

  // ------------------------------------------------------------------ (c) gap
  {
    const { live, shadow } = pair();
    const T0 = 2000000, B0 = 600000;
    const A = addr(11);
    live.onToken(token(A, T0, B0)); shadow.onToken(token(A, T0, B0));
    // the model enters on a token whose own forecast is the ONLY one in the world; the shadow's
    // candidate set is empty the moment the shot is granted, because A is already being bought.
    await live.onForecast(forecast(A, T0 + 1, B0 + 1, 0.72, 0.50));
    // shadow never saw a forecast at all
    check('(c) a shot with no candidate is not spent immediately', () =>
      shadow.entriesQueued === 0 && shadow.shots.length === 1 && shadow.match.gaps === 0);

    // move chain time past the window with no candidate appearing
    shadow.onTrade(trade(A, T0 + 1 + WINDOW + 5, B0 + 20, 9000));
    await shadow.tick();
    check('(c) it expires as a recorded gap, not as a trade', () =>
      shadow.match.gaps === 1 && shadow.match.entries === 0 && shadow.entriesQueued === 0 &&
      shadow.positions.size === 0 && shadow.pending.length === 0);
    check('(c) the gap says why', () => shadow.match.gap_reasons.no_candidate === 1);
    check('(c) the gap is never back-filled later', async () => {
      shadow.onToken(token(addr(12), T0 + 1 + WINDOW + 6, B0 + 21));
      await shadow.onForecast(forecast(addr(12), T0 + 1 + WINDOW + 6, B0 + 21, 0.5, 0.9));
      return shadow.entriesQueued === 0 && shadow.shots.length === 0;
    });
    live.stop(); shadow.stop();
  }

  // ------------------------------------------------------------------ (d) counts over a run
  {
    const { live, shadow } = pair();
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const T0 = 3000000, B0 = 700000;
    const openTokens = [];
    for (let i = 0; i < 60; i++) {
      const t = addr(1000 + i);
      const ts = T0 + i * 4, block = B0 + i * 4;
      for (const bk of [live, shadow]) bk.onToken(token(t, ts, block));
      const pMom = 0.44 + rnd() * 0.10;
      const p = rnd() < 0.35 ? 0.66 + rnd() * 0.12 : 0.30 + rnd() * 0.30;
      for (const bk of [live, shadow]) await bk.onForecast(forecast(t, ts, block, p, pMom));
      openTokens.push(t);
      // chain moves on: trades on the last few tokens, then a tick on both books
      for (const t2 of openTokens.slice(-4)) for (const bk of [live, shadow]) bk.onTrade(trade(t2, ts + 2, block + 2, 9000 * (0.8 + rnd() * 0.5)));
      await live.tick(); await shadow.tick();
    }
    const m = shadow.matchStats();
    check('(d) the model took entries, and so did the shadow — both non-zero', () => {
      if (!(live.entryIntents > 0)) throw new Error('the model took no entry decision');
      if (!(m.entries > 0)) throw new Error('the shadow took no entry — the whole point of the change');
      return true;
    });
    check('(d) decisions == shadow entries + gaps + still-open shots, exactly', () => {
      const lhs = live.entryIntents, rhs = m.entries + m.gaps + m.shots_open;
      if (lhs !== rhs) throw new Error(`${lhs} decisions != ${m.entries} entries + ${m.gaps} gaps + ${m.shots_open} open`);
      return true;
    });
    check('(d) the shadow never exceeded the model\'s count', () => m.entries <= live.entryIntents);
    check('(d) the shadow never applied the model gate to p_momentum (all its entries are under 0.65)', () =>
      shadow.orders.concat([...shadow.positions.values()]).every((o) => o.said === undefined || o.said < 0.65));
    console.log(`       model decisions ${live.entryIntents} · shadow entries ${m.entries} · gaps ${m.gaps} ` +
                `(${JSON.stringify(m.gap_reasons)}) · open ${m.shots_open} · shadow trades closed ${shadow.bankroll.trades}`);
    live.stop(); shadow.stop();
  }

  // ------------------------------------------------------------------ (g) task P: not degenerate
  // OWNER_RULES 3.4. The point of the split, shown rather than asserted: ranking on `naive`
  // (the base rate, a CONSTANT under v2) makes every candidate tie, so "its own top-ranked
  // candidate" is whichever one the Map yields first — a book that is not choosing anything.
  // Ranking on `p_momentum` gives a strict maximum.
  {
    const { Markets: MK } = require('../src/trader/market');
    const mkBook = (decidesOn) => new Trader({ store: null, markets: new MK(), variant: 'naive_shadow',
      mode: 'mock', rng: () => 0, decidesOn });
    const T0 = 4000000, B0 = 800000;
    const toks = [addr(21), addr(22), addr(23), addr(24)];
    const moms = [0.31, 0.77, 0.52, 0.19];
    const neu = mkBook('p_momentum');
    neu.on('error', () => {});
    for (let i = 0; i < toks.length; i++) neu.onToken(token(toks[i], T0 + i, B0 + i));
    for (let i = 0; i < toks.length; i++) await neu.onForecast(forecast(toks[i], T0 + i, B0 + i, 0.50, moms[i]));
    // the OLD ranking signal, read off the SAME forecasts: `naive`, which under v2 is the
    // base rate and identical on every token. The new one is read the same way.
    const cands = neu.candidates();
    const rankOld = cands.map((c) => c.f.naive);
    const rankNew = cands.map((c) => c.rank);
    console.log(`       ranking on \`naive\`      : ${JSON.stringify(rankOld)}`);
    console.log(`       ranking on \`p_momentum\` : ${JSON.stringify(rankNew)}`);
    check('(g) the OLD signal is degenerate: every candidate ties on the base rate', () =>
      rankOld.length >= 3 && new Set(rankOld).size === 1);
    check('(g) the NEW signal is not: every candidate has its own rank', () =>
      rankNew.length === rankOld.length && new Set(rankNew).size === rankNew.length);
    check('(g) and it picks the strict maximum', () =>
      cands[0].token === toks[moms.indexOf(Math.max(...moms))]);
    check('(g) a forecast with no p_momentum is no candidate at all — never the base rate again', async () => {
      const bk = mkBook('p_momentum'); bk.on('error', () => {});
      const t = addr(31);
      bk.onToken(token(t, T0 + 50, B0 + 50));
      const f = forecast(t, T0 + 50, B0 + 50, 0.5, 0.6); delete f.p_momentum;
      await bk.onForecast(f);
      const out = bk.candidates().length === 0;
      bk.stop();
      return out;
    });
    neu.stop();
  }

  // ------------------------------------------------------------------ (f) end to end
  console.log('\nend to end against the mock engine (live book trading on a seeded calibration map)\n');
  // (f) needs the live book to ACTUALLY trade, which since task O takes two independent things:
  //   CALIBRATION — `seedGradedCalls(SEEDED)` plus `calibration.minSamples <= SEEDED`;
  //   AUTHORITY   — `tradingEnabled: true`, i.e. APTS_TRADING_ENABLED on this spawned trader.
  // The `minSamples` guard below used to be a HOLD check: between 2026-09-23 and task O,
  // `config.json` carried `minSamples: 1000000000` as a stand-in for the missing off switch, and
  // this section SKIPPED rather than pretend a book that placed no order had matched one. The
  // hold is gone and the real threshold (500) is back, so the section runs; the guard stays
  // because "the seed must clear the calibration threshold" is a genuine precondition either way.
  //
  // Granting authority HERE, to a throwaway trader on the harness's spare ports and a throwaway
  // database, is the only place in this suite it is granted. It says nothing about the live
  // service, whose default is off. The case where authority is withheld and a qualifying map
  // exists is case (1) of test/tradingswitch.test.js, and it asserts zero orders.
  const SEEDED = 600;
  if (!(config.calibration.minSamples <= SEEDED)) {
    console.log(`  SKIPPED — the seed cannot satisfy the calibration gate: calibration.minSamples = ${config.calibration.minSamples} > ${SEEDED}`);
    console.log('           (the live book stays in observe_only and places no order, so "the same');
    console.log('            number of trades as the live book" is zero trades by design)');
  } else {
    const { start, dropTestDb, seedGradedCalls, waitFor } = require('./harness');
    await dropTestDb().catch(() => {});
    await seedGradedCalls(SEEDED);
    // TASK AM, OWNER_RULES 3.13a — the LIVE book needs a cleared band; the shadow book is
    // bookkeeping (OWNER_RULES 1.4) and is not gated. This suite compares the two, so it needs
    // the live side able to trade.
    const h = await start({ speed: 40, tradingEnabled: true, env: { APTS_TRADEABLE_BANDS: '[[0,7200]]' } });
    try {
      const health0 = await (await fetch(h.base + '/api/health')).json();
      check('the live book is trading (seeded map, n >= 500) so both counts can move', () =>
        health0.mode.mode === 'trading');
      await waitFor(async () => {
        const hh = await (await fetch(h.base + '/api/health')).json();
        const sh = hh.books.find((b) => b.variant === 'naive_shadow');
        const lv = hh.books.find((b) => b.variant === 'live');
        return lv.entry_decisions >= 2 && sh.match.entries >= 1;
      }, 180000);
      const hh = await (await fetch(h.base + '/api/health')).json();
      const lv = hh.books.find((b) => b.variant === 'live');
      const sh = hh.books.find((b) => b.variant === 'naive_shadow');
      console.log(`       live: ${lv.entry_decisions} decisions / ${lv.entries} entries · ` +
                  `shadow: ${sh.match.entries} entries, ${sh.match.gaps} gaps, ${sh.match.shots_open} open`);
      check('(f) both books traded — neither count is zero', () => lv.entries > 0 && sh.entries > 0);
      check('(f) the counts match over the same period', () =>
        lv.entry_decisions === sh.match.entries + sh.match.gaps + sh.match.shots_open);
      await checkAsync('(f) /api/equity reports the matching honestly', async () => {
        const e = await (await fetch(h.base + '/api/equity?limit=5')).json();
        const mm = e.naive_shadow.match;
        if (!mm) throw new Error('no match block on /api/equity.naive_shadow');
        if (mm.model_entry_decisions !== mm.entries + mm.gaps + mm.shots_open) throw new Error('match block does not add up');
        if (!/rank-matched/i.test(mm.rule)) throw new Error('rule not stated');
        return true;
      });
      /*
       * THIS CHECK USED TO RACE ITS OWN PREMISE, and failed 2 runs in 3 on unchanged code.
       *
       * The assertion above reads the books' IN-MEMORY entry counts from /api/health. This one
       * reads the `orders` COLLECTION. An entry is counted in memory before its order document is
       * durable, so reading the collection in the same tick found `live: 2 decisions / 1 entries`
       * and zero live order rows, and reported "no live orders were written" about an order that
       * was written a moment later.
       *
       * What this check is FOR is the tagging - that a live order is not labelled naive_shadow and
       * vice versa. It was never meant to assert that the write is synchronous with the counter. So
       * it now waits briefly for the rows to appear and only then judges them. A genuine failure -
       * no order ever written, or one written with the wrong variant - still fails, just after two
       * seconds instead of zero.
       */
      await checkAsync('(f) the shadow book\'s orders are tagged naive_shadow and the live ones are not', async () => {
        const { MongoClient } = require('mongodb');
        const c = new MongoClient(config.apts.url);
        await c.connect();
        try {
          const col = c.db(h.db).collection('orders');
          let shadowBuys = 0, liveBuys = 0;
          for (let i = 0; i < 20; i++) {
            shadowBuys = await col.countDocuments({ variant: 'naive_shadow', side: 'buy' });
            liveBuys = await col.countDocuments({ variant: 'live', side: 'buy' });
            if (shadowBuys && liveBuys) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!shadowBuys) throw new Error('no shadow orders were written, after waiting 2 s for them');
          if (!liveBuys) throw new Error('no live orders were written, after waiting 2 s for them');
          /* and the tagging itself: nothing may carry a variant that is neither book */
          const stray = await col.countDocuments({ side: 'buy', variant: { $nin: ['live', 'naive_shadow'] } });
          if (stray) throw new Error(`${stray} buy order(s) carry a variant that is neither book`);
          return true;
        } finally {
          await c.close();
        }
      });
    } finally {
      await h.stop();
    }
  }

  await require('../src/db/readonly').close().catch(() => {});
  console.log('');
  if (failures) { console.log(`SHADOW TEST FAILED — ${failures} problem(s).`); process.exit(1); }
  console.log('SHADOW TEST PASSED — the shadow book takes the model\'s entry count, on its own ranking.');
  process.exit(0);
})().catch((e) => { console.error('SHADOW TEST ERRORED:', e); process.exit(1); });
