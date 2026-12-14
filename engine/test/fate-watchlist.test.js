#!/usr/bin/env node
/**
 * TASK AG — WHAT FATE DOES TO THE WATCHLIST, and what it is NOT ALLOWED to do.
 *
 * REPORTING_RULES 7 — a guard counts only when a test proves it FIRES. Every section below
 * shows a refusal or a removal happening, never a logged condition, and every guard is shown
 * beside its CONTROL: the same row, the same code, one thing changed, and the opposite result.
 * A guard that is simply stuck on would pass half of these and fail the other half.
 *
 *   §1  the fates that REMOVE — rugged / dev_dump / insider_dump / dumped come off the list,
 *       in the same tick, carrying the reason and the transaction
 *   §2  the fates that DO NOT — lp_trim, dev_large_sell, graduated, stale, alive stay listed
 *   §3  ALIVE BY ABSENCE: no fate row means no removal and no invented state
 *   §4  OWNER_RULES 5.13 GUARD FIRES: an UNPUBLISHED state is withheld whole — not published,
 *       and not acted on — with the control proving the withholding is caused by the rule
 *   §5  5.13 on REAL DATA: the live pointer, a real `stillborn` row, and this reader
 *   §6  NO LOOKAHEAD: the read is block-bounded, so a fate at a block above the clock is
 *       invisible — the guard is made to fire by putting a row just past the bound
 *   §7  the two races OWNER_RULES calls normal: fate for a token that is already gone, and a
 *       token evicted before its fate lands
 *   §8  the DISPLAY pointer only (OWNER_RULES 5.12): the model pointer is never read, and
 *       moving it does not move this reader
 *
 * Run:  node test/fate-watchlist.test.js
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FateWatch, WATCHLIST_FATES, REMOVING_STATES, readFatePointer, publishableFate, removalLine }
  from '../src/state/fate.js';
import { bounded, queryLog, BOUNDS } from '../src/source/indexer.js';
import { TokenState } from '../src/state/tokens.js';

let failures = 0;
const ok = (cond, name, detail) => {
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
  return cond;
};
const section = (s) => console.log(`\n${s}`);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-fate-'));
const pointerFile = (obj) => {
  const f = path.join(TMP, `ptr-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify(obj));
  return f;
};

/**
 * A reader that answers from memory but is bounded by the REAL `bounded()` from
 * src/source/indexer.js — so the as-of bound in §6 is the production one being exercised, not a
 * re-implementation of it that could agree with a bug.
 */
function fakeReader(docs, { collections = ['token_fate_events_v3'] } = {}) {
  const match = (doc, filter) => Object.entries(filter).every(([k, cond]) => {
    const v = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if (cond.$in !== undefined && !cond.$in.includes(v)) return false;
      if (cond.$lte !== undefined && !(v <= cond.$lte)) return false;
      return true;
    }
    return v === cond;
  });
  return {
    db: { listCollections: () => ({ async *[Symbol.asyncIterator]() { for (const n of collections) yield { name: n }; } }) },
    async find(coll, filter, asOf) {
      const f = bounded(coll, filter, asOf);          // the production bound, applied for real
      return docs.filter((d) => match(d, f));
    },
  };
}

const EV = (token, state, block, over = {}) => Object.assign({
  _id: `${token}:${block}`, token, state, block, ts: 1_790_000_000 + block,
  evidence: { tx_hash: `0x${state}${block}`.padEnd(66, 'a'), actor: '0xdeadbeef' },
  links: { tx: `https://robin.etherscan.io/tx/0x${state}` },
}, over);

const PTR = { set: 'v3', fate: 'token_fate_v3', events: 'token_fate_events_v3', unpublished_states: ['stillborn'] };
const ASOF = { block: 1000, ts: 1_790_001_000 };

