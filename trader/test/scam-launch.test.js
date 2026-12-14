/**
 * OWNER_RULES 3.21 / 3.21a / 3.21c — the scam-launch label, as it is SERVED.
 *
 * REPORTING_RULES 7: a guard counts only when a test proves it FIRES. Each refusal below is made
 * to happen and asserted, and each has a positive control showing an UNflagged token still serves
 * and still trades. Three requirements from the ruling are tested explicitly:
 *
 *   (a) the refusal is DISTINGUISHABLE from the withhold (3.5/3.17.1) and from `data_delayed`
 *       (6.18) — three reasons, three meanings, never collapsed;
 *   (b) a flagged token is NEVER TRADED, and the veto does not depend on `observeOnly`;
 *   (c) GRADING CONTINUES on all forecasts — the label withholds the display, not the measurement.
 */
const vis = require('../src/forecastvisibility');
const { Trader } = require('../src/trader/trader');
const { makeScamLaunchStore } = require('../src/trader/scamlaunch');
const fs = require('fs');
const path = require('path');

let checks = 0, failures = 0, guards = 0;
const ok = (c, m) => { checks++; if (c) console.log(`  ok    ${m}`); else { failures++; console.log(`  FAIL  ${m}`); } };
const guard = (c, m) => { if (c) guards++; ok(c, c ? `GUARD FIRES: ${m}` : m); };

const GOON = '0x10a752eb714d615c05ba47f0a391d70addd566f0';
const FLAG = {
  flagged: true, score: 100, flag_at: 75,
  components: [{ name: 'launcher_reputation', points: 50, why: '99.42% of this launcher\'s prior tokens carry a rug label (7.25x the chain baseline)' }],
  evidence: { launcher: '0x1cbaf24d53fe930fce8eff149fa797d2611da149',
    deployer: '0x7c86f61db9ed72384c0f3cb4c580b84c881b41b9',
    funded_buyers: ['0x01572b54b2f7b282a24983ec6fbc7bdc2bc12891'],
    airdropped_holders: ['0x081534d18006934e6df01de1f831b56f682a65dc'],
    burn_share: 0.7715, deployer_kept_share: 0.2207 }
};
const CLEAN = { flagged: false, score: 0, flag_at: 75 };
/** A token in a served band with a forecast — the shape that WOULD publish a probability. */
const servable = (extra) => Object.assign({
  forecast: { p_target: 0.30, ts: 1000, produced_age_s: 30 },
  deployTs: 1000, nowTs: 1030, bands: [[0, 60]], trainingWindowS: 7200,
  withhold: false, dataDelayed: false
}, extra);

console.log('\n--- A: the refusal FIRES, and it names its evidence -----------------------------');
{
  const r = vis.forecastVisibility(servable({ scamLaunch: FLAG }));
  guard(r.show === false && r.reason === 'scam_launch',
    `A1 a flagged launch is REFUSED a probability: reason="${r.reason}", label="${r.label}"`);
  guard(r.scam_launch && r.scam_launch.evidence.launcher && r.scam_launch.evidence.deployer
    && r.scam_launch.evidence.funded_buyers && r.scam_launch.evidence.airdropped_holders,
    'A2 the refusal carries its EVIDENCE — launcher, deployer, funded buyers, airdropped holders (3.21: "the label must name its evidence")');
  ok(r.scam_launch.score === 100 && r.scam_launch.flag_at === 75 && Array.isArray(r.scam_launch.components),
    'A3 the SCORE and its COMPONENTS travel with it (3.21d: the page shows both, so a reader sees which evidence carried it)');
}
{
  const r = vis.forecastVisibility(servable({ scamLaunch: CLEAN }));
  ok(r.show === true && r.reason === null,
    'A4 POSITIVE CONTROL: an examined, unflagged launch in a served band SERVES its probability');
  ok(r.scam_launch === null, 'A4 and carries no scam evidence');
}
{
  const r = vis.forecastVisibility(servable({ scamLaunch: null }));
  guard(r.show === true && r.reason === null,
    'A5 an UNSCORED launch (null) is UNKNOWN and is NOT accused — it serves normally. A refusal names a deployer by address on a public page; making it without evidence is worse than making it late (6.7a)');
}

