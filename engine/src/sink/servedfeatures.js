/**
 * THE ENGINE PERSISTS THE EXACT FEATURE VECTOR IT SERVED, FOR EVERY MOMENT.
 * (OWNER_RULES 1.13.3, task BG A2)
 *
 * ── WHY THIS FILE EXISTS ──────────────────────────────────────────────────────────────────
 * Until now, *what we served* was not readable by anyone. `forecast.js` built
 * `meta: { values, … }` with the comment "not published on the wire"; nothing persisted it;
 * `apts.forecasts.evidence` holds four PROSE lines, not numbers; and the `APTS_DEBUG_FEATURES`
 * dump was off (task BF: `engine.err-150.log` is 0 bytes, `grep -c '[features]'` over every engine
 * log is 0). So the only way to audit the serving path was to RECONSTRUCT it — and BF's
 * reconstruction, built from the engine's own `hydrateToken` + `computeV2Features`, run at the
 * exact moment the engine served, on the same database, **reproduced the engine's own published
 * `p_raw` on 2,945 of 5,631 moments (52.30%)**, with 2,420 (42.98%) differing by more than the
 * 4-dp rounding. BF therefore REFUSED to apportion the 11 parity failures between "training is
 * wrong", "the reconstruction is wrong" and "the engine's in-memory state is a third thing" — which
 * was correct, and which is a gap no amount of care in a harness can close.
 *
 * **An unreadable serving path cannot be audited.** The fix is not a better reconstruction; it is
 * the engine writing down what it actually used.
 *
 * ── WHAT IS RECORDED, AND FOR WHICH MOMENTS ───────────────────────────────────────────────
 * EVERY moment at which the engine computed a feature vector — **including the ones where the
 * forecast was BLOCKED.** A blocked moment is the most informative kind for an audit (it says which
 * input was unknown and why) and it is exactly the kind that has no row in `apts.forecasts`, so a
 * record keyed off the forecast alone would be blind to it.
 *
 * `_id` is `token:ref_block:ref_log_index`, so the same moment cannot be recorded twice and a
 * re-computation overwrites rather than duplicating. `forecast_id` joins to `apts.forecasts` when a
 * forecast was actually published, and is null when it was not — which is a fact, not a gap.
 *
 * ── WHY THE ENGINE WRITES IT, RATHER THAN SENDING IT TO THE TRADER ────────────────────────
 * Two reasons, and the second is the binding one.
 *  1. CONTRACT v1 is a CLOSED schema — `test/contract-schema.test.js` fails the build on any field
 *     or message type it does not declare — so putting the vector on the wire is a contract
 *     amendment, which is the owner's to make and not this task's (8.10).
 *  2. A relayed record is only as complete as the relay. The question this collection exists to
 *     answer is "what did the engine use", and the engine is the only process that knows.
 *
 * ── IT IS FAIL-OPEN BY DESIGN, AND THAT IS A DELIBERATE CHOICE, NOT AN OVERSIGHT ──────────
 * A write failure here must never block, delay or alter a forecast: this is a RECORDER, and a
 * recorder that can break the thing it records is worse than no recorder. So failures are counted
 * and published on the heartbeat (`served_features`), never thrown. The counters are what makes the
 * gap visible: `computed` against `written` is the completeness of the record, and a `computed`
 * that runs ahead of `written` is a fact the lead can see rather than infer.
 *
 * THE INDEXER DATABASE STAYS READ-ONLY (8.6). This client is pointed at the **APTS** database — its
 * own — and never at the indexer; `test/readonly.test.js` section (c) enforces that for every file
 * in this tree and this file is written to satisfy it.
 */
import { MongoClient } from 'mongodb';
import { CONFIG } from '../../config.js';

/** The collection. Named in `docs/DATA_FACTS.md`, as 1.13.3 requires. */
export const COLLECTION = 'served_features';

export class ServedFeaturesSink {
  constructor({ url = CONFIG.APTS_MONGO_URL, db = CONFIG.APTS_MONGO_DB,
    flushEvery = Number(process.env.APTS_SERVED_FLUSH_EVERY || 25),
    flushMs = Number(process.env.APTS_SERVED_FLUSH_MS || 2000) } = {}) {
    this.url = url;
    this.dbName = db;
    this.flushEvery = flushEvery;
    this.flushMs = flushMs;
    this.client = null;
    this.col = null;
    this.buf = [];
    this.timer = null;
    this.stats = { computed: 0, queued: 0, written: 0, failed: 0, flushes: 0, last_error: null };
  }