// ───────────────────────────────────────────────────────── §1 the fates that remove
section('§1  THE FOUR FATES THAT REMOVE A TOKEN, and what each one does to the forecast');
{
  const tokens = ['0xa', '0xb', '0xc', '0xd'];
  const docs = [EV('0xa', 'rugged', 900), EV('0xb', 'dev_dump', 901),
    EV('0xc', 'insider_dump', 902), EV('0xd', 'dumped', 903)];
  const w = new FateWatch(fakeReader(docs), { pointerFile: pointerFile(PTR), everyMs: 0 });
  const found = await w.scan(tokens, ASOF);
  ok(found.size === 4, 'all four removing fates are found', `${found.size} of 4`);
  for (const t of tokens) ok(found.has(t), `  ${found.get(t)?.state} is one of them`);
  ok(found.get('0xa').tx === docs[0].evidence.tx_hash,
    'the EVIDENCE travels with the state — the transaction the finding was made on', found.get('0xa').tx);
  ok(found.get('0xa').set === 'v3', 'and the SET that said so, because the reader is split (5.12)');
  ok(WATCHLIST_FATES.get('rugged').voids && WATCHLIST_FATES.get('dev_dump').voids
    && WATCHLIST_FATES.get('insider_dump').voids,
    'rugged / dev_dump / insider_dump VOID the forecast');
  ok(WATCHLIST_FATES.get('dumped').voids === false,
    '`dumped` removes the token with its own label and does NOT void — the task table, literally');

  const line = removalLine('KOI', '0xa', found.get('0xa'));
  ok(/rugged/.test(line), 'the "What changed" line names the REASON', line.slice(0, 60) + '…');
  ok(line.includes(docs[0].links.tx), 'and carries the EVIDENCE LINK — the fate event\'s tx');
  ok(/withdrawn/.test(line), 'and says the forecast is withdrawn, for a state that voids');
  ok(/not voided by this label/.test(removalLine('KOI', '0xd', found.get('0xd'))),
    'and says it is NOT for `dumped`, and why the number went anyway — two different sentences');
  ok(/No transaction was recorded/.test(
    removalLine('KOI', '0xa', { state: 'rugged', block: 1, tx: null, tx_link: null })),
    'a fate row with no transaction SAYS SO rather than carrying an empty link (REPORTING_RULES 6)');
}

// ──────────────────────────────────────────────── §2 the states that do NOT remove
section('§2  CONTROL: the states that must NOT remove a token');
{
  const docs = ['lp_trim', 'dev_large_sell', 'graduated', 'stale', 'alive', 'stillborn']
    .map((s, i) => EV(`0x${i}`, s, 800 + i));
  const w = new FateWatch(fakeReader(docs), { pointerFile: pointerFile(PTR), everyMs: 0 });
  const found = await w.scan(docs.map((d) => d.token), ASOF);
  ok(found.size === 0, 'none of lp_trim / dev_large_sell / graduated / stale / alive / stillborn removes anything',
    `${found.size} removed`);
  ok(!REMOVING_STATES.includes('stale') && !REMOVING_STATES.includes('stillborn'),
    'quiet is the 60 s hype rule\'s business (2.1), not fate\'s — 5.5 keeps the thresholds apart');
  ok(!REMOVING_STATES.includes('lp_trim') && !REMOVING_STATES.includes('dev_large_sell'),
    'and a trim (5.1) or a large sell (5.3) is a finding, not grounds for removal');
}

// ─────────────────────────────────────────────────────── §3 alive by absence
section('§3  ALIVE BY ABSENCE — a token with no fate row is not removed and gets no state');
{
  const w = new FateWatch(fakeReader([EV('0xother', 'rugged', 900)]), { pointerFile: pointerFile(PTR), everyMs: 0 });
  const found = await w.scan(['0xnofate'], ASOF);
  ok(found.size === 0, 'no row, no entry in the answer', `${found.size} entries`);
  ok(!found.has('0xnofate'), 'and specifically not an entry carrying `alive`');
  const st = new TokenState('0xnofate');
  ok(st.fate === null, 'TokenState starts with fate null…');
  ok(st.toMessage(1).fate === undefined,
    '…and the contract message OMITS the field entirely, so absent reads as "nothing said"');
  const rugged = new TokenState('0xa'); rugged.fate = { state: 'rugged', block: 900, ts: 1, tx: '0xbeef', set: 'v3' };
  ok(rugged.toMessage(1).fate.state === 'rugged', 'CONTROL: a token WITH a fate sends it');
}

