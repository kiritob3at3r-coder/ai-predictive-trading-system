'use strict';
/**
 * Persistence for the APTS database (CONTRACT §4).
 * Collections: forecasts, calls, orders, positions, bankroll_snapshots, calibration_maps,
 * versions, proposals. Every document carries model_version.
 */
const crypto = require('crypto');
const apts = require('./db/apts');
const { config } = require('./config');
const { DEFAULT_TUNABLES, LOCKED } = require('./trader/rules');

const MV = () => config.modelVersion;
const stamp = (doc) => Object.assign({ model_version: MV() }, doc);

class Store {
  async init() {
    await apts.ensureIndexes();
    await this.ensureBaselineVersion();
    return this;
  }

  // ---------------------------------------------------------------- versions
  async ensureBaselineVersion() {
    const c = await apts.col('versions');
    const existing = await c.findOne({ active: true });
    if (existing) return existing;
    const doc = stamp({
      version: 'v1',
      active: true,
      created_ts: nowS(),
      source: 'baseline',
      tunables: Object.assign({}, DEFAULT_TUNABLES),
      locked: Object.assign({}, LOCKED),
      note: 'Baseline tunables from ARCHITECTURE "How the Trader decides". Locked values are in code and cannot be changed by a proposal.'
    });
    await c.updateOne({ version: 'v1' }, { $setOnInsert: doc }, { upsert: true });
    return await c.findOne({ version: 'v1' });
  }

  async activeVersion() {
    const c = await apts.col('versions');
    return c.findOne({ active: true });
  }

  /** The ONLY path that flips which version is live. Called from src/proposals.js after an admin approval. */
  async activateVersion(version) {
    const c = await apts.col('versions');
    const target = await c.findOne({ version });
    if (!target) throw new Error(`version ${version} not found`);
    await c.updateMany({ active: true }, { $set: { active: false, deactivated_ts: nowS() } });
    await c.updateOne({ version }, { $set: { active: true, activated_ts: nowS() } });
    return c.findOne({ version });
  }

  async allVersions() {
    const c = await apts.col('versions');
    return c.find({}, { sort: { created_ts: -1 }, limit: 50 }).toArray();
  }

  // ---------------------------------------------------------------- forecasts
  async saveForecast(msg, modelVersion) {
    const c = await apts.col('forecasts');
    const doc = {
      id: msg.id, token: msg.token, sym: msg.sym, block: msg.block, ts: msg.ts,
      engine_model_version: msg.model_version || null,
      model_version: modelVersion || MV(),
      runs: msg.runs, p_target: msg.p_target, p_timeout: msg.p_timeout, p_stop: msg.p_stop,
      p_raw: msg.p_raw, naive: msg.naive, p_momentum: msg.p_momentum ?? null, points: msg.points, evidence: msg.evidence,
      ref_price_usd: msg.ref_price_usd, mcap_usd: msg.mcap_usd,
      /* TASK AM — OWNER_RULES 3.17.5. `block`/`ts` are the moment the forecast is ABOUT;
       * these two are when it actually EXISTED, so task N's replay can CHARGE the trader the
       * delay instead of acting on a number nobody could have had yet.
       *   lp_fold_wait_ms — ms the engine's LP fold gate held the moment. 0 = it did not wait.
       *                     **null = UNKNOWN** (OWNER_RULES 6.7a), never silently 0: a forecast
       *                     from an engine older than this field, or from a backtest harness
       *                     that does not go through the gate, has no wait to report.
       *   available_ts    — `ts + lp_fold_wait_ms/1000`. THE FIELD A REPLAY READS. It is
       *                     `>= ts` by construction, and null whenever the wait is unknown. */
      lp_fold_wait_ms: Number.isFinite(msg.lp_fold_wait_ms) ? msg.lp_fold_wait_ms : null,
      available_ts: Number.isFinite(msg.available_ts) ? msg.available_ts : null,
      recv_ts: nowS()
      // `paths` is deliberately not persisted: 220x21 numbers per forecast, UI-only.
    };
    await c.updateOne({ id: doc.id }, { $set: doc }, { upsert: true });
    return doc;
  }

