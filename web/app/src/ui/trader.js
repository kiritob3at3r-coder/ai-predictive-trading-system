// Trader page.
import { S, nowTs } from '../store.js';
import { esc, has, k$, pct, usd, clockStr, num } from '../util.js';
import { $, tip, EMPTY, waiting, bannerHtml, symHtml, observeOnly, OBSERVE_LINE } from './common.js';
import { lanesHTML, sinceStr } from './live.js';

// RULING 5.0c — the old system's four exit reasons (target/stop/timeout/broke) are retired with
// it. These are the 5.0c live trade's own exit trigger (live/lib-exit-5.0c.mjs exitTrigger()),
// preferred over the win/normal_loss bucket a trade's `cause` collapses to (a no_first_trade exit
// that happened to land in the green is a real distinction, not "take profit").
const RESULT = { tp: 'take profit', sl: 'stop loss', no_first_trade: 'no activity, 10s',
  quiet_10min: 'no activity, 10 min', lp_pulled: 'LP pulled', trap: 'trap, written off',
  BALANCE_WIPED: 'balance wiped', exit_stuck_final: 'could not sell, written off',
  win: 'closed, up', normal_loss: 'closed, no activity',
  target: 'hit +50%', stop: 'hit −50%', timeout: '5 min limit', broke: 'edge gone' };

export function renderTrader() {
  // Task L group C — same banner as the Live page, from the same backend field.
  const ob = $('obTrader');
  if (ob) { const h = bannerHtml(); if (ob.innerHTML !== h) ob.innerHTML = h; }
  // The design's "Bankroll since Sep 19" — the date derived from bankroll.started_ts.
  const head = $('bankHead');
  if (head) head.textContent = 'Bankroll ' + sinceStr();
  const b = S.bankroll;
  const n = b && has(b.trades) ? b.trades : 0;
  const stats = !b ? waiting('Waiting for the first bankroll snapshot.')
    : '<div class="bank"><div class="v">$' + (has(b.equity) ? b.equity.toFixed(2) : EMPTY) + '</div></div>'
      // Task L group E: "Trades —" was a dash standing in for the real number 0. Over zero
      // trades a win rate, an average and a cost per trade do not exist at all, so those
      // three rows are dropped instead of each printing a dash that can never fill.
      + '<div class="kv"><span>Realized profit</span><span class="' + ((b.realized || 0) >= 0 ? 'up' : 'down') + '">' + (has(b.realized) ? usd(b.realized) : EMPTY) + '</span>'
      + '<span>Trades</span><span>' + num(n) + '</span>'
      + (n ? '<span>Won</span><span>' + Math.round((b.wins || 0) / n * 100) + '%</span>' : '')
      + (n && has(b.realized) ? '<span>Average per trade</span><span>' + usd(b.realized / n) + '</span>' : '')
      + '<span' + tip('Fees and slippage', 'Curve fee on the way in and out, plus the price moved by fills that land a few blocks after the decision.') + '>Fees and slippage paid</span>'
      + '<span class="down">' + (has(b.fees) ? '−$' + Math.abs(b.fees).toFixed(2) : EMPTY) + '</span>'
      + (n && has(b.fees) ? '<span>Cost per trade</span><span>$' + (b.fees / n).toFixed(2) + '</span>' : '') + '</div>';
  // RULING 5.0c — the old 65%-chance / $30K-mcap / $5-size / ±50%-5min rules were the retired
  // ML trader's. Funnel A (paper) and the 5.0c live overlay have their own, below.
  $('tradeStats').innerHTML = '<h2>The numbers</h2>' + stats
    + '<h2 style="margin-top:22px">Rules</h2><div class="kv">'
    + '<span>Paper book</span><span>Funnel A, $40 per pick</span>'
    + '<span>Live overlay</span><span>$2 per pick, max 3 open, max 30/day</span>'
    + '<span>Take profit / stop loss</span><span>2x stake / 0.7x stake</span>'
    + '<span>Also exits on</span><span>LP pulled, 10 min quiet, 4h limit</span></div>'
    + '<p class="sub" style="margin-top:12px">Funnel A\'s own rules. Changing them means changing the code, not this page.</p>';

  $('lanes2').innerHTML = lanesHTML('Open trades', 'Live paper positions. The ball moves with every real swap on the token.');

  const orders = S.orders.slice(0, 14);
  $('log').innerHTML = !orders.length
    ? '<tbody><tr><td class="muted" style="padding:14px 0">' + (observeOnly()
        ? OBSERVE_LINE + '. No order has been placed, and none will be while it is off.'
        : 'No orders yet. The Trader buys only when every rule turns green.') + '</td></tr></tbody>'
    : '<thead><tr><th>Time</th><th>Token</th><th>Order</th><th class="r">Quote</th><th class="r">Fill</th><th class="r">Slippage</th><th class="r">Blocks</th><th class="r">It said</th><th class="r">Result</th></tr></thead><tbody>'
      + orders.map((o) => {
        const sl = has(o.slippage) ? o.slippage : (has(o.fill_usd) && has(o.quote_usd) && o.quote_usd ? o.fill_usd / o.quote_usd - 1 : null);
        const bad = sl === null ? false : (o.side === 'buy' ? sl > 0 : sl < 0);
        return '<tr><td class="muted">' + clockStr(o.ts) + '</td><td><b>' + symHtml(o.sym, o.token) + '</b></td>'
          + '<td>' + (o.side === 'buy' ? 'Buy' : 'Sell') + '</td>'
          + '<td class="r">' + k$(o.quote_usd) + '</td><td class="r">' + k$(o.fill_usd) + '</td>'
          + '<td class="r ' + (sl === null ? 'muted' : bad ? 'down' : 'up') + '">' + (sl === null ? EMPTY : pct(sl)) + '</td>'
          + '<td class="r">' + (has(o.blocks) ? o.blocks : EMPTY) + '</td>'
          + '<td class="r">' + (has(o.said) ? Math.round(o.said * 100) + '%' : EMPTY) + '</td>'
          + '<td class="r">' + (o.result ? (has(o.pnl_usd) ? '<span class="' + (o.pnl_usd >= 0 ? 'up' : 'down') + '">' + usd(o.pnl_usd) + '</span> ' + (RESULT[o.result] || esc(o.result)) : (RESULT[o.result] || esc(o.result))) : '<span class="model">open</span>') + '</td></tr>';
      }).join('') + '</tbody>';
}
