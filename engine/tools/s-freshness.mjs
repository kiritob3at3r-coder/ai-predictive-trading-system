/**
 * Task S §1a — market-cap freshness of whatever `/api/state` is currently listing.
 *
 * For every LISTED token that carries a market cap, two ages are measured at the same instant:
 *   mcap_age_s        = indexer tip ts  − the ts of the swap that set the row  (the engine's own lag)
 *   block_visible_s   = wall clock      − that same ts                          (block → visible)
 * The tip is read from `ingest_state.rh-ingest` through the read-only wrapper, in the same loop,
 * so the two clocks are never mixed.
 *
 *   node tools/s-freshness.mjs <url> <samples> <interval_ms>
 */
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';

const url = process.argv[2] || 'http://127.0.0.1:7812/api/state?paths=0';
const n = Number(process.argv[3] || 24);
const gap = Number(process.argv[4] || 5000);
const db = await getIndexerDb();
const ing = db.collection('ingest_state');

const q = (a, p) => (a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))] : null);
const all = [], allVis = [], listSizes = [], withMcap = [];
const sample = [];

for (let i = 0; i < n; i++) {
  const [state, tip] = await Promise.all([
    fetch(url).then((r) => r.json()),
    ing.findOne({ _id: 'rh-ingest' }),
  ]);
  const tipTs = Number(tip.updated_ts), wall = Date.now() / 1000;
  const rows = state.tokens.filter((t) => t.mcap_usd !== null && t.mcap_usd !== undefined && Number.isFinite(t.ts));
  listSizes.push(state.tokens.length); withMcap.push(rows.length);
  const ages = rows.map((t) => tipTs - t.ts);
  const vis = rows.map((t) => wall - t.ts);
  all.push(...ages); allVis.push(...vis);
  sample.push({ listed: state.tokens.length, priced: rows.length, p50: q(ages, 0.5), p95: q(ages, 0.95), max: Math.max(...ages) });
  if (i + 1 < n) await new Promise((r) => setTimeout(r, gap));
}

console.log(JSON.stringify({
  url, samples: n, interval_ms: gap,
  listed_per_sample: listSizes, with_mcap_per_sample: withMcap,
  mcap_age_s: { n: all.length, p50: q(all, 0.5), p95: q(all, 0.95), max: Math.max(...all) },
  block_to_visible_s: { n: allVis.length, p50: q(allVis, 0.5), p95: q(allVis, 0.95), max: Math.max(...allVis) },
  per_sample: sample,
}, null, 1));
await closeIndexerDb();
