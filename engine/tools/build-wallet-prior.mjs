#!/usr/bin/env node
/**
 * BUILD THE PER-WALLET PRIOR RECORD  (task AH §11)
 *
 * WHAT IT REPLACES.  `walletFeatures()` answered K1/K2 by running one grouped aggregation over
 * `wallet_positions` per 120 buyers, per forecast. Measured by task AA on 40 real tokens:
 * p50 310 ms, p90 3.4 s, max 5.2 s. v2 declares four features and never pays it; v2.2 declares
 * eleven, two of them K1/K2, so `runDueForecasts` would pay it on every listed token on every
 * tick. That is the cost this artifact removes.
 *
 * ── THE RECORD, AND WHY IT IS BLOCK-STAMPED ───────────────────────────────────────────────
 * The feature rule (unchanged, task AA, analysis/extract4-wallets.mjs) is:
 *
 *     a prior position counts  iff  status == 'closed'  AND  last_block_folded <= ref_block
 *     and it is a hit          iff  realized_pnl_usd > 0
 *
 * A running record that stored only a wallet's CURRENT (k, h) could not answer that: it would
 * answer "what do we know now", and a forecast at `ref_block` would be scored with positions
 * that closed after it. That is precisely the lookahead three audits removed, and it would come
 * back silently, as a better number.
 *
 * So the record is not a pair of counters. It is, per wallet, the ASCENDING LIST OF THE BLOCKS
 * AT WHICH ITS POSITIONS CLOSED, with hits accumulated along it:
 *
 *     blk[]    close block of each currently-closed position, ascending
 *     hcum[]   hits among blk[0..i] inclusive
 *
 * and reading it as-of `ref_block` is a binary search:
 *
 *     k = |{ i : blk[i] <= ref_block }|        h = k > 0 ? hcum[k-1] : 0
 *
 * Every entry carries its own block, so the answer at `ref_block` is built only from closes at
 * or before `ref_block`. The stamp is on each entry, not on the record — which is what makes it
 * readable as-of ANY reference block rather than only the latest one.
 *
 * ── THE TIMESTAMP BOUND, WHICH IS NOT ASSUMED AWAY ────────────────────────────────────────
 * `bounded()` declares `wallet_positions` as `{kind:'ts', ts:'first_buy_ts'}`, so the full
 * computation's real filter also carries `first_buy_ts <= asOf.ts`. `walletfeatures.js` argues
 * that bound is implied ("a position cannot close before it opens"). That argument is almost
 * certainly right and it is still an argument, so this record does not rely on it: it stores
 *
 *     fbmax[]  running max of first_buy_ts over blk[0..i]
 *
 * and the reader REFUSES (returns unknown, which means no forecast) for any wallet where
 * `fbmax[k-1] > ref_ts` — the case where the implication would have had to hold and did not.
 * It never returns a number it cannot stand behind. OWNER_RULES 6.7 / REPORTING_RULES 7.
 *
 * ── WHAT `built_to_block` MEANS ───────────────────────────────────────────────────────────
 * The artifact is a snapshot of `wallet_positions` as it stood at `built_to_block`. For a
 * wallet that has not traded since, it stays exact for every reference block, forever: nothing
 * can add a close or re-open a position without that wallet trading. For a wallet that HAS
 * traded since, two things can diverge — a new close it lacks, and a closed position that was
 * re-bought (status flips to open, and the full computation stops counting it). Both are
 * repaired by `src/model/walletprior.js`, which re-reads exactly the wallets the engine has
 * seen trade, and refuses for any wallet it cannot prove current.
 *
 * READ-ONLY on the indexer database (OWNER_RULES 8.6). Writes one file under engine/model/.
 *
 * Run:  node tools/build-wallet-prior.mjs [outfile]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IndexerReader } from '../src/source/indexer.js';
import { closeIndexerDb } from '../src/db/readonly.js';
import { toNum } from '../src/util/num.js';
import { CONFIG } from '../config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.argv[2] || path.join(HERE, '..', 'model', 'wallet-prior-v1.bin');
const log = (...a) => console.log(new Date().toISOString(), ...a);

const reader = await IndexerReader.open();
const tip = await reader.tip();
// THE STAMP COMES FROM THE FOLD FRONTIER, NOT THE CHAIN TIP.
//
// `wallet_positions` is written by rh-analytics, which trails rh-ingest. Stamping with the
// ingest tip claims a completeness the collection does not have, and the first build did
// exactly that: it was stamped 70829443 while the collection was folded to ~70829267, and the
// same-values test caught one wallet whose position had not been folded yet. VERIFIED that
// rh-analytics IS the frontier: `max(last_block_folded)` over all 11.7 M rows equalled
// `ingest_state['rh-analytics'].last_block` exactly (70833596, gap 0).
const frontier = await reader.c('ingest_state').findOne({ _id: 'rh-analytics' });
const foldBlock = toNum(frontier?.last_block);
const foldTs = toNum(frontier?.updated_ts);
if (!Number.isFinite(foldBlock)) throw new Error('rh-analytics has no last_block: refusing to stamp a record with an unknown frontier');
// …AND ONE BLOCK BELOW IT. rh-analytics carries `last_log_index` beside `last_block`, so its
// frontier is a (block, log_index) pair and the frontier BLOCK is only partly folded. VERIFIED
// consequence: a position was read as `closed` at block 70828227 and is now `open` at the SAME
// block — the buy and the sell were folded in two passes over one block. Only blocks strictly
// below the frontier are complete, so only those may be stamped.
const stampBlock = foldBlock - 1;
log('indexer tip', JSON.stringify(tip), 'fold frontier (rh-analytics)', foldBlock, 'stamped at', foldBlock - 1, 'ingest-ahead-by', tip.block - foldBlock);

/* ---------------------------------------------------------------- growable columns */
let cap = 4 << 20;
let wid = new Uint32Array(cap), blk = new Uint32Array(cap), hit = new Uint8Array(cap), fbt = new Uint32Array(cap);
let n = 0;
const grow = () => {
  cap *= 2;
  const g = (a, C) => { const b = new C(cap); b.set(a); return b; };
  wid = g(wid, Uint32Array); blk = g(blk, Uint32Array); hit = g(hit, Uint8Array); fbt = g(fbt, Uint32Array);
  log('grew columns to', cap);
};

