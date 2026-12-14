'use strict';
/**
 * PG-5, the Scams page — server side (R3 ruling Section 7, OWNER_RULES 1.31.1).
 *
 * Reads ONLY: apts.token_state_v4 (the R3 labels), apts.scam_review_sample_v4 (the seeded 20/20/20
 * sample), apts.launch_type_v2, rhintel.tokens through the read-only gateway. Writes ONLY by
 * APPENDING to golden/owner_verdicts.json — never overwriting (7.2).
 *
 * Nothing is computed in the browser (1.30.1): every value including each "unknown (reason)" string
 * is produced here, and addresses print IN FULL (1.3), so no shortening helper exists in this file.
 *
 * The owner secret is the SAME file as the Launchpads page (7.2), so secretOk is imported from
 * there rather than reimplemented — one implementation per rule (P-5). The web server spawns
 * nothing (1.31.1(d)); this module starts no processes and runs no scans.
 *
 * ORDERING, stated because "the latest 100 SCAM tokens" can be read two ways: the page offers both
 * and says which it is showing — `launch` is the most recently LAUNCHED (launch_block desc, the
 * default) and `labelled` is the most recently LABELLED (computed_at desc). Neither is assumed
 * silently.
 */
const fs = require('fs');
const path = require('path');
const { col } = require('../db/apts');
const ro = require('../db/readonly');
const { secretOk, SECRET_FILE } = require('./launchpads');

const REPO = '/home/apts';
const VERDICTS_FILE = path.join(REPO, 'golden/owner_verdicts.json');
const RUN = process.env.APTS_R3_RUN || 'r3b';
const SAMPLE_SEED = Number(process.env.APTS_R3_SAMPLE_SEED || 20260930);
const EXPLORER = (a) => `https://robin.etherscan.io/address/${a}`;
const TOKLINK = (a) => `https://robin.etherscan.io/token/${a}`;
const TXLINK = (h) => `https://robin.etherscan.io/tx/${h}`;
const GMGN = (a) => `https://gmgn.ai/robinhood/token/${a}`;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const SCAM_TYPES = ['RUG', 'LAUNCHER', 'CLUSTER_DUMP', 'MINT_DUMP', 'HONEYPOT', 'TAX', 'MINT'];
const VERDICTS = ['correct', 'wrong'];

const unknown = (reason) => ({ unknown: true, text: `unknown (${reason})` });
const known = (text, value) => ({ unknown: false, text, value });
const usd = (v, reason) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? unknown(reason || 'not recorded')
  : known('$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 }), Number(v)));
const whenTs = (ts, reason) => (ts === null || ts === undefined || !Number.isFinite(Number(ts))
  ? unknown(reason || 'no timestamp recorded')
  : known(new Date(Number(ts) * 1000).toISOString().replace('T', ' ').slice(0, 19) + 'Z', Number(ts)));
const nOf = (v, reason) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? unknown(reason || 'not recorded')
  : known(Number(v).toLocaleString('en-US'), Number(v)));
const share = (v, reason) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? unknown(reason || 'not recorded')
  : known((Number(v) * 100).toFixed(1) + '%', Number(v)));

/**
 * One scam type's evidence, as LINES the page prints in order. The shape of R-3's evidence is not
 * the shape of SC-4's, so each type names its own fields; a field the record does not carry prints
 * its reason rather than a blank or a zero (1.2).
 */
