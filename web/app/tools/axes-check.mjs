#!/usr/bin/env node
// TASK Z — the two axes, checked as pure maths. No browser, no network, no data source.
//
//   node tools/axes-check.mjs        ->  prints each check and exits 0, or exits 1 on the first failure
//
// VANTAGE: node on whatever box this runs on. These are properties of the transform itself, so
// they hold identically in the owner's browser; the RENDERED frame is checked separately by
// tools/shoal-axis-check.mjs, which does need a browser.
import { timeXOf, futureFrac, priceDomain, priceYOf, FUT_TICKS, FUT_TICKS_SMALL,
  BASE_LO, BASE_HI, FUT_S, PAST_S } from '../src/canvas/axes.js';

let fails = 0;
const ok = (name, cond, detail) => {
  if (!cond) fails++;
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (detail === undefined ? '' : '   ' + detail));
};
const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;

// the hero's real geometry, measured from a 1440x900 frame (#shoal is 710 x 503 CSS px)
const L = 64, xNow = 248.8, xEnd = 680, top = 151, bot = 423;
const tx = timeXOf({ L, xNow, xEnd, pastS: PAST_S });

console.log('--- 1. TIME: the past side is LINEAR ---');
ok('-120 s is exactly at the left axis', near(tx(-120), L), `tx(-120)=${tx(-120)} L=${L}`);
ok('0 s is exactly at "now"', near(tx(0), xNow));
ok('-60 s is exactly halfway between them', near(tx(-60), L + (xNow - L) / 2));
{
  // linearity: equal spans of past seconds take equal widths, everywhere
  let worst = 0;
  for (let s = -120; s < 0; s += 1) worst = Math.max(worst, Math.abs((tx(s + 1) - tx(s)) - (xNow - L) / 120));
  ok('every past second is the same number of pixels', worst < 1e-9, `max deviation ${worst.toExponential(2)} px`);
}

console.log('--- 2. TIME: the future side is non-linear and gives the first seconds room ---');
ok('0 s maps to "now"', near(futureFrac(0), 0));
ok('300 s maps to the right edge', near(futureFrac(FUT_S), 1) && near(tx(300), xEnd));
{
  let mono = true;
  for (let s = 0; s < 300; s += 0.25) if (!(futureFrac(s + 0.25) > futureFrac(s))) mono = false;
  ok('strictly increasing over 0-300 s (no point can overtake another)', mono);
}
{
  const f5 = futureFrac(5), f15 = futureFrac(15);
  ok('the first 5 s take >= 12% of the future width', f5 >= 0.12, `${(f5 * 100).toFixed(1)}%  (linear axis: 1.7%)`);
  ok('the first 15 s take >= 20% of the future width', f15 >= 0.20, `${(f15 * 100).toFixed(1)}%  (linear axis: 5.0%)`);
}
for (const [ticks, name] of [[FUT_TICKS, 'wide'], [FUT_TICKS_SMALL, 'narrow']]) {
  const secs = ticks.map((t) => t[0]);
  ok(`${name} ticks are exactly 5, 15, 30, 60, 120, 300 s`, JSON.stringify(secs) === '[5,15,30,60,120,300]', ticks.map((t) => t[1]).join(' '));
  let gapOk = true, xs = ticks.map((t) => tx(t[0]));
  for (let i = 1; i < xs.length; i++) if (!(xs[i] - xs[i - 1] > 24)) gapOk = false;
  ok(`${name} ticks are all > 24 px apart on the hero`, gapOk && xs[0] - xNow > 24,
    xs.map((v) => v.toFixed(0)).join(' ') + '  (now at ' + xNow + ')');
}

console.log('--- 3. PRICE: the range always covers the band, and always covers the data ---');
{
  const d = priceDomain([1]);
  ok('with a calm token the range is the padded band', near(d.lo, BASE_LO) && near(d.hi, BASE_HI),
    `${d.lo.toFixed(3)} .. ${d.hi.toFixed(3)}`);
  const y = priceYOf(d, top, bot);
  ok('+50% sits near the top of the plot, as in the design', y(1.5) < top + 0.2 * (bot - top),
    `+50% at ${(100 * (bot - y(1.5)) / (bot - top)).toFixed(0)}% height, -50% at ${(100 * (bot - y(0.5)) / (bot - top)).toFixed(0)}%`);
}
{
  // the owner's two proof cases and a set of extremes around them
  const cases = [
    ['grokcat: price 2 min ago far BELOW the -50% stop', [1, 0.12, 0.3, 0.9]],
    ['SPARK / ROBIN: price 2 min ago far ABOVE the +50% target', [1, 6.5, 3.0, 1.2]],
    ['a 50x pump', [1, 0.02]],
    ['a 50x dump', [1, 50]],
    ['both directions at once', [1, 0.05, 20]],
    ['a path fan that overshoots its band margin', [1, 0.47, 1.62]]
  ];
  for (const [name, vals] of cases) {
    const d = priceDomain(vals);
    const y = priceYOf(d, top, bot);
    const ys = vals.map(y);
    const inside = ys.every((v) => Number.isFinite(v) && v >= top && v <= bot);
    const bandInside = [0.5, 1.5].map(y).every((v) => v >= top && v <= bot);
    ok(name, inside && bandInside,
      `range ${d.lo.toFixed(3)}..${d.hi.toFixed(3)}  y ${ys.map((v) => v.toFixed(0)).join(',')}  in [${top},${bot}]`
      + `  band occupies ${(100 * (y(0.5) - y(1.5)) / (bot - top)).toFixed(0)}% of the plot`);
  }
}
{
  // a value that is not a price is ignored by the range and is not drawable
  const d = priceDomain([1, 0, -3, NaN, Infinity]);
  const y = priceYOf(d, top, bot);
  ok('zero / negative / non-finite are ignored, not clamped into the plot',
    near(d.lo, BASE_LO) && near(d.hi, BASE_HI) && [0, -3, NaN, Infinity].every((v) => !Number.isFinite(y(v))));
}
{
  // the transform is order-preserving: a higher price is always drawn higher
  const d = priceDomain([1, 0.05, 20]);
  const y = priceYOf(d, top, bot);
  let mono = true;
  for (let v = 0.05; v < 20; v *= 1.01) if (!(y(v * 1.01) < y(v))) mono = false;
  ok('strictly decreasing in y (a higher price is always drawn higher)', mono);
}

console.log(fails ? `\n${fails} CHECK(S) FAILED` : '\nALL AXIS CHECKS PASSED');
process.exit(fails ? 1 : 0);
