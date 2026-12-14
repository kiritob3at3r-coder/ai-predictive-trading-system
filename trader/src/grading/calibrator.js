'use strict';
/**
 * Hourly calibration refit: graded calls -> isotonic map -> `calibration_maps` -> engine socket
 * as a CONTRACT v1.1 §2b `calibration` message.
 */
const { fit } = require('./calibration');
const { config } = require('../config');

class Calibrator {
  constructor(opts) {
    this.store = opts.store;
    this.engine = opts.engine;          // EngineClient, for the `calibration` message
    this.trader = opts.trader || null;  // live book, told the CALIBRATION half only (task O)
    this.minSamples = require('../config').config.calibration.minSamples;
    this.timer = null;
    this.last = null;
    this.stats = { refits: 0, skipped: 0, last_reason: null, last_fitted_at: null,
      last_n: null, last_applied: null, sent_to_engine: 0,
      // task AA §2 — which FORECASTER the live map is fitted on and stamped with
      forecaster_version: null, last_stamped_version: null };
  }

  /**
   * THE MODEL THE MAP IS FOR.  (OWNER_RULES 3.7, task AA §2)
   *
   * Read from the engine's own forecast messages, never from `config.modelVersion` — that is the
   * TRADER's version string (`v1.0-trader`), and stamping it on a map fitted from the
   * FORECASTER's raw probabilities is precisely the fault 3.7 names. **Null until a forecast has
   * arrived**, and null means no refit: a map that cannot say which model it belongs to is the
   * one case the engine's lock refuses outright, so sending one would be sending a known dud.
   */
  forecasterVersion() {
    const v = this.trader && this.trader.engineModelVersion;
    return typeof v === 'string' && v ? v : null;
  }

  async start() {
    this.last = await this.store.latestCalibrationMap();
    // Report the CALIBRATION half to the trader. A qualifying map from an earlier run satisfies
    // calibration — it does NOT license trading on its own (task O): without APTS_TRADING_ENABLED
    // the book stays in observe-only. This line is where the incident happened, and it is exactly
    // the line that must no longer be able to grant permission by itself.
    this._reportCalibration(this.last, 'stored calibration map found at start-up');
    await this.refit().catch(() => {});
    this.timer = setInterval(() => this.refit().catch(() => {}), config.calibration.refitMs);
    if (this.timer.unref) this.timer.unref();
    return this;
  }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  async refit() {
    // ONE MODEL'S CALLS, STAMPED WITH THAT MODEL. The population used to be `gradedCalls()` —
    // every graded live call regardless of which forecaster produced it — and the map was
    // stamped `v1.0-trader`. VERIFIED on the live database, last 5,000 graded live calls:
    // 4,059 from forecaster `v2` and 504 from the retired `v1.3` (the same 504 task X found in
    // the accuracy headline). Fitting one isotonic map across two models and labelling it with
    // a third string is three mistakes in one artifact.
    //
    // WHEN THE FORECASTER IS NOT KNOWN YET — at a cold start, before the first forecast has
    // arrived — the map is still fitted on every graded live call and still answers the TRADER's
    // modelling question (OWNER_RULES 1.2: "is the model calibrated?"), but it is **not sent to
    // the engine**, because there is no honest version to stamp on it. An unstamped map is
    // exactly what the engine's lock refuses, so sending one would be sending a known dud; and
    // stamping it with `config.modelVersion` is the original fault. It is stored with
    // `forecaster_version: null`, which says what it is.
    const fv = this.forecasterVersion();
    this.stats.forecaster_version = fv;
    const graded = fv
      ? await this.store.gradedCallsForForecaster(fv, config.calibration.window)
      : await this.store.gradedCalls(config.calibration.window);
    const samples = graded
      .filter((c) => !c.excluded_from_accuracy && (c.hit === 0 || c.hit === 1))
      .map((c) => ({ x: Number.isFinite(c.p_raw) ? c.p_raw : c.said, y: c.hit }))
      .filter((s) => Number.isFinite(s.x));

    const m = fit(samples);
    if (!m.fitted) {
      this.stats.skipped++;
      this.stats.last_reason = m.reason;
      return m;
    }
    // The stamp travels WITH the map, in the stored document and on the wire, so nothing
    // downstream has to infer it.
    m.forecaster_version = fv;
    await this.store.saveCalibrationMap(m);
    this.last = m;
    this.stats.refits++;
    this.stats.last_reason = m.reason;
    this.stats.last_fitted_at = m.fitted_at;
    this.stats.last_n = m.n;
    this.stats.last_applied = m.applied;

    // Trader -> engine, CONTRACT v1.1 §2b. `map` is two parallel arrays, never [x,y] pairs.
    // Maps with n < 500 are sent too: §2b stores them and falls back to identity.
    // `version` is the FORECASTER's, because that is the model the map was fitted on and the
    // only model it may be applied to. The engine locks on exactly this field
    // (engine/src/calibration.js) and stores-but-does-not-apply anything else.
    if (fv && this.engine && this.engine.send({
      type: 'calibration',
      version: fv,
      fitted_at: m.fitted_at,
      n: m.n,
      map: m.map
    })) this.stats.sent_to_engine++;
    this.stats.last_stamped_version = fv;
    if (!fv) this.stats.last_reason = `${m.reason} — NOT sent to the engine: the forecaster version is not known yet, `
      + 'and a calibration map with no honest version stamp is refused by the engine (OWNER_RULES 3.7)';

    this._reportCalibration(m, 'calibration map refitted');
    return m;
  }

  /**
   * Answer the MODELLING question — is the map fitted on >= minSamples graded forecasts for the
   * current model_version? — and hand the answer to the trader.
   *
   * This is deliberately NOT a decision about whether the system may trade. It used to be: this
   * method was called `_maybeEnableTrading` and called `trader.enableTrading()`, so the moment
   * v2's 90,043-row map loaded after a restart the trader armed itself. The permission half now
   * lives entirely in `APTS_TRADING_ENABLED` (src/config.js), which nothing here can reach; the
   * most this method can do is satisfy one of the two conditions.
   *
   * The status is reported whether or not it qualifies, so /api/state.mode_info can say *why*
   * calibration is short rather than merely that it is.
   */
  _reportCalibration(m, why) {
    if (!this.trader || typeof this.trader.setCalibration !== 'function') return false;
    const n = m && Number.isFinite(Number(m.n)) ? Number(m.n) : null;
    const fitted = Boolean(m && m.fitted);
    // The trader's own stamp stays the thing compared here: this method answers the TRADER's
    // modelling question (OWNER_RULES 1.2/1.3) and `mode_info.conditions.calibration` is read
    // against `config.modelVersion`. The FORECASTER's stamp is a different field and is reported
    // separately in calibrator.stats — the two were being conflated and that is the whole bug.
    const versionOk = !m || !m.model_version || m.model_version === config.modelVersion;
    const satisfied = fitted && versionOk && n !== null && n >= this.minSamples;
    let detail;
    if (!fitted) detail = `${why}: no calibration map has been fitted for ${config.modelVersion} yet`;
    else if (!versionOk) detail = `${why}: the map was fitted for ${m.model_version}, not ${config.modelVersion}`;
    else if (!satisfied) detail = `${why}: n=${n} < ${this.minSamples} required for ${config.modelVersion}`;
    else detail = `${why}: n=${n} >= ${this.minSamples} for ${config.modelVersion}`;
    return this.trader.setCalibration({ satisfied, n, minSamples: this.minSamples, modelVersion: config.modelVersion, detail });
  }
}

module.exports = { Calibrator };
