// The three line charts.
import { S, focusTok, nowTs, withheldReason, withheldLabel } from '../store.js';
import { has, alpha } from '../util.js';
import { CONFIG } from '../config.js';
import { $, COL } from '../ui/common.js';
import { fit } from './shoal.js';

function emptyChart(id, text) {
  const cv = $(id); if (!cv || !cv.offsetParent) return true;
  const [x, W, H] = fit(cv);
  x.clearRect(0, 0, W, H);
  x.fillStyle = COL.ink3; x.font = '13px "Instrument Sans", sans-serif';
  x.textAlign = 'center'; x.textBaseline = 'middle';
  // wrap, so a full honest sentence fits instead of being clipped
  const words = String(text).split(' '), lines = []; let line = '';
  const max = W - 48;
  for (const w of words) {
    const next = line ? line + ' ' + w : w;
    if (x.measureText(next).width > max && line) { lines.push(line); line = w; } else line = next;
  }
  if (line) lines.push(line);
  lines.forEach((l, i) => x.fillText(l, W / 2, H / 2 + (i - (lines.length - 1) / 2) * 18));
  return true;
}

// Put several [{ts, equity}] books on one x-axis. Books start at different moments,
// so the axis starts where the last of them starts; every point drawn is a real
// snapshot carried forward, never an interpolated or invented value.
function align(books, maxPoints = 400) {
  const live = books.filter((b) => b.series && b.series.length);
  if (!live.length) return null;
  const from = Math.max(...live.map((b) => b.series[0].ts));
  const to = Math.max(...live.map((b) => b.series[b.series.length - 1].ts));
  let axis = [...new Set(live.flatMap((b) => b.series.map((p) => p.ts)).filter((t) => t >= from && t <= to))].sort((a, b) => a - b);
  if (!axis.length) axis = [to];
  if (axis.length > maxPoints) {
    const step = axis.length / maxPoints;
    axis = Array.from({ length: maxPoints }, (_, i) => axis[Math.floor(i * step)]);
  }
  return live.map((b) => {
    const out = []; let i = 0, last = b.series[0].equity;
    for (const t of axis) {
      while (i < b.series.length && b.series[i].ts <= t) { last = b.series[i].equity; i++; }
      out.push(last);
    }
    return { ...b, data: out };
  });
}

export function lineChart(id, series, opts) {
  const cv = $(id); if (!cv || !cv.offsetParent) return;
  const [x, W, H] = fit(cv);
  x.clearRect(0, 0, W, H);
  const L = 48, Rr = 16, T = 16, B = H - 28;
  const all = series.flatMap((s) => s.data);
  if (!all.length) return;
  const lo = opts.lo !== undefined ? opts.lo : Math.min(...all) - 1;
  const hi = opts.hi !== undefined ? opts.hi : Math.max(...all) + 1;
  const Y = (v) => B - (v - lo) / (hi - lo || 1) * (B - T);
  x.font = '11px "Instrument Sans", sans-serif'; x.fillStyle = COL.ink3;
  x.textAlign = 'right'; x.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = lo + (hi - lo) * i / 4, y = Y(v);
    x.strokeStyle = COL.line; x.beginPath(); x.moveTo(L, y); x.lineTo(W - Rr, y); x.stroke();
    x.fillText(opts.fmt(v), L - 8, y);
  }
  (opts.refs || []).forEach((r) => {
    x.strokeStyle = r.c; x.setLineDash([5, 5]);
    x.beginPath(); x.moveTo(L, Y(r.v)); x.lineTo(W - Rr, Y(r.v)); x.stroke(); x.setLineDash([]);
    x.fillStyle = COL.ink3; x.textAlign = 'left'; x.fillText(r.l, L + 8, Y(r.v) + 12); x.textAlign = 'right';
  });
  const used = [];
  series.forEach((s) => {
    const m = s.data.length; if (!m) return;
    const Xs = (i) => (m === 1 ? W - Rr : L + i / (m - 1) * (W - L - Rr));
    x.beginPath(); s.data.forEach((v, i) => (i ? x.lineTo(Xs(i), Y(v)) : x.moveTo(Xs(i), Y(v))));
    x.save(); x.strokeStyle = s.c; x.lineWidth = s.w || 2;
    if (s.dash) x.setLineDash(s.dash);
    if (COL.dark && s.glow) { x.shadowColor = s.c; x.shadowBlur = 10; }
    x.stroke(); x.restore();
    if (s.fill) {
      x.lineTo(Xs(m - 1), B); x.lineTo(L, B); x.closePath();
      const g = x.createLinearGradient(0, T, 0, B);
      g.addColorStop(0, alpha(s.c, 0.22)); g.addColorStop(1, alpha(s.c, 0));
      x.fillStyle = g; x.fill();
    }
    if (s.label) {
      const lv = s.data[m - 1];
      x.fillStyle = s.c; x.beginPath(); x.arc(Xs(m - 1), Y(lv), 4, 0, 7); x.fill();
      x.font = '600 12px "Instrument Sans", sans-serif';
      let ly = Y(lv) - 16;
      while (used.some((u) => Math.abs(u - ly) < 22)) ly += 22;
      used.push(ly);
      const tw = x.measureText(s.label).width, lx = Xs(m - 1) - tw - 22;
      x.fillStyle = alpha(COL.bg2, 0.92);
      x.beginPath(); x.roundRect(lx - 6, ly - 10, tw + 12, 20, 10); x.fill();
      x.fillStyle = s.c; x.textAlign = 'left'; x.fillText(s.label, lx, ly);
      x.font = '11px "Instrument Sans", sans-serif'; x.textAlign = 'right';
    }
  });
}

