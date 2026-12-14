'use strict';
/**
 * TASK AG — THE FATE REFUSAL: ITS OWN REASON, WITH ITS OWN FIRING TEST.
 *
 * OWNER_RULES 3.21c's precedent, applied: a fate-derived refusal is a FIFTH distinct reason and
 * is never folded into `model_update`, `data_delayed`, `scam_launch` or `under_review`. Those
 * four answer four different questions and this one answers a fifth — *this token's life ended*
 * — and a reader who cannot tell them apart learns the wrong thing from all five.
 *
 * REPORTING_RULES 7 — every guard below is shown REFUSING, beside the control that proves the
 * refusal is caused by the rule rather than by a function that is stuck off:
 *
 *   §1  GUARD FIRES: a voiding fate withholds the probability, with its own reason and label
 *   §2  CONTROL: the same forecast, the same code, a fate that does NOT void -> it is SERVED
 *   §3  ALIVE BY ABSENCE: no fate row -> no refusal. Unknown does not accuse and does not void
 *   §4  the five reasons are FIVE, and the fate refusal collapses into none of them
 *   §5  the EVIDENCE travels with the reason: state, block, transaction, and which fate SET
 *   §6  ORDER: the scam refusal still outranks it; it outranks the global withhold
 *   §7  NO DRIFT: the engine's WATCHLIST_FATES and this file's FATE_VOIDS are the same set
 *   §8  OWNER_RULES 5.13: a state the reader withholds can never become a refusal either
 *   §9  OWNER_RULES 2.9: a rug on a HELD token triggers an immediate EXIT ATTEMPT, not a
 *       silent removal — and it cannot place a live order, because this tree is paper only
 *
 * VANTAGE (REPORTING_RULES 4): **on the server**, in-process. No database, no live pointer, no
 * network. §7 reads the engine's module from disk; §8 drives the real tokenview guard.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apts-ag-fate-'));
const pointer = path.join(dir, 'fate-active.json');
process.env.APTS_FATE_POINTER = pointer;
fs.writeFileSync(pointer, JSON.stringify({
  set: 'v3', events: 'token_fate_events_v3', fate: 'token_fate_v3', unpublished_states: ['stillborn'],
}));

const vis = require('../src/forecastvisibility');
const { fateCollections, publishableFate } = require('../src/api/tokenview');

let n = 0;
/* A test that returns a promise is AWAITED, not fired and forgotten. §7 is async (it imports the
 * engine's ESM module), and a `t()` that printed `ok` before the promise settled would report a
 * pass for an assertion that had not run yet — the exact shape of a guard that never fires. */
const pending = [];
const t = (name, fn) => {
  const r = fn();
  if (r && typeof r.then === 'function') {
    pending.push(r.then(() => { n++; console.log(`ok  ${name}`); },
      (e) => { console.log(`FAIL  ${name}`); throw e; }));
    return;
  }
  n++; console.log(`ok  ${name}`);
};

/* TASK AV — WAIT ON THE EVENT, NOT ON A CLOCK.
 * §9 used `await new Promise(r => setTimeout(r, 500))` before asserting the sell existed. A timing
 * sleep is not a synchronisation primitive: it is slow every time it passes and wrong the moment
 * the box is loaded, and this box runs concurrent agents. The Trader already emits `order` when a
 * paper fill is recorded, so there IS an event to wait on. The listener is attached BEFORE the
 * message that triggers it, so the event cannot be missed, and the timeout REJECTS with a named
 * failure instead of falling through to a confusing assertion. */
const once = (emitter, event, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(
    () => reject(new Error(`timed out after ${ms} ms waiting for the '${event}' event`)), ms);
  emitter.once(event, (payload) => { clearTimeout(timer); resolve(payload); });
});

const NOW = 1790000000;
const BASE = {
  forecast: { p_target: 0.12, ts: NOW - 10 },
  deployTs: NOW - 30, nowTs: NOW,
  trainingWindowS: 120, bands: null, withhold: false, dataDelayed: false, scamLaunch: null,
};
const RUG = { state: 'rugged', block: 70136822, ts: NOW - 5, tx: '0xd7a10fd0cb9cd6f2', actor: '0x3e62344e', set: 'v3' };

// ─────────────────────────────────────────────────────────────────────── §1
t('§1 GUARD FIRES: a rugged token\'s probability is WITHHELD, with its own reason', () => {
  const d = vis.forecastVisibility({ ...BASE, tokenFate: RUG });
  assert.strictEqual(d.show, false, 'the probability must not be shown');
  assert.strictEqual(d.reason, 'token_fate');
  assert.strictEqual(d.label, 'no forecast: this token’s fate ended it');
});

