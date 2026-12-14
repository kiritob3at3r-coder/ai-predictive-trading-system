'use strict';
/**
 * Calibration map (task C2.2).
 *
 * Isotonic regression (pool-adjacent-violators) over the last 5,000 graded forecasts, refit
 * hourly, stored in `calibration_maps`, and pushed to the engine as a CONTRACT v1.1 §2b
 * `calibration` message.
 *
 * Below `minSamples` (500) the map is fitted, stored and sent — §2b says a map with n < 500 is
 * "accepted and stored but not applied" and the engine falls back to identity — but it is marked
 * `applied: false` and this trader never applies it to anything itself. At or above 500 it is
 * marked `applied: true`. The sample count is always reported honestly as `n`.
 */
const { config } = require('../config');

/** Pool-adjacent-violators. xs must be sorted ascending; ys are 0/1 outcomes. */
function pava(xs, ys, weights) {
  const n = xs.length;
  const blocks = [];
  for (let i = 0; i < n; i++) blocks.push({ x0: xs[i], x1: xs[i], sum: ys[i] * (weights ? weights[i] : 1), w: weights ? weights[i] : 1 });
  let i = 0;
  while (i < blocks.length - 1) {
    const a = blocks[i], b = blocks[i + 1];
    if (a.sum / a.w <= b.sum / b.w + 1e-12) { i++; continue; }
    blocks.splice(i, 2, { x0: a.x0, x1: b.x1, sum: a.sum + b.sum, w: a.w + b.w });
    if (i > 0) i--;
  }
  return blocks.map((b) => ({ x0: b.x0, x1: b.x1, y: b.sum / b.w, w: b.w }));
}

/**
 * @param samples [{ x: raw probability, y: 0|1 }]
 * @returns { points: [[x,y],…], map: {x:[…],y:[…]}, n, fitted_at, applied } — `fitted:false` only when there is no data at all
 */
function fit(samples, opts = {}) {
  const minSamples = opts.minSamples || config.calibration.minSamples;
  const window = opts.window || config.calibration.window;

  const clean = (samples || [])
    .filter((s) => Number.isFinite(s.x) && (s.y === 0 || s.y === 1))
    .slice(0, window)
    .sort((a, b) => a.x - b.x);

  if (clean.length === 0) {
    return { fitted: false, reason: 'no graded samples yet', n: 0 };
  }
  // n < minSamples still produces a map: CONTRACT v1.1 §2b stores it and falls back to identity.
  const applied = clean.length >= minSamples;

  const xs = clean.map((s) => s.x);
  const ys = clean.map((s) => s.y);
  const blocks = pava(xs, ys);

  // knots: the ends of each pooled block, deduped, clamped to (0,1), strictly monotone in x
  const pts = [];
  for (const b of blocks) {
    push(pts, [round(b.x0, 6), round(clamp(b.y), 6)]);
    if (b.x1 !== b.x0) push(pts, [round(b.x1, 6), round(clamp(b.y), 6)]);
  }
  if (pts.length && pts[0][0] > 0) pts.unshift([0, pts[0][1]]);
  if (pts.length && pts[pts.length - 1][0] < 1) pts.push([1, pts[pts.length - 1][1]]);

  return {
    fitted: true,
    applied,
    below_min_samples: !applied,
    reason: applied ? 'fitted' : `fitted on ${clean.length} samples — below ${minSamples}, stored but not applied`,
    method: 'isotonic_pava',
    points: pts,
    map: toContractMap(pts),
    n: clean.length,
    window,
    min_samples: minSamples,
    x_min: round(xs[0], 6),
    x_max: round(xs[xs.length - 1], 6),
    base_rate: round(ys.reduce((a, b) => a + b, 0) / ys.length, 6),
    fitted_at: Date.now() / 1000
  };
}

/**
 * CONTRACT v1.1 §2b wire form: two parallel arrays, not [x,y] pairs.
 * `x` is a non-decreasing grid of raw probabilities, `y` the calibrated value at each knot.
 */
function toContractMap(points) {
  return { x: points.map((p) => p[0]), y: points.map((p) => p[1]) };
}

/** Apply a stored map by linear interpolation between knots, clamped outside the grid. */
function apply(map, x) {
  if (!map || !Number.isFinite(x)) return x;
  // accept either the internal pair form or the contract's parallel arrays
  const p = map.points || (map.map && map.map.x ? map.map.x.map((v, i) => [v, map.map.y[i]]) : null);
  if (!p || p.length < 2) return x;
  if (x <= p[0][0]) return p[0][1];
  if (x >= p[p.length - 1][0]) return p[p.length - 1][1];
  for (let i = 1; i < p.length; i++) {
    if (x <= p[i][0]) {
      const [x0, y0] = p[i - 1], [x1, y1] = p[i];
      if (x1 === x0) return y1;
      return y0 + (y1 - y0) * ((x - x0) / (x1 - x0));
    }
  }
  return x;
}

function push(arr, pt) {
  const last = arr[arr.length - 1];
  if (last && last[0] === pt[0]) { last[1] = pt[1]; return; }
  arr.push(pt);
}
const clamp = (y) => Math.max(0, Math.min(1, y));
const round = (x, d) => Math.round(x * Math.pow(10, d)) / Math.pow(10, d);

module.exports = { fit, apply, pava, toContractMap };
