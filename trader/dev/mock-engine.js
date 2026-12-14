'use strict';
/**
 * APTS mock engine — development stand-in for task C1's real engine.
 *
 *   node dev/mock-engine.js            (or: npm run mock-engine)
 *
 * It speaks CONTRACT v1.1 §2 on ws://127.0.0.1:7811 (token, trade, forecast, feed, agent_stats,
 * funnel), accepts the §2b `calibration` message, and serves a mock `GET /outcome` on
 * http://127.0.0.1:7920 that matches task B's spec exactly (B's own service owns 7820) —
 *     GET /outcome?token=&block=&kind=   (horizon fixed at 300 s, 202 + retry_after_s while it
 *     has not elapsed, 200 + the CONTRACT §1 `token_outcomes` document once it has)
 * — so grading is exercised before task B is live and the swap stays a config flag.
 *
 * The dynamics are ported from web/mockup/index.html ("APTS mock engine") so the numbers behave
 * realistically. Nothing here touches any database.
 *
 * Env:
 *   MOCK_SPEED=<n>   simulated seconds per real second (default 1). Tests use 20-40 so a
 *                    300 s grading horizon elapses in seconds.
 *   MOCK_SEED=<n>    deterministic seed.
 *   MOCK_TOKENS=<n>  how many tokens stay live at once (default 3).
 *   MOCK_FORECAST_PER_TRADE=1
 *                    re-forecast on every trade of a token, the way the real engine does when
 *                    evidence arrives. Off by default (the mock re-forecasts every 5 s); set it
 *                    to reproduce the real engine's forecast rate, e.g. for dev/measure-relay.js.
 */
const http = require('http');
const { WebSocketServer } = require('ws');
const path = require('path');
const { config } = require(path.resolve(__dirname, '../src/config'));

const SPEED = Number(process.env.MOCK_SPEED || 1);
const SEED = Number(process.env.MOCK_SEED || config.mock.seed);
const WS_PORT = Number(process.env.MOCK_ENGINE_PORT || config.mock.enginePort);
const OUTCOME_PORT = Number(process.env.MOCK_OUTCOME_PORT || config.mock.outcomePort);
const HORIZON_S = config.grading.horizonS;
const LIVE_TOKENS = Number(process.env.MOCK_TOKENS || 3);
const FORECAST_PER_TRADE = process.env.MOCK_FORECAST_PER_TRADE === '1';
const MODEL_VERSION = 'v1.3-mock';
const SUPPLY = 1e9;

// ---------------------------------------------------------------- deterministic rng
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const pick = (a) => a[Math.floor(rnd() * a.length)];
const hex = (n) => { let s = ''; for (let i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(rnd() * 16)]; return s; };
const addr = () => '0x' + hex(40);
const txh = () => '0x' + hex(64);
const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;

// ---------------------------------------------------------------- world
const WALLET_CLASSES = ['crew', 'tier3', 'fresh', 'flipper', 'unscored'];
const CLS = {
  crew:     { lo: 150, hi: 480 },
  tier3:    { lo: 60,  hi: 180 },
  fresh:    { lo: 8,   hi: 60  },
  flipper:  { lo: 30,  hi: 200 },
  unscored: { lo: 5,   hi: 240 }
};
const SYMS = ['TST1', 'TRNPLT', 'MOSS', 'IFXM', 'MN', 'AGENTOCHI', 'SD', 'JUMPERCAT', 'PRSFI',
  'BALLBALL', 'ARCHPONS', 'FIBO', 'KOI', 'MOTH', 'PLUM', 'EEL', 'WREN', 'SABLE', 'BRINE', 'DUSK'];
const NAMES = { KOI: 'Koi Pond', MOTH: 'Mothlight', PLUM: 'Plum Street', MOSS: 'Moss',
  TRNPLT: 'Turnplate', MN: 'Moon Night', SD: 'Sand Dollar', FIBO: 'Fibo' };

