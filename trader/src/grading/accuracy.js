'use strict';
/**
 * Accuracy: Brier (model and naive), skill = (naive − model) / naive, and the reliability bins.
 * Unpriced / excluded rows are dropped, never imputed.
 *
 * OWNER_RULES 3.23.2 — **THE CARD READS THE 3.14 POPULATION.** The rows handed in are now the
 * SERVE-TIME graded records (`apts.served_grades`, one per token per 30 s, each anchored on its
 * own block), not the episode-final `calls`. 3.23.2 amends 3.22c's population, not its rule: the
 * card still shows ONE model, labelled, with the skill and the count drawn from the same
 * population over the same period.
 *
 * WHY THE POPULATION HAD TO CHANGE (3.22d, VERIFIED — the same forecasts, the same outcome
 * function, only the sampling differs):
 *
 *     every served forecast   n=246,385   [0.4,0.5) said 43.3% -> happened 69.5%
 *     the 3.14 basis          n= 62,038   [0.4,0.5) said 43.3% -> happened 54.3%
 *     episode-final only      n= 11,656   [0.4,0.5) said 43.5% -> happened  2.9%
 *
 * The third line is what this card used to show. It was not a measurement of v2.2: an episode
 * could only close above `p_break = 0.40` by the engine dropping the token, i.e. by the token
 * going quiet, i.e. `hit = 0` mechanically. An instrument that samples only the episodes that
 * ended badly reports that everything ends badly.
 *
 * OWNER_RULES 3.23.4 — **`no_observation` IS REPORTED BOTH WAYS.** `obs_n = 0` with a reference
 * price is an EMPTY path, not a measured "did not reach +50%"; it was 48.5% of the old graded
 * rows. `hit` is unchanged (do not reclassify mid-clock), and the card carries the skill computed
 * WITH those rows and WITHOUT them, so the reader can see what the definition is worth.
 *
 * The defect 3.22c replaced, kept written down: `compute()` had no model filter at all, so the
 * card pooled v2.2 (11,550 graded), v2 (2,718) and unversioned (4,797) — three models with
 * different calibrators — then reported a skill over ALL of them beside a count of TODAY's.
 */

/** The card's own bands (the design's). */
const BINS = [[0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 1.0]];
/** The FULL reliability table, every decile — what 3.23.5's high-bin ruling reads. */
const FULL_BINS = [[0, 0.1], [0.1, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.5],
  [0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 0.9], [0.9, 1.0]];

