// Turn a contract `forecast.paths` block into drawable point arrays.
//
// TASK P. A path is now one REAL past token's 300 s price path, and it carries its OWN trade
// times in `paths.t_s[i]` — one array of seconds per path, the same length as `paths.mult[i]`.
// The shared `dt_s` grid is the AXIS, not the sample times: real trades do not arrive every
// 15 seconds, and sampling them onto a fixed grid is exactly the invented curvature
// OWNER_RULES 4.2.4 forbids. `dt_s` is still the fallback for a payload without `t_s`, so an
// older engine keeps drawing rather than going blank.
//
// Rows may be shorter than each other: a path that touched ±50% ENDS there (OWNER_RULES
// 4.2.2), with its last point exactly on the line. `ends_on` says which line, so the drawing
// can put the end dot on it without re-deriving the rule.
export function toPolylines(paths, sample) {
  if (!paths || !Array.isArray(paths.mult)) return [];
  const dt = Array.isArray(paths.dt_s) ? paths.dt_s : null;
  const ts = Array.isArray(paths.t_s) && paths.t_s.length === paths.mult.length ? paths.t_s : null;
  if (!ts && !dt) return [];
  const out = paths.outcome || '', rows = paths.mult;
  const n = rows.length;
  // an even spread across the set, so a subsample keeps the set's outcome mix
  const take = sample && sample < n
    ? Array.from({ length: sample }, (_, i) => Math.floor(i * n / sample))
    : Array.from({ length: n }, (_, i) => i);
  const lines = [];
  for (const i of take) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length < 2) continue;
    const time = ts ? ts[i] : dt;
    if (!Array.isArray(time)) continue;
    const pts = [];
    for (let s = 0; s < row.length && s < time.length; s++) pts.push([time[s], row[s]]);
    if (pts.length < 2) continue;
    const end = pts[pts.length - 1][1];
    lines.push({ out: out[i] || 'O', pts, ends_on: end >= 1.5 ? 1.5 : end <= 0.5 ? 0.5 : null });
  }
  return lines;
}
export const pathCount = (paths) => (paths && Array.isArray(paths.mult) ? paths.mult.length : 0);
