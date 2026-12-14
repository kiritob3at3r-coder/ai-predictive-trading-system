'use strict';
/**
 * HARD REQUIREMENT TEST — fails (exit code 1) if any code could write to the indexer DB.
 *
 *   node test/readonly.test.js      (or: npm run test:readonly)
 *
 * (a) every mutating method on the wrapper throws
 * (b) an $out / $merge aggregation pipeline is rejected
 * (c) no file outside src/db/readonly.js constructs a MongoClient against the indexer DB
 * (d) the two databases use two distinct clients, and the RW module never names the indexer
 * (e) BSON Longs are normalised in the wrapper — exactly, never via .low/.high — and no
 *     API-facing body can carry a {"low":…,"high":…} object into the contract
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WRAPPER = 'src/db/readonly.js';
const RW_MODULE = 'src/db/apts.js';

let failures = 0;
const ok = (name) => console.log(`  ok   ${name}`);
const fail = (name, detail) => { failures++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); };
function check(name, fn) {
  try { const r = fn(); if (r === false) fail(name); else ok(name); }
  catch (e) { fail(name, e.message); }
}
async function checkAsync(name, fn) {
  try { const r = await fn(); if (r === false) fail(name); else ok(name); }
  catch (e) { fail(name, e.message); }
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'data') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

(async () => {
  const { config } = require('../src/config');
  const ro = require('../src/db/readonly.js');
  const INDEXER_DB = config.indexer.db;

  console.log(`\nread-only enforcement — indexer db '${INDEXER_DB}', apts db '${config.apts.db}'\n`);

  // ---------- (a) every mutating method throws ----------
  console.log('(a) mutating methods on the wrapper throw');
  const MUST_THROW = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne',
    'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete',
    'bulkWrite', 'drop', 'dropDatabase', 'createIndex', 'dropIndex', 'renameCollection'];

  const live = await ro.collection('tokens');
  for (const op of MUST_THROW) {
    check(`${op}() throws ReadOnlyViolation`, () => {
      if (typeof live[op] !== 'function') throw new Error(`method '${op}' is missing from the wrapper`);
      let threw = null;
      try { live[op]({ _id: '0xdeadbeef' }, { $set: { x: 1 } }); }
      catch (e) { threw = e; }
      if (!threw) throw new Error('did NOT throw — a write could reach the indexer');
      if (threw.name !== 'ReadOnlyViolation') throw new Error('threw ' + threw.name + ', expected ReadOnlyViolation');
      return true;
    });
  }
  check('the wrapper exposes no raw driver collection', () => {
    const leaked = Object.keys(live).filter((k) => live[k] && live[k].s && live[k].s.db);
    if (leaked.length) throw new Error('leaks raw handle via: ' + leaked.join(', '));
    return true;
  });
  check('db-level dropDatabase/createCollection throw', () => {
    for (const op of ['dropDatabase', 'createCollection', 'renameCollection']) {
      let threw = null;
      try { ro.db[op]('x'); } catch (e) { threw = e; }
      if (!threw || threw.name !== 'ReadOnlyViolation') throw new Error(op + ' did not throw');
    }
    return true;
  });

  // ---------- (b) $out / $merge rejected ----------
  console.log('\n(b) aggregation pipelines containing $out / $merge are rejected');
  const BAD_PIPELINES = [
    [{ $match: {} }, { $out: 'stolen' }],
    [{ $match: {} }, { $merge: { into: 'stolen' } }],
    [{ $facet: { a: [{ $match: {} }, { $out: 'stolen' }] } }],
    [{ $unionWith: { coll: 'x', pipeline: [{ $merge: { into: 'stolen' } }] } }],
    [{ $lookup: { from: 'x', pipeline: [{ $out: 'stolen' }], as: 'y' } }]
  ];
  BAD_PIPELINES.forEach((p, i) => {
    check(`aggregate() rejects pipeline #${i + 1} (${JSON.stringify(p).slice(0, 52)}…)`, () => {
      let threw = null;
      try { live.aggregate(p); } catch (e) { threw = e; }
      if (!threw) throw new Error('pipeline was ACCEPTED — it could write to the indexer');
      if (threw.name !== 'ReadOnlyViolation') throw new Error('threw ' + threw.name);
      return true;
    });
    check(`watch() rejects the same pipeline #${i + 1}`, () => {
      let threw = null;
      try { live.watch(p); } catch (e) { threw = e; }
      if (!threw) throw new Error('watch pipeline was ACCEPTED');
      return true;
    });
  });
  await checkAsync('a legitimate read pipeline still works', async () => {
    const r = await live.aggregate([{ $limit: 1 }, { $project: { _id: 1 } }]).toArray();
    return Array.isArray(r);
  });

  // ---------- (c) source scan ----------
  console.log('\n(c) source scan — only the wrapper may reach the indexer');
  const files = walk(ROOT).map((f) => ({ rel: path.relative(ROOT, f), src: fs.readFileSync(f, 'utf8') }));
  check(`scanned ${files.length} .js files under ${ROOT}`, () => files.length >= 4);

  // the detector, applied both to the real tree and to a synthetic offender (negative control)
  function findClientOffenders(list) {
    const offenders = [];
    for (const f of list) {
      if (f.rel === WRAPPER) continue;
      if (f.rel.startsWith('test/')) continue;              // tests assert, they do not connect
      if (!/new\s+MongoClient\s*\(/.test(f.src)) continue;
      // a client is only allowed here if it cannot name the indexer db in any way
      const namesIndexer =
        /config\s*\.\s*indexer/.test(f.src) ||
        /INDEXER_MONGO_(URL|DB)/.test(f.src) ||
        new RegExp(`['"\`]${INDEXER_DB}['"\`]`).test(f.src);
      if (namesIndexer) offenders.push(f.rel + ' (new MongoClient + indexer reference)');
      else if (f.rel !== RW_MODULE) offenders.push(f.rel + ' (unexpected MongoClient outside ' + RW_MODULE + ')');
    }
    return offenders;
  }

  check('no file outside the wrapper constructs a MongoClient against the indexer', () => {
    const offenders = findClientOffenders(files);
    if (offenders.length) throw new Error('offending files: ' + offenders.join(', '));
    return true;
  });

  check('negative control: the scan DOES catch a file that opens the indexer itself', () => {
    const synthetic = [{
      rel: 'src/evil.js',
      src: `const { MongoClient } = require('mongodb');\nconst c = new MongoClient('mongodb://127.0.0.1:28017');\nc.db('${INDEXER_DB}').collection('tokens').insertOne({});\n`
    }];
    const caught = findClientOffenders(synthetic);
    if (caught.length !== 1) throw new Error('the scan failed to flag an obvious offender — it proves nothing');
    return true;
  });

  check(`no file outside the wrapper opens db('${INDEXER_DB}') or reads config.indexer`, () => {
    const allowed = new Set([WRAPPER, 'src/config.js']);
    const offenders = [];
    for (const f of files) {
      if (allowed.has(f.rel) || f.rel.startsWith('test/')) continue;
      if (/config\s*\.\s*indexer/.test(f.src)) offenders.push(f.rel + ' references config.indexer');
      if (new RegExp(`\\.db\\(\\s*['"\`]${INDEXER_DB}['"\`]`).test(f.src)) offenders.push(f.rel + ` opens db('${INDEXER_DB}')`);
      if (/INDEXER_MONGO_URL/.test(f.src)) offenders.push(f.rel + ' reads INDEXER_MONGO_URL');
    }
    if (offenders.length) throw new Error(offenders.join(', '));
    return true;
  });

  check(`the read-write module (${RW_MODULE}) never names the indexer db`, () => {
    const f = files.find((x) => x.rel === RW_MODULE);
    if (!f) throw new Error(RW_MODULE + ' not found');
    if (new RegExp(`${INDEXER_DB}|config\\s*\\.\\s*indexer|INDEXER_MONGO`).test(f.src))
      throw new Error('the RW module mentions the indexer — the two clients must never mix');
    return true;
  });

  check('the wrapper itself performs no write call', () => {
    const src = fs.readFileSync(path.join(ROOT, WRAPPER), 'utf8');
    const body = src.replace(/const FORBIDDEN = \[[\s\S]*?\];/, '');   // the deny-list may name them
    const calls = body.match(/raw\s*\.\s*(insert|update|delete|replace|bulkWrite|drop|create|rename|findOneAnd)\w*\s*\(/g);
    if (calls) throw new Error('wrapper calls driver writes: ' + calls.join(', '));
    return true;
  });

  // ---------- (c2) the danger-alert bot's database is read-only too ----------
  /*
   * OWNER RULING 3.0.14 ITEM 2. The Scams page now reads another project's live database
   * (/home/arisedev/danger-alerts), which rule 8.3 forbids us to touch. The Mongo has no
   * authentication, so "READ only" is worth only as much as the code that enforces it — and this is
   * the test that says so. It checks the same three things it checks for the indexer: writes throw,
   * write pipelines are refused, and no other file can reach the database at all.
   */
  console.log("\n(c2) the danger-alert bot's database is read-only as well");
  const ALERTS_DB = config.dangerAlerts.db;
  await checkAsync(`alertsCollection() reaches db '${ALERTS_DB}'`, async () => {
    if (!(await ro.alertsAvailable())) { console.log(`       (skipped: db '${ALERTS_DB}' is not on this mongod)`); return true; }
    const fired = await ro.alertsCollection('fired');
    const n = await fired.estimatedDocumentCount();
    if (!Number.isFinite(n)) throw new Error('could not count the bot\'s alerts');
    return true;
  });
  await checkAsync('every mutating method on a bot collection throws', async () => {
    const fired = await ro.alertsCollection('fired');
    for (const op of MUST_THROW) {
      let threw = null;
      try { fired[op]({ _id: 'x' }, { $set: { y: 1 } }); } catch (e) { threw = e; }
      if (!threw || threw.name !== 'ReadOnlyViolation') throw new Error(op + ' did not throw on the bot db');
      if (threw.db !== ALERTS_DB) throw new Error(op + ' blamed the wrong database: ' + threw.db);
    }
    return true;
  });
  await checkAsync('an $out / $merge pipeline on a bot collection is refused', async () => {
    const fired = await ro.alertsCollection('fired');
    let threw = null;
    try { fired.aggregate([{ $match: {} }, { $out: 'stolen' }]); } catch (e) { threw = e; }
    if (!threw || threw.name !== 'ReadOnlyViolation') throw new Error('a write pipeline was accepted on the bot db');
    return true;
  });
  check(`no file outside the wrapper opens db('${ALERTS_DB}')`, () => {
    const allowed = new Set([WRAPPER, 'src/config.js']);
    const offenders = [];
    for (const f of files) {
      if (allowed.has(f.rel) || f.rel.startsWith('test/')) continue;
      if (/config\s*\.\s*dangerAlerts/.test(f.src)) offenders.push(f.rel + ' references config.dangerAlerts');
      if (new RegExp(`\\.db\\(\\s*['"\`]${ALERTS_DB}['"\`]`).test(f.src)) offenders.push(f.rel + ` opens db('${ALERTS_DB}')`);
    }
    if (offenders.length) throw new Error(offenders.join(', '));
    return true;
  });
  check('the two read-only databases are served from separate caches', () => {
    /* `cursor` exists in BOTH databases. If one cache served both, whichever was asked for first
     * would answer for the other, and the page would read the bot's cursor as the indexer's. */
    const src = fs.readFileSync(path.join(ROOT, WRAPPER), 'utf8');
    if (!/alertsCache\s*=\s*new Map\(\)/.test(src)) throw new Error('no separate cache for the bot db');
    if (/alertsCache\.set\([^)]*config\.indexer/.test(src)) throw new Error('the alerts cache stores indexer collections');
    return true;
  });

  // ---------- (d) two separate clients ----------
  console.log('\n(d) the indexer and apts connections are two distinct clients');
  await checkAsync('indexer client is read-only wrapper, apts client is separate and writable', async () => {
    const apts = require('../src/db/apts.js');
    const aptsDb = await apts.db();
    if (aptsDb.databaseName === INDEXER_DB) throw new Error('the APTS db resolved to the indexer db!');
    const c = await aptsDb.collection('_readonly_probe');
    await c.insertOne({ _id: 'probe', ts: Date.now() });      // allowed: this is OUR database
    await c.deleteOne({ _id: 'probe' });
    await aptsDb.dropCollection('_readonly_probe').catch(() => {});
    await apts.close();
    return true;
  });

  // ---------- (e) BSON Long normalisation ----------
  console.log('\n(e) BSON Longs are normalised at the wrapper, exactly and in one place');

  const { Long, Timestamp, Decimal128 } = require('mongodb');
  const LONG_SHAPE = /"(?:low|high|unsigned)"\s*:/;

  function findLongLeak(value, path = '$') {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object') {
      if (value._bsontype) return `${path} is a raw BSON ${value._bsontype}`;
      const keys = Object.keys(value);
      if (!Array.isArray(value) && keys.length === 3 &&
          keys.includes('low') && keys.includes('high') && keys.includes('unsigned')) {
        return `${path} is a leaked {low,high,unsigned} object`;
      }
      for (const k of keys) {
        const hit = findLongLeak(value[k], `${path}.${k}`);
        if (hit) return hit;
      }
    }
    return null;
  }

  check('normalize() converts a Long with .toBigInt()/.toNumber(), not .low', () => {
    if (ro.normalize(Long.fromString('58347317')) !== 58347317) throw new Error('small Long not converted');
    if (ro.normalize(Long.fromString('-42')) !== -42) throw new Error('negative Long wrong — .low would give 4294967254');
    const big = Long.fromString('4294967296');                       // 2^32: .low would give 0
    if (ro.normalize(big) !== 4294967296) throw new Error('2^32 Long truncated — .low semantics');
    return true;
  });

  check('a Long above Number.MAX_SAFE_INTEGER is kept EXACT as a string, never lossy', () => {
    const v = ro.normalize(Long.fromString('9007199254740993'));     // 2^53 + 1
    if (typeof v !== 'string') throw new Error(`returned a ${typeof v} — precision was lost`);
    if (v !== '9007199254740993') throw new Error('inexact: ' + v);
    const huge = ro.normalize(Long.fromString('18014398509481985'));
    if (huge !== '18014398509481985') throw new Error('inexact: ' + huge);
    return true;
  });

  check('Longs nested in sub-documents and arrays are normalised too', () => {
    const doc = {
      block: Long.fromString('58347317'),
      nested: { ts: Long.fromString('1788936767'), deeper: [Long.fromString('1'), { amount: Long.fromString('9007199254740993') }] },
      list: [{ x: Long.fromString('2') }],
      ts: new Timestamp({ t: 1788936767, i: 1 }),
      dec: Decimal128.fromString('1.5')
    };
    const n = ro.normalize(doc);
    const leak = findLongLeak(n);
    if (leak) throw new Error(leak);
    if (n.block !== 58347317) throw new Error('top-level Long wrong');
    if (n.nested.ts !== 1788936767) throw new Error('nested Long wrong');
    if (n.nested.deeper[1].amount !== '9007199254740993') throw new Error('array-nested big Long wrong');
    if (n.list[0].x !== 2) throw new Error('array Long wrong');
    if (LONG_SHAPE.test(JSON.stringify(n))) throw new Error('JSON still carries {low,high}');
    return true;
  });

  const LONG_COLLECTIONS = ['raw_swaps', 'tokens', 'wallets', 'wallet_scores', 'wallet_positions', 'pools', 'funding_edges', 'signals'];
  for (const name of LONG_COLLECTIONS) {
    await checkAsync(`real ${name} documents come back Long-free through findOne(), find() and aggregate()`, async () => {
      const col = await ro.collection(name);
      const one = await col.findOne({});
      if (one === null) return true;                                  // empty collection is fine
      const many = await col.find({}, { limit: 3 }).toArray();
      const agg = await col.aggregate([{ $limit: 2 }]).toArray();
      for (const [label, payload] of [['findOne', one], ['find().toArray', many], ['aggregate', agg]]) {
        const leak = findLongLeak(payload, label);
        if (leak) throw new Error(leak);
        if (LONG_SHAPE.test(JSON.stringify(payload))) throw new Error(`${label} JSON carries {low,high}`);
      }
      for await (const doc of col.find({}, { limit: 1 })) {
        const leak = findLongLeak(doc, 'for-await');
        if (leak) throw new Error(leak);
      }
      return true;
    });
  }

  await checkAsync('the driver is configured with promoteLongs:false so nothing is normalised twice', async () => {
    const src = fs.readFileSync(path.join(ROOT, WRAPPER), 'utf8');
    if (!/promoteLongs\s*:\s*false/.test(src)) throw new Error('promoteLongs is not pinned in the wrapper');
    return true;
  });

  // ---------- (e2) no API-facing body may carry the internal shape ----------
  console.log('\n(e) API-facing bodies carry no {"low":…,"high":…} object');
  const views = require('../src/api/indexerviews');
  await checkAsync('GET /api/wallet/:address body is Long-free', async () => {
    const body = await views.wallet('0x15983b84cbae63214a7e1b34a6fbf0677ce1a6cb');
    const leak = findLongLeak(body, '/api/wallet');
    if (leak) throw new Error(leak);
    if (LONG_SHAPE.test(JSON.stringify(body))) throw new Error('response JSON carries {low,high}');
    if (body.score && typeof body.score.closed_positions === 'object') throw new Error('closed_positions is still an object');
    return true;
  });
  await checkAsync('GET /api/crews body is Long-free', async () => {
    const body = await views.crews(5);
    const leak = findLongLeak(body, '/api/crews');
    if (leak) throw new Error(leak);
    if (LONG_SHAPE.test(JSON.stringify(body))) throw new Error('response JSON carries {low,high}');
    return true;
  });
  await checkAsync('the fee read from pool data is a number, not a Long object', async () => {
    const { feeForToken } = require('../src/trader/fees');
    const f = await feeForToken('0xa1ca1b09ecdd432e3a5c30c5892fd6a67e910312');
    if (typeof f.fee_bps_millionths !== 'number') throw new Error('fee is a ' + typeof f.fee_bps_millionths);
    return true;
  });

  // ---------- (e3) nobody reads .low / .high off a database value ----------
  console.log('\n(e) no source file reads .low / .high / .unsigned off a database value');
  const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"\`])\/\/[^\n]*/g, '$1')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""');

  check('negative control: the .low scan DOES catch a truncating read', () => {
    const evil = stripComments('const n = doc.block.low;\n');
    if (!/\.\s*(low|high|unsigned)\b/.test(evil)) throw new Error('the scan missed doc.block.low');
    return true;
  });

  check('no file accesses .low / .high / .unsigned', () => {
    const offenders = [];
    for (const f of files) {
      const code = stripComments(f.src);
      const m = code.match(/\.\s*(low|high|unsigned)\b/g);
      if (m) offenders.push(`${f.rel}: ${[...new Set(m)].join(', ')}`);
    }
    if (offenders.length) throw new Error('truncating 64-bit reads: ' + offenders.join(' | '));
    return true;
  });

  check('no file reconstructs a 64-bit value from high/low arithmetic', () => {
    // (a PRNG dividing by 2^32 is fine — this looks for high/low being recombined)
    const RECOMBINE = /(high|low)[\s\S]{0,60}(4294967296|2\s*\*\*\s*32|<<\s*32)|(4294967296|<<\s*32)[\s\S]{0,60}(high|low)\b/;
    const offenders = [];
    for (const f of files) {
      if (f.rel.startsWith('test/')) continue;         // the fixtures above use 2^32 deliberately
      if (RECOMBINE.test(stripComments(f.src))) offenders.push(f.rel);
    }
    if (offenders.length) throw new Error('manual 64-bit reconstruction in: ' + offenders.join(', '));
    return true;
  });

  await ro.close();

  console.log('');
  if (failures) {
    console.log(`READ-ONLY TEST FAILED — ${failures} violation(s). The indexer DB is NOT safe.`);
    process.exit(1);
  }
  console.log('READ-ONLY TEST PASSED — the indexer DB and the alert bot DB are both write-proof from this tree.');
  process.exit(0);
})().catch((e) => { console.error('READ-ONLY TEST ERRORED:', e); process.exit(1); });
