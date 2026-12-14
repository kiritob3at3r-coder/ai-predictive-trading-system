import { getIndexerDb, closeIndexerDb } from '../src/db/readonly.js';
const db = await getIndexerDb();
const t0=Date.now();
const qa = await db.collection('pools').distinct('quote_asset', { quote_asset: { $ne: null } });
console.log('pools.distinct(quote_asset) ms', Date.now()-t0, 'n', qa.length);
const reg = (await db.collection('quote_registry').find({}, { projection: { _id: 1, symbol: 1, active: 1 } }).toArray());
const regSet = new Set(reg.map(r=>r._id));
const poolSet = new Set(qa);
console.log('in pools not in registry:', [...poolSet].filter(x=>!regSet.has(x)));
console.log('in registry not in pools:', [...regSet].filter(x=>!poolSet.has(x)));
console.log('registry symbols:', reg.map(r=>r.symbol).sort().join(','));
console.log('registry inactive:', reg.filter(r=>!r.active).length);

// indexes on pools
console.log('pools indexes', JSON.stringify((await db.collection('pools').indexes()).map(i=>i.name)));
console.log('raw_swaps indexes', JSON.stringify((await db.collection('raw_swaps').indexes()).map(i=>i.name)));
console.log('signals indexes', JSON.stringify((await db.collection('signals').indexes()).map(i=>i.name)));
await closeIndexerDb();