  // ---------------------------------------------------------------- calls
  async saveCall(call) {
    const c = await apts.col('calls');
    try {
      await c.updateOne({ id: call.id }, { $set: stamp(call) }, { upsert: true });
    } catch (e) {
      // concurrent upserts on the unique `id` index race; the second one is a plain update
      if (e && e.code === 11000) await c.updateOne({ id: call.id }, { $set: stamp(call) });
      else throw e;
    }
    return call;
  }
  async recentCalls(limit, before, variant) {
    const c = await apts.col('calls');
    const q = Object.assign({}, variantFilter(variant), before ? { ts: { $lt: Number(before) } } : {});
    return c.find(q, { sort: { ts: -1 }, limit: Math.min(Number(limit) || 50, 500) }).toArray();
  }
  // ---------------------------------------------------------------- served grades (3.14 / 3.23.1)
  /**
   * THE 3.14 POPULATION. One record per token per 30 s, minted AT SERVE TIME and anchored on its
   * own block — see `src/grading/servedgrades.js` for why this is a separate collection from
   * `calls`.
   *
   * It is separate on purpose: `calls` is the TRADE LOG the page reads ("what the book decided,
   * and how it turned out"), one row per episode, and burying 62,000 measurement rows in it would
   * change what that page means. `served_grades` is the MEASUREMENT population and nothing else.
   * They are joinable on `token` + `ref_block`.
   */
  async saveServedGrade(rec) {
    const c = await apts.col('served_grades');
    try {
      await c.updateOne({ id: rec.id }, { $set: stamp(rec) }, { upsert: true });
    } catch (e) {
      if (e && e.code === 11000) await c.updateOne({ id: rec.id }, { $set: stamp(rec) });
      else throw e;
    }
    return rec;
  }

  /**
   * Records still waiting for a grade, oldest first.
   *
   * There is no `grade_after_ts` cut here on purpose: 3.23.3 gates on the INDEXER's observation
   * frontier, not on the wall clock, and that gate lives in `outcome.js ready()` where it can be
   * made to fire in a test. Doing half the gating with a timestamp predicate here would put the
   * real rule in two places and leave the weaker half deciding.
   */
  async ungradedServedGrades(limit, notBeforeTs) {
    const c = await apts.col('served_grades');
    const q = { graded: { $ne: true }, variant: 'live' };
    /* A PURELY MECHANICAL PRE-FILTER, never the decider. A record whose own forecast timestamp is
     * newer than `now - horizon - delay` cannot possibly be ready on ANY definition, so pulling it
     * only to refuse it costs a sweep slot. The rule that decides readiness is still
     * `outcome.js ready()`, which gates on the indexer's observation frontier and is strictly
     * stricter than this — so this filter can never admit something the gate would not, and can
     * never be what lets a stale grade through. */
    if (Number.isFinite(notBeforeTs)) q.ts = { $lte: notBeforeTs };
    return c.find(q, { sort: { ts: 1 }, limit: Math.min(Number(limit) || 50, 500) }).toArray();
  }

  /**
   * THE ACCURACY CARD'S READ, DONE IN THE DATABASE.  (3.23.2, and 3.18.4's principle.)
   *
   * `gradedServedGrades()` below returns rows and is what the tools and the tests use. The LIVE
   * process must not use it: the 3.14 population is 68,000 rows after one day and grows, and
   * pulling all of it into the trader every minute — and again on every `graded` event — measured
   * 1.6 s of read, 0.6 s of compute and 229 MB of heap on 2026-09-25. The published model is not
   * collateral for its own measurement, so the binning happens server-side and this returns one
   * document per (decile x no_observation) bucket: at most twenty rows.
   *
   * The bin edges are EXPLICIT comparisons, never `floor(said * 10)`: `0.3 * 10` is
   * 2.9999999999999996 in IEEE754, so the arithmetic version would put a `said` of exactly 0.30
   * in the [0.2,0.3) bin while every other code path puts it in [0.3,0.4). One row in the wrong
   * bin is the kind of quiet disagreement this project has already paid for twice.
   */
  async servedGradeBuckets(version, midnightTs) {
    if (typeof version !== 'string' || !version) return [];
    const c = await apts.col('served_grades');
    const edges = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
    const branches = edges.map((e, i) => ({ case: { $lt: ['$said', e] }, then: i }));
    return c.aggregate([
      { $match: { graded: true, variant: 'live', engine_model_version: version,
        excluded_from_accuracy: { $ne: true }, hit: { $in: [0, 1] },
        said: { $type: 'number' }, naive: { $type: 'number' } } },
      { $group: {
        _id: { bin: { $switch: { branches, default: 9 } },
               no_obs: { $eq: ['$no_observation', true] } },
        n: { $sum: 1 },
        hits: { $sum: '$hit' },
        said_sum: { $sum: '$said' },
        sq_model: { $sum: { $pow: [{ $subtract: ['$said', '$hit'] }, 2] } },
        sq_naive: { $sum: { $pow: [{ $subtract: ['$naive', '$hit'] }, 2] } },
        today: { $sum: { $cond: [{ $gte: [{ $ifNull: ['$graded_ts', '$ts'] }, midnightTs] }, 1, 0] } }
      } }
    ]).toArray();
  }