// a small stable cast of crew wallets, as on the real chain (see DATA_FACTS "background crew")
const CREW_WALLETS = ['0x' + hex(40), '0x' + hex(40), '0x' + hex(40), '0x' + hex(40)];
const CREW_IDS = ['crew_' + hex(12), 'crew_' + hex(12)];

/* SIMULATOR CONSTANTS, and nothing else. These used to be `config.curve.virtualQuoteUsd` and
 * `config.curve.baseMcapUsd`, which the trader ALSO priced real paper fills on — task AW deleted
 * that key because the contracts contradict it (M0 = V, and V varies across real pools by four
 * orders of magnitude; see src/trader/curveparams.js). They live here now, where they only ever
 * shape an invented market on an invented chain and can never reach a priced order. */
const V_QUOTE = 1800;   // virtual quote reserve (USD), mock market only
const M0 = 1800;        // mcap at zero real reserve; M0 = V, as the real contracts have it

const S = {
  simT: 0,
  wall0: Math.floor(Date.now() / 1000),
  block: 69885969,
  tokens: new Map(),        // token -> state
  history: new Map(),       // token -> [{block, ts, price}]
  symIdx: 0,
  funnel: { launched_1h: 912, pregate_1h: 214, forecast_1h: 61, traded_1h: 9 },
  act: { scout: [], crew: [], wal: [], flow: [], sim: [] },
  sent: 0
};
const now = () => S.wall0 + S.simT;
const act = (a) => { if (S.act[a]) S.act[a].push(S.simT); };

// ---------------------------------------------------------------- transport
let wss = null;              // created in start() so requiring this file opens no port
let clients = 0;
const received = { calibration: [] };

function onConnection(ws) {
  clients++;
  log(`client connected (${clients})`);
  // replay the currently live tokens so a late subscriber is not blind
  for (const t of S.tokens.values()) if (t.status === 'watch') ws.send(JSON.stringify(tokenMsg(t)));
  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
    if (m && m.type === 'calibration') {
      // CONTRACT v1.1 §2b: { version, fitted_at, n, map: { x: [...], y: [...] } }
      const x = (m.map && m.map.x) || [];
      const y = (m.map && m.map.y) || [];
      const wellFormed = Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.length >= 2;
      const applied = wellFormed && Number(m.n) >= 500;      // below 500 -> stored, identity used
      received.calibration.push({ ts: now(), version: m.version, fitted_at: m.fitted_at, n: m.n,
        knots: x.length, well_formed: wellFormed, applied });
      log(`calibration map from the trader: version=${m.version} n=${m.n} knots=${x.length} ` +
        `${wellFormed ? '' : 'MALFORMED '}${applied ? 'applied' : 'stored, identity in use (n<500)'}`);
      ws.send(JSON.stringify({ type: 'calibration_ack', v: 1, ts: now(),
        accepted: wellFormed, applied, n: m.n, version: m.version }));
    }
  });
  ws.on('close', () => { clients--; });
  ws.on('error', () => {});
}

function broadcast(msg) {
  msg.v = 1;
  const s = JSON.stringify(msg);
  S.sent++;
  if (!wss) return;
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}
function log(s) { console.log(`[mock-engine ${new Date().toISOString().slice(11, 19)}] ${s}`); }

// ---------------------------------------------------------------- curve maths
const mcapOf = (t) => M0 * Math.pow((V_QUOTE + t.R) / V_QUOTE, 2);
const priceOf = (t) => mcapOf(t) / SUPPLY;
const reserveFor = (mcap) => V_QUOTE * (Math.sqrt(mcap / M0) - 1);