function evidenceLines(type, ev, st) {
  const L = [];
  const add = (label, v) => L.push({ label, value: v });
  if (!ev) {
    add('evidence', unknown('this label carries no stored evidence'));
    return L;
  }
  if (type === 'RUG') {
    add('removal transaction', ev.removal_tx ? { unknown: false, text: ev.removal_tx, link: TXLINK(ev.removal_tx) } : unknown('no removal transaction recorded'));
    add('remover', ev.remover ? { unknown: false, text: ev.remover, link: EXPLORER(ev.remover) } : unknown('no remover recorded'));
    add('which limb of R-3(b) matched', ev.limb ? known(ev.limb) : unknown('limb not recorded'));
    add('main pair', ev.main_pair ? known(ev.main_pair) : unknown('main pair not recorded'));
    add('venue', ev.venue ? known(ev.venue) : unknown('venue not recorded'));
    add('reserve immediately BEFORE the removal', usd(ev.reserve_before_usd, 'reserve before the removal not recorded'));
    add('reserve immediately AFTER the removal', usd(ev.reserve_usd, 'reserve after the removal not recorded'));
    add('read by', ev.reserve_source ? known(ev.reserve_source) : unknown('read method not recorded'));
    add('read at block', nOf(ev.reserve_read_at_block, 'read block not recorded'));
    add('share of the reserve this removal withdrew (T-35)', share(ev.withdrawn_share, 'withdrawn share not recorded'));
    add('last buy before the removal', usd(ev.last_buy_usd, 'no buy before the removal'));
    add('as of block', nOf(ev.as_of_block ?? st.as_of_block, 'as-of block not recorded'));
    const fc = ev.first_check;
    add('first check (largest reserve now vs the last buy)', fc
      ? known(`${fc.result}: largest pool now holds $${Number(fc.largest_reserve_now_usd ?? 0).toLocaleString('en-US', { maximumFractionDigits: 2 })} against a last buy of $${Number(fc.last_buy_usd ?? 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}, ${fc.pools_checked_now ?? 0} pool(s) read`)
      : unknown('this label predates the first check'));
    if (fc && fc.largest_reserve_now_pool) add('pool read by the first check', known(fc.largest_reserve_now_pool));
    if (fc && fc.bound_hits) add('pools rejected by the quote-supply bound', nOf(fc.bound_hits));
    return L;
  }
  if (type === 'LAUNCHER') {
    const f = ev.scam_factories ?? [];
    add('created by a factory the owner decided is SCAM', f.length
      ? { unknown: false, text: f.join(', '), links: f.map((x) => ({ text: x, link: EXPLORER(x) })) }
      : unknown('no scam factory recorded'));
    add('rule', known('SC-6'));
    return L;
  }
  if (type === 'CLUSTER_DUMP') {
    add('wallets in the biggest proven cluster', nOf(ev.cluster_size ?? (ev.biggest_cluster ? ev.biggest_cluster.length : null), 'cluster size not recorded'));
    add('share of total supply that cluster held', share(ev.biggest_cluster_share ?? ev.share, 'cluster share not recorded'));
    add('holders considered', nOf(ev.holders, 'holder count not recorded'));
    add('links used', known(st.sc4_both_links ? 'funding links and scam-bundle links (ruling 1.33)' : 'funding links only'));
    add('share whose funding is unknown', share(st.unknown_funding_share, 'unknown-funding share not recorded'));
    add('rule', known('SC-4'));
    return L;
  }
  if (type === 'MINT_DUMP') {
    add('minted after the first trade', nOf(ev.minted, 'minted amount not recorded'));
    add('as a share of initial supply', share(ev.minted_share, 'minted share not recorded'));
    add('sold by the minter', usd(ev.sold_usd, 'sold value not recorded'));
    add('minter', ev.minter ? { unknown: false, text: ev.minter, link: EXPLORER(ev.minter) } : unknown('minter not recorded'));
    add('as of block', nOf(ev.as_of_block ?? st.as_of_block, 'as-of block not recorded'));
    add('rule', known('SC-1'));
    return L;
  }
  // any scam type added later prints its stored evidence rather than nothing
  for (const [k, v] of Object.entries(ev)) {
    add(k.replace(/_/g, ' '), v === null || v === undefined ? unknown('not recorded')
      : known(typeof v === 'object' ? JSON.stringify(v) : String(v)));
  }
  return L;
}

/**
 * Each rule's stored result is a RECORD, not a word: {verdict, why|reason, ...}. Rendering it with
 * String() printed "[object Object]" on every NOT SCAM row, which is why this reads the record and
 * prints the verdict with the rule's own sentence beside it.
 */
function resultText(r) {
  if (r === null || r === undefined) return null;
  if (typeof r === 'string') return r;
  if (typeof r !== 'object') return String(r);
  const v = r.verdict ?? r.result ?? null;
  const why = r.why ?? r.reason ?? null;
  if (v && why) return `${v} — ${why}`;
  if (v) return String(v);
  if (why) return String(why);
  return JSON.stringify(r);
}

/** why a NOT SCAM token is not a scam — each rule's own result, so "clean" is never just absence */
function notScamLines(st) {
  const L = [];
  const r = (label, v, unk) => { const t = resultText(v); L.push({ label, value: t ? known(t) : unknown(unk) }); };
  r('R-3 rug', st.rug_result, 'rug test not run on this token');
  r('SC-1 mint dump', st.mint_dump_result, 'mint-dump test not run');
  r('SC-4 cluster dump', st.cluster_result, 'cluster test not run');
  r('SC-2 honeypot', st.honeypot_result, 'honeypot is measured only by simulation and this token was not simulatable');
  r('SC-3 tax', st.tax_result, 'tax is measured only by simulation and this token was not simulatable');
  if (st.rug_first_check) r('settled by R-3\'s first check', st.rug_first_check, 'first check not recorded');
  for (const [k, v] of Object.entries(st.unknowns ?? {})) L.push({ label: 'unknown: ' + k, value: unknown(v) });
  return L;
}

