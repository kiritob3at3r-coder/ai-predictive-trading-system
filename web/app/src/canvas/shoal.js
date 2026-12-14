// The hero: real price on the left, and on the right the ~120 drawn PAST TOKENS LIKE THIS
// ONE — real 300 s price paths from the most similar past pre-gate tokens (OWNER_RULES 4.1).
// The browser draws forecast.paths; it never simulates and it never invents a point.
//
// THE FIVE DRAWING RULES (OWNER_RULES 4.2), and where each one lives here:
//   1. every path starts at EXACTLY the current price at t = 0 — `ref` below is the CURRENT
//      market cap, so a path's first multiple (exactly 1) lands exactly on the "now" dot;
//   2. a path ENDS at its first touch of ±50 %, with an end dot on that line — the engine
//      truncates in the DATA (`paths.mult` simply stops) and `ends_on` places the dot;
//   3. paths span exactly 0–300 s, matching the axis — they are drawn from `xNow`, with no
//      forecast-age offset shifting them off the axis;
//   4. straight segments between REAL trade points — `paths.t_s` carries each path's own
//      trade times and every segment is a lineTo, never a curve;
//   5. ~120 paths at low opacity, fish on a subset — SHOAL_LINES and FISH_N below.
import { S, focusTok, probOf, mcapOf, refMcap, posOf, nowTs, withheldReason } from '../store.js';
import { clamp, k$, has, alpha } from '../util.js';
import { $, COL, AG } from '../ui/common.js';
import { CONFIG } from '../config.js';
import { toPolylines } from './paths.js';
import { timeXOf, priceYOf, priceDomain, extentOfLines, FUT_TICKS, FUT_TICKS_SMALL, BAND_LO, BAND_HI } from './axes.js';

export const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
// OWNER_RULES 4.2.5 — "~120 paths at low opacity, fish on a subset. The motion comes from the
// fish, not the lines." 120 lines drawn; 44 fish, so a fish is on roughly a third of them.
export const SHOAL_LINES = 120;
const FISH_N = 44;
const fish = []; for (let i = 0; i < FISH_N; i++) fish.push({ pi: Math.floor(Math.random() * SHOAL_LINES), s: Math.random(), v: 0.12 + Math.random() * 0.16 });
let reveal = { token: null, at: 0 };
let lastFrame = performance.now();

export function fit(cv) {
  const r = cv.getBoundingClientRect(), d = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(r.width * d), h = Math.round(r.height * d);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const x = cv.getContext('2d');
  x.setTransform(d, 0, 0, d, 0, 0);
  return [x, r.width, r.height];
}

export function shoalOf(t) {
  if (!t || !t.fc || !t.fc.paths) return null;
  // OWNER_RULES 3.1 / task R §6 — outside the validated training range there is NO probability
  // on screen. The Shoal is that probability drawn: CONTRACT §2 requires the outcome mix of the
  // paths to match p_target within 0.02, so a reader can count the green lines and read the
  // number off the picture. A token outside the range shows its REAL price and trades and
  // nothing that encodes a forecast.
  if (withheldReason(t)) return null;   // task Y: no paths where there is no published probability
  const p = t.fc.paths;
  // the key includes how many paths the payload carries, so the fuller set fetched from
  // GET /api/forecast/:token replaces the 40-path snapshot without waiting for a new forecast
  const key = (t.fc.id || '') + ':' + (t.fc.ts || 0) + ':' + (Array.isArray(p.mult) ? p.mult.length : 0);
  if (t.shoalKey !== key) {
    t.prevShoal = t.shoal;
    const lines = toPolylines(p, SHOAL_LINES);
    // TASK Z, measured once per payload rather than on every animation frame:
    //   `extent` — the highest and lowest multiple the fan reaches, so the price range can be
    //     made to cover it without walking 120 polylines 60 times a second;
    //   `mix`    — the outcome mix of the lines that are actually DRAWN. CONTRACT §2 requires
    //     the fan's mix to match p_target within 0.02; counting the drawn subset rather than
    //     the payload makes that a claim about the picture the reader is looking at.
    const mix = { T: 0, S: 0, O: 0 };
    for (const pa of lines) mix[pa.out === 'T' ? 'T' : pa.out === 'S' ? 'S' : 'O']++;
    t.shoal = { lines, n: Array.isArray(p.mult) ? p.mult.length : 0, extent: extentOfLines(lines), mix };
    t.shoalKey = key;
    t.shoalFade = 0;
  }
  return t.shoal;
}