t('§1b and so do the other two fates that void — dev_dump and insider_dump', () => {
  for (const state of ['dev_dump', 'insider_dump']) {
    const d = vis.forecastVisibility({ ...BASE, tokenFate: { ...RUG, state } });
    assert.strictEqual(d.show, false, `${state} must void`);
    assert.strictEqual(d.reason, 'token_fate');
  }
});

// ─────────────────────────────────────────────────────────────────────── §2
t('§2 CONTROL: the SAME forecast is SERVED when the fate does not void — so §1 is the rule', () => {
  // `dumped` removes the token from the watchlist with its own label (task AG's table) but is a
  // statement about a price, not about the people behind the token, so it does not void.
  for (const state of ['dumped', 'lp_trim', 'dev_large_sell', 'graduated', 'stale', 'alive']) {
    const d = vis.forecastVisibility({ ...BASE, tokenFate: { ...RUG, state } });
    assert.strictEqual(d.show, true, `${state} must not void the forecast`);
    assert.strictEqual(d.reason, null);
  }
});

// ─────────────────────────────────────────────────────────────────────── §3
t('§3 ALIVE BY ABSENCE: no fate row is UNKNOWN, and unknown neither voids nor asserts', () => {
  for (const fate of [null, undefined, {}, { state: null }]) {
    const d = vis.forecastVisibility({ ...BASE, tokenFate: fate });
    assert.strictEqual(d.show, true, `${JSON.stringify(fate)} must not refuse`);
    assert.strictEqual(d.token_fate, null, 'and it must not fabricate an evidence block');
  }
});

// ─────────────────────────────────────────────────────────────────────── §4
t('§4 it is a FIFTH reason and collapses into none of the other four', () => {
  const four = ['model_update', 'data_delayed', 'scam_launch', 'under_review'];
  assert.ok(!four.includes(vis.REASONS.TOKEN_FATE), 'the reason key is distinct');
  assert.strictEqual(vis.REASONS.TOKEN_FATE, 'token_fate');
  const labels = four.map((r) => vis.LABELS[r]);
  assert.ok(!labels.includes(vis.LABELS.token_fate), 'and so is the sentence the page prints');
  assert.strictEqual(new Set([...labels, vis.LABELS.token_fate]).size, 5, 'five reasons, five labels');
});

// ─────────────────────────────────────────────────────────────────────── §5
t('§5 the EVIDENCE travels WITH the refusal — state, block, transaction, and which set', () => {
  const d = vis.forecastVisibility({ ...BASE, tokenFate: RUG });
  assert.strictEqual(d.token_fate.state, 'rugged');
  assert.strictEqual(d.token_fate.block, 70136822);
  assert.strictEqual(d.token_fate.tx, '0xd7a10fd0cb9cd6f2', 'the transaction the finding was made on');
  assert.strictEqual(d.token_fate.set, 'v3', 'and the fate set that said so — the reader is split (5.12)');
  // It cannot be separated from the reason: a decision that is NOT a fate refusal carries none.
  assert.strictEqual(vis.forecastVisibility({ ...BASE, tokenFate: { ...RUG, state: 'dumped' } }).token_fate, null);
});

// ─────────────────────────────────────────────────────────────────────── §6
t('§6 ORDER: the scam refusal outranks the fate refusal', () => {
  const d = vis.forecastVisibility({ ...BASE, tokenFate: RUG, scamLaunch: { flagged: true, score: 90 } });
  assert.strictEqual(d.reason, 'scam_launch',
    'the launch finding is fixed at block 0 and is the earlier, stronger statement');
});

t('§6b ORDER: the fate refusal outranks the GLOBAL WITHHOLD, data_delayed and under_review', () => {
  // With the withhold ON — which is the live configuration right now — a rugged token must say
  // so rather than say "model update in progress", which would promise a forecast that is never
  // coming. Same for a stale-data episode, and for a probability in the under-review range.
  const withheld = vis.forecastVisibility({ ...BASE, withhold: true, tokenFate: RUG });
  assert.strictEqual(withheld.reason, 'token_fate');
  const delayed = vis.forecastVisibility({ ...BASE, dataDelayed: true, tokenFate: RUG });
  assert.strictEqual(delayed.reason, 'token_fate');
  const high = vis.forecastVisibility({ ...BASE, forecast: { p_target: 0.55, ts: NOW - 10 }, tokenFate: RUG });
  assert.strictEqual(high.reason, 'token_fate');
  // CONTROL: remove the fate and each of the three answers with its OWN reason, unchanged.
  assert.strictEqual(vis.forecastVisibility({ ...BASE, withhold: true }).reason, 'model_update');
  assert.strictEqual(vis.forecastVisibility({ ...BASE, dataDelayed: true }).reason, 'data_delayed');
  assert.strictEqual(vis.forecastVisibility({ ...BASE, forecast: { p_target: 0.55, ts: NOW - 10 }, underReviewFrom: 0.40 }).reason,
    'under_review');
});

