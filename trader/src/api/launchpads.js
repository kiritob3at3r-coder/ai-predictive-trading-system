'use strict';
/**
 * PG-6, the Launchpads page — server side (apts-v2-rulings-R2b.md, OWNER_RULES 1.30).
 *
 * Reads ONLY: apts.factory_census_v2 (latest row per factory), golden/owner_factory_decisions.json,
 * apts.launch_type_v2. Nothing is computed in the browser (1.30.1), so every displayed value is
 * produced here, including every "unknown (reason)" string — never 0, never blank (1.2).
 *
 * The owner secret lives in a file OUTSIDE every git repository, mode 600 (3.2). It is never logged,
 * never returned, and never embedded in page code. Writes APPEND to the decisions file and never
 * overwrite (3.4). The token-level recompute is QUEUED for apts-r2-census (ruling 1.31.1(d)); this
 * the serving path never calls the node (ruling 1.30.6).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { col } = require('../db/apts');

const REPO = '/home/apts';
const DECISIONS_FILE = path.join(REPO, 'golden/owner_factory_decisions.json');
const SECRET_FILE = process.env.APTS_LAUNCHPADS_SECRET_FILE || '/var/lib/apts/launchpads-owner-secret';
const EXPLORER = (a) => `https://robin.etherscan.io/address/${a}`;
const GMGN = (a) => `https://gmgn.ai/robinhood/token/${a}`;
const TXLINK = (h) => `https://robin.etherscan.io/tx/${h}`;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/** the owner secret, read from disk every time so rotating the file needs no restart */
function secret() {
  try { return fs.readFileSync(SECRET_FILE, 'utf8').trim(); } catch { return ''; }
}
function secretOk(given) {
  const want = secret();
  if (!want || typeof given !== 'string' || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  if (a.length !== b.length) { crypto.timingSafeEqual(b, b); return false; }
  return crypto.timingSafeEqual(a, b);
}

function readDecisions() {
  try { return JSON.parse(fs.readFileSync(DECISIONS_FILE, 'utf8')); }
  catch { return { entries: [] }; }
}
/** a factory's current decision and name = its LATEST entry carrying each (3.4) */
function currentOf(entries, addr) {
  const a = String(addr).toLowerCase();
  let decision = null, name = null, note = null, at = null;
  for (const e of entries) {
    const ea = String(e.address ?? e.factory ?? '').toLowerCase();
    if (ea !== a) continue;
    if (e.action === 'clear') { decision = null; at = e.time ?? at; continue; }
    if (e.decision !== undefined && e.decision !== null) { decision = e.decision; at = e.time ?? e.written_at ?? at; }
    if (e.action === 'set_decision' && e.new_value !== undefined) { decision = e.new_value; at = e.time ?? at; }
    if (e.name) name = e.name;
    if (e.action === 'set_name' && e.new_value !== undefined) { name = e.new_value; at = e.time ?? at; }
    if (e.note) note = e.note;
  }
  return { decision, name, note, at };
}

const unknown = (reason) => ({ unknown: true, text: `unknown (${reason})` });
const pct = (v) => (v === null || v === undefined ? unknown('no known results to divide by') : { unknown: false, text: (v * 100).toFixed(1) + '%', value: v });

/** one row exactly as the page prints it */
function rowOf(census, cur, addr) {
  const a = String(addr).toLowerCase();
  if (!census) {
    return { factory: a, explorer: EXPLORER(a), owner_name: cur.name ?? null,
      in_census: false,
      how_found: unknown('this launchpad has not been checked yet'), tokens_created: unknown('this launchpad has not been checked yet'),
      tokens_with_pool: unknown('this launchpad has not been checked yet'), sample_size: unknown('this launchpad has not been checked yet'),
      rug: unknown('this launchpad has not been checked yet'), not_rug: unknown('this launchpad has not been checked yet'),
      unknown_count: unknown('this launchpad has not been checked yet'), rug_share: unknown('this launchpad has not been checked yet'),
      unknown_share: unknown('this launchpad has not been checked yet'),
      automatic_status: unknown('this launchpad has not been checked yet'),
      owner_decision: cur.decision ?? null,
      effective_status: cur.decision ?? unknown('not checked yet, and not looked at by hand'),
      last_census: unknown('never checked'), disagree: false };
  }
  const how = census.by_fallback > census.by_emitter ? 'tx_to_fallback' : 'emitter';
  const auto = census.automatic_status ?? null;
  const eff = cur.decision ?? auto;
  return { factory: a, explorer: EXPLORER(a), owner_name: cur.name ?? null, in_census: true,
    how_found: { unknown: false, text: how, by_emitter: census.by_emitter, by_fallback: census.by_fallback },
    tokens_created: { unknown: false, text: String(census.tokens_created), value: census.tokens_created },
    tokens_with_pool: { unknown: false, text: String(census.tokens_with_pool), value: census.tokens_with_pool },
    sample_size: { unknown: false, text: String(census.sample_size), value: census.sample_size },
    rug: { unknown: false, text: String(census.rug), value: census.rug },
    not_rug: { unknown: false, text: String(census.not_rug), value: census.not_rug },
    unknown_count: { unknown: false, text: String(census.unknown), value: census.unknown },
    rug_share: pct(census.rug_share),
    unknown_share: census.sample_size ? pct(census.unknown_share ?? 0) : unknown('nothing was sampled'),
    automatic_status: auto ? { unknown: false, text: auto, value: auto } : unknown('status not computed'),
    owner_decision: cur.decision ?? null,
    effective_status: eff ? (typeof eff === 'string' ? { unknown: false, text: eff, value: eff } : eff) : unknown('no status'),
    insufficient_reason: census.insufficient_reason ?? null,
    unknown_reasons: census.unknown_reasons ?? {},
    last_census: { unknown: false, text: census.census_date, value: census.census_date },
    disagree: !!(cur.decision && auto && cur.decision !== auto) };
}

async function latestCensusFor(addrs) {
  const C = await col('factory_census_v2');
  const rows = await C.aggregate([
    { $match: { factory: { $in: addrs.map((a) => String(a).toLowerCase()) } } },
    { $sort: { census_date: -1 } },
    { $group: { _id: '$factory', d: { $first: '$$ROOT' } } },
  ], { allowDiskUse: true }).toArray();
  return new Map(rows.map((r) => [r._id, r.d]));
}

/** 2.1 — every factory over 100 tokens, PLUS every factory with an owner decision or name */
async function list() {
  const C = await col('factory_census_v2');
  const file = readDecisions();
  const entries = file.entries ?? [];
  const named = [...new Set(entries.map((e) => String(e.address ?? e.factory ?? '').toLowerCase()).filter((a) => ADDR_RE.test(a)))];

  const big = await C.aggregate([
    { $match: { tokens_created: { $gt: 100 } } },
    { $sort: { census_date: -1 } },
    { $group: { _id: '$factory', d: { $first: '$$ROOT' } } },
  ], { allowDiskUse: true }).toArray();
  const byAddr = new Map(big.map((r) => [r._id, r.d]));
  const extra = named.filter((a) => !byAddr.has(a));
  if (extra.length) for (const [a, d] of await latestCensusFor(extra)) byAddr.set(a, d);

  const all = [...new Set([...byAddr.keys(), ...named])];
  const rows = all.map((a) => rowOf(byAddr.get(a) ?? null, currentOf(entries, a), a));
  rows.sort((x, y) => (y.tokens_created.value ?? -1) - (x.tokens_created.value ?? -1));
  return { census_dates: [...new Set(big.map((r) => r.d.census_date))].sort().reverse(),
    default_list_rule: 'tokens_created > 100, plus every factory with an owner decision or name (2.1)',
    rows };
}

/** 2.4 — one address, even outside the default list */
async function search(addr) {
  const a = String(addr || '').toLowerCase();
  if (!ADDR_RE.test(a)) return { error: 'not_an_address' };
  const file = readDecisions();
  const c = (await latestCensusFor([a])).get(a) ?? null;
  const cur = currentOf(file.entries ?? [], a);
  if (!c && !cur.decision && !cur.name) return { found: false, message: 'not found as a factory', factory: a, explorer: EXPLORER(a) };
  return { found: true, row: rowOf(c, cur, a) };
}

/** 2.5 — the factory detail: every sampled token with its evidence, plus history */
async function detail(addr) {
  const a = String(addr || '').toLowerCase();
  if (!ADDR_RE.test(a)) return { error: 'not_an_address' };
  const C = await col('factory_census_v2'), L = await col('launch_type_v2');
  const rows = await C.find({ factory: a }).sort({ census_date: -1 }).toArray();
  if (!rows.length) return { found: false, message: 'not found as a factory', factory: a, explorer: EXPLORER(a) };
  const latest = rows[0];
  const file = readDecisions();
  const cur = currentOf(file.entries ?? [], a);

  const samples = latest.samples ?? [];
  const tokens = samples.map((s) => s.token);
  const lt = tokens.length ? await L.find({ _id: { $in: tokens } }, { projection: { _id: 1, launch_type: 1 } }).toArray() : [];
  const ltOf = new Map(lt.map((x) => [x._id, x.launch_type]));

  const sampled = samples.map((s) => ({
    token: s.token, explorer: EXPLORER(s.token), gmgn: GMGN(s.token),
    launch_type: ltOf.get(s.token) ?? null,
    result: s.verdict,
    reason: s.verdict === 'UNKNOWN' ? (s.reason ?? 'unstated') : (s.why ?? null),
    evidence: s.verdict === 'RUG' || s.removal_tx ? {
      removal_tx: s.removal_tx, removal_tx_link: s.removal_tx ? TXLINK(s.removal_tx) : null,
      remover: s.remover, remover_explorer: s.remover ? EXPLORER(s.remover) : null,
      limb: s.limb, main_pool: s.main_pool, venue: s.venue,
      reserve_usd: s.reserve_usd, reserve_source: s.reserve_source, reserve_read_at_block: s.reserve_read_at_block,
      last_buy_usd: s.last_buy_usd, last_buy_block: s.last_buy_block,
      as_of_block: s.as_of_block, deployer: s.deployer,
    } : null,
  }));
  const sampleNote = samples.length ? null : 'unknown (this check ran before we started keeping the sampled tokens)';

  const history = [
    ...rows.map((r) => ({ kind: 'daily check', date: r.census_date, automatic_status: r.automatic_status,
      rug: r.rug, not_rug: r.not_rug, unknown: r.unknown, tokens_created: r.tokens_created })),
    ...(file.entries ?? []).filter((e) => String(e.address ?? e.factory ?? '').toLowerCase() === a)
      .map((e) => ({ kind: 'owner', time: e.time ?? e.written_at ?? null, action: e.action ?? 'seeded',
        new_value: e.new_value ?? e.decision ?? e.name ?? null, previous_value: e.previous_value ?? null, note: e.note ?? null })),
  ];
  return { found: true, row: rowOf(latest, cur, a), sampled, sample_note: sampleNote, history };
}

/** 3.1–3.5 — an owner action. Appends; never overwrites. */
async function decide(body, opts = {}) {
  const decisionsFile = opts.decisionsFile ?? DECISIONS_FILE;
  const decisionsCol = opts.decisionsCol ?? 'owner_factory_decisions_v2';
  const jobsCol = opts.jobsCol ?? 'r2_recompute_jobs';
  const a = String(body.factory || '').toLowerCase();
  if (!ADDR_RE.test(a)) return { status: 400, body: { error: 'not_an_address' } };
  const action = String(body.action || '');
  if (!['set_decision', 'clear', 'set_name', 'add_note'].includes(action)) return { status: 400, body: { error: 'unknown_action' } };
  const value = body.value === undefined ? null : body.value;
  if (action === 'set_decision' && !['OFFICIAL', 'SCAM', 'INFRASTRUCTURE'].includes(value)) return { status: 400, body: { error: 'decision must be OFFICIAL, SCAM or INFRASTRUCTURE' } };

  const file = (() => { try { return JSON.parse(fs.readFileSync(decisionsFile, 'utf8')); } catch { return { entries: [] }; } })();
  file.entries = file.entries ?? [];
  const before = currentOf(file.entries, a);
  const previous = action === 'set_name' ? (before.name ?? null) : (before.decision ?? null);

  const entry = { time: Math.floor(Date.now() / 1000), address: a, action,
    new_value: action === 'clear' ? null : value, previous_value: previous,
    note: body.note ? String(body.note).slice(0, 2000) : null, explorer: EXPLORER(a) };
  file.entries.push(entry);                                     // APPEND ONLY (3.4)
  fs.writeFileSync(decisionsFile, JSON.stringify(file, null, 2) + '\n');

  const after = currentOf(file.entries, a);
  const D = await col(decisionsCol);
  await D.updateOne({ _id: a }, { $set: { _id: a, name: after.name ?? null, decision: after.decision ?? null,
    note: entry.note, source: 'page', updated_at: entry.time } }, { upsert: true });

  // effective status recomputes at once, from the database (no node call)
  const c = (await latestCensusFor([a])).get(a) ?? null;
  const row = rowOf(c, after, a);

  /*
   * The token-level recompute is QUEUED, never spawned (owner ruling 1.31.1(d)). The web server
   * starts no processes: it writes a job row and returns. apts-r2-census drains the queue, which is
   * the service that already owns the census and so already owns the node budget and the O-3 gate.
   * A page request that forks a long-running job has no supervision, no memory ceiling and no lag
   * gate, and nothing restarts it if it dies.
   */
  let job = null;
  const infraChanged = (previous === 'INFRASTRUCTURE') !== (after.decision === 'INFRASTRUCTURE');
  if (infraChanged) {
    const jobId = `${a}:${entry.time}`;
    await (await col(jobsCol)).updateOne({ _id: jobId }, { $set: { _id: jobId, factory: a, phase: 'queued',
      total: null, done: 0, started_at: entry.time, queued_by: 'launchpads page', claimed_by: null } }, { upsert: true });
    job = jobId;
  }
  return { status: 200, body: { ok: true, appended: entry, row, recompute_job: job,
    note: infraChanged ? 'This launchpad is now marked as infrastructure. Its tokens are being recounted; the result appears here when that finishes.' : 'no token-level recompute needed' } };
}

async function recomputeStatus() {
  const J = await col('r2_recompute_jobs');
  const jobs = await J.find({}).sort({ started_at: -1 }).limit(10).toArray();
  return { jobs: jobs.map((j) => ({ id: j._id, factory: j.factory, phase: j.phase, done: j.done, total: j.total,
    started_at: j.started_at, finished_at: j.finished_at ?? null, error: j.error ?? null,
    progress_text: j.total ? `${j.phase}: ${j.done} / ${j.total}` : j.phase })) };
}

module.exports = { list, search, detail, decide, recomputeStatus, secretOk, SECRET_FILE, DECISIONS_FILE, currentOf, rowOf };