// ───────────────────────────────────────── §4 OWNER_RULES 5.13 — the guard fires
section('§4  GUARD FIRES (OWNER_RULES 5.13): an UNPUBLISHED state is withheld WHOLE');
{
  const doc = EV('0xa', 'rugged', 900);
  const reader = fakeReader([doc]);
  // The rule under test is "a state on `unpublished_states` is withheld". `stillborn` is the
  // state that list actually holds today, and it is not a removing state — so to prove the
  // guard FIRES rather than merely coexists with a state it would never have acted on, the
  // list is set to a state that WOULD otherwise remove a token.
  const withheld = new FateWatch(reader,
    { pointerFile: pointerFile({ ...PTR, unpublished_states: ['rugged'] }), everyMs: 0 });
  const a = await withheld.scan(['0xa'], ASOF);
  ok(a.size === 0, 'the row is NOT published — and therefore not acted on', `${a.size} entries`);
  ok(withheld.stats.withheld === 1, 'the withholding is counted, so it is visible rather than silent');

  const published = new FateWatch(reader, { pointerFile: pointerFile({ ...PTR, unpublished_states: [] }), everyMs: 0 });
  const b = await published.scan(['0xa'], ASOF);
  ok(b.size === 1 && b.get('0xa').state === 'rugged',
    'CONTROL — same row, same code, empty list: it IS published. So §4 is caused by the RULE, not by a broken read');

  ok(publishableFate({ state: 'stillborn' }, { unpublished: ['stillborn'] }) === null,
    'publishableFate() withholds `stillborn` against the live list');
  ok(publishableFate({ state: 'stillborn', evidence: { tx_hash: '0x1' } }, { unpublished: ['stillborn'] }) === null,
    'and withholds it WHOLE — no evidence leaks past the guard');
  ok(publishableFate({ state: 'rugged' }, { unpublished: ['stillborn'] })?.state === 'rugged',
    'CONTROL: a published state passes through untouched — the guard is not simply stuck on');

  const noList = readFatePointer(pointerFile({ set: 'v3', events: 'token_fate_events_v3', fate: 'token_fate_v3' }));
  ok(Array.isArray(noList.unpublished) && noList.unpublished.length === 0,
    'a pointer with NO list withholds nothing and does not throw — the policy belongs to the pointer');
  ok(readFatePointer(path.join(TMP, 'does-not-exist.json')).events === null,
    'an unreadable pointer is UNKNOWN: no collection, and nothing is guessed');
  const unreadable = new FateWatch(reader, { pointerFile: path.join(TMP, 'does-not-exist.json'), everyMs: 0 });
  ok((await unreadable.scan(['0xa'], ASOF)).size === 0,
    'and an unknown pointer removes nothing at all — unknown never acts');
}

// ────────────────────────────────────── §5 the same guard, against the LIVE pointer
section('§5  THE LIVE POINTER, READ AS THE ENGINE READS IT');
{
  const live = readFatePointer();       // CONFIG.FATE_POINTER — the display pointer, as deployed
  ok(live.events !== null, 'the display pointer is readable on this box', `${live.set} -> ${live.events}`);
  ok(live.unpublished.includes('stillborn'),
    'and it lists `stillborn` as UNPUBLISHED (OWNER_RULES 5.13)', JSON.stringify(live.unpublished));
  ok(publishableFate({ state: 'stillborn', evidence: { tx_hash: '0xabc' } }, live) === null,
    'GUARD FIRES against the LIVE list: a real `stillborn` row is withheld, evidence and all');
  ok(publishableFate({ state: 'rugged', evidence: { tx_hash: '0xabc' } }, live)?.state === 'rugged',
    'CONTROL against the same live list: `rugged` is published');
  // 5.12 — this reader must be on the DISPLAY set, never on the model's.
  ok(live.set === 'v3', 'and the DISPLAY set is v3, which is what task AG reads', String(live.set));
}

// ─────────────────────────────────────────────────── §6 no lookahead (OWNER_RULES 6.5)
section('§6  GUARD FIRES: the read is BLOCK-BOUNDED, so a future fate is invisible');
{
  const docs = [EV('0xa', 'rugged', ASOF.block + 1)];       // one block past the clock
  const w = new FateWatch(fakeReader(docs), { pointerFile: pointerFile(PTR), everyMs: 0 });
  ok((await w.scan(['0xa'], ASOF)).size === 0,
    'a fate recorded ONE BLOCK after the clock is not seen — a backtest cannot be handed the future');
  const later = { block: ASOF.block + 1, ts: ASOF.ts + 1 };
  ok((await w.scan(['0xa'], later)).size === 1,
    'CONTROL: the same row at a clock that has reached it IS seen, so §6 is the bound and not an empty query');
  const last = queryLog[queryLog.length - 1];
  ok(last && last.coll === 'token_fate_events_v3' && last.filter.block && last.filter.block.$lte === later.block,
    'and the filter that ran carries the as-of bound', JSON.stringify(last && last.filter.block));
  ok(BOUNDS.token_fate_events_v3 && BOUNDS.token_fate_events_v3.kind === 'block',
    'the fate log is declared BLOCK-bounded, never ts-bounded alone (OWNER_RULES 6.5)');
  let refused = null;
  try { bounded('token_fate_events_v3', {}, { block: null, ts: null }); } catch (e) { refused = e.name; }
  ok(refused === 'LookaheadError', 'and a read with no as-of block is REFUSED, not silently unbounded', String(refused));
}