// ---------------------------------------------------------------- token lifecycle
function newToken() {
  let sym = null;
  for (let g = 0; g < 60; g++) {
    const b = SYMS[S.symIdx++ % SYMS.length];
    const cand = g > SYMS.length - 1 ? b + (g - SYMS.length + 2) : b;
    if (![...S.tokens.values()].some((x) => x.sym === cand)) { sym = cand; break; }
  }
  if (!sym) sym = 'T' + hex(3).toUpperCase();

  const mcap = 6000 + rnd() * 7000;
  const naive = 0.44 + rnd() * 0.10;
  const spread = 0.02 + rnd() * 0.10;
  const w = [rnd() * 0.4 - 0.15, rnd(), rnd(), rnd()];
  const ws = w.reduce((a, b) => a + Math.abs(b), 0) || 1;

  const t = {
    token: addr(), sym, name: NAMES[sym.replace(/\d+$/, '')] || sym,
    deployer: addr(),
    creation_kind: rnd() < 0.8 ? 'mint_to_contract' : 'mint_to_eoa',
    born: S.simT, block0: S.block,
    R: reserveFor(mcap),
    holders: 10 + Math.floor(rnd() * 18),
    dev_share: r4((3 + Math.floor(rnd() * 14)) / 100),
    crew_exits: 0,
    naive,
    pMomentum: 0.10 + rnd() * 0.70,
    k: { scout: spread * w[0] / ws, crew: spread * w[1] / ws, wal: spread * w[2] / ws, flow: spread * w[3] / ws },
    followExp: Math.floor(rnd() * 3), followIn: 0,
    depPrior: Math.floor(rnd() * 6), depGrad: 0,
    rate: 0.7 + rnd() * 0.8, flowBias: -0.24 + rnd() * 0.30,
    crewPresent: rnd() < 0.45, crewId: pick(CREW_IDS),
    dumping: 0, status: 'watch', watchSince: S.simT,
    lastForecast: 0, forecastN: 0, refPrice: mcap / SUPPLY, refBlock: S.block
  };
  if (t.depPrior > 2 && rnd() < 0.3) t.depGrad = 1;

  S.tokens.set(t.token, t);
  S.history.set(t.token, [{ block: S.block, ts: now(), price: priceOf(t) }]);
  S.funnel.pregate_1h++;
  S.funnel.forecast_1h++;
  act('scout'); act('crew');

  broadcast(tokenMsg(t));
  feed('scout', t, `Passed the pre-gate at $${Math.round(mcapOf(t)).toLocaleString('en-US')} with ${t.holders} holders. ` +
    (t.depPrior ? `Deployer launched ${t.depPrior} token${t.depPrior === 1 ? '' : 's'} before, ${t.depGrad} graduated.` : 'Deployer has no earlier tokens.'));
  emitForecast(t);
  return t;
}

function tokenMsg(t) {
  return {
    type: 'token', token: t.token, sym: t.sym, name: t.name,
    status: t.status === 'dropped' ? 'dropped' : 'watch',
    block: S.block, ts: now(), mcap_usd: r2(mcapOf(t)), holders: t.holders,
    age_s: r2(S.simT - t.born), dev_share: t.dev_share, crew_exits: t.crew_exits,
    deployer: t.deployer, creation_kind: t.creation_kind
  };
}

function feed(agent, t, text, points) {
  act(agent === 'trader' ? 'sim' : agent);
  const m = { type: 'feed', agent, token: t ? t.token : null, sym: t ? t.sym : null,
    ts: now(), block: S.block, text };
  if (points !== undefined) m.points = r4(points);
  broadcast(m);
}

function emitTrade(t, cls, buy, usd) {
  if (buy) t.R += usd * 0.99; else t.R = Math.max(1, t.R - usd);
  const wallet = cls === 'crew' ? pick(CREW_WALLETS) : addr();
  // v1.1: state the price and market cap at this trade so the UI rings land exactly.
  const msg = { type: 'trade', token: t.token, sym: t.sym, block: S.block, ts: now(),
    side: buy ? 'buy' : 'sell', usd: r2(usd), wallet, wallet_class: cls, tx: txh(),
    price_usd: priceOf(t), mcap_usd: r2(mcapOf(t)) };
  if (cls === 'crew') msg.crew_id = t.crewId;
  broadcast(msg);
  record(t);

  if (buy && (cls === 'tier3' || rnd() < 0.6)) t.holders++;
  let d = 0, own = 'flow', note = null;
  if (cls === 'tier3' && buy) {
    own = 'wal';
    if (t.followIn < t.followExp) { t.followIn++; d = 0.03; note = `A tier-3 wallet bought $${Math.round(usd)} — ${t.followIn} of ${t.followExp} expected followers are in.`; }
    else d = 0.004;
  } else if (cls === 'crew') {
    own = 'crew';
    if (buy) d = 0.01;
    else { t.crew_exits++; d = -0.065; note = `Crew exit: sold $${Math.round(usd)}. Early-crew exits came before the stop on most past launches.`; }
  } else if (cls === 'fresh') d = buy ? 0.004 : -0.002;
  else if (cls === 'flipper') d = buy ? -0.002 : -0.003;

  if (t.status === 'watch') t.k[own] += d;
  act('flow'); act('sim'); if (buy) act('wal'); if (cls === 'crew') act('crew');
  if (note) feed(own === 'wal' ? 'wal' : own, t, note, d);
  // the real engine re-forecasts when evidence arrives; reproduce that rate on demand
  if (FORECAST_PER_TRADE && t.status === 'watch') { t.lastForecast = S.simT; emitForecast(t); }
}

