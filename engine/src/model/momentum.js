/**
 * The MOMENTUM-ONLY model — OWNER_RULES 3.4, task P §2.
 *
 * `naive` used to be two things wearing one name: the starting term of the equation, and the
 * signal the shadow book ranked on. Under v2 it is a CONSTANT (the calibrated baseline,
 * 0.2507), which is correct as a base rate and useless as a ranking: every candidate ties, so
 * "the shadow book's own top-ranked candidate" was whichever one the Map yielded first.
 *
 * So the two things are now two numbers:
 *   `naive`       — the BASE RATE, unchanged, still the equation's first term, still exactly
 *                   `base + Σpoints == p_target`. Labelled "Base rate" in the page.
 *   `p_momentum`  — THIS model: v2 fitted on the momentum feature alone, same dataset, same
 *                   standardisation, same logistic, same out-of-fold isotonic calibrator.
 *                   Labelled "Momentum trader". It is what the shadow book ranks on and it is
 *                   NOT part of the equation and NOT part of the invariant.
 *
 * Measured strictly out of fold on the same 90,043 rows the v2 audit used (5 chronological
 * expanding-window folds): AUC 0.6034, Brier 0.215626 against a base-rate Brier of 0.218557.
 * It is a weak model. It is supposed to be — it is the straw man the live book is raced
 * against — and it is a real one, which a constant was not.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MOMENTUM_PATH = process.env.APTS_MOMENTUM_MODEL
  || path.join(HERE, '..', '..', 'model', 'momentum-v1.json');

export class MomentumModel {
  constructor(a) { this.a = a; }

  /** Absent artifact → an UNAVAILABLE model that answers null, never a made-up number. */
  static load(file = MOMENTUM_PATH) {
    if (!fs.existsSync(file)) return new MomentumModel(null);
    return new MomentumModel(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  get available() { return Boolean(this.a); }
  get version() { return this.a ? this.a.model_version : null; }

  /**
   * The calibrated probability for one token from its momentum alone.
   * Returns null when the artifact is missing OR when this token's momentum could not be
   * measured — an unmeasured feature is unknown (REPORTING_RULES 6), and the shadow book
   * simply has no ranking for that candidate rather than a median standing in for one.
   */
  p(momentumLn) {
    if (!this.a) return null;
    if (momentumLn === null || momentumLn === undefined || !Number.isFinite(momentumLn)) return null;
    const f = this.a.feature;
    const z = (momentumLn - f.mu) / (f.sd || 1);
    return this.calibrate(1 / (1 + Math.exp(-(this.a.intercept + f.w * z))));
  }

  /** Isotonic knots, LINEAR interpolation — the same reader v2 ships. */
  calibrate(p) {
    const { bx, by } = this.a.calibrator;
    if (!bx.length) return p;
    if (p <= bx[0]) return by[0];
    for (let i = 1; i < bx.length; i++) {
      if (p <= bx[i]) { const span = bx[i] - bx[i - 1];
        return span > 0 ? by[i - 1] + ((p - bx[i - 1]) / span) * (by[i] - by[i - 1]) : by[i]; }
    }
    return by[by.length - 1];
  }
}