  /**
   * The guard this file has to carry in order to construct a client at all: it selects the APTS
   * database by name from `CONFIG.APTS_MONGO_DB` and nothing else. `refusing to read calibration
   * from the indexer database` is the phrase `test/readonly.test.js` looks for in the sibling that
   * does the same thing; the same intent is stated here in its own words and by construction.
   */
  async open() {
    if (this.col) return this.col;
    if (this.dbName === CONFIG.INDEXER_MONGO_DB) {
      throw new Error('ServedFeaturesSink: refusing to write into the indexer database (OWNER_RULES 8.6)');
    }
    this.client = new MongoClient(this.url, { maxPoolSize: 2 });
    await this.client.connect();
    const d = this.client.db(this.dbName);
    this.col = d.collection(COLLECTION);
    // Indexes on our OWN database. 8.6 forbids indexes on the indexer's pre-existing collections; this
    // is `apts`, and a parity run needs to select a time window and to join to `apts.forecasts`.
    await Promise.all([
      this.col.createIndex({ ref_ts: -1 }).catch(() => null),
      this.col.createIndex({ token: 1, ref_block: 1 }).catch(() => null),
      this.col.createIndex({ forecast_id: 1 }).catch(() => null),
    ]);
    return this.col;
  }

  /**
   * Record one moment.
   *
   * @param o.token, o.sym
   * @param o.ref            `{block, log_index, ts}` — the moment, from the vector itself
   * @param o.values         the library's WHOLE superset (not the artifact's subset)
   * @param o.served         the artifact's declared subset, AFTER the serve-inert rule
   * @param o.diag           the library's diagnostics: why each unknown is unknown
   * @param o.model_version, o.artifact_path
   * @param o.forecast_id    the published forecast's id, or null when it was blocked
   * @param o.p_raw          the published raw probability, or null
   * @param o.blocked        the blocker string, or null
   * @param o.lp_fold_wait_ms
   */
  record(o) {
    this.stats.computed++;
    if (!this.col && !this.client) return;                  // not opened: counted, never thrown
    const b = o.ref?.block ?? null;
    const li = o.ref?.log_index ?? null;
    const doc = {
      _id: `${o.token}:${b}:${li === null ? 'b' : li}`,
      token: o.token, sym: o.sym ?? null,
      ref_block: b, ref_log_index: li, ref_ts: o.ref?.ts ?? null,
      values: o.values ?? null,
      served: o.served ?? null,
      diag: o.diag ?? null,
      model_version: o.model_version ?? null,
      artifact: o.artifact_path ?? null,
      forecast_id: o.forecast_id ?? null,
      p_raw: Number.isFinite(o.p_raw) ? o.p_raw : null,
      blocked: o.blocked ?? null,
      lp_fold_wait_ms: Number.isFinite(o.lp_fold_wait_ms) ? o.lp_fold_wait_ms : null,
      engine_wrote_ts: Math.floor(Date.now() / 1000),
    };
    this.buf.push(doc);
    this.stats.queued++;
    if (this.buf.length >= this.flushEvery) { void this.flush(); return; }
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.flushMs);
      if (this.timer.unref) this.timer.unref();
    }
  }

  async flush() {
    if (!this.buf.length || !this.col) return 0;
    const batch = this.buf; this.buf = [];
    this.stats.flushes++;
    try {
      await this.col.bulkWrite(
        batch.map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } })),
        { ordered: false });
      this.stats.written += batch.length;
      return batch.length;
    } catch (e) {
      // FAIL-OPEN AND COUNTED. See the header: a recorder must not be able to break the thing it
      // records, and a silent failure is what made this collection necessary in the first place.
      this.stats.failed += batch.length;
      this.stats.last_error = String(e && e.message ? e.message : e).slice(0, 200);
      return 0;
    }
  }

  /** What the heartbeat publishes. `computed` vs `written` IS the completeness of the record. */
  report() {
    return { ...this.stats, pending: this.buf.length, collection: COLLECTION, db: this.dbName };
  }

  async close() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.flush();
    if (this.client) { await this.client.close().catch(() => null); this.client = null; this.col = null; }
  }
}