function emptyHero(x, W, H, text) {
  x.fillStyle = COL.ink3;
  x.font = '14px "Instrument Sans", sans-serif';
  x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(text, W / 2, H / 2);
}

export function drawShoal(now) {
  const cv = $('shoal'); if (!cv || !cv.offsetParent) return;
  const [x, W, H] = fit(cv);
  x.clearRect(0, 0, W, H);
  const t = focusTok();
  if (!t) { emptyHero(x, W, H, CONFIG.WAITING); return; }
  const dt = clamp((now - lastFrame) / 1000, 0, 0.1); lastFrame = now;
  // RULE 1. The band and the paths are both measured from the CURRENT price, so a path's
  // first point (exactly 1.0) is exactly the "now" dot and its terminal point (exactly 1.5 or
  // 0.5) is exactly on a line. Anchoring the band on the forecast's own reference price
  // instead would put every path start a trade or two away from the dot, which is precisely
  // what rule 1 forbids. `refMcap` — the entry price while a trade is open — is still what
  // the position widgets use; the Shoal is a picture of what happens FROM HERE.
  const mNow = mcapOf(t), ref = has(mNow) && mNow > 0 ? mNow : refMcap(t);
  if (!has(ref) || !has(mNow) || !ref) { emptyHero(x, W, H, CONFIG.WAITING); return; }
  const tNow = nowTs();
  const small = matchMedia('(max-width:720px)').matches;
  const L = small ? 50 : 64, R = small ? 14 : 30;
  const top = small ? 36 : Math.min(178, H * 0.3), bot = small ? H - 34 : H - 80;
  const xNow = L + (W - L - R) * (small ? 0.24 : 0.3), xEnd = W - R;
  // TASK Z. Past side LINEAR and unchanged; future side square-root, so the first seconds get
  // room and the fan stops collapsing into a wall at "now". src/canvas/axes.js has the
  // transform and the argument for it; this is the only place a second becomes an x.
  const tx = timeXOf({ L, xNow, xEnd, pastS: 120 });
  const dark = COL.dark;

  // TASK Z — THE PRICE RANGE IS DECIDED BEFORE ANYTHING IS DRAWN, from everything that is
  // about to be drawn. The alternative is the fault this replaces: a fixed 0.38-1.72 range,
  // a real price line that leaves it, and a chart that looks complete while part of it is
  // painted over the card header or over the axis labels. Extending the range moves no point;
  // clipping the line would have hidden one.
  const sh = shoalOf(t);
  const pts = t.priceHist.filter((h) => h.t >= tNow - 120);
  const pos = posOf(t);
  const seen = [1, mNow / ref];
  for (const h of pts) seen.push(h.m / ref);
  let newestDrop = Infinity;
  for (const d of t.drops) {
    const a = tNow - d.ts;
    if (a >= 0 && a < newestDrop) newestDrop = a;
    if (a >= 0 && a <= 1.6) seen.push((has(d.m) ? d.m : mNow) / ref);
  }
  if (sh && sh.extent) seen.push(...sh.extent);
  if (t.prevShoal && t.prevShoal.extent) seen.push(...t.prevShoal.extent);
  if (pos && has(pos.entry_ts) && pos.entry_ts > tNow - 120 && has(pos.mult) && pos.mult > 0) seen.push(1 / pos.mult);
  const dom = priceDomain(seen);
  const ty = priceYOf(dom, top, bot);
  // Anyone — this app's own checker, or the owner's own browser console — can read back what
  // the last frame decided and confirm that every drawn point is inside the plot. It is one
  // object assignment per frame and it is the only thing in this file that is not drawing.
  let seenLo = Infinity, seenHi = -Infinity;
  for (const v of seen) { if (Number.isFinite(v) && v > 0) { if (v < seenLo) seenLo = v; if (v > seenHi) seenHi = v; } }
  const DBG = { token: t.token, sym: t.sym, L, R, xNow, xEnd, top, bot, W, H,
    ref, mNow, dom: { lo: dom.lo, hi: dom.hi }, seenLo, seenHi, nTrades: t.trades.length, newestDropAge: newestDrop,
    yOfSeenLo: ty(seenLo), yOfSeenHi: ty(seenHi), nHist: pts.length, nPathLines: 0,
    withheld: !!withheldReason(t), priceLineDrawn: 0, rings: 0, ringR: [], ringUsd: [],
    pTarget: t.fc && has(t.fc.p_target) ? t.fc.p_target : null, mix: sh ? sh.mix : null };
  window.__APTS_SHOAL__ = DBG;

  // outcome zones — clamped to the plot, because the +50% line can now sit close enough to the
  // top (a token that has dumped hard) that a fixed 70 px band above it would run off it.
  const y15 = ty(BAND_HI), y05 = ty(BAND_LO);
  const yUp = Math.max(top, y15 - 70), yDn = Math.min(bot, y05 + 60);
  let g = x.createLinearGradient(0, yUp, 0, y15);
  g.addColorStop(0, alpha(COL.up, 0)); g.addColorStop(1, alpha(COL.up, dark ? 0.14 : 0.1));
  x.fillStyle = g; if (y15 > yUp) x.fillRect(xNow, yUp, xEnd - xNow, y15 - yUp);
  g = x.createLinearGradient(0, y05, 0, yDn);
  g.addColorStop(0, alpha(COL.down, dark ? 0.14 : 0.1)); g.addColorStop(1, alpha(COL.down, 0));
  x.fillStyle = g; if (yDn > y05) x.fillRect(xNow, y05, xEnd - xNow, yDn - y05);
  // grid
  x.font = '12px "Instrument Sans", sans-serif'; x.textBaseline = 'middle';
  x.lineWidth = 1;
  [0.5, 1, 1.5].forEach((v) => {
    x.setLineDash(v === 1 ? [2, 5] : [6, 5]);
    x.strokeStyle = v === 1.5 ? alpha(COL.up, 0.7) : v === 0.5 ? alpha(COL.down, 0.7) : COL.line2;
    x.beginPath(); x.moveTo(L, ty(v)); x.lineTo(xEnd, ty(v)); x.stroke();
  });
  x.setLineDash([]);
  x.textAlign = 'right'; x.fillStyle = COL.ink3;
  x.fillText(k$(ref * 1.5), L - 10, ty(1.5)); x.fillText(k$(ref), L - 10, ty(1)); x.fillText(k$(ref * 0.5), L - 10, ty(0.5));
  x.textAlign = 'left'; x.font = '600 12px "Instrument Sans", sans-serif';
  x.fillStyle = COL.up; x.fillText('+50% target, ' + k$(ref * 1.5), xNow + 12, ty(1.5) - 12);
  x.fillStyle = COL.down; x.fillText('−50% stop, ' + k$(ref * 0.5), xNow + 12, ty(0.5) + 14);
  x.font = '12px "Instrument Sans", sans-serif'; x.fillStyle = COL.ink3; x.textAlign = 'center';
  // TASK Z — the labelled future ticks the owner asked for: 5 s, 15 s, 30 s, 1 min, 2 min,
  // 5 min. Unevenly spaced in seconds, near-evenly spaced on the plot: that gap is the
  // transform, visible. The two past ticks are unchanged.
  const narrow = small || xNow - L < 260;
  const ticks = (narrow ? [[-120, '−2m'], [-60, '−1m']] : [[-120, '2 min ago'], [-60, '1 min ago']])
    .concat(narrow ? FUT_TICKS_SMALL : FUT_TICKS);
  ticks.forEach(([s, l]) => { x.textAlign = s === 300 ? 'right' : s === -120 ? 'left' : 'center'; x.fillText(l, tx(s), bot + 22); });
  x.textAlign = 'center'; x.fillStyle = COL.ink; x.font = '600 12px "Instrument Sans", sans-serif'; x.fillText('now', xNow, bot + 22);
  x.strokeStyle = COL.line2; x.setLineDash([2, 4]); x.beginPath(); x.moveTo(xNow, top - 30); x.lineTo(xNow, bot + 8); x.stroke(); x.setLineDash([]);

  // the shoal
  if (reveal.token !== t.token) reveal = { token: t.token, at: now };
  const rv = RM ? 1 : clamp((now - reveal.at) / 1300, 0, 1), ease = 1 - Math.pow(1 - rv, 3);
  const colOf = (o) => (o === 'T' ? COL.up : o === 'S' ? COL.down : COL.wait);
  if (sh && !sh.lines.length) {
    // An honest empty Shoal. The engine draws only real past tokens, so when no comparable
    // one exists there is nothing to draw — and saying so is the answer, not a stand-in.
    x.fillStyle = COL.ink3;
    x.font = '13px "Instrument Sans", sans-serif';
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText('no comparable past tokens yet', (xNow + xEnd) / 2, (top + bot) / 2);
  }
  if (sh && sh.lines.length) {
    DBG.nPathLines = sh.lines.length;
    t.shoalFade = Math.min(1, (t.shoalFade || 0) + dt * 2.2);
    // RULE 3: drawn from t = 0 at `xNow`, with NO forecast-age offset — the paths span the
    // axis exactly. RULE 4: lineTo between the path's own trade points, never a curve.
    const drawLines = (s, a) => {
      if (!s) return;
      x.lineWidth = 1;
      for (const pa of s.lines) {
        x.strokeStyle = alpha(colOf(pa.out), a);
        x.beginPath();
        pa.pts.forEach((q, i) => { const X = tx(q[0]), Y = ty(q[1]); i ? x.lineTo(X, Y) : x.moveTo(X, Y); });
        x.stroke();
      }
      // RULE 2: the end dot, ON the line it touched. The engine already ended the path there
      // — this only marks the point it ended at, it never moves or extends one.
      for (const pa of s.lines) {
        if (pa.ends_on === null) continue;
        const q = pa.pts[pa.pts.length - 1];
        x.fillStyle = alpha(colOf(pa.out), Math.min(1, a * 4.5));
        x.beginPath(); x.arc(tx(q[0]), ty(q[1]), 1.6, 0, 7); x.fill();
      }
    };
    x.save(); x.beginPath(); x.rect(xNow - 2, 0, (xEnd - xNow + 4) * ease + 2, H); x.clip();
    if (dark) x.globalCompositeOperation = 'lighter';
    const base = dark ? 0.085 : 0.11;
    if (t.prevShoal && t.shoalFade < 1) drawLines(t.prevShoal, base * (1 - t.shoalFade));
    drawLines(sh, base * t.shoalFade);
    // Fish swimming along the drawn paths. TASK P: a real path has between 2 and 48 points,
    // so the old "fraction of the point index" parameterisation would have made a fish on a
    // two-point path cross in two hops and a fish on a 40-point path crawl. Fish now travel in
    // PATH TIME, so every one of them reads at the same speed across the axis whatever its
    // path's shape. `at()` interpolates along the real segments — it never adds a point.
    if (!RM && sh.lines.length) {
      const at = (pts, tt) => {
        let i = 0;
        while (i + 1 < pts.length - 1 && pts[i + 1][0] < tt) i++;
        const a = pts[i], b = pts[Math.min(pts.length - 1, i + 1)];
        const f = b[0] > a[0] ? clamp((tt - a[0]) / (b[0] - a[0]), 0, 1) : 0;
        return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
      };
      for (const f of fish) {
        f.s = Math.max(0, f.s + f.v * dt);
        if (f.s > 1) { f.s = 0; f.pi = Math.floor(Math.random() * sh.lines.length); }
        const pa = sh.lines[f.pi % sh.lines.length];
        const tEnd = pa.pts[pa.pts.length - 1][0] || 1;
        const tt = f.s * tEnd;
        const head = at(pa.pts, tt), tail = at(pa.pts, Math.max(0, tt - Math.min(14, tEnd * 0.12)));
        const X = tx(head[0]), Y = ty(head[1]), X2 = tx(tail[0]), Y2 = ty(tail[1]);
        const c = colOf(pa.out), fade = Math.min(1, f.s * 6, (1 - f.s) * 6);
        const gr = x.createLinearGradient(X2, Y2, X, Y);
        gr.addColorStop(0, alpha(c, 0)); gr.addColorStop(1, alpha(c, 0.85 * fade));
        x.strokeStyle = gr; x.lineWidth = 2; x.lineCap = 'round';
        x.beginPath(); x.moveTo(X2, Y2); x.lineTo(X, Y); x.stroke();
        x.fillStyle = alpha(c, fade); x.beginPath(); x.arc(X, Y, 1.8, 0, 7); x.fill();
      }
    }
    x.restore();
  }

  // real price, past two minutes. TASK Z: the price range above was built to cover exactly
  // these points, so the line is drawn whole and inside the plot — it is never clipped and
  // never truncated. A sample that is not a price at all (zero or negative market cap) is not
  // a point on the line and breaks it, which is what a gap in the data looks like.
  if (pts.length > 1) {
    DBG.priceLineDrawn++;
    x.beginPath();
    let started = false;
    for (const h of pts) {
      const X = tx(h.t - tNow), Y = ty(h.m / ref);
      if (!Number.isFinite(Y)) { started = false; continue; }
      started ? x.lineTo(X, Y) : x.moveTo(X, Y); started = true;
    }
    if (!started) { x.moveTo(xNow, ty(mNow / ref)); }
    x.lineTo(xNow, ty(mNow / ref));
    x.save(); x.lineWidth = 2.5; x.strokeStyle = COL.ink; x.lineJoin = 'round';
    if (dark) { x.shadowColor = alpha(COL.up, 0.6); x.shadowBlur = 12; }
    x.stroke(); x.restore();
    x.lineTo(xNow, bot); x.lineTo(tx(pts[0].t - tNow), bot); x.closePath();
    g = x.createLinearGradient(0, top, 0, bot);
    g.addColorStop(0, alpha(COL.ink, dark ? 0.08 : 0.06)); g.addColorStop(1, alpha(COL.ink, 0));
    x.fillStyle = g; x.fill();
  }
  // entry marker
  if (pos && has(pos.entry_ts) && pos.entry_ts > tNow - 120 && has(pos.mult) && pos.mult > 0) {
    const X = tx(pos.entry_ts - tNow), entry = mNow / pos.mult;
    x.strokeStyle = COL.model; x.setLineDash([4, 4]);
    x.beginPath(); x.moveTo(X, top - 10); x.lineTo(X, bot); x.stroke(); x.setLineDash([]);
    x.fillStyle = COL.model; x.beginPath(); x.arc(X, ty(entry / ref), 5, 0, 7); x.fill();
    x.font = '600 12px "Instrument Sans", sans-serif'; x.textAlign = 'right'; x.fillText('bought', X - 6, bot - 8);
  }
  // the present moment and the four agents orbiting it
  const Yn = ty(mNow / ref), T = now / 1000;
  ['scout', 'crew', 'wal', 'flow'].forEach((id, i) => {
    const ang = T * 0.55 + i * Math.PI / 2;
    const hot = tNow - t.pulse[id] < 2.2, rr = hot ? 34 : 28;
    const ax = xNow + Math.cos(ang) * rr, ay = Yn + Math.sin(ang) * rr * 0.8;
    x.strokeStyle = alpha(COL[id], hot ? 0.7 : 0.25); x.lineWidth = hot ? 1.5 : 1;
    x.beginPath(); x.moveTo(ax, ay); x.lineTo(xNow, Yn); x.stroke();
    x.save(); if (dark) { x.shadowColor = COL[id]; x.shadowBlur = hot ? 18 : 8; }
    x.fillStyle = COL[id]; x.beginPath(); x.arc(ax, ay, hot ? 6 : 4.5, 0, 7); x.fill(); x.restore();
    if (hot && Math.abs(t.lastD[id]) >= 0.002) {
      const d = t.lastD[id], lbl = AG[id][0] + ' ' + (d >= 0 ? '+' : '−') + Math.abs(d * 100).toFixed(1);
      x.font = '700 12px "Instrument Sans", sans-serif';
      const tw = x.measureText(lbl).width, lx = xNow + (Math.cos(ang) >= 0 ? 44 : -44 - tw - 12);
      x.fillStyle = alpha(COL.bg2, 0.9);
      x.beginPath(); x.roundRect(lx, ay - 11 + (Math.sin(ang) >= 0 ? 16 : -16), tw + 12, 22, 11); x.fill();
      x.strokeStyle = alpha(COL[id], 0.8); x.lineWidth = 1; x.stroke();
      x.fillStyle = COL[id]; x.textAlign = 'left'; x.fillText(lbl, lx + 6, ay + (Math.sin(ang) >= 0 ? 16 : -16));
    }
    if (hot) {
      const k = (tNow - t.pulse[id]) / 2.2;
      x.strokeStyle = alpha(COL[id], 1 - k); x.lineWidth = 1.5;
      x.beginPath(); x.arc(ax, ay, 5 + k * 18, 0, 7); x.stroke();
    }
  });
  x.save(); if (dark) { x.shadowColor = alpha(COL.model, 0.9); x.shadowBlur = 20; }
  x.fillStyle = COL.bg2; x.beginPath(); x.arc(xNow, Yn, 8, 0, 7); x.fill();
  x.lineWidth = 3; x.strokeStyle = COL.model; x.stroke(); x.restore();
  x.strokeStyle = alpha(COL.model, 0.35 + 0.25 * Math.sin(T * 3)); x.lineWidth = 1;
  x.beginPath(); x.arc(xNow, Yn, 13 + 3 * Math.sin(T * 3), 0, 7); x.stroke();

  // TRADES LANDING AS RINGS — DRAWN LAST, ON TOP OF THE "NOW" MARKER.
  //
  // The lead reported these as missing on MO·115a. They were never missing from the data and
  // the hero never stopped drawing them (measured: 0-5 rings inside the 1.6 s window at any
  // instant, on a token with no forecast at all). They were INVISIBLE: a ring lands within
  // 1.6 s of now, which on the linear past axis is 2.5 px from `xNow`, and every one of them
  // was painted before the 16 px "now" marker and the four agent dots that sit exactly there.
  // On this chain a swap is often one or two dollars, so `sqrt(usd)` gives a 4 px ring
  // underneath a 16 px disc. Drawing them last is the fix; the radius still encodes the
  // dollars, exactly as the legend says it does.
  for (const d of t.drops) {
    const age = tNow - d.ts;
    if (age > 1.6 || age < 0) continue;
    const k = clamp(age / 1.4, 0, 1), X = tx(d.ts - tNow), Y = ty((has(d.m) ? d.m : mNow) / ref);
    // The ripple EXPANDS as it ages so it clears the 16 px "now" marker it lands on; how big
    // it gets still comes from the dollars, which is what the legend promises. The design's
    // constants were tuned against the mockup's own trades, which are tens to hundreds of
    // dollars; a real swap here is often one or two, and 3 + sqrt(1.6)*1.3 is a 4 px circle
    // inside an 8 px disc. Nothing about the trade is invented — only how far the ring reaches.
    const r = 4 + 16 * k + Math.sqrt(Math.max(0, d.usd || 0)) * 1.3 * (0.3 + k);
    DBG.rings++; DBG.ringR.push(+r.toFixed(1)); DBG.ringUsd.push(+(d.usd || 0).toFixed(2));
    x.strokeStyle = alpha(d.buy ? COL.up : COL.down, (1 - k) * 0.9);
    x.lineWidth = 2 * (1 - k) + 0.5;
    x.beginPath(); x.arc(X, Y, r, 0, 7); x.stroke();
    if (age < 0.35) {
      const fall = (1 - age / 0.35) * 46;
      x.strokeStyle = alpha(d.buy ? COL.up : COL.down, 0.8); x.lineWidth = 2;
      x.beginPath(); x.moveTo(X, Y + (d.buy ? -fall - 10 : fall + 10)); x.lineTo(X, Y + (d.buy ? -fall : fall)); x.stroke();
    }
  }
}
