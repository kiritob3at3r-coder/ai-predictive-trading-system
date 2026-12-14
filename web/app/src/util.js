// Formatting helpers. Same output shapes as the approved design.
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const has = (v) => v !== undefined && v !== null && !(typeof v === 'number' && !isFinite(v));

// Market caps print as $16.2K, exactly as in the design. Input is USD.
export const k$ = (usd) => {
  if (!has(usd)) return '—';
  const x = Number(usd);
  if (Math.abs(x) >= 1e6) return '$' + (x / 1e6).toFixed(2) + 'M';
  return '$' + (x / 1000).toFixed(1) + 'K';
};
export const pct = (x) => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(1) + '%';
export const usd = (x) => (x >= 0 ? '+$' : '−$') + Math.abs(x).toFixed(2);
export const money = (x) => '$' + Number(x).toFixed(2);
export const num = (n) => Number(n).toLocaleString('en-US');
export const pc0 = (p) => Math.round(p * 100) + '%';

const p2 = (n) => String(n).padStart(2, '0');
export const clockStr = (ts) => {
  if (!has(ts)) return '';
  const d = new Date(ts * 1000);
  return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
};
// "Sep 19", from a unix second. The design's bankroll heading reads
// "since <this>"; the date is derived from bankroll.started_ts, never hardcoded.
export const dateStr = (ts) => (!has(ts) ? null
  : new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
export const mmss = (t) => { t = Math.max(0, Math.floor(t)); return Math.floor(t / 60) + ':' + p2(t % 60); };
export const ageStr = (s) => { s = Math.max(0, Math.floor(s)); return Math.floor(s / 60) + 'm ' + p2(s % 60) + 's'; };

// dev_share may arrive as a fraction or as a percentage; both read as a percent.
export const asPct = (v) => (!has(v) ? null : (Math.abs(v) <= 1 ? v * 100 : v));

export const alpha = (c, a) => {
  if (c && c.startsWith('#')) {
    const n = parseInt(c.slice(1), 16);
    return 'rgba(' + (n >> 16 & 255) + ',' + (n >> 8 & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  return c;
};