t('§6c a fate refusal needs no forecast to exist — a void probability is not a missing one', () => {
  const d = vis.forecastVisibility({ ...BASE, forecast: null, tokenFate: RUG });
  assert.strictEqual(d.reason, 'token_fate',
    'with no forecast held, the page still learns WHY there will never be one');
  assert.strictEqual(vis.forecastVisibility({ ...BASE, forecast: null }).reason, 'no_forecast',
    'CONTROL: with no fate either, it is simply no forecast, and that carries no label');
});

// ─────────────────────────────────────────────────────────────────────── §7
t('§7 NO DRIFT: the engine\'s removal table and this file\'s voiding set are the same set', async () => {
  // The two tables answer two questions — which fates REMOVE a token (the engine owns the
  // watchlist) and which VOID a probability (this one function owns the display) — and they
  // live in two repositories that cannot import each other. This is the check that keeps them
  // honest: it reads the engine's real module rather than a copy of its list.
  const engine = await import('../../engine/src/state/fate.js');
  const voidsInEngine = [...engine.WATCHLIST_FATES.entries()].filter(([, v]) => v.voids).map(([k]) => k);
  assert.deepStrictEqual(voidsInEngine.sort(), [...vis.FATE_VOIDS].sort(),
    'engine WATCHLIST_FATES(voids) === trader FATE_VOIDS');
  assert.deepStrictEqual([...engine.WATCHLIST_FATES.keys()].sort(),
    ['dev_dump', 'dumped', 'insider_dump', 'rugged'].sort(), 'and the removal table is task AG\'s table');
});

// ─────────────────────────────────────────────────────────────────────── §8
t('§8 OWNER_RULES 5.13: a state the reader WITHHOLDS can never become a refusal', () => {
  const fc = fateCollections();
  assert.deepStrictEqual(fc.unpublished, ['stillborn']);
  // The endpoint's fate read is what feeds the refusal, and the guard runs first. A withheld
  // state renders as NO FATE, so the visibility function is asked about `null` — it does not
  // get to refuse on a label the page may not even name.
  const withheld = publishableFate({ state: 'stillborn', evidence: { tx_hash: '0x1' } }, fc);
  assert.strictEqual(withheld, null, 'the guard withholds it whole');
  assert.strictEqual(vis.forecastVisibility({ ...BASE, tokenFate: withheld }).show, true,
    'and the one function, asked about nothing, refuses nothing');
  // CONTROL: the same row through the same guard with an empty list IS published — and if
  // `stillborn` were ever both published AND a voiding state, it would then refuse. It is
  // neither today, which is why the control uses the state that is.
  const published = publishableFate({ state: 'rugged', evidence: { tx_hash: '0x1' } }, fc);
  assert.strictEqual(published.state, 'rugged');
});

