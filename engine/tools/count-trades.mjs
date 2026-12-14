/**
 * Count `trade` messages on an engine WS for N seconds. Measurement only — read-only client.
 * Usage: node tools/count-trades.mjs [ws://127.0.0.1:7811] [seconds]
 */
import WebSocket from 'ws';
const url = process.argv[2] || 'ws://127.0.0.1:7811';
const secs = Number(process.argv[3] || 120);
const ws = new WebSocket(url);
let trades = 0, tokensSeen = new Set(), forecasts = 0, started = 0;
const counts = {};
ws.on('open', () => { started = Date.now(); setTimeout(finish, secs * 1000); });
ws.on('message', (raw) => {
  if (!started) return;
  let m; try { m = JSON.parse(raw.toString()); } catch { return; }
  counts[m.type] = (counts[m.type] || 0) + 1;
  // replayed catch-up arrives in the first instant; only count live-window trades
  if (m.type === 'trade') { trades++; tokensSeen.add(m.token); }
  if (m.type === 'forecast') forecasts++;
});
function finish() {
  const dur = (Date.now() - started) / 1000;
  console.log(JSON.stringify({
    url, duration_s: Math.round(dur), trades, trades_per_min: +(trades * 60 / dur).toFixed(2),
    distinct_tokens_traded: tokensSeen.size, forecasts, forecasts_per_min: +(forecasts * 60 / dur).toFixed(2),
    msg_counts: counts,
  }, null, 1));
  ws.close(); process.exit(0);
}