function record(t) {
  const h = S.history.get(t.token);
  if (!h) return;
  h.push({ block: S.block, ts: now(), price: priceOf(t) });
  if (h.length > 20000) h.splice(0, 5000);
}

// ---------------------------------------------------------------- forecasts
const momentum = (t) => clamp(0.25 * (priceOf(t) / t.refPrice - 1), -0.08, 0.08);

function forecastNumbers(t) {
  // cumulative calibrated probabilities, then points = consecutive differences (CONTRACT §2)
  const naive = clamp(t.naive, 0.03, 0.96);
  const cum = [naive];
  cum.push(clamp(cum[0] + t.k.scout, 0.02, 0.97));
  cum.push(clamp(cum[1] + t.k.crew, 0.02, 0.97));
  cum.push(clamp(cum[2] + t.k.wal, 0.02, 0.97));
  cum.push(clamp(cum[3] + t.k.flow + momentum(t), 0.02, 0.97));
  const points = {
    scout: cum[1] - cum[0], crew: cum[2] - cum[1],
    wal: cum[3] - cum[2], flow: cum[4] - cum[3]
  };
  const p_target = cum[4];
  const p_stop = clamp((1 - p_target) * (0.62 + 0.1 * rnd()), 0.01, 0.95);
  const p_timeout = clamp(1 - p_target - p_stop, 0.01, 0.95);
  return { naive, p_target, p_stop, p_timeout, points, p_raw: clamp(p_target * 1.04, 0.02, 0.99) };
}

/** 220 sampled paths whose outcome mix matches p_target/p_stop/p_timeout by construction. */
function samplePaths(n, p_target, p_stop, p_timeout) {
  const dt_s = []; for (let s = 0; s <= HORIZON_S; s += 15) dt_s.push(s);
  const nT = Math.round(n * p_target);
  const nS = Math.round(n * p_stop);
  const nO = n - nT - nS;
  const kinds = [].concat(Array(Math.max(0, nT)).fill('T'), Array(Math.max(0, nS)).fill('S'), Array(Math.max(0, nO)).fill('O'));
  const mult = [];
  for (const kind of kinds) {
    const end = kind === 'T' ? 1.5 + rnd() * 0.8 : kind === 'S' ? 0.5 - rnd() * 0.15 : 0.62 + rnd() * 0.82;
    const hitAt = kind === 'O' ? dt_s.length - 1 : 2 + Math.floor(rnd() * (dt_s.length - 3));
    const row = [];
    let m = 1;
    for (let i = 0; i < dt_s.length; i++) {
      if (i <= hitAt) {
        const target = 1 + (end - 1) * Math.pow(i / Math.max(1, hitAt), 1.35);
        m = target + (rnd() - 0.5) * 0.06 * Math.min(i, 4);
      } else {
        m = m + (rnd() - 0.5) * 0.05;
      }
      row.push(r4(clamp(m, 0.02, 6)));
    }
    if (kind === 'T') row[hitAt] = r4(Math.max(1.5, row[hitAt]));
    if (kind === 'S') row[hitAt] = r4(Math.min(0.5, row[hitAt]));
    mult.push(row);
  }
  return { dt_s, mult, outcome: kinds.join('') };
}

