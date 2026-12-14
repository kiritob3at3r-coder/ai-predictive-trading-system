/**
 * READ-ONLY gateway to the indexer database (`rhintel`).
 *
 * HARD REQUIREMENT (owner rule 1): this is the ONLY file in the APTS engine that is
 * allowed to construct a MongoClient against the indexer database. Every mutating
 * path throws. `test/readonly.test.js` fails the build if any of that stops being true.
 *
 * The indexer Mongo has no authentication, so read-only is NOT enforced by the server.
 * It is enforced here, in code.
 */
import { MongoClient } from 'mongodb';
import { CONFIG } from '../../config.js';

/** Every method that could change data. Calling any of them throws. */
export const MUTATING_METHODS = [
  'insertOne', 'insertMany',
  'updateOne', 'updateMany', 'replaceOne',
  'deleteOne', 'deleteMany',
  'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete',
  'bulkWrite', 'initializeOrderedBulkOp', 'initializeUnorderedBulkOp',
  'drop', 'dropDatabase', 'dropIndex', 'dropIndexes',
  'createIndex', 'createIndexes', 'createSearchIndex', 'createSearchIndexes',
  'dropSearchIndex', 'updateSearchIndex',
  'rename', 'renameCollection',
  'insert', 'update', 'remove', 'save', 'findAndModify',
  'mapReduce', 'createCollection',
];

/** The only methods that get through to the driver. */
export const READ_METHODS = [
  'find', 'findOne', 'countDocuments', 'estimatedDocumentCount',
  'aggregate', 'distinct', 'watch', 'indexes', 'listIndexes', 'indexExists',
  'indexInformation', 'options', 'isCapped',
];

export class ReadOnlyViolation extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'ReadOnlyViolation';
    this.code = 'APTS_READONLY_VIOLATION';
  }
}

/** Deep scan of an aggregation pipeline for write stages. */
export function assertNoWriteStages(pipeline, where = 'aggregate') {
  const FORBIDDEN = ['$out', '$merge'];
  const seen = new Set();
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { node.forEach(walk); return; }
    for (const key of Object.keys(node)) {
      if (FORBIDDEN.includes(key)) {
        throw new ReadOnlyViolation(
          `${where}: pipeline stage ${key} writes to the indexer database and is forbidden`);
      }
      walk(node[key]);
    }
  };
  walk(pipeline);
  return true;
}

/* ------------------------------------------------------------------ BSON Longs
 * The indexer stores 64-bit values (block, ts, log_index, counts, amounts) as BSON Longs.
 * Reading `.low` off one of those truncates to 32 bits — a silent corruption bug. This is the
 * ONE place that normalises them, so no caller ever sees a Long:
 *
 *   |value| <= Number.MAX_SAFE_INTEGER  →  JS number      (exact)
 *   anything larger                     →  BigInt         (exact; never a lossy toNumber())
 *
 * BigInt is used rather than a rounded number so money stays exact. `jsonSafe()` below turns a
 * BigInt into its exact decimal string at the JSON boundary, so nothing downstream can crash on
 * it. Nested values inside arrays and sub-documents are normalised too.
 */
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = -MAX_SAFE;

/** True for a BSON Long (any driver version). */
function isLong(v) {
  return v !== null && typeof v === 'object' && v._bsontype === 'Long';
}

/** One Long → number (safe range) or BigInt (outside it). Never touches .low/.high. */
export function longToJs(v) {
  const b = typeof v.toBigInt === 'function' ? v.toBigInt() : BigInt(v.toString());
  return b <= MAX_SAFE && b >= MIN_SAFE ? Number(b) : b;
}

/** Leave these BSON types alone — they are not numbers and must survive intact. */
function isOpaque(v) {
  const t = v._bsontype;
  return t === 'ObjectId' || t === 'Binary' || t === 'Decimal128' || t === 'Timestamp'
    || t === 'BSONRegExp' || t === 'Code' || t === 'MinKey' || t === 'MaxKey'
    || v instanceof Date;
}

/**
 * Normalise every Long in a document, in place, including inside arrays and sub-documents.
 * Returns the same value so it can be used inline.
 */
export function normalizeBson(doc) {
  if (doc === null || typeof doc !== 'object') return doc;
  if (isLong(doc)) return longToJs(doc);
  if (Array.isArray(doc)) {
    for (let i = 0; i < doc.length; i++) {
      const v = doc[i];
      if (v !== null && typeof v === 'object') doc[i] = isLong(v) ? longToJs(v) : (isOpaque(v) ? v : normalizeBson(v));
    }
    return doc;
  }
  if (isOpaque(doc)) return doc;
  for (const k of Object.keys(doc)) {
    const v = doc[k];
    if (v !== null && typeof v === 'object') doc[k] = isLong(v) ? longToJs(v) : (isOpaque(v) ? v : normalizeBson(v));
  }
  return doc;
}

