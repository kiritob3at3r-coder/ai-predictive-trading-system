/**
 * → JS number, without inventing a value.
 *
 * Documents from the indexer arrive Long-free: src/db/readonly.js normalises every BSON Long
 * at the boundary (number inside the safe range, BigInt outside it). Nothing here — and
 * nothing anywhere else in this tree — may read `.low` / `.high` off a database value.
 *
 * A BigInt is outside 2^53, so turning it into a number would round it. That is a silently
 * wrong number, so this returns null instead and the caller reports the field as unknown.
 * Use `toBig()` when the exact integer is what matters.
 */
export function toNum(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return (v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= -BigInt(Number.MAX_SAFE_INTEGER)) ? Number(v) : null;
  if (typeof v === 'string') { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return null;
}

/** The exact integer, as a BigInt. null when the value is not an integer. */
export function toBig(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return Number.isInteger(v) ? BigInt(v) : null;
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  return null;
}

/** raw integer string + decimals → float token amount. null when decimals are unknown. */
export function rawToFloat(raw, decimals) {
  if (raw === null || raw === undefined) return null;
  const d = toNum(decimals);
  if (d === null) return null;
  const s = String(raw);
  if (!/^-?\d+$/.test(s)) { const n = Number(s); return Number.isFinite(n) ? n / 10 ** d : null; }
  const neg = s.startsWith('-');
  const digits = neg ? s.slice(1) : s;
  const pad = digits.padStart(d + 1, '0');
  const whole = pad.slice(0, pad.length - d) || '0';
  const frac = d > 0 ? pad.slice(pad.length - d) : '';
  const n = Number(`${whole}.${frac || '0'}`);
  return neg ? -n : n;
}

export const median = (a) => {
  const x = a.filter((v) => Number.isFinite(v)).sort((p, q) => p - q);
  if (!x.length) return null;
  const m = x.length >> 1;
  return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2;
};

export const quantile = (a, p) => {
  const x = a.filter((v) => Number.isFinite(v)).sort((q, r) => q - r);
  if (!x.length) return null;
  const i = Math.min(x.length - 1, Math.max(0, Math.round(p * (x.length - 1))));
  return x[i];
};

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const round = (v, d = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(d)));
