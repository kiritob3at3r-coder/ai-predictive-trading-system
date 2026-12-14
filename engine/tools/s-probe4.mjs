import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
const db = await getIndexerDb();
const ing = await db.collection('ingest_state').findOne({_id:'rh-ingest'});
const tipBlock = Number(ing.last_block), tipTs = Number(ing.updated_ts);
console.log('tip', tipBlock, tipTs, 'wall', Math.floor(Date.now()/1000));
const rs = db.collection('raw_swaps');
const lo = tipBlock - 1200;
const rows = await rs.find({ block: { $gt: lo, $lte: tipBlock } }).sort({block:1, log_index:1}).limit(6000).toArray();
console.log('rows', rows.length);
const nulls = rows.filter(r=>!r.token);
console.log('token null', nulls.length, (100*nulls.length/rows.length).toFixed(2)+'%');
console.log('null rows with pool', nulls.filter(r=>r.pool).length);
console.log('null rows with enrich_seq', nulls.filter(r=>r.enrich_seq!=null).length);
console.log('non-null rows with enrich_seq', rows.filter(r=>r.token).filter(r=>r.enrich_seq!=null).length);
console.log('\nSAMPLE token-null row:'); console.log(JSON.stringify(nulls[nulls.length-1], (k,v)=>typeof v==='bigint'?v.toString():v, 1));
console.log('\nSAMPLE enriched row:'); console.log(JSON.stringify(rows.filter(r=>r.token).pop(), (k,v)=>typeof v==='bigint'?v.toString():v, 1));
// field presence on null rows
const keys = {};
for (const r of nulls) for (const [k,v] of Object.entries(r)) { keys[k]=keys[k]||{n:0,nonnull:0}; keys[k].n++; if(v!==null&&v!==undefined) keys[k].nonnull++; }
console.log('\nfield presence on the', nulls.length, 'token-null rows:');
for (const [k,v] of Object.entries(keys)) console.log(' ', k, v.nonnull+'/'+v.n);
await closeIndexerDb();