/** JSON.stringify replacer: a BigInt becomes its exact decimal string, never a rounded number. */
export function jsonSafe(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

/** A cursor that normalises every document it hands out. Read-only methods only. */
class NormalizingCursor {
  constructor(cur) { this._cur = cur; }
  async toArray() { const rows = await this._cur.toArray(); for (const r of rows) normalizeBson(r); return rows; }
  async next() { return normalizeBson(await this._cur.next()); }
  async hasNext() { return this._cur.hasNext(); }
  async forEach(fn) { return this._cur.forEach((d) => fn(normalizeBson(d))); }
  async close() { return this._cur.close(); }
  async explain(verbosity) { return this._cur.explain(verbosity); }
  async count() { return this._cur.count(); }
  sort(...a) { this._cur.sort(...a); return this; }
  limit(...a) { this._cur.limit(...a); return this; }
  skip(...a) { this._cur.skip(...a); return this; }
  project(...a) { this._cur.project(...a); return this; }
  hint(...a) { this._cur.hint(...a); return this; }
  batchSize(...a) { this._cur.batchSize(...a); return this; }
  maxTimeMS(...a) { this._cur.maxTimeMS(...a); return this; }
  map(fn) { this._cur.map((d) => fn(normalizeBson(d))); return this; }
  async *[Symbol.asyncIterator]() { for await (const d of this._cur) yield normalizeBson(d); }
}

/** A collection handle that can only read. */
class ReadOnlyCollection {
  constructor(raw, dbName) {
    this._raw = raw;
    this._dbName = dbName;
    this.collectionName = raw.collectionName;
    for (const m of MUTATING_METHODS) {
      this[m] = (...args) => {
        throw new ReadOnlyViolation(
          `${dbName}.${raw.collectionName}.${m}() is forbidden: the indexer database is read-only for APTS`);
      };
    }
  }
  find(filter = {}, options = {}) { return new NormalizingCursor(this._raw.find(filter, options)); }
  async findOne(filter = {}, options = {}) { return normalizeBson(await this._raw.findOne(filter, options)); }
  countDocuments(filter = {}, options = {}) { return this._raw.countDocuments(filter, options); }
  estimatedDocumentCount(options = {}) { return this._raw.estimatedDocumentCount(options); }
  async distinct(field, filter = {}, options = {}) { return normalizeBson(await this._raw.distinct(field, filter, options)); }
  aggregate(pipeline = [], options = {}) {
    assertNoWriteStages(pipeline, `${this._dbName}.${this.collectionName}.aggregate`);
    return new NormalizingCursor(this._raw.aggregate(pipeline, { ...options, allowDiskUse: false }));
  }
  watch(pipeline = [], options = {}) {
    assertNoWriteStages(pipeline, `${this._dbName}.${this.collectionName}.watch`);
    return new NormalizingCursor(this._raw.watch(pipeline, options));
  }
  listIndexes(options = {}) { return this._raw.listIndexes(options); }
  indexes(options = {}) { return this._raw.indexes(options); }
  indexInformation(options = {}) { return this._raw.indexInformation(options); }
}

/** A database handle that can only read. */
class ReadOnlyDb {
  constructor(raw) {
    this._raw = raw;
    this.databaseName = raw.databaseName;
    this._cache = new Map();
    for (const m of ['dropDatabase', 'createCollection', 'renameCollection', 'dropCollection',
      'createIndex', 'removeUser', 'addUser', 'executeDbAdminCommand', 'command', 'admin']) {
      this[m] = () => {
        throw new ReadOnlyViolation(
          `${raw.databaseName}.${m}() is forbidden: the indexer database is read-only for APTS`);
      };
    }
  }
  collection(name) {
    if (!this._cache.has(name)) this._cache.set(name, new ReadOnlyCollection(this._raw.collection(name), this.databaseName));
    return this._cache.get(name);
  }
  listCollections(filter = {}, options = {}) { return new NormalizingCursor(this._raw.listCollections(filter, { ...options, nameOnly: true })); }
  stats() { return this._raw.stats(); }
}

let _client = null;
let _db = null;

/** Connect once. Returns the read-only Db handle for the indexer database. */
export async function getIndexerDb() {
  if (_db) return _db;
  // The ONLY MongoClient in the engine that points at the indexer database.
  _client = new MongoClient(CONFIG.INDEXER_MONGO_URL, {
    readPreference: 'secondaryPreferred',
    retryWrites: false,        // belt: the driver will not retry a write it can never make
    appName: 'apts-engine-ro',
    promoteLongs: true,          // Longs inside the safe range arrive as numbers…
    promoteValues: true,         // …and normalizeBson() converts whatever is left, exactly
    maxPoolSize: CONFIG.INDEXER_POOL_SIZE,
    serverSelectionTimeoutMS: 8000,
  });
  await _client.connect();
  _db = new ReadOnlyDb(_client.db(CONFIG.INDEXER_MONGO_DB));
  return _db;
}

export async function closeIndexerDb() {
  if (_client) { await _client.close(); _client = null; _db = null; }
}

/** True when the deployment is a replica set (change streams usable). */
export async function isReplicaSet() {
  if (!_client) await getIndexerDb();
  const hello = await _client.db('admin').command({ hello: 1 });
  return Boolean(hello.setName);
}
