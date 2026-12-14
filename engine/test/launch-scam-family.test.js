/**
 * OWNER_RULES 3.21e — THE BYTECODE-FAMILY COMPONENT AND THE UNION, at the SCORING side.
 *
 * `trader/test/scam-launch-family.test.js` proves the refusal fires at SERVE time. This one proves
 * the thing it is serving is built correctly, and in particular the property 3.21d makes
 * load-bearing: **the union must not move the score.** If a future edit folds the family into the
 * weights, this test fails — which is the point, because that edit would be a retune of weights
 * the owner approved as unfitted and froze for 7 days.
 *
 * REPORTING_RULES 7 throughout: each refusal is MADE to happen, and each has a positive control.
 */
import {
  familyComponent, FAMILY_MIN_PRIOR_SIBLINGS, FAMILY_MIN_PRIOR_BAD_RATE, FAMILY_MIN_SCOREABLE,
} from '../src/model/bytecodefamily.js';
import { scoreLaunch, unknown, known, WEIGHTS, FLAG_AT } from '../src/model/launchscam.js';

let checks = 0, failures = 0, guards = 0;
const ok = (c, m) => { checks++; if (c) console.log(`  ok    ${m}`); else { failures++; console.log(`  FAIL  ${m}`); } };
const guard = (c, m) => { if (c) guards++; ok(c, c ? `GUARD FIRES: ${m}` : m); };

/** Everything AF can measure reports UNKNOWN, so the launch score is provably 0. */
const blankFacts = () => ({
  funded: unknown('not decoded'), airdropped: unknown('not decoded'),
  burn_share: unknown('not decoded'), deployer_kept_share: unknown('not decoded'),
});

console.log('\n--- A: the thresholds are the tier the ruling quotes ----------------------------');
ok(FAMILY_MIN_PRIOR_SIBLINGS === 100 && FAMILY_MIN_PRIOR_BAD_RATE === 0.99,
  `A1 N >= ${FAMILY_MIN_PRIOR_SIBLINGS} and prior bad rate >= ${FAMILY_MIN_PRIOR_BAD_RATE} — OWNER_RULES 3.21e's tier (3.041% flagged, 99.16% precision, 32.92% recall)`);
ok(FAMILY_MIN_SCOREABLE === 25,
  'A2 below 25 prior fated copies there is no rate at all and the answer is `unknown` (6.7a)');

console.log('\n--- B: the component, and the SENTENCE the owner specified ----------------------');
{
  const f = familyComponent({ prior_known: 2370, prior_bad: 2350, family_size: 2611 });
  guard(f.known === true && f.flagged === true,
    `B1 a family of 2,370 fated copies at 99.2% prior rug rate FLAGS`);
  ok(f.display === 'template family: 2370 copies, 99.2% rugged before this one',
    `B2 the display line is exactly the owner's wording: "${f.display}"`);
  ok(f.value.prior_known === 2370 && f.value.prior_bad === 2350,
    'B3 and it carries the numerator and denominator, so the percentage can be re-divided by hand');
}
{
  /* THE OWNER'S OWN ANCHOR FAMILY. 3.21e records that its "0% graduated" was true but not
   * evidence, and that the real signal was its 78.4% prior rug rate. 78.4% is BELOW this bar, so
   * the component must NOT flag it — asserted here so nobody later "fixes" the threshold to catch
   * the anchor and loses the 99% precision that justified the ruling. */
  const f = familyComponent({ prior_known: 2370, prior_bad: 1858, family_size: 2611 });
  ok(f.known === true && f.flagged === false,
    'B4 POSITIVE CONTROL: the anchor family at 78.4% prior rug rate is SCORED but does NOT flag');
  ok(/does not flag/.test(f.why), 'B4b and it says so in words, rather than returning a bare false');
}
{
  const f = familyComponent({ prior_known: 3, prior_bad: 3 });
  guard(f.known === false && f.flagged === false,
    'B5 a family of 3 fated copies — 100% rugged — is UNKNOWN and does NOT flag. 3 of 3 is not a rate, and this is the 75.15% of launches that must report unknown');
  ok(/UNKNOWN/.test(f.why) && /not scored as clean/.test(f.why),
    'B5b and the reason distinguishes "we do not know" from "we checked and it is clean" (6.7a)');
}
{
  guard(familyComponent(null).known === false && familyComponent(null).flagged === false,
    'B6 no rollup row at all is UNKNOWN, never a clean family');
  ok(familyComponent({ prior_known: 100, prior_bad: 98 }).flagged === false,
    'B7 boundary: 98/100 = 98% is below 99% and does not flag');
  guard(familyComponent({ prior_known: 100, prior_bad: 99 }).flagged === true,
    'B8 boundary: 99/100 = exactly 99% on exactly 100 copies DOES flag — both bars are inclusive');
  ok(familyComponent({ prior_known: 99, prior_bad: 99 }).flagged === false,
    'B9 boundary: 99/99 = 100% rugged but only 99 copies — below N, does NOT flag');
}

