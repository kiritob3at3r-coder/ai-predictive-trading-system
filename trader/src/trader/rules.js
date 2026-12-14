'use strict';
/**
 * Trading rules — ARCHITECTURE "How the Trader decides".
 *
 * LOCKED values live here, in code, and cannot be changed by a proposal or by any API call.
 * TUNABLE values live in the active `versions` document in the apts DB and are the ONLY
 * things a proposal may change — and only after POST /api/proposals/:id/decision with a
 * valid admin token (see src/proposals.js; test/proposals.test.js proves nothing else moves them).
 */

const LOCKED = Object.freeze({
  paper_only: true,             // no keys, no signing, no transactions — ever
  size_usd: 5,                  // $5 paper per entry
  bankroll_start_usd: 100,      // starting paper bankroll
  max_entry_mcap_usd: 30000,    // "mcap <= $30K"
  max_open_positions: 3,        // "fewer than 3 open"
  max_dev_share: 0.15,          // "dev share <= 15%"
  require_no_crew_exits: true,  // "no crew exits"
  target_mult: 1.5,             // exit +50%
  stop_mult: 0.5,               // exit -50%
  timeout_s: 300,               // exit at 300 s
  p_cap: 0.80,                  // "p above 0.80 is capped at 0.80"
  exit_check_ms: 1000           // exits checked every second (and on every trade of the token)
});

const TUNABLE_KEYS = Object.freeze(['gate_p', 'edge_min', 'p_break', 'follow_through_min', 'wash_cluster_threshold']);

/**
 * The two rules that compare a probability against a threshold. The rank-matched naive shadow
 * book skips exactly these two and keeps every other rule — see the "RANK-MATCHED SHADOW" block
 * in trader.js. Nothing else may ever be skipped, and the live book never skips anything.
 */
const PROBABILITY_RULE_KEYS = Object.freeze(['gate_p', 'edge_min']);

const DEFAULT_TUNABLES = Object.freeze({
  gate_p: 0.65,                 // calibrated p >= 0.65
  edge_min: 0.10,               // p - naive >= 0.10
  p_break: 0.40,                // exit when p < 0.40
  follow_through_min: 0,        // expected followers that must be in before entry
  wash_cluster_threshold: 5     // >=5 buyers sharing one funder = wash cluster, never enter
});

/** Anything a proposal touches must be a tunable key; everything else is rejected outright. */
function validateTunables(patch) {
  const bad = Object.keys(patch || {}).filter((k) => !TUNABLE_KEYS.includes(k));
  if (bad.length) {
    const err = new Error(`not tunable: ${bad.join(', ')}. Locked values live in code and cannot be proposed.`);
    err.code = 'LOCKED_VALUE';
    throw err;
  }
  for (const [k, v] of Object.entries(patch || {})) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`tunable ${k} must be a finite number`);
    if (k === 'gate_p' && (v < 0.3 || v > 0.99)) throw new Error('gate_p out of range');
    if (k === 'edge_min' && (v < 0 || v > 0.5)) throw new Error('edge_min out of range');
    if (k === 'p_break' && (v < 0 || v > 0.9)) throw new Error('p_break out of range');
    if (k === 'follow_through_min' && (v < 0 || v > 10)) throw new Error('follow_through_min out of range');
    if (k === 'wash_cluster_threshold' && (v < 2 || v > 50)) throw new Error('wash_cluster_threshold out of range');
  }
  return true;
}

/** p used by every decision: calibrated, then capped. */
function effectiveP(p) {
  return Math.min(Number(p), LOCKED.p_cap);
}

/**
 * The entry gate. Returns { pass, p, reasons: [...], ignored: [...] } — reasons always explain a
 * rejection, so a "no" is never silent and never invented.
 *
 * `opts.ignoreProbabilityRules` drops the two threshold rules (gate_p, edge_min) and ONLY those.
 * It exists for the rank-matched shadow book, which is matched on the live book's trade COUNT
 * instead of on a threshold. Every other rule — mcap, dev share, crew exits, open slots,
 * follow-through, wash clusters — still applies exactly as it does to the live book.
 */
function entryGate(ctx, tunables, opts) {
  const t = Object.assign({}, DEFAULT_TUNABLES, tunables || {});
  const skipProbabilityRules = Boolean(opts && opts.ignoreProbabilityRules);
  const p = effectiveP(ctx.p_target);
  const reasons = [];
  if (!skipProbabilityRules) {
    if (!(p >= t.gate_p)) reasons.push(`p ${p.toFixed(3)} < gate ${t.gate_p}`);
    if (!(p - ctx.naive >= t.edge_min)) reasons.push(`edge ${(p - ctx.naive).toFixed(3)} < ${t.edge_min}`);
  }
  if (!(ctx.dev_share !== null && ctx.dev_share !== undefined && ctx.dev_share <= LOCKED.max_dev_share))
    reasons.push(`dev share ${ctx.dev_share === null || ctx.dev_share === undefined ? 'unknown' : (ctx.dev_share * 100).toFixed(1) + '%'} > ${LOCKED.max_dev_share * 100}%`);
  if (LOCKED.require_no_crew_exits && ctx.crew_exits > 0) reasons.push(`${ctx.crew_exits} crew exit(s)`);
  if (!(ctx.mcap_usd > 0 && ctx.mcap_usd <= LOCKED.max_entry_mcap_usd))
    reasons.push(`mcap ${ctx.mcap_usd ? '$' + Math.round(ctx.mcap_usd) : 'unknown'} outside 0..$${LOCKED.max_entry_mcap_usd}`);
  if (!(ctx.open_positions < LOCKED.max_open_positions)) reasons.push(`${ctx.open_positions} positions already open`);
  if (ctx.followers_in !== undefined && ctx.followers_in < t.follow_through_min)
    reasons.push(`${ctx.followers_in} follow-throughs < ${t.follow_through_min}`);
  if (ctx.wash_cluster_size !== undefined && ctx.wash_cluster_size >= t.wash_cluster_threshold)
    reasons.push(`wash cluster of ${ctx.wash_cluster_size} shared-funder buyers`);
  return { pass: reasons.length === 0, p, reasons, ignored: skipProbabilityRules ? [...PROBABILITY_RULE_KEYS] : [] };
}

/** Exit rule. Returns "target" | "stop" | "timeout" | "broke" | null. */
function exitReason(pos, ctx, tunables) {
  const t = Object.assign({}, DEFAULT_TUNABLES, tunables || {});
  if (ctx.mult >= LOCKED.target_mult) return 'target';
  if (ctx.mult <= LOCKED.stop_mult) return 'stop';
  if (ctx.held_s >= LOCKED.timeout_s) return 'timeout';
  if (ctx.p !== null && ctx.p !== undefined && ctx.p < t.p_break) return 'broke';
  return null;
}

module.exports = { LOCKED, TUNABLE_KEYS, PROBABILITY_RULE_KEYS, DEFAULT_TUNABLES, validateTunables, effectiveP, entryGate, exitReason };