/** one row exactly as the page prints it */
function rowOf(st, meta, launchType) {
  const a = String(st._id).toLowerCase();
  const types = st.scam_types ?? [];
  const isScam = (st.labels ?? []).includes('SCAM');
  return {
    token: a,
    symbol: meta && meta.symbol ? known(meta.symbol) : unknown('no symbol in the indexer'),
    name: meta && meta.name ? known(meta.name) : unknown('no name in the indexer'),
    explorer: TOKLINK(a), gmgn: GMGN(a),
    label: isScam ? known('SCAM') : known('NOT SCAM'),
    scam_types: types,
    launch_type: launchType ? known(launchType) : unknown('launch type not computed'),
    launch_type_reason: st.launch_type_reason ?? null,
    launch_block: nOf(st.launch_block, 'launch block unknown (history before the data window)'),
    labelled_at: whenTs(st.rug_reapplied_at ?? st.computed_at, 'never labelled'),
    trades: nOf(st.trades, 'no trades recorded'),
    deployer: st.deployer ? { unknown: false, text: st.deployer, link: EXPLORER(st.deployer) } : unknown('deployer not found'),
    factory: (st.factory ?? []).length
      ? { unknown: false, text: (st.factory ?? []).join(', '), links: (st.factory ?? []).map((f) => ({ text: f, link: EXPLORER(f) })) }
      : unknown('no factory found for this token'),
    history_truncated: !!st.history_truncated,
    history_note: st.history_truncated
      ? 'created before our data window: launch market cap, peak multiples and early-buyer facts are UNKNOWN (ruling 1.38.4)'
      : null,
    launch_mcap: usd(st.launch_mcap, st.history_truncated ? 'history before data window' : 'launch market cap not computed'),
    ath_mcap: usd(st.ath_mcap, st.history_truncated ? 'history before data window' : 'all-time-high market cap not computed'),
    contradictions: st.contradictions ?? [],
    evidence: isScam
      ? types.map((t) => ({ scam_type: t, rule: (st.rule_ids ?? {})[t] ?? null, lines: evidenceLines(t, (st.evidence ?? {})[t], st) }))
      : [{ scam_type: 'NOT SCAM', rule: null, lines: notScamLines(st) }],
  };
}

async function hydrate(states) {
  const ids = states.map((s) => String(s._id).toLowerCase());
  if (!ids.length) return [];
  const T = await ro.collection('tokens');
  const L = await col('launch_type_v2');
  const [metas, lts] = await Promise.all([
    T.find({ _id: { $in: ids } }, { projection: { symbol: 1, name: 1 } }).toArray(),
    L.find({ _id: { $in: ids } }, { projection: { launch_type: 1 } }).toArray(),
  ]);
  const mOf = new Map(metas.map((m) => [String(m._id).toLowerCase(), m]));
  const lOf = new Map(lts.map((l) => [String(l._id).toLowerCase(), l.launch_type]));
  return states.map((s) => rowOf(s, mOf.get(String(s._id).toLowerCase()) ?? null, lOf.get(String(s._id).toLowerCase()) ?? null));
}

/*
 * THE COUNTS ARE CACHED, and the NOT SCAM total is a SUBTRACTION.
 *
 * Measured on this collection (749,718 rows for run r3b): {run} alone 271ms, {run,labels:SCAM}
 * 1,461ms, each {run,labels,scam_types} 196ms, and {labels:{$ne:'SCAM'}} 3,452ms — a $ne cannot use
 * an index, so it scans every row. Together they made one page load take 9.9 SECONDS while the rows
 * themselves took 16ms. Counting NOT SCAM as (all minus SCAM) removes the scan, and a 60-second
 * cache means only the first load after a label changes pays for the rest; the page prints the
 * figures' as-of time so a cached number is never passed off as this instant's.
 */
const COUNT_TTL_MS = 60_000;
let countCache = null;
async function countsCached(ST) {
  if (countCache && Date.now() - countCache.ms < COUNT_TTL_MS) return countCache;
  const all = await ST.countDocuments({ run: RUN });
  const scam = await ST.countDocuments({ run: RUN, labels: 'SCAM' });
  const by_type = {};
  for (const t of SCAM_TYPES) {
    const n = await ST.countDocuments({ run: RUN, labels: 'SCAM', scam_types: t });
    if (n) by_type[t] = n;
  }
  countCache = { ms: Date.now(), at: Math.floor(Date.now() / 1000), all, scam, not_scam: all - scam, by_type };
  return countCache;
}

/** 7.1 — the latest 100 SCAM tokens */
async function list(opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 200);
  const order = opts.order === 'labelled' ? 'labelled' : 'launch';
  const type = SCAM_TYPES.includes(opts.type) ? opts.type : null;
  const ST = await col('token_state_v4');
  const q = { run: RUN, labels: 'SCAM' };
  if (type) q.scam_types = type;
  const sort = order === 'labelled' ? { computed_at: -1 } : { launch_block: -1 };
  const states = await ST.find(q).sort(sort).limit(limit).toArray();
  const totals = await countsCached(ST);
  return {
    run: RUN,
    order,
    order_text: order === 'labelled' ? 'most recently labelled first (computed_at)' : 'most recently launched first (launch_block)',
    filter_type: type,
    scam_total: totals.scam,
    not_scam_total: totals.not_scam,
    counts_as_of: whenTs(totals.at),
    counts_by_type: totals.by_type,
    scam_types: SCAM_TYPES,
    rows: await hydrate(states),
    verdicts: verdictIndex(),
  };
}

