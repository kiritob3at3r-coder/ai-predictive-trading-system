/**
 * Seeded RNG. A forecast is reproducible from (token, block, model_version) alone.
 * Common random numbers: the attribution runs all use the SAME seed stream, so the
 * difference between two runs is evidence, not noise (ARCHITECTURE step 4).
 */

/** 128-bit seed from a string (cyrb128). */
export function seedFromString(str) {
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let i = 0; i < str.length; i++) {
    const k = str.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  return [(h1 ^ h2 ^ h3 ^ h4) >>> 0, (h2 ^ h1) >>> 0, (h3 ^ h1) >>> 0, (h4 ^ h1) >>> 0];
}

/** xoshiro128** — fast, well-distributed, fully deterministic. */
export class Rng {
  constructor(seed) {
    const s = typeof seed === 'string' ? seedFromString(seed) : seed.slice(0, 4);
    this.s = Uint32Array.from(s.map((x) => x >>> 0));
    if (this.s.every((x) => x === 0)) this.s[0] = 1;
    this._spare = null;
    for (let i = 0; i < 12; i++) this.next();
  }
  next() {
    const s = this.s;
    const rotl = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;
    const r = Math.imul(rotl(Math.imul(s[1], 5) >>> 0, 7), 9) >>> 0;
    const t = (s[1] << 9) >>> 0;
    s[2] ^= s[0]; s[3] ^= s[1]; s[1] ^= s[2]; s[0] ^= s[3]; s[2] ^= t;
    s[3] = rotl(s[3], 11);
    return r >>> 0;
  }
  /** uniform [0,1) */
  u() { return this.next() / 4294967296; }
  /** uniform [a,b) */
  range(a, b) { return a + (b - a) * this.u(); }
  int(n) { return Math.floor(this.u() * n); }
  /** standard normal (Box-Muller, cached spare) */
  norm() {
    if (this._spare !== null) { const v = this._spare; this._spare = null; return v; }
    let u = 0, v = 0, s = 0;
    do { u = this.u() * 2 - 1; v = this.u() * 2 - 1; s = u * u + v * v; } while (s === 0 || s >= 1);
    const f = Math.sqrt((-2 * Math.log(s)) / s);
    this._spare = v * f;
    return u * f;
  }
  /** lognormal with given median and sigma (in log space) */
  lognorm(median, sigma) { return median * Math.exp(sigma * this.norm()); }
  /** exponential with given mean */
  expo(mean) { return -mean * Math.log(1 - this.u()); }
  /** pick an index from unnormalised weights */
  pick(weights) {
    let total = 0; for (const w of weights) total += w;
    let x = this.u() * total;
    for (let i = 0; i < weights.length; i++) { x -= weights[i]; if (x <= 0) return i; }
    return weights.length - 1;
  }
  clone() { const r = Object.create(Rng.prototype); r.s = Uint32Array.from(this.s); r._spare = this._spare; return r; }
}

/** The canonical forecast seed. Reproducible from the three contract fields. */
export function forecastSeed(token, block, modelVersion, tag = '') {
  return `${token}|${block}|${modelVersion}|${tag}`;
}