  /** The graded 3.14 population for one forecaster version, newest first (3.23.2). */
  async gradedServedGrades(version, limit) {
    const c = await apts.col('served_grades');
    const q = { graded: true, variant: 'live' };
    if (typeof version === 'string' && version) q.engine_model_version = version;
    return c.find(q, { sort: { ts: -1 }, limit: Math.min(Number(limit) || 20000, 200000) }).toArray();
  }

  async ungradedCalls(nowTs) {
    const c = await apts.col('calls');
    // only the live book is graded against /outcome; shadow books are scored on P&L
    return c.find(Object.assign({ graded: { $ne: true }, grade_after_ts: { $lte: nowTs } }, variantFilter('live')),
      { sort: { grade_after_ts: 1 }, limit: 50 }).toArray();
  }
  /**
   * OWNER_RULES 3.22c — which model is being PUBLISHED, read durably.
   * `trader.engineModelVersion` is set from a forecast message, so it is null until the first one
   * arrives; `trader.forecasts` is pruned. Both leave the Accuracy card blank after a restart —
   * VERIFIED live twice on 2026-09-25. The newest forecast on disk answers the same question and
   * survives a restart, which is what the card actually needs.
   */
  async newestForecastVersion() {
    /* TASK AU, VERIFIED DEFECT: this read `this.db.collection(...)` and `Store` has no `db` —
     * every call threw `Cannot read properties of undefined (reading 'collection')`, so the
     * durable fallback this method exists to BE has never once run. It is reached exactly when
     * `trader.engineModelVersion` is null, i.e. on every cold start before the first forecast
     * arrives, which is precisely the case it was written for. Reproduced in test/run.js's
     * proposals suite on 2026-09-25 (`at Store.newestForecastVersion (src/store.js:163)`).
     * Same collection, through the module every other method here uses. */
    /* SECOND VERIFIED DEFECT in the same method: it read `model_version`, which on a forecast row
     * is the TRADER's own string — it returns "v1.0-trader", and the Accuracy card then filters
     * `engine_model_version === "v1.0-trader"` and matches nothing. The question is which
     * FORECASTER produced the number, and that is `engine_model_version` (src/store.js
     * saveForecast, and the field `calls`/`served_grades` are filtered on). Confusing the two is
     * the fault OWNER_RULES 3.7 exists about, and it is the same confusion 3.22c's defect was. */
    const r = await (await apts.col('forecasts'))
      .find({ engine_model_version: { $ne: null } }, { projection: { engine_model_version: 1 } })
      .sort({ ts: -1 }).limit(1).next();
    return (r && typeof r.engine_model_version === 'string') ? r.engine_model_version : null;
  }

  async gradedCalls(limit) {
    const c = await apts.col('calls');
    return c.find(Object.assign({ graded: true }, variantFilter('live')),
      { sort: { ts: -1 }, limit: Math.min(Number(limit) || 5000, 20000) }).toArray();
  }

  /**
   * Graded live calls produced by ONE forecaster version.  (OWNER_RULES 3.7 / 3.11, task AA §2)
   *
   * A calibration map is fitted on the raw probabilities of a particular model and only means
   * anything applied back to that model, so the refit needs the population grouped by the
   * FORECASTER's version — not by `calls.model_version`, which is `v1.0-trader` on every row
   * and is the trader's own string.
   *
   * Calls written from now on carry `engine_model_version` (src/trader/trader.js). Calls written
   * before that field existed carry null, so it is recovered by joining `calls.id` to
   * `forecasts.id` — `forecasts.engine_model_version` has been the engine's own string since the
   * collection existed. A call that matches neither is UNKNOWN and is dropped: an uncertain row
   * in a calibration population is a silent contaminant, and there is no safe default for it.
   */
  async gradedCallsForForecaster(version, limit) {
    if (typeof version !== 'string' || !version) return [];
    const c = await apts.col('calls');
    const rows = await c.aggregate([
      { $match: Object.assign({ graded: true }, variantFilter('live')) },
      { $sort: { ts: -1 } },
      { $limit: Math.min(Number(limit) || 5000, 20000) },
      { $lookup: { from: 'forecasts', localField: 'id', foreignField: 'id', as: '_f',
                   pipeline: [{ $project: { engine_model_version: 1 } }] } },
      { $addFields: { _fv: { $ifNull: ['$engine_model_version',
        { $arrayElemAt: ['$_f.engine_model_version', 0] }] } } },
      { $match: { _fv: version } },
      { $project: { _f: 0 } }
    ]).toArray();
    return rows;
  }

