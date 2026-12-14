/** Cross-check: can the pool + quote_registry reproduce what rh-enrich wrote? */
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
const db = await getIndexerDb();
const reg = new Map();
for (const r of await db.collection('quote_registry').find({}).toArray()) reg.set(r._id, r);
const QSET = new Set(reg.keys());
const ing = await db.collection('ingest_state').findOne({_id:'rh-ingest'});
const tip = Number(ing.last_block);
const rows = await db.collection('raw_swaps')
  .find({ block: { $gt: tip - 900, $lte: tip }, token: { $ne: null }, quote_usd: { $ne: null } })
  .limit(1200).toArray();
const poolIds = [...new Set(rows.map(r=>r.pool))];
const pools = new Map();
for (let i=0;i<poolIds.length;i+=500) {
  for (const p of await db.collection('pools').find({ _id: { $in: poolIds.slice(i,i+500) } }).toArray()) pools.set(p._id, p);
}
const big = (v) => BigInt(String(v));
const abs = (b) => b < 0n ? -b : b;
let ok=0, mismatchTok=0, mismatchDir=0, mismatchAmt=0, noPool=0, ambiguous=0, unknown=0;
const usdErr=[]; const usdErrMul=[];
const bySym = new Map();
for (const r of rows) {
  const p = pools.get(r.pool);
  if (!p) { noPool++; continue; }
  const s0 = QSET.has(p.token0), s1 = QSET.has(p.token1);
  let qi;
  if (s0 && s1) { ambiguous++; continue; }
  else if (s0) qi=0; else if (s1) qi=1; else { unknown++; continue; }
  const quote = qi===0?p.token0:p.token1;
  const tok   = qi===0?p.token1:p.token0;
  const qAmt  = qi===0?big(r.amount0_raw):big(r.amount1_raw);
  const tAmt  = qi===0?big(r.amount1_raw):big(r.amount0_raw);
  if (tok !== r.token) { mismatchTok++; continue; }
  const dir = qAmt > 0n ? 'buy' : 'sell';
  if (dir !== r.direction) mismatchDir++;
  if (String(abs(tAmt)) !== String(r.token_amount_raw)) mismatchAmt++;
  const q = reg.get(quote);
  const usd = Number(abs(qAmt)) / 10**q.decimals * (Number(q.last_answer) / 10**q.feed_decimals);
  const usdMul = q.ui_multiplier_raw ? usd * (Number(q.ui_multiplier_raw)/1e18) : usd;
  const e = Math.abs(usd - r.quote_usd)/Math.max(1e-12,Math.abs(r.quote_usd));
  const em = Math.abs(usdMul - r.quote_usd)/Math.max(1e-12,Math.abs(r.quote_usd));
  usdErr.push(e); usdErrMul.push(em);
  const k=q.symbol; if(!bySym.has(k)) bySym.set(k,{n:0,plain:0,mul:0}); const b=bySym.get(k);
  b.n++; if(e<1e-9)b.plain++; if(em<1e-9)b.mul++;
  ok++;
}
const pct=(a)=>{ a=[...a].sort((x,y)=>x-y); return {p50:a[Math.floor(a.length*0.5)], p95:a[Math.floor(a.length*0.95)], max:a[a.length-1]}; };
console.log(JSON.stringify({ rows: rows.length, ok, noPool, ambiguous, unknown, mismatchTok, mismatchDir, mismatchAmt,
  usd_relerr_plain: pct(usdErr), usd_relerr_with_ui_multiplier: pct(usdErrMul),
  by_quote_symbol: Object.fromEntries(bySym) }, null, 1));
await closeIndexerDb();
