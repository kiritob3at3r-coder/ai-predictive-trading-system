'use strict';
/**
 * OWNER_RULES 5.13 — `stillborn` STAYS UNPUBLISHED, proved by making the guard FIRE.
 *
 * The rule: the state is BUILT and VERIFIED but must not reach the page until task
 * AF's deployer resolver lands. It covers 291,355 of 478,761 tokens (60.9%) and
 * 209,220 of its 294,685 rows (71.0%) have no known deployer.
 *
 * REPORTING_RULES 7 — "a guard counts only when a test proves it triggers. Logging
 * a condition is not guarding it." So this does not inspect the source. It drives
 * the REAL `publishableFate()` and the REAL `fateCollections()` from tokenview.js
 * against REAL pointer files on disk, and it includes the control that matters:
 *
 *   §1  a published state passes through untouched               (not simply stuck off)
 *   §2  GUARD FIRES: the withheld state renders as NO FATE
 *   §3  and it is withheld WHOLE — no evidence leaks past it
 *   §4  and NO SUBSTITUTE state is invented in its place
 *   §5  CONTROL: with the SAME row and the SAME code, an empty `unpublished_states`
 *       publishes it — so §2 is caused by the rule and not by a broken read
 *   §6  the list is read from the POINTER FILE, which is how an out-of-process
 *       reader in another repo learns the policy at all
 *   §7  a pointer with no list withholds NOTHING — the policy belongs to whoever
 *       writes the pointer, and a stale hardcoded copy here would be worse
 *
 * VANTAGE (REPORTING_RULES 4): **on the server**, in-process, against temp pointer
 * files in this run's own directory. It touches no database and no live pointer.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apts-unpublished-'));
const pointer = path.join(dir, 'fate-active.json');
process.env.APTS_FATE_POINTER = pointer;

const writePointer = (unpublished) => fs.writeFileSync(pointer, JSON.stringify({
  set: 'v3', events: 'token_fate_events_v3', fate: 'token_fate_v3',
  ...(unpublished === undefined ? {} : { unpublished_states: unpublished }),
}));

writePointer(['stillborn']);
const { fateCollections, publishableFate } = require('../src/api/tokenview');

const RUGGED = { _id: '0xa', state: 'rugged', block: 70136822, ts: 1790000000, severity: 6,
  transitions: 3, evidence: { pool: '0xpool', actor: '0x3e62344e' } };
const STILLBORN = { _id: '0xb', state: 'stillborn', block: 64863920, ts: 1789598085, severity: 0,
  transitions: 2, evidence: { distinct_non_deployer_buyers: 1, deployer: null } };

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };

t('§1 a PUBLISHED state passes through untouched — the guard is not simply stuck on', () => {
  const fc = fateCollections();
  assert.deepStrictEqual(fc.unpublished, ['stillborn']);
  const out = publishableFate(RUGGED, fc);
  assert.ok(out, 'a rugged row must still be published');
  assert.strictEqual(out.state, 'rugged');
  assert.strictEqual(out.severity, 6);
});

t('§2 GUARD FIRES: an UNPUBLISHED state renders as NO FATE', () => {
  const out = publishableFate(STILLBORN, fateCollections());
  assert.strictEqual(out, null, 'stillborn must not reach the page');
});

t('§3 it is withheld WHOLE — no evidence leaks past the guard', () => {
  const out = publishableFate(STILLBORN, fateCollections());
  assert.strictEqual(out, null);
  assert.strictEqual(JSON.stringify(out).includes('stillborn'), false);
  assert.strictEqual(JSON.stringify(out).includes('distinct_non_deployer_buyers'), false);
});

t('§4 no SUBSTITUTE state is invented in its place', () => {
  const out = publishableFate(STILLBORN, fateCollections());
  // null is "we are not telling you"; `alive` would be a fabricated fact (6.7a).
  assert.notStrictEqual(out && out.state, 'alive');
  assert.notStrictEqual(out && out.state, 'stale');
  assert.strictEqual(out, null);
});

t('§5 CONTROL: same row, same code, empty list -> it IS published', () => {
  writePointer([]);
  const fc = fateCollections();
  assert.deepStrictEqual(fc.unpublished, []);
  const out = publishableFate(STILLBORN, fc);
  assert.ok(out, 'with nothing unpublished the same row must come through');
  assert.strictEqual(out.state, 'stillborn');
  // ...which proves §2 was caused by the RULE, not by a broken read.
});

t('§6 the list is read from the POINTER FILE, not hardcoded in the trader', () => {
  writePointer(['rugged']);                 // deliberately absurd, to prove it is data
  const fc = fateCollections();
  assert.deepStrictEqual(fc.unpublished, ['rugged']);
  assert.strictEqual(publishableFate(RUGGED, fc), null, 'the pointer decides, not the code');
  assert.ok(publishableFate(STILLBORN, fc), 'and stillborn is published when the pointer says so');
});

t('§7 a pointer with NO list withholds nothing, and does not throw', () => {
  writePointer(undefined);
  const fc = fateCollections();
  assert.deepStrictEqual(fc.unpublished, []);
  assert.ok(publishableFate(STILLBORN, fc));
});

t('§8 an unreadable pointer is UNKNOWN: no collection, and nothing withheld by guess', () => {
  fs.writeFileSync(pointer, 'not json at all');
  const fc = fateCollections();
  assert.strictEqual(fc.fate, null);
  assert.deepStrictEqual(fc.unpublished, []);
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} checks passed`);
