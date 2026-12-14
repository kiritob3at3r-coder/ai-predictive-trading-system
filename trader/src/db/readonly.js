'use strict';
/**
 * READ-ONLY gateway to the indexer database (`rhintel`).
 *
 * HARD RULE (owner): this is the ONLY file in /home/apts/trader that may construct a
 * MongoClient against the indexer database. The indexer Mongo has no authentication, so
 * read-only is not enforced by the server — it is enforced here, in code, and asserted by
 * `npm run test:readonly`, which fails if any other file opens a client against it.
 *
 * Every mutating driver method is present on the wrapper and throws ReadOnlyViolation, so a
 * mistake is a loud crash rather than a silent write. Aggregation pipelines are scanned
 * recursively and rejected when they contain $out or $merge.
 */
const { MongoClient, Long } = require('mongodb');
const { config } = require('../config');

class ReadOnlyViolation extends Error {
  constructor(op, collection, dbName) {
    const which = dbName || config.indexer.db;
    super(`ReadOnlyViolation: '${op}' is forbidden on the read-only database ` +
          `'${which}'${collection ? ` (collection '${collection}')` : ''}. ` +
          `APTS has read-only access to it.`);
    this.name = 'ReadOnlyViolation';
    this.op = op;
    this.collection = collection || null;
    this.db = which;
  }
}

// Every driver entry point that can change data or schema.
const FORBIDDEN = [
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne',
  'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete',
  'bulkWrite', 'drop', 'dropDatabase', 'createIndex', 'createIndexes', 'dropIndex',
  'dropIndexes', 'renameCollection', 'insert', 'update', 'remove', 'save',
  'findAndModify', 'createCollection', 'initializeOrderedBulkOp', 'initializeUnorderedBulkOp',
  'mapReduce', 'createSearchIndex', 'dropSearchIndex', 'updateSearchIndex'
];

const ALLOWED = [
  'find', 'findOne', 'countDocuments', 'estimatedDocumentCount',
  'aggregate', 'distinct', 'watch', 'indexes', 'listIndexes'
];

const WRITE_STAGES = new Set(['$out', '$merge']);

/** Recursively reject $out / $merge anywhere in a pipeline (incl. $facet / $lookup / $unionWith). */
function assertReadOnlyPipeline(pipeline, collectionName) {
  const seen = new Set();
  (function walk(node) {
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { for (const v of node) walk(v); return; }
    for (const key of Object.keys(node)) {
      if (WRITE_STAGES.has(key)) throw new ReadOnlyViolation(`aggregate ${key}`, collectionName);
      walk(node[key]);
    }
  })(pipeline);
  return pipeline;
}

/**
 * BSON -> plain JSON-safe JavaScript. THE single normalisation boundary for indexer data.
 *
 * The indexer stores 64-bit values (block numbers, timestamps, amounts, counts) as BSON Longs.
 * Reading `.low` off one of those truncates to the low 32 bits — silently wrong for anything
 * >= 2^32 and for negatives — and `JSON.stringify` on a raw Long emits {"low":…,"high":…},
 * which would leak the internal shape into the API contract. So:
 *
 *   - the driver is configured with promoteLongs:false, so every 64-bit value arrives as a Long
 *     and is converted here, in one place, rather than sometimes by the driver and sometimes not;
 *   - conversion is `.toBigInt()` first (exact), then `.toNumber()` only when the value fits in
 *     Number.MAX_SAFE_INTEGER. Above that the exact integer is kept as a decimal STRING — never a
 *     lossy number. Money stays exact;
 *   - `.low` / `.high` / `.unsigned` are never read anywhere (test/readonly.test.js greps for it);
 *   - arrays and sub-documents are walked, so nothing nested escapes normalisation.
 *
 * Every document, cursor and aggregation result the wrapper hands out is already Long-free, so no
 * calling code ever has to think about it.
 */
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Exact when it fits in a JS number, otherwise the exact integer as a string. */
function longToJs(v) {
  const b = v.toBigInt();
  if (b <= MAX_SAFE && b >= -MAX_SAFE) return v.toNumber();
  return b.toString();
}

function normalize(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.getTime() / 1000;
  if (Array.isArray(value)) return value.map(normalize);

  const bt = value._bsontype;
  if (bt === 'Long' || bt === 'Timestamp' || value instanceof Long) return longToJs(value);
  if (bt === 'Int32' || bt === 'Double') return value.valueOf();
  if (bt === 'Decimal128') {
    const s = value.toString();
    const n = Number(s);
    return Number.isFinite(n) && String(n) === s ? n : s;   // exact, or the exact string
  }
  if (bt === 'ObjectID' || bt === 'ObjectId') return value.toString();
  if (bt === 'Binary') return value.toString('hex');
  if (bt === 'BSONRegExp') return String(value.pattern);
  if (bt) return String(value);

  const out = {};
  for (const k of Object.keys(value)) out[k] = normalize(value[k]);
  return out;
}

/** Cursors normalise too, so `find(...).toArray()` and `for await` are Long-free as well. */
function wrapCursor(cursor) {
  const chain = (name) => (...args) => { cursor[name](...args); return wrapped; };
  const wrapped = {
    toArray: async () => normalize(await cursor.toArray()),
    next: async () => normalize(await cursor.next()),
    hasNext: () => cursor.hasNext(),
    close: () => cursor.close(),
    limit: chain('limit'),
    sort: chain('sort'),
    skip: chain('skip'),
    project: chain('project'),
    batchSize: chain('batchSize'),
    async *[Symbol.asyncIterator]() { for await (const doc of cursor) yield normalize(doc); },
    on: (...a) => { cursor.on(...a); return wrapped; },      // change streams
    _raw: () => { throw new ReadOnlyViolation('raw cursor access'); }
  };
  return wrapped;
}