function emitForecast(t) {
  const f = forecastNumbers(t);
  t.forecastN++;
  t.lastP = f.p_target;
  const paths = samplePaths(220, f.p_target, f.p_stop, f.p_timeout);
  act('sim');
  broadcast({
    type: 'forecast',
    id: `${t.token}:${S.block}`, token: t.token, sym: t.sym, block: S.block, ts: now(),
    model_version: MODEL_VERSION, runs: 2000,
    p_target: r4(f.p_target), p_timeout: r4(f.p_timeout), p_stop: r4(f.p_stop),
    p_raw: r4(f.p_raw), naive: r4(f.naive),
    // task P: the momentum-only model the shadow book ranks on. The mock varies it per token
    // (the real one is v2 fitted on momentum alone); `naive` here stands in for the base rate.
    p_momentum: r4(t.pMomentum),
    points: { scout: r4(f.points.scout), crew: r4(f.points.crew), wal: r4(f.points.wal), flow: r4(f.points.flow) },
    evidence: {
      scout: { line: t.depPrior ? `Deployer launched ${t.depPrior} tokens before, ${t.depGrad} graduated.` : 'Deployer has no earlier tokens.', src: 'signals.token_deployed' },
      crew:  { line: t.crewPresent ? `${t.crewId} is in within the first blocks; not a background crew.` : 'No scored crew present in the first 20 blocks.', src: 'crews' },
      wal:   { line: `${t.followIn} of ${t.followExp} expected tier-3 followers are in.`, src: 'wallet_scores v2 · follow_edges' },
      flow:  { line: `Buy share ${Math.round((0.5 + t.flowBias) * 100)}% over the last 60 s.`, src: 'raw_swaps' }
    },
    ref_price_usd: priceOf(t), mcap_usd: r2(mcapOf(t)),
    paths
  });
}

// ---------------------------------------------------------------- outcome oracle (mock task B)
/**
 * Mock of task B's `GET /outcome`. Answers with the CONTRACT §1 `token_outcomes` shape.
 * Honest about what it does not know: unknown token / horizon not elapsed => ready:false.
 */
function computeOutcome(token, refBlock, horizonS, kind) {
  const h = S.history.get(token);
  if (!h || !h.length) return { ready: false, reason: 'unknown_token', retry_after_s: 30 };
  let refIdx = -1;
  for (let i = 0; i < h.length; i++) { if (h[i].block <= refBlock) refIdx = i; else break; }
  if (refIdx < 0) return { ready: false, reason: 'ref_block_before_history', retry_after_s: 30 };
  const ref = h[refIdx];
  const endTs = ref.ts + horizonS;
  const last = h[h.length - 1];
  const t = S.tokens.get(token);
  const stillLive = t && t.status !== 'retired';
  if (last.ts < endTs && stillLive) {
    return { ready: false, reason: 'horizon_not_elapsed', retry_after_s: Math.max(1, Math.ceil(endTs - last.ts)) };
  }
  const truncated = last.ts < endTs;

  let outcome = 'O', tHit = null, maxM = 1, minM = 1, endM = 1;
  for (let i = refIdx; i < h.length; i++) {
    if (h[i].ts > endTs) break;
    const m = h[i].price / ref.price;
    maxM = Math.max(maxM, m); minM = Math.min(minM, m); endM = m;
    if (outcome === 'O') {
      if (m >= 1.5) { outcome = 'T'; tHit = r2(h[i].ts - ref.ts); }
      else if (m <= 0.5) { outcome = 'S'; tHit = r2(h[i].ts - ref.ts); }
    }
  }
  return {
    ready: true,
    _id: `${token}:${refBlock}`, token, ref_block: refBlock, ref_price_usd: ref.price,
    ref_kind: kind || 'custom', horizon_s: horizonS,
    outcome, t_hit_s: tHit, max_mult: r4(maxM), min_mult: r4(minM), end_mult: r4(endM),
    priced: !truncated, graduated_during: false,
    window_truncated: truncated || undefined
  };
}

