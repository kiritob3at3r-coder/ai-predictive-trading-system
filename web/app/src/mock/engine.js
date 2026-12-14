// The approved design's own simulation, moved here unchanged in behaviour and
// re-fitted to speak CONTRACT v1. It emits exactly the messages the trader will
// emit, so ?mock=1 exercises the same code path as the live stream.
//
// Nothing in this file runs in live mode.

const rnd = Math.random;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const pick = (a) => a[Math.floor(rnd() * a.length)];
const hex = (n) => { let s = ''; for (let i = 0; i < n; i++) s += '0123456789abcdef'[Math.floor(rnd() * 16)]; return s; };
const addr = () => '0x' + hex(40);
const txh = () => '0x' + hex(64);
const k$ = (usd) => '$' + (usd / 1000).toFixed(1) + 'K';
const pct = (x) => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(1) + '%';
const usdS = (x) => (x >= 0 ? '+$' : '−$') + Math.abs(x).toFixed(2);
const mmss = (t) => { t = Math.max(0, Math.floor(t)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };

const CLS = {
  crew:     { lo: 150, hi: 480 },
  tier3:    { lo: 60,  hi: 180 },
  fresh:    { lo: 8,   hi: 60  },
  flipper:  { lo: 30,  hi: 200 },
  unscored: { lo: 5,   hi: 240 }
};
const REAL_SYMS = ['TST1', 'TRNPLT', 'MOSS', 'IFXM', 'MN', 'AGENTOCHI', 'SD', 'JUMPERCAT', 'PRSFI', 'BALLBALL', 'ARCHPONS', 'FIBO'];
const REAL_NAMES = { TST1: 'Test One', TRNPLT: 'Turnplate', MOSS: 'Moss', IFXM: 'IFXM', MN: 'Moon Night', AGENTOCHI: 'Agentochi', SD: 'Sand Dollar', JUMPERCAT: 'Jumpercat', PRSFI: 'Parsifi', BALLBALL: 'Ballball', ARCHPONS: 'Archpons', FIBO: 'Fibo' };
const MODEL_VERSION = 'v1.3';
const DT_S = Array.from({ length: 21 }, (_, i) => i * 15); // 0,15,…,300 as in the contract

const M = {
  t: 0, t0: 0, block: 69885969, tokens: [], positions: [], pending: [], trades: [], calls: [], orders: [], feed: [],
  stats: { trades: 31, wins: 18, realized: 11.72, fees: 3.55 }, dayStart: 107.9,
  funnel: { dep: 912, pre: 214, fc: 61, tr: 9 },
  brier: 0.2118, graded: 1284,
  calib: [[0.45, 1106, 476], [0.55, 874, 454], [0.65, 402, 245], [0.74, 138, 97], [0.84, 21, 14]],
  symIdx: 0, crewAseen: 1873, proposalShown: false,
  act: { scout: [], crew: [], wal: [], flow: [], sim: [] }
};
let emit = () => {};
const ts = () => M.t0 + M.t;
const act = (a) => { if (M.act[a]) M.act[a].push(M.t); };

// ---- contract senders ------------------------------------------------------
// Two minutes of price before the token appears, sent as ordinary `token`
// messages with past timestamps — exactly what /api/state would replay.
function backfill(t, target) {
  let m = target * 0.8;
  const out = [];
  for (let i = 240; i >= 1; i--) {
    m += (target - m) * 0.03 + (Math.random() - 0.5) * target * 0.018;
    out.push({ type: 'token', v: 1, token: t.ca, sym: t.sym, name: t.name, status: 'watch',
      block: M.block - Math.round(i * 5), ts: ts() - i * 0.5, mcap_usd: m, holders: t.holders,
      age_s: Math.max(0, M.t - t.born - i * 0.5), dev_share: t.dev / 100, crew_exits: 0,
      deployer: t.deployer, creation_kind: t.creation_kind });
  }
  out.forEach(emit);
}

// The crowd that is already in when a token appears, replayed as ordinary
// `trade` messages with their real arrival times.
function backfillCrowd(t) {
  t.wallets.slice().sort((a, b) => a.t - b.t).forEach((w) => {
    const C = CLS[w.cls] || CLS.unscored;
    emit({ type: 'trade', v: 1, token: t.ca, sym: t.sym, block: M.block - Math.max(0, Math.round((M.t - w.t) * 10)),
      ts: M.t0 + w.t, side: 'buy', usd: C.lo + Math.pow(Math.random(), 2) * (C.hi - C.lo),
      wallet: w.a, wallet_class: w.cls, crew_id: w.cls === 'crew' ? (t.crewId || 'crew_F') : undefined, tx: txh(),
      price_usd: mc(t) / t.supplyK, mcap_usd: mc(t) });
  });
}

function sendToken(t) {
  emit({ type: 'token', v: 1, token: t.ca, sym: t.sym, name: t.name,
    status: t.status === 'dropped' ? 'dropped' : 'watch', block: M.block, ts: ts(),
    mcap_usd: mc(t), holders: t.holders, age_s: M.t - t.born,
    dev_share: t.dev / 100, crew_exits: t.crewFsold, deployer: t.deployer, creation_kind: t.creation_kind });
}
function sendFeed(agent, t, text, points) {
  if (M.act[agent]) act(agent);
  emit({ type: 'feed', v: 1, agent, token: t.ca, sym: t.sym, ts: ts(), block: M.block, text, points });
}
function sendFunnel() {
  emit({ type: 'funnel', v: 1, launched_1h: M.funnel.dep, pregate_1h: M.funnel.pre, forecast_1h: M.funnel.fc,
    traded_1h: M.funnel.tr, ts: ts() });
}
function sendAgentStats() {
  const per = { scout: { reads: M.act.scout.length }, crew: { reads: M.act.crew.length },
    wal: { checks: M.act.wal.length }, flow: { swaps: M.act.flow.length }, sim: { runs: M.act.sim.length * 2000 } };
  for (const a of Object.keys(per)) emit({ type: 'agent_stats', v: 1, agent: a, per_min: per[a], ts: ts() });
}
function sendBankroll() {
  emit({ type: 'bankroll', v: 1, equity: equityNow(), realized: M.stats.realized, fees: M.stats.fees,
    trades: M.stats.trades, wins: M.stats.wins, day_start_equity: M.dayStart, ts: ts(), started_ts: M.startedTs });
}
function sendAccuracy() {
  const bins = M.calib.map((c) => ({ lo: +(c[0] - 0.05).toFixed(2), hi: +(c[0] + 0.05).toFixed(2), n: c[1], hit: c[2] }));
  emit({ type: 'accuracy', v: 1, brier: M.brier, naive_brier: 0.243, skill: (0.243 - M.brier) / 0.243,
    graded_today: M.graded, bins, ts: ts() });
}
function sendPosition(p, status) {
  emit({ type: 'position', v: 1, token: p.ca, sym: p.sym, entry_price_usd: p.entryM / p.supplyK,
    entry_mcap_usd: p.entryM, entry_block: p.entryBlock, entry_ts: M.t0 + p.t0, said: p.said,
    mult: mcBySym(p.sym) / p.entryM, hi: p.hi, lo: p.lo, status, ts: ts() });
}

// ---- token model (unchanged from the design's engine) ----------------------
function mkToken(o) {
  const V = 1800, M0 = 3200;
  const t = { sym: o.sym, name: o.name, ca: o.ca || addr(), deployer: addr(), creation_kind: rnd() < 0.8 ? 'mint_to_contract' : 'mint_to_eoa',
    born: M.t - o.age, R: V * (Math.sqrt(o.m / M0) - 1), V, M0, supplyK: 1e6,
    bl: o.bl, k: { ...o.k }, holders: o.holders, followExp: o.followExp, followIn: o.followIn, crewFsold: 0, dumping: 0,
    dev: o.dev, depPrior: o.depPrior, depGrad: o.depGrad, rate: o.rate, flowBias: o.flowBias, status: 'watch', watchSince: M.t,
    refM: o.m, entryM: null, entryT: null, final: null, endT: null, wallets: [], lastFc: -99, lastFcP: -9, crewId: null };
  const c = o.crowd;
  const add = (cls, n, t0, t1) => { for (let i = 0; i < n; i++) t.wallets.push({ cls, a: addr(), t: t0 + (t1 - t0) * (i / Math.max(1, n)) + rnd() * 2 }); };
  add('crew', c[0], M.t - o.age, M.t - o.age + 1.2); add('tier3', c[1], M.t - o.age + 9, M.t - o.age * 0.5);
  add('fresh', c[2], M.t - o.age + 3, M.t - 2); add('flipper', c[3], M.t - o.age * 0.6, M.t - 3); add('unscored', c[4], M.t - o.age + 5, M.t - 5);
  if (c[0]) t.crewId = 'crew_F';
  return t;
}
const sumK = (k) => k.scout + k.crew + k.wal + k.flow;
const mc = (t) => t.M0 * Math.pow((t.V + t.R) / t.V, 2);
const mcBySym = (s) => { const t = M.tokens.find((x) => x.sym === s); return t ? mc(t) : 0; };
const refOf = (t) => t.entryM || t.refM;
const mom = (t) => clamp(0.25 * (mc(t) / refOf(t) - 1), -0.08, 0.08);
const prob = (t) => (t.final ? t.final.p : clamp(t.bl + sumK(t.k) + mom(t), 0.03, 0.96));
const equityNow = () => 100 + M.stats.realized + M.positions.reduce((a, p) => a + 5 * ((mcBySym(p.sym) / p.entryM || 1) * 0.98 - 1), 0);

// ---- evidence, exactly the design's sentences, from the engine's own state --
function findings(t) {
  const now = t.final ? t.endT : M.t;
  const rec = M.trades.filter((x) => x.sym === t.sym && x.t > now - 60);
  const buys = rec.filter((x) => x.buy).length, net = rec.reduce((a, x) => a + (x.buy ? x.amt : -x.amt), 0);
  const crewN = t.wallets.filter((w) => w.cls === 'crew').length;
  return {
    scout: { line: t.depPrior ? 'Deployer launched ' + t.depPrior + (t.depPrior === 1 ? ' token' : ' tokens') + ' before; ' + t.depGrad + ' reached graduation.' : 'First token from this deployer, on a common launchpad template.',
      src: 'signals.token_deployed, tokens.bytecode_sibling_count' },
    crew: { line: t.crewFsold ? 'Crew F has sold ' + t.crewFsold + ' times since launch.' : crewN ? crewN + ' Crew F wallets bought in the first 11 blocks. Crew A, which buys every launch, is ignored.' : 'Only Crew A is in. It buys nearly every launch, so it adds nothing.',
      src: 'signals.cluster_buy, funded_by' },
    wal: { line: t.followIn + ' of ' + t.followExp + ' expected tier-3 wallets are in. Median buyer hit rate ' + (29 + t.followIn * 4) + '%.',
      src: 'wallet_scores v2: tier, hit_rate, median_multiple' },
    flow: { line: rec.length ? rec.length + ' trades in the last minute, ' + Math.round(buys / rec.length * 100) + '% buys, ' + usdS(net).replace(/\.\d\d$/, '') + ' net.' : 'No trades in the last minute.',
      src: 'raw_swaps: direction, usd' }
  };
}

// ---- the 220 sampled paths, in the contract's shape ------------------------
function gauss() { return (rnd() + rnd() + rnd() + rnd() - 2) * 1.2; }
function makePaths(m0, pT, pS, N = 220) {
  const nT = Math.round(pT * N), nS = Math.round(pS * N);
  const mult = [], outcome = [];
  for (let i = 0; i < N; i++) {
    const out = i < nT ? 'T' : i < nT + nS ? 'S' : 'O';
    const tauRaw = out === 'O' ? 300 : 25 + Math.pow(rnd(), 0.8) * 270;
    // resolve on the shared grid so every row lines up with dt_s
    let last = DT_S.findIndex((d) => d > tauRaw) - 1;
    if (last < 2) last = 2; if (last < 0 || tauRaw >= 300) last = DT_S.length - 1;
    const tau = DT_S[last];
    const end = out === 'T' ? 1.5 : out === 'S' ? 0.5 : 0.7 + rnd() * 0.65;
    const row = []; let w = 0;
    for (let s = 0; s <= last; s++) {
      const f = tau ? DT_S[s] / tau : 0;
      w = w * 0.7 + gauss() * 0.3;
      let v = m0 + (end - m0) * Math.pow(f, out === 'O' ? 1 : 1.25) + w * 0.09 * Math.sqrt(Math.max(0, f * (1 - f))) * 2;
      if (out !== 'O' && s < last) v = clamp(v, 0.53, 1.47);
      if (out === 'O') v = clamp(v, 0.55, 1.45);
      if (s === last) v = end;
      row.push(+v.toFixed(4));
    }
    mult.push(row); outcome.push(out);
  }
  return { dt_s: DT_S, mult, outcome: outcome.join('') };
}

function sendForecast(t) {
  const p = prob(t), mo = t.final ? 0 : mom(t);
  const points = { scout: t.k.scout, crew: t.k.crew, wal: t.k.wal, flow: t.k.flow + mo };
  // the contract invariant: naive + sum(points) == p_target
  const raw = t.bl + points.scout + points.crew + points.wal + points.flow;
  const fix = p - raw; points.flow += fix;
  const pS = (1 - p) * 0.62, pO = 1 - p - pS;
  const f = findings(t);
  const ev = {};
  for (const a of ['scout', 'crew', 'wal', 'flow']) ev[a] = { line: f[a].line, src: f[a].src };
  const m = mc(t);
  t.lastFc = M.t; t.lastFcP = p;
  act('sim');
  emit({ type: 'forecast', v: 1, id: t.ca + ':' + M.block, token: t.ca, sym: t.sym, block: M.block, ts: ts(),
    model_version: MODEL_VERSION, runs: 2000,
    p_target: p, p_timeout: pO, p_stop: pS, p_raw: clamp(p * 1.04, 0, 1), naive: t.bl,
    points, evidence: ev, ref_price_usd: refOf(t) / t.supplyK, mcap_usd: m,
    expected_arrivals: expectedArrivalsOf(t),
    paths: makePaths(m / refOf(t), p, pS) });
}

// The wallets the simulation drew as arriving but that have not bought yet.
// Their addresses are stable per token so the dashed rings do not jump each frame.
function expectedArrivalsOf(t) {
  const n = Math.max(0, (t.followExp || 0) - (t.followIn || 0));
  t.expAddr = t.expAddr || Array.from({ length: Math.max(0, t.followExp || 0) }, () => addr());
  return Array.from({ length: n }, (_, i) => ({ wallet: t.expAddr[i], eta_s: 40 + i * 35, prob: 0.64 - i * 0.11 }));
}

// ---- chain activity --------------------------------------------------------
function trade(t, cls, buy, amt) {
  if (buy) t.R += amt * 0.99; else t.R = Math.max(0, t.R - amt);
  const wallet = addr();
  M.trades.unshift({ t: M.t, sym: t.sym, cls, buy, amt, a: wallet });
  if (M.trades.length > 300) M.trades.length = 300;
  if (buy && (cls === 'tier3' || rnd() < 0.6)) { t.holders++; t.wallets.push({ cls, a: wallet, t: M.t }); }
  emit({ type: 'trade', v: 1, token: t.ca, sym: t.sym, block: M.block, ts: ts(), side: buy ? 'buy' : 'sell',
    usd: amt, wallet, wallet_class: cls, crew_id: cls === 'crew' ? (t.crewId || 'crew_F') : undefined, tx: txh(),
    price_usd: mc(t) / t.supplyK, mcap_usd: mc(t) });
  sendToken(t);
  let d = 0, own = 'flow';
  if (cls === 'tier3' && buy) {
    own = 'wal';
    if (t.followIn < t.followExp) { t.followIn++; d = 0.03; sendFeed('wal', t, 'A tier-3 wallet bought $' + Math.round(amt) + ' — ' + t.followIn + ' of ' + t.followExp + ' expected followers are in. +3 points.', { wal: d }); }
    else d = 0.004;
  } else if (cls === 'crew') {
    own = 'crew';
    if (buy) d = 0.01;
    else { t.crewFsold++; d = -0.065; sendFeed('crew', t, 'Crew F sold $' + Math.round(amt) + '. Early-crew exits came before the stop on most past launches. −6.5 points.', { crew: d }); }
  } else if (cls === 'fresh') d = buy ? 0.004 : -0.002;
  else if (cls === 'flipper') d = buy ? -0.002 : -0.003;
  if (t.status === 'watch' || t.status === 'in') t.k[own] += d;
  act('flow'); act('sim'); if (buy) act('wal'); if (cls === 'crew') act('crew');
}

function newToken() {
  let sym;
  for (let g = 0; g < 40; g++) { const b = REAL_SYMS[M.symIdx++ % REAL_SYMS.length]; sym = '$' + (g > 11 ? b + (g - 10) : b); if (!M.tokens.some((x) => x.sym === sym)) break; }
  const base = sym.replace(/[0-9]+$/, '').slice(1);
  const bl = 0.44 + rnd() * 0.1, spread = 0.02 + rnd() * 0.1, w = [rnd() * 0.4 - 0.15, rnd(), rnd(), rnd()], ws = w.reduce((a, b) => a + Math.abs(b), 0);
  const t = mkToken({ sym, name: REAL_NAMES[base] || base, m: 6000 + rnd() * 7000, age: 25 + rnd() * 60, bl,
    k: { scout: spread * w[0] / ws, crew: spread * w[1] / ws, wal: spread * w[2] / ws, flow: spread * w[3] / ws },
    holders: 10 + Math.floor(rnd() * 18), crowd: [Math.floor(rnd() * 3), 0, 5 + Math.floor(rnd() * 8), Math.floor(rnd() * 5), Math.floor(rnd() * 5)],
    followExp: Math.floor(rnd() * 3), followIn: 0, dev: 3 + Math.floor(rnd() * 14), depPrior: Math.floor(rnd() * 6), depGrad: 0,
    rate: 0.7 + rnd() * 0.8, flowBias: -0.24 + rnd() * 0.3 });
  if (t.depPrior > 2 && rnd() < 0.3) t.depGrad = 1;
  M.tokens.push(t); M.funnel.fc++;
  backfill(t, mc(t)); backfillCrowd(t); sendToken(t);
  sendFeed('scout', t, 'Passed the pre-gate at ' + k$(mc(t)) + ' with ' + t.holders + ' holders. Deployer has ' + (t.depPrior ? 'launched ' + t.depPrior + (t.depPrior === 1 ? ' token' : ' tokens') + ' before, ' + t.depGrad + ' graduated' : 'no earlier tokens') + '. First forecast ' + Math.round(prob(t) * 100) + '%.');
  sendForecast(t);
  return t;
}

function exitPos(p, t, reason) {
  const mult = mc(t) / p.entryM, exitMult = mult * 0.994;
  t.R = Math.max(0, t.R - 5 * mult);
  const pnl = 5 * exitMult * 0.98 - 5;
  M.stats.trades++; if (pnl > 0) M.stats.wins++; M.stats.realized += pnl; M.stats.fees += 0.1 + 5 * mult * 0.006;
  const held = M.t - p.t0, hit = reason === 'target' ? 1 : 0;
  const bin = M.calib.reduce((b, x, i) => (Math.abs(x[0] - p.said) < Math.abs(M.calib[b][0] - p.said) ? i : b), 0);
  M.calib[bin][1]++; M.calib[bin][2] += hit;
  M.brier = (M.brier * M.graded + Math.pow(p.said - hit, 2)) / (M.graded + 1); M.graded++;
  const word = { target: 'hit +50% first', stop: 'hit −50% first', timeout: 'reached the 5 minute limit', broke: 'lost its edge (chance fell under 40%)' }[reason];
  emit({ type: 'call', v: 1, id: t.ca + ':' + Math.round(ts()), token: t.ca, sym: t.sym, ts: ts(), said: p.said,
    naive: t.bl, out: reason, pnl_usd: pnl });
  emit({ type: 'order', v: 1, token: t.ca, sym: t.sym, side: 'sell', quote_usd: mc(t) / 0.994, fill_usd: p.entryM * mult * 0.994,
    slippage: -0.006, blocks: 3 + Math.floor(rnd() * 3), said: p.said, result: reason, pnl_usd: pnl, ts: ts() });
  sendPosition(p, 'closed');
  sendFeed('sim', t, 'Sold. The trade ' + word + ' after ' + mmss(held) + ', ' + usdS(pnl) + ' after fees. It had said ' + Math.round(p.said * 100) + '%.');
  sendBankroll(); sendAccuracy();
  t.status = 'closed'; t.final = { p: p.said, m: mc(t) }; t.endT = M.t; t.pnl = pnl;
}

export function step(dt) {
  M.t += dt; M.block += Math.round(dt * 10 + (rnd() - 0.5) * 2);
  if (rnd() < dt * 0.25) { M.funnel.dep++; M.crewAseen++; act('scout'); act('crew'); if (rnd() < 0.23) M.funnel.pre++; }
  for (const k in M.act) { const a = M.act[k]; while (a.length && a[0] < M.t - 60) a.shift(); }
  if (rnd() < dt * 0.25) M.funnel.dep--;
  if (rnd() < dt * 0.058) M.funnel.pre--;
  if (rnd() < dt * 0.017) M.funnel.fc--;
  for (const t of M.tokens) {
    if (t.status === 'closed' || t.status === 'dropped') continue;
    const up = mc(t) / refOf(t) - 1;
    if (t.followIn < t.followExp && rnd() < dt * 0.02) trade(t, 'tier3', true, 60 + rnd() * 120);
    if (!t.dumping && t.wallets.some((w) => w.cls === 'crew') && rnd() < dt * 0.0035) t.dumping = 3;
    if (t.dumping > 0) { t.dumping -= dt; if (rnd() < dt * 2) trade(t, 'crew', false, 150 + rnd() * 300); }
    if (rnd() < t.rate * dt) {
      const cls = pick(['fresh', 'fresh', 'fresh', 'flipper', 'flipper', 'unscored', 'unscored',
        t.wallets.some((w) => w.cls === 'crew') && rnd() < 0.3 ? 'crew' : 'fresh']);
      let pb = cls === 'fresh' ? (up > 0.3 ? 0.5 : 0.76) : cls === 'flipper' ? (up > 0.12 ? 0.18 : 0.58) : cls === 'crew' ? (up > 0.22 ? 0.12 : 0.66) : (up > 0.25 ? 0.34 : 0.5);
      pb = clamp(pb + t.flowBias, 0.05, 0.95);
      const C = CLS[cls]; trade(t, cls, rnd() < pb, C.lo + Math.pow(rnd(), 2) * (C.hi - C.lo));
    }
    // the council re-forecasts as the evidence moves, and at least every 1.2 s
    if (M.t - t.lastFc > 1.2 || Math.abs(prob(t) - t.lastFcP) > 0.012) sendForecast(t);
  }
  // fills land a few blocks after the decision
  M.pending = M.pending.filter((f) => {
    if (M.t < f.at) return true;
    const t = M.tokens.find((x) => x.sym === f.sym); if (!t) return false;
    t.R += 4.95; const fill = mc(t);
    const p = { sym: t.sym, ca: t.ca, entryM: fill, t0: M.t, said: f.p, quote: f.q, hi: 1, lo: 1, supplyK: t.supplyK, entryBlock: M.block };
    M.positions.push(p);
    t.status = 'in'; t.entryM = fill; t.entryT = M.t; M.funnel.tr++;
    emit({ type: 'order', v: 1, token: t.ca, sym: t.sym, side: 'buy', quote_usd: f.q, fill_usd: fill,
      slippage: fill / f.q - 1, blocks: f.blocks, said: f.p, ts: ts() });
    sendPosition(p, 'open');
    sendFeed('sim', t, 'Bought $5.00. Quoted ' + k$(f.q) + ', filled at ' + k$(fill) + ' ' + f.blocks + ' blocks later (' + pct(fill / f.q - 1) + '). Sells at +50%, −50%, 5 minutes, or if the chance drops under 40%.');
    sendBankroll();
    return false;
  });
  // decisions
  for (const t of M.tokens) {
    if (t.status !== 'watch') continue;
    const p = prob(t), e = p - t.bl, m = mc(t);
    const risk = t.dev <= 15 && t.crewFsold === 0 && m <= 30000;
    if (p >= 0.65 && e >= 0.1 && risk && M.positions.length + M.pending.length < 3) {
      t.status = 'buying';
      const blocks = 3 + Math.floor(rnd() * 4);
      M.pending.push({ sym: t.sym, at: M.t + blocks * 0.1, q: m, p, blocks });
      sendFeed('sim', t, 'Every rule is green: ' + Math.round(p * 100) + '% against a naive ' + Math.round(t.bl * 100) + '%, dev holds ' + t.dev + '%, no crew exits. Sending a $5.00 buy.');
    } else if (p < 0.4 || M.t - t.watchSince > 150) {
      t.status = 'dropped'; t.final = { p, m }; t.endT = M.t;
      emit({ type: 'call', v: 1, id: t.ca + ':' + Math.round(ts()), token: t.ca, sym: t.sym, ts: ts(), said: p, naive: t.bl, out: 'passed' });
      sendToken(t);
      sendFeed('sim', t, p < 0.4 ? 'Chance fell to ' + Math.round(p * 100) + '%. Passing. It will still be graded in five minutes.' : 'No follow-through in 2:30. Passing at ' + Math.round(p * 100) + '%.');
    }
  }
  // open trades
  M.positions = M.positions.filter((p) => {
    const t = M.tokens.find((x) => x.sym === p.sym); if (!t) return false;
    const mult = mc(t) / p.entryM; p.hi = Math.max(p.hi, mult); p.lo = Math.min(p.lo, mult);
    let reason = null;
    if (mult >= 1.5) reason = 'target'; else if (mult <= 0.5) reason = 'stop';
    else if (M.t - p.t0 >= 300) reason = 'timeout'; else if (prob(t) < 0.4) reason = 'broke';
    if (!reason) { if (Math.round(M.t * 4) % 4 === 0) sendPosition(p, 'open'); return true; }
    exitPos(p, t, reason);
    return false;
  });
  M.tokens = M.tokens.filter((t) => !((t.status === 'closed' && M.t - t.endT > 9) || (t.status === 'dropped' && M.t - t.endT > 6)));
  while (M.tokens.filter((t) => t.status === 'watch' || t.status === 'buying').length < 3) newToken();
}

// ---- boot: the same three tokens the design opens with ---------------------
function boot() {
  M.t0 = Math.floor(Date.now() / 1000);
  M.startedTs = M.t0 - 3.5 * 86400;     // bankroll.started_ts -> the "since <date>" headings
  seedEquity();
  const koi = mkToken({ sym: '$KOI', name: 'Koi Pond', m: 16200, age: 108, bl: 0.52, k: { scout: 0.02, crew: 0.09, wal: 0.05, flow: 0.025 }, holders: 27, crowd: [3, 1, 11, 6, 5], followExp: 2, followIn: 1, dev: 6, depPrior: 3, depGrad: 1, rate: 1.1, flowBias: 0.12 });
  const moth = mkToken({ sym: '$MOTH', name: 'Mothlight', m: 21700, age: 185, bl: 0.54, k: { scout: 0.01, crew: 0.02, wal: 0.03, flow: 0.03 }, holders: 58, crowd: [1, 1, 24, 19, 13], followExp: 2, followIn: 1, dev: 9, depPrior: 0, depGrad: 0, rate: 0.9, flowBias: 0.05 });
  const plum = mkToken({ sym: '$PLUM', name: 'Plum Street', m: 12800, age: 52, bl: 0.49, k: { scout: -0.01, crew: 0.06, wal: 0.02, flow: 0.02 }, holders: 14, crowd: [2, 0, 7, 3, 2], followExp: 0, followIn: 0, dev: 14, depPrior: 7, depGrad: 0, rate: 0.8, flowBias: -0.04 });
  M.tokens = [koi, moth, plum];
  koi.status = 'in'; koi.entryM = 15900; koi.entryT = -41;
  const kp = { sym: '$KOI', ca: koi.ca, entryM: 15900, t0: -41, said: 0.71, quote: 15700, hi: 1.03, lo: 0.97, supplyK: koi.supplyK, entryBlock: M.block - 410 };
  M.positions = [kp];
  M.tokens.forEach((t) => { backfill(t, mc(t)); backfillCrowd(t); sendToken(t); });
  emit({ type: 'order', v: 1, token: koi.ca, sym: '$KOI', side: 'buy', quote_usd: 15700, fill_usd: 15900, slippage: 15900 / 15700 - 1, blocks: 4, said: 0.71, ts: ts() - 41 });
  sendPosition(kp, 'open');
  // history the design opens with, as graded calls
  [[-63, '$EEL', 0.69, 'target', 2.46], [-175, '$MOSS', 0.58, 'passed', null], [-265, '$FLOP', 0.66, 'stop', -2.79],
   [-474, '$TUNA', 0.67, 'timeout', 0.31], [-738, '$BRINE', 0.72, 'target', 2.44], [-1023, '$DUSK', 0.65, 'broke', -0.84],
   [-1175, '$WREN', 0.7, 'target', 2.51], [-1310, '$SABLE', 0.46, 'passed', null]].reverse().forEach((c) => {
    const msg = { type: 'call', v: 1, id: 'seed:' + c[1] + c[0], token: addr(), sym: c[1], ts: ts() + c[0], said: c[2], naive: 0.52, out: c[3] };
    if (c[4] !== null) msg.pnl_usd = c[4];
    if (c[3] === 'passed') msg.would = c[1] === '$SABLE' ? 'T' : 'S';
    emit(msg);
  });
  [[-63, '$EEL', 'sell', 23100, 23000, 4, 0.69, 'target', 2.46], [-231, '$EEL', 'buy', 15000, 15200, 5, 0.69, 'target', undefined],
   [-265, '$FLOP', 'sell', 9400, 8900, 5, 0.66, 'stop', -2.79], [-337, '$FLOP', 'buy', 19100, 19400, 3, 0.66, 'stop', undefined]]
    .forEach((o) => emit({ type: 'order', v: 1, token: addr(), sym: o[1], side: o[2], quote_usd: o[3], fill_usd: o[4],
      slippage: o[4] / o[3] - 1, blocks: o[5], said: o[6], result: o[7], pnl_usd: o[8], ts: ts() + o[0] }));
  [['wal', koi, -2, 'Holding. One of two tier-3 followers is in; the second usually lands within 40 blocks of the crew.'],
   ['sim', moth, -9, 'At 63% and 9 points over naive. Not enough yet. Waiting on a second tier-3 wallet.'],
   ['scout', plum, -24, 'Deployer launched 7 tokens, none graduated. −1 point.']].reverse()
    .forEach(([a, t, dt, text]) => emit({ type: 'feed', v: 1, agent: a, token: t.ca, sym: t.sym, ts: ts() + dt, block: M.block, text }));
  M.tokens.forEach(sendForecast);
  sendFunnel(); sendAgentStats(); sendBankroll(); sendAccuracy();
  newToken();
}

// ---- REST, in mock ---------------------------------------------------------
// The equity books, in the shape GET /api/equity really returns. The numbers are the
// approved design's own history (web/mockup/index.html), not a claim about live trading.
function seedEquity() {
  const seq = 'WLWWLWLLWWWLWLWWLWWLLWWLWLWWLWL';
  let v = 100, n = 100, sh = 100;
  const eq = [100], nv = [100], shd = [100];
  for (let i = 0; i < seq.length; i++) {
    const j = Math.sin(i * 1.7) * 0.35, d = (seq[i] === 'W' ? 1.91 + j : -1.47 + j * 0.5) - 0.1145;
    v += d; eq.push(v);
    sh += (i % 3 === 1 && seq[i] === 'L') ? 0 : d; shd.push(sh);
    n += Math.sin(i * 0.9) * 1.3 - 0.197; nv.push(n);
  }
  const fix = (a, end) => { const s0 = a[a.length - 1] - end; return a.map((x, i) => x - s0 * i / (a.length - 1)); };
  const at = (a, end) => fix(a, end).map((equity, i) => ({ ts: M.startedTs + i * (M.t0 - M.startedTs) / (a.length - 1), equity }));
  M.equity = { live: at(eq, 111.72), naive: at(nv, 93.9), shadow: at(shd, 114.05) };
}
const CREW_WALLETS = {
  '0x15983b84cbae63214a7e1b34a6fbf0677ce1a6cb': { address: '0x15983b84cbae63214a7e1b34a6fbf0677ce1a6cb', found: true, class: 'trader',
    class_evidence: { tx_count: 463, counterparty_count: 40, initiated_ratio: 1, holds_overnight: false },
    score: { wallet: '0x15983b84cbae63214a7e1b34a6fbf0677ce1a6cb', weights_version: 2, tier: 1, hit_rate: 0.3043,
      median_multiple: 0.9229, avg_hold_seconds: 58.3, closed_positions: 23, realized_pnl_usd_total: 909.0512, window: 'all' },
    positions_total: 200, positions_open: 0, positions_closed: 23, realized_pnl_usd_total: 909.05,
    funded_by: [{ parent: '0x5db7000000000000000000000000000000007ce3', child: '0x15983b84cbae63214a7e1b34a6fbf0677ce1a6cb', hop: 1, asset: '0x5fc5360d0400a0fd4f2af552add042d716f1d168' }],
    crew: null, source: 'indexer (read-only)' },
  '0x64dfd2c37ebf6de31c9d2cbd4445359d9a4ca267': { address: '0x64dfd2c37ebf6de31c9d2cbd4445359d9a4ca267', found: true, class: 'trader',
    class_evidence: { tx_count: 1616, counterparty_count: 88, initiated_ratio: 0.97, holds_overnight: true },
    score: { wallet: '0x64dfd2c37ebf6de31c9d2cbd4445359d9a4ca267', weights_version: 2, tier: 1, hit_rate: 0.3291,
      median_multiple: 0.9617, avg_hold_seconds: 24228, closed_positions: 79, realized_pnl_usd_total: 182.85, window: 'all' },
    positions_total: 310, positions_open: 1, positions_closed: 79, realized_pnl_usd_total: 182.85,
    funded_by: [{ parent: '0xa5a500000000000000000000000000000000a142', child: '0x64dfd2c37ebf6de31c9d2cbd4445359d9a4ca267', hop: 1, asset: '0x0000000000000000000000000000000000000000' }],
    crew: null, source: 'indexer (read-only)' }
};
const CREWS = [
  { _id: 'crew_A', name: 'Crew A', members: ['0x15983b84cbae63214a7e1b34a6fbf0677ce1a6cb', '0x64dfd2c37ebf6de31c9d2cbd4445359d9a4ca267', '0x43f92f3124ffe1f8c6c325351e5d546b26e2bb86', '0x598b6e8e175b2d95f881b0e8a2c843a462b25fb7'],
    funders: [], launches_seen: 1873, launches_24h: 612, presence_share_24h: 0.94, background: true,
    outcomes: { target_first: 0.31, stop_first: 0.52, timeout: 0.17, n: 1873 }, median_exit_multiple: 0.94,
    note: 'Buys almost every launch within seconds. Carries no information, so the council ignores it.' },
  { _id: 'crew_F', name: 'Crew F', members: ['0x9f2c1f0a6b3d4e5f60718293a4b5c6d7e8f9c211', '0x3a7e1f0a6b3d4e5f60718293a4b5c6d7e8f90b77', '0xc4d11f0a6b3d4e5f60718293a4b5c6d7e8f99e02', '0x71b01f0a6b3d4e5f60718293a4b5c6d7e8f9aa5c'],
    funders: ['0x9f2c1f0a6b3d4e5f60718293a4b5c6d7e8f9c211'], launches_seen: 41, launches_24h: 12, presence_share_24h: 0.06, background: false,
    outcomes: { target_first: 0.58, stop_first: 0.24, timeout: 0.18, n: 41 }, median_exit_multiple: 1.31,
    note: 'Three wallets funded from one address. When they buy early, the token reached +50% first on 58% of 41 launches.' },
  { _id: 'crew_K', name: 'Crew K', members: ['0x2b091f0a6b3d4e5f60718293a4b5c6d7e8f9e0f1', '0x88c31f0a6b3d4e5f60718293a4b5c6d7e8f91d4a', '0xe2101f0a6b3d4e5f60718293a4b5c6d7e8f97c3b', '0x5f6a1f0a6b3d4e5f60718293a4b5c6d7e8f902de', '0x0d931f0a6b3d4e5f60718293a4b5c6d7e8f9b8a7'],
    funders: [], launches_seen: 17, launches_24h: 4, presence_share_24h: 0.03, background: false,
    outcomes: { target_first: 0.12, stop_first: 0.71, timeout: 0.17, n: 17 }, median_exit_multiple: 0.61,
    note: 'Five wallets that buy the first block and sell into the next buyers. Their presence pulls the forecast down.' },
  { _id: 'crew_P', name: 'Crew P', members: ['0x6e4b1f0a6b3d4e5f60718293a4b5c6d7e8f933c0', '0xb1f71f0a6b3d4e5f60718293a4b5c6d7e8f99a28'],
    funders: [], launches_seen: 9, launches_24h: 2, presence_share_24h: 0.01, background: false,
    outcomes: { target_first: 0.44, stop_first: 0.33, timeout: 0.23, n: 9 }, median_exit_multiple: 1.02,
    note: 'Only nine launches so far. Too few to trust, so its vote is kept small.' }
];
// who showed up at the last 24 launches, and how each one ended
const MATRIX_OUT = 'SSTSOSTSOSSSSOTSOSOSTTOT'.split('');
const CREW_LAUNCHES = [];
MATRIX_OUT.forEach((out, i) => {
  const at = { crew_A: i !== 6 && i !== 15, crew_F: [2, 6, 13, 14, 19, 20, 23].includes(i), crew_K: [3, 5, 9, 11, 17].includes(i), crew_P: [0, 12, 21].includes(i) };
  for (const crew of Object.keys(at)) if (at[crew]) CREW_LAUNCHES.push({ crew, token: addr(), block: 69880000 + i * 900, outcome: out, i });
});
const TUNABLES = { gate_p: 0.65, edge_min: 0.1, p_break: 0.4, follow_through_min: 1, wash_cluster_threshold: 5 };
const LOCKED = { paper_only: true, size_usd: 5, bankroll_start_usd: 100, max_entry_mcap_usd: 30000,
  max_open_positions: 3, max_dev_share: 0.15, require_no_crew_exits: true, target_mult: 1.5,
  stop_mult: 0.5, timeout_s: 300, p_cap: 0.8, exit_check_ms: 1000 };
const DAY = 86400;
const VERSIONS = [
  { version: 'v1.0', brier: 0.251, note: 'First rules from 7 days of history', tunables: TUNABLES, locked: LOCKED, active: false },
  { version: 'v1.1', brier: 0.236, note: 'You capped entry at $30K', tunables: TUNABLES, locked: LOCKED, active: false },
  { version: 'v1.2', brier: 0.226, note: 'Wash-cluster filter', tunables: TUNABLES, locked: LOCKED, active: false },
  { version: 'v1.3', brier: 0.216, note: 'Exit when the chance falls under 40%', tunables: TUNABLES, locked: LOCKED, active: true }
];
// exactly the shape src/proposals.js writes
const PROPOSAL = {
  id: 'prop_v14_two_followers', version: 'v1.4', status: 'open', source: 'weekly_job',
  change: { follow_through_min: 2 },
  replay: {
    window_s: 72 * 3600, forecasts_considered: 31, graded_available: 31,
    live: { tunables: TUNABLES, entries: 31, graded: 31, hit_rate: 0.58, brier: 0.2216 },
    candidate: { tunables: { ...TUNABLES, follow_through_min: 2 }, entries: 19, graded: 19, hit_rate: 0.68, brier: 0.2034 },
    honest_note: null
  },
  missed_winners: 6,
  shadow: { enabled: true, entries: 9 },
  decided_ts: null, decision: null
};

// The same response shapes a running apts-trader returns (see status/D2.md).
export function rest(path) {
  if (path.startsWith('/crews')) return { available: true, crews: CREWS, crew_launches: CREW_LAUNCHES, launch_outcomes: MATRIX_OUT };
  if (path.startsWith('/versions')) {
    const now = M.t0 || Date.now() / 1000;
    return { active_version: 'v1.3', model_version: MODEL_VERSION, tunables: TUNABLES, locked: LOCKED,
      versions: VERSIONS.map((v, i) => ({ ...v, created_ts: now - (VERSIONS.length - i) * DAY })),
      proposals: [PROPOSAL] };
  }
  if (path.startsWith('/proposals')) return { proposals: [PROPOSAL] };
  if (path.startsWith('/equity')) {
    const e = M.equity || { live: [], naive: [], shadow: [] };
    return {
      started_ts: M.startedTs,
      live: { label: 'Trader', variant: 'live', series: e.live },
      naive_shadow: { label: 'Same signals on naive momentum', variant: 'naive_shadow', series: e.naive },
      rulebooks: [{ proposal_id: PROPOSAL.id, version: PROPOSAL.version, change: PROPOSAL.change, series: e.shadow }],
      rulebooks_available: true, rulebooks_note: null
    };
  }
  if (path.startsWith('/wallet/')) { const a = path.slice('/wallet/'.length).toLowerCase(); return CREW_WALLETS[a] || null; }
  if (path.startsWith('/orders')) return { orders: M.orders };
  if (path.startsWith('/calls')) return { calls: M.calls };
  return null;
}

let timer = null, last = 0, acc = 0;
export function start(onMessage) {
  emit = (m) => onMessage(m);
  boot();
  last = performance.now();
  let statTick = 0;
  const loop = () => {
    const now = performance.now();
    const dt = clamp((now - last) / 1000, 0, 0.25); last = now;
    if (!document.hidden) {
      acc += dt;
      while (acc >= 0.25) { step(0.25); acc -= 0.25; }
      statTick += dt;
      if (statTick > 1) { statTick = 0; sendAgentStats(); sendFunnel(); sendBankroll(); }
    }
    timer = requestAnimationFrame(loop);
  };
  timer = requestAnimationFrame(loop);
  return () => cancelAnimationFrame(timer);
}