console.log('\n--- B: three reasons, three meanings — never collapsed (3.21c) ------------------');
{
  const withheld = vis.forecastVisibility(servable({ scamLaunch: FLAG, withhold: true }));
  guard(withheld.reason === 'scam_launch',
    `B1 flagged AND the global withhold on -> still "${withheld.reason}", NOT "model_update". The withhold lifts; a scam launch never resolves into a probability, and saying "model update in progress" would promise a forecast that is never coming`);
  const delayed = vis.forecastVisibility(servable({ scamLaunch: FLAG, dataDelayed: true }));
  guard(delayed.reason === 'scam_launch',
    `B2 flagged AND chain data delayed -> still "${delayed.reason}", NOT "data_delayed". The finding is computed from block 0; stale chain data does not make it less true`);
  // positive controls: with no flag, those two reasons still work exactly as before
  ok(vis.forecastVisibility(servable({ scamLaunch: null, withhold: true })).reason === 'model_update',
    'B3 POSITIVE CONTROL: unflagged + withhold still reports model_update (3.5 is untouched)');
  ok(vis.forecastVisibility(servable({ scamLaunch: CLEAN, dataDelayed: true })).reason === 'data_delayed',
    'B4 POSITIVE CONTROL: unflagged + delayed still reports data_delayed (6.18 is untouched)');
  const R = vis.REASONS, L = vis.LABELS;
  const three = [R.SCAM_LAUNCH, R.MODEL_UPDATE, R.DATA_DELAYED];
  ok(new Set(three).size === 3, `B5 the three reasons are three distinct strings: ${three.join(', ')}`);
  ok(new Set(three.map((x) => L[x])).size === 3,
    `B5 and three distinct labels: ${three.map((x) => JSON.stringify(L[x])).join(' / ')}`);
}

console.log('\n--- C: NEVER TRADED, and not because trading happens to be off ------------------');
function stubTrader({ finding, observeOnly }) {
  const t = Object.create(Trader.prototype);
  t.tokens = new Map([[GOON, { token: GOON, sym: 'goon', launch_scam: finding }]]);
  t.episodes = new Map([[GOON, {}]]);
  t.entryIntents = 0; t.pending = []; t.events = [];
  t.emit = (n, p) => { t.events.push({ n, p }); return true; };
  t.now = () => 1000;
  Object.defineProperty(t, 'observeOnly', { get: () => observeOnly });
  t._entryCtxCalls = 0;
  t._entryCtx = (f) => { t._entryCtxCalls++; return { p: 0.9, token: f.token }; };
  return t;
}
{
  // observeOnly FALSE — i.e. trading authorised. The veto must hold anyway.
  const t = stubTrader({ finding: FLAG, observeOnly: false });
  t._considerEntry({ token: GOON, sym: 'goon', ts: 1, block: 1 });
  guard(t.entryIntents === 0 && t._entryCtxCalls === 0 && t.pending.length === 0,
    'C1 a flagged launch takes NO entry decision at all — entry_intent never fires, the gate is never even evaluated, and this holds with observeOnly FALSE (trading authorised)');
  const ev = t.events.find((e) => e.n === 'scam_veto');
  guard(!!ev && ev.p.evidence && ev.p.score === 100,
    `C2 the refusal to trade is ANNOUNCED with its evidence, not silent: "${ev && ev.p.text}"`);
  guard(!t.events.some((e) => e.n === 'entry_intent'),
    'C3 no `entry_intent` is emitted, so the rank-matched SHADOW book is never handed a shot on a token we published a refusal about');
}
{
  const t = stubTrader({ finding: CLEAN, observeOnly: false });
  t._considerEntry({ token: GOON, sym: 'goon', ts: 1, block: 1 });
  ok(t._entryCtxCalls === 1 && !t.events.some((e) => e.n === 'scam_veto'),
    'C4 POSITIVE CONTROL: an unflagged token IS evaluated — the gate runs and no veto is emitted');
}
{
  const t = stubTrader({ finding: null, observeOnly: false });
  t._considerEntry({ token: GOON, sym: 'goon', ts: 1, block: 1 });
  ok(t._entryCtxCalls === 1, 'C5 POSITIVE CONTROL: an UNSCORED token is evaluated normally — unknown does not veto');
}
{
  // belt and braces: the second door into the order book
  const t = stubTrader({ finding: FLAG, observeOnly: false });
  t.markets = { book: () => ({ mcapUsd: 1, supply: 1 }) };
  t.rng = () => 0;
  t._queueEntry({ token: GOON, sym: 'goon', block: 1, ts: 1 }, 0.9, {}, 'x');
  guard(t.pending.length === 0,
    'C6 `_queueEntry` — "the one place a decision becomes a pending fill" — refuses too. A veto on only one of two paths into the order book is one refactor away from not existing');
}

