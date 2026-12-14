// One small shoal per watchlist row: 40 of the token's PAST TOKENS LIKE THIS ONE
// (OWNER_RULES 4.1). Same rules as the hero, at 1/10 the size: paths start at the current
// price at t = 0, end where they touched a line, and span 0-300 s against the same axis.
import { CONFIG } from '../config.js';
import { S, mcapOf, refMcap, statusOf, nowTs, withheldReason } from '../store.js';
import { clamp, has, alpha } from '../util.js';
import { $, COL } from '../ui/common.js';
import { fit, RM } from './shoal.js';
import { toPolylines } from './paths.js';
import { timeXOf, priceYOf, priceDomain, extentOfLines } from './axes.js';

function miniOf(t) {
  if (!t.fc || !t.fc.paths) return null;
  // OWNER_RULES 3.1 — same rule as the hero Shoal: a row outside the training range shows no
  // probability, and the fan's outcome mix IS the probability (CONTRACT §2, within 0.02).
  if (withheldReason(t)) return null;   // task Y: no paths where there is no published probability
  const key = (t.fc.id || '') + ':' + (t.fc.ts || 0);
  if (t.miniKey !== key) {
    const lines = toPolylines(t.fc.paths, CONFIG.MINI_PATHS);
    t.mini = { lines, extent: extentOfLines(lines) };
    t.miniKey = key;
  }
  return t.mini;
}

export function drawMinis(now) {
  const cv = $('minis'); if (!cv || !cv.offsetParent) return;
  const [x, W, H] = fit(cv);
  x.clearRect(0, 0, W, H);
  const box = cv.getBoundingClientRect(), tNow = nowTs();
  document.querySelectorAll('#wlRows .fanslot').forEach((el) => {
    const t = S.byAddr.get(el.dataset.token); if (!t) return;
    const r = el.getBoundingClientRect(), ox = r.left - box.left, oy = r.top - box.top, w = r.width, h = r.height;
    if (oy > H || oy + h < 0) return;
    // RULE 1: the band and the paths are both measured from the CURRENT price, so a path's
    // first point is the row's current market cap exactly. Same choice as the hero.
    const m = mcapOf(t), ref = has(m) && m > 0 ? m : refMcap(t);
    if (!has(ref) || !has(m) || !ref) return;
    const xn = ox + w * 0.3, xe = ox + w;
    // TASK Z — the same two axes as the hero, from the same module, so a row and the hero can
    // never disagree about where a second or a price goes. Past side linear (60 s here),
    // future side log-like, price logarithmic over a range that covers what is drawn.
    const tx = timeXOf({ L: ox, xNow: xn, xEnd: xe, pastS: 60 });
    const mini = miniOf(t);
    const hist = t.priceHist.filter((q) => q.t >= tNow - 60);
    const seen = [1, m / ref];
    for (const q of hist) seen.push(q.m / ref);
    if (mini && mini.extent) seen.push(...mini.extent);
    const dom = priceDomain(seen);
    const ty = priceYOf(dom, oy + 3, oy + h - 3);
    x.save(); x.beginPath(); x.rect(ox, oy, w, h); x.clip();
    x.strokeStyle = alpha(COL.up, 0.35); x.setLineDash([2, 3]);
    x.beginPath(); x.moveTo(xn, ty(1.5)); x.lineTo(xe, ty(1.5)); x.stroke();
    x.strokeStyle = alpha(COL.down, 0.35);
    x.beginPath(); x.moveTo(xn, ty(0.5)); x.lineTo(xe, ty(0.5)); x.stroke();
    x.setLineDash([]);
    if (COL.dark) x.globalCompositeOperation = 'lighter';
    const colOf = (o) => (o === 'T' ? COL.up : o === 'S' ? COL.down : COL.wait);
    if (mini) {
      // RULE 3: from t = 0 at `xn`, no forecast-age offset. RULE 4: straight segments only.
      x.lineWidth = 1;
      for (const pa of mini.lines) {
        x.strokeStyle = alpha(colOf(pa.out), COL.dark ? 0.16 : 0.2);
        x.beginPath();
        pa.pts.forEach((q, i) => (i ? x.lineTo(tx(q[0]), ty(q[1])) : x.moveTo(tx(q[0]), ty(q[1]))));
        x.stroke();
      }
      const st = statusOf(t);
      if (!RM && st !== 'closed' && st !== 'dropped' && mini.lines.length) {
        t.mfish = t.mfish || Array.from({ length: 7 }, () => ({ pi: Math.floor(Math.random() * mini.lines.length), s: Math.random() }));
        for (const f of t.mfish) {
          f.s += 0.004;
          if (f.s > 1) { f.s = 0; f.pi = Math.floor(Math.random() * mini.lines.length); }
          const pa = mini.lines[f.pi % mini.lines.length];
          // PATH TIME, not point index — real paths carry between 2 and 48 points.
          const tEnd = pa.pts[pa.pts.length - 1][0] || 1, tt = f.s * tEnd;
          let i = 0;
          while (i + 1 < pa.pts.length - 1 && pa.pts[i + 1][0] < tt) i++;
          const a = pa.pts[i], b = pa.pts[Math.min(pa.pts.length - 1, i + 1)];
          const fr = b[0] > a[0] ? clamp((tt - a[0]) / (b[0] - a[0]), 0, 1) : 0;
          x.fillStyle = colOf(pa.out);
          x.beginPath(); x.arc(tx(a[0] + (b[0] - a[0]) * fr), ty(a[1] + (b[1] - a[1]) * fr), 1.5, 0, 7); x.fill();
        }
      }
    }
    x.globalCompositeOperation = 'source-over';
    const pts = hist;
    if (pts.length > 1) {
      x.strokeStyle = COL.ink; x.lineWidth = 1.6;
      x.beginPath();
      let started = false;
      for (const q of pts) {
        const X = tx(q.t - tNow), Y = ty(q.m / ref);
        if (!Number.isFinite(Y)) { started = false; continue; }
        started ? x.lineTo(X, Y) : x.moveTo(X, Y); started = true;
      }
      if (!started) x.moveTo(xn, ty(m / ref));
      x.lineTo(xn, ty(m / ref)); x.stroke();
    }
    x.fillStyle = COL.model; x.beginPath(); x.arc(xn, ty(m / ref), 2.6, 0, 7); x.fill();
    for (const d of t.drops) {
      const age = tNow - d.ts;
      if (age > 1.4 || age < 0) continue;
      const k = clamp(age / 1.4, 0, 1);
      x.strokeStyle = alpha(d.buy ? COL.up : COL.down, 1 - k); x.lineWidth = 1;
      x.beginPath(); x.arc(tx(d.ts - tNow), ty((has(d.m) ? d.m : m) / ref), 2 + k * 8, 0, 7); x.stroke();
    }
    x.restore();
  });
}