function utcMidnight(tsS) {
  const d = new Date((tsS || Date.now() / 1000) * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
}

/** Wilson 95% interval for k of n. 3.23.5 asks for n AND an interval on every high bin. */
function wilson(k, n) {
  if (!n) return null;
  const z = 1.959964, p = k / n, d = 1 + z * z / n;
  const centre = (p + z * z / (2 * n)) / d;
  const half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [round(Math.max(0, centre - half), 4), round(Math.min(1, centre + half), 4)];
}

function scores(rows) {
  const n = rows.length;
  if (!n) return { n: 0, brier: null, naive_brier: null, skill: null, hit_rate: null };
  let sm = 0, sn = 0, hits = 0;
  for (const c of rows) { sm += Math.pow(c.said - c.hit, 2); sn += Math.pow(c.naive - c.hit, 2); hits += c.hit; }
  const brier = sm / n, naive_brier = sn / n;
  return {
    n, brier: round(brier, 6), naive_brier: round(naive_brier, 6),
    skill: naive_brier > 0 ? round((naive_brier - brier) / naive_brier, 6) : null,
    hit_rate: round(hits / n, 4)
  };
}

function binTable(rows, spec) {
  return spec.map(([lo, hi]) => {
    const inBin = rows.filter((c) => c.said >= lo && (hi === 1.0 ? c.said <= hi : c.said < hi));
    const hits = inBin.reduce((a, c) => a + c.hit, 0);
    const said = inBin.length ? inBin.reduce((a, c) => a + c.said, 0) / inBin.length : null;
    return {
      lo, hi, n: inBin.length,
      hit: inBin.length ? round(hits / inBin.length, 4) : null,
      hits, said: round(said, 4), ci95: wilson(hits, inBin.length)
    };
  });
}

/**
 * @param gradedRows  rows from `apts.served_grades` (the 3.14 population). The `calls` shape is
 *                    accepted too — the fields read here (`graded`, `said`, `naive`, `hit`,
 *                    `engine_model_version`) are common to both — so a caller that has not been
 *                    migrated degrades to the old population rather than to nothing.
 * @param publishedVersion the ENGINE model version the page is publishing (3.22c).
 */
function compute(gradedRows, publishedVersion) {
  const all = (gradedRows || []).filter((c) =>
    c && c.graded === true && !c.excluded_from_accuracy &&
    (c.hit === 0 || c.hit === 1) && Number.isFinite(c.said) && Number.isFinite(c.naive));
  // Unknown published version means we cannot say WHOSE skill this is, so we say nothing rather
  // than quietly pooling again (6.7a: unknown is explicit, never a silent default).
  const usable = publishedVersion
    ? all.filter((c) => c.engine_model_version === publishedVersion)
    : [];

  /* 3.23.4 — the two populations, named. `no_observation === true` is an outcome computed over an
   * EMPTY price path. `null`/absent means the row predates the marker: it is counted in `with`
   * (the status quo) and NOT claimed to be an observation either way. */
  const noObs = usable.filter((c) => c.no_observation === true);
  const observed = usable.filter((c) => c.no_observation !== true);

  const withAll = scores(usable);
  const withoutNoObs = scores(observed);
  const midnight = utcMidnight();

  const base = {
    /* What population this card is measured on — said out loud, because the whole 3.22/3.22d
     * episode was a card whose number and whose denominator came from different places. */
    basis: '3.14',
    basis_detail: 'one graded forecast per token per 30 s, minted at serve time and anchored on its own block (OWNER_RULES 3.14 / 3.23.1)',
    population: 'apts.served_grades',
    model_version: publishedVersion || null,
    pooled_versions_excluded: all.length - usable.length,
    brier: withAll.brier, naive_brier: withAll.naive_brier, skill: withAll.skill,
    n: withAll.n,
    graded_today: usable.filter((c) => (c.graded_ts || c.ts || 0) >= midnight).length,
    bins: binTable(usable, BINS),
    reliability: binTable(usable, FULL_BINS),
    /* 3.23.4 — BOTH WAYS, on the card itself, so the definition is visible rather than assumed. */
    no_observation: {
      n: noObs.length,
      share: usable.length ? round(noObs.length / usable.length, 4) : null,
      hits: noObs.reduce((a, c) => a + c.hit, 0),
      note: 'obs_n = 0: a reference price existed and NO priced trade followed inside the horizon. '
          + 'Graded hit = 0 today. Whether a token silenced by a rug is a true "neither" is an owner '
          + 'decision (3.23.4) and is deliberately NOT changed while v2.2\'s clock runs.',
      with: { n: withAll.n, brier: withAll.brier, naive_brier: withAll.naive_brier, skill: withAll.skill, hit_rate: withAll.hit_rate },
      without: { n: withoutNoObs.n, brier: withoutNoObs.brier, naive_brier: withoutNoObs.naive_brier, skill: withoutNoObs.skill, hit_rate: withoutNoObs.hit_rate },
      bins_without: binTable(observed, BINS),
      reliability_without: binTable(observed, FULL_BINS)
    }
  };
  if (!withAll.n) {
    base.brier = null; base.naive_brier = null; base.skill = null;
  }
  return base;
}

/**
 * THE SAME CARD, ASSEMBLED FROM SERVER-SIDE BUCKETS.  (`Store.servedGradeBuckets`.)
 *
 * The live process cannot afford to pull 68,000 rows a minute to bin them in JavaScript, so the
 * database bins them. This builds the identical output shape from at most twenty summary rows,
 * and `test/servedgrades.test.js` asserts that `fromBuckets()` and `compute()` agree on the same
 * population — which is the only thing that makes two code paths for one number acceptable.
 *
 * A bucket is `{_id:{bin, no_obs}, n, hits, said_sum, sq_model, sq_naive, today}`, where `bin` is
 * the decile index 0-9 and `no_obs` is 3.23.4's marker.
 */
function fromBuckets(buckets, publishedVersion) {
  const rows = Array.isArray(buckets) ? buckets : [];
  const agg = (pick) => {
    const acc = { n: 0, hits: 0, sq_model: 0, sq_naive: 0, today: 0, bins: FULL_BINS.map(() => ({ n: 0, hits: 0, said_sum: 0 })) };
    for (const b of rows) {
      if (!pick(b)) continue;
      acc.n += b.n; acc.hits += b.hits; acc.sq_model += b.sq_model; acc.sq_naive += b.sq_naive; acc.today += b.today || 0;
      const i = Math.max(0, Math.min(9, b._id.bin));
      acc.bins[i].n += b.n; acc.bins[i].hits += b.hits; acc.bins[i].said_sum += b.said_sum;
    }
    return acc;
  };
  const shape = (a) => {
    if (!a.n) return { n: 0, brier: null, naive_brier: null, skill: null, hit_rate: null };
    const brier = a.sq_model / a.n, nb = a.sq_naive / a.n;
    return { n: a.n, brier: round(brier, 6), naive_brier: round(nb, 6),
      skill: nb > 0 ? round((nb - brier) / nb, 6) : null, hit_rate: round(a.hits / a.n, 4) };
  };
  const decile = (a) => FULL_BINS.map(([lo, hi], i) => {
    const b = a.bins[i];
    return { lo, hi, n: b.n, hit: b.n ? round(b.hits / b.n, 4) : null, hits: b.hits,
      said: b.n ? round(b.said_sum / b.n, 4) : null, ci95: wilson(b.hits, b.n) };
  });
  /** The card's own five bands, folded out of the deciles. [0.8,1.0] is deciles 8 and 9. */
  const cardBins = (a) => BINS.map(([lo, hi]) => {
    const from = Math.round(lo * 10), to = hi === 1.0 ? 10 : Math.round(hi * 10);
    let n = 0, hits = 0, said_sum = 0;
    for (let i = from; i < to; i++) { n += a.bins[i].n; hits += a.bins[i].hits; said_sum += a.bins[i].said_sum; }
    return { lo, hi, n, hit: n ? round(hits / n, 4) : null, hits, said: n ? round(said_sum / n, 4) : null, ci95: wilson(hits, n) };
  });

  const all = agg(() => true);
  const observed = agg((b) => b._id.no_obs !== true);
  const noObs = agg((b) => b._id.no_obs === true);
  const withAll = shape(all), withoutNoObs = shape(observed);

  return {
    basis: '3.14',
    basis_detail: 'one graded forecast per token per 30 s, minted at serve time and anchored on its own block (OWNER_RULES 3.14 / 3.23.1)',
    population: 'apts.served_grades',
    model_version: publishedVersion || null,
    pooled_versions_excluded: null,       // filtered in the query; the count is not read back
    brier: withAll.brier, naive_brier: withAll.naive_brier, skill: withAll.skill,
    n: withAll.n, graded_today: all.today,
    bins: cardBins(all), reliability: decile(all),
    no_observation: {
      n: noObs.n, share: all.n ? round(noObs.n / all.n, 4) : null, hits: noObs.hits,
      note: 'obs_n = 0: a reference price existed and NO priced trade followed inside the horizon. '
          + 'Graded hit = 0 today. Whether a token silenced by a rug is a true "neither" is an owner '
          + 'decision (3.23.4) and is deliberately NOT changed while v2.2\'s clock runs.',
      with: withAll, without: withoutNoObs,
      bins_without: cardBins(observed), reliability_without: decile(observed)
    }
  };
}

const round = (x, d) => Number.isFinite(x) ? Math.round(x * Math.pow(10, d)) / Math.pow(10, d) : null;

module.exports = { compute, fromBuckets, BINS, FULL_BINS, utcMidnight, wilson, scores, binTable };
