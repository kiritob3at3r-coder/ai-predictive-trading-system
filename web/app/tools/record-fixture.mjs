// Record a fixture from a REAL apts-trader, so `?fixture=1` replays the API's own
// response shapes instead of anything this app assumed.
//
//   node tools/record-fixture.mjs http://127.0.0.1:7812 [seconds]
//
// Writes public/fixtures/{state,stream,crews,versions,proposals,equity}.json.
// It only reads: no POST, no admin header, nothing is written to the trader.
import { writeFileSync, mkdirSync } from 'fs';

const base = (process.argv[2] || 'http://127.0.0.1:7812').replace(/\/$/, '');
const secs = Number(process.argv[3] || 25);
const dir = new URL('../public/fixtures/', import.meta.url);
mkdirSync(dir, { recursive: true });

const get = async (p) => {
  const r = await fetch(base + '/api' + p, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(p + ' -> HTTP ' + r.status);
  return r.json();
};
const put = (name, data) => writeFileSync(new URL(name + '.json', dir), JSON.stringify(data));

const state = await get('/state');
put('state', state);
for (const p of ['crews', 'versions', 'proposals', 'equity']) {
  try { put(p, await get('/' + p)); } catch (e) { console.warn('skipped /api/' + p + ':', e.message); }
}

// the wallet records the Crews page will ask for, so the fixture never has to
// make a request that cannot be served (a 404 would show up as a console error)
try {
  const crews = await get('/crews');
  const members = [...new Set((crews.crews || []).slice(0, 2).flatMap((c) => [...(c.members || []), ...(c.funders || [])]))].slice(0, 16);
  const wallets = {};
  for (const a of members) { try { wallets[a] = await get('/wallet/' + a); } catch (e) {} }
  put('wallets', wallets);
  console.log('wallets.json:', Object.keys(wallets).length, 'records');
} catch (e) { console.warn('skipped wallets:', e.message); }

// the stream, as frames of messages with the real gap between them
const frames = [];
let bucket = [], lastTs = Date.now();
const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
ws.addEventListener('message', (ev) => {
  let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
  if (m.type === 'hello') return;                       // the fixture's state.json is the hello
  bucket.push(m);
});
const flush = setInterval(() => {
  if (!bucket.length) return;
  const now = Date.now();
  frames.push({ after_ms: Math.max(60, now - lastTs), messages: bucket });
  bucket = []; lastTs = now;
}, 250);

await new Promise((r) => setTimeout(r, secs * 1000));
clearInterval(flush);
try { ws.close(); } catch (e) {}
put('stream', frames.slice(0, 160));

const n = frames.reduce((s, f) => s + f.messages.length, 0);
const types = {};
frames.forEach((f) => f.messages.forEach((m) => (types[m.type] = (types[m.type] || 0) + 1)));
console.log('state.json: tokens', state.tokens.length,
  '· forecasts', Object.keys(state.forecasts || {}).length,
  '· positions', state.positions.length,
  '· feed', (state.feed || []).length,
  '· equity.live', ((state.equity || {}).live || { series: [] }).series.length);
console.log('stream.json:', frames.length, 'frames,', n, 'messages', JSON.stringify(types));
process.exit(0);