export function drawCharts(page) {
  if (page === 'token') {
    const t = focusTok();
    // OWNER_RULES 3.1 / task R §6: outside the validated training range there is NO
    // probability at all — so there is no chance to plot either. The panel says why
    // instead of drawing a line the model has no demonstrated accuracy behind.
    // TASK Y — the chance chart IS a probability, so it obeys the same one reason the number
    // does. The sentence is the backend's label, not a second story told only here.
    const oor = t ? Boolean(withheldReason(t)) : false;
    const h = t && !oor ? t.fcHist : [];
    /* Ruling 3.0 section 2.2 replaced this panel: there is no 65% buy line and no single
     * 'chance' to draw. The Token page now renders the historical-odds block, which is
     * served already decided by /api/odds. There is no #phist canvas to draw into. */
  }
  if (page === 'trader') {
    // RULING 5.0c — solid line: Funnel A, the paper book (funnel_a_live_v1, rules v6, bought_410
    // true), cumulative net $ on its own $40 stake. Dashed line: the live 5.0c book ($2 stake),
    // each trade's OWN % return applied to $40 so the two are on the same dollar axis despite the
    // 20x stake difference — not a second currency, the same axis read at Funnel A's scale. Not a
    // client-side reconstruction: both series come from /api/equity (.live and .naive_shadow).
    const books = align([
      { key: 'naive', series: S.equityNaive, c: COL.ink3, w: 1.5, dash: [5, 5] },
      { key: 'live', series: S.equityHist, c: COL.up, w: 2.5, glow: true, fill: true }
    ]);
    if (!books || books.every((b) => b.data.length < 2)) {
      emptyChart('equity', 'Waiting for the bankroll to move. Nothing has been recorded for this book yet.');
    } else {
      const label = (b) => (b.key === 'naive' ? 'Live trading, indexed $' + b.data[b.data.length - 1].toFixed(2)
        : 'Funnel A paper $' + b.data[b.data.length - 1].toFixed(2));
      lineChart('equity', books.map((b) => ({ ...b, label: label(b) })), {
        fmt: (v) => '$' + Math.round(v),
        refs: has(S.equityStart) ? [{ v: S.equityStart, c: COL.line2, l: 'started with $' + Math.round(S.equityStart) }] : []
      });
    }
  }
  if (page === 'accuracy') {
    // Same signals, three rulebooks. A rulebook exists only once the owner puts a
    // proposal into shadow; until then the panel says so rather than inventing a line.
    const rbs = Array.isArray(S.rulebooks) ? S.rulebooks : [];
    const books = rbs.length ? align([
      { key: 'naive', series: S.equityNaive, c: COL.ink3, w: 1.5, dash: [5, 5], label: 'Momentum trader' },
      ...rbs.map((r) => ({ key: r.proposal_id, series: r.series, c: COL.model, w: 2, dash: [7, 4], version: r.version })),
      { key: 'live', series: S.equityHist, c: COL.up, w: 2.5, glow: true, version: S.activeVersion }
    ]) : null;
    if (!books) {
      emptyChart('race', S.rulebooksNote || 'No rulebook is racing yet. One starts when you put a proposal into shadow on this page.');
    } else {
      lineChart('race', books.map((b) => ({
        ...b,
        label: b.key === 'naive' ? 'Momentum trader'
          : (b.version ? b.version + ' ' : '') + (b.key === 'live' ? 'live' : 'shadow') + ' $' + b.data[b.data.length - 1].toFixed(2)
      })), { fmt: (v) => '$' + Math.round(v) });
    }
  }
}