// ────────────────────────────────────────────────────── §7 the two normal races
section('§7  THE TWO RACES OWNER_RULES CALLS NORMAL, and neither is an error');
{
  const w = new FateWatch(fakeReader([EV('0xgone', 'rugged', 900)]), { pointerFile: pointerFile(PTR), everyMs: 0 });
  // (a) a fate lands for a token the engine is not tracking: it is not asked about, so it
  //     cannot be answered about. Nothing to remove, and no second removal line.
  const found = await w.scan(['0xstilltracked'], ASOF);
  ok(found.size === 0, '(a) a fate for a token already evicted is a no-op — it is not even queried for');
  // (b) a token is evicted between the query and its answer: the caller looks it up and finds
  //     nothing. Asserted in engine.js applyFate by `if (!st) continue`, exercised here as the
  //     shape it relies on.
  const map = await w.scan(['0xgone'], ASOF);
  const tokens = new Map();                       // the engine's tracked set, now empty
  let acted = 0;
  for (const [tok] of map) { if (!tokens.get(tok)) continue; acted++; }
  ok(map.size === 1 && acted === 0, '(b) a fate that arrives after the token is gone changes nothing');
}

// ──────────────────────────────────────────── §8 the display pointer, and only that
section('§8  OWNER_RULES 5.12 — THE DISPLAY POINTER ONLY');
{
  /* Comments are stripped first, because both files DISCUSS the model pointer at length and
   * the claim under test is about what the code DOES. A test that could not tell the two apart
   * would fail on a good explanation and pass on a bad implementation. */
  const codeOnly = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const src = codeOnly(fs.readFileSync(new URL('../src/state/fate.js', import.meta.url), 'utf8'));
  ok(!/fate-model-active|modelSet|FATE_MODEL/.test(src),
    'the engine\'s fate reader never names the MODEL pointer file, in code');
  ok(!/token_fate(_events)?_v[0-9]/.test(src),
    'and hardcodes no collection name — 5.7\'s switch is the pointer, not a constant');
  const cfg = codeOnly(fs.readFileSync(new URL('../config.js', import.meta.url), 'utf8'));
  ok(/FATE_POINTER/.test(cfg) && !/FATE_MODEL_POINTER|fate-model-active/.test(cfg),
    'and no configuration path could point the engine at the model\'s set');
  const eng = codeOnly(fs.readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8'));
  ok(!/fate-model-active|token_fate_v[0-9]|token_fate_events_v[0-9]/.test(eng),
    'and the engine itself names no fate collection and no model pointer');
}

// ─────────────────────────────── §9 the engine itself, end to end, no database
section('§9  THE ENGINE REMOVES IT — the wiring, not just the reader');
{
  const { Engine } = await import('../src/engine.js');
  const sent = [];
  const collector = { msgs: sent, async start() { return this; }, get clients() { return 0; },
    broadcast(m) { sent.push(m); }, async close() {} };
  const docs = [EV('0xrug', 'rugged', 900), EV('0xdump', 'dumped', 901)];
  const fate = new FateWatch(fakeReader(docs), { pointerFile: pointerFile(PTR), everyMs: 0 });
  const engine = new Engine({ ws: collector, fate });

  for (const tok of ['0xrug', '0xdump', '0xfine']) {
    const st = new TokenState(tok);
    st.sym = tok.toUpperCase(); st.status = 'watch'; st.last_ts = ASOF.ts; st.last_block = ASOF.block;
    engine.tokens.set(tok, st);
    engine.watch.set(tok, Date.now());
  }
  await engine.applyFate(ASOF);

  ok(!engine.tokens.has('0xrug') && !engine.watch.has('0xrug'),
    'the rugged token is GONE from the tracked set and from the watchlist, in the same pass');
  ok(!engine.tokens.has('0xdump'), 'and so is the dumped one — `dumped` removes with its own label');
  ok(engine.tokens.has('0xfine') && engine.watch.has('0xfine'),
    'CONTROL: the token with no fate row is untouched — alive by absence');
  ok(engine.stats.evicted_fate === 2,
    'both are counted as FATE removals, not as `quiet` — a rugged token did not go quiet',
    `evicted_fate ${engine.stats.evicted_fate}, evicted_quiet ${engine.stats.evicted_quiet}`);
  ok(engine.stats.fate_forecast_voided === 1,
    'and exactly one of the two VOIDED a forecast (rugged), which is task AG\'s table',
    String(engine.stats.fate_forecast_voided));

  const dropped = sent.filter((m) => m.type === 'token' && m.status === 'dropped');
  const rugMsg = dropped.find((m) => m.token === '0xrug');
  ok(Boolean(rugMsg), 'the trader is told the token is dropped (CONTRACT §2 `token`)');
  ok(rugMsg && rugMsg.fate && rugMsg.fate.state === 'rugged',
    'and the dropped message CARRIES THE FATE — which is what labels it in the Recent tab',
    rugMsg && rugMsg.fate && rugMsg.fate.state);
  ok(rugMsg && rugMsg.fate.tx === docs[0].evidence.tx_hash,
    'with the transaction the finding was made on');

  const feed = sent.filter((m) => m.type === 'feed');
  ok(feed.length === 2, 'one "What changed" line per removal', `${feed.length} lines`);
  const rugLine = feed.find((m) => m.token === '0xrug');
  ok(rugLine && /rugged/.test(rugLine.text), 'the line names the reason', rugLine && rugLine.text.slice(0, 50) + '…');
  ok(rugLine && rugLine.text.includes(docs[0].links.tx), 'and carries the evidence link');
  ok(rugLine && ['scout', 'crew', 'wal', 'flow', 'sim'].includes(rugLine.agent),
    'and it is attributed to an agent the approved design already draws (OWNER_RULES 8.5)', rugLine && rugLine.agent);

  // A token that is TRACKED but was never listed is still removed — and writes no line about a
  // row the reader was never shown.
  const sent2 = sent.length;
  const quiet = new TokenState('0xrug2');
  quiet.status = 'new'; quiet.last_ts = ASOF.ts; quiet.last_block = ASOF.block;
  engine.tokens.set('0xrug2', quiet);                      // tracked, NOT in engine.watch
  const fate2 = new FateWatch(fakeReader([EV('0xrug2', 'rugged', 900)]),
    { pointerFile: pointerFile(PTR), everyMs: 0 });
  engine.fate = fate2;
  await engine.applyFate(ASOF);
  ok(!engine.tokens.has('0xrug2'), 'a tracked-but-unlisted token is removed too');
  ok(sent.slice(sent2).every((m) => m.type !== 'feed'),
    'and writes NO "What changed" line — a line about a row nobody was shown is noise, not news');
}

// ───────────────────────── §10 an UNPUBLISHED state cannot remove a token either
section('§10  GUARD FIRES END TO END: an unpublished state removes nothing');
{
  const { Engine } = await import('../src/engine.js');
  const sent = [];
  const collector = { async start() { return this; }, get clients() { return 0; },
    broadcast(m) { sent.push(m); }, async close() {} };
  const docs = [EV('0xrug', 'rugged', 900)];
  const mk = (unpublished) => new FateWatch(fakeReader(docs),
    { pointerFile: pointerFile({ ...PTR, unpublished_states: unpublished }), everyMs: 0 });

  const blocked = new Engine({ ws: collector, fate: mk(['rugged']) });
  const st = new TokenState('0xrug'); st.status = 'watch'; st.last_ts = ASOF.ts; st.last_block = ASOF.block;
  blocked.tokens.set('0xrug', st); blocked.watch.set('0xrug', Date.now());
  await blocked.applyFate(ASOF);
  ok(blocked.tokens.has('0xrug'),
    'a state the pointer withholds does not remove the token — a removal IS a publication');
  ok(st.fate === null, 'and no fate is attached to it, so nothing can leak onto the page');
  ok(sent.filter((m) => m.type === 'feed').length === 0, 'and no line is written about it');

  const allowed = new Engine({ ws: collector, fate: mk([]) });
  const st2 = new TokenState('0xrug'); st2.status = 'watch'; st2.last_ts = ASOF.ts; st2.last_block = ASOF.block;
  allowed.tokens.set('0xrug', st2); allowed.watch.set('0xrug', Date.now());
  await allowed.applyFate(ASOF);
  ok(!allowed.tokens.has('0xrug'),
    'CONTROL: the same row, the same code, an empty list — and it IS removed');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'}`);
process.exit(failures === 0 ? 0 : 1);