// ─────────────────────────────────────────────────────────────────────── §9
t('§9 OWNER_RULES 2.9: a rug on a HELD token is an exit ATTEMPT, never a silent removal', async () => {
  const { Trader } = require('../src/trader/trader');
  const { Markets } = require('../src/trader/market');
  const book = new Trader({ markets: new Markets(), variant: 'live' });
  const errors = []; book.on('error', (e) => errors.push(e));
  const notes = []; book.on('trader_note', (d) => notes.push(d.text));
  const token = '0x' + 'a'.repeat(40);
  const msg = (fate) => ({ type: 'token', v: 1, token, sym: 'KOI', status: 'dropped', ts: 100, ...(fate ? { fate } : {}) });
  const openPosition = () => {
    book.tokens.set(token, { token, sym: 'KOI', status: 'watch' });
    book.positions.set(token, { token, sym: 'KOI', entry_ts: 1, entry_mcap_usd: 1000, entry_block: 1,
      mult: 1, hi: 1, lo: 1, said: 0.3, status: 'open' });
  };

  /* CONTROL FIRST: the same dropped message with NO fate closes nothing. So §9 is the rug and
   * not the eviction — a held token is not exited merely because the engine released it. */
  openPosition();
  book.onToken(msg(null));
  assert.strictEqual(book.positions.has(token), true, 'no fate: the position is untouched');
  assert.strictEqual(book.tokens.has(token), true, 'and 2.9 keeps the held token rather than dropping it');

  // GUARD FIRES: the same message carrying a rug closes it, with its own reason.
  // The fill is modelled asynchronously (fee resolution, block delay), so the ORDER lands a beat
  // after `onToken` returns — awaited on the `order` EVENT, subscribed before the rug arrives.
  const sold = once(book, 'order', 30000);
  book.onToken(msg({ state: 'rugged', block: 5, tx: '0xbeef' }));
  assert.strictEqual(book.positions.has(token), false, 'the rug closed the position');
  const emitted = await sold;
  const sell = book.orders.find((o) => o.side === 'sell');
  assert.ok(sell, 'a paper sell was recorded');
  assert.strictEqual(emitted, sell, 'and the order EVENT carried that same sell — the page is told');
  assert.strictEqual(sell.result, 'fate_rugged',
    'with its OWN exit reason — never folded into stop or timeout, which are price and clock rules');
  assert.ok(notes.some((x) => /rugged/.test(x) && /2\.9/.test(x)),
    'and the reader is told why, naming the rule');
  assert.strictEqual(errors.length, 0, 'and nothing threw');

  // AND ONLY A RUG. 2.9 names `rugged`; widening it would be inventing a trading rule (8.10).
  for (const state of ['dev_dump', 'insider_dump', 'dumped']) {
    const b2 = new Trader({ markets: new Markets(), variant: 'live' });
    b2.on('error', () => {});
    b2.tokens.set(token, { token, sym: 'KOI', status: 'watch' });
    b2.positions.set(token, { token, sym: 'KOI', entry_ts: 1, entry_mcap_usd: 1000, entry_block: 1,
      mult: 1, hi: 1, lo: 1, said: 0.3, status: 'open' });
    b2.onToken(msg({ state, block: 5, tx: '0xbeef' }));
    assert.strictEqual(b2.positions.has(token), true, `${state} must NOT force an exit — 2.9 names rugged`);
    b2.stop();
  }

  /* TASK AV — GUARD FIRES: AN EXIT THAT CANNOT BE PRICED IS STILL RECORDED (OWNER_RULES 2.9).
   *
   * This is the defect §9 caught. `computeFill` THROWS when OWNER_RULES 6.3 cannot read or measure
   * a fee, and `_exit` had already deleted the position before that await — so the position and
   * the token both vanished with an `error` event as their only trace.
   *
   * TASK AW AMENDED THE VEHICLE, NOT THE RULE. This case used to drive the unpriceable exit with
   * a RUG. Under OWNER_RULES 3.29 a rug is no longer an unknown — it is a VALUED total loss (see
   * test/rugvaluation.test.js), so the two facts must be exercised separately or they merge. The
   * unpriceable exit is therefore driven here by a TIMEOUT on a token whose fee cannot be read,
   * which is the same code path and the same guard, and the rug's own valuation is asserted
   * immediately below.
   *
   * Forced deterministically by turning OFF the suite's fee stand-in for this book alone, on a
   * token address it has never seen (the fee cache is per token). REPORTING_RULES 7: the guard is
   * shown FIRING, and the control above — the same code with a priceable token — is what proves
   * the firing is caused by the rule and not by a path that is simply stuck. */
  const standin = process.env.APTS_TEST_FEE_STANDIN;
  delete process.env.APTS_TEST_FEE_STANDIN;
  const unpriceable = '0x' + 'c'.repeat(40);
  const b4 = new Trader({ markets: new Markets(), variant: 'live' });
  const errs4 = []; b4.on('error', (e) => errs4.push(e));
  const notes4 = []; b4.on('trader_note', (d) => notes4.push(d.text));
  const equityBefore = b4.bankroll.equity, tradesBefore = b4.bankroll.trades;
  b4.tokens.set(unpriceable, { token: unpriceable, sym: 'NOFEE', status: 'watch' });
  b4.positions.set(unpriceable, { token: unpriceable, sym: 'NOFEE', entry_ts: 1, entry_mcap_usd: 1000,
    entry_block: 1, mult: 1, hi: 1, lo: 1, said: 0.3, status: 'open' });
  const sold4 = once(b4, 'order', 30000);
  await b4._exit(unpriceable, 'timeout');
  const unpricedSell = await sold4;
  assert.strictEqual(b4.positions.has(unpriceable), false, 'the exit closed the position');
  assert.strictEqual(unpricedSell.result, 'timeout',
    'the exit ATTEMPT is recorded with its own reason even though no fill could be computed');
  assert.strictEqual(unpricedSell.priced, false, 'and it says so: priced === false');
  assert.strictEqual(unpricedSell.pnl_usd, null,
    'the P&L is UNKNOWN, not a fabricated $0.00 (OWNER_RULES 6.7a)');
  assert.ok(/UNTRADEABLE|UNPRICEABLE/.test(unpricedSell.unpriced_reason || ''),
    'and the reason travels with the record');
  assert.strictEqual(b4.bankroll.equity, equityBefore, 'the bankroll is not moved by a number we do not have');
  assert.strictEqual(b4.bankroll.trades, tradesBefore, 'and an unpriced exit is not counted as a priced trade');
  assert.strictEqual(b4.unpricedExits, 1, 'it is counted as a measurement gap instead (OWNER_RULES 3.26)');
  assert.strictEqual(b4.rugTotalLosses || 0, 0,
    'and NOT as a rug loss — 3.29 and 3.28a are two different facts and never merge');
  assert.ok(notes4.some((x) => /UNKNOWN/.test(x) && /could not be priced/.test(x)),
    'the reader is told the exit happened and that its P&L is unknown — never a silent removal');
  assert.strictEqual(errs4.length, 0, 'a fee refusal is a ruled-on condition (6.3), not a fault');
  b4.stop();

  /* TASK AW — GUARD FIRES: A RUG ON THE SAME UNPRICEABLE TOKEN IS A VALUED TOTAL LOSS.
   * Same book shape, same unreadable fee, same fate message as the case above used to use. Under
   * OWNER_RULES 3.29 it does NOT come out unpriced: the pool returns nothing, so the position is
   * valued at zero and the bankroll takes the loss. Full assertions live in
   * test/rugvaluation.test.js; this one exists here so §9's own file records the distinction. */
  const rugged = '0x' + 'd'.repeat(40);
  const b5 = new Trader({ markets: new Markets(), variant: 'live' });
  const errs5 = []; b5.on('error', (e) => errs5.push(e));
  const equityBefore5 = b5.bankroll.equity;
  b5.tokens.set(rugged, { token: rugged, sym: 'NOFEE2', status: 'watch' });
  b5.positions.set(rugged, { token: rugged, sym: 'NOFEE2', entry_ts: 1, entry_mcap_usd: 1000,
    entry_block: 1, mult: 1, hi: 1, lo: 1, said: 0.3, status: 'open' });
  const sold5 = once(b5, 'order', 30000);
  b5.onToken({ type: 'token', v: 1, token: rugged, sym: 'NOFEE2', status: 'dropped', ts: 100,
    fate: { state: 'rugged', block: 5, tx: '0xbeef' } });
  const rugSell = await sold5;
  if (standin !== undefined) process.env.APTS_TEST_FEE_STANDIN = standin;
  assert.strictEqual(rugSell.result, 'fate_rugged');
  assert.strictEqual(rugSell.priced, true, 'a rug is VALUED, not unpriced (OWNER_RULES 3.29)');
  assert.strictEqual(rugSell.exit_valuation, 'rug_total_loss');
  assert.ok(rugSell.pnl_usd < 0, 'and it is a LOSS, not an unknown: ' + rugSell.pnl_usd);
  assert.ok(b5.bankroll.equity < equityBefore5, 'the bankroll takes it — the money is gone');
  assert.strictEqual(b5.rugTotalLosses, 1);
  assert.strictEqual(b5.unpricedExits || 0, 0, 'and it is NOT counted as a measurement gap');
  assert.strictEqual(errs5.length, 0);
  b5.stop();

  // A rug on a token this book does NOT hold changes nothing about positions.
  const b3 = new Trader({ markets: new Markets(), variant: 'live' });
  b3.on('error', () => {});
  b3.tokens.set(token, { token, sym: 'KOI', status: 'watch' });
  b3.onToken(msg({ state: 'rugged', block: 5, tx: '0xbeef' }));
  assert.strictEqual(b3.orders.length, 0, 'an unheld rugged token places no order at all');
  b3.stop();
  book.stop();
});

Promise.all(pending).then(() => {
  console.log(`\n${n} checks passed`);
  fs.rmSync(dir, { recursive: true, force: true });
  /* §9 constructs real Trader books, and a Trader opens the indexer swap source — an open Mongo
   * client keeps the process alive for ever. Closed explicitly, and the exit is explicit too, so
   * a hang is impossible rather than merely unlikely. */
  require('../src/db/readonly').close().catch(() => {}).then(() => process.exit(0));
}, (e) => {
  fs.rmSync(dir, { recursive: true, force: true });
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