const REF_KINDS = new Set(['pregate', 'decision', 'crew_entry', 'custom']);

const outcomeServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('content-type', 'application/json');
  if (u.pathname === '/health') {
    return res.end(JSON.stringify({ ok: true, source: 'mock-engine', tokens: S.tokens.size, sim_t: r2(S.simT), speed: SPEED }));
  }
  if (u.pathname !== '/outcome') { res.statusCode = 404; return res.end(JSON.stringify({ error: 'not_found' })); }

  // Task B's spec: ?token=&block=&kind= — the 300 s horizon is fixed server-side, not a parameter.
  const token = u.searchParams.get('token');
  const block = Number(u.searchParams.get('block'));
  const kind = u.searchParams.get('kind') || 'custom';
  if (!token || !Number.isFinite(block)) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: 'token and block are required' }));
  }
  if (!REF_KINDS.has(kind)) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: `kind must be one of ${[...REF_KINDS].join('|')}` }));
  }

  const r = computeOutcome(token, block, HORIZON_S, kind);
  if (!r.ready) {
    res.statusCode = 202;
    return res.end(JSON.stringify({ retry_after_s: r.retry_after_s, reason: r.reason,
      token, ref_block: block, ref_kind: kind, horizon_s: HORIZON_S }));
  }
  delete r.ready;
  res.end(JSON.stringify(r));
});

// ---------------------------------------------------------------- simulation loop
const TICK_MS = 100;
let lastStats = 0, lastFunnel = 0, lastHealth = -999;

