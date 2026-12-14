#!/usr/bin/env node
'use strict';
/**
 * TASK AU — the v2.2 evaluation ON THE 3.14 BASIS (OWNER_RULES 3.23.1/3.23.2/3.23.4/3.23.5,
 * 3.18.1b). Reads `apts.served_grades`. Writes nothing.
 */
const apts = require('../src/db/apts');
const { compute } = require('../src/grading/accuracy');
const CLOCK = Number(process.env.AU_CLOCK || 1790232563);

const wilson = (k, n) => {
  if (!n) return null;
  const z = 1.959964, p = k / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
};
const pct = (x) => (x === null || x === undefined ? 'n/a' : (100 * x).toFixed(1) + '%');

function table(title, rows) {
  console.log(`\n### ${title}  (n = ${rows.length})`);
  console.log('| bin | n | said | happened | hits | Wilson 95% |');
  console.log('|---|---|---|---|---|---|');
  const BINS = [[0, 0.1], [0.1, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 1.0]];
  for (const [lo, hi] of BINS) {
    const b = rows.filter((r) => r.said >= lo && (hi === 1 ? r.said <= hi : r.said < hi));
    if (!b.length) { console.log(`| [${lo},${hi}) | 0 | — | — | 0 | — |`); continue; }
    const h = b.reduce((a, r) => a + r.hit, 0);
    const s = b.reduce((a, r) => a + r.said, 0) / b.length;
    const w = wilson(h, b.length);
    console.log(`| [${lo},${hi}) | ${b.length} | ${pct(s)} | **${pct(h / b.length)}** | ${h} | ${pct(w[0])}–${pct(w[1])} |`);
  }
  const n = rows.length;
  if (!n) return;
  let sm = 0, sn = 0, hits = 0;
  for (const r of rows) { sm += (r.said - r.hit) ** 2; sn += (r.naive - r.hit) ** 2; hits += r.hit; }
  const brier = sm / n, nb = sn / n;
  console.log(`\n**Brier ${brier.toFixed(6)} · naive ${nb.toFixed(6)} · SKILL ${(100 * (nb - brier) / nb).toFixed(2)}% · base rate ${pct(hits / n)} · n ${n}**`);
}

(async () => {
  const d = await apts.db();
  const col = d.collection('served_grades');
  const q = { graded: true, priced: true, engine_model_version: 'v2.2', variant: 'live', ts: { $gte: CLOCK } };
  const rows = await col.find(q, { projection: { said: 1, naive: 1, hit: 1, ts: 1, obs_n: 1,
    no_observation: 1, token: 1, ref_block: 1, backfilled: 1 } }).toArray();
  const usable = rows.filter((r) => (r.hit === 0 || r.hit === 1) && Number.isFinite(r.said) && Number.isFinite(r.naive));
  console.log(`# population: apts.served_grades, v2.2, live, graded+priced, ts >= ${CLOCK}`);
  console.log(`# rows ${rows.length} · usable (hit in {0,1}, said and naive finite) ${usable.length}`);
  console.log(`# distinct tokens ${new Set(usable.map((r) => r.token)).size}`);

  // --- 3.18.1b: served time beside wall time
  const now = Math.floor(Date.now() / 1000);
  const mins = new Set();
  for (const r of await d.collection('forecasts').find({ engine_model_version: 'v2.2', ts: { $gte: CLOCK } },
    { projection: { ts: 1 } }).toArray()) mins.add(Math.floor(r.ts / 60));
  const sorted = [...mins].sort((a, b) => a - b);
  const min1440 = sorted[1439];
  console.log(`\n## 3.18.1b — wall time vs served time`);
  console.log(`wall hours since the v2.2 clock started: ${((now - CLOCK) / 3600).toFixed(2)} h`);
  console.log(`minutes with at least one served v2.2 forecast: ${sorted.length}  ->  ${(sorted.length / 60).toFixed(2)} served h`);
  console.log(`the 24th SERVED hour completed at ts ${min1440 * 60} (${new Date(min1440 * 60000).toISOString()}), ` +
    `${(((min1440 * 60) - CLOCK) / 3600).toFixed(2)} wall hours in`);

  const first24 = usable.filter((r) => r.ts <= min1440 * 60);
  table('THE 24 h EVALUATION — first 24 SERVED hours, 3.14 basis', first24);
  table('WHOLE v2.2 CLOCK PERIOD TO DATE — 3.14 basis', usable);

  // --- 3.23.4: both ways
  const obs = usable.filter((r) => r.no_observation !== true);
  console.log(`\n## 3.23.4 — no_observation both ways (whole clock period)`);
  console.log(`no_observation rows: ${usable.length - obs.length} of ${usable.length} = ${pct((usable.length - obs.length) / usable.length)}`);
  table('WITHOUT the no_observation rows — 3.14 basis', obs);

  // --- what the old basis says over the same window, for the contrast
  const calls = await d.collection('calls').find({ engine_model_version: 'v2.2', graded: true, priced: true,
    variant: { $in: ['live', null] }, ts: { $gte: CLOCK } },
    { projection: { said: 1, naive: 1, hit: 1, ts: 1 } }).toArray();
  table('THE OLD BASIS OVER THE SAME WINDOW — episode-final calls only', calls.filter((c) => c.hit === 0 || c.hit === 1));

  await apts.close();
})().catch((e) => { console.error(e); process.exit(1); });