const ids = new Map();                 // wallet address -> dense id
const addrs = [];
let skipped = { no_wallet: 0, no_block: 0, block_range: 0, no_first_buy_ts: 0 };

log('scanning wallet_positions {status: "closed"} …');
const cursor = reader.c('wallet_positions').find(
  { status: 'closed' },
  { projection: { _id: 0, wallet: 1, last_block_folded: 1, realized_pnl_usd: 1, first_buy_ts: 1 } },
).batchSize(5000);

let seen = 0;
for await (const d of cursor) {
  seen++;
  if (seen % 500000 === 0) log(`  … ${seen} rows scanned, ${n} kept, ${ids.size} wallets`);
  const w = d.wallet;
  if (typeof w !== 'string' || !w) { skipped.no_wallet++; continue; }
  const b = toNum(d.last_block_folded);
  if (b === null || !Number.isFinite(b)) { skipped.no_block++; continue; }
  // A block outside uint32 cannot be stored here, and a silently truncated block would be a
  // wrong as-of stamp — the one thing this record exists to get right. Refuse the row loudly.
  if (b < 0 || b > 4294967295) { skipped.block_range++; continue; }
  const ts = toNum(d.first_buy_ts);
  if (ts === null || !Number.isFinite(ts) || ts < 0 || ts > 4294967295) { skipped.no_first_buy_ts++; continue; }
  let id = ids.get(w);
  if (id === undefined) { id = addrs.length; ids.set(w, id); addrs.push(w); }
  if (n === cap) grow();
  wid[n] = id; blk[n] = b; fbt[n] = ts;
  hit[n] = (typeof d.realized_pnl_usd === 'number' && d.realized_pnl_usd > 0) ? 1 : 0;
  n++;
}
log(`scan done: ${seen} closed rows, ${n} usable, ${addrs.length} wallets, skipped ${JSON.stringify(skipped)}`);
if (!n) throw new Error('no usable rows: refusing to write an empty record');