function step(dt) {
  S.simT += dt;
  S.block += Math.max(1, Math.round(dt * 10));

  if (rnd() < dt * 0.25) { S.funnel.launched_1h++; if (rnd() < 0.23) S.funnel.pregate_1h++; }
  if (rnd() < dt * 0.25) S.funnel.launched_1h = Math.max(1, S.funnel.launched_1h - 1);
  if (rnd() < dt * 0.058) S.funnel.pregate_1h = Math.max(1, S.funnel.pregate_1h - 1);
  if (rnd() < dt * 0.017) S.funnel.forecast_1h = Math.max(1, S.funnel.forecast_1h - 1);
  if (rnd() < dt * 0.0025) S.funnel.traded_1h = Math.max(1, S.funnel.traded_1h - 1);
  for (const k in S.act) { const a = S.act[k]; while (a.length && a[0] < S.simT - 60) a.shift(); }

  for (const t of S.tokens.values()) {
    if (t.status === 'retired') continue;
    const up = priceOf(t) / t.refPrice - 1;
    if (t.followIn < t.followExp && rnd() < dt * 0.02) emitTrade(t, 'tier3', true, 60 + rnd() * 120);
    if (!t.dumping && t.crewPresent && rnd() < dt * 0.0035) t.dumping = 3;
    if (t.dumping > 0) { t.dumping -= dt; if (rnd() < dt * 2) emitTrade(t, 'crew', false, 150 + rnd() * 300); }
    if (rnd() < t.rate * dt) {
      const cls = pick(['fresh', 'fresh', 'fresh', 'flipper', 'flipper', 'unscored', 'unscored',
        t.crewPresent && rnd() < 0.3 ? 'crew' : 'fresh']);
      let pb = cls === 'fresh' ? (up > 0.3 ? 0.5 : 0.76)
        : cls === 'flipper' ? (up > 0.12 ? 0.18 : 0.58)
        : cls === 'crew' ? (up > 0.22 ? 0.12 : 0.66)
        : (up > 0.25 ? 0.34 : 0.5);
      pb = clamp(pb + t.flowBias, 0.05, 0.95);
      const C = CLS[cls];
      emitTrade(t, cls, rnd() < pb, C.lo + Math.pow(rnd(), 2) * (C.hi - C.lo));
    }
    // a fresh forecast every ~5 simulated seconds while the token is live
    if (S.simT - t.lastForecast >= 5) { t.lastForecast = S.simT; if (t.status === 'watch') emitForecast(t); }
    // retire the token once its grading horizon is safely past
    if (S.simT - t.born > HORIZON_S * 2 + 60) {
      if (t.status !== 'retired') {
        t.status = 'dropped';
        broadcast(tokenMsg(t));
        t.status = 'retired';
      }
    } else if (S.simT - t.watchSince > 150 && t.status === 'watch' && (t.lastP || 0) < 0.4) {
      t.status = 'dropped';
      broadcast(tokenMsg(t));
      feed('sim', t, `Chance fell to ${Math.round((t.lastP || 0) * 100)}%. Passing. It will still be graded in five minutes.`);
    }
  }

  for (const [k, t] of [...S.tokens]) {
    if (t.status === 'retired' && S.simT - t.born > HORIZON_S * 5) { S.tokens.delete(k); S.history.delete(k); }
  }

  while ([...S.tokens.values()].filter((t) => t.status === 'watch').length < LIVE_TOKENS) newToken();

  if (S.simT - lastStats >= 5) {
    lastStats = S.simT;
    broadcast({ type: 'agent_stats', agent: 'scout', per_min: { reads: S.act.scout.length }, ts: now() });
    broadcast({ type: 'agent_stats', agent: 'crew',  per_min: { checks: S.act.crew.length }, ts: now() });
    broadcast({ type: 'agent_stats', agent: 'wal',   per_min: { reads: S.act.wal.length }, ts: now() });
    broadcast({ type: 'agent_stats', agent: 'flow',  per_min: { swaps: S.act.flow.length }, ts: now() });
    broadcast({ type: 'agent_stats', agent: 'sim',   per_min: { runs: S.act.sim.length }, ts: now() });
  }
  if (S.simT - lastFunnel >= 10) {
    lastFunnel = S.simT;
    broadcast({ type: 'funnel', launched_1h: S.funnel.launched_1h, pregate_1h: S.funnel.pregate_1h,
      forecast_1h: S.funnel.forecast_1h, traded_1h: S.funnel.traded_1h, ts: now() });
  }
  /* TASK AP — OWNER_RULES 6.17. The real engine broadcasts `chain_health` on every heartbeat
   * and the trader's /api/health `ok` is now a CONJUNCTION that freshness can veto. A mock
   * that never sent one would leave every suite that waits for `ok` waiting for ever — so the
   * mock says what a healthy engine says: the simulated chain is current.
   * `server_ts`, not `ts`: see engine/src/util/freshness.js for why that distinction is load
   * bearing on the browser's clock. */
  if (S.simT - lastHealth >= 5) {
    lastHealth = S.simT;
    const ht = now();
    broadcast({ type: 'chain_health', v: 1, server_ts: ht, block: S.block, head_ts: ht,
      head_ts_source: 'mock', data_age_s: 0, alert_threshold_s: 30,
      stale: false, unknown: false, label: null, healthy: true, tripped: null, why: null });
  }
}

let timer = null;

function start() {
  wss = new WebSocketServer({ port: WS_PORT, host: '127.0.0.1' });
  wss.on('connection', onConnection);
  outcomeServer.listen(OUTCOME_PORT, '127.0.0.1', () => {
    log(`mock /outcome on http://127.0.0.1:${OUTCOME_PORT}/outcome?token=..&ref_block=..&horizon_s=${HORIZON_S}`);
  });
  log(`CONTRACT v1 §2 websocket on ws://127.0.0.1:${WS_PORT} · speed ${SPEED}x · seed ${SEED}`);
  for (let i = 0; i < LIVE_TOKENS; i++) newToken();
  timer = setInterval(() => step((TICK_MS / 1000) * SPEED), TICK_MS);
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
  try { outcomeServer.close(); } catch (e) {}
  if (wss) { try { wss.close(); } catch (e) {} wss = null; }
}

if (require.main === module) {
  start();
  process.on('SIGINT', () => { stop(); process.exit(0); });
  process.on('SIGTERM', () => { stop(); process.exit(0); });
}

module.exports = { start, stop, computeOutcome, S, received };
