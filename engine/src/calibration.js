/**
 * Calibration map — CONTRACT v1.1 §2b.
 *
 * The trader fits the map from graded outcomes and sends it to the engine on the same internal
 * WebSocket. The engine stores it, applies it to each CUMULATIVE probability at ARCHITECTURE
 * step 4, and takes consecutive differences to get `points` — so `points` are never calibrated
 * directly and `naive + sum(points) == p_target` still holds by construction.
 *
 * The engine holds no database connection for this: the map arrives over the wire.
 *
 * THE MAP IS VERSION-LOCKED.  (OWNER_RULES 3.7, task AA §2)
 *
 * A calibration map is a statement about ONE model's output distribution: it is fitted on the
 * raw probabilities a particular forecaster produced, against the outcomes those particular
 * probabilities were graded on. Applied to a different model's output it is not a weaker
 * correction, it is a wrong one — and it is silent, because the arithmetic works either way.
 *
 * VERIFIED before this lock existed: the live map was stamped **`v1.0-trader`**, which is the
 * TRADER's version string, while the forecaster producing the numbers it was being applied to
 * is **`v2`**. A map fitted against one component's label was being applied to another
 * component's output and nothing objected.
 *
 * So: a map whose `version` is not this engine's own `MODEL_VERSION` is **stored and NOT
 * applied**, and `describe()` says what is actually in force. An ABSENT version is not a free
 * pass either — it is unknown, and unknown is refused, because "it did not say" is the one
 * case that used to inherit the right answer by default. test/calibration.test.js feeds a map
 * stamped for another version, asserts `apply()` is still the identity, and asserts that the
 * test FAILS when the check is removed (REPORTING_RULES 7).
 */

export const MIN_N_TO_APPLY = 500;

export class Calibration {
  constructor() {
    this.byVersion = new Map();   // version -> stored map (the last one per version)
    this.active = null;           // the map actually being applied, or null for identity
    this.source = 'identity';
    this.rejected = null;         // why the most recent map is stored but not applied
  }

  /**
   * Accept a `calibration` message. Returns {accepted, applied, reason} — never throws on a
   * malformed message, because a bad map must not take the engine down.
   *
   * @param {object} msg            the CONTRACT §2b `calibration` message
   * @param {string} forecasterVersion  THIS engine's model version. The map must name it.
   */
  accept(msg, forecasterVersion) {
    const bad = (reason) => ({ accepted: false, applied: false, reason });
    if (!msg || msg.type !== 'calibration') return bad('not a calibration message');
    const m = msg.map;
    if (!m || !Array.isArray(m.x) || !Array.isArray(m.y)) return bad('map.x / map.y missing');
    if (m.x.length !== m.y.length) return bad(`map.x (${m.x.length}) and map.y (${m.y.length}) are different lengths`);
    if (m.x.length < 2) return bad('a map needs at least two knots');
    if (!m.x.every((v) => typeof v === 'number' && Number.isFinite(v))) return bad('map.x contains a non-number');
    if (!m.y.every((v) => typeof v === 'number' && Number.isFinite(v))) return bad('map.y contains a non-number');
    for (let i = 1; i < m.x.length; i++) if (m.x[i] < m.x[i - 1]) return bad('map.x is not non-decreasing');

    // The version is READ from the message and never defaulted to this engine's own. A map that
    // does not say which model it was fitted for is `unknown`, and `unknown` is not `v2`.
    const version = typeof msg.version === 'string' && msg.version ? msg.version : 'unknown';
    const n = typeof msg.n === 'number' && Number.isFinite(msg.n) ? msg.n : 0;
    const stored = { version, n, fitted_at: msg.fitted_at ?? null, x: m.x.slice(), y: m.y.slice() };
    this.byVersion.set(version, stored);          // keep the last map per version

    // THE LOCK (OWNER_RULES 3.7). Stored so it can be inspected, never applied.
    if (!forecasterVersion || version !== forecasterVersion) {
      this.rejected = `map for ${version} stored but NOT APPLIED: this forecaster is `
        + `${forecasterVersion || 'unknown'} and a calibration map only applies to the model it was fitted on`;
      return { accepted: true, applied: false, version, reason: this.rejected };
    }

    if (n < MIN_N_TO_APPLY) {
      this.rejected = `map for ${version} stored but not applied: n=${n} < ${MIN_N_TO_APPLY}`;
      return { accepted: true, applied: false, version, reason: this.rejected };
    }
    this.active = stored;
    this.source = `${version} (n=${n}${stored.fitted_at ? `, fitted ${stored.fitted_at}` : ''})`;
    this.rejected = null;
    return { accepted: true, applied: true, version, reason: `map for ${version} applied (n=${n}, ${m.x.length} knots)` };
  }

  /** Piecewise-linear, clamped to the end knots outside the grid, result clamped to [0,1]. */
  apply(p) {
    const m = this.active;
    if (!m) return p;                                  // identity
    const { x, y } = m;
    if (p <= x[0]) return clamp01(y[0]);
    for (let i = 1; i < x.length; i++) {
      if (p <= x[i]) {
        const span = x[i] - x[i - 1];
        if (!(span > 0)) return clamp01(y[i]);
        return clamp01(y[i - 1] + ((p - x[i - 1]) / span) * (y[i] - y[i - 1]));
      }
    }
    return clamp01(y[y.length - 1]);
  }

  /** What the forecast was actually calibrated with. `identity` means no map is in force. */
  describe() { return this.source; }

  /** The version stamp of the map actually being applied, or null when none is. */
  get activeVersion() { return this.active ? this.active.version : null; }

  // kept so callers do not have to care whether a map source needs closing
  async refresh() { return this; }
  async close() {}
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
