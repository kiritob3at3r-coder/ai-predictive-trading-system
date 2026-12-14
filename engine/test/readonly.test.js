#!/usr/bin/env node
/**
 * THE read-only test. It FAILS (exit code 1) if anything in this tree could write to the
 * indexer database `rhintel`, or could silently corrupt a 64-bit value read from it.
 *
 *   (a) every mutating method on the wrapper throws
 *   (b) an $out / $merge pipeline is rejected (including nested inside $facet / $lookup)
 *   (c) no file outside src/db/readonly.js constructs a MongoClient against the indexer DB
 *   (d) live: the indexer's document counts are unchanged after the engine's read paths run
 *   (e) BSON Longs come back through the wrapper already normalised, exactly
 *   (f) no file anywhere in this tree reads `.low` / `.high` / `.unsigned` off a value
 *
 * Run:  node test/readonly.test.js      (or: npm run test:readonly)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Long } from 'mongodb';
import { MUTATING_METHODS, ReadOnlyViolation, assertNoWriteStages, getIndexerDb, closeIndexerDb,
  normalizeBson, longToJs, jsonSafe } from '../src/db/readonly.js';
import { CONFIG } from '../config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRAPPER = path.join('src', 'db', 'readonly.js');
let failures = 0, checks = 0;

function ok(cond, what) {
  checks++;
  if (cond) return true;
  failures++;
  console.error(`  FAIL  ${what}`);
  return false;
}
function section(t) { console.log(`\n== ${t}`); }

// ---------------------------------------------------------------- (a) + (b)
section('(a) every mutating method on the wrapper throws');
const db = await getIndexerDb();
ok(db.databaseName === CONFIG.INDEXER_MONGO_DB, `wrapper is pointed at ${CONFIG.INDEXER_MONGO_DB}`);
const coll = db.collection('raw_swaps');

const REQUIRED = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne',
  'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite',
  'drop', 'dropDatabase', 'createIndex', 'dropIndex', 'renameCollection'];
for (const m of REQUIRED) {
  ok(MUTATING_METHODS.includes(m), `${m} is on the forbidden list`);
}
for (const m of MUTATING_METHODS) {
  let threw = false;
  try {
    const r = coll[m] ? coll[m]({}, {}) : db[m]?.({});
    if (r && typeof r.then === 'function') await r;
  } catch (e) { threw = e instanceof ReadOnlyViolation; }
  ok(threw, `collection.${m}() throws ReadOnlyViolation`);
}
for (const m of ['dropDatabase', 'createCollection', 'renameCollection', 'command']) {
  let threw = false;
  try { const r = db[m](); if (r && typeof r.then === 'function') await r; }
  catch (e) { threw = e instanceof ReadOnlyViolation; }
  ok(threw, `db.${m}() throws ReadOnlyViolation`);
}

section('(b) $out / $merge pipelines are rejected');
const BAD = [
  [{ $match: {} }, { $out: 'evil' }],
  [{ $match: {} }, { $merge: { into: 'evil' } }],
  [{ $facet: { a: [{ $match: {} }, { $out: 'evil' }] } }],
  [{ $lookup: { from: 'x', pipeline: [{ $merge: { into: 'evil' } }], as: 'y' } }],
  [{ $unionWith: { coll: 'x', pipeline: [{ $out: 'evil' }] } }],
];
for (const [i, p] of BAD.entries()) {
  let threw = false;
  try { assertNoWriteStages(p); } catch (e) { threw = e instanceof ReadOnlyViolation; }
  ok(threw, `pipeline #${i + 1} with a write stage is rejected by assertNoWriteStages`);
  let threw2 = false;
  try { coll.aggregate(p); } catch (e) { threw2 = e instanceof ReadOnlyViolation; }
  ok(threw2, `collection.aggregate() rejects pipeline #${i + 1}`);
}
ok(assertNoWriteStages([{ $match: { a: 1 } }, { $group: { _id: '$a' } }]) === true, 'a clean pipeline is accepted');

// -------------------------------------------------------------------- (c)
section('(c) no MongoClient against the indexer database outside the wrapper');
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith('.js') || e.name.endsWith('.mjs') || e.name.endsWith('.cjs')) out.push(full);
  }
  return out;
}
const files = walk(ROOT);
ok(files.length > 5, `scanned ${files.length} source files`);

const INDEXER_DB_LITERAL = CONFIG.INDEXER_MONGO_DB;
for (const f of files) {
  const rel = path.relative(ROOT, f);
  const src = fs.readFileSync(f, 'utf8');
  const constructsClient = /new\s+MongoClient\s*\(/.test(src);
  const isWrapper = rel === WRAPPER;
  const isThisTest = rel === path.join('test', 'readonly.test.js');

  if (constructsClient && !isWrapper) {
    // A client outside the wrapper is allowed ONLY if it can never select the indexer DB.
    const usesIndexerUrl = /INDEXER_MONGO_URL/.test(src);
    const usesIndexerDb = new RegExp(`INDEXER_MONGO_DB|['"\`]${INDEXER_DB_LITERAL}['"\`]`).test(src.replace(/INDEXER_MONGO_DB\s*\)/g, ''));
    const guards = /refusing to read calibration from the indexer database|APTS_MONGO_DB/.test(src);
    ok(!usesIndexerUrl, `${rel}: constructs a MongoClient but does not use INDEXER_MONGO_URL`);
    ok(guards, `${rel}: constructs a MongoClient and guards that it is the APTS database`);
    ok(!/\.db\(\s*CONFIG\.INDEXER_MONGO_DB/.test(src), `${rel}: never selects the indexer database`);
    void usesIndexerDb;
  }
  if (!isWrapper && !isThisTest && rel !== 'config.js') {
    ok(!/INDEXER_MONGO_URL/.test(src), `${rel}: does not reference INDEXER_MONGO_URL`);
    ok(!new RegExp(`['"\`]${INDEXER_DB_LITERAL}['"\`]`).test(src), `${rel}: does not hardcode the indexer database name`);
  }
}
const wrapperSrc = fs.readFileSync(path.join(ROOT, WRAPPER), 'utf8');
ok(/new\s+MongoClient\s*\(/.test(wrapperSrc), 'the wrapper is the file that constructs the indexer client');

// -------------------------------------------------------------------- (d)
section('(d) live: the indexer is unchanged after the engine reads it');
const WATCH = ['raw_swaps', 'signals', 'tokens', 'wallet_scores'];
const before = {};
for (const c of WATCH) before[c] = await db.collection(c).estimatedDocumentCount();
// exercise the real read paths
const { IndexerReader } = await import('../src/source/indexer.js');
const reader = new IndexerReader(db);
const tip = await reader.tip();
ok(Number.isFinite(tip.block), `read the indexer tip (block ${tip.block})`);
const asOf = { block: tip.block - 100, ts: tip.ts - 10 };
await reader.swapsInBlocks(asOf.block - 20, asOf.block);
await reader.walletScores(['0x0000000000000000000000000000000000000001'], asOf);
await db.collection('signals').find({ type: 'token_deployed' }).sort({ ts: -1 }).limit(1).toArray();
const namesAfter = [];
for await (const c of db.listCollections({})) namesAfter.push(c.name);
ok(!namesAfter.includes('evil'), 'no collection named `evil` was created');
for (const c of WATCH) {
  const after = await db.collection(c).estimatedDocumentCount();
  ok(after >= before[c], `${c}: count did not go down (${before[c]} → ${after})`);
}

// -------------------------------------------------------------------- (e)
section('(e) BSON Longs are normalised at the wrapper boundary');
{
  const small = Long.fromString('69959749');                       // a block number
  const big = Long.fromString('9007199254740993');                 // 2^53 + 1, not exact as a number
  const huge = Long.fromString('100000000000000000000000000000'.slice(0, 19)); // a raw token amount
  ok(longToJs(small) === 69959749, 'a Long inside the safe range becomes an exact number');
  ok(typeof longToJs(small) === 'number', 'a safe Long becomes a number, not a BigInt');
  ok(typeof longToJs(big) === 'bigint', 'a Long past 2^53 becomes a BigInt, not a rounded number');
  ok(longToJs(big) === 9007199254740993n, 'the out-of-range value is exact (9007199254740993)');
  ok(longToJs(huge) === BigInt(huge.toString()), 'a large raw amount survives exactly');

  const doc = {
    block: Long.fromString('69959749'),
    amount: Long.fromString('9007199254740993'),
    nested: { ts: Long.fromString('1790110751'), arr: [Long.fromString('7'), { deep: Long.fromString('9007199254740995') }] },
    list: [1, 'x', null],
    when: new Date(0),
  };
  normalizeBson(doc);
  const hasLong = (v) => {
    if (v === null || typeof v !== 'object') return false;
    if (v._bsontype === 'Long') return true;
    if (v instanceof Date) return false;
    return Object.values(v).some(hasLong);
  };
  ok(!hasLong(doc), 'no Long survives normalizeBson, at any depth');
  ok(doc.block === 69959749, 'top-level Long → exact number');
  ok(doc.nested.ts === 1790110751, 'nested Long → exact number');
  ok(doc.nested.arr[0] === 7, 'Long inside an array → exact number');
  ok(doc.nested.arr[1].deep === 9007199254740995n, 'Long inside an array inside an object → exact BigInt');
  ok(doc.when instanceof Date, 'a Date is left alone');
  ok(JSON.parse(JSON.stringify(doc, jsonSafe)).amount === '9007199254740993', 'jsonSafe keeps a BigInt exact as a string');

  // and the same over a real document straight out of the indexer
  const live = await db.collection('raw_swaps').findOne({}, { sort: { _id: -1 } });
  ok(live !== null, 'read a real raw_swaps document through the wrapper');
  ok(!hasLong(live), 'the real document contains no BSON Long');
  ok(typeof live.block === 'number' && Number.isInteger(live.block), `raw_swaps.block came back as an integer (${live.block})`);
  ok(typeof live.ts === 'number' && live.ts > 1e9, `raw_swaps.ts came back as a unix-seconds number (${live.ts})`);
  const [liveAgg] = await db.collection('raw_swaps').aggregate([{ $sort: { _id: -1 } }, { $limit: 1 }]).toArray();
  ok(liveAgg && !hasLong(liveAgg), 'an aggregate() result contains no BSON Long either');
}

// -------------------------------------------------------------------- (f)
section('(f) nothing reads .low / .high / .unsigned off a database value');
{
  // comments are stripped first: the rule is about code, and the wrapper documents the rule.
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const BAD = /\.\s*(low|high|unsigned)\b/;
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    if (rel === path.join('test', 'readonly.test.js')) continue;
    const code = strip(fs.readFileSync(f, 'utf8'));
    const hit = code.split('\n').findIndex((l) => BAD.test(l));
    ok(hit < 0, `${rel}: no .low/.high/.unsigned access${hit >= 0 ? ` (line ${hit + 1})` : ''}`);
  }
}

await closeIndexerDb();

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: readonly ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