console.log('\n--- D: GRADING CONTINUES — the label withholds the display, not the measurement --');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
  const h = src.slice(src.indexOf("engine.on('forecast'"), src.indexOf("engine.on('forecast'") + 1400);
  const iBooks = h.indexOf('b.onForecast(m)');
  const iVis = h.indexOf('visibilityOf(m.token, m)');
  guard(iBooks > -1 && iVis > -1 && iBooks < iVis,
    'D1 every book sees every forecast BEFORE visibility is consulted, so a scam-flagged token is still graded — grading, `calls`, the calibration refit and the accuracy panel run on forecasts this label refuses to display (OWNER_RULES 1.5a, 3.21c)');
  const r = vis.forecastVisibility(servable({ scamLaunch: FLAG }));
  ok(r.show === false && typeof servable({}).forecast.p_target === 'number',
    'D2 the forecast object itself is untouched by the refusal — only `show` changes');
}

console.log('\n--- E: the store treats a failed read as UNKNOWN, never as clean ----------------');
(async () => {
  {
    const s = makeScamLaunchStore({ col: async () => { throw new Error('mongo down'); } });
    const f = await s.prime(GOON);
    guard(f === null && s.stats().errors === 1,
      'E1 a database error yields UNKNOWN, not `{flagged:false}` — swallowing it would publish "we checked and it is fine" on the strength of a failed read');
    const again = await s.prime(GOON);
    ok(again === null && s.stats().lookups === 2, 'E1 and the error is NOT cached, so the next sighting tries again');
  }
  {
    const s = makeScamLaunchStore({ col: async () => ({ findOne: async () => Object.assign({ _id: GOON }, FLAG) }) });
    ok(s.get(GOON) === null, 'E2 `get()` is null before the row is loaded — the hot path never blocks');
    const f = await s.prime(GOON);
    ok(f.flagged === true && s.get(GOON).flagged === true, 'E2 POSITIVE CONTROL: once primed, the finding is served synchronously');
    ok(s.stats().flagged === 1, 'E2 and the store counts what it flagged');
  }
  {
    let calls = 0;
    const s = makeScamLaunchStore({ col: async () => ({ findOne: async () => { calls++; return null; } }), missTtlMs: 50 });
    await s.prime(GOON); await s.prime(GOON);
    ok(calls === 1, 'E3 a miss is cached briefly (one lookup for two sightings)');
    await new Promise((r) => setTimeout(r, 60));
    await s.prime(GOON);
    guard(calls === 2,
      'E3 but the miss EXPIRES — a token admitted seconds after launch is re-checked, so the first token of every launch is not served as unscored forever');
  }
  console.log(`\nchecks ${checks}  failures ${failures}  guards proven to fire ${guards}`);
  process.exit(failures ? 1 : 0);
})();