/* ---------------------------------------------------------------- order: wallet, then block */
log('sorting …');
const order = new Uint32Array(n);
for (let i = 0; i < n; i++) order[i] = i;
// Address order is the wallet order in the artifact, so sort ids by address first and remap.
const byAddr = addrs.map((a, i) => ({ a, i })).sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : 0));
const remap = new Uint32Array(addrs.length);
byAddr.forEach((r, rank) => { remap[r.i] = rank; });
for (let i = 0; i < n; i++) wid[i] = remap[wid[i]];
const ord = Array.from(order).sort((x, y) => (wid[x] - wid[y]) || (blk[x] - blk[y]));
log('sorted');

/* ---------------------------------------------------------------- emit columns */
const nw = byAddr.length;
const off = new Uint32Array(nw + 1);
const oBlk = new Uint32Array(n), oHcum = new Uint32Array(n), oFbmax = new Uint32Array(n);
let cur = -1, run = 0, runFb = 0;
for (let j = 0; j < n; j++) {
  const i = ord[j], w = wid[i];
  if (w !== cur) { for (let z = cur + 1; z <= w; z++) off[z] = j; cur = w; run = 0; runFb = 0; }
  run += hit[i];
  if (fbt[i] > runFb) runFb = fbt[i];
  oBlk[j] = blk[i]; oHcum[j] = run; oFbmax[j] = runFb;
}
for (let z = cur + 1; z <= nw; z++) off[z] = n;

const addrBytes = new Uint8Array(nw * 20);
let badAddr = 0;
for (let i = 0; i < nw; i++) {
  const a = byAddr[i].a.startsWith('0x') ? byAddr[i].a.slice(2) : byAddr[i].a;
  if (a.length !== 40) { badAddr++; continue; }
  for (let j = 0; j < 20; j++) addrBytes[i * 20 + j] = parseInt(a.substr(j * 2, 2), 16);
}
if (badAddr) throw new Error(`${badAddr} wallet addresses are not 20 bytes: refusing to write a record whose keys are ambiguous`);

const header = {
  version: 'wallet-prior-v1',
  built_at: new Date().toISOString(),
  built_to_block: stampBlock,
  built_to_ts: foldTs ?? null,
  ingest_tip_at_build: tip.block,
  n_wallets: nw,
  n_entries: n,
  rule: "status=='closed' && last_block_folded<=ref_block ; hit = realized_pnl_usd>0",
  ts_bound: 'first_buy_ts<=ref_ts, carried as a running max (fbmax) and enforced by the reader',
  source: { collection: 'wallet_positions', db: CONFIG.INDEXER_MONGO_DB, mode: 'read-only' },
  skipped,
  layout: ['addr:Uint8Array(nw*20) sorted', 'off:Uint32Array(nw+1)', 'blk:Uint32Array(n)', 'hcum:Uint32Array(n)', 'fbmax:Uint32Array(n)'],
};
const hjson = Buffer.from(JSON.stringify(header), 'utf8');
const parts = [
  Buffer.from('APTSWP01', 'ascii'),
  (() => { const b = Buffer.alloc(4); b.writeUInt32LE(hjson.length, 0); return b; })(),
  hjson,
  Buffer.from(addrBytes.buffer, addrBytes.byteOffset, addrBytes.byteLength),
  Buffer.from(off.buffer, off.byteOffset, off.byteLength),
  Buffer.from(oBlk.buffer, oBlk.byteOffset, oBlk.byteLength),
  Buffer.from(oHcum.buffer, oHcum.byteOffset, oHcum.byteLength),
  Buffer.from(oFbmax.buffer, oFbmax.byteOffset, oFbmax.byteLength),
];
fs.mkdirSync(path.dirname(OUT), { recursive: true });
const tmp = OUT + '.tmp';
fs.writeFileSync(tmp, Buffer.concat(parts));
fs.renameSync(tmp, OUT);
fs.writeFileSync(OUT.replace(/\.bin$/, '.json'), JSON.stringify({ ...header, bytes: fs.statSync(OUT).size }, null, 2));
log(`wrote ${OUT}  (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB)  + its JSON sidecar`);
log('header', JSON.stringify(header));
await closeIndexerDb();