  // ---------------------------------------------------------------- orders / positions
  async saveOrder(order) {
    const c = await apts.col('orders');
    const doc = stamp(Object.assign({ order_id: order.order_id || crypto.randomUUID() }, order));
    await c.insertOne(doc);
    order.order_id = doc.order_id;
    return doc;
  }
  async updateOrderResult(order, result) {
    if (!order.order_id) return;
    const c = await apts.col('orders');
    await c.updateOne({ order_id: order.order_id }, { $set: { result } });
  }
  async recentOrders(limit, variant) {
    const c = await apts.col('orders');
    return c.find(variantFilter(variant), { sort: { ts: -1 }, limit: Math.min(Number(limit) || 50, 500) }).toArray();
  }
  async savePosition(pos) {
    const c = await apts.col('positions');
    await c.updateOne({ token: pos.token, entry_ts: pos.entry_ts }, { $set: stamp(pos) }, { upsert: true });
  }
  async openPositions(variant) {
    const c = await apts.col('positions');
    return c.find(Object.assign({ status: 'open' }, variantFilter(variant)), { limit: 50 }).toArray();
  }

  // ---------------------------------------------------------------- bankroll
  async saveBankroll(b) {
    const c = await apts.col('bankroll_snapshots');
    await c.insertOne(stamp(Object.assign({}, b, { ts: b.ts || nowS() })));
  }
  async latestBankroll(variant) {
    const c = await apts.col('bankroll_snapshots');
    const r = await c.find(variantFilter(variant), { sort: { ts: -1 }, limit: 1 }).toArray();
    if (!r.length) return null;
    const { _id, model_version, ...rest } = r[0];
    return rest;
  }

  /**
   * The unix second of this book's FIRST run — the oldest bankroll snapshot it ever wrote.
   * Used for `bankroll.started_ts` so the UI can say "since <date>" instead of a hardcoded one.
   */
  async firstRunTs(variant, fallbackTs) {
    const c = await apts.col('bankroll_snapshots');
    const r = await c.find(variantFilter(variant), { sort: { ts: 1 }, limit: 1 }).toArray();
    if (r.length && Number.isFinite(r[0].started_ts)) return r[0].started_ts;
    if (r.length && Number.isFinite(r[0].ts)) return r[0].ts;
    return fallbackTs;
  }

  /** Equity series for a book: [{ts, equity}] oldest first. */
  async equitySeries(variant, sinceTs, limit) {
    const c = await apts.col('bankroll_snapshots');
    const q = Object.assign({}, variantFilter(variant));
    if (Number.isFinite(sinceTs)) q.ts = { $gte: sinceTs };
    const rows = await c.find(q, { sort: { ts: -1 }, limit: Math.min(Number(limit) || 2000, 20000) }).toArray();
    return rows.reverse().map((r) => ({ ts: r.ts, equity: r.equity }));
  }

  // ---------------------------------------------------------------- calibration
  async saveCalibrationMap(map) {
    const c = await apts.col('calibration_maps');
    await c.insertOne(stamp(map));
    return map;
  }
  async latestCalibrationMap() {
    const c = await apts.col('calibration_maps');
    const r = await c.find({}, { sort: { fitted_at: -1 }, limit: 1 }).toArray();
    return r[0] || null;
  }

  // ---------------------------------------------------------------- proposals
  async saveProposal(p) {
    const c = await apts.col('proposals');
    await c.updateOne({ id: p.id }, { $set: stamp(p) }, { upsert: true });
    return p;
  }
  async getProposal(id) { return (await apts.col('proposals')).findOne({ id }); }
  async listProposals(limit) {
    const c = await apts.col('proposals');
    return c.find({}, { sort: { created_ts: -1 }, limit: Math.min(Number(limit) || 20, 200) }).toArray();
  }
}

/**
 * Documents written before variants existed carry no `variant` field; they are the live book.
 * `variant: null/undefined` means "live only", an explicit variant means exactly that book.
 */
function variantFilter(variant) {
  const v = variant || 'live';
  if (v === 'live') return { variant: { $in: ['live', null] } };
  if (v === '*') return {};
  return { variant: v };
}

const nowS = () => Date.now() / 1000;

module.exports = { Store };
