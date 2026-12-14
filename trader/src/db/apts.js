'use strict';
/**
 * Read-write access to the APTS database (`apts`) — a SEPARATE MongoClient from the indexer's.
 * This file must never mention the indexer database. `npm run test:readonly` asserts that.
 */
const { MongoClient } = require('mongodb');
const { config } = require('../config');

let client = null;
let connecting = null;

async function getClient() {
  if (client) return client;
  if (connecting) return connecting;
  connecting = (async () => {
    const c = new MongoClient(config.apts.url, {
      maxPoolSize: 8,
      serverSelectionTimeoutMS: 5000,
      appName: 'apts-trader-rw'
    });
    await c.connect();
    client = c;
    connecting = null;
    return c;
  })();
  return connecting;
}

async function db() {
  const c = await getClient();
  return c.db(config.apts.db);
}

async function col(name) {
  return (await db()).collection(name);
}

const COLLECTIONS = ['forecasts', 'calls', 'orders', 'positions', 'bankroll_snapshots',
  'calibration_maps', 'versions', 'proposals', 'served_grades'];

async function ensureIndexes() {
  const d = await db();
  await d.collection('forecasts').createIndex({ id: 1 }, { unique: true });
  await d.collection('forecasts').createIndex({ ts: -1 });
  await d.collection('forecasts').createIndex({ graded: 1, grade_after_ts: 1 });
  await d.collection('calls').createIndex({ id: 1 }, { unique: true });
  await d.collection('calls').createIndex({ ts: -1 });
  await d.collection('orders').createIndex({ ts: -1 });
  await d.collection('orders').createIndex({ token: 1, ts: -1 });
  await d.collection('positions').createIndex({ token: 1, entry_ts: -1 });
  await d.collection('positions').createIndex({ status: 1 });
  await d.collection('bankroll_snapshots').createIndex({ ts: -1 });
  await d.collection('bankroll_snapshots').createIndex({ variant: 1, ts: -1 });
  await d.collection('orders').createIndex({ variant: 1, ts: -1 });
  await d.collection('calls').createIndex({ variant: 1, ts: -1 });
  await d.collection('positions').createIndex({ variant: 1, status: 1 });
  await d.collection('calibration_maps').createIndex({ fitted_at: -1 });
  await d.collection('versions').createIndex({ active: 1 });
  await d.collection('versions').createIndex({ version: 1 }, { unique: true });
  await d.collection('proposals').createIndex({ id: 1 }, { unique: true });
  await d.collection('proposals').createIndex({ created_ts: -1 });
  /* OWNER_RULES 3.14 / 3.23.1 — the serve-time graded population (src/grading/servedgrades.js).
   * `id` is `token:block`, so the unique index is also what makes minting idempotent: a replayed
   * or re-delivered forecast for the same block updates one row instead of double-counting a
   * token. `{ graded, ts }` serves the sweeper's queue and `{ engine_model_version, graded, ts }`
   * the Accuracy card's per-version read (3.22c/3.23.2). */
  await d.collection('served_grades').createIndex({ id: 1 }, { unique: true });
  await d.collection('served_grades').createIndex({ graded: 1, ts: 1 });
  await d.collection('served_grades').createIndex({ engine_model_version: 1, graded: 1, ts: -1 });
  await d.collection('served_grades').createIndex({ token: 1, ts: -1 });
}

async function ping() {
  const c = await getClient();
  const r = await c.db(config.apts.db).command({ ping: 1 });
  return r && r.ok === 1;
}

async function close() {
  if (client) { const c = client; client = null; await c.close(); }
}

module.exports = { db, col, ensureIndexes, ping, close, COLLECTIONS };
