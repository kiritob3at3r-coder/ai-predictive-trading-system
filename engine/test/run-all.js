#!/usr/bin/env node
/** Runs every engine test in order and exits non-zero if any of them fails. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TESTS = ['readonly.test.js', 'sim.test.js', 'calibration.test.js', 'derived.test.js', 'block-bound.test.js', 'history.test.js', 'contract-schema.test.js', 'agent-stats.test.js', 'wallet-features.test.js', 'v22-features.test.js', 'feature-library.test.js', 'one-implementation.test.js', 'wallet-prior.test.js', 'deployer-resolution.test.js', 'launch-scam.test.js', 'launch-scam-family.test.js', 'af-family-review.test.js', 'fate-watchlist.test.js', 'node-budget.test.js', 'funnel.test.js', 'no-band-list-in-code.test.js', 'no-fixed-ports.test.js', 'band-gate.test.js', 'lp-fold-wait.test.js', 'serve-inert.test.js', 'pool-depth.test.js', 'fee-pricing.test.js', 'freshness.test.js', 'liveness-check.test.js'];
const results = [];
/* TASK BG / OWNER_RULES 1.13.3 — several of these tests spin up a REAL Engine against live data.
 * Left alone they would write their own served-feature vectors — computed under a TEST artifact —
 * into `apts.served_features`, the collection a parity run reads as "what the production engine
 * served". The record is not optional in production (the flag defaults ON in `config.js`); it is
 * off HERE, for the suite, and every row carries its `artifact` path so provenance is checkable
 * either way. */
const env = { ...process.env, APTS_SERVED_FEATURES: 'false' };
for (const t of TESTS) {
  console.log(`\n========================= ${t} =========================`);
  const r = spawnSync(process.execPath, [path.join(HERE, t)], { stdio: 'inherit', env });
  results.push({ t, code: r.status });
}
console.log('\n========================= summary =========================');
for (const r of results) console.log(`${r.code === 0 ? 'PASS' : 'FAIL'}  ${r.t}`);
process.exit(results.every((r) => r.code === 0) ? 0 : 1);