let client = null;
let connecting = null;

async function getClient() {
  if (client) return client;
  if (connecting) return connecting;
  connecting = (async () => {
    const c = new MongoClient(config.indexer.url, {
      maxPoolSize: 6,
      serverSelectionTimeoutMS: 5000,
      promoteLongs: false,          // every 64-bit value is normalised here, not by the driver
      promoteValues: false,
      readPreference: 'secondaryPreferred',
      retryWrites: false,
      appName: 'apts-trader-readonly'
    });
    await c.connect();
    client = c;
    connecting = null;
    return c;
  })();
  return connecting;
}

/** The only object the rest of the app ever sees for a read-only collection. */
function wrapCollection(raw, name, dbName) {
  const api = {
    collectionName: name,
    find: (filter, opts) => wrapCursor(raw.find(filter || {}, opts)),
    findOne: async (filter, opts) => normalize(await raw.findOne(filter || {}, opts)),
    countDocuments: async (filter, opts) => normalize(await raw.countDocuments(filter || {}, opts)),
    estimatedDocumentCount: async (opts) => normalize(await raw.estimatedDocumentCount(opts)),
    aggregate: (pipeline, opts) => wrapCursor(raw.aggregate(assertReadOnlyPipeline(pipeline || [], name), opts)),
    distinct: async (field, filter, opts) => normalize(await raw.distinct(field, filter || {}, opts)),
    watch: (pipeline, opts) => wrapCursor(raw.watch(assertReadOnlyPipeline(pipeline || [], name), opts)),
    indexes: async () => normalize(await raw.indexes()),
    listIndexes: () => wrapCursor(raw.listIndexes()),
    // convenience aliases — find/findOne already normalise
    findArray: async (filter, opts) => normalize(await raw.find(filter || {}, opts).toArray()),
    findOneNormalized: async (filter, opts) => normalize(await raw.findOne(filter || {}, opts))
  };
  for (const op of FORBIDDEN) {
    api[op] = () => { throw new ReadOnlyViolation(op, name, dbName); };
  }
  return Object.freeze(api);
}

const cache = new Map();

async function collection(name) {
  if (cache.has(name)) return cache.get(name);
  const c = await getClient();
  const wrapped = wrapCollection(c.db(config.indexer.db).collection(name), name, config.indexer.db);
  cache.set(name, wrapped);
  return wrapped;
}

/*
 * THE DANGER-ALERT BOT'S DATABASE — the SECOND read-only database, owner ruling 3.0.14 item 2.
 *
 * "Also read the danger-alert bot's fired alerts (READ only; the danger-alerts project's own
 * database on the same mongod...)."
 *
 * It is served from THIS file and through THE SAME wrapper rather than from a module of its own, for
 * two reasons. One: it is another project's data (rule 8.3), so "read only" has to be enforced in
 * code and not merely intended — the Mongo has no authentication, and the bot is live. Two: a second
 * wrapper would be a second implementation of the same guard, and test/readonly.test.js exists
 * precisely to keep the number of files that can open a read-only database at one.
 *
 * It shares the client because it shares the mongod. The databases are kept in separate caches so a
 * collection name present in both — `cursor`, say — can never be served from the wrong one.
 */
const alertsCache = new Map();

async function alertsCollection(name) {
  if (alertsCache.has(name)) return alertsCache.get(name);
  const c = await getClient();
  const wrapped = wrapCollection(c.db(config.dangerAlerts.db).collection(name), name, config.dangerAlerts.db);
  alertsCache.set(name, wrapped);
  return wrapped;
}

/** Is the bot's database reachable at all? It is another project's and may be absent. */
async function alertsAvailable() {
  try {
    const c = await getClient();
    const found = await c.db(config.dangerAlerts.db).listCollections({ name: 'fired' }, { nameOnly: true }).toArray();
    return found.length > 0;
  } catch { return false; }
}

/** Does the collection exist yet? Task B's derived collections may not. */
async function hasCollection(name) {
  const c = await getClient();
  const found = await c.db(config.indexer.db).listCollections({ name }, { nameOnly: true }).toArray();
  return found.length > 0;
}

async function ping() {
  const c = await getClient();
  const r = await c.db(config.indexer.db).command({ ping: 1 });
  return r && r.ok === 1;
}

async function close() {
  cache.clear();
  alertsCache.clear();
  if (client) { const c = client; client = null; await c.close(); }
}

// Database-level mutations are forbidden too.
const db = Object.freeze({
  collection,
  hasCollection,
  ping,
  close,
  dropDatabase: () => { throw new ReadOnlyViolation('dropDatabase'); },
  createCollection: () => { throw new ReadOnlyViolation('createCollection'); },
  renameCollection: () => { throw new ReadOnlyViolation('renameCollection'); }
});

module.exports = {
  db, collection, hasCollection, ping, close, normalize, longToJs,
  alertsCollection, alertsAvailable,
  ReadOnlyViolation, FORBIDDEN, ALLOWED, assertReadOnlyPipeline,
  // exported for the test only
  _wrapCollection: wrapCollection, _wrapCursor: wrapCursor
};
