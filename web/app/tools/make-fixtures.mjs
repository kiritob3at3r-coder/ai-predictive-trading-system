// Record a contract-shaped /api/state and a WS stream from the mock engine,
// so the live code path can be proven before the trader API exists.
globalThis.document = { hidden: false };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
const { start, step } = await import('../src/mock/engine.js');

const msgs = [];
start((m) => msgs.push(JSON.parse(JSON.stringify(m))));   // boot only; no rAF loop runs
const boot = msgs.splice(0, msgs.length);

const frames = [];
for (let i = 0; i < 160; i++) {
  step(0.25);
  const batch = msgs.splice(0, msgs.length);
  if (batch.length) frames.push({ after_ms: 250, messages: batch });
}

const lastBy = (type, key) => {
  const out = new Map();
  for (const m of boot.concat(frames.flatMap((f) => f.messages))) if (m.type === type) out.set(m[key], m);
  return [...out.values()];
};
const all = boot.concat(frames.flatMap((f) => f.messages));
const pick = (type) => all.filter((m) => m.type === type);
const last = (type) => pick(type).slice(-1)[0] || null;

const state = {
  ts: Date.now() / 1000,
  tokens: lastBy('token', 'token'),
  forecasts: lastBy('forecast', 'token'),
  positions: lastBy('position', 'token'),
  orders: pick('order').slice(-20).reverse(),
  calls: pick('call').slice(-20).reverse(),
  trades: pick('trade').slice(-60),
  feed: pick('feed').slice(-30),
  agent_stats: lastBy('agent_stats', 'agent'),
  funnel: last('funnel'),
  bankroll: last('bankroll'),
  accuracy: last('accuracy')
};
const { writeFileSync } = await import('fs');
const dir = new URL('../public/fixtures/', import.meta.url);
writeFileSync(new URL('state.json', dir), JSON.stringify(state));
writeFileSync(new URL('stream.json', dir), JSON.stringify(frames.slice(0, 40)));
const { rest } = await import('../src/mock/engine.js');
writeFileSync(new URL('crews.json', dir), JSON.stringify(rest('/crews')));
writeFileSync(new URL('versions.json', dir), JSON.stringify(rest('/versions')));
console.log('state.json:', state.tokens.length, 'tokens,', state.forecasts.length, 'forecasts,', state.feed.length, 'feed,',
  'stream frames:', Math.min(40, frames.length), ', messages:', all.length);
