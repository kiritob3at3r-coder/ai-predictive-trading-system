#!/usr/bin/env node
/**
 * CENSUS of the launch-time scam score over every launch the indexer holds. (OWNER_RULES 3.21.)
 *
 * WHY A CENSUS. This project has had two headline numbers dissolve under scrutiny — a "+8.21%
 * edge" that did not exist on the served population, and a "2.9% deployer mismatch" that was
 * actually 0. Both were samples of a proxy. `af_token_launch` holds 310,339 rows; that is small
 * enough to measure in full, so it is measured in full and the denominator is printed on every
 * line.
 *
 * NO LOOK-AHEAD. Every launcher statistic for a token launched at block B counts only tokens
 * launched BEFORE B whose fate was already known AT B. That is done with a two-pointer sweep over
 * (launches sorted by launch block) and (fates sorted by fate block), so the counts advance with
 * the clock and can never see the future.
 */
import { MongoClient } from 'mongodb';
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';

const idx = await getIndexerDb();
const cl = new MongoClient(CONFIG.APTS_MONGO_URL); await cl.connect();
const apts = cl.db(CONFIG.APTS_MONGO_DB);

console.log('loading af_token_launch …');
const launches = await apts.collection('af_token_launch')
  .find({}, { projection: { token: 1, launcher: 1, block: 1, value_wei: 1, input_len: 1, selector: 1, tx_hash: 1 } })
  .toArray();
console.log(`  ${launches.length} launches`);

console.log('loading token_fate …');
const fateRows = await idx.collection('token_fate')
  .find({}, { projection: { token: 1, state: 1, block: 1 } }).toArray();
const fateBy = new Map();
for (const f of fateRows) if (f.token) fateBy.set(f.token, { state: f.state, block: Number(f.block) });
console.log(`  ${fateRows.length} fate rows; ${fateBy.size} distinct tokens`);

const isRug = (s) => s === 'rugged' || s === 'lp_trim';

// Fate events sorted by the block at which the fate became known.
const fateSorted = [...fateBy.entries()].map(([t, v]) => ({ token: t, ...v }))
  .filter((f) => Number.isFinite(f.block)).sort((a, b) => a.block - b.block);

launches.sort((a, b) => a.block - b.block);

// --- global baseline sweep -------------------------------------------------------------------
// launchedBefore is not needed for the rate; the baseline is rugged/fate_known as of B.
let gi = 0, gRug = 0, gKnown = 0;
const baselineAt = [];   // parallel to launches
for (const L of launches) {
  while (gi < fateSorted.length && fateSorted[gi].block <= L.block) {
    gKnown++; if (isRug(fateSorted[gi].state)) gRug++; gi++;
  }
  baselineAt.push({ rugged: gRug, fate_known: gKnown });
}

// --- per-launcher sweep ----------------------------------------------------------------------
const byLauncher = new Map();
for (const L of launches) {
  if (!L.launcher) continue;
  if (!byLauncher.has(L.launcher)) byLauncher.set(L.launcher, []);
  byLauncher.get(L.launcher).push(L);
}
const launcherStatAt = new Map();   // token -> {rugged, fate_known}
for (const [lc, toks] of byLauncher) {
  const fates = toks.map((t) => fateBy.get(t.token)).filter((f) => f && Number.isFinite(f.block))
    .sort((a, b) => a.block - b.block);
  let i = 0, rug = 0, known = 0;
  for (const t of toks) {                       // already block-sorted (launches was sorted)
    while (i < fates.length && fates[i].block <= t.block) { known++; if (isRug(fates[i].state)) rug++; i++; }
    launcherStatAt.set(t.token, { rugged: rug, fate_known: known });
  }
}
console.log(`  ${byLauncher.size} distinct launchers`);

// --- the launcher component, for every launch -------------------------------------------------
const MIN_N = 25;
let noLauncher = 0, thinHistory = 0;
const buckets = { ge3x: 0, ge2x: 0, under2x: 0 };
const candidates = [];
for (let k = 0; k < launches.length; k++) {
  const L = launches[k];
  if (!L.launcher) { noLauncher++; continue; }
  const s = launcherStatAt.get(L.token);
  if (!s || s.fate_known < MIN_N) { thinHistory++; continue; }
  const b = baselineAt[k];
  const base = b.fate_known ? b.rugged / b.fate_known : 0;
  if (!(base > 0)) { thinHistory++; continue; }
  const ratio = (s.rugged / s.fate_known) / base;
  if (ratio >= 3) { buckets.ge3x++; candidates.push({ ...L, ratio, tier: 3, s, base }); }
  else if (ratio >= 2) { buckets.ge2x++; candidates.push({ ...L, ratio, tier: 2, s, base }); }
  else buckets.under2x++;
}
const N = launches.length;
const pct = (x) => `${((100 * x) / N).toFixed(2)}%`;
console.log('\n--- component 1 (launcher reputation), census denominator = ' + N + ' launches ---');
console.log(`  bare CREATE, no launcher contract      ${noLauncher}  ${pct(noLauncher)}`);
console.log(`  launcher history < ${MIN_N} known fates    ${thinHistory}  ${pct(thinHistory)}   -> UNKNOWN, never scored`);
console.log(`  launcher rug rate  >= 3x baseline      ${buckets.ge3x}  ${pct(buckets.ge3x)}   (+50)`);
console.log(`  launcher rug rate  2x..3x baseline     ${buckets.ge2x}  ${pct(buckets.ge2x)}   (+25)`);
console.log(`  launcher rug rate  <  2x baseline      ${buckets.under2x}  ${pct(buckets.under2x)}   (+0)`);
console.log(`\n  only a launch scoring >= 25 on the launcher can ever reach the flag threshold of 75,`);
console.log(`  so the decode below runs on ${candidates.length} candidates (${pct(candidates.length)}), not on all ${N}.`);

// --- outcome of the candidates, and of everything else ----------------------------------------
function rugRate(rows) {
  let r = 0, k = 0;
  for (const x of rows) { const f = fateBy.get(x.token); if (f) { k++; if (isRug(f.state)) r++; } }
  return { rugged: r, known: k, rate: k ? r / k : null };
}
const candSet = new Set(candidates.map((c) => c.token));
const rest = launches.filter((l) => !candSet.has(l.token));
const rc = rugRate(candidates), rr = rugRate(rest);
console.log('\n--- eventual fate (this is the OUTCOME, not an input; look-ahead is fine HERE) ---');
console.log(`  launcher-flagged candidates : ${rc.rugged}/${rc.known} rugged = ${(100 * rc.rate).toFixed(2)}%`);
console.log(`  everything else             : ${rr.rugged}/${rr.known} rugged = ${(100 * rr.rate).toFixed(2)}%`);

await apts.collection('af_launch_candidates').deleteMany({});
if (candidates.length) {
  for (let i = 0; i < candidates.length; i += 5000) {
    await apts.collection('af_launch_candidates').insertMany(
      candidates.slice(i, i + 5000).map((c) => ({ _id: c.token, ...c, s: undefined })), { ordered: false });
  }
}
console.log(`\nwrote ${candidates.length} candidates to apts.af_launch_candidates`);
await cl.close(); await closeIndexerDb();