/** 7.3 — the seeded review sample, read from the materialised draw */
async function reviewSample(opts = {}) {
  const seed = Number.isFinite(Number(opts.seed)) && Number(opts.seed) ? Number(opts.seed) : SAMPLE_SEED;
  const SS = await col('scam_review_sample_v4');
  const doc = await SS.findOne({ _id: `${RUN}:${seed}` });
  if (!doc) {
    return { found: false, seed, run: RUN,
      message: `no review sample exists for seed ${seed}. Samples are drawn once by r3/14-review-sample.mjs so that verdicts accumulate against a stable set; nothing is drawn by this page.` };
  }
  const ST = await col('token_state_v4');
  const groups = [];
  for (const [name, s] of Object.entries(doc.strata ?? {})) {
    const states = await ST.find({ _id: { $in: s.tokens } }).toArray();
    const byId = new Map(states.map((x) => [String(x._id).toLowerCase(), x]));
    const ordered = s.tokens.map((t) => byId.get(String(t).toLowerCase())).filter(Boolean);
    groups.push({ stratum: name,
      title: name === 'RUG' ? 'labelled RUG' : name === 'OTHER_SCAM' ? 'labelled another scam type' : 'labelled NOT SCAM',
      population: s.population, drawn: s.tokens.length,
      missing: s.tokens.length - ordered.length,
      rows: await hydrate(ordered) });
  }
  return { found: true, seed, run: RUN, built_at: whenTs(doc.built_at), per_stratum: doc.per_stratum,
    seed_text: `seed ${seed} — the sample is fixed: the same seed always draws the same tokens`,
    groups, verdicts: verdictIndex() };
}

/** every verdict the owner has given, newest last (append-only file, 7.2) */
function readVerdicts() {
  try { return JSON.parse(fs.readFileSync(VERDICTS_FILE, 'utf8')); }
  catch { return { entries: [] }; }
}
/** token -> label judged -> the latest verdict, so the page can show what was already judged */
function verdictIndex() {
  const out = {};
  for (const e of readVerdicts().entries ?? []) {
    const t = String(e.token ?? '').toLowerCase();
    if (!ADDR_RE.test(t)) continue;
    out[t] = out[t] ?? {};
    out[t][String(e.label_judged ?? '')] = { verdict: e.verdict ?? null, note: e.note ?? null, time: e.time ?? null,
      time_text: e.time ? new Date(Number(e.time) * 1000).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : null };
  }
  return out;
}

/**
 * 7.2 — an owner verdict. APPENDED to golden/owner_verdicts.json, never overwritten, so a token
 * judged twice keeps both judgements and the page shows the latest.
 */
async function verdict(body, opts = {}) {
  const file = opts.verdictsFile ?? VERDICTS_FILE;
  const t = String(body.token || '').toLowerCase();
  if (!ADDR_RE.test(t)) return { status: 400, body: { error: 'not_an_address' } };
  const v = String(body.verdict || '');
  if (!VERDICTS.includes(v)) return { status: 400, body: { error: 'verdict must be correct or wrong' } };
  const judged = String(body.label_judged || '').slice(0, 64);
  if (!judged) return { status: 400, body: { error: 'label_judged is required (the label being judged)' } };

  const f = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { entries: [] }; } })();
  f.entries = f.entries ?? [];
  const entry = {
    time: Math.floor(Date.now() / 1000),
    token: t,
    label_judged: judged,
    verdict: v,
    note: body.note ? String(body.note).slice(0, 2000) : null,
    sample_seed: Number.isFinite(Number(body.sample_seed)) ? Number(body.sample_seed) : null,
    run: RUN,
    explorer: TOKLINK(t), gmgn: GMGN(t),
  };
  f.entries.push(entry);                                        // APPEND ONLY (7.2)
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(f, null, 2) + '\n');

  // a queryable copy; the file stays the record of truth
  const D = await col('owner_verdicts_v4');
  await D.insertOne({ ...entry, source: 'scams page' });
  return { status: 200, body: { ok: true, appended: entry, total_verdicts: f.entries.length,
    verdicts_for_token: verdictIndex()[t] ?? {} } };
}

module.exports = { list, reviewSample, verdict, readVerdicts, verdictIndex, secretOk, SECRET_FILE, VERDICTS_FILE, rowOf };
