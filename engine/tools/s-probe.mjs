// Task S probe — read-only, through src/db/readonly.js (the proven wrapper).
import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
const db = await getIndexerDb();
const out = {};

const pools = db.collection('pools');
out.pools_total = await pools.estimatedDocumentCount();
out.pools_with_quote_asset = await pools.countDocuments({ quote_asset: { $ne: null } });
const qa = await pools.distinct('quote_asset', { quote_asset: { $ne: null } });
out.distinct_quote_assets = qa.length;
out.quote_assets = qa;

const one = await pools.findOne({});
out.pool_sample_keys = one ? Object.keys(one) : null;
out.pool_sample = one;

// quote_registry?
const cols = await db.listCollections().toArray();
out.collections = cols.map(c => c.name).sort();
console.log(JSON.stringify(out, (k,v)=> typeof v==='bigint'?v.toString():v, 1));
await closeIndexerDb();
