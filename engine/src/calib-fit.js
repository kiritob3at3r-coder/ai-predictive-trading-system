/**
 * Calibration fitting, for the HELD-OUT test in tools/backtest.js only.
 *
 * This is not runtime code: the engine never fits its own map (ARCHITECTURE puts calibration in
 * task C2). It exists so the backtest can answer one question honestly — does calibrating the
 * engine's probability make it beat the naive baseline on data the map has never seen?
 *
 * Two map families, both fixed in advance, neither with a knob to tune:
 *   isotonic  — pool-adjacent-violators. Parameter-free, and it produces exactly the
 *               piecewise-linear {x, y} knot shape CONTRACT §2b defines.
 *   platt     — a 1-D logistic on logit(p). Two parameters, steadier at small n.
 */

/** Isotonic regression by PAV. Returns CONTRACT §2b knots {x, y}, non-decreasing. */
export function fitIsotonic(rows) {
  const pts = rows.map((r) => ({ p: r.p, y: r.y })).sort((a, b) => a.p - b.p);
  if (pts.length < 2) return null;
  // each block: {sumY, n, p0, p1}
  const blocks = pts.map((q) => ({ sumY: q.y, n: 1, p0: q.p, p1: q.p }));
  const stack = [];
  for (const b of blocks) {
    stack.push(b);
    while (stack.length > 1) {
      const top = stack[stack.length - 1];
      const prev = stack[stack.length - 2];
      if (prev.sumY / prev.n <= top.sumY / top.n) break;
      stack.pop(); stack.pop();
      stack.push({ sumY: prev.sumY + top.sumY, n: prev.n + top.n, p0: prev.p0, p1: top.p1 });
    }
  }
  const x = [], y = [];
  for (const b of stack) {
    const v = b.sumY / b.n;
    // one knot at each end of the block, so the map is flat across a pooled region
    if (x.length === 0 || b.p0 > x[x.length - 1]) { x.push(b.p0); y.push(v); }
    if (b.p1 > x[x.length - 1]) { x.push(b.p1); y.push(v); }
    else y[y.length - 1] = v;
  }
  if (x[0] > 0) { x.unshift(0); y.unshift(y[0]); }
  if (x[x.length - 1] < 1) { x.push(1); y.push(y[y.length - 1]); }
  return { x, y, family: 'isotonic', knots: x.length };
}

/** Platt scaling: y ~ sigmoid(a·logit(p) + b), fitted by Newton steps. Returns §2b knots. */
export function fitPlatt(rows, gridN = 41) {
  const eps = 1e-4;
  const z = rows.map((r) => Math.log(clamp(r.p, eps, 1 - eps) / (1 - clamp(r.p, eps, 1 - eps))));
  const y = rows.map((r) => r.y);
  if (z.length < 4) return null;
  let a = 1, b = 0;
  for (let it = 0; it < 80; it++) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (let i = 0; i < z.length; i++) {
      const s = 1 / (1 + Math.exp(-(a * z[i] + b)));
      const d = s - y[i];
      const w = s * (1 - s);
      g0 += d * z[i]; g1 += d;
      h00 += w * z[i] * z[i]; h01 += w * z[i]; h11 += w;
    }
    const det = h00 * h11 - h01 * h01;
    if (!(Math.abs(det) > 1e-12)) break;
    const da = (g0 * h11 - g1 * h01) / det;
    const db = (g1 * h00 - g0 * h01) / det;
    a -= da; b -= db;
    if (Math.abs(da) + Math.abs(db) < 1e-9) break;
  }
  const x = [], yy = [];
  for (let i = 0; i < gridN; i++) {
    const p = i / (gridN - 1);
    const zi = Math.log(clamp(p, eps, 1 - eps) / (1 - clamp(p, eps, 1 - eps)));
    x.push(+p.toFixed(4));
    yy.push(+(1 / (1 + Math.exp(-(a * zi + b)))).toFixed(6));
  }
  return { x, y: yy, family: 'platt', a, b, knots: x.length };
}

/** Apply CONTRACT §2b knots exactly the way src/calibration.js does. */
export function applyMap(map, p) {
  if (!map) return p;
  const { x, y } = map;
  if (p <= x[0]) return clamp(y[0], 0, 1);
  for (let i = 1; i < x.length; i++) {
    if (p <= x[i]) {
      const span = x[i] - x[i - 1];
      if (!(span > 0)) return clamp(y[i], 0, 1);
      return clamp(y[i - 1] + ((p - x[i - 1]) / span) * (y[i] - y[i - 1]), 0, 1);
    }
  }
  return clamp(y[y.length - 1], 0, 1);
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