console.log('\n--- C: THE UNION. And it does NOT move the score (OWNER_RULES 3.21d) ------------');
{
  const base = { token: '0xaa', launcher: unknown('a bare CREATE'), facts: blankFacts() };
  const noFam = scoreLaunch(base);
  const withFam = scoreLaunch({ ...base, family: familyComponent({ prior_known: 2370, prior_bad: 2350, family_size: 2611 }) });
  ok(noFam.score === 0 && withFam.score === 0,
    `C1 THE SCORE IS IDENTICAL with and without a flagging family: ${noFam.score} vs ${withFam.score}`);
  ok(noFam.max_possible === withFam.max_possible && withFam.max_possible === 100,
    `C2 and \`max_possible\` is unchanged at ${withFam.max_possible} — no weight was added`);
  ok(withFam.flag_at === FLAG_AT && FLAG_AT === 75, `C3 FLAG_AT is still ${FLAG_AT}`);
  ok(Object.keys(WEIGHTS).length === 5 && !('template_family' in WEIGHTS),
    `C4 the weight table is untouched: ${Object.keys(WEIGHTS).join(', ')} — the family is NOT among them`);
  const fc = withFam.components.find((c) => c.name === 'template_family');
  ok(fc && fc.points === 0,
    'C5 the family is recorded as a component worth exactly 0 points — evidence on the page, not a term in the sum');
  guard(noFam.flagged === false && withFam.flagged === true,
    'C6 UNION FIRES: the same launch that scores 0 and does NOT flag on AF alone DOES flag once its template family is known');
  ok(withFam.af_flagged === false && withFam.family_flagged === true
    && withFam.flagged_by.join() === 'template_family',
    `C7 and \`flagged_by\` attributes it: [${withFam.flagged_by}]`);
  ok(withFam.label && withFam.label.kind === 'scam_launch',
    'C8 the label\'s `kind` is the SAME `scam_launch` — no second refusal was invented (3.21e)');
  ok(withFam.label.reason === 'template_family' && withFam.label.family_line,
    `C9 the label's \`reason\` distinguishes the halves for the 7-day review: "${withFam.label.reason}" / "${withFam.label.family_line}"`);
}
{
  // AF's half, unchanged: a 3x launcher enrichment still scores 50 and a full house still flags.
  const hot = known({ rate: 0.9942, base: 0.1371, ratio: 7.25, n: 1000 }, '99.42% of prior tokens rugged (7.25x)');
  const r = scoreLaunch({ token: '0xbb', launcher: hot, facts: blankFacts(),
    family: familyComponent({ prior_known: 3, prior_bad: 0 }) });
  ok(r.score === WEIGHTS.launcher_enrichment_3x, `C10 AF's own scoring is untouched: a 7.25x launcher still scores ${r.score}`);
  ok(r.flagged === false && r.score < FLAG_AT,
    'C11 POSITIVE CONTROL: 50 < 75 and the family is unknown, so NOTHING flags — the union cannot flag on an unknown half');
}
{
  const both = scoreLaunch({ token: '0xcc',
    launcher: known({ rate: 0.99, base: 0.1371, ratio: 7.25, n: 1000 }, 'hot launcher'),
    facts: { funded: known({ count: 12, total_wei: 0n, addresses: [] }, '12 funded'),
      airdropped: known({ count: 11, addresses: [], total: 0n }, '11 airdropped'),
      burn_share: known(0.8, '80% burned'), deployer_kept_share: known(0.2, '20% kept') },
    family: familyComponent({ prior_known: 500, prior_bad: 500 }) });
  ok(both.score === 100 && both.flagged === true && both.flagged_by.length === 2
    && both.label.reason === 'launch_scam_score+template_family',
    `C12 when BOTH halves fire the label says so: score ${both.score}, reason "${both.label.reason}"`);
}
{
  const u = scoreLaunch({ token: '0xdd', launcher: unknown('none'), facts: blankFacts() });
  ok(u.unknowns.some((x) => x.name === 'template_family'),
    'C13 an absent family is listed as an explicit UNKNOWN alongside the other unmeasurable components (6.7a)');
  ok(u.family === null, 'C14 and `family` is null rather than a fabricated zero-rate object');
}

console.log(`\n${failures ? 'FAIL' : 'PASS'} — ${checks} checks, ${failures} failures, ${guards} guards PROVEN TO FIRE`);
process.exit(failures ? 1 : 0);
