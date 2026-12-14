// TASK Z — THE SHOAL'S TWO AXES. One definition, used by the hero and by the watchlist minis,
// so the big picture and the small ones can never disagree about where a point goes.
//
// THIS FILE TRANSFORMS COORDINATES AND NOTHING ELSE. It never adds, drops, smooths or clamps a
// data point: `timeX` and `priceY` are pure functions of one value, and `priceDomain` only
// decides how much of the plot one unit of price is worth. OWNER_RULES 4.1/4.2 (which paths are
// drawn, where they start, where they end) are untouched by everything here.
//
// ---------------------------------------------------------------------------------------
// 1. TIME. The past side is LINEAR; only the future side is warped.
//
// Real historical paths mostly resolve within seconds. On a linear 0-300 s axis the whole fan
// collapses into a vertical wall at "now", and once the fan is a wall the colour mix stops
// being readable — which is the one thing the fan exists to show (CONTRACT §2: the outcome mix
// matches p_target within 0.02, so a reader can count the colours and read the number off the
// picture). So the future side is a SQUARE-ROOT axis:
//
//     futureFrac(s) = sqrt(s / 300)
//
// The first 5 seconds take 12.9% of the future width and the first 15 seconds take 22.4%,
// against 1.7% and 5.0% on the linear axis this replaces — 7.6x and 4.5x the room, which is
// what clears the wall. The ticks the owner asked for — 5 s, 15 s, 30 s, 1 min, 2 min, 5 min —
// land at 0.13, 0.22, 0.32, 0.45, 0.63, 1.00.
//
// A LOG-LIKE AXIS WAS BUILT AND RENDERED FIRST, ln(1+s/3)/ln(101): it gives the first 5 s 21%
// and the first 15 s 39%, but it squeezes 2-5 minutes into the last 19% of the width, and on
// the approved design's own engine (the only path data that can actually be drawn while
// OWNER_RULES 3.5 withholds the live ones) the survivors and their end dots pile up against the
// right edge. Square root is the owner's first-named option and the gentler distortion: it
// clears the wall without making the far half of the axis unreadable. It is one line here if
// the owner wants the stronger one instead.
//
// A path still spans exactly 0-300 s and still ends at its first touch; only where those points
// are drawn has changed.
//
// ---------------------------------------------------------------------------------------
// 2. PRICE. Logarithmic, over a range that ALWAYS covers what is drawn.
//
// The ±50% band is the frame of reference and is always inside the range, padded, so the two
// lines stay readable wherever the price has been. But the real price line is not bounded by
// the band: a token that has dumped 60% in two minutes was above +50% two minutes ago, and one
// that has pumped 3x was far below the stop. On the old fixed 0.38-1.72 linear scale those
// lines were drawn off the plot — through the card header above, over the axis labels below.
//
// The range therefore EXTENDS to whatever is drawn. It is never the line that gives way:
// "never clip the history silently" means the chart must not be allowed to look complete while
// a piece of it is off-screen. Logarithmic, because +50% and -50% are the same size of move and
// should read as the same size of move, and because a 10x escape costs the band only a little
// room on a log axis where on a linear one it would flatten the band to nothing.
export const FUT_S = 300;          // the future axis spans exactly 0-300 s (OWNER_RULES 4.2.3)
export const PAST_S = 120;         // the hero's past window; the minis use 60
/** Fraction of the FUTURE half of the axis that `s` seconds from now sits at. 0 at now, 1 at 300 s. */
export function futureFrac(s) {
  if (!(s > 0)) return 0;
  if (s >= FUT_S) return 1;
  return Math.sqrt(s / FUT_S);
}

/**
 * x(seconds relative to now). Negative = the past, and the past is linear: -`pastS` is exactly
 * at `L` and 0 is exactly at `xNow`, unchanged from the approved design.
 */
export function timeXOf({ L, xNow, xEnd, pastS = PAST_S }) {
  const past = xNow - L, fut = xEnd - xNow;
  return (s) => (s <= 0 ? xNow + (s / pastS) * past : xNow + futureFrac(s) * fut);
}

// The labelled future ticks the owner asked for, wide and narrow.
export const FUT_TICKS = [[5, '5s'], [15, '15s'], [30, '30s'], [60, '1 min'], [120, '2 min'], [300, '5 min']];
export const FUT_TICKS_SMALL = [[5, '5s'], [15, '15s'], [30, '30s'], [60, '1m'], [120, '2m'], [300, '5m']];

// ---- price ---------------------------------------------------------------
export const BAND_LO = 0.5, BAND_HI = 1.5;      // the -50% stop and the +50% target
const BAND_LOG = Math.log(BAND_HI / BAND_LO);
const BAND_PAD = 0.15;    // of the band's own log height, above and below, so the two labels fit
const EDGE_PAD = 1.12;    // a little air around a value the padded band does not already cover

// The range when the price has stayed inside the band: 0.424 to 1.769. The approved design's
// fixed linear range was 0.38 to 1.72, and it puts the +50% line at 84% of the plot height and
// the -50% line at 9%; this one puts them at 88% and 12%. The band sits where it always did.
export const BASE_LO = BAND_LO / Math.exp(BAND_PAD * BAND_LOG);
export const BASE_HI = BAND_HI * Math.exp(BAND_PAD * BAND_LOG);

/**
 * The price range to draw, as multiples of the current price.
 *
 * `values` is every multiple that is about to be drawn — the price history, the current price,
 * the shoal's own extremes, the entry marker. Anything outside the padded band widens the range;
 * nothing ever narrows it, and nothing is ever dropped to make it fit. A non-positive or
 * non-finite value is not a price and is ignored (it is not drawn either).
 */
export function priceDomain(values) {
  let lo = BASE_LO, hi = BASE_HI;
  for (const v of values) {
    if (!Number.isFinite(v) || v <= 0) continue;
    if (v / EDGE_PAD < lo) lo = v / EDGE_PAD;
    if (v * EDGE_PAD > hi) hi = v * EDGE_PAD;
  }
  return { lo, hi, lnLo: Math.log(lo), lnHi: Math.log(hi) };
}

/** y(multiple of the current price), logarithmic over `dom`. NaN for a value that is not a price. */
export function priceYOf(dom, top, bot) {
  const span = dom.lnHi - dom.lnLo, h = bot - top;
  return (v) => (Number.isFinite(v) && v > 0 ? bot - ((Math.log(v) - dom.lnLo) / span) * h : NaN);
}

/** min/max multiple over a set of drawn polylines, for priceDomain(). [] when there are none. */
export function extentOfLines(lines) {
  let lo = Infinity, hi = -Infinity;
  for (const pa of lines || []) {
    for (const q of pa.pts) {
      const v = q[1];
      if (!Number.isFinite(v) || v <= 0) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return lo === Infinity ? [] : [lo, hi];
}
